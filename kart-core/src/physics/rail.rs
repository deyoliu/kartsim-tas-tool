//! driving/rail-transitions.ts, rail-capture.ts, rail-frame.ts and rail-dynamics.ts (issue #38): a kart on a rail road is caught by a rail
//! (motion mode 1 waiting, 2 captured, 3 settled), rides it in route coordinates, and leaves it (modes 4 to 6, then 0).
//! The rail registry and the capture distance come from the track (`Track::rail`); the route state is the one `Race` lends to the `Sim`.
use super::num::fr;
use super::orientation::relax_matrix_toward_identity;
use super::route_state::{associate_route, refresh_route_projection, sample_route_frame};
use super::state::{DescriptorRef, Input, Vehicle, V3};
use super::vec::{cross, road_dot, road_length, scaled};
use super::Sim;

/// The release's float32 pi (rail-dynamics.ts releasePi).
const RELEASE_PI: f64 = 3.141592025756836;

impl Vehicle {
    /// requestVehicleMotionMode: leaving a captured rail (`lift_from_rail`) stages a lift along the kart's up axis. A request while the
    /// motion mode is 0 does nothing (the road jumps JM/DJ end up here on every track without a rail).
    pub fn request_vehicle_motion_mode(&mut self, lift_from_rail: bool, next_mode: f64) {
        let previous = self.runtime.motion_mode;
        if lift_from_rail && (previous == 2.0 || previous == 3.0) {
            let up = self.body.up;
            self.runtime.staged_external_force = V3::new(fr(up.x * 600_000.0), fr(up.y * 600_000.0), fr(up.z * 600_000.0));
        }
        if previous != 0.0 {
            let rt = &mut self.runtime;
            rt.rail_return_timer = if next_mode == 5.0 { 1.0 } else { 0.10000000149011612 };
            rt.motion_mode = next_mode;
        }
    }
}

impl Sim<'_> {
    /// The rail id of a road descriptor (`roadRail`), None when it has no rail attribute or an empty one.
    fn rail_id(&self, descriptor: Option<DescriptorRef>) -> Option<String> {
        descriptor.and_then(|d| self.track.descriptors[d.descriptor].road.attribute("rail")).filter(|r| !r.is_empty()).map(str::to_owned)
    }

    /// The road under the kart for rail code: the wheels' own road when they touch, else a short ray through the kart's body (`include_walls`
    /// as rail-capture.ts and rail-transitions.ts ask it).
    fn rail_road(&mut self, grounded_road: Option<DescriptorRef>, include_walls: bool) -> Option<DescriptorRef> {
        if self.v.wheels.grounded { return grounded_road; }
        let (p, up) = (self.v.body.position, self.v.body.up);
        let half_up = V3::new(fr(up.x * 0.5), fr(up.y * 0.5), fr(up.z * 0.5));
        let origin = V3::new(fr(p.x + half_up.x), fr(p.y + half_up.y), fr(p.z + half_up.z));
        let movement = V3::new(fr(half_up.x * -2.0), fr(half_up.y * -2.0), fr(half_up.z * -2.0));
        self.world_ray(origin, movement, include_walls).and_then(|hit| hit.descriptor).map(|descriptor| DescriptorRef { descriptor })
    }

    /// enterVehicleRailMode: start the rail-capture grace period from the current body speed.
    pub fn enter_vehicle_rail_mode(&mut self) {
        let rt = &mut self.v.runtime;
        if rt.motion_mode == 2.0 || rt.motion_mode == 3.0 { return; }
        rt.motion_mode = 1.0;
        rt.rail_capture_delay = 0.009999999776482582;
        rt.rail_capture_timeout = 1.6180000305175781;
        let speed_kmh = fr(rt.body_speed * 3.5999999046325684);
        if speed_kmh < 100.0 {
            let difference = fr(100.0 - speed_kmh);
            rt.rail_capture_timeout = fr(rt.rail_capture_timeout + fr(fr(difference * difference) / 1000.0));
        }
        rt.rail_relative_orientation = [V3::new(1.0, 0.0, 0.0), V3::new(0.0, 1.0, 0.0), V3::new(0.0, 0.0, 1.0)];
        rt.rail_scalar0 = 0.0;
        rt.rail_scalar1 = 0.0;
        rt.rail_scalar2 = 0.0;
        rt.rail_bad_geometry_timer = 0.0;
    }

    /// captureVehicleRail: capture a rail only after the road id, the delay, the route proximity and the frame checks pass.
    pub fn capture_vehicle_rail(&mut self, seconds: f64) {
        if self.v.runtime.motion_mode != 1.0 { return; }
        let road = self.rail_road(self.v.wheels.rail_contact_descriptor.or(self.v.wheels.road_descriptor), true);
        let Some(rail_id) = self.rail_id(road) else {
            let rt = &mut self.v.runtime;
            rt.rail_capture_timeout = fr(rt.rail_capture_timeout - seconds);
            if rt.rail_capture_timeout < 0.0 { self.v.request_vehicle_motion_mode(false, 5.0); }
            return;
        };
        let rt = &mut self.v.runtime;
        rt.rail_capture_delay = fr(rt.rail_capture_delay - seconds);
        if !(rt.rail_capture_delay < 0.0) { return; }
        let track = self.track;
        let (_, sample) = sample_route_frame(&track.route.sections, self.route.section, self.route.local_distance, 0.0);
        let rail = track.rail.as_ref().expect("rail capture needs the rail registry and the capture distance of a track with a rail");
        let position = self.v.body.position;
        let Some(sample) = sample else { return };
        let delta = V3::new(fr(position.x - sample.point.x), fr(position.y - sample.point.y), fr(position.z - sample.point.z));
        if road_length(delta) < rail.capture_distance && sample.point.y < fr(position.y + 1.0) && self.produce_vehicle_rail_frame(0.0) {
            let (drift_trig_time, rt) = (self.tuning.drift_trig_time, &mut self.v.runtime);
            rt.rail_config = Some(rail.registry.lookup(&rail_id));
            rt.rail_entry_timer_a = fr(fr(drift_trig_time * rt.body_speed) / 20.0);
            rt.rail_entry_timer_b = fr(drift_trig_time * 0.5);
            let unfinished_drift = rt.drift_tail_latch && (rt.active_drift || rt.one_substep_drift || rt.drift_gauge_window)
                && !(rt.drift_lifecycle_b50 > 0.0) && !(rt.drift_lifecycle_b44 > 0.0);
            rt.rail_drift_boost_pending = unfinished_drift;
            rt.motion_mode = 2.0;
        }
    }

    /// produceVehicleRailFrame: project onto the rail and build the full 3D road frame the rail dynamics use. False when the kart has to stay
    /// off the rail this time (leaving it, or the route point too close or behind).
    pub fn produce_vehicle_rail_frame(&mut self, seconds: f64) -> bool {
        let track = self.track;
        let position = self.v.body.position;
        refresh_route_projection(&track.route, &mut self.route, position);
        let (section, sample) = sample_route_frame(&track.route.sections, self.route.section, self.route.local_distance, 1.0);
        let sample = sample.expect("a full 3D rail route sample has an adjacent frame");
        self.v.runtime.rail_point = sample.point;
        if !track.route.sections[section].surface.contains("rail") {
            self.v.request_vehicle_motion_mode(true, 6.0);
            return false;
        }
        let displacement = V3::new(fr(sample.point.x - position.x), fr(sample.point.y - position.y), fr(sample.point.z - position.z));
        if road_length(displacement) < 0.30000001192092896 || road_dot(displacement, sample.direction) < 0.0 {
            let rt = &mut self.v.runtime;
            rt.rail_bad_geometry_timer = fr(rt.rail_bad_geometry_timer + seconds);
            if rt.rail_bad_geometry_timer > 0.5 { rt.rail_reset_request = true; }
            return false;
        }
        self.v.runtime.rail_bad_geometry_timer = 0.0;
        let d = sample.direction;
        let reverse = V3::new(fr(d.x * -1.0), fr(d.y * -1.0), fr(d.z * -1.0));
        let right = cross(reverse, sample.up);
        let up = cross(right, reverse);
        self.v.runtime.rail_frame = Some([
            V3::new(right.x, fr(-d.x), up.x),
            V3::new(fr(-right.z), d.z, fr(-up.z)),
            V3::new(right.y, fr(-d.y), up.y),
        ]);
        true
    }

    /// returnVehicleToRoad: leave the return modes (4 to 6) once ordinary road is found and the grace timer has run out.
    pub fn return_vehicle_to_road(&mut self, seconds: f64) {
        let mode = self.v.runtime.motion_mode;
        if mode != 4.0 && mode != 5.0 && mode != 6.0 { return; }
        let road = self.rail_road(self.v.wheels.road_descriptor, false);
        // `!road || rail`: no road, or a rail road, keeps the kart in the return mode.
        let Some(descriptor) = road else { return };
        if self.rail_id(Some(descriptor)).is_some() { return; }
        let rt = &mut self.v.runtime;
        rt.rail_return_timer = fr(rt.rail_return_timer - seconds);
        if rt.rail_return_timer < 0.0 {
            let position = self.v.body.position;
            if mode == 4.0 || (mode == 5.0 && !associate_route(&self.track.route, &mut self.route, position)) {
                self.v.runtime.rail_reset_request = true;
            }
            self.v.runtime.motion_mode = 0.0;
        }
    }

    /// applyVehicleRailDynamics: captured rail propulsion, stabilizing torque and rail gravity, added to the substep's force and torque.
    pub fn apply_vehicle_rail_dynamics(&mut self, seconds: f64, input: &Input) {
        if self.v.item_mode || self.v.speed_race_mode.is_some() { super::unported("rail dynamics in an item or speed race"); }
        if !self.produce_vehicle_rail_frame(seconds) {
            assert!(self.v.runtime.rail_frame.is_some(), "the first full 3D rail frame is invalid, so the uninitialized frame is refused");
            return;
        }
        let config = self.v.runtime.rail_config.clone().expect("a full 3D rail has its rail.bml config installed");
        let t = self.tuning;
        let (body, rt) = (&mut self.v.body, &mut self.v.runtime);
        let target = V3::new(
            fr(rt.rail_point.x + fr(body.up.x * rt.rail_scalar0)),
            fr(rt.rail_point.y + fr(body.up.y * rt.rail_scalar0)),
            fr(rt.rail_point.z + fr(body.up.z * rt.rail_scalar0)),
        );
        let displacement = V3::new(fr(target.x - body.position.x), fr(target.y - body.position.y), fr(target.z - body.position.z));
        let length_squared = road_dot(displacement, displacement);
        let distance = road_length(displacement);
        let direction = if length_squared > 0.0 {
            V3::new(fr(displacement.x / distance), fr(displacement.y / distance), fr(displacement.z / distance))
        } else { body.forward };
        let speed = road_length(body.linear_velocity);
        let bounded = if speed < config.min_velocity { config.min_velocity } else if speed > config.max_velocity { config.max_velocity } else { speed };
        body.linear_velocity = scaled(direction, bounded);

        let force = &mut self.v.scratch.force;
        if rt.motion_mode == 3.0 && !rt.race_motion_locked && !rt.press_protected1_c0 {
            if input.forward > 0.0 {
                let mut boost_factor = None;
                if rt.physics_state >= 1.0 && rt.physics_state <= 11.0 {
                    let transformed = t.use_transform_booster && [2.0, 4.0, 5.0, 6.0].contains(&rt.animation_slot);
                    boost_factor = Some(fr(if transformed { t.trans_accel_factor } else { t.boost_accel_factor }));
                }
                let mut drive = scaled(direction, input.forward);
                drive = scaled(drive, config.accel_factor);
                drive = scaled(drive, rt.live_forward_accel);
                if let Some(factor) = boost_factor { drive = scaled(drive, factor); }
                *force = V3::new(fr(force.x + drive.x), fr(force.y + drive.y), fr(force.z + drive.z));
            } else if input.reverse != 0.0 {
                let mut brake = scaled(direction, config.accel_factor);
                brake = scaled(brake, t.grip_brake);
                *force = V3::new(fr(force.x - brake.x), fr(force.y - brake.y), fr(force.z - brake.z));
            }
        }

        if fr(rt.rail_scalar0 + rt.rail_scalar1) < 0.0 {
            rt.rail_scalar0 = 0.0;
            rt.rail_scalar1 = 0.0;
        } else if rt.rail_scalar2 < 0.0 {
            let pull = fr(fr(rt.rail_scalar0 * rt.rail_scalar0) * fr(-9999999747378752e-21));
            rt.rail_scalar1 = fr(rt.rail_scalar1 + pull);
            rt.rail_scalar0 = fr(rt.rail_scalar0 + rt.rail_scalar1);
        } else {
            rt.rail_scalar2 = fr(rt.rail_scalar2 - seconds);
        }

        let maximum_steer_radians = fr(fr(RELEASE_PI * fr(t.max_steer_deg)) / 180.0);
        let torque = &mut self.v.scratch.torque;
        // commitDriftGauge needs the whole Sim, so it runs once the borrows end, after the gravity step, which does not read what it writes.
        let mut commit = false;
        if rt.motion_mode == 2.0 {
            if !rt.drift_gauge_window {
                rt.drift_gauge_window = true;
                rt.drift_gauge_elapsed = 0.0;
                rt.pending_gauge = 0.0;
            }
            torque.y = fr(torque.y + fr(fr(input.steer * maximum_steer_radians) * 600.0));
            rt.rail_entry_timer_a = fr(rt.rail_entry_timer_a - seconds);
            if fr(rt.local_forward_speed * fr(0.2)) > rt.local_right_speed.abs() {
                rt.rail_entry_timer_b = fr(rt.rail_entry_timer_b - seconds);
                if rt.rail_entry_timer_a < 0.0 && rt.rail_entry_timer_b < 0.0 {
                    rt.motion_mode = 3.0;
                    rt.rail_entry_marker = 0.5;
                    commit = true;
                }
            } else {
                torque.y = fr(torque.y + fr(rt.local_right_speed * fr(1.6)));
                torque.x = fr(torque.x + fr(rt.local_up_speed * if rt.local_forward_speed > 0.0 { -2.0 } else { 2.0 }));
                let damping = scaled(body.angular_velocity, 20.0);
                *torque = V3::new(fr(torque.x - damping.x), fr(torque.y - damping.y), fr(torque.z - damping.z));
            }
        } else if rt.motion_mode == 3.0 {
            torque.z = fr(torque.z - fr(fr(input.steer * maximum_steer_radians) * 200.0));
            let damping = scaled(body.angular_velocity, 30.0);
            *torque = V3::new(fr(torque.x - damping.x), fr(torque.y - damping.y), fr(torque.z - damping.z));
            let proportion = fr(seconds * 3.0).min(1.0);
            rt.rail_relative_orientation = relax_matrix_toward_identity(&rt.rail_relative_orientation, proportion);
        }
        let mut gravity_force = scaled(rt.gravity, t.mass);
        gravity_force = scaled(gravity_force, config.gravity_factor);
        let force = &mut self.v.scratch.force;
        *force = V3::new(fr(force.x + gravity_force.x), fr(force.y + gravity_force.y), fr(force.z + gravity_force.z));

        if commit {
            self.commit_drift_charge();
            // Ordinary tire processing is skipped on rails, so finish the captured road drift here and open its one-shot 0.5 s boost window.
            let rt = &mut self.v.runtime;
            if rt.rail_drift_boost_pending {
                rt.rail_drift_boost_pending = false;
                if rt.drift_tail_latch && !(rt.drift_lifecycle_b50 > 0.0) && !(rt.drift_lifecycle_b44 > 0.0) && rt.physics_state != 2.0
                    && rt.local_forward_speed > 0.0 && !rt.race_motion_locked && !rt.press_protected1_c0 {
                    rt.drift_lifecycle_b50 = 0.5;
                }
                rt.active_drift = false;
                rt.one_substep_drift = false;
                rt.trigger_phase = false;
                rt.delayed_drift_request = false;
                rt.drift_tail_latch = false;
            }
        }
    }
}
