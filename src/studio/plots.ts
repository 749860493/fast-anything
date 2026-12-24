import type { Timing } from '../model.js';
import { labels, targetMetric, type Metric, type ResourceReport } from '../measurements.js';
import type { LimitReport } from '../limits.js';

type Key = 'elapsed' | Metric;
const display = { elapsed: 'Elapsed time', ...labels };
const keys = Object.keys(display) as Key[];
const unit = (key: Key) =>
  key === 'cpu' || key === 'elapsed' ? 'seconds' : key === 'gpu' ? 'milliseconds' : 'bytes';

export type Plot = {
  key: Key;
  name: string;
  unit: ReturnType<typeof unit>;
  values: number[][];
  limit?: number;
};

function isValue(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

// Standalone checks can come from older snapshots. Require a complete series
// and copy only numeric readings, never a project-defined property or label.
function valid(series: number[][], runs: number) {
  return (
    runs > 0 &&
    runs <= 100 &&
    series.every((side) => Array.isArray(side) && side.length === runs && side.every(isValue))
  );
}

function plots(
  runs: number,
  read: (key: Key) => number[][] | undefined,
  limits?: LimitReport,
  goal?: Metric,
): Plot[] {
  return keys
    .toSorted((a, b) => Number(b === goal) - Number(a === goal))
    .flatMap((key) => {
      const values = read(key);
      if (!values || !valid(values, runs)) return [];
      const check = limits?.checks.find(
        (c) => c.metric === key && c.unit === unit(key) && c.status !== 'unavailable',
      );
      const limit = isValue(check?.limit) ? check.limit : undefined;
      return [{ key, name: display[key], unit: unit(key), values, limit }];
    });
}

export function resourcePlots(report: ResourceReport) {
  // Partial direct-process graphics counters never fill gaps in the full job.
  return plots(
    report.runs,
    (key) => {
      if (key === 'elapsed') return [report.samples];
      const m = report.metrics[key];
      return m && m.unit === unit(key) ? [m.samples] : undefined;
    },
    report.limits,
  );
}

export function trialPlots(t: Timing) {
  return plots(
    t.samples?.base?.length ?? 0,
    (key) => {
      const m = key === 'elapsed' ? { samples: t.samples, unit: 'seconds' } : t.resources?.[key];
      const v = m?.samples;
      return v && m.unit === unit(key) ? [v.base, v.control, v.trial] : undefined;
    },
    t.limits,
    targetMetric(t),
  );
}

export function validStoredPlots(charts: Plot[]) {
  return (
    Array.isArray(charts) &&
    charts.length <= keys.length &&
    charts.every(
      (p) =>
        !!p &&
        keys.includes(p.key) &&
        p.name === display[p.key] &&
        p.unit === unit(p.key) &&
        (p.limit === undefined || isValue(p.limit)) &&
        Array.isArray(p.values) &&
        p.values.length === 1 &&
        valid(p.values, p.values[0]?.length ?? 0),
    )
  );
}

export const plotStyle = `
.plot-head{margin-top:22px;border-top:1px solid var(--line);padding-top:16px}
.plot-head h3{margin:0}.plot-head select{font-size:14px;max-width:100%;min-width:0}
.run-view{max-width:100%;min-width:0;overflow-wrap:anywhere}
.run-scroll{overflow:auto;max-height:300px;max-width:100%;scrollbar-width:thin}
.run-scroll .samples{position:relative;min-width:100%;margin-bottom:5px;border-bottom:1px solid var(--line)}
.run-scroll .cluster{min-width:12px;justify-content:center}
.run-scroll i.over{box-shadow:inset 0 3px var(--bad)}
.run-scroll .cap{position:absolute;left:0;right:0;border-top:1px dashed var(--warn);pointer-events:none}
.run-view .legend{margin-top:9px}
.run-view details{margin-top:14px;font-size:13px}
.run-view summary{cursor:pointer;color:var(--muted)}
.run-view table{width:100%;border-collapse:collapse;font:12px/1.6 var(--code);white-space:nowrap;margin-top:8px}
.run-view td,.run-view th{padding:7px 10px;text-align:right;border-bottom:1px solid var(--line)}
.run-view th{color:var(--muted);font-weight:500}
.run-view thead th{background:var(--panel);position:sticky;top:0}
.run-view summary:focus-visible,.run-scroll:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
@media(max-width:480px){.top .meta{display:none}.brand{white-space:nowrap}.plot-head select{width:100%}}
`;

// Offline controls use the same local-only CSP and textContent as the page.
export const plotScript = `
function runsView(host,plots){
 if(!plots?.length)return;
 const head=put(host,'div','','split plot-head');
 put(head,'h3','Individual runs');
 const menu=put(head,'select','','plot-metric');
 menu.setAttribute('aria-label','Measurement to compare');
 for(const p of plots)put(menu,'option',p.name).value=p.key;
 const panel=put(host,'div','','run-view');
 panel.setAttribute('aria-live','polite');
 const render=()=>{
   panel.replaceChildren();
   const p=plots[menu.selectedIndex],sets=p.values,n=sets[0].length;
   const candidate=sets.at(-1),compared=sets.length===3;
   const names=compared?['Original','Repeat control','Candidate']:['Measured'];
   const colors=compared?['#e3dfd3','#858b8a','#ff7239']:['#ff7239'];
   const format=v=>{
     if(p.unit==='seconds')return time(v);
     if(p.unit==='milliseconds')return v.toFixed(2)+' ms';
     const level=v>=1073741824?3:v>=1048576?2:v>=1024?1:0;
     return (v/1024**level).toFixed(level?2:0)+' '+['B','KiB','MiB','GiB'][level];
   };
   const limited=p.limit!=null,above=v=>limited && v>p.limit;
   const violations=candidate.filter(above).length;
   const peak=Math.max(...sets.flat(),0),scale=peak||1;
   let text=(compared?'Candidate range ':'Range ')+format(Math.min(...candidate))+' – '+format(Math.max(...candidate));
   if(limited)text+=' · '+format(p.limit)+' limit · '+violations+' of '+n+' above limit';
   put(panel,'p',text,'note'+(violations?' bad':''));
   const scroll=put(panel,'div','','run-scroll');
   const chart=put(scroll,'div','','samples');
   chart.style.minWidth=Math.max(16*n,0)+'px';
   chart.setAttribute('role','img');
   chart.setAttribute('aria-label',p.name+' for '+n+' runs. '+text+'. Exact readings follow in the table.');
   const details=put(panel,'details');
   put(details,'summary','Exact readings · '+p.unit);
   const area=put(details,'div','','run-scroll');
   const table=put(area,'table');
   table.setAttribute('aria-label',p.name+' in '+p.unit);
   const header=put(put(table,'thead'),'tr');
   for(const name of ['Run',...names])put(header,'th',name).scope='col';
   const body=put(table,'tbody');
   for(let i=0;i<n;i++){
     const row=put(body,'tr'),cluster=put(chart,'div','','cluster');
     put(row,'th',String(i+1)).scope='row';
     sets.forEach((side,j)=>{
       const v=side[i],over=j===sets.length-1 && above(v);
       const bar=put(cluster,'i','',over?'over':'');
       bar.style.background=colors[j];bar.style.height=pct(v/scale);
       if(!v)bar.style.minHeight='0';
       bar.title='Run '+(i+1)+' · '+names[j]+' · '+format(v)+(over?' · over limit':'');
       put(row,'td',String(v)+(over?' ↑':''),over?'bad':'');
     });
   }
   if(limited && p.limit<=peak){
     const cap=put(chart,'span','','cap');
     cap.style.bottom=pct(p.limit/scale);
   }
   if(scroll.scrollWidth>scroll.clientWidth)scroll.tabIndex=0;
   const legend=put(panel,'div','','legend');
   panel.insertBefore(legend,details);
   names.forEach((name,i)=>{
     const tag=put(legend,'span');put(tag,'i').style.background=colors[i];tag.append(name);
   });
   if(limited)put(legend,'span',(compared?'Candidate limit ':'Limit ')+String(p.limit)+' '+(p.limit===1?p.unit.slice(0,-1):p.unit),'warn');
   if(violations)put(legend,'span','↑ Above limit','bad');
   if(compared)put(details,'p','Repeat control runs the original code again to measure normal variation.','note');
   area.tabIndex=0;
 };
 menu.onchange=render;render();
}
`;
