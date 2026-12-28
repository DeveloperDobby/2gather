// Offline integration harness for the built JS. No real network sockets or web pages.
// The broker only sees MQTT packets from the bundled MQTT.js. The document, video
// and browser/Tampermonkey tab APIs are test doubles; Web Crypto is real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const built = path => readFileSync(new URL('../dist/' + path, import.meta.url), 'utf8');
const home = 'https://www.netflix.com/browse';
const movie = 'https://www.netflix.com/watch/814205';
const common = { URL, URLSearchParams, atob, btoa, TextEncoder, TextDecoder, crypto, console, Blob,
  ArrayBuffer, Uint8Array, Uint16Array, Uint32Array, DataView, queueMicrotask, performance,
  clearTimeout, clearInterval, setTimeout: (fn, n, ...args) => setTimeout(fn, n, ...args).unref() };
async function until(check, message) {
  for (let i = 0; i < 160; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail(typeof message === 'function' ? message() : message);
}

// Only MQTT 3.1.1 CONNECT, SUBSCRIBE, QoS0 PUBLISH, PING and DISCONNECT are needed.
function relay() {
  const live = new Set();
  const wire = [];
  class Socket {
    OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    pending = Buffer.alloc(0);
    constructor(url) {
      assert.equal(new URL(url).protocol, 'wss:');
      live.add(this);
    }
    deliver(bytes) {
      const data = Uint8Array.from(bytes).buffer;
      setImmediate(() => { if (live.has(this)) this.onmessage?.({ data }); });
    }
    send(chunk) {
      this.pending = Buffer.concat([this.pending, Buffer.from(chunk)]);
      while (this.pending.length > 1) {
        const b = this.pending;
        let i = 1, size = 0, shift = 0;
        do {
          if (i === b.length) return;
          size += (b[i++] & 127) << shift;
          shift += 7;
        } while (b[i - 1] & 128);
        if (i + size > b.length) return;
        const body = b.subarray(i, i + size);
        this.pending = b.subarray(i + size);
        const type = b[0] >> 4;
        if (type === 1) this.deliver([32, 2, 0, 0]);
        if (type === 8) {
          this.topic = body.toString('utf8', 4, 4 + body.readUInt16BE(2));
          this.deliver([144, 3, body[0], body[1], 0]);
        }
        if (type === 3) {
          const len = body.readUInt16BE(0);
          const topic = body.toString('utf8', 2, len + 2);
          wire.push(body.toString('utf8', len + 2));
          for (const socket of live) if (socket.topic === topic) socket.deliver(b.subarray(0, i + size));
        }
        if (type === 12) this.deliver([208,0]);
        if (type === 14) this.close();
      }
    }
    close() {
      if (!live.delete(this)) return;
      this.readyState = 3;
      setImmediate(() => this.onclose?.({}));
    }
  }
  return { Socket, live, wire };
}

function tabAPI(kind, id, now) {
  let tab = {}, prefs = {}, handler;
  const session = new Map();
  const storage = {
    local: { get: async () => structuredClone(prefs), set: async o => { prefs = structuredClone(o); } },
    session: { get: async k => ({ [k]: session.get(k) }), set: async obj => {
      for (const [k,v] of Object.entries(obj)) session.set(k, structuredClone(v));
    }, remove: async k => session.delete(k) }
  };
  const namespace = kind === 'chromium' ? 'chrome' : 'browser';
  if (kind !== 'tm') {
    const background = { storage, tabs: { onRemoved: { addListener() {} } },
      action: { onClicked: { addListener() {} } },
      runtime: { id: 'two', onMessage: { addListener(fn) { handler = fn; } } } };
    vm.runInNewContext(built(kind + '/background.js'), { ...common, Date: class extends Date { static now() { return now.value; } }, [namespace]: background });
  }
  return {
    prefs: () => prefs,
    empty: () => session.size === 0 && Object.keys(tab).length === 0,
    onPage(url) {
      if (kind === 'tm') return {
        GM_getValue: () => structuredClone(prefs),
        GM_setValue: (_, data) => { prefs = structuredClone(data); },
        GM_getTab: cb => cb(structuredClone(tab)),
        GM_saveTab: (o, cb) => { tab = structuredClone(o); cb(); }
      };
      const runtime = { id: 'two', onMessage: { addListener() {} },
        sendMessage: msg => new Promise(resolve => {
          const sender = { url, id: 'two', frameId: 0, tab: { id } };
          if (!handler(structuredClone(msg), sender, resolve)) resolve(null);
        }) };
      return { [namespace]: { storage: { local: storage.local }, runtime } };
    }
  };
}

class Element {
  hidden = false;
  value = '';
  style = {};
  dataset = {};
  textContent = '';
  children = [];
  append(...a) { this.children.push(...a); }
  replaceChildren(...a) { this.children = a; }
  setAttribute() {}
  removeAttribute(k) { delete this[k]; }
}
function page({ kind, tab, url, bus, now, blocked = false, noVideo = false }) {
  const fields = {}, events = {}, intervals = new Set(), urls = [];
  const shadow = {
    set innerHTML(html) {
      for (const [,attrs,id] of html.matchAll(/<\w+\b([^<>]*?\bid="([^"]+)"[^<>]*)>/g)) {
        const el = fields[id] = new Element();
        el.value = attrs.match(/value="([^"]*)"/)?.[1] || '';
        el.hidden = /\bhidden\b/.test(attrs);
        el.checked = /\bchecked\b/.test(attrs);
      }
    },
    getElementById: id => fields[id]
  };
  const location = { href: url, assign: href => urls.push(href) };
  const document = { location, documentElement: new Element(), addEventListener() {},
    createElement: () => Object.assign(new Element(), { attachShadow() { return shadow; } }),
    querySelectorAll: selector => selector === 'video' && !noVideo && url !== home ? [video] : [] };
  const video = {
    ownerDocument: document, isConnected: true, readyState: 4, paused: true, currentTime: 0, calls: 0,
    playbackRate: 1, duration: 120, seekable: { length: 1, start: () => 0, end: () => 120 },
    addEventListener() {}, removeEventListener() {}, pause() { this.paused = true; },
    play() {
      this.calls++;
      if (blocked && this.calls === 1) return Promise.reject(new DOMException('gesture needed','NotAllowedError'));
      this.paused = false;
      return Promise.resolve();
    }
  };
  const env = {
    ...common, AbortController: class extends AbortController {}, AbortSignal, ...tab.onPage(url), document, location, confirm:()=>true, navigator: { userAgent: 'Offline unit test' },
    WebSocket: bus.Socket, isSecureContext: true, addEventListener: (k, f) => { events[k] = f; },
    Date: class extends Date { static now() { return now.value; } },
    setInterval(fn, ms) {
      if (ms !== 1000 && ms !== 1500) return setInterval(fn, ms).unref();
      const item = { fn, ms };
      intervals.add(item);
      return item;
    },
    clearInterval(item) { if (!intervals.delete(item)) clearInterval(item); }
  };
  env.window = env.self = env.top = env;
  vm.runInNewContext(built(kind === 'tm' ? '2gather.user.js' : kind + '/app.js'), env, { filename: kind + '.js' });
  const tick = () => { for (const timer of intervals) timer.fn(); };
  const online = () => until(() => fields.launch.dataset.online === 'true',
    () => kind + ' did not connect. ' + fields.notice.textContent);
  return { fields, urls, video, tick, online, events, showVideo: () => { noVideo = false; }, close: () => events.pagehide() };
}

for (const kind of ['tm', 'chromium', 'safari']) {
  test(kind + ' bundle joins a live simulated room, reloads once, follows the original host and pauses', async t => {
    const bus = relay(), now = { value: Date.now() };
    const host = page({ kind, tab: tabAPI(kind, 1, now), url: movie, bus, now });
    const tab = tabAPI(kind, 2, now);
    const guest = page({ kind, tab, url: home, bus, now });
    const pages = [host, guest];
    t.after(() => { for (const p of pages) p.close(); });
    await wait(1);
    host.video.paused = false;
    host.video.currentTime = 38;
    host.fields.name.value = 'Host A';
    host.fields.new.onclick();
    const code = host.fields.code.value;
    assert.equal(code.length, 43);
    host.fields.join.onclick();
    await host.online();
    now.value += 2000;
    host.tick();
    assert.match(host.fields.status.textContent, /방장/);
    assert.equal(guest.fields.autoOpen.checked, true);
    guest.fields.code.value = code;
    guest.fields.name.value = 'Guest B';
    guest.fields.user.value = 'qa';
    guest.fields.pass.value = 'testOnly';
    guest.fields.join.onclick();
    await guest.online();
    now.value += 2000;
    host.tick();
    await until(() => guest.urls.length > 0, () => 'No auto-open. ' + guest.fields.notice.textContent);
    assert.deepEqual(guest.urls, [movie]);
    assert(!tab.empty());
    assert(!JSON.stringify(tab.prefs()).includes(code));
    assert(!JSON.stringify(tab.prefs()).includes('testOnly'));
    guest.close();
    const blocked = kind === 'tm';
    const resumed = page({ kind, tab, url: guest.urls[0], bus, now, blocked });
    pages.push(resumed);
    await resumed.online();
    assert(tab.empty());
    now.value += 2000;
    resumed.tick();
    assert.doesNotMatch(resumed.fields.status.textContent, /방장/);
    host.tick();
    await until(() => resumed.video.calls, 'Expected a first play attempt');
    if (blocked) {
      await until(() => !resumed.fields.tap.hidden, 'Expected a visible play button');
      assert(!resumed.fields.assist.hidden);
      assert(resumed.video.paused);
      resumed.fields.tap.onclick();
      assert.equal(resumed.video.calls, 2);
      await until(() => resumed.fields.tap.hidden, 'Tap prompt must close after success');
    }
    assert(!resumed.video.paused);
    assert.equal(resumed.video.currentTime, 38);
    assert.match(resumed.fields.status.textContent, /참여자/);
    assert(resumed.fields.members.children.some(li => li.textContent.includes('Host A ★')));
    now.value += 1000;
    host.video.currentTime = 67;
    host.video.paused = true;
    host.tick();
    await until(() => resumed.video.paused && resumed.video.currentTime === 67, 'Expected a pause and seek');
    assert.equal(resumed.urls.length, 0);
    assert(bus.wire.length > 5);
    for (const raw of bus.wire) {
      assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['ct','iv']);
      assert(!raw.includes(code));
    }
    resumed.fields.leave.onclick();
    assert.equal(resumed.fields.launch.dataset.online, 'false');
  });
}

for (const outcome of ['redirect', 'no-player', 'late-player', 'same-title', 'opt-out']) {
  test('join outcome with simulated Netflix UI: ' + outcome, async t => {
    const kind = 'tm', bus = relay(), now = { value: Date.now() };
    const host = page({ kind, tab: tabAPI(kind, 1, now), url: movie, bus, now });
    const tab = tabAPI(kind, 2, now);
    const guest = page({ kind, tab, url: outcome === 'same-title' ? movie : home, bus, now });
    const pages = [host, guest];
    t.after(() => { for (const p of pages) p.close(); });
    await wait(1);
    host.video.paused = false;
    host.video.currentTime = 17;
    host.fields.new.onclick();
    guest.fields.code.value = host.fields.code.value;
    host.fields.join.onclick();
    await host.online();
    now.value += 2000;
    host.tick();
    guest.fields.autoOpen.checked = outcome !== 'opt-out';
    guest.fields.join.onclick();
    await guest.online();
    now.value += 2000;
    host.tick();
    if (outcome === 'same-title') {
      await until(() => guest.video.calls > 0, 'Expected playback without reloading');
      assert.equal(guest.video.currentTime, 17);
      assert.deepEqual(guest.urls, []);
      assert(tab.empty());
      return;
    }
    if (outcome === 'opt-out') {
      await until(() => guest.fields.members.children.length === 2, 'Members did not connect');
      await wait(40);
      assert.deepEqual(guest.urls, []);
      assert(tab.empty());
      return;
    }
    await until(() => guest.urls.length, 'Expected navigation');
    guest.close();
    const redirected = outcome === 'redirect';
    const landing = page({ kind, tab, bus, now, noVideo: true,
      url: redirected ? 'https://www.netflix.com/login' : movie });
    pages.push(landing);
    if (redirected) {
      await until(() => !landing.fields.panel.hidden, 'Expected access notice on sign-in redirect');
      assert.match(landing.fields.notice.textContent, /로그인/);
      assert.equal(landing.fields.launch.dataset.online, 'false');
      assert.equal(landing.fields.code.value, '');
    } else {
      await landing.online();
      now.value += 2000;
      host.tick();
      await until(() => landing.fields.members.children.length === 2 && landing.fields.assist.hidden,
        'Expected the host to be confirmed');
      for (let i = 0; i < 3; i++) {
        now.value += 8000;
        host.tick();
        await wait(25);
        landing.tick();
        await wait(25);
      }
      assert.match(landing.fields.assistText.textContent, /재생할 영상을 찾지 못했습니다/);
      assert(landing.fields.tap.hidden);
      assert.equal(landing.video.calls, 0);
      if (outcome === 'late-player') {
        landing.showVideo();
        host.tick();
        await until(() => landing.video.calls > 0, 'Expected automatic sync after delayed metadata');
        assert.equal(landing.video.currentTime, 17);
        assert(landing.fields.assist.hidden);
      }
    }
    assert(tab.empty());
    assert.deepEqual(landing.urls, []);
  });
}

import { profile as connectProfile } from './fixtures/connect.mjs';
test('Connect package: actual encrypted join, approved route, transfer, playback, pause and restoration', async t => {
  const bus=relay(),now={value:Date.now()}, kind='connect';
  const p=connectProfile(now);
  assert((await p.approve()).ok);
  const host=page({kind:'tm',tab:tabAPI('tm',1,now),url:movie,bus,now});
  const guest=page({kind,tab:p.tab(),url:home,bus,now});
  const pages=[host,guest];
  t.after(()=>{for(const one of pages)one.close();});
  await until(()=>guest.fields.useRelay.checked,'Expected approved relay');
  host.video.paused=false;
  host.video.currentTime=24;
  host.fields.new.onclick();
  guest.fields.code.value=host.fields.code.value;
  host.fields.join.onclick();
  await host.online();
  now.value+=2000;
  host.tick();
  guest.fields.join.onclick({isTrusted:false});
  assert(!p.pref.applied);
  guest.fields.join.onclick({isTrusted:true});
  await guest.online();
  assert(p.pref.applied);
  now.value+=2000;
  host.tick();
  await until(()=>guest.urls.length,'Expected the approved transition');
  assert.deepEqual(guest.urls,[movie]);
  guest.close();
  p.api.tabs.onUpdated.fire(1,{status:'loading',url:movie},{url:movie});
  const member=page({kind,tab:p.tab(),url:movie,bus,now});
  pages.push(member);
  await member.online();
  assert(p.pref.applied);
  assert.equal(p.calls.length,2);
  now.value+=2000;
  host.tick();
  await until(()=>!member.video.paused,'No playback after transfer');
  assert.equal(member.video.currentTime,24);
  now.value+=1000;
  host.video.paused=true;
  host.video.currentTime=44;
  host.tick();
  await until(()=>member.video.paused && member.video.currentTime===44,'No synchronized pause');
  assert(!JSON.stringify(bus.wire).includes(p.token));
  member.fields.leave.onclick();
  await until(()=>!p.pref.applied,'Not restored on leave');
  assert.equal(p.session.db.size,0);
});
test('Connect stops on a rejected device key and never falls back to silent navigation',async t => {
  const bus=relay(),now={value:Date.now()},p=connectProfile(now);
  await p.approve();
  p.pref.status=401;
  const client=page({kind:'connect',tab:p.tab(),url:home,bus,now});
  t.after(()=>client.close());
  await until(()=>client.fields.useRelay.checked,'Missing relay after configuration');
  client.fields.new.onclick();
  client.fields.join.onclick({isTrusted:true});
  await until(()=>client.fields.notice.textContent.includes('기기 키'), 'Expected authentication error');
  assert.equal(client.fields.launch.dataset.online,'false');
  assert.equal(p.pref.applied,null);
  assert.deepEqual(client.urls,[]);
});
test('Connect respects per-join opt-out without contacting the relay again',async t => {
  const bus=relay(),now={value:Date.now()},p=connectProfile(now);
  await p.approve();
  const client=page({kind:'connect',tab:p.tab(),url:home,bus,now});
  t.after(()=>client.close());
  await until(()=>client.fields.useRelay.checked,'Missing relay after configuration');
  client.fields.useRelay.checked=false;
  client.fields.new.onclick();
  client.fields.join.onclick({isTrusted:true});
  await client.online();
  assert.equal(p.calls.length,1);
  assert.equal(p.pref.applied,null);
});

for (const kind of ['tm','safari','chromium']) {
  test(kind+' profile chooser requires a tap and never puts room credentials in the destination',async t=>{
    const now={value:Date.now()}, tab=tabAPI(kind,1,now),bus=relay();
    const code=Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const item={token:code,host:code,at:now.value,title:'nf:814205',
      cfg:{broker:'wss://rooms.example/mqtt',name:'Member',code,username:'',password:''}};
    if(kind==='tm')tab.onPage(home).GM_saveTab({twoGatherWatchV1:item},()=>{});
    else {
      const {runtime}=Object.values(tab.onPage(home))[0];
      assert((await runtime.sendMessage({action:'twoGatherWatchV1',op:'save',item})).ok);
    }
    const page1=page({kind,tab,bus,now,url:'https://www.netflix.com/profiles',noVideo:true});
    t.after(()=>page1.close());
    await until(()=>!page1.fields.restoreProfile.hidden,'resume button missing');
    await page1.fields.restoreProfile.onclick({isTrusted:false});
    assert.deepEqual(page1.urls,[]);
    await page1.fields.restoreProfile.onclick({isTrusted:true});
    await page1.fields.restoreProfile.onclick({isTrusted:true});
    assert.deepEqual(page1.urls,[movie]);
    assert.equal(page1.fields.restoreProfile.hidden,true);
    assert(!JSON.stringify(tab.prefs()).includes(code));
  });
}
test('promise-only user script APIs restore preferences and persist language without storing a pass',async t=>{
  const kind='tm', now={value:Date.now()}, bus=relay();
  let saved,menu;
  const tab={onPage:()=>({GM:{
    async getValue(){return {lang:'en',name:'Sora',autoOpen:false};},
    async setValue(_,v){saved=structuredClone(v);},async getTab(){return {};},async saveTab(){},
    registerMenuCommand(label){menu=label;}
  }})};
  const p=page({kind,tab,url:home,bus,now});
  t.after(()=>p.close());
  await until(()=>p.fields.lang.value==='en','missing async preferences');
  assert.equal(p.fields.autoOpen.checked,false);
  assert.equal(menu,'2gather');
  p.fields.code.value='not for preferences';
  p.fields.lang.value='ko';
  p.fields.lang.onchange();
  assert.equal(saved.lang,'ko');
  assert(!JSON.stringify(saved).includes('not for preferences'));
});

test('Safari bundle shows alternate-title voting and moves only on explicit acceptance',async t=>{
  const kind='safari',now={value:Date.now()},bus=relay(),tab=tabAPI(kind,2,now);
  const a=page({kind,tab:tabAPI(kind,1,now),url:movie,bus,now});
  const b=page({kind,tab,url:movie,bus,now});
  t.after(()=>{a.close();b.close();});
  a.fields.new.onclick();b.fields.code.value=a.fields.code.value;
  a.fields.join.onclick();await a.online();now.value+=2000;a.tick();
  b.fields.join.onclick();await b.online();now.value+=2000;b.tick();a.tick();
  await until(()=>a.fields.members.children.length===2,'missing guest');
  a.fields.queueName.value='Another film';
  a.fields.queueURL.value='https://www.netflix.com/watch/9876?tracking=private';
  a.fields.queueAdd.onclick();
  await until(()=>b.fields.queueList.children.length===1,'missing queue');
  const poll=p=>p.fields.queueList.children[0].children[1].children;
  poll(b)[0].onclick();
  await until(()=>poll(a)[0].textContent.endsWith('1'),'vote did not reach the host');
  poll(a)[1].onclick();
  await until(()=>!b.fields.proposal.hidden,'missing invitation to switch');
  assert.deepEqual(b.urls,[]);
  b.fields.acceptTitle.onclick({isTrusted:false});
  assert.deepEqual(b.urls,[]);
  b.fields.acceptTitle.onclick({isTrusted:true});
  await until(()=>b.urls.length,'no choice navigation');
  assert.deepEqual(b.urls,['https://www.netflix.com/watch/9876']);
  assert(!tab.empty());
});
test('Connect bundle releases its route on prolonged network loss and requires fresh join after cached page restore',async t=>{
  const p=connectProfile();
  await p.approve();
  const now={value:Date.now()},bus=relay();
  const a=page({kind:'connect',tab:p.tab(),url:movie,bus,now});
  t.after(()=>a.close());
  await until(()=>a.fields.useRelay.checked,'expected approval');
  a.fields.new.onclick();
  a.fields.join.onclick({isTrusted:true});
  await a.online();
  assert(p.pref.applied);
  a.events.offline();
  assert(!a.fields.connectionHint.hidden);
  now.value+=31000;
  a.tick();
  await until(()=>!p.pref.applied,'not restored on offline timeout');
  assert.equal(a.fields.launch.dataset.online,'false');
  a.fields.join.onclick({isTrusted:true});
  await a.online();
  a.events.pagehide({persisted:true});
  a.events.pageshow({persisted:true});
  await until(()=>!p.pref.applied,'not restored after pagehide');
  assert.equal(a.fields.launch.dataset.online,'false');
  assert.match(a.fields.notice.textContent,/Tab restored/);
});
test('a redirected Safari viewer can rejoin a room without retrying an unavailable film',async t=>{
  const kind='safari',now={value:Date.now()},bus=relay(),tab=tabAPI(kind,2,now);
  const a=page({kind,tab:tabAPI(kind,1,now),url:movie,bus,now});
  const b=page({kind,tab,url:home,bus,now});
  const pages=[a,b];
  t.after(()=>pages.forEach(p=>p.close()));
  a.fields.new.onclick();b.fields.code.value=a.fields.code.value;
  a.fields.join.onclick();await a.online();now.value+=2000;a.tick();
  b.fields.join.onclick();await b.online();now.value+=2000;a.tick();
  await until(()=>b.urls.length,'expected initial attempt');
  b.close();
  const lobby=page({kind,tab,url:home,bus,now});
  pages.push(lobby);
  await until(()=>!lobby.fields.restoreProfile.hidden,'no lobby option');
  assert.match(lobby.fields.restoreProfile.textContent,/작품 없이/);
  await lobby.fields.restoreProfile.onclick({isTrusted:false});
  assert.equal(lobby.fields.launch.dataset.online,'false');
  await lobby.fields.restoreProfile.onclick({isTrusted:true});
  await lobby.online();
  for(let n=0;n<4;n++){now.value+=2000;a.tick();lobby.tick();await wait(30);}
  assert.deepEqual(lobby.urls,[]);
  assert(tab.empty());
  assert.equal(lobby.fields.launch.dataset.online,'true');
});

// The Chromium smoke test starts with both HTML5 players paused. A room
// can be online before the member knows its leader or can seek in the clip.
test('userscript follows a paused HTML5 seek once the media range becomes available', async t => {
  const bus = relay(), now = { value: Date.now() };
  const make = id => page({ kind: 'tm', tab: tabAPI('tm', id, now),
    url: 'https://2gather.test/index.html', bus, now });
  const host = make(1), guest = make(2);
  t.after(() => { host.close(); guest.close(); });
  await wait(1);
  host.fields.name.value = 'Alice';
  host.fields.new.onclick();
  host.fields.join.onclick();
  await host.online();
  now.value += 2000;
  host.tick();
  assert.match(host.fields.status.textContent, /방장/);
  guest.fields.code.value = host.fields.code.value;
  guest.fields.name.value = 'Bob';
  guest.fields.join.onclick();
  await guest.online();
  now.value += 2000;
  host.tick();
  await until(() => guest.fields.members.children.some(li => li.textContent.includes('Alice ★')),
    'Alice was not elected as leader');
  guest.video.seekable.length = 0;
  host.video.currentTime = 20;
  now.value += 1000;
  host.tick();
  await until(() => /Outside seekable range/.test(guest.fields.notice.textContent),
    () => 'Expected range guard. ' + guest.fields.notice.textContent);
  assert.equal(guest.video.currentTime, 0);
  guest.video.seekable.length = 1;
  now.value += 1000;
  host.tick();
  await until(() => guest.video.currentTime === 20, () => guest.fields.notice.textContent);
  assert.equal(guest.video.paused, true);
  assert.equal(guest.video.calls, 0);
  assert.deepEqual(guest.urls, []);
  assert.equal(guest.fields.notice.textContent, '');
});
