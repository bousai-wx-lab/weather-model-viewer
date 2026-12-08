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

function paintStroke(context, { segments, closed }, line, preview) {
  if (!segments.length) return;
  context.save();
  context.globalAlpha = preview ? .6 : 1;
  context.strokeStyle = line.color;
  context.lineWidth = line.width;
  context.lineCap = context.lineJoin = 'round';
  context.setLineDash(DASHES[line.pattern].map((length) => length * line.width));
  context.beginPath();
  context.moveTo(...segments[0][0]);
  for (const [, first, second, end] of segments) context.bezierCurveTo(...first, ...second, ...end);
  if (closed) context.closePath();
  context.stroke();
  context.restore();
}

function paintVertices(context, geometry, selected) {
  context.save();
  context.lineWidth = 1.5;
  context.strokeStyle = '#fff';
  geometry.pixels.forEach(([x, y], index) => {
    const size = selected === index ? 11 : 8;
    context.fillStyle = selected === index ? '#90e4df' : '#131921';
    context.fillRect(x - size / 2, y - size / 2, size, size);
    context.strokeRect(x - size / 2, y - size / 2, size, size);
  });
  if (selected >= 0) {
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

export function createCurveEditor(panel, menu, changed) {
  const byId = (id) => panel.querySelector('#curve-' + id);
  const select = byId('select');
  const vertices = byId('vertices');
  const color = byId('color');
  const width = byId('width');
  const pattern = byId('pattern');
  const edit = byId('edit');
  const pointType = byId('point-type');
  const menuActions = [...menu.querySelectorAll('[data-curve-action]')];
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
  let menuPoint;

  function stateFor(owner) {
    if (!states.has(owner)) {
      states.set(owner, { lines: [], draft: null, selected: null, vertex: -1, editing: false, addingVertex: false,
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
    finish.disabled = state.draft ? state.draft.points.length < 2 : !state.editing;
    edit.disabled = !state.selected || Boolean(state.draft) || state.editing;
    cancel.disabled = !state.draft;
    insert.disabled = !state.editing;
    insert.setAttribute('aria-pressed', String(state.addingVertex));
    removeLine.disabled = !state.selected || Boolean(state.draft);
    removePoint.disabled = state.vertex < 0 || !(state.draft || state.editing) ||
      (!state.draft && line.points.length <= (line.closed ? 3 : 2));
    select.replaceChildren(new Option('曲線を選択', ''), ...state.lines.map(({ number }) => new Option('曲線 ' + number, number)));
    select.disabled = Boolean(state.draft) || !state.lines.length;
    select.value = state.selected && !state.draft ? String(state.selected.number) : '';
    vertices.replaceChildren(new Option('頂点を選択', '-1'),
      ...(line?.points ?? []).map((_, index) => new Option('頂点 ' + (index + 1), index)));
    vertices.disabled = !(state.draft || state.editing) || !line?.points.length;
    vertices.value = String(state.vertex);
    pointType.disabled = !state.editing || state.vertex < 0;
    pointType.value = line?.handles[state.vertex]?.type ?? 'aligned';
    const message = state.draft ? 'クリックで点を置き、終点でダブルクリック。始点を押すと閉じます。'
      : state.addingVertex ? '曲線上を押すと頂点が追加されます。'
      : state.editing ? '黒い頂点を移動し、白いハンドルで曲がり方を調整します。'
      : state.selected ? '「頂点の編集」で、この曲線の頂点を表示します。'
      : '曲線を追加するか、地図上の曲線を選択します。';
    if (status.textContent !== message) status.textContent = message;
    map.draw();
  }

  function selectLine(state, line, editing = false) {
    state.selected = line;
    state.editing = editing;
    state.vertex = -1;
    state.addingVertex = false;
    update(state);
  }

  function newLine(state) {
    state.draft = { ...state.lineStyle, points: [], handles: [], closed: false };
    state.editing = false;
    state.vertex = -1;
    state.addingVertex = false;
    state.preview = null;
    update(state);
  }

  function finishLine(state, closed = false) {
    if (!state.draft) {
      if (state.editing) selectLine(state, state.selected);
      return;
    }
    if (state.draft.points.length < 2) return;
    const line = { ...state.draft, closed, number: state.nextNumber++ };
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
    const { points, handles } = target(state);
    points.splice(state.vertex, 1);
    handles.splice(state.vertex, 1);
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
    if (menu.matches(':popover-open')) menu.hidePopover();
    opened = false;
    panel.hidden = true;
    map.draw();
    changed(opened);
  }

  function lineAt(owner, point, radius = 12) {
    return stateFor(owner).lines.findLast((line) => nearestOnCurve(projectCurve(owner, line).segments,
      point, Math.max(radius, line.width / 2 + 5)));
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

  function selectPoint(owner, point, event) {
    const state = stateFor(owner);
    const pixel = owner.pixel(point);
    if (state.draft) {
      const { points, handles } = state.draft;
      if (points.length >= 3 && distance(owner.pixel(points[0]), pixel) <= 9) {
        finishLine(state, true);
        return;
      }
      if (!points.length || distance(owner.pixel(points.at(-1)), pixel) >= 5) {
        points.push(point);
        handles.push(null);
        state.vertex = points.length - 1;
      }
      state.preview = null;
      update(state);
      return;
    }
    if (state.addingVertex || state.editing && (event?.ctrlKey || event?.metaKey)) {
      insertVertex(owner, state, pixel);
      return;
    }
    const line = lineAt(owner, pixel, event?.pointerType === 'touch' ? 18 : 12);
    if (line === state.selected && state.editing) return;
    selectLine(state, line ?? null);
  }

  function doubleSelect(owner) {
    if (!active(owner)) return false;
    const state = stateFor(owner);
    if (!state.draft) return false;
    finishLine(state);
    return true;
  }

  function contextMenu(owner, position, event) {
    if (!active(owner) || stateFor(owner).draft) return false;
    const line = lineAt(owner, position);
    if (!line) return false;
    const state = stateFor(owner);
    if (line !== state.selected) selectLine(state, line);
    menuPoint = position;
    const vertex = state.editing ? nearestVertex(projectCurve(owner, line).pixels, position, 9) : -1;
    if (vertex >= 0) {
      state.vertex = vertex;
      update(state);
    }
    for (const button of menuActions) {
      const { curveAction } = button.dataset;
      button.hidden = state.editing ? curveAction === 'edit' || (curveAction === 'remove' && vertex < 0) ||
        (curveAction === 'insert' && vertex >= 0) : curveAction !== 'edit';
      button.disabled = curveAction === 'remove' && removePoint.disabled;
    }
    menu.style.left = Math.max(5, Math.min(event.clientX, window.innerWidth - 164)) + 'px';
    menu.style.top = Math.max(5, Math.min(event.clientY, window.innerHeight - 80)) + 'px';
    menu.showPopover();
    menuActions.find((button) => !button.hidden && !button.disabled)?.focus({ preventScroll: true });
    return true;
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
    const line = state.selected;
    if (!line || state.draft || state.addingVertex) return null;
    const geometry = projectCurve(owner, line);
    const radius = event.pointerType === 'touch' ? 20 : 10;
    const offset = (target, original) => target.map((value, axis) => value + original[axis] - position[axis]);
    if (!state.editing) {
      if (!nearestOnCurve(geometry.segments, position, radius)) return null;
      const original = line.points;
      return {
        move(pixel) {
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
    if (state.vertex >= 0) {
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
            const type = movement.altKey ? 'corner' : movement.shiftKey ? 'smooth' :
              movement.ctrlKey ? 'aligned' : old?.type ?? 'aligned';
            const adjusted = { ...handles };
            adjustHandle(adjusted, side, offset(pixel, start), pixels[vertex], type);
            line.handles[vertex] = { ...handleOffsets(owner, line.points[vertex], adjusted), type };
            pointType.value = type;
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
    if (event.ctrlKey || event.metaKey) {
      removeVertex(state);
      return { move() {}, end() {} };
    }
    const original = line.points[index];
    return {
      move(pixel) {
        line.points[index] = owner.coordinates(offset(pixel, pixels[index]));
        owner.draw();
      },
      end(commit) {
        if (!commit) line.points[index] = original;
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
      if (!state.draft && state.selected && !state.editing) removeCurve(state);
      else removeVertex(state);
      return true;
    }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const offset = offsets[event.key];
    const point = (state.draft || state.editing) && target(state)?.points[state.vertex];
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
    } else if (state.editing) {
      finishLine(state);
    } else {
      close();
      map.canvas.focus({ preventScroll: true });
    }
    return true;
  }

  function paint(owner, context) {
    const state = states.get(owner);
    if (!state) return;
    let selected;
    for (const line of state.lines) {
      const geometry = projectCurve(owner, line);
      paintStroke(context, geometry, line, false);
      if (line === state.selected) selected = geometry;
    }
    if (!active(owner)) return;
    if (state.draft) {
      const { points } = state.draft;
      const preview = state.preview && points.length;
      const closes = preview && points.length >= 3 && distance(owner.pixel(points[0]), owner.pixel(state.preview)) <= 9;
      const geometry = projectCurve(owner, state.draft, preview && !closes ? [...points, state.preview] : points, closes);
      paintStroke(context, geometry, state.draft, Boolean(preview));
      paintVertices(context, { ...geometry, pixels: geometry.pixels.slice(0, points.length) }, -1);
    } else if (state.editing && selected) {
      paintVertices(context, selected, state.vertex);
    }
  }

  const focusMap = () => map.canvas.focus({ preventScroll: true });
  function editVertices() {
    const state = stateFor(map);
    if (state.selected && !state.draft && !state.editing) selectLine(state, state.selected, true);
    if (menu.matches(':popover-open')) menu.hidePopover();
    focusMap();
  }

  function removeCurve(state) {
    state.lines = state.lines.filter((line) => line !== state.selected);
    selectLine(state, null);
  }

  edit.addEventListener('click', editVertices);
  menu.addEventListener('click', (event) => {
    const action = event.target.dataset.curveAction;
    if (!action) return;
    const state = stateFor(map);
    if (action === 'edit') {
      editVertices();
      return;
    }
    if (action === 'insert') insertVertex(map, state, menuPoint);
    if (action === 'remove') removeVertex(state);
    if (action === 'finish') finishLine(state);
    menu.hidePopover();
    focusMap();
  });
  pointType.addEventListener('change', () => {
    const state = stateFor(map);
    const { selected: line, vertex } = state;
    const geometry = projectCurve(map, line);
    const handles = handlesAt(geometry, vertex);
    const type = pointType.value;
    const side = handles.out ? 'out' : 'in';
    adjustHandle(handles, side, handles[side], geometry.pixels[vertex], type);
    line.handles[vertex] = { ...handleOffsets(map, line.points[vertex], handles), type };
    map.draw();
  });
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
    removeCurve(state);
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

  return { close, contextMenu, doubleSelect, escape, key, paint, pointDrag, preview, selectPoint, setMap, toggle,
    get opened() { return opened; } };
}
