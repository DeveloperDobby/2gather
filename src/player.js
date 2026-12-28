// Direct isolated-world DOM adapter: no unauthenticated postMessage bridge.
class Player {
  constructor(onChange) {
    this.video = null;
    this.onChange = onChange;
    this.waiting = false;
    this.originalRate = null;
    this.lastApplied = null;
    this.blocked = false;
    this.failed = false;
    this.revision = 0;
    this.listeners = [];
  }
  candidates() {
    const found = [];
    const walk = (root, depth = 0) => {
      if (depth > 3) return;
      for (const v of root.querySelectorAll('video')) if (v.isConnected && (v.readyState > 0 || v.currentSrc || v.src || v.srcObject)) found.push(v);
      for (const f of root.querySelectorAll('iframe')) try {
        if (f.contentDocument) walk(f.contentDocument, depth + 1);
      } catch {}
    };
    walk(document);
    return found;
  }
  select() {
    const vs = this.candidates();
    if (this.video?.isConnected && vs.includes(this.video) && !this.video.error &&
        (vs.length === 1 || this.score(this.video) >= 16000)) return this.video;
    this.attach(vs.sort((a, b) => this.score(b) - this.score(a))[0] || null);
    return this.video;
  }
  score(v) {
    if (v.error) return -1;
    const r = v.getBoundingClientRect();
    return r.width * r.height + (v.paused ? 0 : 1000);
  }
  attach(v) {
    if (v === this.video) return;
    this.restore();
    for (const [el, t, f] of this.listeners) el.removeEventListener(t, f);
    this.listeners = [];
    this.video = v;
    this.waiting = false;
    if (!v) return;
    for (const t of ['play', 'pause', 'seeked', 'ratechange', 'waiting', 'playing', 'loadedmetadata', 'emptied', 'error']) {
      const f = () => {
        if (t === 'waiting') this.waiting = true;
        if (t === 'error') this.failed = true;
        if (['playing', 'loadedmetadata', 'emptied'].includes(t)) {
          this.blocked = false;
          this.failed = false;
        }
        if (['playing', 'pause', 'emptied', 'loadedmetadata'].includes(t)) this.waiting = false;
        this.onChange();
      };
      v.addEventListener(t, f);
      this.listeners.push([v, t, f]);
    }
  }
  info() {
    try {
      return platformInfo(this.video?.ownerDocument?.location?.href || location.href);
    } catch {
      return platformInfo(location.href);
    }
  }
  contentId() {
    return this.info().id;
  }
  isAd() {
    const v = this.video;
    if (!v) return false;
    const d = v.ownerDocument;
    const site=this.info().platform;
    if (site==='YouTube' && d.querySelector?.('.html5-video-player.ad-showing,.html5-video-player.ad-interrupting')) return true;
    if (!['Netflix','YouTube','CHZZK','SOOP'].includes(site)) return false;
    // Treat only explicit ad signals as a reason to suspend synchronization.
    // No click, seek, skip, removal or modification of ad elements.
    if (v.closest?.('[data-ad-playing="true"],[data-is-ad="true"]')) return true;
    if (site!=='Netflix') return false;
    const timer=d.querySelector?.('[data-uia="player-ads-countdown"],[data-uia="ads-countdown"]');
    return !!(timer && !timer.closest?.('[hidden],[aria-hidden="true"]') && timer.getClientRects?.().length);
  }
  snapshot() {
    const v = this.select();
    if (!v || v.error || !finite(v.currentTime) || v.readyState === 0) return null;
    const src = v.currentSrc || v.src || '';
    let epoch = null;
    try {
      const d = v.getStartDate?.();
      if (d && finite(d.getTime())) epoch = d.getTime() + v.currentTime * 1000;
    } catch {}
    const ranges = [];
    for (let i = 0; i < v.seekable.length; i++) ranges.push([v.seekable.start(i), v.seekable.end(i)]);
    return {
      time: v.currentTime,
      playing: !v.paused && !v.ended,
      buffering: !v.paused && (this.waiting || v.readyState < 3),
      rate: v.playbackRate,
      live: v.duration === Infinity || !finite(v.duration) && ranges.length > 0 || epoch !== null,
      epoch,
      kind: /\.m3u8(?:[?#]|$)/i.test(src) || epoch !== null ? 'hls' : /\.mpd(?:[?#]|$)/i.test(src) ? 'dash' : 'html5',
      contentId: this.contentId(),
      platform: this.info().platform,
      ad: this.isAd(),
      needsGesture: this.blocked && v.paused,
      failed: this.failed,
      duration: finite(v.duration) ? v.duration : null,
      ranges
    };
  }
  async apply(p, gesture = false) {
    const v = this.video;
    if (!v || p.error) return;
    const revision = this.revision;
    if (gesture) this.blocked = this.failed = false;
    if (p.playing && v.paused && (this.blocked || this.failed)) return;
    try {
      if (!p.playing && !v.paused) v.pause();
      if (p.seek !== null && !v.seeking) v.currentTime = p.seek;
      if (this.originalRate === null) this.originalRate = v.playbackRate;
      if (Math.abs(v.playbackRate - p.rate) > 0.005) {
        // A player that fixes playbackRate can still support play and pause.
        try {
          v.playbackRate = p.rate;
          this.lastApplied = p.rate;
        } catch {}
      }
      if (p.playing && v.paused) {
        // Call play synchronously on a retry click to retain user activation in Safari.
        const started = v.play();
        if (started?.then) await withDeadline(started, 8000);
      }
    } catch (e) {
      if (revision !== this.revision || v !== this.video || e?.name === 'AbortError') return;
      if (e?.name === 'NotAllowedError') this.blocked = true;
      else this.failed = true;
    }
  }
  restore() {
    this.revision++;
    this.blocked = false;
    this.failed = false;
    const v = this.video;
    if (v && this.originalRate !== null && this.lastApplied !== null && Math.abs(v.playbackRate - this.lastApplied) < 0.005) {
      try {
        v.playbackRate = this.originalRate;
      } catch {}
    }
    this.originalRate = null;
    this.lastApplied = null;
  }
  dispose() {
    this.attach(null);
  }
}
