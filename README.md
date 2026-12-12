# Antigravity Live Token & Thought-Step HUD (`v2.3.6`)

> **Real-time Active Context Health, 5h/7d Model Quota Donuts, `/boost` Multi-Agent Trees, Turn Story Cards, and Remote-SSH Telemetry HUD for Google Antigravity IDE & `agy` CLI.**

Google **Antigravity IDE** 및 **Antigravity CLI (`agy`)** 환경에서 **실시간 활성 컨텍스트 건강도(`Active Context`)**, **모델군별 5시간/주간(7일) 잔여 쿼터 및 AI 크레딧**, **멀티 에이전트(`/boost`) 서브에이전트 트리**, **턴별 활동 스토리 타임라인(`+Δ tok`)**, **프로젝트별 누적 토큰 통계**, **Remote-SSH(Linux x64/ARM64)** 원격 세션 추적을 무침습(Non-Intrusive) · 100% 오프라인 방식으로 시각화하는 VS Code / Antigravity IDE 확장 프로그램입니다.

![Antigravity Live Token & Thought-Step HUD Overview](media/screenshot-overview.png)

---

## ✨ 주요 기능 (`v2.3.6`)

### 1. 하단 상시 상태 표시줄 (`StatusBarHud`)
- **슬림 고신호 포맷:** `$(pulse) Ctx 17% (168.4k) · ⚡Sub +2 · Q 84% (5h)`
  - Remote-SSH 연결 창에서는 호스트 배지(`[host]`) 자동 표기 (로컬 창에서는 미표시)
  - 에이전트 추론/도구 실행 중: `$(sync~spin)` 애니메이션
  - 컨텍스트 위험(`danger`), 주간 병목(`7d!`), 또는 쿼터 완전 소진(`<= 0.5% → 0%`): `$(flame)` + 오류 배경색 강조
- **상세 Markdown 툴팁 (마우스 호버):**
  - 4계층 컨텍스트 건강도, 산출 근거, `Context Runway`(위험선까지 예상 잔여 스텝), 실효 소모(`New + Out`) 및 캐시 적중률
  - 메인 vs 서브에이전트 실효 토큰 비율 (`1:4` `/boost` 워크플로우 지원)
  - 모델군별 5시간 / 주간(7일) 잔여 쿼터 표(`<= 0.5% → 0%` 정수 보정, `🔴 완전 소진`, `🔴 주간 병목`, `사용 전` 미사용 100% 구분) 및 AI 크레딧(`✨ 크레딧 사용 중` 활성 표기)

### 2. 전용 3탭 실시간 사이드바 (`Live Thought & Token Stream`)
- **상단 고정 코어 카드:**
  - **쿼터 도넛 카드:** 5시간·주간(7일) 인라인 SVG 도넛(1초 단위 라이브 리셋 카운트다운), `🔴 완전 소진`·`⚠️ 주간 병목`·`✨ 크레딧 사용 중` 배지, `↻` 수동 새로고침, 보조 모델군 요약 스트립
  - **컨텍스트 건강도 카드:** 활성 대화 1클릭 전환 드롭다운 + `📌 고정 / 자동` 토글, 4계층 자동 임계치(주의/위험 틱 마커), 라이브 Context Rot 경보
  - **1줄 라이브 서브에이전트 스트립:** 실행 중/최근 서브에이전트 칩 클릭 시 해당 워커 컨텍스트로 즉시 포커스 전환
- **3탭 뷰:**
  1. **`활동 요약` (Activity):** 턴 단위 스토리 카드(`Turn Story Cards`, 읽기/편집/명령/사고 4색 구성 바), 카테고리 필터 칩, 토큰 소비 TOP 3 랭킹, 인라인 SVG 컨텍스트 추이 미니 차트
  2. **`에이전트 트리` (Agent Tree):** Root 대화 + 다중 서브에이전트 계층 트리, 메인:서브 실효 토큰 비율, 개별 워커 클릭 포커스 및 `Root로 돌아가기`
  3. **`프로젝트별 통계` (Projects):** `오늘 / 7일 / 전체` 기간 및 `실효 소모 / 캐시 포함` 지표 전환, 현재 워크스페이스 고정 필터, 프로젝트별 최근 대화 1클릭 컨텍스트 로드
- **100% 오프라인 & 엄격한 CSP:** 외부 스크립트/폰트 CDN 없음, 암호학적 `nonce` 기반 Content-Security-Policy 적용

### 3. Remote-SSH (Linux x64/ARM64) & 멀티 계정 허브 지원
- **`extensionKind: ["workspace", "ui"]`:** 로컬 창에서는 로컬 대화를, Remote-SSH 창에서는 원격 호스트의 `~/.gemini/antigravity*` 대화·서브에이전트·쿼터를 자동 추적
- **크로스 OS 경로 보호:** `antigravityDataDir`, `agyCliPath`에 `machine-overridable` 스코프 및 Windows↔POSIX 경로 오적용 가드 내장
- **Linux `fs.watch` 안정화:** 비재귀 상위 감시 + 세션별 감시 + 에러 리스너로 `ENOSPC` 방지, 신규 서버의 빈 `brain/` 지연 감시 부착 지원
- **고정 포트 `agy --hub` 401/403 자동 복구 & 계정 전환 추종:** 허브 재시작 시 회전된 CSRF 토큰을 선제 감지(`mtime`/`size`/`pid`) 및 1회 재시도 복구, 리눅스 허브 RPC 최우선 조회 후 `agy /usage`와 동일 계정 검증 시 7일 주간 한도 안전 병합

### 4. 4계층 자가 적응 컨텍스트 스위트스팟 엔진 (`ContextSaturationGuard`)
- **Layer 1 (모델 한도):** `agy models` / 로컬 서버 `GetAvailableModels` 카탈로그 기반 `maxTokens` 자동 인식 (`200k` / `1M` / 미래 `2M` 서브선형 스케일링)
- **Layer 2 (추론 Effort 티어):** `minimal` / `low` / `medium` / `high` / `xhigh` / `max`별 임계치 가중치 자동 반영
- **Layer 3 (실측 Compaction 천장 학습):** `CHECKPOINT` 자동 압축 발생 지점을 세션 간 `globalState`에 학습·보정
- **Layer 4 (실시간 Context Rot 감지기):** 반복 파일 재읽기(`repeated_read`), 연속 도구 오류 루프(`tool_error_loop`), 활성 턴 캐시 프리픽스 붕괴(`cache_drop`, 4분+ TTL 만료 및 모델 전환 오탐 억제), 스텝 급증(`churn`) 감지

### 5. 유휴 PC 자원 최소화 설계 & 무의존성 공용 코어 (`src/shared/hudCore.ts`)
- 기본 쿼터 폴링 주기 **`300초(5분)`**, 창 비활성화(`unfocused`) 시 쿼터 폴링·90초 프로젝트 스캔 완전 정지(0 wakeups) 및 로그 테일러 백오프(`20s`)
- 대용량 트랜스크립트 청크 비동기 토크나이징(`setImmediate` 양보), `node:sqlite` 읽기 전용 대화 메타 조회, `atime` 단독 변경 무시
- **Zero-Dependency Shared HUD Core (`src/shared/hudCore.ts` → `dist/hud-core.js`):** VS Code/외부 패키지에 전혀 의존하지 않는 순수 도메인 코어(쿼터 보정·주간 병목·모델 스펙·서브선형 임계치)를 분리해 CLI·모바일 컴패니언 게이트웨이와 100% 동일한 계산 규칙 공유

### 6. Antigravity CLI (`agy`) 상태줄 및 안전 Stop Hook 생성기
- 명령 팔레트에서 `Antigravity HUD: Generate agy CLI Statusline & Safe Hooks Script` 실행 시에만(사용자 명시 승인 + 기존 파일 타임스탬프 `.bak` 백업 필수) 생성:
  - `~/.gemini/antigravity-cli/statusline-hud.mjs`
  - `~/.gemini/config/stop-hook-hud.mjs` (항상 `{"decision":"stop"}` 출력 + 종료 코드 `0`)
  - `~/.gemini/config/hooks.hud-template.json` (기존 `~/.gemini/config/hooks.json`을 절대 자동 덮어쓰지 않음)

---

## 📦 설치 및 배치 방법

### Open VSX / 마켓플레이스 설치
Antigravity IDE / VS Code 호환 에디터의 **Extensions** (`Ctrl+Shift+X`)에서 **`Antigravity Live Token & Thought-Step HUD`** (`mintcookiesodas.antigravity-live-token-hud`)를 검색해 설치합니다.

### VSIX 수동 설치
```powershell
antigravity-ide --install-extension antigravity-live-token-hud.vsix --force
```
또는 IDE 좌측 **Extensions** (`Ctrl+Shift+X`) → 우측 상단 `...` → **`Install from VSIX...`**에서 `.vsix` 선택 후 **`Developer: Reload Window`**를 실행합니다.

### 에이전트 채팅 패널 옆 나란히 배치 (Side-by-Side)
1. 하단 상태바의 `Ctx ... · Q ...` 항목을 클릭하거나 명령 팔레트(`Ctrl+Shift+P`)에서 **`Antigravity HUD: Open Live Thought & Token Stream`**을 실행합니다.
2. 열린 **Live Thought & Token Stream** 탭 헤더를 우측 보조 사이드바(Secondary Side Bar) 또는 에이전트 채팅 패널 하단 분할 영역으로 드래그합니다.

---

## ⚖️ 토큰 산출 원리 및 정확도

1. **서버 공식 토큰 우선 동기화:** `transcript_full.jsonl` / `transcript.jsonl`의 `PLANNER_RESPONSE`에 기록된 `input_tokens`, `cache_read_tokens`, `output_tokens`를 기준으로 `activeContextTokens`(hidden CoT 제외)와 실효 소모(`effectiveTokens = input + output`)를 정밀 계산합니다.
2. **단계별 로컬 추정(`+Δ`):** 서버 공식 토큰이 기록되지 않는 세부 사고/도구 단계는 번들링된 `js-tiktoken`(`cl100k_base`) × `tokenCalibrationFactor`로 즉시 추정합니다(한국어 비중이 높은 환경에서는 `1.05~1.15` 권장).
3. **`.pb` 교차 검증:** 서버 토큰 수신 전 초기 단계에서는 `conversations/<session-id>.pb`의 가독 UTF-8 텍스트와 `systemPromptBaselineTokens`(기본 `4000`)를 참고합니다.

---

## ⚙️ 명령어 및 설정 요약

| 설정 키 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `antigravityHud.quotaPollIntervalSeconds` | `300` | 쿼터 폴링 주기(초, `15`~`600`). 창 비활성화 시 자동 일시 중지 |
| `antigravityHud.lockToCurrentProject` | `false` | `true` 시 현재 열린 워크스페이스 대화만 추적·집계 |
| `antigravityHud.contextThresholdMode` | `"auto"` | 컨텍스트 건강도 임계치 모드 (`auto` / `conservative` / `relaxed` / `manual`) |
| `antigravityHud.tokenCalibrationFactor` | `1.0` | 로컬 `js-tiktoken` 추정치 보정 배수 (`0.1`~`5.0`) |
| `antigravityHud.enableSaturationNotifications` | `true` | 컨텍스트 경고/위험 진입 시 비침습 알림 표시 여부 |
| `antigravityHud.agyCliPath` | `""` | 사용자 지정 `agy` CLI 경로 (`machine-overridable`, `~/` 지원) |
| `antigravityHud.antigravityDataDir` | `""` | 사용자 지정 `~/.gemini/antigravity` 경로 (`machine-overridable`, `~/` 지원) |

---

## 🧪 개발 및 검증 명령

```bash
npm run check       # TypeScript 타입 검사 (tsc --noEmit)
npm test            # 단위/회귀 테스트 실행 (60 tests, node --test)
npm run build       # 프로덕션 번들 (dist/extension.js + dist/hud-core.js)
npm run build:core  # 무의존성 공용 코어만 단독 빌드 (dist/hud-core.js)
npm run package     # 프로덕션 번들 + VSIX 패키징
```

아키텍처 세부 설계는 [ARCHITECTURE.md](./ARCHITECTURE.md)를 참고하세요.

---

## 📄 라이선스

[MIT](./LICENSE)
