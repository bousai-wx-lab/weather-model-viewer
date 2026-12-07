import { gridContours, paintUpperContours } from './overlays.js?v=vertical-section';
import { potentialTemperature, pressureAtElevation } from './profile-thermodynamics.js?v=cross-section-wind';

const TOP = 300;
const LOG_TOP = Math.log(TOP);
const ROWS = 241;
const PLACE_INTERVALS = 9;
const PRESSURE_TICKS = [300, 400, 500, 600, 700, 800, 900, 1000];
const HUMIDITY_STOPS = [[36, 51, 70], [42, 71, 94], [44, 100, 119], [61, 138, 155], [119, 185, 186]];
const HUMIDITY_COLORS = Array.from({ length: 101 }, (_, humidity) => {
  const position = humidity * (HUMIDITY_STOPS.length - 1) / 100;
  const from = Math.min(HUMIDITY_STOPS.length - 2, Math.floor(position));
  const fraction = position - from;
  return HUMIDITY_STOPS[from].map((value, i) => Math.round(value + fraction * (HUMIDITY_STOPS[from + 1][i] - value)));
});
const RADIANS = Math.PI / 180;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const signed = (value) => value > 0 ? '+' + value : String(value).replace('-', '−');

export function sectionRoute(start, end) {
  const unit = ([lon, lat]) => [Math.cos(lat * RADIANS) * Math.cos(lon * RADIANS),
    Math.cos(lat * RADIANS) * Math.sin(lon * RADIANS), Math.sin(lat * RADIANS)];
  const a = unit(start);
  const b = unit(end);
  const plane = cross(a, b);
  const norm = Math.hypot(...plane);
  const angle = Math.atan2(norm, dot(a, b));
  const distance = 6371 * angle;
  if (distance < 1 || norm < 1e-12) return null;
  // Match the place-name ticks to exact points along the great circle.
  const steps = 2 * PLACE_INTERVALS * Math.min(26, Math.ceil(distance / (4 * PLACE_INTERVALS)));
  const points = [start];
  for (let i = 1; i < steps; i += 1) {
    const fraction = i / steps;
    const before = Math.sin((1 - fraction) * angle);
    const after = Math.sin(fraction * angle);
    const [x, y, z] = a.map((value, index) => before * value + after * b[index]);
    points.push([Math.atan2(y, x) / RADIANS, Math.atan2(z, Math.hypot(x, y)) / RADIANS]);
  }
  points.push(end);
  return { points, distance, normal: plane.map((value) => value / norm) };
}

function localCourse(normal, [lon, lat]) {
  const x = lon * RADIANS;
  const y = lat * RADIANS;
  const east = [-Math.sin(x), Math.cos(x), 0];
  const north = [-Math.sin(y) * Math.cos(x), -Math.sin(y) * Math.sin(x), Math.cos(y)];
  // For a unit path normal, the forward tangent is normal × the local vertical.
  return [dot(normal, north), -dot(normal, east)];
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

function pressureBlend(above, below, pressure, logarithm = Math.log(pressure)) {
  const fraction = (logarithm - Math.log(above.pressure)) / Math.log(below.pressure / above.pressure);
  return (name) => pressure === above.pressure ? above[name] : pressure === below.pressure ? below[name]
    : above[name] + fraction * (below[name] - above[name]);
}

export function buildCrossSection(route, { surfaceGrid, upperGrid, levels, elevation, ground, air, heightFactor = 1 }) {
  const columns = route.points.map((point) => {
    const surface = gridSample(surfaceGrid, point);
    const upper = gridSample(upperGrid, point);
    const [east, north] = localCourse(route.normal, point);
    const wind = (u, v) => ({ along: u * east + v * north, across: u * north - v * east });
    const temperature = surface(ground.temperature_2m);
    const height = surface(elevation);
    const pressure = pressureAtElevation(surface(ground.pressure_msl), temperature, height);
    const samples = [{ pressure, temperature, height, humidity: surface(ground.relative_humidity_2m), omega: NaN,
      ...wind(surface(ground.wind_u_component_10m), surface(ground.wind_v_component_10m)) }];
    for (const level of levels) {
      if (!(level < pressure)) continue;
      const field = (name) => upper(air[name + '_' + level + 'hPa']);
      samples.push({ pressure: level, temperature: field('temperature'), humidity: field('relative_humidity'),
        height: field('geopotential_height') * heightFactor, omega: field('vertical_velocity'),
        ...wind(field('wind_u_component'), field('wind_v_component')) });
    }
    return samples.reverse();
  });
  const surface = columns.map((samples) => samples.at(-1).pressure);
  const validSurface = surface.filter((p) => Number.isFinite(p) && p > TOP);
  if (!validSurface.length) return null;
  const bottom = Math.ceil((Math.max(...validSurface) + 5) / 50) * 50;
  const logStep = Math.log(bottom / TOP) / (ROWS - 1);
  const width = columns.length;
  const fields = ['temperature', 'humidity', 'height', 'along', 'across', 'omega'];
  const values = Object.fromEntries(fields.map((name) => [name, new Float32Array(width * ROWS).fill(NaN)]));
  const theta = new Float32Array(width * ROWS).fill(NaN);
  const pressures = Array.from({ length: ROWS }, (_, row) => row === 0 ? TOP : Math.exp(LOG_TOP + row * logStep));
  columns.forEach((samples, col) => {
    if (samples.length < 2) return;
    let index = 0;
    for (let row = 0; row < ROWS; row += 1) {
      const pressure = pressures[row];
      while (index < samples.length - 2 && samples[index + 1].pressure < pressure) index += 1;
      const [above, below] = [samples[index], samples[index + 1]];
      if (pressure < above.pressure || pressure > below.pressure) continue;
      const sample = pressureBlend(above, below, pressure, LOG_TOP + row * logStep);
      const i = row * width + col;
      for (const name of fields) values[name][i] = sample(name);
      theta[i] = potentialTemperature(values.temperature[i], pressure);
    }
  });
  const { temperature, humidity, along, across, omega } = values;
  if (!temperature.some(Number.isFinite) && !humidity.some(Number.isFinite)) return null;
  const grid = [0, LOG_TOP, route.distance / (width - 1), logStep, width, ROWS];
  const centre = columns[Math.round((width - 1) / 2)];
  const axisHeight = PRESSURE_TICKS.map((p) => {
    const below = centre.findIndex(({ pressure }) => pressure >= p);
    if (below === -1) return NaN;
    if (centre[below].pressure === p) return centre[below].height;
    return below > 0 ? pressureBlend(centre[below - 1], centre[below], p)('height') : NaN;
  });
  const bands = { theta: gridContours(grid, theta, 30), temperature: gridContours(grid, temperature, 5),
    right: gridContours(grid, across, 10, 10), left: gridContours(grid, across, 10, -Infinity, -10) };
  const humidityPixels = new Uint8ClampedArray(humidity.length * 4);
  humidity.forEach((value, i) => {
    if (!Number.isFinite(value)) return;
    const color = HUMIDITY_COLORS[Math.min(100, Math.max(0, Math.round(value)))];
    humidityPixels.set(color, 4 * i);
    humidityPixels[4 * i + 3] = 255;
  });
  return { width, bottom, surface, logStep, ...values, theta, humidityPixels, bands, axisHeight, distance: route.distance,
    hasAlong: along.some(Number.isFinite), hasAcross: across.some(Number.isFinite), hasOmega: omega.some(Number.isFinite) };
}

function drawCrossSection(canvas, data, { humidity, theta, across, temperature }) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return null;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const c = canvas.getContext('2d');
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  const left = 50;
  const top = 27;
  const plotWidth = width - left - 54;
  const plotHeight = height - top - 24;
  if (plotWidth <= 0 || plotHeight <= 0) return null;
  const stepX = plotWidth / (data.width - 1);
  const stepY = plotHeight / (ROWS - 1);
  const y = (pressure) => Math.log(pressure / TOP) / Math.log(data.bottom / TOP) * plotHeight;
  const terrain = data.surface.map((pressure) => pressure > TOP ? y(pressure) : NaN);
  c.translate(left, top);
  c.fillStyle = humidity ? '#28323d' : '#192631';
  c.fillRect(0, 0, plotWidth, plotHeight);
  c.save();
  c.beginPath();
  c.rect(0, 0, plotWidth, plotHeight);
  c.clip();
  if (humidity) {
    const raster = document.createElement('canvas');
    raster.width = data.width;
    raster.height = ROWS;
    raster.getContext('2d').putImageData(new ImageData(data.humidityPixels, data.width, ROWS), 0, 0);
    c.imageSmoothingEnabled = true;
    c.drawImage(raster, -stepX / 2, -stepY / 2, data.width * stepX, ROWS * stepY);
  }
  c.strokeStyle = '#d4e4eb3d';
  c.lineWidth = 1;
  const ticks = PRESSURE_TICKS.filter((p) => p <= data.bottom);
  for (const pressure of ticks) {
    c.beginPath();
    c.moveTo(0, y(pressure));
    c.lineTo(plotWidth, y(pressure));
    c.stroke();
  }
  const map = { width: plotWidth, height: plotHeight,
    pixel: ([km, logPressure]) => [km / data.distance * plotWidth, (logPressure - LOG_TOP) / data.logStep * stepY] };
  const placed = [];
  function contours(bands, color, dash, isMajor, label = String) {
    const labelledBands = [...bands].sort(([a], [b]) => Math.abs(b) - Math.abs(a))
      .map(([level, lines]) => [label(level), lines]);
    paintUpperContours(c, { bands, isMajor, labelledBands,
      style: { labelOverLand: true, linearly: true, outline: 2.5, width: 1, majorWidth: 1.55,
        lineColor: color, majorColor: color, labelColor: color, dash } }, map, null, placed);
  }
  if (theta) contours(data.bands.theta, '#ffe3a6', [], () => true);
  if (across) {
    const major = (value) => value % 20 === 0;
    contours(data.bands.right, '#8ff5f2', [7, 4], major, signed);
    contours(data.bands.left, '#e8b2ff', [2, 3], major, signed);
  }
  if (temperature) contours(data.bands.temperature, '#d1d9e4', [3, 3], (value) => value % 10 === 0);
  c.fillStyle = '#463b35';
  for (let col = 1; col < data.width; col += 1) {
    const first = terrain[col - 1];
    const last = terrain[col];
    if (!Number.isFinite(first) || !Number.isFinite(last)) continue;
    c.beginPath();
    c.moveTo((col - 1) * stepX, first);
    c.lineTo(col * stepX, last);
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
  c.fillText('高度 km（断面中央）', plotWidth + 46, -15);
  c.textAlign = 'left';
  for (let i = 0; i < ticks.length; i += 1) {
    if (Number.isFinite(data.axisHeight[i])) c.fillText((data.axisHeight[i] / 1000).toFixed(1), plotWidth + 8, y(ticks[i]));
  }
  c.beginPath();
  for (let i = 0; i <= PLACE_INTERVALS; i += 1) {
    const x = plotWidth * i / PLACE_INTERVALS;
    c.moveTo(x, plotHeight);
    c.lineTo(x, plotHeight + 5);
  }
  c.stroke();
  c.font = '700 12px system-ui';
  c.fillStyle = '#a1eee3';
  c.fillText('A 始点', 0, plotHeight + 15);
  c.textAlign = 'center';
  c.fillStyle = '#bdcbd6';
  c.fillText('距離 km', plotWidth / 2, plotHeight + 15);
  c.textAlign = 'right';
  c.fillStyle = '#f5be91';
  c.fillText('B 終点', plotWidth, plotHeight + 15);
  return { left, top, width, height, plotWidth, plotHeight, stepX, stepY, ratio, terrain };
}

function windAt(data, plot, x, y) {
  if (x < 0 || x > plot.plotWidth || y < 0 || y > plot.plotHeight) return null;
  const gx = x / plot.stepX;
  const gy = y / plot.stepY;
  const col = Math.min(data.width - 2, Math.floor(gx));
  const row = Math.min(ROWS - 2, Math.floor(gy));
  const fx = gx - col;
  const fy = gy - row;
  const ground = (1 - fx) * plot.terrain[col] + fx * plot.terrain[col + 1];
  if (!(y < ground)) return null;
  const i = row * data.width + col;
  const j = i + data.width;
  const blend = (field) => (1 - fy) * ((1 - fx) * field[i] + fx * field[i + 1]) +
    fy * ((1 - fx) * field[j] + fx * field[j + 1]);
  const along = blend(data.along);
  if (!Number.isFinite(along)) return null;
  const omega = blend(data.omega);
  const pressurePa = TOP * 100 * Math.exp(gy * data.logStep);
  // Plot coordinates are distance and log-pressure. Positive omega moves down the chart.
  return [along * plot.plotWidth / (data.distance * 1000),
    Number.isFinite(omega) ? omega / pressurePa * plot.stepY / data.logStep : 0];
}

function createSectionWind(canvas) {
  const context = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const colors = ['#e4f0ff8c', '#a9ffc7ad', '#ff9d82ad'];
  let data, plot, particles, request = 0, last = 0;
  const seed = () => ({ x: Math.random() * plot.plotWidth, y: Math.random() * plot.plotHeight, age: Math.random() });
  function stop() {
    cancelAnimationFrame(request);
    request = last = 0;
  }
  const paths = () => colors.map(() => new Path2D());
  const pathFor = (strokes, dy) => strokes[dy < 0 ? 1 : dy > 0 ? 2 : 0];
  function stroke(strokes) {
    strokes.forEach((path, i) => {
      context.strokeStyle = colors[i];
      context.stroke(path);
    });
  }
  function refresh() {
    stop();
    if (!data || document.hidden) return;
    context.clearRect(0, 0, plot.width, plot.height);
    if (reduced.matches) {
      const strokes = paths();
      for (let y = 16; y < plot.plotHeight; y += 30) {
        for (let x = 16; x < plot.plotWidth; x += 30) {
          const vector = windAt(data, plot, x, y);
          if (!vector) continue;
          const speed = Math.hypot(...vector);
          if (speed < .0002) continue;
          const dx = vector[0] / speed;
          const dy = vector[1] / speed;
          const endX = x + 7 * dx;
          const endY = y + 7 * dy;
          if (!windAt(data, plot, endX, endY)) continue;
          const path = pathFor(strokes, dy);
          path.moveTo(plot.left + x, plot.top + y);
          path.lineTo(plot.left + endX, plot.top + endY);
          path.lineTo(plot.left + endX - 3 * (dx - dy), plot.top + endY - 3 * (dy + dx));
          path.moveTo(plot.left + endX, plot.top + endY);
          path.lineTo(plot.left + endX - 3 * (dx + dy), plot.top + endY - 3 * (dy - dx));
        }
      }
      stroke(strokes);
    } else request = requestAnimationFrame(animate);
  }
  function animate(time) {
    const elapsed = last ? Math.min((time - last) / 1000, .05) : 1 / 60;
    last = time;
    const { left, top, plotWidth, plotHeight } = plot;
    context.globalCompositeOperation = 'destination-in';
    context.fillStyle = 'rgba(0,0,0,' + Math.exp(-elapsed * 6) + ')';
    context.fillRect(0, 0, plot.width, plot.height);
    context.globalCompositeOperation = 'source-over';
    const strokes = paths();
    // Use a common time scale for both components and slow down short transects.
    const seconds = elapsed * Math.min(3500, 2.4 * data.distance * 1000 / Math.max(plotWidth, plotHeight));
    particles.forEach((particle, i) => {
      const { x, y, age } = particle;
      const vector = windAt(data, plot, x, y);
      if (!vector || age > 1.7) {
        particles[i] = seed();
        return;
      }
      const nextX = x + vector[0] * seconds;
      const nextY = y + vector[1] * seconds;
      if (!windAt(data, plot, (x + nextX) / 2, (y + nextY) / 2) || !windAt(data, plot, nextX, nextY)) {
        particles[i] = seed();
        return;
      }
      const path = pathFor(strokes, vector[1]);
      path.moveTo(left + x, top + y);
      path.lineTo(left + nextX, top + nextY);
      Object.assign(particle, { x: nextX, y: nextY, age: age + elapsed });
    });
    stroke(strokes);
    request = requestAnimationFrame(animate);
  }
  reduced.addEventListener('change', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    show(field, geometry) {
      data = field;
      plot = geometry;
      canvas.hidden = !data || !plot;
      if (canvas.hidden) {
        stop();
        return;
      }
      canvas.width = Math.round(plot.width * plot.ratio);
      canvas.height = Math.round(plot.height * plot.ratio);
      context.setTransform(plot.ratio, 0, 0, plot.ratio, 0, 0);
      context.lineWidth = 1.15;
      context.lineCap = 'round';
      particles = Array.from({ length: Math.min(320, Math.max(55, Math.round(plot.plotWidth * plot.plotHeight / 1550))) }, seed);
      refresh();
    },
  };
}

export function createCrossSection(dialog, load, municipalityAt) {
  const get = (id) => dialog.querySelector('#' + id);
  const chart = get('section-chart');
  const figure = get('section-figure');
  const places = get('section-places');
  const wind = createSectionWind(get('section-particles'));
  const status = get('section-status');
  const controls = get('section-options');
  const layers = Object.fromEntries(['humidity', 'theta', 'along', 'across', 'temperature'].map((name) =>
    [name, get('section-' + name)]));
  const values = get('section-values');
  let request;
  let data;
  let plot;
  function paint() {
    if (!data || !dialog.open) return;
    const shown = Object.fromEntries(Object.entries(layers).map(([name, box]) => [name, box.checked && !box.disabled]));
    plot = drawCrossSection(chart, data, shown);
    wind.show(shown.along ? data : null, plot);
    get('section-humidity-key').hidden = !shown.humidity;
    get('section-across-key').hidden = !shown.across;
    get('section-flow-key').hidden = !shown.along || !data.hasOmega;
  }
  async function labelPlaces(route, signal) {
    const stride = (route.points.length - 1) / PLACE_INTERVALS;
    const points = Array.from({ length: PLACE_INTERVALS + 1 }, (_, i) => route.points[i * stride]);
    const names = points.map((_, i) => {
      const tick = document.createElement('li');
      const distance = document.createElement('span');
      distance.className = 'section-distance';
      distance.textContent = (route.distance * i / PLACE_INTERVALS).toFixed(route.distance < 18 ? 1 : 0);
      const name = document.createElement('span');
      name.className = 'section-place-name';
      name.textContent = '…';
      tick.append(distance, name);
      return tick;
    });
    places.replaceChildren(...names);
    const results = await Promise.allSettled(points.map((point) => municipalityAt(point, signal)));
    if (signal.aborted) return;
    results.forEach((result, i) => {
      const label = names[i].lastElementChild;
      const name = result.status === 'fulfilled' ? result.value : null;
      if (!name) {
        label.textContent = '—';
        label.title = result.status === 'fulfilled' ? '市区町村データなし' : '地名を取得できません';
        return;
      }
      const prefecture = document.createElement('span');
      prefecture.textContent = name.prefecture;
      const municipality = document.createElement('span');
      municipality.textContent = name.municipality;
      label.replaceChildren(prefecture, municipality);
    });
  }
  new ResizeObserver(paint).observe(chart);
  controls.addEventListener('change', paint);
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
    const position = (x / plot.plotWidth * data.distance).toFixed(data.distance < 18 ? 1 : 0) +
      ' km · ' + Math.round(pressure) + ' hPa';
    if (pressure > data.surface[col]) {
      values.textContent = position + ' · 地表より下';
      return;
    }
    const format = (value, unit, digits = 1, sign = false) => Number.isFinite(value)
      ? (sign && value > 0 ? '+' : '') + value.toFixed(digits).replace('-', '−') + unit : '欠測';
    const fields = ['高度 ' + format(data.height[i] / 1000, ' km'), '温位 ' + format(data.theta[i], ' K'),
      '沿断面 ' + format(data.along[i], ' m/s', 1, true), '直交 ' + format(data.across[i], ' m/s', 1, true)];
    if (layers.along.checked && data.hasOmega) fields.push('鉛直流 ' + format(data.omega[i], ' Pa/s', 2, true));
    if (layers.temperature.checked) fields.push('気温 ' + format(data.temperature[i], ' ℃'));
    if (layers.humidity.checked) fields.push('相対湿度 ' + format(data.humidity[i], '%'));
    values.textContent = [position, ...fields].join(' · ');
  });
  chart.addEventListener('pointerleave', () => { values.textContent = ''; });
  get('section-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    request?.abort();
    wind.show(null, null);
    data = plot = null;
  });
  async function open(route, context) {
    request?.abort();
    const { signal } = request = new AbortController();
    data = plot = null;
    wind.show(null, null);
    figure.hidden = controls.hidden = true;
    places.replaceChildren();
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
      figure.hidden = controls.hidden = false;
      layers.along.disabled = !data.hasAlong;
      layers.across.disabled = !data.hasAcross;
      status.textContent = '茶色はモデルの地表より下。' +
        (data.hasAlong && !data.hasOmega ? ' 鉛直流は欠測。' : '') +
        (fields.interpolated ? ' 上層は時間内挿。' : '');
      void labelPlaces(route, signal);
      paint();
    } catch (error) {
      if (!signal.aborted) status.textContent = /[ぁ-ん一-龯]/.test(error.message)
        ? error.message : '断面データを取得できませんでした。時間をおいて選び直してください。';
    }
  }
  return { open };
}
