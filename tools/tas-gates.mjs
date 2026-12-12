// Route gates (checkpoints) crossed between telemetry rows. Shared by Node (bruteforce, auto-advance) and the
// browser (tas/src: map, bruteforce panel), so it imports nothing.
//
// The game's route (KartSim world/route-state.ts updateRoute) can move more than one section in one update:
// it also looks one gate past the next, so a kart that misses a gate still advances (a one-gate skip, legal by
// the owner's #9 decision). A change from section a to section b therefore crossed the outgoing gate of every
// section on the route walk a -> ... -> b (b itself excluded); a move backwards crossed none.
// `next` is each section's outgoing sections (routeNext(world), or GET /api/map sections[i].next).

/** Each section's outgoing sections. */
export const routeNext = world => world.data.sections.map(s => s.outgoing.map(o => o.section));

/** Sections whose outgoing gate a move from section `a` to section `b` crossed, in route order. */
export function gatesCrossed(next, a, b, depth = 3) {
  if (!next?.[a]) return [a]; // no route graph (the browser before /api/map): the old one-gate reading
  const walk = (s, left) => {
    if (s === b) return [];
    if (!left) return null;
    for (const n of next[s]) { const rest = walk(n, left - 1); if (rest) return [s, ...rest]; }
    return null;
  };
  return walk(a, depth) ?? [];
}

/** Frames f (the state after f frames) at which the kart crossed the outgoing gate of section `gate`, from a `section` column. */
export function gateCrossings(section, gate, next, upTo = section.length - 1) {
  const out = [];
  for (let f = 1; f <= upTo; f++) if (section[f] !== section[f - 1] && gatesCrossed(next, section[f - 1], section[f]).includes(gate)) out.push(f);
  return out;
}

/** The first checkpoint gate at or after section `section` along the route (the gate a kart in `section` reaches next); undefined without checkpoints. */
export function nextCheckpoint(next, checkpoints, section) {
  const set = new Set(checkpoints);
  for (let s = section, steps = 0; next?.[s] && steps <= next.length; s = next[s][0], steps++) if (set.has(s)) return s;
  return undefined;
}
