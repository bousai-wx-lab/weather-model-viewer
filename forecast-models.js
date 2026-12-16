const HOUR = 3600000;

// Resolve every published forecast relative to this module, including worker reads.
export function dataDirectory(key) {
  if (!['msm', 'gsm', 'ecmwf', 'gfs'].includes(key)) throw new Error('Invalid forecast model');
  return new URL('../' + key + '-data/data/', import.meta.url);
}

function regionalGrid(name, shape, bounds, dy, dx) {
  const [south, west] = bounds;
  const row = Math.floor((24 - south) / dy);
  const column = Math.floor((122 - west) / dx);
  const height = Math.ceil((47 - south) / dy) - row + 1;
  const width = Math.ceil((150 - west) / dx) - column + 1;
  return { name, shape, bounds, start: [row, column],
    grid: [west + column * dx, south + row * dy, dx, dy, width, height] };
}

const gfsSurface = regionalGrid('ncep_gfs013', [1536, 3072],
  [-89.912126125, -180, 89.912126125, 179.8828125], 0.11714935, 360 / 3072);
const gfsUpper = regionalGrid('ncep_gfs025', [721, 1440], [-90, -180, 90, 179.75], 0.25, 0.25);
const ifsSurface = {
  name: 'ecmwf_ifs', shape: [1, 6599680], bounds: [-90, -180, 90, 180], start: [0, 0],
  grid: [122, 24, .0875, .07, 321, 330], octahedral: true,
};

export const IFS_LEVELS = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100, 50, 10];
const GFS_LEVELS = [
  1000, 975, 950, 925, 900, 875, 850, 825, 800, 775, 750, 725,
  700, 675, 650, 625, 600, 575, 550, 525, 500, 475, 450, 425,
  400, 375, 350, 325, 300, 275, 250, 225, 200, 175, 150, 125,
  100, 70, 50, 40, 30, 20, 15, 10,
];

export const EXTERNAL_MODELS = {
  ecmwf: {
    surface: { ...ifsSurface, interval: 1, varying: true },
    upper: { name: 'ecmwf_ifs_0p1', shape: [233, 283], bounds: [23.9, 121.9, 47.1, 150.1],
      start: [0, 0], grid: [121.9, 23.9, .1, .1, 283, 233],
      interval: 3, varying: true, levels: IFS_LEVELS, regional: true },
  },
  gfs: {
    surface: { ...gfsSurface, interval: 1, varying: true },
    upper: { ...gfsUpper, interval: 3, varying: true, levels: GFS_LEVELS },
  },
};

export const mixedCadence = (key) => Object.hasOwn(EXTERNAL_MODELS, key);
export const interpolatesUpper = (key) => key === 'msm' || mixedCadence(key);

export function nativeForecastHours(key, run, upper) {
  const shortIFS = key === 'ecmwf' && new Date(run).getUTCHours() % 12 === 6;
  const last = key === 'gfs' ? 384 : shortIFS ? 144 : 360;
  const hours = [];
  for (let hour = 0; hour <= last;) {
    hours.push(hour);
    if (key === 'gfs') hour += upper || hour >= 120 ? 3 : 1;
    else hour += hour >= 144 ? 6 : upper || hour >= 90 ? 3 : 1;
  }
  return hours;
}

export function expectedTimes(key, run, upper) {
  const reference = Date.parse(run);
  return nativeForecastHours(key, run, upper).map(hour =>
    new Date(reference + HOUR * hour).toISOString().slice(0, 16) + 'Z');
}

export function amountHours(model, end, key) {
  if (!model.archive?.spec.varying) return model.interval;
  const times = expectedTimes(key, model.run, false);
  const index = times.indexOf(end);
  return index > 0 ? (Date.parse(end) - Date.parse(times[index - 1])) / HOUR : 0;
}
