import { WeatherMap } from './map.js?v=wind-core';
import { createLayerStack } from './layer-stack.js?v=wind-core';
import { ISOBAR_INTERVAL, TEMPERATURE_INTERVAL, THETA_E_INTERVAL, WIND_PARTICLE_COLOR } from './overlays.js?v=wind-core';
import {
  ELEMENTS, ISOTACH_INTERVAL, cellIndex, colorFor, defaultRainPeriod, elementFrame, elementScale, loadElement, loadRainSeries, reading, totalPrecipitation,
} from './layers.js?v=wind-core';

const byId = (id) => document.getElementById(id);
const canvas = byId('map');
const status = byId('status');
const runControl = byId('run');
const levelControl = byId('upper-level');
const windColor = byId('primary-wind-color');
const rainStart = byId('rain-start');
const rainEnd = byId('rain-end');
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

const DEFAULT_MODEL = 'msm';
const DEFAULT_ELEMENTS = { surface: 'rain', upper: 'height' };
const DEFAULT_LEVEL = 500;
const DEFAULT_WIND_MODE = document.querySelector('input[name="wind-mode"][checked]').value;
const viewerReset = byId('viewer-reset');
let forecasts;
let modelKey = DEFAULT_MODEL;
let mode = 'surface';
const selectedRuns = { surface: {}, upper: {} };
const selectedElements = { ...DEFAULT_ELEMENTS };
let preferredLevel = DEFAULT_LEVEL;
let level;
let model;
let index = 0;
let requestedEnd;
let selectedPoint;
let pointValues = [];
let playback = 0;
let element = DEFAULT_ELEMENTS.surface;
let windMode = DEFAULT_WIND_MODE;
let activeDraw = 0;
let baseData;
let rainPeriod;
const baseOpacityByField = new Map();
const baseWindColors = new Map();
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
const layerReference = () => level ? model?.levels[level] : model?.layers;
const overlayStack = createLayerStack({ repaint: paintSelectedFrame, current: layerState, formatTime: jst, renderScale });

function layerState() {
  if (!model) return null;
  const upperRuns = forecasts.upper?.[modelKey] ?? [];
  const upper = upperRuns.find((run) => run.run === model.run) ?? upperRuns[0];
  const levels = Object.keys(upper?.levels ?? {}).map(Number).sort((a, b) => b - a);
  return {
    domain: mode, level, element, key: modelKey, run: model.run, end: model.frames[index]?.end,
    levels, surface: mode === 'surface' ? model : forecasts.models[modelKey],
  };
}

function overlayForecast(domain, run) {
  const available = domain === 'upper' ? forecasts.upper?.[modelKey] ?? [] : surfaceRuns(modelKey);
  return available.find((forecast) => forecast.run === run);
}

const runSignature = (run) => [run.run, run.layers?.sha256].join('/');

applyAppearance();
updateLegend();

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
    map.setFrame(undefined, '', element, {}, windMode, level);
    overlayStack.prepare(null, overlayForecast);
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
  const wetOption = byId('wet-area-option');
  wetOption.hidden = wetOption.firstElementChild.disabled = !humidity;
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
  byId('rain-period').hidden = element !== 'rain_total';
  windColor.parentElement.hidden = windMode !== 'animate';
  windColor.value = baseWindColors.get(level) ?? WIND_PARTICLE_COLOR;
  byId('opacity').value = baseOpacityByField.get(baseOpacityKey()) ?? (element === 'wind' ? 65 : 90);
  applyAppearance();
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
  if (element === 'rain_total') updateRainCaption();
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
  const spec = elementScale(element, level);
  const { unit, gradientTicks } = spec;
  const legend = byId('legend');
  legend.classList.toggle('dense-legend', element === 'wind' && unit !== 'kt');
  legend.classList.toggle('gradient-legend', Boolean(gradientTicks));
  byId('unit').textContent = element === 'pressure' ? '等圧線（hPa）' : fieldLabel() + '（' + unit + '）';
  const isobarLegend = ISOBAR_INTERVAL + ' hPa間隔';
  byId('legend-detail').textContent = element === 'omega' ? '− 上昇 ／ ＋ 下降'
    : element === 'wet_area' ? 'T−Td < 3 ℃ · 露点に近いほど白'
    : element === 'pw' ? '地表〜300 hPa · 推定'
    : vorticityElements.has(element) ? '青は負 ／ 赤は正'
    : element === 'pressure' ? isobarLegend
    : unit === 'kt' ? '等風速線 ' + ISOTACH_INTERVAL + ' kt間隔' : '灰色　欠測';
  const thermalLegend = byId('thermal-contour-legend');
  thermalLegend.hidden = element !== 'theta_e' && element !== 'upper_temperature';
  thermalLegend.textContent = element === 'theta_e' ? '相当温位線 ' + THETA_E_INTERVAL + ' K間隔'
    : '等温線 ' + TEMPERATURE_INTERVAL + ' ℃間隔';
  renderScale(spec, byId('legend-bar'), byId('legend-ticks'), vorticityElements.has(element));
}

function renderScale({ colors, limits, unit, gradientTicks, nearest }, bar, ticks, signed) {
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
        : value > 0 && signed ? '＋' + value : String(value);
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

function baseOpacityKey() {
  return [mode, level, element].join('/');
}

function applyAppearance() {
  const opacity = byId('opacity');
  const layer = byId('layer-visible').checked;
  byId('opacity-value').textContent = opacity.value + '%';
  opacity.disabled = !layer;
  byId('legend').hidden = !layer;
  map.setAppearance(layer, Number(opacity.value) / 100);
}

function currentBaseData() {
  return baseData?.model === model && baseData?.element === element && baseData?.level === level ? baseData.fields : null;
}

function valuesFor(position) {
  if (element === 'rain_total') return rainPeriod?.model === model ? rainPeriod.fields : {};
  return elementFrame(model, position, element, currentBaseData() ?? {});
}

function primaryGrid() {
  return element === 'pw' ? currentBaseData()?.grid ?? model.grid : model.grid;
}

function paintSelectedFrame() {
  if (!model) return;
  const frame = model.frames[index];
  const signature = element === 'rain_total'
    ? [rainPeriod?.start, rainPeriod?.end, model.rain_series?.sha256]
    : [frame.end, level, layerReference()?.sha256];
  const id = [mode, modelKey, model.run, ...signature].join('/');
  const overlays = overlayStack.prepare(layerState(), overlayForecast);
  const fields = valuesFor(index);
  if (element === 'pw' && currentBaseData()) {
    updateLayerStatus(fields.pw ? '' : '同じ初期値・対象時刻で可降水量を計算できる高層データがありません。', !fields.pw);
  }
  map.setFrame(primaryGrid(), id, element, fields, windMode, level, overlays, windColor.value);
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
  const expected = { model, level, element };
  const token = ++activeDraw;
  if (element === 'rain_total') {
    await setupRainPeriod(token);
    return;
  }
  paintSelectedFrame();
  if (!currentBaseData() && element !== 'rain') updateLayerStatus('気象データを読み込み中');
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
  try {
    const fields = currentBaseData() ?? await loadElement(model, modelKey, level, element);
    if (token !== activeDraw) return;
    baseData = { ...expected, fields };
    if (element === 'pw' && fields.ends?.length && !fields.ends.includes(model.frames[index].end)) {
      const time = Date.parse(model.frames[index].end);
      const closest = fields.ends.reduce((best, end) =>
        Math.abs(Date.parse(end) - time) < Math.abs(Date.parse(best) - time) ? end : best);
      changeTime(model.frames.findIndex((frame) => frame.end === closest));
    }
    updateLayerStatus('');
    paintSelectedFrame();
    if (selectedPoint) {
      renderPoint();
      updatePointTime();
    }
  } catch {
    if (token === activeDraw) {
      updateLayerStatus('選んだ要素のデータを取得できません。時間をおいて選び直してください。', true);
    }
  }
}

function updateRainCaption() {
  const ready = rainPeriod?.model === model;
  byId('caption-model').textContent = MODEL[modelKey].label + ' · 期間総降水量';
  byId('period').textContent = ready ? jst(rainPeriod.series.times[rainPeriod.end]) + ' JSTまで' : '期間総降水量';
  byId('window').textContent = ready
    ? jst(rainPeriod.series.times[rainPeriod.start]) + ' JSTから ' + (rainPeriod.end - rainPeriod.start) * model.interval + '時間'
    : '積算期間（日本時間）';
}

async function setupRainPeriod(token) {
  if (rainPeriod?.model === model) {
    updateLayerStatus('');
    updateRainPeriod();
    return;
  }
  for (const control of [rainStart, rainEnd]) {
    control.replaceChildren();
    control.disabled = true;
  }
  updateRainCaption();
  paintSelectedFrame();
  updateLayerStatus('積算期間のデータを読み込み中');
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
  if (!model.rain_series) {
    updateLayerStatus('この初期値は、期間総降水量データの準備ができていません。', true);
    return;
  }
  try {
    const series = await loadRainSeries(model, modelKey);
    if (token !== activeDraw) return;
    rainPeriod = { model, series };
    const { start, end } = defaultRainPeriod(series.times, model.interval, model.frames[index].end);
    rainStart.replaceChildren(...series.times.slice(0, -1).map((time, i) => new Option(jst(time), i)));
    rainStart.value = String(start);
    rainStart.disabled = rainEnd.disabled = false;
    updateLayerStatus('');
    updateRainPeriod(end);
  } catch {
    if (token === activeDraw) updateLayerStatus('積算期間のデータを取得できません。時間をおいて選び直してください。', true);
  }
}

function updateRainPeriod(preferredEnd) {
  if (element !== 'rain_total' || rainPeriod?.model !== model) return;
  const { series } = rainPeriod;
  const start = Number(rainStart.value);
  const end = Math.max(start + 1, preferredEnd ?? Number(rainEnd.value));
  rainEnd.replaceChildren(...series.times.slice(start + 1).map((time, i) => new Option(jst(time), start + 1 + i)));
  rainEnd.value = String(end);
  if (start !== rainPeriod.start || end !== rainPeriod.end) {
    rainPeriod.start = start;
    rainPeriod.end = end;
    rainPeriod.fields = { rain_total: totalPrecipitation(series, start, end) };
  }
  updateRainCaption();
  hover.hidden = true;
  paintSelectedFrame();
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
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

function resetViewer() {
  stopPlayback();
  clearPoint(false);
  modelKey = DEFAULT_MODEL;
  mode = 'surface';
  selectedRuns.surface = {};
  selectedRuns.upper = {};
  Object.assign(selectedElements, DEFAULT_ELEMENTS);
  preferredLevel = DEFAULT_LEVEL;
  windMode = DEFAULT_WIND_MODE;
  rainPeriod = undefined;
  baseOpacityByField.clear();
  baseWindColors.clear();
  document.querySelector('input[name="wind-mode"][checked]').checked = true;
  for (const id of ['layer-visible', 'inspect', 'place-labels', 'detail-visible', 'terrain-visible', 'aerial-visible']) {
    const input = byId(id);
    input.checked = input.defaultChecked;
  }
  for (const id of ['detail-opacity', 'terrain-opacity', 'aerial-opacity']) {
    const input = byId(id);
    input.value = input.defaultValue;
  }
  for (const id of ['terrain-style', 'speed']) {
    const select = byId(id);
    select.value = Array.from(select.options).find((option) => option.defaultSelected).value;
  }
  overlayStack.reset();
  updateBasemapLayers();
  updatePlaceLabels();
  toggleControls(false);
  byId('controls').scrollTop = 0;
  reconcileModel();
  resetMap();
  viewerReset.focus({ preventScroll: true });
}

function showHover(point, pixels) {
  if (!point || !model || !byId('inspect').checked) {
    hover.hidden = true;
    return;
  }
  const cell = cellIndex(primaryGrid(), point);
  hover.textContent = reading(element, valuesFor(index), cell, level).label;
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
  const cell = cellIndex(primaryGrid(), selectedPoint);
  byId('point-coords').textContent = coords(selectedPoint);
  const source = MODEL[modelKey].label + ' · 初期値 ' + jst(model.run);
  byId('point-note').textContent = cell ? source + ' · 最寄り格子 ' + coords(cell.coordinates) : source + ' · 図の格子データ範囲外';
  pointScroll.hidden = element === 'rain_total';
  pointPanel.hidden = false;
  if (element === 'rain_total') return;
  pointValues = model.frames.map((_, i) => reading(element, valuesFor(i), cell, level));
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
  if (element === 'rain_total') {
    const cell = cellIndex(model.grid, selectedPoint);
    byId('point-current').textContent = fieldLabel() + '  ' + reading(element, valuesFor(index), cell, level).label;
    return;
  }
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
  if (help.open || byId('overlay-picker').open) return;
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
viewerReset.addEventListener('click', resetViewer);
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
  if (event.target.name !== 'wind-mode') return;
  windMode = event.target.value;
  windColor.parentElement.hidden = windMode !== 'animate';
  paintSelectedFrame();
});
rainStart.addEventListener('change', () => updateRainPeriod());
rainEnd.addEventListener('change', () => updateRainPeriod());
windColor.addEventListener('input', () => {
  baseWindColors.set(level, windColor.value);
  paintSelectedFrame();
});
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
byId('opacity').addEventListener('input', (event) => {
  baseOpacityByField.set(baseOpacityKey(), event.target.value);
  applyAppearance();
});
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
  viewerReset.disabled = false;
  setInterval(updateForecast, 5 * 60 * 1000);
}).catch(() => {
  setStatus('予報データを取得できません', true);
  byId('map-message').textContent = '時間をおいてページを再読み込みしてください';
});
