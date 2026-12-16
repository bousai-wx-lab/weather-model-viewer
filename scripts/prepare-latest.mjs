// Build one model at a time in its own process. Never read another cycle to
// fill a missing hour. The publisher snapshots the atomic index between waves.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { endianness } from 'node:os';
import { join, resolve } from 'node:path';
import { installReader, saveFrame } from './prepare-frames.mjs';
import { regionalGsmSeed, regionalInputs, regionalSeries } from '../archive.js';

const [key, location, plan, phase] = process.argv.slice(2);
if (!['msm','gsm','ecmwf','gfs'].includes(key) || !['first','finish'].includes(phase)) throw new Error('Invalid build');
const directory = resolve(location);
const { run, times, complete, gsmCells } = JSON.parse(await readFile(plan, 'utf8')).models[key];
const name = join(directory, 'prepared-' + key + '.json');
const model = { run, times, frames: {} };
const inventory = { version: 1, models: { [key]: model } };
try {
  const earlier = JSON.parse(await readFile(name, 'utf8')).models[key];
  if (earlier.run === run) {
    if (earlier.times.some((t, i) => t !== times[i])) throw new Error('Forecast time regression');
    model.frames = earlier.frames;
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const upper = key !== 'ecmwf' || JSON.parse(await readFile(join(directory, 'ifs-upper.json'), 'utf8')).run === run;
const start = performance.now();
let bytes = 0, requests = 0;
function report(event, info = {}) {
  console.log(JSON.stringify({ key, event, seconds: Math.round((performance.now() - start) / 1000), requests, bytes, ...info }));
}
const lead = t => (Date.parse(t) - Date.parse(run)) / 3600000;
const queue = times.filter(end => !model.frames[end]?.[upper ? 'upper' : 'surface']);
const first = phase === 'first';
const gsmSeed = key === 'gsm' && !first && gsmCells !== undefined;
// Let short runs finish in the first deployment while long ones keep
// checkpointing. Include completed frames up to a time budget, not an FT cap.
const firstBudget = 45000;
if (!queue.length) process.exit(0);
installReader(directory);
const transport = globalThis.fetch;
let active = 0;
const waiting = [];
globalThis.fetch = async (input, options) => {
  if (new URL(input).protocol === 'file:') return transport(input, options);
  if (active >= 16) await new Promise(resolve => waiting.push(resolve));
  else active++;
  try {
    for (let attempt = 0; ; attempt++) {
      options?.signal?.throwIfAborted();
      const requestNumber = ++requests;
      try {
        const response = await transport(input, options);
        if (options?.method !== 'HEAD') bytes += Number(response.headers.get('content-length') || 0);
        if (requestNumber % 1000 === 0) report('transfer');
        if (response.status < 500 || attempt === 2) return response;
        await response.body?.cancel();
      } catch (error) {
        report('network', { cause: error.cause?.code || error.message });
        if (attempt === 2 || options?.signal?.aborted) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
};

report('begin', { run, hours: queue.length, upper });
let series;
if (gsmSeed) {
  const { points, readSeries } = await regionalGsmSeed(run, times, gsmCells);
  const buffer = Buffer.from(points.buffer);
  if (endianness() === 'BE') buffer.swap16();
  await writeFile(join(directory, 'point-input-gsm-' + run.slice(0, 13).replace(/\D/g, '') + '.bin'), buffer);
  series = readSeries;
} else if ((!first || key === 'gsm') && complete && key !== 'msm' && queue.length > 6) {
  // Prefer one regional extraction per variable. Newly arriving runs may
  // have spatial objects before a matching series; keep the spatial route.
  try {
    series = await regionalSeries(key, run, upper ? ['surface','upper'] : ['surface']);
  } catch {
    report('using-spatial');
  }
}
let next = 0, ready = 0, failed = 0, publishing = Promise.resolve();
async function work() {
  while (next < queue.length && failed < 4) {
    if (first && ready && performance.now() - start >= firstBudget) return;
    const end = queue[next++];
    let input;
    for (let i = 0; i < 2 && !input; i++) {
      try {
        const mode = gsmSeed ? 'gsm-seed' : upper ? 'map' : 'surface';
        const candidate = await regionalInputs(key, run, end, mode, i && !gsmSeed ? undefined : series);
        const ground = ['pressure', 'temperature', 'humidity', 'u', 'v'];
        if (key !== 'gfs' || end !== run) ground.push('cloud_total');
        if (end !== run) ground.push('rain');
        if (end !== run && upper) ground.push('snow_upper', 'precipitation_phase');
        const air = ['upper_temperature_850', 'upper_temperature_700', 'upper_temperature_500',
          'u_850', 'v_850', 'upper_humidity_850', 'height_500', 'u_500', 'v_500'];
        if (ground.some(field => !candidate.ground[field]) || (upper && air.some(field => !candidate.air[field]))) {
          throw new Error('Incomplete map frame');
        }
        input = candidate;
      } catch (error) {
        if (i) {
          failed++;
          report('unavailable', { ft: lead(end) });
        }
      }
    }
    if (!input) continue;
    const current = { version: 1, models: {} };
    await saveFrame(directory, current, input);
    publishing = publishing.then(async () => {
      model.frames[end] = current.models[key].frames[end];
      await writeFile(name + '.next', JSON.stringify(inventory) + '\n');
      await rename(name + '.next', name);
      ready++;
      if (ready === 1 || ready % 25 === 0) report('frame', { ready, ft: lead(end) });
    });
    await publishing;
  }
}
await Promise.all(Array.from({ length: 3 }, work));
report('maps', { ready, failed, total: Object.keys(model.frames).length });
if (failed) process.exitCode = 1;
