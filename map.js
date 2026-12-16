import { BasemapTiles, RasterBasemap, coastalSeaAt, containsGeographicPoint } from './basemap.js?v=gsm-native-times';
import { cellIndex, combinedSnowField, elementScale, fieldAt, gridSample, ISOTACH_LEVELS, isMoistureTemperature, KNOTS_PER_MPS, NO_CONVECTION_LEVEL, OUTSIDE_INDEX_DOMAIN, paletteColor, placeNumber, rainSnowField, reading, WET_AREA_LIMIT } from './layers.js?v=place-numbers-1';
import {
  EDITABLE_LAYER_COLORS, fieldContourFeatures, heightFeatures, highlightedContourFeatures, isHighlightedContour,
  isotachFeatures, isotachSpeedAt, jetAxisFeatures, nearPressureCenter, paintHighlightedContourLabels,
  paintIsobars, paintJetAxes, paintPressureStamps, paintUpperContours,
  pressureFeatures, smoothThermalGrid, visiblePressureCenters, WindAnimation, WindBarbTiles, windSampler, windSpeedContourFeatures,
  withContourColor,
} from './overlays.js?v=wind-barb-tiles';

const LON_SCALE = Math.cos(36 * Math.PI / 180);
const MAX_MAP_SCALE = 18_000;
const JAPAN_BOUNDS = [125, 147, 25, 46];
const LAND_COLORS = { land: '#262f38', water: '#131b25' };
const DEFAULT_COASTLINE = { kind: 'coastline', opacity: 1, automatic: true };
const DEFAULT_PREFECTURES = { kind: 'prefectures', opacity: 1 };
const MASK_COLORS = { land: '#fff', water: '#000' };
const PLACES = [
  [141.35, 43.06, '札幌', 0], [140.74, 41.77, '函館', 42], [140.74, 40.82, '青森', 40],
  [141.15, 39.70, '盛岡', 62], [140.87, 38.27, '仙台', 0], [140.47, 37.76, '福島', 64],
  [139.02, 37.92, '新潟', 34], [139.69, 35.69, '東京', 0], [140.47, 36.37, '水戸', 72],
  [139.88, 36.56, '宇都宮', 100], [139.06, 36.39, '前橋', 82], [138.57, 35.66, '甲府', 90],
  [138.18, 36.65, '長野', 55], [136.66, 36.56, '金沢', 53], [138.38, 34.98, '静岡', 73],
  [136.90, 35.18, '名古屋', 0], [135.77, 35.01, '京都', 100], [135.50, 34.69, '大阪', 0],
  [133.05, 35.47, '松江', 57], [134.04, 34.34, '高松', 100], [132.46, 34.39, '広島', 0],
  [133.53, 33.56, '高知', 60], [130.40, 33.60, '福岡', 0], [130.71, 32.80, '熊本', 84],
  [130.56, 31.60, '鹿児島', 42], [127.68, 26.21, '那覇', 0],
];
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

function recentDrawing(cache, key, limit, create) {
  const drawing = cache.get(key) ?? create();
  cache.delete(key);
  cache.set(key, drawing);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return drawing;
}

const fieldImageKey = (element, frame, fillSteps, rainSnowMode) =>
  [element, frame, fillSteps, rainSnowMode ? 'rain-snow' : ''].join('/');

function makePath(lines, closed) {
  const path = new Path2D();
  for (const points of lines) {
    path.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) path.lineTo(points[i][0], points[i][1]);
    if (closed) path.closePath();
  }
  return path;
}

function strokeCoastline(context, path, scale, color = EDITABLE_LAYER_COLORS.coastline) {
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.lineWidth = 3.9 / scale;
  context.strokeStyle = '#e4edf5';
  context.stroke(path);
  context.lineWidth = 2.3 / scale;
  context.strokeStyle = color;
  context.stroke(path);
}

function rasterize(grid, element, fields, spec, thermal, hideMissing) {
  const [, , , , width, height] = grid;
  const raster = document.createElement('canvas');
  raster.width = width;
  raster.height = height;
  const context = raster.getContext('2d');
  const pixels = context.createImageData(width, height);
  const palette = new Map();
  const snowField = combinedSnowField(element);
  const snowSpec = snowField ? elementScale(snowField) : null;
  const snowPalette = snowSpec && new Map();
  let snowPixels;
  for (let y = 0; y < height; y += 1) {
    const rowOffset = (height - 1 - y) * width;
    for (let x = 0; x < width; x += 1) {
      const source = rowOffset + x;
      const field = snowField ? rainSnowField(fields, source, snowField) : element;
      const sample = fields[field]?.[source];
      if (sample === NO_CONVECTION_LEVEL || sample === OUTSIDE_INDEX_DOMAIN) continue;
      const value = element === 'wind' ? Math.round(Math.hypot(fieldAt(fields.u, source), fieldAt(fields.v, source)) * 10) / 10
        : thermal?.[source] ?? fieldAt(fields[field], source, spec.scale);
      if (element === 'wet_area') {
        if (value < WET_AREA_LIMIT && value >= 0) {
          const target = 4 * (y * width + x);
          pixels.data.set([255, 255, 255, Math.round(255 * (1 - value / WET_AREA_LIMIT))], target);
        }
        continue;
      }
      if (hideMissing && !Number.isFinite(value)) continue;
      const snowCell = snowField && field === snowField;
      const cellPalette = snowCell ? snowPalette : palette;
      if (!cellPalette.has(value)) {
        const color = paletteColor(snowCell ? snowSpec : spec, value);
        cellPalette.set(value, color ? Number.parseInt(color.slice(1), 16) : null);
      }
      const rgb = cellPalette.get(value);
      if (rgb === null) continue;
      const target = 4 * (y * width + x);
      pixels.data[target] = rgb >> 16;
      pixels.data[target + 1] = (rgb >> 8) & 255;
      pixels.data[target + 2] = rgb & 255;
      pixels.data[target + 3] = Number.isFinite(value) ? 255 : 163;
      if ((field === 'snow' || field === 'snow_upper') && Number.isFinite(value)) {
        snowPixels ??= context.createImageData(width, height);
        snowPixels.data[target + 3] = 255;
      }
    }
  }
  context.putImageData(pixels, 0, 0);
  let snowMask;
  if (snowPixels) {
    snowMask = document.createElement('canvas');
    snowMask.width = width;
    snowMask.height = height;
    snowMask.getContext('2d').putImageData(snowPixels, 0, 0);
  }
  return { image: raster, snowMask };
}

function rasterizeIsotachs(grid, speed, spec) {
  const [, , dx, dy, width, height] = grid;
  const samples = Math.max(4, Math.round(16 * Math.max(dx, dy)));
  const raster = document.createElement('canvas');
  raster.width = (width - 1) * samples;
  raster.height = (height - 1) * samples;
  const context = raster.getContext('2d');
  const image = context.createImageData(raster.width, raster.height);
  const colors = spec.colors.map((color) => Number.parseInt(color.slice(1), 16));
  for (let y = 0; y < raster.height; y += 1) {
    const row = height - 1 - (y + .5) / samples;
    for (let x = 0; x < raster.width; x += 1) {
      const speedKt = isotachSpeedAt(grid, speed, (x + .5) / samples, row);
      const band = spec.limits.findLastIndex((limit) => speedKt >= limit);
      if (band < 0) continue;
      const rgb = colors[band];
      const i = 4 * (y * raster.width + x);
      image.data[i] = rgb >> 16;
      image.data[i + 1] = (rgb >> 8) & 255;
      image.data[i + 2] = rgb & 255;
      image.data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return raster;
}

export function weatherDrawOrder(layers) {
  const coast = layers.find(({ kind }) => kind === 'coastline');
  if (!coast?.automatic) return layers;
  const prefectures = [];
  const stations = [];
  const fills = [];
  const lines = [];
  for (const layer of layers) {
    if (layer === coast) continue;
    if (layer.kind === 'prefectures') {
      prefectures.push(layer);
    } else if (layer.kind === 'amedas') {
      stations.push(layer);
    } else if (layer.kind !== 'raster') {
      lines.push(layer);
    } else if (layer.contours || (layer.element === 'wind' && ISOTACH_LEVELS.includes(layer.level))) {
      if (layer.filled !== false) fills.push({ ...layer, pass: 'fill' });
      lines.push({ ...layer, pass: 'line' });
    } else {
      fills.push(layer);
    }
  }
  return [...fills, ...prefectures, coast, ...lines, ...stations];
}

export class WeatherMap {
  constructor(canvas, annotationCanvas, scaleLabel, callbacks) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.annotationCanvas = annotationCanvas;
    this.annotationContext = annotationCanvas.getContext('2d');
    this.scaleLabel = scaleLabel;
    this.callbacks = callbacks;
    this.view = { lon: 136, lat: 35.5, scale: 1 };
    this.fit = true;
    this.width = this.height = 0;
    this.pointers = new Map();
    this.images = new Map();
    this.contours = new Map();
    this.thermalGrids = new Map();
    this.isotachs = new Map();
    this.basemap = new BasemapTiles(() => this.draw());
    this.rasterBasemap = new RasterBasemap(() => this.draw());
    this.rasterLayers = [];
    this.amedasStations = [];
    this.placeValues = [];
    this.overlayAnimations = new Map();
    this.windBarbs = new WindBarbTiles(this);
    this.stackCanvases = [];
    this.weatherOverlays = [DEFAULT_PREFECTURES, DEFAULT_COASTLINE];
    this.frameRequest = 0;
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
      const anchor = this.position(event);
      this.zoomAt(anchor, Math.exp(clamp(-event.deltaY * multiplier / 420, -.55, .55)));
    }, { passive: false });
    canvas.addEventListener('dblclick', (event) => {
      clearTimeout(this.selectDelay);
      if (!this.callbacks.doubleSelect?.()) this.zoomAt(this.position(event), 1.55);
    });
    canvas.addEventListener('pointerdown', (event) => this.startGesture(event));
    canvas.addEventListener('pointermove', (event) => this.moveGesture(event));
    canvas.addEventListener('pointerup', (event) => this.endGesture(event, true));
    canvas.addEventListener('pointercancel', (event) => this.endGesture(event, false));
    canvas.addEventListener('lostpointercapture', (event) => this.endGesture(event, false));
    canvas.addEventListener('pointerleave', () => this.callbacks.hover(null));
    canvas.addEventListener('keydown', (event) => this.key(event));
  }

  setGeometry(geometry) {
    this.land = makePath(geometry.coast, true);
    this.ocean = makePath(geometry.ocean ?? [], true);
    this.borders = makePath(geometry.prefectures, false);
    this.contourLand = null;
    this.draw();
  }

  async seaAt(point) {
    return (this.ocean && containsGeographicPoint(this.ocean, point)) || coastalSeaAt(point);
  }

  copyDisplayFrom(source) {
    this.land = source.land;
    this.borders = source.borders;
    this.contourLand = null;
    this.setPlaceLabels(source.showPlaceLabels);
    this.setPlaceValues(source.placeValues);
    this.setAmedasStations(source.amedasStations);
    this.setRasterLayers(source.rasterLayers);
    this.setLayers(source.weatherOverlays);
  }

  followView(source) {
    this.fit = source.fit;
    this.view = { ...source.view };
    if (this.fit) this.fitJapan();
    this.callbacks.hover(null);
    this.draw();
  }

  setLayers(overlays) {
    this.weatherOverlays = overlays;
    this.draw();
  }

  setRasterLayers(layers) {
    this.rasterLayers = layers;
    this.draw();
  }

  setPlaceLabels(visible) {
    this.showPlaceLabels = visible;
    this.draw();
  }

  setPlaceValues(choices) {
    this.placeValues = choices;
    this.draw();
  }

  // Resolve the current frame on every redraw, including copied maps in
  // Sounding and cross sections. Never retain a previous frame's values.
  placeValueLayers() {
    const values = [];
    for (const [row, { element, level }] of this.placeValues.entries()) {
      const layer = this.weatherOverlays.find(l => l.element === element && l.level === level && l.fields);
      if (layer) values.push({ layer, row });
    }
    return values;
  }

  pointReading(layer, point) {
    const { grid, fields, element, level } = layer;
    const cell = cellIndex(grid, point);
    if (!cell) return;
    if (isMoistureTemperature(element)) {
      const value = this.moistureTemperatureAt(layer, point);
      return Number.isFinite(value) ? { value, label: value.toFixed(2) + ' ℃' } : undefined;
    }
    return reading(element, fields, cell, level);
  }

  pointLabel(layer, point) {
    const label = this.pointReading(layer, point)?.label;
    if (label !== '欠測') return label;
  }

  placeReading(layer, point) {
    const result = this.pointReading(layer, point);
    if (!result) return;
    const { element, level } = layer;
    let value = result.value;
    if (element === 'precipitation_phase' && result.label === '降水なし') value = 0;
    if (!Number.isFinite(value)) return;
    if (element === 'wind' && ISOTACH_LEVELS.includes(level)) value *= KNOTS_PER_MPS;
    return { text: placeNumber(value), snow: Boolean(combinedSnowField(element) && result.colorElement !== element) };
  }

  setAmedasStations(stations) {
    this.amedasStations = stations;
    this.draw();
  }

  setPin(point, reveal = false) {
    this.pin = point;
    this.revealPin = reveal;
    this.draw();
  }

  setSectionRoute(points) {
    this.sectionRoute = points;
    this.draw();
  }

  centerOn(point, scale = this.view.scale) {
    this.place(point, [this.width / 2, this.height / 2], scale);
  }

  resetView() {
    this.fit = true;
    this.fitJapan();
    this.callbacks.hover(null);
    this.draw();
    this.callbacks.viewChange?.(this);
  }

  fitJapan() {
    if (!this.width || !this.height) return;
    const [west, east, south, north] = JAPAN_BOUNDS;
    const padding = this.width < 600 ? 26 : 70;
    this.view = {
      lon: (east + west) / 2,
      lat: (north + south) / 2,
      scale: Math.max(1, Math.min((this.width - padding) / ((east - west) * LON_SCALE), (this.height - 86) / (north - south))),
    };
  }

  resize() {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (!width || !height) {
      if (this.width && this.height) {
        this.width = this.height = 0;
        for (const animation of this.overlayAnimations.values()) animation.setView(null, 0, '');
      }
      return;
    }
    if (width === this.width && height === this.height && ratio === this.ratio) return;
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    for (const canvas of [this.canvas, this.annotationCanvas]) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    if (this.fit) this.fitJapan();
    this.callbacks.hover(null);
    this.draw();
  }

  position(event) {
    const rect = this.canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  pixel([lon, lat]) {
    const { scale, lon: cx, lat: cy } = this.view;
    return [this.width / 2 + (lon - cx) * scale * LON_SCALE, this.height / 2 - (lat - cy) * scale];
  }

  coordinates([x, y]) {
    const { scale, lon, lat } = this.view;
    return [lon + (x - this.width / 2) / (scale * LON_SCALE), lat - (y - this.height / 2) / scale];
  }

  place(anchorCoordinates, pixel, scale) {
    this.fit = false;
    this.view = {
      scale,
      lon: clamp(anchorCoordinates[0] - (pixel[0] - this.width / 2) / (scale * LON_SCALE), 115, 157),
      lat: clamp(anchorCoordinates[1] + (pixel[1] - this.height / 2) / scale, 19, 51),
    };
    this.callbacks.hover(null);
    this.draw();
    this.callbacks.viewChange?.(this);
  }

  zoomAt(anchor, factor, target = anchor) {
    const min = Math.max(1, Math.min(this.width / 45, this.height / 40));
    this.place(this.coordinates(anchor), target, clamp(this.view.scale * factor, min, MAX_MAP_SCALE));
  }

  zoom(factor) {
    this.zoomAt([this.width / 2, this.height / 2], factor);
  }

  startGesture(event) {
    if (event.button !== 0 || this.pointers.size >= 2 || this.pointDrag) return;
    const position = this.position(event);
    this.canvas.setPointerCapture(event.pointerId);
    if (!this.pointers.size) {
      const drag = this.callbacks.pointDrag?.(position, event);
      if (drag) {
        clearTimeout(this.selectDelay);
        this.pointDrag = { ...drag, pointerId: event.pointerId };
        this.callbacks.hover(null);
        return;
      }
      this.origin = position;
      this.moved = false;
    } else {
      this.moved = true;
    }
    this.pointers.set(event.pointerId, position);
    this.callbacks.hover(null);
  }

  moveGesture(event) {
    const previous = this.pointers.get(event.pointerId);
    const position = this.position(event);
    if (this.pointDrag) {
      if (event.pointerId === this.pointDrag.pointerId) this.pointDrag.move(position, event);
      return;
    }
    if (!previous) {
      if (!this.pointers.size && event.pointerType === 'mouse') this.callbacks.hover(this.coordinates(position), position);
      return;
    }
    const other = [...this.pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
    if (other) {
      const factor = distance(position, other) / Math.max(1, distance(previous, other));
      this.zoomAt(midpoint(previous, other), factor, midpoint(position, other));
    } else {
      if (!this.moved && distance(position, this.origin) < 5) return;
      this.moved = true;
      this.place(this.coordinates(previous), position, this.view.scale);
    }
    this.pointers.set(event.pointerId, position);
  }

  endGesture(event, maySelect) {
    if (this.pointDrag?.pointerId === event.pointerId) {
      const drag = this.pointDrag;
      this.pointDrag = null;
      if (maySelect) drag.move(this.position(event), event);
      drag.end(maySelect);
      return;
    }
    if (!this.pointers.delete(event.pointerId)) return;
    if (!maySelect || this.moved || this.pointers.size) return;
    const point = this.coordinates(this.position(event));
    if (event.pointerType === 'mouse' && !this.callbacks.immediateSelection?.()) {
      clearTimeout(this.selectDelay);
      this.callbacks.prime?.(point);
      this.selectDelay = setTimeout(() => this.callbacks.select(point, event), 240);
    } else {
      this.callbacks.select(point, event);
    }
  }

  key(event) {
    if (event.key === 'Escape' && this.pointDrag) {
      const { pointerId } = this.pointDrag;
      this.endGesture({ pointerId }, false);
      if (this.canvas.hasPointerCapture(pointerId)) this.canvas.releasePointerCapture(pointerId);
      event.preventDefault();
      return;
    }
    if (this.callbacks.actionKey?.(event)) {
      event.preventDefault();
      return;
    }
    const center = [this.width / 2, this.height / 2];
    if (event.key === '+' || event.key === '=') {
      this.zoom(1.45);
    } else if (event.key === '-' || event.key === '−') {
      this.zoom(1 / 1.45);
    } else if (event.key === 'Home') {
      this.callbacks.reset();
    } else if (event.key === 'Enter' || event.key === ' ') {
      this.callbacks.select(this.coordinates(center));
    } else {
      return;
    }
    event.preventDefault();
  }

  draw() {
    if (!this.frameRequest) this.frameRequest = requestAnimationFrame(() => this.paint());
  }

  paint() {
    this.frameRequest = 0;
    const { context, width, height, ratio } = this;
    if (!width || !height) return;
    if (this.pin && this.revealPin) {
      this.revealPin = false;
      const [x, y] = this.pixel(this.pin);
      const marginX = Math.min(30, width / 2);
      const marginY = Math.min(60, height / 2);
      if (x < marginX || x > width - marginX || y < marginY || y > height - marginY) {
        this.place(this.pin, [clamp(x, marginX, width - marginX), clamp(y, marginY, height - marginY)], this.view.scale);
      }
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = '#131b25';
    context.fillRect(0, 0, width, height);
    const tiles = this.basemap.tilesFor(this);
    if (this.land) this.paintBorders(true, []);
    this.paintDetail(tiles, true);
    const detailTiles = this.rasterBasemap.paint(context, this, this.rasterLayers);
    const foregroundBoundaries = this.weatherOverlays.some(({ kind, element, level }) =>
      kind === 'raster' && elementScale(element, level).foregroundBoundaries);
    if (!foregroundBoundaries) {
      this.paintGraticule();
    }
    const values = this.placeValueLayers();
    const labels = values.length ? { values, boxes: this.mapControlBoxes(
      '.map-caption, .map-quantities, .map-buttons, .map-layer-summary, .map-bottom > *'
    ) } : null;
    this.annotationContext.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.annotationContext.clearRect(0, 0, width, height);
    if (foregroundBoundaries) {
      this.paintGraticule(this.annotationContext);
    }
    this.paintWeatherStack(tiles, detailTiles, labels);
    this.callbacks.paintAnnotations?.(this.annotationContext);
    if (this.sectionRoute) this.paintSectionRoute();
    if (this.pin) this.paintPin();
    this.paintScale();
  }

  paintWeatherStack(tiles, detailTiles, labels) {
    this.windBarbs.beginFrame();
    const background = this.context;
    const stack = weatherDrawOrder(this.weatherOverlays);
    const placed = [];
    const stamps = stack.find((layer) => layer.kind === 'pressure-stamps' && layer.opacity > 0);
    const centers = stamps ? visiblePressureCenters(this.contourFeatures(stamps).centers, this) : [];
    // Reserve space on the annotation canvas for cities before the denser
    // station network. Station symbols keep their chosen drawing order.
    if (this.land && this.showPlaceLabels) this.paintPlaces(centers, detailTiles, labels);
    const isobars = stack.some((layer) => layer.kind === 'pressure' && layer.opacity > 0);
    const highlightedLabels = stack.some((layer) => isHighlightedContour(layer.kind))
      ? this.highlightedLabelPlacement(stack, tiles, centers) : null;
    const canvases = [];
    const activeAnimations = new Set();
    let staticCount = 0;
    let requiresCanvas = false;

    const insertMotion = (layer, sample) => {
      const { id } = layer;
      activeAnimations.add(id);
      let animation = this.overlayAnimations.get(id);
      if (!animation) {
        const canvas = document.createElement('canvas');
        canvas.className = 'weather-motion';
        canvas.setAttribute('aria-hidden', 'true');
        animation = new WindAnimation(canvas, this);
        this.overlayAnimations.set(id, animation);
      }
      animation.setView(sample, layer.opacity, layer.frame, layer.color);
      canvases.push(animation.canvas);
      requiresCanvas = true;
    };

    try {
      for (const layer of stack) {
        if (layer.kind === 'animation') {
          insertMotion(layer, windSampler(layer.grid, layer.fields.u, layer.fields.v));
          continue;
        }
        if (requiresCanvas) {
          this.context = this.clearStackCanvas(staticCount++);
          canvases.push(this.context.canvas);
          requiresCanvas = false;
        }
        const fill = layer.pass !== 'line' && layer.filled !== false;
        const lines = layer.pass !== 'fill';
        if (layer.kind === 'coastline') {
          if (this.land && layer.opacity > 0) this.paintCoastLayer(tiles, layer.opacity, layer.color);
        } else if (layer.kind === 'prefectures') {
          if (layer.opacity > 0) this.paintPrefectures(tiles, layer.opacity);
        } else if (layer.kind === 'amedas') {
          if (layer.opacity > 0 && this.amedasStations.length) this.paintAmedas(centers, layer.opacity, labels);
        } else if (layer.kind === 'raster') {
          if (layer.element === 'wind' && ISOTACH_LEVELS.includes(layer.level)) {
            this.paintIsotachs(layer, placed, { fill, lines });
          } else {
            if (fill) this.paintField(layer, layer.opacity);
            if (lines && layer.contours) {
              this.paintContours(layer, tiles, placed, layer.opacity);
            }
          }
        } else if (layer.kind === 'barbs' || layer.kind === 'jet-axis') {
          this.paintWindOverlay(layer, placed);
        } else if (layer.element === 'pressure') {
          const c = this.context;
          c.save();
          c.globalAlpha = layer.opacity;
          if (layer === stamps) paintPressureStamps(c, centers, isobars);
          if (layer.kind === 'pressure') paintIsobars(c, this.contourFeatures(layer), this, placed, centers, layer.color);
          c.restore();
        } else {
          this.paintContours(layer, tiles, placed, layer.opacity, highlightedLabels);
        }
      }
    } finally {
      this.context = background;
    }
    this.windBarbs.endFrame();

    for (const [id, animation] of this.overlayAnimations) {
      if (activeAnimations.has(id)) continue;
      animation.dispose();
      animation.canvas.remove();
      this.overlayAnimations.delete(id);
    }
    for (const unused of this.stackCanvases.splice(staticCount)) unused.canvas.remove();

    let nextCanvas = this.annotationCanvas;
    for (const canvas of canvases.reverse()) {
      if (canvas.nextElementSibling !== nextCanvas) nextCanvas.before(canvas);
      nextCanvas = canvas;
    }
  }

  clearStackCanvas(index) {
    if (!this.stackCanvases[index]) {
      const canvas = document.createElement('canvas');
      canvas.className = 'weather-stack-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      this.stackCanvases[index] = canvas.getContext('2d');
    }
    const context = this.stackCanvases[index];
    if (context.canvas.width !== this.canvas.width) context.canvas.width = this.canvas.width;
    if (context.canvas.height !== this.canvas.height) context.canvas.height = this.canvas.height;
    context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    context.clearRect(0, 0, this.width, this.height);
    return context;
  }

  mapControlBoxes(selector) {
    const mapBox = this.canvas.getBoundingClientRect();
    return [...this.canvas.parentElement.querySelectorAll(selector)]
      .filter((control) => !control.hidden).map((control) => {
        const box = control.getBoundingClientRect();
        return [box.left - mapBox.left, box.top - mapBox.top, box.right - mapBox.left, box.bottom - mapBox.top];
      });
  }

  highlightedLabelPlacement(stack, tiles, centers) {
    const blocked = this.mapControlBoxes('.map-caption, .map-quantities, .map-buttons, .map-bottom, #map-message');
    const reserved = [];
    for (const layer of stack) {
      if (layer.kind === 'pressure' && layer.opacity > 0) {
        const features = this.contourFeatures(layer);
        reserved.push(...features.labels.map(({ point }) => this.pixel(point)));
      }
      if (layer.kind === 'jet-axis') {
        for (const axis of this.jetFeatures(layer)) reserved.push(...axis.map((point) => this.pixel(point)));
      }
    }
    return { mask: this.contourLandMask(tiles), blocked, centers, reserved };
  }

  windAnalysis({ frame, grid, fields: { u, v }, contourInterval }) {
    return recentDrawing(this.isotachs, [frame, contourInterval].join('/'), 8,
      () => isotachFeatures(grid, u, v, contourInterval));
  }

  jetFeatures(layer) {
    const analysis = this.windAnalysis(layer);
    analysis.axes ??= jetAxisFeatures(layer.grid, analysis);
    return analysis.axes;
  }

  paintIsotachs(layer, placed, { fill, lines }) {
    if (!layer.fields.u || !layer.fields.v) return;
    const analysis = this.windAnalysis(layer);
    const [west, south, dx, dy, width, height] = layer.grid;
    const c = this.context;
    c.save();
    c.globalAlpha = layer.opacity;
    if (fill) {
      if (!analysis.fill || analysis.fillSteps !== layer.fillSteps) {
        analysis.fill = rasterizeIsotachs(layer.grid, analysis.speed, elementScale('wind', layer.level, layer.fillSteps));
        analysis.fillSteps = layer.fillSteps;
      }
      const [left, top] = this.pixel([west, south + dy * (height - 1)]);
      const [right, bottom] = this.pixel([west + dx * (width - 1), south]);
      c.imageSmoothingEnabled = true;
      c.drawImage(analysis.fill, left, top, right - left, bottom - top);
    }
    if (lines) paintUpperContours(c, withContourColor(analysis, layer.color), this, null, placed);
    c.restore();
  }

  paintWindOverlay(layer, placedLabels) {
    const c = this.context;
    if (layer.opacity <= 0) return;
    c.save();
    c.globalAlpha = layer.opacity;
    if (layer.kind === 'jet-axis') paintJetAxes(c, this.jetFeatures(layer), this, placedLabels);
    else this.windBarbs.paint(c, layer);
    c.restore();
  }

  tileRect(context, { west, north, east, south }) {
    const [left, top] = this.pixel([west, north]);
    const [right, bottom] = this.pixel([east, south]);
    context.rect(left, top, right - left, bottom - top);
  }

  paintPrefectures(tiles, opacity) {
    const context = this.context;
    context.save();
    context.globalAlpha = opacity;
    if (this.land) this.paintBorders(false, tiles, context);
    this.paintDetail(tiles, false, context);
    context.restore();
  }

  paintDetail(tiles, land, c = this.context, colors = LAND_COLORS) {
    const [originX, originY] = this.pixel([0, 0]);
    const { scale } = this.view;
    for (const tile of tiles) {
      c.save();
      c.beginPath();
      this.tileRect(c, tile);
      c.clip();
      if (land) {
        c.fillStyle = colors.land;
        c.fillRect(0, 0, this.width, this.height);
      }
      c.translate(originX, originY);
      c.scale(scale * LON_SCALE, -scale);
      if (land) {
        c.fillStyle = colors.water;
        c.fill(tile.water);
      } else {
        c.lineWidth = .77 / scale;
        c.strokeStyle = '#677e90';
        c.stroke(tile.boundaries);
      }
      c.restore();
    }
  }

  clipOutsideTiles(context, tiles) {
    if (!tiles.length) return;
    context.beginPath();
    context.rect(0, 0, this.width, this.height);
    for (const tile of tiles) this.tileRect(context, tile);
    context.clip('evenodd');
  }

  paintBorders(land, tiles, c = this.context, colors = LAND_COLORS) {
    const [originX, originY] = this.pixel([0, 0]);
    const { scale } = this.view;
    c.save();
    this.clipOutsideTiles(c, tiles);
    c.translate(originX, originY);
    c.scale(scale * LON_SCALE, -scale);
    if (land) {
      c.fillStyle = colors.land;
      c.fill(this.land, 'evenodd');
    } else {
      c.lineWidth = .55 / scale;
      c.strokeStyle = '#6a7b8a';
      c.stroke(this.borders);
    }
    c.restore();
  }

  paintCoastLayer(tiles, opacity, color) {
    if (opacity === 1) {
      this.paintCoastlines(tiles, this.context, color);
      return;
    }
    const raster = this.coastRaster ??= document.createElement('canvas');
    if (raster.width !== this.canvas.width) raster.width = this.canvas.width;
    if (raster.height !== this.canvas.height) raster.height = this.canvas.height;
    const coast = raster.getContext('2d');
    coast.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    coast.clearRect(0, 0, this.width, this.height);
    this.paintCoastlines(tiles, coast, color);
    this.context.save();
    this.context.globalAlpha = opacity;
    this.context.drawImage(raster, 0, 0, this.width, this.height);
    this.context.restore();
  }

  paintCoastlines(tiles, c, color) {
    const [originX, originY] = this.pixel([0, 0]);
    const { scale } = this.view;
    const detailedCoasts = tiles.filter((tile) => tile.hasCoast);
    c.save();
    this.clipOutsideTiles(c, detailedCoasts);
    c.translate(originX, originY);
    c.scale(scale * LON_SCALE, -scale);
    strokeCoastline(c, this.land, scale, color);
    c.restore();
    for (const tile of detailedCoasts) {
      c.save();
      c.beginPath();
      this.tileRect(c, tile);
      c.clip();
      c.translate(originX, originY);
      c.scale(scale * LON_SCALE, -scale);
      strokeCoastline(c, tile.coast, scale, color);
      c.restore();
    }
  }

  paintGraticule(c = this.context) {
    const [west, north] = this.coordinates([0, 0]);
    const [east, south] = this.coordinates([this.width, this.height]);
    const step = this.view.scale > 420 ? .25 : this.view.scale > 200 ? .5 : this.view.scale > 75 ? 1 : this.view.scale > 32 ? 2 : 5;
    c.strokeStyle = '#92a8bb24';
    c.lineWidth = 1;
    c.beginPath();
    for (let lon = Math.ceil(west / step) * step; lon <= east; lon += step) {
      const [x] = this.pixel([lon, 0]);
      c.moveTo(x, 0);
      c.lineTo(x, this.height);
    }
    for (let lat = Math.ceil(south / step) * step; lat <= north; lat += step) {
      const [, y] = this.pixel([0, lat]);
      c.moveTo(0, y);
      c.lineTo(this.width, y);
    }
    c.stroke();
  }

  thermalField({ fields, element, grid, frame, level }) {
    return recentDrawing(this.thermalGrids, [element, frame].join('/'), 24,
      () => smoothThermalGrid(grid, fields[element], elementScale(element, level).scale));
  }

  moistureTemperatureAt(layer, point) {
    const [west, south, dx, dy, width, height] = layer.grid;
    const [lon, lat] = point;
    // The outer half of the boundary cells is painted with the edge value.
    const sample = [clamp(lon, west, west + dx * (width - 1)), clamp(lat, south, south + dy * (height - 1))];
    return gridSample(layer.grid, sample)(this.thermalField(layer));
  }

  paintField(layer, opacity) {
    const { fields, element, grid, frame, level, fillSteps, rainSnowMode, hideMissing = false } = layer;
    const snowField = combinedSnowField(element);
    if (element === 'wind' ? !fields.u || !fields.v
      : snowField ? !fields.rain : !fields[element]) return;
    const c = this.context;
    const [west, south, dx, dy, nx, ny] = grid;
    const [x1, y1] = this.pixel([west - dx / 2, south + (ny - .5) * dy]);
    const [x2, y2] = this.pixel([west + (nx - .5) * dx, south - dy / 2]);
    const key = fieldImageKey(element, frame, fillSteps, rainSnowMode);
    const smooth = element === 'theta_e' || element === 'upper_temperature' || isMoistureTemperature(element);
    const { image, snowMask } = recentDrawing(this.images, key, 40, () => {
      const spec = elementScale(element, level, fillSteps, rainSnowMode);
      return rasterize(grid, element, fields, spec, smooth ? this.thermalField(layer) : null, hideMissing);
    });
    if (element === 'wet_area') {
      this.paintWetArea(image, opacity, x1, y1, x2 - x1, y2 - y1);
      return;
    }
    c.save();
    c.globalAlpha = opacity;
    c.imageSmoothingEnabled = smooth;
    c.drawImage(image, x1, y1, x2 - x1, y2 - y1);
    c.restore();
    if (snowMask) this.paintSnowDots(snowMask, opacity, x1, y1, x2 - x1, y2 - y1);
  }

  paintWetArea(image, opacity, x, y, width, height) {
    const c = this.context;
    c.save();
    c.imageSmoothingEnabled = false;
    c.globalAlpha = .84 * opacity;
    c.drawImage(image, x, y, width, height);
    c.restore();

    if (!this.wetPattern) {
      const tile = document.createElement('canvas');
      tile.width = tile.height = 7;
      const ink = tile.getContext('2d');
      ink.fillStyle = '#fff';
      ink.beginPath();
      ink.arc(3.5, 3.5, 1.25, 0, 2 * Math.PI);
      ink.fill();
      this.wetPattern = c.createPattern(tile, 'repeat');
    }
    this.paintStipple(image, this.wetPattern, opacity, x, y, width, height);
  }

  paintSnowDots(mask, opacity, x, y, width, height) {
    if (!this.snowPattern) {
      const tile = document.createElement('canvas');
      tile.width = tile.height = 10;
      const ink = tile.getContext('2d');
      for (const center of [2.5, 7.5]) {
        ink.fillStyle = '#182f40';
        ink.beginPath();
        ink.arc(center, center, 1.55, 0, 2 * Math.PI);
        ink.fill();
        ink.fillStyle = '#f1fff8';
        ink.beginPath();
        ink.arc(center, center, .8, 0, 2 * Math.PI);
        ink.fill();
      }
      this.snowPattern = this.context.createPattern(tile, 'repeat');
    }
    this.paintStipple(mask, this.snowPattern, opacity, x, y, width, height);
  }

  paintStipple(mask, pattern, opacity, x, y, width, height) {
    const dots = this.stippleContext ??= document.createElement('canvas').getContext('2d');
    if (dots.canvas.width !== this.width) dots.canvas.width = this.width;
    if (dots.canvas.height !== this.height) dots.canvas.height = this.height;
    dots.globalCompositeOperation = 'copy';
    dots.fillStyle = pattern;
    dots.fillRect(0, 0, this.width, this.height);
    dots.globalCompositeOperation = 'destination-in';
    dots.imageSmoothingEnabled = false;
    dots.drawImage(mask, x, y, width, height);
    const c = this.context;
    c.save();
    c.globalAlpha = opacity;
    c.imageSmoothingEnabled = false;
    c.drawImage(dots.canvas, 0, 0);
    c.restore();
  }

  contourLandMask(tiles) {
    if (!this.land) return null;
    const { width, height, view } = this;
    const cached = this.contourLand;
    if (cached?.view === view && cached.width === width && cached.height === height &&
        cached.tiles.length === tiles.length &&
        tiles.every((tile, i) => tile.key === cached.tiles[i].key && tile.water === cached.tiles[i].water)) {
      return cached.pixels;
    }
    this.contourLandContext ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const c = this.contourLandContext;
    if (c.canvas.width !== width) c.canvas.width = width;
    if (c.canvas.height !== height) c.canvas.height = height;
    c.clearRect(0, 0, width, height);
    this.paintDetail(tiles, true, c, MASK_COLORS);
    // The broad land polygons also keep labels out of inland water.
    this.paintBorders(true, [], c, MASK_COLORS);
    const pixels = c.getImageData(0, 0, width, height).data;
    this.contourLand = { view, width, height, tiles, pixels };
    return pixels;
  }

  contourFeatures(layer) {
    const { element: type, grid, fields, frame, level, kind, contourInterval } = layer;
    const highlighted = isHighlightedContour(kind);
    const key = [highlighted ? kind : type, frame, contourInterval].join('/');
    return recentDrawing(this.contours, key, 40, () => {
      if (type === 'pressure') return pressureFeatures(grid, fields.pressure, contourInterval);
      if (type === 'height' && !highlighted) return heightFeatures(grid, fields.height, level, contourInterval);
      if (type === 'wind') return windSpeedContourFeatures(grid, fields.u, fields.v, contourInterval);
      const display = this.thermalField(layer);
      return highlighted ? highlightedContourFeatures(grid, display, kind, level, contourInterval)
        : fieldContourFeatures(grid, display, type, contourInterval);
    });
  }

  paintContours(layer, tiles, placed, opacity, highlightedLabels) {
    const features = withContourColor(this.contourFeatures(layer), layer.color);
    const c = this.context;
    c.save();
    c.globalAlpha = opacity + (features.style.opacityBoost ?? 0) * opacity * (1 - opacity);
    if (isHighlightedContour(layer.kind)) {
      const { mask, centers: pressureMarks, blocked, reserved } = highlightedLabels;
      paintUpperContours(c, features, this, null, placed);
      paintHighlightedContourLabels(c, features, this, mask, placed, pressureMarks, blocked, opacity, reserved);
    } else {
      paintUpperContours(c, features, this, this.contourLandMask(tiles), placed);
    }
    c.restore();
  }

  paintValueLabel(c, { values, boxes }, point, x, y, name, color, centers) {
    if (x < 0 || x > this.width || y < 0 || y > this.height) return false;
    const gap = clamp(1400 / this.view.scale, 7, this.width < 600 ? 9 : 24);
    if (boxes.some(([l, t, r, b]) => x > l - gap && x < r + gap && y > t - gap && y < b + gap)) return false;
    // Missing and still-loading rows must not shift the numbers below them
    // into another element's position in the legend.
    const lines = [];
    for (const { layer, row } of values) {
      const value = this.placeReading(layer, point);
      if (value) lines[row] = value;
    }
    const fontSize = this.width < 600 ? 11 : 12;
    const step = fontSize + 4;
    const offset = 6 + fontSize / 2;
    const top = y - offset - step / 2;
    const bottom = y + (lines.length ? offset + step * (lines.length - .5) : 4);
    if (top < 2 || bottom > this.height - 2) return false;
    c.save();
    c.font = '700 ' + fontSize + 'px system-ui';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const halfWidth = lines.reduce((w, line) => Math.max(w, c.measureText(line.text).width),
      c.measureText(name).width) / 2 + 2;
    const left = x - halfWidth, right = x + halfWidth;
    // Keep each point, name and reading together, even at the viewport edges.
    if (left < 2 || right > this.width - 2 ||
        boxes.some(([l, t, r, b]) => left < r + gap && right > l - gap && top < b + gap && bottom > t - gap) ||
        centers.some(p => p.x > left - 37 && p.x < right + 37 && p.y > top - 32 && p.y < bottom + 32)) {
      c.restore();
      return false;
    }
    boxes.push([left, top, right, bottom]);
    c.strokeStyle = '#09131d';
    c.fillStyle = color;
    c.lineWidth = 1.6;
    c.beginPath();
    c.arc(x, y, 2.8, 0, Math.PI * 2);
    c.stroke();
    c.fill();
    c.lineJoin = 'round';
    c.lineWidth = 3.4;
    const drawText = (text, cy) => {
      c.strokeText(text, x, cy);
      c.fillText(text, x, cy);
    };
    drawText(name, y - offset);
    lines.forEach(({ text, snow }, i) => {
      c.fillStyle = snow ? '#ffbfe6' : '#b6f5ee';
      drawText(text, y + offset + step * i);
    });
    c.restore();
    return true;
  }

  paintPlaces(centers, detailTiles, labels) {
    const c = this.annotationContext;
    const occupied = [];
    c.font = (this.width < 600 ? '10' : '11') + 'px system-ui';
    c.lineJoin = 'round';
    c.strokeStyle = '#0a121cf0';
    c.fillStyle = '#eef3f6';
    for (const [lon, lat, label, minScale] of PLACES) {
      if (this.view.scale < minScale) continue;
      if (!labels && detailTiles.some(({ west, east, south, north }) =>
        lon >= west && lon <= east && lat >= south && lat <= north)) continue;
      const [x, y] = this.pixel([lon, lat]);
      if (labels) {
        this.paintValueLabel(c, labels, [lon, lat], x, y, label, '#eef3f6', centers);
        continue;
      }
      const labelWidth = c.measureText(label).width;
      if (x < 5 || x + labelWidth + 8 > this.width || y < 10 || y > this.height - 5) continue;
      if (occupied.some(([px, py, w]) => Math.abs(py - y) < 13 && px - 4 < x + labelWidth && x - 4 < px + w)) continue;
      if (centers.some((center) => nearPressureCenter(center, x + labelWidth / 2, y - 2))) continue;
      occupied.push([x, y, labelWidth]);
      c.beginPath();
      c.arc(x, y, 1.8, 0, 2 * Math.PI);
      c.lineWidth = 1.2;
      c.stroke();
      c.fill();
      c.lineWidth = 3.2;
      c.strokeText(label, x + 5, y - 2);
      c.fillText(label, x + 5, y - 2);
    }
  }

  paintAmedas(centers, opacity, labels) {
    const c = this.context;
    const occupied = [];
    const showNames = this.view.scale >= 145;
    const radius = showNames ? 3 : 2;
    const visible = [];
    c.save();
    c.globalAlpha = opacity;
    if (labels) {
      for (const { point, name } of this.amedasStations) {
        const [x, y] = this.pixel(point);
        this.paintValueLabel(c, labels, point, x, y, name, '#ffdc78', centers);
      }
      c.restore();
      return;
    }
    c.strokeStyle = '#101821';
    c.fillStyle = '#ffdc78';
    c.lineWidth = 1.25;
    c.beginPath();
    for (const { point, name } of this.amedasStations) {
      const [x, y] = this.pixel(point);
      if (x < 0 || x > this.width || y < 0 || y > this.height) continue;
      c.moveTo(x + radius, y);
      c.arc(x, y, radius, 0, 2 * Math.PI);
      if (showNames) visible.push([x, y, name]);
    }
    c.stroke();
    c.fill();
    c.font = '11px system-ui';
    c.lineWidth = 3;
    c.lineJoin = 'round';
    for (const [px, py, name] of visible) {
      const x = px + 6, y = py - 2;
      const width = c.measureText(name).width;
      if (x + width > this.width - 3 || y < 10) continue;
      if (occupied.some(([px, py, w]) => Math.abs(py - y) < 13 && px - 4 < x + width && x - 4 < px + w)) continue;
      if (centers.some((center) => nearPressureCenter(center, x + width / 2, y))) continue;
      occupied.push([x, y, width]);
      c.strokeText(name, x, y);
      c.fillText(name, x, y);
    }
    c.restore();
  }

  paintSectionRoute() {
    const c = this.annotationContext;
    const pixels = this.sectionRoute.map((point) => this.pixel(point));
    c.save();
    if (pixels.length > 1) {
      c.beginPath();
      c.moveTo(...pixels[0]);
      for (const point of pixels.slice(1)) c.lineTo(...point);
      c.strokeStyle = '#121b24';
      c.lineWidth = 4.5;
      c.stroke();
      c.strokeStyle = '#93e5dc';
      c.lineWidth = 2;
      c.stroke();
    }
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.font = '650 11px system-ui';
    const endpoints = pixels.length === 1 ? pixels : [pixels[0], pixels.at(-1)];
    endpoints.forEach(([x, y], i) => {
      const color = i === 0 ? '#a1eee3' : '#f5be91';
      c.beginPath();
      c.arc(x, y, 8, 0, 2 * Math.PI);
      c.fillStyle = '#16232d';
      c.fill();
      c.strokeStyle = color;
      c.lineWidth = 1.5;
      c.stroke();
      c.fillStyle = color;
      c.fillText(i === 0 ? 'A' : 'B', x, y);
    });
    c.restore();
  }

  paintPin() {
    const [x, y] = this.pixel(this.pin);
    const c = this.annotationContext;
    c.beginPath();
    c.arc(x, y, 7, 0, 2 * Math.PI);
    c.strokeStyle = '#0b1318';
    c.lineWidth = 5;
    c.stroke();
    c.strokeStyle = '#b0fff1';
    c.lineWidth = 2.5;
    c.stroke();
    c.beginPath();
    c.arc(x, y, 2.4, 0, 2 * Math.PI);
    c.fillStyle = '#f1fffd';
    c.fill();
  }

  paintScale() {
    const kmPerPixel = 111.32 * Math.cos(this.view.lat * Math.PI / 180) / (this.view.scale * LON_SCALE);
    const desired = kmPerPixel * (this.width < 600 ? 63 : 98);
    const exponent = 10 ** Math.floor(Math.log10(desired));
    const km = exponent * ([5, 2, 1].find((value) => value * exponent <= desired) ?? 1);
    this.scaleLabel.style.width = Math.round(km / kmPerPixel) + 'px';
    this.scaleLabel.textContent = (km >= 1 ? km + ' km' : Math.round(km * 1000) + ' m');
  }
}
