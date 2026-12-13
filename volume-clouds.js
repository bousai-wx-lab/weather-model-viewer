import { columnPatterns, oceanGrid, organisedShields, patternNames, stormEnvironment } from './volume-cloud-patterns.js?v=cloud-streets-v21';
// Diagnostic envelopes in metres above sea level. A gap in the model profile
// ends an envelope. Texture inside the envelope represents unresolved structure.
import { gridSample } from './layers.js?v=gsm-native-times';
import { atHeight, clamp, columnAt, earthRadius, geometricWind, KM_LAT } from './volume-data.js?v=cloud-ascent-texture';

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
export const jetCirrusLabel='巻雲（高度推定）';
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
    const deep=type===Cb || type===Ns;
    const shared=join && part.band<2 && !deep;
    // Adjacent pressure bands contribute to a single physical deck. They
    // may differ in wetness and wind without restarting at a new cloud base.
    const bottom=deck.base,top=deck.top;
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

// MSM reports a high cloud fraction even where the ice is above the
// highest humidity level. Estimate only the unrepresented part of that
// signal, inside the cold jet. Never extrapolate a humidity measurement.
function jetCirrus(profile,parts,fraction) {
  const level=profile.findIndex(p=>p.pressure===250);
  const a=profile[level-1], b=profile[level], c=profile[level+1];
  if (a?.pressure!==300 || c?.pressure!==200 || b.gapBelow || c.gapBelow ||
      !(a.humidity>=0 && a.humidity<=100) ||
      !Number.isFinite(a.temperature+b.temperature+c.temperature+a.u+a.v+b.u+b.v+c.u+c.v) ||
      !(a.temperature>b.temperature && b.temperature>c.temperature)) return;
  const jet=jetAlignment(b.u,b.v,[a,b,c]);
  const cold=clamp((-b.temperature-28)/15,0,1);
  // Taper the estimate as the diagnosed ice layer deepens. A km of
  // near-saturated cloud or a thick deck needs no additional extinction.
  let resolved=0;
  for (const p of parts) {
    if (p.band!==2) continue;
    if (p.scattered || p.type===Cb || p.type===Ns) return;
    resolved+=(p.top-p.base)*(1+.9*p.moist);
  }
  const support=cold*jet*clamp(1-resolved/1800,0,1);
  if (!(support>0)) return;
  // Constrain the sheet to adjacent model levels. Its optical path is
  // divided over the intersected bins, independent of camera and scale.
  const shear=Math.hypot(c.u,c.v)-Math.hypot(a.u,a.v);
  const centre=b.height+240*clamp(shear/24,-1,1);
  const radius=350+510*fraction;
  const base=Math.max(a.height,centre-radius), top=Math.min(c.height,centre+radius);
  if (top-base<100) return;
  return {band:2,type:Ci,level,base,top,bottom:base,ceiling:top,coreTop:top,
    cover:fraction,jet,angle:Math.atan2(b.v,b.u),convection:0,outerLift:0,moist:0,
    inferredTau:2.08*fraction*support};
}

export function estimateClouds(fields, model, cover, coast, total=cover.cloud_total, totalGrid) {
  const [west,south,dx,dy,nx,ny]=fields.surfaceGrid;
  const [,,ux,uy]=fields.upperGrid, cache=new Map();
  const ocean=oceanGrid(coast,fields.surfaceGrid);
  totalGrid??=fields.surfaceGrid;
  const limitedHumidity=model==='msm' && total?.length===totalGrid[4]*totalGrid[5] &&
    fields.air.relative_humidity_300hPa &&
    !fields.levels.some(p=>p<300 && fields.air['relative_humidity_'+p+'hPa']);
  const sameGrid=limitedHumidity && totalGrid.every((v,i)=>Math.abs(v-fields.surfaceGrid[i])<1e-8);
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
      if (limitedHumidity && covers[2]>0 && covers[2]<=100) {
        const amount=sameGrid ? total[key] : gridSample(totalGrid,point)(total);
        if (amount>0 && amount<=100) {
          const cirrus=jetCirrus(column.profile,result,Math.min(amount,covers[2])/100);
          if (cirrus) result.push(cirrus);
        }
      }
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
  function lowAscent(i,j) {
    const value=gridSample(fields.upperGrid,[west+i*dx,south+j*dy])(fields.air.vertical_velocity_925hPa);
    return Number.isFinite(value) && value<-.02;
  }
  return {sample,sampleColumn,lowAscent,environment:point=>stormEnvironment(fields,point),upperGrid:fields.upperGrid,west,south,dx,dy,nx,ny};
}

export function cloudLabel(p) {
  if (p.inferredTau) return jetCirrusLabel;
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

// A geographic extinction field shared by every viewing distance. Each texel
// contains the path integral in its altitude interval, including partial thin
// decks. Interpolation in height and on the horizontal grid has no tile faces.
const altitudeBins=64, atlasSide=8;
const binHeight=i=>-500+24500*(.28*i/altitudeBins+.72*(i/altitudeBins)**2);
// Relative extinction per kilometre, bounded by 3. The model supplies
// dew-point depression rather than condensed water or droplet radius.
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
      return {x:x*weight,y:y*weight,weight:Math.hypot(x,y)*weight};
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

// An individual roll need not be resolved by the pressure-level omega.
// Use the mixed layer feeding the cloud as well as the cloudy interval:
// a shallow deck may lie entirely between two pressure surfaces.
function streetAxis(part,column) {
  if (part.band!==0 || part.fog || part.wave || part.uncertain || part.type===Ns ||
      !(part.moist>.15) || part.ceiling-column.height>4000) return null;
  const top=part.top, base=Math.max(column.height+100,part.base-450);
  const depth=top-base;
  if (depth<200 || column.profile.some((p,i)=>i && p.gapBelow &&
      p.height>base && column.profile[i-1].height<top)) return null;
  const lapse=(atHeight(column,base,'temperature')-atHeight(column,top,'temperature'))*1000/depth;
  const u=atHeight(column,base,'u'), v=atHeight(column,base,'v');
  const a=atHeight(column,top,'u'), b=atHeight(column,top,'v');
  // Include turns between the endpoints. A veering wind can bend a
  // plume even when it cannot sustain parallel rolls through the layer.
  let x=0,y=0,path=0,lastZ=base,lastU=u,lastV=v,turn=1;
  const startSpeed=Math.hypot(u,v);
  for (const level of column.profile) {
    if (level.height<=base) continue;
    const end=level.height>=top;
    const z=end ? top : level.height,du=end ? a : level.u,dv=end ? b : level.v;
    x+=(du+lastU)*.5*(z-lastZ); y+=(dv+lastV)*.5*(z-lastZ);
    path+=Math.hypot(du-lastU,dv-lastV);
    turn=Math.min(turn,(u*du+v*dv)/Math.max(.01,startSpeed*Math.hypot(du,dv)));
    lastZ=z; lastU=du; lastV=dv;
    if (end) break;
  }
  const speed=Math.hypot(x,y)/depth;
  if (!Number.isFinite(lapse+speed+turn+path) || lastZ<top) return null;
  const delta=Math.hypot(a-u,b-v), shear=delta*1000/depth;
  const aligned=clamp((delta/Math.max(.01,path)-.35)/.55,0,1);
  const mixing=clamp((lapse-3.3)/3.6,0,1)*clamp((part.moist-.15)/.39,0,1);
  const flow=clamp((speed-4)/7,0,1)*clamp((turn-.75)/.21,0,1);
  const shallow=clamp((4000-part.ceiling+column.height)/1800,0,1);
  const support=.46+.28*aligned*clamp(shear/5,0,1)+.26*(part.cooling || 0);
  const weight=flow*mixing*shallow*support*(1-.72*clamp((part.cover-.7)/.3,0,1));
  if (!(weight>.015)) return null;
  const angle=2*Math.atan2(y,x);
  return {x:weight*Math.cos(angle),y:weight*Math.sin(angle),weight};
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
  const iceFlow=part.band===2 && Number.isFinite(strength) ? .68*strength : 0;
  const gain=Math.max(rows,coherent,iceFlow,part.jet||0,part.wave ? .6 : 0);
  return Number.isFinite(axis) ? [gain*Math.cos(2*axis),gain*Math.sin(2*axis)] : [0,0];
}

// A switch from low to middle or middle to high cloud amount can fall
// inside one uninterrupted humid layer. Blend the diagnosed properties
// there, in metres. Keep the optical integral and the geometric height
// coordinate. Empty intervals and the boundary of the deck stay untouched.
const binMidpoints=Array.from({length:altitudeBins},(_,i)=>(binHeight(i)+binHeight(i+1))*.5);
const binWidths=binMidpoints.map((_,i)=>binHeight(i+1)-binHeight(i));
function blendBandBoundary(part,values,scratch) {
  const z=part.base;
  const radius=Math.min(1250,.78*(z-part.bottom),.78*(part.ceiling-z));
  if (!(radius>0)) return;
  const first=binMidpoints.findIndex(height=>height>=z-radius);
  if (first<0) return;
  let end=first,integral=0,filtered=0;
  while (end<altitudeBins && binMidpoints[end]<z+radius) {
    if (!values[14*end]) return;
    integral+=values[14*end++];
  }
  if (end-first<2) return;
  for (let i=first;i<end;i++) {
    const n=14*i;
    const t=(binMidpoints[i]-z)/radius;
    const amount=(1-t*t)**2;
    let weight=0;
    scratch.fill(0,n,n+14);
    for (let j=first;j<end;j++) {
      const distance=Math.abs(binMidpoints[i]-binMidpoints[j])/radius;
      if (distance>=1) continue;
      const w=(1-distance*distance)**2;
      weight+=w*binWidths[j];
      for (let c=0;c<14;c++) scratch[n+c]+=w*values[14*j+c];
    }
    for (let c=0;c<14;c++) scratch[n+c]=values[n+c]*(1-amount)+
      amount*scratch[n+c]*binWidths[i]/weight;
    scratch[n+1]=values[n+1]*scratch[n]/values[n];
    filtered+=scratch[n];
  }
  for (let i=14*first;i<14*end;i++) values[i]=scratch[i]*integral/filtered;
}

function storeCloudProfile(volume,shape,bounds,weather,width,height,x,y,parts,column,values,turret,scratch) {
  values.fill(0);
  let columnDepth=0;
  for (const part of parts) {
    const roll=part.rows;
    const rain=Number.isFinite(part.rainRate) ? clamp(part.rainRate/3,0,1) : 0;
    // A break in a stratiform deck does not imply a field of small cumuli.
    // Encode layer continuity even in weak ascent or after ascent has ceased.
    // Preserve organised bands, and let a separately diagnosed core protrude.
    const stratiform=part.type===St || part.type===As || part.type===Ns || part.type===Cs;
    // A modest contrast adjustment for the simulated image. Keep cover,
    // geometry, fog and continuous rain decks independent of this weight.
    const ice=part.band===2 && (part.type===Ci || part.type===Cs || part.type===Cc);
    const cellular=part.band<2 && !part.fog &&
      (part.type===Cu || part.type===Sc || part.type===Ac || part.type===Cb);
    const continuity=part.fog ? 1 : stratiform ? (part.wave ? .47 : .84)
      : part.type===Ci || part.uncertain ? .38 : 0;
    const embedded=turret && part.top>turret.base && part.base<turret.base+turret.depth
      ? clamp((part.cover-.62)/.22,0,1)*clamp((part.outerLift-.12)/.50,0,1) : 0;
    const [axisX,axisY]=organisation(part,column);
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
      // Even in a partial bin use the centre for the shared height coordinate.
      const slope=1000/Math.max(90,part.ceiling-part.bottom);
      const h=.5+(.5*(lo+hi)-.5*(part.bottom+part.ceiling))*.001*slope;
      // One minute is a displacement scale, never a parcel transit time.
      // Retain intermediate turns. Limit displacement of thin, torn layers.
      const du=atHeight(column,z,'u')-u,dv=atHeight(column,z,'v')-v;
      const limit=Math.min(2.4,(part.ceiling-anchor)*.00072,Math.max(0,z-anchor)*.001);
      const drift=Number.isFinite(du+dv) ? Math.min(.06,Math.max(0,limit)/Math.max(.01,Math.hypot(du,dv))) : 0;
      const local=atHeight(column,z,'focus');
      const lift=Number.isFinite(local) ? local : part.convection;
      // Detached fragments have no connected coreTop.
      const continuation=plume>0 ? plume*clamp(1-(z-part.base)/Math.max(450,part.coreTop-part.base),0,1) : 0;
      const core=part.fog || part.inferredTau ? 0 :
        clamp(Math.max(continuation,.54*part.convection+.46*lift)*(1+.22*rain*part.moist),0,1);
      let extinction,moisture=0;
      if (part.inferredTau) {
        extinction=part.inferredTau*(top-base)/(part.top-part.base);
      } else {
        const wet=atHeight(column,z,'wet');
        const deficit=saturationDeficit(atHeight(column,z,'temperature'),wet);
        if (!Number.isFinite(deficit)) continue;
        moisture=Math.exp(-Math.pow(deficit/.16,1.45));
        const fringe=part.scattered || part.band===2 ? 1 : clamp((.33-deficit)/.19,.08,1);
        const tail=z>part.coreTop ? 1-.85*clamp((z-part.coreTop)/900,0,1) : 1;
        // A grid mean includes air outside the cloudy portion. Preserve
        // fractional cover where the humidity profile still supports a deck.
        const inCloud=moistureDepth(wet)*fringe;
        const opticalWeight=ice ? (part.type===Ci ? 1.15 : 1.10)
          : cellular ? 1-.12*clamp(core/.45,0,1) : 1;
        extinction=part.cover*(inCloud+.30*(1-inCloud/3))*tail*(top-base)/1000*opticalWeight;
      }
      columnDepth+=extinction;
      const n=14*k;
      values[n]+=extinction;
      values[n+1]+=extinction*h;
      // Signed response. Broad ascent flattens a deck where a local
      // core is absent, while a resolved peak keeps its own shape.
      const sheet=Math.max(continuity,clamp((part.broadLift||0)*2.4,0,1)*clamp(1-core/.08,0,1));
      // The rooted profile retains an updraft even when the
      // surrounding moist layer is stratiform. Sparse cloud, missing
      // neighbours and unrelated upper-level sheets add no background.
      const localGrowth=part.band===2 || part.wave ? 0 : clamp(core*part.moist*3,0,1);
      const flatness=Math.max(sheet,embedded)*(1-localGrowth)*(1-(roll?.weight || 0));
      values[n+2]+=extinction*(core-flatness);
      if (drift) {
        values[n+3]+=extinction*drift*du;
        values[n+4]+=extinction*drift*dv;
      }
      values[n+5]+=extinction*axisX;
      values[n+6]+=extinction*axisY;
      values[n+7]+=extinction*part.cover;
      values[n+8]+=extinction*slope;
      // Mutually exclusive in a layer: low rows or upper jet.
      values[n+9]+=extinction*(roll ? -roll.weight : part.jet || 0);
      // Keep the resolved magnitudes as well as the relative peak above
      // neighbouring columns. A broad ascending sheet is not a row of towers.
      const w=atHeight(column,z,'w');
      const rise=Math.max(0,Number.isFinite(w) ? w : part.lift || 0);
      const shear=Number.isFinite(du+dv) ? Math.hypot(du,dv) : 0;
      values[n+10]+=extinction*rise/(.16+rise);
      values[n+11]+=extinction*moisture;
      values[n+12]+=extinction*shear/(8+shear);
      values[n+13]+=extinction*(part.type===Ci ? .94 : part.type===Cs ? .55 : part.anvil ? .38 : 0);
    }
  }
  for (const part of parts) if (part.base>part.bottom+.01)
    blendBandBoundary(part,values,scratch);
  // Optical weight above the sample provides smooth, continuous self-shadow.
  // The integral runs through every connected deck and any overlying ice.
  let upperEdge=0,below=0;
  for (let k=0;k<altitudeBins;k++) {
    const n=14*k,sigma=values[n];
    if (!sigma) continue;
    // A bin contributes up to the centre of the next bin in the
    // ray's interpolated coordinate, not just to its own upper edge.
    upperEdge=binHeight(k+1.5);
    const i=4*((y+(k>>3)*height)*width*atlasSide+x+(k%atlasSide)*width);
    bounds[i]=Math.round(255*values[n+7]/sigma);
    bounds[i+1]=Math.round(255*Math.sqrt(.09*values[n+8]/sigma));
    bounds[i+2]=128+Math.round(127*values[n+9]/sigma);
    bounds[i+3]=255;
    for (let j=0;j<4;j++) weather[i+j]=Math.round(255*clamp(values[n+10+j]/sigma,0,1));
    // Square-root encoding preserves small values at the edge. Never split
    // a linearly filtered value across a high byte and a low byte.
    // Store a local coefficient. Normalising to the whole column would
    // dilute a cloud merely because an unrelated deck appeared above it.
    const dz=.001*(binHeight(k+1)-binHeight(k));
    volume[i]=Math.round(255*Math.sqrt(clamp(sigma/(3*dz),0,1)));
    volume[i+1]=Math.round(255*Math.exp(-.31*Math.max(0,columnDepth-below-.5*sigma)));
    below+=sigma;
    volume[i+2]=Math.round(255*clamp((values[n+1]/sigma+2)/5,0,1));
    volume[i+3]=128+Math.round(127*clamp(values[n+2]/sigma,-1,1));
    // Signed offset (20 m/step) and doubled-angle row orientation.
    for (let j=0;j<4;j++) shape[i+j]=128+Math.round((j<2?50:127)*values[n+3+j]/sigma);
  }
  return upperEdge;
}

// Estimate wet extent and updraft prominence over an overlapping physical
// neighbourhood. Do not make a cloud per profile. Isolated moist patches
// have less backing than a saturated shield with the same central humidity.
// Only the shape controls change: no transfer of condensate into dry gaps.
async function cloudEnvironment(weather,bounds,volume,width,height,kmX,kmY,current) {
  const stride=4*width*atlasSide;
  const neighbours=[];
  const radius=Math.max(38,1.6*Math.max(kmX,kmY));
  const dx=Math.min(5,Math.ceil(radius/kmX)),dy=Math.min(5,Math.ceil(radius/kmY));
  for (let y=-dy;y<=dy;y++) for (let x=-dx;x<=dx;x++) {
    if (!(x||y)) continue;
    const d=((x*kmX)**2+(y*kmY)**2)/(radius*radius);
    if (d<1) neighbours.push({x,y,delta:y*stride+4*x,weight:(1-d)**2});
  }
  // Read each input plane before writing its neighbourhood estimate.
  const wet=new Uint8Array(width*height),lift=new Uint8Array(width*height);
  let slice=performance.now();
  for (let k=0;k<altitudeBins;k++) {
    if (performance.now()-slice>8) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return;
      slice=performance.now();
    }
    const tile=(k>>3)*height*stride+(k%atlasSide)*4*width;
    for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
      const i=tile+y*stride+x*4;
      if (!bounds[i+3]) continue;
      let area=0,water=0,rise=0;
      for (const n of neighbours) {
        if (x+n.x<0 || x+n.x>=width || y+n.y<0 || y+n.y>=height) continue;
        const j=i+n.delta;
        area+=n.weight;
        if (!bounds[j+3]) continue;
        water+=n.weight*weather[j+1];
        rise+=n.weight*weather[j];
      }
      const ascent=weather[i],background=area ? rise/area : ascent;
      const prominence=clamp((ascent-background)/95,0,1);
      const index=y*width+x;
      wet[index]=Math.round(.65*weather[i+1]+.35*(area ? water/area : weather[i+1]));
      lift[index]=Math.round(ascent*(.67+.33*prominence));
      // The centre can still develop within an extensive cloud shield.
      if (volume[i+3]>128) {
        const broad=Math.min(1,background/90)*(1-prominence)*wet[index]/255;
        volume[i+3]=128+Math.round((volume[i+3]-128)*(1-.62*broad));
      }
    }
    for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
      const i=tile+y*stride+x*4;
      if (!bounds[i+3]) continue;
      weather[i]=lift[y*width+x];
      weather[i+1]=wet[y*width+x];
    }
  }
}

// R is unsmoothed total cover, B the original height bound. In GA store
// the tangent to the cover contours as a double angle. Average the
// structure tensors of four adjacent squares: the opposite flanks of a
// narrow band reinforce one another, whereas a corner has no preferred
// axis. Only orientation is smoothed, never the observed holes or tips.
function contourRow(guide,cols,rows,y,aspect) {
  const stride=cols*4;
  for (let x=0;x<cols;x++) {
    const i=y*stride+4*x;
    let xx=0,yy=0,xy=0;
    for (let j=Math.max(0,y-1);j<=Math.min(rows-2,y);j++) {
      for (let k=Math.max(0,x-1);k<=Math.min(cols-2,x);k++) {
        const a=j*stride+4*k;
        const diagonal=guide[a+stride+4]-guide[a];
        const other=guide[a+4]-guide[a+stride];
        const gx=(diagonal+other)*aspect,gy=diagonal-other;
        xx+=gx*gx; yy+=gy*gy; xy+=gx*gy;
      }
    }
    // Suppress unstable axes in nearly flat regions (about 4% per cell).
    const scale=127/(xx+yy+1600);
    guide[i+1]=128+Math.round((yy-xx)*scale);
    guide[i+3]=128-Math.round(2*xy*scale);
  }
}

// One georeferenced profile atlas for the forecast. Neither the camera
// nor the terrain tessellation enters the generation of this field.
export async function cloudOverview(field, total, grid, covers, current=()=>true) {
  const fieldGrid=[field.west,field.south,field.dx,field.dy,field.nx,field.ny];
  grid??=fieldGrid;
  const cellsInMap=grid[4]*grid[5];
  const amount=new Uint8Array(cellsInMap*4);
  let validCells=0;
  for (let i=0;total?.length===cellsInMap && i<cellsInMap;i++) {
    if (!Number.isFinite(total[i]) || total[i]<0 || total[i]>100) continue;
    amount[4*i]=Math.round(total[i]); amount[4*i+3]=255; validCells++;
  }
  if (!validCells && !Object.keys(covers).length) return null;
  // Resolve the upper-air grid within the WebGL 1 atlas size limit.
  const strideX=Math.max(1,Math.round(field.upperGrid[2]/field.dx),Math.ceil((field.nx-1)/255));
  const strideY=Math.max(1,Math.round(field.upperGrid[3]/field.dy),Math.ceil((field.ny-1)/255));
  const width=Math.ceil((field.nx-1)/strideX)+1,height=Math.ceil((field.ny-1)/strideY)+1;
  const cells=width*height;
  const motifs=new Uint8Array(8*cells);
  // The double-angle axis cannot distinguish upstream from downstream.
  // Keep the actual direction and vertical extent of the dominant jet cirrus.
  const cirrus=new Uint8Array(4*cells);
  const streets=new Uint8Array(4*cells);
  const volume=new Uint8Array(width*height*altitudeBins*4);
  const shape=new Uint8Array(volume.length).fill(128);
  const bounds=new Uint8Array(volume.length);
  const weather=new Uint8Array(volume.length);
  const profileScratch=new Float32Array(altitudeBins*14);
  const transitionScratch=new Float32Array(profileScratch.length);
  const upperEdges=new Float32Array(width*height);
  let volumeTop=0;
  const volumeTypes=new Set();
  const patterns=new Uint8Array(cells), shield=new Uint8Array(cells);
  const systems=new Uint8Array(cells),cores=new Uint8Array(cells), highAngle=new Float32Array(cells).fill(NaN);
  const lightRain=new Uint8Array(cells);
  let slice=performance.now();
  for (let y=0;y<height;y++) {
    if (performance.now()-slice>8) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return null;
      slice=performance.now();
    }
    for (let x=0;x<width;x++) {
      const i=Math.min(field.nx-1,x*strideX),j=Math.min(field.ny-1,y*strideY);
      const {column,parts}=field.sampleColumn(i,j);
      const cell=y*width+x;
      streets[4*cell]=streets[4*cell+1]=128;
      for (const part of parts) {
        const lid=cappedRoll(part,column);
        const mixed=streetAxis(part,column);
        const rows=lid && (!mixed || lid.weight>mixed.weight) ? lid : mixed;
        if (!rows) continue;
        part.rows=rows;
        if (rows.weight<=streets[4*cell+3]/255) continue;
        // Interpolate the doubled axis and the supported top independently.
        // Directional cancellation must not raise the top of a row.
        streets[4*cell]=128+Math.round(127*rows.x);
        streets[4*cell+1]=128+Math.round(127*rows.y);
        streets[4*cell+2]=Math.round(255*rows.weight*clamp((part.top+500)/8000,0,1));
        streets[4*cell+3]=Math.round(255*rows.weight);
      }
      const turret=parts.length && turretProfile(parts,column);
      if (parts.length) {
        upperEdges[y*width+x]=storeCloudProfile(volume,shape,bounds,weather,width,height,x,y,parts,column,profileScratch,turret,transitionScratch);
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
          .map(v=>Math.round(255*weight*clamp(v,0,1))),4*cells+4*(y*width+x));
      }
      const signature=[0,0,0,0];
      cirrus[4*cell]=cirrus[4*cell+1]=128;
      let bestPattern=0,sum=0,bestJet=0;
      for (const part of parts) {
        const weight=part.cover*(part.top-part.base);
        if (part.jet>0 && !part.wave && weight*part.jet>bestJet) {
          const {u,v}=column.profile[part.level];
          const speed=Math.hypot(u,v);
          // Premultiply bounds too, so a neighbouring clear cell fades the
          // fibres without pulling their altitude towards sea level.
          const gain=part.jet*clamp(part.cover/.25,0,1);
          cirrus[4*cell]=128+Math.round(127*gain*u/speed);
          cirrus[4*cell+1]=128+Math.round(127*gain*v/speed);
          cirrus[4*cell+2]=Math.round(255*gain*clamp(part.base/24000,0,1));
          cirrus[4*cell+3]=Math.round(255*gain*clamp(part.top/24000,0,1));
          bestJet=weight*part.jet;
        }
        if (part.inferredTau) continue;
        sum+=weight;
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
      }
      if (sum>0) motifs.set(signature.map(v=>Math.round(255*clamp(v/sum,0,1))),4*cell);
    }
  }
  const styleGrid=[field.west,field.south,field.dx*strideX,
    field.dy*strideY,width,height];
  const kmX=styleGrid[2]*KM_LAT*Math.cos((field.south+field.dy*(field.ny-1)/2)*Math.PI/180);
  const kmY=styleGrid[3]*KM_LAT;
  await cloudEnvironment(weather,bounds,volume,width,height,kmX,kmY,current);
  if (!current()) return null;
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
          break;
        }
        if (!Number.isFinite(highAngle[n])) break;
      }
    }
    organisedShields(width,height,kmX,kmY,shield,cores,systems,field.environment &&
      ((x,y)=>field.environment([styleGrid[0]+x*styleGrid[2],styleGrid[1]+y*styleGrid[3]])));
  }
  // Blue is a conservative empty-space bound, independent of reported
  // cover (including missing totals). Allow a 4 km ray advance, wind
  // displacement up to 2.4 km and the profile interpolation footprint.
  const marginY=(.5*grid[3]+6.5/KM_LAT)/styleGrid[3];
  const bands=Object.values(covers);
  const native=grid.every((value,i)=>value===fieldGrid[i]);
  const guide=new Uint8Array(amount.length);
  for (let j=0;j<grid[5];j++) {
    if (performance.now()-slice>8) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if (!current()) return null;
      slice=performance.now();
    }
    const lat=grid[1]+grid[3]*j;
    const polar=Math.min(89.99,Math.abs(lat)+grid[3]*.5+.1);
    const marginX=(.5*grid[2]+6.5/(KM_LAT*Math.cos(polar*Math.PI/180)))/styleGrid[2];
    const y=clamp((lat-styleGrid[1])/styleGrid[3],0,height-1);
    const bottom=Math.max(0,Math.floor(y-marginY)),upper=Math.min(height-1,Math.ceil(y+marginY));
    for (let i=0;i<grid[4];i++) {
      const k=4*(j*grid[4]+i);
      const x=clamp((grid[0]+grid[2]*i-styleGrid[0])/styleGrid[2],0,width-1);
      let edge=0;
      const left=Math.max(0,Math.floor(x-marginX)),right=Math.min(width-1,Math.ceil(x+marginX));
      for (let row=bottom;row<=upper;row++) for (let col=left;col<=right;col++)
        edge=Math.max(edge,upperEdges[row*width+col]);
      amount[k+2]=Math.min(255,Math.ceil(edge/100));
      // Green supplies a lower bound only where total cover is missing.
      // A reported zero stays zero. No height means no drawable cloud.
      if (!amount[k+3]) {
        const sample=native ? band=>band[k/4] :
          gridSample(fieldGrid,[grid[0]+grid[2]*i,lat]);
        for (const band of bands) {
          const fraction=sample(band);
          if (fraction>0 && fraction<=100) amount[k+1]=Math.max(amount[k+1],Math.round(fraction));
        }
      }
      guide[k]=Math.round((amount[k]+amount[k+1])*255/100);
      guide[k+2]=amount[k+2];
    }
    // The field shader uses a fixed 91 km per degree of longitude.
    const aspect=grid[3]*KM_LAT/(grid[2]*91);
    if (j>0) contourRow(guide,grid[4],grid[5],j-1,aspect);
    if (j===grid[5]-1) contourRow(guide,grid[4],grid[5],j,aspect);
  }
  return {grid,amount,guide,styleGrid,weather,motifs,cirrus,streets,patterns,systems,volume,shape,bounds,volumeTop,volumeTypes,
    hasTotal:validCells>0};
}

// Trilinear samples of the same 8 x 8 altitude atlas as the GPU renderer.
// The adjacent height can wrap to a different row of tiles.
function atlasValue(bytes,lower,upper,stride,x,y,z) {
  const south=bytes[lower]*(1-x)+bytes[lower+4]*x;
  const north=bytes[lower+stride]*(1-x)+bytes[lower+stride+4]*x;
  const aboveSouth=bytes[upper]*(1-x)+bytes[upper+4]*x;
  const aboveNorth=bytes[upper+stride]*(1-x)+bytes[upper+stride+4]*x;
  return (south*(1-y)+north*y)*(1-z)+(aboveSouth*(1-y)+aboveNorth*y)*z;
}

// A continuous, geographically anchored texture for sub-grid cloud edges.
function cloudCorner(key) {
  const hash=Math.imul(key^(key>>>16),0x45d9f3b);
  return Math.imul(hash^(hash>>>16),0x45d9f3b)/2147483648;
}
function cloudNoise(x,y,z) {
  const i=Math.floor(x), j=Math.floor(y), k=Math.floor(z);
  const key=i+701*j+19997*k;
  x-=i; y-=j; z-=k;
  x*=x*(3-2*x); y*=y*(3-2*y); z*=z*(3-2*z);
  const low=(cloudCorner(key)*(1-x)+cloudCorner(key+1)*x)*(1-y)
    +(cloudCorner(key+701)*(1-x)+cloudCorner(key+702)*x)*y;
  const high=(cloudCorner(key+19997)*(1-x)+cloudCorner(key+19998)*x)*(1-y)
    +(cloudCorner(key+20698)*(1-x)+cloudCorner(key+20699)*x)*y;
  return low*(1-z)+high*z;
}

// Canvas fallback. The caller schedules bounded strips and only presents a
// completed image. Distances along the ray use forward camera km, like depth.
export function cloudImageRows(image,firstRow,endRow,view,style,overview,depth,depthWidth,depthHeight) {
  if (!overview?.volumeTop || !style.opacity || !style.density) return;
  const {width,height,data}=image;
  const {amount,volume,bounds,shape}=overview;
  const [west,south,dx,dy,nx,ny]=overview.grid;
  const [originLon,originLat,stepLon,stepLat,cols,rows]=overview.styleGrid;
  const stride=4*cols*atlasSide;
  const rad=Math.PI/180, lat=view.lat*rad;
  const sl=Math.sin(lat), cl=Math.cos(lat);
  const sy=Math.sin(view.yaw), cy=Math.cos(view.yaw);
  const sp=Math.sin(view.pitch), cp=Math.cos(view.pitch);
  const scale=view.exaggeration;
  const eyeE=view.distance*cp*sy, eyeN=-view.distance*cp*cy;
  const eyeU=earthRadius+view.distance*sp+view.focusHeight*scale/1000;
  const eyeSquared=eyeE*eyeE+eyeN*eyeN+eyeU*eyeU;
  const top=earthRadius+scale*Math.min(24,overview.volumeTop/1000+.65);
  const bottom=earthRadius-.5*scale;
  const light=view.sun ? (.48+.52*clamp((view.sun[2]+.12)*3,0,1))*(.71+.29*Math.sqrt(Math.max(0,view.sun[2]))) : 1;
  const steps=width*height<=18000 ? 20 : 64;
  const aspect=depthWidth/depthHeight;
  for (let y=firstRow;y<endRow;y++) {
    const v=(1-(2*y+1)/height)/view.lens;
    const forward=cp+v*sp, up=v*cp-sp;
    const depthRow=Math.floor((y+.5)*depthHeight/height)*depthWidth;
    for (let x=0;x<width;x++) {
      const h=((2*x+1)/width-1)*aspect/view.lens;
      const east=h*cy-forward*sy, north=h*sy+forward*cy;
      const a=1+h*h+v*v, b=eyeE*east+eyeN*north+eyeU*up;
      const disc=b*b-a*(eyeSquared-top*top);
      if (disc<=0) continue;
      const root=Math.sqrt(disc);
      const start=Math.max(0,(-b-root)/a);
      let stop=Math.min((-b+root)/a,depth[depthRow+Math.floor((x+.5)*depthWidth/width)]);
      const floorDisc=b*b-a*(eyeSquared-bottom*bottom);
      if (b<0 && floorDisc>=0 && eyeSquared>bottom*bottom) stop=Math.min(stop,(-b-Math.sqrt(floorDisc))/a);
      if (style.range>0) stop=Math.min(stop,style.range/Math.sqrt(east*east+north*north+(up/scale)**2));
      if (stop<=start) continue;

      // Concentrate samples near the eye on long grazing paths, and near
      // the lower shell in overhead views to resolve shallow decks.
      const grazing=Math.abs(up)<.25*Math.sqrt(a);
      const phase=.5+.36*(((x*.754877666+y*.569840296)%1)-.5);
      let transmission=1, radiance=0, previous=start;
      for (let s=1;s<=steps && transmission>.01;s++) {
        const f=s/steps;
        const fraction=grazing ? f*(.06+.94*f) : f*(.32+.68*f*(3-2*f));
        const next=start+(stop-start)*fraction;
        const interval=next-previous, t=previous+interval*phase;
        previous=next;
        const e=eyeE+t*east, n=eyeN+t*north, u=eyeU+t*up;
        const radius=Math.sqrt(e*e+n*n+u*u);
        const z=(radius-earthRadius)/scale;
        const equator=cl*u-sl*n;
        const lon=view.lon+Math.atan2(e,equator)/rad;
        const latitude=Math.atan2(sl*u+cl*n,Math.sqrt(e*e+equator*equator))/rad;
        const i=Math.round((lon-west)/dx), j=Math.round((latitude-south)/dy);
        if (i<0 || i>=nx || j<0 || j>=ny) continue;
        const cell=4*(j*nx+i);
        const cover=(amount[cell+3] ? amount[cell] : amount[cell+1])*.01;
        if (!cover || z>amount[cell+2]*.1) continue;

        const gx=clamp((lon-originLon)/stepLon,0,cols-1);
        const gy=clamp((latitude-originLat)/stepLat,0,rows-1);
        const gz=clamp(altitudeBins*(Math.sqrt(.0784+2.88*Math.max(0,z+.5)/24.5)-.28)/1.44-.5,0,altitudeBins-1);
        const ix=Math.min(cols-2,Math.floor(gx)), iy=Math.min(rows-2,Math.floor(gy));
        const k=Math.min(altitudeBins-2,Math.floor(gz));
        const fx=gx-ix, fy=gy-iy, fz=gz-k;
        const lo=4*(ix+(k%atlasSide)*cols)+stride*(iy+(k>>3)*rows);
        const hi=lo+((k+1)%atlasSide ? 4*cols : rows*stride-4*cols*(atlasSide-1));
        const mass=atlasValue(volume,lo,hi,stride,fx,fy,fz);
        if (mass<.1) continue;
        const support=atlasValue(bounds,lo+3,hi+3,stride,fx,fy,fz);
        if (support<.1) continue;
        const sky=atlasValue(volume,lo+1,hi+1,stride,fx,fy,fz)/support;
        const layer=atlasValue(bounds,lo,hi,stride,fx,fy,fz)/support;
        const px=(lon-135)*91-.02*(atlasValue(shape,lo,hi,stride,fx,fy,fz)-128);
        const py=(latitude-36)*KM_LAT-.02*(atlasValue(shape,lo+1,hi+1,stride,fx,fy,fz)-128);
        const bank=cloudNoise(.043*px+.027*py,.043*py-.027*px,.44*z);
        const edge=cloudNoise(.27*px+bank,.27*py-bank,1.7*z);
        const texture=.62*bank+.38*edge;
        const occupied=clamp(2.3*(Math.min(layer,cover)+.55*texture-.24),0,1);
        const sigma=3*mass*mass/(255*support)*occupied*(1+.65*texture)/Math.max(.18,layer);
        const vertical=(b+a*t)/radius;
        const path=interval*Math.sqrt(Math.max(0,a-vertical*vertical*(1-1/(scale*scale))));
        const loss=transmission*(1-Math.exp(-path*sigma*style.density*style.opacity));
        radiance+=loss*clamp(.49+.49*sky+.15*texture,.4,1.04);
        transmission-=loss;
      }
      const alpha=1-transmission;
      if (alpha<=0) continue;
      const pixel=4*(y*width+x), value=255*light*radiance/alpha;
      data[pixel]=.94*value;
      data[pixel+1]=.965*value;
      data[pixel+2]=value;
      data[pixel+3]=255*alpha;
    }
  }
}

// A dictionary of directions on the sphere, not a cloud image. A spatial
// hash selects a direction for each gradient evaluation in the shader.
// There are no stored cloud centres, repeating patches or height slices.
export function gradientDirections() {
  const size=256, pixels=new Uint8Array(size*size*4);
  let state=0x18b57a03;
  function random() {
    state^=state<<13; state^=state>>>17; state^=state<<5;
    return (state>>>0)/4294967296;
  }
  for (let i=0;i<pixels.length;i+=4) {
    const z=2*random()-1, angle=2*Math.PI*random(), r=Math.sqrt(1-z*z);
    pixels[i]=Math.round(127.5*(1+r*Math.cos(angle)));
    pixels[i+1]=Math.round(127.5*(1+r*Math.sin(angle)));
    pixels[i+2]=Math.round(127.5*(1+z));
    pixels[i+3]=255;
  }
  return {pixels,size};
}
