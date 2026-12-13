// Worker implementation of the cloud field in volume-render.js. Keep the
// octave coordinates and gradient hash identical across both renderers.
import { gradientDirections } from './volume-clouds.js?v=cloud-quality-v13';
import { clamp, KM_LAT } from './volume-data.js?v=cloud-ascent-texture';

const radians = Math.PI / 180;
const mix = (a,b,t) => a + (b-a)*t;
const unit = value => clamp(value,0,1);
function smooth(low,high,value) {
  const t=unit((value-low)/(high-low));
  return t*t*(3-2*t);
}

// The texture is shared by forecasts. Read it lazily since workers can
// receive the next forecast while a previous image is still being drawn.
let gradients;
function impulse(out,i,j,k,x,y,z) {
  const t=.5-x*x-y*y-z*z;
  if (t<=0) return;
  // The lattice indices are signed integers. GLSL mod floors the quotient.
  const ax=i-251*Math.floor(i/251), ay=j-251*Math.floor(j/251), az=k-251*Math.floor(k/251);
  const bx=i-241*Math.floor(i/241), by=j-241*Math.floor(j/241), bz=k-241*Math.floor(k/241);
  const u=(ax*(ay+37)+ay*(az+89)+az*(ax+113))&255;
  const v=(bx*(bz+151)+by*(3*bx+19)+bz*(7*by+71))&255;
  const index=4*(256*v+u);
  const gx=gradients[index]/127.5-1, gy=gradients[index+1]/127.5-1, gz=gradients[index+2]/127.5-1;
  const f=gx*x+gy*y+gz*z;
  const weight=37*t*t*t;
  out[0]+=.17*weight*(t*gx-8*f*x);
  out[1]+=.17*weight*(t*gy-8*f*y);
  out[2]+=.17*weight*(t*gz-8*f*z);
  out[3]+=weight*t*f;
}

function field3(out,x,y,z) {
  const skew=(x+y+z)/3;
  const i=Math.floor(x+skew), j=Math.floor(y+skew), k=Math.floor(z+skew);
  const unskew=(i+j+k)/6;
  x+=unskew-i;
  y+=unskew-j;
  z+=unskew-k;
  const xy=Number(x>=y), yz=Number(y>=z), zx=Number(z>x);
  const ax=xy & (1-zx), ay=yz & (1-xy), az=zx & (1-yz);
  const bx=xy | (1-zx), by=yz | (1-xy), bz=zx | (1-yz);
  out[0]=out[1]=out[2]=out[3]=0;
  impulse(out,i,j,k,x,y,z);
  impulse(out,i+ax,j+ay,k+az,x-ax+1/6,y-ay+1/6,z-az+1/6);
  impulse(out,i+bx,j+by,k+bz,x-bx+1/3,y-by+1/3,z-bz+1/3);
  impulse(out,i+1,j+1,k+1,x-.5,y-.5,z-.5);
}

function rotated(out,x,y,z,c,s,frequency) {
  field3(out,(c*x-s*y)*frequency,(s*x+c*y)*frequency,z);
}
function slope(left,right) {
  return left*right>0 ? 2*left*right/(left+right) : 0;
}

// Coordinates are in grid cells relative to the centre of the first texel.
// Precompute the four horizontal weights once for all layers and channels.
function footprint(width,height,stride) {
  let index, right, up, sw, se, nw, ne;
  function move(x,y) {
    x=clamp(x,0,width-1);
    y=clamp(y,0,height-1);
    const ix=Math.floor(x), iy=Math.floor(y);
    index=iy*stride+ix*4;
    right=ix+1<width ? 4 : 0;
    up=iy+1<height ? stride : 0;
    const dx=x-ix, dy=y-iy;
    sw=(1-dx)*(1-dy);
    se=dx*(1-dy);
    nw=(1-dx)*dy;
    ne=dx*dy;
  }
  function read(bytes,offset) {
    const i=index+offset;
    return bytes[i]*sw+bytes[i+right]*se+bytes[i+up]*nw+bytes[i+up+right]*ne;
  }
  return {move,read};
}

// One bit per height interval in a horizontal cell. Both endpoints of a
// constant Hermite interval have zero tangent, even next to a wet layer.
// Reject a cell only when all eight corners are dry AND have zero drift.
// Otherwise the wind may displace the lookup into an adjacent wet cell.
const coverageCache=new WeakMap();
function atlasCoverage(overview) {
  const cached=coverageCache.get(overview);
  if (cached) return cached;
  const {styleGrid,volume,shape}=overview;
  const width=styleGrid[4], height=styleGrid[5];
  const offsets=new Int32Array(64);
  const coverage=new Uint32Array(2*width*height);
  for (let k=0;k<64;k++) {
    offsets[k]=4*width*((k%8)+8*height*(k>>3));
    const bit=1<<(k&31);
    let word=k>>5;
    for (let y=0;y<height;y++) {
      let texel=offsets[k]+y*width*32;
      for (let x=0;x<width;x++,texel+=4,word+=2) {
        if (volume[texel] || shape[texel]!==128 || shape[texel+1]!==128) coverage[word]|=bit;
      }
    }
  }
  // Fold the next column and row into this one before visiting them.
  // Altitude 32 also supplies the upper endpoint of interval 31.
  for (let y=0;y<height;y++) {
    const up=y+1<height ? 2*width : 0;
    for (let x=0;x<width;x++) {
      const i=2*(y*width+x), j=x+1<width ? i+2 : i;
      const low=coverage[i]|coverage[j]|coverage[i+up]|coverage[j+up];
      const high=coverage[i+1]|coverage[j+1]|coverage[i+up+1]|coverage[j+up+1];
      coverage[i]=low|(low>>>1)|(high<<31);
      coverage[i+1]=high|(high>>>1);
    }
  }
  const index={coverage,offsets};
  coverageCache.set(overview,index);
  return index;
}

// Pass the current solar direction when preparing a view. Only brightness
// depends on it. sample() reuses its two-element result across calls.
export function cloudFieldSampler(overview,sun=[0,0,1]) {
  gradients ??= gradientDirections().pixels;
  const {amount,shape,volume,bounds,weather,motifs}=overview;
  const [west,south,dx,dy,nx,ny]=overview.grid;
  const [originLon,originLat,stepLon,stepLat,width,height]=overview.styleGrid;
  const surface=footprint(nx,ny,4*nx);
  const form=footprint(width,height,4*width*8);
  const atlas=footprint(width,height,4*width*8);
  const maps=footprint(width,height,4*width);
  const tower=4*width*height;
  const {coverage,offsets}=atlasCoverage(overview);
  let prev, lower, upper, next, fraction, blend;
  function profile(bytes,channel,at=atlas) {
    const a=at.read(bytes,lower+channel), b=at.read(bytes,upper+channel);
    if (a===b) return a;
    const left=slope(a-at.read(bytes,prev+channel),b-a);
    const right=slope(b-a,at.read(bytes,next+channel)-b);
    return mix(a,b,blend)+fraction*(1-fraction)*((1-fraction)*left-fraction*right);
  }

  // Retain the gradient and scalar of each octave for the finer scales
  // and rim lighting. No per-sample arrays or per-ray noise textures.
  const result=new Float64Array(2);
  const belt=new Float64Array(4), patch=new Float64Array(4);
  const bank=new Float64Array(4), plume=new Float64Array(4);
  const lobe=new Float64Array(4), eddy=new Float64Array(4);
  const curl=new Float64Array(4), edge=new Float64Array(4);
  const stream=new Float64Array(4), wisps=new Float64Array(4);
  const cosine=new Float64Array(12), sine=new Float64Array(12);
  for (let i=0;i<12;i++) {
    cosine[i]=Math.cos(i*.261799388);
    sine[i]=Math.sin(i*.261799388);
  }
  function filaments(x,y,z,sector) {
    const i=(sector+12)%12;
    const qx=cosine[i]*x+sine[i]*y, qy=-sine[i]*x+cosine[i]*y;
    field3(stream,qx*.008,qy*.048,z*.39);
    field3(wisps,qx*.023+stream[1]*.22,qy*.21+stream[3]*.22,z*1.34);
    return .81*stream[3]+.45*wisps[3];
  }

  function shapedCloud(lon,lat,z,lighting) {
    const x=(lon-west)/dx, y=(lat-south)/dy;
    if (x<-.5 || x>=nx-.5 || y<-.5 || y>=ny-.5) return 0;
    const levelIndex=clamp(64*(Math.sqrt(.0784+2.88*Math.max(0,(z+.5)/24.5))-.28)/1.44-.5,0,63);
    const k=Math.floor(levelIndex);
    const cellX=(lon-originLon)/stepLon, cellY=(lat-originLat)/stepLat;
    const i=clamp(Math.floor(cellX),0,width-1), j=clamp(Math.floor(cellY),0,height-1);
    if (!(coverage[2*(j*width+i)+(k>>5)] & (1<<(k&31)))) return 0;
    surface.move(x,y);
    // Missing totals have their layer-derived fallback in green. The
    // producer never writes green where a valid zero was reported.
    const total=unit((surface.read(amount,0)+surface.read(amount,1))*.01);
    if (total<=0) return 0;
    prev=offsets[Math.max(0,k-1)];
    lower=offsets[k];
    upper=offsets[Math.min(63,k+1)];
    next=offsets[Math.min(63,k+2)];
    fraction=levelIndex-k;
    blend=fraction*fraction*(3-2*fraction);

    form.move(cellX,cellY);
    const driftX=(profile(shape,0,form)-128)*.02*91/(KM_LAT*Math.max(.1,Math.cos(lat*radians)));
    const driftY=(profile(shape,1,form)-128)*.02;
    const sourceX=cellX-driftX/(stepLon*91), sourceY=cellY-driftY/(stepLat*KM_LAT);
    atlas.move(sourceX,sourceY);
    const column=profile(volume,0);
    if (column<=.0001*255) return 0;
    const support=profile(bounds,3);
    if (support<.0001*255) return 0;
    const mass=3*column*column/(255*support);
    const layerHeight=5*profile(volume,2)/support-2;
    const h=unit(layerHeight);
    const inv=profile(bounds,1)/support;
    const depth=.09/Math.max(.003,inv*inv);
    const regime=clamp((255*profile(volume,3)/support-128)/127,-1,1);
    const sheet=smooth(.03,.84,-regime);
    const lift=unit(profile(weather,0)/support), wet=unit(profile(weather,1)/support);
    const shear=unit(profile(weather,2)/support);
    const layerCover=unit(profile(bounds,0)/support);
    const cover=Math.min(total,layerCover);
    const organised=clamp((255*profile(bounds,2)/support-128)/127,-1,1);
    const ice=Math.max(unit(profile(weather,3)/support),organised);
    const rolls=Math.max(0,-organised);
    maps.move(sourceX,sourceY);
    const weight=maps.read(motifs,tower+2)/255;
    const towerBase=12*maps.read(motifs,tower)/Math.max(weight*255,.255);
    const towerDepth=24*maps.read(motifs,tower+1)/Math.max(weight*255,.255);
    const level=(z+.5-towerBase)/Math.max(.01,towerDepth);
    const rooted=weight*smooth(-.05,.17,level)*(1-smooth(.76,1.05,level));
    const focused=smooth(.035,.64,regime);
    const growth=unit(Math.max(focused,rooted)*(.1+.9*lift)*(.29+.71*wet)*(1-.83*ice));
    const canopy=smooth(.64,.98,h)*Math.max(ice,maps.read(motifs,tower+3)/255);
    const deck=unit(Math.max(sheet,wet*cover*(1-growth))+.52*canopy);

    // Domain warping in fixed geographical coordinates and true height.
    const px=(lon-135)*91-driftX, py=(lat-36)*KM_LAT-driftY;
    rotated(belt,px,py,z*.061,.78,.626,.0052);
    rotated(patch,px+11*belt[1],py+11*belt[3],z*.089,.52,-.854,.0145);
    const qx=px+4*patch[3]+3*belt[0], qy=py+4*patch[0]+3*belt[3];
    rotated(bank,qx,qy,z*.157,.946,.324,.041);
    rotated(plume,qx+bank[3]*1.45,qy+bank[1]*1.45,z*.267+bank[0]*.15,.363,.932,.107);
    let rx=px+patch[3]*1.72+bank[3]*.64+plume[1]*.33;
    let ry=py+patch[0]*1.72+bank[1]*.64+plume[3]*.33;
    const zeta=z+.254*plume[3]+.091*bank[0]+.082*plume[1];
    rotated(lobe,rx,ry,zeta*1.66,.52,-.854,.205);
    rx+=lobe[0]*.62+lobe[3]*.22;
    ry+=lobe[2]*.62+lobe[1]*.22;
    rotated(eddy,rx,ry,zeta*3.32+lobe[3]*.36,.363,.932,.484);
    rotated(curl,rx+.26*eddy[0],ry+.26*eddy[1],zeta*5.29+eddy[3]*.26,.78,.626,.97);
    rotated(edge,rx+.12*curl[3],ry+.12*curl[2],zeta*8.18+curl[1]*.19,.52,-.854,2.38);
    const broken=(1-deck)*(1-ice)*(1-smooth(.15,.85,cover));
    const activeLift=smooth(.035,.65,Math.max(focused,rooted))*wet*(.24+.76*Math.sqrt(lift))*(1-ice);
    const core=mix(plume[3],bank[3],.26+.38*smooth(.7,5,depth));
    const activity=Math.max(growth,.38*activeLift)*smooth(-.32,.29,core+.5*patch[3]+.25*belt[3]);
    const small=.57*curl[3]+.43*edge[3];
    const clusters=.47*belt[3]+.58*patch[3]+.35*bank[3];
    const local=.73*core+.414*lobe[3]+.184*eddy[3];
    const plumeWeight=smooth(-.24,.28,.68*patch[3]+.38*belt[3]+.57*bank[3]);
    let texture=mix(clusters,local,.15+.44*activeLift+.29*broken+.14*plumeWeight);
    const orientX=profile(shape,2,form)-128, orientY=profile(shape,3,form)-128;
    const align=Math.min(1,Math.sqrt(orientX*orientX+orientY*orientY)*255/(127*support));
    const stretch=align*unit(.06+.52*shear+.91*ice+rolls+maps.read(motifs,2)/255);
    if (stretch>.005) {
      const sector=Math.atan2(orientY,orientX)*1.90985932;
      const j=Math.floor(sector), t=smooth(0,1,sector-j);
      const fx=px+patch[0]*4.2+bank[2]*1.52+curl[0]*.46;
      const fy=py+patch[1]*4.2+bank[3]*1.52+curl[1]*.46;
      let fibre=mix(filaments(fx,fy,z,j),filaments(fx,fy,z,j+1),t);
      const cross=maps.read(motifs,3)/255;
      if (cross>.01 && ice>.15) {
        const across=mix(filaments(fx,fy,z,j+6),filaments(fx,fy,z,j+7),t);
        fibre=mix(fibre,across,cross*ice);
      }
      texture=mix(texture,.36*clusters+.78*fibre,stretch);
    }
    texture+=(maps.read(motifs,0)*(.17-Math.abs(core)*1.18)+maps.read(motifs,1)*.31*core)/255;
    const erode=.08+.19*activity+.115*broken+.045*(1-wet);
    const detail=.48*lobe[3]+.6*eddy[3]+.618*small;
    const frayed=broken*smooth(-.08,.24,local+.39*clusters);
    const veil=Math.max(ice,deck*(1-activeLift));
    const structure=texture+erode*detail*(1-.64*veil);
    const contrast=.94+.62*activity+.23*(1-cover)-.37*deck-.15*veil;
    const occupancy=cover+.15*(wet-.51)+deck*.024-.15*activeLift
      +contrast*(1.82*structure+.04*edge[3]+frayed*(.166*small+.164*eddy[3]+.20*lobe[3]));
    const occupied=smooth(.225+.128*broken,.635-.077*broken,occupancy);
    if (!occupied) return 0;

    const boil=.24+.31*broken+.28*activeLift+.21*plumeWeight;
    const fringe=smooth(.05,.62,activeLift+.36*broken+.15*plumeWeight);
    const billow=(.41*core+boil*(.49*lobe[3]+.25*eddy[3]+.19*small)+.064*fringe*edge[3])*(1-.67*veil);
    const rise=unit(.46+1.12*structure+1.14*billow+.23*activity);
    const relief=mix(.44,.12,deck)+.32*activeLift+.05*broken;
    const cap=rise*rise*(3-2*rise);
    const top=1-relief*(1-cap)-.048*fringe*(.55-edge[3])+.14*frayed*(curl[3]+.75*edge[3]);
    const thin=1-smooth(.19,1.28,depth);
    const base=smooth(-.085-.13*thin,.135,layerHeight+.082*detail);
    const crown=1-smooth(top-.14,top+.04,layerHeight+(.022*edge[3]+.023*curl[3]+.025*eddy[3])*(1-.5*veil));
    const cloud=occupied*mix(.025+.095*thin,1,base)*crown;
    if (cloud<=0) return 0;
    let body=cloud*(.59+.95*wet+2.3*activity)*Math.max(.09,1+1.41*structure);
    const condensate=smooth(.38,.89,wet)*(1-ice)*(.3+.7*fringe);
    body*=1+condensate*(.94+2.6*activity)*smooth(.15,.92,occupied);
    body*=1+1.6*frayed*occupied*smooth(.11,.53,wet);
    const sigma=mass/Math.max(.13,layerCover)*body*mix(.47+1.65*activity+.86*thin+.74*broken,.14,ice)
      *smooth(0,.13,total);
    if (!lighting) return sigma;

    const overburden=Math.max(0,top-layerHeight)*Math.min(depth,2.6)*occupied;
    const self=(.20+.86*broken+.42*activeLift)*(1-ice);
    const skylight=unit(profile(volume,1)/support);
    const sky=skylight**(1/(.55+1.02*Math.max(0,sun[2])))*Math.exp(-self*overburden);
    const rim=.39*litSlope(plume,.363,.932)+.49*litSlope(lobe,.52,-.854)
      +.22*litSlope(eddy,.363,.932)+.085*litSlope(curl,.78,.626);
    const edgeLight=(1-.73*deck)*(1-.79*canopy)*(.48+.52*plumeWeight);
    let scatter=.395+.506*sky+.205*(h-.5)+.025*ice;
    scatter+=.236*structure+.081*billow+.045*small;
    scatter-=rim*(.30+.58*activeLift+.21*broken)*edgeLight;
    scatter+=fringe*edgeLight*(.152*small+.079*eddy[3]);
    result[1]=clamp(scatter,.41,1.08);
    return sigma;
  }

  function litSlope(field,c,s) {
    return field[0]*(c*sun[0]-s*sun[1])+field[1]*(s*sun[0]+c*sun[1])+field[2]*sun[2];
  }
  function sample(lon,lat,z) {
    result[1]=0;
    result[0]=shapedCloud(lon,lat,z,true);
    return result;
  }
  function sunTransmission(lon,lat,z,sigma,direction=sun) {
    // Evaluate only extinction along the 460 m light path. Keep the
    // caller's previous sample intact for the final albedo calculation.
    const east=.46*direction[0]/(KM_LAT*Math.max(.1,Math.cos(lat*radians)));
    const north=.46*direction[1]/KM_LAT;
    const nearby=shapedCloud(lon+east,lat+north,z+.46*direction[2],false);
    return Math.exp(-.68*(.21*sigma+.88*nearby));
  }
  return {sample,sunTransmission};
}
