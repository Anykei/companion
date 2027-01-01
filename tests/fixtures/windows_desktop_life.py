"""Move the pointer and send guarded input to this test's own overlay."""

import ctypes
import json
import math
import os
import sys
import time
from contextlib import contextmanager
from ctypes import wintypes

from windows_capture_target import api
from windows_native import check, owned_window


@contextmanager
def paint_backdrop(user, gdi, panel, bounds, shade):
    """Put a solid native window behind the fixture and leave foreground focus alone."""
    window, handle, number, boolean = wintypes.HWND, wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL
    wnd_proc = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, window, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

    class WindowClass(ctypes.Structure):
        _fields_ = [
            ("style", wintypes.UINT), ("callback", wnd_proc),
            ("class_extra", ctypes.c_int), ("window_extra", ctypes.c_int),
            ("instance", handle), ("icon", handle), ("cursor", handle),
            ("background", wintypes.HBRUSH), ("menu", wintypes.LPCWSTR), ("name", wintypes.LPCWSTR),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    instance = api(kernel, "GetModuleHandleW", [wintypes.LPCWSTR], handle)(None)
    register = api(user, "RegisterClassW", [ctypes.POINTER(WindowClass)], wintypes.WORD)
    unregister = api(user, "UnregisterClassW", [wintypes.LPCWSTR, handle], boolean)
    default_proc = api(user, "DefWindowProcW", [window, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], ctypes.c_ssize_t)
    create = api(user, "CreateWindowExW", [number, wintypes.LPCWSTR, wintypes.LPCWSTR, number,
                 ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, window, handle, handle, ctypes.c_void_p], window)
    destroy = api(user, "DestroyWindow", [window], boolean)
    place = api(user, "SetWindowPos", [window, window, ctypes.c_int, ctypes.c_int,
                ctypes.c_int, ctypes.c_int, wintypes.UINT], boolean)
    update = api(user, "UpdateWindow", [window], boolean)
    foreground = api(user, "GetForegroundWindow", [], window)
    make_brush = api(gdi, "CreateSolidBrush", [number], wintypes.HBRUSH)
    delete_brush = api(gdi, "DeleteObject", [wintypes.HGDIOBJ], boolean)
    dwm = ctypes.WinDLL("dwmapi", use_last_error=True)
    flush = api(dwm, "DwmFlush", [], ctypes.c_long)

    @wnd_proc
    def background_proc(hwnd, message, wparam, lparam):
        return default_proc(hwnd, message, wparam, lparam)

    brush = make_brush(shade * 0x010101)
    check(brush, "Could not allocate the backdrop brush.")
    class_name = f"CompanionLab.PaintBackdrop.{os.getpid()}.{shade}"
    backdrop = None
    registered = False
    try:
        descriptor = WindowClass(callback=background_proc, instance=instance, background=brush, name=class_name)
        registered = bool(register(ctypes.byref(descriptor)))
        check(registered, "Could not register the backdrop window.")
        initial = foreground()
        # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, with an undecorated WS_POPUP.
        backdrop = create(0x08000080, class_name, "", 0x80000000,
                          bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top,
                          None, None, instance, None)
        check(backdrop, "Could not create the backdrop window.")
        # Show directly below the action strip without activating the backdrop.
        check(place(backdrop, panel, 0, 0, 0, 0, 0x0053), "Could not place the backdrop behind the panel.")
        update(backdrop)
        check(flush() >= 0, "Could not wait for the backdrop compositor.")
        check(flush() >= 0, "Could not wait for the next backdrop frame.")
        check(foreground() == initial, "The backdrop unexpectedly changed foreground focus.")
        yield backdrop
    finally:
        if backdrop:
            destroy(backdrop)
        if registered:
            unregister(class_name, instance)
        delete_brush(brush)


@contextmanager
def capture_panel_rectangle(user, gdi, bounds):
    """Capture only the small fixture panel rectangle into a top-down BGRA buffer."""
    integer, boolean = ctypes.c_int, wintypes.BOOL
    window, dc, gdi_object, number = wintypes.HWND, wintypes.HDC, wintypes.HGDIOBJ, wintypes.DWORD

    class BitmapHeader(ctypes.Structure):
        _fields_ = [
            ("size", number), ("width", wintypes.LONG), ("height", wintypes.LONG),
            ("planes", wintypes.WORD), ("bit_count", wintypes.WORD),
            ("compression", number), ("image_size", number),
            ("x_pixels_per_meter", wintypes.LONG), ("y_pixels_per_meter", wintypes.LONG),
            ("colors_used", number), ("important_colors", number),
        ]

    get_dc = api(user, "GetDC", [window], dc)
    release_dc = api(user, "ReleaseDC", [window, dc], integer)
    compatible = api(gdi, "CreateCompatibleDC", [dc], dc)
    delete_dc = api(gdi, "DeleteDC", [dc], boolean)
    delete_object = api(gdi, "DeleteObject", [gdi_object], boolean)
    select_object = api(gdi, "SelectObject", [dc, gdi_object], gdi_object)
    create_section = api(gdi, "CreateDIBSection", [dc, ctypes.POINTER(BitmapHeader), wintypes.UINT,
                         ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, number], gdi_object)
    copy = api(gdi, "BitBlt", [dc, integer, integer, integer, integer, dc, integer, integer, number], boolean)
    flush = api(gdi, "GdiFlush", [], boolean)
    width, height = bounds.right - bounds.left, bounds.bottom - bounds.top
    check(0 < width <= 2200 and 0 < height <= 400, "Invalid action strip capture dimensions.")
    display = get_dc(None)
    check(display, "The fixture display pixel sampler is unavailable.")
    memory = bitmap = original = None
    invalid_handle = ctypes.c_void_p(-1).value
    try:
        memory = compatible(display)
        check(memory, "Could not allocate the action strip capture context.")
        address = ctypes.c_void_p()
        header = BitmapHeader(size=ctypes.sizeof(BitmapHeader), width=width, height=-height, planes=1, bit_count=32)
        bitmap = create_section(display, ctypes.byref(header), 0, ctypes.byref(address), None, 0)
        check(bitmap and address.value, "Could not allocate the action strip capture pixels.")
        original = select_object(memory, bitmap)
        check(original and original != invalid_handle, "Could not select the action strip capture bitmap.")

        def capture():
            # SRCCOPY | CAPTUREBLT includes the layered action strip and backdrop.
            check(copy(memory, 0, 0, width, height, display, bounds.left, bounds.top, 0x40CC0020) and flush(),
                  "Could not read the composited action strip rectangle.")
            image = ctypes.string_at(address.value, width * height * 4)

            def pixel(x, y):
                offset = 4 * ((y - bounds.top) * width + x - bounds.left)
                return image[offset + 2], image[offset + 1], image[offset]

            return pixel

        yield capture
    finally:
        if original and original != invalid_handle:
            select_object(memory, original)
        if bitmap:
            delete_object(bitmap)
        if memory:
            delete_dc(memory)
        release_dc(None, display)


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
    gdi = ctypes.WinDLL("gdi32", use_last_error=True)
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
    # Sample a narrow band near each quarter-circle rather than the whole panel.
    radius = height / 2
    offset = max(4, round(6 * scale))
    sample_inset = max(2, round(2 * scale))
    arcs = {name: set() for name in ("topLeft", "topRight", "bottomLeft", "bottomRight")}
    for y in range(sample_inset, math.floor(radius) - sample_inset, max(1, round(scale))):
        edge = round(radius - math.sqrt(radius ** 2 - (radius - y - 0.5) ** 2) - 0.5)
        for x in range(max(0, edge - offset), min(width, edge + offset + 1)):
            arcs["topLeft"].add((base.x + x, base.y + y))
            arcs["topRight"].add((base.x + width - 1 - x, base.y + y))
            arcs["bottomLeft"].add((base.x + x, base.y + height - 1 - y))
            arcs["bottomRight"].add((base.x + width - 1 - x, base.y + height - 1 - y))
    corners = [(base.x + x, base.y + y) for x in (1, width - 2) for y in (1, height - 2)]
    arc_points = set().union(*arcs.values())
    with capture_panel_rectangle(user, gdi, outer) as capture:
        def summarize(points, pixel):
            samples = light = 0
            for x, y in points:
                if ancestor(at_point(point(x, y)), 2) != panel:
                    continue
                samples += 1
                light += all(channel >= 170 for channel in pixel(x, y))
            return {"samples": samples, "light": light}

        shades = (24, 232)
        layers = []
        for shade in shades:
            with paint_backdrop(user, gdi, panel, outer, shade) as backdrop:
                center = point(base.x + width // 2, base.y + height // 2)
                check(ancestor(at_point(center), 2) == panel, "The fixture panel is covered.")
                pixel = capture()
                observed = rect()
                check(get_outer(panel, ctypes.byref(observed))
                      and (observed.left, observed.top, observed.right, observed.bottom)
                      == (outer.left, outer.top, outer.right, outer.bottom), "The panel moved during pixel capture.")
                for x, y in corners:
                    check(ancestor(at_point(point(x, y)), 2) == backdrop,
                          f"The transparent corner ({x}, {y}) must pass input to the backdrop.")
                    check(all(abs(channel - shade) <= 3 for channel in pixel(x, y)),
                          f"Backdrop RGB {pixel(x, y)} does not match expected value {shade}.")
                pixels = {}
                for x, y in arc_points:
                    owner = ancestor(at_point(point(x, y)), 2)
                    if owner in (panel, backdrop):
                        pixels[x, y] = (pixel(x, y), owner == panel)
                layers.append(pixels)
                if shade == shades[0]:
                    edges = {"top": summarize(top, pixel), "left": summarize(left, pixel)}

        def summarize_arc(points):
            dark, light = layers
            counts = dict(solid=0, clear=0, blended=0, mixed=0, missing=0, panel=0)
            samples = {}
            for x, y in sorted(points, key=lambda spot: (spot[1], spot[0])):
                xy = (x, y)
                if xy not in dark or xy not in light:
                    counts["missing"] += 1
                    continue
                low, low_panel = dark[xy]
                high, high_panel = light[xy]
                counts["panel"] += low_panel and high_panel
                changes = [b - a for a, b in zip(low, high)]
                if max(map(abs, changes)) <= 3:
                    kind = "solid"
                elif all(abs(channel - shade) <= 3 for rgb, shade in zip((low, high), shades) for channel in rgb):
                    kind = "clear"
                elif 12 <= min(changes) and max(changes) <= shades[1] - shades[0] - 12 and max(changes) - min(changes) <= 6:
                    kind = "blended"
                else:
                    kind = "mixed"
                counts[kind] += 1
                examples = samples.setdefault(kind, [])
                if len(examples) < 3:
                    examples.append([x - base.x, y - base.y, low, high, low_panel, high_panel])
            return {**counts, "examples": samples}

        details = {name: summarize_arc(points) for name, points in arcs.items()}
        antialias = {name: counts["blended"] for name, counts in details.items()}

        return {
            "window": [outer.right - outer.left, outer.bottom - outer.top],
            "client": [width, height],
            "frame": [base.x - outer.left, base.y - outer.top, outer.right - base.x - width,
                      outer.bottom - base.y - height],
            "region": [clip.left, clip.top, clip.right, clip.bottom],
            "scale": scale,
            **edges,
            "arcs": antialias,
            **({"arcDetails": details} if min(antialias.values()) < 3 else {}),
        }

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
