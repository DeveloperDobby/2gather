const DEFAULT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
class Room {
  constructor(player, update, opener = null) {
    this.player = player;
    this.update = update;
    this.opener = opener;
    this.gen = 0;
    this.metrics = new SessionMetrics();
    this.disconnected=false;
    this.networkOffline=false;
    this.status = 'offline';
    this.peers = new Map();
    this.pending = new Map();
    this.clock = null;
    this.leader = null;
    this.term = 0;
    this.req = null;
    this.outgoing = null;
    this.notice = '';
    this.timer = null;
    this.tx = Promise.resolve();
    this.rx = Promise.resolve();
    this.applyBusy = false;
    this.resetSocial();
  }
  resetSocial() {
    this.chat = [];
    this.queue = [];
    this.queueRev = 0;
    this.queueOwner = null;
    this.kicked = new Set();
    this.ready = new Map();
    this.lastSocial = new Map();
    this.lastPost = 0;
    this.lastReminder=0;
    this.votes = new Map();
    this.choice = null;
    this.lastVote = 0;
    this.networkOffline=false;
    this.disconnected=false;
    this.transportNotice='';
    this.lastTick=0;
  }
  post(type, value) {
    if (this.status !== 'online') return false;
    const text = type === 'chat' ? cleanText(value, 300) : reactions.includes(value) ? value : '';
    if (!text) return false;
    const now = Date.now();
    if (now - (this.lastPost || 0) < 500) return false;
    this.lastPost = now;
    this.addChat(this.cfg.name, text, type);
    this.send(type, {
      text
    });
    this.update();
    return true;
  }
  addChat(name, text, type) {
    this.chat.push({
      name,
      text,
      type,
      at: Date.now()
    });
    if (this.chat.length > 100) this.chat.shift();
  }
  queueChange(action, value) {
    if (!this.isHost || this.status !== 'online') return false;
    if (action === 'add') {
      const item = queueItem(value);
      if (!item || this.queue.length >= 15) return false;
      this.queue.push(item);
    } else if (action === 'remove') {
      if (!Number.isInteger(value) || value < 0 || value >= this.queue.length) return false;
      this.queue.splice(value, 1);
    } else return false;
    this.queueRev++;
    this.votes.clear();
    this.choice=null;
    this.broadcastQueue();
    this.update();
    return true;
  }
  // A vote references a canonical title in the current signed host queue.
  ballot(index){
    if(!Number.isInteger(index)||index<0||index>=this.queue.length)return null;
    const item=this.queue[index],id=watchIdAt(item.url);
    if(!id)return null;
    return {id,index,term:this.term,rev:this.queueRev};
  }
  vote(index){
    const vote=this.ballot(index);
    if(!vote || !this.identity || !this.leader || this.status!=='online' ||
        Date.now()-this.lastVote<500)return false;
    this.lastVote=Date.now();
    this.votes.set(this.identity.id,index);
    this.send('vote',vote);
    this.update();
    return true;
  }
  choose(index){
    const vote=this.ballot(index);
    if(!vote || this.status!=='online' || !this.isHost)return false;
    this.choice={...vote,name:this.queue[index].title,expires:Date.now()+90000};
    this.broadcastQueue();
    this.update();
    return true;
  }
  ballotMessage(sender,type,data,ts){
    const vote=this.ballot(data.index);
    if(!vote || vote.id!==data.id || vote.term!==data.term || vote.rev!==data.rev)return;
    if(type==='vote'){
      if(this.votes.get(sender)===data.index)return;
      this.votes.set(sender,data.index);
    }else{
      if(sender!==this.leader||!finite(ts)||!finite(data.expires)||data.expires<=Date.now()||
          data.expires-ts>90500||data.expires>Date.now()+95000)return;
      this.choice={...vote,name:this.queue[data.index].title,expires:data.expires};
    }
    this.update();
  }
  broadcastQueue() {
    if (this.isHost) this.send('queue', {
      term: this.term,
      rev: this.queueRev,
      items: this.queue
    });
    if (this.isHost && this.choice?.expires>Date.now() && this.ballot(this.choice.index)?.id===this.choice.id)
      this.send('choice',this.choice);
  }
  kick(id) {
    if (this.cfg?.managed || !this.isHost || !this.peers.has(id) || id === this.identity.id) return false;
    this.kicked.add(id);
    this.peers.delete(id);
    this.ready.delete(id);
    this.votes.delete(id);
    this.send('kick', {
      to: id,
      term: this.term
    });
    this.notice = 'Participant removed; rotate invite to prevent rejoin / 퇴장 처리. 재입장 방지를 위해 코드 변경 필요';
    this.update();
    return true;
  }
  async join(cfg, { autoOpen = false, resume = null, useRoute = false } = {}) {
    this.leave();
    const g = this.gen;
    this.metrics = new SessionMetrics(cfg.managed?'rooms':'mqtt');
    this.metrics.restart();
    this.opener?.arm(autoOpen && !resume);
    this.expectedHost = cfg.managed || resume?.switching ? null : resume?.host || null;
    this.expectedTitle = resume?.title || null;
    this.waitStarted = Date.now();
    this.status = 'connecting';
    this.update();
    try {
      if (!globalThis.isSecureContext || !crypto.subtle) throw Error('HTTPS is required / HTTPS 필요');
      if (!validBroker(cfg.broker)) throw Error('WSS broker required');
      if (cfg.password && !cfg.username) throw Error('MQTT 사용자 이름을 입력해 주세요. / Broker username required with password.');
      if (cfg.managed) {
        if (!validInvite(cfg.code) || new URL(cfg.broker).pathname !== '/rooms') throw Error('Invalid pass');
        this.cfg = {...cfg};
        this.routePending=!!(useRoute || resume?.routeKey);
        if (this.routePending && !this.route) throw Error('Connect required');
        this.inheritedRoute=resume?.routeKey || null;
        this.connectingSince=Date.now();
        this.client = new ManagedClient(this,this.cfg,g);
        this.timer=setInterval(()=>this.tick(),1000);
        await this.client.connect();
        return;
      }
      const ident = await identity(cfg.code);
      if (g !== this.gen) return;
      const needsRoute = !!(useRoute || resume?.routeKey);
      if (needsRoute && !this.route) throw Error('Connect 확장 프로그램이 필요합니다.');
      let routeStart;
      this.routePending = needsRoute;
      this.inheritedRoute = resume?.routeKey || null;
      if (needsRoute) this.connectingSince = Date.now();
      this.identity = ident;
      this.cfg = cfg;
      this.joined = Date.now();
      this.client = mqtt.connect(cfg.broker, {
        clientId: '2g2_' + b64(bytes(12)),
        clean: true,
        reconnectPeriod: 3000,
        connectTimeout: 10000,
        keepalive: 20,
        // Keepalive should work without a blob worker in an isolated extension.
        timerVariant: 'native',
        username: cfg.username || undefined,
        password: cfg.password || undefined,
        queueQoSZero: false
      });
      const c = this.client;
      const active = () => g === this.gen && c === this.client;
      c.on('connect', () => {
        if (!active()) return;
        this.status = 'connecting';
        c.subscribe(this.identity.topic, {
          qos: 0
        }, async (err, granted) => {
          if (!active()) return;
          if (err || granted?.some(entry => entry.qos >= 128)) {
            if (needsRoute) this.leave();
            this.notice = '방 연결을 승인받지 못했습니다. / Subscribe failed';
            this.update();
            return;
          }
          if (needsRoute) {
            try {
              // Subscribe first. No playback signals are handled until the
              // local route is confirmed. A reconnect reuses the same lease.
              routeStart ||= this.route.begin(this.inheritedRoute);
              await routeStart;
            } catch (e) {
              if (!active()) return;
              this.leave();
              this.notice = e.message;
              this.update();
              return;
            }
            if (!active() || !c.connected) return;
            this.inheritedRoute = null;
            this.routePending = false;
          }
          this.status = 'online';
          this.restored();
          this.connectingSince = 0;
          this.readyAt = Date.now() + 1500;
          if (!this.expectedHost) this.waitStarted = Date.now();
          this.peers.clear();
          this.ready.clear();
          this.pending.clear();
          this.clock = null;
          this.lastPing = 0;
          this.lastHost = null;
          this.sendPresence();
          this.update();
        });
      });
      c.on('message', (topic, buf, packet) => {
        if (!active() || topic !== this.identity.topic || packet?.retain || buf.length > 16000) return;
        const raw = buf.toString();
        this.rx = this.rx.catch(() => {}).then(async () => {
          if (!active() || this.status !== 'online') return;
          const m = await this.identity.unpack(raw);
          if (active() && m && this.status === 'online') this.receive(m);
        });
      });
      for (const event of ['close', 'offline', 'reconnect']) c.on(event, () => {
        if (!active()) return;
        this.interrupted();
        this.status = 'connecting';
        this.connectingSince ||= Date.now();
        this.player.restore();
        this.update();
      });
      c.on('error', e => {
        if (active()) {
          this.notice = 'MQTT: ' + String(e.message).slice(0, 160);
          this.update();
        }
      });
      this.timer = setInterval(() => this.tick(), 1000);
    } catch (e) {
      if (g === this.gen) {
        this.leave();
        this.notice = String(e.message);
        this.update();
      }
    }
  }
  leave({ navigating = false } = {}) {
    if (this.cfg?.managed && this.isHost && !this.opener?.opening)
      this.client?.checkpoint(this.player.snapshot(),true);
    const handover=navigating && !!this.opener?.committed;
    this.restoring=null;
    this.restoreBusy=false;
    this.gen++;
    if (this.inheritedRoute) this.route?.call('end',{key:this.inheritedRoute}).catch(() => {});
    this.inheritedRoute = null;
    this.routePending = false;
    this.route?.stop(navigating && !!this.opener?.committed);
    this.connectingSince = 0;
    this.opener?.reset(navigating);
    this.expectedHost = null;
    this.expectedTitle = null;
    this.waitStarted = 0;
    this.applyBusy = false;
    this.waitingVideo = 0;
    clearInterval(this.timer);
    this.timer = null;
    const c = this.client;
    this.client = null;
    if (c) try {
      c.end(true,handover);
    } catch {}
    this.player.restore();
    this.peers.clear();
    this.pending.clear();
    this.identity = null;
    this.cfg = null;
    this.status = 'offline';
    this.leader = null;
    this.term = 0;
    this.clock = null;
    this.req = null;
    this.outgoing = null;
    this.notice = '';
    this.resetSocial();
    this.lastHost = null;
    this.lastPing = 0;
    this.drift = null;
    this.tx = Promise.resolve();
    this.rx = Promise.resolve();
    this.update();
  }
  send(type, data) {
    const g = this.gen,
      c = this.client,
      i = this.identity;
    if (!i || !c || this.status !== 'online') return;
    this.tx = this.tx.catch(() => {}).then(async () => {
      if (g !== this.gen || !c.connected || this.status !== 'online') return;
      const payload = await i.pack(type, data);
      if (g === this.gen && c.connected && this.status === 'online') c.publish(i.topic, payload, {
        qos: 0,
        retain: false
      });
    });
  }
  sendPresence() {
    if (!this.identity) return;
    this.send('presence', {
      name: this.cfg.name,
      joined: this.joined,
      leader: this.leader,
      term: this.term
    });
  }
  get isHost() {
    return !!this.identity && this.leader === this.identity.id;
  }
  members() {
    return this.identity ? [{
      id: this.identity.id,
      name: this.cfg.name,
      joined: this.joined,
      leader: this.leader,
      term: this.term
    }, ...this.peers.values()] : [];
  }
  elect() {
    if (this.cfg?.managed) return;
    if (this.status !== 'online' || Date.now() < this.readyAt) return;
    // During the same-tab transition, confirm the original host before applying
    // anything. A delayed subscription must not turn the follower into a host.
    if (this.expectedHost) {
      const known = this.peers.get(this.expectedHost);
      if (known && known.leader === this.expectedHost) {
        this.leader = known.id;
        this.term = known.term;
      }
      return;
    }
    const members = this.members(),
      ids = new Set(members.map(p => p.id));
    let next = this.leader,
      term = this.term;
    if (next && ids.has(next)) {
      const known = members.find(p => p.id === next);
      if (known && known.term > term && validId(known.leader) && ids.has(known.leader)) {
        next = known.leader;
        term = known.term;
      }
      // Resolve simultaneous initial elections; do not accept arbitrary member term claims.
      if (term === 0) {
        const competing = members.filter(p => p.id === p.leader && p.term === 0 && p.joined <= this.joined);
        if (competing.length > 1 && competing.some(p => p.id === next)) next = chooseLeader(competing);
      }
    } else {
      const claims = members.filter(p => p.id === p.leader && p.term >= term);
      const max = claims.length ? Math.max(...claims.map(p => p.term)) : term;
      next = chooseLeader(claims.filter(p => p.term === max)) || chooseLeader(members);
      term = max;
    }
    if (next !== this.leader) {
      this.player.restore();
      this.applyBusy = false;
      this.waitingVideo = 0;
      this.clock = null;
      this.pending.clear();
      this.lastPing = 0;
      this.lastHost = null;
      this.req = null;
      this.outgoing = null;
      this.drift = null;
      // With a slow first heartbeat, a new member may briefly elect itself
      // before seeing the established host. Wait for a real local video.
      if (next === this.identity?.id && this.peers.size) this.opener?.reset();
    }
    this.term = term;
    this.leader = next;
  }
  interrupted(){
    if(!this.disconnected)this.metrics.restart(true);
    this.disconnected=true;
    this.connectingSince ||= Date.now();
    this.lastHost=null;
    this.applyBusy=false;
    this.pending.clear();
    this.clock=null;
    this.lastPing=0;
    this.drift=null;
    this.transportNotice=this.cfg?.managed?'rooms':'mqtt';
  }
  restored(){
    this.disconnected=false;
    this.transportNotice='';
    this.networkOffline=false;
    if(this.notice.startsWith('MQTT:'))this.notice='';
  }
  tick() {
    const now = Date.now();
    if(this.lastTick && now-this.lastTick>12000){
      this.lastHost=null;
      this.clock=null;
      this.pending.clear();
      this.lastPing=0;
      this.metrics.restart();
      this.player.restore();
      if(!this.cfg?.managed)this.readyAt=now+2500;
    }
    this.lastTick=now;
    if(this.cfg?.managed)this.client?.heartbeat?.();
    if(this.choice && now>=this.choice.expires)this.choice=null;
    if (this.expectedHost && now - this.waitStarted > 20000) {
      this.leave();
      this.notice = '방장 연결을 확인하지 못했습니다. 다시 참여해 주세요. / Host unavailable. Rejoin the room.';
      this.update();
      return;
    }
    if ((this.routePending || this.route?.key) && this.connectingSince && now - this.connectingSince > 30000) {
      this.leave();
      this.notice = '방 연결 시간이 초과되어 중계 경로 복원을 요청했습니다.';
      this.update();
      return;
    }
    this.route?.check();
    this.opener?.checkNavigation();
    if (this.status !== 'online' || this.opener?.opening || this.networkOffline) return;
    for (const [id, p] of this.peers) if (now - p.seen > 12000) {
      this.peers.delete(id);
      this.ready.delete(id);
      this.votes.delete(id);
      this.lastSocial.delete(id);
    }
    for (const [id, t] of this.pending) if (now - t > 6000) this.pending.delete(id);
    if (this.req && now - this.req.at > 20000) this.req = null;
    if (this.outgoing && now - this.outgoing > 20000) {
      this.outgoing = null;
      this.notice = 'Request timed out / 요청 만료';
    }
    this.elect();
    this.sendPresence();
    const snap = this.player.snapshot();
    this.send('ready', {
      state: this.localReadiness(snap),
      contentId: snap?.contentId || null,
      platform: snap?.platform || 'HTML5'
    });
    if(now-this.lastReminder>5000 && this.identity && this.votes.has(this.identity.id)){
      const vote=this.ballot(this.votes.get(this.identity.id));
      if(vote)this.send('vote',vote);
      this.lastReminder=now;
    }
    if (this.isHost) {
      if (this.restoring) this.restoreMark();
      this.publishState();
      if (now % 5000 < 1100) this.broadcastQueue();
    } else if (this.leader && now - this.lastPing > 4000) {
      this.lastPing = now;
      const nonce = b64(bytes(12));
      this.pending.set(nonce, now);
      this.send('ping', {
        to: this.leader,
        nonce,
        t0: now
      });
    }
    this.update();
  }
  async restoreMark(gesture=false) {
    const m=this.restoring;
    if (!m || !this.isHost || this.restoreBusy || this.opener?.opening) return;
    if (this.opener?.openSaved(this,m)) return;
    const s=this.player.snapshot();
    if (!s || s.contentId!==m.title || s.ad || s.live || !finite(s.duration) ||
        Math.abs(m.duration-s.duration)>3 || !s.ranges.some(([a,b])=>m.time>=a&&m.time<=b)) {
      if (Date.now()-this.restoreStarted>20000) {
        this.notice='저장한 작품과 재생 가능 여부를 확인하세요. / Check the saved title and player.';
        this.update();
      }
      return;
    }
    if (s.needsGesture && !gesture) return;
    this.restoreBusy=true;
    try {
      await this.player.apply({playing:m.playing,seek:m.time,rate:1},gesture);
      if (this.restoring!==m) return;
      if (!this.player.blocked && !this.player.failed) {
        this.restoring=null;
        this.notice='';
      }
      this.update();
    } finally {
      this.restoreBusy=false;
    }
  }
  publishState() {
    if (!this.isHost || this.status !== 'online' || this.restoring || this.networkOffline || this.opener?.opening) return;
    const s = this.player.snapshot();
    if (s && !(s.platform === 'Netflix' && !watchURL(s.contentId))) {
      if (this.opener?.until) this.opener.reset();
      if (this.cfg?.managed) this.client.checkpoint(s);
      delete s.ranges;
      delete s.needsGesture;
      delete s.failed;
      this.send('state', {
        ...s,
        at: Date.now(),
        term: this.term
      });
    }
  }
  onPlayer() {
    if (this.isHost) this.publishState();
    else this.update();
  }
  localReadiness(snap) {
    if (this.waitingVideo && Date.now() - this.waitingVideo > 20000 && !snap) return 'unavailable';
    if (!this.isHost && this.lastHost){
      const reason=playbackIssue(snap,this.lastHost.d,this.waitingVideo?Date.now()-this.waitingVideo:0);
      if(['title','edition'].includes(reason))return reason;
    }
    return readiness(snap);
  }
  receive(m) {
    const d = m.data,
      now = Date.now();
    if (this.kicked.has(m.id)) return;
    if (m.type === 'presence') {
      if (typeof d.name !== 'string' || d.name.length > 40 || !finite(d.joined) || Math.abs(d.joined - m.ts) > 86400000 * 365 || !Number.isSafeInteger(d.term) || d.term < 0 || d.term > 1000000 || !(d.leader === null || validId(d.leader))) return;
      if (this.peers.size >= 100 && !this.peers.has(m.id)) return;
      this.peers.set(m.id, {
        id: m.id,
        name: d.name,
        joined: this.peers.get(m.id)?.joined ?? d.joined,
        leader: d.leader,
        term: d.term,
        seen: now
      });
      this.elect();
      this.update();
      return;
    }
    if (m.type === 'depart') {
      this.peers.delete(m.id);
      this.votes.delete(m.id);
      this.ready.delete(m.id);
      this.lastSocial.delete(m.id);
      if (this.req?.id === m.id) this.req = null;
      this.elect();
      this.update();
      return;
    }
    if (!this.peers.has(m.id) || Date.now() < this.readyAt) return;
    if (m.type==='vote'||m.type==='choice') {
      this.ballotMessage(m.id,m.type,d,m.ts);
      return;
    }
    if (m.type === 'chat' || m.type === 'reaction') {
      const text = m.type === 'chat' ? cleanText(d.text, 300) : reactions.includes(d.text) ? d.text : '';
      if (!text || now - (this.lastSocial.get(m.id) || 0) < 400) return;
      this.lastSocial.set(m.id, now);
      this.addChat(this.peers.get(m.id).name, text, m.type);
      this.update();
      return;
    }
    if (m.type === 'ready') {
      if (!['no-video', 'ad', 'buffering', 'ready', 'tap-to-play', 'unavailable','title','edition'].includes(d.state) || !(d.contentId === null || typeof d.contentId === 'string' && d.contentId.length <= 150)) return;
      this.ready.set(m.id, {
        state: d.state,
        contentId: d.contentId,
        platform: cleanText(d.platform, 30)
      });
      this.update();
      return;
    }
    if (m.type === 'queue' && m.id === this.leader && d.term === this.term && Number.isSafeInteger(d.rev) && d.rev >= 0 && Array.isArray(d.items) && d.items.length <= 15) {
      if (this.queueOwner === m.id && d.rev < this.queueRev) return;
      const items = d.items.map(queueItem);
      if (items.some(x => !x)) return;
      if(this.queueOwner!==m.id || this.queueRev!==d.rev){
        this.votes.clear();
        if(this.queueOwner===m.id)this.choice=null;
      }
      this.queue = items;
      this.queueRev = d.rev;
      this.queueOwner = m.id;
      this.update();
      return;
    }
    if (m.type === 'kick' && m.id === this.leader && d.term === this.term && validId(d.to)) {
      if (d.to === this.identity.id) {
        this.leave();
        this.notice = 'Removed by host / 방장에 의해 퇴장';
        this.update();
      } else {
        this.kicked.add(d.to);
        this.peers.delete(d.to);
        this.ready.delete(d.to);
        this.update();
      }
      return;
    }
    if (m.type === 'ping' && this.isHost && d.to === this.identity.id && typeof d.nonce === 'string' && d.nonce.length < 40 && finite(d.t0)) {
      this.send('pong', {
        to: m.id,
        nonce: d.nonce,
        t0: d.t0,
        t1: now,
        t2: Date.now()
      });
      return;
    }
    if (m.type === 'pong' && m.id === this.leader && d.to === this.identity.id && this.pending.get(d.nonce) === d.t0) {
      this.pending.delete(d.nonce);
      const sample = clockSample(d.t0, d.t1, d.t2, now);
      if (sample) this.clock = this.clock ? {
        rtt: 0.7 * this.clock.rtt + 0.3 * sample.rtt,
        offset: 0.7 * this.clock.offset + 0.3 * sample.offset
      } : sample;
      this.update();
      return;
    }
    if (m.type === 'request' && this.isHost && d.to === this.identity.id) {
      this.req = {
        id: m.id,
        name: this.peers.get(m.id).name,
        at: now
      };
      this.update();
      return;
    }
    if (m.type === 'deny' && m.id === this.leader && d.to === this.identity.id) {
      this.outgoing = null;
      this.notice = 'Request denied / 요청 거절';
      this.update();
      return;
    }
    if (m.type === 'handoff' && m.id === this.leader && validId(d.to) && (d.to === this.identity.id || this.peers.has(d.to)) && d.term === this.term + 1) {
      this.opener?.reset();
      this.expectedHost = null;
      this.expectedTitle = null;
      this.lastHost = null;
      this.applyBusy = false;
      this.waitingVideo = 0;
      this.term = d.term;
      this.leader = d.to;
      this.outgoing = null;
      this.req = null;
      this.clock = null;
      this.pending.clear();
      this.lastPing = 0;
      this.player.restore();
      this.sendPresence();
      this.update();
      return;
    }
    if (m.type === 'state' && this.status === 'online' && m.id === this.leader && !this.isHost &&
        d.term === this.term && finite(d.at) && Math.abs(d.at - m.ts) < 10000 &&
        finite(d.time) && d.time >= 0 && typeof d.playing === 'boolean' &&
        typeof d.live === 'boolean' && typeof d.buffering === 'boolean') {
      if(this.networkOffline)return;
      const age = now + (this.clock?.offset || 0) - d.at;
      if (age > 5000 || age < -2000) {this.metrics.count('stale');return;}
      if (this.expectedHost) {
        if (m.id !== this.expectedHost || d.contentId !== this.expectedTitle) return;
        this.expectedHost = null;
        this.expectedTitle = null;
      }
      this.lastHost = { d, at: now, from: m.id, age };
      if (this.opener?.consider(this, d)) return;
      this.follow(d, age);
    }
  }
  retryPlayback() {
    if (this.restoring && this.isHost) return this.restoreMark(true);
    const s = this.lastHost;
    if (!s || this.status !== 'online' || this.isHost || s.from !== this.leader ||
        s.d.term !== this.term || !s.d.playing || s.d.buffering || this.opener?.opening) return;
    const age = s.age + Date.now() - s.at;
    if (age > 5000 || age < -2000) {
      this.notice = '새 재생 신호를 기다리는 중입니다. / Waiting for a fresh playback signal.';
      this.update();
      return;
    }
    return this.follow(s.d, age, true);
  }
  async follow(d, age, gesture = false) {
    // A newer pause can interrupt an unresolved play() promise.
    if (this.applyBusy && d.playing && !d.buffering && !gesture) return;
    const g = this.gen;
    const local = this.player.snapshot();
    if (!local && String(d.contentId).startsWith('nf:')) this.waitingVideo ||= Date.now();
    else this.waitingVideo = 0;
    const p = planSync(local, d, age);
    if(!gesture)this.metrics.capture(local,d,p);
    this.drift = p.drift ?? null;
    if (p.error) {
      this.applyBusy = false;
      this.player.restore();
      this.notice = this.waitingVideo ? '' : p.error;
      this.update();
      return;
    }
    const operation = Symbol('playback');
    this.applyBusy = operation;
    try {
      const result = await this.player.apply(p, gesture);
      if (g === this.gen && this.applyBusy === operation) {
        this.notice = result || '';
        this.update();
      }
    } finally {
      if (this.applyBusy === operation) this.applyBusy = false;
    }
  }
  request() {
    if (!this.isHost && this.leader && this.status === 'online') {
      this.outgoing = Date.now();
      this.send('request', {
        to: this.leader
      });
      this.update();
    }
  }
  respond(yes) {
    if (!this.isHost || !this.req) return;
    const to = this.req.id;
    this.req = null;
    if (!this.peers.has(to)) return;
    if (yes && this.cfg?.managed) {
      this.client.wire({op:'transfer',to});
      this.update();
      return;
    }
    if (yes) {
      this.send('handoff', {
        to,
        term: this.term + 1
      });
      this.term++;
      this.leader = to;
      this.player.restore();
      this.clock = null;
      this.pending.clear();
      this.lastPing = 0;
      this.sendPresence();
    } else this.send('deny', {
      to
    });
    this.update();
  }
  wake() {
    this.networkOffline=false;
    if (this.status === 'online') {
      this.restored();
      this.connectingSince=0;
      this.lastPing=0;
      this.tick();
    } else if (this.client && !this.client.connected && !this.routePending) {
      try {
        this.client.reconnect();
      } catch {}
    }
  }
}
