import { clamp, earthRadius } from './volume-data.js?v=ground-precipitation';

const rad = Math.PI / 180;
const fullSteps = 352;
function smooth(low, high, value) {
  const t = clamp((value - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
}

// These weights depend only on the sample index, never on the pixel.
const jitter = Float64Array.from({length: fullSteps}, (_, i) => .78 + .19 * Math.cos(2.4 * i));
const tail = Float64Array.from({length: fullSteps}, (_, i) => smooth(301, 347, i));

// Match the WebGL atmosphere in the local east/north/up frame. The depth
// map holds forward distance, whereas t measures length along a unit ray.
export function traceRows(image, firstRow, endRow, view, style, overview, depth, depthWidth, depthHeight, sampler, steps) {
  const {width, height, data, distance, subset} = image;
  data.fill(0);
  distance?.fill(0);
  if (!overview?.volumeTop || !style.opacity || !style.density) return;
  const {amount, grid} = overview;
  const [west, south, dx, dy, nx, ny] = grid;
  const sl = Math.sin(view.lat * rad), cl = Math.cos(view.lat * rad);
  const sy = Math.sin(view.yaw), cy = Math.cos(view.yaw);
  const sp = Math.sin(view.pitch), cp = Math.cos(view.pitch);
  const scale = view.exaggeration, stretch = 1 - 1 / (scale * scale);
  const eyeE = view.distance * cp * sy, eyeN = -view.distance * cp * cy;
  const eyeU = earthRadius + view.distance * sp + view.focusHeight * scale / 1000;
  const eyeSquared = eyeE * eyeE + eyeN * eyeN + eyeU * eyeU;
  const top = earthRadius + scale * Math.min(24, overview.volumeTop / 1000 + .65);
  const bottom = earthRadius - .5 * scale;
  const outer = eyeSquared - top * top, inner = eyeSquared - bottom * bottom;
  const lensX = depthWidth / depthHeight / view.lens;
  const minStep = style.range > 0 && style.range <= 5 ? .012 : .053;
  const preview = steps !== fullSteps;
  const extinction = style.density * style.opacity;
  const sun = view.sun, elevation = sun ? sun[2] : 0;
  const light = sun ? (.48 + .52 * clamp((elevation + .12) * 3, 0, 1)) *
    (.71 + .29 * Math.sqrt(Math.max(0, elevation))) : 1;
  const warm = smooth(.12, .6, elevation), daylight = smooth(0, .15, elevation);
  const greenSun = .82 + .166 * warm, blueSun = .63 + .31 * warm;
  for (let y = firstRow; y < endRow; y++) {
    // In the full pass, resolve a regular half-size image first. The
    // remaining rays use the original pixel centres and never repeat it.
    if (subset===1 && y%2) continue;
    const v = (1 - (2 * y + 1) / height) / view.lens;
    const forward = cp + v * sp, up = v * cp - sp;
    const depthRow = Math.floor((y + .5) * depthHeight / height) * depthWidth;
    const hop=subset && !(y%2) ? 2 : 1;
    for (let x = subset===2 && hop===2 ? 1 : 0; x < width; x+=hop) {
      const h = ((2 * x + 1) / width - 1) * lensX;
      const length = Math.sqrt(1 + h * h + v * v);
      const east = (h * cy - forward * sy) / length;
      const north = (h * sy + forward * cy) / length;
      const vertical = up / length;
      const b = eyeE * east + eyeN * north + eyeU * vertical;
      const disc = b * b - outer;
      if (disc <= 0 || (outer > 0 && b >= 0)) continue;
      const exit = Math.sqrt(disc) - b;
      const start = outer > 0 ? outer / exit : 0;
      let stop = Math.min(exit, length * depth[depthRow + Math.floor((x + .5) * depthWidth / width)]);
      if (b < 0 && inner > 0 && b * b >= inner) {
        stop = Math.min(stop, inner / (Math.sqrt(b * b - inner) - b));
      }
      const metric = Math.sqrt(1 - vertical * vertical * stretch);
      if (style.range > 0) stop = Math.min(stop, style.range / metric);
      if (stop <= start) continue;

      // gl_FragCoord starts at the lower left. Use the full image height
      // even when several workers render different strips of one view.
      const seed = (x + .5) * .06711056 + (height - y - .5) * .00583715;
      const phase = (52.9829189 * (seed % 1)) % 1 - .5;
      const span = (stop - start) * metric;
      const bias = preview ? .68 * smooth(8, 100, span) : 0;
      const growth = preview ? 0 : .008 + .003 * smooth(50, 230, span) + .007 * smooth(220, 1250, span);
      const firstStep = minStep / metric, baseStep = .14 / metric;
      let t0 = start, transmission = 1, weightedDistance = 0;
      let red = 0, green = 0, blue = 0;
      for (let i = 0; i < steps && t0 < stop; i++) {
        const remaining = stop - t0, share = remaining / (steps - i);
        let step;
        if (preview) {
          // Scale the near-field bias to the budget and reach the far end
          // even when movement leaves time for only a few samples.
          step = i === steps - 1 ? remaining : share * (1 - bias * (1 - smooth(0, steps * .8125, i)));
        } else {
          const ideal = Math.min(firstStep + growth * (t0 - start), Math.max(baseStep, share));
          step = Math.min(remaining, ideal + (share - ideal) * tail[i]);
        }
        const t = t0 + step * (.5 + smooth(.22, 1.85, step * metric) * phase * jitter[i]);
        t0 += step;
        const e = eyeE + east * t, n = eyeN + north * t, u = eyeU + vertical * t;
        const radius = Math.sqrt(e * e + n * n + u * u);
        const z = (radius - earthRadius) / scale;
        if (z < -.5) break;
        const equator = cl * u - sl * n;
        const lon = view.lon + Math.atan2(e, equator) / rad;
        const col = Math.floor((lon - west) / dx + .5);
        if (col < 0 || col >= nx) continue;
        const lat = Math.atan2(sl * u + cl * n, Math.sqrt(e * e + equator * equator)) / rad;
        const row = Math.floor((lat - south) / dy + .5);
        if (row < 0 || row >= ny) continue;
        const radial = (b + t) / radius;
        const gap = z - .1 * amount[4 * (row * nx + col) + 2];
        if (gap > .01) {
          // The atlas bound includes a 4 km margin around the sample.
          t0 = Math.max(t0, Math.min(t0 - .5 * step + 4, t + gap * scale / Math.max(.001, -radial)));
          continue;
        }
        const value = sampler.sample(lon, lat, z);
        const sigma = value[0], brightness = value[1];
        if (sigma <= 0) continue;
        const path = step * Math.sqrt(Math.max(.000001, 1 - radial * radial * stretch));
        const weight = transmission * (1 - Math.exp(-path * sigma * extinction));
        let r = .94 * brightness, g = .965 * brightness, bLight = brightness;
        if (daylight && sigma > .035) {
          const solar = preview ? Math.exp(-.68 * 1.09 * sigma) : sampler.sunTransmission(lon, lat, z, sigma, sun);
          const direct = (.064 + .401 * solar) * (.17 + .83 * brightness);
          const f = daylight * smooth(.035, .31, sigma);
          r += f * (.616 * brightness + direct - r);
          g += f * (.682 * brightness + greenSun * direct - g);
          bLight += f * (.768 * brightness + blueSun * direct - bLight);
        }
        red += r * weight;
        green += g * weight;
        blue += bLight * weight;
        if (distance) weightedDistance += weight * t;
        transmission -= weight;
        if (transmission < .006) break;
      }
      if (transmission >= 1) continue;
      const pixel = (y - firstRow) * width + x;
      data[4 * pixel] = 255 * light * red;
      data[4 * pixel + 1] = 255 * light * green;
      data[4 * pixel + 2] = 255 * light * blue;
      data[4 * pixel + 3] = 255 * (1 - transmission);
      if (distance && data[4 * pixel + 3]) distance[pixel] = weightedDistance / ((1 - transmission) * length);
    }
  }
}

// Reproduce the full-size WebGL resolve, with bilinear clamp-to-edge
// sampling in premultiplied space. Convert to Canvas RGBA only at the end.
export function resolveCloudImage(bytes, w, h) {
  const output = new Uint8ClampedArray(bytes.length);
  const centre = new Float32Array(4), mean = new Float32Array(4), surround = new Float32Array(4);
  const left = new Float32Array(4), right = new Float32Array(4);
  const up = new Float32Array(4), down = new Float32Array(4);
  const nw = new Float32Array(4), ne = new Float32Array(4);
  const sw = new Float32Array(4), se = new Float32Array(4);
  function read(x, y, result) {
    const px = clamp(x, 0, w - 1), py = clamp(y, 0, h - 1);
    const ix = Math.floor(px), iy = Math.floor(py);
    const dx = px - ix, dy = py - iy;
    const a = 4 * (iy * w + ix), b = ix + 1 < w ? a + 4 : a;
    const stride = iy + 1 < h ? w * 4 : 0;
    for (let c = 0; c < 4; c++) {
      const top = bytes[a + c] * (1 - dx) + bytes[b + c] * dx;
      const bottom = bytes[a + stride + c] * (1 - dx) + bytes[b + stride + c] * dx;
      result[c] = top + (bottom - top) * dy;
    }
  }
  function diagonals(x, y, delta) {
    read(x - delta, y - delta, nw);
    read(x + delta, y - delta, ne);
    read(x - delta, y + delta, sw);
    read(x + delta, y + delta, se);
  }
  function average(result) {
    for (let c = 0; c < 4; c++) result[c] = .25 * (nw[c] + ne[c] + sw[c] + se[c]);
  }
  const offset = .43 * 3.35;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      diagonals(x, y, .43);
      average(centre);
      read(x - offset, y, left);
      read(x + offset, y, right);
      read(x, y - offset, up);
      read(x, y + offset, down);
      diagonals(x, y, offset);
      let residual = 0, roughness = 0, slopeSquared = 0;
      for (let c = 0; c < 4; c++) {
        const sides = left[c] + right[c] + up[c] + down[c];
        const corners = nw[c] + ne[c] + sw[c] + se[c];
        mean[c] = (2 * sides + corners) / 12;
        // Green and opacity separate isolated noise from a resolved edge.
        if (c !== 1 && c !== 3) continue;
        const gx = 2 * (right[c] - left[c]) + ne[c] + se[c] - nw[c] - sw[c];
        const gy = 2 * (up[c] - down[c]) + nw[c] + ne[c] - sw[c] - se[c];
        slopeSquared += gx * gx + gy * gy;
        residual = Math.max(residual, Math.abs(centre[c] - mean[c]));
        const detail = Math.abs(nw[c] + se[c] - ne[c] - sw[c]) + Math.abs(left[c] + right[c] - up[c] - down[c]);
        roughness = Math.max(roughness, detail);
      }
      const slope = Math.sqrt(slopeSquared) / (8 * 255);
      const error = (residual + .26 * roughness) / 255;
      const grain = smooth(.009, .061, error) * (1 - smooth(.058, .295, slope));
      if (grain > 0) {
        diagonals(x, y, .43 * 5.68);
        average(surround);
      }
      const pixel = 4 * (y * w + x);
      let scale = 1;
      for (let c = 3; c >= 0; c--) {
        const estimate = mean[c] + .32 * grain * (surround[c] - mean[c]);
        const value = centre[c] + (.14 + .66 * grain) * (estimate - centre[c]);
        output[pixel + c] = value * scale;
        if (c === 3) {
          if (!output[pixel + c]) break;
          scale = 255 / value;
        }
      }
    }
  }
  return output;
}
