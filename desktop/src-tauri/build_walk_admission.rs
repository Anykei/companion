use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, env, fs, path::Path};

const STORM_LEGACY_SHA256: &str = "afc888c0b16e4ff3da47aecbb643ba3c928b3f1d83943dc38bd4c9dbe30174f6";

pub fn verify() {
    let pack = Path::new("../../web/atelier/packs/storm");
    let acceptance_path = pack.join("native-walks.json");
    println!("cargo:rerun-if-changed={}", acceptance_path.display());
    let platform = env::var("CARGO_CFG_TARGET_OS").expect("Rust target OS");
    let mut admitted = Vec::new();
    if let Some(acceptance) = read_json(&acceptance_path).filter(|entry| entry["version"] == 1) {
        if let Some(looks) = acceptance["looks"].as_object() {
            for (look, entry) in looks {
                if !identifier(look) || !entry["platforms"].as_array().is_some_and(|targets| {
                    targets.iter().any(|target| target.as_str() == Some(platform.as_str()))
                }) {
                    continue;
                }
                let expected = entry["sha256"].as_str();
                let digest = walking_digest(&pack.join("looks").join(look), look, None);
                if digest.is_some() && digest.as_deref() == expected {
                    admitted.push((look.clone(), "manifest"));
                }
            }
        }
    }
    if platform == "linux" && !admitted.iter().any(|(look, _)| look == "storm") {
        let legacy = Path::new("../src/walk-storm-legacy.json");
        println!("cargo:rerun-if-changed={}", legacy.display());
        // The published Linux X11 walk is frozen. It reuses the active pack's PNGs without approving new clips.
        if walking_digest(&pack.join("looks/storm"), "storm", Some(legacy)).as_deref() == Some(STORM_LEGACY_SHA256) {
            admitted.push(("storm".to_owned(), "legacy_x11"));
        }
    }
    let registry = admitted.into_iter().map(|(look, source)| format!("{look}:{source}")).collect::<Vec<_>>();
    println!("cargo:rustc-env=COMPANION_ADMITTED_WALKS={}", registry.join(","));
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn identifier(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-'))
}

fn local_png(path: &str) -> bool {
    path.ends_with(".png") && path.split('/').all(|segment| {
        segment.split('.').all(identifier)
    })
}

fn sorted_json(value: &Value) -> String {
    match value {
        Value::Array(values) => format!("[{}]", values.iter().map(sorted_json).collect::<Vec<_>>().join(",")),
        Value::Object(object) => {
            let mut keys: Vec<_> = object.keys().collect();
            keys.sort_unstable();
            let pairs: Vec<_> = keys.into_iter().map(|key| {
                format!("{}:{}", serde_json::to_string(key).expect("JSON key"), sorted_json(&object[key]))
            }).collect();
            format!("{{{}}}", pairs.join(","))
        }
        other => other.to_string(),
    }
}

fn walking_digest(root: &Path, look: &str, legacy: Option<&Path>) -> Option<String> {
    let manifest = root.join("manifest.json");
    println!("cargo:rerun-if-changed={}", manifest.display());
    let data = read_json(&manifest)?;
    if data["schemaVersion"] != 1 || data["characterId"] != "yoruichi" || data["lookId"].as_str() != Some(look) {
        return None;
    }
    let view = &data["views"]["full"];
    let base_y = view["anchors"]["base"][1].as_f64()?;
    let legacy = match legacy {
        Some(path) => Some(read_json(path).filter(|data| data["version"] == 1)?),
        None => None,
    };
    let clips: Vec<_> = legacy.as_ref().unwrap_or(view)["clips"].as_array()?.iter()
        .filter(|clip| clip["action"] == "walk").collect();
    if clips.len() != 6 {
        return None;
    }
    let mut ordered = Vec::new();
    let mut pngs = BTreeSet::new();
    for direction in ["left", "right"] {
        let held = format!("walk_{direction}");
        for (phase, from, to) in [("in", "neutral", held.as_str()), ("hold", &held, &held), ("out", &held, "neutral")] {
            let clip = clips.iter().find(|clip| clip["variant"] == direction && clip["phase"] == phase)?;
            if clip["direction"] != direction || clip["from"] != from || clip["to"] != to
                || clip["motionSampling"] != "frame"
            {
                return None;
            }
            if clip["geometry"].as_array().is_some_and(|geometry| geometry.iter().any(|key| {
                let base = &key["anchors"]["base"];
                !base.is_null() && base[1].as_f64() != Some(base_y)
            })) {
                return None;
            }
            let source = &clip["source"];
            match source["type"].as_str()? {
                "frames" => {
                    for frame in source["frames"].as_array()? {
                        pngs.insert(frame[0].as_str()?);
                    }
                }
                "atlas" => { pngs.insert(source["file"].as_str()?); }
                _ => return None,
            }
            ordered.push(*clip);
        }
    }
    let mut digest = Sha256::new();
    let geometry = serde_json::json!([view["size"], view["anchors"]["base"], ordered]);
    digest.update(sorted_json(&geometry));
    for name in pngs {
        if !local_png(name) {
            return None;
        }
        let path = root.join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        digest.update(b"\0");
        digest.update(name);
        digest.update(b"\0");
        digest.update(Sha256::digest(fs::read(path).ok()?));
    }
    Some(digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}
