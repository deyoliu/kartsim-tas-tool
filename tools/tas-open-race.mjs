// Opens a race on a TAS server before a page check loads the page (the page then opens what the server has), so a check
// can run on another track than the server's default. keys: a .frames.json path (5 or 6 values a frame).
import fs from 'node:fs';
import path from 'node:path';

export async function openRace(web, { track, vehicle = 1587, laps = 2, keys }) {
  const body = { track, vehicle: Number(vehicle), laps: Number(laps) };
  if (keys) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(keys), 'utf8'));
    body.inputs = (Array.isArray(raw) ? raw : raw.frames ?? raw.inputs).map(f => { const k = [...f]; while (k.length < 6) k.push(0); return k; });
  }
  const res = await fetch(`${web}/api/open`, { method: 'POST', headers: { 'content-type': 'application/json', origin: web }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`open ${track}: HTTP ${res.status} ${await res.text()}`);
}
