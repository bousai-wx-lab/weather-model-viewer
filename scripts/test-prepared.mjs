// Run with Node 22+. Synthetic inputs only, including the EC cadence boundary.
import assert from 'node:assert/strict';
import { pack } from './prepare-frames.mjs';
import { MISSING, totalSnowfall } from '../layers.js';
import { acceptPrepared, preparedPeriod, preparedTimes, previousPrepared, refreshPrevious, setPrepared, unpack } from '../prepared.js?v=previous';
import { expectedTimes } from '../forecast-models.js';
import { interpolateGrid, relativeHumidityPercent } from '../archive.js';

// Limit native samples first, without turning genuine gaps into saturation.
const rh = values => Float32Array.from(values, relativeHumidityPercent);
assert.deepEqual([...rh([0, 78, 100, 100.15, 105.45, -1, MISSING, Infinity, NaN])],
  [0, 78, 100, 100, 100, NaN, NaN, NaN, NaN]);
assert.deepEqual([...interpolateGrid(rh([100.8, 105.45, NaN]), rh([100.15, 94, 90]), 2 / 3)],
  [100, 96, NaN]);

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

// Read the last cell of a short range without accepting a different run,
// a shifted range, corrupted bytes or a fabricated middle hour.
const { pointBlock } = await import('../point-blocks.js');
const { deflateSync } = await import('node:zlib');
const { createHash } = await import('node:crypto');
const row = new Int16Array(12);
row[0] = 10130;
row[1] = -9;
new DataView(row.buffer).setFloat32(16, 3.25, true);
new DataView(row.buffer).setFloat32(20, 350, true);
const binary = deflateSync(Uint8Array.from([...row].map(x => x & 255).concat([...row].map(x => x >> 8))));
const digest = createHash('sha256').update(binary).digest('hex');
const spec = { version:1, key, run, snow:true, surface:{ cells:[7], levels:[], grid, hours:[3],
  sha:digest, parts:[[binary.length,digest]] } };
let action = 'shifted';
globalThis.fetch = async (url, init) => {
  if (url.pathname.endsWith('.json')) return Response.json(spec);
  const end = binary.length - 1;
  assert.equal(init.headers.Range, 'bytes=0-' + end);
  return new Response(action === 'damaged' ? Buffer.alloc(binary.length) : binary, { status:206,
    headers:{'Content-Range':'bytes '+(action === 'shifted' ? 1 : 0)+'-'+end+'/'+binary.length} });
};
const column = (cycle = run, point = [125,25]) => pointBlock(key, cycle, 'surface', grid, point, [], 6);
assert.equal(await column('2026-01-02T00:00Z'), undefined);
assert.equal(await column(run, [122,24]), undefined);
await assert.rejects(column(), /Unverified point range/);
action = 'damaged';
await assert.rejects(column(), /Wrong point range/);
action = 'ok';
const point = await column();
assert.equal(point.elevation,350);
assert.equal(point.complete,false);
assert.equal(point.rows[0].fields.temperature[2], MISSING);
assert.equal(point.rows[0].fields.temperature[3], -9);
assert.equal(point.rows[0].fields.snow_upper[3],3.25);
console.log('Point range and fallback checks passed.');

// The old cycle can arrive after the new one, but never changes its FT axis.
const warm = (cycle, hours) => {
  const axis = expectedTimes(key, cycle, false).slice(0, hours);
  const ref = { bytes: 2, sha: 'a'.repeat(64) };
  return {version:1, models:{ [key]:{ run:cycle, times:axis, frames:Object.fromEntries(
    axis.map(t => [t, {surface: ref, upper: ref, period: ref}])) } }};
};
setPrepared();
const current = warm('2026-01-01T06:00Z', 5);
acceptPrepared(key, { ...current, previousRun: run });
let incoming = warm('2025-12-31T18:00Z');
globalThis.fetch = async url => {
  assert.ok(url.pathname.endsWith('/prepared-ecmwf-previous.json'));
  return Response.json(incoming);
};
assert.equal(await refreshPrevious(key), undefined);
incoming = warm(run, 4);
assert.equal(await refreshPrevious(key), undefined);
incoming = warm(run);
assert.equal((await refreshPrevious(key)).run, run);
assert.equal(preparedTimes(key, run).length, 145);
assert.equal(preparedTimes(key, current.models[key].run).length, 5);
let requestedPath;
globalThis.fetch = async url => { requestedPath = url.pathname; return Response.json(spec); };
await (await import('../point-blocks.js')).columnIndex(key, run);
assert.ok(requestedPath.endsWith('/columns-ecmwf-previous.json'));
const complete = warm(current.models[key].run);
acceptPrepared(key, {...complete, previousRun:run});
assert.equal(previousPrepared(key).run, run);
acceptPrepared(key, complete);
assert.equal(previousPrepared(key), undefined);
assert.equal(preparedTimes(key, run), undefined);
assert.equal(preparedTimes(key, complete.models[key].run).length, 109);
console.log('Previous forecast selection and retirement checks passed.');
