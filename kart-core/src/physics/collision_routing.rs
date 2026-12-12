//! world/collision-routing.ts: which surface answers a ray (issues #34, #36). The road half asks the static surface and the still
//! moving roads (`Track.moving`) and takes the nearer; on equal fractions the moving road wins. An obstacle then wins when it is strictly
//! nearer, or when the road gives nothing. `Track::ray` is the road half alone (and without obstacles), for legality (race-core's `walls`),
//! the AI's rays and the start's ground ray, which the game also asks before the obstacles run; `Track::fraction` is the static surface alone.
use super::state::V3;
use super::track::{QueryScratch, RayHit, Track};
use super::Sim;

/// The road half of queryTrackRay: the fraction that won, whether the moving surface gave it, and the winning triangle.
pub(super) struct Road { pub fraction: f64, moving: bool, at: Option<usize> }

impl Track {
    /// `queryTrackRay` before the obstacles: `staticWins = moving === undefined || staticFraction < movingFraction`.
    pub(super) fn query_road(&self, s: &mut QueryScratch, origin: V3, movement: V3, include_walls: bool) -> Road {
        let (static_fraction, static_at) = self.query_best(s, origin, movement, include_walls);
        let Some(moving) = &self.moving else { return Road { fraction: static_fraction, moving: false, at: static_at } };
        let (moving_fraction, moving_at) = moving.query_best(origin, movement, include_walls);
        if static_fraction < moving_fraction { Road { fraction: static_fraction, moving: false, at: static_at } }
        else { Road { fraction: moving_fraction, moving: true, at: moving_at } }
    }

    /// The hit of a finite `query_road` answer.
    pub(super) fn road_hit(&self, origin: V3, movement: V3, road: &Road) -> RayHit {
        if road.moving {
            self.moving.as_ref().expect("the moving surface answered").build_hit(origin, movement, road.fraction, road.at)
        } else {
            self.static_hit(origin, movement, road.fraction, road.at)
        }
    }
}

impl Sim<'_> {
    /// `world.rayQuery` (queryTrackRay).
    pub fn world_ray(&mut self, origin: V3, movement: V3, include_walls: bool) -> Option<RayHit> {
        let track = self.track;
        let road = track.query_road(&mut self.q, origin, movement, include_walls);
        if self.obstacles.surface.is_none() {
            return if road.fraction == f64::INFINITY { None } else { Some(track.road_hit(origin, movement, &road)) };
        }
        let (obstacle, at) = self.obstacles.query_best(origin, movement, include_walls);
        if road.fraction == f64::INFINITY || obstacle < road.fraction {
            return if obstacle == f64::INFINITY { None } else { Some(self.obstacles.build_hit(origin, movement, obstacle, at)) };
        }
        Some(track.road_hit(origin, movement, &road))
    }
}
