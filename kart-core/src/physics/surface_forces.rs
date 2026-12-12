//! driving/surface-forces.ts: suspension and airborne forces.
use super::num::fr;
use super::state::V3;
use super::Sim;

const WHEEL_OFFSETS: [(f64, f64); 4] = [(1.0, 1.0), (-1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)];

fn dot(l: V3, r: V3) -> f64 { fr(fr(fr(l.x * r.x) + fr(l.y * r.y)) + fr(l.z * r.z)) }
fn cross(l: V3, r: V3) -> V3 { super::vec::cross(l, r) }
fn scale_into(v: V3, k: f64) -> V3 { V3::new(fr(v.x * k), fr(v.y * k), fr(v.z * k)) }
fn add_into(t: V3, v: V3) -> V3 { V3::new(fr(t.x + v.x), fr(t.y + v.y), fr(t.z + v.z)) }

impl Sim<'_> {
    /// applySuspensionForce: four wheel springs, their torques and gravity, on scratch force and torque.
    pub fn apply_suspension_force(&mut self, seconds: f64) {
        let rt = &self.v.runtime;
        let (Some(spring), Some(positive), Some(negative)) = (rt.suspension_spring, rt.suspension_positive_damping, rt.suspension_negative_damping)
            else { panic!("suspension coefficients missing") };
        let (force, torque, up) = (self.v.scratch.force, self.v.scratch.torque, self.v.body.up);
        let mut world_force = V3::new(force.x, fr(-force.z), force.y);
        let mut world_torque = V3::new(torque.x, fr(-torque.z), torque.y);
        let world_up = V3::new(up.x, fr(-up.z), up.y);
        let (mut normal, mut projected, mut offset) = (self.v.scratch.v3, self.v.scratch.v4, self.v.scratch.v5);
        let w = &self.v.wheels;
        for (wheel, &(side, front)) in WHEEL_OFFSETS.iter().enumerate() {
            let mut spring_force = 0.0;
            if w.hit[wheel] {
                let delta = w.compression_delta[wheel];
                let damping = if delta > 0.0 { positive } else { negative };
                spring_force = fr(fr(spring * w.compression[wheel]) + fr(fr(delta / seconds) * damping));
            }
            let mut vertical = 0.0;
            if spring_force > 0.0 {
                let n = w.normals[wheel];
                normal = V3::new(n.x, fr(-n.z), n.y);
                vertical = fr(dot(normal, world_up) * spring_force);
            }
            projected = scale_into(world_up, vertical);
            world_force = add_into(world_force, projected);
            offset = V3::new(fr(self.shape.raw_half_width * side), fr(fr(-self.shape.raw_half_length) * front), 0.0);
            let wheel_force = V3::new(0.0, 0.0, vertical);
            let mut contribution = cross(offset, wheel_force);
            let leverage = fr(0.10000000149011612);
            contribution = V3::new(fr(contribution.x * leverage), fr(contribution.y * leverage), fr(contribution.z * leverage));
            world_torque = add_into(world_torque, contribution);
        }
        let g = self.v.runtime.gravity;
        let wheel_force = V3::new(g.x, fr(-g.z), g.y);
        let contribution = scale_into(wheel_force, fr(self.tuning.mass));
        world_force = add_into(world_force, contribution);
        let s = &mut self.v.scratch;
        s.v0 = world_force; s.v1 = world_torque; s.v2 = world_up;
        s.v3 = normal; s.v4 = projected; s.v5 = offset; s.v6 = wheel_force; s.v7 = contribution;
        s.force = V3::new(world_force.x, world_force.z, fr(-world_force.y));
        s.torque = V3::new(world_torque.x, world_torque.z, fr(-world_torque.y));
    }

    /// applyAirborneForces: gravity and angular damping, with upright recovery when the orientation is free.
    pub fn apply_airborne_forces(&mut self) {
        let mass = fr(self.tuning.mass);
        let (g, divisor) = (self.v.runtime.gravity, self.v.runtime.gravity_divisor);
        let f = &mut self.v.scratch.force;
        f.x = fr(f.x + fr(fr(g.x * mass) / divisor));
        f.y = fr(f.y + fr(fr(g.y * mass) / divisor));
        f.z = fr(f.z + fr(fr(g.z * mass) / divisor));
        let damping = scale_into(self.v.body.angular_velocity, 30.0);
        self.v.scratch.v0 = damping;
        let t = &mut self.v.scratch.torque;
        *t = V3::new(fr(t.x - damping.x), fr(t.y - damping.y), fr(t.z - damping.z));
        let rt = &self.v.runtime;
        if !rt.free_orientation_latch && rt.motion_mode != 4.0 && rt.motion_mode != 6.0 { return; }
        let b = &self.v.body;
        let up_y = fr(b.up.y);
        if up_y < 0.5 {
            let correction = fr(fr(1.0 - up_y) * if b.right.y > 0.0 { 90.0 } else { -90.0 });
            t.z = fr(t.z - correction);
        }
        let forward_y = fr(b.forward.y);
        if forward_y > 0.5 { t.x = fr(t.x + fr(fr(forward_y + 1.0) * 90.0)); }
        else if forward_y < -0.5 { t.x = fr(t.x - fr(fr(1.0 - forward_y) * 90.0)); }
    }
}
