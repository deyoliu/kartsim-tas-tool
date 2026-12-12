//! driving/collision-gauges.ts: gauges driven by speed, wall contacts and reset recovery, the cached display speed,
//! and the public state copied after each slice. Also tachometer.ts vehicleTachometerCollision's crash test.
use super::num::{fr, max, min};
use super::vec::road_dot;
use super::Sim;
use crate::math::{atan2, to_uint32};

impl Sim<'_> {
    /// publishVehicleGauge.
    pub fn publish_vehicle_gauge(&mut self) {
        self.v.state.boost_gauge = self.main_vehicle_gauge_ratio();
        self.v.state.drift_energy = self.v.runtime.pending_gauge;
    }

    /// mainVehicleGaugeRatio.
    pub fn main_vehicle_gauge_ratio(&self) -> f64 {
        let rt = &self.v.runtime;
        let capacity = fr(max(self.tuning.drift_max_gauge, 1.0));
        fr(min(capacity, fr(rt.committed_gauge + rt.pending_gauge)) / capacity)
    }

    /// updateInstantAccelerationCharge: charge at speed, or drain while instant acceleration runs.
    pub fn update_instant_acceleration_charge(&mut self, seconds: f64) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        let capacity = fr(t.inst_accel_gauge_length);
        if !(capacity > 0.0) { return; }
        if rt.instant_acceleration_active {
            rt.instant_gauge = fr(max(0.0, fr(rt.instant_gauge - fr(1_000.0 * seconds))));
            if !(rt.instant_gauge > 0.0) { rt.instant_acceleration_active = false; }
            return;
        }
        if !(fr(rt.cached_display_speed_kmh) >= fr(t.auto_charge_low_speed)) { return; }
        let mut rate = if rt.physics_state == 0.0 { t.charge_inst_accel_gauge_by_grip } else { t.charge_inst_accel_gauge_by_boost };
        if rt.physics_state != 0.0 && rt.charger_enabled && rt.charger_active { rate = fr(rate + t.charge_inst_accel_gauge_by_boost_added); }
        let charge = fr(fr(fr(rate) * seconds) * capacity);
        rt.instant_gauge = fr(min(capacity, fr(rt.instant_gauge + charge)));
    }

    /// settleInstantWallCharge: a wall-speed-loss sample after its 500 ms window.
    pub fn settle_instant_wall_charge(&mut self, now_ms: f64) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        let cooldown = to_uint32(t.inst_accel_gauge_cooldown_time);
        let capacity = fr(t.inst_accel_gauge_length);
        if cooldown == 0 || !(capacity > 0.0) { return; }
        let now = to_uint32(now_ms);
        let anchor = to_uint32(rt.instant_wall_collision_anchor_ms);
        if anchor == 0 {
            rt.instant_wall_pre_speed_kmh = rt.cached_display_speed_kmh;
            return;
        }
        if rt.instant_wall_cooldown_anchor_ms != 0.0 || now < anchor.wrapping_add(500) { return; }
        rt.instant_wall_collision_anchor_ms = 0.0;
        rt.instant_wall_cooldown_anchor_ms = now as f64;
        if fr(rt.instant_wall_pre_speed_kmh - rt.cached_display_speed_kmh) < t.inst_accel_gauge_min_vel_loss {
            rt.instant_wall_cooldown_anchor_ms = 0.0;
            return;
        }
        let rate = if rt.charger_enabled && rt.charger_active { fr(t.charge_inst_accel_gauge_by_wall + t.charge_inst_accel_gauge_by_wall_added) } else { t.charge_inst_accel_gauge_by_wall };
        let charge = fr(fr(rate) * capacity);
        rt.instant_gauge = fr(min(capacity, fr(rt.instant_gauge + charge)));
    }

    /// beginInstantWallChargeWindow.
    pub fn begin_instant_wall_charge_window(&mut self, now_ms: f64) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        let cooldown = to_uint32(t.inst_accel_gauge_cooldown_time);
        if cooldown == 0 || !(t.inst_accel_gauge_length > 0.0)
            || !(fr(rt.cached_display_speed_kmh) >= fr(t.inst_accel_gauge_min_vel_bound))
            || rt.instant_wall_collision_anchor_ms != 0.0 { return; }
        let now = to_uint32(now_ms);
        if now <= to_uint32(rt.instant_wall_cooldown_anchor_ms + cooldown as f64) { return; }
        rt.instant_wall_cooldown_anchor_ms = 0.0;
        rt.instant_wall_collision_anchor_ms = now as f64;
    }

    /// advanceResetGaugeRefill: the promised gauge back over the first 500 ms after a reset.
    pub fn advance_reset_gauge_refill(&mut self, seconds: f64, now_ms: f64) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        let cooldown = to_uint32(t.wall_coll_gauge_cooldown_time);
        if cooldown == 0 || !(rt.reset_refill_remaining > 0.0) { return; }
        let now = to_uint32(now_ms);
        let anchor = to_uint32(rt.reset_refill_anchor_ms);
        let clear = |rt: &mut super::state::Runtime| { rt.reset_refill_initial = 0.0; rt.reset_refill_remaining = 0.0; };
        if !(now < anchor.wrapping_add(cooldown)) { clear(rt); return; }
        let capacity = fr(max(t.drift_max_gauge, 1.0));
        let amount;
        if !(now < anchor.wrapping_add(500)) {
            amount = fr(rt.reset_refill_remaining * capacity);
            clear(rt);
        } else {
            let fraction = fr(fr(rt.reset_refill_initial * seconds) * 2.0);
            let remaining = rt.reset_refill_remaining;
            if fraction < remaining {
                amount = fr(fraction * capacity);
                rt.reset_refill_remaining = fr(remaining - fraction);
            } else {
                amount = fr(remaining * capacity);
                clear(rt);
            }
        }
        rt.committed_gauge = fr(min(capacity, fr(rt.committed_gauge + amount)));
    }

    /// vehicleTachometerCollision().crash.
    pub fn tachometer_collision_crash(&self) -> bool {
        let speed = fr(self.v.runtime.cached_display_speed_kmh);
        let minimum = fr(self.tuning.wall_coll_gauge_min_vel_bound);
        !speed.is_nan() && !minimum.is_nan() && speed >= minimum
    }

    /// beginWallGaugeWindow.
    pub fn begin_wall_gauge_window(&mut self) {
        let t = self.tuning;
        let crash = self.tachometer_collision_crash();
        let rt = &mut self.v.runtime;
        let cooldown = to_uint32(t.wall_coll_gauge_cooldown_time);
        let capacity = fr(max(fr(t.drift_max_gauge), 1.0));
        if cooldown == 0 || !crash || capacity == 1.0 || rt.wall_collision_anchor_ms != 0.0 { return; }
        let now = to_uint32(rt.current_update_ms);
        if now <= to_uint32(rt.reset_refill_anchor_ms + cooldown as f64) { return; }
        rt.reset_refill_anchor_ms = 0.0;
        rt.wall_collision_anchor_ms = now as f64;
    }

    /// settleWallGaugeWindow: observed speed loss to a gauge refund fraction.
    pub fn settle_wall_gauge_window(&mut self, now_ms: f64) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        if to_uint32(t.wall_coll_gauge_cooldown_time) == 0 { return; }
        let anchor = to_uint32(rt.wall_collision_anchor_ms);
        if anchor == 0 {
            rt.wall_collision_pre_speed_kmh = rt.cached_display_speed_kmh;
            return;
        }
        if rt.reset_refill_anchor_ms != 0.0 || to_uint32(now_ms) < anchor.wrapping_add(500) { return; }
        rt.wall_collision_anchor_ms = 0.0;
        rt.reset_refill_anchor_ms = to_uint32(now_ms) as f64;
        let loss = fr(rt.wall_collision_pre_speed_kmh - rt.cached_display_speed_kmh);
        let max_loss = fr(t.wall_coll_gauge_max_vel_loss);
        let min_loss = fr(t.wall_coll_gauge_min_vel_loss);
        if loss.is_nan() || min_loss.is_nan() {
            rt.reset_refill_anchor_ms = 0.0;
            return;
        }
        let refund = |rt: &mut super::state::Runtime, f: f64| { rt.reset_refill_initial = fr(f); rt.reset_refill_remaining = fr(f); };
        if loss >= max_loss { refund(rt, fr(1.01)); }
        else if loss < min_loss { rt.reset_refill_anchor_ms = 0.0; }
        else { refund(rt, fr(fr(loss - min_loss) / fr(max_loss - min_loss))); }
    }

    /// cacheDisplaySpeed: linear speed in km/h.
    pub fn cache_display_speed(&mut self) {
        let v = self.v.body.linear_velocity;
        let speed = fr(fr(road_dot(v, v)).sqrt());
        self.v.runtime.cached_display_speed_kmh = fr(speed * fr(3.5999999046325684));
    }

    /// syncVehiclePresentation: copy the finished slice into the public state.
    pub fn sync_vehicle_presentation(&mut self) {
        let shape = self.shape;
        let v = &mut self.v;
        let (rt, body, s) = (&v.runtime, &v.body, &mut v.state);
        let (forward_speed, lateral_speed) = (rt.local_forward_speed, rt.local_right_speed);
        s.x = body.position.x; s.y = body.position.y; s.z = body.position.z;
        s.vx = body.linear_velocity.x; s.vy = body.linear_velocity.y; s.vz = body.linear_velocity.z;
        s.heading = atan2(body.forward.x, body.forward.z);
        s.yaw_rate = body.angular_velocity.y;
        s.right = body.right; s.forward = body.forward; s.up = body.up;
        let a = rt.visual_scale_a;
        let e = rt.event_scale_primary;
        let _ = shape; // collisionShape.scaleX/scaleY/rawHeight are eventScalePrimary.x/y/z
        s.visual_scale = super::state::V3::new(fr(a.x * e.x), fr(a.z * e.z), fr(a.y * e.y));
        s.forward_speed = forward_speed;
        s.lateral_speed = lateral_speed;
        s.slip_angle = atan2(lateral_speed, forward_speed.abs() + 1e-4);
        s.steering = rt.steering_angle;
        s.wheel_compression = v.wheels.compression;
        self.publish_vehicle_gauge();
    }
}
