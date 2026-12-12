"""Lower-bound 2-lap times on village_R01 from the computed lines.

(a) 305 km/h cap, no corner limit: instant top speed, and standing start with the
    small-boost thrust (x2.18) from t=0 (start booster ignored -> slightly pessimistic
    for the first ~1 s, optimistic everywhere else).
(b) same thrust, plus grip cornering limit from probe.mjs: velocity turn rate w(v)
    measured at mean speeds 147..255 km/h, extrapolated two ways above 255 km/h:
    optimistic (lateral accel held at 17.9 m/s^2) and fitted (w ~ v^-4.86).
    Line family: shortest-line lateral offsets Gaussian-smoothed (sigma 0..150 m),
    clipped to the corridor; best time reported.
Acceleration: a = (2304*mult - 3v - 0.663v^2)/k, k = 99.5 fitted from the
throttle-only run (probe.mjs). Braking/lift decel capped at 30 m/s^2 (drift loss
measured ~27 m/s^2 at 280 km/h).
"""
import json, sys
import numpy as np

K, F0, CAP = 99.5, 2304.0, 305 / 3.6
MULT = 2.18
DECEL = 30.0
VW = np.array([40.8, 48.3, 55.4, 61.9, 67.5, 70.8])        # m/s mean speed in probe
WW = np.array([1.204, 0.946, 0.708, 0.486, 0.326, 0.253])  # rad/s velocity turn rate

def omega(v, mode):
    w = np.interp(v, VW, WW)
    hi = v > VW[-1]
    if mode == 'optimistic': w[hi] = 17.9 / v[hi]
    else: w[hi] = WW[-1] * (v[hi] / VW[-1]) ** -4.86
    return w

def accel(v, mult=MULT):
    return (F0 * mult - 3 * v - 0.663 * v * v) / K

def vlimit(kappa, mode):
    grid = np.linspace(1, CAP, 2000)
    cap_k = omega(grid, mode) / grid           # max curvature at each speed, decreasing
    # largest v with cap_k(v) >= kappa
    out = np.empty_like(kappa)
    for i, k in enumerate(kappa):
        ok = cap_k >= k
        out[i] = grid[ok][-1] if ok.any() else grid[0]
    return out

def profile_time(ds, vmax, v0=0.0):
    n = len(ds); v = np.minimum(vmax, CAP).copy()
    # forward pass
    v[0] = min(v0, v[0])
    for i in range(1, n):
        vi = v[i - 1]
        v[i] = min(v[i], np.sqrt(max(vi * vi + 2 * accel(np.array([vi]))[0] * ds[i - 1], 0)))
    # backward pass
    for i in range(n - 2, -1, -1):
        v[i] = min(v[i], np.sqrt(v[i + 1] ** 2 + 2 * DECEL * ds[i]))
    vm = np.maximum((v[:-1] + v[1:]) / 2, 0.1)
    return (ds[:-1] / vm).sum(), v

def resample(P, step=1.0):
    seg = np.linalg.norm(np.diff(P, axis=0), axis=1)
    s = np.concatenate([[0], np.cumsum(seg)])
    t = np.arange(0, s[-1], step)
    return np.stack([np.interp(t, s, P[:, 0]), np.interp(t, s, P[:, 1])], 1)

def curvature(P, h=3):
    a, b, c = P[:-2 * h], P[h:-h], P[2 * h:]
    ab = np.linalg.norm(b - a, axis=1); bc = np.linalg.norm(c - b, axis=1); ca = np.linalg.norm(a - c, axis=1)
    cr = (b - a)[:, 0] * (c - a)[:, 1] - (b - a)[:, 1] * (c - a)[:, 0]
    k = np.abs(2 * cr / np.maximum(ab * bc * ca, 1e-9))
    return np.concatenate([np.full(h, k[0]), k, np.full(h, k[-1])])

if __name__ == '__main__':
    D = json.load(open(sys.argv[1] if len(sys.argv) > 1 else 'lines_m1.5.json'))
    k3 = D['k3']
    race = np.array(D['race']); Lp = np.array(D['L']); Rp = np.array(D['R']); n = len(Lp)
    dist = np.linalg.norm(np.diff(race, axis=0), axis=1).sum() * k3
    print(f'shortest 2-lap race line {dist:.1f} m (3D)')
    print(f'(a) instant 305 km/h whole way: {dist / CAP:.2f} s')
    P = resample(race); ds = np.full(len(P), 1.0 * k3)
    t, v = profile_time(ds, np.full(len(P), CAP))
    print(f'(a) standing start, thrust x{MULT} from t=0, cap 305, no corner limit: {t:.2f} s')
    t2, _ = profile_time(ds, np.full(len(P), CAP));
    # 90 s needs this average:
    print(f'    90.00 s needs avg {dist / 90 * 3.6:.1f} km/h; 92.30 s reference implies {dist / 92.3 * 3.6:.1f} km/h on this line (its real line is longer)')
    # lateral offset of the race line at each portal (2 laps of portals)
    portals = [(Rp[i], Lp[i]) for i in list(range(n)) * 2] + [(Rp[0], Lp[0])]
    # find crossing parameter t in [0,1] (R->L) of the race polyline with each portal, in order
    tt = []; j = 0
    for (a, b) in portals:
        d = b - a; found = None
        for jj in range(j, min(j + 400, len(race) - 1)):
            p, q = race[jj], race[jj + 1]; e = q - p
            den = d[0] * e[1] - d[1] * e[0]
            if abs(den) < 1e-12: continue
            wv = p - a
            tp = (wv[0] * e[1] - wv[1] * e[0]) / den; u = (wv[0] * d[1] - wv[1] * d[0]) / den
            if -1e-6 <= u <= 1 + 1e-6 and -0.01 <= tp <= 1.01: found = (jj, tp); break
        if found is None: tt.append(tt[-1] if tt else 0.5)
        else: j = found[0]; tt.append(min(max(found[1], 0), 1))
    tt = np.array(tt)
    A = np.array([p[0] for p in portals]); B = np.array([p[1] for p in portals])
    for mode in ('optimistic', 'fitted'):
        best = None
        for sigma_m in (0, 10, 20, 40, 60, 90, 120, 150):
            sig = sigma_m / 2.0  # portals ~2 m apart
            if sig > 0:
                x = np.arange(-int(4 * sig), int(4 * sig) + 1); g = np.exp(-x * x / (2 * sig * sig)); g /= g.sum()
                ts = np.convolve(np.pad(tt, len(x)//2, mode='edge'), g, mode='valid')
            else: ts = tt
            ts = np.clip(ts, 0, 1)
            line = A + ts[:, None] * (B - A); line[0] = race[0]
            Pl = resample(line); dsl = np.full(len(Pl), 1.0 * k3)
            kap = curvature(Pl)
            vmax = vlimit(kap, mode)
            T, vv = profile_time(dsl, vmax)
            L_ = (len(Pl) - 1) * k3
            if best is None or T < best[0]: best = (T, sigma_m, L_, vv.mean() * 3.6, (vv < 250 / 3.6).mean())
            print(f'  (b-{mode}) sigma {sigma_m:3d} m: line {L_:.0f} m, time {T:.2f} s')
        print(f'(b-{mode}) best {best[0]:.2f} s at sigma {best[1]} m, line {best[2]:.0f} m, mean v {best[3]:.0f} km/h, share<250km/h {best[4]:.2f}')
