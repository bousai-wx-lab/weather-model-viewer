import { ELEMENTS, INDEX_PARCELS, PARCEL_PRESSURES, ISOTACH_INTERVAL, ISOTACH_LEVELS, defaultRainPeriod, elementFrame, elementScale, isForecastTime, loadRainSeries, needsElapsedTime, totalPrecipitation } from './layers.js?v=rain-snow-palette';
import {
  COLD_ISOTHERM_LEVELS, coldIsothermLegend, heightContourInterval, ISOBAR_INTERVAL, TEMPERATURE_INTERVAL, THETA_E_INTERVAL,
  JET_AXIS_MIN_KNOTS, WIND_PARTICLE_COLOR,
} from './overlays.js?v=point-profile';

const byId = (id) => document.getElementById(id);
const cloudLevelFields = ['cloud_high', 'cloud_mid', 'cloud_low'];
const thetaLevels = [850, 900, 925, 950, 975, 1000];
const quickThetaLevels = [850, 925, 950];
const vorticityFields = ['vorticity', 'curvature_vorticity', 'shear_vorticity'];
const upperFields = [
  'theta_e', 'height', 'upper_temperature', 'upper_humidity', 'wet_area', 'omega', ...vorticityFields,
];
const filled = (field) => ({ field, name: ELEMENTS[field].name, kind: 'raster' });
const surfacePriorityOptions = [
  ...['rain', 'cloud_total', ...cloudLevelFields].map((field) => ({ ...filled(field), allowOverPrimary: true })),
  { field: 'pressure', name: 'L・Hスタンプのみ', kind: 'pressure-stamps', allowOverPrimary: true },
  { field: 'pressure', name: '等圧線＋L・Hスタンプ', kind: 'pressure', allowOverPrimary: true },
];
const windOptions = [
  { field: 'wind', name: '風速', kind: 'raster' },
  { field: 'wind', name: '風の矢羽根', kind: 'barbs' },
  { field: 'wind', name: '風のアニメーション', kind: 'animation' },
  { field: 'wind', name: '流線', kind: 'streamlines' },
];
const options = {
  surface: [
    ...surfacePriorityOptions,
    { ...filled('rain_total'), allowOverPrimary: true },
    ...['temperature', 'snow', 'humidity', 'shortwave'].map(filled),
    ...windOptions,
  ],
  indices: [
    ...['cape', 'lcl', 'lfc', 'el'].map((field) => ({ field, name: field.toUpperCase(), kind: 'raster', parcel: true })),
    filled('ssi'), filled('pw'),
  ],
  upper: [
    ...upperFields.map(filled),
    { field: 'height', name: '等高度線', kind: 'height' },
    { field: 'upper_temperature', name: '等温線', kind: 'thermal' },
    { field: 'upper_temperature', name: '寒気の等温線', kind: 'cold-isotherms' },
    { field: 'theta_e', name: '相当温位線', kind: 'thermal' },
    { field: 'wind', name: '強風軸', kind: 'jet-axis' },
    ...windOptions,
  ],
};

const layerChoice = (domain, field, kind = 'raster') =>
  options[domain].find((option) => option.field === field && option.kind === kind);
const upperChoice = (field, kind) => layerChoice('upper', field, kind);

export const WEATHER_PRESETS = {
  'surface-precipitation': {
    description: '等圧線と高・低気圧を主表示に、降水＆降雪、全雲量、850 hPaの寒気、地上風を重ねます。',
    primary: { domain: 'surface', field: 'pressure', name: ELEMENTS.pressure.name },
    overlays: [
      {
        domain: 'surface',
        choice: { ...layerChoice('surface', 'wind', 'animation'), initialOpacity: 100, initialWindColor: '#fdff2e' },
      },
      { domain: 'upper', level: 850, choice: upperChoice('upper_temperature', 'cold-isotherms') },
      { domain: 'surface', choice: { ...filled('rain_snow'), initialOpacity: 70 } },
      { domain: 'surface', choice: { ...layerChoice('surface', 'cloud_total'), initialOpacity: 90 } },
    ],
  },
  'warm-moist-flow': {
    description: '850 hPaの相当温位に、同じ気圧面の風と寒気の等温線、地上の高・低気圧を重ねます。',
    primary: { domain: 'upper', level: 850, field: 'theta_e', name: ELEMENTS.theta_e.name },
    overlays: [
      { domain: 'surface', choice: layerChoice('surface', 'pressure', 'pressure-stamps') },
      { domain: 'upper', level: 850, choice: upperChoice('upper_temperature', 'cold-isotherms') },
      { domain: 'upper', level: 850, choice: upperChoice('wind', 'animation') },
    ],
  },
};
const quickSections = [
  { id: 'quick-surface', domain: 'surface', shortcuts: surfacePriorityOptions
    .filter(({ field }) => !cloudLevelFields.includes(field))
    .map((choice) => ({ choice, label: choice.kind === 'pressure' ? '等圧線' : choice.name })) },
  { id: 'quick-upper', domain: 'upper', showPressure: true, shortcuts: [
    { choice: upperChoice('vorticity'), level: 500, label: '渦度' },
    { choice: upperChoice('height', 'height'), level: 500 },
    { choice: upperChoice('omega'), level: 700, label: '鉛直流' },
  ] },
  { id: 'quick-theta', domain: 'upper', shortcuts: quickThetaLevels
    .map((level) => ({ choice: upperChoice('theta_e'), level, label: level + ' hPa' })) },
  { id: 'quick-isotach', domain: 'upper', shortcuts: ISOTACH_LEVELS
    .map((level) => ({ choice: upperChoice('wind'), level, label: level + ' hPa' })) },
  { id: 'quick-jet', domain: 'upper', shortcuts: ISOTACH_LEVELS
    .map((level) => ({ choice: upperChoice('wind', 'jet-axis'), level, label: level + ' hPa' })) },
  { id: 'quick-cold', domain: 'upper', shortcuts: COLD_ISOTHERM_LEVELS
    .map((level) => ({ choice: upperChoice('upper_temperature', 'cold-isotherms'), level, label: level + ' hPa' })) },
];

function available({ field, kind }, level, modelKey, forecast) {
  if (kind === 'cold-isotherms') return COLD_ISOTHERM_LEVELS.includes(level);
  if (kind === 'jet-axis') return ISOTACH_LEVELS.includes(level);
  if (['theta_e', 'upper_humidity', 'wet_area'].includes(field) && level < 300) return false;
  if (field.endsWith('vorticity') && level !== 500) return false;
  if (field === 'shortwave' && modelKey !== 'msm') return false;
  return !(field.startsWith('cloud_') || field === 'shortwave') || forecast?.layers?.revision >= 3;
}

function allowOverPrimary(entry, level) {
  return entry.allowOverPrimary || (entry.field === 'theta_e' && thetaLevels.includes(level)) ||
    vorticityFields.includes(entry.field) || entry.field === 'wet_area' || (entry.field === 'omega' && level === 700);
}

function layerName(entry, level) {
  if (entry.domain === 'indices') return '指数 · ' + entry.name;
  return entry.domain === 'surface' ? 'Surface · ' + entry.name : level + ' hPa · ' + entry.name;
}

export function createLayerStack({ repaint, current, formatTime, renderScale, readFields, loadFields }) {
  const dialog = byId('overlay-picker');
  const domain = byId('overlay-domain');
  const levelSelect = byId('overlay-level');
  const fieldSelect = byId('overlay-field');
  const parcelSelect = byId('overlay-parcel');
  const add = byId('overlay-add');
  const commit = byId('overlay-confirm');
  const quick = byId('overlay-quick');
  const quickPanel = byId('overlay-quick-panel');
  const legend = byId('overlay-legends');
  const settings = byId('overlay-settings');
  const jump = byId('overlay-settings-jump');
  const list = byId('weather-layers');
  const panel = byId('controls');
  const primaryRow = byId('primary-weather-layer');
  const primary = { row: primaryRow, kind: 'primary',
    up: primaryRow.querySelector('.overlay-up'), down: primaryRow.querySelector('.overlay-down') };
  const coastRow = byId('coast-weather-layer');
  const coast = { row: coastRow, kind: 'coastline', enabled: coastRow.querySelector('.overlay-enabled'),
    opacity: byId('coast-opacity'), up: coastRow.querySelector('.overlay-up'), down: coastRow.querySelector('.overlay-down') };
  const layers = [coast, primary];
  let automatic = true;
  bindOrder(primary);
  bindOrder(coast);
  coast.enabled.addEventListener('change', repaint);
  coast.opacity.addEventListener('input', () => {
    coastRow.querySelector('output').value = coast.opacity.value + '%';
    repaint();
  });
  let sequence = 0;
  let choices = [];
  let legendKey = '';
  let drag;
  const resetOrder = coastRow.querySelector('.coast-order-reset');
  resetOrder.addEventListener('click', () => {
    automatic = true;
    updateOrder();
    repaint();
  });
  const quickButtons = quickSections.flatMap(({ id, domain: domainName, showPressure, shortcuts }) => shortcuts.map((shortcut) => {
    const { choice, label } = shortcut;
    const levelValue = shortcut.level?.toString();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label ?? choice.name;
    if (showPressure) {
      const pressure = document.createElement('span');
      pressure.className = 'quick-pressure';
      pressure.textContent = shortcut.level + ' hPa';
      button.prepend(pressure, ' ');
    }
    button.setAttribute('aria-label', layerName({ ...choice, domain: domainName }, shortcut.level));
    function existing() {
      return layers.find((entry) => equivalent(entry, domainName, choice, levelValue));
    }
    button.addEventListener('click', () => {
      const entry = existing();
      if (!entry) addLayer(domainName, choice, levelValue);
      else {
        entry.enabled.checked = !entry.enabled.checked;
        entry.enabled.dispatchEvent(new Event('change'));
      }
    });
    byId(id).append(button);
    return { ...shortcut, button, existing };
  }));

  function selectedLevel() {
    if (domain.value !== 'upper') return undefined;
    return levelSelect.value === 'current' ? current()?.level : Number(levelSelect.value);
  }

  function equivalent(entry, domainName, choice, levelValue) {
    return entry.domain === domainName && entry.kind === choice.kind && entry.field === choice.field &&
      entry.level === levelValue;
  }

  function unavailable({ field }, domainName, level, state) {
    const forecast = state?.[domainName];
    if (domainName === 'indices') {
      if (!forecast) return '同じ初期値の地上・高層データなし';
      const pressure = field.match(/_p(\d+)$/)?.[1];
      if (pressure && !forecast.levels?.[pressure]) return pressure + ' hPa はこの初期値で配信されていません。';
      return field === 'pw' ? forecast.surface.archive?.pwReason ?? '' : '';
    }
    return forecast?.archive?.reason(level, field) ?? '';
  }

  function setAvailable() {
    const state = current();
    add.disabled = !state;
    quick.disabled = !state;
    for (const { button, choice, level, existing } of quickButtons) {
      const pressed = existing()?.enabled.checked ?? false;
      const reason = unavailable(choice, level ? 'upper' : 'surface', level, state);
      const supported = state && !reason && (!level || state.levels.includes(level)) && available(choice, level, state.key, state.surface);
      button.setAttribute('aria-pressed', String(pressed));
      button.disabled = !pressed && !supported;
      const label = (button.dataset.availableLabel ??= button.textContent);
      const text = reason && level && !state.levels.includes(level) ? label + '（配信なし）' : label;
      if (button.textContent !== text) button.textContent = text;
      button.title = reason || (supported ? '' : 'このモデル・気圧面では配信なし');
    }
  }

  function pickerChoice() {
    if (fieldSelect.selectedIndex < 0) return null;
    const choice = choices[Number(fieldSelect.value)];
    return choice?.parcel ? filled(choice.field + '_' + parcelSelect.value) : choice;
  }

  function updatePickerSelection() {
    const state = current();
    const choice = pickerChoice();
    const levelValue = domain.value === 'upper' ? levelSelect.value : undefined;
    const requiresParcel = choices[Number(fieldSelect.value)]?.parcel && fieldSelect.selectedIndex >= 0;
    byId('overlay-parcel-control').hidden = !requiresParcel;
    const reason = choice && unavailable(choice, domain.value, selectedLevel(), state);
    const duplicate = choice && layers.some((layer) => equivalent(layer, domain.value, choice, levelValue));
    commit.disabled = !choice || Boolean(reason) || duplicate || (domain.value === 'upper' && !selectedLevel());
    const notice = byId('overlay-archive-notice');
    const missing = domain.value === 'upper' && state?.missingLevels?.length
      ? state.missingLevels.join('・') + ' hPa はこの初期値で配信されていません。' : '';
    const message = reason || (duplicate ? 'このレイヤーは追加済みです。' : missing);
    notice.textContent = message;
    notice.hidden = !message;
  }

  function updatePicker() {
    const state = current();
    const level = selectedLevel();
    const previous = fieldSelect.selectedOptions[0]?.textContent;
    const levelValue = domain.value === 'upper' ? levelSelect.value : undefined;
    byId('overlay-level-control').hidden = domain.value !== 'upper';
    if (domain.value === 'indices') {
      const previousParcel = parcelSelect.value;
      const parcels = [
        ...Object.entries(INDEX_PARCELS).map(([value, text]) => new Option(text, value)),
        ...PARCEL_PRESSURES.filter((p) => state?.indices?.levels?.[p]).map((p) => new Option(p + ' hPa', 'p' + p)),
      ];
      parcelSelect.replaceChildren(...parcels);
      parcelSelect.value = parcels.some((option) => option.value === previousParcel) ? previousParcel : 'sfc';
    }
    choices = options[domain.value].filter((entry) => available(entry, level, state?.key, state?.surface));
    fieldSelect.replaceChildren(...choices.map((entry, index) => {
      const reason = unavailable(entry, domain.value, level, state);
      const option = new Option(entry.name + (reason ? '（配信なし）' : ''), String(index));
      option.title = reason;
      option.disabled = Boolean(reason) || layers.some((added) => equivalent(added, domain.value, entry, levelValue));
      return option;
    }));
    const selected = Array.from(fieldSelect.options).find((option) => !option.disabled && option.text === previous)
      ?? Array.from(fieldSelect.options).find((option) => !option.disabled);
    fieldSelect.selectedIndex = selected?.index ?? -1;
    updatePickerSelection();
  }

  function openPicker() {
    const state = current();
    if (!state) return;
    domain.value = state.domain;
    const levels = state.levels;
    const choices = [...levels, ...state.missingLevels].sort((a, b) => b - a).map((value) => {
      const missing = !levels.includes(value);
      const option = new Option(value + ' hPa' + (missing ? ' ・ 配信なし' : ''), value);
      option.disabled = missing;
      return option;
    });
    if (state.domain === 'upper') choices.unshift(new Option('主表示の気圧面に連動', 'current'));
    levelSelect.replaceChildren(...choices);
    levelSelect.value = state.domain === 'upper' ? 'current' : String(state.level ?? 500);
    updatePicker();
    dialog.showModal();
    domain.focus();
  }

  function arrangeCoastline(state) {
    if (!automatic) return false;
    const lines = [];
    const fills = [];
    for (const layer of layers) {
      if (layer === coast) continue;
      const lineOnly = layer === primary ? state?.element === 'pressure' : layer.kind !== 'raster';
      (lineOnly ? lines : fills).push(layer);
    }
    const next = [...lines, coast, ...fills];
    if (next.every((entry, index) => entry === layers[index])) return false;
    layers.splice(0, layers.length, ...next);
    return true;
  }

  function updateOrder() {
    cancelDrag();
    arrangeCoastline(current());
    settings.hidden = jump.hidden = false;
    resetOrder.disabled = automatic;
    for (const [index, entry] of layers.entries()) {
      if (list.children[index] !== entry.row) list.insertBefore(entry.row, list.children[index] ?? null);
      entry.up.disabled = index === 0;
      entry.down.disabled = index === layers.length - 1;
    }
    byId('overlay-empty').hidden = layers.length > 2;
    setAvailable();
  }

  function replaceOverlays(overlays) {
    automatic = true;
    const previous = layers.splice(0, layers.length, coast, primary);
    for (const layer of previous) {
      if (layer === primary || layer === coast) continue;
      layer.load?.controller?.abort();
      layer.row.remove();
    }
    for (const { domain, choice, level } of overlays.slice().reverse()) {
      layers.unshift(createEntry(domain, choice, level?.toString()));
    }
    updateOrder();
  }

  function reset() {
    coast.enabled.checked = coast.enabled.defaultChecked;
    coast.opacity.value = coast.opacity.defaultValue;
    coastRow.querySelector('output').value = coast.opacity.value + '%';
    coastRow.querySelector('details').open = false;
    replaceOverlays([]);
    quickPanel.hidden = true;
    quick.setAttribute('aria-expanded', 'false');
    legend.open = false;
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
    repaint();
    return entry;
  }

  function createEntry(domainName, choice, levelValue) {
    const id = 'weather-overlay-' + ++sequence;
    const row = byId('overlay-row-template').content.firstElementChild.cloneNode(true);
    const find = (selector) => row.querySelector(selector);
    const enabled = find('.overlay-enabled');
    const opacity = find('.overlay-opacity');
    const opacityValue = find('output');
    const spacing = find('select');
    const color = find('.overlay-wind-color');
    const up = find('.overlay-up');
    const down = find('.overlay-down');
    const remove = find('.overlay-remove');
    const status = find('.overlay-status');
    const nameLabel = find('strong');
    const scope = find('small');
    const entry = {
      ...choice, domain: domainName, level: levelValue, id, row, enabled, opacity, spacing, color, status, scope, up, down,
    };
    row.dataset.domain = domainName;
    nameLabel.textContent = choice.kind === 'pressure' ? '等圧線＋L/H' : choice.name;
    nameLabel.title = choice.name;
    find('summary').setAttribute('aria-label', choice.name + 'の設定');
    enabled.checked = true;
    opacity.value = choice.initialOpacity ?? (choice.field === 'rain' ? 70 : choice.kind === 'raster' ? 55 : 90);
    opacityValue.value = opacity.value + '%';
    opacity.id = id + '-opacity';
    opacityValue.setAttribute('for', opacity.id);
    find('.overlay-opacity-label').htmlFor = opacity.id;
    spacing.parentElement.hidden = choice.kind !== 'barbs';
    if (choice.field === 'rain_total') {
      entry.rainStart = find('.overlay-rain-start');
      entry.rainEnd = find('.overlay-rain-end');
      find('.overlay-rain-period').hidden = false;
      for (const control of [entry.rainStart, entry.rainEnd]) {
        control.addEventListener('change', () => {
          const start = Number(entry.rainStart.value);
          setRainPeriod(entry, start, Math.max(start + 1, Number(entry.rainEnd.value)));
          repaint();
        });
      }
    }
    if (choice.kind === 'animation') {
      entry.windColors = new Map();
      color.parentElement.hidden = false;
      color.addEventListener('input', () => {
        entry.windColors.set(entry.colorLevel, color.value);
        repaint();
      });
    }
    opacity.addEventListener('input', () => {
      opacityValue.value = opacity.value + '%';
      repaint();
    });
    enabled.addEventListener('change', () => {
      if (entry.load?.failed) entry.load = null;
      repaint();
    });
    spacing.addEventListener('change', repaint);
    bindOrder(entry);
    remove.addEventListener('click', () => {
      entry.load?.controller?.abort();
      layers.splice(layers.indexOf(entry), 1);
      row.remove();
      updateOrder();
      add.focus();
      repaint();
    });
    return entry;
  }

  function setStatus(entry, text) {
    entry.status.hidden = !text;
    if (entry.status.textContent !== text) entry.status.textContent = text;
    if (entry.rainStart) entry.rainStart.disabled = entry.rainEnd.disabled = Boolean(text) || !entry.load?.series;
  }

  function setRainPeriod(entry, start, end) {
    const { series, forecast } = entry.load;
    entry.rainEnd.replaceChildren(...series.times.slice(start + 1).map((time, i) => new Option(formatTime(time), start + 1 + i)));
    entry.rainEnd.value = String(end);
    entry.load.range = [start, end];
    entry.load.fields = { rain_total: totalPrecipitation(series, start, end) };
    const hours = (end - start) * forecast.interval;
    entry.load.periodLabel = formatTime(series.times[start]) + '〜' + formatTime(series.times[end]) +
      ' JST · ' + hours + '時間積算（mm）';
  }

  function layerLevel(entry, state) {
    return entry.level === 'current' ? state?.level : Number(entry.level) || undefined;
  }

  function layerTarget(entry, state, forecastFor, level) {
    if (!entry.enabled.checked || !state || entry.opacity.valueAsNumber === 0) return { reason: '' };
    if (state.end === state.run && needsElapsedTime(entry.field)) return { reason: '' };
    if (entry.domain === 'upper' && !level) return { reason: '主表示でUpperを選ぶと表示します' };
    const partOfCombined = state.element === 'rain_snow' && ['rain', 'snow'].includes(entry.field);
    const duplicate = entry.field === state.element && !allowOverPrimary(entry, level);
    if (entry.kind === 'raster' && entry.domain === state.domain &&
        level === state.level && (duplicate || partOfCombined)) return { reason: '主表示に表示中' };
    const forecast = forecastFor(entry.domain, state.run);
    if (!forecast) return { reason: '同じ初期値のデータなし' };
    const reason = unavailable(entry, entry.domain, level, state);
    if (reason) return { reason };
    if ((level && !forecast.levels?.[level]) || !available(entry, level, state.key, forecast)) {
      return { reason: 'このモデル・気圧面では配信なし' };
    }
    const isPeriod = entry.field === 'rain_total';
    const isIndex = entry.domain === 'indices';
    const position = forecast.frames.findIndex((frame) => frame.end === state.end);
    if (isPeriod && !forecast.rain_series) return { reason: '同じ初期値のデータなし' };
    if (!isPeriod && !isForecastTime(forecast, state.key, state.end)) return { reason: '同じ対象時刻のデータなし' };
    const end = !isPeriod && (isIndex || forecast.archive || position < 0) ? state.end : undefined;
    return { forecast, isPeriod, isIndex, position, request: { model: forecast, element: entry.field, level, end, domain: entry.domain } };
  }

  function prefetchRequests(state, forecastFor) {
    const requests = [];
    for (const entry of layers) {
      if (entry === primary || entry === coast || entry.domain === 'indices') continue;
      const { request, isPeriod } = layerTarget(entry, state, forecastFor, layerLevel(entry, state));
      if (!request || isPeriod || readFields(request)) continue;
      if (requests.some(({ model, element, level }) =>
        model === request.model && element === request.element && level === request.level)) continue;
      requests.push(request);
      if (requests.length === 4) break;
    }
    return requests;
  }

  function resolve(entry, state, forecastFor) {
    const level = layerLevel(entry, state);
    const name = layerName(entry, level ?? '—');
    const scope = entry.domain === 'indices' ? '指数' : entry.domain === 'surface' ? 'Surface'
      : entry.level === 'current' ? (level ? level + ' hPa · 主表示に連動' : 'Upper · 主表示に連動')
      : level + ' hPa';
    if (entry.scope.textContent !== scope) {
      entry.scope.textContent = scope;
      entry.scope.title = scope;
      if (entry.windColors) {
        entry.colorLevel = level;
        entry.color.value = entry.windColors.get(level) ?? entry.initialWindColor ?? WIND_PARTICLE_COLOR;
        entry.color.setAttribute('aria-label', name + 'の色');
      }
      for (const [control, action] of [
        [entry.enabled, '表示'], [entry.opacity, '濃さ'], [entry.up, '前面に移動'], [entry.down, '背面に移動'],
        [entry.row.querySelector('.overlay-remove'), '削除'],
      ]) control.setAttribute('aria-label', name + ' ' + action);
    }
    entry.displayName = name;
    entry.interval = undefined;
    const { forecast, isPeriod, isIndex, position, request, reason } = layerTarget(entry, state, forecastFor, level);
    if (!forecast) {
      if (entry.load?.controller && !entry.load.fields) {
        entry.load.controller.abort();
        entry.load = null;
      }
      setStatus(entry, reason);
      return null;
    }
    entry.interval = forecast.interval;
    const source = isPeriod ? forecast.rain_series :
      level ? forecast.levels[level] : forecast.layers;
    const archiveEnd = request.end;
    if (entry.load?.forecast !== forecast || entry.load?.level !== level || entry.load?.archiveEnd !== archiveEnd) {
      entry.load?.controller?.abort();
      const fields = isPeriod ? null : readFields(request);
      const controller = isIndex && !fields ? new AbortController() : null;
      const pending = { forecast, level, archiveEnd, controller, fields };
      entry.load = pending;
      if (!fields) {
        const loading = isPeriod
          ? (forecast.archive ? forecast.archive.rainSeries() : loadRainSeries(forecast, state.key))
          : loadFields(request, state.key, controller?.signal);
        loading.then((data) => {
          if (entry.load !== pending || !entry.row.isConnected) return;
          if (isPeriod) {
            pending.series = data;
            const { start, end } = defaultRainPeriod(data.times, forecast.interval, state.end);
            entry.rainStart.replaceChildren(...data.times.slice(0, -1).map((time, i) => new Option(formatTime(time), i)));
            entry.rainStart.value = String(start);
            setRainPeriod(entry, start, end);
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
    if (!entry.load.fields) {
      setStatus(entry, entry.load.failed || '読み込み中');
      return null;
    }
    const fields = isPeriod || archiveEnd ? entry.load.fields :
      elementFrame(forecast, position, entry.field, entry.load.fields);
    setStatus(entry, '');
    const interpolated = state.key === 'msm' && entry.domain !== 'surface' &&
      (Date.parse(state.end) - Date.parse(state.run)) % 10_800_000 !== 0;
    const time = isPeriod ? entry.load.range.join('-') : state.end;
    return {
      id: entry.id, kind: entry.kind, element: entry.field, opacity: entry.opacity.valueAsNumber / 100,
      windColor: entry.windColors ? entry.color.value : undefined,
      spacing: Number(entry.spacing.value), level, grid: fields.grid ?? forecast.grid,
      frame: ['overlay', state.key, forecast.run, time, level, source?.sha256].join('/'),
      fields, hideMissing: true, interpolated,
    };
  }

  function describe(entry, view, scale) {
    if (!view) return entry.status.textContent;
    if (entry.field === 'rain') return '直前' + entry.interval + '時間の降水量（mm）';
    if (entry.field === 'rain_snow') return '直前' + entry.interval + '時間の降水量（mm）・降雪量（cm、推定）';
    if (entry.field === 'rain_total') return entry.load.periodLabel;
    if (entry.field === 'pw') return '地表〜300 hPa · 推定（mm）';
    if (entry.kind === 'pressure') return ISOBAR_INTERVAL + ' hPa間隔';
    if (entry.kind === 'pressure-stamps') return '高・低気圧の中心';
    if (entry.kind === 'height') return heightContourInterval(view.level) + ' m間隔';
    if (entry.kind === 'barbs') return '短5・長10・旗50 kt';
    if (entry.kind === 'cold-isotherms') return coldIsothermLegend(view.level) + '（太点線）';
    if (entry.kind === 'jet-axis') return JET_AXIS_MIN_KNOTS + ' ktを目安に強風帯の芯を推定 · 矢印は下流向き';
    if (entry.field === 'wind' && entry.kind === 'raster' && ISOTACH_LEVELS.includes(view.level)) {
      return '等風速線 ' + ISOTACH_INTERVAL + ' kt間隔';
    }
    if (entry.field === 'wet_area') return 'T−Td < 3 ℃ · 露点に近いほど白';
    if (entry.field === 'omega') return 'Pa/s · 負が上昇、正が下降';
    if (entry.kind === 'thermal') {
      return entry.field === 'theta_e' ? THETA_E_INTERVAL + ' K間隔' : TEMPERATURE_INTERVAL + ' ℃間隔';
    }
    return scale?.unit ? '（' + scale.unit + '）' : '';
  }

  function prepare(state, forecastFor) {
    if (arrangeCoastline(state)) updateOrder();
    else setAvailable();
    const primaryName = state ? layerName({ domain: state.domain, name: ELEMENTS[state.element].name }, state.level) : '';
    const label = primaryRow.querySelector('small');
    if (label.textContent !== primaryName) label.textContent = label.title = primaryName;
    const views = layers.map((entry) => {
      if (entry === primary) return { kind: 'primary' };
      if (entry === coast) return { kind: coast.kind, automatic, opacity: coast.enabled.checked ? coast.opacity.valueAsNumber / 100 : 0 };
      return resolve(entry, state, forecastFor);
    });
    const visible = layers.flatMap((entry, i) => {
      if (entry === primary || entry === coast) return [];
      if (!entry.enabled.checked || entry.opacity.valueAsNumber === 0) return [];
      const view = views[i];
      const scale = view && entry.kind === 'raster' ? elementScale(entry.field, view.level) : null;
      return [{ entry, view, detail: describe(entry, view, scale), scale }];
    });
    const key = JSON.stringify(visible.map(({ entry, view, detail }) => [entry.id, entry.displayName, view?.level, detail]));
    legend.hidden = !visible.length;
    if (legendKey !== key) {
      legendKey = key;
      byId('overlay-legends-list').replaceChildren(...visible.map(({ entry, detail, scale }) => {
        const block = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = entry.displayName;
        block.append(title);
        if (detail) {
          const note = document.createElement('small');
          note.textContent = detail;
          block.append(note);
        }
        if (scale) {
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
          addScale(scale, entry.field === 'rain_snow' ? '降水量（mm）' : '');
          if (entry.field === 'rain_snow') addScale(elementScale('snow'), '降雪量（cm、推定）');
        }
        return block;
      }));
    }
    return views.filter(Boolean).reverse();
  }

  add.addEventListener('click', openPicker);
  jump.addEventListener('click', () => {
    settings.scrollIntoView({ block: 'start' });
    byId('overlay-settings-heading').focus({ preventScroll: true });
  });
  quick.addEventListener('click', () => {
    quickPanel.hidden = !quickPanel.hidden;
    quick.setAttribute('aria-expanded', String(!quickPanel.hidden));
  });
  byId('overlay-cancel').addEventListener('click', () => dialog.close());
  domain.addEventListener('change', updatePicker);
  levelSelect.addEventListener('change', updatePicker);
  fieldSelect.addEventListener('change', updatePickerSelection);
  parcelSelect.addEventListener('change', updatePickerSelection);
  commit.addEventListener('click', () => {
    const choice = pickerChoice();
    if (!choice || commit.disabled) return;
    const entry = addLayer(domain.value, choice, domain.value === 'upper' ? levelSelect.value : undefined);
    dialog.close();
    entry?.enabled.focus();
  });
  updateOrder();
  return { prepare, prefetchRequests, reset, replaceOverlays };
}
