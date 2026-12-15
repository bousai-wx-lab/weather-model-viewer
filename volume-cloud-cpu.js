import { clamp, earthRadius, KM_LAT } from './volume-data.js?v=camera-height';

const radians = Math.PI / 180;
const fields = new WeakMap();
const buffers = new WeakMap();
const binHeight = k => -.5 + 24.5 * (.28 * k / 64 + .72 * (k / 64) ** 2);

// Keep the optical coefficients in column order. A vertical section through
// this volume has the same nonlinear altitude bins as the forecast atlases.
// The two extra channels carry light and convective activity weighted by mass,
// so an empty corner does not darken the edge of a neighbouring cloud.
function prepare(overview) {
  const { styleGrid, volume, bounds, weather, shape } = overview;
  const [west,south,dx,dy,cols,rows] = styleGrid;
  const [lon0,lat0,stepLon,stepLat,nx,ny]=overview.grid;
  const count = cols * rows;
  const mass = new Float32Array(count * 64);
  const light = new Float32Array(mass.length);
  const activity = new Float32Array(mass.length);
  const lower = new Uint8Array(count).fill(64), upper = new Uint8Array(count);
  for (let k=0; k<64; k++) {
    const offset = 4 * cols * ((k%8) + (k>>3)*8*rows);
    for (let y=0; y<rows; y++) {
      let index=offset+y*cols*32;
      for (let x=0; x<cols; x++, index+=4) {
        if (!volume[index]) continue;
        const cell=y*cols+x, i=cell*64+k;
        const wet=weather[index+1]/255, lift=weather[index]/255, ice=weather[index+3]/255;
        const cover=bounds[index]/255;
        const height=clamp(5*volume[index+2]/255-2,0,1);
        const core=Math.max(0,(volume[index+3]-128)/127)*lift*wet;
        const thin=bounds[index+1]/255;
        const rowStrength=clamp((128-bounds[index+2])/73,0,1);
        let fraction=1;
        if (rowStrength>0) {
          const gx=clamp(Math.round((west+dx*x-lon0)/stepLon),0,nx-1);
          const gy=clamp(Math.round((south+dy*y-lat0)/stepLat),0,ny-1);
          const total=overview.guide[4*(gy*nx+gx)]/255;
          fraction-=rowStrength*(1-Math.max(.15,cover,total));
        }
        const density=3*(volume[index]/255)**2*(.55+wet+1.1*core)
          *(.52+.76*thin+.8*(1-cover)+.8*core)*(1-.64*ice)/fraction;
        mass[i]=density/(1+.23*density);
        light[i]=mass[i]*(.375+.445*volume[index+1]/255+.164*(height-.5)+.026*ice);
        activity[i]=mass[i]*Math.max(rowStrength,clamp((core-.025)*2.6,0,1))*(1-ice);
        lower[cell]=Math.min(lower[cell],k);
        upper[cell]=k;
      }
    }
  }
  // Conservative empty intervals at every 2 x 2 footprint. A wet bin
  // contributes up to the adjacent midpoint on either side.
  const bottom=new Float32Array(count), top=new Float32Array(count);
  for (let y=0;y<rows;y++) {
    const up=y+1<rows ? cols : 0;
    for (let x=0;x<cols;x++) {
      const a=y*cols+x, b=x+1<cols ? a+1 : a;
      bottom[a]=binHeight(Math.min(lower[a],lower[b],lower[a+up],lower[b+up])-.5);
      top[a]=binHeight(Math.max(upper[a],upper[b],upper[a+up],upper[b+up])+1.5);
    }
  }
  const field={west,south,dx,dy,cols,rows,shape,mass,light,activity,bottom,top};
  fields.set(overview,field);
  return field;
}

// Stable 3D texture in geographical space. Different horizontal and
// vertical scales let a bank turn over within a shallow layer.
function noise(x,y,z) {
  const i=Math.floor(x), j=Math.floor(y), k=Math.floor(z);
  const key=i+733*j+19391*k;
  x-=i; y-=j; z-=k;
  x*=x*(3-2*x); y*=y*(3-2*y); z*=z*(3-2*z);
  return interpolate(random,key,key+1,key+733,key+734,x,y,z,19391);
}

const random=new Float32Array(65536);
let seed=625947;
for (let i=0;i<random.length;i++) {
  seed^=seed<<13; seed^=seed>>>17; seed^=seed<<5;
  random[i]=seed/2147483648;
}

function interpolate(values,a,b,c,d,x,y,z,step=1) {
  const mask=step===1 ? -1 : 65535;
  const left=values[a&mask]*(1-z)+values[(a+step)&mask]*z;
  const right=values[b&mask]*(1-z)+values[(b+step)&mask]*z;
  const farLeft=values[c&mask]*(1-z)+values[(c+step)&mask]*z;
  const farRight=values[d&mask]*(1-z)+values[(d+step)&mask]*z;
  return (left*(1-x)+right*x)*(1-y)+(farLeft*(1-x)+farRight*x)*y;
}

// The surface forecast can be finer than the cloud profile atlas.
function channel(bytes,i,right,up,x,y) {
  return (bytes[i]*(1-x)+bytes[i+right]*x)*(1-y)
    +(bytes[i+up]*(1-x)+bytes[i+up+right]*x)*y;
}

function layerRatio(overview,lon,lat,z,column,tx,ty) {
  const {detail,cuts,styleGrid,fieldGrid}=overview;
  const cols=styleGrid[4],rows=styleGrid[5];
  const a=4*column,dx=column%cols+1<cols ? 4 : 0,dy=column+cols<cols*rows ? 4*cols : 0;
  const w=channel(cuts,a+3,dx,dy,tx,ty);
  if (!w) return 1;
  const [west,south,sx,sy,nx,ny]=fieldGrid;
  const x=clamp((lon-west)/sx,0,nx-1),y=clamp((lat-south)/sy,0,ny-1);
  const i=Math.min(nx-2,Math.floor(x)),j=Math.min(ny-2,Math.floor(y));
  const lo=.05*channel(cuts,a+1,dx,dy,tx,ty)*255/w-.5;
  const hi=.05*channel(cuts,a+2,dx,dy,tx,ty)*255/w-.5;
  const band=z<lo ? 0 : z<hi ? 1 : 2;
  const scale=channel(detail,4*(j*nx+i)+band,4,4*nx,x-i,y-j)/128;
  return 1+(scale-1)*w/255;
}

// Blend fixed geographic fibres using the double-angle tangent. Rotating
// the coordinates themselves with each sample would break curved streaks.
function fibres(x,y,z,ax,ay) {
  const u=ax*ax, v=ay*ay;
  if (u+v<.001) return 0;
  const diagonal=ay<0 ? -1 : 1;
  const straight=ax<0 ? noise(.033*y,.27*x,z) : noise(.033*x,.27*y,z);
  const slant=noise(.023*(x+diagonal*y),.191*(y-diagonal*x),z);
  return (u*straight+v*slant)/Math.sqrt(u+v);
}

// Adjacent rays share smooth optical moments for this frame only. Opacity
// and radiance are integrated through the full volume. Resolve fine edges
// at each image pixel using its own ray, terrain and illumination.
function opticalGrid(image) {
  const cached=buffers.get(image);
  if (cached) return cached;
  const step=Math.max(1,Math.sqrt(image.width*image.height/15000));
  const width=Math.ceil((image.width-1)/step)+1;
  const height=Math.ceil((image.height-1)/step)+1;
  const grid={width,height,values:new Float32Array(5*width*height)};
  buffers.set(image,grid);
  return grid;
}

// Integrate a fresh image using only the current pose and its terrain.
// t, including the terrain stop, is distance along the camera's forward
// axis. The radial component of each interval is unscaled before absorption.
export function paintClouds(image,view,style,overview,scene) {
  const {width,height,data}=image;
  data.fill(0);
  const {west,south,dx,dy,cols,rows,shape,mass,light,activity,bottom,top}=fields.get(overview) ?? prepare(overview);
  const [lon0,lat0,stepLon,stepLat,nx,ny]=overview.grid;
  const {guide}=overview;
  const sl=Math.sin(view.lat*radians), cl=Math.cos(view.lat*radians);
  const sy=Math.sin(view.yaw), cy=Math.cos(view.yaw), sp=Math.sin(view.pitch), cp=Math.cos(view.pitch);
  const scale=view.exaggeration, stretch=1-1/(scale*scale);
  const eyeE=view.distance*cp*sy, eyeN=-view.distance*cp*cy;
  const eyeU=earthRadius+view.distance*sp+view.focusHeight*scale/1000;
  const eyeSquared=eyeE*eyeE+eyeN*eyeN+eyeU*eyeU;
  const highRadius=earthRadius+scale*Math.min(24,overview.volumeTop/1000+.65);
  const lowRadius=earthRadius-.5*scale;
  const outer=eyeSquared-highRadius**2, inner=eyeSquared-lowRadius**2;
  // Reject complete ray segments outside the forecast before evaluating
  // longitude and latitude. Meridian planes are linear in ray distance.
  // The polar interval includes every radius between the two shells.
  const westAngle=(lon0-.5*stepLon-view.lon)*radians;
  const eastAngle=(lon0+(nx-.5)*stepLon-view.lon)*radians;
  const bounded=stepLon>0 && eastAngle-westAngle<Math.PI;
  const sw=Math.sin(westAngle), cw=Math.cos(westAngle);
  const se=Math.sin(eastAngle), ce=Math.cos(eastAngle);
  const eyeEquator=cl*eyeU-sl*eyeN, eyePolar=sl*eyeU+cl*eyeN;
  const westOrigin=cw*eyeE-sw*eyeEquator, eastOrigin=se*eyeEquator-ce*eyeE;
  const sinSouth=Math.sin(clamp(lat0-.5*stepLat,-90,90)*radians);
  const sinNorth=Math.sin(clamp(lat0+(ny-.5)*stepLat,-90,90)*radians);
  const minPolar=Math.min(sinSouth*lowRadius,sinSouth*highRadius)-1e-6;
  const maxPolar=Math.max(sinNorth*lowRadius,sinNorth*highRadius)+1e-6;
  const extinction=style.density*style.opacity;
  const sun=view.sun, sunHeight=sun ? Math.max(0,sun[2]) : 0;
  const daylight=sun ? (.48+.52*clamp((sun[2]+.12)*3,0,1))*(.71+.29*Math.sqrt(sunHeight)) : 1;
  const warmth=sun ? clamp((.45-sunHeight)*3,0,1)*Math.min(1,sunHeight*12) : 0;
  const lensX=scene.width/scene.height/view.lens;
  const grid=opticalGrid(image), values=grid.values;
  const stepX=(width-1)/Math.max(1,grid.width-1), stepY=(height-1)/Math.max(1,grid.height-1);
  values.fill(0);
  for (let y=0;y<grid.height;y++) {
    const v=(1-(2*y*stepY+1)/height)/view.lens;
    const forward=cp+v*sp, up=v*cp-sp;
    const row=Math.floor((y*stepY+.5)*scene.height/height)*scene.width;
    for (let x=0;x<grid.width;x++) {
      const h=((2*x*stepX+1)/width-1)*lensX;
      const east=h*cy-forward*sy, north=h*sy+forward*cy;
      const a=1+h*h+v*v, b=eyeE*east+eyeN*north+eyeU*up;
      const disc=b*b-a*outer;
      if (disc<=0 || (outer>0 && b>=0)) continue;
      const root=Math.sqrt(disc);
      const start=Math.max(0,(-b-root)/a);
      let stop=Math.min((-b+root)/a,scene.depth[row+Math.floor((x*stepX+.5)*scene.width/width)]);
      if (b<0 && inner>0 && b*b>=a*inner) stop=Math.min(stop,(-b-Math.sqrt(b*b-a*inner))/a);
      const metric=Math.sqrt(a-up*up*stretch);
      if (style.range>0) stop=Math.min(stop,style.range/metric);
      if (stop<=start) continue;
      const equatorStep=cl*up-sl*north, polarStep=sl*up+cl*north;
      const polarStart=eyePolar+polarStep*start, polarStop=eyePolar+polarStep*stop;
      if (Math.max(polarStart,polarStop)<minPolar || Math.min(polarStart,polarStop)>maxPolar) continue;
      if (bounded) {
        const westStep=cw*east-sw*equatorStep, eastStep=se*equatorStep-ce*east;
        if (westOrigin+westStep*(westStep>0 ? stop : start)<-1e-6 ||
            eastOrigin+eastStep*(eastStep>0 ? stop : start)<-1e-6) continue;
      }

      const span=stop-start;
      const phase=.5+.4*(((x*.754877666+y*.569840296)%1)-.5);
      // A continuous spacing schedule across the whole visible interval.
      // Close paths get small initial steps even when the horizon is far.
      const downward=clamp((-(b+a*stop)/(earthRadius*Math.sqrt(a))-.55)/.39,0,1)
        *clamp(((eyeU-earthRadius)/scale-5)/9,0,1);
      const bias=(1-downward)*Math.min(.95,span*metric/45)-.43*downward;
      let previous=start, transmission=1, radiance=0, distance=0, convection=0, coverage=0;
      for (let n=1;n<=40 && transmission>.008;n++) {
        const f=n/40;
        const next=start+span*f*(1-bias*(1-f));
        const interval=next-previous, t=previous+phase*interval;
        previous=next;
        const polar=eyePolar+t*polarStep;
        if (polar<minPolar || polar>maxPolar) continue;
        const e=eyeE+t*east, equator=eyeEquator+t*equatorStep;
        const lon=view.lon+Math.atan2(e,equator)/radians;
        const mx=(lon-lon0)/stepLon, i=Math.floor(mx+.5);
        if (i<0 || i>=nx) continue;
        const horizontal2=e*e+equator*equator;
        const lat=Math.atan2(polar,Math.sqrt(horizontal2))/radians;
        const my=(lat-lat0)/stepLat, j=Math.floor(my+.5);
        if (j<0 || j>=ny) continue;
        const cell=4*(j*nx+i);
        if (!guide[cell]) continue;
        const radius=Math.sqrt(horizontal2+polar*polar);
        const z=(radius-earthRadius)/scale;
        if (z>guide[cell+2]*.1) continue;
        const gx=clamp((lon-west)/dx,0,cols-1), gy=clamp((lat-south)/dy,0,rows-1);
        const ix=Math.floor(gx), iy=Math.floor(gy);
        const column=iy*cols+ix;
        if (z<bottom[column] || z>top[column]) continue;
        const level=clamp(64*(Math.sqrt(.0784+2.88*Math.max(0,(z+.5)/24.5))-.28)/1.44-.5,0,63);
        const k=Math.min(62,Math.floor(level)), tz=level-k;
        const tx=gx-ix, ty=gy-iy;
        const p=64*column+k, q=ix+1<cols ? p+64 : p;
        const nextRow=iy+1<rows ? 64*cols : 0;
        const density=interpolate(mass,p,q,p+nextRow,q+nextRow,tx,ty,tz);
        if (density<=.0001) continue;
        const x0=Math.max(0,Math.floor(mx)), y0=Math.max(0,Math.floor(my));
        const cover=channel(guide,4*(y0*nx+x0),x0+1<nx ? 4 : 0,y0+1<ny ? nx*4 : 0,
          Math.max(0,mx-x0),Math.max(0,my-y0))/255;
        const core=interpolate(activity,p,q,p+nextRow,q+nextRow,tx,ty,tz)/density;
        const shapeIndex=4*((iy+(k>>3)*rows)*cols*8+ix+(k%8)*cols);
        const right=ix+1<cols ? 4 : 0, above=iy+1<rows ? cols*32 : 0;
        const upperIndex=shapeIndex+4*cols*((k%8===7) ? 8*rows-7 : 1);
        const driftX=(1-tz)*channel(shape,shapeIndex,right,above,tx,ty)+tz*channel(shape,upperIndex,right,above,tx,ty);
        const driftY=(1-tz)*channel(shape,shapeIndex+1,right,above,tx,ty)+tz*channel(shape,upperIndex+1,right,above,tx,ty);
        const px=(lon-135)*91-.02*(driftX-128)*91/(KM_LAT*Math.max(.1,Math.sqrt(horizontal2)/radius));
        const py=(lat-36)*KM_LAT-.02*(driftY-128);
        const bank=noise(.048*px+.032*py,.048*py-.032*px,z*.29);
        const edge=core>.001 ? noise(.28*px+bank,.28*py-bank,z*1.68) : 0;
        let texture=.12*bank+core*(.62*bank+.4*edge);
        if (core>.01 && z<7.5) {
          const streets=overview.streets;
          const north=iy+1<rows ? cols*4 : 0;
          const axisX=(channel(streets,column*4,right,north,tx,ty)-128)/127;
          const axisY=(channel(streets,column*4+1,right,north,tx,ty)-128)/127;
          const support=channel(streets,column*4+3,right,north,tx,ty);
          const roof=8*channel(streets,column*4+2,right,north,tx,ty)/Math.max(1,support)-.5;
          if (z<roof) texture+=core*1.9*fibres(px,py,.16*z,axisX,axisY);
        }
        const sigma=density*cover*(.72+.28*cover)*Math.max(.02,1+1.52*texture)*
          layerRatio(overview,lon,lat,z,column,tx,ty);
        if (sigma<=0) continue;
        const sky=interpolate(light,p,q,p+nextRow,q+nextRow,tx,ty,tz)/density;
        const radial=(b+a*t)/radius;
        const path=interval*Math.sqrt(Math.max(0,a-radial*radial*stretch));
        const weight=transmission*(1-Math.exp(-path*sigma*extinction));
        radiance+=weight*(.78+.22*cover)*clamp(sky+.19*texture+.08*core*edge,.38,1.06);
        distance+=weight*t;
        convection+=weight*core;
        coverage+=weight*cover;
        transmission-=weight;
      }
      const index=5*(y*grid.width+x);
      values[index]=1-transmission;
      values[index+1]=radiance;
      values[index+2]=distance;
      values[index+3]=convection;
      values[index+4]=coverage;
    }
  }
  for (let y=0;y<height;y++) {
    const v=(1-(2*y+1)/height)/view.lens;
    const forward=cp+v*sp, up=v*cp-sp;
    const row=Math.floor((y+.5)*scene.height/height)*scene.width;
    const gy=stepY ? y/stepY : 0, iy=Math.floor(gy), dy=gy-iy;
    const stride=iy+1<grid.height ? 5*grid.width : 0;
    for (let x=0;x<width;x++) {
      const gx=stepX ? x/stepX : 0, ix=Math.floor(gx), dx=gx-ix;
      const a=5*(iy*grid.width+ix), b=ix+1<grid.width ? a+5 : a;
      const c=a+stride, d=b+stride;
      const wa=(1-dx)*(1-dy), wb=dx*(1-dy), wc=(1-dx)*dy, wd=dx*dy;
      const alpha=values[a]*wa+values[b]*wb+values[c]*wc+values[d]*wd;
      if (alpha<.002) continue;
      const t=(values[a+2]*wa+values[b+2]*wb+values[c+2]*wc+values[d+2]*wd)/alpha;
      if (t>scene.depth[row+Math.floor((x+.5)*scene.width/width)]) continue;
      const h=((2*x+1)/width-1)*lensX;
      const e=eyeE+t*(h*cy-forward*sy), n=eyeN+t*(h*sy+forward*cy), u=eyeU+t*up;
      const equator=cl*u-sl*n;
      const z=(Math.sqrt(e*e+n*n+u*u)-earthRadius)/scale;
      const lon=view.lon+Math.atan2(e,equator)/radians;
      const lat=Math.atan2(sl*u+cl*n,Math.sqrt(e*e+equator*equator))/radians;
      const px=(lon-135)*91, py=(lat-36)*KM_LAT;
      const mx=clamp((lon-lon0)/stepLon,0,nx-1), my=clamp((lat-lat0)/stepLat,0,ny-1);
      const i=Math.floor(mx), j=Math.floor(my), index=4*(j*nx+i);
      const right=i+1<nx ? 4 : 0, above=j+1<ny ? 4*nx : 0;
      const ax=(channel(guide,index+1,right,above,mx-i,my-j)-128)/127;
      const ay=(channel(guide,index+3,right,above,mx-i,my-j)-128)/127;
      const core=(values[a+3]*wa+values[b+3]*wb+values[c+3]*wc+values[d+3]*wd)/alpha;
      // Restore narrow gaps lost by the coarse image grid. For slanted
      // paths a single column at the mean distance cannot stand in for
      // the whole ray, so fade the correction as the path turns horizontal.
      const steep=clamp((Math.abs(up)/Math.sqrt(1+h*h+v*v)-.7)/.28,0,1);
      let opacity=alpha;
      if (steep>0) {
        const local=channel(guide,index,right,above,mx-i,my-j)/255;
        const average=(values[a+4]*wa+values[b+4]*wb+values[c+4]*wc+values[d+4]*wd)/alpha;
        const ratio=Math.min(2,local/Math.max(.01,average));
        opacity+=steep*alpha*(ratio/Math.max(.001,1-alpha+alpha*ratio)-1);
        if (opacity<=.002) continue;
      }
      // Fade subpixel features with the physical footprint of the ray.
      const footprint=t*2/(height*view.lens);
      const plume=noise(.19*px+.08*py,.19*py-.08*px,1.5*z);
      const edge=core>.001 ? noise(.94*px+plume,.94*py-plume,4.2*z)/(1+footprint) : 0;
      const streak=fibres(px,py,.43*z,ax,ay);
      const contrast=((.08+.57*core)*plume+.49*(1-core)*streak)/(1+.22*footprint)+.35*core*edge;
      const radiance=(values[a+1]*wa+values[b+1]*wb+values[c+1]*wc+values[d+1]*wd)/alpha;
      const value=255*daylight*clamp(radiance+.2*contrast,.36,1.06), pixel=4*(y*width+x);
      data[pixel]=value*(.94+.06*warmth);
      data[pixel+1]=value*(.965-.05*warmth);
      data[pixel+2]=value*(1-.17*warmth);
      data[pixel+3]=255*opacity*(1+1.2*contrast*(1-opacity));
    }
  }
}
