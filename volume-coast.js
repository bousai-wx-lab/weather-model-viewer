import { latitude, longitude, readCoastTile, xIndex, yIndex } from './basemap.js?v=3d-japan-coast';
import { cameraPosition, groundIntersection, KM_LAT, kmLongitude } from './volume-data.js?v=camera-height';

const tileLimit=48, cacheLimit=160, requestsInFlight=6;
const tolerance=1e-7;
const seaLevel=()=>0;
const within=(bounds,[x,y])=>x>=bounds.west-tolerance && x<=bounds.east+tolerance &&
  y>=bounds.south-tolerance && y<=bounds.north+tolerance;
const close=(a,b)=>Math.abs(a[0]-b[0])<tolerance && Math.abs(a[1]-b[1])<tolerance;
const edgeOf=(b,p)=>['west','east','south','north'].find((key,i)=>Math.abs(b[key]-p[i<2 ? 0 : 1])<tolerance);
const sharedEdge=(b,a,c)=>['west','east','south','north'].find((key,i)=>{
  const axis=i<2 ? 0 : 1;
  return Math.abs(b[key]-a[axis])<tolerance && Math.abs(b[key]-c[axis])<tolerance;
});
const ringKey=line=>[...line[0],line.length].join('/');

function lineBounds(line) {
  const bounds={west:Infinity,east:-Infinity,south:Infinity,north:-Infinity};
  for (const [x,y] of line) {
    bounds.west=Math.min(bounds.west,x); bounds.east=Math.max(bounds.east,x);
    bounds.south=Math.min(bounds.south,y); bounds.north=Math.max(bounds.north,y);
  }
  return bounds;
}

const overlap=(a,b)=>a.west<=b.east && a.east>=b.west && a.south<=b.north && a.north>=b.south;

export function japanCoast(global,asset) {
  const replace=new Set(asset.replaces.map(key=>key.join('/')));
  const outside=global.filter(line=>!replace.has(ringKey(line)));
  if (outside.length+replace.size!==global.length || !asset.lines.length ||
      !Number.isSafeInteger(asset.coordinate_scale) || asset.coordinate_scale<=0)
    throw new Error('日本の海岸線データが広域地図と一致しません');
  const scale=asset.coordinate_scale;
  const decoded=asset.lines.map(packed=>{
    const line=[];
    let lon=0,lat=0;
    if (packed.length<4 || packed.length%2) throw new Error('日本の海岸線データの形式が異なります');
    for (let i=0;i<packed.length;i+=2) {
      lon+=packed[i]; lat+=packed[i+1];
      if (!Number.isSafeInteger(lon) || !Number.isSafeInteger(lat)) throw new Error('海岸線の座標が無効です');
      line.push([lon/scale,lat/scale]);
    }
    return line;
  });
  return {lines:[...outside,...decoded],local:decoded.map(line=>({line,bounds:lineBounds(line)})),outside};
}

// The same sea-level sphere and lens are used for tile selection and line projection.
function footprint(view,width,height) {
  const {point,altitude}=cameraPosition(view);
  const depth=altitude*view.exaggeration/1000;
  if (depth>64 || width<1 || height<1) return null;
  const aspect=width/height, scale=1/view.lens;
  const xPad=(width+32)/height*scale;
  const yPad=(1+32/height)*scale;
  const kx=kmLongitude(point[1]);
  const points=[];
  let full=true;
  for (const y of [yPad,yPad*.5,0,-yPad*.5,-yPad]) {
    for (const x of [-xPad,-aspect*scale*.5,0,aspect*scale*.5,xPad]) {
      const p=groundIntersection(view,x,y,seaLevel);
      if (p && Math.hypot((p[0]-point[0])*kx,(p[1]-point[1])*KM_LAT)<84) points.push(p);
      else full=false;
    }
  }
  if (points.length<3) return null;
  return {bounds:lineBounds(points),full};
}

function gridBounds(z,x0,x1,y0,y1) {
  const n=2**z;
  return {west:longitude(x0,n),east:longitude(x1+1,n),
    south:latitude(y1+1,n),north:latitude(y0,n)};
}

export function coastPlan(visible,local) {
  if (!visible || !local.some(({bounds})=>overlap(bounds,visible.bounds))) return null;
  const {west,east,north,south}=visible.bounds;
  // A viewport may cross the world's seam. Japan lies well inside this window.
  if (west<120 || east>156 || south<18 || north>48) return null;
  for (const z of [16,15,14,13,12,11]) {
    const count=2**z;
    const x0=Math.floor(xIndex(west,count)), x1=Math.floor(xIndex(east,count));
    const y0=Math.floor(yIndex(north,count)), y1=Math.floor(yIndex(south,count));
    if ((x1-x0+1)*(y1-y0+1)>tileLimit) continue;
    const tiles=[];
    for (let y=y0;y<=y1;y++) for (let x=x0;x<=x1;x++) {
      tiles.push({z,x,y,count,key:z+'/'+x+'/'+y,bounds:gridBounds(z,x,x,y,y)});
    }
    return {key:[z,x0,x1,y0,y1].join('/'),tiles,bounds:gridBounds(z,x0,x1,y0,y1)};
  }
  return null;
}

function along(a,b,f) {
  if (f===0) return a;
  if (f===1) return b;
  return [a[0]+f*(b[0]-a[0]),a[1]+f*(b[1]-a[1])];
}

function clipInterval(a,b,bounds) {
  let start=0,end=1;
  for (const [axis,min,max] of [[0,bounds.west,bounds.east],[1,bounds.south,bounds.north]]) {
    const delta=b[axis]-a[axis];
    if (!delta) {
      if (a[axis]<min || a[axis]>max) return null;
      continue;
    }
    const near=(min-a[axis])/delta, far=(max-a[axis])/delta;
    start=Math.max(start,Math.min(near,far));
    end=Math.min(end,Math.max(near,far));
    if (end<=start) return null;
  }
  return [start,end];
}

function append(lines,a,b) {
  if (close(a,b)) return;
  const tail=lines.at(-1);
  if (tail && close(tail.at(-1),a)) tail.push(b);
  else lines.push([a,b]);
}

// Own each edge once at nominal tile bounds. Sea polygons (mid zoom) can
// also have artificial tile edges, which are excluded before stitching.
export function clipCoastTile(lines,tile) {
  const {bounds,z}=tile, clipped=[];
  const seam=new Set();
  for (const line of lines) for (let i=1;i<line.length;i++) {
    const a=line[i-1],b=line[i];
    const interval=clipInterval(a,b,bounds);
    if (!interval) continue;
    const start=along(a,b,interval[0]), end=along(a,b,interval[1]);
    if (sharedEdge(bounds,start,end)) {
      if (z<14) continue;
      const key=[start.join('/'),end.join('/')].sort().join(':');
      if (seam.has(key)) continue;
      seam.add(key);
    }
    append(clipped,start,end);
  }
  return clipped;
}

function distinctEdges(lines,bounds) {
  const bySide={west:[],east:[],south:[],north:[]};
  for (const line of lines) for (const point of [line[0],line.at(-1)]) {
    const edge=edgeOf(bounds,point);
    if (edge) bySide[edge].push(point);
  }
  // A line can reach an edge from two adjacent tiles. At a true exit only
  // one endpoint is left after pairs from the interior are removed.
  for (const [key,points] of Object.entries(bySide)) {
    const axis=key==='west' || key==='east' ? 1 : 0;
    points.sort((a,b)=>a[axis]-b[axis]);
    const ends=[];
    for (const p of points) {
      if (ends.length && close(ends.at(-1),p)) ends.pop();
      else ends.push(p);
    }
    bySide[key]=ends;
  }
  return bySide;
}

function joinEdges(coarse,fine,bounds) {
  const prior=distinctEdges(coarse,bounds), next=distinctEdges(fine,bounds);
  const joins=[];
  for (const [edge,starts] of Object.entries(prior)) {
    const ends=next[edge];
    if (starts.length!==ends.length) return null;
    for (const [i,start] of starts.entries()) {
      const end=ends[i];
      if (Math.hypot(start[0]-end[0],start[1]-end[1])>.005) return null;
      if (!close(start,end)) joins.push([start,end]);
    }
  }
  return joins;
}

function joinTileEdges(detail,bounds,zoom) {
  const n=2**zoom, seams=new Map();
  for (const line of detail) for (const [point,inside] of [[line[0],line[1]],[line.at(-1),line.at(-2)]]) {
    if (edgeOf(bounds,point)) continue;
    const [lon,lat]=point;
    const cx=xIndex(lon,n),cy=yIndex(lat,n);
    for (const [axis,number,inner] of [[0,cx,xIndex(inside[0],n)],[1,cy,yIndex(inside[1],n)]]) {
      if (Math.abs(number-Math.round(number))>1e-6 || Math.abs(inner-number)<1e-6) continue;
      const key=axis+'/'+Math.round(number);
      if (!seams.has(key)) seams.set(key,[[],[]]);
      seams.get(key)[inner<number ? 0 : 1].push(point);
    }
  }
  const joins=[],limit=360/n/4096*4;
  for (const [left,right] of seams.values()) {
    for (const p of left) {
      let shortest=limit, index=-1;
      for (const [i,q] of right.entries()) {
        const distance=Math.hypot(p[0]-q[0],p[1]-q[1]);
        if (distance<shortest) { shortest=distance; index=i; }
      }
      if (index<0) continue;
      const [q]=right.splice(index,1);
      if (!close(p,q)) joins.push([p,q]);
    }
  }
  return joins;
}

function coastCoverage(coarse,detail) {
  const radius=.008;
  const key=(x,y)=>x+'/'+y, cell=value=>Math.floor(value/radius);
  const index=new Map();
  for (const line of detail) for (let i=1;i<line.length;i++) {
    const a=line[i-1],b=line[i];
    for (let x=cell(Math.min(a[0],b[0]));x<=cell(Math.max(a[0],b[0]));x++) {
      for (let y=cell(Math.min(a[1],b[1]));y<=cell(Math.max(a[1],b[1]));y++) {
        const slot=key(x,y);
        if (!index.has(slot)) index.set(slot,[]);
        index.get(slot).push([a,b]);
      }
    }
  }
  function hasShore([lon,lat]) {
    for (let x=cell(lon)-1;x<=cell(lon)+1;x++) for (let y=cell(lat)-1;y<=cell(lat)+1;y++) {
      for (const [a,b] of index.get(key(x,y)) ?? []) {
        const dx=b[0]-a[0],dy=b[1]-a[1];
        const f=Math.max(0,Math.min(1,((lon-a[0])*dx+(lat-a[1])*dy)/(dx*dx+dy*dy)));
        if (Math.hypot(lon-a[0]-f*dx,lat-a[1]-f*dy)<=radius) return true;
      }
    }
    return false;
  }
  const replaced=[],retained=[];
  for (const line of coarse) {
    const matches=line.map(hasShore);
    if (matches.every(Boolean)) replaced.push(line);
    else {
      const bounds=lineBounds(line);
      // Some offshore rocks have a sea-area outline without a separate
      // detailed coastline feature. Keep these isolated outlines.
      if (matches.some(Boolean) || Math.hypot(bounds.east-bounds.west,bounds.north-bounds.south)>.007) return null;
      retained.push(line);
    }
  }
  return {replaced,retained};
}

export function replaceCoastPatch(base,bounds,tileLines,zoom) {
  const inside=[],outside=[];
  for (const feature of base.local) {
    if (!overlap(bounds,feature.bounds)) {
      outside.push(feature.line);
      continue;
    }
    for (let i=1;i<feature.line.length;i++) {
      const a=feature.line[i-1],b=feature.line[i], interval=clipInterval(a,b,bounds);
      if (!interval) { append(outside,a,b); continue; }
      const start=along(a,b,interval[0]),end=along(a,b,interval[1]);
      append(outside,a,start);
      append(inside,start,end);
      append(outside,end,b);
    }
  }
  const edges=new Set(), detail=[];
  for (const lines of tileLines) for (const line of lines) for (let i=1;i<line.length;i++) {
    const a=line[i-1],b=line[i];
    const key=[a.map(n=>n.toFixed(6)).join('/'),b.map(n=>n.toFixed(6)).join('/')].sort().join(':');
    if (edges.has(key)) continue;
    edges.add(key);
    append(detail,a,b);
  }
  if (zoom) detail.push(...joinTileEdges(detail,bounds,zoom));
  if (!detail.length) return null;
  const coverage=coastCoverage(inside,detail);
  if (!coverage) return null;
  const joins=joinEdges(coverage.replaced,detail,bounds);
  return {bounds,joined:joins!==null,lines:[...base.outside,...outside,...coverage.retained,...detail,...(joins ?? [])]};
}

export function createVolumeCoast(redraw,fetchTile=readCoastTile) {
  const cache=new Map();
  let base, global, assetRequest, active, wanted, pending=0;
  let cameraKey,visible;
  function visibleFrom(view,width,height) {
    const key=[width,height,view.lon,view.lat,view.distance,view.focusHeight,view.pitch,view.yaw,view.lens,view.exaggeration].join('/');
    if (key!==cameraKey) {
      cameraKey=key;
      visible=footprint(view,width,height);
    }
    return visible;
  }

  function pump() {
    if (!wanted) return;
    for (const tile of wanted.tiles) {
      if (pending>=requestsInFlight) break;
      if (cache.has(tile.key)) continue;
      pending++;
      cache.set(tile.key,{loading:true});
      Promise.resolve().then(()=>fetchTile(tile)).then(lines=>{
        // Ocean/land tiles that exist can legitimately contain no shore.
        cache.set(tile.key,lines===null ? {failedAt:Date.now()} : {lines:clipCoastTile(lines,tile)});
      }).catch(()=>{
        cache.set(tile.key,{failedAt:Date.now()});
      }).finally(()=>{
        pending--;
        prune();
        finish();
        pump();
      });
    }
  }

  function prune() {
    if (cache.size<=cacheLimit) return;
    const pinned=new Set(wanted?.tiles.map(tile=>tile.key));
    for (const [key,entry] of cache) {
      if (cache.size<=cacheLimit) break;
      if (!entry.loading && !pinned.has(key)) cache.delete(key);
    }
  }

  function finish() {
    if (!wanted || active?.key===wanted.key || wanted.done) return;
    const tiles=wanted.tiles.map(tile=>cache.get(tile.key)?.lines);
    if (!tiles.every(Boolean)) return;
    wanted.done=true;
    const patch=replaceCoastPatch(base,wanted.bounds,tiles,wanted.tiles[0].z);
    if (patch) {
      active={...patch,key:wanted.key};
      redraw();
    }
  }

  return {
    open(lines) {
      if (global!==lines) { global=lines; base=active=wanted=null; }
      if (base || assetRequest) return;
      assetRequest=fetch('./3d-japan-coast.json?v=gsi-sea-z8-v1',{signal:AbortSignal.timeout(12000)})
        .then(response=>{
          if (!response.ok) throw new Error('海岸線を取得できません');
          return response.json();
        }).then(asset=>{
          base=japanCoast(global,asset);
          redraw();
        }).catch(()=>{}).finally(()=>{assetRequest=null;});
    },
    update(view,width,height) {
      if (!base) return;
      const plan=coastPlan(visibleFrom(view,width,height),base.local);
      if (!plan) { wanted=null; return; }
      if (wanted?.key!==plan.key) wanted=plan;
      for (const tile of wanted.tiles) {
        const entry=cache.get(tile.key);
        if (entry?.failedAt && Date.now()-entry.failedAt>8000) cache.delete(tile.key);
      }
      finish();
      pump();
    },
    lines(view,width,height) {
      if (!base) return global;
      if (!active) return base.lines;
      const area=visibleFrom(view,width,height);
      if (!area || !overlap(area.bounds,active.bounds)) return base.lines;
      const {west,east,south,north}=area.bounds;
      const covered=area.full && within(active.bounds,[west,south]) && within(active.bounds,[east,north]);
      return active.joined || covered ? active.lines : base.lines;
    },
    pause() { wanted=null; },
  };
}
