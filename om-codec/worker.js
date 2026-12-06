// SPDX-License-Identifier: GPL-2.0-only
import { OmFileReader } from './reader.js';

const origin = 'https://openmeteo.s3.amazonaws.com';
const objectPath = /^(?:data_(?:run|spatial)\/jma_(?:msm(?:_upper_level)?|gsm)\/\d{4}\/\d{2}\/\d{2}\/\d{4}Z\/[\w-]+\.om|data\/jma_(?:msm|gsm)\/static\/HSURF\.om)$/;
const blockSize = 65536;
const wholeFiles = new Map();
const blocks = new Map();
const lengths = new Map();

function cached(cache, limit, key, load) {
  const value = cache.get(key) ?? load();
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  value.catch(() => { if (cache.get(key) === value) cache.delete(key); });
  return value;
}

async function fetchObject(path, options) {
  const response = await fetch(origin + '/' + path, {
    ...options, credentials: 'omit', signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response;
}

function backend(path, whole) {
  if (!objectPath.test(path)) throw new Error('Invalid OM object path');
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
      const response = await fetchObject(path, { method: 'HEAD' });
      const length = Number(response.headers.get('content-length'));
      if (length < 20 || length > 60000000) throw new Error('Unexpected OM file size');
      return length;
    });
  }
  async function getBytes(offset, size) {
    const length = await count();
    if (offset < 0 || size <= 0 || offset + size > length) throw new Error('Invalid OM byte range');
    const first = Math.floor(offset / blockSize);
    const last = Math.floor((offset + size - 1) / blockSize);
    const requests = [];
    for (let block = first; block <= last; block += 1) {
      const from = block * blockSize;
      const to = Math.min(length, from + blockSize) - 1;
      requests.push(cached(blocks, 192, path + ':' + block, async () => {
        const response = await fetchObject(path, { headers: { Range: 'bytes=' + from + '-' + to } });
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
  return { count, getBytes };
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

async function read({ path, whole, mode, run, ends, names, shape, bounds, ranges }) {
  const reader = await OmFileReader.create(backend(path, whole));
  const values = {};
  const scalar = (name) => withChild(reader, name, (child) => child.readScalar(child.dataType()));
  const readArray = (child, requested) => child.read({
    type: child.dataType(), ranges: requested.map(([start, end]) => ({ start, end })),
    prefetchConcurrency: 8, ioSizeMax: 131072n,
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
    }
    if (mode === 'spatial') {
      if (Number(await scalar('valid_time')) !== ends[0]) throw new Error('Invalid OM forecast time');
      // Metadata lookup is sequential in the OM reader. Reading children in this
      // order lets the reader reuse its variable index between fields.
      for (const name of names) {
        values[name] = await withChild(reader, name, (child) => {
          if (!dimensionsMatch(child.getDimensions(), shape)) throw new Error('Invalid OM field shape');
          return readArray(child, ranges);
        });
      }
    } else if (mode === 'terrain') {
      if (!dimensionsMatch(reader.getDimensions(), shape)) throw new Error('Invalid terrain shape');
      values[names[0]] = await readArray(reader, ranges);
    } else {
      const [height, width, count] = reader.getDimensions();
      if (height !== shape[0] || width !== shape[1] || !Number.isInteger(count) || count < 1 || count > 120) {
        throw new Error('Invalid OM archive shape');
      }
      if (mode === 'series' && await scalar('unit') !== 'mm') throw new Error('Invalid precipitation unit');
      const rawTimes = await withChild(reader, 'time', (child) => readArray(child, [[0, count]]));
      const times = Array.from(rawTimes, Number);
      const first = times.indexOf(ends[0]);
      if (first < 0 || ends.some((end, i) => times[first + i] !== end)) throw new Error('Unavailable OM forecast time');
      values[names[0]] = await readArray(reader, [...ranges, [first, first + ends.length]]);
    }
    return values;
  } finally {
    reader.dispose();
  }
}

self.onmessage = async ({ data: { id, request } }) => {
  try {
    const fields = await read(request);
    self.postMessage({ id, fields }, Object.values(fields).map((field) => field.buffer));
  } catch (error) {
    self.postMessage({ id, error: String(error.message) });
  }
};
