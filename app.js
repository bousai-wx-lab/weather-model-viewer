import { COLORS, WeatherMap, nearestCell, rainAt, rainClass } from './map.js';

const byId = (id) => document.getElementById(id);
const canvas = byId('map');
const status = byId('status');
const runControl = byId('run');
const timeControl = byId('time');
const timeline = byId('timeline');
const play = byId('play');
const region = byId('region');
const pointPanel = byId('point');
const pointTable = byId('point-table');
const pointScroll = byId('point-scroll');
const hover = byId('hover');
const help = byId('help');
const HOUR = 3600000;
const MODEL = {
  msm: { label: 'MSM', grid: 'メソモデル · 約5 km格子', age: 10 },
  gsm: { label: 'GSM', grid: '全球モデル · 0.5°格子', age: 15 },
};
const formatOptions = { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const dateTime = new Intl.DateTimeFormat('ja-JP', { ...formatOptions, month: 'numeric', day: 'numeric' });
const timeOnly = new Intl.DateTimeFormat('ja-JP', formatOptions);
const dayOnly = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' });

let forecasts;
let modelKey = 'msm';
const selectedRuns = { msm: '', gsm: '' };
let model;
let index = 0;
let requestedEnd;
let selectedPoint;
let pointValues = [];
let playback = 0;

const map = new WeatherMap(canvas, byId('scale'), {
  hover: showHover,
  select: selectPoint,
  reset: resetMap,
});
applyAppearance();
for (const color of COLORS) {
  const swatch = document.createElement('i');
  swatch.style.backgroundColor = color;
  byId('legend-bar').append(swatch);
}

async function loadJson(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error('データの取得に失敗');
  return response.json();
}

const jst = (value) => dateTime.format(new Date(value));
const ft = (frame) => Math.round((Date.parse(frame.end) - Date.parse(model.run)) / HOUR);
const rainLabel = (value) => value === null ? '範囲外' : value < 0 ? '欠測' : (value / 10).toFixed(1) + ' mm';
const coords = ([lon, lat]) => lat.toFixed(3) + '°N  ' + lon.toFixed(3) + '°E';
const runOptions = (key) => [forecasts.models[key], ...(forecasts.history?.[key] ?? [])];

function setStatus(message, warning = false) {
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle('warn', warning);
}

function reconcileModel(preferred) {
  const available = runOptions(modelKey);
  const remembered = selectedRuns[modelKey];
  model = available.find((run) => run.run === remembered) ?? available[0];
  if (remembered && model.run !== remembered) selectedRuns[modelKey] = '';
  for (const key of Object.keys(MODEL)) byId(key).setAttribute('aria-pressed', key === modelKey);
  byId('model-info').textContent = MODEL[modelKey].grid;
  runControl.replaceChildren(...available.map((run, position) => new Option(
    jst(run.run) + ' JST' + (position === 0 ? ' ・ 最新' : ''), run.run,
  )));
  runControl.disabled = available.length < 2;
  runControl.value = model.run;
  showStatus();
  chooseTimes(preferred);
}

function showStatus() {
  if (!model) return;
  if (model.run !== forecasts.models[modelKey].run) {
    setStatus('過去の初期値を表示中');
  } else {
    const stale = Date.now() - Date.parse(model.run) > MODEL[modelKey].age * HOUR;
    setStatus(stale ? '新しい初期値の配信待ち' : '最新の配信版', stale);
  }
}

function chooseTimes(preferred) {
  const now = Date.now();
  const target = preferred ? Date.parse(preferred) : now;
  const frames = model.frames;
  let timeIndex = frames.findIndex((frame) => Date.parse(frame.end) >= target);
  if (timeIndex === -1) timeIndex = frames.length - 1;
  if (preferred && timeIndex > 0 && target - Date.parse(frames[timeIndex - 1].end) < Date.parse(frames[timeIndex].end) - target) {
    timeIndex -= 1;
  }
  timeControl.replaceChildren(...frames.map((frame) => new Option(jst(frame.end) + ' JST', frame.end)));
  timeControl.disabled = frames.length < 2;
  timeline.max = String(frames.length - 1);
  timeline.disabled = frames.length < 2;
  play.disabled = frames.length < 2;
  byId('first-ft').textContent = 'FT' + ft(frames[0]);
  byId('last-ft').textContent = 'FT' + ft(frames[frames.length - 1]);
  byId('unit').textContent = model.interval + '時間雨量（mm）';
  if (selectedPoint) renderPoint();
  changeTime(timeIndex);
}

function changeTime(position) {
  if (!model || !model.frames[position]) return;
  index = position;
  const frame = model.frames[index];
  requestedEnd = frame.end;
  timeControl.selectedIndex = index;
  timeline.value = String(index);
  const label = jst(frame.end) + ' JST';
  const forecastHour = 'FT' + ft(frame);
  timeline.setAttribute('aria-valuetext', label + '、' + forecastHour);
  byId('ft').textContent = forecastHour;
  byId('previous').disabled = index === 0;
  byId('next').disabled = index >= model.frames.length - 1;
  byId('caption-model').textContent = MODEL[modelKey].label + ' · ' + forecastHour;
  byId('period').textContent = label;
  const start = new Date(Date.parse(frame.end) - model.interval * HOUR);
  const startLabel = dayOnly.format(start) === dayOnly.format(new Date(frame.end)) ? timeOnly.format(start) : jst(start);
  byId('window').textContent = startLabel + '〜' + timeOnly.format(new Date(frame.end)) + ' の' + model.interval + '時間雨量';
  canvas.setAttribute('aria-label', MODEL[modelKey].label + ' の降水量地図 ' + label);
  byId('map-message').hidden = true;
  showHover(null);
  map.setFrame(model.grid, frame);
  if (selectedPoint) updatePointTime();
}

function applyAppearance() {
  const opacity = byId('opacity');
  const rain = byId('rain').checked;
  byId('opacity-value').textContent = opacity.value + '%';
  opacity.disabled = !rain;
  byId('legend').hidden = !rain;
  map.setAppearance(rain, Number(opacity.value) / 100);
}

function resetMap() {
  region.value = 'japan';
  map.setRegion(region.value);
}

function showHover(point, pixels) {
  if (!point || !model || !byId('inspect').checked) {
    hover.hidden = true;
    return;
  }
  const cell = nearestCell(model.grid, point);
  hover.textContent = rainLabel(rainAt(model.frames[index], cell));
  hover.hidden = false;
  const x = Math.max(4, Math.min(pixels[0] + 15, canvas.clientWidth - hover.offsetWidth - 4));
  const y = Math.max(4, Math.min(pixels[1] + 17, canvas.clientHeight - hover.offsetHeight - 4));
  hover.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
}

function selectPoint(point) {
  if (!model || !byId('inspect').checked) return;
  selectedPoint = point;
  renderPoint();
  updatePointTime();
  map.setPin(point, true);
}

function clearPoint(returnFocus) {
  if (!selectedPoint) return;
  selectedPoint = undefined;
  pointPanel.hidden = true;
  map.setPin(null);
  if (returnFocus) canvas.focus({ preventScroll: true });
}

function renderPoint() {
  const cell = nearestCell(model.grid, selectedPoint);
  byId('point-coords').textContent = coords(selectedPoint);
  const source = MODEL[modelKey].label + ' · 初期値 ' + jst(model.run);
  byId('point-note').textContent = cell ? source + ' · 最寄り格子 ' + coords(cell.coordinates) : source + ' · 図の格子データ範囲外';
  pointValues = model.frames.map((frame) => rainAt(frame, cell));
  const heading = document.createElement('tr');
  const timeHead = document.createElement('th');
  timeHead.scope = 'col';
  timeHead.className = 'row-label';
  timeHead.textContent = '時刻 JST';
  heading.append(timeHead);
  const row = document.createElement('tr');
  const field = document.createElement('th');
  field.scope = 'row';
  field.className = 'row-label';
  field.textContent = model.interval + '時間雨量';
  row.append(field);
  for (const [position, frame] of model.frames.entries()) {
    const column = document.createElement('th');
    column.scope = 'col';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = jst(frame.end);
    button.addEventListener('click', () => seek(position));
    column.append(button);
    heading.append(column);
    const cellElement = document.createElement('td');
    const value = pointValues[position];
    cellElement.textContent = rainLabel(value);
    const color = value === null ? -1 : rainClass(value);
    if (color >= 0) {
      const swatch = document.createElement('span');
      swatch.className = 'rain-value';
      swatch.style.backgroundColor = COLORS[color];
      swatch.setAttribute('aria-hidden', 'true');
      cellElement.append(swatch);
    }
    row.append(cellElement);
  }
  pointTable.tHead.replaceChildren(heading);
  pointTable.tBodies[0].replaceChildren(row);
  pointPanel.hidden = false;
}

function updatePointTime() {
  const columns = pointTable.tHead.rows[0].cells;
  const values = pointTable.tBodies[0].rows[0].cells;
  for (let position = 1; position < columns.length; position += 1) {
    const active = position === index + 1;
    columns[position].classList.toggle('selected', active);
    values[position].classList.toggle('selected', active);
    columns[position].firstChild.setAttribute('aria-current', active ? 'time' : 'false');
  }
  byId('point-current').textContent = model.interval + '時間雨量  ' + rainLabel(pointValues[index]);
  const viewport = pointScroll.getBoundingClientRect();
  const active = columns[index + 1].getBoundingClientRect();
  const leftEdge = viewport.left + columns[0].offsetWidth;
  if (active.left < leftEdge) pointScroll.scrollLeft -= leftEdge - active.left;
  if (active.right > viewport.right) pointScroll.scrollLeft += active.right - viewport.right;
}

function stopPlayback() {
  if (playback) clearInterval(playback);
  playback = 0;
  play.textContent = '▶ 再生';
  play.setAttribute('aria-pressed', 'false');
}

function startPlayback() {
  if (index >= model.frames.length - 1) changeTime(0);
  play.textContent = 'Ⅱ 停止';
  play.setAttribute('aria-pressed', 'true');
  playback = setInterval(() => {
    changeTime(index + 1);
    if (index >= model.frames.length - 1) stopPlayback();
  }, Number(byId('speed').value));
}

function seek(position) {
  stopPlayback();
  changeTime(position);
}

function toggleControls(open) {
  const toggle = byId('controls-toggle');
  byId('controls').classList.toggle('open', open);
  toggle.setAttribute('aria-expanded', open);
  if (open) byId(modelKey).focus({ preventScroll: true });
  else if (toggle.checkVisibility()) toggle.focus({ preventScroll: true });
}

byId('controls-toggle').addEventListener('click', (event) => toggleControls(event.currentTarget.getAttribute('aria-expanded') !== 'true'));
byId('controls-close').addEventListener('click', () => toggleControls(false));
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || help.open) return;
  if (byId('controls-toggle').checkVisibility() && byId('controls').classList.contains('open')) toggleControls(false);
  else clearPoint(true);
});
for (const key of Object.keys(MODEL)) {
  byId(key).addEventListener('click', () => {
    if (!forecasts || key === modelKey) return;
    stopPlayback();
    modelKey = key;
    reconcileModel(requestedEnd);
  });
}
runControl.addEventListener('change', () => {
  stopPlayback();
  selectedRuns[modelKey] = runControl.value === forecasts.models[modelKey].run ? '' : runControl.value;
  reconcileModel(requestedEnd);
});
timeControl.addEventListener('change', () => seek(timeControl.selectedIndex));
timeline.addEventListener('input', () => seek(Number(timeline.value)));
byId('previous').addEventListener('click', () => seek(index - 1));
byId('next').addEventListener('click', () => seek(index + 1));
play.addEventListener('click', () => playback ? stopPlayback() : startPlayback());
byId('speed').addEventListener('change', () => {
  if (playback) {
    stopPlayback();
    startPlayback();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPlayback();
});
region.addEventListener('change', () => map.setRegion(region.value));
byId('reset').addEventListener('click', resetMap);
byId('zoom-in').addEventListener('click', () => map.zoom(1.45));
byId('zoom-out').addEventListener('click', () => map.zoom(1 / 1.45));
byId('rain').addEventListener('change', applyAppearance);
byId('opacity').addEventListener('input', applyAppearance);
byId('inspect').addEventListener('change', () => {
  if (!byId('inspect').checked) {
    clearPoint(false);
    showHover(null);
  }
});
byId('close-point').addEventListener('click', () => clearPoint(true));
for (const id of ['help-open', 'map-help']) byId(id).addEventListener('click', () => help.showModal());
byId('help-close').addEventListener('click', () => help.close());

async function updateForecast() {
  if (document.hidden || playback) return;
  try {
    const latest = await loadJson('data/forecast.json');
    if (playback || document.hidden) return;
    const changed = Object.keys(MODEL).some((key) =>
      latest.models[key].run !== forecasts.models[key].run ||
      (latest.history?.[key] ?? []).map((item) => item.run).join() !== (forecasts.history?.[key] ?? []).map((item) => item.run).join(),
    );
    if (changed) {
      forecasts = latest;
      reconcileModel(requestedEnd);
    } else {
      showStatus();
    }
  } catch {
    setStatus('更新を確認できないため、取得済みのデータを表示中', true);
  }
}

Promise.all([loadJson('boundaries.json'), loadJson('data/forecast.json')]).then(([geometry, data]) => {
  map.setGeometry(geometry);
  forecasts = data;
  reconcileModel();
  setInterval(updateForecast, 5 * 60 * 1000);
}).catch(() => {
  setStatus('予報データを取得できません', true);
  byId('map-message').textContent = '時間をおいてページを再読み込みしてください';
});
