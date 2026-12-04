const byId = (id) => document.getElementById(id);
const canvas = byId('map');
const context = canvas.getContext('2d');
const region = byId('region');
const time = byId('time');
const status = byId('status');
const regions = {
  japan: [122, 150, 24, 47],
  north: [137, 147.1, 37.5, 46],
  east: [134.5, 142.8, 33.4, 39],
  west: [129, 137.5, 32, 36.4],
  south: [122, 132.6, 24, 34],
};
const colors = ['#927ac7', '#655eae', '#354db7', '#216eae', '#168386', '#f0d051', '#ed8f4a', '#ae3157'];
const thresholds = [1, 10, 20, 50, 100, 200, 300, 500];
const format = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const places = [
  [141.35, 43.06, '札幌'], [140.87, 38.27, '仙台'], [139.69, 35.69, '東京'],
  [136.90, 35.18, '名古屋'], [135.50, 34.69, '大阪'], [132.46, 34.39, '広島'],
  [130.40, 33.60, '福岡'], [127.68, 26.21, '那覇'],
];
let geometry;
let models;
let modelKey = 'msm';
let requestedEnd;

function source(url) {
  return fetch(url, { cache: 'no-cache' }).then((response) => {
    if (!response.ok) throw new Error('取得できません');
    return response.json();
  });
}

function setStatus(message, warning = false) {
  status.textContent = message;
  status.classList.toggle('warn', warning);
}

function selectFrames(model, preferred) {
  const now = Date.now();
  const target = preferred ? Date.parse(preferred) : now;
  if (!preferred) {
    const upcoming = model.frames.findIndex((frame) => Date.parse(frame.end) >= now);
    return upcoming >= 0 ? upcoming : model.frames.length - 1;
  }
  const distance = (frame) => Math.abs(Date.parse(frame.end) - target);
  return model.frames.reduce((best, frame, index) => distance(frame) < distance(model.frames[best]) ? index : best, 0);
}

function populateTimes(preferred) {
  if (!models) return;
  const model = models[modelKey];
  time.replaceChildren(...model.frames.map((frame) => new Option(
    format.format(new Date(frame.end)) + ' JST', frame.end,
  )));
  time.disabled = false;
  time.selectedIndex = selectFrames(model, preferred);
  draw();
}

function color(value) {
  if (value < 0) return '#8c9da7';
  for (let index = thresholds.length - 1; index >= 0; index -= 1) {
    if (value >= thresholds[index]) return colors[index];
  }
  return null;
}

function draw() {
  if (!models || !geometry) return;
  const model = models[modelKey];
  const frame = model.frames[time.selectedIndex];
  requestedEnd = frame.end;
  const end = new Date(frame.end);
  const start = new Date(end.getTime() - model.interval * 3600000);
  const ft = (end - new Date(model.run)) / 3600000;
  const rangeLabel = format.format(start) + ' 〜 ' + format.format(end) + ' JST';
  byId('period').textContent = rangeLabel;
  byId('details').textContent = '初期値 ' + format.format(new Date(model.run)) + ' JST ／ FT' + ft +
    ' ／ ' + (modelKey === 'msm' ? '約5 km格子' : '0.5°格子');
  byId('unit').textContent = model.interval + '時間雨量（mm）';
  byId('previous').disabled = time.selectedIndex === 0;
  byId('next').disabled = time.selectedIndex >= model.frames.length - 1;
  canvas.setAttribute('aria-label', modelKey.toUpperCase() + ' の降水量地図 ' + rangeLabel);
  byId('map-message').hidden = true;
  const old = Date.now() - new Date(model.run) > (modelKey === 'msm' ? 10 : 15) * 3600000;
  setStatus(old ? '初期値が古くなっています' : '最新の配信版', old);

  const [west, east, south, north] = regions[region.value];
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const lonScale = Math.cos(Math.PI * (north + south) / 360);
  const scale = Math.min((w - 35) / ((east - west) * lonScale), (h - 32) / (north - south));
  const spanX = (east - west) * scale * lonScale;
  const spanY = (north - south) * scale;
  const left = (w - spanX) / 2;
  const top = (h - spanY) / 2;
  const x = (lon) => left + (lon - west) * scale * lonScale;
  const y = (lat) => top + (north - lat) * scale;

  context.fillStyle = '#dbe6eb';
  context.fillRect(0, 0, w, h);
  context.save();
  context.beginPath();
  context.rect(left, top, spanX, spanY);
  context.clip();
  function lines(geometryLines, fill, stroke) {
    context.beginPath();
    for (const points of geometryLines) {
      context.moveTo(x(points[0][0]), y(points[0][1]));
      for (const [lon, lat] of points.slice(1)) context.lineTo(x(lon), y(lat));
    }
    if (fill) {
      context.fillStyle = fill;
      context.fill('evenodd');
    }
    if (stroke) {
      context.strokeStyle = stroke;
      context.lineWidth = .65;
      context.stroke();
    }
  }
  lines(geometry.coast, '#f2f0e9', null);
  const [x0, y0, dx, dy, nx] = model.grid;
  let offset = 0;
  const cells = frame.cells;
  for (let i = 0; i < cells.length; i += 2) {
    let n = cells[i];
    const paint = color(cells[i + 1]);
    if (!paint) {
      offset += n;
      continue;
    }
    context.fillStyle = paint;
    while (n > 0) {
      const col = offset % nx;
      const row = Math.floor(offset / nx);
      const length = Math.min(n, nx - col);
      const a = Math.round(x(x0 + (col - .5) * dx) * ratio) / ratio;
      const b = Math.round(x(x0 + (col + length - .5) * dx) * ratio) / ratio;
      const c = Math.round(y(y0 + (row + .5) * dy) * ratio) / ratio;
      const d = Math.round(y(y0 + (row - .5) * dy) * ratio) / ratio;
      context.fillRect(a, c, b - a, d - c);
      offset += length;
      n -= length;
    }
  }
  lines(geometry.coast, null, '#486276');
  lines(geometry.prefectures, null, '#617681');
  context.fillStyle = '#172d3d';
  context.strokeStyle = '#f7f9fa';
  context.lineWidth = 3;
  context.font = (w < 520 ? '10' : '12') + 'px system-ui';
  for (const [lon, lat, label] of places) {
    if (lon <= west || lon >= east || lat <= south || lat >= north) continue;
    context.beginPath();
    context.arc(x(lon), y(lat), 2.2, 0, 2 * Math.PI);
    context.fill();
    context.strokeText(label, x(lon) + 4, y(lat) - 3);
    context.fillText(label, x(lon) + 4, y(lat) - 3);
  }
  context.restore();
  context.strokeStyle = '#859ca9';
  context.lineWidth = .75;
  context.strokeRect(left, top, spanX, spanY);
  context.fillStyle = '#486276';
  context.font = '10px system-ui';
  context.fillText(west + '°E', left, top + spanY + 12);
  context.textAlign = 'right';
  context.fillText(east + '°E', left + spanX, top + spanY + 12);
  context.textAlign = 'left';
}

for (const key of ['msm', 'gsm']) {
  byId(key).addEventListener('click', () => {
    modelKey = key;
    byId('msm').setAttribute('aria-pressed', key === 'msm');
    byId('gsm').setAttribute('aria-pressed', key === 'gsm');
    populateTimes(requestedEnd);
  });
}
region.addEventListener('change', draw);
time.addEventListener('change', draw);
for (const [id, delta] of [['previous', -1], ['next', 1]]) {
  byId(id).addEventListener('click', () => {
    if (time.disabled) return;
    time.selectedIndex += delta;
    draw();
  });
}
byId('previous').disabled = true;
byId('next').disabled = true;
new ResizeObserver(draw).observe(canvas);

async function update() {
  try {
    if (!geometry) geometry = await source('boundaries.json');
    const data = await source('data/forecast.json');
    if (data.schema !== 1 || !data.models?.msm?.frames?.length || !data.models?.gsm?.frames?.length) {
      throw new Error('未対応のデータ形式');
    }
    models = data.models;
    populateTimes(requestedEnd);
  } catch {
    if (!models) {
      byId('map-message').textContent = '降水分布を取得できません';
      byId('period').textContent = 'データ未取得';
    }
    setStatus('取得できませんでした。次回再試行します', true);
  }
}
update();
setInterval(update, 300000);
