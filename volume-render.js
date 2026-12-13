import { cloudSpace, cloudSpaceGLSL } from './volume-cloud-space.js?v=cloud-space-v14';
import { cloudCamera, transport, reprojectionGLSL } from './volume-reprojection.js?v=cloud-motion-v14';
import { cloudScheduler } from './volume-gpu.js?v=cloud-motion-v14';
import { gradientDirections } from './volume-clouds.js?v=cloud-quality-v13';
import { atHeight, clamp, earthRadius, freezingPolygon, KM_LAT, rainSource, traceWind } from './volume-data.js?v=ground-precipitation';

const windPulseSeconds = 600;

const vertex = `
attribute vec3 position, color;
attribute vec4 extra;
attribute float symbol;
attribute vec3 auxiliary;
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
  if (kind == 12. || kind == 13. || kind == 14.) {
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
precision highp sampler2D;
uniform sampler2D basemap, outerBasemap;
uniform vec4 outerUV;
varying vec2 uv;
uniform float kind, alpha, windPhase;
uniform vec2 innerCenter, innerExtent, profileSize, kmPerRadian, meridian, lens, clip;
uniform vec4 camera;
uniform float focusHeight, focusLatitude, atmosphereTop, cloudRange;
const float earthKm=${earthRadius.toFixed(7)};
varying vec2 localPoint;
varying vec3 ink;
varying float elapsed, glyph, distanceFade;
uniform sampler2D gradients, cloudAmount, overviewForm, overviewOptics, cloudWeather, overviewMotifs;
uniform vec4 amountUV, formUV, worldUV;
uniform vec2 amountSize, cloudTexel;
uniform float solarLight, cloudLight, cloudDetail;
uniform bool cloudPreview;
#ifdef CLOUD_MRT
uniform sampler2D priorityMap;
uniform int cloudPass;
#endif
uniform vec3 sun;

// All atlases share the same geographic grid and nonlinear height bins.
vec2 sliceUV(vec2 uv,float bin) {
  vec2 halfTexel=.5/profileSize;
  return (vec2(mod(bin,8.),floor(bin/8.))+clamp(uv,halfTexel,1.-halfTexel))/8.;
}
// C1 monotone Hermite interpolation across altitude. At an extremum the
// tangent is zero. A dry pair stays empty, including between wet layers.
vec4 tangent(vec4 left,vec4 right) {
  return (sign(left)+sign(right))*abs(left*right)/max(abs(left)+abs(right),vec4(.000001));
}
vec4 verticalProfile(vec4 prev,vec4 a,vec4 b,vec4 next,float t) {
  vec4 delta=b-a;
  return mix(a,b,t*t*(3.-2.*t))+t*(1.-t)*((1.-t)*tangent(a-prev,delta)-t*tangent(delta,next-b));
}
vec4 interpolateAtlas(sampler2D atlas,vec2 coord,float bin,float f) {
  return verticalProfile(texture2D(atlas,sliceUV(coord,max(0.,bin-1.))),
    texture2D(atlas,sliceUV(coord,bin)),texture2D(atlas,sliceUV(coord,min(63.,bin+1.))),
    texture2D(atlas,sliceUV(coord,min(63.,bin+2.))),f);
}
// Compact, overlapping gradient kernels in 3D. Hash the global simplex
// coordinates, never the forecast indices. Each contribution and its
// derivative vanish before a neighbour leaves the support. xyz stores
// the analytic gradient (scaled for lighting), w the scalar field.
vec4 impulse(vec3 key,vec3 v) {
  // Two coprime reductions keep all integer products exactly representable
  // in highp floats. The texture contains directions only, no spatial tile.
  vec3 a=floor(mod(key+.5,251.));
  vec3 b=floor(mod(key+.5,241.));
  vec2 hash=vec2(dot(a,a.yzx+vec3(37.,89.,113.)),
                 dot(b,b.zxy*vec3(1.,3.,7.)+vec3(151.,19.,71.)));
  vec3 g=texture2D(gradients,fract((hash+.5)/256.)).xyz*2.-1.;
  float t=max(0.,.5-dot(v,v)),t2=t*t;
  float f=dot(g,v);
  return 37.*t2*t*vec4(.17*(t*g-8.*f*v),t*f);
}
vec4 field3(vec3 p) {
  vec3 i=floor(p+dot(p,vec3(1./3.)));
  vec3 v=p-i+dot(i,vec3(1./6.));
  vec3 mask=vec3(step(v.y,v.x),step(v.z,v.y),1.-step(v.z,v.x));
  vec3 a=min(mask,1.-mask.zxy),b=max(mask,1.-mask.zxy);
  return impulse(i,v)+impulse(i+a,v-a+1./6.)+
         impulse(i+b,v-b+1./3.)+impulse(i+1.,v-.5);
}
${cloudSpaceGLSL}

// Stretch one irregular field along the supported wind axis. Blend
// neighbouring fixed frames so local changes of direction cannot tear
// the cloud field or superimpose two orthogonal sets of waves.
float filaments(vec2 p,float z,float sector) {
  float theta=mod(sector,12.)*.261799388;
  vec2 axis=vec2(cos(theta),sin(theta));
  vec2 q=vec2(dot(axis,p),dot(vec2(-axis.y,axis.x),p));
  vec4 stream=field3(vec3(q*vec2(.008,.048),z*.39));
  vec4 wisps=field3(vec3(q*vec2(.023,.21)+stream.yw*.22,z*1.34));
  return .81*stream.w+.45*wisps.w;
}
// Extinction per km and local illumination at a geographic position and
// altitude (km MSL). No eye, projection, pixel size, clock or range inputs.
vec2 shapedCloud(vec2 uv,vec2 amountCoord,float z) {
  vec4 fractions=texture2D(cloudAmount,amountCoord);
  float total=clamp(dot(fractions.rg,vec2(2.55)),0.,1.);
  if (total<=0.) return vec2(0.);
  float k=clamp(64.*(sqrt(.0784+2.88*max(0.,(z+.5)/24.5))-.28)/1.44-.5,0.,63.);
  float a=floor(k),f=fract(k);
  float space=cloudInterval(uv,a);
  if (space<.5) return vec2(0.);
  vec4 shape=cloudShape(uv,a,f,space);
  // Measure horizontal displacement in the same fixed coordinate system
  // throughout the forecast. Correct zonal wind for local meridian spacing.
  vec2 world=uv*worldUV.zw+worldUV.xy;
  float latitude=radians(36.+world.y/${KM_LAT.toFixed(7)});
  vec2 drift=shape.xy*.02;
  drift.x*=91./(${KM_LAT.toFixed(7)}*max(.1,cos(latitude)));
  vec2 source=uv-drift/worldUV.zw;
  float optics=cloudOpticalInterval(source,a,space);
  if (optics<.5) return vec2(0.);
  vec4 column=cloudColumn(source,a,f,optics);
  if (column.r<=.0001) return vec2(0.);
  vec4 bounds=cloudBounds(source,a,f,optics);
  if (bounds.a<.0001) return vec2(0.);
  vec4 air=clamp(cloudAir(source,a,f,optics)/bounds.a,0.,1.);
  // Interpolate the square root, then recover extinction. Keep the
  // weighted support at a cloud/clear boundary to avoid a hard contour.
  float mass=3.*column.r*column.r/bounds.a;
  float h=clamp(5.*column.b/bounds.a-2.,0.,1.);
  float skylight=clamp(column.g/bounds.a,0.,1.);
  float inv=bounds.g/bounds.a;
  float depth=.09/max(.003,inv*inv);
  float regime=clamp((255.*column.a/bounds.a-128.)/127.,-1.,1.);
  float sheet=smoothstep(.03,.84,-regime);
  float lift=air.r, wet=air.g, shear=air.b;
  float layerCover=clamp(bounds.r/bounds.a,0.,1.);
  float cover=min(total,layerCover);
  float organised=clamp((255.*bounds.b/bounds.a-128.)/127.,-1.,1.);
  float ice=max(air.a,max(0.,organised));
  float rolls=max(0.,-organised);
  vec4 motifs=cloudMap(source,0.);
  vec4 tower=cloudMap(source,1.);
  float level=(z+.5-12.*tower.r/max(tower.b,.001))/max(.01,24.*tower.g/max(tower.b,.001));
  float rooted=tower.b*smoothstep(-.05,.17,level)*(1.-smoothstep(.76,1.05,level));
  float focused=smoothstep(.035,.64,regime);
  float growth=clamp(max(focused,rooted)*(.1+.90*lift)*(.29+.71*wet)*(1.-.83*ice),0.,1.);
  // Broad wet shields tend to merge aloft. Protrusions are local to the
  // supported updraft, and fade into the spreading ice canopy.
  float canopy=smoothstep(.64,.98,h)*max(ice,tower.a);
  float deck=clamp(max(sheet,wet*cover*(1.-growth))+.52*canopy,0.,1.);

  // One spatial hierarchy. A synoptic moisture envelope carries broad
  // plumes, and the same plumes displace every finer scale. Changing
  // the weather varies amplitudes and alignment, never the noise origin.
  vec2 p=world-drift;
  mat2 m0=mat2(.78,.626,-.626,.78),m1=mat2(.52,-.854,.854,.52);
  mat2 m2=mat2(.946,.324,-.324,.946),m3=mat2(.363,.932,-.932,.363);
  vec4 belt=field3(vec3(m0*p*.0052,z*.061));
  vec4 cloudPatch=field3(vec3(m1*(p+11.*belt.yw)*.0145,z*.089));
  vec2 q=p+4.*cloudPatch.wx+3.*belt.xw;
  vec4 bank=field3(vec3(m2*q*.041,z*.157));
  vec4 plume=field3(vec3(m3*(q+bank.wy*1.45)*.107,z*.267+bank.x*.15));
  vec2 ragged=p+cloudPatch.wx*1.72+bank.wy*.64+plume.yw*.33;
  // Resolve the turnover of a lobe within a moist layer. Vary the
  // displacement in three dimensions before adding the smaller edges.
  float zeta=z+.254*plume.w+.091*bank.x+.082*plume.y;
  vec4 lobe=field3(vec3(m1*ragged*.205,zeta*1.66));
  ragged+=lobe.xz*.62+lobe.wy*.22;
  vec4 eddy=field3(vec3(m3*ragged*.484,zeta*3.32+lobe.w*.36));
  vec4 curl=field3(vec3(m0*(ragged+.26*eddy.xy)*.97,zeta*5.29+eddy.w*.26));
  vec4 edge=field3(vec3(m1*(ragged+.12*curl.wz)*2.38,zeta*8.18+curl.y*.19));
  float broken=(1.-deck)*(1.-ice)*(1.-smoothstep(.15,.85,cover));
  float activeLift=smoothstep(.035,.65,max(focused,rooted))*wet*(.24+.76*sqrt(lift))*(1.-ice);
  float deep=smoothstep(.7,5.,depth);
  float core=mix(plume.w,bank.w,.26+.38*deep);
  float activity=max(growth,.38*activeLift)*smoothstep(-.32,.29,core+.5*cloudPatch.w+.25*belt.w);
  float small=.57*curl.w+.43*edge.w;
  float clusters=.47*belt.w+.58*cloudPatch.w+.35*bank.w;
  float local=.73*core+.414*lobe.w+.184*eddy.w;
  float plumeWeight=smoothstep(-.24,.28,.68*cloudPatch.w+.38*belt.w+.57*bank.w);
  float textureValue=mix(clusters,local,.15+.44*activeLift+.29*broken+.14*plumeWeight);
  vec2 orient=shape.zw/(127.*bounds.a);
  float align=min(1.,length(orient));
  float stretch=align*clamp(.06+.52*shear+.91*ice+rolls+motifs.z,0.,1.);
  if (stretch>.005) {
    float sector=atan(orient.y,orient.x)*1.90985932;
    float j=floor(sector);
    vec2 flow=p+cloudPatch.xy*4.2+bank.zw*1.52+curl.xy*.46;
    float fibre=mix(filaments(flow,z,j),filaments(flow,z,j+1.),smoothstep(0.,1.,fract(sector)));
    if (motifs.w>.01 && ice>.15) {
      float across=mix(filaments(flow,z,j+6.),filaments(flow,z,j+7.),smoothstep(0.,1.,fract(sector)));
      fibre=mix(fibre,across,motifs.w*ice);
    }
    textureValue=mix(textureValue,.36*clusters+.78*fibre,stretch);
  }
  textureValue+=motifs.x*(.17-abs(core)*1.18)+motifs.y*.31*core;
  // Erosion is strongest in dry mixed air, not in a solid sheet.
  float erode=.08+.19*activity+.115*broken+.045*(1.-wet);
  float detail=.48*lobe.w+.6*eddy.w+.618*small;
  float frayed=broken*smoothstep(-.08,.24,local+.39*clusters);
  float veil=max(ice,deck*(1.-activeLift));
  float structure=textureValue+erode*detail*(1.-.64*veil);
  float contrast=.94+.62*activity+.23*(1.-cover)-.37*deck-.15*veil;
  float occupancy=cover+.15*(wet-.51)+deck*.024-.15*activeLift
    +contrast*(1.82*structure+.04*edge.w+frayed*(.166*small+.164*eddy.w+.20*lobe.w));
  float occupied=smoothstep(.225+.128*broken,.635-.077*broken,occupancy);
  if (occupied<=0.) return vec2(0.);

  // Keep the underside close to saturation. Let the moist interior reach
  // the top only in sustained cores. A connected deck spreads out aloft.
  float boil=.24+.31*broken+.28*activeLift+.21*plumeWeight;
  float fringe=smoothstep(.05,.62,activeLift+.36*broken+.15*plumeWeight);
  float billow=(.41*core+boil*(.49*lobe.w+.25*eddy.w+.19*small)+.064*fringe*edge.w)*(1.-.67*veil);
  float rise=clamp(.46+1.12*structure+1.14*billow+.23*activity,0.,1.);
  float relief=mix(.44,.12,deck)+.32*activeLift+.05*broken;
  float cap=rise*rise*(3.-2.*rise);
  float top=1.-relief*(1.-cap)-.048*fringe*(.55-edge.w);
  top+=.14*frayed*(curl.w+.75*edge.w);
  float height=5.*column.b/bounds.a-2.;
  float thin=1.-smoothstep(.19,1.28,depth);
  float base=smoothstep(-.085-.13*thin,.135,height+.082*detail);
  float crown=1.-smoothstep(top-.14,top+.04,height+(.022*edge.w+.023*curl.w+.025*eddy.w)*(1.-.5*veil));
  float cloud=occupied*mix(.025+.095*thin,1.,base)*crown;
  if (cloud<=0.) return vec2(0.);
  float body=cloud*(.59+.95*wet+2.3*activity)*max(.09,1.+1.41*structure);
  float condensate=smoothstep(.38,.89,wet)*(1.-ice)*(.3+.7*fringe);
  body*=1.+condensate*(.94+2.6*activity)*smoothstep(.15,.92,occupied);
  body*=1.+1.6*frayed*occupied*smoothstep(.11,.53,wet);
  float sigma=mass/max(.13,layerCover)*body*mix(.47+1.65*activity+.86*thin+.74*broken,.14,ice)
    *smoothstep(0.,.13,total);
  // Local optical slope under the sun, with overlying decks attenuating
  // the diffuse term. Slopes are evaluated in the physical, unstretched air.
  // The profile's vertical optical depth is a grid mean. A broken bank
  // shades its own base more strongly than this mean over clear air.
  float overburden=max(0.,top-height)*min(depth,2.6)*occupied;
  float self=(.20+.86*broken+.42*activeLift)*(1.-ice);
  float sky=pow(skylight,1./(.55+1.02*max(0.,sun.z)))*exp(-self*overburden);
  float rim=.39*dot(plume.xyz,vec3(m3*sun.xy,sun.z))+.49*dot(lobe.xyz,vec3(m1*sun.xy,sun.z))
    +.22*dot(eddy.xyz,vec3(m3*sun.xy,sun.z))+.085*dot(curl.xyz,vec3(m0*sun.xy,sun.z));
  float scatter=.395+.506*sky+.205*(h-.5)+.025*ice;
  float edgeLight=(1.-.73*deck)*(1.-.79*canopy)*(.48+.52*plumeWeight);
  scatter+=.236*structure+.081*billow+.045*small;
  scatter-=rim*(.30+.58*activeLift+.21*broken)*edgeLight;
  scatter+=fringe*edgeLight*(.152*small+.079*eddy.w);
  return vec2(sigma,clamp(scatter,.41,1.08));
}
// Sample sunward extinction from this same field in physical kilometres.
// The broad overhead light term covers the more distant layers.
float sunTransmission(vec2 styleUV,vec2 uv,float z,float latitude,float sigma) {
  vec2 offset=.46*sun.xy*vec2(cos(focusLatitude)/max(.1,cos(latitude)),1.);
  vec2 at=uv+offset*amountUV.zw;
  float tau=.21*sigma;
  if (all(greaterThanEqual(at,vec2(0.))) && all(lessThan(at,vec2(1.)))) {
    tau+=.88*shapedCloud(styleUV+offset*formUV.zw,at,z+.46*sun.z).x;
  }
  return exp(-.68*tau);
}

vec4 atmosphericRay(vec2 ndc,out vec4 distanceData) {
  distanceData=vec4(0.);
  float opticalDepth=0.;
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
  // A downward ray outside the map can still meet the lower shell.
  // Don't distribute its samples all the way to the far side of Earth.
  float floorDepth=.5*camera.w;
  float bottom=dot(eye,eye)+(eye.z+floorDepth)*2.*radius-floorDepth*floorDepth;
  if (b<0. && bottom>0. && b*b>=bottom)
    stop=min(stop,bottom/(-b+sqrt(max(0.,b*b-bottom))));
  float metric=length(vec3(ray.xy,ray.z/camera.w));
  // Optional near-cloud inspection in physical (unexaggerated) km.
  if (cloudRange>0.) stop=min(stop,cloudRange/metric);
  if (stop<=start) return vec4(0.);
  // Stop at the opaque scene. Stratify samples to suppress slice lines.
  // In a grazing view the far exit may be hundreds of km away.
  // Reserve close samples for the first few km at all height scales.
  float phase=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  float t0=start;
  float transmission=1.;
  vec3 light=vec3(0.);
  float daylight=mix(1.,.71+.29*sqrt(max(0.,sun.z)),solarLight)*cloudLight;
  // Express the sample budget in unstretched kilometres. Resolve nearby
  // boundaries first. Ease out over long, grazing paths without stepping
  // across the far end of the ray. A terrain hit clips the last interval.
  float minStep=cloudRange>0. && cloudRange<=5. ? .012 : .053;
  // Budget the whole visible interval before marching. A sharp increase
  // at a fixed range leaves sparse, noisy samples under distant clouds.
  float span=(stop-start)*metric;
  float growthRate=.008+.003*smoothstep(50.,230.,span)+.007*smoothstep(220.,1250.,span);
  // For the moving view, distribute fewer samples over the entire ray.
  // Keep the density field, physical path length and terrain clipping.
  float steps=cloudPreview ? 64. : 352.;
  for (int i=0;i<352;i++) {
    if (float(i)>=steps) break;
    float remaining=stop-t0;
    if (remaining<=0.) break;
    float s=(t0-start)*metric;
    float ideal=(minStep+growthRate*s)/metric;
    float share=remaining/(steps-float(i));
    float stepSize=min(remaining,mix(min(ideal,max(.14/metric,share)),share,smoothstep(301.,347.,float(i))));
    if (cloudPreview) {
      float bias=smoothstep(8.,100.,span)*(1.-smoothstep(0.,52.,float(i)));
      stepSize=share*(1.-.68*bias);
    }
    // Integrate short segments at their midpoints. Decouple errors in
    // long segments without randomising the same ray anew on each frame.
    float jitter=smoothstep(.22,1.85,stepSize*metric);
    float offset=jitter*(phase-.5)*(.78+.19*cos(2.4*float(i)));
    float t=t0+stepSize*(.5+offset);
    t0+=stepSize;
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
    vec4 cell=texture2D(cloudAmount,(floor(uv*amountSize)+.5)/amountSize);
    float vertical=dot(ray,normalize(vec3(v.xy,u)));
    // Altitude along a straight ray is convex. Its tangent bounds the
    // descent until the next lookup inside the atlas's padded footprint.
    float gap=z-25.5*cell.b;
    if (gap>.01) {
      // The empty-space bound is referenced to the actual lookup. Cap the
      // advance from the interval midpoint too, to avoid propagating jitter.
      t0=max(t0,min(t0-.5*stepSize+4.,t+gap*camera.w/max(.001,-vertical)));
      continue;
    }
    vec2 sampleValue=shapedCloud(styleUV,uv,z);
    if (sampleValue.x<=0.) continue;
    // Undo vertical exaggeration along the local radial direction only.
    // Horizontal paths must retain their full physical length at x10.
    float path=stepSize*sqrt(max(.000001,1.-vertical*vertical*(1.-1./(camera.w*camera.w))));
    float loss=1.-exp(-path*sampleValue.x*cloudDetail*alpha);
    vec3 albedo=sampleValue.y*vec3(.94,.965,1.);
    if (solarLight>.5 && sun.z>0. && sampleValue.x>.035) {
      float solar=cloudPreview ? exp(-.68*1.09*sampleValue.x)
        : sunTransmission(styleUV,uv,z,focusLatitude+d.y,sampleValue.x);
      float warm=smoothstep(.12,.6,sun.z);
      vec3 direct=mix(vec3(1.,.82,.63),vec3(1.,.986,.94),warm);
      vec3 diffuse=sampleValue.y*vec3(.616,.682,.768);
      vec3 lit=diffuse+direct*(.064+.401*solar)*(.17+.83*sampleValue.y);
      albedo=mix(albedo,lit,smoothstep(0.,.15,sun.z)*smoothstep(.035,.31,sampleValue.x));
    }
    opticalDepth+=transmission*loss*t;
    light+=transmission*loss*daylight*albedo;
    transmission*=1.-loss;
    if (transmission<.006) break;
  }
  if (transmission<.9999) {
    // Forward depth of the visible cloud, weighted by its contribution.
    float d=opticalDepth/((1.-transmission)*scale);
    float enc=clamp(log2(1.+d)/16.,0.,.99999)*255.;
    distanceData=vec4(floor(enc)/255.,fract(enc),1.,1.);
  }
  return vec4(light,1.-transmission);
}

vec4 resolveCloud(sampler2D colour,vec2 p,vec2 a) {
    // Resolve together in premultiplied colour and opacity. Interleaved
    // undersampling produces large local residuals *without* a consistent
    // slope. Preserve resolved gradients, including the edges of holes.
    vec2 b=vec2(a.x,-a.y);
    vec4 centre=.25*(texture2D(colour,p+a)+texture2D(colour,p-a)
      +texture2D(colour,p+b)+texture2D(colour,p-b));
    vec2 x=vec2(3.35*a.x,0.),y=vec2(0.,3.35*a.y);
    vec4 l=texture2D(colour,p-x),r=texture2D(colour,p+x);
    vec4 u=texture2D(colour,p+y),d=texture2D(colour,p-y);
    vec4 nw=texture2D(colour,p+y-x),ne=texture2D(colour,p+y+x);
    vec4 sw=texture2D(colour,p-y-x),se=texture2D(colour,p-y+x);
    vec4 sides=l+r+u+d, corners=nw+ne+sw+se;
    vec4 mean=(2.*sides+corners)/12.;
    vec4 gx=(r-l)*2.+ne+se-nw-sw, gy=(u-d)*2.+ne+nw-se-sw;
    float slope=length(vec4(gx.ga,gy.ga))*.125;
    vec2 residual=abs(centre.ga-mean.ga);
    vec2 roughness=abs((nw+se-ne-sw).ga)+abs((l+r-u-d).ga);
    float error=max(residual.x,residual.y)+.26*max(roughness.x,roughness.y);
    float grain=smoothstep(.009,.061,error)*(1.-smoothstep(.058,.295,slope));
    vec2 h=5.68*a, v=5.68*b;
    vec4 surround=.25*(texture2D(colour,p+h)+texture2D(colour,p-h)
      +texture2D(colour,p+v)+texture2D(colour,p-v));
    vec4 estimate=mix(mean,surround,.32*grain);
    return mix(centre,estimate,.14+.66*grain);
}

${reprojectionGLSL}

void main() {
  if (kind == 12.) {
#ifdef CLOUD_MRT
    if (cloudPass!=0) {
      bool retained=texelFetch(priorityMap,ivec2(gl_FragCoord.xy),0).r>.5;
      if (retained==(cloudPass==1)) { discard; return; }
    }
#endif
    vec4 distanceData;
    gl_FragColor=atmosphericRay(uv,distanceData);
#ifdef CLOUD_MRT
    cloudDistance=distanceData;
#endif
    return;
  }
  if (kind == 14.) {
    // Store the coverage decision once. Both passes use complementary
    // sets of rays, including at terrain silhouettes and cloud edges.
    float trust;
    vec2 p=uv*.5+.5;
    gl_FragColor=transportCloud(p,texture2D(basemap,p),trust);
#ifdef CLOUD_MRT
    cloudDistance=vec4(step(0.,trust));
#endif
    return;
  }
  if (kind == 13.) {
    vec2 p=uv*.5+.5;
    if (!cloudPreview) gl_FragColor=resolveCloud(basemap,p,cloudTexel);
    else {
      vec4 fresh=texture2D(basemap,p);
      float trust;
      gl_FragColor=reuseCloud ? transportCloud(p,fresh,trust) : fresh;
    }
    return;
  }
  float a = alpha;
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
  // At high pixel density the canvas already supersamples the CSS viewport.
  const options = {alpha:false, antialias:(devicePixelRatio || 1) < 2};
  const gl = canvas.getContext('webgl2',options)
    ?? canvas.getContext('webgl',options)
    ?? (options.antialias && canvas.getContext('webgl',{alpha:false,antialias:false}));
  if (!gl || gl.isContextLost()) return null;
  function link(mrt) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
      const shader = gl.createShader(type);
      // The second attachment records optical depth in the very same march.
      // WebGL 1 still supports exact reprojection around a stationary eye.
      const header=type===gl.VERTEX_SHADER
        ? '#define attribute in\n#define varying out\n'
        : '#define varying in\n#define texture2D texture\n#define CLOUD_MRT\n'
          +'layout(location=0) out highp vec4 resultColour;\nlayout(location=1) out highp vec4 cloudDistance;\n';
      gl.shaderSource(shader,mrt ? '#version 300 es\n'+header+source.replaceAll('gl_FragColor','resultColour') : source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        gl.deleteProgram(program);
        return null;
      }
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }
  let mrt=typeof gl.drawBuffers==='function';
  let program=link(mrt);
  if (!program && mrt && !gl.isContextLost()) {
    mrt=false;
    program=link(false);
  }
  if (!program) return null;
  gl.useProgram(program);
  const attrs = ['position','color','extra','symbol','auxiliary'].map(k => gl.getAttribLocation(program,k));
  const uniforms = Object.fromEntries(['camera','originDelta','radiansPerKm','meridian','innerCenter','innerExtent','clip','lens','kind','clock','windPhase','pixels','alpha','extent','basemap','outerBasemap','outerUV','sun','solarLight','focusHeight','worldUV','cloudLight','cloudDetail','gradients','cloudAmount','overviewForm','overviewOptics','cloudWeather','overviewMotifs','amountUV','amountSize','cloudTexel','formUV','profileSize','kmPerRadian','focusLatitude','atmosphereTop','cloudRange','cloudPreview','reuseCloud','oldAxes','oldEye','oldLens','oldTexel','travel','orbit','cloudPass','priorityMap']
    .map(k => [k,gl.getUniformLocation(program,k)]));
  let directionsTexture;
  function bindGradients() {
    gl.activeTexture(gl.TEXTURE2);
    if (!directionsTexture) {
      const {pixels,size}=gradientDirections();
      directionsTexture=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,directionsTexture);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,size,size,0,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    } else gl.bindTexture(gl.TEXTURE_2D,directionsTexture);
    gl.uniform1i(uniforms.gradients,2);
    gl.activeTexture(gl.TEXTURE0);
  }
  let currentOverview,profileTexture;
  const atmosphereTextures=[];
  function bindOverview(overview) {
    if (overview===currentOverview) return;
    currentOverview=overview;
    while (atmosphereTextures.length) gl.deleteTexture(atmosphereTextures.pop());
    profileTexture=null;
    if (!overview) return;
    const {grid,styleGrid}=overview;
    const space=cloudSpace(overview);
    const atlas=[0,0,0,0,styleGrid[4]*8,styleGrid[5]*8];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
    for (const [unit,name,format,dims,pixels] of [
      [0,'basemap',gl.RGBA,atlas,overview.volume],
      [3,'cloudAmount',gl.RGBA,grid,overview.amount],
      [4,'overviewForm',gl.RGBA,atlas,overview.shape],
      [5,'overviewOptics',gl.RGBA,atlas,overview.bounds],
      [6,'cloudWeather',gl.RGBA,atlas,overview.weather],
      [7,'overviewMotifs',gl.RGBA,[0,0,0,0,space.width,space.height],space.pixels],
    ]) {
      const texture=gl.createTexture(); atmosphereTextures.push(texture);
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
    const [west,south,dx,dy,nx,ny]=styleGrid;
    gl.uniform4f(uniforms.worldUV,(west-.5*dx-135)*91,(south-.5*dy-36)*KM_LAT,dx*nx*91,dy*ny*KM_LAT);
    gl.uniform2f(uniforms.amountSize,grid[4],grid[5]);
    gl.uniform2f(uniforms.profileSize,styleGrid[4],styleGrid[5]);
  }
  function geographicUV(uniform,g,[west,south,dx,dy,nx,ny]) {
    gl.uniform4f(uniform,((g.lon-west)/dx+.5)/nx,((g.lat-south)/dy+.5)/ny,
      1/(g.kx*dx*nx),1/(KM_LAT*dy*ny));
  }
  const textures = new Map();
  const anisotropy=gl.getExtension('EXT_texture_filter_anisotropic');
  const maxAnisotropy=anisotropy && Math.min(8,gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT));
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
      if (anisotropy) gl.texParameterf(gl.TEXTURE_2D,anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,maxAnisotropy);
    }
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  const buffers = new Map();
  function disposeBatch(batch) {
    gl.deleteBuffer(batch.buffer);
  }
  // Cache cloud radiance independently of the animated wind overlay. The two
  // offscreen images hold the opaque scene distance and premultiplied cloud.
  const screenTriangle=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,screenTriangle);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
  let previewTarget, detailTarget, cloudView, anchor, bridge, terrainRevision=0;
  const scheduler=cloudScheduler(gl);
  const {previewBudget,detailBudget}=scheduler;
  const repairBudget={pixels:65536,fast:0};
  function disposeTarget(target) {
    if (!target) return;
    gl.deleteTexture(target.range); gl.deleteTexture(target.cloud);
    if (target.optical) gl.deleteTexture(target.optical);
    if (target.priority) gl.deleteTexture(target.priority);
    gl.deleteRenderbuffer(target.depth); gl.deleteFramebuffer(target.frame);
  }
  function cloudTarget(target,width,height) {
    if (target?.width===width && target.height===height) return target;
    disposeTarget(target);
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
    return {
      width,height,range:image(gl.NEAREST),cloud:image(gl.LINEAR),frame:gl.createFramebuffer(),depth,
      optical:mrt ? image(gl.LINEAR) : null,
      mask() {
        if (this.priority) return this.priority;
        this.priority=gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D,this.priority);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.R8,width,height);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
        return this.priority;
      }
    };
  }
  function scaledTarget(target,width,height,budget) {
    const scale=Math.min(1,Math.sqrt(budget/(width*height)));
    return cloudTarget(target,Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale)));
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
    cloudView=null;
    if (bridge && !bridge.ready) {
      disposeTarget(bridge.image);
      bridge=null;
    }
    if (close) {
      canvas.width=canvas.height=1;
      disposeTarget(previewTarget);
      disposeTarget(detailTarget);
      disposeTarget(anchor?.image);
      disposeTarget(bridge?.image);
      previewTarget=detailTarget=anchor=bridge=null;
      scheduler.reset();
      Object.assign(repairBudget,{pixels:65536,fast:0});
      if (directionsTexture) gl.deleteTexture(directionsTexture);
      directionsTexture=null;
    }
    if (close) bindOverview(null);
    for (const batch of buffers.values()) disposeBatch(batch);
    buffers.clear();
    for (const texture of textures.values()) gl.deleteTexture(texture);
    textures.clear();
  }
  function upload(layer, vertices, mode, band=0) {
    if (layer==='terrain' || layer==='buildings') terrainRevision++;
    const name=band+'/'+layer;
    const stride=layer==='windMotion' ? 12 : 11;
    if (buffers.has(name)) disposeBatch(buffers.get(name));
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,vertices instanceof Float32Array ? vertices : new Float32Array(vertices),gl.STATIC_DRAW);
    const batch={buffer,stride,count:vertices.length/stride,mode:gl[mode]};
    buffers.set(name,batch);
  }
  function render(view, grid, layers, clock, bands, windClock, lineClock, overview) {
    if (scheduler.busy()) return true;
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
    const cloudRange=layers.clouds.range || 0;
    gl.uniform1f(uniforms.cloudRange,cloudRange);
    if (layers.clouds.on) {
      bindGradients();
      gl.uniform1f(uniforms.cloudDetail,layers.clouds.density);
    }
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    const rad=Math.PI/180;
    function projection(v) {
      gl.uniform3fv(uniforms.sun,v.sun ?? [0,0,1]);
      gl.uniform1f(uniforms.solarLight,v.sun ? 1 : 0);
      gl.uniform1f(uniforms.focusHeight,v.focusHeight);
      gl.uniform4f(uniforms.camera,v.yaw,v.pitch,v.radius,v.exaggeration);
      gl.uniform2f(uniforms.meridian,Math.sin(v.lat*rad),Math.cos(v.lat*rad));
      gl.uniform2f(uniforms.lens,v.lens*height/width,v.lens);
      gl.uniform2f(uniforms.clip,v.distance,v.near);
    }
    projection(view);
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
    function composite(image,warp,kind) {
      // The resolve pass borrows three atlas units, keeping the WebGL 1
      // eight-sampler limit. Restore them before tracing the next strip.
      if (warp) {
        const source=warp.source;
        gl.uniformMatrix3fv(uniforms.oldAxes,false,warp.rotation);
        gl.uniform3fv(uniforms.oldEye,warp.translation);
        gl.uniform2fv(uniforms.oldLens,source.camera.lens);
        gl.uniform2f(uniforms.oldTexel,.43/source.image.width,.43/source.image.height);
        gl.uniform1f(uniforms.travel,warp.travel);
        gl.uniform1f(uniforms.orbit,view.distance);
        for (const [unit,texture] of [[1,image.range],[3,image.optical || image.range],
          [4,source.image.cloud],[5,source.image.optical || source.image.range]]) {
          gl.activeTexture(gl.TEXTURE0+unit);
          gl.bindTexture(gl.TEXTURE_2D,texture);
        }
      }
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,image.cloud);
      gl.uniform2f(uniforms.cloudTexel,.43/image.width,.43/image.height);
      drawScreen(kind);
      if (warp) {
        for (let unit=3;unit<=5;unit++) {
          gl.activeTexture(gl.TEXTURE0+unit);
          gl.bindTexture(gl.TEXTURE_2D,atmosphereTextures[unit-2]);
        }
        gl.activeTexture(gl.TEXTURE0);
      }
    }
    function traceClouds(image,preview,row,rows,snapshot=cloudView) {
      const phase=preview ? null : cloudView.phase;
      gl.bindFramebuffer(gl.FRAMEBUFFER,image.frame);
      gl.viewport(0,0,image.width,image.height);
      gl.disable(gl.BLEND);
      if (row===0 && phase!==2) {
        if (mrt) gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,image.depth);
        gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,image.range,0);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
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
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,null);
        if (phase===1) {
          gl.disable(gl.DEPTH_TEST);
          gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT1,gl.TEXTURE_2D,image.mask(),0);
          gl.drawBuffers([gl.COLOR_ATTACHMENT0,gl.COLOR_ATTACHMENT1]);
          composite(previewTarget,cloudView.warp,14);
        }
        if (mrt) {
          gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT1,gl.TEXTURE_2D,image.optical,0);
          gl.drawBuffers([gl.COLOR_ATTACHMENT0,gl.COLOR_ATTACHMENT1]);
        }
      }
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D,image.range);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,profileTexture);
      gl.uniform1i(uniforms.basemap,0); gl.uniform1i(uniforms.outerBasemap,1);
      const pose=snapshot.pose || view;
      if (pose!==view) projection(pose);
      const g={lon:pose.lon,lat:pose.lat,kx:KM_LAT*Math.cos(pose.lat*rad)};
      geographicUV(uniforms.amountUV,g,overview.grid);
      geographicUV(uniforms.formUV,g,overview.styleGrid);
      gl.uniform2f(uniforms.kmPerRadian,g.kx/rad,KM_LAT/rad);
      gl.uniform1f(uniforms.focusLatitude,g.lat*rad);
      gl.uniform1f(uniforms.atmosphereTop,Math.min(24,overview.volumeTop/1000+.65));
      gl.uniform1i(uniforms.cloudPreview,preview);
      gl.uniform3fv(uniforms.sun,snapshot.sun);
      gl.uniform1f(uniforms.cloudLight,snapshot.light);
      gl.depthMask(false);
      gl.disable(gl.DEPTH_TEST);
      if (mrt) {
        gl.uniform1i(uniforms.cloudPass,phase || 0);
        if (phase) {
          gl.activeTexture(gl.TEXTURE8);
          gl.bindTexture(gl.TEXTURE_2D,image.priority);
          gl.uniform1i(uniforms.priorityMap,8);
          gl.activeTexture(gl.TEXTURE0);
        }
      }
      // Keep the full viewport and fragment coordinates for every strip.
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0,row,image.width,rows);
      scheduler.begin(preview ? previewBudget : phase===1 ? repairBudget : detailBudget,image.width*rows);
      drawScreen(12,layers.clouds.opacity);
      scheduler.end();
      if (pose!==view) projection(view);
      if (phase) {
        gl.activeTexture(gl.TEXTURE8);
        gl.bindTexture(gl.TEXTURE_2D,null);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      gl.viewport(0,0,width,height);
    }
    let refiningClouds=false;
    function drawAtmosphere() {
      const w=Math.max(1,canvas.clientWidth), h=Math.max(1,canvas.clientHeight);
      const sun=view.sun ?? [0,0,1];
      const light=view.sun ? .48+.52*daylight : 1;
      const style=[view.exaggeration,layers.clouds.density,layers.clouds.opacity,cloudRange,Boolean(view.sun)].join('/');
      const key=[terrainRevision,w,h,width,height,view.lon,view.lat,view.pitch,view.yaw,
        view.focusHeight,view.distance,view.near,view.lens,style].join('/');
      const now=performance.now();
      const stale=frame=>frame.field!==overview || frame.style!==style ||
        sun.some((v,i)=>Math.abs(v-frame.sun[i])>.004);
      if (cloudView?.key!==key || cloudView.field!==overview) {
        const camera=cloudCamera(view,width,height);
        cloudView={key,style,field:overview,changed:now,row:0,complete:false,sun,light,camera};
        // A return to the original pose needs no new integration at all.
        if (anchor?.key===key && !stale(anchor)) cloudView.complete=true;
        else {
          for (const source of [anchor,bridge?.ready && bridge]) {
            if (source?.field!==overview || source.style!==style ||
                sun.some((v,i)=>Math.abs(v-source.sun[i])>.08)) continue;
            const warp=transport(source.camera,camera);
            if (warp && (mrt || warp.travel<.0001)) {
              cloudView.warp={...warp,source};
              break;
            }
          }
          if (mrt && cloudView.warp && (cloudView.warp.travel<.0001 ||
              cloudView.warp.travel<.28*view.distance)) cloudView.phase=1;
          const guidePixels=cloudView.warp ? previewBudget.pixels : Math.max(24000,previewBudget.pixels);
          previewTarget=scaledTarget(previewTarget,w,h,guidePixels);
          traceClouds(previewTarget,true,0,previewTarget.height);
        }
      } else if (cloudView.complete && stale(cloudView)) {
        // Keep the previous image visible until relighting has finished.
        cloudView={...cloudView,complete:false,relight:true,phase:0,row:0,sun,light};
      }
      // A jump to a different part of the sky has no matching rays.
      // Build one independent reference over several frames, even during
      // continuous turns. Its terrain range and projection stay fixed.
      const moving=now-cloudView.changed<32;
      if (!cloudView.complete && !cloudView.warp && !cloudView.relight && w*h>80000) {
        if (bridge?.field!==overview || bridge.style!==style || bridge.w!==w || bridge.h!==h ||
            (bridge.ready && bridge.key!==key)) {
          const image=scaledTarget(bridge?.image,w,h,Math.min(300000,w*h*.42));
          bridge={...cloudView,w,h,image,pose:{...view},row:0};
        }
        if (!bridge.ready) {
          const image=bridge.image;
          const budget=previewBudget.pixels*(moving ? .45 : 1.);
          const rows=Math.min(image.height-bridge.row,Math.max(1,Math.floor(budget/image.width)));
          traceClouds(image,true,bridge.row,rows,bridge);
          bridge.row+=rows;
          if (bridge.row===image.height) {
            bridge.ready=true;
            if (bridge.key!==key) {
              const warp=transport(bridge.camera,cloudView.camera);
              if (warp && (mrt || warp.travel<.0001)) cloudView.warp={...warp,source:bridge};
            }
          }
        }
      } else if (bridge && cloudView.warp?.source!==bridge) {
        disposeTarget(bridge.image);
        bridge=null;
      }
      if (!cloudView.complete && !moving && (cloudView.warp || !bridge || bridge.ready)) {
        detailTarget=cloudTarget(detailTarget,w,h);
        const budget=cloudView.phase===1 ? repairBudget : detailBudget;
        const rows=Math.min(h-cloudView.row,Math.max(1,Math.floor(budget.pixels/w)));
        traceClouds(detailTarget,false,cloudView.row,rows);
        cloudView.row+=rows;
        if (cloudView.row===h && cloudView.phase===1) {
          // The entire image is now current, with the newly exposed
          // pixels integrated at full precision. Finish the other rays
          // without feeding projected colour into a later camera move.
          cloudView.row=0;
          cloudView.phase=2;
        } else if (cloudView.row===h) {
          cloudView.complete=true;
          cloudView.warp=null;
          const previous=anchor?.image;
          anchor={key,style,field:overview,sun:cloudView.sun,camera:cloudView.camera,image:detailTarget};
          detailTarget=previous;
        }
      }
      refiningClouds=!cloudView.complete;
      const repaired=cloudView.phase===2 && !cloudView.complete;
      const resolved=cloudView.complete || cloudView.relight || repaired;
      const initial=bridge?.ready && bridge.key===key && !cloudView.warp;
      const image=repaired ? detailTarget : resolved ? anchor.image : initial ? bridge.image : previewTarget;
      const warp=!resolved && cloudView.warp;
      gl.uniform1i(uniforms.cloudPreview,!resolved);
      gl.uniform1i(uniforms.reuseCloud,Boolean(warp));
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      composite(image,warp,13);
      gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.DEPTH_TEST);
    }
    for (const layer of ['freezing','wet','clouds','wind','windMotion','rain']) {
      const style=layers[layer==='windMotion' ? 'wind' : layer];
      if (!style?.on || (layer==='windMotion' && !style.markers)) continue;
      if (layer==='clouds') {
        if (style.opacity>0 && overview?.volumeTop>0) drawAtmosphere();
        continue;
      }
      gl.uniform1f(uniforms.clock,layer==='windMotion' ? windClock : clock);
      for (let i=bands.length-1;i>=0;i--) {
        if (!bands[i].weather) continue;
        selectBand(bands[i]);
        if (layer==='wind') draw(layer,1,style.opacity);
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
    return refiningClouds;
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

// Keep whole trajectories (including their markers) when limiting CPU work.
// Adjacent segments of the same trajectory share their endpoint time.
const canvasTracks = new WeakMap();
function windTracks(lines, density) {
  if (canvasTracks.has(lines)) return canvasTracks.get(lines);
  const ranges = [];
  const stride = Math.max(1, Math.ceil(lines.length / (22 * 5000 * density)));
  let track = 0;
  for (let start = 0; start < lines.length;) {
    let end = start + 22;
    while (end < lines.length && lines[end + 6] === lines[end - 5]) end += 22;
    if (track++ % stride === 0) ranges.push([start, end]);
    start = end;
  }
  canvasTracks.set(lines, ranges);
  return ranges;
}

export function drawCanvasWeather(ctx, bands, layers, buffers, project, clock, windClock, lineClock) {
  const {wind, rain} = layers;
  const fract = value => value - Math.floor(value);
  const channel = value => Math.round(value * 15) * 17;
  const dot = (p, radius) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, 2 * Math.PI);
    ctx.fill();
  };
  ctx.save();
  ctx.lineWidth = 1.25;
  ctx.lineCap = 'round';
  for (const band of bands) {
    if (!band.weather) continue;
    const prefix = band.index + '/';
    const lines = buffers.get(prefix + 'wind');
    if (wind.on && wind.opacity && lines?.length) {
      const motion = wind.markers && buffers.get(prefix + 'windMotion');
      const phase = lineClock / windPulseSeconds;
      const paths = new Map();
      ctx.globalAlpha = wind.opacity;
      for (const [start, end] of windTracks(lines, wind.density)) {
        let a = project(band, lines[start], lines[start + 1], lines[start + 2]);
        for (let i = start; i < end; i += 22) {
          const b = project(band, lines[i + 11], lines[i + 12], lines[i + 13]);
          if (a && b) {
            const t = fract((lines[i + 6] + lines[i + 17]) * .5 - phase);
            const highlight = Math.max(0, Math.min((t - .04) / .36, (.55 - t) / .15));
            const pulse = lineClock === null ? 1 : Math.round(3 * highlight) / 3;
            // Batch similar colours so a single stroke covers many segments.
            const color = `rgba(${channel(lines[i + 3])},${channel(lines[i + 4])},${channel(lines[i + 5])},${.35 + .65 * pulse})`;
            if (!paths.has(color)) paths.set(color, new Path2D());
            const path = paths.get(color);
            path.moveTo(a.x, a.y);
            path.lineTo(b.x, b.y);
          }
          a = b;
          if (!motion?.length) continue;
          const j = i / 22 * 12;
          const f = fract(windClock * motion[j + 11] - motion[j + 9]) / motion[j + 10];
          if (f >= 1) continue;
          const p = project(band, motion[j] + f * motion[j + 6],
            motion[j + 1] + f * motion[j + 7], motion[j + 2] + f * motion[j + 8]);
          if (!p) continue;
          const vertical = motion[j + 3] * (1 - f) + motion[j + 4] * f;
          ctx.fillStyle = motion[j + 5] ? '#e6f0ff' : vertical > .01 ? '#ff6352' : vertical < -.01 ? '#4899ff' : '#54df86';
          dot(p, 2);
        }
      }
      for (const [color, path] of paths) {
        ctx.strokeStyle = color;
        ctx.stroke(path);
      }
    }
    const drops = buffers.get(prefix + 'rain');
    if (rain.on && rain.opacity && drops?.length) {
      ctx.globalAlpha = rain.opacity;
      const sample = 2500 * rain.density * 11 / drops.length;
      for (let i = 0; i < drops.length; i += 11) {
        const seed = drops[i + 2];
        // Sample independently of drop height; all phases share this seed.
        if (fract(seed * 997) > sample) continue;
        const height = drops[i + 7] - drops[i + 6];
        const f = fract(seed - clock * 160 / Math.max(100, height));
        if (f < drops[i + 8] || f >= drops[i + 9]) continue;
        const p = project(band, drops[i], drops[i + 1], drops[i + 6] + height * f);
        if (!p) continue;
        const phase = drops[i + 10];
        ctx.fillStyle = rain.colors[phase - 1];
        if (phase === 1 || phase === 4 || phase === 5) ctx.fillRect(p.x - 1, p.y - 4, 2, 8);
        else dot(p, 2.5);
      }
    }
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffdc78';
  ctx.strokeStyle = '#0f1721';
  for (const band of bands) {
    const sites = buffers.get(band.index + '/amedas');
    for (let i = 0; i < sites?.length; i += 11) {
      const p = project(band, sites[i], sites[i + 1], sites[i + 2]);
      if (!p) continue;
      dot(p, 3);
      ctx.stroke();
    }
  }
  const probe = buffers.get('0/probe');
  ctx.strokeStyle = '#ffd68a';
  ctx.beginPath();
  for (let i = 0; i < probe?.length; i += 22) {
    const a = project(bands[0], probe[i], probe[i + 1], probe[i + 2]);
    const b = project(bands[0], probe[i + 11], probe[i + 12], probe[i + 13]);
    if (!a || !b) continue;
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  ctx.stroke();
  ctx.restore();
}
