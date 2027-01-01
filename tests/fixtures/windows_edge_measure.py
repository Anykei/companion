"""Read or move only the authenticated fixture used by the desktop edge smoke test."""

import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

from windows_capture_target import api, bounds
from windows_edge_target import EDIT_PROPERTY, MARKED_ENV, MARKED_PROPERTY, ORDINARY_ENV, ORDINARY_PROPERTY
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


def focus_editor(user, dwm, target, foreground, ordinary):
    hwnd, flag, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    point, rect = wintypes.POINT, wintypes.RECT
    set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, flag], boolean)
    window_at = api(user, "WindowFromPoint", [point], hwnd)
    root = api(user, "GetAncestor", [hwnd, flag], hwnd)
    get_bounds = api(dwm, "DwmGetWindowAttribute", [hwnd, flag, ctypes.c_void_p, flag], ctypes.c_long)
    flush = api(dwm, "DwmFlush", [], ctypes.c_long)

    def raise_editor(position):
        check(set_pos(target, position, 0, 0, 0, 0, 0x0013), "Could not reorder the authenticated editor.")
        flush()

    def click_point():
        bounds = rect()
        check(get_bounds(target, 9, ctypes.byref(bounds), ctypes.sizeof(bounds)) == 0,
              "The focus fixture is unavailable.")
        width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
        for y in (0.8, 0.62, 0.4):
            for x in (0.5, 0.22, 0.78):
                position = point(bounds.left + round(width * x), bounds.top + round(height * y))
                hit = window_at(position)
                if hit and root(hit, 2) == target:
                    return position, hit
        return None

    raise_editor(None)
    candidate = click_point()
    temporarily_topmost = ordinary and candidate is None
    if temporarily_topmost:
        raise_editor(hwnd(-1))
    try:
        if temporarily_topmost:
            candidate = click_point()
        check(candidate is not None, "The fixture focus points are covered.")
        click_owned(user, *candidate, completed=lambda: foreground() == target)
    finally:
        if temporarily_topmost:
            # Only the owned editor is restacked. The drop must see it as an ordinary window.
            raise_editor(hwnd(-2))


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
    ordinary = ORDINARY_ENV in os.environ
    identity_env, identity_property = (ORDINARY_ENV, ORDINARY_PROPERTY) if ordinary else (MARKED_ENV, MARKED_PROPERTY)
    if ordinary:
        check(MARKED_ENV not in os.environ, "The ordinary window test inherited the app fixture marker.")
    pid, target, token = map(int, os.environ[identity_env].split(":"))
    owner = flag()
    get_pid = api(user, "GetWindowThreadProcessId", [hwnd, ctypes.POINTER(flag)], flag)
    prop = api(user, "GetPropW", [hwnd, wintypes.LPCWSTR], wintypes.HANDLE)
    thread = get_pid(target, ctypes.byref(owner))
    check(thread and owner.value == pid and prop(target, identity_property) == token,
          "The edge fixture window identity was lost.")
    if ordinary:
        check(not prop(target, MARKED_PROPERTY), "The ordinary editor has the app fixture window property.")
    overlay = owned_window(user, "Companion Lab · Компактный режим", app)
    panel = owned_window(user, "Companion Lab", app)
    visible = api(user, "IsWindowVisible", [hwnd], boolean)
    foreground = api(user, "GetForegroundWindow", [], hwnd)
    get_dpi = api(user, "GetDpiForWindow", [hwnd], flag)
    get_origin = api(user, "ClientToScreen", [hwnd, ctypes.POINTER(point)], boolean)
    get_rect = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(rect)], boolean)
    dwm_rect = api(dwm, "DwmGetWindowAttribute", [hwnd, flag, ctypes.c_void_p, flag], ctypes.c_long)
    scale = get_dpi(overlay) / 96
    check(scale > 0 and get_dpi(target) == get_dpi(overlay), "The fixture and overlay must share DPI.")
    extras = {"targetMode": "ordinary" if ordinary else "marked", "panelVisible": bool(visible(panel))}
    if action == "move":
        raw = rect()
        check(get_rect(target, ctypes.byref(raw)), "The fixture bounds changed.")
        set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, flag], boolean)
        check(set_pos(target, None, raw.left + round(5 * scale), raw.top + round(4 * scale), 0, 0, 0x0015),
              "Could not move the authenticated fixture.")
        api(dwm, "DwmFlush", [], ctypes.c_long)()
    elif action == "focus" and foreground() != target:
        focus_editor(user, dwm, target, foreground, ordinary)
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
                      and prop(target, identity_property) == token, "The editor identity changed before minimization.")
                api(user, "ShowWindow", [hwnd, ctypes.c_int], boolean)(target, 6)
                method = "show_window"
            check(iconic(target), "The authenticated editor did not enter the minimized state.")
            print(json.dumps({**extras, "minimized": True, "minimizeMethod": method}), flush=True)
            return
        edit = prop(target, EDIT_PROPERTY)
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
