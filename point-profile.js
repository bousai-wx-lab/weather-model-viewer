import { equivalentPotentialTemperature, fieldAt, reading, snowGrid, windDirection } from './layers.js?v=point-profile';

const HOUR = 3600000;
const elements = {
  temperature: { name: '気温', unit: '℃', digits: 1, surface: ['temperature'], upper: ['upper_temperature'], ground: '地上2 m' },
  rain: { name: '降水量', unit: 'mm', digits: 1, surface: ['rain'], ground: '地上' },
  snow: { name: '降雪量（推定）', unit: 'cm', digits: 1, surface: ['rain', 'temperature'], ground: '地上' },
  wind: { name: '風向・風速', unit: 'm/s', digits: 1, surface: ['u', 'v'], upper: ['u', 'v'], ground: '地上10 m' },
  humidity: { name: '相対湿度', unit: '%', digits: 0, surface: ['humidity'], upper: ['upper_humidity'], ground: '地上2 m' },
  height: { name: '高度', unit: 'm', digits: 0, upper: ['height'] },
  theta_e: { name: '相当温位', unit: 'K', digits: 0, upper: ['upper_temperature', 'upper_humidity'] },
};

function number(value, digits) {
  const factor = 10 ** digits;
  return (Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * factor) / factor).toFixed(digits);
}

function valuesFor(element, { level, fields }, hours) {
  const { digits } = elements[element];
  const snow = element === 'snow' && fields.rain && fields.temperature ? snowGrid(fields.rain, fields.temperature) : null;
  const theta = element === 'theta_e' && fields.upper_temperature && fields.upper_humidity
    ? equivalentPotentialTemperature(level, fields.upper_temperature, fields.upper_humidity) : null;
  return hours.map((hour) => {
    let value;
    let direction;
    if (element === 'wind') {
      const u = fieldAt(fields.u, hour);
      const v = fieldAt(fields.v, hour);
      value = Math.hypot(u, v);
      if (value >= .05) direction = Math.round(windDirection(u, v)) || 360;
    } else if (snow) {
      const estimate = reading('snow', { snow }, { index: hour });
      if (hour > 0 && estimate.label === '-') return { value: 0, label: '-', noSnow: true };
      value = hour === 0 ? NaN : estimate.value;
    } else if (theta) {
      value = theta[hour];
    } else {
      const field = level && (element === 'humidity' || element === 'temperature') ? 'upper_' + element : element;
      value = fieldAt(fields[field], hour, element === 'height' ? 1 : 10);
    }
    if (!Number.isFinite(value)) return null;
    const label = number(value, digits);
    return { value: Number(label), direction, label: element === 'wind'
      ? (direction ? direction + '° / ' : '静穏 / ') + label : label };
  });
}

export function createPointProfile(dialog, archiveModule, formatTime, onClose) {
  const get = (id) => document.getElementById(id);
  const selector = get('profile-element');
  const allLevels = get('profile-all-levels');
  const viewport = get('profile-viewport');
  const table = get('profile-table');
  const chart = get('profile-chart');
  const previous = get('profile-prev');
  const next = get('profile-next');
  const status = get('profile-status');
  const graphNote = get('profile-graph-note');
  let request;
  let session;
  let rows = [];
  let clock;
  let buttons = new Map();
  let active = -1;

  selector.replaceChildren(...Object.entries(elements).map(([key, spec]) => new Option(spec.name + '（' + spec.unit + '）', key)));
  get('profile-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    request?.abort();
    session = undefined;
    onClose();
  });
  selector.addEventListener('change', load);
  allLevels.addEventListener('change', load);
  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  get('profile-retry').addEventListener('click', load);
  new ResizeObserver(() => { if (dialog.open && session) paint(); }).observe(chart);

  function open(context) {
    request?.abort();
    const run = Date.parse(context.run);
    const initialHour = context.hour;
    const hours = Array.from({ length: Math.floor(39 / context.interval) + 1 }, (_, i) => i * context.interval);
    session = { ...context, hours, run, runLabel: context.run, position: hours.reduce((best, hour, i) =>
      Math.abs(hour - initialHour) < Math.abs(hours[best] - initialHour) ? i : best, 0), cache: new Map() };
    get('profile-location').textContent = context.label + ' · 初期値 ' + formatTime(run) + ' JST · ' + context.coordinates;
    if (!dialog.open) dialog.showModal();
    load();
  }

  async function load() {
    if (!session) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    const element = selector.value;
    const spec = elements[element];
    const minLevel = allLevels.checked ? 100 : 300;
    allLevels.disabled = !spec.upper;
    const context = session;
    const cacheKey = [element, spec.upper ? minLevel : 0].join('/');
    const saved = context.cache.get(cacheKey);
    if (saved) {
      setData(saved);
      return;
    }
    status.textContent = '地点データを取得中…';
    get('profile-retry').hidden = true;
    viewport.hidden = chart.hidden = true;
    graphNote.textContent = '';
    previous.disabled = next.disabled = true;
    get('profile-ft').textContent = '';
    try {
      const { pointFields } = await archiveModule();
      const empty = { rows: [], cell: null, failed: false };
      const read = (domain) => spec[domain]
        ? pointFields(context.key, domain, context.runLabel, context.point, spec[domain], minLevel, signal) : empty;
      const [ground, upper] = await Promise.all([read('surface'), read('upper')]);
      if (signal.aborted) return;
      const result = { ground, upper };
      if (!ground.failed && !upper.failed) context.cache.set(cacheKey, result);
      setData(result);
    } catch {
      if (!signal.aborted) {
        status.textContent = '地点データを取得できませんでした。';
        get('profile-retry').hidden = false;
      }
    }
  }

  function setData({ ground, upper }) {
    const element = selector.value;
    const spec = elements[element];
    rows = [...upper.rows].reverse().concat(ground.rows).map((row) =>
      ({ level: row.level, readings: valuesFor(element, row, session.hours) }));
    const has = (list, i) => list.some(({ readings }) => readings[i] !== null);
    const upperRows = rows.filter(({ level }) => level !== null);
    const available = upperRows.some(({ readings }) => readings.some(Boolean)) ? upperRows : rows;
    clock = session.hours.map((_, i) => i).filter((i) => has(available, i));
    if (clock.length && !clock.includes(session.position)) {
      session.position = clock.reduce((nearest, position) =>
        Math.abs(position - session.position) < Math.abs(nearest - session.position) ? position : nearest);
    }
    const failed = ground.failed || upper.failed;
    get('profile-retry').hidden = !failed;
    const cellLabel = ({ cell }, label) => cell ? label + ' ' + cell.coordinates[1].toFixed(3) + '°N ' +
      cell.coordinates[0].toFixed(3) + '°E' : '';
    const sampled = [cellLabel(ground, '地上格子'), cellLabel(upper, '高層格子')].filter(Boolean);
    const notes = clock.length ? sampled : [sampled.length ? '選択した要素の配信値がありません。' : '地点がモデルの表示範囲外です。'];
    if (failed) notes.push('一部のデータを取得できませんでした。');
    status.textContent = notes.join(' · ');
    const columns = session.hours.map((hour, i) => ({ hour, i })).reverse();
    const heading = document.createElement('tr');
    buttons = new Map();
    for (const { hour, i } of columns) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.dataset.column = i;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'FT' + hour;
      const time = document.createElement('small');
      time.textContent = formatTime(session.run + hour * HOUR);
      button.append(time);
      button.addEventListener('click', () => show(i));
      buttons.set(i, button);
      th.append(button);
      heading.append(th);
    }
    heading.append(rowLabel(spec.unit, 'col'));
    const body = rows.map(({ level, readings }) => {
      const row = document.createElement('tr');
      for (const { i } of columns) {
        const td = document.createElement('td');
        td.dataset.column = i;
        const value = readings[i];
        td.textContent = value?.label ?? '—';
        if (value?.noSnow) td.title = '降雪なし';
        row.append(td);
      }
      row.append(rowLabel(level === null ? spec.ground : level + ' hPa', 'row'));
      return row;
    });
    table.tHead.replaceChildren(heading);
    table.tBodies[0].replaceChildren(...body);
    viewport.hidden = chart.hidden = false;
    viewport.scrollLeft = viewport.scrollWidth;
    active = -1;
    show(session.position, false);
  }

  function rowLabel(text, scope) {
    const th = document.createElement('th');
    th.className = 'profile-row-label';
    th.scope = scope;
    th.textContent = text;
    return th;
  }

  function step(direction) {
    const candidates = direction > 0 ? clock : clock.slice().reverse();
    const position = candidates.find((i) => (i - session.position) * direction > 0);
    if (position !== undefined) show(position);
  }

  function show(position, reveal = true) {
    if (position !== active) {
      for (const cell of table.querySelectorAll('[data-column="' + active + '"]')) cell.classList.remove('selected');
      buttons.get(active)?.removeAttribute('aria-current');
      for (const cell of table.querySelectorAll('[data-column="' + position + '"]')) cell.classList.add('selected');
      buttons.get(position)?.setAttribute('aria-current', 'time');
      active = position;
    }
    session.position = position;
    const hour = session.hours[position];
    get('profile-ft').textContent = 'FT' + hour + ' · ' + formatTime(session.run + hour * HOUR) + ' JST';
    previous.disabled = !clock.some((i) => i < position);
    next.disabled = !clock.some((i) => i > position);
    if (reveal) {
      const bounds = viewport.getBoundingClientRect();
      const right = bounds.right - table.tHead.rows[0].lastElementChild.offsetWidth;
      const column = buttons.get(position).getBoundingClientRect();
      if (column.left < bounds.left) viewport.scrollLeft -= bounds.left - column.left;
      else if (column.right > right) viewport.scrollLeft += column.right - right;
    }
    paint();
  }

  function paint() {
    if (chart.hidden) return;
    const { clientWidth: width, clientHeight: height } = chart;
    if (!width || !height) return;
    const ratio = Math.min(2, devicePixelRatio || 1);
    chart.width = Math.round(width * ratio);
    chart.height = Math.round(height * ratio);
    const ctx = chart.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.font = '11px system-ui, sans-serif';
    const spec = elements[selector.value];
    const i = session.position;
    const ground = rows.find(({ level }) => level === null);
    if (spec.upper) pressureChart(ctx, width, height, spec, ground?.readings[i]);
    else surfaceChart(ctx, width, height, spec, ground?.readings ?? []);
  }

  function line(ctx, points, color) {
    ctx.beginPath();
    let connected = false;
    for (const point of points) {
      if (!point) {
        connected = false;
        continue;
      }
      if (connected) ctx.lineTo(...point);
      else ctx.moveTo(...point);
      connected = true;
    }
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function pressureChart(ctx, width, height, spec, ground) {
    const aloft = rows.filter(({ level }) => level !== null);
    const values = aloft.flatMap(({ readings }) => readings.filter(Boolean).map(({ value }) => value));
    const current = aloft.map(({ readings }) => readings[session.position]);
    const groundText = ground ? spec.ground + ' ' + ground.label + ' ' + spec.unit : '';
    chart.setAttribute('aria-label', spec.name + 'の鉛直分布、FT' + session.hours[session.position] + '。数値は右の表を参照。');
    graphNote.textContent = [groundText, current.some(Boolean)
      ? selector.value === 'wind' ? '矢印は風が吹いてくる方角' : ''
      : 'この時刻の高層データはありません。'].filter(Boolean).join(' · ');
    const min = values.length ? Math.min(...values) : 0;
    const max = values.length ? Math.max(...values) : 1;
    const step = Math.max(10 ** -spec.digits, 10 ** Math.floor(Math.log10(Math.max((max - min) / 3, .1))));
    const start = Math.floor(min / step) * step;
    const stride = Math.max(step, Math.ceil((max - start) / (4 * step)) * step);
    const finish = start + 4 * stride;
    const x = (value) => 48 + (width - 75) * (value - start) / (finish - start);
    const top = allLevels.checked ? 100 : 300;
    const y = (level) => 21 + (height - 59) * Math.log(level / top) / Math.log(1000 / top);
    for (const pressure of [100, 200, 300, 500, 700, 850, 1000].filter((level) => level >= top)) {
      const at = y(pressure);
      line(ctx, [[48, at], [width - 22, at]], '#384754');
      ctx.fillStyle = '#c3ced8';
      ctx.fillText(String(pressure), 10, at + 4);
    }
    ctx.fillText('hPa', 10, 12);
    for (let j = 0; j <= 4; j += 1) {
      const value = start + (finish - start) * j / 4;
      const at = x(value);
      line(ctx, [[at, 21], [at, height - 38]], '#34414d');
      ctx.fillStyle = '#c3ced8';
      const tick = number(value, spec.digits);
      ctx.fillText(tick, at - ctx.measureText(tick).width / 2, height - 20);
    }
    ctx.fillText(spec.unit, width - 35, height - 5);
    const points = aloft.map(({ level }, j) => current[j] ? [x(current[j].value), y(level)] : null);
    line(ctx, points, '#8ae0df');
    for (const [j, point] of points.entries()) {
      if (!point) continue;
      ctx.fillStyle = '#8ae0df';
      ctx.beginPath();
      ctx.arc(...point, 3, 0, Math.PI * 2);
      ctx.fill();
      const direction = current[j].direction;
      if (!direction) continue;
      const rad = direction * Math.PI / 180;
      const [px, py] = point;
      const tip = [px + 13 * Math.sin(rad), py - 13 * Math.cos(rad)];
      line(ctx, [point, tip], '#ffde86');
      const wing = (offset) => [tip[0] - 5 * Math.sin(rad + offset), tip[1] + 5 * Math.cos(rad + offset)];
      line(ctx, [wing(-.6), tip, wing(.6)], '#ffde86');
    }
  }

  function surfaceChart(ctx, width, height, spec, readings) {
    const current = readings[session.position];
    const max = Math.max(10 ** -spec.digits, ...readings.map((value) => value?.value ?? 0));
    const end = Math.ceil(max);
    const x = (i) => width - 23 - (width - 70) * i / Math.max(1, session.hours.length - 1);
    const y = (value) => height - 31 - (height - 51) * value / end;
    const count = session.hours.length;
    const skip = count > 10 ? 12 : 2;
    const barWidth = Math.min(23, (width - 70) / count * .78);
    chart.setAttribute('aria-label', spec.name + 'の時系列。数値は表を参照。');
    graphNote.textContent = current?.noSnow ? 'この時間帯は降雪なし' : current
      ? 'この時間帯 ' + current.label + ' ' + spec.unit : 'この時間帯の配信値はありません。';
    for (const value of [0, end / 2, end]) {
      const at = y(value);
      line(ctx, [[42, at], [width - 14, at]], '#384754');
      ctx.fillStyle = '#c3ced8';
      ctx.fillText(number(value, spec.digits), 5, at + 4);
    }
    ctx.fillText(spec.unit, 5, 12);
    readings.forEach((value, i) => {
      if (!value) return;
      ctx.fillStyle = i === session.position ? '#ffde86' : '#77cacf';
      const at = y(value.value);
      ctx.fillRect(x(i) - barWidth / 2, at, barWidth, Math.max(1, y(0) - at));
    });
    const select = x(session.position);
    line(ctx, [[select, 18], [select, y(0)]], '#ffde86');
    ctx.fillStyle = '#c3ced8';
    session.hours.forEach((hour, i) => {
      if (i % skip === 0 || (i === count - 1 && i - (i - i % skip) > 4)) {
        const text = 'FT' + hour;
        ctx.fillText(text, x(i) - ctx.measureText(text).width / 2, height - 10);
      }
    });
  }

  return { open, close: () => { if (dialog.open) dialog.close(); } };
}
