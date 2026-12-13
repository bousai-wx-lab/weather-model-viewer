import { earthRadius } from './volume-data.js?v=ground-precipitation';

// Keep the numerically sensitive subtraction of the two earth-centred eye
// positions in double precision. Shader inputs are in the old camera frame.
export function cloudCamera(v,width,height) {
  const lon=v.lon*Math.PI/180, lat=v.lat*Math.PI/180;
  const east=[-Math.sin(lon),Math.cos(lon),0];
  const north=[-Math.sin(lat)*Math.cos(lon),-Math.sin(lat)*Math.sin(lon),Math.cos(lat)];
  const radial=[Math.cos(lat)*Math.cos(lon),Math.cos(lat)*Math.sin(lon),Math.sin(lat)];
  const add=(a,x,b,y)=>a.map((n,i)=>n*x+b[i]*y);
  const right=add(east,Math.cos(v.yaw),north,Math.sin(v.yaw));
  const ahead=add(north,Math.cos(v.yaw),east,-Math.sin(v.yaw));
  const up=add(ahead,Math.sin(v.pitch),radial,Math.cos(v.pitch));
  const forward=add(ahead,Math.cos(v.pitch),radial,-Math.sin(v.pitch));
  const eye=add(radial,earthRadius+v.focusHeight*v.exaggeration*.001,forward,-v.distance);
  return {eye,axes:[right,up,forward],lens:[v.lens*height/width,v.lens],distance:v.distance};
}

export function transport(from,to) {
  const rotate=vec=>from.axes.map(axis=>axis.reduce((s,v,i)=>s+v*vec[i],0));
  const translation=rotate(to.eye.map((v,i)=>v-from.eye[i]));
  const rotation=to.axes.flatMap(rotate);
  const travel=Math.hypot(...translation);
  if (rotation[8]<.45 || travel>Math.max(45,from.distance*.72)) return null;
  return {translation,rotation,travel};
}

// Disocclusions always come from the current view. Never feed a resampled
// result back into the cache. A look around a fixed eye is a pure rotation.
// For translation start with the new cloud depth and refine the inverse
// projection with optical depths from the unmodified source rays.
export const reprojectionGLSL=`
uniform bool reuseCloud;
uniform mat3 oldAxes;
uniform vec3 oldEye;
uniform vec2 oldLens, oldTexel;
uniform float travel, orbit;

float readCloudDepth(sampler2D depths,vec2 p) {
  vec3 v=texture2D(depths,p).rgb;
  return v.b<.12 ? 0. : exp2(16.*dot(v.rg,vec2(1.,1./255.))/v.b)-1.;
}
vec4 transportCloud(vec2 p,vec4 fresh,out float trust) {
  trust=-1.;
  vec3 ray=oldAxes*vec3((2.*p-1.)/lens,1.);
  if (ray.z<.05) return fresh;
  vec2 q=.5+.5*oldLens*ray.xy/ray.z;
  float confidence=1.;
  float z=0.;
  if (travel>.0001) {
    float distanceNow=readCloudDepth(cloudAmount,p);
    z=distanceNow>0. ? distanceNow : orbit;
    if (z<=.001) return fresh;
    float depth=oldEye.z+ray.z*z;
    if (depth<=.001) return fresh;
    vec2 shift=.5*oldLens*(oldEye.xy-oldEye.z*ray.xy/ray.z);
    vec2 base=q;
    q+=shift/depth;
    for (int i=0;i<2;i++) {
      float d=readCloudDepth(overviewOptics,q);
      if (d<=.001 || d<=oldEye.z) break;
      vec2 adjusted=base+shift/d;
      if (i==1) confidence*=1.-smoothstep(1.5,8.,length((adjusted-q)*(.43/oldTexel)));
      q=adjusted;
      z=(d-oldEye.z)/ray.z;
    }
    confidence*=1.-smoothstep(.28,.66,travel/max(.001,z));
  }
  if (any(lessThan(q,vec2(0.))) || any(greaterThan(q,vec2(1.)))) return fresh;
  vec4 old=kind==14. ? texture2D(overviewForm,q) : resolveCloud(overviewForm,q,oldTexel);
  if (travel>.0001) {
    vec4 ground=texture2D(outerBasemap,p);
    if (old.a>.01 && ground.a>.5 && z>exp2(16.*dot(ground.rg,vec2(1.,1./255.)))-.999)
      confidence=0.;
    confidence*=1.-smoothstep(.26,.69,abs(fresh.a-old.a));
  }
  trust=confidence;
  return mix(fresh,old,confidence);
}
`;
