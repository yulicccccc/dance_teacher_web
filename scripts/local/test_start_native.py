"""Launcher tests use only temporary files and fake processes/network."""
import importlib.util
import json
from pathlib import Path
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch


SPEC = importlib.util.spec_from_file_location("start_native", Path(__file__).with_name("start_native.py"))
launcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(launcher)


class NativeLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        (self.root / "VERSION").write_text("1.3.4\n")
        self.marker = self.root / "artifacts/local-runtime/native-8000.json"
        self.command = launcher.expected_command(self.root, 8000)
        self.identity = self.command, "Sat Oct 3 18:00:00 2026"
        self.record = {"pid": 12345, "root": str(self.root), "port": 8000,
                       "version": "1.3.4", "command": self.command,
                       "started": self.identity[1]}

    def write_marker(self, **changes):
        self.marker.parent.mkdir(parents=True, exist_ok=True)
        self.marker.write_text(json.dumps({**self.record, **changes}))

    def test_read_owned_requires_command_birth_root_and_port(self):
        self.write_marker()
        with patch.object(launcher, "process_identity", return_value=self.identity):
            self.assertEqual(launcher.read_owned(self.marker, self.root, 8000), self.record)
            for changes in ({"root": "/other"}, {"port": 8001},
                            {"started": "a different process"}, {"command": ["python", "other.py"]}):
                self.write_marker(**changes)
                self.assertIsNone(launcher.read_owned(self.marker, self.root, 8000))

    def test_stale_pid_and_malformed_marker_are_not_owned(self):
        self.write_marker()
        with patch.object(launcher, "process_identity", return_value=None):
            self.assertIsNone(launcher.read_owned(self.marker, self.root, 8000))
        for body in ("not json", "[]", '{"pid": true}'):
            self.marker.write_text(body)
            self.assertIsNone(launcher.read_owned(self.marker, self.root, 8000))

    def test_correct_health_reuses_and_does_not_probe_or_launch(self):
        with patch.object(launcher, "health_version", return_value="1.3.4"), \
             patch.object(launcher, "docker_ready") as docker, \
             patch.object(launcher, "open_app") as open_app, \
             patch.object(launcher.subprocess, "Popen") as process:
            self.assertEqual(launcher.launch(self.root, 8000), 0)
            open_app.assert_called_once_with(8000, "1.3.4")
            process.assert_not_called()
            docker.assert_not_called()

    def test_responsive_docker_keeps_existing_path(self):
        with patch.object(launcher, "health_version", return_value="1.3.3"), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "docker_ready", return_value=True), \
             patch.object(launcher.subprocess, "Popen") as process:
            self.assertEqual(launcher.launch(self.root, 8000), 1)
            process.assert_not_called()

    def test_unresponsive_docker_and_foreign_port_fail_without_killing(self):
        with patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "docker_ready", return_value=False), \
             patch.object(launcher, "port_busy", return_value=True), \
             patch.object(launcher.os, "kill") as kill, \
             patch.object(launcher.subprocess, "Popen") as process:
            with self.assertRaisesRegex(launcher.LaunchError, "端口"):
                launcher.launch(self.root, 8000)
            kill.assert_not_called()
            process.assert_not_called()

    def test_warming_owned_process_is_reused_no_duplicate(self):
        with patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=self.record), \
             patch.object(launcher, "wait_ready", return_value=0) as wait, \
             patch.object(launcher.subprocess, "Popen") as process:
            self.assertEqual(launcher.launch(self.root, 8000), 0)
            wait.assert_called_once()
            process.assert_not_called()

    def test_fallback_uses_same_data_and_dist_and_daemonizes(self):
        with patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "docker_ready", return_value=False), \
             patch.object(launcher, "port_busy", return_value=False), \
             patch.object(launcher, "check_runtime"), \
             patch.object(launcher, "process_identity", return_value=self.identity), \
             patch.object(launcher, "wait_ready", return_value=0), \
             patch.object(launcher.subprocess, "Popen", return_value=Mock(pid=12345)) as process:
            self.assertEqual(launcher.launch(self.root, 8000), 0)
            args, options = process.call_args
            self.assertEqual(args[0], self.command)
            self.assertTrue(options["start_new_session"])
            self.assertEqual(options["cwd"], self.root / "backend")
            self.assertEqual(options["env"]["DANCE_TEACHER_DATA_DIR"], str(self.root / "backend/data"))
            self.assertEqual(options["env"]["FRONTEND_DIST"], str(self.root / "frontend/dist"))
            self.assertEqual(options["env"]["PERF_DIAGNOSTICS"], "0")
            self.assertEqual(options["env"]["DANCE_TEACHER_STEMS"], "0")
            self.assertEqual(json.loads(self.marker.read_text()), self.record)

    def test_upgrade_only_stops_verified_owned_service(self):
        old = {**self.record, "version": "1.3.3"}
        with patch.object(launcher, "health_version", side_effect=["1.3.3", None]), \
             patch.object(launcher, "read_owned", return_value=old), \
             patch.object(launcher, "stop_owned", return_value=True) as stop, \
             patch.object(launcher, "docker_ready", return_value=True):
            self.assertEqual(launcher.launch(self.root, 8000), 1)
            stop.assert_called_once_with(self.marker, self.root, 8000)

    def test_stop_never_kills_unowned_service(self):
        with patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher.os, "kill") as kill:
            self.assertFalse(launcher.stop_owned(self.marker, self.root, 8000))
            kill.assert_not_called()

    def test_stop_verifies_again_then_sends_only_term(self):
        self.write_marker()
        with patch.object(launcher, "read_owned", return_value=self.record), \
             patch.object(launcher, "process_identity", side_effect=[self.identity, None]), \
             patch.object(launcher.os, "kill") as kill:
            self.assertTrue(launcher.stop_owned(self.marker, self.root, 8000))
            kill.assert_called_once_with(12345, signal.SIGTERM)
            self.assertFalse(self.marker.exists())

    def test_stop_refuses_changed_identity(self):
        with patch.object(launcher, "read_owned", return_value=self.record), \
             patch.object(launcher, "process_identity", return_value=(["another"], "new")), \
             patch.object(launcher.os, "kill") as kill:
            with self.assertRaises(launcher.LaunchError):
                launcher.stop_owned(self.marker, self.root, 8000)
            kill.assert_not_called()

    def test_timeout_kills_only_own_client_process_group(self):
        process = Mock(pid=321)
        process.communicate.side_effect = [subprocess.TimeoutExpired("docker", 5), ("", "")]
        with patch.object(launcher.subprocess, "Popen", return_value=process) as popen, \
             patch.object(launcher.os, "killpg") as killpg:
            with self.assertRaises(launcher.LaunchError):
                launcher.run_bounded(["docker", "info"], 5)
            self.assertTrue(popen.call_args.kwargs["start_new_session"])
            killpg.assert_called_once_with(321, signal.SIGTERM)

    def test_second_launcher_lock_is_bounded_and_creates_no_process(self):
        with patch.object(launcher.fcntl, "flock", side_effect=BlockingIOError), \
             patch.object(launcher.time, "monotonic", side_effect=[0, 16]), \
             patch.object(launcher.subprocess, "Popen") as process:
            with self.assertRaisesRegex(launcher.LaunchError, "另一个启动器"):
                launcher.launch(self.root, 8000)
            process.assert_not_called()

    def test_startup_timeout_preserves_marker_and_does_not_force_stop(self):
        self.write_marker()
        with patch.object(launcher.time, "monotonic", side_effect=[0, 2]), \
             patch.object(launcher.os, "kill") as kill:
            with self.assertRaisesRegex(launcher.LaunchError, "还在启动"):
                launcher.wait_ready(self.root, 8000, "1.3.4", self.marker, True, 1)
            self.assertTrue(self.marker.exists())
            kill.assert_not_called()

    def test_missing_existing_runtime_does_not_install(self):
        with patch.object(launcher, "run_bounded") as run:
            with self.assertRaisesRegex(launcher.LaunchError, "运行环境"):
                launcher.check_runtime(self.root)
            run.assert_not_called()

    def optional_stem_assets(self):
        python = self.root / "artifacts/stem-validation/runtime/.venv/bin/python"
        python.parent.mkdir(parents=True)
        python.write_text("fake installed runtime")
        models = self.root / "artifacts/stem-validation/models"
        models.mkdir(parents=True)
        return python, models

    def test_missing_optional_stems_leave_core_available_without_downloading(self):
        with patch.object(launcher, "run_bounded") as run:
            self.assertEqual(launcher.stem_environment(self.root), {"DANCE_TEACHER_STEMS": "0"})
            run.assert_not_called()

    def test_validated_optional_stems_enable_only_fixed_local_assets(self):
        python, models = self.optional_stem_assets()
        with patch.object(launcher, "run_bounded", return_value=Mock(returncode=0)) as run:
            self.assertEqual(launcher.stem_environment(self.root), {
                "DANCE_TEACHER_STEMS": "1", "DANCE_TEACHER_STEM_PYTHON": str(python),
                "DANCE_TEACHER_STEM_MODELS": str(models),
            })
            self.assertEqual(run.call_count, 2)
            first, second = run.call_args_list
            self.assertEqual(first.args[0][0], str(python))
            self.assertEqual(second.args[0][0], str(self.root / "backend/.venv/bin/python"))
            self.assertIn("pinned_model_files", second.args[0][2])
            self.assertEqual(second.args[0][-1], str(models))

    def test_bad_package_or_model_hash_disables_optional_stems_without_failing_core(self):
        self.optional_stem_assets()
        for receipts in ([Mock(returncode=1)], [Mock(returncode=0), Mock(returncode=1)]):
            with self.subTest(receipts=receipts), patch.object(launcher, "run_bounded", side_effect=receipts):
                self.assertEqual(launcher.stem_environment(self.root), {"DANCE_TEACHER_STEMS": "0"})
        with patch.object(launcher, "run_bounded", side_effect=launcher.LaunchError("bounded timeout")):
            self.assertEqual(launcher.stem_environment(self.root), {"DANCE_TEACHER_STEMS": "0"})

    def test_native_missing_assets_override_inherited_unsafe_worker_flag(self):
        with patch.dict(launcher.os.environ, {"DANCE_TEACHER_STEMS": "1"}), \
             patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "docker_ready", return_value=False), \
             patch.object(launcher, "port_busy", return_value=False), \
             patch.object(launcher, "check_runtime"), \
             patch.object(launcher, "process_identity", return_value=self.identity), \
             patch.object(launcher, "wait_ready", return_value=0), \
             patch.object(launcher.subprocess, "Popen", return_value=Mock(pid=12345)) as process:
            self.assertEqual(launcher.launch(self.root, 8000), 0)
            self.assertEqual(process.call_args.kwargs["env"]["DANCE_TEACHER_STEMS"], "0")

    def test_configured_offline_stems_prefer_native_even_with_healthy_docker(self):
        options = {"DANCE_TEACHER_STEMS": "1", "DANCE_TEACHER_STEM_PYTHON": "/installed/python",
                   "DANCE_TEACHER_STEM_MODELS": "/installed/models"}
        with patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "stem_environment", return_value=options) as stem_environment, \
             patch.object(launcher, "docker_ready", return_value=True) as docker, \
             patch.object(launcher, "port_busy", return_value=False), \
             patch.object(launcher, "check_runtime"), \
             patch.object(launcher, "process_identity", return_value=self.identity), \
             patch.object(launcher, "wait_ready", return_value=0), \
             patch.object(launcher.subprocess, "Popen", return_value=Mock(pid=12345)) as process:
            self.assertEqual(launcher.launch(self.root, 8000), 0)
            docker.assert_not_called()
            stem_environment.assert_called_once_with(self.root)
            self.assertEqual(process.call_args.kwargs["env"]["DANCE_TEACHER_STEMS"], "1")
            self.assertEqual(process.call_args.kwargs["env"]["DANCE_TEACHER_STEM_PYTHON"], "/installed/python")

    def test_missing_offline_stems_preserve_healthy_docker_priority(self):
        with patch.object(launcher, "health_version", return_value=None), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "stem_environment", return_value={"DANCE_TEACHER_STEMS": "0"}) as stem_environment, \
             patch.object(launcher, "docker_ready", return_value=True) as docker, \
             patch.object(launcher.subprocess, "Popen") as process:
            self.assertEqual(launcher.launch(self.root, 8000), 1)
            stem_environment.assert_called_once_with(self.root)
            docker.assert_called_once_with()
            process.assert_not_called()

    def test_configured_native_stems_do_not_stop_an_unowned_port_occupant(self):
        with patch.object(launcher, "health_version", return_value="1.3.3"), \
             patch.object(launcher, "read_owned", return_value=None), \
             patch.object(launcher, "stem_environment", return_value={"DANCE_TEACHER_STEMS": "1"}), \
             patch.object(launcher, "docker_ready", return_value=True) as docker, \
             patch.object(launcher.os, "kill") as kill, \
             patch.object(launcher.subprocess, "Popen") as process:
            with self.assertRaisesRegex(launcher.LaunchError, "端口"):
                launcher.launch(self.root, 8000)
            docker.assert_not_called()
            kill.assert_not_called()
            process.assert_not_called()


if __name__ == "__main__":
    unittest.main()
