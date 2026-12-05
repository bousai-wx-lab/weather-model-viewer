import { WeatherMap } from './map.js?v=rain-overlay';
import { heightContourInterval, ISOBAR_INTERVAL, TEMPERATURE_INTERVAL, THETA_E_INTERVAL } from './overlays.js?v=pressure-center-stamps';
import {
  ELEMENTS, cellIndex, colorFor, elementScale, equivalentPotentialTemperature, layerFile, rainGrid, reading, relativeVorticity,
} from './layers.js?v=thermal-scales';

const byId = (id) => document.getElementById(id);
const canvas = byId('map');
const status = byId('status');
const runControl = byId('run');
const levelControl = byId('upper-level');
const rainOverlay = byId('rain-overlay');
const windBarbs = byId('wind-barb-overlay');
const windAnimation = byId('wind-animation-overlay');
const windBarbDensity = byId('wind-barb-density');
const vorticityOptions = Array.from(document.querySelectorAll('[data-vorticity]'));
const vorticityElements = new Set(vorticityOptions.map((label) => label.firstElementChild.value));
const timeControl = byId('time');
const timeline = byId('timeline');
const play = byId('play');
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
let mode = 'surface';
const selectedRuns = { surface: {}, upper: {} };
const selectedElements = { surface: 'rain', upper: 'height' };
const DEFAULT_LEVEL = 500;
let preferredLevel = DEFAULT_LEVEL;
let level;
let model;
let index = 0;
let requestedEnd;
let selectedPoint;
let pointValues = [];
let playback = 0;
let element = 'rain';
let showPressure = false;
let showHeight = false;
let windMode = document.querySelector('input[name="wind-mode"]:checked').value;
let activeDraw = 0;
const fieldLoads = new Map();
const layerStatus = byId('layer-status');

const map = new WeatherMap(canvas, byId('motion'), byId('map-annotations'), byId('scale'), {
  hover: showHover,
  select: selectPoint,
  reset: resetMap,
});

async function loadJson(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error('データの取得に失敗');
  return response.json();
}

const jst = (value) => dateTime.format(new Date(value));
const ft = (frame) => Math.round((Date.parse(frame.end) - Date.parse(model.run)) / HOUR);
const coords = ([lon, lat]) => lat.toFixed(3) + '°N  ' + lon.toFixed(3) + '°E';
const surfaceRuns = (key) => [forecasts.models[key], ...(forecasts.history?.[key] ?? [])];
const runOptions = (key) => mode === 'upper' ? forecasts.upper?.[key] ?? [] : surfaceRuns(key);
const contourOverlay = () => mode === 'upper'
  ? (showHeight && model?.levels?.[level] ? 'height' : null)
  : (showPressure ? 'pressure' : null);
const layerReference = () => level ? model?.levels[level] : model?.layers;
const windBarbOverlay = () => windBarbs.checked && !windBarbs.disabled;
const windAnimationOverlay = () => windAnimation.checked && !windAnimation.disabled;
const runSignature = (run) => [run.run, run.layers?.sha256].join('/');

applyAppearance();
updateLegend();
renderSteppedScale(ELEMENTS.rain, byId('rain-legend-bar'), byId('rain-legend-ticks'));

function setStatus(message, warning = false) {
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle('warn', warning);
}

function reconcileModel(preferred) {
  const available = runOptions(modelKey);
  const remembered = selectedRuns[mode][modelKey];
  model = available.find((run) => run.run === remembered) ?? available[0];
  if (remembered && model?.run !== remembered) delete selectedRuns[mode][modelKey];
  for (const key of Object.keys(MODEL)) byId(key).setAttribute('aria-pressed', key === modelKey);
  byId('model-info').textContent = mode === 'upper' && modelKey === 'msm'
    ? 'メソモデル · 0.1° × 0.125°格子' : MODEL[modelKey].grid;
  updateElementControls();
  runControl.replaceChildren(...available.map((run, position) => new Option(
    jst(run.run) + ' JST' + (position === 0 ? ' ・ 最新' : ''), run.run,
  )));
  runControl.disabled = available.length < 2;
  if (!model) {
    ++activeDraw;
    showHover(null);
    timeControl.replaceChildren();
    for (const control of [timeControl, timeline, play, byId('previous'), byId('next')]) control.disabled = true;
    for (const id of ['ft', 'first-ft', 'last-ft', 'period']) byId(id).textContent = '—';
    byId('caption-model').textContent = MODEL[modelKey].label + ' · Upper';
    byId('window').textContent = '上層データなし';
    pointPanel.hidden = true;
    map.setFrame(undefined, '', element, {}, null, windMode, level);
    updateRainLegend(null);
    updateLegend();
    setStatus('上層データの配信待ち', true);
    updateLayerStatus('このモデルの上層データはまだありません。', true);
    return;
  }
  runControl.value = model.run;
  showStatus();
  chooseTimes(preferred);
}

function showStatus() {
  if (!model) return;
  if (model.run !== runOptions(modelKey)[0].run) {
    setStatus('過去の初期値を表示中');
  } else {
    const stale = Date.now() - Date.parse(model.run) > MODEL[modelKey].age * HOUR;
    setStatus(stale ? '新しい初期値の配信待ち' : '最新の配信版', stale);
  }
}

function updateElementControls() {
  const upper = mode === 'upper';
  byId('surface').setAttribute('aria-pressed', !upper);
  byId('upper').setAttribute('aria-pressed', upper);
  byId('upper-level-control').hidden = !upper;
  byId('elements').hidden = upper;
  byId('upper-elements').hidden = !upper;
  byId('upper-elements').disabled = upper && !model;

  const levels = Object.keys(model?.levels ?? {}).map(Number).sort((a, b) => b - a);
  level = upper ? (levels.includes(preferredLevel) ? preferredLevel : DEFAULT_LEVEL) : undefined;
  levelControl.replaceChildren(...levels.map((value) => new Option(value + ' hPa', value)));
  levelControl.value = String(level ?? '');
  levelControl.disabled = !levels.length;

  const humidity = level >= 300;
  byId('upper-humidity-option').hidden = !humidity;
  byId('upper-humidity-option').firstElementChild.disabled = !humidity;
  const thetaOption = byId('theta-e-option');
  thetaOption.hidden = thetaOption.firstElementChild.disabled = !humidity;
  const vorticity = upper && level === 500 && levels.includes(500);
  for (const label of vorticityOptions) label.hidden = label.firstElementChild.disabled = !vorticity;
  const hasSurfaceAdditions = !upper && model?.layers?.revision >= 3;
  for (const label of byId('elements').querySelectorAll('[data-surface-addition]')) {
    const input = label.firstElementChild;
    const available = hasSurfaceAdditions && (input.value !== 'shortwave' || modelKey === 'msm');
    label.hidden = input.disabled = !available;
  }
  element = selectedElements[mode];
  const controls = byId(upper ? 'upper-elements' : 'elements');
  if (controls.querySelector('input[value="' + element + '"]').disabled) {
    element = upper ? 'height' : 'rain';
  }
  controls.querySelector('input[value="' + element + '"]').checked = true;
  byId('wind-options').hidden = element !== 'wind';
  byId('pressure-control').hidden = upper || element === 'pressure';
  byId('height-control').hidden = !upper;
  byId('height-overlay').disabled = !model?.levels?.[level];
  rainOverlay.disabled = !model;
  windBarbs.disabled = windAnimation.disabled = !layerReference();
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
  changeTime(timeIndex);
  updateLegend();
  loadSelectedFields();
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
  const spec = ELEMENTS[element];
  byId('window').textContent = level ? fieldLabel() : spec.accumulated
    ? startLabel + '〜' + timeOnly.format(new Date(frame.end)) + ' の' + fieldLabel()
    : [spec.detail, spec.name].filter(Boolean).join(' · ');
  canvas.setAttribute('aria-label', MODEL[modelKey].label + ' の' + fieldLabel() + '地図 ' + label);
  showHover(null);
  paintSelectedFrame();
  if (selectedPoint && pointValues[index] && pointTable.tHead.rows[0]?.cells[index + 1]) updatePointTime();
}

function fieldLabel() {
  if (element === 'rain') return model ? model.interval + '時間降水量' : '降水量';
  if (element === 'snow') return model ? model.interval + '時間降雪量（推定）' : ELEMENTS.snow.name;
  if (element === 'pressure') return ELEMENTS.pressure.detail;
  return (level ? level + ' hPa · ' : '') + ELEMENTS[element].name;
}

function updateLegend() {
  const { colors, limits, unit, gradientTicks, nearest } = elementScale(element, level);
  const legend = byId('legend');
  legend.classList.toggle('dense-legend', element === 'wind');
  legend.classList.toggle('gradient-legend', Boolean(gradientTicks));
  byId('unit').textContent = element === 'pressure' ? '等圧線（hPa）' : fieldLabel() + '（' + unit + '）';
  const isobarLegend = ISOBAR_INTERVAL + ' hPa間隔';
  byId('legend-detail').textContent = element === 'omega' ? '− 上昇 ／ ＋ 下降'
    : vorticityElements.has(element) ? '青は負 ／ 赤は正'
    : element === 'pressure' ? isobarLegend : contourOverlay() === 'pressure' ? '等圧線 ' + isobarLegend : '灰色　欠測';
  const heightLegend = byId('height-legend');
  heightLegend.hidden = contourOverlay() !== 'height';
  heightLegend.textContent = '等高度線 ' + heightContourInterval(level) + ' m間隔';
  const thermalLegend = byId('thermal-contour-legend');
  thermalLegend.hidden = element !== 'theta_e' && element !== 'upper_temperature';
  thermalLegend.textContent = element === 'theta_e' ? '相当温位線 ' + THETA_E_INTERVAL + ' K間隔'
    : '等温線 ' + TEMPERATURE_INTERVAL + ' ℃間隔';
  byId('wind-barb-legend').hidden = byId('wind-barb-settings').hidden = !windBarbOverlay();
  byId('wind-animation-legend').hidden = !windAnimationOverlay();
  const bar = byId('legend-bar');
  const ticks = byId('legend-ticks');
  bar.hidden = ticks.hidden = !colors;
  if (!colors) return;
  if (gradientTicks) {
    const min = limits[0];
    const offset = (value) => 100 * (value - min) / (limits.at(-1) - min) + '%';
    const stops = colors.map((color, i) => color + ' ' + offset(limits[i]));
    bar.replaceChildren();
    bar.style.backgroundImage = 'linear-gradient(to right in srgb, ' + stops.join(', ') + ')';
    ticks.replaceChildren(...gradientTicks.map((value) => {
      const tick = document.createElement('span');
      tick.style.left = offset(value);
      tick.textContent = value < 0 ? '−' + Math.abs(value)
        : value > 0 && vorticityElements.has(element) ? '＋' + value : String(value);
      return tick;
    }));
    return;
  }
  renderSteppedScale({ colors, limits, unit, nearest }, bar, ticks);
}

function renderSteppedScale({ colors, limits, unit, nearest }, bar, ticks) {
  bar.style.backgroundImage = '';
  bar.replaceChildren(...colors.map((color) => {
    const swatch = document.createElement('i');
    swatch.style.backgroundColor = color;
    return swatch;
  }));
  ticks.replaceChildren(...limits.map((limit, i) => {
    const tick = document.createElement('span');
    const bounded = unit === '%' && limit === 100;
    tick.textContent = nearest ? String(limit).replace('-', '−')
      : limit + (i === limits.length - 1 && !bounded ? '+' : '');
    return tick;
  }));
}

function rainOverlayEnabled() {
  return rainOverlay.checked && !rainOverlay.disabled && element !== 'rain';
}

function rainForFrame(frame) {
  if (!rainOverlayEnabled()) return null;
  const surface = mode === 'surface' ? model : surfaceRuns(modelKey).find((run) => run.run === model.run);
  const rain = mode === 'surface' ? frame : surface?.frames.find((candidate) => candidate.end === frame.end);
  if (!rain) return null;
  return {
    grid: surface.grid,
    frame: ['rain-overlay', modelKey, surface.run, rain.end, surface.layers?.sha256].join('/'),
    element: 'rain',
    fields: { rain: rainGrid(rain, surface.grid) },
    interval: surface.interval,
    hideMissing: true,
  };
}

function updateRainLegend(rain) {
  byId('rain-legend').hidden = !rainOverlayEnabled();
  byId('rain-legend-title').textContent = rain ? '重ね合わせ ' + rain.interval + '時間降水量（mm）'
    : '同じ初期値・対象時刻の降水量なし';
  byId('rain-legend-scale').hidden = !rain;
}

function applyAppearance() {
  const opacity = byId('opacity');
  const layer = byId('layer-visible').checked;
  byId('opacity-value').textContent = opacity.value + '%';
  opacity.disabled = !layer;
  byId('legend').hidden = !layer;
  map.setAppearance(layer, Number(opacity.value) / 100);
}

function selectedFieldNames() {
  const usesWind = element === 'wind' || vorticityElements.has(element);
  const names = usesWind ? ['u', 'v']
    : element === 'theta_e' ? ['upper_temperature', 'upper_humidity']
    : element === 'rain' ? [] : [element];
  if (!usesWind && (windBarbOverlay() || windAnimationOverlay())) names.push('u', 'v');
  const overlay = contourOverlay();
  if (overlay && overlay !== element) names.push(overlay);
  return names;
}

function valuesFor(position) {
  const fields = {};
  if (element === 'rain') fields.rain = rainGrid(model.frames[position], model.grid);
  const loaded = fieldLoads.get(layerReference());
  if (!loaded) return fields;
  const gridSize = model.grid[4] * model.grid[5];
  const names = selectedFieldNames();
  if (vorticityElements.has(element) || element === 'theta_e') names.push(element);
  for (const name of names) {
    if (loaded.has(name)) fields[name] = loaded.get(name).subarray(position * gridSize, (position + 1) * gridSize);
  }
  return fields;
}

function paintSelectedFrame() {
  if (!model) return;
  const frame = model.frames[index];
  const id = [mode, modelKey, model.run, frame.end, level, layerReference()?.sha256].join('/');
  const rain = rainForFrame(frame);
  updateRainLegend(rain);
  map.setFrame(model.grid, id, element, valuesFor(index), contourOverlay(), windMode, level, {
    barbSpacing: windBarbOverlay() ? Number(windBarbDensity.value) : 0,
    animation: windAnimationOverlay(),
    rain,
  });
}

function updateLayerStatus(message, failed = false) {
  const mapMessage = byId('map-message');
  layerStatus.hidden = !message;
  layerStatus.textContent = message;
  layerStatus.classList.toggle('warn', failed);
  mapMessage.hidden = !message;
  mapMessage.textContent = message;
}

async function loadSelectedFields() {
  if (!model) return;
  const expected = model;
  const key = modelKey;
  const expectedLevel = level;
  const ref = layerReference();
  const token = ++activeDraw;
  if (!fieldLoads.has(ref)) {
    if (fieldLoads.size >= 3) fieldLoads.delete(fieldLoads.keys().next().value);
    fieldLoads.set(ref, new Map());
  }
  const loaded = fieldLoads.get(ref);
  const needed = selectedFieldNames().filter((name) => !loaded.has(name));
  const derived = (vorticityElements.has(element) || element === 'theta_e') && !loaded.has(element) ? element : null;
  paintSelectedFrame();
  if (needed.length) updateLayerStatus('気象データを読み込み中');
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
  try {
    if (needed.length) {
      const file = await layerFile(expected, key, expectedLevel);
      const fields = await Promise.all(needed.map((name) => file.load(name)));
      needed.forEach((name, i) => loaded.set(name, fields[i]));
    }
    if (token !== activeDraw || expected !== model) return;
    if (derived === 'theta_e') {
      loaded.set(derived, equivalentPotentialTemperature(expectedLevel, loaded.get('upper_temperature'), loaded.get('upper_humidity')));
    } else if (derived) {
      loaded.set(derived, relativeVorticity(expected.grid, loaded.get('u'), loaded.get('v'), derived));
    }
    updateLayerStatus('');
    paintSelectedFrame();
    if (selectedPoint && (needed.length || derived)) {
      renderPoint();
      updatePointTime();
    }
  } catch {
    if (token === activeDraw && expected === model) {
      updateLayerStatus('選んだ要素のデータを取得できません。時間をおいて選び直してください。', true);
    }
  }
}

function updateBasemapLayers() {
  const layers = [];
  for (const id of ['aerial', 'terrain', 'detail']) {
    const checked = byId(id + '-visible').checked;
    const opacity = byId(id + '-opacity').valueAsNumber;
    byId(id + '-settings').hidden = !checked;
    byId(id + '-opacity-value').textContent = opacity + '%';
    const source = id === 'terrain' ? byId('terrain-style').value : id;
    if (checked && opacity > 0) layers.push([source, opacity / 100]);
  }
  map.setRasterLayers(layers);
}

function resetMap() {
  map.resetView();
}

function showHover(point, pixels) {
  if (!point || !model || !byId('inspect').checked) {
    hover.hidden = true;
    return;
  }
  const cell = cellIndex(model.grid, point);
  hover.textContent = reading(element, valuesFor(index), cell).label;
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
  const cell = cellIndex(model.grid, selectedPoint);
  byId('point-coords').textContent = coords(selectedPoint);
  const source = MODEL[modelKey].label + ' · 初期値 ' + jst(model.run);
  byId('point-note').textContent = cell ? source + ' · 最寄り格子 ' + coords(cell.coordinates) : source + ' · 図の格子データ範囲外';
  pointValues = model.frames.map((_, i) => reading(element, valuesFor(i), cell));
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
  field.textContent = fieldLabel();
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
    const { label, value } = pointValues[position];
    cellElement.textContent = label;
    const color = Number.isFinite(value) ? colorFor(element, value, level) : null;
    if (color) {
      const swatch = document.createElement('span');
      swatch.className = 'rain-value';
      swatch.style.backgroundColor = color;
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
  byId('point-current').textContent = fieldLabel() + '  ' + pointValues[index].label;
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
  if (help.open) return;
  if ((event.target === canvas || event.target === document.body) &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !timeline.disabled) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      seek(index + (event.key === 'ArrowLeft' ? -1 : 1));
      return;
    }
  }
  if (event.key !== 'Escape') return;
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
for (const choice of ['surface', 'upper']) {
  byId(choice).addEventListener('click', () => {
    if (!forecasts || choice === mode) return;
    stopPlayback();
    mode = choice;
    reconcileModel(requestedEnd);
  });
}
runControl.addEventListener('change', () => {
  stopPlayback();
  selectedRuns[mode][modelKey] = runControl.value === runOptions(modelKey)[0].run ? '' : runControl.value;
  reconcileModel(requestedEnd);
});
levelControl.addEventListener('change', () => {
  preferredLevel = Number(levelControl.value);
  updateElementControls();
  updateLegend();
  changeTime(index);
  loadSelectedFields();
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
byId('reset').addEventListener('click', resetMap);
byId('zoom-in').addEventListener('click', () => map.zoom(1.45));
byId('zoom-out').addEventListener('click', () => map.zoom(1 / 1.45));
byId('layer-visible').addEventListener('change', applyAppearance);
for (const id of ['elements', 'upper-elements']) {
  byId(id).addEventListener('change', (event) => {
    selectedElements[mode] = event.target.value;
    updateElementControls();
    updateLegend();
    changeTime(index);
    loadSelectedFields();
  });
}
byId('wind-options').addEventListener('change', (event) => {
  windMode = event.target.value;
  paintSelectedFrame();
});
byId('pressure-overlay').addEventListener('change', (event) => {
  showPressure = event.target.checked;
  updateLegend();
  applyAppearance();
  loadSelectedFields();
});
byId('height-overlay').addEventListener('change', (event) => {
  showHeight = event.target.checked;
  updateLegend();
  loadSelectedFields();
});
rainOverlay.addEventListener('change', paintSelectedFrame);
for (const control of [windBarbs, windAnimation]) {
  control.addEventListener('change', () => {
    updateLegend();
    loadSelectedFields();
  });
}
windBarbDensity.addEventListener('change', paintSelectedFrame);
for (const id of ['detail', 'terrain', 'aerial']) {
  byId(id + '-visible').addEventListener('change', updateBasemapLayers);
  byId(id + '-opacity').addEventListener('input', updateBasemapLayers);
}
byId('terrain-style').addEventListener('change', updateBasemapLayers);
updateBasemapLayers();
const placeLabels = byId('place-labels');
const updatePlaceLabels = () => map.setPlaceLabels(placeLabels.checked);
placeLabels.addEventListener('change', updatePlaceLabels);
updatePlaceLabels();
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
    const changed = JSON.stringify(latest.upper) !== JSON.stringify(forecasts.upper) || Object.keys(MODEL).some((key) =>
      runSignature(latest.models[key]) !== runSignature(forecasts.models[key]) ||
      (latest.history?.[key] ?? []).map(runSignature).join() !==
        (forecasts.history?.[key] ?? []).map(runSignature).join(),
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
