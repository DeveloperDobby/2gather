import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
const file=name=>readFileSync(new URL('../pwa/'+name,import.meta.url),'utf8');
class Element {
  children=[]; value=''; textContent=''; hidden=false;
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;this.textContent='';}
  setAttribute(k,v){this[k]=v;}
  scrollIntoView(){}
  get all(){return [this,...this.children.flatMap(x=>x.all)];}
}
const token='twogather://session?endpoint=wss%3A%2F%2Frooms.example%2Frooms&ticket='+'A'.repeat(43);
async function dashboard(lang='ko'){
  const fields={}, log=[],copied=[];
  for(const [,id] of file('index.html').matchAll(/\bid="([^"]+)"/g))fields[id]=new Element();
  fields.lang.value='ko';
  fields.desk.hidden=true;
  const state={name:'alicia',blocked:['fred'],devices:[{id:'test1',label:'Vista',created:500,current:false}],friends:[{name:'bob',status:'friend'}],rooms:[]};
  let vault='',rev=0,signed=false;
  const fetch=async(path,opt)=>{
    const data=opt.body?JSON.parse(opt.body):{};
    log.push({path,data});
    const ok=response=>({ok:true,json:async()=>structuredClone(response)});
    if(path==='/api/register'){signed=true;return ok({ok:true});}
    if(path==='/api/recover')return ok({ok:true});
    if(path==='/api/recovery-code')return ok({code:'A'.repeat(43)});
    if(data.op==='inbox')return ok({name:state.name,requests:1,invites:2});
    if(!signed)return {ok:false,json:async()=>({error:'Sign in required'})};
    if(path==='/api/logout'){signed=false;return ok({});}
    if(path==='/api/vault'){
      if(opt.body){vault=data.vault;rev++;}
      return ok({vault,rev,name:state.name});
    }
    assert.equal(path,'/api/rooms');
    if(data.op==='ticket')return ok({invite:token});
    if(data.op==='create')state.rooms.push({id:'test',accepted:true,label:data.label,owner:state.name,
      members:[{name:state.name,active:true}],progress:{title:'nf:123',time:125,duration:1000},updated:100});
    return ok(state);
  };
  const context=vm.createContext({document:{documentElement:{},getElementById:id=>fields[id],createElement:()=>new Element(),querySelectorAll:()=>[]},
    navigator:{language:lang,clipboard:{writeText:async x=>copied.push(x)}},fetch,confirm:()=>true,
    crypto,TextEncoder,TextDecoder,btoa,atob,URL,Uint8Array,clearTimeout,setTimeout:(fn,n)=>setTimeout(fn,n).unref()});
  vm.runInContext(file('app.js'),context);
  async function submit(id,button){
    fields[id].onsubmit({preventDefault(){},submitter:{id:button}});
    await wait(0);
    assert.equal(vm.runInContext('busy',context),false);
  }
  await wait(0);
  assert.equal(fields.desk.hidden,true);
  fields.name.value=state.name;fields.password.value='temporary passphrase';
  await submit('account','register');
  assert.equal(fields.password.value,'');
  assert.equal(fields.desk.hidden,false);
  return {fields,log,copied,submit,inbox:()=>vm.runInContext('inbox()',context),get vault(){return vault;}};
}
test('Rooms dashboard renders user text, invites a friend, copies the private pass and clears it on logout',async()=>{
  const {fields:f,log,copied,submit}=await dashboard();
  f.roomLabel.value='<b>Room</b>';
  await submit('newRoom');
  const find=label=>f.cards.all.find(el=>el.textContent===label);
  assert(find('<b>Room</b>'));
  assert(f.cards.all.some(el=>el.textContent.startsWith('0:02:05 / 0:16:40')));
  f.cards.all.find(x=>x['aria-label']==='초대할 친구').value='bob';
  await find('친구 초대').onclick();
  assert.deepEqual(log.at(-1).data,{op:'invite',account:'alicia',id:'test',who:'bob'});
  await find('내 입장권 받기').onclick();
  assert.equal(f.ticket.value,token);
  await f.copy.onclick();
  assert.deepEqual(copied,[token]);
  await f.logout.onclick();
  assert.equal(f.ticket.value,'');
  assert(f.desk.hidden);
  assert.equal(f.cards.children.length,0);
});
test('English dashboard separates a temporary pass from encrypted guest-room favorites',async()=>{
  const app=await dashboard('en-US'),f=app.fields;
  assert.equal(f.lang.value,'en');
  await f.load.onclick();
  f.label.value='Only on device';
  f.invite.value=token;
  await f.add.onclick();
  assert.equal(f.status.textContent,'Invalid guest invitation.');
  f.invite.value='A'.repeat(43);
  await f.add.onclick();
  f.passphrase.value='separate vault passphrase';
  await f.save.onclick();
  assert(app.vault && !app.vault.includes('Only on device'));
  await f.load.onclick();
  assert.equal(f.rooms.children[0].textContent,'Only on device');
  f.passphrase.value='unrelated wrong passphrase';
  await f.load.onclick();
  assert.equal(f.status.textContent,'Check the passphrase.');
  await f.logout.onclick();
  assert.equal(f.passphrase.value,'');
  assert.equal(f.rooms.children.length,0);
});
test('only WSS Rooms endpoint and canonical one-time token can form a managed session',()=>{
  const src=['protocol','managed'].map(n=>readFileSync(new URL('../src/'+n+'.js',import.meta.url),'utf8')).join('\n');
  const parse=new Function(src+'\nreturn parseTicket')();
  assert.equal(parse(token).broker,'wss://rooms.example/rooms');
  for(const x of [token.replace('wss','ws'),token+'&ticket=evil',token+'#x',token.replace('rooms.example','user@rooms.example'),
     token.replace('/%2Frooms','%2Fother').replace('example%2Frooms','example%2Finvalid'),token.slice(0,-1)])
    assert.equal(parse(x),null);
});
test('dashboard issues and hides a one-time recovery code and resets via the separate form',async()=>{
  const {fields:f,log,submit}=await dashboard();
  f.issuePassword.value='dummy account password';
  await submit('issueRecovery');
  assert.equal(log.at(-1).path,'/api/recovery-code');
  assert.equal(f.issuePassword.value,'');
  assert(!f.codeBox.hidden);
  assert.equal(f.issuedCode.value.length,43);
  await f.codeDone.onclick();
  assert.equal(f.issuedCode.value,'');
  assert(f.codeBox.hidden);
  await f.logout.onclick();
  f.recoveryName.value='alicia';
  f.recoveryCode.value='A'.repeat(43);
  f.newPassword.value='test new password';
  await submit('recover');
  assert.equal(log.at(-1).path,'/api/recover');
  assert.equal(f.recoveryCode.value+f.newPassword.value,'');
  assert(f.desk.hidden);
});
test('foreground inbox is non-destructive and revoke / unblock target only their selected rows',async()=>{
  const {fields:f,log,inbox}=await dashboard();
  f.ticket.value='kept during poll';
  await inbox();
  assert(!f.inbox.hidden);
  assert.match(f.inboxSummary.textContent,/1건.*2건/);
  assert.equal(f.ticket.value,'kept during poll');
  await f.devices.all.find(a=>a.textContent==='로그아웃').onclick();
  assert.deepEqual(log.at(-1).data,{op:'revoke-device',device:'test1',account:'alicia'});
  await f.blocks.all.find(a=>a.textContent==='차단 해제').onclick();
  assert.deepEqual(log.at(-1).data,{op:'unblock',who:'fred',account:'alicia'});
});
