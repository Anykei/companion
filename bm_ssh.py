"""Passive ownership check for the Radxa loopback port on Windows."""

import asyncio
import ctypes
import ntpath
import sys
from ctypes import wintypes
from dataclasses import dataclass
from functools import lru_cache
from typing import Literal

RADXA_PORT = 1235
PROBE_TIMEOUT = 1.0
MAX_TCP_TABLE = 16 * 1024 * 1024
AF_INET, AF_INET6 = 2, 23
TCP_TABLE_OWNER_PID_LISTENER = 3
ERROR_INSUFFICIENT_BUFFER = 122
LOAD_LIBRARY_SEARCH_SYSTEM32 = 0x800
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
STILL_ACTIVE = 259

ProbeState = Literal["verified", "missing", "foreign", "unknown", "unsupported"]


@dataclass(frozen=True)
class ListenerIdentity:
    pid: int
    created_at: int  # Windows FILETIME ticks


@dataclass(frozen=True)
class ListenerProbe:
    state: ProbeState
    identity: ListenerIdentity | None = None


class _Tcp4Row(ctypes.Structure):
    _fields_ = [
        ("state", ctypes.c_uint32),
        ("local_address", ctypes.c_uint32),
        ("local_port", ctypes.c_uint32),
        ("remote_address", ctypes.c_uint32),
        ("remote_port", ctypes.c_uint32),
        ("pid", ctypes.c_uint32),
    ]


class _Tcp6Row(ctypes.Structure):
    _fields_ = [
        ("local_address", ctypes.c_ubyte * 16),
        ("local_scope", ctypes.c_uint32),
        ("local_port", ctypes.c_uint32),
        ("remote_address", ctypes.c_ubyte * 16),
        ("remote_scope", ctypes.c_uint32),
        ("remote_port", ctypes.c_uint32),
        ("state", ctypes.c_uint32),
        ("pid", ctypes.c_uint32),
    ]


def _function(dll, name, return_type, *arg_types):
    call = getattr(dll, name)
    call.restype = return_type
    call.argtypes = arg_types
    return call


class _Windows:
    def __init__(self):
        helper = ctypes.WinDLL("iphlpapi.dll", use_last_error=True, winmode=LOAD_LIBRARY_SEARCH_SYSTEM32)
        kernel = ctypes.WinDLL("kernel32.dll", use_last_error=True, winmode=LOAD_LIBRARY_SEARCH_SYSTEM32)
        dword, handle, boolean = wintypes.DWORD, wintypes.HANDLE, wintypes.BOOL
        pdword = ctypes.POINTER(dword)
        self._get_table = _function(helper, "GetExtendedTcpTable", dword, ctypes.c_void_p,
                                    pdword, boolean, dword, ctypes.c_int, dword)
        self._system_directory = _function(kernel, "GetSystemDirectoryW", ctypes.c_uint,
                                           wintypes.LPWSTR, ctypes.c_uint)
        self._open = _function(kernel, "OpenProcess", handle, dword, boolean, dword)
        self._close = _function(kernel, "CloseHandle", boolean, handle)
        self._image = _function(kernel, "QueryFullProcessImageNameW", boolean, handle, dword,
                               wintypes.LPWSTR, pdword)
        time_ptr = ctypes.POINTER(wintypes.FILETIME)
        self._times = _function(kernel, "GetProcessTimes", boolean, handle,
                               time_ptr, time_ptr, time_ptr, time_ptr)
        self._exit_code = _function(kernel, "GetExitCodeProcess", boolean, handle, pdword)

    def _rows(self, family, row_type):
        size = wintypes.DWORD()
        args = (ctypes.byref(size), False, family, TCP_TABLE_OWNER_PID_LISTENER, 0)
        if self._get_table(None, *args) != ERROR_INSUFFICIENT_BUFFER:
            raise OSError("Unable to size the Windows listener table")
        for _ in range(3):
            capacity = size.value
            if not ctypes.sizeof(ctypes.c_uint32) <= capacity <= MAX_TCP_TABLE:
                raise OSError("Unexpected Windows listener table size")
            buffer = ctypes.create_string_buffer(capacity)
            status = self._get_table(buffer, *args)
            if status == ERROR_INSUFFICIENT_BUFFER:
                continue
            if status != 0:
                raise OSError("Unable to query Windows listeners")
            count = ctypes.c_uint32.from_buffer_copy(buffer).value
            offset = ctypes.sizeof(ctypes.c_uint32)
            stride = ctypes.sizeof(row_type)
            if count > (capacity - offset) // stride:
                raise OSError("Unexpected Windows listener table length")
            return [row_type.from_buffer_copy(buffer, offset + stride * index) for index in range(count)]
        raise OSError("Windows listener table changed during verification")

    def listeners(self):
        # Win32 exposes the port and IPv4 address in network byte order.
        port = int.from_bytes(RADXA_PORT.to_bytes(2, "big"), sys.byteorder)
        ipv4_loopback = int.from_bytes(b"\x7f\x00\x00\x01", sys.byteorder)
        ipv4 = [(row.local_address == ipv4_loopback, row.pid)
                for row in self._rows(AF_INET, _Tcp4Row) if row.local_port & 0xFFFF == port]
        ipv6 = [(False, row.pid)
                for row in self._rows(AF_INET6, _Tcp6Row) if row.local_port & 0xFFFF == port]
        return ipv4 + ipv6

    def expected_image(self):
        path = ctypes.create_unicode_buffer(32768)
        size = self._system_directory(path, len(path))
        if not 0 < size < len(path):
            raise OSError("Unable to query the Windows system directory")
        return ntpath.join(path.value, "OpenSSH", "ssh.exe")

    def process(self, pid):
        handle = self._open(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            raise OSError("Unable to open the listener owner")
        try:
            path = ctypes.create_unicode_buffer(32768)
            size = wintypes.DWORD(len(path))
            created, exited, kernel, user = (wintypes.FILETIME() for _ in range(4))
            exit_code = wintypes.DWORD()
            if not (self._image(handle, 0, path, ctypes.byref(size))
                    and self._times(handle, ctypes.byref(created), ctypes.byref(exited),
                                    ctypes.byref(kernel), ctypes.byref(user))
                    and self._exit_code(handle, ctypes.byref(exit_code))
                    and exit_code.value == STILL_ACTIVE):
                raise OSError("Unable to verify that the listener owner is active")
            return path.value, (created.dwHighDateTime << 32) | created.dwLowDateTime
        finally:
            self._close(handle)


@lru_cache(maxsize=1)
def _windows():
    return _Windows()


def _classify(windows):
    listeners = windows.listeners()
    if not listeners:
        return ListenerProbe("missing")
    if len(listeners) != 1 or not listeners[0][0]:
        return ListenerProbe("foreign")
    _, pid = listeners[0]
    snapshot = windows.process(pid)
    image, created = snapshot
    if ntpath.normcase(image) != ntpath.normcase(windows.expected_image()):
        return ListenerProbe("foreign")
    if not created or windows.listeners() != listeners or windows.process(pid) != snapshot:
        return ListenerProbe("unknown")
    return ListenerProbe("verified", ListenerIdentity(pid, created))


def _probe_windows():
    try:
        return _classify(_windows())
    except (OSError, AttributeError):
        return ListenerProbe("unknown")


async def probe_radxa_listener() -> ListenerProbe:
    """Observe the listener, without opening a socket or invoking SSH."""
    if sys.platform != "win32":
        return ListenerProbe("unsupported")
    try:
        return await asyncio.wait_for(asyncio.to_thread(_probe_windows), timeout=PROBE_TIMEOUT)
    except TimeoutError:
        return ListenerProbe("unknown")
