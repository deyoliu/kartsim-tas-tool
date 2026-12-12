use super::num::{fr, trunc};
use super::race::Race;
use super::route_state::complete_warp_next_rail_landing;
use super::state::V3;
use super::vec::cross;
use serde::{Deserialize, Serialize};

/// world/route-state.ts railStep, an f32.
const RAIL_STEP: f64 = 0.20000000298023224;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Pose { pub position: V3, pub forward: V3, pub up: V3 }

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarpNext {
    pub phase: u8,
    pub start_ms: f64,
    pub destination: Option<Pose>,
    #[serde(rename = "warpFinishNotified")]
    pub finish_notified: bool,
    #[serde(skip)]
    pub teleported: bool,
}

impl WarpNext {
    pub fn idle(&self) -> bool { self.phase == 0 }
}

fn uint32(x: f64) -> f64 { (trunc(x) as i64 as u32) as f64 }

impl Race<'_> {
    pub fn warp_tag(&mut self, tag: &str, section: usize) {
        if tag != "warpnext:in:next" || self.s.warp.phase != 0 { return; }
        let destination = self.warp_destination(section);
        self.s.warp = WarpNext { phase: 1, start_ms: uint32(self.s.now), destination: Some(destination), finish_notified: false, teleported: self.s.warp.teleported };
        let rt = &mut self.sim.v.runtime;
        rt.automatic_reset_interaction_active = false;
        rt.interaction_active = false;
        rt.press_protected1_c0 = true;
    }

    fn warp_destination(&self, section: usize) -> Pose {
        let sections = &self.sim.track.route.sections;
        let from = &sections[section];
        assert!(from.surface == "warpnext", "warpnext destination: the current route section is not a warpnext one");
        let edge = from.outgoing.first().expect("a warpnext section has an outgoing edge");
        let frame = &sections[edge.section].frames[0];
        let v = |p: crate::resources::route::P| V3::new(p.x as f64, p.y as f64, p.z as f64);
        let (p, f, u) = (v(frame.position), v(frame.forward), v(frame.up));
        let moved = V3::new(fr(f.x * RAIL_STEP), fr(f.y * RAIL_STEP), fr(f.z * RAIL_STEP));
        let position = V3::new(fr(p.x - moved.x), fr(p.y - moved.y), fr(-fr(fr(-p.z) - fr(fr(-f.z) * RAIL_STEP))));
        Pose { position, forward: f, up: u }
    }

    pub fn warp_tick(&mut self) {
        self.s.warp.teleported = false;
        let Some(destination) = self.s.warp.destination else { return };
        let elapsed = uint32(uint32(self.s.now) - self.s.warp.start_ms);
        match self.s.warp.phase {
            1 if elapsed >= 500.0 => self.s.warp.phase = 2,
            2 if elapsed >= 2500.0 => self.s.warp.phase = 3,
            3 if elapsed >= 3000.0 => {
                self.s.warp.phase = 4;
                self.warp_teleport(&destination);
            }
            4 => {
                if elapsed >= 4000.0 && !self.s.warp.finish_notified {
                    self.s.warp.finish_notified = true;
                    let rt = &mut self.sim.v.runtime;
                    rt.automatic_reset_interaction_active = true;
                    rt.interaction_active = true;
                    rt.full_physics_bypass = false;
                }
                if elapsed >= 4375.0 {
                    let teleported = self.s.warp.teleported;
                    self.s.warp = WarpNext { teleported, ..WarpNext::default() };
                }
            }
            _ => {}
        }
    }

    fn warp_teleport(&mut self, pose: &Pose) {
        let v = &mut self.sim.v;
        v.body.position = pose.position;
        v.body.forward = pose.forward;
        v.body.up = pose.up;
        let forward = V3::new(pose.forward.x, fr(-pose.forward.z), pose.forward.y);
        let up = V3::new(pose.up.x, fr(-pose.up.z), pose.up.y);
        let side = cross(forward, up);
        let reverse_side = V3::new(fr(-side.x), fr(-side.y), fr(-side.z));
        v.body.right = V3::new(reverse_side.x, reverse_side.z, fr(-reverse_side.y));
        v.body.linear_velocity = V3::ZERO;
        v.body.angular_velocity = V3::ZERO;
        self.sim.sync_vehicle_presentation();
        self.sim.v.runtime.press_protected1_c0 = false;
        // route-surface-listener.ts applyWarpNextAction: completeWarpNextRailLanding (a ski lift that ends on a rail), then the position anchor.
        let track = self.sim.track;
        let mut tags = Vec::new();
        if complete_warp_next_rail_landing(&track.route, self.laps, &mut self.s.route, |tag, section| tags.push((tag.to_owned(), section))) {
            self.deliver_route_tags(tags);
            self.sim.v.state.track_progress = self.s.route.distance;
        }
        self.s.previous_position = self.sim.v.body.position;
        self.s.warp.teleported = true;
    }
}
