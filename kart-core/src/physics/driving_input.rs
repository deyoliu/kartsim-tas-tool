//! input/driving-input.ts: DrivingInputAccumulator, which turns key edges into the driving snapshot and commands.
use super::state::Input;
use serde::{Deserialize, Serialize};

/// DrivingAction ids.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action { SteerLeft, SteerRight, Forward, Reverse, Drift, UseItemOrBooster, GaugeState }

/// The commands the accumulator reports (DrivingInputEffect), as far as keyboard driving produces them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Effect {
    ForwardDown, ForwardUp, ReverseDown, ReverseUp,
    DriftStart { direction: f64 },
    DriftStop,
    UseItemOrBooster,
    InstantAcceleration,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputAccumulator {
    pub left_held: bool,
    pub right_held: bool,
    pub raw_drift_held: bool,
    pub derived_drift_held: bool,
    pub drift_started_this_hold: bool,
    pub forward_source: f64,
    pub reverse_source: f64,
    pub raw_steer: f64,
    pub swap_forward_reverse: bool,
    pub invert_steering: bool,
    pub action_marker_word: f64,
    pub forward_batch_gate: bool,
    pub forward_batch_down: bool,
    pub drift_press_count: f64,
    pub drift_release_marker: bool,
    /// The one object snapshot() rewrites and returns.
    pub snapshot_view: Input,
}

/// setActionBits: set one bit of a mutually exclusive pair while clearing its opposite.
fn set_action_bits(word: f64, on: i32, off: i32, enabled: bool) -> f64 {
    let w = word as i32;
    (if enabled { (w & !off) | on } else { (w & !on) | off }) as f64
}

impl InputAccumulator {
    /// dispatch: feeds the events in order; `report` gets each command with the accumulator as it is right then.
    pub fn dispatch(&mut self, events: &[(Action, bool)], report: &mut impl FnMut(Effect, &mut InputAccumulator)) {
        for &(action, down) in events {
            if action == Action::Forward {
                self.forward_batch_down = down;
                if self.forward_batch_gate {
                    if down { self.forward_batch_gate = false; } else { self.forward_batch_down = true; }
                    break;
                }
            }
            self.dispatch_one(action, down, report);
        }
    }

    /// snapshot: rewrites the shared view.
    pub fn snapshot(&mut self) -> Input {
        let v = &mut self.snapshot_view;
        v.forward = if self.swap_forward_reverse { self.reverse_source } else { self.forward_source };
        v.reverse = if self.swap_forward_reverse { self.forward_source } else { self.reverse_source };
        v.steer = self.raw_steer * if self.invert_steering { -1.0 } else { 1.0 };
        v.raw_steer = self.raw_steer;
        v.steering_inverted = self.invert_steering;
        v.raw_drift_held = self.raw_drift_held;
        v.derived_drift_held = self.derived_drift_held;
        v.action_marker_word = self.action_marker_word;
        *v
    }

    fn dispatch_one(&mut self, action: Action, down: bool, report: &mut impl FnMut(Effect, &mut InputAccumulator)) {
        match action {
            Action::SteerLeft | Action::SteerRight => {
                let left = action == Action::SteerLeft;
                if down {
                    self.set_raw_steer(if left { 1.0 } else { -1.0 });
                    if left { self.left_held = true } else { self.right_held = true }
                } else if left {
                    self.left_held = false;
                    self.set_raw_steer(if self.right_held { -1.0 } else { 0.0 });
                } else {
                    self.right_held = false;
                    self.set_raw_steer(if self.left_held { 1.0 } else { 0.0 });
                }
                self.update_drift_chord(down, report);
            }
            Action::Forward => {
                self.forward_source = if down { 1.0 } else { 0.0 };
                self.action_marker_word = set_action_bits(self.action_marker_word, 1, 2, down);
                report(if down { Effect::ForwardDown } else { Effect::ForwardUp }, self);
            }
            Action::Reverse => {
                self.reverse_source = if down { 1.0 } else { 0.0 };
                self.action_marker_word = set_action_bits(self.action_marker_word, 4, 8, down);
                report(if down { Effect::ReverseDown } else { Effect::ReverseUp }, self);
            }
            Action::Drift => {
                self.raw_drift_held = down;
                if down {
                    self.drift_press_count = ((self.drift_press_count as i32 + 1) & 0xffff) as f64;
                    self.drift_release_marker = false;
                } else {
                    self.drift_release_marker = true;
                    self.drift_started_this_hold = false;
                }
                self.update_drift_chord(down, report);
            }
            Action::UseItemOrBooster => if down { report(Effect::UseItemOrBooster, self) },
            Action::GaugeState => if down { report(Effect::InstantAcceleration, self) },
        }
    }

    fn update_drift_chord(&mut self, pressed: bool, report: &mut impl FnMut(Effect, &mut InputAccumulator)) {
        if pressed {
            if !self.raw_drift_held || self.raw_steer == 0.0 || self.drift_started_this_hold { return; }
            self.drift_started_this_hold = true;
            self.derived_drift_held = true;
            report(Effect::DriftStart { direction: if self.raw_steer > 0.0 { 1.0 } else { -1.0 } }, self);
            return;
        }
        self.derived_drift_held = self.raw_drift_held;
        report(Effect::DriftStop, self);
    }

    fn set_raw_steer(&mut self, direction: f64) {
        self.raw_steer = direction;
        let w = self.action_marker_word;
        self.action_marker_word = if direction > 0.0 {
            set_action_bits(set_action_bits(w, 16, 32, true), 64, 128, false)
        } else if direction < 0.0 {
            set_action_bits(set_action_bits(w, 64, 128, true), 16, 32, false)
        } else {
            set_action_bits(set_action_bits(w, 16, 32, false), 64, 128, false)
        };
    }
}
