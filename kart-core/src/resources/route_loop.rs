//! The shape of a track's route graph (issue #35), a port of tools/route-loop.mjs (the JS is the reference; keep the two in step).
//!
//! KartSim's course graph has one main loop and, at a fork, extra ways round it:
//!   lap     the sections reached from first_section by always taking outgoing[0], until it is back at first_section; one lap.
//!   alt     the sections of the other ways of a fork (outgoing[1..]): a chain of single-exit sections that ends on a lap section after the fork.
//!   orphan  sections no gate leads to (the cut-out last record of every way; on a reversed track, a section with no incoming edge).
//! A track without a fork has no alt and no orphan, and is accepted or refused exactly as before this file existed.
use super::route::Section;
use std::collections::{HashMap, HashSet};

const OPEN: &str = "路线不是完整闭环";
const ONE_LOOP: &str = "路线包含分岔，当前训练规则仅接纳单闭环赛道";
fn fork_shape(why: &str) -> String { format!("路线包含分岔，分岔的形状不在接纳范围：{why}") }

/// A way round a fork: it leaves `fork` by its outgoing edge to `first` and rejoins the lap at `merge`.
pub struct Fork { pub fork: usize, pub merge: usize, pub first: usize }

pub struct RouteLoop { pub lap: Vec<usize>, pub alt: Vec<usize>, pub orphan: Vec<usize>, pub forks: Vec<Fork> }

/// route-loop.mjs routeLoop: the lap in route order, the ways and the orphans, or the refusal (its message holds 分岔 for a fork shape).
pub fn route_loop(sections: &[Section], first_section: usize) -> Result<RouteLoop, String> {
    if !sections.iter().any(|s| s.outgoing.len() > 1) { // no fork: the single closed loop through every section, nothing else
        if sections.iter().any(|s| s.outgoing.len() != 1 || s.incoming.len() != 1) { return Err(ONE_LOOP.into()); }
        let (mut lap, mut seen) = (Vec::new(), HashSet::new());
        let mut cursor = first_section;
        while seen.insert(cursor) { lap.push(cursor); cursor = sections[cursor].outgoing[0].section; }
        if cursor != first_section || lap.len() != sections.len() { return Err(OPEN.into()); }
        return Ok(RouteLoop { lap, alt: Vec::new(), orphan: Vec::new(), forks: Vec::new() });
    }
    let mut position: HashMap<usize, usize> = HashMap::new(); // lap section -> place in the lap
    let mut lap = Vec::new();
    let mut cursor = first_section;
    while !position.contains_key(&cursor) {
        position.insert(cursor, lap.len());
        lap.push(cursor);
        cursor = sections[cursor].outgoing.first().ok_or(OPEN)?.section;
    }
    if sections[*lap.last().expect("the lap has a section")].outgoing[0].section != first_section { return Err(OPEN.into()); }
    let (mut alt, mut alt_set, mut forks) = (Vec::new(), HashSet::new(), Vec::new());
    for &fork in &lap {
        for (k, edge) in sections[fork].outgoing.iter().enumerate() {
            if k == 0 { continue; }
            if edge.gate.final_gate { return Err(fork_shape("终点门在分支上")); }
            let mut cursor = edge.section;
            while !position.contains_key(&cursor) {
                if !alt_set.insert(cursor) { return Err(fork_shape("分支互相重叠")); }
                alt.push(cursor);
                let way = &sections[cursor].outgoing;
                if way.len() != 1 { return Err(fork_shape("分支里还有分岔或死路")); }
                if way[0].gate.final_gate { return Err(fork_shape("终点门在分支上")); }
                cursor = way[0].section;
            }
            if cursor == first_section { return Err(fork_shape("分支跨过起跑线")); }
            if position[&cursor] <= position[&fork] { return Err(fork_shape("分支没有接回前方的主路")); }
            forks.push(Fork { fork, merge: cursor, first: edge.section });
        }
    }
    let orphan = (0..sections.len()).filter(|i| !position.contains_key(i) && !alt_set.contains(i)).collect();
    Ok(RouteLoop { lap, alt, orphan, forks })
}
