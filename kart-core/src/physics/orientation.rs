//! driving/orientation-integration.ts and orientation-math.ts: position and road orientation integration.
//! Matrices are three row vectors in route coordinates, as in the original.
use super::num::fr;
use super::state::V3;
use super::Sim;

pub(super) type M = [V3; 3];
#[derive(Clone, Copy)]
struct Q { w: f64, x: f64, y: f64, z: f64 }

fn body_basis_matrix(right: V3, forward: V3, up: V3) -> M {
    [
        V3::new(right.x, fr(-forward.x), up.x),
        V3::new(fr(-right.z), forward.z, fr(-up.z)),
        V3::new(right.y, fr(-forward.y), up.y),
    ]
}

fn quaternion_from_matrix(m: &M) -> Q {
    let [first, second, third] = *m;
    let diagonal = [first.x, second.y, third.z];
    let trace = fr(fr(first.x + second.y) + third.z);
    if trace > 0.0 {
        let root = fr(fr(trace + 1.0).sqrt());
        let reciprocal = fr(0.5 / root);
        return Q { w: fr(root * 0.5), x: fr(fr(third.y - second.z) * reciprocal), y: fr(fr(first.z - third.x) * reciprocal), z: fr(fr(second.x - first.y) * reciprocal) };
    }
    let mut largest = 0;
    if diagonal[1] > diagonal[largest] { largest = 1; }
    if diagonal[2] > diagonal[largest] { largest = 2; }
    let next = (largest + 1) % 3;
    let last = (next + 1) % 3;
    let e = [[first.x, first.y, first.z], [second.x, second.y, second.z], [third.x, third.y, third.z]];
    let root = fr(fr(fr(fr(diagonal[largest] - diagonal[next]) - diagonal[last]) + 1.0).sqrt());
    let reciprocal = fr(0.5 / root);
    let mut im = [0.0; 3];
    im[largest] = fr(root * 0.5);
    im[next] = fr(fr(e[next][largest] + e[largest][next]) * reciprocal);
    im[last] = fr(fr(e[last][largest] + e[largest][last]) * reciprocal);
    Q { w: fr(fr(e[last][next] - e[next][last]) * reciprocal), x: im[0], y: im[1], z: im[2] }
}

fn matrix_from_quaternion(q: &Q) -> M {
    let Q { w, x, y, z } = *q;
    let (xx, yy, zz) = (fr(x * x), fr(y * y), fr(z * z));
    let (xy, xz, yz) = (fr(x * y), fr(x * z), fr(y * z));
    let (wx, wy, wz) = (fr(w * x), fr(w * y), fr(w * z));
    [
        V3::new(fr(1.0 - fr(2.0 * fr(yy + zz))), fr(2.0 * fr(xy - wz)), fr(2.0 * fr(xz + wy))),
        V3::new(fr(2.0 * fr(xy + wz)), fr(1.0 - fr(2.0 * fr(xx + zz))), fr(2.0 * fr(yz - wx))),
        V3::new(fr(2.0 * fr(xz - wy)), fr(2.0 * fr(yz + wx)), fr(1.0 - fr(2.0 * fr(xx + yy)))),
    ]
}

/// integrateOrientation.
pub(super) fn integrate_orientation(m: &M, w: V3, seconds: f64) -> M {
    let q = quaternion_from_matrix(m);
    let mut dw = 0.0;
    dw = fr(dw - fr(q.x * w.x));
    dw = fr(dw - fr(q.y * w.y));
    dw = fr(dw - fr(q.z * w.z));
    let mut dx = fr(q.w * w.x);
    dx = fr(dx + fr(q.y * w.z));
    dx = fr(dx - fr(q.z * w.y));
    let mut dy = fr(q.w * w.y);
    dy = fr(dy + fr(q.z * w.x));
    dy = fr(dy - fr(q.x * w.z));
    let mut dz = fr(q.w * w.z);
    dz = fr(dz + fr(q.x * w.y));
    dz = fr(dz - fr(q.y * w.x));
    let half = fr(seconds * 0.5);
    let n = Q { w: fr(q.w + fr(dw * half)), x: fr(q.x + fr(dx * half)), y: fr(q.y + fr(dy * half)), z: fr(q.z + fr(dz * half)) };
    let length = fr(fr(fr(fr(fr(n.w * n.w) + fr(n.x * n.x)) + fr(n.y * n.y)) + fr(n.z * n.z)).sqrt());
    matrix_from_quaternion(&Q { w: fr(n.w / length), x: fr(n.x / length), y: fr(n.y / length), z: fr(n.z / length) })
}

impl Sim<'_> {
    /// setBodyBasis.
    fn set_body_basis(&mut self, m: &M) {
        let b = &mut self.v.body;
        b.right = V3::new(m[0].x, m[2].x, fr(-m[1].x));
        b.forward = V3::new(fr(-m[0].y), fr(-m[2].y), m[1].y);
        b.up = V3::new(m[0].z, m[2].z, fr(-m[1].z));
    }

    /// integrateVehicleRoadOrientation: steering orientation, damping rollover unless free rotation is on.
    pub fn integrate_vehicle_road_orientation(&mut self, seconds: f64) {
        let mode = self.vehicle_visual_scale_mode();
        let b = &mut self.v.body;
        b.position = V3::new(
            fr(b.position.x + fr(b.linear_velocity.x * seconds)),
            fr(b.position.y + fr(b.linear_velocity.y * seconds)),
            fr(b.position.z + fr(b.linear_velocity.z * seconds)),
        );
        if mode == 1.0 {
            b.angular_velocity.x = 0.0;
            b.angular_velocity.z = -0.0;
        }
        let free = self.v.runtime.free_orientation_latch || self.v.runtime.motion_mode == 4.0 || self.v.runtime.motion_mode == 6.0;
        let original = body_basis_matrix(b.right, b.forward, b.up);
        for attempt in 0..5 {
            let w = self.v.body.angular_velocity;
            let candidate = integrate_orientation(&original, V3::new(w.x, fr(-w.z), w.y), seconds);
            if free || candidate[2].z >= 0.5 || attempt == 4 {
                self.set_body_basis(&candidate);
                return;
            }
            let w = &mut self.v.body.angular_velocity;
            if attempt < 3 {
                w.x = fr(w.x * fr(0.1));
                w.z = fr(w.z * fr(0.1));
            } else {
                w.x = 0.0;
                w.z = -0.0;
            }
        }
    }
}

pub(super) fn transpose_matrix(m: &M) -> M {
    [V3::new(m[0].x, m[1].x, m[2].x), V3::new(m[0].y, m[1].y, m[2].y), V3::new(m[0].z, m[1].z, m[2].z)]
}

/// multiplyMatrices: each multiply and add rounds to f32.
pub(super) fn multiply_matrices(left: &M, right: &M) -> M {
    let row = |v: V3| V3::new(
        fr(fr(fr(v.x * right[0].x) + fr(v.y * right[1].x)) + fr(v.z * right[2].x)),
        fr(fr(fr(v.x * right[0].y) + fr(v.y * right[1].y)) + fr(v.z * right[2].y)),
        fr(fr(fr(v.x * right[0].z) + fr(v.y * right[1].z)) + fr(v.z * right[2].z)),
    );
    [row(left[0]), row(left[1]), row(left[2])]
}

fn quaternion_dot(l: Q, r: Q) -> f64 { fr(fr(fr(fr(l.x * r.x) + fr(l.w * r.w)) + fr(l.y * r.y)) + fr(l.z * r.z)) }

fn scale_quaternion(q: Q, k: f64) -> Q { Q { w: fr(q.w * k), x: fr(q.x * k), y: fr(q.y * k), z: fr(q.z * k) } }

fn bits(b: u32) -> f64 { f32::from_bits(b) as f64 }

/// blendQuaternions: the release's approximation of normalized quaternion blending.
fn blend_quaternions(from: Q, to: Q, proportion: f64) -> Q {
    let (shape_k, scale_k, norm_offset, norm_slope, norm_bias) = (bits(1062380241), bits(1058398929), bits(1064666457), bits(3204993777), bits(1065533027));
    let (first, second) = (bits(1063930709), bits(1059516753));
    let alignment = quaternion_dot(to, from);
    let shape = fr(1.0 - fr(alignment * shape_k));
    let curve = fr(fr(shape * shape) * scale_k);
    let ease = |p: f64| fr(fr(fr(fr(fr(fr(p + p) - 3.0) * fr(curve * p)) + 1.0) + curve) * p);
    let weight = if proportion > 0.5 { fr(1.0 - ease(fr(1.0 - proportion))) } else { ease(proportion) };
    let mixed = Q {
        w: fr(fr(fr(to.w - from.w) * weight) + from.w),
        x: fr(fr(fr(to.x - from.x) * weight) + from.x),
        y: fr(fr(fr(to.y - from.y) * weight) + from.y),
        z: fr(fr(fr(to.z - from.z) * weight) + from.z),
    };
    let squared = fr(fr(fr(fr(mixed.w * mixed.w) + fr(mixed.x * mixed.x)) + fr(mixed.y * mixed.y)) + fr(mixed.z * mixed.z));
    let improve = |estimate: f64| fr(fr(fr(fr(fr(estimate * estimate) * squared) - norm_offset) * norm_slope) + norm_bias);
    let mut reciprocal = fr(fr(fr(squared - norm_offset) * norm_slope) + norm_bias);
    if squared <= first {
        reciprocal = fr(reciprocal * improve(reciprocal));
        if squared <= second { reciprocal = fr(reciprocal * improve(reciprocal)); }
    }
    scale_quaternion(mixed, reciprocal)
}

/// relaxMatrixTowardIdentity.
pub(super) fn relax_matrix_toward_identity(m: &M, proportion: f64) -> M {
    let mut current = quaternion_from_matrix(m);
    let identity = Q { w: 1.0, x: 0.0, y: 0.0, z: 0.0 };
    if quaternion_dot(identity, current) < 0.0 { current = scale_quaternion(current, -1.0); }
    matrix_from_quaternion(&blend_quaternions(current, identity, proportion))
}

impl Sim<'_> {
    /// integrateVehicleRailOrientation: a captured rail vehicle in route coordinates.
    pub fn integrate_vehicle_rail_orientation(&mut self, seconds: f64) {
        let b = &mut self.v.body;
        b.position = V3::new(
            fr(b.position.x + fr(b.linear_velocity.x * seconds)),
            fr(b.position.y + fr(b.linear_velocity.y * seconds)),
            fr(b.position.z + fr(b.linear_velocity.z * seconds)),
        );
        let rail_frame = self.v.runtime.rail_frame.expect("full3D integration needs a valid rail frame");
        let w = self.v.body.angular_velocity;
        let angular = V3::new(w.x, fr(-w.z), w.y);
        if self.v.runtime.motion_mode == 3.0 {
            let relative = integrate_orientation(&self.v.runtime.rail_relative_orientation, angular, seconds);
            self.v.runtime.rail_relative_orientation = relative;
            self.set_body_basis(&multiply_matrices(&rail_frame, &relative));
            return;
        }
        let b = &self.v.body;
        let world = integrate_orientation(&body_basis_matrix(b.right, b.forward, b.up), angular, seconds);
        self.set_body_basis(&world);
        self.v.runtime.rail_relative_orientation = multiply_matrices(&transpose_matrix(&rail_frame), &world);
    }
}
