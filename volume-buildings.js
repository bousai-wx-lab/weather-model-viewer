import { Protobuf, decodeGeometry, latitude, longitude, visibleTiles } from './basemap.js?v=volume-ground-2';
import { fetchTile,visitTiles } from './volume-ground.js?v=volume-ground-2';
import { KM_LAT } from './volume-data.js?v=volume-ground-2';

const host='https://tiles.openfreemap.org';
let template;
export async function tileTemplate(signal) {
  if (template) return template;
  const json=await (await fetchTile(host+'/planet',signal)).json();
  const url=json.tiles?.[0];
  if (typeof url!=='string' || !url.startsWith(host+'/planet/') || !url.endsWith('/{z}/{x}/{y}.pbf')) throw new Error('建物タイル未取得');
  return template=url;
}
const decoder=new TextDecoder();
export function tileValue(bytes) {
  for (const [type,val] of new Protobuf(bytes).fields()) {
    if (type===1) return decoder.decode(val);
    if (type===2 || type===3) {
      const data=new DataView(val.buffer,val.byteOffset,val.byteLength);
      return type===2 ? data.getFloat32(0,true) : data.getFloat64(0,true);
    }
    if (type===4 || type===5 || type===7) return val;
    if (type===6) return val%2 ? -(val+1)/2 : val/2;
  }
}
function footprints(buffer,tile,grid) {
  const features=[];
  for (const [tag,layer] of new Protobuf(buffer).fields()) {
    if (tag!==3) continue;
    const fields=[...new Protobuf(layer).fields()];
    if (decoder.decode(fields.find(([tag])=>tag===1)?.[1])!=='building') continue;
    const keys=fields.filter(([tag])=>tag===3).map(([,s])=>decoder.decode(s));
    const values=fields.filter(([tag])=>tag===4).map(([,s])=>tileValue(s));
    const extent=fields.find(([tag])=>tag===5)?.[1] ?? 4096;
    const project=(x,y)=>[(longitude(tile.x+x/extent,tile.count)-grid.lon)*grid.kx,
      (latitude(tile.y+y/extent,tile.count)-grid.lat)*KM_LAT];
    for (const [tag,bytes] of fields) {
      if (tag!==2) continue;
      const f=new Map(new Protobuf(bytes).fields());
      if (f.get(3)!==3 || !f.has(2) || !f.has(4)) continue;
      const tags=new Protobuf(f.get(2)), prop={};
      while (tags.position<tags.bytes.length) {
        const key=keys[tags.varint()], value=values[tags.varint()];
        if (['render_height','render_min_height','hide_3d'].includes(key)) prop[key]=value;
      }
      if (!(prop.render_height>0 && prop.render_height<1200) || prop.hide_3d) continue;
      const rings=[];
      decodeGeometry(f.get(4),{moveTo:(x,y)=>rings.push([[x,y]]),
        lineTo:(x,y)=>rings.at(-1).push([x,y]),closePath(){}},extent,(x,y)=>[x,y]);
      // A tile feature may group thousands of separate footprints by height.
      // MVT exteriors wind clockwise in tile coordinates; holes follow their exterior.
      const polygons=[];
      for (const ring of rings) {
        if (ring.length<3) continue;
        const area=ring.reduce((sum,a,i)=>{
          const b=ring[(i+1)%ring.length];
          return sum+a[0]*b[1]-b[0]*a[1];
        },0);
        if (area>0) polygons.push([ring]);
        else if (area<0 && polygons.length) polygons.at(-1).push(ring);
      }
      for (const polygon of polygons) {
        const ring=polygon[0];
        const cx=ring.reduce((a,p)=>a+p[0],0)/ring.length, cy=ring.reduce((a,p)=>a+p[1],0)/ring.length;
        if (cx<0 || cy<0 || cx>=extent || cy>=extent) continue;
        const [x,y]=project(cx,cy);
        if (Math.abs(x)>grid.step*(grid.nx-1)/2 || Math.abs(y)>grid.step*(grid.ny-1)/2) continue;
        features.push({x,y,rings:polygon.map(r=>r.map(p=>project(...p))),height:prop.render_height,base:prop.render_min_height || 0});
      }
    }
  }
  return features;
}

export async function loadBuildings(map,grid,signal) {
  const url=await tileTemplate(signal);
  const buildings=[];
  let received=0;
  await visitTiles(visibleTiles(map,14),signal,async tile=>{
    const r=await fetchTile(url.replace('{z}/{x}/{y}',tile.key),signal);
    const data=new Uint8Array(await r.arrayBuffer());
    if (signal.aborted || data.byteLength>4000000) return;
    const shapes=footprints(data,tile,grid);
    for (const shape of shapes) buildings.push(shape);
    received++;
  },3);
  if (!received && !signal.aborted) throw new Error('建物タイル未取得');
  buildings.sort((a,b)=>a.x*a.x+a.y*a.y-b.x*b.x-b.y*b.y);
  return buildings.slice(0,4500);
}

// Fill the polygon by horizontal trapezoids, pairing crossings of all rings.
// The even-odd rule leaves courtyards open and handles concave footprints.
export function buildingMesh(features,heightAt) {
  const vertices=[];
  function vertex(x,y,z,shade,nx,ny,nz) {vertices.push(x,y,z,.78*shade,.77*shade,.73*shade,nx,ny,nz,0,0);}
  for (const b of features) {
    const ground=heightAt(b.x,b.y);
    if (!Number.isFinite(ground)) continue;
    const roof=ground+b.height, bottom=ground+b.base;
    const edges=[], ys=new Set();
    for (const ring of b.rings) {
      for (let i=0;i<ring.length;i++) {
        const a=ring[i], c=ring[(i+1)%ring.length];
        const dx=c[0]-a[0],dy=c[1]-a[1],len=Math.hypot(dx,dy);
        if (!len) continue;
        for (const [p,z] of [[a,bottom],[c,bottom],[c,roof],[a,bottom],[c,roof],[a,roof]]) {
          vertex(...p,z,.78,-dy/len,dx/len,0);
        }
        ys.add(a[1]);
        if (dy) edges.push({a,low:Math.min(a[1],c[1]),high:Math.max(a[1],c[1]),slope:dx/dy});
      }
    }
    const levels=[...ys].sort((a,b)=>a-b);
    const cross=(edge,y)=>edge.a[0]+(y-edge.a[1])*edge.slope;
    for (let j=1;j<levels.length;j++) {
      const lo=levels[j-1],hi=levels[j],mid=(lo+hi)/2;
      const active=edges.filter(e=>e.low<mid && e.high>mid).sort((a,b)=>cross(a,mid)-cross(b,mid));
      for (let i=1;i<active.length;i+=2) {
        const a=active[i-1],b=active[i];
        const corners=[[cross(a,lo),lo],[cross(b,lo),lo],[cross(b,hi),hi],[cross(a,hi),hi]];
        for (const k of [0,1,2,0,2,3]) vertex(...corners[k],roof,1,0,0,1);
      }
    }
  }
  return new Float32Array(vertices);
}
