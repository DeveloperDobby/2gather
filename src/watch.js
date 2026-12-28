// Local navigation is armed only by a join click. The broker never supplies a URL.
const OPEN_WINDOW = 90000;
const RESUME_WINDOW = 90000;
const WATCH_SLOT = 'twoGatherWatchV1';

function watchURL(contentId) {
  if (typeof contentId !== 'string' || !/^nf:[1-9][0-9]{0,15}$/.test(contentId)) return null;
  return 'https://www.netflix.com/watch/' + contentId.slice(3);
}

function isNetflixWeb(href) {
  try {
    const url = new URL(href);
    return !url.username && !url.password &&
      (url.origin === 'https://www.netflix.com' || url.origin === 'https://netflix.com');
  } catch { return false; }
}

function watchIdAt(href) {
  if (!isNetflixWeb(href)) return null;
  const path = new URL(href).pathname;
  const match = path.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?watch\/([1-9][0-9]{0,15})\/?$/i);
  return match ? 'nf:' + match[1] : null;
}

function validTransfer(item, now = Date.now()) {
  if (!item || !watchURL(item.title) || !validId(item.host) || !validId(item.token)) return false;
  if (!Number.isSafeInteger(item.at) || item.at > now || now - item.at >= RESUME_WINDOW) return false;
  const c = item.cfg;
  return !!c && validInvite(c.code) && typeof c.broker === 'string' &&
    c.broker.length <= 2048 && validBroker(c.broker) &&
    typeof c.name === 'string' && c.name.length > 0 && c.name.length <= 40 &&
    [c.username, c.password].every(x => typeof x === 'string' && x.length <= 2048);
}

function makeTransfer(cfg, host, title) {
  return {
    token: b64(bytes(32)), at: Date.now(), title, host,
    cfg: { ...(cfg.managed ? {managed:true} : {}), code: cfg.code, name: cfg.name, broker: cfg.broker,
      username: cfg.username || '', password: cfg.password || '' }
  };
}

function consumeTransfer(item, href) {
  if (!validTransfer(item) || item.lobby) return null;
  const route = validId(item.routeKey) ? {routeKey:item.routeKey} : {};
  if (item.title !== watchIdAt(href)) return isNetflixWeb(href) ? { missed: true, ...route } : null;
  return { cfg: item.cfg, title: item.title, host: item.host, ...route, ...(item.switching===true?{switching:true}:{}) };
}

// A profile chooser is the only detour that can preserve a pending handoff.
// The control shown to the user contains no room secrets. Connect always stops
// on redirects that do not match a previously authorized destination.
function profilePath(href) {
  if (!isNetflixWeb(href)) return false;
  return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:profiles|profilesgate)(?:\/|$)/i.test(new URL(href).pathname);
}
function canOfferLobby(item,href) {
  return validTransfer(item) && !item.routeKey && isNetflixWeb(href) &&
    /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?browse\/?$/i.test(new URL(href).pathname);
}
function lobbyOffer(item){
  return {missed:true,lobby:true,until:item.at+RESUME_WINDOW};
}
function profileStep(item, href, retry=false) {
  if (!validTransfer(item) || item.lobby || item.routeKey || item.retried || !isNetflixWeb(href)) return null;
  const pending = profilePath(href) || (item.profile && /^\/browse\/?$/.test(new URL(href).pathname));
  if (!pending || (retry && !item.profile)) return null;
  return {item:{...item,profile:true,retried:retry},
    value:{profile:true,title:item.title,until:item.at+RESUME_WINDOW}};
}

function withDeadline(task, delay = 4000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Tab storage timeout')), delay);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

// GM tab data is local to this userscript and tab. Never use the site's storage,
// URL fragments, window.name, or a cross-tab "most recent room" as a fallback.
function gmTransfer(readTab, writeTab) {
  return {
    async save(item) {
      const tab = await readTab();
      tab[WATCH_SLOT] = item;
      await writeTab(tab);
      if ((await readTab())[WATCH_SLOT]?.token !== item.token) throw Error('Tab data unavailable');
    },
    async take(href, retry=false) {
      const tab = await readTab();
      const item = tab[WATCH_SLOT];
      if (!item) return null;
      const step=profileStep(item,href,retry);
      if (step) {
        tab[WATCH_SLOT]=step.item;
        await writeTab(tab);
        return step.value;
      }
      if (retry) return null;
      if (canOfferLobby(item,href)) {
        tab[WATCH_SLOT]={...item,lobby:true};
        await writeTab(tab);
        return lobbyOffer(item);
      }
      delete tab[WATCH_SLOT];
      await writeTab(tab);
      return consumeTransfer(item, href);
    },
    async lobby(href) {
      const tab=await readTab();
      const item=tab[WATCH_SLOT];
      if(!item?.lobby||!canOfferLobby(item,href))return null;
      delete tab[WATCH_SLOT];
      await writeTab(tab);
      return item.cfg;
    },
    async cancel(token) {
      const tab = await readTab();
      if (tab[WATCH_SLOT]?.token !== token) return;
      delete tab[WATCH_SLOT];
      await writeTab(tab);
    }
  };
}

function getTransferStore(api, userscript) {
  if (userscript) {
    if (typeof GM_getTab === 'function' && typeof GM_saveTab === 'function') {
      return gmTransfer(
        () => new Promise(resolve => GM_getTab(tab => resolve(tab || {}))),
        tab => new Promise(resolve => GM_saveTab(tab, resolve))
      );
    }
    if (typeof GM !== 'undefined' && GM.getTab && GM.saveTab) {
      return gmTransfer(async () => (await GM.getTab()) || {}, tab => GM.saveTab(tab));
    }
    return null;
  }
  if (!api?.runtime?.sendMessage) return null;
  const send = async (op, data = {}) => {
    const result = await api.runtime.sendMessage({ action: WATCH_SLOT, op, ...data });
    if (!result?.ok) throw Error('Tab storage unavailable');
    return result.value;
  };
  return {
    save: item => send('save', { item }),
    take: (_,retry=false) => send(retry ? 'retryProfile' : 'take'),
    lobby: () => send('lobby'),
    cancel: token => send('cancel', { token })
  };
}

// One attempt per explicit join. The target page always rejoins with navigation
// disabled, including after network reconnects or a change of host.
class WatchOpener {
  constructor(store, currentURL, navigate) {
    this.store = store;
    this.currentURL = currentURL;
    this.navigate = navigate;
    this.reset();
  }
  reset(navigating = false) {
    if (this.saving) this.discard(this.saving.token);
    if (this.committed && !navigating) this.discard(this.committed.token);
    this.saving = null;
    this.committed = null;
    this.until = 0;
    this.issue = '';
    this.manual = null;
  }
  arm(enabled) {
    this.reset();
    if (enabled) this.until = Date.now() + OPEN_WINDOW;
  }
  async discard(token) {
    try { await this.store?.cancel(token); } catch {}
  }
  get opening() { return !!(this.saving || this.committed); }
  checkNavigation() {
    // A cancelled beforeunload dialog may leave the source document active.
    if (this.committed && Date.now() - this.committed.at > 15000) {
      const { dest, route } = this.committed;
      route?.cancelMove();
      this.reset();
      this.issue = 'manual';
      this.manual = dest;
    }
  }

  // Called only after signature verification, election, term and freshness checks.
  consider(room, state) {
    if (this.opening) return true;
    if (room.isHost || room.status !== 'online' || !room.leader) return false;
    if (!this.until || Date.now() >= this.until || state.ad) return false;
    const dest = watchURL(state.contentId);
    if (!dest || state.platform !== 'Netflix') {
      // A real non-Netflix playback session must never trigger a late redirect.
      if (state.platform && state.platform !== 'Netflix') this.until = 0;
      return false;
    }
    this.until = 0;
    if (watchIdAt(this.currentURL()) === state.contentId) return false;
    const item = makeTransfer(room.cfg, room.leader, state.contentId);
    this.saving = item;
    this.transition = this.move(room, item, dest);
    return true;
  }

  openSaved(room, mark) {
    const dest=watchURL(mark.title);
    if (!dest || !room.isHost || !this.until || Date.now()>=this.until || this.opening) return false;
    this.until=0;
    if (watchIdAt(this.currentURL())===mark.title) return false;
    const item=makeTransfer(room.cfg,room.leader,mark.title);
    this.saving=item;
    this.transition=this.move(room,item,dest,mark);
    return true;
  }

  openChoice(room,choice){
    // Only invoked by a trusted local button after displaying the title number.
    if(!choice || room.choice!==choice || Date.now()>=choice.expires || !watchURL(choice.id) ||
       !isNetflixWeb(this.currentURL()) || this.opening || !validId(room.leader) ||
       room.status!=='online'|| !room.cfg || !this.store)return false;
    if(watchIdAt(this.currentURL())===choice.id)return false;
    this.until=0;
    const item={...makeTransfer(room.cfg,room.leader,choice.id),switching:true};
    this.saving=item;
    this.transition=this.move(room,item,watchURL(choice.id),null,choice);
    return true;
  }
  async move(room, item, dest, mark=null, choice=null) {
    const session = room.gen, term = room.term;
    const active = () => this.saving === item && room.gen === session &&
      room.status === 'online' && room.leader === item.host && room.term === term &&
      (choice ? room.choice?.id===item.title && choice.expires>Date.now() :
       mark ? room.isHost && room.restoring===mark :
       room.lastHost?.d.contentId === item.title && !room.lastHost.d.ad);
    try {
      room.update();
      if (!this.store || !validTransfer(item)) throw Error('No private tab store');
      if (room.route?.key) {
        await room.route.prepare(item);
        if (!active()) throw Error('Join changed');
      }
      const saved = this.store.save(item);
      // A slow write can complete after the timeout or an explicit leave.
      Promise.resolve(saved).then(() => {
        if (this.saving !== item && this.committed?.token !== item.token) this.discard(item.token);
      }, () => {});
      await withDeadline(saved);
      if (!active()) throw Error('Join changed');
      // Withdraw the old identity so peers need not wait for presence expiry.
      room.send('depart', {});
      await withDeadline(room.tx, 1200).catch(() => {});
      if (!active()) throw Error('Join changed');
      this.saving = null;
      this.committed = { token: item.token, dest, at: Date.now(), route:room.route };
      this.navigate(dest);
    } catch {
      if (item.routeKey && room.route?.key === item.routeKey) room.route.cancelMove();
      const same = this.saving === item || this.committed?.token === item.token;
      if (same) {
        this.saving = null;
        this.committed = null;
        if (room.gen === session && room.status === 'online' && room.leader === item.host &&
            (mark || choice || room.lastHost?.d.contentId === item.title)) {
          this.issue = 'manual';
          this.manual = dest;
        }
        room.update();
      }
      await this.discard(item.token);
    }
  }
}
