//! driving/steering-tires.ts: tire grip, steering yaw and drift transitions.
use super::num::fr;
use super::state::{Input, V3};
use super::Sim;
use crate::math::exp;

const HALF_WHEELBASE: f64 = 0.5;
const PI: f64 = 3.141592025756836;
const PHYSICS_SUBSTEP: f64 = 0.0020000000949949026;
const ROAD_BLEND: [f64; 2] = [2.0, 0.5];
const TIRE_ROAD_TABLE: [[f64; 11]; 6] = [
    [120.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0],
    [120.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0],
    [340.0, -1.0, -1.0, 1.0, 0.0, 0.0, 1.0, 0.6, 1.0, 1.0, 1.0],
    [120.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.85, 1.0, 1.0, 1.0],
    [180.0, 0.0, 0.0, 0.5, 0.0, 0.0, 1.0, 0.6, 1.0, 1.0, 1.0],
    [120.0, -2.0, -2.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0],
];

/// The release's NaN-keeping comparisons, unlike Math.min / Math.max.
fn minimum(limit: f64, value: f64) -> f64 { if value < limit { value } else { limit } }
fn maximum(limit: f64, value: f64) -> f64 { if limit < value { value } else { limit } }

impl Sim<'_> {
    /// applySteeringTireForces.
    pub fn apply_steering_tire_forces(&mut self, seconds: f64, input: &Input) {
        if self.v.runtime.drive_steering_suppressed { return; }
        if self.v.speed_race_mode.is_some() { super::unported("speedRaceMode tires"); }
        let mut road = match self.surface() { Some("dirt") => 1, Some("slip") => 2, _ => 0 };
        let t = self.tuning;
        let moto = t.motorcycle_type;
        let mut commit = false;
        let v = &mut self.v;
        let (body, rt) = (&v.body, &mut v.runtime);
        let gravity_force = rt.mass_gravity_force;
        let forward_speed = rt.local_forward_speed;
        let lateral_speed = rt.local_right_speed;
        let ground_speed = fr(fr(fr(forward_speed * forward_speed) + fr(lateral_speed * lateral_speed)).sqrt());
        let direction = if forward_speed > 0.0 { 1.0 } else { -1.0 };
        let raw_steer = fr(input.raw_steer);
        let steer = fr(raw_steer * if input.steering_inverted { -1.0 } else { 1.0 });
        let max_steer = fr(fr(PI * fr(t.max_steer_deg)) / 180.0);
        let mut steering_angle = fr(steer * max_steer);
        let constraint = fr(fr(fr(fr(forward_speed / fr(t.steer_constraint)) * fr(rt.steering_exponential_scale)) * fr(rt.catchup_steering_scale)).abs());
        steering_angle = fr(fr(exp(fr(-constraint))) * steering_angle);
        if input.forward != 0.0 && fr(rt.steering_envelope * steering_angle) > 0.0 && rt.steering_envelope.abs() < steering_angle.abs() {
            steering_angle = rt.steering_envelope;
        } else {
            rt.steering_envelope = steering_angle;
        }
        rt.steering_angle = steering_angle;

        let (mut front, mut rear): (f64, f64);
        let mut lean = 0.0;
        let mut ordinary_turn = false;
        let first_drift_slice = rt.one_substep_drift;
        let drifting_at_entry = rt.active_drift || first_drift_slice;
        rt.one_substep_drift = false;

        if ground_speed > 5.0 {
            let front_yaw = fr(fr(body.angular_velocity.y * HALF_WHEELBASE) / ground_speed);
            let rear_yaw = fr(fr(body.angular_velocity.y * HALF_WHEELBASE) / ground_speed);
            let mut lateral_ratio = fr(lateral_speed / ground_speed);
            if moto {
                // A bike leans into the turn: the lateral slip it reports shrinks as the lean (tireTransient) builds.
                let transient = minimum(fr(rt.tire_transient.abs() * fr(2.0)), fr(0.9900000095367432));
                lateral_ratio = fr(lateral_ratio / fr(fr(fr(0.9000000357627869) * transient) + fr(1.1399999856948853)));
            }
            if road > 0 && rt.forward_one_shot {
                let values = TIRE_ROAD_TABLE[road * 2];
                if lateral_ratio.abs() > fr(values[7]) && !(rt.drift_lifecycle_b44 > 0.0) {
                    road = 0;
                    rt.drift_lifecycle_b50 = 0.0;
                    rt.drift_lifecycle_b44 = fr(0.5);
                    rt.physics_state = 2.0;
                    rt.state_remaining_ms = 0.0;
                }
            }
            if !rt.active_drift && !rt.trigger_phase && lateral_speed.abs() > fr(forward_speed.abs() * fr(1.2)) && ground_speed > 15.0 {
                rt.one_substep_drift = true;
            }
            let sf = |f: f64| fr(t.drift_slip_factor) * f;
            if rt.trigger_phase {
                rt.tire_envelope = 0.0;
                rt.tire_envelope_rate = 0.0;
                front = 0.0;
                rear = fr(fr(fr(-gravity_force * fr(t.front_grip_factor)) * fr(steer * max_steer)) * fr(t.drift_trig_factor));
                if moto { rear = fr(rear * fr(1.0800000429153442)); }
                let timer_active = rt.trigger_timer > 0.0;
                if timer_active {
                    rt.trigger_timer = fr(rt.trigger_timer - seconds);
                    if !(rt.trigger_timer > 0.0) {
                        rt.trigger_timer = 0.0;
                        rt.trigger_phase = false;
                        if !rt.drift_gauge_window {
                            rt.drift_gauge_window = true;
                            rt.drift_gauge_elapsed = 0.0;
                            rt.pending_gauge = 0.0;
                        }
                    }
                } else {
                    rt.trigger_timer = fr(t.drift_trig_time);
                    rt.drift_decay = fr(rt.trigger_timer * 2.0);
                    rt.trigger_raw_steer = raw_steer;
                }
                if moto && timer_active && rt.tire_transient.abs() < fr(fr(6.0) * fr(0.10999999940395355)) {
                    rt.tire_transient = fr(rt.tire_transient + fr(PHYSICS_SUBSTEP * rt.trigger_raw_steer));
                }
            } else if rt.active_drift || rt.drift_decay > 0.0 || rt.one_substep_drift || rt.road_transient > 0.0 {
                rt.motorcycle_drift_timestamp_ms = crate::math::to_uint32(rt.current_update_ms) as f64;
                if road == 1 {
                    let values = TIRE_ROAD_TABLE[3];
                    let speed_fraction = fr(ground_speed / fr(values[0]));
                    let blend = minimum(fr(speed_fraction * speed_fraction), 1.0);
                    if rt.active_drift {
                        rt.tire_envelope = fr(fr(fr(fr(fr(1.0 - rt.tire_envelope) * fr(1e-6)) * blend) + rt.tire_envelope));
                        rt.tire_envelope_rate = fr(fr(fr(1.0 - rt.tire_envelope_rate) * fr(0.005)) + rt.tire_envelope_rate);
                        let keep = fr(1.0 - rt.tire_envelope_rate);
                        let f = &mut v.scratch.force;
                        *f = V3::new(fr(f.x * keep), fr(f.y * keep), fr(f.z * keep));
                        if rt.tire_envelope > 1.0 { rt.tire_envelope = 1.0; }
                        let front_angle = fr(fr(steer * max_steer) * fr(values[9]));
                        let front_factor = fr(fr(t.front_grip_factor) + fr(values[1]));
                        let rear_factor = fr(fr(t.rear_grip_factor) + fr(values[2]) - rt.tire_envelope_rate);
                        front = fr(fr(gravity_force * front_factor) * fr(fr(fr(front_angle * direction) - lateral_ratio) - front_yaw));
                        rear = fr(fr(gravity_force * rear_factor) * fr(fr(-lateral_ratio) + rear_yaw));
                        front = fr(fr(fr(t.drift_slip_factor) * rt.tire_envelope) * front);
                        rear = fr(fr(fr(t.drift_slip_factor) * rt.tire_envelope) * rear);
                    } else {
                        rt.tire_envelope = fr(fr(1.0 - rt.tire_envelope) * fr(0.001) + rt.tire_envelope);
                        rt.tire_envelope_rate = 0.0;
                        let front_angle = fr(steering_angle * fr(values[10]));
                        front = fr(fr(gravity_force * fr(fr(t.front_grip_factor) + fr(values[4]))) * fr(fr(fr(front_angle * direction) - lateral_ratio) - front_yaw));
                        rear = fr(fr(gravity_force * fr(fr(t.rear_grip_factor) + fr(values[5]))) * fr(fr(-lateral_ratio) + rear_yaw));
                        front = fr(fr(fr(t.drift_slip_factor) * fr(values[6])) * front);
                        rear = fr(fr(fr(t.drift_slip_factor) * fr(values[6])) * rear);
                    }
                    rt.road_transient = maximum(fr(rt.road_transient - seconds), 0.0);
                } else if rt.active_drift {
                    let values = TIRE_ROAD_TABLE[road * 2 + 1];
                    front = fr(fr(gravity_force * fr(fr(t.front_grip_factor) + fr(values[1]))) * fr(fr(fr(fr(steer * max_steer) * direction) - lateral_ratio) - front_yaw));
                    rear = fr(fr(gravity_force * fr(fr(t.rear_grip_factor) + fr(values[2]))) * fr(fr(-lateral_ratio) + rear_yaw));
                    front = fr(fr(fr(t.drift_slip_factor) * fr(values[3])) * front);
                    rear = fr(fr(fr(t.drift_slip_factor) * fr(values[3])) * rear);
                } else {
                    front = fr(fr(gravity_force * fr(t.front_grip_factor)) * fr(fr(fr(steering_angle * direction) - lateral_ratio) - front_yaw));
                    rear = fr(fr(gravity_force * fr(t.rear_grip_factor)) * fr(fr(-lateral_ratio) + rear_yaw));
                    front = fr(sf(front));
                    rear = fr(sf(rear));
                }
                lean = fr(fr(-fr(front + rear)) * fr(t.drift_lean_factor));
                if !(rt.body_speed > 10.0) { lean = fr(lean * 0.5); }
                if moto {
                    if rt.tire_transient.abs() < fr(fr(6.0) * fr(0.10999999940395355)) {
                        rt.tire_transient = fr(rt.tire_transient + fr(PHYSICS_SUBSTEP * rt.trigger_raw_steer));
                    }
                    lean = fr(lean * fr(-0.3499999940395355));
                    rt.motorcycle_transient_torque = fr(lean.abs());
                }
                rt.drift_decay = maximum(fr(rt.drift_decay - seconds), 0.0);
            } else {
                ordinary_turn = true;
                if rt.tire_transient > 0.0 { rt.tire_transient = maximum(0.0, fr(rt.tire_transient - fr(0.002))); }
                else if rt.tire_transient < 0.0 { rt.tire_transient = minimum(0.0, fr(rt.tire_transient + fr(0.002))); }
                if road > 0 {
                    let values = TIRE_ROAD_TABLE[road * 2];
                    let speed_fraction = fr(ground_speed / fr(values[0]));
                    let blend = minimum(fr(fr(fr(ROAD_BLEND[0] * speed_fraction) * speed_fraction) + ROAD_BLEND[1]), 1.0);
                    let surface_angle = if road == 2 { fr(fr(steer * max_steer) * blend) } else { fr(fr(1.0 + blend) * steering_angle) };
                    front = fr(fr(gravity_force * fr(t.front_grip_factor)) * fr(fr(fr(surface_angle * direction) - lateral_ratio) - front_yaw));
                    rear = fr(fr(gravity_force * fr(t.rear_grip_factor)) * fr(fr(-lateral_ratio) + rear_yaw));
                    front = fr(fr(fr(t.drift_slip_factor) * fr(values[3])) * front);
                    rear = fr(fr(fr(t.drift_slip_factor) * fr(values[3])) * rear);
                } else {
                    front = fr(fr(gravity_force * fr(t.front_grip_factor)) * fr(fr(fr(steering_angle * direction) - lateral_ratio) - front_yaw));
                    rear = fr(fr(gravity_force * fr(t.rear_grip_factor)) * fr(fr(-lateral_ratio) + rear_yaw));
                }
                lean = fr(fr(-fr(front + rear)) * fr(t.steer_lean_factor));
                if moto {
                    // 700 ms after the last drift tick the bike leans back upright, else no lean torque at all.
                    let elapsed = crate::math::to_uint32(crate::math::to_uint32(rt.current_update_ms) as f64 - rt.motorcycle_drift_timestamp_ms) as f64;
                    lean = if elapsed > 700.0 { fr(lean * fr(-4.0)) } else { 0.0 };
                    rt.motorcycle_transient_torque = 0.0;
                }
                commit = rt.drift_gauge_window;
            }
        } else {
            if rt.tire_transient > 0.0 { rt.tire_transient = maximum(0.0, fr(rt.tire_transient - fr(0.004))); }
            else if rt.tire_transient < 0.0 { rt.tire_transient = minimum(0.0, fr(rt.tire_transient + fr(0.004))); }
            rt.active_drift = false;
            rt.trigger_timer = 0.0;
            rt.drift_decay = 0.0;
            rt.trigger_phase = false;
            rt.drift_tail_latch = false;
            rt.motorcycle_transient_torque = 0.0;
            commit = rt.drift_gauge_window;
            let front_yaw = fr(fr(body.angular_velocity.y * HALF_WHEELBASE) / 5.0);
            let rear_yaw = fr(fr(body.angular_velocity.y * HALF_WHEELBASE) / 5.0);
            let lateral_ratio = fr(lateral_speed / 5.0);
            let near_stop_angle = if ground_speed < 0.5 { 0.0 } else { fr(steering_angle * direction) };
            front = fr(fr(gravity_force * fr(t.front_grip_factor)) * fr(fr(near_stop_angle - lateral_ratio) - front_yaw));
            rear = fr(fr(gravity_force * fr(t.rear_grip_factor)) * fr(fr(-lateral_ratio) + rear_yaw));
        }
        // commitDriftGauge runs where the original calls it: after the grip and lean of this branch, before the forces.
        if commit { self.commit_drift_charge(); }

        let v = &mut self.v;
        let (body, rt) = (&v.body, &mut v.runtime);
        let total = fr(front + rear);
        let yaw = fr(fr(HALF_WHEELBASE * front) - fr(HALF_WHEELBASE * rear));
        let corner_drag = if ordinary_turn { fr(fr(-total.abs()) * fr(t.corner_draw_factor)) } else { 0.0 };
        let axis = |r: f64, f: f64, u: f64| fr(fr(fr(r * total) + fr(fr(-f) * corner_drag)) + fr(u * 0.0));
        let transverse = V3::new(axis(body.right.x, body.forward.x, body.up.x), axis(body.right.y, body.forward.y, body.up.y), axis(body.right.z, body.forward.z, body.up.z));
        v.scratch.v0 = transverse;
        let f = &mut v.scratch.force;
        *f = V3::new(fr(f.x + transverse.x), fr(f.y + transverse.y), fr(f.z + transverse.z));
        let tq = &mut v.scratch.torque;
        tq.y = fr(tq.y + yaw);
        tq.z = fr(tq.z - lean);
        if moto { v.state.motorcycle_presentation = fr(fr(rt.tire_transient * fr(-0.5)) * fr(6.0)); }
        if rt.drift_tail_latch && drifting_at_entry && !rt.active_drift && !rt.one_substep_drift && rt.drift_lifecycle_b50 == 0.0 {
            rt.drift_tail_latch = forward_speed > 0.0;
            rt.drift_lifecycle_b50 = fr(0.5);
        }
    }
}
