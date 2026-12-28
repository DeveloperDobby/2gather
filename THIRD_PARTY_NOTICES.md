# 원본과 제3자 고지

## 2gather 원본

이 버전은 제공된 2gather 1.3.0 확장과 후속 Universal 소스를 기반으로 합니다. 1.3.0의 README에는 `License` 항목에 `MIT`가 적혀 있었습니다. 전달된 원본에 별도 LICENSE와 권리자 표기는 없었습니다. 이전 확장 코드와 아이콘의 출처, 저작권자, 변경분의 허가 범위를 확인한 뒤 공개 배포에 사용할 라이선스 파일을 추가하세요.

## 포함된 브라우저 라이브러리

- [vendor/mqtt.min.js](vendor/mqtt.min.js)는 원본 확장에 포함된 MQTT.js 번들을 그대로 사용합니다. 내부 버전 표기는 `5.10.1`입니다.
- SHA-256은 `b088a7f9045df4e478dbc378f41125066e43d9c602755ee4c5cda0f3e9380ba0`입니다.
- [MQTT.js 프로젝트의 MIT 고지](https://github.com/mqttjs/MQTT.js/blob/main/LICENSE.md)에는 MQTT.js contributors와 Adam Rudd가 기재되어 있습니다.
- 번들 끝에 포함된 ieee754의 BSD-3-Clause 고지와 Feross Aboukhadijeh 표기를 보존했습니다.
- 원본에 번들 생성용 의존성 잠금 파일이 없어 모든 하위 의존성을 확인하지 못했습니다. 공개 배포 전 해당 버전의 라이선스 원문과 하위 의존성별 고지를 확인해 포함하세요.

## 별도 설치하는 의존성

[Rooms 요구 사항](pwa/requirements.txt)은 `websockets==16.0`을 지정합니다. 해당 패키지의 설치 메타데이터에는 BSD-3-Clause로 표시되어 있습니다. Python 패키지, Playwright 브라우저, Node.js, FFmpeg 및 Apple 개발 도구는 이 소스에 동봉하지 않습니다.
