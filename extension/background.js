// 2gather — background service worker (MV3)
//
// Intentionally lightweight. The MQTT connection and all sync logic live in the
// content script (it stays alive as long as the Netflix tab is open, whereas the
// service worker can be suspended). This worker only seeds default settings.

const DEFAULTS = {
  brokerUrl: 'wss://broker.emqx.io:8084/mqtt',
  name: 'Guest',
  autoConnect: false,
};

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const toSet = {};
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (current[k] === undefined) toSet[k] = v;
  }
  if (Object.keys(toSet).length) await chrome.storage.local.set(toSet);
});
