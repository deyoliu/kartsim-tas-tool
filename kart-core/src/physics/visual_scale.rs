//! driving/visual-scale.ts: squash suppression, the flattened-body animation, and course scale and gravity events.
use super::num::{fr, max, min, trunc};
use super::state::V3;
use super::Sim;
use crate::math::to_uint32;

const VISUAL_PULSE_KEYFRAMES: [[f64; 4]; 7] = [
    [0.0, 0.8999999761581421, 0.8999999761581421, 1.399999976158142],
    [100.0, 1.399999976158142, 1.0, 0.6000000238418579],
    [200.0, 0.699999988079071, 1.0, 1.2999999523162842],
    [300.0, 1.100000023841858, 1.0, 0.8999999761581421],
    [400.0, 0.800000011920929, 1.0, 1.2000000476837158],
    [500.0, 1.2000000476837158, 1.0, 0.800000011920929],
    [600.0, 1.2000000476837158, 1.2000000476837158, 1.2000000476837158],
];

impl Sim<'_> {
    /// advanceObstacleSuppression. The flying-pet listeners it notifies are presentation only.
    pub fn advance_obstacle_suppression(&mut self, elapsed_ms: f64) {
        let mode = self.vehicle_visual_scale_mode();
        let rt = &mut self.v.runtime;
        if rt.obstacle_suppression_remaining_ms <= 0.0 { return; }
        rt.obstacle_suppression_remaining_ms = max(0.0, rt.obstacle_suppression_remaining_ms - max(0.0, trunc(elapsed_ms)));
        if rt.obstacle_suppression_remaining_ms != 0.0 { return; }
        if !rt.race_motion_locked { rt.press_protected1_c0 = false; }
        rt.press_state = 0.0;
        rt.obstacle_suppression_latch = false;
        if mode != 0.0 { rt.visual_scale_restore_pending = true; }
    }

    /// vehicleVisualScaleMode: the axis flattened to 0.2 in the presentation scale.
    pub fn vehicle_visual_scale_mode(&self) -> f64 {
        let s = self.v.runtime.visual_scale_a;
        let flat = fr(0.2);
        if s.y == flat { 3.0 } else if s.x == flat { 2.0 } else if s.z == flat { 1.0 } else { 0.0 }
    }

    /// setVehicleVisualScaleMode: mode 1 flattens z to 0.2 (a hard press), any other mode flattens x. The giant mode's hook is absent in a time attack.
    pub fn set_vehicle_visual_scale_mode(&mut self, mode: f64) {
        self.v.runtime.visual_scale_a = if mode == 1.0 { V3::new(fr(1.2), fr(1.2), fr(0.2)) } else { V3::new(fr(0.2), fr(1.2), fr(1.2)) };
    }

    /// updateVehicleVisualScale: a flattened body back through the 600 ms keyframes.
    pub fn update_vehicle_visual_scale(&mut self, now_ms: f64) {
        let rt = &mut self.v.runtime;
        let now = to_uint32(now_ms) as f64;
        if rt.visual_scale_restore_pending || rt.visual_scale_transition_anchor_ms == Some(0.0) {
            rt.visual_scale_restore_pending = false;
            rt.visual_scale_transition_anchor_ms = Some(now);
        }
        let Some(anchor) = rt.visual_scale_transition_anchor_ms else { return };
        let elapsed = min(600.0, max(0.0, now - anchor));
        let mut index = 0;
        while index + 1 < VISUAL_PULSE_KEYFRAMES.len() && elapsed > VISUAL_PULSE_KEYFRAMES[index + 1][0] { index += 1; }
        let start = VISUAL_PULSE_KEYFRAMES[index];
        let end = VISUAL_PULSE_KEYFRAMES[(index + 1).min(VISUAL_PULSE_KEYFRAMES.len() - 1)];
        let duration = end[0] - start[0];
        let progress = if duration == 0.0 { 0.0 } else { fr(fr(elapsed - start[0]) / fr(duration)) };
        let remaining = fr(1.0 - progress);
        let blend = |i: usize| fr(fr(end[i] * progress) + fr(start[i] * remaining));
        rt.visual_scale_a = V3::new(blend(1), blend(2), blend(3));
        let s = rt.visual_scale_a;
        if s.x >= 1.0 && s.y >= 1.0 && s.z >= 1.0 {
            rt.visual_scale_a = V3::new(1.0, 1.0, 1.0);
            rt.visual_scale_transition_anchor_ms = None;
        }
    }

    /// updateVehicleScaleMode (no giant mode in time attack).
    pub fn update_vehicle_scale_mode(&mut self, now_ms: f64) {
        if self.v.giant.is_some() { super::unported("giant scale"); }
        self.update_vehicle_event_scale(now_ms);
        self.update_vehicle_visual_scale(now_ms);
    }

    /// updateVehicleEventScale: only course scale events start it, and the four tracks have none.
    pub fn update_vehicle_event_scale(&mut self, _now_ms: f64) {
        if self.v.runtime.event_scale_mode != 1.0 { return; }
        super::unported("course scale event");
    }

    /// updateVehicleEventGravity.
    pub fn update_vehicle_event_gravity(&mut self, now_ms: f64) {
        let grounded = self.v.wheels.grounded;
        let rt = &mut self.v.runtime;
        let now = to_uint32(now_ms);
        if rt.gravity_divisor != 1.0 && rt.gravity_anchor_ms == 0.0 {
            rt.gravity_anchor_ms = now as f64;
            return;
        }
        if now.wrapping_sub(to_uint32(rt.gravity_anchor_ms)) <= 1_000 || rt.gravity_divisor == 1.0 || !grounded { return; }
        rt.gravity_divisor = 1.0;
        rt.gravity_anchor_ms = 0.0;
    }
}
