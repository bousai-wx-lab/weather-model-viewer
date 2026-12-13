// CPU rendering for browsers that cannot create a WebGL context. Keep the
// same camera, terrain meshes, geographic textures and forecast as the GPU.
import { clamp, earthRadius, KM_LAT } from './volume-data.js?v=camera-height';
import { cloudImageRows } from './volume-clouds.js?v=volume-start-v12';
import { drawCanvasWeather } from './volume-render.js?v=volume-start-v12';

function camera(view,width,height) {
  const radians=Math.PI/180, latitude=view.lat*radians;
  const sl=Math.sin(latitude), cl=Math.cos(latitude);
  const cy=Math.cos(view.yaw), sy=Math.sin(view.yaw);
  const cp=Math.cos(view.pitch), sp=Math.sin(view.pitch);
  const focal=view.lens*height/2;
  function transform(g,x,y,z) {
    const a=(g.lat-view.lat+y/KM_LAT)*radians;
    const b=(g.lon-view.lon+x/g.kx)*radians;
    const c=Math.cos(latitude+a), curve=2*c*Math.sin(b/2)**2;
    const radius=earthRadius+z*view.exaggeration/1000;
    const east=radius*c*Math.sin(b);
    const north=radius*(Math.sin(a)+sl*curve);
    const up=(z-view.focusHeight)*view.exaggeration/1000-radius*(2*Math.sin(a/2)**2+cl*curve);
    const ahead=cy*north-sy*east;
    return {right:cy*east+sy*north,up:sp*ahead+cp*up,depth:view.distance+cp*ahead-sp*up,x,y};
  }
  function screen(p) {
    const scale=focal/p.depth;
    return {x:width/2+p.right*scale,y:height/2-p.up*scale,depth:p.depth};
  }
  return {transform,screen};
}

function intersect(a,b,near) {
  const t=(near-a.depth)/(b.depth-a.depth);
  return {right:a.right+t*(b.right-a.right),up:a.up+t*(b.up-a.up),depth:near,
    x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)};
}

// Clip before perspective division, including the ground directly under a
// low camera. The depth buffer stores forward distance in kilometres.
function paintMesh(frame,band,vertices,texture,overlayOpacity) {
  const solid=overlayOpacity===undefined, opacity=overlayOpacity ?? 1;
  const {projection,view,width,height,depth,pixels}=frame;
  const g=band.grid, near=view.near;
  const extentX=g.step*(g.nx-1), extentY=g.step*(g.ny-1);
  const inner=band.inner, sun=view.sun;
  const texels=texture?.data, size=texture?.width;
  function triangle(a,b,c,red,green,blue) {
    const p=projection.screen(a),q=projection.screen(b),r=projection.screen(c);
    const left=Math.max(0,Math.ceil(Math.min(p.x,q.x,r.x)-.5));
    const right=Math.min(width-1,Math.floor(Math.max(p.x,q.x,r.x)-.5));
    const top=Math.max(0,Math.ceil(Math.min(p.y,q.y,r.y)-.5));
    const bottom=Math.min(height-1,Math.floor(Math.max(p.y,q.y,r.y)-.5));
    if (right<left || bottom<top) return;
    const area=(q.x-p.x)*(r.y-p.y)-(r.x-p.x)*(q.y-p.y);
    if (Math.abs(area)<1e-9) return;
    const ux=(r.y-p.y)/area,uy=(p.x-r.x)/area;
    const vx=(p.y-q.y)/area,vy=(q.x-p.x)/area;
    const az=1/a.depth,bz=1/b.depth,cz=1/c.depth;
    for (let y=top;y<=bottom;y++) {
      let u=(left+.5-p.x)*ux+(y+.5-p.y)*uy;
      let v=(left+.5-p.x)*vx+(y+.5-p.y)*vy;
      for (let x=left;x<=right;x++,u+=ux,v+=vx) {
        if (u< -1e-7 || v< -1e-7 || u+v>1.0000001) continue;
        const index=y*width+x;
        const wa=(1-u-v)*az,wb=u*bz,wc=v*cz;
        const distance=1/(wa+wb+wc);
        if (distance>=depth[index]) continue;
        let cr=red,cg=green,cb=blue;
        if (texels || inner) {
          const east=(wa*a.x+wb*b.x+wc*c.x)*distance;
          const north=(wa*a.y+wb*b.y+wc*c.y)*distance;
          if (inner && Math.abs(east)<inner[0]*.98 && Math.abs(north)<inner[1]*.98) continue;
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
  function vertex(i) {
    return projection.transform(g,vertices[i],vertices[i+1],vertices[i+2]);
  }
  for (let i=0;i<vertices.length;i+=33) {
    const a=vertex(i),b=vertex(i+11),c=vertex(i+22);
    if (a.depth<near && b.depth<near && c.depth<near) continue;
    let light=1;
    if (sun && solid) {
      const nx=vertices[i+6],ny=vertices[i+7],nz=vertices[i+8];
      const direct=(nx*sun[0]+ny*sun[1]+nz*sun[2])/Math.max(.001,Math.sqrt(nx*nx+ny*ny+nz*nz));
      light=.46+clamp((sun[2]+.12)/.27,0,1)*(.36+.27*Math.max(0,direct));
    }
    const red=255*light*vertices[i+3],green=255*light*vertices[i+4],blue=255*light*vertices[i+5];
    if (a.depth>=near && b.depth>=near && c.depth>=near) {
      triangle(a,b,c,red,green,blue);
      continue;
    }
    const polygon=[];
    let previous=c;
    for (const point of [a,b,c]) {
      if ((point.depth>=near)!==(previous.depth>=near)) polygon.push(intersect(previous,point,near));
      if (point.depth>=near) polygon.push(point);
      previous=point;
    }
    for (let j=2;j<polygon.length;j++) triangle(polygon[0],polygon[j-1],polygon[j],red,green,blue);
  }
}

function fit(width,height,budget) {
  const scale=Math.min(1,Math.sqrt(budget/(width*height)));
  return [Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale))];
}

export function canvasGraphics(canvas) {
  // The original canvas retains input and resize handlers, even when its
  // context is lost. A canvas that already used WebGL cannot switch to 2D.
  const surface=document.createElement('canvas');
  surface.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  surface.setAttribute('aria-hidden','true');
  const ctx=surface.getContext('2d',{alpha:false});
  if (!ctx) throw new Error('立体地図の描画を開始できません。');
  canvas.after(surface);
  const ground=document.createElement('canvas'), clouds=document.createElement('canvas');
  const groundCtx=ground.getContext('2d'), cloudCtx=clouds.getContext('2d');
  const textures=new Map(), buffers=new Map();
  let scene,cloud,pose,changed=0,revision=0;
  function upload(name,vertices,mode,band=0) {
    buffers.set(band+'/'+name,vertices);
    if (['terrain','buildings','wet','freezing'].includes(name)) revision++;
  }
  function setBasemap(image,band) {
    const map=image.getContext('2d');
    textures.set(band,map.getImageData(0,0,image.width,image.height));
    revision++;
  }
  function clear(close=false) {
    textures.clear(); buffers.clear();
    scene=cloud=pose=null;
    if (close) surface.remove();
  }
  function drawGround(view,bands,layers,width,height,key) {
    ground.width=width; ground.height=height;
    const image=groundCtx.createImageData(width,height);
    const depth=new Float32Array(width*height).fill(Infinity);
    const light=view.sun ? clamp((view.sun[2]+.12)*3,0,1) : 0;
    const sky=[11+48*light,19+77*light,28+97*light,255];
    const pixels=image.data;
    for (let i=0;i<pixels.length;i+=4) {
      pixels[i]=sky[0]; pixels[i+1]=sky[1]; pixels[i+2]=sky[2]; pixels[i+3]=255;
    }
    const projection=camera(view,width,height);
    const frame={key,projection,view,width,height,pixels,depth};
    for (const band of bands) {
      const mesh=buffers.get(band.index+'/terrain');
      if (mesh) paintMesh(frame,band,mesh,textures.get(band.index));
    }
    const buildings=buffers.get('0/buildings');
    if (buildings) paintMesh(frame,bands[0],buildings);
    for (const name of ['freezing','wet']) {
      const style=layers[name];
      if (!style.on) continue;
      for (const band of bands) {
        const mesh=buffers.get(band.index+'/'+name);
        if (mesh) paintMesh(frame,band,mesh,null,style.opacity*(name==='wet' ? .72 : 1));
      }
    }
    groundCtx.putImageData(image,0,0);
    return frame;
  }
  function drawClouds(view,style,overview,settled) {
    const {width,height,depth}=scene;
    const key=[pose,style.opacity,style.density,style.range].join('/');
    if (cloud?.key!==key || cloud.overview!==overview || cloud.depth!==depth) {
      cloud={key,overview,depth,row:0};
      const [w,h]=fit(width,height,6500);
      const preview=cloudCtx.createImageData(w,h);
      cloudImageRows(preview,0,h,view,style,overview,depth,width,height);
      clouds.width=w; clouds.height=h;
      cloudCtx.putImageData(preview,0,0);
    }
    if (settled && !cloud.done) {
      cloud.image??=cloudCtx.createImageData(...fit(width,height,138000));
      const image=cloud.image, start=performance.now();
      do {
        const end=Math.min(image.height,cloud.row+2);
        cloudImageRows(image,cloud.row,end,view,style,overview,depth,width,height);
        cloud.row=end;
      } while (cloud.row<image.height && performance.now()-start<8);
      if (cloud.row===image.height) {
        clouds.width=image.width; clouds.height=image.height;
        cloudCtx.putImageData(image,0,0);
        cloud.done=true;
        cloud.image=null;
      }
    }
    ctx.drawImage(clouds,0,0,surface.width,surface.height);
    return !cloud.done;
  }
  function render(view,grid,layers,clock,bands,windClock,lineClock,overview) {
    const w=Math.max(1,canvas.clientWidth), h=Math.max(1,canvas.clientHeight);
    if (surface.width!==w || surface.height!==h) {
      surface.width=w; surface.height=h;
    }
    if (!grid || !bands?.length) {
      ctx.clearRect(0,0,w,h);
      return false;
    }
    const current=[w,h,view.lon,view.lat,view.pitch,view.yaw,view.distance,view.focusHeight,
      view.exaggeration,view.lens,view.near,view.sun?.map(x=>x.toFixed(2))].join('/');
    if (pose!==current) {
      pose=current;
      changed=performance.now();
    }
    const settled=performance.now()-changed>140;
    const key=[pose,revision,settled,layers.wet.on,layers.wet.opacity,layers.freezing.on,layers.freezing.opacity].join('/');
    if (scene?.key!==key) {
      const [width,height]=fit(w,h,settled ? 780000 : 155000);
      scene=drawGround(view,bands,layers,width,height,key);
    }
    ctx.drawImage(ground,0,0,w,h);
    const pending=layers.clouds.on && overview?.volumeTop>0 && drawClouds(view,layers.clouds,overview,settled);
    const projection=camera(view,w,h);
    function project(band,x,y,z) {
      if (band.inner && Math.abs(x)<band.inner[0] && Math.abs(y)<band.inner[1]) return null;
      const v=projection.transform(band.grid,x,y,z);
      if (v.depth<=view.near) return null;
      const p=projection.screen(v);
      if (p.x<0 || p.x>=w || p.y<0 || p.y>=h) return null;
      const index=Math.floor(p.y*scene.height/h)*scene.width+Math.floor(p.x*scene.width/w);
      return p.depth<=scene.depth[index]*1.003 ? p : null;
    }
    drawCanvasWeather(ctx,bands,layers,buffers,project,clock,windClock,lineClock);
    return !settled || pending;
  }
  return {clear,upload,setBasemap,render,software:true};
}
