import { MISSING, NO_CONVECTION_LEVEL, OUTSIDE_INDEX_DOMAIN, SHOWALTER_LEVELS, cellIndex } from './layers.js?v=cin-ssi';
import { boundaryLayerStarts, condensationLevel, dewPoint, pressureAtElevation, showalterParcel,
  surfaceParcel } from './profile-thermodynamics.js?v=cin-ssi';

export function calculateIndexGrid({
  grid, groundGrid, ground, elevation, air, levels, parcel, kind, firstRow = 0, lastRow = grid[5],
}) {
  const [west, south, dx, dy, width] = grid;
  const showalter = SHOWALTER_LEVELS[kind];
  const fields = (showalter || kind === 'lcl' ? [kind] : ['cape', 'cin', 'lfc', 'el'])
    .map((name) => [name, new Float32Array(width * (lastRow - firstRow)).fill(MISSING)]);
  const output = Object.fromEntries(fields);
  const profile = levels.map((pressure) => ({
    pressure, temperatures: air['temperature_' + pressure + 'hPa'],
    humidities: air['relative_humidity_' + pressure + 'hPa'],
  }));
  const isobaric = parcel?.startsWith('p') ? Number(parcel.slice(1)) : null;
  for (let y = firstRow; y < lastRow; y += 1) for (let x = 0; x < width; x += 1) {
    const cell = cellIndex(groundGrid, [west + x * dx, south + y * dy]);
    const i = y * width + x;
    const at = i - firstRow * width;
    if (!cell) {
      for (const [, values] of fields) values[at] = OUTSIDE_INDEX_DOMAIN;
      continue;
    }
    const s = cell.index;
    const t = ground.temperature_2m[s];
    const height = elevation[s];
    const pressure = pressureAtElevation(ground.pressure_msl[s], t, height);
    if (!Number.isFinite(pressure) || !Number.isFinite(t) || !Number.isFinite(height)) continue;
    const levelsAtCell = profile.map(({ pressure, temperatures, humidities }) => {
      const temperature = temperatures[i];
      return { pressure, temperature, dewpoint: dewPoint(temperature, humidities?.[i]) };
    });
    if (showalter) {
      const value = showalterParcel(levelsAtCell, pressure, ...showalter)?.index;
      if (Number.isFinite(value)) output[kind][at] = value * 10;
      continue;
    }
    const surface = { pressure, temperature: t, dewpoint: dewPoint(t, ground.relative_humidity_2m?.[s]) };
    const start = isobaric
      ? levelsAtCell.find((level) => level.pressure === isobaric && isobaric <= pressure)
      : parcel === 'sfc' ? surface : boundaryLayerStarts(surface, levelsAtCell, parcel)[parcel];
    if (!start) continue;
    if (kind === 'lcl') {
      const lcl = condensationLevel(start.pressure, start.temperature, start.dewpoint);
      if (lcl) output.lcl[at] = lcl.pressure * 10;
      continue;
    }
    const environmentStart = parcel === 'ml' || parcel === 'fcst' ? surface : start;
    const result = surfaceParcel(start, levelsAtCell, environmentStart, false);
    if (Number.isFinite(result?.cape)) output.cape[at] = result.cape;
    if (Number.isFinite(result?.cin)) output.cin[at] = result.cin;
    if (Number.isFinite(result?.lfc?.pressure)) output.lfc[at] = result.lfc.pressure * 10;
    if (Number.isFinite(result?.el)) output.el[at] = result.el * 10;
    if (result?.cape === 0 && !result.lfc) output.cin[at] = output.lfc[at] = output.el[at] = NO_CONVECTION_LEVEL;
  }
  return output;
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data }) => {
    try {
      const fields = calculateIndexGrid(data);
      self.postMessage({ fields }, Object.values(fields).map((field) => field.buffer));
    } catch (error) {
      self.postMessage({ error: error.message });
    }
  };
}
