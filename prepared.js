// Run-specific Pages assets. An uncovered selection uses the source reader.
// Never substitute a different initialization or a nearby FT.
import { MISSING, addUpperSnowfall, equivalentPotentialTemperature, relativeVorticity, snowGrid, totalPrecipitation, totalSnowfall } from './layers.js?v=snow-totals-1';
import { dataDirectory, expectedTimes, mixedCadence } from './forecast-models.js?v=model-sites-1';

const pending = new Map();
const refreshing = new Map();
const previousTargets = new Map();
const retained = new Map();
const daily = new Map();
const digest = /^[a-f0-9]{64}$/;
const hour = 3600000;
let inventory = {};
export function setPrepared(data) {
  inventory = data?.version === 1 ? data.models : {};
  previousTargets.clear();
  retained.clear();
  daily.clear();
}

function validRef(ref) {
  return ref && typeof ref.sha === 'string' && digest.test(ref.sha) && Number.isSafeInteger(ref.bytes) &&
    ref.bytes > 0 && ref.bytes < 16000000;
}

function validModel(key, data) {
  const next = data?.version === 1 && data.models?.[key];
  const { run, times, frames } = next ?? {};
  if (!/^\d{4}-\d\d-\d\dT\d\d:00Z$/.test(run) || !Number.isFinite(Date.parse(run)) ||
      new Date(run).getUTCHours() % (key === 'msm' ? 3 : 6) ||
      !Array.isArray(times) || times[0] !== run || times.length > 400 || !frames) return;
  const expected = mixedCadence(key) ? expectedTimes(key, run, false) : null;
  if (!times.every((time, i) => expected ? time === expected[i] :
    time === new Date(Date.parse(run) + i * hour * (key === 'msm' ? 1 : 6)).toISOString().slice(0, 16) + 'Z')) return;
  const steps = Object.entries(frames);
  if (!steps.length || !steps.every(([end, frame]) => times.includes(end) && validRef(frame?.surface) &&
    (end === run || validRef(frame.period)) && (!frame.upper || validRef(frame.upper)))) return;
  return next;
}

function fullModel(key, { run, times, frames }) {
  const long = new Date(run).getUTCHours() % 12 === 0;
  const count = mixedCadence(key) ? expectedTimes(key, run, false).length :
    key === 'msm' ? (long ? 79 : 40) : (long ? 45 : 23);
  return times.length === count && times.every(t => frames[t]?.upper);
}

export function acceptPrepared(key, data) {
  const next = validModel(key, data);
  const previous = inventory[key];
  if (!next || next.run < previous?.run) return;
  const { run, times, frames } = next;
  const target = /^\d{4}-\d\d-\d\dT\d\d:00Z$/.test(data.previousRun) && data.previousRun < run
    ? data.previousRun : undefined;
  // Independent caches can return the earlier, surface-only stage of a run.
  // Never lose a time already present, or replace a complete map with that stage.
  if (previous?.run === run && (times.length < previous.times.length ||
    Object.entries(previous.frames).some(([end, old]) => !frames[end] || (old.upper && !frames[end].upper)) ||
    (previousTargets.get(key) === target && JSON.stringify(previous) === JSON.stringify(next)))) return;
  // A viewer already open at rollover can use the verified index immediately.
  if (retained.get(key)?.run !== target) retained.delete(key);
  if (target && previous?.run === target && fullModel(key, previous)) retained.set(key, previous);
  if (target) previousTargets.set(key, target);
  else previousTargets.delete(key);
  inventory[key] = next;
  return next;
}

function fetchIndex(key, suffix = '') {
  const name = key + suffix;
  if (refreshing.has(name)) return refreshing.get(name);
  const job = fetch(new URL('prepared-' + name + '.json', dataDirectory(key)),
    { cache: 'no-cache', credentials: 'omit', signal: AbortSignal.timeout(4500) })
    .then(response => response.ok ? response.json() : undefined)
    .finally(() => refreshing.delete(name));
  refreshing.set(name, job);
  return job;
}

export async function refreshPrepared(key) {
  return acceptPrepared(key, await fetchIndex(key));
}

export function previousPrepared(key) {
  return retained.get(key);
}

// Load separately so slow or stale history can never delay the latest FT.
export async function refreshPrevious(key) {
  const target = previousTargets.get(key);
  if (!target || retained.has(key)) return retained.get(key);
  const model = validModel(key, await fetchIndex(key, '-previous'));
  if (model?.run !== target || previousTargets.get(key) !== target || !fullModel(key, model)) return;
  retained.set(key, model);
  return model;
}

async function readIndex(url, limit, sha, timeout = 4000) {
  const response = await fetch(url, { credentials: 'omit', redirect: 'error',
    cache: sha ? 'default' : 'no-cache', signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error('Forecast index unavailable');
  const raw = await response.arrayBuffer();
  if (raw.byteLength > limit) throw new Error('Oversized forecast index');
  if (sha) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
    if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== sha) throw new Error('Wrong forecast index');
  }
  return JSON.parse(new TextDecoder().decode(raw));
}

// MSM and GSM publish their native layer files independently. Never replace
// a different model's live forecast when a stale or misrouted index arrives.
export async function readForecast(key) {
  if (key !== 'msm' && key !== 'gsm') throw new Error('Unexpected forecast model');
  const index = await readIndex(new URL('forecast.json', dataDirectory(key)), 12000000, undefined, 12000);
  if (index?.schema !== 4 || !['models', 'history', 'upper'].every(name =>
    index[name] && Object.keys(index[name]).length === 1 && Object.hasOwn(index[name], key))) {
    throw new Error('Mismatched forecast model');
  }
  const model = index.models[key], history = index.history[key], upper = index.upper[key];
  if (!Array.isArray(history) || !Array.isArray(upper) || !upper.length ||
      ![model, ...history, ...upper].every(entry => Number.isFinite(Date.parse(entry?.run)) &&
        Array.isArray(entry.frames) && entry.frames.length && Array.isArray(entry.grid) && entry.grid.length === 6)) {
    throw new Error('Incomplete forecast model');
  }
  return { model, history, upper };
}

export function dailyRuns(key) {
  return [...(daily.get(key)?.keys() ?? [])];
}

export function dailyData(key, run) {
  return daily.get(key)?.get(run)?.data;
}

export function refreshDaily(key) {
  const url = new URL('../runs.json', dataDirectory(key));
  if (refreshing.has(url.href)) return refreshing.get(url.href);
  // The publisher sizes each model's history by available storage. These
  // bounds limit the catalog, not the number of runs loaded on startup.
  const job = readIndex(url, 128000).then(index => {
    if (index?.version !== 1 || index.key !== key || !Array.isArray(index.runs) ||
        !index.runs.length || index.runs.length > 512) throw new Error('Invalid daily forecast list');
    const runs = new Map();
    let previous;
    for (const { run, maps, columns } of index.runs) {
      const time = Date.parse(run);
      if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 16) + 'Z' !== run ||
          time % (hour * (key === 'msm' ? 3 : 6)) || (previous && run >= previous) ||
          typeof maps !== 'string' || !digest.test(maps) ||
          typeof columns !== 'string' || !digest.test(columns)) throw new Error('Invalid daily forecast reference');
      const old = daily.get(key)?.get(run);
      runs.set(run, old?.maps === maps && old.columns === columns ? old : { maps, columns });
      previous = run;
    }
    if (index.runs[0].run < dailyRuns(key)[0]) return;
    daily.set(key, runs);
  }).finally(() => refreshing.delete(url.href));
  refreshing.set(url.href, job);
  return job;
}

export async function loadDaily(key, run, verifyColumns) {
  const entry = daily.get(key)?.get(run);
  if (!entry || entry.data) return entry?.data;
  const base = dataDirectory(key);
  entry.pending ??= Promise.all([
    readIndex(new URL('prepared-' + entry.maps + '.json', base), 160000, entry.maps),
    readIndex(new URL('columns-' + entry.columns + '.json', base), 900000, entry.columns),
  ]).then(([index, columns]) => {
    const model = validModel(key, index);
    if (model?.run !== run || !fullModel(key, model) || columns?.run !== run || columns.key !== key ||
        !verifyColumns(model, columns)) throw new Error('Incomplete daily forecast');
    if (daily.get(key)?.get(run) !== entry) return;
    entry.data = { model, columns };
    return entry.data;
  }).finally(() => { entry.pending = undefined; });
  return entry.pending;
}

function localModel(key, run) {
  if (!run) return;
  if (inventory[key]?.run === run) return inventory[key];
  if (retained.get(key)?.run === run) return retained.get(key);
}

function selectedModel(key, run) {
  return dailyData(key, run)?.model ?? localModel(key, run);
}

export function preparedTimes(key, run) {
  return selectedModel(key, run)?.times;
}

function pick(key, run, end, kind) {
  const ref = selectedModel(key, run)?.frames?.[end]?.[kind];
  return validRef(ref) ? ref : undefined;
}

function sameGrid(a, b) {
  return Array.isArray(a) && a.length === 6 && a.every((value, i) => value === b[i]);
}

export async function unpack(bytes, ref, { key, run, end, kind, grid }) {
  if (bytes.byteLength !== ref.bytes) throw new Error('Incomplete prepared forecast');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== ref.sha) throw new Error('Prepared forecast checksum mismatch');
  const count = grid[4] * grid[5];
  if (!Number.isSafeInteger(count) || count <= 0 || count > 210000) throw new Error('Invalid grid size');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const max = 4096 + count * (kind === 'profile' ? 200 : 32);
  const chunks = [];
  let size = 0;
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error('Oversized prepared forecast');
    }
    chunks.push(value);
  }
  const raw = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.length;
  }
  offset = raw.indexOf(10) + 1;
  if (!offset || offset > 4096) throw new Error('Invalid header');
  const meta = JSON.parse(new TextDecoder().decode(raw.subarray(0, offset)));
  if (meta.version !== 1 || meta.key !== key || meta.run !== run || meta.end !== end || meta.kind !== kind ||
      !sameGrid(meta.grid, grid) || !Array.isArray(meta.names) || !meta.names.length) throw new Error('Wrong forecast selection');
  const fields = Object.create(null);
  for (const name of meta.names) {
    if (!/^[a-z][a-z_0-9]*$/.test(name) || Object.hasOwn(fields, name)) throw new Error('Invalid prepared field');
    if (offset + count * (name === 'snow_upper' ? 4 : 2) > raw.length) throw new Error('Incomplete prepared field');
    if (name === 'snow_upper') {
      fields[name] = new Float32Array(raw.slice(offset, offset + 4 * count).buffer);
      offset += 4 * count;
    } else {
      const values = fields[name] = new Int16Array(count);
      for (let i = 0; i < count; i++) {
        const delta = raw[offset + i] | raw[offset + i + count] << 8;
        values[i] = delta + (i % grid[4] ? values[i - 1] : 0);
      }
      offset += 2 * count;
    }
  }
  if (offset !== raw.length) throw new Error('Invalid prepared field length');
  return fields;
}

function read(key, run, end, kind, grid) {
  const ref = pick(key, run, end, kind);
  if (!ref) return;
  const id = [key, run, end, kind, ...grid, ref.bytes, ref.sha].join('/');
  if (pending.has(id)) {
    const ready = pending.get(id);
    pending.delete(id);
    pending.set(id, ready);
    return ready;
  }
  async function fetchFrame(ref) {
    const response = await fetch(new URL('prepared-' + ref.sha + '.bin', dataDirectory(key)),
      { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error('Prepared forecast unavailable');
    return unpack(await response.arrayBuffer(), ref, { key, run, end, kind, grid });
  }
  const task = (async () => {
    try {
      return await fetchFrame(ref);
    } catch (error) {
      // Live and historical indexes can point to the same published object.
      const backup = localModel(key, run)?.frames?.[end]?.[kind];
      if (!validRef(backup) || backup.sha === ref.sha) throw error;
      return fetchFrame(backup);
    }
  })();
  pending.set(id, task);
  if (pending.size > 32) pending.delete(pending.keys().next().value);
  task.catch(() => { if (pending.get(id) === task) pending.delete(id); });
  return task;
}

export function preparedSurface(key, run, end, grid) {
  return read(key, run, end, 'surface', grid);
}

function mapInputs(domain, level, element) {
  if (domain === 'surface') {
    if (element === 'wind') return ['u', 'v'];
    if (element === 'rain_snow' || element === 'snow') return ['rain', 'temperature'];
    if (element === 'rain_snow_upper' || element === 'snow_upper') return ['rain', 'snow_upper'];
    if (['temperature','humidity','rain','cloud_total','weather','precipitation_phase','pressure'].includes(element)) return [element];
  }
  if (domain === 'upper') {
    if (element === 'upper_temperature' && [850, 700, 500].includes(level)) return [element];
    if (element === 'wind' && (level === 500 || level === 850)) return ['u', 'v'];
    if (level === 500 && element === 'vorticity') return ['u', 'v'];
    if (level === 500 && element === 'height') return ['height'];
    if (level === 850 && element === 'theta_e') return ['upper_temperature', 'upper_humidity'];
  }
}

export function preparedVersion(key, run, end, domain, level, element) {
  const ref = pick(key, run, end, domain);
  return ref && mapInputs(domain, level, element) ? ref.sha : undefined;
}

export function preparedAt(...args) {
  return Boolean(preparedVersion(...args));
}

export async function preparedFrame(key, { model: { run, grid }, end, domain, level, element }) {
  if (!preparedAt(key, run, end, domain, level, element)) return;
  const fields = await read(key, run, end, domain, grid);
  const names = mapInputs(domain, level, element);
  const selected = {};
  for (const name of names) {
    const values = fields[domain === 'upper' ? name + '_' + level : name];
    if (!values || !values.some(x => x !== MISSING)) return;
    selected[name] = values;
  }
  if (element === 'rain_snow' || element === 'snow') return { rain: selected.rain, snow: snowGrid(selected.rain, selected.temperature) };
  if (element === 'theta_e') return { theta_e: equivalentPotentialTemperature(level, selected.upper_temperature, selected.upper_humidity) };
  if (element === 'vorticity') return { vorticity: relativeVorticity(grid, selected.u, selected.v) };
  return selected;
}

// Preserve the native time steps, including the EC and GFS changes of cadence.
function periodSteps(key, run, times, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= times.length || start >= end) return;
  const selected = times.slice(start + 1, end + 1);
  if (mixedCadence(key)) {
    const expected = expectedTimes(key, run, false);
    const offset = expected.indexOf(times[start]);
    if (offset < 0 || !selected.every((time, i) => expected[offset + i + 1] === time)) return;
  } else {
    const step = (key === 'msm' ? 1 : 6) * hour;
    const elapsed = Date.parse(times[start]) - Date.parse(run);
    if (elapsed < 0 || elapsed % step !== 0 ||
        !selected.every((time, i) => Date.parse(time) - Date.parse(times[start + i]) === step)) return;
  }
  return selected;
}

// The compact period files contain only rain and ground temperature. Use the
// same upper-air snowfall as the single-time map, including for source reads.
export function upperSnowPeriod(key, { run, grid }, times, sourceFrame) {
  return { times, async total(start, end, signal, onProgress) {
    signal.throwIfAborted();
    const selected = periodSteps(key, run, times, start, end);
    if (!selected) throw new Error('選択した期間に配信データのない時刻があります。');
    const totals = new Float64Array(grid[4] * grid[5]);
    async function readSnow(time) {
      const frame = await preparedSurface(key, run, time, grid)?.catch(() => undefined);
      signal.throwIfAborted();
      if (frame?.snow_upper) return frame.snow_upper;
      const source = await sourceFrame(key, run, time);
      if (!sameGrid(source.grid, grid)) throw new Error('Wrong snowfall grid');
      return source.snow_upper;
    }
    try {
      // Bound the number of full surface grids and source workers in flight.
      for (let i = 0; i < selected.length; i += 3) {
        signal.throwIfAborted();
        const frames = await Promise.all(selected.slice(i, i + 3).map(readSnow));
        signal.throwIfAborted();
        for (const snow of frames) addUpperSnowfall(totals, snow);
        onProgress?.(i + frames.length, selected.length);
      }
      return Float32Array.from(totals);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('積算に必要な同じ初期値の上層データを取得できません。', { cause: error });
    }
  } };
}

export function preparedPeriod(key, { run, grid }, times, field, fallback) {
  return { times, async total(start, end, signal, onProgress) {
    const selected = periodSteps(key, run, times, start, end);
    const original = () => fallback.total(start, end, signal, onProgress);
    signal.throwIfAborted();
    if (!selected?.every(time => pick(key, run, time, 'period'))) return original();
    const gridSize = grid[4] * grid[5];
    const snow = field === 'snow_total';
    const totals = snow ? new Float64Array(gridSize) : new Int32Array(gridSize);
    const add = snow ? totalSnowfall : totalPrecipitation;
    try {
      for (let i = 0; i < selected.length; i += 8) {
        const part = selected.slice(i, i + 8);
        const frames = await Promise.all(part.map(time => read(key, run, time, 'period', grid)));
        signal.throwIfAborted();
        frames.forEach(({ rain, snow_input }, j) => add({ rain, temperature: snow_input, gridSize,
          times: [times[start + i + j], part[j]] }, 0, 1, totals));
        onProgress?.(i + part.length, selected.length);
      }
      return snow ? Float32Array.from(totals) : totals;
    } catch {
      signal.throwIfAborted();
      return original();
    }
  } };
}
