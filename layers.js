export const MISSING = -32768;
export const ELEMENTS = {
  rain: {
    name: '降水量', unit: 'mm', accumulated: true,
    colors: ['#7565b1', '#525dd0', '#337cd6', '#15a3ce', '#34c997', '#eed369', '#f18d52', '#e74d72'],
    limits: [0.1, 1, 2, 5, 10, 20, 30, 50],
  },
  temperature: {
    name: '地上気温', unit: '℃', detail: '地上2 m',
    colors: ['#6f4fa2', '#5569bd', '#3b9bd3', '#80cde0', '#87c9ab', '#ced57c', '#f4cb68', '#ef9155', '#de6266'],
    limits: [-20, -10, 0, 5, 10, 20, 25, 30, 35], extendsBelow: true,
  },
  snow: {
    name: '降雪量（推定）', unit: 'cm', accumulated: true,
    colors: ['#6372a7', '#5587c2', '#529ec8', '#6ac3de', '#a2e1f3', '#eaf4ff', '#eac5fa'],
    limits: [0.1, 1, 2, 3, 5, 10, 20],
  },
  wind: {
    name: '風', unit: 'm/s', detail: '地上10 m',
    colors: ['#283649', '#305b62', '#3c817e', '#6ca883', '#c1bf74', '#d48e68', '#c66f7e'],
    limits: [0, 2, 5, 10, 15, 20, 30],
  },
  pressure: { name: '等圧線', unit: 'hPa', detail: '海面更正気圧' },
};

export function colorFor(element, value) {
  if (value === null) return null;
  if (!Number.isFinite(value)) return '#7f8893';
  const { colors, limits, extendsBelow } = ELEMENTS[element];
  if (!colors) return null;
  const level = limits.findLastIndex((limit) => value >= limit);
  return colors[extendsBelow ? Math.max(0, level) : level] ?? null;
}

export function cellIndex(grid, [lon, lat]) {
  const [west, south, dx, dy, width, height] = grid;
  const col = Math.round((lon - west) / dx);
  const row = Math.round((lat - south) / dy);
  if (col < 0 || col >= width || row < 0 || row >= height) return null;
  return { index: row * width + col, coordinates: [west + col * dx, south + row * dy] };
}

const rainGrids = new WeakMap();

export function rainGrid(frame, grid) {
  if (rainGrids.has(frame)) return rainGrids.get(frame);
  const values = new Int16Array(grid[4] * grid[5]);
  let offset = 0;
  for (let i = 0; i < frame.cells.length; i += 2) {
    const end = offset + frame.cells[i];
    const value = frame.cells[i + 1];
    values.fill(value < 0 ? MISSING : value, offset, end);
    offset = end;
  }
  rainGrids.set(frame, values);
  return values;
}

export function fieldAt(values, index) {
  const value = values?.[index];
  return value === undefined || value === MISSING ? NaN : value / 10;
}

export function reading(element, fields, cell) {
  if (!cell) return { label: '範囲外', value: null };
  if (element === 'wind') {
    const u = fieldAt(fields.u, cell.index);
    const v = fieldAt(fields.v, cell.index);
    const value = Math.hypot(u, v);
    if (!Number.isFinite(value)) return { label: '欠測', value };
    const compass = ['北', '北北東', '北東', '東北東', '東', '東南東', '南東', '南南東',
      '南', '南南西', '南西', '西南西', '西', '西北西', '北西', '北北西'];
    const from = Math.round((Math.atan2(-u, -v) * 180 / Math.PI + 360) / 22.5) % 16;
    const label = (value < .3 ? '静穏' : compass[from]) + ' ' + value.toFixed(1) + ' m/s';
    return { label, value };
  }
  const value = fieldAt(fields[element], cell.index);
  return { label: Number.isFinite(value) ? value.toFixed(1) + ' ' + ELEMENTS[element].unit : '欠測', value };
}

const bundles = new Map();

export function layerFile(model, key) {
  const ref = model.layers;
  if (!ref || !/^[a-f0-9]{64}$/.test(ref.sha256)) return Promise.reject(new Error('No model layer file'));
  if (bundles.has(ref.sha256)) return bundles.get(ref.sha256);
  if (bundles.size >= 3) bundles.delete(bundles.keys().next().value);
  const request = loadFile(model, key, ref).catch((error) => {
    bundles.delete(ref.sha256);
    throw error;
  });
  bundles.set(ref.sha256, request);
  return request;
}

async function loadFile(model, key, ref) {
  const response = await fetch('data/layers-' + ref.sha256 + '.json');
  if (!response.ok) throw new Error('Layer fetch failed');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== ref.bytes) throw new Error('Layer length mismatch');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if ([...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('') !== ref.sha256) {
    throw new Error('Layer integrity mismatch');
  }
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (data.schema !== 1 || data.model !== key || data.run !== model.run || !data.fields ||
      data.ends.join() !== model.frames.map((frame) => frame.end).join()) {
    throw new Error('Layer time mismatch');
  }
  const gridSize = model.grid[4] * model.grid[5];
  const decoded = new Map();
  return {
    gridSize,
    load(field) {
      if (!decoded.has(field)) {
        decoded.set(field, decompress(data.fields[field], gridSize * model.frames.length, model.grid[4]).catch((error) => {
          decoded.delete(field);
          throw error;
        }));
      }
      return decoded.get(field);
    },
  };
}

async function decompress(encoded, length, width) {
  if (typeof encoded !== 'string') throw new Error('Missing layer data');
  const compressed = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
  const bytes = await new Response(stream).arrayBuffer();
  if (bytes.byteLength !== length * 2) throw new Error('Layer grid mismatch');
  // The archive is little endian. All supported browser platforms are little endian,
  // but retain a portable reader for a browser with a different native byte order.
  const view = new DataView(bytes);
  const values = new Uint8Array(new Int16Array([1]).buffer)[0] === 1 ? new Int16Array(bytes)
    : Int16Array.from({ length }, (_, index) => view.getInt16(index * 2, true));
  for (let row = 0; row < length; row += width) {
    for (let i = row + 1; i < row + width; i += 1) values[i] += values[i - 1];
  }
  return values;
}
