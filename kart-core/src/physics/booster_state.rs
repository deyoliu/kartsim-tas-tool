//! driving/booster-state.ts: nitro slots, the charger, and the dual booster.
use super::num::{fr, max, trunc};
use super::state::AnimationInput;
use super::Sim;
use crate::math::to_uint32;

const ORDINARY_BOOSTER_SLOT: f64 = 6.0;
const TEAM_BOOSTER_SLOT: f64 = 14.0;

impl Sim<'_> {
    fn booster_slot_count(&self) -> f64 {
        self.v.runtime.speed_slots.iter().filter(|&&s| s == ORDINARY_BOOSTER_SLOT || s == TEAM_BOOSTER_SLOT).count() as f64
    }

    /// startVehicleNormalBooster: consume the first nitro slot and enter the boost state.
    pub fn start_vehicle_normal_booster(&mut self, forward: f64) -> bool {
        let t = self.tuning;
        if self.v.item_mode { return false; }
        let rt = &mut self.v.runtime;
        if (rt.physics_state != 0.0 && rt.physics_state != 18.0) || forward <= 0.0 { return false; }
        let first = rt.speed_slots.first().copied();
        if rt.speed_slot_disabled.first().copied().unwrap_or(false) { return false; }
        let team = first == Some(TEAM_BOOSTER_SLOT) && self.v.team_booster;
        if first != Some(ORDINARY_BOOSTER_SLOT) && !team { return false; }
        rt.speed_slots.remove(0);
        rt.speed_slots.push(-1.0);
        if !rt.speed_slot_disabled.is_empty() { rt.speed_slot_disabled.remove(0); }
        rt.speed_slot_disabled.push(false);
        self.v.state.nitro = self.booster_slot_count();
        let rt = &mut self.v.runtime;
        let duration = max(0.0, trunc(if team { t.team_booster_time } else { t.normal_booster_time }));
        rt.tachometer_normal_booster_duration = Some(duration);
        rt.physics_state = if team { 4.0 } else { 3.0 };
        rt.dual_active_speed_locked = false;
        rt.state_remaining_ms = duration;
        self.v.state.boost_time = duration * 0.001;
        if !rt.race_motion_locked {
            rt.result_booster_count = to_uint32(rt.result_booster_count + 1.0) as f64;
            rt.charger_booster_uses += 1.0;
            if rt.charger_enabled && !rt.charger_active { rt.charger_pending_uses += 1.0; }
            self.activate_vehicle_charger();
        }
        true
    }

    /// activateVehicleCharger: on the configured nth booster use.
    pub fn activate_vehicle_charger(&mut self) {
        let uses_per_charge = to_uint32(self.tuning.charger_system_booster_use_count) as f64;
        let duration = self.vehicle_charger_duration_ms();
        let rt = &mut self.v.runtime;
        if !rt.charger_enabled || uses_per_charge == 0.0 || rt.charger_booster_uses == 0.0
            || trunc(rt.charger_booster_uses / uses_per_charge) <= rt.charger_activations
            || rt.charger_expiry_ms > rt.current_update_ms || rt.charger_active
            || rt.charger_pending_uses != uses_per_charge { return; }
        rt.charger_active = true;
        rt.charger_activations += 1.0;
        rt.charger_pending_uses = 0.0;
        rt.charger_expiry_ms = to_uint32(rt.current_update_ms + duration) as f64;
    }

    /// vehicleChargerDurationMs.
    pub fn vehicle_charger_duration_ms(&self) -> f64 {
        trunc(max(1.0, fr(fr(self.tuning.charger_system_use_time) * self.v.runtime.charger_duration_scale)))
    }

    /// expireVehicleCharger.
    pub fn expire_vehicle_charger(&mut self, now_ms: f64) {
        let rt = &mut self.v.runtime;
        if rt.charger_expiry_ms == 0.0 || !rt.charger_active || !rt.charger_enabled || now_ms <= rt.charger_expiry_ms { return; }
        rt.charger_active = false;
        rt.charger_expiry_ms = 0.0;
        rt.charger_pending_uses = 0.0;
    }

    /// updateVehicleDualBooster: refresh the animation view and move a prepared dual booster on.
    pub fn update_vehicle_dual_booster(&mut self) {
        let t = self.tuning;
        let rt = &mut self.v.runtime;
        rt.animation_input = Some(AnimationInput {
            physics_state: rt.physics_state,
            display_speed_kmh: rt.cached_display_speed_kmh,
            dual_mode: rt.dual_booster_mode,
            dual_booster_state: rt.dual_booster_state,
            dual_ready_remaining_ms: max(0.0, trunc(rt.dual_ready_remaining_ms)),
        });
        if rt.physics_state == 10.0 {
            if fr(t.dual_trans_low_speed) > rt.cached_display_speed_kmh {
                rt.physics_state = if rt.dual_booster_team { 4.0 } else { 3.0 };
                rt.dual_booster_state = 4.0;
                rt.dual_booster_mode = 0.0;
                rt.dual_ready_remaining_ms = 0.0;
                rt.dual_active_speed_locked = true;
                return;
            }
            rt.dual_booster_mode = 3.0;
            rt.dual_ready_remaining_ms = 0.0;
            return;
        }
        if let Some(remaining) = self.refresh_vehicle_dual_booster_ready() {
            let auto_arm = self.v.dual_boost_auto_arm;
            let rt = &mut self.v.runtime;
            if auto_arm { rt.dual_booster_state = 6.0; }
            if rt.dual_booster_state == 6.0 && remaining <= 0.0 {
                rt.dual_booster_team = rt.physics_state == 4.0;
                rt.physics_state = 10.0;
                rt.dual_booster_state = 5.0;
                rt.dual_booster_mode = 3.0;
                rt.dual_ready_remaining_ms = 0.0;
            }
        }
    }

    /// armVehicleDualBooster.
    pub fn arm_vehicle_dual_booster(&mut self) {
        let s = self.v.runtime.physics_state;
        if s != 3.0 && s != 4.0 { return; }
        if self.refresh_vehicle_dual_booster_ready().is_some() { self.v.runtime.dual_booster_state = 6.0; }
    }

    /// refreshVehicleDualBoosterReady: readiness from elapsed boost ticks and speed.
    pub fn refresh_vehicle_dual_booster_ready(&mut self) -> Option<f64> {
        let t = self.tuning;
        let auto = self.v.dual_boost_auto;
        let item_mode = self.v.item_mode;
        let rt = &mut self.v.runtime;
        if !t.dual_booster_enabled || item_mode {
            rt.dual_ready_remaining_ms = 0.0;
            return None;
        }
        if rt.dual_active_speed_locked && (rt.physics_state == 3.0 || rt.physics_state == 4.0) {
            rt.dual_booster_state = 4.0;
            rt.dual_booster_mode = 0.0;
            rt.dual_ready_remaining_ms = 0.0;
            return None;
        }
        let team = rt.physics_state == 4.0;
        let clear = |rt: &mut super::state::Runtime, state: f64| {
            rt.dual_booster_state = state;
            if rt.dual_booster_mode == 1.0 { rt.dual_booster_mode = 0.0; }
        };
        if rt.physics_state != 3.0 && !team {
            rt.dual_ready_remaining_ms = 0.0;
            let state = if rt.physics_state == 0.0 { 0.0 } else { 1.0 };
            clear(rt, state);
            return None;
        }
        let duration = max(0.0, trunc(if team { t.team_booster_time } else { t.normal_booster_time }));
        let elapsed = duration - rt.state_remaining_ms;
        let tick = fr(fr(duration) / 100.0);
        let minimum = trunc(fr(tick * fr(t.dual_booster_tick_min)));
        let maximum = trunc(fr(tick * fr(t.dual_booster_tick_max)));
        // classifyVehicleDualBoosterReady
        rt.dual_booster_state = if elapsed > maximum + 50.0 { 3.0 }
            else if elapsed < minimum { 2.0 }
            else if fr(t.dual_trans_low_speed) > rt.cached_display_speed_kmh { 4.0 }
            else if rt.dual_booster_state == 6.0 { 6.0 }
            else if auto { 7.0 } else { 8.0 };
        if rt.dual_booster_state < 6.0 {
            rt.dual_ready_remaining_ms = 0.0;
            let state = rt.dual_booster_state;
            clear(rt, state);
            return None;
        }
        rt.dual_booster_mode = 1.0;
        rt.dual_ready_remaining_ms = max(0.0, maximum - elapsed);
        Some(maximum - elapsed)
    }
}
