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

  el.claimBtn.disabled = status.isHost;
  el.roleHint.textContent = status.isHost
    ? 'You control playback. Play, pause and seek sync to everyone.'
    : "You're following the host. Your player auto-syncs to theirs.";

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
  const resp = await sendToTab({
    action: 'join',
    room,
    name: el.name.value.trim() || 'Guest',
    brokerUrl: el.brokerUrl.value.trim() || undefined,
  });
  if (resp) render(resp);
});

el.leaveBtn.addEventListener('click', async () => {
  const resp = await sendToTab({ action: 'leave' });
  if (resp) render(resp);
});

el.claimBtn.addEventListener('click', async () => {
  await sendToTab({ action: 'claimHost' });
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

  const status = await sendToTab({ action: 'getStatus' });
  if (status) render(status);
})();
