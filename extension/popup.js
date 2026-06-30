// 2gather — popup UI
// Talks to the content script on the active Netflix tab via chrome.tabs.sendMessage,
// and listens for status snapshots the content script pushes.

const $ = (id) => document.getElementById(id);

const el = {
  dot: $('dot'),
  notice: $('notice'),
  joinView: $('join-view'),
  roomView: $('room-view'),
  name: $('name'),
  room: $('room'),
  brokerUrl: $('brokerUrl'),
  joinBtn: $('joinBtn'),
  roomCode: $('roomCode'),
  roleBadge: $('roleBadge'),
  connText: $('connText'),
  latency: $('latency'),
  members: $('members'),
  claimBtn: $('claimBtn'),
  leaveBtn: $('leaveBtn'),
  roleHint: $('roleHint'),
  streamInfo: $('streamInfo'),
  incomingReq: $('incomingReq'),
  incomingReqText: $('incomingReqText'),
  acceptHostBtn: $('acceptHostBtn'),
  denyHostBtn: $('denyHostBtn'),
  reqStatus: $('reqStatus'),
  reqStatusText: $('reqStatusText'),
  cancelReqBtn: $('cancelReqBtn'),
  syncWarn: $('syncWarn'),
};

let activeTabId = null;

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function sendToTab(payload) {
  return new Promise((resolve) => {
    if (activeTabId == null) return resolve(null);
    chrome.tabs.sendMessage(activeTabId, payload, (resp) => {
      void chrome.runtime.lastError; // ignore "no receiver"
      resolve(resp);
    });
  });
}

// Is the content script already alive in the active tab?
function pingTab() {
  return new Promise((resolve) => {
    if (activeTabId == null) return resolve(false);
    chrome.tabs.sendMessage(activeTabId, { action: 'getStatus' }, (resp) => {
      resolve(!chrome.runtime.lastError && !!resp);
    });
  });
}

// Make sure the content + page scripts are present in the active tab. Netflix and
// other SPAs (and extension reloads) can leave a tab without the declaratively
// injected scripts until a refresh; inject them on demand so the user never has
// to reload the page first. Idempotent: guards in the scripts prevent double-init.
async function ensureInjected() {
  if (activeTabId == null) return false;
  if (await pingTab()) return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId: activeTabId }, world: 'MAIN', files: ['inject.js'] });
    await chrome.scripting.executeScript({ target: { tabId: activeTabId }, world: 'ISOLATED', files: ['lib/mqtt.min.js', 'content.js'] });
  } catch {
    return false;
  }
  // Give the freshly-injected listeners a moment to register.
  for (let i = 0; i < 12; i++) {
    if (await pingTab()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function showNotice(text) {
  if (!text) {
    el.notice.classList.add('hidden');
    return;
  }
  el.notice.textContent = text;
  el.notice.classList.remove('hidden');
}

function render(status) {
  if (!status) return;

  el.dot.className = `dot ${status.connection}`;
  el.dot.title = status.connection;

  const inRoom = !!status.room && status.connection !== 'disconnected';
  el.joinView.classList.toggle('hidden', inRoom);
  el.roomView.classList.toggle('hidden', !inRoom);

  if (!inRoom) {
    if (status.name) el.name.value = status.name;
    if (status.brokerUrl) el.brokerUrl.value = status.brokerUrl;
    return;
  }

  el.roomCode.textContent = status.room;
  el.roleBadge.textContent = status.isHost ? 'Host' : 'Member';
  el.roleBadge.classList.toggle('host', status.isHost);

  el.connText.textContent =
    status.connection === 'connected' ? 'Connected' : status.connection === 'connecting' ? 'Connecting…' : 'Disconnected';
  el.latency.textContent = status.latencyMs ? `~${status.latencyMs}ms` : '';

  el.members.innerHTML = '';
  for (const m of status.members || []) {
    const li = document.createElement('li');
    li.textContent = m.name;
    if (m.isHost) {
      const crown = document.createElement('span');
      crown.className = 'crown';
      crown.textContent = 'HOST';
      li.appendChild(crown);
    }
    el.members.appendChild(li);
  }

  el.claimBtn.disabled = status.isHost || !!status.outgoingRequest;
  el.claimBtn.classList.toggle('hidden', status.isHost); // host has nothing to request
  el.roleHint.textContent = status.isHost
    ? 'You control playback. Play, pause and seek sync to everyone. Members can request control, and you decide whether to hand it over.'
    : "You're following the host. Your player auto-syncs to theirs. Use Request host control to ask the host to hand over.";

  // Incoming takeover request — only the host sees this and decides.
  const incoming = status.isHost ? status.incomingRequest : null;
  el.incomingReq.classList.toggle('hidden', !incoming);
  if (incoming) {
    el.incomingReqText.textContent = `${incoming.name} is requesting host control`;
  }

  // Outgoing request status / result — shown to the requester.
  let reqText = '';
  if (status.outgoingRequest) reqText = 'Waiting for the host to accept…';
  else if (status.hostNotice === 'denied') reqText = 'The host declined your request.';
  else if (status.hostNotice === 'timeout') reqText = 'No response from the host.';
  el.reqStatus.classList.toggle('hidden', !reqText);
  el.reqStatusText.textContent = reqText;
  el.cancelReqBtn.textContent = status.outgoingRequest ? 'Cancel' : 'Dismiss';

  // Warn a member who's on a different title than the host (sync is paused).
  if (el.syncWarn) {
    const warn = !status.isHost && status.contentMismatch;
    el.syncWarn.classList.toggle('hidden', !warn);
    if (warn) {
      el.syncWarn.textContent = 'The host is watching a different title — sync is paused. Open the same title to sync up, or keep watching on your own.';
    }
  }

  // Detected stream on this tab.
  if (el.streamInfo) {
    const m = status.media || {};
    if (!m.hasVideo) {
      el.streamInfo.textContent = 'No video detected on this page yet';
    } else {
      const label = { hls: 'HLS', dash: 'DASH', progressive: 'Direct video', native: 'HTML5 video', none: 'No video' }[m.kind] || m.kind;
      el.streamInfo.textContent = m.live ? `${label} · LIVE (synced by program time)` : `${label} · synced by timeline`;
    }
  }
}

// ---- Events ----------------------------------------------------------------
el.joinBtn.addEventListener('click', async () => {
  const room = el.room.value.trim();
  if (!room) {
    el.room.focus();
    return;
  }
  el.joinBtn.disabled = true;
  const ready = await ensureInjected();
  if (!ready) {
    el.joinBtn.disabled = false;
    showNotice('Could not reach the video page. Make sure a video tab is open and active, then try again.');
    return;
  }
  showNotice('');
  const resp = await sendToTab({
    action: 'join',
    room,
    name: el.name.value.trim() || 'Guest',
    brokerUrl: el.brokerUrl.value.trim() || undefined,
  });
  el.joinBtn.disabled = false;
  if (resp) render(resp);
});

el.leaveBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'leave' });
  if (resp) render(resp);
});

el.claimBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'requestHost' });
  if (resp) render(resp);
});

el.acceptHostBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'respondHost', accept: true });
  if (resp) render(resp);
});

el.denyHostBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'respondHost', accept: false });
  if (resp) render(resp);
});

el.cancelReqBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'clearHostRequest' });
  if (resp) render(resp);
});

// Live updates pushed by the content script.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'status') render(msg);
});

// ---- Init ------------------------------------------------------------------
(async () => {
  const tab = await getActiveTab();
  if (!tab || !/^https?:\/\//.test(tab.url || '')) {
    showNotice('Open the web page with the video you want to watch together, then reopen this popup.');
    el.joinView.classList.add('hidden');
    return;
  }
  activeTabId = tab.id;

  // Prefill from saved settings.
  const cfg = await chrome.storage.local.get(['name', 'brokerUrl']);
  if (cfg.name) el.name.value = cfg.name;
  el.brokerUrl.value = cfg.brokerUrl || 'wss://broker.emqx.io:8084/mqtt';
  // Suggest a hard-to-guess room code so randoms can't stumble into the room.
  if (!el.room.value) {
    el.room.value = 'ROOM-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  }

  // Make sure the scripts are live in this tab (no page refresh required), then
  // pull the current status.
  await ensureInjected();
  const status = await sendToTab({ action: 'getStatus' });
  if (status) render(status);
})();
