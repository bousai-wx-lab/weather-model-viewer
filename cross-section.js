import { gridContours, paintUpperContours } from './overlays.js?v=vertical-section';
import { pressureAtElevation } from './profile-thermodynamics.js?v=index-map';

const TOP = 300;
const LOG_TOP = Math.log(TOP);
const ROWS = 241;
const HUMIDITY_STOPS = [[36, 51, 70], [42, 71, 94], [44, 100, 119], [61, 138, 155], [119, 185, 186]];
const HUMIDITY_COLORS = Array.from({ length: 101 }, (_, humidity) => {
  const position = humidity * (HUMIDITY_STOPS.length - 1) / 100;
  const from = Math.min(HUMIDITY_STOPS.length - 2, Math.floor(position));
  const fraction = position - from;
  return HUMIDITY_STOPS[from].map((value, i) => Math.round(value + fraction * (HUMIDITY_STOPS[from + 1][i] - value)));
});
const RADIANS = Math.PI / 180;

export function sectionRoute(start, end) {
  const unit = ([lon, lat]) => [Math.cos(lat * RADIANS) * Math.cos(lon * RADIANS),
    Math.cos(lat * RADIANS) * Math.sin(lon * RADIANS), Math.sin(lat * RADIANS)];
  const a = unit(start);
  const b = unit(end);
  const cosine = a.reduce((sum, value, i) => sum + value * b[i], 0);
  const angle = Math.acos(Math.max(-1, Math.min(1, cosine)));
  const distance = 6371 * angle;
  if (distance < 1) return null;
  const steps = Math.min(480, Math.max(2, Math.ceil(distance / 2)));
  const points = [start];
  for (let i = 1; i < steps; i += 1) {
    const fraction = i / steps;
    const before = Math.sin((1 - fraction) * angle);
    const after = Math.sin(fraction * angle);
    const [x, y, z] = a.map((value, index) => before * value + after * b[index]);
    points.push([Math.atan2(y, x) / RADIANS, Math.atan2(z, Math.hypot(x, y)) / RADIANS]);
  }
  points.push(end);
  return { points, distance };
}

function gridSample([west, south, dx, dy, width, height], [lon, lat]) {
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

export function buildCrossSection(route, { surfaceGrid, upperGrid, levels, elevation, ground, air }) {
  const columns = route.points.map((point) => {
    const surface = gridSample(surfaceGrid, point);
    const upper = gridSample(upperGrid, point);
    const temperature = surface(ground.temperature_2m);
    const humidity = surface(ground.relative_humidity_2m);
    const pressure = pressureAtElevation(surface(ground.pressure_msl), temperature, surface(elevation));
    const samples = [{ pressure, temperature, humidity }];
    for (const level of levels) {
      if (!(level < pressure)) continue;
      samples.push({ pressure: level,
        temperature: upper(air['temperature_' + level + 'hPa']),
        humidity: upper(air['relative_humidity_' + level + 'hPa']) });
    }
    return samples;
  });
  const surface = columns.map(([sample]) => sample.pressure);
  const validSurface = surface.filter((p) => Number.isFinite(p) && p > TOP);
  if (!validSurface.length) return null;
  const bottom = Math.ceil((Math.max(...validSurface) + 5) / 50) * 50;
  const logStep = Math.log(bottom / TOP) / (ROWS - 1);
  const width = columns.length;
  const temperature = new Float32Array(width * ROWS).fill(NaN);
  const humidity = new Float32Array(width * ROWS).fill(NaN);
  columns.forEach((samples, col) => {
    const ordered = samples.slice().reverse();
    if (ordered.length < 2) return;
    let index = 0;
    for (let row = 0; row < ROWS; row += 1) {
      const logPressure = LOG_TOP + row * logStep;
      const pressure = row === 0 ? TOP : Math.exp(logPressure);
      while (index < ordered.length - 2 && ordered[index + 1].pressure < pressure) index += 1;
      const [above, below] = [ordered[index], ordered[index + 1]];
      if (pressure < above.pressure || pressure > below.pressure) continue;
      const f = (logPressure - Math.log(above.pressure)) / Math.log(below.pressure / above.pressure);
      const sample = (name) => pressure === above.pressure ? above[name] : pressure === below.pressure ? below[name]
        : above[name] + f * (below[name] - above[name]);
      temperature[row * width + col] = sample('temperature');
      humidity[row * width + col] = sample('humidity');
    }
  });
  if (!temperature.some(Number.isFinite) && !humidity.some(Number.isFinite)) return null;
  const bands = gridContours([0, LOG_TOP, route.distance / (width - 1), logStep, width, ROWS], temperature, 5);
  const humidityPixels = new Uint8ClampedArray(humidity.length * 4);
  humidity.forEach((value, i) => {
    if (!Number.isFinite(value)) return;
    const color = HUMIDITY_COLORS[Math.min(100, Math.max(0, Math.round(value)))];
    humidityPixels.set(color, 4 * i);
    humidityPixels[4 * i + 3] = 255;
  });
  return { width, bottom, surface, logStep, temperature, humidity, humidityPixels, bands, distance: route.distance };
}

function drawCrossSection(canvas, data, showHumidity, showTemperature) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return null;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const c = canvas.getContext('2d');
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  const left = 50;
  const top = 27;
  const plotWidth = width - left - 16;
  const plotHeight = height - top - 43;
  if (plotWidth <= 0 || plotHeight <= 0) return null;
  const stepX = plotWidth / (data.width - 1);
  const stepY = plotHeight / (ROWS - 1);
  const y = (pressure) => Math.log(pressure / TOP) / Math.log(data.bottom / TOP) * plotHeight;
  c.translate(left, top);
  c.fillStyle = showHumidity ? '#28323d' : '#192631';
  c.fillRect(0, 0, plotWidth, plotHeight);
  c.save();
  c.beginPath();
  c.rect(0, 0, plotWidth, plotHeight);
  c.clip();
  if (showHumidity) {
    const raster = document.createElement('canvas');
    raster.width = data.width;
    raster.height = ROWS;
    raster.getContext('2d').putImageData(new ImageData(data.humidityPixels, data.width, ROWS), 0, 0);
    c.imageSmoothingEnabled = true;
    c.drawImage(raster, -stepX / 2, -stepY / 2, data.width * stepX, ROWS * stepY);
  }
  c.strokeStyle = '#d4e4eb3d';
  c.lineWidth = 1;
  const ticks = [300, 400, 500, 600, 700, 800, 900, 1000].filter((p) => p <= data.bottom);
  for (const pressure of ticks) {
    c.beginPath();
    c.moveTo(0, y(pressure));
    c.lineTo(plotWidth, y(pressure));
    c.stroke();
  }
  if (showTemperature) {
    const isMajor = (value) => value % 10 === 0;
    paintUpperContours(c, { bands: data.bands, isMajor, labelledBands: [...data.bands],
      style: { labelOverLand: true, linearly: true, outline: 2, width: .9, majorWidth: 1.2,
        lineColor: '#ffe2ad', majorColor: '#ffe2ad' } },
    { width: plotWidth, height: plotHeight,
      pixel: ([km, logPressure]) => [km / data.distance * plotWidth, (logPressure - LOG_TOP) / data.logStep * stepY] },
    null, []);
  }
  c.fillStyle = '#463b35';
  for (let col = 1; col < data.width; col += 1) {
    const first = data.surface[col - 1];
    const last = data.surface[col];
    if (!Number.isFinite(first) || !Number.isFinite(last)) continue;
    c.beginPath();
    c.moveTo((col - 1) * stepX, y(first));
    c.lineTo(col * stepX, y(last));
    c.lineTo(col * stepX, plotHeight);
    c.lineTo((col - 1) * stepX, plotHeight);
    c.fill();
  }
  c.restore();
  c.strokeStyle = '#617484';
  c.strokeRect(0, 0, plotWidth, plotHeight);
  c.font = '12px system-ui';
  c.fillStyle = '#c1ced9';
  c.textBaseline = 'middle';
  c.textAlign = 'right';
  c.fillText('hPa', -8, -15);
  for (const pressure of ticks) c.fillText(pressure, -8, y(pressure));
  c.textAlign = 'center';
  const divisions = plotWidth < 410 ? 2 : 4;
  for (let i = 0; i <= divisions; i += 1) {
    const x = plotWidth * i / divisions;
    c.fillText(Math.round(data.distance * i / divisions), x, plotHeight + 15);
  }
  c.fillText('km', plotWidth / 2, plotHeight + 32);
  c.font = '700 12px system-ui';
  c.textAlign = 'left';
  c.fillStyle = '#a1eee3';
  c.fillText('A 始点', 0, plotHeight + 32);
  c.textAlign = 'right';
  c.fillStyle = '#f5be91';
  c.fillText('B 終点', plotWidth, plotHeight + 32);
  return { left, top, plotWidth, plotHeight, stepX, stepY };
}

export function createCrossSection(dialog, load) {
  const get = (id) => dialog.querySelector('#' + id);
  const chart = get('section-chart');
  const status = get('section-status');
  const options = get('section-options');
  const humidity = get('section-humidity');
  const temperature = get('section-temperature');
  const values = get('section-values');
  let request;
  let data;
  let plot;
  function paint() {
    if (data) plot = drawCrossSection(chart, data, humidity.checked, temperature.checked);
  }
  new ResizeObserver(paint).observe(chart);
  humidity.addEventListener('change', () => {
    get('section-humidity-key').hidden = !humidity.checked;
    paint();
  });
  temperature.addEventListener('change', paint);
  chart.addEventListener('pointermove', (event) => {
    if (!plot || !data) return;
    const x = event.offsetX - plot.left;
    const y = event.offsetY - plot.top;
    if (x < 0 || x > plot.plotWidth || y < 0 || y > plot.plotHeight) {
      values.textContent = '';
      return;
    }
    const col = Math.round(x / plot.stepX);
    const row = Math.round(y / plot.stepY);
    const i = row * data.width + col;
    const pressure = Math.exp(LOG_TOP + row * data.logStep);
    const position = Math.round(x / plot.plotWidth * data.distance) + ' km · ' + Math.round(pressure) + ' hPa';
    if (pressure > data.surface[col]) {
      values.textContent = position + ' · 地表より下';
      return;
    }
    const format = (value, unit) => Number.isFinite(value) ? value.toFixed(1) + unit : '欠測';
    values.textContent = position + ' · 気温 ' +
      format(data.temperature[i], '℃') + ' · 相対湿度 ' + format(data.humidity[i], '%');
  });
  chart.addEventListener('pointerleave', () => { values.textContent = ''; });
  get('section-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => request?.abort());
  async function open(route, context) {
    request?.abort();
    const { signal } = request = new AbortController();
    data = plot = null;
    chart.hidden = options.hidden = true;
    values.textContent = '';
    get('section-context').textContent = context.label;
    get('section-route').textContent = context.routeLabel + ' · ' + Math.round(route.distance) + ' km';
    status.textContent = '断面データを読み込み中…';
    if (!dialog.open) dialog.showModal();
    try {
      const fields = await load(context, signal);
      signal.throwIfAborted();
      data = buildCrossSection(route, fields);
      if (!data) throw new Error('この区間に描画できる予報データがありません。');
      chart.hidden = options.hidden = false;
      status.textContent = '茶色はモデルの地表より下。灰色は欠測。' + (fields.interpolated ? ' 上層は時間内挿。' : '');
      paint();
    } catch (error) {
      if (!signal.aborted) status.textContent = /[ぁ-ん一-龯]/.test(error.message)
        ? error.message : '断面データを取得できませんでした。時間をおいて選び直してください。';
    }
  }
  return { open };
}
