'use strict';
const $ = name => document.getElementById(name);
const english=!!globalThis.navigator?.language && !navigator.language.startsWith('ko');
const tr=(ko,en)=>english?en:ko;
if (english) {
  document.documentElement.lang='en';
  for (const node of document.querySelectorAll('[data-en]')) node.textContent=node.dataset.en;
  $('token').placeholder='43-character key from the relay operator';
  document.querySelector('.summary').setAttribute('aria-label','Relay status');
}
const messages = {
  busy:tr('사용 중인 방에서 퇴장한 후 변경하세요.','Leave the active room first.'),
  endpoint:tr('경로, 쿼리, 비밀번호가 없는 HTTPS 도메인 주소를 입력하세요.','Use a domain with HTTPS and no path, query or credentials.'),
  token:tr('발급된 기기 키를 확인하세요.','Check the device key.'),
  unreachable:tr('서버와 인증서를 확인하세요. 등록을 변경하지 않았습니다.','Check the server and certificate. The registration is unchanged.'),
  restore:tr('복원을 확인하지 못했습니다. 확장 프로그램 관리에서 Connect를 사용 중지하고 원래 설정을 확인하세요.','Restoration could not be verified. Disable Connect and review the original settings.'),
  storage:tr('로컬 저장소 접근을 제한할 수 없어 등록하지 않았습니다.','Registration failed because local storage access could not be restricted.'),
  denied:tr('서버 접근 권한이 필요합니다.','Approve access to the server.')
};
let origin = '', changing = false;
function pattern(url) { return 'https://' + new URL(url).hostname + '/*'; }
async function send(op, data={}) {
  const r = await chrome.runtime.sendMessage({action:'2gather.connect.v1',op,...data});
  if (!r?.ok) throw Error(r?.error || 'failure');
  return r.value;
}
function render(cfg) {
  origin = cfg.origin;
  $('status').textContent = cfg.active ? tr('중계 사용 중','Relay active') : (origin ? tr('등록 완료 · 연결 대기','Registered · Standby') : tr('등록된 서버 없음','No relay registered'));
  $('server').textContent = origin || tr('현재 프록시 설정을 유지합니다.','The current proxy settings are unchanged.');
  $('dot').classList.toggle('on', cfg.active);
  $('forget').disabled = !origin;
  $('save').disabled = cfg.active;
  $('stop').disabled = false;
}
function report(e) {
  $('notice').textContent = messages[e.message] || tr('처리하지 못했습니다. 확장 프로그램의 권한과 연결 상태를 확인하세요.','Check the extension permissions and connection.');
}
async function run(task) {
  if (changing) return;
  changing = true;
  $('notice').textContent = tr('확인 중…','Checking…');
  try { await task(); } catch(e) { report(e); } finally { changing = false; }
}
async function revoke(old, next) {
  if (old && (!next || pattern(old) !== pattern(next))) {
    await chrome.permissions.remove({origins:[pattern(old)]}).catch(() => {});
  }
}
$('form').onsubmit = e => {
  e.preventDefault();
  run(async () => {
    const url = $('url').value.trim();
    const token = $('token').value.trim();
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(url)) throw Error('endpoint');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('token');
    if (!$('consent').checked) throw Error('denied');
    const requested = pattern(url);
    if (!await chrome.permissions.request({origins:[requested]})) throw Error('denied');
    const old = origin;
    try {
      const cfg = await send('configure',{origin:url,token,consent:true});
      render(cfg);
      $('token').value = '';
      $('consent').checked = false;
      $('notice').textContent = tr('서버 인증에 성공했습니다. 넷플릭스 탭에서 방에 참여하세요.','Verified. Join a room from the Netflix tab.');
    } catch(e) {
      await revoke(url,old);
      throw e;
    }
    await revoke(old,origin);
  });
};
$('stop').onclick = () => run(async () => {
  render(await send('stop'));
  $('notice').textContent = tr('Connect가 적용한 프록시 설정을 해제했습니다.','The Connect proxy settings were removed.');
});
$('forget').onclick = () => run(async () => {
  const old = origin;
  render(await send('forget'));
  await revoke(old,'');
  $('form').reset();
  $('notice').textContent = tr('이 프로필에서 중계 서버와 기기 키를 삭제했습니다.','The relay registration and device key were removed from this profile.');
});
async function refresh() {
  if (changing) return;
  try { render(await send('status')); } catch(e) { report(e); }
}
refresh();
window.addEventListener('focus',refresh);
