"""Authorized TEST_ONLY extraction from an already-present pinned official image.

No pull, container start, package installation, worker deployment or sudo setup.
The explicit execution switch is an operator guard, not an approval authority.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat
import struct
import subprocess
import sys
import tempfile
import time

IMAGE_ID = "sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413"
IMAGE_REF = "docker.io/library/node@" + IMAGE_ID
PROTOCOL = "causetrail-linux-node-extraction-test-only-v1"
SAFE_DOCKER_ERRORS = {"permission denied while trying to connect to the docker API at unix:///var/run/docker.sock"}
WORK_BUDGET_SECONDS = 90
CLEANUP_BUDGET_SECONDS = 45


def bounded_timeout(deadline, maximum=30):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError('EXTRACTION_DEADLINE_EXHAUSTED')
    return min(maximum, remaining)


def docker_cli_pin():
    file = Path('/usr/bin/docker')
    info = file.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or file.resolve() != file
            or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022):
        raise RuntimeError("DOCKER_CLI_SOURCE_REJECTED")
    return hashlib.sha256(file.read_bytes()).hexdigest()


def access_binding(encoded):
    if encoded is None:
        return None
    if len(encoded) > 65536:
        raise RuntimeError("EXPECTED_ACCESS_REJECTED")
    value = json.loads(base64.b64decode(encoded, validate=True))
    if (not isinstance(value, dict) or value.get('endpoint') != 'unix:///var/run/docker.sock'
            or value.get('daemonVersion') != '29.9.3' or value.get('architecture') != 'amd64'
            or value.get('imageId') != IMAGE_ID
            or not isinstance(value.get('daemonId'), str) or not re.fullmatch(r'[A-Za-z0-9:_-]{1,128}', value['daemonId'])
            or not isinstance(value.get('dockerCli'), dict) or value['dockerCli'].get('path') != '/usr/bin/docker'
            or not isinstance(value['dockerCli'].get('sha256'), str)
            or not re.fullmatch(r'[a-f0-9]{64}', value['dockerCli']['sha256'])):
        raise RuntimeError("EXPECTED_ACCESS_REJECTED")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute-authorized-test-only", action="store_true")
    parser.add_argument("--docker-access", choices=["USER_SOCKET", "SUDO_DOCKER_TEST_ONLY"], default="USER_SOCKET")
    parser.add_argument("--expected-access")
    args = parser.parse_args()
    if not args.execute_authorized_test_only:
        raise RuntimeError("EXPLICIT_RUNTIME_EXTRACTION_AUTHORIZATION_REQUIRED")
    if sys.platform != "linux" or os.getuid() == 0:
        raise RuntimeError("NONROOT_LINUX_CONTROL_RUNTIME_REQUIRED")
    expected_access = access_binding(args.expected_access)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(Path.home()), "LANG": "C.UTF-8"}
    prefix = (["/usr/bin/sudo", "-n", "--"] if args.docker_access == "SUDO_DOCKER_TEST_ONLY" else []) + ["/usr/bin/docker"]
    calls = []
    started_monotonic = time.monotonic()
    work_deadline = started_monotonic + WORK_BUDGET_SECONDS
    cleanup_deadline = work_deadline + CLEANUP_BUDGET_SECONDS
    in_cleanup = False

    def cli(argv, check=True):
        try:
            completed = subprocess.run(prefix + argv, env=env, capture_output=True,
                                       timeout=bounded_timeout(cleanup_deadline if in_cleanup else work_deadline), check=False)
            stdout, stderr, code, timed_out = completed.stdout, completed.stderr, completed.returncode, False
        except subprocess.TimeoutExpired as failure:
            stdout, stderr, code, timed_out = failure.stdout or b'', failure.stderr or b'', None, True
        observed = {"argv": prefix + argv, "exitCode": code, "timedOut": timed_out,
                    "stdoutSha256": hashlib.sha256(stdout).hexdigest(), "stderrSha256": hashlib.sha256(stderr).hexdigest()}
        if expected_access is not None:
            observed.update({"stdoutBase64": base64.b64encode(stdout[:1048576]).decode('ascii'),
                             "stderrBase64": base64.b64encode(stderr[:1048576]).decode('ascii'),
                             "stdoutBytes": len(stdout), "stderrBytes": len(stderr)})
        calls.append(observed)
        if code != 0 or stderr or timed_out:
            report.setdefault('firstCliFailure', observed)
            first = next((line for line in stderr.decode('utf8', errors='replace').splitlines() if line), None)
            report.setdefault('firstUnderlyingError', first if first in SAFE_DOCKER_ERRORS else
                              'UNREVIEWED_DOCKER_STDERR_SEE_RAW' if first else
                              'DOCKER_COMMAND_TIMEOUT' if timed_out else 'DOCKER_COMMAND_REJECTED')
        if timed_out:
            raise RuntimeError('DOCKER_COMMAND_TIMEOUT')
        if len(stdout) > 1048576 or len(stderr) > 1048576:
            raise RuntimeError("DOCKER_OUTPUT_LIMIT")
        if check and (code != 0 or (expected_access is not None and stderr)):
            raise RuntimeError("DOCKER_COMMAND_REJECTED")
        return completed

    root = Path(tempfile.mkdtemp(prefix="causetrail-node-test-only-"))
    os.chmod(root, 0o700)
    report = {"protocol": PROTOCOL, "scope": "TEST_ONLY", "status": "FAILED",
              "imageRef": IMAGE_REF, "imageId": IMAGE_ID, "privateRoot": str(root),
              "uid": os.getuid(), "dockerAccess": args.docker_access,
              "startedAtUnix": int(time.time()), "containerStarted": False,
              "workBudgetSeconds": WORK_BUDGET_SECONDS, "cleanupBudgetSeconds": CLEANUP_BUDGET_SECONDS,
              "workerDeployed": False, "formalAcceptance": "NOT_VERIFIED", "liveEnabled": False}
    container_id = None
    export_marker = os.urandom(12).hex()
    container_name = "causetrail-node-export-" + export_marker
    create_attempted = False
    error = None
    cleanup_error = None
    exported = root / "node.export"

    def owned_container(reference):
        values = json.loads(cli(["container", "inspect", reference]).stdout)
        if not isinstance(values, list) or len(values) != 1:
            raise RuntimeError("EXPORT_CONTAINER_OWNERSHIP_REJECTED")
        observed = values[0]
        labels = observed.get("Config", {}).get("Labels", {})
        observed_id = observed.get("Id", "")
        if (not re.fullmatch(r"[a-f0-9]{64}", observed_id)
                or (container_id is not None and observed_id != container_id)
                or observed.get("Name") != "/" + container_name or observed.get("Image") != IMAGE_ID
                or labels.get("causetrail.scope") != "TEST_ONLY_NODE_EXPORT"
                or labels.get("causetrail.export") != export_marker
                or observed.get("State", {}).get("Status") != "created"
                or observed.get("State", {}).get("Running") is not False or observed.get("Mounts")):
            raise RuntimeError("EXPORT_CONTAINER_OWNERSHIP_REJECTED")
        return observed_id

    try:
        if expected_access is not None and docker_cli_pin() != expected_access['dockerCli']['sha256']:
            raise RuntimeError('FIXED_DOCKER_CLI_REQUIRED')
        context = cli(["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"])
        endpoint = json.loads(context.stdout)
        if not isinstance(endpoint, str) or not re.fullmatch(r"unix:///[-A-Za-z0-9_./]+", endpoint):
            raise RuntimeError("LOCAL_UNIX_DOCKER_ENDPOINT_REQUIRED")
        if expected_access is not None and endpoint != expected_access['endpoint']:
            raise RuntimeError('FIXED_UNIX_DOCKER_ENDPOINT_REQUIRED')
        # Every mutation is bound to the inspected local socket, never a context default.
        prefix.extend(["--host", endpoint])
        if expected_access is not None:
            daemon = json.loads(cli(["info", "--format", "{{json .}}"]).stdout)
            security = daemon.get('SecurityOptions', [])
            if (daemon.get('ID') != expected_access['daemonId'] or not isinstance(security, list)
                    or 'name=rootless' in security or not any(value in ('name=seccomp,profile=builtin', 'name=seccomp,profile=default') for value in security)):
                raise RuntimeError("FIXED_DOCKER_DAEMON_REQUIRED")
            server = json.loads(cli(['version', '--format', '{{json .Server}}']).stdout)
            if (server.get('Version') != expected_access['daemonVersion'] or server.get('Os') != 'linux'
                    or server.get('Arch') != expected_access['architecture']):
                raise RuntimeError('FIXED_DOCKER_SERVER_REQUIRED')
            report["daemonId"] = daemon['ID']
            report['accessBindingSha256'] = hashlib.sha256(json.dumps(expected_access, sort_keys=True).encode()).hexdigest()
        images = json.loads(cli(["image", "inspect", IMAGE_REF]).stdout)
        if len(images) != 1:
            raise RuntimeError("PINNED_IMAGE_REQUIRED")
        image = images[0]
        if image.get("Id") != IMAGE_ID or image.get("Os") != "linux" or image.get("Config", {}).get("Volumes"):
            raise RuntimeError("PINNED_IMAGE_ID_OR_VOLUMES_REJECTED")
        machine = platform.machine()
        expected_arch = {"x86_64": ("amd64", 62), "aarch64": ("arm64", 183)}.get(machine)
        if expected_arch is None or image.get("Architecture") != expected_arch[0]:
            raise RuntimeError("PINNED_IMAGE_ARCHITECTURE_REJECTED")
        report.update({"endpoint": endpoint, "architecture": image["Architecture"],
                       "imageInspectSha256": hashlib.sha256(json.dumps(image, sort_keys=True).encode()).hexdigest()})
        create_attempted = True
        created = cli(["create", "--pull", "never", "--name", container_name,
                       "--label", "causetrail.scope=TEST_ONLY_NODE_EXPORT",
                       "--label", "causetrail.export=" + export_marker, "--read-only",
                       "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                       "--user", "10001:10001", "--entrypoint", "/usr/local/bin/node", IMAGE_ID, "--version"])
        candidate_id = created.stdout.decode().strip()
        if not re.fullmatch(r"[a-f0-9]{64}", candidate_id):
            raise RuntimeError("CREATED_CONTAINER_ID_REJECTED")
        container_id = candidate_id
        owned_container(container_id)
        node = root / "node"
        cli(["cp", container_id + ":/usr/local/bin/node", str(exported)])
        info = exported.lstat()
        expected_export_uid = 0 if args.docker_access == "SUDO_DOCKER_TEST_ONLY" else os.getuid()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != expected_export_uid
                or exported.resolve() != exported or not 1048576 <= info.st_size <= 268435456):
            raise RuntimeError("EXPORTED_NODE_FILE_REJECTED")
        content = exported.read_bytes()
        if (content[:7] != b"\x7fELF\x02\x01\x01" or struct.unpack_from("<H", content, 18)[0] != expected_arch[1]
                or struct.unpack_from("<H", content, 16)[0] not in (2, 3)):
            raise RuntimeError("EXPORTED_NODE_ELF_REJECTED")
        # sudo docker cp owns its export as root. Recreate reviewed bytes as the
        # current UID rather than changing owner or permissions through sudo.
        with node.open("xb") as stream:
            stream.write(content)
        os.chmod(node, 0o700)
        node_info = node.lstat()
        if (not stat.S_ISREG(node_info.st_mode) or node_info.st_nlink != 1 or node_info.st_uid != os.getuid()
                or node.resolve() != node or stat.S_IMODE(node_info.st_mode) != 0o700):
            raise RuntimeError("PRIVATE_NODE_FILE_REJECTED")
        exported.unlink()
        report["exportTemporaryFileCleanup"] = "REMOVED"
        if hashlib.sha256(node.read_bytes()).digest() != hashlib.sha256(content).digest():
            raise RuntimeError("EXPORTED_NODE_CHANGED")
        version = subprocess.run([str(node), "--version"], env=env, capture_output=True,
                                 timeout=bounded_timeout(work_deadline, 10), check=False)
        value = version.stdout.decode("ascii").strip()
        if (version.returncode != 0 or version.stderr or not re.fullmatch(r"v(?:2[0-9]|[3-9][0-9])\.\d+\.\d+", value)):
            raise RuntimeError("HOST_GLIBC_OR_NODE_VERSION_NOT_COMPATIBLE")
        report.update({"status": "EXTRACTED_TEST_ONLY", "nodePath": str(node),
                       "nodeSha256": hashlib.sha256(content).hexdigest(), "nodeBytes": len(content),
                       "nodeVersion": value, "elfMachine": expected_arch[1]})
    except Exception as caught:
        error = type(caught).__name__ + ":" + str(caught)[:160]
    finally:
        in_cleanup = True
        cleanup_deadline = min(cleanup_deadline, time.monotonic() + CLEANUP_BUDGET_SECONDS)
        if exported.exists() or exported.is_symlink():
            try:
                # Only the exact file in this invocation's private directory.
                exported.unlink()
                report["exportTemporaryFileCleanup"] = "REMOVED"
            except Exception:
                report["exportTemporaryFileCleanup"] = "NOT_CONFIRMED"
                cleanup_error = "EXPORT_TEMPORARY_FILE_CLEANUP_NOT_CONFIRMED"
        if create_attempted:
            try:
                # Lost create output does not establish ownership. Inspect the
                # fresh name and verify all identity fields before removing ID.
                owned_id = owned_container(container_id or container_name)
                removed = cli(["rm", "-f", owned_id], check=False)
                remaining = json.loads(cli(["container", "ls", "--all", "--no-trunc", "--format", "json",
                                            "--filter", "name=^/" + container_name + "$"]).stdout or b"[]")
                if removed.returncode != 0 or remaining not in ([], None):
                    raise RuntimeError("EXPORT_CONTAINER_CLEANUP_NOT_CONFIRMED")
                report["containerCleanup"] = "REMOVED_AND_ABSENT"
            except Exception:
                report["containerCleanup"] = "NOT_CONFIRMED"
                cleanup_error = cleanup_error or "EXPORT_CONTAINER_CLEANUP_NOT_CONFIRMED"
        else:
            report["containerCleanup"] = "NOT_CREATED"
        if expected_access is not None and report.get('firstCliFailure'):
            error = error or 'RuntimeError:DOCKER_CALL_NOT_CONFIRMED'
        if error or cleanup_error:
            report["status"] = "FAILED"
        if error:
            report["error"] = error
            report.setdefault('firstUnderlyingError', error.split(':', 1)[1] if re.fullmatch(r'[A-Z0-9_]+', error.split(':', 1)[1]) else 'NODE_EXTRACTION_FAILED_SEE_RAW')
        if cleanup_error:
            report["cleanupError"] = cleanup_error
        report["calls"] = calls
        report["containerId"] = container_id
        report["containerName"] = container_name
        report["retainedPrivateRoot"] = True
        with (root / "NODE_EXTRACTION.json").open("x", encoding="utf8") as stream:
            json.dump(report, stream, indent=2)
            stream.write("\n")
        print(json.dumps(report))
    return 1 if error or cleanup_error else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as failure:
        print(json.dumps({"protocol": PROTOCOL, "scope": "TEST_ONLY", "status": "REFUSED",
                          "error": str(failure)[:160], "formalAcceptance": "NOT_VERIFIED"}))
        sys.exit(1)
