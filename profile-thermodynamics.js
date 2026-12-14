// Thermodynamic reference curves use liquid-water saturation.
// Moist pseudo-adiabatic derivative as documented for MetPy moist_lapse.
const KELVIN = 273.15;
const RD = 287.05;
const CP = 1004.7;
const EPSILON = .622;
const KAPPA = RD / CP;
const LATENT_HEAT = 2500840;

export const virtualTemperatureCelsius = (kelvin) => kelvin - KELVIN;
export const potentialTemperature = (celsius, pressure) => (celsius + KELVIN) * (1000 / pressure) ** KAPPA;

export function soundingProjection(format, topPressure, bottomPressure) {
  const stuve = (pressure) => (pressure / 1000) ** KAPPA;
  const pressureFraction = format === 'stuve'
    ? (pressure) => (stuve(pressure) - stuve(topPressure)) / (stuve(bottomPressure) - stuve(topPressure))
    : (pressure) => Math.log(pressure / topPressure) / Math.log(bottomPressure / topPressure);
  // Skew-T keeps the log-pressure axis and shears temperature by 30 °C per unit of log-pressure.
  const temperatureOffset = format === 'skew-t'
    ? (pressure) => 30 * Math.log(bottomPressure / pressure)
    : () => 0;
  return { pressureFraction, temperatureOffset };
}

function vaporPressure(celsius) {
  return 6.112 * Math.exp(17.67 * celsius / (celsius + 243.5));
}

function temperatureForVapor(pressure) {
  const logarithm = Math.log(pressure / 6.112);
  return 243.5 * logarithm / (17.67 - logarithm);
}

export function dewPoint(celsius, humidity) {
  return Number.isFinite(celsius) && humidity > 0 && humidity <= 100
    ? temperatureForVapor(humidity / 100 * vaporPressure(celsius)) : NaN;
}

function mixingTemperature(pressure, mixingRatio) {
  return temperatureForVapor(pressure * mixingRatio / (EPSILON + mixingRatio));
}

function humidityRatio(pressure, dewpoint) {
  const vapor = vaporPressure(dewpoint);
  return vapor < pressure ? EPSILON * vapor / (pressure - vapor) : NaN;
}

function moistDerivative(logPressure, kelvin) {
  const ratio = humidityRatio(Math.exp(logPressure), kelvin - KELVIN);
  return (RD * kelvin + LATENT_HEAT * ratio) / (CP + LATENT_HEAT ** 2 * ratio * EPSILON / (RD * kelvin ** 2));
}

export function moistTemperature(celsius, fromPressure, toPressure) {
  let kelvin = celsius + KELVIN;
  const from = Math.log(fromPressure);
  const distance = Math.log(toPressure) - from;
  const count = Math.max(1, Math.ceil(Math.abs(distance) / .035));
  const step = distance / count;
  for (let i = 0; i < count; i += 1) {
    const p = from + i * step;
    const a = moistDerivative(p, kelvin);
    const b = moistDerivative(p + step / 2, kelvin + step * a / 2);
    const c = moistDerivative(p + step / 2, kelvin + step * b / 2);
    const d = moistDerivative(p + step, kelvin + step * c);
    kelvin += step * (a + 2 * b + 2 * c + d) / 6;
  }
  return kelvin - KELVIN;
}

export function condensationLevel(pressure, celsius, dewpoint) {
  const temperature = celsius + KELVIN;
  const atDewpoint = dewpoint + KELVIN;
  if (!(pressure > 0) || !Number.isFinite(celsius) || !(atDewpoint > 100) || dewpoint > celsius + .00001 ||
      !Number.isFinite(humidityRatio(pressure, dewpoint))) return null;
  const lcl = dewpoint >= celsius - .00001 ? temperature
    : 56 + 1 / (1 / (atDewpoint - 56) + Math.log(temperature / atDewpoint) / 800);
  return { pressure: pressure * (lcl / temperature) ** (1 / KAPPA), temperature: lcl - KELVIN };
}

export function wetBulb(celsius, dewpoint, pressure) {
  // Bolton LCL, then descend along the liquid-water moist adiabat (Normand's rule).
  const lcl = condensationLevel(pressure, celsius, dewpoint);
  if (!lcl) return NaN;
  const result = moistTemperature(lcl.temperature, lcl.pressure, pressure);
  return Math.min(celsius, Math.max(dewpoint, result));
}

export function pressureAtElevation(msl, temperature, elevation) {
  const kelvin = temperature + KELVIN;
  return msl * (kelvin / (kelvin + .0065 * elevation)) ** (9.80665 / (RD * .0065));
}

function logFraction(pressure, lower, upper) {
  return Math.log(pressure / lower) / Math.log(upper / lower);
}

function endpointPressure(lower, upper, fraction) {
  return lower * (upper / lower) ** fraction;
}

export function soundingHeight(levels, pressure) {
  const exact = levels.find((level) => level.pressure === pressure && Number.isFinite(level.height));
  if (exact) return exact.height;
  for (let i = 1; i < levels.length; i += 1) {
    const [lower, upper] = [levels[i - 1], levels[i]];
    if (!(pressure < lower.pressure && pressure > upper.pressure)) continue;
    if (!(upper.height > lower.height)) return null;
    return lower.height + logFraction(pressure, lower.pressure, upper.pressure) * (upper.height - lower.height);
  }
  return null;
}

function virtualTemperature(temperature, ratio) {
  return (temperature + KELVIN) * (1 + ratio / EPSILON) / (1 + ratio);
}

function levelAt(levels, pressure) {
  const index = levels.findIndex((level) => level.pressure <= pressure);
  if (index < 0) return null;
  const upper = levels[index];
  if (upper.pressure === pressure) return upper;
  if (!index) return null;
  const lower = levels[index - 1];
  const fraction = logFraction(pressure, lower.pressure, upper.pressure);
  const interpolate = (field) => lower[field] + fraction * (upper[field] - lower[field]);
  return { pressure, temperature: interpolate('temperature'), dewpoint: interpolate('dewpoint'), height: interpolate('height') };
}

// Same parcel definitions as SHARPpy, with the Viewer’s own thermodynamic integrator.
export function boundaryLayerStarts(surface, levels, parcel) {
  if (!surface || !condensationLevel(surface.pressure, surface.temperature, surface.dewpoint)) return {};
  const pressure = surface.pressure;
  const profile = [surface, ...levels.filter((level) => level.pressure < pressure)];
  const layer = (depth) => {
    const top = levelAt(profile, pressure - depth);
    if (!top) return [];
    const samples = [...profile.filter((level) => level.pressure > top.pressure), top];
    return samples.every(({ pressure, temperature, dewpoint }) => condensationLevel(pressure, temperature, dewpoint))
      ? samples : [];
  };
  const mixedLayer = parcel === undefined || parcel === 'ml' || parcel === 'fcst' ? layer(100) : [];
  const unstableLayer = parcel === undefined || parcel === 'mu' ? layer(300) : [];
  const starts = {};
  if (mixedLayer.length) {
    let theta = 0;
    let mixing = 0;
    for (let i = 1; i < mixedLayer.length; i += 1) {
      const [bottom, top] = [mixedLayer[i - 1], mixedLayer[i]];
      const weight = (bottom.pressure - top.pressure) / 200;
      theta += (potentialTemperature(bottom.temperature, bottom.pressure) +
        potentialTemperature(top.temperature, top.pressure)) * weight;
      mixing += (humidityRatio(bottom.pressure, bottom.dewpoint) + humidityRatio(top.pressure, top.dewpoint)) * weight;
    }
    const dewpoint = mixingTemperature(pressure, mixing);
    const temperature = theta * (pressure / 1000) ** KAPPA - KELVIN;
    const top = mixedLayer.at(-1);
    const forecast = (top.temperature + KELVIN + 2) * (pressure / top.pressure) ** KAPPA - KELVIN;
    starts.ml = { ...surface, temperature, dewpoint: Math.min(dewpoint, temperature) };
    starts.fcst = { ...surface, temperature: forecast, dewpoint: Math.min(dewpoint, forecast) };
  }
  if (unstableLayer.length) {
    let best = -Infinity;
    for (let offset = 0; offset <= 300; offset += 1) {
      const sample = levelAt(unstableLayer, pressure - offset);
      const lcl = condensationLevel(sample.pressure, sample.temperature, sample.dewpoint);
      if (!lcl) continue;
      const score = moistTemperature(lcl.temperature, lcl.pressure, 1000);
      if (score > best) {
        best = score;
        starts.mu = sample;
      }
    }
  }
  return starts;
}

function parcelTrace(start, top, lcl, stops = []) {
  const range = Math.log(start.pressure / top);
  const count = Math.ceil(range / .0125);
  const pressures = [...new Set([start.pressure, top, ...stops,
    ...(lcl.pressure < start.pressure && lcl.pressure > top ? [lcl.pressure] : []),
    ...Array.from({ length: Math.max(0, count - 1) }, (_, i) => start.pressure * Math.exp(-range * (i + 1) / count)),
  ])].sort((a, b) => b - a);
  const dryRatio = humidityRatio(start.pressure, start.dewpoint);
  let previous = lcl;
  return pressures.map((pressure) => {
    if (pressure === start.pressure) return { pressure, temperature: start.temperature,
      virtual: virtualTemperature(start.temperature, dryRatio) };
    const dry = pressure > lcl.pressure;
    const temperature = dry ? (start.temperature + KELVIN) * (pressure / start.pressure) ** KAPPA - KELVIN
      : moistTemperature(previous.temperature, previous.pressure, pressure);
    if (!dry) previous = { pressure, temperature };
    const ratio = dry ? dryRatio : humidityRatio(pressure, temperature);
    return { pressure, temperature, virtual: virtualTemperature(temperature, ratio) };
  });
}

function buoyancyLayer(points, lclPressure) {
  let cape = 0;
  let lfc = null;
  let el = null;
  for (let i = 1; i < points.length; i += 1) {
    let [lower, upper] = [points[i - 1], points[i]];
    if (upper.pressure >= lclPressure || !Number.isFinite(lower.delta) || !Number.isFinite(upper.delta)) continue;
    if (lower.delta <= 0 && upper.delta <= 0) continue;
    if (lower.delta < 0 || upper.delta < 0) {
      const fraction = lower.delta / (lower.delta - upper.delta);
      const virtual = lower.parcelVirtual + fraction * (upper.parcelVirtual - lower.parcelVirtual);
      const crossing = {
        pressure: endpointPressure(lower.pressure, upper.pressure, fraction),
        parcelVirtual: virtual, environmentVirtual: virtual, delta: 0,
      };
      if (lower.delta < 0) lower = crossing;
      else upper = crossing;
    }
    lfc ??= lower;
    el = upper.delta > 0 ? null : upper.pressure;
    cape += RD * (lower.delta + upper.delta) / 2 * Math.log(lower.pressure / upper.pressure);
  }
  return { cape, lfc, el };
}

function inhibitionEnergy(points, lfc) {
  if (!lfc) return null;
  let cin = 0;
  for (let i = 1; i < points.length; i += 1) {
    const lower = points[i - 1];
    if (lower.pressure <= lfc.pressure) break;
    const upper = points[i].pressure < lfc.pressure ? lfc : points[i];
    const negative = Math.min(0, lower.delta) + Math.min(0, upper.delta);
    if (negative === 0) continue;
    // Only the negative part of a segment that crosses zero contributes.
    const fraction = -negative / (Math.abs(lower.delta) + Math.abs(upper.delta));
    const depth = Math.log(lower.pressure / upper.pressure);
    cin += RD * negative / 2 * depth * fraction;
  }
  return cin;
}

// The first LFC and last EL bound the positive-buoyancy layers of the surface parcel.
export function surfaceParcel(start, levels, environmentStart = start, includeChart = true) {
  const lcl = condensationLevel(start.pressure, start.temperature, start.dewpoint);
  if (!lcl) return null;
  const ratioAtStart = humidityRatio(environmentStart.pressure, environmentStart.dewpoint);
  if (!Number.isFinite(ratioAtStart) || !Number.isFinite(environmentStart.temperature)) return null;
  const environment = [{ ...environmentStart, virtual: virtualTemperature(environmentStart.temperature, ratioAtStart) }];
  let dryApproximation = false;
  for (const level of levels) {
    if (!(level.pressure < start.pressure)) continue;
    if (!Number.isFinite(level.temperature)) break;
    const ratio = humidityRatio(level.pressure, level.dewpoint);
    if (!Number.isFinite(ratio) && level.pressure >= 300) break;
    dryApproximation ||= !Number.isFinite(ratio);
    environment.push({ ...level,
      virtual: virtualTemperature(level.temperature, Number.isFinite(ratio) ? ratio : 0) });
  }

  const top = environment.at(-1).pressure;
  const drawingTop = includeChart ? levels.filter((level) => Number.isFinite(level.temperature)).at(-1)?.pressure : top;
  const trace = parcelTrace(start, Math.min(top, drawingTop ?? top), lcl, environment.map((level) => level.pressure));
  let layer = 0;
  const sampled = trace.filter(({ pressure }) => pressure >= top).map(({ pressure, virtual }) => {
    while (layer + 1 < environment.length && pressure < environment[layer + 1].pressure) layer += 1;
    const lower = environment[layer];
    const upper = environment[layer + 1];
    const reference = upper ? lower.virtual + logFraction(pressure, lower.pressure, upper.pressure) *
      (upper.virtual - lower.virtual) : lower.virtual;
    return { pressure, parcelVirtual: virtual, environmentVirtual: reference, delta: virtual - reference };
  });
  const { cape, lfc, el } = buoyancyLayer(sampled, lcl.pressure);
  const cin = inhibitionEnergy(sampled, lfc);
  const complete = environment.length > 1 && top <= 100;
  const incomplete = !complete || (lfc !== null && el === null);
  const energy = lfc !== null || complete ? cape : null;
  if (!includeChart) return { lcl, lfc, el: complete ? el : null, cape: incomplete ? null : energy, cin };
  const heights = [environmentStart, ...levels.filter((level) => level.pressure < start.pressure)];
  const mark = (pressure) => pressure === null ? null : { pressure, height: soundingHeight(heights, pressure) };
  const levelOfFreeConvection = mark(lfc?.pressure ?? null);
  if (lfc) {
    // A shared vertex keeps the displayed crossing exact on all pressure projections.
    const next = sampled.findIndex(({ pressure }) => pressure <= lfc.pressure);
    if (sampled[next]?.pressure !== lfc.pressure) sampled.splice(next, 0, lfc);
    levelOfFreeConvection.parcelVirtual = lfc.parcelVirtual;
    levelOfFreeConvection.virtualCrossing = lfc.delta === 0;
  }
  return {
    ...start, trace, virtualProfile: sampled, lcl: mark(lcl.pressure), lfc: levelOfFreeConvection, el: mark(el),
    cape: energy, cin, incomplete,
    dryApproximation,
  };
}

export function showalterParcel(levels, surfacePressure, launch = 850, target = 500) {
  if (Number.isFinite(surfacePressure) && surfacePressure < launch) return null;
  const start = levels.find(({ pressure }) => pressure === launch);
  const end = levels.find(({ pressure }) => pressure === target);
  if (!start || !Number.isFinite(end?.temperature)) return null;
  const lcl = condensationLevel(start.pressure, start.temperature, start.dewpoint);
  if (!lcl) return null;
  const trace = parcelTrace(start, target, lcl);
  return { trace, index: end.temperature - trace.at(-1).temperature, environment: end.temperature };
}

let curves;
export function soundingCurves() {
  if (curves) return curves;
  const levels = Array.from({ length: 81 }, (_, i) => 1000 * 10 ** (-i / 80));
  const dry = Array.from({ length: 29 }, (_, i) => 240 + i * 10).map((potential) =>
    levels.map((pressure) => [potential * (pressure / 1000) ** KAPPA - KELVIN, pressure]));
  const moist = Array.from({ length: 11 }, (_, i) => -50 + 10 * i).map((initial) => {
    let temperature = initial;
    let previous = 1000;
    return levels.map((pressure) => {
      temperature = moistTemperature(temperature, previous, pressure);
      previous = pressure;
      return [temperature, pressure];
    });
  });
  const mixing = [.1, .2, .4, .8, 1, 2, 4, 8, 12, 16, 24, 32].map((ratio) =>
    levels.map((pressure) => [mixingTemperature(pressure, ratio / 1000), pressure]));
  curves = [
    { label: '乾燥断熱線', color: '#806951', dashes: [], paths: dry },
    { label: '湿潤断熱線', color: '#497867', dashes: [5, 3], paths: moist },
    { label: '等混合比線', color: '#66669a', dashes: [2, 3], paths: mixing },
  ];
  return curves;
}
