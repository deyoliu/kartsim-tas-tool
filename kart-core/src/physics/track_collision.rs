//! driving/track-collision.ts: the primary OBB contact response, the moving obstacles' recoil and presses, and the angular responses.
use super::num::{fr, max, min};
use super::moving_obstacle::Press;
use super::state::{Input, Obb, V3};
use super::vec::{road_dot as dot, road_length as length};
use super::Sim;

fn scale(v: V3, k: f64) -> V3 { V3::new(fr(v.x * k), fr(v.y * k), fr(v.z * k)) }
fn subtract(a: V3, b: V3) -> V3 { V3::new(fr(a.x - b.x), fr(a.y - b.y), fr(a.z - b.z)) }
fn add(a: V3, b: V3) -> V3 { V3::new(fr(a.x + b.x), fr(a.y + b.y), fr(a.z + b.z)) }
fn divided(v: V3, k: f64) -> V3 { V3::new(fr(v.x / k), fr(v.y / k), fr(v.z / k)) }

impl Sim<'_> {
    /// The collision shape's scaleX, scaleY and rawHeight: getters over runtime.eventScalePrimary (construct-vehicle.ts).
    pub fn shape_scale(&self) -> V3 { self.v.runtime.event_scale_primary }

    /// Writes scratch.v0 and scratch.obb as the box around the body, its center `height` above the position.
    pub(super) fn place_collision_box(&mut self, height: f64, depth: f64) {
        let s = self.shape_scale();
        let (w, l) = (self.shape.raw_half_width, self.shape.raw_half_length);
        let b = &self.v.body;
        let lift = V3::new(fr(b.up.x * height), fr(b.up.y * height), fr(b.up.z * height));
        let obb = Obb {
            center: V3::new(fr(b.position.x + lift.x), fr(b.position.y + lift.y), fr(b.position.z + lift.z)),
            axes: [b.right, b.forward, b.up],
            half_extents: [fr(w * s.x), fr(l * s.y), fr(fr(0.699999988079071) * depth)],
        };
        self.v.scratch.v0 = lift;
        self.v.scratch.obb = obb;
    }

    /// resolveVehicleTrackCollision: every primary track OBB contact; returns (responseHit, lowHit).
    pub fn resolve_vehicle_track_collision(&mut self, input: &Input) -> (bool, bool) {
        let (mut response_hit, mut low_hit) = (false, false);
        let raw_height = self.shape_scale().z;
        let vertical_offset = if raw_height > 1.0 { fr(fr(0.4) * raw_height) } else { raw_height };
        self.place_collision_box(vertical_offset, vertical_offset);
        let mut hits = std::mem::take(&mut self.hits);
        self.track.query_obb(&mut self.q, &self.v.scratch.obb, &mut hits);
        for hit in &hits {
            let normal = scale(hit.normal, 1.0);
            let incident = dot(normal, self.v.body.linear_velocity);
            if incident >= 0.0 { continue; }
            let incoming = scale(normal, incident);
            let lateral = subtract(self.v.body.linear_velocity, incoming);
            response_hit = true;
            self.v.runtime.steering_envelope = 0.0;
            if normal.y > fr(0.65) || self.v.runtime.mr_contact || self.v.runtime.hw_contact {
                let rebound = fr(fr(0.699999988079071) * dot(self.v.body.forward, normal).abs());
                self.v.body.linear_velocity = subtract(lateral, scale(incoming, rebound));
                self.v.runtime.collision_response_magnitude_b6_c = length(incoming);
                self.apply_high_contact_angular_response(normal);
                self.capture_vehicle_rail(0.0);
                continue;
            }
            low_hit = true;
            self.count_vehicle_result_crash();
            self.preserve_drift_charge_after_collision(true);
            let impact = length(incoming);
            let rt = &mut self.v.runtime;
            if impact > 10.0 { rt.strong_lateral_collision = true; }
            rt.collision_motion_hit = true;
            rt.collision_motion_strength = max(rt.collision_motion_strength, impact);
            rt.collision_audio_strength = max(rt.collision_audio_strength, impact);
            let active_drift = rt.active_drift;
            let slide_speed = length(lateral);
            let lateral_recoil = min(fr(1.5 * impact), fr(fr(0.6000000238418579) * slide_speed));
            let slide_direction = if slide_speed > 0.0 { divided(lateral, slide_speed) } else { V3::ZERO };
            let mut recoil = subtract(scale(incoming, -1.5), scale(slide_direction, lateral_recoil));
            recoil.y = 0.0;
            let body = &mut self.v.body;
            if dot(body.linear_velocity, body.linear_velocity) < 100.0 && !active_drift && self.v.wheels.grounded
                && input.forward == 1.0 && (input.raw_steer == 1.0 || input.raw_steer == -1.0) {
                let backward = scale(body.forward, -1.0);
                let backward_direction = divided(backward, length(backward));
                let mut alignment = dot(normal, backward_direction);
                let turn_amplifier = if dot(normal, scale(body.right, input.raw_steer)) >= 0.0 {
                    fr(fr(alignment * alignment) * alignment)
                } else {
                    alignment = fr(2.0 - alignment);
                    max(alignment, 1.5)
                };
                let steering_scale = fr(fr(3.0 * alignment) + 1.0);
                recoil = subtract(recoil, scale(divided(incoming, impact), steering_scale));
                let steer = input.raw_steer * if input.steering_inverted { -1.0 } else { 1.0 };
                recoil = add(recoil, scale(scale(body.right, steering_scale), steer));
                body.angular_velocity.y = fr(body.angular_velocity.y + fr(fr(fr(6.0 * turn_amplifier) + 2.0) * steer));
                self.v.runtime.steering_collision_audio_gain = fr(fr(max(alignment, 1.0) * fr(0.30000001192092896)) + fr(0.10000000149011612));
            }
            let body = &mut self.v.body;
            body.linear_velocity = add(body.linear_velocity, recoil);
            self.apply_wall_contact_angular_response(normal);
        }
        self.hits = hits;
        self.v.scratch.primary_result.response_hit = response_hit;
        self.v.scratch.primary_result.low_hit = low_hit;
        (response_hit, low_hit)
    }

    /// resolveVehicleObstacleCollisions: the recoil of every moving-obstacle triangle the kart's box overlaps, hard stops and opposing directional presses.
    pub fn resolve_vehicle_obstacle_collisions(&mut self) -> bool {
        self.v.giant_obstacle_low_hit = false;
        if self.v.runtime.obstacle_suppression_latch { return false; }
        self.make_secondary_collision_box();
        let track = self.track;
        let Some(set) = track.obstacles.as_ref() else { return false };
        let overlaps = self.obstacles.query_obb(set, &self.v.scratch.obb);
        if overlaps.is_empty() { return false; }
        self.obstacles.touching = true; // MovingObstacles.queryObstacleObb
        let (mut response_hit, mut positive_direction, mut negative_direction) = (false, false, false);
        for obstacle in overlaps {
            let normal = scale(obstacle.normal, 1.0);
            let motion = scale(obstacle.motion, fr(obstacle.vel_factor));
            let driven_into_surface = fr(fr(motion.x * normal.x) + fr(motion.z * normal.z)) < -0.7;
            let velocity = self.v.body.linear_velocity;
            let mut contact: Option<(V3, V3)> = None; // (incoming, lateral velocity)
            if driven_into_surface {
                if dot(normal, velocity) < 0.0 {
                    let half_velocity = scale(velocity, 0.5);
                    let incoming = scale(normal, dot(normal, half_velocity));
                    contact = Some((incoming, subtract(half_velocity, incoming)));
                }
            } else {
                let relative_velocity = subtract(velocity, scale(motion, 1.6180000305175781));
                if dot(normal, relative_velocity) < 0.0 {
                    let incoming = scale(normal, dot(normal, relative_velocity));
                    contact = Some((incoming, subtract(velocity, incoming)));
                }
            }
            if let Some((incoming, lateral)) = contact {
                response_hit = true;
                if normal.y > 0.6499999761581421 {
                    let rebound = fr(fr(0.699999988079071) * dot(normal, self.v.body.forward).abs());
                    self.v.body.linear_velocity = subtract(lateral, scale(incoming, rebound));
                    self.v.runtime.collision_response_magnitude_b6_c = length(incoming);
                    self.apply_high_contact_angular_response(normal);
                    self.capture_vehicle_rail(0.0);
                } else {
                    self.v.giant_obstacle_low_hit = true;
                    self.preserve_drift_charge_after_collision(false);
                    let impact = length(incoming);
                    let rt = &mut self.v.runtime;
                    if impact > fr(10.0) { rt.strong_lateral_collision = true; }
                    rt.collision_motion_hit = true;
                    rt.collision_motion_strength = max(rt.collision_motion_strength, impact);
                    rt.collision_audio_strength = max(rt.collision_audio_strength, impact);
                    let slide_speed = length(lateral);
                    let lateral_recoil = min(fr(fr(1.5) * impact), fr(fr(0.6000000238418579) * slide_speed));
                    let slide_direction = if slide_speed > 0.0 { divided(lateral, slide_speed) } else { V3::ZERO };
                    let mut recoil = subtract(scale(incoming, fr(-1.5)), scale(slide_direction, lateral_recoil));
                    recoil.y = 0.0;
                    let body = &mut self.v.body;
                    body.linear_velocity = add(body.linear_velocity, recoil);
                    self.apply_wall_contact_angular_response(normal);
                }
                self.v.runtime.steering_envelope = 0.0;
            }
            match obstacle.press {
                Some(Press::HardStop) => { self.activate_hard_collision_press(); continue; }
                Some(Press::Directional) => {
                    if (motion.z > 0.0 && motion.x == 0.0 && motion.y == 0.0) || (motion.x < 0.0 && motion.z == 0.0 && motion.y == 0.0) { positive_direction = true; }
                    if (motion.z < 0.0 && motion.x == 0.0 && motion.y == 0.0) || (motion.x > 0.0 && motion.z == 0.0 && motion.y == 0.0) { negative_direction = true; }
                    if motion.y < -50.0 && motion.x < fr(0.01) && motion.z == 0.0 {
                        if self.vehicle_visual_scale_mode() == 0.0 { self.activate_directional_collision_press(1.0); }
                    } else if (motion.x.abs() > 0.0 || motion.z.abs() > 0.0) && positive_direction && negative_direction && self.vehicle_visual_scale_mode() == 0.0 {
                        self.activate_directional_collision_press(2.0);
                    }
                }
                None => {}
            }
        }
        response_hit
    }

    /// applyHighContactAngularResponse: tilt for steep or upper-body contacts.
    pub fn apply_high_contact_angular_response(&mut self, normal: V3) {
        let b = &mut self.v.body;
        let up = b.up;
        let axis = V3::new(
            fr(fr(normal.y * up.z) - fr(normal.z * up.y)),
            fr(fr(normal.z * up.x) - fr(normal.x * up.z)),
            fr(fr(normal.x * up.y) - fr(normal.y * up.x)),
        );
        b.angular_velocity.x = fr(b.angular_velocity.x - fr(dot(axis, b.right) * fr(0.1)));
        b.angular_velocity.z = fr(b.angular_velocity.z - fr(dot(axis, b.forward) * fr(0.1)));
    }

    /// applyWallContactAngularResponse: a yaw impulse for lateral wall hits, capped by the current angular velocity.
    pub fn apply_wall_contact_angular_response(&mut self, normal: V3) {
        let b = &mut self.v.body;
        let forward_contact = dot(normal, b.forward);
        let right_contact = dot(normal, b.right);
        let half_impact = fr(dot(normal, b.linear_velocity) * 0.5).abs();
        let impulse_scale = min(50.0, max(1.0, half_impact));
        let yaw = if fr(forward_contact * fr(0.8)).abs() <= right_contact.abs() {
            fr(fr(forward_contact * if right_contact <= 0.0 { 1.0 } else { -1.0 }) * impulse_scale)
        } else {
            fr(fr(right_contact * if forward_contact <= 0.0 { -1.0 } else { 1.0 }) * impulse_scale)
        };
        let impulse = V3::new(0.0, yaw, 0.0);
        if dot(impulse, b.angular_velocity) <= 1.0 { b.angular_velocity = add(b.angular_velocity, impulse); }
    }
}
