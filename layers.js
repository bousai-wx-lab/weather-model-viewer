export const MISSING = -32768;
export const NO_CONVECTION_LEVEL = -32766;
export const OUTSIDE_INDEX_DOMAIN = -32765;
export const PRECIPITATION_PHASE = { NONE: 0, RAIN: 1, SLEET: 2, SNOW: 3, FREEZING_LOW: 4, FREEZING_HIGH: 5, ICE_PELLETS: 6 };
export const WEATHER_CLOUD_FIELDS = ['cloud_total', 'cloud_high', 'cloud_mid', 'cloud_low'];
export const OVERCAST_CLOUD_PERCENT = 80;
const SKY_WEATHER = { SUNNY: 7, THIN_CLOUD: 8, CLOUDY: 9 };
// A warm grid cell is outside the snow palette, but its inputs need not be missing.
const NO_SNOW = -32767;
export const KNOTS_PER_MPS = 3600 / 1852;
export const ISOTACH_LEVELS = [300, 250];
export const ISOTACH_INTERVAL = 20;
const UPPER_WIND_SCALE = {
  unit: 'kt',
  colors: ['#b9e4cf', '#79ca9d', '#49b478', '#249456', '#107b4b', '#00432f'],
  limits: [40, 60, 80, 100, 120, 140],
};
const CLOUD_PALETTE = {
  unit: '%', scale: 1, digits: 0,
  colors: ['#263c52', '#3e5870', '#526c88', '#6887a1', '#86a0b8', '#a8bdcc', '#cad7de', '#edf1ed', '#fffef6'],
  limits: [0, 10, 20, 35, 50, 65, 80, 90, 100],
};

// Weather Chart Analysis Master: colors of the 850 hPa equivalent potential temperature scale.
const THETA_E_STOPS = [260, 280, 300, 315, 330, 350, 370];
const THETA_E_COLORS = ['#173f8a', '#3485d4', '#7acbef', '#eef4d3', '#ffd166', '#ef7046', '#991b1b'];

// Match the Master's isotherm colors at each supported pressure level.
const COLD_ISOTHERM_COLORS = ['#4c1d95', '#7460cb', '#558ee0', '#74b9ef', '#a0d8fa'];
const WARM_AND_COLD_ISOTHERM_COLORS = [
  '#173f8a', '#2c64b7', '#3485d4', '#7acbef', '#b8b8b8', '#f4d35e', '#f89c3c', '#e63946', '#991b1b',
];
const STRATOSPHERIC_ISOTHERMS = {
  colors: ['#4c1d95', '#a0d8fa'],
  limits: [-66, -42],
  gradientTicks: [-66, -60, -54, -48, -42],
};
const MASTER_TEMPERATURE_SCALES = {
  200: STRATOSPHERIC_ISOTHERMS,
  250: STRATOSPHERIC_ISOTHERMS,
  300: { colors: COLD_ISOTHERM_COLORS, limits: [-51, -45, -39, -33, -27], nearest: true },
  400: { colors: COLD_ISOTHERM_COLORS, limits: [-39, -33, -27, -21, -15], nearest: true },
  500: {
    colors: ['#4c1d95', '#5932a4', '#6847b3', '#6d5dc4', '#6071ce', '#5485d7', '#5799df', '#6aafe8', '#85c5f1', '#a0d8fa'],
    limits: [-30, -27, -24, -21, -18, -15, -12, -9, -6, -3],
    nearest: true,
  },
  700: {
    colors: WARM_AND_COLD_ISOTHERM_COLORS,
    limits: [-36, -27, -18, -9, 0, 3.75, 7.5, 11.25, 15],
    gradientTicks: [-36, -27, -18, -9, 0, 6, 15],
  },
  850: {
    colors: WARM_AND_COLD_ISOTHERM_COLORS,
    limits: [-24, -18, -12, -6, 0, 6, 12, 18, 24],
    gradientTicks: [-24, -18, -12, -6, 0, 6, 12, 18, 24],
  },
};

export const ELEMENTS = {
  rain: {
    name: '降水量', unit: 'mm', accumulated: true,
    colors: ['#7565b1', '#525dd0', '#337cd6', '#15a3ce', '#34c997', '#eed369', '#f18d52', '#e74d72'],
    limits: [0.1, 1, 2, 5, 10, 20, 30, 50],
  },
  temperature: {
    name: '地上気温', unit: '℃', detail: '地上2 m',
    colors: ['#6f4fa2', '#5569bd', '#3b9bd3', '#80cde0', '#87c9ab', '#ced57c', '#f4cb68', '#ef9155', '#de6266'],
    limits: [-20, -10, 0, 5, 10, 20, 25, 30, 35], extendsBelow: true,
  },
  snow: {
    name: '降雪（地上雪水比）', unit: 'cm', digits: 2, accumulated: true, positiveOnly: true, snowPattern: true,
    colors: ['#4e5895', '#3973b0', '#0092b1', '#00ada9', '#3ac67e', '#d0a3ff', '#ffacf1', '#ffcfde'],
    limits: [0, .5, 1, 2, 3, 5, 7, 10],
  },
  humidity: {
    name: '湿度', unit: '%', detail: '地上2 mの相対湿度',
    colors: ['#a75239', '#d28044', '#dfb268', '#9aba91', '#59bfae', '#4594cc', '#7976d9'],
    limits: [0, 20, 40, 60, 80, 90, 95],
  },
  wind: {
    name: '風', unit: 'm/s', detail: '地上10 m',
    colors: [
      '#283649', '#2b4255', '#2e4e62', '#2e5b6f', '#30687c',
      '#327588', '#358294', '#388fa0', '#3e9ca4', '#46a7a1',
      '#50af98', '#5bb68f', '#69bc85', '#78c27c', '#88c774',
      '#9acc6e', '#aece69', '#c2ce64', '#d5cb60', '#e3c45c',
      '#efb959', '#f4ab55', '#f69c52', '#f78d51', '#f77e52',
      '#f46f54', '#ef5f5a', '#e75165', '#df4773', '#d33e84',
      '#c83897',
    ],
    limits: Array.from({ length: 31 }, (_, speed) => speed),
  },
  pressure: { name: '等圧線', unit: 'hPa', detail: '海面更正気圧' },
  cloud_total: { ...CLOUD_PALETTE, name: '全雲量' },
  cloud_high: { ...CLOUD_PALETTE, name: '上層雲量' },
  cloud_mid: { ...CLOUD_PALETTE, name: '中層雲量' },
  cloud_low: { ...CLOUD_PALETTE, name: '下層雲量' },
  shortwave: {
    name: '短波日射量', unit: 'W/m²', scale: 1, digits: 0, detail: '直前1時間平均',
    colors: ['#28384f', '#43567b', '#667292', '#92859b', '#bc9796', '#dbac83', '#ebbf71', '#f6d96d', '#fff4a4'],
    limits: [0, 50, 100, 200, 350, 500, 650, 800, 1000],
  },
  height: {
    name: '高度', unit: 'm', scale: 1, digits: 0, extendsBelow: true,
    colors: ['#574687', '#466ab6', '#4a8fc9', '#5fadc6', '#89c8ad', '#c5d389', '#efd179', '#edab64', '#d87265'],
  },
  theta_e: {
    name: '相当温位', unit: 'K', scale: 1, extendsBelow: true,
    colors: THETA_E_COLORS, limits: THETA_E_STOPS, gradientTicks: THETA_E_STOPS,
  },
  omega: {
    name: '鉛直速度', unit: 'Pa/s', scale: 100, digits: 2, extendsBelow: true,
    colors: ['#a54248', '#c3614f', '#d98963', '#e5b894', '#e5e4e1', '#a4d0e1', '#6aaddc', '#487ccc', '#3455a0'],
    limits: [-3, -2, -1, -.5, -.2, .2, .5, 1, 2],
  },
  vorticity: {
    name: '相対渦度', unit: '10⁻⁶ s⁻¹', scale: 1, digits: 0, extendsBelow: true,
    colors: ['#183775', '#314f9e', '#5685ca', '#a4c5e3', '#eeeae1', '#efbc9c', '#df815d', '#bc4b49', '#7f2540'],
    limits: [-500, -300, -150, -50, 0, 50, 150, 300, 500],
    gradientTicks: [-500, -250, 0, 250, 500],
  },
};

ELEMENTS.upper_temperature = { ...ELEMENTS.temperature, name: '気温', scale: 10 };
ELEMENTS.surface_dewpoint = { ...ELEMENTS.temperature, name: '露点温度', detail: '地上2 mの気温・相対湿度から算出', scale: 10 };
ELEMENTS.surface_wet_bulb = { ...ELEMENTS.temperature, name: '湿球温度', detail: '地上2 mの気温・相対湿度と推定地上気圧から算出', scale: 10 };
ELEMENTS.upper_dewpoint = { ...ELEMENTS.surface_dewpoint, detail: '選択した気圧面の気温・相対湿度から算出' };
ELEMENTS.upper_wet_bulb = { ...ELEMENTS.surface_wet_bulb, detail: '選択した気圧面の気温・相対湿度・気圧から算出' };

// Adjacent half-degree bands use distinct hues and lightness even over a visible basemap.
const nearFreezingColors = [
  '#5d168c', '#9960df', '#3a50bf', '#218ad9', '#17c3db', '#009688',
  '#49ce92', '#86b821', '#e1de39', '#eeaa2a', '#ff782d', '#d9403d',
];

export function surfaceMoistureInputs(element) {
  if (element === 'surface_dewpoint') return ['temperature', 'humidity'];
  if (element === 'surface_wet_bulb') return ['temperature', 'humidity', 'pressure'];
  return undefined;
}

export function upperMoistureInputs(element) {
  if (element === 'upper_dewpoint' || element === 'upper_wet_bulb') return ['upper_temperature', 'upper_humidity'];
  return undefined;
}

export const isMoistureTemperature = (element) =>
  Boolean(surfaceMoistureInputs(element) || upperMoistureInputs(element));

ELEMENTS.upper_humidity = { ...ELEMENTS.humidity, name: '相対湿度' };
ELEMENTS.rain_snow = { ...ELEMENTS.rain, name: '降水＆降雪（地上雪水比）', combinedSnow: 'snow' };
ELEMENTS.rain_snow_upper = { ...ELEMENTS.rain, name: '降水＆降雪（上空考慮）', combinedSnow: 'snow_upper' };
ELEMENTS.snow_upper = { ...ELEMENTS.snow, name: '降雪（上空考慮）' };
ELEMENTS.precipitation_phase = {
  name: '降水相', scale: 1,
  labels: ['雨', 'みぞれ', '雪', '着氷性の雨（低）', '着氷性の雨（高）', '凍雨'],
  colors: ['#439bd5', '#58cdbb', '#e4f3ff', '#ffcb72', '#f76372', '#ac81ef'],
  limits: [1, 2, 3, 4, 5, 6],
};
ELEMENTS.weather = {
  name: '天気', scale: 1,
  labels: [...ELEMENTS.precipitation_phase.labels, '晴れ', '薄曇り', '曇り'],
  colors: [...ELEMENTS.precipitation_phase.colors, '#f3df95', '#c6cfbc', '#7f899e'],
  limits: [...ELEMENTS.precipitation_phase.limits, ...Object.values(SKY_WEATHER)],
};
export const combinedSnowField = (element) => ELEMENTS[element]?.combinedSnow;
export const usesUpperSnow = (field) => field === 'snow_upper' || field === 'precipitation_phase' || combinedSnowField(field) === 'snow_upper';
ELEMENTS.rain_total = { ...ELEMENTS.rain, name: '期間降水量', limits: [0.1, 5, 10, 20, 50, 100, 200, 300] };
ELEMENTS.snow_total = { ...ELEMENTS.snow, name: '期間降雪量（地上雪水比）', snowPattern: false,
  colors: ['#fff5c8', '#ffe698', '#ffc956', '#ff9523', '#ed7328', '#d84b32', '#b92d37', '#871535'],
  limits: [0, 1, 3, 5, 10, 20, 50, 100] };
ELEMENTS.snow_upper_total = { ...ELEMENTS.snow_total, name: '期間降雪量（上空考慮）' };
ELEMENTS.pw = {
  name: '可降水量', unit: 'mm', extendsBelow: true, foregroundBoundaries: true,
  colors: ['#394160', '#47638b', '#4b88aa', '#52a6b3', '#62bc9e', '#9acc76', '#e5d87c', '#f2a86a'],
  limits: [0, 10, 20, 30, 40, 50, 60, 70],
};
const CAPE = {
  unit: 'J/kg', scale: 1, digits: 0, positiveOnly: true, foregroundBoundaries: true,
  colors: ['#293449', '#395c88', '#388baf', '#43b39b', '#e0cf67', '#ec9749', '#d74e50', '#a73c83'],
  limits: [0, 100, 250, 500, 1000, 1500, 2500, 4000],
};
const CIN = {
  unit: 'J/kg', scale: 1, digits: 0, extendsBelow: true, foregroundBoundaries: true,
  colors: ['#592468', '#793581', '#9f4c92', '#bc689e', '#d390ae', '#dcc0c6', '#b9ccd8', '#7daabf'],
  limits: [-500, -300, -200, -125, -75, -40, -15, 0],
};
const PARCEL_PRESSURE = {
  unit: 'hPa', scale: 10, digits: 0, extendsBelow: true, foregroundBoundaries: true,
  colors: ['#6c4593', '#4c63a6', '#498bb9', '#68b7b2', '#c3cf85', '#e7bc69', '#dc8350', '#b84445'],
};
export const INDEX_PARCELS = { sfc: 'SFC', ml: 'ML', fcst: 'FCST', mu: 'MU' };
const capeNames = { sfc: 'SBCAPE', ml: 'MLCAPE', fcst: 'FCST CAPE', mu: 'MUCAPE' };
export const PARCEL_PRESSURES = [1000, 975, 950];
for (const parcel of [...Object.keys(INDEX_PARCELS), ...PARCEL_PRESSURES.map((p) => 'p' + p)]) {
  const launch = INDEX_PARCELS[parcel] ?? parcel.slice(1) + ' hPa';
  ELEMENTS['cape_' + parcel] = { ...CAPE, name: capeNames[parcel] ?? launch + ' CAPE' };
  ELEMENTS['cin_' + parcel] = { ...CIN, name: 'CIN（' + launch + '）', noConvectionLabel: 'LFCなし' };
  for (const [field, limits] of [
    ['lcl', [500, 600, 700, 750, 800, 850, 900, 950]],
    ['lfc', [400, 500, 600, 650, 700, 800, 900, 950]],
    ['el', [100, 150, 200, 250, 300, 400, 500, 700]],
  ]) {
    ELEMENTS[field + '_' + parcel] = { ...PARCEL_PRESSURE, limits, name: field.toUpperCase() + '（' + launch + '）' };
  }
}
export const SHOWALTER_LEVELS = { ssi: [850, 500], ssi925: [925, 700] };
for (const [field, [launch, target]] of Object.entries(SHOWALTER_LEVELS)) {
  ELEMENTS[field] = {
    unit: '℃', name: 'SSI（' + launch + '-' + target + '）', extendsBelow: true, foregroundBoundaries: true,
    colors: ['#a5447a', '#ce5356', '#e59657', '#e5c776', '#afc7b7', '#76a9ca', '#5579ad', '#454d86'],
    limits: [-10, -7, -4, -2, 0, 2, 4, 8],
  };
}
ELEMENTS.wet_area = { name: '湿域', unit: '℃', scale: 1 };
export const WET_AREA_LIMIT = 3;
ELEMENTS.curvature_vorticity = { ...ELEMENTS.vorticity, name: '曲率渦度' };
ELEMENTS.shear_vorticity = { ...ELEMENTS.vorticity, name: 'シアー渦度' };

function defaultElementScale(element, level) {
  const spec = ELEMENTS[element];
  let limits = spec.limits;
  if (element === 'height') {
    // A standard-atmosphere height centers the color scale for each pressure level.
    const mid = Math.round(44330 * (1 - (level / 1013.25) ** .1903) / 120) * 120;
    limits = Array.from({ length: spec.colors.length }, (_, i) => mid + (i - 4) * 120);
  }
  if (element === 'upper_temperature') {
    const master = MASTER_TEMPERATURE_SCALES[level];
    if (master) return { ...spec, ...master };
    const altitude = Math.min(11000, 44330 * (1 - (level / 1013.25) ** .1903));
    const mid = Math.round((15 - .0065 * altitude) / 10) * 10;
    limits = Array.from({ length: spec.colors.length }, (_, i) => mid + (i - 4) * 10);
  }
  if (element === 'wind' && ISOTACH_LEVELS.includes(level)) return { ...spec, ...UPPER_WIND_SCALE };
  if (element === 'wind' && level) limits = limits.map((value) => value * 2);
  return { ...spec, limits };
}

export function elementScale(element, level, fillSteps, rainSnowMode) {
  const scale = defaultElementScale(element, level);
  if (isMoistureTemperature(element) || (rainSnowMode && element === 'temperature')) {
    return { ...scale, ...nearFreezingScale(fillSteps) };
  }
  if (fillSteps) {
    const { colors, limits } = scale;
    const min = limits[0];
    const max = limits.at(-1);
    const fractions = Array.from({ length: fillSteps }, (_, i) => i / (fillSteps - 1));
    return {
      ...scale, gradientTicks: undefined, nearest: false, legendRowSize: 6,
      limits: fractions.map((fraction) => Number((min + (max - min) * fraction).toFixed(2))),
      colors: fractions.map((fraction) => interpolatePalette(colors, fraction)),
    };
  }
  return scale;
}

function nearFreezingScale(fillSteps) {
  const low = -1;
  const high = 5;
  const innerBands = fillSteps ? Math.max(1, fillSteps - 2) : nearFreezingColors.length;
  const limits = Array.from({ length: innerBands + 1 }, (_, i) =>
    Number((low + (high - low) * i / innerBands).toFixed(2)));
  const innerColors = innerBands === nearFreezingColors.length ? nearFreezingColors :
    Array.from({ length: innerBands }, (_, i) => interpolatePalette(nearFreezingColors,
      innerBands === 1 ? .5 : i / (innerBands - 1)));
  const { colors: temperatureColors } = ELEMENTS.temperature;
  const label = (value) => String(value).replace('-', '−');
  return {
    colors: [temperatureColors[1], ...innerColors, temperatureColors[3]],
    limits,
    hasLowerBand: true,
    legendRowSize: 6,
    legendLabels: [label(low) + '℃以下', label(low) + '超', ...limits.slice(1, -1).map(label), label(high) + '℃以上'],
  };
}

export function colorFor(element, value, level) {
  if (value === null) return null;
  const spec = elementScale(element, level);
  return paletteColor(spec, spec.unit === 'kt' ? value * KNOTS_PER_MPS : value);
}

function blendColor(from, to, fraction) {
  const start = Number.parseInt(from.slice(1), 16);
  const end = Number.parseInt(to.slice(1), 16);
  let rgb = 0;
  for (let shift = 16; shift >= 0; shift -= 8) {
    const a = (start >> shift) & 255;
    const b = (end >> shift) & 255;
    rgb |= Math.round(a + (b - a) * fraction) << shift;
  }
  return '#' + rgb.toString(16).padStart(6, '0');
}

function interpolatePalette(colors, fraction) {
  const position = (colors.length - 1) * fraction;
  const index = Math.min(colors.length - 2, Math.floor(position));
  return blendColor(colors[index], colors[index + 1], position - index);
}

export function paletteColor({ colors, limits, extendsBelow, gradientTicks, nearest, positiveOnly, hasLowerBand }, value) {
  if (!Number.isFinite(value)) return '#7f8893';
  if (!colors || (positiveOnly && value <= 0)) return null;
  if (hasLowerBand) {
    // The cold band includes the lower boundary. The warm band starts at the upper boundary.
    return value <= limits[0] ? colors[0] : colors[1 + limits.findLastIndex((limit) => value >= limit)];
  }
  // When equally close to two isotherms, use the colder one, as the Master does.
  const level = nearest ? limits.findLastIndex((limit, index) => value > (limits[index - 1] + limit) / 2)
    : limits.findLastIndex((limit) => value >= limit);
  if (gradientTicks && level >= 0 && level < limits.length - 1) {
    const fraction = (value - limits[level]) / (limits[level + 1] - limits[level]);
    return blendColor(colors[level], colors[level + 1], fraction);
  }
  return colors[extendsBelow ? Math.max(0, level) : level] ?? null;
}

import { dataDirectory, interpolatesUpper, mixedCadence } from './forecast-models.js?v=model-sites-1';

const HOUR = 3_600_000;
const INITIAL_NO_INTERVAL = new Set(['rain', 'snow', 'snow_upper', 'precipitation_phase', 'rain_snow', 'rain_snow_upper', 'rain_total', 'snow_total', 'snow_upper_total', 'shortwave']);

export function needsElapsedTime(element) {
  return INITIAL_NO_INTERVAL.has(element);
}

export function isForecastTime(forecast, key, end) {
  if (end === forecast.run) return true;
  if (!interpolatesUpper(key) || (mixedCadence(key) && !forecast.levels)) {
    return forecast.frames.some((frame) => frame.end === end);
  }
  if (key === 'gfs' && forecast.archive) {
    const frames = forecast.frames;
    const next = frames.findIndex((frame) => frame.end >= end);
    return next >= 0 && (frames[next].end === end || (next > 0 &&
      Date.parse(frames[next].end) - Date.parse(frames[next - 1].end) === forecast.interval * HOUR));
  }
  const hour = (Date.parse(end) - Date.parse(forecast.run)) / HOUR;
  return Number.isInteger(hour) && hour > 0 && Date.parse(end) <= Date.parse(forecast.frames.at(-1)?.end);
}

export function mapFrames(forecast, key) {
  const { run, frames } = forecast;
  if (!interpolatesUpper(key) || (mixedCadence(key) && !forecast.levels)) {
    return frames[0]?.end === run ? frames : [{ end: run }, ...frames];
  }
  const start = Date.parse(run);
  const hours = (Date.parse(frames.at(-1)?.end) - start) / HOUR;
  return Array.from({ length: (Number.isFinite(hours) ? Math.floor(hours) : 0) + 1 }, (_, hour) =>
    ({ end: new Date(start + hour * HOUR).toISOString().slice(0, 16) + 'Z' }))
    .filter(({ end }) => key !== 'gfs' || isForecastTime(forecast, key, end));
}

export function cellIndex(grid, [lon, lat]) {
  const [west, south, dx, dy, width, height] = grid;
  const col = Math.round((lon - west) / dx);
  const row = Math.round((lat - south) / dy);
  if (col < 0 || col >= width || row < 0 || row >= height) return null;
  return { index: row * width + col, coordinates: [west + col * dx, south + row * dy] };
}

export function gridSample([west, south, dx, dy, width, height], [lon, lat]) {
  const x = (lon - west) / dx;
  const y = (lat - south) / dy;
  if (x < -1e-6 || y < -1e-6 || x > width - 1 + 1e-6 || y > height - 1 + 1e-6) return () => NaN;
  const col = Math.min(width - 2, Math.max(0, Math.floor(x)));
  const row = Math.min(height - 2, Math.max(0, Math.floor(y)));
  const fx = Math.min(1, Math.max(0, x - col));
  const fy = Math.min(1, Math.max(0, y - row));
  const i = row * width + col;
  const cells = [i, i + 1, i + width, i + width + 1];
  const weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
  return (values) => values ? cells.reduce((value, cell, j) =>
    weights[j] ? value + weights[j] * values[cell] : value, 0) : NaN;
}

const rainGrids = new WeakMap();

export function rainGrid(frame, grid) {
  if (rainGrids.has(frame)) return rainGrids.get(frame);
  const values = new Int16Array(grid[4] * grid[5]);
  let offset = 0;
  for (let i = 0; i < frame.cells.length; i += 2) {
    const end = offset + frame.cells[i];
    const value = frame.cells[i + 1];
    values.fill(value < 0 ? MISSING : value, offset, end);
    offset = end;
  }
  rainGrids.set(frame, values);
  return values;
}

export function snowGrid(precipitation, temperature) {
  return Float32Array.from(precipitation, (rain, i) => snowfall(rain, fieldAt(temperature, i)));
}

export function snowfall(rain, celsius) {
  if (celsius >= 2) return NO_SNOW;
  if (!Number.isFinite(celsius) || !(rain >= 0)) return MISSING;
  if (rain === 0) return 0;
  const ratio = 1.74 / (1 + Math.exp(1.93 * (celsius - .42)));
  // Taper the Takano curve so its slope also joins smoothly at 1.5 °C and 2 °C.
  const remaining = Math.min(1, (2 - celsius) / .5);
  return rain * ratio * remaining ** 2 * (3 - 2 * remaining);
}

export function totalSnowfall({ gridSize, times, rain, temperature }, start, end, totals = new Float32Array(gridSize)) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= times.length || start >= end) {
    throw new RangeError('Invalid snowfall interval');
  }
  const count = times.length - 1;
  if (rain.length !== gridSize * count || temperature.length !== rain.length) throw new Error('Snowfall inputs do not align');
  for (let cell = 0; cell < gridSize; cell += 1) {
    let total = totals[cell];
    if (total === MISSING) continue;
    for (let frame = start; frame < end; frame += 1) {
      const snow = snowfall(rain[frame * gridSize + cell], fieldAt(temperature, cell * count + frame));
      if (snow === MISSING) {
        total = MISSING;
        break;
      }
      if (snow > 0) total += snow;
    }
    totals[cell] = total;
  }
  return totals;
}

// Each upper-air estimate already covers the whole preceding native interval.
export function addUpperSnowfall(totals, snow) {
  if (snow?.length !== totals.length) throw new Error('Snowfall inputs do not align');
  for (let i = 0; i < totals.length; i++) {
    const value = snow[i];
    if (totals[i] === MISSING || value === NO_SNOW) continue;
    totals[i] = Number.isFinite(value) && value >= 0 ? totals[i] + value : MISSING;
  }
}

export function rainSnowField(fields, index, snowField) {
  const snow = fields[snowField]?.[index];
  if (snow > 0) return snowField;
  if (fields.rain?.[index] >= 0) return 'rain';
  return null;
}

export function fieldAt(values, index, scale = 10) {
  const value = values?.[index];
  return value === undefined || value === MISSING || value === NO_CONVECTION_LEVEL || value === OUTSIDE_INDEX_DOMAIN
    ? NaN : value / scale;
}

const logSaturation = (celsius) => 17.67 * celsius / (celsius + 243.5);
const dewpointCelsius = (logVapor) => 243.5 * logVapor / (17.67 - logVapor);

export function dewpointDepression(temperature, humidity) {
  return Float32Array.from(temperature, (_, index) => {
    const celsius = fieldAt(temperature, index);
    const relative = fieldAt(humidity, index) / 100;
    if (!Number.isFinite(celsius) || relative < 0 || relative > 1 || !Number.isFinite(relative)) return NaN;
    return relative === 0 ? Infinity : Math.max(0, celsius - dewpointCelsius(Math.log(relative) + logSaturation(celsius)));
  });
}

export function equivalentPotentialTemperatureAt(pressure, celsius, humidityPercent) {
  const kappa = 2 / 7;
  const relative = humidityPercent / 100;
  if (!Number.isFinite(celsius) || !(relative >= 0 && relative <= 1)) return NaN;
  const kelvin = celsius + 273.15;
  if (relative === 0) return kelvin * (1000 / pressure) ** kappa;

  // Bolton (1980): liquid-water vapor pressure, LCL temperature and equivalent potential temperature.
  const logVapor = Math.log(relative) + logSaturation(celsius);
  const vapor = 6.112 * Math.exp(logVapor);
  if (vapor >= pressure) return NaN;
  const dewpoint = 273.15 + dewpointCelsius(logVapor);
  const lcl = 56 + 1 / (1 / (dewpoint - 56) + Math.log(kelvin / dewpoint) / 800);
  const mixingRatio = .622 * vapor / (pressure - vapor);
  const lift = kelvin * (1000 / (pressure - vapor)) ** kappa * (kelvin / lcl) ** (.28 * mixingRatio);
  return lift * Math.exp((3036 / lcl - 1.78) * mixingRatio * (1 + .448 * mixingRatio));
}

export function equivalentPotentialTemperature(pressure, temperature, humidity) {
  return Float32Array.from(temperature, (_, index) =>
    equivalentPotentialTemperatureAt(pressure, fieldAt(temperature, index), fieldAt(humidity, index)));
}

export function relativeVorticity(grid, u, v, component = 'vorticity') {
  const [, south, dx, dy, width, height] = grid;
  const radians = Math.PI / 180;
  const radius = 6_371_000;
  const gridSize = width * height;
  const result = new Float32Array(u.length).fill(NaN);
  const cosine = Array.from({ length: height }, (_, row) => Math.cos((south + row * dy) * radians));
  const across = 1 / (2 * dx * radians);
  const along = 1 / (2 * dy * radians);
  const totalOnly = component === 'vorticity';

  // Upward curl on a sphere: [dv/dλ − d(u cosφ)/dφ] / (R cosφ).
  // Rows run from south to north. Central differences need both neighbors.
  for (let frame = 0; frame < result.length; frame += gridSize) {
    for (let row = 1; row < height - 1; row += 1) {
      const base = frame + row * width;
      const zonalRadius = radius * cosine[row];
      const toDisplayUnits = 1e6 / zonalRadius;
      for (let col = 1; col < width - 1; col += 1) {
        const index = base + col;
        if (u[index] === MISSING || v[index] === MISSING) continue;
        const dv = (fieldAt(v, index + 1) - fieldAt(v, index - 1)) * across;
        const northU = fieldAt(u, index + width);
        const southU = fieldAt(u, index - width);
        const du = (northU * cosine[row + 1] - southU * cosine[row - 1]) * along;
        const total = Math.round((dv - du) * toDisplayUnits);
        if (totalOnly) {
          result[index] = total;
          continue;
        }

        const eastward = fieldAt(u, index);
        const northward = fieldAt(v, index);
        const speedSquared = eastward ** 2 + northward ** 2;
        if (speedSquared === 0) continue;
        const ux = (fieldAt(u, index + 1) - fieldAt(u, index - 1)) * across / zonalRadius;
        const vx = dv / zonalRadius;
        const uy = (northU - southU) * along / radius;
        const vy = (fieldAt(v, index + width) - fieldAt(v, index - width)) * along / radius;
        // Shear is minus the speed gradient across the flow, toward its left.
        const speedTimesDx = eastward * ux + northward * vx;
        const speedTimesDy = eastward * uy + northward * vy;
        const shear = Math.round(1e6 * (northward * speedTimesDx - eastward * speedTimesDy) / speedSquared);
        result[index] = component === 'shear_vorticity' ? shear : total - shear;
      }
    }
  }
  return result;
}

export function classifyWeather({ precipitation_phase: phase, rain, cloud_total, cloud_high, cloud_mid, cloud_low },
  gridSize, initialCells = 0) {
  const weather = new Int16Array(gridSize).fill(MISSING);
  for (let i = 0; i < gridSize; i += 1) {
    const precipitation = phase?.[i];
    if (precipitation > PRECIPITATION_PHASE.NONE) {
      weather[i] = precipitation;
      continue;
    }
    if (i >= initialCells && precipitation !== PRECIPITATION_PHASE.NONE && rain?.[i] !== 0) continue;
    const total = cloud_total?.[i];
    if (!(total >= 0)) continue;
    if (total < OVERCAST_CLOUD_PERCENT) {
      weather[i] = SKY_WEATHER.SUNNY;
    } else {
      const highOnly = cloud_high?.[i] >= OVERCAST_CLOUD_PERCENT && cloud_mid?.[i] === 0 && cloud_low?.[i] === 0;
      weather[i] = highOnly ? SKY_WEATHER.THIN_CLOUD : SKY_WEATHER.CLOUDY;
    }
  }
  return weather;
}

// Round only the final display value. Decimal half steps round away from
// zero, including negative temperatures. Never show a negative zero.
const placeFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false, minimumFractionDigits: 1, maximumFractionDigits: 1,
});
export function placeNumber(value) {
  if (!Number.isFinite(value)) return '';
  return Math.abs(value) < 0.05 ? '0.0' : placeFormat.format(value);
}

export function reading(element, fields, cell, level) {
  if (!cell) return { label: '範囲外', value: null };
  const snowField = combinedSnowField(element);
  if (snowField) {
    const phase = rainSnowField(fields, cell.index, snowField);
    if (!phase) return { label: '欠測', value: null };
    const { label, value } = reading(phase, fields, cell, level);
    if (!Number.isFinite(value)) return { label, value };
    const isSnow = phase === snowField;
    const snow = fields[snowField]?.[cell.index];
    const unknownSnow = !isSnow && value > 0 && (snow === undefined || snow === MISSING);
    return { label: (isSnow ? '降雪 ' : '降水 ') + label + (unknownSnow ? '（降雪量は判定不能）' : ''),
      value, colorElement: isSnow ? snowField : element };
  }
  if (element === 'wind') {
    const u = fieldAt(fields.u, cell.index);
    const v = fieldAt(fields.v, cell.index);
    const value = Math.hypot(u, v);
    if (!Number.isFinite(value)) return { label: '欠測', value };
    const compass = ['北', '北北東', '北東', '東北東', '東', '東南東', '南東', '南南東',
      '南', '南南西', '南西', '西南西', '西', '西北西', '北西', '北北西'];
    const from = Math.round(windDirection(u, v) / 22.5) % 16;
    const speed = ISOTACH_LEVELS.includes(level) ? (value * KNOTS_PER_MPS).toFixed(1) + ' kt' : value.toFixed(1) + ' m/s';
    const label = (value < .3 ? '静穏' : compass[from]) + ' ' + speed;
    return { label, value };
  }
  const sample = fields[element]?.[cell.index];
  if (ELEMENTS[element].labels) {
    if (element === 'precipitation_phase' && sample === PRECIPITATION_PHASE.NONE) return { label: '降水なし', value: null };
    const label = ELEMENTS[element].labels[sample - 1];
    return label ? { label, value: sample } : { label: '判定不能', value: null };
  }
  if (sample === NO_CONVECTION_LEVEL) return { label: ELEMENTS[element].noConvectionLabel ?? 'なし', value: null };
  if (sample === OUTSIDE_INDEX_DOMAIN) return { label: '算出範囲外', value: null };
  if ((element === 'snow' || element === 'snow_upper') && sample === NO_SNOW) return { label: '-', value: null };
  const { scale, digits = 1, unit } = ELEMENTS[element];
  const value = fieldAt(fields[element], cell.index, scale);
  if (element === 'wet_area' && value === Infinity) return { label: '相対湿度 0%', value };
  if (['snow', 'snow_upper', 'snow_total', 'snow_upper_total'].includes(element) && value > 0 && value < .01) {
    return { label: '<0.01 cm', value };
  }
  return { label: Number.isFinite(value) ? value.toFixed(digits) + ' ' + unit : '欠測', value };
}

export function windDirection(u, v) {
  return (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;
}

const bundles = new Map();
const derivedFields = new WeakMap();
const rainSeries = new WeakMap();
const snowFrames = new WeakMap();
const precipitableWaterSeries = new WeakMap();

export function loadRainSeries(model, key) {
  if (!rainSeries.has(model)) {
    rainSeries.set(model, readRainSeries(model, key).catch((error) => {
      rainSeries.delete(model);
      throw error;
    }));
  }
  return rainSeries.get(model);
}

async function readRainSeries(model, key) {
  const bundle = await fetchBundle(key, model.rain_series, 'rain-series-');
  const { ends } = bundle;
  const run = Date.parse(model.run);
  const step = model.interval * 3600000;
  const [,,,, width, height] = model.grid;
  const count = ends?.length;
  if (bundle.schema !== 1 || bundle.model !== key || bundle.run !== model.run || !count ||
      ends.some((end, index) => Date.parse(end) !== run + (index + 1) * step)) {
    throw new Error('Precipitation series does not match the run');
  }
  return {
    times: [model.run, ...ends],
    gridSize: width * height,
    rain: await decompress(bundle.rain, width * height * count, width),
  };
}

export function totalPrecipitation({ gridSize, times, rain }, start, end, totals = new Int32Array(gridSize)) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= times.length || start >= end) {
    throw new RangeError('Invalid precipitation interval');
  }
  for (let frame = start; frame < end; frame += 1) {
    const offset = frame * gridSize;
    for (let cell = 0; cell < gridSize; cell += 1) {
      const value = rain[offset + cell];
      if (value < 0) totals[cell] = MISSING;
      else if (totals[cell] !== MISSING) totals[cell] += value;
    }
  }
  return totals;
}

export function defaultRainPeriod(times, selectedTime) {
  const day = 24 * HOUR;
  const firstDay = times.findIndex((time) => Date.parse(time) >= Date.parse(times[0]) + day);
  const currentEnd = times.findLastIndex((time) => time <= selectedTime);
  const end = Math.max(currentEnd, firstDay < 0 ? times.length - 1 : firstDay);
  const start = times.findLastIndex((time) => Date.parse(time) <= Date.parse(times[end]) - day);
  return { start: Math.max(0, start), end };
}

export async function loadElement(model, key, level, element) {
  if (element === 'rain') return {};
  if (element === 'pw') {
    if (!precipitableWaterSeries.has(model)) {
      precipitableWaterSeries.set(model, readPrecipitableWater(model, key).catch((error) => {
        precipitableWaterSeries.delete(model);
        throw error;
      }));
    }
    return precipitableWaterSeries.get(model);
  }
  const vorticity = ['vorticity', 'curvature_vorticity', 'shear_vorticity'].includes(element);
  const theta = element === 'theta_e';
  const wet = element === 'wet_area';
  const file = await layerFile(model, key, level);
  if (element === 'snow' || element === 'rain_snow') return { temperature: await file.load('temperature') };
  if (!theta && !wet && !vorticity) {
    if (element === 'wind') {
      const [u, v] = await Promise.all([file.load('u'), file.load('v')]);
      return { u, v };
    }
    return { [element]: await file.load(element) };
  }
  if (!derivedFields.has(file)) derivedFields.set(file, new Map());
  const cache = derivedFields.get(file);
  if (!cache.has(element)) {
    const request = (theta || wet
      ? Promise.all([file.load('upper_temperature'), file.load('upper_humidity')])
        .then(([temperature, humidity]) => wet ? dewpointDepression(temperature, humidity)
          : equivalentPotentialTemperature(level, temperature, humidity))
      : Promise.all([file.load('u'), file.load('v')])
        .then(([u, v]) => relativeVorticity(model.grid, u, v, element)))
      .catch((error) => {
        cache.delete(element);
        throw error;
      });
    cache.set(element, request);
  }
  return { [element]: await cache.get(element) };
}

async function readPrecipitableWater(model, key) {
  if (!model.pw_series) return {};
  const { schema, model: source, run, grid, ends, pw } = await fetchBundle(key, model.pw_series, 'pw-series-');
  if (schema !== 1 || source !== key || run !== model.run || !Array.isArray(ends) || !ends.length ||
      !Array.isArray(grid) || grid.length !== 6 || !grid.every(Number.isFinite) ||
      !ends.every((end, i) => (i === 0 || end > ends[i - 1]) && model.frames.some((frame) => frame.end === end))) {
    throw new Error('Precipitable water does not match the run');
  }
  return { grid, ends, pw: await decompress(pw, grid[4] * grid[5] * ends.length, grid[4]) };
}

export function elementFrame(model, position, element, fields) {
  if (element === 'rain') return { rain: rainGrid(model.frames[position], model.grid) };
  if (element === 'pw') {
    const index = fields.ends?.indexOf(model.frames[position].end) ?? -1;
    if (index < 0) return {};
    const size = fields.grid[4] * fields.grid[5];
    return { pw: fields.pw.subarray(index * size, (index + 1) * size) };
  }
  const size = model.grid[4] * model.grid[5];
  const start = position * size;
  if (element === 'snow' || element === 'rain_snow') {
    if (!fields.temperature) return {};
    const frame = model.frames[position];
    const rain = rainGrid(frame, model.grid);
    if (!snowFrames.has(frame)) {
      snowFrames.set(frame, snowGrid(rain, fields.temperature.subarray(start, start + size)));
    }
    return { rain, snow: snowFrames.get(frame) };
  }
  return Object.fromEntries(Object.entries(fields).map(([name, values]) => [name, values.subarray(start, start + size)]));
}

export function layerFile(model, key, level) {
  const ref = level ? model.levels?.[level] : model.layers;
  if (!ref || !/^[a-f0-9]{64}$/.test(ref.sha256)) return Promise.reject(new Error('No model layer file'));
  if (bundles.has(ref.sha256)) return bundles.get(ref.sha256);
  if (bundles.size >= 8) bundles.delete(bundles.keys().next().value);
  const request = loadFile(model, key, ref, level).catch((error) => {
    bundles.delete(ref.sha256);
    throw error;
  });
  bundles.set(ref.sha256, request);
  return request;
}

async function fetchBundle(key, ref, prefix) {
  if (!ref || !/^[a-f0-9]{64}$/.test(ref.sha256)) throw new Error('No model layer file');
  const response = await fetch(new URL(prefix + ref.sha256 + '.json', dataDirectory(key)),
    { credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error('Layer fetch failed');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== ref.bytes) throw new Error('Layer length mismatch');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if ([...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('') !== ref.sha256) {
    throw new Error('Layer integrity mismatch');
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function loadFile(model, key, ref, level) {
  const data = await fetchBundle(key, ref, level ? 'upper-' : 'layers-');
  if (data.schema !== (level ? 2 : 1) || (level && data.level !== level) ||
      data.model !== key || data.run !== model.run || !data.fields ||
      data.ends.join() !== model.frames.map((frame) => frame.end).join()) {
    throw new Error('Layer time mismatch');
  }
  const gridSize = model.grid[4] * model.grid[5];
  const decoded = new Map();
  return {
    gridSize,
    load(field) {
      if (!decoded.has(field)) {
        decoded.set(field, decompress(data.fields[field], gridSize * model.frames.length, model.grid[4]).catch((error) => {
          decoded.delete(field);
          throw error;
        }));
      }
      return decoded.get(field);
    },
  };
}

async function decompress(encoded, length, width) {
  if (typeof encoded !== 'string') throw new Error('Missing layer data');
  const compressed = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
  const bytes = await new Response(stream).arrayBuffer();
  if (bytes.byteLength !== length * 2) throw new Error('Layer grid mismatch');
  // The archive is little endian. All supported browser platforms are little endian,
  // but retain a portable reader for a browser with a different native byte order.
  const view = new DataView(bytes);
  const values = new Uint8Array(new Int16Array([1]).buffer)[0] === 1 ? new Int16Array(bytes)
    : Int16Array.from({ length }, (_, index) => view.getInt16(index * 2, true));
  for (let row = 0; row < length; row += width) {
    for (let i = row + 1; i < row + width; i += 1) values[i] += values[i - 1];
  }
  return values;
}
