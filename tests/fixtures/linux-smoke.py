"""Verify a packaged Companion Lab in WebKitGTK with an isolated data directory."""

import argparse
from contextlib import suppress
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


def wait_for(check, description):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {description}")


def smoke(binary, atelier=False, expect_panel=False):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(method, path, body=None, timeout=30):
        data = None if body is None else json.dumps(body).encode()
        command = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data, method=method, headers={"Content-Type": "application/json"},
        )
        try:
            with opener.open(command, timeout=timeout) as response:
                return json.load(response)["value"]
        except urllib.error.HTTPError as error:
            raise RuntimeError(json.load(error)["value"]["message"]) from error

    def ready():
        try:
            return request("GET", "/status", timeout=1)["ready"]
        except OSError:
            return False

    with tempfile.TemporaryDirectory(prefix="companion-webkit-") as directory:
        home = Path(directory)
        env = os.environ | {
            "COMPANION_DATA_DIR": str(home / "profiles"),
            "XDG_DATA_HOME": str(home / "data"),
            "XDG_CACHE_HOME": str(home / "cache"),
            "XDG_CONFIG_HOME": str(home / "config"),
            "TAURI_WEBVIEW_AUTOMATION": "true",
        }
        with subprocess.Popen(
            ["WebKitWebDriver", f"--port={port}", "--host=127.0.0.1"], cwd=home, env=env,
        ) as driver:
            session = None
            try:
                wait_for(ready, "WebKitWebDriver")
                session = request("POST", "/session", {"capabilities": {"alwaysMatch": {
                    "webkitgtk:browserOptions": {"binary": str(binary), "args": []},
                }}})["sessionId"]
                prefix = f"/session/{session}"

                def evaluate(script, arguments=()):
                    return request("POST", prefix + "/execute/sync", {"script": script, "args": arguments})

                def ipc(command, args=None):
                    return request("POST", prefix + "/execute/async", {
                        "script": """
                            const [command, args, done] = arguments;
                            window.__TAURI_INTERNALS__.invoke(command, args)
                                .then(value => done({ value }), error => done({ error: String(error) }));
                        """,
                        "args": [command, args or {}],
                    })

                wait_for(lambda: evaluate("return document.body?.innerText.includes('Мира')"), "character profiles")
                people = {item["id"]: item for item in ipc("get_characters")["value"]}
                assert {"mira", "nika", "rin"} <= people.keys()
                if atelier:
                    assert set(people) == {"mira", "nika", "rin", "yoruichi", "blair"}
                    assert {look["id"] for look in people["yoruichi"]["looks"]} == {"yoruichi", "storm", "yoruichi_cat"}
                    assert {look["id"] for look in people["blair"]["looks"]} == {"blair", "blair_cat"}
                assert ipc("update_settings", {"changes": {"character": "mira"}})["value"]["character"] == "mira"
                assert ipc("get_settings")["value"]["character"] == "mira"
                if atelier:
                    def ui_button(label):
                        return evaluate("""
                            const button = [...document.querySelectorAll('button')]
                                .find(el => !el.disabled && el.textContent.trim() === arguments[0]);
                            if (!button) return false;
                            button.click();
                            return true;
                        """, [label])

                    wait_for(lambda: ui_button("Блэр"), "Blair profile control")
                    wait_for(lambda: evaluate("""
                        const image = document.querySelector('.avatar__portrait[alt="Блэр"]');
                        return image?.complete && image.naturalWidth > 0 && image.currentSrc.includes('blair_human-');
                    """), "decoded Blair portrait in WebKitGTK")
                    change = ipc("update_profile", {"character": "yoruichi", "changes": {"look": "storm"}})["value"]
                    assert change["look"] == "storm"
                    wait_for(lambda: ui_button("Мира"), "Mira profile control")
                    wait_for(
                        lambda: evaluate("return [...document.querySelectorAll('h1,h2')].some(h => h.textContent.trim() === 'Мира')"),
                        "Mira profile",
                    )
                    wait_for(lambda: evaluate(r"""
                        const image = document.querySelector('.avatar__portrait[alt="Мира"]');
                        return image?.complete && image.naturalWidth === 576 && image.naturalHeight === 512
                            && /\/idle-[\w-]+\.webp$/.test(image.currentSrc);
                    """), "decoded Atelier WebP in WebKitGTK")
                diagnostics = ipc("desktop_diagnostics")["value"]
                assert diagnostics["service_ready"]
                if "overlay" in diagnostics and not expect_panel:
                    wait_for(lambda: ipc("desktop_diagnostics")["value"]["overlay"]["readiness"], "overlay ready")
                mode = ipc("set_window_mode", {"mode": "observe"})["value"]
                observed = ipc("desktop_diagnostics")["value"]
                if expect_panel:
                    assert mode["mode"] == observed["mode"] == "panel", observed
                    assert mode["detail"] and observed["overlay"]["detail"], observed
                    assert not observed["click_through"], observed
                else:
                    assert mode["mode"] == observed["mode"] == "observe", observed
                assert ipc("set_window_mode", {"mode": "panel"})["value"]["mode"] == "panel"
                report = {
                    "session": diagnostics["session"],
                    "profile_count": len(people),
                    "service": "authenticated IPC, saved and retrieved Mira",
                    "compact": "panel fallback" if expect_panel else "observe and restore",
                    "click_through_reported": observed["click_through"],
                    "capture": diagnostics["capture_detail"],
                    "shortcut": diagnostics["shortcut_detail"],
                }
                if "overlay" in observed:
                    report["overlay"] = observed["overlay"]
                if atelier:
                    report["atelier"] = "Mira idle WebP decoded at 576×512"
                    report["extra_profiles"] = "Blair PNG decoded and Yoruichi battle look stored"
                print(json.dumps(report, ensure_ascii=False))
            finally:
                if session:
                    with suppress(OSError, RuntimeError):
                        request("DELETE", f"/session/{session}", timeout=5)
                if driver.poll() is None:
                    driver.terminate()
                try:
                    driver.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    driver.kill()


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("binary", type=Path)
    args.add_argument("--atelier", action="store_true", help="verify the packaged Atelier WebP")
    args.add_argument("--expect-panel", action="store_true", help="expect diagnostic fallback in an unsupported session")
    options = args.parse_args()
    smoke(options.binary.resolve(strict=True), options.atelier, options.expect_panel)
