//! The vehicle's mutable state, shaped like KartSim's AL instance (driving/initial-state.ts and generated/driving.js)
//! so kart-core/tools/physics-dump.mjs dumps load into it and its JSON compares field by field with KartSim's.
//! Numbers stay f64 as in JS; the physics rounds to f32 exactly where KartSim calls Math.fround.
use super::runtime_values::RuntimeValues;
use crate::resources::rail::RailConfig;
use serde::{Deserialize, Serialize};
use std::ops::{Deref, DerefMut};

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct V3 { pub x: f64, pub y: f64, pub z: f64 }

impl V3 {
    pub const ZERO: V3 = V3 { x: 0.0, y: 0.0, z: 0.0 };
    pub const fn new(x: f64, y: f64, z: f64) -> V3 { V3 { x, y, z } }
}

/// A reference to a road descriptor of the track: its index in first-use order over the collision triangles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DescriptorRef { pub descriptor: usize }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VehicleState {
    pub x: f64, pub y: f64, pub z: f64,
    pub vx: f64, pub vy: f64, pub vz: f64,
    pub heading: f64, pub yaw_rate: f64,
    pub right: V3, pub forward: V3, pub up: V3,
    pub visual_scale: V3,
    pub motorcycle_presentation: f64,
    pub wheel_compression: [f64; 4],
    pub steering: f64,
    pub drifting: bool,
    pub drift_direction: f64,
    pub drift_time: f64,
    pub drift_energy: f64,
    pub boost_gauge: f64,
    pub nitro: f64,
    pub boost_time: f64,
    pub track_progress: f64,
    pub slip_angle: f64,
    pub forward_speed: f64,
    pub lateral_speed: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Body { pub position: V3, pub linear_velocity: V3, pub angular_velocity: V3, pub right: V3, pub forward: V3, pub up: V3 }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Wheels {
    pub hit: [bool; 4],
    pub normals: [V3; 4],
    pub compression: [f64; 4],
    pub compression_delta: [f64; 4],
    pub average_normal: V3,
    pub surface_velocity: V3,
    pub road_descriptor: Option<DescriptorRef>,
    /// Created by the first wheel probe; a rail road's descriptor.
    #[serde(default)]
    pub rail_contact_descriptor: Option<DescriptorRef>,
    pub auxiliary_direction: V3,
    pub grounded: bool,
    pub obstacle_ray_hit: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameClock {
    pub last_ms: f64,
    pub rhythm_accumulator: f64,
    pub rhythm_enabled: bool,
    pub rhythm_tick: bool,
    pub pending_rhythm_previous_ms: Option<f64>,
    pub slices_buffer: Vec<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationInput { pub physics_state: f64, pub display_speed_kmh: f64, pub dual_mode: f64, pub dual_booster_state: f64, pub dual_ready_remaining_ms: f64 }

/// The runtime: 90 numbers and 34 flags by name, then its other storage (driving/initial-state.ts RuntimeStorage).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Runtime {
    #[serde(flatten)]
    pub v: RuntimeValues,
    pub team_gauge_queue: Vec<f64>,
    pub tachometer_normal_booster_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspension_spring: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspension_positive_damping: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspension_negative_damping: Option<f64>,
    pub animation_input: Option<AnimationInput>,
    pub speed_slots: Vec<f64>,
    pub speed_slot_disabled: Vec<bool>,
    pub rail_config: Option<RailConfig>,
    pub gravity: V3,
    pub special_normal: V3,
    pub rail_point: V3,
    pub rail_frame: Option<[V3; 3]>,
    pub rail_relative_orientation: [V3; 3],
    /// Set while a captured rail awaits the end of a road drift that earns its boost (rail-capture.ts railDriftBoostPending); absent from the dump when unset.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rail_drift_boost_pending: bool,
    pub staged_external_force: V3,
    pub staged_external_torque: V3,
    pub integration_extra_force: V3,
    #[serde(rename = "visualScaleA")]
    pub visual_scale_a: V3,
    pub visual_scale_transition_anchor_ms: Option<f64>,
    pub event_scale_primary: V3,
    pub event_scale_secondary: V3,
    pub event_scale_target: V3,
    pub event_scale_start: V3,
    pub automatic_reset_interaction_active: bool,
}

impl Deref for Runtime { type Target = RuntimeValues; fn deref(&self) -> &RuntimeValues { &self.v } }
impl DerefMut for Runtime { fn deref_mut(&mut self) -> &mut RuntimeValues { &mut self.v } }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Obb { pub center: V3, pub axes: [V3; 3], pub half_extents: [f64; 3] }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryResult { pub response_hit: bool, pub low_hit: bool }

/// Scratch vectors (collision-geometry.ts createVehicleCollisionScratch); compared too, in case one carries over.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scratch {
    pub force: V3, pub torque: V3,
    pub v0: V3, pub v1: V3, pub v2: V3, pub v3: V3, pub v4: V3, pub v5: V3,
    pub v6: V3, pub v7: V3, pub v8: V3, pub v9: V3, pub v10: V3, pub v11: V3,
    pub old_compression: [f64; 4],
    pub zero_normals: [V3; 4],
    pub obb: Obb,
    pub primary_result: PrimaryResult,
}

/// Everything of the vehicle that a physics step reads and writes, except its constants (Tuning, collision shape).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vehicle {
    pub external_team_gauge: bool,
    pub speed_race_mode: Option<serde_json::Value>,
    pub lte_motion: Option<serde_json::Value>,
    pub giant: Option<serde_json::Value>,
    pub check_client_framerate: bool,
    pub state: VehicleState,
    pub body: Body,
    pub team_booster: bool,
    pub team_booster_direct: bool,
    pub wheels: Wheels,
    pub clock: FrameClock,
    pub track_event_effect_requests: Vec<serde_json::Value>,
    pub dual_boost_auto: bool,
    pub dual_boost_auto_arm: bool,
    pub nitro_seamless_request: bool,
    pub runtime: Runtime,
    pub scratch: Scratch,
    pub giant_obstacle_low_hit: bool,
    pub item_mode: bool,
    pub item_effects: Option<serde_json::Value>,
}

/// The driving input a physics frame reads (input/driving-input.ts DrivingInputAccumulator.snapshot).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub forward: f64,
    pub reverse: f64,
    pub steer: f64,
    pub raw_steer: f64,
    pub steering_inverted: bool,
    pub raw_drift_held: bool,
    pub derived_drift_held: bool,
    pub action_marker_word: f64,
}
