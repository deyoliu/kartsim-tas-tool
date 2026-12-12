//! driving/special-road.ts: magnet (MR) and high-wall (HW) road strips.
use super::state::V3;
use super::vec::{scaled, sum};
use super::Sim;

const BODY_HALF_HEIGHT: f64 = 0.5;
const RAY_WIDTH: f64 = 0.800000011920929;
const STANDARD_GRAVITY: f64 = -58.80000305175781;

impl Sim<'_> {
    /// scanSpecialRoadSurfaces: magnet road first, then high wall.
    pub fn scan_special_road_surfaces(&mut self) {
        let _ = self.scan_special_road_strip("MR", -2.0) || self.scan_special_road_strip("HW", -10.0);
    }

    /// scanSpecialRoadStrip.
    pub fn scan_special_road_strip(&mut self, prefix: &str, _ray_length: f64) -> bool {
        let (right, forward, up) = (self.v.body.right, self.v.body.forward, self.v.body.up);
        self.v.scratch.v0 = right;
        self.v.scratch.v1 = forward;
        self.v.scratch.v2 = up;
        let half_up = scaled(up, BODY_HALF_HEIGHT);
        self.v.scratch.v3 = half_up;
        let along = scaled(scaled(forward, self.shape.raw_half_length), RAY_WIDTH);
        self.v.scratch.v11 = along;
        let probe_origin = sum(sum(self.v.body.position, along), half_up);
        self.v.scratch.v4 = probe_origin;
        let initial_ray = scaled(half_up, -2.0);
        self.v.scratch.v10 = initial_ray;
        if let Some(hit) = self.world_ray(probe_origin, initial_ray, true) {
            self.v.wheels.road_descriptor = hit.descriptor.map(|d| super::state::DescriptorRef { descriptor: d });
        }
        let matches = self.surface().is_some_and(|s| s.encode_utf16().take(2).eq(prefix.encode_utf16()) && s.encode_utf16().count() >= 2);
        let rt = &mut self.v.runtime;
        if !matches {
            if prefix == "MR" { rt.mr_contact = false; } else { rt.hw_contact = false; }
            rt.gravity = V3::new(0.0, STANDARD_GRAVITY, -0.0);
            return false;
        }
        super::unported("special road (MR/HW) contact")
    }
}

