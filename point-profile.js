import { MISSING, SHOWALTER_LEVELS, colorFor, elementScale, equivalentPotentialTemperature, fieldAt, reading, snowGrid, windDirection } from './layers.js?v=cin-ssi';
import { addWindBarb } from './overlays.js?v=gsm-native-times';
import { boundaryLayerStarts, dewPoint, pressureAtElevation, showalterParcel, soundingCurves, soundingProjection,
  surfaceParcel, virtualTemperatureCelsius, wetBulb } from './profile-thermodynamics.js?v=cin-ssi';

const HOUR = 3600000;
const groundBand = { name: 'ground', domain: 'surface', levels: [0, 0] };
const ELEVATION_URL = 'https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php';
const MUNICIPALITY_URL = 'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress';
const MUNICIPALITY_NAMES_URL = 'https://maps.gsi.go.jp/js/muni.js';
let municipalityNames;
const upperBands = [[500, 1000], [300, 499], [100, 299]]
  .map((levels) => ({ name: 'upper' + levels[0], domain: 'upper', levels }));
const parcelColor = '#f7fafc';
const editColor = '#b5ff62';
const showalterColors = { ssi: '#ffb76c', ssi925: '#f49bc4' };
const showalterLayers = Object.entries(SHOWALTER_LEVELS).map(([field, [launch, target]]) => ({
  field, launch, target, name: elementScale(field).name, color: showalterColors[field],
}));
const referenceIsotherms = [
  { temperature: 0, label: '0 ℃', color: '#d1e3f7', dashes: [3, 3] },
  { temperature: -10, label: '−10 ℃', color: '#8eb8ff', dashes: [7, 4] },
];
const lfcColor = '#ffe580';
const parcelMarkers = [['LCL', 'lcl', '#a6f17d'], ['LFC', 'lfc', lfcColor], ['EL', 'el', '#f99de1']];
const virtualCurves = [
  { field: 'environmentVirtual', label: '環境の仮温度', color: '#c3adff', dashes: [7, 3] },
  { field: 'parcelVirtual', label: 'パーセルの仮温度', color: '#5cebd2', dashes: [2, 3] },
];
const elements = {
  temperature: { name: '気温', unit: '℃', digits: 1, surface: ['temperature'], upper: ['upper_temperature'], ground: '地上2 m' },
  rain: { name: '降水量', unit: 'mm', digits: 1, surface: ['rain'], ground: '地上' },
  snow: { name: '降雪量（地上雪水比）', unit: 'cm', digits: 1, surface: ['rain', 'temperature'], ground: '地上' },
  snow_upper: { name: '降雪量（上空考慮）', unit: 'cm', digits: 1, surface: ['rain', 'temperature'], ground: '地上' },
  surface_pressure: { name: '地上気圧', unit: 'hPa', digits: 1, surface: ['surface_pressure'], ground: '地上（推定）' },
  wind: { name: '風向・風速', unit: 'm/s', digits: 1, surface: ['u', 'v'], upper: ['u', 'v'], ground: '地上10 m' },
  humidity: { name: '湿度', unit: '%', digits: 1, surface: ['humidity'], upper: ['upper_humidity'], ground: '地上2 m' },
  height: { name: '高度', unit: 'm', digits: 0, scale: 1, upper: ['height'] },
  theta_e: { name: '相当温位', unit: 'K', digits: 0, upper: ['upper_temperature', 'upper_humidity'] },
  omega: { name: '鉛直流', unit: 'Pa/s', digits: 2, scale: elementScale('omega').scale, upper: ['omega'], tableOnly: true },
};
const graphElements = Object.keys(elements).filter((element) =>
  element !== 'temperature' && elements[element].upper && !elements[element].tableOnly);
const tableElements = ['temperature', 'rain', 'snow', 'snow_upper', 'surface_pressure',
  'height', 'wind', 'humidity', 'theta_e', 'omega'];
const capeLabels = { sfc: 'SBCAPE', ml: 'MLCAPE', fcst: 'FCST CAPE', mu: 'MUCAPE' };
const fieldsByDomain = Object.fromEntries(['surface', 'upper'].map((domain) =>
  [domain, [...new Set(Object.values(elements).flatMap((spec) => spec[domain] ?? []))]]));
const profilePalettes = {
  temperature: {
    title: '気温・露点温度・湿球温度（℃）', limits: [-2, -1, 0, 1, 2, 3, 5, 10],
    labels: ['−2未満', '−2以上・−1未満', '−1以上・0以下', '0超・1未満', '1以上・2未満', '2以上・3未満',
      '3以上・5未満', '5以上・10未満', '10以上'],
    fills: ['#28396d', '#244d76', '#226271', '#67502b', '#785223', '#854828', '#88393a', '#813049', '#6e254b'],
    markers: ['#a5b2ff', '#7bbaff', '#6bdde9', '#f3cb80', '#fab851', '#ff9c61', '#ff8279', '#ff6f92', '#f781c2'],
  },
  wind: {
    title: '風速（m/s）', limits: [5, 10, 15, 20, 25, 30],
    labels: ['5未満', '5以上・10未満', '10以上・15未満', '15以上・20未満', '20以上・25未満', '25以上・30未満', '30以上'],
    fills: ['#2f4157', '#24576d', '#28614a', '#6e6026', '#82532b', '#862f46', '#672b69'],
    markers: ['#a9c1df', '#68c9ee', '#66db9b', '#eddb65', '#ffad67', '#ff7393', '#e994eb'],
  },
  omega: {
    title: '鉛直流（Pa/s）',
    labels: ['上昇（負）', '0.00', '下降（正）'],
    fills: ['#854828', '#293541', '#244d76'],
  },
};

export function profileColorBand(element, value) {
  if (element === 'omega') return 1 + Math.sign(value);
  const { limits } = profilePalettes[element];
  const index = limits.findIndex((limit) => value < limit || (value === 0 && limit === 0));
  return index < 0 ? limits.length : index;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

async function locationResponse(url, signal) {
  const timeout = AbortSignal.timeout(7000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok) throw new Error('Location data unavailable');
  return response;
}

async function readMunicipalityNames() {
  const source = await (await locationResponse(MUNICIPALITY_NAMES_URL)).text();
  const names = new Map();
  // Read the published names as text without executing the source as JavaScript.
  const entry = /^GSI\.MUNI_ARRAY\["(\d{4,5})"\]\s*=\s*'\d{1,2},([^,']+),\1,([^']+)';/gm;
  for (const [, code, prefecture, municipality] of source.matchAll(entry)) {
    names.set(code.padStart(5, '0'), { prefecture, municipality: municipality.replace(/\s+/g, '') });
  }
  if (!names.size) throw new Error('Municipality names unavailable');
  return names;
}

export async function municipalityAt([lon, lat], signal) {
  const query = new URLSearchParams({ lon, lat });
  const response = await locationResponse(MUNICIPALITY_URL + '?' + query, signal);
  const { results } = await response.json();
  const code = results?.muniCd;
  if (typeof code !== 'string' || !/^\d{4,5}$/.test(code)) return null;
  signal.throwIfAborted();
  municipalityNames ??= readMunicipalityNames().catch((error) => {
    municipalityNames = undefined;
    throw error;
  });
  return (await municipalityNames).get(code.padStart(5, '0')) ?? null;
}

async function elevationAt(query, signal) {
  const response = await locationResponse(ELEVATION_URL + '?' + query + '&outtype=JSON', signal);
  const { elevation } = await response.json();
  return Number.isFinite(elevation) ? elevation : null;
}

function elevationLabel(elevation) {
  return '標高 ' + elevation.toLocaleString('ja-JP', { maximumFractionDigits: 1 }) + ' m';
}

async function showLocationValue(target, value, empty, failure, signal) {
  try {
    const text = await value;
    if (!signal.aborted) target.textContent = text ?? empty;
  } catch {
    if (!signal.aborted) target.textContent = failure;
  }
}

export function altitudePressure(samples, altitude) {
  if (!Number.isFinite(altitude)) return null;
  const exact = samples.find(([, height]) => height === altitude);
  if (exact) return exact[0];
  for (let i = 1; i < samples.length; i += 1) {
    const [upperPressure, upperHeight] = samples[i - 1];
    const [lowerPressure, lowerHeight] = samples[i];
    if (!Number.isFinite(upperHeight) || !Number.isFinite(lowerHeight)
        || upperHeight <= lowerHeight || altitude > upperHeight || altitude < lowerHeight) continue;
    const fraction = (upperHeight - altitude) / (upperHeight - lowerHeight);
    return upperPressure * (lowerPressure / upperPressure) ** fraction;
  }
  return null;
}

export function parcelStartPressure(levels, height, temperature) {
  if (!Number.isFinite(height)) return null;
  const samples = levels.map(({ pressure, height }) => [pressure, height]).reverse();
  const pressure = altitudePressure(samples, height);
  if (pressure !== null) return pressure;
  const bottom = levels.find(({ pressure }) => pressure === 1000);
  if (height < bottom?.height && Number.isFinite(temperature)) {
    const estimate = pressureAtElevation(1000, temperature, height - bottom.height);
    if (estimate > 1000 && estimate <= 1100) return estimate;
  }
  return null;
}

export function profileValueColor(element, value, marker = false) {
  if (element === 'humidity') {
    const fraction = clamp(value, 0, 100) / 100;
    return '#' + [255, Math.round(214 + 41 * fraction), Math.round(74 + 181 * fraction)]
      .map((channel) => channel.toString(16).padStart(2, '0')).join('');
  }
  if (element === 'theta_e') return colorFor(element, value);
  const palette = profilePalettes[element];
  if (!palette) return null;
  const colors = (marker ? palette.markers : undefined) ?? palette.fills;
  return colors[profileColorBand(element, value)];
}

function foreground(background) {
  const channels = background.slice(1).match(/../g).map((hex) => {
    const channel = Number.parseInt(hex, 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  const light = .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
  return light >= .179 ? '#000000' : '#ffffff';
}

function number(value, digits) {
  const factor = 10 ** digits;
  return (Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * factor) / factor).toFixed(digits);
}

function valuesFor(element, { level, fields }, hours) {
  const { digits, scale = 10 } = elements[element];
  const snowfall = element === 'snow' || element === 'snow_upper';
  const precipitation = element === 'rain' || snowfall;
  const snow = element === 'snow_upper' ? fields.snow_upper
    : element === 'snow' && fields.rain && fields.temperature ? snowGrid(fields.rain, fields.temperature) : null;
  const theta = element === 'theta_e' && fields.upper_temperature && fields.upper_humidity
    ? equivalentPotentialTemperature(level, fields.upper_temperature, fields.upper_humidity) : null;
  return hours.map((hour) => {
    if (precipitation && (!hour || !Number.isFinite(fieldAt(fields.rain, hour)))) return null;
    let value;
    let direction;
    let wind;
    if (element === 'wind') {
      const u = fieldAt(fields.u, hour);
      const v = fieldAt(fields.v, hour);
      value = Math.hypot(u, v);
      wind = [u, v];
      if (value >= .05) direction = Math.round(windDirection(u, v)) || 360;
    } else if (snowfall) {
      if (!snow) return null;
      const estimate = reading(element, { [element]: snow }, { index: hour });
      if (estimate.label === '-') return { value: 0, label: '-', noPrecipitation: true };
      value = estimate.value;
    } else if (theta) {
      value = theta[hour];
    } else {
      const field = level && (element === 'humidity' || element === 'temperature') ? 'upper_' + element : element;
      value = fieldAt(fields[field], hour, scale);
    }
    if (!Number.isFinite(value)) return null;
    if (precipitation && value === 0) return { value, label: '-', noPrecipitation: true };
    const label = number(value, digits);
    const rounded = Number(label);
    if (precipitation && value > 0 && rounded === 0) return { value, label: '<' + number(10 ** -digits, digits) };
    return { value: rounded, direction, label: element === 'omega' && rounded > 0 ? '+' + label : label, wind };
  });
}

export function createPointProfile(dialog, archiveModule, formatTime, onClose, seaAt, onTimeChange) {
  const get = (id) => document.getElementById(id);
  const levelLimit = get('profile-level-limit');
  const moistureRows = get('profile-moisture-rows');
  const sitePressureRow = get('profile-site-pressure-row');
  const content = get('profile-data');
  const chartList = get('profile-charts');
  const addChart = get('profile-add-chart');
  const context = get('profile-context');
  const contextToggle = get('profile-context-toggle');
  const analysis = get('profile-analysis-results');
  const viewButtons = [...dialog.querySelectorAll('[data-profile-view]')];
  const viewport = get('profile-viewport');
  const scroll = get('profile-scroll-slider');
  const table = get('profile-table');
  const previous = get('profile-prev');
  const next = get('profile-next');
  const status = get('profile-status');
  const municipality = get('profile-municipality');
  const elevation = get('profile-elevation');
  const cards = [];
  const collapsedSections = new Set();
  let view = 'both';
  let graphLevelLimit = '100';
  let tableLevelLimit = levelLimit.value;
  let contextExpanded = true;
  let parcelChoice = 'sfc';
  let parcelEditing = false;
  let editedStart;
  let request;
  let locationRequest;
  let session;
  let groups = {};
  let clock = [];
  let buttons = new Map();
  let active = -1;
  let renderedColumns = 0;

  get('profile-color-scales').prepend(...Object.values(profilePalettes).map(({ title, labels, fills }) => {
    const row = document.createElement('div');
    const heading = document.createElement('strong');
    heading.textContent = title;
    row.append(heading, ...labels.map((label, i) => {
      const band = document.createElement('span');
      band.style.backgroundColor = fills[i];
      band.textContent = label;
      return band;
    }));
    return row;
  }));
  const theta = elementScale('theta_e');
  for (const [key, title, limits] of [
    ['humidity', '湿度（%）', [0, 100]], ['theta_e', '相当温位（K）', theta.limits],
  ]) {
    const row = document.createElement('div');
    const heading = document.createElement('strong');
    heading.textContent = title;
    const legend = document.createElement('div');
    legend.className = 'profile-gradient';
    const distance = limits.at(-1) - limits[0];
    const offset = (value) => 100 * (value - limits[0]) / distance + '%';
    const colors = limits.map((limit) => profileValueColor(key, limit) + ' ' + offset(limit));
    const bar = document.createElement('div');
    bar.style.backgroundImage = 'linear-gradient(to right, ' + colors.join(', ') + ')';
    legend.append(bar, ...limits.map((limit) => {
      const tick = document.createElement('small');
      tick.textContent = limit;
      tick.style.left = offset(limit);
      return tick;
    }));
    row.append(heading, legend);
    get('profile-color-scales').append(row);
  }
  get('profile-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    request?.abort();
    locationRequest?.abort();
    session?.dataController.abort();
    cards.forEach((card) => finishPan(card));
    cancelParcelEdit();
    session = undefined;
    onClose();
  });
  viewButtons.forEach((button) => button.addEventListener('click', () => setView(button.dataset.profileView)));
  addChart.addEventListener('click', () => {
    makeCard(graphElements.find((element) => !cards.some((card) => card.element === element)) ?? graphElements[0]);
    refreshCards();
  });
  contextToggle.addEventListener('click', () => {
    contextExpanded = !contextExpanded;
    refreshContext();
    paintAnalysis();
  });
  levelLimit.addEventListener('change', () => {
    cards.forEach(resetZoom);
    load();
  });
  function refreshTable() {
    if (!session || viewport.hidden) return;
    fillTable();
    updateGraph();
  }
  moistureRows.addEventListener('change', refreshTable);
  sitePressureRow.addEventListener('change', refreshTable);
  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  get('profile-retry').addEventListener('click', () => {
    if (session?.gfs) {
      if (session.marineFailed) loadMarine(session, locationRequest.signal);
      loadGfs(session);
      return;
    }
    if (session?.parcelFailed) {
      session.parcelFailed = false;
      session.parcelRows = undefined;
    }
    if (session?.marineFailed) loadMarine(session, locationRequest.signal);
    load();
  });
  const finishPointer = (card, id) => {
    finishPan(card, id);
    finishParcelDrag(card, id);
  };
  const releasePointer = (event) => cards.forEach((card) => finishPointer(card, event.pointerId));
  document.addEventListener('pointerup', releasePointer, true);
  document.addEventListener('pointercancel', releasePointer, true);
  window.addEventListener('blur', () => cards.forEach((card) => finishPointer(card)));
  viewport.addEventListener('scroll', syncSlider, { passive: true });
  scroll.addEventListener('input', () => { viewport.scrollTop = scroll.valueAsNumber; });
  const resize = new ResizeObserver(() => {
    if (dialog.open && session) paint();
    syncSlider();
  });
  resize.observe(viewport);
  makeCard('temperature');
  refreshCards();

  function makeCard(element) {
    const isSounding = element === 'temperature';
    const dom = get('profile-chart-template').content.firstElementChild.cloneNode(true);
    const select = dom.querySelector('.profile-chart-element');
    const formatControl = dom.querySelector('.profile-sounding-format');
    const format = formatControl.querySelector('select');
    const parcelControl = dom.querySelector('.profile-parcel-choice');
    const parcelSelect = parcelControl.querySelector('select');
    const edit = dom.querySelector('.profile-parcel-edit');
    const virtualControl = dom.querySelector('.profile-virtual-temperature');
    const virtualLines = virtualControl.querySelector('input');
    const chart = dom.querySelector('canvas');
    const note = dom.querySelector('.profile-graph-note');
    const reset = dom.querySelector('.profile-zoom-reset');
    const remove = dom.querySelector('.profile-chart-remove');
    const tip = dom.querySelector('.profile-tooltip');
    const horizontal = dom.querySelector('.profile-guide-x');
    const vertical = dom.querySelector('.profile-guide-y');
    const card = { dom, chart, note, reset, remove, tip, horizontal, vertical, element, format, parcelSelect, edit, virtualLines, hits: [] };
    resetZoom(card);
    select.parentElement.hidden = isSounding;
    formatControl.hidden = parcelControl.hidden = edit.hidden = virtualControl.hidden = !isSounding;
    if (isSounding) {
      format.addEventListener('change', () => {
        resetZoom(card);
        paintCard(card);
      });
      parcelSelect.addEventListener('change', () => {
        parcelChoice = parcelSelect.value;
        cancelParcelEdit();
        const pressure = Number(parcelChoice.slice(2));
        if (parcelChoice.startsWith('p-') && pressure < Number(levelLimit.value)) {
          levelLimit.value = [...levelLimit.options].find(({ value }) => Number(value) <= pressure)?.value
            ?? levelLimit.options[levelLimit.length - 1].value;
          cards.forEach(resetZoom);
          load();
        }
        paint();
      });
      edit.addEventListener('click', () => {
        if (parcelEditing) cancelParcelEdit();
        else {
          parcelEditing = true;
          resetZoom(card);
        }
        paint();
      });
      virtualLines.addEventListener('change', () => paintCard(card));
    } else {
      select.replaceChildren(...graphElements.map((key) => new Option(elements[key].name + '（' + elements[key].unit + '）', key)));
      select.value = element;
      select.addEventListener('change', () => {
        card.element = select.value;
        resetZoom(card);
        updateGraph();
      });
    }
    reset.addEventListener('click', () => {
      resetZoom(card);
      paintCard(card);
    });
    remove.addEventListener('click', () => {
      if (isSounding) return;
      finishPan(card);
      cards.splice(cards.indexOf(card), 1);
      resize.unobserve(chart);
      dom.remove();
      refreshCards();
    });
    chart.addEventListener('wheel', (event) => zoomChart(card, event), { passive: false });
    chart.addEventListener('pointerdown', (event) => {
      if (!startParcelDrag(card, event)) startPan(card, event);
    });
    chart.addEventListener('pointermove', (event) => {
      if (card.parcelDrag) {
        moveParcelDrag(card, event);
        return;
      }
      if (card.pan?.id === event.pointerId && !(event.buttons & 1)) finishPan(card, event.pointerId);
      if (card.pan) movePan(card, event);
      else hoverChart(card, event);
    });
    chart.addEventListener('lostpointercapture', (event) => finishPointer(card, event.pointerId));
    chart.addEventListener('pointerleave', () => clearHover(card));
    cards.push(card);
    chartList.append(dom);
    resize.observe(chart);
  }

  function resetZoom(card) {
    finishPan(card);
    finishParcelDrag(card);
    card.editScale = undefined;
    card.zoom = { scale: 1, left: 0, top: 0 };
    card.reset.hidden = true;
    card.chart.classList.remove('profile-pan-ready');
  }

  function setView(mode) {
    if (view === 'graphs') graphLevelLimit = levelLimit.value;
    else tableLevelLimit = levelLimit.value;
    view = mode;
    if (mode === 'table') cancelParcelEdit();
    content.dataset.view = mode;
    viewButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.profileView === mode)));
    refreshContext();
    const limit = view === 'graphs' ? graphLevelLimit : tableLevelLimit;
    const rangeChanged = levelLimit.value !== limit;
    if (rangeChanged) {
      levelLimit.value = limit;
      cards.forEach(resetZoom);
    }
    refreshCards();
    if (rangeChanged) load();
  }

  function refreshContext() {
    contextToggle.hidden = view !== 'graphs';
    contextToggle.setAttribute('aria-expanded', String(contextExpanded));
    contextToggle.textContent = contextExpanded ? '解析・地図を折りたたむ' : '解析・地図を表示';
    context.hidden = view !== 'graphs' || !contextExpanded;
    content.dataset.context = context.hidden ? 'closed' : 'open';
  }

  function refreshCards() {
    addChart.hidden = view !== 'graphs' || cards.length > graphElements.length;
    cards.forEach((card, i) => {
      card.dom.hidden = view !== 'graphs' && i > 0;
      if (view === 'table' || card.dom.hidden) finishPan(card);
      card.remove.hidden = view !== 'graphs' || i === 0;
    });
    updateGraph();
    syncSlider();
  }

  function updateLocation(point) {
    locationRequest?.abort();
    locationRequest = new AbortController();
    const { signal } = locationRequest;
    const context = session;
    const [lon, lat] = point;
    const query = new URLSearchParams({ lon, lat });
    municipality.textContent = '地名取得中…';
    elevation.textContent = '標高取得中…';
    const place = municipalityAt(point, signal).then((name) =>
      name ? name.prefecture + name.municipality + '付近' : null);
    showLocationValue(municipality, place, '市区町村データなし', '地名を取得できません', signal);
    const elevationText = elevationAt(query, signal).then(async (height) => {
      const sea = !(height > 0) && await seaAt(point).catch(() => false);
      signal.throwIfAborted();
      context.siteSea = sea;
      context.siteElevation = sea ? 0 : height;
      if (sea) loadMarine(context, signal);
      return sea ? '海面 0 m' : height === null ? null : elevationLabel(height);
    }).finally(() => {
      if (signal.aborted) return;
      session.sitePending = false;
      session.parcelCache.clear();
      if (sitePressureRow.checked) refreshTable();
      else paint();
    });
    showLocationValue(elevation, elevationText, '標高データなし', '標高を取得できません', signal);
  }

  async function loadMarine(context, signal) {
    if (context.marineLoading) return;
    context.marineLoading = true;
    context.marineFailed = false;
    try {
      const { marinePointFields } = await archiveModule();
      const marine = await marinePointFields(context.key, context.runLabel, context.point, seaAt, signal, context.lastHour);
      signal.throwIfAborted();
      context.marine = marine;
      context.marineFailed = Boolean(marine?.failed);
    } catch {
      if (!signal.aborted) context.marineFailed = true;
    } finally {
      if (!signal.aborted) {
        context.marineLoading = false;
        context.parcelCache.clear();
        if (context.marineFailed) get('profile-retry').hidden = false;
        paint();
      }
    }
  }

  function open(context) {
    request?.abort();
    session?.dataController.abort();
    cancelParcelEdit();
    const run = Date.parse(context.run);
    const initialHour = context.hour;
    const hours = Array.from({ length: Math.floor(context.lastHour / context.interval) + 1 },
      (_, index) => index * context.interval);
    session = { ...context, hours, run, runLabel: context.run, sitePending: true,
      dataController: new AbortController(), pendingBands: new Map(), parcelCache: new Map(), position: hours.reduce((best, hour, i) =>
      Math.abs(hour - initialHour) < Math.abs(hours[best] - initialHour) ? i : best, 0) };
    levelLimit.disabled = false;
    const location = get('profile-location');
    location.textContent = context.label + ' · 初期値 ' + formatTime(run) + ' JST · ' + context.coordinates;
    location.title = location.textContent;
    updateLocation(context.point);
    get('profile-interpolation').hidden = false;
    get('profile-interpolation').textContent = context.mixedCadence
      ? '上層は前後の配信値から1時間ごとに内挿。降水量は直前' +
        (context.mixedCadence === 'ecmwf' ? '1・3・6' : '1・3') + '時間の積算量。'
      : context.interval > 1
      ? '地上・高層ともに' + context.interval + '時間ごとの配信値を表示。'
      : '高層は前後の3時間値から1時間刻みに内挿。';
    groups = {};
    analysis.textContent = '地点データを取得中…';
    cards.forEach((card) => {
      card.chart.hidden = true;
      card.note.textContent = '';
      resetZoom(card);
      clearHover(card);
    });
    buttons = new Map();
    table.tHead.replaceChildren();
    active = -1;
    renderedColumns = 0;
    for (const body of [...table.tBodies]) body.remove();
    viewport.hidden = scroll.hidden = true;
    previous.disabled = next.disabled = true;
    get('profile-ft').replaceChildren(...timeLabel(hours[session.position], { zone: ' JST' }));
    if (!dialog.open) dialog.showModal();
    notifyTime();
    initialLoad(session);
  }

  function selectLocation(point, coordinates) {
    if (!dialog.open || !session) return false;
    const { key, interval, label, runLabel, hours, position, lastHour, mixedCadence } = session;
    open({ point, coordinates, key, interval, label, run: runLabel, hour: hours[position], lastHour, mixedCadence });
    return true;
  }

  // A single column is enough to draw the selected sounding. Leave the
  // hundreds of other columns until the browser can present the chart.
  async function initialLoad(context) {
    const { key, runLabel, point, hours, position, lastHour, dataController: { signal } } = context;
    const hour = hours[position];
    context.starting = true;
    get('profile-retry').hidden = true;
    status.textContent = '選択時刻のデータを取得中…';
    let preview;
    try {
      const { previewProfile } = await archiveModule();
      signal.throwIfAborted();
      preview = await previewProfile(key, runLabel, point, hour, lastHour, signal);
    } catch {
      // Older runs, unavailable blocks and incomplete feeds use the source.
    }
    if (signal.aborted) return;
    const { ground, upper, complete } = preview ?? {};
    const ready = ground?.cell && upper?.cell && ground.rows?.[0]?.fields && !ground.failed && !upper.failed &&
      upper.rows?.some(({ fields }) => Number.isFinite(fieldAt(fields?.upper_temperature, hour)));
    if (ready) {
      context.first = { ground, upper, hour };
      setData(ground, [upper], false, true);
      if (complete) {
        context.prepared = true;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (signal.aborted) return;
          context.starting = false;
          load();
        }));
        return;
      }
    }
    if (key === 'gfs') {
      context.gfs = { previewHour: hour, through: -1, preview: ready ? [ground, upper] : undefined };
    }
    context.starting = false;
    load();
  }

  // A delayed or partially failed time series must not erase a usable
  // selected value. Match the model cell and pressure level, not row order.
  function retainSelected(band, preview, hour) {
    if (!band) return preview;
    if (!preview?.cell || preview.cell.index !== band.cell?.index) return band;
    return { ...band, rows: band.rows.map((row) => {
      const selected = preview.rows.find(({ level }) => level === row.level);
      if (!selected) return row;
      const fields = { ...row.fields };
      for (const [name, samples] of Object.entries(fields)) {
        if (samples[hour] !== MISSING) continue;
        const value = selected.fields[name]?.[hour];
        if (!Number.isFinite(value) || value === MISSING) continue;
        fields[name] = samples.slice();
        fields[name][hour] = value;
      }
      return { ...row, fields };
    }) };
  }

  function getBand(context, { name, domain, levels }) {
    if (context[name] && !context[name].failed) return context[name];
    const pending = context.pendingBands.get(name);
    if (pending) return pending;
    const { signal } = context.dataController;
    const task = archiveModule().then(({ pointFields }) => {
      signal.throwIfAborted();
      return pointFields(context.key, domain, context.runLabel, context.point, fieldsByDomain[domain], levels, signal,
        context.lastHour, { upperSnow: domain === 'surface' });
    }).then((band) => {
      const first = context.first;
      context[name] = first ? retainSelected(band, domain === 'surface' ? first.ground : first.upper, first.hour) : band;
      return context[name];
    }).finally(() => context.pendingBands.delete(name));
    context.pendingBands.set(name, task);
    return task;
  }

  async function load() {
    if (!session || session.starting) return;
    if (session.prepared) {
      setData(session.first.ground, [session.first.upper]);
      return;
    }
    if (session.gfs) {
      if (!session.gfs.started) loadGfs(session);
      else showGfs(session);
      return;
    }
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    const context = session;
    const top = Number(levelLimit.value);
    const bands = upperBands.filter(({ levels: [, max] }) => max >= top);
    const needed = [
      groundBand,
      ...bands,
    ].filter(({ name }) => !context[name] || context[name].failed);
    levelLimit.disabled = true;
    if (needed.length) status.textContent = context.previewOnly ? 'ほかの時刻を取得中…' : '地点データを取得中…';
    get('profile-retry').hidden = true;
    try {
      if (needed.length) await Promise.all(needed.map((band) => getBand(context, band)));
      if (signal.aborted) return;
      setData(context.ground, bands.map(({ name }) => context[name]));
    } catch {
      if (!signal.aborted) {
        status.textContent = context.previewOnly ? 'ほかの時刻を取得できませんでした。' : '地点データを取得できませんでした。';
        analysis.textContent = status.textContent;
        get('profile-retry').hidden = false;
      }
    } finally {
      if (!signal.aborted) levelLimit.disabled = false;
    }
  }

  async function loadGfs(context) {
    const { gfs, dataController: { signal }, lastHour, runLabel, point } = context;
    if (gfs.loading) return;
    gfs.started = gfs.loading = true;
    gfs.error = false;
    get('profile-retry').hidden = true;
    if (!gfs.preview) status.textContent = '選択時刻のデータを取得中…';
    try {
      const { pointFields } = await archiveModule();
      signal.throwIfAborted();
      const read = (domain, levels, options) => pointFields('gfs', domain, runLabel, point,
        fieldsByDomain[domain], levels, signal, lastHour, { ...options, upperSnow: domain === 'surface' });
      const hour = gfs.previewHour;
      if (!gfs.preview || gfs.preview.some(({ failed }) => failed)) {
        gfs.preview = await Promise.all([
          read('surface', groundBand.levels, { from: hour, through: hour, spatialFirst: true }),
          read('upper', [100, 1000], {
            from: Math.floor(hour / 3) * 3, through: Math.min(lastHour, Math.ceil(hour / 3) * 3), spatialFirst: true,
          }),
        ]);
        signal.throwIfAborted();
      }
      if (!context.previewOnly) showGfs(context);

      let ground, upper, through;
      function advance() {
        if (signal.aborted || !ground || !upper || through < gfs.through) return;
        const append = through > gfs.through || upper === gfs.upper;
        gfs.ground = ground;
        gfs.upper = upper;
        gfs.through = through;
        showGfs(context, append);
      }
      const results = await Promise.allSettled([
        read('surface', groundBand.levels).then((data) => {
          ground = data;
          advance();
        }),
        read('upper', [100, 1000], { onProgress(data, readyThrough) {
          upper = data;
          through = readyThrough;
          advance();
        } }).then((data) => {
          if (through === lastHour) return;
          upper = data;
          through = lastHour;
          advance();
        }),
      ]);
      gfs.error = results.some(({ status }) => status === 'rejected');
    } catch {
      if (!signal.aborted) gfs.error = true;
    } finally {
      if (!signal.aborted) {
        gfs.loading = false;
        if (gfs.preview) showGfs(context, true);
        else {
          status.textContent = '地点データを取得できませんでした。';
          analysis.textContent = status.textContent;
          get('profile-retry').hidden = false;
        }
      }
    }
  }

  function showGfs(context, append = false) {
    const { gfs } = context;
    if (!gfs.preview) return;
    const hour = gfs.previewHour;
    const [ground, upper] = gfs.preview;
    setData(retainSelected(gfs.ground, ground, hour), [retainSelected(gfs.upper, upper, hour)], append, gfs.through < 0);
  }

  function upperRows(upper) {
    return upper.flatMap((band) => band.rows).reverse();
  }

  async function loadSounding(context) {
    if (context.previewOnly || context.gfs || context.parcelRows || context.parcelLoading || context.parcelFailed) return;
    context.parcelLoading = true;
    const { signal } = context.dataController;
    try {
      const upper = await Promise.all(upperBands.map((band) => getBand(context, band)));
      if (signal.aborted) return;
      context.parcelRows = upperRows(upper);
      context.parcelFailed = upper.some((band) => band.failed);
    } catch {
      if (!signal.aborted) context.parcelFailed = true;
    } finally {
      if (!signal.aborted) {
        context.parcelLoading = false;
        context.parcelCache.clear();
        if (context.parcelFailed) get('profile-retry').hidden = false;
        paint();
      }
    }
  }

  function setData(ground, upper, append = false, previewOnly = false) {
    const allLevels = upperRows(upper);
    const { gfs } = session;
    const aloft = allLevels.filter(({ level }) => level >= Number(levelLimit.value));
    session.previewOnly = previewOnly;
    if (previewOnly) session.revealSelection = true;
    const hours = previewOnly ? [] : session.hours;
    if (previewOnly) hours[session.position] = session.hours[session.position];
    if (gfs || session.prepared) session.parcelRows = allLevels;
    session.displayGround = ground;
    session.displayRows = previewOnly ? allLevels : aloft;
    session.parcelCache.clear();
    groups = Object.fromEntries(Object.entries(elements).map(([element, spec]) => {
      const source = [...(spec.upper ? aloft : []), ...(spec.surface ? ground.rows : [])];
      return [element, source.map((row) => ({ level: row.level, readings: valuesFor(element, row, hours) }))];
    }));
    const dewRows = [];
    const wetRows = [];
    for (const { level, fields } of aloft) {
      const dewReadings = [];
      const wetReadings = [];
      hours.forEach((hour, i) => {
        const temperature = fieldAt(fields.upper_temperature, hour);
        const dew = dewPoint(temperature, fieldAt(fields.upper_humidity, hour));
        const wet = wetBulb(temperature, dew, level);
        for (const [list, value] of [[dewReadings, dew], [wetReadings, wet]]) {
          const label = Number.isFinite(value) ? number(value, 1) : '';
          list[i] = label ? { label, value: Number(label) } : null;
        }
      });
      dewRows.push({ level, readings: dewReadings });
      wetRows.push({ level, readings: wetReadings });
    }
    groups.dewpoint = dewRows;
    groups.wetbulb = wetRows;
    const failed = ground.failed || upper.some((band) => band.failed) || gfs?.error;
    get('profile-retry').hidden = gfs?.loading || (!failed && !session.parcelFailed && !session.marineFailed);
    const cellLabel = ({ cell }, label) => cell ? label + ' ' + cell.coordinates[1].toFixed(3) + '°N ' +
      cell.coordinates[0].toFixed(3) + '°E' : '';
    const sampled = [cellLabel(ground, '地上格子'), cellLabel(upper[0], '高層格子')].filter(Boolean);
    const hasData = Object.values(groups).some((group) => group.some(({ readings }) => readings.some(Boolean)));
    const notes = previewOnly && !failed ? ['ほかの時刻を読み込み中…'] :
      gfs?.loading ? [gfs.through < 0 ? '時系列表をFT0から取得中…' :
      '時系列表を取得中 · FT' + gfs.through + 'まで表示'] : hasData ? sampled :
      [sampled.length ? 'この地点の配信値がありません。' : '地点がモデルの表示範囲外です。'];
    if (failed) notes.push('一部のデータを取得できませんでした。');
    status.textContent = notes.join(' · ');
    if (append && renderedColumns && tableColumns() >= renderedColumns) extendTable();
    else fillTable();
    updateGraph();
  }

  function tableColumns() {
    if (session.previewOnly) return 1;
    return session.gfs ? Math.min(session.hours.length, Math.floor(session.gfs.through / session.interval) + 1) :
      session.hours.length;
  }

  function timeHeadings(from, to) {
    const cells = [];
    for (let i = to - 1; i >= from; i -= 1) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.dataset.column = i;
      const button = document.createElement('button');
      button.type = 'button';
      button.append(...timeLabel(session.hours[i], { compact: true }));
      button.addEventListener('click', () => show(i));
      buttons.set(i, button);
      th.append(button);
      cells.push(th);
    }
    return cells;
  }

  function makeHeading(from, to) {
    buttons = new Map();
    const heading = document.createElement('tr');
    heading.append(...timeHeadings(from, to), rowLabel('要素・気圧面', 'col'));
    table.tHead.replaceChildren(heading);
  }

  function notifyTime() {
    const hour = session.hours[session.position];
    const end = new Date(session.run + hour * HOUR).toISOString().slice(0, 16) + 'Z';
    onTimeChange(end, hour);
  }

  function timeLabel(hour, { compact = false, zone = '' } = {}) {
    const timestamp = new Date(session.run + hour * HOUR);
    const time = document.createElement('time');
    time.dateTime = timestamp.toISOString();
    const ft = document.createElement('small');
    ft.textContent = 'FT' + hour;
    const formatted = formatTime(timestamp);
    const parts = compact ? formatted.match(/^(.+)\s+(\d{1,2}):(\d{2})$/u) : null;
    if (parts) {
      const [, date, hours, minutes] = parts;
      time.textContent = minutes === '00' ? Number(hours) + '時' : hours + ':' + minutes;
      ft.textContent = date + ' · ' + ft.textContent;
    } else {
      time.textContent = '対象日時 ' + formatted + zone;
    }
    return [time, ft];
  }

  function sitePressureSection() {
    const altitude = session.siteElevation;
    const readings = session.hours.map((_, i) => {
      if (!Number.isFinite(altitude)) return null;
      const heights = groups.height.map(({ level, readings }) => [level, readings[i]?.value]);
      const pressure = altitudePressure(heights, altitude);
      return pressure === null ? null : { value: pressure, label: number(pressure, 1) };
    });
    return {
      element: 'site-pressure', title: '地点標高相当の気圧（hPa・内挿）', rows: [{ level: null, readings }],
      spec: { ground: Number.isFinite(altitude) ? elevationLabel(altitude) : '地点標高' },
    };
  }

  function tableSections() {
    return tableElements.flatMap((element) => {
      const spec = elements[element];
      const rows = groups[element];
      if (element === 'temperature') return [
        { element, title: '高層気温（℃）', rows: rows.filter(({ level }) => level !== null), spec },
        ...(moistureRows.checked ? [
          { element: 'dewpoint', title: '露点温度（℃）', rows: groups.dewpoint, spec },
          { element: 'wetbulb', title: '湿球温度（℃）', rows: groups.wetbulb, spec },
        ] : []),
        { element: 'surface-temperature', title: '地上気温（℃）', rows: rows.filter(({ level }) => level === null), spec },
      ];
      if (element === 'wind') return [
        { element: 'wind-direction', title: '風向（°）', rows, spec },
        { element: 'wind-speed', title: '風速（m/s）', rows, spec },
      ];
      const section = { element, title: spec.name + '（' + spec.unit + '）', rows, spec };
      return element === 'surface_pressure' && sitePressureRow.checked ? [section, sitePressureSection()] : [section];
    });
  }

  function readingCells(element, readings, from, to) {
    const colorElement = ['surface-temperature', 'dewpoint', 'wetbulb'].includes(element) ? 'temperature'
      : element === 'wind-speed' ? 'wind' : element;
    const cells = [];
    for (let i = to - 1; i >= from; i -= 1) {
      const td = document.createElement('td');
      td.dataset.column = i;
      const value = readings[i];
      td.textContent = !value ? '—' : element === 'wind-direction'
        ? value.direction ? value.direction + '°' : '静穏' : value.label;
      if (value?.noPrecipitation) td.title = element === 'rain' ? '降水なし' : '降雪なし';
      const background = value ? profileValueColor(colorElement, value.value) : null;
      if (background) {
        td.classList.add('profile-banded');
        td.style.setProperty('--profile-band', background);
        td.style.setProperty('--profile-ink', foreground(background));
      }
      cells.push(td);
    }
    return cells;
  }

  function fillTable() {
    const columns = tableColumns();
    if (!columns) return;
    const first = !renderedColumns;
    const left = viewport.scrollLeft;
    const top = viewport.scrollTop;
    const from = session.previewOnly ? session.position : 0;
    makeHeading(from, from + columns);
    const bodies = tableSections().map(({ element, title, rows, spec }) => {
      const body = document.createElement('tbody');
      body.dataset.element = element;
      const heading = document.createElement('tr');
      heading.className = 'profile-group';
      const space = document.createElement('td');
      space.colSpan = columns;
      const name = rowLabel('', 'rowgroup');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'profile-group-toggle';
      toggle.textContent = title;
      toggle.setAttribute('aria-expanded', String(!collapsedSections.has(element)));
      name.append(toggle);
      heading.append(space, name);
      body.append(heading);
      for (const { level, readings } of rows) {
        const row = document.createElement('tr');
        row.hidden = collapsedSections.has(element);
        row.append(...readingCells(element, readings, from, from + columns));
        row.append(rowLabel(level === null ? spec.ground : level + ' hPa', 'row'));
        body.append(row);
      }
      toggle.addEventListener('click', () => {
        const collapse = !collapsedSections.has(element);
        if (collapse) collapsedSections.add(element);
        else collapsedSections.delete(element);
        toggle.setAttribute('aria-expanded', String(!collapse));
        for (const row of Array.from(body.rows).slice(1)) row.hidden = collapse;
        syncSlider();
      });
      return body;
    });
    table.replaceChildren(table.caption, table.tHead, ...bodies);
    viewport.hidden = false;
    viewport.scrollLeft = first ? viewport.scrollWidth : left;
    viewport.scrollTop = first ? 0 : top;
    renderedColumns = session.previewOnly ? 0 : columns;
    active = -1;
    syncSlider();
  }

  function extendTable() {
    const columns = tableColumns();
    if (columns === renderedColumns) return;
    const right = viewport.scrollWidth - viewport.scrollLeft;
    table.tHead.rows[0].prepend(...timeHeadings(renderedColumns, columns));
    tableSections().forEach(({ element, rows }, i) => {
      const body = table.tBodies[i];
      body.rows[0].cells[0].colSpan = columns;
      rows.forEach(({ readings }, j) =>
        body.rows[j + 1].prepend(...readingCells(element, readings, renderedColumns, columns)));
    });
    if (active >= renderedColumns && active < columns) active = -1;
    renderedColumns = columns;
    viewport.scrollLeft = viewport.scrollWidth - right;
    syncSlider();
  }

  function syncSlider() {
    const max = viewport.scrollHeight - viewport.clientHeight;
    scroll.hidden = viewport.hidden;
    scroll.disabled = max <= 0;
    scroll.max = String(Math.max(0, max));
    scroll.value = String(viewport.scrollTop);
  }

  function updateGraph() {
    if (!session || !groups.temperature || (viewport.hidden && !session.gfs)) return;
    const available = cards.filter((card) => !card.dom.hidden).flatMap(({ element }) => {
      const rows = groups[element];
      const upperRows = rows.filter(({ level }) => level !== null);
      return upperRows.some(({ readings }) => readings.some(Boolean)) ? upperRows : rows;
    });
    const { gfs } = session;
    clock = session.hours.map((_, i) => i).filter((i) =>
      (!session.previewOnly || i === session.position) &&
      (!gfs || session.hours[i] <= gfs.through || session.hours[i] === gfs.previewHour) &&
      available.some(({ readings }) => readings[i] != null));
    const reveal = session.revealSelection && !session.previewOnly && buttons.has(session.position);
    if (reveal) session.revealSelection = false;
    show(session.position, Boolean(reveal));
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
    if (position !== undefined) show(position, false);
  }

  function show(position, reveal = true) {
    const marked = view === 'table' ? -1 : position;
    if (marked !== active) {
      for (const cell of table.querySelectorAll('[data-column="' + active + '"]')) cell.classList.remove('selected');
      buttons.get(active)?.removeAttribute('aria-current');
      for (const cell of table.querySelectorAll('[data-column="' + marked + '"]')) cell.classList.add('selected');
      buttons.get(marked)?.setAttribute('aria-current', 'time');
      active = marked;
    }
    if (session.position !== position) {
      cancelParcelEdit();
      session.position = position;
      notifyTime();
    }
    const hour = session.hours[position];
    get('profile-ft').replaceChildren(...timeLabel(hour, { zone: ' JST' }));
    previous.disabled = !clock.some((i) => i < position);
    next.disabled = !clock.some((i) => i > position);
    if (reveal && buttons.has(position)) {
      const bounds = viewport.getBoundingClientRect();
      const right = bounds.right - table.tHead.rows[0].lastElementChild.offsetWidth;
      const column = buttons.get(position).getBoundingClientRect();
      if (column.left < bounds.left) viewport.scrollLeft -= bounds.left - column.left;
      else if (column.right > right) viewport.scrollLeft += column.right - right;
    }
    paint();
  }

  function paint() {
    if (view === 'table') return;
    for (const card of cards) paintCard(card);
    paintAnalysis();
  }

  function paintAnalysis() {
    if (context.hidden || !session || !groups.temperature) return;
    loadSounding(session);
    analysis.replaceChildren();
    appendParcelMetrics(analysis, parcelsForCurrentTime());
  }

  function paintCard(card) {
    if (!dialog.open || view === 'table' || card.dom.hidden || !groups[card.element]) return;
    const { chart, element } = card;
    chart.hidden = false;
    const { clientWidth: width, clientHeight: height } = chart;
    if (width < 110 || height < 85) return;
    clearHover(card);
    const ratio = Math.min(2, devicePixelRatio || 1);
    chart.width = Math.round(width * ratio);
    chart.height = Math.round(height * ratio);
    const ctx = chart.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.font = '11px system-ui, sans-serif';
    const spec = elements[element];
    const rows = groups[element];
    const ground = rows.find(({ level }) => level === null);
    if (element === 'temperature') loadSounding(session);
    pressureChart(card, ctx, width, height, spec, rows.filter(({ level }) => level !== null), ground?.readings[session.position]);
  }

  function calculateParcels(hour) {
    const fields = session.displayGround.rows[0].fields;
    const levels = (session.parcelRows ?? session.displayRows).slice().reverse().map(({ level, fields }) => {
      const temperature = fieldAt(fields.upper_temperature, hour);
      return {
        pressure: level, temperature, height: fieldAt(fields.height, hour, 1),
        dewpoint: dewPoint(temperature, fieldAt(fields.upper_humidity, hour)),
        temperatureInRun: fields.upper_temperature?.some((sample) => Number.isFinite(sample) && sample !== MISSING),
      };
    });
    const surfaceFields = session.siteSea ? session.marine?.rows[0].fields ?? {} : fields;
    const temperature = fieldAt(surfaceFields.temperature, hour);
    const height = session.siteElevation;
    const dewpoint = dewPoint(temperature, fieldAt(surfaceFields.humidity, hour));
    const pressure = session.siteSea ? fieldAt(surfaceFields.pressure, hour) : parcelStartPressure(levels, height, temperature);
    const surface = Number.isFinite(pressure) ? { pressure, temperature, dewpoint, height } : null;
    const environment = levels.filter(({ temperatureInRun }) => temperatureInRun);
    const pressureLimit = surface?.pressure ?? fieldAt(fields.surface_pressure, hour);
    const usableLevels = levels.filter((level) => Number.isFinite(level.temperature) && Number.isFinite(level.dewpoint)
      && (!Number.isFinite(pressureLimit) || level.pressure <= pressureLimit));
    const launches = { sfc: surface, ...boundaryLayerStarts(surface, environment) };
    const actualAtStart = (key) => key === 'ml' || key === 'fcst' ? surface : launches[key];
    const results = new Map(Object.entries(launches).filter(([, launch]) => launch)
      .map(([key, start]) => [key, { start, environmentStart: actualAtStart(key), cape: surfaceParcel(start, environment, actualAtStart(key)) }]));
    return {
      environment, levels, usableLevels, results,
      showalter: showalterLayers.map((layer) => ({
        ...layer, parcel: showalterParcel(levels, layer.field === 'ssi' ? fieldAt(fields.surface_pressure, hour) : pressureLimit,
          layer.launch, layer.target),
      })),
    };
  }

  function parcelsForCurrentTime() {
    const hour = session.hours[session.position];
    if (!session.parcelCache.has(hour)) session.parcelCache.set(hour, calculateParcels(hour));
    const data = session.parcelCache.get(hour);
    if (parcelChoice.startsWith('p-') && !data.results.has(parcelChoice)) {
      const pressure = Number(parcelChoice.slice(2));
      const start = data.usableLevels.find((level) => level.pressure === pressure);
      if (start) data.results.set(parcelChoice, { start, environmentStart: start, cape: surfaceParcel(start, data.environment) });
    }
    const selected = data.results.get(parcelChoice);
    const changed = editedStart && selected ? { ...selected.start, ...editedStart } : null;
    const cape = changed ? surfaceParcel(changed, data.environment, selected.environmentStart) : selected?.cape;
    return { ...data, start: changed ?? selected?.start, cape, edited: Boolean(changed) };
  }

  function syncParcelControls(card, parcels) {
    const enabled = new Set(parcels.usableLevels.map(({ pressure }) => pressure));
    const levels = parcels.levels.map(({ pressure }) => pressure);
    const chosen = parcelChoice.startsWith('p-') ? Number(parcelChoice.slice(2)) : 0;
    if (chosen && !levels.includes(chosen)) levels.push(chosen);
    const signature = levels.map((pressure) => [pressure, enabled.has(pressure)]).join('/');
    if (card.levelSignature !== signature) {
      card.parcelSelect.querySelector('optgroup').replaceChildren(...levels.map((pressure) => {
        const option = new Option(pressure + ' hPa', 'p-' + pressure);
        option.disabled = !enabled.has(pressure);
        return option;
      }));
      card.levelSignature = signature;
    }
    card.parcelSelect.value = parcelChoice;
    card.edit.disabled = !Number.isFinite(parcels.start?.dewpoint) || !Number.isFinite(parcels.start?.temperature);
    card.edit.setAttribute('aria-pressed', String(parcelEditing && !card.edit.disabled));
    card.chart.classList.toggle('profile-edit-ready', parcelEditing && !card.edit.disabled);
  }

  function plotArea(card, left, top, right, bottom) {
    card.box = { left, top, right, bottom };
    card.hits = [];
    card.windHits = [];
    const { left: x0, top: y0, scale } = card.zoom;
    return {
      x: (fraction) => left + (fraction - x0) * scale * (right - left),
      y: (fraction) => top + (fraction - y0) * scale * (bottom - top),
    };
  }

  function clipPlot(ctx, { left, top, right, bottom }) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, right - left, bottom - top);
    ctx.clip();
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

  function readingLabel(element, reading) {
    const unit = elements[element].unit;
    const direction = element === 'wind' ? (reading.direction ? reading.direction + '° / ' : '静穏 / ') : '';
    return direction + reading.label + ' ' + unit;
  }

  function windTooltip(level, reading) {
    const direction = reading.direction ? reading.direction + '°' : '静穏';
    return level + 'hPa：' + direction + ' / ' + reading.label + 'm/s';
  }

  function paintWindColumn(card, ctx, width, y) {
    const { right, top, bottom } = card.box;
    const x = width - 23;
    ctx.fillStyle = '#c3ced8';
    ctx.fillText('風', x - 6, 11);
    line(ctx, [[right + 4, top], [right + 4, bottom]], '#435461');
    let last = -Infinity;
    for (const { level, readings } of groups.wind) {
      if (level === null) continue;
      const reading = readings[session.position];
      const at = y(level);
      if (!reading?.wind || at < top - .01 || at > bottom + .01 || at - last < 15) continue;
      const stems = new Path2D();
      const flags = new Path2D();
      // Metric barbs: each half-feather is 2.5 m/s in this pressure column.
      addWindBarb(stems, flags, 0, 0, ...reading.wind, 2);
      ctx.save();
      ctx.translate(x, at);
      ctx.scale(.68, .68);
      ctx.lineWidth = 1.7;
      ctx.strokeStyle = ctx.fillStyle = '#e6edf2';
      ctx.stroke(stems);
      ctx.fill(flags);
      ctx.restore();
      card.windHits.push({ x, y: at, label: windTooltip(level, reading) });
      last = at;
    }
  }

  function paintAltitudeScale(ctx, card, y) {
    const { left, top, bottom } = card.box;
    const samples = groups.height.map(({ level, readings }) => [level, readings[session.position]?.value]);
    if (!samples.some(([, height]) => Number.isFinite(height))) return;
    const marks = card.zoom.scale > 1
      ? Array.from({ length: 44 }, (_, i) => -1 + i * .5) : [0, 1, 3, 6, 9, 12, 15, 18, 21];
    const ticks = marks.map((km) => ({ km, pressure: altitudePressure(samples, km * 1000) }))
      .filter(({ pressure }) => pressure !== null).map(({ km, pressure }) => ({ km, at: y(pressure) }))
      .filter(({ at }) => at >= top - .01 && at <= bottom + .01).sort((a, b) => a.at - b.at);
    ctx.save();
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#ff7e84';
    ctx.fillText('km', left - 7, 11);
    let last = -Infinity;
    for (const { km, at } of ticks) {
      if (at - last < 16) continue;
      line(ctx, [[left - 5, at], [left, at]], '#ff7e84');
      ctx.fillText(km + ' km', left - 7, at + 3);
      last = at;
    }
    ctx.restore();
  }

  function markValue(mark) {
    if (!mark) return '—';
    const height = Number.isFinite(mark.height) ? ' / ' + number(mark.height, 0) + ' m' : '';
    return number(mark.pressure, 0) + ' hPa' + height;
  }

  function appendParcelMetrics(note, { start, cape, showalter, results, edited }) {
    const metrics = document.createElement('span');
    metrics.className = 'profile-parcel-metrics';
    const capeText = (result) => result?.cape == null ? '—' :
      number(result.cape, 0) + ' J/kg' + (result.incomplete ? '（参考）' : '');
    const specifiedLevel = parcelChoice.startsWith('p-');
    for (const [label, text, color, selected] of [
      ...Object.entries(capeLabels).map(([key, label]) => [label, capeText(results.get(key)?.cape), parcelColor, !edited && key === parcelChoice]),
      ...(specifiedLevel ? [[parcelChoice.slice(2) + ' hPa CAPE', capeText(results.get(parcelChoice)?.cape), parcelColor, !edited]] : []),
      ...(edited ? [['EDIT CAPE', capeText(cape), editColor, true]] : []),
      ['CIN', Number.isFinite(cape?.cin) ? number(cape.cin, 0) + ' J/kg' : '—', edited ? editColor : parcelColor, true],
      ...showalter.map(({ name, color, parcel }) => [name, parcel ? number(parcel.index, 1) + ' ℃' : '—', color, false]),
      ...parcelMarkers.map(([label, key, color]) => [label, markValue(cape?.[key]), color, false]),
    ]) {
      const value = document.createElement('strong');
      value.dataset.index = label;
      if (selected) value.dataset.activeParcel = '';
      value.style.color = color;
      value.textContent = label + ' ' + text;
      metrics.append(value);
    }
    note.append(metrics);
    const details = [];
    if (start) {
      const origin = parcelChoice === 'sfc' ? (session.siteSea ? '海面' : '地表') : '出発点';
      const height = Number.isFinite(start.height) ? number(start.height, 0) + ' m / ' : '';
      details.push(origin + ' ' + height + number(start.pressure, 1) + ' hPa');
      if (parcelEditing && Number.isFinite(start.dewpoint)) {
        details.push('EDIT 気温 ' + number(start.temperature, 1) + ' ℃・露点 ' + number(start.dewpoint, 1) + ' ℃');
        if (!edited) details.push('丸を左右にドラッグ');
      } else if (Number.isFinite(start.dewpoint)) {
        details.push('気温 ' + number(start.temperature, 1) + ' ℃・露点 ' + number(start.dewpoint, 1) + ' ℃');
      } else details.push('出発点の気温・湿度が不足');
    } else if (session.sitePending) details.push('地表標高を取得中');
    else if (session.siteSea && session.marineLoading) details.push('海上格子のデータを取得中');
    else if (session.siteSea && !session.marine) details.push(session.marineFailed ? '海上格子のデータを取得できません' : '近くに確認できる海上格子がありません');
    else if (parcelChoice === 'sfc') details.push(session.siteSea ? '海面の気圧データがありません' : '地表の出発気圧を特定できません');
    else if (!session.parcelLoading) details.push('出発点の気温・露点または必要な層のデータがありません');
    if (session.marine?.cell) {
      const [lon, lat] = session.marine.cell.coordinates;
      details.push('SFCの海上格子 ' + lat.toFixed(3) + '°N ' + lon.toFixed(3) + '°E');
    }
    if (session.parcelLoading) details.push('指数計算用の高層データを取得中');
    else if (cape?.lfc && !cape.el) details.push('ELはデータ範囲外');
    const hiddenLevels = parcelMarkers.filter(([, key]) => cape?.[key]?.pressure < Number(levelLimit.value))
      .map(([label]) => label);
    if (hiddenLevels.length) details.push(hiddenLevels.join('・') + 'は「高層」で表示範囲を拡大');
    if (cape?.dryApproximation) details.push('300 hPaより上の湿度欠測は乾燥近似');
    const caption = document.createElement('span');
    caption.className = 'profile-parcel-source';
    caption.textContent = details.join(' · ');
    note.append(caption);
  }

  function paintParcels(ctx, card, x, y, { start, cape, showalter, edited }, addHit) {
    const { left, right, top, bottom } = card.box;
    const pathColor = edited ? editColor : parcelColor;
    card.parcelHandles = [];
    ctx.save();
    ctx.lineWidth = 1.65;
    ctx.setLineDash([4, 3]);
    if (cape) line(ctx, cape.trace.map(({ temperature, pressure }) => [x(temperature, pressure), y(pressure)]), pathColor);
    ctx.setLineDash([]);
    for (const { parcel, target, color, name } of showalter) {
      if (!parcel) continue;
      ctx.lineWidth = 1.65;
      ctx.setLineDash([5, 3, 1, 3]);
      line(ctx, parcel.trace.map(({ temperature, pressure }) => [x(temperature, pressure), y(pressure)]), color);
      ctx.setLineDash([]);
      const at = y(target);
      const lifted = x(parcel.trace.at(-1).temperature, target);
      const environment = x(parcel.environment, target);
      ctx.lineWidth = 1;
      line(ctx, [[environment, at], [lifted, at]], color);
      for (const end of [environment, lifted]) line(ctx, [[end, at - 3], [end, at + 4]], color);
      addHit(lifted, at, name + ' ' + number(parcel.index, 1) + ' ℃');
    }
    if (start) {
      const at = y(start.pressure);
      const closeness = Math.abs(x(start.temperature, start.pressure) - x(start.dewpoint, start.pressure));
      const markers = [
        ['temperature', '出発点の気温', start.temperature, '#ff626b', 1],
        ['dewpoint', '出発点の露点', start.dewpoint, '#63e382', -1],
      ];
      for (const [field, name, value, color, direction] of markers) {
        if (!Number.isFinite(value)) continue;
        const origin = x(value, start.pressure);
        const spread = parcelEditing && closeness < 15 ? direction * (15 - closeness) / 2 : 0;
        const px = origin + spread;
        if (spread) line(ctx, [[origin, at], [px, at]], color);
        ctx.beginPath();
        ctx.arc(px, at, parcelEditing ? 5 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = pathColor;
        ctx.lineWidth = 1;
        ctx.stroke();
        addHit(px, at, name + ' ' + number(value, 1) + ' ℃ · ' + number(start.pressure, 0) + ' hPa');
        if (parcelEditing && px >= left && px <= right && at >= top - .5 && at <= bottom + .5) {
          card.parcelHandles.push({ field, x: px, y: at, start });
        }
      }
    }
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.lineWidth = 2;
    const markerColumn = Math.min(34, (right - left) / 3.15);
    const positions = [];
    for (const [label, key, color] of parcelMarkers) {
      const mark = cape?.[key];
      if (!mark) continue;
      const at = y(mark.pressure);
      if (at < top - .01 || at > bottom + .01) continue;
      const used = new Set(positions.filter((previous) => Math.abs(at - previous.at) < 16).map(({ column }) => column));
      const column = [0, 1, 2].find((slot) => !used.has(slot));
      const end = right - 5 - column * markerColumn;
      positions.push({ at, column });
      line(ctx, [[end - 15, at], [end, at]], color);
      ctx.fillStyle = color;
      ctx.fillText(label, end, at < top + 13 ? at + 11 : at - 3);
      addHit(end - 8, at, label + ' ' + markValue(mark));
    }
    ctx.restore();
  }

  function paintVirtualTemperatures(ctx, profile, lfc, x, y, addHit) {
    ctx.save();
    ctx.lineWidth = 1.8;
    for (const { field, color, dashes } of virtualCurves) {
      ctx.setLineDash(dashes);
      line(ctx, profile.map((sample) => [x(virtualTemperatureCelsius(sample[field]), sample.pressure), y(sample.pressure)]), color);
    }
    if (lfc) {
      const temperature = virtualTemperatureCelsius(lfc.parcelVirtual);
      const px = x(temperature, lfc.pressure);
      const py = y(lfc.pressure);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#121922';
      ctx.fill();
      ctx.strokeStyle = lfcColor;
      ctx.stroke();
      const detail = lfc.virtualCrossing ? '仮温度の交点 ' + number(temperature, 1) + ' ℃'
        : 'LCLですでに正の浮力';
      addHit(px, py, 'LFC ' + markValue(lfc) + '\n' + detail);
    }
    ctx.restore();
  }

  function pressureChart(card, ctx, width, height, spec, aloft, ground) {
    const element = card.element;
    const freezingScale = element === 'temperature';
    const related = freezingScale ? [
      { name: '露点温度', rows: groups.dewpoint, color: '#63e382', strokeWidth: 2.5 },
      { name: '湿球温度', rows: groups.wetbulb, color: '#7dd6fa', strokeWidth: 1 },
    ] : [];
    const pressureTop = Number(levelLimit.value);
    const parcels = freezingScale ? parcelsForCurrentTime() : null;
    const virtualProfile = card.virtualLines.checked ? parcels?.cape?.virtualProfile : null;
    const showVirtual = virtualProfile?.length > 1 && virtualProfile[0].pressure > pressureTop;
    const bottomPressure = parcels?.start?.pressure > 1000 ? Math.ceil((parcels.start.pressure + 2) / 10) * 10 : 1000;
    const format = freezingScale ? card.format.value : 'emagram';
    const { pressureFraction, temperatureOffset } = soundingProjection(format, pressureTop, bottomPressure);
    const values = [...aloft, ...related.flatMap(({ rows }) => rows)].flatMap(({ level, readings }) => {
      const offset = temperatureOffset(level);
      return readings.filter(Boolean).map(({ value }) => value + offset);
    });
    if (parcels) {
      const start = parcels.start;
      if (start) {
        const offset = temperatureOffset(start.pressure);
        values.push(...[start.temperature, start.dewpoint].filter(Number.isFinite).map((value) => value + offset));
      }
      for (const parcel of [parcels.cape, ...parcels.showalter.map(({ parcel }) => parcel)]) {
        for (const { temperature, pressure } of parcel?.trace ?? []) {
          if (pressure >= pressureTop && Number.isFinite(temperature)) values.push(temperature + temperatureOffset(pressure));
        }
      }
    }
    if (showVirtual) {
      for (const sample of virtualProfile) {
        if (sample.pressure < pressureTop) break;
        for (const { field } of virtualCurves) {
          values.push(virtualTemperatureCelsius(sample[field]) + temperatureOffset(sample.pressure));
        }
      }
    }
    const current = aloft.map(({ readings }) => readings[session.position]);
    const groundText = ground ? spec.ground + ' ' + readingLabel(element, ground) : '';
    const diagram = freezingScale ? 'Sounding、' + card.format.selectedOptions[0].text : spec.name + 'の鉛直分布';
    card.chart.setAttribute('aria-label', diagram + '、FT' + session.hours[session.position] +
      (freezingScale ? '。0 ℃と−10 ℃の等温線を表示' : '') +
      (showVirtual ? '。環境とパーセルの仮温度線を表示' : '') + '。数値は表を参照。');
    card.note.textContent = [groundText, current.some(Boolean) ? '' : 'この時刻の高層データはありません。',
      card.virtualLines.checked && !showVirtual ? '表示範囲に比較できる仮温度データがありません。' : ''].filter(Boolean).join(' · ');
    if (freezingScale) values.push(...referenceIsotherms.map(({ temperature }) => temperature));
    const min = values.length ? Math.min(...values) : 0;
    const max = values.length ? Math.max(...values) : 1;
    const step = Math.max(10 ** -spec.digits, 10 ** Math.floor(Math.log10(Math.max((max - min) / 3, .1))));
    let start = element === 'humidity' ? 0 : Math.floor(min / step) * step;
    const topOffset = temperatureOffset(pressureTop);
    const stride = Math.max(step, Math.ceil(Math.max(max - start, topOffset) / (4 * step)) * step);
    let span = element === 'humidity' ? 100 : 4 * stride;
    if (freezingScale) span = Math.max(5, span);
    if (freezingScale && parcelEditing) {
      card.editScale ??= { start, span };
      ({ start, span } = card.editScale);
    }
    card.maxZoom = freezingScale ? Math.min(8, span / 5) : 8;
    if (card.zoom.scale > card.maxZoom) {
      const { scale, left, top } = card.zoom;
      const change = (1 / scale - 1 / card.maxZoom) / 2;
      const extent = 1 - 1 / card.maxZoom;
      card.zoom = { scale: card.maxZoom, left: clamp(left + change, 0, extent), top: clamp(top + change, 0, extent) };
      card.reset.hidden = extent === 0;
      card.chart.classList.toggle('profile-pan-ready', extent > 0);
    }
    const left = width >= 260 ? 74 : 62;
    const right = width - 50;
    const top = 17;
    const bottom = height - 33;
    const plot = plotArea(card, left, top, right, bottom);
    const x = (value, level) => plot.x((value + temperatureOffset(level) - start) / span);
    const y = (level) => plot.y(pressureFraction(level));
    if (parcels?.start) {
      const minimum = start + span * card.zoom.left - temperatureOffset(parcels.start.pressure);
      card.parcelProjection = {
        degreesPerPixel: span / ((right - left) * card.zoom.scale),
        minimum, maximum: minimum + span / card.zoom.scale,
      };
    }
    const tickLevels = card.zoom.scale === 1 ? [100, 200, 300, 500, 700, 850, 1000] : aloft.map(({ level }) => level);
    if (bottomPressure > 1000) tickLevels.push(bottomPressure);
    let lastY = -Infinity;
    for (const pressure of tickLevels.filter((level) => level >= pressureTop)) {
      const at = y(pressure);
      if (at < top - .5 || at > bottom + .5 || at - lastY < 15) continue;
      line(ctx, [[left, at], [right, at]], '#384754');
      ctx.fillStyle = '#c3ced8';
      ctx.fillText(String(pressure), 8, at + 4);
      lastY = at;
    }
    ctx.fillStyle = '#c3ced8';
    ctx.fillText('hPa', 8, 11);
    paintAltitudeScale(ctx, card, y);
    const gridSpacing = (right - left) / 4;
    const skewPixels = (right - left) * topOffset / span;
    card.skewSlope = skewPixels / (bottom - top);
    // The temperatures on the lower edge change when a Skew-T is panned vertically.
    const bottomOffset = topOffset * (1 - card.zoom.top - 1 / card.zoom.scale);
    const bottomLeft = start + span * card.zoom.left - bottomOffset;
    const visibleSpan = span / card.zoom.scale;
    const axis = [];
    if (freezingScale) {
      const first = Math.ceil((bottomLeft - topOffset / card.zoom.scale - 1e-8) / 5) * 5;
      for (let temp = first; temp <= bottomLeft + visibleSpan + 1e-8; temp += 5) {
        const reference = referenceIsotherms.find(({ temperature }) => temperature === temp);
        axis.push({ at: plot.x((temp + bottomOffset - start) / span), label: number(temp, 0), reference });
      }
    } else {
      for (let j = 0; j <= 4; j += 1) {
        axis.push({ at: left + gridSpacing * j, label: number(bottomLeft + visibleSpan * j / 4, spec.digits) });
      }
    }
    clipPlot(ctx, card.box);
    for (const { at, reference } of axis) {
      if (!reference) line(ctx, [[at + skewPixels, top], [at, bottom]], '#34414d');
    }
    ctx.restore();
    const verticalLabels = freezingScale && (right - left) * 5 / visibleSpan < 28;
    for (const { at, label, reference } of axis) {
      if (at < left - .01 || at > right + .01) continue;
      ctx.fillStyle = reference?.color ?? '#c3ced8';
      if (verticalLabels) {
        ctx.save();
        ctx.translate(at + 3, bottom + 5);
        ctx.rotate(Math.PI / 2);
        ctx.fillText(label, 0, 0);
        ctx.restore();
      } else ctx.fillText(label, at - ctx.measureText(label).width / 2, height - 17);
    }
    ctx.fillStyle = '#c3ced8';
    ctx.fillText(spec.unit, width - 34, height - 3);
    const points = aloft.map(({ level }, j) => current[j] ? [x(current[j].value, level), y(level)] : null);
    const color = freezingScale ? '#ff626b' : '#8ae0df';
    const strokeWidth = freezingScale ? 2.5 : 1;
    const thermalLabel = (i, chosen) => {
      const readings = [
        { name: '気温', reading: current[i] },
        ...related.map(({ name, rows }) => ({ name, reading: rows[i].readings[session.position] })),
      ];
      return [readings.find(({ name }) => name === chosen), ...readings.filter(({ name }) => name !== chosen)]
        .map(({ name, reading }) => name + ' ' + (reading ? reading.label + ' ℃' : '—')).join('\n');
    };
    const addHit = (px, py, label) => {
      if (px >= left - .01 && px <= right + .01 && py >= top - .01 && py <= bottom + .01) {
        card.hits.push({ x: clamp(px, left, right), y: clamp(py, top, bottom), label });
      }
    };
    clipPlot(ctx, card.box);
    if (freezingScale) {
      const legend = document.createElement('span');
      legend.className = 'profile-thermal-key';
      for (const [name, stroke, dashed, width] of [
        ['気温', color, false, strokeWidth],
        ...related.map((curve) => [curve.name, curve.color, false, curve.strokeWidth]),
        [parcels.edited ? 'EDITパーセル' : '選択パーセル', parcels.edited ? editColor : parcelColor, true, 1.65],
        ...(showVirtual ? virtualCurves.map(({ label, color: stroke }) => [label, stroke, true, 1.8]) : []),
        ...parcels.showalter.map(({ name, color }) => [name, color, true, 1.65]),
        ...referenceIsotherms.map(({ label, color }) => [label, color, true]),
        ...soundingCurves().map((curve) => [curve.label, curve.color, Boolean(curve.dashes.length)]),
      ]) {
        const label = document.createElement('span');
        label.style.setProperty('--profile-key-color', stroke);
        if (width) label.style.setProperty('--profile-key-width', width + 'px');
        label.classList.toggle('dashed', dashed);
        label.textContent = name;
        legend.append(label);
      }
      card.note.append(legend);
      for (const { color: referenceColor, dashes, paths } of soundingCurves()) {
        ctx.setLineDash(dashes);
        for (const points of paths) line(ctx, points.map(([temperature, pressure]) => [x(temperature, pressure), y(pressure)]), referenceColor);
      }
      for (const { temperature, color: referenceColor, dashes } of referenceIsotherms) {
        ctx.setLineDash(dashes);
        line(ctx, [[x(temperature, pressureTop), y(pressureTop)], [x(temperature, bottomPressure), y(bottomPressure)]], referenceColor);
      }
      ctx.setLineDash([]);
    }
    for (const { name, color: curveColor, strokeWidth: curveWidth, rows } of related) {
      const points = rows.map(({ level, readings }) => {
        const value = readings[session.position];
        return value ? [x(value.value, level), y(level)] : null;
      });
      ctx.lineWidth = curveWidth;
      line(ctx, points, curveColor);
      for (const [i, point] of points.entries()) {
        if (!point) continue;
        addHit(...point, rows[i].level + ' hPa · ' + thermalLabel(i, name));
      }
    }
    ctx.lineWidth = strokeWidth;
    line(ctx, points, color);
    ctx.lineWidth = 1;
    for (const [j, point] of points.entries()) {
      if (!point) continue;
      const [px, py] = point;
      const level = aloft[j].level;
      const label = element === 'wind' ? windTooltip(level, current[j])
        : level + ' hPa · ' + (freezingScale ? thermalLabel(j, '気温') : spec.name + ' ' + readingLabel(element, current[j]));
      addHit(px, py, label);
      ctx.fillStyle = profileValueColor(element, current[j].value, true) ?? color;
      ctx.beginPath();
      ctx.arc(px, py, 3, 0, Math.PI * 2);
      ctx.fill();
      if (element === 'theta_e') {
        ctx.strokeStyle = '#c3ced8';
        ctx.stroke();
      }
    }
    if (parcels) {
      syncParcelControls(card, parcels);
      paintParcels(ctx, card, x, y, parcels, addHit);
      if (showVirtual) paintVirtualTemperatures(ctx, virtualProfile, parcels.cape.lfc, x, y, addHit);
      if (view !== 'graphs') appendParcelMetrics(card.note, parcels);
    }
    ctx.restore();
    paintWindColumn(card, ctx, width, y);
  }

  function zoomChart(card, event) {
    if (!card.box || card.chart.hidden) return;
    event.preventDefault();
    if (card.pan || card.parcelDrag) return;
    const { left, top, right, bottom } = card.box;
    const bounds = card.chart.getBoundingClientRect();
    const x = clamp((event.clientX - bounds.left - left) / (right - left), 0, 1);
    const y = clamp((event.clientY - bounds.top - top) / (bottom - top), 0, 1);
    const wheelPixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
    const old = card.zoom;
    const scale = clamp(old.scale * Math.exp(-wheelPixels * .0025), 1, card.maxZoom ?? 8);
    if (scale === old.scale) return;
    const change = 1 / old.scale - 1 / scale;
    const extent = 1 - 1 / scale;
    card.zoom = { scale, left: clamp(old.left + x * change, 0, extent), top: clamp(old.top + y * change, 0, extent) };
    card.reset.hidden = scale === 1;
    card.chart.classList.toggle('profile-pan-ready', scale > 1);
    paintCard(card);
  }

  function startPan(card, event) {
    if (!card.box || card.zoom.scale <= 1 || event.button !== 0 || event.pointerType === 'touch' || card.pan) return;
    event.preventDefault();
    const { left, top, right, bottom } = card.box;
    card.pan = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      left: card.zoom.left, top: card.zoom.top, width: right - left, height: bottom - top,
    };
    card.chart.setPointerCapture(event.pointerId);
    card.chart.classList.add('profile-panning');
    clearHover(card);
  }

  function movePan(card, event) {
    const pan = card.pan;
    if (event.pointerId !== pan.id) return;
    const { scale, left, top } = card.zoom;
    const limit = 1 - 1 / scale;
    const nextLeft = clamp(pan.left - (event.clientX - pan.x) / (pan.width * scale), 0, limit);
    const nextTop = clamp(pan.top - (event.clientY - pan.y) / (pan.height * scale), 0, limit);
    if (nextLeft === left && nextTop === top) return;
    card.zoom = { scale, left: nextLeft, top: nextTop };
    paintCard(card);
  }

  function finishPan(card, pointerId = card.pan?.id) {
    if (!card.pan || pointerId !== card.pan.id) return;
    card.pan = null;
    card.chart.classList.remove('profile-panning');
    if (card.chart.hasPointerCapture(pointerId)) card.chart.releasePointerCapture(pointerId);
  }

  function cancelParcelEdit() {
    parcelEditing = false;
    editedStart = undefined;
    for (const card of cards) {
      card.editScale = undefined;
      finishParcelDrag(card);
    }
  }

  function startParcelDrag(card, event) {
    if (!parcelEditing || card.element !== 'temperature' || event.button !== 0 || card.parcelDrag) return false;
    const bounds = card.chart.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const distance = (point) => Math.hypot(x - point.x, y - point.y);
    const hit = (card.parcelHandles ?? []).filter((point) => distance(point) <= 11)
      .sort((a, b) => distance(a) - distance(b))[0];
    if (!hit) return false;
    event.preventDefault();
    card.parcelDrag = { id: event.pointerId, x: event.clientX, field: hit.field, start: hit.start, ...card.parcelProjection };
    card.chart.setPointerCapture(event.pointerId);
    card.chart.classList.add('profile-edit-dragging');
    clearHover(card);
    return true;
  }

  function moveParcelDrag(card, event) {
    const drag = card.parcelDrag;
    if (drag.id !== event.pointerId) return;
    const { temperature, dewpoint } = drag.start;
    const minimum = Math.max(drag.minimum, drag.field === 'temperature' ? dewpoint : -100);
    const maximum = Math.min(drag.maximum, drag.field === 'dewpoint' ? temperature : 75);
    const raw = drag.start[drag.field] + (event.clientX - drag.x) * drag.degreesPerPixel;
    const value = clamp(Math.round(raw * 10) / 10, minimum, maximum);
    const revised = { temperature, dewpoint, [drag.field]: value };
    if (editedStart?.temperature === revised.temperature && editedStart?.dewpoint === revised.dewpoint) return;
    editedStart = revised;
    paint();
  }

  function finishParcelDrag(card, pointerId = card.parcelDrag?.id) {
    if (!card.parcelDrag || card.parcelDrag.id !== pointerId) return;
    card.parcelDrag = null;
    card.chart.classList.remove('profile-edit-dragging');
    if (card.chart.hasPointerCapture(pointerId)) card.chart.releasePointerCapture(pointerId);
  }

  function clearHover(card) {
    card.tip.hidden = card.horizontal.hidden = card.vertical.hidden = true;
  }

  function hoverChart(card, event) {
    if (!card.box) return;
    const { left, top, right, bottom } = card.box;
    const bounds = card.chart.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const wind = x > right;
    const hits = wind ? card.windHits : card.hits;
    if (x < left || y < top || y > bottom || !hits.length) {
      clearHover(card);
      return;
    }
    const distance = (point) => wind ? Math.abs(point.y - y) : Math.hypot((point.x - x) * .4, point.y - y);
    const hit = hits.reduce((best, point) => distance(point) < distance(best) ? point : best);
    Object.assign(card.horizontal.style, { left: left + 'px', top: hit.y + 'px', width: (hit.x - left) + 'px' });
    const slope = card.skewSlope;
    const drop = slope > 0 ? Math.min(bottom - hit.y, (hit.x - left) / slope) : bottom - hit.y;
    Object.assign(card.vertical.style, {
      left: hit.x + 'px', top: hit.y + 'px',
      height: Math.hypot(drop, drop * slope) + 'px', transform: 'rotate(' + Math.atan(slope) + 'rad)',
    });
    card.horizontal.hidden = false;
    card.vertical.hidden = wind;
    card.tip.textContent = hit.label;
    card.tip.hidden = false;
    const tx = clamp(x + 9, 2, Math.max(2, bounds.width - card.tip.offsetWidth - 2));
    const ty = clamp(y - card.tip.offsetHeight - 8, 2, Math.max(2, bounds.height - card.tip.offsetHeight - 2));
    Object.assign(card.tip.style, { left: tx + 'px', top: ty + 'px' });
  }

  return { open, selectLocation, close: () => { if (dialog.open) dialog.close(); } };
}
