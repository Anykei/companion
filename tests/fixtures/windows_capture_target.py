"""Own a changing synthetic window for the Windows.Graphics.Capture smoke test."""

import ctypes
import json
import os
import queue
import sys
import threading
import time
import tkinter as tk
from ctypes import wintypes


class MonitorInfo(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("monitor", wintypes.RECT),
        ("work", wintypes.RECT),
        ("flags", wintypes.DWORD),
        ("device", wintypes.WCHAR * 32),
    ]


def api(library, name, arguments, result):
    function = getattr(library, name)
    function.argtypes = arguments
    function.restype = result
    return function


def bounds(rect):
    return rect.left, rect.top, rect.right, rect.bottom


class DisplayGuard:
    def __init__(self, panel_pid):
        user = ctypes.WinDLL("user32", use_last_error=True)
        dwm = ctypes.WinDLL("dwmapi", use_last_error=True)
        handle, number, boolean = wintypes.HWND, wintypes.DWORD, wintypes.BOOL
        point, rect = wintypes.POINT, wintypes.RECT
        ancestor = api(user, "GetAncestor", [handle, number], handle)
        self.root_window = lambda window: ancestor(window, 2)
        self.get_monitor = api(user, "MonitorFromWindow", [handle, number], handle)
        self.monitor_info = api(user, "GetMonitorInfoW", [handle, ctypes.POINTER(MonitorInfo)], boolean)
        self.set_position = api(user, "SetWindowPos",
                                [handle, handle, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, number], boolean)
        self.get_client = api(user, "GetClientRect", [handle, ctypes.POINTER(rect)], boolean)
        self.to_screen = api(user, "ClientToScreen", [handle, ctypes.POINTER(point)], boolean)
        self.window_rect = api(user, "GetWindowRect", [handle, ctypes.POINTER(rect)], boolean)
        self.top_window = api(user, "GetTopWindow", [handle], handle)
        self.next_window = api(user, "GetWindow", [handle, number], handle)
        self.window_at = api(user, "WindowFromPoint", [point], handle)
        self.get_cursor = api(user, "GetCursorPos", [ctypes.POINTER(point)], boolean)
        self.set_cursor = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], boolean)
        self.mouse_event = api(user, "mouse_event", [number, number, number, number, wintypes.WPARAM], None)
        self.visible = api(user, "IsWindowVisible", [handle], boolean)
        self.minimized = api(user, "IsIconic", [handle], boolean)
        self.foreground = api(user, "GetForegroundWindow", [], handle)
        self.window_dpi = api(user, "GetDpiForWindow", [handle], number)
        self.owner = api(user, "GetWindowThreadProcessId", [handle, ctypes.POINTER(number)], number)
        self.ex_style = api(user, "GetWindowLongPtrW", [handle, ctypes.c_int], ctypes.c_ssize_t)
        self.cloaked = api(dwm, "DwmGetWindowAttribute", [handle, number, ctypes.c_void_p, number], ctypes.c_long)
        self.flush = api(dwm, "DwmFlush", [], ctypes.c_long)
        set_dpi = api(user, "SetProcessDpiAwarenessContext", [handle], boolean)
        get_dpi = api(user, "GetThreadDpiAwarenessContext", [], handle)
        awareness = api(user, "GetAwarenessFromDpiAwarenessContext", [handle], ctypes.c_int)
        set_dpi(handle(-4))
        if awareness(get_dpi()) != 2:
            raise RuntimeError("The fixture cannot measure monitor bounds in physical pixels")
        self.panel_pid = panel_pid
        self.window = None
        self.client = None
        self.monitor = None
        self.description = None
        self.dpi = 0

    def describe(self, monitor):
        info = MonitorInfo(ctypes.sizeof(MonitorInfo))
        if not monitor or not self.monitor_info(monitor, ctypes.byref(info)):
            raise RuntimeError("The fixture monitor could not be identified")
        return {"device": info.device, "bounds": bounds(info.monitor)}

    def place(self, root, canvas):
        self.window = self.root_window(root.winfo_id())
        self.client = canvas.winfo_id()
        if not self.window or self.root_window(self.client) != self.window:
            raise RuntimeError("The Tk client could not be authenticated")
        self.monitor = self.get_monitor(self.window, 2)
        self.description = self.describe(self.monitor)
        left, top, right, bottom = self.description["bounds"]
        if not self.set_position(self.window, wintypes.HWND(-1), left, top, right - left, bottom - top, 0x0060):
            raise RuntimeError("The synthetic window could not fill its monitor")
        root.focus_force()
        root.update()
        if self.flush() < 0:
            raise RuntimeError("The compositor did not confirm the synthetic window")
        self.dpi = self.window_dpi(self.window)
        if self.foreground() != self.window:
            self.activate_fixture(root)
        self.validate(require_focus=True)
        return {**self.description, "scale": self.dpi / 96 if self.dpi else None}

    def activate_fixture(self, root):
        self.validate_surface()
        left, top, right, bottom = self.description["bounds"]
        center = wintypes.POINT((left + right) // 2, (top + bottom) // 2)
        original = wintypes.POINT()
        if not self.get_cursor(ctypes.byref(original)) or not self.set_cursor(center.x, center.y):
            raise RuntimeError("The pointer could not move to the synthetic window safely")
        try:
            occupied = wintypes.POINT()
            self.validate_surface()
            if (not self.get_cursor(ctypes.byref(occupied)) or (occupied.x, occupied.y) != (center.x, center.y)
                    or self.root_window(self.window_at(occupied)) != self.window):
                raise RuntimeError("The pointer is outside the synthetic window")
            self.mouse_event(0x0002, 0, 0, 0, 0)
            self.mouse_event(0x0004, 0, 0, 0, 0)
            deadline = time.monotonic() + 1
            while self.foreground() != self.window and time.monotonic() < deadline:
                root.update()
                time.sleep(0.01)
        finally:
            self.set_cursor(original.x, original.y)

    def validate_surface(self):
        if (self.get_monitor(self.window, 2) != self.monitor or self.describe(self.monitor) != self.description
                or self.window_dpi(self.window) != self.dpi):
            raise RuntimeError("The fixture monitor changed")
        style = self.ex_style(self.window, -20)
        if not style & 0x00000008 or style & 0x00080000:
            raise RuntimeError("The synthetic window is not an opaque topmost window")
        rect = wintypes.RECT()
        if not self.get_client(self.client, ctypes.byref(rect)):
            raise RuntimeError("The fixture client is no longer available")
        top_left = wintypes.POINT(rect.left, rect.top)
        bottom_right = wintypes.POINT(rect.right, rect.bottom)
        if not self.to_screen(self.client, ctypes.byref(top_left)) or not self.to_screen(self.client, ctypes.byref(bottom_right)):
            raise RuntimeError("The fixture client coordinates are unavailable")
        left, top, right, bottom = self.description["bounds"]
        if (top_left.x, top_left.y, bottom_right.x, bottom_right.y) != (left, top, right, bottom):
            raise RuntimeError("The synthetic client does not completely cover the monitor")
        # Reject any visible plane above the fixture that intersects the monitor.
        current = self.top_window(None)
        visited = set()
        while current and current not in visited and current != self.window:
            visited.add(current)
            if self.visible(current) and not self.minimized(current):
                cloak = wintypes.DWORD()
                self.cloaked(current, 14, ctypes.byref(cloak), ctypes.sizeof(cloak))
                if not cloak.value:
                    overlay = wintypes.RECT()
                    if not self.window_rect(current, ctypes.byref(overlay)) or (
                        max(overlay.left, left) < min(overlay.right, right)
                        and max(overlay.top, top) < min(overlay.bottom, bottom)
                    ):
                        raise RuntimeError("Another visible surface is above the synthetic window")
            current = self.next_window(current, 2)
        if current != self.window:
            raise RuntimeError("The synthetic window is missing from the desktop stacking order")
        for x in (left, (left + right) // 2, right - 1):
            for y in (top, (top + bottom) // 2, bottom - 1):
                if self.root_window(self.window_at(wintypes.POINT(x, y))) != self.window:
                    raise RuntimeError("The synthetic window does not own every monitor corner")

    def validate(self, require_focus):
        self.validate_surface()
        foreground = self.foreground()
        if foreground != self.window:
            if not foreground:
                raise RuntimeError("Windows did not report a foreground window")
            pid = wintypes.DWORD()
            belongs_to_panel = self.owner(foreground, ctypes.byref(pid)) and pid.value == self.panel_pid
            if require_focus or not belongs_to_panel:
                description = "the test panel" if belongs_to_panel else "another window"
                raise RuntimeError(f"The synthetic window did not have focus ({description} had focus)")


def main(title, display_pid=None):
    guard = DisplayGuard(display_pid) if display_pid is not None else None
    root = tk.Tk()
    root.title(title)
    root.geometry("600x420+35+35")
    if not guard:
        root.resizable(False, False)
    root.attributes("-topmost", True)
    if guard:
        root.overrideredirect(True)
    canvas = tk.Canvas(root, bg="#17243a", highlightthickness=0)
    canvas.pack(fill="both", expand=True)
    marker = canvas.create_rectangle(175, 125, 425, 295, fill="#ec3825", width=0)
    text = canvas.create_text(300, 58, fill="white", font=("Segoe UI", 22), text="Synthetic frame A")
    commands = queue.SimpleQueue()
    watching = None

    def read_commands():
        for line in sys.stdin:
            commands.put(line.strip())
        commands.put("quit")

    def show_next():
        nonlocal watching
        while not commands.empty():
            action = commands.get_nowait()
            if action == "quit":
                root.destroy()
                return
            if action == "next":
                canvas.itemconfigure(marker, fill="#29d445")
                canvas.itemconfigure(text, text="Synthetic frame B")
                root.update_idletasks()
                print("FRAME B", flush=True)
            elif guard and action.startswith("watch "):
                frame_id = action.split()[1]
                try:
                    guard.validate(require_focus=True)
                except RuntimeError as error:
                    print(f"UNSAFE {frame_id} {error}", flush=True)
                else:
                    watching = frame_id
                    print(f"SAFE {frame_id}", flush=True)
            elif guard and watching and action == f"done {watching}":
                try:
                    guard.validate(require_focus=False)
                except RuntimeError as error:
                    print(f"UNSAFE {watching} {error}", flush=True)
                else:
                    print(f"DONE {watching}", flush=True)
                watching = None
        if watching:
            try:
                guard.validate(require_focus=False)
            except RuntimeError as error:
                print(f"UNSAFE {watching} {error}", flush=True)
                watching = None
        root.after(10, show_next)

    threading.Thread(target=read_commands, daemon=True).start()
    root.update()
    if guard:
        monitor = guard.place(root, canvas)
        left, top, right, bottom = monitor["bounds"]
        cx, cy = (right - left) // 2, (bottom - top) // 2
        canvas.coords(marker, cx - 125, cy - 85, cx + 125, cy + 85)
        canvas.coords(text, cx, 58)
        root.update()
        guard.validate(require_focus=True)
        print(f"MONITOR {json.dumps(monitor)}", flush=True)
    print(f"OWNER {os.getpid()}", flush=True)
    print("FRAME A", flush=True)
    root.after(20, show_next)
    root.mainloop()


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else None)
