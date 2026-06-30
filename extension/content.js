// 2gather — content script (ISOLATED world)
//
// The brain that lives on each Netflix /watch page. It:
//   * owns the WebSocket connection to the sync server and the room state
//   * relays the HOST's local play/pause/seek actions to the room
//   * makes MEMBERS follow the host's timeline (with drift correction)
//   * answers the popup's status queries and join/leave commands
//
// It talks to the page (inject.js) over window.postMessage and to the popup
// over chrome.runtime messaging.

const FROM_PAGE = '2gather-page';
const FROM_CONTENT = '2gather-content';

// How far a member may drift (ms) from the host before we hard-seek.
const DRIFT_THRESHOLD_MS = 1500;
// How often the host broadcasts its current position.
const HOST_HEARTBEAT_MS = 1000;
// While applying a remote command we ignore the player events it triggers,
// otherwise a member would echo the host's action back as its own.
const SUPPRESS_WINDOW_MS = 1200;

const state = {
  ws: null,
  serverUrl: 'ws://localhost:8080',
  room: null,
  name: 'Guest',
  clientId: null,
  isHost: false,
  members: [],
  connection: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
  lastSync: null,
  latencyMs: 0,
};

let suppressUntil = 0;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let pageReady = false;

// ---------------------------------------------------------------------------
// Page bridge (content <-> inject.js)
// ---------------------------------------------------------------------------
function toPage(msg) {
  window.postMessage({ source: FROM_CONTENT, ...msg }, '*');
}

window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== FROM_PAGE) return;

  if (d.event === 'ready') {
    pageReady = true;
    return;
  }

  // Player events: only the host turns these into room-wide commands.
  if (['play', 'pause', 'seek'].includes(d.event)) {
    if (Date.now() < suppressUntil) return; // triggered by us applying a remote sync
    if (state.isHost && state.connection === 'connected') {
      send({ type: 'control', action: d.event === 'seek' ? 'seek' : d.event, time: d.time });
    }
  }
});

function applyRemote(fn) {
  suppressUntil = Date.now() + SUPPRESS_WINDOW_MS;
  fn();
}

// ---------------------------------------------------------------------------
// WebSocket connection
// ---------------------------------------------------------------------------
function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (!state.room) return;

  state.connection = 'connecting';
  pushStatus();

  let ws;
  try {
    ws = new WebSocket(state.serverUrl);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  state.ws = ws;

  ws.addEventListener('open', () => {
    reconnectAttempts = 0;
    state.connection = 'connected';
    send({ type: 'join', room: state.room, name: state.name });
    measureLatency();
    pushStatus();
  });

  ws.addEventListener('message', (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    handleServer(msg);
  });

  ws.addEventListener('close', () => {
    stopHeartbeat();
    state.connection = 'disconnected';
    pushStatus();
    if (state.room) scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    try { ws.close(); } catch {}
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectAttempts++;
  const delay = Math.min(1000 * 2 ** Math.min(reconnectAttempts, 5), 15000);
  reconnectTimer = setTimeout(connect, delay);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  stopHeartbeat();
  state.room = null;
  state.isHost = false;
  state.members = [];
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  state.ws = null;
  state.connection = 'disconnected';
  pushStatus();
}

// ---------------------------------------------------------------------------
// Server message handling
// ---------------------------------------------------------------------------
function handleServer(msg) {
  switch (msg.type) {
    case 'joined':
      state.clientId = msg.clientId;
      state.isHost = msg.isHost;
      state.members = msg.members || [];
      if (state.isHost) startHeartbeat();
      else stopHeartbeat();
      pushStatus();
      break;

    case 'members':
      state.members = msg.members || [];
      pushStatus();
      break;

    case 'hostChanged':
      state.isHost = msg.isHost;
      if (state.isHost) startHeartbeat();
      else stopHeartbeat();
      pushStatus();
      break;

    case 'sync':
      state.lastSync = { ...msg, receivedAt: Date.now() };
      if (!state.isHost) followHost(state.lastSync);
      break;

    case 'pong': {
      const rtt = Date.now() - msg.t;
      state.latencyMs = Math.round(rtt / 2);
      break;
    }

    case 'error':
      console.warn('[2gather] server error:', msg.message);
      break;
  }
}

// Member follows the host: match play/pause and correct timeline drift.
function followHost(sync) {
  // Estimate where the host is *now*, accounting for time elapsed since the
  // sync was sent and our one-way latency.
  const elapsed = sync.isPlaying ? Date.now() - sync.receivedAt + state.latencyMs : 0;
  const expected = sync.time + elapsed;

  toPage({ cmd: 'getState' });
  // Read the freshest local state, then reconcile.
  const localOnce = (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== FROM_PAGE || d.event !== 'state') return;
    window.removeEventListener('message', localOnce);

    const drift = Math.abs(d.time - expected);
    applyRemote(() => {
      if (drift > DRIFT_THRESHOLD_MS) toPage({ cmd: 'seek', time: expected });
      if (sync.isPlaying && !d.isPlaying) toPage({ cmd: 'play' });
      if (!sync.isPlaying && d.isPlaying) toPage({ cmd: 'pause' });
    });
  };
  window.addEventListener('message', localOnce);
  // Safety: drop the listener if the page never answers.
  setTimeout(() => window.removeEventListener('message', localOnce), 800);
}

// ---------------------------------------------------------------------------
// Host heartbeat
// ---------------------------------------------------------------------------
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!state.isHost) return;
    toPage({ cmd: 'getState' });
  }, HOST_HEARTBEAT_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// The host's getState replies are forwarded to the server as state heartbeats.
window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== FROM_PAGE || d.event !== 'state') return;
  if (state.isHost && state.connection === 'connected' && Date.now() >= suppressUntil) {
    send({ type: 'state', isPlaying: d.isPlaying, time: d.time });
  }
});

function measureLatency() {
  send({ type: 'ping', t: Date.now() });
  setTimeout(measureLatency, 10000);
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
    serverUrl: state.serverUrl,
    isHost: state.isHost,
    members: state.members,
    latencyMs: state.latencyMs,
  };
}

function pushStatus() {
  // Popup may be closed; ignore "no receiver" errors.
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
      state.room = String(req.room || '').trim().toUpperCase();
      state.name = String(req.name || 'Guest').slice(0, 40) || 'Guest';
      if (req.serverUrl) state.serverUrl = req.serverUrl;
      chrome.storage.local.set({
        room: state.room,
        name: state.name,
        serverUrl: state.serverUrl,
        autoConnect: true,
      });
      reconnectAttempts = 0;
      // Reconnect fresh in case server URL changed.
      if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
      connect();
      sendResponse(statusSnapshot());
      break;

    case 'leave':
      chrome.storage.local.set({ autoConnect: false });
      disconnect();
      sendResponse(statusSnapshot());
      break;

    case 'claimHost':
      send({ type: 'claimHost' });
      sendResponse(statusSnapshot());
      break;

    default:
      sendResponse({ type: 'error', message: 'unknown action' });
  }
  return true; // keep the message channel open for async sendResponse
});

// ---------------------------------------------------------------------------
// Boot: restore last session and auto-connect if the user was in a room.
// ---------------------------------------------------------------------------
chrome.storage.local.get(['room', 'name', 'serverUrl', 'autoConnect'], (cfg) => {
  if (cfg.serverUrl) state.serverUrl = cfg.serverUrl;
  if (cfg.name) state.name = cfg.name;
  if (cfg.autoConnect && cfg.room) {
    state.room = cfg.room;
    connect();
  }
});
