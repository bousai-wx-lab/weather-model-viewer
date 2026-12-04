const TILE_SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/optimal_bvmap-v1.pmtiles';
const TILE_LIMIT = 3_000_000;
const MAX_CACHE = 132;
const CHANNELS = new Set(['WA', 'Cstline', 'AdmBdry', 'AdmArea']);

class Protobuf {
  constructor(bytes) {
    this.bytes = bytes;
    this.position = 0;
  }

  varint() {
    let value = 0;
    for (let power = 1; power <= 2 ** 49 && this.position < this.bytes.length; power *= 128) {
      const byte = this.bytes[this.position++];
      value += (byte & 127) * power;
      if (byte < 128) return value;
    }
    throw new Error('Invalid map tile integer');
  }

  *fields() {
    while (this.position < this.bytes.length) {
      const tag = this.varint();
      const wire = tag & 7;
      const field = Math.floor(tag / 8);
      if (wire === 0) {
        yield [field, this.varint()];
      } else {
        const size = wire === 2 ? this.varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
        if (size < 0 || size > this.bytes.length - this.position) throw new Error('Invalid map tile field');
        const value = this.bytes.subarray(this.position, this.position + size);
        this.position += size;
        if (wire === 2) yield [field, value];
      }
    }
  }
}

const decodeText = new TextDecoder();
const signed = (value) => value % 2 ? -(value + 1) / 2 : value / 2;
const latitude = (tileY, count) => Math.atan(Math.sinh(Math.PI * (1 - 2 * tileY / count))) * (180 / Math.PI);
const longitude = (tileX, count) => tileX * 360 / count - 180;
const xIndex = (lon, count) => (lon + 180) * count / 360;
const yIndex = (lat, count) => {
  const angle = Math.min(85, Math.max(-85, lat)) * Math.PI / 180;
  return (1 - Math.asinh(Math.tan(angle)) / Math.PI) * count / 2;
};

function tileId({ z, x, y }) {
  let index = 0;
  for (let step = 2 ** (z - 1); step >= 1; step /= 2) {
    const east = x & step ? 1 : 0;
    const south = y & step ? 1 : 0;
    index += step * step * ((3 * east) ^ south);
    if (!south) {
      if (east) {
        x = step - 1 - x;
        y = step - 1 - y;
      }
      [x, y] = [y, x];
    }
  }
  return (4 ** z - 1) / 3 + index;
}

async function decompressBlock(bytes, compression) {
  if (compression === 1) return bytes;
  if (compression !== 2) throw new Error('Unsupported map tile compression');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decoded = await new Response(stream).arrayBuffer();
  if (decoded.byteLength > TILE_LIMIT) throw new Error('Map tile block too large');
  return new Uint8Array(decoded);
}

async function range(offset, length, expectedTag) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > TILE_LIMIT) {
    throw new Error('Invalid map archive range');
  }
  const response = await fetch(TILE_SOURCE, {
    headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) },
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12000),
  });
  const tag = response.headers.get('ETag');
  const advertisedLength = response.headers.get('Content-Length');
  if (response.status !== 206 || (advertisedLength && Number(advertisedLength) !== length) ||
      (expectedTag && expectedTag !== tag)) {
    throw new Error('Map archive range unavailable');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== length) throw new Error('Invalid map archive range length');
  return { tag, bytes };
}

async function directory(bytes, compression) {
  const stream = new Protobuf(await decompressBlock(bytes, compression));
  const count = stream.varint();
  if (count > 120000) throw new Error('Map tile directory too large');
  const entries = [];
  let id = 0;
  for (let i = 0; i < count; i += 1) {
    id += stream.varint();
    entries.push({ id });
  }
  for (const entry of entries) entry.run = stream.varint();
  for (const entry of entries) entry.length = stream.varint();
  let previousEnd = 0;
  for (const entry of entries) {
    const offset = stream.varint();
    entry.offset = offset ? offset - 1 : previousEnd;
    previousEnd = entry.offset + entry.length;
  }
  return entries;
}

function findEntry(entries, id) {
  let a = 0;
  let b = entries.length;
  while (a < b) {
    const middle = Math.floor((a + b) / 2);
    if (entries[middle].id <= id) a = middle + 1;
    else b = middle;
  }
  const entry = entries[a - 1];
  return entry && (!entry.run || id < entry.id + entry.run) ? entry : null;
}

class MapArchive {
  constructor() {
    this.leaves = new Map();
  }

  header() {
    if (this.opened) return this.opened;
    this.opened = this.readHeader().catch((error) => {
      this.opened = null;
      throw error;
    });
    return this.opened;
  }

  async readHeader() {
    const { bytes, tag } = await range(0, 16384);
    if (decodeText.decode(bytes.subarray(0, 7)) !== 'PMTiles' || bytes[7] !== 3 || bytes[99] !== 1) {
      throw new Error('Invalid map archive header');
    }
    const header = new DataView(bytes.buffer);
    const getOffset = (at) => Number(header.getBigUint64(at, true));
    const root = getOffset(8);
    const end = root + getOffset(16);
    if (root < 127 || end > bytes.length || end <= root) throw new Error('Invalid map archive root');
    return {
      tag, dirs: await directory(bytes.subarray(root, end), bytes[97]),
      dirCompression: bytes[97], tileCompression: bytes[98],
      leafBase: getOffset(40), tileBase: getOffset(56),
    };
  }

  async tile(tile) {
    const header = await this.header();
    const id = tileId(tile);
    let entries = header.dirs;
    for (let depth = 0; depth < 4; depth += 1) {
      const entry = findEntry(entries, id);
      if (!entry) return null;
      if (entry.run > 0) {
        const { bytes } = await range(header.tileBase + entry.offset, entry.length, header.tag);
        return (await decompressBlock(bytes, header.tileCompression)).buffer;
      }
      const offset = header.leafBase + entry.offset;
      if (!this.leaves.has(offset)) {
        if (this.leaves.size >= 32) this.leaves.delete(this.leaves.keys().next().value);
        const leaf = range(offset, entry.length, header.tag)
          .then(({ bytes }) => directory(bytes, header.dirCompression)).catch((error) => {
            this.leaves.delete(offset);
            throw error;
          });
        this.leaves.set(offset, leaf);
      }
      entries = await this.leaves.get(offset);
    }
    throw new Error('Invalid map archive directory depth');
  }
}

function featureCode(tags, keys, values) {
  if (!tags) return undefined;
  const stream = new Protobuf(tags);
  while (stream.position < tags.length) {
    const key = stream.varint();
    const value = stream.varint();
    if (keys[key] === 'vt_code') return values[value];
  }
  return undefined;
}

function lineInsideTile(a, b, extent) {
  return !((a[0] <= 0 && b[0] <= 0) || (a[0] >= extent && b[0] >= extent) ||
    (a[1] <= 0 && b[1] <= 0) || (a[1] >= extent && b[1] >= extent));
}

function decodeGeometry(bytes, path, edges, extent, project) {
  const stream = new Protobuf(bytes);
  let x = 0;
  let y = 0;
  let start;
  let previous;
  const closeEdge = (a, b) => {
    if (!edges || !a || !b || !lineInsideTile(a.raw, b.raw, extent)) return;
    edges.moveTo(...a.projected);
    edges.lineTo(...b.projected);
  };
  while (stream.position < bytes.length) {
    const command = stream.varint();
    const op = command & 7;
    const count = Math.floor(command / 8);
    if (!count || count > bytes.length || ![1, 2, 7].includes(op)) throw new Error('Invalid map tile geometry');
    if (op === 7) {
      closeEdge(previous, start);
      path.closePath();
      previous = start;
      continue;
    }
    for (let i = 0; i < count; i += 1) {
      x += signed(stream.varint());
      y += signed(stream.varint());
      if (Math.abs(x) > extent * 3 || Math.abs(y) > extent * 3) throw new Error('Invalid map tile coordinate');
      const point = { raw: [x, y], projected: project(x, y) };
      if (op === 1) {
        path.moveTo(...point.projected);
        start = point;
      } else {
        path.lineTo(...point.projected);
        closeEdge(previous, point);
      }
      previous = point;
    }
  }
}

function readLayer(bytes, tile, paths) {
  const fields = [...new Protobuf(bytes).fields()];
  const name = decodeText.decode(fields.find(([key]) => key === 1)?.[1]);
  if (!CHANNELS.has(name)) return false;
  const extent = fields.find(([key]) => key === 5)?.[1] ?? 4096;
  if (!Number.isInteger(extent) || extent < 256 || extent > 65536) throw new Error('Invalid map tile extent');
  if (name === 'AdmArea') return true;
  const { x, y, count } = tile;
  const project = (a, b) => [longitude(x + a / extent, count), latitude(y + b / extent, count)];
  const keys = [];
  const values = [];
  for (const [key, value] of fields) {
    if (key === 3) keys.push(decodeText.decode(value));
    if (key === 4) {
      const tag = [...new Protobuf(value).fields()].find(([field]) => field >= 4 && field <= 6);
      values.push(tag?.[1]);
    }
  }
  let hasGeometry = false;
  for (const [key, value] of fields) {
    if (key !== 2) continue;
    const feature = new Map(new Protobuf(value).fields());
    const geometry = feature.get(4);
    if (!(geometry instanceof Uint8Array)) continue;
    if (name === 'WA' && feature.get(3) === 3) {
      const code = featureCode(feature.get(2), keys, values);
      const sea = code >= 5100 && code < 5200;
      decodeGeometry(geometry, paths.water, sea ? paths.waterEdges : null, extent, project);
      hasGeometry = true;
    }
    if (name === 'Cstline' && feature.get(3) === 2) {
      const code = featureCode(feature.get(2), keys, values);
      if (code !== 5101 && code !== 5103) continue;
      decodeGeometry(geometry, paths.coast, null, extent, project);
      paths.hasCoast = true;
      hasGeometry = true;
    }
    if (name === 'AdmBdry' && feature.get(3) === 2 && featureCode(feature.get(2), keys, values) === 1211) {
      decodeGeometry(geometry, paths.boundaries, null, extent, project);
    }
  }
  return hasGeometry || name === 'AdmBdry';
}

export function decodeBasemap(buffer, tile) {
  const paths = { water: new Path2D(), waterEdges: new Path2D(), coast: new Path2D(), boundaries: new Path2D(), hasCoast: false };
  let coverage = false;
  for (const [key, layer] of new Protobuf(new Uint8Array(buffer)).fields()) {
    if (key === 3) coverage = readLayer(layer, tile, paths) || coverage;
  }
  return coverage ? paths : null;
}

export class BasemapTiles {
  constructor(onChange) {
    this.onChange = onChange;
    this.cache = new Map();
    this.archive = new MapArchive();
    this.wanted = [];
    this.pending = 0;
  }

  tilesFor(map) {
    if (!map.width || !map.height) return [];
    const zh = Math.round(Math.log2((360 * map.view.scale) / 256));
    if (zh < 7) {
      this.wanted = [];
      return [];
    }
    const z = Math.min(13, zh);
    const count = 2 ** z;
    const [west, north] = map.coordinates([0, 0]);
    const [east, south] = map.coordinates([map.width, map.height]);
    const startX = Math.max(0, Math.floor(xIndex(west, count)));
    const endX = Math.min(count - 1, Math.floor(xIndex(east, count)));
    const startY = Math.max(0, Math.floor(yIndex(north, count)));
    const endY = Math.min(count - 1, Math.floor(yIndex(south, count)));
    const tiles = [];
    for (let y = startY; y <= endY; y += 1) {
      for (let x = startX; x <= endX; x += 1) {
        const key = z + '/' + x + '/' + y;
        tiles.push({
          key, x, y, count, z,
          west: longitude(x, count), east: longitude(x + 1, count),
          north: latitude(y, count), south: latitude(y + 1, count),
        });
      }
    }
    const midpointX = (startX + endX) / 2;
    const midpointY = (startY + endY) / 2;
    this.wanted = tiles.sort((a, b) => distanceFrom(a) - distanceFrom(b));
    function distanceFrom(tile) {
      return (tile.x - midpointX) ** 2 + (tile.y - midpointY) ** 2;
    }
    this.schedule();
    const available = [];
    for (const tile of tiles) {
      const entry = this.cache.get(tile.key);
      if (entry?.paths) {
        this.cache.delete(tile.key);
        this.cache.set(tile.key, entry);
        available.push({ ...tile, ...entry.paths });
        continue;
      }
      // Keep painting the previous zoom's parent tile while its detailed child arrives.
      for (let zParent = tile.z - 1; zParent >= 7; zParent -= 1) {
        const shrink = 2 ** (tile.z - zParent);
        const parent = this.cache.get(zParent + '/' + Math.floor(tile.x / shrink) + '/' + Math.floor(tile.y / shrink));
        if (parent?.paths) {
          available.push({ ...tile, ...parent.paths });
          break;
        }
      }
    }
    return available;
  }

  schedule() {
    for (const tile of this.wanted) {
      if (this.pending >= 6) break;
      if (this.cache.has(tile.key)) continue;
      this.cache.set(tile.key, { pending: true });
      this.pending += 1;
      this.load(tile);
    }
  }

  async load(tile) {
    let paths;
    try {
      const bytes = await this.archive.tile(tile);
      if (bytes) paths = decodeBasemap(bytes, tile);
    } catch {
      // The bundled basemap remains visible when the detailed tile is unavailable.
    } finally {
      this.cache.set(tile.key, { paths });
      this.pending -= 1;
      if (this.cache.size > MAX_CACHE) {
        const wanted = new Set(this.wanted.map(({ key }) => key));
        for (const [key, entry] of this.cache) {
          if (this.cache.size <= MAX_CACHE) break;
          if (!entry.pending && !wanted.has(key)) this.cache.delete(key);
        }
      }
      if (paths) this.onChange();
      this.schedule();
    }
  }
}
