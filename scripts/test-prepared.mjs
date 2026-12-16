// Run with Node 22+. Synthetic inputs only, including the EC cadence boundary.
import assert from 'node:assert/strict';
import { pack } from './prepare-frames.mjs';
import { layerFile, loadElement, loadRainSeries, MISSING, placeNumber, reading, snowfall, totalSnowfall } from '../layers.js';
import { acceptPrepared, dailyRuns, preparedPeriod, preparedSurface, preparedTimes, previousPrepared, readForecast, refreshDaily, refreshPrepared, refreshPrevious, setPrepared, unpack, upperSnowPeriod } from '../prepared.js?v=snow-totals-1';
import { dataDirectory, EXTERNAL_MODELS, expectedTimes, nativeForecastHours } from '../forecast-models.js';
import { dailyForecast, interpolateGrid, latestSourceRun, relativeHumidityPercent } from '../archive.js';
import { WeatherMap } from '../map.js';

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
  assert.ok(url.pathname.includes('/ecmwf-data/data/prepared-'));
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

// Upper-air snowfall is already an amount per step, even across a cadence
// change. Warm cells add zero, while missing estimates persist per cell.
{
  const warm = snowfall(10, 2);
  const first = Float32Array.of(2, warm, 0, MISSING, 3, 0, NaN, .02);
  const second = Float32Array.of(3.5, 1, warm, 2, MISSING, 0, 1, .02);
  for (const [i, end] of times.slice(1).entries()) {
    const { ref, payload } = pack({ key, grid, run, end, ground: { rain, snow_upper: [first, second][i] } }, 'surface');
    frames[end].surface = ref;
    payloads.set(ref.sha, payload);
  }
  const upper = upperSnowPeriod(key, { run, grid }, times, () => assert.fail('Expected a prepared surface'));
  await assert.rejects(upper.total(0, 2, AbortSignal.abort()), { name: 'AbortError' });
  const summed = await upper.total(0, 2, signal);
  assert.deepEqual(summed, Float32Array.of(5.5, 1, 0, MISSING, MISSING, 0, MISSING, .04));
  assert.equal(reading('snow_upper_total', { snow_upper_total: summed }, { index: 0 }).label, '0.55 cm');
  assert.equal(reading('snow_upper_total', { snow_upper_total: summed }, { index: 7 }).label, '<0.01 cm');
  assert.equal((await upper.total(1, 2, signal))[0], 3.5);
  assert.equal(reads, 5);
  for (const [model, hours] of [['msm', [0, 1, 2]], ['gsm', [0, 6, 12]], ['ecmwf', [141, 144, 150]], ['gfs', [119, 120, 123]]]) {
    const list = hours.map(h => new Date(Date.parse(run) + h * 3600000).toISOString().slice(0, 16) + 'Z');
    const calls = [];
    const source = (k, cycle, end) => {
      calls.push([k, cycle, end]);
      return { grid, snow_upper: end === list[1] ? first : second };
    };
    const sum = axis => upperSnowPeriod(model, { run, grid }, axis, source);
    assert.deepEqual(await sum(list).total(0, 2, signal), summed);
    await assert.rejects(sum([list[0], list[2]]).total(0, 1, signal), /選択した期間/);
    assert.deepEqual(calls, list.slice(1).map(end => [model, run, end]));
  }
  const unavailable = upperSnowPeriod('msm', { run, grid }, [run, '2026-01-01T01:00Z'], () => ({ grid, rain }));
  await assert.rejects(unavailable.total(0, 1, signal), /積算に必要な/);
  console.log('Upper-air snow totals, missing cells and four-model intervals passed.');
}

// A label uses the selected map grid and level, without holding the last
// forecast while a replacement frame or accumulation is being loaded.
{
  const map = Object.create(WeatherMap.prototype);
  map.draw = () => {};
  const point = [123, 24];
  const snow = { element: 'snow_upper_total', grid, fields: { snow_upper_total: Float32Array.of(0, 7.5, MISSING) } };
  const air = { element: 'upper_temperature', level: 850, grid, fields: { upper_temperature: Int16Array.of(0, -52) } };
  map.setPlaceValues([{ element: snow.element }, { element: air.element, level: 850 }]);
  map.setLayers([{ ...air, level: 500 }, snow, air, { ...air, kind: 'cold-isotherms' }]);
  assert.deepEqual(map.placeValueLayers().map(v => v.layer), [snow, air]);
  assert.equal(map.pointLabel(snow, point), '0.75 cm');
  assert.equal(map.pointLabel(snow, [122, 24]), '0.00 cm');
  assert.equal(map.pointLabel(snow, [124, 24]), undefined);
  assert.equal(map.pointLabel(snow, [135, 35]), undefined);
  assert.equal(map.pointLabel(air, point), '-5.2 ℃');
  assert.deepEqual([61.21, 21.36, 1.15, -1.15, -0.04, 1023.45, NaN].map(placeNumber),
    ['61.2', '21.4', '1.2', '-1.2', '0.0', '1023.5', '']);
  assert.equal(map.placeReading(snow, point).text, '0.8');
  assert.equal(map.placeReading(snow, [122, 24]).text, '0.0');
  assert.equal(map.placeReading(snow, [124, 24]), undefined);
  assert.equal(map.placeReading(air, point).text, '-5.2');
  const wind = { element: 'wind', grid, fields: { u: [0, 30], v: [0, 40] } };
  assert.equal(map.placeReading(wind, point).text, '5.0');
  assert.equal(map.placeReading({ ...wind, level: 300 }, point).text, '9.7');
  const mixed = { element: 'rain_snow_upper', grid, fields: { rain: [10, 10], snow_upper: [0, 7.5] } };
  assert.deepEqual(map.placeReading(mixed, point), { text: '0.8', snow: true });
  assert.deepEqual(map.placeReading(mixed, [122, 24]), { text: '1.0', snow: false });
  const phase = { element: 'precipitation_phase', grid, fields: { precipitation_phase: [0, 3] } };
  assert.equal(map.placeReading(phase, [122, 24]).text, '0.0');
  assert.equal(map.placeReading(phase, point).text, '3.0');
  map.setLayers([air]);
  assert.deepEqual(map.placeValueLayers().map(v => v.row), [1]);
  map.setLayers([{ ...air, level: 500 }]);
  assert.equal(map.placeValueLayers().length, 0);
  map.setLayers([{ ...snow, fields: { snow_upper_total: Float32Array.of(0, 12.5) } }]);
  assert.equal(map.pointLabel(map.placeValueLayers()[0].layer, point), '1.25 cm');
  map.setPlaceValues([]);
  assert.equal(map.placeValueLayers().length, 0);
}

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
  assert.ok(url.pathname.includes('/ecmwf-data/data/columns-'));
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
  assert.ok(url.pathname.endsWith('/ecmwf-data/data/prepared-ecmwf-previous.json'));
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
assert.ok(requestedPath.endsWith('/ecmwf-data/data/columns-ecmwf-previous.json'));
const complete = warm(current.models[key].run);
acceptPrepared(key, {...complete, previousRun:run});
assert.equal(previousPrepared(key).run, run);
acceptPrepared(key, complete);
assert.equal(previousPrepared(key), undefined);
assert.equal(preparedTimes(key, run), undefined);
assert.equal(preparedTimes(key, complete.models[key].run).length, 109);
console.log('Previous forecast selection and retirement checks passed.');

// A model's data site is independent of the live and previous options. A cold
// menu reads no per-run assets. A damaged manifest must not install half a run.
const cycle = '2025-12-31T18:00Z';
const packet = warm(cycle);
const packed = pack({ key, run:cycle, end:cycle, grid, ground:{ temperature } }, 'surface');
packet.models[key].frames[cycle].surface = packed.ref;
const native = nativeForecastHours(key,cycle,false);
const pressure = new Int16Array(native.length*10+2);
pressure[0] = 10100;
const bytes = deflateSync(Uint8Array.from([...pressure].map(x => x & 255).concat([...pressure].map(x => x >> 8))));
const sha = data => createHash('sha256').update(data).digest('hex');
const part = { cells:[0], levels:[], grid:EXTERNAL_MODELS[key].surface.grid, hours:native,
  sha:sha(bytes), parts:[[bytes.length,sha(bytes)]] };
const cols = {version:1, key, run:cycle, precision:'point', snow:true, surface:part,
  upper:{ ...part, grid:EXTERNAL_MODELS[key].upper.grid, hours:nativeForecastHours(key,cycle,true),
    levels:EXTERNAL_MODELS[key].upper.levels.filter(p=>p>=100) }};
const ref = {run:cycle,maps:sha(JSON.stringify(packet)),columns:sha(JSON.stringify(cols))};
let hits = [], changed = true, runs = [ref];
const expandedRuns = (count, step) => Array.from({length:count}, (_, i) => {
  const run = new Date(Date.parse(cycle) + (count - 1 - i) * step * 3600000).toISOString().slice(0,16) + 'Z';
  return run === cycle ? ref : {run, maps:sha('maps-' + run), columns:sha('columns-' + run)};
});
globalThis.fetch = async (url, init) => {
  hits.push(url.pathname);
  assert.ok(url.pathname.includes('/ecmwf-data/'));
  if (url.pathname.endsWith('/runs.json')) return Response.json({version:1,key,runs});
  if (url.pathname.endsWith('/data/prepared-'+ref.maps+'.json')) return Response.json(packet);
  if (url.pathname.endsWith('/data/columns-'+ref.columns+'.json')) return Response.json(changed ? spec : cols);
  if (url.pathname.endsWith('/data/prepared-'+packed.ref.sha+'.bin')) return new Response(packed.payload);
  assert.ok(url.pathname.endsWith('/data/columns-'+part.sha+'.bin'));
  assert.equal(init.headers.Range,'bytes=0-'+(bytes.length-1));
  return new Response(bytes, { status:206, headers:{'Content-Range':'bytes 0-'+(bytes.length-1)+'/'+bytes.length} });
};
await refreshDaily(key);
assert.deepEqual(dailyRuns(key),[cycle]);
assert.equal(hits.length,1);
// The oldest option still opens by its own hashes, with no eager downloads.
runs = expandedRuns(512, 6);
await refreshDaily(key);
assert.deepEqual(dailyRuns(key),runs.map(item => item.run));
assert.equal(hits.length,2);
await assert.rejects(dailyForecast(key,cycle), /Wrong forecast index/);
assert.equal(preparedTimes(key,cycle),undefined);
changed = false;
await dailyForecast(key, cycle);
assert.equal(preparedTimes(key,cycle).length,native.length);
assert.equal(preparedTimes(key,complete.models[key].run).length,109);
assert.deepEqual((await preparedSurface(key,cycle,cycle,grid)).temperature,temperature);
const localPoint = await pointBlock(key,cycle,'surface',part.grid,[122,24],[],144);
assert.ok(localPoint.complete);
assert.equal(localPoint.rows[0].fields.pressure[0],10100);
// A live index for the same run can have a different verified grid.
const second = packet.models[key].times[1];
const backup = pack({key, run:cycle, end:second, grid, ground:{temperature}}, 'surface');
const old = warm(cycle);
old.models[key].frames[second].surface = backup.ref;
acceptPrepared(key, {...complete, previousRun:cycle});
globalThis.fetch = async () => Response.json(old);
await refreshPrevious(key);
const paths = [];
globalThis.fetch = async url => {
  paths.push(url.pathname);
  assert.ok(url.pathname.includes('/ecmwf-data/data/'));
  return url.pathname.endsWith('/prepared-'+backup.ref.sha+'.bin') ? new Response(backup.payload) : new Response(null, {status:404});
};
assert.deepEqual((await preparedSurface(key,cycle,second,grid)).temperature,temperature);
assert.equal(paths.length,2);
assert.ok(paths[0] !== paths[1] && paths[1].endsWith('/ecmwf-data/data/prepared-'+backup.ref.sha+'.bin'));
acceptPrepared(key, complete);
// Reject broken catalogs without retiring a previously verified selection.
for (const bad of [[], expandedRuns(513, 6), [ref, ref]]) {
  globalThis.fetch = async () => Response.json({version:1,key,runs:bad});
  await assert.rejects(refreshDaily(key), /Invalid daily forecast/);
}
const rawList = JSON.stringify({version:1,key,runs:[runs[0]]});
globalThis.fetch = async () => new Response(rawList.padEnd(128001));
await assert.rejects(refreshDaily(key), /Oversized forecast index/);
assert.equal(dailyRuns(key).length,512);
assert.equal(preparedTimes(key,cycle).length,native.length);
// A smaller valid catalog can retire the old option without touching the live index.
globalThis.fetch = async () => new Response(rawList.padEnd(128000));
await refreshDaily(key);
assert.deepEqual(dailyRuns(key),[runs[0].run]);
assert.equal(preparedTimes(key,cycle),undefined);
assert.equal(preparedTimes(key,complete.models[key].run).length,109);
for (const name of ['msm','gsm','gfs']) {
  const list = expandedRuns(9, name === 'msm' ? 3 : 6);
  globalThis.fetch = async () => Response.json({version:1,key:name,runs:list});
  await refreshDaily(name);
  assert.deepEqual(dailyRuns(name),list.map(item => item.run));
}
console.log('Daily forecast list, independent map and point routes, hash checks and retirement passed.');

// Model-specific indexes must work independently, even when a sibling fails.
assert.throws(() => dataDirectory('other'), /Invalid forecast model/);
for (const name of ['msm', 'gsm', 'ecmwf', 'gfs']) {
  globalThis.fetch = async url => {
    assert.ok(url.pathname.endsWith('/' + name + '-data/data/prepared-' + name + '.json'));
    return new Response(null, { status: 404 });
  };
  assert.equal(await refreshPrepared(name), undefined);
}
globalThis.fetch = async url => {
  assert.ok(url.pathname.endsWith('/ecmwf-data/data/ifs-upper.json'));
  return new Response(null, { status: 404 });
};
assert.deepEqual(await latestSourceRun('ecmwf'), {});
const sample = {run, grid, frames: [{end: run}]};
const msm = {schema: 4, models: {msm: sample}, history: {msm: []}, upper: {msm: [sample]}};
globalThis.fetch = async url => {
  if (url.pathname.endsWith('/msm-data/data/forecast.json')) return Response.json(msm);
  assert.ok(url.pathname.endsWith('/gsm-data/data/forecast.json'));
  return new Response(null, { status: 503 });
};
const [msmResult, gsmResult] = await Promise.allSettled([readForecast('msm'), readForecast('gsm')]);
assert.deepEqual(msmResult.value, {model: sample, history: [], upper: [sample]});
assert.equal(gsmResult.status, 'rejected');
globalThis.fetch = async () => Response.json(msm);
await assert.rejects(readForecast('gsm'), /Mismatched forecast model/);
const layerRef = {sha256:'f'.repeat(64), bytes:1};
const nativeModel = {...sample, layers:layerRef, levels:{850:layerRef}, rain_series:layerRef, pw_series:layerRef};
for (const [prefix, request] of [
  ['layers-', () => layerFile(nativeModel, 'gsm')],
  ['upper-', () => layerFile(nativeModel, 'gsm', 850)],
  ['rain-series-', () => loadRainSeries(nativeModel, 'gsm')],
  ['pw-series-', () => loadElement(nativeModel, 'gsm', undefined, 'pw')],
]) {
  globalThis.fetch = async url => {
    assert.ok(url.pathname.endsWith('/gsm-data/data/' + prefix + layerRef.sha256 + '.json'));
    return new Response(null, { status: 404 });
  };
  await assert.rejects(request(), /Layer fetch failed/);
}
console.log('Independent live indexes, JMA layers and ECMWF upper-air routes passed.');
