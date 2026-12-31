"""Reproduce the Atelier runtime assets from the two Companion 2D archives."""

from __future__ import annotations

import argparse
import io
import itertools
import json
import tempfile
import zipfile
from pathlib import Path

from PIL import Image, ImageChops


ATELIER = Path(__file__).resolve().parents[1] / "web" / "atelier"
ASSETS = "Companion_2D"
ATLASES = "Companion_2D_Atlases"
EXISTING_LOOKS = ("nika", "rin", "mira", "yoruichi", "storm")
NEW_LOOKS = ("yoruichi_cat", "blair", "blair_cat")
TORSO_SIZE = (576, 512)
ATLAS_SIZE = (3456, 2048)
MAX_ENTRY_SIZE = 32 * 1024**2

# Frame names match the torso manifests. Timings match assets.js.
CLIPS = {
    "idle": (("idle_0", "idle_1", "idle_0", "idle_1"), (5000, 958, 4000, 1000)),
    "wave": (("wave_0", "wave_1", "wave_2"), (450, 480, 725)),
    "think": (("think_0", "think_1", "think_2"), (750, 850, 910)),
    "talk": (("talk_0", "idle_0") * 4, (265, 265, 265, 264, 264, 264, 264, 264)),
    "point": (("point_0", "point_1", "point_2"), (520, 800, 800)),
    "joy": (("joy_0", "joy_1", "joy_2"), (480, 540, 800)),
    "shy": (("shy_0", "shy_1", "shy_2"), (630, 800, 1000)),
}


def read_member(archive: zipfile.ZipFile, name: str) -> bytes:
    entry = archive.getinfo(name)
    if not 0 < entry.file_size <= MAX_ENTRY_SIZE:
        raise ValueError(f"Unexpected size for {name}")
    return archive.read(entry)


def read_png(data: bytes, expected_size: tuple[int, int]) -> Image.Image:
    image = Image.open(io.BytesIO(data))
    if image.format != "PNG" or image.mode != "RGBA" or image.size != expected_size:
        image.close()
        raise ValueError(f"Expected RGBA PNG of size {expected_size}")
    return image


def same_visible_pixels(reference: Image.Image, candidate: Image.Image) -> bool:
    """Compare every alpha and every RGB channel wherever alpha is nonzero."""
    if candidate.size != reference.size or candidate.mode != "RGBA":
        return False
    alpha = reference.getchannel("A")
    if ImageChops.difference(alpha, candidate.getchannel("A")).getbbox():
        return False
    difference = ImageChops.difference(reference, candidate)
    mask = alpha.point([0] + [255] * 255)
    return all(
        ImageChops.multiply(difference.getchannel(channel), mask).getbbox() is None
        for channel in "RGB"
    )


def torso_frames(
    atlases: zipfile.ZipFile, assets: zipfile.ZipFile, look: str
) -> tuple[dict[str, Image.Image], bytes]:
    stem = f"{ATLASES}/{look}/torso"
    metadata = json.loads(read_member(atlases, f"{stem}.json"))
    if (
        metadata["id"], metadata["view"], metadata["image"], metadata["origin"],
        metadata["units"], metadata["width"], metadata["height"]
    ) != (look, "torso", "torso.png", "top-left", "px", *ATLAS_SIZE):
        raise ValueError(f"Unexpected torso atlas metadata for {look}")

    frames: dict[str, Image.Image] = {}
    still = b""
    names = sorted(set(itertools.chain.from_iterable(names for names, _ in CLIPS.values())))
    with read_png(read_member(atlases, f"{stem}.png"), ATLAS_SIZE) as sheet:
        for name in names:
            frame = metadata["frames"][name]
            x, y, width, height = (frame[key] for key in ("x", "y", "w", "h"))
            if (
                (width, height) != TORSO_SIZE
                or not 0 <= x <= sheet.width - width
                or not 0 <= y <= sheet.height - height
            ):
                raise ValueError(f"Torso frame outside atlas: {look}/{name}")
            crop = sheet.crop((x, y, x + width, y + height))
            min_alpha, max_alpha = crop.getchannel("A").getextrema()
            if min_alpha != 0 or max_alpha == 0:
                raise ValueError(f"Missing sprite transparency or content: {look}/{name}")
            standalone = read_member(assets, f"{ASSETS}/{look}/torso/{name}.png")
            with read_png(standalone, TORSO_SIZE) as source:
                if not same_visible_pixels(source, crop):
                    raise ValueError(f"Atlas and standalone frame differ: {look}/{name}")
            if name == "idle_0":
                still = standalone
            frames[name] = crop
    return frames, still


def webp_clip(frames: list[Image.Image], durations: tuple[int, ...], name: str) -> bytes:
    encoded = io.BytesIO()
    frames[0].save(
        encoded, format="WEBP", save_all=True, append_images=frames[1:],
        duration=durations, loop=0, lossless=True, quality=100, method=4,
        background=(0, 0, 0, 0),
    )
    with Image.open(encoded) as image:
        if image.n_frames != len(frames) or image.info["loop"] != 0:
            raise ValueError(f"Unexpected WebP sequence: {name}")
        for index, (frame, duration) in enumerate(zip(frames, durations, strict=True)):
            image.seek(index)
            image.load()
            if image.info["duration"] != duration or not same_visible_pixels(frame, image):
                raise ValueError(f"WebP frame timing or pixels changed: {name}/{index}")
    return encoded.getvalue()


def runtime_assets(
    atlases: zipfile.ZipFile, assets: zipfile.ZipFile
) -> dict[Path, bytes]:
    for archive in (atlases, assets):
        if len(set(archive.namelist())) != len(archive.infolist()):
            raise ValueError(f"Duplicate paths in {Path(archive.filename).name}")

    output: dict[Path, bytes] = {}
    for look in (*EXISTING_LOOKS, *NEW_LOOKS):
        portrait = look if look.endswith("_cat") else f"{look}_human"
        output[Path("art", f"{portrait}.png")] = read_member(
            assets, f"{ASSETS}/{look}/full/original.png"
        )
    for look in EXISTING_LOOKS:
        output[Path("stills", f"{look}.png")] = read_member(
            assets, f"{ASSETS}/{look}/torso/idle_0.png"
        )
        for clip in CLIPS:
            output[Path("actions", look, f"{clip}.webp")] = read_member(
                assets, f"{ASSETS}/{look}/torso/clips/{clip}.webp"
            )
    for look in NEW_LOOKS:
        frames, still = torso_frames(atlases, assets, look)
        output[Path("stills", f"{look}.png")] = still
        for clip, (names, durations) in CLIPS.items():
            path = Path("actions", look, f"{clip}.webp")
            output[path] = webp_clip([frames[name] for name in names], durations, path.as_posix())
    for effect in ("dots", "sweat"):
        output[Path("fx", f"{effect}.webp")] = read_member(
            assets, f"{ASSETS}/fx/{effect}.webp"
        )
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("atlases", type=Path, help="Companion_2D_Atlases.zip")
    parser.add_argument("assets", type=Path, help="Companion_2D_Assets.zip")
    parser.add_argument("--check", action="store_true", help="Verify without writing files")
    args = parser.parse_args()

    try:
        with zipfile.ZipFile(args.atlases) as atlases, zipfile.ZipFile(args.assets) as assets:
            output = runtime_assets(atlases, assets)
        changed = 0
        for relative, data in output.items():
            path = ATELIER / relative
            if path.is_file() and path.read_bytes() == data:
                continue
            changed += 1
            if args.check:
                print(f"Missing or different: {relative.as_posix()}")
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=path.parent) as staging:
                staged = Path(staging, path.name)
                staged.write_bytes(data)
                staged.replace(path)
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as error:
        parser.exit(1, f"{error}\n")
    print(f"{len(output)} assets verified. {changed} {'differ' if args.check else 'updated'}.")
    return int(args.check and changed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
