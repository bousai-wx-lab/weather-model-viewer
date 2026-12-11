import { RASTER_ROOT, RASTER_STYLES, visibleTiles, drawRasterTile, xIndex, yIndex } from './basemap.js?v=volume-ground-2';
import { drawContour, pressureFeatures } from './overlays.js?v=contour-settings';
import { clamp, KM_LAT } from './volume-data.js?v=volume-ground-2';

export function groundMap(grid,size) {
  const width=(grid.nx-1)*grid.step, height=(grid.ny-1)*grid.step;
  const pixel=([lon,lat])=>[(.5+(lon-grid.lon)*grid.kx/width)*size,(.5-(lat-grid.lat)*KM_LAT/height)*size];
  const coordinates=([x,y])=>[grid.lon+(x/size-.5)*width/grid.kx, grid.lat+(.5-y/size)*height/KM_LAT];
  return {width:size,height:size,ratio:1,pixel,coordinates,zoom:Math.log2(360*size*grid.kx/width/256)};
}

// Stop scheduling work as soon as a scene is superseded.
export async function visitTiles(tiles,signal,visit,concurrency=4) {
  let cursor=0;
  async function next() {
    while (!signal.aborted && cursor<tiles.length) {
      const tile=tiles[cursor++];
      try { await visit(tile); } catch { /* Gaps keep the underlying map. */ }
    }
  }
  await Promise.all(Array.from({length:Math.min(tiles.length,concurrency)},next));
}
export async function fetchTile(url,signal) {
  const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',
    signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
  if (!response.ok) throw new Error('タイル未提供');
  return response;
}

// Keep original decoded tiles, so repeated camera moves never resample a
// resampled image. A 128-tile cache holds at most 32 MiB of RGBA pixels.
export function createGroundImagery() {
  const cache=new Map();
  function find(key) {
    const entry=cache.get(key);
    if (entry) { cache.delete(key); cache.set(key,entry); }
    return entry;
  }
  function clear() {
    for (const {image} of cache.values()) image.close();
    cache.clear();
  }
  async function paint(map,style,ctx,signal,changed) {
    let source=RASTER_STYLES[style];
    if (!source) return false;
    if (style==='terrain' && map.zoom<4) source=RASTER_STYLES.shade;
    const z=clamp(Math.floor(map.zoom),source.min,source.max);
    const tiles=visibleTiles(map,z);
    const prefix=source.path+'/';
    const details=new Map();
    // A sharp tile fetched for the previous near field can still cover part
    // of the current mid-distance field. Keep those details over coarser data.
    for (const [key,entry] of cache) {
      const tile=entry.source;
      if (!key.startsWith(prefix) || tile.z<=z || tile.z>z+3) continue;
      const scale=2**(tile.z-z);
      const parent=z+'/'+Math.floor(tile.x/scale)+'/'+Math.floor(tile.y/scale);
      if (!details.has(parent)) details.set(parent,[]);
      details.get(parent).push(key);
    }
    function drawDetails(tile) {
      const keys=details.get(tile.key) ?? [];
      let drawn=false;
      for (const key of keys) {
        const entry=find(key);
        if (entry) { drawRasterTile(ctx,map,{...entry.source,...entry}); drawn=true; }
      }
      return drawn;
    }
    let received=false;
    const missing=[];
    for (const tile of tiles) {
      const exact=find(prefix+tile.key);
      if (exact) {
        drawRasterTile(ctx,map,{...tile,...exact});
        received=true;
      } else {
        missing.push(tile);
        for (let parentZoom=z-1;parentZoom>=source.min;parentZoom--) {
          const scale=2**(z-parentZoom);
          const parent=find(prefix+parentZoom+'/'+Math.floor(tile.x/scale)+'/'+Math.floor(tile.y/scale));
          if (parent) { drawRasterTile(ctx,map,{...tile,...parent}); received=true; break; }
        }
      }
      if (details.has(tile.key)) {
        details.get(tile.key).sort((a,b)=>cache.get(a).source.z-cache.get(b).source.z);
        if (drawDetails(tile)) received=true;
      }
    }
    await visitTiles(missing,signal,async tile=>{
      const key=prefix+tile.key;
      let entry=find(key);
      if (!entry) {
        const response=await fetchTile(RASTER_ROOT+key+'.'+source.format,signal);
        const image=await createImageBitmap(await response.blob());
        if (signal.aborted || image.width!==256 || image.height!==256) { image.close(); return; }
        entry=find(key);
        if (entry) image.close();
        else {
          entry={image,source:tile};
          cache.set(key,entry);
          if (cache.size>128) {
            const oldest=cache.keys().next().value;
            cache.get(oldest).image.close(); cache.delete(oldest);
          }
        }
      }
      drawRasterTile(ctx,map,{...tile,...entry});
      drawDetails(tile);
      received=true;
      changed();
    });
    return received;
  }
  return {paint,clear};
}

export async function loadElevation(map,signal) {
  const z=clamp(Math.round(map.zoom-Math.log2(map.width/360)),1,14), count=2**z;
  const images=new Map();
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=256;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  await visitTiles(visibleTiles(map,z),signal,async tile=>{
    const response=await fetchTile(RASTER_ROOT+'dem_png/'+tile.key+'.png',signal);
    const image=await createImageBitmap(await response.blob(),{colorSpaceConversion:'none',premultiplyAlpha:'none'});
    try {
      if (signal.aborted || image.width!==256 || image.height!==256) return;
      ctx.clearRect(0,0,256,256); ctx.drawImage(image,0,0);
      images.set(tile.y*count+tile.x,ctx.getImageData(0,0,256,256).data);
    } finally { image.close(); }
  });
  if (!images.size) return null;
  function pixel(x,y) {
    if (x<0 || y<0 || x>=count*256 || y>=count*256) return NaN;
    const data=images.get(Math.floor(y/256)*count+Math.floor(x/256));
    if (!data) return NaN;
    const i=((y%256)*256+x%256)*4;
    const n=data[i]*65536+data[i+1]*256+data[i+2];
    return !data[i+3] || n===8388608 ? NaN : (n>8388608?n-16777216:n)*.01;
  }
  return ([lon,lat])=>{
    const x=xIndex(lon,count)*256-.5, y=yIndex(lat,count)*256-.5;
    const i=Math.floor(x), j=Math.floor(y), fx=x-i, fy=y-j;
    let sum=0,total=0;
    for (const [dx,dy,w] of [[0,0,(1-fx)*(1-fy)],[1,0,fx*(1-fy)],[0,1,(1-fx)*fy],[1,1,fx*fy]]) {
      const h=pixel(i+dx,j+dy);
      if (Number.isFinite(h)) {sum+=w*h;total+=w;}
    }
    return total ? sum/total : NaN;
  };
}

const pressureCache=new WeakMap();

export function prefectureOverlay(map, boundaries) {
  const image=document.createElement('canvas');
  image.width=map.width; image.height=map.height;
  const ctx=image.getContext('2d');
  ctx.beginPath();
  for (const line of boundaries) {
    line.forEach((point,index)=>{
      const [x,y]=map.pixel(point);
      if (index===0) ctx.moveTo(x,y);
      else ctx.lineTo(x,y);
    });
  }
  ctx.lineJoin='round';
  ctx.lineCap='round';
  const width=Math.max(1.4,map.width/1024);
  ctx.lineWidth=width*2.5; ctx.strokeStyle='#18252e'; ctx.stroke();
  ctx.lineWidth=width; ctx.strokeStyle='#d5e7ec'; ctx.stroke();
  return image;
}

export function pressureOverlay(map,fields,interval,color) {
  let cached=pressureCache.get(fields);
  if (!cached || cached.interval!==interval) {
    const packed=Int16Array.from(fields.ground.pressure_msl,p=>Number.isFinite(p) ? Math.round(p*10) : -32768);
    cached={interval,bands:pressureFeatures(fields.surfaceGrid,packed,interval).bands};
    pressureCache.set(fields,cached);
  }
  const overlay=document.createElement('canvas');
  overlay.width=map.width; overlay.height=map.height;
  const ctx=overlay.getContext('2d');
  const [west,north]=map.coordinates([0,0]), [east,south]=map.coordinates([map.width,map.height]);
  const labels=[];
  ctx.lineJoin='round';
  for (const [level,paths] of cached.bands) {
    ctx.beginPath();
    for (const {points,closed} of paths) {
      if (points.every(p=>p[0]<west) || points.every(p=>p[0]>east) ||
          points.every(p=>p[1]<south) || points.every(p=>p[1]>north)) continue;
      const pixels=points.map(map.pixel);
      drawContour(ctx,pixels,closed);
      const anchor=pixels.find(([x,y])=>x>40 && x<map.width-40 && y>40 && y<map.height-40);
      if (anchor && labels.every(l=>Math.hypot(l[0]-anchor[0],l[1]-anchor[1])>110)) labels.push([...anchor,level/10]);
    }
    const major=level%200===0;
    ctx.lineCap='round';
    ctx.strokeStyle='#172330'; ctx.lineWidth=major ? 12 : 9; ctx.stroke();
    ctx.strokeStyle=color ?? (major ? '#ffe5aa' : '#f9fbff'); ctx.lineWidth=major ? 7 : 5; ctx.stroke();
  }
  ctx.font='bold 23px sans-serif'; ctx.lineWidth=4; ctx.strokeStyle='#17222c'; ctx.fillStyle=color ?? '#fff';
  for (const [x,y,level] of labels) { ctx.strokeText(String(level),x,y); ctx.fillText(String(level),x,y); }
  return overlay;
}
