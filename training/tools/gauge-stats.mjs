// How a race fills and spends its gauge, counted one way for race-stats.mjs (the numbers the service shows) and drift-dissect.mjs (the listing of every drift).
// A frame's `stock` is the gauge's fill (0..1) plus the booster slots in hand (each counts as 1); `phys` is the kart's physicsState.
//   firstNitroS   seconds from GO to the first frame with a nitro or dual booster burning (null: none in the race)
//   gaugePerS     gauge gained per second of the race: the sum of every frame's rise of `stock` (a slot spent in a frame only lowers it, so spending hides nothing
//                 but that one frame's rise), over the race's seconds. A drift's gauge keeps arriving for up to about 30 frames after its key is let go, so this is a little above
//                 what counting only inside the drifts says (village_R01 reference: 0.32, 27.7 of 29.9 gauge inside drifts and their 10 following frames).
//                 A nitro burns about 3.1 s, so about 0.32 a second keeps one burning all the time
//   leftAtFinish  `stock` on the last frame: slots plus the gauge's fill that were never spent
export const FRAME_S = 0.016;
export const NITRO = new Set([3, 4, 10]);          // a nitro or the dual booster burning
export const BOOST = new Set([1, 2, 3, 4, 10]);    // those, the start boost (1) and the drift mini-boost (2)

/** The stock of a vehicle (a KartEnvironment's `vehicle`). */
export const stockOf = v => Math.min(v.state.boostGauge, 1) + v.state.nitro;

/** rows: one {stock, phys} per frame of the race, `end` of them are the race. */
export function gaugeSummary(rows, end) {
  const first = rows.findIndex((r, i) => i < end && NITRO.has(r.phys));
  let gained = 0;
  for (let f = 1; f < end; f++) gained += Math.max(0, rows[f].stock - rows[f - 1].stock);
  return {
    firstNitroS: first < 0 ? null : +(first * FRAME_S).toFixed(3),
    gaugePerS: end ? +(gained / (end * FRAME_S)).toFixed(4) : 0,
    leftAtFinish: end ? +rows[end - 1].stock.toFixed(3) : 0,
    gaugeGained: +gained.toFixed(3),
  };
}
