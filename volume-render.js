import { atHeight, clamp, earthRadius, freezingPolygon, KM_LAT, rainSource, traceWind } from './volume-data.js?v=parcel-wind';

const vertex = `
attribute vec3 position, color;
attribute vec4 extra;
attribute float symbol, pace;
uniform vec4 camera; // yaw, pitch, view radius in km, vertical exaggeration
uniform vec2 originDelta, radiansPerKm, meridian, lens, clip, extent, viewport;
varying vec2 localPoint;
varying vec2 uv;
uniform float kind, clock, pixels, focusHeight, solarLight;
uniform vec3 sun;
varying vec3 ink;
varying float elapsed, glyph, distanceFade;
// Project spherical geographic coordinates in the camera's local tangent frame.
vec4 project(vec3 p) {
  vec2 d = originDelta + p.xy * radiansPerKm;
  float cosLat = meridian.y*cos(d.y) - meridian.x*sin(d.y);
  vec2 halfSin = sin(.5*d);
  float longitudeDrop = 2.*halfSin.x*halfSin.x;
  float radius = ${earthRadius.toFixed(7)} + p.z*camera.w/1000.;
  float east = radius*cosLat*sin(d.x);
  float north = radius*(sin(d.y) + meridian.x*cosLat*longitudeDrop);
  float drop = 2.*halfSin.y*halfSin.y + meridian.y*cosLat*longitudeDrop;
  float height = (p.z-focusHeight)*camera.w/1000. - radius*drop;
  float right = cos(camera.x)*east + sin(camera.x)*north;
  float ahead = -sin(camera.x)*east + cos(camera.x)*north;
  float up = ahead*sin(camera.y) + height*cos(camera.y);
  float dist = clip.x + ahead*cos(camera.y) - height*sin(camera.y);
  return vec4(vec2(right,up)*lens, dist-2.*clip.y, dist);
}
void main() {
  vec3 p = position;
  uv = vec2(.5) + position.xy / extent * vec2(1., -1.);
  glyph = symbol;
  float verticalWind=0.;
  if (kind == 6.) {
    float f = fract(clock*pace - extra.w);
    if (f >= symbol) { gl_Position = vec4(2.,2.,2.,1.); return; }
    float fraction=f/symbol;
    p += extra.xyz*fraction;
    verticalWind=mix(color.x,color.y,fraction);
  }
  if (kind == 4.) {
    float f = fract(p.z - clock * 160. / max(100., extra.y - extra.x));
    if (f < extra.z || f >= extra.w) { gl_Position = vec4(2.,2.,2.,1.); return; }
    p.z = mix(extra.x, extra.y, f);
  }
  localPoint = p.xy;
  gl_Position = project(p);
  gl_PointSize = clamp(pixels*camera.z/max(gl_Position.w,camera.z*.25),1.,100.);
  distanceFade = clamp(2.15*camera.z/max(camera.z*.25,gl_Position.w),.12,1.);
  ink = color; elapsed = extra.x;
  if (kind == 6.) {
    // Fixed screen-space diameter keeps close passes from covering the map.
    gl_PointSize = pixels*mix(.75,1.,distanceFade);
    elapsed = verticalWind;
  }
  if (kind == 9.) {
    vec4 other = project(extra.xyz);
    vec2 direction = (other.xy/max(.0001,other.w) - gl_Position.xy/max(.0001,gl_Position.w))*viewport;
    vec2 normal = vec2(-direction.y,direction.x)/max(length(direction),.0001);
    if (abs(symbol)>1.5) normal = -normal;
    glyph = sign(symbol);
    elapsed = extra.w;
    gl_Position.xy += normal*glyph*pixels*distanceFade*2./viewport*gl_Position.w;
  }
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
uniform sampler2D basemap, outerBasemap;
uniform vec4 outerUV;
varying vec2 uv;
uniform float kind, alpha;
uniform vec2 innerCenter, innerExtent;
varying vec2 localPoint;
varying vec3 ink;
varying float elapsed, glyph, distanceFade;
void main() {
  float a = alpha;
  if (all(lessThan(abs(localPoint-innerCenter),innerExtent))) discard;
  vec3 pigment=ink;
  if (kind == 9. || kind == 6.) {
    vec3 glow = elapsed > .01 ? vec3(1.,.388,.322) : elapsed < -.01 ? vec3(.282,.600,1.) : vec3(.329,.875,.525);
    pigment=kind==6. && ink.z>.5 ? vec3(.9,.94,1.) : glow;
    if (kind == 9.) a *= distanceFade*(1.-smoothstep(.06,1.,abs(glyph)));
  }
  if (kind == 1. || kind == 6.) a *= mix(.38,1.,distanceFade);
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
  if (kind == 5.) {
    vec3 base=texture2D(basemap,uv).rgb;
    if (outerUV.x>0.) {
      vec2 parent=outerUV.zw+(uv-.5)*outerUV.xy;
      float edge=max(abs(uv.x-.5),abs(uv.y-.5));
      base=mix(base,texture2D(outerBasemap,parent).rgb,smoothstep(.38,.5,edge));
    }
    pigment*=base;
  }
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
  const attrs = ['position','color','extra','symbol','pace'].map(k => gl.getAttribLocation(program,k));
  const uniforms = Object.fromEntries(['camera','originDelta','radiansPerKm','meridian','viewport','innerCenter','innerExtent','clip','lens','kind','clock','pixels','alpha','extent','basemap','outerBasemap','outerUV','sun','solarLight','focusHeight']
    .map(k => [k,gl.getUniformLocation(program,k)]));
  const textures = new Map();
  const anisotropy=gl.getExtension('EXT_texture_filter_anisotropic');
  function setBasemap(image, band=0) {
    if (!textures.has(band)) textures.set(band,gl.createTexture());
    const texture=textures.get(band);
    gl.activeTexture(gl.TEXTURE0);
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
    for (const texture of textures.values()) gl.deleteTexture(texture);
    textures.clear();
  }
  function upload(layer, vertices, mode, band=0) {
    const name=band+'/'+layer;
    const stride=(layer==='windMotion' || layer==='trackMotion') ? 12 : 11;
    if (buffers.has(name)) gl.deleteBuffer(buffers.get(name).buffer);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,vertices instanceof Float32Array ? vertices : new Float32Array(vertices),gl.STATIC_DRAW);
    buffers.set(name,{ buffer, stride, count: vertices.length / stride, mode: gl[mode] });
  }
  function render(view, grid, layers, clock, bands, windClock, trackedTime) {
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
    const rad=Math.PI/180;
    gl.uniform2f(uniforms.viewport,width,height);
    gl.uniform2f(uniforms.meridian,Math.sin(view.lat*rad),Math.cos(view.lat*rad));
    let activeBand=0;
    function selectBand(band, terrain = false) {
      activeBand=band.index;
      const g=band.grid;
      gl.uniform2f(uniforms.originDelta,(g.lon-view.lon)*rad,(g.lat-view.lat)*rad);
      gl.uniform2f(uniforms.radiansPerKm,rad/g.kx,rad/KM_LAT);
      gl.uniform2f(uniforms.extent,g.step*(g.nx-1),g.step*(g.ny-1));
      const previous=bands[band.index-1]?.grid;
      const cutout=Boolean(previous);
      gl.uniform2f(uniforms.innerCenter,cutout ? (previous.lon-g.lon)*g.kx : 0,cutout ? (previous.lat-g.lat)*KM_LAT : 0);
      // Overlap terrain at resolution boundaries so no vertical wall is needed.
      const edge = terrain ? .98 : 1;
      gl.uniform2f(uniforms.innerExtent,cutout ? edge*previous.step*(previous.nx-1)*.5*g.kx/previous.kx : 0,
        cutout ? edge*previous.step*(previous.ny-1)*.5 : 0);
    }
    gl.uniform2f(uniforms.lens,view.lens*height/width,view.lens);
    gl.uniform2f(uniforms.clip,view.distance,view.near);
    gl.uniform1f(uniforms.clock,clock);
    const draw = (name,kind,alpha,pixels=1) => {
      const batch = buffers.get(activeBand+'/'+name);
      if (!batch?.count || !alpha) return;
      gl.bindBuffer(gl.ARRAY_BUFFER,batch.buffer);
      [3,3,4,1].forEach((size,i) => {
        gl.enableVertexAttribArray(attrs[i]);
        gl.vertexAttribPointer(attrs[i],size,gl.FLOAT,false,batch.stride*4,[0,12,24,40][i]);
      });
      if (batch.stride===12) {
        gl.enableVertexAttribArray(attrs[4]);
        gl.vertexAttribPointer(attrs[4],1,gl.FLOAT,false,48,44);
      } else {
        gl.disableVertexAttribArray(attrs[4]);
        gl.vertexAttrib1f(attrs[4],0);
      }
      gl.uniform1f(uniforms.kind,kind);
      gl.uniform1f(uniforms.alpha,alpha);
      gl.uniform1f(uniforms.pixels,pixels * ratio);
      gl.drawArrays(batch.mode,0,batch.count);
    };
    if (!bands?.length) return;
    selectBand(bands[0]);
    if (view.sun?.[2]>0) {
      gl.depthMask(false);
      draw('sun',7,1,Math.max(3,canvas.clientHeight*.0125));
      gl.depthMask(true);
    }
    gl.enable(gl.POLYGON_OFFSET_FILL);
    // Draw progressively finer terrain. The coarse sphere closes the horizon.
    gl.depthFunc(gl.LEQUAL);
    for (let i=bands.length-1;i>=0;i--) {
      selectBand(bands[i],true);
      gl.polygonOffset(2+i*2,2+i*2);
      const g=bands[i].grid, outer=bands[i+1]?.grid;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D,textures.get(outer ? i+1 : i));
      gl.uniform1i(uniforms.outerBasemap,1);
      if (outer) {
        const width=outer.step*(outer.nx-1),height=outer.step*(outer.ny-1);
        gl.uniform4f(uniforms.outerUV,g.step*(g.nx-1)*outer.kx/g.kx/width,g.step*(g.ny-1)/height,
          .5+(g.lon-outer.lon)*outer.kx/width,.5-(g.lat-outer.lat)*KM_LAT/height);
      } else gl.uniform4f(uniforms.outerUV,0,0,0,0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D,textures.get(i));
      draw('terrain',5,1);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    draw('buildings',8,1);
    gl.depthMask(false);
    for (const layer of ['freezing','wet','halo','wind','windMotion','rain']) {
      const style=layers[layer==='halo' || layer==='windMotion' ? 'wind' : layer];
      if (!style.on || (layer==='halo' && !style.halo) || (layer==='windMotion' && !style.markers)) continue;
      gl.uniform1f(uniforms.clock,layer==='windMotion' ? windClock : clock);
      for (let i=bands.length-1;i>=0;i--) {
        if (!bands[i].weather) continue;
        selectBand(bands[i]);
        if (layer==='halo') draw('halo',9,style.opacity*.40,1.05);
        else if (layer==='wind') draw(layer,1,style.opacity*(trackedTime==null ? 1 : .22));
        else if (layer==='windMotion' && trackedTime==null) draw(layer,6,style.opacity,3);
        else if (layer==='windMotion') continue;
        else if (layer==='rain') draw(layer,4,style.opacity,14);
        else draw(layer,3,style.opacity*(layer==='wet' ? .72 : 1));
      }
    }
    selectBand(bands[0]);
    if (trackedTime!=null && layers.wind.on) {
      gl.uniform1f(uniforms.clock,trackedTime);
      draw('trackLine',0,1);
      draw('trackMotion',6,1,5);
    }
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
    const lat=grid.lat+y/KM_LAT;
    points[k+2]=Math.abs(lat)<=90.00001 && Math.abs(x/grid.kx)<=180.00001
      ? elevation([grid.lon+x/grid.kx,lat]) : NaN;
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
  function heightAt([lon,lat]) {
    const x=((lon-grid.lon)*grid.kx/width+.5)*subdivisions;
    const y=((lat-grid.lat)*KM_LAT/height+.5)*subdivisions;
    if (x<0 || y<0 || x>subdivisions || y>subdivisions) return NaN;
    const i=Math.min(subdivisions-1,Math.floor(x)), j=Math.min(subdivisions-1,Math.floor(y));
    const fromWest=x-i, fromSouth=y-j, index=j*n+i;
    const [sw,se,nw,ne]=[index,index+1,index+n,index+n+1].map(v=>points[v*11+2]);
    if (![sw,se,nw,ne].every(Number.isFinite)) return NaN;
    // Match the diagonal used by the two rendered triangles.
    return fromWest>=fromSouth
      ? sw+(se-sw)*fromWest+(ne-se)*fromSouth
      : sw+(nw-sw)*fromSouth+(ne-nw)*fromWest;
  }
  return {vertices:terrain.subarray(0,at),heightAt};
}

export function weatherGeometry(id, grid, style, levels, threshold, inner, eyeHeight) {
  const out=[], rand=randomSource(), colors=style.colors.map(rgb), { rows,nx,ny,step }=grid;
  const density=style.density;
  if (id === 'wind') {
    const motion=[], halo=[], seeded=new Map();
    const ink=v=>mix(colors[0],colors[1],clamp(v.speed/45,0,1));
    // Give every supplied pressure surface its own seeds at every zoom.
    // The additional eye-height seeds make nearby air visible even in a wide layer.
    const compare=style.scope && style.scope!=='all';
    const strata=compare ? [style.scope] : ['10m', ...levels];
    if (!compare && !inner && Number.isFinite(eyeHeight)) strata.push('eye');
    const rx=(nx-1)*step/2, ry=(ny-1)*step/2;
    const [west,south,east,north]=grid.windBounds;
    const x0=Math.max(-rx,west), y0=Math.max(-ry,south), x1=Math.min(rx,east), y1=Math.min(ry,north);
    if (x1<=x0 || y1<=y0) return {lines:out,motion,halo,seeded};
    for (const stratum of strata) {
      const budget=stratum==='eye' ? 48 : compare ? (inner ? 140 : 420) : (inner ? 26 : 60);
      const attempts=Math.max(inner ? 6 : 12,Math.ceil(budget*density));
      const cols=clamp(Math.round(Math.sqrt(attempts*(x1-x0)/(y1-y0))),1,attempts);
      const nrows=Math.ceil(attempts/cols);
      for (let n=0; n<cols*nrows; n++) {
        const x=x0+((n%cols+rand())/cols)*(x1-x0);
        const y=y0+((Math.floor(n/cols)+rand())/nrows)*(y1-y0);
        if (inner && Math.abs(x)<inner[0] && Math.abs(y)<inner[1]) continue;
        const surface=stratum==='10m';
        let z;
        if (compare || surface) z=grid.layerWind(x,y,stratum)?.z;
        else if (stratum==='eye') z=eyeHeight+(rand()-.5)*Math.min(1000,step*450);
        else {
          const profile=grid.column(x,y)?.profile;
          const i=profile?.findIndex((v,index)=>index>0 && v.pressure===stratum) ?? -1;
          if (i<1) continue;
          const here=profile[i], above=profile[i+1], below=profile[i-1];
          const other=above && !above.gapBelow && (i===1 || rand()>.5) ? above : i>1 && !here.gapBelow ? below : here;
          z=n%2===0 ? here.height : here.height+rand()*.50*(other.height-here.height);
        }
        if (!Number.isFinite(z)) continue;
        const constraint=compare || surface ? stratum : null;
        const path=traceWind(grid,[x,y,z],step*.60,constraint,compare), offset=rand();
        if (path.length<2) continue;
        seeded.set(stratum,(seeded.get(stratum) ?? 0)+1);
        const total=path.at(-1).time;
        const mark=style.markers;
        // Segment times are physical seconds along this path.
        for (let i=1; i<path.length; i++) {
          const a=path[i-1], b=path[i];
          for (const v of [a,b]) add(out,v.point,ink(v));
          for (const side of (style.halo && !constraint ? [-1,1,2,-1,2,-2] : [])) {
            const [here,other]=Math.abs(side)===1 ? [a,b] : [b,a];
            add(halo,here.point,[0,0,0],[...other.point,here.vertical],side);
          }
          if (mark) {
            const delta=b.point.map((value,k)=>value-a.point[k]);
            add(motion,a.point,constraint ? [0,0,1] : [a.vertical,b.vertical,0],[...delta,a.time/total+offset],(b.time-a.time)/total);
            motion.push(1/total);
          }
        }
      }
    }
    return { lines:out, motion, halo, seeded };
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
