//! A time-attack race driven by keys, as the TAS tool and the searches run it: tools/keyboard-env.mjs pressKeys
//! and frame, vehicle/normal-race-coordinator.ts run (the kart update, then the route pass), and kart-ai-lab's
//! course progress and finish rule (simulator.mjs).
use super::driving_input::{Action, Effect, InputAccumulator};
use super::num::{fr, max, min};
use super::route_state::{complete_rail_contact_landing, reset_route_state, update_route, RouteState};
use super::state::{Input, V3};
use super::transform_animation::{TransformAnimation, TransformVisual};
use super::moving_obstacles::START_OBSTACLE_PHASE_MS;
use super::warp_next::WarpNext;
use super::Sim;
use crate::math::{atan2, hypot3};
use crate::resources::route::TrackRoute;
use crate::resources::route_loop::{route_loop, Fork, RouteLoop};
use serde::{Deserialize, Serialize};

const START_WINDOW_MS: f64 = 100.0;
const REPRESS: u8 = 2;
/// Key slots in pressKeys order: steer left, steer right, up, drift, nitro, charger, down.
const KEYS: [Action; 7] = [Action::SteerLeft, Action::SteerRight, Action::Forward, Action::Drift, Action::UseItemOrBooster, Action::GaugeState, Action::Reverse];

/// kart-ai-lab's loadTrack course lengths: the corridor gap after each section and the totals.
pub struct Course { pub gaps: Vec<f64>, pub gap_before: Vec<f64>, pub total_gap: f64, pub length: f64, pub last_lap_gate: Option<(f64, f64)> }

impl Course {
    /// `route` was admitted by `route_loop` (Track::load_from refuses the rest). One lap is the loop of outgoing[0] edges (route_loop.rs):
    /// a fork's other ways are no part of the length, and carry the gaps passed so far along that way; orphan sections get 0.
    pub fn new(route: &TrackRoute) -> Course {
        let n = route.sections.len();
        let RouteLoop { lap, forks, .. } = route_loop(&route.sections, route.first_section).expect("the track's route was admitted when it was loaded");
        let (mut gaps, mut gap_before, mut total_gap) = (vec![0.0; n], vec![0.0; n], 0.0);
        let (mut travelled, mut last_lap_gate) = (0.0, None);
        let mut on_lap = vec![false; n];
        let gap_to = |from: usize, to: usize| {
            let tail = route.sections[from].frames.last().expect("a section has frames").position;
            let next = route.sections[to].frames[0].position;
            hypot3(next.x as f64 - tail.x as f64, next.y as f64 - tail.y as f64, next.z as f64 - tail.z as f64)
        };
        for &cursor in &lap {
            let section = &route.sections[cursor];
            let next_section = section.outgoing[0].section;
            on_lap[cursor] = true;
            gap_before[cursor] = total_gap;
            gaps[cursor] = gap_to(cursor, next_section);
            total_gap += gaps[cursor];
            travelled += section.length as f64;
            if last_lap_gate.is_none() && next_section != route.first_section && section.outgoing[0].gate.final_gate { last_lap_gate = Some((travelled, total_gap)); }
        }
        for Fork { fork, first, .. } in forks {
            let mut before = gap_before[fork] + gap_to(fork, first);
            let mut i = first;
            while !on_lap[i] {
                gap_before[i] = before;
                gaps[i] = gap_to(i, route.sections[i].outgoing[0].section);
                before += gaps[i];
                i = route.sections[i].outgoing[0].section;
            }
        }
        let length = route.sections.iter().enumerate().fold(0.0, |sum, (i, s)| if on_lap[i] { sum + s.length as f64 } else { sum }) + total_gap;
        Course { gaps, gap_before, total_gap, length, last_lap_gate }
    }

    /// keyboard-env finishProgress: what course_progress() reads when the last lap ends.
    pub fn finish_progress(&self, laps: f64) -> f64 {
        match self.last_lap_gate {
            None => self.length * laps,
            Some((travelled, gap_before)) => (self.length - self.total_gap) * (laps - 1.0) + travelled + self.total_gap * laps + gap_before,
        }
    }
}

/// Everything of a race that changes, besides the vehicle; serialized under the names tools/race-dump.mjs uses.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaceState {
    pub input: InputAccumulator,
    pub held: [bool; 7],
    pub animation: TransformAnimation,
    pub route: RouteState,
    pub previous_position: V3,
    pub now: f64,
    pub elapsed: f64,
    pub start_now: f64,
    pub done: bool,
    #[serde(default, skip_serializing_if = "WarpNext::idle")]
    pub warp: WarpNext,
}

pub struct Race<'a> {
    pub sim: Sim<'a>,
    pub s: RaceState,
    pub course: &'a Course,
    pub visual: &'a TransformVisual,
    pub laps: f64,
    /// How long before GO the moving obstacles are anchored (`START_OBSTACLE_PHASE_MS`); race-check's phase control changes it.
    pub obstacle_phase_ms: f64,
}

impl<'a> Race<'a> {
    /// A race at GO for a new or used vehicle (see reset).
    pub fn start(sim: Sim<'a>, course: &'a Course, visual: &'a TransformVisual, laps: f64) -> Race<'a> {
        Race::start_phased(sim, course, visual, laps, START_OBSTACLE_PHASE_MS)
    }

    /// `start` with the obstacles anchored `obstacle_phase_ms` before GO.
    pub fn start_phased(mut sim: Sim<'a>, course: &'a Course, visual: &'a TransformVisual, laps: f64, obstacle_phase_ms: f64) -> Race<'a> {
        let s = Race::place_at_start(&mut sim, 0.0);
        let mut race = Race { sim, s, course, visual, laps, obstacle_phase_ms };
        race.go();
        race
    }

    /// A race that has not run, what keyboard-env holds before its first reset (a new env): the kart on the start, the obstacles never started.
    /// `reset_grid_only` and `place_mid_course` (a practice start) take it from there; `start` is this followed by the countdown.
    pub fn idle(mut sim: Sim<'a>, course: &'a Course, visual: &'a TransformVisual, laps: f64) -> Race<'a> {
        let s = Race::place_at_start(&mut sim, 0.0);
        Race { sim, s, course, visual, laps, obstacle_phase_ms: START_OBSTACLE_PHASE_MS }
    }

    /// keyboard-env reset(0) (after kart-ai-lab's reset, whose own placement it replaces): the kart reset onto the
    /// start frame, snapped to the ground by a ray from 10 m above, one neutral frame at 10000 ms, the board's countdown,
    /// the race at GO.
    /// The vehicle's scratch vectors keep their values, as in KartSim; every frame overwrites them before use.
    pub fn reset(&mut self) { self.reset_at(0.0); }

    /// reset with the grid slot `offset` m along body.right (keyboard-env placeAtStart's argument; training randomizes it).
    pub fn reset_at(&mut self, offset: f64) {
        self.s = Race::place_at_start(&mut self.sim, offset);
        self.go();
    }

    /// keyboard-env reset(offset) of a practice start, up to where placeMidCourse takes over: the grid placement and its
    /// first coordinator run, without the countdown.
    pub fn reset_grid_only(&mut self, offset: f64) {
        self.s = Race::place_at_start(&mut self.sim, offset);
        self.run_coordinator(&Input::default());
    }

    /// keyboard-env placeMidCourse (after reset_grid_only): the kart on the first frame of route `section`, facing along
    /// the route, in lap 1 with `completed` m of the course behind it, going `speed` m/s with `slots` nitro slots filled.
    /// No countdown and no start booster (start_now = -inf); the animation restarts at the clock.
    /// resetRouteState always puts the kart on the last section in lap 0, so the lap-1 route state is set directly.
    pub fn place_mid_course(&mut self, section: usize, completed: f64, speed: f64, slots: usize) {
        let frame = &self.sim.track.route.sections[section].frames[0];
        let (p, f) = (frame.position, frame.forward);
        self.sim.reset_vehicle(p.x as f64, p.y as f64 + 0.3, p.z as f64, atan2(f.x as f64, f.z as f64));
        self.s.route = RouteState { section, lap: 1.0, local_distance: 0.0, completed_distance: completed, distance: completed,
            reset_aux68: 0.0, reset_aux74: 0.0, reset_aux80: 0.0, reset_aux8c: 0.0 };
        self.s.previous_position = self.sim.v.body.position;
        let v = &mut self.sim.v;
        v.body.linear_velocity = V3::new(f.x as f64 * speed, 0.0, f.z as f64 * speed);
        for i in 0..slots { v.runtime.speed_slots[i] = 6.0; }
        self.run_coordinator(&Input::default());
        self.sim.start_obstacles(self.s.now + 16.0); // the trainer's mid-course start (kartenv.ts resetAt)
        self.s.animation = TransformAnimation::new(self.s.now);
        self.sim.set_vehicle_animation_slot(0.0);
        self.s.start_now = f64::NEG_INFINITY;
    }

    fn place_at_start(sim: &mut Sim, offset: f64) -> RaceState {
        sim.stop_obstacles(); // keyboard-env reset: the obstacles stop before kart-ai-lab's reset and the placement's first coordinator step
        let now = 10_000.0;
        let start = &sim.track.route.start;
        let p = |p: crate::resources::route::P| V3::new(p.x as f64, p.y as f64, p.z as f64);
        sim.reset_vehicle_from_route(p(start.position), p(start.forward));
        let (b, r) = (sim.v.body.position, sim.v.body.right);
        let slot = V3::new(fr(fr(r.x * offset) + b.x), fr(fr(r.y * offset) + b.y), fr(fr(r.z * offset) + b.z));
        let ground = sim.track.ray(&mut sim.q, V3::new(slot.x, fr(slot.y + 10.0), slot.z), V3::new(0.0, -100.0, 0.0), false);
        sim.v.body.position = ground.map_or(slot, |hit| hit.point);
        let position = sim.v.body.position;
        RaceState {
            input: InputAccumulator::default(), held: [false; 7], animation: TransformAnimation::new(now),
            route: reset_route_state(&sim.track.route, position), previous_position: position, now, elapsed: 0.0, start_now: now, done: false, warp: WarpNext::default(),
        }
    }

    fn go(&mut self) {
        self.run_coordinator(&Input::default());
        self.sim.set_vehicle_animation_slot(0.0);
        self.countdown();
    }

    /// keyboard-env countdown (issue #11): the AI board's 7 s countdown with the kart locked, the one start of the TAS tool. It is how
    /// upstream's AI clock drives a race (ai-input-file.ts AIFrameClock): the first step at GO - 7000, then 437 steps of 16 ms ending 8 ms
    /// before GO (GO - 6984 ... GO - 8), and GO's step only releases the lock and synchronizes the vehicle clock to GO, it runs no physics
    /// (no coordinator pass). Until 2026-12-12 the tool started with the game's own countdown (grid GO - 6992 ... GO - 16, a coordinator
    /// pass at GO), which settles the locked kart differently; start-census keeps it as the legacy start to measure against.
    fn countdown(&mut self) {
        let (go, neutral) = (self.s.now, Input::default());
        self.sim.v.runtime.race_motion_locked = true;
        self.sim.v.clock.last_ms = 0.0;
        self.sim.start_obstacles(go - self.obstacle_phase_ms);
        self.s.now = go - 7000.0;
        self.run_coordinator(&neutral);
        self.sim.render_obstacles(self.s.now);
        let mut t = go - 7000.0 + 16.0;
        while t < go {
            self.s.now = t;
            self.run_coordinator(&neutral);
            self.sim.render_obstacles(t);
            t += 16.0;
        }
        self.sim.v.runtime.race_motion_locked = false;
        self.s.now = go;
        self.sim.synchronize_vehicle_clock(go);
        self.sim.render_obstacles(go);
    }

    /// keyboard-env pressKeys: key edges through the accumulator, releases first, then presses, in slot order.
    /// `action`: [steer 0-3, up, drift, nitro, charger, down], the last five 0 released, 1 held, 2 re-pressed.
    pub fn press_keys(&mut self, action: &[u8; 6]) {
        let want = [action[0] == 1 || action[0] == 3, action[0] == 2 || action[0] == 3,
            action[1] >= 1, action[2] >= 1, action[3] >= 1, action[4] >= 1, action[5] >= 1];
        let repress: [bool; 7] = std::array::from_fn(|i| i >= 2 && action[i - 1] == REPRESS && self.s.held[i]);
        let mut events = Vec::with_capacity(8);
        for i in 0..7 { if (self.s.held[i] && !want[i]) || repress[i] { events.push((KEYS[i], false)); } }
        for i in 0..7 { if (!self.s.held[i] && want[i]) || repress[i] { events.push((KEYS[i], true)); } }
        self.s.held = want;
        let in_start_window = (self.s.now - self.s.start_now).abs() <= START_WINDOW_MS;
        let sim = &mut self.sim;
        self.s.input.dispatch(&events, &mut |effect, input: &mut InputAccumulator| {
            let snapshot = input.snapshot();
            sim.handle_vehicle_driving_command(effect, &snapshot);
            if in_start_window && matches!(effect, Effect::ForwardDown | Effect::ForwardUp) { sim.start_vehicle_race_booster(); }
        });
    }

    /// keyboard-env frame: one 16 ms frame with the keys held now.
    pub fn frame(&mut self) { self.frame_counting(&mut 0.0); }

    /// frame, adding to `spent` the nitro slots the coordinator's step used (keyboard-env frame's barsSpent: measured
    /// before updateModeInventory, which can fill one again).
    pub fn frame_counting(&mut self, spent: &mut f64) {
        self.s.now += 16.0;
        self.s.elapsed += 16.0;
        let input = self.s.input.snapshot();
        let before = self.filled_slots();
        self.run_coordinator(&input);
        self.sim.render_obstacles(self.s.now);
        *spent += max(0.0, before - self.filled_slots());
        self.sim.update_vehicle_mode_inventory();
        self.warp_tick(); // driving-loop.ts: the warp controller runs after the physics step, before the animation
        let animation_input = self.sim.consume_vehicle_kart_animation_input();
        let enabled = self.sim.tuning.use_transform_booster;
        let slot = self.s.animation.update(self.visual, enabled, self.s.now, animation_input);
        self.sim.set_vehicle_animation_slot(slot);
        if self.s.route.lap > self.laps && self.course_progress() > self.course.finish_progress(self.laps) * 0.98 { self.s.done = true; }
    }

    /// keyboard-env filledSlots: the speed slots holding something.
    pub fn filled_slots(&self) -> f64 { self.sim.v.runtime.speed_slots.iter().filter(|&&s| s >= 0.0).count() as f64 }

    /// NormalRaceCoordinator.run: the kart update, the obstacles' update at the kart's new position, the course's route pass, the kart's
    /// pairing with the obstacles near it, then the position anchor and the obstacle commit (normal-coordinator.ts: update, pairs, commit).
    /// Public for start-census, which rebuilds the countdown variants from these steps.
    pub fn run_coordinator(&mut self, input: &Input) {
        // The kart reads and moves the route state while it updates (rail frames, capture, leaving a rail): lend it.
        std::mem::swap(&mut self.sim.route, &mut self.s.route);
        self.sim.advance_vehicle_frame(self.s.now, input);
        std::mem::swap(&mut self.sim.route, &mut self.s.route);
        self.sim.update_obstacles(self.s.now);
        let current = self.sim.v.body.position;
        let route = &self.sim.track.route;
        let mut tags = Vec::new();
        update_route(route, self.laps, &mut self.s.route, self.s.previous_position, current, |tag, section| tags.push((tag.to_owned(), section)));
        self.deliver_route_tags(tags);
        // A kart touching a rail road from a section that leads to a rail is landed on it (the coordinator's completeRailContactLanding).
        if self.sim.v.wheels.rail_contact_descriptor.is_some() {
            let track = self.sim.track;
            let capture = track.rail.as_ref().expect("rail contact landing needs the track's capture distance").capture_distance;
            let mut tags = Vec::new();
            complete_rail_contact_landing(&track.route, self.laps, capture, &mut self.s.route, current, |tag, section| tags.push((tag.to_owned(), section)));
            self.deliver_route_tags(tags);
        }
        self.sim.v.state.track_progress = self.s.route.distance;
        let pairs = self.sim.register_obstacle_pair();
        self.s.previous_position = self.sim.v.body.position;
        self.sim.commit_obstacle_snapshot(pairs);
    }

    /// The tags a route pass emitted, in order: the kart handles each (rails), then the warp controller sees it (the coordinator's callback and surfaceTagSink).
    pub(super) fn deliver_route_tags(&mut self, tags: Vec<(String, usize)>) {
        for (tag, section) in tags {
            self.sim.handle_vehicle_route_surface_tag(&tag);
            self.warp_tag(&tag, section);
        }
    }

    /// kart-ai-lab courseProgress: route distance plus the corridor gaps between sections.
    pub fn course_progress(&self) -> f64 {
        let route = &self.s.route;
        let sections = &self.sim.track.route.sections;
        let section = &sections[route.section];
        let a = section.frames.last().expect("a section has frames").position;
        let b = sections[section.outgoing[0].section].frames[0].position;
        let p = self.sim.v.body.position;
        let (ax, az) = (a.x as f64, a.z as f64);
        let (dx, dz) = (b.x as f64 - ax, b.z as f64 - az);
        let denominator = dx * dx + dz * dz;
        let fraction = max(0.0, min(1.0, ((p.x - ax) * dx + (p.z - az) * dz) / if denominator != 0.0 && !denominator.is_nan() { denominator } else { 1.0 }));
        let extension = if route.local_distance >= section.length as f64 - 0.01 { fraction * self.course.gaps[route.section] } else { 0.0 };
        route.distance + (route.lap - 1.0) * self.course.total_gap + self.course.gap_before[route.section] + extension
    }
}
