//! world/route-state.ts (resetRouteState, updateRoute), world/gates.ts and world/route.ts projectSectionDistance and sampleRoute:
//! the kart's section, lap and distance along the course.
use super::num::fr;
use super::state::V3;
use crate::resources::route::{Gate, Section, TrackRoute, P};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteState {
    pub section: usize,
    pub lap: f64,
    pub local_distance: f64,
    pub completed_distance: f64,
    pub distance: f64,
    pub reset_aux68: f64,
    pub reset_aux74: f64,
    pub reset_aux80: f64,
    #[serde(rename = "resetAux8C")]
    pub reset_aux8c: f64,
}

fn v(p: P) -> V3 { V3::new(p.x as f64, p.y as f64, p.z as f64) }
fn subtract(a: V3, b: V3) -> V3 { V3::new(fr(a.x - b.x), fr(a.y - b.y), fr(a.z - b.z)) }

/// routeDot: x, then z (as -a.z * -b.z), then y, each product rounded to f32.
fn route_dot(a: V3, b: V3) -> f64 {
    let x = fr(a.x * b.x);
    let z = fr(fr(-a.z) * fr(-b.z));
    let y = fr(a.y * b.y);
    fr(fr(x + z) + y)
}

fn route_length(a: V3) -> f64 {
    let x2 = fr(a.x * a.x);
    let z2 = fr(a.z * a.z);
    let y2 = fr(a.y * a.y);
    fr(fr(fr(x2 + z2) + y2).sqrt())
}

fn route_unit(a: V3) -> V3 {
    let length = route_length(a);
    if length == 0.0 { return V3::new(1.0, 1.0, -1.0); }
    let negative_z = fr(-a.z);
    V3::new(fr(a.x / length), fr(a.y / length), fr(-fr(negative_z / length)))
}

/// sampleRoute's point, `lookahead` metres along the route from (`section`, `local_distance`), taking each section's
/// first outgoing edge; None when it is not sampled (the AI driver's observation, tools/tas-ai-driver.mjs).
pub fn sample_route(sections: &[Section], section: usize, local_distance: f64, lookahead: f64) -> Option<V3> {
    sample_route_frame(sections, section, local_distance, lookahead).1.map(|s| s.point)
}

/// A sampled spot of the route: its point, and the direction and up vector interpolated the same way.
#[derive(Clone, Copy)]
pub struct RouteSample { pub point: V3, pub direction: V3, pub up: V3 }

/// world/route.ts sampleRoute (outgoing choice 0): the section the sample falls in, and the sample (None when no frame pair holds it).
pub fn sample_route_frame(sections: &[Section], section: usize, local_distance: f64, lookahead: f64) -> (usize, Option<RouteSample>) {
    let (mut k, mut local) = (section, local_distance);
    let mut remaining = fr(if lookahead > 0.0 { lookahead } else { 0.0 });
    let mut visited: Vec<usize> = Vec::new();
    while remaining > 0.0 {
        let s = &sections[k];
        if fr(local + remaining) <= s.length as f64 { break; }
        let next = fr(remaining - fr(s.length as f64 - local));
        if next < remaining { visited.clear(); } else {
            if visited.contains(&k) { super::unported("rail route lookahead without progress"); }
            visited.push(k);
        }
        remaining = next;
        if s.outgoing.is_empty() { super::unported("rail route lookahead without an outgoing edge"); }
        k = s.outgoing[0].section;
        local = 0.0;
    }
    local = fr(local + remaining);
    let s = &sections[k];
    let mut preceding = 0.0;
    for pair in s.frames.windows(2) {
        let (a, b) = (v(pair[0].position), v(pair[1].position));
        let d = subtract(b, a);
        let length = route_length(d);
        let end = fr(preceding + length);
        if local >= preceding && local <= end {
            let fraction = fr(fr(local - preceding) / length);
            let lerp = |a: V3, b: V3| { let d = subtract(b, a); V3::new(fr(a.x + fr(d.x * fraction)), fr(a.y + fr(d.y * fraction)), fr(a.z + fr(d.z * fraction))) };
            let (first, second) = (&pair[0], &pair[1]);
            return (k, Some(RouteSample { point: lerp(v(first.position), v(second.position)), direction: lerp(v(first.forward), v(second.forward)), up: lerp(v(first.up), v(second.up)) }));
        }
        preceding = end;
    }
    (k, None)
}

/// projectSectionDistance: the kart projected onto the section's frame polyline.
pub fn project_section_distance(position: V3, section: &Section) -> f64 {
    let frames = &section.frames;
    if frames.is_empty() { return 0.0; }
    let mut after = 0;
    while after < frames.len() && !(route_dot(subtract(position, v(frames[after].position)), v(frames[after].forward)) < 0.0) { after += 1; }
    if after == 0 { return 0.0; }
    let mut distance = 0.0;
    let mut before = 0;
    while before + 1 < after {
        distance = fr(distance + fr(route_length(subtract(v(frames[before + 1].position), v(frames[before].position)))));
        before += 1;
    }
    let from = v(frames[before].position);
    let local = if after == frames.len() {
        route_dot(subtract(position, from), v(frames[before].forward))
    } else {
        let segment = subtract(v(frames[after].position), from);
        if route_length(segment) > fr(0.10000000149011612) {
            let l = route_dot(subtract(position, from), route_unit(segment));
            if l < 0.0 { 0.0 } else { l }
        } else {
            route_dot(subtract(position, from), v(frames[before].forward))
        }
    };
    distance = fr(distance + fr(local));
    let length = section.length as f64;
    if distance > length { length } else { distance }
}

/// gates.ts clientCross: a cross product in the client convention (negative stored z).
fn client_cross(a: V3, b: V3) -> V3 {
    let (ax, az, ay) = (a.x, fr(-a.z), a.y);
    let (bx, bz, by) = (b.x, fr(-b.z), b.y);
    let x = fr(fr(az * by) - fr(ay * bz));
    let encoded_z = fr(fr(ay * bx) - fr(ax * by));
    let y = fr(fr(ax * bz) - fr(az * bx));
    V3::new(x, y, fr(-encoded_z))
}

/// gates.ts crossesTriangle: segment/triangle intersection.
fn crosses_triangle(triangle: &[P; 3], start: V3, motion: V3) -> bool {
    let first = v(triangle[0]);
    let edge_a = subtract(v(triangle[1]), first);
    let edge_b = subtract(v(triangle[2]), first);
    let perpendicular = client_cross(motion, edge_b);
    let divisor = route_dot(edge_a, perpendicular);
    if divisor > -fr(0.0001) && divisor < 0.0001 { return false; }
    let reciprocal = fr(1.0 / divisor);
    let from_first = subtract(start, first);
    let u = fr(route_dot(from_first, perpendicular) * reciprocal);
    if u < 0.0 || u > 1.0 { return false; }
    let cross = client_cross(from_first, edge_a);
    let w = fr(route_dot(motion, cross) * reciprocal);
    if w < 0.0 || fr(u + w) > 1.0 { return false; }
    let fraction = fr(route_dot(edge_b, cross) * reciprocal);
    (0.0..=1.0).contains(&fraction)
}

/// gates.ts routeGateCrossing: 1 forward, -1 reverse, 0 none.
pub fn route_gate_crossing(gate: &Gate, previous: V3, current: V3) -> i32 {
    let motion = subtract(current, previous);
    if !crosses_triangle(&gate.triangles[0], previous, motion) && !crosses_triangle(&gate.triangles[1], previous, motion) { return 0; }
    if route_dot(motion, v(gate.normal)) >= 0.0 { 1 } else { -1 }
}

/// resetRouteState.
pub fn reset_route_state(route: &TrackRoute, position: V3) -> RouteState {
    let last = &route.sections[route.last_section];
    let local_distance = project_section_distance(position, last);
    let length = last.length as f64;
    RouteState {
        section: route.last_section, lap: 0.0, local_distance,
        completed_distance: -length,
        distance: fr(-length + local_distance),
        reset_aux68: 0.0, reset_aux74: 0.0, reset_aux80: 0.0, reset_aux8c: 0.0,
    }
}

/// updateRoute: gate transitions, then the projection onto the active section. `on_tag` receives the
/// surface tags of the sections entered and left.
pub fn update_route(route: &TrackRoute, lap_target: f64, state: &mut RouteState, previous: V3, current: V3, mut on_tag: impl FnMut(&str, usize)) {
    let sections = &route.sections;
    let initial_lap = state.lap;
    let mut section_index = state.section;
    let mut lap = state.lap;
    let mut completed = state.completed_distance;
    let mut moved_forward = false;
    let mut transitions = 0;
    let mut self_loop = false;
    let mut tag = |surface: &str, way: &str, section: usize| { if !surface.is_empty() { on_tag(&format!("{surface}:{way}"), section); } };

    loop {
        let mut crossed = false;
        let section = &sections[section_index];
        for edge in &section.outgoing {
            let mut crossing = route_gate_crossing(&edge.gate, previous, current) > 0;
            if !crossing {
                for following in &sections[edge.section].outgoing {
                    if following.section == section_index { continue; }
                    if route_gate_crossing(&following.gate, previous, current) > 0 { crossing = true; break; }
                }
            }
            if !crossing { continue; }
            completed = fr(completed + section.length as f64);
            let (from, to) = (section_index, edge.section);
            let (old_surface, new_surface) = (&sections[from].surface, &sections[to].surface);
            if old_surface != new_surface { tag(old_surface, "out:next", from); }
            section_index = to;
            if to == route.first_section || (edge.gate.final_gate && initial_lap == lap_target) { lap += 1.0; }
            if old_surface != new_surface { tag(new_surface, "in:next", to); }
            moved_forward = true;
            crossed = true;
            if from == section_index { self_loop = true; }
            break;
        }
        if !crossed || self_loop { break; }
        transitions += 1;
        if transitions > sections.len() * 2 + 1 { panic!("route forward transition cycle does not converge"); }
    }

    if !moved_forward {
        loop {
            let mut crossed = false;
            let section = &sections[section_index];
            for edge in &section.incoming {
                if route_gate_crossing(&edge.gate, previous, current) >= 0 { continue; }
                let (from, to) = (section_index, edge.section);
                let (old_surface, new_surface) = (&sections[from].surface, &sections[to].surface);
                if old_surface != new_surface { tag(old_surface, "out:prev", from); }
                section_index = to;
                completed = fr(completed - sections[to].length as f64);
                if from == route.first_section { lap = if lap > 0.0 { lap - 1.0 } else { 0.0 }; }
                if old_surface != new_surface { tag(new_surface, "in:prev", to); }
                crossed = true;
                if from == section_index { self_loop = true; }
                break;
            }
            if !crossed || self_loop { break; }
            transitions += 1;
            if transitions > sections.len() * 2 + 1 { panic!("route reverse transition cycle does not converge"); }
        }
    }

    let local_distance = project_section_distance(current, &sections[section_index]);
    state.section = section_index;
    state.lap = lap;
    state.local_distance = local_distance;
    state.completed_distance = completed;
    state.distance = fr(completed + local_distance);
}

fn add(a: V3, b: V3) -> V3 { V3::new(fr(a.x + b.x), fr(a.y + b.y), fr(a.z + b.z)) }
fn scale(a: V3, k: f64) -> V3 { V3::new(fr(a.x * k), fr(a.y * k), fr(a.z * k)) }

/// route-state.ts physicsDot: x, then y, then z (unlike routeDot).
fn physics_dot(a: V3, b: V3) -> f64 { fr(fr(fr(a.x * b.x) + fr(a.y * b.y)) + fr(a.z * b.z)) }

/// route-state.ts railStep and routeTolerance, f32 values.
const RAIL_STEP: f64 = 0.20000000298023224;
const ROUTE_TOLERANCE: f64 = 0.10000000149011612;

/// refreshRouteProjection: the kart's distance along its section from where it is now.
pub fn refresh_route_projection(route: &TrackRoute, state: &mut RouteState, position: V3) {
    let local_distance = project_section_distance(position, &route.sections[state.section]);
    state.local_distance = local_distance;
    state.distance = fr(state.completed_distance + local_distance);
}

/// associateRoute: the closest admissible route section when the kart left its own path; false when there is none.
pub fn associate_route(route: &TrackRoute, state: &mut RouteState, position: V3) -> bool {
    let mut selected: Option<usize> = None;
    let mut best_squared = 999999.0;
    let reject_outside_segment = |best_squared: &mut f64, selected: &mut Option<usize>, squared: f64, up: V3, delta: V3| {
        if squared < *best_squared && physics_dot(up, add(delta, scale(up, RAIL_STEP))) > -ROUTE_TOLERANCE {
            *best_squared = squared;
            *selected = None;
        }
    };
    for (section_index, section) in route.sections.iter().enumerate() {
        for pair in section.frames.windows(2) {
            let (start, end) = (&pair[0], &pair[1]);
            let reverse_segment = subtract(v(start.position), v(end.position));
            let from_end = subtract(position, v(end.position));
            let along_end = physics_dot(reverse_segment, from_end);
            if along_end < 0.0 {
                reject_outside_segment(&mut best_squared, &mut selected, physics_dot(from_end, from_end), v(end.up), from_end);
                continue;
            }
            let from_start = subtract(position, v(start.position));
            if physics_dot(scale(reverse_segment, -1.0), from_start) < 0.0 {
                reject_outside_segment(&mut best_squared, &mut selected, physics_dot(from_start, from_start), v(start.up), from_start);
                continue;
            }
            let fraction = along_end / physics_dot(reverse_segment, reverse_segment);
            let foot = add(v(end.position), scale(reverse_segment, fraction));
            let delta = subtract(position, foot);
            let squared = physics_dot(delta, delta);
            if squared < best_squared && physics_dot(v(end.up), add(delta, scale(v(end.up), RAIL_STEP))) > -ROUTE_TOLERANCE {
                best_squared = squared;
                selected = Some(section_index);
            }
        }
    }
    let Some(selected) = selected else { return false };
    let local_distance = project_section_distance(position, &route.sections[selected]);
    state.section = selected;
    state.local_distance = local_distance;
    state.distance = fr(state.completed_distance + local_distance);
    true
}

/// completeRailContactLanding: the kart touches a rail road while its section is not a rail but one of its outgoing edges is. The nearest
/// such rail polyline within `capture` metres becomes the section. `on_tag` gets `<surface>:out:next` and `<surface>:in:next` with the section's index.
pub fn complete_rail_contact_landing(route: &TrackRoute, lap_target: f64, capture: f64, state: &mut RouteState, position: V3, mut on_tag: impl FnMut(&str, usize)) -> bool {
    let sections = &route.sections;
    let section = &sections[state.section];
    if section.surface.contains("rail") { return false; }
    let rail_edges: Vec<_> = section.outgoing.iter().filter(|e| sections[e.section].surface.contains("rail")).collect();
    if rail_edges.is_empty() { return false; }
    let mut selected = None;
    let mut best_squared = fr(capture * capture);
    for edge in &rail_edges {
        for pair in sections[edge.section].frames.windows(2) {
            let start = v(pair[0].position);
            let segment = subtract(v(pair[1].position), start);
            let length_squared = physics_dot(segment, segment);
            let fraction = if length_squared > 0.0 { 0f64.max(1f64.min(physics_dot(subtract(position, start), segment) / length_squared)) } else { 0.0 };
            let offset = subtract(position, add(start, scale(segment, fraction)));
            let distance_squared = physics_dot(offset, offset);
            if distance_squared < best_squared { best_squared = distance_squared; selected = Some(*edge); }
        }
    }
    let Some(selected) = selected else { return false };
    let rail = &sections[selected.section];
    let from = state.section;
    if !section.surface.is_empty() { on_tag(&format!("{}:out:next", section.surface), from); }
    let completed_distance = fr(state.completed_distance + section.length as f64);
    let local_distance = project_section_distance(position, rail);
    let next_lap = selected.section == route.first_section || (selected.gate.final_gate && state.lap == lap_target);
    state.section = selected.section;
    state.lap = if next_lap { state.lap + 1.0 } else { state.lap };
    state.local_distance = local_distance;
    state.completed_distance = completed_distance;
    state.distance = fr(completed_distance + local_distance);
    on_tag(&format!("{}:in:next", rail.surface), selected.section);
    true
}

/// completeWarpNextRailLanding: a warpnext section whose next section is a rail moves the route onto it.
pub fn complete_warp_next_rail_landing(route: &TrackRoute, lap_target: f64, state: &mut RouteState, mut on_tag: impl FnMut(&str, usize)) -> bool {
    let sections = &route.sections;
    let section = &sections[state.section];
    if section.surface != "warpnext" { return false; }
    let edge = &section.outgoing[0];
    let next = &sections[edge.section];
    if !next.surface.contains("rail") { return false; }
    on_tag("warpnext:out:next", state.section);
    let completed_distance = fr(state.completed_distance + section.length as f64);
    let next_lap = edge.section == route.first_section || (edge.gate.final_gate && state.lap == lap_target);
    state.section = edge.section;
    state.lap = if next_lap { state.lap + 1.0 } else { state.lap };
    state.local_distance = 0.0;
    state.completed_distance = completed_distance;
    state.distance = completed_distance;
    on_tag(&format!("{}:in:next", next.surface), edge.section);
    true
}
