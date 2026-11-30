"""Offline injection only: no sudo, Docker, WSL or container subprocess is run."""
import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

parser = argparse.ArgumentParser()
parser.add_argument('--driver', required=True)
options, remaining = parser.parse_known_args()
spec = importlib.util.spec_from_file_location('s1_recovery_driver', Path(options.driver))
driver_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver_module)


class CompletedChild:
    pid = 12345

    def __init__(self, stdout, stderr, output, error, exit_code):
        stdout.write(output.encode())
        stderr.write(error.encode())
        self.returncode = exit_code

    def wait(self, timeout):
        return self.returncode


class DriverAuthenticationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='causetrail-auth-injection-')
        self.addCleanup(self.temporary.cleanup)
        self.package = Path(self.temporary.name)
        self.package_patch = patch.object(driver_module, 'PACKAGE', self.package)
        self.package_patch.start()
        self.addCleanup(self.package_patch.stop)
        self.driver = driver_module.MatrixDriver(argparse.Namespace(approval_id='OFFLINE_INJECTION', allow_pull=False), {})
        self.calls = []
        self.identity = {'uid': 1000, 'gid': 1000, 'pid': 101, 'parentPid': 100,
                         'sessionId': 100, 'processGroupId': 101, 'controllingTtyDevice': 34816, 'stdinIsTty': True}

    def fake_children(self, responses):
        pending = iter(responses)

        def popen(argv, **kwargs):
            self.calls.append((argv, kwargs))
            output, error, code = next(pending)
            return CompletedChild(kwargs['stdout'], kwargs['stderr'], output, error, code)
        return patch.object(driver_module.subprocess, 'Popen', side_effect=popen)

    def authentication_context(self):
        stack = contextlib.ExitStack()
        stack.enter_context(patch.object(driver_module, 'launch_identity', return_value=self.identity))
        stack.enter_context(patch.object(driver_module.subprocess, 'run',
                                        return_value=subprocess.CompletedProcess(['/usr/bin/sudo', '-v'], 0)))
        return stack

    def test_missing_authentication_freezes_bottom_error_and_stops_before_docker(self):
        self.driver.setup = self.driver.authenticate
        self.driver.reference_start = Mock(side_effect=AssertionError('CONTAINER_CREATION_FORBIDDEN'))
        output = io.StringIO()
        with self.authentication_context(), self.fake_children([('', 'sudo: interactive authentication is required\n', 1)]), \
                patch.object(driver_module.signal, 'signal'), contextlib.redirect_stdout(output):
            code = self.driver.run()
        self.assertEqual(code, 1)
        self.driver.reference_start.assert_not_called()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], ['/usr/bin/sudo', '-n', '-v'])
        summary = json.loads((self.driver.evidence / 'real-run-summary.json').read_text())
        self.assertEqual(summary['physicalReceipt'], 'FAIL_NOT_VERIFIED')
        self.assertEqual(summary['containers'], [])
        self.assertEqual(summary['matrix'], [])
        self.assertEqual(summary['syntheticWorkspaceRetention'], 'NOT_CREATED')
        self.assertEqual(summary['error']['code'], 'SUDO_AUTHENTICATION_UNAVAILABLE')
        self.assertEqual(summary['error']['exitCode'], 1)
        self.assertEqual(summary['error']['bottomError'], 'sudo: interactive authentication is required')
        self.assertTrue(Path(summary['error']['evidencePath']).is_file())
        self.assertIn('exitCode=1; sudo: interactive authentication is required', output.getvalue())
        first = json.loads((self.driver.evidence / 'first-command-failure.json').read_text())
        for source in first['sources']:
            self.assertEqual(hashlib.sha256((self.driver.evidence / source['path']).read_bytes()).hexdigest(), source['sha256'])

    def test_success_checks_validation_and_exact_empty_helper_in_the_same_session(self):
        with self.authentication_context(), self.fake_children([('', '', 0), ('[]\n', '', 0)]), contextlib.redirect_stdout(io.StringIO()):
            self.driver.authenticate()
        self.assertEqual(self.driver.state['authentication']['status'], 'PREFLIGHT_PASSED')
        self.assertFalse(self.driver.state['authentication']['futureValidityGuaranteed'])
        self.assertEqual(self.calls[1][0][:4], ['/usr/bin/sudo', '-n', '/usr/bin/python3', '-I'])
        self.assertEqual(json.loads(self.calls[1][0][-1]), {'mode': 'survivors', 'identities': []})
        for _, kwargs in self.calls:
            self.assertIs(kwargs['start_new_session'], False)
            self.assertEqual(kwargs['process_group'], 0)
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            self.assertEqual(kwargs['env']['LC_ALL'], 'C')

    def test_helper_authorization_failure_is_separate_and_blocks_progress(self):
        with self.authentication_context(), self.fake_children([('', '', 0), ('', 'sudo: a password is required\n', 1)]), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(driver_module.Refusal, 'SUDO_AUTHENTICATION_UNAVAILABLE'):
            self.driver.authenticate()
        self.assertEqual(self.driver.state['firstFailure']['stage'], 'sudo-helper-auth-preflight')
        self.assertNotIn('authentication', self.driver.state)
        self.assertEqual(self.driver.entries, [])

    def test_auth_failure_on_optional_image_inspect_cannot_trigger_pull(self):
        with self.fake_children([('', 'sudo: interactive authentication is required\n', 1)]), \
                self.assertRaisesRegex(driver_module.Refusal, 'SUDO_AUTHENTICATION_UNAVAILABLE'):
            self.driver.docker(['image', 'inspect', driver_module.PINNED_IMAGE_ID], 'image-before', required=False)
        self.assertEqual(len(self.calls), 1)
        self.assertNotIn('pull', self.calls[0][0])

    def test_cleanup_error_does_not_replace_first_failure(self):
        with self.fake_children([('', 'sudo: a password is required\n', 1), ('', 'synthetic cleanup unavailable\n', 1)]):
            with self.assertRaises(driver_module.Refusal):
                self.driver.docker(['context', 'inspect'], 'context')
            frozen = (self.driver.evidence / 'first-command-failure.json').read_bytes()
            with self.assertRaises(driver_module.Refusal):
                self.driver.docker(['rm', '--force', 'synthetic-owned-id'], 'cleanup')
        self.assertEqual((self.driver.evidence / 'first-command-failure.json').read_bytes(), frozen)
        self.assertEqual(self.driver.state['firstFailure']['stage'], 'context')

    def test_summary_redacts_synthetic_credentials_and_control_sequences(self):
        text = '\x1b[31msudo: authentication failed password=SYNTHETIC_PASSWORD token=SYNTHETIC_TOKEN\x1b[0m\nsecond line'
        value = driver_module.safe_bottom_error(text)
        self.assertEqual(value, 'sudo: authentication failed password=[REDACTED] token=[REDACTED]')
        self.assertNotIn('SYNTHETIC_', value)
        self.assertEqual(driver_module.safe_bottom_error('Authorization: Bearer SYNTHETIC_TOKEN'),
                         'Authorization=[REDACTED]')

    def test_unknown_image_lookup_errors_do_not_trigger_pull(self):
        self.driver.args.allow_pull = True
        for message in ('sudo: user is not allowed to execute this command\n', 'Cannot connect to the Docker daemon\n'):
            with self.subTest(error=message), self.fake_children([('[]\n', message, 1)]), \
                    self.assertRaisesRegex(driver_module.Refusal, 'IMAGE_LOOKUP_NOT_CONFIRMED'):
                self.driver.prepare_pinned_image()
        self.assertTrue(all('pull' not in argv for argv, _ in self.calls))
        self.assertEqual(self.driver.entries, [])

    def test_only_explicit_pinned_image_miss_allows_the_approved_pull(self):
        self.driver.args.allow_pull = True
        image = {'Id': driver_module.PINNED_IMAGE_ID, 'Os': 'linux'}
        responses = [('[]\n', 'Error response from daemon: No such image: ' + driver_module.PINNED_IMAGE_ID + '\n', 1),
                     ('synthetic pinned pull\n', '', 0), (json.dumps([image]), '', 0)]
        with self.fake_children(responses):
            observed = self.driver.prepare_pinned_image()
        self.assertEqual(observed, image)
        self.assertEqual(self.calls[1][0][-2:], ['pull', driver_module.IMAGE_REFERENCE])
        self.assertEqual(len(self.calls), 3)

    def test_no_controlling_terminal_refuses_before_any_authentication(self):
        self.identity['controllingTtyDevice'] = 0
        with self.authentication_context(), patch.object(driver_module.subprocess, 'Popen') as popen, \
                self.assertRaisesRegex(driver_module.Refusal, 'LOCAL_CONTROLLING_TTY_REQUIRED'):
            self.driver.authenticate()
        popen.assert_not_called()


if __name__ == '__main__':
    unittest.main(argv=['driver-auth-tests', *remaining])
