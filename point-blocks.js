// One verified range covers nearby cells, all fields and the current run.
// Repeated clicks within this group reuse the same small block.
import { MISSING, cellIndex } from './layers.js?v=selected-period';
import { mixedCadence, nativeForecastHours } from './forecast-models.js';
import { dailyData, dataDirectory, previousPrepared } from './prepared.js?v=day24';

const manifests = new Map();
const blocks = new Map();
const SHA = /^[a-f0-9]{64}$/;
const STEP = 16;
const groundNames = ['pressure','temperature','humidity','u','v','rain','weather','precipitation_phase'];
const upperNames = ['upper_temperature','upper_humidity','u','v','height','omega'];
const same = (a,b) => Array.isArray(a) && a.length === b.length && a.every((v,i) => v === b[i]);

// A data site may have finished a different run from the viewer. Check both
// native time axes and both grid geometries before using either of them.
export function completeColumns(key, model, index, specs, levels) {
  if (index.version !== 1 || index.snow !== true || index.precision !== 'point') return false;
  const surface = model.times.map(time => (Date.parse(time) - Date.parse(model.run)) / 3600000);
  const upper = mixedCadence(key) ? nativeForecastHours(key, model.run, true)
    : surface.filter(hour => hour % specs.upper.interval === 0);
  return ['surface', 'upper'].every(domain => {
    const part = index[domain];
    const grid = specs[domain].grid;
    if (!part || !same(part.grid, grid) || !same(part.hours, domain === 'upper' ? upper : surface) ||
        !same(part.levels, domain === 'upper' ? levels : []) || typeof part.sha !== 'string' || !SHA.test(part.sha) ||
        !Array.isArray(part.cells) || !part.cells.length || !Array.isArray(part.parts) ||
        part.parts.length !== Math.ceil(part.cells.length / STEP)) return false;
    let total = 0;
    return part.cells.every((cell, i) => Number.isInteger(cell) && cell >= 0 && cell < grid[4] * grid[5] &&
      (!i || cell > part.cells[i - 1])) && part.parts.every(([bytes, sha]) =>
      Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 1000000 && typeof sha === 'string' && SHA.test(sha) &&
      (total += bytes) < 90000000);
  });
}

function reuse(map, id, max, read) {
  if (!map.has(id)) {
    const task = read();
    map.set(id, task);
    if (map.size > max) map.delete(map.keys().next().value);
    task.catch(() => { if (map.get(id) === task) map.delete(id); });
  }
  return map.get(id);
}

export function columnIndex(key, run, paired = false, refresh = false) {
  const data = dailyData(key, run);
  if (data) return Promise.resolve(data.columns);
  return localColumns(key, run, paired, refresh);
}

function localColumns(key, run, paired, refresh) {
  if (!['msm','gsm','gfs','ecmwf'].includes(key)) return;
  const suffix = previousPrepared(key)?.run === run ? '-previous' : paired ? '-profile' : '';
  const minute = Math.floor(Date.now() / 60000);
  const id = [key,run,suffix,minute].join('/');
  if (refresh) manifests.delete(id);
  return reuse(manifests, id, 8, async () => {
    const url = new URL('./data/columns-' + key + suffix + '.json', import.meta.url);
    const response = await fetch(url, { credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(2500) });
    if (!response.ok) return;
    const raw = await response.arrayBuffer();
    if (raw.byteLength > 900000) return;
    const index = JSON.parse(new TextDecoder().decode(raw));
    if (index.version === 1 && index.key === key && index.run === run && typeof index.snow === 'boolean') return index;
  });
}

async function inflate(response, expected, digest, size) {
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== expected) throw new Error('Short point range');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, b => b.toString(16).padStart(2,'0')).join('') !== digest) throw new Error('Wrong point range');
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const data = new Uint8Array(size * 2);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.length + offset > data.length) {
      await reader.cancel();
      throw new Error('Oversized point block');
    }
    data.set(value, offset);
    offset += value.length;
  }
  if (offset !== data.length) throw new Error('Truncated point block');
  const rows = new Int16Array(size);
  for (let i = 0; i < size; i++) rows[i] = data[i] | data[size+i] << 8;
  return rows;
}

export async function pointBlock(key, run, domain, grid, point, levels, lastHour, paired = false) {
  const cell = cellIndex(grid, point);
  if (!cell || !Number.isInteger(lastHour) || lastHour < 0 || lastHour > 384) return;
  const data = dailyData(key, run);
  if (data) {
    try {
      const block = await readBlock(key, run, domain, grid, cell, levels, lastHour, data.columns, dataDirectory(key));
      if (block) return block;
    } catch { /* Try the viewer's own verified range for this run. */ }
  }
  const index = await localColumns(key, run, paired);
  return readBlock(key, run, domain, grid, cell, levels, lastHour, index, new URL('./data/', import.meta.url));
}

async function readBlock(key, run, domain, grid, cell, levels, lastHour, index, base) {
  const part = index?.[domain];
  if (!part || !same(part.grid, grid) || !same(part.levels, levels) || !SHA.test(part.sha)) return;
  const { hours, cells, parts } = part;
  const position = cells.indexOf(cell.index);
  const upper = domain === 'upper';
  const allowed = mixedCadence(key) ? nativeForecastHours(key,run,upper) : null;
  const step = key === 'gsm' ? 6 : upper ? 3 : 1;
  if (position < 0 || !hours.length || hours.length > 385 || !hours.every((h,i) =>
    Number.isInteger(h) && h >= 0 && h <= 384 && (!i || h > hours[i-1]) &&
    (allowed ? allowed.includes(h) : h % step === 0)) || parts.length !== Math.ceil(cells.length / STEP)) return;
  const n = hours.length;
  const stride = upper ? n * levels.length * upperNames.length : 10*n+2;
  const group = Math.floor(position / STEP);
  const count = Math.min(STEP, cells.length - group*STEP);
  let total = 0, first;
  for (let i = 0; i < parts.length; i++) {
    const [size, hash] = parts[i];
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000000 || !SHA.test(hash)) return;
    if (i === group) first = total;
    total += size;
  }
  if (total >= 90000000) return;
  const [bytes, digest] = parts[group];
  const last = first + bytes - 1;
  const id = [key,run,domain,part.sha,group,digest,stride,count].join('/');
  const block = await reuse(blocks,id,24,async () => {
    const url = new URL('columns-' + part.sha + '.bin', base);
    const response = await fetch(url, { credentials: 'omit', redirect: 'error', headers: { Range: 'bytes=' + first + '-' + last },
      signal: AbortSignal.timeout(3500) });
    if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes '+first+'-'+last+'/'+total) {
      await response.body?.cancel();
      throw new Error('Unverified point range');
    }
    return inflate(response, bytes, digest, stride * count);
  });
  const start = (position % STEP)*stride;
  const values = block.subarray(start, start+stride);
  const series = (column, Type = Int16Array) => {
    const result = new Type(lastHour+1).fill(MISSING);
    for (let i = 0; i < n && hours[i] <= lastHour; i++) result[hours[i]] = column[i];
    return result;
  };
  const names = upper ? upperNames : groundNames;
  const rows = (upper ? levels : [null]).map((level,i) => {
    const fields = {};
    names.forEach((name,j) => {
      const offset = (i * names.length + j) * n;
      fields[name] = series(values.subarray(offset,offset+n));
    });
    return { level, fields };
  });
  let elevation;
  if (!upper) {
    const floats = new DataView(values.buffer, values.byteOffset + 16*n, (n+1)*4);
    rows[0].fields.snow_upper = series(Array.from(hours, (_,i) => floats.getFloat32(i*4,true)), Float32Array);
    elevation = floats.getFloat32(n*4,true);
  }
  const complete = allowed ? allowed.every(h => h > lastHour || hours.includes(h)) :
    Array.from({length:Math.floor(lastHour/step)+1}, (_,i) => i*step).every(h => hours.includes(h));
  return { cell, rows, elevation, complete, hours, snow: index.snow, failed: false };
}
