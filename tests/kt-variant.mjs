// Synthetic kt-link-shaped policies made from a real kart-train policy file (82 inputs, heads [4,3,2,2,2]): 84 inputs (the
// drift-exit window and mini-boost timers, with weights into the first layer so they steer the drive), accel head of 4 (the
// fourth choice re-press up), `repeat` ticks per decision. Not drivers worth anything: they put the new file features on
// the road so JS and Rust can be compared frame for frame (tests/kt-driver.test.mjs, kart-core `ai-check`).
//   repress: 'mixed'  the re-press logit is the up logit plus a perturbation, so the model re-presses now and then
//            'always' every decision is a re-press (the gate then decides which of them act)
export function makeLinkVariant(policy, { repeat = 1, repress = 'mixed' } = {}) {
  const hidden = policy.layers[0].w.length, last = policy.layers.at(-1);
  const first = { w: policy.layers[0].w.map((row, r) => [...row, 0.6 * Math.sin(r * 1.7), 0.6 * Math.cos(r * 2.3)]), b: policy.layers[0].b };
  const row = k => ({ w: last.w[k], b: last.b[k] });
  const rePress = repress === 'always' ? { w: last.w[0].map(() => 0), b: 100 }
    : { w: last.w[5].map((x, c) => x + 0.35 * Math.sin(c * 12.9898)), b: last.b[5] + 0.35 };
  const rows = [row(0), row(1), row(2), row(3), row(4), row(5), row(6), rePress, row(7), row(8), row(9), row(10), row(11), row(12)];
  return {
    ...policy, repeat, obsSize: 84, heads: [4, 4, 2, 2, 2], mean: [...policy.mean, 0.05, 0.05], scale: [...policy.scale, 0.2236, 0.2236],
    layers: [first, ...policy.layers.slice(1, -1), { w: rows.map(r => r.w), b: rows.map(r => r.b) }], hidden,
  };
}
