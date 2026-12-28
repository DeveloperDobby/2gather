// Shared bounded social and readiness state. No HTML is accepted from peers.
const cleanText = (s, n) => typeof s === 'string' ? s.trim().slice(0, n) : '';
const reactions = ['👍', '❤️', '😂', '😮', '👏', '🎉'];
function safeURL(s) {
  if (typeof s !== 'string' || s.length > 300) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
function queueItem(d) {
  const title = cleanText(d?.title, 100),
    url = safeURL(d?.url);
  return title && url ? {
    title,
    url
  } : null;
}
function readiness(s) {
  if (!s || (s.platform === 'Netflix' && !s.contentId)) return 'no-video';
  if (s.needsGesture) return 'tap-to-play';
  if (s.failed) return 'unavailable';
  return s.ad ? 'ad' : s.buffering ? 'buffering' : 'ready';
}
function platformInfo(url) {
  const u = new URL(url),
    h = u.hostname,
    p = u.pathname;
  let m;
  if (/(^|\.)netflix\.com$/.test(h)) return {
    platform: 'Netflix',
    id: watchIdAt(u.href)
  };
  if (/(^|\.)youtube\.com$/.test(h)) {
    const id = u.searchParams.get('v') || p.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
    return {
      platform: 'YouTube',
      id: id ? 'yt:' + id : null
    };
  }
  if (h === 'youtu.be') return {
    platform: 'YouTube',
    id: p.slice(1) ? 'yt:' + p.slice(1) : null
  };
  if (h === 'chzzk.naver.com') {
    m = p.match(/^\/(live|video)\/([^/]+)/);
    return {
      platform: 'CHZZK',
      id: m ? 'chzzk:' + m[1] + ':' + m[2] : null
    };
  }
  if (/(^|\.)(sooplive\.co\.kr|sooplive\.com|afreecatv\.com)$/.test(h)) {
    m = p.match(/\/(?:player|STATION|video)\/(\d+)/i);
    return {
      platform: 'SOOP',
      id: m ? 'soop:' + m[1] : null
    };
  }
  return {
    platform: 'HTML5',
    id: null
  };
}
function inviteLink(code, broker) {
  if (!validInvite(code) || !validBroker(broker)) return null;
  return 'twogather://join?' + new URLSearchParams({
    code,
    broker
  }).toString();
}
function parseInvite(s) {
  if (validInvite(s)) return {
    code: s
  };
  try {
    const u = new URL(s);
    if (u.protocol !== 'twogather:' || u.hostname !== 'join') return null;
    const p = u.searchParams,
      code = p.get('code'),
      broker = p.get('broker');
    return validInvite(code) && validBroker(broker) ? {
      code,
      broker
    } : null;
  } catch {
    return null;
  }
}

// Per-tab diagnostics only. No account, clock timestamps, invite, URL or title in exports.
class SessionMetrics {
  constructor(mode='mqtt') {
    this.mode=mode;
    this.segments={startup:0,steady:0,buffering:0,ad:0,paused:0,unavailable:0,live:0,stale:0};
    this.values={startup:[],steady:[],buffering:[]};
    this.reconnections=0;
    this.latest=0;
    this.remaining=5;
    this.total=0;
    this.serial=0;
  }
  restart(disconnected=false) {
    this.remaining=5;
    if(disconnected)this.reconnections++;
    this.serial++;
  }
  capture(local,remote,plan,now=Date.now()){
    const gap=this.latest && now-this.latest>6000;
    if(gap || this.prevTitle!==remote.contentId)this.restart();
    this.prevTitle=remote.contentId;
    this.latest=now;
    let k;
    if(local?.ad||remote.ad)k='ad';
    else if(!local||local.failed||local.needsGesture||plan.error||!Number.isFinite(plan.drift))k='unavailable';
    else if(remote.live||local.live)k='live';
    else if(remote.buffering||local.buffering)k='buffering';
    else if(!remote.playing)k='paused';
    else if(this.remaining>0){k='startup';this.remaining--;}
    else k='steady';
    this.count(k,plan.drift);
  }
  count(key,drift){
    const i=this.segments[key]++;
    this.total++;
    this.serial++;
    if(this.values[key] && Number.isFinite(drift)){
      // A bounded window at one host signal per second holds six hours of continuous playback.
      this.values[key][i%21600]=Math.min(86400000,Math.round(Math.abs(drift)*1000));
    }
  }
  report(){
    if(this.cached?.id===this.serial)return this.cached.report;
    const summary={};
    for(const [k,values] of Object.entries(this.values)){
      const ordered=values.slice().sort((a,b)=>a-b);
      const pct=q=>ordered[Math.ceil(q*ordered.length)-1]??null;
      summary[k]={n:ordered.length,medianMs:pct(.5),p95Ms:pct(.95),maxMs:pct(1)};
    }
    const s=summary.steady;
    const report={schema:'2gather.vod.1',mode:this.mode,segments:{...this.segments},summary,
      reconnects:this.reconnections,result:s.n<60?'insufficient':s.medianMs<=250&&s.p95Ms<=1000?'within-target':'above-target'};
    this.cached={id:this.serial,report};
    return report;
  }
  exportData(pair='',browser='other'){
    const region=pair.trim().toUpperCase();
    if(region && !/^[A-Z]{2}-[A-Z]{2}$/.test(region))throw Error('Use AA-BB');
    const family=['chrome','edge','safari','firefox','other'].includes(browser)?browser:'other';
    return JSON.stringify({...this.report(),pair:region||null,browser:family,
      // Unordered, anonymous samples permit pooled percentiles instead of averaging p95s.
      steadyMs:this.values.steady.slice().sort((a,b)=>a-b)});
  }
}

function playbackIssue(local,remote,waited=0) {
  if(local?.ad||remote?.ad)return 'ad';
  if(!remote)return '';
  if(!local)return waited>=20000?'unavailable':'waiting';
  if(local.failed)return 'unavailable';
  if(remote.contentId && local.contentId!==remote.contentId)return 'title';
  if(!remote.live&&!local.live&&Number.isFinite(local.duration)&&Number.isFinite(remote.duration)&&
     Math.abs(local.duration-remote.duration)>3)return 'edition';
  if(local.needsGesture)return 'gesture';
  if(remote.buffering||local.buffering)return 'buffering';
  return '';
}
