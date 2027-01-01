"""Own a small animated HWND for the Auto capture lifecycle test."""

import ctypes
import json
import os
import sys
import threading
import time
import tkinter as tk
from ctypes import wintypes

from windows_capture_target import api


def main():
    user = ctypes.WinDLL("user32", use_last_error=True)
    window = wintypes.HWND
    api(user, "SetProcessDpiAwarenessContext", [window], wintypes.BOOL)(window(-4))
    ancestor = api(user, "GetAncestor", [window, wintypes.UINT], window)
    hit = api(user, "WindowFromPoint", [wintypes.POINT], window)
    foreground = api(user, "GetForegroundWindow", [], window)
    owner_of = api(user, "GetWindowThreadProcessId", [window, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD)
    cursor = api(user, "GetCursorPos", [ctypes.POINTER(wintypes.POINT)], wintypes.BOOL)
    move = api(user, "SetCursorPos", [ctypes.c_int, ctypes.c_int], wintypes.BOOL)
    root = tk.Tk()
    root.title("Companion fixture · WGC lifecycle")
    root.geometry("660x460+70+85")
    root.attributes("-topmost", True)
    canvas = tk.Canvas(root, bg="#192231", highlightthickness=0)
    canvas.pack(expand=True, fill="both")
    marker = canvas.create_rectangle(26, 22, 38, 34, width=0)
    root.update()
    hwnd = ancestor(canvas.winfo_id(), 2)
    owner = wintypes.DWORD()
    if not owner_of(hwnd, ctypes.byref(owner)) or owner.value != os.getpid():
        raise RuntimeError("The lifecycle target does not belong to this process.")
    root.focus_force()
    root.update()
    if foreground() != hwnd:
        point = wintypes.POINT(canvas.winfo_rootx() + 55, canvas.winfo_rooty() + 55)
        previous = wintypes.POINT()
        if ancestor(hit(point), 2) != hwnd or not cursor(ctypes.byref(previous)):
            raise RuntimeError("The isolated lifecycle target is covered.")
        try:
            actual = wintypes.POINT()
            if not move(point.x, point.y) or not cursor(ctypes.byref(actual)) or (
                (actual.x, actual.y) != (point.x, point.y) or ancestor(hit(actual), 2) != hwnd
            ):
                raise RuntimeError("Guarded input did not remain on the synthetic window.")
            user.mouse_event(0x0002, 0, 0, 0, 0)
            user.mouse_event(0x0004, 0, 0, 0, 0)
            until = time.monotonic() + 1
            while foreground() != hwnd and time.monotonic() < until:
                root.update()
                time.sleep(0.02)
        finally:
            move(previous.x, previous.y)
    if foreground() != hwnd:
        raise RuntimeError("The isolated lifecycle target could not take focus.")

    stop = threading.Event()

    def paint(on):
        if stop.is_set():
            root.destroy()
            return
        canvas.itemconfigure(marker, fill="#7cf2cc" if on else "#467089")
        root.after(90, paint, not on)

    def read_stop():
        sys.stdin.readline()
        stop.set()

    threading.Thread(target=read_stop, daemon=True).start()
    print(json.dumps({"pid": owner.value, "hwnd": hwnd, "foreground": True}), flush=True)
    paint(True)
    root.mainloop()


if __name__ == "__main__":
    main()
