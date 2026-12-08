import { BLOCK_ARROW_PRESETS } from './draw-arrow-presets.js?v=draw-symbols-arrows';

const FULL_ANGLE = 21_600_000;
const RADIANS = 2 * Math.PI / FULL_ANGLE;
const HEAD_SIZES = { small: .75, medium: 1, large: 1.5 };

export const ARROWHEADS = {
  none: 'なし', open: '開いた矢じり', triangle: '三角', stealth: 'ステルス', diamond: 'ひし形', oval: '楕円',
};
export const BLOCK_ARROWS = Object.fromEntries(Object.entries(BLOCK_ARROW_PRESETS)
  .map(([key, [group, label]]) => [key, { group, label }]));

function geometryValue(operator, a, b, c) {
  switch (operator) {
    case 'val': return a;
    case '+-': return a + b - c;
    case '+/': return c ? (a + b) / c : 0;
    case '*/': return c ? a * b / c : 0;
    case '?:': return a > 0 ? b : c;
    case 'abs': return Math.abs(a);
    case 'min': return Math.min(a, b);
    case 'max': return Math.max(a, b);
    case 'pin': return Math.max(a, Math.min(b, c));
    case 'sqrt': return Math.sqrt(Math.max(0, a));
    case 'mod': return Math.hypot(a, b, c);
    case 'at2': return Math.atan2(b, a) / RADIANS;
    case 'cos': return a * Math.cos(b * RADIANS);
    case 'sin': return a * Math.sin(b * RADIANS);
    case 'tan': return a * Math.tan(b * RADIANS);
    case 'cat2': return a * Math.cos(Math.atan2(c, b));
    case 'sat2': return a * Math.sin(Math.atan2(c, b));
    default: throw new Error('Unknown arrow geometry operation ' + operator);
  }
}

function arrowGuides(preset, w, h, adjustments) {
  const ss = Math.min(w, h);
  const values = {
    l: 0, t: 0, w, h, r: w, b: h, hc: w / 2, vc: h / 2, ss,
    wd2: w / 2, wd4: w / 4, wd6: w / 6, wd32: w / 32, hd2: h / 2, hd6: h / 6,
    ssd8: ss / 8, ssd16: ss / 16, ssd32: ss / 32,
    cd2: FULL_ANGLE / 2, cd4: FULL_ANGLE / 4, '3cd4': FULL_ANGLE * .75,
  };
  const read = (argument) => typeof argument === 'number' ? argument : values[argument];
  const [, , inputGuides, calculatedGuides] = preset;
  for (const [name, [operator, ...args]] of inputGuides) {
    values[name] = adjustments[name] ?? geometryValue(operator, ...args.map(read));
  }
  for (const [name, [operator, ...args]] of calculatedGuides) {
    values[name] = geometryValue(operator, ...args.map(read));
  }
  return read;
}

function appendArc(path, point, rx, ry, start, sweep) {
  if (rx <= 0 || ry <= 0 || !sweep) return point;
  const parameter = (angle) => Math.atan2(rx * Math.sin(angle), ry * Math.cos(angle));
  const first = parameter(start * RADIANS);
  const last = parameter((start + sweep) * RADIANS);
  const turn = Math.PI * 2;
  const clockwise = sweep > 0;
  const width = Math.abs(sweep) >= FULL_ANGLE ? turn : ((clockwise ? last - first : first - last) + turn) % turn;
  const finish = first + (clockwise ? width : -width);
  const cx = point[0] - rx * Math.cos(first);
  const cy = point[1] - ry * Math.sin(first);
  path.ellipse(cx, cy, rx, ry, 0, first, finish, !clockwise);
  return [cx + rx * Math.cos(finish), cy + ry * Math.sin(finish)];
}

export function blockArrowPaths(name, width, height, adjustments = {}) {
  const preset = BLOCK_ARROW_PRESETS[name];
  if (!preset || width <= 0 || height <= 0) return [];
  const read = arrowGuides(preset, width, height, adjustments);
  return preset[5].map(([fill, stroke, commands]) => {
    const path = new Path2D();
    let current = [0, 0], start = current;
    for (const [verb, ...args] of commands) {
      const points = args.map(read);
      if (!points.every(Number.isFinite)) throw new Error('Invalid arrow path for ' + name);
      switch (verb) {
        case 'move': path.moveTo(...points); current = start = points; break;
        case 'line': path.lineTo(...points); current = points; break;
        case 'quad': path.quadraticCurveTo(...points); current = points.slice(-2); break;
        case 'cubic': path.bezierCurveTo(...points); current = points.slice(-2); break;
        case 'close': path.closePath(); current = start; break;
        case 'arc': current = appendArc(path, current, ...points); break;
        default: throw new Error('Unknown arrow path command ' + verb);
      }
    }
    return { path, fill, stroke };
  });
}

export function blockArrowHandles(name, width, height, adjustments = {}) {
  const preset = BLOCK_ARROW_PRESETS[name];
  if (!preset || width <= 0 || height <= 0) return [];
  const read = arrowGuides(preset, width, height, adjustments);
  return preset[4].map(([x, y, references]) => ({
    point: [read(x), read(y)],
    guides: references.map(([ref, min, max]) => ({ ref, min: read(min), max: read(max), value: read(ref) })),
  }));
}

export function moveArrowHandle(name, width, height, adjustments, index, target) {
  const preset = BLOCK_ARROW_PRESETS[name];
  const result = { ...adjustments };
  const [x, y, refs] = preset[4][index];
  const errorAt = (ref, value) => {
    const read = arrowGuides(preset, width, height, { ...result, [ref]: value });
    return (read(x) - target[0]) ** 2 + (read(y) - target[1]) ** 2;
  };
  // Two passes allow a handle that controls both horizontal and vertical guides to settle.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [ref, min, max] of refs) {
      const read = arrowGuides(preset, width, height, result);
      const low = read(min), high = read(max);
      if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) continue;
      let best = Math.min(high, Math.max(low, read(ref)));
      let error = errorAt(ref, best);
      let radius = high - low;
      for (let level = 0; level < 4; level += 1) {
        const from = level === 0 ? low : Math.max(low, best - radius);
        const to = level === 0 ? high : Math.min(high, best + radius);
        for (let step = 0; step <= 8; step += 1) {
          const candidate = from + (to - from) * step / 8;
          const distance = errorAt(ref, candidate);
          if (distance < error) {
            best = candidate;
            error = distance;
          }
        }
        radius = (to - from) / 8;
      }
      result[ref] = Math.round(best);
    }
  }
  return result;
}

export function drawArrowhead(context, x, y, dx, dy, lineWidth, style, lengthName, widthName, size) {
  if (style === 'none' || (!dx && !dy)) return;
  const length = size ?? Math.max(8, lineWidth * 3) * HEAD_SIZES[lengthName];
  const half = (size ? size * .55 : Math.max(4, lineWidth * 1.4) * HEAD_SIZES[widthName]);
  context.save();
  context.translate(x, y);
  context.rotate(Math.atan2(dy, dx));
  context.setLineDash([]);
  context.beginPath();
  if (style === 'oval') {
    context.ellipse(-length / 2, 0, length / 2, half, 0, 0, 2 * Math.PI);
  } else {
    context.moveTo(-length, -half);
    if (style === 'diamond') {
      context.moveTo(-length / 2, -half);
      context.lineTo(0, 0);
      context.lineTo(-length / 2, half);
      context.lineTo(-length, 0);
    } else {
      context.lineTo(0, 0);
      context.lineTo(-length, half);
      if (style === 'stealth') context.lineTo(-length * .65, 0);
    }
  }
  if (style === 'open') {
    context.stroke();
  } else {
    context.closePath();
    context.fill();
  }
  context.restore();
}
