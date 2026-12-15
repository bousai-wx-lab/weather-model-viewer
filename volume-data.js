import { cellIndex, gridSample, PRECIPITATION_PHASE as PHASE } from './layers.js?v=gsm-native-times';
import { dewPoint, pressureAtElevation } from './profile-thermodynamics.js?v=cross-section-wind';
import { precipitationFromProfile } from './upper-snow.js?v=section-precipitation-height';

export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const KM_LAT = 111.2;
export const kmLongitude = lat => KM_LAT * Math.cos(lat * Math.PI / 180);

export function geometricWind(omega,temperature,pressure) {
  return -omega*287.05*(temperature+273.15)/(9.80665*pressure*100);
}

function sampleLevel(pressure, height, temperature, humidity, u, v, omega) {
  const w=geometricWind(omega,temperature,pressure);
  return { pressure, height, temperature, humidity, wet: humidity === 100 && Number.isFinite(temperature) ? 0 : Math.max(0, temperature - dewPoint(temperature, humidity)), u, v, w };
}

export function columnAt(fields, point) {
  const { surfaceGrid, upperGrid, ground, air, heightFactor, elevation, levels } = fields;
  const s = gridSample(surfaceGrid, point);
  const a = gridSample(upperGrid, point);
  const height = s(elevation);
  const t = s(ground.temperature_2m);
  const pressure = pressureAtElevation(s(ground.pressure_msl), t, height);
  if (!Number.isFinite(pressure)) return null;
  const profile = [sampleLevel(pressure, height, t, s(ground.relative_humidity_2m),
    s(ground.wind_u_component_10m), s(ground.wind_v_component_10m), NaN)];
  let missingHeight=false;
  for (const p of levels) {
    if (p >= pressure) continue;
    const read = key => a(air[key + '_' + p + 'hPa']);
    const z = read('geopotential_height') * heightFactor;
    if (!Number.isFinite(z)) { missingHeight=true; continue; }
    if (z <= profile.at(-1).height) continue;
    const level=sampleLevel(p, z, read('temperature'), read('relative_humidity'),
      read('wind_u_component'), read('wind_v_component'), read('vertical_velocity'));
    level.gapBelow=missingHeight;
    missingHeight=false;
    profile.push(level);
  }
  const cell = cellIndex(surfaceGrid, point)?.index;
  const rain = ground.precipitation?.[cell];
  return { profile, rain, height, groundPhase: fields.groundPhase?.[cell], top: profile.at(-1).height };
}

function bracket(column, height) {
  if (!column || !Number.isFinite(height) || height < column.height || height > column.top) return null;
  const index = column.profile.findIndex(level => level.height >= height);
  const high = column.profile[index], low = column.profile[Math.max(0, index - 1)];
  const f = high === low ? 0 : (height - low.height) / (high.height - low.height);
  return { low, high, f, index };
}

function interpolate({ low, high, f }, field) {
  if (f === 0) return low[field];
  if (f === 1) return high[field];
  if (high.gapBelow) return NaN;
  return low[field] + f * (high[field] - low[field]);
}

export function atHeight(column, height, field) {
  if (column && (field==='u' || field==='v')) {
    const surface=column.profile[0], at10=column.height+10;
    if (height===at10) return surface[field];
    if (height<at10) return NaN;
    const first=column.profile.find((layer,i)=>i>0 && layer.height>at10);
    if (first && height<first.height) {
      if (first.gapBelow) return NaN;
      return surface[field]+(first[field]-surface[field])*(height-at10)/(first.height-at10);
    }
  }
  const sample = bracket(column, height);
  if (!sample) return NaN;
  if (field==='wet') {
    const t=interpolate(sample,'temperature'), rh=interpolate(sample,'humidity');
    return rh===100 && Number.isFinite(t) ? 0 : Math.max(0,t-dewPoint(t,rh));
  }
  return interpolate(sample,field);
}

// The accumulation establishes precipitation at the ground. The moist-layer
// midpoint is a diagnostic origin, not a modeled hydrometeor measurement.
const isFreezingRain = phase => phase===PHASE.FREEZING_LOW || phase===PHASE.FREEZING_HIGH;
export function rainSource(column) {
  if (!(column?.rain > 0)) return null;
  let base, ceiling, depth=0;
  // Find threshold crossings on each model layer, including layers thinner
  // than a fixed height step. A missing layer separates the moist intervals.
  for (let i=1;i<column.profile.length;i++) {
    const low=column.profile[i-1], high=column.profile[i];
    const a=low.wet, b=high.wet;
    if (high.gapBelow || !Number.isFinite(a+b) || (a>3 && b>3)) { base=undefined; continue; }
    let bottom=low.height, top=high.height;
    if ((a<=3)!==(b<=3)) {
      let left=bottom,right=top;
      for (let n=0;n<14;n++) {
        const mid=(left+right)/2;
        if ((atHeight(column,mid,'wet')<=3)===(a<=3)) left=mid; else right=mid;
      }
      if (a<=3) top=(left+right)/2; else bottom=(left+right)/2;
    }
    base ??=bottom;
    if (top-base>depth) {depth=top-base; ceiling=(base+top)/2;}
    if (b>3) base=undefined;
  }
  if (!Number.isFinite(ceiling)) return null;
  const phases = [];
  for (let z = column.height; z <= ceiling + 100; z += 100) {
    const height = Math.min(z, ceiling);
    const sample = bracket(column, height);
    const t = interpolate(sample, 'temperature');
    const above = column.profile.slice(sample.index).filter(level => level.height > height);
    let phase = Number.isFinite(t) && above.every(level => Number.isFinite(level.temperature))
      ? precipitationFromProfile(column.rain, t, { ground: { height, temperature: t }, above }).phase : 0;
    // Use the same grid cell as the 2D map for the landing colour. Aloft
    // only subfreezing liquid below a melting layer gets an icing colour.
    const atGround=z===column.height;
    if (atGround && column.groundPhase>=PHASE.NONE) phase=column.groundPhase;
    else if (isFreezingRain(phase) && (atGround || t>0 || !above.some(level=>level.temperature>=2))) phase=PHASE.RAIN;
    phases.push(phase);
  }
  return { ceiling, phases };
}

export function volumeGrid(fields, lon, lat, radius, ny=33) {
  const nx = ny+2;
  const step = radius * 2 / (ny - 1);
  const kx = kmLongitude(lat);
  const rows = Array.from({ length: nx * ny }, (_, i) => {
    const x = (i % nx - (nx - 1) / 2) * step, y = (Math.floor(i / nx) - (ny - 1) / 2) * step;
    const point = [lon + x / kx, lat + y / KM_LAT];
    return { x, y, column: columnAt(fields, point) };
  });
  const now=windField(fields,lon,lat,kx);
  const future=fields.nextWind && windField(fields.nextWind,lon,lat,kx);
  function inside(x,y) { return Math.abs(x)<=step*(nx-1)/2 && Math.abs(y)<=radius; }
  function wind(x,y,z,seconds=0) {
    if (!inside(x,y)) return null;
    if (future && seconds===fields.windSeconds) return future.wind(x,y,z);
    const first=now.wind(x,y,z);
    if (!future || !seconds || !first) return first;
    const last=future.wind(x,y,z);
    if (!last || seconds>fields.windSeconds) return null;
    return first.map((value,i)=>value+(last[i]-value)*seconds/fields.windSeconds);
  }
  function layerWind(x,y,layer,seconds=0) {
    if (!inside(x,y)) return null;
    if (future && seconds===fields.windSeconds) return future.layerWind(x,y,layer);
    const first=now.layerWind(x,y,layer);
    if (!future || !seconds || !first) return first;
    const last=future.layerWind(x,y,layer);
    if (!last || seconds>fields.windSeconds) return null;
    const f=seconds/fields.windSeconds;
    return {u:first.u+(last.u-first.u)*f,v:first.v+(last.v-first.v)*f,z:first.z+(last.z-first.z)*f,
      pressure:first.pressure+(last.pressure-first.pressure)*f};
  }
  return { rows, nx, ny, step, lon, lat, kx, column:(x,y)=>columnAt(fields,[lon+x/kx,lat+y/KM_LAT]),
    windBounds:[(fields.upperGrid[0]-lon)*kx,(fields.upperGrid[1]-lat)*KM_LAT,
      (fields.upperGrid[0]+fields.upperGrid[2]*(fields.upperGrid[4]-1)-lon)*kx,
      (fields.upperGrid[1]+fields.upperGrid[3]*(fields.upperGrid[5]-1)-lat)*KM_LAT],
    nativeStep:now.nativeStep, duration:fields.windSeconds, wind, layerWind,
    surfaceWind:(x,y)=>layerWind(x,y,'10m') };
}

function windField(fields,lon,lat,kx) {
  const [, ,dx,dy]=fields.upperGrid;
  const levels=fields.levels.map(pressure=>{
    const field=name=>fields.air[name+'_'+pressure+'hPa'];
    return {pressure,height:field('geopotential_height'),u:field('wind_u_component'),
      v:field('wind_v_component'),omega:field('vertical_velocity'),t:field('temperature')};
  });
  function wind(x,y,z) {
    const point=[lon+x/kx,lat+y/KM_LAT];
    const terrain=gridSample(fields.surfaceGrid,point)(fields.elevation);
    if (!(z>=terrain+10)) return null;
    const sample=gridSample(fields.upperGrid,point);
    function vector(layer) {
      const u=sample(layer.u),v=sample(layer.v);
      const w=geometricWind(sample(layer.omega),sample(layer.t),layer.pressure);
      return Number.isFinite(u+v+w) ? [u,v,w,layer.pressure] : null;
    }
    // Interpolate the pressure surfaces at this geographic point first. Their
    // height varies across a cell, particularly over sloping terrain.
    let lower=null,base=0;
    for (const layer of levels) {
      const height=sample(layer.height)*fields.heightFactor;
      if (!Number.isFinite(height) || height<=terrain) {lower=null;continue;}
      if (Math.abs(height-z)<.001) return vector(layer);
      if (height>z) {
        if (!lower) return null;
        const lo=vector(lower),hi=vector(layer);
        if (!lo || !hi) return null;
        const f=(z-base)/(height-base);
        return [lo[0]+(hi[0]-lo[0])*f,lo[1]+(hi[1]-lo[1])*f,lo[2]+(hi[2]-lo[2])*f,
          layer.pressure*(lower.pressure/layer.pressure)**(1-f)];
      }
      lower=layer;base=height;
    }
    return null;
  }
  function layerWind(x,y,layer) {
    const point=[lon+x/kx,lat+y/KM_LAT];
    const surface=gridSample(fields.surfaceGrid,point);
    const terrain=surface(fields.elevation);
    let u,v,z,pressure=layer;
    if (layer==='10m') {
      u=surface(fields.ground.wind_u_component_10m);
      v=surface(fields.ground.wind_v_component_10m);
      z=terrain+10;
      pressure=pressureAtElevation(surface(fields.ground.pressure_msl),surface(fields.ground.temperature_2m),z);
    } else {
      const upper=gridSample(fields.upperGrid,point), suffix='_'+layer+'hPa';
      u=upper(fields.air['wind_u_component'+suffix]);
      v=upper(fields.air['wind_v_component'+suffix]);
      z=upper(fields.air['geopotential_height'+suffix])*fields.heightFactor;
      if (!(z>terrain)) return null;
    }
    return Number.isFinite(u+v+z) ? {u,v,z,pressure} : null;
  }
  return {wind, layerWind, nativeStep:Math.min(dx*kx,dy*KM_LAT)};
}

// Keep the integration state independent of the projected trail. A node is
// shared by the end of one step and the start of the next, even after zoom.
export function windNode(grid,layer,x,y,z,time,evolve) {
  const seconds=evolve ? clamp(time,0,grid.duration) : 0;
  let u,v,w=0,pressure;
  if (layer) {
    const field=grid.layerWind(x,y,layer,seconds);
    if (!field) return null;
    ({u,v,z,pressure}=field);
  } else {
    const field=grid.wind(x,y,z,seconds);
    if (!field) return null;
    [u,v,w,pressure]=field;
  }
  const speed=Math.sqrt(u*u+v*v+w*w);
  if (!Number.isFinite(speed+z)) return null;
  return {x,y,z,time,u,v,w,pressure,speed};
}

// Second-order midpoint step, in model seconds. Never bridge missing cells,
// a terrain intersection or the top of the column to reconnect a trail.
export function windStep(grid,layer,a,interval,evolve) {
  // Upstream samples of a frozen field are spatial streamlines. Retain
  // the cell and height limits, but don't stall in a slow current. During
  // forecast interpolation, never step over the selected time.
  const limit=interval>0 ? 300 : evolve && a.time>0 ? Math.min(300,a.time) : Infinity;
  const dt=Math.sign(interval)*Math.min(Math.abs(interval),limit,
    350*grid.nativeStep/Math.max(.01,a.speed),75/Math.max(.001,Math.abs(a.w)));
  const mid=windNode(grid,layer,a.x+a.u*dt*.0005*grid.kx/kmLongitude(grid.lat+a.y/KM_LAT),
    a.y+a.v*dt*.0005,a.z+a.w*dt*.5,a.time+dt*.5,evolve);
  if (!mid) return null;
  return windNode(grid,layer,a.x+mid.u*dt*.001*grid.kx/kmLongitude(grid.lat+mid.y/KM_LAT),
    a.y+mid.v*dt*.001,a.z+mid.w*dt,a.time+dt,evolve);
}

// Intersect a tetrahedron with the 0 °C isotherm. The same diagonal on
// adjacent cells joins the surface even when there are multiple inversions.
export function freezingPolygon(vertices) {
  if (!vertices.every(v => Number.isFinite(v[3]))) return [];
  const cold = vertices.filter(v => v[3] < 0), warm = vertices.filter(v => v[3] >= 0);
  if (!cold.length || !warm.length) return [];
  const cross = (a,b) => {
    const f = a[3] / (a[3] - b[3]);
    return [0,1,2].map(i => a[i] + f * (b[i] - a[i]));
  };
  if (cold.length === 2) return [cross(cold[0],warm[0]), cross(cold[0],warm[1]),
    cross(cold[1],warm[1]), cross(cold[1],warm[0])];
  const [single, three] = cold.length === 1 ? [cold,warm] : [warm,cold];
  return three.map(v => cross(single[0],v));
}

// Low-precision solar ephemeris (J2000), returned in local east/north/up.
export function sunDirection(utcMs,lon,lat) {
  const rad=Math.PI/180, d=utcMs/86400000-10957.5;
  const g=(357.529+.98560028*d)*rad;
  const l=(280.459+.98564736*d+1.915*Math.sin(g)+.020*Math.sin(2*g))*rad;
  const e=(23.439-.00000036*d)*rad;
  const ra=Math.atan2(Math.cos(e)*Math.sin(l),Math.cos(l));
  const dec=Math.asin(Math.sin(e)*Math.sin(l));
  const hour=(280.46061837+360.98564736629*d+lon)*rad-ra;
  const p=lat*rad, h=Math.cos(dec)*Math.cos(hour);
  return [-Math.cos(dec)*Math.sin(hour), Math.cos(p)*Math.sin(dec)-Math.sin(p)*h,
    Math.sin(p)*Math.sin(dec)+Math.cos(p)*h];
}

export const earthRadius=KM_LAT*180/Math.PI;

function eyeOffset(view,sp,cp,sy,cy) {
  const horizontal=view.distance*cp;
  return [horizontal*sy,-horizontal*cy,view.distance*sp+view.focusHeight*view.exaggeration/1000];
}

export function cameraPosition(view) {
  const rad=Math.PI/180, lat=view.lat*rad;
  const sl=Math.sin(lat), cl=Math.cos(lat);
  const [east,north,height]=eyeOffset(view,Math.sin(view.pitch),Math.cos(view.pitch),Math.sin(view.yaw),Math.cos(view.yaw));
  const up=earthRadius+height;
  const equator=cl*up-sl*north;
  const point=[view.lon+Math.atan2(east,equator)/rad,Math.atan2(sl*up+cl*north,Math.hypot(east,equator))/rad];
  const altitude=(Math.hypot(east,north,up)-earthRadius)*1000/view.exaggeration;
  return {point,altitude};
}

// Both the ground pick and the renderer use the same spherical Earth and
// east/north/up tangent frame. An upward ray may still hit a mountain.
export function groundIntersection(view,h,v,elevation) {
  const rad=Math.PI/180, sp=Math.sin(view.pitch), cp=Math.cos(view.pitch);
  const sy=Math.sin(view.yaw), cy=Math.cos(view.yaw);
  const lat=view.lat*rad, sl=Math.sin(lat), cl=Math.cos(lat);
  const [eyeE,eyeN,eyeU]=eyeOffset(view,sp,cp,sy,cy);
  const forward=cp+v*sp, e=h*cy-forward*sy,n=h*sy+forward*cy,u=v*cp-sp;
  const a=e*e+n*n+u*u, b=eyeE*e+eyeN*n+(earthRadius+eyeU)*u;
  let height=elevation([view.lon,view.lat]) || 0, point;
  for (let i=0;i<5;i++) {
    const surface=height*view.exaggeration/1000;
    const c=eyeE*eyeE+eyeN*eyeN+(eyeU-surface)*(2*earthRadius+eyeU+surface);
    const d=b*b-a*c;
    if (d<0 || b>=0) return null;
    const t=c/(-b+Math.sqrt(d));
    if (!(t>=0)) return null;
    const east=eyeE+t*e,north=eyeN+t*n,up=earthRadius+eyeU+t*u;
    const equator=cl*up-sl*north;
    point=[view.lon+Math.atan2(east,equator)/rad,Math.atan2(sl*up+cl*north,Math.hypot(east,equator))/rad];
    const next=elevation(point);
    if (!Number.isFinite(next) || Math.abs(next-height)<.2) break;
    height=next;
  }
  return point;
}
