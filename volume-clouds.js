import { columnPatterns, oceanGrid, organisedShields, patternNames, stormEnvironment } from './volume-cloud-patterns.js?v=satellite-forms';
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

// Convert the model water dew point to a deficit relative to the ambient
// mixed-phase saturation pressure. Ice is weighted progressively in cold air.
function saturationDeficit(temperature, wet) {
  if (!Number.isFinite(temperature+wet)) return NaN;
  const td=temperature-Math.max(0,wet);
  const logWater=t=>17.67*t/(243.5+t);
  const iceWeight=clamp((-temperature-12)/26,0,1);
  const logSaturation=(1-iceWeight)*logWater(temperature)+iceWeight*22.46*temperature/(272.62+temperature);
  return Math.max(0,logSaturation-logWater(td));
}

function layerEvidence(column, base, top) {
  let path=0, humidity=0, risingMoisture=0, corePath=0, risingCore=0, wetPath=0;
  for (let i=1;i<column.profile.length;i++) {
    const a=column.profile[i-1], b=column.profile[i];
    const floor=Math.max(a.height,base), roof=Math.min(b.height,top);
    if (b.gapBelow || roof<=floor) continue;
    // Integrate both the moist fringe and the near-saturated core. A narrow
    // moist level has weight in proportion to its depth between valid levels.
    for (const offset of [.211325,.788675]) {
      const f=(floor+(roof-floor)*offset-a.height)/(b.height-a.height);
      const mix=(x,y)=>x+(y-x)*f;
      const wet=mix(a.wet,b.wet);
      const deficit=saturationDeficit(mix(a.temperature,b.temperature),wet);
      if (!Number.isFinite(deficit)) continue;
      const moist=Math.exp(-Math.pow(deficit/.19,1.45));
      const core=Math.exp(-Math.pow(deficit/.075,1.6));
      const w=Number.isFinite(a.w+b.w) ? mix(a.w,b.w) : b.w;
      const lift=Number.isFinite(w) && w>0 ? w/(.045+w) : 0;
      const dz=(roof-floor)*.5;
      path+=dz; humidity+=dz*moist; risingMoisture+=dz*moist*lift;
      corePath+=dz*core; risingCore+=dz*core*lift;
      const dry=clamp(wet/3,0,1);
      wetPath+=dz*(1-dry*dry*(3-2*dry));
    }
  }
  return {moist:path ? humidity/path : 0, lifted:path ? risingMoisture/path : 0,
    core:path ? corePath/path : 0, coreLift:path ? risingCore/path : 0, corePath, path,
    gapFill:wetPath/Math.max(300,path)};
}

export function cloudEnvelopes(column, covers, model) {
  const decks = [];
  if (!column) return decks;
  const limits = bandLimits(model,column.profile[0].pressure);
  for (let i=1; i<column.profile.length; i++) {
    const a=column.profile[i-1], b=column.profile[i];
    // Search well into the moist fringe. Its optical contribution tapers
    // continuously with the actual deficit inside the interval.
    const ma=.38-saturationDeficit(a.temperature,a.wet), mb=.38-saturationDeficit(b.temperature,b.wet);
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
      const dryGap=column.profile.some(level=>level.height>=lcl && level.height<deck.base &&
        saturationDeficit(level.temperature,level.wet)>.38);
      deck.base=dryGap ? Math.max(column.height+1000,deck.base) : lcl;
      if (deck.top<=deck.base) return false;
      placed=!dryGap;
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
      wave:wave!==null,angle:wave ?? (speed>.1 ? Math.atan2(v,u) : NaN),
      anvil,developed:type===Cu && thickness>1600 || (type===Ac || type===Sc) && peak && thickness>850};
  });
}

// A small cloud fraction describes sub-grid patches. A layer-average humidity
// profile can miss them. Use a shallow parcel-supported layer only when its
// own band reports cloud and the vertical samples support a placement.
export function scatteredParts(column, covers, model, decks) {
  if (!column) return [];
  const profile=column.profile, limits=bandLimits(model,profile[0].pressure);
  const out=[];
  for (const band of [0,1,2]) {
    if (!(covers[band]>0 && covers[band]<=25) ||
        decks.some(d=>d.parts.some(p=>p.band===band))) continue;
    const lcl=band===0 ? surfaceLcl(column) : NaN;
    let best, score=-Infinity;
    for (let i=1;i<profile.length;i++) {
      const a=profile[i-1],b=profile[i];
      if (b.gapBelow || !Number.isFinite(b.w+b.wet+a.temperature+b.temperature)) continue;
      const topP=band===0 ? limits[0] : band===1 ? limits[1] : 0;
      const baseP=band===2 ? limits[1] : band===1 ? limits[0] : a.pressure;
      const zAt=p=>a.height+(b.height-a.height)*Math.log(p/a.pressure)/Math.log(b.pressure/a.pressure);
      if (b.pressure>=baseP || a.pressure<=topP) continue;
      const floor=baseP<a.pressure ? zAt(baseP) : a.height;
      const roof=topP>b.pressure ? zAt(topP) : b.height;
      let base,top,type,uncertain=false;
      if (band===0) {
        if (!(lcl>=floor && lcl<roof)) continue;
        base=lcl;
        if (b.w>.003) {
          type=Cu; top=Math.min(roof,lcl+160+Math.min(.7,b.w)*550);
        } else {
          // Weak subsidence can coexist with advected or decaying low cloud.
          // The reported low cover supports fragments but not a cumulus diagnosis.
          if (b.w<-.08 || !(b.humidity>=55)) continue;
          type=Sc; uncertain=true; top=Math.min(roof,lcl+130);
        }
      } else {
        if (floor<column.height+1000 || moistureMargin(b)<-7 ||
            (band===2 ? b.temperature>-18 : b.w<=.015)) continue;
        top=roof; base=Math.max(floor,top-(band===2 ? 180 : 240)); type=band===2 ? Ci : Ac;
      }
      if (top-base<25 || decks.some(d=>d.base<top && d.top>base) ||
          (decks.some(d=>d.top<=base) && decks.some(d=>d.base>=top))) continue;
      const support=moistureMargin(b)+Math.min(.6,b.w)*4;
      if (support<=score) continue;
      best={type,band,base,top,bottom:base,ceiling:top,terrain:column.height,
        cover:covers[band]/100,angle:Math.atan2(b.v,b.u),level:i,scattered:true,uncertain};
      score=support;
    }
    if (best) out.push(best);
  }
  return out;
}

// Jet speed alone supplies no cloud cover. Use it only to organise an
// existing ice-cloud layer whose own wind follows the upper-level flow.
function jetAlignment(u,v,upperWinds) {
  let core=null,speed=0;
  for (const wind of upperWinds) {
    const magnitude=Math.hypot(wind.u,wind.v);
    if (magnitude>speed) {core=wind; speed=magnitude;}
  }
  const local=Math.hypot(u,v);
  if (!core || !(local>0)) return 0;
  const agreement=(u*core.u+v*core.v)/(local*speed);
  return clamp((speed-30)/32,0,1)*clamp((local-15)/20,0,1)*clamp((agreement-.55)/.4,0,1);
}

export function estimateClouds(fields, model, cover, coast) {
  const [west,south,dx,dy,nx,ny]=fields.surfaceGrid;
  const [,,ux,uy]=fields.upperGrid, cache=new Map();
  const ocean=oceanGrid(coast,fields.surfaceGrid);
  function sample(i,j) {
    const key=j*nx+i;
    if (cache.has(key)) return cache.get(key);
    const point=[west+i*dx,south+j*dy], read=gridSample(fields.surfaceGrid,point);
    const covers=coverKeys.map(k=>read(cover[k]));
    let result=[];
    if (covers.some(v=>Number.isFinite(v) && v>=0)) {
      const column=columnAt(fields,point);
      // Inspect valid clear bands too. A zero band may only contribute a
      // small diagnostic fragment with independent thermodynamic support.
      const candidates=cloudEnvelopes(column,covers.map(v=>v===0 ? 1 : v),model);
      const decks=[];
      for (const candidate of candidates) {
        let deck;
        for (const part of candidate.parts) {
          const evidence=layerEvidence(column,part.base,part.top);
          Object.assign(part,evidence);
          // A marginal low-level interval is a poor base for small reported
          // fragments. Let the parcel-based placement below evaluate them.
          if (part.band===0 && covers[0]>0 && covers[0]<=25 && evidence.moist<.18 &&
              part.base-column.height<=1000.01) { deck=null; continue; }
          if (covers[part.band]===0) {
            const fog=candidate.fog && part===candidate.parts[0];
            const rate=column.rain/fields.rainHours;
            const rainSupport=part.band<2 && Number.isFinite(rate) ? .32*rate/(1+rate) : 0;
            const coincidence=clamp((evidence.moist-.45)/.55,0,1)*evidence.lifted*(1+rainSupport);
            part.cover=Math.min(.22,(fog ? .09*evidence.moist : 0)+.11*coincidence+
              (.045*evidence.core+.13*evidence.coreLift)*(1-Math.exp(-evidence.corePath/240)))*
              (1-Math.exp(-evidence.path/140));
            if (part.cover<.001) { deck=null; continue; }
            part.inferred=true;
          }
          if (!deck) {
            deck={base:part.base,top:part.top,parts:[],fog:candidate.fog && part===candidate.parts[0]};
            decks.push(deck);
          }
          deck.parts.push(part);
          deck.top=part.top;
        }
      }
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
      for (const part of scatteredParts(column,covers,model,decks)) {
        Object.assign(part,layerEvidence(column,part.base,part.top));
        result.push(part);
      }
      const ice=result.filter(p=>p.type===Ci || p.type===Cs);
      if (ice.length) {
        const upper=column.profile.filter(p=>p.pressure>=200 && p.pressure<=300);
        for (const part of ice) {
          const wind=column.profile[part.level];
          part.jet=jetAlignment(wind.u,wind.v,upper);
        }
      }
      columnPatterns(result,column,fields,point,Boolean(ocean?.[key]));
      for (const p of result) p.rainRate=column.rain/fields.rainHours;
      result.sort((a,b)=>a.top-b.top);
    }
    if (cache.size>=24000) cache.clear();
    cache.set(key,result);
    return result;
  }
  function bandWind(i,j,band) {
    const sampleWind=gridSample(fields.upperGrid,[west+i*dx,south+j*dy]);
    const windAt=p=>({u:sampleWind(fields.air['wind_u_component_'+p+'hPa']),
      v:sampleWind(fields.air['wind_v_component_'+p+'hPa'])});
    const {u,v}=windAt([850,500,300][band]);
    return {angle:Math.hypot(u,v)>.1 ? Math.atan2(v,u) : NaN,
      jet:band===2 ? jetAlignment(u,v,[windAt(200),windAt(250),{u,v}]) : 0};
  }
  function lowAscent(i,j) {
    const value=gridSample(fields.upperGrid,[west+i*dx,south+j*dy])(fields.air.vertical_velocity_925hPa);
    return Number.isFinite(value) && value<-.02;
  }
  return {sample,bandWind,lowAscent,environment:point=>stormEnvironment(fields,point),upperGrid:fields.upperGrid,west,south,dx,dy,nx,ny};
}

export function cloudLabel(p) {
  if (p.inferred) return cloudNames[p.type]+'（湿潤・上昇または地上飽和から推定）';
  if (p.pattern && p.patternStrength>.50) return cloudNames[p.type]+'（'+patternNames[p.pattern]+'候補）';
  if (p.uncertain) return '下層の雲片（雲形不明）';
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

// Optical properties shared by the close volume and the overhead composite.
// Filaments, rounded cells, towers, relative cell size, extinction and albedo.
const cloudStyles=[
  [1,0,0,.10,.42,.96], [0,.94,0,.06,.75,.98], [.32,0,0,.50,.53,.98],
  [0,.92,0,.45,1.55,.91], [.07,.09,0,.65,1.6,.83], [0,.10,0,.92,3.5,.70],
  [.06,.83,0,.76,2.2,.92], [0,.06,0,.32,1.7,.95],
  [0,.10,.90,.56,2.65,.93], [.08,0,.92,1,3.9,.77],
];
export const cloudStride=26;
function appearance(part) {
  const [fibre,cell,tower,size,k,shade]=cloudStyles[part.type];
  // Effective extinction per km, parameterised because condensate and particle
  // radii are unavailable. Fractional sky cover is accounted for separately.
  const moist=part.moist ?? .35, lifted=part.lifted ?? 0;
  // For model-reported sub-grid fragments the dry grid mean includes the
  // clear surroundings. Apply the in-cloud estimate only inside their area.
  const precipitating=part.type===Ns || part.type===Cb;
  const precipitation=Number.isFinite(part.rainRate) ? Math.max(0,part.rainRate) : 0;
  const rate=precipitation/(2+precipitation);
  const rain=rate*(precipitating ? 1 : part.band===0 ? .5*moist*lifted : 0);
  const extinction=k*(1+.65*rain)*((part.scattered ? .72 : .14)+.55*moist+
    1.85*(part.core ?? 0)+1.15*(part.coreLift ?? 0)+.45*lifted)*(part.inferred ? .65 : 1);
  // A streak has the same axis when the wind turns by 180 degrees.
  const depth=Number.isFinite(part.top-part.base) ? part.top-part.base : 600;
  const scale=clamp(size*.63+.25*depth/(depth+700)+.19*lifted+(part.developed ? .1 : 0),0,1);
  return [fibre+(1-fibre)*Math.max(.46*(part.jet ?? 0),.65*(part.orographic ?? 0)),cell,tower,scale,
    Number.isFinite(part.angle) ? Math.cos(2*part.angle) : 0,
    Number.isFinite(part.angle) ? Math.sin(2*part.angle) : 0,extinction,shade];
}

// A geographic extinction field shared by every viewing distance. Each texel
// contains the path integral in its altitude interval, including partial thin
// decks. Interpolation in height and on the horizontal grid has no tile faces.
const altitudeBins=64, atlasSide=8;
const binHeight=i=>-500+24500*(.28*i/altitudeBins+.72*(i/altitudeBins)**2);
function storeCloudProfile(volume,width,height,x,y,parts,values) {
  values.fill(0);
  for (const part of parts) {
    const style=appearance(part);
    const first=Math.max(0,Math.floor(altitudeBins*(Math.sqrt(.28**2+2.88*Math.max(0,(part.base+500)/24500))-.28)/1.44));
    for (let k=first;k<altitudeBins && binHeight(k)<part.top;k++) {
      const lo=binHeight(k), hi=binHeight(k+1);
      const base=Math.max(lo,part.base), top=Math.min(hi,part.top);
      if (top<=base) continue;
      const h=clamp(((base+top)*.5-part.bottom)/Math.max(1,part.ceiling-part.bottom),0,1);
      // A convective deck occupies its widest area below the domed top.
      const rounded=clamp(style[1]+style[2],0,1);
      const taper=1-rounded*(.62*h**3+.15*(1-h)**7);
      const fraction=part.cover*taper*(top-base)/(hi-lo);
      const extinction=fraction*style[6];
      values[4*k]+=extinction;
      values[4*k+1]+=fraction;
      values[4*k+2]+=extinction*style[7]*(.60+.43*h);
      values[4*k+3]+=extinction*clamp(style[1]+style[2],0,1);
    }
  }
  for (let k=0;k<altitudeBins;k++) {
    const sigma=values[4*k];
    if (!sigma) continue;
    const i=4*((y+(k>>3)*height)*width*atlasSide+x+(k%atlasSide)*width);
    // Square-root encoding retains the weak signal at a moist fringe.
    volume[i]=Math.round(255*Math.sqrt(clamp(sigma/24,0,1)));
    volume[i+1]=Math.round(255*clamp(values[4*k+1],0,1));
    volume[i+2]=Math.round(volume[i]*clamp(values[4*k+2]/sigma,0,1));
    volume[i+3]=Math.round(volume[i]*clamp(values[4*k+3]/sigma,0,1));
  }
}

// The cover mask uses every native Surface cell. The much slower diagnosis of
// texture and lighting runs on a separate lattice and is linearly filtered.
export async function cloudOverview(field, total, grid, covers, current=()=>true) {
  grid=grid??[field.west,field.south,field.dx,field.dy,field.nx,field.ny];
  const cellsInMap=grid[4]*grid[5];
  const amount=new Uint8Array(cellsInMap*4);
  let validCells=0;
  for (let i=0;total?.length===cellsInMap && i<cellsInMap;i++) {
    if (!Number.isFinite(total[i]) || total[i]<0 || total[i]>100) continue;
    amount[4*i]=Math.round(total[i]); amount[4*i+3]=255; validCells++;
  }
  if (!validCells && !Object.keys(covers).length) return null;
  // Sample at upper-air spacing when possible. Use grid-aligned strides to
  // avoid shifting isolated signals between the close and overhead views.
  const strideX=Math.max(1,Math.round(field.upperGrid[2]/field.dx),Math.ceil((field.nx-1)/255));
  const strideY=Math.max(1,Math.round(field.upperGrid[3]/field.dy),Math.ceil((field.ny-1)/255));
  const width=Math.ceil((field.nx-1)/strideX)+1,height=Math.ceil((field.ny-1)/strideY)+1;
  const form=new Uint8Array(width*height*4), optics=new Uint8Array(form.length);
  const attenuation=new Uint8Array(form.length*2), motifs=new Uint8Array(form.length);
  const volume=new Uint8Array(width*height*altitudeBins*4);
  const profileScratch=new Float32Array(altitudeBins*4);
  let volumeTop=0;
  const volumeTypes=new Set();
  const cells=width*height, patterns=new Uint8Array(cells), shield=new Uint8Array(cells);
  const systems=new Uint8Array(cells),cores=new Uint8Array(cells), highAngle=new Float32Array(cells).fill(NaN);
  const lightRain=new Uint8Array(cells), ceilings=new Float32Array(cells);
  const wetLayers=new Array(cells);
  let slice=performance.now();
  for (let y=0;y<height;y++) {
    if (performance.now()-slice>16) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return null;
      slice=performance.now();
    }
    for (let x=0;x<width;x++) {
      const i=Math.min(field.nx-1,x*strideX),j=Math.min(field.ny-1,y*strideY);
      const parts=field.sample(i,j);
      if (parts.length) {
        storeCloudProfile(volume,width,height,x,y,parts,profileScratch);
        for (const part of parts) {
          volumeTop=Math.max(volumeTop,part.top);
          volumeTypes.add(cloudLabel(part));
        }
      }
      const cell=y*width+x, signature=[0,0,0,0];
      wetLayers[cell]=parts.filter(part=>!part.inferred && !part.scattered && part.gapFill>0);
      const values=Array(8).fill(0);
      let bestPattern=0;
      let sum=0,transmission=1,clearReported=1,clearInferred=1;
      let reportedTransmission=1,inferredTransmission=1,weightedTop=0,totalLift=0,jetWeight=0;
      function add(style,weight) {
        for (let k=0;k<8;k++) values[k]+=style[k]*weight;
        sum+=weight;
      }
      // A pressure profile can place one deck and miss another. Preserve
      // each reported band's horizontal signal in the column projection.
      // Unlocated decks have no 3D vertices or diagnosed top.
      const decks=parts.slice();
      for (const [band,type] of [Sc,As,Ci].entries()) {
        const fraction=covers[coverKeys[band]]?.[j*field.nx+i]/100;
        if (!(fraction>0 && fraction<=1) || parts.some(p=>p.band===band && !p.inferred)) continue;
        const wind=field.bandWind(i,j,band);
        decks.push({band,type,...wind,cover:fraction,columnOnly:true});
      }
      decks.sort((a,b)=>b.band-a.band || (b.top ?? 0)-(a.top ?? 0));
      let ceiling=0;
      for (const part of decks) {
        const style=appearance(part);
        if (part.wave || part.anvil) {
          const drift=part.anvil ? .42 : .23;
          style[0]=style[0]*(1-drift)+drift;
          style[1]*=1-drift; style[2]*=1-drift;
        }
        const transmissionLoss=part.columnOnly ? [.50,.45,.30][part.band]
          : -Math.expm1(-style[6]*(part.top-part.base)/1000);
        const absorption=part.cover*transmissionLoss;
        // Conservative viewing clearance for a band of unknown height.
        // This limit affects projection choice only, never placement.
        ceiling=Math.max(ceiling,part.columnOnly ? [4000,8500,13000][part.band] : part.top);
        if (part.inferred) {
          clearInferred*=1-part.cover;
          inferredTransmission*=1-absorption;
        } else {
          clearReported*=1-part.cover;
          reportedTransmission*=1-absorption;
        }
        const weight=transmission*absorption;
        if (part.band===2 && part.cover>=.45 && part.topT<=-35) shield[cell]=1;
        if (part.type===Cb && part.lift>.12 && part.rainRate>=1) cores[cell]=1;
        if (part.band===2 && part.cover>.08 && part.moist>.25 && Number.isFinite(part.angle)) {
          highAngle[cell]=part.angle;
          lightRain[cell]=Number.isFinite(part.rainRate) && part.rainRate<1 ? 1 : 0;
        }
        if (part.patternStrength>.25 && weight*part.patternStrength>bestPattern) {
          patterns[cell]=part.pattern;bestPattern=weight*part.patternStrength;
        }
        if (part.motifs) part.motifs.forEach((v,n)=>{signature[n]+=weight*v;});
        jetWeight+=weight*(part.jet ?? 0);
        if (!part.columnOnly) weightedTop+=transmission*absorption*part.top;
        totalLift+=weight*clamp((part.core ?? 0)*(.55+.7*(part.coreLift ?? 0))+.25*(part.lifted ?? 0),0,1);
        add(style,transmission*absorption);
        transmission*=1-absorption;
      }
      // Total cloud can be known even if the pressure levels miss a thin deck.
      // Its column projection needs no invented base or humidity.
      if (!sum) add(appearance({type:As,angle:NaN}),1);
      ceilings[cell]=ceiling;
      const offset=4*cell;
      motifs.set(signature.map(v=>Math.round(255*clamp(v/sum,0,1))),offset);
      for (let k=0;k<8;k++) values[k]/=sum;
      for (let k=0;k<4;k++) form[offset+k]=Math.round(values[k]*255);
      optics.set([.5+.5*values[4],.5+.5*values[5],Math.min(1,totalLift/sum),Math.min(1,jetWeight/sum)].map(v=>Math.round(v*255)),offset);
      // Conditional opacity inside cloudy area. Unknown vertical placement gets
      // a modest estimate; the observed/modelled area fraction has its own map.
      const fallback=.3+.26*(1-values[0]);
      attenuation.set([
        clearReported<1 ? (1-reportedTransmission*inferredTransmission)/(1-clearReported) : fallback,
        1-clearInferred, clearInferred<1 ? (1-inferredTransmission)/(1-clearInferred) : 0,
        weightedTop/sum/16000
      ].map(v=>Math.round(255*clamp(v,0,1))),offset);
    }
  }
  // Fill micro-gaps only inside horizontally connected, overlapping moist layers.
  // Store this weight below the optical data to keep the same texture unit count.
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const cell=y*width+x;
    if (!wetLayers[cell].length) continue;
    const neighbors=[];
    if (x+1<width) neighbors.push(cell+1);
    if (y+1<height) neighbors.push(cell+width);
    for (const near of neighbors) {
      let fill=0;
      for (const a of wetLayers[cell]) for (const b of wetLayers[near]) {
        if (a.band!==b.band) continue;
        const overlap=Math.min(a.top,b.top)-Math.max(a.base,b.base);
        const fraction=overlap/Math.min(a.top-a.base,b.top-b.base);
        fill=Math.max(fill,Math.min(a.gapFill,b.gapFill)*fraction);
      }
      const weight=Math.round(255*fill);
      for (const k of [cell,near]) {
        const offset=form.length+4*k;
        attenuation[offset]=Math.max(attenuation[offset],weight);
      }
    }
  }
  const styleGrid=[field.west,field.south,field.dx*strideX,
    field.dy*strideY,width,height];
  const kmX=styleGrid[2]*KM_LAT*Math.cos((field.south+field.dy*(field.ny-1)/2)*Math.PI/180);
  const kmY=styleGrid[3]*KM_LAT;
  // Trace existing upper cloud upstream to a deep raining core. Preserve
  // holes: a dry gap interrupts the link to the convective source.
  if (cores.some(Boolean)) {
    for (let k=0;k<cells;k++) {
      const dir=highAngle[k];
      if (!Number.isFinite(dir) || !lightRain[k] || cores[k]) continue;
      const x=k%width,y=Math.floor(k/width);
      for (let d=Math.min(kmX,kmY);d<=75;d+=Math.min(kmX,kmY)) {
        const i=Math.round(x-d*Math.cos(dir)/kmX),j=Math.round(y-d*Math.sin(dir)/kmY);
        if (i<0 || j<0 || i>=width || j>=height) break;
        const n=j*width+i;
        if (cores[n]) {
          patterns[k]=4;
          form[k*4]=Math.max(form[k*4],185);
          const remaining=255-form[k*4], rounded=form[k*4+1]+form[k*4+2];
          if (rounded>remaining) for (const a of [1,2]) form[k*4+a]=Math.round(form[k*4+a]*remaining/rounded);
          break;
        }
        if (!Number.isFinite(highAngle[n])) break;
      }
    }
    organisedShields(width,height,kmX,kmY,shield,cores,systems,field.environment &&
      ((x,y)=>field.environment([styleGrid[0]+x*styleGrid[2],styleGrid[1]+y*styleGrid[3]])));
    for (let k=0;k<cells;k++) {
      if (!systems[k] || cores[k]) continue;
      // Smooth the existing cold canopy between towers. A tapering downwind
      // shield retains fibrous ice, while the round central canopy is layered.
      const offset=k*4;
      const smooth=systems[k]===13 ? .65 : .3;
      form[offset+1]=Math.round(form[offset+1]*(1-smooth));
      form[offset+2]=Math.round(form[offset+2]*(1-smooth));
    }
  }
  let maxCeiling=0;
  const subcells=new Float32Array(36);
  const {pixels,size}=cloudLobeTexture();
  for (let j=0;j<grid[5];j++) {
    if (performance.now()-slice>16) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return null;
      slice=performance.now();
    }
    const y=clamp((grid[1]+grid[3]*j-styleGrid[1])/styleGrid[3],0,height-1);
    for (let i=0;i<grid[4];i++) {
      const k=4*(j*grid[4]+i);
      if (!amount[k+3]) continue;
      const fraction=amount[k]/100;
      if (fraction>0 && fraction<1) {
        const lon=grid[0]+grid[2]*i, lat=grid[1]+grid[3]*j;
        const east=(lon-135)*91, north=(lat-36)*KM_LAT;
        const sx=clamp((lon-styleGrid[0])/styleGrid[2],0,width-1);
        const sy=clamp((lat-styleGrid[1])/styleGrid[3],0,height-1);
        const sample=(data,channel)=>{
          const a=Math.floor(sx),b=Math.floor(sy),c=Math.ceil(sx),d=Math.ceil(sy),u=sx-a,v=sy-b;
          return ((1-v)*((1-u)*data[4*(b*width+a)+channel]+u*data[4*(b*width+c)+channel])
            +v*((1-u)*data[4*(d*width+a)+channel]+u*data[4*(d*width+c)+channel]))/255;
        };
        const axisX=2*sample(optics,0)-1, axisY=2*sample(optics,1)-1;
        const angle=.5*Math.atan2(axisY,axisX), ux=Math.cos(angle),uy=Math.sin(angle);
        const stretch=Math.min(1,Math.hypot(axisX,axisY))*
          Math.max(sample(optics,3),sample(motifs,2),.7*sample(motifs,3));
        for (let sy=0;sy<6;sy++) for (let sx=0;sx<6;sx++) {
          const ex=east+((sx+.5)/6-.5)*grid[2]*91;
          const ny=north+((sy+.5)/6-.5)*grid[3]*KM_LAT;
          const cellular=subcellRank(ex,ny,pixels,size);
          subcells[sy*6+sx]=stretch>.02 ? cellular+stretch*(fibreRank(ex,ny,ux,uy,pixels,size)-cellular) : cellular;
        }
        subcells.sort();
        const q=clamp((1-fraction)*subcells.length-.5,0,subcells.length-1);
        const t=q-Math.floor(q);
        amount[k+2]=Math.round(255*(subcells[Math.floor(q)]*(1-t)+subcells[Math.ceil(q)]*t));
      } else amount[k+2]=fraction ? 0 : 255;
      const x=clamp((grid[0]+grid[2]*i-styleGrid[0])/styleGrid[2],0,width-1);
      const lo=Math.floor(y)*width, hi=Math.ceil(y)*width;
      const top=Math.max(ceilings[lo+Math.floor(x)],ceilings[lo+Math.ceil(x)],
        ceilings[hi+Math.floor(x)],ceilings[hi+Math.ceil(x)]) || (amount[k] ? 13000 : 0);
      amount[k+1]=Math.ceil(clamp(top/24000,0,1)*255);
      maxCeiling=Math.max(maxCeiling,amount[k+1]*24000/255);
    }
  }
  return {grid,amount,styleGrid,form,optics,attenuation,motifs,patterns,systems,maxCeiling,volume,volumeTop,volumeTypes,
    hasTotal:validCells>0,completeTotal:validCells===cellsInMap};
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
        const near=corners.map(parts=>parts.filter(q=>!visited.has(q) && q.band===seed.band &&
          ((q.scattered && seed.scattered) || (q.base<seed.top && q.top>seed.base)))
          .sort((a,b)=>Math.abs(a.base-seed.base)-Math.abs(b.base-seed.base))[0]);
        near.filter(Boolean).forEach(q=>visited.add(q));
        const p=near.filter(Boolean).sort((a,b)=>b.cover-a.cover)[0];
        const styles=near.map(q=>q && appearance(q));
        const left=Math.max(x0,-rx),right=Math.min(x1,rx);
        const front=Math.max(y0,-ry),back=Math.min(y1,ry);
        const verts=[];
        for (const y of [front,back]) for (const x of [left,right]) {
          const fx=(x-x0)/(x1-x0), fy=(y-y0)/(y1-y0);
          const weights=[(1-fx)*(1-fy),fx*(1-fy),(1-fx)*fy,fx*fy];
          const avg=fn=>near.reduce((sum,q,k)=>sum+weights[k]*fn(q),0);
          const occupied=avg(q=>q ? 1 : 0);
          const trait=fn=>occupied>0 ? avg(q=>q ? fn(q) : 0)/occupied : fn(p);
          // Premultiply with cover, so an absent corner contributes neither
          // a default texture nor the style of a different cell.
          const style=styles.find(Boolean).map((_,k)=>styles.reduce((sum,a,n)=>
            sum+(a ? a[k]*weights[n]*near[n].cover : 0),0));
          const point=[g.lon+x/g.kx,g.lat+y/KM_LAT];
          const terrain=heightAt?.(point);
          const dz=Number.isFinite(terrain) ? avg(q=>q && q.base-q.terrain<=1000 ? terrain-q.terrain : 0) : 0;
          const base=trait(q=>q.base)+dz, top=trait(q=>q.top)+dz;
          const cover=avg(q=>q?.cover??0);
          const bottom=trait(q=>q.bottom)+dz, ceiling=trait(q=>q.ceiling)+dz;
          verts.push([x,y,base,Number(x===right),Number(y===back),0,
            right-left,back-front,(top-base)/1000,cover,avg(q=>q?.wave ? q.cover : 0),avg(q=>q?.anvil ? q.cover : 0),
            (base-bottom)/(ceiling-bottom),(top-base)/(ceiling-bottom),...style,
            ...[0,1,2,3].map(k=>avg(q=>q?.motifs ? q.motifs[k]*q.cover : 0))]);
        }
        verts.push(...verts.map(v=>v.map((value,k)=>k===2 ? value+v[8]*1000 : k===5 ? 1 : value)));
        for (const k of cubeFaces) out.push(...verts[k]);
        near.forEach(q=>{if(q) types.add(cloudLabel(q));});
      }
    }
  }
  return new Float32Array(out);
}

// Model cloud amount controls horizontal breaks. The normalised depth sets
// the profile of a veil, roll or tower. Noise is anchored in geographic space.
// Sample the same continuous field as the fragment shader. Calibrating its
// local quantile keeps a small forecast patch from vanishing just because a
// procedural trough happens to sit on that model cell.
function noiseNode(x,y,pixels,size) {
  const i=Math.floor(x),j=Math.floor(y),mask=size-1;
  let fx=x-i,fy=y-j;
  fx=fx*fx*(3-2*fx); fy=fy*fy*(3-2*fy);
  const at=(a,b)=>pixels[4*((b&mask)*size+(a&mask))+1];
  return ((1-fy)*((1-fx)*at(i,j)+fx*at(i+1,j))+fy*((1-fx)*at(i,j+1)+fx*at(i+1,j+1)))/255;
}
function subcellRank(x,y,pixels,size) {
  const a=x+7*(noiseNode(.064*x+15,.064*y+63,pixels,size)-.5);
  const b=y+7*(noiseNode(.071*x+42,.071*y-11,pixels,size)-.5);
  return .48*noiseNode(.22*a+.09*b, .22*b-.09*a,pixels,size)
    +.31*noiseNode(.46*a-.33*b+77, .33*a+.46*b-18,pixels,size)
    +.15*noiseNode(1.17*a+.25*b+23, 1.17*b-.25*a+52,pixels,size)
    +.06*noiseNode(2.42*a-.80*b-40, .80*a+2.42*b+14,pixels,size);
}

// Blend local patches of wind-stretched noise. The symmetric projection
// preserves the same fibre when an axial direction reverses by 180 degrees.
function fibreRank(x,y,ux,uy,pixels,size) {
  const i=Math.floor(x/48),j=Math.floor(y/48);
  let fx=x/48-i,fy=y/48-j;
  fx=fx*fx*(3-2*fx); fy=fy*fy*(3-2*fy);
  let value=0;
  for (let b=0;b<2;b++) for (let a=0;a<2;a++) {
    const cx=i+a,cy=j+b,rx=x-48*cx,ry=y-48*cy;
    const along=.925*(rx*ux+ry*uy);
    const u=.58*(rx-along*ux)+19*cx+7*cy;
    const v=.58*(ry-along*uy)-5*cx+23*cy;
    const n=.72*noiseNode(u,v,pixels,size)+.28*noiseNode(2.8*u+18,2.8*v+27,pixels,size);
    value+=(a ? fx : 1-fx)*(b ? fy : 1-fy)*n;
  }
  return value;
}

let lobeTexture;
export function cloudLobeTexture() {
  if (lobeTexture) return lobeTexture;
  const cells=16, size=256, centres=[];
  let seed=856203;
  const jitter=()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0; return .18+.64*seed/4294967296;};
  for (let i=0;i<cells*cells;i++) centres.push([jitter(),jitter()]);
  // Periodic octaves also provide a mipmapped, geographically anchored noise
  // field. Distant filaments lose fine detail without turning into white grit.
  const octaves=[4,8,16,32,64].map(n=>({n,values:Float32Array.from({length:n*n},()=> (jitter()-.18)/.64)}));
  function noise(x,y) {
    let sum=0,weight=.52;
    for (const {n,values} of octaves) {
      const px=x*n,py=y*n,i=Math.floor(px),j=Math.floor(py);
      let u=px-i,v=py-j; u*=u*(3-2*u); v*=v*(3-2*v);
      const k=(a,b)=>values[((j+b)%n)*n+((i+a)%n)];
      sum+=weight*((1-v)*((1-u)*k(0,0)+u*k(1,0))+v*((1-u)*k(0,1)+u*k(1,1)));
      weight*=.5;
    }
    return Math.min(1,sum);
  }
  const pixels=new Uint8Array(size*size*4);
  let hash=4982627;
  for (let j=0;j<size;j++) for (let i=0;i<size;i++) {
    const x=(i+.5)*cells/size,y=(j+.5)*cells/size;
    let d=Infinity,second=Infinity;
    for (let cy=Math.floor(y)-1;cy<=Math.floor(y)+1;cy++) for (let cx=Math.floor(x)-1;cx<=Math.floor(x)+1;cx++) {
      const centre=centres[((cy+cells)%cells)*cells+(cx+cells)%cells];
      const r=(x-cx-centre[0])**2+(y-cy-centre[1])**2;
      if (r<d) {second=d;d=r;} else second=Math.min(second,r);
    }
    const offset=4*(j*size+i), value=Math.round(255*noise((i+.5)/size,(j+.5)/size));
    pixels[offset+2]=Math.round(255*Math.exp(-4.8*(Math.sqrt(second)-Math.sqrt(d))));
    pixels[offset+3]=value;
    hash=(Math.imul(1664525,hash)+1013904223)>>>0;
    pixels[offset+1]=hash>>>24;
    pixels[offset]=Math.round(255*Math.sqrt(Math.max(0,1-1.7*d)));
  }
  lobeTexture={pixels,size};
  return lobeTexture;
}

export const cloudShader = `
uniform sampler2D cloudPattern;
uniform vec3 cloudEye;
uniform vec2 cloudOrigin;
uniform float cloudXScale, cloudLight, cloudDetail;
uniform vec3 sun;
varying vec4 cloudBox;
varying vec3 cloudForm;
varying vec4 cloudMaterial, cloudOptics;
uniform sampler2D cloudAmount, overviewForm, overviewOptics, overviewAttenuation, overviewMotifs;
varying vec4 cloudMotifs;
uniform vec4 amountUV, formUV;
uniform vec2 amountSize;
uniform float solarLight;
uniform float hasAmount, overviewAlpha, overviewPixel, columnAngle, eyeAltitude;

vec2 attenuationUV(vec2 uv,float tile) {
  float halfRow=.5/profileSize.y;
  return vec2(uv.x,.5*(clamp(uv.y,halfRow,1.-halfRow)+tile));
}
vec4 attenuationAt(vec2 uv) {
  return texture2D(overviewAttenuation,attenuationUV(uv,0.));
}

float columnWeight(vec2 uv) {
  float top=texture2D(cloudAmount,uv).g*24.;
  return columnAngle*smoothstep(top+.35,top+1.65,eyeAltitude);
}

vec2 nativeCover(vec2 uv) {
  if (any(lessThan(uv,vec2(0.))) || any(greaterThanEqual(uv,vec2(1.)))) return vec2(0.);
  // The 2D map paints each native cell out to its half-cell boundary.
  vec2 centre=(floor(uv*amountSize)+.5)/amountSize;
  vec4 exact=texture2D(cloudAmount,centre);
  if (exact.a<.5 || exact.r<.001) return vec2(0.);
  vec4 smoothCover=texture2D(cloudAmount,uv);
  return vec2(exact.r*2.55,clamp(smoothCover.r*2.55/max(.001,smoothCover.a),.001,1.));
}

float noiseAt(vec2 uv) { return texture2D(cloudPattern,uv).a; }
// Filter a stationary field along the local wind. Sampling symmetric offsets
// keeps the texture continuous as the wind turns through north or reverses.
vec2 windAxis(vec2 orient) {
  float angle=dot(orient,orient)>.0001 ? .5*atan(orient.y,orient.x) : 0.;
  return vec2(cos(angle),sin(angle))*min(1.,length(orient));
}
float alongWind(vec2 uv,vec2 offset) {
  return .28*noiseAt(uv)+.22*(noiseAt(uv-offset)+noiseAt(uv+offset))
    +.14*(noiseAt(uv-2.*offset)+noiseAt(uv+2.*offset));
}
vec2 streaks(vec2 point,vec2 orient) {
  vec2 d=windAxis(orient);
  return vec2(alongWind(point*.0047+.41,d*.039),alongWind(point*.016+.13,d*.065));
}

vec2 cloudStructure(vec2 point,float h,vec4 form,vec4 optics,float wave,float anvil) {
  vec2 warp=vec2(noiseAt(point*.0021),noiseAt(point*.0021+.37))-.5;
  vec2 p=point+warp*32.;
  float broad=noiseAt(p*.006+.17),grain=noiseAt(p*.027+.41);
  vec2 ribbons=streaks(p,optics.xy);
  vec2 d=p+vec2(grain,broad)*4.+vec2(h*.8,-h*.4);
  float small=texture2D(cloudPattern,d*.031).r;
  float mid=texture2D(cloudPattern,d*.0093+.11).r;
  float big=texture2D(cloudPattern,d*.0034+.23).r;
  float lobe=mix(mix(small,mid,smoothstep(.0,.5,form.w)),big,smoothstep(.50,1.,form.w));
  float clump=pow(max(lobe,0.),3.);
  float tuft=big*big*(.52+.48*mid)*(.75+.25*grain);
  tuft=mix(tuft,max(tuft,ribbons.x),anvil*smoothstep(.7,.94,h));
  float sheet=max(0.,1.-form.x-form.y-form.z);
  float silk=smoothstep(.23,.79,.66*ribbons.x+.34*ribbons.y);
  float structure=dot(vec4(sheet,form.xyz),vec4(.66*broad+.34*grain,silk,
    .24*broad+.76*clump,.20*broad+.80*tuft));
  structure=mix(structure,.77*structure+.23*ribbons.y,wave);
  float ceiling=sheet*(.89+.10*grain)+form.x*(.70+.27*silk)
    +form.y*(.32+.65*lobe)+form.z*(.16+.84*tuft);
  return vec2(structure,clamp(ceiling,.06,1.));
}

float noiseNode(vec2 xy) {
  vec2 f=fract(xy);
  return texture2D(cloudPattern,(floor(xy)+f*f*(3.-2.*f)+.5)/256.).g;
}
float geographicRank(vec2 xy) {
  vec2 q=xy+7.*(vec2(noiseNode(.064*xy+vec2(15.,63.)),noiseNode(.071*xy+vec2(42.,-11.)))-.5);
  return .48*noiseNode(vec2(.22*q.x+.09*q.y, .22*q.y-.09*q.x))
    +.31*noiseNode(vec2(.46*q.x-.33*q.y+77., .33*q.x+.46*q.y-18.))
    +.15*noiseNode(vec2(1.17*q.x+.25*q.y+23., 1.17*q.y-.25*q.x+52.))
    +.06*noiseNode(vec2(2.42*q.x-.80*q.y-40., .80*q.x+2.42*q.y+14.));
}

float cloudFootprint(vec2 point,float cover,vec4 form,vec2 orient,float pixelWidth) {
  if (cover<=0.) return 0.;
  if (cover>=1.) return 1.;
  vec2 warp=vec2(noiseAt(point*.0027+.13),noiseAt(point*.0022+.71))-.5;
  vec2 p=point+warp*27.;
  float cells=clamp(.5+2.1*(geographicRank(p)-.5),0.,1.);
  float ribbon=streaks(p,orient).x;
  float rank=mix(cells,clamp(.5+3.1*(ribbon-.51),0.,1.),.45*form.x*clamp(length(orient),0.,1.));
  float edge=min(.085,.85*min(cover,1.-cover));
  float mask=smoothstep(1.-cover-edge,1.-cover+edge,rank);
  return mix(mask,cover,smoothstep(.10,1.10,pixelWidth));
}

float fibreRank(vec2 p,vec2 axis) {
  vec2 cell=floor(p/48.), f=fract(p/48.);
  f=f*f*(3.-2.*f);
  float v=0.;
  for (int y=0;y<2;y++) for (int x=0;x<2;x++) {
    vec2 corner=vec2(float(x),float(y)),c=cell+corner,r=p-48.*c;
    vec2 q=.58*(r-.925*axis*dot(axis,r))+vec2(19.*c.x+7.*c.y,-5.*c.x+23.*c.y);
    vec2 w=mix(1.-f,f,corner);
    v+=w.x*w.y*(.72*noiseNode(q)+.28*noiseNode(2.8*q+vec2(18.,27.)));
  }
  return v;
}
float reportedFootprint(vec2 p,vec2 uv,float layerCover,vec2 orient,float stretch) {
  vec2 grid=uv*amountSize;
  vec4 exact=texture2D(cloudAmount,(floor(grid)+.5)/amountSize);
  float cover=exact.r*2.55;
  float rank=geographicRank(p);
  stretch*=min(1.,length(orient));
  if (stretch>.02) rank=mix(rank,fibreRank(p,normalize(windAxis(orient))),stretch);
  vec2 d=abs(fract(grid)-.5);
  float central=1.-smoothstep(.18,.5,max(d.x,d.y));
  float cut=mix(texture2D(cloudAmount,uv).b,exact.b,central);
  cut+=max(0.,cover-layerCover);
  float edge=min(.105,.85*min(layerCover,1.-layerCover));
  if (layerCover>=.999) return 1.;
  if (layerCover<=.001) return 0.;
  return smoothstep(cut-edge,cut+edge,rank);
}

// Local wave packets avoid phase jumps when a wind changes direction.
float wavePacket(vec2 p,vec2 normal,float wavelength) {
  vec2 cell=floor(p/64.), f=fract(p/64.);
  vec2 blend=f*f*(3.-2.*f);
  float wave=0.;
  for (int y=0;y<2;y++) for (int x=0;x<2;x++) {
    vec2 c=vec2(float(x),float(y)),d=(f-c)*64.;
    float phase=noiseAt((cell+c)*.071+.33)*18.;
    vec2 w=mix(1.-blend,blend,c);
    wave+=w.x*w.y*cos(dot(d,normal)*6.283185/wavelength+phase);
  }
  return wave;
}
float patternRelief(vec2 point,vec4 weights,vec2 orient,float size) {
  if (dot(weights,vec4(1.))<.005) return 0.;
  vec2 p=point+13.*(vec2(noiseAt(point*.002),noiseAt(point*.002+.73))-.5);
  float rim=mix(texture2D(cloudPattern,p*.006+.43).b,texture2D(cloudPattern,p*.0034).b,size);
  float relief=(weights.x-weights.y)*(rim-.37);
  vec2 axis=windAxis(orient);
  if (weights.z>.005) relief+=.6*weights.z*wavePacket(p,vec2(-axis.y,axis.x),6.+7.*size);
  if (weights.w>.005) relief+=.6*weights.w*wavePacket(p,axis,8.+9.*size);
  return relief;
}

vec2 cloudSample(vec2 point,float h,float cover,float nativeMask) {
  float weight=max(.00001,cloudBox.w);
  vec4 optics=cloudOptics/weight, form=cloudMaterial/weight;
  vec2 shape=cloudStructure(point,h,form,optics,glyph/weight,cloudForm.x/weight);
  float relief=patternRelief(point,cloudMotifs/weight,optics.xy,form.w);
  float mask=cloudFootprint(point,clamp(cover+relief*1.4*cover*(1.-cover),0.,1.),form,optics.xy,0.);
  if (nativeMask>=0.) mask=clamp(nativeMask+1.4*cover*(1.-cover)*relief,0.,1.);
  shape.y=clamp(shape.y+.22*relief,.06,1.);
  shape.x=clamp(shape.x+.5*relief,0.,1.);
  float vertical=smoothstep(0.,.045,h)*(1.-smoothstep(shape.y-.13,shape.y+.03,h));
  float light=optics.w*(.55+.43*h)+.23*(shape.x-.45);
  return vec2(mask*vertical*optics.z*(.45+1.25*shape.x),light);
}

// Follow the turning wind axis across the style atlas. A broad translucent
// veil can carry several faint filaments along the same curved band.
float jetFibres(vec2 point,vec2 uv,vec2 orient) {
  vec2 axis=windAxis(orient);
  vec2 stepKm=axis*8.;
  vec2 ahead=windAxis(2.*texture2D(overviewOptics,uv+stepKm*formUV.zw).xy-1.);
  vec2 back=windAxis(2.*texture2D(overviewOptics,uv-stepKm*formUV.zw).xy-1.);
  ahead*=dot(ahead,axis)<0. ? -1. : 1.;
  back*=dot(back,axis)<0. ? -1. : 1.;
  vec2 p=point*.011;
  float core=alongWind(p,axis*.041);
  float fine=alongWind(p*3.7+vec2(.28,.73),axis*.085);
  float next=alongWind(p+stepKm*.011,ahead*.051);
  float previous=alongWind(p-stepKm*.011,back*.051);
  return clamp(.5+2.8*(.22*core+.23*(next+previous)+.32*fine-.51),0.,1.);
}

// At overview scale each pixel looks through the whole atmospheric column.
// Register it on the same geographic footprint as Surface, even for a column
// whose vertical samples cannot resolve a cloud base.
vec4 columnPixel() {
  vec2 nativeUV=amountUV.xy+localPoint*amountUV.zw;
  if (any(lessThan(nativeUV,vec2(0.))) || any(greaterThanEqual(nativeUV,vec2(1.)))) return vec4(0.);
  if (texture2D(cloudAmount,(floor(nativeUV*amountSize)+.5)/amountSize).a<.5) return vec4(0.);
  vec2 cover=nativeCover(nativeUV);
  vec2 uv=formUV.xy+localPoint*formUV.zw;
  float column=columnWeight(nativeUV);
  if (column<=0.) return vec4(0.);
  vec4 attenuation=attenuationAt(uv);
  bool diagnostic=cover.x<=0.;
  float amount=diagnostic ? attenuation.g : cover.y;
  if (amount<=0.) return vec4(0.);
  float fill=diagnostic ? 0. : texture2D(overviewAttenuation,attenuationUV(uv,1.)).r;
  vec4 form=texture2D(overviewForm,uv),optics=texture2D(overviewOptics,uv);
  optics.xy=2.*optics.xy-1.;
  vec2 point=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 warp=vec2(noiseAt(point*.0017+.21),noiseAt(point*.0013+.64))-.5;
  vec2 p=point+warp*41.;
  vec2 threads=streaks(p,optics.xy);
  float cell=geographicRank(p*.48);
  float buoyancy=clamp((.24*form.y+form.z)*(.4+1.7*optics.z),0.,1.);
  float grain=noiseNode(vec2(.8*p.x+.45*p.y,.8*p.y-.45*p.x));
  float detail=.62*cell+.38*grain;
  // Directional texture requires ice fibres or an organised roll/wave.
  // Generic layer wind alone does not make an aligned cloud street.
  float alignment=clamp(smoothstep(.10,.85,form.x)+dot(texture2D(overviewMotifs,uv).zw,vec2(1.)),0.,1.);
  detail=mix(detail,.55*threads.x+.45*threads.y,alignment);
  float jet=optics.w;
  if (jet>.005) detail=mix(detail,jetFibres(p,uv,optics.xy),jet);
  // Once several fragments fall in a pixel, use their projected area. At
  // country scale the resolved model bands carry most of the contrast.
  float resolved=smoothstep(.035,.52,overviewPixel);
  vec4 motifs=texture2D(overviewMotifs,uv);
  float relief=patternRelief(point,motifs,optics.xy,form.w);
  detail=mix(detail,.5,.7*fill)+.45*relief*(1.-fill);
  // The broad native field sets the area. Retain subcell breaks and a
  // continuous depth variation even in extensive ice layers.
  float mask=diagnostic ? cloudFootprint(point,amount,form,optics.xy,overviewPixel)
    : reportedFootprint(point,nativeUV,cover.x,optics.xy,max(jet,max(motifs.z,.7*motifs.w)));
  float footprint=mix(mask,amount,mix(.08+.87*resolved,1.,fill));
  footprint=clamp(footprint+(1.-fill)*1.2*amount*(1.-amount)*relief,0.,1.);
  float transmission=1.-(diagnostic ? attenuation.b : attenuation.r);
  float contrastDepth=mix(2.2,3.5,clamp(form.x+jet,0.,1.));
  float pathScale=exp((detail-.50)*contrastDepth)*cloudDetail;
  float opacity=footprint*(1.-pow(clamp(transmission,0.,1.),max(.001,pathScale)));
  // Estimate illumination of the optically dominant cloud top. Neighbour
  // heights are in km and the offsets are in the same horizontal units.
  vec2 toward=sun.xy*6.;
  vec4 ahead=attenuationAt(uv+toward*formUV.zw);
  vec4 behind=attenuationAt(uv-toward*formUV.zw);
  float slope=(behind.a-ahead.a)*16./12.;
  slope*=smoothstep(0.,.04,min(attenuation.a,min(ahead.a,behind.a)));
  float direct=clamp(sun.z+slope*length(sun.xy),0.,1.);
  float skyLight=mix(.84,.45+.48*sqrt(direct),solarLight);
  float rollLight=threads.y-streaks(p+sun.xy*2.8,optics.xy).y;
  float contrast=(.18+.48*buoyancy+.25*jet)*(detail-.51)
    +alignment*(.12*form.x+.52*buoyancy)*rollLight*(1.-.65*fill);
  vec3 cloudColor=mix(vec3(.77,.84,.92),vec3(1.,.99,.97),.24+.65*attenuation.r);
  return vec4(cloudColor*cloudLight*(skyLight+contrast),overviewAlpha*column*opacity);
}
// Distance to the exit on one axis, in physical kilometres. Branch before
// division so near-parallel rays do not lose thin cloud paths to cancellation.
float cloudExit(float position,float travel) {
  if (abs(travel)<.000001) return 1.e7;
  float edge=travel>0. ? 1. : 0.;
  return (edge-clamp(position,0.,1.))/travel;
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
  float path=min(cloudExit(ink.x,travel.x),min(cloudExit(ink.y,travel.y),cloudExit(ink.z,travel.z)));
  if (inside) path=min(path,distanceToEye);
  if (path<=0.) discard;
  float volumeWeight=1.;
  if (hasAmount>.5 && columnAngle>0.) volumeWeight-=columnWeight(amountUV.xy+localPoint*amountUV.zw);
  if (volumeWeight<=0.) discard;
  float through=1., light=0.;

  vec2 origin=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 ray=direction.xy*vec2(cloudXScale,1.)*(inside ? -1. : 1.);
  for (int i=0;i<8;i++) {
    float t=(float(i)+.5)*path/8.;
    vec2 xy=localPoint+t*direction.xy*(inside ? -1. : 1.);
    if (all(lessThan(abs(xy-innerCenter),innerExtent))) continue;
    float h=clamp(cloudForm.y+(ink.z+t*travel.z)*cloudForm.z,0.,1.);
    float cover=cloudBox.w, nativeMask=-1.;
    if (hasAmount>.5) {
      vec2 uv=amountUV.xy+xy*amountUV.zw;
      if (any(lessThan(uv,vec2(0.))) || any(greaterThanEqual(uv,vec2(1.)))) continue;
      vec4 native=texture2D(cloudAmount,(floor(uv*amountSize)+.5)/amountSize);
      if (native.a<.5) continue;
      vec2 amount=nativeCover(uv);
      if (amount.x>0.) {
        cover=min(cover,amount.x);
        vec2 styleUV=formUV.xy+xy*formUV.zw;
        vec4 optical=texture2D(overviewOptics,styleUV), motif=texture2D(overviewMotifs,styleUV);
        nativeMask=reportedFootprint(origin+t*ray,uv,cover,2.*optical.xy-1.,max(optical.w,max(motif.z,.7*motif.w)));
      }
      else cover=min(cover,texture2D(overviewAttenuation,formUV.xy+xy*formUV.zw).g);
    }
    if (cover<=0.) continue;
    vec2 cloud=cloudSample(origin+t*ray,h,cover,nativeMask);
    float absorb=1.-exp(-cloud.x*(path/8.)*cloudDetail);
    light+=through*absorb*cloud.y;
    through*=1.-absorb;
    if (through<.015) break;
  }
  float opacity=1.-through;
  if (opacity<.004) discard;
  return vec4(vec3(.94,.965,1.)*cloudLight*(light/opacity),alpha*volumeWeight*opacity);
}`;
