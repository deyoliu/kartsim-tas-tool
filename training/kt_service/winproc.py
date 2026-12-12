"""Windows process helpers: liveness by (pid, creation time), tree kill, machine load, single-instance mutex. Nothing here opens a window."""
import ctypes
import os
import subprocess
from ctypes import wintypes

CREATE_NO_WINDOW = 0x08000000
BELOW_NORMAL_PRIORITY = 0x00004000
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_k32.OpenProcess.restype = wintypes.HANDLE
_k32.CreateMutexW.restype = wintypes.HANDLE
_k32.GetCurrentProcess.restype = wintypes.HANDLE
_k32.CloseHandle.argtypes = [wintypes.HANDLE]
_k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
_k32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
STILL_ACTIVE = 259
ERROR_ALREADY_EXISTS = 183


class _FileTime(ctypes.Structure):
    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]

    def value(self) -> int:
        return (self.hi << 32) | self.lo


def created_at(pid: int) -> int | None:
    """Creation time (FILETIME ticks) of a running process, None when no such process runs."""
    handle = _k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        code = wintypes.DWORD()
        if not _k32.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != STILL_ACTIVE:
            return None
        made, a, b, c = _FileTime(), _FileTime(), _FileTime(), _FileTime()
        _k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(_FileTime)] * 4
        if not _k32.GetProcessTimes(handle, ctypes.byref(made), ctypes.byref(a), ctypes.byref(b), ctypes.byref(c)):
            return None
        return made.value()
    finally:
        _k32.CloseHandle(handle)


def is_same_process(pid: int, created: int | None) -> bool:
    """True when pid still runs and is the process that was started at `created` (a reused pid does not match)."""
    now = created_at(pid)
    return now is not None and (created is None or now == created)


def kill_tree(pid: int) -> None:
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, creationflags=CREATE_NO_WINDOW)


def lower_own_priority() -> None:
    _k32.SetPriorityClass(_k32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY)


def cpu_times() -> tuple[int, int]:
    """(idle, busy+idle) ticks of the whole machine."""
    idle, kernel, user = _FileTime(), _FileTime(), _FileTime()
    _k32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
    return idle.value(), kernel.value() + user.value()


class _MemoryStatus(ctypes.Structure):
    _fields_ = [("length", wintypes.DWORD), ("load", wintypes.DWORD), ("totalPhys", ctypes.c_ulonglong), ("availPhys", ctypes.c_ulonglong),
                ("totalPage", ctypes.c_ulonglong), ("availPage", ctypes.c_ulonglong), ("totalVirtual", ctypes.c_ulonglong),
                ("availVirtual", ctypes.c_ulonglong), ("availExtended", ctypes.c_ulonglong)]


def memory_mb() -> tuple[int, int]:
    """(used, total) physical memory in MB."""
    status = _MemoryStatus()
    status.length = ctypes.sizeof(status)
    _k32.GlobalMemoryStatusEx(ctypes.byref(status))
    return int((status.totalPhys - status.availPhys) / 2**20), int(status.totalPhys / 2**20)


def logical_cores() -> int:
    return os.cpu_count() or 1


def hold_mutex(name: str) -> bool:
    """Take a machine-wide named mutex for the life of this process; False when another process holds it."""
    handle = _k32.CreateMutexW(None, False, name)
    if not handle:
        return False
    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        _k32.CloseHandle(handle)
        return False
    return True  # the handle stays open until the process ends
