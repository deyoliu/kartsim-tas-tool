//! world/obstacle-lifecycle.ts and the obstacle part of vehicle/normal-race-coordinator.ts (issue #34): every coordinator step
//! updates the animators (kart position after the kart's own update), pairs the kart with the obstacles near it, and commits the
//! surface the kart collides with in the NEXT step. tools/moving-obstacles.mjs's start/stop/render are the `Sim` methods here.
//! The game's `resourceVersion` is p3553 (kart-core only reads that one): every animator is paired on the first registration,
//! and the registration cap of eight applies to the triangles that join the surface, not to the pairing.
use super::moving_obstacles::ObstacleWorld;
use super::num::fr;
use super::state::V3;
use super::Sim;

/// `registerWorldObstaclePair`'s cap on the animators whose triangles join the next surface.
const MAX_REGISTERED: usize = 8;

impl ObstacleWorld {
    /// `registerWorldObstaclePair`: the animators within four radii of the kart, at most eight, in animator order. Nothing before start.
    fn register_pair(&mut self, position: V3) -> Vec<u32> {
        if !self.started { return Vec::new(); }
        self.kart_paired = true;
        self.paired = true;
        let mut pending = Vec::new();
        for (i, animator) in self.animators.iter().enumerate() {
            let radius = fr(animator.radius * 4.0);
            let dx = fr(animator.center.x - position.x);
            let dy = fr(animator.center.y - position.y);
            let dz = fr(animator.center.z - position.z);
            let distance_squared = fr(fr(fr(dx * dx) + fr(dz * dz)) + fr(dy * dy));
            if distance_squared < fr(radius * radius) && pending.len() < MAX_REGISTERED { pending.push(i as u32); }
        }
        pending
    }

    /// `commitWorldObstacleSnapshot`: the registered animators' triangles become the surface (none when they hold no triangle).
    fn commit(&mut self, pending: Vec<u32>) {
        if !self.started { return; }
        let triangles: usize = pending.iter().map(|&i| self.animators[i as usize].triangles.len()).sum();
        self.surface = if triangles > 0 { Some(pending) } else { None };
    }
}

impl Sim<'_> {
    /// `MovingObstacles.start`: re-anchor the scene at `time_ms` and run the obstacles from the next step. No obstacles, no effect.
    pub fn start_obstacles(&mut self, time_ms: f64) {
        if let Some(set) = self.track.obstacles.as_ref() { self.obstacles.start(set, time_ms); }
    }

    /// `MovingObstacles.stop` (a new race: reset stops them before the first coordinator step).
    pub fn stop_obstacles(&mut self) { self.obstacles.stop(); }

    /// `MovingObstacles.render`: pose the scene at `time_ms`, after the coordinator step at `time_ms`.
    pub fn render_obstacles(&mut self, time_ms: f64) {
        if let Some(set) = self.track.obstacles.as_ref() { self.obstacles.render(set, time_ms); }
    }

    /// `updateWorldObstacles` with the kart's position after its update (`GoItemObstacle[]` slot12).
    pub fn update_obstacles(&mut self, time_ms: f64) {
        let Some(set) = self.track.obstacles.as_ref() else { return };
        if !self.obstacles.started { return; }
        let (paired, kart) = (self.obstacles.paired, self.v.body.position);
        self.obstacles.update_animators(set, time_ms, |_| if paired { Some(kart) } else { None });
    }

    /// Pair the kart with the obstacles near it (`GoItemObstacle[]` slot13 for the kart); `commit_obstacle_snapshot` takes its answer.
    pub fn register_obstacle_pair(&mut self) -> Vec<u32> {
        let position = self.v.body.position;
        self.obstacles.register_pair(position)
    }

    /// `commitWorldObstacleSnapshot`, last of the coordinator step.
    pub fn commit_obstacle_snapshot(&mut self, pending: Vec<u32>) { self.obstacles.commit(pending); }
}
