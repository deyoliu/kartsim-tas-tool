"""tools/gauge-stats.mjs (the one counting of first nitro, gauge a second and what is left, used by race-stats.mjs and drift-dissect.mjs)
and tools/first-corner.mjs (the rule for where the start rewards end), run in Node on made-up data."""
import json
import subprocess
from pathlib import Path

TRAINING = Path(__file__).resolve().parents[1]
NODE = str(TRAINING.parent / "bin" / "node.exe") if (TRAINING.parent / "bin" / "node.exe").exists() else "node"


def js(module: str, code: str):
    script = f"import * as m from {json.dumps((TRAINING / 'tools' / module).as_uri())}; process.stdout.write(JSON.stringify({code}));"
    done = subprocess.run([NODE, "--input-type=module", "-e", script], capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def test_the_gauge_summary_counts_rises_only_and_stops_at_the_end_of_the_race():
    rows = [{"stock": s, "phys": p} for s, p in [(0, 0), (0.5, 0), (1.0, 0), (0.0, 3), (0.5, 3), (0.5, 0), (9, 3)]]
    out = js("gauge-stats.mjs", f"m.gaugeSummary({json.dumps(rows)}, 6)")
    assert out["gaugeGained"] == 1.5                                    # 0.5 + 0.5 + 0.5; the spent slot (1.0 -> 0.0) takes nothing off
    assert out["gaugePerS"] == round(1.5 / (6 * 0.016), 4)
    assert out["firstNitroS"] == 0.048                                  # frame 3
    assert out["leftAtFinish"] == 0.5                                   # the last frame of the race, not the frame after it


def test_a_race_without_a_nitro_has_no_first_nitro():
    out = js("gauge-stats.mjs", 'm.gaugeSummary([{stock: 0, phys: 0}, {stock: 0.2, phys: 2}], 2)')
    assert out["firstNitroS"] is None and out["leftAtFinish"] == 0.2


def first_corner(turns, ids=None):
    ids = ids or list(range(len(turns)))
    return js("first-corner.mjs", f"m.firstCornerEnd({json.dumps(turns)}, {json.dumps(ids)}).end")


def test_the_first_corner_ends_with_the_section_after_the_run_of_turning_sections():
    assert first_corner([0.1, 0, 0, 0.1, -50.1, -16.4, -0.9, 0.3, 0.1]) == 6           # forest_I04: sections 4 and 5
    assert first_corner([3.3, 0, 0, 0, 0, 0, 0, -0.1, 0.1, -31.9, -19.2, -6.1, 0.0, 0.2]) == 12   # desert_R01: 9 to 11, the old fixed value
    assert first_corner([0, 0, 0, 0, -10.7, -28.0, -15.9, 0.0, 17.5, 32.7]) == 7        # village_R01: 4 to 6; the left corner after it is not the first


def test_a_gap_of_one_section_stays_inside_the_corner_and_a_bend_the_other_way_starts_another():
    assert first_corner([0, -5, 0, -30, 0, 0]) == 4
    assert first_corner([10, -20, -20, 0, 0]) == 3                                        # 10 degrees left is too small; the right corner is sections 1-2


def test_a_track_without_a_corner_uses_its_first_bend_else_a_quarter_of_the_lap():
    assert first_corner([0, 6, 0, 0, 0, 0, 0, 0]) == 2
    assert first_corner([0] * 8) == 2


def test_the_answer_is_a_section_number_not_a_position_in_the_lap():
    assert first_corner([0, 0, -40, 0, 0], ids=[7, 9, 11, 13, 15]) == 13
