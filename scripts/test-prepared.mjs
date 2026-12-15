// Run with Node 22+. Synthetic inputs only, including the EC cadence boundary.
import assert from 'node:assert/strict';
import { pack } from './prepare-frames.mjs';
import { MISSING, totalSnowfall } from '../layers.js';
import { preparedPeriod, setPrepared, unpack } from '../prepared.js';

const run = '2026-01-01T00:00Z';
const key = 'ecmwf';
const grid = [122, 24, 1, 1, 4, 2];
const times = ['2026-01-04T17:00Z', '2026-01-04T18:00Z', '2026-01-04T21:00Z'];
const rain = Int16Array.of(10, 0, MISSING, MISSING, 0, 11, 12, 32767);
const temperature = Int16Array.of(-4, -1, 21, -20, MISSING, 19, 20, MISSING);
const frames = {};
const payloads = new Map();
const kind = 'period';
for (const end of times.slice(1)) {
  const { ref, payload } = pack({ key, grid, run, end, ground: { rain, temperature } }, kind);
  frames[end] = { period: ref };
  payloads.set(ref.sha, payload);
  const meta = { key, run, end, grid, kind };
  assert.deepEqual((await unpack(payload, ref, meta)).rain, rain);
  await assert.rejects(unpack(payload, ref, { ...meta, end: run }), /selection/);
  await assert.rejects(unpack(payload, ref, { ...meta, grid: [122, 24, 1, 1, 2, 4] }), /selection/);
}
setPrepared({ version: 1, models: { [key]: { run, frames } } });
let reads = 0;
globalThis.fetch = async url => {
  reads++;
  const sha = url.pathname.match(/prepared-([a-f0-9]{64})\.bin$/)[1];
  return new Response(payloads.get(sha) ?? payloads.values().next().value);
};
const fallback = { total: () => 'source' };
const requested = (list = times, base = run) =>
  preparedPeriod(key, { run: base, grid }, list, 'snow_total', fallback);
const signal = new AbortController().signal;
const period = requested();
assert.equal(await requested([times[0], times[2]]).total(0, 1, signal), 'source');
assert.equal(await requested(times, '2025-12-31T12:00Z').total(0, 2, signal), 'source');
await assert.rejects(period.total(0, 2, AbortSignal.abort()), { name: 'AbortError' });
assert.equal(reads, 0);
const expected = new Float64Array(rain.length);
for (let step = 1; step < times.length; step++) {
  totalSnowfall({ rain, temperature, times: times.slice(0, 2), gridSize: rain.length }, 0, 1, expected);
}
assert.deepEqual(await period.total(0, 2, signal), Float32Array.from(expected));
assert.equal(reads, 2);
const last = frames[times[2]];
const saved = last.period;
delete last.period;
assert.equal(await period.total(0, 2, signal), 'source');
assert.equal(reads, 2);
last.period = { ...saved, sha: '0'.repeat(64) };
assert.equal(await period.total(0, 2, signal), 'source');
assert.equal(reads, 3);
console.log('Prepared grid, native cadence, snow, cancellation and fallback checks passed.');
