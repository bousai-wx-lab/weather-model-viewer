import { Protobuf, decodeGeometry, latitude, longitude, visibleTiles } from './basemap.js?v=volume-ground-2';
import { tileTemplate, tileValue } from './volume-buildings.js?v=volume-places';
import { clamp, earthRadius } from './volume-data.js?v=volume-horizon';
import { fetchTile, visitTiles } from './volume-ground.js?v=volume-horizon';

const decoder=new TextDecoder();
const cache=new Map();
const placeRank={country:0,state:1,city:2,town:3,village:4,suburb:5,quarter:6,neighbourhood:7,hamlet:7};
const interest={park:'park',garden:'park',national_park:'park',hospital:'medical',clinic:'medical',
  railway:'station',station:'station',airport:'station',peak:'peak',university:'place',museum:'place'};
const radians=Math.PI/180;

function tileNames(data,tile) {
  const result=[];
  for (const [tag,bytes] of new Protobuf(data).fields()) {
    if (tag!==3) continue;
    const fields=[...new Protobuf(bytes).fields()];
    const layer=decoder.decode(fields.find(([id])=>id===1)?.[1]);
    if (!['place','poi','mountain_peak','park'].includes(layer)) continue;
    const keys=fields.filter(([id])=>id===3).map(([,key])=>decoder.decode(key));
    const values=fields.filter(([id])=>id===4).map(([,value])=>tileValue(value));
    const extent=fields.find(([id])=>id===5)?.[1] ?? 4096;
    for (const [id,raw] of fields) {
      if (id!==2) continue;
      const feature=new Map(new Protobuf(raw).fields());
      if (feature.get(3)!==1 || !feature.has(2) || !feature.has(4)) continue;
      const tags=new Protobuf(feature.get(2)),props={};
      while (tags.position<tags.bytes.length) {
        const key=keys[tags.varint()],value=values[tags.varint()];
        if (['name','name:ja','name_ja','class','subclass','rank'].includes(key)) props[key]=value;
      }
      const name=props['name:ja'] || props.name_ja || props.name;
      if (typeof name!=='string' || !name.trim() || name.length>42) continue;
      const type=layer==='place' ? 'place' : layer==='park' ? 'park' : layer==='mountain_peak' ? 'peak' :
        interest[props.subclass] || interest[props.class];
      if (!type) continue;
      const rank=layer==='place' ? placeRank[props.class] ?? 7 : type==='peak' ? 7 : 8;
      decodeGeometry(feature.get(4),{moveTo(x,y){
        if (x<0 || y<0 || x>=extent || y>=extent) return;
        result.push({name,placeClass:props.class,point:[longitude(tile.x+x/extent,tile.count),latitude(tile.y+y/extent,tile.count)],
          type,rank,order:Number(props.rank)||10});
      }},extent,(x,y)=>[x,y]);
    }
  }
  return result;
}

// Match the globe, terrain height, field of view and camera used by WebGL.
// The tangent test also hides labels anchored on the far side of the Earth.
function projector(view,width,height,elevation) {
  const lat=view.lat*radians,sl=Math.sin(lat),cl=Math.cos(lat);
  const sy=Math.sin(view.yaw),cy=Math.cos(view.yaw),sp=Math.sin(view.pitch),cp=Math.cos(view.pitch);
  const distance=view.distance,focus=view.focusHeight*view.exaggeration/1000;
  const eye=[distance*cp*sy,-distance*cp*cy,earthRadius+focus+distance*sp];
  return point=>{
    const dlat=point[1]*radians-lat,dlon=(point[0]-view.lon)*radians,c=Math.cos(point[1]*radians);
    const drop=2*(Math.sin(dlat/2)**2+cl*c*Math.sin(dlon/2)**2);
    const normal=[c*Math.sin(dlon),Math.sin(dlat)+2*sl*c*Math.sin(dlon/2)**2,1-drop];
    const terrain=elevation(point)||0,r=earthRadius+terrain*view.exaggeration/1000;
    if (normal.reduce((sum,v,i)=>sum+v*eye[i],0)<r-.003) return null;
    const east=r*normal[0],north=r*normal[1],up=(terrain-view.focusHeight)*view.exaggeration/1000-r*drop;
    const right=cy*east+sy*north,ahead=-sy*east+cy*north;
    const depth=distance+ahead*cp-up*sp;
    if (depth<=view.near) return null;
    const x=width/2+right*(view.lens*.5)*height/depth,y=height/2-(ahead*sp+up*cp)*(view.lens*.5)*height/depth;
    if (x<4 || x>width-10 || y<10 || y>height-15) return null;
    const visible=()=>{
      const target=normal.map(v=>r*v);
      for (const f of [.16,.32,.48,.64,.76,.86,.93,.97]) {
        const ex=eye[0]+f*(target[0]-eye[0]),ny=eye[1]+f*(target[1]-eye[1]),uz=eye[2]+f*(target[2]-eye[2]);
        const eq=cl*uz-sl*ny;
        const lon=view.lon+Math.atan2(ex,eq)/radians,lat=Math.atan2(sl*uz+cl*ny,Math.hypot(ex,eq))/radians;
        if ((elevation([lon,lat])-10)*view.exaggeration/1000>Math.hypot(ex,ny,uz)-earthRadius) return false;
      }
      return true;
    };
    return {x,y,depth,visible};
  };
}

export function createPlaceLabels(host,toggle,geography,elevation,stationElevation) {
  let request,scene,currentView,names=[],base=[],stamp='',version=0;
  let stations=[],valueAt;
  const invalidate=()=>{version++;};
  function clear() {
    request?.abort(); request=null; scene=null; currentView=null; names=[];host.replaceChildren();invalidate();
  }
  function updated() {
    invalidate();
    if (currentView) draw(currentView);
  }
  function setStations(next) {
    stations=next;
    invalidate();
  }
  function setValues(sample) {
    if (valueAt===sample) return;
    valueAt=sample;
    invalidate();
  }
  async function load(target) {
    clear();scene=target;
    if (!toggle.checked) return;
    const next=new AbortController(),signal=next.signal;
    request=next;
    if (!base.length) geography().then(data=>{
      if (!data || signal.aborted) return;
      base=(data.cities??[]).map(([name,lon,lat,,population])=>({name,point:[lon,lat],type:'place',
        rank:population>=2000000 ? 1 : population>=300000 ? 2 : 3,order:1/Math.max(1,population)}));
      for (const [name,lon,lat] of data.mountains??[]) base.push({name,point:[lon,lat],type:'peak',rank:7,order:10});
      updated();
    });
    try {
      const template=await tileTemplate(signal);
      const tiles=new Map();
      for (const {map} of target.bands.slice(0,2)) {
        const zoom=clamp(Math.floor(map.zoom-Math.log2(map.width/768)),3,14);
        for (const tile of visibleTiles(map,zoom).slice(0,20)) tiles.set(tile.key,tile);
      }
      await visitTiles([...tiles.values()],signal,async tile=>{
        let labels=cache.get(tile.key);
        if (!labels) {
          const response=await fetchTile(template.replace('{z}/{x}/{y}',tile.key),signal);
          const buffer=await response.arrayBuffer();
          if (signal.aborted || buffer.byteLength>4000000) return;
          labels=tileNames(new Uint8Array(buffer),tile);
          if (cache.size>=96) cache.delete(cache.keys().next().value);
          cache.set(tile.key,labels);
        }
        if (!signal.aborted) {names.push(...labels); invalidate();}
      });
      if (!signal.aborted) updated();
    } catch { /* Bundled regional names remain available offline. */ }
  }
  function draw(view) {
    currentView=view;
    if (!scene) return;
    const width=host.clientWidth,height=host.clientHeight;
    const key=[version,width,height,view.lat,view.lon,view.radius,view.yaw,view.pitch,view.exaggeration,view.focusHeight,view.lens,view.distance].join('/');
    if (key===stamp) return;
    stamp=key;
    const project=projector(view,width,height,elevation);
    const candidates=[];
    for (const label of toggle.checked ? [...base,...names] : []) {
      if (label.placeClass==='country' && view.radius<500) continue;
      const p=project(label.point);
      if (!p) continue;
      const kmPerPixel=p.depth/((view.lens*.5)*height);
      const limit=[Infinity,35,10,2,.65,.25,.12,.065,.018][label.rank];
      if (kmPerPixel>limit) continue;
      candidates.push({...label,...p});
    }
    if (stations.length && view.radius<=160) {
      const projectStation=projector(view,width,height,stationElevation);
      for (const {name,point} of stations) {
        const p=projectStation(point);
        if (p && p.depth<=.35*(view.lens*.5)*height) {
          candidates.push({name,point,type:'amedas',rank:2,order:-1,...p});
        }
      }
    }
    candidates.sort((a,b)=>a.rank-b.rank || a.order-b.order || a.depth-b.depth || a.name.localeCompare(b.name));
    const boxes=[],seen=new Set(),fragment=document.createDocumentFragment();
    const budget=Math.max(5,Math.min(26,Math.round(width*height/38000)));
    for (const c of candidates) {
      if (seen.has(c.name)) continue;
      const size=c.rank<=2 ? 15 : c.rank<=5 ? 13 : 12;
      const span=(text,px)=>Array.from(text).reduce((n,ch)=>n+px*(ch.charCodeAt(0)<256 ? .62 : 1),0);
      const value=valueAt?.(c.point);
      // When labelled with a forecast, the marker sits in the 10 px gap
      // between the 18 px name and 16 px value. Both lines share its x axis.
      const x=value ? c.x : Math.round(c.x+(c.type==='amedas' ? 6 : 0));
      const top=value ? c.y-23 : Math.round(c.y-9);
      const nameWidth=span(c.name,size);
      const widthPx=value ? Math.max(nameWidth,span(value,12))+5 : nameWidth+7;
      const left=value ? x-widthPx/2 : x, right=left+widthPx, bottom=top+(value ? 44 : 18);
      if (value && (left<4 || top<0 || bottom>height)) continue;
      if (right>width-4 || boxes.some(([l,t,r,b])=>
        left<r+28 && right>l-28 && top<b+15 && bottom>t-15)) continue;
      if (!c.visible()) continue;
      const el=document.createElement('span');
      el.className=c.type+(value ? ' with-value' : '');el.textContent=c.name;el.style.fontSize=size+'px';
      if (value) {
        const line=document.createElement('small');
        line.textContent=value;
        el.append(line);
      }
      el.style.transform='translate('+x+'px,'+top+'px)'+(value ? ' translateX(-50%)' : '');
      fragment.append(el);boxes.push([left,top,right,bottom]);seen.add(c.name);
      if (boxes.length===budget) break;
    }
    host.replaceChildren(fragment);
  }
  return {load,draw,clear,invalidate,setStations,setValues};
}
