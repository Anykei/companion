"""Launch a Windows test command beside a controlled native editor."""

import ctypes
import os
import secrets
import subprocess
import sys
import tkinter as tk
from ctypes import wintypes

from windows_capture_target import MonitorInfo, api
from windows_native import check


MARKED_ENV = "COMPANION_EDGE_FIXTURE"
MARKED_PROPERTY = "CompanionLab.EdgeFixture"
ORDINARY_ENV = "COMPANION_TEST_EDGE_TARGET"
ORDINARY_PROPERTY = "CompanionLab.TestEdgeTarget"
EDIT_PROPERTY = "CompanionLab.EdgeEdit"


def main(command, ordinary=False):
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
    root.title("Edge test - Unsaved document")
    root.geometry("590x240")
    surface = tk.Frame(root)
    surface.pack(expand=True, fill="both", padx=10, pady=10)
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
    identity_env, prop = (ORDINARY_ENV, ORDINARY_PROPERTY) if ordinary else (MARKED_ENV, MARKED_PROPERTY)
    token = secrets.randbelow(2 ** 31 - 1) + 1
    check(set_prop(window, prop, wintypes.HANDLE(token)), "Could not authenticate the test window.")
    create = api(user, "CreateWindowExW", [number, wintypes.LPCWSTR, wintypes.LPCWSTR, number,
                 ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, hwnd, wintypes.HMENU,
                 wintypes.HINSTANCE, ctypes.c_void_p], hwnd)
    move = api(user, "MoveWindow", [hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, boolean], boolean)
    # WS_CHILD | WS_VISIBLE | WS_VSCROLL | WS_TABSTOP | ES_MULTILINE | ES_AUTOVSCROLL | ES_WANTRETURN
    style = 0x50211044
    edit = create(0x0200, "EDIT", "", style, 0, 0, surface.winfo_width(), surface.winfo_height(),
                  surface.winfo_id(), None, None, None)
    check(edit and ancestor(edit, 2) == window and set_prop(window, EDIT_PROPERTY, edit),
          "Could not create the native edit control in the test document.")
    surface.bind("<Configure>", lambda event: move(edit, 0, 0, event.width, event.height, True))

    result = 1
    process = None
    try:
        root.update_idletasks()
        kind = "ordinary window" if ordinary else "approved fixture"
        print(f"Controlled edge editor PID {os.getpid()} ready as {kind} with a native EDIT field.", flush=True)
        if command:
            environment = os.environ.copy()
            environment.pop(MARKED_ENV, None)
            environment.pop(ORDINARY_ENV, None)
            environment[identity_env] = f"{os.getpid()}:{window}:{token}"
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
        remove_prop(window, EDIT_PROPERTY)
        remove_prop(window, prop)
        root.destroy()
        if process and process.poll() is None:
            process.terminate()
            process.wait(5)
    return result


if __name__ == "__main__":
    args = sys.argv[1:]
    ordinary = bool(args and args[0] == "--ordinary")
    if ordinary:
        args = args[1:]
    if len(args) < 2 or args[0] != "--":
        raise SystemExit("Usage: python windows_edge_target.py [--ordinary] -- command [arguments]")
    raise SystemExit(main(args[1:], ordinary))
