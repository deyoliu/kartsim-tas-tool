//! The track as the physics queries it: KartSim's StaticTrackSurface (world/static-track-surface.ts) with the dense grid
//! of tools/fast-track-query.mjs. `query_best` is the static surface alone; world/collision-routing.ts's ray (static road, the still
//! moving roads, then the moving obstacles) is `Track::ray` and `Sim::world_ray` (collision_routing.rs). Tracks with roads that move or events are refused.
//! Candidates are visited in the original's first-seen order (cells by y then x, each cell's triangles by index) with
//! its tie rule (a later equal fraction wins), so every query answers bit for bit what KartSim's does.
use super::moving_obstacles::ObstacleSet;
use super::moving_track_surface::MovingTrackSurface;
use super::num::{fr, max, max3, min, min3, trunc};
use super::state::{Obb, V3};
use crate::resources::rail::RailData;
use crate::resources::route::{CollisionTriangle, RoadDescriptor, TrackRoute, P};
use std::collections::HashMap;
use std::sync::Arc;

pub struct Triangle { pub a: V3, pub b: V3, pub c: V3, pub normal: V3, pub auxiliary_direction: V3, pub descriptor: usize }

/// queryTrackRay's hit. KartSim returns one shared object that the next query overwrites; callers here get a copy.
/// An obstacle's hit (`obstacle`, ObstacleSurface.buildHit) has no road descriptor.
#[derive(Clone, Copy, Debug)]
pub struct RayHit { pub point: V3, pub normal: V3, pub fraction: f64, pub descriptor: Option<usize>, pub auxiliary_direction: V3, pub surface_velocity: V3, pub obstacle: bool }

/// queryTrackObb's overlap.
#[derive(Clone, Copy, Debug)]
pub struct Overlap { pub point: V3, pub normal: V3, pub descriptor: usize }

pub struct Track {
    pub route: TrackRoute,
    pub triangles: Vec<Triangle>,
    /// Road descriptors in first-use order over the collision triangles, then over the still roads' (the physics dump's indices).
    pub descriptors: Vec<Arc<RoadDescriptor>>,
    /// The roads tagged movable that never move, run as the game's MovingTrackSurface (None without any).
    pub moving: Option<MovingTrackSurface>,
    /// The track's moving obstacles (None without any); phase 3 of #34 hooks them into the race.
    pub obstacles: Option<ObstacleSet>,
    /// The rail registry and capture distance, on a track with a rail road (`load_from` fills them; None without one, as in the game's track data).
    pub rail: Option<RailData>,
    grid: Grid,
}

struct Grid { x0: i64, y0: i64, x1: i64, y1: i64, width: i64, start: Vec<u32>, ids: Vec<u32>, edges: Vec<[f64; 9]>, wall: Vec<bool> }

/// Per-query scratch: a stamp per triangle instead of the original's Set.
pub struct QueryScratch { stamp: Vec<u32>, generation: u32, list: Vec<u32> }

const QUARTER: f64 = 0.25;
fn cell(value: f64) -> i64 { trunc(fr(value * QUARTER)) as i64 }
fn v(p: P) -> V3 { V3::new(p.x as f64, p.y as f64, p.z as f64) }

#[derive(Clone, Copy)]
struct P2 { x: f64, y: f64 }

fn classify_against_edge(points: &[P2], start: P2, end: P2) -> i32 {
    let dx = fr(end.x - start.x);
    let dy = fr(end.y - start.y);
    let negative_dx = fr(-dx);
    let (mut positive, mut negative) = (false, false);
    for p in points {
        let ry = fr(p.y - end.y);
        let rx = fr(p.x - end.x);
        let cross = fr(fr(ry * negative_dx) + fr(rx * dy));
        if cross == 0.0 { return 0; }
        if cross > 0.0 { positive = true; }
        if cross < 0.0 { negative = true; }
        if positive && negative { return 0; }
    }
    if positive { 1 } else { -1 }
}

fn separated_by_edge(first: &[P2], second: &[P2]) -> bool {
    let mut previous = first[first.len() - 1];
    for &p in first {
        if classify_against_edge(second, previous, p) > 0 { return true; }
        previous = p;
    }
    false
}

impl Track {
    pub fn load(kartsim: &std::path::Path, id: &str) -> Result<Track, Box<dyn std::error::Error>> { Track::load_from(kartsim, id, &[]) }

    /// `load`, reading the track's files from the first of the mirror's `p3553` folder and `more` that holds them for real
    /// (not missing, not a Git LFS pointer): the TAS tool falls back to the trainer's own copy of the game's files.
    /// A track's model is in its own container, or in a DataPack when it has none (`GameFiles::folder_file`).
    pub fn load_from(kartsim: &std::path::Path, id: &str, more: &[std::path::PathBuf]) -> Result<Track, Box<dyn std::error::Error>> {
        use crate::resources::{game_files::GameFiles, rail, route, track_file};
        let files = GameFiles::open(kartsim, more)?;
        let reverse = id.len() > 4 && id[id.len() - 4..].eq_ignore_ascii_case("_rvs");
        let folder = if reverse { &id[..id.len() - 4] } else { id };
        // The game races a folder's Christmas model when it ships one (xmas-theme.ts xmasTrackModelPath), reverse included.
        let (plain, xmas) = if reverse { ("track_rvs.1s", "track_xmas_rvs.1s") } else { ("track.1s", "track_xmas.1s") };
        let model = files.folder_file(folder, &[xmas, plain])?.ok_or(format!("the game's files have no {plain} for {folder}"))?;
        let route = route::extract(&track_file::parse(&model.bytes)?, reverse)?;
        // kart-tracks.mjs loadFromArchive: the route must be one closed lap, with at most plain forks (route-loop.mjs); Course::new relies on it.
        crate::resources::route_loop::route_loop(&route.sections, route.first_section)?;
        // kart-tracks.mjs loadFromArchive: a track with a rail road gets rail.bml's registry (track_common) and its capture distance (track.bml).
        let has_rail = route.collision_triangles.iter().any(|t| t.descriptor.road.attribute("rail").is_some_and(|r| !r.is_empty()));
        let rail = if has_rail {
            let registry = files.folder_file("common", &["rail.bml"])?.ok_or("the game's files have no track_common rail.bml")?;
            let config = files.folder_file(folder, &["track.bml", "track.xml"])?;
            if config.as_ref().is_some_and(|c| c.name != "track.bml") { return Err("this track's settings are in track.xml, which is not read".into()); }
            Some(RailData { registry: rail::parse_registry(&registry.bytes)?, capture_distance: rail::capture_distance(config.as_ref().map(|c| c.bytes.as_slice()), &model.name)? })
        } else { None };
        let mut track = Track::new(route);
        track.rail = rail;
        Ok(track)
    }

    pub fn new(route: TrackRoute) -> Track {
        let mut descriptors: Vec<Arc<RoadDescriptor>> = Vec::new();
        let mut index_of: HashMap<*const RoadDescriptor, usize> = HashMap::new();
        let triangles: Vec<Triangle> = route.collision_triangles.iter().map(|t: &CollisionTriangle| {
            let descriptor = *index_of.entry(Arc::as_ptr(&t.descriptor)).or_insert_with(|| { descriptors.push(t.descriptor.clone()); descriptors.len() - 1 });
            Triangle { a: v(t.a), b: v(t.b), c: v(t.c), normal: v(t.normal), auxiliary_direction: v(t.auxiliary_direction), descriptor }
        }).collect();
        let still_descriptors: Vec<usize> = route.still_roads.iter().map(|t| {
            *index_of.entry(Arc::as_ptr(&t.triangle.descriptor)).or_insert_with(|| { descriptors.push(t.triangle.descriptor.clone()); descriptors.len() - 1 })
        }).collect();
        let moving = (!route.still_roads.is_empty()).then(|| MovingTrackSurface::rebased(&route.still_roads, &still_descriptors));
        // static-track-surface.ts constructor: 4-unit cells over (x, -z), a triangle in every cell it overlaps.
        let mut cells: HashMap<(i64, i64), Vec<u32>> = HashMap::new();
        for (index, t) in triangles.iter().enumerate() {
            let projected = [t.a, t.b, t.c].map(|p| P2 { x: p.x, y: -p.z });
            let start = |value: f64| cell(value) * 4;
            let first_x = start(min3(projected[0].x, projected[1].x, projected[2].x));
            let first_y = start(min3(projected[0].y, projected[1].y, projected[2].y));
            let last_x = start(max3(projected[0].x, projected[1].x, projected[2].x));
            let last_y = start(max3(projected[0].y, projected[1].y, projected[2].y));
            let oriented = if t.normal.y < 0.0 { [projected[0], projected[2], projected[1]] } else { projected };
            let mut x = first_x;
            while x <= last_x {
                let mut y = first_y;
                while y <= last_y {
                    let (fx, fy) = (x as f64, y as f64);
                    let square = [P2 { x: fx, y: fy }, P2 { x: fx + 4.0, y: fy }, P2 { x: fx + 4.0, y: fy + 4.0 }, P2 { x: fx, y: fy + 4.0 }];
                    if !separated_by_edge(&square, &oriented) && !separated_by_edge(&oriented, &square) {
                        cells.entry((x >> 2, y >> 2)).or_default().push(index as u32);
                    }
                    y += 4;
                }
                x += 4;
            }
        }
        // tools/fast-track-query.mjs buildIndex: a dense grid of cell starts into one id list.
        let (mut x0, mut x1, mut y0, mut y1) = (i64::MAX, i64::MIN, i64::MAX, i64::MIN);
        for &(x, y) in cells.keys() { x0 = x0.min(x); x1 = x1.max(x); y0 = y0.min(y); y1 = y1.max(y); }
        let (width, height) = (x1 - x0 + 1, y1 - y0 + 1);
        let mut start = Vec::with_capacity((width * height + 1) as usize);
        let mut ids = Vec::new();
        for y in 0..height {
            for x in 0..width {
                start.push(ids.len() as u32);
                if let Some(occupants) = cells.get(&(x + x0, y + y0)) { ids.extend_from_slice(occupants); }
            }
        }
        start.push(ids.len() as u32);
        let edges = triangles.iter().map(|t| [t.a.x, t.a.y, t.a.z, fr(t.b.x - t.a.x), fr(t.b.y - t.a.y), fr(t.b.z - t.a.z), fr(t.c.x - t.a.x), fr(t.c.y - t.a.y), fr(t.c.z - t.a.z)]).collect();
        let wall = triangles.iter().map(|t| t.normal.y.abs() < 0.6499999761581421).collect();
        let obstacles = ObstacleSet::of(&route.movables);
        Track { route, triangles, descriptors, moving, obstacles, rail: None, grid: Grid { x0, y0, x1, y1, width, start, ids, edges, wall } }
    }

    pub fn scratch(&self) -> QueryScratch { QueryScratch { stamp: vec![0; self.triangles.len()], generation: 0, list: Vec::with_capacity(256) } }

    /// The triangles of cells x in [min_x, max_x], y in [min_y, max_y], first-seen order, into scratch.list.
    fn gather(&self, s: &mut QueryScratch, min_x: i64, max_x: i64, min_y: i64, max_y: i64) {
        let g = &self.grid;
        s.list.clear();
        s.generation = s.generation.wrapping_add(1);
        if s.generation == 0 { s.stamp.fill(0); s.generation = 1; }
        for y in min_y.max(g.y0)..=max_y.min(g.y1) {
            let row = (y - g.y0) * g.width - g.x0;
            for x in min_x.max(g.x0)..=max_x.min(g.x1) {
                let at = (row + x) as usize;
                for &i in &g.ids[g.start[at] as usize..g.start[at + 1] as usize] {
                    if s.stamp[i as usize] != s.generation { s.stamp[i as usize] = s.generation; s.list.push(i); }
                }
            }
        }
    }

    /// StaticTrackSurface.queryBest: the nearest fraction along the movement and its triangle.
    pub(super) fn query_best(&self, s: &mut QueryScratch, origin: V3, movement: V3, include_walls: bool) -> (f64, Option<usize>) {
        let (ox, oy, oz, mx, my, mz) = (origin.x, origin.y, origin.z, movement.x, movement.y, movement.z);
        let end_x = fr(ox + mx);
        let end_z = fr(oz + mz);
        self.gather(s, cell(min(ox, end_x)), cell(max(ox, end_x)), cell(-max(oz, end_z)), cell(-min(oz, end_z)));
        const EPS: f64 = 0.0001_f32 as f64;
        let (mut best, mut best_i) = (f64::INFINITY, None);
        for &i in &s.list {
            let i = i as usize;
            if !include_walls && self.grid.wall[i] { continue; }
            let [ax, ay, az, abx, aby, abz, acx, acy, acz] = self.grid.edges[i];
            let px = fr(fr(my * acz) - fr(mz * acy));
            let py = fr(fr(mz * acx) - fr(mx * acz));
            let pz = fr(fr(mx * acy) - fr(my * acx));
            let det = fr(fr(fr(abx * px) + fr(aby * py)) + fr(abz * pz));
            if det > -EPS && det < EPS { continue; }
            let inv = fr(1.0 / det);
            let (sx, sy, sz) = (fr(ox - ax), fr(oy - ay), fr(oz - az));
            let u = fr(fr(fr(fr(sx * px) + fr(sy * py)) + fr(sz * pz)) * inv);
            if u < 0.0 || u > 1.0 { continue; }
            let cx = fr(fr(sy * abz) - fr(sz * aby));
            let cy = fr(fr(sz * abx) - fr(sx * abz));
            let cz = fr(fr(sx * aby) - fr(sy * abx));
            let w = fr(fr(fr(fr(mx * cx) + fr(my * cy)) + fr(mz * cz)) * inv);
            if w < 0.0 || fr(u + w) > 1.0 { continue; }
            let fraction = fr(fr(fr(fr(acx * cx) + fr(acy * cy)) + fr(acz * cz)) * inv);
            if !(fraction >= 0.0 && fraction <= 1.0) || fraction > best { continue; }
            best = fraction;
            best_i = Some(i);
        }
        (best, best_i)
    }

    /// surface.queryBest's fraction alone (Infinity: no hit), for lidar that needs no hit point.
    pub fn fraction(&self, s: &mut QueryScratch, origin: V3, movement: V3, include_walls: bool) -> f64 { self.query_best(s, origin, movement, include_walls).0 }

    /// world.rayQuery (collision-routing.ts queryTrackRay) without the obstacles: the static road and the still moving roads.
    /// For legality, the AI's rays and the start's ground ray. The physics asks `Sim::world_ray`, which adds the obstacles.
    pub fn ray(&self, s: &mut QueryScratch, origin: V3, movement: V3, include_walls: bool) -> Option<RayHit> {
        let road = self.query_road(s, origin, movement, include_walls);
        if road.fraction == f64::INFINITY { return None; }
        Some(self.road_hit(origin, movement, &road))
    }

    /// StaticTrackSurface.buildHit of `query_best`'s answer.
    pub(super) fn static_hit(&self, origin: V3, movement: V3, fraction: f64, best: Option<usize>) -> RayHit {
        let t = &self.triangles[best.expect("a finite fraction has a triangle")];
        RayHit {
            point: V3::new(fr(origin.x + fr(movement.x * fraction)), fr(origin.y + fr(movement.y * fraction)), fr(origin.z + fr(movement.z * fraction))),
            normal: t.normal,
            fraction,
            descriptor: Some(t.descriptor),
            auxiliary_direction: t.auxiliary_direction,
            surface_velocity: V3::ZERO,
            obstacle: false,
        }
    }

    /// world.queryObb (queryTrackObb, p3553 box test), appended to `out` in KartSim's order: the moving roads' overlaps, then the static ones.
    pub fn query_obb(&self, s: &mut QueryScratch, obb: &Obb, out: &mut Vec<Overlap>) {
        out.clear();
        if let Some(moving) = &self.moving { moving.query_obb(obb, out); }
        let b = oriented_box_bounds(obb);
        self.gather(s, cell(b[0]), cell(b[3]), cell(b[1]), cell(b[4]));
        for &i in &s.list {
            let t = &self.triangles[i as usize];
            // The y-range test runs per triangle before it is marked visited; the outcome is the same either way.
            if max3(t.a.y, t.b.y, t.c.y) < b[2] || b[5] < min3(t.a.y, t.b.y, t.c.y) { continue; }
            if !triangle_intersects_oriented_box([t.a, t.b, t.c], obb) { continue; }
            out.push(Overlap { point: triangle_centroid([t.a, t.b, t.c]), normal: t.normal, descriptor: t.descriptor });
        }
    }
}

/// obstacle-surface.ts p3553TriangleCentroid.
pub(super) fn triangle_centroid([a, b, c]: [V3; 3]) -> V3 {
    let third = fr(0.3333300054073334);
    V3::new(
        fr(fr(fr(fr(a.x) + fr(b.x)) + fr(c.x)) * third),
        fr(fr(fr(fr(a.y) + fr(b.y)) + fr(c.y)) * third),
        fr(-fr(fr(fr(fr(-a.z) + fr(-b.z)) + fr(-c.z)) * third)),
    )
}

fn project_vertex(x: f64, z: f64, y: f64, axis: V3, flip: bool) -> f64 {
    let ax = fr(if flip { -axis.x } else { axis.x });
    let az = fr(if flip { axis.z } else { -axis.z });
    let ay = fr(if flip { -axis.y } else { axis.y });
    fr(fr(fr(ax * x) + fr(az * z)) + fr(ay * y))
}

fn separated(min_a: f64, max_a: f64, limit: f64) -> bool {
    let low = if max_a > min_a { min_a } else { max_a };
    let high = if max_a > min_a { max_a } else { min_a };
    low > limit || -limit > high
}
fn edge_x(ey: f64, ez: f64, ay: f64, az: f64, by: f64, bz: f64, hy: f64, hz: f64) -> bool {
    separated(fr(fr(ez * ay) - fr(ey * az)), fr(fr(ez * by) - fr(ey * bz)), fr(fr(ez.abs() * hy) + fr(ey.abs() * hz)))
}
fn edge_y(ex: f64, ez: f64, ax: f64, az: f64, bx: f64, bz: f64, hx: f64, hz: f64) -> bool {
    separated(fr(fr(-ez * ax) + fr(ex * az)), fr(fr(-ez * bx) + fr(ex * bz)), fr(fr(ez.abs() * hx) + fr(ex.abs() * hz)))
}
fn edge_z(ex: f64, ey: f64, ax: f64, ay: f64, bx: f64, by: f64, hx: f64, hy: f64) -> bool {
    separated(fr(fr(ey * ax) - fr(ex * ay)), fr(fr(ey * bx) - fr(ex * by)), fr(fr(ey.abs() * hx) + fr(ex.abs() * hy)))
}
fn dot_f32(x: f64, y: f64, z: f64, ox: f64, oy: f64, oz: f64) -> f64 { fr(fr(fr(x * ox) + fr(y * oy)) + fr(z * oz)) }

/// collision-geometry.ts projectedTriangleIntersectsBox.
#[allow(clippy::too_many_arguments)]
fn projected_triangle_intersects_box(ax: f64, ay: f64, az: f64, bx: f64, by: f64, bz: f64, cx: f64, cy: f64, cz: f64, hx: f64, hy: f64, hz: f64) -> bool {
    let (abx, aby, abz) = (fr(bx - ax), fr(by - ay), fr(bz - az));
    let (bcx, bcy, bcz) = (fr(cx - bx), fr(cy - by), fr(cz - bz));
    let (cax, cay, caz) = (fr(ax - cx), fr(ay - cy), fr(az - cz));
    if edge_x(aby, abz, ay, az, cy, cz, hy, hz) || edge_y(abx, abz, ax, az, cx, cz, hx, hz) || edge_z(abx, aby, bx, by, cx, cy, hx, hy)
        || edge_x(bcy, bcz, ay, az, cy, cz, hy, hz) || edge_y(bcx, bcz, ax, az, cx, cz, hx, hz) || edge_z(bcx, bcy, ax, ay, bx, by, hx, hy)
        || edge_x(cay, caz, ay, az, by, bz, hy, hz) || edge_y(cax, caz, ax, az, bx, bz, hx, hz) || edge_z(cax, cay, bx, by, cx, cy, hx, hy)
        || min3(ax, bx, cx) > hx || -hx > max3(ax, bx, cx)
        || min3(ay, by, cy) > hy || -hy > max3(ay, by, cy)
        || min3(az, bz, cz) > hz || -hz > max3(az, bz, cz) {
        return false;
    }
    let nx = fr(fr(aby * bcz) - fr(abz * bcy));
    let ny = fr(fr(abz * bcx) - fr(abx * bcz));
    let nz = fr(fr(abx * bcy) - fr(aby * bcx));
    let plane = -dot_f32(nx, ny, nz, ax, ay, az);
    let near_x = if nx > 0.0 { -hx } else { hx };
    let near_y = if ny > 0.0 { -hy } else { hy };
    let near_z = if nz > 0.0 { -hz } else { hz };
    if fr(dot_f32(nx, ny, nz, near_x, near_y, near_z) + plane) > 0.0 { false } else { fr(dot_f32(nx, ny, nz, -near_x, -near_y, -near_z) + plane) >= 0.0 }
}

/// collision-geometry.ts triangleIntersectsOrientedBox.
pub(super) fn triangle_intersects_oriented_box(vertices: [V3; 3], b: &Obb) -> bool {
    let mut p = [0.0; 9];
    for (k, vertex) in vertices.iter().enumerate() {
        let x = fr(fr(vertex.x) - fr(b.center.x));
        let z = fr(fr(-vertex.z) - fr(-b.center.z));
        let y = fr(fr(vertex.y) - fr(b.center.y));
        p[k * 3] = project_vertex(x, z, y, b.axes[0], false);
        p[k * 3 + 1] = project_vertex(x, z, y, b.axes[1], true);
        p[k * 3 + 2] = project_vertex(x, z, y, b.axes[2], false);
    }
    projected_triangle_intersects_box(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], fr(b.half_extents[0]), fr(b.half_extents[1]), fr(b.half_extents[2]))
}

fn transformed(a: f64, b: f64, c: f64, x: f64, y: f64, z: f64, offset: f64) -> f64 { fr(fr(fr(fr(a * x) + fr(b * y)) + fr(c * z)) + offset) }

/// collision-geometry.ts orientedBoxBounds: [min x, min y, min z, max x, max y, max z] in physics coordinates
/// (x, -z, y of the world).
pub fn oriented_box_bounds(b: &Obb) -> [f64; 6] {
    let [ax, ay, az] = b.axes;
    let (hx, hy, hz) = (fr(b.half_extents[0]), fr(b.half_extents[1]), fr(b.half_extents[2]));
    let (cx, cy, cz) = (fr(b.center.x), fr(-b.center.z), fr(b.center.y));
    let (xx, xy, xz) = (fr(ax.x), fr(-ay.x), fr(az.x));
    let (yx, yy, yz) = (fr(-ax.z), fr(ay.z), fr(-az.z));
    let (zx, zy, zz) = (fr(ax.y), fr(-ay.y), fr(az.y));
    let mut out = [0.0; 6];
    for corner in 0..8 {
        let x = if corner & 4 != 0 { hx } else { -hx };
        let y = if corner & 2 != 0 { hy } else { -hy };
        let z = if corner & 1 != 0 { hz } else { -hz };
        let wx = transformed(xx, xy, xz, x, y, z, cx);
        let wy = transformed(yx, yy, yz, x, y, z, cy);
        let wz = transformed(zx, zy, zz, x, y, z, cz);
        if corner == 0 { out = [wx, wy, wz, wx, wy, wz]; continue; }
        if out[0] > wx { out[0] = wx; }
        if out[1] > wy { out[1] = wy; }
        if out[2] > wz { out[2] = wz; }
        if wx > out[3] { out[3] = wx; }
        if wy > out[4] { out[4] = wy; }
        if wz > out[5] { out[5] = wz; }
    }
    out
}
