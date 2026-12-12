// The shape of a track's route graph (issue #35). Imports nothing: kart-tracks.mjs (admission, track length) and tas-session.mjs (the map) share it.
//
// KartSim's course graph (client/src/resources/track-course-graph.ts) has one main loop and, at a fork, extra ways round it:
//   loop    the sections reached from firstSection by always taking outgoing[0], until it is back at firstSection. The game
//           sorts a fork's ways by their frame length, shortest first, so outgoing[0] is the shortest one. One lap is this loop.
//   alt     the sections of the other ways of a fork (outgoing[1..]): a chain of single-exit sections that ends on a loop section
//           (the merge) after the fork. The game counts a lap on entering firstSection, whichever way was taken.
//   orphan  sections no gate leads to: the cut-out last record of every way (a forward track: no outgoing edge) or, on a reversed
//           track, a section with no incoming edge. The kart is never routed into one by the gates.
// A track without any fork has no alt and no orphan, and is accepted or refused exactly as before this file existed.

const OPEN = '路线不是完整闭环';
const ONE_LOOP = '路线包含分岔，当前训练规则仅接纳单闭环赛道';
const forkShape = why => `路线包含分岔，分岔的形状不在接纳范围：${why}`;

/**
 * { loop, alt, orphan, forks } (section indices; loop in route order, forks as { fork, merge, first }) or an Error whose message
 * kart-tracks.mjs admissionRule reads. `sections` is world.data.sections: only outgoing[].{section, gate.final} and incoming are read.
 */
export function routeLoop(sections, firstSection) {
  if (!sections.some(s => s.outgoing.length > 1)) { // no fork: the single closed loop through every section, nothing else
    if (sections.some(s => s.outgoing.length !== 1 || s.incoming.length !== 1)) throw new Error(ONE_LOOP);
    const visited = new Set();
    let cursor = firstSection;
    while (!visited.has(cursor)) { visited.add(cursor); cursor = sections[cursor].outgoing[0].section; }
    if (cursor !== firstSection || visited.size !== sections.length) throw new Error(OPEN);
    return { loop: [...visited], alt: [], orphan: [], forks: [] };
  }
  const position = new Map(); // loop section -> place in the lap
  for (let cursor = firstSection; !position.has(cursor); cursor = sections[cursor].outgoing[0]?.section) {
    if (cursor === undefined) throw new Error(OPEN);
    position.set(cursor, position.size);
  }
  const loop = [...position.keys()];
  if (sections[loop.at(-1)].outgoing[0].section !== firstSection) throw new Error(OPEN);
  const alt = new Set(), forks = [];
  for (const fork of loop) {
    sections[fork].outgoing.forEach((edge, k) => {
      if (k === 0) return;
      if (edge.gate.final) throw new Error(forkShape('终点门在分支上'));
      let cursor = edge.section;
      while (!position.has(cursor)) {
        if (alt.has(cursor)) throw new Error(forkShape('分支互相重叠'));
        alt.add(cursor);
        const way = sections[cursor].outgoing;
        if (way.length !== 1) throw new Error(forkShape('分支里还有分岔或死路'));
        if (way[0].gate.final) throw new Error(forkShape('终点门在分支上'));
        cursor = way[0].section;
      }
      if (cursor === firstSection) throw new Error(forkShape('分支跨过起跑线'));
      if (position.get(cursor) <= position.get(fork)) throw new Error(forkShape('分支没有接回前方的主路'));
      forks.push({ fork, merge: cursor, first: edge.section });
    });
  }
  const orphan = sections.map((_, i) => i).filter(i => !position.has(i) && !alt.has(i));
  return { loop, alt: [...alt], orphan, forks };
}
