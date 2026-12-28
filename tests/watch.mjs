import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const source = ['protocol', 'watch', 'features', 'sync', 'player', 'room']
  .map(name => read('src/' + name + '.js')).join('\n');
const { watchIdAt, watchURL, makeTransfer, validTransfer, consumeTransfer, gmTransfer, WatchOpener,
  invite, Room, planSync, Player, readiness, getTransferStore } = new Function(source + '\nreturn {watchIdAt,watchURL,makeTransfer,validTransfer,consumeTransfer,gmTransfer,WatchOpener,invite,Room,planSync,Player,readiness,getTransferStore}')();
const A = invite(), B = invite(), C = invite();
const cfg = { code: invite(), name: 'Member', broker: 'wss://broker.example/mqtt', username: 'tester', password: 'private' };
const target = 'https://www.netflix.com/watch/81234567';
const title = 'nf:81234567';
const start = 'https://www.netflix.com/browse';
const state = { platform: 'Netflix', contentId: title, time: 26, duration: 100, playing: true, rate: 1,
  buffering: false, live: false, term: 0, ad: false };
const ticket = () => makeTransfer(cfg, A, title);

function tabStore() {
  let data = { other: 9 };
  return { store: gmTransfer(async () => structuredClone(data), async val => { data = structuredClone(val); }),
    read: () => data };
}
function setup({ href = start, store = tabStore().store, enabled = true, player, navigate } = {}) {
  const urls = [];
  const open = new WatchOpener(store, () => href, navigate || (url => urls.push(url)));
  const room = new Room(player || { restore() {}, snapshot() { return null; } }, () => {}, open);
  Object.assign(room, { identity: { id: B }, cfg, joined: Date.now(), status: 'online', readyAt: 0, leader: A });
  for (const id of [A,C]) room.peers.set(id, { id, leader: A, joined: room.joined - 3000, seen: room.joined, term: 0 });
  open.arm(enabled);
  function signal(extra = {}, id = A) {
    const ts = Date.now();
    room.receive({ id, type: 'state', ts, data: { ...state, at: ts, ...extra } });
  }
  return { room, open, urls, signal };
}

test('only canonical Netflix watch addresses and numeric title identifiers are accepted', () => {
  assert.equal(watchURL(title), target);
  assert.equal(watchIdAt(target + '?track=5#t=10'), title);
  assert.equal(watchIdAt('https://netflix.com/ko-KR/watch/81234567/'), title);
  for (const url of [start, 'http://www.netflix.com/watch/123', 'https://www.netflix.com.example/watch/123',
    'https://user@www.netflix.com/watch/123', target + '/more', 'https://www.netflix.com:9000/watch/123',
    'https://www.netflix.com/title/123', 'https://netflix.com/watch/-123']) assert.equal(watchIdAt(url), null);
  for (const id of [null, 123, 'nf:-123', 'nf:0', 'nf:1/2', 'nf:2#key', 'nf:2?url=example', 'nf:1\n', target, 'nf:12345678901234567'])
    assert.equal(watchURL(id), null);
});

test('callback and promise tab APIs keep credentials out of the URL and consume once', async () => {
  for (const asyncAPI of [false, true]) {
    let tab = { other: 17 };
    const get = cb => cb(structuredClone(tab));
    const save = (data, cb) => { tab = structuredClone(data); cb(); };
    const gm = { getTab: async () => structuredClone(tab), saveTab: async data => { tab = structuredClone(data); } };
    const store = new Function('GM_getTab', 'GM_saveTab', 'GM', source + '\nreturn getTransferStore(null,true)')
      (asyncAPI ? undefined : get, asyncAPI ? undefined : save, asyncAPI ? gm : undefined);
    await store.save(ticket());
    assert.deepEqual(await store.take(target), { cfg, host: A, title });
    assert.equal(await store.take(target), null);
    assert.deepEqual(tab, { other: 17 });
  }
  assert.equal(getTransferStore(null, true), null);
});

test('wrong target, sign-in redirect, invalid configuration and expired transfers never return secrets', async () => {
  const { store } = tabStore();
  for (const url of ['https://www.netflix.com/login', 'https://www.netflix.com/watch/2']) {
    await store.save(ticket());
    assert.deepEqual(await store.take(url), { missed: true });
    assert.equal(await store.take(target), null);
  }
  const t = ticket();
  assert.equal(consumeTransfer(t, 'https://netflix.com.invalid/watch/81234567'), null);
  assert(!validTransfer(t, t.at + 90000));
  assert(!validTransfer(t, t.at - 1));
  assert(!validTransfer({ ...t, cfg: { ...cfg, code: 'bad' } }));
  assert(!validTransfer({ ...t, cfg: { ...cfg, broker: 'ws://broker.example' } }));
  assert(!validTransfer({ ...t, host: 'bad' }));
  assert.equal(consumeTransfer({ ...t, at: Date.now() - 90001 }, target), null);
});

test('first fresh signed-host state requests exactly one official navigation, even if paused', async () => {
  const { store } = tabStore();
  const { signal, urls, open, room } = setup({ store });
  signal({ playing: false, url: 'https://other.example' });
  signal({ playing: false });
  await open.transition;
  signal({ contentId: 'nf:46' });
  assert.deepEqual(urls, [target]);
  room.leave({ navigating: true });
  assert.deepEqual(await store.take(target), { cfg, title, host: A });
});

test('non-host, stale signal, ad, malformed content and unrelated platform cannot open a title', async () => {
  const { signal, urls, open } = setup();
  signal({}, C);
  for (const bad of [{ at: Date.now() - 6500 },{ at: Date.now() + 4000 },{ ad: true },{ term: 1 },
    { contentId: 'nf:123?track=' },{ contentId: null },{ playing: 'yes' },{ platform: 'YouTube' }]) signal(bad);
  signal();
  await open.transition;
  assert.deepEqual(urls, []);
});

test('opt-out, already watching, and an expired join window preclude later redirects', async () => {
  for (const option of [{ enabled: false },{ href: target + '?foo=2' },{ expired: true }]) {
    const { signal, urls, open } = setup(option);
    if (option.expired) open.until = Date.now() - 1;
    signal();
    signal({ contentId: 'nf:3' });
    await open.transition;
    assert.deepEqual(urls, []);
  }
});

test('leaving the room while tab storage is pending invalidates the write and navigation', async () => {
  const { store } = tabStore();
  const gate = Promise.withResolvers();
  const delayed = { ...store, async save(item) { await gate.promise; return store.save(item); } };
  const { room, open, signal, urls } = setup({ store: delayed });
  signal();
  room.leave();
  gate.resolve();
  await open.transition;
  assert.deepEqual(urls, []);
  assert.equal(await store.take(target), null);
});

test('if storage is unavailable or navigation was cancelled, the manual option has no secrets', async () => {
  for (const option of [{ store: null }, { navigate() { throw new Error('blocked'); } },{}]) {
    const { signal, open } = setup(option);
    signal();
    await open.transition;
    if (open.committed) {
      open.committed.at -= 16000;
      open.checkNavigation();
    }
    assert.equal(open.issue, 'manual');
    assert.equal(open.manual, target);
    assert.equal(open.opening, false);
  }
});

test('trailer, wrong episode and alternate edition cannot be controlled', () => {
  const local = { ...state, ranges: [[0,100]] };
  for (const change of [{ contentId: null },{ contentId: 'nf:9' },{ duration: 130 },{ ad: true }])
    assert(planSync({ ...local, ...change }, state, 0).error);
  assert.equal(readiness({ ...state, contentId: null }), 'no-video');
  assert.equal(planSync({ ...local, time: 0, playing: false, ranges: [] }, state, 0).seek, null);
  assert.equal(planSync({ ...local, time: 0, playing: false, ranges: [] }, state, 0).playing, true);
  assert(planSync({ ...local, time: 0, playing: false, ranges: [] }, { ...state, time: 151 }, 0).error);
});

test('play is attempted once, then retried synchronously only upon a tap with fresh host state', async () => {
  let calls = 0;
  const player = new Player(() => {});
  const v = player.video = { paused: true, playbackRate: 1, currentTime: 0,
    play() {
      if (++calls === 1) return Promise.reject(new DOMException('tap required','NotAllowedError'));
      this.paused = false;
      return Promise.resolve();
    }, pause() { this.paused = true; } };
  player.snapshot = () => ({ ...state, playing: !v.paused, time: v.currentTime, needsGesture: player.blocked, ranges: [[0,100]] });
  const { signal, room } = setup({ player, href: target });
  signal();
  await new Promise(setImmediate);
  assert(player.blocked);
  assert.equal(readiness(player.snapshot()), 'tap-to-play');
  signal();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  room.lastHost.at -= 6000;
  room.retryPlayback();
  assert.equal(calls, 1);
  signal({ playing: false });
  room.retryPlayback();
  assert.equal(calls, 1);
  signal({ time: 32 });
  const retry = room.retryPlayback();
  assert.equal(calls, 2);
  await retry;
  assert(!v.paused && v.currentTime >= 32 && v.currentTime < 33);
  signal({ playing: false, time: 42 });
  assert(v.paused);
  assert.equal(v.currentTime, 42);
});

test('rejoin pins the original host and title, cannot self-elect and times out offline', () => {
  const { room, signal } = setup({ enabled: false });
  Object.assign(room, { expectedHost: A, expectedTitle: title, leader: null, waitStarted: Date.now() });
  room.peers.delete(A);
  room.elect();
  assert.equal(room.leader, null);
  room.receive({ type: 'presence', id: A, ts: Date.now(), data: { leader: A, term: 0, name: 'H', joined: Date.now() } });
  assert.equal(room.leader, A);
  signal({ contentId: 'nf:9' });
  assert.equal(room.expectedHost, A);
  assert(!room.lastHost);
  room.status = 'connecting';
  room.waitStarted -= 21000;
  room.tick();
  assert.equal(room.status, 'offline');
  assert.match(room.notice, /Host unavailable/);
});

test('missing local media is reported without guessing why playback is unavailable', async () => {
  const { room, signal, urls } = setup({ href: target });
  signal();
  assert.equal(room.localReadiness(null), 'no-video');
  room.waitingVideo -= 21000;
  signal();
  assert.equal(room.localReadiness(null), 'unavailable');
  assert.deepEqual(urls, []);
});

for (const platform of ['chromium','safari']) {
  test(platform + ' packaged background binds each ticket to its tab, top frame and exact URL', async () => {
    const db = new Map();
    let listener, removed;
    const api = {
      action: { onClicked: { addListener() {} } },
      runtime: { id: 'two', onMessage: { addListener(f) { listener = f; } } },
      storage: platform === 'chromium' ? { session: {
        get: async k => ({ [k]: db.get(k) }), set: async o => Object.entries(o).forEach(([k,v]) => db.set(k,v)),
        remove: async k => db.delete(k) } } : {},
      tabs: { onRemoved: { addListener(f) { removed = f; } } }
    };
    vm.runInNewContext(read('dist/' + platform + '/background.js'), {
      [platform === 'chromium' ? 'chrome' : 'browser']: api, URL, TextEncoder, TextDecoder, btoa, atob,
      setTimeout() {}, crypto
    });
    function send(tab, overrides = {}) {
      return msg => new Promise(resolve => {
        const sender = { id: 'two', frameId: 0, tab: { id: tab }, url: target, ...overrides };
        if (!listener(structuredClone(msg), sender, resolve)) resolve(null);
      });
    }
    const client = (id, opts) => getTransferStore({ runtime: { sendMessage: send(id, opts) } }, false);
    const store = client(20);
    const t = ticket();
    await store.save(t);
    assert.equal(await client(21).take(), null);
    await assert.rejects(client(20, { frameId: 1 }).take());
    await assert.rejects(client(20, { id: 'other' }).take());
    const takes = await Promise.all([store.take(),store.take()]);
    assert.equal(takes.filter(x => x?.cfg?.code === cfg.code).length, 1);
    await store.save(t);
    assert.equal((await client(20, { url: start }).take()).missed, true);
    assert.equal(await store.take(), null);
    await store.save(t);
    removed(20);
    assert.equal(await store.take(), null);
    await assert.rejects(store.save({ ...t, at: 0 }));
    await store.save(t);
    await store.cancel(t.token);
    assert.equal(await store.take(), null);
    assert.equal(db.size, 0);
  });
}

test('profile recovery is private, expires, and allows a single return to the exact title', async () => {
  const {store,read}=tabStore();
  const item=ticket(), profile='https://www.netflix.com/ko-KR/profiles';
  await store.save(item);
  assert.equal(await store.take(start,true),null);
  const offer=await store.take(profile);
  assert.deepEqual(offer,{profile:true,title,until:item.at+90000});
  assert.deepEqual(await store.take(start),offer);
  assert.deepEqual(await store.take(start,true),offer);
  assert.equal(await store.take(start,true),null);
  assert.deepEqual(await store.take(target),{cfg,title,host:A});
  assert.deepEqual(read(),{other:9});
  await store.save({...ticket(),at:Date.now()-91000});
  assert.equal(await store.take(profile),null);
  await store.save({...ticket(),routeKey:C});
  assert.deepEqual(await store.take(profile),{missed:true,routeKey:C});
  assert.equal(await store.take(target),null);
});
test('profile recovery discards unexpected sites, logins and repeated redirects',async()=>{
  for(const dest of ['https://example.org/profiles','https://www.netflix.com/login',start]){
    const {store}=tabStore();
    await store.save(ticket());
    assert(!((await store.take(dest))?.profile));
    assert.equal(await store.take(target),null);
  }
  const {store}=tabStore(), profile='https://www.netflix.com/profilesgate';
  await store.save(ticket());
  assert((await store.take(profile)).profile);
  assert((await store.take(profile,true)).profile);
  assert.deepEqual(await store.take(profile),{missed:true});
  assert.equal(await store.take(target),null);
});
test('player only marks explicit ad state or a visible countdown on supported sites',()=>{
  const player=new Player(()=>{});
  const v=player.video={ownerDocument:{location:{href:target},querySelector:()=>null},closest:()=>null};
  assert.equal(player.isAd(),false);
  v.ownerDocument.querySelector=()=>({getClientRects:()=>[]});
  assert.equal(player.isAd(),false);
  v.ownerDocument.querySelector=()=>({getClientRects:()=>[{}]});
  assert.equal(player.isAd(),true);
  v.ownerDocument.querySelector=()=>null;
  for(const url of ['https://chzzk.naver.com/video/222','https://play.sooplive.co.kr/example/123']){
    v.ownerDocument.location.href=url;
    v.closest=()=>({});
    assert.equal(player.isAd(),true);
  }
  v.ownerDocument.location.href='https://example.com/';
  assert.equal(player.isAd(),false);
});
test('a return to browse can be redeemed for lobby access only once without allowing a new title redirect',async()=>{
  const {store}=tabStore();
  const item=ticket();
  await store.save(item);
  assert.equal(await store.lobby(start),null);
  const result=await store.take(start);
  assert.deepEqual(result,{missed:true,lobby:true,until:item.at+90000});
  assert.equal(await store.lobby('https://example.com/browse'),null);
  assert.deepEqual(await store.lobby(start),cfg);
  assert.equal(await store.lobby(start),null);
  assert.equal(await store.take(target),null);
  await store.save({...ticket(),routeKey:C});
  assert.deepEqual(await store.take(start),{missed:true,routeKey:C});
  assert.equal(await store.lobby(start),null);
});
