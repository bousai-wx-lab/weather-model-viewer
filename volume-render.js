import { cloudLobeTexture, cloudShader, cloudStride } from './volume-clouds.js?v=cloud-angle-v6';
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
uniform float focusHeight, focusLatitude, atmosphereTop, pixelAngle, cloudRange;
const float earthKm=${earthRadius.toFixed(7)};
varying vec2 localPoint;
varying vec3 ink;
varying float elapsed, glyph, distanceFade;
${cloudShader}
// Aligned atlases. Units 4 and 5 hold the shape and layer limits
// during this pass only, keeping the WebGL 1 sampler budget at eight.
vec2 sliceUV(vec2 uv,float bin) {
  vec2 halfTexel=.5/profileSize;
  return (vec2(mod(bin,8.),floor(bin/8.))+clamp(uv,halfTexel,1.-halfTexel))/8.;
}
vec4 altitudeSlice(vec2 coord,float bin,float z,vec4 bounds) {
  vec4 v=texture2D(basemap,coord);
  float thickness=24.5*(.28/64.+.72*(2.*bin+1.)/(64.*64.));
  float centre=24.5*(.28+.72*bin/64.)*bin/64.-.5+.5*thickness;
  float inv=bounds.g/max(.001,bounds.a);
  inv=inv*inv/.09;
  float h=5.*v.b+((z-centre)*inv-2.)*bounds.a;
  return vec4(dot(v.rg,vec2(256.,1.))/(257.*thickness),h,v.a,inv*bounds.a);
}
float lobeSlice(vec2 xy,float k) {
  vec2 tile=vec2(mod(k,8.),floor(k/8.));
  return texture2D(cloudPattern,(32.*tile+xy)/256.,-12.).g;
}
float billow(vec3 p) {
  vec3 uvw=mod(p*6.,30.);
  float k=floor(uvw.z);
  return mix(lobeSlice(uvw.xy+1.5,k),lobeSlice(uvw.xy+1.5,mod(k+1.,30.)),fract(uvw.z));
}

// Each convective element has a feeding stem, a terminal thermal and
// smaller overlapping side lobes. Compute signed distances in physical
// space. Their union changes the silhouette, not just its lighting.
float thermal(vec3 v,vec3 centre,vec3 radii) {
  return (1.-length((v-centre)/radii))*min(radii.x,radii.z);
}
float towerMask(vec2 p,float t,float depth,float size,float cover,float bubble,
                float buds,float fray,float softness,out float edge) {
  // Use the closest of four independently offset roots. Every camera
  // sees the same sites. Their number is independent of the MSM grid.
  float spacing=1.86*size;
  vec2 loc=mat2(.8,-.6,.6,.8)*p/spacing;
  vec2 warp=vec2(texture2D(cloudPattern,loc*.054+.33,-8.).a,texture2D(cloudPattern,loc*.048+.76,-8.).a);
  loc+=1.25*(warp-.5);
  vec2 cell=floor(loc),d=fract(loc),radial=vec2(0.);
  float best=4.,second=4.;
  vec3 seed=vec3(0.);
  vec2 site=vec2(0.);
  for(int i=0;i<4;i++) {
    vec2 corner=vec2(mod(float(i),2.),floor(float(i)*.5));
    vec2 key=(cell+corner)*vec2(.193,.377);
    vec3 v=texture2D(cloudPattern,key+.443,-8.).arb;
    vec2 centre=corner+.86*(fract(v.xy*vec2(8.23,5.71)+v.z)-.5);
    vec2 offset=d-centre;
    float r2=dot(offset,offset);
    if(r2<best) {
      second=best;best=r2;radial=offset*spacing;seed=v;site=cell+corner;
    } else second=min(second,r2);
  }
  float angle=6.283185*fract(3.57*seed.x+1.23*seed.y);
  radial=mat2(cos(angle),-sin(angle),sin(angle),cos(angle))*radial;
  // Nearby roots share a larger moist patch but differ in maturity.
  float cluster=texture2D(cloudPattern,site*.013+.47,-8.).a;
  float growth=clamp(.69+1.82*(seed.x-.5)+.58*(seed.y-.67)+1.15*(cluster-.5),.28,1.);
  growth=mix(growth,.55+.45*growth,smoothstep(3.,7.,depth));
  float r=size*clamp(.17+.29*seed.z+.18*cover+.048*depth/size,.22,.59);
  r*=.55+.39*growth+.28*cluster;
  float tall=depth*growth;
  vec3 v=vec3(radial,t*depth);
  // A rounded head with several younger, protruding bubbles. The stem
  // remains attached well into the head while the sides can indent.
  float cap=min(.88*r,.26*tall);
  float neck=tall-1.12*cap;
  // The youngest domes need not reach the same height on both sides.
  float stage=fract(5.41*seed.z+3.37*seed.y);
  vec2 lean=vec2(.23*sin(7.*t+angle),.14*cos(9.*t+angle));
  float trunk=(.68+.135*cos(8.*t/growth))*r-length(radial-r*lean);
  float body=min(trunk,neck-v.z);
  body=max(body,thermal(v,vec3(.08*r,0.,neck),vec3(.69*r,.74*r,.86*cap)));
  body=max(body,thermal(v,vec3(-.54*r,.08*r,neck-.70*cap),vec3(.58*r,.63*r,.96*cap)));
  body=max(body,thermal(v,vec3(.60*r,-.26*r,neck-.86*cap),vec3(.55*r,.65*r,.89*cap)));
  body=max(body,thermal(v,vec3(.28*r,.58*r,neck+.24*cap),vec3(.51*r,.52*r,.67*cap)));
  body=max(body,thermal(v,vec3(-.23*r,-.64*r,neck+.09*cap),vec3(.50*r,.56*r,.72*cap)));
  body=max(body,thermal(v,vec3(-.07*r,.52*r,.42*tall),vec3(.63*r,.5*r,.20*tall)));
  // Smaller overlapping domes protrude past the main cap and along
  // the windward and leeward flanks. Retain a shared, narrower trunk.
  body=max(body,thermal(v,vec3(.55*r,.09*r,neck+(.55+.34*stage)*cap),vec3(.37*r,.43*r,.46*cap)));
  body=max(body,thermal(v,vec3(-.38*r,.21*r,neck+(.91-.28*stage)*cap),vec3(.47*r,.48*r,.43*cap)));
  body=max(body,thermal(v,vec3(-.83*r,-.31*r,neck+.16*cap),vec3(.40*r,.43*r,.49*cap)));
  body=max(body,thermal(v,vec3(.86*r,-.46*r,neck-.19*cap),vec3(.44*r,.40*r,.55*cap)));
  body=max(body,thermal(v,vec3(.6*r,.17*r,neck-1.68*cap),vec3(.42*r,.53*r,.61*cap)));
  body=max(body,thermal(v,vec3(-.69*r,.24*r,.34*tall),vec3(.61*r,.58*r,.27*tall)));
  body=max(body,thermal(v,vec3(.37*r,-.48*r,.53*tall),vec3(.61*r,.50*r,.29*tall)));
  body=max(body,thermal(v,vec3(.04*r,-.42*r,neck+.76*cap),vec3(.38*r,.35*r,.45*cap)));
  // Keep the domes in the same place. Only their mixing layer widens
  // at close range or when a pixel spans a significant part of a dome.
  float skin=sqrt(size)*(.115*(bubble-.46)+.14*(buds-.45)+.065*(fray-.44));
  float silhouette=body+skin;
  edge=smoothstep(-.04-softness,.13+softness,silhouette);
  float sides=mix(1.,smoothstep(.0,.048,second-best),1.-smoothstep(.02,.19,softness));
  return smoothstep(-.045-softness,.052+softness,silhouette)*smoothstep(-.02,.055,t)*sides;
}

// Resolve shallow capped streets as broken trains of small cumuli.
// Local phase origins and even waves keep a 180 degree axis flip continuous.
float rollBands(vec2 p,vec2 normal,float spacing) {
  vec2 loc=p/18.,f=fract(loc),w=smoothstep(vec2(0.),vec2(1.),f);
  float line=0.;
  for(int i=0;i<4;i++) {
    vec2 c=vec2(mod(float(i),2.),floor(float(i)*.5));
    vec2 jitter=texture2D(cloudPattern,(floor(loc)+c)*.133+.2,-8.).ar-.5;
    vec2 blend=mix(1.-w,w,c);
    float phase=dot((f-c)*18.+jitter*4.,normal)*6.283185/spacing;
    line+=blend.x*blend.y*cos(phase);
  }
  return line;
}

vec2 warpedPoint(vec2 p) {
  vec2 warp=texture2D(cloudPattern,p*.0083+.13,-8.).ar-vec2(.5,.74);
  return p+warp*vec2(1.35,.52);
}

// All distances here are physical kilometres. Reconstruct the displaced
// profile BEFORE testing for empty space, including at the edges of cells.
vec3 shapedCloud(vec2 xy,float z,vec2 uv,float cover,float footprint,float nearby,float grouped,vec2 patternOffset) {
  float k=clamp(64.*(sqrt(.0784+2.88*max(0.,(z+.5)/24.5))-.28)/1.44-.5,0.,63.);
  float a=floor(k),b=min(63.,a+1.),f=fract(k);
  vec2 lo=sliceUV(uv,a),hi=sliceUV(uv,b);
  vec4 shape=mix(texture2D(overviewForm,lo),texture2D(overviewForm,hi),f)*255.-128.;
  vec2 shift=shape.xy*.02;
  vec2 source=uv-shift*formUV.zw;
  lo=sliceUV(source,a); hi=sliceUV(source,b);
  vec4 lower=texture2D(overviewOptics,lo),upper=texture2D(overviewOptics,hi);
  vec4 bounds=mix(lower,upper,f);
  if (bounds.a<.001) return vec3(0.);
  vec4 layer=mix(altitudeSlice(lo,a,z,lower),altitudeSlice(hi,b,z,upper),f);
  layer.yzw/=bounds.a;
  if (layer.x<.00001 || (grouped<=0. && (layer.y<-.2 || layer.y>1.16))) return vec3(0.);
  float detail=1.-smoothstep(.20,1.25,footprint);
  float unresolved=smoothstep(.035,.55,footprint);
  float soften=max(unresolved,nearby);
  float h=layer.y;
  float regime=(255.*layer.z-128.)/127.;
  float focus=smoothstep(.03,.48,regime);
  float sheet=smoothstep(.04,.82,-regime);
  vec4 motifs=cloudMap(uv,0.);
  float regimeScale=(255.*bounds.b/bounds.a-128.)/127.;
  float ice=max(0.,regimeScale);
  float mixedDepth=max(0.,-2.4*regimeScale);
  cover=min(cover,bounds.r/bounds.a);
  shape.zw/=bounds.a;
  vec2 axis=windAxis(shape.zw/127.);
  float align=clamp(length(axis),0.,1.);
  axis/=max(.001,align);
  vec2 crossFlow=vec2(-axis.y,axis.x);
  vec2 scale=vec2(cloudXScale,1.);
  vec2 world=cloudOrigin+xy*scale;
  vec2 sourcePoint=world-shift*scale;
  // From above, the envelope of the moist layer carries the optical depth.
  // Keep the wind-aligned ridges and shade the tops within each bank.
  // Do not turn the small billows into separate opaque objects.
  vec3 bankSample=vec3(0.);
  if (grouped>0.) {
    vec2 p=warpedPoint(sourcePoint+patternOffset*scale);
    vec4 groups=texture2D(cloudPattern,p*.011+.29,-8.);
    float variation=groups.a-.5;
    float flow=0.;
    if (align>.025) {
      float ridges=wavePacket(p,crossFlow,mix(8.,45.,ice));
      flow=align*(.13*ridges+alongWind(p*.014+.13,axis*.054)-.5);
      if (motifs.w>.05) flow+=.18*motifs.w*wavePacket(p,axis,12.);
    }
    float swell=texture2D(cloudPattern,p*.032+.62,-8.).a-.5;
    float envelope=.94*variation+.28*swell+flow;
    float occupied=smoothstep(-.30,.30,envelope+.32*(cover-.5));
    float spread=mix(.02,.44,max(sheet,cover));
    float depth=mix(spread,2.-spread,occupied);
    // The atlas already accounts for partial bins. Clipping them a second
    // time at the ray midpoint makes rings along the edge of thin decks.
    float crown=.43*envelope+.22*swell+.15*focus*(groups.r*groups.r-.5);
    float light=clamp(.67+.17*clamp(h,0.,1.)+crown,.43,1.01);
    // Taper a partially supported edge before a nearly overcast column's
    // high optical depth can expose the outline of a single profile cell.
    float support=smoothstep(0.,.64,bounds.a);
    // The atlas stores the fraction of the column in each height bin,
    // including partial bins. At overview scale, multiplying by support
    // and the individual billows again punches holes in a continuous deck.
    float aggregate=max(distantColumn,1.-detail);
    float bankDepth=mix(depth*support,1.,aggregate);
    float bankLight=mix(light,.65+.15*clamp(h,0.,1.)+.16*envelope,aggregate);
    bankSample=vec3(layer.x*bankDepth,bankLight,0.);
    if (grouped>=1.) return bankSample;
  }
  if (h<-.2 || h>1.16) return vec3(bankSample.x*grouped,bankSample.y,0.);
  vec2 p=warpedPoint(sourcePoint);
  vec4 groups=texture2D(cloudPattern,p*.011+.29,-8.);
  float dry=1.-cover;
  float cells=clamp(focus*1.3+.78*dry+.32*max(motifs.x,motifs.y),0.,1.)*(1.-ice);
  sheet*=1.-ice;
  cells*=1.-.90*sheet;
  // Use the same field at every magnification. Only keep fine lobes
  // where convective structure is supported, and attenuate subpixel
  // detail before it can split a connected bank into isolated specks.
  vec3 q=vec3(p,z);
  q.xy=mat2(.8,.6,-.6,.8)*q.xy;
  float fine=(1.-sheet)*(1.-ice)*(1.-soften);
  float bubble=billow(q*vec3(.72,.72,1.25));
  float buds=mix(bubble,billow(q*vec3(1.94,1.94,2.65)+vec3(0.,4.1,.5)),fine);
  float fray=mix(buds,billow(q*vec3(5.1,5.1,5.9)+vec3(.41,.7,.3)),fine*.55);
  float scallop=mix(.46,.53*bubble+.28*buds+.19*fray,
    (1.-.92*sheet)*(1.-.78*ice)*(1.-.65*soften));
  float stem=groups.r*groups.r;
  float head=billow(q*vec3(.44,.44,.69)+vec3(0.,0.,.4));
  float tuft=mix(bubble,head,.32);
  float clump=.35*stem+.38*tuft+.27*scallop;
  clump+=.26*(groups.a-.51);
  float textureValue=.5+1.06*(groups.a-.5)+.36*(scallop-.5);
  textureValue=mix(textureValue,clump,cells);
  textureValue+=.4*(motifs.x-motifs.y)*(groups.b-.35)*(1.-smoothstep(2.,4.,z));
  float row=0.;
  if (align>.025) {
    // Local packets avoid seams where the wind direction wraps or turns.
    row=wavePacket(p,crossFlow,mix(6.5,49.,ice));
    float fibre=alongWind(p*.029+.13,axis*.049)-.5;
    float band=.49+.19*row+.78*fibre+.26*(scallop-.5);
    band+=.26*(groups.a-.5);
    textureValue=mix(textureValue,band,align*(1.-.55*focus));
    if (ice>.05 || motifs.w>.05) {
      float transverse=wavePacket(p,axis,12.);
      // Even without a low bulk Ri allow weak, broken cross-jet filaments.
      // Strong, coherent rows require independent stability/shear support.
      float crossWeight=max(motifs.w,ice*.46);
      float along=alongWind(p*.006+.38,axis*.077)-.5;
      float streak=alongWind(p*.024+.21,crossFlow*.052)-.5;
      textureValue=mix(textureValue,.48+.22*row+.84*along+.53*fibre,ice);
      textureValue+=crossWeight*(.34*transverse+.65*streak);
      row+=crossWeight*transverse;
    }
  }
  // Area and thickness are independent. Lift raises the rounded tops
  // only above their roots. A broad sheet can persist between them.
  float amount=clamp(cover,.0,1.);
  float level=mix(.53,.56,ice)+.46*(.50-amount);
  // A tilted stack can cover a wider area than any one slice.
  float thick=1.-smoothstep(.22,1.3,layer.w);
  level+=.065*thick*(1.-ice);
  level-=.073*(1.-smoothstep(.06,.24,amount))*(1.-ice);
  level+=.08*focus+.035*smoothstep(.55,.8,amount)*(1.-ice);
  float rough=clamp(cells+.34*align,0.,1.)*(1.-sheet)*(1.-.75*soften);
  float top=mix(.82+.51*(textureValue-.5)+.29*(scallop-.5),
    .09+.54*stem+.41*tuft+.55*(scallop-.45),cells);
  top+=.18*align*row+.12*(fray-.45)*rough;
  // A rooted core with a rounded head and a narrower waist. Fade the
  // stratiform envelope through it instead of stacking a second full slab.
  float radius=.19+.33*stem+.14*buds;
  float dz=(h-.59)/max(.16,radius);
  float turret=stem-.54*dz*dz+.49*(tuft-.46)+.29*(buds-.45)+.17*(fray-.42);
  float plume=smoothstep(.55,.70,turret)*smoothstep(.1,.75,focus)*(1.-ice);
  top=mix(top,1.,plume);
  // Low rolling relief belongs to the deck itself: move its top without
  // punching clear holes through the layer at every lobe minimum.
  float swell=.88*(texture2D(cloudPattern,p*.028+.62,-8.).a-.5)
    +.12*(head-.45)+.16*row;
  top=mix(top,.86+.26*(groups.a-.5)+.30*swell,sheet);
  top=clamp(top,.09,1.);
  h+=rough*.058*(.5-fray);
  float base=.035+.08*rough*(.65-buds)+.075*ice*row;
  // Fine ice bands may shear apart into streamers while retaining a broad shield.
  top-=ice*.18*(1.-smoothstep(.41,.77,textureValue));
  base+=.14*ice*(1.-smoothstep(.41,.77,textureValue));
  float rim=.045+.055*unresolved+.10*nearby;
  float crown=smoothstep(-rim,rim,top-h);
  float shapeMask=smoothstep(level-rim,level+rim,textureValue+.18*cells*(scallop-.48)
    -.075*rough*max(0.,h-.52)+.05*focus);
  // Soft, contiguous layers can retain long bands and broad openings.
  float bankValue=mix(groups.a,textureValue,.68*align)+.07*swell;
  float broadMask=smoothstep(level-.13-rim,level+.13+rim,bankValue);
  shapeMask=mix(shapeMask,broadMask,sheet);
  float filled=max(shapeMask,plume)*crown*smoothstep(-rim,rim,h-base);
  // Separate weakly ascending cloud above the thermals from the
  // rooted population. Keep any anvil at the top of deep convection.
  vec4 columnCore=cloudMap(source,1.);
  float walls=0.,crownDepth=0.,relativeHeight=0.;
  if (columnCore.z>.04 && ice<.05) {
    float floorZ=12.*columnCore.x/columnCore.z-.5;
    float thickness=max(.35,24.*columnCore.y/columnCore.z);
    float t=(z-floorZ)/thickness;
    relativeHeight=clamp(t,0.,1.);
    float carried=columnCore.a/columnCore.z;
    float weight=smoothstep(.08,.66,columnCore.z)*smoothstep(-.06,.0,t);
    walls=weight*(1.-smoothstep(.99,1.23,t))*(1.-carried*smoothstep(.7,.94,t));
    if (walls>.001) {
      // Shear bends the column, while the upper fringe is carried farther.
      // Stronger cores retain their footing. The grid-scale ascent is
      // only evidence for a core, not the velocity inside the thermal.
      float drift=mix(.95,.62,smoothstep(.12,.86,columnCore.z));
      vec2 root=world-shift*vec2(cloudXScale,1.)*(drift+.26*relativeHeight);
      float broad=smoothstep(2.25,5.8,thickness);
      float softness=.16*nearby+min(.28,.45*footprint);
      float small=0.,large=0.,largeDepth=0.;
      if (broad<1.) small=towerMask(root,t,thickness,1.,amount,bubble,buds,fray,softness,crownDepth);
      if (broad>0.) large=towerMask(root,t,thickness,3.3,amount,bubble,buds,fray,softness,largeDepth);
      float body=mix(small,large,broad);
      body*=1.-smoothstep(.97,1.06,t);
      crownDepth=mix(crownDepth,largeDepth,broad);
      // Retain a stratiform background in widespread and embedded rain.
      float bank=smoothstep(.62,.95,amount)*(.16+.56*sheet);
      // Small, separate condensations in the lowest part of the layer.
      bank=max(bank,.32*smoothstep(.18,.7,amount)*(1.-smoothstep(.02,.38,t)));
      filled=mix(filled,max(body,bank*filled),walls);
    }
  }
  float capped=0.;
  if(mixedDepth>.22 && align>.04 && layer.w>.95) {
    capped=smoothstep(.2,.6,mixedDepth)*smoothstep(.04,.58,align)*(1.-walls);
    float ridge=rollBands(p,crossFlow,clamp(5.4*mixedDepth,3.9,11.));
    vec2 uvPatch=p*.044+.25;
    vec2 along=axis*.027;
    float patch=.58*texture2D(cloudPattern,uvPatch,-8.).r
      +.21*(texture2D(cloudPattern,uvPatch+along,-8.).r+texture2D(cloudPattern,uvPatch-along,-8.).r);
    float chain=.21*ridge+.42*(patch*patch-.50)+.31*(scallop-.44)+.58*(groups.a-.5);
    float puff=smoothstep(.22-.40*amount-rim,.34-.40*amount+rim,chain);
    float crest=.38+.28*patch+.38*chain+.26*(scallop-.43);
    puff*=smoothstep(-.05,.10,h)*(1.-smoothstep(crest-.12,crest+.1,h));
    filled=mix(filled,puff,capped);
  }
  float fringe=.025+min(.2,layer.w*.105)*nearby;
  filled*=smoothstep(-fringe,fringe,layer.y)*(1.-smoothstep(1.-fringe,1.+fringe,layer.y));
  float density=mix(1.,filled*(1.48+.55*focus)/max(.20,amount),detail);
  density*=mix(1.,.57+1.5*smoothstep(.33,.73,textureValue),ice);
  density*=mix(1.,.58,ice)*clamp(1.+.32*(layer.w-2.),1.,2.6);
  density*=1.+walls*(1.50+1.85*relativeHeight)+.18*capped;
  float shade=clamp(.45+.46*h+.29*(scallop-.43)+.18*(textureValue-.5)+.10*ice,.35,1.04);
  shade+=sheet*.21*swell;
  shade=mix(shade,.42+.50*relativeHeight+.14*crownDepth+.13*(scallop-.5),walls);
  if (density>.001 && detail>.1 && fine>.01) {
    vec3 toward=mix(vec3(-.54,.33,.76),sun,solarLight);
    toward.xy=mat2(.8,.6,-.6,.8)*toward.xy;
    float occluder=billow((q+.29*toward)*vec3(.72,.72,1.25));
    shade+=.40*detail*fine*(bubble-occluder)*(.32+.68*cells);
  }
  float mass=mix(layer.x*density,bankSample.x,grouped);
  float weight=grouped*bankSample.x/max(mass,.00001);
  return vec3(mass,mix(shade,bankSample.y,weight),walls*(1.-weight));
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
  float metric=length(vec3(ray.xy,ray.z/camera.w));
  // Optional near-cloud inspection in physical (unexaggerated) km.
  if (cloudRange>0.) stop=min(stop,cloudRange/metric);
  if (stop<=start) return vec4(0.);
  // Stop at the opaque scene. Stratify samples to suppress slice lines.
  // In a grazing view the far exit may be hundreds of km away.
  // Reserve close samples for the first few km at all height scales.
  float phase=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  float t0=start;
  float transmission=1.,immersion=0.;
  float illumination=1.;
  float nextLight=.94;
  vec3 light=vec3(0.);
  float daylight=mix(1.,.76+.24*sqrt(max(0.,sun.z)),solarLight)*cloudLight;
  // With exaggerated heights the edges of a nadir image can have a
  // shallow physical angle. Still distribute the samples over the whole
  // visible column, or a ring of undersampled rays surrounds the centre.
  float steep=max(smoothstep(.24,.58,abs(ray.z)/max(.0001,metric*camera.w)),
    smoothstep(.62,.90,-ray.z));
  // From outside the atmosphere the entry is already far from the eye.
  // Budget the full interval, including the lowest, thinnest layers.
  steep=max(steep,smoothstep(1.,12.,start*metric));
  float overhead=max(smoothstep(.54,.84,-ray.z),smoothstep(.62,1.04,camera.y)*smoothstep(.06,.38,-ray.z));
  // Keep neighbouring heights of a bank lit by the same pattern even
  // with a stretched vertical axis. Never shift forecast sampling or depth.
  vec2 parallax=ray.xy*(max(0.,camera.w-1.)/max(.45,-ray.z));
  for (int i=0;i<192;i++) {
    float remaining=stop-t0;
    if (remaining<=0.) break;
    float range=(t0-start)*metric;
    float dt=(.023+.005*range+.00023*range*range)/metric;
    float budget=192.-float(i);
    // A high, steep view must still resolve a thin cirrus deck and shallow
    // fragments near the ground. Do not consume the steps in empty air.
    float grazing=max(dt,remaining/max(1.,budget*(1.+.0005*budget*budget)));
    float stepSize=min(remaining,mix(grazing,max(.042/metric,remaining/budget),steep));
    if (cloudRange>0. && cloudRange<=5.) stepSize=min(remaining,max(.012/metric,remaining/budget));
    // Resolve entry and exit even when a horizontal ray has hundreds of
    // kilometres left. Keep the same total sample budget at grazing angles.
    float fromEye=t0*metric;
    float closeStep=(.014+.16*fromEye)/metric;
    stepSize=mix(min(stepSize,closeStep),stepSize,smoothstep(.18,.66,fromEye));
    if (i==191) stepSize=remaining;
    // Use coherent midpoints for resolved steps. Strong independent
    // jitter makes even a smooth horizontal layer look like point sprites.
    float jitter=.11*smoothstep(.22,1.2,stepSize*metric);
    float t=t0+stepSize*(.5+jitter*(fract(phase+float(i)*.618034)-.5));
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
    bool reported=cell.a>.5;
    float column=reported && columnAngle.y>0. ? columnWeight(uv,styleUV)*distantColumn : 0.;
    if (column>=.999) continue;
    float amount=columnAmount(uv,styleUV,cell);
    if (amount<=0.) continue;
    float vertical=dot(ray,normalize(vec3(v.xy,u)));
    float ds=stepSize*sqrt(max(.00001,1.-vertical*vertical*(1.-1./(camera.w*camera.w))));
    // Distance to this sample, never the zoom radius or the altitude AGL.
    float km=t*metric;
    float nearby=1.-smoothstep(.04,.72,km);
    float footprint=max(ds*.4,t*pixelAngle);
    float clearance=eyeAltitude-z;
    // Keep some coherent bank shading on distant oblique rays without
    // losing the relief of the volume as the view approaches the horizon.
    float grouped=mix(overhead,1.,.5*distantColumn)*smoothstep(.06,.92,clearance);
    vec2 patternOffset=parallax*max(0.,z)*overhead*smoothstep(1.,max(3.,z+1.),clearance);
    vec3 layer=shapedCloud(xy,z,styleUV,amount,footprint,nearby,grouped,patternOffset);
    if (layer.x<.00001) continue;
    float opticalDepth=-log(max(.001,1.-amount));
    float fade=cloudRange>0. ? 1.-smoothstep(.88,1.,km/cloudRange) : 1.;
    // Unresolved droplets scatter light locally. Only integrate through
    // occupied air in front of the terrain. A gap or a thin wisp stays clear.
    float extinction=(1.-column)*layer.x*opticalDepth*fade;
    float mist=nearby*smoothstep(.10,.82,extinction);
    // Undo the height scale, but retain the inclined length through a
    // bank. Projecting onto the vertical erased the extra path on tilt.
    float path=mix(ds,stepSize/camera.w,grouped);
    float loss=1.-exp(-path*cloudDetail*(extinction+mist*15.));
    immersion+=transmission*loss*mist;
    // Estimate light through the actual neighbouring volume only on
    // reaching a visible surface. Limit the extra work to two taps per ray.
    if (transmission*(1.-loss)<nextLight) {
      vec3 toward=mix(vec3(-.54,.33,.76),sun,solarLight);
      float depth=nextLight>.9 ? .23 : .51;
      vec2 offset=depth*toward.xy;
      vec2 probe=uv+offset*amountUV.zw;
      vec2 style=styleUV+offset*formUV.zw;
      vec4 neighbor=texture2D(cloudAmount,(floor(probe*amountSize)+.5)/amountSize);
      float fraction=columnAmount(probe,style,neighbor);
      float blocker=fraction>0. ? shapedCloud(xy+offset,z+depth*toward.z,style,fraction,.04,nearby,grouped,patternOffset).x : 0.;
      float tau=depth*blocker*cloudDetail*(-log(max(.001,1.-fraction)));
      float estimate=mix(.81+.30*exp(-tau),.72+.43*exp(-.94*tau),layer.z);
      illumination=mix(illumination,estimate,.78);
      nextLight=nextLight>.9 ? .48 : 0.;
    }
    float shade=mix(clamp(layer.y*illumination,.31,1.07),.86+.08*layer.y,mist);
    light+=transmission*loss*daylight*shade*vec3(.94,.965,1.);
    transmission*=1.-loss;
    if (transmission<.012) break;
  }
  // In dense fog the usual display transparency would leave the
  // distant ground visible. Preserve both endpoints of the opacity slider.
  return vec4(light,1.-transmission)*alpha*(1.+immersion*(1.-alpha));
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
  const uniforms = Object.fromEntries(['camera','originDelta','radiansPerKm','meridian','innerCenter','innerExtent','clip','lens','kind','clock','windPhase','pixels','alpha','extent','basemap','outerBasemap','outerUV','sun','solarLight','focusHeight','cloudOrigin','cloudXScale','cloudEye','cloudLight','cloudDetail','cloudPattern','cloudAmount','overviewForm','overviewOptics','overviewAttenuation','overviewMotifs','amountUV','amountSize','formUV','overviewAlpha','hasAmount','columnAngle','eyeAltitude','profileSize','kmPerRadian','focusLatitude','atmosphereTop','pixelAngle','distantColumn','cloudRange']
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
  let currentOverview,profileTexture,shapeTexture,formTexture,boundsTexture,opticsTexture;
  const columnTextures=[];
  function bindOverview(overview) {
    if (overview===currentOverview) return;
    currentOverview=overview;
    while (columnTextures.length) gl.deleteTexture(columnTextures.pop());
    profileTexture=shapeTexture=formTexture=boundsTexture=opticsTexture=null;
    if (!overview) return;
    const {grid,styleGrid}=overview;
    const atlas=[0,0,0,0,styleGrid[4]*8,styleGrid[5]*8];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
    for (const [unit,name,format,dims,pixels] of [
      [0,'basemap',gl.RGBA,atlas,overview.volume],
      [3,'cloudAmount',gl.RGBA,grid,overview.amount],
      [4,'overviewForm',gl.RGBA,atlas,overview.shape],
      [4,'overviewForm',gl.RGBA,styleGrid,overview.form],
      [5,'overviewOptics',gl.RGBA,atlas,overview.bounds],
      [5,'overviewOptics',gl.RGBA,styleGrid,overview.optics],
      [6,'overviewAttenuation',gl.RGBA,styleGrid,overview.attenuation],
      [7,'overviewMotifs',gl.RGBA,[0,0,0,0,styleGrid[4],2*styleGrid[5]],overview.motifs],
    ]) {
      const texture=gl.createTexture(); columnTextures.push(texture);
      if (unit===0) profileTexture=texture;
      if (pixels===overview.shape) shapeTexture=texture;
      if (pixels===overview.form) formTexture=texture;
      if (pixels===overview.bounds) boundsTexture=texture;
      if (pixels===overview.optics) opticsTexture=texture;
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
    const cloudRange=layers.clouds.range || 0;
    gl.uniform1f(uniforms.cloudRange,cloudRange);
    const distantColumn=ease((view.distance/view.lens-100)/190);
    // A broad view needs a gradual handoff from the reported column to
    // the altitude-resolved volume. Keep the near and range-limited views.
    const transition=.30+.29*distantColumn;
    const projectColumns=overview?.hasTotal && layers.clouds.on && !cloudRange;
    const columnAngle=projectColumns ? ease(1+(view.pitch-1.48)/transition) : 0;
    const residualAngle=projectColumns ? Math.max(columnAngle,distantColumn*ease((view.pitch-.5)/.55)) : 0;
    gl.uniform1f(uniforms.distantColumn,distantColumn);
    gl.uniform1f(uniforms.pixelAngle,2/(canvas.clientHeight*view.lens));
    gl.uniform2f(uniforms.columnAngle,columnAngle,residualAngle);
    gl.uniform1f(uniforms.eyeAltitude,eye.altitude/1000);
    gl.uniform1f(uniforms.overviewAlpha,residualAngle>0 ? layers.clouds.opacity : 0);
    gl.uniform1f(uniforms.hasAmount,overview ? 1 : 0);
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
        view.exaggeration,view.lens,layers.clouds.density,layers.clouds.opacity,cloudRange,...(view.sun??[])].join('/');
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
        gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D,shapeTexture);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D,boundsTexture);
        drawScreen(12,layers.clouds.opacity);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D,opticsTexture);
        gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D,formTexture);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
        gl.viewport(0,0,width,height);
        image.key=key; image.field=overview;
      }
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,image.cloud);
      drawScreen(13);
      gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.DEPTH_TEST);
    }
    for (const layer of ['freezing','wet','clouds','wind','windMotion','rain']) {
      const style=layers[layer==='windMotion' ? 'wind' : layer];
      if (!style?.on || (layer==='windMotion' && !style.markers)) continue;
      if (layer==='clouds' && columnAngle===1 && distantColumn===1 && overview.completeTotal && eye.altitude>=overview.maxCeiling+1650) continue;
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
