import * as fs from 'fs';
import * as path from 'path';
import { computeSublinearThresholds, resolveModelSpec } from './ContextSaturationGuard';
import {
  formatQuotaDisplayPct,
  formatResetCountdown,
  isUnusedFullQuota,
} from './LocalQuotaClient';

export interface AgyCliStatuslineInput {
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    used_percentage?: number;
    max_tokens?: number;
    context_window_size?: number;
  };
  quota?:
    | {
        remaining_percentage?: number;
        remainingPercentage?: number;
        reset_time?: string;
        resetTime?: string;
        label?: string;
        window?: string;
      }
    | number;
  model?: string | { id?: string; name?: string; display_name?: string; displayName?: string };
}

function extractModelInfo(
  rawModel: AgyCliStatuslineInput['model']
): { modelId: string; displayName: string } {
  if (typeof rawModel === 'string' && rawModel.trim()) {
    const spec = resolveModelSpec(rawModel.trim());
    return { modelId: rawModel.trim(), displayName: spec.displayName };
  }
  if (rawModel && typeof rawModel === 'object') {
    const id = String(rawModel.id ?? rawModel.name ?? rawModel.display_name ?? rawModel.displayName ?? '').trim();
    const disp = String(rawModel.display_name ?? rawModel.displayName ?? rawModel.name ?? id).trim();
    if (id || disp) {
      const spec = resolveModelSpec(id || disp);
      return { modelId: id || disp, displayName: disp || spec.displayName };
    }
  }
  return { modelId: '', displayName: '' };
}

/**
 * Pure parser/formatter for `agy` CLI statusline JSON stdin.
 * Supports model name display, dynamic 1M/200k context thresholds, and quota reset countdown.
 */
export function formatCliStatuslineFromStdinJson(
  rawJson: string,
  nowMs: number = Date.now()
): string {
  const RESET = '\x1b[0m';
  const BOLD = '\x1b[1m';
  const CYAN = '\x1b[36m';
  const GREEN = '\x1b[32m';
  const YELLOW = '\x1b[33m';
  const RED = '\x1b[31m';
  const DIM = '\x1b[2m';
  const MAGENTA = '\x1b[35m';

  let parsed: AgyCliStatuslineInput = {};
  try {
    const rawParsed: unknown = JSON.parse(rawJson || '{}');
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return `${CYAN}${BOLD}[AG HUD]${RESET} ${DIM}Ctx: N/A | Quota: N/A${RESET}`;
    }
    parsed = rawParsed as AgyCliStatuslineInput;
  } catch {
    return `${CYAN}${BOLD}[AG HUD]${RESET} ${DIM}Ctx: N/A | Quota: N/A${RESET}`;
  }

  const cw = parsed.context_window ?? {};
  const inTok = typeof cw.total_input_tokens === 'number' ? cw.total_input_tokens : 0;
  const outTok = typeof cw.total_output_tokens === 'number' ? cw.total_output_tokens : 0;
  const totalTok = inTok + outTok;

  const modelInfo = extractModelInfo(parsed.model);
  const spec = resolveModelSpec(modelInfo.modelId);
  const explicitMax =
    typeof cw.max_tokens === 'number' && cw.max_tokens >= 8192
      ? cw.max_tokens
      : typeof cw.context_window_size === 'number' && cw.context_window_size >= 8192
      ? cw.context_window_size
      : modelInfo.modelId
      ? spec.maxTokens
      : 200_000;

  const thresholds = computeSublinearThresholds(explicitMax, spec.effortMultiplier, 'auto');

  const usedPct =
    typeof cw.used_percentage === 'number'
      ? Math.max(0, Math.min(100, cw.used_percentage))
      : Math.min(100, Math.round((totalTok / Math.max(1, explicitMax)) * 100));

  const fmtK = (n: number): string =>
    n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(2)}M`
      : n >= 1_000
      ? `${(n / 1_000).toFixed(1)}k`
      : `${Math.round(n)}`;

  // Model-aware threshold coloring (dynamic 1M vs 200k sweet-spot)
  const ctxColor =
    totalTok >= thresholds.dangerTokens || usedPct >= 85
      ? RED
      : totalTok >= thresholds.warningTokens || usedPct >= 65
      ? YELLOW
      : GREEN;

  let rawQuotaPct: number | null = null;
  let resetTimeIso: string | undefined;
  if (typeof parsed.quota === 'number') {
    rawQuotaPct = parsed.quota;
  } else if (parsed.quota && typeof parsed.quota === 'object') {
    if (typeof parsed.quota.remaining_percentage === 'number') {
      rawQuotaPct = parsed.quota.remaining_percentage;
    } else if (typeof parsed.quota.remainingPercentage === 'number') {
      rawQuotaPct = parsed.quota.remainingPercentage;
    }
    resetTimeIso = parsed.quota.reset_time ?? parsed.quota.resetTime;
  }

  const quotaPct = rawQuotaPct !== null ? formatQuotaDisplayPct(rawQuotaPct) : null;
  const quotaColor =
    quotaPct === null ? DIM : quotaPct <= 15 ? RED : quotaPct <= 40 ? YELLOW : GREEN;

  let quotaStr = 'N/A';
  if (rawQuotaPct !== null && quotaPct !== null) {
    const unusedFull = isUnusedFullQuota(rawQuotaPct);
    const countdown = formatResetCountdown(resetTimeIso, nowMs, unusedFull);
    if (unusedFull) {
      quotaStr = `${quotaPct}% (사용 전)`;
    } else if (countdown && countdown !== 'N/A') {
      quotaStr = `${quotaPct}% (${countdown})`;
    } else {
      quotaStr = `${quotaPct}%`;
    }
  }

  const modelPrefix = modelInfo.displayName
    ? `${MAGENTA}${BOLD}${modelInfo.displayName}${RESET} ${DIM}·${RESET} `
    : '';

  return (
    `${CYAN}${BOLD}⚡ AG Tok${RESET} ` +
    modelPrefix +
    `${ctxColor}Ctx ${fmtK(inTok)} in / ${fmtK(outTok)} out (${usedPct}%)${RESET} ` +
    `${DIM}·${RESET} Total ${BOLD}${fmtK(totalTok)}${RESET} ` +
    `${DIM}·${RESET} Quota ${quotaColor}${BOLD}${quotaStr}${RESET}`
  );
}

/**
 * Safe `Stop` event hook handler execution logic.
 * Must ALWAYS return `{"decision":"stop"}` on stdout and exitCode `0`
 * so the Antigravity agent execution loop never enters an infinite continuation cycle.
 */
export function executeStopHookHandler(_stdinJson: string): { stdout: string; exitCode: number } {
  return {
    stdout: JSON.stringify({ decision: 'stop' }),
    exitCode: 0,
  };
}

/**
 * Generates the standalone Node.js `.mjs` script content for `agy` CLI statusline.
 * Upgraded with model name display, dynamic 1M/200k sublinear thresholds, and reset countdown.
 */
export function buildStandaloneCliStatuslineScript(): string {
  return `#!/usr/bin/env node
/**
 * Antigravity CLI (agy) Live Token & Quota Statusline Script (v2.0)
 * Generated by antigravity-live-token-hud
 *
 * Features:
 *  - Model name badge + automatic 1M / 200k sublinear threshold scaling
 *  - Active context (in / out / %) + total tokens
 *  - Remaining quota (%) + reset countdown ("사용 전" when untouched 100%)
 */
import fs from 'node:fs';

const RESET = '\\x1b[0m';
const BOLD = '\\x1b[1m';
const CYAN = '\\x1b[36m';
const GREEN = '\\x1b[32m';
const YELLOW = '\\x1b[33m';
const RED = '\\x1b[31m';
const DIM = '\\x1b[2m';
const MAGENTA = '\\x1b[35m';

function fmtK(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(Math.round(n));
}

function inferModelMaxTokens(modelName) {
  const lower = String(modelName || '').toLowerCase();
  const mMatch = /\\b(\\d+(?:\\.\\d+)?)m\\b/i.exec(lower);
  if (mMatch) return Math.round(Number(mMatch[1]) * 1000000);
  const kMatch = /\\b(\\d+)k\\b/i.exec(lower);
  if (kMatch) {
    const kVal = Number(kMatch[1]);
    if (kVal >= 32 && kVal <= 2000) return Math.round(kVal * 1000);
  }
  if (/(gemini[- ]4|neon|carbon|argon|hydrogen|orchestrator|gemini[- ]3|gemini[- ]2\\.[05]|gemini[- ]1\\.5|fable|5[._-][125]|4[._-][67]|opus-5|sonnet-5|haiku-5)/.test(lower)) {
    return 1000000;
  }
  return 200000;
}

function computeThresholds(maxTokens, modelName) {
  const W = Math.max(32000, maxTokens);
  const lower = String(modelName || '').toLowerCase();
  let eff = 1.0;
  if (/(hydrogen|flash|haiku|mini|lite|-low|-minimal)/.test(lower)) eff = 0.75;
  else if (/(-xhigh|-max)/.test(lower)) eff = 1.10;
  else if (/(-medium|-med)/.test(lower)) eff = 0.90;

  let baseWarn, baseDanger;
  if (W <= 256000) {
    baseWarn = 0.72 * W;
    baseDanger = 0.90 * W;
    eff = Math.min(1.0, eff);
  } else {
    const scale = Math.pow(W / 1000000, 0.60);
    baseWarn = Math.min(0.72 * W, 250000 * scale);
    baseDanger = Math.min(0.90 * W, 380000 * scale);
  }
  const hardCapDanger = Math.max(10000, Math.round((0.92 * W) / 5000) * 5000);
  const danger = Math.min(hardCapDanger, Math.max(10000, Math.round((baseDanger * eff) / 5000) * 5000));
  const warn = Math.min(Math.max(10000, danger - 10000), Math.max(10000, Math.round((baseWarn * eff) / 5000) * 5000));
  return { warn, danger };
}

function formatCountdown(resetIso, quotaPct) {
  if (quotaPct >= 99.95) return '사용 전';
  if (!resetIso) return '';
  const targetMs = Date.parse(resetIso);
  if (Number.isNaN(targetMs) || targetMs < 946684800000) return '';
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return 'Resetting soon';
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return \`\${days}d \${hours}h\`;
  if (hours > 0) return \`\${hours}h \${mins}m\`;
  return \`\${Math.max(1, mins)}m\`;
}

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  raw = '{}';
}

let parsed = {};
try {
  const rawParsed = JSON.parse(raw || '{}');
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    process.stdout.write(\`\${CYAN}\${BOLD}[AG HUD]\${RESET} \${DIM}Ctx: N/A | Quota: N/A\${RESET}\\n\`);
    process.exit(0);
  }
  parsed = rawParsed;
} catch {
  process.stdout.write(\`\${CYAN}\${BOLD}[AG HUD]\${RESET} \${DIM}Ctx: N/A | Quota: N/A\${RESET}\\n\`);
  process.exit(0);
}

const cw = parsed.context_window || {};
const inTok = typeof cw.total_input_tokens === 'number' ? cw.total_input_tokens : 0;
const outTok = typeof cw.total_output_tokens === 'number' ? cw.total_output_tokens : 0;
const totalTok = inTok + outTok;

let modelId = '';
let modelDisp = '';
if (typeof parsed.model === 'string') {
  modelId = parsed.model.trim();
  modelDisp = modelId;
} else if (parsed.model && typeof parsed.model === 'object') {
  modelId = String(parsed.model.id || parsed.model.name || '').trim();
  modelDisp = String(parsed.model.display_name || parsed.model.displayName || parsed.model.name || modelId).trim();
}

const maxTok = typeof cw.max_tokens === 'number' && cw.max_tokens >= 8192
  ? cw.max_tokens
  : typeof cw.context_window_size === 'number' && cw.context_window_size >= 8192
  ? cw.context_window_size
  : inferModelMaxTokens(modelId || modelDisp);
const th = computeThresholds(maxTok, modelId || modelDisp);
const usedPct = typeof cw.used_percentage === 'number'
  ? Math.max(0, Math.min(100, cw.used_percentage))
  : Math.min(100, Math.round((totalTok / Math.max(1, maxTok)) * 100));

const ctxColor = totalTok >= th.danger || usedPct >= 85 ? RED : totalTok >= th.warn || usedPct >= 65 ? YELLOW : GREEN;

let rawQuotaPct = null;
let resetIso = '';
if (typeof parsed.quota === 'number') {
  rawQuotaPct = parsed.quota;
} else if (parsed.quota && typeof parsed.quota === 'object') {
  if (typeof parsed.quota.remaining_percentage === 'number') {
    rawQuotaPct = parsed.quota.remaining_percentage;
  } else if (typeof parsed.quota.remainingPercentage === 'number') {
    rawQuotaPct = parsed.quota.remainingPercentage;
  }
  resetIso = parsed.quota.reset_time || parsed.quota.resetTime || '';
}

function fmtQuotaPct(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0.5) return 0;
  return Math.min(100, Math.round(pct));
}

const quotaPct = rawQuotaPct !== null ? fmtQuotaPct(rawQuotaPct) : null;
const quotaColor = quotaPct === null ? DIM : quotaPct <= 15 ? RED : quotaPct <= 40 ? YELLOW : GREEN;
const countdown = rawQuotaPct !== null ? formatCountdown(resetIso, rawQuotaPct) : '';
const quotaStr = quotaPct !== null ? (countdown ? \`\${quotaPct}% (\${countdown})\` : \`\${quotaPct}%\`) : 'N/A';
const modelSeg = modelDisp ? \`\${MAGENTA}\${BOLD}\${modelDisp}\${RESET} \${DIM}·\${RESET} \` : '';

process.stdout.write(
  \`\${CYAN}\${BOLD}⚡ AG Tok\${RESET} \` +
  modelSeg +
  \`\${ctxColor}Ctx \${fmtK(inTok)} in / \${fmtK(outTok)} out (\${usedPct}%)\${RESET} \` +
  \`\${DIM}·\${RESET} Total \${BOLD}\${fmtK(totalTok)}\${RESET} \` +
  \`\${DIM}·\${RESET} Quota \${quotaColor}\${BOLD}\${quotaStr}\${RESET}\\n\`
);
process.exit(0);
`;
}

/**
 * Generates the safe `Stop` hook script (`stop-hook-hud.mjs`) that records turn completion
 * and strictly outputs `{"decision":"stop"}` with exit code `0`.
 */
export function buildSafeStopHookScript(): string {
  return `#!/usr/bin/env node
/**
 * Antigravity Safe Stop Hook Handler (stop-hook-hud.mjs)
 * Reads camelCase hook payload on stdin (conversationId, transcriptPath, etc.)
 * and ALWAYS outputs {"decision":"stop"} with exit code 0 to prevent infinite agent loops.
 */
import fs from 'node:fs';

try {
  // Drain stdin safely
  fs.readFileSync(0, 'utf8');
} catch {
  // Ignore stdin read errors
}

process.stdout.write(JSON.stringify({ decision: 'stop' }) + '\\n');
process.exit(0);
`;
}

/**
 * Builds a safe `hooks.json` template conforming to the official Antigravity Hooks specification.
 */
export function buildSafeHooksJsonTemplate(stopHookScriptPath: string): string {
  const normalizedPath = stopHookScriptPath.replace(/\\/g, '/');
  const config = {
    'antigravity-token-hud': {
      enabled: true,
      Stop: [
        {
          type: 'command',
          command: `node "${normalizedPath}"`,
          timeout: 10,
        },
      ],
    },
  };
  return JSON.stringify(config, null, 2) + '\n';
}

function formatBackupTimestamp(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Safely writes a file after backing up any existing file at `targetPath`
 * to a timestamped `${targetPath}.${YYYYMMDD-HHmmss}.bak` file (never overwrites prior backups).
 */
export function writeFileWithMandatoryBackup(
  targetPath: string,
  content: string,
  now: Date = new Date()
): { writtenPath: string; backupPath: string | null } {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let backupPath: string | null = null;
  if (fs.existsSync(targetPath)) {
    const stamp = formatBackupTimestamp(now);
    let candidate = `${targetPath}.${stamp}.bak`;
    let seq = 1;
    while (fs.existsSync(candidate)) {
      candidate = `${targetPath}.${stamp}-${seq}.bak`;
      seq++;
    }
    backupPath = candidate;
    fs.copyFileSync(targetPath, backupPath);
  }

  fs.writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o755 });
  return { writtenPath: targetPath, backupPath };
}
