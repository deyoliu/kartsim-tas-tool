//! The vehicle physics, ported from KartSim's client/src/driving (issue #8 P2c). kart-core/tools/physics-coverage.mjs
//! lists the code a race runs; that is what is ported, and a path outside it fails loudly instead of guessing.
//! Each module is one KartSim file of the same name; functions keep KartSim's names in snake case.

pub mod automatic_reset;
pub mod booster_state;
pub mod collision_events;
pub mod collision_routing;
pub mod collision_gauges;
pub mod contact_preparation;
pub mod continuous_motion;
pub mod diff;
pub mod driving_input;
pub mod frame_pipeline;
pub mod frame_update;
pub mod hash;
pub mod initial_state;
pub mod motion_state;
pub mod moving_obstacle;
pub mod moving_obstacles;
pub mod moving_track_surface;
pub mod num;
pub mod obstacle_lifecycle;
pub mod obstacle_surface;
pub mod orientation;
pub mod race;
pub mod rail;
pub mod road_consumers;
pub mod route_state;
pub mod runtime_values;
pub mod slip_alignment;
pub mod special_road;
pub mod state;
pub mod steering_tires;
pub mod surface_forces;
pub mod team_gauge;
pub mod track;
pub mod track_collision;
pub mod track_prs_animation;
pub mod transform_animation;
pub mod tuning;
pub mod vec;
pub mod vehicle_commands;
pub mod visual_scale;
pub mod warp_next;
pub mod wheel_probe;
pub mod wheel_recovery;


use moving_obstacles::ObstacleWorld;
use route_state::RouteState;
use state::Vehicle;
use track::{QueryScratch, Track};
use tuning::{CollisionShape, Tuning};

/// One kart on one track: its state, its constants, and the track it queries.
pub struct Sim<'a> {
    pub v: Vehicle,
    pub tuning: &'a Tuning,
    pub shape: &'a CollisionShape,
    pub track: &'a Track,
    pub q: QueryScratch,
    /// queryObb's result buffer, reused between substeps.
    pub hits: Vec<track::Overlap>,
    /// What the track's moving obstacles change (empty on a track without any), snapshotted and restored with the vehicle.
    pub obstacles: ObstacleWorld,
    /// The kart's route state while it updates (world.routeStates is keyed by vehicle and the vehicle reads and moves it: rail frames, rail capture,
    /// leaving a rail). `Race` owns it between frames (`RaceState::route`) and lends it for `advance_vehicle_frame`; empty on a Sim without a race.
    pub route: RouteState,
}

impl<'a> Sim<'a> {
    /// A new kart on `track`; its obstacles are stopped until a race starts them.
    pub fn new(v: Vehicle, tuning: &'a Tuning, shape: &'a CollisionShape, track: &'a Track) -> Sim<'a> {
        let obstacles = track.obstacles.as_ref().map_or_else(ObstacleWorld::default, ObstacleWorld::new);
        Sim { v, tuning, shape, track, q: track.scratch(), hits: Vec::new(), obstacles, route: RouteState::default() }
    }
}

impl Sim<'_> {
    /// The value of the "surface" attribute of a road descriptor.
    pub fn surface_of(&self, descriptor: Option<state::DescriptorRef>) -> Option<&str> {
        descriptor.and_then(|d| self.track.descriptors[d.descriptor].road.attribute("surface"))
    }
    /// The road surface under the wheels (wheels.roadDescriptor's "surface").
    pub fn surface(&self) -> Option<&str> { self.surface_of(self.v.wheels.road_descriptor) }
}

/// A path KartSim takes that the four supported tracks never reach, so it is not ported.
#[track_caller]
pub fn unported(what: &str) -> ! { panic!("KartSim path not ported (issue #8 P2c): {what}") }
