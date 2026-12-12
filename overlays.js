import { fieldAt, ISOTACH_INTERVAL, ISOTACH_LEVELS, KNOTS_PER_MPS, MISSING } from './layers.js?v=upper-moisture';

export const ISOBAR_INTERVAL = 2;
export const THETA_E_INTERVAL = 3;
export const TEMPERATURE_INTERVAL = 3;
export const HUMIDITY_INTERVAL = 10;
export const WIND_SPEED_INTERVAL = 5;
export const EDITABLE_LAYER_COLORS = {
  animation: '#e2fff2', barbs: '#111922', coastline: '#000000', pressure: '#e1e6ec', 'jet-guide': '#ffd05a',
};
export const JET_AXIS_MIN_KNOTS = 60;
const highlightedContours = {
  'cold-isotherms': {
    interval: TEMPERATURE_INTERVAL, unit: '℃', colors: {
      500: {
        '-27': '#c3e5ff', '-30': '#a9d3ff', '-33': '#8cbaff', '-36': '#729fff',
        '-39': '#5983ef', '-42': '#4b63df', '-45': '#3947c4',
      },
      700: { '-24': '#d0f8ac', '-27': '#a9e779', '-30': '#67d449', '-33': '#24b443' },
      850: { 0: '#ffbbcf', '-3': '#fb94b1', '-6': '#fa6180', '-9': '#f13a4f' },
    },
  },
  'warm-isotherms': {
    interval: TEMPERATURE_INTERVAL, unit: '℃', colors: {
      850: { 15: '#ffe0a3', 18: '#ffb457', 21: '#fa793c', 24: '#ed442f' },
    },
  },
  'rain-theta-e': {
    interval: 6, unit: 'K', colors: {
      850: { 330: '#ffe9b0', 336: '#ffd477', 342: '#ffaf54', 348: '#ff8738', 354: '#f86031', 360: '#ed352c' },
    },
  },
  'pacific-high': {
    interval: 60, unit: 'm', colors: {
      500: { 5820: '#ffd077', 5880: '#ff9e45', 5940: '#f04c32' },
    },
  },
  'jet-guide': {
    interval: 300, unit: 'm', colors: {
      500: { 5400: EDITABLE_LAYER_COLORS['jet-guide'], 5700: EDITABLE_LAYER_COLORS['jet-guide'] },
    },
  },
};
export const isHighlightedContour = (kind) => Object.hasOwn(highlightedContours, kind);
export const hasHighlightedContours = (kind, pressure) => Boolean(highlightedContours[kind]?.colors[pressure]);

export function highlightedContourLegend(kind, pressure) {
  const { colors, unit } = highlightedContours[kind];
  return Object.keys(colors[pressure]).map((value) => value.replace('-', '−')).join('・') + ' ' + unit;
}

export function contourSettings({ kind, field, contours }, level) {
  if (isHighlightedContour(kind)) {
    const { interval, unit, colors } = highlightedContours[kind];
    const thresholds = Object.keys(colors[level]).map(Number);
    return { interval, unit, min: unit === 'm' ? 10 : unit === '℃' ? .5 : 1,
      max: Math.max(...thresholds) - Math.min(...thresholds),
      color: EDITABLE_LAYER_COLORS[kind] ?? Object.values(colors[level])[0] };
  }
  if (kind === 'pressure') return { interval: ISOBAR_INTERVAL, unit: 'hPa', min: 1, max: 50, color: EDITABLE_LAYER_COLORS.pressure };
  if (!contours) return null;
  if (field === 'height') return { interval: heightContourInterval(level), unit: 'm', min: 10,
    max: 600, color: level === 500 ? '#ffe096' : '#e3eafa' };
  if (field === 'wind' && ISOTACH_LEVELS.includes(level)) {
    return { interval: ISOTACH_INTERVAL, unit: 'kt', min: 5, max: 60, color: '#182d27' };
  }
  const { interval, unit, style } = fieldContourStyles[field];
  return { interval, unit, min: unit === '℃' ? .5 : 1, max: field === 'upper_humidity' ? 50 : 30, color: style.lineColor };
}

export function withContourColor(features, color) {
  if (!color) return features;
  const { style } = features;
  return { ...features, style: { ...style, levelColor: () => color, majorColor: color, labelColor: color } };
}

export const heightContourInterval = (level) => level <= 500 ? 30 : 10;
const PRESSURE_STEP = ISOBAR_INTERVAL * 10;
const CENTER_CONTRAST = 8; // 0.8 hPa above a saddle or below a ridge
const CENTER_COLORS = { H: '#83cfff', L: '#ff9b79' };
const WIND_TIME_SCALE = 1 / 3;
const PRESSURE_SMOOTHING_KM = 55;
const HEIGHT_SMOOTHING_KM = 20;
const THERMAL_SMOOTHING_KM = 20;
const KM_PER_DEGREE = 111.32;
const pairsByCase = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], null, [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], null, [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], [],
];
const majorIsobar = (level) => level % 200 === 0;

function gaussianWeights(sigma) {
  return Float64Array.from({ length: Math.ceil(sigma * 3) + 1 },
    (_, distance) => Math.exp(-.5 * (distance / sigma) ** 2));
}

function smoothAxis(source, width, height, horizontal, rowWeights) {
  const output = new Float64Array(source.length);
  const stride = horizontal ? 1 : width;
  const length = horizontal ? width : height;
  for (let row = 0; row < height; row += 1) {
    const weights = rowWeights(row);
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      const center = source[i];
      if (!Number.isFinite(center)) {
        output[i] = NaN;
        continue;
      }
      let difference = 0;
      let total = 1;
      const position = horizontal ? col : row;
      for (let direction = -1; direction <= 1; direction += 2) {
        const available = direction < 0 ? position : length - position - 1;
        const limit = Math.min(available, weights.length - 1);
        for (let distance = 1; distance <= limit; distance += 1) {
          const value = source[i + direction * distance * stride];
          if (!Number.isFinite(value)) break;
          difference += (value - center) * weights[distance];
          total += weights[distance];
        }
      }
      output[i] = center + difference / total;
    }
  }
  return output;
}

function smoothGrid(grid, values, smoothingKm, scale = 1) {
  const [, south, dx, dy, width, height] = grid;
  const native = Float64Array.from(values, (value) => value === MISSING ? NaN : value / scale);
  const zonal = smoothAxis(native, width, height, true, (row) => {
    const latitude = (south + row * dy) * Math.PI / 180;
    return gaussianWeights(smoothingKm / (dx * KM_PER_DEGREE * Math.cos(latitude)));
  });
  const meridionalWeights = gaussianWeights(smoothingKm / (dy * KM_PER_DEGREE));
  return smoothAxis(zonal, width, height, false, () => meridionalWeights);
}

function smoothPressure(grid, values) {
  const smoothed = smoothGrid(grid, values, PRESSURE_SMOOTHING_KM);
  for (let i = 0; i < smoothed.length; i += 1) {
    const level = Math.round(smoothed[i] / PRESSURE_STEP) * PRESSURE_STEP;
    // Treat machine rounding at a contour level the same on both sides of an edge.
    if (Math.abs(smoothed[i] - level) < 1e-7) smoothed[i] = level;
  }
  return smoothed;
}

function traceContours(nodes) {
  const visited = new Set();
  const paths = [];
  function follow(start) {
    if (visited.has(start)) return;
    const points = [];
    let previous;
    let node = start;
    while (node && !visited.has(node)) {
      visited.add(node);
      points.push(node.point);
      const next = node.neighbors.find((neighbor) => neighbor !== previous);
      previous = node;
      node = next;
    }
    if (points.length > 1) paths.push({ points, closed: node === start });
  }
  for (const node of nodes.values()) {
    if (node.neighbors.length === 1) follow(node);
  }
  for (const node of nodes.values()) follow(node);
  return paths;
}

export function pressureFeatures(grid, values, interval = ISOBAR_INTERVAL) {
  const smoothed = smoothPressure(grid, values);
  const bands = gridContours(grid, smoothed, interval * 10);
  const centers = pressureCenters(grid, smoothed);
  return { bands, centers, labels: contourLabels(bands, centers, majorIsobar, 10) };
}

export function heightFeatures(grid, values, level, interval = heightContourInterval(level)) {
  // Filter height quantization steps in the contour overlay at the model grid scale.
  const heights = smoothGrid(grid, values, HEIGHT_SMOOTHING_KM);
  const bands = gridContours(grid, heights, interval);
  const is500hPa = level === 500;
  const isMajor = (value) => is500hPa && (value === 5400 || value === 5700);
  const style = is500hPa ? {
    outline: 2.5, width: 1.2, majorOutline: 3.7, majorWidth: 2.1,
    outlineColor: '#241d16', lineColor: '#ffe096', majorColor: '#ffd05a', labelColor: '#fff1c5',
    majorLabelFont: '750 13px system-ui',
  } : undefined;
  return upperContourFeatures(bands, isMajor, interval === heightContourInterval(level) ? 60 : interval * 2, style);
}

export function smoothThermalGrid(grid, values, scale) {
  return smoothGrid(grid, values, THERMAL_SMOOTHING_KM, scale);
}

const fieldContourStyles = {
  theta_e: {
    interval: THETA_E_INTERVAL, unit: 'K',
    style: { opacityBoost: .65, outline: 2.15, width: 1.05, majorOutline: 2.9, majorWidth: 1.55,
      outlineColor: '#142832', lineColor: '#b4f5f3', majorColor: '#d8ffff', labelColor: '#e0ffff' },
  },
  upper_temperature: {
    interval: TEMPERATURE_INTERVAL, unit: '℃',
    style: { opacityBoost: .65, outline: 2.15, width: 1.05, majorOutline: 2.9, majorWidth: 1.55,
      outlineColor: '#30251d', lineColor: '#ffdeb2', majorColor: '#fff2cc', labelColor: '#fff0d7' },
  },
  surface_dewpoint: {
    interval: .5, unit: '℃',
    style: { opacityBoost: .65, outline: 2.2, width: 1.05, majorOutline: 3, majorWidth: 1.55, linearly: true,
      outlineColor: '#173029', lineColor: '#acf5b8', majorColor: '#e0ffdf', labelColor: '#eeffed' },
  },
  surface_wet_bulb: {
    interval: .5, unit: '℃',
    style: { opacityBoost: .65, outline: 2.2, width: 1.05, majorOutline: 3, majorWidth: 1.55, linearly: true,
      outlineColor: '#142c3a', lineColor: '#a9e6ff', majorColor: '#ddf6ff', labelColor: '#ecfaff' },
  },
  upper_humidity: {
    interval: HUMIDITY_INTERVAL, unit: '%', minimum: 10, maximum: 90,
    style: { outline: 2.2, width: 1, majorOutline: 2.8, majorWidth: 1.4,
      outlineColor: '#e7f5f0', lineColor: '#25495a', majorColor: '#142f45', labelColor: '#e9fffb' },
  },
  wind: {
    interval: WIND_SPEED_INTERVAL, unit: 'm/s',
    style: { outline: 2.3, width: 1.05, majorOutline: 2.95, majorWidth: 1.5,
      outlineColor: '#172234', lineColor: '#e3eafa', majorColor: '#ffffff', labelColor: '#eef3ff' },
  },
};
fieldContourStyles.upper_dewpoint = fieldContourStyles.surface_dewpoint;
fieldContourStyles.upper_wet_bulb = fieldContourStyles.surface_wet_bulb;

export function fieldContourFeatures(grid, values, element, interval = fieldContourStyles[element].interval) {
  const { minimum, maximum, style } = fieldContourStyles[element];
  const bands = gridContours(grid, values, interval, element === 'wind' ? interval : minimum, maximum);
  return upperContourFeatures(bands, (value) => value % (4 * interval) === 0, 2 * interval, style);
}

export function windSpeedContourFeatures(grid, u, v, interval) {
  const speed = Float64Array.from(u, (_, i) => Math.hypot(fieldAt(u, i), fieldAt(v, i)));
  return fieldContourFeatures(grid, smoothThermalGrid(grid, speed, 1), 'wind', interval);
}

export function highlightedContourFeatures(grid, values, kind, pressure, interval = highlightedContours[kind].interval) {
  const { colors: colorsByPressure, interval: defaultInterval, unit } = highlightedContours[kind];
  const colors = colorsByPressure[pressure];
  const thresholds = Object.keys(colors).map(Number);
  const minimum = Math.min(...thresholds);
  const origin = interval === defaultInterval ? 0 : minimum;
  const bands = gridContours(grid, values, interval, minimum, Math.max(...thresholds), origin);
  const style = {
    levelColor: (value) => colors[value] ?? colors[minimum + Math.round((value - minimum) / defaultInterval) * defaultInterval],
    outline: 4.5, width: 2.5, dash: [5, 5],
    labelPressure: unit === '℃' ? String(pressure) : '',
  };
  return upperContourFeatures(bands, () => false, interval, style, origin);
}

export function isotachFeatures(grid, u, v, interval = ISOTACH_INTERVAL) {
  // Smooth at the same physical scale on both grids, then use one speed field for fill, lines and axes.
  const east = smoothGrid(grid, u, 26);
  const north = smoothGrid(grid, v, 26);
  const speed = Float64Array.from(east, (value, i) => Math.hypot(value, north[i]) * KNOTS_PER_MPS / 10);
  const bands = gridContours(grid, speed, interval, interval);
  const style = {
    outline: 2.35, outlineColor: '#e7f9ebd0', width: 1.05, lineColor: '#182d27',
    labelColor: '#f1fff1', dash: [4, 3], linearly: true, labelOverLand: true,
  };
  return { ...upperContourFeatures(bands, () => false, interval, style),
    speed, direction: windSampler(grid, east, north) };
}

export function isotachSpeedAt([, , , , width, height], speed, x, y) {
  if (x < 0 || x > width - 1 || y < 0 || y > height - 1) return NaN;
  const col = Math.min(width - 2, Math.floor(x));
  const row = Math.min(height - 2, Math.floor(y));
  const i = row * width + col;
  const east = x - col;
  const north = y - row;
  return (speed[i] * (1 - east) + speed[i + 1] * east) * (1 - north) +
    (speed[i + width] * (1 - east) + speed[i + width + 1] * east) * north;
}

function upperContourFeatures(bands, isMajor, labelInterval, style = {}, origin = 0) {
  // Label a subset so the closely spaced contours stay readable.
  const labelledBands = [...bands].filter(([value]) => (value - origin) % labelInterval === 0)
    .sort((a, b) => Number(isMajor(b[0])) - Number(isMajor(a[0])));
  return { bands, isMajor, labelledBands, style };
}

export function gridContours(grid, values, step, minimum = -Infinity, maximum = Infinity, origin = 0) {
  const [west, south, dx, dy, width, height] = grid;
  const bands = new Map();
  for (let row = 0; row < height - 1; row += 1) {
    for (let col = 0; col < width - 1; col += 1) {
      const i = row * width + col;
      const a = values[i];
      const b = values[i + 1];
      const c = values[i + width + 1];
      const d = values[i + width];
      const low = Math.max(minimum, Math.min(a, b, c, d));
      const high = Math.max(a, b, c, d);
      // Cells around missing data are left open at the last valid edge.
      if (!Number.isFinite(low) || low >= high || low > maximum) continue;
      const first = origin + Math.ceil((low - origin) / step) * step;
      const x = west + col * dx;
      const y = south + row * dy;
      const edges = [i * 2, (i + 1) * 2 + 1, (i + width) * 2, i * 2 + 1];
      for (let level = first; level < high && level <= maximum; level += step) {
        const code = (a > level ? 1 : 0) | (b > level ? 2 : 0) | (c > level ? 4 : 0) | (d > level ? 8 : 0);
        let pairs = pairsByCase[code];
        if (pairs === null) {
          const saddle = (a - level) * (c - level) - (b - level) * (d - level);
          pairs = saddle >= 0 ? [[0, 1], [2, 3]] : [[3, 0], [1, 2]];
        }
        if (!pairs.length) continue;
        const intersections = [
          () => [x + dx * (level - a) / (b - a), y],
          () => [x + dx, y + dy * (level - b) / (c - b)],
          () => [x + dx * (level - d) / (c - d), y + dy],
          () => [x, y + dy * (level - a) / (d - a)],
        ];
        if (!bands.has(level)) bands.set(level, new Map());
        const nodes = bands.get(level);
        const endpoint = (edge) => {
          const id = edges[edge];
          if (!nodes.has(id)) nodes.set(id, { point: intersections[edge](), neighbors: [] });
          return nodes.get(id);
        };
        for (const [firstEdge, secondEdge] of pairs) {
          const start = endpoint(firstEdge);
          const end = endpoint(secondEdge);
          start.neighbors.push(end);
          end.neighbors.push(start);
        }
      }
    }
  }
  return new Map([...bands].map(([level, nodes]) => [level, traceContours(nodes)]));
}

function pressureCenters(grid, values) {
  const [west, south, dx, dy, width, height] = grid;
  const offsets = [-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1];
  const visited = new Int32Array(values.length);
  const basin = new Int32Array(values.length);
  let visit = 0;
  const centers = [];
  for (const [type, sign] of [['H', 1], ['L', -1]]) {
    const candidates = [];
    for (let row = 1; row < height - 1; row += 1) {
      for (let col = 1; col < width - 1; col += 1) {
        const i = row * width + col;
        const value = values[i] * sign;
        if (!Number.isFinite(value)) continue;
        let peak = false;
        for (const offset of offsets) {
          const other = values[i + offset] * sign;
          if (!Number.isFinite(other) || other > value + 1e-7) {
            peak = false;
            break;
          }
          if (other < value - 1e-7) peak = true;
        }
        if (peak) candidates.push(i);
      }
    }
    candidates.sort((a, b) => sign * (values[b] - values[a]));
    const represented = new Uint8Array(values.length);
    for (const candidate of candidates) {
      if (represented[candidate]) continue;
      const extreme = values[candidate] * sign;
      const floor = extreme - CENTER_CONTRAST;
      let size = 1;
      let boxed = true;
      visit += 1;
      basin[0] = candidate;
      visited[candidate] = visit;
      for (let cursor = 0; cursor < size && boxed; cursor += 1) {
        const i = basin[cursor];
        const col = i % width;
        if (col === 0 || col === width - 1 || i < width || i >= values.length - width) {
          boxed = false;
          break;
        }
        for (const offset of offsets) {
          const neighbor = i + offset;
          if (visited[neighbor] === visit) continue;
          const other = values[neighbor] * sign;
          if (!Number.isFinite(other) || other > extreme + 1e-7) {
            boxed = false;
            break;
          }
          visited[neighbor] = visit;
          if (other >= floor) basin[size++] = neighbor;
        }
      }
      if (!boxed) continue;
      let x = 0;
      let y = 0;
      let equal = 0;
      for (let k = 0; k < size; k += 1) {
        const i = basin[k];
        represented[i] = 1;
        if (Math.abs(values[i] * sign - extreme) <= 1e-7) {
          x += i % width;
          y += Math.floor(i / width);
          equal += 1;
        }
      }
      x /= equal;
      y /= equal;
      let nearest = candidate;
      let distance = Infinity;
      for (let k = 0; equal > 1 && k < size; k += 1) {
        const i = basin[k];
        if (Math.abs(values[i] * sign - extreme) > 1e-7) continue;
        const separation = (i % width - x) ** 2 + (Math.floor(i / width) - y) ** 2;
        if (separation < distance) {
          nearest = i;
          distance = separation;
        }
      }
      centers.push({
        type, pressure: Math.round(values[nearest] / 10),
        point: [west + (nearest % width) * dx, south + Math.floor(nearest / width) * dy],
      });
    }
  }
  return centers;
}

function midpoint(a, b) {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

export function drawContour(context, pixels, closed) {
  const last = pixels.length - 1;
  if (closed && last > 1) {
    context.moveTo(...midpoint(pixels[last], pixels[0]));
    for (let i = 0; i <= last; i += 1) {
      const next = pixels[(i + 1) % pixels.length];
      context.quadraticCurveTo(...pixels[i], ...midpoint(pixels[i], next));
    }
    context.closePath();
    return;
  }
  context.moveTo(...pixels[0]);
  for (let i = 1; i < last; i += 1) {
    context.quadraticCurveTo(...pixels[i], ...midpoint(pixels[i], pixels[i + 1]));
  }
  context.lineTo(...pixels[last]);
}

function contourLabels(bands, centers, isMajor, scale) {
  const labels = [];
  const ordered = [...bands].sort((a, b) => Number(isMajor(b[0])) - Number(isMajor(a[0])));
  function crowded([lon, lat]) {
    const near = ({ point: [x, y] }) => Math.abs(x - lon) < 0.65 && Math.abs(y - lat) < 0.40;
    return centers.some(near) || labels.some(near);
  }
  for (const [level, contours] of ordered) {
    for (const { points, closed } of contours) {
      const length = closed ? points.length : points.length - 1;
      const distances = [];
      let total = 0;
      for (let i = 0; i < length; i += 1) {
        const [x, y] = points[i];
        const [nextX, nextY] = points[(i + 1) % points.length];
        const distance = Math.hypot((nextX - x) * .81, nextY - y);
        distances.push({ i, at: total + distance / 2 });
        total += distance;
      }
      if (total < 0.35) continue;
      // Use one map-coordinate anchor per connected contour, favoring its middle.
      let best;
      let bestDistance = Infinity;
      for (const { i, at } of distances) {
        const offset = Math.abs(at - total / 2);
        if (offset > total * .30 || offset >= bestDistance) continue;
        const point = midpoint(points[i], points[(i + 1) % points.length]);
        if (crowded(point)) continue;
        best = point;
        bestDistance = offset;
      }
      if (best) labels.push({ point: best, level: level / scale });
    }
  }
  return labels;
}

export function nearPressureCenter(marker, x, y) {
  return Math.abs(marker.x - x) < 37 && Math.abs(marker.y - y) < 32;
}

export function visiblePressureCenters(centers, map) {
  const markers = [];
  for (const center of centers) {
    const [x, y] = map.pixel(center.point);
    if (x < 26 || x > map.width - 27 || y < 27 || y > map.height - 30) continue;
    if (markers.some((marker) => nearPressureCenter(marker, x, y))) continue;
    markers.push({ x, y, ...center });
  }
  return markers;
}

export function paintPressureStamps(context, markers, showPressure) {
  context.save();
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (const { x, y, type, pressure } of markers) {
    context.strokeStyle = '#141b25';
    context.fillStyle = CENTER_COLORS[type];
    context.lineWidth = 4;
    context.font = '750 22px system-ui';
    context.strokeText(type, x, y);
    context.fillText(type, x, y);
    if (showPressure) {
      context.font = '670 12px system-ui';
      context.strokeText(pressure, x, y + 19);
      context.fillText(pressure, x, y + 19);
    }
  }
  context.restore();
}

function paintContourLines(context, bands, map, isMajor, {
  outline, width, majorOutline = 2.5, majorWidth = 1.25, outlineColor = '#111922ce', linearly = false,
  majorColor = '#fff2c7', lineColor = EDITABLE_LAYER_COLORS.pressure, levelColor, dash = [],
}) {
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.setLineDash(dash);
  const ordered = [...bands].sort((a, b) => Number(isMajor(a[0])) - Number(isMajor(b[0])));
  for (const [level, contours] of ordered) {
    const major = isMajor(level);
    context.beginPath();
    for (const { points, closed } of contours) {
      const pixels = points.map((point) => map.pixel(point));
      if (linearly) {
        context.moveTo(...pixels[0]);
        for (const point of pixels.slice(1)) context.lineTo(...point);
        if (closed) context.closePath();
      } else drawContour(context, pixels, closed);
    }
    context.lineWidth = major ? majorOutline : outline;
    context.strokeStyle = outlineColor;
    context.stroke();
    context.lineWidth = major ? majorWidth : width;
    context.strokeStyle = levelColor?.(level) ?? (major ? majorColor : lineColor);
    context.stroke();
  }
}

function prepareContourLabels(context) {
  context.font = '600 11px system-ui';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineWidth = 4;
  context.strokeStyle = '#141b25';
  context.fillStyle = '#fff1d1';
}

export function paintIsobars(context, { bands, labels }, map, placed, markers, color) {
  context.save();
  paintContourLines(context, bands, map, majorIsobar, { outline: 2, width: .85, lineColor: color, majorColor: color });
  prepareContourLabels(context);
  if (color) context.fillStyle = color;
  for (const { point, level } of labels) {
    const [x, y] = map.pixel(point);
    if (x < 20 || x > map.width - 20 || y < 11 || y > map.height - 10) continue;
    if (markers.some((marker) => nearPressureCenter(marker, x, y))) continue;
    context.strokeText(level, x, y);
    context.fillText(level, x, y);
    placed.push([x, y]);
  }
  context.restore();
}

function visibleContourAnchors({ points, closed }, map, halfWidth, halfHeight, targetX = map.width / 2) {
  const pixels = points.map((point) => map.pixel(point));
  const last = pixels.length - 1;
  const loop = closed && last > 1;
  const right = map.width - halfWidth;
  const bottom = map.height - halfHeight;
  const candidates = [];
  let length = 0;

  function sample([x0, y0], [x1, y1], [x2, y2]) {
    const span = Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1);
    length += span;
    if (Math.max(x0, x1, x2) < halfWidth || Math.min(x0, x1, x2) > right ||
        Math.max(y0, y1, y2) < halfHeight || Math.min(y0, y1, y2) > bottom) return;
    const steps = Math.max(1, Math.ceil(span / 10));
    for (let i = 0; i < steps; i += 1) {
      const t = (i + .5) / steps;
      const u = 1 - t;
      const x = u * u * x0 + 2 * u * t * x1 + t * t * x2;
      const y = u * u * y0 + 2 * u * t * y1 + t * t * y2;
      if (x < halfWidth || x > right || y < halfHeight || y > bottom) continue;
      const distance = (x - targetX) ** 2 + (y - map.height / 2) ** 2;
      candidates.push({ x, y, distance });
    }
  }

  // Follow the same quadratic segments used to draw the contour.
  let start = loop ? midpoint(pixels[last], pixels[0]) : pixels[0];
  for (let i = loop ? 0 : 1; i < (loop ? pixels.length : last); i += 1) {
    const end = midpoint(pixels[i], pixels[(i + 1) % pixels.length]);
    sample(start, pixels[i], end);
    start = end;
  }
  if (!loop) sample(start, midpoint(start, pixels[last]), pixels[last]);
  return length >= halfWidth * 2 ? candidates.sort((a, b) => a.distance - b.distance) : [];
}

function clearOfLand(mask, width, x, y, halfWidth, halfHeight) {
  const left = Math.floor(x - halfWidth);
  const right = Math.ceil(x + halfWidth);
  const bottom = Math.ceil(y + halfHeight);
  for (let row = Math.floor(y - halfHeight); row < bottom; row += 1) {
    for (let offset = 4 * (row * width + left), end = 4 * (row * width + right); offset < end; offset += 4) {
      if (mask[offset]) return false;
    }
  }
  return true;
}

export function paintUpperContours(context, { bands, isMajor, labelledBands, style }, map, landMask, placed) {
  context.save();
  if (!style.labelsOnly) paintContourLines(context, bands, map, isMajor, { outline: 1.35, width: .65, ...style });
  if (landMask || style.labelOverLand) {
    prepareContourLabels(context);
    const labelFont = context.font;
    const labelColor = style.labelColor ?? context.fillStyle;
    const halfHeight = 19;
    for (const [level, contours] of labelledBands) {
      const emphasize = style.majorLabelFont && isMajor(level);
      context.font = emphasize ? style.majorLabelFont : labelFont;
      context.fillStyle = emphasize ? style.majorColor : labelColor;
      const halfWidth = Math.ceil(context.measureText(level).width / 2) + 12;
      for (const contour of contours) {
        const candidates = visibleContourAnchors(contour, map, halfWidth, halfHeight, style.labelTarget?.(level, map.width));
        const anchor = candidates.find(({ x, y }) =>
          !placed.some(([px, py]) => Math.abs(px - x) < 43 && Math.abs(py - y) < 17) &&
          (!style.allowLabel || style.allowLabel(x, y)) &&
          (style.labelOverLand || clearOfLand(landMask, map.width, x, y, halfWidth, halfHeight)));
        if (!anchor) continue;
        const { x, y } = anchor;
        context.strokeText(level, x, y);
        context.fillText(level, x, y);
        placed.push([x, y]);
      }
    }
  }
  context.restore();
}

export function paintHighlightedContourLabels(context, features, map, landMask, placed, centers, blocked, opacity, reserved = []) {
  if (!landMask) return;
  context.save();
  context.globalAlpha = opacity;
  prepareContourLabels(context);
  context.setLineDash([]);
  context.lineWidth = 1.25;
  const labelFont = '700 12px system-ui';
  const pressureFont = '650 7px system-ui';
  const pressure = features.style.labelPressure;
  const pressureGap = 2;
  const labelTop = pressure ? 12 : 10;
  context.font = pressureFont;
  const suffixWidth = pressure ? Math.ceil(context.measureText(pressure).width) + pressureGap + 1 : 0;
  for (const [level, contours] of features.labelledBands) {
    const label = String(level).replace('-', '−');
    context.font = labelFont;
    const labelWidth = context.measureText(label).width;
    const radiusX = Math.max(12, Math.ceil(labelWidth / 2) + 6);
    const labelRight = radiusX + suffixWidth;
    const candidates = contours.flatMap((contour) => visibleContourAnchors(contour, map, radiusX + 15, 19))
      .sort((a, b) => a.distance - b.distance);
    const occupied = [...placed, ...reserved];
    const allows = ({ x, y }) => !occupied.some(([px, py]) => px > x - radiusX - 27 && px < x + labelRight + 27 && Math.abs(py - y) < 20) &&
      !centers.some((marker) => nearPressureCenter(marker, x, y)) &&
      !blocked.some(([left, top, right, bottom]) => x + labelRight > left && x - radiusX < right && y + 10 > top && y - labelTop < bottom);
    const offshore = (gap) => candidates.find((point) => {
      const { x, y } = point;
      const marginX = radiusX + gap;
      const marginY = 10 + gap;
      return x >= marginX && x < map.width - labelRight - gap && y >= marginY && y < map.height - marginY &&
        allows(point) && clearOfLand(landMask, map.width, x, y, marginX, marginY);
    });
    const anchor = offshore(24) ?? offshore(10);
    if (!anchor) continue;
    const { x, y } = anchor;
    const color = features.style.levelColor(level);
    context.beginPath();
    context.ellipse(x, y, radiusX, 9, 0, 0, 2 * Math.PI);
    context.fillStyle = '#17202b';
    context.fill();
    context.strokeStyle = color;
    context.stroke();
    context.fillStyle = '#fff0f3';
    context.fillText(label, x, y);
    if (pressure) {
      context.save();
      context.font = pressureFont;
      context.textAlign = 'left';
      context.lineWidth = 1.4;
      context.lineJoin = 'round';
      context.strokeStyle = '#111922';
      context.fillStyle = '#c8d7e0';
      context.strokeText(pressure, x + radiusX + pressureGap, y - 7);
      context.fillText(pressure, x + radiusX + pressureGap, y - 7);
      context.restore();
    }
    placed.push([x, y]);
  }
  context.restore();
}

export function addWindBarb(stems, flags, x, y, east, north, unitsPerMps = KNOTS_PER_MPS, size = 1) {
  const speed = Math.hypot(east, north);
  const barbUnits = Math.round(speed * unitsPerMps / 5) * 5;
  if (barbUnits === 0) {
    const radius = 2.4 * size;
    stems.moveTo(x + radius, y);
    stems.arc(x, y, radius, 0, 2 * Math.PI);
    return;
  }

  // The shaft points into the wind. North is up on the map.
  const dx = -east / speed * size;
  const dy = north / speed * size;
  const point = (along, right = 0) => [x + along * dx - right * dy, y + along * dy + right * dx];
  const pennants = Math.floor(barbUnits / 50);
  const longFeathers = Math.floor((barbUnits % 50) / 10);
  const shortFeather = barbUnits % 10 !== 0;
  let distance = Math.max(22, 7 * pennants + 3.5 * longFeathers + (shortFeather ? 4 : 0) + 7);
  stems.moveTo(x, y);
  stems.lineTo(...point(distance));
  for (let i = 0; i < pennants; i += 1) {
    flags.moveTo(...point(distance));
    flags.lineTo(...point(distance + 2, 9));
    flags.lineTo(...point(distance - 5));
    flags.closePath();
    distance -= 7;
  }
  for (let i = 0; i < longFeathers; i += 1) {
    stems.moveTo(...point(distance));
    stems.lineTo(...point(distance + 4, 9));
    distance -= 3.5;
  }
  if (shortFeather) {
    if (barbUnits === 5) distance -= 3.5;
    stems.moveTo(...point(distance));
    stems.lineTo(...point(distance + 2, 4.5));
  }
}

// Lower density selects an evenly spaced subset of the same grid points.
const BARB_TILE_SIZE = 32;
const BARB_RANK = new Uint16Array(BARB_TILE_SIZE ** 2);
for (let row = 0; row < BARB_TILE_SIZE; row += 1) {
  for (let col = 0; col < BARB_TILE_SIZE; col += 1) {
    let rank = 0;
    for (let bit = 1; bit < BARB_TILE_SIZE; bit <<= 1) {
      const y = Number(Boolean(row & bit));
      const x = Number(Boolean(col & bit));
      rank = 4 * rank + 2 * (x ^ y) + y;
    }
    BARB_RANK[row * BARB_TILE_SIZE + col] = rank;
  }
}

const BARB_ZOOM_SETTLE_MS = 150;
const BARB_TILE_BUILD_BUDGET_MS = 5;

function maxBarbReach({ u, v }) {
  let maxSquared = 0;
  for (let index = 0; index < u.length; index += 1) {
    const east = fieldAt(u, index);
    const north = fieldAt(v, index);
    const squared = east * east + north * north;
    if (squared > maxSquared && Number.isFinite(squared)) maxSquared = squared;
  }
  const maxUnits = Math.round(Math.sqrt(maxSquared) * KNOTS_PER_MPS / 5) * 5;
  // Bound the shaft, feather tips and flags, including winds with several 50 kt pennants.
  return Math.hypot(29 + 7 * Math.floor(maxUnits / 50), 9);
}

function barbTileSet(map, layer, reach) {
  const [west, south, dx, dy, width, height] = layer.grid;
  const north = south + dy * (height - 1);
  const [originX, originY] = map.pixel([west, north]);
  const [nextX, nextY] = map.pixel([west + dx, north - dy]);
  const stepX = nextX - originX;
  const stepY = nextY - originY;
  const { ratio, view: { scale } } = map;
  const density = layer.barbDensity ?? 100;
  const population = Math.max(1, Math.min(BARB_RANK.length, Math.round(density * BARB_RANK.length / 100)));
  const fraction = Math.sqrt(population / BARB_RANK.length);
  const size = Math.min(1, Math.min(stepX, stepY) / (26 * fraction));
  const cellsPerTile = 20 / fraction;
  return {
    west, north, width, height, stepX, stepY, ratio, scale, size, population, margin: reach * size + 2,
    tileWidth: Math.min(256, Math.ceil(stepX * ratio * cellsPerTile)),
    tileHeight: Math.min(256, Math.ceil(stepY * ratio * cellsPerTile)),
    tiles: new Map(),
  };
}

function drawBarbTile(set, tile, layer) {
  const { width, height, stepX, stepY, ratio, size, population, margin, tileWidth, tileHeight } = set;
  const { fields: { u, v }, color = EDITABLE_LAYER_COLORS.barbs } = layer;
  const left = tile.col * tileWidth / ratio;
  const top = tile.row * tileHeight / ratio;
  // Include nearby anchors so a shaft or feather crossing an edge continues in the next tile.
  const firstX = Math.max(0, Math.ceil((left - margin) / stepX));
  const lastX = Math.min(width - 1, Math.floor((left + tileWidth / ratio + margin) / stepX));
  const firstY = Math.max(0, Math.ceil((top - margin) / stepY));
  const lastY = Math.min(height - 1, Math.floor((top + tileHeight / ratio + margin) / stepY));
  const canvas = document.createElement('canvas');
  canvas.width = tileWidth;
  canvas.height = tileHeight;
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, -tile.col * tileWidth, -tile.row * tileHeight);
  const stems = new Path2D();
  const flags = new Path2D();
  for (let y = firstY; y <= lastY; y += 1) {
    const row = height - 1 - y;
    const rankRow = (row % BARB_TILE_SIZE) * BARB_TILE_SIZE;
    for (let col = firstX; col <= lastX; col += 1) {
      if (BARB_RANK[rankRow + col % BARB_TILE_SIZE] >= population) continue;
      const index = row * width + col;
      const east = fieldAt(u, index);
      const north = fieldAt(v, index);
      if (!Number.isFinite(east) || !Number.isFinite(north)) continue;
      addWindBarb(stems, flags, col * stepX, y * stepY, east, north, KNOTS_PER_MPS, size);
    }
  }
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.lineWidth = Math.max(.55, 3.2 * size);
  context.strokeStyle = '#f0f4f8';
  context.stroke(stems);
  context.stroke(flags);
  context.lineWidth = Math.max(.2, 1.4 * size);
  context.strokeStyle = context.fillStyle = color;
  context.stroke(stems);
  context.fill(flags);
  tile.canvas = canvas;
}

export class WindBarbTiles {
  constructor(map) {
    this.map = map;
    this.layers = new Map();
  }

  beginFrame() {
    this.visibleLayers = new Set();
    this.jobs = [];
    this.resumeAt = Infinity;
  }

  visibleTiles(set, layer) {
    const map = this.map;
    const [x, y] = map.pixel([set.west, set.north]);
    const factor = map.view.scale / set.scale / set.ratio;
    const width = set.tileWidth * factor;
    const height = set.tileHeight * factor;
    const minCol = Math.max(Math.floor(-set.margin * set.ratio / set.tileWidth), Math.floor(-x / width));
    const minRow = Math.max(Math.floor(-set.margin * set.ratio / set.tileHeight), Math.floor(-y / height));
    const maxCol = Math.min(Math.floor(((set.width - 1) * set.stepX + set.margin) * set.ratio / set.tileWidth), Math.ceil((map.width - x) / width) - 1);
    const maxRow = Math.min(Math.floor(((set.height - 1) * set.stepY + set.margin) * set.ratio / set.tileHeight), Math.ceil((map.height - y) / height) - 1);
    const tiles = [];
    const missing = [];
    for (let row = minRow; row <= maxRow; row += 1) {
      for (let col = minCol; col <= maxCol; col += 1) {
        const key = `${col}/${row}`;
        let tile = set.tiles.get(key);
        if (!tile) {
          tile = { col, row };
          set.tiles.set(key, tile);
        }
        tiles.push(tile);
        if (!tile.canvas) missing.push(tile);
      }
    }
    // Retain the immediate surroundings for panning back, without keeping tiles for the entire map.
    for (const [key, { col, row }] of set.tiles) {
      if (col < minCol - 1 || col > maxCol + 1 || row < minRow - 1 || row > maxRow + 1) set.tiles.delete(key);
    }
    const centerCol = (minCol + maxCol) / 2;
    const centerRow = (minRow + maxRow) / 2;
    const distance = ({ col, row }) => Math.abs(col - centerCol) + Math.abs(row - centerRow);
    missing.sort((a, b) => distance(a) - distance(b));
    for (const tile of missing) this.jobs.push(() => drawBarbTile(set, tile, layer));
    return { x, y, width, height, tiles, ready: !missing.length };
  }

  paint(context, layer) {
    const map = this.map;
    const { id, frame, grid, barbDensity, color } = layer;
    const { scale } = map.view;
    const key = [frame, ...grid, barbDensity, color, map.ratio].join('/');
    this.visibleLayers.add(id);
    let state = this.layers.get(id);
    if (!state || state.key !== key || scale < state.current.scale / 2 || scale > state.current.scale * 2) {
      const reach = state && state.frame === frame ? state.reach : maxBarbReach(layer.fields);
      state = { key, frame, reach, scale, current: barbTileSet(map, layer, reach), next: null, settleAt: 0 };
      this.layers.set(id, state);
    }
    if (state.scale !== scale) {
      state.scale = scale;
      state.settleAt = performance.now() + BARB_ZOOM_SETTLE_MS;
      state.next = null;
    }
    let visible = this.visibleTiles(state.current, layer);
    if (scale !== state.current.scale) {
      if (performance.now() >= state.settleAt) {
        state.next ??= barbTileSet(map, layer, state.reach);
        const next = this.visibleTiles(state.next, layer);
        if (next.ready) {
          state.current = state.next;
          state.next = null;
          visible = next;
        }
      } else {
        this.resumeAt = Math.min(this.resumeAt, state.settleAt);
      }
    }
    const { x, y, width, height, tiles } = visible;
    // Use the same device-pixel boundary on both sides of each tile, even at fractional zooms.
    const snap = value => Math.round(value * map.ratio) / map.ratio;
    for (const { col, row, canvas } of tiles) {
      if (!canvas) continue;
      const left = snap(x + col * width);
      const top = snap(y + row * height);
      context.drawImage(canvas, left, top, snap(x + (col + 1) * width) - left, snap(y + (row + 1) * height) - top);
    }
  }

  endFrame() {
    for (const id of this.layers.keys()) {
      if (!this.visibleLayers.has(id)) this.layers.delete(id);
    }
    clearTimeout(this.redrawTimer);
    if (this.jobs.length) {
      const deadline = performance.now() + BARB_TILE_BUILD_BUDGET_MS;
      for (const draw of this.jobs) {
        draw();
        if (performance.now() >= deadline) break;
      }
      this.map.draw();
    } else if (Number.isFinite(this.resumeAt)) {
      this.redrawTimer = setTimeout(() => this.map.draw(), Math.max(0, this.resumeAt - performance.now()));
    }
  }
}

export function windSampler(grid, u, v) {
  const [west, south, dx, dy, width, height] = grid;
  return ([lon, lat]) => {
    const x = (lon - west) / dx;
    const y = (lat - south) / dy;
    const col = Math.floor(x);
    const row = Math.floor(y);
    if (col < 0 || col >= width - 1 || row < 0 || row >= height - 1) return null;
    const a = row * width + col;
    const weightX = x - col;
    const weightY = y - row;
    const blend = (field) => {
      const low = fieldAt(field, a) * (1 - weightX) + fieldAt(field, a + 1) * weightX;
      const high = fieldAt(field, a + width) * (1 - weightX) + fieldAt(field, a + width + 1) * weightX;
      return low * (1 - weightY) + high * weightY;
    };
    const east = blend(u);
    const north = blend(v);
    return Number.isFinite(east) && Number.isFinite(north) ? [east, -north] : null;
  };
}

const JET_STEP_KM = 44;
const JET_MIN_LENGTH_KM = 145;
const JET_INSET_KT = .15;
const JET_DUPLICATE_KM = 110;
const JET_SADDLE_RISE_KT = 2.5;

function jetOffset([lon, lat], [east, north], km) {
  return [lon + km * east / (KM_PER_DEGREE * Math.cos(lat * Math.PI / 180)), lat + km * north / KM_PER_DEGREE];
}

function jetDistance(a, b) {
  const cosine = Math.cos((a[1] + b[1]) * Math.PI / 360);
  return KM_PER_DEGREE * Math.hypot((a[0] - b[0]) * cosine, a[1] - b[1]);
}

function jetPoint(a, b, fraction) {
  return [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction];
}

function insideJetContour(points, [x, y]) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[j];
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  }
  return inside;
}

function closedJetRegion(points, level, grid, sample) {
  const [west, south, dx, dy] = grid;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let area = 0;
  const edges = [];
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area += (a[0] - west) * (b[1] - south) - (b[0] - west) * (a[1] - south);
    const x = (b[0] - a[0]) / dx;
    const y = (b[1] - a[1]) / dy;
    const length = Math.hypot(x, y);
    if (length > .3) edges.push({ center: midpoint(a, b), x, y, length });
    box[0] = Math.min(box[0], a[0]);
    box[1] = Math.min(box[1], a[1]);
    box[2] = Math.max(box[2], a[0]);
    box[3] = Math.max(box[3], a[1]);
  }
  // A closed contour can also be the edge of a weak-wind hole.
  const interior = Math.sign(area);
  const probes = edges.sort((a, b) => b.length - a.length).slice(0, 9);
  const vote = probes.reduce((total, { center: [lon, lat], x, y, length }) => {
    const offset = .2 * interior / length;
    const inner = sample([lon - y * dx * offset, lat + x * dy * offset]);
    const outer = sample([lon + y * dx * offset, lat - x * dy * offset]);
    return total + (Number.isFinite(inner - outer) ? Math.sign(inner - outer) : 0);
  }, 0);
  if (vote <= 0) return null;
  return { level, points, contains: (point) => point[0] >= box[0] && point[0] <= box[2] &&
    point[1] >= box[1] && point[1] <= box[3] && insideJetContour(points, point) };
}

function jetCrest(sample, point, [east, north], interval, prominence, wide = false) {
  const across = [-north, east];
  const radius = wide ? Math.max(5, Math.ceil(190 / interval)) : 4;
  const speeds = Array.from({ length: 2 * radius + 1 },
    (_, i) => sample(jetOffset(point, across, (i - radius) * interval)));
  function shoulder(index, side) {
    if (!wide) return Math.min(speeds[index + side], speeds[index + 2 * side]);
    let weakest = speeds[index];
    for (let i = index + side; i >= 0 && i < speeds.length; i += side) {
      const speed = speeds[i];
      // A rise beyond the trough belongs to the next band.
      if (!Number.isFinite(speed) || speed > weakest + .65) break;
      weakest = Math.min(weakest, speed);
    }
    return weakest;
  }
  let best;
  for (let i = radius - 2; i <= radius + 2; i += 1) {
    const [left, center, right] = speeds.slice(i - 1, i + 2);
    if (center < JET_AXIS_MIN_KNOTS || !(center >= left && center >= right)) continue;
    const drop = center - Math.max(shoulder(i, -1), shoulder(i, 1));
    if (drop < prominence) continue;
    const delta = (left - right) / (2 * (left - 2 * center + right));
    const offset = (i - radius + (Number.isFinite(delta) ? delta : 0)) * interval;
    // Prefer continuation of the same crest within a short distance of the wind trajectory.
    if (best === undefined || Math.abs(offset) < Math.abs(best)) best = offset;
  }
  return best === undefined ? null : jetOffset(point, across, best);
}

function edgeJetSeeds(grid, bands, speed, candidates) {
  const [west, south, dx, dy, width, height] = grid;
  // Use the strongest connected regions that reach the grid edge. An edge-cut
  // isotach can enclose a broad jet even when its local crosswind slope is shallow.
  const offsets = [-width, width, -1, 1];
  const indexes = candidates.map(({ point: [lon, lat] }) =>
    Math.round((lat - south) / dy) * width + Math.round((lon - west) / dx));
  const chosen = [];
  const picked = new Set();
  const levels = [...bands].filter(([level, paths]) =>
    level >= JET_AXIS_MIN_KNOTS && paths.some(({ closed }) => !closed))
    .map(([level]) => level).sort((a, b) => b - a);
  const queue = new Int32Array(speed.length);
  for (const level of levels) {
    const visited = new Uint8Array(speed.length);
    for (let j = 0; j < candidates.length; j += 1) {
      const start = indexes[j];
      if (visited[start] || !(speed[start] >= level && candidates[j].value >= level)) continue;
      let touchesEdge = false;
      let hasStrongerSeed = false;
      let size = 1;
      visited[start] = 1;
      queue[0] = start;
      for (let i = 0; i < size; i += 1) {
        const index = queue[i];
        const col = index % width;
        const row = Math.floor(index / width);
        if (picked.has(index)) hasStrongerSeed = true;
        if (col === 0 || col === width - 1 || row === 0 || row === height - 1) touchesEdge = true;
        for (const offset of offsets) {
          if ((offset === -1 && col === 0) || (offset === 1 && col === width - 1)) continue;
          const next = index + offset;
          if (next < 0 || next >= speed.length || visited[next] || !(speed[next] >= level)) continue;
          visited[next] = 1;
          queue[size++] = next;
        }
      }
      // A stronger nested region already supplies a representative crest.
      if (touchesEdge && !hasStrongerSeed) {
        chosen.push({ ...candidates[j], wide: true });
        picked.add(start);
      }
    }
  }
  return chosen;
}

export function jetAxisFeatures(grid, { bands, speed, direction }) {
  const [west, south, dx, dy, width, height] = grid;
  const sample = ([lon, lat]) => isotachSpeedAt(grid, speed, (lon - west) / dx, (lat - south) / dy);
  const flow = (point) => {
    const vector = direction(point);
    if (!vector) return null;
    const length = Math.hypot(...vector);
    return length > 0 ? [vector[0] / length, -vector[1] / length] : null;
  };
  const peaks = [];
  const openSeeds = [];
  const edgeCandidates = [];
  const interval = Math.max(25, KM_PER_DEGREE * Math.max(dx * .8, dy) * .75);
  const rowStep = Math.max(1, Math.round(JET_STEP_KM / (KM_PER_DEGREE * dy)));
  const colStep = Math.max(1, Math.round(JET_STEP_KM / (KM_PER_DEGREE * dx * .8)));
  for (let row = 1; row < height - 1; row += 1) {
    for (let col = 1; col < width - 1; col += 1) {
      const i = row * width + col;
      const value = speed[i];
      if (!(value >= JET_AXIS_MIN_KNOTS)) continue;
      const point = [west + col * dx, south + row * dy];
      if ([-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1]
        .every((offset) => value >= speed[i + offset])) peaks.push({ point, value });
      if ((row - 1) % rowStep || (col - 1) % colStep) continue;
      const heading = flow(point);
      if (!heading) continue;
      const wideCrest = jetCrest(sample, point, heading, interval, 2.75, true);
      if (wideCrest) edgeCandidates.push({ point: wideCrest, value: sample(wideCrest) });
      const crest = jetCrest(sample, point, heading, interval, 2);
      if (!crest) continue;
      const valueAtCrest = sample(crest);
      const across = [-heading[1], heading[0]];
      const shoulders = [-1, 1].map((sign) => {
        const outer = sample(jetOffset(crest, across, sign * Math.max(125, 3 * interval)));
        const inner = sample(jetOffset(crest, across, sign * 2 * interval));
        return Number.isFinite(outer) ? outer : inner;
      });
      if (shoulders.every((shoulder) => valueAtCrest - shoulder >= 4)) openSeeds.push({ point: crest, value: valueAtCrest });
    }
  }
  peaks.sort((a, b) => b.value - a.value);
  edgeCandidates.sort((a, b) => b.value - a.value);
  const cores = [];
  // Read the nested contours from the strongest outwards. Separate inner islands
  // keep their own outline at a saddle instead of acquiring a common long axis.
  const levels = [...bands.keys()].filter((level) => level >= JET_AXIS_MIN_KNOTS).sort((a, b) => b - a);
  for (const level of levels) {
    for (const { points, closed } of bands.get(level)) {
      const region = closed && closedJetRegion(points, level, grid, sample);
      if (!region) continue;
      const nested = cores.filter(({ point }) => region.contains(point));
      if (nested.length > 1) {
        for (const core of nested) core.basin = region;
      } else if (nested.length === 1) {
        if (!nested[0].basin) nested[0].region = region;
      } else {
        const peak = peaks.find(({ point, value }) => value > level && region.contains(point));
        if (peak) cores.push({ ...peak, region });
      }
    }
  }

  const axes = [];
  const covered = (point) => axes.some((axis) => axis.some((other, index) => {
    if (!index) return jetDistance(point, other) < JET_DUPLICATE_KM;
    const start = axis[index - 1];
    const cosine = Math.cos(point[1] * Math.PI / 180);
    const east = (other[0] - start[0]) * cosine;
    const north = other[1] - start[1];
    const projection = ((point[0] - start[0]) * cosine * east + (point[1] - start[1]) * north) /
      (east * east + north * north);
    return jetDistance(point, jetPoint(start, other, Math.min(1, Math.max(0, projection)))) < JET_DUPLICATE_KM;
  }));
  const basins = [...new Set(cores.map(({ basin }) => basin).filter(Boolean))];
  const distinct = (point) => !basins.some((basin) => basin.contains(point));
  const aligned = (a, b, allowed) => {
    if (!allowed(a) || !allowed(b)) return false;
    const [east, north] = [b[0] - a[0], b[1] - a[1]];
    const intervals = Math.max(4, Math.ceil(jetDistance(a, b) / 12));
    for (let i = 0; i <= intervals; i += 1) {
      const point = jetPoint(a, b, i / intervals);
      const heading = flow(point);
      const dx = east * Math.cos(point[1] * Math.PI / 180);
      if (!heading || !allowed(point) || heading[0] * dx + heading[1] * north < .72 * Math.hypot(dx, north)) return false;
    }
    return true;
  };

  function contourCap(points, crossing, [east, north]) {
    const cosine = Math.cos(crossing[1] * Math.PI / 180);
    const projected = ([x, y]) => KM_PER_DEGREE *
      ((x - crossing[0]) * cosine * east + (y - crossing[1]) * north);
    function shoulder(index, step) {
      let previous = points[index];
      let distance = 0;
      for (let n = 0; n < points.length - 1 && distance < 75; n += 1) {
        index = (index + step + points.length) % points.length;
        const next = points[index];
        distance += jetDistance(previous, next);
        previous = next;
      }
      return previous;
    }
    let cap;
    let best = -Infinity;
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      const distance = jetDistance(crossing, point);
      if (distance > JET_STEP_KM) continue;
      const forward = projected(point);
      if (forward - Math.max(projected(shoulder(i, -1)), projected(shoulder(i, 1))) < 3) continue;
      const score = forward - distance;
      if (score > best) {
        best = score;
        cap = point;
      }
    }
    return cap;
  }

  function trace(start, sign, allowed, boundary, split, wide) {
    const points = [];
    let current = start;
    let coasted = 0;
    let weakest = sample(start);
    let valley = -1;
    const confirmed = (a, b) => sign > 0 ? aligned(a, b, allowed) : aligned(b, a, allowed);
    for (let step = 0; step < 130; step += 1) {
      const firstHeading = flow(current);
      if (!firstHeading) break;
      const halfway = jetOffset(current, firstHeading, sign * JET_STEP_KM / 2);
      const heading = flow(halfway) ?? firstHeading;
      const predicted = jetOffset(current, heading, sign * JET_STEP_KM);
      const crest = jetCrest(sample, predicted, heading, interval, .75, wide);
      const next = crest && confirmed(current, crest) ? crest : null;
      if (!next && !allowed(predicted)) {
        // Approach the convex end along the flow and stop on its strong side.
        const lastInside = (target) => {
          let lower = 0;
          let upper = 1;
          for (let i = 0; i < 11; i += 1) {
            const fraction = (lower + upper) / 2;
            if (confirmed(current, jetPoint(current, target, fraction))) lower = fraction;
            else upper = fraction;
          }
          return jetPoint(current, target, lower);
        };
        let end = lastInside(predicted);
        if (boundary) {
          const cap = contourCap(boundary.points, end, heading.map((component) => component * sign));
          if (cap) {
            const tip = lastInside(cap);
            if (jetDistance(cap, tip) < 3) end = tip;
          }
        }
        if (jetDistance(current, end) > 5) points.push(end);
        break;
      }
      if (!next && (coasted >= 2 || !confirmed(current, predicted))) break;
      coasted = next ? 0 : coasted + 1;
      const point = next ?? predicted;
      const strength = sample(point);
      if (split && strength > weakest + JET_SADDLE_RISE_KT) {
        // Stop on this side of the saddle when the next lobe strengthens again.
        return points.slice(0, Math.max(0, valley));
      }
      if (strength < weakest) {
        weakest = strength;
        valley = points.length;
      }
      if ((!split && covered(point)) || jetDistance(start, point) < JET_STEP_KM * .75 ||
          points.slice(0, -2).some((other) => jetDistance(point, other) < JET_STEP_KM * .8)) break;
      points.push(point);
      current = point;
    }
    return points;
  }

  function simplifyAxis(points, peak, allowed) {
    const result = [points[0]];
    let i = 0;
    while (i < points.length - 1) {
      let j = Math.min(points.length - 1, i + 4);
      if (i < peak) j = Math.min(j, peak);
      for (; j > i + 1; j -= 1) {
        const chord = points.slice(i + 1, j);
        if (!aligned(points[i], points[j], allowed)) continue;
        const withinCore = chord.every((point, index) => {
          const onLine = jetPoint(points[i], points[j], (index + 1) / (j - i));
          return jetDistance(point, onLine) <= 18 && sample(onLine) >= sample(point) - 2;
        });
        if (withinCore) break;
      }
      result.push(points[j]);
      i = j;
    }
    return result;
  }

  function curveAxis(points, allowed) {
    // Shared tangents keep the main bends while still passing through each selected point.
    const tangents = points.map((point, i) => {
      const a = points[i - 1] ?? point;
      const b = points[i + 1] ?? point;
      const distance = jetDistance(a, b);
      const incoming = i > 0 ? jetDistance(a, point) : Infinity;
      const outgoing = i < points.length - 1 ? jetDistance(point, b) : Infinity;
      const reach = Math.min(incoming, outgoing) / (3 * distance);
      return [(b[0] - a[0]) * reach, (b[1] - a[1]) * reach];
    });
    const result = [points[0]];
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1];
      const b = points[i];
      const c1 = a.map((value, j) => value + tangents[i - 1][j]);
      const c2 = b.map((value, j) => value - tangents[i][j]);
      const steps = Math.max(2, Math.ceil(jetDistance(a, b) / 10));
      const curve = Array.from({ length: steps }, (_, step) => {
        const t = (step + 1) / steps;
        const q = 1 - t;
        return a.map((value, j) => q ** 3 * value + 3 * q ** 2 * t * c1[j] +
          3 * q * t ** 2 * c2[j] + t ** 3 * b[j]);
      });
      const supported = curve.every((point, step) =>
        aligned(curve[step - 1] ?? a, point, allowed) &&
        sample(point) >= sample(jetPoint(a, b, (step + 1) / steps)) - 2);
      result.push(...(supported ? curve : [b]));
    }
    return result;
  }

  const edgeSeeds = edgeJetSeeds(grid, bands, speed, edgeCandidates);
  const seeds = [...cores, ...openSeeds, ...edgeSeeds].sort((a, b) =>
    b.value - a.value || Number(Boolean(b.wide)) - Number(Boolean(a.wide)));
  for (const { point, region, basin, wide } of seeds) {
    if ((!basin && covered(point)) || (!region && !distinct(point))) continue;
    const boundary = basin ?? (region?.level === JET_AXIS_MIN_KNOTS ? region : null);
    const neighbors = basin ? cores.filter((other) => other.basin === basin && other.point !== point) : [];
    const threshold = boundary?.level ?? JET_AXIS_MIN_KNOTS;
    const allowed = (point) => sample(point) >= threshold - JET_INSET_KT &&
      (boundary ? boundary.contains(point) : distinct(point)) &&
      !neighbors.some((other) => other.region.contains(point));
    if (!allowed(point)) continue;
    const upstream = trace(point, -1, allowed, boundary, Boolean(basin), wide).reverse();
    const downstream = trace(point, 1, allowed, boundary, Boolean(basin), wide);
    const raw = [...upstream, point, ...downstream];
    const length = raw.reduce((km, point, i) => km + (i ? jetDistance(raw[i - 1], point) : 0), 0);
    if (length < JET_MIN_LENGTH_KM) continue;
    axes.push(curveAxis(simplifyAxis(raw, upstream.length, allowed), allowed));
  }
  return axes;
}

export function paintJetAxes(context, axes, map, placed) {
  const line = new Path2D();
  const heads = new Path2D();
  for (const axis of axes) {
    const pixels = axis.map((point) => map.pixel(point));
    line.moveTo(...pixels[0]);
    let tip;
    let length = 0;
    for (let i = 1; i < pixels.length; i += 1) {
      const [x, y] = pixels[i];
      line.lineTo(x, y);
      const dx = x - pixels[i - 1][0];
      const dy = y - pixels[i - 1][1];
      length += Math.hypot(dx, dy);
      if (x >= 10 && x <= map.width - 10 && y >= 10 && y <= map.height - 10) tip = i;
    }
    if (tip === undefined || length < 16) continue;
    const [x, y] = pixels[tip];
    const [px, py] = pixels[tip - 1];
    const step = Math.hypot(x - px, y - py);
    if (!step) continue;
    const ux = (x - px) / step;
    const uy = (y - py) / step;
    heads.moveTo(x, y);
    heads.lineTo(x - 12 * ux - 5 * uy, y - 12 * uy + 5 * ux);
    heads.lineTo(x - 12 * ux + 5 * uy, y - 12 * uy - 5 * ux);
    heads.closePath();
    placed.push([x, y]);
  }
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = '#ffffff';
  context.lineWidth = 6;
  context.stroke(line);
  context.lineWidth = 3.5;
  context.stroke(heads);
  context.strokeStyle = context.fillStyle = '#ef2a34';
  context.lineWidth = 3.4;
  context.stroke(line);
  context.fill(heads);
}

function screenWind(map, sample, point) {
  const geographic = map.coordinates(point);
  const vector = sample(geographic);
  if (!vector) return null;
  // The map uses a fixed latitude for longitude scaling.
  const eastScale = Math.cos(36 * Math.PI / 180) / Math.cos(geographic[1] * Math.PI / 180);
  return [vector[0] * eastScale, vector[1]];
}

function visible(map, [x, y]) {
  return x >= 0 && x < map.width && y >= 0 && y < map.height;
}

export class WindAnimation {
  constructor(canvas, map) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.map = map;
    this.particles = [];
    this.request = 0;
    this.last = 0;
    this.visibilityChanged = () => {
      if (document.hidden) this.stopFrame();
      else this.schedule();
    };
    document.addEventListener('visibilitychange', this.visibilityChanged);
  }

  dispose() {
    this.stopFrame();
    document.removeEventListener('visibilitychange', this.visibilityChanged);
  }

  setView(sample, opacity, frame, color = EDITABLE_LAYER_COLORS.animation) {
    const { lon, lat, scale } = this.map.view;
    const view = [lon, lat, scale, this.map.canvas.width, this.map.canvas.height].join('/');
    const newField = frame !== this.frame || Boolean(sample) !== Boolean(this.sample);
    this.sample = sample;
    this.opacity = opacity;
    this.frame = frame;
    if (newField || view !== this.view || color !== this.color) {
      this.canvas.width = this.map.canvas.width;
      this.canvas.height = this.map.canvas.height;
      this.view = view;
    }
    this.color = color;
    if (newField) {
      this.particles = [];
      this.last = 0;
    }
    this.canvas.hidden = !sample;
    if (sample) this.schedule();
    else this.stopFrame();
  }

  schedule() {
    if (this.sample && !document.hidden && !this.request) this.request = requestAnimationFrame((time) => this.paint(time));
  }

  stopFrame() {
    cancelAnimationFrame(this.request);
    this.request = 0;
  }

  seed() {
    return {
      point: this.map.coordinates([Math.random() * this.map.width, Math.random() * this.map.height]),
      age: Math.random() * 32,
    };
  }

  paint(time) {
    this.request = 0;
    if (document.hidden || !this.sample) return;
    const map = this.map;
    const context = this.context;
    const elapsed = (this.last ? Math.min(2, (time - this.last) / 16.7) : 1) * WIND_TIME_SCALE;
    this.last = time;
    const quantity = Math.min(800, Math.max(75, Math.round(map.width * map.height / 1500)));
    while (this.particles.length < quantity) this.particles.push(this.seed());
    context.setTransform(map.ratio, 0, 0, map.ratio, 0, 0);
    context.globalCompositeOperation = 'destination-in';
    context.fillStyle = 'rgba(0, 0, 0, ' + .87 ** elapsed + ')';
    context.fillRect(0, 0, map.width, map.height);
    context.globalCompositeOperation = 'source-over';
    context.globalAlpha = this.opacity;
    context.strokeStyle = this.color + 'ae';
    context.lineWidth = 1.15;
    context.beginPath();
    for (let i = 0; i < this.particles.length; i += 1) {
      const particle = this.particles[i];
      const pixel = map.pixel(particle.point);
      const vector = visible(map, pixel) ? screenWind(map, this.sample, pixel) : null;
      if (!vector || particle.age > 43) {
        this.particles[i] = this.seed();
        continue;
      }
      const factor = elapsed * .21;
      const next = [pixel[0] + vector[0] * factor, pixel[1] + vector[1] * factor];
      if (!visible(map, next)) {
        this.particles[i] = this.seed();
        continue;
      }
      context.moveTo(...pixel);
      context.lineTo(...next);
      particle.point = map.coordinates(next);
      particle.age += elapsed;
    }
    context.stroke();
    context.globalAlpha = 1;
    this.schedule();
  }
}
