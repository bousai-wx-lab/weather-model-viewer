import { cellIndex, gridSample } from './layers.js?v=gsm-native-times';
import { dewPoint, pressureAtElevation } from './profile-thermodynamics.js?v=cross-section-wind';
import { precipitationFromProfile } from './upper-snow.js?v=section-precipitation-height';

export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const KM_LAT = 111.2;
export const kmLongitude = lat => KM_LAT * Math.cos(lat * Math.PI / 180);

function sampleLevel(pressure, height, temperature, humidity, u, v, omega) {
  const w = -omega * 287.05 * (temperature + 273.15) / (9.80665 * pressure * 100);
  return { pressure, height, temperature, wet: humidity === 100 && Number.isFinite(temperature) ? 0 : Math.max(0, temperature - dewPoint(temperature, humidity)), u, v, w };
}

export function columnAt(fields, point) {
  const { surfaceGrid, upperGrid, ground, air, heightFactor, elevation, levels } = fields;
  const s = gridSample(surfaceGrid, point);
  const a = gridSample(upperGrid, point);
  const height = s(elevation);
  const t = s(ground.temperature_2m);
  const pressure = pressureAtElevation(s(ground.pressure_msl), t, height);
  if (!Number.isFinite(pressure)) return null;
  const profile = [sampleLevel(pressure, height, t, s(ground.relative_humidity_2m),
    s(ground.wind_u_component_10m), s(ground.wind_v_component_10m), 0)];
  for (const p of levels) {
    if (p >= pressure) continue;
    const read = key => a(air[key + '_' + p + 'hPa']);
    const z = read('geopotential_height') * heightFactor;
    if (!Number.isFinite(z)) break;
    if (z <= profile.at(-1).height) continue;
    profile.push(sampleLevel(p, z, read('temperature'), read('relative_humidity'),
      read('wind_u_component'), read('wind_v_component'), read('vertical_velocity')));
  }
  const rain = ground.precipitation?.[cellIndex(surfaceGrid, point)?.index];
  return { profile, rain, height, top: profile.at(-1).height };
}

function bracket(column, height) {
  if (!column || height < column.height || height > column.top) return null;
  const index = column.profile.findIndex(level => level.height >= height);
  const high = column.profile[index], low = column.profile[Math.max(0, index - 1)];
  const f = high === low ? 0 : (height - low.height) / (high.height - low.height);
  return { low, high, f, index };
}

function interpolate({ low, high, f }, field) {
  if (f === 0) return low[field];
  if (f === 1) return high[field];
  return low[field] + f * (high[field] - low[field]);
}

export function atHeight(column, height, field) {
  const sample = bracket(column, height);
  return sample ? interpolate(sample, field) : NaN;
}

// The accumulation establishes precipitation at the ground. The moist-layer
// midpoint is a diagnostic origin, not a modeled hydrometeor measurement.
export function rainSource(column) {
  if (!(column?.rain > 0)) return null;
  let base, ceiling, depth = 0;
  for (let z = column.height; z <= column.top; z += 200) {
    if (atHeight(column, z, 'wet') <= 3) {
      base ??= z;
      if (z - base > depth) {
        depth = z - base;
        ceiling = (z + base) / 2;
      }
    } else base = undefined;
  }
  if (!ceiling) return null;
  const phases = [];
  for (let z = column.height; z <= ceiling + 100; z += 100) {
    const height = Math.min(z, ceiling);
    const sample = bracket(column, height);
    const t = interpolate(sample, 'temperature');
    const above = column.profile.slice(sample.index).filter(level => level.height > height);
    const phase = Number.isFinite(t) && above.every(level => Number.isFinite(level.temperature))
      ? precipitationFromProfile(column.rain, t, { ground: { height, temperature: t }, above }).phase : 0;
    phases.push(phase);
  }
  return { ceiling, phases };
}

export function volumeGrid(fields, lon, lat, radius) {
  const nx = 35, ny = 33;
  const step = radius * 2 / (ny - 1);
  const kx = kmLongitude(lat);
  const rows = Array.from({ length: nx * ny }, (_, i) => {
    const x = (i % nx - (nx - 1) / 2) * step, y = (Math.floor(i / nx) - (ny - 1) / 2) * step;
    const point = [lon + x / kx, lat + y / KM_LAT];
    return { x, y, column: columnAt(fields, point) };
  });
  const sample = (x, y, z, vector) => {
    const gx = x / step + (nx - 1) / 2, gy = y / step + (ny - 1) / 2;
    const i = Math.floor(gx), j = Math.floor(gy);
    if (i < 0 || j < 0 || i >= nx - 1 || j >= ny - 1) return null;
    const fx = gx - i, fy = gy - j;
    const v = [0, 0, 0];
    let vertical = true;
    for (const [di,dj,weight] of [[0,0,(1-fx)*(1-fy)],[1,0,fx*(1-fy)],[0,1,(1-fx)*fy],[1,1,fx*fy]]) {
      if (weight === 0) continue;
      const b = bracket(rows[(j + dj) * nx + i + di].column, z);
      if (!b) return null;
      if (!vector) {
        v[0] += interpolate(b, 'wet') * weight;
        continue;
      }
      v[0] += interpolate(b, 'u') * weight;
      v[1] += interpolate(b, 'v') * weight;
      const w = interpolate(b, 'w');
      if (Number.isFinite(w)) v[2] += w * weight;
      else vertical = false;
    }
    if (!vertical) v[2] = 0;
    return v.every(Number.isFinite) ? v : null;
  };
  return { rows, nx, ny, step, lon, lat, kx,
    wind: (x,y,z) => sample(x,y,z,true),
    wet: (x,y,z) => sample(x,y,z,false)?.[0] ?? NaN };

}

// Time along an instantaneous streamline determines the moving highlights.
// Positions use km horizontally and metres vertically. Time is in seconds.
export function traceWind(grid, start, spacing) {
  const path = [];
  let [x,y,z] = start, time = 0;
  for (let i = 0; i < 22; i++) {
    const v = grid.wind(x,y,z);
    if (!v) break;
    const speed = Math.hypot(...v);
    if (speed < .15) break;
    path.push({ point: [x,y,z], speed, time });
    const dt = Math.min(1800, spacing * 1000 / speed);
    const mid = grid.wind(x + v[0]*dt/2000, y + v[1]*dt/2000, z + v[2]*dt/2);
    if (!mid) break;
    x += mid[0]*dt/1000; y += mid[1]*dt/1000; z += mid[2]*dt;
    time += dt;
  }
  return path;
}

// Intersect a tetrahedron with the 0 °C isotherm. The same diagonal on
// adjacent cells joins the surface even when there are multiple inversions.
export function freezingPolygon(vertices) {
  if (!vertices.every(v => Number.isFinite(v[3]))) return [];
  const cold = vertices.filter(v => v[3] < 0), warm = vertices.filter(v => v[3] >= 0);
  if (!cold.length || !warm.length) return [];
  const cross = (a,b) => {
    const f = a[3] / (a[3] - b[3]);
    return [0,1,2].map(i => a[i] + f * (b[i] - a[i]));
  };
  if (cold.length === 2) return [cross(cold[0],warm[0]), cross(cold[0],warm[1]),
    cross(cold[1],warm[1]), cross(cold[1],warm[0])];
  const [single, three] = cold.length === 1 ? [cold,warm] : [warm,cold];
  return three.map(v => cross(single[0],v));
}
