"""Exact shortest path (funnel algorithm) and min-curvature line (active-set QP)
through the measured village_R01 corridor. 2D in xz; 3D factor from centre line.

usage: python paths2.py [margin_m]   (reads track.json, writes lines_m<margin>.json)
"""
import json, sys
import numpy as np

MARGIN = float(sys.argv[1]) if len(sys.argv) > 1 else 1.5
d = json.load(open('track.json'))
S = d['samples']
C = np.array([[s['x'], s['z']] for s in S])
Y = np.array([s['y'] for s in S])
N = np.array([[s['nx'], s['nz']] for s in S])
hi = np.maximum(np.array([min(s['wl'], s['gl'] + 0.5) for s in S]) - MARGIN, 0)
lo = -np.maximum(np.array([min(s['wr'], s['gr'] + 0.5) for s in S]) - MARGIN, 0)
n = len(C)
F = np.roll(C, -1, 0) - np.roll(C, 1, 0)
side = np.sign(F[:, 0] * N[:, 1] - F[:, 1] * N[:, 0]).mean()  # +1: N points left of travel
L = C + (hi if side > 0 else lo)[:, None] * N
R = C + (lo if side > 0 else hi)[:, None] * N

def seg_t(a, b, c, e):
    d = b - a; f = e - c; den = d[0] * f[1] - d[1] * f[0]
    if abs(den) < 1e-12: return None
    w = c - a
    t = (w[0] * f[1] - w[1] * f[0]) / den; u = (w[0] * d[1] - w[1] * d[0]) / den
    return t if (0 <= t <= 1 and 0 <= u <= 1) else None
# Clip portals so neighbours (within +-40 samples, ~80 m) never cross: at an inside
# corner a lateral ray runs down the next leg of road and finds no wall.
for _ in range(3):
    for i in range(n):
        for j in range(i - 40, i + 41):
            j %= n
            if j == i: continue
            t = seg_t(C[i], L[i], R[j], L[j])
            if t is not None and t > 1e-3: L[i] = C[i] + (L[i] - C[i]) * t * 0.999
            t = seg_t(C[i], R[i], R[j], L[j])
            if t is not None and t > 1e-3: R[i] = C[i] + (R[i] - C[i]) * t * 0.999

def cross(o, a, b):
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

def funnel(start, end, portals):
    """Simple stupid funnel: portals = list of (left, right); returns path vertices."""
    portals = [(start, start)] + portals + [(end, end)]
    path = [start]
    apex = left = right = start
    ai = li = ri = 0
    i = 1
    while i < len(portals):
        pl, pr = portals[i]
        if cross(apex, right, pr) >= 0:  # tighten right
            if (apex == right).all() or cross(apex, left, pr) < 0:
                right, ri = pr, i
            else:
                path.append(left); apex, ai = left, li
                left = right = apex; li = ri = ai; i = ai + 1; continue
        if cross(apex, left, pl) <= 0:  # tighten left
            if (apex == left).all() or cross(apex, right, pl) > 0:
                left, li = pl, i
            else:
                path.append(right); apex, ai = right, ri
                left = right = apex; li = ri = ai; i = ai + 1; continue
        i += 1
    path.append(end)
    return np.array(path)

def plen(P):
    return np.linalg.norm(np.diff(P, axis=0), axis=1).sum()

def best_end(start, portals, k0):
    """End free on portal k0 (finish gate side to side): scan."""
    best = None
    for f in np.linspace(0, 1, 41):
        e = R[k0] + f * (L[k0] - R[k0])
        P = funnel(start, e, portals)
        if best is None or plen(P) < plen(best): best = P
    return best

three_d = None
if __name__ == '__main__':
    seg2 = np.linalg.norm(np.diff(np.vstack([C, C[:1]]), axis=0), axis=1)
    seg3 = np.sqrt(seg2 ** 2 + np.diff(np.append(Y, Y[0])) ** 2)
    k3 = seg3.sum() / seg2.sum()
    lap_portals = [(L[i], R[i]) for i in range(1, n)]
    # closed lap: scan the point where the line crosses portal 0
    best = None
    for f in np.linspace(0, 1, 41):
        p0 = R[0] + f * (L[0] - R[0])
        P = funnel(p0, p0, lap_portals)
        if best is None or plen(P) < plen(best[1]): best = (f, P)
    lap2d = plen(best[1])
    # race: fixed start (start pose = sample 0, offset 0), 2 laps, end anywhere on portal 0
    start = C[0].copy()
    race = best_end(start, lap_portals + [(L[0], R[0])] + lap_portals, 0)
    race2d = plen(race)
    print(f'margin {MARGIN} m | centre lap 2D {seg2.sum():.1f} 3D {seg3.sum():.1f} (3D/2D {k3:.4f})')
    print(f'shortest closed lap: 2D {lap2d:.1f} m, ~3D {lap2d * k3:.1f} m, vertices {len(best[1])}')
    print(f'shortest 2-lap race from start pose: 2D {race2d:.1f} m, ~3D {race2d * k3:.1f} m')
    json.dump({'margin': MARGIN, 'k3': k3, 'lap': best[1].tolist(), 'race': race.tolist(),
               'L': L.tolist(), 'R': R.tolist()}, open(f'lines_m{MARGIN}.json', 'w'))
