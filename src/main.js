// The bundle sets USERSCRIPT at build time. Never ask a web page for storage.
if (window.top === window && globalThis.isSecureContext) {
  const api = USERSCRIPT ? null : (globalThis.browser || globalThis.chrome);
  const settings = {
    async get() {
      if (CONNECT_BUILD) return routeCommand(api,'getPrefs');
      if (USERSCRIPT && typeof GM_getValue === 'function') return await GM_getValue('settings-v2', {});
      if (USERSCRIPT && typeof GM !== 'undefined' && GM.getValue) return await GM.getValue('settings-v2',{});
      if (api?.storage?.local) return (await api.storage.local.get('settingsV2')).settingsV2 || {};
      return {};
    },
    async set(data) {
      if (CONNECT_BUILD) return routeCommand(api,'savePrefs',{prefs:data});
      if (USERSCRIPT && typeof GM_setValue === 'function') return await GM_setValue('settings-v2', data);
      if (USERSCRIPT && typeof GM !== 'undefined' && GM.setValue) return await GM.setValue('settings-v2',data);
      if (api?.storage?.local) await api.storage.local.set({ settingsV2: data });
    }
  };

  const store = getTransferStore(api, USERSCRIPT);
  const opener = new WatchOpener(store, () => location.href, url => location.assign(url));
  let ui;
  const player = new Player(() => room.onPlayer());
  const room = new Room(player, () => {
    if (room.status === 'offline' && room.notice) ui?.show();
    else ui?.render();
  }, opener);
  if (CONNECT_BUILD) room.route = new RoomRoute(api, room);
  ui = createUI(room, player, settings);

  if (USERSCRIPT && typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('2gather — 열기 / 닫기', ui.toggle);
  }
  else if (USERSCRIPT && typeof GM !== 'undefined' && GM.registerMenuCommand) {
    GM.registerMenuCommand('2gather',ui.toggle);
  }
  api?.runtime?.onMessage?.addListener(msg => {
    if (msg?.action === 'toggle2gather') ui.toggle();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) room.wake(); });
  let suspended=false;
  window.addEventListener('offline',()=>{
    if(!room.client)return;
    room.networkOffline=true;
    room.interrupted();
    room.player.restore();
    room.update();
  });
  window.addEventListener('online',()=>room.wake());
  window.addEventListener('pageshow', (event) => {
    if(event?.persisted && suspended && !room.client){
      suspended=false;
      room.notice='저장된 탭으로 돌아왔습니다. 다시 참여해 주세요. / Tab restored. Please rejoin.';
      ui.show();
    }else room.wake();
  });
  window.addEventListener('pagehide', (event) => {
    suspended=!!(event?.persisted && room.client);
    room.leave({ navigating: true });
  });

  async function restoreAfterOpen() {
    if (!store || !isNetflixWeb(location.href)) return;
    const gen = room.gen;
    let data;
    try {
      data = await withDeadline(store.take(location.href));
    } catch {
      // Do not auto-join from local preferences or ask the page for secrets.
      return;
    }
    if (!data || gen !== room.gen || room.status !== 'offline') return;
    if (data.lobby) {
      room.notice='작품을 열지 못했습니다. 방에 돌아가 다른 작품에 투표할 수 있습니다. / Title did not open. Rejoin to vote for another.';
      ui.offerResume(async()=>{
        if(room.gen!==gen || room.status!=='offline'|| Date.now()>=data.until)return false;
        const cfg=await withDeadline(store.lobby(location.href));
        if(!cfg||room.gen!==gen||room.status!=='offline'||Date.now()>=data.until)return false;
        await room.join(cfg,{autoOpen:false});
        return true;
      },data.until,true);
      return;
    }
    if (data.profile) {
      ui.offerResume(async () => {
        if (room.gen!==gen || room.status!=='offline' || Date.now()>=data.until) return false;
        const approved=await withDeadline(store.take(location.href,true));
        if (room.gen!==gen || !approved || approved.title!==data.title || !watchURL(data.title)) return false;
        location.assign(watchURL(data.title));
        return true;
      },data.until);
      return;
    }
    if (data.missed || data.title !== watchIdAt(location.href)) {
      if (room.route && data.routeKey) room.route.call('end',{key:data.routeKey}).catch(() => {});
      room.notice = '넷플릭스에서 작품을 열지 못했습니다. 로그인과 시청 가능 여부를 확인한 후 다시 참여해 주세요. / Check Netflix access and rejoin.';
      ui.show();
      return;
    }
    await room.join(data.cfg, { resume: data });
  }
  ui.render();
  void restoreAfterOpen();
  setInterval(() => {
    if (document.hidden) return;
    if (ui.profilePending() && watchIdAt(location.href)) {
      ui.dismissResume();
      void restoreAfterOpen();
    }
    ui.render();
  }, 1500);
}
