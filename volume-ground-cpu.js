// Terrain is a triangle list but its grid shares both vertices and angles.
// Keep the index with the immutable mesh, never with the active forecast.
import { clamp, earthRadius, KM_LAT } from './volume-data.js?v=camera-height';

const radians=Math.PI/180;
const terrainIndices=new WeakMap();

function point(x=0,y=0,z=0) {
  return {x,y,z,right:0,up:0,depth:0,sx:0,sy:0,mask:0};
}

function terrainIndex(vertices) {
  let mesh=terrainIndices.get(vertices);
  if (mesh) return mesh;
  const rows=new Map(),columns=new Map(),corners=[];
  for (let i=0;i<vertices.length;i+=11) {
    const x=vertices[i], y=vertices[i+1], z=vertices[i+2];
    let row=rows.get(y), column=columns.get(x);
    if (!row) {
      row={y,points:new Map()};
      rows.set(y,row);
    }
    if (!column) {
      column={x,sin:0,drop:0};
      columns.set(x,column);
    }
    let p=row.points.get(x);
    if (!p) {
      p=point(x,y,z);
      p.column=column;
      row.points.set(x,p);
    }
    corners.push(p);
  }
  mesh={corners,columns:[...columns.values()],rows:[...rows.values()]};
  for (const row of mesh.rows) row.points=[...row.points.values()];
  terrainIndices.set(vertices,mesh);
  return mesh;
}

export function camera(view,width,height) {
  const latitude=view.lat*radians;
  const sl=Math.sin(latitude), cl=Math.cos(latitude);
  const cy=Math.cos(view.yaw), sy=Math.sin(view.yaw);
  const cp=Math.cos(view.pitch), sp=Math.sin(view.pitch);
  const focal=view.lens*height/2;

  function project(p,sinLat,cosLat,latDrop,sinLon,lonDrop) {
    const radius=earthRadius+p.z*view.exaggeration/1000;
    const curve=cosLat*lonDrop;
    const east=radius*cosLat*sinLon;
    const north=radius*(sinLat+sl*curve);
    const up=(p.z-view.focusHeight)*view.exaggeration/1000-radius*(latDrop+cl*curve);
    const ahead=cy*north-sy*east;
    p.right=cy*east+sy*north;
    p.up=sp*ahead+cp*up;
    p.depth=view.distance+cp*ahead-sp*up;
    return p;
  }
  function transform(g,x,y,z,p=point()) {
    const a=(g.lat-view.lat+y/KM_LAT)*radians;
    const b=(g.lon-view.lon+x/g.kx)*radians;
    p.x=x; p.y=y; p.z=z;
    return project(p,Math.sin(a),Math.cos(latitude+a),2*Math.sin(a/2)**2,Math.sin(b),2*Math.sin(b/2)**2);
  }
  function screen(p) {
    const scale=focal/p.depth;
    return {x:width/2+p.right*scale,y:height/2-p.up*scale,depth:p.depth};
  }
  function prepare(p) {
    if (p.depth<view.near) {
      p.mask=1;
      return;
    }
    const scale=focal/p.depth;
    p.sx=width/2+p.right*scale;
    p.sy=height/2-p.up*scale;
    p.mask=(p.sx<0 ? 2 : p.sx>=width ? 4 : 0) | (p.sy<0 ? 8 : p.sy>=height ? 16 : 0);
  }
  function terrain(g,vertices) {
    const mesh=terrainIndex(vertices);
    for (const column of mesh.columns) {
      const b=(g.lon-view.lon+column.x/g.kx)*radians;
      column.sin=Math.sin(b);
      column.drop=2*Math.sin(b/2)**2;
    }
    for (const row of mesh.rows) {
      const a=(g.lat-view.lat+row.y/KM_LAT)*radians;
      const sin=Math.sin(a), cos=Math.cos(latitude+a), drop=2*Math.sin(a/2)**2;
      for (const p of row.points) {
        project(p,sin,cos,drop,p.column.sin,p.column.drop);
        prepare(p);
      }
    }
    return mesh.corners;
  }
  return {transform,screen,terrain,prepare};
}

// Clip before perspective division, including the ground directly under a
// low camera. The depth buffer stores forward distance in kilometres.
export function paintMesh(frame,band,vertices,texture,overlayOpacity) {
  const solid=overlayOpacity===undefined, opacity=overlayOpacity ?? 1;
  const {projection,view,width,height,depth,pixels}=frame;
  const g=band.grid, near=view.near;
  const extentX=g.step*(g.nx-1), extentY=g.step*(g.ny-1);
  const inner=band.inner, sun=view.sun;
  const holeX=inner ? inner[0]*.98 : 0, holeY=inner ? inner[1]*.98 : 0;
  const texels=texture?.data, size=texture?.width;
  const daylight=sun ? clamp((sun[2]+.12)/.27,0,1) : 0;
  const corners=texture ? projection.terrain(g,vertices) : null;
  function triangle(a,b,c,red,green,blue) {
    const left=Math.max(0,Math.ceil(Math.min(a.sx,b.sx,c.sx)-.5));
    const right=Math.min(width-1,Math.floor(Math.max(a.sx,b.sx,c.sx)-.5));
    const top=Math.max(0,Math.ceil(Math.min(a.sy,b.sy,c.sy)-.5));
    const bottom=Math.min(height-1,Math.floor(Math.max(a.sy,b.sy,c.sy)-.5));
    if (right<left || bottom<top) return;
    const area=(b.sx-a.sx)*(c.sy-a.sy)-(c.sx-a.sx)*(b.sy-a.sy);
    if (Math.abs(area)<1e-9) return;
    const ux=(c.sy-a.sy)/area,uy=(a.sx-c.sx)/area;
    const vx=(a.sy-b.sy)/area,vy=(b.sx-a.sx)/area;
    const az=1/a.depth,bz=1/b.depth,cz=1/c.depth;
    // Near-plane clipping can produce very long, thin triangles. Limit
    // each scanline to the three barycentric half-planes in that case.
    const wide=right-left>16, wx=-ux-vx;
    for (let y=top;y<=bottom;y++) {
      let u=(left+.5-a.sx)*ux+(y+.5-a.sy)*uy;
      let v=(left+.5-a.sx)*vx+(y+.5-a.sy)*vy;
      let start=left, end=right;
      if (wide) {
        if (ux>0) start=Math.max(start,left+Math.floor((-1e-7-u)/ux));
        if (ux<0) end=Math.min(end,left+Math.ceil((-1e-7-u)/ux));
        if (vx>0) start=Math.max(start,left+Math.floor((-1e-7-v)/vx));
        if (vx<0) end=Math.min(end,left+Math.ceil((-1e-7-v)/vx));
        if (wx>0) start=Math.max(start,left+Math.floor((u+v-1.0000001)/wx));
        if (wx<0) end=Math.min(end,left+Math.ceil((u+v-1.0000001)/wx));
        if (start>end) continue;
        u+=(start-left)*ux; v+=(start-left)*vx;
      }
      for (let x=start;x<=end;x++,u+=ux,v+=vx) {
        if (u< -1e-7 || v< -1e-7 || u+v>1.0000001) continue;
        const index=y*width+x;
        const wa=(1-u-v)*az,wb=u*bz,wc=v*cz;
        const distance=1/(wa+wb+wc);
        if (distance>=depth[index]) continue;
        let cr=red,cg=green,cb=blue;
        if (texels || inner) {
          const east=(wa*a.x+wb*b.x+wc*c.x)*distance;
          const north=(wa*a.y+wb*b.y+wc*c.y)*distance;
          if (inner && Math.abs(east)<holeX && Math.abs(north)<holeY) continue;
          if (texels) {
            const tx=clamp(Math.floor(size*(.5+east/extentX)),0,size-1);
            const ty=clamp(Math.floor(size*(.5-north/extentY)),0,size-1);
            const t=4*(ty*size+tx);
            cr*=texels[t]/255; cg*=texels[t+1]/255; cb*=texels[t+2]/255;
          }
        }
        const i=index*4;
        pixels[i]+=opacity*(cr-pixels[i]);
        pixels[i+1]+=opacity*(cg-pixels[i+1]);
        pixels[i+2]+=opacity*(cb-pixels[i+2]);
        if (solid) depth[index]=distance;
      }
    }
  }

  // Unstructured meshes (buildings and weather) need only three temporaries.
  let a=point(),b=point(),c=point();
  const clips=[point(),point()],polygon=[];
  function vertex(p,i) {
    projection.transform(g,vertices[i],vertices[i+1],vertices[i+2],p);
    projection.prepare(p);
  }
  for (let i=0,j=0;i<vertices.length;i+=33,j+=3) {
    if (corners) {
      a=corners[j]; b=corners[j+1]; c=corners[j+2];
    } else {
      vertex(a,i); vertex(b,i+11); vertex(c,i+22);
    }
    if (a.mask&b.mask&c.mask) continue;
    if (inner && Math.abs(a.x)<holeX && Math.abs(b.x)<holeX && Math.abs(c.x)<holeX &&
        Math.abs(a.y)<holeY && Math.abs(b.y)<holeY && Math.abs(c.y)<holeY) continue;
    let light=1;
    if (sun && solid) {
      const nx=vertices[i+6],ny=vertices[i+7],nz=vertices[i+8];
      const direct=(nx*sun[0]+ny*sun[1]+nz*sun[2])/Math.max(.001,Math.sqrt(nx*nx+ny*ny+nz*nz));
      light=.46+daylight*(.36+.27*Math.max(0,direct));
    }
    const red=255*light*vertices[i+3],green=255*light*vertices[i+4],blue=255*light*vertices[i+5];
    if (!((a.mask|b.mask|c.mask)&1)) {
      triangle(a,b,c,red,green,blue);
      continue;
    }
    let previous=c, crossings=0;
    polygon.length=0;
    for (let k=0;k<3;k++) {
      const next=k===0 ? a : k===1 ? b : c;
      if ((next.depth>=near)!==(previous.depth>=near)) {
        const t=(near-previous.depth)/(next.depth-previous.depth);
        const p=clips[crossings++];
        p.right=previous.right+t*(next.right-previous.right);
        p.up=previous.up+t*(next.up-previous.up);
        p.x=previous.x+t*(next.x-previous.x);
        p.y=previous.y+t*(next.y-previous.y);
        p.depth=near;
        projection.prepare(p);
        polygon.push(p);
      }
      if (next.depth>=near) polygon.push(next);
      previous=next;
    }
    for (let k=2;k<polygon.length;k++) triangle(polygon[0],polygon[k-1],polygon[k],red,green,blue);
  }
}
