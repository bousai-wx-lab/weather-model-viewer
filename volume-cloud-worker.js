import { cloudFieldSampler } from './volume-density.js?v=cloud-quality-v13';
import { resolveCloudImage, traceRows } from './volume-ray.js?v=cloud-quality-v13';

// One immutable forecast per worker. A change of view can supersede a strip
// without waiting for the other rows or transferring the atlases again.
let field, camera, sampler;
self.onmessage=({data:job})=>{
  if (job.field) {
    field=job.field;
    return;
  }
  const {id,width,height,first,end,subset}=job;
  if (job.resolve) {
    const bytes=resolveCloudImage(job.resolve,width,height);
    self.postMessage({id,bytes},[bytes.buffer]);
    return;
  }
  if (job.camera) {
    camera=job.camera;
    sampler=cloudFieldSampler(field,camera.view.sun ?? [0,0,1]);
  }
  const {view,style,depth,steps}=camera;
  const count=width*(end-first);
  const data=new Uint8ClampedArray(4*count), distance=new Float32Array(count);
  traceRows({width,height,data,distance,subset},first,end,view,style,field,depth,width,height,sampler,steps);
  self.postMessage({id,first,end,data,distance},[data.buffer,distance.buffer]);
};
