// Position, colour, normalised age along the tail, speed, pressure,
// vertical velocity and opacity. Same layout for trails and their tips.
export const windStride=11;
const modes={
  speed:{name:'風速',unit:'m/s',offset:7,step:.1,colors:[[0,'#63d8f4'],[45,'#ff994c']]},
  vertical:{name:'鉛直風速',unit:'m/s',offset:9,step:.01,colors:[[-.3,'#4899ff'],[0,'#54df86'],[.3,'#ff6352']]},
  pressure:{name:'気圧',unit:'hPa',offset:8,step:1,colors:[[100,'#d79bff'],[500,'#f6b66b'],[850,'#66d3a7'],[1050,'#65c9ff']]},
  height:{name:'高度（海抜）',unit:'m',offset:2,step:1,colors:[[0,'#65c9ff'],[3000,'#66d3a7'],[7500,'#f6b66b'],[15000,'#d79bff']]},
};
const types={value:'値',min:'最小値',max:'最大値',percent:'パーセント',percentile:'パーセンタイル'};
const defaultStops=mode=>mode.colors.map(([value,color])=>({type:'value',value,color}));
const rgb=color=>[1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
const hex=color=>'#'+color.map(channel=>Math.round(channel).toString(16).padStart(2,'0')).join('');
const format=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:2});

// The endpoints of each retained line segment carry speed and pressure beside
// the position and animation time. The geometry can be recoloured in place.
export function windDistribution(lines,offset,withPercentiles) {
  let min=Infinity,max=-Infinity;
  const samples=[];
  for (const vertices of lines) {
    for (let i=offset;i<vertices.length;i+=windStride) {
      const value=vertices[i];
      if (!Number.isFinite(value)) continue;
      min=Math.min(min,value);
      max=Math.max(max,value);
      if (withPercentiles) samples.push(value);
    }
  }
  return {min,max,samples:samples.sort((a,b)=>a-b)};
}

export function windStops(stops,{min,max,samples}) {
  const values=new Map();
  for (const stop of stops) {
    let value=stop.value;
    if (stop.type==='min') value=min;
    if (stop.type==='max') value=max;
    if (stop.type==='percent') value=min+(max-min)*stop.value/100;
    if (stop.type==='percentile') {
      if (!samples.length) value=min+(max-min)*stop.value/100;
      else {
        const rank=(samples.length-1)*stop.value/100;
        const i=Math.floor(rank);
        value=samples[i]+(samples[Math.ceil(rank)]-samples[i])*(rank-i);
      }
    }
    values.set(value,{value,color:stop.color,channels:rgb(stop.color),stop});
  }
  return Array.from(values.values()).sort((a,b)=>a.value-b.value);
}

export function colorWindLines(palette,offset,vertices) {
  for (let i=0;i<vertices.length;i+=windStride) {
    const value=vertices[i+offset];
    if (!Number.isFinite(value)) {
      vertices[i+3]=.63; vertices[i+4]=.67; vertices[i+5]=.72;
      continue;
    }
    let low=palette[0], high=low;
    for (const next of palette) {
      high=next;
      if (value<=high.value) break;
      low=next;
    }
    const fraction=high===low ? 0 : (value-low.value)/(high.value-low.value);
    for (let c=0;c<3;c++) vertices[i+3+c]=(low.channels[c]+(high.channels[c]-low.channels[c])*fraction)/255;
  }
}

function rampStyle(palette) {
  const min=palette[0].value, span=palette.at(-1).value-min;
  return span===0 ? palette[0].color : 'linear-gradient(90deg,'+
    palette.map(({value,color})=>color+' '+(value-min)/span*100+'%').join(',')+')';
}

export function createWindColors(get,changed) {
  const select=get('wind-color-mode'), list=get('wind-stops');
  const presets=Object.fromEntries(Object.entries(modes).map(([id,mode])=>[id,defaultStops(mode)]));
  let lines=[], stats=new Map();
  const activeMode=()=>modes[select.value];
  const stops=()=>presets[select.value];
  for (const [id,mode] of Object.entries(modes)) select.add(new Option(mode.name,id));

  function palette() {
    const id=select.value, scale=activeMode();
    const percentiles=stops().some(stop=>stop.type==='percentile');
    // Absolute thresholds never require sorting trajectories.
    let domain;
    if (stops().some(stop=>stop.type!=='value')) {
      if (!stats.has(id) || (percentiles && !stats.get(id).percentiles)) {
        stats.set(id,{...windDistribution(lines,scale.offset,percentiles),percentiles});
      }
      domain=stats.get(id);
    }
    if (!Number.isFinite(domain?.min)) domain={min:scale.colors[0][0],max:scale.colors.at(-1)[0],samples:[]};
    return windStops(stops(),domain);
  }

  function updatePreview() {
    const colors=palette(), unit=activeMode().unit;
    const minimum=format.format(colors[0].value), maximum=format.format(colors.at(-1).value);
    const ramp=get('wind-palette');
    ramp.style.background=rampStyle(colors);
    const min=colors[0].value, span=colors.at(-1).value-min;
    ramp.replaceChildren(...colors.map(({value})=>{
      const marker=document.createElement('i');
      marker.style.left=(span ? (value-min)/span*100 : 50)+'%';
      return marker;
    }));
    get('wind-scale-min').textContent=minimum+' '+unit;
    get('wind-scale-max').textContent=maximum+' '+unit;
    get('wind-color-summary').textContent=stops().length+'点';
    for (const [index,row] of Array.from(list.children).entries()) {
      const absolute=colors.find(color=>color.stop===stops()[index]);
      row.lastElementChild.textContent=absolute ? format.format(absolute.value)+' '+unit : '同じ閾値に別の色';
    }
  }

  function setPointInputs() {
    const {unit,step}=activeMode();
    const points=stops();
    list.replaceChildren(...points.map((stop,i)=>{
      const row=document.createElement('div');
      row.className='volume-wind-stop';
      const kind=document.createElement('select'), value=document.createElement('input');
      const color=document.createElement('input'), remove=document.createElement('button');
      const resolved=document.createElement('small');
      const name='色のポイント '+(i+1);
      for (const [id,label] of Object.entries(types)) kind.add(new Option(label,id));
      kind.value=stop.type;
      kind.setAttribute('aria-label',name+'の指定方法');
      value.type='number';
      color.type='color'; color.value=stop.color;
      color.setAttribute('aria-label',name+'の色');
      remove.type='button'; remove.textContent='×';
      remove.disabled=points.length<=2;
      remove.setAttribute('aria-label',name+'を削除');
      function setNumber() {
        const relative=stop.type==='percent' || stop.type==='percentile';
        value.hidden=stop.type==='min' || stop.type==='max';
        value.step=relative ? '.1' : step;
        value.min=relative || !['height','vertical'].includes(select.value) ? '0' : '';
        value.max=relative ? '100' : '';
        value.value=stop.value;
        value.setAttribute('aria-label',name+'の閾値（'+(relative ? '%' : unit)+'）');
      }
      kind.onchange=()=>{
        const current=palette().find(item=>item.stop===stop)?.value ?? stop.value;
        stop.type=kind.value;
        stop.value=stop.type==='value' ? Number(current.toFixed(3)) : 50;
        setNumber(); apply();
      };
      value.onchange=()=>{
        const number=value.valueAsNumber;
        if (Number.isFinite(number)) stop.value=Math.max(value.min==='' ? -Infinity : +value.min,
          Math.min(value.max==='' ? Infinity : +value.max,number));
        value.value=stop.value;
        apply();
      };
      color.onchange=()=>{ stop.color=color.value; apply(); };
      remove.onclick=()=>{
        points.splice(i,1);
        setPointInputs(); apply();
        list.children[Math.min(i,points.length-1)].querySelector('select').focus();
      };
      setNumber();
      row.append(kind,value,color,remove,resolved);
      return row;
    }));
  }

  function apply() { updatePreview(); changed(); }
  select.onchange=()=>{ setPointInputs(); apply(); };
  get('wind-stop-add').onclick=()=>{
    const colors=palette();
    let low=colors[0],high=low;
    for (let i=1;i<colors.length;i++) {
      if (colors[i].value-colors[i-1].value>high.value-low.value) {
        low=colors[i-1]; high=colors[i];
      }
    }
    const step=activeMode().step;
    const value=high===low ? low.value+step : (low.value+high.value)/2;
    const color=hex(low.channels.map((channel,i)=>(channel+high.channels[i])/2));
    stops().push({type:'value',value:Number(value.toFixed(3)),color});
    setPointInputs(); apply();
    list.lastElementChild.querySelector('input[type="number"]').focus();
  };
  get('wind-stop-reset').onclick=()=>{
    presets[select.value]=defaultStops(activeMode());
    setPointInputs(); apply();
  };
  setPointInputs(); updatePreview();
  return {
    setLines(next) { lines=next; stats=new Map(); updatePreview(); },
    colorLines(vertices) { colorWindLines(palette(),activeMode().offset,vertices); },
    legend() {
      const colors=palette(), {name,unit}=activeMode();
      return {label:name+'　'+format.format(colors[0].value)+' ～ '+format.format(colors.at(-1).value)+' '+unit,
        background:rampStyle(colors)};
    },
  };
}
