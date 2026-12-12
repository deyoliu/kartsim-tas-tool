//! What the physics reads from a track, hashed per part like tools/track-structure.mjs, which prints the same lines
//! from KartSim's own loader (issue #8 P2b). Usage: track-structure <KartSim dir> <track id>...
//! Per track: the SHA-256 of track.1s, then of the collision triangles, the route sections and the start pose, with
//! every number hashed as its f64 bits, so the lines match only if every value is bit-identical.
//! --surfaces lists each track's distinct road attributes with their triangle counts, and its section surfaces, instead.
//! --obstacles lists each track's moving obstacles instead, in the layout of `tools/tas-obstacles.mjs list` up to its ", gap to route"
//! part (#34 phase 1: the two must be equal); --obstacles --prs adds what their PRS animations use (cycle modes, key types) and why
//! the other movables are not obstacles. --more <dir> (repeatable) adds folders to look for game containers in, after the mirror.
use kart_core::physics::{moving_obstacle::admit, moving_obstacles::{press_name, ObstacleSet}, track_prs_animation::Rotation};
use kart_core::resources::game_files::GameFiles;
use kart_core::resources::route::{self, Edge, P};
use kart_core::resources::track_file::{self, Xml};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Default)]
struct Bytes(Sha256);
impl Bytes {
    fn f32(&mut self, v: f32) { self.0.update((v as f64).to_le_bytes()); }
    fn u32(&mut self, v: u32) { self.0.update(v.to_le_bytes()); }
    fn str(&mut self, s: &str) { self.u32(s.len() as u32); self.0.update(s.as_bytes()); }
    fn vec(&mut self, p: P) { self.f32(p.x); self.f32(p.y); self.f32(p.z); }
    fn xml(&mut self, x: &Xml) {
        self.str(&x.name); self.str(&x.text);
        self.u32(x.attributes.len() as u32);
        for (k, v) in &x.attributes { self.str(k); self.str(v); }
        self.u32(x.children.len() as u32);
        for c in &x.children { self.xml(c); }
    }
    fn hex(self) -> String { format!("{:x}", self.0.finalize()) }
}

fn hashes(r: &route::TrackRoute) -> [String; 3] {
    let mut w = Bytes::default();
    w.u32(r.collision_triangles.len() as u32);
    for t in &r.collision_triangles {
        for v in [t.a, t.b, t.c, t.normal, t.auxiliary_direction] { w.vec(v); }
        let d = &t.descriptor;
        w.str(d.texture_name.as_deref().map_or("", |s| s.as_str()));
        w.xml(&d.road);
        w.str(d.declared_at.class); w.str(&d.declared_at.name);
    }
    let triangles = w.hex();

    let mut w = Bytes::default();
    w.u32(r.sections.len() as u32); w.u32(r.first_section as u32); w.u32(r.last_section as u32);
    let link = |w: &mut Bytes, l: &Edge| {
        w.u32(l.section as u32);
        w.u32(l.gate.triangles.len() as u32);
        for tri in &l.gate.triangles { for &v in tri { w.vec(v); } }
        w.vec(l.gate.normal); w.u32(l.gate.final_gate as u32); w.str(&l.gate.name);
    };
    for s in &r.sections {
        w.u32(s.sequence_index as u32);
        w.u32(s.frames.len() as u32);
        for f in &s.frames { w.vec(f.position); w.vec(f.forward); w.vec(f.up); }
        w.f32(s.length); w.str(&s.surface);
        w.u32(s.outgoing.len() as u32); for l in &s.outgoing { link(&mut w, l); }
        w.u32(s.incoming.len() as u32); for l in &s.incoming { link(&mut w, l); }
    }
    let sections = w.hex();

    let mut w = Bytes::default();
    w.vec(r.start.position); w.vec(r.start.forward); w.vec(r.start.up);
    [triangles, sections, w.hex()]
}

/// The moving obstacles of a track, one line per obstacle like `tas-obstacles.mjs list`, and with `prs` what their animations use.
fn obstacles(id: &str, route: &route::TrackRoute, prs: bool) {
    let set = ObstacleSet::of(&route.movables);
    let Some(set) = set else {
        println!("{id}: opens, no moving obstacles the trainer simulates");
        if prs { skipped(id, route); }
        return;
    };
    println!("{id}: {} obstacles, {} triangles", set.animators.len(), set.triangle_count());
    for (i, a) in set.animators.iter().enumerate() {
        println!("  #{i} {}: {} triangles, velFactor {}, press {}", a.name, a.bindings.len(), a.vel_factor, press_name(a.press));
    }
    if !prs { return; }
    use std::collections::BTreeMap;
    let count = |map: &mut BTreeMap<String, usize>, key: String| *map.entry(key).or_insert(0) += 1;
    let (mut modes, mut position, mut rotation, mut scale) = (BTreeMap::new(), BTreeMap::new(), BTreeMap::new(), BTreeMap::new());
    let (mut animated, mut frequency, mut phase, mut negative) = (0, 0, 0, 0);
    for node in &set.nodes {
        let Some(p) = &node.prs else { continue };
        animated += 1;
        count(&mut modes, p.base.cycle_mode.to_string());
        if p.base.frequency != 1.0 { frequency += 1; }
        if p.base.phase_word != 0 { phase += 1; }
        if p.ranges.iter().any(|r| r.0 < 0) { negative += 1; }
        if let Some(c) = &p.position { count(&mut position, c.kind.to_string()); }
        if let Some(c) = &p.scale { count(&mut scale, c.kind.to_string()); }
        match &p.rotation {
            None => {}
            Some(Rotation::Quaternion { .. }) => count(&mut rotation, "quaternion".into()),
            Some(Rotation::Composite(axes)) => count(&mut rotation, format!("composite{:?}", axes.iter().map(|a| a.kind).collect::<Vec<_>>())),
        }
    }
    println!("{id} prs: {} nodes, {animated} animated, cycle modes {modes:?}, position key types {position:?}, rotation {rotation:?}, scale key types {scale:?}, \
        frequency != 1 on {frequency}, phase != 0 on {phase}, a range starting below 0 on {negative}", set.nodes.len());
    skipped(id, route);
}

/// Why the track's other movables are not obstacles (the game's admission, tools/moving-obstacles.mjs).
fn skipped(id: &str, route: &route::TrackRoute) {
    let mut why = std::collections::BTreeMap::new();
    for m in &route.movables {
        let reason = if kart_core::physics::moving_obstacle::item_game_only(&m.property) { Some("item game only".to_string()) } else {
            match admit(m) { Err(e) => Some(e), Ok(a) if a.bindings.is_empty() => Some("no collision triangles".into()), Ok(_) => None }
        };
        if let Some(r) = reason { *why.entry(r).or_insert(0) += 1; }
    }
    println!("{id} movables: {} in all, not obstacles: {why:?}", route.movables.len());
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = std::env::args().collect();
    let surfaces = args.iter().any(|a| a == "--surfaces");
    let list_obstacles = args.iter().any(|a| a == "--obstacles");
    let prs = args.iter().any(|a| a == "--prs");
    args.retain(|a| a != "--surfaces" && a != "--obstacles" && a != "--prs");
    // --more <dir>: more folders of game containers (the trainer's p3553), for a track whose container the mirror holds only as a Git LFS pointer (a track kept in a DataPack is read through the same index).
    let mut more = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(std::path::PathBuf::from(args.remove(i + 1))); args.remove(i); }
    let kartsim = Path::new(&args[1]);
    let files = GameFiles::open(kartsim, &more)?;
    for id in &args[2..] {
        let raw = files.folder_file(id, &["track.1s"])?.ok_or(format!("the game's files have no track.1s for {id}"))?.bytes;
        if !list_obstacles { println!("{id} bytes {:x}", Sha256::digest(&raw)); }
        let route = route::extract(&track_file::parse(&raw)?, false)?;
        if list_obstacles { obstacles(id, &route, prs); continue; }
        if surfaces {
            let mut seen = std::collections::BTreeMap::new();
            for t in &route.collision_triangles {
                let road = &t.descriptor.road;
                let key = road.attributes.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ");
                *seen.entry(key).or_insert(0) += 1;
            }
            for (k, n) in seen { println!("{id} road {n} {k}"); }
            let mut sections = std::collections::BTreeMap::new();
            for s in &route.sections { *sections.entry(s.surface.clone()).or_insert(0) += 1; }
            for (k, n) in sections { println!("{id} section {n} surface={k}"); }
            continue;
        }
        let [triangles, sections, start] = hashes(&route);
        println!("{id} triangles {} {triangles}", route.collision_triangles.len());
        println!("{id} sections {} {sections}", route.sections.len());
        println!("{id} start {start}");
    }
    eprintln!("peak memory {:.1} MB", kart_core::peak_memory_bytes() as f64 / 1048576.0);
    Ok(())
}

