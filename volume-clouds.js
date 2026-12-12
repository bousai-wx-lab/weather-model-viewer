import { columnPatterns, oceanGrid, organisedShields, patternNames, stormEnvironment } from './volume-cloud-patterns.js?v=satellite-forms';
// Diagnostic envelopes in metres above sea level. A gap in the model profile
// ends an envelope. Texture inside the envelope represents unresolved structure.
import { gridSample } from './layers.js?v=gsm-native-times';
import { atHeight, clamp, columnAt, geometricWind, KM_LAT } from './volume-data.js?v=cloud-ascent-texture';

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

// A concentrated core or band rises faster than both flanks on at least one axis.
// Opposing samples avoid mistaking a one-sided gradient for a core.
function surroundingAscent(fields, point) {
  const [,,dx,dy]=fields.upperGrid;
  const rings=[1,2,4].map(n=>[[n*dx,0],[-n*dx,0],[0,n*dy],[0,-n*dy]].map(([x,y])=>
    gridSample(fields.upperGrid,[point[0]+x,point[1]+y])));
  // Each level belongs to one column. Reuse the two diagnostics across
  // intervals and pressure-band boundaries in this column.
  return level=>{
    if (!Number.isFinite(level.w)) return NaN;
    if (level.backgroundW!==undefined) return level.backgroundW;
    const omega=fields.air['vertical_velocity_'+level.pressure+'hPa'];
    // A ridge can extend along one axis. Require both flanks across it.
    // A missing flank is unknown, never a zero-ascent neighbour.
    let sum=0,weight=0;
    for (let i=0;i<rings.length;i++) {
      const [e,w,n,s]=rings[i].map(read=>geometricWind(read(omega),level.temperature,level.pressure));
      // A local peak inside a larger ascending region is an embedded
      // cell. Require ascent on at least three of the four outer flanks.
      if (i===rings.length-1 && Number.isFinite(e+w+n+s))
        level.outerW=Math.max(0,Math.max(Math.min(e,w,Math.max(n,s)),Math.min(n,s,Math.max(e,w))));
      const ew=Number.isFinite(e+w)? Math.max(e,w):Infinity;
      const ns=Number.isFinite(n+s)? Math.max(n,s):Infinity;
      const local=Math.max(0,Math.min(ew,ns));
      if (!Number.isFinite(local)) continue;
      const gain=i===2 ? .18 : .41;
      sum+=local*gain;
      weight+=gain;
    }
    const result=weight ? sum/weight : NaN;
    level.backgroundW=result;
    return result;
  };
}

function focusAt(w,background) {
  if (!Number.isFinite(w+background) || w<=0) return 0;
  // Bounded response to resolved ascent and its excess (both in m/s).
  return Math.sqrt(clamp((w-.004)/.054,0,1)*clamp((w-background-.002)/.034,0,1));
}

function layerEvidence(column, base, top, backgroundAt) {
  let focusedLift=0, broadLift=0, outerLift=0;
  let path=0, humidity=0, risingMoisture=0, corePath=0, risingCore=0;
  for (let i=1;i<column.profile.length;i++) {
    const a=column.profile[i-1], b=column.profile[i];
    const floor=Math.max(a.height,base), roof=Math.min(b.height,top);
    if (b.gapBelow || roof<=floor) continue;
    // Integrate both the moist fringe and the near-saturated core. A narrow
    // moist level has weight in proportion to its depth between valid levels.
    const above=backgroundAt(b);
    const below=i===1 && !Number.isFinite(a.w) ? above : backgroundAt(a);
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
      const background=mix(below,above);
      if (Number.isFinite(w+background) && w>0) {
        // Trial scales in m/s of resolved ascent and excess over surroundings.
        focusedLift+=dz*moist*focusAt(w,background)**2;
        broadLift+=dz*moist*clamp(Math.min(w,background)/.08,0,1);
        const outer=mix(i===1 ? b.outerW : a.outerW,b.outerW);
        if (Number.isFinite(outer)) outerLift+=dz*moist*clamp(Math.min(w,outer)/.04,0,1);
      }
      path+=dz; humidity+=dz*moist; risingMoisture+=dz*moist*lift;
      corePath+=dz*core; risingCore+=dz*core*lift;
    }
  }
  return {convection:path ? Math.sqrt(focusedLift/path) : 0, broadLift:path ? broadLift/path : 0,
    outerLift:path ? outerLift/path : 0,
    moist:path ? humidity/path : 0, lifted:path ? risingMoisture/path : 0,
    core:path ? corePath/path : 0, coreLift:path ? risingCore/path : 0, corePath, path};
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

export function classifyDeck(deck, column, rainRate, waveAxis=()=>null) {
  const first=deck.parts[0], last=deck.parts.at(-1), depth=deck.top-deck.base;
  const lowBase=first.band===0, focus=Math.max(...deck.parts.map(p=>p.convection ?? 0));
  const rising=deck.parts.filter(p=>p.lift>.10).length;
  const tall=lowBase && depth>4500 && last.topT<-18 && rising>=2 && focus>.45 &&
    (rainRate>=1 || Math.max(...deck.parts.map(p=>p.lift))>.65);
  const widespreadRain=!tall && focus<.35 && depth>2200 && first.band<2 && rainRate>=.25 &&
    deck.parts.every(p=>p.cover>=.65) && first.lift<.45;
  // Use the flow through the connected moist core for the organisation
  // of embedded cloud rows. Exclude the dry fringe and a separate ice deck.
  let meanU=0,meanV=0,travel=0,depthSum=0;
  if (lowBase && deck.parts.length>1) {
    for (let i=1;i<column.profile.length;i++) {
      const a=column.profile[i-1],b=column.profile[i];
      const dz=Math.min(b.height,deck.top)-Math.max(a.height,deck.base);
      if (dz<=0) continue;
      if (b.gapBelow || b.pressure<600 || !Number.isFinite(a.u+a.v+b.u+b.v+b.wet)
          || saturationDeficit(b.temperature,b.wet)>.17 || b.temperature>a.temperature+1) break;
      meanU+=dz*(a.u+b.u)*.5; meanV+=dz*(a.v+b.v)*.5;
      travel+=dz*(Math.hypot(a.u,a.v)+Math.hypot(b.u,b.v))*.5;
      depthSum+=dz;
    }
  }
  const speedSum=Math.hypot(meanU,meanV);
  // A pressure-band boundary is not a physical cloud surface. In a
  // continuous wet low/mid deck share geometry across that boundary,
  // preserving the optical weight and cover of each individual band.
  const join=lowBase && deck.parts[1]?.band===1 && depthSum>first.top-deck.base+150
    && deck.parts[1].moist>.20 && !deck.fog;
  const coreTop=join ? Math.min(deck.parts[1].top,deck.base+depthSum) : deck.top;
  const coupling=depthSum>1200 ? clamp((speedSum/Math.max(1,travel)-.48)/.32,0,1)*
    clamp((speedSum/depthSum-3)/4,0,1) : 0;
  return deck.parts.map(part=>{
    const level=column.profile[part.level];
    const cellular=part.convection>=.25, peak=part.convection>=.45;
    const u=level.u, v=level.v, speed=Math.hypot(u,v);
    const lower=column.profile[Math.max(0,part.level-1)];
    const shear=Math.hypot(u-lower.u,v-lower.v)/Math.max(.25,(level.height-lower.height)/1000);
    const thickness=part.top-part.base;
    let type;
    if (tall) type=Cb;
    else if (widespreadRain) type=Ns;
    else if (part.band===2) {
      if (cellular && thickness<2800 && !(speed>32 && shear>5)) type=Cc;
      else if (part.cover>=.65 && !cellular && (part.broadLift>0 || thickness>850)) type=Cs;
      else type=Ci;
    } else if (part.band===1) {
      type=cellular ? Ac : As;
    } else if (peak) type=Cu;
    else type=part.convection>.10 ? Sc : St;
    // For a continuous precipitating deck use its whole vertical extent for
    // the vertical shape, retaining each band's reported contribution.
    const deep=type===Cb || type===Ns;
    const shared=join && part.band<2 && !deep;
    const bottom=deep || shared ? deck.base : part.base;
    const top=deep ? deck.top : shared ? deck.parts[1].top : part.top;
    if (deck.fog && part===first && !deep && thickness<1000) type=St;
    const anvil=tall && last.topT<-36 && Math.hypot(column.profile[last.level].u-column.profile[first.level].u,
      column.profile[last.level].v-column.profile[first.level].v)>12;
    const wave=[Cc,Cs,Ac,Sc].includes(type) && level.w>.035 ? waveAxis(level) : null;
    const connected=coupling>0 && part.band<2 && part.base<deck.base+depthSum;
    return {...part,type,bottom,ceiling:top,driftBase:deck.base,
      coreTop:shared ? coreTop : top,
      flowAngle:connected ? Math.atan2(meanV,meanU) : NaN, coupling:connected ? coupling : 0,
      terrain:column.height,fog:deck.fog && part===first,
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
  function sampleColumn(i,j) {
    const key=j*nx+i;
    const point=[west+i*dx,south+j*dy], read=gridSample(fields.surfaceGrid,point);
    const covers=coverKeys.map(k=>read(cover[k]));
    const column=covers.some(v=>v>0 && v<=100) ? columnAt(fields,point) : null;
    let result=[];
    if (column) {
      const backgroundAt=surroundingAscent(fields,point);
      const candidates=cloudEnvelopes(column,covers,model);
      const decks=[];
      for (const candidate of candidates) {
        let deck;
        for (const part of candidate.parts) {
          const evidence=layerEvidence(column,part.base,part.top,backgroundAt);
          Object.assign(part,evidence);
          // An extremely thin, dry interval is a poor base for reported
          // fragments. Let the parcel-based placement below evaluate them.
          if (part.band===0 && covers[0]>0 && covers[0]<=25 && evidence.moist<.18 && part.top-part.base<25 &&
              part.base-column.height<=1000.01) { deck=null; continue; }
          if (!deck) {
            deck={base:part.base,top:part.top,parts:[],fog:candidate.fog && part===candidate.parts[0]};
            decks.push(deck);
          }
          deck.parts.push(part);
          deck.top=part.top;
        }
      }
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
      result=decks.flatMap(deck=>classifyDeck(deck,column,column.rain/fields.rainHours,waveAxis));
      for (const part of scatteredParts(column,covers,model,decks)) {
        Object.assign(part,layerEvidence(column,part.base,part.top,backgroundAt));
        if (part.band===0 && !part.uncertain) part.type=part.convection>=.45 ? Cu : part.convection>.10 ? Sc : St;
        if (part.band===1) part.type=part.convection>=.25 ? Ac : As;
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
      // Include both end points of each intersected model interval.
      for (let n=1;n<column.profile.length && result.length;n++) {
        const a=column.profile[n-1],b=column.profile[n];
        if (!result.some(p=>b.height>=p.base && a.height<=p.top)) continue;
        a.focus??=focusAt(a.w,backgroundAt(a));
        b.focus??=focusAt(b.w,backgroundAt(b));
      }
      result.sort((a,b)=>a.top-b.top);
    }
    return {column,parts:result};
  }
  function sample(i,j) {
    const key=j*nx+i;
    if (cache.has(key)) return cache.get(key);
    const result=sampleColumn(i,j).parts;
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
  return {sample,sampleColumn,bandWind,lowAscent,environment:point=>stormEnvironment(fields,point),upperGrid:fields.upperGrid,west,south,dx,dy,nx,ny};
}

export function cloudLabel(p) {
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
// Filaments, relative cell size, extinction and albedo.
const cloudStyles=[
  [1,.10,.42,.96], [0,.06,.75,.98], [.32,.50,.53,.98],
  [0,.45,1.55,.91], [.07,.65,1.6,.83], [0,.92,3.5,.70],
  [.06,.76,2.2,.92], [0,.32,1.7,.95], [0,.56,2.65,.93], [.08,1,3.9,.77],
];
export const cloudStride=26;
function appearance(part) {
  const [fibre,size,k,shade]=cloudStyles[part.type];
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
    1.85*(part.core ?? 0)+1.15*(part.coreLift ?? 0)+.45*lifted);
  // A streak has the same axis when the wind turns by 180 degrees.
  const depth=Number.isFinite(part.top-part.base) ? part.top-part.base : 600;
  const scale=clamp(size*.63+.25*depth/(depth+700)+.19*lifted+(part.developed ? .1 : 0),0,1);
  const convection=part.convection ?? 0;
  const filament=fibre+(1-fibre)*Math.max(.46*(part.jet ?? 0),.65*(part.orographic ?? 0));
  return [(1-convection)*filament,convection*(1-convection),convection*convection,scale,
    Number.isFinite(part.angle) ? Math.cos(2*part.angle) : 0,
    Number.isFinite(part.angle) ? Math.sin(2*part.angle) : 0,extinction,shade];
}

// A geographic extinction field shared by every viewing distance. Each texel
// contains the path integral in its altitude interval, including partial thin
// decks. Interpolation in height and on the horizontal grid has no tile faces.
const altitudeBins=64, atlasSide=8;
const binHeight=i=>-500+24500*(.28*i/altitudeBins+.72*(i/altitudeBins)**2);
// Relative optical depth per kilometre. The anchors describe appearance
// before the whole column is scaled to the reported total opacity.
function moistureDepth(wet) {
  const opacity=.95-.25*clamp(wet-1,0,1)-.50*clamp(wet-2,0,1)-.12*clamp(wet-3,0,1);
  return -Math.log1p(-opacity);
}

// Shallow broken cloud under a resolved lid. The wind within a 100 m
// cloud can be almost uniform. Include the mixed air feeding it, stopping
// BEFORE the inversion. Do not use a wind from the dry free troposphere.
function cappedRoll(part,column) {
  if (part.band!==0 || part.fog || part.wave || part.cover>.55 ||
      part.ceiling-part.bottom>750 || part.base-column.height>1800) return null;
  const levels=column.profile;
  let start,du=0,dv=0,path=0,sumU=0,sumV=0;
  for (let i=1;i<levels.length;i++) {
    const a=levels[i-1],b=levels[i];
    const depth=a.height-column.height;
    if (b.gapBelow || depth>2300 || !Number.isFinite(a.temperature+b.temperature+
        a.humidity+b.humidity+a.u+a.v+b.u+b.v)) break;
    if (start && a.height>start.height && depth>350 && a.height>=part.base-100 &&
        b.temperature>a.temperature+.25 && b.humidity<a.humidity-12) {
      if (part.top>b.height || a.humidity<42 || part.top<a.height-600) break;
      const lapse=1000*(start.temperature-a.temperature)/(a.height-start.height);
      const meanU=sumU/(a.height-start.height),meanV=sumV/(a.height-start.height);
      const speed=Math.hypot(meanU,meanV),delta=Math.hypot(du,dv);
      const gain=clamp((lapse-4.5)/3.5,0,1)*clamp((speed-2)/3,0,1)*
        clamp((.55-part.cover)/.3,0,1)*clamp((750-part.top+part.base)/350,0,1);
      if (!(gain>.05)) break;
      // Treat the directions as axes, not arrows. Prefer a coherent
      // turn across multiple upper-air intervals. Vanishing or reversing
      // shear leaves the direction of the mean flow as the weaker prior.
      const shear=clamp((delta-.45)/.9,0,1)*clamp((delta/Math.max(path,.01)-.5)*2,0,1);
      const w=Math.min(.84,shear);
      const u=Math.atan2(meanV,meanU)*2,v=Math.atan2(dv,du)*2;
      const x=(1-w)*Math.cos(u)+w*Math.cos(v),y=(1-w)*Math.sin(u)+w*Math.sin(v);
      const weight=gain*(.60+.38*shear);
      return {x:x*weight,y:y*weight,depth};
    }
    if (b.temperature>a.temperature+.25) break;
    if (!start) start=b;
    else {
      sumU+=(b.u+a.u)*.5*(b.height-a.height);
      sumV+=(b.v+a.v)*.5*(b.height-a.height);
      du+=b.u-a.u; dv+=b.v-a.v;
      path+=Math.hypot(b.u-a.u,b.v-a.v);
    }
  }
  return null;
}

// A local updraft and an overlying bank of cloud can coexist. Diagnose
// the rooted part separately from the full moist envelope. The top may
// enter an adjoining humid interval but cannot jump a gap or inversion.
function turretProfile(parts,column) {
  let best=null;
  for (const root of parts) {
    if (root.fog || root.scattered || root.band===2 || root.type===Ns ||
        !(root.convection>.09) || root.moist<.2) continue;
    let roof=root.top;
    for (const p of parts) {
      if (p===root || Math.abs(p.base-roof)>.01 || p.moist<.20 ||
          (p.band===2 && root.type!==Cb)) continue;
      roof=p.top;
    }
    let lastLift=root.base;
    for (let i=1;i<column.profile.length;i++) {
      const a=column.profile[i-1],b=column.profile[i];
      if (b.height<root.base) continue;
      if (a.height>=roof) break;
      const dz=b.height-a.height;
      if (b.gapBelow || !Number.isFinite(a.wet+b.wet) ||
          b.temperature-a.temperature>Math.max(.45,.002*dz)) {
        roof=Math.min(roof,a.height); break;
      }
      if (b.focus>.12 && b.w>0 && saturationDeficit(b.temperature,b.wet)<.24)
        lastLift=Math.min(b.height,roof);
      // Momentum can carry a rising element into the next moist interval.
      // Do not send it through a deep weakly rising or stable layer.
      const reach=clamp(.85*(lastLift-root.base)+360,450,1550);
      if (b.height>lastLift+reach && lastLift>root.base) {
        roof=Math.min(roof,lastLift+reach); break;
      }
    }
    if (lastLift<=root.base) continue;
    const depth=roof-root.base;
    const weight=clamp((root.convection-.09)/.25,0,1)*clamp((depth-440)/680,0,1);
    if (weight>.08 && (!best || weight>best.weight))
      best={base:root.base,depth,weight,anvil:root.anvil};
  }
  return best;
}

// Keep a horizontal axis distinct from displacement. Parallel rows need
// persistent flow through the shallow layer. A turning profile can bend
// individual turrets without organising them into parallel streets.
function organisation(part,column) {
  const z=Math.max(part.base,column.height+10);
  const u=atHeight(column,z,'u'),v=atHeight(column,z,'v');
  const a=atHeight(column,part.top,'u'),b=atHeight(column,part.top,'v');
  const speed=Math.hypot(u+a,v+b)/2;
  const alignment=(u*a+v*b)/Math.max(.01,Math.hypot(u,v)*Math.hypot(a,b));
  const shear=Math.hypot(a-u,b-v)*1000/Math.max(200,part.top-z);
  const strength=clamp((speed-5)/3,0,1)*clamp((alignment-.72)/.25,0,1);
  const lapse=(atHeight(column,z,'temperature')-atHeight(column,part.top,'temperature'))*
    1000/Math.max(100,part.top-z);
  const coherent=part.band===0 && !part.fog && !part.uncertain && Number.isFinite(strength+lapse)
    ? strength*(.58+.33*clamp(shear/5,0,1))*clamp((lapse-1)/4,0,1)*clamp((part.top-z)/300,0,1) : 0;
  if (part.coupling && !part.fog && !part.wave) {
    const gain=part.coupling*(.52+.24*clamp(shear/6,0,1));
    if (Number.isFinite(gain)) return [gain*Math.cos(2*part.flowAngle),gain*Math.sin(2*part.flowAngle)];
  }
  const rows=part.motifs?.[2] || 0;
  const axis=rows>coherent || part.band===2 || part.wave ? part.angle : Math.atan2(v+b,u+a);
  const gain=Math.max(rows,coherent,part.jet||0,part.wave ? .6 : 0);
  return Number.isFinite(axis) ? [gain*Math.cos(2*axis),gain*Math.sin(2*axis)] : [0,0];
}

function storeCloudProfile(volume,shape,bounds,width,height,x,y,parts,column,values,turret) {
  values.fill(0);
  let columnDepth=0;
  for (const part of parts) {
    const roll=cappedRoll(part,column);
    // A break in a stratiform deck does not imply a field of small cumuli.
    // Encode layer continuity even in weak ascent or after ascent has ceased.
    // Preserve organised bands, and let a separately diagnosed core protrude.
    const stratiform=part.type===St || part.type===As || part.type===Ns || part.type===Cs;
    const continuity=part.fog ? 1 : stratiform ? (part.wave || roll ? .47 : .84)
      : part.type===Ci || part.uncertain ? .38 : 0;
    const embedded=turret && part.top>turret.base && part.base<turret.base+turret.depth
      ? clamp((part.cover-.62)/.22,0,1)*clamp((part.outerLift-.12)/.50,0,1) : 0;
    const [axisX,axisY]=roll ? [roll.x,roll.y] : organisation(part,column);
    const anchor=Math.max(column.height+10,part.driftBase ?? part.base);
    const lower=parts.find(p=>p.band===0 && Math.abs(p.top-part.base)<.01);
    // Only a connected, moist continuation can receive a plume from below.
    const plume=lower && part.band===1 && !lower.fog && lower.convection>.08 &&
      part.moist>.23 && part.baseT<=lower.baseT ? lower.convection : 0;
    const u=atHeight(column,anchor,'u'),v=atHeight(column,anchor,'v');
    const first=Math.max(0,Math.floor(altitudeBins*(Math.sqrt(.28**2+2.88*Math.max(0,(part.base+500)/24500))-.28)/1.44));
    for (let k=first;k<altitudeBins && binHeight(k)<part.top;k++) {
      const lo=binHeight(k), hi=binHeight(k+1);
      const base=Math.max(lo,part.base), top=Math.min(hi,part.top);
      if (top<=base) continue;
      const z=(base+top)*.5;
      // Evaluate height at the bin centre, even for a partial bin. The
      // ray reconstructs h at its actual altitude, resolving thin edges.
      const slope=1000/Math.max(90,part.ceiling-part.bottom);
      const h=.5+(.5*(lo+hi)-.5*(part.bottom+part.ceiling))*.001*slope;
      const wet=atHeight(column,z,'wet');
      if (!Number.isFinite(wet)) continue;
      // One minute is a displacement scale, never a parcel transit time.
      // Retain intermediate turns. Limit displacement of thin, torn layers.
      const du=atHeight(column,z,'u')-u,dv=atHeight(column,z,'v')-v;
      const limit=Math.min(2.4,(part.ceiling-anchor)*.00072);
      const drift=Number.isFinite(du+dv) ? Math.min(.06,Math.max(0,limit)/Math.max(.01,Math.hypot(du,dv))) : 0;
      const local=atHeight(column,z,'focus');
      const lift=Number.isFinite(local) ? local : part.convection;
      const continuation=plume*clamp(1-(z-part.base)/Math.max(450,part.coreTop-part.base),0,1);
      const core=part.fog ? 0 : clamp(Math.max(continuation,.54*part.convection+.46*lift),0,1);
      const deficit=saturationDeficit(atHeight(column,z,'temperature'),wet);
      const fringe=part.scattered || part.band===2 ? 1 : clamp((.33-deficit)/.19,.08,1);
      const tail=z>part.coreTop ? 1-.85*clamp((z-part.coreTop)/900,0,1) : 1;
      const extinction=part.cover*moistureDepth(wet)*fringe*tail*(top-base)/1000;
      columnDepth+=extinction;
      const n=10*k;
      values[n]+=extinction;
      values[n+1]+=extinction*h;
      // Signed response. Broad ascent flattens a deck where a local
      // core is absent, while a resolved peak keeps its own shape.
      const sheet=Math.max(continuity,clamp((part.broadLift||0)*2.4,0,1)*clamp(1-core/.08,0,1));
      // The separate column map retains the tower even when the
      // surrounding moist layer is stratiform. Sparse cloud, missing
      // neighbours and unrelated upper-level sheets add no background.
      values[n+2]+=extinction*((1-embedded)*(core-sheet)-embedded);
      if (drift) {
        values[n+3]+=extinction*drift*du;
        values[n+4]+=extinction*drift*dv;
      }
      values[n+5]+=extinction*axisX;
      values[n+6]+=extinction*axisY;
      values[n+7]+=extinction*part.cover;
      values[n+8]+=extinction*slope;
      // Mutually exclusive in a layer. Negative encodes the mixed-layer
      // depth for shallow rows and positive the jet's influence on ice.
      values[n+9]+=extinction*(roll ? -roll.depth/2400 : part.jet || 0);
    }
  }
  for (let k=0;k<altitudeBins;k++) {
    const n=10*k,sigma=values[n];
    if (!sigma) continue;
    const i=4*((y+(k>>3)*height)*width*atlasSide+x+(k%atlasSide)*width);
    bounds[i]=Math.round(255*values[n+7]/sigma);
    bounds[i+1]=Math.round(255*Math.sqrt(.09*values[n+8]/sigma));
    bounds[i+2]=128+Math.round(127*values[n+9]/sigma);
    bounds[i+3]=255;
    const share=Math.round(65535*sigma/columnDepth);
    volume[i]=share>>8;
    volume[i+1]=share&255;
    volume[i+2]=Math.round(255*clamp((values[n+1]/sigma+2)/5,0,1));
    volume[i+3]=128+Math.round(127*clamp(values[n+2]/sigma,-1,1));
    // Signed offset (20 m/step) and doubled-angle row orientation.
    for (let j=0;j<4;j++) shape[i+j]=128+Math.round((j<2?50:127)*values[n+3+j]/sigma);
  }
}

// Column opacity uses every native Surface cell. The much slower diagnosis of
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
  // Two maps in one texture retain the eight WebGL 1 sampler limit.
  const attenuation=new Uint8Array(form.length), motifs=new Uint8Array(2*form.length);
  const volume=new Uint8Array(width*height*altitudeBins*4);
  const shape=new Uint8Array(volume.length).fill(128);
  const bounds=new Uint8Array(volume.length);
  const profileScratch=new Float32Array(altitudeBins*10);
  let volumeTop=0;
  const volumeTypes=new Set();
  const cells=width*height, patterns=new Uint8Array(cells), shield=new Uint8Array(cells);
  const systems=new Uint8Array(cells),cores=new Uint8Array(cells), highAngle=new Float32Array(cells).fill(NaN);
  const lightRain=new Uint8Array(cells), ceilings=new Float32Array(cells);
  let slice=performance.now();
  for (let y=0;y<height;y++) {
    if (performance.now()-slice>16) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return null;
      slice=performance.now();
    }
    for (let x=0;x<width;x++) {
      const i=Math.min(field.nx-1,x*strideX),j=Math.min(field.ny-1,y*strideY);
      const {column,parts}=field.sampleColumn(i,j);
      const turret=parts.length && turretProfile(parts,column);
      if (parts.length) {
        storeCloudProfile(volume,shape,bounds,width,height,x,y,parts,column,profileScratch,turret);
        for (const part of parts) {
          volumeTop=Math.max(volumeTop,part.top);
          volumeTypes.add(cloudLabel(part));
        }
      }
      if (turret) {
        // Premultiply physical dimensions by support so the cell edge
        // fades instead of forcing a tower to collapse into the ground.
        const {base,depth,weight,anvil}=turret;
        motifs.set([(base+500)/12000,depth/24000,1,anvil ? 1 : 0]
          .map(v=>Math.round(255*weight*clamp(v,0,1))),form.length+4*(y*width+x));
      }
      const cell=y*width+x, signature=[0,0,0,0];
      const values=Array(8).fill(0);
      let bestPattern=0;
      let sum=0,transmission=1,largestBand=0;
      let weightedTop=0,broadLift=0,jetWeight=0;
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
        if (!(fraction>0 && fraction<=1) || parts.some(p=>p.band===band)) continue;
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
        largestBand=Math.max(largestBand,part.cover);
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
        broadLift+=weight*(part.broadLift ?? 0);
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
      optics.set([.5+.5*values[4],.5+.5*values[5],broadLift/sum,Math.min(1,jetWeight/sum)].map(v=>Math.round(v*255)),offset);
      // Optical shading, fallback amount for missing totals, and top height.
      attenuation.set([1-transmission,largestBand,Math.max(0,...parts.map(p=>p.cover)),
        weightedTop/sum/16000
      ].map(v=>Math.round(255*clamp(v,0,1))),offset);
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
      const x=clamp((grid[0]+grid[2]*i-styleGrid[0])/styleGrid[2],0,width-1);
      const lo=Math.floor(y)*width, hi=Math.ceil(y)*width;
      const top=Math.max(ceilings[lo+Math.floor(x)],ceilings[lo+Math.ceil(x)],
        ceilings[hi+Math.floor(x)],ceilings[hi+Math.ceil(x)]) || (amount[k] ? 13000 : 0);
      amount[k+1]=Math.ceil(clamp(top/24000,0,1)*255);
      maxCeiling=Math.max(maxCeiling,amount[k+1]*24000/255);
    }
  }
  return {grid,amount,styleGrid,form,optics,attenuation,motifs,patterns,systems,maxCeiling,volume,shape,bounds,volumeTop,volumeTypes,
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
    pixels[offset]=Math.round(255*Math.sqrt(Math.max(0,1-1.7*d)));
  }
  // Green carries a tileable 3-D cellular field. Thirty samples plus a
  // wrap gutter on each side give continuous filtering across slice edges.
  const count=5,sites=Array.from({length:count**3},()=>[jitter(),jitter(),jitter()]);
  const wrap=n=>(n+count)%count;
  for (let k=0;k<30;k++) for (let j=0;j<32;j++) for (let i=0;i<32;i++) {
    const x=(i+29)%30/6,y=(j+29)%30/6,z=k/6;
    let d=2;
    for (let a=Math.floor(x)-1;a<=Math.floor(x)+1;a++)
      for (let b=Math.floor(y)-1;b<=Math.floor(y)+1;b++)
        for (let c=Math.floor(z)-1;c<=Math.floor(z)+1;c++) {
          const p=sites[wrap(a)+count*(wrap(b)+count*wrap(c))];
          d=Math.min(d,(x-a-p[0])**2+(y-b-p[1])**2+(z-c-p[2])**2);
        }
    const index=((k>>3)*32+j)*size+(k%8)*32+i;
    pixels[4*index+1]=Math.round(255*Math.exp(-3.15*d));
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
uniform float hasAmount, overviewAlpha, eyeAltitude, distantColumn;
uniform vec2 columnAngle; // located cover, residual with no diagnosed height

vec4 cloudMap(vec2 uv,float row) {
  vec2 edge=.5/profileSize;
  vec2 p=clamp(uv,edge,1.-edge);
  return texture2D(overviewMotifs,vec2(p.x,.5*(row+p.y)));
}
// Use the same share in the projection and its volume complement.
// Where a profile cannot locate the reported cover there is no volume
// to take over. Fade that fraction later without inventing an altitude.
float columnWeight(vec2 uv,vec2 styleUV) {
  vec4 mapped=texture2D(cloudAmount,uv);
  float top=mapped.g*24.;
  float weight=columnAngle.x;
  if (columnAngle.y>weight) {
    float located=texture2D(overviewAttenuation,styleUV).b;
    float support=clamp(located*mapped.a/max(.001,mapped.r*2.55),0.,1.);
    weight=mix(columnAngle.y,weight,support);
  }
  return weight*smoothstep(top+.35,top+1.65,eyeAltitude);
}

// A missing native total is distinct from a reported clear cell.
float columnAmount(vec2 uv,vec2 styleUV,vec4 cell) {
  if (cell.a<.5) return texture2D(overviewAttenuation,styleUV).g;
  if (cell.r==0.) return 0.;
  vec4 amount=texture2D(cloudAmount,uv);
  return clamp(amount.r*2.55/max(.001,amount.a),0.,1.);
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

// Two irregular scales produce connected crowns with sunward highlights.
float crownHeight(vec2 p) {
  vec4 broad=texture2D(cloudPattern,p*.0029+.17);
  float small=texture2D(cloudPattern,p*.0073+vec2(broad.a,broad.r)*.085).r;
  return broad.r*broad.r*(.38+.30*broad.a)+.32*small*small;
}
float crownLight(vec2 p,float convection) {
  if (convection<.005) return 0.;
  vec2 warp=vec2(noiseAt(p*.0021),noiseAt(p*.0021+.37))-.5;
  vec2 centre=p+warp*22.;
  vec2 light=mix(vec2(-.65,.45),sun.xy,solarLight);
  float behind=crownHeight(centre-2.*light);
  float ahead=crownHeight(centre+2.*light);
  return convection*(.38*(.5*(behind+ahead)-.45)+1.05*(behind-ahead));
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

vec2 cloudSample(vec2 point,float h,float cover) {
  float weight=max(.00001,cloudBox.w);
  vec4 optics=cloudOptics/weight, form=cloudMaterial/weight;
  vec2 shape=cloudStructure(point,h,form,optics,glyph/weight,cloudForm.x/weight);
  float relief=patternRelief(point,cloudMotifs/weight,optics.xy,form.w);
  shape.y=clamp(shape.y+.22*relief,.06,1.);
  shape.x=clamp(shape.x+.5*relief,0.,1.);
  float vertical=smoothstep(0.,.045,h)*(1.-smoothstep(shape.y-.13,shape.y+.03,h));
  float light=optics.w*(.55+.43*h)+.23*(shape.x-.45);
  return vec2(cover*vertical*optics.z*(.45+1.25*shape.x),light);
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
  vec4 cell=texture2D(cloudAmount,(floor(nativeUV*amountSize)+.5)/amountSize);
  if (cell.a<.5) return vec4(0.);
  vec2 uv=formUV.xy+localPoint*formUV.zw;
  float column=columnWeight(nativeUV,uv);
  float amount=columnAmount(nativeUV,uv,cell);
  if (column<=0. || amount<=0.) return vec4(0.);
  vec4 attenuation=texture2D(overviewAttenuation,uv);
  // Near the cloud, perspective rays also handle the nadir view. Retain
  // only the residual forecast cover that has no supported 3-D position.
  float unplaced=clamp((amount-attenuation.b)/max(.001,1.-attenuation.b),0.,1.);
  amount=mix(unplaced,amount,distantColumn);
  if (amount<=0.) return vec4(0.);
  vec4 form=texture2D(overviewForm,uv),optics=texture2D(overviewOptics,uv);
  optics.xy=2.*optics.xy-1.;
  vec2 point=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 threads=streaks(point,optics.xy);
  vec4 motifs=cloudMap(uv,0.);
  float alignment=clamp(form.x+motifs.z+motifs.w,0.,1.);
  float relief=patternRelief(point,motifs,optics.xy,form.w);
  float detail=mix(noiseAt(point*.006),threads.x,alignment);
  if (optics.w>.005) detail=mix(detail,jetFibres(point,uv,optics.xy),optics.w);
  // Texture shades the connected sheet. Only the model field sets its alpha.
  float opacity=column>=1. ? 1.-pow(1.-amount,cloudDetail)
    : 1.-pow(max(.001,1.-amount),cloudDetail*column);
  // Estimate illumination of the optically dominant cloud top. Neighbour
  // heights are in km and the offsets are in the same horizontal units.
  vec2 toward=sun.xy*6.;
  vec4 ahead=texture2D(overviewAttenuation,uv+toward*formUV.zw);
  vec4 behind=texture2D(overviewAttenuation,uv-toward*formUV.zw);
  float slope=(behind.a-ahead.a)*16./12.;
  slope*=smoothstep(0.,.04,min(attenuation.a,min(ahead.a,behind.a)));
  float direct=clamp(sun.z+slope*length(sun.xy),0.,1.);
  float skyLight=mix(.84,.45+.48*sqrt(direct),solarLight);
  float convection=clamp(form.y+form.z,0.,1.);
  float contrast=(.09-.04*optics.z)*(detail-.5)+.05*relief+crownLight(point,convection);
  vec3 cloudColor=mix(vec3(.77,.84,.92),vec3(1.,.99,.97),.24+.65*attenuation.r);
  return vec4(cloudColor*cloudLight*(skyLight+contrast),overviewAlpha*opacity);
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
  if (hasAmount>.5 && columnAngle.y>0.)
    volumeWeight-=columnWeight(amountUV.xy+localPoint*amountUV.zw,formUV.xy+localPoint*formUV.zw);
  if (volumeWeight<=0.) discard;
  float through=1., light=0.;

  vec2 origin=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 ray=direction.xy*vec2(cloudXScale,1.)*(inside ? -1. : 1.);
  for (int i=0;i<8;i++) {
    float t=(float(i)+.5)*path/8.;
    vec2 xy=localPoint+t*direction.xy*(inside ? -1. : 1.);
    if (all(lessThan(abs(xy-innerCenter),innerExtent))) continue;
    float h=clamp(cloudForm.y+(ink.z+t*travel.z)*cloudForm.z,0.,1.);
    float cover=cloudBox.w;
    if (hasAmount>.5) {
      vec2 uv=amountUV.xy+xy*amountUV.zw;
      if (any(lessThan(uv,vec2(0.))) || any(greaterThanEqual(uv,vec2(1.)))) continue;
      vec4 cell=texture2D(cloudAmount,(floor(uv*amountSize)+.5)/amountSize);
      cover=min(cover,columnAmount(uv,formUV.xy+xy*formUV.zw,cell));
    }
    if (cover<=0.) continue;
    vec2 cloud=cloudSample(origin+t*ray,h,cover);
    float absorb=1.-exp(-cloud.x*(path/8.)*cloudDetail);
    light+=through*absorb*cloud.y;
    through*=1.-absorb;
    if (through<.015) break;
  }
  float opacity=1.-through;
  if (opacity<.004) discard;
  return vec4(vec3(.94,.965,1.)*cloudLight*(light/opacity),alpha*volumeWeight*opacity);
}`;
