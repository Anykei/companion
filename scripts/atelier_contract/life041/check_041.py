"""Read-only preflight for CL-041.1. Use Python 3.12 from Companion Lab.
This is not a production importer, a motion-quality test or native approval.
"""
import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
import re
import sys
from collections import Counter

DEFS = Path(__file__).resolve().parent / "contract"
PREFIX = "runtime/web/atelier/packs/storm/looks/"
FIELDS = ("action", "variant", "phase")
ID = re.compile(r"[a-z][a-z0-9_.-]{0,63}")
RESERVED = {"CON", "PRN", "AUX", "NUL"} | {k + str(i) for k in ("COM", "LPT") for i in range(1, 10)}


def need(ok, what):
    if not ok:
        raise ValueError(what)


def unique(items):
    result = {}
    for key, value in items:
        need(key not in result, "duplicate JSON key " + key)
        result[key] = value
    return result


def read(path):
    def invalid(x):
        raise ValueError(x)
    return json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique, parse_constant=invalid)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def files(root):
    need(root.is_dir(), f"missing directory {root}")
    result = {}
    seen = set()
    for path in root.rglob("*"):
        rel = path.relative_to(root).as_posix()
        need(not path.is_symlink() and not path.is_junction(), "link " + rel)
        need(rel.casefold() not in seen, "case conflict " + rel)
        seen.add(rel.casefold())
        if path.is_file():
            result[rel] = path
    return result


def base(packs, reg):
    hashes = read(DEFS / "base-files.json")
    tree = files(packs)
    need(set(tree) == set(hashes), f"not the clean R3 pack: missing {sorted(hashes.keys()-tree.keys())[:3]}, extra {sorted(tree.keys()-hashes.keys())[:3]}")
    for path, ref in hashes.items():
        need(digest(tree[path]) == ref, "wrong base bytes " + path)
    need(len(reg["rows"]) == len(set(r["key"] for r in reg["rows"])) == 102, "registry length")
    need(Counter(r["batch"] for r in reg["rows"]) == dict(L1=14, L2=28, L3=54, W=6), "batch count")
    for scope, ref in reg["joins"].items():
        look = scope.split("/")[0]
        need(hashes["storm/looks/" + look + "/" + ref["path"]] == ref["sha256"], "base join " + scope)
    for row in reg["rows"]:
        v = reg["views"][row["lookId"] + "/" + row["view"]]
        need(("/".join(row[k] for k in FIELDS) in v["existing"]) == (row["batch"] == "W"), row["key"])
    print("BASE OK", reg["base"], len(tree), "files;", len(reg["joins"]), "joins")
    return tree


def verify_list(tree):
    observed = {}
    for line in tree["SHA256SUMS"].read_text(encoding="utf-8-sig").splitlines():
        m = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        need(m, "bad SHA256SUMS record")
        sha, name = m.groups()
        need(name in tree and name not in observed, "missing or repeated " + name)
        observed[name] = sha
    need(observed.keys() == tree.keys() - {"SHA256SUMS"}, "checksum coverage")
    for name in observed:
        need(observed[name] == digest(tree[name]), "bad checksum " + name)


def point(p, size):
    return isinstance(p, list) and len(p) == 2 and all(
        type(q) in (float, int) and math.isfinite(q) and 0 <= q < n for q, n in zip(p, size))


def geometry(g, size):
    a, zones = g["anchors"], g["zones"]
    need({"base", "face", "fx", "grip", "speech"} <= a.keys(), "missing required anchors")
    need(all(ID.fullmatch(k) and point(p, size) for k, p in a.items()), "bad anchor")
    need(0 < len(zones) <= 80, "bad zone count")
    for z in zones:
        need(ID.fullmatch(z["id"]) and 3 <= len(z["polygon"]) <= 100 and
             all(point(p, size) for p in z["polygon"]), "bad zone")


def mapclips(v):
    result = {}
    for c in v["clips"]:
        key = "/".join(c[k] for k in FIELDS)
        need(key not in result, "duplicate clip " + key)
        result[key] = c
    return result


def inventory(t, reg, batches):
    verify_list(t)
    need(t["qa/base.sha"].read_text(encoding="utf-8-sig").strip() == reg["base"], "wrong commit")
    need(t["qa/changes.md"].read_text(encoding="utf-8-sig").strip(), "empty changes")
    selected = {r["key"]: r for r in reg["rows"] if r["batch"] in batches}
    seen = set()
    with t["qa/worklist.csv"].open(encoding="utf-8-sig", newline="") as stream:
        for record in csv.DictReader(stream, delimiter=";"):
            key = "/".join(record[x] for x in ("lookId", "view", *FIELDS))
            need(key not in seen and key in selected, "unlisted or repeated " + key)
            row = selected[key]
            need(row["batch"] == record["Партия"] and all(row[x] == record[x] for x in ("from", "to", "direction", "key")), key)
            seen.add(key)
    need(seen == selected.keys(), "worklist must cover exactly the selected batches")
    cues = read(t["qa/cues.json"])
    need(isinstance(cues, dict) and cues.keys() == {k for k, r in selected.items() if r["op"] == "add"}, "wrong cues keys")
    return selected, cues


def validate_clip(clip, row, reg, path_for, cue):
    from PIL import Image, ImageChops
    key, look, view = row["key"], row["lookId"], row["view"]
    size = reg["views"][look + "/" + view]["size"]
    need(all(clip.get(k) == row[k] for k in (*FIELDS, "from", "to", "direction")), "wrong fields")
    need(clip["source"]["type"] == "frames", "frames required")
    frames, timeline = clip["source"]["frames"], clip["geometry"]
    need(1 <= len(frames) == len(timeline) <= 2000, "geometry for each exposure required")
    if row["batch"] == "W":
        need(clip.get("motionSampling") == "frame" and clip.get("motion"), "missing motion")
        ref = None
    else:
        ref = reg["joins"][row["join"]]
        need(frames[0][0] == ref["path"] == frames[-1][0], "wrong joint PNG")
        need("motion" not in clip and "motionSampling" not in clip, "life cannot translate")
    t, starts, first = 0, [], None
    initial = None
    for i, (name, ms) in enumerate(frames):
        need(type(ms) is int and 0 < ms <= 120000, "duration")
        need(isinstance(name, str) and name.startswith(view + "/") and name.endswith(".png"), "wrong view/image")
        path = path_for(look, name)
        g = timeline[i]
        need(type(g["atMs"]) is int and g["atMs"] == t, "atMs not at frame start")
        geometry(g, size)
        if ref:
            if i in (0, len(frames) - 1):
                need(all(g[k] == ref[k] for k in ("anchors", "zones")), "endpoint geometry")
            for anchor in (("base", "seat") if row["from"].startswith("edge_") else ("base",)):
                need(g["anchors"].get(anchor) == ref["anchors"][anchor], "drifting " + anchor)
        with Image.open(path) as image:
            need(image.format == "PNG" and list(image.size) == size and image.mode == "RGBA" and not getattr(image, "is_animated", False), "PNG RGBA or size " + name)
            need(image.getchannel("A").getextrema()[0] == 0 and image.getchannel("A").getextrema()[1] > 0, "alpha " + name)
            if ref and first is None:
                visual = image.convert("RGBa")
                if i == 0:
                    initial = visual
                elif any(hi for lo, hi in ImageChops.difference(initial.convert("RGBA"), visual.convert("RGBA")).getextrema()):
                    first = t
        starts.append(t)
        t += ms
    if ref:
        low, high = row["rangeMs"]
        need(low <= t <= high, "duration outside registry")
        safe = clip["safeMs"]
        need(isinstance(safe, list) and all(type(x) is int for x in safe) and
             sorted(set(safe)) == safe and safe[0] == 0 and safe[-1] == starts[-1] and set(safe) <= set(starts), "safeMs")
        need(isinstance(cue, dict) and set(cue) == {"firstMs", "apexMs", "releaseMs"}, "cue fields")
        f, a, r = (cue[k] for k in ("firstMs", "apexMs", "releaseMs"))
        need(all(type(x) is int and x in starts for x in (f, a, r)) and
             first == f and 0 < f <= 130 and f <= a < r <= starts[-1], "firstMs, apexMs or releaseMs")


def delivery(path, reg, base_tree, batches):
    tree = files(path)
    chosen, cues = inventory(tree, reg, batches)
    wanted = set()
    allowed_looks = {r["lookId"] for r in chosen.values()}
    def resolve(look, name):
        old = "storm/looks/" + look + "/" + name
        if old in base_tree:
            return base_tree[old]
        need(re.fullmatch(r"(?:head|torso|full)/life041/(?:[a-z0-9_-]+/)*[a-z0-9_-]+\.png", name)
             and not any(p.split(".")[0].upper() in RESERVED for p in name.split("/")), "path " + name)
        full = PREFIX + look + "/" + name
        wanted.add(full)
        return tree[full]
    for look in allowed_looks:
        old = read(base_tree["storm/looks/" + look + "/manifest.json"])
        name = PREFIX + look + "/manifest.json"
        wanted.add(name)
        new = read(tree[name])
        need({k:v for k,v in old.items() if k != "views"} == {k:v for k,v in new.items() if k != "views"}, "root " + look)
        need(new["views"].keys() == old["views"].keys(), "changed views")
        for view, old_view in old["views"].items():
            current = new["views"][view]
            need({k:v for k,v in current.items() if k != "clips"} == {k:v for k,v in old_view.items() if k != "clips"}, "changed view " + view)
            prev, nxt = mapclips(old_view), mapclips(current)
            prefix = look + "/" + view + "/"
            permitted = {key[len(prefix):] for key in chosen if key.startswith(prefix)}
            need(nxt.keys() == prev.keys() | permitted, "key set " + prefix)
            need([k for k in nxt if k in prev] == list(prev), "old key order " + prefix)
            for k, clip in nxt.items():
                key = prefix + k
                if k not in permitted:
                    need(clip == prev[k], "modified unrelated " + key)
                    continue
                try:
                    validate_clip(clip, chosen[key], reg, resolve, cues.get(key))
                except Exception as exc:
                    raise ValueError(f"{key}: {exc}") from exc
    need(all(x in wanted or x.startswith("qa/") or x == "SHA256SUMS" for x in tree), "unexpected file")
    print("PREFLIGHT OK", sorted(batches), len(chosen), "rows. Visual, walk, import and native tests still required.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--delivery", type=Path)
    parser.add_argument("--batches", help="L1, L2, L3 or W. Join complete batches with a comma.")
    args = parser.parse_args()
    reg = read(DEFS / "registry.json")
    packs = args.repo / "web/atelier/packs"
    need(bool(args.delivery) == bool(args.batches), "supply both --delivery and --batches")
    snapshot = base(packs, reg)
    if args.delivery:
        batches = set(args.batches.split(","))
        need(batches and batches <= {"L1", "L2", "L3", "W"}, "unknown batch")
        delivery(args.delivery, reg, snapshot, batches)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"FAIL: {exc}")

