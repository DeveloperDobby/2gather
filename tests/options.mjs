import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {profile,relayURL} from './fixtures/connect.mjs';
const read = f => readFileSync(new URL('../dist/connect/'+f,import.meta.url),'utf8');
const tick = () => new Promise(setImmediate);
function openOptions(approve) {
  const p = profile(), elements = {}, requests = [], removed = [];
  for (const match of read('options.html').matchAll(/ id="([^"]+)"/g))
    elements[match[1]] = {value:'',checked:false,classList:{toggle(){}},reset(){}};
  const chrome = {runtime:{sendMessage: ({op,...args})=>p.admin(op,args)},
    permissions:{
      async request({origins}) {requests.push(...origins);return approve;},
      async remove({origins}) {removed.push(...origins);return true;}
    }};
  vm.runInNewContext(read('options.js'),{chrome,URL,document:{getElementById:name=>elements[name]},
    window:{addEventListener(){}}});
  const submit = async () => {elements.form.onsubmit({preventDefault(){}});await tick();};
  return {p,elements,requests,removed,submit};
}
test('the packaged options page requires consent and one explicit origin grant before transmitting a device key',async () => {
  const {p,elements:e,requests,submit} = openOptions(false);
  await tick();
  e.url.value=relayURL;
  e.token.value=p.token;
  await submit();
  assert.equal(requests.length,0);
  e.consent.checked=true;
  await submit();
  assert.deepEqual(requests,['https://relay.example.org/*']);
  assert.equal(p.calls.length,0);
  assert.match(e.notice.textContent,/권한/);
});
test('register, restore, and revoke from the settings page without displaying the token',async () => {
  const {p,elements:e,removed,submit}=openOptions(true);
  await tick();
  e.url.value=relayURL;
  e.token.value=p.token;
  e.consent.checked=true;
  await submit();
  assert.equal(e.token.value,'');
  assert.equal(e.server.textContent,relayURL);
  assert.equal(e.consent.checked,false);
  await p.send('start',{key:p.key()});
  assert(p.pref.applied);
  e.stop.onclick();
  await tick();
  assert(!p.pref.applied);
  e.forget.onclick();
  await tick();
  assert.deepEqual(removed,['https://relay.example.org/*']);
  assert.equal((await p.send('describe')).value,false);
});
