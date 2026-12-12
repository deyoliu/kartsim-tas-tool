//! driving/team-gauge.ts. Team boosters never run in time attack; only the parts a solo race calls are here.
use super::Sim;

impl Sim<'_> {
    /// accumulateVehicleTeamGauge.
    pub fn accumulate_vehicle_team_gauge(&mut self, amount: f64) {
        if self.v.team_booster && amount > 0.0 { self.v.runtime.team_gauge_charge = amount; }
    }

    /// updateVehicleTeamGauge.
    pub fn update_vehicle_team_gauge(&mut self, _now_ms: f64) {
        if self.v.item_mode || !self.v.team_booster { return; }
        super::unported("team booster gauge");
    }

    /// expireVehicleTeamSlotWindow.
    pub fn expire_vehicle_team_slot_window(&mut self, now_ms: f64) {
        let rt = &mut self.v.runtime;
        let end = rt.team_slot_window_end_ms;
        if end == 0.0 || now_ms < end { return; }
        rt.team_slot_window_end_ms = 0.0;
        rt.speed_slot_disabled.fill(false);
    }
}
