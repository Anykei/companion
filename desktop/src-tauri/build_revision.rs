use sha2::{Digest, Sha256};
use std::{fmt::Write as _, fs, io, path::Path, process::Command};

fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8(output.stdout).ok()?;
    Some(value.trim().to_owned())
}

fn watch_git_path(name: &str) {
    if let Some(path) = git(&["rev-parse", "--path-format=absolute", "--git-path", name]) {
        if Path::new(&path).is_file() {
            println!("cargo:rerun-if-changed={path}");
        }
    }
}

fn hash_pack(root: &Path, path: &Path, hash: &mut Sha256) -> io::Result<()> {
    let mut entries = fs::read_dir(path)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let relative = entry.path();
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            hash_pack(root, &relative, hash)?;
        } else if kind.is_file() {
            let name = relative.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            let data = fs::read(relative)?;
            hash.update((name.len() as u64).to_le_bytes());
            hash.update(name.as_bytes());
            hash.update((data.len() as u64).to_le_bytes());
            hash.update(data);
        }
    }
    Ok(())
}

pub fn collect() {
    watch_git_path("HEAD");
    watch_git_path("packed-refs");
    if let Some(reference) = git(&["symbolic-ref", "-q", "HEAD"]) {
        watch_git_path(&reference);
    }
    if let Some(revision) = git(&["rev-parse", "--short=12", "HEAD"]) {
        if revision.bytes().all(|byte| byte.is_ascii_hexdigit()) && revision.len() >= 12 {
            println!("cargo:rustc-env=COMPANION_BUILD_SHA={revision}");
        }
    }

    let root = Path::new("../../web/atelier/packs");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut hash = Sha256::new();
    if root.join("catalogs.json").is_file() && hash_pack(root, root, &mut hash).is_ok() {
        let revision = hash.finalize().iter().fold(String::with_capacity(64), |mut encoded, byte| {
            write!(&mut encoded, "{byte:02x}").expect("write hexadecimal revision");
            encoded
        });
        println!("cargo:rustc-env=COMPANION_ASSET_REV={revision}");
    }
}
