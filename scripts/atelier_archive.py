"""Pack or restore the local runtime Atelier assets."""

import argparse
import hashlib
import shutil
import stat
import sys
import tempfile
import zipfile
from pathlib import Path
from time import sleep


ROOT = Path(__file__).resolve().parents[1]
PACKS = ROOT / "web" / "atelier" / "packs"
ARCHIVE = ROOT / "assets" / "companion-atelier.zip"
CATALOG = "catalogs.json"
ASSET_SUFFIXES = {".json", ".md", ".png", ".webp"}
LFS_POINTER_PREFIX = b"version https://git-lfs.github.com/spec/v1"
ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)
WINDOWS_DEVICES = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"} | {
    f"{prefix}{digit}" for prefix in ("COM", "LPT") for digit in "123456789¹²³"
}


def asset_parts(name):
    parts = name.split("/")
    for part in parts:
        if (not part or part.startswith(".") or part.endswith((".", " "))
                or any(char in '\\:%?#<>"|*' or ord(char) < 32 for char in part)
                or part.split(".", 1)[0].upper() in WINDOWS_DEVICES):
            raise ValueError(f"Invalid Atelier asset path: {name!r}")
    if Path(parts[-1]).suffix.lower() not in ASSET_SUFFIXES:
        raise ValueError(f"Unexpected Atelier asset type: {name!r}")
    return parts


def validate_tree(names):
    """Reject duplicate paths, casing conflicts, and file/directory conflicts."""
    paths = {}
    for name in names:
        parts = asset_parts(name)
        for count in range(1, len(parts) + 1):
            path = "/".join(parts[:count])
            is_file = count == len(parts)
            key = path.casefold()
            previous = paths.get(key)
            if previous is not None and (is_file or previous != (path, False)):
                raise ValueError(f"Conflicting Atelier asset path: {path!r}")
            paths[key] = (path, is_file)
    if paths.get(CATALOG) != (CATALOG, True):
        raise ValueError(f"The Atelier pack must contain {CATALOG} at its root.")


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def archive_members(source):
    members = source.infolist()
    for member in members:
        mode = (member.external_attr >> 16) & 0xFFFF
        if member.is_dir() or stat.S_IFMT(mode) not in (0, stat.S_IFREG):
            raise ValueError(f"Unsupported Atelier ZIP entry: {member.orig_filename!r}")
    validate_tree(member.orig_filename for member in members)
    return {member.orig_filename: member for member in members}


def local_assets(packs):
    def raise_error(error):
        raise error

    files = []
    for directory, children, names in packs.walk(on_error=raise_error):
        children[:] = [name for name in children if not name.startswith(".")]
        for name in children + names:
            if name.startswith("."):
                continue
            path = directory / name
            if path.is_symlink() or path.is_junction():
                raise ValueError(f"An Atelier asset cannot be a symbolic link: {path}")
        for name in names:
            if not name.startswith("."):
                path = directory / name
                if not path.is_file():
                    raise ValueError(f"An Atelier asset must be a regular file: {path}")
                files.append(path.relative_to(packs).as_posix())
    return sorted(files)


def pack(packs, archive):
    if not packs.is_dir():
        raise ValueError(f"Atelier assets are missing: {packs}")
    if archive.resolve().is_relative_to(packs.resolve()):
        raise ValueError("The ZIP must be outside the unpacked Atelier directory.")
    names = local_assets(packs)
    validate_tree(names)
    archive.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".atelier-pack-", dir=archive.parent) as temp:
        candidate = Path(temp) / archive.name
        # Images are already compressed. Stored entries keep the ZIP repeatable
        # across platforms and independent of the installed compression library.
        with zipfile.ZipFile(candidate, "w", compression=zipfile.ZIP_STORED) as output:
            for name in names:
                info = zipfile.ZipInfo(name, ZIP_TIMESTAMP)
                info.create_system = 3
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                info.file_size = (packs / name).stat().st_size
                with (packs / name).open("rb") as source, output.open(info, "w") as member:
                    shutil.copyfileobj(source, member)
        digest = sha256(candidate)
        if not (archive.is_file() and archive.stat().st_size == candidate.stat().st_size
                and sha256(archive) == digest):
            candidate.replace(archive)
    print(f"Atelier ZIP: {archive} ({len(names)} files, SHA-256 {digest})")


def publish_restored_pack(candidate, packs):
    for attempt in range(6):
        try:
            candidate.rename(packs)
            return
        except OSError as error:
            # Another invocation may have completed while this ZIP was read.
            if (packs / CATALOG).is_file():
                return
            if (attempt == 5 or packs.exists() or packs.is_symlink()
                    or getattr(error, "winerror", None) not in (5, 32, 33)):
                raise
            # Windows scanners sometimes keep a just-written file open briefly.
            sleep(0.05)


def restore(packs, archive):
    local = (packs / CATALOG).is_file()
    if not local and (packs.exists() or packs.is_symlink()):
        raise ValueError(f"Local Atelier directory has no {CATALOG}: {packs}. Move it aside before restoring.")
    if not archive.is_file():
        if local:
            print("Atelier: using local assets. The release ZIP is unavailable for comparison.", file=sys.stderr)
            return
        raise ValueError(f"Missing Atelier ZIP: {archive}. Obtain it with git lfs pull.")
    with archive.open("rb") as stream:
        if stream.read(len(LFS_POINTER_PREFIX)) == LFS_POINTER_PREFIX:
            if local:
                print("Atelier: using local assets. Run git lfs pull to retrieve the release ZIP.", file=sys.stderr)
                return
            raise ValueError(f"Atelier ZIP is a Git LFS pointer: {archive}. Run git lfs pull.")

    with zipfile.ZipFile(archive) as source:
        members = archive_members(source)
        if local:
            names = set(local_assets(packs))
            different = names != members.keys() or any(
                (packs / name).stat().st_size != member.file_size
                or (Path(name).suffix == ".json" and (packs / name).read_bytes() != source.read(member))
                for name, member in members.items()
            )
            if different:
                print("Atelier: local assets differ from the release ZIP. The local directory was preserved.", file=sys.stderr)
            return
        packs.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".atelier-restore-", dir=packs.parent) as temp:
            candidate = Path(temp) / "packs"
            for name, member in members.items():
                path = candidate / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with source.open(member) as content, path.open("xb") as target:
                    shutil.copyfileobj(content, target)
            publish_restored_pack(candidate, packs)
    print(f"Restored Atelier assets: {packs} ({len(members)} files)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("pack", "restore"):
        action = commands.add_parser(command)
        action.add_argument("--archive", type=Path, default=ARCHIVE)
        action.add_argument("--packs", type=Path, default=PACKS)
    args = parser.parse_args()
    try:
        if args.command == "pack":
            pack(args.packs, args.archive)
        else:
            restore(args.packs, args.archive)
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        parser.exit(1, f"Atelier: {error}\n")


if __name__ == "__main__":
    main()
