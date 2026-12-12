export class WarpNext {
  constructor(Controller, host) {
    this.controller = new Controller();
    this.host = host;
    this.teleported = false;
  }

  reset() {
    this.controller.reset();
    this.teleported = false;
  }

  /**
   * The coordinator's surfaceTagSink: route-surface-listener.ts handleRouteSurfaceTag, warp part. The destination of a
   * warp is computed when its tag arrives, from the kart's route section then (world.warpNextDestination).
   */
  tag = (tag, frame) => {
    const { host } = this, world = host.world();
    const eventFrame = tag === 'warpnext:in:next' ? world.warpNextDestination(host.vehicle()) : frame;
    this.apply(this.controller.enter(tag, eventFrame, host.now(), world.data.warp));
  };

  tick() {
    this.teleported = false;
    this.apply(this.controller.tick(this.host.now()));
  }

  apply(actions) {
    const { host } = this;
    for (const action of actions) {
      const v = host.vehicle();
      if (action.kind === 'start-warp-presentation') {
        v.setWarpPresentationActive(true);
        v.setWarpPressProtected(true);
      } else if (action.kind === 'teleport') {
        const coordinator = host.coordinator();
        v.completeCheckpointPose(action.frame, action.clearMotion);
        v.setWarpPressProtected(false);
        if (action.clearMotion) coordinator.completeWarpNextRailLanding(); else coordinator.deferWarpNextRailLanding();
        coordinator.synchronizePositionAnchor();
        this.teleported = true;
      } else if (action.kind === 'finish-warp-presentation') {
        v.setWarpPresentationActive(false);
        v.setFullPhysicsBypass(false);
        v.restoreResetInteraction();
      }
    }
  }

  plain() {
    const c = this.controller;
    if (c.phase === 0) return null;
    return { phase: c.phase, startMs: c.startMs, destination: c.destination ?? null, warpFinishNotified: c.warpFinishNotified };
  }
}
