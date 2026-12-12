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
        cover:covers[band]/100,angle:Math.atan2(b.v,b.u),scattered:true,uncertain};
      score=support;
    }
    if (best) out.push(best);
  }
  return out;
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
      result.push(...scatteredParts(column,covers,model,decks));
      result.sort((a,b)=>a.top-b.top);
    }
    if (cache.size>=24000) cache.clear();
    cache.set(key,result);
    return result;
  }
  function windAngle(i,j,band) {
    const sampleWind=gridSample(fields.upperGrid,[west+i*dx,south+j*dy]);
    const level=[850,500,300][band]+'hPa';
    const u=sampleWind(fields.air['wind_u_component_'+level]),v=sampleWind(fields.air['wind_v_component_'+level]);
    return Math.hypot(u,v)>.1 ? Math.atan2(v,u) : NaN;
  }
  function lowAscent(i,j) {
    const value=gridSample(fields.upperGrid,[west+i*dx,south+j*dy])(fields.air.vertical_velocity_925hPa);
    return Number.isFinite(value) && value<-.02;
  }
  return {sample,windAngle,lowAscent,west,south,dx,dy,nx,ny};
}

export function cloudLabel(p) {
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
export const cloudStride=22;
function appearance(part) {
  const [fibre,cell,tower,size,thickness,shade]=cloudStyles[part.type];
  // A streak has the same axis when the wind turns by 180 degrees.
  return [fibre,cell,tower,clamp(size+(part.developed ? .12 : 0),0,1),
    Number.isFinite(part.angle) ? Math.cos(2*part.angle) : 0,
    Number.isFinite(part.angle) ? Math.sin(2*part.angle) : 0,thickness,shade];
}

// The cover mask uses every native Surface cell. The much slower diagnosis of
// texture and lighting runs on a separate lattice and is linearly filtered.
export function cloudOverview(field, total, grid, covers) {
  if (!total || total.length!==grid[4]*grid[5]) return null;
  const amount=new Uint8Array(total.length*2);
  let valid=false;
  for (let i=0;i<total.length;i++) {
    if (!Number.isFinite(total[i]) || total[i]<0 || total[i]>100) continue;
    amount[2*i]=Math.round(total[i]); amount[2*i+1]=255; valid=true;
  }
  if (!valid) return null;
  const width=Math.min(81,field.nx),height=Math.min(81,field.ny);
  const form=new Uint8Array(width*height*4), optics=new Uint8Array(form.length);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const i=Math.round(x*(field.nx-1)/(width-1)),j=Math.round(y*(field.ny-1)/(height-1));
    const parts=field.sample(i,j);
    const values=Array(8).fill(0);
    let sum=0,transmission=1;
    function add(style,weight) {
      for (let k=0;k<8;k++) values[k]+=style[k]*weight;
      sum+=weight;
    }
    // The highest deck contributes first; thin ice lets a lower deck show through.
    for (let k=parts.length-1;k>=0;k--) {
      const part=parts[k], style=appearance(part);
      if (part.wave || part.anvil) {
        // From above, aligned rolls and spreading anvil ice contribute a
        // filamentary component even when the parent cloud is convective.
        const drift=part.anvil ? .42 : .23;
        style[0]=style[0]*(1-drift)+drift;
        style[1]*=1-drift; style[2]*=1-drift;
      }
      const absorption=part.cover*(1-Math.exp(-style[6]*Math.min(2,(part.top-part.base)/800)));
      add(style,transmission*absorption); transmission*=1-absorption;
    }
    // Total cloud can be known even if the pressure levels miss a thin deck.
    // Its column projection needs no invented base or humidity.
    if (sum===0) {
      for (const [k,type] of [Sc,As,Ci].entries()) {
        const value=covers[coverKeys[k]]?.[j*field.nx+i];
        if (value>0) {
          const genus=k===0 && value<=25 && field.lowAscent(i,j) ? Cu : type;
          add(appearance({type:genus,angle:field.windAngle(i,j,k)}),value/100);
        }
      }
      if (!sum) add(appearance({type:As,angle:NaN}),1);
    }
    const offset=4*(y*width+x);
    for (let k=0;k<8;k++) values[k]/=sum;
    for (let k=0;k<4;k++) form[offset+k]=Math.round(values[k]*255);
    optics.set([.5+.5*values[4],.5+.5*values[5],values[6]/4,values[7]].map(v=>Math.round(v*255)),offset);
  }
  const styleGrid=[field.west,field.south,field.dx*(field.nx-1)/(width-1),
    field.dy*(field.ny-1)/(height-1),width,height];
  return {grid,amount,styleGrid,form,optics};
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
            (base-bottom)/(ceiling-bottom),(top-base)/(ceiling-bottom),...style]);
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
export function cloudLobeTexture() {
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
  const pixels=new Uint8Array(size*size*2);
  for (let j=0;j<size;j++) for (let i=0;i<size;i++) {
    const x=(i+.5)*cells/size,y=(j+.5)*cells/size;
    let d=2;
    for (let cy=Math.floor(y)-1;cy<=Math.floor(y)+1;cy++) for (let cx=Math.floor(x)-1;cx<=Math.floor(x)+1;cx++) {
      const centre=centres[((cy+cells)%cells)*cells+(cx+cells)%cells];
      d=Math.min(d,(x-cx-centre[0])**2+(y-cy-centre[1])**2);
    }
    pixels[2*(j*size+i)+1]=Math.round(255*noise((i+.5)/size,(j+.5)/size));
    pixels[2*(j*size+i)]=Math.round(255*Math.sqrt(Math.max(0,1-1.7*d)));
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
varying vec4 cloudMaterial, cloudOptics;
uniform sampler2D cloudAmount, overviewForm, overviewOptics;
uniform vec4 amountUV, formUV;
uniform vec2 amountSize;
uniform float hasAmount, overviewAlpha, overviewPixel;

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
vec2 inAxis(vec2 p,float n) {
  float a=mod(n,4.)*.78539816;
  vec2 v=vec2(cos(a),sin(a));
  return vec2(dot(p,v),dot(p,vec2(-v.y,v.x)));
}
// Cross-fade stationary fields with fixed axes and wavelengths. Rotating or
// scaling absolute coordinates by a changing wind creates false stripes.
vec2 streaks(vec2 point,vec2 orient) {
  float axis=dot(orient,orient)>.0001 ? atan(orient.y,orient.x)*(.63661977) : 0.;
  float i=floor(axis),t=smoothstep(0.,1.,fract(axis));
  vec2 a=inAxis(point,i),b=inAxis(point,i+1.);
  vec2 x=vec2(noiseAt(a*vec2(.0009,.012)),noiseAt(a*vec2(.003,.047)+.31));
  vec2 y=vec2(noiseAt(b*vec2(.0009,.012)),noiseAt(b*vec2(.003,.047)+.31));
  return mix(vec2(noiseAt(point*.0045),noiseAt(point*.018+.31)),mix(x,y,t),clamp(length(orient),0.,1.));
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

// Allocate a fraction of a native cell to opaque puffs or narrow wisps.
// Their centres stay fixed during pans. Coarse pixels integrate the fraction.
float seedAt(vec2 p) {
  vec3 v=fract(p.xyx*vec3(.1031,.1030,.0973));
  v+=dot(v,v.yzx+33.33);
  return fract((v.x+v.y)*v.z);
}
vec2 scatteredCloud(vec2 cell,float cover,vec4 form,vec2 orient,float pixelWidth) {
  float groups=seedAt(floor(cell)+13.)>.64 ? 2. : 1.;
  vec2 lattice=cell*groups, id=floor(lattice);
  float phase=seedAt(id+.41)*6.283185;
  // Split the same total area unevenly between neighbouring fragments.
  float fraction=1.;
  if (groups>1.) {
    vec2 quadrant=mod(id,2.), parent=floor(cell);
    float xShare=.27+.46*seedAt(parent+31.8);
    float yShare=.26+.48*seedAt(parent+quadrant.x*2.+54.);
    fraction=4.*mix(xShare,1.-xShare,quadrant.x)*mix(yShare,1.-yShare,quadrant.y);
  }
  float radius=sqrt(cover*fraction*.31831);
  float stretch=min(1.+2.25*form.x+.32*form.y,.46/max(.001,radius));
  vec2 axes=radius*vec2(stretch,1./stretch);
  float direction=dot(orient,orient)>.004 ? .5*atan(orient.y,orient.x) : phase;
  vec2 d=vec2(cos(direction),sin(direction));
  vec2 margin=min(vec2(.49),1.11*vec2(length(axes*vec2(d.x,d.y)),length(axes*d.yx)));
  vec2 centre=mix(margin,1.-margin,vec2(seedAt(id+1.3),seedAt(id+7.7)));
  vec2 r=fract(lattice)-centre;
  vec2 q=vec2(dot(r,d),dot(r,vec2(-d.y,d.x)))/max(axes,vec2(.0001));
  q.y+=form.x*.22*sin(2.8*q.x+phase);
  float theta=atan(q.y,q.x+.000001);
  float rim=1.+.12*cos(3.*theta+phase)+.07*cos(5.*theta-phase)+.035*sin(8.*theta+phase);
  float shape=1.-smoothstep(rim-.22,rim+.17,length(q));
  float dome=sqrt(max(0.,1.-dot(q,q)/(rim*rim)));
  float cap=mix(.17+.79*dome,.56+.27*dome,form.x);
  return vec2(mix(shape,cover,smoothstep(.7,2.4,pixelWidth*groups/max(axes.y,.0001))),cap);
}

vec2 cloudSample(vec2 point,vec2 cell,float h,float cover) {
  float weight=max(.00001,cloudBox.w);
  vec4 optics=cloudOptics/weight;
  vec2 shape=cloudStructure(point,h,cloudMaterial/weight,optics,glyph/weight,cloudForm.x/weight);
  float edge=mix(.88,.12,cover);
  float mask=smoothstep(edge-.085,edge+.085,shape.x);
  if (cover<.30) {
    vec2 sparse=scatteredCloud(cell,cover,cloudMaterial/weight,optics.xy,0.);
    float blend=smoothstep(.17,.30,cover);
    mask=mix(sparse.x,mask,blend);
    shape.y=mix(sparse.y,shape.y,blend);
  }
  float vertical=smoothstep(0.,.045,h)*(1.-smoothstep(shape.y-.13,shape.y+.03,h));
  float light=optics.w*(.55+.43*h)+.23*(shape.x-.45);
  return vec2(mask*vertical*optics.z,light);
}

// At overview scale each pixel looks through the whole atmospheric column.
// Register it on the same geographic footprint as Surface, even for a column
// whose vertical samples cannot resolve a cloud base.
vec4 columnPixel() {
  vec2 cover=nativeCover(amountUV.xy+localPoint*amountUV.zw);
  if (cover.x<=0.) return vec4(0.);
  vec2 uv=formUV.xy+localPoint*formUV.zw;
  vec4 form=texture2D(overviewForm,uv),optics=texture2D(overviewOptics,uv);
  optics.xy=2.*optics.xy-1.;
  vec2 point=cloudOrigin+localPoint*vec2(cloudXScale,1.);
  vec2 shape=cloudStructure(point,.82,form,optics,0.,0.);
  // The native cell determines support; relief varies within that support.
  float amount=clamp(cover.y,max(.001,cover.x-.045),min(1.,cover.x+.045));
  if (cover.x>.999) amount=1.;
  float contrast=.75*(1.-amount)*min(1.5,cloudDetail);
  float opacity=clamp(amount*(1.+(shape.x-.50)*contrast*2.),0.,1.);
  if (cover.x<.30) {
    vec2 cell=(amountUV.xy+localPoint*amountUV.zw)*amountSize;
    vec2 sparse=scatteredCloud(cell,cover.x,form,optics.xy,overviewPixel);
    float blend=smoothstep(.17,.30,cover.x);
    opacity=mix(sparse.x,opacity,blend);
    shape.x=mix(sparse.y,shape.x,blend);
  }
  float shadow=cloudStructure(point+sun.xy*3.5,.82,form,optics,0.,0.).x;
  float relief=shape.x-shadow;
  float sunlight=.72+.25*optics.w+(.12+.18*(form.y+form.z))*(shape.x-.46)
    +(.25+.55*(form.y+form.z))*relief;
  // A veil can transmit sunlight across a completely cloud-covered cell.
  opacity*=mix(.65,1.,smoothstep(.07,.35,optics.z));
  return vec4(mix(vec3(.78,.84,.90),vec3(1.,.995,.98),clamp(sunlight,0.,1.))
    *cloudLight*sunlight,overviewAlpha*opacity);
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
      vec2 amount=nativeCover(amountUV.xy+xy*amountUV.zw);
      if (amount.x<=0.) continue;
      cover=min(cover,amount.y);
    }
    if (cover<=0.) continue;
    vec2 cell=hasAmount>.5 ? (amountUV.xy+xy*amountUV.zw)*amountSize : (origin+t*ray)/6.;
    vec2 cloud=cloudSample(origin+t*ray,cell,h,cover);
    float absorb=1.-exp(-cloud.x*min(path/8.,3.)*cloudDetail*alpha/max(.18,min(cloudBox.z,2.)));
    light+=through*absorb*cloud.y;
    through*=1.-absorb;
    if (through<.015) break;
  }
  float opacity=1.-through;
  if (opacity<.004) discard;
  return vec4(vec3(.94,.965,1.)*cloudLight*(light/opacity),opacity);
}`;
