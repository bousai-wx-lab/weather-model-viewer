import { BasemapTiles, RasterBasemap, coastalSeaAt, containsGeographicPoint } from './basemap.js?v=marine-sounding';
import { elementScale, fieldAt, ISOTACH_LEVELS, NO_CONVECTION_LEVEL, OUTSIDE_INDEX_DOMAIN, paletteColor, rainSnowField, WET_AREA_LIMIT } from './layers.js?v=snow-hue-one';
import {
  coldIsothermFeatures, heightFeatures, isotachFeatures, isotachSpeedAt, jetAxisFeatures, nearPressureCenter, paintColdIsothermLabels, paintIsobars, paintJetAxes, paintPressureStamps,
  paintStreamlines,
  paintUpperContours, paintWindBarbs,
  pressureFeatures, smoothThermalGrid, thermalContourFeatures, WindAnimation, windSampler,
} from './overlays.js?v=point-profile';

const LON_SCALE = Math.cos(36 * Math.PI / 180);
const MAX_MAP_SCALE = 18_000;
const JAPAN_BOUNDS = [125, 147, 25, 46];
const LAND_COLORS = { land: '#262f38', water: '#131b25' };
const DEFAULT_COASTLINE = { kind: 'coastline', opacity: 1, automatic: true };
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

function makePath(lines, closed) {
  const path = new Path2D();
  for (const points of lines) {
    path.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) path.lineTo(points[i][0], points[i][1]);
    if (closed) path.closePath();
  }
  return path;
}

function strokeCoastline(context, path, scale) {
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.lineWidth = 3.9 / scale;
  context.strokeStyle = '#e4edf5';
  context.stroke(path);
  context.lineWidth = 2.3 / scale;
  context.strokeStyle = '#000000';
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
  const snowSpec = element === 'rain_snow' ? elementScale('snow') : null;
  const snowPalette = snowSpec && new Map();
  let snowPixels;
  for (let y = 0; y < height; y += 1) {
    const rowOffset = (height - 1 - y) * width;
    for (let x = 0; x < width; x += 1) {
      const source = rowOffset + x;
      const field = snowSpec ? rainSnowField(fields, source) : element;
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
      const snowCell = snowSpec && field === 'snow';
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
      if (field === 'snow' && Number.isFinite(value)) {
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

export function weatherDrawOrder(layers, primary) {
  const coast = layers.find(({ kind }) => kind === 'coastline');
  if (!coast?.automatic) return layers;
  const fills = [];
  const lines = [];
  for (const layer of layers) {
    if (layer === coast) continue;
    const isPrimary = layer.kind === 'primary';
    const { element, level, windMode } = isPrimary ? primary : layer;
    if (isPrimary ? element === 'pressure' : layer.kind !== 'raster') {
      lines.push(layer);
      continue;
    }
    const hasLines = (element === 'wind' && (ISOTACH_LEVELS.includes(level) ||
      (isPrimary && (windMode === 'stream' || windMode === 'animate')))) ||
      (isPrimary && (element === 'theta_e' || element === 'upper_temperature'));
    if (hasLines) {
      fills.push({ ...layer, pass: 'fill' });
      lines.push({ ...layer, pass: 'line' });
    } else {
      fills.push(layer);
    }
  }
  return [...fills, coast, ...lines];
}

export class WeatherMap {
  constructor(canvas, motionCanvas, annotationCanvas, scaleLabel, callbacks) {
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
    this.isotachs = new Map();
    this.basemap = new BasemapTiles(() => this.draw());
    this.rasterBasemap = new RasterBasemap(() => this.draw());
    this.rasterLayers = [];
    this.windAnimation = new WindAnimation(motionCanvas, this);
    this.overlayAnimations = new Map();
    this.stackCanvases = [];
    this.weatherOverlays = [DEFAULT_COASTLINE];
    this.frameRequest = 0;
    this.opacity = 0.9;
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
      const anchor = this.position(event);
      this.zoomAt(anchor, Math.exp(clamp(-event.deltaY * multiplier / 420, -.55, .55)));
    }, { passive: false });
    canvas.addEventListener('dblclick', (event) => {
      clearTimeout(this.selectDelay);
      this.zoomAt(this.position(event), 1.55);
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
    this.setRasterLayers(source.rasterLayers);
    this.setAppearance(source.layerVisible, source.opacity);
    this.setFrame(source.grid, source.frame, source.element, source.fields ?? {}, source.windMode, source.level,
      source.weatherOverlays, source.windColor);
  }

  setFrame(grid, frame, element, fields, windMode, level, overlays = [DEFAULT_COASTLINE], windColor) {
    this.grid = grid;
    this.frame = frame;
    this.element = element;
    this.level = level;
    this.fields = fields;
    this.weatherOverlays = overlays;
    this.windMode = windMode;
    this.windColor = windColor;
    this.sampleWind = element === 'wind' && fields.u && fields.v
      ? windSampler(grid, fields.u, fields.v) : null;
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

  setAppearance(visible, opacity) {
    this.layerVisible = visible;
    this.opacity = opacity;
    this.draw();
  }

  setPin(point, reveal = false) {
    this.pin = point;
    this.revealPin = reveal;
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
        this.windAnimation.setView(null, 0, this.frame);
        for (const animation of this.overlayAnimations.values()) animation.setView(null, 0, this.frame);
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
  }

  zoomAt(anchor, factor, target = anchor) {
    const min = Math.max(1, Math.min(this.width / 45, this.height / 40));
    this.place(this.coordinates(anchor), target, clamp(this.view.scale * factor, min, MAX_MAP_SCALE));
  }

  zoom(factor) {
    this.zoomAt([this.width / 2, this.height / 2], factor);
  }

  startGesture(event) {
    if (event.button !== 0 || this.pointers.size >= 2) return;
    const position = this.position(event);
    this.canvas.setPointerCapture(event.pointerId);
    if (!this.pointers.size) {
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
    if (!this.pointers.delete(event.pointerId)) return;
    if (!maySelect || this.moved || this.pointers.size) return;
    const point = this.coordinates(this.position(event));
    if (event.pointerType === 'mouse') {
      clearTimeout(this.selectDelay);
      this.selectDelay = setTimeout(() => this.callbacks.select(point), 240);
    } else {
      this.callbacks.select(point);
    }
  }

  key(event) {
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
    const foregroundBoundaries = this.layerVisible && this.opacity > 0 && this.fields?.[this.element] &&
      elementScale(this.element, this.level).foregroundBoundaries;
    if (!foregroundBoundaries) {
      this.paintGraticule();
      if (this.land) this.paintBorders(false, tiles);
      this.paintDetail(tiles, false);
    }
    const centers = this.paintWeatherStack(tiles);
    this.annotationContext.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.annotationContext.clearRect(0, 0, width, height);
    if (foregroundBoundaries) {
      this.paintGraticule(this.annotationContext);
      if (this.land) this.paintBorders(false, tiles, this.annotationContext);
      this.paintDetail(tiles, false, this.annotationContext);
    }
    if (this.land && this.showPlaceLabels) this.paintPlaces(centers, detailTiles);
    if (this.pin) this.paintPin();
    this.paintScale();
  }

  paintWeatherStack(tiles) {
    const background = this.context;
    const layers = this.weatherOverlays.filter(({ kind }) => kind === 'coastline' ||
      (this.layerVisible && this.frame && (kind !== 'primary' || this.opacity > 0)));
    const stack = weatherDrawOrder(layers, this);
    const placed = [];
    const centers = [];
    const cold = stack.some((layer) => layer.kind === 'cold-isotherms')
      ? this.coldLabelPlacement(stack, tiles) : null;
    const canvases = [];
    const activeAnimations = new Set();
    let staticCount = 0;
    let requiresCanvas = false;
    let primaryThermal;

    const insertMotion = (layer, sample) => {
      const primary = layer === this;
      const id = primary ? 'primary' : layer.id;
      activeAnimations.add(id);
      let animation = primary ? this.windAnimation : this.overlayAnimations.get(id);
      if (!animation) {
        const canvas = document.createElement('canvas');
        canvas.className = 'weather-motion';
        canvas.setAttribute('aria-hidden', 'true');
        animation = new WindAnimation(canvas, this);
        this.overlayAnimations.set(id, animation);
      }
      animation.setView(sample, layer.opacity, layer.frame, layer.windColor);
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
        const fill = layer.pass !== 'line';
        const lines = layer.pass !== 'fill';
        if (layer.kind === 'coastline') {
          if (this.land && layer.opacity > 0) this.paintCoastLayer(tiles, layer.opacity);
        } else if (layer.kind === 'primary') {
          if (this.element === 'pressure' && this.fields.pressure) {
            centers.push(...this.paintContours(this, tiles, placed, this.opacity));
          } else if (this.element === 'wind' && ISOTACH_LEVELS.includes(this.level)) {
            this.paintIsotachs(this, placed, { fill, lines });
          } else {
            if (fill) primaryThermal = this.paintField(this, this.opacity);
            if (lines && primaryThermal) this.paintContours(this, tiles, placed, this.opacity, primaryThermal);
          }
          if (lines && this.sampleWind && this.windMode === 'animate') insertMotion(this, this.sampleWind);
          if (lines && this.sampleWind && this.windMode === 'stream') {
            this.context.save();
            this.context.globalAlpha = this.opacity;
            paintStreamlines(this.context, this, this.sampleWind);
            this.context.restore();
          }
        } else if (layer.kind === 'raster') {
          if (layer.element === 'wind' && ISOTACH_LEVELS.includes(layer.level)) this.paintIsotachs(layer, placed, { fill, lines });
          else this.paintField(layer, layer.opacity);
        } else if (['streamlines', 'barbs', 'jet-axis'].includes(layer.kind)) {
          this.paintWindOverlay(layer, placed);
        } else {
          centers.push(...this.paintContours(layer, tiles, placed, layer.opacity, undefined, cold));
        }
      }
    } finally {
      this.context = background;
    }

    if (!activeAnimations.has('primary') && this.windAnimation.sample) {
      this.windAnimation.setView(null, 0, this.frame);
    }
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
    return centers;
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

  coldLabelPlacement(stack, tiles) {
    const mapBox = this.canvas.getBoundingClientRect();
    const blocked = [...this.canvas.parentElement.querySelectorAll('.map-caption, .map-buttons, .map-bottom, #map-message')]
      .filter((control) => !control.hidden).map((control) => {
        const box = control.getBoundingClientRect();
        return [box.left - mapBox.left, box.top - mapBox.top, box.right - mapBox.left, box.bottom - mapBox.top];
      });
    const centers = [];
    const reserved = [];
    for (const item of stack) {
      const layer = item.kind === 'primary' ? this : item;
      if (layer.element === 'pressure' && layer.fields.pressure) {
        const features = this.contourFeatures(layer);
        centers.push(...features.centers.map(({ point }) => {
          const [x, y] = this.pixel(point);
          return { x, y };
        }));
        if (layer.kind !== 'pressure-stamps') reserved.push(...features.labels.map(({ point }) => this.pixel(point)));
      }
      if (layer.kind === 'jet-axis') {
        for (const axis of this.jetFeatures(layer)) reserved.push(...axis.map((point) => this.pixel(point)));
      }
    }
    return { mask: this.contourLandMask(tiles), blocked, centers, reserved };
  }

  windAnalysis({ frame, grid, fields: { u, v } }) {
    return recentDrawing(this.isotachs, frame, 8, () => isotachFeatures(grid, u, v));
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
      analysis.fill ??= rasterizeIsotachs(layer.grid, analysis.speed, elementScale('wind', layer.level));
      const [left, top] = this.pixel([west, south + dy * (height - 1)]);
      const [right, bottom] = this.pixel([west + dx * (width - 1), south]);
      c.imageSmoothingEnabled = true;
      c.drawImage(analysis.fill, left, top, right - left, bottom - top);
    }
    if (lines) paintUpperContours(c, analysis, this, null, placed);
    c.restore();
  }

  paintWindOverlay(layer, placedLabels) {
    const c = this.context;
    const { grid, fields: { u, v } } = layer;
    c.save();
    c.globalAlpha = layer.opacity;
    if (layer.kind === 'jet-axis') paintJetAxes(c, this.jetFeatures(layer), this, placedLabels);
    else if (layer.kind === 'barbs') paintWindBarbs(c, this, grid, u, v, layer.spacing);
    else paintStreamlines(c, this, windSampler(grid, u, v));
    c.restore();
  }

  tileRect(context, { west, north, east, south }) {
    const [left, top] = this.pixel([west, north]);
    const [right, bottom] = this.pixel([east, south]);
    context.rect(left, top, right - left, bottom - top);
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

  paintCoastLayer(tiles, opacity) {
    if (opacity === 1) {
      this.paintCoastlines(tiles, this.context);
      return;
    }
    const raster = this.coastRaster ??= document.createElement('canvas');
    if (raster.width !== this.canvas.width) raster.width = this.canvas.width;
    if (raster.height !== this.canvas.height) raster.height = this.canvas.height;
    const coast = raster.getContext('2d');
    coast.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    coast.clearRect(0, 0, this.width, this.height);
    this.paintCoastlines(tiles, coast);
    this.context.save();
    this.context.globalAlpha = opacity;
    this.context.drawImage(raster, 0, 0, this.width, this.height);
    this.context.restore();
  }

  paintCoastlines(tiles, c) {
    const [originX, originY] = this.pixel([0, 0]);
    const { scale } = this.view;
    const detailedCoasts = tiles.filter((tile) => tile.hasCoast);
    c.save();
    this.clipOutsideTiles(c, detailedCoasts);
    c.translate(originX, originY);
    c.scale(scale * LON_SCALE, -scale);
    strokeCoastline(c, this.land, scale);
    c.restore();
    for (const tile of detailedCoasts) {
      c.save();
      c.beginPath();
      this.tileRect(c, tile);
      c.clip();
      c.translate(originX, originY);
      c.scale(scale * LON_SCALE, -scale);
      strokeCoastline(c, tile.coast, scale);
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

  paintField({ fields, element, grid, frame, level, hideMissing = false }, opacity) {
    if (element === 'wind' ? !fields.u || !fields.v
      : element === 'rain_snow' ? !fields.rain || !fields.snow : !fields[element]) return;
    const c = this.context;
    const [west, south, dx, dy, nx, ny] = grid;
    const [x1, y1] = this.pixel([west - dx / 2, south + (ny - .5) * dy]);
    const [x2, y2] = this.pixel([west + (nx - .5) * dx, south - dy / 2]);
    const key = element + '/' + frame;
    const { image, snowMask, thermal } = recentDrawing(this.images, key, 40, () => {
      const spec = elementScale(element, level);
      const thermal = element === 'theta_e' || element === 'upper_temperature'
        ? smoothThermalGrid(grid, fields[element], spec.scale) : null;
      return { ...rasterize(grid, element, fields, spec, thermal, hideMissing), thermal };
    });
    if (element === 'wet_area') {
      this.paintWetArea(image, opacity, x1, y1, x2 - x1, y2 - y1);
      return null;
    }
    c.save();
    c.globalAlpha = opacity;
    c.imageSmoothingEnabled = Boolean(thermal);
    c.drawImage(image, x1, y1, x2 - x1, y2 - y1);
    c.restore();
    if (snowMask) this.paintSnowDots(snowMask, opacity, x1, y1, x2 - x1, y2 - y1);
    return thermal;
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

  contourFeatures({ element: type, grid, fields, frame, level, kind }, thermal) {
    const cold = kind === 'cold-isotherms';
    const fieldKey = type + '/' + frame;
    const key = cold ? kind + '/' + fieldKey : fieldKey;
    const isPressure = type === 'pressure';
    return recentDrawing(this.contours, key, 40, () => {
      const display = thermal ?? (kind === 'thermal' || cold
        ? this.images.get(fieldKey)?.thermal ?? smoothThermalGrid(grid, fields[type], elementScale(type, level).scale)
        : null);
      return isPressure ? pressureFeatures(grid, fields.pressure)
        : display ? (cold ? coldIsothermFeatures(grid, display, level) : thermalContourFeatures(grid, display, type))
        : heightFeatures(grid, fields.height, level);
    });
  }

  paintContours(layer, tiles, placed, opacity, thermal, coldPlacement) {
    const features = this.contourFeatures(layer, thermal);
    const c = this.context;
    c.save();
    c.globalAlpha = opacity;
    let centers = [];
    if (layer.element === 'pressure') {
      centers = layer.kind === 'pressure-stamps' ? paintPressureStamps(c, features, this) : paintIsobars(c, features, this, placed);
    } else if (layer.kind === 'cold-isotherms') {
      const { mask, centers: pressureMarks, blocked, reserved } = coldPlacement;
      paintUpperContours(c, features, this, null, placed);
      paintColdIsothermLabels(c, features, this, mask, placed, pressureMarks, blocked, opacity, reserved);
    } else {
      paintUpperContours(c, features, this, this.contourLandMask(tiles), placed);
    }
    c.restore();
    return centers;
  }

  paintPlaces(centers, detailTiles) {
    const c = this.annotationContext;
    const occupied = [];
    c.font = (this.width < 600 ? '10' : '11') + 'px system-ui';
    c.lineJoin = 'round';
    c.strokeStyle = '#0a121cf0';
    c.fillStyle = '#eef3f6';
    for (const [lon, lat, label, minScale] of PLACES) {
      if (this.view.scale < minScale) continue;
      if (detailTiles.some(({ west, east, south, north }) =>
        lon >= west && lon <= east && lat >= south && lat <= north)) continue;
      const [x, y] = this.pixel([lon, lat]);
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
