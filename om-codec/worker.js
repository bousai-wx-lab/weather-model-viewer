// SPDX-License-Identifier: GPL-2.0-only
import { OmFileReader } from './reader.js';
import { dataDirectory } from '../forecast-models.js?v=model-sites-1';
import { MISSING, fieldAt } from '../layers.js?v=model-sites-1';
import { dewPoint, pressureAtElevation, wetBulb } from '../profile-thermodynamics.js?v=cross-section-wind';

const origin = 'https://openmeteo.s3.amazonaws.com';
const objectPath = /^(?:data_(?:run|spatial)\/(?:jma_(?:msm(?:_upper_level)?|gsm)|ecmwf_ifs|ncep_gfs0(?:13|25))\/\d{4}\/\d{2}\/\d{2}\/\d{4}Z\/[\w-]+\.om|data\/(?:jma_(?:msm|gsm)|ecmwf_ifs|ncep_gfs013)\/static\/HSURF\.om)$/;
const regionalPath = /^ifs-\d{10}-[a-z_]+_\d{1,4}hPa\.om$/;
const blockSize = 65536;
const wholeFiles = new Map();
const blocks = new Map();
// Enabled only in the separate local builder, never in the browser worker.
const bulk = self.preparingFrames === true;
const lengths = new Map();
const regionalLimit = 12000000;

function cached(cache, limit, key, load) {
  const value = cache.get(key) ?? load();
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  value.catch(() => { if (cache.get(key) === value) cache.delete(key); });
  return value;
}

async function fetchObject(path, options) {
  const url = regionalPath.test(path) ? new URL(path, dataDirectory('ecmwf')) : origin + '/' + path;
  const response = await fetch(url, {
    ...options, credentials: 'omit', signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response;
}

function backend(path, whole) {
  const regional = regionalPath.test(path);
  if (!objectPath.test(path) && !regional) throw new Error('Invalid OM object path');
  const completeRegional = () => cached(wholeFiles, 5, path, async () => {
    const response = await fetchObject(path);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 20 || bytes.length > regionalLimit) throw new Error('Invalid regional OM file size');
    return bytes;
  });
  if (whole) {
    const buffer = () => cached(wholeFiles, 5, path, async () => {
      const response = await fetchObject(path);
      const length = Number(response.headers.get('content-length'));
      if (length < 20 || length > 12000000) throw new Error('Unexpected OM file size');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== length) throw new Error('Incomplete OM file');
      return bytes;
    });
    return {
      count: async () => (await buffer()).length,
      getBytes: async (offset, size) => (await buffer()).subarray(offset, offset + size),
    };
  }
  async function count() {
    return cached(lengths, 64, path, async () => {
      if (regional) {
        // Pages can gzip HEAD responses while returning uncompressed ranges.
        // Only Content-Range describes the byte length seen by the decoder.
        const response = await fetchObject(path, { headers: { Range: 'bytes=0-0' } });
        const match = /^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        if (response.status === 206 && match && !response.headers.get('content-encoding')) {
          const length = Number(match[1]);
          if (length >= 20 && length <= regionalLimit && (await response.arrayBuffer()).byteLength === 1) return length;
        }
        if (!response.bodyUsed) await response.body?.cancel();
        return (await completeRegional()).length;
      }
      const response = await fetchObject(path, { method: 'HEAD' });
      const length = Number(response.headers.get('content-length'));
      if (length < 20 || length > (path.includes('ecmwf_ifs') || path.includes('ncep_gfs') ? 3500000000 : 60000000)) {
        throw new Error('Unexpected OM file size');
      }
      return length;
    });
  }
  async function getBytes(offset, size) {
    const length = await count();
    if (offset < 0 || size <= 0 || offset + size > length) throw new Error('Invalid OM byte range');
    if (regional && wholeFiles.has(path)) return (await completeRegional()).subarray(offset, offset + size);
    const first = Math.floor(offset / blockSize);
    const last = Math.floor((offset + size - 1) / blockSize);
    const requests = [];
    for (let block = first; block <= last; block += 1) {
      const from = block * blockSize;
      const to = Math.min(length, from + blockSize) - 1;
      requests.push(cached(blocks, bulk ? 3072 : 192, path + ':' + block, async () => {
        const response = await fetchObject(path, { headers: { Range: 'bytes=' + from + '-' + to } });
        if (regional && (response.status !== 206 || response.headers.get('content-encoding') ||
            response.headers.get('content-range') !== 'bytes ' + from + '-' + to + '/' + length)) {
          await response.body?.cancel();
          const bytes = await completeRegional();
          if (bytes.length !== length) throw new Error('Invalid regional OM file size');
          return bytes.subarray(from, to + 1);
        }
        if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + from + '-' + to + '/' + length) {
          throw new Error('Unexpected response to OM byte range');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== to - from + 1) throw new Error('Incomplete OM byte range');
        return bytes;
      }));
    }
    const received = await Promise.all(requests);
    if (first === last) return received[0].subarray(offset % blockSize, offset % blockSize + size);
    const result = new Uint8Array(size);
    let written = 0;
    for (const [i, bytes] of received.entries()) {
      const start = i ? 0 : offset % blockSize;
      const part = bytes.subarray(start, start + size - written);
      result.set(part, written);
      written += part.length;
    }
    return result;
  }
  if (!bulk || regional || !path.startsWith('data_run/')) return { count, getBytes };
  return {
    count, getBytes,
    collectPrefetchTasks(offset, size) {
      // Reuse the identical checked block reader in the decode pass.
      const tasks = [];
      const end = offset + size;
      for (let start = offset; start < end;) {
        const from = start;
        start = Math.min(end, (Math.floor(from / blockSize) + 1) * blockSize);
        const length = start - from;
        tasks.push(() => getBytes(from, length));
      }
      return tasks;
    },
  };
}

async function withChild(reader, name, read) {
  const child = await reader.getChildByName(name);
  if (!child) throw new Error('Missing variable ' + name);
  try {
    return await read(child);
  } finally {
    child.dispose();
  }
}

// Open-Meteo serializes the ECMWF O1280 rows north to south, starting each row at 0°.
function octahedralIndices([west, south, dx, dy], [[y0, y1], [x0, x1]]) {
  const latitudeStep = 180 / 2560.5;
  const rows = [];
  for (let y = y0; y < y1; y += 1) {
    const row = Math.round(1279.5 - (south + y * dy) / latitudeStep);
    const count = 20 + 4 * Math.min(row, 2559 - row);
    const sum = (n) => 2 * n * (n + 9);
    const offset = row < 1280 ? sum(row) : 6599680 - sum(2560 - row);
    rows.push(Array.from({ length: x1 - x0 }, (_, i) =>
      offset + Math.round((west + (x0 + i) * dx) * count / 360)));
  }
  return rows;
}

async function readOctahedral(readArray, child, grid, ranges, time) {
  const rows = octahedralIndices(grid, ranges);
  const width = rows[0].length;
  const count = time ? time[1] - time[0] : 1;
  const data = new Float32Array(rows.length * width * count);
  // Group nearby source rows for spatial snapshots.
  const step = time ? 1 : 16;
  async function readRows(row) {
    const group = rows.slice(row, row + step);
    const from = Math.min(...group.map((indices) => indices[0]));
    const to = Math.max(...group.map((indices) => indices.at(-1))) + 1;
    const input = await readArray(child, [[0, 1], [from, to], ...(time ? [time] : [])]);
    group.forEach((indices, y) => indices.forEach((index, x) => {
      const start = (index - from) * count;
      const write = ((row + y) * width + x) * count;
      for (let t = 0; t < count; t += 1) data[write + t] = input[start + t];
    }));
  }
  // Overlap the range requests without decoding the long gaps between regional rows.
  const parallel = 8;
  for (let row = 0; row < rows.length; row += step * parallel) {
    const jobs = Math.min(parallel, Math.ceil((rows.length - row) / step));
    const results = await Promise.allSettled(Array.from({ length: jobs }, (_, i) => readRows(row + i * step)));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return data;
}

async function read({ path, whole, mode, run, ends, names, shape, bounds, ranges, octahedral }, signal) {
  const reader = await OmFileReader.create(backend(path, whole));
  const values = {};
  const scalar = (name) => withChild(reader, name, (child) => child.readScalar(child.dataType()));
  const readArray = (child, requested) => child.read({
    type: child.dataType(), ranges: requested.map(([start, end]) => ({ start, end })),
    prefetchConcurrency: 8, ioSizeMax: 131072n, signal,
  });
  const dimensionsMatch = (actual, expected) => actual.length === expected.length &&
    actual.every((dimension, i) => dimension === expected[i]);
  try {
    if (mode !== 'terrain') {
      const coordinates = mode === 'spatial' ? 'lat lon' : 'lat lon time';
      const [reference, crs, order] = await Promise.all([
        scalar('forecast_reference_time'), scalar('crs_wkt'), scalar('coordinates'),
      ]);
      const extent = crs.match(/BBOX\[([^\]]+)\]/)?.[1].split(',').map(Number);
      if (Number(reference) !== run || order !== coordinates || extent?.length !== 4 ||
          extent.some((coordinate, i) => Math.abs(coordinate - bounds[i]) > 0.0001 &&
            !(i === 3 && bounds[i] === 179.5 && coordinate === 180))) throw new Error('Invalid OM coordinates or run');
      if (octahedral && !crs.includes('O1280')) throw new Error('Unexpected ECMWF grid');
    }
    if (mode === 'spatial') {
      if (Number(await scalar('valid_time')) !== ends[0]) throw new Error('Invalid OM forecast time');
      // Metadata lookup is sequential in the OM reader. Reading children in this
      // order lets the reader reuse its variable index between fields.
      for (const name of names) {
        values[name] = await withChild(reader, name, (child) => {
          if (!dimensionsMatch(child.getDimensions(), shape)) throw new Error('Invalid OM field shape');
          return octahedral ? readOctahedral(readArray, child, octahedral, ranges) : readArray(child, ranges);
        });
      }
    } else if (mode === 'terrain') {
      if (!dimensionsMatch(reader.getDimensions(), shape)) throw new Error('Invalid terrain shape');
      values[names[0]] = await (octahedral ? readOctahedral(readArray, reader, octahedral, ranges) : readArray(reader, ranges));
    } else {
      const [height, width, count] = reader.getDimensions();
      if (height !== shape[0] || width !== shape[1] || !Number.isInteger(count) || count < 1 ||
          count > (path.includes('ncep_gfs') || path.includes('ecmwf_ifs') ? 400 : 120)) {
        throw new Error('Invalid OM archive shape');
      }
      if (mode === 'series' && await scalar('unit') !== 'mm') throw new Error('Invalid precipitation unit');
      const rawTimes = await withChild(reader, 'time', (child) => readArray(child, [[0, count]]));
      const times = Array.from(rawTimes, Number);
      const positions = ends.map((end) => times.indexOf(end));
      if (bulk && positions.includes(-1)) {
        const absent = ends.filter((end, i) => positions[i] < 0);
        throw new Error('Missing series times ' + JSON.stringify(absent));
      }
      if (positions.some((position, i) => position < 0 || (i && position <= positions[i - 1]))) {
        throw new Error('Unavailable OM forecast time');
      }
      const first = positions[0];
      const last = positions.at(-1) + 1;
      const span = last - first;
      const input = await (octahedral
        ? readOctahedral(readArray, reader, octahedral, ranges, [first, last])
        : readArray(reader, [...ranges, [first, last]]));
      values[names[0]] = span === positions.length ? input
        : Float32Array.from({ length: input.length / span * positions.length }, (_, i) =>
          input[Math.floor(i / positions.length) * span + positions[i % positions.length] - first]);
    }
    return values;
  } finally {
    reader.dispose();
  }
}

function moistureTemperature({ element, temperature, humidity, pressure, elevation, level, scale = 10 }) {
  const wet = element.endsWith('_wet_bulb');
  const needsSurfacePressure = wet && level === undefined;
  if (!temperature || temperature.length !== humidity?.length ||
      (needsSurfacePressure && (temperature.length !== pressure?.length || temperature.length !== elevation?.length))) {
    throw new Error('Moisture temperature inputs do not align');
  }
  const values = new Int16Array(temperature.length).fill(MISSING);
  let available = false;
  for (let i = 0; i < values.length; i += 1) {
    const air = fieldAt(temperature, i, scale);
    if (!(air >= -120 && air <= 75)) continue;
    const dew = Math.min(air, dewPoint(air, fieldAt(humidity, i, scale)));
    if (!Number.isFinite(dew)) continue;
    let value = dew;
    let localPressure = level;
    if (needsSurfacePressure) {
      const msl = fieldAt(pressure, i);
      // Open-Meteo uses -999 for ocean cells in the model elevation file.
      const height = elevation[i] === -999 ? 0 : elevation[i];
      if (!(msl > 0) || !(height >= -500 && height <= 9000)) continue;
      localPressure = pressureAtElevation(msl, air, height);
    }
    if (wet) value = wetBulb(air, dew, localPressure);
    if (!Number.isFinite(value)) continue;
    values[i] = Math.round(value * 10);
    available = true;
  }
  if (!available) throw new Error('No valid data cells');
  return { [element]: values };
}

const pendingReads = new Map();
self.onmessage = async ({ data: { id, request, cancel } }) => {
  if (cancel) {
    pendingReads.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  pendingReads.set(id, controller);
  try {
    const fields = request.mode === 'moisture-temperature' ? moistureTemperature(request) : await read(request, controller.signal);
    controller.signal.throwIfAborted();
    self.postMessage({ id, fields }, Object.values(fields).map((field) => field.buffer));
  } catch (error) {
    if (!controller.signal.aborted) self.postMessage({ id, error: String(error.message) });
  } finally {
    pendingReads.delete(id);
  }
};
