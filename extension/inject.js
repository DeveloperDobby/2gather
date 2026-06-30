// 2gather — page-context bridge (MAIN world)
//
// Runs inside the Netflix page so it can reach Netflix's internal player API,
// which is not exposed to the isolated content-script world. It:
//   * exposes play / pause / seek / getState to the content script
//   * reports the user's local play / pause / seek actions back to the content script
//
// Communication with content.js happens over window.postMessage with a namespaced
// envelope so we never collide with Netflix's own messaging.
(() => {
  const FROM_PAGE = '2gather-page';
  const FROM_CONTENT = '2gather-content';

  // ---- Netflix player access -------------------------------------------------
  function getVideoPlayer() {
    try {
      const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.();
      const vp = api?.videoPlayer;
      if (!vp) return null;
      const ids = vp.getAllPlayerSessionIds?.() || [];
      // Prefer the active "watch" session.
      const id = ids.find((x) => String(x).includes('watch')) || ids[0];
      if (!id) return null;
      return vp.getVideoPlayerBySessionId(id);
    } catch {
      return null;
    }
  }

  function getVideoEl() {
    return document.querySelector('video');
  }

  /** Current playback time in milliseconds. */
  function currentTime() {
    const p = getVideoPlayer();
    if (p && typeof p.getCurrentTime === 'function') return p.getCurrentTime();
    const v = getVideoEl();
    return v ? Math.round(v.currentTime * 1000) : 0;
  }

  function isPlaying() {
    const v = getVideoEl();
    return v ? !v.paused : false;
  }

  function play() {
    const p = getVideoPlayer();
    if (p && typeof p.play === 'function') return p.play();
    getVideoEl()?.play();
  }

  function pause() {
    const p = getVideoPlayer();
    if (p && typeof p.pause === 'function') return p.pause();
    getVideoEl()?.pause();
  }

  /** Seek to an absolute time in milliseconds. */
  function seek(ms) {
    const p = getVideoPlayer();
    if (p && typeof p.seek === 'function') return p.seek(ms);
    const v = getVideoEl();
    if (v) v.currentTime = ms / 1000;
  }

  function postState() {
    window.postMessage(
      { source: FROM_PAGE, event: 'state', isPlaying: isPlaying(), time: currentTime() },
      '*'
    );
  }

  // ---- Receive commands from the content script ------------------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const data = e.data;
    if (!data || data.source !== FROM_CONTENT) return;

    switch (data.cmd) {
      case 'play':
        play();
        break;
      case 'pause':
        pause();
        break;
      case 'seek':
        seek(Number(data.time) || 0);
        break;
      case 'getState':
        postState();
        break;
    }
  });

  // ---- Report local user actions back to the content script ------------------
  let videoEl = null;
  function attachVideoListeners() {
    const v = getVideoEl();
    if (!v || v === videoEl) return;
    videoEl = v;

    const report = (event) =>
      window.postMessage(
        { source: FROM_PAGE, event, isPlaying: !v.paused, time: currentTime() },
        '*'
      );

    v.addEventListener('play', () => report('play'));
    v.addEventListener('pause', () => report('pause'));
    v.addEventListener('seeked', () => report('seek'));
  }

  // Netflix swaps the <video> element across titles, so keep re-attaching.
  attachVideoListeners();
  const watcher = setInterval(attachVideoListeners, 2000);
  window.addEventListener('beforeunload', () => clearInterval(watcher));

  // Let the content script know the page bridge is ready.
  window.postMessage({ source: FROM_PAGE, event: 'ready' }, '*');
})();
