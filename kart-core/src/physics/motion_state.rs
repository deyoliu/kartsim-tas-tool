//! driving/motion-state.ts and driving/drift-gauge.ts: state timers and the drift and speed charge.
use super::num::{fr, max, round};
use super::state::Vehicle;
use super::Sim;

impl Vehicle {
    /// beginRoadAction.
    pub fn begin_road_action(&mut self, physics_state: f64, milliseconds: f64) {
        let current = self.runtime.physics_state;
        if (13.0..=16.0).contains(&current) { return; }
        self.runtime.physics_state = physics_state;
        self.runtime.state_remaining_ms = milliseconds;
        self.state.boost_time = 0.0;
    }
}

impl Sim<'_> {
    /// advanceStateTimerSeconds.
    pub fn advance_state_timer_seconds(&mut self, seconds: f64) { self.advance_state_timer_milliseconds(round(seconds * 1000.0)); }

    /// advanceStateTimerMilliseconds.
    pub fn advance_state_timer_milliseconds(&mut self, milliseconds: f64) {
        let rt = &mut self.v.runtime;
        if rt.state_remaining_ms <= 0.0 {
            if rt.physics_state != 0.0 && rt.physics_state != 2.0 { rt.physics_state = 0.0; }
            return;
        }
        rt.state_remaining_ms = max(0.0, rt.state_remaining_ms - milliseconds);
        if rt.state_remaining_ms == 0.0 { rt.physics_state = 0.0; }
        self.v.state.boost_time = if rt.physics_state >= 1.0 && rt.physics_state <= 11.0 { rt.state_remaining_ms * 0.001 } else { 0.0 };
    }

    /// accumulateSpeedCharge.
    pub fn accumulate_speed_charge(&mut self, seconds: f64, full_3d_rail: bool) {
        let (rt, t) = (&mut self.v.runtime, self.tuning);
        if !rt.tachometer_inc_gauge || self.v.item_mode { return; }
        rt.drift_gauge_elapsed = fr(rt.drift_gauge_elapsed + seconds);
        let mut rate = fr(t.charge_boost_by_speed);
        if rt.charger_enabled && rt.charger_active { rate = fr(rate + fr(t.charge_boost_by_speed_added)); }
        let mut gain = fr(seconds * rate);
        if full_3d_rail { gain = fr(gain * 2.0); }
        let updated = fr(rt.committed_gauge + gain);
        let cap = fr(max(fr(t.drift_max_gauge), 1.0));
        rt.committed_gauge = if updated >= cap { cap } else { updated };
    }

    /// drift-gauge.ts accumulateDriftCharge.
    pub fn accumulate_drift_charge(&mut self, seconds: f64, full_3d_rail: bool) {
        if self.v.speed_race_mode.is_some() { super::unported("speedRaceMode"); }
        let (rt, t) = (&mut self.v.runtime, self.tuning);
        if self.v.item_mode || (!self.v.wheels.grounded && !full_3d_rail) || !rt.drift_gauge_window || rt.local_forward_speed < 0.0 { return; }
        if t.drift_max_gauge == 1.0 { rt.pending_gauge = 1.0; return; }
        let mut charge = fr(fr(rt.local_right_speed * rt.local_right_speed) * seconds);
        if full_3d_rail { charge = fr(charge * 2.0); }
        rt.drift_gauge_elapsed = fr(rt.drift_gauge_elapsed + seconds);
        let mut weighted = if rt.drift_gauge_elapsed < 0.2 { fr(3.0 * charge) }
            else if rt.drift_gauge_elapsed < 0.5 { fr(1.5 * charge) }
            else { fr(charge / fr(2.0 * rt.drift_gauge_elapsed)) };
        if rt.charger_enabled && rt.charger_active { weighted = fr(weighted * t.drift_gauge_factor); }
        rt.pending_gauge = fr(rt.pending_gauge + weighted);
    }

    /// drift-gauge.ts commitDriftCharge.
    pub fn commit_drift_charge(&mut self) {
        let rt = &mut self.v.runtime;
        let charge = fr(rt.committed_gauge + rt.pending_gauge);
        let cap = fr(self.tuning.drift_max_gauge);
        rt.committed_gauge = if charge < cap { charge } else { cap };
        rt.drift_gauge_window = false;
        rt.drift_gauge_elapsed = 0.0;
        let pending = rt.pending_gauge;
        self.accumulate_vehicle_team_gauge(pending);
        let rt = &mut self.v.runtime;
        rt.last_committed_pending = rt.pending_gauge;
        rt.pending_gauge = 0.0;
    }

    /// drift-gauge.ts updateDriftWindows.
    pub fn update_drift_windows(&mut self, seconds: f64) {
        let rt = &mut self.v.runtime;
        if rt.drift_lifecycle_b50 > 0.0 {
            let remaining = fr(rt.drift_lifecycle_b50 - seconds);
            rt.drift_lifecycle_b50 = if 0.0 < remaining { remaining } else { 0.0 };
        }
        if rt.drift_lifecycle_b44 > 0.0 || rt.physics_state == 2.0 {
            rt.drift_lifecycle_b44 = fr(rt.drift_lifecycle_b44 - seconds);
            if rt.drift_lifecycle_b44 <= 0.0 {
                rt.drift_lifecycle_b44 = 0.0;
                if rt.physics_state == 2.0 { rt.physics_state = 0.0; }
            }
        }
    }

    /// drift-gauge.ts preserveDriftChargeAfterCollision.
    pub fn preserve_drift_charge_after_collision(&mut self, charger_collision: bool) {
        let (rt, t) = (&mut self.v.runtime, self.tuning);
        if !t.drift_gauge_reset { return; }
        let preserve = fr(t.drift_gague_preserve_percent);
        if preserve == 0.0 {
            rt.drift_tail_latch = false;
            rt.drift_gauge_window = false;
            rt.drift_gauge_elapsed = 0.0;
        }
        if preserve != 0.0 { rt.tachometer_gauge_preserve_marker = rt.pending_gauge > 0.0; }
        let factor = if charger_collision && rt.charger_enabled && rt.charger_active { 100.0 } else { preserve };
        rt.pending_gauge = fr(rt.pending_gauge * factor);
    }
}
