// Built only into the dedicated Connect extension. The browser profile is the
// scope of proxy.settings, so there can be only one owner in this profile.
const ROUTE_ACTION = '2gather.connect.v1';
const ROUTE_SLOT = 'connectLeaseV1';
const ROUTE_CONFIG = 'connectRelayV1';
const ROUTE_ALARM = '2gather-check-lease';
const ROUTE_TTL = 90000;
const ROUTE_MAX = 6 * 3600000;

function routedName(host) {
  return VIDEO_DOMAINS.some(d => host === d || host.endsWith('.' + d));
}
function parseEndpoint(input) {
  if (typeof input !== 'string' || input.length > 290 ||
      !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?\/?$/.test(input)) throw Error('endpoint');
  const u = new URL(input);
  const labels = u.hostname.split('.');
  if (u.hostname.length > 253 || labels.length < 2 || !/^[a-z]{2,63}$/.test(labels.at(-1)) ||
      !labels.every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)) ||
      routedName(u.hostname) || u.port === '0') throw Error('endpoint');
  return { origin: u.origin, host: u.hostname, port: Number(u.port || '443') };
}
function proxyData(endpoint, end) {
  // Only local, strictly validated primitives are interpolated. No remote PAC.
  const server = JSON.stringify('HTTPS ' + endpoint.host + ':' + endpoint.port);
  return '/* 2gather connect v1 */\nfunction FindProxyForURL(url, host) {\n' +
    '  if (Date.now() >= ' + end + ') return "DIRECT";\n' +
    '  host = host.toLowerCase();\n' +
    '  var domains = ' + JSON.stringify(VIDEO_DOMAINS) + ';\n' +
    '  for (var i = 0; i < domains.length; i++) {\n' +
    '    var d = domains[i];\n' +
    '    if (host === d || host.slice(-d.length-1) === "." + d) return ' + server + ';\n' +
    '  }\n  return "DIRECT";\n}\n';
}

function installConnect(api) {
  const proxy = api.proxy.settings, local = api.storage.local, session = api.storage.session;
  // No token is exposed to content scripts, prefs, the room or invite.
  const secure = local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}).then(() => true, () => false);
  const getConfig = async () => (await local.get(ROUTE_CONFIG))[ROUTE_CONFIG];
  const lease = async () => (await session.get(ROUTE_SLOT))[ROUTE_SLOT];
  const saveLease = value => session.set({[ROUTE_SLOT]: value});
  const configAt = () => proxy.get({incognito: false});
  const now = () => Date.now();
  const alive = l => l && l.expires > now() && l.end > now() && l.started <= now() + 1000;
  const mine = state => state.levelOfControl === 'controlled_by_this_extension';
  const owns = (l, state) => mine(state) && state.value?.mode === 'pac_script' &&
    state.value.pacScript?.data === l.pac;
  const badge = text => api.action.setBadgeText({text}).catch(() => {});
  let queue = Promise.resolve();
  const serial = fn => {
    const task = queue.then(fn);
    queue = task.catch(() => {});
    return task;
  };
  const quiet = fn => { serial(fn).catch(() => badge('!')); };
  async function clearRoute() {
    // clear() removes only this extension's preference. Never overwrite a new
    // system setting, policy, or another extension with a stale snapshot.
    try {
      await proxy.clear({scope: 'regular'});
      if (mine(await configAt())) throw Error('restore');
    } catch {
      await badge('!');
      const remaining = await lease();
      if (remaining) await saveLease({...remaining,expires:0});
      throw Error('restore');
    }
    await session.remove(ROUTE_SLOT);
    await badge('');
  }
  async function reconcile() {
    const l = await lease();
    const state = await configAt();
    if (l && alive(l) && owns(l, state)) return l;
    if (l || mine(state)) await clearRoute();
    return null;
  }
  async function probe(config) {
    const ep = parseEndpoint(config.origin);
    if (!validId(config.token)) throw Error('token');
    let response;
    try {
      response = await fetch(ep.origin + '/v1/check', {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000),
        headers: {Authorization: 'Bearer ' + config.token}
      });
    } catch { throw Error('unreachable'); }
    if (response.status === 401) throw Error('token');
    if (response.status !== 204 || response.headers.get('X-2gather-Relay') !== '1') throw Error('unreachable');
    return ep;
  }
  function checkOwner(l, id, key) {
    if (!l || l.id !== id || !validId(key) || l.key !== key) throw Error('inactive');
  }
  const starting = new Set();
  function cancelPending(id, key) {
    for (const item of starting) {
      if ((id == null || id === item.id) && (!key || key === item.key)) item.cancelled = true;
    }
  }
  async function start(sender, msg, attempt) {
    if (!validId(msg.key)) throw Error('key');
    const id = sender.tab.id;
    let l = await reconcile();
    if (msg.op === 'resume') {
      checkOwner(l, id, msg.previous);
      if (!l.title || watchIdAt(sender.url) !== l.title) throw Error('destination');
      await saveLease({...l, key: msg.key, title: null, expires: now() + ROUTE_TTL});
      return true;
    }
    if (l) throw Error('busy');
    const cfg = await getConfig();
    if (!cfg) throw Error('setup');
    const ep = await probe(cfg);
    const state = await configAt();
    if (attempt.cancelled) throw Error('inactive');
    if (state.levelOfControl !== 'controllable_by_this_extension' ||
        !['system','direct'].includes(state.value?.mode)) throw Error('existing');
    const epoch = now();
    const end = epoch + ROUTE_MAX;
    const pac = proxyData(ep, end);
    l = {id, key: msg.key, started: epoch, checked: epoch, end, expires: epoch + ROUTE_TTL, pac, title: null};
    // Write first so a worker restart during set() can be recovered.
    await saveLease(l);
    if (attempt.cancelled) {
      await session.remove(ROUTE_SLOT);
      throw Error('inactive');
    }
    try {
      await proxy.set({value: {mode:'pac_script', pacScript: {mandatory:true, data:pac}}, scope:'regular'});
      if (!owns(l, await configAt()) || attempt.cancelled) throw Error('unconfirmed');
      await badge('ON');
      return true;
    } catch {
      await clearRoute();
      throw Error('unconfirmed');
    }
  }
  async function options(msg) {
    if (msg.op === 'stop' || msg.op === 'forget') {
      await clearRoute();
      if (msg.op === 'forget') await local.remove(ROUTE_CONFIG);
    }
    const active = await reconcile();
    if (msg.op === 'configure') {
      if (active) throw Error('busy');
      const endpoint = parseEndpoint(msg.origin);
      if (msg.consent !== true) throw Error('consent');
      const cfg = {origin:endpoint.origin, token:msg.token};
      await probe(cfg);
      await local.set({[ROUTE_CONFIG]:cfg});
    }
    const cfg = await getConfig();
    return {origin: cfg?.origin || '', active: !!active, end:active?.end || 0};
  }
  async function content(sender, msg, attempt) {
    const id = sender.tab.id;
    switch (msg.op) {
      case 'getPrefs': return (await local.get('settingsV2')).settingsV2 || {};
      case 'savePrefs': await local.set({settingsV2:msg.prefs}); return true;
      case 'describe': return !!(await getConfig());
      case 'options': await api.runtime.openOptionsPage(); return true;
      case 'start': case 'resume': return start(sender,msg,attempt);
      case 'end': {
        const l = await lease();
        if (l?.id === id && l.key === msg.key) await clearRoute();
        return true;
      }
      case 'pulse': case 'moving': case 'cancelMove': {
        const l = await reconcile();
        checkOwner(l,id,msg.key);
        if (msg.op==='pulse' && now()-(l.checked||l.started)>=60000) {
          // Detect device revocation even when the browser has cached proxy credentials.
          try {
            const cfg=await getConfig();
            if(!cfg)throw Error('setup');
            await probe(cfg);
            if(!alive(l)||!owns(l,await configAt()))throw Error('inactive');
            l.checked=now();
          }catch(e){
            await clearRoute();
            throw e;
          }
        }
        if (msg.op === 'moving') {
          if (!watchURL(msg.title) || l.title) throw Error('destination');
          l.title = msg.title;
        }
        if (msg.op === 'cancelMove') l.title = null;
        l.expires = now() + ROUTE_TTL;
        await saveLease(l);
        return true;
      }
      default: throw Error('unknown');
    }
  }
  api.runtime.onMessage.addListener((msg,sender,reply) => {
    if (msg?.action !== ROUTE_ACTION || sender.id !== api.runtime.id) return false;
    const admin = sender.url === api.runtime.getURL('options.html');
    if (!admin && (!Number.isInteger(sender.tab?.id) || sender.tab.id < 0 ||
        sender.tab.incognito || sender.frameId !== 0 || !isNetflixWeb(sender.url))) return false;
    const attempt = !admin && msg.op === 'start' ? {id:sender.tab.id,key:msg.key} : null;
    if (attempt) starting.add(attempt);
    if (admin && ['stop','forget'].includes(msg.op)) cancelPending();
    if (!admin && msg.op === 'end') cancelPending(sender.tab.id, msg.key);
    serial(async () => {
      if (!await secure) throw Error('storage');
      if (attempt?.cancelled) throw Error('inactive');
      return admin ? options(msg) : content(sender,msg,attempt);
    }).finally(() => starting.delete(attempt)).then(value => reply({ok:true,value}), e => reply({ok:false,error:e.message}));
    return true;
  });
  const pendingAuth = new Map();
  async function authenticate(d) {
    if (!d.isProxy || d.realm !== '2gather' || d.scheme?.toLowerCase() !== 'basic' || d.incognito ||
        !d.challenger || !routedName(new URL(d.url).hostname)) return {};
    const l = await lease();
    if (!alive(l) || !owns(l,await configAt()) || !await secure) return {};
    const cfg = await getConfig();
    if (!cfg) return {};
    const ep = parseEndpoint(cfg.origin);
    if (d.challenger.host.toLowerCase() !== ep.host || d.challenger.port !== ep.port) return {};
    for (const [id,at] of pendingAuth) if (now()-at>60000) pendingAuth.delete(id);
    if (pendingAuth.has(d.requestId) || pendingAuth.size >= 1024) return {cancel:true};
    pendingAuth.set(d.requestId,now());
    return {authCredentials:{username:'2gather', password:cfg.token}};
  }
  const filter = {urls: VIDEO_DOMAINS.map(d => 'https://*.' + d + '/*')};
  api.webRequest.onAuthRequired.addListener((d,cb) => {
    authenticate(d).then(cb, () => cb({}));
  },filter,['asyncBlocking']);
  const finish = d => pendingAuth.delete(d.requestId);
  api.webRequest.onCompleted.addListener(finish,filter);
  api.webRequest.onErrorOccurred.addListener(finish,filter);

  api.tabs.onRemoved.addListener(id => {
    cancelPending(id);
    quiet(async () => {
      if ((await lease())?.id === id) await clearRoute();
    });
  });
  api.tabs.onUpdated.addListener((id,change,tab) => {
    if (!change.status && !change.url) return;
    quiet(async () => {
      const l = await lease();
      if (l?.id !== id) return;
      const url = change.url || tab.pendingUrl || tab.url;
      // At the first loading event tab.url may still be the source document.
      // Let the next URL event or the receiving script verify the destination.
      if (l.title && change.status === 'loading' && !change.url && !tab.pendingUrl) return;
      if (l.title && watchIdAt(url) === l.title) return;
      if (change.status === 'loading' || !isNetflixWeb(url) || l.title) await clearRoute();
    });
  });
  proxy.onChange.addListener(() => quiet(reconcile));
  api.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ROUTE_ALARM) quiet(reconcile);
  });
  async function recover() {
    if (!await api.alarms.get(ROUTE_ALARM)) await api.alarms.create(ROUTE_ALARM,{periodInMinutes:0.5});
    await reconcile();
  }
  api.runtime.onStartup.addListener(() => quiet(recover));
  api.runtime.onInstalled.addListener(() => quiet(recover));
  quiet(recover);
}
