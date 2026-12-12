//! driving/collision-events.ts: result crash counting, the (empty) course event pass, the secondary box, and the gauge owners.
use super::num::fr;
use super::Sim;
use crate::math::to_uint32;

impl Sim<'_> {
    /// countVehicleResultCrash: at most once per two-second window.
    pub fn count_vehicle_result_crash(&mut self) {
        let rt = &mut self.v.runtime;
        if rt.race_motion_locked { return; }
        let now = to_uint32(rt.current_update_ms) as f64;
        if rt.result_crash_anchor_ms != 4294967295.0 && to_uint32(now - rt.result_crash_anchor_ms) <= 2_000 { return; }
        rt.result_crash_count = to_uint32(rt.result_crash_count + 1.0) as f64;
        rt.result_crash_anchor_ms = now;
    }

    /// resolveVehicleTrackEvents: the four tracks have no course events, so only the query box is built.
    pub fn resolve_vehicle_track_events(&mut self) { self.make_secondary_collision_box(); }

    /// makeSecondaryCollisionBox: the event and obstacle query box above the wheel contact plane.
    pub fn make_secondary_collision_box(&mut self) {
        let height = fr(self.shape_scale().z);
        self.place_collision_box(height, height);
    }

    /// updateVehicleCollisionGaugeOwners.
    pub fn update_vehicle_collision_gauge_owners(&mut self, contact_hit: bool) {
        if !self.v.runtime.collision_motion_hit && !contact_hit { return; }
        self.begin_wall_gauge_window();
        let now = self.v.runtime.current_update_ms;
        self.begin_instant_wall_charge_window(now);
    }
}
