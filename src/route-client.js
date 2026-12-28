const CONNECT_ERRORS = {
  existing:'기존 프록시 또는 관리 정책을 확인하세요. 설정을 덮어쓰지 않았습니다.',
  setup:'먼저 확장 프로그램 옵션에서 연결할 중계 서버를 승인해 주세요.',
  token:'중계 서버에서 기기 키를 거부했습니다. 옵션에서 확인하세요.',
  busy:'다른 탭에서 중계 경로를 사용 중입니다. 그 방에서 먼저 퇴장하세요.',
  unreachable:'중계 서버에 연결하지 못했습니다. 서버 주소와 인증서를 확인하세요.',
  inactive:'중계 연결이 종료되어 방에서 나왔습니다.',
  destination:'예정한 작품 페이지가 아니어서 연결을 중단했습니다.',
  restore:'자동 복원을 확인하지 못했습니다. 확장 프로그램 옵션에서 즉시 복원을 누르세요.'
};
async function routeCommand(api, op, params={}) {
  let reply;
  try {
    reply = await withDeadline(api.runtime.sendMessage({action:'2gather.connect.v1',op,...params}), 12500);
  } catch {}
  if (!reply?.ok) throw Error(CONNECT_ERRORS[reply?.error] || '중계 경로를 확인할 수 없습니다. 확장 프로그램 옵션을 확인해 주세요.');
  return reply.value;
}
class RoomRoute {
  constructor(api, room) {
    this.room = room;
    this.api = api;
    this.key = null;
    this.phase = 'idle';
  }
  call(op,params) { return routeCommand(this.api,op,params); }
  async begin(previous) {
    const key = this.key = invite();
    this.phase = 'starting';
    this.room.update();
    await this.call(previous ? 'resume' : 'start',{key,previous});
    if (this.key !== key) {
      await this.call('end',{key});
      throw Error('Join cancelled');
    }
    this.phase = 'active';
    this.lastPulse = Date.now();
    this.room.update();
  }
  async prepare(item) {
    if (!this.key) return;
    item.routeKey = this.key;
    await this.call('moving',{key:this.key,title:item.title});
  }
  cancelMove() {
    if (this.key) this.call('cancelMove',{key:this.key}).catch(() => {});
  }
  check() {
    if (!this.key || this.phase !== 'active' || Date.now() - this.lastPulse < 15000) return;
    this.lastPulse = Date.now();
    const key = this.key;
    this.call('pulse',{key}).catch(e => {
      if (key !== this.key) return;
      this.room.leave();
      this.room.notice = e.message;
      this.room.update();
    });
  }
  stop(moving) {
    const key = this.key;
    if (!key) return;
    this.key = null;
    if (moving) { this.phase = 'idle'; return; }
    this.phase = 'stopping';
    this.call('end',{key}).then(() => {
      if (!this.key) { this.phase = 'idle'; this.room.update(); }
    }, () => {
      if (!this.key) {
        this.phase = 'error';
        this.room.notice = CONNECT_ERRORS.restore;
        this.room.update();
      }
    });
  }
}
