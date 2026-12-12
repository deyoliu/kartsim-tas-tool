// Hand edits of the checkpoint set (issue #4). The automatic set (tas-checkpoints.mjs) is only a starting point: the owner
// adds a checkpoint on any route gate, deletes one, or moves one to another gate on the overhead map, and the edited set is
// kept per track in the browser. A set is always a list of route section indices (the exit gate of that section), unique and
// in route order, never empty. Shared by the browser (tas/src/map.ts, store.ts), so it imports nothing.
//
// `count` below is the number of route sections (GET /api/map sections.length); gates outside [0, count) are not gates.

/** The valid gates of `gates`, unique and in route order. */
export function normalizeGates(gates, count) {
  return [...new Set(gates)].filter(g => Number.isInteger(g) && g >= 0 && g < count).sort((a, b) => a - b);
}

export const sameGates = (a, b) => a.length === b.length && a.every((g, i) => g === b[i]);

/** Add `gate` when it is not a checkpoint, delete it when it is. The last checkpoint stays (the set is never empty). */
export function toggleGate(gates, gate, count) {
  if (!Number.isInteger(gate) || gate < 0 || gate >= count) return normalizeGates(gates, count);
  if (!gates.includes(gate)) return normalizeGates([...gates, gate], count);
  return gates.length > 1 ? normalizeGates(gates.filter(g => g !== gate), count) : normalizeGates(gates, count);
}

/** Move checkpoint `from` onto gate `to`. Nothing changes when `from` is no checkpoint or `to` is a checkpoint already or no gate. */
export function moveGate(gates, from, to, count) {
  if (!gates.includes(from) || gates.includes(to) || !Number.isInteger(to) || to < 0 || to >= count) return normalizeGates(gates, count);
  return normalizeGates(gates.map(g => g === from ? to : g), count);
}

/** The stored text of an edited set back to gates; null when it is missing, broken, or does not fit this route. */
export function parseStored(text, count) {
  try {
    const raw = JSON.parse(text ?? 'null');
    if (!Array.isArray(raw) || !raw.length) return null;
    const gates = normalizeGates(raw, count);
    return gates.length === raw.length ? gates : null; // a gate that is not on this route: the whole set is stale
  } catch { return null; }
}
