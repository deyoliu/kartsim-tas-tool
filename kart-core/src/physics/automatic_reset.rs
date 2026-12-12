//! driving/automatic-reset.ts: sustained-contact timers that request an automatic reset.
use super::num::fr;
use super::state::V3;
use super::Sim;

impl Sim<'_> {
    /// advanceCollisionResetTimer.
    fn advance_collision_reset_timer(&mut self, elapsed: f64, interrupted: bool, seconds: f64, threshold: f64) -> f64 {
        if interrupted { return 0.0; }
        let next = fr(elapsed + seconds);
        if next > threshold { self.v.runtime.automatic_reset_request = true; }
        next
    }

    /// updatePrimaryCollisionResetTimers: low and high wall contact counted separately.
    pub fn update_primary_collision_reset_timers(&mut self, response_hit: bool, low_hit: bool, seconds: f64) {
        let low = self.v.runtime.automatic_reset_low_collision_time;
        self.v.runtime.automatic_reset_low_collision_time = self.advance_collision_reset_timer(low, !response_hit || !low_hit, seconds, 1.0);
        let high = self.v.runtime.automatic_reset_high_collision_time;
        self.v.runtime.automatic_reset_high_collision_time = self.advance_collision_reset_timer(high, !response_hit || low_hit, seconds, 1.0);
    }

    /// updateObstacleCollisionResetTimer.
    pub fn update_obstacle_collision_reset_timer(&mut self, collided: bool, seconds: f64) {
        let t = self.v.runtime.automatic_reset_obstacle_time;
        self.v.runtime.automatic_reset_obstacle_time = self.advance_collision_reset_timer(t, !collided, seconds, fr(0.4));
    }
}

impl Sim<'_> {
    /// activateDirectionalCollisionPress: the directional squash and a reset request. The flying-pet listeners are presentation only,
    /// and a time attack has no item effects to ask for a crush reset.
    pub fn activate_directional_collision_press(&mut self, mode: f64) {
        self.v.runtime.press_state = mode;
        self.set_vehicle_visual_scale_mode(mode);
        self.v.runtime.obstacle_suppression_remaining_ms = 2_000.0;
        self.v.runtime.automatic_reset_request = true;
    }

    /// activateHardCollisionPress: a hard press stops both linear and angular motion.
    pub fn activate_hard_collision_press(&mut self) {
        self.v.runtime.press_state = 1.0;
        self.set_vehicle_visual_scale_mode(1.0);
        self.v.runtime.obstacle_suppression_remaining_ms = 500.0;
        self.v.runtime.press_protected1_c0 = true;
        self.v.body.linear_velocity = V3::ZERO;
        self.v.body.angular_velocity = V3::ZERO;
        self.v.runtime.collision_response_magnitude_b6_c = 0.0;
        self.v.runtime.obstacle_suppression_latch = true;
    }
}
