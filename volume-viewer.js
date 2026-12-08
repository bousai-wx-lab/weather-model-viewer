import { elementScale, gridSample } from './layers.js?v=gsm-native-times';
import { atHeight, clamp, columnAt, KM_LAT, kmLongitude, volumeGrid } from './volume-data.js?v=volume-1';
import { terrainGeometry, volumeGraphics, weatherGeometry } from './volume-render.js?v=volume-1';

const phases = elementScale('precipitation_phase');
const definitions = {
  wind: ['風の流線', ['#63d8f4','#ff994c'], ['弱風','強風'], .95],
  rain: ['降水粒子（推定）', phases.colors, phases.labels, .92],
  wet: ['湿数', ['#c6dde8'], ['湿潤域'], .36],
  freezing: ['フリージングレベル', ['#ff979e'], ['0 ℃面'], .24],
};
const modes = { wind: 'LINES', rain: 'POINTS', wet: 'POINTS', freezing: 'TRIANGLES' };
const initialView = { yaw: 0, pitch: .69, radius: 420 };
const deg = 180 / Math.PI;
const format = n => Math.round(n).toLocaleString('ja-JP');

export function createVolumeViewer(dialog, load, municipalityAt) {
  const get = id => dialog.querySelector('#volume-' + id);
  const canvas = get('canvas'), time = get('time'), editor = get('edit');
  const layers = {};
  const pointers = new Map();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let context, graphics, data, grid, view, controller, locationRequest;
  let elapsed = 0, last = 0, animation = 0, settled, city, cityPoint;
  const counts = {};
  const message = value => { get('message').textContent = value; get('message').hidden = !value; };

  function render() {
    if (dialog.open && graphics) graphics.render(view,grid,layers,elapsed);
  }
  function animate(now) {
    animation = 0;
    if (!dialog.open || !grid || document.hidden) return;
    if (now - last >= 1000/30) {
      elapsed += last ? Math.min(.15,(now-last)/1000) : 0;
      last = now;
      render();
    }
    if (!reduceMotion.matches && (layers.wind.on || layers.rain.on)) animation = requestAnimationFrame(animate);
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
    const vertices = weatherGeometry(id,grid,layers[id],data.levels,get('threshold').valueAsNumber);
    const primary = id === 'wind' ? vertices.lines : vertices;
    counts[id] = primary.length / 11;
    graphics.upload(id,primary,modes[id]);
    if (id === 'wind') graphics.upload('windMotion',vertices.motion,'POINTS');
  }
  function showStyle() {
    const id=editor.value, style=layers[id], colors=get('colors');
    const density=get('density');
    density.min=id==='freezing' ? 50 : 25;
    density.max=id==='freezing' ? 150 : 200;
    density.step=id==='freezing' ? 50 : 5;
    get('density-label').textContent=id==='freezing' ? '面の細かさ' : '密度';
    get('opacity').value=Math.round(style.opacity*100);
    get('density').value=Math.round(style.density*100);
    for (const key of ['opacity','density']) get(key+'-out').value=get(key).value+'%';
    get('wet-control').hidden=id!=='wet';
    colors.replaceChildren();
    style.colors.forEach((value,i)=>{
      const label=document.createElement('label'), input=document.createElement('input');
      input.type='color'; input.value=value;
      label.append(definitions[id][2][i],input);
      colors.append(label);
      input.onchange=()=>{
        style.colors[i]=input.value;
        buildLayer(id); legend(); refresh();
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
      if (box.checked) { editor.value=id; showStyle(); buildLayer(id); }
      legend(); refresh();
    };
  }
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
    const point=[view.lon,view.lat];
    const name=city && cityPoint?.every((n,i)=>Math.abs(n-point[i])<.0001) ?
      city.prefecture+' '+city.municipality : view.lat.toFixed(2)+'°N '+view.lon.toFixed(2)+'°E';
    get('location').textContent=name+'　'+format(agl)+' m上空';
    const c=data && columnAt(data,point);
    const z=c?.height+agl;
    const readings=[];
    if (c) {
      readings.push('海抜 '+format(z)+' m');
      const t=atHeight(c,z,'temperature'), u=atHeight(c,z,'u'), v=atHeight(c,z,'v');
      if (Number.isFinite(t)) readings.push(t.toFixed(1)+' ℃');
      if (Number.isFinite(u+v)) readings.push('風速 '+Math.hypot(u,v).toFixed(1)+' m/s');
      if (z>c.top) readings.push('上層データ範囲外');
    }
    get('reading').textContent=readings.join(' · ');
    if (grid) {
      const x=(view.lon-grid.lon)*grid.kx, y=(view.lat-grid.lat)*KM_LAT;
      const cross=view.radius*.011, probe=[];
      if (c) for (const p of [[x,y,c.height],[x,y,z],[x-cross,y,z],[x+cross,y,z],[x,y-cross,z],[x,y+cross,z]]) {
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
    grid=volumeGrid(data,view.lon,view.lat,view.radius*1.42);
    const elevation=p=>gridSample(data.surfaceGrid,p)(data.elevation);
    const base=terrainGeometry(grid,context.geometry,elevation);
    graphics.upload('terrain',base.terrain,'TRIANGLES');
    graphics.setBasemap(base.image);
    for (const id of Object.keys(layers)) buildLayer(id);
    readout(); legend(); refresh();
  }
  function cameraChanged() {
    if (!view) return;
    const bounds=data?.surfaceGrid;
    if (bounds) {
      view.lon=clamp(view.lon,bounds[0],bounds[0]+bounds[2]*(bounds[4]-1));
      view.lat=clamp(view.lat,bounds[1],bounds[1]+bounds[3]*(bounds[5]-1));
    }
    view.radius=clamp(view.radius,13,1600);
    view.pitch=clamp(view.pitch,.13,1.54);
    view.exaggeration=clamp(view.radius/19,1,42);
    get('scale').textContent='北 '+Math.round((360+view.yaw*deg%360)%360)+'° · 高さ ×'+view.exaggeration.toFixed(1);
    readout(); refresh();
    clearTimeout(settled);
    settled=setTimeout(()=>{
      if (!dialog.open) return;
      if (grid && (Math.abs((grid.lon-view.lon)*grid.kx)>grid.step || Math.abs((grid.lat-view.lat)*KM_LAT)>grid.step ||
        Math.abs(grid.step*(grid.ny-1)/2/view.radius/1.42-1)>.14)) rebuild();
      if (!cityPoint || cityPoint[0]!==view.lon || cityPoint[1]!==view.lat) resolveLocation();
    },220);
  }
  function pan(dx,dy) {
    const scale=view.radius*1.6/Math.max(100,canvas.clientHeight);
    const x=-dx*scale, y=dy*scale/Math.max(.38,Math.sin(view.pitch));
    view.lon+=(x*Math.cos(view.yaw)-y*Math.sin(view.yaw))/kmLongitude(view.lat);
    view.lat+=(x*Math.sin(view.yaw)+y*Math.cos(view.yaw))/KM_LAT;
  }
  function zoom(f) { view.radius*=f; cameraChanged(); }
  // Intersect the camera ray with terrain so the point under the cursor
  // stays in place during a wheel zoom or a ground drag.
  function groundPoint(clientX,clientY) {
    if (!data) return null;
    const rect=canvas.getBoundingClientRect();
    const h=(2*(clientX-rect.left)-rect.width)/rect.height/2.7;
    const v=(1-2*(clientY-rect.top)/rect.height)/2.7;
    const sin=Math.sin(view.pitch), cos=Math.cos(view.pitch);
    if (sin-v*cos<.12) return null;
    let height=0, point;
    for (let i=0;i<3;i++) {
      const z=(height-2200)*view.exaggeration/1000;
      const north=(v*(2.15*view.radius-z*sin)-z*cos)/(sin-v*cos);
      const east=h*(2.15*view.radius+north*cos-z*sin);
      point=[view.lon+(east*Math.cos(view.yaw)-north*Math.sin(view.yaw))/kmLongitude(view.lat),
        view.lat+(east*Math.sin(view.yaw)+north*Math.cos(view.yaw))/KM_LAT];
      height=gridSample(data.surfaceGrid,point)(data.elevation);
      if (!Number.isFinite(height)) return null;
    }
    return point;
  }
  canvas.onwheel=e=>{
    e.preventDefault();
    const before=groundPoint(e.clientX,e.clientY);
    view.radius=clamp(view.radius*Math.exp(clamp(e.deltaY,-200,200)*.0025),13,1600);
    view.exaggeration=clamp(view.radius/19,1,42);
    const after=groundPoint(e.clientX,e.clientY);
    if (before && after) { view.lon+=before[0]-after[0]; view.lat+=before[1]-after[1]; }
    cameraChanged();
  };
  canvas.ondblclick=e=>{
    const point=groundPoint(e.clientX,e.clientY);
    if (point) { [view.lon,view.lat]=point; zoom(1/1.6); }
  };
  canvas.oncontextmenu=e=>e.preventDefault();
  canvas.onpointerdown=e=>{
    if (e.button!==0 && e.button!==2) return;
    canvas.focus(); canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,[e.clientX,e.clientY]);
  };
  canvas.onpointermove=e=>{
    const prev=pointers.get(e.pointerId);
    if (!prev) return;
    const x=e.clientX,y=e.clientY,dx=x-prev[0],dy=y-prev[1];
    pointers.set(e.pointerId,[x,y]);
    if (pointers.size===2) {
      const other=[...pointers].find(([id])=>id!==e.pointerId)[1];
      const ax=prev[0]-other[0],ay=prev[1]-other[1],bx=x-other[0],by=y-other[1];
      view.radius*=Math.max(5,Math.hypot(ax,ay))/Math.max(5,Math.hypot(bx,by));
      view.yaw+=Math.atan2(ax*by-ay*bx,ax*bx+ay*by);
      view.pitch+=dy*.003;
    } else if (e.shiftKey || (e.buttons & 2)) {
      view.yaw+=dx*.007; view.pitch+=dy*.006;
    } else {
      const from=groundPoint(...prev), to=groundPoint(x,y);
      if (from && to) { view.lon+=from[0]-to[0]; view.lat+=from[1]-to[1]; }
      else pan(dx,dy);
    }
    cameraChanged();
  };
  canvas.onlostpointercapture=e=>pointers.delete(e.pointerId);
  canvas.onpointerup=canvas.onpointercancel=e=>pointers.delete(e.pointerId);
  canvas.onkeydown=e=>{
    const motion={ArrowLeft:[50,0],ArrowRight:[-50,0],ArrowUp:[0,50],ArrowDown:[0,-50]}[e.key];
    if (motion) {
      if (e.shiftKey) { view.yaw+=motion[0]*.003; view.pitch+=motion[1]*.003; }
      else pan(...motion);
      e.preventDefault(); cameraChanged();
    } else if (['+','=','-'].includes(e.key)) { e.preventDefault(); zoom(e.key==='-'?1.3:1/1.3); }
  };
  get('in').onclick=()=>zoom(1/1.4);
  get('out').onclick=()=>zoom(1.4);
  get('north').onclick=()=>{ view.yaw=0; cameraChanged(); };
  function home() {
    view={...initialView,lon:context.point[0],lat:context.point[1]};
    cameraChanged();
  }
  get('home').onclick=home;
  get('height').oninput=()=>{ readout(); refresh(); };
  get('close').onclick=()=>dialog.close();
  async function frame() {
    controller?.abort();
    const request=new AbortController();
    controller=request;
    data=grid=null;
    graphics?.clear();
    readout(); legend(); refresh();
    message('風・気温・湿度の鉛直分布を読み込み中…');
    try {
      graphics??=volumeGraphics(canvas);
      const fields=await load(context.key,context.run,time.value,request.signal);
      if (request.signal.aborted) return;
      data=fields;
      cameraChanged(); rebuild(); message('');
      get('model').textContent=context.label+(fields.interpolated?' · 上層は時間補間':'');
    } catch (error) {
      if (!request.signal.aborted) message(error.message || 'この時刻の3Dデータを取得できません。');
    }
  }
  time.onchange=frame;
  dialog.addEventListener('close',()=>{
    if (dialog.open) return;
    controller?.abort(); locationRequest?.abort(); clearTimeout(settled);
    cancelAnimationFrame(animation); animation=0; pointers.clear();
    data=grid=null; graphics?.clear(); context=null;
  });
  return { open(next) {
    context=next; city=cityPoint=null;
    get('model').textContent=next.label;
    time.replaceChildren(...next.frames.map(f=>new Option(next.formatTime(f.end)+' JST',f.end)));
    time.selectedIndex=next.index;
    dialog.showModal(); home(); frame();
  } };
}
