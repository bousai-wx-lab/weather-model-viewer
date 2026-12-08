import { ARROWHEADS, BLOCK_ARROWS, blockArrowPaths, blockArrowHandles, moveArrowHandle, drawArrowhead }
  from './draw-arrows.js?v=draw-symbols-arrows';

const DEFAULT_LINE = { color: '#ff3737', width: 4, pattern: 'solid' };
const DASHES = { solid: [], dashed: [3, 2], dotted: [.1, 2.3] };
const SHAPE_NAMES = { ellipse: '楕円', rectangle: '四角' };
const RESIZE_AXES = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
const RESIZE_CURSORS = ['nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize',
  'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize'];
const COLD = { color: '#00b8ed', side: 1, triangle: true };
const WARM = { color: '#ff3737', side: -1, triangle: false };
const OCCLUDED = '#e63de9';
const FRONTS = {
  cold: [COLD],
  warm: [WARM],
  occluded: [{ ...WARM, color: OCCLUDED }, { ...COLD, color: OCCLUDED, side: -1 }],
  stationary: [WARM, COLD],
};
const AXIS_COLORS = { trough: '#ef2323', ridge: '#2563eb' };
const WEATHER_MARKS = { sun: '☀️', cloud: '☁️', rain: '☂️', thunder: '⚡️', snow: '❄️', fog: '🌫️' };
const DEFAULT_ARROW = { startStyle: 'none', startWidth: 'medium', startLength: 'medium',
  endStyle: 'triangle', endWidth: 'medium', endLength: 'medium', repeatSpacing: 34, repeatSize: 10 };
const ARROW_SIZES = { small: '小', medium: '中', large: '大' };

function pixelBox(first, last) {
  return { min: first.map((value, axis) => Math.min(value, last[axis])),
    max: first.map((value, axis) => Math.max(value, last[axis])) };
}

function shapeBox(owner, shape) {
  return pixelBox(...shape.corners.map((point) => owner.pixel(point)));
}

function boxCenter(box) {
  return box.min.map((value, axis) => (value + box.max[axis]) / 2);
}

function resizeHandles(box) {
  const center = boxCenter(box);
  return RESIZE_AXES.map((axes) => axes.map((direction, axis) =>
    direction < 0 ? box.min[axis] : direction > 0 ? box.max[axis] : center[axis]));
}

function dragBox(anchor, end, { ratio, fromCenter, axes = [1, 1], original } = {}) {
  const delta = end.map((value, axis) => value - anchor[axis]);
  if (ratio) {
    const width = Math.max(Math.abs(delta[0]), Math.abs(delta[1]) * ratio);
    delta[0] = (Math.sign(delta[0]) || axes[0]) * width;
    delta[1] = (Math.sign(delta[1]) || axes[1]) * width / ratio;
  }
  const first = [], last = [];
  for (let axis = 0; axis < 2; axis += 1) {
    if (axes[axis] === 0) {
      first.push(original.min[axis]);
      last.push(original.max[axis]);
      continue;
    }
    const length = original && Math.abs(delta[axis]) < 3 ? (Math.sign(delta[axis]) || axes[axis]) * 3 : delta[axis];
    first.push(anchor[axis] - (fromCenter ? length : 0));
    last.push(anchor[axis] + length);
  }
  return pixelBox(first, last);
}

function hitsShape(box, shape, point, radius) {
  if (BLOCK_ARROWS[shape.shape]) {
    const frame = blockFrame(box, shape);
    const [x, y] = frame.local(point);
    return x >= -radius && x <= frame.width + radius && y >= -radius && y <= frame.height + radius;
  }
  const center = boxCenter(box);
  const [x, y] = point.map((value, axis) => (value - center[axis]) / ((box.max[axis] - box.min[axis]) / 2 + radius));
  return shape.shape === 'ellipse' ? x * x + y * y <= 1 : Math.abs(x) <= 1 && Math.abs(y) <= 1;
}

function blockFrame(box, shape) {
  const [width, height] = box.max.map((value, axis) => value - box.min[axis]);
  const [cx, cy] = boxCenter(box);
  const angle = (shape.rotation || 0) * Math.PI / 180;
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const signX = shape.flipX ? -1 : 1, signY = shape.flipY ? -1 : 1;
  return {
    width, height, cx, cy, angle, signX, signY,
    world([x, y]) {
      const dx = (x - width / 2) * signX, dy = (y - height / 2) * signY;
      return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
    },
    local([x, y]) {
      const dx = x - cx, dy = y - cy;
      return [width / 2 + (dx * cos + dy * sin) * signX, height / 2 + (-dx * sin + dy * cos) * signY];
    },
  };
}

const fixedArrowLine = (line) => line?.arrow === 'straight' || line?.arrow === 'elbow';

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function nearestVertex(points, target, radius) {
  let nearest = -1;
  let bestDistance = radius;
  points.forEach((point, index) => {
    const gap = distance(point, target);
    if (gap > bestDistance) return;
    bestDistance = gap;
    nearest = index;
  });
  return nearest;
}

function curveSegments(points, closed, controls = []) {
  const count = points.length;
  return Array.from({ length: closed ? count : Math.max(0, count - 1) }, (_, index) => {
    const next = (index + 1) % count;
    const start = points[index];
    const end = points[next];
    const before = points[index - 1] ?? (closed ? points.at(-1) : start);
    const after = points[next + 1] ?? (closed ? points[0] : end);
    const length = distance(start, end);
    // Limit automatic control lengths on unevenly spaced vertices.
    const first = Math.min(1 / 6, length / (3 * Math.max(1, distance(before, end))));
    const second = Math.min(1 / 6, length / (3 * Math.max(1, distance(start, after))));
    return [start, controls[index]?.out ?? start.map((value, axis) => value + first * (end[axis] - before[axis])),
      controls[next]?.in ?? end.map((value, axis) => value - second * (after[axis] - start[axis])), end];
  });
}

function projectCurve(owner, line, points = line.points, closed = line.closed) {
  const pixels = points.map((point) => owner.pixel(point));
  if (fixedArrowLine(line) && pixels.length >= 2) {
    const [first, last] = pixels;
    const middleX = (first[0] + last[0]) / 2;
    const route = line.arrow === 'elbow'
      ? [first, [middleX, first[1]], [middleX, last[1]], last] : [first, last];
    const segments = route.slice(1).map((next, i) => [route[i], route[i], next, next]);
    return { pixels, segments, closed: false };
  }
  const controls = line.handles.map((handles, index) => handles && Object.fromEntries(
    Object.entries(handles).filter(([side]) => side === 'in' || side === 'out').map(([side, offset]) =>
      [side, owner.pixel(points[index].map((value, axis) => value + offset[axis]))])));
  return { pixels, segments: curveSegments(pixels, closed, controls), closed };
}

function handlesAt(geometry, index) {
  const incoming = geometry.segments[index - 1] ?? (geometry.closed && index === 0 ? geometry.segments.at(-1) : null);
  return { in: incoming?.[2], out: geometry.segments[index]?.[1] };
}

function handleOffsets(owner, anchor, handles) {
  return Object.fromEntries(Object.entries(handles).filter(([, point]) => point).map(([side, point]) =>
    [side, owner.coordinates(point).map((value, axis) => value - anchor[axis])]));
}

function splitCurve(segment, t) {
  const lerp = (start, end) => start.map((v, i) => v + (end[i] - v) * t);
  const [a, b, c, d] = segment;
  const ab = lerp(a, b), bc = lerp(b, c), cd = lerp(c, d);
  const incoming = lerp(ab, bc), outgoing = lerp(bc, cd);
  return { point: lerp(incoming, outgoing), incoming, outgoing, from: ab, to: cd };
}

function pointOnSegment([a, b, c, d], t) {
  const s = 1 - t;
  return a.map((v, i) => s ** 3 * v + 3 * s * s * t * b[i] + 3 * s * t * t * c[i] + t ** 3 * d[i]);
}

function nearestOnCurve(segments, target, radius) {
  let hit;
  let bestDistance = radius;
  segments.forEach((segment, index) => {
    const [start, a, b, end] = segment;
    if ([0, 1].some((axis) => target[axis] < Math.min(start[axis], a[axis], b[axis], end[axis]) - radius ||
        target[axis] > Math.max(start[axis], a[axis], b[axis], end[axis]) + radius)) return;
    const steps = Math.min(40, Math.max(8, Math.ceil((distance(start, a) + distance(a, b) + distance(b, end)) / 8)));
    let previous = start;
    for (let step = 1; step <= steps; step += 1) {
      const current = pointOnSegment(segment, step / steps);
      const [dx, dy] = [current[0] - previous[0], current[1] - previous[1]];
      const lengthSquared = dx * dx + dy * dy;
      const fraction = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
        ((target[0] - previous[0]) * dx + (target[1] - previous[1]) * dy) / lengthSquared));
      const projected = [previous[0] + fraction * dx, previous[1] + fraction * dy];
      const gap = distance(projected, target);
      if (gap <= bestDistance) {
        hit = { index, t: (step - 1 + fraction) / steps };
        bestDistance = gap;
      }
      previous = current;
    }
  });
  return hit;
}

function traceCurve(context, { segments, closed }) {
  context.beginPath();
  context.moveTo(...segments[0][0]);
  for (const [, first, second, end] of segments) context.bezierCurveTo(...first, ...second, ...end);
  if (closed) context.closePath();
}

function sampleCurve(segments) {
  let previous = segments[0][0];
  let length = 0;
  const samples = [{ point: previous, length }];
  for (const segment of segments) {
    const [a, b, c, d] = segment;
    const steps = Math.min(256, Math.max(8, Math.ceil((distance(a, b) + distance(b, c) + distance(c, d)) / 5)));
    for (let step = 1; step <= steps; step += 1) {
      const point = pointOnSegment(segment, step / steps);
      const advance = distance(previous, point);
      if (!advance) continue;
      length += advance;
      samples.push({ point, length });
      previous = point;
    }
  }
  return samples;
}

function sampleAlong(samples) {
  let at = 1;
  return (along) => {
    while (samples[at].length < along) at += 1;
    const before = samples[at - 1];
    const after = samples[at];
    const [dx, dy] = after.point.map((value, axis) => value - before.point[axis]);
    const fraction = (along - before.length) / (after.length - before.length);
    return { x: before.point[0] + dx * fraction, y: before.point[1] + dy * fraction, dx, dy };
  };
}

function paintAxis(context, geometry, line) {
  const samples = sampleCurve(geometry.segments);
  const length = samples.at(-1).length;
  if (!length) return;
  context.strokeStyle = AXIS_COLORS[line.axis];
  if (line.axis === 'trough') {
    const gap = Math.max(5, line.width * 1.2);
    for (const side of [-1, 1]) {
      context.beginPath();
      for (let index = 0; index < samples.length; index += 1) {
        const { point } = samples[index];
        const previous = samples[Math.max(0, index - 1)].point;
        const next = samples[Math.min(samples.length - 1, index + 1)].point;
        const [dx, dy] = next.map((value, axis) => value - previous[axis]);
        const normal = Math.hypot(dx, dy) || 1;
        const px = point[0] - side * dy * gap / normal;
        const py = point[1] + side * dx * gap / normal;
        if (index === 0) context.moveTo(px, py);
        else context.lineTo(px, py);
      }
      context.stroke();
    }
    return;
  }
  const at = sampleAlong(samples);
  let side = 1;
  context.lineJoin = 'miter';
  context.beginPath();
  context.moveTo(...samples[0].point);
  for (let along = 14; along < length; along += 14) {
    const { x, y, dx, dy } = at(along);
    const offset = side * 6 / Math.hypot(dx, dy);
    context.lineTo(x - dy * offset, y + dx * offset);
    side *= -1;
  }
  context.lineTo(...samples.at(-1).point);
  context.stroke();
}

function paintFront(context, geometry, line) {
  const symbols = FRONTS[line.front];
  const samples = sampleCurve(geometry.segments);
  const length = samples.at(-1).length;
  if (!length) return;
  const count = Math.max(1, Math.round(length / Math.max(23, line.width * 7)));
  const spacing = length / count;
  const stationary = line.front === 'stationary';
  context.lineCap = 'butt';
  if (stationary) context.setLineDash([spacing, spacing]);
  traceCurve(context, geometry);
  context.strokeStyle = symbols[0].color;
  context.stroke();
  if (stationary) {
    context.strokeStyle = symbols[1].color;
    context.lineDashOffset = spacing;
    context.stroke();
  }
  if (length < 8) return;

  const size = Math.min(5 + line.width, spacing * .37);
  const at = sampleAlong(samples);
  for (let index = 0; index < count; index += 1) {
    const { x, y, dx, dy } = at(spacing * (index + .5));
    const mark = symbols[index % symbols.length];
    let side = mark.side;
    if (line.front === 'cold') {
      // Choose the lower map side, independent of the direction in which the line was drawn.
      // On a vertical tangent, keep the symbol on the right instead.
      const vertical = Math.abs(dx) <= Math.abs(dy) * 1e-6;
      side = (vertical ? dy > 0 : dx < 0) ? -1 : 1;
    }
    context.save();
    context.translate(x, y);
    context.rotate(Math.atan2(dy, dx));
    context.scale(1, side * (line.flipped ? -1 : 1));
    context.fillStyle = mark.color;
    context.beginPath();
    if (mark.triangle) {
      context.moveTo(-size, 0);
      context.lineTo(size, 0);
      context.lineTo(0, size * 1.18);
    } else {
      context.arc(0, 0, size, 0, Math.PI);
    }
    context.closePath();
    context.fill();
    context.restore();
  }
}

function paintStroke(context, geometry, line, preview) {
  if (!geometry.segments.length) return;
  context.save();
  context.globalAlpha = preview ? .6 : 1;
  context.strokeStyle = line.color;
  context.lineWidth = line.width;
  context.lineCap = context.lineJoin = 'round';
  if (line.arrow) {
    paintArrowLine(context, geometry, line);
  } else if (line.axis) {
    paintAxis(context, geometry, line);
  } else if (line.front) {
    paintFront(context, geometry, line);
  } else {
    context.setLineDash(DASHES[line.pattern].map((length) => length * line.width));
    traceCurve(context, geometry);
    context.stroke();
  }
  context.restore();
}

function paintArrowLine(context, geometry, line) {
  const samples = sampleCurve(geometry.segments);
  const length = samples.at(-1).length;
  if (!length) return;
  const at = sampleAlong(samples);
  const repeat = line.arrow === 'repeat';
  const marks = [];
  if (repeat) {
    for (let distance = Math.min(line.repeatSpacing, length); distance < length; distance += line.repeatSpacing) {
      marks.push(at(distance));
    }
    marks.push(at(length));
  }
  const strokePath = (color, width) => {
    context.strokeStyle = context.fillStyle = color;
    context.lineWidth = width;
    context.setLineDash(DASHES[line.pattern].map((dash) => dash * line.width));
    traceCurve(context, geometry);
    context.stroke();
    for (const { x, y, dx, dy } of marks) {
      drawArrowhead(context, x, y, dx, dy, width, 'open', 'medium', 'medium', line.repeatSize);
    }
  };
  if (repeat) strokePath('#ffffff', line.width + 3);
  strokePath(line.color, line.width);
  if (repeat) return;
  const first = at(0);
  const last = at(length);
  drawArrowhead(context, first.x, first.y, -first.dx, -first.dy, line.width, line.startStyle, line.startLength, line.startWidth);
  drawArrowhead(context, last.x, last.y, last.dx, last.dy, line.width, line.endStyle, line.endLength, line.endWidth);
}

function stampBox(owner, stamp) {
  const [x, y] = owner.pixel(stamp.point);
  const half = stamp.size / 2 + 4;
  return pixelBox([x - half, y - half], [x + half, y + half]);
}

function paintStamp(owner, context, stamp) {
  const [x, y] = owner.pixel(stamp.point);
  context.save();
  context.font = stamp.size + 'px "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(WEATHER_MARKS[stamp.stamp], x, y);
  context.restore();
}

function paintShape(context, box, shape, preview) {
  const [x, y] = box.min;
  const [width, height] = box.max.map((value, axis) => value - box.min[axis]);
  if (!width || !height) return;
  if (BLOCK_ARROWS[shape.shape]) {
    const { cx, cy, angle, signX, signY } = blockFrame(box, shape);
    context.save();
    context.translate(cx, cy);
    context.rotate(angle);
    context.scale(signX, signY);
    context.translate(-width / 2, -height / 2);
    context.strokeStyle = shape.color;
    context.lineWidth = shape.width;
    context.lineJoin = 'round';
    context.setLineDash(DASHES[shape.pattern].map((dash) => dash * shape.width));
    for (const { path, fill, stroke } of blockArrowPaths(shape.shape, width, height, shape.adjustments)) {
      if (shape.fill && fill !== 'none') {
        context.fillStyle = fill === 'darkenLess' ? '#141b25' : shape.fillColor;
        context.globalAlpha = fill === 'darkenLess' ? .18 : .35;
        context.fill(path);
      }
      if (stroke) {
        context.globalAlpha = preview ? .6 : 1;
        context.stroke(path);
      }
    }
    context.restore();
    return;
  }
  context.save();
  context.beginPath();
  if (shape.shape === 'ellipse') context.ellipse(x + width / 2, y + height / 2, width / 2, height / 2, 0, 0, 2 * Math.PI);
  else context.rect(x, y, width, height);
  if (shape.fill) {
    context.fillStyle = shape.fillColor;
    context.globalAlpha = .25;
    context.fill();
  }
  context.globalAlpha = preview ? .6 : 1;
  context.strokeStyle = shape.color;
  context.lineWidth = shape.width;
  context.setLineDash(DASHES[shape.pattern].map((length) => length * shape.width));
  context.stroke();
  context.restore();
}

function paintShapeSelection(context, box, adjustable = [], resizable = true) {
  const [x, y] = box.min;
  context.save();
  context.strokeStyle = '#90e4df';
  context.lineWidth = 1;
  context.setLineDash([4, 3]);
  context.strokeRect(x, y, box.max[0] - x, box.max[1] - y);
  context.setLineDash([]);
  context.fillStyle = '#131921';
  context.strokeStyle = '#fff';
  if (resizable) {
    for (const [hx, hy] of resizeHandles(box)) {
      context.fillRect(hx - 3.5, hy - 3.5, 7, 7);
      context.strokeRect(hx - 3.5, hy - 3.5, 7, 7);
    }
  }
  context.fillStyle = '#ffe08a';
  for (const [hx, hy] of adjustable) {
    context.beginPath();
    context.arc(hx, hy, 4.5, 0, 2 * Math.PI);
    context.fill();
  }
  context.restore();
}

function paintVertices(context, geometry, selected, controls = true) {
  context.save();
  context.lineWidth = 1.5;
  context.strokeStyle = '#fff';
  geometry.pixels.forEach(([x, y], index) => {
    const size = selected === index ? 11 : 8;
    context.fillStyle = selected === index ? '#90e4df' : '#131921';
    context.fillRect(x - size / 2, y - size / 2, size, size);
    context.strokeRect(x - size / 2, y - size / 2, size, size);
  });
  if (selected >= 0 && controls) {
    const [x, y] = geometry.pixels[selected];
    for (const point of Object.values(handlesAt(geometry, selected))) {
      if (!point || distance(point, [x, y]) < 2) continue;
      const [px, py] = point;
      context.strokeStyle = '#90e4df';
      context.beginPath();
      context.moveTo(x, y);
      context.lineTo(px, py);
      context.stroke();
      context.fillStyle = '#fff';
      context.fillRect(px - 4, py - 4, 8, 8);
      context.strokeStyle = '#131921';
      context.strokeRect(px - 4, py - 4, 8, 8);
    }
  }
  context.restore();
}

function paintSelection(context, { segments }, line) {
  const min = [...segments[0][0]];
  const max = [...min];
  for (const segment of segments) {
    for (let step = 1; step <= 16; step += 1) {
      const [x, y] = pointOnSegment(segment, step / 16);
      min[0] = Math.min(min[0], x);
      min[1] = Math.min(min[1], y);
      max[0] = Math.max(max[0], x);
      max[1] = Math.max(max[1], y);
    }
  }
  let padding = line.width / 2 + 5;
  if (line.front) padding = 13 + line.width;
  if (line.arrow === 'repeat') padding += line.repeatSize * .55 + 3;
  else if (line.arrow) padding = Math.max(4, line.width * 1.4) * 1.5 + 6;
  context.save();
  context.strokeStyle = '#90e4df';
  context.lineWidth = 1.5;
  context.shadowColor = '#131921';
  context.shadowBlur = 3;
  context.setLineDash([4, 3]);
  context.strokeRect(min[0] - padding, min[1] - padding, max[0] - min[0] + padding * 2, max[1] - min[1] + padding * 2);
  context.restore();
}

export function createCurveEditor(panel, menu, changed) {
  const byId = (id) => panel.querySelector('#curve-' + id);
  const style = byId('style');
  const color = byId('color');
  const width = byId('width');
  const pattern = byId('pattern');
  const fillControls = byId('fill-controls');
  const fill = byId('fill');
  const fillColor = byId('fill-color');
  const actions = byId('actions');
  const pointType = byId('point-type');
  const toolbarPointType = byId('toolbar-point-type');
  const pointTypes = [pointType, toolbarPointType].filter(Boolean);
  const menuActions = [...menu.querySelectorAll('[data-curve-action]')];
  const toolbarActions = [...panel.querySelectorAll('[data-draw-action]')];
  const selectTool = byId('select');
  const add = byId('new');
  const shapeButtons = [...panel.querySelectorAll('[data-draw-shape]')];
  const front = byId('front');
  const frontMenu = byId('front-menu');
  const toolMenus = [frontMenu, byId('axis-menu'), byId('weather-menu'), byId('arrow-menu')].filter(Boolean);
  const toolButtons = [front, byId('axis'), byId('weather'), byId('arrow')].filter(Boolean);
  const blockSelect = byId('block-arrow');
  const arrowStyle = byId('arrow-style');
  const repeatStyle = byId('repeat-style');
  const blockStyle = byId('block-style');
  const stampStyle = byId('stamp-style');
  const optionFields = [...panel.querySelectorAll('[data-arrow-option]')];
  const blockFlips = [...panel.querySelectorAll('[data-block-flip]')];
  const finish = byId('finish');
  const cancel = byId('cancel');
  const status = byId('status');
  const states = new WeakMap();
  let map;
  let opened = false;
  let menuPoint;

  function stateFor(owner) {
    if (!states.has(owner)) {
      states.set(owner, { drawings: [], draft: null, selected: null, vertex: -1, editing: false, addingVertex: false,
        preview: null, shapeTool: null, shapePreview: null, stampTool: null, lineStyle: { ...DEFAULT_LINE } });
    }
    return states.get(owner);
  }

  const target = (state) => state.draft ?? state.selected;
  const active = (owner) => opened && owner === map;

  function canRemoveVertex(state) {
    const line = target(state);
    return state.vertex >= 0 && Boolean(line?.points) && !fixedArrowLine(line) &&
      (Boolean(state.draft) || state.editing && line.points.length > (line.closed ? 3 : 2));
  }

  function closeMenu() {
    if (menu.matches(':popover-open')) menu.hidePopover();
    for (const popup of toolMenus) if (popup.matches(':popover-open')) popup.hidePopover();
    menuPoint = undefined;
  }

  function updateActions(buttons, state, position) {
    const line = state.selected;
    const onVertex = state.editing && state.vertex >= 0;
    for (const button of buttons) {
      const action = button.dataset.curveAction ?? button.dataset.drawAction;
      button.hidden = !line || (action === 'edit' && (state.editing || Boolean(line.shape || line.stamp))) ||
        (action === 'insert' && (!state.editing || fixedArrowLine(line) || onVertex && Boolean(position))) ||
        (action === 'remove' && (!onVertex || fixedArrowLine(line))) || (action === 'flip' && !line.front);
      button.disabled = action === 'remove' && !canRemoveVertex(state);
      if (action === 'insert') button.textContent = position ? 'ここに頂点を追加' : '頂点を追加';
      if (action === 'delete' && line) {
        const label = (line.stamp ? '天気マーク' : line.shape ? '図形' : line.front ? '前線' : '線') + 'を削除';
        if (button.dataset.curveAction) button.textContent = label;
        else button.setAttribute('aria-label', label);
      }
    }
  }

  function update(state = stateFor(map)) {
    const line = target(state);
    if (line && !line.stamp) {
      color.value = line.color;
      width.value = String(line.width);
      pattern.value = line.pattern;
    }
    if (line?.shape && fillControls) {
      fill.checked = line.fill;
      fillColor.value = line.fillColor;
      fillColor.disabled = !line.fill;
    }
    style.hidden = !line || Boolean(line.stamp);
    color.closest('label').hidden = pattern.closest('label').hidden = Boolean(line?.front || line?.axis);
    if (fillControls) fillControls.hidden = !line?.shape;
    if (arrowStyle) arrowStyle.hidden = !line?.arrow || line.arrow === 'repeat';
    if (repeatStyle) repeatStyle.hidden = line?.arrow !== 'repeat';
    if (blockStyle) blockStyle.hidden = !BLOCK_ARROWS[line?.shape];
    if (stampStyle) stampStyle.hidden = !line?.stamp;
    for (const input of optionFields) {
      const value = line?.[input.dataset.arrowOption];
      if (value !== undefined) input.value = value;
    }
    for (const button of blockFlips) button.setAttribute('aria-pressed', String(Boolean(line?.[button.dataset.blockFlip])));
    add.hidden = false;
    add.setAttribute('aria-pressed', String(Boolean(state.draft && !state.draft.front && !state.draft.axis && !state.draft.arrow)));
    if (selectTool) {
      selectTool.hidden = false;
      selectTool.setAttribute('aria-pressed', String(!state.draft && !state.shapeTool && !state.stampTool));
    }
    for (const button of toolButtons) button.hidden = false;
    for (const button of shapeButtons) {
      button.hidden = false;
      button.setAttribute('aria-pressed', String(state.shapeTool === button.dataset.drawShape));
    }
    finish.hidden = !state.draft && !state.editing;
    finish.textContent = state.editing ? '編集を終了' : '確定';
    finish.disabled = Boolean(state.draft && state.draft.points.length < 2);
    cancel.hidden = !state.draft && !state.shapeTool && !state.stampTool;
    if (actions) actions.hidden = !state.selected;
    for (const input of pointTypes) input.value = line?.handles?.[state.vertex]?.type ?? 'aligned';
    if (toolbarPointType) toolbarPointType.closest('label').hidden = !state.editing || state.vertex < 0 || fixedArrowLine(line);
    updateActions(toolbarActions, state);
    const message = fixedArrowLine(state.draft) ? '始点と終点をクリック。'
      : state.draft ? 'クリックで点を置き、終点でダブルクリックまたは「確定」。'
      : state.stampTool ? '地図上をクリックして天気マークを置きます。'
      : BLOCK_ARROWS[state.shapeTool] ? BLOCK_ARROWS[state.shapeTool].label + 'をドラッグで描きます。'
      : state.shapeTool ? SHAPE_NAMES[state.shapeTool] + 'をドラッグで作図。Shiftで真円・正方形。'
      : state.addingVertex ? '曲線上を押すと頂点が追加されます。'
      : state.editing ? '頂点をドラッグして移動します。'
      : state.selected?.stamp ? 'ドラッグで移動。大きさは作図バーで変えられます。'
      : state.selected?.shape ? 'ドラッグで移動し、枠のハンドルで拡大・縮小。'
      : state.selected ? '作図バーで編集・削除。Deleteキーでも削除できます。'
      : '地図上の図形や線をクリックすると選べます。';
    if (status.textContent !== message) status.textContent = message;
    updateCursor(map, state);
    map.draw();
  }

  function selectDrawing(state, line, editing = false) {
    state.selected = line;
    state.shapeTool = state.shapePreview = state.stampTool = null;
    state.editing = editing;
    state.vertex = -1;
    state.addingVertex = false;
    update(state);
  }

  function newLine(state, extra = {}) {
    closeMenu();
    keepDraft(state);
    state.selected = null;
    state.draft = { ...state.lineStyle, ...extra, points: [], handles: [], closed: false };
    state.shapeTool = state.shapePreview = state.stampTool = null;
    state.editing = false;
    state.vertex = -1;
    state.addingVertex = false;
    state.preview = null;
    update(state);
  }

  function keepDraft(state, closed = false) {
    const line = state.draft;
    state.draft = state.preview = null;
    if (!line || line.points.length < 2) return null;
    line.closed = closed;
    state.drawings.push(line);
    return line;
  }

  function finishLine(state, closed = false) {
    if (!state.draft) {
      if (state.editing) selectDrawing(state, null);
      return;
    }
    if (state.draft.points.length < 2) return;
    const line = keepDraft(state, closed);
    selectDrawing(state, line.front || line.axis || line.arrow ? line : null);
  }

  function cancelLine(state) {
    state.draft = state.preview = state.shapeTool = state.shapePreview = state.stampTool = null;
    state.vertex = -1;
    update(state);
  }

  function removeVertex(state) {
    if (!canRemoveVertex(state)) return;
    const { points, handles } = target(state);
    points.splice(state.vertex, 1);
    handles.splice(state.vertex, 1);
    state.vertex = Math.min(state.vertex, points.length - 1);
    update(state);
  }

  function setMap(owner) {
    if (!opened || owner === map) return;
    closeMenu();
    const previousMap = map;
    const previous = stateFor(previousMap);
    previous.preview = previous.shapePreview = null;
    previous.addingVertex = false;
    map = owner;
    updateCursor(previousMap, previous);
    previousMap.draw();
    update();
  }

  function open(owner) {
    map = owner;
    opened = true;
    panel.hidden = false;
    changed(opened);
  }

  function toggle(owner) {
    if (opened) close();
    else {
      open(owner);
      update();
      focusMap();
    }
  }

  function close() {
    if (!opened) return;
    const state = stateFor(map);
    state.draft = state.preview = state.selected = state.shapeTool = state.shapePreview = state.stampTool = null;
    state.editing = false;
    state.vertex = -1;
    state.addingVertex = false;
    closeMenu();
    opened = false;
    panel.hidden = true;
    updateCursor(map, state);
    map.draw();
    changed(opened);
  }

  function drawingAt(owner, point, radius = 12) {
    return states.get(owner)?.drawings.findLast((line) => {
      if (line.stamp) return distance(owner.pixel(line.point), point) < line.size / 2 + 5;
      if (line.shape) return hitsShape(shapeBox(owner, line), line, point, Math.max(4, radius / 3));
      return nearestOnCurve(projectCurve(owner, line).segments, point, Math.max(radius, line.width / 2 + 5));
    });
  }

  function updateCursor(owner, state) {
    const hover = state.hoverPixel;
    const editing = state.editing || state.addingVertex;
    const hit = hover && !state.draft && !editing && drawingAt(owner, hover);
    const handle = active(owner) && hover && state.selected?.shape
      ? nearestVertex(resizeHandles(shapeBox(owner, state.selected)), hover, 9) : -1;
    let cursor = '';
    if (active(owner)) {
      if (state.shapeTool || state.stampTool) cursor = 'crosshair';
      else if (handle >= 0) cursor = RESIZE_CURSORS[handle];
      else if (hit?.shape || hit?.stamp) cursor = 'move';
    }
    owner.canvas.style.cursor = cursor;
    owner.canvas.classList.toggle('curve-selectable', Boolean(hit));
  }

  function insertVertex(owner, state, pixel) {
    const line = state.selected;
    const geometry = projectCurve(owner, line);
    const hit = nearestOnCurve(geometry.segments, pixel, Math.max(16, line.width / 2 + 6));
    if (!hit) return;
    const split = splitCurve(geometry.segments[hit.index], hit.t);
    if (nearestVertex(geometry.pixels, split.point, 6) !== -1) return;
    const from = hit.index;
    const to = (from + 1) % line.points.length;
    const point = owner.coordinates(split.point);
    const store = (index, side, value) => {
      const handles = { ...handlesAt(geometry, index), [side]: value };
      line.handles[index] = { ...line.handles[index], ...handleOffsets(owner, line.points[index], handles) };
    };
    store(from, 'out', split.from);
    store(to, 'in', split.to);
    line.points.splice(from + 1, 0, point);
    line.handles.splice(from + 1, 0, handleOffsets(owner, point, { in: split.incoming, out: split.outgoing }));
    state.vertex = from + 1;
    state.addingVertex = false;
    update(state);
  }

  function storeBox(owner, shape, box) {
    shape.corners = [owner.coordinates(box.min), owner.coordinates(box.max)];
  }

  function createShape(owner, state, position) {
    const shape = { ...state.lineStyle, shape: state.shapeTool, fill: Boolean(BLOCK_ARROWS[state.shapeTool]),
      fillColor: state.lineStyle.color, rotation: 0,
      corners: [owner.coordinates(position), owner.coordinates(position)] };
    state.shapePreview = shape;
    let dragged = false;
    return {
      move(pixel, event) {
        if (state.shapePreview !== shape) return;
        dragged ||= distance(position, pixel) >= 5;
        storeBox(owner, shape, dragBox(position, pixel, {
          ratio: event.shiftKey ? 1 : undefined,
          fromCenter: event.altKey || event.ctrlKey,
        }));
        owner.draw();
      },
      end(commit) {
        if (state.shapePreview !== shape) return;
        state.shapePreview = null;
        if (commit) {
          if (!dragged) storeBox(owner, shape, pixelBox(position, [position[0] + 84, position[1] + 56]));
          const box = shapeBox(owner, shape);
          if (box.max.every((value, axis) => value - box.min[axis] >= 3)) {
            state.drawings.push(shape);
            selectDrawing(state, shape);
            return;
          }
        }
        update(state);
      },
    };
  }

  function dragShape(owner, state, position, shape, handle) {
    if (state.selected !== shape) selectDrawing(state, shape);
    const original = shape.corners;
    const box = shapeBox(owner, shape);
    const center = boxCenter(box);
    const start = resizeHandles(box)[handle];
    const axes = RESIZE_AXES[handle];
    return {
      move(pixel, event) {
        const offset = pixel.map((value, axis) => value - position[axis]);
        if (handle < 0) {
          storeBox(owner, shape, pixelBox(box.min.map((value, axis) => value + offset[axis]),
            box.max.map((value, axis) => value + offset[axis])));
        } else {
          const fromCenter = event.altKey || event.ctrlKey;
          const anchor = axes.map((direction, axis) => fromCenter || direction === 0
            ? center[axis] : direction > 0 ? box.min[axis] : box.max[axis]);
          const ratio = event.shiftKey && axes.every(Boolean)
            ? (box.max[0] - box.min[0]) / (box.max[1] - box.min[1]) : undefined;
          storeBox(owner, shape, dragBox(anchor, start.map((value, axis) => value + offset[axis]),
            { ratio, axes, fromCenter, original: box }));
        }
        owner.draw();
      },
      end(commit) {
        if (!commit) shape.corners = original;
        owner.draw();
      },
    };
  }

  function dragStamp(owner, state, position, stamp) {
    if (state.selected !== stamp) selectDrawing(state, stamp);
    const original = stamp.point;
    const center = owner.pixel(original);
    return {
      move(pixel) {
        stamp.point = owner.coordinates(pixel.map((value, axis) => value - position[axis] + center[axis]));
        owner.draw();
      },
      end(commit) {
        if (!commit) stamp.point = original;
        owner.draw();
      },
    };
  }

  function arrowAdjustmentDrag(owner, line, position, radius) {
    if (!BLOCK_ARROWS[line?.shape]) return null;
    const frame = blockFrame(shapeBox(owner, line), line);
    const handles = blockArrowHandles(line.shape, frame.width, frame.height, line.adjustments);
    const index = nearestVertex(handles.map(({ point }) => frame.world(point)), position, radius);
    if (index < 0) return null;
    const original = line.adjustments;
    const start = frame.local(position);
    const anchor = handles[index].point;
    return {
      move(pixel) {
        const value = frame.local(pixel).map((coordinate, axis) => coordinate + anchor[axis] - start[axis]);
        line.adjustments = moveArrowHandle(line.shape, frame.width, frame.height, original, index, value);
        owner.draw();
      },
      end(commit) {
        if (!commit) line.adjustments = original;
        owner.draw();
      },
    };
  }

  function selectPoint(owner, point, event) {
    const pixel = owner.pixel(point);
    const radius = event?.pointerType === 'touch' ? 18 : 12;
    if (!opened) {
      const state = states.get(owner);
      if (state?.draft) return false;
      const line = drawingAt(owner, pixel, radius);
      if (!line) return false;
      open(owner);
      selectDrawing(state, line);
      focusMap();
      return true;
    }
    setMap(owner);
    const state = stateFor(owner);
    if (state.stampTool) {
      const stamp = { stamp: state.stampTool, point, size: 32 };
      state.drawings.push(stamp);
      selectDrawing(state, stamp);
      return true;
    }
    if (state.shapeTool) {
      createShape(owner, state, pixel).end(true);
      return true;
    }
    if (state.draft) {
      const { points, handles } = state.draft;
      if (!state.draft.arrow && points.length >= 3 && distance(owner.pixel(points[0]), pixel) <= 9) {
        finishLine(state, true);
        return true;
      }
      if (!points.length || distance(owner.pixel(points.at(-1)), pixel) >= 5) {
        points.push(point);
        handles.push(null);
        state.vertex = points.length - 1;
      }
      if (fixedArrowLine(state.draft) && points.length === 2) {
        finishLine(state);
        return true;
      }
      state.preview = null;
      update(state);
      return true;
    }
    if (state.addingVertex || state.editing && (event?.ctrlKey || event?.metaKey)) {
      insertVertex(owner, state, pixel);
      return true;
    }
    const line = drawingAt(owner, pixel, radius);
    if (line !== state.selected) selectDrawing(state, line ?? null);
    if (line) focusMap();
    return true;
  }

  function doubleSelect(owner) {
    if (!active(owner)) return false;
    const state = stateFor(owner);
    if (!state.draft) return Boolean(state.selected?.shape || state.selected?.stamp || fixedArrowLine(state.selected));
    finishLine(state);
    return true;
  }

  function contextMenu(owner, position, event) {
    const state = states.get(owner);
    if (state?.draft || state?.shapeTool || state?.stampTool) return false;
    const line = drawingAt(owner, position);
    if (!line) return false;
    if (!opened) {
      open(owner);
      selectDrawing(state, line);
    } else {
      setMap(owner);
      if (line !== state.selected) selectDrawing(state, line);
    }
    const vertex = state.editing ? nearestVertex(projectCurve(owner, line).pixels, position, 9) : -1;
    if (state.editing) {
      state.vertex = vertex;
      update(state);
    }
    showMenu(state, event.clientX, event.clientY, position);
    return true;
  }

  function showPopoverAt(popup, x, y) {
    popup.style.left = '0px';
    popup.style.top = '0px';
    popup.showPopover();
    popup.style.left = Math.max(5, Math.min(x, window.innerWidth - popup.offsetWidth - 5)) + 'px';
    popup.style.top = Math.max(5, Math.min(y, window.innerHeight - popup.offsetHeight - 5)) + 'px';
  }

  function showMenu(state, x, y, position) {
    const onVertex = state.editing && state.vertex >= 0;
    menuPoint = onVertex ? undefined : position;
    updateActions(menuActions, state, position);
    pointType.closest('label').hidden = !onVertex || fixedArrowLine(state.selected);
    showPopoverAt(menu, x, y);
    menuActions.find((button) => !button.hidden && !button.disabled)?.focus({ preventScroll: true });
  }

  function adjustHandle(handles, side, position, anchor, type) {
    handles[side] = position;
    const opposite = side === 'in' ? 'out' : 'in';
    const length = distance(position, anchor);
    if (type === 'corner' || !handles[opposite] || !length) return;
    const oppositeLength = type === 'smooth' ? length : distance(handles[opposite], anchor);
    handles[opposite] = anchor.map((value, axis) => value + (value - position[axis]) * oppositeLength / length);
  }

  function pointDrag(owner, position, event) {
    const state = stateFor(owner);
    const radius = event.pointerType === 'touch' ? 20 : 10;
    if (state.shapeTool) return createShape(owner, state, position);
    if (state.draft || state.addingVertex || state.stampTool) return null;
    const line = state.selected;
    if (!state.editing) {
      const adjustment = arrowAdjustmentDrag(owner, line, position, radius);
      if (adjustment) return adjustment;
      const handle = line?.shape ? nearestVertex(resizeHandles(shapeBox(owner, line)), position, radius) : -1;
      if (handle >= 0) return dragShape(owner, state, position, line, handle);
      const drawing = drawingAt(owner, position, radius);
      if (drawing?.shape) return dragShape(owner, state, position, drawing, -1);
      if (drawing?.stamp) return dragStamp(owner, state, position, drawing);
      if (drawing && drawing !== line) return null;
    }
    if (!line?.points) return null;
    const geometry = projectCurve(owner, line);
    const offset = (target, original) => target.map((value, axis) => value + original[axis] - position[axis]);
    if (!state.editing) {
      if (!nearestOnCurve(geometry.segments, position, radius)) return null;
      const original = line.points;
      return {
        move(pixel) {
          if (distance(pixel, position) < 1 && line.points === original) return;
          line.points = geometry.pixels.map((point) => owner.coordinates(offset(pixel, point)));
          owner.draw();
        },
        end(commit) {
          if (!commit) line.points = original;
          owner.draw();
        },
      };
    }
    const { pixels } = geometry;
    const index = nearestVertex(pixels, position, radius);
    if (state.vertex >= 0 && !fixedArrowLine(line)) {
      const handles = handlesAt(geometry, state.vertex);
      const sides = Object.keys(handles).filter((side) => handles[side] && distance(handles[side], pixels[state.vertex]) >= 2);
      const at = nearestVertex(sides.map((side) => handles[side]), position, radius);
      if (at >= 0 && (index < 0 || distance(handles[sides[at]], position) < distance(pixels[index], position))) {
        const vertex = state.vertex;
        const side = sides[at];
        const start = handles[side];
        const old = line.handles[vertex];
        return {
          move(pixel, movement) {
            if (distance(pixel, position) < 1 && line.handles[vertex] === old) return;
            const type = movement.altKey ? 'corner' : movement.shiftKey ? 'smooth' :
              movement.ctrlKey ? 'aligned' : old?.type ?? 'aligned';
            const adjusted = { ...handles };
            adjustHandle(adjusted, side, offset(pixel, start), pixels[vertex], type);
            line.handles[vertex] = { ...handleOffsets(owner, line.points[vertex], adjusted), type };
            for (const input of pointTypes) input.value = type;
            owner.draw();
          },
          end(commit) {
            if (!commit) line.handles[vertex] = old;
            update(state);
          },
        };
      }
    }
    if (index === -1) return null;
    state.vertex = index;
    update(state);
    if (!fixedArrowLine(line) && (event.ctrlKey || event.metaKey)) {
      removeVertex(state);
      return { move() {}, end() {} };
    }
    const original = line.points[index];
    return {
      move(pixel) {
        if (distance(pixel, position) < 1 && line.points[index] === original) return;
        line.points[index] = owner.coordinates(offset(pixel, pixels[index]));
        owner.draw();
      },
      end(commit) {
        if (!commit) line.points[index] = original;
        owner.draw();
      },
    };
  }

  function hover(owner, point, pixel) {
    const state = states.get(owner);
    if (!state) return;
    state.hoverPixel = pixel;
    updateCursor(owner, state);
    if (!active(owner) || !state.draft?.points.length || state.preview === point) return;
    state.preview = point;
    owner.draw();
  }

  function key(owner, event) {
    if (!active(owner)) return false;
    const state = stateFor(owner);
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (!state.draft && state.selected && !state.editing) removeDrawing(state);
      else if (canRemoveVertex(state)) removeVertex(state);
      else return false;
      return true;
    }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const offset = offsets[event.key];
    if (!offset || event.altKey || event.ctrlKey || event.metaKey) return false;
    const size = event.shiftKey ? 12 : 3;
    const translate = (pixel) => pixel.map((value, i) => value + offset[i] * size);
    if (state.selected?.stamp) {
      state.selected.point = owner.coordinates(translate(owner.pixel(state.selected.point)));
    } else if (state.selected?.shape) {
      const box = shapeBox(owner, state.selected);
      storeBox(owner, state.selected, pixelBox(translate(box.min), translate(box.max)));
    } else {
      const point = (state.draft || state.editing) && target(state)?.points[state.vertex];
      if (!point) return false;
      target(state).points[state.vertex] = owner.coordinates(translate(owner.pixel(point)));
    }
    owner.draw();
    return true;
  }

  function escape() {
    if (!opened) return false;
    const state = stateFor(map);
    if (menu.matches(':popover-open') || toolMenus.some((popup) => popup.matches(':popover-open'))) closeMenu();
    else if (state.draft || state.shapeTool || state.stampTool) cancelLine(state);
    else if (state.addingVertex) {
      state.addingVertex = false;
      update(state);
    } else if (state.selected) selectDrawing(state, null);
    else close();
    focusMap();
    return true;
  }

  function paint(owner, context) {
    const state = states.get(owner);
    if (!state) return;
    let selected;
    for (const line of state.drawings) {
      if (line.stamp) {
        paintStamp(owner, context, line);
        if (line === state.selected) selected = stampBox(owner, line);
        continue;
      }
      const geometry = line.shape ? shapeBox(owner, line) : projectCurve(owner, line);
      if (line.shape) paintShape(context, geometry, line, false);
      else paintStroke(context, geometry, line, false);
      if (line === state.selected) selected = geometry;
    }
    if (!active(owner)) return;
    if (state.shapePreview) {
      paintShape(context, shapeBox(owner, state.shapePreview), state.shapePreview, true);
    } else if (state.draft) {
      const { points } = state.draft;
      const preview = state.preview && points.length;
      const closes = preview && points.length >= 3 && distance(owner.pixel(points[0]), owner.pixel(state.preview)) <= 9;
      const geometry = projectCurve(owner, state.draft, preview && !closes ? [...points, state.preview] : points, closes);
      paintStroke(context, geometry, state.draft, Boolean(preview));
      paintVertices(context, { ...geometry, pixels: geometry.pixels.slice(0, points.length) }, -1);
    } else if (selected && state.selected.stamp) {
      paintShapeSelection(context, selected, [], false);
    } else if (selected && state.selected.shape) {
      let adjustable = [];
      if (BLOCK_ARROWS[state.selected.shape]) {
        const shape = state.selected;
        const frame = blockFrame(selected, shape);
        adjustable = blockArrowHandles(shape.shape, frame.width, frame.height, shape.adjustments)
          .map(({ point }) => frame.world(point));
      }
      paintShapeSelection(context, selected, adjustable);
    } else if (state.editing && selected) {
      paintVertices(context, selected, state.vertex, !fixedArrowLine(state.selected));
    } else if (selected) {
      paintSelection(context, selected, state.selected);
    }
  }

  const focusMap = () => map.canvas.focus({ preventScroll: true });
  function removeDrawing(state) {
    state.drawings = state.drawings.filter((line) => line !== state.selected);
    selectDrawing(state, null);
  }

  actions?.addEventListener('click', () => {
    if (menu.matches(':popover-open')) {
      closeMenu();
      return;
    }
    const rect = actions.getBoundingClientRect();
    showMenu(stateFor(map), rect.left, rect.bottom + 4);
  });
  menu.addEventListener('toggle', () => actions?.setAttribute('aria-expanded', String(menu.matches(':popover-open'))));

  function performAction(action, position) {
    const state = stateFor(map);
    if (!state.selected) return;
    if (action === 'edit') selectDrawing(state, state.selected, true);
    if (action === 'delete') removeDrawing(state);
    if (action === 'flip' && state.selected.front) {
      state.selected.flipped = !state.selected.flipped;
      map.draw();
    }
    if (action === 'insert') {
      if (position) insertVertex(map, state, position);
      else {
        state.addingVertex = true;
        update(state);
      }
    }
    if (action === 'remove') removeVertex(state);
    closeMenu();
    focusMap();
  }

  menu.addEventListener('click', (event) => {
    const action = event.target.dataset.curveAction;
    if (action) performAction(action, menuPoint);
  });
  for (const button of toolbarActions) {
    button.addEventListener('click', () => performAction(button.dataset.drawAction));
  }
  for (const input of pointTypes) {
    input.addEventListener('change', () => {
      const state = stateFor(map);
      const { selected: line, vertex } = state;
      if (!state.editing || vertex < 0) return;
      const geometry = projectCurve(map, line);
      const handles = handlesAt(geometry, vertex);
      const type = input.value;
      const side = handles.out ? 'out' : 'in';
      adjustHandle(handles, side, handles[side], geometry.pixels[vertex], type);
      line.handles[vertex] = { ...handleOffsets(map, line.points[vertex], handles), type };
      update(state);
    });
  }
  selectTool?.addEventListener('click', () => {
    const state = stateFor(map);
    closeMenu();
    keepDraft(state);
    selectDrawing(state, null);
    focusMap();
  });
  add.addEventListener('click', () => { newLine(stateFor(map)); focusMap(); });

  function drawFront(type) {
    if (!FRONTS[type]) return;
    newLine(stateFor(map), { front: type });
    focusMap();
  }

  function bindToolMenu(button, popup, choose) {
    if (!button || !popup) return;
    button.addEventListener('click', () => {
      if (popup.matches(':popover-open')) {
        closeMenu();
        return;
      }
      closeMenu();
      const rect = button.getBoundingClientRect();
      showPopoverAt(popup, rect.left, rect.bottom + 4);
      popup.querySelector('button')?.focus({ preventScroll: true });
    });
    popup.addEventListener('toggle', () => button.setAttribute('aria-expanded', String(popup.matches(':popover-open'))));
    popup.addEventListener('click', (event) => choose(event.target.dataset));
  }

  if (frontMenu) bindToolMenu(front, frontMenu, ({ drawFront: type }) => drawFront(type));
  else {
    front?.addEventListener('change', () => {
      drawFront(front.value);
      front.value = '';
    });
  }

  bindToolMenu(byId('axis'), byId('axis-menu'), ({ drawAxis }) => {
    if (!AXIS_COLORS[drawAxis]) return;
    newLine(stateFor(map), { axis: drawAxis });
    focusMap();
  });
  bindToolMenu(byId('weather'), byId('weather-menu'), ({ drawStamp }) => {
    if (!WEATHER_MARKS[drawStamp]) return;
    const state = stateFor(map);
    closeMenu();
    keepDraft(state);
    selectDrawing(state, null);
    state.stampTool = drawStamp;
    update(state);
    focusMap();
  });
  bindToolMenu(byId('arrow'), byId('arrow-menu'), ({ drawArrow }) => {
    if (!drawArrow) return;
    newLine(stateFor(map), { ...DEFAULT_ARROW, arrow: drawArrow });
    focusMap();
  });
  if (blockSelect) {
    const groups = new Map();
    for (const [value, { group, label }] of Object.entries(BLOCK_ARROWS)) {
      if (!groups.has(group)) {
        const options = document.createElement('optgroup');
        options.label = group;
        groups.set(group, options);
        blockSelect.append(options);
      }
      groups.get(group).append(new Option(label, value));
    }
    blockSelect.addEventListener('change', () => {
      const type = blockSelect.value;
      blockSelect.value = '';
      if (BLOCK_ARROWS[type]) armShape(stateFor(map), type);
    });
  }

  function armShape(state, shape) {
    closeMenu();
    keepDraft(state);
    state.selected = state.shapePreview = state.stampTool = null;
    state.editing = state.addingVertex = false;
    state.vertex = -1;
    state.shapeTool = shape;
    update(state);
    focusMap();
  }
  for (const button of shapeButtons) {
    button.addEventListener('click', () => {
      const state = stateFor(map);
      const shape = state.shapeTool === button.dataset.drawShape ? null : button.dataset.drawShape;
      armShape(state, shape);
    });
  }
  for (const input of optionFields) {
    const key = input.dataset.arrowOption;
    if (input.tagName === 'SELECT') {
      const choices = key.endsWith('Style') ? ARROWHEADS : ARROW_SIZES;
      input.replaceChildren(...Object.entries(choices).map(([value, label]) => new Option(label, value)));
    }
    input.addEventListener('change', () => {
      const state = stateFor(map);
      const line = target(state);
      if (!line || line[key] === undefined) return;
      if (input.type === 'number') {
        const value = input.valueAsNumber;
        if (Number.isFinite(value)) line[key] = Math.max(Number(input.min), Math.min(Number(input.max), Math.round(value)));
      } else {
        line[key] = input.value;
      }
      update(state);
    });
  }
  for (const button of blockFlips) {
    button.addEventListener('click', () => {
      const state = stateFor(map);
      if (!BLOCK_ARROWS[state.selected?.shape]) return;
      const direction = button.dataset.blockFlip;
      state.selected[direction] = !state.selected[direction];
      update(state);
      focusMap();
    });
  }
  fill?.addEventListener('change', () => {
    const state = stateFor(map);
    if (!state.selected?.shape) return;
    state.selected.fill = fill.checked;
    update(state);
  });
  fillColor?.addEventListener('input', () => {
    const state = stateFor(map);
    if (!state.selected?.shape) return;
    state.selected.fillColor = fillColor.value;
    map.draw();
  });
  finish.addEventListener('click', () => { finishLine(stateFor(map)); focusMap(); });
  cancel.addEventListener('click', () => { cancelLine(stateFor(map)); focusMap(); });
  byId('close').addEventListener('click', () => { close(); focusMap(); });
  for (const [input, field] of [[color, 'color'], [width, 'width'], [pattern, 'pattern']]) {
    input.addEventListener('input', () => {
      const state = stateFor(map);
      const line = target(state);
      const value = field === 'width' ? Number(input.value) : input.value;
      line[field] = state.lineStyle[field] = value;
      map.draw();
    });
  }

  return { close, contextMenu, doubleSelect, escape, hover, key, paint, pointDrag, selectPoint, setMap, toggle,
    get opened() { return opened; } };
}
