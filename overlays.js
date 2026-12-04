import { fieldAt, MISSING } from './layers.js';

const PRESSURE_STEP = 40;
const PRESSURE_SMOOTHING_KM = 55;
const KM_PER_DEGREE = 111.32;
const pairsByCase = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], null, [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], null, [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], [],
];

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

function smoothPressure(grid, values) {
  const [, south, dx, dy, width, height] = grid;
  const native = Float64Array.from(values, (value) => value === MISSING ? NaN : value);
  const zonal = smoothAxis(native, width, height, true, (row) => {
    const latitude = (south + row * dy) * Math.PI / 180;
    return gaussianWeights(PRESSURE_SMOOTHING_KM / (dx * KM_PER_DEGREE * Math.cos(latitude)));
  });
  const meridionalWeights = gaussianWeights(PRESSURE_SMOOTHING_KM / (dy * KM_PER_DEGREE));
  const smoothed = smoothAxis(zonal, width, height, false, () => meridionalWeights);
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

export function isobars(grid, values) {
  const [west, south, dx, dy, width, height] = grid;
  const smoothed = smoothPressure(grid, values);
  const bands = new Map();
  for (let row = 0; row < height - 1; row += 1) {
    for (let col = 0; col < width - 1; col += 1) {
      const i = row * width + col;
      const a = smoothed[i];
      const b = smoothed[i + 1];
      const c = smoothed[i + width + 1];
      const d = smoothed[i + width];
      const low = Math.min(a, b, c, d);
      const high = Math.max(a, b, c, d);
      // Cells around missing data are left open at the last valid edge.
      if (!Number.isFinite(low) || low === high) continue;
      const first = Math.ceil(low / PRESSURE_STEP) * PRESSURE_STEP;
      const x = west + col * dx;
      const y = south + row * dy;
      const edges = [i * 2, (i + 1) * 2 + 1, (i + width) * 2, i * 2 + 1];
      for (let level = first; level < high; level += PRESSURE_STEP) {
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

function labelContour(pixels, map, spacing, level, labels) {
  let visibleLength = 0;
  let nextLabel = 38;
  for (let i = 1; i < pixels.length; i += 1) {
    const [x, y] = midpoint(pixels[i - 1], pixels[i]);
    if (x < 30 || x > map.width - 35 || y < 48 || y > map.height - 37) {
      visibleLength = 0;
      nextLabel = 38;
      continue;
    }
    visibleLength += Math.hypot(pixels[i][0] - pixels[i - 1][0], pixels[i][1] - pixels[i - 1][1]);
    if (visibleLength < nextLabel) continue;
    const overlaps = labels.some(([labelX, labelY, value]) =>
      Math.abs(labelX - x) < (value === level ? spacing * .8 : 58) && Math.abs(labelY - y) < 32);
    if (!overlaps) {
      labels.push([x, y, level]);
      nextLabel = visibleLength + spacing;
    }
  }
}

export function paintIsobars(context, bands, map, standalone) {
  const spacing = standalone ? 175 : 210;
  const labels = [];
  context.save();
  context.lineJoin = 'round';
  context.lineCap = 'round';
  const ordered = [...bands].sort((a, b) => Number(a[0] % 200 === 0) - Number(b[0] % 200 === 0));
  for (const [level, contours] of ordered) {
    const major = level % 200 === 0;
    context.beginPath();
    for (const { points, closed } of contours) {
      const pixels = points.map((point) => map.pixel(point));
      drawContour(context, pixels, closed);
      labelContour(pixels, map, spacing, level / 10, labels);
    }
    context.lineWidth = major ? 2.5 : 2;
    context.strokeStyle = '#111922ce';
    context.stroke();
    context.lineWidth = major ? 1.25 : .85;
    context.strokeStyle = major ? '#fff2c7' : '#e1e6ec';
    context.stroke();
  }
  context.font = '600 11px system-ui';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineWidth = 4;
  context.strokeStyle = '#141b25';
  context.fillStyle = '#fff1d1';
  for (const [x, y, value] of labels) {
    context.strokeText(value, x, y);
    context.fillText(value, x, y);
  }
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
  context.save();
  context.strokeStyle = '#e8fbf0c9';
  context.lineWidth = 1;
  context.beginPath();
  for (let y = spacing / 2; y < map.height; y += spacing) {
    for (let x = spacing / 2; x < map.width; x += spacing) {
      let point = [x, y];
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
        if (!visible(map, next)) break;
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
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.stopFrame();
      else this.schedule();
    });
  }

  reset(sample, opacity) {
    this.sample = sample;
    this.opacity = opacity;
    this.stopFrame();
    this.canvas.width = this.map.canvas.width;
    this.canvas.height = this.map.canvas.height;
    this.canvas.hidden = !sample;
    this.particles = [];
    this.last = 0;
    this.schedule();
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
      point: [Math.random() * this.map.width, Math.random() * this.map.height],
      age: Math.random() * 32,
    };
  }

  paint(time) {
    this.request = 0;
    if (document.hidden || !this.sample) return;
    const map = this.map;
    const context = this.context;
    const elapsed = this.last ? Math.min(2, (time - this.last) / 16.7) : 1;
    this.last = time;
    const quantity = Math.min(800, Math.max(75, Math.round(map.width * map.height / 1500)));
    while (this.particles.length < quantity) this.particles.push(this.seed());
    context.setTransform(map.ratio, 0, 0, map.ratio, 0, 0);
    context.globalCompositeOperation = 'destination-in';
    context.fillStyle = 'rgba(0, 0, 0, 0.87)';
    context.fillRect(0, 0, map.width, map.height);
    context.globalCompositeOperation = 'source-over';
    context.globalAlpha = this.opacity;
    context.strokeStyle = '#e2fff2ae';
    context.lineWidth = 1.15;
    context.beginPath();
    for (let i = 0; i < this.particles.length; i += 1) {
      const particle = this.particles[i];
      const vector = screenWind(map, this.sample, particle.point);
      if (!vector || particle.age > 43) {
        this.particles[i] = this.seed();
        continue;
      }
      const factor = elapsed * .21;
      const next = [particle.point[0] + vector[0] * factor, particle.point[1] + vector[1] * factor];
      if (!visible(map, next)) {
        this.particles[i] = this.seed();
        continue;
      }
      context.moveTo(...particle.point);
      context.lineTo(...next);
      particle.point = next;
      particle.age += elapsed;
    }
    context.stroke();
    context.globalAlpha = 1;
    this.schedule();
  }
}
