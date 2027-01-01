"""Read or move only the authenticated fixture used by the desktop edge smoke test."""

import ctypes
import json
import os
import sys
from ctypes import wintypes

from windows_capture_target import api, bounds
from windows_native import check, owned_window


def main(app, action):
    user = ctypes.WinDLL("user32", use_last_error=True)
    dwm = ctypes.WinDLL("dwmapi", use_last_error=True)
    hwnd, flag, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    rect, point = wintypes.RECT, wintypes.POINT
    api(user, "SetProcessDpiAwarenessContext", [hwnd], boolean)(hwnd(-4))
    pid, target, token = map(int, os.environ["COMPANION_EDGE_FIXTURE"].split(":"))
    owner = flag()
    get_pid = api(user, "GetWindowThreadProcessId", [hwnd, ctypes.POINTER(flag)], flag)
    prop = api(user, "GetPropW", [hwnd, wintypes.LPCWSTR], wintypes.HANDLE)
    check(get_pid(target, ctypes.byref(owner)) and owner.value == pid and prop(target, "CompanionLab.EdgeFixture") == token,
          "The edge fixture window identity was lost.")
    overlay = owned_window(user, "Companion Lab · Компактный режим", app)
    foreground = api(user, "GetForegroundWindow", [], hwnd)
    get_dpi = api(user, "GetDpiForWindow", [hwnd], flag)
    get_origin = api(user, "ClientToScreen", [hwnd, ctypes.POINTER(point)], boolean)
    get_rect = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(rect)], boolean)
    dwm_rect = api(dwm, "DwmGetWindowAttribute", [hwnd, flag, ctypes.c_void_p, flag], ctypes.c_long)
    scale = get_dpi(overlay) / 96
    check(scale > 0 and get_dpi(target) == get_dpi(overlay), "The fixture and overlay must share DPI.")
    if action == "move":
        raw = rect()
        check(get_rect(target, ctypes.byref(raw)), "The fixture bounds changed.")
        set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, flag], boolean)
        check(set_pos(target, None, raw.left + round(5 * scale), raw.top + round(4 * scale), 0, 0, 0x0015),
              "Could not move the authenticated fixture.")
        api(dwm, "DwmFlush", [], ctypes.c_long)()
    elif action == "focus":
        raw = rect()
        check(dwm_rect(target, 9, ctypes.byref(raw), ctypes.sizeof(raw)) == 0, "The focus fixture is unavailable.")
        pos = point((raw.left + raw.right) // 2, raw.bottom - round(34 * scale))
        prior = point()
        at_point = api(user, "WindowFromPoint", [point], hwnd)
        root = api(user, "GetAncestor", [hwnd, flag], hwnd)
        get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(point)], boolean)
        set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
        mouse = api(user, "mouse_event", [flag, flag, flag, flag, wintypes.WPARAM], None)
        check(root(at_point(pos), 2) == target and get_cursor(ctypes.byref(prior)), "The fixture focus point is covered.")
        try:
            check(set_cursor(pos.x, pos.y) and root(at_point(pos), 2) == target, "Could not reach the fixture focus point.")
            mouse(0x0002, 0, 0, 0, 0)
            mouse(0x0004, 0, 0, 0, 0)
        finally:
            set_cursor(prior.x, prior.y)
    elif action == "minimize":
        api(user, "ShowWindow", [hwnd, ctypes.c_int], boolean)(target, 6)
    elif action != "read":
        raise ValueError(f"Unsupported action: {action}")
    area = rect()
    location = point()
    check(dwm_rect(target, 9, ctypes.byref(area), ctypes.sizeof(area)) == 0 and get_origin(overlay, ctypes.byref(location)),
          "The native edge coordinates could not be read.")
    focused = foreground()
    print(json.dumps({"edge": bounds(area), "overlay": [location.x, location.y], "scale": scale,
                      "focusOnOverlay": focused == overlay, "focusOnFixture": focused == target}), flush=True)


if __name__ == "__main__":
    main(int(sys.argv[1]), sys.argv[2])
