// A device ticket goes only to its own WSS endpoint, in the opening frame.
function parseTicket(raw) {
  if (typeof raw !== 'string' || raw.length > 700) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'twogather:' || u.host !== 'session' || u.username || u.password ||
        u.pathname || u.hash || [...u.searchParams].length !== 2) return null;
    const code = u.searchParams.get('ticket'), broker = u.searchParams.get('endpoint');
    const server = new URL(broker);
    if (!validInvite(code) || !validBroker(broker) || server.pathname !== '/rooms' ||
        server.search || !server.hostname || server.hash) return null;
    return {code,broker:server.href,managed:true};
  } catch { return null; }
}
function validMark(m) {
  return m && watchURL(m.title) && finite(m.time) && finite(m.duration) &&
    m.duration > 0 && m.duration <= 86400 && m.time >= 0 && m.time <= m.duration &&
    typeof m.playing === 'boolean';
}

class ManagedClient {
  constructor(room,cfg,generation) {
    this.room = room;
    this.cfg = cfg;
    this.generation = generation;
    this.closed = false;
    this.connected = false;
    this.retry = 0;
    this.lastSave = 0;
    this.roster = new Map();
  }
  active() { return !this.closed && this.room.gen===this.generation && this.room.client===this; }
  wire(msg) {
    if (this.ws?.readyState !== 1 || this.ws.bufferedAmount > 300000) return false;
    try { this.ws.send(JSON.stringify(msg));return true; } catch {return false;}
  }
  heartbeat(){
    if(!this.connected || !this.active() || this.ws?.readyState!==1)return;
    const now=Date.now();
    if(this.pendingPing && now-this.pendingPing>12000){
      this.pendingPing=0;
      this.ws.close(4000,'Heartbeat timeout');
    }else if(!this.pendingPing && now-this.lastPulse>=10000) {
      if(this.wire({op:'ping'}))this.pendingPing=this.lastPulse=now;
      else this.ws.close(4000,'Network stalled');
    }
  }
  async connect() {
    const room=this.room;
    const ws=this.ws=new WebSocket(this.cfg.broker);
    let welcomed=false;
    const timeout=setTimeout(()=>{ if (ws===this.ws && !this.connected) ws.close(); },10000);
    this.timer=timeout;
    ws.onmessage=event=>{
      if (!this.active() || ws!==this.ws) return;
      room.rx=room.rx.catch(()=>{}).then(async()=>{
        if (!this.active() || ws!==this.ws || typeof event.data!=='string' || event.data.length>24576) return;
        const m=JSON.parse(event.data);
        if (m.op==='welcome' && !welcomed) {
          if (!validInvite(m.code) || !validInvite(m.renewal) ||
              !/^[A-Za-z0-9_-]{3,32}$/.test(m.name) || !/^[A-Za-z0-9_-]{3,32}$/.test(m.owner)) throw Error();
          welcomed=true;
          this.cfg.code=m.renewal;
          this.cfg.name=m.name;
          this.owner=m.owner;
          if (!room.identity) {
            const ident=await identity(m.code);
            if (!this.active() || ws!==this.ws) return;
            room.identity=ident;
            room.joined=Date.now();
            this.saved=validMark(m.bookmark) && (room.opener?.until || room.expectedTitle===m.bookmark.title) ? m.bookmark : null;
          } else if (this.secret!==m.code) throw Error();
          this.secret=m.code;
          if (room.routePending) {
            await room.route.begin(room.inheritedRoute);
            room.routePending=false;
            room.inheritedRoute=null;
          }
          if (!this.active() || ws!==this.ws) return;
          this.wire({op:'bind',id:room.identity.id});
          return;
        }
        if (!welcomed || !room.identity) throw Error();
        if (m.op==='pong'){this.pendingPing=0;return;}
        if (m.op==='roster') {
          if (!Array.isArray(m.members) || m.members.length>32 ||
              !m.members.every(x=>validId(x.id)&&/^[A-Za-z0-9_-]{3,32}$/.test(x.name))) throw Error();
          const roster=new Map(m.members.map(x=>[x.id,x.name]));
          if ((m.host!==null && !roster.has(m.host)) || roster.get(room.identity.id)!==this.cfg.name) throw Error();
          this.roster=roster;
          if (room.leader!==m.host) {
            room.metrics.restart();
            room.votes.clear();
            room.player.restore();
            room.pending.clear();
            room.lastHost=null;
            room.restoring=null;
            room.clock=null;
            room.lastPing=0;
            room.req=null;
            room.outgoing=null;
            room.applyBusy=false;
          }
          for (const id of room.peers.keys()) if (!roster.has(id)) {
            room.peers.delete(id);
            room.ready.delete(id);
            room.votes.delete(id);
          }
          room.leader=m.host;
          if (room.isHost && this.saved) {
            room.restoring=this.saved;
            room.restoreStarted=Date.now();
          }
          this.saved=null;
          if(!this.connected){
            this.pendingPing=0;
            this.lastPulse=Date.now();
            room.restored();
          }
          room.status='online';
          this.connected=true;
          this.retry=0;
          room.connectingSince=0;
          room.readyAt=0;
          clearTimeout(timeout);
          room.sendPresence();
          room.update();
          if (room.restoring) room.restoreMark();
        } else if (m.op==='packet' && this.connected && this.roster.has(m.sender)) {
          const payload=await room.identity.unpack(m.body);
          if (!payload || payload.id!==m.sender || !this.active() || ws!==this.ws) return;
          if (payload.type==='presence') payload.data.name=this.roster.get(payload.id);
          if (!['kick','handoff'].includes(payload.type)) room.receive(payload);
        }
      }).catch(()=>{ if(this.active() && ws===this.ws) this.fail('영구 방 연결을 확인하세요. / Room connection failed.'); });
    };
    ws.onopen=()=>{ if(this.active() && ws===this.ws) this.wire({ticket:this.cfg.code}); };
    ws.onclose=event=>{
      clearTimeout(timeout);
      if (!this.active() || ws!==this.ws) return;
      this.connected=false;
      if (event.code===4003) return this.fail('입장권이 만료되었거나 멤버가 변경됐습니다. Rooms에서 새 입장권을 받으세요. / Get a new pass from Rooms.');
      if (event.code===4004) {
        const snap=room.player.snapshot();
        if (snap?.playing && !snap.ad && watchURL(snap.contentId) &&
            (snap.contentId===this.lastMark?.title || snap.contentId===room.lastHost?.d.contentId)) {
          try {room.player.video?.pause();} catch {}
        }
        return this.fail('다른 기기로 이어보기를 넘겼습니다. / Playback moved to another device.');
      }
      if (++this.retry>6) return this.fail('영구 방 연결 실패 · 새 입장권으로 참여해 주세요. / Rejoin from Rooms.');
      room.status='connecting';
      room.connectingSince ||= Date.now();
      room.interrupted();
      room.player.restore();
      room.update();
      this.timer=setTimeout(()=>this.reconnect(),Math.min(12000,1000*(2**(this.retry-1)))+Math.floor(Math.random()*250));
    };
  }
  reconnect() {
    if (!this.active() || this.ws?.readyState<2) return;
    clearTimeout(this.timer);
    this.connect().catch(()=>this.fail('영구 방에 다시 연결하지 못했습니다. / Could not reconnect.'));
  }
  fail(message) {
    if (!this.active()) return;
    this.room.leave();
    this.room.notice=message;
    this.room.update();
  }
  publish(topic,body) { this.wire({op:'packet',body}); }
  checkpoint(s,force=false) {
    const room=this.room;
    if (!room.isHost || room.restoring || !s || s.live || s.ad || s.buffering || !this.connected) return;
    const mark={title:s.contentId,time:s.time,playing:s.playing,duration:s.duration};
    if (!validMark(mark)) return;
    const now=Date.now();
    if (!force && this.lastMark?.title===mark.title && this.lastMark.playing===mark.playing &&
        Math.abs(this.lastMark.time-mark.time)<5 && now-this.lastSave<4000) return;
    if (this.wire({op:'save', mark})) { this.lastSave=now; this.lastMark=mark; }
  }
  end(force, handover=false) {
    this.closed=true;
    clearTimeout(this.timer);
    this.wire({op:handover?'navigate':'close'});
    this.ws?.close();
  }
}
