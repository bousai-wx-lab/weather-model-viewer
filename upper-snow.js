import { MISSING, PRECIPITATION_PHASE as PHASE, fieldAt, gridSample, snowfall } from './layers.js?v=gsm-native-times';

const MELTING = 2;
const FREEZING_SURFACE = .5;
const ICE_PELLET_AREA = 1000;

// Read from the top down so pressure surfaces beneath the terrain cannot contribute
// to the warm maximum or to the cold-layer area. Keep the first lower surface for interpolation.
export function precipitationProfileAtElevation(elevation, sample, levels) {
  const above = [];
  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const point = sample(levels[i]);
    if (!Number.isFinite(point.height) || !Number.isFinite(point.temperature)) return null;
    const previous = above.at(-1);
    if (previous && point.height >= previous.height) return null;
    if (point.height === elevation) return { ground: point, above: above.reverse() };
    if (point.height < elevation) {
      if (!previous) return null;
      const fraction = (elevation - point.height) / (previous.height - point.height);
      return { ground: { height: elevation, temperature: point.temperature + fraction * (previous.temperature - point.temperature) },
        above: above.reverse() };
    }
    above.push(point);
  }
  if (levels[0].pressure !== 1000) return null;
  return { ground: above.pop(), above: above.reverse(), belowLowestLevel: true };
}

function coldArea(lower, upper) {
  const a = lower.temperature;
  const b = upper.temperature;
  const depth = upper.height - lower.height;
  if (a <= 0 && b <= 0) return depth * (1 - (a + b) / 2);
  const colder = Math.min(a, b);
  if (colder >= 0) return 0;
  // Integrate only the portion of the segment at or below 0°C. Shifting the
  // temperatures by -1°C is equivalent to adding its thickness to the area.
  const coldDepth = depth * -colder / Math.abs(a - b);
  return coldDepth * (1 - colder / 2);
}

export function precipitationFromProfile(rain, surfaceTemperature, profile, { atSurface = false } = {}) {
  if (rain === 0) return { snow: 0, phase: PHASE.NONE };
  if (!(rain > 0) || !profile) return { snow: MISSING, phase: MISSING };
  const { ground, above, belowLowestLevel } = profile;
  const temperature = above.reduce((highest, point) => Math.max(highest, point.temperature), ground.temperature);
  const snow = snowfall(rain, temperature);
  if (temperature < MELTING) return { snow, phase: temperature < 1 ? PHASE.SNOW : PHASE.SLEET };

  const warmLevel = above.findIndex((point) => point.temperature >= MELTING);
  const freezingGround = ground.temperature <= 0;
  const marginalGround = atSurface && ground.temperature > 0 && ground.temperature <= MELTING;
  if (warmLevel >= 0 && (freezingGround || marginalGround)) {
    // The nearest qualifying warm layer is the last potential melt on the way down.
    let area = 0;
    let lower = ground;
    for (let i = 0; i <= warmLevel; i += 1) {
      const upper = above[i];
      area += coldArea(lower, upper);
      lower = upper;
    }
    if (freezingGround && area >= ICE_PELLET_AREA) return { snow, phase: PHASE.ICE_PELLETS };
    if (freezingGround && belowLowestLevel) return { snow, phase: MISSING };
    if (area > 0) return { snow, phase: freezingGround ? PHASE.FREEZING_HIGH : PHASE.FREEZING_LOW };
  }

  // A corrected temperature of 2°C or more can reach rain without a warm layer
  // above it. Only now use the model's independent 2 m temperature.
  const phase = !Number.isFinite(surfaceTemperature) ? MISSING
    : surfaceTemperature <= FREEZING_SURFACE ? PHASE.FREEZING_LOW : PHASE.RAIN;
  return { snow, phase };
}

export function calculateUpperSnow({ grid, upperGrid, levels, air, elevation, heightFactor, rain, temperature }) {
  const [west, south, dx, dy, width, height] = grid;
  const snow = new Float32Array(width * height);
  const phase = new Int16Array(snow.length);
  const fields = levels.map((pressure) => ({ pressure, height: air['geopotential_height_' + pressure + 'hPa'],
    temperature: air['temperature_' + pressure + 'hPa'] }));
  for (let i = 0; i < snow.length; i += 1) {
    const amount = rain[i];
    let profile;
    if (amount > 0 && elevation[i] !== MISSING) {
      const at = gridSample(upperGrid, [west + i % width * dx, south + Math.floor(i / width) * dy]);
      profile = precipitationProfileAtElevation(elevation[i], (level) => ({ height: at(level.height) * heightFactor,
        temperature: at(level.temperature) }), fields);
    }
    const result = precipitationFromProfile(amount, fieldAt(temperature, i), profile, { atSurface: true });
    snow[i] = result.snow;
    phase[i] = result.phase;
  }
  return { snow_upper: snow, precipitation_phase: phase };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data }) => {
    const fields = calculateUpperSnow(data);
    self.postMessage(fields, Object.values(fields).map((values) => values.buffer));
  };
}
