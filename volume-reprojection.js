// Project each current ray into the same geographic volume at every pose.
// No screen history: newly revealed and overlapping directions use the same
// samples, including the ray shown immediately after the gesture ends.
import { earthRadius, KM_LAT } from './volume-data.js?v=ground-precipitation';

const rad=Math.PI/180;
const vertex=`
attribute vec2 position;
varying vec2 screen;
void main() {
  screen=position;
  gl_Position=vec4(position,0.,1.);
}`;

// Both the sun and the eye look through the same fractional cover.
export const coverGLSL=`
float coverWeight(float total) { return total*(.72+.28*total); }
`;

const fragment=`
precision highp float;
precision highp sampler2D;
varying vec2 screen;
uniform sampler2D ground, amount, cloudForm, cloudSpace;
uniform vec2 amountSize, origin, profileEdge;
uniform vec4 profileUV;
uniform float pixelAngle;
uniform vec2 meridian, lens;
uniform vec2 sunlight;
uniform vec3 eye, rightAxis, upAxis, forwardAxis;
uniform vec4 area, region, localArea;
uniform float relief, top, rangeKm, strength, light;
${coverGLSL}
const float radius=${earthRadius.toFixed(7)};
#ifdef VOLUME_3D
precision highp sampler3D;
uniform sampler3D worldMap, regionMap, localMap, kernel;
#define SAMPLE(tex,p,dim) texture(tex,p)
#else
uniform sampler2D worldMap, regionMap, localMap, kernel;
uniform float worldSize, regionSize, localSize;
vec4 atlas(sampler2D tex,vec3 p,float size) {
  float z=clamp(p.z*64.-.5,0.,63.);
  float a=floor(z), b=min(63.,a+1.);
  vec2 e=vec2(.5/size);
  vec2 xy=clamp(p.xy,e,1.-e);
  vec2 q=(vec2(mod(a,8.),floor(a/8.))+xy)*.125;
  vec2 r=(vec2(mod(b,8.),floor(b/8.))+xy)*.125;
  return mix(texture2D(tex,q),texture2D(tex,r),fract(z));
}
#define SAMPLE(tex,p,dim) atlas(tex,p,dim)
#endif

// The same cubic neighbourhoods at every angle. Rotate and displace the
// higher frequencies by lower ones to avoid visible repetitions.
vec4 field3(vec3 p) {
  vec3 q=(p+dot(p,vec3(1./3.)))/20.;
#ifdef VOLUME_3D
  return 2.*texture(kernel,q)-1.;
#else
  // Atlas slices have a one-pixel periodic gutter for bilinear filtering.
  float z=fract(q.z)*64.-.5;
  float a=mod(floor(z),64.), b=mod(a+1.,64.);
  vec2 xy=(fract(q.xy)*64.+1.)/66.;
  vec2 u=(vec2(mod(a,8.),floor(a/8.))+xy)*.125;
  vec2 v=(vec2(mod(b,8.),floor(b/8.))+xy)*.125;
  return 2.*mix(texture2D(kernel,u),texture2D(kernel,v),fract(z))-1.;
#endif
}

// Fixed frames keep fine striations anchored as a band curls. A change
// of tangent blends two fields instead of rotating distant coordinates.
float strand(vec2 p,float z,float sector,vec2 wind,float fringe) {
  float angle=mod(sector,8.)*.392699082;
  vec2 axis=vec2(cos(angle),sin(angle));
  vec2 q=vec2(dot(axis,p),dot(vec2(-axis.y,axis.x),p));
  vec4 line=field3(vec3(q*vec2(.029,.173),z*.68));
  float body=line.w+.46*line.y;
  if (fringe<=.001) return body;
  // A gently deflected, longer fibre inside the original streak. As the
  // signal falls downstream, narrow the core and fade the remaining tip.
  float along=dot(axis,wind);
  float bend=.34*line.w+.12*line.y;
  vec4 fibre=field3(vec3(q*vec2(.011,.296)+vec2(0.,bend),z*.36));
  float tip=smoothstep(-.25,.29,-(.74*fibre.x+.26*line.x)*along);
  float core=smoothstep(-.20+.24*tip,.28+.13*tip,fibre.w+.16*fibre.y);
  float wisp=(core-.41)*(.75-.27*tip)+.15*fibre.w;
  return mix(body,.51*body+wisp*(1.+.70*line.w),fringe);
}

// A group of turrets shares a slowly curving roll, with shorter gaps
// along its axis. Keep the phase tied to geography through camera moves.
float rollBand(vec2 p,float z,float sector,float coarse,float deep) {
  float angle=mod(sector,8.)*.392699082;
  vec2 axis=vec2(cos(angle),sin(angle));
  vec2 q=vec2(dot(axis,p),dot(vec2(-axis.y,axis.x),p));
  // Keep both scales fixed geographically. A deeper layer favours
  // wider rolls without sliding their phase as the inversion rises.
  vec4 band=field3(vec3(q*vec2(.012,.045),z*.10));
  float groups=(.44+.48*deep)*band.w;
  if (coarse<=0.) return groups;
  vec4 row=field3(vec3(q*vec2(.023,.105)+.31*band.xy,z*.13));
  return groups+(.83-.36*deep)*coarse*row.w;
}

// Displace the fine texture by the same altitude-dependent shear as
// the parent volume. Interpolate across atlas rows, including 7 -> 8.
vec4 localForm(vec2 uv,float z) {
  float k=clamp(64.*(sqrt(.0784+2.88*max(0.,(z+.5)/24.5))-.28)/1.44-.5,0.,63.);
  float a=floor(k),b=min(63.,a+1.);
  vec2 lo=(uv+vec2(mod(a,8.),floor(a/8.)))*.125;
  vec2 hi=(uv+vec2(mod(b,8.),floor(b/8.)))*.125;
  return 255.*mix(texture2D(cloudForm,lo),texture2D(cloudForm,hi),fract(k))-128.;
}

vec4 lookup(vec2 d,float height) {
  vec2 world=area.xy+d*area.zw;
  if (any(lessThan(world,vec2(0.))) || any(greaterThanEqual(world,vec2(1.)))) return vec4(0.);
  float z=(sqrt(.0784+2.88*max(0.,(height+.5)/(top+.5)))-.28)/1.44;
  vec2 a=localArea.xy+d*localArea.zw;
  vec2 b=region.xy+d*region.zw;
  // Crossfade before the edge of a resident region. Snapping its centre
  // forward does not change the blend for points in the common interior.
  vec2 nearDelta=abs(d*localArea.zw), farDelta=abs(d*region.zw);
  float nearEdge=max(max(abs(a.x-.5),abs(a.y-.5)),1.85*max(nearDelta.x,nearDelta.y));
  float farEdge=max(max(abs(b.x-.5),abs(b.y-.5)),1.85*max(farDelta.x,farDelta.y));
  vec4 result;
  if (nearEdge<.49) {
    result=SAMPLE(localMap,vec3(a,z),localSize);
    if (nearEdge<=.36) return result;
  }
  if (farEdge<.49) {
    vec4 medium=SAMPLE(regionMap,vec3(b,z),regionSize);
    if (nearEdge<.49) return mix(result,medium,smoothstep(.36,.49,nearEdge));
    result=medium;
    if (farEdge<=.36) return result;
  }
  vec4 distant=SAMPLE(worldMap,vec3(world,z),worldSize);
  if (farEdge>=.49) return distant;
  return mix(result,distant,smoothstep(.36,.49,farEdge));
}

vec2 angularOffset(vec3 v,float u,float eq,float horizontal) {
  float delta=horizontal-eq;
  return vec2(atan(v.x,eq),atan(v.y-meridian.x*delta,u+meridian.y*delta));
}

// Bound the entire ray segment by a sphere about its midpoint. Use a
// block only if its one-block halo contains this sphere in both angles.
// At grazing angles keep the full march. Do not move the sample locations.
float rayCeiling(vec3 mid,float halfSpan) {
  float u=radius+mid.z;
  float eq=meridian.y*u-meridian.x*mid.y;
  float horizontal=length(vec2(mid.x,eq));
  vec2 blockAngle=4./(area.zw*amountSize);
  vec2 reach=vec2(horizontal,length(vec3(mid.xy,u)))*min(blockAngle,vec2(1.))*.8;
  if (halfSpan>=min(reach.x,reach.y)) return top;
  vec2 coord=area.xy+angularOffset(mid,u,eq,horizontal)*area.zw;
  if (any(lessThan(coord,vec2(0.))) || any(greaterThanEqual(coord,vec2(1.)))) return top;
  vec2 block=floor(coord*amountSize/4.);
  if (any(greaterThanEqual(block*2.*profileEdge,vec2(1.)))) return top;
  vec2 at=(vec2(0.,5.)+(2.*block+1.)*profileEdge)/vec2(4.,6.);
  return 25.5*texture2D(cloudSpace,at).r+.02;
}

vec4 integrate() {
  vec2 slope=screen/lens;
  vec3 ray=forwardAxis+rightAxis*slope.x+upAxis*slope.y;
  float scale=length(ray);
  ray/=scale;
  float b=dot(eye,ray)+radius*ray.z;
  float altitude=top*relief;
  float c=dot(eye,eye)+(eye.z-altitude)*2.*radius-altitude*altitude;
  float disc=b*b-c;
  if (disc<=0. || (c>0. && b>=0.)) return vec4(0.);
  float root=sqrt(disc), start=c>0. ? c/(-b+root) : 0., stop=-b+root;
  vec4 hit=texture2D(ground,.5+.5*screen);
  if (hit.a>.5) stop=min(stop,scale*(exp2(16.*dot(hit.rg,vec2(1.,1./255.)))-1.));
  float floorDepth=.5*relief;
  float bottom=dot(eye,eye)+(eye.z+floorDepth)*2.*radius-floorDepth*floorDepth;
  if (b<0. && bottom>0. && b*b>=bottom)
    stop=min(stop,bottom/(-b+sqrt(max(0.,b*b-bottom))));
  float metric=length(vec3(ray.xy,ray.z/relief));
  if (rangeKm>0.) stop=min(stop,rangeKm/metric);
  if (stop<=start) return vec4(0.);

  float span=stop-start;
  float ceiling=rayCeiling(eye+ray*(start+.5*span),.5*span);
  float bias=.87*smoothstep(2.,100.,span*metric)*(1.-smoothstep(2.,160.,start*metric));
  // From above, spend more of the same sample budget near shallow
  // layers. Keep the near-eye distribution inside and beside a cloud.
  float downward=smoothstep(.55,.94,-(b+stop)/radius)*smoothstep(5.,14.,eye.z/relief);
  bias=mix(bias,-.43,downward);
  // Stable per-pixel stratification without regular diagonal rows.
  vec3 seed=fract(gl_FragCoord.xyx*vec3(.1031,.1030,.0973));
  seed+=dot(seed,seed.yzx+33.33);
  float jitter=fract((seed.x+seed.y)*seed.z);
  vec3 colour=vec3(0.);
  float trans=1., last=start;
  // Radial height cannot fall faster than distance along a unit ray.
  // Invert the spacing curve to omit whole intervals above the local
  // ceiling. Keep the original index, jitter and interval of every hit.
  int skipped=0;
#ifdef VOLUME_3D
  if (ceiling<top) {
    vec3 entry=eye+ray*start;
    float free=length(entry+vec3(0.,0.,radius))-radius-ceiling*relief-.05;
    float f=clamp(free/span,0.,1.);
    float a=1.-bias;
    skipped=int(float(STEPS)*2.*f/(a+sqrt(a*a+4.*bias*f)));
    float prev=float(skipped)/float(STEPS);
    last=start+span*prev*(1.-bias*(1.-prev));
  }
#endif
  // Accumulate actual path length, using denser samples in front of the eye.
  // At high altitude use the same march from the atmosphere entrance.
  for (int jStep=1;jStep<=STEPS;jStep++) {
    int i=jStep+skipped;
    if (i>STEPS) break;
    float f=float(i)/float(STEPS);
    float next=start+span*f*(1.-bias*(1.-f));
    float interval=next-last;
    // A long step can cross a whole cloud edge. Stratify its samples
    // across the interval so neighbouring rays don't form terraces.
    float spread=mix(.32,.88,smoothstep(.48,2.3,interval*metric));
    float t=last+interval*(.5+spread*(fract(jitter+float(i)*.618034)-.5));
    last=next;
    vec3 v=eye+ray*t;
    float u=radius+v.z;
    float norm=length(vec3(v.xy,u));
    float z=(dot(v,v)+2.*radius*v.z)/((radius+norm)*relief);
    if (z<-.5) break;
    if (z>ceiling) continue;
    float eq=meridian.y*u-meridian.x*v.y;
    // Use the difference of latitudes directly to preserve local precision.
    float horizontal=length(vec2(v.x,eq));
    vec2 d=angularOffset(v,u,eq,horizontal);
    vec4 voxel=lookup(d,z);
    if (voxel.a<=.0001) continue;
    // Interpolating a neighbouring voxel must never seed a clear cell.
    vec2 coord=area.xy+d*area.zw;
    vec2 cell=floor(coord*amountSize);
    vec4 cover=texture2D(amount,(cell+.5)/amountSize);
    if (cover.r<.001 || z>25.5*cover.b) continue;
    // Sample at the actual geographic position on the ray, even when
    // the baked volume is coarser than the surface forecast. Fractional
    // cover must survive both interpolation and thick overlapping layers.
    vec4 guide=texture2D(amount,coord);
    float total=guide.r;
    float vertical=(b+t)/norm;
    float path=interval*sqrt(max(.000001,1.-vertical*vertical*(1.-1./(relief*relief))));
    float s=2.8*voxel.a;
    float extinction=s*(s+.24)*coverWeight(total);
    float tau=path*extinction*strength;
    vec3 sampleData=voxel.rgb/voxel.a;
    vec3 radiance=vec3(sampleData.r,mix(sampleData.r,sampleData.b,.48),sampleData.b);
    radiance*=mix(vec3(.69,.78,.89),vec3(.98,.99,1.),total);
    // Evaluate sub-voxel relief along the ray itself. The geographic origin,
    // height and gradient kernels are shared with the baked density field.
    // Fade frequencies smaller than one pixel, irrespective of camera motion.
    float footprint=pixelAngle*t;
    if (extinction>.002 && footprint<7.) {
      vec2 p=origin+d*vec2(${(91/rad).toFixed(6)},${(KM_LAT/rad).toFixed(6)});
      vec2 uv=clamp(profileUV.xy+d*profileUV.zw,profileEdge,1.-profileEdge);
      vec4 form=localForm(uv,z);
      vec2 drift=.02*form.xy;
      drift.x*=91./(${KM_LAT.toFixed(7)}*max(.1,horizontal/norm));
      p-=drift;
      mat2 m0=mat2(.78,.626,-.626,.78), m1=mat2(.52,-.854,.854,.52);
      mat2 m3=mat2(.363,.932,-.932,.363);
      vec4 plume=field3(vec3(m3*p*.107,z*.267));
      vec2 q=p+plume.yw*1.26;
      float zeta=z+.254*plume.w+.082*plume.y;
      vec4 lobe=field3(vec3(m1*q*.205,zeta*1.66));
      float coarse=1.-smoothstep(1.1,5.,footprint);
      float middle=1.-smoothstep(.62,3.2,footprint);
      float detail=.48*coarse*plume.w+.46*middle*lobe.w;
      float edge=middle*lobe.z;
      if (footprint<1.35) {
        q+=lobe.xz*.62+lobe.wy*.22;
        vec4 eddy=field3(vec3(m3*q*.484,zeta*3.32+lobe.w*.36));
        float fine=1.-smoothstep(.22,1.35,footprint);
        detail+=fine*.33*eddy.w;
        edge+=fine*.59*eddy.z;
        if (footprint<.64) {
          vec4 curl=field3(vec3(m0*(q+.26*eddy.xy)*.97,zeta*5.29+eddy.w*.26));
          float finest=1.-smoothstep(.11,.64,footprint);
          detail+=finest*.22*curl.w;
          edge+=finest*.31*curl.z;
        }
      }
      // Texture contrast is a property of the cloud, independent of
      // the length of a march step and the user's opacity slider.
      float textureWeight=smoothstep(.002,.052,extinction);
      vec2 axis=mix((255.*guide.ga-128.)/127.,form.zw/127.,.56);
      vec2 wind=vec2(0.);
      float fringe=0.;
      if (z>4. && sampleData.g<.24) {
        vec4 ice=texture2D(cloudSpace,(uv+vec2(2.,4.))/vec2(4.,6.));
        vec2 velocity=(255.*ice.rg-128.)/127.;
        float support=max(.01,length(velocity));
        wind=velocity/support;
        vec2 layer=24.*ice.ba/support;
        float outside=max(layer.x-z,z-layer.y);
        float edgeWeight=1.-smoothstep(.46,.89,total)*(1.-min(1.,length(axis)));
        fringe=smoothstep(4.,5.,z)*smoothstep(.08,.81,support)*(1.-smoothstep(.0,.48,outside))
          *(1.-smoothstep(.04,.24,sampleData.g))*edgeWeight;
        vec2 tangent=vec2(wind.x*wind.x-wind.y*wind.y,2.*wind.x*wind.y);
        axis=mix(axis,tangent,.79*fringe);
      }
      float activity=smoothstep(.24,.84,sampleData.g);
      float amountAlong=min(1.,length(axis))*(1.-.67*sampleData.g)*coarse*(1.-activity);
      float streak=0.;
      if (amountAlong>.01) {
        float sector=atan(axis.y,axis.x)*1.273239545;
        float j=floor(sector);
        vec2 flow=p+plume.xy*(1.43-.59*fringe)+lobe.xy*(.92-.67*fringe);
        if (fringe>.001) {
          // Deflect a group of threads together before splitting its ends.
          vec4 tuft=field3(vec3(m1*p*.017,z*.19));
          flow+=vec2(-wind.y,wind.x)*(6.4*tuft.w*fringe);
          // Distance only fades contrast, never the position of a strand.
          fringe*=middle*(.56+.44*smoothstep(-.38,.12,tuft.x+.45*tuft.w));
        }
        streak=amountAlong*mix(strand(flow,z,j,wind,fringe),strand(flow,z,j+1.,wind,fringe),smoothstep(0.,1.,fract(sector)));
      }
      float granules=.15+1.18*sampleData.g;
      if (activity>.001) {
        float band=0., rowWeight=0., diffuse=0.;
        if (z<7.5) {
          vec4 rows=texture2D(cloudSpace,(uv+vec2(3.,4.))/vec2(4.,6.));
          vec2 direction=(255.*rows.rg-128.)/127.;
          direction=mix(direction,rows.a*form.zw/127.,.2);
          float roof=8.*rows.b/max(.001,rows.a)-.5;
          float layer=1.-smoothstep(roof,roof+.26,z);
          rowWeight=smoothstep(.04,.61,length(direction))*layer;
          // A moist shallow layer can contain many unresolved elements.
          // Keep diffuse light between them when local gradients disagree.
          diffuse=layer*smoothstep(.05,.72,rows.a);
          granules*=1.-(.48+.15*rowWeight)*diffuse;
          tau*=1.+.42*diffuse*(1.-.36*rowWeight);
          if (rowWeight>.005) {
            float sector=atan(direction.y,direction.x)*1.273239545;
            float j=floor(sector);
            vec2 flow=p+plume.yw*1.8+lobe.xy*.42;
            float deep=smoothstep(.85,3.5,roof);
            float lines=mix(rollBand(flow,z,j,coarse,deep),rollBand(flow,z,j+1.,coarse,deep),
              smoothstep(0.,1.,fract(sector)));
            // The same individual lobes interrupt both neighbouring roll
            // directions. Rotating their noise separately makes a lattice.
            band=rowWeight*(lines+middle*(.42*plume.z+.55*lines*lobe.x));
          }
        }
        // Keep the lobes correlated through the cloud depth. The same
        // gradients that round the tops light the slope facing the sun.
        float resolved=mix(coarse,1.-smoothstep(2.1,7.,footprint),rowWeight);
        float reliefField=coarse*(.88-.20*diffuse)*plume.w+1.55*band+middle*(.41+.19*diffuse)*lobe.w;
        float slopeLight=-dot(m3*sunlight,plume.xy)-.52*middle*dot(m1*sunlight,lobe.xy);
        // Rounded lobes persist through several samples of a shallow cloud.
        // Use their gradients on the sunlit face and in the intervening shade.
        float spacing=max(footprint,.42*interval*metric);
        if (spacing<1.35) {
          float nearWeight=1.-smoothstep(.25,1.35,spacing);
          vec2 surface=p+.52*plume.xy+.25*lobe.yw;
          vec4 cap=field3(vec3(m0*surface*.59,z*1.52+.18*plume.w));
          reliefField+=nearWeight*.64*cap.w;
          slopeLight-=nearWeight*1.04*dot(m0*sunlight,cap.xy);
          if (spacing<.48) {
            float rim=1.-smoothstep(.08,.48,spacing);
            vec4 curl=field3(vec3(m1*(surface+.16*cap.xy)*1.48,z*3.28+.21*cap.w));
            reliefField+=rim*.40*curl.w;
            slopeLight-=rim*.63*dot(m1*sunlight,curl.xy);
          }
        }
        float column=smoothstep(-.25,.28,reliefField);
        float gaps=mix(1.,.42,smoothstep(.58,.98,total));
        gaps*=1.-diffuse*(.18+.38*smoothstep(.24,.72,total))*(1.-.36*rowWeight);
        float weight=textureWeight*activity*resolved;
        tau*=mix(1.,.04+2.22*column*column,weight*gaps);
        float contrast=.19*(column-.72)+.52*coarse*slopeLight;
        radiance*=1.+weight*clamp(contrast,-.42,.115);
      }
      tau*=max(.05,1.+textureWeight*(2.28*granules*detail+1.44*streak));
      radiance*=max(.45,1.+textureWeight*(granules*(.62*detail+.18*edge)+.38*streak));
    }
    float loss=1.-exp(-tau);
    colour+=trans*loss*radiance;
    trans*=1.-loss;
    if (trans<.006) break;
  }
  return vec4(1.25*light*colour,1.-trans);
}
void main() { gl_FragColor=integrate(); }
`;

export function cloudProjection(gl,triangle) {
  const modern=typeof gl.framebufferTextureLayer==='function';
  const target=modern ? gl.TEXTURE_3D : gl.TEXTURE_2D;
  const maximum=gl.getParameter(modern ? gl.MAX_3D_TEXTURE_SIZE : gl.MAX_TEXTURE_SIZE)/ (modern ? 1 : 8);
  const size=modern ? Math.min(maximum,512) : Math.min(maximum,384);
  const program=gl.createProgram();
  for (const [type,src] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader=gl.createShader(type);
    const header=type===gl.VERTEX_SHADER ? '#define attribute in\n#define varying out\n' :
      '#define varying in\n#define texture2D texture\n#define VOLUME_3D\nout highp vec4 result;\n';
    const text=(modern ? '#version 300 es\n'+header : '')+
      '#define STEPS '+(modern ? 80 : 48)+'\n'+(modern ? src.replaceAll('gl_FragColor','result') : src);
    gl.shaderSource(shader,text);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) {
      gl.deleteShader(shader); gl.deleteProgram(program); return null;
    }
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
    gl.deleteProgram(program); return null;
  }
  const position=gl.getAttribLocation(program,'position');
  const names=['kernel','amount','amountSize','cloudForm','cloudSpace','profileUV','profileEdge','origin','pixelAngle','ground','meridian','lens','sunlight','eye','rightAxis','upAxis','forwardAxis','area','region','localArea',
    'relief','top','rangeKm','strength','light','worldMap','regionMap','localMap','worldSize','regionSize','localSize'];
  const u=Object.fromEntries(names.map(n=>[n,gl.getUniformLocation(program,n)]));
  let layers=[], next, frame, reference, kernel;
  function allocate(n,box,repeat=false) {
    const slices=modern && repeat ? n : 64;
    const wrap=modern && repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    const texture=gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(target,texture);
    if (modern) gl.texStorage3D(target,1,gl.RGBA8,n,n,slices);
    else gl.texImage2D(target,0,gl.RGBA,n*8,n*8,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(target,gl.TEXTURE_WRAP_S,wrap);
    gl.texParameteri(target,gl.TEXTURE_WRAP_T,wrap);
    if (modern) gl.texParameteri(target,gl.TEXTURE_WRAP_R,wrap);
    gl.bindTexture(target,null);
    return {texture,n,box,slices,slice:0};
  }
  // Near fields are snapped to a geographic lattice. Replacing a field
  // leaves all common voxels at the same longitudes and latitudes.
  function extent(level,view,grid,n) {
    const [west,south,dx,dy,nx,ny]=grid;
    if (!level) return [west-dx*.5,south-dy*.5,nx*dx,ny*dy];
    const width=level===1 ? 4.5 : .48;
    const height=width*91/KM_LAT;
    const edge=(centre,length)=>Math.round(centre*n/length)*length/n-length*.5;
    return [edge(view.lon,width),edge(view.lat,height),width,height];
  }
  function inside(layer,view,limit) {
    const [x,y,w,h]=layer.box;
    return Math.max(Math.abs((view.lon-x)/w-.5),Math.abs((view.lat-y)/h-.5))<limit;
  }
  function clear() {
    for (const layer of layers) if (layer) gl.deleteTexture(layer.texture);
    if (next) gl.deleteTexture(next.texture);
    if (kernel) gl.deleteTexture(kernel.texture);
    kernel=null;
    if (frame) gl.deleteFramebuffer(frame);
    layers=[]; next=frame=reference=null;
  }
  function prepare(view,field,scheduler,start,paint) {
    const lighting=Boolean(view.sun);
    if (reference?.field!==field || lighting!==reference.lighting) {
      clear();
      reference={field,lighting,sun:view.sun?.slice() || [0,0,1],lon:view.lon,lat:view.lat};
      frame=gl.createFramebuffer();
      const bounds=modern ? [0,0,1,1] : [-1/64,-1/64,66/64,66/64];
      next={...allocate(modern ? 96 : 66,bounds,true),index:-1};
    }
    if (!next) {
      let index=layers.length;
      if (index===3) {
        index=[1,2].find(i=>!inside(layers[i],view,.21));
        if (!index) return false;
      }
      const n=index===0 ? size : Math.min(size,index===1 ? 224 : 192);
      next={...allocate(n,extent(index,view,field.grid,n)),index};
    }
    const {n,box,index,texture,slices}=next;
    gl.bindFramebuffer(gl.FRAMEBUFFER,frame);
    start(reference,box);
    const begin=next.slice;
    const end=Math.min(slices,begin+Math.max(1,Math.floor(scheduler.build.pixels/(n*n))));
    scheduler.begin(scheduler.build,n*n*(end-begin));
    for (;next.slice<end;next.slice++) {
      const k=next.slice;
      if (modern) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,texture,0,k);
        gl.viewport(0,0,n,n);
      } else {
        if (k===begin) gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,target,texture,0);
        gl.viewport((k%8)*n,(k>>3)*n,n,n);
      }
      paint((k+.5)/slices,index===-1);
    }
    scheduler.end();
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    if (end===slices) {
      if (index===-1) kernel=next;
      else {
        if (layers[index]) gl.deleteTexture(layers[index].texture);
        layers[index]=next;
      }
      next=null;
    }
    return Boolean(next || layers.length<3 || !inside(layers[1],view,.21) || !inside(layers[2],view,.21));
  }
  function draw(view,image,style,top,light,main,amount,form,space) {
    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,image.range);
    gl.uniform1i(u.ground,0);
    for (let i=0;i<3;i++) {
      const {box,n,texture}=layers[i];
      const [x,y,w,h]=box;
      gl.activeTexture(gl.TEXTURE1+i);
      gl.bindTexture(target,texture);
      gl.uniform1i([u.worldMap,u.regionMap,u.localMap][i],1+i);
      if (!modern) gl.uniform1f([u.worldSize,u.regionSize,u.localSize][i],n);
      gl.uniform4f([u.area,u.region,u.localArea][i],(view.lon-x)/w,(view.lat-y)/h,1/(w*rad),1/(h*rad));
    }
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(target,kernel.texture);
    gl.uniform1i(u.kernel,4);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D,amount);
    gl.uniform1i(u.amount,5);
    gl.uniform2f(u.amountSize,reference.field.grid[4],reference.field.grid[5]);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D,form);
    gl.uniform1i(u.cloudForm,6);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D,space);
    gl.uniform1i(u.cloudSpace,7);
    const [west,south,dx,dy,nx,ny]=reference.field.styleGrid;
    gl.uniform2f(u.profileEdge,.5/nx,.5/ny);
    gl.uniform4f(u.profileUV,(.5+(view.lon-west)/dx)/nx,(.5+(view.lat-south)/dy)/ny,
      1/(dx*nx*rad),1/(dy*ny*rad));
    gl.uniform2f(u.origin,(view.lon-135)*91,(view.lat-36)*KM_LAT);
    gl.uniform1f(u.pixelAngle,2/(image.height*view.lens));
    const sun=view.sun && view.sun[2]>0 ? view.sun : null;
    gl.uniform2f(u.sunlight,sun?.[0] || 0,sun?.[1] || 0);
    const sy=Math.sin(view.yaw),cy=Math.cos(view.yaw),sp=Math.sin(view.pitch),cp=Math.cos(view.pitch);
    gl.uniform3f(u.rightAxis,cy,sy,0);
    gl.uniform3f(u.upAxis,-sy*sp,cy*sp,cp);
    gl.uniform3f(u.forwardAxis,-sy*cp,cy*cp,-sp);
    gl.uniform3f(u.eye,view.distance*cp*sy,-view.distance*cp*cy,
      view.distance*sp+view.focusHeight*view.exaggeration*.001);
    gl.uniform2f(u.meridian,Math.sin(view.lat*rad),Math.cos(view.lat*rad));
    gl.uniform2f(u.lens,view.lens*image.aspect,view.lens);
    gl.uniform1f(u.relief,view.exaggeration);
    gl.uniform1f(u.top,top);
    gl.uniform1f(u.rangeKm,style.range || 0);
    gl.uniform1f(u.strength,style.opacity*style.density);
    gl.uniform1f(u.light,light);
    gl.bindBuffer(gl.ARRAY_BUFFER,triangle);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.disableVertexAttribArray(position);
    gl.useProgram(main);
    gl.activeTexture(gl.TEXTURE0);
  }
  return {prepare,draw,clear,ready:()=>layers.length===3};
}
