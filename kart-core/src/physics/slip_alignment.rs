//! driving/slip-alignment.ts: a one-shot forward correction along a slip surface.
use super::num::fr;
use super::vec::road_length;
use super::Sim;

impl Sim<'_> {
    /// applySlipSurfaceAlignment.
    pub fn apply_slip_surface_alignment(&mut self) {
        let slip = self.surface() == Some("slip");
        let v = &mut self.v;
        if v.runtime.forward_one_shot && slip && v.runtime.drift_lifecycle_b44 > 0.0 {
            let (r, n) = (v.body.right, v.wheels.average_normal);
            let (rx, ry, rz) = (r.x, fr(-r.z), r.y);
            let (nx, ny, nz) = (n.x, fr(-n.z), n.y);
            let mut t = super::state::V3::new(
                fr(fr(ry * nz) - fr(rz * ny)),
                fr(fr(rx * ny) - fr(ry * nx)),
                fr(-fr(fr(rz * nx) - fr(rx * nz))),
            );
            let magnitude = road_length(v.body.linear_velocity);
            let lv = &mut v.body.linear_velocity;
            for (ta, la) in [(&mut t.x, &mut lv.x), (&mut t.y, &mut lv.y), (&mut t.z, &mut lv.z)] {
                *ta = fr(*ta * magnitude);
                *ta = fr(*ta * 0.5);
                *la = fr(*la * 0.5);
                *la = fr(*la + *ta);
            }
            v.scratch.v0 = t;
        }
        v.runtime.forward_one_shot = false;
    }
}
