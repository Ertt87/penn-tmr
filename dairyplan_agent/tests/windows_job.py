"""Own and reap a Windows process tree before a test reuses its files."""

from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import subprocess
import sys
import time


class JobAccounting(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", ctypes.c_longlong),
        ("TotalKernelTime", ctypes.c_longlong),
        ("ThisPeriodTotalUserTime", ctypes.c_longlong),
        ("ThisPeriodTotalKernelTime", ctypes.c_longlong),
        ("TotalPageFaultCount", wintypes.DWORD),
        ("TotalProcesses", wintypes.DWORD),
        ("ActiveProcesses", wintypes.DWORD),
        ("TotalTerminatedProcesses", wintypes.DWORD),
    ]


class JobLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class JobExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JobLimits),
        ("IoInfo", ctypes.c_ulonglong * 6),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


@contextmanager
def windows_job(command, *, cwd, stdout, stderr, env=None):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
    kernel.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID,
                                                wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())

    def active_processes():
        info = JobAccounting()
        basic_accounting_information = 1
        if not kernel.QueryInformationJobObject(job, basic_accounting_information, ctypes.byref(info),
                                                ctypes.sizeof(info), None):
            raise ctypes.WinError(ctypes.get_last_error())
        return info.ActiveProcesses

    try:
        limits = JobExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        extended_limit_information = 9
        if not kernel.SetInformationJobObject(job, extended_limit_information, ctypes.byref(limits),
                                              ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        # Start the root command only after the gate has been placed in the job.
        gate = """
import subprocess
import sys

if sys.stdin.buffer.read(1) != b'1':
    sys.exit(1)
sys.exit(subprocess.call(sys.argv[1:], stdin=subprocess.DEVNULL))
"""
        runner = subprocess.Popen([sys.executable, "-I", "-B", "-c", gate, *command], cwd=cwd, env=env,
                                  stdin=subprocess.PIPE, stdout=stdout, stderr=stderr)
        with runner.stdin:
            if not kernel.AssignProcessToJobObject(job, int(runner._handle)):
                error = ctypes.WinError(ctypes.get_last_error())
                runner.stdin.close()
                runner.wait(timeout=10)
                raise error
            runner.stdin.write(b"1")
        try:
            yield runner
        finally:
            deadline = time.monotonic() + 10
            if active_processes() and not kernel.TerminateJobObject(job, 1):
                raise ctypes.WinError(ctypes.get_last_error())
            while active_processes():
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Process tree of PID {runner.pid} did not stop: {command[0]}")
                time.sleep(0.02)
            runner.wait(timeout=max(0, deadline - time.monotonic()))
    finally:
        if not kernel.CloseHandle(job):
            raise ctypes.WinError(ctypes.get_last_error())
