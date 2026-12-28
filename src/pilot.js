'use strict';
// Import only the release's explicitly exported diagnostics. Do not retain the source text.
function parsePilot(input){
  if(typeof input!=='string'||input.length>4000000)throw Error('최대 4MB까지 읽을 수 있습니다.');
  const lines=input.trim().split(/\r?\n/).filter(s=>s.trim());
  if(!lines.length||lines.length>100)throw Error('측정 결과를 한 줄에 하나씩 최대 100개 붙여 넣으세요.');
  return lines.map((line,i)=>{
    let r;
    try{r=JSON.parse(line);}catch{}
    if(r?.schema!=='2gather.vod.1'||!['chrome','safari','edge','firefox','other'].includes(r.browser)||
       !['mqtt','rooms'].includes(r.mode)||!(r.pair===null||typeof r.pair==='string'&&/^[A-Z]{2}-[A-Z]{2}$/.test(r.pair))||
       !Array.isArray(r.steadyMs)||r.steadyMs.length>21600||
       !r.steadyMs.every(v=>Number.isSafeInteger(v)&&v>=0&&v<=86400000)||
       !['startup','steady','buffering','ad','unavailable','stale'].every(k=>Number.isSafeInteger(r.segments?.[k])&&r.segments[k]>=0&&r.segments[k]<=10000000)||
       Math.min(21600,r.segments.steady)!==r.steadyMs.length)
      throw Error((i+1)+'번째 줄을 확인하세요. 초대 코드나 입장권을 넣지 마세요.');
    return {group:[r.pair||'국가 미입력',r.browser,r.mode].join(' · '),ms:r.steadyMs,
      startup:r.segments.startup,buffering:r.segments.buffering,ad:r.segments.ad,unavailable:r.segments.unavailable,stale:r.segments.stale};
  });
}
function aggregatePilot(rows){
  const summarize=group=>{
    const values=group.flatMap(r=>r.ms).sort((a,b)=>a-b);
    const pick=q=>values[Math.ceil(values.length*q)-1]??null;
    const median=pick(.5),p95=pick(.95);
    const sum=k=>group.reduce((n,r)=>n+r[k],0);
    return {reports:group.length,n:values.length,median,p95,max:pick(1),startup:sum('startup'),
      buffering:sum('buffering'),ad:sum('ad'),unavailable:sum('unavailable'),stale:sum('stale'),
      grade:values.length<60?'표본 부족':median<=250&&p95<=1000?'목표 이내':'목표 초과'};
  };
  const byGroup=new Map();
  for(const row of rows){
    if(!byGroup.has(row.group))byGroup.set(row.group,[]);
    byGroup.get(row.group).push(row);
  }
  return {all:summarize(rows),groups:[...byGroup].map(([key,items])=>({key,...summarize(items)}))};
}
if(typeof document!=='undefined'){
  const $=id=>document.getElementById(id);
  const ms=n=>n===null?'—':n.toLocaleString('ko-KR')+' ms';
  function reset(){
    $('output').hidden=true;
    $('error').textContent='';
    $('rows').replaceChildren();
    for(const id of ['n','median','p95','max','note'])$(id).textContent='';
  }
  $('erase').onclick=()=>{reset();$('source').value='';$('source').focus();};
  $('source').oninput=reset;
  $('go').onclick=()=>{
    reset();
    try{
      const {all,groups}=aggregatePilot(parsePilot($('source').value));
      $('n').textContent=all.n.toLocaleString('ko-KR');
      for(const key of ['median','p95','max'])$(key).textContent=ms(all[key]);
      $('note').textContent='보고서 '+all.reports+'개 · 초기 '+all.startup+'회 · 버퍼링 '+all.buffering+'회 · 광고 '+all.ad+'회 · 동기화 불가 '+all.unavailable+'회 · 지연 신호 '+all.stale+'회';
      for(const g of groups){
        const tr=document.createElement('tr');
        for(const v of [g.key,g.reports,g.n,ms(g.median),ms(g.p95),ms(g.max),g.grade]){
          const cell=document.createElement('td');
          cell.textContent=String(v);
          tr.append(cell);
        }
        tr.lastChild.dataset.ok=String(g.grade==='목표 이내');
        $('rows').append(tr);
      }
      $('output').hidden=false;
    }catch(e){$('error').textContent=e.message;}
  };
}
