'use strict';const $=id=>document.getElementById(id),enc=new TextEncoder(),dec=new TextDecoder();let rooms=[],rev=null;const b64=b=>{
  const a=new Uint8Array(b);
  let raw='';
  for(let i=0;i<a.length;i+=8192)raw+=String.fromCharCode(...a.subarray(i,i+8192));
  return btoa(raw);
},un64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
async function api(path,data){const r=await fetch('/api/'+path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const j=await r.json();if(!r.ok)throw Error(j.error);return j;}
async function key(pass,salt){if(pass.length<16)throw Error(t('보관함 암호는 최소 16자입니다.','The vault passphrase must have at least 16 characters.'));const k=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:600000,hash:'SHA-256'},k,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
async function seal(data,pass){const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));const k=await key(pass,salt);return JSON.stringify({v:1,salt:b64(salt),iv:b64(iv),ct:b64(await crypto.subtle.encrypt({name:'AES-GCM',iv},k,enc.encode(JSON.stringify(data))))});}
async function openVault(raw,pass){const x=JSON.parse(raw);if(x.v!==1)throw Error('Unknown vault version');return JSON.parse(dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:un64(x.iv)},await key(pass,un64(x.salt)),un64(x.ct))));}
let state=null,busy=false,passTimer,codeTimer,checking=false;
const t=(ko,en)=>$('lang').value==='ko'?ko:en;
const el=(tag,text,css='')=>{
  const node=document.createElement(tag);
  if(text!==undefined) node.textContent=text;
  node.className=css;
  return node;
};
function hidePass(){
  clearTimeout(passTimer);
  $('ticket').value='';
  $('ticketBox').hidden=true;
}
const info=text=>{$('status').textContent=text;};
async function run(action) {
  if (busy) return;
  busy=true;
  info('');
  try {await action();}
  catch(e){
    if(e.message==='Sign in required') clearAccount();
    const errors={
      'Invalid credentials':t('계정, 비밀번호 또는 복구 코드를 확인하세요.','Check the account, password or recovery code.'),
      'Please retry later':t('요청이 많습니다. 잠시 후 다시 시도하세요.','Too many attempts. Try again later.'),
      'Cannot add this account':t('이 계정에 요청할 수 없습니다.','This account is unavailable.'),
      'Sign in required':t('다시 로그인하세요.','Please sign in again.'),
      'Realtime service unavailable':t('Rooms 실시간 서버와 멤버 승인을 확인하세요.','Check room membership and the realtime server.'),
      'Registration closed':t('현재 가입을 받지 않습니다.','Registration is closed.'),
      'Account unavailable':t('이미 사용 중인 계정입니다.','That account is taken.')
    };
    info(e.name==='OperationError'?t('보관함 암호를 확인하세요.','Check the passphrase.'):errors[e.message]||e.message);
  } finally {busy=false;}
}
function on(id,action){$(id).onclick=()=>run(action);}
function form(id,action){$(id).onsubmit=e=>{e.preventDefault();run(()=>action(e));};}
function button(text,fn,css=''){
  const b=el('button',text,css);
  b.type='button';
  b.onclick=()=>run(fn);
  return b;
}
function clearAccount(){
  state=null;
  hideRecovery();
  $('inbox').hidden=true;
  $('inboxSummary').textContent='';
  $('codeState').textContent='';
  rooms=[]; rev=null;
  hidePass();
  for (const id of ['passphrase','invite','label','roomLabel','password','friend','checkPassword','issuePassword','recoveryName','recoveryCode','newPassword','blockName']) $(id).value='';
  for(const id of ['cards','contacts','rooms','user','blocks','devices'])$(id).replaceChildren();
  $('signin').hidden=false;
  $('desk').hidden=$('logout').hidden=true;
}
async function action(op,args={}){
  const next=await api('rooms',{op,...args,account:state?.name});
  if(op==='ticket'){
    hidePass();
    $('ticket').value=next.invite;
    $('ticketBox').hidden=false;
    $('ticketBox').scrollIntoView({block:'nearest'});
    passTimer=setTimeout(hidePass,300000);
    return;
  }
  if(op==='logout-all'){clearAccount();return;}
  hidePass();
  if(state && state.name!==next.name) clearAccount();
  state=next;
  render();
}
function cmd(label,op,args={},confirmText='',css=''){
  return button(label,async()=>{
    if(!confirmText || confirm(confirmText))await action(op,args);
  },css);
}
function person(name){
  const div=el('div',undefined,'person');
  div.append(el('strong',name));
  return div;
}
function stamp(seconds){
  const m=Math.floor(seconds/60);
  return Math.floor(m/60)+':'+String(m%60).padStart(2,'0')+':'+String(Math.floor(seconds%60)).padStart(2,'0');
}
function card(r){
  const node=el('article',undefined,'panel'),id=r.id,owner=r.owner===state.name;
  const top=el('div',undefined,'heading');
  top.append(el('h2',r.label),el('span',owner?t('내 방','Owner'):r.owner,'tag'));
  node.append(top);
  const actions=el('div',undefined,'actions');
  if(!r.accepted){
    node.append(el('p',t(r.owner+'님이 초대했습니다.',r.owner+' invited you.')));
    actions.append(cmd(t('초대 수락','Accept'),'join',{id},'','primary'),cmd(t('거절','Decline'),'leave',{id}));
    node.append(actions);
    return node;
  }
  if (r.progress){
    const m=r.progress;
    const progress=el('progress');
    progress.max=m.duration; progress.value=m.time;
    node.append(el('strong','Netflix · '+m.title.slice(3)),progress,
      el('p',stamp(m.time)+' / '+stamp(m.duration)+' · '+new Date(r.updated*1000).toLocaleString()));
  } else node.append(el('p',t('아직 저장한 재생 위치가 없습니다.','No saved position yet.')));
  actions.append(cmd(t('내 입장권 받기','Get my pass'),'ticket',{id},'','primary'),
    el('small',t('멤버 ','Members ')+r.members.filter(x=>x.active).length));
  node.append(actions);
  const manage=el('details');
  manage.append(el('summary',t('멤버와 방 설정','Members and settings')));
  if(owner){
    const candidates=state.friends.filter(x=>x.status==='friend'&&!r.members.some(m=>m.name===x.name));
    if(candidates.length){
      const picker=el('select');
      picker.setAttribute('aria-label',t('초대할 친구','Invite a friend'));
      for(const f of candidates) picker.append(el('option',f.name));
      const box=el('div',undefined,'actions');
      box.append(picker,button(t('친구 초대','Invite'),()=>action('invite',{id,who:picker.value})));
      manage.append(box);
    } else manage.append(el('p',t('친구 요청이 수락되면 초대할 수 있습니다.','Invite friends after they accept your request.')));
  }
  const warn=t('방 키가 교체됩니다. 남은 멤버도 새 입장권이 필요합니다. 계속할까요?','The room key will change. All members need new passes. Continue?');
  for(const m of r.members){
    const row=person(m.name);
    if(!m.active)row.append(el('small',t('수락 대기','Pending')));
    if(owner && m.name!==r.owner)row.append(cmd(t('제외','Remove'),'remove',{id,who:m.name},warn,'danger'));
    manage.append(row);
  }
  const admin=el('div',undefined,'actions');
  if(owner){
    admin.append(cmd(t('방 키 교체','Rotate key'),'rotate',{id},warn));
    if(r.progress)admin.append(cmd(t('시청 위치 삭제','Clear position'),'reset',{id},warn));
    admin.append(cmd(t('방 삭제','Delete room'),'delete',{id},t('이 방과 재생 위치를 영구 삭제할까요?','Permanently delete this room and saved position?'),'danger'));
  }else admin.append(cmd(t('방 나가기','Leave room'),'leave',{id},warn,'danger'));
  manage.append(admin);
  node.append(manage);
  return node;
}
function render(){
  if(!state)return;
  $('user').textContent='@'+state.name;
  renderProtection();
  showInbox(state.friends.filter(x=>x.status==='in').length,state.rooms.filter(r=>!r.accepted).length);
  $('signin').hidden=true;
  $('desk').hidden=$('logout').hidden=false;
  $('cards').replaceChildren(...[...state.rooms].sort((a,b)=>Number(a.accepted)-Number(b.accepted)).map(card));
  if(!state.rooms.length)$('cards').append(el('p',t('방을 만들거나 친구의 초대를 수락해 보세요.','Create a room or accept a friend’s invitation.'),'panel'));
  $('contacts').replaceChildren(...state.friends.map(f=>{
    const row=person(f.name), who=f.name, controls=el('div',undefined,'row');
    if(f.status==='in')controls.append(cmd(t('수락','Accept'),'accept',{who},'','primary'));
    if(f.status==='out')controls.append(el('small',t('요청 보냄','Sent')));
    controls.append(cmd(f.status==='friend'?t('삭제','Remove'):f.status==='in'?t('거절','Decline'):t('취소','Cancel'),
      'unfriend',{who},f.status==='friend'?t('친구 목록에서 지울까요? 기존 방 멤버십은 유지됩니다.','Remove friend? Room memberships stay unchanged.'):'','link'));
    controls.append(cmd(t('차단','Block'),'block',{who},blockWarning(),'danger'));
    row.append(controls);return row;
  }));
  if(!state.friends.length)$('contacts').append(el('p',t('서로 요청을 수락한 친구를 초대하세요.','Add a friend to invite them to a room.')));
  $('save').disabled=$('add').disabled=rev===null;
  $('rooms').replaceChildren(...rooms.map((r,i)=>{
    const li=el('li',r.label,'person');
    li.append(button(t('초대 복사','Copy'),()=>copy(r.invite)),button(t('삭제','Delete'),()=>{
      rooms.splice(i,1); render(); info(t('저장하면 삭제됩니다.','Save to apply changes.'));
    },'link'));
    return li;
  }));
}
function validRoom(r){
  if(!r || typeof r.label!=='string'||!r.label.trim()||r.label.length>60||
     typeof r.invite!=='string'||r.invite.length>600)return false;
  if(/^[A-Za-z0-9_-]{43}$/.test(r.invite))return true;
  try{
    const u=new URL(r.invite),broker=new URL(u.searchParams.get('broker'));
    return u.protocol==='twogather:'&&u.host==='join'&&/^[A-Za-z0-9_-]{43}$/.test(u.searchParams.get('code'))&&
      broker.protocol==='wss:'&&!broker.username&&!broker.password&&!broker.hash;
  }catch{return false;}
}
async function copy(value){
  try{await navigator.clipboard.writeText(value);info(t('복사했습니다.','Copied.'));}
  catch{window.prompt(t('직접 복사하세요.','Copy manually.'),value);}
}
function hideRecovery(){
  clearTimeout(codeTimer);
  $('issuedCode').value='';
  $('codeBox').hidden=true;
}
function blockWarning(){
  return t('친구 관계와 서로의 방 멤버십을 해제하고 차단할까요? 기존 멤버가 제외된 방은 새 입장권이 필요합니다. 다른 사람의 방은 함께 사용할 수 있습니다.',
    'Block this account and leave each other’s rooms? Affected members will need new passes. Other owners’ rooms stay shared.');
}
function renderProtection(){
  $('codeState').textContent=state.recoveryReady?t('복구 코드가 발급되어 있습니다.','A recovery code is active.'):t('로그인할 수 있을 때 복구 코드를 발급해 두세요.','Get a code while you can still sign in.');
  $('blocks').replaceChildren(...(state.blocked||[]).map(who=>{
    const row=person(who);
    row.append(cmd(t('차단 해제','Unblock'),'unblock',{who}));
    return row;
  }));
  $('devices').replaceChildren(...(state.devices||[]).map(d=>{
    const row=el('div',undefined,'person'),name=el('div');
    name.append(el('strong',d.label||t('이름 없는 기기','Unnamed device')),
      el('small',new Date(d.created*1000).toLocaleString()+' · '+d.id.slice(0,6)));
    row.append(name,d.current?el('span',t('이 기기','Current'),'tag'):
      cmd(t('로그아웃','Sign out'),'revoke-device',{device:d.id},
        t('이 기기의 입장권과 연결을 종료할까요?','End this session and all of its room passes?'),'danger'));
    return row;
  }));
}
function showInbox(requests,invites){
  $('inbox').hidden=!(requests+invites);
  $('inboxSummary').textContent=t('친구 요청 '+requests+'건 · 방 초대 '+invites+'건',requests+' friend requests · '+invites+' room invitations');
}
async function inbox(){
  if(checking||busy||!state||document.hidden)return;
  const current=state;
  checking=true;
  try{
    const data=await api('rooms',{op:'inbox',account:current.name});
    if(!busy&&state===current&&data.name===current.name)showInbox(data.requests,data.invites);
  }catch(e){
    if(state===current&&e.message==='Sign in required')clearAccount();
  }finally{checking=false;}
}
if(typeof window!=='undefined'){
  window.addEventListener('focus',inbox);
  window.addEventListener('pagehide',()=>{hidePass();hideRecovery();});
  document.addEventListener('visibilitychange',inbox);
  window.setInterval(inbox,20000);
}
on('review',async()=>{
  await action('list');
  const box=state.rooms.some(x=>!x.accepted)?'cards':'friendsBox';
  $(box).scrollIntoView({block:'nearest'});
});
on('codeDone',hideRecovery);
form('blockUser',async()=>{
  const who=$('blockName').value.trim();
  if(!confirm(blockWarning()))return;
  await action('block',{who});
  $('blockName').value='';
});
form('issueRecovery',async()=>{
  const password=$('issuePassword').value;
  $('issuePassword').value='';
  if(state.recoveryReady&&!confirm(t('기존 복구 코드를 폐기하고 새로 발급할까요?','Replace your previous recovery code?')))return;
  hideRecovery();
  const current=state;
  const result=await api('recovery-code',{name:current.name,password});
  if(current!==state)return;
  state.recoveryReady=true;
  renderProtection();
  $('issuedCode').value=result.code;
  $('codeBox').hidden=false;
  codeTimer=setTimeout(hideRecovery,120000);
});
form('recover',async()=>{
  const name=$('recoveryName').value.trim(),password=$('newPassword').value,code=$('recoveryCode').value.trim();
  $('newPassword').value=$('recoveryCode').value='';
  await api('recover',{name,password,code});
  clearAccount();
  $('forgot').open=false;
  $('name').value=name;
  info(t('모든 기기에서 로그아웃했습니다. 새 비밀번호로 로그인한 후 복구 코드를 다시 발급하세요.','All sessions ended. Sign in with your new password and generate a fresh recovery code.'));
});

form('account', async e=>{
  await api(e.submitter?.id==='register'?'register':'login',{name:$('name').value.trim(),password:$('password').value,device:$('device').value.trim()});
  clearAccount();
  await action('list');
});
form('newRoom',async()=>{await action('create',{label:$('roomLabel').value});$('roomLabel').value='';});
form('request',async()=>{await action('request',{who:$('friend').value.trim()});$('friend').value='';});
form('erase',async()=>{
  const password=$('checkPassword').value;
  $('checkPassword').value='';
  if(!state||!confirm(t('내 계정과 내가 만든 모든 방을 영구 삭제할까요?','Permanently delete this account and all rooms you own?')))return;
  await api('delete-account',{name:state.name,password});
  clearAccount();
  $('name').value='';
  info(t('계정을 삭제했습니다.','Your account has been deleted.'));
});
on('logout',async()=>{await api('logout',{});clearAccount();});
on('logoutAll',async()=>{if(confirm(t('모든 기기에서 로그아웃할까요?','Sign out on all devices?')))await action('logout-all');});
on('refresh',()=>action('list'));
on('hide',()=>hidePass());
on('copy',()=>copy($('ticket').value));
on('load',async()=>{
  const x=await api('vault');
  if(x.name!==state?.name)throw Error('Reload this account');
  const data=x.vault?await openVault(x.vault,$('passphrase').value):[];
  if(!Array.isArray(data)||data.length>50||!data.every(validRoom))throw Error('Invalid vault data');
  rooms=data;rev=x.rev;render();
});
on('save',async()=>{
  if(rev===null)return;
  const x=await api('vault',{rev,name:state.name,vault:await seal(rooms,$('passphrase').value)});
  rev=x.rev;info(t('암호화해 저장했습니다.','Encrypted and saved.'));
});
on('add',()=>{
  const r={label:$('label').value.trim(),invite:$('invite').value.trim()};
  if(!validRoom(r)||rooms.length>=50||rev===null)throw Error(t('일반 방 초대 정보를 확인하세요.','Invalid guest invitation.'));
  rooms.push(r);$('label').value='';$('invite').value='';render();
  info(t('암호화 저장을 눌러 변경을 보관하세요.','Select Encrypt and save to keep your changes.'));
});
function localize(){
  document.documentElement.lang=$('lang').value;
  for(const n of document.querySelectorAll('[data-en]')){
    n.dataset.ko ||= n.textContent;
    n.textContent=t(n.dataset.ko,n.dataset.en);
  }
  for(const n of document.querySelectorAll('[data-placeholder]')){
    n.dataset.ko ||= n.placeholder;
    n.placeholder=t(n.dataset.ko,n.dataset.placeholder);
  }
  render();
}
$('lang').onchange=localize;
if(!navigator.language.startsWith('ko'))$('lang').value='en';
localize();
run(async()=>{try{await action('list');}catch(e){if(e.message!=='Sign in required')throw e;}});
if('serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
