// No browser settings are touched. Evaluate the exact packaged worker against
// a model of Chrome's profile preferences, events and storage areas.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
export const key = () => randomBytes(32).toString('base64url');
export const relayURL = 'https://relay.example.org:8443';
export const startURL = 'https://www.netflix.com/browse';
export const titleURL = 'https://www.netflix.com/watch/814205';
const serviceWorker = readFileSync(new URL('../../dist/connect/background.js', import.meta.url),'utf8');
function event() {
  const listeners = [];
  return { addListener(f) { listeners.push(f); }, fire(...args) { return listeners.map(f => f(...args)); } };
}
function area() {
  const db = new Map();
  return { db, get:async k => ({[k]:structuredClone(db.get(k))}),
    set:async obj => { for (const [k,v] of Object.entries(obj)) db.set(k, structuredClone(v)); },
    remove:async k => db.delete(k),
    async setAccessLevel({accessLevel}) { this.accessLevel = accessLevel; }
  };
}

export function profile(now = {value:Date.now()}) {
  const local = area(), session = area();
  const token = key();
  const calls = [];
  const pref = { original: { mode:'system' }, owner: 'controllable_by_this_extension', applied:null,
    refuse:false, status:204, failClear:false };
  const getURL = name => 'chrome-extension://test/'+name;
  let chrome;
  const fetch = async (url,opts) => {
    calls.push({url,opts});
    if (pref.wait) await pref.wait;
    return { status: pref.status, headers:{get: k => k === 'X-2gather-Relay' ? '1' : null} };
  };
  function restart() {
    const onChange = event();
    const proxy = { onChange, async get() {
      const own = pref.applied && pref.owner === 'controllable_by_this_extension';
      return structuredClone({levelOfControl:own ? 'controlled_by_this_extension' : pref.owner,
        value:own ? pref.applied : pref.original});
    }, async set({value}) {
      if (!pref.refuse) {
        pref.applied = structuredClone(value);
        onChange.fire();
      }
    }, async clear() {
      if (pref.failClear) throw Error('restore');
      if (pref.applied) { pref.applied = null; onChange.fire(); }
    }};
    chrome = {
      proxy: {settings:proxy}, storage: {local,session},
      runtime: {id:'test', getURL, onMessage:event(), onStartup:event(),onInstalled:event(),openOptionsPage:async () => {}},
      action: { onClicked:event(),setBadgeText:async ({text}) => {pref.badge=text;} },
      alarms: { onAlarm:event(), get:async () => undefined, create:async () => {} },
      tabs: { onRemoved:event(), onUpdated:event() },
      webRequest: { onAuthRequired:event(), onCompleted:event(), onErrorOccurred:event() }
    };
    vm.runInNewContext(serviceWorker, {
      URL, TextEncoder,TextDecoder,btoa,atob,crypto, chrome, AbortSignal,fetch,
      Date:class extends Date { static now() { return now.value; } },
      setTimeout:(fn,ms) => setTimeout(fn,ms).unref(), clearTimeout
    });
  }
  restart();
  function message(sender, data) {
    return new Promise(resolve => {
      const reply = res => resolve(structuredClone(res));
      const accepted = chrome.runtime.onMessage.fire(structuredClone(data),{id:'test',...sender},reply);
      if (!accepted.includes(true)) resolve(null);
    });
  }
  const admin = (op, params={}) => message({url:getURL('options.html')},{action:'2gather.connect.v1',op,...params});
  const tab = (id=1) => ({ onPage: url => ({ chrome: {runtime:{onMessage:event(),
    sendMessage: data => message({url,frameId:0,tab:{id}},data)}}}) });
  const send = (op,params={},overrides={}) => message({url:startURL,frameId:0,tab:{id:1},...overrides},
      {action:'2gather.connect.v1',op,...params});
  const approve = () => admin('configure',{origin:relayURL,token,consent:true});
  const auth = (overrides={}) => new Promise(resolve => {
    chrome.webRequest.onAuthRequired.fire({
      isProxy:true, realm:'2gather', scheme:'basic',requestId:'1',url:titleURL,
      challenger:{host:'relay.example.org',port:8443}, ...overrides
    },value => resolve(structuredClone(value)));
  });
  return { get api(){return chrome;}, key, token, pref, local,session,send,admin,auth,now,calls,tab,approve,restart };
}
