// The game's own pictures for the pickers: a track's card (xt_trackCard.png of its container) and a kart's garage card.
// KartSim ships them already cut out of the game, one WebP each, under <project>/external/KartSim/server-go/admin-ui/src/
// assets/{track,vehicle}-previews with an index.json (id -> file) and, for tracks, a metadata.json (only kind "card" is the
// game's track card; the others are a map or a scene capture). The original client has no 2D kart picture: the garage draws
// the 3D model, and KartSim's vehicle-previews are exactly that card captured once. Copyrighted, never bundled; a computer
// without them answers an empty list and the page keeps showing names. tools/tas-cards.mjs is the same for dev mode.
// Two places are read, the first one wins for an id: the project's external/KartSim, then the trainer's folder (the install of #23
// unpacks the same two folders from the pinned KartSim source archive into <trainer root>/server-go/admin-ui/src/assets).
//   GET /api/cards                       { tracks: { <track id>: <8 hex of the file name> }, karts: { <item id>: … } }
//   GET /api/cards/track/<id>?v=<hex>    the picture; the name carries a hash of the content, so it is cached for good
//   GET /api/cards/kart/<item id>?v=<hex>
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use crate::train::Train;
use crate::{header, json_response, text};

const ASSETS: &str = "server-go/admin-ui/src/assets";

#[derive(Default)]
struct Index {
    /// id -> file name, kind "card" only
    tracks: BTreeMap<String, (PathBuf, String)>,
    karts: BTreeMap<String, (PathBuf, String)>,
}

pub struct Cards(Mutex<Option<Arc<Index>>>);

fn read_object(file: &Path) -> Option<Map<String, Value>> {
    match serde_json::from_slice::<Value>(&fs::read(file).ok()?).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// The index names a file by its hash; anything else would let a bad index leave the folder.
fn safe(name: &str) -> bool {
    name.len() <= 64 && name.ends_with(".webp") && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
}

/// Adds what one assets folder has; an id that is already in the index keeps its first file.
fn read_assets(index: &mut Index, assets: &Path) {
    let (tracks, karts) = (assets.join("track-previews"), assets.join("vehicle-previews"));
    if let (Some(files), Some(meta)) = (read_object(&tracks.join("index.json")), read_object(&tracks.join("metadata.json"))) {
        for (id, name) in &files {
            let card = meta.get(id).and_then(|m| m["kind"].as_str()) == Some("card");
            let name = name.as_str().unwrap_or("");
            if card && safe(name) && tracks.join(name).is_file() {
                index.tracks.entry(id.clone()).or_insert_with(|| (tracks.join(name), name.to_owned()));
            }
        }
    }
    if let Some(files) = read_object(&karts.join("index.json")) {
        for (key, name) in &files {
            let id = key.strip_prefix("catalog:3:").filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
            let name = name.as_str().unwrap_or("");
            if let (Some(id), true) = (id, safe(name) && karts.join(name).is_file()) {
                index.karts.entry(id.to_owned()).or_insert_with(|| (karts.join(name), name.to_owned()));
            }
        }
    }
}

fn read_index(project: &Path) -> Index {
    let mut index = Index::default();
    read_assets(&mut index, &project.join("external/KartSim").join(ASSETS));
    read_assets(&mut index, &Train::trainer_root(project).join(ASSETS));
    index
}

impl Cards {
    pub fn new() -> Cards { Cards(Mutex::new(None)) }

    /// Read once; a half answer (no tracks or no karts) is not kept, so pictures that appear later (the install unpacks them) are found.
    fn index(&self, project: &Path) -> Arc<Index> {
        let mut held = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(index) = held.as_ref() { return index.clone(); }
        let made = Arc::new(read_index(project));
        if !made.tracks.is_empty() && !made.karts.is_empty() { *held = Some(made.clone()); } // half of it can be a folder the install is still unpacking: not kept
        made
    }
}

pub fn serve(req: tiny_http::Request, project: &Path, cards: &Cards) {
    let path = req.url().split(['?', '#']).next().unwrap_or("").to_owned();
    let index = cards.index(project);
    let version = |name: &str| name.chars().take(8).collect::<String>();
    let response = if path == "/api/cards" {
        let list = |map: &BTreeMap<String, (PathBuf, String)>| -> Value {
            Value::Object(map.iter().map(|(id, (_, name))| (id.clone(), json!(version(name)))).collect())
        };
        json_response(200, &json!({ "tracks": list(&index.tracks), "karts": list(&index.karts) }))
    } else {
        let found = path.strip_prefix("/api/cards/track/").and_then(|id| index.tracks.get(id))
            .or_else(|| path.strip_prefix("/api/cards/kart/").and_then(|id| index.karts.get(id)));
        match found.and_then(|(file, _)| fs::read(file).ok()) {
            Some(bytes) => tiny_http::Response::from_data(bytes).with_header(header("Content-Type", "image/webp"))
                .with_header(header("Cache-Control", "max-age=31536000, immutable")),
            None => text(404, "no such picture"),
        }
    };
    let _ = req.respond(response);
}
