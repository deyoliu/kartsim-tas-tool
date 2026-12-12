// Print the physics tuning that matters for driving technique, per kart, as the race assembles it.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/kart-tuning.mjs 1587 1564 1634 1621
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const lab = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
registerGameVehicles(VEHICLES);

const FIELDS = [
  'driftTrigTime', 'driftTrigFactor', 'driftBoostTick', 'driftBoostMulAccelFactor', 'driftMaxGauge', 'driftGaugeFactor',
  'driftGaugeReset', 'driftGaguePreservePercent', 'normalBoosterTime', 'teamBoosterTime', 'boostAccelFactor',
  'dualBoosterEnabled', 'dualBoosterTickMin', 'dualBoosterTickMax', 'dualTransLowSpeed',
  'chargerEnabled', 'chargerSystemBoosterUseCount', 'chargerSystemUseTime',
  'instAccelGaugeLength', 'instAccelGaugeMinUsable', 'instAccelFactor', 'chargeInstAccelGaugeByGrip',
  'chargeInstAccelGaugeByBoost', 'chargeInstAccelGaugeByBoostAdded', 'chargeInstAccelGaugeByWall', 'autoChargeLowSpeed',
  'startBoosterTimeSpeed', 'startForwardAccelSpeed', 'forwardAccelForce', 'maxSpeed', 'steerConstraint', 'driftEscapeForce',
  'cornerDrawFactor', 'dualMulAccelFactor', 'chargeBoostBySpeed', 'chargeBoostBySpeedAdded', 'speedSlotCapacity',
  'driftSlipFactor', 'forwardAccel', 'instAccelGaugeCooldownTime', 'wallCollGaugeMaxVelLoss', 'transAccelFactor',
];
const ids = process.argv.slice(2).map(Number);
const rows = {};
for (const vehicle of ids) {
  const env = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: vehicle, laps: 2 }));
  env.reset(0);
  const t = env.vehicle.tuning;
  rows[vehicle] = Object.fromEntries([...new Set(FIELDS)].map(k => [k, t[k]]));
}
process.stdout.write(JSON.stringify(rows, null, 1) + '\n');
process.exit(0);
