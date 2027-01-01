"""Verify a packaged Companion Lab in WebKitGTK with an isolated data directory."""

import argparse
from contextlib import ExitStack, suppress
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


def check_storm_atelier(evaluate, ipc):
    sizes = {"head": (448, 448), "torso": (576, 512), "full": (512, 960)}

    def profile():
        return next(row for row in ipc("get_profiles")["value"] if row["id"] == "yoruichi")

    def click(label):
        return evaluate("""
            const button = [...document.querySelectorAll('button')]
                .find(item => !item.disabled && item.textContent.trim() === arguments[0]);
            if (!button) return false;
            button.click();
            return true;
        """, [label])

    def select(selector, value):
        return evaluate("""
            const [selector, value] = arguments;
            const input = document.querySelector(selector);
            if (!input || input.disabled || ![...input.options].some(option => option.value === value)) return false;
            if (input.value !== value) {
                input.value = value;
                input.dispatchEvent(new Event('change', { bubbles: true }));
            }
            return true;
        """, [selector, value])

    def set_framing(framing):
        wait_for(lambda: select(".framing-field select", framing), f"select {framing}")
        wait_for(lambda: profile().get("framing") == framing, f"persist {framing}")

    def motion(enabled):
        return evaluate("""
            const input = document.querySelector('.settings-body input[role="switch"]');
            if (!input || input.disabled) return false;
            if (input.checked !== arguments[0]) input.click();
            return true;
        """, [enabled])

    def poster(framing, size, stem, extension):
        return evaluate("""
            const [framing, width, height, stem, extension] = arguments;
            const parent = document.querySelector('.avatar');
            const image = parent?.querySelector('img.avatar__portrait');
            if (parent?.dataset.framing !== framing || !image?.complete ||
                image.naturalWidth !== width || image.naturalHeight !== height) return false;
            const path = new URL(image.currentSrc).pathname;
            const filename = path.split('/').pop();
            return filename === stem + extension ||
                filename.startsWith(stem + '-') && filename.endsWith(extension) ? path : false;
        """, [framing, *size, stem, extension])

    def storm_still(framing, size):
        return poster(framing, size, "still", ".png")

    def storm_idle(framing):
        if reduced:
            return storm_still(framing, sizes[framing])
        return evaluate("""
            const [framing, width, height] = arguments;
            const parent = document.querySelector('.avatar');
            const canvas = parent?.querySelector('canvas.avatar__portrait');
            if (parent?.dataset.framing !== framing || canvas?.dataset.action !== 'idle' ||
                canvas.width !== width || canvas.height !== height) return false;
            const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
            let transparent = false, painted = false;
            for (let index = 3; index < pixels.length; index += 4) {
                transparent ||= pixels[index] === 0;
                painted ||= pixels[index] > 0;
                if (transparent && painted) return true;
            }
            return false;
        """, [framing, *sizes[framing]])

    cast = evaluate("return [...document.querySelectorAll('.cast button')].map(button => button.innerText.trim())")
    assert cast in ([], ["Йоруичи"]), cast
    reduced = evaluate("return matchMedia('(prefers-reduced-motion: reduce)').matches")
    original = profile()
    assert original["look"] == "storm", original

    for framing in sizes:
        set_framing(framing)
        wait_for(lambda: storm_idle(framing), f"decoded Storm {framing} idle")
        wait_for(lambda: click("Настроить"), f"open {framing} appearance preview")
        wait_for(lambda: motion(False), f"disable Storm {framing} motion in preview")
        previous_still = wait_for(lambda: storm_still(framing, sizes[framing]), f"decoded Storm {framing} still")
        if framing != "full":
            wait_for(lambda: click("Отмена"), f"cancel {framing} appearance preview")
            wait_for(lambda: storm_idle(framing), f"restore Storm {framing} idle")
    for look, size in (("yoruichi", sizes["full"]), ("yoruichi_cat", (512, 736))):
        wait_for(lambda: select(".settings-body select", look), f"preview {look} without changing framing")
        previous_still = wait_for(
            lambda: (path if (path := storm_still("full", size)) != previous_still else False),
            f"decoded {look} full-height still",
        )
    assert profile()["look"] == "storm" and profile()["framing"] == "full"
    wait_for(lambda: click("Отмена"), "cancel full-height appearance preview")
    wait_for(lambda: storm_idle("full"), "restore Storm full-height idle")

    set_framing("torso")
    wait_for(lambda: click("Настроить"), "open legacy appearance preview")
    paths = {}
    for look in ("yoruichi", "yoruichi_cat"):
        wait_for(lambda: select(".settings-body select", look), f"preview {look} torso")
        ending = ".png" if reduced else ".webp"
        marker = look if reduced else "idle"
        previous = paths.get("yoruichi")
        paths[look] = wait_for(
            lambda: (path if (path := poster("torso", sizes["torso"], marker, ending)) != previous else False),
            f"decoded {look} torso fallback",
        )
    assert paths["yoruichi"] != paths["yoruichi_cat"], paths
    wait_for(lambda: click("Отмена"), "cancel legacy appearance preview")
    wait_for(lambda: storm_idle("torso"), "restore Storm torso idle")
    set_framing("full")
    wait_for(lambda: storm_idle("full"), "restore full framing before observation")
    final = profile()
    assert final["look"] == original["look"] and final["framing"] == "full"
    assert final["view"] == original["view"] == "3d"

    return {
        "shown": ["yoruichi"],
        "pack": "storm",
        "dimensions": sizes,
        "idle": "system reduced-motion still" if reduced else "frame-controlled canvas with painted alpha",
        "disabled_motion": "Storm head, torso and full-height PNG",
        "other_looks": ["yoruichi", "yoruichi_cat"],
        "legacy_torso": "PNG" if reduced else "WebP",
        "final_framing": final["framing"],
        "legacy_view_preference": final["view"],
    }


def smoke(binary, atelier=False, expect_panel=False, persona=False, walk=False, record=None, utterance=False):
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

    with tempfile.TemporaryDirectory(prefix="companion-webkit-") as directory, ExitStack() as cleanup:
        home = Path(directory)
        env = os.environ | {
            "COMPANION_DATA_DIR": str(home / "profiles"),
            "XDG_DATA_HOME": str(home / "data"),
            "XDG_CACHE_HOME": str(home / "cache"),
            "XDG_CONFIG_HOME": str(home / "config"),
            "TAURI_WEBVIEW_AUTOMATION": "true",
        }
        model = None
        if walk:
            from mock_lm import ModelServer

            model = ModelServer().start()
            cleanup.callback(model.stop)
            env.update(LOCAL_LLM_PORT=str(model.server_port), LM_API_TOKEN="")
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

                wait_for(
                    lambda: evaluate("return document.querySelector('.character-info h1')?.textContent.trim() === 'Йоруичи'"),
                    "current Yoruichi profile",
                )
                people = {item["id"]: item for item in ipc("get_characters")["value"]}
                assert {"mira", "nika", "rin"} <= people.keys()
                if atelier:
                    assert set(people) == {"mira", "nika", "rin", "yoruichi", "blair"}
                    assert {look["id"] for look in people["yoruichi"]["looks"]} == {"yoruichi", "storm", "yoruichi_cat"}
                    assert {look["id"] for look in people["blair"]["looks"]} == {"blair", "blair_cat"}
                    assert all(look["animated"] for name in ("yoruichi", "blair") for look in people[name]["looks"])
                assert ipc("update_settings", {"changes": {"character": "yoruichi"}})["value"]["character"] == "yoruichi"
                assert ipc("get_settings")["value"]["character"] == "yoruichi"
                atelier_report = check_storm_atelier(evaluate, ipc) if atelier else None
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
                    desktop = ipc("set_window_mode", {"mode": "desktop"})["value"]
                    assert desktop["mode"] == "panel" and desktop.get("detail"), desktop
                else:
                    assert mode["mode"] == observed["mode"] == "observe", observed
                assert ipc("set_window_mode", {"mode": "panel"})["value"]["mode"] == "panel"
                report = {
                    "session": diagnostics["session"],
                    "profile_count": len(people),
                    "service": "authenticated IPC, saved and retrieved Yoruichi",
                    "compact": "panel fallback" if expect_panel else "observe and restore",
                    "click_through_reported": observed["click_through"],
                    "capture": diagnostics["capture_detail"],
                    "shortcut": diagnostics["shortcut_detail"],
                }
                if "overlay" in observed:
                    report["overlay"] = observed["overlay"]
                if persona_report is not None:
                    report["persona"] = persona_report
                if atelier_report is not None:
                    report["atelier"] = atelier_report
                if walk:
                    from linux_walk import exercise

                    report["walking"] = exercise(evaluate, ipc, record, utterance)
                    assert model is not None and model.generations.empty(), "Walking called the language model."
                    report["walking"]["model_requests"] = 0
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
    args.add_argument("--atelier", action="store_true", help="verify Storm's packaged 2D views and legacy fallback")
    args.add_argument("--persona", action="store_true", help="verify the packaged Persona presets and IPC")
    args.add_argument("--expect-panel", action="store_true", help="expect diagnostic fallback in an unsupported session")
    args.add_argument("--walk", action="store_true", help="exercise native walking on a dedicated Xvfb desktop")
    args.add_argument("--record-frames", type=Path, help="optionally record the dedicated Xvfb desktop")
    args.add_argument("--utterance", action="store_true", help="verify the native caption and its pass-through")
    options = args.parse_args()
    if options.record_frames and not options.walk:
        args.error("--record-frames requires --walk")
    if options.utterance and not options.walk:
        args.error("--utterance requires --walk")
    record = options.record_frames.resolve() if options.record_frames else None
    smoke(options.binary.resolve(strict=True), options.atelier, options.expect_panel, options.persona,
          options.walk, record, options.utterance)
