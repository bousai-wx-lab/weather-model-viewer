import { cloudOverview, coverKeys, estimateClouds, jetCirrusLabel } from './volume-clouds.js?v=cloud-profiles-v22';
import { canvasGraphics } from './volume-canvas.js?v=wind-curves-1';
import { createPlaceLabels } from './volume-labels.js?v=place-centers-1';
import { groundLineOpacity,createGroundLineOverlay,createGroundImagery,groundMap,loadElevation,pressureOverlay } from './volume-ground.js?v=terrain-lines-1';
import { createVolumeCoast } from './volume-coast.js?v=3d-japan-coast';
import { buildingMesh,loadBuildings } from './volume-buildings.js?v=volume-places';
import { cellIndex, elementScale, gridSample, placeNumber } from './layers.js?v=place-numbers-1';
import { cameraPosition, clamp, columnAt, groundIntersection, KM_LAT, kmLongitude, sunDirection, volumeGrid } from './volume-data.js?v=wind-trails-v26';
import { amedasGeometry, baseImage, terrainMesh, volumeGraphics, weatherGeometry, windGeometry } from './volume-render.js?v=wind-curves-1';
import { createWindColors, horizontalThreshold, tipDefaults, windStride } from './volume-wind-colors.js?v=wind-vertical-v29';

const phases = elementScale('precipitation_phase');
const phaseNames = ['降水なし', ...phases.labels];
const definitions = {
  wind: ['風', [], [], .95],
  rain: ['降水', phases.colors, phases.labels, .92],
  clouds: ['雲', [], [], .88],
  wet: ['湿数', ['#c6dde8'], ['湿潤域'], .36],
};
const modes = { wind: 'LINES', rain: 'POINTS', wet: 'TRIANGLES', clouds: 'TRIANGLES' };
const initialView = { yaw: 0, pitch: .18, radius: 6, mode: 'eye', lens: 1.65 };
const tokyoBayView = { lon: 139.86, lat: 35.56, yaw: .84, pitch: .19, height: 500 };
const deg = 180 / Math.PI;
const format = n => Math.round(n).toLocaleString('ja-JP');
const windLayerName = layer => layer === '10m' ? '地上10 m' : layer+' hPa';

// Read only the selected forecast time. The animated wind can also use a
// later frame, but its moving particles are not observations at a station.
function placeValueFields(fields,layers,pressure,initial) {
  const choices=[];
  if (!fields) return choices;
  const {ground,air,levels,surfaceGrid,rainHours}=fields;
  const cell=(values,point,grid=surfaceGrid)=>values?.[cellIndex(grid,point)?.index];
  const profile=(point,p)=>columnAt(fields,point)?.profile.find((row,i)=>p ? i>0 && row.pressure===p : i===0);
  if (layers.rain.on && !initial && ground.precipitation && rainHours>0) {
    choices.push(['rain','地上の'+rainHours+'時間降水量',point=>{
      const v=cell(ground.precipitation,point);
      return v>=0 ? placeNumber(v) : '';
    },'mm']);
    if (fields.groundPhaseStatus==='ready') choices.push(['phase','地上の降水相',point=>{
      const phase=cell(fields.groundPhase,point);
      return Number.isInteger(phase) && phaseNames[phase] ? placeNumber(phase) : '';
    },'区分番号']);
  }
  if (pressure && ground.pressure_msl) choices.push(['pressure','海面更正気圧',point=>{
    const v=gridSample(surfaceGrid,point)(ground.pressure_msl);
    return v>0 ? placeNumber(v) : '';
  },'hPa']);
  if (layers.clouds.on && fields.cloudStatus==='ready') {
    const {cover,total,totalGrid}=fields.cloudInputs;
    const names=['全雲量','下層雲量','中層雲量','上層雲量'];
    ['cloud_total',...coverKeys].forEach((key,i)=>{
      const values=i ? cover[key] : total, grid=i ? surfaceGrid : totalGrid;
      if (!values || values.length!==grid[4]*grid[5]) return;
      choices.push([key,names[i],point=>{
        const v=cell(values,point,grid);
        return v>=0 && v<=100 ? placeNumber(v) : '';
      },'%']);
    });
  }
  if (layers.wind.on) {
    const all=layers.wind.scope==='all';
    for (const layer of all ? ['10m',...levels] : layers.wind.scope) {
      const p=layer==='10m' ? null : layer, source=p ? air : ground, suffix=p ? p+'hPa' : '10m';
      if (!source['wind_u_component_'+suffix] || !source['wind_v_component_'+suffix]) continue;
      const name=windLayerName(layer);
      const when=layers.wind.evolve && fields.nextWind ? '（選択時刻）' : '';
      choices.push(['wind-'+layer,name+'の風速'+when,point=>{
        const row=profile(point,p);
        return placeNumber(Math.hypot(row?.u,row?.v));
      },'m/s']);
      if (all && p && (layers.wind.verticalColor || layers.wind.verticalFlow) && air['vertical_velocity_'+suffix]) {
        choices.push(['vertical-'+p,name+'の鉛直風速'+when,point=>{
          return placeNumber(profile(point,p)?.w*100);
        },'cm/s']);
      }
    }
  }
  if (layers.wet.on) for (const p of [null,...levels]) {
    if (p && (!air['temperature_'+p+'hPa'] || !air['relative_humidity_'+p+'hPa'])) continue;
    const name=p ? windLayerName(p) : '地上2 m';
    choices.push(['wet-'+(p || '2m'),name+'の湿数',point=>placeNumber(profile(point,p)?.wet),'℃']);
  }
  return choices;
}

export function createVolumeViewer(dialog, load, loadGroundPhase, municipalityAt, geographicNames, loadStations) {
  const get = id => dialog.querySelector('#volume-' + id);
  const pressureInterval=get('pressure-interval'), pressureColor=get('pressure-color');
  let pressureStep=Number(pressureInterval.defaultValue), pressureLineColor;
  const canvas = get('canvas'), time = get('time'), editor = get('edit');
  const borders=createGroundLineOverlay(canvas,renderedHeight);
  const coastline=createGroundLineOverlay(canvas,renderedHeight);
  const coastData=createVolumeCoast(()=>{
    updateCoastDetail();
    refresh();
  });
  const groundLines=[['prefectures',borders],['coast',coastline]].map(([id,overlay])=>{
    const toggle=get(id), color=get(id+'-color'), width=get(id+'-width');
    const style=get(id+'-style'), output=get(id+'-width-out');
    style.hidden=!toggle.checked;
    toggle.onchange=()=>{
      style.hidden=!toggle.checked;
      if (!toggle.checked) overlay.hide();
      if (id==='prefectures') void updatePrefectures();
      else if (toggle.checked) {
        coastData.open(context.geometry.coast);
        updateCoastDetail();
      } else coastData.pause();
      refresh();
    };
    color.oninput=refresh;
    width.oninput=()=>{
      const value=width.value+' px';
      output.value=value;
      width.setAttribute('aria-valuetext',value);
      refresh();
    };
    return {toggle,color,width,id,overlay};
  });
  const layers = {freezing: {on: false, opacity: 0}};
  const pointers = new Map();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let context, graphics, data, grid, view, controller, locationRequest;
  let elapsed = 0, last = 0, animation = 0, settled, city, cityPoint;
  let redraw = false, cameraReadoutPending = false;
  let recenterTimer = 0;
  const counts = {};
  const cloudTypes=new Set();
  const windStrata=new Set();
  let flow=null;
  const windColors=createWindColors(get,()=>{
    layers.wind.verticalColor=get('wind-color-mode').value==='vertical';
    syncPlaceValues();
    if (grid && layers.wind.on) paintWind();
    legend(); refresh();
  });
  const selectedWindLayers=new Set(['10m']);
  let availableWindLayers=[];
  let windView;
  const minRadius=.12;
  const maxRadius=()=>Math.max(7500,6000*canvas.clientHeight/Math.max(1,canvas.clientWidth));
  let scene, solarTimer, clockStart=0, gesture, grab;
  let stations;
  let prefectureLines,prefectureRequest;
  const imagery=createGroundImagery();
  const sceneBuildingLimit=1.4;
  const places=createPlaceLabels(get('names'),get('labels'),geographicNames,surfaceHeight,point=>renderedHeight(point)+1);
  const valueToggle=get('value-toggle'),valueSelect=get('value-select');
  let valueId='';
  function syncPlaceValues() {
    const visible=get('labels').checked || get('amedas').checked;
    get('place-values').hidden=!visible;
    const enabled=visible && valueToggle.checked;
    get('value-field').hidden=!enabled;
    const choices=enabled ? placeValueFields(data,layers,get('pressure').checked,time.value===context?.run) : [];
    if (!valueId && choices.length) valueId=choices[0][0];
    const selected=choices.find(([id])=>id===valueId);
    const options=choices.map(([id,label])=>new Option(label,id));
    // Keep the selected field across frame changes and deferred cloud loads.
    // A missing value must never turn into a different forecast quantity.
    if (enabled && !selected) {
      const placeholder=new Option(choices.length ? '値を選択' : '表示できる値なし','');
      placeholder.disabled=true;
      options.unshift(placeholder);
    }
    valueSelect.replaceChildren(...options);
    valueSelect.value=selected?.[0] ?? '';
    valueSelect.disabled=!choices.length;
    const legend=get('place-legend');
    legend.hidden=!selected;
    legend.textContent=selected ? '地点の予報値　'+selected[1]+'（'+selected[3]+'）' : '';
    const caption=get('quantity');
    caption.hidden=!selected;
    caption.replaceChildren();
    if (selected) {
      caption.append(selected[1]+'　'+selected[3]);
      const range=document.createElement('div');
      const hours=['rain','phase'].includes(selected[0]) ? data.rainHours : 0;
      const start=hours ? context.formatTime(Date.parse(time.value)-hours*3600000)+' 〜 ' : '';
      range.className='quantity-range';
      range.textContent=start+context.formatTime(time.value)+' JST';
      caption.append(range);
    }
    if (selected?.[0]==='phase') {
      legend.append(document.createElement('br'),phaseNames.map((name,i)=>placeNumber(i)+' '+name).join('　'));
    }
    places.setValues(selected?.[2]);
  }
  valueToggle.onchange=()=>{ syncPlaceValues(); refresh(); };
  valueSelect.onchange=()=>{ valueId=valueSelect.value; syncPlaceValues(); refresh(); };
  get('labels').onchange=()=>{
    if (scene) places.load(scene);
    syncPlaceValues();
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
      const retained=band.previousDem?.(point);
      if (Number.isFinite(retained)) return retained;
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
  // Keep fractional metres across trackpad events. The height slider is
  // for low-level flight only, so its maximum must not cap wheel travel.
  function eyeHeight() {
    return view.wheelHeight ?? get('height').valueAsNumber;
  }
  function setEyeHeight(agl) {
    const height=get('height');
    view.wheelHeight=clamp(agl,Number(height.min),maxRadius()*2.15*1000/view.exaggeration);
    height.valueAsNumber=Math.min(Number(height.max),Math.round(view.wheelHeight));
  }
  function eyeScale() {
    return (.23+eyeHeight()*.004)*initialView.lens;
  }
  function focusHeight() {
    const point=[view.lon,view.lat];
    const h=surfaceHeight(point);
    const agl=eyeHeight();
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
    const {map,image}=band;
    const showPressure=get('pressure').checked && band.weather;
    if (!showPressure) {
      graphics.setBasemap(image,band.index);
      return;
    }
    if (!band.composite) {
      band.composite=document.createElement('canvas');
      band.composite.width=image.width; band.composite.height=image.height;
    }
    const ctx=band.composite.getContext('2d');
    ctx.drawImage(image,0,0);
    band.pressure ??=pressureOverlay(map,data,pressureStep,pressureLineColor);
    ctx.drawImage(band.pressure,0,0);
    graphics.setBasemap(band.composite,band.index);
  }
  function uploadAmedas(band) {
    const points=get('amedas').checked && stations
      ? amedasGeometry(band.grid,band.terrainHeight,stations) : [];
    graphics.upload('amedas',points,'POINTS',band.index);
  }
  async function updatePrefectures() {
    const toggle=get('prefectures'), status=get('prefectures-status');
    status.hidden=true;
    if (!toggle.checked || prefectureLines) return;
    status.hidden=false;
    status.textContent='県境を読み込み中…';
    const request=prefectureRequest ??= fetch('./3d-prefecture-borders.json?v=gsi-admbdry-z9',
      {signal:AbortSignal.timeout(12000)}).then(async response=>{
      if (!response.ok) throw new Error('県境データを取得できません');
      const {lines}=await response.json();
      if (!Array.isArray(lines) || !lines.length) throw new Error('県境データが空です');
      return lines;
    });
    try {
      prefectureLines=await request;
      status.hidden=true;
      refresh();
    } catch {
      status.textContent='県境を取得できません。切り替えると再試行します。';
      status.hidden=!dialog.open || !toggle.checked;
    } finally {
      if (prefectureRequest===request) prefectureRequest=null;
    }
  }
  async function updateAmedas() {
    const toggle=get('amedas'), status=get('amedas-status');
    syncPlaceValues();
    status.hidden=true;
    if (toggle.checked && !stations) {
      status.textContent='アメダス地点を読み込み中…';
      status.hidden=false;
      try {
        stations=await loadStations();
      } catch {
        if (dialog.open && toggle.checked) status.textContent='アメダス地点を取得できません。切り替えると再試行します。';
        return;
      }
      if (!dialog.open || !toggle.checked) return;
      status.hidden=true;
    }
    places.setStations(toggle.checked ? stations : []);
    scene?.bands.forEach(uploadAmedas);
    refresh();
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
    if (graphics?.software) status.push('CPU描画では地形を簡略化し、風の本数を減らしています。');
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
      // paint() draws cached original pixels before it awaits missing tiles.
      imagery.paint(band.map,style,ctx,request.signal,()=>queueGround(band)).then(received=>{
        if (request.signal.aborted) return;
        band.imageryMissing=!received && style!=='simple'; mapStatus();
      });
      paintGround(band);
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
  const redrawGround=()=>{scene?.bands.forEach(paintGround);refresh();};
  get('pressure').onchange=()=>{
    get('pressure-settings').hidden=!get('pressure').checked;
    syncPlaceValues();
    redrawGround();
  };
  function updatePressure() {
    for (const band of scene?.bands ?? []) band.pressure=null;
    redrawGround();
  }
  pressureInterval.onchange=()=>{
    if (Number.isFinite(pressureInterval.valueAsNumber)) {
      pressureStep=clamp(Math.round(pressureInterval.valueAsNumber),Number(pressureInterval.min),Number(pressureInterval.max));
    }
    pressureInterval.value=pressureStep;
    updatePressure();
  };
  pressureColor.onchange=()=>{
    pressureLineColor=pressureColor.value;
    updatePressure();
  };
  get('pressure-reset').onclick=()=>{
    pressureInterval.value=pressureInterval.defaultValue;
    pressureColor.value=pressureColor.defaultValue;
    pressureStep=Number(pressureInterval.value);
    pressureLineColor=undefined;
    updatePressure();
  };
  get('amedas').onchange=updateAmedas;
  get('buildings').onchange=buildings;
  get('solar').onchange=()=>{updateSun();refresh();};
  get('relief').onchange=()=>cameraChanged();

  const message = value => { get('message').textContent = value; get('message').hidden = !value; };

  function updateCoastDetail() {
    if (dialog.open && view && get('coast').checked)
      coastData.update(view,canvas.clientWidth,canvas.clientHeight);
  }

  function render() {
    if (dialog.open && graphics) {
      const refiningClouds=graphics.render(view,grid,layers,elapsed,scene?.bands,data?.overview);
      if (refiningClouds) redraw=true;
      const opacity=grid ? groundLineOpacity(view.pitch) : 0;
      if (opacity) for (const {toggle,color,width,id,overlay} of groundLines) {
        if (!toggle.checked) continue;
        const lines=id==='prefectures' ? prefectureLines : coastData.lines(view,canvas.clientWidth,canvas.clientHeight);
        overlay.draw(graphics,view,lines,color.value,width.valueAsNumber,opacity);
      }
      if (scene) places.draw(view);
    }
  }
  function isAnimated() {
    return !reduceMotion.matches && (layers.rain.on ||
      (layers.wind.on && layers.wind.lineSpeed > 0 && layers.wind.scope.length > 0));
  }
  function animate(now) {
    animation = 0;
    if (!dialog.open || document.hidden) { last=0; return; }
    const movingWeather=grid && isAnimated();
    if (redraw || (movingWeather && now-last >= 1000/30-.5)) {
      redraw=false;
      if (cameraReadoutPending) {
        cameraReadoutPending=false;
        updateCameraReadout();
      }
      const delta=movingWeather && last ? (now-last)/1000 : 0;
      elapsed+=delta;
      // Don't teleport tracers after a long frame or an inactive tab.
      const step=Math.min(delta,.08)*layers.wind.lineSpeed;
      if (flow && layers.wind.on && (step>0 || flow.clipped)) {
        flow.step(step,view,canvas.clientWidth/Math.max(1,canvas.clientHeight));
        paintWind();
      }
      last=movingWeather ? now : 0;
      render();
    }
    if (movingWeather || redraw) animation=requestAnimationFrame(animate);
  }
  function refresh() {
    redraw=true;
    if (!animation && dialog.open && !document.hidden) animation=requestAnimationFrame(animate);
  }
  document.addEventListener('visibilitychange',()=>{ last=0; refresh(); });
  reduceMotion.addEventListener('change',refresh);
  new ResizeObserver(()=>{
    updateCoastDetail();
    refresh();
  }).observe(canvas);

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
      const scale=windColors.legend();
      entry(scale.label);
      const ramp = entry('');
      ramp.className = 'volume-ramp';
      ramp.style.background = scale.background;
      const compare=layers.wind.scope!=='all';
      if (data && !compare) {
        if (layers.wind.evolve && data.nextWind) {
          entry('風の変化 '+context.formatTime(time.value)+' → '+context.formatTime(data.windEnd)+' JST');
          entry('次の予報時刻に達すると、その時刻の風で流れ続けます。');
        } else entry('選択時刻の風に沿って粒が移動します。視点に合わせて全層を同じ時間倍率で動かします。');
      }
      if (get('wind-color-mode').value==='vertical') entry('鉛直風速は負が下降、正が上昇です。水平風だけの面は灰色です。');
      if (compare) {
        const text=layers.wind.verticalFlow ? '選択時刻の水平風 · 白い粒は進む向き' : '選択時刻の水平風';
        entry(layers.wind.scope.length ? text : '表示する風の層が選ばれていません');
      }
      if (grid && windStrata.size) {
        entry('弱い風でも尾が残ります。風の強さは粒の速さで見分けられます。');
        const pressures=data.levels.filter(p=>windStrata.has(p));
        const description=compare || pressures.length===1 ? pressures.map(windLayerName).join('・')
          : pressures.length ? pressures.length+'気圧面（'+pressures[0]+'～'+pressures.at(-1)+' hPa）' : '';
        entry([windStrata.has('10m') ? '地上10 m' : '',description].filter(Boolean).join(' ＋ '));
      }
      if (!compare && layers.wind.verticalFlow) {
        const key=entry('');
        key.className='volume-phase-key';
        for (const [i,[name]] of tipDefaults.entries()) {
          const item=document.createElement('span'),swatch=document.createElement('i');
          swatch.style.background=layers.wind.tipColors[i]; item.append(swatch,name); key.append(item);
        }
        entry('ほぼ水平は鉛直風速 ±'+(horizontalThreshold*100)+' cm/s 以内 · 小さな白丸は地上10 mの水平風');
      }
    }
    if (layers.rain.on) {
      if (data?.groundPhaseStatus==='loading') entry('2D地図の地上の降水相を確認中');
      if (data?.groundPhaseStatus==='unavailable') entry('2D地図の地上の降水相を取得できません');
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
    if (layers.clouds.on) {
      const status=data?.cloudStatus;
      if (status==='loading') entry('推定雲 · 層別雲量を取得中…');
      else if (status==='unavailable') entry('推定雲 · この時刻の層別雲量を取得できません');
      else if (status==='ready') {
        entry('描画範囲の推定雲形 · '+([...cloudTypes].join('・') || '描画条件を満たす雲層なし'));
        if (data.missingCover.length) entry('雲量欠測 · '+data.missingCover.join('・'));
        entry('雲量・湿数・鉛直流・風から推定し、雲量や湿度が欠ける層は原則省略します。');
        if (cloudTypes.has(jetCirrusLabel))
          entry('MSMの300 hPa面より上は湿度データがないため、全雲量・上層雲量・気温・風からジェット気流に沿う巻雲の高度と濃さを推定します。');
        entry(data.overview?.hasTotal ? '全雲量を基に、雲の高度を推定できる層だけを表示します。' : '全雲量が欠測のため、層別雲量から推定できた雲を表示します。');
        entry('各層の雲量分布を基に、雲の中の風・鉛直シア・上昇流・湿りと地上の降水量から形を推定します。格子内の雲の細部や位置には不確かさがあります。');
        entry('層別雲量と湿数から高度ごとの濃さを配分します。湿数0〜1℃の層が最も濃く、1〜3℃では次第に透けます。');
        entry('薄い上層雲では、雲層の風と200〜300 hPaの強風がそろうほど、風に沿った長い筋を描きます。');
        entry('地点の雲パターンは、風の鉛直シア・安定度・地形・Surface降水量などを使った推定です。');
        entry('地表から1 km以内の雲底は地上パーセルのLCL。飽和時は霧を含みます。');
      }
    }
    for (const [id,style] of Object.entries(layers)) {
      if (id!=='clouds' && grid && style.on && !counts[id] && (id!=='wind' || layers.wind.scope.length)) entry(id==='rain' && !data.ground.precipitation ? 'この時刻の降水量データなし' : definitions[id][0]+'：表示範囲に該当データなし');
    }
  }
  async function prepareGroundPhase() {
    const fields=data;
    if (!layers.rain.on || !fields?.ground.precipitation || fields.groundPhaseStatus) return;
    fields.groundPhaseStatus='loading';
    try {
      const { precipitation_phase }=await loadGroundPhase(context.key,context.run,time.value);
      fields.groundPhase=precipitation_phase;
    } catch { /* No freezing-rain colour without the ground classification. */ }
    if (fields!==data || !dialog.open) return;
    fields.groundPhaseStatus=fields.groundPhase ? 'ready' : 'unavailable';
    syncPlaceValues();
    buildLayer('rain'); legend(); refresh();
  }
  async function prepareClouds() {
    const fields=data;
    if (!layers.clouds.on || !fields || fields.cloudStatus) return;
    fields.cloudStatus='loading'; legend();
    try {
      const {layers:raw,total,totalGrid}=await context.loadClouds(time.value,fields.surfaceGrid);
      if (data!==fields || !dialog.open) return;
      const cover={};
      fields.missingCover=[];
      for (const [i,key] of coverKeys.entries()) {
        const values=raw[key];
        if (values?.length===fields.surfaceGrid[4]*fields.surfaceGrid[5] && values.some(v=>v>=0 && v<=100)) {
          cover[key]=Float32Array.from(values,v=>v>=0 && v<=100 ? v : NaN);
        } else fields.missingCover.push(['下層','中層','上層'][i]);
      }
      fields.cloudField=estimateClouds(fields,context.key,cover,context.geometry.coast,total,totalGrid);
      fields.overview=await cloudOverview(fields.cloudField,total,totalGrid,cover,()=>data===fields && dialog.open);
      if (data!==fields || !dialog.open) return;
      if (!fields.overview && !Object.keys(cover).length) throw new Error('missing cover');
      fields.cloudInputs={cover,total,totalGrid:totalGrid ?? fields.surfaceGrid};
      fields.cloudStatus='ready';
      buildLayer('clouds'); readout();
    } catch {
      if (fields!==data || !dialog.open) return;
      fields.cloudStatus='unavailable';
    }
    syncPlaceValues();
    legend(); refresh();
  }
  function windCoverage() {
    const {mode,radius,lens,focusHeight,exaggeration}=view;
    return {mode,radius,lens,focusHeight,exaggeration,still:reduceMotion.matches,aspect:canvas.clientWidth/Math.max(1,canvas.clientHeight)};
  }
  function updateWindCoverage() {
    if (!grid || !layers.wind.on || !windView) return;
    const current=windCoverage();
    if (Object.keys(current).some(k=>current[k]!==windView[k])) {
      buildLayer('wind'); legend(); refresh();
    }
  }
  function buildLayer(id) {
    if (!grid || !layers[id].on) return;
    counts[id]=0;
    if (id==='clouds') {
      cloudTypes.clear();
      for (const label of data.overview?.volumeTypes ?? []) cloudTypes.add(label);
      return;
    }
    if (id==='wind') {
      windStrata.clear();
      windView=windCoverage();
      const domain=scene.bands.findLast(band=>band.weather).grid;
      flow=windGeometry(domain,layers.wind,data.levels,windView,flow);
      counts.wind=flow.motion.length/windStride;
      for (const layer of flow.seeded.keys()) windStrata.add(layer);
      // Keep percentile stops fixed during animation. Take one sample per
      // particle so a fast jet doesn't count more just because it has a tail.
      windColors.setLines([flow.motion.slice()]);
      paintWind();
      return;
    }
    for (const band of scene?.bands ?? []) {
      if (!band.weather) continue;
      const vertices=weatherGeometry(id,band.grid,layers[id],data.levels,get('threshold').valueAsNumber);
      counts[id]+=vertices.length/11;
      graphics.upload(id,vertices,modes[id],band.index);
    }
  }
  function paintWind() {
    if (!flow) return;
    const vertices=windColors.colorLines(flow.lines);
    graphics.upload('wind',vertices,modes.wind);
    graphics.upload('windMotion',flow.motion,'POINTS');
  }
  function showStyle() {
    const id=editor.value, style=layers[id], colors=get('colors');
    const density=get('density');
    density.min=(id==='wet') ? 50 : 25;
    density.max=(id==='wet') ? 150 : 200;
    density.step=(id==='wet') ? 50 : 5;
    get('density-label').textContent=(id==='wet') ? '面の細かさ' : '密度';
    get('opacity').value=Math.round(style.opacity*100);
    get('density').value=Math.round(style.density*100);
    for (const key of ['opacity','density']) get(key+'-out').value=get(key).value+'%';
    get('wet-control').hidden=id!=='wet';
    get('vertical-flow-control').hidden=id!=='wind' || layers.wind.scope!=='all';
    get('scope-control').hidden=id!=='wind';
    get('line-speed-control').hidden=id!=='wind';
    get('wind-color-control').hidden=id!=='wind';
    get('plan').hidden=id!=='wind' || layers.wind.scope==='all' || !layers.wind.scope.length;
    colors.replaceChildren();
    style.colors.forEach((value,i)=>{
      const label=document.createElement('label'), input=document.createElement('input');
      input.type='color'; input.value=value;
      const name=document.createElement('span');
      name.textContent=definitions[id][2][i];
      label.append(input,name);
      colors.append(label);
      input.onchange=()=>{
        style.colors[i]=input.value;
        buildLayer(id); legend(); refresh();
      };
    });
  }
  for (const [id,[name,colors,,opacity]] of Object.entries(definitions)) {
    const label=document.createElement('label'), box=document.createElement('input');
    box.type='checkbox'; box.checked=['wind','rain','clouds'].includes(id); box.value=id;
    layers[id]={ on:box.checked, colors:[...colors], opacity, density:1 };
    label.append(box,name); get('layers').append(label);
    editor.add(new Option(name,id));
    box.onchange=()=>{
      layers[id].on=box.checked;
      if (box.checked) { editor.value=id; showStyle(); buildLayer(id); }
      if (id==='clouds' && box.checked) {
        if (data?.cloudStatus==='unavailable') data.cloudStatus=undefined;
        void prepareClouds();
      }
      if (id==='rain' && box.checked) {
        if (data?.groundPhaseStatus==='unavailable') data.groundPhaseStatus=undefined;
        void prepareGroundPhase();
      }
      syncPlaceValues();
      readout(); legend(); refresh();
    };
  }
  function updateWindScope() {
    const all=get('wind-all').checked;
    const selected=availableWindLayers.filter(layer=>selectedWindLayers.has(layer));
    layers.wind.scope=all ? 'all' : selected;
    get('wind-levels').hidden=all;
    get('wind-evolve-control').hidden=!all || !data?.nextWind;
    layers.wind.evolve=all && get('wind-evolve').checked;
    get('scope-value').textContent=all ? '全層'
      : selected.length===1 ? windLayerName(selected[0])
      : selected.length ? selected.length+'層を選択' : '未選択';
  }
  function setWindLayers(levels) {
    const available=['10m', ...levels];
    if (available.length!==availableWindLayers.length ||
        available.some((layer,i)=>layer!==availableWindLayers[i])) {
      availableWindLayers=available;
      get('wind-levels').replaceChildren(...available.map(layer=>{
        const label=document.createElement('label'), box=document.createElement('input');
        box.type='checkbox';
        box.value=String(layer);
        box.checked=selectedWindLayers.has(layer);
        box.onchange=()=>{
          if (box.checked) selectedWindLayers.add(layer);
          else selectedWindLayers.delete(layer);
        };
        label.append(box,windLayerName(layer));
        return label;
      }));
    }
    updateWindScope();
  }
  setWindLayers([]);
  get('scope-control').onchange=()=>{
    updateWindScope();
    syncPlaceValues();
    showStyle(); buildLayer('wind'); legend(); refresh();
  };
  get('plan').onclick=()=>{
    if (!data) return;
    setMode('orbit');
    view.radius=Math.max(30,view.radius);
    view.pitch=Math.PI/2; view.yaw=0;
    cameraChanged(); rebuild();
  };
  const verticalFlow=get('vertical-flow');
  layers.wind.verticalFlow=verticalFlow.checked;
  const tipColors=get('tip-colors'), tipReset=get('tip-reset');
  tipColors.hidden=!verticalFlow.checked;
  const tipInputs=tipDefaults.map(([name,color])=>{
    const label=document.createElement('label'), input=document.createElement('input');
    input.type='color'; input.value=color;
    input.setAttribute('aria-label',name+'の印の色');
    label.append(input,name); tipReset.before(label);
    input.oninput=updateTips;
    return input;
  });
  layers.wind.tipColors=tipInputs.map(input=>input.value);
  function updateTips() {
    layers.wind.tipColors=tipInputs.map(input=>input.value);
    legend(); refresh();
  }
  tipReset.onclick=()=>{
    tipInputs.forEach((input,i)=>{ input.value=tipDefaults[i][1]; });
    updateTips();
  };
  const lineSpeed=get('line-speed');
  function updateLineSpeed() {
    layers.wind.lineSpeed=lineSpeed.valueAsNumber/100;
    const label=layers.wind.lineSpeed ? lineSpeed.value+'%' : '停止';
    get('line-speed-out').value=label;
    lineSpeed.setAttribute('aria-valuetext',label);
    refresh();
  }
  lineSpeed.oninput=updateLineSpeed;
  updateLineSpeed();
  verticalFlow.onchange=()=>{
    layers.wind.verticalFlow=verticalFlow.checked;
    syncPlaceValues();
    tipColors.hidden=!verticalFlow.checked;
    legend(); refresh();
  };
  editor.onchange=showStyle;
  for (const key of ['opacity','density']) get(key).oninput=()=>{
    layers[editor.value][key]=get(key).valueAsNumber/100;
    get(key+'-out').value=get(key).value+'%';
    if (key==='density' && editor.value!=='clouds') buildLayer(editor.value);
    legend(); refresh();
  };
  get('threshold').onchange=()=>{
    get('threshold').value=clamp(Number.isFinite(get('threshold').valueAsNumber)?get('threshold').valueAsNumber:3,0,30);
    buildLayer('wet'); legend(); refresh();
  };
  showStyle();

  function readCameraHeight() {
    const {point,altitude}=cameraPosition(view);
    const height=altitude-surfaceHeight(point);
    get('agl').textContent=Number.isFinite(height) ? format(height)+' m' : '—';
    get('eye-altitude').textContent='海抜 '+format(altitude)+' m';
    get('height-setting').hidden=view.mode==='eye' && eyeHeight()<=Number(get('height').max);
  }
  function readout() {
    readCameraHeight();
    const agl=eyeHeight();
    get('height').setAttribute('aria-valuetext',format(get('height').valueAsNumber)+' m');
    const point=[view.lon,view.lat];
    const name=city && cityPoint?.every((n,i)=>Math.abs(n-point[i])<.0001) ?
      city.prefecture+city.municipality : view.lat.toFixed(2)+'°N '+view.lon.toFixed(2)+'°E';
    const ground=surfaceHeight(point), z=ground+agl;
    const altitude=Number.isFinite(z) ? format(z)+'m' : '—';
    get('location').textContent=name+'　地表から'+format(agl)+'m上空　海抜'+altitude;
    if (grid) {
      const x=(view.lon-grid.lon)*grid.kx, y=(view.lat-grid.lat)*KM_LAT;
      const cross=view.radius*.011, probe=[];
      if (view.mode==='orbit' && Number.isFinite(z) && data && columnAt(data,point)) for (const p of [[x,y,ground],[x,y,z],[x-cross,y,z],[x+cross,y,z],[x,y-cross,z],[x,y+cross,z]]) {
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
    // Reuse the last measured terrain at the same location while new DEM
    // tiles arrive. Only one previous sampler per band is retained.
    const previousDem=scene?.bands.map(band=>band.dem ?? band.previousDem) ?? [];
    stopGround();
    graphics.clear();
    const nearRadius=view.radius*1.42;
    grid=volumeGrid(data,view.lon,view.lat,nearRadius);
    const target={controller:new AbortController(),bands:[]};
    scene=target;
    borders.invalidateTerrain();
    coastline.invalidateTerrain();
    function addBand(g,size,weather,inner,world=false) {
      const index=target.bands.length, map=groundMap(g,size);
      const fallback=baseImage(g,context.geometry,size);
      const image=document.createElement('canvas');
      image.width=image.height=size;
      const band={grid:g,index,map,fallback,image,previousDem:previousDem[index],weather,inner};
      target.bands.push(band);
      const elevation=world ? ()=>0 : point=>surfaceHeight(point)||0;
      function uploadTerrain(subdivisions) {
        const {vertices,heightAt}=terrainMesh(g,elevation,subdivisions);
        band.terrainHeight=heightAt;
        graphics.upload('terrain',vertices,'TRIANGLES',index);
        if (get('amedas').checked && stations) uploadAmedas(band);
      }
      uploadTerrain(graphics.software ? (world ? 80 : 32) : (world ? 128 : 64));
      if (!world) loadElevation(map,target.controller.signal).then(dem=>{
        if (scene!==target || !dem) return;
        band.dem=dem; places.invalidate();
        uploadTerrain(graphics.software ? (index===0 ? 72 : 32) : (index===0 ? 144 : 64));
        borders.invalidateTerrain();
        coastline.invalidateTerrain();
        focusHeight();
        if (index===0) {uploadBuildings();readout();updateWindCoverage();}
        else readCameraHeight();
        refresh();
      });
    }
    addBand(grid,!graphics.software && canvas.clientWidth*(devicePixelRatio||1)>700 ? 2048 : 1024,true);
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
    readout(); legend(); refresh();
  }
  function keepViewInBounds() {
    const bounds=data?.surfaceGrid;
    if (bounds) {
      view.lon=clamp(view.lon,bounds[0],bounds[0]+bounds[2]*(bounds[4]-1));
      view.lat=clamp(view.lat,bounds[1],bounds[1]+bounds[3]*(bounds[5]-1));
    }
  }
  function needsRecenter(drift,scaleChange) {
    if (!grid) return false;
    const radius=grid.step*(grid.ny-1)/2;
    const scale=radius/(view.radius*1.42);
    const shift=Math.max(Math.abs((grid.lon-view.lon)*grid.kx),Math.abs((grid.lat-view.lat)*KM_LAT));
    return shift>radius*drift || Math.max(scale,1/scale)>scaleChange;
  }
  function updateCameraReadout() {
    updateSun(); mapStatus();
    scaleLabel();
    readout();
  }
  function cameraChanged() {
    if (!view) return;
    keepViewInBounds();
    const eye=view.mode==='eye';
    if (eye) view.radius=eyeScale()/view.lens;
    view.radius=clamp(view.radius,minRadius,maxRadius());
    view.pitch=eye || view.pullback ? clamp(view.pitch,-Math.PI/2,Math.PI/2) : clamp(view.pitch,.13,Math.PI/2);
    view.exaggeration=Number(get('relief').value);
    focusHeight();
    cameraReadoutPending=true;
    refresh();
    // During a continuous gesture, refresh coverage before the detailed map is left behind.
    if (!recenterTimer && needsRecenter(.18,1.16)) {
      const original=grid;
      recenterTimer=setTimeout(()=>{
        recenterTimer=0;
        if (dialog.open && grid===original && needsRecenter(.18,1.16)) rebuild();
      },180);
    }
    clearTimeout(settled);
    settled=setTimeout(()=>{
      if (!dialog.open) return;
      updateCoastDetail();
      updateWindCoverage();
      if (!cityPoint || cityPoint[0]!==view.lon || cityPoint[1]!==view.lat) resolveLocation();
    },220);
  }
  function dragOffset(dx,dy) {
    if (view.mode==='eye') {
      const scale=flightScale();
      return [-dx*scale,dy*scale];
    }
    const scale=view.radius*1.6/Math.max(100,canvas.clientHeight);
    return [-dx*scale,dy*scale/Math.max(.38,Math.sin(view.pitch))];
  }
  function pan(dx,dy) {
    move(...dragOffset(dx,dy));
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
  // Buttons and touch pinch control the lens independently of wheel travel.
  function setZoomRadius(target) {
    const radius=clamp(target,minRadius,maxRadius());
    if (view.mode==='orbit' && (!view.pullback || view.pullback.outer)) {
      zoomFromOverview(radius);
      return;
    }
    const wideLens=view.pullback?.eyeLens ?? .85;
    const start=view.pullback?.start ?? eyeScale()/wideLens;
    if (radius<=start) {
      view.pullback=null;
      view.mode='eye';
      view.lens=clamp(eyeScale()/radius,wideLens,8);
    } else {
      view.pullback ??={start,blend:0};
      view.pullback.flight=false;
      const t=clamp(Math.log2(radius/start)/4,0,1);
      const blend=t*t*(3-2*t);
      view.pullback.blend=blend;
      view.lens=wideLens+(2.7-wideLens)*blend;
      view.mode='orbit';
    }
    view.radius=radius;
  }
  function zoom(f) { setZoomRadius(view.radius*f); cameraChanged(); }
  function offsetPoint(right,forward,midpoint=false) {
    const east=right*Math.cos(view.yaw)-forward*Math.sin(view.yaw);
    const north=right*Math.sin(view.yaw)+forward*Math.cos(view.yaw);
    return [view.lon+east/kmLongitude(view.lat+(midpoint ? north/(2*KM_LAT) : 0)),view.lat+north/KM_LAT];
  }
  function move(right,forward,midpoint=false) {
    [view.lon,view.lat]=offsetPoint(right,forward,midpoint);
  }
  // Turn in place instead of swinging the camera around a distant target.
  function useCameraPosition() {
    if (view.mode==='eye') return;
    const {point,altitude}=cameraPosition(view);
    [view.lon,view.lat]=point;
    keepViewInBounds();
    view.mode='eye';
    view.pullback=null;
    view.distance=0;
    setEyeHeight(altitude-(surfaceHeight([view.lon,view.lat]) || 0));
  }
  // Actual clearance in metres, horizontal kilometres per nominal notch.
  const flightSteps=[[10,.5],[100,.8],[500,2],[1000,3],[5000,8],[10000,15],[30000,25]];
  function flightKm(height) {
    if (height<=flightSteps[0][0]) return flightSteps[0][1];
    for (let i=1;i<flightSteps.length;i++) {
      const [h,k]=flightSteps[i];
      if (height<=h) {
        const [prev,km]=flightSteps[i-1];
        return km+(k-km)*(height-prev)/(h-prev);
      }
    }
    return flightSteps.at(-1)[1];
  }
  // Follow the same path as the camera, including the transition through
  // the overview target. A flat horizon pick can miss an intervening ridge.
  function groundRange(limit,sign,horizontal,vertical,base) {
    function clearance(range) {
      const offset=sign*range-view.distance;
      if (offset<0 && view.mode==='orbit') {
        const {altitude,point}=cameraPosition({...view,distance:-offset});
        return altitude-(surfaceHeight(point) || 0);
      }
      const point=offsetPoint(0,offset*horizontal,true);
      return base-offset*vertical*1000-(surfaceHeight(point) || 0);
    }
    let lo=0;
    for (let i=1;i<=40;i++) {
      // More samples near the eye, where precision matters most.
      let hi=limit*(i/40)**2;
      if (clearance(hi)>0) { lo=hi; continue; }
      for (let j=0;j<12;j++) {
        const mid=(lo+hi)/2;
        if (clearance(mid)>0) lo=mid;
        else hi=mid;
      }
      return lo;
    }
    return limit;
  }
  // In overview the focus may be only 2,200 m above ground while the
  // camera is hundreds of kilometres up. Use the actual eye for speed.
  function applyWheel(ticks) {
    if (view.pitch<0) useCameraPosition();
    const ground=surfaceHeight([view.lon,view.lat]) || 0;
    if (view.mode==='orbit' && !view.pullback?.flight) {
      setEyeHeight(view.focusHeight-ground);
      view.pullback={start:eyeScale()/view.lens,eyeLens:view.lens,blend:0,flight:true};
    }
    const agl=eyeHeight();
    let height=agl;
    if (view.distance>0) {
      const {point,altitude}=cameraPosition(view);
      height=Math.max(2,altitude-(surfaceHeight(point) || 0));
    }
    const sign=Math.sign(ticks), amount=Math.abs(ticks);
    const horizontal=Math.cos(view.pitch),vertical=Math.sin(view.pitch)/view.exaggeration;
    const perTick=flightKm(height)/Math.hypot(horizontal,vertical);
    // One notch leaves 80% of the range. Fractional steps compose, so the
    // descent does not depend on frame rate or trackpad event frequency.
    const fraction=-Math.expm1(Math.log(.8)*amount);
    let travel=perTick*amount;
    if (sign*vertical<0) {
      // Ease away from the ground too, but don't trap the eye at 2 m.
      const rise=Math.max(100,height)*Math.expm1(-Math.log(.8)*amount);
      travel=Math.min(travel,rise/(1000*Math.abs(vertical)));
    }
    if (horizontal<1e-8) {
      if (sign*vertical>0) travel=Math.min(travel,height*fraction/(1000*Math.abs(vertical)));
    } else {
      travel=fraction*groundRange(travel/fraction,sign,horizontal,vertical,ground+agl);
    }
    travel*=sign;
    if (view.mode==='orbit' && travel<view.distance) {
      view.radius=view.pullback.start+(view.distance-travel)/2.15;
    } else {
      // Use the rest of this same event at eye level, including the step
      // which crosses the target. Never consume a scroll to switch modes.
      const distance=travel-view.distance;
      view.mode='eye';
      view.pullback=null;
      move(0,distance*horizontal,true);
      keepViewInBounds();
      const nextGround=surfaceHeight([view.lon,view.lat]) || 0;
      setEyeHeight(ground+agl-nextGround-distance*vertical*1000);
    }
    cameraChanged();
  }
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
    return {id,point:Number.isFinite(height) ? point : null,height};
  }
  function flightScale() {
    // Sky drags have no ground anchor. Keep them usable at low altitude
    // without multiplying their speed by vertical relief.
    return Math.max(view.radius,flightKm(eyeHeight()))/Math.max(1,canvas.clientHeight);
  }
  function dragGround(x,y,dx,dy) {
    const elevation=()=>grab.height;
    const before=[view.lon,view.lat];
    // Close to the horizon a small drag can move the ray intersection
    // by tens of kilometres. Let the camera-relative drag take over there.
    const groundScale=eyeHeight()*view.exaggeration/1000/view.lens/Math.max(1,canvas.clientHeight);
    const limit=6*Math.max(Math.hypot(...dragOffset(dx,dy)),groundScale*Math.hypot(dx,dy));
    // Reproject after moving the camera's local frame to retain the grab point.
    for (let pass=0;pass<3;pass++) {
      const point=groundPoint(x,y,elevation);
      const lon=point && view.lon+grab.point[0]-point[0];
      const lat=point && view.lat+grab.point[1]-point[1];
      if (!point || Math.hypot((lon-before[0])*kmLongitude(before[1]),(lat-before[1])*KM_LAT)>limit) {
        [view.lon,view.lat]=before;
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
  // Allow one and a half notches immediately, then ten per second. Also
  // bound pending motion if rendering stalls while input keeps arriving.
  const wheelBurst=1.5;
  let wheelMotion, wheelFrame=0;
  let wheelAt=-Infinity, wheelCredit=0, wheelSign=0;
  function stopWheel() {
    cancelAnimationFrame(wheelFrame);
    wheelFrame=0;
    wheelMotion=null;
    wheelAt=-Infinity;
    wheelSign=0;
  }
  function advanceWheel(now) {
    wheelFrame=0;
    if (!dialog.open || document.hidden || !wheelMotion) { stopWheel(); return; }
    const motion=wheelMotion;
    const dt=clamp(now-motion.last,0,Math.min(32,motion.remaining));
    const step=motion.amount*dt/motion.remaining;
    motion.amount-=step;
    motion.remaining-=dt;
    motion.last=now;
    if (step) applyWheel(step);
    if (motion.remaining>0) wheelFrame=requestAnimationFrame(advanceWheel);
    else wheelMotion=null;
  }
  canvas.onwheel=e=>{
    e.preventDefault();
    // A nominal notch is 100 CSS pixels or three lines. Limit bursts at
    // input time, including reduced motion, without queuing a long coast.
    const unit=e.deltaMode===1 ? 100/3 : e.deltaMode===2 ? canvas.clientHeight : 1;
    const ticks=-e.deltaY*unit/100;
    if (!Number.isFinite(ticks) || !ticks) return;
    const now=performance.now();
    if (wheelSign && Math.sign(ticks)!==wheelSign) stopWheel();
    wheelSign=Math.sign(ticks);
    wheelCredit=Math.min(wheelBurst,wheelCredit+(now-wheelAt)/100);
    wheelAt=now;
    const amount=wheelSign*Math.min(Math.abs(ticks),wheelCredit);
    wheelCredit-=Math.abs(amount);
    if (!amount) return;
    if (reduceMotion.matches) { applyWheel(amount); return; }
    if (!wheelMotion) {
      wheelMotion={amount:0,last:now};
    }
    wheelMotion.remaining=80;
    wheelMotion.amount=clamp(wheelMotion.amount+amount,-wheelBurst,wheelBurst);
    if (!wheelFrame) wheelFrame=requestAnimationFrame(advanceWheel);
  };
  dialog.addEventListener('pointerdown',stopWheel,true);
  dialog.addEventListener('keydown',stopWheel,true);
  dialog.addEventListener('input',stopWheel,true);
  dialog.addEventListener('click',stopWheel,true);
  dialog.addEventListener('close',stopWheel);
  document.addEventListener('visibilitychange',()=>{ if (document.hidden) stopWheel(); });
  canvas.ondblclick=e=>{
    const point=groundPoint(e.clientX,e.clientY);
    if (point) { [view.lon,view.lat]=point; if (view.mode==='eye') cameraChanged(); else zoom(1/1.6); }
  };
  canvas.oncontextmenu=e=>e.preventDefault();
  canvas.onpointerdown=e=>{
    if (e.button!==0 || e.ctrlKey) return;
    canvas.focus(); canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,[e.clientX,e.clientY]);
    grab=pointers.size===1 && !e.shiftKey ? startGrab(e.pointerId,e.clientX,e.clientY) : null;
    if (pointers.size===2) {
      const [a,b]=pointers.values();
      gesture={a,b,radius:view.radius};
    }
  };
  canvas.onpointermove=e=>{
    const prev=pointers.get(e.pointerId);
    if (!prev) return;
    const x=e.clientX,y=e.clientY,dx=x-prev[0],dy=y-prev[1];
    if (!dx && !dy) return;
    pointers.set(e.pointerId,[x,y]);
    if (pointers.size===2 && gesture) {
      const [a,b]=pointers.values();
      const ax=gesture.b[0]-gesture.a[0],ay=gesture.b[1]-gesture.a[1],bx=b[0]-a[0],by=b[1]-a[1];
      const spread=Math.max(5,Math.hypot(bx,by))/Math.max(5,Math.hypot(ax,ay));
      setZoomRadius(gesture.radius/spread);
    } else if (e.shiftKey) {
      grab=null;
      useCameraPosition();
      view.yaw-=dx*.007; view.pitch+=dy*.006;
    } else {
      if (grab?.id!==e.pointerId) grab=startGrab(e.pointerId,...prev);
      if (!grab.point || !dragGround(x,y,dx,dy)) {
        // A ray that crosses the horizon loses its ground anchor. Keep the
        // same gesture moving using the camera-relative drag until release.
        grab.point=null;
        pan(dx,dy);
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
      if (view.mode==='eye') {
        const scale=flightKm(eyeHeight())*.08/50;
        move(-motion[0]*scale,motion[1]*scale,true);
      } else pan(...motion);
      e.preventDefault(); cameraChanged();
    } else if (['+','=','-'].includes(e.key)) { e.preventDefault(); zoom(e.key==='-'?1.3:1/1.3); }
  };
  get('in').onclick=()=>zoom(1/1.4);
  get('out').onclick=()=>zoom(1.4);
  function setMode(mode) {
    view.pullback=null;
    view.mode=mode;
    view.lens=mode==='eye' ? initialView.lens : 2.7;
    view.wheelHeight=null;
    if (mode==='orbit') view.radius=Math.max(3,view.radius);
  }
  for (const [id,angle] of [['zenith',-Math.PI/2],['horizon',0],['nadir',Math.PI/2]]) {
    get(id).onclick=()=>{
      if (view.pitch!==angle) useCameraPosition();
      view.pitch=angle; cameraChanged();
    };
  }
  get('fit').onclick=()=>{
    if (!data) return;
    setMode('orbit');
    const [west,south,dx,dy,nx,ny]=data.surfaceGrid;
    view.lon=west+dx*(nx-1)/2; view.lat=south+dy*(ny-1)/2;
    view.yaw=0; view.pitch=Math.PI/2;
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
    view.wheelHeight=null;
    cameraChanged();
  };
  get('close').onclick=()=>dialog.close();
  let cloudProgress='';
  function scaleLabel() {
    get('scale').textContent='方位 '+(Math.round((360-view.yaw*deg%360)%360)%360)+'° · '+(view.pitch<0?'仰角 ':'俯角 ')+Math.round(Math.abs(view.pitch)*deg)+'° · 高さ ×'+view.exaggeration.toFixed(1)+(cloudProgress?' · '+cloudProgress:'');
  }
  function showCloudProgress(value) {
    if (cloudProgress===value) return;
    cloudProgress=value;
    if (dialog.open && context && view) scaleLabel();
  }
  const retry=get('retry'), graphicsInfo=get('graphics-info');
  function modelLabel() {
    get('model').textContent=context.label;
    retry.hidden=graphicsInfo.hidden=!graphics?.software;
    retry.disabled=!data;
  }
  function explainFailure(reason,retried=false) {
    const details={
      disabled:'現在、ブラウザーがWebGLを無効と報告しています。設定がオンでも続く場合は、作業を保存してブラウザーを再起動してください。',
      context:'ブラウザーがWebGLを開始できませんでした。',
      shader:'WebGLの描画プログラムを準備できませんでした。',
      draw:'WebGLで地図を描画できませんでした。',
      lost:'WebGLの描画が中断しました。'
    };
    graphicsInfo.textContent=(retried ? '再試行に失敗しました。CPU表示を続けます。' : '')+details[reason];
  }
  function startWebGL(retried=false) {
    return volumeGraphics(canvas,showCloudProgress,contextLost,reason=>explainFailure(reason,retried));
  }
  function contextLost(surface) {
    if (graphics?.canvas!==surface) return;
    graphics=null;
    showCloudProgress('');
    if (!dialog.open) return;
    graphics=canvasGraphics(canvas);
    explainFailure('lost');
    modelLabel();
    if (data) rebuild();
  }
  // Check once on startup or manual retry, never in the animation loop.
  // The previous CPU image stays on top until the first WebGL frame succeeds.
  function drawFirstFrame(candidate,previous) {
    graphics=candidate;
    try {
      rebuild();
      render();
      if (!candidate.ready()) throw new Error('WebGL frame failed');
    } catch {
      candidate.clear(true);
      candidate.dispose();
      graphics=previous ?? canvasGraphics(canvas);
      explainFailure('draw',Boolean(previous));
      rebuild();
      return;
    }
    if (previous) {
      previous.clear(true);
      canvas.focus({preventScroll:true});
    }
  }
  retry.onclick=()=>{
    if (!dialog.open || !data || !graphics?.software || retry.disabled) return;
    retry.disabled=true;
    const candidate=startWebGL(true);
    if (candidate) drawFirstFrame(candidate,graphics);
    modelLabel();
    mapStatus();
    if (graphics.software) graphicsInfo.scrollIntoView({block:'nearest'});
  };
  async function frame() {
    controller?.abort(); stopGround(); clockStart=Date.now(); updateSun();
    const start=time.value, hour=3600000;
    get('ft').textContent='FT'+Math.round((Date.parse(start)-Date.parse(context.run))/hour);
    const request=new AbortController();
    controller=request;
    data=grid=null;
    syncPlaceValues();
    windStrata.clear(); flow=null; windColors.setLines([]);
    graphics?.clear();
    readout(); legend(); refresh();
    message('風・気温・湿度の鉛直分布を読み込み中…');
    try {
      graphics??=startWebGL() ?? canvasGraphics(canvas);
      modelLabel();
      const interval=context.key==='msm' ? 3 : 6;
      const next=context.frames.find(({end})=>end>start && Date.parse(end)-Date.parse(start)<=interval*hour);
      const fields=await load(context.key,context.run,start,request.signal);
      if (request.signal.aborted) return;
      const later=next && await load(context.key,context.run,next.end,request.signal).catch(()=>null);
      if (request.signal.aborted) return;
      data={...fields,nextWind:later,windEnd:next?.end,windSeconds:later ? (Date.parse(next.end)-Date.parse(start))/1000 : undefined};
      setWindLayers(fields.levels);
      syncPlaceValues();
      showStyle();
      void prepareGroundPhase(); void prepareClouds();
      cameraChanged();
      if (graphics.software) rebuild();
      else drawFirstFrame(graphics);
      message('');
      modelLabel();
    } catch (error) {
      if (!request.signal.aborted) message(error.message || 'この時刻の3Dデータを取得できません。');
    }
  }
  time.onchange=frame;
  dialog.addEventListener('close',()=>{
    if (dialog.open) return;
    clearInterval(solarTimer); stopGround(); imagery.clear();
    controller?.abort(); locationRequest?.abort(); clearTimeout(settled);
    cancelAnimationFrame(animation); animation=0; pointers.clear(); grab=null;
    last=0; cameraReadoutPending=false;
    clearTimeout(recenterTimer); recenterTimer=0;
    data=grid=null; graphics?.clear(true); context=null;
    syncPlaceValues();
    flow=null; windColors.setLines([]);
    coastData.pause();
    for (const {overlay} of groundLines) overlay.hide();
    if (graphics?.software) graphics=null;
  });
  return { open(next) {
    context=next; city=cityPoint=null;
    setWindLayers([]);
    showStyle();
    get('model').textContent=next.label;
    get('init').dateTime=next.run;
    get('init').textContent=next.formatTime(next.run)+' JST';
    time.replaceChildren(...next.frames.map(f=>new Option(next.formatTime(f.end)+' JST',f.end)));
    time.selectedIndex=next.index;
    dialog.showModal();
    if (get('coast').checked) coastData.open(next.geometry.coast);
    home(); frame();
    if (get('prefectures').checked) void updatePrefectures();
    if (get('amedas').checked) void updateAmedas();
    clearInterval(solarTimer);
    solarTimer=setInterval(()=>{if (dialog.open && !document.hidden && get('solar').checked) {updateSun();refresh();}},5000);
  } };
}
