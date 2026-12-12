"""Convert a reference key-edge file into keyboard-env action vectors, one per 16 ms frame.

Input (the format of the shared 1:32.320 file): {"configuration": {...}, "actionIds": {...},
"columns": ["milliseconds_since_GO", "DrivingAction", "down_1_or_up_0"], "edges": [[ms, id, down], ...]}
with DrivingAction ids 0 left, 1 right, 2 forward, 3 brake/reverse, 4 drift, 5 nitro, 8 instant.

Output: JSON list of [steer, up, shift, ctrl, charger] (steer 0 none, 1 left, 2 right, 3 both;
the other keys 0 released, 1 held, 2 re-pressed), the keys during each frame, for
tools/demo.py record --actions --frames 1. A key pressed during a frame is held for that frame
even when the edges release it at the same ms (a tap); the release comes with the next frame. A
press of a key the previous frame held (released and pressed at the same ms, or tapped on
consecutive frames) is a re-press, 2. keyboard-env replays a frame's key changes releases first,
then presses in slot order (left before right), so "both held" from neither key ends with right
steering. The report lists every frame where the per-frame form cannot say what the edges said
(both steer keys pressed in the order the env would not use, the brake key).

  python tools/ref_keys.py 参考资料/<file>.json runs/demo/ref.frames.json
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

SLOT = {0: "left", 1: "right", 2: "up", 4: "shift", 5: "ctrl", 8: "charger"}
KEYS = ("up", "shift", "ctrl", "charger")  # action slots 1-4
REPRESS = 2


def convert(edges: list[list[int]]) -> tuple[list[list[int]], Counter, list[str]]:
    by_frame: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for ms, key, down in edges:
        if ms % 16:
            raise ValueError(f"edge at {ms} ms is not on a 16 ms frame")
        by_frame[ms // 16].append((key, down))
    held = dict.fromkeys(SLOT.values(), False)
    last_steer = None  # the steer key pressed last
    frames, issues, notes = [], Counter(), []
    previous = [0] * 5
    for f in range(max(by_frame) + 1):
        pressed_now = []
        for key, down in by_frame.get(f, []):
            if key == 3:
                issues["brake key"] += 1
                continue
            name = SLOT[key]
            held[name] = bool(down)
            if down:
                pressed_now.append(name)
                if name in ("left", "right"):
                    last_steer = name
        if held["left"] and held["right"]:
            # The env presses left then right when both go down together; otherwise the newly
            # pressed key is the one pressed last, which matches the edges.
            if "left" in pressed_now and "right" in pressed_now and last_steer == "left":
                issues["both steer keys pressed, left last"] += 1
                notes.append(f"frame {f} ({f * 16} ms): left and right pressed together, left last")
            steer = 3
        else:
            steer = 1 if held["left"] else 2 if held["right"] else 0
        action = [steer]
        for i, name in enumerate(KEYS, 1):
            if name in pressed_now:
                action.append(REPRESS if previous[i] else 1)
            else:
                action.append(int(held[name]))
        frames.append(action)
        previous = action
    return frames, issues, notes


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    data = json.loads(src.read_text(encoding="utf-8"))
    edges = data["edges"]
    frames, issues, notes = convert(edges)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(frames), encoding="utf-8")
    presses = Counter(SLOT.get(k, "brake") for _, k, d in edges if d)
    represses = Counter(name for f in frames for name, v in zip(KEYS, f[1:]) if v == REPRESS)
    print(f"{src.name}: {len(edges)} edges, {len(frames)} frames ({len(frames) * 16 / 1000:.3f} s)")
    print("presses: " + ", ".join(f"{k} {v}" for k, v in presses.most_common()))
    print("re-presses: " + (", ".join(f"{k} {v}" for k, v in represses.most_common()) or "none"))
    print(f"frames with both steer keys held: {sum(f[0] == 3 for f in frames)}")
    print("not representable: " + (", ".join(f"{k} {v}" for k, v in issues.items()) or "none"))
    for line in notes[:10]:
        print("  " + line)
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
