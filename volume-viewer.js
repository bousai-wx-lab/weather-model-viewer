import { createPlaceLabels } from './volume-labels.js?v=volume-observer';
import { groundMap,loadElevation,paintImagery,pressureOverlay } from './volume-ground.js?v=volume-horizon';
import { buildingMesh,loadBuildings } from './volume-buildings.js?v=volume-places';
import { elementScale, gridSample, windDirection } from './layers.js?v=gsm-native-times';
import { atHeight, clamp, columnAt, groundIntersection, KM_LAT, kmLongitude, sunDirection, traceWind, volumeGrid } from './volume-data.js?v=parcel-wind';
import { baseImage, terrainMesh, volumeGraphics, weatherGeometry } from './volume-render.js?v=terrain-surface';

const phases = elementScale('precipitation_phase');
const definitions = {
  wind: ['風の流線', ['#63d8f4','#ff994c'], ['弱風','強風'], .95],
  rain: ['降水粒子（推定）', phases.colors, phases.labels, .92],
  wet: ['湿数', ['#c6dde8'], ['湿潤域'], .36],
  freezing: ['フリージングレベル', ['#ff979e'], ['0 ℃面'], .24],
};
const modes = { wind: 'LINES', rain: 'POINTS', wet: 'TRIANGLES', freezing: 'TRIANGLES' };
const initialView = { yaw: 0, pitch: .18, radius: 6, mode: 'eye', lens: 1.65 };
const tokyoBayView = { lon: 139.86, lat: 35.56, yaw: .84, pitch: .19, height: 500 };
const deg = 180 / Math.PI;
function horizontalWind(u,v) {
  const speed=Math.hypot(u,v);
  const compass=['北','北北東','北東','東北東','東','東南東','南東','南南東','南','南南西','南西','西南西','西','西北西','北西','北北西'];
  return (speed<.3 ? '静穏' : compass[Math.round(windDirection(u,v)/22.5)%16]+'の風')+' '+speed.toFixed(1)+' m/s';
}
const format = n => Math.round(n).toLocaleString('ja-JP');

export function createVolumeViewer(dialog, load, municipalityAt, geographicNames) {
  const get = id => dialog.querySelector('#volume-' + id);
  const canvas = get('canvas'), time = get('time'), editor = get('edit');
  const layers = {};
  const pointers = new Map();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let context, graphics, data, grid, view, controller, locationRequest;
  let elapsed = 0, windClock = 0, last = 0, animation = 0, settled, city, cityPoint;
  const counts = {};
  const windStrata=new Set();
  let seededHeight, tracked;
  const minRadius=.12;
  const maxRadius=()=>Math.max(7500,6000*canvas.clientHeight/Math.max(1,canvas.clientWidth));
  let scene, solarTimer, clockStart=0, gesture, grab;
  const sceneBuildingLimit=1.4;
  const places=createPlaceLabels(get('names'),get('labels'),geographicNames,surfaceHeight);
  get('labels').onchange=()=>{
    if (scene) places.load(scene);
    mapStatus();refresh();
  };
  function updateSun() {
    if (!view || !dialog.open) return;
    const ms=Date.parse(time.value)+(Date.now()-clockStart);
    view.sun=get('solar').checked && Number.isFinite(ms) ? sunDirection(ms,view.lon,view.lat) : null;
    const sun=view.sun;
    get('sun-info').textContent=sun ? context.formatTime(ms)+' JST · 方位 '+Math.round((Math.atan2(sun[0],sun[1])*deg+360)%360)+'° · 高度 '+(Math.asin(sun[2])*deg).toFixed(1)+'°' : '';
  }
  function surfaceHeight(point) {
    for (const band of scene?.bands ?? []) {
      const h=band.dem?.(point);
      if (Number.isFinite(h)) return h;
    }
    return data ? gridSample(data.surfaceGrid,point)(data.elevation) : NaN;
  }
  function renderedHeight(point) {
    for (const band of scene?.bands ?? []) {
      const height=band.terrainHeight?.(point);
      if (Number.isFinite(height)) return height;
    }
    return surfaceHeight(point);
  }
  function eyeScale() {
    return (.23+get('height').valueAsNumber*.004)*initialView.lens;
  }
  function focusHeight() {
    const point=[view.lon,view.lat];
    const h=surfaceHeight(point);
    const agl=get('height').valueAsNumber;
    const eye=view.mode==='eye', transition=view.pullback;
    const orbit=eye ? 0 : (transition?.blend ?? 1);
    const base=agl+(Math.min(2200,view.radius*30)-agl)*orbit;
    const distance=transition?.outer ? view.radius*orbit : Math.max(0,view.radius-(transition?.start ?? 0));
    view.distance=eye ? 0 : 2.15*distance;
    // When pulling back from a skyward view, keep the eye above the terrain.
    const lift=Math.max(0,-Math.sin(view.pitch))*view.distance*1000/view.exaggeration;
    const ground=Number.isFinite(h) ? h : 0;
    view.focusHeight=ground+base+lift;
    if (eye || transition) {
      const terrain=renderedHeight(point);
      if (Number.isFinite(terrain)) view.focusHeight=Math.max(view.focusHeight,terrain+2+lift);
    }
    view.near=Math.max(clamp(agl/1e6,.0005,.012),view.distance*(.04/2.15));
  }
  function stopGround() {
    if (!scene) return;
    places.clear();
    scene.controller.abort(); scene.cityLoad?.abort();
    for (const band of scene.bands) {
      band.imagery?.abort();
      clearTimeout(band.paintTimer);
    }
    scene=null;
  }
  function paintGround(band) {
    const {map,image,composite}=band;
    const ctx=composite.getContext('2d');
    ctx.drawImage(image,0,0);
    if (get('pressure').checked && band.weather) {
      band.pressure ??=pressureOverlay(map,data);
      ctx.drawImage(band.pressure,0,0);
    }
    graphics.setBasemap(composite,band.index);
  }
  function queueGround(band) {
    if (band.paintTimer) return;
    band.paintTimer=setTimeout(()=>{
      band.paintTimer=0;
      if (scene?.bands.includes(band)) {paintGround(band);refresh();}
    },160);
  }
  function mapStatus() {
    if (!scene) return;
    const status=[];
    if (scene.bands[0].imageryMissing) status.push('地図タイル未取得 · 簡易地図を表示');
    if (get('buildings').checked) {
      if (view.radius>sceneBuildingLimit) status.push('拡大すると建物を表示');
      else if (scene.buildingStatus) status.push(scene.buildingStatus);
    }
    get('ground-info').textContent=status.join(' · ');
    get('building-credit').hidden=!get('labels').checked && (!get('buildings').checked || view.radius>sceneBuildingLimit);
  }
  function changeMap() {
    if (!scene) return;
    const style=get('map').value;
    for (const band of scene.bands) {
      band.imagery?.abort();
      const request=new AbortController();
      band.imagery=request; band.imageryMissing=false;
      const ctx=band.image.getContext('2d');
      ctx.drawImage(band.fallback,0,0);
      paintGround(band);
      let received=false;
      paintImagery(band.map,style,ctx,request.signal,()=>{received=true;queueGround(band);}).then(()=>{
        if (request.signal.aborted) return;
        band.imageryMissing=!received && style!=='simple'; mapStatus();
      });
    }
    refresh(); mapStatus();
  }
  function uploadBuildings() {
    if (!scene?.buildings) return;
    const ground=(x,y)=>surfaceHeight([grid.lon+x/grid.kx,grid.lat+y/KM_LAT]);
    graphics.upload('buildings',buildingMesh(scene.buildings,ground),'TRIANGLES'); refresh();
  }
  async function buildings() {
    if (!scene) return;
    const target=scene;
    target.cityLoad?.abort(); target.buildings=null;
    graphics.upload('buildings',[],'TRIANGLES'); refresh();
    if (!get('buildings').checked || view.radius>sceneBuildingLimit) {mapStatus();return;}
    const request=new AbortController();
    target.cityLoad=request; target.buildingStatus='建物を読み込み中…'; mapStatus();
    try {
      const shapes=await loadBuildings(target.bands[0].map,grid,request.signal);
      if (scene!==target || request.signal.aborted) return;
      target.buildings=shapes; target.buildingStatus=shapes.length ? '建物の高さは推定を含みます' : 'この範囲の建物データなし';
      uploadBuildings();
    } catch { if (scene===target && !request.signal.aborted) target.buildingStatus='建物データを取得できません'; }
    mapStatus();
  }
  get('map').onchange=changeMap;
  get('pressure').onchange=()=>{scene?.bands.forEach(paintGround);refresh();};
  get('buildings').onchange=buildings;
  get('solar').onchange=()=>{updateSun();refresh();};
  get('relief').onchange=()=>cameraChanged();

  const message = value => { get('message').textContent = value; get('message').hidden = !value; };

  function stopTracking() {
    tracked=null;
    get('track').textContent='中心の空気粒子を追跡';
    get('tracked').textContent='';
    get('pace').disabled=!layers.wind.markers;
  }
  function uploadTrack() {
    if (!tracked || !grid) return;
    const line=[], motion=[], {path,origin,total}=tracked;
    const relative=p=>[(origin.lon-grid.lon+p[0]/origin.kx)*grid.kx,(origin.lat-grid.lat)*KM_LAT+p[1],p[2]];
    const rgb=color=>[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255);
    const [slow,fast]=layers.wind.colors.map(rgb);
    for (let i=1;i<path.length;i++) {
      const a=path[i-1], b=path[i], start=relative(a.point), stop=relative(b.point);
      for (const sample of [a,b]) {
        const ink=slow.map((v,j)=>v+(fast[j]-v)*Math.min(1,sample.speed/45));
        line.push(...relative(sample.point),...ink,0,0,0,0,0);
      }
      motion.push(...start,a.vertical,b.vertical,0,...stop.map((v,j)=>v-start[j]),a.time/total,(b.time-a.time)/total,1/total);
    }
    graphics.upload('trackLine',line,'LINES');
    graphics.upload('trackMotion',motion,'POINTS');
  }
  get('track').onclick=()=>{
    if (tracked) { stopTracking();cameraChanged();return; }
    if (!data) return;
    const origin=volumeGrid(data,view.lon,view.lat,1800,3);
    const z=surfaceHeight([view.lon,view.lat])+get('height').valueAsNumber;
    const path=traceWind(origin,[0,0,z],1,null,false,720);
    if (path.length<2) { get('tracked').textContent='この高度では追跡に必要な風の成分がそろいません。';return; }
    tracked={path,origin:{lon:origin.lon,lat:origin.lat,kx:origin.kx},start:windClock,total:path.at(-1).time};
    get('track').textContent='粒子の追跡を終了';
    get('pace').disabled=false;
    const xs=path.map(v=>v.point[0]), ys=path.map(v=>v.point[1]), zs=path.map(v=>v.point[2]);
    const x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys);
    setMode('orbit');
    view.lon=origin.lon+(x0+x1)/2/origin.kx; view.lat=origin.lat+(y0+y1)/2/KM_LAT;
    view.pitch=1.30;view.yaw=0;
    view.radius=Math.max(4,(x1-x0)*canvas.clientHeight/canvas.clientWidth,y1-y0,Math.max(...zs)*view.exaggeration/1000)*1.25;
    cameraChanged(); rebuild();
    last=performance.now();
  };
  function trackTime() {
    if (!tracked) return;
    const t=Math.min(tracked.total,Math.max(0,windClock-tracked.start));
    const i=tracked.path.findIndex(s=>s.time>=t);
    const b=tracked.path[i],a=tracked.path[Math.max(0,i-1)];
    const f=b.time>a.time ? (t-a.time)/(b.time-a.time) : 0;
    const speed=a.speed+f*(b.speed-a.speed), height=a.point[2]+f*(b.point[2]-a.point[2]);
    const info=(t>=tracked.total ? '到達' : '追跡中')+' · '+Math.floor(t/60)+'分'+Math.floor(t%60)+'秒 · 海抜 '+format(height)+' m · '+speed.toFixed(1)+' m/s（出発時 '+tracked.path[0].speed.toFixed(1)+' m/s）';
    if (get('tracked').textContent!==info) get('tracked').textContent=info;
    return Math.min(t,tracked.total*.999999);
  }
  function render() {
    if (dialog.open && graphics) {
      graphics.render(view,grid,layers,elapsed,scene?.bands,windClock,trackTime());
      if (scene) places.draw(view);
    }
  }
  function animate(now) {
    animation = 0;
    if (!dialog.open || !grid || document.hidden) return;
    if (now - last >= 1000/30) {
      const delta=last ? (now-last)/1000 : 0;
      elapsed+=delta;
      windClock+=delta*windPace();
      last = now;
      render();
    }
    if (!reduceMotion.matches && ((layers.wind.on && (layers.wind.markers || tracked)) || layers.rain.on)) animation = requestAnimationFrame(animate);
  }
  function refresh() {
    render();
    if (!animation && grid && dialog.open && !document.hidden) {
      last = 0;
      animation = requestAnimationFrame(animate);
    }
  }
  document.addEventListener('visibilitychange',refresh);
  reduceMotion.addEventListener('change',refresh);
  new ResizeObserver(refresh).observe(canvas);

  function windPace() {
    if (get('pace').value!=='auto') return Number(get('pace').value);
    return Math.round(clamp(tracked ? tracked.total/60 : (view?.radius ?? 6)*28,1,2400));
  }
  function legend() {
    const key = get('key');
    key.replaceChildren();
    const entry = text => {
      const line = document.createElement('div');
      line.textContent = text;
      key.append(line);
      return line;
    };
    if (layers.wind.on) {
      entry('風速　0 ～ 45 m/s以上');
      const ramp = entry('');
      ramp.className = 'volume-ramp';
      ramp.style.background = 'linear-gradient(90deg,'+layers.wind.colors.join(',')+')';
      const compare=layers.wind.scope!=='all';
      if (data && !compare) entry(data.nextWind ? '追跡区間 '+context.formatTime(time.value)+' → '+context.formatTime(data.windEnd)+' JST' : '次の予報なし · 選択時刻の流線');
      if (compare) entry('選択時刻の水平風 · 白い粒は進む向き');
      if (grid && windStrata.size) {
        const pressures=data.levels.filter(p=>windStrata.has(p));
        const description=pressures.length===1 ? pressures[0]+' hPa' : pressures.length ? pressures.length+'気圧面（'+pressures[0]+'～'+pressures.at(-1)+' hPa）' : '';
        entry([windStrata.has('10m') ? '地上10 m' : '',description].filter(Boolean).join(' ＋ '));
      }
      if (!compare && (layers.wind.markers || layers.wind.halo)) {
        const key=entry('');
        key.className='volume-phase-key';
        for (const [name,color] of [['上昇','#ff6352'],['ほぼ水平','#54df86'],['下降','#4899ff']]) {
          const item=document.createElement('span'),swatch=document.createElement('i');
          swatch.style.background=color; item.append(swatch,name); key.append(item);
        }
        entry('緑は鉛直風速 ±1 cm/s 以内 · 白は地上10 mの水平風');
      }
    }
    if (layers.rain.on) {
      const list=entry('');
      list.className='volume-phase-key';
      phases.labels.forEach((name,i)=>{
        const item=document.createElement('span'), swatch=document.createElement('i');
        swatch.style.background=layers.rain.colors[i];
        item.append(swatch,name);
        list.append(item);
      });
    }
    if (layers.wet.on) entry('湿数 '+get('threshold').value+' ℃以下');
    if (layers.freezing.on) entry('気温 0 ℃の面');
    for (const [id,style] of Object.entries(layers)) {
      if (grid && style.on && !counts[id]) entry(id==='rain' && !data.ground.precipitation ? 'この時刻の降水量データなし' : definitions[id][0]+'：表示範囲に該当データなし');
    }
  }
  function buildLayer(id) {
    if (!grid || !layers[id].on) return;
    counts[id]=0;
    if (id==='wind') { windStrata.clear(); seededHeight=get('height').valueAsNumber; }
    for (const band of scene?.bands ?? []) {
      if (!band.weather) continue;
      const vertices=weatherGeometry(id,band.grid,layers[id],data.levels,get('threshold').valueAsNumber,band.inner,view.mode==='eye' ? view.focusHeight : NaN);
      const primary=id==='wind' ? vertices.lines : vertices;
      counts[id]+=primary.length/11;
      graphics.upload(id,primary,modes[id],band.index);
      if (id==='wind') {
        for (const layer of vertices.seeded.keys()) windStrata.add(layer);
        graphics.upload('windMotion',vertices.motion,'POINTS',band.index);
        graphics.upload('halo',vertices.halo,'TRIANGLES',band.index);
      }
    }
  }
  function showStyle() {
    const id=editor.value, style=layers[id], colors=get('colors');
    const density=get('density');
    density.min=(id==='freezing' || id==='wet') ? 50 : 25;
    density.max=(id==='freezing' || id==='wet') ? 150 : 200;
    density.step=(id==='freezing' || id==='wet') ? 50 : 5;
    get('density-label').textContent=(id==='freezing' || id==='wet') ? '面の細かさ' : '密度';
    get('opacity').value=Math.round(style.opacity*100);
    get('density').value=Math.round(style.density*100);
    for (const key of ['opacity','density']) get(key+'-out').value=get(key).value+'%';
    get('wet-control').hidden=id!=='wet';
    get('halo-control').hidden=id!=='wind';
    get('marker-control').hidden=id!=='wind';
    get('scope-control').hidden=id!=='wind';
    get('plan').hidden=id!=='wind' || layers.wind.scope==='all';
    get('track').hidden=id!=='wind' || layers.wind.scope!=='all';
    get('pace-control').hidden=id!=='wind';
    colors.replaceChildren();
    style.colors.forEach((value,i)=>{
      const label=document.createElement('label'), input=document.createElement('input');
      input.type='color'; input.value=value;
      label.append(definitions[id][2][i],input);
      colors.append(label);
      input.onchange=()=>{
        style.colors[i]=input.value;
        buildLayer(id); if (id==='wind') uploadTrack(); legend(); refresh();
      };
    });
  }
  for (const [id,[name,colors,,opacity]] of Object.entries(definitions)) {
    const label=document.createElement('label'), box=document.createElement('input');
    box.type='checkbox'; box.checked=id==='wind'; box.value=id;
    layers[id]={ on:box.checked, colors:[...colors], opacity, density:1 };
    label.append(box,name); get('layers').append(label);
    editor.add(new Option(name,id));
    box.onchange=()=>{
      layers[id].on=box.checked;
      if (id==='wind' && !box.checked) stopTracking();
      if (box.checked) { editor.value=id; showStyle(); buildLayer(id); }
      readout(); legend(); refresh();
    };
  }
  layers.wind.scope='all';
  get('scope').onchange=()=>{
    stopTracking();
    const value=get('scope').value;
    layers.wind.scope=/^\d+$/.test(value) ? Number(value) : value;
    showStyle(); buildLayer('wind'); readout(); legend(); refresh();
  };
  get('plan').onclick=()=>{
    if (!data) return;
    setMode('orbit');
    view.radius=Math.max(30,view.radius);
    view.pitch=Math.PI/2; view.yaw=0;
    cameraChanged(); rebuild();
  };
  layers.wind.halo=get('halo').checked;
  layers.wind.markers=get('markers').checked;
  get('markers').onchange=()=>{
    layers.wind.markers=get('markers').checked;
    get('pace').disabled=!layers.wind.markers && !tracked;
    buildLayer('wind'); legend(); refresh();
  };
  get('halo').onchange=()=>{
    layers.wind.halo=get('halo').checked;
    buildLayer('wind'); legend(); refresh();
  };
  editor.onchange=showStyle;
  for (const key of ['opacity','density']) get(key).oninput=()=>{
    layers[editor.value][key]=get(key).valueAsNumber/100;
    get(key+'-out').value=get(key).value+'%';
    if (key==='density') buildLayer(editor.value);
    legend(); refresh();
  };
  get('threshold').onchange=()=>{
    get('threshold').value=clamp(Number.isFinite(get('threshold').valueAsNumber)?get('threshold').valueAsNumber:3,0,30);
    buildLayer('wet'); legend(); refresh();
  };
  showStyle();

  function readout() {
    const agl=get('height').valueAsNumber;
    get('agl').value=format(agl)+' m';
    get('height').setAttribute('aria-valuetext',format(agl)+' m');
    const point=[view.lon,view.lat];
    const name=city && cityPoint?.every((n,i)=>Math.abs(n-point[i])<.0001) ?
      city.prefecture+' '+city.municipality : view.lat.toFixed(2)+'°N '+view.lon.toFixed(2)+'°E';
    const layer=layers.wind.on && layers.wind.scope!=='all' && layers.wind.scope;
    get('location').textContent=(view.mode==='orbit' ? '中心地点 · ' : '視点 · ')+name+'　'+format(agl)+' m上空';
    const c=data && columnAt(data,point);
    const ground=surfaceHeight(point), z=ground+agl;
    const readings=[];
    if (c) {
      readings.push('海抜 '+format(z)+' m');
      const t=atHeight(c,z,'temperature'), u=atHeight(c,z,'u'), v=atHeight(c,z,'v');
      if (Number.isFinite(t)) readings.push(t.toFixed(1)+' ℃');
      const wind=grid?.wind((view.lon-grid.lon)*grid.kx,(view.lat-grid.lat)*KM_LAT,z);
      if (wind) {
        const w=wind[2];
        readings.push(horizontalWind(wind[0],wind[1]),Math.abs(w*100)<.05 ? '鉛直 0.0 cm/s' : (w>0?'上昇 ':'下降 ')+Math.abs(w*100).toFixed(1)+' cm/s');
      } else if (Number.isFinite(u+v)) readings.push(horizontalWind(u,v)+' · 鉛直流欠測');
      if (layers.wet.on) {
        const wet=atHeight(c,z,'wet');
        if (Number.isFinite(wet)) readings.push('湿数 '+wet.toFixed(1)+' ℃');
      }
      if (z>c.top) readings.push('上層データ範囲外');
    }
    if (layer && grid) {
      const local=grid.layerWind((view.lon-grid.lon)*grid.kx,(view.lat-grid.lat)*KM_LAT,layer);
      const title=layer==='10m' ? '地上10 m' : layer+' hPa';
      readings.push(title+'　'+(local ? horizontalWind(local.u,local.v)+'（海抜 '+format(local.z)+' m）' : 'データ範囲外'));
    }
    get('reading').textContent=readings.join(' · ');
    if (grid) {
      const x=(view.lon-grid.lon)*grid.kx, y=(view.lat-grid.lat)*KM_LAT;
      const cross=view.radius*.011, probe=[];
      if (view.mode==='orbit' && c && Number.isFinite(z)) for (const p of [[x,y,ground],[x,y,z],[x-cross,y,z],[x+cross,y,z],[x,y-cross,z],[x,y+cross,z]]) {
        probe.push(...p,1,.84,.54,0,0,0,0,0);
      }
      graphics.upload('probe',probe,'LINES');
    }
  }
  async function resolveLocation() {
    locationRequest?.abort();
    const point=[view.lon,view.lat], request=new AbortController();
    locationRequest=request;
    try {
      const name=await municipalityAt(point,request.signal);
      if (request.signal.aborted || !dialog.open) return;
      city=name; cityPoint=point; readout(); refresh();
    } catch { /* Coordinates remain available over water and when lookup fails. */ }
  }
  function rebuild() {
    if (!data || !dialog.open) return;
    stopGround();
    graphics.clear();
    const nearRadius=view.radius*1.42;
    grid=volumeGrid(data,view.lon,view.lat,nearRadius);
    const target={controller:new AbortController(),bands:[]};
    scene=target;
    function addBand(g,size,weather,inner,world=false) {
      const index=target.bands.length, map=groundMap(g,size);
      const fallback=baseImage(g,context.geometry,size);
      const image=document.createElement('canvas'),composite=document.createElement('canvas');
      image.width=image.height=composite.width=composite.height=size;
      const band={grid:g,index,map,fallback,image,composite,weather,inner};
      target.bands.push(band);
      const elevation=world ? ()=>0 : point=>surfaceHeight(point)||0;
      function uploadTerrain(subdivisions) {
        const {vertices,heightAt}=terrainMesh(g,elevation,subdivisions);
        band.terrainHeight=heightAt;
        graphics.upload('terrain',vertices,'TRIANGLES',index);
      }
      uploadTerrain(world ? 128 : 64);
      if (!world) loadElevation(map,target.controller.signal).then(dem=>{
        if (scene!==target) return;
        band.dem=dem; places.invalidate();
        uploadTerrain(index===0 ? 144 : 64);
        focusHeight();
        if (index===0) {uploadBuildings();readout();}
        refresh();
      });
    }
    addBand(grid,canvas.clientWidth*(devicePixelRatio||1)>700 ? 2048 : 1024,true);
    // Concentric maps cover the near field at street resolution and the
    // distance at regional resolution. A full sphere fills the far horizon.
    let previous=grid;
    for (let radius=nearRadius*4;radius<3500;radius*=4) {
      const g=volumeGrid(data,grid.lon,grid.lat,radius,17);
      addBand(g,1024,true,[previous.step*(previous.nx-1)/2,previous.step*(previous.ny-1)/2]);
      previous=g;
    }
    // Cover the remaining model domain even when the next LOD is very broad.
    if (previous.step*(previous.ny-1)/2<3500) {
      const g=volumeGrid(data,grid.lon,grid.lat,4500,25);
      addBand(g,1024,true,[previous.step*(previous.nx-1)/2,previous.step*(previous.ny-1)/2]);
    }
    addBand({lon:0,lat:0,kx:KM_LAT,nx:65,ny:33,step:360*KM_LAT/64},512,false,null,true);
    graphics.upload('sun',[0,0,0,1,.9,.64,0,0,0,0,0],'POINTS');
    focusHeight();changeMap();buildings();places.load(target);
    for (const id of Object.keys(layers)) buildLayer(id);
    uploadTrack(); readout(); legend(); refresh();
  }
  function keepViewInBounds() {
    const bounds=data?.surfaceGrid;
    if (bounds) {
      view.lon=clamp(view.lon,bounds[0],bounds[0]+bounds[2]*(bounds[4]-1));
      view.lat=clamp(view.lat,bounds[1],bounds[1]+bounds[3]*(bounds[5]-1));
    }
  }
  function cameraChanged() {
    if (!view) return;
    keepViewInBounds();
    const eye=view.mode==='eye';
    if (eye) view.radius=eyeScale()/view.lens;
    view.radius=clamp(view.radius,minRadius,maxRadius());
    get('pace').options[0].text='自動（'+format(windPace())+'倍）';
    view.pitch=eye || view.pullback ? clamp(view.pitch,-Math.PI/2,Math.PI/2) : clamp(view.pitch,.13,Math.PI/2);
    view.exaggeration=Number(get('relief').value);
    focusHeight(); updateSun(); mapStatus();
    get('scale').textContent='方位 '+(Math.round((360-view.yaw*deg%360)%360)%360)+'° · '+(view.pitch<0?'仰角 ':'俯角 ')+Math.round(Math.abs(view.pitch)*deg)+'° · 高さ ×'+view.exaggeration.toFixed(1);
    readout(); refresh();
    clearTimeout(settled);
    settled=setTimeout(()=>{
      if (!dialog.open) return;
      if (grid && (Math.abs((grid.lon-view.lon)*grid.kx)>grid.step || Math.abs((grid.lat-view.lat)*KM_LAT)>grid.step ||
        Math.abs(grid.step*(grid.ny-1)/2/view.radius/1.42-1)>.14)) rebuild();
      else if (grid && eye && layers.wind.on && seededHeight!==get('height').valueAsNumber) {
        buildLayer('wind'); legend(); refresh();
      }
      if (!cityPoint || cityPoint[0]!==view.lon || cityPoint[1]!==view.lat) resolveLocation();
    },220);
  }
  function pan(dx,dy) {
    const scale=view.radius*1.6/Math.max(100,canvas.clientHeight);
    const x=-dx*scale, y=dy*scale/Math.max(.38,Math.sin(view.pitch));
    view.lon+=(x*Math.cos(view.yaw)-y*Math.sin(view.yaw))/kmLongitude(view.lat);
    view.lat+=(x*Math.sin(view.yaw)+y*Math.cos(view.yaw))/KM_LAT;
  }
  function zoomFromOverview(radius) {
    const oldRadius=view.radius;
    view.radius=radius;
    const eyeRadius=eyeScale()/initialView.lens;
    let transition=view.pullback;
    if (!transition) {
      if (radius>=oldRadius || radius>=eyeRadius*3) return;
      transition=view.pullback={start:Math.min(eyeRadius,oldRadius*.65),outer:oldRadius,lens:view.lens};
    }
    const {start,outer,lens}=transition;
    if (radius>=outer) {
      view.pullback=null;
      view.lens=lens;
    } else if (radius<=start) {
      view.pullback=null;
      view.mode='eye';
      view.lens=clamp(eyeScale()/radius,.85,8);
    } else {
      const t=clamp(Math.log(radius/start)/Math.log(outer/start),0,1);
      transition.blend=t*t*(3-2*t);
      view.lens=eyeScale()/start+(lens-eyeScale()/start)*transition.blend;
    }
  }
  // All zoom gestures use one scale. The widest first-person field of view
  // is the point at which the camera starts backing away from the observer.
  function setZoomRadius(target) {
    const radius=clamp(target,minRadius,maxRadius());
    if (view.mode==='orbit' && (!view.pullback || view.pullback.outer)) {
      zoomFromOverview(radius);
      return;
    }
    const wideLens=.85, start=eyeScale()/wideLens;
    if (radius<=start) {
      if (view.pullback) view.pitch-=view.pullback.blend*(Math.PI/2-view.pullback.pitch);
      view.pullback=null;
      view.mode='eye';
      view.lens=clamp(eyeScale()/radius,wideLens,8);
    } else {
      view.pullback ??={start,pitch:view.pitch,blend:0};
      const t=clamp(Math.log2(radius/start)/4,0,1);
      const blend=t*t*(3-2*t);
      view.pitch+=(blend-view.pullback.blend)*(Math.PI/2-view.pullback.pitch);
      view.pullback.blend=blend;
      view.lens=wideLens+(2.7-wideLens)*blend;
      view.mode='orbit';
    }
    view.radius=radius;
  }
  function zoom(f) { setZoomRadius(view.radius*f); cameraChanged(); }
  function move(right,forward) {
    const east=right*Math.cos(view.yaw)-forward*Math.sin(view.yaw);
    const north=right*Math.sin(view.yaw)+forward*Math.cos(view.yaw);
    view.lon+=east/kmLongitude(view.lat);
    view.lat+=north/KM_LAT;
  }
  // Intersect the camera ray with terrain so the point under the cursor
  // stays in place during a wheel zoom or a ground drag.
  function groundPoint(clientX,clientY,elevation=surfaceHeight) {
    if (!data) return null;
    const rect=canvas.getBoundingClientRect();
    const h=(2*(clientX-rect.left)-rect.width)/rect.height/view.lens;
    const v=(1-2*(clientY-rect.top)/rect.height)/view.lens;
    return groundIntersection(view,h,v,elevation);
  }
  function startGrab(id,x,y) {
    const point=groundPoint(x,y,renderedHeight);
    const height=point ? renderedHeight(point) : NaN;
    return {id,point:Number.isFinite(height) ? point : null,height,remainder:0};
  }
  function flyVertically(forward) {
    const height=get('height');
    // Part of the forward motion follows the viewing tilt. Convert the
    // vertical travel from the exaggerated scene to metres above the ground.
    const slope=Math.tan(clamp(view.pitch,-Math.PI/4,Math.PI/4));
    const target=height.valueAsNumber+grab.remainder-forward*slope*500/view.exaggeration;
    const limited=clamp(target,Number(height.min),Number(height.max));
    height.valueAsNumber=Math.round(limited);
    grab.remainder=limited-height.valueAsNumber;
  }
  function flightScale() {
    return Math.max(view.radius,get('height').valueAsNumber*view.exaggeration/1000/view.lens) /
      Math.max(1,canvas.clientHeight);
  }
  function dragGround(x,y,dx,dy) {
    const elevation=()=>grab.height;
    const origin=groundPoint(x,y,elevation);
    if (!origin) return false;
    const height=get('height');
    const before=[view.lon,view.lat,height.valueAsNumber,grab.remainder];
    const eye=view.mode==='eye';
    // Close to the horizon a small drag can move the ray intersection
    // by tens of kilometres. Let the camera-relative drag take over there.
    const limit=eye ? flightScale()*Math.max(2,Math.hypot(dx,dy))*8 : Infinity;
    if (eye && dy) {
      const prior=groundPoint(x,y-dy,elevation);
      if (prior) {
        const east=(prior[0]-origin[0])*kmLongitude(view.lat), north=(prior[1]-origin[1])*KM_LAT;
        flyVertically(north*Math.cos(view.yaw)-east*Math.sin(view.yaw));
        focusHeight();
      }
    }
    // Recheck the position after changing the camera's height and its local
    // frame so the original terrain point follows the pointer.
    for (let pass=0;pass<3;pass++) {
      const point=groundPoint(x,y,elevation);
      const lon=point && view.lon+grab.point[0]-point[0];
      const lat=point && view.lat+grab.point[1]-point[1];
      if (!point || Math.hypot((lon-before[0])*kmLongitude(before[1]),(lat-before[1])*KM_LAT)>limit) {
        [view.lon,view.lat,height.valueAsNumber,grab.remainder]=before;
        focusHeight();
        return false;
      }
      view.lon=lon;
      view.lat=lat;
      keepViewInBounds();
      focusHeight();
    }
    return true;
  }
  canvas.onwheel=e=>{
    e.preventDefault();
    const unit=e.deltaMode===1 ? 16 : e.deltaMode===2 ? canvas.clientHeight : 1;
    const factor=Math.exp(clamp(e.deltaY*unit,-240,240)*.0025);
    if (view.mode==='eye' || view.pullback) { zoom(factor); return; }
    const before=groundPoint(e.clientX,e.clientY);
    setZoomRadius(view.radius*factor);
    view.exaggeration=Number(get('relief').value);
    focusHeight();
    const after=groundPoint(e.clientX,e.clientY);
    if (before && after) { view.lon+=before[0]-after[0]; view.lat+=before[1]-after[1]; }
    cameraChanged();
  };
  canvas.ondblclick=e=>{
    const point=groundPoint(e.clientX,e.clientY);
    if (point) { [view.lon,view.lat]=point; if (view.mode==='eye') cameraChanged(); else zoom(1/1.6); }
  };
  canvas.oncontextmenu=e=>e.preventDefault();
  canvas.onpointerdown=e=>{
    if (e.button!==0 && e.button!==2) return;
    canvas.focus(); canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,[e.clientX,e.clientY]);
    grab=pointers.size===1 && e.button===0 && !e.shiftKey && !e.ctrlKey ? startGrab(e.pointerId,e.clientX,e.clientY) : null;
    if (pointers.size===2) {
      const [a,b]=pointers.values();
      gesture={a,b,yaw:view.yaw,radius:view.radius,tilt:0};
    }
  };
  canvas.onpointermove=e=>{
    const prev=pointers.get(e.pointerId);
    if (!prev) return;
    const x=e.clientX,y=e.clientY,dx=x-prev[0],dy=y-prev[1];
    pointers.set(e.pointerId,[x,y]);
    if (pointers.size===2 && gesture) {
      const [a,b]=pointers.values();
      const ax=gesture.b[0]-gesture.a[0],ay=gesture.b[1]-gesture.a[1],bx=b[0]-a[0],by=b[1]-a[1];
      const spread=Math.max(5,Math.hypot(bx,by))/Math.max(5,Math.hypot(ax,ay));
      setZoomRadius(gesture.radius/spread);
      view.yaw=gesture.yaw+Math.atan2(ax*by-ay*bx,ax*bx+ay*by);
      const da=a[1]-gesture.a[1],db=b[1]-gesture.b[1];
      const tilt=da*db>0 ? Math.sign(da)*Math.min(Math.abs(da),Math.abs(db)) : 0;
      view.pitch+=(tilt-gesture.tilt)*.006;
      gesture.tilt=tilt;
    } else if (e.shiftKey || e.ctrlKey || (e.buttons & 2)) {
      grab=null;
      view.yaw-=dx*.007; view.pitch+=dy*.006;
    } else {
      if (grab?.id!==e.pointerId) grab=startGrab(e.pointerId,...prev);
      if (!grab.point || !dragGround(x,y,dx,dy)) {
        // A ray that crosses the horizon loses its ground anchor. Keep the
        // same gesture moving using the camera-relative drag until release.
        grab.point=null;
        if (view.mode==='eye') {
          const kmPerPixel=flightScale();
          const forward=dy*kmPerPixel;
          move(-dx*kmPerPixel,forward);
          flyVertically(forward);
        } else pan(dx,dy);
      }
    }
    cameraChanged();
  };
  function releasePointer(e) {
    pointers.delete(e.pointerId);
    if (grab?.id===e.pointerId) grab=null;
  }
  canvas.onlostpointercapture=canvas.onpointerup=canvas.onpointercancel=releasePointer;
  canvas.onkeydown=e=>{
    const key=({w:'ArrowUp',a:'ArrowLeft',s:'ArrowDown',d:'ArrowRight'})[e.key.toLowerCase()] ?? e.key;
    const motion={ArrowLeft:[50,0],ArrowRight:[-50,0],ArrowUp:[0,50],ArrowDown:[0,-50]}[key];
    if (motion) {
      if (e.shiftKey) { view.yaw+=motion[0]*.003; view.pitch-=motion[1]*.003; }
      else if (view.mode==='eye') move(-motion[0]*view.radius*.0008,motion[1]*view.radius*.0008);
      else pan(...motion);
      e.preventDefault(); cameraChanged();
    } else if (['+','=','-'].includes(e.key)) { e.preventDefault(); zoom(e.key==='-'?1.3:1/1.3); }
  };
  get('in').onclick=()=>zoom(1/1.4);
  get('out').onclick=()=>zoom(1.4);
  function setMode(mode) {
    view.pullback=null;
    view.mode=mode;
    view.lens=mode==='eye' ? initialView.lens : 2.7;
    if (mode==='orbit') { view.radius=Math.max(3,view.radius); view.pitch=.65; }
    else view.pitch=initialView.pitch;
  }
  for (const [id,angle] of [['zenith',-Math.PI/2],['horizon',0],['nadir',Math.PI/2]]) {
    get(id).onclick=()=>{
      if (view.mode!=='eye') setMode('eye');
      view.pitch=angle; cameraChanged();
    };
  }
  get('fit').onclick=()=>{
    if (!data) return;
    setMode('orbit');
    const [west,south,dx,dy,nx,ny]=data.surfaceGrid;
    view.lon=west+dx*(nx-1)/2; view.lat=south+dy*(ny-1)/2;
    view.yaw=0; view.pitch=1.54;
    const aspect=canvas.clientWidth/Math.max(1,canvas.clientHeight);
    view.radius=Math.max(dy*(ny-1)*KM_LAT,dx*(nx-1)*kmLongitude(view.lat)/aspect)*.72;
    cameraChanged(); rebuild();
  };
  get('north').onclick=()=>{ view.yaw=0; cameraChanged(); };
  function home() {
    const point=context.point;
    const {height,...camera}=tokyoBayView;
    view={...initialView,...(point ? {lon:point[0],lat:point[1]} : camera)};
    get('height').value=point ? 1500 : height;
    cameraChanged();
  }
  get('home').onclick=home;
  get('height').oninput=()=>{
    if (view.mode!=='eye') setMode('eye');
    cameraChanged();
  };
  get('close').onclick=()=>dialog.close();
  async function frame() {
    stopTracking(); controller?.abort(); stopGround(); clockStart=Date.now(); updateSun();
    const start=time.value, hour=3600000;
    get('ft').textContent='FT'+Math.round((Date.parse(start)-Date.parse(context.run))/hour);
    const request=new AbortController();
    controller=request;
    data=grid=null;
    graphics?.clear();
    readout(); legend(); refresh();
    message('風・気温・湿度の鉛直分布を読み込み中…');
    try {
      graphics??=volumeGraphics(canvas);
      const interval=context.key==='msm' ? 3 : 6;
      const next=context.frames.find(({end})=>end>start && Date.parse(end)-Date.parse(start)<=interval*hour);
      const fields=await load(context.key,context.run,start,request.signal);
      if (request.signal.aborted) return;
      const later=next && await load(context.key,context.run,next.end,request.signal).catch(()=>null);
      if (request.signal.aborted) return;
      data={...fields,nextWind:later,windEnd:next?.end,windSeconds:later ? (Date.parse(next.end)-Date.parse(start))/1000 : undefined};
      const select=get('scope');
      select.replaceChildren(new Option('全層の空気粒子','all'),new Option('地上10 m','10m'),...fields.levels.map(p=>new Option(p+' hPa',p)));
      if (typeof layers.wind.scope==='number' && !fields.levels.includes(layers.wind.scope)) layers.wind.scope='all';
      select.value=String(layers.wind.scope);
      showStyle();
      windClock=0;
      cameraChanged(); rebuild(); message('');
      get('model').textContent=context.label+(fields.interpolated?' · 上層は時間補間':'');
    } catch (error) {
      if (!request.signal.aborted) message(error.message || 'この時刻の3Dデータを取得できません。');
    }
  }
  time.onchange=frame;
  dialog.addEventListener('close',()=>{
    if (dialog.open) return;
    stopTracking(); clearInterval(solarTimer); stopGround();
    controller?.abort(); locationRequest?.abort(); clearTimeout(settled);
    cancelAnimationFrame(animation); animation=0; pointers.clear(); grab=null;
    data=grid=null; graphics?.clear(); context=null;
  });
  return { open(next) {
    context=next; city=cityPoint=null;
    get('model').textContent=next.label;
    get('init').dateTime=next.run;
    get('init').textContent=next.formatTime(next.run)+' JST';
    time.replaceChildren(...next.frames.map(f=>new Option(next.formatTime(f.end)+' JST',f.end)));
    time.selectedIndex=next.index;
    dialog.showModal(); home(); frame();
    clearInterval(solarTimer);
    solarTimer=setInterval(()=>{if (dialog.open && !document.hidden && get('solar').checked) {updateSun();refresh();}},5000);
  } };
}
