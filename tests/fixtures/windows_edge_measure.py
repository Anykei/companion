"""Read or move only the authenticated fixture used by the desktop edge smoke test."""

import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

from windows_capture_target import api, bounds
from windows_native import check, owned_window


def signed_pointer(value):
    return ctypes.c_ssize_t(value).value


def hit_controls(user, target, area, scale):
    at_point = api(user, "WindowFromPoint", [wintypes.POINT], wintypes.HWND)
    send = api(user, "SendMessageTimeoutW", [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
              wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)], wintypes.LPARAM)
    controls = {}
    names = {8: "minimize", 9: "maximize", 20: "close"}
    for physical_dy in (12, 16, 20, 24, 28):
        y = area.top + round(physical_dy * scale)
        for physical_dx in range(10, 161, 5):
            x = area.right - round(physical_dx * scale)
            if at_point(wintypes.POINT(x, y)) != target:
                continue
            coords = (x & 0xFFFF) | ((y & 0xFFFF) << 16)
            result = ctypes.c_size_t()
            if send(target, 0x0084, 0, coords, 0x0002, 200, ctypes.byref(result)):
                name = names.get(signed_pointer(result.value))
                if name:
                    controls.setdefault(name, []).append(wintypes.POINT(x, y))
    centers = {}
    for name, points in controls.items():
        center_x = sum(point.x for point in points) / len(points)
        center_y = sum(point.y for point in points) / len(points)
        centers[name] = min(points, key=lambda point: (point.x - center_x) ** 2 + (point.y - center_y) ** 2)
    return centers


def click_owned(user, point, target, completed=None):
    hwnd, flag, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    at_point = api(user, "WindowFromPoint", [wintypes.POINT], hwnd)
    get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(wintypes.POINT)], boolean)
    set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
    mouse = api(user, "mouse_event", [flag, flag, flag, flag, wintypes.WPARAM], None)
    prior = wintypes.POINT()
    check(at_point(point) == target and get_cursor(ctypes.byref(prior)), "The test input point is covered.")
    try:
        actual = wintypes.POINT()
        check(set_cursor(point.x, point.y) and get_cursor(ctypes.byref(actual))
              and (actual.x, actual.y) == (point.x, point.y) and at_point(actual) == target,
              "Could not reach the guarded test input point.")
        mouse(0x0002, 0, 0, 0, 0)
        try:
            time.sleep(0.06)
        finally:
            mouse(0x0004, 0, 0, 0, 0)
        if completed:
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline and not completed():
                time.sleep(0.035)
        else:
            time.sleep(0.10)
    finally:
        set_cursor(prior.x, prior.y)


def type_marker(user, target, thread, edit, overlay, marker):
    hwnd, flag, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL

    class GUIThreadInfo(ctypes.Structure):
        _fields_ = [("cbSize", flag), ("flags", flag), ("active", hwnd), ("focus", hwnd), ("capture", hwnd),
                    ("menu", hwnd), ("move", hwnd), ("caret", hwnd), ("caretRect", wintypes.RECT)]

    class KeyboardInput(ctypes.Structure):
        _fields_ = [("vk", wintypes.WORD), ("scan", wintypes.WORD), ("flags", flag), ("time", flag),
                    ("extra", ctypes.c_size_t)]

    class MouseInput(ctypes.Structure):
        _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG), ("data", flag), ("flags", flag), ("time", flag),
                    ("extra", ctypes.c_size_t)]

    class InputData(ctypes.Union):
        _fields_ = [("key", KeyboardInput), ("mouse", MouseInput)]

    class Input(ctypes.Structure):
        _fields_ = [("kind", flag), ("data", InputData)]

    at_point = api(user, "WindowFromPoint", [wintypes.POINT], hwnd)
    get_rect = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(wintypes.RECT)], boolean)
    foreground = api(user, "GetForegroundWindow", [], hwnd)
    get_gui = api(user, "GetGUIThreadInfo", [flag, ctypes.POINTER(GUIThreadInfo)], boolean)
    send_input = api(user, "SendInput", [wintypes.UINT, ctypes.POINTER(Input), ctypes.c_int], wintypes.UINT)
    send = api(user, "SendMessageTimeoutW", [hwnd, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
              wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)], wintypes.LPARAM)
    edit_rect, overlay_rect = wintypes.RECT(), wintypes.RECT()
    check(get_rect(edit, ctypes.byref(edit_rect)) and get_rect(overlay, ctypes.byref(overlay_rect)), "Could not read editor bounds.")
    overlap = wintypes.RECT(max(edit_rect.left, overlay_rect.left), max(edit_rect.top, overlay_rect.top),
                            min(edit_rect.right, overlay_rect.right), min(edit_rect.bottom, overlay_rect.bottom))

    def candidate(area):
        if area.right - area.left < 10 or area.bottom - area.top < 10:
            return None
        points = (wintypes.POINT(area.left + round((area.right - area.left) * x),
                                area.top + round((area.bottom - area.top) * y))
                  for y in (0.25, 0.50, 0.75) for x in (0.15, 0.85, 0.30, 0.65, 0.50))
        return next((point for point in points if at_point(point) == edit), None)

    click = candidate(overlap)
    below_overlay = click is not None
    if click is None:
        click = candidate(edit_rect)
    check(click is not None, "No editable point was reachable through the desktop.")
    click_owned(user, click, edit)
    gui = GUIThreadInfo(ctypes.sizeof(GUIThreadInfo))
    check(get_gui(thread, ctypes.byref(gui)) and foreground() == target and gui.focus == edit,
          "The synthetic key would leave the owned editor.")
    entries = (Input * 2)(*[Input(1, InputData(key=KeyboardInput(0, ord(marker), flags, 0, 0))) for flags in (4, 6)])
    check(send_input(2, entries, ctypes.sizeof(Input)) == 2, "Could not type into the owned editor.")

    text = ctypes.create_unicode_buffer(12)
    result = ctypes.c_size_t()
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        check(send(edit, 0x000D, len(text), ctypes.addressof(text), 0x0002, 200, ctypes.byref(result)),
              "Could not verify the synthetic document text.")
        value = text.value
        check(len(value) <= 2 and all(character in "ab" for character in value),
              "The isolated document contains unexpected input.")
        if marker in value:
            return {"throughOverlayBounds": below_overlay, "markersPresent": ''.join(sorted(value))}
        time.sleep(0.025)
    raise RuntimeError("The physical key did not reach the editor.")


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
    thread = get_pid(target, ctypes.byref(owner))
    check(thread and owner.value == pid and prop(target, "CompanionLab.EdgeFixture") == token,
          "The edge fixture window identity was lost.")
    overlay = owned_window(user, "Companion Lab · Компактный режим", app)
    foreground = api(user, "GetForegroundWindow", [], hwnd)
    get_dpi = api(user, "GetDpiForWindow", [hwnd], flag)
    get_origin = api(user, "ClientToScreen", [hwnd, ctypes.POINTER(point)], boolean)
    get_rect = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(rect)], boolean)
    dwm_rect = api(dwm, "DwmGetWindowAttribute", [hwnd, flag, ctypes.c_void_p, flag], ctypes.c_long)
    scale = get_dpi(overlay) / 96
    check(scale > 0 and get_dpi(target) == get_dpi(overlay), "The fixture and overlay must share DPI.")
    extras = {}
    if action == "move":
        raw = rect()
        check(get_rect(target, ctypes.byref(raw)), "The fixture bounds changed.")
        set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, flag], boolean)
        check(set_pos(target, None, raw.left + round(5 * scale), raw.top + round(4 * scale), 0, 0, 0x0015),
              "Could not move the authenticated fixture.")
        api(dwm, "DwmFlush", [], ctypes.c_long)()
    elif action == "focus" and foreground() != target:
        set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, flag], boolean)
        check(set_pos(target, None, 0, 0, 0, 0, 0x0013), "Could not raise the authenticated non-topmost editor.")
        api(dwm, "DwmFlush", [], ctypes.c_long)()
        raw = rect()
        check(dwm_rect(target, 9, ctypes.byref(raw), ctypes.sizeof(raw)) == 0, "The focus fixture is unavailable.")
        prior = point()
        at_point = api(user, "WindowFromPoint", [point], hwnd)
        root = api(user, "GetAncestor", [hwnd, flag], hwnd)
        get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(point)], boolean)
        set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
        mouse = api(user, "mouse_event", [flag, flag, flag, flag, wintypes.WPARAM], None)
        width, height = raw.right - raw.left, raw.bottom - raw.top
        points = (point(raw.left + round(width * x), raw.top + round(height * y))
                  for y in (0.8, 0.62, 0.4) for x in (0.5, 0.22, 0.78))
        pos = next((candidate for candidate in points if root(at_point(candidate), 2) == target), None)
        check(pos is not None and get_cursor(ctypes.byref(prior)), "The fixture focus points are covered.")
        try:
            actual = point()
            check(set_cursor(pos.x, pos.y) and get_cursor(ctypes.byref(actual))
                  and (actual.x, actual.y) == (pos.x, pos.y) and root(at_point(actual), 2) == target,
                  "Could not reach the fixture focus point.")
            mouse(0x0002, 0, 0, 0, 0)
            mouse(0x0004, 0, 0, 0, 0)
        finally:
            set_cursor(prior.x, prior.y)
    elif action in ("editor-before", "editor-after", "minimize"):
        title = rect()
        check(dwm_rect(target, 9, ctypes.byref(title), ctypes.sizeof(title)) == 0, "The editor frame is unavailable.")
        buttons = hit_controls(user, target, title, scale)
        check(set(buttons) == {"minimize", "maximize", "close"}, "The standard caption buttons are no longer reachable.")
        extras["captionButtons"] = sorted(buttons)
        if action == "minimize":
            iconic = api(user, "IsIconic", [hwnd], boolean)
            click_owned(user, buttons["minimize"], target, completed=lambda: iconic(target))
            method = "caption_click"
            if not iconic(target):
                check(get_pid(target, ctypes.byref(owner)) == thread and owner.value == pid
                      and prop(target, "CompanionLab.EdgeFixture") == token, "The editor identity changed before minimization.")
                api(user, "ShowWindow", [hwnd, ctypes.c_int], boolean)(target, 6)
                method = "show_window"
            check(iconic(target), "The authenticated editor did not enter the minimized state.")
            print(json.dumps({**extras, "minimized": True, "minimizeMethod": method}), flush=True)
            return
        edit = prop(target, "CompanionLab.EdgeEdit")
        ancestor = api(user, "GetAncestor", [hwnd, flag], hwnd)
        check(edit and ancestor(edit, 2) == target and get_pid(edit, ctypes.byref(owner)) == thread and owner.value == pid,
              "The test editor field identity was lost.")
        extras.update(type_marker(user, target, thread, edit, overlay, "a" if action == "editor-before" else "b"))
    elif action not in ("read", "focus"):
        raise ValueError(f"Unsupported action: {action}")
    area = rect()
    location = point()
    check(dwm_rect(target, 9, ctypes.byref(area), ctypes.sizeof(area)) == 0 and get_origin(overlay, ctypes.byref(location)),
          "The native edge coordinates could not be read.")
    focused = foreground()
    print(json.dumps({**extras, "edge": bounds(area), "overlay": [location.x, location.y], "scale": scale,
                      "focusOnOverlay": focused == overlay, "focusOnFixture": focused == target}), flush=True)


if __name__ == "__main__":
    main(int(sys.argv[1]), sys.argv[2])
