"""Verify and optionally record walking on a dedicated Linux Xvfb display."""

import ctypes
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, suppress
from pathlib import Path


TITLE = "Companion Lab QA · Walking"


def eventually(check, reason, seconds=8):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result is not None and result is not False:
            return result
        time.sleep(0.06)
    raise AssertionError(reason)


def xdotool(*args):
    return subprocess.check_output(["xdotool", *(str(arg) for arg in args)], text=True, timeout=4).strip()


class Rectangle(ctypes.Structure):
    _fields_ = [("x", ctypes.c_short), ("y", ctypes.c_short),
                ("width", ctypes.c_ushort), ("height", ctypes.c_ushort)]


def input_rectangles(window):
    x11 = ctypes.CDLL("libX11.so.6")
    shape = ctypes.CDLL("libXext.so.6")
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XFree.argtypes = [ctypes.c_void_p]
    shape.XShapeGetRectangles.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int,
                                         ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
    shape.XShapeGetRectangles.restype = ctypes.POINTER(Rectangle)
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("The private X11 display is unavailable.")
    count, ordering = ctypes.c_int(), ctypes.c_int()
    try:
        entries = shape.XShapeGetRectangles(display, int(window), 2, ctypes.byref(count), ctypes.byref(ordering))
        try:
            return [(entry.x, entry.y, entry.width, entry.height) for entry in entries[:count.value]] if entries else []
        finally:
            if entries:
                x11.XFree(entries)
    finally:
        x11.XCloseDisplay(display)


def visible_point(window):
    x, y, _, _ = window_geometry(window)
    rx, ry, rw, rh = max(input_rectangles(window), key=lambda rect: rect[2] * rect[3])
    return x + rx + rw // 2, y + ry + rh // 2


def window_geometry(window):
    raw = xdotool("getwindowgeometry", "--shell", window)
    geometry = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
    return tuple(int(geometry[key]) for key in ("X", "Y", "WIDTH", "HEIGHT"))


@contextmanager
def backdrop(version):
    with tempfile.TemporaryDirectory(prefix="companion-walk-backdrop-") as directory:
        status = Path(directory) / "stage.txt"
        count = Path(directory) / "clicks.txt"
        process = subprocess.Popen(["/usr/bin/python3", __file__, "--backdrop", status, count, version],
                                   env=os.environ | {"GDK_BACKEND": "x11", "WAYLAND_DISPLAY": ""})
        try:
            def window():
                with suppress(subprocess.CalledProcessError):
                    return xdotool("search", "--onlyvisible", "--name", f"^{TITLE}$").splitlines()[0]
                return None

            identifier = eventually(window, "The synthetic backdrop did not appear.")
            yield identifier, status, count
        finally:
            process.terminate()
            process.wait(timeout=5)


def draw_backdrop(stage, clicks, version):
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gdk, GLib, Gtk

    window = Gtk.Window(title=TITLE)
    window.set_decorated(False)
    display = Gdk.Display.get_default()
    screen = display.get_default_screen()
    monitor = (display.get_primary_monitor() or display.get_monitor(0)).get_geometry()
    window.set_default_size(monitor.width, monitor.height)
    window.move(0, 0)
    style = Gtk.CssProvider()
    style.load_from_data(b"window { background: #19333a; color: #eef5ec; } "
                         b"label { color: #eef5ec; font-size: 24px; }")
    Gtk.StyleContext.add_provider_for_screen(screen, style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    label = Gtk.Label()
    label.set_halign(Gtk.Align.CENTER)
    label.set_valign(Gtk.Align.START)
    label.set_margin_top(32)
    window.add(label)
    window.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.SCROLL_MASK)
    total = scroll_total = 0
    scrolls = clicks.with_suffix(".scroll")
    clicks.write_text("0", encoding="ascii")
    scrolls.write_text("0", encoding="ascii")

    def step():
        message = stage.read_text(encoding="utf-8") if stage.exists() else ""
        label.set_text(f"Companion Lab {version} · тестовый рабочий стол\n{message}\n"
                       f"Клики нижнего окна: {total} · Прокрутка: {scroll_total}")
        return True

    def received(_window, event):
        nonlocal total
        if event.type != Gdk.EventType.BUTTON_PRESS or event.button != 1:
            return False
        total += 1
        next_count = clicks.with_suffix(".tmp")
        next_count.write_text(str(total), encoding="ascii")
        next_count.replace(clicks)
        return True

    def scrolled(_window, _event):
        nonlocal scroll_total
        scroll_total += 1
        next_count = scrolls.with_suffix(".tmp")
        next_count.write_text(str(scroll_total), encoding="ascii")
        next_count.replace(scrolls)
        return True

    window.connect("button-press-event", received)
    window.connect("scroll-event", scrolled)
    window.connect("destroy", Gtk.main_quit)
    GLib.timeout_add(60, step)
    window.show_all()
    Gtk.main()


@contextmanager
def record_frames(directory, display):
    if directory is None:
        yield
        return
    from PIL import Image, ImageGrab

    directory.mkdir(parents=True, exist_ok=True)
    if any(directory.glob("frame-*.jpg")):
        raise ValueError(f"Output contains previous video frames: {directory}")
    stop = threading.Event()
    errors = []

    def capture():
        try:
            next_frame = time.monotonic()
            sequence = 1
            while not stop.is_set():
                image = ImageGrab.grab(xdisplay=display)
                image.thumbnail((960, 540), Image.Resampling.BILINEAR)
                image.convert("RGB").save(directory / f"frame-{sequence:05d}.jpg", quality=86)
                sequence += 1
                next_frame += 1 / 25
                stop.wait(max(0, next_frame - time.monotonic()))
        except Exception as error:
            errors.append(error)

    thread = threading.Thread(target=capture, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=3)
        if errors:
            raise RuntimeError("Could not record the synthetic X11 desktop.") from errors[0]


def exercise(evaluate, ipc, record=None, with_utterance=False):
    display = os.environ.get("DISPLAY", "")
    if os.environ.get("COMPANION_TEST_ISOLATED_X11") != "1" or not display.startswith(":") or display in {":0", ":0.0"}:
        raise RuntimeError("Run desktop movement acceptance inside its own xvfb-run session.")

    def invoke(command, args=None):
        response = ipc(command, args)
        if "error" in response:
            raise AssertionError((command, response["error"]))
        return response["value"]

    def character():
        return next(row for row in invoke("get_profiles") if row["id"] == "yoruichi")

    assert character()["walk_auto"] is False
    assert character()["walk_home"] is None
    assert evaluate("""
        const select = document.querySelector('.framing-field select');
        if (!select) return false;
        select.value = 'full';
        select.dispatchEvent(new Event('change', {bubbles:true}));
        return true;
    """)
    eventually(lambda: character()["framing"] == "full", "Full framing was not stored.")

    if with_utterance:
        assert evaluate("""
            const settings = [...document.querySelectorAll('.topbar button')]
                .find(button => button.textContent.trim() === 'Настройки');
            if (!settings) return false;
            settings.click();
            return true;
        """)
        assert eventually(lambda: evaluate("""
            const speech = [...document.querySelectorAll('button')]
                .find(button => button.textContent.trim() === 'Реплики');
            if (!speech) return false;
            if (speech.getAttribute('aria-pressed') !== 'true') speech.click();
            return true;
        """), "Speech settings were unavailable.")
        eventually(lambda: invoke("get_settings")["speech_mode"] == "speech", "Speech was not permitted.")
        assert evaluate("""
            const close = document.querySelector('[aria-label="Закрыть настройки приложения"]');
            if (!close) return false;
            close.click();
            return true;
        """)

    def position():
        return invoke("get_overlay_space")

    def coords():
        current = position()["origin"]
        return current["x"], current["y"]

    def action(name):
        return invoke("walk_overlay_action", {"action": name})

    def stable(seconds=0.45):
        previous, deadline = None, time.monotonic() + seconds
        while time.monotonic() < deadline:
            current = coords()
            if previous is not None and current != previous:
                return False
            previous = current
            time.sleep(0.06)
        return previous

    def heading(start, minimum):
        current = coords()
        return current if abs(current[0] - start[0]) >= minimum and abs(current[1] - start[1]) <= 1 else False

    def drag(window, description):
        context = position()
        start = coords()
        cursor = visible_point(window)
        shift = -45 if start[0] > context["work"]["width"] / 2 else 45
        xdotool("mousemove", *cursor, "mousedown", "1")
        try:
            time.sleep(0.35)
            xdotool("mousemove", cursor[0] + shift, cursor[1] - 18)
            dragged = eventually(lambda: coords() if abs(coords()[0] - start[0]) > 12 else False, description)
        finally:
            xdotool("mouseup", "1")
        return dragged

    utterance = None
    with backdrop("0.3.6" if with_utterance else "0.3.5") as (target, status, clicks), record_frames(record, display):
        status.write_text("Подготовка · Storm в полный рост", encoding="utf-8")
        xdotool("windowactivate", "--sync", target)
        mode = invoke("set_window_mode", {"mode": "desktop"})
        assert mode["mode"] == "desktop", mode
        eventually(lambda: invoke("desktop_diagnostics")["overlay"]["selective_input"] == "configured",
                   "The native input region was not ready.")
        name = "Companion Lab · Компактный режим"
        window = xdotool("search", "--onlyvisible", "--name", f"^{name}$").splitlines()[0]
        initial = position()
        rectangles = eventually(lambda: (shape if len(shape := input_rectangles(window)) > 1 else False),
                                "No native X11 input rectangles.")
        assert len(rectangles) > 1, rectangles
        assert sum(width * height for _, _, width, height in rectangles) < (
            initial["size"]["width"] * initial["size"]["height"]
        )
        status.write_text("Ручная установка домашней точки", encoding="utf-8")
        drag(window, "Initial manual placement did not move the figure.")
        home = eventually(lambda: character()["walk_home"], "Manual placement did not save home.")
        xdotool("mousemove", 12, 100)
        time.sleep(0.9)  # Allow the finite carry.out phase to finish.
        start = coords()
        status.write_text("Прогулка по команде", encoding="utf-8")
        action("walk")
        moved = eventually(lambda: heading(start, 35), "The native window did not begin walking.")
        away = eventually(stable, "The first native walk did not finish.")
        assert abs(away[0] - start[0]) > 45
        assert character()["walk_home"] == home
        leftward = away[0] < start[0]
        work = initial["work"]
        edge_gap = (away[0] - work["x"] if leftward
                    else work["x"] + work["width"] - away[0] - initial["size"]["width"])
        if record is not None and 0 <= edge_gap <= 60:
            status.write_text("У края экрана · прогулка завершена", encoding="utf-8")
            time.sleep(0.65)

        status.write_text("Домой · обратное направление", encoding="utf-8")
        xdotool("mousemove", 12, 100)  # Leave the route and landing completely clear.
        time.sleep(0.3)
        action("home")
        back = eventually(lambda: heading(away, 35), "The window did not begin walking home.")
        assert (back[0] - away[0]) * (moved[0] - start[0]) < 0
        closer = eventually(stable, "The return walk did not finish.")
        assert abs(closer[0] - start[0]) < abs(away[0] - start[0])

        status.write_text("Стой · положение сохраняется", encoding="utf-8")
        action("walk")
        eventually(lambda: heading(closer, 20), "The third route did not start.")
        action("stop")
        stopped = coords()
        assert stable(0.75) == stopped
        assert character()["walk_home"] == home

        status.write_text("Прозрачный угол · клики проходят вниз", encoding="utf-8")
        raw = xdotool("getwindowgeometry", "--shell", window)
        geometry = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
        x, y = int(geometry["X"]), int(geometry["Y"])
        rectangles = input_rectangles(window)
        corner = next((point for point in [(3, 3), (10, 10), (6, 32)] if all(
            not (rx <= point[0] < rx + rw and ry <= point[1] < ry + rh)
            for rx, ry, rw, rh in rectangles
        )), None)
        assert corner is not None
        before = int(clicks.read_text(encoding="ascii"))
        xdotool("mousemove", x + corner[0], y + corner[1], "click", "--repeat", 10, "1")
        eventually(lambda: int(clicks.read_text(encoding="ascii")) == before + 10, "Transparent input did not reach the backdrop.")
        assert xdotool("getactivewindow") == target

        status.write_text("Перехват на ходу и ручной перенос", encoding="utf-8")
        action("walk")
        eventually(lambda: heading(stopped, 10), "The route for the pointer interruption did not start.")
        dragged = drag(window, "Dragging the visible figure did not move the native window.")
        eventually(lambda: character()["walk_home"] not in (None, home), "Dragging did not save a new home.")
        final = eventually(stable, "The interrupted route resumed after releasing the figure.")
        assert xdotool("getactivewindow") == target
        assert character()["score"] == 10
        if with_utterance:
            utterance = check_utterance(target, window, status, clicks)
        invoke("set_window_mode", {"mode": "panel"})

    return {"start": start, "walk": away, "walk_end_edge_gap": edge_gap,
            "return": closer, "stopped": stopped, "dragged": dragged, "final": final,
            "transparent_clicks": 10, "foreground_preserved": True,
            "home_persisted_after_drag": True, "score_after_routes": 10,
            "recorded": record is not None, **({"utterance": utterance} if utterance is not None else {})}


def check_utterance(target, overlay, status, clicks):
    from PIL import ImageGrab

    def visible_utterance():
        with suppress(subprocess.CalledProcessError):
            return xdotool("search", "--onlyvisible", "--name", "^Companion Lab · Реплика$").splitlines()[0]
        return None

    def victory_from_menu():
        xdotool("mousemove", *visible_point(overlay), "click", 3)
        time.sleep(0.35)
        # The seven walking and panel actions precede the common tray actions.
        xdotool("key", "Home", *("Down",) * 7, "Return")

    status.write_text("Победа через системное меню героини", encoding="utf-8")
    victory_from_menu()
    bubble = eventually(visible_utterance, "The native result action did not display a speech bubble.")
    assert input_rectangles(bubble) == [], "A speech bubble must have an empty X11 input shape."
    assert xdotool("getactivewindow") == target
    x, y, width, height = window_geometry(bubble)
    assert (width, height) == (268, 94), (width, height)
    body = (x + width // 2, y + height // 2)
    previous = int(clicks.read_text(encoding="ascii"))
    scrolls = clicks.with_suffix(".scroll")
    previous_scrolls = int(scrolls.read_text(encoding="ascii"))
    status.write_text("Облачко и хвост · ввод проходит в нижнее окно", encoding="utf-8")
    xdotool("mousemove", *body, "click", "--repeat", 10, "--delay", 55, 1)
    eventually(lambda: int(clicks.read_text(encoding="ascii")) == previous + 10, "Caption intercepted a click.")
    def painted_tail():
        left, top, width, height = window_geometry(bubble)
        candidates = ((8, height // 2), (width - 8, height // 2),
                      (width // 2, 8), (width // 2, height - 8))
        image = ImageGrab.grab(xdisplay=os.environ["DISPLAY"])
        surface = (35, 21, 36)  # .bubble speech background, beyond its rectangular body
        for x, y in candidates:
            point = (left + x, top + y)
            if sum(abs(a - b) for a, b in zip(image.getpixel(point)[:3], surface)) <= 12:
                return point
        return None

    # Locate the painted arrow on the guarded display, whichever side has room.
    for _ in range(10):
        tail = eventually(painted_tail, "No painted speech tail was available.", seconds=1)
        xdotool("mousemove", *tail, "click", 1)
        time.sleep(0.055)
    tail = eventually(painted_tail, "No painted speech tail was available for scrolling.", seconds=1)
    actual_clicks = int(clicks.read_text(encoding="ascii")) - previous
    assert actual_clicks == 20, (f"Expected ten body and ten tail clicks, received {actual_clicks}.",
                                 tail, xdotool("getmouselocation", "--shell"), window_geometry(overlay))
    xdotool("mousemove", *tail, "click", 4)
    eventually(lambda: int(scrolls.read_text(encoding="ascii")) == previous_scrolls + 1, "Caption intercepted the scroll.")
    assert xdotool("getactivewindow") == target and visible_utterance() == bubble
    eventually(lambda: not visible_utterance(), "An expired caption remained visible.")
    victory_from_menu()
    time.sleep(0.9)
    assert not visible_utterance(), "A duplicate match displayed a second caption."
    return {"match_from_native_menu": True, "body_clicks": 10, "tail_clicks": 10,
            "scrolls": 1, "focus_preserved": True, "duplicate_visible": False}


if __name__ == "__main__":
    if len(sys.argv) != 5 or sys.argv[1] != "--backdrop":
        raise SystemExit("Use linux-smoke.py --walk in a private Xvfb session.")
    draw_backdrop(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4])
