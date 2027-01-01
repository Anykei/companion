"""Verify Atelier pack files and build the shared runtime dimension index."""

import argparse
import json
import os
from pathlib import Path, PurePosixPath

from PIL import Image, ImageSequence

if __package__:
    from .atelier_contract.life041 import resources as life041
else:
    from atelier_contract.life041 import resources as life041


ROOT = Path(__file__).resolve().parents[1] / "web" / "atelier" / "packs"
INDEX = "catalogs.json"
IMAGE_FORMATS = {".png": "PNG", ".webp": "WEBP"}
WINDOWS_DEVICES = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"} | {
    f"{prefix}{digit}" for prefix in ("COM", "LPT") for digit in "123456789¹²³"
}


def unique_fields(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"duplicate JSON field {key!r}")
        obj[key] = value
    return obj


def invalid_number(value):
    raise ValueError(f"invalid JSON number {value!r}")


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields,
                          parse_constant=invalid_number)
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error


def relative_path(value):
    if not isinstance(value, str) or not value or any(char in value for char in '\\:%?#<>"|*'):
        raise ValueError(f"invalid local asset path {value!r}")
    path = PurePosixPath(value)
    if path.is_absolute() or path.as_posix() != value or ".." in path.parts or not path.parts:
        raise ValueError(f"invalid local asset path {value!r}")
    if any(part.endswith((".", " ")) or part.split(".", 1)[0].rstrip().upper() in WINDOWS_DEVICES
           or any(ord(char) < 32 for char in part) for part in path.parts):
        raise ValueError(f"nonportable local asset path {value!r}")
    return path


def tree_files(root):
    if not root.is_dir() or root.is_symlink() or root.is_junction():
        raise ValueError(f"{root}: expected a real pack directory")
    files, seen = {}, set()
    for directory, folders, names in os.walk(root, followlinks=False):
        for name in (*folders, *names):
            path = Path(directory) / name
            relation = relative_path(path.relative_to(root).as_posix()).as_posix()
            folded = relation.casefold()
            if folded in seen:
                raise ValueError(f"{relation}: collides with another path by case")
            seen.add(folded)
            if path.is_symlink() or path.is_junction():
                raise ValueError(f"{relation}: links are not allowed in packs")
            if not (path.is_dir() or path.is_file()):
                raise ValueError(f"{relation}: not a local file or directory")
            if path.is_file():
                files[relation] = path
    return dict(sorted(files.items()))


def asset_size(path, kind):
    with Image.open(path, formats=(kind,)) as image:
        alpha_extents = []
        for frame in ImageSequence.Iterator(image):
            frame.load()
            if frame.mode != "RGBA" or frame.size != image.size:
                raise ValueError(f"{path}: each frame must be RGBA on the same canvas")
            alpha_extents.append(frame.getchannel("A").getextrema())
        if min(low for low, _ in alpha_extents) == 255 or max(high for _, high in alpha_extents) == 0:
            raise ValueError(f"{path}: expected visible artwork on a transparent canvas")
        return list(image.size)


def source_images(source):
    if source["type"] == "frames":
        for path, _ in source["frames"]:
            yield path
    elif source["type"] in ("atlas", "webp"):
        yield source["file"]


def manifest_references(doc):
    if not isinstance(doc, dict):
        raise ValueError("the manifest must be a JSON object")
    for view in doc["views"].values():
        yield view["still"]
        for clip in view.get("clips", []):
            yield from source_images(clip["source"])
    for effect in doc.get("effects", []):
        yield from source_images(effect["source"])


def build_index(root):
    files = tree_files(root)
    documents, assets, catalogs = {}, {}, []
    for name, file in files.items():
        extension = file.suffix.lower()
        if name != INDEX and extension == ".json":
            documents[name] = read_json(file)
            if name.count("/") == 1 and file.name == "catalog.json":
                catalogs.append(name)
        elif extension in IMAGE_FORMATS:
            assets[name] = asset_size(file, IMAGE_FORMATS[extension])
    for catalog in catalogs:
        directory = PurePosixPath(catalog).parent
        try:
            looks = documents[catalog]["looks"]
            for look in looks:
                manifest = directory / relative_path(look["manifest"])
                if manifest.as_posix() not in documents:
                    raise ValueError(f"manifest path not found with exact case: {manifest}")
                for item in manifest_references(documents[manifest.as_posix()]):
                    asset = manifest.parent / relative_path(item)
                    if asset.as_posix() not in assets:
                        raise ValueError(f"image path not found with exact case: {asset}")
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"{catalog}: {error}") from error
    index = {"schemaVersion": 1, "catalogs": catalogs, "assets": assets}
    if life041.RESOURCE in files:
        try:
            life041.inspect_resource(root, documents)
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"{life041.RESOURCE}: {error}") from error
        index["life041"] = life041.RESOURCE
    return index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="regenerate the index after validation")
    args = parser.parse_args()
    path = ROOT / INDEX
    try:
        index = build_index(ROOT)
        if args.write:
            path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n",
                            encoding="utf-8", newline="\n")
        elif read_json(path) != index:
            raise ValueError(f"{path}: index is out of sync. Run this script with --write.")
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    print(f"Atelier: {len(index['catalogs'])} catalogs, {len(index['assets'])} validated images")


if __name__ == "__main__":
    main()
