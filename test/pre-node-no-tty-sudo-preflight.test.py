"""Offline fault injection only. Never invokes WSL, sudo or Docker."""
import hashlib
import base64
import importlib.util
import json
import errno
import stat
from pathlib import Path
import subprocess
import sys
import unittest
from types import SimpleNamespace
from unittest import mock

script = Path(__file__).resolve().parents[1] / "scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py"
spec = importlib.util.spec_from_file_location("pre_node_probe", script)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class PreNodeProbeTests(unittest.TestCase):
    def identity(self, **changes):
        return dict(uid=1000, gid=1000, user="zrj", pid=101, ppid=100, sessionId=90,
                    processGroupId=101, stdinIsTTY=False, stdoutIsTTY=False,
                    stderrIsTTY=False, stdinFdType="PIPE", controllingTTY=False, **changes)

    def run_case(self, *, stdout=b'"unix:///var/run/docker.sock"\n', stderr=b"", exit_code=0,
                 identity=None, sid=probe.WINDOWS_SID, timeout=False):
        calls = []
        def runner(argv, **kwargs):
            calls.append((argv, kwargs))
            if timeout:
                raise subprocess.TimeoutExpired(argv, 8, output=stdout, stderr=stderr)
            return subprocess.CompletedProcess(argv, exit_code, stdout, stderr)
        value = probe.probe(sid, runner=runner, identity=identity or self.identity())
        return value, calls

    def assert_stopped(self, value):
        self.assertEqual(value["status"], "STOP_PRE_NODE_PREFLIGHT")
        self.assertEqual(value["containersCreated"], 0)
        self.assertEqual(value["laterStepsExecuted"], 0)
        self.assertFalse(value["nodeRuntimeUsed"])
        self.assertFalse(value["workerVerified"])

    def test_success_uses_one_fixed_no_prompt_context_command_and_separate_evidence_level(self):
        value, calls = self.run_case()
        self.assertEqual(value["status"], "PASS_PYTHON_BOOTSTRAP_PREREQUISITES")
        self.assertEqual(value["evidenceLevel"], "PRE_NODE_NO_TTY_SUDO_PREFLIGHT")
        self.assertEqual(value["physicalTransport"], "INJECTED_TEST_ONLY")
        self.assertFalse(value["workerVerified"])
        self.assertEqual(value["laterStepsExecuted"], 0)
        self.assertEqual(len(calls), 1)
        argv, options = calls[0]
        self.assertEqual(argv, list(probe.COMMAND))
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertEqual(options["env"], probe.ENVIRONMENT)
        self.assertFalse(options["shell"])
        self.assertNotIn("start_new_session", options)
        self.assertNotIn("-S", argv)
        self.assertNotIn("-v", argv)
        self.assertNotIn("create", argv)

    def test_authentication_failure_retains_first_underlying_error_and_raw_bytes_without_retry(self):
        for line in sorted(probe.SAFE_ERRORS):
            with self.subTest(line=line):
                raw = (line + "\n").encode()
                value, calls = self.run_case(stdout=b"", stderr=raw, exit_code=1)
                self.assert_stopped(value)
                self.assertEqual(value["firstUnderlyingError"], line)
                self.assertEqual(value["exitCode"], 1)
                self.assertEqual(value["stderrSha256"], hashlib.sha256(raw).hexdigest())
                self.assertEqual(len(calls), 1)

    def test_wrong_windows_or_linux_identity_stops_before_sudo(self):
        for changes in [dict(sid="wrong-sid"), dict(identity={**self.identity(), "uid": 0}),
                        dict(identity={**self.identity(), "user": "root"})]:
            with self.subTest(changes=changes):
                value, calls = self.run_case(**changes)
                self.assert_stopped(value)
                self.assertEqual(calls, [])

    def test_tty_controlling_terminal_and_nonpipe_descriptors_stop_before_sudo(self):
        for key, changed in [("stdinIsTTY", True), ("stdoutIsTTY", True), ("stderrIsTTY", True),
                             ("controllingTTY", True), ("controllingTTY", None), ("stdinFdType", "OTHER")]:
            with self.subTest(key=key):
                value, calls = self.run_case(identity={**self.identity(), key: changed})
                self.assert_stopped(value)
                self.assertEqual(calls, [])

    def test_invalid_json_remote_endpoint_and_unexpected_stderr_refuse(self):
        for stdout, stderr in [(b"not-json", b""), (json.dumps("tcp://host:2375").encode(), b""),
                               (json.dumps(probe.ENDPOINT).encode(), b"SYNTHETIC_PRIVATE_DETAIL\n")]:
            with self.subTest(stdout=stdout):
                value, calls = self.run_case(stdout=stdout, stderr=stderr)
                self.assert_stopped(value)
                self.assertEqual(len(calls), 1)
                self.assertNotEqual(value["firstUnderlyingError"], "SYNTHETIC_PRIVATE_DETAIL")

    def test_nonzero_without_stderr_and_signal_cannot_pass(self):
        for code in [1, -15]:
            value, calls = self.run_case(exit_code=code)
            self.assert_stopped(value)
            self.assertEqual(value["exitCode"], code)
            self.assertEqual(len(calls), 1)

    def test_timeout_preserves_first_error_and_never_retries_or_runs_later_steps(self):
        raw = b"sudo: interactive authentication is required\n"
        value, calls = self.run_case(timeout=True, stderr=raw)
        self.assert_stopped(value)
        self.assertTrue(value["timedOut"])
        self.assertEqual(value["firstUnderlyingError"], raw.decode().strip())
        self.assertEqual(len(calls), 1)

    def test_output_limit_is_fail_closed(self):
        value, calls = self.run_case(stdout=b"x" * (probe.LIMIT + 1))
        self.assert_stopped(value)
        self.assertTrue(value["outputTruncated"])
        self.assertEqual(value["errorCode"], "CONTEXT_OUTPUT_LIMIT")
        self.assertEqual(len(calls), 1)

    def test_rejected_script_pin_exits_before_probe_with_no_later_steps(self):
        completed = subprocess.run([sys.executable, "-I", "-B", str(script), "--expected-sha256",
                                    "0" * 64, "--windows-sid", probe.WINDOWS_SID],
                                   capture_output=True, timeout=10, check=False)
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(completed.stderr, b"")
        value = json.loads(completed.stdout)
        self.assert_stopped(value)
        self.assertEqual(value["commandCount"], 0)
        self.assertEqual(value["physicalTransport"], "ENTRY_REJECTED_NOT_OBSERVED")


class UserSocketProbeTests(unittest.TestCase):
    def identity(self, **changes):
        return {**PreNodeProbeTests().identity(), "groups": [986, 1000], **changes}

    def run_case(self, replies=None, identity=None):
        if replies is None:
            replies = [(0, json.dumps(probe.ENDPOINT).encode(), b""),
                       (0, json.dumps(dict(Os="linux", Version="29.9.3", Arch="amd64")).encode(), b"")]
        remaining, calls = list(replies), []
        def runner(argv, **kwargs):
            calls.append((argv, kwargs))
            reply = remaining.pop(0)
            if isinstance(reply, Exception):
                raise reply
            code, stdout, stderr = reply
            return subprocess.CompletedProcess(argv, code, stdout, stderr)
        value = probe.probe(probe.WINDOWS_SID, docker_access="USER_SOCKET", runner=runner,
                            identity=identity or self.identity())
        return value, calls

    def assert_stopped(self, value):
        PreNodeProbeTests().assert_stopped(value)
        self.assertFalse(value["socketAccessVerified"])
        self.assertFalse(value["sudoFallbackAllowed"])
        self.assertFalse(value["daemonIdentityVerified"])

    def test_success_uses_two_fixed_direct_commands_with_distinct_bootstrap_evidence(self):
        value, calls = self.run_case()
        self.assertEqual(value["protocol"], probe.USER_SOCKET_PROTOCOL)
        self.assertEqual(value["evidenceLevel"], "PRE_NODE_NO_TTY_USER_SOCKET_PREFLIGHT")
        self.assertEqual(value["status"], "PASS_PYTHON_USER_SOCKET_BOOTSTRAP_PREREQUISITES")
        self.assertTrue(value["socketAccessVerified"])
        self.assertTrue(value["engineVerified"])
        self.assertFalse(value["workerVerified"])
        self.assertFalse(value["daemonIdentityVerified"])
        self.assertEqual(value["commandCount"], 2)
        self.assertEqual([call[0] for call in calls], [list(probe.USER_SOCKET_COMMAND), list(probe.USER_SOCKET_VERSION_COMMAND)])
        for argv, options in calls:
            self.assertEqual(argv[0], "/usr/bin/docker")
            self.assertEqual(options["stdin"], subprocess.DEVNULL)
            self.assertEqual(options["env"], probe.ENVIRONMENT)
            self.assertFalse(options["shell"])
            self.assertNotIn("sudo", " ".join(argv))
            self.assertFalse(any(part in argv for part in ["create", "start", "rm"]))
        for observation in value["observations"]:
            raw = base64.b64decode(observation["stdoutBase64"])
            self.assertEqual(hashlib.sha256(raw).hexdigest(), observation["stdoutSha256"])
            self.assertEqual(observation["stderrBytes"], 0)

    def test_wrong_identity_or_missing_effective_docker_group_stops_before_commands(self):
        for changes in [dict(uid=0), dict(gid=0), dict(user="root"), dict(groups=[1000]), dict(groups=["986", 1000]), dict(groups=None)]:
            value, calls = self.run_case(identity=self.identity(**changes))
            self.assert_stopped(value)
            self.assertEqual(calls, [])

    def test_tty_and_nonpipe_refuse_user_socket_without_authentication_fallback(self):
        for key, changed in [("stdinIsTTY", True), ("stdoutIsTTY", True), ("stderrIsTTY", True),
                             ("controllingTTY", True), ("stdinFdType", "OTHER")]:
            value, calls = self.run_case(identity=self.identity(**{key: changed}))
            self.assert_stopped(value)
            self.assertEqual(calls, [])

    def test_context_failure_freezes_permission_first_error_and_stops_before_server(self):
        raw = (next(iter(probe.USER_SOCKET_SAFE_ERRORS)) + "\n").encode()
        value, calls = self.run_case([(1, b"", raw)])
        self.assert_stopped(value)
        self.assertEqual(len(calls), 1)
        self.assertEqual(value["firstUnderlyingError"], raw.decode().strip())
        self.assertEqual(base64.b64decode(value["stderrBase64"]), raw)
        self.assertEqual(value["stderrSha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(value["observations"][0]["exitCode"], 1)

    def test_server_refusal_and_timeout_preserve_each_raw_observation_without_retry(self):
        context = (0, json.dumps(probe.ENDPOINT).encode(), b"")
        raw = (next(iter(probe.USER_SOCKET_SAFE_ERRORS)) + "\n").encode()
        for second in [(1, b"", raw), subprocess.TimeoutExpired(list(probe.USER_SOCKET_VERSION_COMMAND), 8, output=b"", stderr=raw)]:
            value, calls = self.run_case([context, second])
            self.assert_stopped(value)
            self.assertEqual(len(calls), 2)
            self.assertEqual(value["firstUnderlyingError"], raw.decode().strip())
            self.assertEqual(value["observations"][0]["exitCode"], 0)
            self.assertEqual(base64.b64decode(value["observations"][1]["stderrBase64"]), raw)
            self.assertEqual(value["timedOut"], isinstance(second, Exception))
            self.assertEqual(value["exitCode"], None if isinstance(second, Exception) else 1)

    def test_wrong_endpoint_or_server_and_zero_exit_stderr_fail_closed(self):
        value, calls = self.run_case([(0, json.dumps("unix:///run/other.sock").encode(), b"")])
        self.assert_stopped(value)
        self.assertEqual(len(calls), 1)
        context = (0, json.dumps(probe.ENDPOINT).encode(), b"")
        for second in [(0, b"not-json", b""), (0, b'{"Os":"linux","Version":"29.9.2","Arch":"amd64"}', b""),
                       (0, b'{"Os":"windows","Version":"29.9.3","Arch":"amd64"}', b""),
                       (0, b'{"Os":"linux","Version":"29.9.3","Arch":"arm64"}', b""),
                       (0, b"{}", b"SYNTHETIC_UNKNOWN_STDERR\n")]:
            value, calls = self.run_case([context, second])
            self.assert_stopped(value)
            self.assertEqual(len(calls), 2)
            self.assertNotEqual(value["firstUnderlyingError"], "SYNTHETIC_UNKNOWN_STDERR")

    def test_rejected_user_socket_script_pin_retains_distinct_level_before_commands(self):
        completed = subprocess.run([sys.executable, "-I", "-B", str(script), "--expected-sha256", "0" * 64,
                                    "--windows-sid", probe.WINDOWS_SID, "--docker-access", "USER_SOCKET"],
                                   capture_output=True, timeout=10, check=False)
        self.assertEqual(completed.returncode, 1)
        value = json.loads(completed.stdout)
        self.assertEqual(value["protocol"], probe.USER_SOCKET_PROTOCOL)
        self.assertEqual(value["evidenceLevel"], probe.USER_SOCKET_LEVEL)
        self.assertEqual(value["commandCount"], 0)
        self.assertEqual(value["physicalTransport"], "ENTRY_REJECTED_NOT_OBSERVED")


class TransportAndInventoryTests(unittest.TestCase):
    def test_transport_requires_no_group_node_or_docker_command(self):
        calls = []
        value = probe.probe(probe.WINDOWS_SID, docker_access="TRANSPORT_ONLY",
                            identity=PreNodeProbeTests().identity(), runner=lambda *args, **kwargs: calls.append(args))
        self.assertEqual(value["status"], "PASS_NO_NODE_WSL_TRANSPORT")
        self.assertEqual(value["evidenceLevel"], "PRE_DOCKER_NO_NODE_WSL_TRANSPORT")
        self.assertEqual(value["protocol"], probe.TRANSPORT_PROTOCOL)
        self.assertEqual(value["physicalTransport"], "INJECTED_TEST_ONLY")
        self.assertEqual(calls, [])
        self.assertEqual(value["commandCount"], 0)
        self.assertEqual(value["dockerCommandsExecuted"], 0)
        self.assertEqual(value["containersCreated"], 0)
        self.assertEqual(value["laterStepsExecuted"], 0)
        self.assertFalse(value["nodeRuntimeUsed"])
        self.assertFalse(value["workerVerified"])

    def test_transport_rejects_tty_or_identity_before_any_child(self):
        for change in [dict(uid=0), dict(user="other"), dict(gid=0), dict(controllingTTY=True), dict(stdinFdType="OTHER")]:
            calls = []
            value = probe.probe(probe.WINDOWS_SID, docker_access="TRANSPORT_ONLY",
                                identity={**PreNodeProbeTests().identity(), **change},
                                runner=lambda *args, **kwargs: calls.append(args))
            PreNodeProbeTests().assert_stopped(value)
            self.assertEqual(calls, [])

    def run_inventory(self, changes=None, *, fail_at=None, stderr=b"", groups=None, cli_failure=None):
        replies = [probe.ENDPOINT, dict(Os="linux", Version="29.9.3", Arch="amd64"),
                   dict(ID="SYNTHETIC-DAEMON", SecurityOptions=["name=seccomp,profile=builtin", "name=cgroupns"]),
                   [dict(Id=probe.IMAGE_ID, Os="linux", Architecture="amd64", Config={"Volumes": None})]]
        if changes:
            for index, value in changes.items():
                replies[index] = value
        calls, pins = [], []
        def runner(argv, **kwargs):
            index = len(calls)
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, 1 if index == fail_at else 0,
                b"" if index == fail_at else json.dumps(replies[index]).encode(), stderr if index == fail_at else b"")
        def cli_reader():
            pins.append(True)
            if cli_failure:
                raise ValueError(cli_failure)
            return dict(path="/usr/bin/docker", sha256="a" * 64, uid=0, gid=0, mode=0o755)
        value = probe.probe(probe.WINDOWS_SID, docker_access="USER_SOCKET_INVENTORY", runner=runner,
                            identity={**PreNodeProbeTests().identity(), "groups": groups if groups is not None else [1000, 986]},
                            cli_pin_reader=cli_reader)
        return value, calls, pins

    def test_inventory_uses_four_readonly_fixed_commands_and_records_actual_daemon_and_cli(self):
        value, calls, pins = self.run_inventory()
        self.assertEqual(value["status"], "PASS_READONLY_USER_SOCKET_INVENTORY")
        self.assertEqual(value["protocol"], probe.INVENTORY_PROTOCOL)
        self.assertEqual(value["evidenceLevel"], probe.INVENTORY_LEVEL)
        self.assertEqual(value["inventory"]["daemonId"], "SYNTHETIC-DAEMON")
        self.assertEqual(value["inventory"]["imageId"], probe.IMAGE_ID)
        self.assertEqual(value["inventory"]["dockerCli"]["sha256"], "a" * 64)
        self.assertFalse(value["daemonIdentityVerified"])
        self.assertEqual(len(pins), 1)
        self.assertEqual([call[0] for call in calls], [list(value) for value in [probe.USER_SOCKET_COMMAND,
                         probe.USER_SOCKET_VERSION_COMMAND, probe.USER_SOCKET_INFO_COMMAND, probe.USER_SOCKET_IMAGE_COMMAND]])
        for _, options in calls:
            self.assertFalse(options["shell"])
            self.assertEqual(options["env"], probe.ENVIRONMENT)
        for observation in value["observations"]:
            self.assertEqual(hashlib.sha256(base64.b64decode(observation["stdoutBase64"])).hexdigest(), observation["stdoutSha256"])
        self.assertFalse(value["workerVerified"])
        self.assertEqual(value["containersCreated"], 0)

    def test_missing_effective_group_stops_inventory_without_commands(self):
        value, calls, pins = self.run_inventory(groups=[1000])
        PreNodeProbeTests().assert_stopped(value)
        self.assertEqual(value["firstUnderlyingError"], "LINUX_DOCKER_GROUP_REQUIRED")
        self.assertEqual(calls, [])
        self.assertEqual(pins, [])

    def test_inventory_permission_failure_retains_first_error_and_does_not_continue(self):
        raw = (next(iter(probe.USER_SOCKET_SAFE_ERRORS)) + "\n").encode()
        for index in range(4):
            value, calls, pins = self.run_inventory(fail_at=index, stderr=raw)
            PreNodeProbeTests().assert_stopped(value)
            self.assertEqual(len(calls), index + 1)
            self.assertEqual(value["firstUnderlyingError"], raw.decode().strip())
            self.assertEqual(base64.b64decode(value["stderrBase64"]), raw)
            self.assertEqual(pins, [])

    def test_inventory_daemon_or_image_drift_stops_before_pin_or_later_commands(self):
        for daemon in [dict(ID="", SecurityOptions=["name=seccomp,profile=builtin"]),
                       dict(ID="daemon", SecurityOptions=["name=rootless", "name=seccomp,profile=builtin"]),
                       dict(ID="daemon", SecurityOptions=[])]:
            value, calls, pins = self.run_inventory({2: daemon})
            PreNodeProbeTests().assert_stopped(value)
            self.assertEqual(len(calls), 3)
            self.assertEqual(pins, [])
        for image in [[dict(Id="sha256:" + "0" * 64, Os="linux", Architecture="amd64", Config={})],
                      [dict(Id=probe.IMAGE_ID, Os="linux", Architecture="amd64", Config={"Volumes": {"/data": {}}})]]:
            value, calls, pins = self.run_inventory({3: image})
            PreNodeProbeTests().assert_stopped(value)
            self.assertEqual(len(calls), 4)
            self.assertEqual(pins, [])

    def test_untrusted_cli_file_stops_after_readonly_inventory(self):
        value, calls, pins = self.run_inventory(cli_failure="DOCKER_CLI_FILE_SOURCE_REJECTED")
        PreNodeProbeTests().assert_stopped(value)
        self.assertEqual(value["firstUnderlyingError"], "DOCKER_CLI_FILE_SOURCE_REJECTED")
        self.assertEqual(len(calls), 4)
        self.assertEqual(len(pins), 1)


class TerminalObservationTests(unittest.TestCase):
    def setUp(self):
        # Linux-only constants are injected on the Windows offline test host.
        for key, value in [('O_NOCTTY', 256), ('O_NONBLOCK', 2048)]:
            patcher = mock.patch.object(probe.os, key, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_opened_controlling_tty_is_not_mistaken_for_pipe_stdio_and_fd_is_closed(self):
        with mock.patch.object(probe.os, 'open', return_value=7) as opener, \
                mock.patch.object(probe.os, 'fstat', return_value=SimpleNamespace(st_mode=stat.S_IFCHR, st_rdev=1280)), \
                mock.patch.object(probe.os, 'major', return_value=5, create=True), \
                mock.patch.object(probe.os, 'minor', return_value=0, create=True), \
                mock.patch.object(probe.os, 'isatty', return_value=True), \
                mock.patch.object(probe.os, 'tcgetpgrp', return_value=101, create=True), \
                mock.patch.object(probe.os, 'close') as closer:
            exists, observed = probe.controlling_terminal_observation()
        self.assertTrue(exists)
        self.assertTrue(observed['openSucceeded'])
        self.assertEqual(observed['descriptorType'], 'CHAR_DEVICE')
        self.assertEqual((observed['deviceMajor'], observed['deviceMinor']), (5, 0))
        self.assertEqual(observed['foregroundProcessGroupId'], 101)
        self.assertTrue(opener.call_args.args[1] & probe.os.O_NOCTTY)
        self.assertTrue(opener.call_args.args[1] & probe.os.O_NONBLOCK)
        closer.assert_called_once_with(7)

    def test_no_controlling_terminal_errno_is_separate_from_permission_or_unknown_failure(self):
        for failure_errno, expected in [(errno.ENXIO, False), (errno.ENODEV, False), (errno.ENOENT, False),
                                        (errno.EACCES, None), (errno.EIO, None)]:
            with mock.patch.object(probe.os, 'open', side_effect=OSError(failure_errno, 'SYNTHETIC')):
                exists, observed = probe.controlling_terminal_observation()
            self.assertIs(exists, expected)
            self.assertEqual(observed['openErrno'], failure_errno)
            self.assertFalse(observed['openSucceeded'])

    def test_open_success_with_diagnostic_ioctl_failure_still_refuses_and_closes_descriptor(self):
        with mock.patch.object(probe.os, 'open', return_value=7), \
                mock.patch.object(probe.os, 'fstat', return_value=SimpleNamespace(st_mode=stat.S_IFCHR, st_rdev=1280)), \
                mock.patch.object(probe.os, 'major', return_value=5, create=True), \
                mock.patch.object(probe.os, 'minor', return_value=0, create=True), \
                mock.patch.object(probe.os, 'isatty', return_value=True), \
                mock.patch.object(probe.os, 'tcgetpgrp', side_effect=OSError(errno.ENOTTY, 'SYNTHETIC'), create=True), \
                mock.patch.object(probe.os, 'close') as closer:
            exists, observed = probe.controlling_terminal_observation()
        self.assertTrue(exists)
        self.assertEqual(observed['foregroundErrno'], errno.ENOTTY)
        closer.assert_called_once_with(7)

    def test_proc_stat_fields_handle_spaces_parentheses_and_missing_evidence(self):
        raw = b'101 (synthetic (worker)) S 100 101 90 34816 101 0 0 0 0 0'
        with mock.patch.object(Path, 'read_bytes', return_value=raw):
            observed = probe.proc_terminal_identity()
        self.assertEqual(observed, dict(status='OBSERVED', sha256=hashlib.sha256(raw).hexdigest(),
                         processGroupId=101, sessionId=90, ttyNumber=34816, foregroundProcessGroupId=101))
        with mock.patch.object(Path, 'read_bytes', side_effect=OSError(errno.EACCES, 'SYNTHETIC')):
            self.assertEqual(probe.proc_terminal_identity(), dict(status='NOT_OBSERVED'))

    def test_pipe_stdio_with_reachable_ctty_remains_stop_before_any_command(self):
        calls = []
        current = {**PreNodeProbeTests().identity(), 'controllingTTY': True,
                   'controllingTTYObservation': {'openSucceeded': True},
                   'procTerminalIdentity': {'status': 'NOT_OBSERVED'}}
        result = probe.probe(probe.WINDOWS_SID, docker_access='TRANSPORT_ONLY', identity=current,
                              runner=lambda *args, **kwargs: calls.append(args))
        self.assertEqual(result['status'], 'STOP_PRE_NODE_PREFLIGHT')
        self.assertEqual(result['firstUnderlyingError'], 'NO_TTY_PIPE_REQUIRED')
        self.assertEqual(result['identity'], current)
        self.assertEqual(calls, [])


class SessionBootstrapTests(unittest.TestCase):
    def parent_identity(self):
        return {**PreNodeProbeTests().identity(), 'pid': 567, 'ppid': 566, 'sessionId': 567,
                'processGroupId': 567, 'controllingTTY': True}

    def arguments(self, **changes):
        return SimpleNamespace(expected_sha256='a' * 64, windows_sid=probe.WINDOWS_SID,
                               launch_nonce='b' * 32, docker_access='TRANSPORT_ONLY', **changes)

    def child_report(self, **changes):
        return dict(protocol=probe.TRANSPORT_PROTOCOL, status='PASS_NO_NODE_WSL_TRANSPORT',
                    physicalTransport='WSL_REAL_PRE_NODE_PYTHON', windowsSid=probe.WINDOWS_SID,
                    launchNonce='b' * 32, scriptSha256='a' * 64, isolatedPython=1, dontWriteBytecode=True,
                    commandCount=0, containersCreated=0,
                    identity={**PreNodeProbeTests().identity(), 'pid': 202, 'ppid': 567,
                              'sessionId': 202, 'processGroupId': 202}, **changes)

    def run_session(self, *, replies=None, args=None, forwarded_signal=False):
        if replies is None:
            replies = [(json.dumps(self.child_report()).encode(), b'', 0)]
        handlers, forwarded, calls, communications = {}, [], [], []
        class Signals:
            SIGTERM, SIGINT, SIGHUP, SIGKILL = 15, 2, 1, 9
            def getsignal(self, number):
                return 'OLD_HANDLER'
            def signal(self, number, handler):
                handlers[number] = handler
        class Child:
            pid, returncode = 202, None
            def communicate(self, **options):
                communications.append(options)
                if forwarded_signal and len(communications) == 1:
                    handlers[15](15, None)
                value = replies.pop(0)
                if isinstance(value, Exception):
                    raise value
                stdout, stderr, self.returncode = value
                return stdout, stderr
        def factory(argv, **options):
            calls.append((argv, options))
            return Child()
        result = probe.session_transport_bootstrap(script, args or self.arguments(), process_factory=factory,
            identity_reader=self.parent_identity, signal_api=Signals(), group_killer=lambda pid, number: forwarded.append((pid, number)))
        return result, calls, communications, forwarded, handlers

    def test_explicit_transport_creates_separate_session_child_with_fixed_hash_nonce_argv_and_pipe_fds(self):
        value, calls, communications, forwarded, handlers = self.run_session()
        self.assertEqual(value['status'], 'PASS_SESSION_TRANSPORT')
        self.assertEqual(value['protocol'], 'causetrail-wsl-transport-session-v1')
        self.assertEqual(value['physicalTransport'], 'INJECTED_TEST_ONLY')
        self.assertTrue(value['parentIdentity']['controllingTTY'])
        self.assertFalse(value['probe']['identity']['controllingTTY'])
        argv, options = calls[0]
        self.assertEqual(argv, [sys.executable, '-I', '-B', str(script), '--expected-sha256', 'a' * 64,
                               '--windows-sid', probe.WINDOWS_SID, '--docker-access', 'TRANSPORT_ONLY', '--launch-nonce', 'b' * 32])
        self.assertTrue(options['start_new_session'])
        self.assertTrue(options['close_fds'])
        self.assertFalse(options['shell'])
        self.assertEqual([options[key] for key in ['stdin', 'stdout', 'stderr']], [subprocess.PIPE] * 3)
        self.assertEqual(options['env'], probe.ENVIRONMENT)
        self.assertEqual(communications, [dict(input=b'', timeout=10)])
        self.assertEqual(forwarded, [])
        self.assertEqual(set(handlers.values()), {'OLD_HANDLER'})
        self.assertEqual(hashlib.sha256(base64.b64decode(value['child']['stdoutBase64'])).hexdigest(), value['child']['stdoutSha256'])
        self.assertTrue(value['child']['reaped'])
        self.assertEqual(value['dockerCommandsExecuted'], 0)
        self.assertFalse(value['workerVerified'])

    def test_bootstrap_refuses_sudo_user_socket_or_missing_nonce_before_any_child(self):
        for mode in ['USER_SOCKET', 'USER_SOCKET_INVENTORY', 'SUDO_DOCKER_TEST_ONLY']:
            args = self.arguments()
            args.docker_access = mode
            value, calls, *_ = self.run_session(args=args)
            self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
            self.assertEqual(value['firstUnderlyingError'], 'SESSION_TRANSPORT_BINDING_REJECTED')
            self.assertEqual(calls, [])
        for nonce in [None, 'c' * 31, 'b' * 32 + '\n']:
            args = self.arguments()
            args.launch_nonce = nonce
            value, calls, *_ = self.run_session(args=args)
            self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
            self.assertEqual(calls, [])

    def test_retained_ctty_wrong_session_nonce_or_nonzero_child_never_passes(self):
        base = self.child_report()
        for result in [{**base, 'identity': {**base['identity'], 'controllingTTY': True}},
                       {**base, 'identity': {**base['identity'], 'sessionId': 567}},
                       {**base, 'launchNonce': 'c' * 32}, {**base, 'scriptSha256': 'c' * 64}]:
            value, *_ = self.run_session(replies=[(json.dumps(result).encode(), b'', 0)])
            self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
        for stderr, code in [(b'SYNTHETIC_CHILD_WARNING', 0), (b'', 1), (b'', -15)]:
            value, *_ = self.run_session(replies=[(json.dumps(base).encode(), stderr, code)])
            self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
            self.assertEqual(base64.b64decode(value['child']['stderrBase64']), stderr)

    def test_timeout_terminates_then_kills_child_group_and_reaps_without_pass(self):
        value, calls, communications, forwarded, _ = self.run_session(replies=[
            subprocess.TimeoutExpired('child', 10, output=b'first'),
            subprocess.TimeoutExpired('child', 2, output=b'second'), (b'last', b'error', -9)])
        self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
        self.assertTrue(value['child']['timedOut'])
        self.assertTrue(value['child']['reaped'])
        self.assertEqual(value['child']['signal'], 9)
        self.assertEqual(forwarded, [(202, 15), (202, 9)])
        self.assertEqual([value['timeout'] for value in communications], [10, 2, 2])
        self.assertEqual(base64.b64decode(value['child']['stdoutBase64']), b'last')

    def test_unreaped_child_stops_and_never_claims_cleanup(self):
        value, _, _, forwarded, _ = self.run_session(replies=[(b'{}', b'', None),
            subprocess.TimeoutExpired('child', 2, output=b'partial'),
            subprocess.TimeoutExpired('child', 2, output=b'partial')])
        self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
        self.assertFalse(value['child']['reaped'])
        self.assertFalse(value['child']['cleanupConfirmed'])
        self.assertEqual(forwarded, [(202, 15), (202, 9)])

    def test_forwarded_signal_cannot_pass_even_if_child_reports_success(self):
        value, _, _, forwarded, _ = self.run_session(forwarded_signal=True)
        self.assertEqual(value['status'], 'STOP_SESSION_TRANSPORT')
        self.assertEqual(value['child']['signal'], 15)
        self.assertEqual(forwarded, [(202, 15)])


class DockerInventoryFirstFailureT0Tests(unittest.TestCase):
    """Read the immutable T0 bytes, then inject identity only; no live entry."""

    def t0(self):
        root = Path(r"D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-validator-preflight-20261113")
        expected = {
            "ATTEMPT_STARTED.json": "c104badf8254825494565bbf722c8a2a45d3df25c1796b3f7b781bd5b369db9d",
            "READONLY_PREFLIGHT.json": "09faa174b1889394580ef5e3177e9eef8083e26d84dd379195c27dcbfed75053",
            "WSL_STDOUT.raw": "412d8411256d092fbc9c02384935356f5873fab78b3856740cf54618106fd8e9",
            "WSL_STDERR.raw": "b61404cfcdfdee6fd99b4e7539d15ddc3b05ea9bfd29d2737c2837e206279a6b",
        }
        raw = {name: (root / "run-once" / name).read_bytes() for name in expected}
        for name, digest in expected.items():
            self.assertEqual(hashlib.sha256(raw[name]).hexdigest(), digest, name)
        self.assertEqual(hashlib.sha256((root / "READONLY_INVENTORY_HANDOFF.ps1").read_bytes()).hexdigest(),
                         "a5841a1e324086375092b834597160b7051454a2db8e150a15f31a6c4b48ed2e")
        self.assertEqual(hashlib.sha256(script.read_bytes()).hexdigest(),
                         "a9fc66929218abc070f9875c2bc80cefc28a86956022fdb4e691e3d0465ce931")
        return json.loads(raw["READONLY_PREFLIGHT.json"]), json.loads(raw["WSL_STDOUT.raw"]), raw

    def test_t0_complete_capture_nonzero_child_before_stderr_gate(self):
        receipt, observed, raw = self.t0()
        self.assertTrue(receipt["processStarted"])
        self.assertTrue(receipt["captureComplete"])
        self.assertFalse(receipt["timedOut"])
        self.assertEqual(receipt["exitCode"], 1)
        self.assertIsNone(receipt["firstError"])
        for field, name in [("stdout", "WSL_STDOUT.raw"), ("stderr", "WSL_STDERR.raw")]:
            self.assertEqual(receipt[field + "Bytes"], len(raw[name]))
            self.assertEqual(receipt[field + "Sha256"], hashlib.sha256(raw[name]).hexdigest())
        warning = raw["WSL_STDERR.raw"].decode("utf-16-le")
        self.assertIn("networkingMode Nat", warning)
        self.assertIn("networkingMode Consomme", warning)
        self.assertEqual(observed["firstUnderlyingError"], "LINUX_DOCKER_GROUP_REQUIRED")
        self.assertEqual(observed["commandCount"], 0)
        self.assertEqual(observed["observations"], [])
        self.assertEqual(observed["physicalTransport"], "WSL_REAL_PRE_NODE_PYTHON")

    def test_captured_identity_rejects_group_before_tty_or_docker(self):
        _, observed, _ = self.t0()
        runner = mock.Mock(side_effect=AssertionError("NO_DOCKER_CALL_ALLOWED"))
        pin_reader = mock.Mock(side_effect=AssertionError("NO_CLI_READ_ALLOWED"))
        value = probe.probe(probe.WINDOWS_SID, docker_access="USER_SOCKET_INVENTORY",
                            identity=observed["identity"], runner=runner, cli_pin_reader=pin_reader)
        self.assertEqual(value["firstUnderlyingError"], "LINUX_DOCKER_GROUP_REQUIRED")
        self.assertEqual(value["commandCount"], 0)
        self.assertEqual(value["physicalTransport"], "INJECTED_TEST_ONLY")
        runner.assert_not_called()
        pin_reader.assert_not_called()

    def test_fixture_group_added_still_rejects_captured_controlling_tty(self):
        _, observed, _ = self.t0()
        identity = {**observed["identity"], "groups": [*observed["identity"]["groups"], 986]}
        runner = mock.Mock(side_effect=AssertionError("NO_DOCKER_CALL_ALLOWED"))
        value = probe.probe(probe.WINDOWS_SID, docker_access="USER_SOCKET_INVENTORY",
                            identity=identity, runner=runner)
        self.assertTrue(identity["controllingTTY"])
        self.assertEqual(value["firstUnderlyingError"], "NO_TTY_PIPE_REQUIRED")
        self.assertEqual(value["commandCount"], 0)
        self.assertEqual(value["containersCreated"], 0)
        self.assertEqual(value["formalAcceptance"], "NOT_VERIFIED")
        runner.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
