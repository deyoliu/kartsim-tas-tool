//! driving/continuous-motion.ts: drive, reverse and braking force, drag, and velocity integration.
use super::num::{fr, min};
use super::state::{Input, V3};
use super::vec::{road_dot as dot, road_length as length};
use super::Sim;

fn set_scaled(s: V3, k: f64) -> V3 { V3::new(fr(s.x * k), fr(s.y * k), fr(s.z * k)) }
fn add(t: V3, s: V3) -> V3 { V3::new(fr(t.x + s.x), fr(t.y + s.y), fr(t.z + s.z)) }
fn subtract(t: V3, s: V3) -> V3 { V3::new(fr(t.x - s.x), fr(t.y - s.y), fr(t.z - s.z)) }

fn normalize(s: V3) -> V3 {
    let m = length(s);
    if m > 0.0 { V3::new(fr(s.x / m), fr(s.y / m), fr(s.z / m)) } else { V3::new(1.0, 1.0, 1.0) }
}

/// Road-space vectors use (x, -z, y) before taking a cross product.
fn cross_road_space(l: V3, r: V3) -> V3 {
    let lv = fr(-l.z);
    let rv = fr(-r.z);
    let x = fr(fr(lv * r.y) - fr(l.y * rv));
    let vertical = fr(fr(l.y * r.x) - fr(l.x * r.y));
    let y = fr(fr(l.x * rv) - fr(lv * r.x));
    V3::new(x, y, fr(-vertical))
}

impl Sim<'_> {
    /// applyLongitudinalForce.
    pub fn apply_longitudinal_force(&mut self, seconds: f64, input: &Input) {
        if self.v.giant.is_some() || self.v.speed_race_mode.is_some() || self.v.item_mode { super::unported("giant, speed race or item mode drive"); }
        let t = self.tuning;
        let v = &mut self.v;
        let (forward_speed, right_speed) = (v.runtime.local_forward_speed, v.runtime.local_right_speed);
        let forward_axis = if v.runtime.hw_contact && !v.wheels.grounded { set_scaled(v.runtime.special_normal, -10.0) }
            else { cross_road_space(v.body.right, v.wheels.average_normal) };
        v.scratch.v0 = forward_axis;
        let locked = v.runtime.race_motion_locked || v.runtime.press_protected1_c0;
        let rt = &mut v.runtime;

        if input.forward > 0.0 && !locked {
            let mut drive = fr(fr(rt.live_forward_accel + 0.0) * fr(rt.drive_scale));
            if rt.physics_state == 1.0 { drive = fr(t.start_forward_accel_speed); }
            let mut booster = 1.0;
            if rt.physics_state >= 1.0 && rt.physics_state <= 11.0 {
                let transform_animation = rt.physics_state != 2.0 && [2.0, 4.0, 5.0, 6.0].contains(&rt.animation_slot);
                booster = if t.use_transform_booster && transform_animation { fr(t.trans_accel_factor) } else { fr(t.boost_accel_factor) };
            }
            if rt.physics_state == 2.0 { booster = fr(booster * fr(t.drift_boost_mul_accel_factor)); }
            booster = fr(booster * fr(rt.draft_acceleration_scale));
            if rt.physics_state == 10.0 { booster = fr(booster * fr(t.dual_mul_accel_factor)); }
            if rt.instant_acceleration_active {
                let mut instant = fr(t.inst_accel_factor);
                if fr(t.wall_coll_gauge_min_vel_bound) > rt.cached_display_speed_kmh { instant = fr(instant * 2.0); }
                booster = fr(booster * instant);
            }
            if rt.one_substep_drift { drive = fr(t.drift_escape_force); }
            let mut d = set_scaled(forward_axis, drive);
            d = set_scaled(d, input.forward);
            d = set_scaled(d, booster);
            v.scratch.force = add(v.scratch.force, d);
            if forward_speed < 0.0 {
                let recovery = if rt.active_drift || rt.one_substep_drift { rt.body_speed } else { min(5.0, rt.body_speed) };
                d = set_scaled(v.body.forward, recovery);
                d = set_scaled(d, rt.mass_gravity_force);
                v.scratch.force = add(v.scratch.force, d);
            }
            v.scratch.v1 = d;
            rt.reverse_accumulator = 0.0;
            return;
        }

        let mut braking = locked;
        if input.reverse > 0.0 || locked {
            braking = true;
            if forward_speed < 0.5 {
                rt.reverse_accumulator = fr(rt.reverse_accumulator + seconds);
                if forward_speed < -0.5 { rt.reverse_accumulator = 1.0; }
                if rt.reverse_accumulator > 0.2 && !locked {
                    let mut r = set_scaled(forward_axis, fr(-fr(fr(t.backward_accel + 0.0) * fr(rt.drive_scale))));
                    r = set_scaled(r, input.reverse);
                    v.scratch.v1 = r;
                    v.scratch.force = add(v.scratch.force, r);
                    braking = false;
                }
                let ready = rt.reverse_accumulator > 0.2;
                if braking && ((!ready && right_speed.abs() < 0.2) || (ready && locked && forward_speed >= -0.5)) {
                    v.body.linear_velocity = V3::ZERO;
                    braking = false;
                }
            }
        } else if (-0.5..=0.5).contains(&forward_speed) {
            rt.reverse_accumulator = fr(rt.reverse_accumulator + seconds);
        }
        if !braking { return; }

        let mut travel = normalize(v.body.linear_velocity);
        let along_up = set_scaled(v.body.up, dot(travel, v.body.up));
        travel = subtract(travel, along_up);
        let brake = if dot(travel, forward_axis) > fr(0.800000011920929) { fr(t.grip_brake) } else { fr(t.slip_brake) };
        let b = set_scaled(travel, brake);
        v.scratch.v2 = travel;
        v.scratch.v3 = b;
        v.scratch.force = subtract(v.scratch.force, b);
    }

    /// applyVelocityDrag.
    pub fn apply_velocity_drag(&mut self, full_3d_rail: bool) {
        let air = fr(self.tuning.air_friction);
        let road_factor = if full_3d_rail || self.v.wheels.grounded {
            let s: Vec<u16> = self.surface().unwrap_or("").encode_utf16().collect();
            Some(if s.len() == 5 && s[0] == b'D' as u16 && s[1] == b'F' as u16 && s[3] == b'.' as u16 {
                fr(fr(s[2] as f64 - 48.0) + fr(fr(s[4] as f64 - 48.0) * fr(0.1)))
            } else { 1.0 })
        } else { None };
        let v = &mut self.v;
        let mut linear = V3::ZERO;
        let mut angular = V3::ZERO;
        let mut scaled = set_scaled(v.body.linear_velocity, air);
        linear = subtract(linear, scaled);
        scaled = set_scaled(v.body.angular_velocity, air);
        angular = subtract(angular, scaled);
        if let Some(road_factor) = road_factor {
            scaled = set_scaled(v.body.linear_velocity, length(v.body.linear_velocity));
            scaled = set_scaled(scaled, fr(v.runtime.live_drag_factor));
            scaled = set_scaled(scaled, fr(v.runtime.drag_scale));
            scaled = set_scaled(scaled, fr(v.runtime.catchup_drag_scale));
            scaled = set_scaled(scaled, road_factor);
            linear = subtract(linear, scaled);
        }
        v.scratch.v0 = linear;
        v.scratch.v1 = angular;
        v.scratch.v2 = scaled;
        v.scratch.force = add(v.scratch.force, linear);
        v.scratch.torque = add(v.scratch.torque, angular);
    }

    /// integrateVehicleVelocity.
    pub fn integrate_vehicle_velocity(&mut self, seconds: f64) {
        let v = &mut self.v;
        let force = add(v.scratch.force, v.runtime.integration_extra_force);
        v.scratch.force = force;
        if ![force.x, force.y, force.z].iter().all(|x| x.is_finite()) { v.body.linear_velocity = V3::ZERO; }
        let mass = fr(self.tuning.mass);
        let lv = &mut v.body.linear_velocity;
        lv.x = fr(lv.x + fr(fr(force.x / mass) * seconds));
        lv.y = fr(lv.y + fr(fr(force.y / mass) * seconds));
        lv.z = fr(lv.z + fr(fr(force.z / mass) * seconds));
        let inv = fr(12.0 / mass);
        let w = v.body.angular_velocity;
        let inertia = V3::new(
            fr(fr(fr(inv * w.x) + fr(0.0 * w.y)) + fr(0.0 * w.z)),
            fr(fr(fr(0.0 * w.x) + fr(inv * w.y)) + fr(0.0 * w.z)),
            fr(fr(fr(0.0 * w.x) + fr(0.0 * w.y)) + fr(inv * w.z)),
        );
        let gyro = super::vec::cross(w, inertia);
        let torque = v.scratch.torque;
        let change = V3::new(fr(torque.x - gyro.x), fr(torque.y - gyro.y), fr(torque.z - gyro.z));
        let delta = V3::new(
            fr(fr(fr(inv * change.x) + fr(0.0 * change.y)) + fr(0.0 * change.z)),
            fr(fr(fr(0.0 * change.x) + fr(inv * change.y)) + fr(0.0 * change.z)),
            fr(fr(fr(0.0 * change.x) + fr(0.0 * change.y)) + fr(inv * change.z)),
        );
        let step = set_scaled(delta, seconds);
        v.scratch.v0 = inertia;
        v.scratch.v1 = gyro;
        v.scratch.v2 = step;
        v.body.angular_velocity = add(v.body.angular_velocity, step);
    }
}
