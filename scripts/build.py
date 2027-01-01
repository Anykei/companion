"""Build and verify development or release packages on the target OS."""

import argparse
import hashlib
import json
import os
import platform
import plistlib
import shutil
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "desktop"
TAURI = DESKTOP / "src-tauri"
ARTIFACTS = ROOT / "artifacts"
RUST = "1.94.1"
TARGETS = {
    ("Windows", "x86_64"): ("x86_64-pc-windows-msvc", "windows-x64"),
    ("Linux", "x86_64"): ("x86_64-unknown-linux-gnu", "linux-x86_64"),
    ("Darwin", "aarch64"): ("aarch64-apple-darwin", "macos-arm64"),
    ("Darwin", "x86_64"): ("x86_64-apple-darwin", "macos-intel-x86_64"),
}
NPM = "npm.cmd" if sys.platform == "win32" else "npm"
EXE = ".exe" if sys.platform == "win32" else ""


def run(*arguments, cwd=ROOT, env=None):
    subprocess.run(arguments, cwd=cwd, env=env, check=True)


def checked_target(requested):
    system, arch = platform.system(), platform.machine().lower()
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(arch, arch)
    native = TARGETS.get((system, arch))
    if native is None or requested not in (None, native[0]):
        raise SystemExit(f"Build requires a native Python 3.12 for the target. Detected {system} {arch}.")
    return native


def architecture(path):
    with path.open("rb") as binary:
        header = binary.read(64)
        if header.startswith(b"MZ"):
            binary.seek(struct.unpack_from("<I", header, 60)[0])
            signature, machine = struct.unpack("<4sH", binary.read(6))
            if signature == b"PE\0\0" and machine == 0x8664:
                return "x86_64"
        elif header.startswith(b"\x7fELF") and header[4:6] == b"\x02\x01":
            if struct.unpack_from("<H", header, 18)[0] == 62:
                return "x86_64"
        elif platform.system() == "Darwin":
            result = subprocess.check_output(("lipo", "-archs", path), text=True).strip()
            return {"arm64": "aarch64"}.get(result, result)
    raise SystemExit(f"Unknown executable format or architecture in {path}.")


def require_arch(path, expected):
    actual = architecture(path)
    if actual != expected:
        raise SystemExit(f"{path} has architecture {actual}, expected {expected}.")


def sidecar_path(target, name="companion-service"):
    return TAURI / "binaries" / f"{name}-{target}{EXE}"


def verify_sidecar(binary, arch):
    from PyInstaller.archive.readers import CArchiveReader

    require_arch(binary, arch)
    archive = CArchiveReader(binary)
    libraries = [name for name, metadata in archive.toc.items() if metadata[-1] == "b"
                 and (Path(name).name.startswith("libpython3.12") or Path(name).name in {"Python", "python312.dll"})]
    if not libraries:
        raise SystemExit(f"Could not locate the bundled Python 3.12 runtime in {binary}.")
    with tempfile.TemporaryDirectory(prefix="companion-runtime-") as temporary:
        for name in libraries:
            library = Path(temporary) / Path(name).name
            library.write_bytes(archive.extract(name))
            require_arch(library, arch)


def build_sidecars(target):
    arch = target.split("-", 1)[0]
    build = ARTIFACTS / "sidecars" / target
    build.mkdir(parents=True, exist_ok=True)
    env = os.environ | {"PYINSTALLER_CONFIG_DIR": str(build / "cache")}
    path = sidecar_path(target)
    path.parent.mkdir(parents=True, exist_ok=True)
    run(sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--console",
        "--name", path.stem, "--distpath", build, "--workpath", build / "work", "--specpath", build,
        "--add-data", f"{ROOT / 'characters.json'}:.",
        "--add-data", f"{ROOT / 'persona' / 'rules.json'}:persona",
        "--add-data", f"{ROOT / 'persona' / 'dispositions.json'}:persona",
        "--add-data", f"{ROOT / 'persona' / 'presets'}:persona/presets",
        "--collect-submodules", "uvicorn", ROOT / "app.py", env=env)
    built = build / path.name
    verify_sidecar(built, arch)
    shutil.copy2(built, path)
    if platform.system() == "Darwin":
        helper = sidecar_path(target, "companion-capture")
        swift_arch = "arm64" if arch == "aarch64" else arch
        run("xcrun", "swiftc", "-parse-as-library", "-O", "-target", f"{swift_arch}-apple-macosx14.0",
            TAURI / "native" / "CompanionCapture.swift", "-o", helper)
        require_arch(helper, arch)


def cargo_env(target):
    env = os.environ.copy()
    env.setdefault("RUSTUP_TOOLCHAIN", f"{RUST}-{target}")
    build_dir = Path(env.get("CARGO_TARGET_DIR", TAURI / "target")).resolve()
    env["CARGO_TARGET_DIR"] = str(build_dir)
    return env, build_dir


def test_source(target):
    with tempfile.TemporaryDirectory(prefix="companion-tests-") as temporary:
        env = os.environ | {"COMPANION_DATA_DIR": temporary}
        env.pop("COMPANION_TEST_BINARY", None)
        run(sys.executable, "-m", "unittest", "-v", env=env)
    run(NPM, "test", cwd=DESKTOP)
    run(NPM, "run", "build", cwd=DESKTOP)
    env, _ = cargo_env(target)
    run("cargo", "test", "--locked", "--target", target, cwd=TAURI, env=env)


def one(path, pattern):
    found = sorted(path.rglob(pattern))
    if len(found) != 1:
        raise SystemExit(f"Expected one {pattern} in {path}, found {len(found)}.")
    return found[0]


def windows_unpack(installer, directory):
    installed = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "7-Zip" / "7z.exe"
    executable = shutil.which("7z") or (installed if installed.is_file() else None)
    if executable is None:
        raise SystemExit("Install 7-Zip to verify the service inside the NSIS package.")
    run(executable, "x", "-y", f"-o{directory}", installer)


def check_executables(directory, main, arch):
    require_arch(main, arch)
    executable = one(directory, "companion-service" + EXE)
    verify_sidecar(executable, arch)
    env = os.environ | {"COMPANION_TEST_BINARY": str(executable)}
    run(sys.executable, "-m", "unittest", "-v", "tests.test_desktop", env=env)


def appimage_file(bundle, version):
    return one(bundle / "appimage", f"*_{version}_amd64.AppImage")


def check_package(bundle, arch, directory, appimage, version):
    system = platform.system()
    if system == "Windows":
        windows_unpack(one(bundle / "nsis", f"*_{version}_x64-setup.exe"), directory)
        main = one(directory, "companion-lab.exe")
    elif system == "Linux":
        deb = directory / "deb"
        run("dpkg-deb", "-x", one(bundle / "deb", f"*_{version}_amd64.deb"), deb)
        check_executables(deb, one(deb, "companion-lab"), arch)
        if appimage:
            run(appimage_file(bundle, version), "--appimage-extract", cwd=directory)
            image = directory / "squashfs-root"
            check_executables(image, one(image, "companion-lab"), arch)
        return
    else:
        directory = one(bundle / "macos", "*.app")
        contents = directory / "Contents"
        with (contents / "Info.plist").open("rb") as metadata:
            executable = plistlib.load(metadata)["CFBundleExecutable"]
        main = contents / "MacOS" / executable
        require_arch(one(contents / "MacOS", "companion-capture"), arch)
    check_executables(directory, main, arch)


def signature(path):
    if platform.system() == "Windows":
        env = os.environ | {"COMPANION_PROBE_FILE": str(path)}
        result = subprocess.check_output(("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
            "(Get-AuthenticodeSignature -LiteralPath $env:COMPANION_PROBE_FILE).Status.ToString()"), text=True, env=env)
        return result.strip()
    if platform.system() == "Darwin":
        result = subprocess.run(("codesign", "-dv", "--verbose=3", path), capture_output=True, text=True, check=False)
        if result.returncode:
            return "unsigned"
        return "ad hoc" if "Signature=adhoc" in result.stderr else "identity signature present"
    return "unsigned test build"


def collect(bundle, target, label, appimage, version):
    prefix = f"Companion_Lab_{version}_{label}"
    output = ARTIFACTS / "release" / target
    output.mkdir(parents=True, exist_ok=True)
    system = platform.system()
    if system == "Windows":
        artifacts = [(one(bundle / "nsis", f"*_{version}_x64-setup.exe"), output / f"{prefix}-setup.exe")]
    elif system == "Linux":
        artifacts = [(one(bundle / "deb", f"*_{version}_amd64.deb"), output / f"{prefix}.deb")]
        if appimage:
            artifacts.append((appimage_file(bundle, version), output / f"{prefix}.AppImage"))
    else:
        artifacts = [(one(bundle / "dmg", f"*_{version}_*.dmg"), output / f"{prefix}.dmg"),
                     (one(bundle / "macos", "*.app"), output / f"{prefix}.app.zip")]
    records = []
    for source, destination in artifacts:
        if source.is_dir():
            destination.unlink(missing_ok=True)
            run("ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", source, destination)
        else:
            shutil.copy2(source, destination)
        with destination.open("rb") as file:
            checksum = hashlib.file_digest(file, "sha256").hexdigest()
        records.append({"file": destination.name, "sha256": checksum, "signature": signature(source)})
    (output / "SHA256SUMS").write_text("".join(f"{item['sha256']}  {item['file']}\n" for item in records), encoding="utf-8")
    report = {"target": target, "platform": platform.platform(), "python": platform.python_version(),
              "rust": RUST, "built_at_utc": datetime.now(timezone.utc).isoformat(), "packages": records,
              "packaged_service_integration": "passed", "graphical_acceptance": "manual"}
    if system == "Darwin":
        report["notarization"] = "pending manual verification"
    (output / "build-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(output, flush=True)


def package(target, label, appimage):
    env, build_dir = cargo_env(target)
    version = json.loads((TAURI / "tauri.conf.json").read_text(encoding="utf-8"))["version"]
    formats = {"Windows": "nsis", "Linux": "deb,appimage" if appimage else "deb", "Darwin": "app,dmg"}
    run(NPM, "run", "tauri", "--", "build", "--ci", "--target", target,
        "--bundles", formats[platform.system()], "--", "--locked", cwd=DESKTOP, env=env)
    bundle = build_dir / target / "release" / "bundle"
    with tempfile.TemporaryDirectory(prefix="companion-package-") as temporary:
        check_package(bundle, target.split("-")[0], Path(temporary), appimage, version)
    collect(bundle, target, label, appimage, version)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("sidecars", "test", "package"))
    parser.add_argument("--target", choices=[item[0] for item in TARGETS.values()])
    parser.add_argument("--appimage", action="store_true", help="also build AppImage on Linux")
    parser.add_argument("--reuse-sidecars", action="store_true", help="package sidecars already built for this target")
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 12):
        parser.error("The desktop runtime uses Python 3.12. Run with uv --python 3.12.")
    if args.appimage and (args.action != "package" or platform.system() != "Linux"):
        parser.error("--appimage is available for package on Linux")
    if args.reuse_sidecars and args.action != "package":
        parser.error("--reuse-sidecars is available for package")
    target, label = checked_target(args.target)
    if args.action != "sidecars":
        run(sys.executable, ROOT / "scripts" / "atelier_archive.py", "restore")
        run(sys.executable, ROOT / "scripts" / "index_atelier_packs.py")
    if args.action == "test":
        test_source(target)
    else:
        if not args.reuse_sidecars:
            build_sidecars(target)
        if args.action == "package":
            package(target, label, args.appimage)


if __name__ == "__main__":
    main()
