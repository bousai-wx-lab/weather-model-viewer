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

// Estimate a band axis from nearby gradients, not the slope of a single
// edge. Subtract most of the mean gradient: two flanks count more than
// one coastline or the outer edge of a cloud shield. Axes use 2*angle.
function bandAxis(values,grid,lon,lat,noise=4,min=0,max=100) {
  const [west,south,dx,dy,nx,ny]=grid;
  const x=(lon-west)/dx, y=(lat-south)/dy;
  const kmX=111.2*Math.cos(lat*Math.PI/180)*dx, kmY=111.2*dy;
  if (!values || values.length!==nx*ny || Math.max(kmX,kmY)>30) return null;
  const rx=Math.min(8,30/kmX),ry=Math.min(8,30/kmY);
  let sum=0,mx=0,my=0,xx=0,yy=0,xy=0;
  for (let j=Math.max(0,Math.floor(y-ry));j<=Math.min(ny-2,y+ry);j++) {
    for (let i=Math.max(0,Math.floor(x-rx));i<=Math.min(nx-2,x+rx);i++) {
      const d=((i+.5-x)/rx)**2+((j+.5-y)/ry)**2;
      if (d>=1) continue;
      const n=j*nx+i;
      const a=values[n],b=values[n+1],c=values[n+nx],e=values[n+nx+1];
      if (!(Math.min(a,b,c,e)>=min && Math.max(a,b,c,e)<=max)) continue;
      const gx=(b+e-a-c)/(.2*kmX), gy=(c+e-a-b)/(.2*kmY); // change per 10 km
      const w=(1-d)**2;
      sum+=w; mx+=w*gx; my+=w*gy;
      xx+=w*gx*gx; yy+=w*gy*gy; xy+=w*gx*gy;
    }
  }
  if (sum<2) return null;
  xx-=.85*mx*mx/sum; yy-=.85*my*my/sum; xy-=.85*mx*my/sum;
  const power=xx+yy+noise*noise*sum;
  return {x:(yy-xx)/power,y:-2*xy/power};
}

// Wind, shear and ascent are sampled inside the diagnosed cloud. Treat
// directions as axes (double angle), so opposing winds need not cancel
// the two flanks of a band. Numbers here are rendering gains.
function layerStructure(part,column,fields,point,amount,all,precip,upper,extension) {
  const [lon,lat]=point;
  const native=bandAxis(amount,fields.surfaceGrid,lon,lat);
  // A total-cover contour need not belong to this layer. Give priority
  // to the layer's own structure, particularly under an upper shield.
  const share=all ? (native ? .38*ramp(part.cover,.1,.7) : .65) : 0;
  const rain=ramp(column.rain/fields.rainHours,0,1.5);
  const rainAxis=part.band<2 ? .21*rain*ramp(part.lifted,0,.3) : 0;
  const cx=(1-share)*(native?.x || 0)+share*(all?.x || 0)+rainAxis*(precip?.x || 0);
  const cy=(1-share)*(native?.y || 0)+share*(all?.y || 0)+rainAxis*(precip?.y || 0);
  // A band boundary in the product need not end a moist rising layer.
  // Keep separate cover tensors, sharing shear only up to its moist lid.
  const roof=extension ? Math.min(extension.top,part.coreTop) : part.top;
  const levels=[];
  for (const p of column.profile) {
    if (p.height<part.base || p.height<=column.height) continue;
    if (p.height>roof) break;
    if (p.height>part.top && (!levels.length || p.temperature>levels.at(-1).temperature+.25)) break;
    if (p.gapBelow && levels.length) { levels.length=0; break; }
    if (!Number.isFinite(p.temperature+p.wet) || (part.band===0 && p.wet>5)) break;
    levels.push(p);
  }
  // Even between pressure surfaces, keep the shape resolved by Surface.
  const divisor=Math.max(1,Math.hypot(cx,cy));
  part.structure={cx:cx/divisor,cy:cy/divisor,levels};
  if (!levels.length) return;
  const first=levels[0],last=levels.at(-1);
  let sum=0,u=0,v=0,tx=0,ty=0,lift=0,inflow=0,turn=0;
  for (let i=0;i<levels.length;i++) {
    const p=levels[i], key=p.pressure+'hPa', prev=levels[i-1];
    const bottom=prev ? (prev.height+p.height)*.5 : part.base;
    const ceiling=i+1<levels.length ? (levels[i+1].height+p.height)*.5 : Math.min(p.height+450,roof);
    const rising=ramp(p.w,0,.075), converging=ramp(p.convergence,.00001,.00010);
    const support=.10+.35*Math.max(rising,converging);
    let tensors=upper.get(p);
    if (!tensors) {
      const wet=bandAxis(fields.air['relative_humidity_'+key],fields.upperGrid,lon,lat,1.5);
      const omega=bandAxis(fields.air['vertical_velocity_'+key],fields.upperGrid,lon,lat,.04,-25,25);
      tensors={wet,omega};
      upper.set(p,tensors);
    }
    const {wet,omega}=tensors;
    const x=cx+.18*(wet?.x || 0)+support*(omega?.x || 0);
    const y=cy+.18*(wet?.y || 0)+support*(omega?.y || 0);
    const speed2=p.u*p.u+p.v*p.v;
    const flow=ramp(Math.sqrt(speed2),3,16)*(part.band===2 ? .57 : .19)*
      (1-ramp(Math.hypot(x,y),0,.72));
    let ax=x,ay=y;
    if (flow>0) {
      ax+=flow*(p.u*p.u-p.v*p.v)/speed2;
      ay+=flow*2*p.u*p.v/speed2;
    }
    const next=levels[i+1] ?? p,a=prev ?? p;
    const dzWind=Math.max(200,next.height-a.height);
    const du=next.u-a.u,dv=next.v-a.v;
    const localShear=1000*Math.hypot(du,dv)/dzWind;
    // With fixed endpoints a turning wind can still deform the middle
    // of a cloud. Reduce this cue where the native band is already clear.
    const gain=.26*ramp(localShear,2,7)*(1-ramp(Math.hypot(x,y),.1,.7));
    if (gain>0) {
      ax+=gain*(du*du-dv*dv)/(du*du+dv*dv);
      ay+=gain*2*du*dv/(du*du+dv*dv);
    }
    const norm=Math.max(.84,Math.hypot(ax,ay));
    levels[i]={height:p.height,temperature:p.temperature,u:p.u,v:p.v,w:p.w,focus:p.focus,
      x:ax/norm,y:ay/norm,shear:Number.isFinite(localShear) ? localShear : 0};
    // Weight by moist thickness and resolved ascent. A reversing wind
    // displaces the plume but weakens support for one coherent roll.
    if (prev) turn+=Math.hypot(p.u-prev.u,p.v-prev.v);
    const dz=(ceiling-bottom)*(.2+.8*ramp(5-p.wet,0,4))*(1+.6*rising);
    sum+=dz; u+=dz*p.u; v+=dz*p.v;
    tx+=dz*x; ty+=dz*y; lift+=dz*rising; inflow+=dz*converging;
  }
  if (part.band!==0 || part.fog || part.wave || part.uncertain || part.type===5 ||
      part.type===9 || !(sum>0) || !Number.isFinite(u+v+turn) ||
      levels.some((p,i)=>i && p.temperature>levels[i-1].temperature+.25)) return;
  const depth=last.height-column.height,span=last.height-first.height;
  const lapse=1000*(column.profile[0].temperature-last.temperature)/depth;
  const mixing=ramp(lapse,4.5,8)*ramp(part.moist,.12,.52)*ramp(depth,250,750)*
    ramp(5000-part.ceiling+column.height,0,2000);
  if (!(mixing>.02)) return;
  const du=last.u-first.u,dv=last.v-first.v,delta=Math.hypot(du,dv);
  const shear=1000*delta/Math.max(250,span);
  const confidence=ramp(shear,1.5,5.5)*ramp(span,200,950)*ramp(delta/Math.max(.01,turn),.45,.95);
  tx/=sum; ty/=sum; lift/=sum; inflow/=sum;
  const band=Math.hypot(tx,ty),cooling=part.cooling || 0;
  const flow=2*Math.atan2(v,u),gradient=2*Math.atan2(dv,du);
  const parallel=ramp(Math.hypot(u,v)/sum,3,12)*(.21+.18*cooling)*(1-.78*confidence);
  const shearWeight=.72*confidence;
  const solid=ramp(part.cover,.62,1)*(.58+.42*Math.max(rain,lift,inflow));
  const weight=mixing*(.59+.18*cooling+.16*lift+.07*rain)*(1-.73*solid);
  const resolved=Math.min(.94,1.45*band);
  const along=weight*(1-resolved);
  const axis=weight*resolved/Math.max(.01,band);
  part.rows={weight,top:Math.min(roof,last.height+250),
    x:axis*tx+along*(parallel*Math.cos(flow)+shearWeight*Math.cos(gradient)),
    y:axis*ty+along*(parallel*Math.sin(flow)+shearWeight*Math.sin(gradient))};
}

export function columnPatterns(parts,column,fields,point,ocean,cover,total,totalGrid) {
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
      return level>height(x,y) ? read : ()=>NaN;
    };
    const east=sample(step,0),west=sample(-step,0),north=sample(0,step),south=sample(0,-step);
    coldAdvection=3.6*(low.u*(east(t)-west(t))+low.v*(north(t)-south(t)))/(2*step);
    const u=fields.air['wind_u_component_'+low.pressure+'hPa'];
    const v=fields.air['wind_v_component_'+low.pressure+'hPa'];
    low.convergence=(west(u)-east(u)+south(v)-north(v))/(2000*step); // local s^-1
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
      if (a.height<part.base || b.height>part.top || a.pressure>400 || b.pressure<150 || b.gapBelow || dz<100 ||
          Math.abs((a.height+b.height)/2-part.top)>2300 || Math.max(speed(a),speed(b))<41.2) continue;
      const shear2=((b.u-a.u)**2+(b.v-a.v)**2)/(dz*dz);
      const n2=9.80665*(theta(b)-theta(a))/(dz*.5*(theta(a)+theta(b)));
      // Bulk Ri of a resolved stable layer. This is not a turbulence product.
      if (n2>0 && shear2>0) support=Math.max(support,part.jet*ramp(.5-n2/shear2,0,.40));
    }
    return support;
  }
  const all=total && totalGrid && bandAxis(total,totalGrid,lon,lat);
  const precip=column.rain>0 && bandAxis(fields.ground?.precipitation,fields.surfaceGrid,
    lon,lat,.2*fields.rainHours,0,500*fields.rainHours);
  const bands=[cover?.cloud_low,cover?.cloud_mid,cover?.cloud_high],upper=new Map();
  for (const part of parts) {
    const level=profile[part.level];
    if (!level) continue;
    if (part.band===0 && low && low.height>=part.base && low.height<=part.top)
      part.cooling=ramp(coldAdvection,.025,.40);
    const extension=part.band===0 && part.coreTop>part.top && part.type!==9 && part.type!==5 &&
      parts.find(p=>p.band===1 && p.bottom===part.bottom && Math.abs(p.base-part.top)<.01 &&
        p.moist>.25 && !p.wave);
    layerStructure(part,column,fields,point,bands[part.band],all,precip,upper,extension);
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
    if (part.band!==0 || part.fog) continue;
    if (part.rows) {
      weights[2]=Math.hypot(part.rows.x,part.rows.y);
      offer(10,weights[2]);
    }
    if (!ocean || !(part.moist>.25)) continue;
    const bottom=profile.find(p=>p.height>=part.base && p.height<=part.top);
    const top=profile.filter(p=>p.height>=part.base && p.height<=part.top).at(-1);
    if (!bottom || !top || top===bottom || profile.some(p=>p.gapBelow && p.height>=bottom.height && p.height<=top.height)) continue;
    const cap=profile[profile.indexOf(top)+1], z=top.height-bottom.height;
    const unstable=ramp((bottom.temperature-top.temperature)*1000/z,4,9);
    const turn=ramp(agreement(bottom,top),.78,.97);
    const shear=Math.hypot(top.u-bottom.u,top.v-bottom.v)*1000/z;
    const weakShear=ramp(5-shear,0,4), gentle=ramp(15-speed(bottom),0,8);
    const cell=turn*weakShear*gentle;
    const capStrength=cap && !cap.gapBelow ? ramp(cap.temperature-top.temperature,-.05,2) : 0;
    const cold=part.cooling || 0;
    const moist=ramp(part.moist,.25,.8);
    if (part.type===6 || part.type===8 || part.type===9) {
      weights[0]=cell*cold*unstable*moist*ramp(1-part.cover,.08,.45);
      weights[1]=cell*capStrength*moist*ramp(part.cover,.40,.78)*(1-.65*cold);
      offer(8,weights[0]);offer(9,weights[1]);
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

