//! What the rail code reads from the game's files besides the track model (issue #38): track_common's rail.bml, the registry of rail
//! speeds and forces (generated/vehicle.js d30; tools/kart-tracks.mjs railRegistry), and how close a kart must come to a rail to be
//! caught, which the track's own track.bml sets (generated/vehicle.js y30, p30; kart-tracks.mjs railCaptureDistance).
use super::bml::{decode, BmlNode};
use super::rho::Error;
use crate::physics::num::fr;
use serde::{Deserialize, Serialize};

/// One rail's constants as the runtime keeps them (`runtime.railConfig`): a copy of its registry record, which has an id, or of the default, which has none.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub min_velocity: f64,
    pub max_velocity: f64,
    pub accel_factor: f64,
    pub resist_factor: f64,
    pub gravity_factor: f64,
}

pub struct RailRegistry { pub records: Vec<RailConfig>, pub default: RailConfig }

impl RailRegistry {
    /// world/route-state.ts lookupRailConfig: the first record with the id, else the default.
    pub fn lookup(&self, id: &str) -> RailConfig {
        self.records.iter().find(|r| r.id.as_deref() == Some(id)).unwrap_or(&self.default).clone()
    }
}

/// The rail data a track with a rail carries (`data.railConfig` and `data.railCaptureDistance`).
pub struct RailData { pub registry: RailRegistry, pub capture_distance: f64 }

/// The speeds in rail.bml are km/h; the game divides by this f32 to get m/s.
const KMH: f64 = 3.5999999046325684;

fn number(node: &BmlNode, name: &str, fallback: f64) -> f64 {
    let parsed = node.attribute(name).map(str::trim).filter(|t| !t.is_empty()).and_then(|t| t.parse::<f64>().ok()).filter(|n| n.is_finite());
    fr(parsed.unwrap_or(fallback))
}

/// kart-tracks.mjs railRegistry on the bytes of rail.bml.
pub fn parse_registry(bytes: &[u8]) -> Result<RailRegistry, Error> {
    let root = decode(bytes)?;
    if !root.name.eq_ignore_ascii_case("raillist") { return Err(Error("the root of rail.bml is not a railList".to_owned())); }
    let records = root.children.iter().filter(|n| n.name.eq_ignore_ascii_case("rail")).map(|node| RailConfig {
        id: Some(node.attribute("id").unwrap_or("").to_owned()),
        min_velocity: fr(number(node, "minVelocity", 50.0) / KMH),
        max_velocity: fr(number(node, "maxVelocity", 300.0) / KMH),
        accel_factor: number(node, "accelFactor", 1.0),
        resist_factor: number(node, "resistFactor", 1.0),
        gravity_factor: number(node, "gravityFactor", 0.5),
    }).collect();
    let default = RailConfig { id: None, min_velocity: fr(50.0 / KMH), max_velocity: fr(300.0 / KMH), accel_factor: 1.0, resist_factor: 1.0, gravity_factor: 0.5 };
    Ok(RailRegistry { records, default })
}

/// kart-tracks.mjs railCaptureDistance: 10 m when the track's warp is the fairy kind, else 4. `config` is the bytes of the track
/// folder's track.bml (None when it has none: 4); `model` the model file the track races, such as `track_xmas_rvs.1s`.
pub fn capture_distance(config: Option<&[u8]>, model: &str) -> Result<f64, Error> {
    let Some(bytes) = config else { return Ok(4.0) };
    let stem = model.strip_suffix(".1s").or_else(|| model.strip_suffix(".1S")).unwrap_or(model);
    let filename = stem.strip_suffix("_rvs").unwrap_or(stem);
    let root = decode(bytes)?;
    let track = root.children.iter().find(|n| n.attribute("filename") == Some(filename));
    let warp = track.and_then(|t| t.children.iter().find(|n| n.name == "warp"));
    Ok(if warp.is_some_and(|w| w.attribute("inType") == Some("fairy")) { 10.0 } else { 4.0 })
}
