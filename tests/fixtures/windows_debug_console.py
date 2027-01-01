"""Verify Ctrl+C in an isolated Windows console for the source launcher."""

import ctypes
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
from ctypes import wintypes

from windows_capture_target import api


def interrupt(kernel, pid):
    free = api(kernel, "FreeConsole", [], wintypes.BOOL)
    attach = api(kernel, "AttachConsole", [wintypes.DWORD], wintypes.BOOL)
    handler = api(kernel, "SetConsoleCtrlHandler", [ctypes.c_void_p, wintypes.BOOL], wintypes.BOOL)
    event = api(kernel, "GenerateConsoleCtrlEvent", [wintypes.DWORD] * 2, wintypes.BOOL)
    free()
    if not attach(pid):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not handler(None, True) or not event(0, 0):  # CTRL_C_EVENT in the owned console
            raise ctypes.WinError(ctypes.get_last_error())
        time.sleep(0.2)
    finally:
        free()
        attach(0xFFFFFFFF)  # ATTACH_PARENT_PROCESS, if the caller has a console


def online(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def main(root):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    open_process = api(kernel, "OpenProcess", [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE)
    wait = api(kernel, "WaitForSingleObject", [wintypes.HANDLE, wintypes.DWORD], wintypes.DWORD)
    close = api(kernel, "CloseHandle", [wintypes.HANDLE], wintypes.BOOL)
    launcher = root / "scripts" / "start_debug.mjs"
    startup = subprocess.STARTUPINFO(dwFlags=subprocess.STARTF_USESHOWWINDOW, wShowWindow=subprocess.SW_HIDE)
    with tempfile.TemporaryDirectory(prefix="companion-console-") as directory:
        work = Path(directory)
        log = work / "console.log"
        env = dict(os.environ, COMPANION_DATA_DIR=str(work / "data"),
                   WEBVIEW2_USER_DATA_FOLDER=str(work / "webview"), NO_COLOR="1")
        with log.open("wb") as output:
            process = subprocess.Popen(
                ["node.exe", str(launcher)], cwd=root, env=env, stdin=subprocess.DEVNULL,
                stdout=output, stderr=subprocess.STDOUT, startupinfo=startup,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
        try:
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline and process.poll() is None:
                report = log.read_text(encoding="utf-8", errors="replace")
                sidecar = re.search(r"Started server process \[(\d+)\]", report)
                vite = re.search(r"Local:\s+http://127\.0\.0\.1:(\d+)/", report)
                if sidecar and vite and "Application startup complete." in report:
                    break
                time.sleep(0.2)
            else:
                raise RuntimeError("The isolated debug application did not start.")
            port = int(vite[1])
            assert online(port), "The isolated Vite server did not start."
            service = open_process(0x00100000, False, int(sidecar[1]))  # SYNCHRONIZE
            if not service:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                interrupt(kernel, process.pid)
                assert process.wait(timeout=35) == 0, "The debug launcher did not exit normally."
                assert wait(service, 5000) == 0, "The Python service is still running."
            finally:
                close(service)
            assert not online(port), "The Vite server is still listening."
            report = log.read_text(encoding="utf-8", errors="replace")
            assert "Application shutdown complete." in report, "The Python service did not finish its shutdown."
            assert "Stopping Companion Lab..." in report and "did not stop in time" not in report
            assert "STATUS_CONTROL_C_EXIT" not in report and "0xc000013a" not in report
            print("PASS isolated Windows Ctrl+C, exit 0, Python shutdown completed and Vite stopped")
        except Exception:
            print(log.read_text(encoding="utf-8", errors="replace"), file=sys.stderr)
            raise
        finally:
            if process.poll() is None:
                try:
                    interrupt(kernel, process.pid)
                    process.wait(timeout=35)
                except (OSError, subprocess.TimeoutExpired):
                    subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"], check=False)
                    process.wait(timeout=5)


if __name__ == "__main__":
    if sys.platform != "win32":
        raise SystemExit("Run this smoke test on Windows.")
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
    main(root)
