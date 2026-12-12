// Diagnostic envelopes in metres above sea level. A gap in the model profile
// ends an envelope. Texture inside the envelope represents unresolved structure.
import { gridSample } from './layers.js?v=gsm-native-times';
import { clamp, columnAt, KM_LAT } from './volume-data.js?v=camera-height';

import { condensationLevel, dewPoint, soundingHeight } from './profile-thermodynamics.js?v=cross-section-wind';

export function surfaceLcl(column) {
  const s=column.profile[0];
  const td=s.humidity===100 ? s.temperature : dewPoint(s.temperature,s.humidity);
  const lcl=condensationLevel(s.pressure,s.temperature,td);
  if (!lcl) return NaN;
  if (s.humidity===100) return s.height;
  const upper=column.profile.find(level=>level.pressure<=lcl.pressure);
  if (!upper || upper.gapBelow) return NaN;
  return soundingHeight(column.profile,lcl.pressure) ?? NaN;
}

export const cloudNames = ['巻雲','巻積雲','巻層雲','高積雲','高層雲','乱層雲','層積雲','層雲','積雲','積乱雲'];
const [Ci,Cc,Cs,Ac,As,Ns,Sc,St,Cu,Cb] = cloudNames.map((_, i) => i);
export const coverKeys = ['cloud_low','cloud_mid','cloud_high'];

function bandLimits(model, surfacePressure) {
  if (model === 'msm') return [surfacePressure*.85, Math.min(surfacePressure*.68,500)];
  if (model === 'ecmwf') return [surfacePressure*.8,surfacePressure*.45];
  // Diagnostic pressure bands for the remaining products.
  return [680,440];
}

function moistureMargin(level) {
  // Allow a larger water dew-point depression in cold ice-cloud environments.
  return 3 + clamp((-level.temperature-10)*.10,0,4) - level.wet;
}

export function cloudEnvelopes(column, covers, model) {
  const decks = [];
  if (!column) return decks;
  const limits = bandLimits(model,column.profile[0].pressure);
  for (let i=1; i<column.profile.length; i++) {
    const a=column.profile[i-1], b=column.profile[i];
    const ma=moistureMargin(a), mb=moistureMargin(b);
    if (b.gapBelow || !Number.isFinite(ma+mb) || (ma<0 && mb<0)) continue;
    const base=ma<0 ? ma/(ma-mb) : 0, top=mb<0 ? ma/(ma-mb) : 1;
    const logRatio=Math.log(b.pressure/a.pressure);
    const cuts=[base,...limits.map(p=>Math.log(p/a.pressure)/logRatio)
      .filter(f=>f>base && f<top),top];
    for (let j=1;j<cuts.length;j++) {
      const f=(cuts[j-1]+cuts[j])/2, pressure=a.pressure*Math.exp(f*logRatio);
      const band=pressure>limits[0] ? 0 : pressure>limits[1] ? 1 : 2;
      if (!(covers[band]>0 && covers[band]<=100)) continue;
      const mix=(x,y,t)=>x+(y-x)*t;
      const bottom=mix(a.height,b.height,cuts[j-1]), ceiling=mix(a.height,b.height,cuts[j]);
      if (ceiling<=bottom) continue;
      let deck=decks.at(-1);
      if (!deck || Math.abs(bottom-deck.top)>.01) {
        deck={base:bottom,top:bottom,parts:[]};
        decks.push(deck);
      }
      deck.top=ceiling;
      let part=deck.parts.at(-1);
      if (!part || part.band!==band) {
        part={band,base:bottom,top:bottom,cover:covers[band]/100,
          baseT:mix(a.temperature,b.temperature,cuts[j-1]),lift:-Infinity};
        deck.parts.push(part);
      }
      part.top=ceiling;
      part.topT=mix(a.temperature,b.temperature,cuts[j]);
      // Use the available upper wind above the surface (there is no 2 m omega).
      const wind=Number.isFinite(a.w) && Number.isFinite(b.w) ? mix(a.w,b.w,f) : b.w;
      if (!part.level || (Number.isFinite(wind) && wind>part.lift)) {
        part.level=i;
        part.lift=Number.isFinite(wind) ? wind : -Infinity;
      }
    }
  }
  // A surface parcel supplies only the lowest candidate. Preserve independent
  // elevated decks and all resolved gaps above it.
  const lcl=surfaceLcl(column);
  let placed=false;
  return decks.filter(deck=>{
    if (deck.base-column.height>1000) return true;
    if (!Number.isFinite(lcl) || lcl>=deck.top || placed) {
      const floor=Math.max(deck.base,column.height+1000,Number.isFinite(lcl) ? lcl : 0);
      if (!Number.isFinite(floor) || floor>=deck.top) return false;
      deck.base=floor;
    } else {
      // Do not extend a detached layer through a missing profile segment.
      if (column.profile.some((level,i)=>level.gapBelow && level.height>lcl &&
          column.profile[i-1].height<deck.base)) return false;
      deck.base=lcl;
      placed=true;
    }
    deck.parts=deck.parts.filter(p=>p.top>deck.base);
    deck.parts[0].base=deck.base;
    deck.fog=deck.base===column.height && column.profile[0].humidity===100;
    return true;
  });
}

export function classifyDeck(deck, column, rainRate, neighbors, waveAxis=()=>null) {
  const first=deck.parts[0], last=deck.parts.at(-1), depth=deck.top-deck.base;
  const lowBase=first.band===0, lapse=(first.baseT-last.topT)*1000/depth;
  const rising=deck.parts.filter(p=>p.lift>.10).length;
  const tall=lowBase && depth>4500 && last.topT<-18 && rising>=2 && lapse>5 &&
    (rainRate>=1 || Math.max(...deck.parts.map(p=>p.lift))>.65);
  const widespreadRain=!tall && depth>2200 && first.band<2 && rainRate>=.25 &&
    deck.parts.every(p=>p.cover>=.65) && first.lift<.45;
  return deck.parts.map(part=>{
    const level=column.profile[part.level], around=neighbors(level);
    const mean=around.length ? around.reduce((sum,w)=>sum+w,0)/around.length : NaN;
    const variation=around.length ? Math.max(part.lift,...around)-Math.min(part.lift,...around) : NaN;
    const peak=Number.isFinite(mean) && part.lift>mean+.045 && part.lift>.07;
    const cellular=peak || (variation>.12 && part.lift>0);
    const u=level.u, v=level.v, speed=Math.hypot(u,v);
    const lower=column.profile[Math.max(0,part.level-1)];
    const shear=Math.hypot(u-lower.u,v-lower.v)/Math.max(.25,(level.height-lower.height)/1000);
    const thickness=part.top-part.base;
    let type;
    if (tall) type=Cb;
    else if (widespreadRain) type=Ns;
    else if (part.band===2) {
      if (cellular && thickness<2800 && !(speed>32 && shear>5)) type=Cc;
      else if (part.cover>=.65 && !cellular && (mean>=0 || thickness>850)) type=Cs;
      else type=Ci;
    } else if (part.band===1) {
      type=cellular || (part.cover<.65 && part.lift>.015) ? Ac : As;
    } else if ((peak || part.lift>.18) && lapse>4 && (part.cover<.83 || thickness>1700)) type=Cu;
    else type=cellular || (part.cover<.80 && lapse>3) ? Sc : St;
    // For a continuous precipitating deck use its whole vertical extent for
    // the vertical shape, while each band's own cover still controls its holes.
    const deep=type===Cb || type===Ns;
    const bottom=deep ? deck.base : part.base, top=deep ? deck.top : part.top;
    if (deck.fog && part===first && !deep && thickness<1000) type=St;
    const anvil=tall && last.topT<-36 && Math.hypot(column.profile[last.level].u-column.profile[first.level].u,
      column.profile[last.level].v-column.profile[first.level].v)>12;
    const wave=[Cc,Cs,Ac,Sc].includes(type) && level.w>.035 ? waveAxis(level) : null;
    return {...part,type,bottom,ceiling:top,terrain:column.height,fog:deck.fog && part===first,
      wave:wave!==null,angle:wave ?? (Number.isFinite(speed) ? Math.atan2(v,u) : 0),
      anvil,developed:type===Cu && thickness>1600 || (type===Ac || type===Sc) && peak && thickness>850};
  });
}

export function estimateClouds(fields, model, cover) {
  const [west,south,dx,dy,nx,ny]=fields.surfaceGrid;
  const [,,ux,uy]=fields.upperGrid, cache=new Map();
  function sample(i,j) {
    const key=j*nx+i;
    if (cache.has(key)) return cache.get(key);
    const point=[west+i*dx,south+j*dy], read=gridSample(fields.surfaceGrid,point);
    const covers=coverKeys.map(k=>read(cover[k]));
    let result=[];
    if (covers.some(value=>value>0)) {
      const column=columnAt(fields,point);
      const decks=cloudEnvelopes(column,covers,model);
      const neighbors=level=>{
        const field=fields.air['vertical_velocity_'+level.pressure+'hPa'];
        if (!field) return [];
        const factor=-287.05*(level.temperature+273.15)/(9.80665*level.pressure*100);
        return [[ux,0],[-ux,0],[0,uy],[0,-uy]].map(([x,y])=>
          gridSample(fields.upperGrid,[point[0]+x,point[1]+y])(field)*factor).filter(Number.isFinite);
      };
      function waveAxis(level) {
        const omega=fields.air['vertical_velocity_'+level.pressure+'hPa'];
        if (!omega) return null;
        // Alternating ascent/descent over five native grid points supports
        // a wave-like texture. Its ridges extend across the sampled transect.
        for (const [x,y,axis] of [[ux,0,Math.PI/2],[0,uy,0]]) {
          const w=[-2,-1,1,2].map(n=>gridSample(fields.upperGrid,[point[0]+n*x,point[1]+n*y])(omega));
          if (w[0]<-.03 && w[1]>.03 && w[2]>.03 && w[3]<-.03) return axis;
        }
        return null;
      }
      result=decks.flatMap(deck=>classifyDeck(deck,column,column.rain/fields.rainHours,neighbors,waveAxis));
    }
    if (cache.size>=24000) cache.clear();
    cache.set(key,result);
    return result;
  }
  return {sample,west,south,dx,dy,nx,ny};
}

export function cloudLabel(p) {
  if (p.wave) return cloudNames[p.type]+'（波状）';
  if (p.fog && p.type===St) return '霧（層雲）';
  if (p.anvil && p.type===Cb) return '積乱雲（かなとこ状）';
  if (p.type===Cu) {
    const depth=p.top-p.base;
    return '積雲（'+(p.developed ? '雄大' : depth<550 ? '扁平' : '並')+'）';
  }
  if (p.developed && (p.type===Ac || p.type===Sc)) return cloudNames[p.type]+'（塔状）';
  return cloudNames[p.type];
}

const cubeFaces=[[0,2,3,0,3,1],[4,5,7,4,7,6],[0,1,5,0,5,4],
  [2,6,7,2,7,3],[0,4,6,0,6,2],[1,3,7,1,7,5]].flat();

export function cloudGeometry(field,g,inner,types,heightAt) {
  const out=[], {west,south,dx,dy,nx,ny}=field;
  const rx=g.step*(g.nx-1)/2, ry=g.step*(g.ny-1)/2;
  const sx=dx*g.kx, sy=dy*KM_LAT;
  const stride=2**Math.max(0,Math.ceil(Math.log2(Math.max(rx/sx,ry/sy)/17)));
  const xOrigin=(west-g.lon)*g.kx, yOrigin=(south-g.lat)*KM_LAT;
  const start=(origin,span,unit)=>Math.max(0,Math.floor((-span-origin)/unit/stride)*stride);
  for (let j=start(yOrigin,ry,sy);j<ny-1;j+=stride) {
    const y0=yOrigin+j*sy;
    if (y0>=ry) break;
    for (let i=start(xOrigin,rx,sx);i<nx-1;i+=stride) {
      const x0=xOrigin+i*sx;
      if (x0>=rx) break;
      const i1=Math.min(i+stride,nx-1), j1=Math.min(j+stride,ny-1);
      const x1=xOrigin+i1*sx, y1=yOrigin+j1*sy;
      if (inner && x0>=-inner[0] && x1<=inner[0] && y0>=-inner[1] && y1<=inner[1]) continue;
      const corners=[[i,j],[i1,j],[i,j1],[i1,j1]].map(([x,y])=>field.sample(x,y));
      const visited=new Set();
      for (const seed of corners.flat()) {
        if (visited.has(seed)) continue;
        const near=corners.map(parts=>parts.filter(q=>!visited.has(q) && q.band===seed.band && q.base<seed.top && q.top>seed.base)
          .sort((a,b)=>Math.abs(a.base-seed.base)-Math.abs(b.base-seed.base))[0]);
        near.filter(Boolean).forEach(q=>visited.add(q));
        const p=near.filter(Boolean).sort((a,b)=>b.cover-a.cover)[0];
        const shape=p.type+(p.wave ? .75 : p.anvil ? .5 : p.developed ? .25 : 0);
        const left=Math.max(x0,-rx),right=Math.min(x1,rx);
        const front=Math.max(y0,-ry),back=Math.min(y1,ry);
        const verts=[];
        for (const y of [front,back]) for (const x of [left,right]) {
          const fx=(x-x0)/(x1-x0), fy=(y-y0)/(y1-y0);
          const weights=[(1-fx)*(1-fy),fx*(1-fy),(1-fx)*fy,fx*fy];
          const avg=fn=>near.reduce((sum,q,k)=>sum+weights[k]*fn(q),0);
          const point=[g.lon+x/g.kx,g.lat+y/KM_LAT];
          const terrain=heightAt?.(point);
          const dz=Number.isFinite(terrain) && p.base-p.terrain<=1000
            ? terrain-avg(q=>(q??p).terrain) : 0;
          const base=avg(q=>(q??p).base)+dz, top=avg(q=>(q??p).top)+dz;
          const cover=avg(q=>q?.cover??0);
          const bottom=avg(q=>(q??p).bottom)+dz, ceiling=avg(q=>(q??p).ceiling)+dz;
          verts.push([x,y,base,Number(x===right),Number(y===back),0,
            right-left,back-front,(top-base)/1000,cover,shape,p.angle,
            (base-bottom)/(ceiling-bottom),(top-base)/(ceiling-bottom)]);
        }
        verts.push(...verts.map(v=>v.map((value,k)=>k===2 ? value+v[8]*1000 : k===5 ? 1 : value)));
        for (const k of cubeFaces) out.push(...verts[k]);
        types.add(cloudLabel(p));
      }
    }
  }
  return new Float32Array(out);
}

// Model cloud amount controls horizontal breaks. The normalised depth sets
// the profile of a veil, roll or tower. Noise is anchored in geographic space.
export function cloudLobeTexture() {
  const cells=16, size=128, centres=[];
  let seed=856203;
  const jitter=()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0; return .18+.64*seed/4294967296;};
  for (let i=0;i<cells*cells;i++) centres.push([jitter(),jitter()]);
  const pixels=new Uint8Array(size*size);
  for (let j=0;j<size;j++) for (let i=0;i<size;i++) {
    const x=(i+.5)*cells/size,y=(j+.5)*cells/size;
    let d=2;
    for (let cy=Math.floor(y)-1;cy<=Math.floor(y)+1;cy++) for (let cx=Math.floor(x)-1;cx<=Math.floor(x)+1;cx++) {
      const centre=centres[((cy+cells)%cells)*cells+(cx+cells)%cells];
      d=Math.min(d,(x-cx-centre[0])**2+(y-cy-centre[1])**2);
    }
    pixels[j*size+i]=Math.round(255*Math.sqrt(Math.max(0,1-1.7*d)));
  }
  return {pixels,size};
}

export const cloudShader = `
uniform sampler2D cloudPattern;
uniform vec3 cloudEye;
uniform vec2 cloudOrigin;
uniform float cloudXScale, cloudLight, cloudDetail;
uniform vec3 sun;
varying vec4 cloudBox;
varying vec3 cloudForm;
float hashCloud(vec2 p) {
  vec3 v=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
  v+=dot(v,v.yzx+33.33);
  return fract((v.x+v.y)*v.z);
}
float cloudNoise(vec2 p) {
  vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(hashCloud(i),hashCloud(i+vec2(1.,0.)),f.x),
             mix(hashCloud(i+vec2(0.,1.)),hashCloud(i+1.),f.x),f.y);
}
// Smooth, rounded elements with jittered centres, rather than a square lattice.
float cloudLobes(vec2 p) {
  return texture2D(cloudPattern,p/16.).r;
}
vec2 cloudSample(vec2 point,float h,float genus,float cover) {
  float ca=cos(cloudForm.x), sa=sin(cloudForm.x);
  vec2 wind=vec2(dot(point,vec2(ca,sa)),dot(point,vec2(-sa,ca)));
  float field=cloudNoise(point*.065)+.20*(cloudNoise(point*.21)-.5);
  float top=.95, thick=1., shade=.88;
  float fine=cloudNoise(point*.78+vec2(.4*h,h));
  if (genus==0.) { // Ci: elongated, feathered ice filaments
    field=.22*field+.78*cloudNoise(vec2(wind.x*.13,wind.y*1.8+1.2*field));
    top=.76+.22*fine; thick=.38;
  } else if (genus==1. || genus==3. || genus==6.) { // Cc, Ac, Sc
    vec2 scale=genus==1. ? vec2(1.6,2.2) : genus==3. ? vec2(.52,.70) : vec2(.16,.48);
    float lobes=cloudLobes(wind*scale+vec2(field,.24*fine));
    field=.36*field+.64*lobes*lobes*lobes;
    top=.30+.68*lobes; thick=genus==1. ? .65 : 1.8;
    if (fract(glyph)>.1) top+=.20*fine;
  } else if (genus==2. || genus==4. || genus==5. || genus==7.) { // Cs, As, Ns, St
    float veil=cloudNoise(wind*vec2(.08,.42));
    field=.77*field+.23*veil;
    top=.79+.20*(genus==2. ? veil : fine);
    thick=genus==2. ? .42 : genus==4. ? 1.55 : genus==5. ? 3.3 : 2.1;
    shade=genus==5. ? .62 : genus==4. ? .78 : .94;
  } else { // Cu and Cb: flatter condensation bases, lobed upper turrets
    vec2 domain=point*(genus==9. ? .081 : .32);
    float cell=cloudLobes(domain+vec2(.27*fine,.45*field));
    cell*=cell;
    if (genus==9. && fract(glyph)>.4 && h>.70) {
      vec2 drift=vec2(ca,sa)*(h-.70)*19.;
      cell=max(cell,cloudNoise((point-drift)*.081)*smoothstep(.70,.88,h));
    }
    field=.40*field+.60*cell*cell;
    top=clamp(.18+.90*cell+.20*fine,0.,1.);
    if (genus==8. && fract(glyph)>.1) top+=.12*fine;
    thick=genus==9. ? 3.8 : 2.5;
    shade=genus==9. ? .67 : .90;
  }
  // Approximate area fractions using a smooth threshold on coherent noise.
  if (fract(glyph)>.65) {
    float waves=.5+.5*cos(wind.y*(genus==1. ? 2.2 : .68)+1.8*field);
    field=.55*field+.45*waves; top*=.78+.22*waves;
  }
  float edge=mix(.88,.12,cover);
  float mask=smoothstep(edge-.075,edge+.075,field)*smoothstep(0.,.06,cover);
  float vertical=smoothstep(0.,.055,h)*(1.-smoothstep(top-.15,top+.04,h));
  float density=mask*vertical*thick*(.70+.30*fine);
  float relief=fine-cloudNoise(point*.78+vec2(.4*h,h)+sun.xy*.42);
  return vec2(density,shade*(.56+.44*h)+.12*fine+.21*relief);
}
vec4 cloudPixel() {
  vec3 delta=vec3(localPoint,elapsed)-cloudEye;
  float distanceToEye=max(length(delta),.00001);
  vec3 direction=delta/distanceToEye;
  vec3 rate=direction/max(cloudBox.xyz,vec3(.00001));
  vec3 eyeUnit=ink-rate*distanceToEye;
  bool inside=all(greaterThanEqual(eyeUnit,vec3(0.))) && all(lessThanEqual(eyeUnit,vec3(1.)));
  if (inside==gl_FrontFacing) discard;
  vec3 travel=inside ? -rate : rate;
  vec3 ends=mix(vec3(0.),vec3(1.),step(vec3(0.),travel));
  vec3 lengths=(ends-clamp(ink,0.,1.))/mix(vec3(.000001),travel,step(vec3(.000001),abs(travel)));
  lengths=mix(vec3(1.e7),lengths,step(vec3(.000001),abs(travel)));
  float path=min(lengths.x,min(lengths.y,lengths.z));
  if (inside) path=min(path,distanceToEye);
  if (path<=0.) discard;
  float through=1., light=0.;
  float genus=floor(glyph+.01);
  vec2 origin=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 ray=direction.xy*vec2(cloudXScale,1.)*(inside ? -1. : 1.);
  for (int i=0;i<8;i++) {
    float t=(float(i)+.5)*path/8.;
    vec2 xy=localPoint+t*direction.xy*(inside ? -1. : 1.);
    if (all(lessThan(abs(xy-innerCenter),innerExtent))) continue;
    float h=clamp(cloudForm.y+(ink.z+t*travel.z)*cloudForm.z,0.,1.);
    vec2 cloud=cloudSample(origin+t*ray,h,genus,cloudBox.w);
    float absorb=1.-exp(-cloud.x*min(path/8.,3.)*cloudDetail*alpha/max(.18,min(cloudBox.z,2.)));
    light+=through*absorb*cloud.y;
    through*=1.-absorb;
    if (through<.015) break;
  }
  float opacity=1.-through;
  if (opacity<.004) discard;
  return vec4(vec3(.94,.965,1.)*cloudLight*(light/opacity),opacity);
}`;
