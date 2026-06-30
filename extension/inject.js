// 2gather — page-context bridge (MAIN world), universal edition
//
// Runs inside the page so it can reach player internals that aren't exposed to the
// isolated content-script world. It works on ANY site by driving the underlying
// HTML5 <video> element, and transparently detects HLS / DASH streams (native or
// via hls.js / dash.js / shaka / video.js) so that live streams can be aligned to
// the same wall-clock position across everyone in the room.
//
// It:
//   * exposes play / pause / seek / seekEpoch / getState to the content script
//   * reports the user's local play / pause / seek actions back to the content script
//   * tags every report with the detected stream kind, live flag and (when known)
//     the absolute playback epoch so live HLS/DASH streams sync to the same moment
//
// Communication with content.js happens over window.postMessage with a namespaced
// envelope so we never collide with the host page's own messaging.
(() => {
  // Guard against double-injection: the script may be present both declaratively
  // (manifest content_scripts) and programmatically (popup's on-demand inject).
  if (window.__2gatherPageBridgeLoaded) return;
  window.__2gatherPageBridgeLoaded = true;

  const FROM_PAGE = '2gather-page';
  const FROM_CONTENT = '2gather-content';

  // ---------------------------------------------------------------------------
  // Video element discovery
  // ---------------------------------------------------------------------------
  // Pages can have several <video> tags (ads, previews, backgrounds, recommendation
  // thumbnails). We must lock onto the *main content* video and keep it even when it
  // gets paused — otherwise pausing the main video could make us flip to some other
  // still-playing decorative video, which would make us report isPlaying:true while
  // the user is actually paused.
  let activeVideo = null;

  function usable(v) {
    return !!(v && v.isConnected && (v.readyState > 0 || v.currentSrc || v.src));
  }

  function scoreVideo(v) {
    const r = v.getBoundingClientRect();
    const area = Math.max(0, r.width) * Math.max(0, r.height);
    const playing = v.paused ? 0 : 1e6;
    const dur = isFinite(v.duration) ? v.duration : v.duration === Infinity ? 1e5 : 0;
    // Area dominates so a tiny background/autoplay clip can't hijack selection away
    // from the (possibly paused) main content video.
    return area * 10 + playing + dur;
  }

  function getVideoEl() {
    // Sticky: keep the chosen element while it's still valid. We only re-pick when it
    // has been removed from the DOM (e.g. the user navigated to a different title).
    if (usable(activeVideo)) return activeVideo;
    const vids = [...document.querySelectorAll('video')].filter(usable);
    if (!vids.length) {
      activeVideo = document.querySelector('video') || null;
      return activeVideo;
    }
    activeVideo = vids.length === 1 ? vids[0] : vids.slice().sort((a, b) => scoreVideo(b) - scoreVideo(a))[0];
    return activeVideo;
  }

  // ---------------------------------------------------------------------------
  // Optional native player APIs (best-effort enhancements)
  // ---------------------------------------------------------------------------
  // Netflix exposes a richer player API; prefer it when present.
  function getNetflixPlayer() {
    try {
      const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.();
      const vp = api?.videoPlayer;
      if (!vp) return null;
      const ids = vp.getAllPlayerSessionIds?.() || [];
      const id = ids.find((x) => String(x).includes('watch')) || ids[0];
      if (!id) return null;
      return vp.getVideoPlayerBySessionId(id);
    } catch {
      return null;
    }
  }

  // hls.js / dash.js instances aren't registered globally by the libraries, but
  // many sites stash them on a handful of predictable globals. Best-effort scan.
  function getHlsInstance() {
    const cands = [window.hls, window.Hls && window.Hls.instance, window.player && window.player.hls, window._hls];
    for (const c of cands) {
      if (c && ('playingDate' in c || typeof c.media !== 'undefined')) return c;
    }
    return null;
  }

  function getDashInstance() {
    const cands = [window.player, window.dashPlayer, window.dashjsPlayer, window.mediaPlayer];
    for (const c of cands) {
      if (c && typeof c.timeAsUTC === 'function' && typeof c.isDynamic === 'function') return c;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Stream classification
  // ---------------------------------------------------------------------------
  function srcOf(v) {
    return (v && (v.currentSrc || v.src)) || '';
  }

  /**
   * Identifies *what* is being watched, so members aren't yanked around by a host
   * who is on a different title. Currently scoped to Netflix (the watch URL carries
   * a stable movie id); returns null elsewhere so other sites sync as before.
   */
  function getContentId() {
    try {
      if (/(^|\.)netflix\.com$/.test(location.hostname)) {
        const m = location.pathname.match(/\/watch\/(\d+)/);
        return m ? 'nf:' + m[1] : null;
      }
    } catch {}
    return null;
  }

  /** 'hls' | 'dash' | 'progressive' | 'native' | 'none' */
  function detectKind() {
    const v = getVideoEl();
    if (!v) return 'none';
    const src = srcOf(v);
    if (/\.m3u8(\?|#|$)/i.test(src)) return 'hls';
    if (/\.mpd(\?|#|$)/i.test(src)) return 'dash';
    // Library-driven playback usually swaps src for a blob: URL via MSE.
    if (getHlsInstance() || window.Hls) return 'hls';
    if (getDashInstance() || window.dashjs) return 'dash';
    if (window.shaka) return 'dash';
    if (window.videojs) return 'hls';
    if (/^blob:/i.test(src)) return 'native';
    if (src) return 'progressive';
    return 'native';
  }

  function isLive() {
    const v = getVideoEl();
    if (!v) return false;
    if (v.duration === Infinity) return true;
    try {
      const hls = getHlsInstance();
      if (hls && hls.levels && hls.currentLevel != null && hls.levels[hls.currentLevel]?.details?.live) return true;
      const dash = getDashInstance();
      if (dash && dash.isDynamic()) return true;
    } catch {}
    // Heuristic: a seekable range that keeps sliding with no fixed duration.
    if (!isFinite(v.duration) && v.seekable && v.seekable.length) return true;
    return false;
  }

  // ---------------------------------------------------------------------------
  // Time helpers
  // ---------------------------------------------------------------------------
  /** Current playback time in milliseconds (local timeline). */
  function currentTime() {
    const p = getNetflixPlayer();
    if (p && typeof p.getCurrentTime === 'function') return p.getCurrentTime();
    const v = getVideoEl();
    return v ? Math.round(v.currentTime * 1000) : 0;
  }

  /**
   * Absolute epoch (ms since 1970) of the current playback position, when the
   * stream carries wall-clock timing. This is what lets live HLS/DASH streams be
   * aligned to the *same moment* across clients, since their local currentTime is
   * relative to each client's own buffer window. Returns null when unknown.
   */
  function currentEpoch() {
    const v = getVideoEl();
    if (!v) return null;
    try {
      const hls = getHlsInstance();
      if (hls && hls.playingDate instanceof Date && !isNaN(hls.playingDate.getTime())) {
        return hls.playingDate.getTime();
      }
      const dash = getDashInstance();
      if (dash) {
        const t = dash.timeAsUTC();
        if (typeof t === 'number' && isFinite(t) && t > 0) return Math.round(t * 1000);
      }
      // Native HLS (Safari/iOS/some Chromium builds) exposes the program date.
      if (typeof v.getStartDate === 'function') {
        const d = v.getStartDate();
        if (d instanceof Date && !isNaN(d.getTime())) return d.getTime() + Math.round(v.currentTime * 1000);
      }
    } catch {}
    return null;
  }

  function isPlaying() {
    const v = getVideoEl();
    return v ? !v.paused : false;
  }

  // ---------------------------------------------------------------------------
  // Playback controls
  // ---------------------------------------------------------------------------
  function play() {
    const p = getNetflixPlayer();
    if (p && typeof p.play === 'function') return p.play();
    const v = getVideoEl();
    if (v) { const r = v.play(); if (r && r.catch) r.catch(() => {}); }
  }

  function pause() {
    const p = getNetflixPlayer();
    if (p && typeof p.pause === 'function') return p.pause();
    getVideoEl()?.pause();
  }

  /** Seek to an absolute time in milliseconds on the local timeline. */
  function seek(ms) {
    const target = Number(ms) || 0;
    const p = getNetflixPlayer();
    if (p && typeof p.seek === 'function') return p.seek(target);
    const v = getVideoEl();
    if (v) v.currentTime = target / 1000;
  }

  /**
   * Seek so that the current playback position maps to the given absolute epoch.
   * Used for live streams: we convert the target epoch into a local-timeline
   * offset using our own (epoch, currentTime) reference, which advance 1:1 inside
   * the live window. Falls back to no-op if we can't establish a reference.
   */
  function seekEpoch(epoch) {
    const target = Number(epoch);
    if (!isFinite(target)) return;
    const curEpoch = currentEpoch();
    if (curEpoch == null) return; // can't map — caller should fall back to seek()
    const localTarget = currentTime() + (target - curEpoch);
    seek(localTarget);
  }

  // ---------------------------------------------------------------------------
  // Bridge messaging
  // ---------------------------------------------------------------------------
  function snapshot(event) {
    return {
      source: FROM_PAGE,
      event,
      isPlaying: isPlaying(),
      time: currentTime(),
      kind: detectKind(),
      live: isLive(),
      epoch: currentEpoch(),
      contentId: getContentId(),
    };
  }

  function postState() {
    window.postMessage(snapshot('state'), '*');
  }

  // ---- Receive commands from the content script ------------------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const data = e.data;
    if (!data || data.source !== FROM_CONTENT) return;

    try {
      switch (data.cmd) {
        case 'play':
          play();
          break;
        case 'pause':
          pause();
          break;
        case 'seek':
          seek(data.time);
          break;
        case 'seekEpoch':
          seekEpoch(data.epoch);
          break;
        case 'getState':
          postState();
          break;
      }
    } catch {
      // Player APIs vary across sites; never throw out of the bridge.
    }
  });

  // ---- Report local user actions back to the content script ------------------
  let videoEl = null;
  const listeners = [];

  function attachVideoListeners() {
    const v = getVideoEl();
    if (!v || v === videoEl) return;

    // Detach from the previous element if it was swapped out.
    if (videoEl) {
      for (const [el, type, fn] of listeners) {
        try { el.removeEventListener(type, fn); } catch {}
      }
      listeners.length = 0;
    }
    videoEl = v;

    const report = (event) => window.postMessage(snapshot(event), '*');
    const on = (type, event) => {
      const fn = () => report(event);
      v.addEventListener(type, fn);
      listeners.push([v, type, fn]);
    };

    on('play', 'play');
    on('pause', 'pause');
    on('seeked', 'seek');
  }

  // Players swap the <video> element across titles, so keep re-attaching.
  attachVideoListeners();
  const watcher = setInterval(attachVideoListeners, 2000);
  window.addEventListener('beforeunload', () => clearInterval(watcher));

  // Let the content script know the page bridge is ready.
  window.postMessage({ source: FROM_PAGE, event: 'ready' }, '*');
})();
