// Extension-only. Keys are derived from the browser-supplied tab, never from
// a tab ID or URL in the payload. Serialize reads and deletes for one-time use.
function watchRouter(api) {
  const session = api.storage?.session;
  const temporary = new Map();
  const locks = new Map();
  const keyOf = id => WATCH_SLOT + '.' + id;
  const get = async key => session ? (await session.get(key))[key] : temporary.get(key);
  const set = async (key, value) => session ? session.set({ [key]: value }) : temporary.set(key, value);
  const clear = async key => session ? session.remove(key) : temporary.delete(key);
  const run = (key, task) => {
    const next = (locks.get(key) || Promise.resolve()).catch(() => {}).then(task);
    locks.set(key, next);
    return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
  };

  api.tabs.onRemoved.addListener(id => {
    const key = keyOf(id);
    run(key, () => clear(key)).catch(() => {});
  });

  api.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.action !== WATCH_SLOT) return false;
    const id = sender.tab?.id;
    if (!Number.isInteger(id) || id < 0 || (sender.id != null && sender.id !== api.runtime.id) ||
        (sender.frameId != null && sender.frameId !== 0)) return false;
    const key = keyOf(id);
    run(key, async () => {
      if (msg.op === 'save') {
        if (!validTransfer(msg.item)) throw Error('Invalid transfer');
        await set(key, msg.item);
        // Expiration is also checked on every read, even after a worker restart.
        const token = msg.item.token;
        setTimeout(() => run(key, async () => {
          if ((await get(key))?.token === token) await clear(key);
        }).catch(() => {}), RESUME_WINDOW);
        return null;
      }
      const item = await get(key);
      if (!item) return null;
      if (msg.op === 'cancel' && item.token === msg.token) await clear(key);
      const href=sender.url || sender.tab.url;
      if (msg.op==='lobby'){
        if(!item.lobby||!canOfferLobby(item,href))return null;
        await clear(key);
        return item.cfg;
      }
      if (!['take','retryProfile'].includes(msg.op)) return null;
      const step=profileStep(item,href,msg.op==='retryProfile');
      if (step) { await set(key,step.item); return step.value; }
      if (msg.op==='retryProfile') return null;
      if (canOfferLobby(item,href)){
        await set(key,{...item,lobby:true});
        return lobbyOffer(item);
      }
      await clear(key);
      return consumeTransfer(item,href);
    }).then(value => respond({ ok: true, value }), () => respond({ ok: false }));
    return true;
  });
}

const extensionAPI = globalThis.browser || globalThis.chrome;
watchRouter(extensionAPI);
extensionAPI.action.onClicked.addListener(async tab => {
  try { await extensionAPI.tabs.sendMessage(tab.id, { action: 'toggle2gather' }); } catch {}
});
