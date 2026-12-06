// Reference curves on temperature / log-pressure axes, with liquid-water saturation.
// Moist pseudo-adiabatic derivative as documented for MetPy moist_lapse.
const KELVIN = 273.15;
const RD = 287.05;
const CP = 1004.7;
const EPSILON = .622;
const KAPPA = RD / CP;
const LATENT_HEAT = 2500840;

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

function moistDerivative(logPressure, kelvin) {
  const vapor = vaporPressure(kelvin - KELVIN);
  const ratio = EPSILON * vapor / (Math.exp(logPressure) - vapor);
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

export function wetBulb(celsius, dewpoint, pressure) {
  if (!Number.isFinite(celsius) || !Number.isFinite(dewpoint) || !(pressure > 0) || dewpoint > celsius + .00001) return NaN;
  if (dewpoint >= celsius - .00001) return celsius;
  const temperature = celsius + KELVIN;
  const atDewpoint = dewpoint + KELVIN;
  if (!(atDewpoint > 100)) return NaN;
  // Bolton LCL, then descend along the liquid-water moist adiabat (Normand's rule).
  const lcl = 56 + 1 / (1 / (atDewpoint - 56) + Math.log(temperature / atDewpoint) / 800);
  const lclPressure = pressure * (lcl / temperature) ** (1 / KAPPA);
  const result = moistTemperature(lcl - KELVIN, lclPressure, pressure);
  return Math.min(celsius, Math.max(dewpoint, result));
}

let curves;
export function emagramCurves() {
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
