"""The reward table: every setting of the official trainer that adds or takes away points (and the few training knobs beside them) a person may change.

One table, `ITEMS`, is the single source of the tool's 「獎勵調整」 tab: the page gets it from the service (GET /api/train/rewards) and holds no copy.
A branch stores `Branch.rewards`: key -> value, only what differs from the default, plus keys the table does not know (the flags an adopted run came with,
e.g. `--repeat`), which are passed on as they are. A key is a trainer flag (`--wall-penalty`), a field of an environment setting (`KT_START_SHAPE.gaugeM`) or a whole one (`KT_LIFT_PENALTY`, `KT_FINISH_LEFTOVER`, `KT_SLIP_REWARD`, `KT_NITRO_BREAK`, `KT_GAUGE_WHEN_EMPTY`: a switch, `KT_WALL_STRETCHES`: a list),
or the service's own rule for a branch's best race (`best.wall-hits-allowed`), which the trainer never sees.
`tools/rewards_check.py` compares this table with what the trainer accepts and fails on any difference.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass

NUMBER, WHOLE, SWITCH, STRETCHES = "number", "whole", "switch", "stretches"
GROUPS = ("加分", "扣分", "起跑", "練法")

# A stretch: the part of the lap where a wall hit costs extra. One shape from the page (the map's circled stretches) through the branch's `rewards`
# (branch.json) to the workers' environment: {"from": int, "to": int, "cost": number}. `from` and `to` are route sections of the lap (the numbering
# of the game's `getRouteState(vehicle).section`, which the map's section lines show), both included; from > to is a stretch across the start line.
# A hit counts in a stretch when the kart's section before or after the decision is inside it (as upstream's --local-section-* did); where stretches
# meet, the dearer one counts. `cost` is metres per touching decision, on top of the wall penalty.
ENV_WALL_STRETCHES = "KT_WALL_STRETCHES"  # JSON [{from, to, cost}, ...]; the patched copy's own (tools/kt-repress-setup.py), upstream takes one stretch of three flags
STRETCH_COST_HIGH = 50  # the highest extra cost, as upstream's --local-wall-penalty had
STRETCH_MAX = 12
STRETCH_SECTION_HIGH = 9999
# What a branch stored before stretches existed: upstream's three flags, one stretch with a cost. `migrated` turns them into a stretch.
LEGACY_LOCAL = ("--local-wall-penalty", "--local-section-start", "--local-section-end")

ENV_START_SHAPE = "KT_START_SHAPE"  # JSON {endSection, gaugeM, nitroM, waitM, wallScale, slide}; the training workers read it (bench/env-server.ts)
ENV_LIFT_PENALTY = "KT_LIFT_PENALTY"  # a number; the patched copy's own (tools/kt-repress-setup.py), not upstream's
ENV_FINISH_LEFTOVER = "KT_FINISH_LEFTOVER"  # a number, metres per booster slot (and per full gauge) still unspent at a finish; the patched copy's own
ENV_SLIP_REWARD = "KT_SLIP_REWARD"  # a number, metres per sideways metre slid in the first 0.7 s of a drift while no booster slot is in hand and no nitro burns; the patched copy's own
ENV_GAUGE_WHEN_EMPTY = "KT_GAUGE_WHEN_EMPTY"  # a switch (sent as "1"): the whole-race gauge reward is paid only on ticks with no booster slot in hand and no nitro burning; the patched copy's own
ENV_NITRO_BREAK = "KT_NITRO_BREAK"  # a number, metres per full boost: charged when a burning nitro is ended early by a mini-boost or a released throttle; the patched copy's own
WALL_HITS_ALLOWED = "best.wall-hits-allowed"  # not the trainer's: the service's own rule for which race is a branch's best (exporter.py)
# What the tool starts a new combination with where that is not the trainer's own default (TAS repo #28): the costs that keep a policy off the
# walls without braking. With the trainer's 0.4 m per touching decision a bounce off a wall is a way through a corner (forest_I04: once a lap,
# 205 -> 90 km/h, a slot of gauge gained), and a policy that has learnt it does not unlearn it. The three have to be ordered: a hit far dearer
# than braking, braking dearer than drifting. Measured on forest_I04 from scratch (issue #28, 2026-12-10): walls 10 + 1 alone: no hits but it
# brakes; with lift 2: braking gone, the bounce back; walls 10 + 2 with lift 1: no hits, braking fades, drift up.
# The page's 預設 is the trainer's own `Item.default` (owner 2026-12-11); a new combination's branch simply shows these rows as different from it.
# A value equal to the default is not stored and not passed.
START = {"--wall-penalty": 10, "--wall-speed-penalty": 2, ENV_LIFT_PENALTY: 1}
TXT_NEEDS_REFERENCE = "要有參考紀錄檔才能用，這個工具還沒有提供"


@dataclass(frozen=True)
class Item:
    key: str
    label: str
    text: str  # one plain sentence
    group: str
    kind: str
    default: float | int | bool | list
    low: float | int = 0
    high: float | int = 1
    only_track: str | None = None  # the one track it works on
    locked: str | None = None  # why it cannot be changed from the tool (it is still listed)

    @property
    def is_flag(self) -> bool:
        return self.key.startswith("--")

    @property
    def is_env(self) -> bool:
        return self.key.startswith("KT_")

    def to_json(self) -> dict:
        return {"key": self.key, "label": self.label, "text": self.text, "group": self.group, "kind": self.kind, "default": self.default,
                "low": self.low, "high": self.high}


ITEMS: tuple[Item, ...] = (
    # ---- 加分
    Item("--gauge-reward", "集氣加分", "每集滿一管氣，算多跑幾公尺；新賽道一開始是 100，練滿 1 小時後服務會自己改成 50", "加分", NUMBER, 0.0, 0, 1000),
    Item(ENV_GAUGE_WHEN_EMPTY, "有氣時集氣不加分", "打開後，手上有氮氣、或氮氣正在噴的時候，集氣加分不算；沒氣的時候才給；起跑集氣加分照舊", "加分", SWITCH, False),
    Item(ENV_SLIP_REWARD, "側滑加分", "手上沒氮氣、也沒在噴氮氣時，每次漂移的頭 0.7 秒裡每側滑 1 公尺，算多跑幾公尺；剛按下漂移的 0.2 秒有保底；0 是不加", "加分", NUMBER, 0.0, 0, 1),
    Item("--mini-boost-reward", "小噴加分", "每次小噴剛觸發，算多跑幾公尺；0 是不加", "加分", NUMBER, 0.0, 0, 50),
    Item("--low-speed-exceed-reward", "超越提速加分", "發動超越後每多快 1 km/h（要先多快 8 km/h 以上），算多跑幾公尺，每秒最多算一次", "加分", NUMBER, 0.0, 0, 100),
    Item("--shortcut-reward", "抄近路加分", "在岔路走進比較短的那一條，一次算多跑幾公尺", "加分", NUMBER, 0.0, 0, 50),
    Item("--ksv-time-reward", "追上參考紀錄加分", "每比參考紀錄在同一時間多跑 1 公尺，再多算幾公尺", "加分", NUMBER, 0.0, 0, 5, locked=TXT_NEEDS_REFERENCE),
    Item("--ksv-route-reward", "貼參考路線加分", "每前進 1 公尺，貼著參考紀錄的路線最多加這個數字，偏離太遠最多扣這個數字", "加分", NUMBER, 0.0, 0, 5, locked=TXT_NEEDS_REFERENCE),
    # ---- 扣分
    Item("--wall-penalty", "撞牆扣分", "車每有一拍（0.032 秒）碰著牆，扣幾公尺；蹭一下和猛撞扣得一樣多", "扣分", NUMBER, 0.4, 0, 50),
    Item("--wall-speed-penalty", "撞牆掉速扣分", "撞牆時每掉 1 km/h，扣幾公尺；撞得越狠扣得越多，0 是不扣", "扣分", NUMBER, 0.0, 0, 20),
    Item(ENV_WALL_STRETCHES, "圈選路段撞牆加扣", "在俯瞰圖上圈出的路段，碰牆每一拍再多扣幾公尺", "扣分", STRETCHES, [], 0, STRETCH_COST_HIGH),
    Item("--finish-drift-guard", "終點前禁止漂移", "最後一圈接近終點時，不准再用漂移集氣", "扣分", SWITCH, False),
    Item(ENV_LIFT_PENALTY, "放油門扣分", "車每有一拍（0.032 秒）沒踩油門或踩著煞車，扣幾公尺；0 是不扣", "扣分", NUMBER, 0.0, 0, 20),
    Item(ENV_FINISH_LEFTOVER, "過線剩氣扣分", "完賽時手上每剩一顆氮氣，扣幾公尺；氣條沒集滿的照比例扣；沒完賽的練習局不扣；0 是不扣", "扣分", NUMBER, 0.0, 0, 300),
    Item(ENV_NITRO_BREAK, "弄斷氮氣扣分", "正在噴的氮氣被小噴蓋掉、或被放油門清掉時，按剩下的秒數比例扣：剛噴就弄斷扣滿這個數字，快噴完才弄斷扣一點；自己噴完、撞牆、完賽都不扣；0 是不扣", "扣分", NUMBER, 0.0, 0, 300),
    Item(WALL_HITS_ALLOWED, "允許撞牆次數", "最佳成績那場最多可以撞幾次牆；有了不超過這個次數的完賽，撞得比較多的再快也不算最佳", "扣分", WHOLE, 0, 0, 99),
    # ---- 起跑（環境設定 KT_START_SHAPE：只算正式起點發車的練習局，從起跑算到指定那一段路）
    Item(f"{ENV_START_SHAPE}.gaugeM", "起跑集氣加分", "從起跑到下面指定的那一段路為止，每集滿一管氣算多跑幾公尺；0 是不加", "起跑", NUMBER, 0.0, 0, 1000),
    Item(f"{ENV_START_SHAPE}.nitroM", "首顆氮氣加分", "從起跑到指定的那一段路為止，第一次按出氮氣，一次算多跑幾公尺；0 是不加", "起跑", NUMBER, 0.0, 0, 1000),
    Item(f"{ENV_START_SHAPE}.waitM", "首顆氮氣等待扣分", "從起跑到第一顆氮氣開出來之前，每過 1 秒扣幾公尺；算到起跑加分的終點為止；0 是不扣", "起跑", NUMBER, 0.0, 0, 200),
    Item(f"{ENV_START_SHAPE}.wallScale", "起跑段撞牆扣分比例", "從起跑到起跑加分的終點為止，撞牆的各項扣分只算這個比例；1 是照扣，0 是這一段不扣", "起跑", NUMBER, 1.0, 0, 1),
    Item(f"{ENV_START_SHAPE}.slide", "起跑段側滑加分", "從起跑到起跑加分的終點為止，側滑加分至少用這個值；0 是照平常的側滑加分", "起跑", NUMBER, 0.0, 0, 30),
    Item(f"{ENV_START_SHAPE}.endSection", "起跑加分算到哪一段", "起跑兩項加分算到第幾段路為止；0 是自動，算到這張賽道的第一個彎出完為止", "起跑", WHOLE, 0, 0, 99),
    # ---- 練法
    Item("--official", "正式起點發車的比例", "練習局裡從正式起點發車的比例，其餘從賽道中途起步；0 到 1", "練法", NUMBER, 0.25, 0, 1),
    Item("--start-section", "中途練習的起點", "從中途起步的練習局固定從第幾段路開始；-1 是隨機選", "練法", WHOLE, -1, -1, 9999),
    Item("--entropy", "探索力度", "越大越愛試新的按法，成績也越飄", "練法", NUMBER, 0.01, 0, 0.2),
    Item("--noise-hold", "連續嘗試", "練習局裡，AI 自己抽方向鍵和漂移鍵時，同一次抽到的結果平均沿用幾秒，這樣才抽得到完整按住的漂移。不替它按任何鍵，測驗賽照它最有把握的開法，不受影響。0 是每一步各抽各的，建議從 0.3 試", "練法", NUMBER, 0.0, 0, 1),
    Item("--lr", "學習率", "每輪改動網路的步子：小了穩但慢，大了快但容易練壞", "練法", NUMBER, 3e-4, 1e-6, 0.01),
    Item("--seed", "隨機種子", "別的都不動、只換種子再練，用來看結果是不是碰巧", "練法", WHOLE, 1, 0, 999999),
    Item("--explore", "探索模式", "每輪允許改得更多、隨機嘗試也更多，繼續找新的跑法；成績可能暫時變差，歷史最佳照樣留著", "練法", SWITCH, False),
    Item("--flying-start", "帶速起步", "從中途起步的練習局一開始就有車速，還帶著一些氣和氮氣", "練法", SWITCH, False),
    Item("--reverse-start", "倒車專項訓練", "中途練習局先把車頭掉轉，學倒車沿賽道正向跑", "練法", SWITCH, False),
)
BY_KEY = {item.key: item for item in ITEMS}
assert len(BY_KEY) == len(ITEMS)
START_SHAPE_FIELDS = tuple(item.key.split(".", 1)[1] for item in ITEMS if item.key.startswith(ENV_START_SHAPE + "."))


def locked_reason(item: Item, track: str, track_name: str | None = None) -> str | None:
    """Why this item cannot be changed on this track, or None."""
    if item.locked:
        return item.locked
    if item.only_track and item.only_track != track:
        return f"只有 {track_name or item.only_track} 這張賽道用得到"
    return None


def value_of(rewards: dict, item: Item):
    return rewards.get(item.key, item.default)


def describe(rewards: dict, track: str, track_name_of=lambda track_id: None) -> list[dict]:
    """Every item with the value this branch trains with (the stored one, else the trainer's default), the trainer's own default (what the page shows
    as 預設) and why it is locked, if it is."""
    out = []
    for item in ITEMS:
        locked = locked_reason(item, track, track_name_of(item.only_track) if item.only_track else None)
        out.append({**item.to_json(), "value": value_of(rewards, item), "locked": locked})
    return out


def effective(rewards: dict) -> dict:
    return {item.key: value_of(rewards, item) for item in ITEMS}


def _plain(value: float) -> str:
    return f"{value:g}"


def _spans(stretch: dict) -> list[tuple[float, float]]:
    """The sections a stretch covers as intervals; one across the start line is two (the lap's length is not known here, so its far end is open)."""
    start, end = stretch["from"], stretch["to"]
    return [(start, end)] if start <= end else [(start, math.inf), (0, end)]


def checked_stretches(value) -> list[dict]:
    """A stretch list as the table stores it (ordered by where it starts), or ValueError with one plain sentence."""
    label = BY_KEY[ENV_WALL_STRETCHES].label
    if not isinstance(value, list):
        raise ValueError(f"「{label}」要是一份路段清單")
    if len(value) > STRETCH_MAX:
        raise ValueError(f"「{label}」最多 {STRETCH_MAX} 段")
    out = []
    for row in value:
        if not isinstance(row, dict) or set(row) != {"from", "to", "cost"}:
            raise ValueError(f"「{label}」有一段不完整")
        start, end, cost = row["from"], row["to"], row["cost"]
        if any(isinstance(n, bool) or not isinstance(n, (int, float)) or not math.isfinite(n) for n in (start, end, cost)):
            raise ValueError(f"「{label}」有一段不是數字")
        if start != int(start) or end != int(end) or not (0 <= start <= STRETCH_SECTION_HIGH and 0 <= end <= STRETCH_SECTION_HIGH):
            raise ValueError(f"「{label}」有一段的位置不對")
        if not 0 < cost <= STRETCH_COST_HIGH:
            raise ValueError(f"「{label}」每段要大於 0、最多 {STRETCH_COST_HIGH}")
        out.append({"from": int(start), "to": int(end), "cost": cost})
    out.sort(key=lambda s: (s["from"], s["to"]))
    for k, first in enumerate(out):
        for second in out[k + 1:]:
            if any(a0 <= b1 and b0 <= a1 for a0, a1 in _spans(first) for b0, b1 in _spans(second)):
                raise ValueError(f"「{label}」的路段不能重疊")
    return out


def migrated(rewards: dict) -> dict:
    """A branch's rewards with upstream's three local-wall flags (stored before stretches existed) turned into one stretch. The same hits cost the same:
    a hit counts when the section before or after is in the range, the cost is the flag's. A range that never counted (no cost, or no valid range) is dropped."""
    if not any(key in rewards for key in LEGACY_LOCAL):
        return rewards
    out = {k: v for k, v in rewards.items() if k not in LEGACY_LOCAL}
    cost, start, end = (rewards.get(k, d) for k, d in zip(LEGACY_LOCAL, (0, -1, -1)))
    if cost > 0 and 0 <= start <= end and ENV_WALL_STRETCHES not in out:
        out[ENV_WALL_STRETCHES] = [{"from": int(start), "to": int(end), "cost": cost}]
    return out


def checked(item: Item, value) -> float | int | bool | list:
    """The value as the item's type, or ValueError with one plain sentence the page shows."""
    if item.kind == STRETCHES:
        return checked_stretches(value)
    if item.kind == SWITCH:
        if not isinstance(value, bool):
            raise ValueError(f"「{item.label}」只能是開或關")
        return value
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"「{item.label}」要填一個數字")
    if item.kind == WHOLE:
        if value != int(value):
            raise ValueError(f"「{item.label}」要填整數")
        value = int(value)
    if not item.low <= value <= item.high:
        raise ValueError(f"「{item.label}」要在 {_plain(item.low)} 到 {_plain(item.high)} 之間")
    return value


def merge(parent: dict, changes: dict, track: str, track_name_of=lambda track_id: None) -> dict:
    """The new branch's rewards: the parent's with `changes` (key -> value) applied. Raises ValueError with one plain sentence.
    Only values that differ from the default are stored; keys the table does not know are carried over untouched."""
    merged = dict(parent)
    changed = 0
    for key, raw in changes.items():
        item = BY_KEY.get(key)
        if item is None:
            raise ValueError("有一個不認識的項目")
        locked = locked_reason(item, track, track_name_of(item.only_track) if item.only_track else None)
        value = checked(item, raw)
        if value == value_of(parent, item):
            continue
        if locked:
            raise ValueError(f"「{item.label}」現在不能改：{locked}")
        changed += 1
        if value == item.default:
            merged.pop(item.key, None)
        else:
            merged[item.key] = value
    if not changed:
        raise ValueError("還沒有改任何一項")
    return merged


def trainer_args(rewards: dict) -> list[str]:
    """The flags of `train.py` a branch's rewards make (env items excluded). Unknown flags (an adopted run's) are passed as stored."""
    args: list[str] = []
    for key, value in rewards.items():
        if not key.startswith("--"):
            continue
        item = BY_KEY.get(key)
        if item is not None and item.kind == SWITCH:
            if value:
                args.append(key)
        elif item is not None and item.kind == WHOLE:
            args += [key, str(int(value))]
        else:
            args += [key, f"{value:g}" if isinstance(value, (int, float)) else str(value)]
    return args


def trainer_env(rewards: dict) -> dict[str, str]:
    """The environment variables the training workers read, each set only when it is on: KT_START_SHAPE (one of its two bonuses, the wait cost, a wall scale below 1 or a start slide pay; no endSection
    when it is 0, which makes the worker find the track's first corner itself), KT_LIFT_PENALTY, KT_FINISH_LEFTOVER, KT_SLIP_REWARD, KT_NITRO_BREAK, KT_GAUGE_WHEN_EMPTY (a switch: "1"), KT_WALL_STRETCHES (the stretch list as JSON)."""
    now = effective(rewards)
    env: dict[str, str] = {}
    gauge, nitro, wait, scale, slide, end = (now[f"{ENV_START_SHAPE}.{field}"] for field in ("gaugeM", "nitroM", "waitM", "wallScale", "slide", "endSection"))
    if gauge > 0 or nitro > 0 or wait > 0 or scale < 1 or slide > 0:
        env[ENV_START_SHAPE] = json.dumps({**({"endSection": end} if end > 0 else {}), "gaugeM": gauge, "nitroM": nitro, **({"waitM": wait} if wait > 0 else {}),
                                           **({"wallScale": scale} if scale < 1 else {}), **({"slide": slide} if slide > 0 else {})}, separators=(",", ":"))
    for name in (ENV_LIFT_PENALTY, ENV_FINISH_LEFTOVER, ENV_SLIP_REWARD, ENV_NITRO_BREAK):
        if now[name] > 0:
            env[name] = f"{now[name]:g}"
    if now[ENV_GAUGE_WHEN_EMPTY]:
        env[ENV_GAUGE_WHEN_EMPTY] = "1"
    if now[ENV_WALL_STRETCHES]:
        env[ENV_WALL_STRETCHES] = json.dumps(now[ENV_WALL_STRETCHES], separators=(",", ":"))
    return env
