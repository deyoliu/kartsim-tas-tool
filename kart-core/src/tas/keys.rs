//! Key sequences as key tracks (tools/race-core.mjs toTracks / toSeq): per key, the frame intervals [start, end) it is
//! held. A re-press (value 2) starts a new interval that touches the previous one.
use super::session::Frame;

/// race-core.mjs KEYS: the key names, in track order.
pub const KEYS: [&str; 7] = ["left", "right", "up", "shift", "ctrl", "charger", "down"];

pub type Track = Vec<(i64, i64)>;

fn held(a: &Frame, k: usize) -> bool {
    match k { 0 => a[0] == 1 || a[0] == 3, 1 => a[0] == 2 || a[0] == 3, _ => a[k - 1] >= 1 }
}

pub fn to_tracks(seq: &[Frame]) -> Vec<Track> {
    let mut tracks: Vec<Track> = vec![Vec::new(); KEYS.len()];
    let mut open = [-1i64; 7];
    for f in 0..=seq.len() {
        let a = seq.get(f);
        for k in 0..KEYS.len() {
            let h = a.is_some_and(|a| held(a, k));
            let again = a.is_some_and(|a| k >= 2 && a[k - 1] == 2 && open[k] >= 0);
            if open[k] >= 0 && (!h || again) { tracks[k].push((open[k], f as i64)); open[k] = -1; }
            if h && open[k] < 0 { open[k] = f as i64; }
        }
    }
    tracks
}

pub fn to_seq(tracks: &[Track], len: usize) -> Vec<Frame> {
    let mut seq = vec![[0u8; 6]; len];
    for (k, list) in tracks.iter().enumerate() {
        for (i, &(s, e)) in list.iter().enumerate() {
            let repress = k >= 2 && i > 0 && list[i - 1].1 == s;
            for f in s.max(0)..e.min(len as i64) {
                let f = f as usize;
                if k < 2 { seq[f][0] |= k as u8 + 1; } else { seq[f][k - 1] = if f as i64 == s && repress { 2 } else { 1 }; }
            }
        }
    }
    seq
}
