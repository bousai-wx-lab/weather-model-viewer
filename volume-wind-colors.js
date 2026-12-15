// Position, colour, normalised age along the tail, speed, pressure,
// vertical velocity and opacity. Same layout for trails and their tips.
export const windStride=11;
// Same colour order from low to high altitude. Heights are editable
// reference levels above sea level, not a conversion of forecast pressure.
const levels=[
  [1000,0], [925,750], [850,1500], [700,3000], [500,5500], [300,9000], [200,12000],
];
const gradients=[
  {colors:['#63d8f4','#ff994c'], speed:[0,45], levels:[2,4]},
  {colors:['#5ad5ff','#ffe169','#ff584d'], speed:[0,15,45], levels:[0,2,4]},
  {colors:['#62edce','#d8f65a','#ffac34','#ff4048','#df4dff'], speed:[0,8,16,35,65], levels:[0,2,3,4,5]},
  {colors:['#809aff','#44d9ff','#50e5a0','#ffed61','#ff993d','#ff405b','#ea55ff'], speed:[0,5,10,20,30,45,65], levels:[0,1,2,3,4,5,6]},
];
// Geometric w in m/s, positive upwards. Keep zero fixed across time,
// zoom and layers. Only the marker uses a band around zero.
export const horizontalThreshold=.005;
const down='#337dff', neutral='#e8e8e8', up='#ff5036';
export const tipDefaults=[['上昇',up],['ほぼ水平',neutral],['下降',down]];
const verticalGradients=[
  [[-.03,'#38b4ff'],[.03,'#ff8338']],
  [[-.05,down],[0,neutral],[.05,up]],
  [[-.1,down],[-.02,'#25c7ff'],[0,neutral],[.02,'#ffa12e'],[.1,up]],
  [[-.3,'#4839d6'],[-.06,down],[-.01,'#3dd6ff'],[0,neutral],[.01,'#ffc34a'],[.06,up],[.3,'#c21143']],
];
function gradientStops(id,index) {
  if (id==='vertical') return verticalGradients[index].map(([value,color])=>({type:'value',value,color}));
  const gradient=gradients[index];
  const points=gradient.colors.map((color,i)=>({
    type:'value', color,
    value:id==='speed' ? gradient.speed[i] : levels[gradient.levels[i]][id==='pressure' ? 0 : 1],
  }));
  // Interpolation and the scale read from smaller to larger values.
  return id==='pressure' ? points.reverse() : points;
}
const modes={
  speed:{name:'風速',unit:'m/s',offset:7,step:.1},
  vertical:{name:'鉛直風速',unit:'m/s',offset:9,step:.001},
  pressure:{name:'気圧',unit:'hPa',offset:8,step:1},
  height:{name:'高度（海抜）',unit:'m',offset:2,step:1},
};
const types={value:'値',min:'最小値',max:'最大値',percent:'パーセント',percentile:'パーセンタイル'};
const defaultChoice=id=>id==='speed' || id==='vertical' ? 2 : 0;
const defaultStops=id=>gradientStops(id,defaultChoice(id));
const rgb=color=>[1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
const hex=color=>'#'+color.map(channel=>Math.round(channel).toString(16).padStart(2,'0')).join('');
const format=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:2});
const verticalFormat=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:3});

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

export function windStops(stops,{min,max,samples}={}) {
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

// Interpolating the two endpoint colours directly can move the apparent
// reversal when one end is saturated. Split at w=0 on the display copy.
function splitAtZero(lines,out) {
  const stride=windStride, w=modes.vertical.offset;
  let n=0;
  for (let i=0;i<lines.length;i+=stride*2) {
    const a=lines[i+w], b=lines[i+stride+w];
    for (let j=0;j<stride;j++) out[n++]=lines[i+j];
    if (a*b<0) {
      const t=a/(a-b);
      for (let j=0;j<stride;j++) {
        const v=j===w ? 0 : lines[i+j]+t*(lines[i+stride+j]-lines[i+j]);
        out[n+j]=out[n+stride+j]=v;
      }
      n+=2*stride;
    }
    for (let j=0;j<stride;j++) out[n++]=lines[i+stride+j];
  }
  return out.subarray(0,n);
}

export function createWindColors(get,changed) {
  const select=get('wind-color-mode'), list=get('wind-stops');
  const buttons=get('wind-presets');
  const settings=Object.fromEntries(Object.keys(modes).map(id=>[id,{points:defaultStops(id),choice:defaultChoice(id),custom:null}]));
  let lines=[], stats=new Map(), split;
  const activeMode=()=>modes[select.value];
  const current=()=>settings[select.value];
  const stops=()=>current().points;
  for (const [id,mode] of Object.entries(modes)) select.add(new Option(mode.name,id));

  function showChoices() {
    const id=select.value, state=current();
    for (const [i,button] of Array.from(buttons.children).entries()) {
      const gradient=gradients[i];
      button.hidden=!gradient && !state.custom;
      button.setAttribute('aria-pressed',String(state.choice===i));
      if (!gradient) continue;
      const points=gradientStops(id,i);
      button.firstElementChild.style.background=rampStyle(points);
      button.title=points.map(point=>format.format(point.value)).join(' · ')+' '+activeMode().unit;
    }
  }
  for (const [i,gradient] of [...gradients,null].entries()) {
    const button=document.createElement('button');
    button.type='button';
    if (gradient) button.append(document.createElement('i'),gradient.colors.length+'色');
    else button.textContent='カスタム';
    button.onclick=()=>{
      const state=current();
      state.choice=i;
      state.points=gradient ? gradientStops(select.value,i) : state.custom;
      refreshEditor();
    };
    buttons.append(button);
  }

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
    if (domain && !Number.isFinite(domain.min)) {
      const defaults=defaultStops(id);
      domain={min:defaults[0].value,max:defaults.at(-1).value,samples:[]};
    }
    return windStops(stops(),domain);
  }

  function updatePreview() {
    const colors=palette(), unit=activeMode().unit;
    const number=select.value==='vertical' ? verticalFormat : format;
    const minimum=number.format(colors[0].value), maximum=number.format(colors.at(-1).value);
    const ramp=get('wind-palette');
    ramp.style.background=rampStyle(colors);
    const min=colors[0].value, span=colors.at(-1).value-min;
    ramp.replaceChildren(...colors.map(({value})=>{
      const marker=document.createElement('i');
      marker.style.left=(span ? (value-min)/span*100 : 50)+'%';
      return marker;
    }));
    const diverging=select.value==='vertical' && min<0 && colors.at(-1).value>0;
    get('wind-scale-min').textContent=(diverging ? '下降 ' : '')+minimum+' '+unit;
    get('wind-scale-max').textContent=(diverging ? '上昇 +' : '')+maximum+' '+unit;
    get('wind-scale-zero').hidden=!diverging || min!==-colors.at(-1).value;
    get('wind-color-summary').textContent=stops().length+'点';
    for (const [index,row] of Array.from(list.children).entries()) {
      const absolute=colors.find(color=>color.stop===stops()[index]);
      row.lastElementChild.textContent=absolute ? number.format(absolute.value)+' '+unit : '同じ閾値に別の色';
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

  function apply() {
    const state=current();
    state.custom=state.points;
    state.choice=gradients.length;
    showChoices(); updatePreview(); changed();
  }
  function refreshEditor() {
    showChoices(); setPointInputs(); updatePreview(); changed();
  }
  select.onchange=refreshEditor;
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
    const state=current();
    state.points=defaultStops(select.value);
    state.choice=defaultChoice(select.value);
    refreshEditor();
  };
  showChoices(); setPointInputs(); updatePreview();
  return {
    setLines(next) {
      lines=next; stats=new Map();
      if (!lines.length) split=null;
      updatePreview();
    },
    colorLines(vertices) {
      if (select.value==='vertical' && vertices.length) {
        if (!split || split.length<vertices.length*2) split=new Float32Array(2**Math.ceil(Math.log2(vertices.length*2)));
        vertices=splitAtZero(vertices,split);
      }
      colorWindLines(palette(),activeMode().offset,vertices);
      return vertices;
    },
    legend() {
      const colors=palette(), {name,unit}=activeMode();
      const number=select.value==='vertical' ? verticalFormat : format;
      return {label:name+'　'+number.format(colors[0].value)+' ～ '+number.format(colors.at(-1).value)+' '+unit,
        background:rampStyle(colors)};
    },
  };
}
