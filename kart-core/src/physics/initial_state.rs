//! driving/initial-state.ts, construct-vehicle.ts and reset-runtime.ts: a fresh vehicle, and its reset onto a route frame.
use super::num::fr;
use super::runtime_values::RuntimeValues;
use super::state::*;
use super::tuning::{CollisionShape, Tuning};
use super::Sim;
use crate::math::{cos, sin};

const Z: V3 = V3::ZERO;
const ONE: V3 = V3::new(1.0, 1.0, 1.0);

fn body() -> Body {
    Body { position: Z, linear_velocity: Z, angular_velocity: Z, right: V3::new(1.0, 0.0, 0.0), forward: V3::new(0.0, 0.0, 1.0), up: V3::new(0.0, 1.0, 0.0) }
}

fn wheels() -> Wheels {
    Wheels {
        hit: [false; 4], normals: [Z; 4], compression: [0.5; 4], compression_delta: [0.0; 4],
        average_normal: Z, surface_velocity: Z, road_descriptor: None, rail_contact_descriptor: None,
        auxiliary_direction: V3::new(0.0, 1.0, 0.0), grounded: false, obstacle_ray_hit: false,
    }
}

fn state() -> VehicleState {
    VehicleState {
        x: 0.0, y: 0.0, z: 0.0, vx: 0.0, vy: 0.0, vz: 0.0, heading: 0.0, yaw_rate: 0.0,
        right: V3::new(1.0, 0.0, 0.0), forward: V3::new(0.0, 0.0, 1.0), up: V3::new(0.0, 1.0, 0.0),
        visual_scale: ONE, motorcycle_presentation: 0.0, wheel_compression: [0.5; 4], steering: 0.0,
        drifting: false, drift_direction: 0.0, drift_time: 0.0, drift_energy: 0.0, boost_gauge: 0.0, nitro: 0.0,
        boost_time: 0.0, track_progress: 0.0, slip_angle: 0.0, forward_speed: 0.0, lateral_speed: 0.0,
    }
}

/// createVehicleRuntime.
fn runtime(t: &Tuning) -> Runtime {
    let mut v = RuntimeValues {
        team_gauge_tick_ms: -1.0, speed_slot_reordered_at_ms: -1.0, result_crash_anchor_ms: 4294967295.0,
        interaction_active: true, drive_scale: 1.0, live_forward_accel: t.forward_accel, live_drag_factor: t.drag_factor,
        steering_exponential_scale: 1.0, drag_scale: 1.0, catchup_drag_scale: 1.0, catchup_steering_scale: 1.0,
        draft_acceleration_scale: 1.0, charger_duration_scale: 1.0, gravity_divisor: 1.0, charger_enabled: t.charger_enabled,
        mass_gravity_force: fr(fr(t.mass) * fr(9.8)), contact_working: true,
        ..Default::default()
    };
    v.automatic_reset_high_collision_time = 0.0;
    let slots = t.speed_slot_capacity as usize;
    Runtime {
        v,
        team_gauge_queue: Vec::new(),
        tachometer_normal_booster_duration: None,
        suspension_spring: Some(fr(t.suspension_spring)),
        suspension_positive_damping: Some(fr(t.suspension_positive_damping)),
        suspension_negative_damping: Some(fr(t.suspension_negative_damping)),
        animation_input: None,
        speed_slots: vec![-1.0; slots],
        speed_slot_disabled: vec![false; slots],
        rail_config: None,
        gravity: V3::new(0.0, fr(-58.80000305175781), 0.0),
        special_normal: V3::new(0.0, 0.0, -0.0),
        rail_point: Z,
        rail_frame: None,
        rail_relative_orientation: [V3::new(1.0, 0.0, 0.0), V3::new(0.0, 1.0, 0.0), V3::new(0.0, 0.0, 1.0)],
        rail_drift_boost_pending: false,
        staged_external_force: Z,
        staged_external_torque: Z,
        integration_extra_force: Z,
        visual_scale_a: ONE,
        visual_scale_transition_anchor_ms: None,
        event_scale_primary: ONE,
        event_scale_secondary: ONE,
        event_scale_target: ONE,
        event_scale_start: ONE,
        automatic_reset_interaction_active: true,
    }
}

impl Vehicle {
    /// new AL(tuning, dimensions): a solo speed-race kart (no team booster, race mode, LTE or giant).
    pub fn new(t: &Tuning, shape: &CollisionShape) -> Vehicle {
        let mut runtime = runtime(t);
        runtime.event_scale_primary = V3::new(fr(shape.scale_x), fr(shape.scale_y), fr(shape.raw_height));
        Vehicle {
            external_team_gauge: false, speed_race_mode: None, lte_motion: None, giant: None, check_client_framerate: false,
            state: state(), body: body(), team_booster: false, team_booster_direct: false, wheels: wheels(),
            clock: FrameClock { last_ms: 0.0, rhythm_accumulator: 0.0, rhythm_enabled: false, rhythm_tick: true, pending_rhythm_previous_ms: None, slices_buffer: Vec::new() },
            track_event_effect_requests: Vec::new(), dual_boost_auto: true, dual_boost_auto_arm: true, nitro_seamless_request: false,
            runtime,
            scratch: Scratch {
                force: Z, torque: Z, v0: Z, v1: Z, v2: Z, v3: Z, v4: Z, v5: Z, v6: Z, v7: Z, v8: Z, v9: Z, v10: Z, v11: Z,
                old_compression: [0.0; 4], zero_normals: [Z; 4],
                obb: Obb { center: Z, axes: [Z; 3], half_extents: [0.0; 3] },
                primary_result: PrimaryResult { response_hit: false, low_hit: false },
            },
            giant_obstacle_low_hit: false, item_mode: false, item_effects: None,
        }
    }
}

fn cross(l: V3, r: V3) -> V3 {
    V3::new(fr(fr(l.y * r.z) - fr(l.z * r.y)), fr(fr(l.z * r.x) - fr(l.x * r.z)), fr(fr(l.x * r.y) - fr(l.y * r.x)))
}

fn normalize(v: V3) -> V3 {
    let length = fr(fr(fr(fr(v.x * v.x) + fr(v.y * v.y)) + fr(v.z * v.z)).sqrt());
    if length == 0.0 { ONE } else { V3::new(fr(v.x / length), fr(v.y / length), fr(v.z / length)) }
}

impl Sim<'_> {
    /// resetVehicle: everything but the scratch vectors starts over.
    pub fn reset_vehicle(&mut self, x: f64, y: f64, z: f64, heading: f64) {
        let v = &mut self.v;
        v.body = body();
        v.body.position = V3::new(x, y, z);
        v.body.right = V3::new(cos(heading), 0.0, -sin(heading));
        v.body.forward = V3::new(sin(heading), 0.0, cos(heading));
        v.body.up = V3::new(0.0, 1.0, 0.0);
        v.state = state();
        v.wheels = wheels();
        v.runtime = runtime(self.tuning);
        v.scratch.force = Z;
        v.scratch.torque = Z;
        v.track_event_effect_requests.clear();
        v.nitro_seamless_request = false;
        let c = &mut v.clock;
        c.last_ms = 0.0;
        c.pending_rhythm_previous_ms = None;
        if !v.check_client_framerate {
            c.rhythm_accumulator = 0.0;
            c.rhythm_enabled = false;
            c.rhythm_tick = true;
        }
        self.sync_vehicle_presentation();
    }

    /// resetVehicleFromRoute: a fresh vehicle aligned to a route frame.
    pub fn reset_vehicle_from_route(&mut self, position: V3, forward: V3) {
        self.reset_vehicle(position.x, position.y, position.z, 0.0);
        let f = V3::new(forward.x, fr(-forward.z), forward.y);
        let reverse = V3::new(fr(-f.x), fr(-f.y), fr(-f.z));
        let right = normalize(cross(reverse, V3::new(0.0, 0.0, 1.0)));
        let up = normalize(cross(right, reverse));
        // setBodyBasis with rows (right.x, reverse.x, up.x), (right.y, reverse.y, up.y), (right.z, reverse.z, up.z).
        let b = &mut self.v.body;
        b.right = V3::new(right.x, right.z, fr(-right.y));
        b.forward = V3::new(fr(-reverse.x), fr(-reverse.z), reverse.y);
        b.up = V3::new(up.x, up.z, fr(-up.y));
        self.sync_vehicle_presentation();
    }
}
