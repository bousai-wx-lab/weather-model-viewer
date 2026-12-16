import { preparedTimes, preparedVersion } from './prepared.js?v=snow-totals-1';
import { ELEMENTS, INDEX_PARCELS, PARCEL_PRESSURES, SHOWALTER_LEVELS, OVERCAST_CLOUD_PERCENT, combinedSnowField, defaultRainPeriod, elementFrame, elementScale, isForecastTime, isMoistureTemperature, needsElapsedTime, surfaceMoistureInputs, upperMoistureInputs, usesUpperSnow } from './layers.js?v=snow-totals-1';
import {
  contourSettings, EDITABLE_LAYER_COLORS, hasHighlightedContours, highlightedContourLegend, isHighlightedContour,
} from './overlays.js?v=upper-moisture';

const cloudLevelFields = ['cloud_high', 'cloud_mid', 'cloud_low'];
const periodFields = ['rain_total', 'snow_total', 'snow_upper_total'];
const thetaLevels = [850, 900, 925, 950, 975, 1000];
const quickThetaLevels = [850, 925, 950];
const parcelDescriptions = {
  sfc: '地上のパーセル',
  ml: '地表から100 hPaを混合',
  fcst: '昇温後の地上を想定',
  mu: '最も不安定なパーセル',
};
const filled = (field) => ({ field, name: ELEMENTS[field].name, kind: 'raster' });
const withContours = (field) => ({ ...filled(field), contours: true });
const pressure = { field: 'pressure', name: '等圧線', kind: 'pressure' };
const pressureStamps = { field: 'pressure', name: 'L・Hスタンプ', kind: 'pressure-stamps' };
const windOptions = [
  { field: 'wind', name: '風速', kind: 'raster' },
  { field: 'wind', name: '矢羽', kind: 'barbs' },
  { field: 'wind', name: '流線', kind: 'animation' },
];
const options = {
  surface: [
    filled('weather'), filled('rain'), filled('snow'), filled('snow_upper'), filled('precipitation_phase'), filled('rain_snow'), filled('rain_snow_upper'),
    { ...filled('temperature'), name: '気温' }, filled('humidity'),
    withContours('surface_dewpoint'), withContours('surface_wet_bulb'),
    pressure, ...['cloud_total', ...cloudLevelFields, 'shortwave', ...periodFields].map(filled),
    pressureStamps,
    ...windOptions,
  ],
  indices: [
    ...['cape', 'cin', 'lcl', 'lfc', 'el'].map((field) => ({ field, name: field.toUpperCase(), kind: 'raster', parcel: true })),
    ...Object.keys(SHOWALTER_LEVELS).map(filled), filled('pw'),
  ],
  upper: [
    withContours('theta_e'), { ...withContours('height'), name: '等高度線' },
    withContours('upper_temperature'), withContours('upper_humidity'),
    withContours('upper_dewpoint'), withContours('upper_wet_bulb'),
    ...['wet_area', 'omega', 'vorticity'].map(filled),
    { field: 'upper_temperature', name: '寒気の等温線', kind: 'cold-isotherms' },
    { field: 'upper_temperature', name: '暖気の等温線', kind: 'warm-isotherms' },
    { field: 'theta_e', name: '大雨監視用の相当温位', kind: 'rain-theta-e' },
    { field: 'height', name: '太平洋高気圧', kind: 'pacific-high' },
    { field: 'height', name: 'ジェット目安', kind: 'jet-guide' },
    ...windOptions.map((choice) => choice.kind === 'raster' ? { ...choice, contours: true } : choice),
  ],
};

const layerChoice = (domain, field, kind = 'raster') =>
  options[domain].find((option) => option.field === field && option.kind === kind);
const cold850 = { domain: 'upper', level: 850, choice: layerChoice('upper', 'upper_temperature', 'cold-isotherms') };

const surfacePressureAndCold850 = [
  {
    domain: 'surface',
    choice: { ...layerChoice('surface', 'wind', 'animation'), initialOpacity: 100, initialWindColor: '#fdff2e' },
  },
  cold850,
  { domain: 'surface', choice: pressureStamps },
  { domain: 'surface', choice: pressure },
];

function surfacePrecipitationPreset(field) {
  const precipitation = filled(field);
  return {
    domain: 'surface',
    description: '等圧線と高・低気圧、' + precipitation.name + '、全雲量、850 hPaの寒気、地上風を表示します。',
    layers: [
      ...surfacePressureAndCold850,
      { domain: 'surface', choice: { ...precipitation, initialOpacity: 70 } },
      { domain: 'surface', choice: { ...filled('cloud_total'), initialOpacity: 20 } },
    ],
  };
}

export const WEATHER_PRESETS = {
  'surface-precipitation': surfacePrecipitationPreset('rain_snow'),
  'surface-precipitation-upper': surfacePrecipitationPreset('rain_snow_upper'),
  'surface-precipitation-phase': {
    domain: 'surface',
    description: '等圧線と高・低気圧、降水相、海岸線、850 hPaの寒気、地上風を表示します。',
    coastlineIndex: surfacePressureAndCold850.length,
    layers: [
      ...surfacePressureAndCold850,
      { domain: 'surface', choice: filled('precipitation_phase') },
    ],
  },
  'cold-air-three-levels': {
    domain: 'upper', level: 700,
    description: '500・700・850 hPaの寒気の等温線と、850 hPaの流線・矢羽・気温を重ねます。',
    coastlineIndex: 5,
    layers: [
      { ...cold850, level: 500 },
      { ...cold850, level: 700 },
      cold850,
      { domain: 'upper', level: 850, choice: layerChoice('upper', 'wind', 'animation') },
      { domain: 'upper', level: 850, choice: layerChoice('upper', 'wind', 'barbs') },
      { domain: 'upper', level: 850, choice: layerChoice('upper', 'upper_temperature') },
    ],
  },
  'surface-rain': {
    domain: 'surface',
    description: '地上の高・低気圧、等圧線、風の流線、降水量、全雲量を表示します。',
    coastlineIndex: 3,
    layers: [
      { domain: 'surface', choice: pressureStamps },
      { domain: 'surface', choice: layerChoice('surface', 'wind', 'animation') },
      { domain: 'surface', choice: pressure },
      { domain: 'surface', choice: layerChoice('surface', 'rain') },
      { domain: 'surface', choice: layerChoice('surface', 'cloud_total') },
    ],
  },
  'warm-moist-flow': {
    domain: 'upper',
    description: '850 hPaの矢羽・流線・相当温位と、地上の高・低気圧、海岸線を表示します。',
    coastlineIndex: 3,
    layers: [
      { domain: 'surface', choice: pressureStamps },
      { domain: 'upper', level: 850, choice: layerChoice('upper', 'wind', 'barbs') },
      { domain: 'upper', level: 850, choice: layerChoice('upper', 'wind', 'animation') },
      { domain: 'upper', level: 850, choice: { ...layerChoice('upper', 'theta_e'), initialOpacity: 90 } },
    ],
  },
  '500hpa-vorticity': {
    domain: 'upper',
    description: '500 hPaの流線・等高度線・矢羽・相対渦度と、海岸線を表示します。',
    coastlineIndex: 2,
    layers: [
      {
        domain: 'upper', level: 500,
        choice: { ...layerChoice('upper', 'wind', 'animation'), initialWindColor: '#b8f45d' },
      },
      { domain: 'upper', level: 500, choice: { ...layerChoice('upper', 'height'), initialFill: false, initialOpacity: 90 } },
      { domain: 'upper', level: 500, choice: layerChoice('upper', 'wind', 'barbs') },
      { domain: 'upper', level: 500, choice: layerChoice('upper', 'vorticity') },
    ],
  },
};

function available({ field, kind }, level, forecast) {
  if (isHighlightedContour(kind)) return hasHighlightedContours(kind, level);
  if (['theta_e', 'upper_humidity', 'wet_area'].includes(field) && level < 300) return false;
  if (field.endsWith('vorticity') && level !== 500) return false;
  if (field === 'shortwave' && (forecast?.archive ? forecast.archive.reason(undefined, field) : forecast?.interval !== 1)) return false;
  return !(field.startsWith('cloud_') || field === 'shortwave') || forecast?.layers?.revision >= 3;
}

function initialOpacity({ initialOpacity: value, field, kind }) {
  return value ?? (field === 'rain' ? 70 : kind === 'raster' ? 55 : 90);
}

function initialLayerColor({ kind, initialWindColor }) {
  return initialWindColor ?? EDITABLE_LAYER_COLORS[kind];
}

function updateOpacityReadout(row, opacity) {
  const label = opacity.value + '%';
  row.querySelector('.overlay-strength').textContent = label;
  row.querySelector('output').value = label;
}

function layerName(entry, level) {
  if (entry.domain === 'indices') return '指数 · ' + entry.name;
  return entry.domain === 'surface' ? 'Surface · ' + entry.name : level + ' hPa · ' + entry.name;
}

const hoverLayerNames = {
  pressure: '海面更正気圧',
  temperature: '地上気温',
  humidity: '地上湿度',
  wind: '地上風',
  'cold-isotherms': '寒気等温線',
  'warm-isotherms': '暖気等温線',
};

function hoverLayerName({ field, kind, name }, level) {
  if (level && field === 'wind') return level + ' hPa 風';
  const label = hoverLayerNames[kind] ?? hoverLayerNames[field] ?? name;
  return level ? level + ' hPa ' + label : label;
}

export function createLayerStack({ byId, idPrefix, panel, rowTemplate, repaint, current, formatTime, renderScale,
  readFields, loadFields, loadPeriod, loadRainPreview, changed }) {
  const container = byId('layer-choices');
  const domainButtons = [...byId('layer-domains').querySelectorAll('[data-layer-domain]')];
  const levelSelect = byId('overlay-level');
  const parcelSelect = byId('overlay-parcel');
  const notice = byId('overlay-archive-notice');
  const legend = byId('legend');
  const list = byId('weather-layers');
  const coastRow = byId('coast-weather-layer');
  const coast = { row: coastRow, kind: 'coastline', mapLayer: true, enabled: coastRow.querySelector('.overlay-enabled'),
    opacity: byId('coast-opacity'), up: coastRow.querySelector('.overlay-up'), down: coastRow.querySelector('.overlay-down') };
  const layers = [];
  let automatic = true;
  let domainName = 'surface';
  let levelValue = '850';
  let parcel = 'sfc';
  let selectorKey = '';
  let buttons = [];
  let sequence = 0;
  let legendKey = '';
  let drag;
  bindOrder(coast);
  bindColor(coast, '海岸線');
  bindMapVisibility(coast, 'coast-visible');
  const prefectures = addMapLayer('prefectures', '県境');
  const amedas = addMapLayer('amedas', 'アメダス地点');
  layers.push(amedas, coast, prefectures);
  coast.opacity.addEventListener('input', () => {
    updateOpacityReadout(coastRow, coast.opacity);
    repaint();
  });
  const resetOrder = coastRow.querySelector('.coast-order-reset');
  resetOrder.addEventListener('click', () => {
    automatic = true;
    updateOrder();
    repaint();
  });

  function equivalent(entry, domain, choice, level) {
    return entry.domain === domain && entry.kind === choice.kind && entry.field === choice.field && entry.level === level;
  }

  function matchesPreset(preset) {
    const weather = layers.filter((entry) => !entry.mapLayer);
    if (preset.coastlineIndex !== undefined && (layers.slice(0, layers.indexOf(coast)).filter((entry) => !entry.mapLayer).length !== preset.coastlineIndex ||
      coast.opacity.value !== coast.opacity.defaultValue ||
      coast.color.value !== initialLayerColor(coast))) return false;
    return weather.length === preset.layers.length && preset.layers.every(({ domain, choice, level }, index) => {
      const entry = weather[index];
      return entry.enabled.checked && equivalent(entry, domain, choice, level?.toString()) &&
        entry.opacity.valueAsNumber === initialOpacity(choice) &&
        (!entry.density || entry.density.value === entry.density.defaultValue) &&
        (entry.fillToggle?.checked ?? true) === (choice.initialFill ?? true) &&
        !entry.rainSnowMode?.checked &&
        !entry.contourInterval && !entry.contourColor && !entry.fillSteps &&
        (!entry.color || entry.color.value === initialLayerColor(choice));
    });
  }

  function unavailable({ field }, domain, level, state) {
    const forecast = state?.[domain];
    const waiting = state?.surface?.archive?.prepared && !state.upper;
    if (!forecast) return waiting ? '上層データを準備中' : 'この初期値では配信なし';
    if (field === 'weather') return '';
    if (field === 'snow_upper_total' || usesUpperSnow(field)) {
      if (!state.upper && !combinedSnowField(field)) return waiting ? '上層データを準備中' : '同じ初期値の上層データなし';
      return forecast.archive?.reason(undefined, 'rain') ?? '';
    }
    if (domain === 'indices') {
      const pressure = field.match(/_p(\d+)$/)?.[1];
      if (pressure && !forecast.levels?.[pressure]) return pressure + ' hPa はこの初期値で配信されていません。';
      return field === 'pw' ? forecast.surface.archive?.pwReason ?? '' : '';
    }
    if (domain === 'upper' && !forecast.levels?.[level]) return 'この気圧面は配信なし';
    if (upperMoistureInputs(field) && !forecast.archive && level < 300) return 'この気圧面の湿度データなし';
    return forecast.archive?.reason(level, field) ?? '';
  }

  function updateSelector() {
    const state = current();
    byId('overlay-level-control').hidden = domainName !== 'upper';
    byId('overlay-parcel-control').hidden = domainName !== 'indices';
    const levels = state?.levels ?? [];
    const missingLevels = state?.missingLevels ?? [];
    const pressures = PARCEL_PRESSURES.filter((value) => state?.indices?.levels?.[value]);
    if (levels.length && ![...levels, ...missingLevels].includes(Number(levelValue))) {
      levelValue = String(levels.includes(850) ? 850 : levels[0]);
    }
    if (parcel.startsWith('p') && !pressures.includes(Number(parcel.slice(1)))) parcel = 'sfc';
    const level = domainName === 'upper' ? Number(levelValue) : undefined;
    const key = JSON.stringify([domainName, levelValue, parcel, state?.key, state?.run, levels, missingLevels,
      pressures, state?.surface?.layers?.revision, Boolean(state?.[domainName]), Boolean(state?.upper),
      Boolean(state?.surface?.archive?.prepared)]);
    if (selectorKey !== key) {
      selectorKey = key;
      levelSelect.replaceChildren(...[...levels, ...missingLevels].sort((a, b) => b - a).map((value) => {
        const option = new Option(value + ' hPa' + (missingLevels.includes(value) ? ' ・ 配信なし' : ''), value);
        option.disabled = missingLevels.includes(value);
        return option;
      }));
      levelSelect.value = levelValue;
      parcelSelect.replaceChildren(...[
        ...Object.entries(INDEX_PARCELS).map(([value, label]) =>
          new Option(label + '（' + parcelDescriptions[value] + '）', value)),
        ...pressures.map((value) => new Option(value + ' hPa', 'p' + value)),
      ]);
      parcelSelect.value = parcel;
      const choices = options[domainName].filter((choice) => available(choice, level, state?.[domainName]));
      buttons = choices.map((base) => {
        const choice = base.parcel ? filled(base.field + '_' + (parcelSelect.value || 'sfc')) : base;
        const button = document.createElement('button');
        const targetDomain = domainName;
        const targetLevel = level ? String(level) : undefined;
        button.type = 'button';
        button.textContent = base.label ?? choice.name;
        button.title = unavailable(choice, targetDomain, level, state);
        const existing = () => layers.find((entry) => equivalent(entry, targetDomain, choice, targetLevel));
        button.addEventListener('click', () => {
          const entry = existing();
          if (entry) {
            entry.enabled.checked = !entry.enabled.checked;
            entry.enabled.dispatchEvent(new Event('change'));
          } else addLayer(targetDomain, choice, targetLevel);
        });
        return { button, existing };
      });
      container.replaceChildren(...buttons.map(({ button }) => button));
    }
    for (const button of domainButtons) {
      const category = button.dataset.layerDomain;
      const count = layers.filter((entry) => entry.domain === category && entry.enabled.checked).length;
      const badge = button.querySelector('span');
      badge.hidden = !count;
      if (badge.textContent !== String(count)) badge.textContent = count;
      button.setAttribute('aria-pressed', String(domainName === category));
    }
    for (const { button, existing } of buttons) {
      const pressed = Boolean(existing()?.enabled.checked);
      button.setAttribute('aria-pressed', String(pressed));
      button.disabled = !pressed && (!state || Boolean(button.title));
    }
    const moistureUnavailable = domainName === 'upper' && state?.upper &&
      unavailable({ field: 'upper_dewpoint' }, 'upper', level, state);
    const message = state && !state[domainName] ? 'この初期値では配信なし'
      : moistureUnavailable ? '露点温度・湿球温度は表示できません。' + moistureUnavailable : '';
    if (notice.textContent !== message) notice.textContent = message;
    notice.hidden = !message;
  }

  for (const button of domainButtons) button.addEventListener('click', () => {
    domainName = button.dataset.layerDomain;
    updateSelector();
  });
  levelSelect.addEventListener('change', () => {
    levelValue = levelSelect.value;
    updateSelector();
  });
  parcelSelect.addEventListener('change', () => {
    parcel = parcelSelect.value;
    updateSelector();
  });

  function arrangeCoastline() {
    if (!automatic) return false;
    const lines = [];
    const fills = [];
    for (const layer of layers) {
      if (layer.mapLayer) continue;
      const lineOnly = layer.kind !== 'raster' || layer.fillToggle?.checked === false;
      (lineOnly ? lines : fills).push(layer);
    }
    const next = [amedas, ...lines, coast, prefectures, ...fills];
    if (next.every((entry, index) => entry === layers[index])) return false;
    layers.splice(0, layers.length, ...next);
    return true;
  }

  function updateOrder() {
    cancelDrag();
    arrangeCoastline();
    resetOrder.disabled = automatic;
    for (const [index, entry] of layers.entries()) {
      if (list.children[index] !== entry.row) list.insertBefore(entry.row, list.children[index] ?? null);
      entry.up.disabled = index === 0;
      entry.down.disabled = index === layers.length - 1;
    }
    updateSelector();
  }

  function replaceOverlays(overlays, { domain = domainName, coastlineIndex, level } = {}) {
    automatic = coastlineIndex === undefined;
    const previous = layers.splice(0, layers.length);
    domainName = domain;
    levelValue = String(level ?? overlays.find((layer) => layer.domain === 'upper')?.level ?? levelValue);
    for (const layer of previous) {
      if (layer.mapLayer) continue;
      layer.load?.controller?.abort();
      layer.row.remove();
    }
    for (const { domain, choice, level } of overlays.slice().reverse()) {
      layers.unshift(createEntry(domain, choice, level?.toString()));
    }
    layers.splice(coastlineIndex ?? 0, 0, coast, prefectures);
    layers.unshift(amedas);
    if (!automatic) {
      coast.opacity.value = coast.opacity.defaultValue;
      coast.color.value = initialLayerColor(coast);
      updateOpacityReadout(coastRow, coast.opacity);
    }
    updateOrder();
  }

  function clearLayers() {
    replaceOverlays([]);
    byId('overlay-legends').open = false;
  }

  function moveLayer(entry, next) {
    const index = layers.indexOf(entry);
    if (index < 0 || next === index || next < 0 || next >= layers.length) return false;
    automatic = false;
    layers.splice(index, 1);
    layers.splice(next, 0, entry);
    updateOrder();
    repaint();
    return true;
  }

  function bindOrder(entry) {
    function move(delta) {
      if (!moveLayer(entry, layers.indexOf(entry) + delta)) return;
      const button = delta < 0 ? entry.up : entry.down;
      const other = delta < 0 ? entry.down : entry.up;
      (button.disabled ? other : button).focus();
    }
    entry.up.addEventListener('click', () => move(-1));
    entry.down.addEventListener('click', () => move(1));
  }

  function markDrop(row, edge) {
    if (drag.marker === row && row?.dataset.drop === edge) return;
    drag.marker?.removeAttribute('data-drop');
    if (row) row.dataset.drop = edge;
    drag.marker = row;
  }

  function updateDrop() {
    cancelAnimationFrame(drag.scrollFrame);
    const { x, y, targets, entry } = drag;
    const viewport = panel.getBoundingClientRect();
    if (x < viewport.left || x > viewport.right || y < viewport.top || y > viewport.bottom) {
      drag.index = undefined;
      markDrop();
      return;
    }
    const next = targets.findIndex(({ row }) => {
      const { top, height } = row.getBoundingClientRect();
      return y < top + height / 2;
    });
    drag.index = next === -1 ? targets.length : next;
    if (drag.index === layers.indexOf(entry)) markDrop();
    else if (next === -1) markDrop(targets.at(-1).row, 'after');
    else markDrop(targets[next].row, 'before');

    const edge = 42;
    const scroll = (Math.min(0, y - viewport.top - edge) + Math.max(0, y - viewport.bottom + edge)) / 4;
    const bounds = list.getBoundingClientRect();
    if ((scroll < 0 && bounds.top < viewport.top) || (scroll > 0 && bounds.bottom > viewport.bottom)) {
      drag.scrollFrame = requestAnimationFrame(() => {
        const top = panel.scrollTop;
        panel.scrollTop += scroll;
        if (panel.scrollTop !== top) updateDrop();
      });
    }
  }

  function cancelDrag() {
    if (!drag) return;
    const { entry, marker, pointer, scrollFrame } = drag;
    drag = undefined;
    cancelAnimationFrame(scrollFrame);
    marker?.removeAttribute('data-drop');
    entry.row.classList.remove('is-dragging');
    list.classList.remove('is-dragging');
    if (list.hasPointerCapture(pointer)) list.releasePointerCapture(pointer);
  }

  list.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('.overlay-drag');
    if (!handle || drag || !event.isPrimary || event.button !== 0 || layers.length < 2) return;
    const entry = layers.find(({ row }) => row === handle.closest('.overlay-row'));
    event.preventDefault();
    list.setPointerCapture(event.pointerId);
    drag = { entry, pointer: event.pointerId, startY: event.clientY,
      targets: layers.filter((layer) => layer !== entry), scrollFrame: 0 };
  });
  list.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    if (!drag.active && Math.abs(event.clientY - drag.startY) < 5) return;
    if (!drag.active) {
      drag.active = true;
      list.classList.add('is-dragging');
      drag.entry.row.classList.add('is-dragging');
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    updateDrop();
  });
  list.addEventListener('pointerup', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    if (drag.active) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateDrop();
    }
    const { entry, index } = drag;
    cancelDrag();
    if (index !== undefined) moveLayer(entry, index);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    list.addEventListener(type, (event) => {
      if (event.pointerId === drag?.pointer) cancelDrag();
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drag) return;
    event.preventDefault();
    event.stopPropagation();
    cancelDrag();
  }, { capture: true });

  function addLayer(domainName, choice, levelValue) {
    if (layers.some((entry) => equivalent(entry, domainName, choice, levelValue))) return;
    const entry = createEntry(domainName, choice, levelValue);
    layers.unshift(entry);
    updateOrder();
    changed();
    repaint();
    return entry;
  }

  function bindColor(entry, name) {
    const initial = initialLayerColor(entry);
    if (!initial) return;
    const input = entry.row.querySelector('.overlay-color');
    input.value = initial;
    input.setAttribute('aria-label', name + 'の色');
    input.parentElement.hidden = false;
    input.addEventListener('input', repaint);
    entry.color = input;
  }

  function bindContourSettings(entry) {
    const level = Number(entry.level);
    const settings = contourSettings(entry, level);
    if (!settings) return false;
    entry.contourSettings = settings;
    const controls = entry.row.querySelector('.overlay-contour-settings');
    const interval = controls.querySelector('.overlay-contour-interval');
    const color = controls.querySelector('.overlay-contour-color');
    const steps = controls.querySelector('.overlay-fill-steps');
    if (isMoistureTemperature(entry.field)) steps.min = 3;
    interval.min = settings.min;
    interval.max = settings.max;
    interval.step = settings.unit === '℃' ? .5 : 1;
    interval.placeholder = settings.interval;
    controls.querySelector('.overlay-contour-unit').textContent = settings.unit;
    interval.setAttribute('aria-label', '等値線の間隔（' + settings.unit + '）');
    color.value = settings.color;
    steps.closest('label').hidden = entry.kind !== 'raster';
    const setNumber = (input, key) => {
      input.addEventListener('change', () => {
        const value = input.valueAsNumber;
        const step = Number(input.step);
        entry[key] = Number.isFinite(value)
          ? Math.min(Number(input.max), Math.max(Number(input.min), Math.round(value / step) * step)) : undefined;
        if (key === 'contourInterval' && entry[key] === settings.interval) entry[key] = undefined;
        input.value = entry[key] ?? '';
        repaint();
      });
    };
    setNumber(interval, 'contourInterval');
    setNumber(steps, 'fillSteps');
    color.addEventListener('input', () => {
      entry.contourColor = color.value;
      repaint();
    });
    controls.querySelector('button').addEventListener('click', () => {
      entry.contourInterval = entry.contourColor = entry.fillSteps = undefined;
      interval.value = steps.value = '';
      color.value = settings.color;
      repaint();
    });
    controls.hidden = false;
    return true;
  }

  function bindMapVisibility(entry, id) {
    const toggle = byId(id);
    entry.enabled.checked = toggle.checked;
    entry.enabled.addEventListener('change', () => {
      toggle.checked = entry.enabled.checked;
      toggle.dispatchEvent(new Event('change'));
    });
    toggle.addEventListener('change', () => {
      entry.enabled.checked = toggle.checked;
      repaint();
    });
  }

  function addMapLayer(kind, name) {
    return createEntry('map', { kind, name, mapLayer: true, initialOpacity: 100 }, undefined, kind + '-visible');
  }

  function createEntry(domainName, choice, levelValue, mapToggle) {
    const id = idPrefix + 'weather-overlay-' + ++sequence;
    const row = rowTemplate.content.firstElementChild.cloneNode(true);
    row.querySelector('details').name = idPrefix + 'weather-layer-options';
    const find = (selector) => row.querySelector(selector);
    const enabled = find('.overlay-enabled');
    const opacity = find('.overlay-opacity');
    const opacityValue = find('output');
    const up = find('.overlay-up');
    const down = find('.overlay-down');
    const remove = find('.overlay-remove');
    const status = find('.overlay-status');
    const nameLabel = find('strong');
    const scope = find('.overlay-scope');
    const entry = {
      ...choice, domain: domainName, level: levelValue, id, row, enabled, opacity, status, scope, up, down,
    };
    row.dataset.domain = domainName;
    nameLabel.textContent = choice.name;
    nameLabel.title = choice.name;
    find('summary').setAttribute('aria-label', choice.name + 'の設定');
    enabled.checked = true;
    opacity.value = initialOpacity(choice);
    updateOpacityReadout(row, opacity);
    opacity.id = id + '-opacity';
    opacityValue.setAttribute('for', opacity.id);
    find('.overlay-opacity-label').htmlFor = opacity.id;
    if (choice.field === 'height' && choice.kind === 'raster') {
      const control = find('.overlay-height-fill');
      entry.fillToggle = control.querySelector('input');
      entry.fillToggle.checked = choice.initialFill ?? true;
      entry.fillToggle.addEventListener('change', repaint);
      control.hidden = false;
    }
    if (domainName === 'surface' && choice.field === 'temperature') {
      const control = find('.overlay-rain-snow-mode');
      entry.rainSnowMode = control.querySelector('input');
      entry.rainSnowMode.addEventListener('change', repaint);
      control.hidden = false;
    }
    if (choice.kind === 'barbs') {
      const controls = find('.overlay-density');
      const density = controls.querySelector('input');
      if (domainName === 'upper') density.defaultValue = '10';
      density.value = density.defaultValue;
      entry.density = density;
      entry.densityValue = controls.querySelector('output');
      density.id = id + '-barb-density';
      controls.querySelector('label').htmlFor = density.id;
      entry.densityValue.setAttribute('for', density.id);
      controls.hidden = false;
      density.addEventListener('input', repaint);
    }
    if (periodFields.includes(choice.field)) {
      entry.rainStart = find('.overlay-rain-start');
      entry.rainEnd = find('.overlay-rain-end');
      find('.overlay-rain-period').hidden = false;
      for (const control of [entry.rainStart, entry.rainEnd]) {
        control.addEventListener('change', () => {
          const start = Number(entry.rainStart.value);
          loadRainPeriod(entry, start, Math.max(start + 1, Number(entry.rainEnd.value)));
        });
      }
    }
    if (!bindContourSettings(entry)) bindColor(entry, layerName(entry, levelValue));
    opacity.addEventListener('input', () => {
      updateOpacityReadout(row, opacity);
      repaint();
    });
    bindOrder(entry);
    if (mapToggle) {
      row.id = idPrefix + choice.kind + '-map-layer';
      row.classList.add('coast-weather-layer');
      remove.remove();
      scope.remove();
      for (const [control, action] of [[enabled, '表示'], [opacity, '濃さ'], [up, '前面に移動'], [down, '背面に移動']]) {
        control.setAttribute('aria-label', choice.name + ' ' + action);
      }
      bindMapVisibility(entry, mapToggle);
      return entry;
    }
    enabled.addEventListener('change', () => {
      if (entry.load?.failed) {
        if (entry.load.period) entry.load.controller.abort();
        else entry.load = null;
      }
      changed();
      repaint();
    });
    remove.addEventListener('click', () => {
      entry.load?.controller?.abort();
      layers.splice(layers.indexOf(entry), 1);
      row.remove();
      updateOrder();
      const nextButton = container.querySelector('button:not(:disabled)');
      const categoryButton = domainButtons.find((button) => button.dataset.layerDomain === domainName);
      (nextButton ?? categoryButton).focus({ preventScroll: true });
      changed();
      repaint();
    });
    return entry;
  }

  function setStatus(entry, text, canChoosePeriod = true) {
    entry.status.hidden = !text;
    if (entry.status.textContent !== text) entry.status.textContent = text;
    if (entry.rainStart) entry.rainStart.disabled = entry.rainEnd.disabled = !canChoosePeriod || !entry.load?.period;
  }

  function loadRainPeriod(entry, start, end) {
    const pending = entry.load;
    const { period } = pending;
    if (!period) return;
    const { times } = period;
    entry.rainEnd.replaceChildren(...times.slice(start + 1).map((time, i) => new Option(formatTime(time), start + 1 + i)));
    entry.rainEnd.value = String(end);
    pending.controller?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    pending.controller = controller;
    pending.fields = null;
    pending.failed = '';
    pending.progress = '';
    pending.range = [start, end];
    pending.periodBounds = [times[start], times[end]];
    const snowfall = entry.field !== 'rain_total';
    const hours = (Date.parse(times[end]) - Date.parse(times[start])) / 3600000;
    pending.periodLabel = formatTime(times[start]) + '〜' + formatTime(times[end]) +
      ' JST · ' + hours + '時間積算' + (snowfall ? '（cm、推定）' : '（mm）');
    const active = () => !signal.aborted && entry.load === pending && entry.row.isConnected;
    repaint();
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return period.total(start, end, signal, (done, count) => {
        if (!active() || done === count) return;
        pending.progress = '積算中（' + done + '/' + count + '時刻）';
        setStatus(entry, pending.progress);
      });
    }).then((values) => {
      if (!active()) return;
      pending.fields = { [entry.field]: values };
      repaint();
    }).catch((error) => {
      if (!active()) return;
      pending.failed = error.message.startsWith('選択した期間') || error.message.startsWith('積算に必要な')
        ? error.message : '選択した期間を取得できません。期間の変更や表示の入れ直しで再試行できます。';
      repaint();
    });
  }

  function layerShown(entry) {
    return entry.enabled.checked && entry.opacity.valueAsNumber > 0;
  }

  function layerTarget(entry, state) {
    if (!state) return { reason: '' };
    if (state.end === state.run && needsElapsedTime(entry.field)) return { reason: '' };
    const level = Number(entry.level) || undefined;
    const forecast = state[entry.domain];
    const reason = unavailable(entry, entry.domain, level, state);
    if (reason) return { reason };
    if (!available(entry, level, forecast)) return { reason: 'このモデル・気圧面では配信なし' };
    const isPeriod = periodFields.includes(entry.field);
    const isIndex = entry.domain === 'indices';
    const position = forecast.frames.findIndex((frame) => frame.end === state.end);
    const awaitingUpper = !state.upper && forecast.archive?.prepared && entry.field === 'rain_snow_upper';
    const version = isPeriod ? preparedTimes(state.key, forecast.run)
      : preparedVersion(state.key, forecast.run, state.end, entry.domain, level, entry.field);
    if (isPeriod && !forecast.rain_series && !(version?.length > 1)) return { reason: '同じ初期値の積算データなし' };
    if (!isPeriod && !isForecastTime(forecast, state.key, state.end)) {
      // Published GSM Surface frames are samples. For other times on the same run's
      // Upper timeline, request the exact time; the source reader verifies availability.
      const hasSourceTime = state.key === 'gsm' && entry.domain === 'surface' && !forecast.archive &&
        state.upper?.run === forecast.run && isForecastTime(state.upper, state.key, state.end);
      if (!hasSourceTime) return { reason: '同じ対象時刻のデータなし' };
    }
    if (entry.field === 'shortwave' && position < 0) return { reason: forecast.interval + '時間ごとの配信時刻に表示' };
    const end = !isPeriod && (isIndex || entry.field === 'weather' || usesUpperSnow(entry.field) ||
      version ||
      isMoistureTemperature(entry.field) || forecast.archive || position < 0)
      ? state.end : undefined;
    return { forecast, isPeriod, isIndex, position, request: {
      model: forecast, element: entry.field, level, end, domain: entry.domain, version, awaitingUpper,
    } };
  }

  function prefetchRequests(state) {
    const requests = [];
    for (const entry of layers) {
      if (entry.mapLayer || entry.domain === 'indices' || !layerShown(entry)) continue;
      const { request, isPeriod } = layerTarget(entry, state);
      if (!request || isPeriod || readFields(request)) continue;
      if (!request.version && preparedTimes(state.key, state.run)) continue;
      if (!request.version && (entry.field === 'weather' || usesUpperSnow(entry.field))) continue;
      if (requests.some(({ model, element, level }) =>
        model === request.model && element === request.element && level === request.level)) continue;
      requests.push(request);
      if (requests.length === 4) break;
    }
    return requests;
  }

  function presetRequests(state, preset) {
    const requests = new Map();
    for (const { choice, domain, level } of preset.layers) {
      const { request } = layerTarget({ ...choice, domain, level }, state);
      if (request && !readFields(request)) requests.set([domain, level, request.element].join('/'), request);
    }
    return [...requests.values()];
  }

  function isWaiting(state) {
    return layers.some((entry) => {
      if (entry.mapLayer || !layerShown(entry)) return false;
      const { request, isPeriod } = layerTarget(entry, state);
      return request && !isPeriod && !entry.load?.failed && !readFields(request);
    });
  }

  function isLoadingPeriod(state) {
    return layers.some((entry) => entry.rainStart && layerShown(entry) && !entry.load?.fields &&
      !entry.load?.failed && layerTarget(entry, state).isPeriod);
  }

  function resolve(entry, state) {
    const level = Number(entry.level) || undefined;
    const name = layerName(entry, level ?? '—');
    const scope = entry.domain === 'indices' ? '指数' : entry.domain === 'surface' ? 'Surface'
      : level + ' hPa';
    if (entry.scope.textContent !== scope) {
      entry.scope.textContent = scope;
      entry.scope.title = scope;
      for (const [control, action] of [
        [entry.enabled, '表示'], [entry.opacity, '濃さ'], [entry.up, '前面に移動'], [entry.down, '背面に移動'],
        [entry.row.querySelector('.overlay-remove'), '削除'],
      ]) control.setAttribute('aria-label', name + ' ' + action);
    }
    if (entry.density) {
      const isMsmSurface = state?.key === 'msm' && entry.domain === 'surface';
      const densityLabel = entry.density.valueAsNumber === 100
        ? (isMsmSurface ? '全格子（約5 km）' : '全格子') : entry.density.value + '%';
      if (entry.densityValue.value !== densityLabel) {
        entry.densityValue.value = densityLabel;
        entry.density.setAttribute('aria-valuetext', densityLabel);
      }
    }
    entry.displayName = name;
    const target = layerShown(entry) ? layerTarget(entry, state) : { reason: '' };
    const { forecast, isPeriod, isIndex, request, reason } = target;
    if (!forecast) {
      if (entry.load?.controller && !entry.load.fields) {
        entry.load.controller.abort();
        if (!entry.load.period) entry.load = null;
      }
      setStatus(entry, reason, false);
      return null;
    }
    const archiveEnd = request.end;
    const previous = entry.load;
    if (previous?.forecast !== forecast || previous.level !== level || previous.archiveEnd !== archiveEnd ||
        (request.version && request.version !== previous.version &&
          (!isPeriod || !previous.fields || request.version.length !== previous.period?.times.length))) {
      entry.load?.controller?.abort();
      const fields = isPeriod ? null : readFields(request);
      const controller = isIndex && !fields ? new AbortController() : null;
      const pending = { forecast, level, archiveEnd, controller, fields, version: request.version, key: state.key };
      entry.load = pending;
      if (!fields) {
        if (entry.field === 'rain_snow_upper' && !request.awaitingUpper) {
          loadRainPreview(forecast, state.key, archiveEnd).then((rain) => {
            if (!rain || pending.fields || entry.load !== pending || !entry.row.isConnected) return;
            pending.preview = { rain, snowUnavailable: true };
            repaint();
          }).catch(() => {});
        }
        const loading = isPeriod
          ? loadPeriod(forecast, state.key, entry.field)
          : loadFields(request, state.key, controller?.signal);
        loading.then((data) => {
          if (entry.load !== pending || !entry.row.isConnected) return;
          if (isPeriod) {
            pending.period = data;
            let { start, end } = defaultRainPeriod(data.times, state.end);
            if (previous?.range && previous.key === state.key && previous.forecast.run === forecast.run) {
              const [a, b] = previous.range.map(i => data.times.indexOf(previous.period.times[i]));
              if (a >= 0 && b > a) { start = a; end = b; }
            }
            entry.rainStart.replaceChildren(...data.times.slice(0, -1).map((time, i) => new Option(formatTime(time), i)));
            entry.rainStart.value = String(start);
            loadRainPeriod(entry, start, end);
            return;
          } else {
            pending.fields = data;
          }
          repaint();
        }).catch((error) => {
          pending.failed = archiveEnd ? error.message :
            '取得できません。表示を入れ直すと再試行します';
          if (entry.load === pending && entry.row.isConnected) repaint();
        });
      }
    }
    if (isPeriod && entry.load.period && entry.load.controller.signal.aborted) {
      loadRainPeriod(entry, ...entry.load.range);
      return null;
    }
    const fields = entry.load.fields ?? entry.load.preview;
    if (!fields) {
      setStatus(entry, entry.load.failed || entry.load.progress || '読み込み中');
      return null;
    }
    const view = mapLayerView(entry, layerAppearance(entry), state, target, fields, entry.load.range);
    if (!view) {
      setStatus(entry, 'この予報時刻のデータなし');
      return null;
    }
    setStatus(entry, !entry.load.fields && !entry.load.failed ? '降水量を先に表示 · 上空の降雪を計算中'
      : request.awaitingUpper ? '上層データを準備中。降水量を先に表示'
      : fields.snowUnavailable ? '降雪量は判定不能。降水量を表示' : fields.weatherStatus ?? '');
    // Cached app versions still use name for the map tooltip.
    return {
      ...view, name, hoverName: hoverLayerName(entry, level), periodLabel: entry.load.periodLabel,
      periodBounds: entry.load.periodBounds,
      fieldsAt(end) {
        if (end === state.end) return view.fields;
        if (isPeriod || (end === state.run && needsElapsedTime(entry.field))) return null;
        const at = forecast.frames.findIndex((frame) => frame.end === end);
        const version = preparedVersion(state.key, forecast.run, end, entry.domain, level, entry.field);
        if (isIndex || entry.field === 'weather' || usesUpperSnow(entry.field) || forecast.archive || at < 0 ||
            version) return readFields({ ...request, end, version });
        const series = readFields({ ...request, end: undefined, version: undefined });
        return series ? elementFrame(forecast, at, entry.field, series) : null;
      },
    };
  }

  function layerAppearance(entry) {
    const color = entry.color?.value;
    return {
      opacity: entry.opacity.valueAsNumber / 100, contours: entry.contours, filled: entry.fillToggle?.checked ?? true,
      color: entry.contourColor ?? (color === EDITABLE_LAYER_COLORS[entry.kind] ? undefined : color),
      contourInterval: entry.contourInterval, fillSteps: entry.fillSteps, barbDensity: entry.density?.valueAsNumber,
      rainSnowMode: entry.rainSnowMode?.checked,
    };
  }

  function mapOverlay(entry) {
    return { kind: entry.kind, mapLayer: true, automatic, color: entry.color?.value,
      opacity: entry.enabled.checked ? entry.opacity.valueAsNumber / 100 : 0 };
  }

  function mapLayerView(entry, appearance, state, target, data, range) {
    const { forecast, position, isPeriod, request } = target;
    const level = request.level;
    const fields = isPeriod || request.end ? data : elementFrame(forecast, position, entry.field, data);
    const snowField = combinedSnowField(entry.field);
    const hasData = entry.field === 'wind' ? fields.u && fields.v
      : snowField ? fields.rain : fields[entry.field];
    if (!hasData) return null;
    const source = isPeriod ? forecast.rain_series : level ? forecast.levels[level] : forecast.layers;
    const time = isPeriod ? range.join('-') : state.end;
    const upper = state.upper;
    const usesUpperAir = entry.domain !== 'surface' || (usesUpperSnow(entry.field) && !fields.snowUnavailable);
    const interpolated = state.key !== 'gsm' && !isPeriod && usesUpperAir &&
      upper && !upper.frames.some(({ end }) => end === state.end);
    return {
      ...appearance, id: entry.id, kind: entry.kind, element: entry.field, level, grid: fields.grid ?? forecast.grid,
      frame: ['overlay', state.key, forecast.run, time, level, isPeriod ? source?.sha256 : request.version ?? source?.sha256,
        fields.snowUnavailable ? 'rain-only' : ''].join('/'),
      fields, hideMissing: true, interpolated,
    };
  }

  function captureMap(state) {
    const resolvers = layers.slice().reverse().flatMap((entry) => {
      if (entry.mapLayer) {
        const view = mapOverlay(entry);
        return [() => view];
      }
      if (!layerShown(entry)) return [];
      const { id, kind, field, domain, level } = entry;
      const layer = { id, kind, field, domain, level };
      const appearance = layerAppearance(entry);
      if (periodFields.includes(field)) {
        const startEnd = state.end === state.run
          ? state[domain]?.frames.find(({ end }) => end !== state.run)?.end : state.end;
        const target = startEnd ? layerTarget(layer, { ...state, end: startEnd }) : null;
        if (!target?.isPeriod) return [];
        const { forecast } = target;
        const loaded = entry.load?.forecast === forecast ? entry.load : null;
        const range = loaded?.range?.slice();
        let fixed = range && loaded.fields ? mapLayerView(layer, appearance, state, target, loaded.fields, range) : undefined;
        return [(at) => {
          if (at.end === at.run) return null;
          fixed ??= Promise.resolve(loaded?.period ?? loadPeriod(forecast, state.key, field)).then(async (period) => {
            const { start, end } = defaultRainPeriod(period.times, state.end);
            const selected = range ?? [start, end];
            const values = await period.total(...selected, new AbortController().signal);
            return mapLayerView(layer, appearance, state, target, { [field]: values }, selected);
          }).catch((error) => {
            fixed = undefined;
            throw error;
          });
          return fixed;
        }];
      }
      return [(at, signal) => {
        const frame = layerTarget(layer, at);
        if (!frame.request) return null;
        const makeView = (data) => mapLayerView(layer, appearance, at, frame, data);
        const ready = readFields(frame.request);
        return ready ? makeView(ready) :
          loadFields(frame.request, at.key, frame.isIndex ? signal : undefined).then(makeView);
      }];
    });
    return (end, signal, render) => {
      const at = { ...state, end };
      const views = [];
      const pending = [];
      for (const [index, resolver] of resolvers.entries()) {
        const result = resolver(at, signal);
        if (result instanceof Promise) pending.push(result.then((view) => { views[index] = view; }));
        else views[index] = result;
      }
      render(views.filter(Boolean), pending.length > 0, false);
      if (pending.length) {
        Promise.allSettled(pending).then((results) => {
          if (!signal.aborted) render(views.filter(Boolean), false, results.some(({ status }) => status === 'rejected'));
        });
      }
    };
  }

  function describe(entry, { level, interval, periodLabel, scale }) {
    const hours = interval ? '直前' + interval + '時間' : '';
    const prefix = hours ? hours + 'の' : '';
    if (entry.field === 'rain') return prefix + '降水量（mm）';
    if (entry.field === 'snow' || entry.field === 'snow_upper') return prefix + '降雪量（cm、推定）';
    if (entry.field === 'precipitation_phase') return (hours ? hours + 'に' : '') + '降水がある格子の推定';
    if (entry.field === 'weather') return '降水相を優先。降水がなければ全雲量' + OVERCAST_CLOUD_PERCENT + '％以上で曇り';
    if (entry.rainSnowMode?.checked) return '地上2 m · 雨雪判別モード（℃）';
    if (combinedSnowField(entry.field)) return prefix + '降水量（mm）・降雪量（cm、推定）';
    if (periodLabel) return periodLabel;
    if (entry.field === 'pw') return '地表〜300 hPa · 推定（mm）';
    if (entry.kind === 'pressure-stamps') return '高・低気圧の中心';
    if (entry.kind === 'barbs') return '短5・長10・旗50 kt';
    if (entry.field === 'wet_area') return 'T−Td < 3 ℃ · 露点に近いほど白';
    if (entry.field === 'omega') return 'Pa/s · 赤系は上昇（負）、青系は下降（正）';
    if (entry.contourSettings) {
      const step = (entry.contourInterval ?? entry.contourSettings.interval) + ' ' + entry.contourSettings.unit + '間隔';
      if (isHighlightedContour(entry.kind)) {
        return (entry.contourInterval ? step : highlightedContourLegend(entry.kind, level)) + '（太点線）';
      }
      if (entry.kind === 'pressure' || entry.field === 'height') return step;
      if (entry.field === 'upper_temperature') return '等温線 ' + step;
      if (entry.field === 'wind') return '等風速線 ' + step;
      return (surfaceMoistureInputs(entry.field) ? '地上2 m · ' : '') + '等値線 ' + step;
    }
    return scale?.unit ? '（' + scale.unit + '）' : '';
  }

  function prepare(state) {
    if (arrangeCoastline()) updateOrder();
    else updateSelector();
    const views = layers.map((entry) => {
      if (entry.mapLayer) return mapOverlay(entry);
      return resolve(entry, state);
    });
    const initialFrame = state && state.end === state.run;
    const visible = layers.flatMap((entry, i) => {
      if (entry.mapLayer || !layerShown(entry)) return [];
      const level = Number(entry.level) || undefined;
      const filled = entry.kind === 'raster' && (entry.fillToggle?.checked ?? true);
      const scale = filled ? elementScale(entry.field, level, entry.fillSteps, entry.rainSnowMode?.checked) : null;
      const forecast = state?.[entry.domain];
      const interval = forecast?.archive?.amountHours?.(state.end) ?? forecast?.interval;
      if (views[i] && !views[i].periodBounds && needsElapsedTime(entry.field) && interval > 0) {
        views[i].periodBounds = [Date.parse(state.end) - interval * 3600000, state.end];
      }
      const detail = describe(entry, { level, interval, scale, periodLabel: views[i]?.periodLabel });
      const status = entry.status.textContent || (initialFrame && needsElapsedTime(entry.field) ? 'FT0では描画なし' : '');
      return [{ entry, level, detail, status, scale }];
    });
    const key = JSON.stringify(visible.map(({ entry, level, detail, status, scale }) =>
      [entry.id, entry.displayName, level, detail, status, Boolean(scale), entry.fillSteps, entry.contourColor]));
    legend.hidden = !visible.length;
    legend.classList.toggle('dense-legend', visible.some(({ entry, scale }) => entry.field === 'wind' &&
      scale?.unit === 'm/s'));
    if (legendKey !== key) {
      legendKey = key;
      byId('overlay-legends-list').replaceChildren(...visible.map(({ entry, detail, status, scale }) => {
        const block = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = entry.displayName;
        block.append(title);
        if (detail) {
          const note = document.createElement('small');
          note.textContent = detail;
          if (entry.contourColor) {
            const line = document.createElement('i');
            line.className = 'legend-contour-line';
            line.style.backgroundColor = entry.contourColor;
            line.setAttribute('aria-hidden', 'true');
            note.prepend(line);
          }
          block.append(note);
        }
        if (status) {
          const note = document.createElement('small');
          note.textContent = status;
          block.append(note);
        }
        if (scale?.labels) {
          const categories = document.createElement('ul');
          categories.className = 'phase-legend';
          scale.labels.forEach((label, index) => {
            const item = document.createElement('li');
            const swatch = document.createElement('i');
            swatch.style.backgroundColor = scale.colors[index];
            swatch.setAttribute('aria-hidden', 'true');
            item.append(swatch, label);
            categories.append(item);
          });
          block.append(categories);
        } else if (scale) {
          const addScale = (palette, title) => {
            if (title) {
              const label = document.createElement('small');
              label.textContent = title;
              block.append(label);
            }
            const bar = document.createElement('div');
            const ticks = document.createElement('div');
            bar.className = 'legend-bar';
            ticks.className = 'legend-ticks';
            block.append(bar, ticks);
            renderScale(palette, bar, ticks, entry.field.endsWith('vorticity'));
          };
          block.classList.toggle('gradient-legend', Boolean(scale.gradientTicks));
          const snowField = combinedSnowField(entry.field);
          addScale(scale, snowField ? '降水量（mm）' : '');
          if (snowField) addScale(elementScale(snowField), '降雪量（cm、推定）');
        }
        return block;
      }));
    }
    return views.filter(Boolean).reverse();
  }

  function activeLayerNames() {
    return layers.filter((entry) => !entry.mapLayer && layerShown(entry)).map((entry) =>
      entry.domain === 'upper' ? entry.level + ' hPa ' + entry.name : entry.name);
  }

  // Keep selections stable while frames load or a layer has no value at FT0.
  // Different drawing styles of the same field share one reading.
  function valueChoices() {
    const choices = new Map();
    for (const entry of layers) {
      if (entry.mapLayer || !layerShown(entry)) continue;
      const element = entry.field;
      const level = Number(entry.level) || undefined;
      const key = level ? element + ':' + level : element;
      if (choices.has(key)) continue;
      const name = ELEMENTS[element].name;
      const label = level ? level + ' hPa ' + name
        : element.startsWith('surface_') ? '地上' + name
        : SHOWALTER_LEVELS[element] ? 'SSI（' + SHOWALTER_LEVELS[element].join('–') + ' hPa）'
        : hoverLayerNames[element] ?? name;
      choices.set(key, { key, label, element, level });
    }
    return [...choices.values()];
  }

  updateOrder();
  return { prepare, captureMap, prefetchRequests, presetRequests, isWaiting, isLoadingPeriod, clearLayers, replaceOverlays, matchesPreset,
    activeLayerNames, valueChoices, hasWeatherLayers: () => layers.some((entry) => !entry.mapLayer) };
}
