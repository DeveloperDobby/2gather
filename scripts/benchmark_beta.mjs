// Six hours per simulated participant, deterministic delays, loss and underflow.
// Host age estimates include clock error. Record error before applying corrections.
import {readFileSync} from 'node:fs';
const src=['protocol','watch','features','sync'].map(n=>readFileSync(new URL('../src/'+n+'.js',import.meta.url),'utf8')).join('\n');
const {SessionMetrics,planSync}=new Function(src+'\nreturn {SessionMetrics,planSync}')();
const profiles=[
  {name:'short',latency:[10,80],loss:.01,jitter:15},
  {name:'variable',latency:[60,350],loss:.05,jitter:85},
  {name:'high-delay',latency:[220,950],loss:.12,jitter:350}
];
let seed=60251;
const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
const stats=[];
for(const p of profiles){
  let dropped=0,interrupted=0,seeks=0,ads=0;
  const windows={startup:[],buffering:[],steady:[]};
  for(let i=0;i<4;i++){
    let position=0,rate=1,clock=1+(random()-.5)*.005;
    const m=new SessionMetrics();
    const elapsed=21600;
    for(let t=0;t<elapsed;t++){
      const host=30+t;
      const ad=t%1200>=1180;
      const buffer=t%239>=236;
      const outage=t%1800>=1788;
      if(t && !buffer && !ad)position+=rate*clock;
      if(outage){interrupted++;continue;}
      if(random()<p.loss){dropped++;continue;}
      if(ad)ads++;
      const age=p.latency[0]+random()*(p.latency[1]-p.latency[0]);
      const local={time:position,playing:true,live:false,duration:22000,ranges:[[0,22000]],buffering:buffer,ad,contentId:'nf:100'};
      const remote={...local,time:host-age/1000,playing:true,buffering:false,ad:false,rate:1};
      const plan=planSync(local,remote,Math.max(0,age+(random()-.5)*2*p.jitter));
      // Use known ground truth here. Remote participants only have the estimated age.
      m.capture(local,remote,{...plan,drift:host-position},(t+1)*1000);
      if(buffer||ad)continue;
      if(plan.error)throw Error(plan.error);
      if(plan.seek!==null){position=plan.seek;seeks++;}
      rate=plan.rate;
    }
    for(const key of Object.keys(windows))windows[key].push(...m.values[key]);
  }
  function describe(v){
    v.sort((a,b)=>a-b);
    const pick=q=>v[Math.ceil(q*v.length)-1]??null;
    return {n:v.length,medianMs:pick(.5),p95Ms:pick(.95),maxMs:pick(1),aboveOneSec:v.filter(x=>x>1000).length};
  }
  const segments=Object.fromEntries(Object.entries(windows).map(([k,v])=>[k,describe(v)]));
  const {medianMs,p95Ms}=segments.steady;
  stats.push({...p,segments,dropped,interrupted,ads,seeks,withinTarget:medianMs<=250&&p95Ms<=1000});
}
console.log(JSON.stringify({scenario:'simulated VOD, synthetic transport and playback, absolute error before correction',
  clients:12,hoursPerClient:6,rateHz:1,seed:60251,profiles:stats},null,2));
