import * as vscode from 'vscode';
import * as crypto from 'crypto';
import {
  HudTelemetrySnapshot,
  ProjectStatsMetric,
  ProjectStatsPeriod,
} from '../telemetry/types';

export interface StreamProviderMessageHandlers {
  onSelectAgentSession?: (sessionId: string) => void;
  onSelectConversation?: (sessionId: string) => void;
  onToggleConversationPin?: () => void;
  onReturnToRoot?: () => void;
  onProjectStatsFilterChange?: (options: {
    period?: ProjectStatsPeriod;
    metric?: ProjectStatsMetric;
    lockToCurrentProject?: boolean;
    forceRescan?: boolean;
  }) => void;
}

/**
 * Companion Live HUD Sidebar (`ThoughtTokenStreamProvider.ts`).
 * Features:
 *  - Pinned top core: Quota 5h/7d SVG Donuts + AI Credits + 4-Layer Context Health + 1-Line Live Subagent Strip
 *  - Bottom 3 Tabs: 활동 요약 (타임라인 요약 ↔ 소비 랭킹) | 에이전트 트리 | 프로젝트별 통계
 *  - Viewport flex layout (zero double scrollbars), 100% VS Code theme tokens, strict CSP inline SVG
 *  - Incremental DOM updates preserving tabs/filters/expanded cards/scroll + onDidChangeVisibility sync
 */
export class ThoughtTokenStreamProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'antigravityHud.streamView';

  private view?: vscode.WebviewView;
  private latestSnapshot: HudTelemetrySnapshot | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handlers: StreamProviderMessageHandlers = {}
  ) {}

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible && this.latestSnapshot) {
        this.postSnapshot(this.latestSnapshot);
      }
    });

    webviewView.webview.onDidReceiveMessage(
      (msg: {
        type?: string;
        format?: string;
        sessionId?: string;
        period?: ProjectStatsPeriod;
        metric?: ProjectStatsMetric;
        lockToCurrentProject?: boolean;
        forceRescan?: boolean;
      }) => {
        if (!msg || typeof msg.type !== 'string') {
          return;
        }
        switch (msg.type) {
          case 'ready':
            if (this.latestSnapshot) {
              this.postSnapshot(this.latestSnapshot);
            }
            break;
          case 'resetSession':
            void vscode.commands.executeCommand('antigravityHud.resetSessionTokens');
            break;
          case 'exportTelemetry':
            void vscode.commands.executeCommand('antigravityHud.exportTelemetry', msg.format);
            break;
          case 'refreshQuota':
            void vscode.commands.executeCommand('antigravityHud.refreshQuota');
            break;
          case 'generateCli':
            void vscode.commands.executeCommand('antigravityHud.generateCliStatusline');
            break;
          case 'openDiagnosticsLog':
            void vscode.commands.executeCommand('antigravityHud.openDiagnosticsLog');
            break;
          case 'selectAgent':
            if (typeof msg.sessionId === 'string') {
              this.handlers.onSelectAgentSession?.(msg.sessionId);
            }
            break;
          case 'selectConversation':
            if (typeof msg.sessionId === 'string') {
              this.handlers.onSelectConversation?.(msg.sessionId);
            }
            break;
          case 'toggleConversationPin':
            this.handlers.onToggleConversationPin?.();
            break;
          case 'returnToRoot':
            this.handlers.onReturnToRoot?.();
            break;
          case 'projectFilter':
            this.handlers.onProjectStatsFilterChange?.({
              period: msg.period,
              metric: msg.metric,
              lockToCurrentProject: msg.lockToCurrentProject,
              forceRescan: msg.forceRescan,
            });
            break;
        }
      }
    );
  }

  public update(snapshot: HudTelemetrySnapshot): void {
    this.latestSnapshot = snapshot;
    this.postSnapshot(snapshot);
  }

  private postSnapshot(snapshot: HudTelemetrySnapshot): void {
    if (this.view && this.view.visible) {
      void this.view.webview.postMessage({
        type: 'telemetryUpdate',
        snapshot,
      });
    }
  }

  public getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const cspSource = webview.cspSource;

    return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>Antigravity Token HUD</title>
  <style>
    :root {
      --bg-app: var(--vscode-sideBar-background);
      --bg-card: var(--vscode-editor-background, rgba(128, 128, 128, 0.08));
      --bg-subtle: rgba(128, 128, 128, 0.09);
      --bg-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.16));
      --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.24));
      --fg: var(--vscode-foreground);
      --fg-muted: var(--vscode-descriptionForeground, var(--vscode-foreground));
      --c-ok: var(--vscode-charts-green, #2ea043);
      --c-warn: var(--vscode-charts-yellow, #d29922);
      --c-danger: var(--vscode-charts-red, #f85149);
      --c-info: var(--vscode-charts-blue, #388bfd);
      --c-purple: var(--vscode-charts-purple, #a371f7);
      --c-accent: var(--vscode-focusBorder, #388bfd);
      --badge-ok-bg: rgba(46, 160, 67, 0.15);
      --badge-warn-bg: rgba(210, 153, 34, 0.17);
      --badge-danger-bg: rgba(248, 81, 73, 0.18);
      --badge-info-bg: rgba(56, 139, 253, 0.16);
    }
    body.vscode-light {
      --bg-card: var(--vscode-editor-background, #ffffff);
      --bg-subtle: rgba(0, 0, 0, 0.045);
      --c-ok: var(--vscode-charts-green, #1a7f37);
      --c-warn: var(--vscode-charts-yellow, #9a6700);
      --c-danger: var(--vscode-charts-red, #cf222e);
      --c-info: var(--vscode-charts-blue, #0969da);
      --c-purple: var(--vscode-charts-purple, #8250df);
      --badge-ok-bg: rgba(26, 127, 55, 0.12);
      --badge-warn-bg: rgba(154, 103, 0, 0.13);
      --badge-danger-bg: rgba(207, 34, 46, 0.13);
      --badge-info-bg: rgba(9, 105, 218, 0.11);
    }
    body.vscode-high-contrast {
      --border: var(--vscode-contrastBorder, #6fc3df);
    }
    * { box-sizing: border-box; }
    html, body {
      height: 100vh;
      width: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
      font-size: 12px;
      color: var(--fg);
      background: var(--bg-app);
      display: flex;
      flex-direction: column;
    }

    /* Pinned Top Core */
    .pinned-top {
      flex-shrink: 0;
      padding: 7px 10px 4px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      border-bottom: 1px solid var(--border);
    }
    .header-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--c-ok);
      flex-shrink: 0;
    }
    .pulse-dot.running {
      background: var(--c-info);
      box-shadow: 0 0 7px var(--c-info);
      animation: pulseAnim 1.1s infinite ease-in-out;
    }
    @keyframes pulseAnim {
      0%, 100% { transform: scale(0.88); opacity: 0.72; }
      50% { transform: scale(1.25); opacity: 1; }
    }
    .header-title {
      font-weight: 700;
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .remote-badge {
      flex-shrink: 0;
      font-size: 9.5px;
      padding: 1px 5px;
      max-width: 112px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .header-actions {
      position: relative;
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .more-menu {
      display: none;
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      z-index: 50;
      min-width: 172px;
      background: var(--vscode-menu-background, var(--bg-card));
      color: var(--vscode-menu-foreground, var(--fg));
      border: 1px solid var(--vscode-menu-border, var(--border));
      border-radius: 6px;
      padding: 4px;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
      flex-direction: column;
      gap: 2px;
    }
    .more-menu.open { display: flex; }
    .more-menu-item {
      background: transparent;
      color: inherit;
      border: none;
      border-radius: 4px;
      padding: 5px 8px;
      text-align: left;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .more-menu-item:hover {
      background: var(--vscode-menu-selectionBackground, var(--bg-hover));
      color: var(--vscode-menu-selectionForeground, var(--fg));
    }
    button.icon-btn {
      background: var(--vscode-button-secondaryBackground, var(--bg-subtle));
      color: var(--vscode-button-secondaryForeground, var(--fg));
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
      line-height: 1.4;
    }
    button.icon-btn:hover {
      background: var(--vscode-button-secondaryHoverBackground, var(--bg-hover));
    }

    /* Cards */
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
    }
    .card.bottleneck {
      border-color: var(--c-danger);
      box-shadow: inset 0 0 0 1px rgba(248, 81, 73, 0.25);
    }

    /* Quota Card */
    .quota-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      margin-bottom: 5px;
    }
    .quota-title-wrap {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .quota-group-name {
      font-weight: 700;
      font-size: 11.5px;
    }
    .pill {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .pill.ok { background: var(--badge-ok-bg); color: var(--c-ok); }
    .pill.warn { background: var(--badge-warn-bg); color: var(--c-warn); }
    .pill.danger { background: var(--badge-danger-bg); color: var(--c-danger); }
    .pill.info { background: var(--badge-info-bg); color: var(--c-info); }
    .pill.muted { background: var(--bg-subtle); color: var(--fg-muted); }

    .donuts-row {
      display: flex;
      align-items: center;
      justify-content: space-around;
      gap: 8px;
    }
    .donut-box {
      display: flex;
      align-items: center;
      gap: 7px;
      flex: 1;
      padding: 3px 5px;
      border-radius: 5px;
      background: var(--bg-subtle);
      border: 1px solid transparent;
    }
    .donut-box.highlight-danger {
      border-color: var(--c-danger);
      background: var(--badge-danger-bg);
    }
    .donut-svg {
      width: 42px;
      height: 42px;
      flex-shrink: 0;
    }
    .donut-meta {
      min-width: 0;
      flex: 1;
    }
    .donut-win {
      font-size: 10px;
      font-weight: 700;
      color: var(--fg-muted);
    }
    .donut-cd {
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .donut-exhausted {
      font-size: 9.5px;
      font-weight: 700;
      color: var(--c-danger);
      margin-top: 1px;
    }
    .secondary-groups {
      margin-top: 5px;
      padding-top: 4px;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 10px;
      color: var(--fg-muted);
    }
    .sec-grp-item {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      font-variant-numeric: tabular-nums;
    }
    .quota-fallback {
      font-size: 11px;
      color: var(--fg-muted);
      padding: 4px 2px;
    }

    /* Context Health Card */
    .ctx-convo-row {
      display: flex;
      align-items: center;
      gap: 5px;
      margin-bottom: 5px;
      padding-bottom: 5px;
      border-bottom: 1px dashed var(--border);
    }
    .ctx-convo-select {
      flex: 1;
      min-width: 0;
      background: var(--vscode-dropdown-background, var(--bg-subtle));
      color: var(--vscode-dropdown-foreground, var(--fg));
      border: 1px solid var(--vscode-dropdown-border, var(--border));
      border-radius: 4px;
      padding: 2px 5px;
      font-size: 10.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      outline: none;
      text-overflow: ellipsis;
    }
    .ctx-convo-select:focus {
      border-color: var(--c-accent);
    }
    .ctx-source-tag {
      flex-shrink: 0;
      font-size: 9.5px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg-subtle);
      color: var(--fg-muted);
      white-space: nowrap;
      cursor: pointer;
      font-family: inherit;
    }
    .ctx-source-tag:hover {
      background: var(--bg-hover);
      color: var(--fg);
    }
    .ctx-source-tag.live {
      background: var(--badge-ok-bg);
      color: var(--c-ok);
      border-color: rgba(46, 160, 67, 0.35);
    }
    .ctx-source-tag.manual {
      background: var(--badge-info-bg);
      color: var(--c-info);
      border-color: rgba(56, 139, 253, 0.45);
    }
    .ctx-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      margin-bottom: 4px;
    }
    .ctx-model-wrap {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
    }
    .ctx-model {
      font-weight: 700;
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ctx-val {
      font-size: 11.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .gauge-track {
      position: relative;
      width: 100%;
      height: 7px;
      background: var(--bg-subtle);
      border-radius: 999px;
      overflow: visible;
      margin-bottom: 6px;
    }
    .gauge-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: var(--c-ok);
      transition: width 0.25s ease;
    }
    .gauge-fill.warning { background: var(--c-warn); }
    .gauge-fill.danger { background: var(--c-danger); }
    .gauge-tick {
      position: absolute;
      top: -2px;
      width: 2px;
      height: 11px;
      border-radius: 1px;
      opacity: 0.75;
      pointer-events: none;
    }
    .gauge-tick.warn { background: var(--c-warn); }
    .gauge-tick.danger { background: var(--c-danger); }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 5px;
    }
    .kpi-cell {
      background: var(--bg-subtle);
      border-radius: 4px;
      padding: 3px 5px;
      text-align: center;
    }
    .kpi-label {
      font-size: 9.5px;
      color: var(--fg-muted);
    }
    .kpi-val {
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ctx-rationale {
      margin-top: 4px;
      font-size: 9.5px;
      color: var(--fg-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .rot-banner {
      display: none;
      margin-top: 5px;
      padding: 4px 6px;
      border-radius: 4px;
      font-size: 10.5px;
      font-weight: 600;
      background: var(--badge-warn-bg);
      color: var(--c-warn);
      border: 1px solid var(--c-warn);
    }
    .rot-banner.danger {
      background: var(--badge-danger-bg);
      color: var(--c-danger);
      border-color: var(--c-danger);
    }

    /* Live Subagent Strip & Return-to-Root Bar */
    .sub-strip-wrap {
      display: none;
      flex-direction: column;
      gap: 4px;
    }
    .return-root-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 7px;
      border-radius: 5px;
      background: var(--badge-info-bg);
      border: 1px solid var(--c-info);
      font-size: 11px;
      font-weight: 600;
    }
    .return-root-btn {
      background: var(--c-info);
      color: #ffffff;
      border: none;
      border-radius: 4px;
      padding: 2px 7px;
      font-size: 10.5px;
      font-weight: 700;
      cursor: pointer;
    }
    .sub-strip {
      display: flex;
      flex-direction: column;
      gap: 5px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
    }
    .sub-strip-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 10.5px;
    }
    .sub-strip-link {
      background: transparent;
      color: var(--c-info);
      border: none;
      padding: 0;
      font-size: 10.5px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
    }
    .sub-strip-link:hover { text-decoration: underline; }
    .sub-strip-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .ratio-pill {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .sub-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      color: var(--fg);
      font-size: 10.5px;
      cursor: pointer;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .sub-chip:hover { border-color: var(--c-info); }
    .sub-chip.active {
      border-color: var(--c-info);
      background: var(--badge-info-bg);
      font-weight: 700;
    }

    /* Bottom Tabs Navigation */
    .tab-nav {
      flex-shrink: 0;
      display: flex;
      gap: 2px;
      padding: 4px 10px 0;
      border-bottom: 1px solid var(--border);
      background: var(--bg-app);
    }
    .tab-btn {
      flex: 1;
      background: transparent;
      color: var(--fg-muted);
      border: none;
      border-bottom: 2px solid transparent;
      padding: 5px 4px 6px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      text-align: center;
    }
    .tab-btn:hover { color: var(--fg); }
    .tab-btn.active {
      color: var(--fg);
      border-bottom-color: var(--c-accent);
      font-weight: 700;
    }

    /* Single Scrollable Tab Body */
    .tab-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 8px 10px 16px;
    }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }

    /* Activity Tab */
    .chip-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-bottom: 6px;
    }
    .filter-chip {
      background: var(--bg-card);
      color: var(--fg-muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 7px;
      font-size: 10px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .filter-chip.active {
      background: var(--badge-info-bg);
      color: var(--c-info);
      border-color: var(--c-info);
    }
    .top3-banner {
      display: none;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 5px 7px;
      margin-bottom: 6px;
      cursor: pointer;
    }
    .top3-title {
      font-size: 10px;
      font-weight: 700;
      color: var(--fg-muted);
      margin-bottom: 3px;
    }
    .top3-items {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
    }
    .top3-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      background: var(--bg-subtle);
      padding: 3px 6px;
      border-radius: 4px;
    }
    .top3-row-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .top3-row-val {
      flex-shrink: 0;
      font-weight: 700;
      color: var(--fg);
    }

    .sub-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 6px;
    }
    .seg-group {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 5px;
      overflow: hidden;
      background: var(--bg-card);
    }
    .seg-btn {
      background: transparent;
      color: var(--fg-muted);
      border: none;
      padding: 3px 8px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .seg-btn.active {
      background: var(--badge-info-bg);
      color: var(--c-info);
      font-weight: 700;
    }

    /* Turn Story Cards — 1 User Request = 1 Self-Contained Story Card */
    .step-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .turn-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 9px 10px;
      cursor: pointer;
      transition: border-color 0.15s ease;
    }
    .turn-card:hover {
      border-color: var(--c-accent);
    }
    .turn-card.is-live {
      border-color: var(--c-info);
      box-shadow: inset 0 0 0 1px rgba(56, 139, 253, 0.2);
    }
    .turn-card.has-error {
      border-color: var(--c-danger);
    }
    .turn-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 5px;
      font-size: 10.5px;
    }
    .turn-head-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .turn-num {
      font-weight: 800;
      font-size: 10.5px;
      color: var(--c-info);
      background: var(--badge-info-bg);
      padding: 1px 6px;
      border-radius: 4px;
      flex-shrink: 0;
    }
    .turn-card.is-phase .turn-num {
      color: var(--c-purple);
      background: rgba(163, 113, 247, 0.15);
    }
    .turn-time {
      color: var(--fg-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .turn-head-right {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }
    .turn-ctx-after {
      font-size: 10px;
      color: var(--fg-muted);
    }
    .tok-badge {
      font-size: 10.5px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--bg-subtle);
      color: var(--fg);
    }
    .tok-badge.medium { background: var(--badge-warn-bg); color: var(--c-warn); }
    .tok-badge.spike { background: var(--badge-danger-bg); color: var(--c-danger); }
    .turn-chevron {
      font-size: 10px;
      color: var(--fg-muted);
      transition: transform 0.15s ease;
    }
    .turn-card.expanded .turn-chevron {
      transform: rotate(90deg);
    }
    .turn-title {
      font-size: 12px;
      font-weight: 700;
      line-height: 1.42;
      color: var(--fg);
      margin-bottom: 6px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: keep-all;
      overflow-wrap: anywhere;
    }
    .turn-stack-bar {
      display: flex;
      width: 100%;
      height: 5px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--bg-subtle);
      margin-bottom: 6px;
      gap: 1px;
    }
    .ts-seg-read { background: var(--c-info); }
    .ts-seg-edit { background: var(--c-ok); }
    .ts-seg-cmd { background: var(--c-warn); }
    .ts-seg-think { background: var(--c-purple); }
    .ts-seg-other { background: var(--fg-muted); opacity: 0.55; }
    .turn-flow {
      font-size: 11px;
      line-height: 1.4;
      color: var(--fg-muted);
      word-break: keep-all;
      overflow-wrap: anywhere;
    }
    .turn-flow .err-text {
      color: var(--c-danger);
      font-weight: 700;
    }
    .turn-steps-wrap {
      display: none;
      margin-top: 8px;
      padding-top: 7px;
      border-top: 1px dashed var(--border);
      flex-direction: column;
      gap: 5px;
    }
    .turn-card.expanded .turn-steps-wrap {
      display: flex;
    }
    .inner-step {
      background: var(--bg-subtle);
      border-radius: 5px;
      padding: 5px 7px;
      cursor: pointer;
    }
    .inner-step:hover {
      background: var(--bg-hover);
    }
    .inner-step-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      line-height: 1.38;
    }
    .inner-step-title {
      flex: 1;
      min-width: 0;
      word-break: keep-all;
      overflow-wrap: anywhere;
    }
    .inner-step-tok {
      flex-shrink: 0;
      font-size: 10.5px;
      font-weight: 700;
      color: var(--fg-muted);
      font-variant-numeric: tabular-nums;
    }
    .inner-step-tok.spike { color: var(--c-danger); }
    .step-raw {
      display: none;
      margin-top: 5px;
      padding-top: 5px;
      border-top: 1px dashed var(--border);
      font-size: 10.5px;
      line-height: 1.45;
      color: var(--fg-muted);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 200px;
      overflow-y: auto;
    }
    .inner-step.expanded .step-raw { display: block; }

    /* Ranking Table */
    .rank-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .rank-item {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 5px 7px;
    }
    .rank-head {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      margin-bottom: 3px;
    }
    .rank-name {
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .rank-val {
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .bar-track {
      width: 100%;
      height: 5px;
      background: var(--bg-subtle);
      border-radius: 999px;
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      background: var(--c-info);
      border-radius: 999px;
    }
    .bar-fill.file { background: var(--c-ok); }
    .bar-fill.thought { background: var(--c-purple); }
    .bar-fill.tool { background: var(--c-warn); }

    /* Agent Tree Tab */
    .ratio-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      margin-bottom: 8px;
    }
    .ratio-labels {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 700;
      margin-bottom: 4px;
      font-variant-numeric: tabular-nums;
    }
    .ratio-bar {
      display: flex;
      height: 8px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--bg-subtle);
    }
    .ratio-main { background: var(--c-info); }
    .ratio-sub { background: var(--c-purple); }

    .tree-node {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 6px 8px;
      margin-bottom: 5px;
      cursor: pointer;
    }
    .tree-node:hover { border-color: var(--c-info); }
    .tree-node.focused {
      border-color: var(--c-info);
      background: var(--badge-info-bg);
    }
    .tree-node-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      margin-bottom: 3px;
    }
    .tree-node-name {
      font-weight: 700;
      font-size: 11.5px;
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .tree-node-meta {
      font-size: 10px;
      color: var(--fg-muted);
      display: flex;
      justify-content: space-between;
      gap: 6px;
      font-variant-numeric: tabular-nums;
    }

    /* Project Stats Tab */
    .proj-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 5px;
      margin-bottom: 8px;
    }
    .lock-btn {
      background: var(--bg-card);
      color: var(--fg-muted);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 3px 7px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .lock-btn.active {
      background: var(--badge-info-bg);
      color: var(--c-info);
      border-color: var(--c-info);
    }
    .proj-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      margin-bottom: 6px;
      cursor: pointer;
    }
    .proj-card.current-ws {
      border-color: var(--c-accent);
    }
    .proj-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      margin-bottom: 3px;
    }
    .proj-name {
      font-weight: 700;
      font-size: 11.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .proj-subrow {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 10px;
      color: var(--fg-muted);
      margin-top: 3px;
      font-variant-numeric: tabular-nums;
    }
    .proj-convos {
      display: none;
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px dashed var(--border);
      flex-direction: column;
      gap: 4px;
    }
    .proj-card.expanded .proj-convos { display: flex; }
    .convo-row {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      font-size: 10.5px;
      padding: 4px 6px;
      border-radius: 4px;
      background: var(--bg-subtle);
      cursor: pointer;
    }
    .convo-row:hover {
      background: var(--bg-hover);
      color: var(--c-info);
    }
    .convo-title {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
    }

    .empty-state {
      text-align: center;
      padding: 20px 10px;
      color: var(--fg-muted);
      font-size: 11px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <div class="pinned-top">
    <div class="header-bar">
      <div class="header-left">
        <span id="pulseDot" class="pulse-dot"></span>
        <span class="header-title">Antigravity Token HUD</span>
        <span id="remoteHostBadge" class="pill info remote-badge" style="display:none;"></span>
      </div>
      <div class="header-actions">
        <button id="btnRefreshQuota" class="icon-btn" title="쿼터 즉시 새로고침">↻</button>
        <button id="btnMoreMenu" class="icon-btn" title="도구 및 내보내기 메뉴">⋯</button>
        <div id="moreMenu" class="more-menu">
          <button id="btnOpenLogs" class="more-menu-item">📋 진단 로그 열기</button>
          <button id="btnExportJson" class="more-menu-item">📤 텔레메트리 JSON 내보내기</button>
          <button id="btnExportCsv" class="more-menu-item">📊 텔레메트리 CSV 내보내기</button>
          <button id="btnCli" class="more-menu-item">⌨️ CLI 상태줄 생성</button>
          <button id="btnResetSession" class="more-menu-item">🔄 세션 카운터 리셋</button>
        </div>
      </div>
    </div>

    <!-- Quota Donut Card -->
    <div id="quotaCard" class="card">
      <div class="quota-header">
        <div class="quota-title-wrap">
          <span id="quotaGroupName" class="quota-group-name">잔여 쿼터</span>
          <span id="quotaExhaustedBadge" class="pill danger" style="display:none;">🔴 완전 소진</span>
          <span id="quotaBottleneckBadge" class="pill danger" style="display:none;">⚠️ 주간 병목</span>
          <span id="quotaCreditsBadge" class="pill info" style="display:none;"></span>
          <span id="quotaStaleBadge" class="pill warn" style="display:none;"></span>
        </div>
      </div>
      <div id="quotaDonutsBody">
        <div class="quota-fallback">쿼터 조회 중...</div>
      </div>
      <div id="quotaSecondaryGroups" class="secondary-groups" style="display:none;"></div>
    </div>

    <!-- Context Health Card -->
    <div class="card">
      <div class="ctx-convo-row">
        <select id="ctxConvoSelect" class="ctx-convo-select" title="현재 컨텍스트 측정 중인 대화 (클릭하여 다른 대화로 즉시 전환 및 고정)">
          <option value="">💬 활성 대화 감지 중...</option>
        </select>
        <button id="ctxConvoSource" class="ctx-source-tag" title="클릭하여 현재 대화 고정 / 자동 추적 전환">⚡ 자동</button>
      </div>
      <div class="ctx-top">
        <div class="ctx-model-wrap">
          <span id="ctxModelName" class="ctx-model">Antigravity Model</span>
          <span id="ctxHealthPill" class="pill ok">정상</span>
          <span id="ctxCompactionBadge" class="pill info" style="display:none;">컴팩션</span>
        </div>
        <span id="ctxGaugeVal" class="ctx-val">0 / 1.00M (0%)</span>
      </div>
      <div class="gauge-track">
        <div id="ctxGaugeFill" class="gauge-fill"></div>
        <div id="ctxTickWarn" class="gauge-tick warn" style="left:25%;"></div>
        <div id="ctxTickDanger" class="gauge-tick danger" style="left:38%;"></div>
      </div>
      <div class="kpi-grid">
        <div class="kpi-cell">
          <div class="kpi-label">스텝 노이즈</div>
          <div id="kpiChurn" class="kpi-val">0스텝 · 클린</div>
        </div>
        <div class="kpi-cell">
          <div class="kpi-label">캐시 효율</div>
          <div id="kpiCache" class="kpi-val">N/A</div>
        </div>
        <div class="kpi-cell">
          <div class="kpi-label">예상 잔여</div>
          <div id="kpiRunway" class="kpi-val">측정 중</div>
        </div>
      </div>
      <div id="ctxRationale" class="ctx-rationale" title=""></div>
      <div id="rotBanner" class="rot-banner"></div>
    </div>

    <!-- 1-Line Live Subagent Strip -->
    <div id="subStripWrap" class="sub-strip-wrap">
      <div id="returnRootBar" class="return-root-bar">
        <span id="focusedSubLabel">⚡ 서브에이전트 상세 보기 중</span>
        <button id="btnReturnRoot" class="return-root-btn">← Root 복귀</button>
      </div>
      <div id="subStrip" class="sub-strip"></div>
    </div>
  </div>

  <!-- Bottom 3 Tabs -->
  <div class="tab-nav">
    <button class="tab-btn active" data-tab="activity">활동 요약</button>
    <button class="tab-btn" data-tab="tree">에이전트 트리</button>
    <button class="tab-btn" data-tab="projects">프로젝트별 통계</button>
  </div>

  <div id="tabBody" class="tab-body">
    <!-- Tab 1: Activity Summary -->
    <div id="pane-activity" class="tab-pane active">
      <div id="activityChipBar" class="chip-bar"></div>
      <div id="top3Banner" class="top3-banner" title="클릭하여 소비 랭킹 보기">
        <div class="top3-title">🔥 컨텍스트 소비 TOP 3</div>
        <div id="top3Items" class="top3-items"></div>
      </div>
      <div class="sub-toggle-row">
        <div class="seg-group">
          <button id="btnModeTimeline" class="seg-btn active">타임라인 요약</button>
          <button id="btnModeRanking" class="seg-btn">소비 랭킹</button>
        </div>
        <span id="activityCountLabel" style="font-size:10px;color:var(--fg-muted);">0 steps</span>
      </div>
      <div id="activityTimelineWrap" class="step-list"></div>
      <div id="activityRankingWrap" class="rank-list" style="display:none;"></div>
    </div>

    <!-- Tab 2: Agent Tree -->
    <div id="pane-tree" class="tab-pane">
      <div id="treeRatioCard" class="ratio-card"></div>
      <div id="agentTreeList"></div>
    </div>

    <!-- Tab 3: Project Stats -->
    <div id="pane-projects" class="tab-pane">
      <div class="proj-controls">
        <div class="seg-group">
          <button class="seg-btn" data-period="today">오늘</button>
          <button class="seg-btn" data-period="7d">7일</button>
          <button class="seg-btn active" data-period="all">전체</button>
        </div>
        <div class="seg-group">
          <button class="seg-btn active" data-metric="effective">실효 소모</button>
          <button class="seg-btn" data-metric="total_with_cache">캐시 포함</button>
        </div>
        <button id="btnLockProject" class="lock-btn">🔒 현재 프로젝트만</button>
        <button id="btnRescanProjects" class="icon-btn" title="프로젝트 통계 다시 스캔">↻</button>
      </div>
      <div id="projectStatsList"></div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    // Preserved UI state across incremental snapshot updates
    let latestSnap = null;
    let activeTab = 'activity';
    let activityMode = 'timeline'; // 'timeline' | 'ranking'
    let activeChip = 'all'; // 'all' | 'read' | 'edit' | 'command' | 'thought' | 'system'
    let lastFocusedSessionId = '';
    const expandedCardIds = new Set();
    const expandedInnerIds = new Set();
    const expandedProjectKeys = new Set();

    // Render fingerprints so unchanged periodic polls NEVER destroy DOM / scroll / selection
    let lastQuotaSig = '';
    let lastConvoSelectSig = '';
    let lastSubStripSig = '';
    let lastActivityTimelineSig = '';
    let lastActivityRankingSig = '';
    let lastAgentTreeSig = '';
    let lastProjectsSig = '';

    // Wire static controls
    const moreMenuEl = document.getElementById('moreMenu');
    const closeMoreMenu = () => {
      if (moreMenuEl) moreMenuEl.classList.remove('open');
    };
    document.getElementById('btnRefreshQuota').addEventListener('click', () => {
      vscode.postMessage({ type: 'refreshQuota' });
    });
    document.getElementById('btnMoreMenu').addEventListener('click', (evt) => {
      if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
      if (moreMenuEl) moreMenuEl.classList.toggle('open');
    });
    document.getElementById('btnOpenLogs').addEventListener('click', () => {
      closeMoreMenu();
      vscode.postMessage({ type: 'openDiagnosticsLog' });
    });
    document.getElementById('btnExportJson').addEventListener('click', () => {
      closeMoreMenu();
      vscode.postMessage({ type: 'exportTelemetry', format: 'json' });
    });
    document.getElementById('btnExportCsv').addEventListener('click', () => {
      closeMoreMenu();
      vscode.postMessage({ type: 'exportTelemetry', format: 'csv' });
    });
    document.getElementById('btnCli').addEventListener('click', () => {
      closeMoreMenu();
      vscode.postMessage({ type: 'generateCli' });
    });
    document.getElementById('btnResetSession').addEventListener('click', () => {
      closeMoreMenu();
      vscode.postMessage({ type: 'resetSession' });
    });
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', () => closeMoreMenu());
    }
    document.getElementById('btnReturnRoot').addEventListener('click', () => {
      vscode.postMessage({ type: 'returnToRoot' });
    });
    document.getElementById('ctxConvoSelect').addEventListener('change', (evt) => {
      const selEl = evt && evt.target ? evt.target : document.getElementById('ctxConvoSelect');
      const nextSid = selEl && typeof selEl.value === 'string' ? selEl.value : '';
      if (nextSid) {
        vscode.postMessage({ type: 'selectConversation', sessionId: nextSid });
      }
    });
    document.getElementById('ctxConvoSource').addEventListener('click', () => {
      vscode.postMessage({ type: 'toggleConversationPin' });
    });
    document.getElementById('top3Banner').addEventListener('click', () => {
      activityMode = 'ranking';
      syncActivityModeButtons();
      if (latestSnap) renderActivityTab(latestSnap);
    });
    document.getElementById('btnModeTimeline').addEventListener('click', () => {
      activityMode = 'timeline';
      syncActivityModeButtons();
      if (latestSnap) renderActivityTab(latestSnap);
    });
    document.getElementById('btnModeRanking').addEventListener('click', () => {
      activityMode = 'ranking';
      syncActivityModeButtons();
      if (latestSnap) renderActivityTab(latestSnap);
    });

    function switchTab(nextTab) {
      activeTab = nextTab || 'activity';
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === activeTab));
      document.querySelectorAll('.tab-pane').forEach((p) => {
        p.classList.toggle('active', p.id === 'pane-' + activeTab);
      });
      if (latestSnap) {
        if (activeTab === 'activity') renderActivityTab(latestSnap);
        else if (activeTab === 'tree') renderAgentTreeTab(latestSnap);
        else if (activeTab === 'projects') renderProjectsTab(latestSnap);
      }
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchTab(btn.getAttribute('data-tab') || 'activity');
      });
    });

    document.querySelectorAll('[data-period]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const period = btn.getAttribute('data-period');
        vscode.postMessage({ type: 'projectFilter', period });
      });
    });
    document.querySelectorAll('[data-metric]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const metric = btn.getAttribute('data-metric');
        vscode.postMessage({ type: 'projectFilter', metric });
      });
    });
    document.getElementById('btnLockProject').addEventListener('click', () => {
      const cur = latestSnap && latestSnap.projectStats ? latestSnap.projectStats.lockToCurrentProject : false;
      vscode.postMessage({ type: 'projectFilter', lockToCurrentProject: !cur });
    });
    document.getElementById('btnRescanProjects').addEventListener('click', () => {
      vscode.postMessage({ type: 'projectFilter', forceRescan: true });
    });

    function syncActivityModeButtons() {
      document.getElementById('btnModeTimeline').classList.toggle('active', activityMode === 'timeline');
      document.getElementById('btnModeRanking').classList.toggle('active', activityMode === 'ranking');
      document.getElementById('activityTimelineWrap').style.display = activityMode === 'timeline' ? 'flex' : 'none';
      document.getElementById('activityRankingWrap').style.display = activityMode === 'ranking' ? 'flex' : 'none';
    }

    function fmtCompact(n) {
      if (typeof n !== 'number' || Number.isNaN(n)) return '0';
      if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
      if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
      return String(Math.round(n));
    }

    function esc(str) {
      return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function fmtCountdownLive(resetIso, isUnused) {
      if (isUnused) return '사용 전';
      if (!resetIso) return 'N/A';
      const target = Date.parse(resetIso);
      if (Number.isNaN(target)) return 'N/A';
      const diff = target - Date.now();
      if (diff <= 0) return '곧 리셋';
      const totalSec = Math.floor(diff / 1000);
      const d = Math.floor(totalSec / 86400);
      const h = Math.floor((totalSec % 86400) / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      if (d > 0) return d + 'd ' + h + 'h';
      if (h > 0) return h + 'h ' + m + 'm';
      if (m > 0) return m + 'm ' + s + 's';
      return s + 's';
    }

    function isQuotaExhausted(pct) {
      return typeof pct === 'number' && Number.isFinite(pct) && pct <= 0.5;
    }

    function fmtQuotaPct(pct) {
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0.5) return 0;
      return Math.min(100, Math.round(pct));
    }

    function donutColor(pct) {
      if (pct <= 15) return 'var(--c-danger)';
      if (pct <= 40) return 'var(--c-warn)';
      return 'var(--c-ok)';
    }

    function buildDonutSvg(pct, winLabel, resetAt, isUnused, highlightDanger) {
      const clamped = fmtQuotaPct(pct);
      const exhausted = isQuotaExhausted(pct);
      const r = 16;
      const c = 2 * Math.PI * r;
      const offset = c * (1 - clamped / 100);
      const stroke = donutColor(clamped);
      const cd = fmtCountdownLive(resetAt, isUnused);
      const exhaustedHtml = exhausted ? '<div class="donut-exhausted">🔴 완전 소진</div>' : '';
      return '<div class="donut-box ' + (highlightDanger || exhausted ? 'highlight-danger' : '') + '">' +
        '<svg class="donut-svg" viewBox="0 0 42 42">' +
          '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="var(--border)" stroke-width="4.5" opacity="0.5"/>' +
          '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="' + stroke + '" stroke-width="4.5" stroke-linecap="round" ' +
            'stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '" transform="rotate(-90 21 21)"/>' +
          '<text x="21" y="24" text-anchor="middle" fill="var(--fg)" font-size="10.5" font-weight="700">' + clamped + '%</text>' +
        '</svg>' +
        '<div class="donut-meta">' +
          '<div class="donut-win">' + esc(winLabel) + '</div>' +
          '<div class="donut-cd" data-reset-at="' + esc(resetAt || '') + '" data-unused="' + (isUnused ? '1' : '0') + '">' + esc(cd) + '</div>' +
          exhaustedHtml +
        '</div>' +
      '</div>';
    }

    function renderQuotaCard(snap) {
      const q = snap.quota;
      const card = document.getElementById('quotaCard');
      const nameEl = document.getElementById('quotaGroupName');
      const exhaustedBadge = document.getElementById('quotaExhaustedBadge');
      const bnBadge = document.getElementById('quotaBottleneckBadge');
      const credBadge = document.getElementById('quotaCreditsBadge');
      const staleBadge = document.getElementById('quotaStaleBadge');
      const bodyEl = document.getElementById('quotaDonutsBody');
      const secEl = document.getElementById('quotaSecondaryGroups');

      const hasGroups = Boolean(q && q.available && Array.isArray(q.groups) && q.groups.length > 0);
      const primaryGrp = hasGroups
        ? (q.groups.find((g) => g.groupId === q.primaryGroupId) || q.groups[0])
        : null;

      const isBottleneck = Boolean(q && q.primaryIsWeeklyBottleneck);
      const isPrimaryExhausted = Boolean(
        q && q.available && (
          isQuotaExhausted(q.primaryRemainingPct) ||
          (primaryGrp && primaryGrp.bucket5h && isQuotaExhausted(primaryGrp.bucket5h.remainingPct)) ||
          (primaryGrp && primaryGrp.bucket7d && isQuotaExhausted(primaryGrp.bucket7d.remainingPct))
        )
      );
      card.classList.toggle('bottleneck', isBottleneck || isPrimaryExhausted);
      exhaustedBadge.style.display = isPrimaryExhausted ? 'inline-block' : 'none';
      bnBadge.style.display = isBottleneck ? 'inline-block' : 'none';

      if (q && q.credits && q.credits.remainingCredits > 0) {
        credBadge.style.display = 'inline-block';
        const isConsuming = Boolean(q.credits.isActivelyConsuming);
        credBadge.className = isConsuming ? 'pill warn' : 'pill info';
        credBadge.textContent = isConsuming
          ? '✨ 크레딧 사용 중 (' + q.credits.remainingCredits.toLocaleString() + ')'
          : '✨ 크레딧 ' + q.credits.remainingCredits.toLocaleString();
      } else {
        credBadge.style.display = 'none';
      }

      if (q && q.status === 'REAUTH_REQUIRED') {
        staleBadge.style.display = 'inline-block';
        staleBadge.textContent = '재인증 필요';
        staleBadge.title = q.errorMessage || q.sourceStatus || '';
      } else if (q && q.stale) {
        staleBadge.style.display = 'inline-block';
        staleBadge.textContent = '캐시 유지 중';
        staleBadge.title = q.errorMessage || q.sourceStatus || '';
      } else {
        staleBadge.style.display = 'none';
      }

      const quotaSig = JSON.stringify({
        avail: Boolean(q && q.available),
        st: q ? q.status : '',
        src: q ? q.sourceStatus : '',
        pg: q ? q.primaryGroupId : '',
        pl: q ? q.primaryLabel : '',
        pr: q ? q.primaryRemainingPct : null,
        bn: isBottleneck,
        ex: isPrimaryExhausted,
        grps: (q && Array.isArray(q.groups) ? q.groups : []).map((g) => [
          g.groupId,
          g.groupName,
          g.isWeeklyBottleneck,
          g.bucket5h ? [g.bucket5h.remainingPct, g.bucket5h.resetAt, g.bucket5h.isUnusedFull] : null,
          g.bucket7d ? [g.bucket7d.remainingPct, g.bucket7d.resetAt, g.bucket7d.isUnusedFull] : null,
        ]),
      });
      if (quotaSig === lastQuotaSig) {
        return;
      }
      lastQuotaSig = quotaSig;

      if (!hasGroups || !primaryGrp) {
        nameEl.textContent = '잔여 쿼터';
        bodyEl.innerHTML = '<div class="quota-fallback">' + esc((q && q.sourceStatus) || '쿼터 정보 없음 (↻ 새로고침)') + '</div>';
        secEl.style.display = 'none';
        return;
      }

      nameEl.textContent = primaryGrp.groupName || q.primaryLabel || 'Antigravity';

      let donutsHtml = '<div class="donuts-row">';
      if (primaryGrp.bucket5h) {
        donutsHtml += buildDonutSvg(
          primaryGrp.bucket5h.remainingPct,
          '5시간',
          primaryGrp.bucket5h.resetAt,
          primaryGrp.bucket5h.isUnusedFull,
          false
        );
      }
      if (primaryGrp.bucket7d) {
        donutsHtml += buildDonutSvg(
          primaryGrp.bucket7d.remainingPct,
          '주간(7일)',
          primaryGrp.bucket7d.resetAt,
          primaryGrp.bucket7d.isUnusedFull,
          primaryGrp.isWeeklyBottleneck
        );
      }
      if (!primaryGrp.bucket5h && !primaryGrp.bucket7d && q.primaryRemainingPct !== null) {
        const fallbackBucket = Array.isArray(q.buckets)
          ? q.buckets.find((b) => Array.isArray(primaryGrp.bucketIds) && primaryGrp.bucketIds.includes(b.bucketId)) || q.buckets[0]
          : null;
        donutsHtml += buildDonutSvg(
          q.primaryRemainingPct,
          '잔여',
          fallbackBucket ? fallbackBucket.resetAt : null,
          Boolean(q.primaryIsUnusedFull),
          false
        );
      }
      donutsHtml += '</div>';
      bodyEl.innerHTML = donutsHtml;

      const others = q.groups.filter((g) => g.groupId !== primaryGrp.groupId);
      if (others.length > 0) {
        secEl.style.display = 'flex';
        secEl.innerHTML = others.map((g) => {
          const parts = [];
          let grpExhausted = false;
          if (g.bucket5h) {
            if (isQuotaExhausted(g.bucket5h.remainingPct)) grpExhausted = true;
            parts.push('5h ' + fmtQuotaPct(g.bucket5h.remainingPct) + '%' + (g.bucket5h.isUnusedFull ? '(사용 전)' : ''));
          }
          if (g.bucket7d) {
            if (isQuotaExhausted(g.bucket7d.remainingPct)) grpExhausted = true;
            parts.push('7d ' + fmtQuotaPct(g.bucket7d.remainingPct) + '%' + (g.bucket7d.isUnusedFull ? '(사용 전)' : ''));
          }
          if (parts.length === 0 && Array.isArray(q.buckets) && Array.isArray(g.bucketIds)) {
            const anyB = q.buckets.find((b) => g.bucketIds.includes(b.bucketId));
            if (anyB) {
              if (isQuotaExhausted(anyB.remainingPct)) grpExhausted = true;
              parts.push(fmtQuotaPct(anyB.remainingPct) + '%' + (anyB.isUnusedFull ? '(사용 전)' : ''));
            }
          }
          const stateMark = grpExhausted ? ' 🔴 완전 소진' : (g.isWeeklyBottleneck ? ' ⚠️' : '');
          return '<span class="sec-grp-item"><b>' + esc(g.groupName) + '</b> ' + esc(parts.join(' · ')) + stateMark + '</span>';
        }).join('');
      } else {
        secEl.style.display = 'none';
      }
    }

    function renderContextCard(snap) {
      const sat = snap.saturation;
      const convoSel = document.getElementById('ctxConvoSelect');
      const convoSrc = document.getElementById('ctxConvoSource');
      const modelEl = document.getElementById('ctxModelName');

      // Render active conversation switcher without disturbing open dropdown unless list/root changed
      const recentList = Array.isArray(snap.recentConversations) ? snap.recentConversations : [];
      const convoSig = (snap.rootSessionId || '') + '|' + (snap.activeConversationTitle || '') + '|' + JSON.stringify(
        recentList.map((c) => [c.sessionId, c.title, c.projectName || '', c.activeContextTokens || 0, c.effectiveTokens || 0, Boolean(c.isRunning)])
      );
      if (convoSel && convoSig !== lastConvoSelectSig) {
        lastConvoSelectSig = convoSig;
        if (recentList.length === 0) {
          const fallbackTitle = snap.activeConversationTitle || (snap.rootSessionId ? '대화 ' + snap.rootSessionId.slice(0, 8) : '활성 대화 감지 중...');
          convoSel.innerHTML = '<option value="' + esc(snap.rootSessionId || '') + '">💬 ' + esc(fallbackTitle) + '</option>';
        } else {
          convoSel.innerHTML = recentList.map((c) => {
            const prefix = c.isRunning ? '⚡ ' : '💬 ';
            const proj = c.projectName ? '[' + c.projectName + '] ' : '';
            const tokHint = typeof c.activeContextTokens === 'number' && c.activeContextTokens > 0
              ? ' · ' + fmtCompact(c.activeContextTokens)
              : typeof c.effectiveTokens === 'number' && c.effectiveTokens > 0
              ? ' · ' + fmtCompact(c.effectiveTokens)
              : '';
            const cleanTitle = (c.title || ('대화 ' + c.sessionId.slice(0, 8))).slice(0, 38);
            const selectedAttr = c.sessionId === snap.rootSessionId ? ' selected' : '';
            return '<option value="' + esc(c.sessionId) + '"' + selectedAttr + '>' + esc(prefix + proj + cleanTitle + tokHint) + '</option>';
          }).join('');
          if (snap.rootSessionId) {
            convoSel.value = snap.rootSessionId;
          }
        }
      }
      if (convoSrc) {
        const src = snap.activeConversationSource || 'recent';
        const pinned = Boolean(snap.isConversationPinned);
        if (!snap.rootSessionId) {
          convoSrc.className = 'ctx-source-tag';
          convoSrc.textContent = '대기';
          convoSrc.title = '활성 대화가 아직 감지되지 않았습니다';
        } else if (pinned) {
          convoSrc.className = 'ctx-source-tag manual';
          convoSrc.textContent = '📌 고정';
          convoSrc.title = '이 대화에 고정됨 (다른 세션이 동시에 돌아도 절대 튀지 않음 · 클릭 시 자동 추적 복귀)';
        } else if (src === 'live') {
          convoSrc.className = 'ctx-source-tag live';
          convoSrc.textContent = '⚡ 자동';
          convoSrc.title = '메시지를 보낸 대화를 자동 추적 중 (동시 실행 시 핑퐁 방지 · 클릭 시 이 대화 고정)';
        } else if (src === 'saved') {
          convoSrc.className = 'ctx-source-tag';
          convoSrc.textContent = '↻ 복원';
          convoSrc.title = '이전 창 대화 복원됨 (다른 대화에 메시지 전송 시 자동 전환 · 클릭 시 고정)';
        } else {
          convoSrc.className = 'ctx-source-tag';
          convoSrc.textContent = '⚡ 자동';
          convoSrc.title = '가장 최근 대화 자동 감지됨 (클릭 시 이 대화 고정)';
        }
      }
      const pillEl = document.getElementById('ctxHealthPill');
      const compEl = document.getElementById('ctxCompactionBadge');
      const valEl = document.getElementById('ctxGaugeVal');
      const fillEl = document.getElementById('ctxGaugeFill');
      const tickWarn = document.getElementById('ctxTickWarn');
      const tickDanger = document.getElementById('ctxTickDanger');
      const kpiChurn = document.getElementById('kpiChurn');
      const kpiCache = document.getElementById('kpiCache');
      const kpiRunway = document.getElementById('kpiRunway');
      const rationaleEl = document.getElementById('ctxRationale');
      const rotBanner = document.getElementById('rotBanner');

      const effBadge = sat.effortTier && sat.effortTier !== 'default' ? ' · ' + sat.effortTier.toUpperCase() : '';
      modelEl.textContent = (sat.modelDisplayName || 'Antigravity') + effBadge;

      pillEl.className = 'pill ' + (sat.level === 'danger' ? 'danger' : sat.level === 'warning' ? 'warn' : 'ok');
      pillEl.textContent = sat.level === 'danger' ? '위험' : sat.level === 'warning' ? '주의' : '정상';

      const compCount = Array.isArray(snap.compactions) ? snap.compactions.length : 0;
      if (compCount > 0) {
        compEl.style.display = 'inline-block';
        compEl.textContent = '컴팩션 ' + compCount + '회';
      } else {
        compEl.style.display = 'none';
      }

      const maxTok = Math.max(1, sat.modelMaxTokens || 1000000);
      const usagePct = Math.min(100, Math.round(((snap.activeContextTokens || 0) / maxTok) * 100));
      valEl.textContent = fmtCompact(snap.activeContextTokens) + ' / ' + fmtCompact(maxTok) + ' (' + usagePct + '%)';

      fillEl.style.width = usagePct + '%';
      fillEl.className = 'gauge-fill ' + (sat.level !== 'normal' ? sat.level : '');
      tickWarn.style.left = Math.min(98, Math.round((sat.warningThresholdTokens / maxTok) * 100)) + '%';
      tickDanger.style.left = Math.min(99, Math.round((sat.dangerThresholdTokens / maxTok) * 100)) + '%';

      const churnKo = sat.churnState === 'high' ? '고회전' : sat.churnState === 'elevated' ? '주의' : '클린';
      kpiChurn.textContent = (sat.plannerStepCount || 0) + '스텝 · ' + churnKo;
      kpiCache.textContent = snap.cacheHitRatePct !== null && snap.cacheHitRatePct !== undefined
        ? snap.cacheHitRatePct.toFixed(1) + '%'
        : 'N/A';
      kpiRunway.textContent = sat.estimatedRunwaySteps !== null && sat.estimatedRunwaySteps !== undefined
        ? '~' + sat.estimatedRunwaySteps + '스텝'
        : '측정 중';

      rationaleEl.textContent = sat.rationale || '';
      rationaleEl.title = sat.rationale || '';

      if (Array.isArray(sat.reasons) && sat.reasons.length > 0) {
        rotBanner.style.display = 'block';
        rotBanner.className = 'rot-banner ' + (sat.level === 'danger' ? 'danger' : '');
        const bannerLines = sat.reasons.slice(0, 2);
        rotBanner.innerHTML = bannerLines.map((r) => '<div>⚠️ ' + esc(r) + '</div>').join('');
      } else {
        rotBanner.style.display = 'none';
      }
    }

    function renderSubagentStrip(snap) {
      const tree = snap.agentTree;
      const wrap = document.getElementById('subStripWrap');
      const returnBar = document.getElementById('returnRootBar');
      const focusedLabel = document.getElementById('focusedSubLabel');
      const strip = document.getElementById('subStrip');

      if (!tree || (tree.totalSubagentCount === 0 && !tree.isFocusedOnSubagent)) {
        wrap.style.display = 'none';
        lastSubStripSig = '';
        return;
      }

      wrap.style.display = 'flex';
      if (tree.isFocusedOnSubagent) {
        const sub = tree.liveSubagents.find((s) => s.sessionId === tree.focusedSessionId);
        returnBar.style.display = 'flex';
        focusedLabel.textContent = '⚡ ' + (sub ? sub.roleName : '서브에이전트') + ' 조회 중';
      } else {
        returnBar.style.display = 'none';
      }

      const subSig = JSON.stringify([
        tree.focusedSessionId,
        tree.mainSharePct,
        tree.subagentSharePct,
        tree.liveSubagents.map((s) => [s.sessionId, s.roleName, s.isRunning, s.activeContextTokens, Math.round(s.contextUsagePct), s.plannerStepCount]),
      ]);
      if (subSig === lastSubStripSig) {
        return;
      }
      lastSubStripSig = subSig;

      const visibleSubs = tree.liveSubagents.slice(0, 2);
      const hiddenCount = Math.max(0, tree.totalSubagentCount - visibleSubs.length);

      let html =
        '<div class="sub-strip-head">' +
          '<span class="ratio-pill">메인 ' + tree.mainSharePct + '% · 서브 ' + tree.subagentSharePct + '%</span>' +
          '<button class="sub-strip-link" data-open-tree="1">에이전트 트리 (' + tree.totalSubagentCount + '명) →</button>' +
        '</div>' +
        '<div class="sub-strip-chips">';
      for (const s of visibleSubs) {
        const isActive = s.sessionId === tree.focusedSessionId;
        const icon = s.isRunning ? '⚡' : '✓';
        const shortName = s.roleName && s.roleName.length > 22 ? s.roleName.slice(0, 21) + '…' : s.roleName;
        html += '<button class="sub-chip ' + (isActive ? 'active' : '') + '" data-select-agent="' + esc(s.sessionId) + '" title="' + esc(s.roleName) + ' · ' + s.plannerStepCount + '스텝">' +
          icon + ' ' + esc(shortName) + ' · ' + fmtCompact(s.activeContextTokens) +
        '</button>';
      }
      if (hiddenCount > 0) {
        html += '<button class="sub-chip" data-open-tree="1">+' + hiddenCount + '명 더보기</button>';
      }
      html += '</div>';
      strip.innerHTML = html;
      strip.querySelectorAll('[data-select-agent]').forEach((el) => {
        el.addEventListener('click', () => {
          vscode.postMessage({ type: 'selectAgent', sessionId: el.getAttribute('data-select-agent') });
        });
      });
      strip.querySelectorAll('[data-open-tree]').forEach((el) => {
        el.addEventListener('click', () => {
          switchTab('tree');
        });
      });
    }

    function buildTurnStories(timeline) {
      if (!Array.isArray(timeline) || timeline.length === 0) {
        return [];
      }
      const isPromptCard = (c) => Array.isArray(c.categoryBuckets) && c.categoryBuckets.includes('prompt');
      const isMinorSys = (c) => {
        const b = c.categoryBuckets || [];
        return b.length === 1 && b[0] === 'system' && (c.totalTokens || 0) < 2000;
      };
      const hasAnyPrompt = timeline.some(isPromptCard);
      const rawGroups = [];

      if (hasAnyPrompt) {
        let cur = null;
        let turnNum = 0;
        for (const card of timeline) {
          if (isPromptCard(card)) {
            turnNum += 1;
            cur = {
              id: 'turn-' + card.stepIndex,
              badge: 'T' + turnNum,
              isPhase: false,
              title: card.headline || card.assistantPreview || ('요청 #' + turnNum),
              startIso: card.timestamp,
              endIso: card.timestamp,
              promptCard: card,
              steps: [],
            };
            rawGroups.push(cur);
          } else {
            if (isMinorSys(card)) continue;
            if (!cur) {
              turnNum += 1;
              cur = {
                id: 'turn-init-' + card.stepIndex,
                badge: 'T' + turnNum,
                isPhase: false,
                title: '세션 시작 작업',
                startIso: card.timestamp,
                endIso: card.timestamp,
                promptCard: null,
                steps: [],
              };
              rawGroups.push(cur);
            }
            cur.steps.push(card);
            if (card.timestamp) cur.endIso = card.timestamp;
          }
        }
      } else {
        // Subagent / promptless session -> coalesce consecutive same-intent steps into clean Work Phases!
        let phaseNum = 0;
        let cur = null;
        const phaseTitleFor = (tag) => {
          if (tag === 'edit') return '코드 구현 및 수정';
          if (tag === 'verify') return '테스트 · 빌드 검증';
          if (tag === 'delegate') return '하위 에이전트 위임';
          if (tag === 'plan') return '설계 및 계획 수립';
          if (tag === 'respond') return '최종 보고 작성';
          if (tag === 'system') return '상위 작업 지시 수신';
          return '코드베이스 탐색 · 분석';
        };
        for (const card of timeline) {
          if (isMinorSys(card)) continue;
          const phaseKey = card.intentTag || 'explore';
          if (!cur || cur.phaseKey !== phaseKey) {
            phaseNum += 1;
            cur = {
              id: 'phase-' + phaseNum + '-' + card.stepIndex,
              badge: 'P' + phaseNum,
              isPhase: true,
              phaseKey,
              title: phaseTitleFor(phaseKey),
              startIso: card.timestamp,
              endIso: card.timestamp,
              promptCard: null,
              steps: [],
            };
            rawGroups.push(cur);
          }
          cur.steps.push(card);
          if (card.timestamp) cur.endIso = card.timestamp;
        }
      }

      // Compute aggregated tokens, 4-color composition, and chronological forward workflow summary per group
      return rawGroups.map((g) => {
        let totalTokens = g.promptCard ? (g.promptCard.totalTokens || 0) : 0;
        let contextAfter = g.promptCard ? (g.promptCard.contextAfter || 0) : 0;
        let readTok = 0, editTok = 0, cmdTok = 0, thinkTok = 0, otherTok = 0;
        let readFiles = new Set(), editFiles = new Set();
        let readCalls = 0, editCalls = 0, cmdCalls = 0, cmdErr = false, delegateCalls = 0;
        let hasError = false, hasCompaction = false, compactionDrop = 0;
        const bucketSet = new Set();

        for (const s of g.steps) {
          totalTokens += s.totalTokens || 0;
          if (s.contextAfter > 0) contextAfter = s.contextAfter;
          if (s.hasError) hasError = true;
          if (s.isCompaction) {
            hasCompaction = true;
            compactionDrop += s.compactionDropTokens || 0;
          }
          if (Array.isArray(s.categoryBuckets)) {
            for (const b of s.categoryBuckets) bucketSet.add(b);
          }
          if (s.thoughtTokens > 0) {
            thinkTok += s.thoughtTokens;
            bucketSet.add('thought');
          }
          if (Array.isArray(s.toolBatch)) {
            for (const t of s.toolBatch) {
              const tk = t.tokens || 0;
              if (t.toolCategory === 'read') {
                readTok += tk;
                readCalls += 1;
                if (t.targetPath) readFiles.add(t.targetPath.toLowerCase());
                bucketSet.add('read');
              } else if (t.toolCategory === 'edit') {
                editTok += tk;
                editCalls += 1;
                if (t.targetPath) editFiles.add(t.targetPath.toLowerCase());
                bucketSet.add('edit');
              } else if (t.toolCategory === 'command') {
                cmdTok += tk;
                cmdCalls += 1;
                if (t.status === 'ERROR' || (typeof t.exitCode === 'number' && t.exitCode !== 0)) {
                  cmdErr = true;
                  hasError = true;
                }
                bucketSet.add('command');
              } else if (t.toolCategory === 'delegate') {
                thinkTok += tk;
                delegateCalls += 1;
                bucketSet.add('delegate');
              } else {
                otherTok += tk;
              }
            }
          } else {
            otherTok += Math.max(0, (s.totalTokens || 0) - (s.thoughtTokens || 0));
          }
        }

        const flowSteps = [];
        if (readCalls > 0) {
          flowSteps.push(readFiles.size > 0 ? '🔍 분석 ' + readFiles.size + '파일' : '🔍 탐색 ' + readCalls + '회');
        }
        if (delegateCalls > 0) {
          flowSteps.push('🤖 서브 ' + delegateCalls + '명');
        }
        if (editCalls > 0) {
          flowSteps.push(editFiles.size > 0 ? '🛠️ 수정 ' + editFiles.size + '파일' : '🛠️ 수정 ' + editCalls + '건');
        }
        if (cmdCalls > 0) {
          flowSteps.push(cmdErr ? '🧪 검증 ' + cmdCalls + '회 ✗' : '🧪 검증 ' + cmdCalls + '회 ✓');
        }
        const lastStep = g.steps[g.steps.length - 1];
        if (lastStep && lastStep.intentTag === 'respond' && lastStep.assistantPreview) {
          flowSteps.push('💬 응답');
        }
        if (flowSteps.length === 0) {
          flowSteps.push(g.steps.length > 0 ? '🧠 추론 ' + g.steps.length + '스텝' : '💬 대기 중');
        }

        const isSpike = totalTokens >= 20000;
        if (isSpike) bucketSet.add('spike');

        const segSum = Math.max(1, readTok + editTok + cmdTok + thinkTok + otherTok);
        return {
          ...g,
          totalTokens,
          contextAfter,
          hasError,
          hasCompaction,
          compactionDrop,
          severity: totalTokens >= 25000 ? 'spike' : totalTokens >= 8000 ? 'medium' : 'low',
          buckets: Array.from(bucketSet),
          flowText: flowSteps.join(' → '),
          cmdErr,
          segPct: {
            read: Math.round((readTok / segSum) * 100),
            edit: Math.round((editTok / segSum) * 100),
            cmd: Math.round((cmdTok / segSum) * 100),
            think: Math.round((thinkTok / segSum) * 100),
            other: Math.round((otherTok / segSum) * 100),
          },
        };
      });
    }

    function renderActivityTab(snap) {
      const timeline = Array.isArray(snap.activityTimeline) ? snap.activityTimeline : [];
      const topConsumers = Array.isArray(snap.topConsumers) ? snap.topConsumers : [];

      const timelineSig = activeChip + '|' + String(Boolean(snap.isAgentRunning)) + '|' + (snap.focusedSessionId || '') + '|' + JSON.stringify(
        timeline.map((c) => [
          c.id,
          c.headline,
          c.totalTokens,
          c.contextAfter,
          c.hasError,
          c.isCompaction,
          Array.isArray(c.toolBatch) ? c.toolBatch.map((t) => [t.status, t.tokens, t.durationMs, t.exitCode]) : [],
        ])
      );
      const rankingSig = (snap.focusedSessionId || '') + '|' + JSON.stringify(
        topConsumers.map((i) => [i.key, i.tokens, i.count, i.sharePct])
      );

      // Count chips & Turn Story cards (skip DOM rebuild when nothing changed -> preserves scroll & text selection!)
      if (timelineSig !== lastActivityTimelineSig) {
        lastActivityTimelineSig = timelineSig;

        const stories = buildTurnStories(timeline);
        const counts = { all: stories.length, read: 0, edit: 0, command: 0, delegate: 0, spike: 0 };
        for (const st of stories) {
          if (st.buckets.includes('read')) counts.read++;
          if (st.buckets.includes('edit')) counts.edit++;
          if (st.buckets.includes('command')) counts.command++;
          if (st.buckets.includes('delegate')) counts.delegate++;
          if (st.buckets.includes('spike')) counts.spike++;
        }

        const chipDefs = [
          { id: 'all', label: '전체 ' + counts.all },
          { id: 'read', label: '📖 분석 ' + counts.read },
          { id: 'edit', label: '✏️ 수정 ' + counts.edit },
          { id: 'command', label: '💻 검증 ' + counts.command },
          { id: 'delegate', label: '🤖 서브 ' + counts.delegate },
          { id: 'spike', label: '🔥 대용량 ' + counts.spike },
        ];
        const chipBar = document.getElementById('activityChipBar');
        chipBar.innerHTML = chipDefs.map((c) =>
          '<button class="filter-chip ' + (activeChip === c.id ? 'active' : '') + '" data-chip="' + c.id + '">' + esc(c.label) + '</button>'
        ).join('');
        chipBar.querySelectorAll('[data-chip]').forEach((btn) => {
          btn.addEventListener('click', () => {
            activeChip = btn.getAttribute('data-chip') || 'all';
            renderActivityTab(latestSnap || snap);
          });
        });

        const filtered = activeChip === 'all'
          ? stories
          : stories.filter((st) => st.buckets.includes(activeChip));

        document.getElementById('activityCountLabel').textContent =
          filtered.length + (stories.some((s) => !s.isPhase) ? '턴' : '단계');

        const tlWrap = document.getElementById('activityTimelineWrap');
        const savedRawScrolls = new Map();
        tlWrap.querySelectorAll('[data-inner-id]').forEach((el) => {
          const rawEl = el.querySelector('.step-raw');
          if (rawEl && rawEl.scrollTop > 0) {
            savedRawScrolls.set(el.getAttribute('data-inner-id'), rawEl.scrollTop);
          }
        });

        const fmtShortTime = (iso) => {
          if (!iso) return '';
          const d = new Date(iso);
          if (Number.isNaN(d.getTime())) return '';
          return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        };

        if (filtered.length === 0) {
          tlWrap.innerHTML = '<div class="empty-state">표시할 활동 타임라인이 아직 없습니다.<br/>대화를 시작하면 턴별 작업 흐름과 토큰 구성이 자동 요약됩니다.</div>';
        } else {
          const ordered = [...filtered].reverse();
          tlWrap.innerHTML = ordered.map((story, idx) => {
            const isExp = expandedCardIds.has(story.id);
            const isLive = idx === 0 && Boolean(snap.isAgentRunning);
            const timeStr = fmtShortTime(story.startIso);
            const liveBadge = isLive ? '<span class="pill info">⚡ 진행 중</span>' : '';
            const compTag = story.hasCompaction
              ? '<span class="pill info">컴팩션 -' + fmtCompact(story.compactionDrop) + '</span>'
              : '';

            const stackBarHtml =
              '<div class="turn-stack-bar" title="읽기(파랑) · 수정(초록) · 검증(노랑) · 추론/서브(보라)">' +
                (story.segPct.read > 0 ? '<div class="ts-seg-read" style="width:' + story.segPct.read + '%;"></div>' : '') +
                (story.segPct.edit > 0 ? '<div class="ts-seg-edit" style="width:' + story.segPct.edit + '%;"></div>' : '') +
                (story.segPct.cmd > 0 ? '<div class="ts-seg-cmd" style="width:' + story.segPct.cmd + '%;"></div>' : '') +
                (story.segPct.think > 0 ? '<div class="ts-seg-think" style="width:' + story.segPct.think + '%;"></div>' : '') +
                (story.segPct.other > 0 ? '<div class="ts-seg-other" style="width:' + story.segPct.other + '%;"></div>' : '') +
              '</div>';

            // Chronological (forward!) inner step list when expanded
            const innerStepsHtml = story.steps.map((s) => {
              const innerExp = expandedInnerIds.has(s.id);
              const sTime = fmtShortTime(s.timestamp);
              const rawParts = [];
              if (Array.isArray(s.toolBatch) && s.toolBatch.length > 0) {
                const lines = s.toolBatch.map((t) => {
                  const dur = typeof t.durationMs === 'number' && t.durationMs >= 100
                    ? ' (' + (t.durationMs >= 1000 ? (t.durationMs / 1000).toFixed(1) + 's' : t.durationMs + 'ms') + ')'
                    : '';
                  const ex = typeof t.exitCode === 'number' ? ' [exit ' + t.exitCode + ']' : '';
                  return '• ' + t.title.replace(/^Tool:\s*/, '') + (t.targetPath ? ' — ' + t.targetPath : '') + dur + ex + ' · +' + fmtCompact(t.tokens) + (t.outputPreview ? '\\n   ↳ ' + t.outputPreview : '');
                });
                rawParts.push('[도구 상세]\\n' + lines.join('\\n'));
              }
              if (s.rawThinking) rawParts.push('[AI 사고]\\n' + s.rawThinking);
              if (s.rawAssistant) rawParts.push('[응답]\\n' + s.rawAssistant);

              return '<div class="inner-step' + (innerExp ? ' expanded' : '') + '" data-inner-id="' + esc(s.id) + '">' +
                '<div class="inner-step-head">' +
                  '<span class="inner-step-title">' + (sTime ? '<span style="opacity:0.65">' + esc(sTime) + '</span> ' : '') + esc(s.intentLabel) + ' · ' + esc(s.headline) + '</span>' +
                  '<span class="inner-step-tok ' + (s.severity === 'spike' ? 'spike' : '') + '">+' + fmtCompact(s.totalTokens) + '</span>' +
                '</div>' +
                '<div class="step-raw">' + esc(rawParts.join('\\n\\n') || s.headline) + '</div>' +
              '</div>';
            }).join('');

            const flowHtml = story.cmdErr
              ? esc(story.flowText).replace('✗', '<span class="err-text">✗</span>')
              : esc(story.flowText);

            return '<div class="turn-card' + (story.isPhase ? ' is-phase' : '') + (isLive ? ' is-live' : '') + (story.hasError ? ' has-error' : '') + (isExp ? ' expanded' : '') + '" data-card-id="' + esc(story.id) + '">' +
              '<div class="turn-head">' +
                '<div class="turn-head-left">' +
                  '<span class="turn-num">' + esc(story.badge) + '</span>' +
                  (timeStr ? '<span class="turn-time">' + esc(timeStr) + ' · ' + story.steps.length + '스텝</span>' : '') +
                  liveBadge +
                  compTag +
                '</div>' +
                '<div class="turn-head-right">' +
                  '<span class="tok-badge ' + esc(story.severity) + '">+' + fmtCompact(story.totalTokens) + '</span>' +
                  (story.contextAfter > 0 ? '<span class="turn-ctx-after">↑' + fmtCompact(story.contextAfter) + '</span>' : '') +
                  '<span class="turn-chevron">▸</span>' +
                '</div>' +
              '</div>' +
              '<div class="turn-title" title="' + esc(story.title) + '">' + esc(story.title) + '</div>' +
              stackBarHtml +
              '<div class="turn-flow">' + flowHtml + '</div>' +
              '<div class="turn-steps-wrap">' + (innerStepsHtml || '<div style="font-size:10.5px;opacity:0.7;">세부 스텝 기록 없음</div>') + '</div>' +
            '</div>';
          }).join('');

          tlWrap.querySelectorAll('[data-inner-id]').forEach((innerEl) => {
            const iid = innerEl.getAttribute('data-inner-id');
            const rawEl = innerEl.querySelector('.step-raw');
            if (rawEl && savedRawScrolls.has(iid)) {
              rawEl.scrollTop = savedRawScrolls.get(iid);
            }
            innerEl.addEventListener('click', (evt) => {
              if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
              if (evt && evt.target && typeof evt.target.closest === 'function' && evt.target.closest('.step-raw')) {
                return;
              }
              const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
              if (sel && String(sel.toString()).trim().length > 0) {
                return;
              }
              if (expandedInnerIds.has(iid)) {
                expandedInnerIds.delete(iid);
                innerEl.classList.remove('expanded');
              } else {
                expandedInnerIds.add(iid);
                innerEl.classList.add('expanded');
              }
            });
          });

          tlWrap.querySelectorAll('[data-card-id]').forEach((el) => {
            const cid = el.getAttribute('data-card-id');
            el.addEventListener('click', (evt) => {
              if (evt && evt.target && typeof evt.target.closest === 'function' && evt.target.closest('.turn-steps-wrap')) {
                return;
              }
              const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
              if (sel && String(sel.toString()).trim().length > 0) {
                return;
              }
              if (expandedCardIds.has(cid)) {
                expandedCardIds.delete(cid);
                el.classList.remove('expanded');
              } else {
                expandedCardIds.add(cid);
                el.classList.add('expanded');
              }
            });
          });
        }
      }

      // TOP 3 banner & Consumer Ranking
      if (rankingSig !== lastActivityRankingSig) {
        lastActivityRankingSig = rankingSig;

        const top3Banner = document.getElementById('top3Banner');
        const top3Items = document.getElementById('top3Items');
        if (topConsumers.length > 0) {
          top3Banner.style.display = 'block';
          top3Items.innerHTML = topConsumers.slice(0, 3).map((item, idx) => {
            const icon = item.kind === 'file' ? '📖' : item.kind === 'thought' ? '🧠' : item.kind === 'system' ? '📥' : '💻';
            return '<div class="top3-row" title="' + esc(item.detail || item.label) + '">' +
              '<span class="top3-row-label">' + (idx + 1) + '. ' + icon + ' ' + esc(item.label) + '</span>' +
              '<span class="top3-row-val">' + fmtCompact(item.tokens) + ' (' + item.sharePct + '%)</span>' +
            '</div>';
          }).join('');
        } else {
          top3Banner.style.display = 'none';
        }

        const rankWrap = document.getElementById('activityRankingWrap');
        if (topConsumers.length === 0) {
          rankWrap.innerHTML = '<div class="empty-state">토큰 소비 데이터가 아직 없습니다.</div>';
        } else {
          const maxTok = Math.max(1, topConsumers[0].tokens || 1);
          rankWrap.innerHTML = topConsumers.map((item, idx) => {
            const widthPct = Math.max(3, Math.round((item.tokens / maxTok) * 100));
            const kindIcon = item.kind === 'file' ? '📄' : item.kind === 'thought' ? '🧠' : item.kind === 'system' ? '⚙️' : '🛠️';
            return '<div class="rank-item" title="' + esc(item.detail || item.label) + '">' +
              '<div class="rank-head">' +
                '<span class="rank-name">' + (idx + 1) + '. ' + kindIcon + ' ' + esc(item.label) + ' <span style="opacity:0.65">(' + item.count + '회)</span></span>' +
                '<span class="rank-val">' + fmtCompact(item.tokens) + ' · ' + item.sharePct + '%</span>' +
              '</div>' +
              '<div class="bar-track"><div class="bar-fill ' + esc(item.kind) + '" style="width:' + widthPct + '%;"></div></div>' +
            '</div>';
          }).join('');
        }
      }

      syncActivityModeButtons();
    }

    function renderTreeNodesHtml(node, depth, focusedId) {
      const indent = Math.min(48, depth * 14);
      const isFocused = node.sessionId === focusedId;
      const runIcon = node.isRunning ? '⚡' : node.isRoot ? '🧭' : '🤖';
      const roleTag = node.isRoot ? 'Root' : 'Sub';
      const html = '<div class="tree-node ' + (isFocused ? 'focused' : '') + '" style="margin-left:' + indent + 'px;" data-tree-agent="' + esc(node.sessionId) + '">' +
        '<div class="tree-node-top">' +
          '<span class="tree-node-name">' + runIcon + ' ' + esc(node.roleName) + ' <span class="pill muted">' + roleTag + '</span></span>' +
          '<span class="pill ' + (node.saturationLevel === 'danger' ? 'danger' : node.saturationLevel === 'warning' ? 'warn' : 'ok') + '">' +
            'Ctx ' + Math.round(node.contextUsagePct) + '% (' + fmtCompact(node.activeContextTokens) + ')' +
          '</span>' +
        '</div>' +
        '<div class="tree-node-meta">' +
          '<span>' + esc(node.modelDisplayName) + ' · ' + node.plannerStepCount + '스텝</span>' +
          '<span>실효 소모 <b>' + fmtCompact(node.effectiveTokens) + '</b></span>' +
        '</div>' +
      '</div>';
      const childrenHtml = Array.isArray(node.children)
        ? node.children.map((ch) => renderTreeNodesHtml(ch, depth + 1, focusedId)).join('')
        : '';
      return html + childrenHtml;
    }

    function renderAgentTreeTab(snap) {
      const tree = snap.agentTree;
      const ratioCard = document.getElementById('treeRatioCard');
      const listEl = document.getElementById('agentTreeList');

      const treeSig = JSON.stringify(tree || null);
      if (treeSig === lastAgentTreeSig) {
        return;
      }
      lastAgentTreeSig = treeSig;

      if (!tree || !tree.tree) {
        ratioCard.innerHTML = '<div class="empty-state">활성 에이전트 세션이 감지되지 않았습니다.</div>';
        listEl.innerHTML = '';
        return;
      }

      ratioCard.innerHTML =
        '<div class="ratio-labels">' +
          '<span>메인 ' + tree.mainSharePct + '% (' + fmtCompact(tree.mainEffectiveTokens) + ')</span>' +
          '<span>서브 ' + tree.subagentSharePct + '% (' + fmtCompact(tree.subagentEffectiveTokens) + ')</span>' +
        '</div>' +
        '<div class="ratio-bar">' +
          '<div class="ratio-main" style="width:' + tree.mainSharePct + '%;"></div>' +
          '<div class="ratio-sub" style="width:' + tree.subagentSharePct + '%;"></div>' +
        '</div>';

      listEl.innerHTML = renderTreeNodesHtml(tree.tree, 0, tree.focusedSessionId);
      listEl.querySelectorAll('[data-tree-agent]').forEach((el) => {
        el.addEventListener('click', () => {
          vscode.postMessage({ type: 'selectAgent', sessionId: el.getAttribute('data-tree-agent') });
        });
      });
    }

    function renderProjectsTab(snap) {
      const ps = snap.projectStats;
      if (!ps) return;

      document.querySelectorAll('[data-period]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-period') === ps.period);
      });
      document.querySelectorAll('[data-metric]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-metric') === ps.metric);
      });
      const lockBtn = document.getElementById('btnLockProject');
      lockBtn.classList.toggle('active', Boolean(ps.lockToCurrentProject));

      const projSig = JSON.stringify(ps);
      if (projSig === lastProjectsSig) {
        return;
      }
      lastProjectsSig = projSig;

      const listEl = document.getElementById('projectStatsList');
      if (ps.loading && (!ps.projects || ps.projects.length === 0)) {
        listEl.innerHTML = '<div class="empty-state">3개 Antigravity 폴더 스캔 중...</div>';
        return;
      }
      if (!ps.projects || ps.projects.length === 0) {
        listEl.innerHTML = '<div class="empty-state">선택한 기간에 집계된 프로젝트 대화가 없습니다.</div>';
        return;
      }

      const valueOf = (p) => ps.metric === 'total_with_cache' ? p.totalWithCacheTokens : p.effectiveTokens;
      const maxVal = Math.max(1, ...ps.projects.map(valueOf));

      listEl.innerHTML = ps.projects.map((p) => {
        const val = valueOf(p);
        const pct = Math.max(2, Math.round((val / maxVal) * 100));
        const isExp = expandedProjectKeys.has(p.projectKey);
        const pin = p.isCurrentWorkspace ? '📌 ' : '';
        const subBadge = p.subagentSharePct > 0
          ? '<span class="pill info">서브 ' + p.subagentSharePct + '%</span>'
          : '';
        const convosHtml = (p.recentConversations || []).map((c) =>
          '<div class="convo-row" data-open-convo="' + esc(c.sessionId) + '" title="클릭하여 이 대화의 컨텍스트·타임라인 즉시 불러오기">' +
            '<span class="convo-title">' + (c.isSubagent ? '🤖 ' : '💬 ') + esc(c.title) + '</span>' +
            '<span><b>' + fmtCompact(ps.metric === 'total_with_cache' ? c.totalWithCacheTokens : c.effectiveTokens) + '</b></span>' +
          '</div>'
        ).join('');

        return '<div class="proj-card ' + (p.isCurrentWorkspace ? 'current-ws' : '') + (isExp ? ' expanded' : '') + '" data-proj-key="' + esc(p.projectKey) + '">' +
          '<div class="proj-head">' +
            '<span class="proj-name" title="' + esc(p.projectPath || p.projectName) + '">' + pin + esc(p.projectName) + '</span>' +
            '<span style="font-weight:700;font-variant-numeric:tabular-nums;">' + fmtCompact(val) + '</span>' +
          '</div>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;"></div></div>' +
          '<div class="proj-subrow">' +
            '<span>대화 ' + p.sessionCount + '건' + (p.subagentSessionCount > 0 ? ' (서브 ' + p.subagentSessionCount + ')' : '') + '</span>' +
            subBadge +
          '</div>' +
          '<div class="proj-convos">' + (convosHtml || '<div style="font-size:10px;opacity:0.7;">대화 없음</div>') + '</div>' +
        '</div>';
      }).join('');

      listEl.querySelectorAll('[data-open-convo]').forEach((el) => {
        el.addEventListener('click', (evt) => {
          if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
          const sid = el.getAttribute('data-open-convo');
          if (sid) {
            vscode.postMessage({ type: 'selectConversation', sessionId: sid });
            switchTab('activity');
          }
        });
      });

      listEl.querySelectorAll('[data-proj-key]').forEach((el) => {
        el.addEventListener('click', (evt) => {
          if (evt && evt.target && typeof evt.target.closest === 'function' && evt.target.closest('.proj-convos')) {
            return;
          }
          const key = el.getAttribute('data-proj-key');
          if (expandedProjectKeys.has(key)) {
            expandedProjectKeys.delete(key);
            el.classList.remove('expanded');
          } else {
            expandedProjectKeys.add(key);
            el.classList.add('expanded');
          }
        });
      });
    }

    // Live 1-second client-side countdown ticker
    setInterval(() => {
      document.querySelectorAll('[data-reset-at]').forEach((el) => {
        const unused = el.getAttribute('data-unused') === '1';
        const iso = el.getAttribute('data-reset-at');
        if (!unused && iso) {
          el.textContent = fmtCountdownLive(iso, false);
        }
      });
    }, 1000);

    window.addEventListener('message', (event) => {
      const message = event.data;
      if (!message || message.type !== 'telemetryUpdate' || !message.snapshot) {
        return;
      }
      const snap = message.snapshot;
      latestSnap = snap;

      // Reset chip filter & prune expanded cards when switching to a different focused session
      const nextFocusId = snap.focusedSessionId || snap.sessionId || '';
      if (nextFocusId !== lastFocusedSessionId) {
        lastFocusedSessionId = nextFocusId;
        activeChip = 'all';
        expandedCardIds.clear();
        expandedInnerIds.clear();
        lastActivityTimelineSig = '';
        lastActivityRankingSig = '';
      }

      const pulseDot = document.getElementById('pulseDot');
      pulseDot.classList.toggle('running', Boolean(snap.isAgentRunning));

      const remoteBadge = document.getElementById('remoteHostBadge');
      if (remoteBadge) {
        if (snap.remoteContext && snap.remoteContext.isRemote) {
          const label = snap.remoteContext.hostLabel || snap.remoteContext.remoteName || 'Remote';
          remoteBadge.textContent = '🌐 ' + label;
          remoteBadge.title =
            '원격 서버 (' +
            (snap.remoteContext.platform || '') +
            '/' +
            (snap.remoteContext.arch || '') +
            ') 대화를 실시간 추적 중';
          remoteBadge.style.display = 'inline-flex';
        } else {
          remoteBadge.style.display = 'none';
        }
      }

      renderQuotaCard(snap);
      renderContextCard(snap);
      renderSubagentStrip(snap);

      if (activeTab === 'activity') renderActivityTab(snap);
      else if (activeTab === 'tree') renderAgentTreeTab(snap);
      else if (activeTab === 'projects') renderProjectsTab(snap);
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
