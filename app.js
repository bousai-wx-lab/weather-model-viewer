import { columnIndex } from './point-blocks.js?v=snow-totals-1';
import { WeatherMap } from './map.js?v=place-centers-1';
import { createCurveEditor } from './curve-editor.js?v=draw-symbols-arrows';
import { createLayerStack, WEATHER_PRESETS } from './layer-stack.js?v=place-centers-1';
import { createPointProfile, municipalityAt } from './point-profile.js?v=columns2';
import { createCrossSection, sectionRoute } from './cross-section.js?v=contour-settings';
import { ELEMENTS, ISOTACH_LEVELS, MISSING, WEATHER_CLOUD_FIELDS, classifyWeather, colorFor, combinedSnowField, elementFrame, isMoistureTemperature, layerFile, loadElement, loadRainSeries, mapFrames, needsElapsedTime, reading, snowGrid, surfaceMoistureInputs, totalPrecipitation, totalSnowfall, upperMoistureInputs, usesUpperSnow } from './layers.js?v=snow-totals-1';
import { mixedCadence } from './forecast-models.js?v=model-sites-1';
import { dailyData, dailyRuns, preparedAt, preparedFrame, preparedPeriod, preparedTimes, previousPrepared, readForecast, refreshDaily, refreshPrepared, refreshPrevious, upperSnowPeriod } from './prepared.js?v=snow-totals-1';

const byId = (id) => document.getElementById(id);
const status = byId('status');
const runControl = byId('run');
const latestRunButton = byId('run-latest');
const runMenu = byId('run-menu');
const runValue = byId('run-value');
const runCatalogStatus = byId('run-catalog-status');
const runUpdate = byId('run-update');
const runSound = byId('run-sound');
const timeControl = byId('time');
const timeMode = byId('time-mode');
const timeSync = byId('time-sync');
const timeMatch = byId('time-match');
const timeline = byId('timeline');
const forecastMoveButtons = [...byId('forecast-navigation').querySelectorAll('[data-forecast-move]')];
const play = byId('play');
const playSpeed = byId('speed');
const toolsButton = byId('tools-button');
const toolsPanel = byId('tools-panel');
const soundingButton = byId('sounding-mode');
const sectionButton = byId('section-mode');
const curveButton = byId('curve-mode');
const curveToolbar = byId('curve-toolbar');
const curveEditor = createCurveEditor(curveToolbar, byId('curve-menu'), (opened) => {
  curveButton.setAttribute('aria-pressed', String(opened));
  syncMapCursor();
  renderAnalysisModes();
});
const sectionHint = byId('section-instruction');
const sectionDialog = byId('section-dialog');
const sectionToolbar = byId('section-toolbar');
const sectionReopen = byId('section-reopen');
const sectionReset = byId('section-reset');
const sectionTime = byId('section-time-select');
const sectionPrevious = byId('section-time-prev');
const sectionNext = byId('section-time-next');
const pointPanel = byId('point');
const pointTable = byId('point-table');
const pointScroll = byId('point-scroll');
const help = byId('help');
const HOUR = 3600000;
const MODEL = {
  msm: { label: 'MSM', age: 10 },
  gsm: { label: 'GSM', age: 15 },
  ecmwf: { label: 'ECMWF', age: 16 },
  gfs: { label: 'GFS', age: 15 },
};
const formatOptions = { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const dateTime = new Intl.DateTimeFormat('ja-JP', { ...formatOptions, year: 'numeric', month: 'numeric', day: 'numeric' });
const monthAndYear = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long' });
const archiveModule = () => import('./archive.js?v=snow-totals-1');

const DEFAULT_MODEL = 'msm';
const DEFAULT_PRESET = WEATHER_PRESETS['surface-precipitation-upper'];
const GROUND_SNOW_PRESET = WEATHER_PRESETS['surface-precipitation'];
const pairedRuns = new WeakMap();
let forecasts;
let selectedPoint;
let pointPane;
let pointForecast;
let profilePane;
let profileMapSession;
let sectionSelection;
let sectionNames;
function geographicNames() {
  return sectionNames ??= loadJson('section-geography.json?v=section-landmarks').catch(() => {
    sectionNames=undefined;
    return null;
  });
}
let mapGeometry;
const runCatalogs = new Map();
const sourceRuns = new Map();
const preparedRuns = new Map();
const previousRuns = new Map();
const dailyPairs = new WeakMap();
const sourcePending = new Map();
const checkedRuns = new Map();
const incomingRuns = new Map();
let forecastRefresh;
let runAudio;
let runListKey;
let runItems = [];
let activeRunItem;
let selectedRunItem;
let playback = 0;
const playingMaps = new Set();
let seekTimeout;
let sharedForecastEnd;
let matchingTime = false;
const readyWeatherFields = new WeakMap();
const pendingWeatherFields = new WeakMap();
const emptyFields = Object.freeze({});
// Keep room for the hourly gaps across the Surface preset in one MSM run.
const MAX_REMEMBERED_FIELDS = 120;
const controls = byId('controls');
const mapViewport = byId('map-viewport');
const mapCountControl = byId('map-count');
const mapScroll = byId('map-scroll');
const mapPanelChoice = byId('map-panel-choice');
const mapPanelButtons = [...mapPanelChoice.querySelectorAll('button')];
const mapTemplate = byId('map-area').cloneNode(true);
const panelTemplate = byId('map-panel').cloneNode(true);
const panes = [];
const amedasTable = 'https://www.jma.go.jp/bosai/amedas/const/amedastable.json';
let amedasRequest;
let mapCount = 1;
let panelIndex = 0;
let mapCursor;
const shownPanes = () => panes.slice(0, mapCount);
const activePane = () => panes[panelIndex];
const timeSyncEnabled = () => mapCount > 1 && timeSync.getAttribute('aria-pressed') === 'true';
const timeSyncTarget = (pane) => timeSyncEnabled() && pane.number < mapCount ? sharedForecastEnd : undefined;
const profileMap = new WeatherMap(byId('profile-map'), byId('profile-map-annotations'),
  byId('profile-map-scale'), {
    hover: () => {},
    select: selectProfileLocation,
    reset: () => { if (profileMap.pin) profileMap.centerOn(profileMap.pin); },
  });
const profile = createPointProfile(byId('profile-dialog'), archiveModule, jst, () => {
  profileMapSession?.controller?.abort();
  profileMapSession = undefined;
  profilePane?.map.setPin(null);
  if (profilePane && selectingSounding(profilePane)) profilePane.canvas.focus({ preventScroll: true });
}, (point) => profilePane.map.seaAt(point), updateProfileMapTime);
const crossSection = createCrossSection(sectionDialog, async ({ key, run, end }, signal) => {
  const { crossSectionFields } = await archiveModule();
  return crossSectionFields(key, run, end, signal);
}, async ({ key, run, end }, points, signal) => {
  const { sectionPrecipitationFrame } = await archiveModule();
  return sectionPrecipitationFrame(key, run, end, points, signal);
}, municipalityAt, geographicNames);
const sectionMap = new WeatherMap(byId('section-map'), byId('section-map-annotations'), byId('section-map-scale'), {
  hover: () => {}, select: () => {}, reset: () => fitSectionMap(),
});
function fitSectionMap() {
  const saved = sectionSelection?.mapView;
  if (!saved || !sectionMap.width || !sectionMap.height) return;
  const scale = saved.scale * Math.min(sectionMap.width / saved.width, sectionMap.height / saved.height);
  sectionMap.centerOn([saved.lon, saved.lat], scale);
}
new ResizeObserver(fitSectionMap).observe(byId('section-map'));
sectionDialog.addEventListener('close', () => {
  if (sectionDialog.open) return;
  sectionSelection?.mapRequest?.abort();
  if (sectionSelection) sectionSelection.mapRequest = null;
  if (sectionSelection?.route) sectionReopen.focus({ preventScroll: true });
});
byId('profile-map-zoom-in').addEventListener('click', () => profileMap.zoom(1.45));
byId('profile-map-zoom-out').addEventListener('click', () => profileMap.zoom(1 / 1.45));

function jst(time) {
  return dateTime.format(new Date(time));
}

async function loadJson(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error('データの取得に失敗');
  return response.json();
}

function stationCoordinate(value, limit) {
  if (!Array.isArray(value)) return NaN;
  const [degrees, minutes] = value;
  if (!Number.isInteger(degrees) || !Number.isFinite(minutes) || minutes < 0 || minutes >= 60) return NaN;
  const coordinate = degrees + Math.sign(degrees || 1) * minutes / 60;
  return Math.abs(coordinate) <= limit ? coordinate : NaN;
}

function loadAmedasStations() {
  return amedasRequest ??= (async () => {
    const response = await fetch(amedasTable, {
      credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error('アメダス地点情報を取得できません');
    const table = await response.json();
    const stations = [];
    for (const row of Object.values(table)) {
      const lon = stationCoordinate(row?.lon, 180);
      const lat = stationCoordinate(row?.lat, 90);
      if (Number.isFinite(lon + lat) && typeof row.kjName === 'string' && row.kjName.trim()) {
        stations.push({ point: [lon, lat], name: row.kjName.trim() });
      }
    }
    if (!stations.length) throw new Error('アメダス地点情報がありません');
    return stations;
  })().catch((error) => {
    amedasRequest = undefined;
    throw error;
  });
}

function appendQuantity(row, { element, level, label }, showCodes) {
  const spec = ELEMENTS[element];
  const snow = combinedSnowField(element);
  if (snow) {
    const snowfall = document.createElement('span');
    snowfall.className = 'place-snow';
    snowfall.textContent = ELEMENTS[snow].name + ' cm';
    row.append('降水量 mm ／ ', snowfall);
  } else if (spec.labels) {
    row.append(label + '（区分番号）');
    if (!showCodes) return;
    const codes = document.createElement('small');
    const names = element === 'precipitation_phase' ? ['降水なし', ...spec.labels] : spec.labels;
    const start = element === 'precipitation_phase' ? 0 : 1;
    codes.textContent = names.map((name, i) => (i + start).toFixed(1) + ' ' + name).join('　');
    row.append(codes);
  } else {
    const wind = element === 'wind';
    const unit = document.createElement('span');
    unit.className = 'quantity-unit';
    unit.textContent = wind && ISOTACH_LEVELS.includes(level) ? 'kt' : spec.unit;
    row.append((wind ? label + '速' : label) + '　', unit);
  }
}

function renderPlaceLegend(host, choices) {
  host.hidden = !choices.length;
  const key = host.closest('.place-key');
  if (key) key.hidden = host.hidden;
  host.replaceChildren();
  if (host.hidden) return;
  const heading = document.createElement('strong');
  heading.textContent = choices.length > 1 ? '地点の予報値（上から順に）' : '地点の予報値';
  host.append(heading);
  choices.forEach((choice, index) => {
    const row = document.createElement('div');
    if (choices.length > 1) row.append((index + 1) + '行目　');
    appendQuantity(row, choice, true);
    host.append(row);
  });
}

function renderMapQuantities(host, map, options) {
  const rows = map.placeValues;
  const blocks = [];
  for (const choice of options) {
    const { element, level } = choice;
    const layer = map.weatherOverlays.find(l => l.element === element && l.level === level && l.fields);
    if (!layer) continue;
    const index = rows.findIndex(row => row.key === choice.key);
    // User-defined totals have their own time window, independent of the
    // forecast clock. Keep it visible even with point readings turned off.
    if (index < 0 && !layer.periodLabel && (rows.length || (options.length > 1 && !layer.periodBounds))) continue;
    const block = document.createElement('div');
    if (index >= 0 && rows.length > 1) block.append((index + 1) + '行目　');
    appendQuantity(block, choice, false);
    if (layer.periodBounds) {
      const [start, end] = layer.periodBounds.map(t => new Date(t));
      const hours = (end - start) / 3600000;
      const duration = document.createElement('span');
      duration.className = 'quantity-duration';
      const type = element === 'shortwave' ? '平均' : element === 'precipitation_phase' ? '' : '積算';
      duration.textContent = hours + '時間' + type;
      const range = document.createElement('div');
      range.className = 'quantity-range';
      const from = document.createElement('span'), to = document.createElement('span');
      from.textContent = jst(start) + ' 〜';
      to.textContent = jst(end) + ' JST';
      range.append(from, ' ', to);
      block.append(' ', duration, range);
    }
    blocks.push(block);
  }
  host.hidden = !blocks.length;
  host.replaceChildren(...blocks);
}

function bindPlaceValues({ get, map, stack }) {
  const places = get('place-labels'), stations = get('amedas-visible');
  const group = get('place-values'), toggle = get('place-value-toggle');
  const settings = get('place-value-settings'), list = get('place-value-choices');
  const status = get('place-value-status');
  let choices = [], signature;
  const selected = new Set();

  function syncSelection() {
    const rows = choices.filter(c => selected.has(c.key));
    map.setPlaceValues(rows);
    renderPlaceLegend(get('place-legend'), rows);
  }

  function update() {
    group.hidden = !places.checked && !stations.checked;
    settings.hidden = !toggle.checked;
    get('place-value-note').hidden = !stations.checked;
    const enabled = !group.hidden && toggle.checked;
    const active = stack.valueChoices();
    const options = enabled ? active : [];
    const next = JSON.stringify(options.map(option => option.key));
    if (signature !== next) {
      signature = next;
      choices = options;
      if (enabled && choices.length) {
        for (const key of selected) if (!choices.some(c => c.key === key)) selected.delete(key);
        if (!selected.size) {
          const preferred = choices.find(c => ['rain_total', 'snow_total', 'snow_upper_total'].includes(c.element)) ??
            choices.find(c => combinedSnowField(c.element) || ['rain', 'precipitation_phase'].includes(c.element)) ??
            choices.find(c => c.element !== 'wind' && c.element !== 'pressure') ?? choices[0];
          selected.add(preferred.key);
        }
      }
      list.replaceChildren(...choices.map(({ key, label }) => {
        const row = document.createElement('label');
        row.className = 'check';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = key;
        input.checked = selected.has(key);
        row.append(input, label);
        return row;
      }));
      get('place-value-label').hidden = !choices.length;
      syncSelection();
    }
    renderMapQuantities(get('map-quantities'), map, active);
    if (!enabled) return;
    const message = !choices.length ? '気象レイヤーを追加してください。' :
      !selected.size ? '表示する要素を選んでください。' :
      !map.placeValueLayers().length ? '選択した要素が地図に表示されると、地点の値も表示されます。' : '';
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
  }
  list.addEventListener('change', ({ target }) => {
    if (target.checked) selected.add(target.value);
    else selected.delete(target.value);
    syncSelection();
    update();
  });
  for (const input of [places, stations, toggle]) input.addEventListener('change', update);
  get('overlay-legends').addEventListener('toggle', () => map.draw());
  return update;
}

function bindAmedasLayer({ get, map }) {
  const toggle = get('amedas-visible');
  const status = get('amedas-status');
  let revision = 0;
  async function update() {
    const current = ++revision;
    status.hidden = true;
    if (!toggle.checked) {
      map.setAmedasStations([]);
      return;
    }
    status.textContent = 'アメダス地点を読み込み中…';
    status.hidden = false;
    try {
      const stations = await loadAmedasStations();
      if (current !== revision) return;
      map.setAmedasStations(stations);
      status.hidden = true;
    } catch {
      if (current !== revision) return;
      status.textContent = 'アメダス地点を取得できません。切り替えると再試行します。';
    }
  }
  toggle.addEventListener('change', update);
  if (toggle.checked) update();
}

const ft = (frame, model) => Math.round((Date.parse(frame.end) - Date.parse(model.run)) / HOUR);
const coords = ([lon, lat]) => lat.toFixed(3) + '°N  ' + lon.toFixed(3) + '°E';
function latestReadyRun(key) {
  const published = forecasts?.models?.[key]?.run;
  const source = sourceRuns.get(key)?.surface.run;
  const prepared = preparedRuns.get(key)?.surface.run;
  const complete = dailyRuns(key).find(run => dailyPairs.has(dailyData(key, run)));
  return [published, source, prepared, complete].filter(Boolean).sort().at(-1);
}

function includeSourceRun(runs, source) {
  return source && !runs.some(({ run }) => run === source.run) ? [source, ...runs] : runs;
}

const surfaceRuns = (key) => includeSourceRun([forecasts.models?.[key], ...(forecasts.history?.[key] ?? [])]
  .filter(Boolean), sourceRuns.get(key)?.surface);
function runOptions(pane, domain) {
  const key = pane.modelKey;
  if (!domain) {
    const records = [...runOptions(pane, 'upper'), ...runOptions(pane, 'surface')];
    return [...new Map(records.map((run) => [run.run, run])).values()]
      .sort((first, second) => second.run.localeCompare(first.run));
  }
  if (domain === 'indices') {
    const surface = runOptions(pane, 'surface');
    return runOptions(pane, 'upper').flatMap((upper) => {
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
  const available = domain === 'upper'
    ? includeSourceRun(forecasts.upper?.[key] ?? [], sourceRuns.get(key)?.upper) : surfaceRuns(key);
  const ready = includeSourceRun(available, preparedRuns.get(key)?.[domain]);
  const retained = previousRuns.get(key)?.[domain];
  // A source list can still contain a shorter timeline from the initial delivery.
  const runs = dailyRuns(key).map(run => dailyPairs.get(dailyData(key, run))?.[domain]).filter(Boolean);
  const local = retained ? [retained, ...ready.filter(item => item.run !== retained.run)] : ready;
  const options = runs.length ? [...runs, ...local.filter(item => !dailyData(key, item.run))] : local;
  return includeSourceRun(includeSourceRun(options, pane.archives[key]?.[domain]), pane.displayedRuns[key]?.[domain]);
}
function clonePaneMarkup(template, prefix) {
  const clone = template.cloneNode(true);
  const elements = [clone, ...clone.querySelectorAll('[id]')];
  const ids = new Set(elements.map((element) => element.id));
  for (const element of elements) element.id = prefix + element.id;
  for (const element of clone.querySelectorAll('[for], [aria-controls], [aria-labelledby], [aria-describedby], details[name]')) {
    for (const attr of ['for', 'aria-controls', 'aria-labelledby', 'aria-describedby']) {
      if (!element.hasAttribute(attr)) continue;
      const targets = element.getAttribute(attr).split(/\s+/);
      element.setAttribute(attr, targets.map((id) => ids.has(id) ? prefix + id : id).join(' '));
    }
    if (element.matches('details[name]')) element.name = prefix + element.name;
  }
  return clone;
}

function createMapPane(number) {
  const prefix = number ? 'pane-' + (number + 1) + '-' : '';
  if (prefix) {
    mapViewport.append(clonePaneMarkup(mapTemplate, prefix));
    controls.append(clonePaneMarkup(panelTemplate, prefix));
  }
  const get = (id) => byId(prefix + id);
  const canvas = get('map');
  const pane = {
    number, get, canvas, area: get('map-area'), panel: get('map-panel'), side: '',
    hover: get('hover'), cursorMarker: get('map-peer-cursor'), views: [],
    modelKey: panes[0]?.modelKey ?? DEFAULT_MODEL, selectedRuns: {}, archives: {}, displayedRuns: {}, timeFrames: [], index: 0,
    drawVersion: 0, runProblem: '', statusMessage: 'データを読み込み中', statusWarning: false,
  };
  pane.map = new WeatherMap(canvas, get('map-annotations'), get('scale'), {
    hover: (point, pixel) => {
      const pickingLocation = selectingSounding(pane) || selectingSection(pane);
      curveEditor.hover(pane.map, point, pickingLocation ? undefined : pixel);
      if (!curveEditor.opened) syncMapCursor(pane, point);
    },
    prime: (point) => {
      const { model, modelKey, timeFrames } = pane;
      const sounding = selectingSounding(pane);
      if (!model || !timeFrames?.length || (!sounding && !pane.get('inspect').checked)) return;
      const last = ft(timeFrames.at(-1), model);
      archiveModule().then(({ primePoint }) => primePoint(modelKey, model.run, point, sounding, last)).catch(() => {});
    },
    select: (point, event) => selectPoint(pane, point, event),
    immediateSelection: () => curveEditor.opened || selectingSection(pane),
    doubleSelect: () => curveEditor.doubleSelect(pane.map),
    pointDrag: (position, event) => {
      if (!curveEditor.opened) return null;
      if (pane !== activePane()) selectMapPanel(pane.number, false);
      return curveEditor.pointDrag(pane.map, position, event);
    },
    actionKey: (event) => curveEditor.key(pane.map, event),
    paintAnnotations: (context) => curveEditor.paint(pane.map, context),
    reset: () => pane.map.resetView(),
    viewChange: () => {
      for (const other of shownPanes()) if (other !== pane) other.map.followView(pane.map);
    },
  });
  pane.stack = createLayerStack({
    byId: get, idPrefix: prefix, panel: controls, rowTemplate: byId('overlay-row-template'),
    repaint: () => paintSelectedFrame(pane), current: () => layerState(pane), formatTime: jst, renderScale,
    readFields: readWeatherFields, loadFields: loadWeatherFields, loadPeriod, loadRainPreview: rainAtTime,
    changed: () => queueAdjacentFrames(pane),
  });
  const presets = get('weather-presets');
  pane.presetButtons = [...presets.querySelectorAll('[data-weather-preset]')];
  for (const button of pane.presetButtons) {
    button.addEventListener('click', () => applyWeatherPreset(pane, WEATHER_PRESETS[button.dataset.weatherPreset]));
  }
  const seasonButtons = [...get('weather-preset-seasons').querySelectorAll('button')];
  for (const button of seasonButtons) {
    button.addEventListener('click', () => {
      for (const season of seasonButtons) season.setAttribute('aria-pressed', String(season === button));
      for (const preset of pane.presetButtons) {
        const season = preset.dataset.season;
        preset.hidden = Boolean(season && season !== button.dataset.season);
      }
      syncPresetButtons(pane);
    });
  }
  for (const [id, direction] of [['map-previous', -1], ['map-next', 1]]) {
    get(id).addEventListener('click', () => {
      if (!get('map-time-steps').hidden) seek(pane, pane.index + direction);
    });
  }
  get('map-play').addEventListener('click', () => {
    if (get('map-time-steps').hidden) return;
    if (playingMaps.has(pane)) stopPlayback(pane);
    else startPlayback([pane]);
  });
  get('zoom-in').addEventListener('click', () => pane.map.zoom(1.45));
  get('zoom-out').addEventListener('click', () => pane.map.zoom(1 / 1.45));
  get('reset').addEventListener('click', () => pane.map.resetView());
  get('weather-clear').addEventListener('click', () => clearWeatherLayers(pane));
  get('map-help').addEventListener('click', () => help.showModal());
  get('map-layer-settings').addEventListener('click', () => {
    selectMapPanel(pane.number);
    toggleControls(true, false);
    mapPanelButtons[pane.number].focus({ preventScroll: true });
  });
  for (const id of ['detail', 'terrain', 'aerial']) {
    get(id + '-visible').addEventListener('change', () => updateBasemapLayers(pane));
    get(id + '-opacity').addEventListener('input', () => updateBasemapLayers(pane));
  }
  get('terrain-style').addEventListener('change', () => updateBasemapLayers(pane));
  get('place-labels').addEventListener('change', (event) => pane.map.setPlaceLabels(event.currentTarget.checked));
  bindAmedasLayer(pane);
  pane.updatePlaceValues = bindPlaceValues(pane);
  get('inspect').addEventListener('change', (event) => {
    if (!event.currentTarget.checked && pointPane === pane) clearPoint(false);
    showHover(pane);
  });
  bindPaneSwap(pane);
  canvas.addEventListener('contextmenu', (event) => {
    if (selectingSection(pane) || selectingSounding(pane)) return;
    if (!curveEditor.contextMenu(pane.map, pane.map.position(event), event)) return;
    if (pane !== activePane()) selectMapPanel(pane.number, false);
    event.preventDefault();
  });
  if (mapGeometry) pane.map.setGeometry(mapGeometry);
  if (number) pane.map.followView(panes[0].map);
  return pane;
}

function updateMapScroll() {
  const max = Math.max(0, mapViewport.scrollWidth - mapViewport.clientWidth);
  byId('map-scroll-strip').hidden = !max || mapCount === 1;
  mapScroll.max = String(max);
  mapScroll.value = String(Math.round(mapViewport.scrollLeft));
}

function selectMapPanel(number, reveal = true) {
  if (panelIndex !== number) {
    clearTimeout(seekTimeout);
    if (timeSyncEnabled()) stopPlayback();
    if (runMenu.matches(':popover-open')) runMenu.hidePopover();
    panelIndex = number;
  }
  curveEditor.setMap(panes[number].map);
  for (const pane of panes) {
    pane.panel.hidden = pane.number !== number;
    pane.area.toggleAttribute('data-selected', mapCount > 1 && pane.number === number);
  }
  for (const [index, button] of mapPanelButtons.entries()) {
    button.setAttribute('aria-pressed', String(index === number));
  }
  if (reveal) {
    const area = panes[number].area;
    const viewport = mapViewport.getBoundingClientRect();
    const bounds = area.getBoundingClientRect();
    if (bounds.left < viewport.left || bounds.right > viewport.right) mapViewport.scrollLeft = area.offsetLeft;
  }
  renderForecastControls();
}

function setMapCount(count) {
  const previousCount = mapCount;
  if (count !== previousCount) {
    syncMapCursor();
    stopPlayback();
  }
  mapCount = count;
  if (!sectionSelection?.route && sectionSelection?.pane.number >= count) resetSectionSelection();
  if (count === 1) sharedForecastEnd = undefined;
  else if (previousCount === 1 && timeSyncEnabled()) sharedForecastEnd = activePane().requestedEnd;
  while (panes.length < count) {
    const pane = createMapPane(panes.length);
    panes.push(pane);
    if (forecasts) {
      pane.stack.replaceOverlays(DEFAULT_PRESET.layers, DEFAULT_PRESET);
      reconcileModel(pane, activePane().requestedEnd);
    }
  }
  mapViewport.dataset.count = String(count);
  mapPanelChoice.hidden = count === 1;
  for (const pane of panes) {
    const visible = pane.number < count;
    pane.area.hidden = !visible;
    if (visible && pane.number >= previousCount) pane.map.followView(panes[0].map);
    pane.get('map-layer-settings').hidden = count === 1;
  }
  renderMapPositions();
  if (pointPane && pointPane.number >= count) clearPoint(false);
  const nextPanelIndex = count > previousCount ? previousCount : Math.min(panelIndex, count - 1);
  selectMapPanel(nextPanelIndex);
  for (const pane of shownPanes()) {
    if (followForecastTime(pane)) continue;
    paintSelectedFrame(pane);
    queueAdjacentFrames(pane);
  }
  updateMapScroll();
}

function renderMapPositions() {
  const labels = mapCount === 3 ? ['左', '中央', '右'] : ['左', '右'];
  for (const pane of panes) {
    pane.side = mapCount > 1 && pane.number < mapCount ? labels[pane.number] : '';
    pane.area.setAttribute('aria-label', pane.side ? pane.side + 'の地図' : '気象予報地図');
    const handle = pane.get('map-reorder');
    handle.hidden = mapCount !== 2 || pane.number > 1;
    if (!handle.hidden) handle.setAttribute('aria-label', pane.side + 'の地図を' + labels[1 - pane.number] + 'へ移動');
  }
  for (const [index, button] of mapPanelButtons.entries()) {
    button.hidden = index >= mapCount;
    if (button.hidden) continue;
    const label = labels[index] + 'の地図を操作';
    button.setAttribute('aria-label', label);
    button.title = label;
  }
}

function swapMapPanes(handle) {
  if (mapCount !== 2) return;
  const selected = activePane();
  const [left, right] = panes;
  const restoreFocus = document.activeElement === handle;
  const position = mapViewport.scrollLeft;
  syncMapCursor();
  [panes[0], panes[1]] = [right, left];
  right.number = 0;
  left.number = 1;
  panelIndex = selected.number;
  mapViewport.insertBefore(right.area, left.area);
  renderMapPositions();
  selectMapPanel(panelIndex, false);
  if (pointPane) renderPoint();
  mapViewport.scrollLeft = position;
  if (restoreFocus) handle.focus({ preventScroll: true });
  updateMapScroll();
  byId('map-reorder-status').textContent = '左右を入れ替えました。操作中の地図は' + selected.side + 'です。';
}

function bindPaneSwap(pane) {
  const handle = pane.get('map-reorder');
  let drag;
  let suppressClick = false;
  const updateDropTarget = (event) => {
    drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 6;
    const { left, right, top, bottom } = drag.other.area.getBoundingClientRect();
    drag.overTarget = drag.moved && mapCount === 2 && event.clientX >= left && event.clientX < right &&
      event.clientY >= top && event.clientY < bottom;
    pane.area.classList.toggle('map-reorder-source', drag.moved);
    drag.other.area.toggleAttribute('data-swap-target', drag.overTarget);
  };
  function endDrag(commit) {
    if (!drag) return;
    const { pointer, other, moved, overTarget } = drag;
    drag = null;
    suppressClick = moved || !commit;
    pane.area.classList.remove('map-reorder-source');
    other.area.removeAttribute('data-swap-target');
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    if (commit && overTarget) swapMapPanes(handle);
  }
  handle.addEventListener('pointerdown', (event) => {
    if (mapCount !== 2 || drag || !event.isPrimary || event.button !== 0) return;
    suppressClick = false;
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, other: panes[1 - pane.number] };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', (event) => {
    if (event.pointerId === drag?.pointer) updateDropTarget(event);
  });
  handle.addEventListener('pointerup', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    updateDropTarget(event);
    endDrag(true);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, (event) => {
      if (event.pointerId === drag?.pointer) endDrag(false);
    });
  }
  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drag) return;
    event.stopPropagation();
    endDrag(false);
  });
  handle.addEventListener('click', (event) => {
    if (!suppressClick || event.detail === 0) swapMapPanes(handle);
  });
}

panes.push(createMapPane(0));
mapCountControl.addEventListener('change', () => setMapCount(Number(mapCountControl.value)));
for (const [number, button] of mapPanelButtons.entries()) {
  button.addEventListener('click', () => selectMapPanel(number));
}
mapViewport.addEventListener('scroll', updateMapScroll, { passive: true });
mapScroll.addEventListener('input', () => { mapViewport.scrollLeft = mapScroll.valueAsNumber; });
new ResizeObserver(updateMapScroll).observe(mapViewport);

function layerState(pane) {
  const { model, modelKey, timeFrames, index } = pane;
  if (!model) return null;
  const upper = overlayForecast(pane, 'upper');
  const levels = Object.keys(upper?.levels ?? {}).map(Number).sort((a, b) => b - a);
  return {
    key: modelKey, run: model.run, end: timeFrames[index]?.end,
    levels, upper, indices: overlayForecast(pane, 'indices'), missingLevels: upper?.archive?.missing ?? [],
    surface: overlayForecast(pane, 'surface'),
  };
}

function overlayForecast(pane, domain) {
  return runOptions(pane, domain).find((forecast) => forecast.run === pane.model?.run);
}

const runSignature = (run) => [run?.run, run?.layers?.sha256].join('/');

function setStatus(pane, message, warning = false) {
  pane.statusMessage = message;
  pane.statusWarning = warning;
  if (pane === activePane()) renderStatus(pane);
}

function renderStatus(pane) {
  if (status.textContent !== pane.statusMessage) status.textContent = pane.statusMessage;
  status.hidden = !pane.statusMessage;
  status.classList.toggle('warn', pane.statusWarning);
}

function forecastFrames(domains, modelKey) {
  return [...new Map(domains.flatMap((forecast) => mapFrames(forecast, modelKey))
    .map((frame) => [frame.end, frame])).values()].sort((first, second) => first.end.localeCompare(second.end));
}

function reconcileModel(pane, preferred = pane.requestedEnd) {
  if (pane === activePane()) clearTimeout(seekTimeout);
  clearTimeout(pane.prefetchTimeout);
  ++pane.drawVersion;
  const { modelKey, selectedRuns } = pane;
  const target = selectedRuns[modelKey] || latestReadyRun(modelKey);
  pane.model = runOptions(pane).find(({ run }) => run === target);
  const surface = overlayForecast(pane, 'surface');
  const upper = overlayForecast(pane, 'upper');
  pane.timeFrames = forecastFrames([surface, upper].filter(Boolean), modelKey);
  pane.timeMatchNotice = '';
  const ready = pane.timeFrames.length > 0;
  pane.get('weather-presets').disabled = !ready;
  if (ready) {
    selectedRuns[modelKey] = target;
    pane.displayedRuns[modelKey] = { surface, upper };
    if (target >= incomingRuns.get(modelKey)) {
      incomingRuns.delete(modelKey);
      renderRunNotice();
    }
    showStatus(pane);
    changeTime(pane, preferredTimeIndex(pane.timeFrames, timeSyncTarget(pane) ?? preferred));
    warmPrecipitationPresets(pane);
  } else {
    pane.index = 0;
    renderForecastSteps();
    paintSelectedFrame(pane);
    setStatus(pane, 'この初期値では配信データがありません。', true);
  }
  if (pane === activePane()) renderForecastControls();
  else renderAnalysisModes();
}

function archiveRunNotice(pane) {
  if (dailyData(pane.modelKey, pane.model?.run) || previousRuns.get(pane.modelKey)?.surface.run === pane.model?.run) return '';
  const pair = pane.archives[pane.modelKey];
  return (pair?.surface ?? pair?.upper)?.run === pane.model?.run ? pair?.missingData : '';
}

function showStatus(pane) {
  const { model, modelKey } = pane;
  if (!model) return;
  const notice = archiveRunNotice(pane);
  const retained = previousRuns.get(modelKey)?.surface.run;
  if (notice) {
    setStatus(pane, notice, true);
  } else if (model.archive?.prepared && !overlayForecast(pane, 'upper')) {
    setStatus(pane, '地上データを先に表示しています。上層データは準備中です。');
  } else if (retained && model.run === latestReadyRun(modelKey) && !dailyData(modelKey, model.run)) {
    setStatus(pane, '一部の予報は準備中です。');
  } else if (model.run === retained || dailyData(modelKey, model.run) && model.run !== latestReadyRun(modelKey)) {
    setStatus(pane, '過去の初期値を表示中');
  } else if (model.archive && !model.archive.prepared && !Object.values(sourceRuns.get(modelKey) ?? {}).includes(model)) {
    const source = model.archive.source;
    setStatus(pane, '過去予報 · ' + (source === 'data_spatial' ? '直近7日（data_spatial）' : '7日より前（data_run）'));
  } else if (model.run !== latestReadyRun(modelKey)) {
    setStatus(pane, '過去の初期値を表示中');
  } else {
    const stale = Date.now() - Date.parse(model.run) > MODEL[modelKey].age * HOUR;
    setStatus(pane, stale ? '新しい初期値の配信待ち' : '', stale);
  }
}

function preferredTimeIndex(frames, preferred) {
  const target = preferred ? Date.parse(preferred) : Date.now();
  let timeIndex = frames.findIndex((frame) => Date.parse(frame.end) >= target);
  if (timeIndex === -1) timeIndex = frames.length - 1;
  if (preferred && timeIndex > 0 && target - Date.parse(frames[timeIndex - 1].end) < Date.parse(frames[timeIndex].end) - target) {
    timeIndex -= 1;
  }
  return timeIndex;
}

function renderForecastControls() {
  const pane = activePane();
  const { modelKey, model, timeFrames: frames } = pane;
  for (const key of Object.keys(MODEL)) byId(key).setAttribute('aria-pressed', String(key === modelKey));
  renderStatus(pane);
  if (forecasts) {
    renderRunControl();
    loadRunCatalog(modelKey);
  }
  renderForecastTimeMode();
  const ready = frames.length > 0;
  if (ready) {
    timeControl.replaceChildren(...frames.map((frame) => new Option(jst(frame.end) + ' JST', frame.end)));
  } else {
    timeControl.replaceChildren(new Option(forecasts ? '配信データなし' : '読み込み中', ''));
  }
  timeControl.disabled = timeline.disabled = frames.length < 2;
  timeline.max = String(Math.max(0, frames.length - 1));
  byId('first-ft').textContent = ready ? 'FT' + ft(frames[0], model) : '—';
  byId('last-ft').textContent = ready ? 'FT' + ft(frames.at(-1), model) : '—';
  renderTimeSelection(pane);
}

function renderForecastTimeMode() {
  timeMode.hidden = mapCount === 1;
  timeMatch.disabled = matchingTime || !panes[0]?.timeFrames.length;
  timeMatch.textContent = matchingTime ? 'Matching…' : 'Match';
  const { side } = activePane();
  const scope = mapCount === 1 ? '' : timeSyncEnabled() ? '全画面の' : side + 'の地図の';
  timeControl.setAttribute('aria-label', scope + '予報対象時刻');
  timeline.setAttribute('aria-label', scope + '予報対象時刻');
  renderForecastSteps();
  renderAnalysisModes();
}

function renderTimeSelection(pane) {
  const { model, timeFrames, index } = pane;
  const frame = timeFrames[index];
  const forecastHour = frame ? 'FT' + ft(frame, model) : '—';
  timeControl.selectedIndex = index;
  timeline.value = String(index);
  timeline.setAttribute('aria-valuetext', frame ? jst(frame.end) + ' JST、' + forecastHour : '配信データなし');
  byId('ft').textContent = forecastHour;
}

function linkedForecastStep(direction) {
  const active = activePane();
  const visible = shownPanes();
  const target = Date.parse(sharedForecastEnd ?? active.timeFrames[active.index]?.end ??
    visible.find((pane) => pane.timeFrames.length)?.requestedEnd);
  const position = active.index + direction;
  const frame = active.timeFrames[position];
  const distance = ({ end }) => direction * (Date.parse(end) - target);
  if (frame && distance(frame) > 0) return { pane: active, position };

  // Keep the shared time moving while another map still has a forecast in this direction.
  let nearest;
  for (const pane of visible) {
    const test = (candidate) => distance(candidate) > 0;
    const index = direction > 0 ? pane.timeFrames.findIndex(test) : pane.timeFrames.findLastIndex(test);
    if (index === -1) continue;
    const offset = distance(pane.timeFrames[index]);
    if (!nearest || offset < nearest.offset) nearest = { pane, position: index, offset };
  }
  return nearest;
}

function renderForecastSteps() {
  const linked = timeSyncEnabled();
  play.disabled = !shownPanes().some((pane) => pane.timeFrames.length > 1);
  for (const button of forecastMoveButtons) {
    button.disabled = !forecastMoveTargets(button.dataset.forecastMove).length;
  }
  for (const pane of panes) {
    const { get, timeFrames, index } = pane;
    get('map-time-steps').hidden = linked || mapCount === 1 || pane.number >= mapCount;
    get('map-previous').disabled = !timeFrames[index - 1];
    get('map-next').disabled = !timeFrames[index + 1];
    get('map-play').disabled = timeFrames.length < 2;
  }
}

function forecastMoveTarget(pane, move, from = pane.timeFrames[pane.index]?.end) {
  const { timeFrames, index } = pane;
  let position;
  if (move === 'start') position = 0;
  else if (move === 'end') position = timeFrames.length - 1;
  else if (Math.abs(Number(move)) === 3) {
    const time = Date.parse(from) + Number(move) * HOUR;
    position = timeFrames.findIndex(({ end }) => Date.parse(end) === time);
  } else position = index + Number(move);
  const frame = timeFrames[position];
  return frame && frame.end !== from ? { pane, position } : undefined;
}

function forecastMoveTargets(move) {
  const visible = shownPanes();
  if (!timeSyncEnabled()) return visible.map((pane) => forecastMoveTarget(pane, move)).filter(Boolean);

  const delta = Number(move);
  if (Math.abs(delta) === 1) {
    const target = linkedForecastStep(delta);
    return target ? [target] : [];
  }
  const active = activePane();
  const primary = active.timeFrames.length ? active : visible.find((pane) => pane.timeFrames.length);
  if (!primary) return [];
  const from = sharedForecastEnd ?? primary.timeFrames[primary.index]?.end;
  const target = forecastMoveTarget(primary, move, from);
  if (target) return [target];
  if (Math.abs(delta) === 3) {
    for (const pane of visible) {
      const match = forecastMoveTarget(pane, move, from);
      if (match) return [match];
    }
  }
  return [];
}

function moveVisibleForecasts(move) {
  clearTimeout(seekTimeout);
  stopPlayback();
  for (const { pane, position } of forecastMoveTargets(move)) setForecastTime(pane, position);
}

function changeTime(pane, position) {
  const frame = pane.timeFrames[position];
  if (!pane.model || !frame) return;
  ++pane.drawVersion;
  pane.index = position;
  pane.requestedEnd = frame.end;
  if (pane === activePane()) renderTimeSelection(pane);
  renderForecastSteps();
  paintSelectedFrame(pane);
  queueAdjacentFrames(pane);
}

function renderPaneTimeNote(pane) {
  const frame = pane.timeFrames[pane.index];
  if (!frame) return;
  const target = timeSyncTarget(pane);
  const note = pane.timeMatchNotice || (target && Date.parse(frame.end) !== Date.parse(target)
    ? '同期時刻 ' + jst(target) + ' JSTの予報なし' : '');
  const message = [note, mapCount > 1 ? archiveRunNotice(pane) : ''].filter(Boolean).join(' ');
  const status = pane.get('map-time-note');
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
}

function followForecastTime(pane) {
  const target = timeSyncTarget(pane);
  if (target && pane.timeFrames.length) {
    const position = preferredTimeIndex(pane.timeFrames, target);
    if (position !== pane.index) {
      changeTime(pane, position);
      return true;
    }
  }
  renderPaneTimeNote(pane);
  return false;
}

function setForecastTime(pane, position) {
  const frame = pane.timeFrames[position];
  if (!frame) {
    if (pane === activePane()) renderTimeSelection(pane);
    return;
  }
  if (!timeSyncEnabled()) {
    pane.timeMatchNotice = '';
    changeTime(pane, position);
    return;
  }
  sharedForecastEnd = frame.end;
  for (const other of shownPanes()) other.timeMatchNotice = '';
  changeTime(pane, position);
  for (const other of shownPanes()) {
    if (other !== pane) followForecastTime(other);
  }
}

function renderScale({ colors, limits, unit, gradientTicks, nearest, positiveOnly, legendBreak, legendRowSize, legendLabels,
  snowPattern }, bar, ticks, signed) {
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
  const rowSize = legendRowSize ?? legendBreak;
  if (!rowSize || colors.length <= rowSize) {
    renderSteppedScale({ colors, limits, unit, nearest, positiveOnly, legendLabels }, bar, ticks);
    return;
  }
  renderSteppedScale({ colors: colors.slice(0, rowSize), limits: limits.slice(0, rowSize),
    unit, nearest, positiveOnly, legendLabels: legendLabels?.slice(0, rowSize) }, bar, ticks, false);
  const continuation = document.createElement('div');
  continuation.className = 'legend-continuation';
  if (legendBreak) continuation.setAttribute('aria-hidden', 'true');
  for (let i = rowSize; i < colors.length; i += legendRowSize ?? colors.length) {
    const nextBar = document.createElement('div');
    const nextTicks = document.createElement('div');
    nextBar.className = 'legend-bar';
    nextTicks.className = 'legend-ticks';
    const end = legendRowSize ? i + legendRowSize : colors.length;
    continuation.append(nextBar, nextTicks);
    renderSteppedScale({ colors: colors.slice(i, end), limits: limits.slice(i, end), unit, nearest,
      legendLabels: legendLabels?.slice(i, end) }, nextBar, nextTicks, end >= colors.length);
  }
  ticks.after(continuation);
}

function renderSteppedScale({ colors, limits, unit, nearest, positiveOnly, legendLabels }, bar, ticks, openEnded = true) {
  bar.style.backgroundImage = '';
  bar.replaceChildren(...colors.map((color) => {
    const swatch = document.createElement('i');
    swatch.style.backgroundColor = color;
    return swatch;
  }));
  const labels = legendLabels ?? limits.map((limit, i) => {
    const bounded = unit === '%' && limit === 100;
    const label = String(limit).replace('-', '−');
    return positiveOnly && i === 0 ? '>0' : label + (!nearest && openEnded && i === limits.length - 1 && !bounded ? '+' : '');
  });
  ticks.replaceChildren(...labels.map((label) => {
    const tick = document.createElement('span');
    tick.textContent = label;
    return tick;
  }));
}

function paintSelectedFrame(pane) {
  if (pane.number >= mapCount) return;
  const { get, map, stack, canvas, model, modelKey, timeFrames, index } = pane;
  const frame = model && timeFrames[index];
  const overlays = stack.prepare(frame ? layerState(pane) : null);
  pane.views = overlays.filter((layer) => !layer.mapLayer);
  map.setLayers(overlays);
  pane.updatePlaceValues();
  get('weather-clear').disabled = !stack.hasWeatherLayers();
  syncPresetButtons(pane);
  get('caption-model').textContent = MODEL[modelKey].label;
  get('caption-run').hidden = !frame;
  if (frame) {
    const label = jst(frame.end) + ' JST';
    const reference = '初期値 ' + jst(model.run) + ' JST';
    const forecastHour = 'FT' + ft(frame, model);
    get('period').textContent = label;
    get('caption-init').textContent = reference;
    get('caption-ft').textContent = forecastHour;
    canvas.setAttribute('aria-label', MODEL[modelKey].label + ' の気象予報地図、予報時刻 ' +
      label + '、' + reference + '、' + forecastHour);
    renderPaneTimeNote(pane);
  } else {
    get('period').textContent = '—';
    canvas.setAttribute('aria-label', MODEL[modelKey].label + ' の気象予報地図');
    get('map-time-note').hidden = true;
    get('map-message').textContent = forecasts ? '配信データなし' : '予報データを読み込み中';
  }
  get('map-message').hidden = Boolean(frame);
  const layerSummary = get('map-layer-summary');
  layerSummary.hidden = mapCount === 1;
  if (!layerSummary.hidden) {
    const names = stack.activeLayerNames().join('、') || '表示レイヤーなし';
    if (layerSummary.textContent !== names) layerSummary.textContent = names;
  }
  showHover(pane);
  if (selectedPoint && pointPane === pane) renderPoint();
  prefetchWhenReady(pane);
}

function weatherFieldKey({ level, element, end, version }) {
  return [level, element, end, version].join('/');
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

function isWeatherWaiting(pane, end) {
  const state = layerState(pane);
  return state && pane.stack.isWaiting(end ? { ...state, end } : state);
}

function queueAdjacentFrames(pane) {
  clearTimeout(pane.prefetchTimeout);
  pane.prefetchRequested = true;
  prefetchWhenReady(pane);
}

function prefetchWhenReady(pane) {
  if (!pane.prefetchRequested || pane.number >= mapCount) return;
  const state = layerState(pane);
  if (!state || pane.stack.isWaiting(state) || pane.stack.isLoadingPeriod(state)) return;
  pane.prefetchRequested = false;
  const token = pane.drawVersion;
  const { timeFrames, index } = pane;
  const neighbors = [timeFrames[index + 1], timeFrames[index - 1]].filter(Boolean);
  pane.prefetchTimeout = setTimeout(async () => {
    await pane.precipitationWarmup?.task;
    for (const { end } of neighbors) {
      if (token !== pane.drawVersion || pane.number >= mapCount || document.hidden ||
          pane.stack.isLoadingPeriod(layerState(pane))) return;
      const requests = pane.stack.prefetchRequests({ ...state, end });
      await Promise.allSettled(requests.map((request) => loadWeatherFields(request, state.key)));
    }
  }, 180);
}

function warmPrecipitationPresets(pane) {
  const state = layerState(pane);
  if (!state || pane.number >= mapCount) return;
  if (mixedCadence(state.key) || preparedTimes(state.key, state.run)) {
    pane.precipitationWarmup = undefined;
    return;
  }
  const { surface, upper } = state;
  const end = state.end === state.run ? surface?.frames.find(frame => frame.end !== state.run)?.end : state.end;
  if (!surface || !end) return;
  const previous = pane.precipitationWarmup;
  if (previous?.surface === surface && previous.upper === upper && previous.end === end) return;
  const warmup = { surface, upper, end };
  pane.precipitationWarmup = warmup;
  const load = (preset) => Promise.allSettled(pane.stack.presetRequests({ ...state, end }, preset)
    .map(request => loadWeatherFields(request, state.key)));
  warmup.task = load(DEFAULT_PRESET).then(() => {
    const current = layerState(pane);
    if (pane.precipitationWarmup === warmup && pane.number < mapCount && current?.surface === surface) {
      return load(GROUND_SNOW_PRESET);
    }
  });
}

async function rainAtTime(model, key, end) {
  if (preparedAt(key, model.run, end, 'surface', undefined, 'rain')) {
    const frame = await preparedFrame(key, { model, end, domain: 'surface', element: 'rain' }).catch(() => null);
    if (frame) return frame.rain;
  }
  if (model.archive) return (await model.archive.frame(undefined, 'rain', end)).rain;
  const position = model.frames.findIndex((frame) => frame.end === end);
  if (position >= 0) return elementFrame(model, position, 'rain', emptyFields).rain;
  if (model.rain_series) {
    const series = await loadRainSeries(model, key).catch(() => null);
    const index = series?.times.indexOf(end);
    if (index > 0) {
      const start = (index - 1) * series.gridSize;
      return series.rain.subarray(start, start + series.gridSize);
    }
  }
  const { mapFrame } = await archiveModule();
  return (await mapFrame(key, 'surface', model.run, undefined, 'rain', end)).rain;
}

async function cloudsAtTime(model, key, end) {
  const position = model.frames.findIndex((frame) => frame.end === end);
  if (!model.archive && position >= 0 && model.layers?.revision >= 3) {
    const file = await layerFile(model, key).catch(() => null);
    if (file) {
      const start = position * file.gridSize;
      const available = await Promise.allSettled(WEATHER_CLOUD_FIELDS.map(async (field) => {
        const values = await file.load(field);
        return [field, values.subarray(start, start + file.gridSize)];
      }));
      const clouds = Object.fromEntries(available.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []));
      if (clouds.cloud_total) return clouds;
    }
  }
  const { weatherCloudFrame } = await archiveModule();
  return weatherCloudFrame(key, model.run, end);
}

async function loadWeatherMap(model, key, end) {
  const initial = end === model.run;
  const phaseAtTime = initial ? null : archiveModule().then(({ upperSnowFrame }) => upperSnowFrame(key, model.run, end));
  const [clouds, phase] = await Promise.all([
    cloudsAtTime(model, key, end).catch(() => null),
    phaseAtTime?.catch(() => null),
  ]);
  const rain = phase?.rain ?? (initial ? undefined : await rainAtTime(model, key, end).catch(() => undefined));
  const size = model.grid[4] * model.grid[5];
  const weather = classifyWeather({ ...clouds, ...phase, rain }, size, initial ? size : 0);
  if (!weather.some((value) => value !== MISSING)) throw new Error('この予報時刻の天気を判定できません。');
  return { weather, weatherStatus: initial ? 'FT0は雲量で判定' : phase ? '' : '降水相を取得できないため、降水なしの格子を表示' };
}

async function loadMapFields(request, key, signal) {
  const { model, element, end, level, domain } = request;
  if (end === model.run && needsElapsedTime(element)) return {};
  if (domain === 'indices') return loadIndexFields(request, key, signal);
  if (request.awaitingUpper) return { rain: await rainAtTime(model, key, end), snowUnavailable: true };
  if (preparedAt(key, model.run, end, domain, level, element)) {
    const ready = await preparedFrame(key, request).catch(() => null);
    if (ready) return ready;
    if (!model.archive && !usesUpperSnow(element) && element !== 'weather') {
      const position = model.frames.findIndex(frame => frame.end === end);
      if (position >= 0) return elementFrame(model, position, element, await loadElement(model, key, level, element));
    }
  }
  if (element === 'weather') return loadWeatherMap(model, key, end);
  if (surfaceMoistureInputs(element) && !model.archive) {
    const { surfaceMoistureFrame } = await archiveModule();
    return surfaceMoistureFrame(key, model, element, end);
  }
  if (upperMoistureInputs(element) && !model.archive) {
    const { upperMoistureFrame } = await archiveModule();
    return upperMoistureFrame(key, model, level, element, end);
  }
  if (usesUpperSnow(element)) {
    const { upperSnowFrame } = await archiveModule();
    try {
      return await upperSnowFrame(key, model.run, end);
    } catch (error) {
      if (!combinedSnowField(element)) throw error;
      const rain = await rainAtTime(model, key, end);
      if (!rain) throw error;
      return { rain, snowUnavailable: true };
    }
  }
  if (key === 'msm' && !model.archive && ['rain', 'snow', 'rain_snow'].includes(element)) {
    const rain = await rainAtTime(model, key, end);
    if (!rain || element === 'rain') return { rain };
    try {
      const { mapFrame } = await archiveModule();
      const { temperature } = await mapFrame(key, domain, model.run, level, 'temperature', end);
      if (!temperature) throw new Error('この予報時刻に地上気温データがありません。');
      return { rain, snow: snowGrid(rain, temperature) };
    } catch (error) {
      if (!combinedSnowField(element)) throw error;
      return { rain, snowUnavailable: true };
    }
  }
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

async function loadPeriod(forecast, key, field) {
  let times = preparedTimes(key, forecast.run);
  if (!times || times.length < 2) {
    if (field !== 'snow_upper_total') return sourcePeriod(forecast, key, field);
    times = forecast.archive ? [forecast.run] : (await loadRainSeries(forecast, key)).times;
  }
  // The source can advance during a partial delivery. Retain its longer
  // timeline, including unsampled GSM times between published map frames.
  const last = forecast.frames.at(-1)?.end;
  if (last > times.at(-1)) {
    if (forecast.archive) times = [forecast.run, ...forecast.frames.map(frame => frame.end)];
    else {
      const step = forecast.interval * HOUR;
      const start = Date.parse(forecast.run);
      times = Array.from({ length: 1 + (Date.parse(last) - start) / step }, (_, i) =>
        new Date(start + i * step).toISOString().slice(0, 16) + 'Z');
    }
  }
  if (field === 'snow_upper_total') {
    return upperSnowPeriod(key, forecast, times, async (model, run, end) => {
      const { upperSnowFrame } = await archiveModule();
      return upperSnowFrame(model, run, end);
    });
  }
  // Do not download the full rain series just to populate the two controls.
  // If a selection is still being prepared, use exactly the same source interval.
  return preparedPeriod(key, forecast, times, field, {
    async total(start, end, signal, onProgress) {
      const original = await sourcePeriod(forecast, key, field);
      signal.throwIfAborted();
      const first = original.times.indexOf(times[start]);
      const last = original.times.indexOf(times[end]);
      if (first < 0 || last <= first) throw new Error('選択した期間に配信データのない時刻があります。');
      return original.total(first, last, signal, onProgress);
    },
  });
}

async function sourcePeriod(forecast, key, field) {
  if (forecast.archive?.period) return forecast.archive.period(field);
  const series = await (forecast.archive ? forecast.archive.rainSeries() : loadRainSeries(forecast, key));
  if (field === 'snow_total') {
    const { surfaceTemperatureSeries } = await archiveModule();
    const { times, gridSize, rain } = series;
    return { times, async total(start, end, signal) {
      const selectedTimes = times.slice(start, end + 1);
      const temperature = await surfaceTemperatureSeries(key, forecast.run, selectedTimes.slice(1));
      signal.throwIfAborted();
      return totalSnowfall({
        times: selectedTimes, gridSize, temperature,
        rain: rain.subarray(start * gridSize, end * gridSize),
      }, 0, end - start);
    } };
  }
  return { times: series.times, total: (start, end) => totalPrecipitation(series, start, end) };
}

function updateBasemapLayers({ get, map }) {
  const layers = [];
  for (const id of ['aerial', 'terrain', 'detail']) {
    const checked = get(id + '-visible').checked;
    const opacity = get(id + '-opacity').valueAsNumber;
    get(id + '-settings').hidden = !checked;
    get(id + '-opacity-value').textContent = opacity + '%';
    const source = id === 'terrain' ? get('terrain-style').value : id;
    if (checked && opacity > 0) layers.push([source, opacity / 100]);
  }
  map.setRasterLayers(layers);
}

function clearWeatherLayers(pane) {
  stopPlayback(pane);
  if (pane === activePane()) clearTimeout(seekTimeout);
  ++pane.drawVersion;
  pane.stack.clearLayers();
  paintSelectedFrame(pane);
  queueAdjacentFrames(pane);
  pane.canvas.focus({ preventScroll: true });
}

function syncMapCursor(pane, point) {
  if (!point && pane && mapCursor?.pane !== pane) return;
  mapCursor = point ? { pane, point } : undefined;
  for (const other of shownPanes()) {
    const { map, cursorMarker } = other;
    const pixels = point && map.pixel(point);
    cursorMarker.hidden = !pixels || other === pane ||
      pixels[0] < 0 || pixels[1] < 0 || pixels[0] >= map.width || pixels[1] >= map.height;
    if (!cursorMarker.hidden) {
      cursorMarker.style.transform = 'translate(' + pixels[0] + 'px, ' + pixels[1] + 'px)';
    }
    showHover(other, pixels);
  }
}

const hoverPrecipitationNames = { rain: '降水', snow: '降雪', snow_upper: '降雪' };

function showHover(pane, pixels) {
  const { get, hover, map, views } = pane;
  const point = mapCursor?.point;
  if (!point || pane.number >= mapCount || !get('inspect').checked ||
    selectingSounding(pane) || selectingSection(pane)) {
    hover.hidden = true;
    return;
  }
  const values = [];
  const repeatedReadings = new Set();
  for (const layer of views.slice().reverse()) {
    const { hoverName, name, element } = layer;
    const value = map.pointLabel(layer, point);
    if (!value) continue;
    const label = isMoistureTemperature(element) ? value + '（地図）' : value;

    let text;
    if (combinedSnowField(element)) {
      text = label.replace(/（降雪量は判定不能）$/, '');
    } else {
      const title = hoverPrecipitationNames[element] ?? hoverName ?? (element === 'pressure' ? '海面更正気圧' :
        name?.replace(/^(?:Surface|指数) · /, '').replace(' hPa · ', ' hPa '));
      if (!title) continue;
      text = title + ' ' + label;
    }
    if (element === 'wind' || element === 'pressure') {
      if (repeatedReadings.has(text)) continue;
      repeatedReadings.add(text);
    }
    values.push(text);
  }
  hover.hidden = !values.length;
  if (!values.length) return;
  const text = values.join('\n');
  if (hover.textContent !== text) hover.textContent = text;
  const [anchorX, anchorY] = pixels ?? map.pixel(point);
  const x = Math.max(4, Math.min(anchorX + 15, map.width - hover.offsetWidth - 4));
  const y = Math.max(4, Math.min(anchorY + 17, map.height - hover.offsetHeight - 4));
  hover.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
}

function selectPoint(pane, point, event) {
  if (!selectingSection(pane) && !selectingSounding(pane) && curveEditor.selectPoint(pane.map, point, event)) {
    if (pane !== activePane()) selectMapPanel(pane.number, false);
    return;
  }
  const { get, map, model, modelKey, timeFrames, index } = pane;
  if (!model || !timeFrames[index]) return;
  if (selectingSection(pane)) {
    selectSectionPoint(pane, point);
    return;
  }
  if (selectingSounding(pane)) {
    if (modelKey === 'ecmwf' && model.archive?.prepared && !overlayForecast(pane, 'upper')) {
      const paired = previousRuns.get(modelKey)?.upper.run ?? dailyRuns(modelKey).find(run => run < model.run)
        ?? sourceRuns.get(modelKey)?.upper?.run;
      setStatus(pane, 'この初期値の上層データは準備中です。' +
        (paired ? 'Soundingは初期値を ' + jst(paired) + ' JST に切り替えると見られます。' : ''), true);
      return;
    }
    clearPoint(false);
    stopPlayback();
    profilePane = pane;
    map.setPin(point, false);
    profileMap.copyDisplayFrom(map);
    renderPlaceLegend(byId('profile-place-legend'), profileMap.placeValues);
    profileMap.centerOn(point, map.view.scale);
    profileMap.setPin(point);
    profileMapSession?.controller?.abort();
    profileMapSession = { label: MODEL[modelKey].label, frame: pane.stack.captureMap(layerState(pane)) };
    profile.open({ point, key: modelKey, run: model.run, interval: overlayForecast(pane, 'surface')?.interval ?? model.interval,
      label: MODEL[modelKey].label, coordinates: coords(point), hour: ft(timeFrames[index], model),
      lastHour: ft(timeFrames.at(-1), model),
      mixedCadence: mixedCadence(modelKey) ? modelKey : null });
    return;
  }
  if (!get('inspect').checked) return;
  if (pointPane !== pane) clearPoint(false);
  pointPane = pane;
  selectedPoint = point;
  renderPoint();
  map.setPin(point, true);
}

function updateProfileMapTime(end, hour) {
  const session = profileMapSession;
  if (!session || session.end === end) return;
  session.end = end;
  session.controller?.abort();
  session.controller = new AbortController();
  session.frame(end, session.controller.signal, (layers, loading, failed) => {
    profileMap.setLayers(layers);
    const context = session.label + ' · FT' + hour + (layers.some((layer) => layer.interpolated) ? ' · 上層内挿' : '') +
      ' · ' + jst(end) + ' JST';
    const status = loading ? ' · 読み込み中' : failed ? ' · 一部の地図データを取得できません' : '';
    byId('profile-map-context').textContent = context + status;
    byId('profile-map').setAttribute('aria-label', '地点地図 ' + context);
  });
}

function selectProfileLocation(point) {
  if (!profile.selectLocation(point, coords(point))) return;
  profileMap.setPin(point);
  profilePane.map.setPin(point, false);
}

function selectingSounding(pane) {
  return soundingButton.getAttribute('aria-pressed') === 'true' && pane.number < mapCount && pane.timeFrames.length > 0;
}

function selectingSection(pane) {
  return sectionButton.getAttribute('aria-pressed') === 'true' && !sectionSelection?.route &&
    pane.number < mapCount && pane.timeFrames.length > 0;
}

function renderSectionControls() {
  const complete = Boolean(sectionSelection?.route);
  sectionToolbar.hidden = curveEditor.opened || (!complete && sectionButton.getAttribute('aria-pressed') !== 'true');
  sectionReopen.hidden = !complete;
  sectionReset.hidden = !sectionSelection;
  sectionHint.hidden = complete;
}

function renderAnalysisModes() {
  if (byId('volume-mode')) byId('volume-mode').disabled = !activePane().timeFrames.length;
  const unavailable = !shownPanes().some((pane) => pane.timeFrames.length > 0);
  for (const button of [soundingButton, sectionButton]) {
    button.disabled = unavailable;
    if (unavailable) button.setAttribute('aria-pressed', 'false');
  }
  if (unavailable && sectionSelection && !sectionSelection.route) resetSectionSelection();
  renderSectionControls();
  toolsButton.classList.toggle('tool-selected', [soundingButton, sectionButton, curveButton].some((button) =>
    button.getAttribute('aria-pressed') === 'true'));
  for (const pane of panes) {
    const sounding = selectingSounding(pane);
    if (sounding || selectingSection(pane)) curveEditor.hover(pane.map, null);
    pane.canvas.classList.toggle('sounding-select', sounding);
    showHover(pane);
  }
}

function resetSectionSelection() {
  sectionSelection?.mapRequest?.abort();
  sectionSelection?.pane.map.setSectionRoute(null);
  sectionSelection = undefined;
  sectionMap.setSectionRoute(null);
  byId('section-time').hidden = true;
  crossSection.clear();
  sectionHint.textContent = '地図で始点 A を選択';
  renderSectionControls();
}

function reopenSection() {
  if (!sectionSelection?.route) return;
  stopPlayback();
  crossSection.open(sectionSelection.route, sectionSelection.context);
  updateSectionMap(sectionSelection);
}

function updateSectionMap(selection) {
  if (selection.mapRequest) return;
  const request = selection.mapRequest = new AbortController();
  const { end, label } = selection.context;
  selection.mapFrame(end, request.signal, (layers, loading, failed) => {
    if (request.signal.aborted || sectionSelection !== selection) return;
    sectionMap.setLayers(layers);
    const mapLabel = label + ' · ' + jst(end) + ' JST';
    byId('section-map-context').textContent = mapLabel +
      (loading ? ' · 読み込み中' : failed ? ' · 一部のレイヤーが欠測' : '');
    byId('section-map').setAttribute('aria-label', '断面の地図 ' + mapLabel);
  });
}

function selectSectionTime(index) {
  const selection = sectionSelection;
  if (!selection?.frames?.[index]) return;
  selection.mapRequest?.abort();
  selection.mapRequest = null;
  selection.index = index;
  const frame = selection.frames[index];
  selection.context = { ...selection.context, end: frame.end,
    label: selection.label + ' · 初期値 ' + jst(selection.model.run) + ' JST · FT' + ft(frame, selection.model) };
  sectionTime.selectedIndex = index;
  sectionPrevious.disabled = index === 0;
  sectionNext.disabled = index === selection.frames.length - 1;
  reopenSection();
}

function redrawSection() {
  sectionButton.setAttribute('aria-pressed', String(!sectionButton.disabled));
  if (!sectionButton.disabled) soundingButton.setAttribute('aria-pressed', 'false');
  resetSectionSelection();
  renderAnalysisModes();
  shownPanes().find(selectingSection)?.canvas.focus({ preventScroll: true });
}

function selectSectionPoint(pane, point) {
  if (!sectionSelection) {
    sectionSelection = { pane, start: point };
    pane.map.setSectionRoute([point]);
    sectionHint.textContent = '同じ地図で終点 B を選択';
    renderSectionControls();
    return;
  }
  if (pane !== sectionSelection.pane) {
    sectionHint.textContent = '始点 A と同じ地図で終点 B を選択';
    return;
  }
  const route = sectionRoute(sectionSelection.start, point);
  if (!route) {
    sectionHint.textContent = '始点から1 km以上離れた終点 B を選択';
    return;
  }
  pane.map.setSectionRoute(route.points);
  sectionSelection.route = route;
  const { model, modelKey, timeFrames, index } = pane;
  Object.assign(sectionSelection, { model, frames: timeFrames.slice(), label: MODEL[modelKey].label,
    mapFrame: pane.stack.captureMap(layerState(pane)), mapView: { ...pane.map.view, width: pane.map.width, height: pane.map.height } });
  sectionMap.copyDisplayFrom(pane.map);
  renderPlaceLegend(byId('section-place-legend'), sectionMap.placeValues);
  sectionMap.setSectionRoute(route.points);
  sectionSelection.context = { key: modelKey, run: model.run, coast: mapGeometry.coast,
    routeLabel: 'A 始点 ' + coords(sectionSelection.start) + ' → B 終点 ' + coords(point) };
  sectionTime.replaceChildren(...timeFrames.map(({ end }) => new Option(jst(end) + ' JST', end)));
  byId('section-time').hidden = false;
  syncMapCursor();
  renderAnalysisModes();
  selectSectionTime(index);
  requestAnimationFrame(fitSectionMap);
}

function clearPoint(returnFocus) {
  if (!pointPane) return;
  const { map, canvas } = pointPane;
  selectedPoint = undefined;
  pointPane = undefined;
  pointForecast?.controller.abort();
  pointForecast = undefined;
  pointPanel.hidden = true;
  map.setPin(null);
  if (returnFocus) canvas.focus({ preventScroll: true });
}

const POINT_ELEMENTS = [
  ['天気', 'weather'], ['気温（℃）', 'temperature'], ['降水量（mm）', 'rain'],
  ['降雪量（cm）', 'snow_upper'], ['地上風（m/s）', 'wind'], ['湿度（％）', 'humidity'],
];

function renderPoint() {
  const pane = pointPane;
  const { model, modelKey, timeFrames, index } = pane;
  const surface = model && overlayForecast(pane, 'surface');
  if (!surface || !timeFrames.length) {
    pointPanel.hidden = true;
    return;
  }
  if (pointForecast?.surface !== surface || pointForecast?.point !== selectedPoint || pointForecast?.frames !== timeFrames) {
    pointForecast?.controller.abort();
    const point = selectedPoint;
    const controller = new AbortController();
    const { signal } = controller;
    const request = { surface, point, frames: timeFrames, controller, status: '読み込み中' };
    pointForecast = request;
    const place = byId('point-place');
    place.textContent = coords(point);
    place.title = coords(point);
    municipalityAt(point, signal).then((location) => {
      if (signal.aborted || !location) return;
      place.textContent = location.prefecture + location.municipality + '付近';
      place.title = place.textContent + ' · ' + coords(point);
    }).catch(() => {});
    const update = (data, status) => {
      if (signal.aborted) return;
      request.data = data;
      request.status = status;
      request.renderedIndex = undefined;
      renderPoint();
    };
    archiveModule().then(({ pointWeatherForecast }) =>
      pointWeatherForecast(modelKey, model.run, point, timeFrames.map(({ end }) => end), signal,
        (data) => update(data, '降雪・降水相を計算中'), timeFrames[index].end,
        (data) => update(data, 'ほかの予報を取得中…')))
      .then((data) => update(data, !data.cell ? '予報範囲外' :
        data.pendingUpper ? '上層データの準備中です。天気と降雪量はそろい次第表示します。' : ''))
      .catch(() => update(request.data, request.data ? '一部の予報を取得できません' : '予報を取得できません'));
  }
  const request = pointForecast;
  if (request.renderedIndex === index && !pointPanel.hidden) return;
  request.renderedIndex = index;
  byId('point-note').textContent = MODEL[modelKey].label + ' · 初期値 ' + jst(model.run) + ' JST · FT' +
    ft(timeFrames[index], model) + ' · 対象日時 ' + jst(timeFrames[index].end) + ' JST';
  byId('point-status').textContent = request.status;
  pointTable.style.setProperty('--point-columns', timeFrames.length);
  const heading = document.createElement('tr');
  const timeHead = document.createElement('th');
  timeHead.scope = 'col';
  timeHead.className = 'row-label';
  timeHead.textContent = '時刻（JST）';
  heading.append(timeHead);
  let previousDate;
  for (const [position, frame] of timeFrames.entries()) {
    const column = document.createElement('th');
    column.scope = 'col';
    const button = document.createElement('button');
    button.type = 'button';
    const [date, time] = jst(frame.end).split(' ');
    const day = document.createElement('small');
    day.className = 'point-date';
    day.textContent = date !== previousDate ? date : '';
    previousDate = date;
    button.append(day, time);
    button.setAttribute('aria-label', date + ' ' + time + ' JST');
    button.setAttribute('aria-current', position === index ? 'time' : 'false');
    button.addEventListener('click', () => seek(pane, position));
    column.classList.toggle('selected', position === index);
    column.append(button);
    heading.append(column);
  }
  const fields = request.data?.fields;
  const ready = request.data?.hours && new Set(request.data.hours);
  const rows = POINT_ELEMENTS.map(([name, element]) => {
    const row = document.createElement('tr');
    const field = document.createElement('th');
    field.scope = 'row';
    field.className = 'row-label';
    field.textContent = name;
    row.append(field);
    for (const [position, frame] of timeFrames.entries()) {
      const cellElement = document.createElement('td');
      cellElement.classList.toggle('selected', position === index);
      const hour = ft(frame, model);
      if ((element === 'rain' || element === 'snow_upper') && (hour === 0 || fields?.[element]?.[hour] === 0)) {
        cellElement.textContent = '-';
      } else if (!fields || (ready && !ready.has(hour)) ||
          (request.data?.pendingUpper && element === 'snow_upper' && fields.snow_upper[hour] === MISSING)) {
        cellElement.textContent = '—';
      } else {
        const { label, value } = reading(element, fields, { index: hour });
        if (element === 'weather') {
          cellElement.textContent = request.status && label === '判定不能' ? '—' : label;
          if (value !== null) {
            cellElement.classList.add('point-weather');
            cellElement.style.setProperty('--point-weather-color', colorFor(element, value));
          }
        } else if (element === 'wind') {
          const speed = document.createElement('span');
          const [direction, speedLabel] = label.split(' ');
          speed.className = 'point-speed';
          speed.textContent = speedLabel ?? '';
          cellElement.append(direction, speed);
        } else {
          cellElement.textContent = label.split(' ')[0];
        }
      }
      row.append(cellElement);
    }
    return row;
  });
  pointTable.tHead.replaceChildren(heading);
  pointTable.tBodies[0].replaceChildren(...rows);
  pointPanel.hidden = false;
  if (request.scrolledIndex === index) return;
  request.scrolledIndex = index;
  const viewport = pointScroll.getBoundingClientRect();
  const active = heading.cells[index + 1].getBoundingClientRect();
  const leftEdge = viewport.left + timeHead.offsetWidth;
  if (active.left < leftEdge) pointScroll.scrollLeft -= leftEdge - active.left;
  if (active.right > viewport.right) pointScroll.scrollLeft += active.right - viewport.right;
}

function updatePlayback() {
  const running = playingMaps.size > 0;
  if (running && !playback) playback = setInterval(advancePlayback, Number(playSpeed.value));
  if (!running && playback) {
    clearInterval(playback);
    playback = 0;
  }
  play.textContent = running ? 'Ⅱ 停止' : '▶ 再生';
  play.setAttribute('aria-pressed', String(running));
  play.title = running ? '全画面を停止' : '全画面を再生';
  play.setAttribute('aria-label', play.title);
  for (const pane of panes) {
    const button = pane.get('map-play');
    const playing = playingMaps.has(pane);
    button.textContent = playing ? 'Ⅱ' : '▶';
    button.setAttribute('aria-pressed', String(playing));
    button.title = playing ? 'この地図だけ停止' : 'この地図だけ再生';
    button.setAttribute('aria-label', button.title);
  }
}

function stopPlayback(pane) {
  if (pane && !timeSyncEnabled()) playingMaps.delete(pane);
  else playingMaps.clear();
  updatePlayback();
}

function startPlayback(targets = shownPanes()) {
  if (targets.includes(activePane())) clearTimeout(seekTimeout);
  const available = targets.filter((pane) => pane.timeFrames.length > 1);
  if (!available.length) return;
  if (timeSyncEnabled()) {
    const first = available.includes(activePane()) ? activePane() : available[0];
    if (!linkedForecastStep(1)) setForecastTime(first, 0);
  }
  for (const pane of available) {
    if (!timeSyncEnabled() && !pane.timeFrames[pane.index + 1]) setForecastTime(pane, 0);
    playingMaps.add(pane);
  }
  updatePlayback();
}

function advancePlayback() {
  if (timeSyncEnabled()) {
    if (shownPanes().some((pane) => isWeatherWaiting(pane))) return;
    const step = linkedForecastStep(1);
    if (step) setForecastTime(step.pane, step.position);
    if (!linkedForecastStep(1)) stopPlayback();
    return;
  }
  const before = playingMaps.size;
  for (const pane of playingMaps) {
    if (pane.timeFrames[pane.index + 1] && !isWeatherWaiting(pane)) setForecastTime(pane, pane.index + 1);
    if (!pane.timeFrames[pane.index + 1]) playingMaps.delete(pane);
  }
  if (playingMaps.size !== before) updatePlayback();
}

function seek(pane, position) {
  if (pane === activePane()) clearTimeout(seekTimeout);
  stopPlayback(pane);
  setForecastTime(pane, position);
}

const narrowLayout = window.matchMedia('(max-width: 700px)');

function toggleControls(open, moveFocus = true) {
  const reopen = byId('controls-open');
  controls.classList.toggle('open', open);
  controls.parentElement.classList.toggle('controls-collapsed', !open);
  reopen.hidden = open;
  if (!open && runMenu.matches(':popover-open')) runMenu.hidePopover();
  if (moveFocus) (open ? byId(activePane().modelKey) : reopen).focus({ preventScroll: true });
}

toggleControls(!narrowLayout.matches, false);
narrowLayout.addEventListener('change', (event) => toggleControls(!event.matches, false));
byId('controls-open').addEventListener('click', () => toggleControls(true));
byId('controls-close').addEventListener('click', () => toggleControls(false));
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || help.open || runMenu.matches(':popover-open') || toolsOpen()) return;
  const pane = event.target === document.body ? activePane() : shownPanes().find((map) => map.canvas === event.target);
  if (pane?.timeFrames.length > 1 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    if (pane !== activePane()) selectMapPanel(pane.number, false);
    seek(pane, pane.index + (event.key === 'ArrowLeft' ? -1 : 1));
    return;
  }
  if (event.key !== 'Escape') return;
  if (curveEditor.escape()) {
    event.preventDefault();
    return;
  }
  if (controls.classList.contains('open') && (narrowLayout.matches || controls.contains(event.target))) toggleControls(false);
  else clearPoint(true);
});

function catalogRuns(key) {
  const runs = runCatalogs.get(key)?.runs;
  return new Map([...(runs?.upper ?? []), ...(runs?.surface ?? [])]);
}

function renderRunNotice() {
  const key = activePane().modelKey;
  for (const model of Object.keys(MODEL)) byId(model).toggleAttribute('data-new-run', incomingRuns.has(model));
  runControl.toggleAttribute('data-new-run', incomingRuns.size > 0);
  latestRunButton.toggleAttribute('data-new-run', incomingRuns.has(key));
  const message = incomingRuns.size ? '新しい初期値 ' + [...incomingRuns]
    .map(([model, run]) => MODEL[model].label + (model === key ? ' ' + jst(run) + ' JST' : '')).join('、') : '';
  if (runUpdate.textContent !== message) runUpdate.textContent = message;
}

function recordReadyRun(key, initial = false) {
  const run = latestReadyRun(key) ?? '';
  const previous = checkedRuns.get(key);
  if (previous !== undefined && run <= previous) return false;
  checkedRuns.set(key, run);
  // Startup sources can finish in any order. Their newest run is the
  // baseline for later polls, even when the first map is already visible.
  if (initial || previous === undefined || shownPanes().some((pane) => pane.modelKey === key && pane.model?.run >= run)) return false;
  incomingRuns.set(key, run);
  return true;
}

function enableRunSound(event) {
  if (!event.isTrusted || !runSound.checked || runAudio?.state === 'running') return;
  const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    runAudio ??= new AudioContextClass();
    runAudio.resume().catch(() => {});
  } catch { /* The visual notification remains available. */ }
}

function playRunSound() {
  if (!runSound.checked || runAudio?.state !== 'running') return;
  const start = runAudio.currentTime;
  const tone = runAudio.createOscillator();
  const volume = runAudio.createGain();
  tone.frequency.setValueAtTime(660, start);
  tone.frequency.setValueAtTime(880, start + .12);
  volume.gain.setValueAtTime(0, start);
  volume.gain.linearRampToValueAtTime(.09, start + .02);
  volume.gain.linearRampToValueAtTime(0, start + .28);
  tone.connect(volume).connect(runAudio.destination);
  tone.addEventListener('ended', () => {
    tone.disconnect();
    volume.disconnect();
  }, { once: true });
  tone.start(start);
  tone.stop(start + .28);
}

for (const event of ['click', 'keydown']) document.addEventListener(event, enableRunSound, { capture: true });

function renderRunControl(pane = activePane()) {
  if (!forecasts || pane !== activePane()) return;
  renderRunNotice();
  const { modelKey, model, pendingRun, runProblem, selectedRuns } = pane;
  const catalog = runCatalogs.get(modelKey);
  const selection = pendingRun?.run ?? model?.run ?? selectedRuns[modelKey] ?? '';
  const missingRun = !model && !pendingRun ? selection : '';
  const available = runOptions(pane);
  const names = new Set(catalogRuns(modelKey).keys());
  const prepared = new Set(dailyRuns(modelKey));
  const retained = previousRuns.get(modelKey)?.surface.run;
  if (retained) prepared.add(retained);
  for (const run of prepared) names.add(run);
  for (const run of available) names.add(run.run);
  if (selection) names.add(selection);
  const days = [...names].sort().reverse();
  const latestRun = latestReadyRun(modelKey);
  latestRunButton.disabled = !latestRun || pendingRun?.run === latestRun;
  const key = [modelKey, missingRun, ...prepared, '', ...days].join('/');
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
      const choice = document.createElement('div');
      choice.setAttribute('role', 'option');
      choice.setAttribute('aria-selected', 'false');
      choice.classList.toggle('run-fast', run !== missingRun && prepared.has(run));
      choice.dataset.run = run;
      choice.id = 'run-option-' + i;
      choice.textContent = jst(run) + ' JST' + (run === missingRun ? ' ・ 配信なし' : '');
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
  runValue.classList.toggle('run-fast', !!selected?.classList.contains('run-fast'));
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
  selectRun(activePane(), item.dataset.run);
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
  if (entry.pending || (entry.expires ?? 0) > Date.now()) return entry.pending;
  runCatalogs.set(key, entry);
  const readyRun = latestReadyRun(key);
  const latest = { surface: readyRun, upper: readyRun };
  entry.pending = archiveModule().then(({ historyCatalog }) => historyCatalog(key, latest)).then((runs) => {
    entry.runs = runs;
    entry.failed = false;
    entry.expires = Date.now() + 10 * 60 * 1000;
  }).catch(() => {
    entry.failed = true;
    entry.expires = Date.now() + 30000;
  }).finally(() => {
    entry.pending = null;
    if (key === activePane().modelKey) renderRunControl();
  });
  if (key === activePane().modelKey) renderRunControl();
  return entry.pending;
}

function refreshSourceRun(key, known = latestReadyRun(key)) {
  if (sourcePending.has(key)) return sourcePending.get(key);
  const early = preparedRuns.get(key);
  const waitingForUpper = key === 'ecmwf' && early && !early.upper;
  if (waitingForUpper) known = sourceRuns.get(key)?.surface.run ?? '';
  const job = archiveModule().then(({ latestSourceRun }) => latestSourceRun(key, known)).then((pair) => {
    if (!pair.surface || !pair.upper) return;
    const run = pair.surface.run;
    const prepared = preparedRuns.get(key);
    if (run > (latestReadyRun(key) ?? known ?? '')) sourceRuns.set(key, pair);
    else if (run === prepared?.surface.run && !prepared.upper && run > (sourceRuns.get(key)?.surface.run ?? '')) {
      sourceRuns.set(key, pair);
      forecastArrived(key, { run, timelineChanged: true });
    }
  }).finally(() => sourcePending.delete(key));
  sourcePending.set(key, job);
  return job;
}

function cancelRunSelection(pane) {
  pane.pendingRun = undefined;
  pane.runProblem = '';
}

async function selectRun(pane, run) {
  cancelRunSelection(pane);
  stopPlayback(pane);
  const key = pane.modelKey;
  if (dailyRuns(key).includes(run) && !dailyData(key, run)) {
    // The live and retained options already have a working map. Never block
    // them on a second server. Older selections load only their own indices.
    if (preparedTimes(key, run)) ensureDaily(key, run).catch(() => {});
    else {
      const request = { run };
      pane.pendingRun = request;
      renderRunControl(pane);
      await ensureDaily(key, run).catch(() => {});
      if (pane.pendingRun !== request) return;
      pane.pendingRun = undefined;
    }
  }
  const available = runOptions(pane);
  const retryPartial = Boolean(archiveRunNotice(pane)) && pane.model?.run === run;
  if (!retryPartial && available.some((item) => item.run === run)) {
    const pair = pane.archives[key];
    const archived = !preparedTimes(key, run) && (pair?.surface?.run === run || pair?.upper?.run === run);
    pane.selectedRuns[key] = run;
    reconcileModel(pane, archived ? run : pane.requestedEnd);
    return;
  }
  const candidate = catalogRuns(key).get(run);
  if (!candidate) {
    if (dailyRuns(key).includes(run)) pane.runProblem = jst(run) + ' JSTの予報データを取得できませんでした。';
    renderRunControl(pane);
    return;
  }
  const request = { run };
  pane.pendingRun = request;
  renderRunControl(pane);
  try {
    const { openHistory } = await archiveModule();
    const pair = await openHistory(key, candidate, key === 'gfs');
    if (pane.pendingRun !== request) return;
    if (!pair.surface && !pair.upper) {
      pane.runProblem = jst(run) + ' JSTの初期値は、取得元に利用できる予報データが見つかりません。';
      return;
    }
    pane.pendingRun = undefined;
    pane.archives[key] = pair;
    pane.selectedRuns[key] = run;
    reconcileModel(pane, run);
  } catch {
    if (pane.pendingRun === request) pane.runProblem = jst(run) + ' JSTの予報を取得できませんでした。';
  } finally {
    if (pane.pendingRun === request) {
      pane.pendingRun = undefined;
      renderRunControl(pane);
    }
  }
}

async function matchForecastRun(pane, first, run, end) {
  const key = pane.modelKey;
  if (dailyRuns(key).includes(run) && !dailyData(key, run)) await ensureDaily(key, run).catch(() => {});
  const domains = ['surface', 'upper'];
  const available = domains.map((domain) => runOptions(pane, domain).find((forecast) => forecast.run === run));
  let archive = key === first.modelKey ? first.archives[key] : undefined;
  const hasTime = (forecasts) => forecastFrames(forecasts.filter(Boolean), key)
    .some((frame) => Date.parse(frame.end) === Date.parse(end));
  if (hasTime(available)) return {};
  if (!available.some(Boolean) && !Object.values(archive ?? {}).some((forecast) => forecast.run === run)) {
    await loadRunCatalog(key);
    const candidate = catalogRuns(key).get(run);
    if (candidate) {
      const { openHistory } = await archiveModule();
      archive = await openHistory(key, candidate);
    }
  }
  const combined = domains.map((domain, i) => {
    const record = archive?.[domain];
    return available[i] ?? (record?.run === run ? record : undefined);
  });
  return hasTime(combined) ? { archive } : null;
}

async function matchFirstForecast() {
  const first = panes[0];
  const run = first.model?.run;
  const end = first.timeFrames[first.index]?.end;
  if (matchingTime || mapCount < 2 || !run || !end) return;
  clearTimeout(seekTimeout);
  stopPlayback();
  matchingTime = true;
  renderForecastTimeMode();
  const visible = shownPanes();
  const snapshot = visible.map((pane) => [pane.drawVersion, pane.pendingRun]);
  const linked = timeSyncEnabled();
  try {
    const matches = await Promise.allSettled(visible.slice(1).map((pane) => matchForecastRun(pane, first, run, end)));
    if (mapCount !== visible.length || linked !== timeSyncEnabled() || visible.some((pane, i) =>
      pane !== panes[i] || pane.drawVersion !== snapshot[i][0] || pane.pendingRun !== snapshot[i][1])) return;
    sharedForecastEnd = linked ? end : undefined;
    renderPaneTimeNote(first);
    for (const [i, pane] of visible.slice(1).entries()) {
      const match = matches[i];
      if (match.status === 'fulfilled' && match.value) {
        cancelRunSelection(pane);
        if (match.value.archive) pane.archives[pane.modelKey] = match.value.archive;
        pane.selectedRuns[pane.modelKey] = run;
        reconcileModel(pane, end);
      } else {
        pane.timeMatchNotice = match.status === 'rejected' || runCatalogs.get(pane.modelKey)?.failed
          ? '1枚目と同じ予報を確認できません' : '1枚目と同じ初期値・FTの予報なし';
        renderPaneTimeNote(pane);
      }
    }
  } finally {
    matchingTime = false;
    renderForecastTimeMode();
  }
}

function syncPresetButtons(pane) {
  let description = '';
  for (const button of pane.presetButtons) {
    const preset = WEATHER_PRESETS[button.dataset.weatherPreset];
    const active = !button.hidden && pane.stack.matchesPreset(preset);
    if (button.getAttribute('aria-pressed') !== String(active)) button.setAttribute('aria-pressed', String(active));
    if (active) description = preset.description;
  }
  const status = pane.get('weather-preset-status');
  if (status.textContent !== description) status.textContent = description;
  status.hidden = !description;
}

function applyWeatherPreset(pane, preset) {
  if (!pane.model) return;
  stopPlayback(pane);
  pane.stack.replaceOverlays(preset.layers, preset);
  paintSelectedFrame(pane);
  queueAdjacentFrames(pane);
}

for (const key of Object.keys(MODEL)) {
  byId(key).addEventListener('click', () => {
    const pane = activePane();
    if (!forecasts || key === pane.modelKey) return;
    cancelRunSelection(pane);
    stopPlayback(pane);
    pane.modelKey = key;
    reconcileModel(pane);
    if (!pane.model && !pane.selectedRuns[key]) refreshSourceRun(key).then(() => {
      if (pane.modelKey === key && !pane.selectedRuns[key] && !pane.pendingRun) reconcileModel(pane);
    }).catch(() => {
      if (pane.modelKey === key && !pane.model && !pane.pendingRun) {
        setStatus(pane, '地上・上層のそろった初期値を取得できませんでした。', true);
      }
    });
  });
}
runControl.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  if (!runMenu.matches(':popover-open')) runControl.click();
});
runControl.addEventListener('focus', () => { if (forecasts) loadRunCatalog(activePane().modelKey); });
latestRunButton.addEventListener('click', () => {
  const pane = activePane();
  const latest = latestReadyRun(pane.modelKey);
  if (latest) selectRun(pane, latest);
});
timeSync.addEventListener('click', () => {
  clearTimeout(seekTimeout);
  stopPlayback();
  const enabled = !timeSyncEnabled();
  timeSync.setAttribute('aria-pressed', String(enabled));
  sharedForecastEnd = enabled ? activePane().requestedEnd : undefined;
  for (const pane of shownPanes()) {
    pane.timeMatchNotice = '';
    followForecastTime(pane);
  }
  renderForecastTimeMode();
});
timeMatch.addEventListener('click', matchFirstForecast);
let toolsPinned = false;
let toolsCloseTimer;
const toolsOpen = () => toolsPanel.matches(':popover-open');
function positionToolsPanel() {
  const rect = toolsButton.getBoundingClientRect();
  const width = Math.min(234, window.innerWidth - 16);
  toolsPanel.style.top = rect.bottom + 'px';
  toolsPanel.style.left = Math.max(8, rect.right - width) + 'px';
}

toolsPanel.addEventListener('beforetoggle', (event) => {
  if (event.newState === 'open') positionToolsPanel();
});
toolsPanel.addEventListener('toggle', () => {
  const open = toolsOpen();
  toolsButton.setAttribute('aria-expanded', String(open));
  if (!open) toolsPinned = false;
});
for (const control of [toolsButton, toolsPanel]) {
  control.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(toolsCloseTimer);
    if (control === toolsButton && !toolsOpen()) toolsPanel.showPopover();
  });
  control.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'mouse' || toolsPinned) return;
    toolsCloseTimer = setTimeout(() => {
      if (toolsOpen() && !toolsPinned && !toolsPanel.contains(document.activeElement)) toolsPanel.hidePopover();
    }, 140);
  });
}
toolsButton.addEventListener('click', (event) => {
  event.preventDefault();
  clearTimeout(toolsCloseTimer);
  if (toolsOpen() && toolsPinned) {
    toolsPanel.hidePopover();
    return;
  }
  toolsPinned = true;
  if (!toolsOpen()) toolsPanel.showPopover();
  if (event.detail === 0) mapCountControl.focus();
});
window.addEventListener('resize', () => { if (toolsOpen()) positionToolsPanel(); });

let volumeViewer;
byId('volume-mode')?.addEventListener('click', async () => {
  const pane = activePane();
  if (!pane.timeFrames[pane.index]) return;
  if (toolsOpen()) toolsPanel.hidePopover();
  stopPlayback();
  const { createVolumeViewer } = await import('./volume-viewer.js?v=place-centers-1');
  volumeViewer ??= createVolumeViewer(byId('volume-dialog'),
    async (key, run, end, signal) => (await archiveModule()).crossSectionFields(key, run, end, signal, { fullColumn:true }),
    async (key, run, end) => (await archiveModule()).upperSnowFrame(key, run, end),
    municipalityAt, geographicNames, loadAmedasStations);
  const model=pane.model, key=pane.modelKey;
  volumeViewer.open({ key: pane.modelKey, run: pane.model.run, index: pane.index,
    frames: pane.timeFrames, label: MODEL[pane.modelKey].label, formatTime: jst,
    point: pane.map.pin, geometry: mapGeometry,
    loadClouds: async (end,grid) => {
      const same=model.grid?.every((v,i)=>Math.abs(v-grid[i])<1e-8);
      const frame=model.frames.findIndex(f=>f.end===end);
      // Resolve the total by the same entry points as the Surface overlay.
      // Its grid can differ from that of the vertical profiles.
      const mapTotal=!model.archive && frame>=0
        ? loadElement(model,key,undefined,'cloud_total').then(series=>elementFrame(model,frame,'cloud_total',series))
        : loadMapFields({model,element:'cloud_total',end,domain:'surface'},key);
      const bands=same ? cloudsAtTime(model,key,end)
        : archiveModule().then(m=>m.weatherCloudFrame(key,model.run,end));
      const [layers,map]=await Promise.all([bands.catch(()=>({})),mapTotal.catch(()=>({}))]);
      // The matching vertical run can still have total cover when the map
      // request failed. Keep that grid paired with its own samples.
      if (!map.cloud_total && layers.cloud_total?.length===grid[4]*grid[5])
        return {layers,total:layers.cloud_total,totalGrid:grid};
      return {layers,total:map.cloud_total,totalGrid:map.grid ?? model.grid ?? grid};
    } });
});

curveButton.addEventListener('click', () => {
  if (toolsOpen()) toolsPanel.hidePopover();
  if (!curveEditor.opened) {
    stopPlayback();
    clearPoint(false);
    soundingButton.setAttribute('aria-pressed', 'false');
    sectionButton.setAttribute('aria-pressed', 'false');
    if (!sectionSelection?.route) resetSectionSelection();
    selectMapPanel(panelIndex);
  }
  curveEditor.toggle(activePane().map);
});
soundingButton.addEventListener('click', (event) => {
  if (toolsOpen()) toolsPanel.hidePopover();
  curveEditor.close();
  const enabled = soundingButton.getAttribute('aria-pressed') !== 'true';
  soundingButton.setAttribute('aria-pressed', String(enabled));
  if (enabled) {
    sectionButton.setAttribute('aria-pressed', 'false');
    if (!sectionSelection?.route) resetSectionSelection();
  }
  renderAnalysisModes();
  if (enabled && event.detail === 0) {
    const pane = selectingSounding(activePane()) ? activePane() : shownPanes().find(selectingSounding);
    pane?.canvas.focus();
  }
});
sectionButton.addEventListener('click', () => {
  if (toolsOpen()) toolsPanel.hidePopover();
  curveEditor.close();
  const enabled = sectionButton.getAttribute('aria-pressed') !== 'true';
  sectionButton.setAttribute('aria-pressed', String(enabled));
  if (enabled) soundingButton.setAttribute('aria-pressed', 'false');
  if (!sectionSelection?.route) resetSectionSelection();
  renderAnalysisModes();
  if (enabled) reopenSection();
});
sectionReopen.addEventListener('click', reopenSection);
sectionReset.addEventListener('click', redrawSection);
byId('section-dialog-reset').addEventListener('click', redrawSection);
sectionTime.addEventListener('change', () => selectSectionTime(sectionTime.selectedIndex));
sectionPrevious.addEventListener('click', () => selectSectionTime(sectionSelection?.index - 1));
sectionNext.addEventListener('click', () => selectSectionTime(sectionSelection?.index + 1));
timeControl.addEventListener('change', () => seek(activePane(), timeControl.selectedIndex));
timeline.addEventListener('input', () => {
  const pane = activePane();
  const position = Number(timeline.value);
  const end = pane.timeFrames[position]?.end;
  if (end && end !== pane.timeFrames[pane.index]?.end && isWeatherWaiting(pane, end)) {
    stopPlayback(pane);
    clearTimeout(seekTimeout);
    seekTimeout = setTimeout(() => seek(pane, position), 90);
  } else {
    seek(pane, position);
  }
});
timeline.addEventListener('change', () => {
  const pane = activePane();
  if (pane.model && pane.index !== Number(timeline.value)) seek(pane, Number(timeline.value));
});
for (const button of forecastMoveButtons) {
  button.addEventListener('click', () => moveVisibleForecasts(button.dataset.forecastMove));
}
play.addEventListener('click', () => playback ? stopPlayback() : startPlayback());
playSpeed.addEventListener('change', () => {
  if (!playback) return;
  clearInterval(playback);
  playback = 0;
  updatePlayback();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPlayback();
  else updateForecast();
});
window.addEventListener('blur', () => syncMapCursor());
byId('close-point').addEventListener('click', () => clearPoint(true));
byId('help-open').addEventListener('click', () => help.showModal());
byId('help-close').addEventListener('click', () => help.close());

// A slow source or another model must not hold back a newly prepared FT.
// Keep the user's selected run; the existing notification offers newer runs.
function forecastArrived(key, { run, timelineChanged, initial } = {}) {
  if (!forecasts || !latestReadyRun(key)) return;
  const arrived = recordReadyRun(key, initial);
  for (const pane of shownPanes()) {
    if (pane.modelKey !== key || pane.pendingRun) continue;
    if (!pane.model && !pane.selectedRuns[key]) {
      reconcileModel(pane);
    } else if (run && pane.model?.run === run) {
      if (timelineChanged) reconcileModel(pane);
      else paintSelectedFrame(pane);
    } else showStatus(pane);
  }
  renderRunControl();
  if (arrived) playRunSound();
}

async function ensureDaily(key, run, initial = false) {
  const { dailyForecast, preparedForecast } = await archiveModule();
  const data = await dailyForecast(key, run);
  if (!data || data !== dailyData(key, run) || dailyPairs.has(data)) return;
  dailyPairs.set(data, preparedForecast(key, data.model));
  forecastArrived(key, { run, timelineChanged: true, initial });
}

async function updateDaily(key, initial) {
  await refreshDaily(key);
  if (forecasts && activePane().modelKey === key) renderRunControl();
  const [newest] = dailyRuns(key);
  if (newest) await ensureDaily(key, newest, initial);
}

async function updatePrepared(key, initial = false) {
  const [index, { preparedForecast }] = await Promise.all([refreshPrepared(key), archiveModule()]);
  // Retire only the fast option. A pane displaying the previous run keeps
  // its selection and can still use the original source after the handover.
  const retired = previousRuns.get(key)?.surface.run !== previousPrepared(key)?.run && previousRuns.delete(key);
  refreshPrevious(key).then(prior => {
    if (!prior || prior !== previousPrepared(key) || previousRuns.get(key)?.surface.run === prior.run) return;
    previousRuns.set(key, preparedForecast(key, prior));
    columnIndex(key, prior.run).catch(() => {});
    forecastArrived(key, { run: prior.run, timelineChanged: true, initial });
  }).catch(() => {});
  if (!index) return;
  columnIndex(key, index.run, false, true).catch(() => {});
  const previous = preparedRuns.get(key);
  const sameRun = previous?.surface.run === index.run;
  const timelineChanged = retired || !sameRun || previous.surface.archive.meta.times.length !== index.times.length ||
    Boolean(previous.upper) !== Object.values(index.frames).some(frame => frame.upper);
  if (timelineChanged) preparedRuns.set(key, preparedForecast(key, index));
  forecastArrived(key, { run: index.run, timelineChanged, initial });
  return index;
}

const published = { models: {}, history: {}, upper: {} };
const jmaModels = ['msm', 'gsm'];
async function updatePublished(key, initial = false) {
  const { model, history, upper } = await readForecast(key);
  if (model.run < published.models[key]?.run) return;
  const changed = runSignature(model) !== runSignature(published.models[key]) ||
    JSON.stringify(upper) !== JSON.stringify(published.upper[key]) ||
    history.map(runSignature).join() !== (published.history[key] ?? []).map(runSignature).join();
  if (!changed) return;
  published.models[key] = model;
  published.upper[key] = upper;
  published.history[key] = history;
  forecastArrived(key, { initial });
}

function refreshFast(key, initial = false) {
  return [updatePrepared(key, initial), updateDaily(key, initial)];
}

function checkSource(key, initial = false) {
  return refreshSourceRun(key).then(() => forecastArrived(key, { initial }));
}

function updateForecast() {
  if (!forecasts || forecastRefresh) return forecastRefresh;
  const models = Object.keys(MODEL);
  forecastRefresh = Promise.allSettled([
    ...jmaModels.map(key => updatePublished(key)),
    ...models.map(key => checkSource(key)), ...models.flatMap(key => refreshFast(key)),
  ]).finally(() => { forecastRefresh = undefined; });
  loadRunCatalog(activePane().modelKey);
  return forecastRefresh;
}

// Start all sites independently. Prefer the small live MSM index, but let
// history or the native layers start the map when that index is unavailable.
const initialFast = Object.fromEntries(Object.keys(MODEL).map(key =>
  [key, refreshFast(key, true).map(job => job.catch(() => undefined))]));
const initialPublished = Object.fromEntries(jmaModels.map(key =>
  [key, updatePublished(key, true).catch(() => undefined)]));
const [initialMap, initialHistory] = initialFast[DEFAULT_MODEL];
const initialForecast = Promise.race([
  initialMap,
  Promise.race([initialHistory, initialPublished[DEFAULT_MODEL]])
    .then(() => new Promise(resolve => setTimeout(resolve, 200))),
]);
Promise.all([loadJson('boundaries.json'), initialForecast]).then(([geometry]) => {
  mapGeometry = geometry;
  for (const pane of panes) pane.map.setGeometry(geometry);
  forecasts = published;
  for (const key of Object.keys(MODEL)) if (latestReadyRun(key)) recordReadyRun(key);
  panes[0].stack.replaceOverlays(DEFAULT_PRESET.layers, DEFAULT_PRESET);
  for (const pane of panes) reconcileModel(pane);
  Promise.allSettled(Object.keys(MODEL).map(key => checkSource(key, true)));
  if (timeSyncEnabled() && !sharedForecastEnd) setForecastTime(activePane(), activePane().index);
  let minute = 0;
  setInterval(() => {
    if (++minute % 5 === 0) updateForecast();
    else if (!document.hidden) Promise.allSettled(Object.keys(MODEL).flatMap(key => refreshFast(key)));
  }, 60000);
}).catch(() => {
  for (const pane of panes) {
    setStatus(pane, '予報データを取得できません', true);
    pane.get('map-message').textContent = '時間をおいてページを再読み込みしてください';
  }
});
