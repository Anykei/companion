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


def exercise(overlay_process, *, baseline=False):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    handle = wintypes.HWND
    user32.GetWindowRect.argtypes = [handle, ctypes.POINTER(wintypes.RECT)]
    user32.GetAncestor.argtypes = [handle, wintypes.UINT]
    user32.GetAncestor.restype = handle
    user32.GetWindow.argtypes = [handle, wintypes.UINT]
    user32.GetWindow.restype = handle
    user32.GetForegroundWindow.restype = handle
    user32.IsWindowVisible.argtypes = [handle]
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
    check(user32.GetWindowRect(overlay, ctypes.byref(bounds)), "Could not read the overlay bounds.")
    check(bool(user32.IsWindowVisible(overlay)) != baseline, "The overlay is in an unexpected visibility state.")
    check(baseline or topmost, "The visible overlay is not topmost.")
    width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
    check(width > 96 and height > 124, "The overlay is too small for two guarded input points.")
    center = wintypes.POINT(bounds.left + width // 2, bounds.top + height // 2)
    corner = wintypes.POINT(bounds.left + 12, bounds.top + 12)

    root = tk.Tk()
    root.title("Companion Lab · тест фокуса")
    label = tk.Label(root, font=("Segoe UI", 14), padx=8, pady=8)
    label.pack(fill="both", expand=True)
    clicks, scrolls, losses = 0, 0, 0
    armed = False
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

    def focus_changed(event):
        nonlocal losses
        if armed and user32.GetForegroundWindow() != window:
            losses += 1
        update_label(event)

    root.bind("<FocusIn>", update_label)
    root.bind("<FocusOut>", focus_changed)
    root.bind("<Button-1>", click)
    root.bind("<MouseWheel>", scroll)
    update_label()
    root.update()
    window = user32.GetAncestor(root.winfo_id(), 2)  # GA_ROOT
    pid = wintypes.DWORD()
    check(user32.GetWindowThreadProcessId(window, ctypes.byref(pid)) and pid.value == os.getpid(),
          "Could not identify the test window safely.")
    def hit_window(point):
        return user32.GetAncestor(user32.WindowFromPoint(point), 2)

    def behind_overlay():
        if baseline:
            return True
        current = user32.GetWindow(overlay, 2)  # GW_HWNDNEXT
        for _ in range(256):
            if not current:
                return False
            if current == window:
                return True
            current = user32.GetWindow(current, 2)
        return False

    def focused_under_overlay(point):
        return behind_overlay() and hit_window(point) == window and user32.GetForegroundWindow() == window

    def cursor_at_target(point):
        cursor = wintypes.POINT()
        return (user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (point.x, point.y)
                and focused_under_overlay(point))

    try:
        user32.SetForegroundWindow(window)
        root.focus_force()
        root.update()
        band = handle(-1) if baseline else overlay
        check(user32.SetWindowPos(window, band, bounds.left - 32, bounds.top - 50, width + 64, height + 76, 0x0050),
              "Could not place the test window directly below the overlay.")
        end = time.monotonic() + 1
        while hit_window(center) != window and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        hit = hit_window(center)
        foreground = user32.GetForegroundWindow()
        target_bounds = wintypes.RECT()
        user32.GetWindowRect(window, ctypes.byref(target_bounds))
        covered = target_bounds.left <= center.x < target_bounds.right and target_bounds.top <= center.y < target_bounds.bottom
        check(hit == window and behind_overlay(), f"Isolated target check failed (hit_test_window={hit == window}, "
              f"hit_overlay={hit == overlay}, target_has_focus={foreground == window}, "
              f"desktop_has_foreground={bool(foreground)}, point_in_test_window={covered}).")
        check(hit_window(corner) == window, "The transparent corner does not reach the isolated test window safely.")
        check(user32.GetCursorPos(ctypes.byref(old_point)), "Could not save cursor position.")
        if not focused_under_overlay(center):
            moved = bool(user32.SetCursorPos(center.x, center.y))
            cursor = wintypes.POINT()
            check(moved and user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (center.x, center.y)
                  and hit_window(cursor) == window, "The isolated window cannot be activated safely.")
            user32.mouse_event(0x0002, 0, 0, 0, 0)
            user32.mouse_event(0x0004, 0, 0, 0, 0)
            end = time.monotonic() + 1
            while not focused_under_overlay(center) and time.monotonic() < end:
                root.update()
                if user32.GetForegroundWindow() == window and not behind_overlay():
                    check(user32.SetWindowPos(window, overlay, 0, 0, 0, 0, 0x0013),
                          "Could not return the activated test window below the overlay.")
                time.sleep(0.01)
            root.update()
            clicks = 0  # Activation is outside the measurement.
        check(focused_under_overlay(center), "The isolated test window did not receive focus.")
        armed = True
        for point in (center, corner):
            moved = bool(user32.SetCursorPos(point.x, point.y)) or moved
            check(cursor_at_target(point), "The isolated window stopped receiving the pointer.")
            user32.mouse_event(0x0002, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTDOWN
            user32.mouse_event(0x0004, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTUP
            root.update()
            check(cursor_at_target(point), "Focus or cursor location changed after the click.")
        user32.mouse_event(0x0800, 0, 0, 120, 0)  # MOUSEEVENTF_WHEEL
        end = time.monotonic() + 1
        while (clicks < 2 or scrolls == 0) and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        check(clicks == 2 and scrolls > 0 and losses == 0 and focused_under_overlay(corner),
              "Native click, scroll or focus did not match the test baseline.")
        print(json.dumps({"baseline": baseline, "clicks": clicks, "scrolls": scrolls,
                          "focus_losses": losses, "overlay_topmost": topmost}))
    finally:
        if moved:
            user32.SetCursorPos(old_point.x, old_point.y)
        root.destroy()


if __name__ == "__main__":
    if sys.platform != "win32" or len(sys.argv) != 3 or sys.argv[1] not in {"baseline", "focus", "close"}:
        raise SystemExit("On Windows: python windows_native.py {baseline|focus|close} <Companion Lab PID>")
    if sys.argv[1] == "close":
        close(int(sys.argv[2]))
    else:
        exercise(int(sys.argv[2]), baseline=sys.argv[1] == "baseline")
