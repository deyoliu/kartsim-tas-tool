//! GET /api/map: the track from above for the TAS page's map (tools/tas-session.mjs trackMap) and our own
//! checkpoints (tools/tas-checkpoints.mjs pickCheckpoints), from the route alone. Same numbers as the JS, bit for bit.
//!
//! Checkpoints (issue #4): the game has no smaller checkpoint set than its route section gates, so a checkpoint is one
//! of those gates, chosen from the geometry: N per lap (MIN_COUNT..=MAX_COUNT), each on a straight (the route's turning
//! within WINDOW m of the gate, `bend`), spread evenly. For each N the cyclic choice minimising
//! BEND_WEIGHT * sum(bend) + SPACING_WEIGHT * sum(((gap - lap/N) / (lap/N))^2) is found exactly by dynamic programming;
//! the largest N whose gates all have bend <= STRAIGHT_BEND wins, else the N with the smallest worst bend.
use crate::math::{acos, hypot2, hypot3, max, min, round};
use crate::resources::route::{Section, TrackRoute, P};
use crate::resources::route_loop::route_loop;
use serde_json::{json, Value};

pub const WINDOW: f64 = 30.0;
pub const MIN_COUNT: usize = 10;
pub const MAX_COUNT: usize = 15;
pub const STRAIGHT_BEND: f64 = 15.0;
pub const BEND_WEIGHT: f64 = 8.0;
pub const SPACING_WEIGHT: f64 = 100.0;
pub const MIN_GAP: f64 = 0.5;
pub const MAX_GAP: f64 = 1.8;

#[derive(Clone, Copy)]
struct V { x: f64, y: f64, z: f64 }
fn v(p: P) -> V { V { x: p.x as f64, y: p.y as f64, z: p.z as f64 } }

/// One gate: its distance along the lap (m, from the start of section 0) and the bend within WINDOW of it.
#[derive(Clone, Copy)]
struct GateBend { gate: usize, arc: f64, bend: f64 }

/// gateBends: the route as one closed polyline over one lap, each gate's arc length and bend.
fn gate_bends(sections: &[&Section]) -> (f64, Vec<GateBend>) {
    let (mut pts, mut gate_vertex) = (Vec::new(), Vec::new());
    for (i, section) in sections.iter().enumerate() {
        for (k, f) in section.frames.iter().enumerate() { if !(i > 0 && k == 0) { pts.push(v(f.position)); } }
        gate_vertex.push(pts.len() - 1);
    }
    let mut arc = vec![0.0];
    for k in 1..pts.len() { arc.push(arc[k - 1] + hypot2(pts[k].x - pts[k - 1].x, pts[k].z - pts[k - 1].z)); }
    let length = arc[arc.len() - 1];
    let n = pts.len() - 1; // pts[n] is the start of the next lap = pts[0]
    let turn: Vec<f64> = (0..n).map(|k| {
        let (a, b, c) = (pts[(k + n - 1) % n], pts[k % n], pts[(k + 1) % n]);
        let u = [b.x - a.x, b.y - a.y, b.z - a.z];
        let w = [c.x - b.x, c.y - b.y, c.z - b.z];
        let (lu, lw) = (hypot3(u[0], u[1], u[2]), hypot3(w[0], w[1], w[2]));
        if lu < 0.05 || lw < 0.05 { return 0.0; }
        let dot = (u[0] * w[0] + u[1] * w[1] + u[2] * w[2]) / (lu * lw);
        acos(max(-1.0, min(1.0, dot))) * 180.0 / std::f64::consts::PI
    }).collect();
    let cyclic = |d: f64| { let d = d.abs() % length; min(d, length - d) };
    let gates = (0..sections.len()).map(|g| {
        let s = arc[gate_vertex[g]];
        let mut bend = 0.0;
        for k in 0..n { if cyclic(arc[k] - s) <= WINDOW { bend += turn[k]; } }
        GateBend { gate: g, arc: s, bend }
    }).collect();
    (length, gates)
}

/// choose: the cyclic choice of `count` gates among those with bend <= limit, by exact dynamic programming over every
/// rotation; None when there is none. With `gateless`, a gap between two adjacent gates (no gate inside it, so no layout
/// can split it) may also be longer than MAX_GAP * lap/count.
fn choose(gates: &[GateBend], length: f64, count: usize, limit: f64, gateless: bool) -> Option<Vec<usize>> {
    let ideal = length / count as f64;
    let (lo, hi) = (MIN_GAP * ideal, MAX_GAP * ideal);
    let eligible: Vec<GateBend> = gates.iter().copied().filter(|g| g.bend <= limit).collect();
    let n = eligible.len();
    let gap_cost = |d: f64| { let r = (d - ideal) / ideal; SPACING_WEIGHT * (r * r) };
    // a, b: eligible indices, b right after a
    let too_long = |gap: f64, a: usize, b: usize| gap > hi && !(gateless && (eligible[a].gate + 1) % gates.len() == eligible[b].gate);
    let mut best: Option<(f64, Vec<usize>)> = None;
    let mut cost = vec![vec![f64::INFINITY; n]; count];
    let mut from = vec![vec![-1i64; n]; count];
    for first in 0..n {
        let dist: Vec<f64> = eligible.iter().enumerate().map(|(i, g)| g.arc - eligible[first].arc + if i < first { length } else { 0.0 }).collect();
        let order: Vec<usize> = (0..n).map(|i| (first + i) % n).collect();
        for row in cost.iter_mut() { row.fill(f64::INFINITY); }
        for row in from.iter_mut() { row.fill(-1); }
        let d = |i: usize| dist[order[i]];
        cost[0][0] = BEND_WEIGHT * eligible[first].bend;
        for k in 1..count {
            for j in k..n {
                for i in (k - 1..j).rev() {
                    let gap = d(j) - d(i);
                    if too_long(gap, order[i], order[j]) { break; }
                    if gap < lo || cost[k - 1][i] == f64::INFINITY { continue; }
                    let c = cost[k - 1][i] + BEND_WEIGHT * eligible[order[j]].bend + gap_cost(gap);
                    if c < cost[k][j] { cost[k][j] = c; from[k][j] = i as i64; }
                }
            }
        }
        for j in count.saturating_sub(1)..n {
            let closing = length - d(j);
            if cost[count - 1][j] == f64::INFINITY || closing < lo || too_long(closing, order[j], first) { continue; }
            let total = cost[count - 1][j] + gap_cost(closing);
            if total < best.as_ref().map_or(f64::INFINITY, |b| b.0) {
                let mut picked = Vec::with_capacity(count);
                let mut a = j as i64;
                for k in (0..count).rev() { picked.push(eligible[order[a as usize]].gate); a = from[k][a as usize]; }
                picked.sort_unstable();
                best = Some((total, picked));
            }
        }
    }
    best.map(|b| b.1)
}

/// smallestLimit: the smallest bend limit at which `count` checkpoints are possible.
fn smallest_limit(gates: &[GateBend], length: f64, count: usize, gateless: bool) -> Option<f64> {
    let mut limits: Vec<f64> = gates.iter().map(|g| g.bend).collect();
    limits.sort_by(f64::total_cmp);
    limits.dedup_by(|a, b| a == b);
    choose(gates, length, count, *limits.last()?, gateless)?;
    let (mut lo, mut hi) = (0, limits.len() - 1);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if choose(gates, length, count, limits[mid], gateless).is_some() { hi = mid; } else { lo = mid + 1; }
    }
    Some(limits[lo])
}

/// pickCheckpoints as the map sends it: { gates, count, length, bends, gaps, limit, window, gateBend }. When no count has
/// a layout because two adjacent gates are too far apart along the route frames (village_R06's section 28), the choice
/// runs again with such a gap allowed; tracks with a layout are never affected.
///
/// On a track with a fork the checkpoints lie on the lap only (the main loop, in route order), not on a fork's other ways or its orphans
/// (tas-session.mjs trackMap): `gates` are section indices of the whole route, and `gateBend` is 0 off the lap. A track without a fork
/// is picked over all its sections in index order, as before.
pub fn checkpoints(route: &TrackRoute) -> Result<Value, String> {
    let lap = route_loop(&route.sections, route.first_section)?.lap;
    let only_lap = lap.len() < route.sections.len();
    let used: Vec<&Section> = if only_lap { lap.iter().map(|&i| &route.sections[i]).collect() } else { route.sections.iter().collect() };
    let global = |local: usize| if only_lap { lap[local] } else { local };
    let (length, gates) = gate_bends(&used);
    let layouts = |gateless: bool| -> Vec<(usize, f64)> {
        (MIN_COUNT..=MAX_COUNT).filter_map(|count| smallest_limit(&gates, length, count, gateless).map(|l| (count, l))).collect()
    };
    let (gateless, feasible) = match layouts(false) { f if !f.is_empty() => (false, f), _ => (true, layouts(true)) };
    if feasible.is_empty() { return Err("no checkpoint layout exists for this route".into()); }
    let straight: Vec<&(usize, f64)> = feasible.iter().filter(|t| t.1 <= STRAIGHT_BEND).collect();
    let pick = match straight.last() { Some(t) => **t, None => feasible.iter().copied().reduce(|a, b| if b.1 <= a.1 { b } else { a }).unwrap() };
    let limit = max(pick.1, STRAIGHT_BEND);
    let picked = choose(&gates, length, pick.0, limit, gateless).ok_or("the chosen limit has no layout")?;
    // describe: in lap order, with the cyclic gap to the next one.
    let mut order: Vec<(usize, f64)> = picked.iter().map(|&g| (g, gates[g].arc)).collect();
    order.sort_by(|a, b| (a.1 - b.1).partial_cmp(&0.0).unwrap());
    let gaps: Vec<f64> = (0..order.len()).map(|i| {
        let gap = (order[(i + 1) % order.len()].1 - order[i].1 + length) % length;
        if gap == 0.0 || gap.is_nan() { length } else { gap }
    }).collect();
    let mut gate_bend = vec![0.0; route.sections.len()];
    for g in &gates { gate_bend[global(g.gate)] = round(g.bend * 10.0) / 10.0; }
    Ok(json!({
        "gates": order.iter().map(|c| global(c.0)).collect::<Vec<_>>(), "count": pick.0, "length": length,
        "bends": order.iter().map(|c| gates[c.0].bend).collect::<Vec<_>>(), "gaps": gaps, "limit": limit, "window": WINDOW,
        "gateBend": gate_bend,
    }))
}

/// trackMap: road and wall triangles (x, z), each section's centre line, outgoing gate as a segment across the road,
/// next sections and name; the checkpoints; first and last section; the start.
pub fn track_map(route: &TrackRoute) -> Result<Value, String> {
    let r = |x: f64| round(x * 100.0) / 100.0;
    let (mut road, mut walls) = (Vec::new(), Vec::new());
    for t in &route.collision_triangles {
        let list = if t.normal.y as f64 > 0.5 { &mut road } else { &mut walls };
        for p in [t.a, t.b, t.c] { list.push(r(p.x as f64)); list.push(r(p.z as f64)); }
    }
    let sections: Vec<Value> = route.sections.iter().map(|section| {
        let gate = &section.outgoing.first().or(section.incoming.first()).expect("a section has a gate").gate; // an orphan section of a fork has no way out
        let n = v(gate.normal);
        let h = hypot2(n.x, n.z);
        let across = if h > 1e-6 { (-n.z / h, n.x / h) } else { (1.0, 0.0) };
        let points: Vec<V> = gate.triangles.iter().flat_map(|t| t.iter().map(|&p| v(p))).collect();
        let cx = points.iter().fold(0.0, |a, p| a + p.x) / points.len() as f64;
        let cz = points.iter().fold(0.0, |a, p| a + p.z) / points.len() as f64;
        let along: Vec<f64> = points.iter().map(|p| (p.x - cx) * across.0 + (p.z - cz) * across.1).collect();
        let lo = along.iter().copied().fold(f64::INFINITY, min);
        let hi = along.iter().copied().fold(f64::NEG_INFINITY, max);
        json!({
            "center": section.frames.iter().map(|f| [r(f.position.x as f64), r(f.position.z as f64)]).collect::<Vec<_>>(),
            "gate": [[r(cx + across.0 * lo), r(cz + across.1 * lo)], [r(cx + across.0 * hi), r(cz + across.1 * hi)]],
            "name": gate.name, "next": section.outgoing.iter().map(|o| o.section).collect::<Vec<_>>(),
        })
    }).collect();
    Ok(json!({
        "road": road, "walls": walls, "sections": sections, "checkpoints": checkpoints(route)?,
        "first": route.first_section, "last": route.last_section,
        "start": [r(route.start.position.x as f64), r(route.start.position.z as f64)],
    }))
}
