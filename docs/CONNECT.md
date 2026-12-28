# 기존 별도 도구 안내

현재 Connect 확장과 자체 중계 서버의 설치 방법은 [전용 설명서](../relay/README.md)에 있습니다. 아래 내용은 보존해 둔 별도 프로그램에만 해당합니다.

Tailscale은 별도 서비스이며 설치/인증/관리자 승인 필요. 호스트와 참여자가 네트워크 공유에 동의해야 합니다. 본인의 접근 권한 내에서 사용하고 서비스 이용약관을 준수하세요.

1. https://tailscale.com/download 에서 설치, 승인된 tailnet에서 로그인.
2. 방장 기기: `python companion/connect.py advertise` → YES. OS의 IP forwarding 및 관리자 승인 등은 공식 설정 안내에 따름. https://tailscale.com/docs/features/exit-nodes/configure
3. 데스크톱 참여자: `python companion/connect.py connect <승인된 노드 이름 또는 IP>` → YES. `python companion/connect.py status`로 상태 확인. 접속 종료는 `disconnect`, 방장 공유 종료는 `stop-advertise`.
4. iOS: Tailscale 앱에서 승인된 Exit Node 선택/해제. Tampermonkey에는 VPN 설정 권한이 없으므로 2gather는 네트워크를 변경하지 않음. https://tailscale.com/docs/features/exit-nodes/use?tab=ios

이 경로는 영상만이 아니라 기기의 다른 인터넷 트래픽까지 통과할 수 있습니다. 호스트 IP가 출구로 사용되므로 신뢰 가능한 사람에게만 접근을 허용하고 사용 후 해제하세요. 방장의 업로드 및 다운로드, 중계 지연, 데이터 한도에 유의하세요. Netflix는 VPN에서 글로벌 판권 콘텐츠만 표시하거나 접속 오류가 발생할 수 있으며 광고형 및 라이브에서 지원하지 않습니다. https://help.netflix.com/en/node/114701
