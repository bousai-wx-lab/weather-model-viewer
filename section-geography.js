const EARTH_RADIUS = 6371;
const DEG = Math.PI / 180;
const OFFSHORE_LIMIT = 50;
const LABEL_SPACING = 100;
const regionNames = new Intl.DisplayNames(['ja'], { type: 'region' });

const lerp = (a, b, f) => a + f * (b - a);
const cross2 = (ax, ay, bx, by) => ax * by - ay * bx;
const unit = ([lon, lat]) => [Math.cos(lat * DEG) * Math.cos(lon * DEG),
  Math.cos(lat * DEG) * Math.sin(lon * DEG), Math.sin(lat * DEG)];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function bounds(points) {
  const x = points.map(([lon]) => lon);
  const y = points.map(([, lat]) => lat);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

function contains([x, y], [west, south, east, north]) {
  return x >= west && x <= east && y >= south && y <= north;
}

function inside([x, y], ring) {
  let result = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, y0] = ring[j];
    const [x1, y1] = ring[i];
    if ((y0 > y) !== (y1 > y) && x < lerp(x0, x1, (y - y0) / (y1 - y0))) result = !result;
  }
  return result;
}

function coastIntersections(points, rings) {
  const hits = [];
  for (let i = 1; i < points.length; i += 1) {
    const [ax, ay] = points[i - 1];
    const [bx, by] = points[i];
    const dx = bx - ax;
    const dy = by - ay;
    for (const [ring, [west, south, east, north]] of rings) {
      if (Math.max(ax, bx) < west || Math.min(ax, bx) > east ||
          Math.max(ay, by) < south || Math.min(ay, by) > north) continue;
      for (let k = 0, j = ring.length - 1; k < ring.length; j = k++) {
        const [cx, cy] = ring[j];
        const [ex, ey] = ring[k];
        const vx = ex - cx;
        const vy = ey - cy;
        const span = cross2(dx, dy, vx, vy);
        if (!span) continue;
        const t = cross2(cx - ax, cy - ay, vx, vy) / span;
        const u = cross2(cx - ax, cy - ay, dx, dy) / span;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) hits.push((i - 1 + t) / (points.length - 1));
      }
    }
  }
  hits.sort((a, b) => a - b);
  return hits.filter((value, i) => value > 1e-6 && value < 1 - 1e-6 && (!i || value - hits[i - 1] > 1e-6));
}

function terrainFeatures(heights, spans, distance) {
  const count = heights.length - 1;
  const sampleKm = distance / count;
  const radius = Math.max(2, Math.round(28 / sampleKm));
  const footRadius = Math.max(1, Math.round(10 / sampleKm));
  const features = [];
  for (const { start, end, land } of spans) {
    if (!land) continue;
    const first = Math.ceil(start * count);
    const last = Math.floor(end * count);
    const smooth = heights.slice(first, last + 1).map((height, i, span) => {
      const previous = span[i - 1], next = span[i + 1];
      return Number.isFinite(previous) && Number.isFinite(next) ? (previous + 2 * height + next) / 4 : height;
    });
    for (let i = 1; i < smooth.length - 1; i += 1) {
      const height = smooth[i];
      const left = smooth.slice(Math.max(0, i - radius), i);
      const right = smooth.slice(i + 1, i + radius + 1);
      const leftLow = Math.min(...left), rightLow = Math.min(...right);
      const leftHigh = Math.max(...left), rightHigh = Math.max(...right);
      const ridge = height - Math.max(leftLow, rightLow);
      const valley = Math.min(leftHigh, rightHigh) - height;
      const at = (first + i) / count;
      if (ridge >= 55 && height >= leftHigh && height > rightHigh) features.push({ at, kind: 'peak', score: ridge });
      else if (valley >= 45 && height <= leftLow && height < rightLow) features.push({ at, kind: 'valley', score: valley });
      else {
        const before = smooth[Math.max(0, i - footRadius)];
        const after = smooth[Math.min(smooth.length - 1, i + footRadius)];
        const rise = Math.max(before, after) - height;
        const flat = Math.abs(Math.min(before, after) - height);
        if (rise >= 140 && flat <= 40) features.push({ at, kind: 'foot', score: rise - flat });
      }
    }
  }
  const separated = [];
  const limit = Math.min(14, Math.max(4, Math.ceil(distance / 30)));
  features.sort((a, b) => (b.kind !== 'foot') - (a.kind !== 'foot') || b.score - a.score);
  for (const feature of features) {
    const separation = clampDistance(distance / 22, 1.5, 13);
    if (separated.every(({ at }) => Math.abs(at - feature.at) * distance >= separation)) separated.push(feature);
    if (separated.length === limit) break;
  }
  return separated;
}

const clampDistance = (value, min, max) => Math.min(max, Math.max(min, value));

export function sectionGeography(route, coast, geography, elevation = []) {
  const { points, distance, normal } = route;
  const [west, south, east, north] = bounds(points);
  const rings = coast.map((ring) => [ring, bounds(ring)])
    .filter(([, box]) => box[0] <= east && box[1] <= north && box[2] >= west && box[3] >= south);
  function pointAt(fraction) {
    const position = fraction * (points.length - 1);
    const i = Math.min(points.length - 2, Math.floor(position));
    return points[i].map((value, j) => lerp(value, points[i + 1][j], position - i));
  }
  const landAt = (point) => rings.some(([ring, box]) => contains(point, box) && inside(point, ring));
  const stops = [0, ...coastIntersections(points, rings), 1];
  const surface = [];
  for (let i = 1; i < stops.length; i += 1) {
    const [start, end] = [stops[i - 1], stops[i]];
    const land = landAt(pointAt((start + end) / 2));
    const previous = surface.at(-1);
    if (previous?.land === land) previous.end = end;
    else surface.push({ start, end, land });
  }
  const areas = geography?.areas ?? [];
  const places = geography?.places ?? [];
  const regionAt = (point) => areas.find(([, , box, polygons]) =>
    contains(point, box) && polygons.some((ring) => inside(point, ring)));
  function landMarker(at, probe, land) {
    const sign = land.start === at ? 1 : -1;
    const reach = (land.end - land.start) / 2;
    const nearby = [...new Set([2.5, 5, 7].map((km) => Math.min(km / distance, reach)))];
    const samples = surface.length > 1 ? [probe, ...nearby.map((offset) => pointAt(at + sign * offset))] : [probe];
    const region = samples.map(regionAt).find(Boolean);
    const country = region?.[0];
    const foreign = country && country !== 'JP';
    const label = region ? (foreign ? regionNames.of(country) + '・' : '') + region[1] : '地名データなし';
    return { at, label, probes: foreign ? [] : samples, kind: surface.length > 1 ? 'coast' : 'land' };
  }
  const markers = surface.slice(1).map((span, i) => {
    const land = span.land ? span : surface[i];
    const at = span.start;
    const sign = span.land ? 1 : -1;
    const probe = pointAt(at + sign * Math.min(.35 / distance, (land.end - land.start) / 2));
    return landMarker(at, probe, land);
  });
  if (surface.length === 1 && surface[0].land) {
    markers.push(landMarker(.5, pointAt(.5), surface[0]));
  }
  const a = unit(points[0]);
  const [nx, ny, nz] = normal;
  const tangent = [ny * a[2] - nz * a[1], nz * a[0] - nx * a[2], nx * a[1] - ny * a[0]];
  function project(lon, lat) {
    if (lon < west - 1 || lon > east + 1 || lat < south - .5 || lat > north + .5) return null;
    const vector = unit([lon, lat]);
    const fraction = EARTH_RADIUS * Math.atan2(dot(vector, tangent), dot(vector, a)) / distance;
    const at = clampDistance(fraction, 0, 1);
    const point = pointAt(at);
    const nearby = EARTH_RADIUS * Math.acos(clampDistance(dot(vector, unit(point)), -1, 1));
    return { fraction, at, point, nearby };
  }
  const offshore = [];
  for (const [name, lon, lat, country] of places) {
    const projected = project(lon, lat);
    if (projected && projected.nearby <= OFFSHORE_LIMIT && !landAt(projected.point)) {
      const label = (country && country !== 'JP' ? regionNames.of(country) + '・' : '') + name + '近海';
      offshore.push({ at: projected.at, label, distance: projected.nearby, kind: 'offshore', probes: [] });
    }
  }
  offshore.sort((a, b) => a.distance - b.distance);
  for (const marker of offshore) {
    if (markers.every(({ at, label }) => label !== marker.label && Math.abs(at - marker.at) * distance >= LABEL_SPACING)) {
      markers.push(marker);
    }
  }
  const mountains = (geography?.mountains ?? []).flatMap(([name, lon, lat]) => {
    const projected = project(lon, lat);
    return projected && projected.nearby <= 4 ? [{ name, ...projected }] : [];
  });
  const featureNames = { peak: '山頂', valley: '谷底', foot: '麓' };
  if (elevation.length === points.length) {
    for (const { at, kind } of terrainFeatures(elevation, surface, distance)) {
      const point = pointAt(at);
      const region = regionAt(point);
      const country = region?.[0];
      const feature = featureNames[kind];
      const peak = kind === 'peak' ? mountains.reduce((best, mountain) => {
        const along = Math.abs(at - mountain.at) * distance;
        const difference = Math.hypot(along, mountain.nearby);
        return difference < (best?.difference ?? 7) ? { mountain, difference } : best;
      }, null) : null;
      const place = peak ? peak.mountain.name + '付近' : region?.[1];
      const prefix = country && country !== 'JP' ? regionNames.of(country) + '・' : '';
      markers.push({ at, kind, feature: peak ? '' : feature, label: place ? (peak ? '' : feature + ' · ') + prefix + place : feature,
        probes: peak || (country && country !== 'JP') ? [] : [point] });
    }
  }
  const cities = [];
  for (const [name, lon, lat, country, population] of geography?.cities ?? []) {
    const projected = project(lon, lat);
    const radius = Math.min(13, 5 + 4 * Math.log10(population / 50000));
    if (!projected || projected.fraction < 0 || projected.fraction > 1 || projected.nearby > radius || !landAt(projected.point)) continue;
    const prefix = country && country !== 'JP' ? regionNames.of(country) + '・' : '';
    const label = prefix + name + (projected.nearby > 2 ? '付近' : '');
    cities.push({ at: projected.at, label, kind: 'city', probes: [], population });
  }
  const selectedCities = [];
  for (const city of cities.sort((a, b) => b.population - a.population)) {
    if (selectedCities.every(({ at, label }) => label !== city.label && Math.abs(at - city.at) * distance > Math.min(12, distance / 30))) {
      selectedCities.push(city);
    }
    if (selectedCities.length === 14) break;
  }
  markers.push(...selectedCities);
  return { surface, markers: markers.sort((a, b) => a.at - b.at) };
}
