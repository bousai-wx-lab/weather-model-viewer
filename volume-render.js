import { atHeight, clamp, freezingPolygon, KM_LAT, rainSource, traceWind } from './volume-data.js?v=volume-ground-2';

const vertex = `
attribute vec3 position, color;
attribute vec4 extra;
attribute float symbol;
uniform vec4 camera; // yaw, pitch, view radius in km, vertical exaggeration
uniform vec2 center, lens, extent;
varying vec2 uv;
uniform float kind, clock, pixels, focusHeight, solarLight;
uniform vec3 sun;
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
  float height = (p.z - focusHeight) * camera.w / 1000.;
  float up = north*sin(camera.y) + height*cos(camera.y);
  float dist = camera.z*2.15 + north*cos(camera.y) - height*sin(camera.y);
  gl_Position = vec4(vec2(east,up)*lens, dist - camera.z*.08, dist);
  gl_PointSize = clamp(pixels * camera.z / max(dist, camera.z*.25), 1., 100.);
  ink = color; elapsed = extra.x;
  if ((kind == 5. || kind == 8.) && solarLight > .5) {
    float daylight = smoothstep(-.12,.15,sun.z);
    ink *= .46 + .36*daylight + .27*daylight*max(0.,dot(normalize(extra.xyz),sun));
  }
  if (kind == 7.) {
    float right = cos(camera.x)*sun.x + sin(camera.x)*sun.y;
    float ahead = -sin(camera.x)*sun.x + cos(camera.x)*sun.y;
    float depth = ahead*cos(camera.y)-sun.z*sin(camera.y);
    gl_Position = vec4(vec2(right,ahead*sin(camera.y)+sun.z*cos(camera.y))*lens,.999*depth,depth);
    gl_PointSize = pixels / max(.25,depth);
  }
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
  if (kind == 2. || kind == 4. || kind == 6. || kind == 7.) {
    vec2 xy = gl_PointCoord * 2. - 1.;
    float r = length(xy);
    if (r > 1.) discard;
    if (kind == 2.) a *= (1. - smoothstep(.05,1.,r));
    else if (kind == 6. || kind == 7.) a *= (1. - smoothstep(.6,1.,r));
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
  const uniforms = Object.fromEntries(['camera','center','lens','kind','clock','pixels','alpha','extent','basemap','sun','solarLight','focusHeight']
    .map(k => [k,gl.getUniformLocation(program,k)]));
  const texture = gl.createTexture();
  const anisotropy=gl.getExtension('EXT_texture_filter_anisotropic');
  function setBasemap(image) {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.generateMipmap(gl.TEXTURE_2D);
    if (anisotropy) gl.texParameterf(gl.TEXTURE_2D,anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,Math.min(8,gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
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
    gl.bufferData(gl.ARRAY_BUFFER,vertices instanceof Float32Array ? vertices : new Float32Array(vertices),gl.STATIC_DRAW);
    buffers.set(name,{ buffer, count: vertices.length / 11, mode: gl[mode] });
  }
  function render(view, grid, layers, clock) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const width = Math.max(1,Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1,Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.viewport(0,0,width,height);
    const daylight=view?.sun ? clamp((view.sun[2]+.12)*3,0,1) : 0;
    gl.clearColor(.044+.19*daylight,.074+.30*daylight,.108+.38*daylight,1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!grid) return;
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform3fv(uniforms.sun,view.sun ?? [0,0,1]);
    gl.uniform1f(uniforms.solarLight,view.sun ? 1 : 0);
    gl.uniform1f(uniforms.focusHeight,view.focusHeight);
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
    if (view.sun?.[2]>0) {
      gl.depthMask(false);
      draw('sun',7,1,Math.max(3,canvas.clientHeight*.0125));
      gl.depthMask(true);
    }
    // Offset terrain only, so draped country/prefecture outlines remain visible.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(2,2);
    draw('terrain',5,1);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    draw('buildings',8,1);
    gl.depthMask(false);
    if (layers.freezing.on) draw('freezing',3,layers.freezing.opacity);
    if (layers.wet.on) draw('wet',3,layers.wet.opacity*.72);
    if (layers.wind.on) {
      draw('wind',1,layers.wind.opacity);
      draw('windMotion',6,layers.wind.opacity,7);
    }
    if (layers.rain.on) draw('rain',4,layers.rain.opacity,14);
    draw('probe',0,.9);
  }
  return { clear, upload, render, setBasemap };
}

export function baseImage(grid,geometry,size) {
  const { nx, ny, lon, lat, kx, step } = grid;
  const width=(nx-1)*step, height=(ny-1)*step;
  const image=document.createElement('canvas');
  image.width=image.height=size;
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
  return image;
}

export function terrainMesh(grid,elevation,subdivisions) {
  const width=(grid.nx-1)*grid.step, height=(grid.ny-1)*grid.step;
  const n=subdivisions+1, count=n*n;
  const points=new Float32Array(count*11);
  for (let j=0;j<n;j++) for (let i=0;i<n;i++) {
    const k=(j*n+i)*11, x=(i/subdivisions-.5)*width, y=(j/subdivisions-.5)*height;
    points[k]=x; points[k+1]=y;
    points[k+2]=elevation([grid.lon+x/grid.kx,grid.lat+y/KM_LAT]);
    points[k+3]=points[k+4]=points[k+5]=1;
  }
  for (let j=0;j<n;j++) for (let i=0;i<n;i++) {
    const k=(j*n+i)*11;
    const slope=(a,b,dx)=>{
      const dz=points[b*11+2]-points[a*11+2];
      return Number.isFinite(dz) && dx ? -dz/dx : 0;
    };
    const left=Math.max(0,i-1),right=Math.min(n-1,i+1),south=Math.max(0,j-1),north=Math.min(n-1,j+1);
    points[k+6]=slope(j*n+left,j*n+right,(right-left)*width/subdivisions*1000);
    points[k+7]=slope(south*n+i,north*n+i,(north-south)*height/subdivisions*1000);
    points[k+8]=1;
  }
  const terrain=new Float32Array(subdivisions*subdivisions*6*11);
  let at=0;
  for (let j=0;j<n-1;j++) for (let i=0;i<n-1;i++) {
    const a=j*n+i,b=a+1,c=a+n,d=c+1;
    if (![a,b,c,d].every(v=>Number.isFinite(points[v*11+2]))) continue;
    for (const v of [a,b,d,a,d,c]) { terrain.set(points.subarray(v*11,v*11+11),at); at+=11; }
  }
  return terrain.subarray(0,at);
}

export function weatherGeometry(id, grid, style, levels, threshold) {
  const out=[], rand=randomSource(), colors=style.colors.map(rgb), { rows,nx,ny,step }=grid;
  const density=style.density;
  if (id === 'wind') {
    const motion=[];
    const period=Math.max(2000,step*35);
    for (let n=0; n<320*density; n++) {
      const x=(rand()-.5)*(nx-1)*step, y=(rand()-.5)*(ny-1)*step;
      const nearby=rows[clamp(Math.round(y/step+(ny-1)/2),0,ny-1)*nx+clamp(Math.round(x/step+(nx-1)/2),0,nx-1)].column;
      if (!nearby) continue;
      const z=nearby.height+rand()*Math.min(nearby.top-nearby.height,Math.max(350,step*12000));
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
  if (id === 'freezing' || id === 'wet') {
    const wet=id==='wet', stride=density<.7 ? 3 : density<1.3 && !wet ? 2 : 1;
    const refinement=wet && density>1.3 ? 2 : 1;
    const spacing=step/refinement;
    const cols=(nx-1)*refinement+1, lineCount=(ny-1)*refinement+1;
    const nodes=refinement===1 ? rows : Array.from({length:cols*lineCount},(_,i)=>{
      const x=(i%cols-(cols-1)/2)*spacing, y=(Math.floor(i/cols)-(lineCount-1)/2)*spacing;
      return {x,y,column:grid.column(x,y)};
    });
    const stacks=nodes.map(({x,y,column})=>{
      if (!column) return [];
      const byPressure=new Map(column.profile.map(v=>[v.pressure,v]));
      const surface=column.profile[0];
      const samples=[surface,...levels.map(p=>p>=surface.pressure ? surface : byPressure.get(p))];
      const vertices=[];
      for (let i=0;i<samples.length;i++) {
        const v=samples[i];
        if (wet && i) {
          const z=(samples[i-1]?.height+v?.height)/2;
          vertices.push([x,y,z,Number.isFinite(z) ? atHeight(column,z,'wet')-threshold-1e-9 : NaN]);
        }
        vertices.push([x,y,v?.height,wet ? v?.wet-threshold-1e-9 : v?.temperature]);
      }
      return vertices;
    });
    const tetrahedra=[[0,1,3,7],[0,3,2,7],[0,2,6,7],[0,6,4,7],[0,4,5,7],[0,5,1,7]];
    const face=(polygon)=>{
      for (let v=1;v<polygon.length-1;v++) for (const p of [polygon[0],polygon[v],polygon[v+1]]) add(out,p.slice(0,3),colors[0]);
    };
    function cap(triangle) {
      if (!triangle.every(p=>Number.isFinite(p[3]))) return;
      const poly=[];
      for (let i=0;i<3;i++) {
        const a=triangle[i],b=triangle[(i+1)%3];
        if (a[3]<=0) poly.push(a);
        if ((a[3]<=0)!==(b[3]<=0)) {
          const f=a[3]/(a[3]-b[3]);
          poly.push([0,1,2].map(k=>a[k]+f*(b[k]-a[k])));
        }
      }
      face(poly);
    }
    for (let j=0;j<lineCount-1;j+=stride) for (let i=0;i<cols-1;i+=stride) {
      const right=Math.min(i+stride,cols-1),top=Math.min(j+stride,lineCount-1);
      const col=[j*cols+i,j*cols+right,top*cols+i,top*cols+right].map(n=>stacks[n]);
      if (col.some(s=>!s.length)) continue;
      for (let k=0;k<col[0].length-1;k++) {
        const v=[...col.map(s=>s[k]),...col.map(s=>s[k+1])];
        if (v.some(p=>p[3]<=0) && v.some(p=>p[3]>=0)) {
          for (const ids of tetrahedra) face(freezingPolygon(ids.map(n=>v[n])));
        }
        if (!wet) continue;
        for (const [boundary,a,b,c,d] of [[!k,0,1,2,3],[k===col[0].length-2,4,5,6,7],
          [!i,0,2,4,6],[right===cols-1,1,3,5,7],[!j,0,1,4,5],[top===lineCount-1,2,3,6,7]]) {
          if (boundary) {cap([v[a],v[b],v[d]]);cap([v[a],v[d],v[c]]);}
        }
      }
    }
    return out;
  }
  for (const cell of rows) {
      const x=cell.x+(rand()-.5)*step,y=cell.y+(rand()-.5)*step;
      const column=grid.column(x,y);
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
  return out;
}
