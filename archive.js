import { completeColumns, pointBlock } from './point-blocks.js?v=snow-totals-1';
import { loadDaily, preparedTimes, preparedSurface } from './prepared.js?v=snow-totals-1';
import { MISSING, SHOWALTER_LEVELS, WEATHER_CLOUD_FIELDS, cellIndex, classifyWeather, dewpointDepression, equivalentPotentialTemperature, fieldAt, gridSample, layerFile, relativeVorticity, snowGrid, needsElapsedTime, surfaceMoistureInputs, totalPrecipitation, totalSnowfall, upperMoistureInputs } from './layers.js?v=snow-totals-1';
import { calculateUpperSnow } from './upper-snow.js?v=surface-icing';
import { EXTERNAL_MODELS, amountHours, dataDirectory, expectedTimes, interpolatesUpper, mixedCadence } from './forecast-models.js?v=model-sites-1';

const SOURCE = 'https://openmeteo.s3.amazonaws.com';
const HOUR = 3600000;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;
const LEVELS = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100];
const MSM_LEVELS = [1000, 975, 950, 925, 900, 850, 800, ...LEVELS.slice(3)];
const analysisLevels = (spec) => spec.name === 'ncep_gfs025' ? MSM_LEVELS : spec.levels;
const GSM = { name: 'jma_gsm', shape: [361, 720], bounds: [-90, -180, 90, 179.5], start: [227, 603],
  grid: [121.5, 23.5, .5, .5, 59, 49], interval: 6 };
const SPEC = {
  msm: {
    surface: { name: 'jma_msm', shape: [505, 481], bounds: [22.4, 120, 47.6, 150], start: [31, 31],
      grid: [121.9375, 23.95, .0625, .05, 450, 463], interval: 1 },
    upper: { name: 'jma_msm_upper_level', shape: [253, 241], bounds: [22.4, 120, 47.6, 150], start: [15, 15],
      grid: [121.875, 23.9, .125, .1, 226, 233], interval: 3, levels: MSM_LEVELS },
  },
  gsm: { surface: GSM, upper: { ...GSM, levels: LEVELS } },
  ...EXTERNAL_MODELS,
};
const SURFACE = {
  rain: ['precipitation', 10, 0, 1000],
  temperature: ['temperature_2m', 10, -100, 75],
  humidity: ['relative_humidity_2m', 10, 0, 100],
  pressure: ['pressure_msl', 10, 750, 1150],
  u: ['wind_u_component_10m', 10, -160, 160],
  v: ['wind_v_component_10m', 10, -160, 160],
  cloud_total: ['cloud_cover', 1, 0, 100],
  cloud_high: ['cloud_cover_high', 1, 0, 100],
  cloud_mid: ['cloud_cover_mid', 1, 0, 100],
  cloud_low: ['cloud_cover_low', 1, 0, 100],
  shortwave: ['shortwave_radiation', 1, 0, 1600],
};
const UPPER = {
  height: ['geopotential_height', 1, -2000, 25000, 9.80665],
  upper_temperature: ['temperature', 10, -120, 75],
  u: ['wind_u_component', 10, -200, 200],
  v: ['wind_v_component', 10, -200, 200],
  omega: ['vertical_velocity', 100, -300, 300],
  upper_humidity: ['relative_humidity', 10, 0, 100],
};
const tileCache = new WeakMap();
const rawCache = new Map();
const timedGridCache = new Map();
const mapRunCache = new Map();
const catalogCache = new Map();
const rainSeriesCache = new Map();
const temperatureSeriesCache = new Map();
const indexInputsCache = new Map();
const indexFieldsCache = new Map();
const upperSnowCache = new Map();
const terrainCache = new Map();
let worker;
let requestId = 0;
const requests = new Map();

const iso = (time) => new Date(time).toISOString().slice(0, 16) + 'Z';
const utcDay = (time) => iso(time).slice(0, 10);
const jstDay = (time) => utcDay(time + JST);
const runPath = (time) => time.slice(0, 10).replaceAll('-', '/') + '/' + time.slice(11, 16).replace(':', '') + 'Z';
const validPath = (time) => time.slice(0, 16).replace(':', '') + '.om';
const modeFor = (time, now) => now - time < 7 * DAY ? 'data_spatial' : 'data_run';

function cached(cache, limit, key, load) {
  const pending = cache.get(key) ?? Promise.resolve().then(load);
  cache.delete(key);
  cache.set(key, pending);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

async function get(url, { cache = 'default' } = {}) {
  return fetch(url, { cache, credentials: 'omit', signal: AbortSignal.timeout(12000) });
}

function historyStart(now) {
  const start = new Date(jstDay(now) + 'T00:00:00Z');
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 3);
  const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, monthEnd));
  return start.getTime() - JST;
}

export async function historyCatalog(key, latest, now = Date.now()) {
  if (key === 'ecmwf') {
    const metadata = await regionalIFS();
    const pair = new Map(metadata ? [[metadata.run, { run: metadata.run, source: 'data_spatial' }]] : []);
    return { surface: pair, upper: pair };
  }
  const start = historyStart(now);
  const lists = new Map();
  async function runsFor(domain, spec) {
    const sources = await Promise.all(['data_spatial', 'data_run'].map((source) => {
      const listKey = source + '/' + spec.name;
      const earliest = source === 'data_spatial' ? now - 7 * DAY : start;
      if (!lists.has(listKey)) lists.set(listKey, listRuns(source, spec.name, earliest));
      return lists.get(listKey);
    }));
    const step = key === 'msm' ? 3 : 6;
    const candidates = sources.flat().filter(({ run, source }) => {
      const time = Date.parse(run);
      return time >= start && time <= now && modeFor(time, now) === source &&
        new Date(time).getUTCHours() % step === 0;
    });
    // The newest spatial folder can exist before Open-Meteo finishes writing it.
    const checked = await Promise.all(candidates.map(async (candidate) => {
      if (candidate.source !== 'data_spatial' || !latest[domain] || candidate.run <= latest[domain]) return candidate;
      return await openMetadata(candidate.source, spec, candidate.run) ? candidate : null;
    }));
    return new Map(checked.filter(Boolean).map((candidate) => [candidate.run, candidate]));
  }
  const [surface, upper] = await Promise.all([
    runsFor('surface', SPEC[key].surface), runsFor('upper', SPEC[key].upper),
  ]);
  return { surface, upper };
}

async function regionalIFS() {
  const response = await get(new URL('ifs-upper.json', dataDirectory('ecmwf')), { cache: 'no-cache' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('ECMWF上層の初期値を取得できませんでした。');
  const { run, times, files } = await response.json();
  if (!/^\d{4}-\d{2}-\d{2}T(?:00|06|12|18):00Z$/.test(run) ||
      !Number.isFinite(Date.parse(run)) ||
      JSON.stringify(times) !== JSON.stringify(expectedTimes('ecmwf', run, true)) ||
      !files || typeof files !== 'object') throw new Error('ECMWF上層の配信時刻が一致しません。');
  const stamp = run.replace(/\D/g, '').slice(0, 10);
  const variables = Object.keys(files);
  if (!variables.length || variables.some((name) =>
    !/^(?:geopotential_height|temperature|relative_humidity|wind_[uv]_component|vertical_velocity)_\d{1,4}hPa$/.test(name) ||
    files[name] !== 'ifs-' + stamp + '-' + name + '.om')) throw new Error('ECMWF上層の要素が一致しません。');
  return { run, times, variables: new Set(variables), files, path: 'ifs-upper/' + stamp };
}

export async function latestSourceRun(key, after = '') {
  if (key === 'ecmwf') {
    const metadata = await regionalIFS();
    return metadata?.run > after ? openHistory(key, { run: metadata.run }) : {};
  }
  // Surface and upper-air data can finish in different cycles.
  const sources = new Set(Object.values(SPEC[key]).map(({ name }) => name));
  const runs = await Promise.all([...sources].map(async (name) => {
    const response = await get(SOURCE + '/data_spatial/' + name + '/latest.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error('配信元の最新初期値を取得できませんでした。');
    return Date.parse((await response.json()).reference_time);
  }));
  const first = Math.min(...runs);
  if (!Number.isFinite(first) || first > Date.now()) throw new Error('配信元の最新初期値の形式が不正です。');
  const step = key === 'msm' ? 3 : 6;
  for (let offset = 0; offset < 4; offset += 1) {
    const run = iso(first - offset * step * HOUR);
    if (run <= after) break;
    const pair = await openHistory(key, { run, source: 'data_spatial' });
    if (pair.surface && pair.upper && !pair.missingData) return pair;
  }
  return {};
}

async function listRuns(source, domain, earliest) {
  const prefix = source + '/' + domain + '/';
  const bucket = new URL('/', SOURCE);
  // Group every forecast object for a run under a single prefix ending in Z/.
  const params = new URLSearchParams({
    'list-type': '2', delimiter: 'Z/', prefix, 'start-after': prefix + utcDay(earliest).replaceAll('-', '/') + '/',
  });
  const runs = [];
  const seenTokens = new Set();
  while (true) {
    bucket.search = params;
    const response = await get(bucket);
    if (!response.ok) throw new Error('配信元の初期値一覧を取得できませんでした。');
    const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
    if (xml.documentElement.localName !== 'ListBucketResult') throw new Error('配信元の初期値一覧を読み取れませんでした。');
    for (const entry of xml.getElementsByTagName('CommonPrefixes')) {
      const path = entry.textContent.trim();
      if (!path.startsWith(prefix)) continue;
      const parts = /^(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})(\d{2})Z\/$/.exec(path.slice(prefix.length));
      if (!parts) continue;
      const [, year, month, day, hour, minute] = parts;
      const run = year + '-' + month + '-' + day + 'T' + hour + ':' + minute + 'Z';
      const time = Date.parse(run);
      if (Number.isFinite(time) && iso(time) === run) runs.push({ run, source });
    }
    const more = xml.getElementsByTagName('IsTruncated')[0]?.textContent;
    if (more === 'false') return runs;
    const token = xml.getElementsByTagName('NextContinuationToken')[0]?.textContent;
    if (more !== 'true' || !token || seenTokens.has(token)) throw new Error('配信元の初期値一覧が途中で途切れました。');
    seenTokens.add(token);
    params.set('continuation-token', token);
  }
}

function openMetadata(source, spec, run) {
  if (spec.regional) return regionalIFS().then(meta => meta?.run === run ? meta : null);
  const path = source + '/' + spec.name + '/' + runPath(run);
  const pending = cached(catalogCache, 24, path, async () => {
    const response = await get(SOURCE + '/' + path + '/meta.json');
    if (response.status === 404 || response.status === 403) return null;
    if (!response.ok) throw new Error('配信元の予報情報を取得できませんでした。');
    const meta = await response.json();
    if (source === 'data_spatial' && !meta.completed && !spec.name.startsWith('ncep_gfs') && !globalThis.self?.preparingFrames) return null;
    if (!meta.valid_times?.length && !meta.completed) return null;
    const times = meta.valid_times?.map((time) => Date.parse(time));
    if (Date.parse(meta.reference_time) !== Date.parse(run) || !times?.length || times.length > (spec.varying ? 400 : 120) ||
        !times.every((time, i) => Number.isFinite(time) && time >= Date.parse(run) &&
          (i === 0 || (spec.varying ? time > times[i - 1] : time - times[i - 1] === spec.interval * HOUR))) ||
        !Array.isArray(meta.variables) || !meta.variables.every((name) => /^[a-zA-Z0-9_]+$/.test(name))) {
      throw new Error('配信元の予報時刻や要素一覧が一致しません。');
    }
    if (spec.varying) {
      const allowed = new Set(expectedTimes(spec.name === 'ecmwf_ifs' ? 'ecmwf' : 'gfs', run, false));
      if (times.some(time => !allowed.has(iso(time)))) throw new Error('未定義の予報時刻');
    }
    const variables = new Set(meta.variables);
    if (spec.octahedral && variables.has('temperature_2m') && variables.has('dew_point_2m')) variables.add('relative_humidity_2m');
    const date = times.map(iso);
    return { path, times: spec.name === 'ncep_gfs025' ? date.filter(time =>
      (Date.parse(time) - Date.parse(run)) % (3 * HOUR) === 0) : date, variables,
      complete: source !== 'data_spatial' || meta.completed === true };
  });
  return pending.then((meta) => {
    if ((!meta || !meta.complete) && catalogCache.get(path) === pending) catalogCache.delete(path);
    return meta;
  });
}

function gfsAvailability(run, pair) {
  const unavailable = [];
  const pending = [];
  for (const [domain, label] of [['surface', '地上'], ['upper', '上層']]) {
    const meta = pair[domain]?.archive.meta;
    if (!meta) {
      unavailable.push(label + 'データ全体');
      continue;
    }
    const missing = [];
    let range;
    for (const time of expectedTimes('gfs', run, domain === 'upper')) {
      if (meta.times.includes(time)) {
        range = undefined;
      } else {
        const hour = (Date.parse(time) - Date.parse(run)) / HOUR;
        if (range) range[1] = hour;
        else missing.push(range = [hour, hour]);
      }
    }
    const hours = missing.map(([first, last]) => first === last ? 'FT' + first : 'FT' + first + '〜FT' + last);
    if (hours.length) unavailable.push(label + 'データ ' + hours.join('・'));
    else if (!meta.complete) pending.push(label);
  }
  if (unavailable.length) return '取得元でデータが欠損しています（' + unavailable.join('、') + '）。取得できたデータを表示中です。';
  return pending.length ? '取得元で' + pending.join('・') + 'データの配信完了を確認できていません。' : '';
}

export function dailyForecast(key, run) {
  const specs = SPEC[key];
  const levels = analysisLevels(specs.upper).filter(level => level >= 100 && level <= 1000);
  return loadDaily(key, run, (model, index) => completeColumns(key, model, index, specs, levels));
}

// A prepared map needs only its validated run and timetable at startup.
// Keep the original reader lazy for other elements and missing/corrupt assets.
// These lightweight entries never populate the full source metadata cache.
export function preparedForecast(key, { run, times, frames }) {
  const specs = SPEC[key];
  const pair = {};
  const hasUpper = Object.values(frames).some(frame => frame.upper);
  // A previous read during the surface-only stage may have cached an empty pair.
  if (key === 'ecmwf' && hasUpper) mapRunCache.delete([key, 'data_spatial', run].join('/'));
  const sourceModel = async domain => {
    if (key === 'ecmwf' && domain === 'surface' && !hasUpper) {
      const meta = await openMetadata('data_spatial', specs.surface, run);
      if (meta) return forecastPair(key, run, 'data_spatial', meta, null).surface;
    }
    const full = await getMapRun(key, run);
    if (full[domain]) return full[domain];
    throw new Error('この初期値のデータを取得できません。');
  };
  for (const [domain, spec] of Object.entries(specs)) {
    const upper = domain === 'upper';
    if (upper && !hasUpper) continue;
    const native = upper ? times.filter(end => (Date.parse(end) - Date.parse(run)) % (spec.interval * HOUR) === 0) : times;
    const model = {
      run, grid: spec.grid, interval: spec.interval, layers: { revision: 3 },
      frames: native.filter(end => upper || end !== run).map(end => ({ end })),
    };
    const archive = model.archive = {
      source: 'data_spatial', spec, meta: { times: native }, prepared: true,
      amountHours: end => amountHours(model, end, key),
      reason: () => '',
      frame: async (...args) => (await sourceModel(domain)).archive.frame(...args),
    };
    if (upper) model.levels = Object.fromEntries(spec.levels.map(level => [level, {}]));
    else if (times.length > 1) {
      model.rain_series = {};
      if (mixedCadence(key)) archive.period = async field => (await sourceModel(domain)).archive.period(field);
      else archive.rainSeries = async () => (await sourceModel(domain)).archive.rainSeries();
    }
    pair[domain] = model;
  }
  return pair;
}

export async function openHistory(key, { run, source = 'data_spatial' }, refresh = false) {
  const specs = SPEC[key];
  const mapKey = [key, source, run].join('/');
  if (refresh) {
    for (const { name } of Object.values(specs)) catalogCache.delete(source + '/' + name + '/' + runPath(run));
    mapRunCache.delete(mapKey);
  }
  const [surfaceMeta, upperMeta] = await Promise.all([
    openMetadata(source, specs.surface, run), openMetadata(source, specs.upper, run),
  ]);
  if (key === 'ecmwf' && (!surfaceMeta || !upperMeta)) return {};
  const pair = forecastPair(key, run, source, surfaceMeta, upperMeta);
  if (refresh) await cached(mapRunCache, 8, mapKey, () => pair);
  return pair;
}

function forecastPair(key, run, source, surfaceMeta, upperMeta) {
  const specs = SPEC[key];
  if (key === 'gfs' && upperMeta?.variables.has('pressure_msl')) surfaceMeta?.variables.add('pressure_msl');
  const pair = {};
  for (const [domain, meta] of Object.entries({ surface: surfaceMeta, upper: upperMeta })) {
    if (!meta) continue;
    const spec = specs[domain];
    const upper = domain === 'upper';
    const runModel = {
      run, grid: spec.grid, interval: spec.interval,
      frames: meta.times.filter((end) => upper || end !== run).map((end) => ({ end })),
      layers: { revision: 3 },
    };
    if (!runModel.frames.length) continue;
    if (upper) {
      runModel.levels = Object.fromEntries(spec.levels
        .filter((level) => Object.values(UPPER).some(([name]) => meta.variables.has(name + '_' + level + 'hPa')))
        .map((level) => [level, {}]));
    }
    const missing = upper ? spec.levels.filter((level) => !runModel.levels[level]) : [];
    const archive = {
      source, missing, spec, meta,
      amountHours: (end) => amountHours(runModel, end, key),
      reason: (level, element) => unavailable(runModel, level, element),
      frame: (level, element, end) => archiveFrame(key, runModel, pair, level, element, end),
    };
    runModel.archive = archive;
    if (!upper && meta.variables.has('precipitation') && (mixedCadence(key) || meta.complete)) {
      runModel.rain_series = {};
      if (mixedCadence(key)) archive.period = (field) => mixedPeriod(key, runModel, field);
      else archive.rainSeries = () => rainSeries(key, runModel);
    }
    pair[domain] = runModel;
  }
  if (pair.surface) {
    const needed = (key === 'gfs' ? LEVELS : specs.upper.levels).filter((level) => level >= 300);
    const missing = needed.filter((level) => [
      'temperature_' + level + 'hPa', 'relative_humidity_' + level + 'hPa',
    ].some((name) => !upperMeta?.variables.has(name)));
    pair.surface.archive.pwReason = missing.length
      ? '可降水量は描画できません。' + missing.join('・') + ' hPa の気温・湿度の組が揃っていません。'
      : ['temperature_2m', 'relative_humidity_2m', 'pressure_msl'].some((name) => !surfaceMeta.variables.has(name))
        ? '可降水量は描画できません。地上の気温・湿度・海面更正気圧の組が揃っていません。' : '';
    if (!pair.surface.archive.pwReason) pair.surface.pw_series = {};
  }
  if (key === 'gfs' && (pair.surface || pair.upper)) pair.missingData = gfsAvailability(run, pair);
  return pair;
}

function inputs(element) {
  const moisture = surfaceMoistureInputs(element) ?? upperMoistureInputs(element);
  if (moisture) return moisture;
  if (element === 'wind' || element.endsWith('vorticity')) return ['u', 'v'];
  if (element === 'theta_e' || element === 'wet_area') return ['upper_temperature', 'upper_humidity'];
  if (element === 'snow' || element === 'rain_snow' || element === 'snow_total') return ['rain', 'temperature'];
  if (element === 'rain_total') return ['rain'];
  return [element];
}

function variable(field, level) {
  return level ? UPPER[field]?.[0] + '_' + level + 'hPa' : SURFACE[field]?.[0];
}

function unavailable(model, level, element) {
  const { meta, pwReason } = model.archive;
  if (element === 'pw') return pwReason;
  if (level && !model.levels[level]) return level + ' hPa はこの初期値で配信されていません。';
  const missing = inputs(element).filter((field) => !meta.variables.has(variable(field, level)));
  if (!missing.length) return '';
  if (upperMoistureInputs(element)) {
    return 'この気圧面の' + missing.map((field) => field === 'upper_temperature' ? '気温' : '湿度').join('・') + 'データなし';
  }
  return '必要な配信データなし（' + missing.map((field) => variable(field, level)).join('、') + '）';
}

function sourceRead(request, signal) {
  signal?.throwIfAborted();
  if (!worker) {
    worker = new Worker(new URL('./om-codec/worker.js?v=model-sites-1', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: { id, fields, error } }) => {
      const pending = requests.get(id);
      if (!pending) return;
      pending.clear();
      if (error) pending.reject(new Error(error));
      else pending.resolve(fields);
    };
    worker.onerror = () => {
      worker.terminate();
      worker = undefined;
      for (const { clear, reject } of requests.values()) {
        clear();
        reject(new Error('OM decoder unavailable'));
      }
      requests.clear();
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    function clear() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      requests.delete(id);
    }
    function cancel(error) {
      clear();
      worker?.postMessage({ id, cancel: true });
      reject(error);
    }
    const abort = () => cancel(signal.reason);
    const timeout = typeof window === 'undefined' && request.ends?.length > 1 ? 240000 : 45000;
    const timer = setTimeout(() => cancel(new Error('OM request timed out')), timeout);
    requests.set(id, { resolve, reject, clear });
    signal?.addEventListener('abort', abort, { once: true });
    worker.postMessage({ id, request });
  });
}

function readSource(model, names, ends, runBased, ranges, precipitationSeries = false, signal) {
  const { source, spec, meta } = model.archive;
  const common = gridRequest(spec, model.run, ends, ranges);
  if (!runBased && source === 'data_spatial' && !spec.regional) {
    return sourceRead({ ...common, names, path: meta.path + '/' + validPath(ends[0]),
      whole: spec.name.startsWith('jma_msm'), mode: 'spatial' }, signal);
  }
  const folder = 'data_run/' + spec.name + '/' + runPath(model.run);
  return Promise.all(names.map((name) => sourceRead({
    ...common, names: [name], path: spec.regional ? meta.files[name] : folder + '/' + name + '.om',
    mode: precipitationSeries ? 'series' : 'run',
  }, signal))).then((results) => Object.assign({}, ...results));
}

async function pressureOnGfsSurface(run, source, ranges, ends, series) {
  const spec = SPEC.gfs.upper;
  const meta = await openMetadata(source, spec, run);
  if (!meta?.variables.has('pressure_msl')) throw new Error('GFSの海面更正気圧がありません。');
  const [west, south, dx, dy] = SPEC.gfs.surface.grid;
  const [gfsSouth, gfsWest] = spec.bounds;
  const [height, width] = spec.shape;
  const [, , gfsDx, gfsDy] = spec.grid;
  const x = ranges[1].map(n => n - SPEC.gfs.surface.start[1]);
  const y = ranges[0].map(n => n - SPEC.gfs.surface.start[0]);
  const columns = x.map((n, i) => Math.min(width, Math.max(0, Math.floor((west + (n - i) * dx - gfsWest) / gfsDx) + 2 * i)));
  const rows = y.map((n, i) => Math.min(height, Math.max(0, Math.floor((south + (n - i) * dy - gfsSouth) / gfsDy) + 2 * i)));
  const { pressure_msl: pressure } = await readSource({ run, archive: { source, spec, meta } },
    ['pressure_msl'], ends, series, [rows, columns]);
  const sourceWidth = columns[1] - columns[0];
  const result = new Float32Array((x[1] - x[0]) * (y[1] - y[0]) * ends.length);
  let out = 0;
  for (let row = y[0]; row < y[1]; row += 1) for (let col = x[0]; col < x[1]; col += 1) {
    const gx = (west + col * dx - gfsWest) / gfsDx - columns[0];
    const gy = (south + row * dy - gfsSouth) / gfsDy - rows[0];
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const fx = gx - x0;
    const fy = gy - y0;
    const cell = y0 * sourceWidth + x0;
    for (let time = 0; time < ends.length; time += 1) {
      const a = pressure[cell * ends.length + time];
      const b = pressure[(cell + 1) * ends.length + time];
      const c = pressure[(cell + sourceWidth) * ends.length + time];
      const d = pressure[(cell + sourceWidth + 1) * ends.length + time];
      result[out++] = (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
    }
  }
  return result;
}

// Apply the display limit at native times, before interpolation, packing or
// moisture calculations. Invalid samples must not fill in a missing interval.
export function relativeHumidityPercent(value) {
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 100) : NaN;
}

async function sourceGrid(key, model, names, ends, series = false, ranges, useTimeSeries = series) {
  const { spec, source } = model.archive;
  const { start, grid } = spec;
  const window = ranges ?? [[start[0], start[0] + grid[5]], [start[1], start[1] + grid[4]]];
  const humidity = spec.octahedral && names.includes('relative_humidity_2m');
  const msl = spec.name === 'ncep_gfs013' && names.includes('pressure_msl');
  const omega = key === 'gfs' && spec.levels
    ? names.filter((name) => name.startsWith('vertical_velocity_'))
    : [];
  const fields = new Set(names.filter(name => !(humidity && name === 'relative_humidity_2m') && !(msl && name === 'pressure_msl')));
  if (humidity) {
    fields.add('temperature_2m');
    fields.add('dew_point_2m');
  }
  for (const name of omega) fields.add(name.replace('vertical_velocity_', 'temperature_'));
  const [raw, pressure] = await Promise.all([
    fields.size ? readSource(model, [...fields], ends, useTimeSeries, window, series) : {},
    msl ? pressureOnGfsSurface(model.run, source, window, ends, useTimeSeries) : null,
  ]);
  if (humidity) {
    const vapor = (temp) => Math.exp(17.67 * temp / (temp + 243.5));
    raw.relative_humidity_2m = raw.dew_point_2m.map((td, i) =>
      relativeHumidityPercent(100 * vapor(td) / vapor(raw.temperature_2m[i])));
  }
  for (const name of fields) {
    if (!name.startsWith('relative_humidity_')) continue;
    const values = raw[name];
    for (let i = 0; i < values.length; i++) values[i] = relativeHumidityPercent(values[i]);
  }
  if (pressure) raw.pressure_msl = pressure;
  if (spec.name === 'ecmwf_ifs' && fields.has('pressure_msl')) {
    raw.pressure_msl = raw.pressure_msl.map((pascals) => pascals / 100);
  }
  for (const name of omega) {
    const level = Number(name.match(/_(\d+)hPa$/)[1]);
    const temperature = raw['temperature_' + level + 'hPa'];
    raw[name] = raw[name].map((w, i) => -w * 9.80665 * level * 100 / (287.05 * (temperature[i] + 273.15)));
  }
  if (key === 'gfs' && spec.levels) for (const name of names.filter(n => n.startsWith('geopotential_height_'))) {
    raw[name] = raw[name].map((height) => height / UPPER.height[4]);
  }
  return Object.fromEntries(names.map(name => [name, raw[name]]));
}

export function sourceBracket(times, end, intervalHours, interpolate) {
  if (times.includes(end)) return [end];
  if (!interpolate) return [];
  const at = times.findIndex((time) => time > end);
  if (at <= 0 || Date.parse(times[at]) - Date.parse(times[at - 1]) !== intervalHours * HOUR) return [];
  return times.slice(at - 1, at + 1);
}

export function interpolateGrid(before, after, fraction) {
  return Float32Array.from(before, (first, i) => Number.isFinite(first) && Number.isFinite(after[i])
    ? first + fraction * (after[i] - first) : NaN);
}

function weatherTimes(key, model, end) {
  if (!model) return [];
  const { meta, spec } = model.archive;
  const expanded = spec.regional && Date.parse(end) - Date.parse(model.run) > 144 * HOUR;
  return sourceBracket(meta.times, end, expanded ? 6 : spec.interval, interpolatesUpper(key) && Boolean(spec.levels));
}

async function weatherGrid(key, model, names, end) {
  const times = weatherTimes(key, model, end);
  if (!times.length) return null;
  const { meta } = model.archive;
  if (!names.length) return {};
  const read = (time) => cached(timedGridCache, 12, [meta.path, time, ...names].join('/'), () =>
    readAirGrid(key, model, names, time));
  if (times.length === 1) return read(times[0]);
  const [before, after] = await Promise.all(times.map(read));
  const fraction = (Date.parse(end) - Date.parse(times[0])) / (Date.parse(times[1]) - Date.parse(times[0]));
  return Object.fromEntries(names.map((name) => [name, interpolateGrid(before[name], after[name], fraction)]));
}

function getMapRun(key, run) {
  const source = modeFor(Date.parse(run), Date.now());
  return cached(mapRunCache, 8, [key, source, run].join('/'), () => openHistory(key, { run, source }));
}

export async function mapFrame(key, domain, run, level, element, end) {
  if (end === run && needsElapsedTime(element)) return {};
  const pair = await getMapRun(key, run);
  return pair[domain] ? pair[domain].archive.frame(level, element, end) : {};
}

async function surfaceMoisture(key, spec, element, [temperature, humidity, pressure]) {
  const { elevation } = pressure ? await modelTerrain(key, spec) : {};
  return sourceRead({ mode: 'moisture-temperature', element, temperature, humidity, pressure, elevation });
}

function upperMoisture(element, level, [temperature, humidity], scale) {
  return sourceRead({ mode: 'moisture-temperature', element, temperature, humidity, level, scale });
}

async function bundledMoistureInputs(key, model, level, end, names, grid) {
  const position = model.frames.findIndex((frame) => frame.end === end);
  if (position < 0 || !grid.every((value, i) => Math.abs(value - model.grid[i]) < 1e-8)) return null;
  return layerFile(model, key, level).then((file) => {
    const start = position * file.gridSize;
    return Promise.all(names.map(async (field) => {
      const values = await file.load(field);
      // Copy only the selected forecast frame when passing it to the worker.
      return values.slice(start, start + file.gridSize);
    }));
  }).catch(() => null);
}

export async function surfaceMoistureFrame(key, model, element, end) {
  const spec = SPEC[key].surface;
  const packed = await bundledMoistureInputs(key, model, undefined, end, surfaceMoistureInputs(element), spec.grid);
  if (packed) return surfaceMoisture(key, spec, element, packed);
  return { ...await mapFrame(key, 'surface', model.run, undefined, element, end), grid: spec.grid };
}

export async function upperMoistureFrame(key, model, level, element, end) {
  const { grid } = SPEC[key].upper;
  const packed = await bundledMoistureInputs(key, model, level, end, upperMoistureInputs(element), grid);
  if (packed?.[0].some((value, i) => value !== MISSING && packed[1][i] > 0)) {
    return upperMoisture(element, level, packed, 10);
  }
  return { ...await mapFrame(key, 'upper', model.run, level, element, end), grid };
}

export async function weatherCloudFrame(key, run, end) {
  const { surface } = await getMapRun(key, run);
  if (!surface) return {};
  const fields = WEATHER_CLOUD_FIELDS.filter((field) => surface.archive.meta.variables.has(SURFACE[field][0]));
  const raw = await weatherGrid(key, surface, fields.map((field) => SURFACE[field][0]), end);
  return raw ? Object.fromEntries(fields.map((field) => [field, quantize(raw[SURFACE[field][0]], SURFACE[field])])) : {};
}

function gridMissing(error) {
  return /Unavailable OM forecast time|Missing variable|HTTP (403|404)|No valid data cells/i.test(error.message);
}

export async function pointElevation(key) {
  return (await modelTerrain(key, SPEC[key].surface)).elevation;
}

function modelTerrain(key, spec) {
  const { name, shape, start: [row, col], grid } = spec;
  return cached(rawCache, 18, key + '/terrain', () => sourceRead({
    path: 'data/' + name + '/static/HSURF.om', mode: 'terrain', whole: key === 'msm',
    shape, names: ['elevation'], ranges: [[row, row + grid[5]], [col, col + grid[4]]],
    octahedral: spec.octahedral ? grid : null,
  }));
}

function pressureAtModelSurface(msl, temperature, elevation) {
  const kelvin = temperature + 273.15;
  return msl * (kelvin / (kelvin + .0065 * elevation)) ** (9.80665 / (287.05 * .0065));
}

function quantize(raw, [, scale, min, max, factor = 1]) {
  const result = new Int16Array(raw.length);
  for (let i = 0; i < result.length; i += 1) {
    const value = raw[i] * factor;
    result[i] = value >= min && value <= max ? Math.round(value * scale) : MISSING;
  }
  return result;
}

export const PROFILE_LAST_HOUR = 39;

function gridRequest(spec, run, ends, ranges) {
  return { shape: spec.shape, bounds: spec.bounds, run: Date.parse(run) / 1000,
    ends: ends.map((end) => Date.parse(end) / 1000), ranges, octahedral: spec.octahedral ? spec.grid : null };
}

async function batch(items, read, signal, onBatch) {
  for (let i = 0; i < items.length; i += 4) {
    signal?.throwIfAborted();
    await Promise.all(items.slice(i, i + 4).map(read));
    signal?.throwIfAborted();
    onBatch?.(i + 4);
  }
  signal?.throwIfAborted();
}

export async function pointFields(key, domain, run, point, fields, [minLevel, maxLevel], signal,
  lastHour = PROFILE_LAST_HOUR, { from = 0, through = lastHour, spatialFirst = false, onProgress, upperSnow = false } = {}) {
  const spec = SPEC[key][domain];
  const cell = cellIndex(spec.grid, point);
  const rowLevels = analysisLevels(spec)?.filter((level) => level >= minLevel && level <= maxLevel) ?? [null];
  const rows = rowLevels.map((level) => ({ level, fields: {} }));
  if (!cell || !fields.length) return { rows, cell, failed: false };
  const runTime = Date.parse(run);
  const row = Math.floor(cell.index / spec.grid[4]) + spec.start[0];
  const col = cell.index % spec.grid[4] + spec.start[1];
  const ranges = [[row, row + 1], [col, col + 1]];
  let failed = false;
  const surfacePressure = domain === 'surface' && fields.includes('surface_pressure');
  const sourceFields = surfacePressure
    ? [...new Set([...fields.filter((field) => field !== 'surface_pressure'), 'pressure', 'temperature'])]
    : fields;
  const terrain = surfacePressure ? modelTerrain(key, spec).catch(() => {
    failed = true;
    return null;
  }) : null;
  const metadata = async (source) => {
    try {
      const meta = await openMetadata(source, spec, run);
      if (meta && key === 'gfs' && domain === 'surface') {
        const upper = await openMetadata(source, SPEC.gfs.upper, run);
        if (upper?.variables.has('pressure_msl')) meta.variables.add('pressure_msl');
      }
      return meta;
    } catch {
      failed = true;
      return null;
    }
  };
  const [series, spatial] = await Promise.all([metadata('data_run'), metadata('data_spatial')]);
  signal.throwIfAborted();
  const fieldsToRead = rows.flatMap(({ level, fields: values }) => sourceFields.map((field) => {
    const samples = new Int16Array(lastHour + 1).fill(MISSING);
    values[field] = samples;
    return { name: variable(field, level), field, samples, format: (level ? UPPER : SURFACE)[field] };
  }));
  const hour = (end) => (Date.parse(end) - runTime) / HOUR;
  const covers = (field, end) => hour(end) >= from && hour(end) <= through && (field !== 'rain' || hour(end) > 0);
  const readSeries = () => batch(fieldsToRead.filter(({ name }) => series?.variables.has(name)), async (entry) => {
    const { name, field, samples, format, read } = entry;
    const ends = series.times.filter((end) => covers(field, end) && !read?.has(end));
    if (!ends.length) return;
    try {
      const model = { run, archive: { source: 'data_run', spec, meta: series } };
      const result = await sourceGrid(key, model, [name], ends, false, ranges, true);
      const values = quantize(result[name], format);
      ends.forEach((end, i) => { samples[hour(end)] = values[i]; });
      entry.read = new Set([...(read ?? []), ...ends]);
    } catch {
      failed = true;
    }
  }, signal);
  const interpolate = interpolatesUpper(key) && domain === 'upper';
  const result = () => ({
    rows: interpolate ? rows.map(({ level, fields: values }) => ({
      level,
      fields: Object.fromEntries(Object.entries(values).map(([field, samples]) => [field, needsElapsedTime(field)
        ? samples : interpolatePointSeries(samples, spec.interval, spec.regional ? 144 : Infinity)])),
    })) : rows,
    cell, failed,
  });
  async function readSpatial() {
    const remaining = (spatial?.times ?? []).filter((end) => hour(end) >= from && hour(end) <= through).map((end) => ({
      end,
      fields: fieldsToRead.filter(({ name, field, read }) => spatial.variables.has(name) && covers(field, end) && !read?.has(end)),
    })).filter(({ fields }) => fields.length);
    const publish = onProgress && ((position) => {
      const next = remaining[position]?.end;
      // The hourly values before the next native upper-air frame may still depend on it.
      const readyThrough = next ? hour(next) - (interpolate ? spec.interval : 1) : through;
      if (readyThrough >= from) onProgress(result(), readyThrough);
    });
    publish?.(0);
    await batch(remaining, async ({ end, fields }) => {
      const model = { run, archive: { source: 'data_spatial', spec, meta: spatial } };
      const chunks = [];
      const size = spatialFirst ? 24 : fields.length;
      for (let i = 0; i < fields.length; i += size) chunks.push(fields.slice(i, i + size));
      await Promise.all(chunks.map(async (chunk) => {
        try {
          const values = await sourceGrid(key, model, chunk.map(({ name }) => name), [end], false, ranges);
          for (const entry of chunk) {
            entry.samples[hour(end)] = quantize(values[entry.name], entry.format)[0];
            if (spatialFirst) (entry.read ??= new Set()).add(end);
          }
        } catch {
          failed = true;
        }
      }));
    }, signal, publish);
  }
  if (spatialFirst) { await readSpatial(); await readSeries(); }
  else { await readSeries(); await readSpatial(); }
  if (terrain) {
    const terrainGrid = await terrain;
    signal.throwIfAborted();
    const elevation = terrainGrid?.elevation[cell.index];
    const ground = rows[0].fields;
    if (Number.isFinite(elevation)) {
      const values = Float64Array.from(ground.pressure, (_, hour) =>
        pressureAtModelSurface(fieldAt(ground.pressure, hour), fieldAt(ground.temperature, hour), elevation));
      ground.surface_pressure = quantize(values, [null, 10, 400, 1150]);
    }
  }
  if (domain === 'surface' && upperSnow) {
    const ground = rows[0].fields;
    ground.snow_upper = pointSnowSeries(ground.rain);
    await completePointSnow(key, run, cell, ground, expectedTimes(key, run, false), signal)
      .catch(() => signal.throwIfAborted());
  }
  return result();
}

function interpolatePointSeries(samples, interval, threeHourLimit) {
  return Float32Array.from(samples, (value, hour) => {
    const step = hour > threeHourLimit ? 6 : interval;
    const offset = hour % step;
    if (!offset) return value;
    const before = samples[hour - offset];
    const after = samples[hour + step - offset];
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === MISSING || after === MISSING) return MISSING;
    return before + (after - before) * offset / step;
  });
}

export async function marinePointFields(key, run, point, seaAt, signal, lastHour) {
  const { grid } = SPEC[key].surface;
  const center = cellIndex(grid, point);
  if (!center) return null;
  const [, , dx, dy] = grid;
  const [lon, lat] = center.coordinates;
  const lonScale = Math.cos(point[1] * Math.PI / 180);
  const candidates = [-1, 0, 1].flatMap((row) => [-1, 0, 1].map((col) => [lon + col * dx, lat + row * dy]))
    .filter((candidate) => cellIndex(grid, candidate))
    .sort((a, b) => distance(a) - distance(b));
  function distance([x, y]) {
    return Math.hypot((x - point[0]) * lonScale, y - point[1]);
  }
  let lookupFailed = false;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    const marine = await seaAt(candidate).catch(() => { lookupFailed = true; return false; });
    signal.throwIfAborted();
    if (marine) return pointFields(key, 'surface', run, candidate, ['pressure', 'temperature', 'humidity'], [0, 0], signal, lastHour);
  }
  if (lookupFailed) throw new Error('Marine grid lookup unavailable');
  return null;
}

export function surfaceTemperatureSeries(key, run, ends) {
  return cached(temperatureSeriesCache, 1, key + '/' + run + '/' + ends.join(','), async () => {
    const spec = SPEC[key].surface;
    const [, , , , width, height] = spec.grid;
    const [row, col] = spec.start;
    const ranges = [[row, row + height], [col, col + width]];
    const [name] = SURFACE.temperature;
    try {
      const series = await openMetadata('data_run', spec, run);
      if (!series?.variables.has(name)) throw new Error('Temperature series unavailable');
      const model = { run, archive: { source: 'data_run', spec, meta: series } };
      const result = await sourceGrid(key, model, [name], ends, false, ranges, true);
      return quantize(result[name], SURFACE.temperature);
    } catch {
      const spatial = await openMetadata('data_spatial', spec, run);
      if (!spatial?.variables.has(name) || !ends.every((end) => spatial.times.includes(end))) {
        throw new Error('Temperature series unavailable');
      }
      const count = ends.length;
      const temperatures = new Int16Array(width * height * count);
      await batch(ends, async (end) => {
        const i = ends.indexOf(end);
        const model = { run, archive: { source: 'data_spatial', spec, meta: spatial } };
        const result = await sourceGrid(key, model, [name], [end], false, ranges);
        const values = quantize(result[name], SURFACE.temperature);
        for (let cell = 0; cell < values.length; cell += 1) temperatures[cell * count + i] = values[cell];
      });
      return temperatures;
    }
  });
}

function archiveFrame(key, model, pair, level, element, end) {
  const { source } = model.archive;
  if (end === model.run && needsElapsedTime(element)) return {};
  const showSnow = element === 'snow' || element === 'rain_snow';
  if (!tileCache.has(model)) tileCache.set(model, new Map());
  return cached(tileCache.get(model), 14, [end, level, showSnow ? 'snow' : element].join('/'), async () => {
    const unavailable = model.archive.reason(level, element);
    if (unavailable) {
      if (end === model.run) return {};
      throw new Error(unavailable);
    }
    try {
      if (element === 'pw') return await water(key, pair, end);
      const names = inputs(element);
      const raw = element === 'rain' || showSnow ? await precipitationGrid(key, model, end)
        : await weatherGrid(key, model, names.map((field) => variable(field, level)), end);
      if (!raw) return {};
      if (showSnow && !raw.temperature_2m) {
        if (element === 'rain_snow') return { rain: quantize(raw.precipitation, SURFACE.rain), snowUnavailable: true };
        throw new Error('この予報時刻の地上気温がありません。');
      }
      if (upperMoistureInputs(element)) {
        // Keep the original humidity precision on dry upper pressure surfaces.
        return await upperMoisture(element, level, names.map((field) => raw[variable(field, level)]), 1);
      }
      const packed = names.map((field) => quantize(raw[variable(field, level)], (level ? UPPER : SURFACE)[field]));
      const [first, second] = packed;
      if (!packed.every((values) => values.some((value) => value !== MISSING))) {
        throw new Error('No valid data cells');
      }
      if (surfaceMoistureInputs(element)) return await surfaceMoisture(key, model.archive.spec, element, packed);
      if (element === 'wind') return { u: first, v: second };
      if (element.endsWith('vorticity')) return { [element]: relativeVorticity(model.grid, first, second, element) };
      if (element === 'theta_e') return { theta_e: equivalentPotentialTemperature(level, first, second) };
      if (element === 'wet_area') return { wet_area: dewpointDepression(first, second) };
      if (showSnow) return { rain: first, snow: snowGrid(first, second) };
      return { [element]: first };
    } catch (error) {
      if (upperMoistureInputs(element) && error.message === 'No valid data cells') {
        throw new Error('この時刻の配信値から露点温度・湿球温度を算出できません。', { cause: error });
      }
      const missing = gridMissing(error);
      if (missing && (end === model.run || !model.archive.meta.times.includes(end))) return {};
      const reason = missing ? 'この予報時刻に必要な格子データがありません。'
        : '気象データを取得できませんでした。もう一度選択してください。';
      throw new Error(source + ' · ' + reason, { cause: error });
    }
  });
}

function rainSeries(key, model) {
  return cached(rainSeriesCache, 1, model.archive.meta.path, async () => {
    const ends = model.frames.map((frame) => frame.end);
    const { precipitation } = await sourceGrid(key, model, ['precipitation'], ends, true);
    const gridSize = model.grid[4] * model.grid[5];
    const rain = new Int16Array(precipitation.length);
    for (let i = 0; i < gridSize; i += 1) for (let t = 0; t < ends.length; t += 1) {
      const value = precipitation[i * ends.length + t];
      rain[t * gridSize + i] = value >= 0 && value <= 1000 ? Math.round(value * 10) : MISSING;
    }
    return { times: [model.run, ...ends], gridSize, rain };
  });
}

function mixedPeriod(key, model, field) {
  const { run, grid, archive: { spec, source, meta } } = model;
  const times = [run, ...model.frames.map(({ end }) => end)];
  const expected = expectedTimes(key, run, false);
  const gridSize = grid[4] * grid[5];
  const [row, col] = spec.start;
  const window = [[row, row + grid[5]], [col, col + grid[4]]];
  const snow = field === 'snow_total';
  const names = snow ? ['precipitation', 'temperature_2m'] : ['precipitation'];
  const totalForRange = snow ? totalSnowfall : totalPrecipitation;

  async function readRun(ends, signal) {
    const series = source === 'data_run' ? meta : await openMetadata('data_run', spec, run);
    if (!series || names.some((name) => !series.variables.has(name)) || ends.some((time) => !series.times.includes(time))) {
      throw new Error('積算に必要な予報時刻のデータがありません。');
    }
    const runModel = { run, archive: { spec, source: 'data_run', meta: series } };
    const reads = await Promise.allSettled(names.map((name) =>
      readSource(runModel, [name], ends, true, window, name === 'precipitation', signal)));
    const failed = reads.find((read) => read.status === 'rejected');
    if (failed) throw failed.reason;
    const raw = Object.assign({}, ...reads.map(({ value }) => value));
    const packedRain = quantize(raw.precipitation, SURFACE.rain);
    const rain = new Int16Array(packedRain.length);
    for (let cell = 0; cell < gridSize; cell += 1) for (let i = 0; i < ends.length; i += 1) {
      rain[i * gridSize + cell] = packedRain[cell * ends.length + i];
    }
    return { rain, temperature: snow ? quantize(raw.temperature_2m, SURFACE.temperature) : undefined };
  }

  return { times, async total(start, end, signal, onProgress) {
    const nativeStart = expected.indexOf(times[start]);
    const selected = times.slice(start + 1, end + 1);
    if (nativeStart < 0 || !selected.length || selected.length !== end - start ||
        selected.some((time, i) => time !== expected[nativeStart + i + 1])) {
      throw new Error('選択した期間に配信データのない時刻があります。');
    }
    if (names.some((name) => !meta.variables.has(name))) {
      throw new Error('積算に必要な地上の予報データがありません。');
    }
    const totals = snow ? new Float64Array(gridSize) : new Int32Array(gridSize);
    const controller = new AbortController();
    const reading = AbortSignal.any([signal, controller.signal]);
    const chunkSize = source === 'data_spatial' ? 4 : 12;
    try {
      for (let offset = 0; offset < selected.length; offset += chunkSize) {
        reading.throwIfAborted();
        const ends = selected.slice(offset, offset + chunkSize);
        if (source === 'data_spatial') {
          const fields = await Promise.all(ends.map(async (time) => {
            try {
              const raw = await readSource(model, names, [time], false, window, false, reading);
              return {
                rain: quantize(raw.precipitation, SURFACE.rain),
                temperature: snow ? quantize(raw.temperature_2m, SURFACE.temperature) : undefined,
              };
            } catch (error) {
              reading.throwIfAborted();
              if (!gridMissing(error)) throw error;
              return readRun([time], reading);
            }
          }));
          fields.forEach((values, i) => totalForRange({
            ...values, gridSize, times: [times[start + offset + i], ends[i]],
          }, 0, 1, totals));
        } else {
          const values = await readRun(ends, reading);
          totalForRange({ ...values, gridSize, times: [times[start + offset], ...ends] }, 0, ends.length, totals);
        }
        onProgress?.(offset + ends.length, selected.length);
      }
      return snow ? Float32Array.from(totals) : totals;
    } finally {
      controller.abort();
    }
  } };
}

// Index maps use the same run and valid time from both grids.
async function readIndexInputs(key, run, end, kind, parcel) {
  const pair = await getMapRun(key, run);
  const { surface, upper } = pair;
  if (!weatherTimes(key, surface, end).length || !weatherTimes(key, upper, end).length) return null;
  if (kind === 'pw') {
    if (surface.archive.pwReason) {
      if (end === run) return null;
      throw new Error(surface.archive.pwReason);
    }
    return water(key, pair, end);
  }

  const isobaric = parcel?.startsWith('p');
  const showalter = SHOWALTER_LEVELS[kind];
  const groundNames = ['temperature_2m', 'pressure_msl'];
  if (!showalter && !isobaric) groundNames.push('relative_humidity_2m');
  const airVariables = upper.archive.meta.variables;
  const temperature = (p) => 'temperature_' + p + 'hPa';
  const humidity = (p) => 'relative_humidity_' + p + 'hPa';
  const hasLevel = (p) => airVariables.has(temperature(p)) && (p < 300 || airVariables.has(humidity(p)));
  const launchPressure = isobaric ? Number(parcel.slice(1)) : null;
  let required = showalter ?? LEVELS;
  if (kind === 'lcl') {
    required = isobaric ? [launchPressure] : parcel === 'sfc' ? [] : LEVELS.filter((p) => p >= 300);
  }
  const levels = showalter || (kind === 'lcl' && (isobaric || parcel === 'sfc')) ? required
    : analysisLevels(upper.archive.spec).filter((p) => hasLevel(p) && (kind !== 'lcl' || p >= 300));
  const upperNames = levels.flatMap((p) => [temperature(p), ...(
    (showalter ? p === showalter[0] : airVariables.has(humidity(p))) ? [humidity(p)] : [])]);
  const needsHumidity = (p) => showalter ? p === showalter[0] : p >= 300;
  const missing = [...new Set([...required, ...(isobaric ? [launchPressure] : [])])]
    .filter((p) => !airVariables.has(temperature(p)) || (needsHumidity(p) && !airVariables.has(humidity(p))));
  if (missing.length || groundNames.some((name) => !surface.archive.meta.variables.has(name))) {
    if (end === run) return null;
    throw new Error(missing.length
      ? missing.join('・') + ' hPa の必要な気温・湿度が配信されていません。'
      : '地上の計算に必要なデータが配信されていません。');
  }
  const [ground, { elevation }, air] = await Promise.all([
    weatherGrid(key, surface, groundNames, end),
    modelTerrain(key, surface.archive.spec),
    weatherGrid(key, upper, upperNames, end),
  ]);
  return { grid: upper.grid, groundGrid: surface.grid, ground, elevation, air, levels };
}

async function readAirGrid(key, upper, names, end) {
  if (!names.length) return {};
  if (key === 'gfs' && upper.archive.spec.levels && names.length > 6) {
    const chunks = [];
    for (let i = 0; i < names.length; i += 6) chunks.push(names.slice(i, i + 6));
    const fields = {};
    await batch(chunks, async (chunk) => Object.assign(fields, await sourceGrid(key, upper, chunk, [end])));
    return fields;
  }
  if (upper.archive.source === 'data_spatial' && !upper.archive.spec.regional) return sourceGrid(key, upper, names, [end]);
  const air = {};
  for (let i = 0; i < names.length; i += 4) {
    Object.assign(air, await sourceGrid(key, upper, names.slice(i, i + 4), [end]));
  }
  return air;
}

function calculateIndexRows(inputs, kind, parcel, firstRow, lastRow, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const calculator = new Worker(new URL('./index-grid.js?v=cin-ssi', import.meta.url), { type: 'module' });
    function finish(callback, value) {
      calculator.terminate();
      signal.removeEventListener('abort', abort);
      callback(value);
    }
    const abort = () => finish(reject, signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    calculator.onmessage = ({ data: { fields, error } }) => error
      ? finish(reject, new Error(error)) : finish(resolve, fields);
    calculator.onerror = () => finish(reject, new Error('指数の計算を開始できませんでした。'));
    calculator.postMessage({ ...inputs, kind, parcel, firstRow, lastRow });
  });
}

async function calculateIndex(inputs, kind, parcel, signal) {
  const [,,,, width, height] = inputs.grid;
  if (parcel !== 'mu' || width * height < 10000) {
    return calculateIndexRows(inputs, kind, parcel, 0, height, signal);
  }
  const count = Math.min(4, navigator.hardwareConcurrency || 2);
  const tasks = new AbortController();
  const combined = AbortSignal.any([signal, tasks.signal]);
  try {
    const strips = await Promise.all(Array.from({ length: count }, (_, i) => {
      const first = Math.floor(i * height / count);
      const last = Math.floor((i + 1) * height / count);
      return calculateIndexRows(inputs, kind, parcel, first, last, combined).then((fields) => ({ first, fields }));
    }));
    return Object.fromEntries(Object.keys(strips[0].fields).map((field) => {
      const values = new Float32Array(width * height);
      for (const { first, fields } of strips) values.set(fields[field], first * width);
      return [field, values];
    }));
  } finally {
    tasks.abort();
  }
}

export async function indexFrame(key, run, end, element, signal) {
  const [field, parcel] = element.split('_');
  const kind = ['cape', 'cin', 'lfc', 'el'].includes(field) ? 'convection' : field;
  const frame = [key, run, end].join('/');
  const resultKey = [frame, kind, parcel].join('/');
  let fields = indexFieldsCache.get(resultKey);
  if (!fields) {
    const inputKey = [frame, kind, parcel?.startsWith('p') ? (kind === 'lcl' ? parcel : 'pressure')
      : kind === 'lcl' && parcel === 'sfc' ? 'surface' : 'ground'].join('/');
    try {
      const inputs = await cached(indexInputsCache, 2, inputKey, () => readIndexInputs(key, run, end, kind, parcel));
      signal.throwIfAborted();
      if (inputs === null) return {};
      if (kind === 'pw') return inputs;
      fields = await calculateIndex(inputs, kind, parcel, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (gridMissing(error)) return {};
      if (/[ぁ-ん一-龯]/.test(error.message)) throw error;
      throw new Error('指数の入力データを取得または計算できませんでした。時間をおいて選び直してください。', { cause: error });
    }
    indexFieldsCache.set(resultKey, fields);
    if (indexFieldsCache.size > 8) indexFieldsCache.delete(indexFieldsCache.keys().next().value);
  }
  return { [element]: fields[field] };
}

function terrainElevation(key, grid) {
  return cached(terrainCache, 6, key, async () => {
    if (mixedCadence(key)) {
      const { grid: fineGrid } = SPEC.msm.surface;
      const fine = (await terrainElevation('msm', fineGrid)).map(height => height === MISSING ? NaN : height);
      const [west, south, dx, dy, width, height] = grid;
      return Float32Array.from({ length: width * height }, (_, i) => {
        const point = [west + i % width * dx, south + Math.floor(i / width) * dy];
        return gridSample(fineGrid, point)(fine);
      });
    }
    const data = await cached(terrainCache, 6, 'terrain', async () => {
      const response = await get(new URL('./terrain.json?v=lake-levels-gsm-hourly', import.meta.url));
      if (!response.ok) throw new Error('実標高データを取得できませんでした。');
      return response.json();
    });
    const model = data.models?.[key];
    if (data.schema !== 1 || model?.grid?.length !== 6 || !grid.every((value, i) => value === model.grid[i]) ||
        !Array.isArray(model.cells) || model.cells.length % 2) throw new Error('実標高の格子が一致しません。');
    const values = new Float32Array(grid[4] * grid[5]);
    let start = 0;
    for (let i = 0; i < model.cells.length; i += 2) {
      const end = model.cells[i];
      const height = model.cells[i + 1];
      if (!Number.isInteger(end) || end <= start || end > values.length || !Number.isFinite(height) ||
          (height !== MISSING && (height < -500 || height > 9000))) throw new Error('実標高の格子が不正です。');
      values.fill(height, start, end);
      start = end;
    }
    if (start !== values.length) throw new Error('実標高の格子が途中で途切れています。');
    return values;
  });
}

function calculateSnowFields(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./upper-snow.js?v=surface-icing', import.meta.url), { type: 'module' });
    function finish(callback, result) {
      clearTimeout(timeout);
      worker.terminate();
      callback(result);
    }
    const fail = () => finish(reject, new Error('降雪（上空考慮）と降水相を計算できませんでした。'));
    const timeout = setTimeout(fail, 15000);
    worker.onmessage = ({ data }) => finish(resolve, data);
    worker.onerror = worker.onmessageerror = fail;
    worker.postMessage(input);
  });
}

const snowInputNames = (p) => [variable('upper_temperature', p), variable('height', p)];

function precipitationGrid(key, surface, end) {
  const names = ['precipitation', 'temperature_2m'].filter((name) => surface.archive.meta.variables.has(name));
  const read = () => weatherGrid(key, surface, ['precipitation'], end);
  return names.length === 2 ? weatherGrid(key, surface, names, end).catch(read) : read();
}

function snowLevels(upper) {
  return analysisLevels(upper.archive.spec)
    .filter((p) => snowInputNames(p).every((name) => upper.archive.meta.variables.has(name)));
}

export function upperSnowFrame(key, run, end) {
  return cached(upperSnowCache, 5, [key, run, end].join('/'), async () => {
    if (end === run) return {};
    const { surface, upper } = await getMapRun(key, run);
    if (!weatherTimes(key, surface, end).length || !weatherTimes(key, upper, end).length) {
      throw new Error('同じ初期値・予報時刻の地上と上層のデータがそろっていません。');
    }
    const levels = snowLevels(upper);
    if (!LEVELS.every((p) => levels.includes(p))) throw new Error('上層の気温と高度がそろっていません。');
    if (!surface.archive.meta.variables.has('precipitation')) throw new Error('この予報時刻に降水量がありません。');
    const [ground, air, elevation] = await Promise.all([
      precipitationGrid(key, surface, end),
      weatherGrid(key, upper, levels.flatMap(snowInputNames), end),
      terrainElevation(key, surface.grid),
    ]);
    const rain = quantize(ground.precipitation, SURFACE.rain);
    const fields = await calculateSnowFields({ grid: surface.grid, upperGrid: upper.grid, air, levels, elevation,
      heightFactor: UPPER.height[4], rain,
      temperature: ground.temperature_2m ? quantize(ground.temperature_2m, SURFACE.temperature) : null });
    return { ...fields, rain, grid: surface.grid };
  });
}

export async function sectionPrecipitationFrame(key, run, end, points, signal) {
  const { upper } = await getMapRun(key, run);
  signal.throwIfAborted();
  if (!upper) throw new Error('降水相に必要な高層データがありません。');
  const levels = snowLevels(upper);
  const [frame, air] = await Promise.all([
    upperSnowFrame(key, run, end),
    weatherGrid(key, upper, levels.flatMap(snowInputNames), end),
  ]);
  signal.throwIfAborted();
  const profiles = points.map((point) => {
    const sample = gridSample(upper.grid, point);
    return levels.map((pressure) => {
      const [temperature, height] = snowInputNames(pressure);
      return { pressure, temperature: sample(air[temperature]), height: sample(air[height]) * UPPER.height[4] };
    });
  });
  return { ...frame, profiles };
}

function pointAirWindow({ grid, start }, [lon, lat]) {
  const [west, south, dx, dy, width, height] = grid;
  const x = (lon - west) / dx;
  const y = (lat - south) / dy;
  if (x < -1e-6 || y < -1e-6 || x > width - 1 + 1e-6 || y > height - 1 + 1e-6) return null;
  const col = Math.min(width - 2, Math.max(0, Math.floor(x)));
  const row = Math.min(height - 2, Math.max(0, Math.floor(y)));
  return {
    grid: [west + col * dx, south + row * dy, dx, dy, 2, 2],
    ranges: [[start[0] + row, start[0] + row + 2], [start[1] + col, start[1] + col + 2]],
  };
}

async function readPointAir(key, upper, times, names, ranges, signal) {
  const { spec, source, meta } = upper.archive;
  const { run } = upper;
  const series = source === 'data_run' ? meta : await openMetadata('data_run', spec, run).catch(() => null);
  if (series && times.every((time) => series.times.includes(time)) && names.every((name) => series.variables.has(name))) {
    const frames = new Map(times.map((time) => [time, {}]));
    try {
      await batch(names, async (name) => {
        const model = { run, archive: { source: 'data_run', spec, meta: series } };
        const { [name]: values } = await sourceGrid(key, model, [name], times, false, ranges, true);
        times.forEach((end, i) => {
          frames.get(end)[name] = Float32Array.from({ length: 4 }, (_, corner) => values[corner * times.length + i]);
        });
      }, signal);
      return frames;
    } catch {
      signal.throwIfAborted();
    }
  }
  const spatial = source === 'data_spatial' ? meta : await openMetadata('data_spatial', spec, run).catch(() => null);
  const frames = new Map();
  if (spatial) {
    await batch(times.filter((time) => spatial.times.includes(time)), async (end) => {
      const model = { run, archive: { source: 'data_spatial', spec, meta: spatial } };
      const fields = await sourceGrid(key, model, names, [end], false, ranges).catch(() => null);
      if (fields) frames.set(end, fields);
    }, signal);
  }
  return frames;
}

function pointSnowSeries(rain) {
  return Float32Array.from(rain, (value) => value === 0 ? 0 : MISSING);
}

async function completePointSnow(key, run, cell, fields, times, signal) {
  const fieldsAt = (end) => (Date.parse(end) - Date.parse(run)) / HOUR;
  const wet = times.filter((time) => fields.rain[fieldsAt(time)] > 0);
  if (!wet.length) return;
  const { upper, surface } = await getMapRun(key, run);
  if (!upper || !surface) return;
  const levels = snowLevels(upper);
  if (!LEVELS.every((p) => levels.includes(p))) return;
  const window = pointAirWindow(upper.archive.spec, cell.coordinates);
  if (!window) return;
  const needed = new Set(wet.flatMap((time) => weatherTimes(key, upper, time)));
  if (!needed.size) return;
  // The OM reader takes a contiguous time range. Fetch only the four cells used by the map's interpolation.
  const ordered = [...needed].sort();
  const nativeTimes = upper.archive.meta.times.filter((time) => time >= ordered[0] && time <= ordered.at(-1));
  const names = levels.flatMap(snowInputNames);
  const [elevation, air] = await Promise.all([
    terrainElevation(key, surface.grid),
    readPointAir(key, upper, nativeTimes, names, window.ranges, signal),
  ]);
  signal.throwIfAborted();
  const grid = [...cell.coordinates, surface.grid[2], surface.grid[3], 1, 1];
  for (const end of wet) {
    const bracket = weatherTimes(key, upper, end);
    const before = air.get(bracket[0]);
    if (!before) continue;
    let inputs = before;
    if (bracket.length === 2) {
      const after = air.get(bracket[1]);
      if (!after) continue;
      const fraction = (Date.parse(end) - Date.parse(bracket[0])) / (Date.parse(bracket[1]) - Date.parse(bracket[0]));
      inputs = Object.fromEntries(names.map((name) => [name, interpolateGrid(before[name], after[name], fraction)]));
    }
    const i = fieldsAt(end);
    const result = calculateUpperSnow({
      grid, upperGrid: window.grid, levels, air: inputs, heightFactor: UPPER.height[4],
      elevation: [elevation[cell.index]], rain: [fields.rain[i]], temperature: [fields.temperature[i]],
    });
    if (fields.precipitation_phase) fields.precipitation_phase[i] = result.precipitation_phase[0];
    fields.snow_upper[i] = result.snow_upper[0];
  }
}

// The latest complete ECMWF profile can still be the preceding cycle
// during surface-first delivery. Only used to bootstrap the paired column
// when the matching surface frames have already rotated out of the cache.
export async function profileGround(run, indices) {
  const key = 'ecmwf';
  const spec = SPEC[key].surface;
  const meta = await openMetadata('data_run', spec, run);
  const times = expectedTimes(key, run, false);
  if (!meta || !times.every(t => meta.times.includes(t))) throw new Error('Profile ground run unavailable');
  const model = { run, archive: { source: 'data_run', spec, meta } };
  const n = times.length;
  const selection = new Int16Array(indices.length * 6 * n).fill(MISSING);
  const fields = ['pressure','temperature','humidity','u','v','rain'];
  for (const [j, field] of fields.entries()) {
    const name = variable(field);
    const offset = field === 'rain' ? 1 : 0;
    const ends = times.slice(offset);
    const values = await sourceGrid(key, model, [name], ends, field === 'rain', undefined, true);
    const series = quantize(values[name], SURFACE[field]);
    for (const [i, cell] of indices.entries()) {
      const start = cell * ends.length;
      selection.set(series.subarray(start, start + ends.length), (i * 6 + j) * n + offset);
    }
  }
  return selection;
}

function fastPart(key, run, point, domain, lastHour, profile = false) {
  const spec = SPEC[key][domain];
  const levels = domain === 'upper' ? analysisLevels(spec).filter(level => level >= 100 && level <= 1000) : [];
  const paired = !preparedTimes(key, run);
  if (paired && !(key === 'ecmwf' && profile)) return;
  return pointBlock(key, run, domain, spec.grid, point, levels, lastHour, paired).catch(() => undefined);
}

// Start I/O during the existing mouse double-click delay. A double click
// still zooms and never opens a stale panel.
export function primePoint(key, run, point, profile, lastHour) {
  fastPart(key, run, point, 'surface', lastHour, profile);
  if (profile) fastPart(key, run, point, 'upper', lastHour, true);
}

export async function previewProfile(key, run, point, hour, lastHour, signal) {
  const [ground, upper] = await Promise.all(['surface','upper'].map(domain =>
    fastPart(key, run, point, domain, lastHour, true)));
  signal.throwIfAborted();
  if (!ground || !upper) return;
  const fields = ground.rows[0].fields;
  fields.surface_pressure = quantize(Float64Array.from(fields.pressure, (_, h) =>
    pressureAtModelSurface(fieldAt(fields.pressure, h), fieldAt(fields.temperature, h), ground.elevation)),
    [null, 10, 400, 1150]);
  if (interpolatesUpper(key)) {
    const spec = SPEC[key].upper;
    for (const row of upper.rows) {
      for (const [name, values] of Object.entries(row.fields)) {
        if (!needsElapsedTime(name)) {
          row.fields[name] = interpolatePointSeries(values, spec.interval, spec.regional ? 144 : Infinity);
        }
      }
    }
  }
  if (!upper.rows.some(row => row.fields.upper_temperature[hour] !== MISSING)) return;
  return { ground, upper, complete: ground.complete && upper.complete };
}

async function mapPoint(key, run, point, end, lastHour) {
  const grid = SPEC[key].surface.grid;
  const cell = cellIndex(grid, point);
  if (!cell) return;
  const selected = (Date.parse(end) - Date.parse(run)) / HOUR;
  const raw = await preparedSurface(key, run, end, grid);
  if (!raw) return;
  const fields = {};
  for (const [name, input] of Object.entries(raw)) {
    const result = new input.constructor(lastHour + 1).fill(MISSING);
    result[selected] = input[cell.index];
    fields[name] = result;
  }
  return { cell, fields, hours: [selected] };
}

export async function pointWeatherForecast(key, run, point, times, signal, onSurface, selected, onPreview) {
  const lastHour = (Date.parse(times.at(-1)) - Date.parse(run)) / HOUR;
  const fast = await fastPart(key, run, point, 'surface', lastHour);
  signal.throwIfAborted();
  if (fast) {
    const data = { cell: fast.cell, fields: fast.rows[0].fields, hours: fast.hours };
    if (!fast.snow) {
      data.pendingUpper = true;
      for (const h of fast.hours) {
        if (data.fields.rain[h] === 0) data.fields.snow_upper[h] = 0;
      }
    }
    if (fast.complete || (key === 'ecmwf' && !fast.snow)) return data;
    onPreview?.(data);
  } else if (selected && preparedTimes(key, run)) {
    const frame = await mapPoint(key, run, point, selected, lastHour).catch(() => null);
    signal.throwIfAborted();
    if (frame) onPreview?.(frame);
  }
  const requested = ['rain', 'temperature', 'u', 'v', 'humidity', ...WEATHER_CLOUD_FIELDS];
  const { rows, cell } = await pointFields(key, 'surface', run, point, requested, [0, 0], signal, lastHour);
  if (!cell) return { cell: null };
  const { fields } = rows[0];
  if (fast && fast.cell.index === cell.index) {
    for (const h of fast.hours) for (const [name, values] of Object.entries(fields)) {
      const ready = fast.rows[0].fields[name]?.[h];
      if (values[h] === MISSING && Number.isFinite(ready)) values[h] = ready;
    }
  }
  fields.precipitation_phase = new Int16Array(lastHour + 1).fill(MISSING);
  fields.snow_upper = pointSnowSeries(fields.rain);
  const forecast = () => ({ cell, fields: { ...fields, weather: classifyWeather(fields, lastHour + 1, 1) } });
  if (fields.rain.some((value) => value > 0)) onSurface?.(forecast());
  await completePointSnow(key, run, cell, fields, times, signal).catch(() => signal.throwIfAborted());
  return forecast();
}

export async function crossSectionFields(key, run, end, signal, { fullColumn = false } = {}) {
  const { surface, upper } = await getMapRun(key, run);
  signal.throwIfAborted();
  if (!weatherTimes(key, surface, end).length || !upper) {
    throw new Error('この時刻には、同じ初期値の地上・上層データがそろっていません。');
  }
  const times = weatherTimes(key, upper, end);
  if (!times.length) throw new Error('この時刻には上層データがありません。');
  const groundNames = ['temperature_2m', 'relative_humidity_2m', 'pressure_msl'];
  if (groundNames.some((name) => !surface.archive.meta.variables.has(name))) {
    throw new Error('地上の気温・湿度・海面更正気圧がそろっていません。');
  }
  const airVariables = upper.archive.meta.variables;
  const levels = fullColumn && key !== 'gfs' ? [...new Set([...airVariables]
    .map(name => /^(?:geopotential_height|temperature|wind_[uv]_component|vertical_velocity)_(\d+)hPa$/.exec(name))
    .filter(Boolean).map(match => Number(match[1])))].sort((a,b) => b-a)
    : analysisLevels(upper.archive.spec).filter(p => fullColumn || p >= 300);
  const names = (p) => ['temperature_' + p + 'hPa', 'relative_humidity_' + p + 'hPa'];
  if (!fullColumn && names(300).some((name) => !airVariables.has(name))) {
    throw new Error('300 hPaの気温・湿度がそろっていません。');
  }
  const airNames = levels.flatMap((p) => [...names(p), ...['u', 'v', 'omega', 'height'].map((field) => variable(field, p))])
    .filter((name) => airVariables.has(name));
  groundNames.push(...[SURFACE.u[0], SURFACE.v[0]].filter((name) => surface.archive.meta.variables.has(name)));
  if (end !== run && surface.archive.meta.variables.has(SURFACE.rain[0])) {
    groundNames.push(SURFACE.rain[0]);
  }
  const [ground, { elevation }, air] = await Promise.all([
    weatherGrid(key, surface, groundNames, end),
    modelTerrain(key, surface.archive.spec),
    weatherGrid(key, upper, airNames, end),
  ]);
  signal.throwIfAborted();
  // Open-Meteo marks sea cells with -999 in its model elevation grids.
  const terrain = fullColumn ? elevation.map(height => height <= -999 ? 0 : height) : elevation;
  return { surfaceGrid: surface.grid, upperGrid: upper.grid, levels, elevation: terrain, ground, air,
    heightFactor: UPPER.height[4], rainHours: amountHours(surface, end, key), interpolated: times.length > 1 };
}

function specificHumidity(pressure, temperature, humidity) {
  const vapor = humidity / 100 * 6.112 * Math.exp(17.67 * temperature / (temperature + 243.5));
  return vapor >= 0 && vapor < pressure ? .622 * vapor / (pressure - .378 * vapor) : NaN;
}

async function water(key, { surface, upper }, end) {
  if (!weatherTimes(key, surface, end).length || !weatherTimes(key, upper, end).length) return {};
  const levels = analysisLevels(upper.archive.spec).filter(level => level >= 300 && upper.levels[level]);
  const [west, south, dx, dy, width, height] = upper.grid;
  const [sw, ss, sdx, sdy, sWidth, sHeight] = surface.grid;
  const { spec } = surface.archive;
  const names = ['temperature_2m', 'relative_humidity_2m', 'pressure_msl'];
  const profileNames = levels.flatMap((level) => ['temperature_' + level + 'hPa', 'relative_humidity_' + level + 'hPa']);
  const ground = weatherGrid(key, surface, names, end);
  const terrain = modelTerrain(key, spec);
  const profile = weatherGrid(key, upper, profileNames, end);
  const [{ temperature_2m: t, relative_humidity_2m: rh, pressure_msl: msl }, { elevation }, air] =
    await Promise.all([ground, terrain, profile]);
  const pw = new Int16Array(width * height).fill(MISSING);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const row = Math.round((south + y * dy - ss) / sdy);
    const col = Math.round((west + x * dx - sw) / sdx);
    if (row < 0 || row >= sHeight || col < 0 || col >= sWidth) continue;
    const i = y * width + x;
    const s = row * sWidth + col;
    let pressure = pressureAtModelSurface(msl[s], t[s], elevation[s]);
    let q = specificHumidity(pressure, t[s], rh[s]);
    let total = 0;
    for (const p of levels) {
      if (!(p < pressure)) continue;
      const next = specificHumidity(p, air['temperature_' + p + 'hPa'][i], air['relative_humidity_' + p + 'hPa'][i]);
      total += (pressure - p) * (q + next) / 2;
      pressure = p;
      q = next;
    }
    if (pressure === 300 && Number.isFinite(total) && total >= 0 && total * 100 / 9.80665 <= 200) {
      pw[i] = Math.round(total * 1000 / 9.80665);
    }
  }
  if (!pw.some((value) => value !== MISSING)) throw new Error('No valid data cells');
  return { pw, grid: upper.grid };
}

// A finished run exposes all times for one variable in a single OM file.
// Read each Japan window once. Missing pressure levels in a run archive still
// come from the original spatial files for their exact native forecast hours.
async function regionalColumns(key, run, domains, gsmTimes) {
  const datasets = new Map();
  for (const domain of domains) {
    const spec = SPEC[key][domain];
    const meta = await openMetadata('data_run', spec, run);
    if (!meta?.times.length) throw new Error('Forecast series unavailable for ' + domain);
    const model = { run, grid: spec.grid, archive: { source: 'data_run', spec, meta } };
    if (gsmTimes && (meta.times.length !== gsmTimes.length || meta.times.some((t, i) => t !== gsmTimes[i]))) {
      throw new Error('Unexpected GSM forecast times');
    }
    const names = domain === 'surface'
      ? ['temperature', 'humidity', 'pressure', 'u', 'v', ...WEATHER_CLOUD_FIELDS, 'rain'].map(name => variable(name))
      : gsmTimes ? LEVELS.flatMap(p => gsmFields(p).map(field => variable(field, p)))
      : analysisLevels(spec).flatMap(p => [...snowInputNames(p), ...([850,500].includes(p) ?
        ['u', 'v', 'upper_humidity'].map(name => variable(name, p)) : [])]);
    const cols = new Map();
    datasets.set(domain, cols);
    const usable = names.filter(name => meta.variables.has(name) || (key === 'gfs' && name === 'pressure_msl'));
    if (gsmTimes && usable.length !== names.length) throw new Error('Missing GSM series');
    const jobs = usable.map(name => [name]);
    await batch(jobs, async group => {
      let ends = group[0] === 'precipitation' ? meta.times.filter(t => t !== run) : meta.times;
      const read = () => sourceGrid(key, model, group, ends, group[0] === 'precipitation', undefined, true);
      const values = await read().catch(error => {
        if (error.message.startsWith('Missing series times ')) {
          if (gsmTimes) throw error;
          const missing = new Set(JSON.parse(error.message.slice('Missing series times '.length)));
          ends = ends.filter(t => !missing.has(Date.parse(t) / 1000));
          if (!ends.length) return null;
        }
        return read();
      }).catch(error => {
        throw new Error(group.join('/') + ': ' + error.message);
      });
      if (!values) return;
      for (const name of group) cols.set(name, { ends, values: values[name] });
    });
  }
  return datasets;
}

export async function regionalSeries(key, run, domains = ['surface', 'upper']) {
  return seriesReader(key, await regionalColumns(key, run, domains));
}

function seriesReader(key, datasets) {
  return async (model, names, end) => {
    const cols = datasets.get(model.archive.spec.levels ? 'upper' : 'surface');
    const times = weatherTimes(key, model, end);
    if (!times.length) throw new Error('Invalid forecast time');
    const remaining = names.filter(name => !cols?.has(name) || times.some(t => !cols.get(name).ends.includes(t)));
    let fields = {};
    const spatial = remaining.slice();
    while (spatial.length) {
      try {
        fields = await weatherGrid(key, model, spatial, end);
        break;
      } catch (error) {
        // GFS advertises the run's cloud fields even when the analysis
        // instant has none. Preserve that gap without dropping the whole run.
        const missing = /^Missing variable (cloud_cover(?:_low|_mid|_high)?|vertical_velocity_\d+hPa)$/.exec(error.message)?.[1];
        if (key !== 'gfs' || end !== run || !spatial.includes(missing)) throw error;
        spatial.splice(spatial.indexOf(missing), 1);
      }
    }
    const size = model.grid[4] * model.grid[5];
    for (const name of names) {
      if (remaining.includes(name)) continue;
      const { ends, values } = cols.get(name);
      const indices = times.map(t => ends.indexOf(t));
      if (indices.includes(-1) || values.length !== size * ends.length) throw new Error('Misaligned series: ' + name);
      const slice = at => {
        const frame = new Float32Array(size);
        for (let i = 0, n = at; i < size; i++, n += ends.length) frame[i] = values[n];
        return frame;
      };
      fields[name] = indices.length === 1 ? slice(indices[0]) : interpolateGrid(slice(indices[0]), slice(indices[1]),
        (Date.parse(end) - Date.parse(times[0])) / (Date.parse(times[1]) - Date.parse(times[0])));
    }
    return fields;
  };
}

// GSM history shares the map reader's native values with the point index.
// Match jma_column's [cell, level, field, time] layout before map compression.
const gsmAir = ['upper_temperature', 'upper_humidity', 'u', 'v', 'height', 'omega'];
const gsmFields = p => gsmAir.filter(field => field !== 'upper_humidity' || p >= 300);
export async function regionalGsmSeed(run, times, cells) {
  const size = GSM.grid[4] * GSM.grid[5];
  if (!Array.isArray(cells) || !cells.length || cells.some((cell, i) =>
    !Number.isInteger(cell) || cell < 0 || cell >= size || (i && cell <= cells[i - 1]))) {
    throw new Error('Invalid GSM point cells');
  }
  const datasets = await regionalColumns('gsm', run, ['surface', 'upper'], times);
  const n = times.length;
  const points = new Int16Array(cells.length * LEVELS.length * gsmAir.length * n).fill(MISSING);
  for (const [i, level] of LEVELS.entries()) {
    for (const field of gsmFields(level)) {
      const { values } = datasets.get('upper').get(variable(field, level));
      if (values.length !== size * n) throw new Error('Invalid GSM point series');
      const packed = quantize(values, UPPER[field]);
      const j = gsmAir.indexOf(field);
      cells.forEach((cell, row) => {
        const offset = ((row * LEVELS.length + i) * gsmAir.length + j) * n;
        points.set(packed.subarray(cell * n, (cell + 1) * n), offset);
      });
    }
  }
  return { points, readSeries: seriesReader('gsm', datasets) };
}

// The offline Pages builder must use the same native grids, units, interpolation
// and snow inputs as the interactive layer and point readers.
export async function regionalInputs(key, run, end, mode = 'map', readSeries) {
  const groundOnly = mode === 'period' || mode === 'surface';
  let surface, upper;
  // A new EC surface run can be packed before that cycle's upper files exist.
  if (groundOnly && key === 'ecmwf') {
    const spec = SPEC[key].surface;
    const source = modeFor(Date.parse(run), Date.now());
    const meta = await openMetadata(source, spec, run);
    if (meta) surface = { run, grid: spec.grid, archive: { source, spec, meta } };
  } else if (key === 'gsm' && mode === 'gsm-seed') {
    ({ surface, upper } = await openHistory(key, { run, source: 'data_run' }));
  } else {
    ({ surface, upper } = await getMapRun(key, run));
  }
  if (!surface?.archive.meta.times.includes(end) || (!groundOnly && !upper)) throw new Error('Missing forecast frame');
  const fields = mode === 'period' ? ['rain', 'temperature']
    : ['temperature', 'humidity', 'pressure', 'u', 'v', ...WEATHER_CLOUD_FIELDS, ...(run === end ? [] : ['rain'])];
  const read = async (model, names) => {
    const available = names.filter(name => model.archive.meta.variables.has(name));
    let values;
    try {
      values = await (readSeries ? readSeries(model, available, end) : weatherGrid(key, model, available, end));
    } catch (error) {
      if (key !== 'gfs' || end !== run || model !== surface || !/^Missing variable cloud_cover/.test(error.message)) throw error;
      values = await weatherGrid(key, model, available.filter(name => !name.startsWith('cloud_cover')), end);
    }
    if (!values) throw new Error('Missing forecast inputs');
    return values;
  };
  const raw = await read(surface, fields.map(field => variable(field)));
  const ground = {};
  for (const field of fields) {
    const values = raw[variable(field)];
    if (values) ground[field] = quantize(values, SURFACE[field]);
  }
  if (!ground.temperature || (run !== end && !ground.rain) ||
      Object.values(ground).some(values => !values.some(value => value !== MISSING))) throw new Error('Invalid ground inputs');
  const result = { key, run, end, grid: surface.grid, upperGrid: SPEC[key].upper.grid, ground, air: {} };
  if (groundOnly) return result;
  const levels = snowLevels(upper);
  if (!LEVELS.every(p => levels.includes(p))) throw new Error('Incomplete snow profile');
  const native = upper.archive.meta.times.includes(end);
  const names = new Set(levels.flatMap(snowInputNames));
  for (const p of levels) {
    if (p === 500 || p === 850) for (const field of ['u', 'v', 'upper_humidity']) names.add(variable(field, p));
  }
  const air = await read(upper, [...names]);
  if (run !== end) Object.assign(ground, calculateUpperSnow({
    grid: surface.grid, upperGrid: upper.grid, air, levels,
    elevation: await terrainElevation(key, surface.grid), heightFactor: UPPER.height[4],
    rain: ground.rain, temperature: ground.temperature,
  }));
  for (const p of levels) {
    if (p < 100) continue;
    for (const [field, format] of Object.entries(UPPER)) {
      const values = air[variable(field, p)];
      if (values) result.air[field + '_' + p] = quantize(values, format);
    }
  }
  result.native = native;
  return result;
}

// Native GFS columns for the offline point index. Keep the same OM window,
// vertical-velocity conversion, height units and rounding as pointFields.
export async function regionalGfsColumn(run, hour) {
  const spec = SPEC.gfs.upper;
  const meta = await openMetadata('data_spatial', spec, run);
  const end = iso(Date.parse(run) + hour * HOUR);
  if (!meta?.times.includes(end)) throw new Error('Missing native GFS time');
  const model = { run, archive: { source: 'data_spatial', spec, meta } };
  const fields = ['upper_temperature', 'upper_humidity', 'u', 'v', 'height', 'omega'];
  const size = spec.grid[4] * spec.grid[5];
  const levels = analysisLevels(spec);
  const output = new Int16Array(size * fields.length * levels.length).fill(MISSING);
  // One reader per pressure level shares the same cached byte ranges and
  // reads temperature alongside omega. Some analysis files have no omega.
  await Promise.all(levels.map(async (level, i) => {
    const names = fields.map(field => variable(field, level));
    if (!names.slice(0, -1).every(name => meta.variables.has(name))) throw new Error('Missing GFS level');
    const selected = names.filter(name => meta.variables.has(name));
    const raw = await sourceGrid('gfs', model, selected, [end]).catch(error => {
      if (hour !== 0 || error.message !== 'Missing variable ' + names.at(-1)) throw error;
      return sourceGrid('gfs', model, names.slice(0, -1), [end]);
    });
    fields.forEach((field, j) => {
      const values = raw[names[j]];
      if (!values && field === 'omega') return;
      if (values?.length !== size) throw new Error('Invalid GFS field shape');
      output.set(quantize(values, UPPER[field]), (i * fields.length + j) * size);
    });
  }));
  return output;
}
