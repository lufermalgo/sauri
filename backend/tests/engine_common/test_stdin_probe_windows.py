"""Temporary probe (to be removed): which operations hang while another thread blocks reading a stdin pipe."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
import uuid

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows probe")

CHILD = """
    import ctypes, json, msvcrt, os, sys, threading, time
    from ctypes import wintypes
    def read():
        while sys.stdin.buffer.read(4096):
            pass
    threading.Thread(target=read, daemon=True).start()
    time.sleep(0.5)
    k = ctypes.windll.kernel32
    h = msvcrt.get_osfhandle(0)
    def fpos():
        new = ctypes.c_longlong()
        k.SetFilePointerEx(h, ctypes.c_longlong(0), ctypes.byref(new), 1)
    def info():
        buf = ctypes.create_string_buffer(64)
        k.GetFileInformationByHandle(h, buf)
    def size():
        v = ctypes.c_longlong()
        k.GetFileSizeEx(h, ctypes.byref(v))
    def mode():
        v = wintypes.DWORD()
        k.GetConsoleMode(h, ctypes.byref(v))
    def peek():
        v = wintypes.DWORD()
        k.PeekNamedPipe(h, None, 0, None, ctypes.byref(v), None)
    def state():
        v = wintypes.DWORD()
        k.GetNamedPipeHandleStateW(h, ctypes.byref(v), None, None, None, None, 0)
    def dup():
        out = wintypes.HANDLE()
        p = k.GetCurrentProcess()
        k.DuplicateHandle(p, h, p, ctypes.byref(out), 0, True, 2)
    def child_inherits():
        import subprocess
        subprocess.run(["cmd.exe", "/c", "exit 0"], timeout=30)
    probes = [
        ("GetFileType", lambda: k.GetFileType(h)),
        ("SetFilePointerEx", fpos), ("GetFileInformationByHandle", info), ("GetFileSizeEx", size),
        ("GetConsoleMode", mode), ("PeekNamedPipe", peek), ("GetNamedPipeHandleState", state),
        ("DuplicateHandle", dup), ("os.fstat", lambda: os.fstat(0)), ("isatty", lambda: os.isatty(0)),
        ("subprocess inheriting stdin", child_inherits),
        ("CDLL msvcrt", lambda: ctypes.CDLL("msvcrt")),
        ("import _decimal", lambda: __import__("_decimal")), ("import _sqlite3", lambda: __import__("_sqlite3")),
        ("import _lzma", lambda: __import__("_lzma")), ("import pyexpat", lambda: __import__("pyexpat")),
    ]
    results = {}
    for name, probe in probes:
        t = threading.Thread(target=probe, daemon=True)
        t.start(); t.join(8)
        results[name] = "HANG" if t.is_alive() else "ok"
    print(json.dumps(results), flush=True)
    os._exit(0)
"""


def run_child(stdin: object) -> dict[str, str]:
    child = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(CHILD)], stdin=stdin, stdout=subprocess.PIPE, text=True,
    )
    try:
        out, _ = child.communicate(timeout=240)
    except subprocess.TimeoutExpired:
        child.kill()
        out, _ = child.communicate()
    return json.loads(out.strip().splitlines()[-1]) if out.strip() else {"child": "no output"}


def libuv_like_pipe() -> tuple[int, int]:
    """A named pipe as libuv makes it for a child's stdio: overlapped server end, synchronous client end."""
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateNamedPipeW.restype = wintypes.HANDLE
    k.CreateFileW.restype = wintypes.HANDLE
    name = rf"\\.\pipe\sauri-probe-{uuid.uuid4().hex}"
    server = k.CreateNamedPipeW(name, 0x00000003 | 0x40000000 | 0x00080000, 0, 1, 65536, 65536, 0, None)

    class SA(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD), ("lpSecurityDescriptor", wintypes.LPVOID), ("bInheritHandle", wintypes.BOOL),
        ]

    sa = SA(ctypes.sizeof(SA), None, True)
    client = k.CreateFileW(name, 0x80000000 | 0x40000000, 0, ctypes.byref(sa), 3, 0, None)
    import msvcrt

    return server, msvcrt.open_osfhandle(client, os.O_RDONLY)


def test_probe_which_operations_hang() -> None:
    anonymous = subprocess.PIPE
    results = {"anonymous pipe": None, "libuv-like pipe": None}
    child_results = run_child(anonymous)
    results["anonymous pipe"] = child_results
    server, fd = libuv_like_pipe()
    try:
        results["libuv-like pipe"] = run_child(fd)
    finally:
        os.close(fd)
    pytest.fail(json.dumps(results, indent=1))
