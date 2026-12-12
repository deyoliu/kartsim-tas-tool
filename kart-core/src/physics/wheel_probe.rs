//! driving/wheel-probe.ts: the four wheel rays.
use super::num::{fr, max, min};
use super::state::{DescriptorRef, V3};
use super::vec::{road_dot, scaled, sum};
use super::Sim;

const WHEEL_CORNERS: [(f64, f64); 4] = [(1.0, 1.0), (-1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)];
const WHEEL_HEIGHT: f64 = 0.5;

impl Sim<'_> {
    /// probeVehicleWheels.
    pub fn probe_vehicle_wheels(&mut self, road_only: bool) {
        let was_working = self.v.runtime.contact_working;
        self.v.scratch.old_compression = self.v.wheels.compression;
        let w = &mut self.v.wheels;
        self.v.runtime.contact_working = false;
        w.grounded = false;
        w.hit = [false; 4];
        w.average_normal = V3::ZERO;
        w.road_descriptor = None;
        w.rail_contact_descriptor = None;
        w.auxiliary_direction = V3::new(0.0, 1.0, 0.0);
        w.obstacle_ray_hit = false;

        let mut contacts = 0;
        let scale = self.v.runtime.event_scale_primary; // collisionShape.scaleX / scaleY / rawHeight
        let unscaled = scale.x == 1.0 && scale.y == 1.0 && scale.z == 1.0;
        let wheel_position = fr(if unscaled { self.tuning.wheel_position } else { fr(fr(self.tuning.wheel_position) * fr(scale.y)) });
        let body = self.v.body.clone();
        let side = scaled(scaled(body.right, fr(self.shape.raw_half_width)), wheel_position);
        let forward = scaled(scaled(body.forward, fr(self.shape.raw_half_length)), wheel_position);
        self.v.scratch.v0 = side;
        self.v.scratch.v1 = forward;
        let visual_scale_mode = self.vehicle_visual_scale_mode();
        for (wheel, &(side_sign, forward_sign)) in WHEEL_CORNERS.iter().enumerate() {
            let lift = scaled(body.up, WHEEL_HEIGHT);
            let mut origin = sum(body.position, lift);
            let s = scaled(side, side_sign);
            origin = sum(origin, s);
            let f = scaled(forward, forward_sign);
            origin = sum(origin, f);
            self.v.scratch.v4 = f;
            self.v.scratch.v2 = origin;
            let direction = scaled(body.up, fr(-2.0 * WHEEL_HEIGHT));
            self.v.scratch.v3 = direction;
            let special = self.v.runtime.mr_contact || self.v.runtime.hw_contact;
            let hit = self.world_ray(origin, direction, if special { !road_only } else { road_only });
            let w = &mut self.v.wheels;
            let Some(hit) = hit else {
                w.compression[wheel] = 0.0;
                w.compression_delta[wheel] = 0.0;
                self.v.scratch.zero_normals[wheel] = V3::ZERO;
                w.normals[wheel] = V3::ZERO;
                continue;
            };
            w.hit[wheel] = true;
            w.grounded = true;
            self.v.runtime.contact_working = true;
            w.obstacle_ray_hit = hit.obstacle;
            contacts += 1;
            w.normals[wheel] = hit.normal;
            w.average_normal = sum(w.average_normal, hit.normal);
            let descriptor = hit.descriptor.map(|d| DescriptorRef { descriptor: d });
            if w.rail_contact_descriptor.is_none() && hit.descriptor.is_some_and(|d| self.track.descriptors[d].road.attribute("rail").is_some_and(|r| !r.is_empty())) {
                w.rail_contact_descriptor = descriptor;
            }
            if w.road_descriptor.is_none() {
                w.road_descriptor = descriptor;
                w.auxiliary_direction = hit.auxiliary_direction;
            }
            let penetration = fr(road_dot(hit.point, body.up) - fr(road_dot(body.position, body.up) - WHEEL_HEIGHT));
            let adjusted = if visual_scale_mode == 1.0 { fr(penetration + fr(0.001)) } else { penetration };
            let compression = min(fr(2.0 * WHEEL_HEIGHT), max(0.0, adjusted));
            w.compression[wheel] = compression;
            w.compression_delta[wheel] = fr(compression - self.v.scratch.old_compression[wheel]);
            if wheel == 0 { w.surface_velocity = sum(w.surface_velocity, hit.surface_velocity); }
        }
        let w = &mut self.v.wheels;
        if contacts > 0 {
            let n = contacts as f64;
            w.average_normal = V3::new(fr(w.average_normal.x / n), fr(w.average_normal.y / n), fr(w.average_normal.z / n));
        }
        let rt = &mut self.v.runtime;
        rt.contact_rising_edge = w.grounded && !was_working;
        rt.landing_motion_trigger = rt.landing_motion_trigger || rt.contact_rising_edge;
        rt.shock_wave_request = rt.shock_wave_request || rt.contact_rising_edge;
        if contacts > 2 { rt.free_orientation_latch = false; }
    }
}
