// Pack the existing two motif maps and one byte per height interval into
// texture unit 7. Each interval describes a complete bilinear footprint.
// It depends only on the forecast, never on the camera, lighting or scale.
const spaces = new WeakMap();
const dry = 1;
const still = 2;
const neutralShape = 4;
const steadyShape = 8;
const steadyColumn = 16;
const steadyBounds = 32;
const steadyWeather = 64;

// Comparing all four bytes at once is independent of host byte order.
function rgbaWords(bytes) {
  if (bytes.byteOffset % 4) bytes = bytes.slice();
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

// One conservative ceiling per 4 x 4 block of Surface texels, including
// the eight surrounding blocks. Only the existing per-ray rejection tests
// (no cover, or above guide.b) can remove a sample.
function blockCeilings({guide,grid,styleGrid},pixels,width) {
  const [nx,ny]=grid.slice(4);
  const rows=styleGrid[5],cols=styleGrid[4];
  const w=Math.ceil(nx/4),h=Math.ceil(ny/4);
  const start=5*rows*width;
  if (w>cols || h>rows) {
    pixels.fill(255,4*start);
    return;
  }
  const blocks=new Uint8Array(w*h);
  for (let y=0;y<ny;y++) {
    for (let x=0;x<nx;x++) {
      const i=4*(y*nx+x),j=(y>>2)*w+(x>>2);
      if (guide[i]) blocks[j]=Math.max(blocks[j],guide[i+2]);
    }
  }
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    let roof=0;
    for (let j=Math.max(0,y-1);j<=Math.min(h-1,y+1);j++)
      for (let i=Math.max(0,x-1);i<=Math.min(w-1,x+1);i++) roof=Math.max(roof,blocks[j*w+i]);
    pixels[4*(start+y*width+x)]=roof;
  }
}

export function cloudSpace(overview) {
  const cached = spaces.get(overview);
  if (cached) return cached;
  const { styleGrid, motifs, volume, shape, bounds, weather } = overview;
  const cols = styleGrid[4], rows = styleGrid[5];
  const width = cols * 4, height = rows * 6;
  const pixels = new Uint8Array(width * height * 4);
  blockCeilings(overview,pixels,width);
  // The other channels in the last tile carry pressure-band heights.
  const cuts=overview.cuts;
  for (let y=0;cuts && y<rows;y++) for (let x=0;x<cols;x++) {
    const a=4*((5*rows+y)*width+x),b=4*(y*cols+x);
    pixels[a+1]=cuts[b+1]; pixels[a+2]=cuts[b+2]; pixels[a+3]=cuts[b+3];
  }
  // The first two tiles hold motifs, 2..17 hold interval flags. Reuse
  // tiles 18 and 19 for upper wind and low cloud rows, respectively.
  for (let y=0;y<rows;y++) {
    const at=4*((4*rows+y)*width+2*cols);
    pixels.set(overview.cirrus.subarray(4*y*cols,4*(y+1)*cols),at);
    pixels.set(overview.streets.subarray(4*y*cols,4*(y+1)*cols),at+4*cols);
  }
  for (let row = 0; row < 2 * rows; row++) {
    const offset = 4 * cols * row;
    const target = (row % rows) * width + (row >= rows ? cols : 0);
    pixels.set(motifs.subarray(offset, offset + 4 * cols), 4 * target);
  }

  const form = rgbaWords(shape), column = rgbaWords(volume);
  const optics = rgbaWords(bounds), air = rgbaWords(weather);
  const flags = new Uint8Array(cols * rows);
  const stride = 8 * cols;
  for (let k = 0; k < 64; k++) {
    const lower = (k >> 3) * rows * stride + (k % 8) * cols;
    const upper = k === 63 ? lower : (k % 8 === 7 ? lower + rows * stride - 7 * cols : lower + cols);
    for (let y = 0; y < rows; y++) {
      let a = lower + y * stride, b = upper + y * stride;
      for (let x = 0; x < cols; x++, a++, b++) {
        const i = 4 * a, j = 4 * b;
        let mask = 0;
        if (!volume[i] && !volume[j]) mask |= dry;
        if (shape[i] === 128 && shape[i+1] === 128 && shape[j] === 128 && shape[j+1] === 128) mask |= still;
        if (form[a] === form[b]) {
          mask |= steadyShape;
          if (form[a] === 0x80808080) mask |= neutralShape;
        }
        if (column[a] === column[b]) mask |= steadyColumn;
        if (optics[a] === optics[b]) mask |= steadyBounds;
        if (air[a] === air[b]) mask |= steadyWeather;
        flags[y * cols + x] = mask;
      }
    }

    // Each test must hold at both altitudes and all four horizontal corners.
    // When Hermite endpoints agree, both tangents vanish regardless of the
    // preceding/following layer. A single bilinear fetch is then exact.
    const tile = 2 + (k >> 2);
    const base = 4 * ((tile >> 2) * rows * width + (tile % 4) * cols) + (k % 4);
    for (let y = 0; y < rows; y++) {
      const north = y + 1 < rows ? cols : 0;
      let target = base + 4 * y * width;
      for (let x = 0; x < cols; x++, target += 4) {
        const i = y * cols + x, j = x + 1 < cols ? i + 1 : i;
        const mask = flags[i] & flags[j] & flags[i + north] & flags[j + north];
        // Encode wet and displaced as positive bits. A dry cell with drift
        // may still draw a cloud from the displaced coordinates.
        pixels[target] = (mask & (dry | still)) === (dry | still) ? 0 : mask ^ (dry | still);
      }
    }
  }
  const result = { width, height, pixels };
  spaces.set(overview, result);
  return result;
}

// Insert after sliceUV/interpolateAtlas. Sample flags only at texel centres.
// WebGL 1 can use the existing linear sampler for both flags and motifs.
export const cloudSpaceGLSL = `
vec4 cloudMap(vec2 uv,float row) {
  vec2 edge=.5/profileSize;
  vec2 p=clamp(uv,edge,1.-edge);
  return texture2D(overviewMotifs,vec2(p.x+row,p.y)/vec2(4.,6.));
}
float cloudInterval(vec2 uv,float bin) {
  vec2 cell=clamp(floor(uv*profileSize-.5),vec2(0.),profileSize-1.);
  float tile=2.+floor(bin*.25);
  vec2 origin=vec2(mod(tile,4.),floor(tile*.25));
  vec4 flags=texture2D(overviewMotifs,(origin+(cell+.5)/profileSize)/vec2(4.,6.));
  float channel=mod(bin,4.);
  float mask=channel<2. ? (channel<1. ? flags.r : flags.g) : (channel<3. ? flags.b : flags.a);
  return floor(mask*255.+.5);
}
float cloudOpticalInterval(vec2 source,float bin,float space) {
  float mask=mod(space,4.)<1.5 ? space : cloudInterval(source,bin);
  return mod(mask,2.)<.5 ? 0. : mask;
}
vec4 cloudShape(vec2 uv,float bin,float f,float mask) {
  if (mod(mask,8.)>=4.) return vec4(0.);
  vec4 shape=mod(mask,16.)>=8. ? texture2D(overviewForm,sliceUV(uv,bin))
    : interpolateAtlas(overviewForm,uv,bin,f);
  return shape*255.-128.;
}
vec4 cloudColumn(vec2 uv,float bin,float f,float mask) {
  if (mod(mask,32.)>=16.) return texture2D(basemap,sliceUV(uv,bin));
  return interpolateAtlas(basemap,uv,bin,f);
}
vec4 cloudBounds(vec2 uv,float bin,float f,float mask) {
  if (mod(mask,64.)>=32.) return texture2D(overviewOptics,sliceUV(uv,bin));
  return interpolateAtlas(overviewOptics,uv,bin,f);
}
vec4 cloudAir(vec2 uv,float bin,float f,float mask) {
  if (mask>=64.) return texture2D(cloudWeather,sliceUV(uv,bin));
  return interpolateAtlas(cloudWeather,uv,bin,f);
}
`;
