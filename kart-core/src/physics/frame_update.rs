//! driving/frame-update.ts and vehicle/frame-clock.ts: one game frame, split into 2 ms physics slices.
use super::num::{fr, max, min, trunc};
use super::state::{Input, V3};
use super::Sim;
use crate::math::to_uint32;

impl Sim<'_> {
    /// VehicleFrameClock.advance: caps a frame at 500 ms and fills clock.slicesBuffer with 2 ms slices.
    /// Returns (nowMs, elapsedMs).
    fn advance_clock(&mut self, input_ms: f64) -> (f64, f64) {
        assert!(input_ms.is_finite(), "a vehicle update time is a finite millisecond value");
        let now = to_uint32(max(0.0, trunc(input_ms))) as f64;
        let c = &mut self.v.clock;
        let rhythm_previous = c.pending_rhythm_previous_ms.take().unwrap_or(c.last_ms);
        if c.rhythm_enabled && rhythm_previous != 0.0 {
            let elapsed = to_uint32(now - rhythm_previous) as f64;
            let seconds = fr(fr(elapsed) * fr(0.0010000000474974513));
            c.rhythm_accumulator = fr(c.rhythm_accumulator + seconds);
            if c.rhythm_accumulator < 0.0 { c.rhythm_tick = false; } else {
                c.rhythm_accumulator = fr(c.rhythm_accumulator - fr(0.01666666753590107));
                c.rhythm_tick = true;
            }
        }
        let elapsed = if c.last_ms != 0.0 && now > c.last_ms { min(now - c.last_ms, 500.0) } else { 0.0 };
        c.last_ms = now;
        c.slices_buffer.clear();
        let mut remaining = elapsed;
        while remaining != 0.0 {
            let slice = min(remaining, 2.0);
            c.slices_buffer.push(slice);
            remaining -= slice;
        }
        (now, elapsed)
    }

    /// advanceVehicleFrame: the vehicle's update(nowMs, input, track).
    pub fn advance_vehicle_frame(&mut self, now_ms: f64, input: &Input) {
        if self.v.giant.is_some() || self.v.item_effects.is_some() { super::unported("giant mode or item effects"); }
        let (now, elapsed) = self.advance_clock(now_ms);
        let rt = &mut self.v.runtime;
        rt.current_update_ms = now;
        rt.current_reverse_snapshot = fr(input.reverse);
        let forward_acceleration = rt.live_forward_accel;
        let drag_factor = rt.live_drag_factor;

        self.apply_jump_road_tuning();
        let rt = &mut self.v.runtime;
        rt.collision_motion_hit = false;
        rt.collision_motion_strength = 0.0;
        rt.landing_motion_trigger = false;
        rt.landing_shock_audio_strength = 0.0;
        self.update_vehicle_event_gravity(now);
        self.settle_instant_wall_charge(now);

        if self.v.runtime.full_physics_bypass {
            let v = &mut self.v;
            for x in [&mut v.body.linear_velocity, &mut v.body.angular_velocity, &mut v.scratch.force, &mut v.scratch.torque,
                &mut v.runtime.staged_external_force, &mut v.runtime.staged_external_torque] { *x = V3::ZERO; }
            self.advance_state_timer_milliseconds(elapsed);
            for i in 0..self.v.clock.slices_buffer.len() {
                let seconds = fr(fr(self.v.clock.slices_buffer[i]) * fr(0.001));
                self.advance_reset_gauge_refill(seconds, now);
            }
            self.v.runtime.live_forward_accel = forward_acceleration;
            self.v.runtime.live_drag_factor = drag_factor;
            self.update_vehicle_scale_mode(now);
            self.publish_vehicle_gauge();
        } else {
            self.advance_obstacle_suppression(elapsed);
            for i in 0..self.v.clock.slices_buffer.len() {
                let seconds = fr(fr(self.v.clock.slices_buffer[i]) * fr(0.001));
                self.advance_physics_substep(seconds, input);
                let rt = &mut self.v.runtime;
                rt.landing_shock_audio_strength = max(rt.landing_shock_audio_strength, rt.collision_response_magnitude_b6_c);
            }
            self.v.runtime.live_forward_accel = forward_acceleration;
            self.v.runtime.live_drag_factor = drag_factor;
            self.update_vehicle_scale_mode(now);
        }

        self.expire_vehicle_charger(now);
        self.cache_display_speed();
        self.update_vehicle_dual_booster();
        self.update_vehicle_team_gauge(now);
        self.expire_vehicle_team_slot_window(now);
        self.settle_wall_gauge_window(now);
        self.sync_vehicle_presentation();
    }
}
