# Architecture Documentation (`antigravity-live-token-hud` `v2.3.6`)

## 1. High-Level System Architecture

`antigravity-live-token-hud`는 Antigravity IDE의 워크벤치 바이너리나 내부 데이터베이스를 일절 변조하지 않고, 공식 VS Code Extension API, 로컬/원격 파일시스템 증분 읽기(read-only), `node:sqlite` 읽기 전용 조회, `agy` CLI 서브프로세스 및 로컬/허브 언어 서버 RPC만으로 동작하는 **무침습(Non-Intrusive) · 저전력 · Remote-SSH 대응 텔레메트리 아키텍처**로 설계되었습니다. 핵심 도메인 규칙은 외부 의존성이 전혀 없는 `src/shared/hudCore.ts`로 분리되어 확장 프로그램과 모바일/CLI 컴패니언 게이트웨이가 단일 소스(`dist/hud-core.js`)를 공유합니다.

```mermaid
flowchart TD
    subgraph FileSystem["Local Disk (~/.gemini/antigravity*, ~/.gemini/antigravity-cli/)"]
        A["brain/<session-id>/.system_generated/logs/transcript_full.jsonl"]
        B["brain/<session-id>/.system_generated/logs/transcript.jsonl"]
        C["conversations/<session-id>.pb"]
        S["state.vscdb / SQLite summaries (read-only)"]
    end

    subgraph ExternalLocal["Local Quota & Metadata Sources"]
        AGY["agy CLI (/usage, /credits, models)"]
        LS["Local Antigravity Server\n(daemon JSON / GetAvailableModels / GetUserStatus / Metadata RPC)"]
    end

    subgraph TelemetryLayer["src/telemetry/ (Strict TypeScript Engine)"]
        E["IncrementalLogTailer.ts\nByte-Offset Streaming + Focus-Aware Backoff"]
        F["StepParserAndTokenizer.ts\n6-Category Parser + Turn Stories + Compaction + js-tiktoken"]
        M["MultiSessionTracker.ts\nRoot Protection + Subagent Tree + Chunked Async Ingest"]
        G["ContextSaturationGuard.ts\n4-Layer Self-Adapting Context Sweet-Spot & Rot Guard"]
        LAS["LocalAntigravityServer.ts\nDaemon Discovery + Single-Flight Metadata + SQLite Read-Only"]
        H["LocalQuotaClient.ts\nUnified Quota Rules (agy CLI + Hub RPC Priority + <=0.5% & Bottleneck)"]
        CORE["src/shared/hudCore.ts\nZero-Dependency Shared Core (dist/hud-core.js)"]
        PS["ProjectStatsScanner.ts\nCross-Product Dedup + mtime:size Persistent Cache"]
        SCH["ProjectScanScheduler.ts\nFocus-Aware 90s Periodic Scheduler (0 Unfocused Wakeups)"]
        I["CliStatuslineFormatter.ts\nagy stdin Formatter + Standalone .mjs + Safe Stop Hook"]
    end

    subgraph UILayer["src/ui/ (VS Code Extension UI)"]
        J["StatusBarHud.ts\nSlim Status Bar + Korean Markdown Tooltip"]
        K["ThoughtTokenStreamProvider.ts\n3-Tab Strict-CSP Webview (Quota Donuts, Activity, Tree, Projects)"]
        L["CliStatuslineGenerator.ts\nOpt-in Script Generator with Timestamped .bak Backup"]
    end

    A --> E
    B -.-> E
    C -.-> F
    S -.-> LAS
    LS -.-> LAS
    AGY --> H
    LAS -.-> H
    LAS -.-> M
    LAS -.-> PS
    E -->|"TailerLineBatch"| M
    M --> F
    M -->|"MultiAgentRollup"| G
    SCH -->|"90s focused scan"| LAS
    SCH -->|"90s focused scan"| PS
    M --> J
    M --> K
    G --> J
    G --> K
    H --> J
    H --> K
    PS --> K
    I --> L
```

---

## 2. Core Modules Breakdown

### 2.1 `IncrementalLogTailer.ts` (증분 바이트 오프셋 스트리머)
- **Zero Full-File Re-read:** 세션별 `lastByteOffset`과 줄바꿈 미완성 바이트 버퍼(`remainderBuffer`)를 유지하며 `fs.open` + `fs.read`로 신규 추가 바이트만 스트리밍합니다.
- **Multi-Byte UTF-8 Safety:** 한글 등 멀티바이트 문자가 청크 경계에서 잘려도 `\n`(`0x0A`) 단위 버퍼 결합 후 디코딩하여 깨짐(`U+FFFD`)을 방지합니다.
- **Idle-Safe Scanning & `atime` Guard (`v2.3.2`):** `mtimeMs`/`size` 변화를 기준으로 삼아 `atime` 단독 변경에 의한 오탐 재부착을 차단하고, 유휴/창 비활성화 시 스캔 주기를 `800ms → 10s(유휴 포커스) / 20s(언포커스)`로 자동 백오프합니다.
- **On-Demand Session Attach (`attachSessionById`):** 오래된 부모 Root나 프로젝트 목록에서 사용자가 클릭한 대화를 멀티 청크 안전 읽기로 즉시 적재합니다.

### 2.2 `StepParserAndTokenizer.ts` (6카테고리 파서 · 턴 스토리 · Compaction 추적기)
- **6-Category Event Decomposition:** `USER_PROMPT`, `THOUGHT`, `TOOL_CALL`, `TOOL_RESULT`, `ASSISTANT_OUTPUT`, `SYSTEM_MESSAGE`로 분리합니다.
- **Streamed `RUNNING → DONE` Reconciliation:** 동일 `step_index`의 진행 중/완료 레코드를 정합 병합하여 이중 계수를 방지하고, 병렬 동일 도구 호출을 FIFO로 정확히 페어링합니다.
- **Accurate Token Separation:**
  - `activeContextTokens`: 서버 공식 `input_tokens + cache_read_tokens` 기반으로 동기화하며, 일시적 hidden CoT는 제외하고 `CHECKPOINT` 자동 압축 드롭을 정확히 추적합니다.
  - `effectiveTokens`: 실제 과금/실효 소모(`input + output`, 캐시 읽기 제외) 누적.
  - `stepDeltaTokens`: 직전 단계 증분(`+Δ`).
- **Turn Story Cards & Top Consumers:** 원시 로그를 사람이 읽기 쉬운 턴 단위 스토리 카드(읽기/편집/명령/사고 4색 구성 바)와 한국어 활동 요약·TOP 3 소비자로 집계합니다.

### 2.3 `MultiSessionTracker.ts` (멀티 세션 에이전트 트리 & Root 보호 엔진)
- **Isolated Per-Session Parsers:** Root 대화와 `/boost` 서브에이전트마다 독립된 `StepParserAndTokenizer` 인스턴스를 유지해 서브에이전트 활동이 메인 대화 컨텍스트를 오염시키지 않습니다.
- **Chunked Non-Blocking Async Ingest (`ingestBatchAsync`):** 세션별 직렬 큐에서 대용량 배치를 20줄/24KB 단위로 분할하고 청크 간 `setImmediate`로 양보해 Extension Host 이벤트 루프 프리징을 방지합니다.
- **Cycle-Safe Parent-Child Resolution:** `invoke_subagent` 호출, Swarm `members.json`, 로컬 메타데이터, `SYSTEM_MESSAGE(sender=<uuid>)`를 결합하되 사용자 주도 Root가 자신의 서브에이전트 하위로 강등되는 역방향 사이클을 차단합니다.
- **Active Root & `live` State Stability (`v2.3.3`):** `recomputeRootSession`에서 핀 고정(`manual`)·창 복원(`saved`)·활성 `live` Root를 90초 메타데이터 갱신(`candidateSessionId === undefined`), 지연 catch-up 배치, 비활성 틱으로부터 보호하여 백그라운드 세션 덮어쓰기 및 `live ↔ recent` 깜빡임을 근본 차단합니다.

### 2.4 `ContextSaturationGuard.ts` (4계층 자가 적응 컨텍스트 스위트스팟 엔진)
- **Layer 1:** `modelsCatalog` / 추론 모델 스펙 기반 `maxTokens` 판별 및 서브선형 임계치 산출(`200k` / `1M` / `2M+`).
- **Layer 2:** Effort 티어(`minimal` ~ `max`) 가중치 적용.
- **Layer 3:** 관측된 `CHECKPOINT` 자동 압축 천장을 `globalState`에 누적 학습.
- **Layer 4:** `repeated_read`, `tool_error_loop`, `cache_drop`(4분 이상 TTL 만료 및 모델 전환 시 오탐 억제), `churn` 실시간 감지 및 세션당 중복 알림 억제.

### 2.5 `LocalAntigravityServer.ts` (로컬 데몬 탐색 · 단일 비행 메타 조회 · SQLite Read-Only)
- **Daemon & Process Discovery:** `~/.gemini/antigravity` 데몬 JSON 및 OS 프로세스 탐색을 단일 비행(single-flight) + 실패 쿨다운으로 캐싱하며, 연결 실패 시 죽은 캐시 서버를 즉시 폐기합니다.
- **Safe Single-Attempt RPC:** 타임아웃 발생 시 중복 재시도 폭주를 막고 HTTP 404 엔드포인트를 캐싱합니다.
- **Read-Only `node:sqlite` Summary Scan:** RPC가 불가하거나 메타가 누락된 경우 Node 내장 `node:sqlite`(`readOnly: true`)와 어노테이션 폴백으로 대화 제목·워크스페이스 정보를 안전하게 보강합니다.

### 2.6 `LocalQuotaClient.ts` & `src/shared/hudCore.ts` (통합 쿼터 엔진 & 무의존성 공용 코어)
- **Zero-Dependency Shared Core (`src/shared/hudCore.ts`):** 쿼터 정수 보정(`<= 0.5% → 0%`), 주간 병목 판정, AI 크레딧 활성 판정, 모델 스펙 추론, 서브선형 컨텍스트 임계치 계산을 `vscode`/Node 내장 모듈 의존성 없이 분리하여 `dist/hud-core.js`로 독립 번들링합니다.
- **Linux Hub RPC Priority & 2-Account Guard (`v2.3.5`):** 리눅스 허브 환경(`preferHubRpc: true`)에서는 활성 허브의 `GetUserStatus` RPC를 최우선 조회하고, `agy /usage`와 동일 계정 검증(`areQuotaSnapshotsSameAccount`)을 통과한 경우에만 7d 주간 한도를 병합합니다. 고정 포트 재시작 시 HTTP 401/403 캐시 무효화·1회 재시도 및 `daemon` JSON `(mtimeMs, size)`·PID 선제 감지를 수행합니다.
- **`agy` CLI Primary Path:** `agy -p "/usage" --output-format json`, `agy -p "/credits" --output-format json`, `agy models`(10분 캐시)를 `stdio: ['ignore', 'pipe', 'pipe']` 및 `windowsHide: true`로 실행합니다.
  - 일시 네트워크/DNS 오류(`oauth2.googleapis.com` 등)를 인증 오류보다 먼저 분류하여 오탐 `REAUTH_REQUIRED`를 방지하고, 인터랙티브 로그인 프롬프트 감지 시 프로세스 트리를 즉시 종료합니다.
  - 동시 폴링 뮤텍스(`inFlightPoll`), 일시 장애 시 직전 정상 스냅샷 스테일 유지, 창 포커스 재진입 디바운스 + 최소 쿨다운 적용.
- **Unified Exhaustion & Bottleneck Rules:**
  - `formatQuotaDisplayPct`: `<= 0.5% → 0%` (JS `Math.round(0.5) === 1` 함정 제거), `isQuotaExhausted(pct)` 통일.
  - `isWeeklyBottleneckForBuckets`: `(7d <= 15% && 7d < 5h) || (7d <= 0.5% && 5h <= 0.5%)` 규칙을 `agy CLI`와 `parseGetUserStatusResponse`(로컬 RPC) 양쪽에 동일 적용.
  - `buildAntigravityExtraCredits`: 기본 쿼터 `<= 0.5%` 소진 + 잔여 크레딧 > 0 시 `isActivelyConsuming: true`.
- **Resource-Saving Default:** 기본 폴링 주기 `300초(5분)`, 창 비활성화 시 폴링 자동 중단.

### 2.7 `ProjectStatsScanner.ts` & `ProjectScanScheduler.ts` (프로젝트별 통계 및 저전력 스케줄러)
- **Cross-Product Deduplication:** `antigravity`, `antigravity-ide`, `antigravity-cli` 디렉토리 간 동일 세션 UUID 중복 집계를 방지하고 `.gemini`/`.agents` 노이즈 경로를 필터링합니다.
- **Incremental `mtime:size` Cache:** 변경되지 않은 트랜스크립트는 `globalState` 캐시에서 재사용하고, 서브에이전트 토큰은 부모 프로젝트로 롤업합니다.
- **Focus-Aware 90s Scheduler:** IDE 창이 비활성화된 동안 타이머를 완전히 해제(0 wakeups)하며, 포커스 복귀 시 `1.5s` 디바운스 + `30s` 최소 쿨다운 후 1회만 갱신합니다.

### 2.8 `StatusBarHud.ts`, `ThoughtTokenStreamProvider.ts`, `CliStatuslineFormatter.ts` & `CliStatuslineGenerator.ts`
- **Unified Quota Display:** 상태바, 툴팁, 3탭 Webview 사이드바, CLI 상태줄 포맷터(`formatCliStatuslineFromStdinJson` 및 독립 실행형 `statusline-hud.mjs`) 모두 `<= 0.5% → 0%` 보정과 `🔴 완전 소진` / `✨ 크레딧 사용 중` 상태를 일관되게 표시합니다.
- **Strict-CSP Webview:** `retainContextWhenHidden: true`, 암호학적 `nonce`, 변경 없는 쿼터 폴링 시 `quotaSig` 기반 DOM 재구성 스킵.
- **Non-Destructive CLI Integration:** `writeFileWithMandatoryBackup`으로 기존 파일을 타임스탬프 `.bak` 백업 후 기록하며, 사용자 기존 `~/.gemini/config/hooks.json`은 절대 직접 수정하지 않습니다.
