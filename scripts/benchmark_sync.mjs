import {readFileSync} from 'node:fs';
const source=['protocol','watch','sync'].map(n=>readFileSync(new URL('../src/'+n+'.js',import.meta.url),'utf8')).join('\n');
const plan=new Function(source+'\nreturn planSync;')();
const drift=[];
let seed=492, missed=0,seeks=0,stalls=0;
function rng(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
for(let peer=0;peer<12;peer++){
  let t=0,rate=1,clock=1+(rng()-.5)*.004;
  for(let tick=0;tick<600;tick++){
    const host=30+tick;
    const age=40+200*rng();
    if(tick>0)t+=rate*clock;
    if(tick && tick%97===0){t-=2.5;stalls++;}
    if(rng()<.04){missed++;continue;}
    const local={time:t,live:false,duration:700,contentId:'nf:100',platform:'Netflix',playing:true,ranges:[[0,700]]};
    const remote={...local,time:host-age/1000,buffering:false,rate:1};
    const p=plan(local,remote,age+(rng()-.5)*120);
    if(p.error)throw Error(p.error);
    drift.push(Math.abs(host-t)*1000);
    if(p.seek!==null){t=p.seek;seeks++;}
    rate=p.rate;
  }
}
drift.sort((a,b)=>a-b);
const percentile=n=>Math.round(drift[Math.ceil(n*drift.length)-1]);
console.log(JSON.stringify({scenario:'simulated VOD, pre-correction, 12 clients x 600 seconds',samples:drift.length,missed,stalls,seeks,median_ms:percentile(.5),p95_ms:percentile(.95),max_ms:percentile(1)},null,2));
