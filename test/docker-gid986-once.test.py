"""Only fixed group-operation branches; no WSL, Docker, Linux writes or subprocesses."""
import copy
import importlib.util
from pathlib import Path
import subprocess
import unittest

SOURCE = Path(__file__).resolve().parents[1] / 'scripts/causetrail-e2e/docker-gid986-once.py'
spec = importlib.util.spec_from_file_location('gid986', SOURCE)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def snapshot(member=False, root=True):
    return dict(actor=dict(uid=0 if root else 1000, euid=0 if root else 1000,
                           gid=0 if root else 1000, name='root' if root else 'zrj',
                           groups=[1000, 986] if member else [1000], pid=123),
                account=dict(name='zrj', uid=1000, gid=1000),
                dockerGroup=dict(name='docker', gid=986, members=['zrj'] if member else []),
                persistentGroups=[1000, 986] if member else [1000],
                socket=dict(path='/var/run/docker.sock', realpath='/run/docker.sock', socket=True,
                            symlink=False, uid=0, gid=986, mode=0o660, readable=True, writable=True),
                usermod=dict(path=module.COMMAND[0], realpath=module.COMMAND[0], uid=0, gid=0,
                             mode=0o755, nlink=1, sha256=module.COMMAND_SHA))


class Cases(unittest.TestCase):
    def run_case(self, before, after=None, mode='APPLY', exit_code=0, stderr=b'', timeout=False):
        states = iter([before, after])
        calls = []

        class Child:
            returncode = None

            def communicate(self, timeout):
                if timeout == 15 and self_outer_timeout:
                    raise subprocess.TimeoutExpired(module.COMMAND, timeout, output=b'partial', stderr=b'error')
                self.returncode = -9 if self_outer_timeout else exit_code
                return b'partial' if self_outer_timeout else b'', stderr

            def kill(self):
                pass

        self_outer_timeout = timeout

        def runner(argv, **kwargs):
            calls.append((argv, kwargs))
            return Child()

        result = module.operate(mode, '1' * 32, reader=lambda: next(states), runner=runner)
        return result, calls

    def test_persistent_present_never_invokes_usermod(self):
        r, calls = self.run_case(snapshot(True))
        self.assertEqual(r['status'], 'NO_CHANGE_PERSISTENT_GID986_PRESENT')
        self.assertEqual((r['invocationCount'], calls), (0, []))

    def test_missing_invokes_exactly_once_and_preserves_other_groups(self):
        r, calls = self.run_case(snapshot(), snapshot(True))
        self.assertEqual(r['status'], 'MEMBERSHIP_CHANGED_INDEPENDENT_READBACK_REQUIRED')
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], ['/usr/sbin/usermod', '-a', '-G', 'docker', 'zrj'])
        self.assertFalse(calls[0][1]['shell'])

    def test_bad_preconditions_never_invoke(self):
        for field, value in [('actor', {'uid': 1000, 'euid': 1000, 'gid': 1000, 'name': 'zrj'}),
                             ('usermod', dict(snapshot()['usermod'], sha256='0' * 64)),
                             ('socket', dict(snapshot()['socket'], gid=985)),
                             ('dockerGroup', dict(name='docker', gid=985, members=[]))]:
            with self.subTest(field=field):
                s = snapshot()
                s[field] = value
                r, calls = self.run_case(s)
                self.assertEqual(r['status'], 'STOP')
                self.assertEqual(calls, [])

    def test_nonzero_or_stderr_preserved_no_retry(self):
        for code, raw in [(1, b'failed'), (0, b'warning')]:
            r, calls = self.run_case(snapshot(), exit_code=code, stderr=raw)
            self.assertEqual(r['status'], 'STOP')
            self.assertEqual(r['command']['exitCode'], code)
            self.assertNotEqual(r['command']['stderrBase64'], '')
            self.assertEqual(len(calls), 1)

    def test_timeout_preserved_no_retry(self):
        r, calls = self.run_case(snapshot(), timeout=True)
        self.assertEqual(r['status'], 'STOP')
        self.assertTrue(r['command']['timedOut'])
        self.assertEqual(len(calls), 1)
        self.assertNotEqual(r['command']['stdoutBase64'], '')

    def test_unexpected_post_membership_stops(self):
        after = snapshot(True)
        after['persistentGroups'].append(999)
        r, calls = self.run_case(snapshot(), after)
        self.assertEqual(r['firstError'], 'STOP_POST_STATE_UNKNOWN_NO_RETRY')
        self.assertEqual(len(calls), 1)

    def test_fresh_zrj_readback_never_invokes(self):
        r, calls = self.run_case(snapshot(True, False), mode='READBACK')
        self.assertEqual(r['status'], 'PASS_FRESH_ZRJ_GROUP_READBACK_NOT_INVENTORY')
        self.assertEqual(calls, [])

    def test_stale_effective_groups_rejected_readonly(self):
        s = snapshot(True, False)
        s['actor']['groups'] = [1000]
        r, calls = self.run_case(s, mode='READBACK')
        self.assertEqual(r['firstError'], 'STOP_FRESH_GROUP_READBACK')
        self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()
