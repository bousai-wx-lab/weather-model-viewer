import { fieldAt, MISSING } from './layers.js';

const PRESSURE_STEP = 40;
const pairsByCase = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], null, [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], null, [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], [],
];

export function isobars(grid, values) {
  const [west, south, dx, dy, width, height] = grid;
  const bands = new Map();
  for (let row = 0; row < height - 1; row += 1) {
    for (let col = 0; col < width - 1; col += 1) {
      const i = row * width + col;
      const a = values[i];
      const b = values[i + 1];
      const c = values[i + width + 1];
      const d = values[i + width];
      if (a === MISSING || b === MISSING || c === MISSING || d === MISSING) continue;
      const first = Math.ceil(Math.min(a, b, c, d) / PRESSURE_STEP) * PRESSURE_STEP;
      const high = Math.max(a, b, c, d);
      for (let level = first; level < high; level += PRESSURE_STEP) {
        const code = (a > level ? 1 : 0) | (b > level ? 2 : 0) | (c > level ? 4 : 0) | (d > level ? 8 : 0);
        let pairs = pairsByCase[code];
        if (pairs === null) {
          const joinFirst = (a + b + c + d > 4 * level) === (code === 5);
          pairs = joinFirst ? [[0, 1], [2, 3]] : [[3, 0], [1, 2]];
        }
        if (!pairs.length) continue;
        const x = west + col * dx;
        const y = south + row * dy;
        const edge = [
          () => [x + dx * (level - a) / (b - a), y],
          () => [x + dx, y + dy * (level - b) / (c - b)],
          () => [x + dx * (level - d) / (c - d), y + dy],
          () => [x, y + dy * (level - a) / (d - a)],
        ];
        if (!bands.has(level)) bands.set(level, []);
        const segments = bands.get(level);
        for (const [from, to] of pairs) segments.push([...edge[from](), ...edge[to]()]);
      }
    }
  }
  return bands;
}

export function paintIsobars(context, bands, map, standalone) {
  const spacing = standalone ? 110 : 145;
  const occupied = new Set();
  const labels = [];
  context.save();
  context.lineJoin = 'round';
  const paths = [...bands].sort((a, b) => Number(b[0] % 200 === 0) - Number(a[0] % 200 === 0));
  for (const [level, segments] of paths) {
    const major = level % 200 === 0;
    context.beginPath();
    for (const [lon1, lat1, lon2, lat2] of segments) {
      const [x1, y1] = map.pixel([lon1, lat1]);
      const [x2, y2] = map.pixel([lon2, lat2]);
      if (Math.max(x1, x2) < 0 || Math.min(x1, x2) > map.width ||
          Math.max(y1, y2) < 0 || Math.min(y1, y2) > map.height) continue;
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      const x = (x1 + x2) / 2;
      const y = (y1 + y2) / 2;
      const slot = Math.floor(x / spacing) + ':' + Math.floor(y / 65);
      const overlaps = labels.some(([labelX, labelY, value]) =>
        Math.abs(labelX - x) < (value * 10 === level ? 105 : 57) && Math.abs(labelY - y) < 29,
      );
      if (x > 28 && x < map.width - 36 && y > 52 && y < map.height - 38 && !occupied.has(slot) && !overlaps) {
        occupied.add(slot);
        labels.push([x, y, level / 10]);
      }
    }
    context.lineWidth = major ? 2.8 : 2.2;
    context.strokeStyle = '#111922ce';
    context.stroke();
    context.lineWidth = major ? 1.3 : .85;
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
