import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { profile, key, relayURL, titleURL } from './fixtures/connect.mjs';
const drain = () => new Promise(setImmediate);

test('proxy permissions stay exclusive to the dedicated desktop build', () => {
  for (const name of ['safari','chromium','connect']) {
    const m = JSON.parse(readFileSync(new URL('../dist/'+name+'/manifest.json', import.meta.url)));
    assert.equal(m.permissions.includes('proxy'), name === 'connect');
    if (name === 'connect') {
      assert.equal(m.incognito,'not_allowed');
      assert(m.permissions.includes('webRequestAuthProvider'));
      assert.equal(m.content_scripts[0].matches.length,2);
    }
  }
});
test('only the extension settings page may approve one HTTPS server and private token',async () => {
  const p = profile();
  const config = {origin:relayURL,token:p.token,consent:true};
  assert.equal((await p.send('configure',config)).ok,false);
  assert.equal((await p.admin('configure',{...config,consent:false})).ok,false);
  for (const origin of ['http://relay.example.org', 'https://a:pass@relay.example.org',
    'https://relay.example.org/path','https://relay.example.org#frag','https://www.netflix.com',
    'https://relay.example.org?extra=1','https://1.2.3.4','https://relay.example.org:0']) {
    assert.equal((await p.admin('configure',{...config,origin})).ok,false);
  }
  assert.equal(p.calls.length,0);
  assert((await p.approve()).ok);
  assert.equal(p.local.accessLevel,'TRUSTED_CONTEXTS');
  assert.equal(p.calls[0].url,relayURL+'/v1/check');
  assert.equal(p.calls[0].opts.credentials,'omit');
  assert.equal(p.calls[0].opts.redirect,'error');
  assert.equal(p.calls[0].opts.headers.Authorization, 'Bearer ' + p.token);
  assert.equal((await p.send('describe')).value,true);
  assert(!JSON.stringify(await p.admin('status')).includes(p.token));
  assert(!JSON.stringify(await p.send('getPrefs')).includes(p.token));
  assert.equal(p.pref.applied,null);
});
test('unknown senders, subframes, incognito and unapproved sessions cannot activate',async () => {
  const p=profile();
  assert.equal((await p.send('start',{key:key()})).error,'setup');
  await p.approve();
  for (const sender of [{id:'bad'},{url:'https://netflix.com.example.org'},{frameId:2},{tab:{id:1,incognito:true}}])
    assert.equal(await p.send('start',{key:key()},sender),null);
  assert.equal(p.pref.applied,null);
});
test('PAC is locally derived, only exact media names route, and exit reveals current preferences',async () => {
  const p=profile(), k=key();
  await p.approve();
  assert((await p.send('start',{key:k,origin:'https://other.example.org'})).ok);
  assert.equal(p.calls.length,2);
  assert(p.calls.every(c => c.url === relayURL+'/v1/check'));
  const data = p.pref.applied.pacScript.data;
  assert(p.pref.applied.pacScript.mandatory);
  assert(!data.includes(p.token));
  const policy = vm.runInNewContext(data + '\nFindProxyForURL');
  for (const host of ['netflix.com','www.netflix.com','a.b.nflxvideo.net'])
    assert.equal(policy('https://'+host,host),'HTTPS relay.example.org:8443');
  for (const host of ['notnetflix.com','www.netflix.com.example.org','bank.test','relay.example.org'])
    assert.equal(policy('https://'+host,host),'DIRECT');
  p.pref.original={mode:'direct'};
  await p.send('end',{key:k});
  assert.equal(p.pref.applied,null);
  assert.deepEqual((await p.api.proxy.settings.get()).value,{mode:'direct'});
});
test('preflight rejects expired keys, inaccessible servers, other owners and unconfirmed writes', async () => {
  const p=profile();
  await p.approve();
  for (const change of [{status:401},{status:500},{owner:'not_controllable'},{owner:'controlled_by_other_extensions'},
      {original:{mode:'fixed_servers'}},{refuse:true}]) {
    Object.assign(p.pref,{owner:'controllable_by_this_extension',original:{mode:'system'},status:204},change);
    assert(!(await p.send('start',{key:key()})).ok);
    assert.equal(p.pref.applied,null);
  }
});
test('proxy authentication is limited to the approved relay, realm, endpoint and live lease', async () => {
  const p=profile();
  await p.approve();
  assert.deepEqual(await p.auth(),{});
  await p.send('start',{key:key()});
  for (const override of [{isProxy:false},{incognito:true},{scheme:'digest'},{realm:'wrong'},
    {challenger:{host:'relay.example.org',port:80}},{challenger:{host:'evil.example.org',port:8443}},
    {url:'https://example.org'}]) assert.deepEqual(await p.auth(override),{});
  assert.deepEqual((await p.auth()).authCredentials,{username:'2gather',password:p.token});
  assert.deepEqual(await p.auth(),{cancel:true});
  await p.admin('stop');
  assert.deepEqual(await p.auth({requestId:'2'}),{});
});
test('two tabs cannot take over, change, or close each other’s active path',async () => {
  const p=profile(), k=key();
  await p.approve();
  const [a,b]=await Promise.all([p.send('start',{key:k}),p.send('start',{key:key()},{tab:{id:2}})]);
  assert(a.ok);
  assert.equal(b.error,'busy');
  assert.equal((await p.approve()).error,'busy');
  await p.send('end',{key:k},{tab:{id:2}});
  assert(p.pref.applied);
  p.api.tabs.onRemoved.fire(2);
  await drain();
  assert(p.pref.applied);
  p.api.tabs.onRemoved.fire(1);
  await drain();
  assert.equal(p.pref.applied,null);
});
test('reload hands the lease to the exact destination and rejects delayed messages',async () => {
  const p=profile(), a=key(), b=key();
  await p.approve();
  await p.send('start',{key:a});
  await p.send('moving',{key:a,title:'nf:814205'});
  p.api.tabs.onUpdated.fire(1,{status:'loading'},{url:'https://www.netflix.com/browse'});
  p.api.tabs.onUpdated.fire(1,{status:'loading',url:titleURL},{url:titleURL});
  assert(!(await p.send('resume',{previous:a,key:b})).ok);
  assert((await p.send('resume',{previous:a,key:b},{url:titleURL})).ok);
  await p.send('end',{key:a});
  assert(p.pref.applied);
  p.api.tabs.onUpdated.fire(1,{status:'loading'},{url:'https://www.netflix.com/login'});
  await drain();
  assert(!p.pref.applied);
});
test('survives worker suspension, restores on browser restart, expiry and explicit revocation',async () => {
  const p=profile();
  await p.approve();
  await p.send('start',{key:key()});
  p.restart();
  await drain();
  assert(p.pref.applied);
  p.session.db.clear();
  p.restart();
  await drain();
  assert(!p.pref.applied);
  await p.send('start',{key:key()});
  p.now.value += 91000;
  p.api.alarms.onAlarm.fire({name:'2gather-check-lease'});
  await drain();
  assert(!p.pref.applied);
  await p.send('start',{key:key()});
  await p.admin('forget');
  assert.equal((await p.send('describe')).value,false);
  assert(!p.pref.applied);
  assert(!p.local.db.has('connectRelayV1'));
});
test('failed recovery remains retryable and clearing cannot overwrite a new administrator policy',async () => {
  const p=profile(), k=key();
  await p.approve();
  await p.send('start',{key:k});
  p.pref.failClear=true;
  assert.equal((await p.send('end',{key:k})).ok,false);
  assert(p.session.db.has('connectLeaseV1'));
  p.pref.failClear=false;
  p.pref.owner='not_controllable';
  p.pref.original={mode:'fixed_servers'};
  p.api.proxy.settings.onChange.fire();
  await drain();
  assert(!p.pref.applied);
  assert.equal((await p.api.proxy.settings.get()).value.mode,'fixed_servers');
});
test('leaving during the server check cancels activation before any setting is written', async () => {
  const p=profile(), k=key();
  await p.approve();
  const gate=Promise.withResolvers();
  p.pref.wait=gate.promise;
  let writes=0;
  p.api.proxy.settings.onChange.addListener(()=>{ writes++; });
  const acquiring=p.send('start',{key:k});
  await drain();
  const cancelling=p.send('end',{key:k});
  gate.resolve();
  assert.equal((await acquiring).ok,false);
  await cancelling;
  assert.equal(writes,0);
  assert(!p.pref.applied);
});
test('a redirect to login restores the route without using another title',async () => {
  const p=profile(), k=key();
  await p.approve();
  await p.send('start',{key:k});
  await p.send('moving',{key:k,title:'nf:814205'});
  p.api.tabs.onUpdated.fire(1,{url:'https://www.netflix.com/login'},{});
  await drain();
  assert(!p.pref.applied);
});
test('heartbeat extends an active session but cannot extend its six-hour maximum',async () => {
  const p=profile(), k=key();
  await p.approve();
  await p.send('start',{key:k});
  p.now.value+=80000;
  await p.send('pulse',{key:k});
  p.now.value+=80000;
  assert((await p.send('pulse',{key:k})).ok);
  p.now.value+=21600000;
  assert(!(await p.send('pulse',{key:k})).ok);
  assert(!p.pref.applied);
});
test('a running Connect session rechecks approval and releases the proxy on server-side revocation',async()=>{
  const p=profile(),k=key();
  await p.approve();
  await p.send('start',{key:k});
  const first=p.calls.length;
  p.now.value+=45000;
  await p.send('pulse',{key:k});
  assert.equal(p.calls.length,first);
  p.pref.status=401;
  p.now.value+=15000;
  assert.equal((await p.send('pulse',{key:k})).error,'token');
  assert.equal(p.calls.length,first+1);
  assert.equal(p.pref.applied,null);
});
