"""Move the pointer and send guarded input to this test's own overlay."""

import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

from windows_capture_target import api
from windows_native import check, owned_window


def panel_paint(user, panel, scale):
    """Inspect visible pixels belonging to the fixture panel, including its non-client edge."""
    window, number, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    point, rect = wintypes.POINT, wintypes.RECT
    get_outer = api(user, "GetWindowRect", [window, ctypes.POINTER(rect)], boolean)
    get_client = api(user, "GetClientRect", [window, ctypes.POINTER(rect)], boolean)
    get_region = api(user, "GetWindowRgn", [window, wintypes.HRGN], ctypes.c_int)
    origin = api(user, "ClientToScreen", [window, ctypes.POINTER(point)], boolean)
    ancestor = api(user, "GetAncestor", [window, number], window)
    at_point = api(user, "WindowFromPoint", [point], window)
    get_dc = api(user, "GetDC", [window], wintypes.HDC)
    release_dc = api(user, "ReleaseDC", [window, wintypes.HDC], ctypes.c_int)
    gdi = ctypes.WinDLL("gdi32", use_last_error=True)
    get_pixel = api(gdi, "GetPixel", [wintypes.HDC, ctypes.c_int, ctypes.c_int], number)
    create_region = api(gdi, "CreateRectRgn", [ctypes.c_int] * 4, wintypes.HRGN)
    region_box = api(gdi, "GetRgnBox", [wintypes.HRGN, ctypes.POINTER(rect)], ctypes.c_int)
    delete_object = api(gdi, "DeleteObject", [wintypes.HGDIOBJ], boolean)
    outer, client, base = rect(), rect(), point()
    check(get_outer(panel, ctypes.byref(outer)) and get_client(panel, ctypes.byref(client))
          and origin(panel, ctypes.byref(base)), "The owned panel geometry is unavailable.")
    width, height = client.right, client.bottom
    check(scale > 0 and width > 0 and height > 0, "Invalid action strip geometry.")
    clip = rect()
    region = create_region(0, 0, 0, 0)
    check(region, "Could not allocate the action strip region probe.")
    try:
        check(get_region(panel, region) and region_box(region, ctypes.byref(clip)),
              "The native action strip region is unavailable.")
    finally:
        delete_object(region)
    # Keep the samples within the border and padding, away from white icons and
    # the light «Read» button, even when an answer is available.
    padding = round(3 * scale)
    top = [(base.x + width * part // 4, y)
           for y in range(outer.top, min(outer.bottom, base.y + padding + 1))
           for part in (1, 2, 3)]
    left = [(x, base.y + height * part // 8)
            for x in range(outer.left, min(outer.right, base.x + padding + 1))
            for part in (3, 4, 5)]
    dc = get_dc(None)
    check(dc, "The fixture display pixel sampler is unavailable.")
    try:
        def summarize(points):
            samples = light = 0
            for x, y in points:
                position = point(x, y)
                if ancestor(at_point(position), 2) != panel:
                    continue
                color = get_pixel(dc, x, y)
                if color == 0xFFFFFFFF or ancestor(at_point(position), 2) != panel:
                    continue
                samples += 1
                light += all(((color >> offset) & 255) >= 170 for offset in (0, 8, 16))
            return {"samples": samples, "light": light}

        return {
            "window": [outer.right - outer.left, outer.bottom - outer.top],
            "client": [width, height],
            "frame": [base.x - outer.left, base.y - outer.top, outer.right - base.x - width,
                      outer.bottom - base.y - height],
            "region": [clip.left, clip.top, clip.right, clip.bottom],
            "scale": scale,
            "top": summarize(top),
            "left": summarize(left),
        }
    finally:
        release_dc(None, dc)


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
    paint = None
    retries = 4 if os.environ.get("COMPANION_TEST_EDGE_POINTER") == "1" else 1

    try:
        for action, *arguments in steps:
            if action == "sleep":
                time.sleep(arguments[0] / 1000)
                continue
            if action == "panel_paint":
                main_window = owned_window(user, "Companion Lab", pid)
                check(visible(main_window), "The owned panel is unavailable.")
                paint = panel_paint(user, main_window, dpi(main_window) / 96)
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
    report = {"scale": scale, "releases": releases}
    if paint is not None:
        report["panelPaint"] = paint
    print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main(int(sys.argv[1]), json.loads(sys.argv[2]))
