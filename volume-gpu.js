// Vary only how many geographic slices to prepare per frame. Neither the
// output size nor the number of samples per ray depends on timing.
function elapsedQueries(gl) {
  const modern=typeof gl.createQuery==='function';
  const ext=gl.getExtension(modern ? 'EXT_disjoint_timer_query_webgl2' : 'EXT_disjoint_timer_query');
  if (!ext) return null;
  const target=ext.TIME_ELAPSED_EXT;
  return modern ? {
    start() {
      const q=gl.createQuery();
      if (q) gl.beginQuery(target,q);
      return q;
    },
    end:()=>gl.endQuery(target),
    ready:q=>gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE),
    time:q=>gl.getQueryParameter(q,gl.QUERY_RESULT)/1e6,
    drop:q=>gl.deleteQuery(q),
    disjoint:()=>gl.getParameter(ext.GPU_DISJOINT_EXT)
  } : {
    start() {
      const q=ext.createQueryEXT();
      if (q) ext.beginQueryEXT(target,q);
      return q;
    },
    end:()=>ext.endQueryEXT(target),
    ready:q=>ext.getQueryObjectEXT(q,ext.QUERY_RESULT_AVAILABLE_EXT),
    time:q=>ext.getQueryObjectEXT(q,ext.QUERY_RESULT_EXT)/1e6,
    drop:q=>ext.deleteQueryEXT(q),
    disjoint:()=>gl.getParameter(ext.GPU_DISJOINT_EXT)
  };
}

export function cloudScheduler(gl) {
  const build={pixels:786432};
  const queries=elapsedQueries(gl);
  const pending=[];
  let active, timer, previous;

  function measure({budget,pixels},ms) {
    if (!(ms>0) || !Number.isFinite(ms) || !(pixels>0)) return;
    if (!budget || pixels<budget.pixels*.30) return;
    const factor=Math.max(.4,Math.min(1.6,12/ms));
    budget.pixels=Math.max(131072,Math.min(1572864,Math.round(pixels*factor)));
  }

  function dispose(job) {
    if (job.query) queries.drop(job.query);
    if (job.fence) gl.deleteSync(job.fence);
  }

  // On platforms without GPU timers, probe a fence between animation
  // frames. Using only the next RAF would round even 2 ms up to 16–33 ms.
  function poll() {
    timer=undefined;
    drain();
    if (pending[0]?.fence) timer=setTimeout(poll,3);
  }
  function drain() {
    while (pending.length) {
      const job=pending[0];
      if (job.query) {
        if (!queries.ready(job.query)) return;
        if (queries.disjoint()) {
          // The flag covers all measurements since it was last cleared.
          while (pending.length) dispose(pending.shift());
          return;
        }
        measure(job,queries.time(job.query));
      } else {
        const status=gl.clientWaitSync(job.fence,0,0);
        const now=performance.now();
        if (status===gl.TIMEOUT_EXPIRED) {
          job.lower=now;
          return;
        }
        // A delayed callback is an upper bound, not a GPU measurement.
        // Ignore long gaps unless a previous poll actually observed work.
        if (status!==gl.WAIT_FAILED && (job.lower || now-job.start<=18)) {
          const first=job.lower || job.start;
          measure(job,first-job.start+Math.min(4,(now-first)/2));
        }
        // Work submitted behind this fence cannot have started earlier
        // than the last time it was observed unsignalled.
        if (pending.length>1 && job.lower) {
          pending[1].start=Math.max(pending[1].start,job.lower);
        }
      }
      dispose(pending.shift());
    }
  }
  function busy() {
    drain();
    return pending.length>=2;
  }
  function begin(budget,pixels) {
    active={budget,pixels,start:performance.now(),query:queries?.start()};
  }
  function end() {
    const job=active;
    active=null;
    if (!job) return;
    if (job.query) {
      queries.end();
      pending.push(job);
      return;
    }
    if (gl.fenceSync) {
      job.fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
      if (job.fence) {
        pending.push(job);
        gl.flush();
        if (timer===undefined) timer=setTimeout(poll,2);
        return;
      }
    }
    // WebGL 1 without timers or fences: back off only on repeated stalls.
    // Ordinary 30 Hz animation and pauses between gestures aren't stalls.
    if (job.budget && previous?.budget===job.budget) {
      const dt=job.start-previous.start;
      job.stalls=dt>45 && dt<250 ? (previous.stalls||0)+1 : 0;
      if (job.stalls>=3) {
        job.budget.pixels=Math.max(131072,Math.round(job.budget.pixels*.65));
        job.stalls=0;
      }
    }
    previous=job;
  }
  function reset() {
    clearTimeout(timer);
    timer=undefined;
    if (active?.query) {
      queries.end();
      dispose(active);
    }
    active=previous=null;
    while (pending.length) dispose(pending.pop());
    build.pixels=786432;
  }
  return {build,busy,begin,end,reset};
}
