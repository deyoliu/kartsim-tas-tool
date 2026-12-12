//! driving/frame-pipeline.ts: one physics substep, in the original's order.
use super::num::fr;
use super::state::{Input, V3};
use super::Sim;

const MAX_SUBSTEP_SECONDS: f64 = 0.0020000000949949026;

impl Sim<'_> {
    /// advancePhysicsSubstep.
    pub fn advance_physics_substep(&mut self, seconds: f64, input: &Input) {
        let seconds = fr(seconds);
        assert!(seconds > 0.0 && seconds <= MAX_SUBSTEP_SECONDS, "a physics substep lies in (0, f32(0.002)] seconds");
        if self.v.item_effects.is_some() || self.v.lte_motion.is_some() || self.v.giant.is_some() {
            super::unported("item effects, LTE motion or giant mode");
        }
        let full_3d_rail = matches!(self.v.runtime.motion_mode, m if m == 2.0 || m == 3.0);

        self.advance_state_timer_seconds(seconds);
        self.update_drift_windows(seconds);
        if self.v.nitro_seamless_request && self.try_consume_vehicle_normal_booster(input.forward) {
            self.v.nitro_seamless_request = false;
        }
        self.scan_special_road_surfaces();
        self.rebuild_vehicle_body_state();
        self.probe_vehicle_wheels(full_3d_rail);
        if self.v.runtime.motion_mode == 0.0 && self.v.wheels.rail_contact_descriptor.is_some() { self.enter_vehicle_rail_mode(); }
        self.request_reset_road();
        if full_3d_rail { self.apply_vehicle_rail_dynamics(seconds, input); }

        if self.v.wheels.grounded || self.v.runtime.mr_contact || self.v.runtime.hw_contact {
            if !full_3d_rail {
                let rt = &self.v.runtime;
                if rt.hw_contact && !self.v.wheels.grounded {
                    let n = rt.special_normal;
                    let mut hover = V3::new(fr(n.x * -10.0), fr(n.y * -10.0), fr(n.z * -10.0));
                    for factor in [rt.live_forward_accel, rt.drive_scale, 1.5] {
                        hover = V3::new(fr(hover.x * factor), fr(hover.y * factor), fr(hover.z * factor));
                    }
                    let f = &mut self.v.scratch.force;
                    *f = V3::new(fr(f.x + hover.x), fr(f.y + hover.y), fr(f.z + hover.z));
                }
                self.apply_suspension_force(seconds);
                if !self.v.runtime.drive_steering_suppressed { self.apply_longitudinal_force(seconds, input); }
                let rt = &mut self.v.runtime;
                if rt.delayed_drift_request {
                    rt.delayed_drift_request = false;
                    if rt.drift_decay <= 0.0 {
                        rt.active_drift = true;
                        rt.trigger_phase = true;
                        rt.drift_tail_latch = rt.local_forward_speed > 0.0;
                    }
                }
                if !self.v.runtime.drive_steering_suppressed { self.apply_steering_tire_forces(seconds, input); }
            }
            self.apply_road_surface_consumers(seconds);
            self.apply_booster_charge_road();
        } else if !full_3d_rail {
            self.apply_airborne_forces();
            let rt = &mut self.v.runtime;
            rt.active_drift = false;
            rt.one_substep_drift = false;
            rt.trigger_phase = false;
            rt.steering_envelope = 0.0;
        }

        self.update_speed_charge_eligibility(full_3d_rail);
        self.apply_velocity_drag(full_3d_rail);
        if !full_3d_rail {
            self.capture_vehicle_rail(seconds);
            self.return_vehicle_to_road(seconds);
        }
        self.integrate_vehicle_velocity(seconds);
        self.update_instant_acceleration_charge(seconds);
        self.accumulate_drift_charge(seconds, full_3d_rail);
        self.accumulate_speed_charge(seconds, full_3d_rail);
        let now = self.v.runtime.current_update_ms;
        self.advance_reset_gauge_refill(seconds, now);

        if full_3d_rail {
            self.integrate_vehicle_rail_orientation(seconds);
        } else {
            let sv = self.v.wheels.surface_velocity;
            let lv = &mut self.v.body.linear_velocity;
            *lv = V3::new(fr(lv.x + sv.x), fr(lv.y + sv.y), fr(lv.z + sv.z));
            let (response_hit, low_hit) = self.resolve_vehicle_track_collision(input);
            self.update_primary_collision_reset_timers(response_hit, low_hit, seconds);
            let obstacle = self.resolve_vehicle_obstacle_collisions();
            self.update_obstacle_collision_reset_timer(obstacle, seconds);
            self.resolve_vehicle_track_events();
            self.recover_unconfirmed_wheel_contacts();
            self.apply_slip_surface_alignment();
            self.integrate_vehicle_road_orientation(seconds);
            self.update_vehicle_collision_gauge_owners(obstacle);
            let sv = self.v.wheels.surface_velocity;
            let lv = &mut self.v.body.linear_velocity;
            *lv = V3::new(fr(lv.x - sv.x), fr(lv.y - sv.y), fr(lv.z - sv.z));
        }

        let rt = &self.v.runtime;
        let drifting = rt.active_drift || rt.drift_decay > 0.0 || rt.one_substep_drift;
        let s = &mut self.v.state;
        s.drifting = drifting;
        s.drift_time = if drifting { fr(s.drift_time + seconds) } else { 0.0 };
        if !drifting { s.drift_direction = 0.0; }
    }

    /// tryConsumeVehicleNormalBooster (vehicle-commands.ts).
    pub fn try_consume_vehicle_normal_booster(&mut self, forward: f64) -> bool {
        let used = self.start_vehicle_normal_booster(forward);
        if used { self.arm_vehicle_dual_booster(); }
        used
    }
}
