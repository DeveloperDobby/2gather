function createUI(room, player, settings) {
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;bottom:max(12px,env(safe-area-inset-bottom));right:max(12px,env(safe-area-inset-right));z-index:2147483647;';
  document.documentElement.append(host);
  function fitViewport(){
    const v=window.visualViewport;
    if (!v || !host.style.setProperty) return;
    host.style.setProperty('--tg-available',Math.floor(v.height)+'px');
    host.style.bottom='max(12px,env(safe-area-inset-bottom),'+Math.max(0,Math.floor(window.innerHeight-v.height-v.offsetTop+8))+'px)';
  }
  window.visualViewport?.addEventListener('resize',fitViewport);
  window.visualViewport?.addEventListener('scroll',fitViewport);
  fitViewport();
  function fitFullscreen() {
    const node=document.fullscreenElement || document.webkitFullscreenElement;
    const parent=node && node.tagName!=='VIDEO' ? node : document.documentElement;
    if (host.parentNode!==parent && !host.contains(parent)) parent.append(host);
  }
  document.addEventListener('fullscreenchange',fitFullscreen);
  document.addEventListener('webkitfullscreenchange',fitFullscreen);
  const root = host.attachShadow({
    mode: 'closed'
  });
  root.innerHTML = PANEL_MARKUP;
  const $ = id => root.getElementById(id);
  $('broker').value = DEFAULT_BROKER;
  let profileResume=null;
  function dismissResume(){
    profileResume=null;
    $('restoreProfile').hidden=true;
  }
  function offerResume(retry,until,lobby=false) {
    profileResume={retry,until,gen:room.gen,lobby};
    $('restoreProfile').hidden=false;
    show();
  }
  $('restoreProfile').onclick=async e=>{
    if (!e.isTrusted || !profileResume) return;
    const chosen=profileResume;
    dismissResume();
    try { if (await chosen.retry()) return; } catch {}
    report(tr('재입장 시간이 지났습니다. 다시 참여해 주세요.','Rejoin with a fresh invitation.'));
  };
  let prefs = {},
    lang = 'ko',
    chatSig = '',
    queueSig = '';
  const tr = (ko, en) => lang === 'ko' ? ko : en;
  const labels = {
    close: ['−', '−'],
    relayLabel:['승인한 중계 경로 사용','Use my approved relay'],
    relayScope:['현재 프로필 전체의 넷플릭스 연결에 적용됩니다. 다른 사이트는 직접 연결합니다.','Applies to Netflix in all tabs of this profile. Other sites connect directly.'],
    connectOptions:['2gather Connect 설정 열기','Open 2gather Connect settings'],
    new: ['새 코드', 'New code'],
    copy: ['복사', 'Copy'],
    join: ['방 참여', 'Join room'],
    nameLabel: ['닉네임', 'Name'],
    codeLabel: ['초대 코드 또는 Rooms 입장권', 'Invitation or Rooms pass'],
    autoLabel: ['방장과 같은 넷플릭스 작품 열기', 'Open the host’s Netflix title'],
    autoInfo: ['입장 시 이 탭에서 한 번 열고 방장의 재생 상태에 맞춥니다.', 'Opens once in this tab on join and follows the host’s playback.'],
    tip: ['넷플릭스에 미리 로그인해 주세요. 현재 지역과 계정에서 시청 가능한 작품만 재생됩니다.', 'Sign in first. The title must be available to your Netflix account in your region.'],
    savedLabel: ['즐겨찾는 방', 'Saved rooms'],
    brokerTitle: ['MQTT 설정', 'MQTT settings'],
    brokerLabel:['WSS 브로커','WSS broker'],
    userLabel:['브로커 사용자 이름','Broker username'],
    passLabel:['브로커 비밀번호','Broker password'],
    tap: ['방장에 맞춰 재생', 'Play in sync'],
    openTitle: ['새 탭에서 작품 열기', 'Open title in a new tab'],
    saveRoom: ['즐겨찾기 저장', 'Save favorite'],
    loadRoom: ['불러오기', 'Load'],
    share: ['초대 정보 복사', 'Copy invite'],
    request: ['방장 요청', 'Request host'],
    yes: ['승인', 'Accept'],
    no: ['거절', 'Deny'],
    leave: ['퇴장', 'Leave'],
    chatSend: ['전송', 'Send'],
    socialTitle: ['채팅', 'Chat'],
    queueTitle: ['시청 대기열', 'Watch queue'],
    queueAdd: ['추가', 'Add'],
    moderationTitle: ['방 관리', 'Moderation'],
    rotate: ['새 초대 코드 생성', 'Generate replacement code'],
    rotateHelp: ['새 코드를 신뢰하는 참여자에게 비공개로 전달하고 모두 기존 방을 나가 새 방에 참여하세요. 이전 방을 서버에서 폐쇄하지는 못합니다.', 'Share the new code privately. Everyone must leave and join the new room. The old room stays on the broker.']
  };
  function savePrefs() {
    settings.set(prefs).catch(() => {});
  }
  function favorites() {
    const f = Array.isArray(prefs.favorites) ? prefs.favorites : [];
    $('favorites').replaceChildren(...f.map((x, i) => {
      const o = document.createElement('option');
      o.value = i;
      o.textContent = x.label;
      return o;
    }));
  }
  $('lang').onchange = () => {
    lang = $('lang').value;
    prefs.lang = lang;
    chatSig = '';
    queueSig = '';
    savePrefs();
    render();
  };
  $('saveRoom').onclick = () => {
    const parsed = parseInvite($('code').value.trim()),
      broker = parsed?.broker || $('broker').value.trim();
    if (!parsed || !validBroker(broker)) {
      report(tr('초대 정보 확인', 'Invalid invite'));
      return;
    }
    if (!window.confirm(tr('이 기기의 스크립트 저장소에 비밀 초대 코드를 저장할까요?', 'Store the secret invite code on this device?'))) return;
    const label = window.prompt(tr('즐겨찾기 이름', 'Favorite name'), 'Watch room');
    if (!label) return;
    const list = Array.isArray(prefs.favorites) ? prefs.favorites : [];
    prefs.favorites = [...list.filter(x => x.code !== parsed.code), {
      label: cleanText(label, 60),
      code: parsed.code,
      broker
    }].slice(-20);
    savePrefs();
    favorites();
  };
  $('loadRoom').onclick = () => {
    const f = prefs.favorites?.[Number($('favorites').value)];
    if (f) {
      $('code').value = f.code;
      $('broker').value = f.broker;
    }
  };
  $('favorites').oncontextmenu = e => {
    e.preventDefault();
    if (!window.confirm(tr('선택한 즐겨찾기를 지울까요?', 'Delete selected favorite?'))) return;
    prefs.favorites = (prefs.favorites || []).filter((_, i) => i !== Number($('favorites').value));
    savePrefs();
    favorites();
  };
  $('chatSend').onclick = () => {
    if (room.post('chat', $('chatInput').value)) $('chatInput').value = '';
  };
  $('chatInput').onkeydown = e => {
    if (e.key === 'Enter') $('chatSend').click();
  };
  for (const emoji of reactions) {
    const b = document.createElement('button');
    b.textContent = emoji;
    b.onclick = () => room.post('reaction', emoji);
    $('reactions').append(b);
  }
  $('queueAdd').onclick = () => {
    if (room.queueChange('add', {
      title: $('queueName').value,
      url: $('queueURL').value
    })) {
      $('queueName').value = '';
      $('queueURL').value = '';
    }
  };
  $('rotate').onclick = () => {
    if (room.isHost) {
      $('rotation').hidden = false;
      $('rotation').value = invite();
      $('rotation').focus();
      $('rotation').select();
    }
  };
  const toggle = () => {
    host.style.display = '';
    $('panel').hidden = !$('panel').hidden;
    render();
  };
  const show = () => {
    $('panel').hidden = false;
    render();
  };
  const report = s => {
    room.notice = s;
    render();
  };
  $('launch').onclick = toggle;
  $('close').onclick = toggle;
  $('tap').onclick = () => room.retryPlayback();
  $('new').onclick = () => {
    $('code').value = invite();
  };
  async function copy(s) {
    try {
      await navigator.clipboard.writeText(s);
      report('Copied / 복사 완료');
    } catch {
      const field = room.cfg ? $('manual') : $('code');
      field.hidden = false;
      field.value = s;
      field.focus();
      field.select();
      report('Select and copy manually / 직접 복사하세요');
    }
  }
  $('copy').onclick = () => copy($('code').value.trim());
  $('share').onclick = () => {
    if (!room.cfg || room.cfg.managed) return;
    copy(inviteLink(room.cfg.code,room.cfg.broker));
  };
  $('skipResume').onclick = () => {
    room.restoring=null;
    room.notice='';
    room.update();
  };
  if (room.route) {
    $('connectRow').hidden = false;
    $('connectOptions').onclick = event => {
      if (event.isTrusted) room.route.call('options').catch(e => report(e.message));
    };
    let configured;
    const refreshRoute = async () => {
      try {
        const available = await room.route.call('describe');
        if (configured !== available) {
          configured = available;
          $('useRelay').checked = available;
        }
        $('useRelay').disabled = !available;
      } catch (e) {
        $('useRelay').disabled = true;
        report(e.message);
      }
    };
    window.addEventListener('focus',refreshRoute);
    $('join').disabled = true;
    refreshRoute().finally(() => { $('join').disabled = false; });
  }
  $('join').onclick = event => {
    if (room.route && !event.isTrusted) return;
    const entry=$('code').value.trim();
    const managed=parseTicket(entry);
    const parsed = managed || parseInvite(entry),
      code = parsed?.code,
      broker = parsed?.broker || $('broker').value.trim(),
      name = $('name').value.trim().slice(0, 40) || 'Guest';
    if (!validInvite(code)) {
      report(tr('초대 코드 또는 입장권을 확인하세요.','Check the invitation or Rooms pass.'));
      return;
    }
    if (!validBroker(broker)) {
      report(tr('wss로 시작하는 서버 주소를 확인하세요.','WSS broker required'));
      return;
    }
    if (!managed && parsed.broker && broker !== $('broker').value.trim() &&
        ($('user').value || $('pass').value)) {
      report(tr('초대 정보의 브로커 주소가 다릅니다. MQTT 설정을 확인해 주세요.', 'The invite uses a different broker. Check the MQTT settings.'));
      return;
    }
    const autoOpen = $('autoOpen').checked;
    if (managed) {
      if (!window.confirm(tr('영구 방 서버에 일회용 입장권을 보냅니다. 등록한 주소와 일치하는지 확인해 주세요.','Send your one-use room pass to this server?')+'\n'+broker)) return;
      $('code').value='';
      $('pass').value='';
      prefs.autoOpen=autoOpen;
      savePrefs();
      room.join({...managed,name,username:'',password:''},{autoOpen,useRoute:!!room.route && $('useRelay').checked});
      return;
    }
    Object.assign(prefs, {
      name,
      broker,
      autoOpen
    });
    savePrefs();
    room.join({
      code,
      broker,
      name,
      username: $('user').value,
      password: $('pass').value
    }, { autoOpen, useRoute:!!room.route && $('useRelay').checked });
    $('pass').value = '';
  };
  $('leave').onclick = () => {
    $('manual').hidden = true;
    $('manual').value = '';
    room.leave();
  };
  $('request').onclick = () => room.request();
  $('yes').onclick = () => room.respond(true);
  $('no').onclick = () => room.respond(false);
  settings.get().then(cfg => {
    prefs = cfg || {};
    lang = prefs.lang === 'en' ? 'en' : 'ko';
    $('lang').value = lang;
    favorites();
    $('autoOpen').checked = prefs.autoOpen !== false;
    if (room.status === 'offline') {
      if (prefs.name && $('name').value === 'Guest') $('name').value = prefs.name;
      if (prefs.broker && $('broker').value === DEFAULT_BROKER) $('broker').value = prefs.broker;
    }
    render();
  }).catch(() => {});

  $('tryOthers').onclick=()=>{
    $('alternatives').open=true;
    $('alternatives').scrollIntoView?.({block:'nearest'});
  };
  $('acceptTitle').onclick=event=>{
    const item=room.choice;
    if(!event.isTrusted||!item||Date.now()>=item.expires)return;
    if(!window.confirm(tr('같은 탭에서 이 넷플릭스 작품으로 이동할까요?','Open this title in this tab?')+'\n'+watchURL(item.id)))return;
    if(!room.opener?.openChoice(room,item))
      report(tr('직접 작품을 열고 방에 다시 참여하세요.','Open the title manually and rejoin.'));
  };
  function browserFamily(){
    const ua=navigator.userAgent||'';
    return /Edg(e|A|iOS)?\//.test(ua)?'edge':/Firefox|FxiOS/.test(ua)?'firefox':
      /Chrome|CriOS/.test(ua)?'chrome':/Safari/.test(ua)?'safari':'other';
  }
  let displayedMetrics;
  $('reportCopy').onclick=async e=>{
    if(!e.isTrusted)return;
    const output=$('reportOutput');
    const current=room.metrics;
    let data;
    try{data=current.exportData($('pair').value,browserFamily());}
    catch{
      $('reportState').textContent=tr('국가 칸을 비우거나 KR-JP처럼 입력하세요.','Leave the country pair blank or use KR-JP.');
      return;
    }
    try{
      await navigator.clipboard.writeText(data);
      if(current!==room.metrics)return;
      output.hidden=true;
      output.value='';
      $('reportState').textContent=tr('측정 결과를 복사했습니다.','Measurement copied.');
    }catch{
      if(current!==room.metrics)return;
      output.hidden=false;
      output.value=data;
      output.focus?.();output.select?.();
      $('reportState').textContent=tr('선택된 결과를 직접 복사하세요.','Copy the selected report.');
    }
  };
  function diagnosticView(){
    if(displayedMetrics!==room.metrics){
      displayedMetrics=room.metrics;
      $('reportOutput').hidden=true;
      $('pair').value=$('reportOutput').value=$('reportState').textContent='';
    }
    $('diagnostics').hidden=!room.metrics.total;
    if(!room.metrics.total)return;
    if(!$('diagnostics').open){
      $('diagLabel').textContent=tr('동기화 측정 · ','Sync report · ')+room.metrics.segments.steady+tr('회',' samples');
      return;
    }
    const r=room.metrics.report(), s=r.summary.steady;
    const status=r.result==='insufficient'?tr('측정 중 · 정상 재생 60회부터 평가','Collecting · 60 steady samples required'):
      r.result==='within-target'?tr('목표 이내','Within target'):tr('목표 초과','Above target');
    $('diagLabel').textContent=tr('동기화 측정 · ','Sync report · ')+status;
    $('diagText').textContent=tr('정상 재생 ','Steady ')+s.n+tr('회 · 중앙값 ',' samples · Median ')+(s.medianMs??'—')+
      ' ms · P95 '+(s.p95Ms??'—')+' ms\n'+tr('초기 ','Startup ')+r.segments.startup+
      tr(' · 버퍼링 ',' · Buffering ')+r.segments.buffering+tr(' · 광고 ',' · Ads ')+r.segments.ad;
    $('diagNote').textContent=tr('현재 탭의 보정 전 오차입니다. 복사한 결과에는 브라우저 종류와 선택한 국가 쌍이 포함됩니다. 자동 전송하지 않습니다.',
      'Pre-correction error in this tab. The copied report includes the browser family and optional countries. Nothing is uploaded.');
    $('pairLabel').textContent=tr('방장과 내 국가 코드 (선택)','Host and my country codes (optional)');
    $('reportCopy').textContent=tr('측정 결과 복사','Copy sync report');
  }
  $('diagnostics').ontoggle=diagnosticView;
  function betaPanel(snapshot){
    diagnosticView();
    const choice=room.choice;
    const canOpen=choice && Date.now()<choice.expires && isNetflixWeb(location.href) && choice.id!==watchIdAt(location.href);
    $('proposal').hidden=!canOpen;
    if(canOpen){
      $('chosenTitle').textContent=tr('선택한 작품 · ','Chosen · ')+choice.name+' (#'+choice.id.slice(3)+')';
      $('acceptTitle').textContent=tr('이 작품으로 이동','Open this title');
      $('acceptTitle').disabled=!room.leader||room.opener?.opening||room.status!=='online';
    }
    const reason=playbackIssue(snapshot,room.lastHost?.d,room.waitingVideo?Date.now()-room.waitingVideo:0);
    const needs=room.isHost?[...room.ready.values()].some(p=>['unavailable','title','edition'].includes(p.state)):
      ['unavailable','title','edition'].includes(reason);
    $('tryOthers').hidden=!needs;
    $('tryOthers').textContent=tr('다른 작품 고르기','Choose another title');
    $('queueInfo').textContent=room.isHost?
      tr('넷플릭스 재생 주소를 추가하세요. 투표를 보고 작품을 선택하면 각자 이동을 승인합니다.',
         'Add Netflix watch links, check votes and select a title. Everyone opens it individually.'):
      tr('시청할 수 있는 넷플릭스 작품에 한 표를 주세요. 후보가 없으면 방장에게 추가를 요청하세요.',
         'Vote for one title you can watch. Ask the host to add options if the queue is empty.');
    const status=room.networkOffline?tr('인터넷 연결을 기다리는 중입니다.','Waiting for the network.'):
      room.transportNotice==='mqtt'?tr('일반 방 브로커에 다시 연결 중입니다.','Reconnecting to the MQTT broker.'):
      room.transportNotice==='rooms'?tr('Rooms에 다시 연결 중입니다.','Reconnecting to Rooms.'):null;
    $('connectionHint').hidden=!status;
    $('connectionHint').textContent=status||'';
  }
  function help(s) {
    const active = room.status === 'online' && !room.isHost;
    const target = room.lastHost?.d;
    const reason=playbackIssue(s,target,room.waitingVideo?Date.now()-room.waitingVideo:0);
    const canStart = active && target?.playing && !target.buffering && !target.ad && !s?.ad &&
      (target.contentId || null) === (s?.contentId || null);
    const tap = !!((canStart || (room.isHost && room.restoring?.playing && room.restoring.title===s?.contentId)) && (s?.needsGesture || s?.failed));
    const manual = room.opener?.issue === 'manual' && !!room.opener.manual &&
      ((active && room.opener.manual === watchURL(target?.contentId)) ||
       (room.isHost && room.opener.manual === watchURL(room.restoring?.title)));
    let message = '';
    if (room.opener?.opening) message = tr('방장의 넷플릭스 작품을 여는 중입니다.', 'Opening the host’s Netflix title…');
    else if (room.expectedHost) message = tr('방에 다시 연결해 방장의 재생 위치를 확인하고 있습니다.', 'Rejoining and checking the host’s position…');
    else if (manual && room.cfg?.managed) message = tr('작품을 직접 열고 Rooms에서 새 입장권을 받아 다시 참여해 주세요.', 'Open the title and rejoin with a new pass from Rooms.');
    else if (manual) message = tr('이 브라우저에서는 자동 재입장을 준비하지 못했습니다. 작품을 열고 초대 코드로 다시 참여해 주세요.', 'This browser could not save your place. Open the title and rejoin with your code.');
    else if (reason==='ad')message=tr('광고가 끝나면 재생 위치를 다시 맞춥니다.','Sync resumes after the ad break.');
    else if (reason==='edition')message=tr('영상 길이가 서로 다릅니다. 같은 판본을 확인하거나 다른 작품을 고르세요.','Different runtimes. Check the edition or choose another title.');
    else if (reason==='title')message=tr('현재 작품이 방장과 다릅니다. 같은 회차를 열거나 다른 작품을 고르세요.','Different title. Open the same episode or choose another.');
    else if (tap) message = s.needsGesture
      ? tr('브라우저에서 자동 재생을 막았습니다. 아래 버튼을 눌러 주세요.', 'Your browser needs a tap to start playback.')
      : tr('재생하지 못했습니다. 이 페이지에서 영상을 시청할 수 있는지 확인해 주세요.', 'Playback failed. Check whether this video is available.');
    else if (active && room.waitingVideo && !s && Date.now() - room.waitingVideo > 20000)
      message = tr('재생할 영상을 찾지 못했습니다. 넷플릭스 로그인 상태와 현재 지역 및 프로필에서 작품을 볼 수 있는지 확인해 주세요.', 'No playable video found. Check your Netflix login, profile and title availability.');
    $('assist').hidden = !message;
    if ($('assistText').textContent !== message) $('assistText').textContent = message;
    $('tap').hidden = !tap;
    $('openTitle').hidden = !manual;
    if (manual) $('openTitle').href = room.opener.manual;
    else $('openTitle').removeAttribute('href');
  }
  function render() {
    for (const [id, strings] of Object.entries(labels)) $(id).textContent = strings[lang === 'ko' ? 0 : 1];
    if (profileResume && (room.gen!==profileResume.gen || Date.now()>=profileResume.until)) dismissResume();
    $('restoreProfile').textContent=profileResume?.lobby?
      tr('작품 없이 방으로 돌아가기','Return to the room without playback'):tr('프로필 선택 후 작품으로 돌아가기','Return to the title after choosing a profile');
    const online = room.status !== 'offline';
    $('setup').hidden = online;
    $('active').hidden = !online;
    $('status').textContent = room.cfg?.managed && room.status==='online' && !room.leader ?
      tr('방장이 작품을 여는 중','The host is opening the title') : room.status === 'online' ? room.isHost ? tr('연결됨 · 방장','Connected · Host') : tr('연결됨 · 참여자','Connected · Member') : room.status === 'connecting' ? tr('연결 중','Connecting…') : tr('방에 참여하기','Join a room');
    $('notice').textContent = room.notice || '';
    if (room.route) {
      const msg = {
        starting:tr('중계 서버와 연결을 확인하고 있습니다.', 'Checking relay…'),
        active:tr('Connect · 승인한 경로 사용 중', 'Connect · Relay enabled'),
        stopping:tr('원래 프록시 설정을 복원하고 있습니다.', 'Restoring proxy settings…'),
        error:tr('복원을 확인하지 못했습니다. Connect 설정을 확인하세요.', 'Check the restore status in Connect settings.')
      }[room.route.phase];
      $('connectState').hidden = !msg;
      $('connectState').textContent = msg || '';
    }
    const s = player.snapshot();
    $('media').textContent = s ? `${s.platform} · ${s.live ? 'LIVE' : 'VOD'} · ${s.buffering ? tr('버퍼링', 'Buffering') : s.playing ? tr('재생 중', 'Playing') : tr('일시 정지', 'Paused')}` :
      isNetflixWeb(location.href) ? tr('Netflix · 작품 대기 중', 'Netflix · Waiting for a title') : tr('영상을 기다리고 있습니다.', 'Waiting for a video');
    help(s);
    betaPanel(s);
    $('share').disabled = !room.cfg || !!room.cfg.managed;
    $('share').hidden = !!room.cfg?.managed;
    $('managedHint').hidden = !room.cfg?.managed;
    $('managedHint').textContent=tr('영구 방 · 멤버 초대와 제외는 Rooms에서 관리합니다.','Persistent room · Manage members in Rooms.');
    $('skipResume').hidden = !room.restoring;
    $('skipResume').textContent=tr('저장 위치 건너뛰기','Skip saved position');
    if (room.restoring) $('tap').textContent=tr('이어보기','Resume');
    $('metrics').textContent = `RTT: ${room.clock ? Math.round(room.clock.rtt) + ' ms' : '—'} · Drift: ${room.drift == null ? '—' : Math.round(room.drift * 1000) + ' ms'}`;
    $('request').disabled = room.isHost || !room.leader || !!room.outgoing || room.status !== 'online';
    $('request').textContent = room.outgoing ? tr('요청 대기 중', 'Request pending') : tr('방장 요청', 'Request host');
    $('approval').hidden = !room.req;
    $('requester').textContent = room.req ? room.req.name + tr(' 님이 방장을 요청했습니다.',' requested control.') : '';
    $('members').replaceChildren(...room.members().map(p => {
      const li = document.createElement('li');
      const state = room.ready.get(p.id)?.state;
      const description = {ready: '준비됨', 'no-video': '영상 대기 중', 'tap-to-play':'터치 필요', 'unavailable':'재생 확인 필요', ad:'광고 중', buffering:'버퍼링',title:'다른 작품',edition:'다른 판본'}[state];
      li.textContent = p.name + (p.id === room.leader ? ' ★' : '') + (p.id === room.identity?.id ? tr(' (나)', ' (me)') : '') + (state ? ' · ' + tr(description, state) : '');
      if (room.isHost && !room.cfg?.managed && p.id !== room.identity?.id) {
        const b = document.createElement('button');
        b.textContent = tr('퇴장', 'Kick');
        b.onclick = () => {
          if (window.confirm(tr('이 참여자를 퇴장시킬까요?', 'Remove this participant?'))) room.kick(p.id);
        };
        li.append(' ', b);
      }
      return li;
    }));
    const hostId = room.isHost ? s?.contentId : room.ready.get(room.leader)?.contentId;
    const readyCount = room.members().filter(p => {
      const state = p.id === room.identity?.id ? {
        state: room.localReadiness(s),
        contentId: s?.contentId
      } : room.ready.get(p.id);
      return state?.state === 'ready' && (!hostId || state.contentId === hostId);
    }).length;
    $('readiness').textContent = tr('재생 준비', 'Playback ready') + ` ${readyCount}/${room.members().length}`;
    const cs = JSON.stringify(room.chat);
    if (cs !== chatSig) {
      chatSig = cs;
      $('chatLog').replaceChildren(...room.chat.map(c => {
        const p = document.createElement('p');
        p.textContent = c.name + ': ' + c.text;
        return p;
      }));
      $('chatLog').scrollTop = $('chatLog').scrollHeight;
    }
    const qs = JSON.stringify([room.queue, room.isHost, lang,[...room.votes],room.identity?.id]);
    if (qs !== queueSig) {
      queueSig = qs;
      $('queueList').replaceChildren(...room.queue.map((q, i) => {
        const li = document.createElement('li');
        const a = document.createElement('a');
        const titleId=watchIdAt(q.url);
        a.href = watchURL(titleId)||q.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.style.color = '#a5b4fc';
        a.textContent = q.title;
        li.append(a);
        if (titleId){
          const poll=document.createElement('div');
          poll.className='poll';
          const vote=document.createElement('button');
          const selected=room.votes.get(room.identity?.id)===i;
          const count=[...room.votes.values()].filter(index=>index===i).length;
          vote.setAttribute('aria-pressed',String(selected));
          vote.textContent=(selected?tr('내 선택','My vote'):tr('투표','Vote'))+' · '+count;
          vote.onclick=()=>room.vote(i);
          poll.append(vote);
          if(room.isHost){
            const choose=document.createElement('button');
            choose.textContent=tr('함께 볼 작품으로 선택','Select for room');
            choose.onclick=()=>{if(room.choose(i))$('proposal').scrollIntoView?.({block:'nearest'});};
            poll.append(choose);
          }
          li.append(poll);
        }
        if (room.isHost) {
          const b = document.createElement('button');
          b.textContent = tr('삭제', 'Remove');
          b.onclick = () => room.queueChange('remove', i);
          li.append(' ', b);
        }
        return li;
      }));
    }
    $('queueEdit').hidden = !room.isHost;
    $('moderation').hidden = !room.isHost || !!room.cfg?.managed;
    if (!room.isHost) {
      $('rotation').hidden = true;
      $('rotation').value = '';
    }
    $('launch').dataset.online = String(room.status === 'online');
    $('launch').setAttribute('aria-expanded', String(!$('panel').hidden));
    host.style.display = online || !$('panel').hidden || player.video || isNetflixWeb(location.href) ? '' : 'none';
  }
  return {
    toggle,
    show,
    render,
    host,
    offerResume,dismissResume,profilePending:()=>!!profileResume,
    isOpen: () => !$('panel').hidden
  };
}
