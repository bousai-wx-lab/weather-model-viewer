const DEFAULT_LINE = { color: '#ff3737', width: 4, pattern: 'solid' };
const DASHES = { solid: [], dashed: [3, 2], dotted: [.1, 2.3] };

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

function curveSegments(points) {
  return points.slice(1).map((end, index) => {
    const start = points[index];
    const before = points[index - 1] ?? start;
    const after = points[index + 2] ?? end;
    const length = distance(start, end);
    // Limit control lengths on unevenly spaced vertices.
    const first = Math.min(1 / 6, length / (3 * Math.max(1, distance(before, end))));
    const second = Math.min(1 / 6, length / (3 * Math.max(1, distance(start, after))));
    return [start, start.map((value, axis) => value + first * (end[axis] - before[axis])),
      end.map((value, axis) => value - second * (after[axis] - start[axis])), end];
  });
}

function pointOnSegment([a, b, c, d], t) {
  const s = 1 - t;
  return a.map((v, i) => s ** 3 * v + 3 * s * s * t * b[i] + 3 * s * t * t * c[i] + t ** 3 * d[i]);
}

function nearestOnCurve(points, target, radius) {
  let hit;
  let bestDistance = radius;
  curveSegments(points).forEach((segment, index) => {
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
        hit = { index: index + 1, point: projected };
        bestDistance = gap;
      }
      previous = current;
    }
  });
  return hit;
}

function paintStroke(context, points, line, preview) {
  if (points.length < 2) return;
  context.save();
  context.globalAlpha = preview ? .6 : 1;
  context.strokeStyle = line.color;
  context.lineWidth = line.width;
  context.lineCap = context.lineJoin = 'round';
  context.setLineDash(DASHES[line.pattern].map((length) => length * line.width));
  context.beginPath();
  context.moveTo(...points[0]);
  for (const [, first, second, end] of curveSegments(points)) {
    context.bezierCurveTo(...first, ...second, ...end);
  }
  context.stroke();
  context.restore();
}

function paintVertices(context, points, selected) {
  context.save();
  context.lineWidth = 1.5;
  context.strokeStyle = '#fff';
  points.forEach(([x, y], index) => {
    const size = selected === index ? 11 : 8;
    context.fillStyle = selected === index ? '#90e4df' : '#131921';
    context.fillRect(x - size / 2, y - size / 2, size, size);
    context.strokeRect(x - size / 2, y - size / 2, size, size);
  });
  context.restore();
}

export function createCurveEditor(panel, changed) {
  const byId = (id) => panel.querySelector('#curve-' + id);
  const select = byId('select');
  const vertices = byId('vertices');
  const color = byId('color');
  const width = byId('width');
  const pattern = byId('pattern');
  const add = byId('new');
  const finish = byId('finish');
  const cancel = byId('cancel');
  const insert = byId('insert');
  const removePoint = byId('remove-point');
  const removeLine = byId('remove-line');
  const status = byId('status');
  const states = new WeakMap();
  let map;
  let opened = false;

  function stateFor(owner) {
    if (!states.has(owner)) {
      states.set(owner, { lines: [], draft: null, selected: null, vertex: -1, addingVertex: false,
        preview: null, nextNumber: 1, lineStyle: { ...DEFAULT_LINE } });
    }
    return states.get(owner);
  }

  const target = (state) => state.draft ?? state.selected;
  const active = (owner) => opened && owner === map;

  function update(state = stateFor(map)) {
    const line = target(state);
    if (line) {
      color.value = line.color;
      width.value = String(line.width);
      pattern.value = line.pattern;
    }
    for (const input of [color, width, pattern]) input.disabled = !line;
    add.disabled = Boolean(state.draft);
    finish.disabled = (state.draft?.points.length ?? 0) < 2;
    cancel.disabled = !state.draft;
    insert.disabled = !state.selected || Boolean(state.draft);
    insert.setAttribute('aria-pressed', String(state.addingVertex));
    removeLine.disabled = !state.selected || Boolean(state.draft);
    removePoint.disabled = state.vertex < 0 || !line || (!state.draft && line.points.length <= 2);
    select.replaceChildren(new Option('曲線を選択', ''), ...state.lines.map(({ number }) => new Option('曲線 ' + number, number)));
    select.disabled = Boolean(state.draft) || !state.lines.length;
    select.value = state.selected && !state.draft ? String(state.selected.number) : '';
    vertices.replaceChildren(new Option('頂点を選択', '-1'),
      ...(line?.points ?? []).map((_, index) => new Option('頂点 ' + (index + 1), index)));
    vertices.disabled = !line?.points.length;
    vertices.value = String(state.vertex);
    const message = state.draft ? '地図を押して頂点を置き、ダブルクリックまたは「確定」で仕上げます。'
      : state.addingVertex ? '曲線上を押すと頂点が追加されます。'
      : state.selected ? '頂点をドラッグして曲線を調整できます。'
      : '曲線を追加するか、地図上の曲線を選択します。';
    if (status.textContent !== message) status.textContent = message;
    map.draw();
  }

  function selectLine(state, line) {
    state.selected = line;
    state.vertex = -1;
    state.addingVertex = false;
    update(state);
  }

  function newLine(state) {
    state.draft = { ...state.lineStyle, points: [] };
    state.vertex = -1;
    state.addingVertex = false;
    state.preview = null;
    update(state);
  }

  function finishLine(state) {
    if (!state.draft || state.draft.points.length < 2) return;
    const line = { ...state.draft, number: state.nextNumber++ };
    state.lines.push(line);
    state.draft = state.preview = null;
    selectLine(state, line);
  }

  function cancelLine(state) {
    state.draft = state.preview = null;
    state.vertex = -1;
    update(state);
  }

  function removeVertex(state) {
    if (removePoint.disabled) return;
    const points = target(state).points;
    points.splice(state.vertex, 1);
    state.vertex = Math.min(state.vertex, points.length - 1);
    update(state);
  }

  function setMap(owner) {
    if (!opened || owner === map) return;
    const previous = stateFor(map);
    previous.preview = null;
    previous.addingVertex = false;
    map.draw();
    map = owner;
    update();
  }

  function toggle(owner) {
    if (opened) {
      close();
      return;
    }
    map = owner;
    opened = true;
    panel.hidden = false;
    const state = stateFor(map);
    if (!state.draft && !state.lines.length) newLine(state);
    else update(state);
    changed(opened);
    map.canvas.focus({ preventScroll: true });
  }

  function close() {
    if (!opened) return;
    const state = stateFor(map);
    state.preview = null;
    state.addingVertex = false;
    opened = false;
    panel.hidden = true;
    map.draw();
    changed(opened);
  }

  function selectPoint(owner, point) {
    const state = stateFor(owner);
    const pixel = owner.pixel(point);
    if (state.draft) {
      const points = state.draft.points;
      if (!points.length || distance(owner.pixel(points.at(-1)), pixel) >= 5) {
        points.push(point);
        state.vertex = points.length - 1;
      }
      state.preview = null;
      update(state);
      return;
    }
    if (state.addingVertex) {
      const points = state.selected.points;
      const pixels = points.map((p) => owner.pixel(p));
      const hit = nearestOnCurve(pixels, pixel, Math.max(16, state.selected.width / 2 + 6));
      if (hit && nearestVertex(pixels, hit.point, 6) === -1) {
        points.splice(hit.index, 0, owner.coordinates(hit.point));
        state.vertex = hit.index;
        state.addingVertex = false;
        update(state);
      }
      return;
    }
    const line = state.lines.findLast((candidate) => nearestOnCurve(candidate.points.map((p) => owner.pixel(p)),
      pixel, Math.max(12, candidate.width / 2 + 5)));
    selectLine(state, line ?? null);
  }

  function doubleSelect(owner) {
    if (!active(owner)) return false;
    const state = stateFor(owner);
    if (!state.draft) return false;
    finishLine(state);
    return true;
  }

  function pointDrag(owner, position, pointerType) {
    const state = stateFor(owner);
    const line = target(state);
    if (!line || state.addingVertex) return null;
    const points = line.points;
    const index = nearestVertex(points.map((point) => owner.pixel(point)), position, pointerType === 'touch' ? 20 : 10);
    if (index === -1) return null;
    state.vertex = index;
    const original = points[index];
    const start = owner.pixel(original);
    const move = ([x, y]) => {
      points[index] = owner.coordinates([x + start[0] - position[0], y + start[1] - position[1]]);
      owner.draw();
    };
    update(state);
    return {
      move,
      end(commit) {
        if (!commit) points[index] = original;
        owner.draw();
      },
    };
  }

  function preview(owner, point) {
    if (!active(owner)) return;
    const state = stateFor(owner);
    if (!state.draft?.points.length || state.preview === point) return;
    state.preview = point;
    owner.draw();
  }

  function key(owner, event) {
    if (!active(owner)) return false;
    const state = stateFor(owner);
    if (event.key === 'Delete' || event.key === 'Backspace') {
      removeVertex(state);
      return true;
    }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const offset = offsets[event.key];
    const point = target(state)?.points[state.vertex];
    if (!offset || !point || event.altKey || event.ctrlKey || event.metaKey) return false;
    const size = event.shiftKey ? 12 : 3;
    target(state).points[state.vertex] = owner.coordinates(owner.pixel(point).map((value, i) => value + offset[i] * size));
    owner.draw();
    return true;
  }

  function escape() {
    if (!opened) return false;
    const state = stateFor(map);
    if (state.draft) cancelLine(state);
    else if (state.addingVertex) {
      state.addingVertex = false;
      update(state);
    } else {
      close();
      map.canvas.focus({ preventScroll: true });
    }
    return true;
  }

  function paint(owner, context) {
    const state = states.get(owner);
    if (!state) return;
    const project = (line) => line.points.map((point) => owner.pixel(point));
    for (const line of state.lines) paintStroke(context, project(line), line, false);
    if (!active(owner)) return;
    const current = target(state);
    if (!current) return;
    const points = project(current);
    if (state.draft) {
      if (state.preview && points.length) paintStroke(context, [...points, owner.pixel(state.preview)], current, true);
      else paintStroke(context, points, current, false);
    }
    paintVertices(context, points, state.vertex);
  }

  const focusMap = () => map.canvas.focus({ preventScroll: true });
  add.addEventListener('click', () => { newLine(stateFor(map)); focusMap(); });
  finish.addEventListener('click', () => { finishLine(stateFor(map)); focusMap(); });
  cancel.addEventListener('click', () => { cancelLine(stateFor(map)); focusMap(); });
  byId('close').addEventListener('click', () => { close(); focusMap(); });
  insert.addEventListener('click', () => {
    const state = stateFor(map);
    state.addingVertex = !state.addingVertex;
    update(state);
    focusMap();
  });
  removePoint.addEventListener('click', () => { removeVertex(stateFor(map)); focusMap(); });
  removeLine.addEventListener('click', () => {
    const state = stateFor(map);
    state.lines = state.lines.filter((line) => line !== state.selected);
    selectLine(state, state.lines.at(-1) ?? null);
    focusMap();
  });
  select.addEventListener('change', () => {
    const state = stateFor(map);
    selectLine(state, state.lines.find((line) => line.number === Number(select.value)) ?? null);
  });
  vertices.addEventListener('change', () => {
    const state = stateFor(map);
    state.vertex = Number(vertices.value);
    update(state);
    if (state.vertex >= 0) focusMap();
  });
  for (const [input, field] of [[color, 'color'], [width, 'width'], [pattern, 'pattern']]) {
    input.addEventListener('input', () => {
      const state = stateFor(map);
      const line = target(state);
      const value = field === 'width' ? Number(input.value) : input.value;
      line[field] = state.lineStyle[field] = value;
      map.draw();
    });
  }

  return { close, doubleSelect, escape, key, paint, pointDrag, preview, selectPoint, setMap, toggle,
    get opened() { return opened; } };
}
