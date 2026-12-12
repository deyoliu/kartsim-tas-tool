"""TAS tool: runs the Node tests under KartSim's kart-ai-lab bootstrap.

tests/tas.test.mjs: text format round trip, incremental == full re-simulation, bruteforce legality, verified export.
tests/fast-query.test.mjs: tools/fast-track-query.mjs changes no frame against KartSim's own queryBest.
tests/kt-driver.test.mjs: the kart-train policy (tools/tas-kt-driver.mjs) drives the exported 117.344 s race from GO, frame for frame.
"""
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = str(ROOT / "bin" / "node.exe") if (ROOT / "bin" / "node.exe").exists() else "node"
CREATE_NO_WINDOW = 0x08000000


@pytest.mark.parametrize("test_file", ["tas.test.mjs", "fast-query.test.mjs", "kt-driver.test.mjs", "tas-catalog.test.mjs"])
def test_node(test_file):
    done = subprocess.run(
        [NODE, "--import", "./src/bootstrap.mjs", f"../../../tests/{test_file}"],
        cwd=ROOT / "external" / "KartSim" / "kart-ai-lab", capture_output=True, text=True, encoding="utf-8",
        timeout=2400, creationflags=CREATE_NO_WINDOW if sys.platform == "win32" else 0)
    assert done.returncode == 0, done.stdout[-3000:] + done.stderr[-2000:]
