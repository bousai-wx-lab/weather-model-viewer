// Satellite-pattern candidates. Areas, tops and bases come from the forecast;
// these scores only change structure inside a diagnosed layer.
import { equivalentPotentialTemperatureAt, gridSample } from './layers.js?v=satellite-forms';

const ramp=(x,a,b)=>Number.isFinite(x) ? Math.max(0,Math.min(1,(x-a)/(b-a))) : 0;
const theta=p=>(p.temperature+273.15)*(1000/p.pressure)**.286;
const speed=p=>Math.hypot(p.u,p.v);
const agreement=(p,q)=>(p.u*q.u+p.v*q.v)/(speed(p)*speed(q));

export const patternNames=['','Ciストリーク','トランスバースライン','地形性巻雲','かなとこ巻雲',
  'バルジ','フックパターン','波状雲','オープンセル','クローズドセル','筋状雲','エンハンスト積雲',
  'クラウドクラスター','CDO','にんじん状雲'];

// Rasterise the same shoreline as the 3D map. Zero elevation alone cannot
// distinguish ocean from coastal plains. No shoreline means no marine diagnosis.
export function oceanGrid(coast,[west,south,dx,dy,width,height]) {
  if (!coast?.length) return null;
  const canvas=document.createElement('canvas');
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext('2d');
  ctx.beginPath();
  for (const ring of coast) {
    ring.forEach(([lon,lat],i)=>{
      const x=.5+(lon-west)/dx,y=.5+(lat-south)/dy;
      if (i) ctx.lineTo(x,y); else ctx.moveTo(x,y);
    });
    ctx.closePath();
  }
  ctx.fill();
  const pixels=ctx.getImageData(0,0,width,height).data;
  return Uint8Array.from({length:width*height},(_,i)=>Number(pixels[4*i+3]===0));
}

export function columnPatterns(parts,column,fields,point,ocean) {
  if (!parts.length) return;
  const [lon,lat]=point, kx=111.2*Math.cos(lat*Math.PI/180), profile=column.profile;
  const step=Math.max(6,fields.upperGrid[2]*kx,fields.upperGrid[3]*111.2);
  const offset=(x,y)=>[lon+x/kx,lat+y/111.2];
  const height=(x,y)=>gridSample(fields.surfaceGrid,offset(x,y))(fields.elevation);
  const low=profile.find(p=>p.pressure<=925 && p.pressure>=800);
  let coldAdvection=NaN;
  if (low && !low.gapBelow && parts.some(p=>p.band===0 && !p.fog)) {
    const t=fields.air['temperature_'+low.pressure+'hPa'];
    const sample=(x,y)=>{
      const read=gridSample(fields.upperGrid,offset(x,y));
      const level=read(fields.air['geopotential_height_'+low.pressure+'hPa'])*fields.heightFactor;
      return level>height(x,y) ? read(t) : NaN;
    };
    coldAdvection=3.6*(low.u*(sample(step,0)-sample(-step,0))+
      low.v*(sample(0,step)-sample(0,-step)))/(2*step); // K/h of advective cooling
  }
  function ridgeSupport(level) {
    if (!low || speed(low)<10 || agreement(low,level)<.85) return 0;
    const u=low.u/speed(low),v=low.v/speed(low);
    let prominence=0;
    for (const distance of [step,2*step,4*step]) {
      const z=height(-u*distance,-v*distance);
      const far=height(-u*(distance+step),-v*(distance+step));
      const flank=Math.min(height(-u*distance-v*step,-v*distance+u*step),
        height(-u*distance+v*step,-v*distance-u*step));
      // Demand a crosswind ridge upstream, with lower terrain on both sides
      // along the flow. An isolated point peak or a flat plain is insufficient.
      const relief=Math.min(z-column.height,z-far,flank-column.height);
      if (Number.isFinite(relief)) prominence=Math.max(prominence,relief);
    }
    const path=profile.filter(p=>p.height>=low.height && p.height<=level.height);
    if (path.length<2 || path.slice(1).some((p,i)=>p.gapBelow || theta(p)<=theta(path[i]) ||
        agreement(p,low)<.8 || !Number.isFinite(theta(p)+agreement(p,low)))) return 0;
    return ramp(prominence,80,480);
  }
  function transverseSupport(part) {
    if (!(part.jet>.2)) return 0;
    let support=0;
    for (let i=1;i<profile.length;i++) {
      const a=profile[i-1],b=profile[i],dz=b.height-a.height;
      if (a.pressure>400 || b.pressure<150 || b.gapBelow || dz<100 ||
          Math.abs((a.height+b.height)/2-part.top)>2300 || Math.max(speed(a),speed(b))<41.2) continue;
      const shear2=((b.u-a.u)**2+(b.v-a.v)**2)/(dz*dz);
      const n2=9.80665*(theta(b)-theta(a))/(dz*.5*(theta(a)+theta(b)));
      // Bulk Ri of a resolved stable layer. This is not a turbulence product.
      if (n2>0 && shear2>0) support=Math.max(support,part.jet*ramp(.5-n2/shear2,0,.40));
    }
    return support;
  }
  for (const part of parts) {
    const level=profile[part.level];
    if (!level) continue;
    const weights=[0,0,0,0]; // open walls, closed centres, parallel rolls, transverse rows
    part.motifs=weights;
    part.pattern=0; part.patternStrength=0;
    const offer=(id,s)=>{
      if (Number.isFinite(s) && s>part.patternStrength) {part.pattern=id;part.patternStrength=s;}
    };
    if (part.band===2) {
      offer(1,part.jet ?? 0);
      const transverse=transverseSupport(part);
      if (transverse>.15) {
        weights[3]=transverse;
        if (transverse>.38) {part.pattern=2;part.patternStrength=transverse;}
      }
      if (!part.anvil && part.moist>.4 && part.lift>.015) {
        const ridge=ridgeSupport(level)*ramp(part.moist,.35,.85);
        if (ridge>.35) {offer(3,ridge);part.orographic=ridge;}
      }
      if (part.anvil) offer(4,.9);
    }
    if (part.wave && part.band!==2 && part.moist>.4) {
      const ridge=ridgeSupport(level);
      if (ridge>.15) {weights[3]=ridge;offer(7,ridge);part.angle=Math.atan2(level.v,level.u);}
    }
    if (!low || part.band!==0 || part.fog) continue;
    // An advected bank can continue inland. Keep this thermodynamic
    // cue separate from the marine open/closed cell classification.
    part.cooling=ramp(coldAdvection,.025,.40);
    if (!ocean || !(part.moist>.25)) continue;
    const bottom=profile.find(p=>p.height>=part.base && p.height<=part.top);
    const top=profile.filter(p=>p.height>=part.base && p.height<=part.top).at(-1);
    if (!bottom || !top || top===bottom || profile.some(p=>p.gapBelow && p.height>=bottom.height && p.height<=top.height)) continue;
    const cap=profile[profile.indexOf(top)+1], z=top.height-bottom.height;
    const unstable=ramp((bottom.temperature-top.temperature)*1000/z,4,9);
    const turn=ramp(agreement(bottom,top),.78,.97);
    const shear=Math.hypot(top.u-bottom.u,top.v-bottom.v)*1000/z;
    const weakShear=ramp(5-shear,0,4), gentle=ramp(15-speed(low),0,8);
    const cell=turn*weakShear*gentle;
    const capStrength=cap && !cap.gapBelow ? ramp(cap.temperature-top.temperature,-.05,2) : 0;
    const cold=part.cooling;
    const moist=ramp(part.moist,.25,.8);
    if (part.type===6 || part.type===8 || part.type===9) {
      weights[0]=cell*cold*unstable*moist*ramp(1-part.cover,.08,.45);
      weights[1]=cell*capStrength*moist*ramp(part.cover,.40,.78)*(1-.65*cold);
      weights[2]=turn*unstable*ramp(shear,1.4,5)*ramp(speed(low),4,12)*moist;
      offer(8,weights[0]);offer(9,weights[1]);offer(10,weights[2]);
      if (weights[2]>.2 && weights[2]>=Math.max(weights[0],weights[1])) {
        part.angle=Math.atan2(top.v-bottom.v,top.u-bottom.u);
      }
      const rainRate=column.rain/fields.rainHours;
      if (part.developed || part.type===9) {
        const enhanced=cold*unstable*ramp(rainRate,.5,3)*ramp(part.ceiling-column.height,2500,5500);
        offer(11,enhanced);
      }
    }
  }
}

// Track a connected upper cloud shield and separate precipitating updraft
// cores. A lone tall tower or a long stratiform rainband is not a cluster.
// Sample the surrounding air only for well-resolved convective shields.
export function stormEnvironment(fields,point) {
  const upper=gridSample(fields.upperGrid,point),surface=gridSample(fields.surfaceGrid,point);
  const at=(key,p)=>upper(fields.air[key+'_'+p+'hPa']);
  return {pressure:surface(fields.ground.pressure_msl),
    thickness:(at('geopotential_height',300)-at('geopotential_height',700))*fields.heightFactor,
    u:at('wind_u_component',850),v:at('wind_v_component',850),
    upperU:at('wind_u_component',300),upperV:at('wind_v_component',300),
    thetaE:equivalentPotentialTemperatureAt(850,at('temperature',850),at('relative_humidity',850))};
}

function warmVortex(centre,around,radius) {
  if (!(centre.pressure<1005)) return false;
  let circulation=0,warmth=0;
  for (let n=0;n<8;n++) {
    const angle=n*Math.PI/4,x=Math.cos(angle),y=Math.sin(angle);
    const ring=around(radius*x,radius*y);
    if (!(ring.pressure>centre.pressure+2) || !Number.isFinite(ring.thickness+ring.u+ring.v)) return false;
    circulation+=Number(-ring.u*y+ring.v*x>8); // cyclonic in the Northern Hemisphere
    warmth+=centre.thickness-ring.thickness;
  }
  return circulation>=7 && warmth/8>18;
}

function taperedOutflow(group,core,width,kmX,kmY,centre,around) {
  const wind=Math.hypot(centre.upperU,centre.upperV);
  if (!(wind>=18 && Math.hypot(centre.upperU-centre.u,centre.upperV-centre.v)>=12)) return false;
  const ux=centre.upperU/wind,uy=centre.upperV/wind;
  const along=[],across=[];
  let start=Infinity,end=-Infinity;
  for (const k of group) {
    const x=k%width*kmX,y=Math.floor(k/width)*kmY;
    const a=x*ux+y*uy;
    along.push(a);across.push(y*ux-x*uy);start=Math.min(start,a);end=Math.max(end,a);
  }
  const length=end-start;
  if (length<Math.max(60,6*Math.max(kmX,kmY)) || length>500) return false;
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  let updraft=false;
  along.forEach((a,i)=>{
    const f=(a-start)/length,bin=Math.min(2,Math.floor(f*3));
    lo[bin]=Math.min(lo[bin],across[i]);hi[bin]=Math.max(hi[bin],across[i]);
    if (f<.35 && core[group[i]]) updraft=true;
  });
  const span=lo.map((v,i)=>hi[i]-v+Math.min(kmX,kmY));
  if (!(updraft && span[0]<span[1] && span[1]<span[2] && span[2]>1.6*span[0] &&
        length>1.3*span[2])) return false;
  const d=Math.max(20,kmX,kmY);
  const east=around(d,0),west=around(-d,0),north=around(0,d),south=around(0,-d);
  const divergence=(east.upperU-west.upperU+north.upperV-south.upperV)/(2000*d);
  const advection=-(centre.u*(east.thetaE-west.thetaE)+centre.v*(north.thetaE-south.thetaE))/(2*d);
  return divergence>1e-5 && advection>0;
}

export function organisedShields(width,height,kmX,kmY,shield,core,systems,environment) {
  const seen=new Uint8Array(shield.length), visitedCore=new Uint8Array(shield.length);
  const adjacent=(k,visit)=>{
    const x=k%width;
    if (x) visit(k-1); if (x+1<width) visit(k+1);
    if (k>=width) visit(k-width); if (k+width<seen.length) visit(k+width);
  };
  for (let first=0;first<shield.length;first++) {
    if (seen[first] || !shield[first]) continue;
    const group=[first];seen[first]=1;
    let xmin=width,xmax=0,ymin=height,ymax=0,cores=0;
    for (let i=0;i<group.length;i++) {
      const k=group[i],x=k%width,y=Math.floor(k/width);
      xmin=Math.min(xmin,x);xmax=Math.max(xmax,x);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y);
      adjacent(k,n=>{if (shield[n]&&!seen[n]) {seen[n]=1;group.push(n);}});
      if (core[k]&&!visitedCore[k]) {
        cores++;
        const queue=[k];visitedCore[k]=1;
        for (let j=0;j<queue.length;j++) adjacent(queue[j],n=>{
          if (shield[n]&&core[n]&&!visitedCore[n]) {visitedCore[n]=1;queue.push(n);}
        });
      }
    }
    const w=(xmax-xmin+1)*kmX,h=(ymax-ymin+1)*kmY;
    if (!cores || group.length<5 || Math.max(w,h)<60) continue;
    const aspect=Math.min(w,h)/Math.max(w,h),fill=group.length*kmX*kmY/(w*h);
    let id=cores>=2 && Math.max(w,h)>=100 && aspect>=.4 && fill>=.3 ? 12 : 0;
    // A domain edge can truncate a shield and produce spurious symmetry or taper.
    if (environment && xmin>0 && ymin>0 && xmax<width-1 && ymax<height-1) {
      const cx=group.reduce((sum,k)=>sum+k%width,0)/group.length;
      const cy=group.reduce((sum,k)=>sum+Math.floor(k/width),0)/group.length;
      const at=(x,y)=>environment(cx+x/kmX,cy+y/kmY);
      const centre=at(0,0);
      if (Math.min(w,h)>=90 && Math.max(w,h)<=650 && aspect>.74 && fill>.62 &&
          warmVortex(centre,at,.65*Math.max(w,h))) id=13;
      else if (taperedOutflow(group,core,width,kmX,kmY,centre,at)) id=14;
    }
    if (id) for (const k of group) systems[k]=id;
  }
}

