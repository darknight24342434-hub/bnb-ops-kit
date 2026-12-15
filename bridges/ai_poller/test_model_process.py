"""Synthetic child processes only: no CLI model, credentials, service or DB."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import model_process as m


def is_running(pid: int) -> bool:
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    api.GetExitCodeProcess.restype = wintypes.BOOL
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    process = api.OpenProcess(0x1000, False, pid)
    if not process:
        return False
    try:
        code = wintypes.DWORD()
        if not api.GetExitCodeProcess(process, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return code.value == 259  # STILL_ACTIVE
    finally:
        api.CloseHandle(process)


class ModelProcessTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="example-bnb-model-process-test-")
        self.addCleanup(self.temporary.cleanup)
        self.folder = pathlib.Path(self.temporary.name)
        self.environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}

    def run_child(self, code: str, **options) -> subprocess.CompletedProcess[bytes]:
        return m.run_model_process(
            [sys.executable, "-I", "-B", "-c", code],
            cwd=str(self.folder), env=self.environment, timeout=options.pop("timeout", 5), **options,
        )

    def pid_program(self, name: str, remainder: str = "time.sleep(30)") -> str:
        return (
            "import os,pathlib,subprocess,sys,time; "
            f"pathlib.Path({str(self.folder / name)!r}).write_text(str(os.getpid())); "
            + remainder
        )

    def assert_pid_stopped(self, name: str) -> None:
        pid_file = self.folder / name
        self.assertTrue(pid_file.is_file(), f"synthetic {name} did not start")
        self.assertFalse(is_running(int(pid_file.read_text())), f"synthetic {name} survived cleanup")

    def test_normal_result_preserves_binary_input_output_and_stderr(self) -> None:
        payload = bytes(range(256)) * 4096
        result = self.run_child(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.stderr.buffer.write(b'diagnostic')",
            input=payload,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, payload)
        self.assertEqual(result.stderr, b"diagnostic")

    def test_nonzero_exit_preserves_result(self) -> None:
        result = self.run_child("import sys; print('partial'); print('failure',file=sys.stderr); sys.exit(7)")
        self.assertEqual(result.returncode, 7)
        self.assertEqual(result.stdout.strip(), b"partial")
        self.assertEqual(result.stderr.strip(), b"failure")

    def test_timeout_of_stdin_nonreader_is_bounded(self) -> None:
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            self.run_child(self.pid_program("nonreader"), input=b"x" * 1_000_000, timeout=0.6, cleanup_timeout=1)
        self.assertLess(time.monotonic() - started, 2.5)
        self.assert_pid_stopped("nonreader")

    def test_temporary_streams_are_deleted_on_success_and_timeout(self) -> None:
        with mock.patch.object(m.tempfile, "gettempdir", return_value=str(self.folder)):
            self.run_child("print('fixture')", input=b"synthetic input")
            self.assertEqual(list(self.folder.iterdir()), [])
            with self.assertRaises(subprocess.TimeoutExpired):
                self.run_child("import time; time.sleep(30)", timeout=0.3, cleanup_timeout=1)
            # Windows can finish delete-on-close just after job termination;
            # verify bounded disappearance rather than a scheduling instant.
            deadline = time.monotonic() + 1
            while list(self.folder.iterdir()) and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(list(self.folder.iterdir()), [])

    @unittest.skipUnless(os.name == "nt", "Windows Job membership and process-exit checks")
    def test_timeout_kills_descendants_holding_a_pipe_but_not_an_unrelated_process(self) -> None:
        sentinel = subprocess.Popen([sys.executable, "-I", "-B", "-c", "import time; time.sleep(30)"],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            grandchild = self.pid_program("grandchild")
            child = self.pid_program("child", f"subprocess.Popen([sys.executable,'-I','-B','-c',{grandchild!r}]); time.sleep(30)")
            # The child and grandchild both keep the wrapper's capture pipe
            # open. Killing only the wrapper reproduces the original hang.
            wrapper = self.pid_program("wrapper", f"p=subprocess.Popen([sys.executable,'-I','-B','-c',{child!r}],stdout=subprocess.PIPE,stderr=subprocess.PIPE); p.communicate()")
            started = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                self.run_child(wrapper, timeout=1.5, cleanup_timeout=1)
            self.assertLess(time.monotonic() - started, 3.5)
            for name in ("wrapper", "child", "grandchild"):
                self.assert_pid_stopped(name)
            self.assertIsNone(sentinel.poll(), "an unrelated process was touched")
        finally:
            sentinel.kill()
            sentinel.wait(timeout=3)

    @unittest.skipUnless(os.name == "nt", "Windows Job retains descendants after parent exit")
    def test_normal_wrapper_exit_also_cleans_up_its_orphan_child(self) -> None:
        child = self.pid_program("orphan")
        marker = str(self.folder / "orphan")
        wrapper = (
            "import pathlib,subprocess,sys,time\n"
            f"subprocess.Popen([sys.executable,'-I','-B','-c',{child!r}])\n"
            "deadline=time.monotonic()+3\n"
            f"while not pathlib.Path({marker!r}).exists() and time.monotonic()<deadline: time.sleep(.01)\n"
            "print('complete')\n"
        )
        started = time.monotonic()
        result = self.run_child(wrapper)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), b"complete")
        self.assertLess(time.monotonic() - started, 3.5)
        self.assert_pid_stopped("orphan")

    @unittest.skipUnless(os.name == "nt", "Windows starts suspended until assigned to a private Job")
    def test_job_assignment_failure_never_runs_the_child(self) -> None:
        with mock.patch.object(m._WindowsJob, "attach_and_resume", side_effect=OSError("synthetic assignment refusal")):
            with self.assertRaisesRegex(OSError, "synthetic assignment refusal"):
                self.run_child(self.pid_program("must-not-run"))
        self.assertFalse((self.folder / "must-not-run").exists())

    @unittest.skipUnless(os.name == "nt", "Windows kill-on-close remains the cleanup fallback")
    def test_cleanup_error_still_closes_the_job_and_kills_its_child(self) -> None:
        child = self.pid_program("cleanup-fallback-child")
        marker = str(self.folder / "cleanup-fallback-child")
        wrapper = (
            "import pathlib,subprocess,sys,time\n"
            f"subprocess.Popen([sys.executable,'-I','-B','-c',{child!r}])\n"
            "deadline=time.monotonic()+3\n"
            f"while not pathlib.Path({marker!r}).exists() and time.monotonic()<deadline: time.sleep(.01)\n"
        )
        with mock.patch.object(m._WindowsJob, "terminate_and_wait", side_effect=m.ProcessTreeCleanupError("synthetic cleanup refusal")):
            with self.assertRaisesRegex(m.ProcessTreeCleanupError, "synthetic cleanup refusal"):
                self.run_child(wrapper)
        pid_file = self.folder / "cleanup-fallback-child"
        self.assertTrue(pid_file.exists())
        pid = int(pid_file.read_text())
        deadline = time.monotonic() + 1
        while is_running(pid) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(is_running(pid))

    def test_start_failure_and_invalid_timeout_fail_without_a_process(self) -> None:
        with self.assertRaises(FileNotFoundError):
            m.run_model_process([str(self.folder / "missing.exe")], cwd=str(self.folder), env=self.environment, timeout=1)
        for value in (0, -1, float("inf"), float("nan")):
            with self.subTest(timeout=value), self.assertRaises(ValueError):
                self.run_child("pass", timeout=value)


if __name__ == "__main__":
    unittest.main()
