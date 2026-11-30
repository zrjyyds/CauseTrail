"""Offline extraction scope injection. Never starts WSL, sudo or Docker."""
import base64
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

source = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("node_extraction", source / "scripts/extract-windows-linux-docker-node.py")
extractor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extractor)


class ExtractionAccessBindingTests(unittest.TestCase):
    def binding(self):
        return dict(endpoint="unix:///var/run/docker.sock", daemonId="SYNTHETIC_DAEMON", daemonVersion="29.9.3",
                    architecture="amd64", imageId=extractor.IMAGE_ID,
                    dockerCli=dict(path="/usr/bin/docker", sha256="a" * 64))

    def run_failure(self, *, change_at=None, reply=None, cli_sha="a" * 64, command_failure=None):
        output = source.parent / "outputs/causetrail-final-implementation-preparation-20261106"
        root = Path(tempfile.mkdtemp(prefix="extraction-binding-offline-", dir=output))
        responses = ["unix:///var/run/docker.sock",
                     dict(ID="SYNTHETIC_DAEMON", SecurityOptions=["name=seccomp,profile=builtin"]),
                     dict(Version="29.9.3", Os="linux", Arch="amd64"),
                     [dict(Id=extractor.IMAGE_ID, Os="linux", Architecture="amd64", Config={"Volumes": None})]]
        if change_at is not None:
            responses[change_at] = reply
        calls = []
        def runner(argv, **_kwargs):
            calls.append(argv)
            index = len(calls) - 1
            if any(value in argv for value in ["create", "start", "run", "rm", "cp"]):
                raise AssertionError("MUTATION_BEFORE_ACCESS_BINDING")
            if command_failure is not None:
                return subprocess.CompletedProcess(argv, 1, b"", command_failure)
            return subprocess.CompletedProcess(argv, 0, json.dumps(responses[index]).encode(), b"")
        args = ["extract", "--execute-authorized-test-only", "--docker-access", "USER_SOCKET", "--expected-access",
                base64.b64encode(json.dumps(self.binding()).encode()).decode()]
        with mock.patch.object(sys, "argv", args), mock.patch.object(sys, "platform", "linux"), \
                mock.patch.object(extractor.os, "getuid", return_value=1000, create=True), \
                mock.patch.object(extractor.tempfile, "mkdtemp", return_value=str(root)), \
                mock.patch.object(extractor, "docker_cli_pin", return_value=cli_sha), \
                mock.patch.object(extractor.subprocess, "run", side_effect=runner), \
                mock.patch.object(extractor.platform, "machine", return_value="x86_64"), mock.patch("builtins.print"):
            code = extractor.main()
        report = json.loads((root / "NODE_EXTRACTION.json").read_text())
        self.assertEqual(code, 1)
        self.assertEqual(report["status"], "FAILED")
        self.assertFalse(report["containerStarted"])
        self.assertIsNone(report["containerId"])
        self.assertEqual(report["containerCleanup"], "NOT_CREATED")
        self.assertFalse(any("create" in argv for argv in calls))
        return report, calls

    def test_binding_rejects_invalid_endpoint_cli_or_image_without_any_command(self):
        for field, wrong in [("endpoint", "tcp://host:2375"), ("daemonId", ""), ("architecture", "arm64"),
                             ("daemonVersion", "29.9.2"), ("imageId", "sha256:" + "0" * 64),
                             ("dockerCli", dict(path="/tmp/docker", sha256="a" * 64))]:
            binding = {**self.binding(), field: wrong}
            with self.assertRaisesRegex(RuntimeError, "EXPECTED_ACCESS_REJECTED"):
                extractor.access_binding(base64.b64encode(json.dumps(binding).encode()).decode())
        self.assertIsNone(extractor.access_binding(None))

    def test_cli_digest_drift_stops_before_even_context(self):
        report, calls = self.run_failure(cli_sha="b" * 64)
        self.assertEqual(calls, [])
        self.assertEqual(report["firstUnderlyingError"], "FIXED_DOCKER_CLI_REQUIRED")

    def test_endpoint_daemon_server_and_image_drift_stop_before_create(self):
        cases = [(0, "unix:///run/unapproved.sock", "FIXED_UNIX_DOCKER_ENDPOINT_REQUIRED"),
                 (1, dict(ID="OTHER_DAEMON", SecurityOptions=["name=seccomp,profile=builtin"]), "FIXED_DOCKER_DAEMON_REQUIRED"),
                 (1, dict(ID="SYNTHETIC_DAEMON", SecurityOptions=["name=rootless", "name=seccomp,profile=builtin"]), "FIXED_DOCKER_DAEMON_REQUIRED"),
                 (2, dict(Version="29.9.2", Os="linux", Arch="amd64"), "FIXED_DOCKER_SERVER_REQUIRED"),
                 (3, [dict(Id="sha256:" + "0" * 64, Os="linux", Architecture="amd64", Config={})], "PINNED_IMAGE_ID_OR_VOLUMES_REJECTED")]
        for index, value, expected in cases:
            report, calls = self.run_failure(change_at=index, reply=value)
            self.assertEqual(report["firstUnderlyingError"], expected)
            self.assertEqual(len(calls), index + 1)
            for argv in calls[1:]:
                self.assertEqual(argv[:3], ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"])

    def test_first_permission_error_and_each_raw_call_are_frozen_without_retry(self):
        raw = b"permission denied while trying to connect to the docker API at unix:///var/run/docker.sock\n"
        report, calls = self.run_failure(command_failure=raw)
        self.assertEqual(len(calls), 1)
        self.assertEqual(report["firstUnderlyingError"], raw.decode().strip())
        self.assertEqual(report["firstCliFailure"]["exitCode"], 1)
        self.assertEqual(base64.b64decode(report["firstCliFailure"]["stderrBase64"]), raw)
        self.assertEqual(report["calls"][0], report["firstCliFailure"])

    def test_work_deadline_stops_new_work_while_cleanup_has_a_separate_reserved_budget(self):
        self.assertEqual(extractor.WORK_BUDGET_SECONDS, 90)
        self.assertEqual(extractor.CLEANUP_BUDGET_SECONDS, 45)
        with mock.patch.object(extractor.time, 'monotonic', return_value=91):
            with self.assertRaisesRegex(RuntimeError, 'EXTRACTION_DEADLINE_EXHAUSTED'):
                extractor.bounded_timeout(90)
            self.assertEqual(extractor.bounded_timeout(135), 30)
            self.assertEqual(extractor.bounded_timeout(100, 10), 9)
        with mock.patch.object(extractor.time, 'monotonic', return_value=136):
            with self.assertRaisesRegex(RuntimeError, 'EXTRACTION_DEADLINE_EXHAUSTED'):
                extractor.bounded_timeout(135)


if __name__ == "__main__":
    unittest.main(verbosity=2)
