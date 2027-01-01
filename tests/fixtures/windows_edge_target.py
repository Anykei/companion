"""Launch a Windows test command with one explicitly approved edge target."""

import ctypes
import os
import secrets
import subprocess
import sys
import tkinter as tk
from ctypes import wintypes

from windows_capture_target import MonitorInfo, api
from windows_native import check


def main(command):
    user = ctypes.WinDLL("user32", use_last_error=True)
    hwnd, number, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    set_dpi = api(user, "SetProcessDpiAwarenessContext", [hwnd], boolean)
    set_dpi(hwnd(-4))
    ancestor = api(user, "GetAncestor", [hwnd, number], hwnd)
    monitor_for = api(user, "MonitorFromWindow", [hwnd, number], hwnd)
    monitor_info = api(user, "GetMonitorInfoW", [hwnd, ctypes.POINTER(MonitorInfo)], boolean)
    window_dpi = api(user, "GetDpiForWindow", [hwnd], number)
    set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, number], boolean)
    set_prop = api(user, "SetPropW", [hwnd, wintypes.LPCWSTR, wintypes.HANDLE], boolean)
    remove_prop = api(user, "RemovePropW", [hwnd, wintypes.LPCWSTR], wintypes.HANDLE)
    root = tk.Tk()
    root.title("Companion Lab test edge")
    root.configure(background="#263f46")
    root.geometry("590x240")
    label = tk.Label(root, text="Controlled test window", bg="#263f46", fg="#f3fcff", pady=12)
    label.pack(side="bottom")
    root.update()

    window = ancestor(root.winfo_id(), 2)
    monitor = monitor_for(window, 2)
    info = MonitorInfo(ctypes.sizeof(MonitorInfo))
    check(window and monitor and monitor_info(monitor, ctypes.byref(info)), "The fixture monitor is unavailable.")
    scale = window_dpi(window) / 96
    work = info.work
    check(scale > 0 and work.right - work.left >= round(690 * scale) and work.bottom - work.top >= round(560 * scale),
          "The current monitor is too small for a clear test edge.")
    width, height = round(590 * scale), round(240 * scale)
    left = work.right - width - round(70 * scale)
    top = work.bottom - height - round(105 * scale)
    check(set_pos(window, None, left, top, width, height, 0x0014), "Could not position the test window.")
    root.update()
    check_bounds = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(wintypes.RECT)], boolean)
    placed = wintypes.RECT()
    check(check_bounds(window, ctypes.byref(placed)) and placed.right - placed.left >= round(530 * scale)
          and placed.bottom - placed.top >= round(190 * scale), "The test window did not reserve the requested segment.")
    prop = "CompanionLab.EdgeFixture"
    token = secrets.randbelow(2 ** 31 - 1) + 1
    check(set_prop(window, prop, wintypes.HANDLE(token)), "Could not authenticate the test window.")

    result = 1
    process = None
    try:
        root.update_idletasks()
        print(f"Controlled edge PID {os.getpid()} ready. Reserved strip is centered along the top edge.", flush=True)
        if command:
            environment = {**os.environ, "COMPANION_EDGE_FIXTURE": f"{os.getpid()}:{window}:{token}"}
            process = subprocess.Popen(command, env=environment)

            def poll():
                nonlocal result
                status = process.poll()
                if status is None:
                    root.after(100, poll)
                else:
                    result = status
                    root.quit()

            root.protocol("WM_DELETE_WINDOW", root.iconify)
            root.after(100, poll)
        root.mainloop()
    finally:
        remove_prop(window, prop)
        root.destroy()
        if process and process.poll() is None:
            process.terminate()
            process.wait(5)
    return result


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] != "--":
        raise SystemExit("Usage: python windows_edge_target.py -- command [arguments]")
    raise SystemExit(main(sys.argv[2:]))
