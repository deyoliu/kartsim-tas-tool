"""Display names for tracks and karts."""
from __future__ import annotations

import json
from functools import cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 城鎮 高速公路 is the TW client's own name; the others are the CN names in traditional script.
TRACK_NAMES = {"village_R01": "城鎮 高速公路", "desert_R01": "沙漠 旋轉工地",
               "ice_R01": "冰河 滑雪場", "forest_R02": "森林 髮夾"}


@cache
def kart_names() -> dict[int, str]:
    d = ROOT.parent / "external/KartSim/server-go/internal/data/economy/vehicle-directory.json"
    return {v["itemId"]: v["title"] for v in json.loads(d.read_text(encoding="utf-8"))["vehicles"]}
