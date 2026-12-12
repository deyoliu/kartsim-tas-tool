//! driving/road-consumers.ts: the legacy road surface commands. BH/MZ/BS change the velocity every substep the wheels touch them;
//! JM/DJ are one-shot jumps behind the road cooldown. The tag is read as UTF-16 code units, since the original slices and indexes a JS string.
//! The commands only touch the vehicle, so they are `Vehicle` methods that `bin/road-command-check` can run on its own.
use super::moving_obstacle::parse_float;
use super::num::fr;
use super::state::{Vehicle, V3};
use super::Sim;

const JUMP_COOLDOWN: f64 = 0.30000001192092896;

/// parseFloat32: JS parseFloat of the text, rounded to f32; 0 when it is not finite.
fn parse_float32(text: &str) -> f64 {
    let parsed = parse_float(text);
    if parsed.is_finite() { fr(parsed) } else { 0.0 }
}

/// pairMagnitude: two digit characters of the tag, as tens and units of a jump speed.
fn pair_magnitude(tag: &[u16], tens: usize, units: usize) -> f64 {
    let tens = fr(fr(tag[tens] as f64 - 48.0) * 20.0);
    let units = fr(fr(tag[units] as f64 - 48.0) * 2.0);
    fr(tens + units)
}

fn scaled(source: V3, scalar: f64) -> V3 { V3::new(fr(source.x * scalar), fr(source.y * scalar), fr(source.z * scalar)) }
fn added(target: V3, source: V3) -> V3 { V3::new(fr(target.x + source.x), fr(target.y + source.y), fr(target.z + source.z)) }
fn subtracted(left: V3, right: V3) -> V3 { V3::new(fr(left.x - right.x), fr(left.y - right.y), fr(left.z - right.z)) }

/// road-consumers.ts `length`: the f32 sum runs x, z, y.
fn length(v: V3) -> f64 {
    let product = |a: f64, b: f64| fr(a * b);
    let sum = |a: f64, b: f64| fr(a + b);
    fr(sum(sum(product(v.x, v.x), product(v.z, v.z)), product(v.y, v.y)).sqrt())
}

impl Vehicle {
    /// applyRoadSurfaceConsumers for the road surface `tag` under the wheels ("" when there is none).
    pub fn apply_road_commands(&mut self, tag: &str, seconds: f64) {
        if !matches!(tag.as_bytes().get(..2), Some(b"BH" | b"MZ" | b"BS" | b"JM" | b"DJ")) {
            let (elapsed, rt) = (fr(seconds), &mut self.runtime);
            rt.road_cooldown = if elapsed <= rt.road_cooldown { fr(rt.road_cooldown - elapsed) } else { 0.0 };
            return;
        }
        let tag: Vec<u16> = tag.encode_utf16().collect();
        let slice = |from: usize, to: usize| String::from_utf16_lossy(&tag[from.min(tag.len())..to.min(tag.len())]);
        let at = |index: usize, character: u8| tag.get(index).copied() == Some(character as u16);
        let family = |name: &str| slice(0, 2) == name;

        if family("BH") && at(4, b'.') {
            let strength = parse_float32(&slice(3, 6));
            let target = V3::new(parse_float32(&slice(7, 10)), parse_float32(&slice(15, 18)), fr(-parse_float32(&slice(11, 14))));
            let offset = subtracted(target, self.body.position);
            let distance = length(offset);
            let unit = if distance != 0.0 {
                V3::new(fr(offset.x / distance), fr(offset.y / distance), fr(offset.z / distance))
            } else { offset };
            let inverse_distance = V3::new(fr(unit.x / distance), fr(unit.y / distance), fr(unit.z / distance));
            let mut acceleration = scaled(inverse_distance, fr(strength * 25.0));
            acceleration.y = 0.0;
            let s = &mut self.scratch;
            (s.v0, s.v1, s.v2, s.v3, s.v4) = (target, offset, unit, inverse_distance, acceleration);
            self.body.linear_velocity = added(self.body.linear_velocity, acceleration);
        }
        if family("MZ") && at(4, b'.') {
            let strength = parse_float32(&slice(3, 6));
            let (x, z) = (parse_float32(&slice(7, 10)), fr(-parse_float32(&slice(11, 14))));
            let position = self.body.position;
            let (offset_x, offset_z) = (fr(x - position.x), fr(z - position.z));
            self.body.linear_velocity = V3::new(fr(offset_x * strength), fr(0.0 * strength), fr(offset_z * strength));
            self.begin_road_action(16.0, 3000.0);
        }
        if tag.len() == 5 && family("BS") && at(3, b'.') {
            let high = fr(fr(tag[2] as f64 - 48.0) * 10000.0);
            let low = fr(fr(tag[4] as f64 - 48.0) * 1000.0);
            let strength = fr(fr(high + low) * 3.0);
            let velocity = self.body.linear_velocity;
            let speed = length(velocity);
            let current_direction = if speed > 0.0 {
                V3::new(fr(velocity.x / speed), fr(velocity.y / speed), fr(velocity.z / speed))
            } else { V3::new(0.0, 0.0, 0.0) };
            let wanted = scaled(self.wheels.auxiliary_direction, strength);
            let mut current = scaled(current_direction, strength);
            let retention = 0.699999988079071;
            current = V3::new(fr(current.x * retention), fr(current.y * retention), fr(current.z * retention));
            let difference = subtracted(wanted, current);
            let s = &mut self.scratch;
            (s.v0, s.v1, s.v2, s.v3, s.force) = (current_direction, wanted, current, difference, difference);
            self.begin_road_action(13.0, 1000.0);
        }

        let elapsed = fr(seconds);
        let rt = &mut self.runtime;
        rt.road_cooldown = if elapsed <= rt.road_cooldown { fr(rt.road_cooldown - elapsed) } else { 0.0 };
        if rt.road_cooldown != 0.0 { return; }
        if tag.len() >= 5 && family("JM") {
            let magnitudes = if tag.len() == 9 && at(3, b'.') && at(5, b'/') && at(7, b'.') {
                Some((pair_magnitude(&tag, 2, 4), pair_magnitude(&tag, 6, 8)))
            } else if at(3, b'.') {
                let vertical = pair_magnitude(&tag, 2, 4);
                Some((vertical, vertical))
            } else { None };
            if let Some((vertical, directional)) = magnitudes {
                let s = &mut self.scratch;
                s.v0 = scaled(V3::new(0.0, 1.0, 0.0), vertical);
                s.v1 = scaled(self.wheels.auxiliary_direction, directional);
                s.v0 = added(s.v0, s.v1);
                self.body.linear_velocity = added(self.body.linear_velocity, s.v0);
                self.runtime.road_cooldown = JUMP_COOLDOWN;
                self.begin_road_action(14.0, 1000.0);
                self.request_vehicle_motion_mode(false, 6.0);
            }
            return;
        }
        if family("DJ") {
            let rest = slice(2, tag.len());
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() < 3 { return; }
            let values: Vec<f64> = parts[..3].iter().map(|p| parse_float32(p)).collect();
            self.body.linear_velocity = V3::new(values[0], values[2], fr(-values[1]));
            self.runtime.road_cooldown = JUMP_COOLDOWN;
            self.begin_road_action(15.0, 1000.0);
            self.request_vehicle_motion_mode(false, 6.0);
        }
    }
}

impl Sim<'_> {
    /// applyRoadSurfaceConsumers.
    pub fn apply_road_surface_consumers(&mut self, seconds: f64) {
        let track = self.track;
        let tag = self.v.wheels.road_descriptor.and_then(|d| track.descriptors[d.descriptor].road.attribute("surface")).unwrap_or("");
        self.v.apply_road_commands(tag, seconds);
    }
}
