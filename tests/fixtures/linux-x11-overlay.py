"""Check real X11 overlay input and focus over a toy GTK window in a private Xvfb."""

import argparse
from contextlib import contextmanager, suppress
import ctypes
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request


TARGET = "Companion Lab X11 Focus Target"


def wait_for(check, description, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.1)
    raise RuntimeError(f"Timed out waiting for {description}")


@contextmanager
def x11_connection(display):
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XFree.argtypes = [ctypes.c_void_p]
    connection = x11.XOpenDisplay(display.encode())
    if not connection:
        raise RuntimeError("Cannot inspect windows on the private X11 display")
    try:
        yield x11, connection
    finally:
        x11.XCloseDisplay(connection)


def display_pixels(display, points):
    with x11_connection(display) as (x11, connection):
        x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x11.XDefaultRootWindow.restype = ctypes.c_ulong
        x11.XGetImage.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int,
        ]
        x11.XGetImage.restype = ctypes.c_void_p
        x11.XGetPixel.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
        x11.XGetPixel.restype = ctypes.c_ulong
        x11.XDestroyImage.argtypes = [ctypes.c_void_p]
        root = x11.XDefaultRootWindow(connection)
        pixels = []
        for px, py in points:
            image = x11.XGetImage(connection, root, px, py, 1, 1, ctypes.c_ulong(-1).value, 2)
            if not image:
                raise RuntimeError("Could not sample the private X11 display")
            try:
                pixels.append(x11.XGetPixel(image, 0, 0))
            finally:
                x11.XDestroyImage(image)
        return pixels


def input_rectangles(display, *windows):
    class Rectangle(ctypes.Structure):
        _fields_ = [("x", ctypes.c_short), ("y", ctypes.c_short),
                    ("width", ctypes.c_ushort), ("height", ctypes.c_ushort)]

    ext = ctypes.CDLL("libXext.so.6")
    ext.XShapeGetRectangles.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int,
                                       ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
    ext.XShapeGetRectangles.restype = ctypes.POINTER(Rectangle)
    with x11_connection(display) as (x11, connection):
        shapes = {}
        for window in windows:
            count, ordering = ctypes.c_int(), ctypes.c_int()
            rectangles = ext.XShapeGetRectangles(connection, window, 2, ctypes.byref(count), ctypes.byref(ordering))
            try:
                shapes[hex(window)] = [[item.x, item.y, item.width, item.height]
                                       for item in rectangles[:count.value]] if rectangles else []
            finally:
                if rectangles:
                    x11.XFree(rectangles)
        return shapes


def stacked_above(display, upper, lower):
    window = ctypes.c_ulong
    children_type = ctypes.POINTER(window)
    with x11_connection(display) as (x11, connection):
        x11.XQueryTree.argtypes = [ctypes.c_void_p, window, ctypes.POINTER(window), ctypes.POINTER(window),
                                 ctypes.POINTER(children_type), ctypes.POINTER(ctypes.c_uint)]

        def tree(node):
            root, parent, children, count = window(), window(), children_type(), ctypes.c_uint()
            try:
                if not x11.XQueryTree(connection, node, ctypes.byref(root), ctypes.byref(parent),
                                      ctypes.byref(children), ctypes.byref(count)):
                    raise RuntimeError(f"Cannot inspect stacking for X11 window {node}")
                return root.value, parent.value, list(children[:count.value]) if children else []
            finally:
                if children:
                    x11.XFree(children)

        def outer(node):
            root, parent, _ = tree(node)
            while parent and parent != root:
                node = parent
                _, parent, _ = tree(node)
            return root, node

        root, upper_frame = outer(upper)
        other_root, lower_frame = outer(lower)
        if root != other_root:
            return False, False
        _, _, ordered = tree(root)
        return ordered.index(upper_frame) > ordered.index(lower_frame), upper_frame == upper


@contextmanager
def owned_process(command, *, env=None):
    process = subprocess.Popen(command, env=env, start_new_session=True,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    try:
        yield process
    finally:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def toy(path):
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk

    window = Gtk.Window(title=TARGET)
    button = Gtk.Button(label="X11 input target")
    button.add_events(Gdk.EventMask.SCROLL_MASK)
    window.add(button)
    count = 0
    scrolls = 0
    focused = False
    focus_losses = 0
    screen = window.get_screen()

    def update(*_args):
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps({"count": count, "scrolls": scrolls, "focused": focused, "focus_losses": focus_losses,
                                    "composited": screen.is_composited()}))
        temp.replace(path)

    def click(_widget):
        nonlocal count
        count += 1
        update()

    def scroll(_widget, _event):
        nonlocal scrolls
        scrolls += 1
        update()
        return True

    def focus(_widget, event):
        nonlocal focused, focus_losses
        focused = bool(event.in_)
        if not focused:
            focus_losses += 1
        update()

    window.connect("destroy", Gtk.main_quit)
    window.connect("focus-in-event", focus)
    window.connect("focus-out-event", focus)
    screen.connect("composited-changed", update)
    button.connect("clicked", click)
    button.connect("scroll-event", scroll)
    window.maximize()
    window.show_all()
    update()
    Gtk.main()


@contextmanager
def webdriver(binary, env):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json"})
        with opener.open(req, timeout=30) as reply:
            return json.load(reply)["value"]

    def ready():
        with suppress(OSError):
            return request("GET", "/status")["ready"]

    with owned_process(["WebKitWebDriver", f"--port={port}", "--host=127.0.0.1"], env=env):
        wait_for(ready, "WebKitWebDriver")
        session = request("POST", "/session", {"capabilities": {"alwaysMatch": {
            "webkitgtk:browserOptions": {"binary": str(binary), "args": []},
        }}})["sessionId"]
        prefix = f"/session/{session}"

        def ipc(command, args=None):
            result = request("POST", prefix + "/execute/async", {
                "script": """
                    const [command, args, done] = arguments;
                    window.__TAURI_INTERNALS__.invoke(command, args)
                        .then(value => done({ value }), error => done({ error: String(error) }));
                """,
                "args": [command, args or {}],
            })
            if "error" in result:
                raise RuntimeError(result["error"])
            return result["value"]

        try:
            yield ipc
        finally:
            with suppress(OSError):
                request("DELETE", prefix)


def exercise(binary, probe_transparency=False):
    display = os.environ.get("DISPLAY", "")
    authority = Path(os.environ.get("XAUTHORITY", ""))
    if not re.fullmatch(r":[0-9]+", display) or int(display[1:]) < 99 or not authority.parent.name.startswith("xvfb-run."):
        raise RuntimeError("Input check requires the private display launched by xvfb-run")
    with tempfile.TemporaryDirectory(prefix="companion-x11-input-") as temporary:
        home = Path(temporary)
        runtime = home / "runtime"
        runtime.mkdir(mode=0o700)
        env = os.environ | {"DISPLAY": display, "XDG_SESSION_TYPE": "x11", "XDG_CURRENT_DESKTOP": "Openbox",
                            "GDK_BACKEND": "x11", "LC_ALL": "C.UTF-8", "XDG_RUNTIME_DIR": str(runtime),
                            "TAURI_WEBVIEW_AUTOMATION": "true",
                            "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"),
                            "XDG_CACHE_HOME": str(home / "cache"), "COMPANION_DATA_DIR": str(home / "profiles")}
        for key in ("WAYLAND_DISPLAY", "WAYLAND_SOCKET"):
            env.pop(key, None)

        def x(*command):
            return subprocess.check_output(command, env=env, text=True, timeout=7, stderr=subprocess.DEVNULL).strip()

        def find(title):
            with suppress(subprocess.CalledProcessError):
                return int(x("xdotool", "search", "--onlyvisible", "--name", title).splitlines()[0])

        def active():
            with suppress(subprocess.CalledProcessError):
                return int(x("xdotool", "getactivewindow"))

        def geometry(window):
            info = x("xwininfo", "-id", str(window))
            return [int(re.search(rf"{label}:\s*(-?\d+)", info).group(1)) for label in (
                "Absolute upper-left X", "Absolute upper-left Y", "Width", "Height",
            )]

        state = home / "target.json"

        def target_state():
            if state.exists():
                return json.loads(state.read_text())
            return {}

        def verify_transparency(ipc, overlay_geometry):
            ox, oy, ow, oh = overlay_geometry
            corners = [(ox, oy), (ox + ow // 2, oy), (ox + ow - 1, oy)]
            center = [(ox + ow * x // 8, oy + oh * y // 8) for y in range(3, 7) for x in range(2, 7)]
            points = corners + center
            time.sleep(0.35)
            target_pixels = display_pixels(display, points)
            mode = ipc("set_window_mode", {"mode": "observe"})
            assert mode["mode"] == "observe", mode
            # The panel publishes its current scene when Observe becomes active.
            # Replace that publication after the mode transition for the empty-window probe.
            time.sleep(0.35)
            ipc("publish_overlay", {"state": {}})
            time.sleep(0.35)
            empty = display_pixels(display, points)
            assert empty == target_pixels, (
                "An empty transparent window changed the composited pixels",
                [(point, hex(before), hex(after)) for point, before, after in zip(points, target_pixels, empty)
                 if before != after],
            )

            def publish(clip, serial, look="mira", name="Мира", scale=1):
                ipc("publish_overlay", {"state": {
                    "name": name, "avatar": {"id": look, "motion": True}, "scale": scale,
                    "animation": {"epoch": 1, "requestId": None, "serial": serial, "clip": clip, "cue": "none"},
                }})

            publish("off", 1)
            time.sleep(0.35)
            assert display_pixels(display, points) == target_pixels, "An empty actor component changed the composited pixels"

            def actor_visible():
                with_actor = display_pixels(display, points)
                if with_actor[:len(corners)] == empty[:len(corners)] and with_actor != empty:
                    return with_actor

            publish("still", 2)
            mira = wait_for(actor_visible, "a visible PNG with transparent corners", timeout=5)
            publish("still", 3, look="blair", name="Блэр", scale=0.8)

            def changed_profile():
                pixels = actor_visible()
                return pixels and pixels != mira

            wait_for(changed_profile, "a visible second profile at another scale", timeout=5)
            publish("off", 4)
            wait_for(lambda: display_pixels(display, points) == target_pixels, "PNG removed", timeout=5)
            publish("idle", 5)
            wait_for(actor_visible, "a visible WebP with transparent corners", timeout=5)
            return {"empty_window": "unchanged", "empty_actor": "unchanged", "png": "visible", "webp": "visible",
                    "profile_and_scale_change": "visible without frame"}

        with owned_process(["openbox", "--sm-disable"], env=env):
            wait_for(lambda: "window id #" in x("xprop", "-root", "_NET_SUPPORTING_WM_CHECK"), "Openbox")
            with owned_process(["xcompmgr"], env=env), owned_process(
                [sys.executable, __file__, "--toy", str(state)], env=env,
            ):
                target = wait_for(lambda: find(f"^{TARGET}$"), "GTK input target")
                wait_for(lambda: target_state().get("composited"), "X11 compositor")
                with webdriver(binary, env) as ipc:
                    diagnostics = wait_for(
                        lambda: (status if (status := ipc("desktop_diagnostics"))["service_ready"] else None),
                        "desktop service",
                    )
                    if "overlay" in diagnostics:
                        wait_for(lambda: ipc("desktop_diagnostics")["overlay"]["readiness"], "overlay ready")
                    x("xdotool", "windowactivate", "--sync", str(target))
                    wait_for(lambda: active() == target and target_state()["focused"], "focused GTK input target")

                    tx, ty, tw, th = geometry(target)
                    baseline_start = target_state()
                    x("xdotool", "mousemove", str(tx + tw // 2), str(ty + th // 2), "click", "1", "click", "4")
                    x("xdotool", "mousemove", str(tx + 8), str(ty + 8), "click", "1")
                    baseline_end = wait_for(
                        lambda: (current if (current := target_state())["count"] == baseline_start["count"] + 2
                                 and current["scrolls"] > baseline_start["scrolls"] else None),
                        "two baseline clicks and scroll",
                    )
                    assert baseline_end["focus_losses"] == baseline_start["focus_losses"]

                    if probe_transparency:
                        ipc("publish_overlay", {"state": {}})
                    mode = ipc("set_window_mode", {"mode": "observe"})
                    assert mode == {"mode": "observe", "interactive": False}, mode
                    assert ipc("desktop_diagnostics")["click_through"]
                    overlay = wait_for(lambda: find("Компактный режим"), "visible compact overlay")
                    ox, oy, _, _ = geometry(overlay)
                    if ox < tx:
                        ipc("move_overlay", {"direction": "right", "step": 64})
                    if oy < ty:
                        ipc("move_overlay", {"direction": "down", "step": 64})

                    def origin_over_target():
                        rect = geometry(overlay)
                        if rect[0] >= tx and rect[1] >= ty:
                            return rect

                    ox, oy, ow, oh = wait_for(origin_over_target, "overlay origin over the GTK target")
                    left, top = max(tx, ox), max(ty, oy)
                    right, bottom = min(tx + tw, ox + ow), min(ty + th, oy + oh)
                    assert left < right and top < bottom, (geometry(target), geometry(overlay))
                    position = [(left + right) // 2, (top + bottom) // 2]
                    above, root_child = stacked_above(display, overlay, target)
                    assert above, "Overlay was below the GTK target"
                    assert active() == target and target_state()["focused"], "Compact mode took input focus"
                    if probe_transparency:
                        ipc("set_window_mode", {"mode": "hidden"})
                        wait_for(lambda: not find("Компактный режим") and active() == target,
                                 "hidden overlay and unchanged target focus")
                        transparency = verify_transparency(ipc, (ox, oy, ow, oh))
                    else:
                        transparency = None
                    x("xdotool", "mousemove", *map(str, position), "click", "1", "click", "4")
                    try:
                        wait_for(lambda: target_state()["count"] == baseline_end["count"] + 1,
                                 "one pointer click through overlay", timeout=3)
                    except RuntimeError as error:
                        tree = x("xwininfo", "-id", str(overlay), "-tree")
                        frame = int(re.search(r"Parent window id:\s*(0x[0-9a-f]+)", tree).group(1), 16)
                        before = target_state()
                        shapes = input_rectangles(display, overlay, frame)
                        hovered = x("xdotool", "getmouselocation", "--shell")
                        ipc("set_window_mode", {"mode": "hidden"})
                        x("xdotool", "windowactivate", "--sync", str(target))
                        x("xdotool", "mousemove", *map(str, position), "click", "1", "click", "4")
                        wait_for(lambda: target_state()["count"] > before["count"], "hidden-mode control click", timeout=3)
                        print(json.dumps({"overlay": hex(overlay), "wm_frame": hex(frame), "target": hex(target),
                                          "overlay_geometry": [ox, oy, ow, oh], "point": position,
                                          "x11_input_shape": shapes, "pointer_overlaid": hovered,
                                          "overlaid_state": before, "hidden_control": target_state()}, ensure_ascii=False))
                        raise error
                    wait_for(lambda: target_state()["scrolls"] > baseline_end["scrolls"], "one scroll through overlay", timeout=8)
                    x("xdotool", "mousemove", str(ox), str(oy), "click", "1")
                    observed_end = wait_for(
                        lambda: (current if (current := target_state())["count"] == baseline_end["count"] + 2 else None),
                        "pointer click through the overlay's top-left pixel", timeout=8,
                    )
                    assert active() == target and target_state()["focused"], "Input changed focus"
                    assert observed_end["focus_losses"] == baseline_end["focus_losses"], observed_end
                    overlay_depth = int(re.search(r"Depth:\s*(\d+)", x("xwininfo", "-id", str(overlay))).group(1))

                    shortcut = ipc("desktop_diagnostics")["shortcut"]
                    if shortcut:
                        x("xdotool", "key", "--clearmodifiers", "ctrl+shift+space")
                        wait_for(lambda: ipc("desktop_diagnostics")["mode"] == "panel", "global shortcut restore")
                        panel = wait_for(lambda: find("^Companion Lab$"), "panel reopened by the global shortcut")
                        wait_for(lambda: active() == panel, "focus transferred to the reopened panel")
                    print(json.dumps({"session": "X11 · Openbox + xcompmgr on private Xvfb", "mode": mode,
                                      "overlay_above_target": True, "click_positions": [position, [ox, oy]],
                                      "overlay_direct_root_child": root_child,
                                      "overlay_size": [ow, oh],
                                      "overlay_visual_depth": overlay_depth,
                                      "alpha_probe": transparency,
                                      "baseline": {"clicks": baseline_end["count"] - baseline_start["count"],
                                                   "scrolls": baseline_end["scrolls"] - baseline_start["scrolls"],
                                                   "focus_losses": baseline_end["focus_losses"] - baseline_start["focus_losses"]},
                                      "observed": {"clicks": observed_end["count"] - baseline_end["count"],
                                                   "scrolls": observed_end["scrolls"] - baseline_end["scrolls"],
                                                   "focus_losses": observed_end["focus_losses"] - baseline_end["focus_losses"]},
                                      "focus_retained_through_input": True,
                                      "global_shortcut_restore": shortcut}, ensure_ascii=False))


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("binary", type=Path, nargs="?")
    args.add_argument("--toy", type=Path, help=argparse.SUPPRESS)
    args.add_argument("--session", action="store_true", help=argparse.SUPPRESS)
    args.add_argument("--probe-transparency", action="store_true", help="compare compositor pixels on the private X11 display")
    options = args.parse_args()
    if options.toy:
        toy(options.toy)
    elif not options.binary:
        args.error("the packaged application binary is required")
    elif options.session:
        exercise(options.binary.resolve(strict=True), options.probe_transparency)
    else:
        command = ["xvfb-run", "--auto-servernum", "--server-num=99",
                   "--server-args=-screen 0 1280x900x24 +extension COMPOSITE +extension XTEST",
                   "dbus-run-session", "--", sys.executable, __file__, "--session", str(options.binary)]
        if options.probe_transparency:
            command.append("--probe-transparency")
        sys.exit(subprocess.call(command))
