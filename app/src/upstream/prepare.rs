//! POST /api/upstream/prepare (issue #11): the first of the page's three steps of an upload. The editor's own keys, track, kart and lap count
//! are made into the board's input file (`kart_core::tas::upstream_export`, which refuses a run the board would not rank) and put in a
//! pending run (runs.rs `create_made`, the same folder `POST /api/upstream/runs` makes). The page then races that file in a hidden game
//! page (`game.html?airun=`) and asks for `…/upload`.
//!   POST /api/upstream/prepare   {} -> { id, finishMs }   or HTTP 400 { error: <one sentence> }
//! The export runs on the race thread (race.rs), which owns the track, the kart and the session's keys; this file only builds the answer
//! out of what it returns and makes the folder, so the thread is not held while the files are written.
use std::panic::{catch_unwind, AssertUnwindSafe};

use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::session::Frame;
use kart_core::tas::upstream_export::{export_upstream, iso_now, UpstreamError, UpstreamRequest};
use serde_json::{json, Value};

use super::errors::UpErr;
use super::runs::create_made;
use super::seal::store_dir;
use crate::race::{self, Races};

/// The board's file for these keys as `{ filename, selection, input, finishMs }` (`input` is the file's text), or why there is none.
/// A kart-core path nobody ported panics: that is `NoExport` here, and the race itself is untouched (the export races its own copies).
pub fn export_for_board(track: &Track, course: &Course, kart: &VehicleConstants, track_id: &str, kart_id: u32, laps: f64, frames: &[Frame]) -> Result<Value, UpErr> {
    let whole_laps = laps as u32;
    if whole_laps as f64 != laps { return Err(UpErr::NoExport); }
    let exported_at = iso_now();
    let request = UpstreamRequest { track: track_id, kart: kart_id, laps: whole_laps, frames, source: "editor", exported_at: &exported_at };
    let made = catch_unwind(AssertUnwindSafe(|| export_upstream(track, course, kart, &request))).map_err(|_| UpErr::NoExport)?;
    let file = made.map_err(|e| match e {
        UpstreamError::Invalid(_) => UpErr::NoExport,
        UpstreamError::ToolUnfinished { .. } => UpErr::NotRaced,
        UpstreamError::BoardDiffers(_) => UpErr::BoardDiffers,
    })?;
    let finish_ms = file.comparison.finish_frame * kart_core::tas::upstream_export::TICK_MS;
    Ok(json!({
        "filename": format!("{track_id}-{kart_id}-{finish_ms}.ai.json"),
        "selection": { "trackId": track_id, "kartId": kart_id, "laps": whole_laps, "speed": 7, "booster": 0 },
        "input": file.json,
        "finishMs": finish_ms,
    }))
}

pub(super) fn serve(req: tiny_http::Request, page_port: u16, races: &Races) {
    if !crate::same_origin(&req, page_port) { return drop(req.respond(crate::text(403, "same origin only"))); }
    let made = race::ask(races, "POST /api/upstream/prepare", json!({}))
        .and_then(|made| create_made(&store_dir(), &made).map(|id| json!({ "id": id, "finishMs": made["finishMs"] })).map_err(|e| e.sentence().to_owned()));
    let _ = match made {
        Ok(answer) => req.respond(crate::json_response(200, &answer)),
        Err(sentence) => req.respond(crate::json_response(400, &json!({ "error": sentence }))),
    };
}
