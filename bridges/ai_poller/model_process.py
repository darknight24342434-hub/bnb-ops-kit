"""Bounded model execution, including descendants of CLI launchers.

Windows children start suspended and join a private kill-on-close Job before
running. No executable-name matching or global process cleanup is used. Capture
uses auto-deleted temporary streams rather than communicate(): inherited pipes
can otherwise make Windows' post-timeout communicate() wait indefinitely.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import math
import os
import signal
import subprocess
import tempfile
import time
from collections.abc import Mapping, Sequence


class ProcessTreeCleanupError(OSError):
    """The isolated process tree did not finish cleanup within its deadline."""


class _BasicLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
    )]


class _ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _BasicLimits),
        ("IoInfo", _IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class _Accounting(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", ctypes.c_int64), ("TotalKernelTime", ctypes.c_int64),
        ("ThisPeriodTotalUserTime", ctypes.c_int64), ("ThisPeriodTotalKernelTime", ctypes.c_int64),
        ("TotalPageFaultCount", wintypes.DWORD), ("TotalProcesses", wintypes.DWORD),
        ("ActiveProcesses", wintypes.DWORD), ("TotalTerminatedProcesses", wintypes.DWORD),
    ]


class _ThreadEntry(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
        ("th32ThreadID", wintypes.DWORD), ("th32OwnerProcessID", wintypes.DWORD),
        ("tpBasePri", wintypes.LONG), ("tpDeltaPri", wintypes.LONG), ("dwFlags", wintypes.DWORD),
    ]


class _WindowsJob:
    def __init__(self) -> None:
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        signatures = {
            "CreateJobObjectW": ([ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE),
            "SetInformationJobObject": ([wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD], wintypes.BOOL),
            "AssignProcessToJobObject": ([wintypes.HANDLE, wintypes.HANDLE], wintypes.BOOL),
            "TerminateJobObject": ([wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
            "QueryInformationJobObject": ([wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p], wintypes.BOOL),
            "CloseHandle": ([wintypes.HANDLE], wintypes.BOOL),
            "OpenProcess": ([wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
            "CreateToolhelp32Snapshot": ([wintypes.DWORD, wintypes.DWORD], wintypes.HANDLE),
            "Thread32First": ([wintypes.HANDLE, ctypes.POINTER(_ThreadEntry)], wintypes.BOOL),
            "Thread32Next": ([wintypes.HANDLE, ctypes.POINTER(_ThreadEntry)], wintypes.BOOL),
            "OpenThread": ([wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
            "ResumeThread": ([wintypes.HANDLE], wintypes.DWORD),
        }
        for name, (arguments, result) in signatures.items():
            function = getattr(self.api, name)
            function.argtypes, function.restype = arguments, result
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            self._fail("create_job")
        limits = _ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x00002000  # KILL_ON_JOB_CLOSE; no breakaway.
        if not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.get_last_error()
            self.close()
            raise OSError(error, "model_process:set_job_limits")

    @staticmethod
    def _fail(operation: str) -> None:
        raise OSError(ctypes.get_last_error(), f"model_process:{operation}")

    def attach_and_resume(self, pid: int) -> None:
        # The suspended child cannot spawn descendants before assignment. If
        # Windows refuses the nested job, fail closed instead of running bare.
        process = self.api.OpenProcess(0x0101, False, pid)  # SET_QUOTA | TERMINATE
        if not process:
            self._fail("open_suspended_process")
        try:
            if not self.api.AssignProcessToJobObject(self.handle, process):
                self._fail("assign_job")
        finally:
            self.api.CloseHandle(process)

        snapshot = self.api.CreateToolhelp32Snapshot(0x00000004, 0)  # SNAPTHREAD
        if snapshot == ctypes.c_void_p(-1).value:
            self._fail("snapshot_threads")
        try:
            entry = _ThreadEntry()
            entry.dwSize = ctypes.sizeof(entry)
            found = self.api.Thread32First(snapshot, ctypes.byref(entry))
            while found:
                if entry.th32OwnerProcessID == pid:
                    thread = self.api.OpenThread(0x0002, False, entry.th32ThreadID)  # SUSPEND_RESUME
                    if not thread:
                        self._fail("open_primary_thread")
                    try:
                        if self.api.ResumeThread(thread) == 0xFFFFFFFF:
                            self._fail("resume_primary_thread")
                        return
                    finally:
                        self.api.CloseHandle(thread)
                found = self.api.Thread32Next(snapshot, ctypes.byref(entry))
            raise OSError("model_process:suspended_thread_missing")
        finally:
            self.api.CloseHandle(snapshot)

    def _active_processes(self) -> int:
        state = _Accounting()
        if not self.api.QueryInformationJobObject(self.handle, 1, ctypes.byref(state), ctypes.sizeof(state), None):
            self._fail("query_job")
        return state.ActiveProcesses

    def terminate_and_wait(self, deadline: float) -> None:
        if not self._active_processes():
            return
        if not self.api.TerminateJobObject(self.handle, 1):
            self._fail("terminate_job")
        while self._active_processes():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProcessTreeCleanupError("model_process:job_cleanup_timeout")
            time.sleep(min(0.01, remaining))

    def close(self) -> None:
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


def _cleanup(proc: subprocess.Popen[bytes], job: _WindowsJob | None, timeout: float) -> None:
    deadline = time.monotonic() + timeout
    try:
        if job is not None:
            job.terminate_and_wait(deadline)
        elif os.name != "nt":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    finally:
        # Also covers a failure before job assignment: only the suspended
        # process created by this call is killed, never another CLI session.
        try:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=max(0.001, deadline - time.monotonic()))
        except subprocess.TimeoutExpired as exc:
            raise ProcessTreeCleanupError("model_process:parent_cleanup_timeout") from exc
        finally:
            if job is not None:
                job.close()


def run_model_process(
    command: Sequence[str], *, cwd: str, env: Mapping[str, str], timeout: float,
    input: bytes | None = None, cleanup_timeout: float = 3.0,
) -> subprocess.CompletedProcess[bytes]:
    """Capture a CLI result; timeout/normal return both clean up its descendants.

    There are no pipe-reader/writer threads and no unbounded communicate/wait.
    Runtime has its requested deadline plus at most cleanup_timeout for tree
    cleanup. Temporary prompt/output streams are closed and deleted on exit.
    """
    if not math.isfinite(timeout) or timeout <= 0 or not math.isfinite(cleanup_timeout) or cleanup_timeout <= 0:
        raise ValueError("model_process:timeouts_must_be_positive")
    with tempfile.TemporaryFile() as stdin_file, tempfile.TemporaryFile() as stdout_file, tempfile.TemporaryFile() as stderr_file:
        if input is not None:
            stdin_file.write(input)
        stdin_file.seek(0)
        job = _WindowsJob() if os.name == "nt" else None
        proc = None
        expired = False
        started = time.monotonic()
        try:
            options = {"creationflags": 0x00000004 | 0x08000000} if job is not None else {"start_new_session": True}
            proc = subprocess.Popen(
                list(command), cwd=cwd, env=dict(env), stdin=stdin_file,
                stdout=stdout_file, stderr=stderr_file, **options,
            )
            if job is not None:
                job.attach_and_resume(proc.pid)
            try:
                proc.wait(timeout=max(0.001, timeout - (time.monotonic() - started)))
            except subprocess.TimeoutExpired:
                expired = True
        finally:
            if proc is not None:
                _cleanup(proc, job, cleanup_timeout)
            elif job is not None:
                job.close()

        stdout_file.seek(0)
        stderr_file.seek(0)
        stdout, stderr = stdout_file.read(), stderr_file.read()
        if expired:
            raise subprocess.TimeoutExpired(command, timeout, output=stdout, stderr=stderr)
        return subprocess.CompletedProcess(command, proc.returncode, stdout, stderr)
