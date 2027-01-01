"""Open a uniquely named temporary document or folder for the edge acceptance test."""

import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid
from ctypes import wintypes

from windows_capture_target import MonitorInfo, api
from windows_native import check, owned_window


def visible_windows(user, name=None):
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    title = api(user, "GetWindowTextW", [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int], ctypes.c_int)
    visible = api(user, "IsWindowVisible", [wintypes.HWND], wintypes.BOOL)
    windows = []

    @callback
    def collect(window, _):
        label = ctypes.create_unicode_buffer(512)
        if name is None or visible(window) and title(window, label, len(label)) and name in label.value:
            windows.append(window)
        return True

    api(user, "EnumWindows", [callback, wintypes.LPARAM], wintypes.BOOL)(collect, 0)
    return set(windows)


def target_window(user, name, existing):
    windows = visible_windows(user, name) - existing
    return windows.pop() if len(windows) == 1 else None


def main(kind, marker_class=None):
    user = ctypes.WinDLL("user32", use_last_error=True)
    dwm = ctypes.WinDLL("dwmapi", use_last_error=True)
    hwnd, number, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
    api(user, "SetProcessDpiAwarenessContext", [hwnd], boolean)(hwnd(-4))
    monitor_for = api(user, "MonitorFromWindow", [hwnd, number], hwnd)
    monitor_info = api(user, "GetMonitorInfoW", [hwnd, ctypes.POINTER(MonitorInfo)], boolean)
    window_dpi = api(user, "GetDpiForWindow", [hwnd], number)
    set_pos = api(user, "SetWindowPos", [hwnd, hwnd, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, number], boolean)
    show = api(user, "ShowWindow", [hwnd, ctypes.c_int], boolean)
    foreground = api(user, "GetForegroundWindow", [], hwnd)
    focus = api(user, "SetForegroundWindow", [hwnd], boolean)
    post = api(user, "PostMessageW", [hwnd, number, wintypes.WPARAM, wintypes.LPARAM], boolean)
    frame_bounds = api(dwm, "DwmGetWindowAttribute", [hwnd, number, ctypes.c_void_p, number], ctypes.c_long)
    rect = api(user, "GetWindowRect", [hwnd, ctypes.POINTER(wintypes.RECT)], boolean)
    screen = api(user, "ClientToScreen", [hwnd, ctypes.POINTER(wintypes.POINT)], boolean)
    window_style = api(user, "GetWindowLongPtrW", [hwnd, ctypes.c_int], ctypes.c_ssize_t)
    next_window = api(user, "GetWindow", [hwnd, number], hwnd)
    ancestor = api(user, "GetAncestor", [hwnd, number], hwnd)
    maximized = api(user, "IsZoomed", [hwnd], boolean)
    minimized = api(user, "IsIconic", [hwnd], boolean)
    visible = api(user, "IsWindowVisible", [hwnd], boolean)
    owner_of = api(user, "GetWindowThreadProcessId", [hwnd, ctypes.POINTER(number)], number)
    if marker_class:
        get_class = api(user, "GetClassNameW", [hwnd, wintypes.LPWSTR, ctypes.c_int], ctypes.c_int)
        point = wintypes.POINT
        at_point = api(user, "WindowFromPoint", [point], hwnd)
        get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(point)], boolean)
        key_state = api(user, "GetAsyncKeyState", [ctypes.c_int], ctypes.c_short)
        set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
        mouse = api(user, "mouse_event", [number, number, number, number, wintypes.WPARAM], None)
        create = api(user, "CreateWindowExW", [number, wintypes.LPCWSTR, wintypes.LPCWSTR, number,
                     ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, hwnd, hwnd, hwnd,
                     ctypes.c_void_p], hwnd)
        destroy = api(user, "DestroyWindow", [hwnd], boolean)
        peek = api(user, "PeekMessageW", [ctypes.POINTER(wintypes.MSG), hwnd, number, number, number], boolean)
        dispatch = api(user, "DispatchMessageW", [ctypes.POINTER(wintypes.MSG)], wintypes.LPARAM)
        get_dc = api(user, "GetDC", [hwnd], wintypes.HDC)
        release_dc = api(user, "ReleaseDC", [hwnd, wintypes.HDC], ctypes.c_int)
        gdi = ctypes.WinDLL("gdi32", use_last_error=True)
        pixel = api(gdi, "GetPixel", [wintypes.HDC, ctypes.c_int, ctypes.c_int], number)
    focus_fixture = None

    def coords(area):
        return [area.left, area.top, area.right, area.bottom]

    def pump_messages():
        message = wintypes.MSG()
        while peek(ctypes.byref(message), None, 0, 0, 1):
            dispatch(ctypes.byref(message))

    def activate(window):
        check(set_pos(window, hwnd(-1), 0, 0, 0, 0, 0x0053), "Could not raise the owned focus fixture.")
        focus(window)
        pump_messages()
        time.sleep(0.12)
        if foreground() == window:
            return
        bounds = wintypes.RECT()
        check(rect(window, ctypes.byref(bounds)), "Could not read the owned focus fixture bounds.")
        choices = [point(bounds.left + (bounds.right - bounds.left) * x // 5,
                         bounds.top + (bounds.bottom - bounds.top) * y // 5)
                   for y in (3, 2, 4) for x in (2, 3, 1, 4)]
        old = point()
        check(get_cursor(ctypes.byref(old)), "Could not save pointer position.")
        try:
            for click in choices:
                if ancestor(at_point(click), 2) != window or not set_cursor(click.x, click.y):
                    continue
                pump_messages()
                actual = point()
                if (get_cursor(ctypes.byref(actual)) and (actual.x, actual.y) == (click.x, click.y)
                        and ancestor(at_point(actual), 2) == window):
                    mouse(0x0002, 0, 0, 0, 0)
                    mouse(0x0004, 0, 0, 0, 0)
                    break
            deadline = time.monotonic() + 0.20
            while time.monotonic() < deadline and foreground() != window:
                pump_messages()
                time.sleep(0.01)
        finally:
            set_cursor(old.x, old.y)

    def markers(pid):
        results = []
        for candidate in visible_windows(user):
            owner, label = number(), ctypes.create_unicode_buffer(256)
            owner_of(candidate, ctypes.byref(owner))
            if owner.value != pid or not visible(candidate):
                continue
            if not get_class(candidate, label, len(label)) or label.value != marker_class:
                continue
            bounds = wintypes.RECT()
            check(rect(candidate, ctypes.byref(bounds)), "The visible marker has no screen bounds.")
            cloak = number()
            frame_bounds(candidate, 14, ctypes.byref(cloak), ctypes.sizeof(cloak))
            center = point((bounds.left + bounds.right) // 2, (bounds.top + bounds.bottom) // 2)
            dc = get_dc(None)
            check(dc, "Could not inspect the marker center pixel.")
            try:
                rgb = pixel(dc, center.x, center.y)
            finally:
                release_dc(None, dc)
            check(rgb != 0xFFFFFFFF, "Could not read the marker center pixel.")
            style = window_style(candidate, -20)
            results.append({"bounds": coords(bounds), "cloaked": bool(cloak.value),
                            "click_through": bool(style & 0x20), "no_activate": bool(style & 0x08000000),
                            "hit_marker": ancestor(at_point(center), 2) == candidate,
                            "foreground": foreground() == candidate,
                            "pixel": [(rgb >> shift) & 255 for shift in (0, 8, 16)]})
        return results

    def dwm_rect(window, kind):
        area = wintypes.RECT()
        return coords(area) if frame_bounds(window, kind, ctypes.byref(area), ctypes.sizeof(area)) == 0 else None

    def clear_browser_popups(window):
        process = number()
        owner_of(window, ctypes.byref(process))
        last_popup = time.monotonic()
        deadline = last_popup + 4
        closed = set()
        while time.monotonic() < deadline:
            for candidate in visible_windows(user):
                if next_window(candidate, 4) != window:
                    continue
                owner = number()
                owner_of(candidate, ctypes.byref(owner))
                if owner.value == process.value:
                    last_popup = time.monotonic()
                    if candidate not in closed:
                        closed.add(candidate)
                        post(candidate, 0x0010, 0, 0)
            if time.monotonic() - last_popup >= 1.4:
                return
            time.sleep(0.15)
    with tempfile.TemporaryDirectory(prefix="companion-real-edge-", ignore_cleanup_errors=True) as storage:
        root = Path(storage)
        name = f"CompanionEdge-{uuid.uuid4().hex[:12]}"
        if kind == "notepad":
            document = root / f"{name}.txt"
            document.write_text("Companion Lab edge test\n", encoding="utf-8")
            command = ["notepad.exe", str(document)]
        elif kind == "explorer":
            folder = root / name
            folder.mkdir()
            command = ["explorer.exe", f"/n,{folder}"]
        else:
            document = root / "index.html"
            document.write_text(f"<title>{name}</title><textarea>Companion Lab edge test</textarea>", encoding="utf-8")
            browser = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft/Edge/Application/msedge.exe"
            command = [str(browser), f"--user-data-dir={root / 'browser'}", "--no-first-run",
                       "--no-default-browser-check", "--disable-background-networking",
                       "--disable-features=msEdgeOnboarding,msEdgeSignIn", "--new-window", document.as_uri()]
        existing = visible_windows(user)
        subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 16
        window = None
        while time.monotonic() < deadline and not window:
            window = target_window(user, name, existing)
            time.sleep(0.1)
        check(window, f"The isolated {kind} window did not appear.")
        try:
            print(json.dumps({"ready": kind}), flush=True)
            for line in sys.stdin:
                request = json.loads(line)
                action = request["action"]
                if action == "close":
                    break
                app_pid = request["pid"]
                overlay = owned_window(user, "Companion Lab · Компактный режим", app_pid)
                check(overlay and target_window(user, name, existing) == window, "Could not identify the owned test windows.")
                if action == "place":
                    info = MonitorInfo(ctypes.sizeof(MonitorInfo))
                    check(monitor_info(monitor_for(overlay, 2), ctypes.byref(info)), "No working monitor.")
                    scale = window_dpi(overlay) / 96
                    work = info.work
                    width, height = round(800 * scale), round(260 * scale)
                    check(work.right - work.left >= width and work.bottom - work.top >= round(580 * scale),
                          "The monitor does not have enough room for the test window.")
                    show(window, 9)
                    enlarged = request["scale"] >= 2
                    bottom_margin = 230 if enlarged else 95
                    if marker_class:
                        left = work.left + round((work.right - work.left) * .16)
                    else:
                        left = work.left + round(80 * scale) if enlarged else work.right - width - round(30 * scale)
                    # Keep the temporary test window reachable on a desktop with other overlays open.
                    z_order = hwnd(-1) if marker_class else None
                    check(set_pos(window, z_order, left,
                                  work.bottom - height - round(bottom_margin * scale), width, height, 0x0040),
                          "Could not place the test window.")
                    if kind == "edge":
                        clear_browser_popups(window)
                    focus(window)
                elif action == "minimize":
                    show(window, 6)
                elif action == "focus_other" and marker_class:
                    if not focus_fixture:
                        info = MonitorInfo(ctypes.sizeof(MonitorInfo))
                        check(monitor_info(monitor_for(window, 2), ctypes.byref(info)), "No working monitor.")
                        work = info.work
                        width, height = round(220 * window_dpi(window) / 96), round(100 * window_dpi(window) / 96)
                        target = wintypes.RECT()
                        check(rect(window, ctypes.byref(target)), "The edge target has no bounds.")
                        focus_fixture = create(0, "BUTTON", "Companion Lab isolated focus fixture", 0x00CF0000,
                                               work.left + 25, max(work.top + 25, target.top - height - 220), width, height,
                                               None, None, None, None)
                        check(focus_fixture, "Could not create the isolated focus fixture.")
                        check(set_pos(focus_fixture, hwnd(-1), 0, 0, 0, 0, 0x0053),
                              "Could not show the isolated focus fixture.")
                    activate(focus_fixture)
                elif action == "focus_target" and marker_class:
                    activate(window)
                elif action == "move":
                    area = wintypes.RECT()
                    check(rect(window, ctypes.byref(area)), "Test window has no bounds.")
                    distance = round(30 * window_dpi(window) / 96)
                    check(set_pos(window, None, area.left, area.top - distance, 0, 0, 0x0015),
                          "Could not move the test window.")
                time.sleep(0.12)
                edge = wintypes.RECT()
                if frame_bounds(window, 9, ctypes.byref(edge), ctypes.sizeof(edge)) != 0:
                    check(rect(window, ctypes.byref(edge)), "Test window has no frame bounds.")
                origin = wintypes.POINT()
                check(screen(overlay, ctypes.byref(origin)), "Overlay has no screen origin.")
                state = {"edge": coords(edge), "origin": [origin.x, origin.y], "scale": window_dpi(overlay) / 96,
                         "focused": foreground() == window}
                if marker_class:
                    state["markers"] = markers(app_pid)
                    state["pointer_held"] = bool(key_state(1) & 0x8000)
                    state["other_focused"] = bool(focus_fixture and foreground() == focus_fixture)
                    if focus_fixture:
                        bounds = wintypes.RECT()
                        check(rect(focus_fixture, ctypes.byref(bounds)), "The focus fixture lost its bounds.")
                        state["other_bounds"] = coords(bounds)
                if action == "probe":
                    raw = wintypes.RECT()
                    rect(window, ctypes.byref(raw))
                    above = []
                    candidate = next_window(window, 3)
                    while candidate and len(above) < 10:
                        if (candidate != overlay and (area := dwm_rect(candidate, 9))
                                and area[1] < edge.top + 180 and area[3] > edge.top - 280
                                and area[0] < edge.right and area[2] > edge.left):
                            cloak = number()
                            frame_bounds(candidate, 14, ctypes.byref(cloak), ctypes.sizeof(cloak))
                            process, target_process = number(), number()
                            owner_of(candidate, ctypes.byref(process))
                            owner_of(window, ctypes.byref(target_process))
                            above.append({"bounds": area, "cloaked": cloak.value,
                                          "visible": bool(visible(candidate)), "minimized": bool(minimized(candidate)),
                                          "same_process": process.value == target_process.value,
                                          "companion": process.value == app_pid,
                                          "owned": next_window(candidate, 4) == window})
                        candidate = next_window(candidate, 3)
                    state["probe"] = {"raw": coords(raw), "caption": dwm_rect(window, 5), "covering": above,
                                      "same_monitor": monitor_for(window, 2) == monitor_for(overlay, 2),
                                      "root": ancestor(window, 2) == window, "owned": bool(next_window(window, 4)),
                                      "maximized": bool(maximized(window)), "minimized": bool(minimized(window)),
                                      "style": hex(window_style(window, -16) & 0xFFFFFFFF),
                                      "extended_style": hex(window_style(window, -20) & 0xFFFFFFFF)}
                print(json.dumps(state), flush=True)
        finally:
            if focus_fixture:
                destroy(focus_fixture)
            if target_window(user, name, existing) == window:
                post(window, 0x0010, 0, 0)


if __name__ == "__main__":
    if len(sys.argv) not in {2, 3} or sys.argv[1] not in {"notepad", "explorer", "edge"}:
        raise SystemExit("Use notepad, explorer or edge.")
    main(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else None)
