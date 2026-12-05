import { fieldAt, MISSING } from './layers.js?v=complete-overlays';

export const ISOBAR_INTERVAL = 2;
export const THETA_E_INTERVAL = 3;
export const TEMPERATURE_INTERVAL = 3;
export const WIND_PARTICLE_COLOR = '#e2fff2';
export const JET_AXIS_LEVELS = [300, 250];
export const JET_AXIS_MIN_SPEED = 35;
const COLD_ISOTHERM_COLORS = {
  500: {
    '-27': '#c3e5ff', '-30': '#a9d3ff', '-33': '#8cbaff', '-36': '#729fff',
    '-39': '#5983ef', '-42': '#4b63df', '-45': '#3947c4',
  },
  850: { 0: '#ffbbcf', '-3': '#fb94b1', '-6': '#fa6180', '-9': '#f13a4f' },
};
export const COLD_ISOTHERM_LEVELS = Object.keys(COLD_ISOTHERM_COLORS).map(Number);

export function coldIsothermLegend(pressure) {
  return Object.keys(COLD_ISOTHERM_COLORS[pressure]).map((value) => value.replace('-', '−')).join('・') + ' ℃';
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

export function pressureFeatures(grid, values) {
  const smoothed = smoothPressure(grid, values);
  const bands = gridContours(grid, smoothed, PRESSURE_STEP);
  const centers = pressureCenters(grid, smoothed);
  return { bands, centers, labels: contourLabels(bands, centers, majorIsobar, 10) };
}

export function heightFeatures(grid, values, level) {
  // Filter height quantization steps in the contour overlay at the model grid scale.
  const heights = smoothGrid(grid, values, HEIGHT_SMOOTHING_KM);
  const bands = gridContours(grid, heights, heightContourInterval(level));
  const isMajor = (value) => level === 500 && (value === 5400 || value === 5700);
  return upperContourFeatures(bands, isMajor, 60);
}

export function smoothThermalGrid(grid, values, scale) {
  return smoothGrid(grid, values, THERMAL_SMOOTHING_KM, scale);
}

export function thermalContourFeatures(grid, values, element) {
  const theta = element === 'theta_e';
  const interval = theta ? THETA_E_INTERVAL : TEMPERATURE_INTERVAL;
  const bands = gridContours(grid, values, interval);
  const isMajor = (value) => value % (4 * interval) === 0;
  const style = theta ? { lineColor: '#9ce5e6', majorColor: '#bdf3f1', labelColor: '#c5fffa' }
    : { lineColor: '#f2d9b9', majorColor: '#ffe8c8', labelColor: '#ffebd8' };
  return upperContourFeatures(bands, isMajor, 2 * interval, style);
}

export function coldIsothermFeatures(grid, values, pressure) {
  const colors = COLD_ISOTHERM_COLORS[pressure];
  const temperatures = Object.keys(colors).map(Number);
  const bands = gridContours(grid, values, TEMPERATURE_INTERVAL, Math.min(...temperatures), Math.max(...temperatures));
  const style = {
    levelColor: (value) => colors[value],
    outline: 4.5, width: 2.5, dash: [5, 5],
  };
  return upperContourFeatures(bands, () => false, TEMPERATURE_INTERVAL, style);
}

function upperContourFeatures(bands, isMajor, labelInterval, style = {}) {
  // Label a subset so the closely spaced contours stay readable.
  const labelledBands = [...bands].filter(([value]) => value % labelInterval === 0)
    .sort((a, b) => Number(isMajor(b[0])) - Number(isMajor(a[0])));
  return { bands, isMajor, labelledBands, style };
}

function gridContours(grid, values, step, minimum = -Infinity, maximum = Infinity) {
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
      const first = Math.ceil(low / step) * step;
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

function drawContour(context, pixels, closed) {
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

function visibleCenters(centers, map) {
  const markers = [];
  for (const center of centers) {
    const [x, y] = map.pixel(center.point);
    if (x < 26 || x > map.width - 27 || y < 27 || y > map.height - 30) continue;
    if (markers.some((marker) => nearPressureCenter(marker, x, y))) continue;
    markers.push({ x, y, ...center });
  }
  return markers;
}

function paintPressureCenters(context, markers, showPressure) {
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
}

export function paintPressureStamps(context, { centers }, map) {
  const markers = visibleCenters(centers, map);
  context.save();
  paintPressureCenters(context, markers, false);
  context.restore();
  return markers;
}

function paintContourLines(context, bands, map, isMajor, {
  outline, width, majorColor = '#fff2c7', lineColor = '#e1e6ec', levelColor, dash = [],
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
      drawContour(context, pixels, closed);
    }
    context.lineWidth = major ? 2.5 : outline;
    context.strokeStyle = '#111922ce';
    context.stroke();
    context.lineWidth = major ? 1.25 : width;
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

export function paintIsobars(context, { bands, centers, labels }, map, placed) {
  const markers = visibleCenters(centers, map);
  context.save();
  paintContourLines(context, bands, map, majorIsobar, { outline: 2, width: .85 });
  prepareContourLabels(context);
  for (const { point, level } of labels) {
    const [x, y] = map.pixel(point);
    if (x < 20 || x > map.width - 20 || y < 11 || y > map.height - 10) continue;
    if (markers.some((marker) => nearPressureCenter(marker, x, y))) continue;
    context.strokeText(level, x, y);
    context.fillText(level, x, y);
    placed.push([x, y]);
  }
  paintPressureCenters(context, markers, true);
  context.restore();
  return markers;
}

function visibleContourAnchors({ points, closed }, map, halfWidth, halfHeight) {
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
      const distance = (x - map.width / 2) ** 2 + (y - map.height / 2) ** 2;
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
  paintContourLines(context, bands, map, isMajor, { outline: 1.35, width: .65, ...style });
  if (landMask) {
    prepareContourLabels(context);
    if (style.labelColor) context.fillStyle = style.labelColor;
    const halfHeight = 19;
    for (const [level, contours] of labelledBands) {
      const halfWidth = Math.ceil(context.measureText(level).width / 2) + 12;
      for (const contour of contours) {
        const candidates = visibleContourAnchors(contour, map, halfWidth, halfHeight);
        const anchor = candidates.find(({ x, y }) =>
          !placed.some(([px, py]) => Math.abs(px - x) < 43 && Math.abs(py - y) < 17) &&
          clearOfLand(landMask, map.width, x, y, halfWidth, halfHeight));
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

export function paintColdIsothermLabels(context, features, map, landMask, placed, centers, blocked, opacity, reserved = []) {
  if (!landMask) return;
  context.save();
  context.globalAlpha = opacity;
  prepareContourLabels(context);
  context.setLineDash([]);
  context.lineWidth = 1.25;
  context.font = '700 12px system-ui';
  for (const [level, contours] of features.labelledBands) {
    const label = String(level).replace('-', '−');
    const radiusX = Math.max(12, Math.ceil(context.measureText(label).width / 2) + 6);
    const candidates = contours.flatMap((contour) => visibleContourAnchors(contour, map, radiusX + 15, 19))
      .sort((a, b) => a.distance - b.distance);
    const occupied = [...placed, ...reserved];
    const allows = ({ x, y }) => !occupied.some(([px, py]) => Math.abs(px - x) < radiusX + 27 && Math.abs(py - y) < 20) &&
      !centers.some((marker) => nearPressureCenter(marker, x, y)) &&
      !blocked.some(([left, top, right, bottom]) => x + radiusX > left && x - radiusX < right && y + 10 > top && y - 10 < bottom);
    const offshore = (gap) => candidates.find((point) => {
      const { x, y } = point;
      const marginX = radiusX + gap;
      const marginY = 10 + gap;
      return x >= marginX && x < map.width - marginX && y >= marginY && y < map.height - marginY &&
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
    placed.push([x, y]);
  }
  context.restore();
}

function addWindBarb(stems, flags, x, y, east, north) {
  const speed = Math.hypot(east, north);
  const knots = Math.round(speed * 3600 / (1852 * 5)) * 5;
  if (knots === 0) {
    stems.moveTo(x + 2.4, y);
    stems.arc(x, y, 2.4, 0, 2 * Math.PI);
    return;
  }

  // The shaft points into the wind. North is up on the map.
  const dx = -east / speed;
  const dy = north / speed;
  const point = (along, right = 0) => [x + along * dx - right * dy, y + along * dy + right * dx];
  const pennants = Math.floor(knots / 50);
  const longFeathers = Math.floor((knots % 50) / 10);
  const shortFeather = knots % 10 !== 0;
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
    if (knots === 5) distance -= 3.5;
    stems.moveTo(...point(distance));
    stems.lineTo(...point(distance + 2, 4.5));
  }
}

export function paintWindBarbs(context, map, grid, u, v, spacingFactor = 1) {
  const [west, south, dx, dy, width, height] = grid;
  const [originX, originY] = map.pixel([west, south]);
  const [nextX, nextY] = map.pixel([west + dx, south + dy]);
  const spacing = (map.width < 560 ? 48 : 60) * spacingFactor;
  const strideX = Math.max(1, Math.round(spacing / Math.abs(nextX - originX)));
  const strideY = Math.max(1, Math.round(spacing / Math.abs(nextY - originY)));
  const [left, top] = map.coordinates([-25, -25]);
  const [right, bottom] = map.coordinates([map.width + 25, map.height + 25]);
  const firstX = strideX * Math.ceil(Math.max(0, (left - west) / dx) / strideX);
  const firstY = strideY * Math.ceil(Math.max(0, (bottom - south) / dy) / strideY);
  const lastX = Math.min(width - 1, Math.floor((right - west) / dx));
  const lastY = Math.min(height - 1, Math.floor((top - south) / dy));
  const stems = new Path2D();
  const flags = new Path2D();
  for (let row = firstY; row <= lastY; row += strideY) {
    for (let col = firstX; col <= lastX; col += strideX) {
      const index = row * width + col;
      const east = fieldAt(u, index);
      const north = fieldAt(v, index);
      if (!Number.isFinite(east) || !Number.isFinite(north)) continue;
      const [x, y] = map.pixel([west + col * dx, south + row * dy]);
      addWindBarb(stems, flags, x, y, east, north);
    }
  }
  context.save();
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.lineWidth = 3.2;
  context.strokeStyle = '#f0f4f8';
  context.stroke(stems);
  context.stroke(flags);
  context.lineWidth = 1.4;
  context.strokeStyle = context.fillStyle = '#111922';
  context.stroke(stems);
  context.fill(flags);
  context.restore();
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

// The axis follows successive wind-speed crests across the local flow.
// Distances are in km so both model grids are treated on comparable scales.
const JET_STEP_KM = 65;
const JET_SCAN_KM = 40;
const JET_MIN_LENGTH_KM = 260;

function jetOffset([lon, lat], [east, north], km) {
  return [lon + km * east / (KM_PER_DEGREE * Math.cos(lat * Math.PI / 180)), lat + km * north / KM_PER_DEGREE];
}

function jetDistance(a, b) {
  const cosine = Math.cos((a[1] + b[1]) * Math.PI / 360);
  return KM_PER_DEGREE * Math.hypot((a[0] - b[0]) * cosine, a[1] - b[1]);
}

function flowAt(sample, point) {
  const wind = sample(point);
  if (!wind) return null;
  const [east, down] = wind;
  const speed = Math.hypot(east, down);
  return speed >= JET_AXIS_MIN_SPEED ? { direction: [east / speed, -down / speed], speed } : null;
}

function jetCore(sample, point, [east, north], prominence) {
  const across = [-north, east];
  const offsets = [-2, -1, 0, 1, 2].map((step) => step * JET_SCAN_KM);
  const speeds = offsets.map((km) => {
    const wind = sample(jetOffset(point, across, km));
    return wind ? Math.hypot(...wind) : NaN;
  });
  if (!speeds.every(Number.isFinite)) return null;
  const fastest = speeds.indexOf(Math.max(...speeds));
  if (fastest === 0 || fastest === speeds.length - 1 ||
      speeds[fastest] - Math.max(speeds[0], speeds.at(-1)) < prominence) return null;
  const [left, peak, right] = speeds.slice(fastest - 1, fastest + 2);
  const delta = (left - right) / (2 * (left - 2 * peak + right));
  const core = jetOffset(point, across, offsets[fastest] + (Number.isFinite(delta) ? delta * JET_SCAN_KM : 0));
  const flow = flowAt(sample, core);
  return flow ? { point: core, ...flow } : null;
}

function followsWind(sample, a, b) {
  for (const fraction of [.25, .5, .75, 1]) {
    const point = [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction];
    const flow = flowAt(sample, point);
    if (!flow || flow.direction[0] * (b[0] - a[0]) * Math.cos(point[1] * Math.PI / 180) +
      flow.direction[1] * (b[1] - a[1]) < jetDistance(a, b) / KM_PER_DEGREE * .7) return false;
  }
  return true;
}

export function jetAxisFeatures(grid, u, v) {
  const sample = windSampler(grid, smoothGrid(grid, u, 35), smoothGrid(grid, v, 35));
  const [west, south, dx, dy, width, height] = grid;
  const seeds = [];
  const rowStep = Math.max(1, Math.round(JET_STEP_KM / (KM_PER_DEGREE * dy)));
  const colStep = Math.max(1, Math.round(JET_STEP_KM / (KM_PER_DEGREE * dx * .8)));
  for (let row = 1; row < height - 1; row += rowStep) {
    for (let col = 1; col < width - 1; col += colStep) {
      const point = [west + col * dx, south + row * dy];
      const flow = flowAt(sample, point);
      if (!flow) continue;
      const core = jetCore(sample, point, flow.direction, 2);
      if (core) seeds.push(core);
    }
  }
  seeds.sort((a, b) => b.speed - a.speed);
  const axes = [];
  const covered = (point) => axes.some((axis) => axis.some((other) => jetDistance(point, other) < 105));
  function trace(seed, sign) {
    const points = [];
    let current = seed;
    for (let step = 0; step < 100; step += 1) {
      const center = jetOffset(current.point, current.direction, sign * JET_STEP_KM);
      const next = jetCore(sample, center, current.direction, .8);
      if (!next || covered(next.point) ||
        points.slice(0, -2).some((point) => jetDistance(point, next.point) < JET_STEP_KM)) break;
      const [start, end] = sign > 0 ? [current.point, next.point] : [next.point, current.point];
      if (!followsWind(sample, start, end)) break;
      points.push(next.point);
      current = next;
    }
    return points;
  }
  for (const seed of seeds) {
    if (covered(seed.point)) continue;
    const axis = [...trace(seed, -1).reverse(), seed.point, ...trace(seed, 1)];
    const length = axis.reduce((km, point, i) => km + (i ? jetDistance(axis[i - 1], point) : 0), 0);
    if (length >= JET_MIN_LENGTH_KM) axes.push(axis);
  }
  return axes;
}

export function paintJetAxes(context, axes, map, level, placed) {
  const line = new Path2D();
  const heads = new Path2D();
  for (const axis of axes) {
    const pixels = axis.map((point) => map.pixel(point));
    drawContour(line, pixels, false);
    let spacing = 80;
    for (let i = 1; i < pixels.length; i += 1) {
      const [x, y] = pixels[i];
      const dx = x - pixels[i - 1][0];
      const dy = y - pixels[i - 1][1];
      const step = Math.hypot(dx, dy);
      spacing += step;
      if ((spacing < 105 && i < pixels.length - 1) || step === 0) continue;
      if (x < 10 || x > map.width - 10 || y < 10 || y > map.height - 10) continue;
      const ux = dx / step;
      const uy = dy / step;
      heads.moveTo(x, y);
      heads.lineTo(x - 13 * ux - 6 * uy, y - 13 * uy + 6 * ux);
      heads.lineTo(x - 13 * ux + 6 * uy, y - 13 * uy - 6 * ux);
      heads.closePath();
      placed.push([x, y]);
      spacing = 0;
    }
  }
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = '#102b23';
  context.lineWidth = 6;
  context.stroke(line);
  context.lineWidth = 2;
  context.stroke(heads);
  context.strokeStyle = context.fillStyle = level === 300 ? '#72ec91' : '#15cda4';
  context.lineWidth = 3.5;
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

export function paintStreamlines(context, map, sample) {
  if (!sample) return;
  const spacing = map.width < 560 ? 39 : 47;
  const [west, north] = map.coordinates([-spacing, -spacing]);
  const [east, south] = map.coordinates([map.width + spacing, map.height + spacing]);
  // A nested geographic lattice keeps the same streamlines in place as the view pans.
  const longitudeStep = 2 ** Math.round(Math.log2((east - west) * spacing / (map.width + 2 * spacing)));
  const latitudeStep = 2 ** Math.round(Math.log2((north - south) * spacing / (map.height + 2 * spacing)));
  context.save();
  context.strokeStyle = '#e8fbf0c9';
  context.lineWidth = 1;
  context.beginPath();
  for (let lat = Math.ceil(south / latitudeStep) * latitudeStep; lat <= north; lat += latitudeStep) {
    for (let lon = Math.ceil(west / longitudeStep) * longitudeStep; lon <= east; lon += longitudeStep) {
      let point = map.pixel([lon, lat]);
      let ux = 0;
      let uy = 0;
      let moves = 0;
      for (let step = 0; step < 8; step += 1) {
        const vector = screenWind(map, sample, point);
        if (!vector) break;
        const speed = Math.hypot(...vector);
        if (speed < .8) break;
        ux = vector[0] / speed;
        uy = vector[1] / speed;
        const length = Math.min(4.6, 2.3 + speed / 6);
        const next = [point[0] + ux * length, point[1] + uy * length];
        if (moves === 0) context.moveTo(...point);
        context.lineTo(...next);
        point = next;
        moves += 1;
      }
      if (moves >= 3) {
        const [a, b] = point;
        context.moveTo(a - ux * 5 - uy * 2.5, b - uy * 5 + ux * 2.5);
        context.lineTo(a, b);
        context.lineTo(a - ux * 5 + uy * 2.5, b - uy * 5 - ux * 2.5);
      }
    }
  }
  context.stroke();
  context.restore();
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

  setView(sample, opacity, frame, color = WIND_PARTICLE_COLOR) {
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
