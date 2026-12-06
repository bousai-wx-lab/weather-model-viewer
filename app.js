import { WeatherMap } from './map.js?v=snow-hue-one';
import { createLayerStack, WEATHER_PRESETS } from './layer-stack.js?v=snow-hue-one';
import { ISOBAR_INTERVAL, TEMPERATURE_INTERVAL, THETA_E_INTERVAL, WIND_PARTICLE_COLOR } from './overlays.js?v=point-profile';
import { createPointProfile } from './point-profile.js?v=virtual-temperature';
import {
  ELEMENTS, INDEX_PARCELS, PARCEL_PRESSURES, ISOTACH_INTERVAL, cellIndex, fieldAt, colorFor, defaultRainPeriod, elementFrame, elementScale, isForecastTime, loadElement, loadRainSeries, mapFrames, needsElapsedTime, reading, totalPrecipitation, totalSnowfall,
} from './layers.js?v=snow-hue-one';

const byId = (id) => document.getElementById(id);
const canvas = byId('map');
const status = byId('status');
const runControl = byId('run');
const latestRunButton = byId('run-latest');
const runMenu = byId('run-menu');
const runValue = byId('run-value');
const runCatalogStatus = byId('run-catalog-status');
const levelControl = byId('upper-level');
const presetControls = byId('weather-presets');
const presetStatus = byId('weather-preset-status');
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
const profileMode = byId('profile-mode');
const HOUR = 3600000;
const MODEL = {
  msm: { label: 'MSM', age: 10 },
  gsm: { label: 'GSM', age: 15 },
};
const formatOptions = { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const dateTime = new Intl.DateTimeFormat('ja-JP', { ...formatOptions, month: 'numeric', day: 'numeric' });
const timeOnly = new Intl.DateTimeFormat('ja-JP', formatOptions);
const dayOnly = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' });
const monthAndYear = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long' });
const archiveModule = () => import('./archive.js?v=hourly-map');

const DEFAULT_MODEL = 'msm';
const ELEMENT_CONTROLS = { surface: 'elements', upper: 'upper-elements', indices: 'index-elements' };
const MODE_LABELS = { surface: 'Surface', upper: 'Upper', indices: '指数' };
const indexControl = byId('index-field');
const indexParcel = byId('index-parcel');
let indexRequest;
const pairedRuns = new WeakMap();
const DEFAULT_ELEMENTS = { surface: 'rain', upper: 'height', indices: 'cape' };
const DEFAULT_LEVEL = 500;
const DEFAULT_WIND_MODE = document.querySelector('input[name="wind-mode"][checked]').value;
const viewerReset = byId('viewer-reset');
let forecasts;
let modelKey = DEFAULT_MODEL;
let mode = 'surface';
const selectedRuns = { surface: {}, upper: {}, indices: {} };
let preferredParcel = 'sfc';
const selectedElements = { ...DEFAULT_ELEMENTS };
let preferredLevel = DEFAULT_LEVEL;
let level;
let model;
let timeFrames = [];
let index = 0;
let requestedEnd;
let selectedPoint;
let pointValues = [];
let archivePoint = new Map();
let archivePairByModel = {};
const runCatalogs = new Map();
let pendingRun;
let runProblem = '';
let runListKey;
let runItems = [];
let activeRunItem;
let selectedRunItem;
let playback = 0;
let seekTimeout;
let prefetchTimeout;
let loadingTimeout;
let element = DEFAULT_ELEMENTS.surface;
let windMode = DEFAULT_WIND_MODE;
let activeDraw = 0;
const readyWeatherFields = new WeakMap();
const pendingWeatherFields = new WeakMap();
const emptyFields = Object.freeze({});
// Keep room for the hourly gaps across the Surface preset in one MSM run.
const MAX_REMEMBERED_FIELDS = 120;
let rainPeriod;
const baseOpacityByField = new Map();
const baseWindColors = new Map();
const layerStatus = byId('layer-status');

const map = new WeatherMap(canvas, byId('motion'), byId('map-annotations'), byId('scale'), {
  hover: showHover,
  select: selectPoint,
  reset: resetMap,
});
const profileMap = new WeatherMap(byId('profile-map'), byId('profile-map-motion'), byId('profile-map-annotations'),
  byId('profile-map-scale'), {
    hover: () => {},
    select: selectProfileLocation,
    reset: () => { if (profileMap.pin) profileMap.centerOn(profileMap.pin); },
  });
const profile = createPointProfile(byId('profile-dialog'), archiveModule, jstProfile, () => {
  map.setPin(null);
  if (profileMode.getAttribute('aria-pressed') === 'true') canvas.focus({ preventScroll: true });
}, (point) => map.seaAt(point));
byId('profile-map-zoom-in').addEventListener('click', () => profileMap.zoom(1.45));
byId('profile-map-zoom-out').addEventListener('click', () => profileMap.zoom(1 / 1.45));

function jstProfile(time) {
  return dateTime.format(new Date(time));
}

async function loadJson(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error('データの取得に失敗');
  return response.json();
}

const jst = (value) => dateTime.format(new Date(value));
const ft = (frame) => Math.round((Date.parse(frame.end) - Date.parse(model.run)) / HOUR);
const coords = ([lon, lat]) => lat.toFixed(3) + '°N  ' + lon.toFixed(3) + '°E';
const surfaceRuns = (key) => [forecasts.models[key], ...(forecasts.history?.[key] ?? [])];
function runOptions(key, domain = mode) {
  if (domain === 'indices') {
    const surface = runOptions(key, 'surface');
    return runOptions(key, 'upper').flatMap((upper) => {
      const ground = surface.find((forecast) => forecast.run === upper.run);
      if (!ground) return [];
      const knownSurfaceTimes = ground.archive?.meta.times;
      const frames = knownSurfaceTimes ? upper.frames.filter(({ end }) => knownSurfaceTimes.includes(end)) : upper.frames;
      if (!frames.length) return [];
      const previous = pairedRuns.get(upper);
      if (previous?.surface === ground) return [previous];
      const forecast = { ...upper, surface: ground, frames };
      pairedRuns.set(upper, forecast);
      return [forecast];
    });
  }
  const available = domain === 'upper' ? forecasts.upper?.[key] ?? [] : surfaceRuns(key);
  const archived = archivePairByModel[key]?.[domain];
  if (!archived || available.some((run) => run.run === archived.run)) return available;
  return [...available, archived];
}
const layerReference = () => level ? model?.levels[level] : model?.layers;
const overlayStack = createLayerStack({
  repaint: paintSelectedFrame, current: layerState, formatTime: jst, renderScale,
  readFields: readWeatherFields, loadFields: loadWeatherFields,
});

function layerState() {
  if (!model) return null;
  const upper = overlayForecast('upper', model.run) ?? (model.archive ? undefined : runOptions(modelKey, 'upper')[0]);
  const levels = Object.keys(upper?.levels ?? {}).map(Number).sort((a, b) => b - a);
  return {
    domain: mode, level, element, key: modelKey, run: model.run, end: timeFrames[index]?.end,
    levels, upper, indices: overlayForecast('indices', model.run), missingLevels: upper?.archive?.missing ?? [],
    surface: overlayForecast('surface', model.run) ?? (model.archive ? undefined : forecasts.models[modelKey]),
  };
}

function overlayForecast(domain, run) {
  return runOptions(modelKey, domain).find((forecast) => forecast.run === run);
}

const runSignature = (run) => [run.run, run.layers?.sha256].join('/');

applyAppearance();
updateLegend();

function setStatus(message, warning = false) {
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  status.classList.toggle('warn', warning);
}

function reconcileModel(preferred) {
  clearTimeout(seekTimeout);
  clearTimeout(prefetchTimeout);
  indexRequest?.abort();
  showPresetStatus('');
  const available = runOptions(modelKey);
  const remembered = selectedRuns[mode][modelKey];
  const pair = archivePairByModel[modelKey];
  const missingDomain = remembered && !available.some((run) => run.run === remembered) &&
    Object.values(pair ?? {}).some((run) => run.run === remembered);
  model = available.find((run) => run.run === remembered) ?? (missingDomain ? undefined : available[0]);
  if (remembered && !missingDomain && model?.run !== remembered) delete selectedRuns[mode][modelKey];
  timeFrames = model ? mapFrames(model, modelKey) : [];
  archivePoint = new Map();
  for (const key of Object.keys(MODEL)) byId(key).setAttribute('aria-pressed', key === modelKey);
  updateElementControls();
  renderRunControl();
  loadRunCatalog(modelKey);
  profileMode.disabled = !model;
  if (!model) setProfileMode(false);
  if (!model) {
    ++activeDraw;
    showHover(null);
    timeControl.replaceChildren();
    for (const control of [timeControl, timeline, play, byId('previous'), byId('next')]) control.disabled = true;
    for (const id of ['ft', 'first-ft', 'last-ft', 'period']) byId(id).textContent = '—';
    byId('caption-model').textContent = MODEL[modelKey].label + ' · ' + MODE_LABELS[mode];
    byId('window').textContent = '配信データなし';
    pointPanel.hidden = true;
    paintSelectedFrame();
    updateLegend();
    setStatus(missingDomain ? 'この初期値では配信なし' : '上層データの配信待ち', true);
    updateLayerStatus(mode === 'indices' ? '同じ初期値の地上・高層データがそろっていません。' : missingDomain ? '選んだ初期値に' + (mode === 'upper' ? '上層' : '地上') +
      'データがありません。別の初期値を選んでください。' : 'このモデルの上層データはまだありません。', true);
    return;
  }
  showStatus();
  chooseTimes(preferred);
}

function showStatus() {
  if (!model) return;
  if (model.archive) {
    const source = model.archive.source;
    setStatus('過去予報 · ' + (source === 'data_spatial' ? '直近7日（data_spatial）' : '7日より前（data_run）'));
  } else if (model.run !== runOptions(modelKey)[0].run) {
    setStatus('過去の初期値を表示中');
  } else {
    const stale = Date.now() - Date.parse(model.run) > MODEL[modelKey].age * HOUR;
    setStatus(stale ? '新しい初期値の配信待ち' : '', stale);
  }
}

function updateElementControls() {
  presetControls.disabled = !model;
  const upper = mode === 'upper';
  for (const [domain, id] of Object.entries(ELEMENT_CONTROLS)) {
    byId(domain).setAttribute('aria-pressed', mode === domain);
    byId(id).hidden = mode !== domain;
  }
  byId('upper-level-control').hidden = !upper;
  byId('upper-elements').disabled = upper && !model;
  byId('index-elements').disabled = !model;

  const levels = Object.keys(model?.levels ?? {}).map(Number).sort((a, b) => b - a);
  const archive = model?.archive;
  const missing = archive?.missing ?? [];
  level = upper ? (levels.includes(preferredLevel) ? preferredLevel :
    levels.includes(DEFAULT_LEVEL) ? DEFAULT_LEVEL : levels[0]) : undefined;
  levelControl.replaceChildren(...[...levels, ...missing].sort((a, b) => b - a).map((value) => {
    const option = new Option(value + ' hPa' + (missing.includes(value) ? ' ・ 配信なし' : ''), value);
    option.disabled = missing.includes(value);
    return option;
  }));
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
  const controls = byId(ELEMENT_CONTROLS[mode]);
  const inputs = Array.from(controls.querySelectorAll('input[type="radio"]'));
  const messages = [];
  if (upper && missing.length) messages.push(missing.join('・') + ' hPa はこの初期値で配信されていません。');
  for (const input of inputs) {
    const label = input.parentElement;
    const original = (label.dataset.availableText ??= label.querySelector('span').textContent);
    if (label.dataset.archiveDisabled === 'true') {
      input.disabled = label.hidden;
      delete label.dataset.archiveDisabled;
    }
    const reason = !label.hidden && archive ? archive.reason(level, input.value) : '';
    if (reason) {
      input.disabled = true;
      label.dataset.archiveDisabled = 'true';
    }
    label.title = reason;
    const tag = label.querySelector('span');
    tag.textContent = original + (reason ? '（配信なし）' : '');
    if (reason && input.value === element && !messages.includes(reason)) messages.push(tag.textContent + '。' + reason);
  }
  const notice = byId('archive-notice');
  notice.textContent = messages.join(' ');
  notice.hidden = !messages.length;
  if (inputs.find((input) => input.value === element)?.disabled) {
    element = inputs.find((input) => !input.disabled)?.value ?? (upper ? 'height' : 'rain');
  }
  if (mode === 'indices') {
    indexControl.value = element;
    const hasParcel = element !== 'ssi' && element !== 'pw';
    byId('index-parcel-control').hidden = !hasParcel;
    if (hasParcel) {
      const choices = [
        ...Object.entries(INDEX_PARCELS).map(([id, name]) =>
          new Option(element === 'cape' ? ELEMENTS['cape_' + id].name : name, id)),
        ...PARCEL_PRESSURES.filter((p) => levels.includes(p)).map((p) => new Option(p + ' hPa', 'p' + p)),
      ];
      indexParcel.replaceChildren(...choices);
      indexParcel.value = choices.some(({ value }) => value === preferredParcel) ? preferredParcel : 'sfc';
      element += '_' + indexParcel.value;
    }
  } else {
    controls.querySelector('input[value="' + element + '"]').checked = true;
  }
  byId('wind-options').hidden = element !== 'wind';
  byId('rain-period').hidden = !isAccumulation();
  byId('period-kind').textContent = element === 'snow_total' ? '降雪の積算期間' : '降水の積算期間';
  windColor.parentElement.hidden = windMode !== 'animate';
  windColor.value = baseWindColors.get(level) ?? WIND_PARTICLE_COLOR;
  byId('opacity').value = baseOpacityByField.get(baseOpacityKey()) ?? (element === 'wind' ? 65 : 90);
  applyAppearance();
}

function chooseTimes(preferred) {
  const now = Date.now();
  const target = preferred ? Date.parse(preferred) : now;
  const frames = timeFrames;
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
}

function changeTime(position) {
  if (!model || !timeFrames[position]) return;
  ++activeDraw;
  indexRequest?.abort();
  showPresetStatus('');
  index = position;
  const frame = timeFrames[index];
  requestedEnd = frame.end;
  timeControl.selectedIndex = index;
  timeline.value = String(index);
  const label = jst(frame.end) + ' JST';
  const forecastHour = 'FT' + ft(frame);
  timeline.setAttribute('aria-valuetext', label + '、' + forecastHour);
  byId('ft').textContent = forecastHour;
  byId('previous').disabled = index === 0;
  byId('next').disabled = index >= timeFrames.length - 1;
  byId('caption-model').textContent = MODEL[modelKey].label + ' · ' + forecastHour;
  byId('period').textContent = label;
  const start = new Date(Date.parse(frame.end) - model.interval * HOUR);
  const startLabel = dayOnly.format(start) === dayOnly.format(new Date(frame.end)) ? timeOnly.format(start) : jst(start);
  const spec = ELEMENTS[element];
  byId('window').textContent = level || isInitialTime() ? fieldLabel() : spec.accumulated
    ? startLabel + '〜' + timeOnly.format(new Date(frame.end)) + ' の' + fieldLabel()
    : [spec.detail, spec.name].filter(Boolean).join(' · ');
  if (isAccumulation()) updateRainCaption();
  canvas.setAttribute('aria-label', MODEL[modelKey].label + ' の' + fieldLabel() + '地図 ' + label);
  showHover(null);
  paintSelectedFrame();
  const blank = isInitialTime() && needsElapsedTime(element);
  const fields = blank || isAccumulation() ? null : currentBaseData();
  if (!blank && (isAccumulation() ? !periodMatches() : !fields)) {
    loadSelectedFields();
    queueAdjacentFrames();
    return;
  }
  updateLayerStatus(indexAvailabilityMessage(fields));
  queueAdjacentFrames();
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
}

function fieldLabel() {
  if (['rain', 'snow', 'rain_snow'].includes(element)) {
    return (model ? model.interval + '時間' : '') + ELEMENTS[element].name;
  }
  if (element === 'pressure') return ELEMENTS.pressure.detail;
  return (level ? level + ' hPa · ' : '') + ELEMENTS[element].name;
}

function updateLegend() {
  const spec = elementScale(element, level);
  const { unit, gradientTicks } = spec;
  const combined = element === 'rain_snow';
  const legend = byId('legend');
  legend.classList.toggle('dense-legend', element === 'wind' && unit !== 'kt');
  legend.classList.toggle('gradient-legend', Boolean(gradientTicks));
  byId('unit').textContent = combined ? '降水量（mm）' : element === 'pressure' ? '等圧線（hPa）' : fieldLabel() + '（' + unit + '）';
  const isobarLegend = ISOBAR_INTERVAL + ' hPa間隔';
  byId('legend-detail').textContent = element === 'omega' ? '− 上昇 ／ ＋ 下降'
    : element === 'wet_area' ? 'T−Td < 3 ℃ · 露点に近いほど白'
    : element.startsWith('cape_') ? '0は無着色 · 灰色は欠測'
    : /^(lfc|el)_/.test(element) ? 'なしは無着色 · 灰色は欠測'
    : element === 'pw' ? '地表〜300 hPa · 推定'
    : vorticityElements.has(element) ? '青は負 ／ 赤は正'
    : element === 'pressure' ? isobarLegend
    : unit === 'kt' ? '等風速線 ' + ISOTACH_INTERVAL + ' kt間隔' : '灰色　欠測';
  const thermalLegend = byId('thermal-contour-legend');
  thermalLegend.hidden = element !== 'theta_e' && element !== 'upper_temperature';
  thermalLegend.textContent = element === 'theta_e' ? '相当温位線 ' + THETA_E_INTERVAL + ' K間隔'
    : '等温線 ' + TEMPERATURE_INTERVAL + ' ℃間隔';
  renderScale(spec, byId('legend-bar'), byId('legend-ticks'), vorticityElements.has(element));
  byId('snow-legend').hidden = !combined;
  if (combined) renderScale(elementScale('snow'), byId('snow-legend-bar'), byId('snow-legend-ticks'));
}

function renderScale({ colors, limits, unit, gradientTicks, nearest, positiveOnly, legendBreak, snowPattern }, bar, ticks, signed) {
  const previous = ticks.nextElementSibling;
  if (previous?.classList.contains('legend-continuation')) previous.remove();
  bar.hidden = ticks.hidden = !colors;
  bar.classList.toggle('snow-legend-bar', Boolean(snowPattern));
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
  if (!legendBreak) {
    renderSteppedScale({ colors, limits, unit, nearest, positiveOnly }, bar, ticks);
    return;
  }
  renderSteppedScale({ colors: colors.slice(0, legendBreak), limits: limits.slice(0, legendBreak),
    unit, nearest, positiveOnly }, bar, ticks, false);
  const continuation = document.createElement('div');
  continuation.className = 'legend-continuation';
  const nextBar = document.createElement('div');
  nextBar.className = 'legend-bar';
  const nextTicks = document.createElement('div');
  nextTicks.className = 'legend-ticks';
  continuation.setAttribute('aria-hidden', 'true');
  continuation.append(nextBar, nextTicks);
  ticks.after(continuation);
  renderSteppedScale({ colors: colors.slice(legendBreak), limits: limits.slice(legendBreak), unit, nearest }, nextBar, nextTicks);
}

function renderSteppedScale({ colors, limits, unit, nearest, positiveOnly }, bar, ticks, openEnded = true) {
  bar.style.backgroundImage = '';
  bar.replaceChildren(...colors.map((color) => {
    const swatch = document.createElement('i');
    swatch.style.backgroundColor = color;
    return swatch;
  }));
  ticks.replaceChildren(...limits.map((limit, i) => {
    const tick = document.createElement('span');
    const bounded = unit === '%' && limit === 100;
    tick.textContent = positiveOnly && i === 0 ? '>0' : nearest ? String(limit).replace('-', '−')
      : limit + (openEnded && i === limits.length - 1 && !bounded ? '+' : '');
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

function isInitialTime(position = index) {
  return timeFrames[position]?.end === model?.run;
}

function usesFrameData(position = index) {
  return Boolean(model && (mode === 'indices' || model.archive ||
    !model.frames.some(({ end }) => end === timeFrames[position]?.end)));
}

function primaryWeatherRequest(position) {
  return { model, element, level, domain: mode, end: usesFrameData(position) ? timeFrames[position].end : undefined };
}

function currentBaseData(position = index) {
  return readWeatherFields(primaryWeatherRequest(position));
}

function valuesFor(position) {
  if (isInitialTime(position) && needsElapsedTime(element)) return {};
  if (isAccumulation()) return periodMatches() ? rainPeriod.fields : {};
  const fields = currentBaseData(position) ?? {};
  if (usesFrameData(position)) return fields;
  const end = timeFrames[position]?.end;
  const at = model.frames.findIndex((frame) => frame.end === end);
  return at < 0 ? {} : elementFrame(model, at, element, fields);
}

function primaryGrid() {
  return element === 'pw' ? currentBaseData()?.grid ?? model.grid : model.grid;
}

function paintSelectedFrame() {
  if (!model) {
    map.setFrame(undefined, '', element, {}, windMode, level, overlayStack.prepare(null, overlayForecast));
    return;
  }
  const frame = timeFrames[index];
  const signature = isAccumulation()
    ? (periodMatches() ? [rainPeriod.start, rainPeriod.end, model.rain_series?.sha256] : [])
    : [frame.end, level, layerReference()?.sha256];
  const id = [mode, modelKey, model.run, ...signature].join('/');
  const overlays = overlayStack.prepare(layerState(), overlayForecast);
  const hourly = modelKey === 'msm' && ft(frame) % 3 !== 0;
  const interpolated = hourly && (mode !== 'surface' || overlays.some((layer) => layer.interpolated));
  if (!isAccumulation() || isInitialTime()) {
    byId('caption-model').textContent = MODEL[modelKey].label + ' · FT' + ft(frame) + (interpolated ? ' · 上層内挿' : '');
  }
  const fields = valuesFor(index);
  map.setFrame(primaryGrid(), id, element, fields, windMode, level, overlays, windColor.value);
}

function updateLayerStatus(message, failed = false) {
  clearTimeout(loadingTimeout);
  const mapMessage = byId('map-message');
  layerStatus.hidden = !message;
  layerStatus.textContent = message;
  layerStatus.classList.toggle('warn', failed);
  mapMessage.hidden = !message;
  mapMessage.textContent = message;
}

function indexAvailabilityMessage(fields) {
  return fields && mode === 'indices' && !isInitialTime() &&
    !fields[element]?.some((_, i, values) => Number.isFinite(fieldAt(values, i)))
    ? fieldLabel() + 'が求まる格子がありません。' : '';
}

function queueLayerLoading(message, token) {
  updateLayerStatus('');
  loadingTimeout = setTimeout(() => {
    if (token !== activeDraw) return;
    layerStatus.textContent = message;
    layerStatus.hidden = false;
  }, 250);
}

async function loadSelectedFields() {
  const expected = primaryWeatherRequest(index);
  const token = ++activeDraw;
  indexRequest?.abort();
  const indices = mode === 'indices';
  const request = indices ? new AbortController() : null;
  indexRequest = request;
  if (isAccumulation()) {
    await setupRainPeriod(token);
    return;
  }
  queueLayerLoading(indices ? fieldLabel() + 'のデータを取得・計算中' : '気象データを読み込み中', token);
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
  try {
    const fields = await loadWeatherFields(expected, modelKey, request?.signal);
    if (token !== activeDraw) return;
    updateLayerStatus(indexAvailabilityMessage(fields));
    paintSelectedFrame();
    if (selectedPoint) {
      renderPoint();
      updatePointTime();
    }
  } catch (error) {
    if (token === activeDraw) {
      updateLayerStatus(usesFrameData() ? fieldLabel() + ' · ' + error.message :
        '選んだ要素のデータを取得できません。時間をおいて選び直してください。', true);
      if (selectedPoint && usesFrameData()) {
        archivePoint.set(pointKey(index), { label: '取得不可' });
        renderPoint();
        updatePointTime();
      }
    }
  }
}

function weatherFieldKey({ level, element, end }) {
  return [level, element, end].join('/');
}

function readWeatherFields(request) {
  if (!request.end && request.element === 'rain') return emptyFields;
  const fields = readyWeatherFields.get(request.model);
  const key = weatherFieldKey(request);
  const ready = fields?.get(key);
  if (ready) {
    fields.delete(key);
    fields.set(key, ready);
  }
  return ready;
}

function loadWeatherFields(request, key, signal) {
  const ready = readWeatherFields(request);
  if (ready) return Promise.resolve(ready);
  const { model, element, level, end } = request;
  if (!readyWeatherFields.has(model)) readyWeatherFields.set(model, new Map());
  if (!pendingWeatherFields.has(model)) pendingWeatherFields.set(model, new Map());
  const cached = readyWeatherFields.get(model);
  const pending = pendingWeatherFields.get(model);
  const field = weatherFieldKey(request);
  // Index requests have their own cancellation signals.
  if (!signal && pending.has(field)) return pending.get(field);
  const load = end ? loadMapFields(request, key, signal) : loadElement(model, key, level, element);
  const result = load.then((fields) => {
    cached.delete(field);
    cached.set(field, fields);
    if (cached.size > MAX_REMEMBERED_FIELDS) cached.delete(cached.keys().next().value);
    return fields;
  }).finally(() => {
    if (!signal) pending.delete(field);
  });
  if (!signal) pending.set(field, result);
  return result;
}

function queueAdjacentFrames() {
  clearTimeout(prefetchTimeout);
  if (!byId('layer-visible').checked) return;
  const token = activeDraw;
  const state = layerState();
  const positions = [index + 1, index - 1].filter((position) => timeFrames[position]);
  prefetchTimeout = setTimeout(async () => {
    for (const position of positions) {
      if (token !== activeDraw || document.hidden || !byId('layer-visible').checked) return;
      const neighbor = { ...state, end: timeFrames[position].end };
      const requests = overlayStack.prefetchRequests(neighbor, overlayForecast);
      if (mode !== 'indices' && !isAccumulation() && !currentBaseData(position) &&
          !(isInitialTime(position) && needsElapsedTime(element))) {
        requests.unshift(primaryWeatherRequest(position));
      }
      await Promise.allSettled(requests.map((request) => loadWeatherFields(request, neighbor.key)));
    }
  }, 180);
}

async function loadMapFields(request, key, signal) {
  const { model, element, end, level, domain } = request;
  if (end === model.run && needsElapsedTime(element)) return {};
  if (domain === 'indices') return loadIndexFields(request, key, signal);
  if (model.archive) return model.archive.frame(level, element, end);
  const { mapFrame } = await archiveModule();
  return mapFrame(key, domain, model.run, level, element, end);
}

async function loadIndexFields({ model, element, end }, key, signal) {
  const surface = model.surface;
  if (element === 'pw' && !surface.archive && surface.pw_series) {
    const position = surface.frames.findIndex((frame) => frame.end === end);
    if (position !== -1) {
      const series = await loadElement(surface, key, undefined, 'pw');
      signal.throwIfAborted();
      const values = elementFrame(surface, position, 'pw', series);
      if (values.pw) return { ...values, grid: series.grid };
    }
  }
  const { indexFrame } = await archiveModule();
  return indexFrame(key, model.run, end, element, signal);
}

function isAccumulation() {
  return element === 'rain_total' || element === 'snow_total';
}

function periodMatches() {
  return rainPeriod?.model === model && rainPeriod?.element === element;
}

function updateRainCaption() {
  const ready = periodMatches() && Number.isInteger(rainPeriod.end);
  const name = fieldLabel();
  if (isInitialTime()) {
    byId('caption-model').textContent = MODEL[modelKey].label + ' · FT0';
    byId('period').textContent = jst(model.run) + ' JST';
    byId('window').textContent = name;
    return;
  }
  byId('caption-model').textContent = MODEL[modelKey].label + ' · ' + name;
  byId('period').textContent = ready ? jst(rainPeriod.series.times[rainPeriod.end]) + ' JSTまで' : name;
  byId('window').textContent = ready
    ? jst(rainPeriod.series.times[rainPeriod.start]) + ' JSTから ' + (rainPeriod.end - rainPeriod.start) * model.interval + '時間'
    : '積算期間（日本時間）';
}

async function setupRainPeriod(token) {
  if (periodMatches()) {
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
  queueLayerLoading('積算期間のデータを読み込み中', token);
  if (selectedPoint) {
    renderPoint();
    updatePointTime();
  }
  if (!model.rain_series) {
    updateLayerStatus('この初期値では積算用の降水データを利用できません。', true);
    return;
  }
  const key = modelKey;
  const periodModel = model;
  const periodElement = element;
  try {
    let series = await (periodModel.archive ? periodModel.archive.rainSeries() : loadRainSeries(periodModel, key));
    if (token !== activeDraw) return;
    if (periodElement === 'snow_total') {
      const { surfaceTemperatureSeries } = await archiveModule();
      const temperature = await surfaceTemperatureSeries(key, periodModel.run, series.times.slice(1));
      series = { ...series, temperature };
    }
    if (token !== activeDraw) return;
    rainPeriod = { model, element, series };
    const { start, end } = defaultRainPeriod(series.times, model.interval, timeFrames[index].end);
    rainStart.replaceChildren(...series.times.slice(0, -1).map((time, i) => new Option(jst(time), i)));
    rainStart.value = String(start);
    rainStart.disabled = rainEnd.disabled = false;
    updateLayerStatus('');
    updateRainPeriod(end);
  } catch {
    if (token === activeDraw) updateLayerStatus(periodElement === 'snow_total'
      ? '積算に必要な同じ初期値の降水量・地上気温を取得できません。別の初期値でお試しください。'
      : model.archive ? 'data_run の積算に必要な降水量が揃っていないか、取得できませんでした。' :
      '積算期間のデータを取得できません。時間をおいて選び直してください。', true);
  }
}

function updateRainPeriod(preferredEnd) {
  if (!isAccumulation() || !periodMatches()) return;
  const { series } = rainPeriod;
  const start = Number(rainStart.value);
  const end = Math.max(start + 1, preferredEnd ?? Number(rainEnd.value));
  rainEnd.replaceChildren(...series.times.slice(start + 1).map((time, i) => new Option(jst(time), start + 1 + i)));
  rainEnd.value = String(end);
  if (start !== rainPeriod.start || end !== rainPeriod.end) {
    rainPeriod.start = start;
    rainPeriod.end = end;
    rainPeriod.fields = { [element]: element === 'snow_total'
      ? totalSnowfall(series, start, end) : totalPrecipitation(series, start, end) };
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
  cancelRunSelection();
  stopPlayback();
  clearPoint(false);
  setProfileMode(false);
  profile.close();
  modelKey = DEFAULT_MODEL;
  mode = 'surface';
  selectedRuns.surface = {};
  selectedRuns.upper = {};
  selectedRuns.indices = {};
  preferredParcel = 'sfc';
  archivePairByModel = {};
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
  if (!point || !model || !byId('inspect').checked || profileMode.getAttribute('aria-pressed') === 'true' ||
      (isInitialTime() && needsElapsedTime(element))) {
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
  if (!model) return;
  if (profileMode.getAttribute('aria-pressed') === 'true') {
    clearPoint(false);
    stopPlayback();
    map.setPin(point, false);
    profileMap.copyDisplayFrom(map);
    profileMap.centerOn(point, map.view.scale);
    profileMap.setPin(point);
    byId('profile-map-context').textContent = fieldLabel() + ' · ' + byId('period').textContent;
    profile.open({ point, key: modelKey, run: model.run, interval: model.surface?.interval ?? model.interval,
      label: MODEL[modelKey].label, coordinates: coords(point), hour: ft(timeFrames[index]) });
    return;
  }
  if (!byId('inspect').checked) return;
  selectedPoint = point;
  archivePoint = new Map();
  renderPoint();
  updatePointTime();
  map.setPin(point, true);
}

function selectProfileLocation(point) {
  if (!profile.selectLocation(point, coords(point))) return;
  profileMap.setPin(point);
  map.setPin(point, false);
}

function setProfileMode(enabled) {
  profileMode.setAttribute('aria-pressed', String(enabled));
  canvas.classList.toggle('sounding-select', enabled);
  if (enabled) showHover(null);
}

function clearPoint(returnFocus) {
  if (!selectedPoint) return;
  selectedPoint = undefined;
  pointPanel.hidden = true;
  map.setPin(null);
  if (returnFocus) canvas.focus({ preventScroll: true });
}

function pointKey(position) {
  return [element, level, position].join('/');
}

function renderPoint() {
  const cell = cellIndex(primaryGrid(), selectedPoint);
  byId('point-coords').textContent = coords(selectedPoint);
  const source = MODEL[modelKey].label + ' · 初期値 ' + jst(model.run);
  byId('point-note').textContent = cell ? source + ' · 最寄り格子 ' + coords(cell.coordinates) +
    (usesFrameData() ? ' · 時刻を選ぶとその時刻の値を取得' : '') : source + ' · 図の格子データ範囲外';
  pointScroll.hidden = isAccumulation();
  pointPanel.hidden = false;
  if (isAccumulation()) return;
  if (usesFrameData() && currentBaseData()) archivePoint.set(pointKey(index), reading(element, valuesFor(index), cell, level));
  pointValues = timeFrames.map((_, i) => {
    if (isInitialTime(i) && needsElapsedTime(element)) return { label: '—' };
    if (usesFrameData(i) && cell) return archivePoint.get(pointKey(i)) ?? { label: i === index ? '読込中' : '未読込' };
    return reading(element, valuesFor(i), cell, level);
  });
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
  for (const [position, frame] of timeFrames.entries()) {
    const column = document.createElement('th');
    column.scope = 'col';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = jst(frame.end);
    button.addEventListener('click', () => seek(position));
    column.append(button);
    heading.append(column);
    const cellElement = document.createElement('td');
    const { label, value, colorElement = element } = pointValues[position];
    cellElement.textContent = label;
    const color = Number.isFinite(value) ? colorFor(colorElement, value, level) : null;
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
  if (isAccumulation()) {
    const cell = cellIndex(model.grid, selectedPoint);
    byId('point-current').textContent = fieldLabel() + '  ' +
      (isInitialTime() ? '—' : reading(element, valuesFor(index), cell, level).label);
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
  if (index >= timeFrames.length - 1) changeTime(0);
  play.textContent = 'Ⅱ 停止';
  play.setAttribute('aria-pressed', 'true');
  playback = setInterval(() => {
    if (usesFrameData() && !isAccumulation() && !currentBaseData() && !(isInitialTime() && needsElapsedTime(element))) {
      if (layerStatus.classList.contains('warn')) stopPlayback();
      return;
    }
    changeTime(index + 1);
    if (index >= timeFrames.length - 1) stopPlayback();
  }, Number(byId('speed').value));
}

function seek(position) {
  clearTimeout(seekTimeout);
  stopPlayback();
  changeTime(position);
}

function toggleControls(open) {
  const toggle = byId('controls-toggle');
  byId('controls').classList.toggle('open', open);
  toggle.setAttribute('aria-expanded', open);
  if (open) byId(modelKey).focus({ preventScroll: true });
  else {
    if (runMenu.matches(':popover-open')) runMenu.hidePopover();
    if (toggle.checkVisibility()) toggle.focus({ preventScroll: true });
  }
}

byId('controls-toggle').addEventListener('click', (event) => toggleControls(event.currentTarget.getAttribute('aria-expanded') !== 'true'));
byId('controls-close').addEventListener('click', () => toggleControls(false));
document.addEventListener('keydown', (event) => {
  if (help.open || byId('overlay-picker').open || runMenu.matches(':popover-open')) return;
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
function catalogRuns(key, domain) {
  const runs = runCatalogs.get(key)?.runs;
  if (domain !== 'indices') return runs?.[domain];
  return new Map([...(runs?.upper ?? [])].filter(([run]) =>
    runs?.surface?.has(run) || runOptions(key, 'surface').some((record) => record.run === run)));
}

function renderRunControl() {
  const catalog = runCatalogs.get(modelKey);
  const selection = pendingRun?.run ?? model?.run ?? selectedRuns[mode][modelKey] ?? '';
  const missingRun = !model && !pendingRun ? selection : '';
  const available = runOptions(modelKey);
  const names = new Set(catalogRuns(modelKey, mode)?.keys());
  for (const run of available) names.add(run.run);
  if (selection) names.add(selection);
  const days = [...names].sort().reverse();
  const latestRun = days.find((run) => run !== missingRun);
  latestRunButton.value = latestRun ?? '';
  latestRunButton.disabled = !latestRun || pendingRun?.run === latestRun;
  const key = [modelKey, mode, missingRun, ...days].join('/');
  if (runListKey !== key) {
    const groups = new Map();
    const previousActive = activeRunItem?.dataset.run;
    activeRunItem = undefined;
    selectedRunItem = undefined;
    runItems = days.map((run, i) => {
      const month = monthAndYear.format(new Date(run));
      if (!groups.has(month)) {
        const group = document.createElement('div');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', month);
        const heading = document.createElement('div');
        heading.className = 'run-group-title';
        heading.setAttribute('aria-hidden', 'true');
        heading.textContent = month;
        group.append(heading);
        groups.set(month, group);
      }
      const suffix = run === missingRun ? ' ・ 配信なし' : '';
      const choice = document.createElement('div');
      choice.setAttribute('role', 'option');
      choice.setAttribute('aria-selected', 'false');
      choice.dataset.run = run;
      choice.id = 'run-option-' + i;
      choice.textContent = jst(run) + ' JST' + suffix;
      groups.get(month).append(choice);
      return choice;
    });
    runMenu.replaceChildren(...groups.values());
    runListKey = key;
    if (runMenu.matches(':popover-open')) {
      highlightRun(runItems.find((item) => item.dataset.run === previousActive || item.dataset.run === selection));
    }
  }
  runControl.disabled = days.length < 2 && !missingRun;
  const selected = runItems.find((item) => item.dataset.run === selection);
  if (selectedRunItem !== selected) {
    selectedRunItem?.setAttribute('aria-selected', 'false');
    selected?.setAttribute('aria-selected', 'true');
    selectedRunItem = selected;
  }
  runValue.textContent = selected?.textContent ?? '選択できる初期値なし';
  const message = runProblem || (pendingRun ? jst(pendingRun.run) + ' JSTの予報を読み込み中' :
    catalog?.failed ? '過去の初期値一覧を取得できませんでした。' :
      catalog?.pending && !catalog.runs ? '過去の初期値一覧を読み込み中' : '');
  runCatalogStatus.textContent = message;
  runCatalogStatus.hidden = !message;
  runCatalogStatus.classList.toggle('warn', Boolean(runProblem || catalog?.failed));
}

function positionRunMenu() {
  const rect = runControl.getBoundingClientRect();
  const viewportHeight = document.documentElement.clientHeight;
  const below = viewportHeight - rect.bottom - 12;
  const above = rect.top - 12;
  const openBelow = below >= 260 || below >= above;
  const height = Math.min(380, openBelow ? below : above);
  runMenu.style.left = rect.left + 'px';
  runMenu.style.width = rect.width + 'px';
  runMenu.style.maxHeight = Math.max(40, height) + 'px';
  runMenu.style.top = openBelow ? rect.bottom + 4 + 'px' : 'auto';
  runMenu.style.bottom = openBelow ? 'auto' : viewportHeight - rect.top + 4 + 'px';
}

function highlightRun(item) {
  activeRunItem?.classList.remove('run-active');
  activeRunItem = item ?? runItems[0];
  if (!activeRunItem) return;
  activeRunItem.classList.add('run-active');
  runMenu.setAttribute('aria-activedescendant', activeRunItem.id);
  const rect = activeRunItem.getBoundingClientRect();
  const menu = runMenu.getBoundingClientRect();
  if (rect.top < menu.top) runMenu.scrollTop += rect.top - menu.top - 4;
  if (rect.bottom > menu.bottom) runMenu.scrollTop += rect.bottom - menu.bottom + 4;
}

function chooseRunItem(item) {
  if (!item) return;
  runMenu.hidePopover();
  runControl.focus({ preventScroll: true });
  selectRun(item.dataset.run);
}

runMenu.addEventListener('beforetoggle', (event) => {
  if (event.newState === 'open') positionRunMenu();
});
runMenu.addEventListener('toggle', () => {
  const open = runMenu.matches(':popover-open');
  runControl.setAttribute('aria-expanded', String(open));
  if (!open) return;
  highlightRun(selectedRunItem);
  runMenu.focus({ preventScroll: true });
});
runMenu.addEventListener('click', (event) => chooseRunItem(event.target.closest('[data-run]')));
runMenu.addEventListener('keydown', (event) => {
  const position = Math.max(0, runItems.indexOf(activeRunItem));
  const page = Math.max(1, Math.floor(runMenu.clientHeight / (activeRunItem?.offsetHeight || 32)) - 1);
  const jumps = { ArrowDown: position + 1, ArrowUp: position - 1, Home: 0, End: runItems.length - 1,
    PageUp: position - page, PageDown: position + page };
  if (Object.hasOwn(jumps, event.key)) {
    event.preventDefault();
    highlightRun(runItems[Math.max(0, Math.min(runItems.length - 1, jumps[event.key]))]);
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    chooseRunItem(activeRunItem);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    runMenu.hidePopover();
    runControl.focus({ preventScroll: true });
  }
});
runMenu.addEventListener('focusout', (event) => {
  if (event.relatedTarget && !runMenu.contains(event.relatedTarget) && runMenu.matches(':popover-open')) runMenu.hidePopover();
});
for (const [target, event] of [[window, 'resize'], [byId('controls'), 'scroll']]) {
  target.addEventListener(event, () => {
    if (runMenu.matches(':popover-open')) positionRunMenu();
  });
}

function loadRunCatalog(key) {
  const entry = runCatalogs.get(key) ?? {};
  if (entry.pending || (entry.expires ?? 0) > Date.now()) return;
  runCatalogs.set(key, entry);
  const latest = { surface: surfaceRuns(key)[0]?.run, upper: forecasts.upper?.[key]?.[0]?.run };
  entry.pending = archiveModule().then(({ historyCatalog }) => historyCatalog(key, latest)).then((runs) => {
    entry.runs = runs;
    entry.failed = false;
    entry.expires = Date.now() + 10 * 60 * 1000;
  }).catch(() => {
    entry.failed = true;
    entry.expires = Date.now() + 30000;
  }).finally(() => {
    entry.pending = null;
    if (key === modelKey) renderRunControl();
  });
  if (key === modelKey) renderRunControl();
}

function cancelRunSelection() {
  pendingRun = undefined;
  runProblem = '';
}

async function selectRun(run) {
  cancelRunSelection();
  stopPlayback();
  const key = modelKey;
  const domain = mode;
  const available = runOptions(key, domain);
  const currentPair = archivePairByModel[key];
  if (available.some((item) => item.run === run)) {
    if (domain === 'indices') {
      selectedRuns.indices[key] = run === available[0]?.run ? '' : run;
      reconcileModel(requestedEnd);
      return;
    }
    if (currentPair?.[domain]?.run === run) {
      for (const layer of Object.keys(selectedRuns)) selectedRuns[layer][key] = run;
      reconcileModel(run);
      return;
    }
    selectedRuns[domain][key] = run === available[0]?.run ? '' : run;
    const other = domain === 'upper' ? 'surface' : 'upper';
    if (currentPair?.[other] && selectedRuns[other][key] === currentPair[other].run) delete selectedRuns[other][key];
    reconcileModel(requestedEnd);
    return;
  }
  const candidate = catalogRuns(key, domain)?.get(run);
  if (!candidate) {
    renderRunControl();
    return;
  }
  const request = { run };
  pendingRun = request;
  renderRunControl();
  try {
    const { openHistory } = await archiveModule();
    const pair = await openHistory(key, candidate);
    if (pendingRun !== request) return;
    if (domain === 'indices' ? !pair.surface || !pair.upper : !pair[domain]) {
      runProblem = jst(run) + ' JSTの' + (domain === 'indices' ? '同じ初期値の地上・高層' : domain === 'upper' ? '上層' : '地上') + 'データは配信されていません。';
      return;
    }
    pendingRun = undefined;
    archivePairByModel[key] = pair;
    for (const layer of Object.keys(selectedRuns)) selectedRuns[layer][key] = run;
    reconcileModel(run);
  } catch {
    if (pendingRun !== request) return;
    runProblem = jst(run) + ' JSTの予報を取得できませんでした。初期値を選び直してください。';
  } finally {
    if (pendingRun === request) {
      pendingRun = undefined;
      renderRunControl();
    }
  }
}

function showPresetStatus(message, warning = false) {
  if (presetStatus.textContent !== message) presetStatus.textContent = message;
  presetStatus.hidden = !message;
  presetStatus.classList.toggle('warn', warning);
}

function applyWeatherPreset({ primary, overlays, description }) {
  if (!model) return;
  const run = model.run;
  const currentTime = Date.parse(timeFrames[index].end);
  const layers = [primary, ...overlays];
  const domains = new Set(layers.map(({ domain }) => domain));
  const byDomain = Object.fromEntries([...domains].map((domain) => [domain, overlayForecast(domain, run)]));
  for (const layer of layers) {
    const { domain, level } = layer;
    const { field, name } = layer.choice ?? layer;
    const forecast = byDomain[domain];
    if (!forecast) {
      showPresetStatus('この初期値の' + (domain === 'upper' ? '上層' : '地上') + 'データがありません。', true);
      return;
    }
    const reason = forecast.archive?.reason(level, field);
    if (reason || (level && !forecast.levels?.[level])) {
      showPresetStatus((level ? level + ' hPaの' : '') + name + 'を表示できません。' +
        (reason || 'この初期値では配信されていません。'), true);
      return;
    }
  }
  const shared = mapFrames(byDomain[primary.domain], modelKey).filter(({ end }) =>
    Object.values(byDomain).every((forecast) => isForecastTime(forecast, modelKey, end)));
  if (!shared.length) {
    showPresetStatus('表示に使える予報時刻がありません。', true);
    return;
  }
  const nearest = shared.reduce((best, frame) =>
    Math.abs(Date.parse(frame.end) - currentTime) <= Math.abs(Date.parse(best.end) - currentTime) ? frame : best);
  cancelRunSelection();
  stopPlayback();
  mode = primary.domain;
  selectedRuns[mode][modelKey] = run === runOptions(modelKey)[0]?.run ? '' : run;
  selectedElements[mode] = primary.field;
  if (primary.level) preferredLevel = primary.level;
  baseOpacityByField.delete([mode, primary.level ?? '', primary.field].join('/'));
  byId('layer-visible').checked = true;
  overlayStack.replaceOverlays(overlays);
  reconcileModel(nearest.end);
  const adjustedTime = Date.parse(nearest.end) === currentTime ? '' :
    ' 予報時刻を ' + jst(nearest.end) + ' JST に合わせました。';
  showPresetStatus(description + adjustedTime);
}

for (const button of presetControls.querySelectorAll('[data-weather-preset]')) {
  button.addEventListener('click', () => applyWeatherPreset(WEATHER_PRESETS[button.dataset.weatherPreset]));
}

for (const key of Object.keys(MODEL)) {
  byId(key).addEventListener('click', () => {
    if (!forecasts || key === modelKey) return;
    cancelRunSelection();
    stopPlayback();
    modelKey = key;
    reconcileModel(requestedEnd);
  });
}
for (const choice of Object.keys(MODE_LABELS)) {
  byId(choice).addEventListener('click', () => {
    if (!forecasts || choice === mode) return;
    cancelRunSelection();
    stopPlayback();
    if (choice === 'indices' && model) {
      const available = runOptions(modelKey, choice);
      if (available.some(({ run }) => run === model.run)) {
        selectedRuns.indices[modelKey] = model.run === available[0].run ? '' : model.run;
      }
    }
    mode = choice;
    reconcileModel(requestedEnd);
  });
}
runControl.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  if (!runMenu.matches(':popover-open')) runControl.click();
});
runControl.addEventListener('focus', () => { if (forecasts) loadRunCatalog(modelKey); });
latestRunButton.addEventListener('click', () => selectRun(latestRunButton.value));
levelControl.addEventListener('change', () => {
  showPresetStatus('');
  preferredLevel = Number(levelControl.value);
  updateElementControls();
  updateLegend();
  changeTime(index);
});
timeControl.addEventListener('change', () => seek(timeControl.selectedIndex));
timeline.addEventListener('input', () => {
  const position = Number(timeline.value);
  if (usesFrameData(position) && !isAccumulation() && !currentBaseData(position) &&
      !(isInitialTime(position) && needsElapsedTime(element))) {
    stopPlayback();
    clearTimeout(seekTimeout);
    seekTimeout = setTimeout(() => seek(position), 90);
  } else {
    seek(position);
  }
});
timeline.addEventListener('change', () => {
  if (model && index !== Number(timeline.value)) seek(Number(timeline.value));
});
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
profileMode.addEventListener('click', () => {
  const enabled = profileMode.getAttribute('aria-pressed') !== 'true';
  setProfileMode(enabled);
  if (enabled) canvas.focus({ preventScroll: true });
});
viewerReset.addEventListener('click', resetViewer);
byId('zoom-in').addEventListener('click', () => map.zoom(1.45));
byId('zoom-out').addEventListener('click', () => map.zoom(1 / 1.45));
byId('layer-visible').addEventListener('change', applyAppearance);
for (const id of ['elements', 'upper-elements']) {
  byId(id).addEventListener('change', (event) => {
    showPresetStatus('');
    selectedElements[mode] = event.target.value;
    updateElementControls();
    updateLegend();
    changeTime(index);
    });
}
byId('index-elements').addEventListener('change', () => {
  if (mode !== 'indices' || !model) return;
  stopPlayback();
  selectedElements.indices = indexControl.value;
  preferredParcel = indexParcel.value || preferredParcel;
  updateElementControls();
  updateLegend();
  changeTime(index);
});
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
  loadRunCatalog(modelKey);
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
