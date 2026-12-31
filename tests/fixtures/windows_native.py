"""Verify native overlay input or close a known Companion Lab window."""

import ctypes
import json
import os
import sys
import time
import tkinter as tk
from ctypes import wintypes


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def owned_window(user32, title, process_id):
    user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user32.FindWindowW.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    window = user32.FindWindowW(None, title)
    owner = wintypes.DWORD()
    check(window and user32.GetWindowThreadProcessId(window, ctypes.byref(owner))
          and owner.value == process_id, "Could not identify the Companion Lab window safely.")
    return window


def close(process_id):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    window = owned_window(user32, "Companion Lab", process_id)
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    check(user32.PostMessageW(window, 0x0010, 0, 0), "Could not deliver WM_CLOSE to Companion Lab.")


def exercise(overlay_process):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    handle = wintypes.HWND
    user32.GetWindowRect.argtypes = [handle, ctypes.POINTER(wintypes.RECT)]
    user32.GetAncestor.argtypes = [handle, wintypes.UINT]
    user32.GetAncestor.restype = handle
    user32.GetForegroundWindow.restype = handle
    user32.SetForegroundWindow.argtypes = [handle]
    user32.GetWindowLongPtrW.argtypes = [handle, ctypes.c_int]
    user32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = handle
    user32.SetWindowPos.argtypes = [handle, handle, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, wintypes.UINT]
    user32.SetProcessDpiAwarenessContext.argtypes = [handle]
    user32.mouse_event.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                                   wintypes.DWORD, wintypes.WPARAM]
    user32.SetProcessDpiAwarenessContext(handle(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2

    overlay = owned_window(user32, "Companion Lab · Компактный режим", overlay_process)
    topmost = bool(user32.GetWindowLongPtrW(overlay, -20) & 0x00000008)  # WS_EX_TOPMOST
    bounds = wintypes.RECT()
    check(topmost and user32.GetWindowRect(overlay, ctypes.byref(bounds)), "The overlay is not topmost.")
    x, y = (bounds.left + bounds.right) // 2, (bounds.top + bounds.bottom) // 2
    target_point = wintypes.POINT(x, y)

    root = tk.Tk()
    root.title("Companion Lab · тест фокуса")
    label = tk.Label(root, font=("Segoe UI", 14), padx=8, pady=8)
    label.pack(fill="both", expand=True)
    clicks, scrolls = 0, 0
    old_point = wintypes.POINT()
    moved = False

    def update_label(_event=None):
        label.config(text=f"Клики: {clicks} · Прокрутка: {scrolls}\nФокус: {'да' if root.focus_displayof() else 'нет'}")

    def click(event):
        nonlocal clicks
        clicks += 1
        update_label(event)

    def scroll(event):
        nonlocal scrolls
        scrolls += 1
        update_label(event)

    root.bind("<FocusIn>", update_label)
    root.bind("<FocusOut>", update_label)
    root.bind("<Button-1>", click)
    root.bind("<MouseWheel>", scroll)
    update_label()
    root.update()
    window = user32.GetAncestor(root.winfo_id(), 2)  # GA_ROOT
    pid = wintypes.DWORD()
    check(user32.GetWindowThreadProcessId(window, ctypes.byref(pid)) and pid.value == os.getpid(),
          "Could not identify the test window safely.")
    width = min(280, bounds.right - bounds.left)
    height = min(160, bounds.bottom - bounds.top)

    def focused_under_overlay():
        hit = user32.GetAncestor(user32.WindowFromPoint(target_point), 2)
        return hit == window and user32.GetForegroundWindow() == window

    def cursor_at_target():
        cursor = wintypes.POINT()
        return (user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (x, y)
                and focused_under_overlay())

    try:
        check(user32.SetWindowPos(window, None, x - width // 2, y - height // 2, width, height, 0x0040),
              "Could not place the test window.")
        user32.SetForegroundWindow(window)
        root.focus_force()
        root.update()
        end = time.monotonic() + 1
        while not focused_under_overlay() and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        hit = user32.GetAncestor(user32.WindowFromPoint(target_point), 2)
        foreground = user32.GetForegroundWindow()
        target_bounds = wintypes.RECT()
        user32.GetWindowRect(window, ctypes.byref(target_bounds))
        covered = target_bounds.left <= x < target_bounds.right and target_bounds.top <= y < target_bounds.bottom
        check(focused_under_overlay(), f"Isolated target check failed (hit_test_window={hit == window}, "
              f"hit_overlay={hit == overlay}, target_has_focus={foreground == window}, "
              f"desktop_has_foreground={bool(foreground)}, point_in_test_window={covered}).")
        check(user32.GetCursorPos(ctypes.byref(old_point)), "Could not save cursor position.")
        moved = bool(user32.SetCursorPos(x, y))
        check(moved and cursor_at_target(), "The isolated window stopped receiving the pointer.")
        user32.mouse_event(0x0002, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTDOWN
        user32.mouse_event(0x0004, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTUP
        root.update()
        check(cursor_at_target(), "Focus or cursor location changed after the click.")
        user32.mouse_event(0x0800, 0, 0, 120, 0)  # MOUSEEVENTF_WHEEL
        end = time.monotonic() + 1
        while (clicks == 0 or scrolls == 0) and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        check(clicks == scrolls == 1 and focused_under_overlay(), "Native click or scroll did not reach the focused test window.")
        print(json.dumps({"clicks": clicks, "scrolls": scrolls, "focus_retained": True, "overlay_topmost": topmost}))
    finally:
        if moved:
            user32.SetCursorPos(old_point.x, old_point.y)
        root.destroy()


if __name__ == "__main__":
    if sys.platform != "win32" or len(sys.argv) != 3 or sys.argv[1] not in {"focus", "close"}:
        raise SystemExit("On Windows: python windows_native.py {focus|close} <Companion Lab PID>")
    operation = exercise if sys.argv[1] == "focus" else close
    operation(int(sys.argv[2]))
