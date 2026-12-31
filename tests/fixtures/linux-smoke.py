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
from uuid import uuid4


def wait_for(check, description):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {description}")


def check_persona_ipc(ipc, people):
    def invoke(command, args=None):
        response = ipc(command, args)
        assert "error" not in response, (command, response)
        return response["value"]

    modes = ("chat", "work", "game", "rpg", "defeat")
    originals = {}
    for character in people:
        original = invoke("get_persona", {"character": character})
        preset = original["persona"]
        assert preset["id"] == character and preset["schema"] == 1
        assert set(preset["modes"]) == set(modes)
        raw = json.dumps(preset, ensure_ascii=False)
        for mode in modes:
            preview = invoke("preview_persona", {"character": character, "mode": mode, "raw": raw})
            assert preview["persona"] == preset and preview["revision"] == original["revision"]
            assert preview["system"] and isinstance(preview["policy"], dict)
        originals[character] = original

    character = {"character": "nika"}
    original = originals["nika"]
    text = "Проверка черновика через WebKitGTK."
    raw = json.dumps(original["persona"] | {"persona": text}, ensure_ascii=False)
    draft = invoke("preview_persona", character | {"mode": "work", "raw": raw})
    assert text in draft["system"]
    assert invoke("get_persona", character)["persona"] == original["persona"]

    change = character | {"revision": original["revision"], "raw": raw}
    malformed = '{"schema": 1,' + raw[1:]
    assert "error" in ipc("save_persona", change | {"raw": malformed})
    saved = invoke("save_persona", change)
    assert saved["persona"]["persona"] == text and saved["revision"] == original["revision"] + 1
    assert "error" in ipc("save_persona", change)
    mira = invoke("get_persona", {"character": "mira"})
    assert mira["persona"] == originals["mira"]["persona"] and mira["revision"] == originals["mira"]["revision"]

    assert "error" in ipc("update_profile", character | {"changes": {"score": 42}})
    hidden = invoke("update_profile", character | {"changes": {"show_score": False}})
    score = hidden["score"]
    reset_relationship = invoke("reset_relationship", character)
    assert reset_relationship["score"] == score == 10 and not reset_relationship["show_score"]
    assert invoke("get_persona", character)["revision"] == saved["revision"]
    reset = invoke("reset_persona", character | {"revision": saved["revision"]})
    assert reset["persona"] == original["persona"] and reset["revision"] == saved["revision"] + 1
    before = invoke("get_companion_state", character)
    assert before["preferences"]["half_life"] == 20
    assert before["mood"]["state"] == "steady" and not before["memory_enabled"]
    options = {"score": 20, "mode": "game", "scenario": "improvise", "history": True, "action": True, "outcome": "loss"}
    preview = invoke("preview_companion", character | {"options": options})
    assert preview["score"] == 21 and preview["mood"]["state"] == "focus"
    assert invoke("get_companion_state", character) == before
    args = character | {"threadId": str(uuid4()), "operationId": str(uuid4()), "outcome": "loss"}
    mood = invoke("report_companion_scene", args)
    duplicate = invoke("report_companion_scene", args)
    assert mood["mood"]["state"] == "focus" and duplicate["mood"]["state"] == "focus"
    assert abs(mood["mood"]["v"] - duplicate["mood"]["v"]) < 0.01
    assert not duplicate["episodes"]
    enabled = invoke("update_companion_memory", character | {"revision": before["revision"], "action": "enable"})
    assert enabled["memory_enabled"]
    paused = invoke("update_companion_memory", character | {"revision": enabled["revision"], "action": "pause"})
    assert not paused["memory_enabled"]
    return {
        "companion": "preferences, mood, episode consent, isolation, duplicate outcome",
        "packaged_presets": sorted(originals),
        "preview_count": len(originals) * len(modes),
        "draft_preview": "read-only",
        "save_and_reset": "revision checks",
        "duplicate_json_field": "rejected",
        "score_write": "rejected",
        "relationship_reset": "separate from persona and visibility preference",
    }


def smoke(binary, atelier=False, expect_panel=False, persona=False):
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
                    assert all(look["animated"] for name in ("yoruichi", "blair") for look in people[name]["looks"])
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

                    def portrait(name, stem, extension):
                        return evaluate(r"""
                            const [name, stem, extension] = arguments;
                            const image = [...document.querySelectorAll('.avatar__portrait')]
                                .find((portrait) => portrait.alt === name);
                            if (!image?.complete || image.naturalWidth !== 576 || image.naturalHeight !== 512) return false;
                            const filename = new URL(image.currentSrc).pathname.split('/').pop();
                            return filename.startsWith(stem + '-') && filename.endsWith('.' + extension) ? filename : false;
                        """, [name, stem, extension])

                    def ui_motion(enabled):
                        return evaluate("""
                            const motion = document.querySelector('.settings-body input[role="switch"]');
                            if (!motion) return false;
                            if (motion.checked !== arguments[0]) motion.click();
                            return true;
                        """, [enabled])

                    def ui_look(look):
                        return evaluate("""
                            const select = document.querySelector('.settings-body select');
                            if (!select) return false;
                            select.value = arguments[0];
                            select.dispatchEvent(new Event('change', { bubbles: true }));
                            return select.value === arguments[0];
                        """, [look])

                    def idle(name, look):
                        return portrait(name, look if reduced else "idle", idle_extension)

                    reduced = evaluate("return matchMedia('(prefers-reduced-motion: reduce)').matches")
                    idle_extension = "png" if reduced else "webp"
                    wait_for(lambda: ui_button("Блэр"), "Blair profile control")
                    blair_idle = wait_for(lambda: idle("Блэр", "blair"), "decoded Blair idle in WebKitGTK")
                    wait_for(lambda: ui_button("Настроить"), "Blair appearance settings")
                    wait_for(lambda: ui_motion(False), "disable Blair motion in preview")
                    wait_for(lambda: portrait("Блэр", "blair", "png"), "decoded Blair still when profile motion is disabled")
                    wait_for(lambda: ui_look("blair_cat"), "select Blair cat preview")
                    wait_for(lambda: portrait("Блэр", "blair_cat", "png"), "decoded Blair cat still")
                    wait_for(lambda: ui_motion(True), "enable Blair cat motion in preview")
                    blair_cat_idle = wait_for(lambda: idle("Блэр", "blair_cat"), "decoded Blair cat idle")
                    assert blair_cat_idle != blair_idle
                    wait_for(lambda: ui_button("Отмена"), "close Blair appearance preview")
                    wait_for(lambda: idle("Блэр", "blair") == blair_idle, "restore Blair human idle")

                    wait_for(lambda: ui_button("Йоруичи"), "Yoruichi profile control")
                    yoruichi_idle = wait_for(lambda: idle("Йоруичи", "yoruichi"), "decoded Yoruichi idle")
                    wait_for(lambda: ui_button("Настроить"), "Yoruichi appearance settings")
                    wait_for(lambda: ui_motion(False), "disable Yoruichi motion in preview")
                    wait_for(lambda: ui_look("yoruichi_cat"), "select Yoruichi cat preview")
                    wait_for(lambda: portrait("Йоруичи", "yoruichi_cat", "png"), "decoded Yoruichi cat still")
                    wait_for(lambda: ui_motion(True), "enable Yoruichi cat motion in preview")
                    yoruichi_cat_idle = wait_for(lambda: idle("Йоруичи", "yoruichi_cat"), "decoded Yoruichi cat idle")
                    assert yoruichi_cat_idle != yoruichi_idle
                    wait_for(lambda: ui_button("Отмена"), "close Yoruichi appearance preview")

                    change = ipc("update_profile", {"character": "yoruichi", "changes": {"look": "storm"}})["value"]
                    assert change["look"] == "storm"
                    profiles = {profile["id"]: profile for profile in ipc("get_profiles")["value"]}
                    assert profiles["yoruichi"]["look"] == "storm"
                    assert profiles["blair"]["look"] == "blair" and profiles["blair"]["motion"], profiles["blair"]
                    assert profiles["blair"]["view"] == "2d", profiles["blair"]
                    wait_for(lambda: ui_button("Мира"), "Mira profile control")
                    wait_for(
                        lambda: evaluate("return [...document.querySelectorAll('h1,h2')].some(h => h.textContent.trim() === 'Мира')"),
                        "Mira profile",
                    )
                    wait_for(lambda: idle("Мира", "mira"), "decoded Mira idle in WebKitGTK")
                persona_report = check_persona_ipc(ipc, people) if persona else None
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
                if persona_report is not None:
                    report["persona"] = persona_report
                if atelier:
                    report["atelier"] = f"Mira idle {idle_extension.upper()} decoded at 576×512"
                    report["extra_profiles"] = {
                        "blair_idle": idle_extension.upper(),
                        "blair_cat_idle": idle_extension.upper(),
                        "yoruichi_cat_idle": idle_extension.upper(),
                        "stills_with_motion_disabled": ["blair.png", "blair_cat.png", "yoruichi_cat.png"],
                        "independent_looks": {"yoruichi": profiles["yoruichi"]["look"], "blair": profiles["blair"]["look"]},
                        "blair_legacy_view": profiles["blair"]["view"],
                    }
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
    args.add_argument("--persona", action="store_true", help="verify the packaged Persona presets and IPC")
    args.add_argument("--expect-panel", action="store_true", help="expect diagnostic fallback in an unsupported session")
    options = args.parse_args()
    smoke(options.binary.resolve(strict=True), options.atelier, options.expect_panel, options.persona)
