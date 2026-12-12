import { cloudLobeTexture, cloudShader, cloudStride } from './volume-clouds.js?v=cloud-moist-continuity';
import { atHeight, clamp, cameraPosition, earthRadius, freezingPolygon, KM_LAT, rainSource, traceWind } from './volume-data.js?v=ground-precipitation';

const windPulseSeconds = 600;

const vertex = `
attribute vec3 position, color;
attribute vec4 extra;
attribute float symbol;
attribute vec3 auxiliary;
attribute vec4 material, optics, motifs;
varying vec4 cloudMotifs;
varying vec4 cloudMaterial, cloudOptics;
varying vec4 cloudBox;
varying vec3 cloudForm;
uniform vec4 camera; // yaw, pitch, view radius in km, vertical exaggeration
uniform vec2 originDelta, radiansPerKm, meridian, lens, clip, extent;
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
  if (kind == 12. || kind == 13.) {
    uv=position.xy;
    gl_Position=vec4(position.xy,0.,1.);
    return;
  }
  vec3 p = position;
  uv = vec2(.5) + position.xy / extent * vec2(1., -1.);
  glyph = symbol;
  float verticalWind=0.;
  if (kind == 6.) {
    float f = fract(clock*auxiliary.x - extra.w);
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
  cloudBox = extra; cloudForm = auxiliary; cloudMaterial=material; cloudOptics=optics; cloudMotifs=motifs;
  if (kind == 10.) elapsed = p.z*.001;
  if (kind == 6.) {
    // Fixed screen-space diameter keeps close passes from covering the map.
    gl_PointSize = pixels*mix(.75,1.,distanceFade);
    elapsed = verticalWind;
  }
  if (kind == 9.) gl_PointSize = pixels;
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
uniform float kind, alpha, windPhase;
uniform vec2 innerCenter, innerExtent, profileSize, kmPerRadian, meridian, lens, clip;
uniform vec4 camera;
uniform float focusHeight, focusLatitude, atmosphereTop;
const float earthKm=${earthRadius.toFixed(7)};
varying vec2 localPoint;
varying vec3 ink;
varying float elapsed, glyph, distanceFade;
${cloudShader}
// The atlas stores 64 altitude intervals as an 8 by 8 array of maps.
vec4 altitudeSlice(vec2 mapUV,float bin) {
  vec2 tile=vec2(mod(bin,8.),floor(bin/8.));
  vec4 sampleValue=texture2D(basemap,(tile+mapUV)/8.);
  return vec4(24.*sampleValue.r*sampleValue.r,sampleValue.g,24.*sampleValue.r*sampleValue.ba);
}
vec4 airColumn(vec2 uv,float z) {
  vec2 halfTexel=.5/profileSize;
  vec2 mapUV=clamp(uv,halfTexel,1.-halfTexel);
  float bin=clamp(64.*(sqrt(.0784+2.88*max(0.,(z+.5)/24.5))-.28)/1.44-.5,0.,63.);
  return mix(altitudeSlice(mapUV,floor(bin)),altitudeSlice(mapUV,min(63.,floor(bin)+1.)),fract(bin));
}
vec4 atmosphericRay(vec2 ndc) {
  vec2 slope=ndc/lens;
  float sy=sin(camera.x),cy=cos(camera.x),sp=sin(camera.y),cp=cos(camera.y);
  float forward=cp+slope.y*sp;
  vec3 ray=vec3(slope.x*cy-forward*sy,slope.x*sy+forward*cy,slope.y*cp-sp);
  // Coordinates in the camera's sea-level east/north/up tangent frame.
  vec3 eye=vec3(clip.x*cp*sy,-clip.x*cp*cy,clip.x*sp+focusHeight*camera.w*.001);
  float scale=length(ray); ray/=scale;
  float radius=earthKm, top=atmosphereTop*camera.w;
  float b=dot(eye,ray)+radius*ray.z;
  float c=dot(eye,eye)+(eye.z-top)*2.*radius-top*top;
  float disc=b*b-c;
  if (disc<=0.) return vec4(0.);
  float root=sqrt(disc), start=0., stop=-b+root;
  if (c>0.) {
    if (b>=0.) return vec4(0.);
    start=c/(-b+root);
  }
  vec4 depth=texture2D(outerBasemap,ndc*.5+.5);
  if (depth.a>.5) stop=min(stop,scale*(exp2(16.*dot(depth.rg,vec2(1.,1./255.)))-1.));
  if (stop<=start) return vec4(0.);
  // Keep the sampling lattice independent of the terrain behind the cloud.
  // A clipped last step ends at the visible surface without shifting the
  // intervening cloud samples. Stratification suppresses coherent slice lines.
  float span=stop-start;
  float dt=max(.075,min(1.5,.0018*max(0.,start)+.17)*max(1.,min(5.,camera.w)));
  dt=max(dt,span/144.);
  float phase=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  float t0=start;
  float transmission=1.;
  vec3 light=vec3(0.);
  float daylight=mix(1.,.76+.24*sqrt(max(0.,sun.z)),solarLight)*cloudLight;
  for (int i=0;i<145;i++) {
    float stepSize=min(dt,stop-t0);
    if (stepSize<=0.) break;
    float t=t0+stepSize*(.18+.64*fract(phase+float(i)*.618034));
    t0+=dt;
    vec3 v=eye+ray*t;
    float u=radius+v.z, eq=meridian.y*u-meridian.x*v.y;
    float horizontal=length(vec2(v.x,eq));
    float polar=meridian.x*u+meridian.y*v.y;
    float z=(dot(v,v)+2.*radius*v.z)/(radius+length(vec2(horizontal,polar)))/camera.w;
    if (z<-.5) break;
    vec2 d=vec2(atan(v.x,eq),atan(polar,horizontal)-focusLatitude);
    vec2 xy=d*kmPerRadian;
    vec2 styleUV=formUV.xy+xy*formUV.zw;
    vec2 uv=amountUV.xy+xy*amountUV.zw;
    if (any(lessThan(uv,vec2(0.))) || any(greaterThanEqual(uv,vec2(1.)))) continue;
    vec4 layer=airColumn(styleUV,z);
    if (layer.r<.0004 || layer.g<.0001) continue;
    vec4 native=texture2D(cloudAmount,uv);
    vec4 cell=texture2D(cloudAmount,(floor(uv*amountSize)+.5)/amountSize);
    bool reported=cell.a>.5;
    float column=reported ? columnWeight(uv) : 0.;
    if (column>=.999) continue;
    vec4 optics=texture2D(overviewOptics,styleUV);
    vec4 motif=texture2D(overviewMotifs,styleUV);
    vec2 orient=optics.xy*2.-1.;
    vec2 p=cloudOrigin+xy*vec2(cloudXScale,1.);
    // Sample a continuous 3D texture through the layer. Its horizontal
    // footprint follows the model; its small vertical variations have no
    // preferred map bearing.
    vec2 bend=vec2(noiseAt(p*.004+.21*z),noiseAt(p*.003-.14*z+.67))-.5;
    vec2 q=p+2.6*bend;
    float cellular=layer.a/layer.r;
    float level=z*1.3, lo=floor(level);
    vec2 n=p*.024+.17*bend;
    float billow=mix(noiseAt(n+lo*vec2(.317,.613)),noiseAt(n+(lo+1.)*vec2(.317,.613)),
      smoothstep(0.,1.,fract(level)));
    float rank=geographicRank(q)+cellular*.52*(billow-.5);
    float align=min(1.,length(orient))*max(optics.w,max(motif.z,.7*motif.w));
    if (align>.02) rank=mix(rank,fibreRank(q,normalize(windAxis(orient))),align);
    float total=reported && cell.r>.0 ? clamp(native.r*2.55/max(.001,native.a),0.,1.) : 0.;
    vec4 attenuation=attenuationAt(styleUV);
    float cover=reported ? min(layer.g,max(total,attenuation.g)) : layer.g;
    if (cover<=0.) continue;
    float cut=total>.001 ? native.b+max(0.,total-cover) : 1.-cover;
    float mask=smoothstep(cut-.12,cut+.12,rank);
    mask=mix(mask,1.,smoothstep(.87,1.,cover));
    // Distant, unresolved gaps contribute their mean area along the ray.
    float footprint=mix(mask,cover,.08+.62*smoothstep(.9,10.,stepSize));
    float relief=patternRelief(q,motif,orient,.5);

    float textureDepth=exp((rank-.5)*1.8+cellular*(billow-.5)*1.8+relief*.75);
    float vertical=dot(ray,normalize(vec3(v.xy,u)));
    float ds=stepSize*sqrt(max(.00001,1.-vertical*vertical*(1.-1./(camera.w*camera.w))));
    float loss=1.-exp(-ds*cloudDetail*(1.-column)*layer.r*footprint*textureDepth/max(.001,layer.g));
    float shade=clamp(layer.b/layer.r+.24*(billow-.5)*cellular+.15*(rank-.5),.38,1.06);
    light+=transmission*loss*daylight*shade*vec3(.94,.965,1.);
    transmission*=1.-loss;
    if (transmission<.012) break;
  }
  return vec4(light,1.-transmission);
}

void main() {
  if (kind == 12.) { gl_FragColor=atmosphericRay(uv); return; }
  if (kind == 13.) { gl_FragColor=texture2D(basemap,uv*.5+.5)*alpha; return; }
  float a = alpha;
  if (kind == 10.) { gl_FragColor=cloudPixel(); return; }
  if (all(lessThan(abs(localPoint-innerCenter),innerExtent))) discard;
  if (kind == 11.) {
    float z=clamp(log2(1.+1./gl_FragCoord.w)/16.,0.,.99999)*255.;
    gl_FragColor=vec4(floor(z)/255.,fract(z),0.,1.);
    return;
  }
  vec3 pigment=ink;
  if (kind == 6.) {
    vec3 glow = elapsed > .01 ? vec3(1.,.388,.322) : elapsed < -.01 ? vec3(.282,.600,1.) : vec3(.329,.875,.525);
    pigment=ink.z>.5 ? vec3(.9,.94,1.) : glow;
  }
  if (kind == 1. || kind == 6.) a *= mix(.38,1.,distanceFade);
  if (kind == 1. && windPhase >= 0.) {
    float phase = fract(elapsed-windPhase);
    float pulse = smoothstep(.04,.40,phase)*(1.-smoothstep(.40,.55,phase));
    a *= mix(.35,1.,pulse);
    pigment = mix(pigment,vec3(1.),.30*pulse);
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
  if (kind == 9.) {
    float r = length(gl_PointCoord * 2. - 1.);
    if (r >= 1.) discard;
    pigment = mix(pigment,vec3(.06,.09,.13),smoothstep(.62,.78,r));
    a *= 1. - smoothstep(.82,1.,r);
  }
  if (kind == 5.) {
    vec3 base=texture2D(basemap,uv).rgb;
    if (outerUV.x>0.) {
      vec2 parent=outerUV.zw+(uv-.5)*outerUV.xy;
      float edge=max(abs(uv.x-.5),abs(uv.y-.5));
      base=mix(base,texture2D(outerBasemap,parent).rgb,smoothstep(.29,.5,edge));
    }
    pigment*=base;
    if (overviewAlpha>0.) {
      vec4 cloud=columnPixel();
      pigment=mix(pigment,cloud.rgb,cloud.a);
    }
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
  const attrs = ['position','color','extra','symbol','auxiliary','material','optics','motifs'].map(k => gl.getAttribLocation(program,k));
  const uniforms = Object.fromEntries(['camera','originDelta','radiansPerKm','meridian','innerCenter','innerExtent','clip','lens','kind','clock','windPhase','pixels','alpha','extent','basemap','outerBasemap','outerUV','sun','solarLight','focusHeight','cloudOrigin','cloudXScale','cloudEye','cloudLight','cloudDetail','cloudPattern','cloudAmount','overviewForm','overviewOptics','overviewAttenuation','overviewMotifs','amountUV','amountSize','formUV','overviewAlpha','hasAmount','overviewPixel','columnAngle','eyeAltitude','profileSize','kmPerRadian','focusLatitude','atmosphereTop']
    .map(k => [k,gl.getUniformLocation(program,k)]));
  let cloudTexture;
  function bindCloudTexture() {
    gl.activeTexture(gl.TEXTURE2);
    if (!cloudTexture) {
      const {pixels,size}=cloudLobeTexture();
      cloudTexture=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,cloudTexture);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,size,size,0,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
    } else gl.bindTexture(gl.TEXTURE_2D,cloudTexture);
    gl.uniform1i(uniforms.cloudPattern,2);
    gl.activeTexture(gl.TEXTURE0);
  }
  let currentOverview,profileTexture;
  const columnTextures=[];
  function bindOverview(overview) {
    if (overview===currentOverview) return;
    currentOverview=overview;
    while (columnTextures.length) gl.deleteTexture(columnTextures.pop());
    profileTexture=null;
    if (!overview) return;
    const {grid,styleGrid}=overview;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
    for (const [unit,name,format,dims,pixels] of [
      [0,'basemap',gl.RGBA,[0,0,0,0,styleGrid[4]*8,styleGrid[5]*8],overview.volume],
      [3,'cloudAmount',gl.RGBA,grid,overview.amount],
      [4,'overviewForm',gl.RGBA,styleGrid,overview.form],
      [5,'overviewOptics',gl.RGBA,styleGrid,overview.optics],
      [6,'overviewAttenuation',gl.RGBA,[0,0,0,0,styleGrid[4],styleGrid[5]*2],overview.attenuation],
      [7,'overviewMotifs',gl.RGBA,styleGrid,overview.motifs],
    ]) {
      const texture=gl.createTexture(); columnTextures.push(texture);
      if (unit===0) profileTexture=texture;
      gl.activeTexture(gl.TEXTURE0+unit);
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texImage2D(gl.TEXTURE_2D,0,format,dims[4],dims[5],0,format,gl.UNSIGNED_BYTE,pixels);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.uniform1i(uniforms[name],unit);
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,4);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform2f(uniforms.amountSize,grid[4],grid[5]);
    gl.uniform2f(uniforms.profileSize,styleGrid[4],styleGrid[5]);
  }
  function geographicUV(uniform,g,[west,south,dx,dy,nx,ny]) {
    gl.uniform4f(uniform,((g.lon-west)/dx+.5)/nx,((g.lat-south)/dy+.5)/ny,
      1/(g.kx*dx*nx),1/(KM_LAT*dy*ny));
  }
  const textures = new Map();
  const anisotropy=gl.getExtension('EXT_texture_filter_anisotropic');
  function setBasemap(image, band=0) {
    const existing=textures.get(band);
    gl.activeTexture(gl.TEXTURE0);
    if (existing) {
      gl.bindTexture(gl.TEXTURE_2D,existing);
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,gl.RGBA,gl.UNSIGNED_BYTE,image);
    } else {
      const texture=gl.createTexture();
      textures.set(band,texture);
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
      if (anisotropy) gl.texParameterf(gl.TEXTURE_2D,anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,Math.min(8,gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    }
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  const buffers = new Map();
  const uintIndices=gl.getExtension('OES_element_index_uint');
  function disposeBatch(batch) {
    gl.deleteBuffer(batch.buffer);
    if (batch.indices) gl.deleteBuffer(batch.indices);
  }
  // Only the box order changes when the camera turns; the cloud vertices
  // and the weather diagnostics stay on the GPU and CPU respectively.
  function drawCloudBoxes(batch,view) {
    const sector=[Math.round(view.yaw*12),Math.round(view.pitch*12),view.exaggeration].join('/');
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,batch.indices);
    if (batch.sector!==sector) {
      const dx=-Math.sin(view.yaw)*Math.cos(view.pitch),dy=Math.cos(view.yaw)*Math.cos(view.pitch);
      const dz=-Math.sin(view.pitch)*view.exaggeration/1000;
      for (const box of batch.boxes) box.depth=dx*box.x+dy*box.y+dz*box.z;
      batch.boxes.sort((a,b)=>b.depth-a.depth);
      let offset=0;
      for (const box of batch.boxes) for (let k=0;k<36;k++) batch.order[offset++]=box.start+k;
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,batch.order,gl.DYNAMIC_DRAW);
      batch.sector=sector;
    }
    gl.drawElements(gl.TRIANGLES,batch.count,batch.order.BYTES_PER_ELEMENT===2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT,0);
  }
  // Cache cloud radiance independently of the animated wind overlay. The two
  // offscreen images hold the opaque scene distance and premultiplied cloud.
  const screenTriangle=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,screenTriangle);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
  let target,terrainRevision=0;
  function disposeTarget() {
    if (!target) return;
    gl.deleteTexture(target.range); gl.deleteTexture(target.cloud);
    gl.deleteRenderbuffer(target.depth); gl.deleteFramebuffer(target.frame);
    target=null;
  }
  function cloudTarget(width,height) {
    if (target?.width===width && target.height===height) return target;
    disposeTarget();
    function image(filter) {
      const texture=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,width,height,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,filter);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,filter);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      return texture;
    }
    gl.activeTexture(gl.TEXTURE0);
    const depth=gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER,depth);
    gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT16,width,height);
    target={width,height,range:image(gl.NEAREST),cloud:image(gl.LINEAR),frame:gl.createFramebuffer(),depth,key:''};
    return target;
  }
  function drawScreen(kind,opacity=1) {
    for (const attr of attrs) gl.disableVertexAttribArray(attr);
    gl.bindBuffer(gl.ARRAY_BUFFER,screenTriangle);
    gl.enableVertexAttribArray(attrs[0]);
    gl.vertexAttribPointer(attrs[0],2,gl.FLOAT,false,0,0);
    gl.uniform1f(uniforms.kind,kind); gl.uniform1f(uniforms.alpha,opacity);
    gl.drawArrays(gl.TRIANGLES,0,3);
  }
  function clear(close=false) {
    if (close) disposeTarget();
    if (close) bindOverview(null);
    for (const batch of buffers.values()) disposeBatch(batch);
    buffers.clear();
    for (const texture of textures.values()) gl.deleteTexture(texture);
    textures.clear();
  }
  function upload(layer, vertices, mode, band=0) {
    if (layer==='terrain' || layer==='buildings') terrainRevision++;
    const name=band+'/'+layer;
    const stride=layer==='clouds' ? cloudStride : layer==='windMotion' ? 12 : 11;
    if (buffers.has(name)) disposeBatch(buffers.get(name));
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,vertices instanceof Float32Array ? vertices : new Float32Array(vertices),gl.STATIC_DRAW);
    const batch={buffer,stride,count:vertices.length/stride,mode:gl[mode]};
    if (layer==='clouds' && batch.count && (batch.count<=65536 || uintIndices)) {
      batch.indices=gl.createBuffer();
      batch.order=batch.count<=65536 ? new Uint16Array(batch.count) : new Uint32Array(batch.count);
      batch.boxes=[];
      for (let start=0;start<batch.count;start+=36) {
        const k=start*stride;
        batch.boxes.push({start,x:vertices[k]+vertices[k+6]/2,y:vertices[k+1]+vertices[k+7]/2,
          z:vertices[k+2]+vertices[k+8]*500,depth:0});
      }
    }
    buffers.set(name,batch);
  }
  function render(view, grid, layers, clock, bands, windClock, lineClock, overview) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const width = Math.max(1,Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1,Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.viewport(0,0,width,height);
    const daylight=view?.sun ? clamp((view.sun[2]+.12)*3,0,1) : 0;
    gl.clearColor(.044+.19*daylight,.074+.30*daylight,.108+.38*daylight,1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    bindOverview(overview);
    if (!grid) return;
    const eye=cameraPosition(view);
    const ease=t=>{t=clamp(t,0,1);return t*t*(3-2*t);};
    const columnAngle=overview?.hasTotal && layers.clouds.on ? ease((view.pitch-1.18)/.30) : 0;
    gl.uniform1f(uniforms.columnAngle,columnAngle);
    gl.uniform1f(uniforms.eyeAltitude,eye.altitude/1000);
    gl.uniform1f(uniforms.overviewAlpha,columnAngle>0 ? layers.clouds.opacity : 0);
    gl.uniform1f(uniforms.hasAmount,overview ? 1 : 0);
    if (columnAngle>0) gl.uniform1f(uniforms.overviewPixel,2*view.distance/
      (view.lens*height*overview.grid[3]*KM_LAT));
    if (layers.clouds.on) {
      bindCloudTexture();
      gl.uniform1f(uniforms.cloudLight,view.sun ? .48+.52*daylight : 1);
      gl.uniform1f(uniforms.cloudDetail,layers.clouds.density);
    }
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform3fv(uniforms.sun,view.sun ?? [0,0,1]);
    gl.uniform1f(uniforms.solarLight,view.sun ? 1 : 0);
    gl.uniform1f(uniforms.focusHeight,view.focusHeight);
    gl.uniform4f(uniforms.camera,view.yaw,view.pitch,view.radius,view.exaggeration);
    const rad=Math.PI/180;
    gl.uniform2f(uniforms.meridian,Math.sin(view.lat*rad),Math.cos(view.lat*rad));
    let activeBand=0;
    function selectBand(band, terrain = false) {
      activeBand=band.index;
      const g=band.grid;
      if (layers.clouds.on) {
        gl.uniform2f(uniforms.cloudOrigin,(g.lon-135)*91,(g.lat-36)*KM_LAT);
        gl.uniform1f(uniforms.cloudXScale,91/g.kx);
        if (overview) {
          geographicUV(uniforms.amountUV,g,overview.grid);
          geographicUV(uniforms.formUV,g,overview.styleGrid);
        }
      }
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
    gl.uniform1f(uniforms.windPhase,lineClock === null ? -1 : (lineClock % windPulseSeconds)/windPulseSeconds);
    const draw = (name,kind,alpha,pixels=1) => {
      const batch = buffers.get(activeBand+'/'+name);
      if (!batch?.count || !alpha) return;
      gl.bindBuffer(gl.ARRAY_BUFFER,batch.buffer);
      [3,3,4,1].forEach((size,i) => {
        gl.enableVertexAttribArray(attrs[i]);
        gl.vertexAttribPointer(attrs[i],size,gl.FLOAT,false,batch.stride*4,[0,12,24,40][i]);
      });
      if (batch.stride>11) {
        gl.enableVertexAttribArray(attrs[4]);
        gl.vertexAttribPointer(attrs[4],Math.min(3,batch.stride-11),gl.FLOAT,false,batch.stride*4,44);
      } else {
        gl.disableVertexAttribArray(attrs[4]);
        gl.vertexAttrib1f(attrs[4],0);
      }
      for (const i of [5,6,7]) {
        if (kind===10) {
          gl.enableVertexAttribArray(attrs[i]);
          gl.vertexAttribPointer(attrs[i],4,gl.FLOAT,false,cloudStride*4,(14+4*(i-5))*4);
        } else gl.disableVertexAttribArray(attrs[i]);
      }
      gl.uniform1f(uniforms.kind,kind);
      gl.uniform1f(uniforms.alpha,alpha);
      gl.uniform1f(uniforms.pixels,pixels * ratio);
      if (batch.indices) drawCloudBoxes(batch,view);
      else gl.drawArrays(batch.mode,0,batch.count);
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
    function drawAtmosphere() {
      const image=cloudTarget(canvas.clientWidth,canvas.clientHeight);
      const key=[terrainRevision,view.lon,view.lat,view.pitch,view.yaw,view.focusHeight,view.distance,view.near,
        view.exaggeration,view.lens,layers.clouds.density,...(view.sun??[])].join('/');
      if (image.key!==key || image.field!==overview) {
        gl.bindFramebuffer(gl.FRAMEBUFFER,image.frame);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,image.depth);
        gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,image.range,0);
        gl.viewport(0,0,image.width,image.height);
        gl.disable(gl.BLEND); gl.depthMask(true);
        gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
        // Draw the opaque terrain into the distance image. The atmosphere ray
        // then stops at the actual mountain/building surface or exits into sky.
        for (const unit of [0,1]) {
          gl.activeTexture(gl.TEXTURE0+unit);
          gl.bindTexture(gl.TEXTURE_2D,textures.get(0));
        }
        for (let i=bands.length-1;i>=0;i--) {
          selectBand(bands[i],true); draw('terrain',11,1);
        }
        selectBand(bands[0]); draw('buildings',11,1);
        gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,image.cloud,0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D,image.range);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,profileTexture);
        gl.uniform1i(uniforms.basemap,0); gl.uniform1i(uniforms.outerBasemap,1);
        const g={lon:view.lon,lat:view.lat,kx:KM_LAT*Math.cos(view.lat*rad)};
        geographicUV(uniforms.amountUV,g,overview.grid);
        geographicUV(uniforms.formUV,g,overview.styleGrid);
        gl.uniform2f(uniforms.cloudOrigin,(g.lon-135)*91,(g.lat-36)*KM_LAT);
        gl.uniform1f(uniforms.cloudXScale,91/g.kx);
        gl.uniform2f(uniforms.kmPerRadian,g.kx/rad,KM_LAT/rad);
        gl.uniform1f(uniforms.focusLatitude,g.lat*rad);
        gl.uniform1f(uniforms.atmosphereTop,Math.min(24,overview.volumeTop/1000+.65));
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        drawScreen(12);
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
        gl.viewport(0,0,width,height);
        image.key=key; image.field=overview;
      }
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,image.cloud);
      drawScreen(13,layers.clouds.opacity);
      gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.DEPTH_TEST);
    }
    for (const layer of ['freezing','wet','clouds','wind','windMotion','rain']) {
      const style=layers[layer==='windMotion' ? 'wind' : layer];
      if (!style?.on || (layer==='windMotion' && !style.markers)) continue;
      if (layer==='clouds' && columnAngle===1 && overview.completeTotal && eye.altitude>=overview.maxCeiling+1650) continue;
      if (layer==='clouds' && overview?.volume) {
        if (style.opacity>0 && overview.volumeTop>0) drawAtmosphere();
        continue;
      }
      gl.uniform1f(uniforms.clock,layer==='windMotion' ? windClock : clock);
      for (let i=bands.length-1;i>=0;i--) {
        if (!bands[i].weather) continue;
        selectBand(bands[i]);
        if (layer==='clouds') {
          const g=bands[i].grid;
          gl.uniform3f(uniforms.cloudEye,(eye.point[0]-g.lon)*g.kx,(eye.point[1]-g.lat)*KM_LAT,eye.altitude/1000);
          draw(layer,10,style.opacity);
        } else if (layer==='wind') draw(layer,1,style.opacity);
        else if (layer==='windMotion') draw(layer,6,style.opacity,3);
        else if (layer==='rain') draw(layer,4,style.opacity,14);
        else draw(layer,3,style.opacity*(layer==='wet' ? .72 : 1));
      }
    }
    for (const band of bands) {
      if (!buffers.get(band.index+'/amedas')?.count) continue;
      selectBand(band);
      draw('amedas',9,1,7);
    }
    selectBand(bands[0]);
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
  ctx.beginPath();
  for (const ring of geometry.coast) {
    ring.forEach(([east,north],i)=>{
      const x=(.5+(east-lon)*kx/width)*image.width;
      const y=(.5-(north-lat)*KM_LAT/height)*image.height;
      if (i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
    });
    ctx.closePath();
  }
  ctx.fillStyle='#485f53'; ctx.fill();
  ctx.lineWidth=1.45; ctx.strokeStyle='#b3cec2'; ctx.stroke();
  return image;
}

export function amedasGeometry(grid,heightAt,stations) {
  const vertices=[];
  const color=rgb('#ffdc78');
  for (const {point} of stations) {
    const height=heightAt(point);
    if (!Number.isFinite(height)) continue;
    const [lon,lat]=point;
    add(vertices,[(lon-grid.lon)*grid.kx,(lat-grid.lat)*KM_LAT,height+1],color);
  }
  return vertices;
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
    const motion=[], seeded=new Map();
    const ink=v=>mix(colors[0],colors[1],clamp(v.speed/45,0,1));
    // Give every supplied pressure surface its own seeds at every zoom.
    // The additional eye-height seeds make nearby air visible even in a wide layer.
    const compare=style.scope && style.scope!=='all';
    const strata=compare ? [style.scope] : ['10m', ...levels];
    if (!compare && !inner && Number.isFinite(eyeHeight)) strata.push('eye');
    const rx=(nx-1)*step/2, ry=(ny-1)*step/2;
    const [west,south,east,north]=grid.windBounds;
    const x0=Math.max(-rx,west), y0=Math.max(-ry,south), x1=Math.min(rx,east), y1=Math.min(ry,north);
    if (x1<=x0 || y1<=y0) return {lines:out,motion,seeded};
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
        // Use equal intervals of travel time so the highlight follows the local wind speed.
        for (let i=1; i<path.length; i++) {
          const a=path[i-1], b=path[i];
          for (const v of [a,b]) add(out,v.point,ink(v),[v.time/windPulseSeconds+offset,0,0,0]);
          if (mark) {
            const delta=b.point.map((value,k)=>value-a.point[k]);
            add(motion,a.point,constraint ? [0,0,1] : [a.vertical,b.vertical,0],[...delta,a.time/total+offset],(b.time-a.time)/total);
            motion.push(1/total);
          }
        }
      }
    }
    return { lines:out, motion, seeded };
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
