// 2gather — content script (ISOLATED world), serverless MQTT edition
//
// No backend to run. The extension connects directly to a public MQTT broker over
// WebSocket and uses it purely as a message relay. Everything else — rooms, host
// election, state sync — is decided client-side.
//
// Topics (base = `2gather/<ROOM>`)
//   <base>/state            retained  host -> all : { from, isPlaying, time, ts }   (1s heartbeat)
//   <base>/control                    host -> all : { from, action, time, ts }      (instant play/pause/seek)
//   <base>/host             retained  anyone      : "<clientId>"  (explicit host designation)
//   <base>/hostreq                    member -> host : { from, name }  (ask for host control)
//   <base>/hostresp                   host -> member : { to, accepted } (approve/deny request)
//   <base>/presence/<id>    retained  each client : "<name>" ('' clears it on leave via MQTT will)
//
// Host election is deterministic: if the designated host (<base>/host) is present,
// they're the host; otherwise the present member with the smallest clientId wins.
// This needs no negotiation and tolerates races.

(() => {
// Guard against double-injection: this script may be present both declaratively
// (manifest content_scripts) and programmatically (popup's on-demand inject).
if (window.__2gatherContentLoaded) return;
window.__2gatherContentLoaded = true;

const FROM_PAGE = '2gather-page';
const FROM_CONTENT = '2gather-content';

const DRIFT_THRESHOLD_MS = 1500; // re-seek a member only past this much drift
const LAG_COMPENSATION_MS = 250; // rough allowance for relay latency while playing
const HOST_HEARTBEAT_MS = 1000;
const SUPPRESS_WINDOW_MS = 1200; // ignore player events we ourselves triggered

const clientId = 'c' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

const state = {
  client: null, // mqtt client
  brokerUrl: 'wss://broker.emqx.io:8084/mqtt',
  room: null,
  name: 'Guest',
  clientId,
  isHost: false,
  hostId: null, // currently elected host
  designatedHostId: null, // explicit override from <base>/host
  presence: new Map(), // clientId -> name
  connection: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
  lastState: null,
  localMedia: null, // most recent snapshot from the page bridge: {isPlaying,time,kind,live,epoch,contentId}
  contentMismatch: false, // member is watching a different title than the host
  // Host hand-off is request/approve based (no silent takeover):
  incomingRequest: null, // host side: { from, name, ts } — someone asking to host
  outgoingRequest: null, // requester side: { ts } — our pending request
  hostNotice: null, // requester side: 'denied' | 'timeout' | 'accepted' | null
};

let suppressUntil = 0;
let heartbeatTimer = null;
let requestTimer = null;
let pageReady = false;

const HOST_REQUEST_TIMEOUT_MS = 20000; // give up waiting for the host's decision

const base = () => `2gather/${state.room}`;

// ---------------------------------------------------------------------------
// Page bridge (content <-> inject.js)
// ---------------------------------------------------------------------------
function toPage(msg) {
  window.postMessage({ source: FROM_CONTENT, ...msg }, '*');
}

window.addEventListener('message', (e) => {
  try {
    handlePageMessage(e);
  } catch {
    // Swallow — never surface errors from arbitrary pages' message traffic.
  }
});

function handlePageMessage(e) {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== FROM_PAGE) return;

  if (d.event === 'ready') {
    pageReady = true;
    return;
  }

  // Keep the latest local media snapshot for status and sync decisions.
  if (['play', 'pause', 'seek', 'state'].includes(d.event)) {
    state.localMedia = { isPlaying: !!d.isPlaying, time: Number(d.time) || 0, kind: d.kind || 'native', live: !!d.live, epoch: typeof d.epoch === 'number' ? d.epoch : null, contentId: d.contentId || null };
  }

  // The host's local play/pause/seek becomes a room-wide control message.
  if (['play', 'pause', 'seek'].includes(d.event)) {
    if (Date.now() < suppressUntil) return; // we triggered this by applying a remote sync
    if (state.isHost && state.connection === 'connected') {
      publish(`${base()}/control`, { from: clientId, action: d.event, time: d.time, epoch: d.epoch ?? null, live: !!d.live, kind: d.kind || 'native', contentId: d.contentId || null, ts: Date.now() });
      // Refresh retained state immediately so late joiners are accurate.
      publishState(d);
    }
    return;
  }

  // getState replies: if host, push them out as the retained state heartbeat.
  if (d.event === 'state') {
    if (state.isHost && state.connection === 'connected' && Date.now() >= suppressUntil) {
      publishState(d);
    }
  }
}

function applyRemote(fn) {
  suppressUntil = Date.now() + SUPPRESS_WINDOW_MS;
  fn();
}

// ---------------------------------------------------------------------------
// MQTT connection
// ---------------------------------------------------------------------------
function publish(topic, obj, opts = {}) {
  if (state.client && state.client.connected) {
    const payload = typeof obj === 'string' ? obj : JSON.stringify(obj);
    state.client.publish(topic, payload, opts);
  }
}

function publishState(d) {
  publish(
    `${base()}/state`,
    {
      from: clientId,
      isPlaying: !!d.isPlaying,
      time: Number(d.time) || 0,
      kind: d.kind || 'native',
      live: !!d.live,
      epoch: typeof d.epoch === 'number' ? d.epoch : null,
      contentId: d.contentId || null,
      ts: Date.now(),
    },
    { retain: true }
  );
}

function connect() {
  if (!state.room) return;
  if (state.client) {
    try { state.client.end(true); } catch {}
    state.client = null;
  }

  state.connection = 'connecting';
  pushStatus();

  const client = mqtt.connect(state.brokerUrl, {
    clientId: '2g_' + clientId,
    clean: true,
    reconnectPeriod: 3000,
    connectTimeout: 8000,
    keepalive: 30,
    // Last will: clear our retained presence if we drop without saying goodbye.
    will: { topic: `${base()}/presence/${clientId}`, payload: '', qos: 0, retain: true },
  });
  state.client = client;

  client.on('connect', () => {
    state.connection = 'connected';
    client.subscribe([
      `${base()}/state`,
      `${base()}/control`,
      `${base()}/host`,
      `${base()}/hostreq`,
      `${base()}/hostresp`,
      `${base()}/presence/+`,
    ]);
    // Announce ourselves (retained so others see us immediately).
    publish(`${base()}/presence/${clientId}`, state.name, { retain: true });
    pushStatus();
  });

  client.on('message', (topic, payloadBuf) => handleMqtt(topic, payloadBuf.toString()));

  client.on('reconnect', () => { state.connection = 'connecting'; pushStatus(); });
  client.on('close', () => { state.connection = 'disconnected'; pushStatus(); });
  client.on('offline', () => { state.connection = 'disconnected'; pushStatus(); });
  client.on('error', () => { /* mqtt.js auto-reconnects */ });
}

function disconnect() {
  stopHeartbeat();
  clearRequestTimer();
  if (state.client) {
    try {
      // Politely clear our retained presence, then close.
      publish(`${base()}/presence/${clientId}`, '', { retain: true });
      if (state.isHost) publish(`${base()}/host`, '', { retain: true });
      state.client.end();
    } catch {}
  }
  state.client = null;
  state.room = null;
  state.isHost = false;
  state.hostId = null;
  state.designatedHostId = null;
  state.incomingRequest = null;
  state.outgoingRequest = null;
  state.hostNotice = null;
  state.contentMismatch = false;
  state.presence.clear();
  state.connection = 'disconnected';
  pushStatus();
}

// ---------------------------------------------------------------------------
// MQTT message handling
// ---------------------------------------------------------------------------
function handleMqtt(topic, payload) {
  try {
    routeMqtt(topic, payload);
  } catch {
    // Never let a malformed message bubble up as an uncaught error.
  }
}

function routeMqtt(topic, payload) {
  const b = base();

  if (topic.startsWith(`${b}/presence/`)) {
    const id = topic.slice(`${b}/presence/`.length);
    if (payload === '') {
      state.presence.delete(id);
      // Drop a pending request from someone who just left.
      if (state.incomingRequest && state.incomingRequest.from === id) state.incomingRequest = null;
    } else {
      state.presence.set(id, payload);
    }
    electHost();
    pushStatus();
    return;
  }

  if (topic === `${b}/host`) {
    state.designatedHostId = payload || null;
    electHost();
    pushStatus();
    return;
  }

  if (topic === `${b}/hostreq`) {
    const msg = safeParse(payload);
    if (!msg || msg.from === clientId) return;
    // Only the current host entertains takeover requests.
    if (!state.isHost) return;
    state.incomingRequest = { from: msg.from, name: msg.name || 'A member', ts: Date.now() };
    pushStatus();
    return;
  }

  if (topic === `${b}/hostresp`) {
    const msg = safeParse(payload);
    if (!msg || msg.to !== clientId) return; // not addressed to us
    clearRequestTimer();
    state.outgoingRequest = null;
    // On accept, the retained <base>/host update makes us host via electHost();
    // we just record the outcome for the popup to show.
    state.hostNotice = msg.accepted ? 'accepted' : 'denied';
    pushStatus();
    return;
  }

  if (topic === `${b}/state`) {
    const msg = safeParse(payload);
    if (!msg || msg.from === clientId) return;
    if (msg.from !== state.hostId) return; // only obey the current host
    state.lastState = { ...msg, receivedAt: Date.now() };
    if (!state.isHost) followHost(state.lastState);
    return;
  }

  if (topic === `${b}/control`) {
    const msg = safeParse(payload);
    if (!msg || msg.from === clientId) return;
    if (msg.from !== state.hostId) return;
    if (state.isHost) return;
    applyControl(msg);
    return;
  }
}

// Deterministic host election. Designated host wins if present; else smallest id.
function electHost() {
  const present = [...state.presence.keys()];
  // Make sure we count ourselves even before our own retained presence echoes back.
  if (state.connection === 'connected' && !present.includes(clientId)) present.push(clientId);

  let host = null;
  if (state.designatedHostId && present.includes(state.designatedHostId)) {
    host = state.designatedHostId;
  } else if (present.length) {
    host = present.slice().sort()[0];
  }

  const wasHost = state.isHost;
  state.hostId = host;
  state.isHost = host === clientId;

  if (state.isHost) {
    // We're host now: any request we had outstanding is moot.
    state.outgoingRequest = null;
    clearRequestTimer();
    state.contentMismatch = false; // host doesn't follow anyone
  } else {
    // Only the host tracks incoming takeover requests.
    state.incomingRequest = null;
  }

  if (state.isHost && !wasHost) {
    // Took over hosting: publish current player state and start heartbeating.
    startHeartbeat();
    toPage({ cmd: 'getState' });
  } else if (!state.isHost && wasHost) {
    stopHeartbeat();
  }
}

// ---------------------------------------------------------------------------
// Host hand-off (request / approve)
// ---------------------------------------------------------------------------
function requestHostControl() {
  // Nothing to do if we're already host or there's no host to ask.
  if (state.isHost || !state.hostId || state.connection !== 'connected') return;
  state.outgoingRequest = { ts: Date.now() };
  state.hostNotice = null;
  publish(`${base()}/hostreq`, { from: clientId, name: state.name, ts: Date.now() });
  startRequestTimer();
  pushStatus();
}

function respondToRequest(accept) {
  if (!state.isHost || !state.incomingRequest) return;
  const to = state.incomingRequest.from;
  if (accept) {
    // Designate the requester as the new host; the retained topic hands control over.
    state.designatedHostId = to;
    publish(`${base()}/host`, to, { retain: true });
    publish(`${base()}/hostresp`, { from: clientId, to, accepted: true, ts: Date.now() });
    state.incomingRequest = null;
    electHost(); // we step down to member
  } else {
    publish(`${base()}/hostresp`, { from: clientId, to, accepted: false, ts: Date.now() });
    state.incomingRequest = null;
  }
  pushStatus();
}

function clearHostRequest() {
  state.outgoingRequest = null;
  state.hostNotice = null;
  clearRequestTimer();
  pushStatus();
}

function startRequestTimer() {
  clearRequestTimer();
  requestTimer = setTimeout(() => {
    if (state.outgoingRequest) {
      state.outgoingRequest = null;
      state.hostNotice = 'timeout';
      pushStatus();
    }
  }, HOST_REQUEST_TIMEOUT_MS);
}

function clearRequestTimer() {
  clearTimeout(requestTimer);
  requestTimer = null;
}

function applyControl(msg) {
  // Don't drag a member around if they're watching a different title than the host.
  if (!contentMatches(msg.contentId)) {
    setContentMismatch(true);
    return;
  }
  setContentMismatch(false);

  // For live HLS/DASH we align by absolute epoch when both ends carry it; this
  // keeps everyone on the same wall-clock moment even though their local
  // timelines differ. VOD (and anything without epoch) uses the plain timeline.
  const useEpoch = msg.live && typeof msg.epoch === 'number' && canUseEpoch();
  applyRemote(() => {
    if (msg.action === 'seek') {
      if (useEpoch) toPage({ cmd: 'seekEpoch', epoch: msg.epoch });
      else toPage({ cmd: 'seek', time: msg.time });
    } else if (msg.action === 'play') {
      if (useEpoch) toPage({ cmd: 'seekEpoch', epoch: msg.epoch });
      else toPage({ cmd: 'seek', time: msg.time });
      toPage({ cmd: 'play' });
    } else if (msg.action === 'pause') {
      toPage({ cmd: 'pause' });
    }
  });
}

// True unless we can tell, from both sides' content ids, that we're on a
// different title than the host. Unknown ids (non-Netflix sites, browse pages)
// never block syncing, so behavior elsewhere is unchanged.
function contentMatches(remoteId, localId) {
  const local = localId !== undefined ? localId : state.localMedia && state.localMedia.contentId;
  if (!remoteId || !local) return true;
  return remoteId === local;
}

function setContentMismatch(on) {
  if (state.contentMismatch === !!on) return;
  state.contentMismatch = !!on;
  pushStatus();
}

// We can only honor epoch-based alignment if our own player exposes an epoch.
function canUseEpoch() {
  return !!(state.localMedia && typeof state.localMedia.epoch === 'number');
}

// Member follows the host: match play/pause and correct timeline drift.
function followHost(sync) {
  const playingDelta = sync.isPlaying ? Date.now() - sync.receivedAt + LAG_COMPENSATION_MS : 0;
  const useEpoch = sync.live && typeof sync.epoch === 'number';
  const expectedEpoch = useEpoch ? sync.epoch + playingDelta : null;
  const expectedTime = sync.time + playingDelta;

  const localOnce = (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== FROM_PAGE || d.event !== 'state') return;
    window.removeEventListener('message', localOnce);

    // Soft guard: if we're on a different title than the host, don't seek/play —
    // let the member watch their own video and surface a notice in the popup.
    if (!contentMatches(sync.contentId, d.contentId || null)) {
      setContentMismatch(true);
      return;
    }
    setContentMismatch(false);

    // Prefer epoch alignment for live streams when both sides report an epoch.
    const epochAligned = useEpoch && typeof d.epoch === 'number';
    const drift = epochAligned ? Math.abs(d.epoch - expectedEpoch) : Math.abs(d.time - expectedTime);
    const needSeek = drift > DRIFT_THRESHOLD_MS;
    const doSeek = () => {
      if (epochAligned) toPage({ cmd: 'seekEpoch', epoch: expectedEpoch });
      else toPage({ cmd: 'seek', time: expectedTime });
    };

    applyRemote(() => {
      if (!sync.isPlaying) {
        // Host is paused: stop the member first so it can't keep playing, then align.
        if (d.isPlaying) toPage({ cmd: 'pause' });
        if (needSeek) doSeek();
      } else {
        // Host is playing: align position first, then make sure we're playing.
        if (needSeek) doSeek();
        if (!d.isPlaying) toPage({ cmd: 'play' });
      }
    });
  };
  window.addEventListener('message', localOnce);
  toPage({ cmd: 'getState' });
  setTimeout(() => window.removeEventListener('message', localOnce), 800);
}

// ---------------------------------------------------------------------------
// Host heartbeat
// ---------------------------------------------------------------------------
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (state.isHost) toPage({ cmd: 'getState' });
  }, HOST_HEARTBEAT_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// ---------------------------------------------------------------------------
// Popup messaging
// ---------------------------------------------------------------------------
function statusSnapshot() {
  return {
    type: 'status',
    connection: state.connection,
    room: state.room,
    name: state.name,
    brokerUrl: state.brokerUrl,
    isHost: state.isHost,
    members: [...state.presence.entries()].map(([id, name]) => ({ id, name, isHost: id === state.hostId })),
    media: state.localMedia ? { kind: state.localMedia.kind, live: state.localMedia.live, hasVideo: true } : { kind: 'none', live: false, hasVideo: false },
    contentMismatch: !!state.contentMismatch,
    // Host hand-off UI state:
    incomingRequest: state.incomingRequest ? { from: state.incomingRequest.from, name: state.incomingRequest.name } : null,
    outgoingRequest: !!state.outgoingRequest,
    hostNotice: state.hostNotice,
    latencyMs: 0,
  };
}

function pushStatus() {
  try {
    chrome.runtime.sendMessage(statusSnapshot(), () => void chrome.runtime.lastError);
  } catch {}
}

chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
  switch (req?.action) {
    case 'getStatus':
      sendResponse(statusSnapshot());
      break;

    case 'join':
      state.room = String(req.room || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      state.name = (String(req.name || 'Guest').slice(0, 40)) || 'Guest';
      if (req.brokerUrl) state.brokerUrl = req.brokerUrl;
      chrome.storage.local.set({
        room: state.room,
        name: state.name,
        brokerUrl: state.brokerUrl,
        autoConnect: true,
      });
      connect();
      sendResponse(statusSnapshot());
      break;

    case 'leave':
      chrome.storage.local.set({ autoConnect: false });
      disconnect();
      sendResponse(statusSnapshot());
      break;

    case 'requestHost':
      // Ask the current host for control (they must approve).
      requestHostControl();
      sendResponse(statusSnapshot());
      break;

    case 'respondHost':
      // Host approves or denies a pending takeover request.
      respondToRequest(!!req.accept);
      sendResponse(statusSnapshot());
      break;

    case 'clearHostRequest':
      // Cancel our outstanding request or dismiss a result notice.
      clearHostRequest();
      sendResponse(statusSnapshot());
      break;

    default:
      sendResponse({ type: 'error', message: 'unknown action' });
  }
  return true;
});

function safeParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Boot: restore last session and auto-connect if the user was in a room.
// ---------------------------------------------------------------------------
chrome.storage.local.get(['room', 'name', 'brokerUrl', 'autoConnect'], (cfg) => {
  if (cfg.brokerUrl) state.brokerUrl = cfg.brokerUrl;
  if (cfg.name) state.name = cfg.name;
  if (cfg.autoConnect && cfg.room) {
    state.room = cfg.room;
    connect();
  }
});
})();
