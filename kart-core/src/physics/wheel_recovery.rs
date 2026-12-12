//! driving/wheel-recovery.ts: reprobe missing wheel corners and lift the kart when all four find road.
use super::num::fr;
use super::state::V3;
use super::Sim;

const WHEEL_CORNERS: [(f64, f64); 4] = [(1.0, 1.0), (-1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)];

fn scaled(v: V3, k: f64) -> V3 { V3::new(fr(v.x * k), fr(v.y * k), fr(v.z * k)) }
fn add(a: V3, b: V3) -> V3 { V3::new(fr(a.x + b.x), fr(a.y + b.y), fr(a.z + b.z)) }

impl Sim<'_> {
    /// recoverUnconfirmedWheelContacts.
    pub fn recover_unconfirmed_wheel_contacts(&mut self) {
        if !self.v.wheels.grounded { return; }
        let mut contacts = self.v.wheels.hit.iter().filter(|&&h| h).count();
        if contacts == 0 || contacts == 4 { return; }
        let inset = fr(0.800000011920929);
        let direction = V3::new(0.0, -2.0, -0.0);
        self.v.scratch.v2 = direction;
        for wheel in 0..4 {
            if self.v.wheels.hit[wheel] { continue; }
            let (width_sign, length_sign) = WHEEL_CORNERS[wheel];
            let b = &self.v.body;
            let mut origin = b.position;
            let mut offset = scaled(scaled(scaled(b.right, self.shape.raw_half_width), width_sign), inset);
            origin = add(origin, offset);
            offset = scaled(scaled(scaled(b.forward, self.shape.raw_half_length), length_sign), inset);
            origin = add(origin, offset);
            offset = scaled(b.up, 0.5);
            origin = add(origin, offset);
            origin.y = fr(origin.y + 1.0);
            self.v.scratch.v0 = origin;
            self.v.scratch.v1 = offset;
            if self.world_ray(origin, direction, false).is_some() { contacts += 1; }
        }
        if contacts == 4 {
            let lv = &mut self.v.body.linear_velocity;
            lv.y = fr(lv.y + fr(0.18000000715255737));
        }
    }
}
