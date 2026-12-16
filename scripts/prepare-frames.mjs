// Node 22+ offline builder. The viewer's OM reader and snow calculations run
// here so that browser and prepared values have identical rounding and masks.
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { MISSING, classifyWeather } from '../layers.js';
import { dataDirectory as modelDirectory } from '../forecast-models.js';

const root = new URL('../', import.meta.url);
const nativeFetch = globalThis.fetch;
export function installReader(dataDirectory) {
  globalThis.self = { preparingFrames: true };
  const files = new Map();
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.protocol !== 'file:') return nativeFetch(input, options);
    if (url.href.startsWith(modelDirectory('ecmwf').href)) {
      const file = basename(fileURLToPath(url));
      if (!/^ifs-(upper\.json|\d{10}-[a-z_]+_\d+hPa\.om)$/.test(file)) throw new Error('Unexpected regional file');
      if (!dataDirectory) throw new Error('Use local ECMWF upper-air data');
      if (!files.has(file)) {
        files.set(file, readFile(join(dataDirectory, file)));
        if (files.size > 8) files.delete(files.keys().next().value);
      }
      const bytes = await files.get(file);
      const range = options?.headers?.Range?.match(/^bytes=(\d+)-(\d+)$/);
      if (!range) return new Response(bytes);
      const start = Number(range[1]), end = Number(range[2]);
      if (start > end || end >= bytes.length) throw new Error('Invalid regional range');
      return new Response(bytes.subarray(start, end + 1), { status: 206, headers: {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
      } });
    }
    if (url.pathname === new URL('terrain.json', root).pathname) return new Response(await readFile(url));
    if (url.pathname === new URL('om-codec/om_file_format.web.wasm', root).pathname) {
      return new Response(await readFile(url), { headers: { 'Content-Type': 'application/wasm' } });
    }
    throw new Error('Unexpected reader input');
  };
  // Drive the existing worker protocol in the dedicated builder process.
  globalThis.Worker = class {
    constructor(url) {
      if (url.pathname !== new URL('om-codec/worker.js', root).pathname) throw new Error('Unexpected decoder');
      globalThis.self = { preparingFrames: true, postMessage: data => this.onmessage({ data }) };
      this.worker = import(url);
    }
    postMessage(data) {
      this.worker.then(() => globalThis.self.onmessage({ data })).catch(error => this.onerror(error));
    }
    terminate() {}
  };
}

// Store row differences in separate low/high byte planes. Unlike requantizing,
// this is reversible even across missing cells and steep gradients.
function planes(values, width) {
  const size = values.length;
  if (values instanceof Float32Array) return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  const buffer = Buffer.allocUnsafe(2 * size);
  for (let i = 0; i < size; i++) {
    const delta = values[i] - (i % width ? values[i - 1] : 0);
    buffer[i] = delta;
    buffer[i + size] = delta >> 8;
  }
  return buffer;
}

export function pack(input, kind) {
  const { key, run, end, ground, air } = input;
  const grid = kind === 'upper' ? input.upperGrid : input.grid;
  const [, , , , width, height] = grid;
  const size = width * height;
  const fields = {};
  if (kind === 'period') {
    const { rain, temperature } = ground;
    if (end === run || !rain || !temperature) throw new Error('Missing period input');
    fields.rain = rain;
    // Only for the ground snow calculation. A known warm cell is snow-free
    // even if precipitation is missing. Unknown temperatures must stay missing.
    fields.snow_input = Int16Array.from(temperature, (t, i) =>
      t === MISSING || (rain[i] > 0 && t < 20) ? t : t >= 20 || rain[i] === 0 ? 20 : 0);
  } else if (kind === 'surface') {
    for (const name of ['pressure', 'u', 'v', 'cloud_total', 'temperature', 'humidity', 'rain', 'snow_upper', 'precipitation_phase']) {
      if (ground[name]) fields[name] = ground[name];
    }
    if (ground.cloud_total && (ground.precipitation_phase || run === end)) {
      fields.weather = classifyWeather(ground, size, run === end ? size : 0);
    }
  } else if (kind === 'upper') {
    for (const name of ['upper_temperature_850', 'upper_temperature_700', 'upper_temperature_500',
      'u_850', 'v_850', 'upper_humidity_850', 'height_500', 'u_500', 'v_500']) {
      if (air[name]) fields[name] = air[name];
    }
  } else throw new Error('Invalid package type');
  const names = Object.keys(fields);
  if (!names.length || !Object.values(fields).every(v => v.length === size)) throw new Error('Invalid field shape');
  const header = Buffer.from(JSON.stringify({ version: 1, key, run, end, kind, grid, names }) + '\n');
  const payload = deflateSync(Buffer.concat([header, ...Object.values(fields).map(v => planes(v, width))]), { level: 6 });
  const sha = createHash('sha256').update(payload).digest('hex');
  return { fields, payload, ref: { sha, bytes: payload.length } };
}

export async function saveFrame(directory, inventory, input) {
  const { key, run, end, ground, air } = input;
  const model = inventory.models[key] ??= { run, frames: {} };
  if (model.run !== run) throw new Error('Cannot mix forecast runs');
  const frame = model.frames[end] ??= {};
  for (const kind of ['period', 'surface', 'upper']) {
    if (kind === 'period' && run === end || kind === 'surface' && !ground.pressure ||
        kind === 'upper' && !Object.keys(air).length) continue;
    const { ref, payload } = pack(input, kind);
    await writeFile(join(directory, 'prepared-' + ref.sha + '.bin'), payload);
    frame[kind] = ref;
  }
}
