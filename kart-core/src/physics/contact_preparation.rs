//! driving/contact-preparation.ts.
use super::num::{fr, max, min};
use super::state::V3;
use super::vec::road_dot;
use super::Sim;

impl Sim<'_> {
    /// rebuildVehicleBodyState: consume staged impulses into force and torque, refresh the velocity projections.
    pub fn rebuild_vehicle_body_state(&mut self) {
        let v = &mut self.v;
        v.scratch.force = v.runtime.staged_external_force;
        v.scratch.torque = v.runtime.staged_external_torque;
        v.runtime.staged_external_force = V3::ZERO;
        v.runtime.staged_external_torque = V3::ZERO;
        v.wheels.surface_velocity = V3::ZERO;
        let b = &v.body;
        v.runtime.local_forward_speed = road_dot(b.linear_velocity, b.forward);
        v.runtime.local_right_speed = road_dot(b.linear_velocity, b.right);
        v.runtime.local_up_speed = road_dot(b.linear_velocity, b.up);
        v.runtime.body_speed = fr(road_dot(b.linear_velocity, b.linear_velocity).sqrt());
    }

    /// applyBoosterChargeRoad.
    pub fn apply_booster_charge_road(&mut self) {
        if self.surface() != Some("bcharge") { return; }
        let limit = fr(max(self.tuning.drift_max_gauge, 1.0));
        self.v.runtime.committed_gauge = fr(min(limit, fr(self.v.runtime.committed_gauge + fr(1.6))));
    }

    /// updateSpeedChargeEligibility.
    pub fn update_speed_charge_eligibility(&mut self, full_3d_rail: bool) {
        let (rt, t) = (&mut self.v.runtime, self.tuning);
        let maximum = fr(max(fr(t.drift_max_gauge), 1.0));
        rt.tachometer_inc_gauge = fr(t.charge_boost_by_speed) != 0.0 && maximum != 1.0 && (full_3d_rail || rt.contact_working)
            && rt.physics_state == 0.0 && !rt.drift_gauge_window && fr(rt.cached_display_speed_kmh) >= fr(t.auto_charge_low_speed);
    }

    /// applyJumpRoadTuning.
    pub fn apply_jump_road_tuning(&mut self) {
        if !self.v.wheels.grounded || self.surface() != Some("점프") { return; }
        self.v.runtime.live_forward_accel = fr(6000.0);
        self.v.runtime.live_drag_factor = fr(0.5);
    }

    /// requestResetRoad.
    pub fn request_reset_road(&mut self) {
        if self.surface() == Some("리셋") { self.v.runtime.rail_reset_request = true; }
    }
}
