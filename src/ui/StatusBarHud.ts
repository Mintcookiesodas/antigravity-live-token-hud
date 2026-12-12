import * as vscode from 'vscode';
import { CategoryTokenBreakdown, HudTelemetrySnapshot } from '../telemetry/types';
import {
  formatQuotaDisplayPct,
  formatResetCountdown,
  isQuotaExhausted,
} from '../telemetry/LocalQuotaClient';

export function formatTokenCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return `${Math.round(tokens)}`;
}

export function buildUnicodeProgressBar(ratio: number, width: number = 10): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  return '█'.repeat(filled) + '░'.repeat(empty);
}

/**
 * Pure status bar text builder (exported for unit testing).
 * Slim high-signal format:
 *   `$(pulse) Ctx 17% (167k) · ⚡Sub +2 · Q 86% (5h)`
 *   or on weekly <=15% bottleneck:
 *   `$(warning) Ctx 17% (167k) · Q 12% (7d!)`
 */
export function buildSlimStatusBarText(snapshot: HudTelemetrySnapshot): string {
  const isBottleneck = Boolean(snapshot.quota.primaryIsWeeklyBottleneck);
  const isExhausted = Boolean(
    snapshot.quota.available && isQuotaExhausted(snapshot.quota.primaryRemainingPct)
  );
  const icon = snapshot.isAgentRunning
    ? '$(sync~spin)'
    : snapshot.saturation.level === 'danger' || isBottleneck || isExhausted
    ? '$(flame)'
    : snapshot.saturation.level === 'warning'
    ? '$(warning)'
    : '$(pulse)';

  const ctxPct = Math.round(snapshot.saturation.contextUsagePct ?? 0);
  const ctxStr = formatTokenCompact(snapshot.activeContextTokens);

  const subCount =
    snapshot.agentTree.activeSubagentCount > 0
      ? snapshot.agentTree.activeSubagentCount
      : snapshot.agentTree.totalSubagentCount;
  const subSeg =
    snapshot.agentTree.activeSubagentCount > 0
      ? ` · ⚡Sub +${snapshot.agentTree.activeSubagentCount}`
      : subCount > 0
      ? ` · Sub ${subCount}`
      : '';

  let quotaSeg = 'Q N/A';
  if (snapshot.quota.available && snapshot.quota.primaryRemainingPct !== null) {
    const winTag = isBottleneck
      ? '7d!'
      : snapshot.quota.primaryWindowType === 'WEEKLY_7D'
      ? '7d'
      : snapshot.quota.primaryWindowType === 'DAILY'
      ? '1d'
      : '5h';
    const staleMark = snapshot.quota.stale ? '~' : '';
    const displayPct = formatQuotaDisplayPct(snapshot.quota.primaryRemainingPct);
    quotaSeg = `Q ${staleMark}${displayPct}% (${winTag})`;
  } else if (snapshot.quota.status === 'REAUTH_REQUIRED') {
    quotaSeg = 'Q 재인증';
  }

  const remoteSeg =
    snapshot.remoteContext?.isRemote && snapshot.remoteContext.shortHost
      ? `[${snapshot.remoteContext.shortHost}] `
      : snapshot.remoteContext?.isRemote
      ? `[Remote] `
      : '';

  return `${icon} ${remoteSeg}Ctx ${ctxPct}% (${ctxStr})${subSeg} · ${quotaSeg}`;
}

/**
 * Slim Bottom Status Bar HUD (`StatusBarHud.ts`) with rich Korean Markdown tooltip.
 */
export class StatusBarHud implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;

  constructor() {
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      1000
    );
    this.statusBarItem.name = 'Antigravity Live Token HUD';
    this.statusBarItem.command = 'antigravityHud.openStreamView';
    this.statusBarItem.text = '$(pulse) Ctx 0% (0) · Q N/A';
    this.statusBarItem.show();
  }

  public update(snapshot: HudTelemetrySnapshot): void {
    this.statusBarItem.text = buildSlimStatusBarText(snapshot);

    const isBottleneck = Boolean(snapshot.quota.primaryIsWeeklyBottleneck);
    const isExhausted = Boolean(
      snapshot.quota.available && isQuotaExhausted(snapshot.quota.primaryRemainingPct)
    );
    if (snapshot.saturation.level === 'danger' || isBottleneck || isExhausted) {
      this.statusBarItem.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.errorBackground'
      );
    } else if (
      snapshot.saturation.level === 'warning' ||
      snapshot.quota.status === 'REAUTH_REQUIRED'
    ) {
      this.statusBarItem.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.warningBackground'
      );
    } else {
      this.statusBarItem.backgroundColor = undefined;
    }

    this.statusBarItem.tooltip = this.buildMarkdownTooltip(snapshot);
  }

  public buildMarkdownTooltip(snapshot: HudTelemetrySnapshot): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = true;
    md.supportHtml = false;

    const sat = snapshot.saturation;
    const satBadge =
      sat.level === 'danger'
        ? '🔴 **위험 (즉시 /compact 권장)**'
        : sat.level === 'warning'
        ? '🟡 **주의 (컨텍스트 노이즈 증가)**'
        : '🟢 **정상 (클린)**';

    const runwayText =
      sat.estimatedRunwaySteps !== null ? `~${sat.estimatedRunwaySteps}스텝` : '측정 중';
    const hitStr =
      snapshot.cacheHitRatePct !== null ? `${snapshot.cacheHitRatePct.toFixed(1)}%` : 'N/A';

    md.appendMarkdown(`### ⚡ Antigravity Live Token HUD\n\n`);
    if (snapshot.remoteContext?.isRemote) {
      const hostLabel = snapshot.remoteContext.hostLabel || snapshot.remoteContext.remoteName || 'Remote';
      md.appendMarkdown(
        `🌐 **원격 환경:** \`${hostLabel}\` (\`${snapshot.remoteContext.platform}/${snapshot.remoteContext.arch}\`)\n\n`
      );
    }
    md.appendMarkdown(
      `**건강도:** ${satBadge} &nbsp;|&nbsp; **모델:** \`${sat.modelDisplayName}\` (\`${formatTokenCompact(
        sat.modelMaxTokens
      )}\`)\n\n`
    );
    md.appendMarkdown(`> 📐 **산출 근거:** \`${sat.rationale}\`\n\n`);

    md.appendMarkdown(
      `| 핵심 지표 | 현재 수치 | 설명 |\n` +
        `| :--- | :--- | :--- |\n` +
        `| **Active Context** | **\`${formatTokenCompact(snapshot.activeContextTokens)} / ${formatTokenCompact(
          sat.modelMaxTokens
        )}\`** (\`${sat.contextUsagePct}%\`) | 현재 활성 컨텍스트 / 모델 한도 |\n` +
        `| **Context Runway** | **\`${runwayText}\`** | 위험선(${formatTokenCompact(
          sat.dangerThresholdTokens
        )})까지 예상 잔여 스텝 |\n` +
        `| **실효 소모 (New+Out)** | **\`${formatTokenCompact(
          snapshot.effectiveTokens
        )}\`** (캐시 적중 \`${hitStr}\`) | 미캐시 입력 + 출력 누적 |\n`
    );

    if (snapshot.agentTree.totalSubagentCount > 0) {
      md.appendMarkdown(
        `| **메인 vs 서브 비율** | **\`메인 ${snapshot.agentTree.mainSharePct}% · 서브 ${snapshot.agentTree.subagentSharePct}%\`** | 활성 서브 \`${snapshot.agentTree.activeSubagentCount}\` / 전체 \`${snapshot.agentTree.totalSubagentCount}\` |\n`
      );
    }
    md.appendMarkdown(`\n`);

    if (sat.reasons.length > 0) {
      md.appendMarkdown(`#### ⚠️ 컨텍스트 경고 & 망각/루프 감지기\n`);
      for (const reason of sat.reasons) {
        md.appendMarkdown(`- ${reason}\n`);
      }
      md.appendMarkdown(`\n`);
    }

    // Quota table (5h + 7d per group) with live recomputed countdowns
    md.appendMarkdown(`#### 🔋 잔여 쿼터 (5시간 / 주간 7일)\n\n`);
    if (snapshot.quota.available && snapshot.quota.groups.length > 0) {
      const nowMs = Date.now();
      md.appendMarkdown(`| 모델군 | 5시간 | 주간(7일) | 상태 |\n| :--- | :--- | :--- | :--- |\n`);
      for (const grp of snapshot.quota.groups.slice(0, 5)) {
        const s5 = grp.bucket5h
          ? `**${formatQuotaDisplayPct(grp.bucket5h.remainingPct)}%** (${formatResetCountdown(
              grp.bucket5h.resetAt,
              nowMs,
              grp.bucket5h.isUnusedFull
            )})`
          : '-';
        const s7 = grp.bucket7d
          ? `**${formatQuotaDisplayPct(grp.bucket7d.remainingPct)}%** (${formatResetCountdown(
              grp.bucket7d.resetAt,
              nowMs,
              grp.bucket7d.isUnusedFull
            )})`
          : '-';
        const is5hExhausted = grp.bucket5h ? isQuotaExhausted(grp.bucket5h.remainingPct) : false;
        const is7dExhausted = grp.bucket7d ? isQuotaExhausted(grp.bucket7d.remainingPct) : false;
        const isGrpExhausted = is5hExhausted || is7dExhausted;
        const note = isGrpExhausted
          ? grp.isWeeklyBottleneck
            ? '🔴 완전 소진 (주간 병목)'
            : '🔴 완전 소진'
          : grp.isWeeklyBottleneck
          ? '🔴 주간 병목'
          : '정상';
        md.appendMarkdown(`| **${grp.groupName}** | ${s5} | ${s7} | ${note} |\n`);
      }
      if (snapshot.quota.credits && snapshot.quota.credits.remainingCredits > 0) {
        const consumingTag = snapshot.quota.credits.isActivelyConsuming
          ? ' · **✨ 크레딧 사용 중**'
          : '';
        md.appendMarkdown(
          `\n✨ **잔여 AI 크레딧:** \`${snapshot.quota.credits.remainingCredits.toLocaleString()}\`${consumingTag}\n`
        );
      }
      if (snapshot.quota.stale) {
        md.appendMarkdown(`\n*⚠️ 일시 조회 실패로 직전 정상 스냅샷을 유지 중입니다 (${snapshot.quota.errorMessage ?? ''})*\n`);
      }
      md.appendMarkdown(`\n`);
    } else {
      md.appendMarkdown(`- \`Quota: N/A\` (${snapshot.quota.sourceStatus})\n\n`);
    }

    // Category Breakdown
    const cats: CategoryTokenBreakdown = snapshot.categories;
    const toolIoTokens = cats.TOOL_CALL + cats.TOOL_RESULT;
    const totalCatTokens = Math.max(
      1,
      cats.THOUGHT + toolIoTokens + cats.USER_PROMPT + cats.ASSISTANT_OUTPUT + cats.SYSTEM_MESSAGE
    );
    const rows: Array<{ label: string; tokens: number }> = [
      { label: '🧠 사고과정 (Thought)', tokens: cats.THOUGHT },
      { label: '🛠️ 도구 I/O', tokens: toolIoTokens },
      { label: '💬 프롬프트', tokens: cats.USER_PROMPT },
      { label: '✨ 응답 (Output)', tokens: cats.ASSISTANT_OUTPUT },
      { label: '⚙️ 시스템/위임', tokens: cats.SYSTEM_MESSAGE },
    ];
    md.appendMarkdown(`#### 📊 카테고리별 점유율\n\n`);
    md.appendMarkdown(`| 카테고리 | 바 | 비율 | 토큰 |\n| :--- | :--- | :--- | :--- |\n`);
    for (const r of rows) {
      if (r.tokens <= 0 && r.label.includes('시스템')) {
        continue;
      }
      const ratio = r.tokens / totalCatTokens;
      md.appendMarkdown(
        `| ${r.label} | \`${buildUnicodeProgressBar(ratio, 8)}\` | \`${(ratio * 100).toFixed(
          1
        )}%\` | \`${formatTokenCompact(r.tokens)}\` |\n`
      );
    }
    md.appendMarkdown(`\n---\n`);

    const updatedTime = snapshot.lastUpdatedIso
      ? new Date(snapshot.lastUpdatedIso).toLocaleTimeString()
      : 'N/A';
    md.appendMarkdown(
      `🕒 \`${updatedTime}\` &nbsp;·&nbsp; ` +
        `[사이드바 열기](command:antigravityHud.openStreamView) &nbsp;·&nbsp; ` +
        `[쿼터 새로고침](command:antigravityHud.refreshQuota) &nbsp;·&nbsp; ` +
        `[내보내기](command:antigravityHud.exportTelemetry) &nbsp;·&nbsp; ` +
        `[CLI 상태줄](command:antigravityHud.generateCliStatusline)\n`
    );

    return md;
  }

  public dispose(): void {
    this.statusBarItem.dispose();
  }
}
