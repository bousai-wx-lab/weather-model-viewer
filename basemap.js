const TILE_SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/optimal_bvmap-v1.pmtiles';
const TILE_LIMIT = 3_000_000;
const MAX_CACHE = 132;
const CHANNELS = new Set(['WA', 'Cstline', 'AdmBdry', 'AdmArea']);

export class Protobuf {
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
export const latitude = (tileY, count) => Math.atan(Math.sinh(Math.PI * (1 - 2 * tileY / count))) * (180 / Math.PI);
export const longitude = (tileX, count) => tileX * 360 / count - 180;
export const xIndex = (lon, count) => (lon + 180) * count / 360;
export const yIndex = (lat, count) => {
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

export function decodeGeometry(bytes, path, extent, project) {
  const stream = new Protobuf(bytes);
  let x = 0;
  let y = 0;
  while (stream.position < bytes.length) {
    const command = stream.varint();
    const op = command & 7;
    const count = Math.floor(command / 8);
    if (!count || count > bytes.length || ![1, 2, 7].includes(op)) throw new Error('Invalid map tile geometry');
    if (op === 7) {
      path.closePath();
      continue;
    }
    for (let i = 0; i < count; i += 1) {
      x += signed(stream.varint());
      y += signed(stream.varint());
      if (Math.abs(x) > extent * 3 || Math.abs(y) > extent * 3) throw new Error('Invalid map tile coordinate');
      const point = project(x, y);
      if (op === 1) {
        path.moveTo(...point);
      } else {
        path.lineTo(...point);
      }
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
      const sea = featureCode(feature.get(2), keys, values) === 5101;
      if (paths.water) {
        const water = new Path2D();
        decodeGeometry(geometry, water, extent, project);
        paths.water.addPath(water);
        if (sea) paths.sea.addPath(water);
      } else if (sea && paths.sea) {
        decodeGeometry(geometry, paths.sea, extent, project);
      }
      hasGeometry = true;
    }
    if (name === 'Cstline' && paths.coast && feature.get(3) === 2) {
      const code = featureCode(feature.get(2), keys, values);
      if (code !== 5101 && code !== 5103) continue;
      decodeGeometry(geometry, paths.coast, extent, project);
      paths.hasCoast = true;
      hasGeometry = true;
    }
    if (name === 'AdmBdry' && paths.boundaries && feature.get(3) === 2 && featureCode(feature.get(2), keys, values) === 1211) {
      decodeGeometry(geometry, paths.boundaries, extent, project);
    }
  }
  return hasGeometry || name === 'AdmBdry';
}

export function decodeBasemap(buffer, tile) {
  const paths = { water: new Path2D(), sea: new Path2D(), coast: new Path2D(), boundaries: new Path2D(), hasCoast: false };
  let coverage = false;
  for (const [key, layer] of new Protobuf(new Uint8Array(buffer)).fields()) {
    if (key === 3) coverage = readLayer(layer, tile, paths) || coverage;
  }
  return coverage ? paths : null;
}

const vectorArchive = new MapArchive();
const coastalTiles = new Map();
let geographicContext;

class GeographicLines {
  lines = [];
  moveTo(lon, lat) { this.lines.push([[lon, lat]]); }
  lineTo(lon, lat) { this.lines.at(-1).push([lon, lat]); }
  closePath() { this.lines.at(-1).push(this.lines.at(-1)[0]); }
}

export async function readCoastTile(tile) {
  const buffer = await vectorArchive.tile(tile);
  if (!buffer) return null;
  const paths = tile.z >= 14 ? { coast: new GeographicLines() } : { sea: new GeographicLines() };
  for (const [key, layer] of new Protobuf(new Uint8Array(buffer)).fields()) {
    if (key === 3) readLayer(layer, tile, paths);
  }
  return (paths.coast ?? paths.sea).lines.filter(line => line.length > 1);
}

export function containsGeographicPoint(path, [lon, lat]) {
  geographicContext ??= document.createElement('canvas').getContext('2d');
  return geographicContext.isPointInPath(path, lon, lat, 'evenodd');
}

export async function coastalSeaAt(point) {
  const z = 12;
  const count = 2 ** z;
  const x = Math.floor(xIndex(point[0], count));
  const y = Math.floor(yIndex(point[1], count));
  const key = x + '/' + y;
  if (!coastalTiles.has(key)) {
    if (coastalTiles.size >= 24) coastalTiles.delete(coastalTiles.keys().next().value);
    const tile = { z, x, y, count };
    const pending = vectorArchive.tile(tile).then((bytes) => bytes ? decodeBasemap(bytes, tile) : null).catch((error) => {
      if (coastalTiles.get(key) === pending) coastalTiles.delete(key);
      throw error;
    });
    coastalTiles.set(key, pending);
  }
  const paths = await coastalTiles.get(key);
  return paths !== null && containsGeographicPoint(paths.sea, point);
}

export const RASTER_ROOT = 'https://cyberjapandata.gsi.go.jp/xyz/';
export const RASTER_STYLES = {
  detail: { path: 'std', format: 'png', min: 2, max: 18 },
  terrain: { path: 'relief', format: 'png', min: 5, max: 15 },
  shade: { path: 'hillshademap', format: 'png', min: 2, max: 16 },
  aerial: { path: 'seamlessphoto', format: 'jpg', min: 2, max: 18 },
};

export function visibleTiles(map, z) {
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
      tiles.push({
        key: z + '/' + x + '/' + y, x, y, count, z,
        west: longitude(x, count), east: longitude(x + 1, count),
        north: latitude(y, count), south: latitude(y + 1, count),
      });
    }
  }
  const middleX = (startX + endX) / 2;
  const middleY = (startY + endY) / 2;
  const distance = ({ x, y }) => (x - middleX) ** 2 + (y - middleY) ** 2;
  return tiles.sort((a, b) => distance(a) - distance(b));
}

class TileCache {
  constructor(onChange, { min, max, parallel, cap, load, dispose }) {
    this.onChange = onChange;
    this.min = min;
    this.max = max;
    this.parallel = parallel;
    this.cap = cap;
    this.load = load;
    this.dispose = dispose;
    this.cache = new Map();
    this.wanted = [];
    this.pending = 0;
  }

  tilesFor(map, allowBelowMin = false) {
    const ideal = Math.round(Math.log2(360 * map.view.scale / 256));
    if (!map.width || !map.height || (!allowBelowMin && ideal < this.min)) {
      this.wanted = [];
      return [];
    }
    const zoom = Math.min(this.max, Math.max(this.min, ideal));
    this.wanted = visibleTiles(map, zoom);
    this.schedule();
    const available = [];
    for (const tile of this.wanted) {
      const entry = this.cache.get(tile.key);
      if (entry?.data) {
        this.cache.delete(tile.key);
        this.cache.set(tile.key, entry);
        available.push({ ...tile, ...entry.data });
        continue;
      }
      // Retain a cached parent only for the visible child's bounds while the child loads.
      for (let level = tile.z - 1; level >= this.min; level -= 1) {
        const shrink = 2 ** (tile.z - level);
        const parent = this.cache.get(level + '/' + Math.floor(tile.x / shrink) + '/' + Math.floor(tile.y / shrink));
        if (parent?.data) {
          available.push({ ...tile, ...parent.data });
          break;
        }
      }
    }
    return available;
  }

  schedule() {
    for (const tile of this.wanted) {
      if (this.pending >= this.parallel) break;
      if (this.cache.has(tile.key)) continue;
      this.cache.set(tile.key, { pending: true });
      this.pending += 1;
      this.receive(tile);
    }
  }

  async receive(tile) {
    let data;
    try {
      data = await this.load(tile);
    } catch {
      // The underlying map stays visible when the source is not available.
    } finally {
      this.cache.set(tile.key, { data });
      this.pending -= 1;
      if (this.cache.size > this.cap) {
        const wanted = new Set(this.wanted.map(({ key }) => key));
        for (const [key, entry] of this.cache) {
          if (this.cache.size <= this.cap) break;
          if (entry.pending || wanted.has(key)) continue;
          this.dispose?.(entry.data);
          this.cache.delete(key);
        }
      }
      if (data && this.wanted.some((item) => item.key === tile.key)) this.onChange();
      this.schedule();
    }
  }
}

export class BasemapTiles extends TileCache {
  constructor(onChange) {
    super(onChange, {
      min: 7, max: 16, parallel: 6, cap: MAX_CACHE,
      load: async (tile) => {
        const bytes = await vectorArchive.tile(tile);
        return bytes ? decodeBasemap(bytes, tile) : null;
      },
    });
  }
}

function rasterCache(style, onChange) {
  return new TileCache(onChange, {
    min: style.min, max: style.max, parallel: 5, cap: 72,
    load: async (tile) => {
      const response = await fetch(RASTER_ROOT + style.path + '/' + tile.key + '.' + style.format, {
        credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return null;
      const image = await createImageBitmap(await response.blob());
      if (image.width !== 256 || image.height !== 256) {
        image.close();
        return null;
      }
      return { image, source: tile };
    },
    dispose: (data) => data?.image.close(),
  });
}

export function drawRasterTile(context, map, tile) {
  const { image, source } = tile;
  const scale = source.count / tile.count;
  const sx = (tile.x * scale - source.x) * image.width;
  const sy = (tile.y * scale - source.y) * image.height;
  const size = image.width * scale;
  const [left] = map.pixel([tile.west, tile.north]);
  const [right] = map.pixel([tile.east, tile.north]);
  const round = (value) => Math.round(value * map.ratio) / map.ratio;
  const width = round(right) - round(left);
  // Geographic display uses linear latitude; transform short strips from Mercator.
  const strips = Math.max(1, Math.min(16, Math.ceil(size / 20)));
  for (let i = 0; i < strips; i += 1) {
    const y1 = latitude(tile.y + i / strips, tile.count);
    const y2 = latitude(tile.y + (i + 1) / strips, tile.count);
    const top = round(map.pixel([tile.west, y1])[1]);
    const bottom = round(map.pixel([tile.west, y2])[1]);
    if (bottom <= 0 || top >= map.height || bottom === top) continue;
    context.drawImage(image, sx, sy + i * size / strips, size, size / strips,
      round(left), top, width, bottom - top);
  }
}

export class RasterBasemap {
  constructor(onChange) {
    this.surface = document.createElement('canvas');
    this.context = this.surface.getContext('2d');
    this.caches = Object.fromEntries(Object.entries(RASTER_STYLES).map(([name, style]) =>
      [name, rasterCache(style, onChange)]));
  }

  paint(context, map, layers) {
    let detailTiles = [];
    const visible = new Map(layers);
    for (const [name, cache] of Object.entries(this.caches)) {
      if (!visible.get(name)) cache.wanted = [];
    }
    for (const [name, opacity] of layers) {
      const tiles = this.caches[name].tilesFor(map, true);
      if (!tiles.length) continue;
      if (name === 'detail' && opacity >= .5) detailTiles = tiles;
      const { surface, context: buffer } = this;
      if (surface.width !== map.canvas.width || surface.height !== map.canvas.height) {
        surface.width = map.canvas.width;
        surface.height = map.canvas.height;
      }
      buffer.setTransform(map.ratio, 0, 0, map.ratio, 0, 0);
      buffer.clearRect(0, 0, map.width, map.height);
      for (const tile of tiles) drawRasterTile(buffer, map, tile);
      context.save();
      context.globalAlpha = opacity;
      context.drawImage(surface, 0, 0, map.width, map.height);
      context.restore();
    }
    return detailTiles;
  }
}
