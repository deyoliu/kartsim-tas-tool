// Generated from KartSim driving/initial-state.ts numberIndex and flagIndex (the runtime's 90 numbers and 34 flags).
// Regenerate with the script in kart-core/tools/gen-runtime.py when KartSim changes them.

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeValues {
    pub trigger_timer: f64, // 0
    pub drift_gauge_elapsed: f64, // 1
    pub pending_gauge: f64, // 2
    pub committed_gauge: f64, // 3
    pub team_gauge_value: f64, // 4
    pub team_gauge_tick_ms: f64, // 5
    pub team_gauge_charge: f64, // 6
    pub instant_gauge: f64, // 7
    pub instant_wall_pre_speed_kmh: f64, // 8
    pub instant_wall_collision_anchor_ms: f64, // 9
    pub instant_wall_cooldown_anchor_ms: f64, // 10
    pub reset_refill_initial: f64, // 11
    pub reset_refill_remaining: f64, // 12
    pub reset_refill_anchor_ms: f64, // 13
    pub wall_collision_pre_speed_kmh: f64, // 14
    pub wall_collision_anchor_ms: f64, // 15
    pub result_crash_anchor_ms: f64, // 16
    pub result_crash_count: f64, // 17
    pub result_booster_count: f64, // 18
    pub current_update_ms: f64, // 19
    pub current_reverse_snapshot: f64, // 20
    pub last_committed_pending: f64, // 21
    pub reverse_accumulator: f64, // 22
    pub steering_envelope: f64, // 23
    pub steering_angle: f64, // 24
    pub tire_transient: f64, // 25
    pub motorcycle_drift_timestamp_ms: f64, // 26
    pub motorcycle_transient_torque: f64, // 27
    pub trigger_raw_steer: f64, // 28
    pub road_transient: f64, // 29
    pub drift_decay: f64, // 30
    pub tire_envelope: f64, // 31
    pub tire_envelope_rate: f64, // 32
    pub drift_lifecycle_b44: f64, // 33
    pub drift_lifecycle_b50: f64, // 34
    pub physics_state: f64, // 35
    pub state_remaining_ms: f64, // 36
    pub dual_booster_mode: f64, // 37
    pub dual_booster_state: f64, // 38
    pub drive_scale: f64, // 39
    pub live_forward_accel: f64, // 40
    pub live_drag_factor: f64, // 41
    pub steering_exponential_scale: f64, // 42
    pub drag_scale: f64, // 43
    pub catchup_drag_scale: f64, // 86
    pub catchup_steering_scale: f64, // 87
    pub charger_duration_scale: f64, // 89
    pub draft_acceleration_scale: f64, // 88
    pub gravity_divisor: f64, // 44
    pub gravity_anchor_ms: f64, // 45
    pub charger_booster_uses: f64, // 46
    pub charger_activations: f64, // 47
    pub charger_pending_uses: f64, // 48
    pub charger_expiry_ms: f64, // 49
    pub animation_slot: f64, // 50
    pub team_slot_window_end_ms: f64, // 51
    pub local_forward_speed: f64, // 52
    pub local_right_speed: f64, // 53
    pub local_up_speed: f64, // 54
    pub body_speed: f64, // 55
    pub mass_gravity_force: f64, // 56
    pub cached_display_speed_kmh: f64, // 57
    pub landing_shock_audio_strength: f64, // 58
    pub collision_motion_strength: f64, // 59
    pub collision_audio_strength: f64, // 60
    pub steering_collision_audio_gain: f64, // 61
    pub road_cooldown: f64, // 62
    pub motion_mode: f64, // 63
    pub rail_capture_timeout: f64, // 64
    pub rail_capture_delay: f64, // 65
    pub rail_entry_timer_a: f64, // 66
    pub rail_entry_timer_b: f64, // 67
    pub rail_return_timer: f64, // 68
    pub rail_bad_geometry_timer: f64, // 69
    pub rail_scalar0: f64, // 70
    pub rail_scalar1: f64, // 71
    pub rail_scalar2: f64, // 72
    pub rail_entry_marker: f64, // 73
    pub obstacle_suppression_remaining_ms: f64, // 74
    pub press_state: f64, // 75
    pub automatic_reset_low_collision_time: f64, // 76
    pub automatic_reset_high_collision_time: f64, // 77
    pub automatic_reset_obstacle_time: f64, // 78
    pub collision_response_magnitude_b6_c: f64, // 79
    pub event_scale_anchor_ms: f64, // 80
    pub event_scale_duration_ms: f64, // 81
    pub event_scale_mode: f64, // 82
    pub team_gauge_settled_at_ms: f64, // 83
    pub dual_ready_remaining_ms: f64, // 84
    pub speed_slot_reordered_at_ms: f64, // 85
    pub active_drift: bool, // flag 0
    pub trigger_phase: bool, // flag 1
    pub one_substep_drift: bool, // flag 2
    pub delayed_drift_request: bool, // flag 3
    pub drift_gauge_window: bool, // flag 4
    pub team_gauge_full_pending: bool, // flag 5
    pub instant_acceleration_active: bool, // flag 6
    pub tachometer_inc_gauge: bool, // flag 7
    pub tachometer_gauge_preserve_marker: bool, // flag 8
    pub drift_tail_latch: bool, // flag 9
    pub forward_one_shot: bool, // flag 10
    pub dual_booster_team: bool, // flag 11
    pub dual_active_speed_locked: bool, // flag 33
    pub race_motion_locked: bool, // flag 12
    pub drive_steering_suppressed: bool, // flag 13
    pub full_physics_bypass: bool, // flag 14
    pub interaction_active: bool, // flag 15
    pub charger_enabled: bool, // flag 16
    pub charger_active: bool, // flag 17
    pub mr_contact: bool, // flag 18
    pub hw_contact: bool, // flag 19
    pub contact_working: bool, // flag 20
    pub contact_rising_edge: bool, // flag 21
    pub landing_motion_trigger: bool, // flag 22
    pub shock_wave_request: bool, // flag 23
    pub free_orientation_latch: bool, // flag 24
    pub collision_motion_hit: bool, // flag 25
    pub strong_lateral_collision: bool, // flag 26
    pub rail_reset_request: bool, // flag 27
    pub obstacle_suppression_latch: bool, // flag 28
    pub press_protected1_c0: bool, // flag 29
    pub automatic_reset_request: bool, // flag 30
    pub visual_scale_restore_pending: bool, // flag 31
    pub speed_slot_reordered_edge: bool, // flag 32
}
