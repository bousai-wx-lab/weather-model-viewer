import { clamp, freezingPolygon, KM_LAT, rainSource, traceWind } from './volume-data.js?v=volume-1';

const vertex = `
attribute vec3 position, color;
attribute vec4 extra;
attribute float symbol;
uniform vec4 camera; // yaw, pitch, view radius in km, vertical exaggeration
uniform vec2 center, lens, extent;
varying vec2 uv;
uniform float kind, clock, pixels;
varying vec3 ink;
varying float elapsed, glyph;
void main() {
  vec3 p = position;
  uv = vec2(.5) + position.xy / extent * vec2(1., -1.);
  glyph = symbol;
  if (kind == 6.) {
    float f = fract(clock*.34 - extra.w);
    if (f >= symbol) { gl_Position = vec4(2.,2.,2.,1.); return; }
    p += extra.xyz * f / max(.00001, symbol);
  }
  if (kind == 4.) {
    float f = fract(p.z - clock * 160. / max(100., extra.y - extra.x));
    if (f < extra.z || f >= extra.w) { gl_Position = vec4(2.,2.,2.,1.); return; }
    p.z = mix(extra.x, extra.y, f);
  }
  vec2 xy = p.xy - center;
  float east = cos(camera.x)*xy.x + sin(camera.x)*xy.y;
  float north = -sin(camera.x)*xy.x + cos(camera.x)*xy.y;
  float height = (p.z - 2200.) * camera.w / 1000.;
  float up = north*sin(camera.y) + height*cos(camera.y);
  float dist = camera.z*2.15 + north*cos(camera.y) - height*sin(camera.y);
  gl_Position = vec4(vec2(east,up)*lens, dist - camera.z*.08, dist);
  gl_PointSize = clamp(pixels * camera.z / max(dist, camera.z*.25), 1., 100.);
  ink = color; elapsed = extra.x;
}`;
const fragment = `
precision highp float;
uniform sampler2D basemap;
varying vec2 uv;
uniform float kind, clock, alpha;
varying vec3 ink;
varying float elapsed, glyph;
void main() {
  float a = alpha;
  if (kind == 1.) {
    float pulse = fract(elapsed - clock*.34);
    a *= .32 + .68 * smoothstep(.54, .95, pulse);
  }
  if (kind == 2. || kind == 4. || kind == 6.) {
    vec2 xy = gl_PointCoord * 2. - 1.;
    float r = length(xy);
    if (r > 1.) discard;
    if (kind == 2.) a *= (1. - smoothstep(.05,1.,r));
    else if (kind == 6.) a *= (1. - smoothstep(.6,1.,r));
    else if (glyph == 1. || glyph == 4. || glyph == 5.) {
      if (abs(xy.x + xy.y*.2) > .20 + .18 * gl_PointCoord.y) discard;
    } else if (glyph == 3.) {
      if (min(abs(xy.x), min(abs(.5*xy.x+.866*xy.y),abs(.5*xy.x-.866*xy.y))) > .17) discard;
    } else if (glyph == 6. && abs(xy.x)+abs(xy.y) > 1.) discard;
  }
  vec3 pigment = kind == 5. ? texture2D(basemap, uv).rgb * ink : ink;
  gl_FragColor = vec4(pigment, a);
}`;

const rgb = hex => [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255);
const mix = (a,b,f) => a.map((v,i) => v + (b[i]-v)*f);
const basic = [0,0,0,0];
function add(out, p, color, extra = basic, shape = 0) {
  out.push(...p, ...color, ...extra, shape);
}
function randomSource() {
  let n = 618937;
  return () => ((n = (Math.imul(1664525, n) + 1013904223) >>> 0) / 4294967296);
}

export function volumeGraphics(canvas) {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: true });
  if (!gl) throw new Error('この端末ではWebGLによる3D描画を開始できません。');
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw new Error('3D描画を初期化できません。');
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error('3D描画を初期化できません。');
  gl.useProgram(program);
  const attrs = ['position','color','extra','symbol'].map(k => gl.getAttribLocation(program,k));
  const uniforms = Object.fromEntries(['camera','center','lens','kind','clock','pixels','alpha','extent','basemap']
    .map(k => [k,gl.getUniformLocation(program,k)]));
  const texture = gl.createTexture();
  function setBasemap(image) {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  }
  const buffers = new Map();
  function clear() {
    for (const { buffer } of buffers.values()) gl.deleteBuffer(buffer);
    buffers.clear();
  }
  function upload(name, vertices, mode) {
    if (buffers.has(name)) gl.deleteBuffer(buffers.get(name).buffer);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(vertices),gl.STATIC_DRAW);
    buffers.set(name,{ buffer, count: vertices.length / 11, mode: gl[mode] });
  }
  function render(view, grid, layers, clock) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const width = Math.max(1,Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1,Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.viewport(0,0,width,height);
    gl.clearColor(.044,.074,.108,1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!grid) return;
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4f(uniforms.camera,view.yaw,view.pitch,view.radius,view.exaggeration);
    gl.uniform2f(uniforms.center,(view.lon-grid.lon)*grid.kx,(view.lat-grid.lat)*KM_LAT);
    gl.uniform2f(uniforms.extent, grid.step*(grid.nx-1),grid.step*(grid.ny-1));
    gl.uniform2f(uniforms.lens,2.7*height/width,2.7);
    gl.uniform1f(uniforms.clock,clock);
    const draw = (name,kind,alpha,pixels=1) => {
      const batch = buffers.get(name);
      if (!batch?.count || !alpha) return;
      gl.bindBuffer(gl.ARRAY_BUFFER,batch.buffer);
      [3,3,4,1].forEach((size,i) => {
        gl.enableVertexAttribArray(attrs[i]);
        gl.vertexAttribPointer(attrs[i],size,gl.FLOAT,false,44,[0,12,24,40][i]);
      });
      gl.uniform1f(uniforms.kind,kind);
      gl.uniform1f(uniforms.alpha,alpha);
      gl.uniform1f(uniforms.pixels,pixels * ratio);
      gl.drawArrays(batch.mode,0,batch.count);
    };
    // Offset terrain only, so draped country/prefecture outlines remain visible.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(2,2);
    draw('terrain',5,1);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.depthMask(false);
    if (layers.freezing.on) draw('freezing',3,layers.freezing.opacity);
    if (layers.wet.on) draw('wet',2,layers.wet.opacity,23);
    if (layers.wind.on) {
      draw('wind',1,layers.wind.opacity);
      draw('windMotion',6,layers.wind.opacity,7);
    }
    if (layers.rain.on) draw('rain',4,layers.rain.opacity,14);
    draw('probe',0,.9);
  }
  return { clear, upload, render, setBasemap };
}

export function terrainGeometry(grid, geometry, elevation) {
  const { nx, ny, lon, lat, kx, step } = grid;
  const width=(nx-1)*step, height=(ny-1)*step;
  const image=document.createElement('canvas');
  image.width=image.height=1024;
  const ctx=image.getContext('2d');
  ctx.fillStyle='#1f4256';
  ctx.fillRect(0,0,image.width,image.height);
  for (const [rings,land] of [[geometry.coast,true],[geometry.prefectures,false]]) {
    ctx.beginPath();
    for (const ring of rings) {
      ring.forEach(([east,north],i)=>{
        const x=(.5+(east-lon)*kx/width)*image.width;
        const y=(.5-(north-lat)*KM_LAT/height)*image.height;
        if (i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
      });
      if (land) ctx.closePath();
    }
    if (land) { ctx.fillStyle='#485f53'; ctx.fill(); }
    ctx.lineWidth=land ? 1.45 : .85;
    ctx.strokeStyle=land ? '#b3cec2' : '#84968a';
    ctx.stroke();
  }
  const cols=(nx-1)*3+1, rows=(ny-1)*3+1;
  const points=Array.from({ length:cols*rows },(_,i)=>{
    const x=(i%cols/(cols-1)-.5)*width, y=(Math.floor(i/cols)/(rows-1)-.5)*height;
    return [x,y,elevation([lon+x/kx,lat+y/KM_LAT])];
  });
  const terrain=[];
  for (let j=0;j<rows-1;j++) for (let i=0;i<cols-1;i++) {
    const a=j*cols+i, b=a+1, c=a+cols, d=c+1;
    for (const triangle of [[a,b,d],[a,d,c]]) {
      const [p,q,r]=triangle.map(k=>points[k]);
      if (![p,q,r].every(v=>Number.isFinite(v[2]))) continue;
      const rise=(r[2]-p[2])/(width/(cols-1)*1000);
      const shade=clamp(1+rise*4+p[2]/13000,.73,1.28);
      for (const v of [p,q,r]) add(terrain,v,[shade,shade,shade]);
    }
  }
  return { terrain,image };
}

export function weatherGeometry(id, grid, style, levels, threshold) {
  const out=[], rand=randomSource(), colors=style.colors.map(rgb), { rows,nx,ny,step }=grid;
  const density=style.density;
  if (id === 'wind') {
    const motion=[];
    const period=Math.max(2000,step*35);
    for (let n=0; n<320*density; n++) {
      const x=(rand()-.5)*(nx-1)*step, y=(rand()-.5)*(ny-1)*step;
      const z=70 + rand()*9400;
      const path=traceWind(grid,[x,y,z],step*.32), offset=rand();
      for (let i=1; i<path.length; i++) {
        const a=path[i-1], b=path[i];
        const ink=v=>mix(colors[0],colors[1],clamp(v.speed/45,0,1));
        for (const v of [a,b]) add(out,v.point,ink(v),[v.time/period+offset,0,0,0]);
        const delta=b.point.map((value,k)=>value-a.point[k]);
        add(motion,a.point,mix(ink(a),[1,1,1],.18),[...delta,a.time/period+offset],(b.time-a.time)/period);
      }
    }
    return { lines:out, motion };
  }
  if (id === 'freezing') {
    const stride = density < .7 ? 3 : density < 1.3 ? 2 : 1;
    const stacks=rows.map(({x,y,column}) => {
      if (!column) return [];
      const byPressure=new Map(column.profile.map(v=>[v.pressure,v]));
      return [column.profile[0], ...levels.map(p=>p>=column.profile[0].pressure ? column.profile[0] : byPressure.get(p))]
        .map(v=>[x,y,v?.height,v?.temperature]);
    });
    const tetrahedra=[[0,1,3,7],[0,3,2,7],[0,2,6,7],[0,6,4,7],[0,4,5,7],[0,5,1,7]];
    for (let j=0;j<ny-stride;j+=stride) for (let i=0;i<nx-stride;i+=stride) {
      const a=j*nx+i, b=a+stride, c=a+nx*stride, d=c+stride;
      const col=[stacks[a],stacks[b],stacks[c],stacks[d]];
      if (col.some(s=>!s.length)) continue;
      for (let k=0;k<levels.length;k++) {
        const vertices=[...col.map(s=>s[k]),...col.map(s=>s[k+1])];
        if (!vertices.some(p=>p[3]<0) || !vertices.some(p=>p[3]>=0)) continue;
        for (const ids of tetrahedra) {
          const polygon=freezingPolygon(ids.map(n=>vertices[n]));
          for (let v=1;v<polygon.length-1;v++) for (const p of [polygon[0],polygon[v],polygon[v+1]]) add(out,p,colors[0]);
        }
      }
    }
    return out;
  }
  for (const { x,y,column } of rows) {
    if (!column) continue;
    if (id === 'wet') {
      // Stratified samples keep the humid volume continuous across model columns.
      for (let floor=column.height; floor<column.top; floor+=350/density) {
        const px=x+(rand()-.5)*step, py=y+(rand()-.5)*step;
        const z=floor+rand()*350/density;
        if (grid.wet(px,py,z)<=threshold) add(out,[px,py,z],colors[0]);
      }
    } else {
      const source=rainSource(column);
      if (!source) continue;
      const count=Math.min(12,Math.ceil(Math.sqrt(column.rain)*2*density));
      const seeds=Array.from({length:count},()=>rand());
      let first=0;
      while (first<source.phases.length) {
        const phase=source.phases[first];
        let end=first+1;
        while(end<source.phases.length && source.phases[end]===phase) end++;
        if (phase>=1 && phase<=6) {
          const depth=source.ceiling-column.height;
          const lo=clamp((first*100-50)/depth,0,1);
          const hi=end===source.phases.length ? 1 : clamp((end*100-50)/depth,0,1);
          for (const seed of seeds) add(out,[x,y,seed],colors[phase-1],[column.height,source.ceiling,lo,hi],phase);
        }
        first=end;
      }
    }
  }
  return out;
}
