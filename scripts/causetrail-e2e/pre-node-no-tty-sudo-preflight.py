"""Read-only sudo/context or USER_SOCKET context/Server checks before Node export.

No authentication prompt, retry, workspace, container or system configuration.
The Windows operator launcher saves raw output; this process writes no files.
"""
import argparse
import base64
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys

PROTOCOL = "causetrail-pre-node-no-tty-sudo-preflight-v1"
LEVEL = "PRE_NODE_NO_TTY_SUDO_PREFLIGHT"
USER_SOCKET_PROTOCOL = "causetrail-pre-node-no-tty-user-socket-preflight-v1"
USER_SOCKET_LEVEL = "PRE_NODE_NO_TTY_USER_SOCKET_PREFLIGHT"
TRANSPORT_PROTOCOL = "causetrail-no-node-wsl-transport-v1"
TRANSPORT_LEVEL = "PRE_DOCKER_NO_NODE_WSL_TRANSPORT"
INVENTORY_PROTOCOL = "causetrail-user-socket-inventory-v1"
INVENTORY_LEVEL = "READONLY_USER_SOCKET_INVENTORY"
WINDOWS_SID = "S-1-5-21-4275230604-61085315-700931950-1001"
ENDPOINT = "unix:///var/run/docker.sock"
COMMAND = ("/usr/bin/sudo", "-n", "--", "/usr/bin/docker", "context", "inspect",
           "--format", "{{json .Endpoints.docker.Host}}")
USER_SOCKET_COMMAND = COMMAND[3:]
USER_SOCKET_VERSION_COMMAND = ("/usr/bin/docker", "--host", ENDPOINT, "version", "--format", "{{json .Server}}")
USER_SOCKET_INFO_COMMAND = ("/usr/bin/docker", "--host", ENDPOINT, "info", "--format", "{{json .}}")
IMAGE_ID = "sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413"
USER_SOCKET_IMAGE_COMMAND = ("/usr/bin/docker", "--host", ENDPOINT, "image", "inspect", IMAGE_ID)
ENVIRONMENT = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/tmp"}
SAFE_ERRORS = {"sudo: interactive authentication is required", "sudo: a password is required",
               "sudo: no tty present and no askpass program specified"}
USER_SOCKET_SAFE_ERRORS = {"permission denied while trying to connect to the docker API at unix:///var/run/docker.sock"}
LIMIT = 65536
SESSION_PROTOCOL = 'causetrail-wsl-transport-session-v1'


def proc_terminal_identity():
    """Observe the kernel session fields without confusing stdio with ctty."""
    try:
        raw = Path('/proc/self/stat').read_bytes()
        # comm may contain spaces and parentheses; fields follow its final ')'.
        fields = raw.decode('ascii').rsplit(')', 1)[1].split()
        return {"status": "OBSERVED", "sha256": hashlib.sha256(raw).hexdigest(),
                "processGroupId": int(fields[2]), "sessionId": int(fields[3]),
                "ttyNumber": int(fields[4]), "foregroundProcessGroupId": int(fields[5])}
    except Exception:
        return {"status": "NOT_OBSERVED"}


def controlling_terminal_observation():
    # O_NOCTTY does not detach an inherited controlling terminal. It only prevents
    # this open from acquiring one, so successful /dev/tty access still rejects.
    observed = {"path": "/dev/tty", "openSucceeded": False, "openErrno": None,
                "descriptorType": None, "deviceMajor": None, "deviceMinor": None,
                "isTTY": None, "foregroundProcessGroupId": None, "foregroundErrno": None}
    descriptor = None
    try:
        descriptor = os.open('/dev/tty', os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
        observed['openSucceeded'] = True
        value = os.fstat(descriptor)
        observed.update({"descriptorType": "CHAR_DEVICE" if stat.S_ISCHR(value.st_mode) else "OTHER",
                         "deviceMajor": os.major(value.st_rdev), "deviceMinor": os.minor(value.st_rdev),
                         "isTTY": os.isatty(descriptor)})
        try:
            observed['foregroundProcessGroupId'] = os.tcgetpgrp(descriptor)
        except OSError as failure:
            observed['foregroundErrno'] = failure.errno
    except OSError as failure:
        observed['openErrno'] = failure.errno
    finally:
        if descriptor is not None:
            os.close(descriptor)
    controlling_tty = True if observed['openSucceeded'] else (
        False if observed['openErrno'] in (errno.ENXIO, errno.ENODEV, errno.ENOENT) else None)
    return controlling_tty, observed


def process_identity(include_groups=False):
    import pwd
    descriptor = os.fstat(0)
    controlling_tty, tty_observation = controlling_terminal_observation()
    identity = {"uid": os.getuid(), "gid": os.getgid(), "user": pwd.getpwuid(os.getuid()).pw_name,
            "pid": os.getpid(), "ppid": os.getppid(), "sessionId": os.getsid(0),
            "processGroupId": os.getpgrp(), "stdinIsTTY": os.isatty(0),
            "stdoutIsTTY": os.isatty(1), "stderrIsTTY": os.isatty(2),
            "stdinFdType": "PIPE" if stat.S_ISFIFO(descriptor.st_mode) else "OTHER",
            "controllingTTY": controlling_tty, "controllingTTYObservation": tty_observation,
            "procTerminalIdentity": proc_terminal_identity()}
    if include_groups:
        identity["groups"] = os.getgroups()
    return identity


def session_transport_bootstrap(script, args, *, process_factory=None, identity_reader=None, signal_api=None, group_killer=None):
    """Explicit transport-only child session. This never authenticates or calls Docker."""
    injected = any(value is not None for value in (process_factory, identity_reader, signal_api, group_killer))
    report = {'protocol': SESSION_PROTOCOL, 'scope': 'TRANSPORT_ONLY', 'status': 'STOP_SESSION_TRANSPORT',
              'physicalTransport': 'INJECTED_TEST_ONLY' if injected else 'WSL_REAL_PYTHON_SESSION_BOOTSTRAP',
              'launchNonce': args.launch_nonce, 'scriptSha256': args.expected_sha256,
              'windowsSid': args.windows_sid, 'parentIdentity': None, 'child': None, 'probe': None,
              'containersCreated': 0, 'dockerCommandsExecuted': 0, 'workerVerified': False,
              'formalAcceptance': 'NOT_VERIFIED', 'liveEnabled': False, 'firstUnderlyingError': None}
    child, handlers, received_signal = None, {}, None
    signal_ops = signal_api if signal_api is not None else signal
    kill_group = group_killer if group_killer is not None else os.killpg
    stdout, stderr = b'', b''
    timed_out, reaped, cleanup_confirmed, reap_attempted = False, False, False, False
    argv = [sys.executable, '-I', '-B', str(script), '--expected-sha256', args.expected_sha256,
            '--windows-sid', args.windows_sid, '--docker-access', 'TRANSPORT_ONLY', '--launch-nonce', args.launch_nonce]

    def terminate_group(number):
        try:
            kill_group(child.pid, number)
            return True
        except ProcessLookupError:
            return True
        except OSError:
            return False

    def interrupted(number, _frame):
        nonlocal received_signal
        received_signal = received_signal or number
        if child is not None:
            terminate_group(signal_ops.SIGTERM)

    def bounded_reap():
        nonlocal stdout, stderr, reaped, cleanup_confirmed, reap_attempted
        reap_attempted = True
        terminated = terminate_group(signal_ops.SIGTERM)
        try:
            stdout, stderr = child.communicate(timeout=2)
            reaped = child.returncode is not None
            cleanup_confirmed = terminated and reaped
        except subprocess.TimeoutExpired:
            killed = terminate_group(signal_ops.SIGKILL)
            try:
                stdout, stderr = child.communicate(timeout=2)
                reaped = child.returncode is not None
                cleanup_confirmed = killed and reaped
            except subprocess.TimeoutExpired as failure:
                stdout, stderr = failure.output or b'', failure.stderr or b''
            except Exception:
                cleanup_confirmed = False
        except Exception:
            cleanup_confirmed = False

    try:
        if (args.docker_access != 'TRANSPORT_ONLY' or args.windows_sid != WINDOWS_SID
                or not isinstance(args.launch_nonce, str) or re.fullmatch(r'[a-f0-9]{32}', args.launch_nonce) is None):
            raise ValueError('SESSION_TRANSPORT_BINDING_REJECTED')
        parent = (identity_reader if identity_reader is not None else process_identity)()
        report['parentIdentity'] = parent
        if (parent['uid'] != 1000 or parent['gid'] != 1000 or parent['user'] != 'zrj'
                or parent['stdinIsTTY'] or parent['stdoutIsTTY'] or parent['stderrIsTTY'] or parent['stdinFdType'] != 'PIPE'):
            raise ValueError('SESSION_PARENT_PIPE_IDENTITY_REJECTED')
        if not injected and (sys.platform != 'linux' or dict(os.environ) != ENVIRONMENT):
            raise ValueError('FIXED_LINUX_ENVIRONMENT_REQUIRED')
        for number in [signal_ops.SIGTERM, signal_ops.SIGINT, signal_ops.SIGHUP]:
            handlers[number] = signal_ops.getsignal(number)
            signal_ops.signal(number, interrupted)
        child = (process_factory if process_factory is not None else subprocess.Popen)(argv,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=dict(ENVIRONMENT),
            shell=False, start_new_session=True, close_fds=True)
        if received_signal is not None:
            terminate_group(signal_ops.SIGTERM)
        try:
            stdout, stderr = child.communicate(input=b'', timeout=10)
            reaped = child.returncode is not None
            cleanup_confirmed = reaped
        except subprocess.TimeoutExpired as failure:
            timed_out = True
            stdout, stderr = failure.output or b'', failure.stderr or b''
            bounded_reap()
        try:
            report['probe'] = json.loads(stdout.decode('utf8'))
        except (ValueError, UnicodeError):
            pass
        value = report['probe'] or {}
        identity = value.get('identity') or {}
        if (timed_out or received_signal is not None or not reaped or not cleanup_confirmed or child.returncode != 0 or stderr
                or len(stdout) > LIMIT or value.get('protocol') != TRANSPORT_PROTOCOL
                or value.get('status') != 'PASS_NO_NODE_WSL_TRANSPORT' or value.get('windowsSid') != args.windows_sid
                or value.get('launchNonce') != args.launch_nonce or value.get('scriptSha256') != args.expected_sha256
                or value.get('isolatedPython') != 1 or value.get('dontWriteBytecode') is not True
                or value.get('commandCount') != 0 or value.get('containersCreated') != 0
                or identity.get('pid') != child.pid or identity.get('sessionId') != child.pid
                or identity.get('processGroupId') != child.pid or identity.get('ppid') != parent['pid']
                or identity.get('controllingTTY') is not False or identity.get('stdinFdType') != 'PIPE'
                or any(identity.get(key) is not False for key in ['stdinIsTTY', 'stdoutIsTTY', 'stderrIsTTY'])):
            raise ValueError('SESSION_CHILD_TRANSPORT_NOT_CONFIRMED')
        report['status'] = 'PASS_SESSION_TRANSPORT'
    except Exception as failure:
        message = str(failure)
        report['firstUnderlyingError'] = message if re.fullmatch(r'[A-Z0-9_]+', message) else 'SESSION_BOOTSTRAP_FAILED_SEE_CHILD_RAW'
        if child is not None and not reaped and not reap_attempted:
            bounded_reap()
    finally:
        if child is not None:
            report['child'] = {'argv': argv, 'pid': child.pid, 'exitCode': child.returncode,
                'signal': -child.returncode if child.returncode is not None and child.returncode < 0 else received_signal,
                'timedOut': timed_out, 'reaped': reaped, 'cleanupConfirmed': cleanup_confirmed,
                'stdoutBase64': base64.b64encode(stdout).decode('ascii'), 'stderrBase64': base64.b64encode(stderr).decode('ascii'),
                'stdoutBytes': len(stdout), 'stderrBytes': len(stderr),
                'stdoutSha256': hashlib.sha256(stdout).hexdigest(), 'stderrSha256': hashlib.sha256(stderr).hexdigest()}
        for number, previous in handlers.items():
            signal_ops.signal(number, previous)
    return report


def docker_cli_pin():
    script = Path("/usr/bin/docker")
    info = script.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or script.resolve() != script
            or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022):
        raise ValueError("DOCKER_CLI_FILE_SOURCE_REJECTED")
    return {"path": str(script), "sha256": hashlib.sha256(script.read_bytes()).hexdigest(),
            "uid": info.st_uid, "gid": info.st_gid, "mode": stat.S_IMODE(info.st_mode)}


def probe(windows_sid, *, docker_access="SUDO_DOCKER_TEST_ONLY", runner=None, identity=None, cli_pin_reader=None):
    injected = runner is not None or identity is not None or cli_pin_reader is not None
    transport = docker_access == "TRANSPORT_ONLY"
    inventory = docker_access == "USER_SOCKET_INVENTORY"
    user_socket = docker_access in ("USER_SOCKET", "USER_SOCKET_INVENTORY")
    command = () if transport else USER_SOCKET_COMMAND if user_socket else COMMAND
    success = ("PASS_NO_NODE_WSL_TRANSPORT" if transport else "PASS_READONLY_USER_SOCKET_INVENTORY" if inventory
               else "PASS_PYTHON_USER_SOCKET_BOOTSTRAP_PREREQUISITES" if user_socket else "PASS_PYTHON_BOOTSTRAP_PREREQUISITES")
    report = {"protocol": TRANSPORT_PROTOCOL if transport else INVENTORY_PROTOCOL if inventory else USER_SOCKET_PROTOCOL if user_socket else PROTOCOL,
              "evidenceLevel": TRANSPORT_LEVEL if transport else INVENTORY_LEVEL if inventory else USER_SOCKET_LEVEL if user_socket else LEVEL,
              "physicalTransport": "INJECTED_TEST_ONLY" if injected else "WSL_REAL_PRE_NODE_PYTHON",
              "status": "STOP_PRE_NODE_PREFLIGHT", "windowsSid": windows_sid,
              "identity": identity, "command": list(command), "commandCount": 0,
              "exitCode": None, "timedOut": False, "endpoint": None,
              "containersCreated": 0, "nodeRuntimeUsed": False, "workerVerified": False,
              "laterStepsExecuted": 0, "formalAcceptance": "NOT_VERIFIED", "liveEnabled": False,
              "stdoutBase64": "", "stderrBase64": "", "firstUnderlyingError": None}
    if user_socket:
        report.update({"dockerAccess": "USER_SOCKET", "requiredDockerGroup": 986,
                       "socketAccessVerified": False, "engineVerified": False,
                       "daemonIdentityVerified": False, "authenticationPrompts": 0, "sudoFallbackAllowed": False,
                       "commands": [list(USER_SOCKET_COMMAND), list(USER_SOCKET_VERSION_COMMAND)], "observations": []})
        if inventory:
            report["commands"].extend([list(USER_SOCKET_INFO_COMMAND), list(USER_SOCKET_IMAGE_COMMAND)])
    if transport:
        report.update({"commands": [], "dockerCommandsExecuted": 0, "authenticationPrompts": 0})
    stdout, stderr = b"", b""
    def execute_once(argv):
        nonlocal stdout, stderr
        report["commandCount"] += 1
        report["exitCode"] = None
        execute = runner if runner is not None else subprocess.run
        exit_code, timed_out = None, False
        stdout, stderr = b"", b""
        try:
            completed = execute(list(argv), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, env=dict(ENVIRONMENT), timeout=8,
                                check=False, shell=False)
            stdout, stderr = completed.stdout, completed.stderr
            exit_code = completed.returncode
            report["exitCode"] = exit_code
            if len(stdout) > LIMIT or len(stderr) > LIMIT:
                raise ValueError("CONTEXT_OUTPUT_LIMIT")
            if exit_code != 0 or stderr:
                raise ValueError("USER_SOCKET_CONTEXT_NOT_CONFIRMED" if user_socket else "SUDO_CONTEXT_NOT_CONFIRMED")
            return completed
        except subprocess.TimeoutExpired as failure:
            stdout, stderr = failure.stdout or b"", failure.stderr or b""
            timed_out = True
            raise
        finally:
            if user_socket:
                report["observations"].append({"command": list(argv), "exitCode": exit_code, "timedOut": timed_out,
                    "stdoutBytes": len(stdout), "stderrBytes": len(stderr),
                    "stdoutSha256": hashlib.sha256(stdout).hexdigest(), "stderrSha256": hashlib.sha256(stderr).hexdigest(),
                    "stdoutBase64": base64.b64encode(stdout[:LIMIT]).decode("ascii"),
                    "stderrBase64": base64.b64encode(stderr[:LIMIT]).decode("ascii"),
                    "outputTruncated": len(stdout) > LIMIT or len(stderr) > LIMIT})
    try:
        if docker_access not in ("USER_SOCKET", "SUDO_DOCKER_TEST_ONLY", "TRANSPORT_ONLY", "USER_SOCKET_INVENTORY"):
            raise ValueError("DOCKER_ACCESS_MODE_REJECTED")
        if windows_sid != WINDOWS_SID:
            raise ValueError("WINDOWS_SID_BINDING_REJECTED")
        current = identity if identity is not None else process_identity(include_groups=user_socket)
        report["identity"] = current
        if current["uid"] != 1000 or current["gid"] != 1000 or current["user"] != "zrj":
            raise ValueError("LINUX_IDENTITY_REJECTED")
        if user_socket and (not isinstance(current.get("groups"), (list, tuple))
                            or not all(type(group) is int for group in current["groups"])
                            or 986 not in current["groups"]):
            raise ValueError("LINUX_DOCKER_GROUP_REQUIRED")
        if (current["stdinIsTTY"] or current["stdoutIsTTY"] or current["stderrIsTTY"]
                or current["stdinFdType"] != "PIPE" or current["controllingTTY"] is not False):
            raise ValueError("NO_TTY_PIPE_REQUIRED")
        if not injected and (sys.platform != "linux" or dict(os.environ) != ENVIRONMENT):
            raise ValueError("FIXED_LINUX_ENVIRONMENT_REQUIRED")
        if transport:
            report["status"] = success
            return report
        execute_once(command)
        endpoint = json.loads(stdout.decode("utf-8"))
        report["endpoint"] = endpoint if isinstance(endpoint, str) else None
        if endpoint != ENDPOINT:
            raise ValueError("FIXED_UNIX_ENDPOINT_REQUIRED")
        if user_socket:
            execute_once(USER_SOCKET_VERSION_COMMAND)
            server = json.loads(stdout.decode("utf-8"))
            if (not isinstance(server, dict) or server.get("Os") != "linux"
                    or server.get("Version") != "29.9.3" or server.get("Arch") != "amd64"):
                raise ValueError("FIXED_DOCKER_SERVER_REQUIRED")
            report.update({"socketAccessVerified": True, "engineVerified": True,
                           "server": {"Os": server["Os"], "Version": server["Version"], "Arch": server["Arch"]}})
        if inventory:
            execute_once(USER_SOCKET_INFO_COMMAND)
            daemon = json.loads(stdout.decode("utf-8"))
            security = daemon.get("SecurityOptions", []) if isinstance(daemon, dict) else []
            daemon_id = daemon.get("ID") if isinstance(daemon, dict) else None
            if (not isinstance(daemon_id, str) or not daemon_id or len(daemon_id) > 128
                    or not all(char.isascii() and (char.isalnum() or char in ":_-") for char in daemon_id)
                    or not isinstance(security, list) or any(value == "name=rootless" for value in security)
                    or not any(value in ("name=seccomp,profile=builtin", "name=seccomp,profile=default") for value in security)):
                raise ValueError("DOCKER_DAEMON_INVENTORY_REJECTED")
            execute_once(USER_SOCKET_IMAGE_COMMAND)
            image = json.loads(stdout.decode("utf-8"))
            if (not isinstance(image, list) or len(image) != 1 or image[0].get("Id") != IMAGE_ID
                    or image[0].get("Os") != "linux" or image[0].get("Architecture") != "amd64"
                    or image[0].get("Config", {}).get("Volumes")):
                raise ValueError("DOCKER_IMAGE_INVENTORY_REJECTED")
            cli_pin = (cli_pin_reader if cli_pin_reader is not None else docker_cli_pin)()
            report["inventory"] = {"endpoint": ENDPOINT, "daemonId": daemon_id, "daemonVersion": "29.9.3",
                "architecture": "amd64", "imageId": IMAGE_ID, "dockerCli": cli_pin}
        report["status"] = success
    except subprocess.TimeoutExpired as failure:
        stdout, stderr = failure.stdout or b"", failure.stderr or b""
        report["timedOut"] = True
        report["errorCode"] = "USER_SOCKET_DOCKER_TIMEOUT" if user_socket else "SUDO_CONTEXT_TIMEOUT"
    except Exception as failure:
        message = str(failure)
        report["errorCode"] = message if message.isascii() and message.replace("_", "").isalnum() else "PRE_NODE_PROBE_FAILED"
    finally:
        report.update({"stdoutBytes": len(stdout), "stderrBytes": len(stderr),
                       "stdoutSha256": hashlib.sha256(stdout).hexdigest(),
                       "stderrSha256": hashlib.sha256(stderr).hexdigest(),
                       "stdoutBase64": base64.b64encode(stdout[:LIMIT]).decode("ascii"),
                       "stderrBase64": base64.b64encode(stderr[:LIMIT]).decode("ascii"),
                       "outputTruncated": len(stdout) > LIMIT or len(stderr) > LIMIT})
        if report["status"] != success:
            lines = stderr.decode("utf-8", errors="replace").splitlines()
            first = next((line for line in lines if line), None)
            safe_errors = USER_SOCKET_SAFE_ERRORS if user_socket else SAFE_ERRORS
            report["firstUnderlyingError"] = first if first in safe_errors else (
                "UNREVIEWED_STDERR_SEE_FROZEN_EVIDENCE" if first else report.get("errorCode"))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--windows-sid", required=True)
    parser.add_argument('--session-bootstrap', action='store_true')
    parser.add_argument('--launch-nonce')
    parser.add_argument("--docker-access", choices=("SUDO_DOCKER_TEST_ONLY", "USER_SOCKET", "TRANSPORT_ONLY", "USER_SOCKET_INVENTORY"), default="SUDO_DOCKER_TEST_ONLY")
    args = parser.parse_args()
    script = Path(__file__).absolute()
    info = script.lstat()
    if (sys.platform != "linux" or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or script.resolve() != script or hashlib.sha256(script.read_bytes()).hexdigest() != args.expected_sha256):
        raise ValueError("PRE_NODE_SCRIPT_PIN_REJECTED")
    if args.session_bootstrap:
        report = session_transport_bootstrap(script, args)
        print(json.dumps(report, separators=(',', ':')))
        return 0 if report['status'] == 'PASS_SESSION_TRANSPORT' else 1
    if args.launch_nonce is not None and (args.docker_access != 'TRANSPORT_ONLY'
                                          or re.fullmatch(r'[a-f0-9]{32}', args.launch_nonce) is None):
        raise ValueError('SESSION_CHILD_NONCE_REJECTED')
    report = probe(args.windows_sid, docker_access=args.docker_access)
    if args.launch_nonce is not None:
        report.update({'launchNonce': args.launch_nonce, 'scriptSha256': args.expected_sha256,
                       'isolatedPython': sys.flags.isolated, 'dontWriteBytecode': sys.dont_write_bytecode})
    print(json.dumps(report, separators=(",", ":")))
    return 0 if report["status"] in ("PASS_PYTHON_BOOTSTRAP_PREREQUISITES", "PASS_PYTHON_USER_SOCKET_BOOTSTRAP_PREREQUISITES",
                                    "PASS_NO_NODE_WSL_TRANSPORT", "PASS_READONLY_USER_SOCKET_INVENTORY") else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        requested_user_socket = any(sys.argv[index:index + 2] == ["--docker-access", "USER_SOCKET"]
                                    for index in range(1, len(sys.argv)))
        requested_transport = any(sys.argv[index:index + 2] == ["--docker-access", "TRANSPORT_ONLY"] for index in range(1, len(sys.argv)))
        requested_inventory = any(sys.argv[index:index + 2] == ["--docker-access", "USER_SOCKET_INVENTORY"] for index in range(1, len(sys.argv)))
        print(json.dumps({"protocol": TRANSPORT_PROTOCOL if requested_transport else INVENTORY_PROTOCOL if requested_inventory else USER_SOCKET_PROTOCOL if requested_user_socket else PROTOCOL,
                          "evidenceLevel": TRANSPORT_LEVEL if requested_transport else INVENTORY_LEVEL if requested_inventory else USER_SOCKET_LEVEL if requested_user_socket else LEVEL,
                          "status": "STOP_PRE_NODE_PREFLIGHT", "firstUnderlyingError": "PRE_NODE_SCRIPT_PIN_OR_ENTRY_REJECTED",
                          "physicalTransport": "ENTRY_REJECTED_NOT_OBSERVED", "commandCount": 0,
                          "laterStepsExecuted": 0, "containersCreated": 0, "nodeRuntimeUsed": False,
                          "workerVerified": False, "formalAcceptance": "NOT_VERIFIED", "liveEnabled": False}))
        sys.exit(1)
