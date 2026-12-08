import { RASTER_ROOT, RASTER_STYLES, visibleTiles, drawRasterTile, xIndex, yIndex } from './basemap.js?v=volume-ground-2';
import { drawContour, pressureFeatures } from './overlays.js?v=volume-horizon';
import { clamp, KM_LAT } from './volume-data.js?v=volume-ground-2';

export function groundMap(grid,size) {
  const width=(grid.nx-1)*grid.step, height=(grid.ny-1)*grid.step;
  const pixel=([lon,lat])=>[(.5+(lon-grid.lon)*grid.kx/width)*size,(.5-(lat-grid.lat)*KM_LAT/height)*size];
  const coordinates=([x,y])=>[grid.lon+(x/size-.5)*width/grid.kx, grid.lat+(.5-y/size)*height/KM_LAT];
  return {width:size,height:size,ratio:1,pixel,coordinates,zoom:Math.log2(360*size*grid.kx/width/256)};
}

// Each scene owns its requests. HTTP caching reuses identical tiles across
// pans and forecast times; an obsolete scene cannot paint over a newer one.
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

export async function paintImagery(map,style,ctx,signal,changed) {
  if (!RASTER_STYLES[style]) return;
  let source=RASTER_STYLES[style];
  // At world scale relief tiles begin well above the required zoom.
  if (style==='terrain' && map.zoom<4) source=RASTER_STYLES.shade;
  const tiles=visibleTiles(map,clamp(Math.floor(map.zoom),source.min,source.max));
  await visitTiles(tiles,signal,async tile=>{
    const response=await fetchTile(RASTER_ROOT+source.path+'/'+tile.key+'.'+source.format,signal);
    const image=await createImageBitmap(await response.blob());
    try {
      if (signal.aborted || image.width!==256 || image.height!==256) return;
      drawRasterTile(ctx,map,{...tile,source:tile,image});
      changed();
    } finally { image.close(); }
  });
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
export function pressureOverlay(map,fields) {
  let bands=pressureCache.get(fields);
  if (!bands) {
    const packed=Int16Array.from(fields.ground.pressure_msl,p=>Number.isFinite(p) ? Math.round(p*10) : -32768);
    bands=pressureFeatures(fields.surfaceGrid,packed).bands;
    pressureCache.set(fields,bands);
  }
  const overlay=document.createElement('canvas');
  overlay.width=map.width; overlay.height=map.height;
  const ctx=overlay.getContext('2d');
  const [west,north]=map.coordinates([0,0]), [east,south]=map.coordinates([map.width,map.height]);
  const labels=[];
  ctx.lineJoin='round';
  for (const [level,paths] of bands) {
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
    ctx.strokeStyle=major ? '#ffe5aa' : '#f9fbff'; ctx.lineWidth=major ? 7 : 5; ctx.stroke();
  }
  ctx.font='bold 23px sans-serif'; ctx.lineWidth=4; ctx.strokeStyle='#17222c'; ctx.fillStyle='#fff';
  for (const [x,y,level] of labels) { ctx.strokeText(String(level),x,y); ctx.fillText(String(level),x,y); }
  return overlay;
}
