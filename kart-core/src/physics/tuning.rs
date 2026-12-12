//! The vehicle constants KartSim computes in driving/physics-parameters.ts vehiclePhysicsParameters (with the game's
//! own visual settings, tools/kart-visual.mjs), loaded from the first line of a physics dump for now.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tuning {
    pub draft_mul_accel_factor: f64,
    pub draft_tick: f64,
    pub charger_enabled: bool,
    pub charger_system_booster_use_count: f64,
    pub charger_system_use_time: f64,
    pub dual_booster_enabled: bool,
    pub dual_booster_tick_min: f64,
    pub dual_booster_tick_max: f64,
    pub dual_mul_accel_factor: f64,
    pub dual_trans_low_speed: f64,
    pub mass: f64,
    pub suspension_spring: f64,
    pub suspension_positive_damping: f64,
    pub suspension_negative_damping: f64,
    pub air_friction: f64,
    pub drag_factor: f64,
    pub forward_accel: f64,
    pub backward_accel: f64,
    pub grip_brake: f64,
    pub slip_brake: f64,
    pub max_steer_deg: f64,
    pub steer_constraint: f64,
    pub front_grip_factor: f64,
    pub rear_grip_factor: f64,
    pub drift_trig_factor: f64,
    pub drift_trig_time: f64,
    pub drift_slip_factor: f64,
    pub drift_escape_force: f64,
    pub corner_draw_factor: f64,
    pub drift_lean_factor: f64,
    pub steer_lean_factor: f64,
    pub drift_max_gauge: f64,
    pub drift_gague_preserve_percent: f64,
    pub wall_coll_gauge_cooldown_time: f64,
    pub wall_coll_gauge_max_vel_loss: f64,
    pub charge_inst_accel_gauge_by_boost: f64,
    pub charge_inst_accel_gauge_by_grip: f64,
    pub charge_inst_accel_gauge_by_wall: f64,
    pub charge_inst_accel_gauge_by_boost_added: f64,
    pub charge_inst_accel_gauge_by_wall_added: f64,
    pub inst_accel_factor: f64,
    pub inst_accel_gauge_cooldown_time: f64,
    pub inst_accel_gauge_length: f64,
    pub inst_accel_gauge_min_usable: f64,
    pub inst_accel_gauge_min_vel_bound: f64,
    pub inst_accel_gauge_min_vel_loss: f64,
    pub wall_coll_gauge_min_vel_bound: f64,
    pub wall_coll_gauge_min_vel_loss: f64,
    pub normal_booster_time: f64,
    pub team_booster_time: f64,
    pub start_booster_time_speed: f64,
    pub start_forward_accel_speed: f64,
    pub trans_accel_factor: f64,
    pub boost_accel_factor: f64,
    pub drift_boost_mul_accel_factor: f64,
    pub drift_boost_tick: f64,
    pub use_transform_booster: bool,
    pub charge_boost_by_speed: f64,
    pub charge_boost_by_speed_added: f64,
    pub drift_gauge_factor: f64,
    pub motorcycle_type: bool,
    pub speed_slot_capacity: f64,
    pub auto_charge_low_speed: f64,
    pub drift_gauge_reset: bool,
    pub wheel_position: f64,
    pub item_slot_capacity: f64,
    pub item_booster_time: f64,
    pub start_booster_time_item: f64,
    pub start_forward_accel_item: f64,
    pub boost_accel_factor_only_item: f64,
    pub use_extended_after_booster: bool,
    pub use_extended_after_booster_more: bool,
    pub animal_booster_time: f64,
    pub super_booster_time: f64,
}

/// construct-vehicle.ts: the collision box before visual scaling.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollisionShape { pub raw_half_width: f64, pub raw_half_length: f64, pub scale_x: f64, pub scale_y: f64, pub raw_height: f64 }

/// One kart's constants from kart-core/data/vehicles.json (kart-core/tools/vehicle-table.mjs).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VehicleConstants {
    pub name: String,
    pub tuning: Tuning,
    pub collision_shape: CollisionShape,
    pub visual: super::transform_animation::TransformVisual,
}

impl VehicleConstants {
    /// Kart `id` from the vehicle table at `file`.
    pub fn load(file: &std::path::Path, id: u32) -> Result<VehicleConstants, Box<dyn std::error::Error>> {
        #[derive(Deserialize)]
        struct Table { vehicles: std::collections::HashMap<String, VehicleConstants> }
        let mut table: Table = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(file)
            .map_err(|e| format!("{}: {e} (built by kart-core/tools/vehicle-table.mjs)", file.display()))?))?;
        table.vehicles.remove(&id.to_string()).ok_or_else(|| format!("kart {id} is not in {} (extract it with tools/kart-visual.mjs, then rebuild the table)", file.display()).into())
    }
}
