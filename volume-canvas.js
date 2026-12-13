// CPU rendering for browsers that cannot create a WebGL context. Keep the
// same camera, terrain meshes, geographic textures and forecast as the GPU.
import { clamp, earthRadius } from './volume-data.js?v=camera-height';
import { cloudImageRows } from './volume-clouds.js?v=cloud-quality-v13';
import { drawCanvasWeather } from './volume-render.js?v=cloud-quality-v13';
import { camera, paintMesh } from './volume-ground-cpu.js?v=cloud-quality-v13';

function fit(width,height,budget) {
  const scale=Math.min(1,Math.sqrt(budget/(width*height)));
  return [Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale))];
}

// Earth-centred camera basis for reusing the last resolved radiance during
// navigation. Each ray carries the contribution-weighted depth of its cloud.
function basis(v) {
  const lon=v.lon*Math.PI/180,lat=v.lat*Math.PI/180;
  const east=[-Math.sin(lon),Math.cos(lon),0];
  const north=[-Math.sin(lat)*Math.cos(lon),-Math.sin(lat)*Math.sin(lon),Math.cos(lat)];
  const radial=[Math.cos(lat)*Math.cos(lon),Math.cos(lat)*Math.sin(lon),Math.sin(lat)];
  const combine=(a,x,b,y)=>a.map((n,i)=>n*x+b[i]*y);
  const right=combine(east,Math.cos(v.yaw),north,Math.sin(v.yaw));
  const ahead=combine(north,Math.cos(v.yaw),east,-Math.sin(v.yaw));
  const up=combine(ahead,Math.sin(v.pitch),radial,Math.cos(v.pitch));
  const forward=combine(ahead,Math.cos(v.pitch),radial,-Math.sin(v.pitch));
  const eye=combine(radial,earthRadius+v.focusHeight*v.exaggeration*.001,forward,-v.distance);
  return {eye,right,up,forward};
}

const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function reproject(previous,view,scene,ctx,settled,fallback) {
  const {width:sw,height:sh,pixels,distance}=previous;
  const a=basis(previous.view), b=basis(view);
  const eye=b.eye.map((n,i)=>n-a.eye[i]);
  const x0=dot(eye,a.right),y0=dot(eye,a.up),z0=dot(eye,a.forward);
  if (dot(a.forward,b.forward)<.72 || Math.abs(z0)>previous.mean*.65 ||
      Math.hypot(x0,y0)>previous.mean*.6 || view.exaggeration!==previous.view.exaggeration) return;
  const [w,h]=fit(scene.width,scene.height,Math.min(sw*sh,settled ? 450000 : 110000));
  const result=ctx.createImageData(w,h);
  const src=new Uint32Array(pixels.buffer), dst=new Uint32Array(result.data.buffer);
  const fill=fallback && new Uint32Array(fallback.pixels.buffer);
  const focal=sh*.5*previous.view.lens;
  const delta=2/(h*view.lens);
  const dx=dot(b.right,a.right)*delta, dy=dot(b.right,a.up)*delta,dz=dot(b.right,a.forward)*delta;
  const ux=dot(b.up,a.right)*delta,uy=dot(b.up,a.up)*delta,uz=dot(b.up,a.forward)*delta;
  const fx=dot(b.forward,a.right),fy=dot(b.forward,a.up),fz=dot(b.forward,a.forward);
  for (let j=0;j<h;j++) {
    const v=(h-1)*.5-j,u=(1-w)*.5;
    let x=fx+v*ux+u*dx,y=fy+v*uy+u*dy,z=fz+v*uz+u*dz;
    const row=Math.floor((j+.5)*scene.height/h)*scene.width;
    const fillRow=fill && Math.floor((j+.5)*fallback.height/h)*fallback.width;
    for (let i=0;i<w;i++,x+=dx,y+=dy,z+=dz) {
      if (z<=0) continue;
      // Invert the mapping at the old optical depth. Re-evaluate it at
      // the sampled cloud rather than treating the sky as a flat layer.
      let d=previous.mean, index=-1;
      for (let n=0;n<2;n++) {
        const t=(d-z0)/z;
        const sx=Math.floor(sw*.5+(x0+t*x)*focal/d);
        const sy=Math.floor(sh*.5-(y0+t*y)*focal/d);
        if (t<=0 || sx<0 || sx>=sw || sy<0 || sy>=sh) {index=-1;break;}
        index=sy*sw+sx;
        d=distance[index];
        if (!d) break;
      }
      if (index<0 || !d || d<=z0) {
        if (index<0 && fill) dst[j*w+i]=fill[fillRow+Math.floor((i+.5)*fallback.width/w)];
        continue;
      }
      const opaque=scene.depth[row+Math.floor((i+.5)*scene.width/w)];
      if ((d-z0)/z<=opaque) dst[j*w+i]=src[index];
    }
  }
  return result;
}

// Each worker owns one set of forecast textures. Dispatch only one strip
// per worker, so obsolete viewpoints cannot queue up behind a long render.
function cloudRenderer(refresh,notify) {
  let field,requested,pass,finished,anchor,serial=0,failed=false;
  const workers=[];
  function dispose() {
    for (const slot of workers) slot.worker.terminate();
    workers.length=0;
    requested=pass=finished=anchor=field=null;
    notify('');
  }
  function fail() {
    dispose();
    failed=true;
    notify('雲の詳細計算を開始できません。簡易表示中');
    refresh();
  }
  function start(overview) {
    const {grid,styleGrid,amount,motifs,volume,shape,bounds,weather,volumeTop}=overview;
    const inputs={grid,styleGrid,amount,motifs,volume,shape,bounds,weather,volumeTop};
    const bytes=4*volume.byteLength+amount.byteLength+motifs.byteLength;
    const count=clamp(Math.min((navigator.hardwareConcurrency||4)-2,Math.floor(230000000/bytes)),1,6);
    field=overview;
    try {
      for (let i=0;i<count;i++) {
        const worker=new Worker(new URL('./volume-cloud-worker.js?v=cloud-quality-v13',import.meta.url),{type:'module'});
        const slot={worker,busy:false};
        workers.push(slot);
        worker.onerror=fail;
        worker.onmessage=({data})=>receive(slot,data);
        worker.postMessage({field:inputs});
      }
    } catch {fail();}
  }
  function next(tier) {
    const {scene,view,style,key,w,h}=requested;
    const [width,height]=fit(w,h,[3900,30000,145000,w*h][tier]);
    const steps=[32,64,112,352][tier];
    const depth=new Float32Array(width*height);
    for (let j=0;j<height;j++) {
      const row=Math.floor((j+.5)*scene.height/height)*scene.width;
      for (let i=0;i<width;i++) depth[j*width+i]=scene.depth[row+Math.floor((i+.5)*scene.width/width)];
    }
    const subset=tier===3 && finished.tier<3 && width*height>600000 ? 1 : 0;
    pass={id:++serial,key,view,tier,width,height,next:0,remaining:height,subset,coverage:requested.coverage,
      camera:{view,style,steps,depth},pixels:new Uint8ClampedArray(4*width*height),
      distance:new Float32Array(width*height)};
    for (const slot of workers) dispatch(slot);
  }
  function dispatch(slot) {
    if (!pass || slot.busy || pass.next>=pass.height || document.hidden) return;
    const {id,width,height,next:first,tier,subset}=pass;
    const rows=subset===1 ? 4 : Math.max(1,Math.floor([330,650,800,1024][tier]/width));
    const end=Math.min(height,first+rows);
    const camera=slot.id===id ? null : pass.camera;
    slot.id=id;
    slot.busy=true;
    pass.next=end;
    slot.worker.postMessage({id,width,height,first,end,camera,subset});
  }
  function receive(slot,result) {
    slot.busy=false;
    if (pass?.id!==result.id) {dispatch(slot);return;}
    const {width,height,pixels,distance,id,tier,subset}=pass;
    if (!result.bytes) {
      const {first,end,data}=result;
      if (subset===2) {
        const src=new Uint32Array(data.buffer),dst=new Uint32Array(pixels.buffer);
        for (let y=first;y<end;y++) {
          const hop=y%2 ? 1 : 2;
          for (let x=hop-1;x<width;x+=hop) {
            const i=y*width+x,j=i-first*width;
            dst[i]=src[j]; distance[i]=result.distance[j];
          }
        }
      } else {
        pixels.set(data,4*first*width);
        distance.set(result.distance,first*width);
      }
      pass.remaining-=end-first;
      if (tier===3 && finished.tier<3) {
        const fraction=1-pass.remaining/height;
        const done=subset===1 ? .25*fraction : subset===2 ? .25+.75*fraction : fraction;
        const progress=Math.floor(20*done)*5;
        notify('雲を精細化中 '+progress+'%');
      }
      if (pass.remaining>0) {dispatch(slot);return;}
      if (subset===1) {
        const w=Math.ceil(width/2),h=Math.ceil(height/2);
        const src=new Uint32Array(pixels.buffer),low=new Uint32Array(w*h);
        pass.coarse={width:w,height:h,distance:new Float32Array(w*h)};
        for (let i=0;i<low.length;i++) {
          const j=2*(Math.floor(i/w)*width+i%w);
          low[i]=src[j]; pass.coarse.distance[i]=distance[j];
        }
        slot.busy=true;
        slot.worker.postMessage({id,width:w,height:h,resolve:new Uint8ClampedArray(low.buffer)},[low.buffer]);
        return;
      }
      if (tier>0) {
        slot.busy=true;
        slot.worker.postMessage({id,width,height,resolve:pixels},[pixels.buffer]);
        return;
      }
      for (let i=0;i<pixels.length;i+=4) {
        const alpha=pixels[i+3];
        if (!alpha) continue;
        for (let c=i;c<i+3;c++) pixels[c]*=255/alpha;
      }
    }
    if (subset===1) {
      finished=anchor={...pass.coarse,pixels:result.bytes,mean:finished.mean,
        view:pass.view,key:pass.key,coverage:pass.coverage,tier:2};
      pass.coarse=null;
      pass.next=0; pass.remaining=height; pass.subset=2;
      refresh();
      for (const worker of workers) dispatch(worker);
      return;
    }
    let sum=0,count=0;
    for (let n=0;n<distance.length;n+=7) if (distance[n]) {sum+=distance[n];count++;}
    const current=pass.key===requested.key;
    if ((current && (finished?.key!==pass.key || finished.tier<=tier)) || !finished) {
      finished={width,height,pixels:result.bytes??pixels,distance,mean:sum/Math.max(1,count),
        view:pass.view,key:pass.key,coverage:pass.coverage,tier};
      if (tier>=2) anchor=finished;
      refresh();
    }
    pass=null;
    if (!current) next(0);
    else if (finished.tier===3) notify('');
    else if (requested.settled) next(finished.tier+1);
  }
  function update(request,overview) {
    if (failed) return null;
    if (field!==overview) {dispose();start(overview);}
    if (failed) return null;
    const changed=request.key!==requested?.key;
    requested=request;
    if (changed) {
      notify('雲を精細化中');
      if (anchor?.key===request.key) finished=anchor;
      // Keep a short first pass alive while moving, cancel larger passes.
      if (finished?.key===request.key) {
        pass=null;
        if (finished.tier===3) notify('');
        else if (request.settled) next(finished.tier+1);
      } else if (!pass || pass.tier!==0) next(0);
    } else if (pass) {
      for (const slot of workers) dispatch(slot);
    } else if (request.settled && finished?.key===request.key && finished.tier<3) next(finished.tier+1);
    else if (finished?.tier===3 && request.view.sun?.some((s,i)=>Math.abs(s-finished.view.sun[i])>.015)) {
      // Refresh lighting in the background. A clock tick must never
      // invalidate unfinished rows or demote a completed view to preview.
      next(3);
    }
    return finished;
  }
  return {update,dispose,get anchor(){return anchor;},get failed(){return failed;}};
}

export function canvasGraphics(canvas,refresh,notify) {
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
  let scene,cloud,pose,changed=0,revision=0,terrainRevision=0;
  const renderer=cloudRenderer(refresh,notify);
  function upload(name,vertices,mode,band=0) {
    buffers.set(band+'/'+name,vertices);
    if (name==='terrain' || name==='buildings') terrainRevision++;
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
    if (close) {renderer.dispose();surface.remove();}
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
    const {width,height,depth}=scene, w=surface.width,h=surface.height;
    const coverage=[style.opacity,style.density,style.range,Boolean(view.sun)].join('/');
    const key=[pose,terrainRevision,coverage].join('/');
    const result=renderer.update({key,coverage,scene,w,h,view:{...view},style:{...style},settled},overview);
    if (cloud?.key!==key || cloud.result!==result || cloud.overview!==overview || cloud.settled!==settled) {
      cloud={key,result,overview,settled};
      let image;
      // Preserve resolved details between neighbouring views. Newly
      // exposed areas always use the current view's own atmosphere.
      const anchor=renderer.anchor;
      const exact=result?.key===key;
      if (anchor?.coverage===coverage && anchor.mean>0 && anchor.key!==key)
        image=reproject(anchor,view,scene,cloudCtx,settled,exact ? result : null);
      if (!image && exact) image=new ImageData(result.pixels,result.width,result.height);
      if (!image && result?.coverage===coverage && result.mean>0 && result!==anchor) {
        image=reproject(result,view,scene,cloudCtx,settled);
      }
      if (!image) {
        // Immediate coverage on first open and for disjoint camera jumps.
        // The same-frame placeholder is superseded by the worker result.
        image=cloudCtx.createImageData(...fit(width,height,renderer.failed ? 6500 : 1750));
        cloudImageRows(image,0,image.height,view,style,overview,depth,width,height);
      }
      clouds.width=image.width; clouds.height=image.height;
      cloudCtx.putImageData(image,0,0);
    }
    ctx.drawImage(clouds,0,0,w,h);
  }
  function render(view,grid,layers,clock,bands,windClock,lineClock,overview) {
    const w=Math.max(1,canvas.clientWidth), h=Math.max(1,canvas.clientHeight);
    if (surface.width!==w || surface.height!==h) {
      surface.width=w; surface.height=h;
    }
    if (!grid || !bands?.length) {
      renderer.dispose();
      ctx.clearRect(0,0,w,h);
      return false;
    }
    // Ignore floating point residue after returning to a saved heading.
    const current=[w,h,view.lon,view.lat,Math.round(view.pitch*1e12),Math.round(view.yaw*1e12),view.distance,view.focusHeight,
      view.exaggeration,view.lens,view.near,Boolean(view.sun)].join('/');
    if (pose!==current) {
      pose=current;
      changed=performance.now();
    }
    const settled=performance.now()-changed>140;
    const key=[pose,revision,settled,view.sun?.map(x=>x.toFixed(2)),layers.wet.on,layers.wet.opacity,layers.freezing.on,layers.freezing.opacity].join('/');
    if (scene?.key!==key) {
      const [width,height]=fit(w,h,settled ? 1250000 : 110000);
      scene=drawGround(view,bands,layers,width,height,key);
    }
    ctx.drawImage(ground,0,0,w,h);
    if (layers.clouds.on && layers.clouds.opacity>0 && overview?.volumeTop>0)
      drawClouds(view,layers.clouds,overview,settled);
    else if (cloud) {renderer.dispose();cloud=null;}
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
    return !settled;
  }
  return {clear,upload,setBasemap,render,software:true};
}
