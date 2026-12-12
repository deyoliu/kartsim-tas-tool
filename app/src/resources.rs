// The game's resource manifest (/__p3553/resources) and archive index (/__p3553/archive-index), cut to the containers
// that are on disk for real (#8). The mirror lists every container of the release, about 1,900, but holds only the ones
// pulled from Git LFS; the rest are pointer files that cannot be read. Indexing all of them cost the page about 100 MB
// of heap and 2 s of startup. DataPack parts (.rho5) stay whole: their index is small and the game wants every part of
// a pack it indexes. tas/vite.config.mjs serves the same in dev.
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::value::RawValue;

pub struct Pruned {
    pub manifest: Vec<u8>,
    /// zlib-deflated JSON, as the game reads it (DecompressionStream "deflate")
    pub index: Vec<u8>,
}

/// Lowercase names of the files in `dir` that are not Git LFS pointers.
fn pulled(dir: &Path) -> HashSet<String> {
    let mut names = HashSet::new();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let mut head = [0u8; 24];
        let n = File::open(entry.path()).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
        if n < head.len() || !head.starts_with(b"version https://git-lfs") {
            names.insert(entry.file_name().to_string_lossy().to_lowercase());
        }
    }
    names
}

pub struct Cache(Mutex<Option<(usize, Arc<Result<Pruned, String>>)>>);

impl Cache {
    pub fn new() -> Cache { Cache(Mutex::new(None)) }

    pub fn get(&self, roots: &[PathBuf]) -> Arc<Result<Pruned, String>> {
        let mut held = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((count, done)) = held.as_ref() {
            if *count == roots.len() { return done.clone(); }
        }
        let made = Arc::new(prune(roots));
        *held = made.is_ok().then(|| (roots.len(), made.clone()));
        made
    }
}

/// True when `file` is a Git LFS pointer, not the real container.
pub fn is_pointer(file: &Path) -> bool {
    let mut head = [0u8; 24];
    let n = File::open(file).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    n >= head.len() && head.starts_with(b"version https://git-lfs")
}

/// `roots`: the game's resource folders in the order they are read, the mirror first, then the trainer's site (the
/// training computer holds every container). The manifest and index come from the mirror; a container counts as
/// there when any root has it for real.
pub fn prune(roots: &[PathBuf]) -> Result<Pruned, String> {
    let real: HashSet<String> = roots.iter().flat_map(|r| pulled(&r.join("p3553"))).collect();
    let keep = |name: &str| {
        let name = name.to_lowercase();
        real.contains(&name) || name.ends_with(".rho5")
    };
    let dir = roots.iter().map(|r| r.join("__p3553")).find(|d| d.join("resources").is_file()).ok_or("沒有遊戲資源（resources）")?;
    let err = |what: &str, e: &dyn std::fmt::Display| format!("{what}: {e}");

    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("resources")).map_err(|e| err("resources", &e))?).map_err(|e| err("resources", &e))?;
    manifest["files"]
        .as_array_mut()
        .ok_or("resources: no files")?
        .retain(|f| f["name"].as_str().is_some_and(keep));

    // The index inflates to about 50 MB: its entries stay raw text, only each container's name is read.
    let mut text = String::new();
    flate2::read::ZlibDecoder::new(File::open(dir.join("archive-index")).map_err(|e| err("archive-index", &e))?)
        .read_to_string(&mut text)
        .map_err(|e| err("archive-index", &e))?;
    let mut top: BTreeMap<String, Box<RawValue>> = serde_json::from_str(&text).map_err(|e| err("archive-index", &e))?;
    #[derive(Deserialize)]
    struct Named<'a> {
        name: &'a str,
    }
    let rho: Vec<&RawValue> = serde_json::from_str(top.get("rho").ok_or("archive-index: no rho")?.get()).map_err(|e| err("archive-index", &e))?;
    let mut kept = Vec::new();
    for item in rho {
        let named: Named = serde_json::from_str(item.get()).map_err(|e| err("archive-index", &e))?;
        if keep(named.name) {
            kept.push(item.get());
        }
    }
    let kept = RawValue::from_string(format!("[{}]", kept.join(","))).map_err(|e| err("archive-index", &e))?;
    top.insert("rho".into(), kept);
    let mut deflate = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    deflate.write_all(serde_json::to_string(&top).map_err(|e| err("archive-index", &e))?.as_bytes()).map_err(|e| err("archive-index", &e))?;
    Ok(Pruned {
        manifest: serde_json::to_vec(&manifest).map_err(|e| err("resources", &e))?,
        index: deflate.finish().map_err(|e| err("archive-index", &e))?,
    })
}
