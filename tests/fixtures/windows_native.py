"""Verify native overlay input or close a known Companion Lab window."""

import ctypes
import json
import os
import queue
import sys
import threading
import time
import tkinter as tk
from ctypes import wintypes


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def owned_window(user32, title, process_id):
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [callback, wintypes.LPARAM]
    matches = []

    @callback
    def visit(window, _):
        owner = wintypes.DWORD()
        if user32.GetWindowThreadProcessId(window, ctypes.byref(owner)) and owner.value == process_id:
            name = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(window, name, len(name))
            if name.value == title:
                matches.append(window)
        return True

    user32.EnumWindows(visit, 0)
    check(len(matches) == 1, "Could not identify the Companion Lab window safely.")
    return matches[0]


def close(process_id):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    window = owned_window(user32, "Companion Lab", process_id)
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    check(user32.PostMessageW(window, 0x0010, 0, 0), "Could not deliver WM_CLOSE to Companion Lab.")


def activate_fixture(title, process_ids):
    check(title.startswith("Companion fixture ") and process_ids, "A named owned game fixture is required.")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    handle = wintypes.HWND
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, handle, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [callback, wintypes.LPARAM]
    user32.GetWindowThreadProcessId.argtypes = [handle, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextW.argtypes = [handle, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.argtypes = [handle, wintypes.LPWSTR, ctypes.c_int]
    user32.GetForegroundWindow.restype = handle
    user32.SetForegroundWindow.argtypes = [handle]
    user32.PostMessageW.argtypes = [handle, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.GetAncestor.argtypes = [handle, wintypes.UINT]
    user32.GetAncestor.restype = handle
    user32.GetWindowRect.argtypes = [handle, ctypes.POINTER(wintypes.RECT)]
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = handle
    user32.SetWindowPos.argtypes = [handle, handle, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user32.SetProcessDpiAwarenessContext.argtypes = [handle]
    user32.SetProcessDpiAwarenessContext(handle(-4))
    matches = []

    @callback
    def visit(window, _):
        owner = wintypes.DWORD()
        if user32.GetWindowThreadProcessId(window, ctypes.byref(owner)) and owner.value in process_ids:
            name = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(window, name, len(name))
            if name.value == title or name.value.startswith(title + " - "):
                matches.append((window, owner.value))
        return True

    user32.EnumWindows(visit, 0)
    check(len(matches) == 1, "Could not uniquely identify the owned Edge fixture.")
    window, owner = matches[0]

    def active():
        foreground = user32.GetForegroundWindow()
        if foreground == window:
            return True
        if not foreground or user32.GetAncestor(foreground, 3) != window:
            return False
        process = wintypes.DWORD()
        return (user32.GetWindowThreadProcessId(foreground, ctypes.byref(process))
                and process.value == owner)

    foreground = user32.GetForegroundWindow()
    if foreground and foreground != window and active() and os.environ.get("COMPANION_TEST_GAME_CYCLES_ONLY") != "1":
        name = ctypes.create_unicode_buffer(256)
        kind = ctypes.create_unicode_buffer(128)
        user32.GetWindowTextW(foreground, name, len(name))
        user32.GetClassNameW(foreground, kind, len(kind))
        if not name.value and kind.value == "Chrome_WidgetWin_1":
            # The disposable browser can open a titleless first-run dialog over its test document.
            user32.PostMessageW(foreground, 0x0010, 0, 0)
            time.sleep(0.25)

    if not active():
        user32.SetForegroundWindow(window)
        time.sleep(0.15)
    if not active():
        # Raise only our fixture temporarily and use its static header as the focus target.
        check(user32.SetWindowPos(window, handle(-1), 0, 0, 0, 0, 0x0013), "Could not raise the owned fixture.")
        try:
            time.sleep(0.15)
            bounds = wintypes.RECT()
            check(user32.GetWindowRect(window, ctypes.byref(bounds)), "Could not read the owned fixture bounds.")
            point = wintypes.POINT((bounds.left + bounds.right) // 2, bounds.top + 127)
            check(user32.GetAncestor(user32.WindowFromPoint(point), 2) == window,
                  "Another window covers the owned fixture's input point.")
            original = wintypes.POINT()
            check(user32.GetCursorPos(ctypes.byref(original)), "Could not save pointer position.")
            try:
                check(user32.SetCursorPos(point.x, point.y), "Could not position the test pointer.")
                actual = wintypes.POINT()
                check(user32.GetCursorPos(ctypes.byref(actual)) and (actual.x, actual.y) == (point.x, point.y)
                      and user32.GetAncestor(user32.WindowFromPoint(actual), 2) == window,
                      "The guarded header target moved before the click.")
                user32.mouse_event(0x0002, 0, 0, 0, 0)
                user32.mouse_event(0x0004, 0, 0, 0, 0)
                end = time.monotonic() + 1
                while not active() and time.monotonic() < end:
                    time.sleep(0.025)
            finally:
                user32.SetCursorPos(original.x, original.y)
        finally:
            user32.SetWindowPos(window, handle(-2), 0, 0, 0, 0, 0x0013)
        time.sleep(0.15)
    foreground = user32.GetForegroundWindow()
    foreground_owner = wintypes.DWORD()
    details = ""
    if foreground:
        user32.GetWindowThreadProcessId(foreground, ctypes.byref(foreground_owner))
        if foreground_owner.value in process_ids and foreground != window:
            owner_kind = ctypes.create_unicode_buffer(128)
            owned_title = ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(foreground, owner_kind, len(owner_kind))
            user32.GetWindowTextW(foreground, owned_title, len(owned_title))
            details = (f", owned_class={owner_kind.value}, owned_title={owned_title.value}, "
                       f"owned_by_fixture={user32.GetAncestor(foreground, 3) == window}")
    check(active(), f"The owned Edge fixture did not gain native focus "
          f"(foreground_exists={bool(foreground)}, foreground_owned={foreground_owner.value in process_ids}{details}).")
    print(json.dumps({"hwnd": window, "pid": owner, "foreground": True}), flush=True)


def shape(process_id):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
    handle = wintypes.HANDLE
    hwnd = owned_window(user32, "Companion Lab · Компактный режим", process_id)
    user32.GetWindowRect.argtypes = [handle, ctypes.POINTER(wintypes.RECT)]
    user32.GetWindowRgn.argtypes = [handle, handle]
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = handle
    user32.GetAncestor.argtypes = [handle, wintypes.UINT]
    user32.GetAncestor.restype = handle
    gdi32.CreateRectRgn.argtypes = [ctypes.c_int] * 4
    gdi32.CreateRectRgn.restype = handle
    gdi32.PtInRegion.argtypes = [handle, ctypes.c_int, ctypes.c_int]
    gdi32.DeleteObject.argtypes = [handle]
    user32.SetProcessDpiAwarenessContext.argtypes = [handle]
    user32.SetProcessDpiAwarenessContext(handle(-4))
    bounds = wintypes.RECT()
    check(user32.GetWindowRect(hwnd, ctypes.byref(bounds)), "Could not read the owned overlay bounds.")
    region = gdi32.CreateRectRgn(0, 0, 0, 0)
    check(region, "Could not allocate a region probe.")
    try:
        check(user32.GetWindowRgn(hwnd, region) in (2, 3), "The visible overlay has no native input region.")
        width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
        inside = next((
            (x, y)
            for y in range(height // 2, height - 12, 8)
            for x in range(width // 3, 2 * width // 3, 8)
            if all(gdi32.PtInRegion(region, x + dx, y + dy) for dx, dy in ((8, 0), (-8, 0), (0, 8), (0, -8)))
        ), None)
        outside = next((
            (x, y) for x, y in ((4, 4), (width - 4, 4), (4, height - 4), (width - 4, height - 4))
            if not gdi32.PtInRegion(region, x, y)
        ), None)
        check(inside is not None and outside is not None, "A body pixel and a transparent corner are required.")

        def hits_overlay(point):
            x, y = point
            absolute = wintypes.POINT(bounds.left + x, bounds.top + y)
            return user32.GetAncestor(user32.WindowFromPoint(absolute), 2) == hwnd

        check(hits_overlay(inside), "The native body hit missed the overlay.")
        check(not hits_overlay(outside), "The native transparent corner still intercepted input.")
        print(json.dumps({"visible_hit": True, "transparent_passthrough": True}), flush=True)
    finally:
        gdi32.DeleteObject(region)


def exercise(overlay_process, *, baseline_only=False):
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
    panel = owned_window(user32, "Companion Lab", overlay_process)
    check(not user32.IsWindowVisible(overlay), "The overlay must start hidden.")
    root = tk.Tk()
    root.title("Companion Lab · тест фокуса")
    label = tk.Label(root, font=("Segoe UI", 14), padx=8, pady=8)
    label.pack(fill="both", expand=True)
    clicks, scrolls, losses = 0, 0, 0
    armed = False
    was_focused = False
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

    def observe_focus(_event=None):
        nonlocal losses, was_focused
        if armed:
            focused = user32.GetForegroundWindow() == window
            if was_focused and not focused:
                losses += 1
            was_focused = focused
        if _event:
            update_label()

    root.bind("<FocusIn>", update_label)
    root.bind("<FocusOut>", observe_focus)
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

    def window_points():
        bounds = wintypes.RECT()
        check(user32.GetWindowRect(overlay, ctypes.byref(bounds)), "Could not read the overlay bounds.")
        width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
        check(width > 96 and height > 124, "The overlay is too small for two guarded input points.")
        center = wintypes.POINT(bounds.left + width // 2, bounds.top + height // 2)
        corner = wintypes.POINT(bounds.left + 12, bounds.top + 12)
        return bounds, width, height, center, corner

    def position(covered):
        bounds, width, height, _, _ = window_points()
        band = overlay if covered else handle(-1)  # HWND_TOPMOST
        check(user32.SetWindowPos(window, band, bounds.left - 32, bounds.top - 50,
                                  width + 64, height + 76, 0x0050),
              "Could not place the isolated test window.")
        root.update()

    def below_overlay(surface=overlay):
        candidate = user32.GetWindow(surface, 2)  # GW_HWNDNEXT
        for _ in range(256):
            if not candidate:
                return False
            if candidate == window:
                return True
            candidate = user32.GetWindow(candidate, 2)
        return False

    def guard(point, covered):
        foreground = user32.GetForegroundWindow()
        hit = hit_window(point)
        ordered = below_overlay() if covered else bool(
            user32.GetWindowLongPtrW(window, -20) & 0x00000008)
        details = (f"target_has_focus={foreground == window}, panel_has_focus={foreground == panel}, "
                   f"overlay_has_focus={foreground == overlay}, desktop_has_foreground={bool(foreground)}, "
                   f"hit_target={hit == window}, hit_overlay={hit == overlay}, "
                   f"target_below_overlay={ordered if covered else 'baseline'}, focus_losses={losses}")
        check(bool(user32.IsWindowVisible(overlay)) == covered, "Unexpected overlay visibility.")
        check(not covered or user32.GetWindowLongPtrW(overlay, -20) & 0x00000008,
              "The visible overlay is not topmost.")
        phase = "Observation" if covered else "Baseline"
        check(foreground == window and hit == window and ordered and losses == 0,
              f"{phase} input precondition failed ({details}).")

    def cursor_at_target(point, covered):
        cursor = wintypes.POINT()
        check(user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (point.x, point.y),
              "The cursor did not stay at the guarded point.")
        guard(point, covered)

    def measure(covered, transparent_only=False):
        nonlocal clicks, scrolls, moved
        frame, _, _, center, corner = window_points()
        if transparent_only:
            center = wintypes.POINT(frame.right - 13, frame.top + 12)
        clicks = scrolls = 0
        guard(center, covered)
        guard(corner, covered)
        hits_per_point = 10
        expected = 2 * hits_per_point
        for point in (center, corner) * hits_per_point:
            moved = bool(user32.SetCursorPos(point.x, point.y)) or moved
            cursor_at_target(point, covered)
            user32.mouse_event(0x0002, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTDOWN
            user32.mouse_event(0x0004, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTUP
            root.update()
            cursor_at_target(point, covered)
        cursor_at_target(corner, covered)
        user32.mouse_event(0x0800, 0, 0, 120, 0)  # MOUSEEVENTF_WHEEL
        end = time.monotonic() + 1
        while (clicks < expected or scrolls == 0) and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        cursor_at_target(corner, covered)
        check(clicks == expected and scrolls == 1, "The test window did not receive each click and one wheel event.")
        phase = "desktop" if transparent_only else "observe" if covered else "baseline"
        print(json.dumps({"phase": phase, "target_hwnd": window,
                          "overlay_hwnd": overlay, "clicks": clicks, "scrolls": scrolls,
                          "focus_losses": losses}), flush=True)

    def measure_caption(side):
        nonlocal clicks, scrolls, moved
        check(side in {"left", "right", "top", "bottom"}, "Unexpected caption tail.")
        caption = owned_window(user32, "Companion Lab · Реплика", overlay_process)
        bounds = wintypes.RECT()
        check(user32.IsWindowVisible(caption) and user32.GetWindowRect(caption, ctypes.byref(bounds)),
              "The owned caption window is not shown.")
        width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
        inset = max(3, round(height * 0.045))
        center = wintypes.POINT(bounds.left + width // 2, bounds.top + height // 2)
        tail_x = {"left": bounds.left + inset, "right": bounds.right - inset}.get(side, center.x)
        tail_y = {"top": bounds.top + inset, "bottom": bounds.bottom - inset}.get(side, center.y)
        tail = wintypes.POINT(tail_x, tail_y)
        check(user32.SetWindowPos(window, caption, bounds.left - 24, bounds.top - 48,
                                  width + 48, height + 72, 0x0050), "Could not place the owned input target.")
        root.update()
        clicks = scrolls = 0
        for point in (center, tail) * 10:
            visible = bool(user32.IsWindowVisible(caption))
            ordered = below_overlay(caption)
            foreground = user32.GetForegroundWindow() == window
            hit = hit_window(point)
            check(visible and ordered and foreground and hit == window,
                  f"Caption input rejected at {'center' if point is center else 'tail'} "
                  f"(visible={visible}, above_target={ordered}, target_focused={foreground}, "
                  f"hit_target={hit == window}, hit_caption={hit == caption}, hit_avatar={hit == overlay}, "
                  f"focus_losses={losses}).")
            check(user32.SetCursorPos(point.x, point.y), "Could not position the synthetic pointer.")
            moved = True
            cursor = wintypes.POINT()
            check(user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (point.x, point.y)
                  and hit_window(cursor) == window, "The guarded target moved before the click.")
            user32.mouse_event(0x0002, 0, 0, 0, 0)
            user32.mouse_event(0x0004, 0, 0, 0, 0)
            root.update()
        check(hit_window(tail) == window, "The wheel target is no longer the test window.")
        user32.mouse_event(0x0800, 0, 0, 120, 0)
        end = time.monotonic() + 1
        while (clicks < 20 or scrolls == 0) and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        check(clicks == 20 and scrolls == 1 and losses == 0 and user32.GetForegroundWindow() == window,
              "The test window did not retain focus and receive every caption click and scroll.")
        print(json.dumps({"phase": "caption", "clicks": clicks, "scrolls": scrolls, "focus_losses": losses,
                          "tail": side, "caption_hwnd": caption}), flush=True)

    try:
        position(False)
        user32.SetForegroundWindow(window)
        root.focus_force()
        end = time.monotonic() + 1
        while user32.GetForegroundWindow() != window and time.monotonic() < end:
            root.update()
            time.sleep(0.01)
        _, _, _, center, _ = window_points()
        check(user32.GetCursorPos(ctypes.byref(old_point)), "Could not save cursor position.")
        if user32.GetForegroundWindow() != window:
            check(not user32.IsWindowVisible(overlay) and hit_window(center) == window,
                  "The isolated baseline target cannot be activated safely.")
            moved = bool(user32.SetCursorPos(center.x, center.y))
            cursor = wintypes.POINT()
            check(moved and user32.GetCursorPos(ctypes.byref(cursor)) and (cursor.x, cursor.y) == (center.x, center.y)
                  and hit_window(cursor) == window, "The cursor is not over the isolated baseline target.")
            user32.mouse_event(0x0002, 0, 0, 0, 0)
            user32.mouse_event(0x0004, 0, 0, 0, 0)
            end = time.monotonic() + 1
            while user32.GetForegroundWindow() != window and time.monotonic() < end:
                root.update()
                time.sleep(0.01)
            root.update()
        guard(center, False)
        was_focused = True
        armed = True
        measure(False)
        if baseline_only:
            return
        requests = queue.SimpleQueue()
        threading.Thread(target=lambda: requests.put(sys.stdin.readline().strip()), daemon=True).start()
        end = time.monotonic() + 20
        while requests.empty() and time.monotonic() < end:
            root.update()
            observe_focus()
            time.sleep(0.01)
        command = requests.get_nowait() if not requests.empty() else ""
        if command == "quit":
            return
        if command.startswith("caption "):
            measure_caption(command.removeprefix("caption "))
            return
        check(command in ("observe", "desktop"), "The runner did not signal an overlay mode.")
        position(True)
        measure(True, transparent_only=command == "desktop")
    finally:
        if moved:
            user32.SetCursorPos(old_point.x, old_point.y)
        root.destroy()


if __name__ == "__main__":
    if sys.platform == "win32" and len(sys.argv) >= 4 and sys.argv[1] == "activate-fixture":
        activate_fixture(sys.argv[2], {int(pid) for pid in sys.argv[3:]})
        raise SystemExit(0)
    if sys.platform != "win32" or len(sys.argv) != 3 or sys.argv[1] not in {"baseline", "focus", "close", "shape"}:
        raise SystemExit("On Windows: python windows_native.py {baseline|focus|close|shape} <Companion Lab PID>")
    if sys.argv[1] == "close":
        close(int(sys.argv[2]))
    elif sys.argv[1] == "shape":
        shape(int(sys.argv[2]))
    else:
        exercise(int(sys.argv[2]), baseline_only=sys.argv[1] == "baseline")
