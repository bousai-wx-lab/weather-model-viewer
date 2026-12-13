import { clamp, earthRadius, KM_LAT } from './volume-data.js?v=camera-height';

const radians = Math.PI / 180;
const fields = new WeakMap();
const buffers = new WeakMap();
const binHeight = k => -.5 + 24.5 * (.28 * k / 64 + .72 * (k / 64) ** 2);

// Keep the optical coefficients in column order. A vertical section through
// this volume has the same nonlinear altitude bins as the forecast atlases.
// The two extra channels carry the light and edge contrast weighted by mass,
// so an empty corner does not darken the edge of a neighbouring cloud.
function prepare(overview) {
  const { styleGrid, volume, bounds, weather, shape } = overview;
  const [west,south,dx,dy,cols,rows] = styleGrid;
  const count = cols * rows;
  const mass = new Float32Array(count * 64);
  const light = new Float32Array(mass.length);
  const fringe = new Float32Array(mass.length);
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
        const density=3*(volume[index]/255)**2*(.55+wet+1.5*core)
          *(.52+.76*thin+.8*(1-cover)+core)*(1-.78*ice);
        mass[i]=density;
        light[i]=density*(.42+.51*volume[index+1]/255+.19*(height-.5)+.04*ice);
        fringe[i]=density*(.24+.62*(1-cover)+.24*core+.08*weather[index+2]/255);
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
  const field={west,south,dx,dy,cols,rows,shape,mass,light,fringe,bottom,top};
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

// Adjacent rays share smooth optical moments for this frame only. Opacity
// and radiance are integrated through the full volume. Resolve fine edges
// at each image pixel using its own ray, terrain and illumination.
function opticalGrid(image) {
  const cached=buffers.get(image);
  if (cached) return cached;
  const step=Math.max(1,Math.sqrt(image.width*image.height/15000));
  const width=Math.ceil((image.width-1)/step)+1;
  const height=Math.ceil((image.height-1)/step)+1;
  const grid={width,height,values:new Float32Array(3*width*height)};
  buffers.set(image,grid);
  return grid;
}

// Integrate a fresh image using only the current pose and its terrain.
// t, including the terrain stop, is distance along the camera's forward
// axis. The radial component of each interval is unscaled before absorption.
export function paintClouds(image,view,style,overview,scene) {
  const {width,height,data}=image;
  data.fill(0);
  const {west,south,dx,dy,cols,rows,shape,mass,light,fringe,bottom,top}=fields.get(overview) ?? prepare(overview);
  const [lon0,lat0,stepLon,stepLat,nx,ny]=overview.grid;
  const {amount}=overview;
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
      const bias=Math.min(.95,span*metric/45);
      let previous=start, transmission=1, radiance=0, distance=0;
      for (let n=1;n<=40 && transmission>.008;n++) {
        const f=n/40;
        const next=start+span*f*(1-bias*(1-f));
        const interval=next-previous, t=previous+phase*interval;
        previous=next;
        const polar=eyePolar+t*polarStep;
        if (polar<minPolar || polar>maxPolar) continue;
        const e=eyeE+t*east, equator=eyeEquator+t*equatorStep;
        const lon=view.lon+Math.atan2(e,equator)/radians;
        const i=Math.floor((lon-lon0)/stepLon+.5);
        if (i<0 || i>=nx) continue;
        const horizontal2=e*e+equator*equator;
        const lat=Math.atan2(polar,Math.sqrt(horizontal2))/radians;
        const j=Math.floor((lat-lat0)/stepLat+.5);
        if (j<0 || j>=ny) continue;
        const cell=4*(j*nx+i);
        const cover=amount[cell]+amount[cell+1];
        if (!cover) continue;
        const radius=Math.sqrt(horizontal2+polar*polar);
        const z=(radius-earthRadius)/scale;
        if (z>amount[cell+2]*.1) continue;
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
        const shapeIndex=4*((iy+(k>>3)*rows)*cols*8+ix+(k%8)*cols);
        const eastIndex=ix+1<cols ? shapeIndex+4 : shapeIndex;
        const upIndex=iy+1<rows ? cols*32 : 0;
        const driftX=(shape[shapeIndex]*(1-tx)+shape[eastIndex]*tx)*(1-ty)
          +(shape[shapeIndex+upIndex]*(1-tx)+shape[eastIndex+upIndex]*tx)*ty;
        const driftY=(shape[shapeIndex+1]*(1-tx)+shape[eastIndex+1]*tx)*(1-ty)
          +(shape[shapeIndex+upIndex+1]*(1-tx)+shape[eastIndex+upIndex+1]*tx)*ty;
        const px=(lon-135)*91-.02*(driftX-128);
        const py=(lat-36)*KM_LAT-.02*(driftY-128);
        const bank=noise(.048*px+.032*py,.048*py-.032*px,z*.29);
        const edge=noise(.28*px+bank,.28*py-bank,z*1.68);
        const texture=.63*bank+.37*edge;
        const occupied=clamp(2.4*(cover*.01+.64*texture-.2),0,1);
        if (!occupied) continue;
        const contrast=interpolate(fringe,p,q,p+nextRow,q+nextRow,tx,ty,tz)/density;
        const sigma=density*occupied*(1+1.5*contrast*texture);
        if (sigma<=0) continue;
        const sky=interpolate(light,p,q,p+nextRow,q+nextRow,tx,ty,tz)/density;
        const radial=(b+a*t)/radius;
        const path=interval*Math.sqrt(Math.max(0,a-radial*radial*stretch));
        const weight=transmission*(1-Math.exp(-path*sigma*extinction));
        radiance+=weight*clamp(sky+.19*texture+.08*edge,.38,1.06);
        distance+=weight*t;
        transmission-=weight;
      }
      const index=3*(y*grid.width+x);
      values[index]=1-transmission;
      values[index+1]=radiance;
      values[index+2]=distance;
    }
  }
  for (let y=0;y<height;y++) {
    const v=(1-(2*y+1)/height)/view.lens;
    const forward=cp+v*sp, up=v*cp-sp;
    const row=Math.floor((y+.5)*scene.height/height)*scene.width;
    const gy=stepY ? y/stepY : 0, iy=Math.floor(gy), dy=gy-iy;
    const stride=iy+1<grid.height ? 3*grid.width : 0;
    for (let x=0;x<width;x++) {
      const gx=stepX ? x/stepX : 0, ix=Math.floor(gx), dx=gx-ix;
      const a=3*(iy*grid.width+ix), b=ix+1<grid.width ? a+3 : a;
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
      const px=(view.lon-135+Math.atan2(e,equator)/radians)*91;
      const py=(Math.atan2(sl*u+cl*n,Math.sqrt(e*e+equator*equator))/radians-36)*KM_LAT;
      // Fade subpixel features with the physical footprint of the ray.
      const footprint=t*2/(height*view.lens);
      const plume=noise(.19*px+.08*py,.19*py-.08*px,1.5*z)/(1+.22*footprint);
      const edge=noise(.94*px+plume,.94*py-plume,4.2*z)/(1+footprint);
      const contrast=.65*plume+.35*edge;
      const radiance=(values[a+1]*wa+values[b+1]*wb+values[c+1]*wc+values[d+1]*wd)/alpha;
      const value=255*daylight*clamp(radiance+.2*contrast,.36,1.06), pixel=4*(y*width+x);
      data[pixel]=value*(.94+.06*warmth);
      data[pixel+1]=value*(.965-.05*warmth);
      data[pixel+2]=value*(1-.17*warmth);
      data[pixel+3]=255*alpha*(1+1.2*contrast*(1-alpha));
    }
  }
}
