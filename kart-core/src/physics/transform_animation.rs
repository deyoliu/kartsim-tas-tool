//! tools/transform-animation.mjs: the kart transform animation, whose slot feeds back into the physics
//! (a transform-booster kart boosts with transAccelFactor while the slot is 2, 4, 5 or 6). A state without an
//! override ends when the kart's own clip for it ends (clip_ms, tools/kart-clips.json); a state the kart has no
//! clip for is never entered and a state without a clip never ends (the game's kart animation).
use super::state::AnimationInput;
use serde::{Deserialize, Serialize};

/// The kart's visual settings the animation reads (tools/kart-visual/<id>.json plus its clips from tools/kart-clips.json).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransformVisual {
    pub transform_time: f64, pub auto_charge_low_speed: f64, pub is_transform_auto_charge: bool,
    /// Clip length in ms per animation state 0..n; None for a table built before the clips were added.
    #[serde(default)]
    pub clip_ms: Option<Vec<f64>>,
}

impl TransformVisual {
    fn clip(&self, state: f64) -> Option<f64> {
        self.clip_ms.as_ref().expect("transform animation: the kart has no clip lengths (rebuild kart-core/data/vehicles.json)").get(state as usize).copied()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransformAnimation { pub state: f64, pub entered_at: f64, pub duration: f64, pub previous_physics_state: f64 }

impl TransformAnimation {
    /// reset.
    pub fn new(now_ms: f64) -> TransformAnimation {
        TransformAnimation { state: 0.0, entered_at: now_ms, duration: 0.0, previous_physics_state: 0.0 }
    }

    fn enter(&mut self, visual: &TransformVisual, state: f64, now_ms: f64, duration: f64) {
        if visual.clip(state).is_none() { return; }
        self.state = state;
        self.entered_at = now_ms;
        self.duration = if duration > 0.0 { duration } else { 0.0 };
    }

    /// update: one frame; returns the slot written back into the physics.
    pub fn update(&mut self, visual: &TransformVisual, enabled: bool, now_ms: f64, input: Option<AnimationInput>) -> f64 {
        if !enabled { return 0.0; }
        if let Some(input) = input {
            let charging = (visual.is_transform_auto_charge && input.display_speed_kmh > visual.auto_charge_low_speed)
                || (input.physics_state > 2.0 && input.physics_state < 12.0);
            if input.dual_mode == 1.0 || input.dual_mode == 2.0 {
                if charging && self.state == 2.0 { self.enter(visual, 4.0, now_ms, visual.transform_time); }
            } else if input.physics_state != 10.0 && (self.state == 4.0 || self.state == 5.0) { self.enter(visual, 6.0, now_ms, 0.0); }
            if charging && (self.state == 0.0 || self.state == 3.0) { self.enter(visual, 1.0, now_ms, visual.transform_time); }
            else if !charging && (self.state == 1.0 || self.state == 2.0) { self.enter(visual, 3.0, now_ms, 0.0); }
            if input.physics_state == 10.0 && self.previous_physics_state != 10.0 && self.state < 4.0 { self.enter(visual, 4.0, now_ms, 1.0); }
            self.previous_physics_state = input.physics_state;
        }
        let next = match self.state as i32 { 1 => Some(2.0), 6 => Some(2.0), 3 => Some(0.0), 4 => Some(5.0), _ => None };
        if let (Some(next), Some(clip)) = (next, visual.clip(self.state)) {
            let wait = if self.duration > 0.0 { self.duration } else { clip };
            if now_ms - self.entered_at >= wait { self.enter(visual, next, now_ms, 0.0); }
        }
        self.state
    }
}
