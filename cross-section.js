import { gridContours, paintUpperContours } from './overlays.js?v=gsm-native-times';
import { cellIndex, elementScale, fieldAt, gridSample, paletteColor, PRECIPITATION_PHASE as PHASE } from './layers.js?v=gsm-native-times';
import { dewPoint, potentialTemperature, pressureAtElevation } from './profile-thermodynamics.js?v=cross-section-wind';
import { sectionGeography } from './section-geography.js?v=section-landmarks';
import { precipitationFromProfile, precipitationProfileAtElevation } from './upper-snow.js?v=section-precipitation-height';

const TOP = 300;
const LOG_TOP = Math.log(TOP);
const ROWS = 241;
const PLACE_INTERVALS = 9;
const WIND_SCALE = [
  [0, '#7f9fff'], [5, '#3bccff'], [10, '#2fe4bb'], [15, '#8bea60'],
  [20, '#f0ee54'], [30, '#ffb83e'], [40, '#ff8053'], [50, '#ff64ac'],
];
const WIND_COLORS = WIND_SCALE.map(([, color]) => color);
const WIND_LABELS = WIND_SCALE.map(([min], i) => {
  const max = WIND_SCALE[i + 1]?.[0];
  if (i === 0) return `${max} m/s未満`;
  return max === undefined ? `${min} m/s以上` : `${min}〜${max} m/s未満`;
});
const TRAIL_SECONDS = 2.35;
const TRAIL_SAMPLE_SECONDS = 1 / 20;
const TRAIL_OPACITY = [.18, .33, .49, .65, .8];
const LAND_COLOR = '#684f3e';
const SEA_COLOR = '#225876';
const COAST_MARK_COLOR = '#edb485';
const OFFSHORE_MARK_COLOR = '#91ccec';
const HUMIDITY_STOPS = ['#243346', '#2a475e', '#2c6477', '#3d8a9b', '#77b9ba'];
const RAIN_SCALE = elementScale('rain');
const PHASE_SCALE = elementScale('precipitation_phase');
const LAYER_DEFAULTS = [
  ['rain', '降水・降雪', [], []],
  ['along', '断面内の風', WIND_COLORS, WIND_LABELS],
  ['freezing', 'フリージングレベル', ['#ff414b'], ['0℃線の色']],
  ['temperature', '等温線', ['#d1d9e4'], ['線の色']],
  ['across', '直交風', ['#8ff5f2', '#e8b2ff'], ['＋の線', '−の線']],
  ['theta', '温位', ['#ffe3a6'], ['線の色']],
  ['wet', '湿数', ['#ffffff'], ['塗りと線の色']],
  ['humidity', '相対湿度', [HUMIDITY_STOPS.at(-1)], ['高湿度の色']],
];
const LAYER_NUMBERS = {
  rain: [['size', 'マークの大きさ', '%', 65, 35, 125, 5],
    ['density', 'マークの密度', '%', 100, 25, 200, 5], ['speed', '落下速度', '倍', 1, .25, 3, .25]],
  temperature: [['interval', '間隔', '℃', 5, 1, 30, 1]],
  theta: [['interval', '間隔', 'K', 5, 1, 30, 1]],
  across: [['interval', '間隔', 'm/s', 10, 1, 50, 1]],
  wet: [['interval', '間隔', '℃', 1, .5, 10, .5], ['wetLimit', '塗りの上限', '℃', 3, .5, 20, .5]],
};
const FULL_VIEW = { scale: 1, left: 0, top: 0 };
const RADIANS = Math.PI / 180;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const signed = (value) => value > 0 ? '+' + value : String(value).replace('-', '−');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distanceText = (km, total) => km.toFixed(total < 18 ? 1 : 0);

export function sectionRoute(start, end) {
  const unit = ([lon, lat]) => [Math.cos(lat * RADIANS) * Math.cos(lon * RADIANS),
    Math.cos(lat * RADIANS) * Math.sin(lon * RADIANS), Math.sin(lat * RADIANS)];
  const a = unit(start);
  const b = unit(end);
  const plane = cross(a, b);
  const norm = Math.hypot(...plane);
  const angle = Math.atan2(norm, dot(a, b));
  const distance = 6371 * angle;
  if (distance < 1 || norm < 1e-12) return null;
  // Match the place-name ticks to exact points along the great circle.
  const steps = 2 * PLACE_INTERVALS * Math.min(26, Math.ceil(distance / (4 * PLACE_INTERVALS)));
  const points = [start];
  for (let i = 1; i < steps; i += 1) {
    const fraction = i / steps;
    const before = Math.sin((1 - fraction) * angle);
    const after = Math.sin(fraction * angle);
    const [x, y, z] = a.map((value, index) => before * value + after * b[index]);
    points.push([Math.atan2(y, x) / RADIANS, Math.atan2(z, Math.hypot(x, y)) / RADIANS]);
  }
  points.push(end);
  return { points, distance, normal: plane.map((value) => value / norm) };
}

function localCourse(normal, [lon, lat]) {
  const x = lon * RADIANS;
  const y = lat * RADIANS;
  const east = [-Math.sin(x), Math.cos(x), 0];
  const north = [-Math.sin(y) * Math.cos(x), -Math.sin(y) * Math.sin(x), Math.cos(y)];
  // For a unit path normal, the forward tangent is normal × the local vertical.
  return [dot(normal, north), -dot(normal, east)];
}

function pressureBlend(above, below, pressure, logarithm = Math.log(pressure)) {
  const fraction = (logarithm - Math.log(above.pressure)) / Math.log(below.pressure / above.pressure);
  return (name) => pressure === above.pressure ? above[name] : pressure === below.pressure ? below[name]
    : above[name] + fraction * (below[name] - above[name]);
}

export function buildCrossSection(route, { surfaceGrid, upperGrid, levels, elevation, ground, air, heightFactor = 1, rainHours }) {
  const columns = route.points.map((point) => {
    const surface = gridSample(surfaceGrid, point);
    const upper = gridSample(upperGrid, point);
    const [east, north] = localCourse(route.normal, point);
    const wind = (u, v) => ({ along: u * east + v * north, across: u * north - v * east });
    const temperature = surface(ground.temperature_2m);
    const height = surface(elevation);
    const pressure = pressureAtElevation(surface(ground.pressure_msl), temperature, height);
    const samples = [{ pressure, temperature, height, humidity: surface(ground.relative_humidity_2m), omega: NaN,
      rain: ground.precipitation?.[cellIndex(surfaceGrid, point)?.index],
      ...wind(surface(ground.wind_u_component_10m), surface(ground.wind_v_component_10m)) }];
    for (const level of levels) {
      if (!(level < pressure)) continue;
      const field = (name) => upper(air[name + '_' + level + 'hPa']);
      samples.push({ pressure: level, temperature: field('temperature'), humidity: field('relative_humidity'),
        height: field('geopotential_height') * heightFactor, omega: field('vertical_velocity'),
        ...wind(field('wind_u_component'), field('wind_v_component')) });
    }
    return samples.reverse();
  });
  const surface = columns.map((samples) => samples.at(-1).pressure);
  const surfaceElevation = columns.map((samples) => samples.at(-1).height);
  const rain = columns.map((samples) => samples.at(-1).rain);
  const validSurface = surface.filter((p) => Number.isFinite(p) && p > TOP);
  if (!validSurface.length) return null;
  const bottom = Math.ceil((Math.max(...validSurface) + 5) / 50) * 50;
  const logStep = Math.log(bottom / TOP) / (ROWS - 1);
  const width = columns.length;
  const fields = ['temperature', 'humidity', 'height', 'along', 'across', 'omega'];
  const values = Object.fromEntries(fields.map((name) => [name, new Float32Array(width * ROWS).fill(NaN)]));
  const theta = new Float32Array(width * ROWS).fill(NaN);
  const pressures = Array.from({ length: ROWS }, (_, row) => row === 0 ? TOP : Math.exp(LOG_TOP + row * logStep));
  columns.forEach((samples, col) => {
    if (samples.length < 2) return;
    let index = 0;
    for (let row = 0; row < ROWS; row += 1) {
      const pressure = pressures[row];
      while (index < samples.length - 2 && samples[index + 1].pressure < pressure) index += 1;
      const [above, below] = [samples[index], samples[index + 1]];
      if (pressure < above.pressure || pressure > below.pressure) continue;
      const sample = pressureBlend(above, below, pressure, LOG_TOP + row * logStep);
      const i = row * width + col;
      for (const name of fields) values[name][i] = sample(name);
      theta[i] = potentialTemperature(values.temperature[i], pressure);
    }
  });
  const { temperature, humidity, along, across, omega } = values;
  if (!temperature.some(Number.isFinite) && !humidity.some(Number.isFinite)) return null;
  const grid = [0, LOG_TOP, route.distance / (width - 1), logStep, width, ROWS];
  const centre = columns[Math.round((width - 1) / 2)];
  const axisHeight = (p) => {
    const below = centre.findIndex(({ pressure }) => pressure >= p);
    if (below === -1) return NaN;
    if (centre[below].pressure === p) return centre[below].height;
    return below > 0 ? pressureBlend(centre[below - 1], centre[below], p)('height') : NaN;
  };
  const wet = Float32Array.from(humidity, (rh, i) =>
    rh === 100 && Number.isFinite(temperature[i]) ? 0 : Math.max(0, temperature[i] - dewPoint(temperature[i], rh)));
  return { width, bottom, surface, surfaceElevation, rain, rainHours, logStep, ...values, theta, wet, rasters: new Map(),
    grid, contours: new Map(), axisHeight, distance: route.distance, hasRain: rain.some(Number.isFinite),
    hasAlong: along.some(Number.isFinite), hasAcross: across.some(Number.isFinite), hasOmega: omega.some(Number.isFinite) };
}

function rgb(hex) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

function humidityStops(color) {
  return [...HUMIDITY_STOPS.slice(0, -1), color];
}

function layerRaster(data, layer) {
  const { id, colors: [color], options: { wetLimit } } = layer;
  const cached = data.rasters.get(id);
  if (cached?.color === color && cached.wetLimit === wetLimit) return cached.canvas;
  const raster = document.createElement('canvas');
  raster.width = data.width;
  raster.height = ROWS;
  const pixels = new Uint8ClampedArray(data[id].length * 4);
  if (id === 'humidity') {
    const stops = humidityStops(color).map(rgb);
    const palette = Array.from({ length: 101 }, (_, value) => {
      const position = value * (stops.length - 1) / 100;
      const from = Math.min(stops.length - 2, Math.floor(position));
      return stops[from].map((channel, i) => channel + (stops[from + 1][i] - channel) * (position - from));
    });
    data.humidity.forEach((value, i) => {
      if (!Number.isFinite(value)) return;
      pixels.set(palette[clamp(Math.round(value), 0, 100)], i * 4);
      pixels[i * 4 + 3] = 255;
    });
  } else {
    const channels = rgb(color);
    data.wet.forEach((value, i) => {
      if (!(value <= wetLimit)) return;
      pixels.set(channels, i * 4);
      pixels[i * 4 + 3] = 58 + (1 - value / wetLimit) * 78;
    });
  }
  raster.getContext('2d').putImageData(new ImageData(pixels, data.width, ROWS), 0, 0);
  data.rasters.set(id, { color, wetLimit, canvas: raster });
  return raster;
}

function sectionContourBands(data, layer) {
  const { id, options: { interval, wetLimit } } = layer;
  const cached = data.contours.get(id);
  if (cached && cached.interval === interval && cached.wetLimit === wetLimit) return cached.bands;
  const grid = data.grid;
  let bands;
  if (id === 'freezing') bands = [gridContours(grid, data.temperature, 1, 0, 0)];
  else if (id === 'across') bands = [gridContours(grid, data.across, interval, interval),
    gridContours(grid, data.across, interval, -Infinity, -interval)];
  else if (id === 'wet') {
    const base = gridContours(grid, data.wet, interval, 0, wetLimit);
    if (wetLimit % interval) {
      for (const [level, lines] of gridContours(grid, data.wet, wetLimit, wetLimit, wetLimit)) base.set(level, lines);
    }
    bands = [base];
  } else bands = [gridContours(grid, data[id], interval)];
  data.contours.set(id, { interval, wetLimit, bands });
  return bands;
}

function contourSpecs(data, layer) {
  const { id, colors: [primary, secondary], options: { interval, wetLimit } } = layer;
  if (id === 'wet') return [[sectionContourBands(data, layer)[0], primary, [2, 3], wetLimit, .4, String, false]];
  if (id === 'theta') return [[sectionContourBands(data, layer)[0], primary, [], 2 * interval, .25, String, true]];
  if (id === 'freezing') return [[sectionContourBands(data, layer)[0], primary, [1, 7], 1, .55, () => '0℃', true]];
  if (id === 'temperature') return [[sectionContourBands(data, layer)[0], primary, [3, 3], 2 * interval, .48, String, false]];
  if (id === 'across') {
    const [right, left] = sectionContourBands(data, layer);
    return [[right, primary, [7, 4], 2 * interval, .75, signed, false],
      [left, secondary, [2, 3], 2 * interval, .72, signed, false]];
  }
  return [];
}

function plotContext(canvas, plot) {
  const { width, height, left, top, ratio } = plot;
  const pixelsWide = Math.round(width * ratio);
  const pixelsHigh = Math.round(height * ratio);
  if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  context.translate(left, top);
  return context;
}

function clipToPlot(context, { plotWidth, plotHeight }) {
  context.save();
  context.beginPath();
  context.rect(0, 0, plotWidth, plotHeight);
  context.clip();
}

function paintSurface(context, data, plot) {
  const { x, plotHeight, terrain, stepX } = plot;
  const gradient = context.createLinearGradient(x(0), 0, x(1), 0);
  for (const { start, end, land } of data.geography.surface) {
    const color = land ? LAND_COLOR : SEA_COLOR;
    gradient.addColorStop(start, color);
    gradient.addColorStop(end, color);
  }
  context.fillStyle = gradient;
  const start = x(0);
  context.beginPath();
  for (let col = 1; col < data.width; col += 1) {
    const first = terrain[col - 1], last = terrain[col];
    if (!Number.isFinite(first) || !Number.isFinite(last)) continue;
    context.moveTo(start + (col - 1) * stepX, first);
    context.lineTo(start + col * stepX, last);
    context.lineTo(start + col * stepX, plotHeight);
    context.lineTo(start + (col - 1) * stepX, plotHeight);
    context.closePath();
  }
  context.fill();
}

function paintRain(canvas, opacity, data, plot) {
  const { x, terrain, stepX } = plot;
  const c = plotContext(canvas, plot);
  if (!opacity) return;
  clipToPlot(c, plot);
  c.lineWidth = 4;
  c.lineCap = 'butt';
  c.globalAlpha = opacity;
  data.rain.forEach((amount, i) => {
    if (!Number.isFinite(amount) || !Number.isFinite(terrain[i])) return;
    const color = paletteColor(RAIN_SCALE, amount);
    if (!color) return;
    const center = x(i / (data.width - 1));
    c.strokeStyle = color;
    c.beginPath();
    c.moveTo(center - (i ? stepX / 2 : 0), Number.isFinite(terrain[i - 1]) ? (terrain[i - 1] + terrain[i]) / 2 : terrain[i]);
    c.lineTo(center, terrain[i]);
    c.lineTo(center + (i < data.width - 1 ? stepX / 2 : 0),
      Number.isFinite(terrain[i + 1]) ? (terrain[i] + terrain[i + 1]) / 2 : terrain[i]);
    c.stroke();
  });
  c.restore();
}

function precipitationOrigins(data, route, frame) {
  return route.points.map((point, col) => {
    const cell = cellIndex(frame.grid, point);
    if (!cell) return null;
    const surfacePhase = frame.precipitation_phase[cell.index];
    const amount = fieldAt(frame.rain, cell.index);
    if (!(amount > 0)) return null;
    // Start at the center of the thickest contiguous moist layer above the surface.
    let depth = 0;
    let longest = 0;
    let center;
    for (let row = 0; row < ROWS; row += 1) {
      const wet = data.wet[row * data.width + col];
      depth = wet <= 3 ? depth + 1 : 0;
      if (depth <= longest) continue;
      longest = depth;
      center = row - (depth - 1) / 2;
    }
    const phases = new Uint8Array(ROWS);
    const profile = frame.profiles[col];
    for (let row = Math.floor(center ?? ROWS); row < ROWS; row += 1) {
      const i = row * data.width + col;
      const height = data.height[i];
      if (!Number.isFinite(height)) continue;
      // Reuse the surface diagnostic with this altitude as the bottom of the profile.
      const truncated = precipitationProfileAtElevation(height, (level) => level, profile);
      const { phase } = precipitationFromProfile(amount, data.temperature[i], truncated);
      if (PHASE_SCALE.colors[phase - 1]) phases[row] = phase;
    }
    return { surfacePhase, rate: amount / data.rainHours, center, phases };
  });
}

function createSectionPrecipitation(canvas, reduced) {
  const drop = new Path2D('M0 -4 C-1 -2 -3 0 -3 2 A3 3 0 0 0 3 2 C3 0 1 -2 0 -4Z');
  const ice = new Path2D('M0 -4 L3 0 0 4 -3 0Z');
  const snow = new Path2D();
  for (let i = 0; i < 6; i += 1) {
    const angle = i * Math.PI / 3;
    const x = Math.cos(angle), y = Math.sin(angle);
    snow.moveTo(0, 0);
    snow.lineTo(4 * x, 4 * y);
    snow.moveTo(3 * x + 1.3 * y, 3 * y - 1.3 * x);
    snow.lineTo(2 * x, 2 * y);
    snow.lineTo(3 * x - 1.3 * y, 3 * y + 1.3 * x);
  }
  let sources = [];
  let current, plot, request = 0;
  let size = 1, density = 1, playbackRate = 1;
  let elapsed = 0, lastTime;
  function stop() {
    cancelAnimationFrame(request);
    request = 0;
    lastTime = undefined;
  }
  function symbol(context, shape, x, y, color, scale = 1) {
    context.save();
    context.translate(x, y);
    context.scale(size * scale, size * scale);
    context.lineWidth = shape === snow ? 2.5 : 1.4;
    context.strokeStyle = '#192631';
    context.stroke(shape);
    if (shape === snow) {
      context.lineWidth = 1.15;
      context.strokeStyle = color;
      context.stroke(shape);
    } else {
      context.fillStyle = color;
      context.fill(shape);
    }
    context.restore();
  }
  function draw(time) {
    const context = plotContext(canvas, plot);
    clipToPlot(context, plot);
    context.lineJoin = 'round';
    context.lineCap = 'round';
    for (const { x, start, ground, surfacePhase, phases, rate, offset } of sources) {
      const length = ground - start - (1 + size * 4);
      const count = clamp(Math.ceil(length * density / (58 - 23 * rate / (rate + 4))), 1, 16);
      const speed = (surfacePhase === PHASE.SNOW ? 19 : surfacePhase === PHASE.SLEET ? 32 : 53) +
        (surfacePhase === PHASE.SNOW ? 20 : 134) * rate / (rate + 7);
      for (let i = 0; i < count; i += 1) {
        const y = start + ((i + offset) * length / count + time * speed / 1000) % length;
        const phase = phases[Math.round(plot.originRow + y / plot.stepY)];
        const color = PHASE_SCALE.colors[phase - 1];
        if (!color) continue;
        if (phase === PHASE.SLEET) {
          symbol(context, snow, x - size * .6, y - size * .6, PHASE_SCALE.colors[PHASE.SNOW - 1]);
          symbol(context, drop, x + size * 1.5, y + size, color, .72);
        } else {
          const shape = phase === PHASE.SNOW ? snow : phase === PHASE.ICE_PELLETS ? ice : drop;
          symbol(context, shape, x, y, color);
        }
      }
    }
    context.restore();
  }
  function animate(time) {
    if (lastTime !== undefined) elapsed += Math.min(time - lastTime, 100) * playbackRate;
    lastTime = time;
    draw(elapsed);
    request = requestAnimationFrame(animate);
  }
  function refresh() {
    stop();
    if (!sources.length || document.hidden) return;
    if (reduced.matches) draw(0);
    else request = requestAnimationFrame(animate);
  }
  reduced.addEventListener('change', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    show(origins, geometry, layer) {
      canvas.style.opacity = String(layer?.opacity ?? 0);
      const nextSize = (layer?.options.size ?? 65) / 100;
      const nextDensity = Math.sqrt((layer?.options.density ?? 100) / 100);
      const nextRate = layer?.options.speed ?? 1;
      if (origins && origins === current && plot && geometry &&
          plot.view === geometry.view && plot.width === geometry.width && plot.height === geometry.height &&
          plot.ratio === geometry.ratio && nextSize === size && nextDensity === density && nextRate === playbackRate) return;
      if (origins !== current) elapsed = 0;
      current = origins;
      plot = geometry;
      size = nextSize;
      density = nextDensity;
      playbackRate = nextRate;
      const selected = new Map();
      origins?.forEach((source, col) => {
        if (!source?.phases.some(Boolean)) return;
        const x = plot.x(col / (origins.length - 1));
        const start = (source.center - plot.originRow) * plot.stepY;
        const ground = plot.terrain[col];
        if (x < 0 || x > plot.plotWidth || start >= plot.plotHeight || ground <= 0 || !(ground - start > 10)) return;
        const group = Math.floor(x * density / 22) * (PHASE_SCALE.colors.length + 1) + Math.max(PHASE.NONE, source.surfacePhase);
        if (source.rate <= (selected.get(group)?.rate ?? 0)) return;
        selected.set(group, { ...source, x, start, ground, offset: col * .618 % 1 });
      });
      sources = [...selected.values()];
      canvas.hidden = !sources.length;
      refresh();
    },
  };
}

function drawCrossSection(canvases, data, layers, view) {
  const { chart, middle, upper, annotations, rain, precipitation, particles } = canvases;
  const { clientWidth: width, clientHeight: height } = chart;
  const left = 50, top = 24;
  const plotWidth = width - left - 56, plotHeight = height - top - 23;
  if (plotWidth <= 0 || plotHeight <= 0) return null;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const { scale } = view;
  const stepX = plotWidth * scale / (data.width - 1);
  const stepY = plotHeight * scale / (ROWS - 1);
  const originCol = view.left * (data.width - 1), originRow = view.top * (ROWS - 1);
  const logDepth = Math.log(data.bottom / TOP);
  const x = (fraction) => (fraction - view.left) * plotWidth * scale;
  const y = (pressure) => (Math.log(pressure / TOP) / logDepth - view.top) * plotHeight * scale;
  const terrain = data.surface.map((pressure) => pressure > TOP ? y(pressure) : NaN);
  const axisSteps = clamp(Math.floor(plotWidth / 62), 2, 9);
  const plot = { left, top, width, height, plotWidth, plotHeight, stepX, stepY, ratio, terrain, view,
    originCol, originRow, x, axisSteps };
  const base = plotContext(chart, plot);
  const groups = [base, plotContext(middle, plot), plotContext(upper, plot)];
  const notes = plotContext(annotations, plot);
  const pressureAt = (fraction) => TOP * Math.exp(logDepth * fraction);
  const min = pressureAt(view.top), max = pressureAt(view.top + 1 / scale);
  const stride = max - min <= 215 ? 25 : max - min <= 420 ? 50 : 100;
  const ticks = [];
  for (let p = Math.ceil((min - .01) / stride) * stride; p <= max + .01; p += stride) ticks.push(p);

  base.fillStyle = layers.some(({ id }) => id === 'humidity') ? '#28323d' : '#192631';
  base.fillRect(0, 0, plotWidth, plotHeight);
  groups.forEach((c) => clipToPlot(c, plot));
  base.strokeStyle = '#d4e4eb3d';
  base.lineWidth = 1;
  for (const p of ticks) {
    base.beginPath();
    base.moveTo(0, y(p));
    base.lineTo(plotWidth, y(p));
    base.stroke();
  }
  paintSurface(base, data, plot);
  const map = { width: plotWidth, height: plotHeight,
    pixel: ([km, logPressure]) => [x(km / data.distance), ((logPressure - LOG_TOP) / data.logStep - originRow) * stepY] };
  const placed = [];
  function aboveTerrain(px, py) {
    const start = Math.max(0, Math.floor(originCol + (px - 16) / stepX));
    const end = Math.min(data.width - 1, Math.ceil(originCol + (px + 16) / stepX));
    for (let col = start; col <= end; col += 1) {
      if (Number.isFinite(terrain[col]) && py + 9 >= terrain[col]) return false;
    }
    return true;
  }

  let group = 0;
  rain.hidden = !layers.some(({ id }) => id === 'rain');
  const labelLayers = [];
  for (const layer of [...layers].reverse()) {
    const { id, opacity } = layer;
    if (id === 'along' || id === 'rain') {
      const motion = id === 'along' ? particles : rain;
      motion.style.zIndex = String(group * 2 + 1);
      if (id === 'rain') {
        precipitation.style.zIndex = motion.style.zIndex;
        paintRain(rain, opacity, data, plot);
      } else particles.style.opacity = String(opacity);
      group += 1;
      continue;
    }
    const c = groups[group];
    c.globalAlpha = opacity;
    if (id === 'humidity' || id === 'wet') {
      c.imageSmoothingEnabled = id === 'humidity';
      c.drawImage(layerRaster(data, layer), x(0) - stepX / 2, -(originRow + .5) * stepY,
        data.width * stepX, ROWS * stepY);
    }
    for (const [bands, color, dash, majorStep, target, label, onlyMajor] of contourSpecs(data, layer)) {
      const isMajor = (value) => value % majorStep === 0;
      const style = { linearly: true, outline: 2.4, width: .95, majorWidth: 1.5, lineColor: color, majorColor: color, dash };
      if (id === 'freezing') Object.assign(style, { majorWidth: 3, majorOutline: 4.5 });
      paintUpperContours(c, { bands, isMajor, labelledBands: [], style }, map, null, placed);
      const labelledBands = [...bands].filter(([level]) => !onlyMajor || isMajor(level))
        .sort(([a], [b]) => Number(isMajor(b)) - Number(isMajor(a)))
        .map(([level, lines]) => [label(level), lines]);
      labelLayers.unshift({ bands, isMajor, labelledBands, opacity,
        style: { ...style, labelOverLand: true, labelsOnly: true, allowLabel: aboveTerrain, labelColor: color,
          labelTarget: (level, width) => width * (target + ((Math.abs(parseFloat(String(level).replace('−', '-'))) % 3) - 1) * .035) } });
    }
  }
  groups.forEach((c) => c.restore());

  clipToPlot(notes, plot);
  for (const layer of labelLayers) {
    notes.globalAlpha = layer.opacity;
    paintUpperContours(notes, layer, map, null, placed);
  }
  notes.restore();
  notes.strokeStyle = '#617484';
  notes.strokeRect(0, 0, plotWidth, plotHeight);
  notes.font = '12px system-ui';
  notes.fillStyle = '#c1ced9';
  notes.textBaseline = 'middle';
  notes.textAlign = 'right';
  notes.fillText('hPa', -8, -13);
  for (const p of ticks) notes.fillText(p, -8, y(p));
  notes.fillText('高度 km（断面中央）', plotWidth + 46, -13);
  notes.textAlign = 'left';
  for (const p of ticks) {
    const height = data.axisHeight(p);
    if (Number.isFinite(height)) notes.fillText((height / 1000).toFixed(1), plotWidth + 8, y(p));
  }
  notes.beginPath();
  for (let i = 0; i <= axisSteps; i += 1) {
    const position = plotWidth * i / axisSteps;
    notes.moveTo(position, plotHeight);
    notes.lineTo(position, plotHeight + 5);
  }
  notes.stroke();
  for (const marker of data.geography.markers) {
    const position = x(marker.at);
    if (position < 0 || position > plotWidth) continue;
    notes.fillStyle = marker.kind === 'offshore' ? OFFSHORE_MARK_COLOR : COAST_MARK_COLOR;
    notes.fillRect(position - 1.2, plotHeight - 6, 2.4, 6);
  }
  notes.font = '700 12px system-ui';
  notes.fillStyle = '#a1eee3';
  if (!view.left) notes.fillText('A 始点', 0, plotHeight + 15);
  notes.textAlign = 'center';
  notes.fillStyle = '#bdcbd6';
  notes.fillText('距離 km', plotWidth / 2, plotHeight + 15);
  notes.textAlign = 'right';
  notes.fillStyle = '#f5be91';
  if (view.left + 1 / scale >= 1 - 1e-6) notes.fillText('B 終点', plotWidth, plotHeight + 15);
  return plot;
}

function windAt(data, plot, x, y) {
  if (x < 0 || x > plot.plotWidth || y < 0 || y > plot.plotHeight) return null;
  const gx = clamp(x / plot.stepX + plot.originCol, 0, data.width - 1);
  const gy = clamp(y / plot.stepY + plot.originRow, 0, ROWS - 1);
  const col = Math.min(data.width - 2, Math.floor(gx));
  const row = Math.min(ROWS - 2, Math.floor(gy));
  const fx = gx - col;
  const fy = gy - row;
  const ground = (1 - fx) * plot.terrain[col] + fx * plot.terrain[col + 1];
  if (!(y < ground)) return null;
  const i = row * data.width + col;
  const j = i + data.width;
  const blend = (field) => (1 - fy) * ((1 - fx) * field[i] + fx * field[i + 1]) +
    fy * ((1 - fx) * field[j] + fx * field[j + 1]);
  const along = blend(data.along);
  if (!Number.isFinite(along)) return null;
  const vertical = blend(data.omega);
  const omega = Number.isFinite(vertical) ? vertical : 0;
  const pressurePa = TOP * 100 * Math.exp(gy * data.logStep);
  // Use geometric vertical speed for the m/s legend, and omega for the plotted motion.
  const kelvin = blend(data.temperature) + 273.15;
  const verticalSpeed = Number.isFinite(kelvin) ? -omega * 287.05 * kelvin / (9.80665 * pressurePa) : 0;
  const speed = Math.hypot(along, verticalSpeed);
  // Plot coordinates are distance and log-pressure. Positive omega moves down the chart.
  return [along * plot.plotWidth * plot.view.scale / (data.distance * 1000),
    omega / pressurePa * plot.stepY / data.logStep, speed];
}

function createSectionWind(canvas, reduced) {
  const context = canvas.getContext('2d');
  let data, plot, request = 0, last = 0;
  let particles = [];
  let density = 1;
  let playbackRate = 1;
  let colors = WIND_COLORS;
  function seed(age = 0) {
    const head = { x: Math.random() * plot.plotWidth, y: Math.random() * plot.plotHeight, time: age };
    return { head, trail: [head], age, lifetime: 5 + Math.random() * 4 };
  }
  function stop() {
    cancelAnimationFrame(request);
    request = last = 0;
  }
  function resizeParticles() {
    const baseCount = Math.max(80, plot.plotWidth * plot.plotHeight / 960);
    const count = Math.min(800, Math.round(baseCount * density));
    if (particles.length > count) particles.length = count;
    while (particles.length < count) particles.push(seed(Math.random() * 3));
  }
  const paths = () => new Array(colors.length);
  const band = (speed) => WIND_SCALE.findLastIndex(([min]) => speed >= min);
  function stroke(strokes, opacity) {
    context.globalAlpha = opacity;
    strokes.forEach((path, i) => {
      context.strokeStyle = colors[i];
      context.stroke(path);
    });
    context.globalAlpha = 1;
  }
  function refresh() {
    stop();
    if (!data || document.hidden) return;
    context.clearRect(0, 0, plot.width, plot.height);
    if (reduced.matches) {
      const strokes = paths();
      const spacing = 25 / Math.sqrt(density);
      for (let y = spacing / 2; y < plot.plotHeight; y += spacing) {
        for (let x = spacing / 2; x < plot.plotWidth; x += spacing) {
          const vector = windAt(data, plot, x, y);
          if (!vector) continue;
          const [vx, vy, speed] = vector;
          const length = Math.hypot(vx, vy);
          if (length < .0002) continue;
          const dx = vx / length;
          const dy = vy / length;
          const endX = x + 7 * dx;
          const endY = y + 7 * dy;
          if (!windAt(data, plot, endX, endY)) continue;
          const i = band(speed);
          const path = strokes[i] ??= new Path2D();
          path.moveTo(plot.left + x, plot.top + y);
          path.lineTo(plot.left + endX, plot.top + endY);
          path.lineTo(plot.left + endX - 3 * (dx - dy), plot.top + endY - 3 * (dy + dx));
          path.moveTo(plot.left + endX, plot.top + endY);
          path.lineTo(plot.left + endX - 3 * (dx + dy), plot.top + endY - 3 * (dy - dx));
        }
      }
      stroke(strokes, .7);
    } else request = requestAnimationFrame(animate);
  }
  function advance(particle, seconds) {
    const { x, y } = particle.head;
    const vector = windAt(data, plot, x, y);
    if (!vector) return false;
    const [vx, vy, speed] = vector;
    const nextX = x + vx * seconds;
    const nextY = y + vy * seconds;
    if (!windAt(data, plot, (x + nextX) / 2, (y + nextY) / 2) || !windAt(data, plot, nextX, nextY)) return false;
    const point = { x: nextX, y: nextY, time: particle.age, band: band(speed) };
    particle.head = point;
    if (point.time - particle.trail.at(-1).time >= TRAIL_SAMPLE_SECONDS) particle.trail.push(point);
    return true;
  }
  function trace(particle, strokes) {
    const { head, age, trail } = particle;
    const { left, top } = plot;
    const cutoff = age - TRAIL_SECONDS;
    while (trail.length > 1 && trail[1].time <= cutoff) trail.shift();
    let previous = trail[0];
    let drawn;
    for (let i = 1; i <= trail.length; i += 1) {
      const next = trail[i] ?? head;
      if (next === previous || next.time <= cutoff) continue;
      const strength = Math.min(strokes.length - 1, Math.floor(strokes.length * (next.time - cutoff) / TRAIL_SECONDS));
      const path = strokes[strength][next.band] ??= new Path2D();
      if (path !== drawn) {
        const f = Math.max(0, (cutoff - previous.time) / (next.time - previous.time));
        path.moveTo(left + previous.x + f * (next.x - previous.x), top + previous.y + f * (next.y - previous.y));
      }
      path.lineTo(left + next.x, top + next.y);
      previous = next;
      drawn = path;
    }
  }
  function animate(time) {
    const elapsed = last ? Math.min((time - last) / 1000, .05) : 1 / 60;
    last = time;
    const { plotWidth, plotHeight } = plot;
    context.clearRect(0, 0, plot.width, plot.height);
    const strokes = TRAIL_OPACITY.map(paths);
    // Use a common time scale for both components and slow down short transects.
    const seconds = elapsed * playbackRate * Math.min(3500, 2.4 * data.distance * 1000 / Math.max(plotWidth, plotHeight));
    particles.forEach((particle, i) => {
      particle.age += elapsed;
      if (!particle.stopped) particle.stopped = particle.age > particle.lifetime || !advance(particle, seconds);
      if (particle.age - particle.head.time >= TRAIL_SECONDS || (particle.stopped && particle.head === particle.trail[0])) {
        particles[i] = seed();
        return;
      }
      trace(particle, strokes);
    });
    strokes.forEach((paths, i) => stroke(paths, TRAIL_OPACITY[i]));
    request = requestAnimationFrame(animate);
  }
  reduced.addEventListener('change', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    setDensity(value) {
      density = value;
      if (!data || !plot) return;
      resizeParticles();
      if (reduced.matches) refresh();
    },
    setPlaybackRate(value) {
      playbackRate = value;
    },
    setColors(next) {
      if (colors.every((color, i) => color === next[i])) return;
      colors = [...next];
      if (reduced.matches) refresh();
    },
    show(field, geometry) {
      if (field && field === data && geometry && plot &&
          geometry.width === plot.width && geometry.height === plot.height && geometry.ratio === plot.ratio &&
          geometry.view === plot.view) return;
      data = field;
      plot = geometry;
      canvas.hidden = !data || !plot;
      if (canvas.hidden) {
        stop();
        return;
      }
      canvas.width = Math.round(plot.width * plot.ratio);
      canvas.height = Math.round(plot.height * plot.ratio);
      context.setTransform(plot.ratio, 0, 0, plot.ratio, 0, 0);
      context.beginPath();
      context.rect(plot.left, plot.top, plot.plotWidth, plot.plotHeight);
      context.clip();
      context.lineWidth = 1.25;
      context.lineCap = 'round';
      particles = [];
      resizeParticles();
      refresh();
    },
  };
}

function createSectionLayers(get, boxes, repaint) {
  const layerOrder = get('section-layer-order');
  const up = get('section-layer-up');
  const down = get('section-layer-down');
  const opacity = get('section-layer-opacity');
  const opacityValue = get('section-layer-opacity-value');
  const colorFields = get('section-layer-colors');
  const numberFields = get('section-layer-numbers');
  const properties = get('section-layer-properties');
  const windSettings = get('section-wind-settings');
  const layers = LAYER_DEFAULTS.map(([id, label, colors, colorLabels]) =>
    ({ id, label, colors: [...colors], colorLabels, opacity: 1,
      options: Object.fromEntries((LAYER_NUMBERS[id] ?? []).map(([key, , , value]) => [key, value])) }));
  let selected;
  let drag;
  const workspace = layerOrder.closest('.section-workspace');
  const controls = layerOrder.closest('.section-side-controls');
  for (const layer of layers) {
    const row = document.createElement('div');
    row.className = 'section-layer-row';
    const grip = document.createElement('span');
    grip.className = 'overlay-drag section-layer-grip';
    grip.setAttribute('aria-hidden', 'true');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'section-layer-select';
    button.textContent = layer.label;
    button.addEventListener('click', () => {
      selected = layer === selected ? undefined : layer;
      render();
    });
    grip.addEventListener('pointerdown', (event) => startDrag(event, layer));
    row.append(grip, button);
    layer.row = row;
    layer.button = button;
    layerOrder.append(row);
  }
  function renderOrder() {
    up.disabled = !selected || selected === layers[0];
    down.disabled = !selected || selected === layers.at(-1);
  }
  function render() {
    renderOrder();
    for (const layer of layers) layer.button.setAttribute('aria-pressed', String(layer === selected));
    properties.hidden = !selected;
    windSettings.hidden = selected?.id !== 'along';
    if (!selected) return;
    opacity.value = Math.round(selected.opacity * 100);
    opacityValue.value = opacity.value + '%';
    opacity.setAttribute('aria-valuetext', opacityValue.value);
    const layer = selected;
    numberFields.replaceChildren(...(LAYER_NUMBERS[layer.id] ?? []).map(([key, name, unit, , min, max, step]) => {
      const label = document.createElement('label');
      label.textContent = name;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = min;
      input.max = max;
      input.step = step;
      input.value = layer.options[key];
      input.setAttribute('aria-label', name + '（' + unit + '）');
      input.addEventListener('change', () => {
        if (Number.isFinite(input.valueAsNumber)) layer.options[key] = clamp(Math.round(input.valueAsNumber / step) * step, min, max);
        input.value = layer.options[key];
        repaint();
      });
      label.append(input, unit);
      return label;
    }));
    colorFields.replaceChildren(...selected.colors.map((color, i) => {
      const label = document.createElement('label');
      label.textContent = selected.colorLabels[i];
      const input = document.createElement('input');
      input.type = 'color';
      input.value = color;
      input.addEventListener('input', () => {
        selected.colors[i] = input.value;
        repaint();
      });
      label.append(input);
      return label;
    }));
  }
  function placeRow(layer, index, others) {
    layerOrder.insertBefore(layer.row, others[index]?.row ?? null);
  }
  function move(delta) {
    const index = layers.indexOf(selected);
    const next = index + delta;
    if (drag || next < 0 || next >= layers.length) return;
    const others = layers.filter((layer) => layer !== selected);
    placeRow(selected, next, others);
    commitOrder(selected, next);
    selected.button.scrollIntoView({ block: 'nearest' });
    if ((delta < 0 ? up : down).disabled) {
      (delta < 0 ? down : up).focus({ preventScroll: true });
    }
  }
  function commitOrder(layer, index) {
    layers.splice(layers.indexOf(layer), 1);
    layers.splice(index, 0, layer);
    renderOrder();
    repaint();
  }
  function startDrag(event, layer) {
    if (drag || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    layerOrder.setPointerCapture(event.pointerId);
    drag = { layer, pointer: event.pointerId, startY: event.clientY, frame: 0,
      others: layers.filter((item) => item !== layer), index: layers.indexOf(layer) };
    layer.row.classList.add('is-dragging');
  }
  function dragBounds() {
    const list = layerOrder.getBoundingClientRect();
    const panel = controls.getBoundingClientRect();
    const viewport = workspace.getBoundingClientRect();
    return { left: list.left, right: list.right,
      top: Math.max(list.top, panel.top, viewport.top),
      bottom: Math.min(list.bottom, panel.bottom, viewport.bottom) };
  }
  function insideDragBounds(x, y, { left, right, top, bottom }) {
    return bottom > top && x >= left && x <= right && y >= top - 14 && y <= bottom + 14;
  }
  function updateDrag(autoscroll = true) {
    cancelAnimationFrame(drag.frame);
    const { x, y, layer, others } = drag;
    const bounds = dragBounds();
    if (!insideDragBounds(x, y, bounds)) return;
    const next = others.findIndex(({ row }) => {
      const { top, height } = row.getBoundingClientRect();
      return y < top + height / 2;
    });
    const index = next < 0 ? others.length : next;
    if (index !== drag.index) {
      placeRow(layer, index, others);
      drag.index = index;
    }
    if (!autoscroll) return;
    const edge = Math.min(26, (bounds.bottom - bounds.top) / 3);
    const offset = y - clamp(y, bounds.top + edge, bounds.bottom - edge);
    if (!offset) return;
    const distance = Math.sign(offset) * Math.min(12, 2 + Math.abs(offset) / 4);
    drag.frame = requestAnimationFrame(() => {
      const list = layerOrder.getBoundingClientRect();
      const clipped = distance < 0 ? list.top < bounds.top : list.bottom > bounds.bottom;
      const scrollers = clipped ? [layerOrder, controls, workspace] : [layerOrder];
      for (const scroller of scrollers) {
        const previous = scroller.scrollTop;
        scroller.scrollTop += distance;
        if (scroller.scrollTop === previous) continue;
        updateDrag();
        break;
      }
    });
  }
  function finishDrag(commit) {
    const { layer, pointer, frame, index, others } = drag;
    const start = layers.indexOf(layer);
    drag = undefined;
    cancelAnimationFrame(frame);
    layer.row.classList.remove('is-dragging');
    if (layerOrder.hasPointerCapture(pointer)) layerOrder.releasePointerCapture(pointer);
    if (index !== start) {
      if (commit) commitOrder(layer, index);
      else placeRow(layer, start, others);
    }
  }
  layerOrder.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    if (!drag.active && Math.abs(event.clientY - drag.startY) < 5) return;
    drag.active = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    updateDrag();
  });
  layerOrder.addEventListener('pointerup', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    const commit = drag.active && insideDragBounds(event.clientX, event.clientY, dragBounds());
    if (commit) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateDrag(false);
    }
    finishDrag(commit);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    layerOrder.addEventListener(type, (event) => {
      if (event.pointerId === drag?.pointer) finishDrag(false);
    });
  }
  layerOrder.closest('dialog').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drag) return;
    event.preventDefault();
    event.stopPropagation();
    finishDrag(false);
  }, { capture: true });
  up.addEventListener('click', () => move(-1));
  down.addEventListener('click', () => move(1));
  opacity.addEventListener('input', () => {
    if (!selected) return;
    selected.opacity = opacity.valueAsNumber / 100;
    opacityValue.value = opacity.value + '%';
    opacity.setAttribute('aria-valuetext', opacityValue.value);
    repaint();
  });
  render();
  return {
    visible: () => layers.filter(({ id, opacity }) => boxes[id].checked && !boxes[id].disabled && opacity > 0),
  };
}

export function createCrossSection(dialog, load, loadPrecipitation, municipalityAt, loadNames) {
  const get = (id) => dialog.querySelector('#' + id);
  const chart = get('section-chart');
  const figure = get('section-figure');
  const places = get('section-places');
  const landmarks = get('section-landmarks');
  const leaders = get('section-leaders');
  const canvases = { chart, middle: get('section-middle'), upper: get('section-upper'),
    annotations: get('section-annotations'), rain: get('section-rain-canvas'), precipitation: get('section-precipitation'),
    particles: get('section-particles') };
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const wind = createSectionWind(canvases.particles, reducedMotion);
  const precipitation = createSectionPrecipitation(canvases.precipitation, reducedMotion);
  const flowKey = get('section-flow-key');
  const flowBands = WIND_SCALE.map(([min], i) => {
    const label = document.createElement('b');
    label.textContent = i ? `${min}〜` : `${WIND_SCALE[1][0]}未満`;
    label.title = WIND_LABELS[i];
    label.setAttribute('aria-label', label.title);
    return label;
  });
  flowKey.append(...flowBands);
  const density = get('section-wind-density');
  const speed = get('section-wind-speed');
  const status = get('section-status');
  const controls = get('section-options');
  const controlsPanel = get('section-layer-settings');
  const zoomReset = get('section-zoom-reset');
  const zoomIn = get('section-zoom-in');
  const zoomOut = get('section-zoom-out');
  const boxes = Object.fromEntries(LAYER_DEFAULTS.map(([id]) => [id, get('section-' + id)]));
  const layerSettings = createSectionLayers(get, boxes, schedulePaint);
  const values = get('section-values');
  const rainKey = get('section-rain-key');
  const phaseKey = get('section-phase-key');
  const phaseLabels = PHASE_SCALE.labels.map((label, i) => {
    const item = document.createElement('span');
    item.textContent = label;
    item.style.setProperty('--phase-color', PHASE_SCALE.colors[i]);
    return item;
  });
  phaseKey.append(...phaseLabels);
  get('section-rain-bands').replaceChildren(...RAIN_SCALE.limits.map((limit, i) => {
    const item = document.createElement('span');
    item.textContent = String(limit) + (i === RAIN_SCALE.limits.length - 1 ? '+' : '');
    item.style.borderColor = RAIN_SCALE.colors[i];
    return item;
  }));
  let request;
  let data;
  let plot;
  let displayedContext;
  let activeRoute;
  let view = FULL_VIEW;
  let pan;
  let pendingPaint = 0;

  function drawLeaders() {
    if (!plot || landmarks.hidden || !landmarks.childElementCount) {
      leaders.hidden = true;
      return;
    }
    const section = figure.getBoundingClientRect();
    const labels = landmarks.getBoundingClientRect();
    const bounds = chart.getBoundingClientRect();
    const start = bounds.top + plot.top + plot.plotHeight;
    const height = Math.max(0, labels.bottom - start);
    if (!height) return;
    leaders.hidden = false;
    leaders.style.top = start - section.top + 'px';
    leaders.style.height = height + 'px';
    leaders.width = Math.round(section.width * plot.ratio);
    leaders.height = Math.round(height * plot.ratio);
    const c = leaders.getContext('2d');
    c.setTransform(plot.ratio, 0, 0, plot.ratio, 0, 0);
    c.lineWidth = 1;
    c.globalAlpha = .72;
    for (const [i, node] of [...landmarks.children].entries()) {
      const name = node.getBoundingClientRect();
      if (node.hidden || name.top < labels.top || name.bottom > labels.bottom + .5) continue;
      const marker = data.geography.markers[i];
      const x = bounds.left - section.left + plot.left + plot.x(marker.at);
      const end = name.left - section.left + name.width / 2;
      const y = name.top - start;
      c.strokeStyle = node.dataset.kind === 'offshore' ? OFFSHORE_MARK_COLOR : COAST_MARK_COLOR;
      c.beginPath();
      c.moveTo(x, 0);
      c.lineTo(x, Math.min(27, y - 5));
      c.lineTo(end, y - 2);
      c.stroke();
    }
  }

  function positionLandmarks() {
    if (!plot || !data) return;
    const markers = data.geography.markers;
    const visible = [...landmarks.children].filter((node, i) => {
      const x = plot.x(markers[i].at);
      node.hidden = x < -.1 || x > plot.plotWidth + .1;
      return !node.hidden;
    });
    landmarks.hidden = !visible.length;
    const occupied = [];
    const available = landmarks.clientWidth;
    for (const node of visible) {
      const marker = markers[Number(node.dataset.marker)];
      const width = node.offsetWidth;
      const x = clamp(plot.left + plot.x(marker.at) - width / 2, 3, Math.max(3, available - width - 3));
      let row = occupied.findIndex((edge) => edge + 8 < x);
      if (row === -1) row = occupied.length;
      occupied[row] = x + width;
      node.style.left = x + 'px';
      node.style.top = row * 18 + 'px';
    }
    landmarks.style.height = occupied.length * 18 + 'px';
    drawLeaders();
  }

  landmarks.addEventListener('scroll', drawLeaders);

  function labelDistances() {
    const extra = plot.plotWidth / plot.axisSteps / 2;
    places.style.gridTemplateColumns = 'repeat(' + (plot.axisSteps + 1) + ', minmax(0, 1fr))';
    places.style.marginInlineStart = plot.left - extra + 'px';
    places.style.marginInlineEnd = plot.width - plot.left - plot.plotWidth - extra + 'px';
    places.replaceChildren(...Array.from({ length: plot.axisSteps + 1 }, (_, i) => {
      const tick = document.createElement('li');
      tick.textContent = distanceText(data.distance * (view.left + i / (plot.axisSteps * view.scale)), data.distance);
      return tick;
    }));
  }

  function paint() {
    if (!data || !dialog.open) return;
    const shown = layerSettings.visible();
    const byLayer = new Map(shown.map((layer) => [layer.id, layer]));
    const along = byLayer.get('along');
    flowKey.hidden = !along;
    if (along) {
      flowBands.forEach((node, i) => { node.style.setProperty('--wind-band-color', along.colors[i]); });
      wind.setColors(along.colors);
    }
    const across = byLayer.get('across');
    get('section-across-key').hidden = !across;
    if (across) get('section-across-key').querySelectorAll('b').forEach((node, i) => { node.style.color = across.colors[i]; });
    const humidity = byLayer.get('humidity');
    const humidityKey = get('section-humidity-key');
    humidityKey.hidden = !humidity;
    if (humidity) humidityKey.querySelector('span').style.backgroundImage =
      'linear-gradient(to right, ' + humidityStops(humidity.colors[0]).join(', ') + ')';
    const rainLayer = byLayer.get('rain');
    rainKey.hidden = !rainLayer;
    phaseKey.hidden = !rainLayer || !data.animatedPhases?.size;
    if (!phaseKey.hidden) phaseLabels.forEach((label, i) => { label.hidden = !data.animatedPhases.has(i + 1); });
    if (data.rainHours) get('section-rain-period').textContent = '前' + data.rainHours + '時間の降水量（mm）';
    const theta = byLayer.get('theta');
    boxes.theta.parentElement.style.color = theta?.colors[0] ?? '';
    plot = drawCrossSection(canvases, data, shown, view);
    if (!plot) return;
    labelDistances();
    positionLandmarks();
    wind.show(along ? data : null, plot);
    precipitation.show(rainLayer ? data.precipitation : null, plot, rainLayer);
  }

  function schedulePaint() {
    if (pendingPaint) return;
    pendingPaint = requestAnimationFrame(() => {
      pendingPaint = 0;
      paint();
    });
  }

  async function labelPlaces(route, markers, signal) {
    const names = [];
    landmarks.replaceChildren(...markers.map((marker, i) => {
      const tick = document.createElement('li');
      tick.dataset.marker = i;
      tick.dataset.kind = marker.kind;
      const km = document.createElement('span');
      km.textContent = distanceText(route.distance * marker.at, route.distance) + ' km';
      const name = document.createElement('span');
      name.textContent = marker.label;
      tick.append(km, name);
      names.push(name);
      return tick;
    }));
    const pending = markers.map((marker, i) => [marker, names[i]]).filter(([marker]) => marker.probes.length);
    for (let i = 0; i < pending.length && !signal.aborted; i += 4) {
      await Promise.all(pending.slice(i, i + 4).map(async ([{ probes, feature }, label]) => {
        for (const point of probes) {
          if (signal.aborted) return;
          const name = await municipalityAt(point, signal).catch(() => null);
          if (!signal.aborted && name) {
            label.textContent = (feature ? feature + ' · ' : '') + name.prefecture + ' ' + name.municipality;
            positionLandmarks();
            return;
          }
        }
      }));
    }
  }

  function updateView(next) {
    view = next;
    zoomReset.hidden = view.scale === 1;
    zoomOut.disabled = view.scale === 1;
    zoomIn.disabled = view.scale === 8;
    chart.classList.toggle('section-pan-ready', view.scale > 1);
    values.textContent = '';
    schedulePaint();
  }

  function zoom(multiplier, x = .5, y = .5) {
    if (!plot || !data || pan) return;
    const scale = clamp(view.scale * multiplier, 1, 8);
    if (scale === view.scale) return;
    const change = 1 / view.scale - 1 / scale;
    const extent = 1 - 1 / scale;
    updateView({ scale, left: clamp(view.left + x * change, 0, extent), top: clamp(view.top + y * change, 0, extent) });
  }

  function plotPoint(event) {
    if (!plot) return null;
    const bounds = chart.getBoundingClientRect();
    const x = (event.clientX - bounds.left - plot.left) / plot.plotWidth;
    const y = (event.clientY - bounds.top - plot.top) / plot.plotHeight;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? [x, y] : null;
  }

  function endPan(event) {
    if (!pan || event.pointerId !== pan.id) return;
    pan = null;
    chart.classList.remove('section-panning');
    if (chart.hasPointerCapture(event.pointerId)) chart.releasePointerCapture(event.pointerId);
  }

  new ResizeObserver(schedulePaint).observe(chart);
  controls.addEventListener('change', schedulePaint);
  landmarks.addEventListener('scroll', drawLeaders);
  zoomReset.addEventListener('click', () => updateView(FULL_VIEW));
  zoomIn.addEventListener('click', () => zoom(1.5));
  zoomOut.addEventListener('click', () => zoom(1 / 1.5));
  chart.addEventListener('wheel', (event) => {
    const point = plotPoint(event);
    if (!point) return;
    event.preventDefault();
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? plot.plotHeight : 1;
    zoom(Math.exp(clamp(-event.deltaY * multiplier * .0025, -.8, .8)), ...point);
  }, { passive: false });
  chart.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pan || view.scale === 1 || !plotPoint(event)) return;
    event.preventDefault();
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY, original: view };
    values.textContent = '';
    chart.setPointerCapture(event.pointerId);
    chart.classList.add('section-panning');
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) chart.addEventListener(event, endPan);

  density.addEventListener('input', () => {
    const label = density.value + '%';
    get('section-wind-density-value').value = label;
    density.setAttribute('aria-valuetext', label);
    wind.setDensity(density.valueAsNumber / 100);
  });
  speed.addEventListener('input', () => {
    const label = speed.valueAsNumber.toFixed(1) + '倍';
    get('section-wind-speed-value').value = label;
    speed.setAttribute('aria-valuetext', label);
    wind.setPlaybackRate(speed.valueAsNumber);
  });
  const updateMotionPreference = () => { speed.disabled = reducedMotion.matches; };
  reducedMotion.addEventListener('change', updateMotionPreference);
  updateMotionPreference();
  chart.addEventListener('pointermove', (event) => {
    if (!plot || !data) return;
    if (pan?.id === event.pointerId) {
      const { original } = pan;
      const extent = 1 - 1 / original.scale;
      updateView({ scale: original.scale,
        left: clamp(original.left - (event.clientX - pan.x) / (plot.plotWidth * original.scale), 0, extent),
        top: clamp(original.top - (event.clientY - pan.y) / (plot.plotHeight * original.scale), 0, extent) });
      return;
    }
    const point = plotPoint(event);
    if (!point) {
      values.textContent = '';
      return;
    }
    const horizontal = plot.view.left + point[0] / plot.view.scale;
    const vertical = plot.view.top + point[1] / plot.view.scale;
    const col = clamp(Math.round(horizontal * (data.width - 1)), 0, data.width - 1);
    const row = clamp(Math.round(vertical * (ROWS - 1)), 0, ROWS - 1);
    const i = row * data.width + col;
    const pressure = Math.exp(LOG_TOP + row * data.logStep);
    const position = distanceText(horizontal * data.distance, data.distance) + ' km · ' + Math.round(pressure) + ' hPa';
    if (pressure > data.surface[col]) {
      values.textContent = position + ' · 地表より下';
      return;
    }
    const format = (value, unit, digits = 1, sign = false) => Number.isFinite(value)
      ? (sign && value > 0 ? '+' : '') + value.toFixed(digits).replace('-', '−') + unit : '欠測';
    const fields = ['高度 ' + format(data.height[i] / 1000, ' km'), '温位 ' + format(data.theta[i], ' K'),
      '沿断面 ' + format(data.along[i], ' m/s', 1, true), '直交 ' + format(data.across[i], ' m/s', 1, true)];
    if (boxes.along.checked && data.hasOmega) fields.push('鉛直流 ' + format(data.omega[i], ' Pa/s', 2, true));
    if (boxes.temperature.checked) fields.push('気温 ' + format(data.temperature[i], ' ℃'));
    if (boxes.humidity.checked) fields.push('相対湿度 ' + format(data.humidity[i], '%'));
    if (boxes.wet.checked) fields.push('湿数 ' + format(data.wet[i], ' ℃'));
    if (boxes.rain.checked && data.hasRain) {
      fields.push('地表降水量 ' + format(data.rain[col], ' mm'));
      const source = data.precipitation?.[col];
      const localPhase = PHASE_SCALE.labels[source?.phases[row] - 1];
      const surfacePhase = PHASE_SCALE.labels[source?.surfacePhase - 1];
      if (localPhase) fields.push('この高度の降水相 ' + localPhase);
      if (surfacePhase) fields.push('地表の降水相 ' + surfacePhase);
    }
    values.textContent = [position, ...fields].join(' · ');
  });
  chart.addEventListener('pointerleave', () => { values.textContent = ''; });
  get('section-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (!data) request?.abort();
    wind.show(null, null);
    precipitation.show(null, null);
    plot = null;
  });
  async function open(route, context) {
    if (data && displayedContext === context) {
      if (!dialog.open) dialog.showModal();
      schedulePaint();
      return;
    }
    if (route !== activeRoute) updateView(FULL_VIEW);
    activeRoute = route;
    request?.abort();
    const { signal } = request = new AbortController();
    data = plot = null;
    wind.show(null, null);
    precipitation.show(null, null);
    figure.hidden = controls.hidden = controlsPanel.hidden = true;
    rainKey.hidden = phaseKey.hidden = true;
    zoomIn.disabled = zoomOut.disabled = true;
    landmarks.hidden = true;
    values.textContent = '';
    get('section-context').textContent = context.label;
    get('section-route').textContent = context.routeLabel + ' · ' + Math.round(route.distance) + ' km';
    status.textContent = '断面データを読み込み中…';
    if (!dialog.open) dialog.showModal();
    try {
      const [fields, geography] = await Promise.all([load(context, signal), loadNames()]);
      signal.throwIfAborted();
      data = buildCrossSection(route, fields);
      if (!data) throw new Error('この区間に描画できる予報データがありません。');
      data.geography = sectionGeography(route, context.coast, geography, data.surfaceElevation);
      displayedContext = context;
      figure.hidden = controls.hidden = controlsPanel.hidden = false;
      zoomIn.disabled = view.scale === 8;
      zoomOut.disabled = view.scale === 1;
      boxes.along.disabled = !data.hasAlong;
      boxes.across.disabled = !data.hasAcross;
      boxes.rain.disabled = !data.hasRain;
      status.textContent = [data.hasAlong && !data.hasOmega ? '鉛直流は欠測。' : '',
        fields.interpolated ? '上層は時間内挿。' : '', geography ? '' : '地名データを取得できません。'].filter(Boolean).join(' ');
      void labelPlaces(route, data.geography.markers, signal);
      schedulePaint();
      if (data.rain.some((amount) => amount > 0)) {
        loadPrecipitation(context, route.points, signal).then((frame) => {
          if (signal.aborted || !frame.precipitation_phase) return;
          data.precipitation = precipitationOrigins(data, route, frame);
          data.animatedPhases = new Set();
          for (const source of data.precipitation) {
            if (!source) continue;
            for (const phase of source.phases) if (phase) data.animatedPhases.add(phase);
          }
          schedulePaint();
        }).catch(() => {
          if (!signal.aborted) status.textContent = [status.textContent, '降水相を取得できません。'].filter(Boolean).join(' ');
        });
      }
    } catch (error) {
      if (!signal.aborted) status.textContent = /[ぁ-ん一-龯]/.test(error.message)
        ? error.message : '断面データを取得できませんでした。時間をおいて選び直してください。';
    }
  }
  function clear() {
    request?.abort();
    data = plot = displayedContext = activeRoute = null;
    wind.show(null, null);
    precipitation.show(null, null);
    if (dialog.open) dialog.close();
  }
  return { open, clear };
}
