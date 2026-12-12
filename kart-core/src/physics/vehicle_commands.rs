//! driving/vehicle-commands.ts: the driving commands keyboard driving sends, and the per-frame inventory and
//! animation hooks. Route surface tags: on the four tracks only "warpnext", which changes nothing here.
use super::driving_input::Effect;
use super::num::{fr, max, trunc};
use super::state::{AnimationInput, Input};
use super::Sim;
use crate::math::to_uint32;

impl Sim<'_> {
    /// synchronizeVehicleClock: the next update measures its elapsed time from `now_ms` (a vehicle that checks the client frame rate keeps its rhythm).
    pub fn synchronize_vehicle_clock(&mut self, now_ms: f64) {
        let preserve = self.v.check_client_framerate;
        let c = &mut self.v.clock;
        if preserve && c.rhythm_enabled { if c.pending_rhythm_previous_ms.is_none() { c.pending_rhythm_previous_ms = Some(c.last_ms); } }
        else { c.pending_rhythm_previous_ms = None; }
        c.last_ms = to_uint32(max(0.0, trunc(now_ms))) as f64;
    }

    /// setVehicleDualBoostAuto: the automatic dual booster on or off. Off, the dual booster starts only from a booster key press inside the ready
    /// window (the AI board's rule, race-configuration.ts applyRaceOptions); the arm flag stays on for karts 1096 and 1106 and off for 1097.
    pub fn set_vehicle_dual_boost_auto(&mut self, enabled: bool, kart_id: u32) {
        self.v.dual_boost_auto = enabled;
        self.v.dual_boost_auto_arm = kart_id == 1096 || kart_id == 1106 || (kart_id != 1097 && enabled);
    }

    /// handleVehicleDrivingCommand.
    pub fn handle_vehicle_driving_command(&mut self, effect: Effect, input: &Input) {
        let t = self.tuning;
        match effect {
            Effect::DriftStart { direction } => {
                let rt = &mut self.v.runtime;
                if rt.drift_decay <= 0.0 {
                    rt.active_drift = true;
                    rt.trigger_phase = true;
                    rt.drift_tail_latch = rt.local_forward_speed > 0.0;
                    if !rt.contact_working { rt.delayed_drift_request = true; }
                }
                self.v.state.drift_direction = direction;
            }
            Effect::DriftStop => self.stop_vehicle_drift(),
            Effect::UseItemOrBooster => {
                self.start_vehicle_normal_booster(input.forward);
                self.arm_vehicle_dual_booster();
            }
            Effect::InstantAcceleration => {
                let rt = &mut self.v.runtime;
                if t.inst_accel_gauge_length > 0.0 && rt.instant_gauge >= t.inst_accel_gauge_min_usable { rt.instant_acceleration_active = true; }
            }
            Effect::ForwardDown => {
                let rt = &mut self.v.runtime;
                rt.forward_one_shot = true;
                if rt.drift_lifecycle_b50 > 0.0 {
                    // startDriftInstantBoost: the drift-exit boost.
                    rt.drift_lifecycle_b50 = 0.0;
                    rt.drift_lifecycle_b44 = if t.drift_boost_tick != 0.0 && !t.drift_boost_tick.is_nan() { fr(fr(t.drift_boost_tick) / 1000.0) } else { fr(0.5) };
                    rt.physics_state = 2.0;
                    rt.state_remaining_ms = 0.0;
                    self.v.state.boost_time = 0.0;
                }
            }
            Effect::ForwardUp => {
                let rt = &mut self.v.runtime;
                if rt.physics_state < 13.0 || rt.physics_state > 16.0 {
                    rt.physics_state = 0.0;
                    rt.state_remaining_ms = 0.0;
                    self.v.state.boost_time = 0.0;
                }
            }
            Effect::ReverseDown | Effect::ReverseUp => {}
        }
    }

    /// stopVehicleDrift.
    pub fn stop_vehicle_drift(&mut self) {
        let dirt = self.surface() == Some("dirt");
        let rt = &mut self.v.runtime;
        if dirt && rt.active_drift && rt.road_transient <= 0.0 {
            let speed_fraction = fr(rt.body_speed / 120.0);
            rt.road_transient = fr(10.0 * fr(speed_fraction * speed_fraction));
        }
        rt.active_drift = false;
        rt.delayed_drift_request = false;
    }

    /// startVehicleRaceBooster: the start boost, pressed within 100 ms of GO.
    pub fn start_vehicle_race_booster(&mut self) {
        let duration = max(0.0, trunc(self.tuning.start_booster_time_speed));
        let rt = &mut self.v.runtime;
        if rt.physics_state != 0.0 { return; }
        rt.physics_state = 1.0;
        rt.state_remaining_ms = duration;
        self.v.state.boost_time = duration * 0.001;
    }

    /// updateVehicleModeInventory: a full drift gauge becomes a nitro slot.
    pub fn update_vehicle_mode_inventory(&mut self) -> bool {
        let gauge_max = fr(max(self.tuning.drift_max_gauge, 1.0));
        let rt = &mut self.v.runtime;
        if rt.committed_gauge != gauge_max { return false; }
        rt.reset_refill_initial = 0.0;
        rt.reset_refill_remaining = 0.0;
        rt.committed_gauge = fr(rt.committed_gauge - gauge_max);
        if let Some(empty) = rt.speed_slots.iter().position(|&s| s == -1.0) { rt.speed_slots[empty] = 6.0; }
        self.v.state.nitro = rt.speed_slots.iter().filter(|&&s| s == 6.0 || s == 14.0).count() as f64;
        self.publish_vehicle_gauge();
        true
    }

    /// setVehicleAnimationSlot.
    pub fn set_vehicle_animation_slot(&mut self, slot: f64) {
        assert!(slot.fract() == 0.0 && (0.0..=6.0).contains(&slot), "an animation slot lies in 0..6");
        self.v.runtime.animation_slot = slot;
    }

    /// consumeVehicleKartAnimationInput.
    pub fn consume_vehicle_kart_animation_input(&mut self) -> Option<AnimationInput> { self.v.runtime.animation_input.take() }

    /// handleVehicleRouteSurfaceTag: only the rail kinds (route-tag.ts routeSurfaceKind: the labels "rail" and "rail, norain") do anything to
    /// the kart; any other label that mentions "rail" is "unclosed" (not handled) and the rest are effects of the picture.
    pub fn handle_vehicle_route_surface_tag(&mut self, tag: &str) {
        let label = [":in:next", ":in:prev", ":out:next", ":out:prev"].iter().find_map(|suffix| tag.strip_suffix(suffix)).unwrap_or(tag);
        if label != "rail" && label != "rail, norain" { return; }
        if tag.contains("out:next") { self.v.request_vehicle_motion_mode(true, 6.0); }
        if tag.contains("in:next") { self.enter_vehicle_rail_mode(); }
    }
}
