"""Only the new session boundary. No WSL, Docker, group mutation or live entry."""
import base64
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest import mock

source = Path(__file__).resolve().parents[1] / 'scripts/causetrail-e2e/docker-inventory-session.py'
spec = importlib.util.spec_from_file_location('inventory_session', source)
session = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session)


class InventorySessionTests(unittest.TestCase):
    def state(self):
        return dict(uid=1000, gid=1000, user='zrj', accountUid=1000, accountGid=1000, dockerGid=986,
                    pid=100, groups=[1000, 986], persistentGroups=[1000, 986],
                    socket=dict(uid=0, gid=986, mode=0o660, socket=True, symlink=False, readable=True, writable=True),
                    stdioTTY=[False, False, False], stdinPipe=True)

    def child_report(self):
        return dict(protocol='causetrail-user-socket-inventory-v1', status='PASS_READONLY_USER_SOCKET_INVENTORY',
                    identity=dict(pid=202, ppid=100, sessionId=202, processGroupId=202,
                                  controllingTTY=False, stdinIsTTY=False, stdoutIsTTY=False, stderrIsTTY=False,
                                  stdinFdType='PIPE'))

    def invoke(self, *, state=None, value=None, stderr=b'', code=0, replies=None):
        replies = list(replies) if replies is not None else [(json.dumps(value or self.child_report()).encode(), stderr, code)]
        calls, communications, kills = [], [], []

        class Child:
            pid, returncode = 202, None

            def communicate(self, **options):
                communications.append(options)
                item = replies.pop(0)
                if isinstance(item, Exception):
                    raise item
                stdout, captured_stderr, self.returncode = item
                return stdout, captured_stderr

        def factory(argv, **options):
            calls.append((argv, options))
            return Child()

        with mock.patch.object(session.signal, 'SIGKILL', 9, create=True):
            report = session.run_session('1' * 32, state_reader=lambda: copy.deepcopy(state or self.state()),
                                         process_factory=factory, kill_group=lambda *args: kills.append(args))
        return report, calls, communications, kills

    def test_new_session_pipe_and_no_shell_preserve_parent_and_child_binding(self):
        report, calls, _, _ = self.invoke()
        self.assertEqual(report['status'], 'PASS_SESSION_INVENTORY_NOT_FORMAL_AUTHORITY')
        self.assertEqual(report['physicalTransport'], 'INJECTED_TEST_ONLY')
        self.assertTrue(calls[0][1]['start_new_session'])
        self.assertTrue(calls[0][1]['close_fds'])
        self.assertFalse(calls[0][1]['shell'])
        self.assertEqual([calls[0][1][key] for key in ('stdin', 'stdout', 'stderr')], [subprocess.PIPE] * 3)
        self.assertEqual(calls[0][0][-2:], ['--docker-access', 'USER_SOCKET_INVENTORY'])

    def test_effective_and_persistent_groups_required_before_child(self):
        for field in ('groups', 'persistentGroups'):
            state = self.state()
            state[field] = [1000]
            report, calls, _, _ = self.invoke(state=state)
            self.assertEqual(report['firstUnderlyingError'], 'LINUX_DOCKER_GROUP_REQUIRED')
            self.assertEqual(calls, [])

    def test_socket_wrong_owner_mode_gid_or_link_refused_before_child(self):
        for change in ({'uid': 1000}, {'mode': 0o666}, {'gid': 1000}, {'symlink': True}, {'writable': False}):
            state = self.state()
            state['socket'].update(change)
            report, calls, _, _ = self.invoke(state=state)
            self.assertEqual(report['firstUnderlyingError'], 'INVENTORY_SOCKET_STATE_REJECTED')
            self.assertEqual(calls, [])

    def test_child_controlling_tty_retained_is_refused(self):
        value = self.child_report()
        value['identity']['controllingTTY'] = True
        report, *_ = self.invoke(value=value)
        self.assertEqual(report['status'], 'STOP')

    def test_different_child_session_is_refused(self):
        value = self.child_report()
        value['identity']['sessionId'] = 100
        report, *_ = self.invoke(value=value)
        self.assertEqual(report['status'], 'STOP')

    def test_child_stderr_is_preserved_and_fatal(self):
        report, *_ = self.invoke(stderr=b'WARNING')
        self.assertEqual(report['status'], 'STOP')
        self.assertEqual(base64.b64decode(report['child']['stderrBase64']), b'WARNING')

    def test_nonzero_exit_and_structured_first_error_preserved(self):
        value = {**self.child_report(), 'firstUnderlyingError': 'NO_TTY_PIPE_REQUIRED'}
        report, *_ = self.invoke(value=value, code=1)
        self.assertEqual(report['firstUnderlyingError'], 'NO_TTY_PIPE_REQUIRED')
        self.assertEqual(report['child']['exitCode'], 1)
        self.assertTrue(report['child']['reaped'])

    def test_timeout_retains_capture_and_reports_reap(self):
        report, _, _, kills = self.invoke(replies=[subprocess.TimeoutExpired('fixed-child', 36, output=b'partial'),
                                                 (b'last-stdout', b'last-stderr', -9)])
        self.assertEqual(report['firstUnderlyingError'], 'INVENTORY_CHILD_TIMEOUT_NO_RETRY')
        self.assertTrue(report['child']['timedOut'])
        self.assertTrue(report['child']['reaped'])
        self.assertEqual(kills[0][0], 202)
        self.assertEqual(base64.b64decode(report['child']['stdoutBase64']), b'last-stdout')

    def test_partial_json_preserved_without_success(self):
        report, *_ = self.invoke(replies=[(b'{partial', b'', 1)])
        self.assertEqual(report['status'], 'STOP')
        self.assertEqual(base64.b64decode(report['child']['stdoutBase64']), b'{partial')


if __name__ == '__main__':
    unittest.main(verbosity=2)
