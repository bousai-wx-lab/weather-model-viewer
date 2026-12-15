// Software rendering uses one camera and one resolution for every pose.
import { clamp } from './volume-data.js?v=camera-height';
import { drawCanvasWeather } from './volume-render.js?v=terrain-lines-1';
import { camera, paintMesh } from './volume-ground-cpu.js?v=cloud-steady-v15';
import { paintClouds } from './volume-cloud-cpu.js?v=cloud-profiles-v22';

export function canvasGraphics(canvas) {
  // Keep input handlers on the original canvas, including after a WebGL loss.
  const surface=document.createElement('canvas');
  surface.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  surface.setAttribute('aria-hidden','true');
  const ctx=surface.getContext('2d',{alpha:false});
  if (!ctx) throw new Error('立体地図の描画を開始できません。');
  canvas.after(surface);
  const ground=document.createElement('canvas'), clouds=document.createElement('canvas');
  const groundCtx=ground.getContext('2d'), cloudCtx=clouds.getContext('2d');
  const textures=new Map(), buffers=new Map();
  let scene, cloud, revision=0, terrainRevision=0;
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
    textures.clear();
    buffers.clear();
    if (scene) scene.key=null;
    if (cloud) cloud.key=cloud.field=null;
    if (close) {
      scene=cloud=null;
      surface.remove();
      ground.width=clouds.width=surface.width=1;
    }
  }
  function drawGround(view,bands,layers,width,height,key) {
    if (!scene || scene.width!==width || scene.height!==height) {
      ground.width=width;
      ground.height=height;
      const image=groundCtx.createImageData(width,height);
      const depth=new Float32Array(width*height);
      scene={width,height,image,pixels:image.data,sky:new Uint32Array(image.data.buffer),depth};
    }
    scene.key=key;
    scene.projection=camera(view,width,height);
    scene.view=view;
    scene.depth.fill(Infinity);
    const light=view.sun ? clamp((view.sun[2]+.12)*3,0,1) : 0;
    const pixels=scene.pixels;
    pixels[0]=11+48*light;
    pixels[1]=19+77*light;
    pixels[2]=28+97*light;
    pixels[3]=255;
    scene.sky.fill(scene.sky[0]);
    for (const band of bands) {
      const mesh=buffers.get(band.index+'/terrain');
      if (mesh) paintMesh(scene,band,mesh,textures.get(band.index));
    }
    const buildings=buffers.get('0/buildings');
    if (buildings) paintMesh(scene,bands[0],buildings);
    for (const name of ['freezing','wet']) {
      const style=layers[name];
      if (!style.on) continue;
      for (const band of bands) {
        const mesh=buffers.get(band.index+'/'+name);
        if (mesh) paintMesh(scene,band,mesh,null,style.opacity*(name==='wet' ? .72 : 1));
      }
    }
    groundCtx.putImageData(scene.image,0,0);
  }
  function drawClouds(view,style,overview,pose) {
    const {width,height}=scene;
    if (!cloud || cloud.width!==width || cloud.height!==height) {
      // Fixed pixel budget for the continuous volume. Terrain, contours,
      // weather marks and labels render at the actual viewport dimensions.
      const scale=Math.min(1,Math.sqrt(112000/(width*height)));
      clouds.width=Math.max(1,Math.round(width*scale));
      clouds.height=Math.max(1,Math.round(height*scale));
      cloud={width,height,image:cloudCtx.createImageData(clouds.width,clouds.height)};
    }
    const key=[pose,terrainRevision,style.opacity,style.density,style.range].join('/');
    if (cloud.key!==key || cloud.field!==overview) {
      paintClouds(cloud.image,view,style,overview,scene);
      cloudCtx.putImageData(cloud.image,0,0);
      cloud.key=key;
      cloud.field=overview;
    }
    ctx.drawImage(clouds,0,0,width,height);
  }
  function render(view,grid,layers,clock,bands,overview) {
    const w=Math.max(1,canvas.clientWidth), h=Math.max(1,canvas.clientHeight);
    if (surface.width!==w || surface.height!==h) {
      surface.width=w; surface.height=h;
    }
    if (!grid || !bands?.length) {
      ctx.clearRect(0,0,w,h);
      return false;
    }
    const pose=[w,h,view.lon,view.lat,view.pitch,view.yaw,view.distance,view.focusHeight,
      view.exaggeration,view.lens,view.near,view.sun?.map(x=>x.toFixed(2))].join('/');
    const key=[pose,revision,layers.wet.on,layers.wet.opacity,layers.freezing.on,layers.freezing.opacity].join('/');
    if (scene?.key!==key) drawGround(view,bands,layers,w,h,key);
    ctx.drawImage(ground,0,0);
    if (layers.clouds.on && layers.clouds.opacity>0 && overview?.volumeTop>0)
      drawClouds(view,layers.clouds,overview,pose);
    const projection=scene.projection;
    function project(band,x,y,z) {
      if (band.inner && Math.abs(x)<band.inner[0] && Math.abs(y)<band.inner[1]) return null;
      const v=projection.transform(band.grid,x,y,z);
      if (v.depth<=view.near) return null;
      const p=projection.screen(v);
      if (p.x<0 || p.x>=w || p.y<0 || p.y>=h) return null;
      const index=Math.floor(p.y)*w+Math.floor(p.x);
      return p.depth<=scene.depth[index]*1.003 ? p : null;
    }
    drawCanvasWeather(ctx,bands,layers,buffers,project,clock);
    return false;
  }
  function drawGroundLines(segments,color,width,opacity,view) {
    if (!scene?.key || !segments?.length || !(width>0 && opacity>0)) return;
    const {width:w,height:h,depth}=scene;
    ctx.save();
    ctx.beginPath();
    // At most one pixel between tests. A hidden interval breaks the path
    // even if both endpoints are visible on either side of a ridge.
    for (let i=0;i<segments.length;i+=6) {
      const x=segments[i], y=segments[i+1], z=segments[i+2];
      const dx=segments[i+3]-x, dy=segments[i+4]-y, end=segments[i+5];
      if (!(z>0 && end>0)) continue;
      const n=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))));
      const inv=1/z, slope=1/end-inv;
      let drawing=false;
      for (let j=0;j<n;j++) {
        const t=(j+.5)/n, u=Math.floor(x+dx*t), v=Math.floor(y+dy*t);
        const d=1/(inv+slope*t);
        const visible=u>=0 && u<w && v>=0 && v<h && d>=view.near && d<=depth[v*w+u]*1.003;
        if (visible===drawing) continue;
        if (visible) ctx.moveTo(x+dx*j/n,y+dy*j/n);
        else ctx.lineTo(x+dx*j/n,y+dy*j/n);
        drawing=visible;
      }
      if (drawing) ctx.lineTo(x+dx,y+dy);
    }
    ctx.globalAlpha=opacity;
    ctx.lineCap='round';
    const [r,g,b]=color.slice(1).match(/../g).map(channel=>parseInt(channel,16));
    ctx.strokeStyle=.2126*r+.7152*g+.0722*b<128 ? '#ffffff85' : '#101921a6';
    ctx.lineWidth=width+1.5;
    ctx.stroke();
    ctx.strokeStyle=color;
    ctx.lineWidth=width;
    ctx.stroke();
    ctx.restore();
  }
  return {clear,upload,setBasemap,render,drawGroundLines,software:true};
}
