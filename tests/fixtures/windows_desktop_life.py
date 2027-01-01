"""Move the pointer and send guarded input to this test's own overlay."""

import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

from windows_capture_target import api
from windows_native import check, owned_window


def main(pid, steps):
    user = ctypes.WinDLL("user32", use_last_error=True)
    window, number, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    point = wintypes.POINT
    api(user, "SetProcessDpiAwarenessContext", [window], boolean)(window(-4))
    hwnd = owned_window(user, "Companion Lab · Компактный режим", pid)
    visible = api(user, "IsWindowVisible", [window], boolean)
    origin = api(user, "ClientToScreen", [window, ctypes.POINTER(point)], boolean)
    dpi = api(user, "GetDpiForWindow", [window], number)
    ancestor = api(user, "GetAncestor", [window, number], window)
    at_point = api(user, "WindowFromPoint", [point], window)
    get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(point)], boolean)
    set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
    mouse = api(user, "mouse_event", [number, number, number, number, wintypes.WPARAM], None)
    reference = point()
    initial = point()
    check(visible(hwnd) and origin(hwnd, ctypes.byref(reference)) and get_cursor(ctypes.byref(initial)),
          "The owned Desktop overlay is unavailable.")
    scale = dpi(hwnd) / 96
    check(scale > 0, "The overlay's DPI is unavailable.")
    held = False
    releases = []
    retries = 4 if os.environ.get("COMPANION_TEST_EDGE_POINTER") == "1" else 1

    try:
        for action, *arguments in steps:
            if action == "sleep":
                time.sleep(arguments[0] / 1000)
                continue
            if action == "panel_click":
                main_window = owned_window(user, "Companion Lab", pid)
                base = point()
                check(visible(main_window) and origin(main_window, ctypes.byref(base)), "The owned panel is unavailable.")
                x, y = arguments
                panel_scale = dpi(main_window) / 96
                target = point(round(base.x + x * panel_scale), round(base.y + y * panel_scale))
                actual = point()
                for attempt in range(12):
                    target_window = ancestor(at_point(target), 2)
                    if (target_window == main_window and set_cursor(target.x, target.y)
                            and get_cursor(ctypes.byref(actual)) and (actual.x, actual.y) == (target.x, target.y)
                            and ancestor(at_point(actual), 2) == main_window):
                        mouse(0x0002, 0, 0, 0, 0)
                        mouse(0x0004, 0, 0, 0, 0)
                        break
                    time.sleep(0.015)
                else:
                    check(False, f"The click must belong to the owned panel at ({target.x}, {target.y}). "
                                 f"Visible {bool(visible(main_window))}, hit owned panel {target_window == main_window}, "
                                 f"cursor ({actual.x}, {actual.y}).")
                continue
            check(visible(hwnd), "The owned overlay hid during the gesture.")
            if action == "move":
                x, y = arguments
                position = point(round(reference.x + x * scale), round(reference.y + y * scale))
                actual = point()
                for attempt in range(retries):
                    check(set_cursor(position.x, position.y), "The test pointer could not move.")
                    if get_cursor(ctypes.byref(actual)) and (actual.x, actual.y) == (position.x, position.y):
                        break
                    if attempt + 1 < retries:
                        time.sleep(0.025)
                else:
                    check(False, f"The test pointer was clipped at requested fixture offset ({x}, {y}).")
            elif action in {"down", "right"}:
                position = point()
                check(not held and get_cursor(ctypes.byref(position)), "The test pointer is unavailable.")
                deadline = time.monotonic() + 0.30
                while ancestor(at_point(position), 2) != hwnd and time.monotonic() < deadline:
                    time.sleep(0.01)
                check(get_cursor(ctypes.byref(position)) and ancestor(at_point(position), 2) == hwnd,
                      "The input point must belong exclusively to the fixture overlay.")
                if action == "down":
                    mouse(0x0002, 0, 0, 0, 0)
                    held = True
                else:
                    mouse(0x0008, 0, 0, 0, 0)
                    mouse(0x0010, 0, 0, 0, 0)
            elif action == "up":
                check(held, "A pointer release requires a guarded press.")
                mouse(0x0004, 0, 0, 0, 0)
                releases.append(time.time_ns() / 1_000_000)
                held = False
                time.sleep(0.10)
            else:
                raise ValueError(f"Unknown pointer action {action}")
    finally:
        if held:
            mouse(0x0004, 0, 0, 0, 0)
        set_cursor(initial.x, initial.y)
    print(json.dumps({"scale": scale, "releases": releases}), flush=True)


if __name__ == "__main__":
    main(int(sys.argv[1]), json.loads(sys.argv[2]))
