import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StringDecoder } from 'string_decoder';
import { spawn, execFile } from 'child_process';
import {
  ExtraCreditsInfo,
  ModelQuotaBucket,
  ModelQuotaGroup,
  QuotaGroupSummary,
  QuotaHealthStatus,
  QuotaModelCatalogEntry,
  QuotaSnapshot,
  QuotaWindowType,
} from './types';
import {
  expandHomeTilde,
  LocalAntigravityServerClient,
  LocalServerLogger,
  parseLanguageServerCommandLine,
} from './LocalAntigravityServer';
import {
  MIN_VALID_RESET_EPOCH_SECONDS,
  UNUSED_FULL_THRESHOLD_PCT,
  WEEKLY_BOTTLENECK_THRESHOLD_PCT,
  EXHAUSTED_QUOTA_THRESHOLD_PCT,
  clampPct,
  fractionToRemaining,
  isQuotaExhausted,
  formatQuotaDisplayPct,
  isUnusedFullQuota,
  isWeeklyBottleneckForBuckets,
  normalizeIsoTimestamp,
  formatResetCountdown,
  buildAntigravityExtraCredits,
} from '../shared/hudCore';

export {
  parseLanguageServerCommandLine,
  MIN_VALID_RESET_EPOCH_SECONDS,
  UNUSED_FULL_THRESHOLD_PCT,
  WEEKLY_BOTTLENECK_THRESHOLD_PCT,
  EXHAUSTED_QUOTA_THRESHOLD_PCT,
  clampPct,
  fractionToRemaining,
  isQuotaExhausted,
  formatQuotaDisplayPct,
  isUnusedFullQuota,
  isWeeklyBottleneckForBuckets,
  normalizeIsoTimestamp,
  formatResetCountdown,
  buildAntigravityExtraCredits,
};

const AGY_AUTH_PROMPT_MARKERS: readonly string[] = [
  'authentication required',
  'please visit the url to log in',
  'visit the following url',
  'open the following url',
  'enter the authorization code',
  'accounts.google.com/o/oauth2',
  'waiting for authentication',
  'please sign in',
];

const TRANSIENT_NETWORK_TOKENS: readonly string[] = [
  'dial tcp',
  'no such host',
  'getaddrinfo',
  'connection refused',
  'connection reset',
  'connection closed',
  'connectex',
  'wsarecv',
  'wsasend',
  'network is unreachable',
  'network is down',
  'no route to host',
  'host is down',
  'server misbehaving',
  'temporary failure in name resolution',
  'name resolution',
  'lookup ',
  'i/o timeout',
  'context deadline exceeded',
  'timed out',
  'timeout',
  'tls handshake',
];

const TRANSIENT_EOF_RE = /\beof\b/i;
const GOOGLE_SECRET_RE =
  /(?:ya29\.[A-Za-z0-9._-]{8,}|1\/\/[A-Za-z0-9._-]{8,}|GOCSPX-[A-Za-z0-9._-]{8,})/g;
const BEARER_SECRET_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi;
const AGY_GPT_MODEL_RE = /\b(?:gpt|openai|oss-120b|o[134])\b/i;
const EFFORT_CANONICAL: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  med: 'Medium',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  thinking: 'Thinking',
  default: 'Default',
};
const EFFORT_ORDER: Record<string, number> = {
  Minimal: 0,
  Low: 1,
  Medium: 2,
  High: 3,
  XHigh: 4,
  Max: 5,
  Thinking: 6,
  Default: 7,
};
const EFFORT_TOKEN_RE = /\b(minimal|low|medium|med|high|xhigh|max|default|thinking)\b/gi;
const EFFORT_ID_SUFFIX_RE =
  /^([a-zA-Z0-9._-]+?)[-_/:](minimal|low|medium|med|high|xhigh|max|default|thinking)$/i;
const EFFORT_PAREN_SUFFIX_RE =
  /^(.*?)\s*\(\s*(minimal|low|medium|med|high|xhigh|max|default|thinking)\s*\)\s*$/i;
const AGY_WINDOW_ORDER: Record<string, number> = {
  '5시간': 0,
  일간: 1,
  주간: 2,
  월간: 3,
};
const AGY_PAREN_SUFFIX_RE = /^(.+?)\s*\(([^)]+)\)$/;
const AGY_PURE_WINDOW_RE =
  /^(?:5h|5-?hour(?:\s+limit)?(?:\s+remaining)?|five\s+hour(?:\s+limit)?(?:\s+remaining)?|weekly(?:\s+limit)?(?:\s+remaining)?|7d|daily|monthly|5시간|주간|일간|월간)$/i;
const AGY_WINDOW_SUFFIX_START_RE =
  /^(?:[·(\-]|(?:5h|5-?hour|five\s+hour|weekly|7d|daily|monthly|5시간|주간|일간|월간)\b)/i;

export interface SubprocessExecResult {
  returncode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  authPromptDetected?: boolean;
}

export type AgySubprocessRunner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
) => Promise<SubprocessExecResult>;

export function safeTruncatedErrorBody(text: string, maxLen: number = 300): string {
  let cleaned = (text || '').replace(/\s+/g, ' ').trim();
  cleaned = cleaned.replace(GOOGLE_SECRET_RE, 'google-token-***');
  cleaned = cleaned.replace(BEARER_SECRET_RE, 'Bearer ***');
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen)}...`;
}

export function containsAuthPrompt(text: string): boolean {
  if (!text) {
    return false;
  }
  const lower = text.toLowerCase();
  return AGY_AUTH_PROMPT_MARKERS.some((marker) => lower.includes(marker));
}

export function isTransientNetworkError(message: string): boolean {
  if (!message) {
    return false;
  }
  const lower = message.toLowerCase();
  return (
    TRANSIENT_NETWORK_TOKENS.some((tok) => lower.includes(tok)) || TRANSIENT_EOF_RE.test(lower)
  );
}

/**
 * Classifies CLI failures.
 * CRITICAL: Transient network/DNS errors MUST be checked BEFORE auth markers,
 * because DNS errors for `oauth2.googleapis.com` contain the substring "oauth"!
 */
export function classifyCliFailure(message: string): QuotaHealthStatus {
  const lower = (message || '').toLowerCase();
  if (isTransientNetworkError(lower)) {
    return 'ERROR';
  }
  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return 'RATE_LIMITED';
  }
  if (
    containsAuthPrompt(lower) ||
    [
      'not logged in',
      'sign in',
      'login',
      'log in',
      'unauthenticated',
      'unauthorized',
      'authentication',
      'auth failed',
      'auth error',
      'oauth',
      'credentials',
      'token expired',
      'invalid_grant',
    ].some((marker) => lower.includes(marker))
  ) {
    return 'REAUTH_REQUIRED';
  }
  return 'ERROR';
}

/**
 * Extracts a JSON object from stdout even if preceded/followed by non-JSON CLI log lines.
 */
export function decodeJsonObjectFromOutput(stdout: string): Record<string, unknown> | null {
  const text = (stdout || '').trim();
  if (!text) {
    return null;
  }
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fall through to balanced-brace scanner
  }

  let firstObj: Record<string, unknown> | null = null;
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const obj = JSON.parse(candidate);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
              const rec = obj as Record<string, unknown>;
              if (!firstObj) {
                firstObj = rec;
              }
              if ('command' in rec || 'status' in rec || 'response' in rec) {
                return rec;
              }
            }
          } catch {
            // Keep scanning
          }
          start = i;
          break;
        }
      }
    }
  }
  return firstObj;
}

function slugifyBucketId(rawId: string): string {
  const slug = rawId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `ag-${slug}` : 'ag-model';
}

function mapAgyWindow(rawWindow: unknown): QuotaWindowType {
  if (typeof rawWindow !== 'string') {
    return 'UNKNOWN';
  }
  const token = rawWindow.trim().toLowerCase();
  if (['5h', '5_hour', 'five_hour', 'rolling_5h'].includes(token)) {
    return 'ROLLING_5H';
  }
  if (['weekly', '7d', '7_day', 'weekly_7d'].includes(token)) {
    return 'WEEKLY_7D';
  }
  if (['daily', '1d', '24h'].includes(token)) {
    return 'DAILY';
  }
  if (['monthly', '30d'].includes(token)) {
    return 'MONTHLY';
  }
  return 'UNKNOWN';
}

function inferWindowFromLabel(label: string): QuotaWindowType {
  const lower = (label || '').toLowerCase();
  if (lower.includes('five hour') || lower.includes('5-hour') || lower.includes('5h') || lower.includes('5시간')) {
    return 'ROLLING_5H';
  }
  if (lower.includes('weekly') || lower.includes('7-day') || lower.includes('7d') || lower.includes('주간')) {
    return 'WEEKLY_7D';
  }
  if (lower.includes('daily') || lower.includes('일간')) {
    return 'DAILY';
  }
  if (lower.includes('monthly') || lower.includes('월간')) {
    return 'MONTHLY';
  }
  return 'UNKNOWN';
}

function agyWindowLabelKo(window: QuotaWindowType): string {
  switch (window) {
    case 'ROLLING_5H':
      return '5시간';
    case 'WEEKLY_7D':
      return '주간';
    case 'DAILY':
      return '일간';
    case 'MONTHLY':
      return '월간';
    default:
      return '기타';
  }
}

function sortAgyWindowLabels(labels: string[]): string[] {
  const deduped = Array.from(new Set(labels.filter(Boolean)));
  return deduped.sort(
    (a, b) => (AGY_WINDOW_ORDER[a] ?? 99) - (AGY_WINDOW_ORDER[b] ?? 99) || a.localeCompare(b)
  );
}

function formatAgyBucketDisplayName(groupName: string, bucketName: string): string {
  const cleanGroup = groupName.trim();
  const cleanBucket = bucketName.trim();
  if (!cleanGroup) {
    return cleanBucket || 'Antigravity Quota';
  }
  if (!cleanBucket) {
    return cleanGroup;
  }
  if (cleanBucket.toLowerCase().includes(cleanGroup.toLowerCase())) {
    return cleanBucket;
  }
  return `${cleanGroup} · ${cleanBucket}`;
}

function parseRemainingFraction(rawFraction: unknown): number | null {
  if (rawFraction === null || rawFraction === undefined) {
    return 0.0;
  }
  if (typeof rawFraction === 'boolean') {
    return null;
  }
  const val = Number(rawFraction);
  if (!Number.isFinite(val)) {
    return null;
  }
  return fractionToRemaining(val);
}

function canonicalAgyTsvBucketId(
  groupName: string,
  bucketName: string,
  window: QuotaWindowType,
  idx: number,
  seenIds: Set<string>
): string {
  const combined = `${groupName} ${bucketName}`.toLowerCase();
  const winSuffix =
    window === 'ROLLING_5H'
      ? '5h'
      : window === 'WEEKLY_7D'
      ? 'weekly'
      : window === 'DAILY'
      ? 'daily'
      : window === 'MONTHLY'
      ? 'monthly'
      : '';
  let base: string;
  if (combined.includes('argon')) {
    base = `ag-gemini-argon-wtu-${winSuffix || 'weekly'}`;
  } else if (['claude', 'gpt', '3p'].some((tok) => combined.includes(tok))) {
    base = winSuffix ? `ag-3p-${winSuffix}` : slugifyBucketId(`3p-${bucketName}`);
  } else if (combined.includes('gemini')) {
    base = winSuffix ? `ag-gemini-${winSuffix}` : slugifyBucketId(`gemini-${bucketName}`);
  } else {
    base = slugifyBucketId(`${groupName}-${bucketName}`);
  }
  let bid = base;
  if (seenIds.has(bid)) {
    bid = `${base}-${idx}`;
  }
  seenIds.add(bid);
  return bid;
}

/**
 * Parses `agy -p "/usage" --output-format json` into normalized ModelQuotaBuckets.
 * Mirrors QuotaHub's `parse_agy_usage_json` 1:1.
 */
export function parseAgyUsageJson(
  payload: unknown,
  nowMs: number = Date.now()
): ModelQuotaBucket[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const root = payload as Record<string, unknown>;
  const buckets: ModelQuotaBucket[] = [];

  const commandObj =
    root.command && typeof root.command === 'object'
      ? (root.command as Record<string, unknown>)
      : null;
  const dataObj =
    commandObj?.data && typeof commandObj.data === 'object'
      ? (commandObj.data as Record<string, unknown>)
      : null;
  const groups = Array.isArray(dataObj?.groups) ? dataObj.groups : null;

  if (groups) {
    groups.forEach((groupRaw, gIdx) => {
      if (!groupRaw || typeof groupRaw !== 'object') {
        return;
      }
      const group = groupRaw as Record<string, unknown>;
      const groupName = String(group.name ?? '').trim();
      const rawBuckets = Array.isArray(group.buckets) ? group.buckets : null;
      if (!rawBuckets) {
        return;
      }
      rawBuckets.forEach((itemRaw, bIdx) => {
        if (!itemRaw || typeof itemRaw !== 'object') {
          return;
        }
        const item = itemRaw as Record<string, unknown>;
        let resetAt = normalizeIsoTimestamp(item.reset_time);
        const rawFraction = item.remaining_fraction;
        if ((rawFraction === null || rawFraction === undefined) && resetAt === null) {
          return;
        }
        const remainingPct = parseRemainingFraction(rawFraction);
        if (remainingPct === null) {
          return;
        }
        const unusedFull = isUnusedFullQuota(remainingPct);
        if (unusedFull) {
          resetAt = null;
        }
        const rawId = String(
          item.id || `${groupName}-${String(item.name ?? bIdx)}-${gIdx}`
        ).trim();
        const rawName = String(item.name || rawId).trim();
        let window = mapAgyWindow(item.window);
        if (window === 'UNKNOWN') {
          window = inferWindowFromLabel(rawName);
        }
        buckets.push({
          bucketId: slugifyBucketId(rawId),
          displayName: formatAgyBucketDisplayName(groupName, rawName),
          remainingPct,
          windowType: window,
          resetAt,
          resetCountdown: formatResetCountdown(resetAt, nowMs, unusedFull),
          isUnusedFull: unusedFull,
        });
      });
    });
  }

  if (buckets.length > 0) {
    return buckets;
  }

  // Fallback: TSV lines in `payload.response`
  const rawResponse = root.response;
  if (typeof rawResponse === 'string' && rawResponse.trim().length > 0) {
    const seenTsvIds = new Set<string>();
    const lines = rawResponse.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const parts = line.split('\t').map((p) => p.trim());
      if (parts.length < 3) {
        return;
      }
      const [groupName, bucketName, pctText] = parts;
      const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(pctText);
      if (!pctMatch) {
        return;
      }
      const remainingPct = clampPct(Number(pctMatch[1]));
      let resetAt = parts.length >= 4 ? normalizeIsoTimestamp(parts[3]) : null;
      const unusedFull = isUnusedFullQuota(remainingPct);
      if (unusedFull) {
        resetAt = null;
      }
      const window = inferWindowFromLabel(bucketName);
      buckets.push({
        bucketId: canonicalAgyTsvBucketId(groupName, bucketName, window, idx, seenTsvIds),
        displayName: formatAgyBucketDisplayName(groupName, bucketName),
        remainingPct,
        windowType: window,
        resetAt,
        resetCountdown: formatResetCountdown(resetAt, nowMs, unusedFull),
        isUnusedFull: unusedFull,
      });
    });
  }

  return buckets;
}

function canonicalEffort(raw: string): string {
  const clean = (raw || '').trim();
  if (!clean) {
    return '';
  }
  return EFFORT_CANONICAL[clean.toLowerCase()] ?? clean.charAt(0).toUpperCase() + clean.slice(1);
}

function sortEffortVariants(efforts: string[]): string[] {
  const canon = Array.from(
    new Set(efforts.filter((e) => e && e.trim()).map((e) => canonicalEffort(e)))
  );
  return canon.sort(
    (a, b) => (EFFORT_ORDER[a] ?? 99) - (EFFORT_ORDER[b] ?? 99) || a.localeCompare(b)
  );
}

function isEffortOnlyCell(text: string): boolean {
  const tokens = text
    .trim()
    .split(/[,/|·\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => t.toLowerCase() in EFFORT_CANONICAL);
}

export function deriveAgy3pGroupName(
  rawGroupName: string,
  models?: QuotaModelCatalogEntry[],
  description: string = ''
): string {
  const joined =
    models && models.length > 0
      ? models.map((m) => `${m.modelId} ${m.displayName}`.toLowerCase()).join(' ')
      : `${rawGroupName} ${description}`.toLowerCase();
  const hasClaude = ['claude', 'opus', 'sonnet', 'haiku', 'fable'].some((tok) =>
    joined.includes(tok)
  );
  const hasGpt = AGY_GPT_MODEL_RE.test(joined);
  if (hasClaude && hasGpt) {
    return 'Claude/GPT';
  }
  if (hasClaude) {
    return 'Claude';
  }
  if (hasGpt) {
    return 'GPT';
  }
  return (rawGroupName || '').trim() || 'Claude';
}

function normalizeAgyGroupIdAndName(
  groupName: string,
  bucketIds: string[],
  models?: QuotaModelCatalogEntry[],
  description: string = ''
): [string, string] {
  const clean = groupName.trim();
  const lower = clean.toLowerCase();
  const joinedBids = bucketIds.join(' ').toLowerCase();
  if (lower.includes('argon') || joinedBids.includes('argon')) {
    return ['ag-argon', clean || 'Gemini 4 Argon'];
  }
  if (lower.includes('claude') || lower.includes('gpt') || joinedBids.includes('3p')) {
    return ['ag-3p', deriveAgy3pGroupName(clean, models, description)];
  }
  if (lower.includes('gemini') || joinedBids.includes('ag-gemini')) {
    return ['ag-gemini', 'Gemini Models'];
  }
  const slug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return [slug ? `ag-${slug}` : 'ag-group', clean || 'Antigravity'];
}

function extractModelsFromAgyDescription(description: string): QuotaModelCatalogEntry[] {
  const text = (description || '').trim();
  if (!text) {
    return [];
  }
  const cleaned = text
    .replace(
      /^(?:models?\s+(?:within|in)\s+this\s+group|includes?|models?|shared(?:\s+quota)?(?:\s+for)?|covers?)\s*:?\s*/i,
      ''
    )
    .trim()
    .replace(/\.+$/, '');
  if (!cleaned) {
    return [];
  }
  const rawParts = cleaned.split(/\s*(?:,|·|•|\||\band\b)\s*/i);
  const models: QuotaModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    let candidate = part.replace(/^[\s.;-]+|[\s.;-]+$/g, '');
    if (
      candidate.startsWith('(') &&
      candidate.endsWith(')') &&
      (candidate.match(/\(/g) || []).length === 1
    ) {
      candidate = candidate.slice(1, -1).trim();
    }
    if (!candidate || candidate.length < 3 || candidate.length > 80) {
      continue;
    }
    const lowerC = candidate.toLowerCase();
    if (
      ['quota', 'limit', 'resets', 'usage', 'shared across', 'remaining'].some((skip) =>
        lowerC.includes(skip)
      )
    ) {
      continue;
    }
    const mid = lowerC.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!mid || seen.has(mid)) {
      continue;
    }
    seen.add(mid);
    models.push({
      modelId: mid,
      displayName: candidate,
      family: candidate.split(/\s+/)[0] ?? '',
      effortVariants: [],
    });
  }
  return models;
}

export function parseAgyUsageGroups(payload: unknown): QuotaGroupSummary[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const root = payload as Record<string, unknown>;
  const commandObj =
    root.command && typeof root.command === 'object'
      ? (root.command as Record<string, unknown>)
      : null;
  const dataObj =
    commandObj?.data && typeof commandObj.data === 'object'
      ? (commandObj.data as Record<string, unknown>)
      : null;
  const groups = Array.isArray(dataObj?.groups) ? dataObj.groups : null;
  if (!groups) {
    return [];
  }

  const parsedGroups: QuotaGroupSummary[] = [];
  groups.forEach((groupRaw, gIdx) => {
    if (!groupRaw || typeof groupRaw !== 'object') {
      return;
    }
    const group = groupRaw as Record<string, unknown>;
    const groupName = String(group.name ?? '').trim();
    const description = String(group.description ?? '').trim();
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const bucketIds: string[] = [];
    const windowLabels: string[] = [];

    rawBuckets.forEach((itemRaw, bIdx) => {
      if (!itemRaw || typeof itemRaw !== 'object') {
        return;
      }
      const item = itemRaw as Record<string, unknown>;
      const rawId = String(item.id || `${groupName}-${String(item.name ?? bIdx)}-${gIdx}`).trim();
      const rawName = String(item.name || rawId).trim();
      const bid = slugifyBucketId(rawId);
      if (!bucketIds.includes(bid)) {
        bucketIds.push(bid);
      }
      let win = mapAgyWindow(item.window);
      if (win === 'UNKNOWN') {
        win = inferWindowFromLabel(rawName);
      }
      const wlabel = agyWindowLabelKo(win);
      if (!windowLabels.includes(wlabel)) {
        windowLabels.push(wlabel);
      }
    });

    const models: QuotaModelCatalogEntry[] = [];
    const seenIds = new Set<string>();
    const rawModels = Array.isArray(group.models) ? group.models : [];
    for (const m of rawModels) {
      if (typeof m === 'string' && m.trim()) {
        const disp = m.trim();
        const mid = disp.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        if (mid && !seenIds.has(mid)) {
          seenIds.add(mid);
          models.push({
            modelId: mid,
            displayName: disp,
            family: disp.split(/\s+/)[0] ?? '',
            effortVariants: [],
          });
        }
      } else if (m && typeof m === 'object') {
        const mo = m as Record<string, unknown>;
        const disp = String(mo.display_name ?? mo.displayName ?? mo.name ?? mo.id ?? '').trim();
        const mid =
          String(mo.id ?? mo.model_id ?? '').trim() ||
          disp.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const rawEfforts = Array.isArray(mo.effort_variants)
          ? mo.effort_variants
          : Array.isArray(mo.efforts)
          ? mo.efforts
          : [];
        const efforts = sortEffortVariants(
          rawEfforts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
        );
        if (mid && !seenIds.has(mid)) {
          seenIds.add(mid);
          models.push({
            modelId: mid,
            displayName: disp || mid,
            family: (disp || mid).split(/\s+/)[0] ?? '',
            effortVariants: efforts,
          });
        }
      }
    }

    for (const dm of extractModelsFromAgyDescription(description)) {
      if (!seenIds.has(dm.modelId)) {
        seenIds.add(dm.modelId);
        models.push(dm);
      }
    }

    const [groupId, displayGroupName] = normalizeAgyGroupIdAndName(
      groupName,
      bucketIds,
      models,
      description
    );

    parsedGroups.push({
      groupId,
      groupName: displayGroupName,
      description: description.slice(0, 240),
      windowLabels: sortAgyWindowLabels(windowLabels),
      bucketIds,
      models,
      isWeeklyBottleneck: false,
    });
  });

  return parsedGroups;
}

export function parseAgyModelsOutput(rawOutput: string): QuotaModelCatalogEntry[] {
  const text = (rawOutput || '').trim();
  if (!text) {
    return [];
  }

  // 1. Try JSON first
  try {
    const parsedJson = JSON.parse(text);
    let rawList: unknown[] = [];
    if (Array.isArray(parsedJson)) {
      rawList = parsedJson;
    } else if (parsedJson && typeof parsedJson === 'object') {
      const obj = parsedJson as Record<string, unknown>;
      for (const k of ['models', 'data', 'items']) {
        if (Array.isArray(obj[k])) {
          rawList = obj[k] as unknown[];
          break;
        }
      }
    }
    if (rawList.length > 0) {
      const byBase = new Map<string, QuotaModelCatalogEntry>();
      for (const item of rawList) {
        let rawMid = '';
        let rawDisp = '';
        let maxTokens: number | undefined;
        const itemEfforts: string[] = [];
        if (typeof item === 'string' && item.trim()) {
          rawMid = item.trim();
          rawDisp = rawMid;
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          rawMid = String(rec.id ?? rec.model_id ?? rec.name ?? '').trim();
          rawDisp = String(rec.display_name ?? rec.displayName ?? rec.label ?? rawMid).trim();
          const rawMax = rec.max_tokens ?? rec.maxTokens ?? rec.context_window;
          if (typeof rawMax === 'number' && rawMax >= 8192) {
            maxTokens = Math.round(rawMax);
          }
          const rawEffs =
            rec.effort_variants ?? rec.efforts ?? rec.thinking_levels ?? rec.reasoning_efforts;
          if (Array.isArray(rawEffs)) {
            for (const e of rawEffs) {
              if (typeof e === 'string' && e.trim()) {
                itemEfforts.push(e.trim());
              }
            }
          }
        }
        if (!rawMid) {
          continue;
        }

        let baseIdRaw = rawMid;
        const pParen = EFFORT_PAREN_SUFFIX_RE.exec(baseIdRaw);
        if (pParen) {
          baseIdRaw = pParen[1].trim();
          itemEfforts.push(canonicalEffort(pParen[2]));
        } else {
          const pSfx = EFFORT_ID_SUFFIX_RE.exec(baseIdRaw);
          if (pSfx) {
            baseIdRaw = pSfx[1].trim();
            itemEfforts.push(canonicalEffort(pSfx[2]));
          }
        }

        let cleanDisp = rawDisp || baseIdRaw;
        const dParen = EFFORT_PAREN_SUFFIX_RE.exec(cleanDisp);
        if (dParen && dParen[1].trim()) {
          cleanDisp = dParen[1].trim();
          itemEfforts.push(canonicalEffort(dParen[2]));
        }

        const normId = baseIdRaw
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
        if (!normId) {
          continue;
        }

        const sortedEfforts = sortEffortVariants(itemEfforts);
        const existing = byBase.get(normId);
        if (!existing) {
          byBase.set(normId, {
            modelId: normId,
            displayName: cleanDisp || normId,
            effortVariants: sortedEfforts,
            maxTokens,
          });
        } else {
          existing.effortVariants = sortEffortVariants([
            ...existing.effortVariants,
            ...sortedEfforts,
          ]);
          if (existing.displayName === normId && cleanDisp && cleanDisp !== normId) {
            existing.displayName = cleanDisp;
          }
          if (!existing.maxTokens && maxTokens) {
            existing.maxTokens = maxTokens;
          }
        }
      }
      if (byBase.size > 0) {
        return Array.from(byBase.values());
      }
    }
  } catch {
    // Fall through to TSV/text parsing
  }

  // 2. CLI TSV / table / bullet lines
  const byBaseId = new Map<string, QuotaModelCatalogEntry>();
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || /^[-=─━+|]+$/.test(line)) {
      continue;
    }
    const lowerLine = line.toLowerCase();
    if (
      ['model', 'available models', 'id ', 'name ', 'usage:'].some((pfx) =>
        lowerLine.startsWith(pfx)
      )
    ) {
      continue;
    }
    line = line.replace(/^[*\-•]\s+/, '').trim();
    const cols = line
      .split(/\t+|\s{2,}/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (cols.length === 0) {
      continue;
    }
    const primary = cols[0];
    if (primary.length < 3 || primary.startsWith('(')) {
      continue;
    }

    const efforts: string[] = [];
    let baseIdRaw = primary;
    const pParen = EFFORT_PAREN_SUFFIX_RE.exec(baseIdRaw);
    if (pParen) {
      baseIdRaw = pParen[1].trim();
      efforts.push(canonicalEffort(pParen[2]));
    } else {
      const pSfx = EFFORT_ID_SUFFIX_RE.exec(baseIdRaw);
      if (pSfx) {
        baseIdRaw = pSfx[1].trim();
        efforts.push(canonicalEffort(pSfx[2]));
      }
    }

    let disp = baseIdRaw;
    if (cols.length >= 2) {
      const col1 = cols[1];
      const c1Paren = EFFORT_PAREN_SUFFIX_RE.exec(col1);
      if (c1Paren) {
        if (c1Paren[1].trim()) {
          disp = c1Paren[1].trim();
        }
        efforts.push(canonicalEffort(c1Paren[2]));
      } else if (isEffortOnlyCell(col1)) {
        for (const match of col1.matchAll(EFFORT_TOKEN_RE)) {
          efforts.push(canonicalEffort(match[1]));
        }
      } else if (col1.length <= 80) {
        disp = col1;
      }
    }
    if (cols.length >= 3) {
      for (const extraCol of cols.slice(2)) {
        for (const match of extraCol.matchAll(EFFORT_TOKEN_RE)) {
          efforts.push(canonicalEffort(match[1]));
        }
      }
    }

    const normId = baseIdRaw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!normId) {
      continue;
    }

    const sortedEfforts = sortEffortVariants(efforts);
    const existing = byBaseId.get(normId);
    if (!existing) {
      byBaseId.set(normId, {
        modelId: normId,
        displayName: disp,
        effortVariants: sortedEfforts,
      });
    } else {
      existing.effortVariants = sortEffortVariants([...existing.effortVariants, ...sortedEfforts]);
      if (existing.displayName === normId && disp && disp !== normId) {
        existing.displayName = disp;
      }
    }
  }

  return Array.from(byBaseId.values());
}

function modelNameKey(text: string): string {
  let cleaned = (text || '').trim();
  const mParen = EFFORT_PAREN_SUFFIX_RE.exec(cleaned);
  if (mParen && mParen[1].trim()) {
    cleaned = mParen[1].trim();
  }
  return cleaned
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function mergeAgyModelsIntoGroups(
  groups: QuotaGroupSummary[],
  modelsCatalog: QuotaModelCatalogEntry[]
): QuotaGroupSummary[] {
  if (groups.length === 0 || modelsCatalog.length === 0) {
    return groups.map((g) => ({ ...g, models: g.models.map((m) => ({ ...m })) }));
  }

  const mergedGroups = groups.map((g) => ({
    ...g,
    models: g.models.map((m) => ({ ...m, effortVariants: [...m.effortVariants] })),
  }));
  const byGid = new Map<string, QuotaGroupSummary>();
  for (const g of mergedGroups) {
    byGid.set(g.groupId, g);
  }
  const confirmed = new Set<QuotaModelCatalogEntry>();

  const findExisting = (mid: string, disp: string): QuotaModelCatalogEntry | null => {
    const midKey = modelNameKey(mid);
    const dispKey = modelNameKey(disp);
    for (const grp of mergedGroups) {
      for (const m of grp.models) {
        const eMidKey = modelNameKey(m.modelId);
        const eDispKey = modelNameKey(m.displayName);
        if (midKey && (eMidKey === midKey || eDispKey === midKey)) {
          return m;
        }
        if (dispKey && (eDispKey === dispKey || eMidKey === dispKey)) {
          return m;
        }
      }
    }
    return null;
  };

  const inferTargetGroup = (mid: string, disp: string): QuotaGroupSummary | null => {
    const text = `${mid} ${disp}`.toLowerCase();
    if (text.includes('argon') && byGid.has('ag-argon')) {
      return byGid.get('ag-argon')!;
    }
    if (
      byGid.has('ag-3p') &&
      (['claude', 'opus', 'sonnet', 'haiku', 'fable'].some((tok) => text.includes(tok)) ||
        AGY_GPT_MODEL_RE.test(text))
    ) {
      return byGid.get('ag-3p')!;
    }
    if (text.includes('gemini') && byGid.has('ag-gemini')) {
      return byGid.get('ag-gemini')!;
    }
    return mergedGroups[0] ?? null;
  };

  for (const entry of modelsCatalog) {
    const mid = (entry.modelId || '').trim();
    const disp = (entry.displayName || mid).trim();
    const efforts = sortEffortVariants(entry.effortVariants || []);
    if (!mid) {
      continue;
    }

    const existing = findExisting(mid, disp);
    if (existing) {
      confirmed.add(existing);
      existing.effortVariants = sortEffortVariants([...existing.effortVariants, ...efforts]);
      if (entry.maxTokens && !existing.maxTokens) {
        existing.maxTokens = entry.maxTokens;
      }
      continue;
    }

    const target = inferTargetGroup(mid, disp);
    if (!target) {
      continue;
    }
    const newEntry: QuotaModelCatalogEntry = {
      modelId: mid,
      displayName: disp,
      family: disp.split(/\s+/)[0] ?? '',
      effortVariants: efforts,
      maxTokens: entry.maxTokens,
    };
    confirmed.add(newEntry);
    target.models.push(newEntry);
  }

  if (confirmed.size > 0) {
    for (const grp of mergedGroups) {
      grp.models = grp.models.filter((m) => confirmed.has(m));
      if (grp.groupId === 'ag-3p') {
        grp.groupName = deriveAgy3pGroupName(grp.groupName, grp.models, grp.description);
      }
    }
  }

  return mergedGroups;
}

export function syncBucketDisplayNamesWithGroups(
  buckets: ModelQuotaBucket[],
  quotaGroups: QuotaGroupSummary[]
): ModelQuotaBucket[] {
  if (buckets.length === 0 || quotaGroups.length === 0) {
    return buckets.map((b) => ({ ...b }));
  }

  const groupByBid = new Map<string, [string, string]>();
  for (const grp of quotaGroups) {
    const gname = (grp.groupName || '').trim();
    if (!gname) {
      continue;
    }
    for (const bid of grp.bucketIds) {
      if (bid) {
        groupByBid.set(bid, [grp.groupId, gname]);
      }
    }
  }

  if (groupByBid.size === 0) {
    return buckets.map((b) => ({ ...b }));
  }

  return buckets.map((rawBucket) => {
    const bucket = { ...rawBucket };
    const match = groupByBid.get(bucket.bucketId);
    if (!match) {
      return bucket;
    }
    const [gid, targetGroup] = match;
    const curDisp = (bucket.displayName || '').trim();
    if (!curDisp) {
      bucket.displayName = targetGroup;
      return bucket;
    }
    const startsWithTarget = curDisp.toLowerCase().startsWith(targetGroup.toLowerCase());
    const restAfter = startsWithTarget ? curDisp.slice(targetGroup.length).trimStart() : '';
    if (
      curDisp.toLowerCase() === targetGroup.toLowerCase() ||
      (startsWithTarget &&
        (curDisp.length === targetGroup.length || AGY_WINDOW_SUFFIX_START_RE.test(restAfter)) &&
        !(
          gid === 'ag-3p' &&
          curDisp.toLowerCase().includes('gpt') &&
          !targetGroup.toLowerCase().includes('gpt')
        ))
    ) {
      return bucket;
    }

    if (curDisp.includes(' · ')) {
      const suffix = curDisp.split(' · ').slice(1).join(' · ').trim();
      bucket.displayName = formatAgyBucketDisplayName(targetGroup, suffix);
    } else {
      const mParen = AGY_PAREN_SUFFIX_RE.exec(curDisp);
      if (mParen) {
        bucket.displayName = `${targetGroup} (${mParen[2].trim()})`;
      } else if (AGY_PURE_WINDOW_RE.test(curDisp)) {
        bucket.displayName = formatAgyBucketDisplayName(targetGroup, curDisp);
      } else {
        const mTail =
          /\b((?:5h|5-?hour|five\s+hour|weekly|7d|daily|monthly|5시간|주간|일간|월간).*)$/i.exec(
            curDisp
          );
        bucket.displayName = mTail
          ? formatAgyBucketDisplayName(targetGroup, mTail[1].trim())
          : targetGroup;
      }
    }
    return bucket;
  });
}

export function parseAgyCreditsJson(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const root = payload as Record<string, unknown>;
  const status = String(root.status ?? '').trim().toUpperCase();
  if (status && status !== 'SUCCESS') {
    return null;
  }
  const commandObj =
    root.command && typeof root.command === 'object'
      ? (root.command as Record<string, unknown>)
      : null;
  const dataObj =
    commandObj?.data && typeof commandObj.data === 'object'
      ? (commandObj.data as Record<string, unknown>)
      : null;
  if (dataObj) {
    const rawRem = dataObj.remaining_credits;
    if (rawRem !== null && rawRem !== undefined && typeof rawRem !== 'boolean') {
      const num = Math.round(Number(rawRem));
      if (Number.isFinite(num) && num >= 0) {
        return num;
      }
    }
  }
  if (typeof root.response === 'string') {
    const m = /remaining\s+credits\s*[:\t ]+([0-9,]+)/i.exec(root.response);
    if (m) {
      const parsed = parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Hydrates each group with its 5h & 7d buckets and flags weekly bottleneck (`<= 15%`).
 * Synthesizes groups from buckets if `groups` is empty (e.g. TSV fallback or local RPC).
 */
export function attachBucketsToGroups(
  buckets: ModelQuotaBucket[],
  groups: QuotaGroupSummary[]
): QuotaGroupSummary[] {
  const bucketById = new Map<string, ModelQuotaBucket>();
  for (const b of buckets) {
    bucketById.set(b.bucketId, b);
  }

  let workingGroups: QuotaGroupSummary[];
  if (groups.length > 0) {
    workingGroups = groups.map((g) => ({ ...g }));
  } else {
    const synth = new Map<string, QuotaGroupSummary>();
    for (const b of buckets) {
      const [gid, gname] = normalizeAgyGroupIdAndName(b.displayName, [b.bucketId]);
      let grp = synth.get(gid);
      if (!grp) {
        grp = {
          groupId: gid,
          groupName: gname,
          description: '',
          windowLabels: [],
          bucketIds: [],
          models: [],
          isWeeklyBottleneck: false,
        };
        synth.set(gid, grp);
      }
      if (!grp.bucketIds.includes(b.bucketId)) {
        grp.bucketIds.push(b.bucketId);
      }
      const wlabel = agyWindowLabelKo(b.windowType);
      if (!grp.windowLabels.includes(wlabel)) {
        grp.windowLabels.push(wlabel);
      }
    }
    workingGroups = Array.from(synth.values());
  }

  for (const grp of workingGroups) {
    const grpBuckets = grp.bucketIds
      .map((id) => bucketById.get(id))
      .filter((b): b is ModelQuotaBucket => Boolean(b));
    grp.bucket5h = grpBuckets.find((b) => b.windowType === 'ROLLING_5H');
    grp.bucket7d = grpBuckets.find((b) => b.windowType === 'WEEKLY_7D');
    grp.windowLabels = sortAgyWindowLabels(grp.windowLabels);
    grp.isWeeklyBottleneck = isWeeklyBottleneckForBuckets(grp.bucket5h, grp.bucket7d);
  }

  return workingGroups;
}

/**
 * Picks primary quota display bucket for HUD & Status Bar.
 * Matches active model family when provided, and prioritizes Weekly (`<= 15%`) bottleneck!
 */
export function selectPrimaryQuotaBucket(
  groups: QuotaGroupSummary[],
  buckets: ModelQuotaBucket[],
  activeModelId?: string
): {
  primaryGroup: QuotaGroupSummary | null;
  primaryBucket: ModelQuotaBucket | null;
  isWeeklyBottleneck: boolean;
} {
  if (buckets.length === 0) {
    return { primaryGroup: null, primaryBucket: null, isWeeklyBottleneck: false };
  }

  let selectedGroup: QuotaGroupSummary | null = null;
  const modelLower = (activeModelId || '').toLowerCase();
  if (modelLower && groups.length > 0) {
    if (modelLower.includes('argon')) {
      selectedGroup = groups.find((g) => g.groupId === 'ag-argon') ?? null;
    } else if (
      ['claude', 'opus', 'sonnet', 'haiku', 'fable'].some((t) => modelLower.includes(t)) ||
      AGY_GPT_MODEL_RE.test(modelLower)
    ) {
      selectedGroup = groups.find((g) => g.groupId === 'ag-3p') ?? null;
    } else if (
      ['gemini', 'neon', 'carbon', 'hydrogen', 'orchestrator'].some((t) => modelLower.includes(t))
    ) {
      selectedGroup = groups.find((g) => g.groupId === 'ag-gemini') ?? null;
    }
  }

  if (!selectedGroup && groups.length > 0) {
    // Prefer any group in weekly bottleneck, otherwise ag-gemini, otherwise first group
    selectedGroup =
      groups.find((g) => g.isWeeklyBottleneck) ??
      groups.find((g) => g.groupId === 'ag-gemini') ??
      groups[0];
  }

  if (selectedGroup) {
    const b5 = selectedGroup.bucket5h;
    const b7 = selectedGroup.bucket7d;
    const weeklyBottleneck = isWeeklyBottleneckForBuckets(b5, b7);
    // Weekly bottleneck takes priority only under QuotaHub v2.3.1 rule:
    // `(7d <= 15% && 7d < 5h) || (7d <= 0.5% && 5h <= 0.5%)`
    if (b7 && weeklyBottleneck) {
      return {
        primaryGroup: selectedGroup,
        primaryBucket: b7,
        isWeeklyBottleneck: true,
      };
    }
    if (b5) {
      return {
        primaryGroup: selectedGroup,
        primaryBucket: b5,
        isWeeklyBottleneck: false,
      };
    }
    if (b7) {
      return {
        primaryGroup: selectedGroup,
        primaryBucket: b7,
        isWeeklyBottleneck: weeklyBottleneck,
      };
    }
  }

  // Fallback across all buckets: check weekly bottleneck against 5h bucket first, else tightest remaining
  const fallback5h = buckets.find((b) => b.windowType === 'ROLLING_5H');
  const weeklyBottleneck = buckets.find(
    (b) => b.windowType === 'WEEKLY_7D' && isWeeklyBottleneckForBuckets(fallback5h, b)
  );
  if (weeklyBottleneck) {
    return {
      primaryGroup: selectedGroup,
      primaryBucket: weeklyBottleneck,
      isWeeklyBottleneck: true,
    };
  }
  const tightest = buckets.reduce((min, b) => (b.remainingPct < min.remainingPct ? b : min), buckets[0]);
  return {
    primaryGroup: selectedGroup,
    primaryBucket: tightest,
    isWeeklyBottleneck: false,
  };
}

/**
 * Resolves the `agy` CLI executable from custom setting, PATH, or default `~/.gemini/bin/agy`.
 */
/**
 * Resolves the `agy` CLI executable from custom setting (supports `~/`), PATH,
 * or standard fallback directories (`~/.local/bin`, `~/.gemini/bin`, etc.).
 */
export function resolveAgyBinary(
  customPath?: string,
  options?: {
    homeDir?: string;
    pathEnv?: string;
    platform?: NodeJS.Platform;
  }
): string | null {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const cleanCustom = expandHomeTilde(customPath || '', homeDir);
  if (cleanCustom) {
    try {
      if (fs.existsSync(cleanCustom) && fs.statSync(cleanCustom).isFile()) {
        return cleanCustom;
      }
    } catch {
      // Ignore unreadable custom path
    }
  }

  const exeNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const pathEnv = options?.pathEnv ?? (process.env.PATH || process.env.Path || '');
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = pathEnv.split(pathDelimiter).filter(Boolean);

  // Fallback directories when VS Code / Remote-SSH non-login Extension Host PATH omits user bin dirs
  const fallbackDirs: string[] =
    platform === 'win32'
      ? [
          path.join(homeDir, '.gemini', 'bin'),
          path.join(homeDir, '.local', 'bin'),
          ...(process.env.LOCALAPPDATA
            ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity IDE', 'bin')]
            : []),
        ]
      : [
          path.join(homeDir, '.local', 'bin'),
          path.join(homeDir, '.gemini', 'bin'),
          path.join(homeDir, '.gemini', 'antigravity', 'bin'),
          '/usr/local/bin',
          '/opt/homebrew/bin',
          '/usr/bin',
        ];

  const searchDirs = Array.from(new Set([...pathDirs, ...fallbackDirs]));
  for (const dir of searchDirs) {
    for (const exe of exeNames) {
      const candidate = path.join(dir, exe);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore
      }
    }
  }

  return null;
}

function terminateProcessTree(
  pid: number | undefined,
  proc: ReturnType<typeof spawn>
): NodeJS.Timeout | null {
  if (!pid || proc.exitCode !== null || proc.killed) {
    return null;
  }
  if (process.platform === 'win32') {
    try {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { timeout: 3000, windowsHide: true },
        () => {
          // Best-effort cleanup
        }
      );
    } catch {
      // Ignore
    }
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // Ignore
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
  }, 800);
  killTimer.unref();
  return killTimer;
}

/**
 * Safely executes `agy` with stdin closed (`ignore`), `windowsHide: true`,
 * and immediate process-tree termination on detecting interactive auth prompts.
 */
export function runAgySubprocess(
  cmd: string,
  args: string[],
  timeoutMs: number = 25_000,
  env?: NodeJS.ProcessEnv
): Promise<SubprocessExecResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let authPromptDetected = false;
    let killFallbackTimer: NodeJS.Timeout | null = null;
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let rollingOut = '';
    let rollingErr = '';

    const proc = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: env ?? process.env,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killFallbackTimer = terminateProcessTree(proc.pid, proc) ?? killFallbackTimer;
    }, Math.max(500, timeoutMs));

    const checkPrompt = (rolling: string): void => {
      if (!authPromptDetected && containsAuthPrompt(rolling) && !isTransientNetworkError(rolling)) {
        authPromptDetected = true;
        killFallbackTimer = terminateProcessTree(proc.pid, proc) ?? killFallbackTimer;
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      const piece = outDecoder.write(chunk);
      if (piece) {
        stdoutChunks.push(piece);
        rollingOut = (rollingOut + piece).slice(-2048);
        checkPrompt(rollingOut);
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const piece = errDecoder.write(chunk);
      if (piece) {
        stderrChunks.push(piece);
        rollingErr = (rollingErr + piece).slice(-2048);
        checkPrompt(rollingErr);
      }
    });

    proc.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
      }
      reject(err);
    });

    proc.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
      }
      const tailOut = outDecoder.end();
      if (tailOut) {
        stdoutChunks.push(tailOut);
        rollingOut = (rollingOut + tailOut).slice(-2048);
        checkPrompt(rollingOut);
      }
      const tailErr = errDecoder.end();
      if (tailErr) {
        stderrChunks.push(tailErr);
        rollingErr = (rollingErr + tailErr).slice(-2048);
        checkPrompt(rollingErr);
      }
      let returncode = typeof code === 'number' ? code : -1;
      if (authPromptDetected && returncode === 0) {
        returncode = 1;
      }
      resolve({
        returncode,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        timedOut,
        authPromptDetected,
      });
    });
  });
}

function extractUserStatusCredits(userStatus: Record<string, unknown>): number | null {
  const userTier =
    userStatus.userTier && typeof userStatus.userTier === 'object'
      ? (userStatus.userTier as Record<string, unknown>)
      : null;
  const availableCredits = Array.isArray(userTier?.availableCredits)
    ? (userTier!.availableCredits as Array<Record<string, unknown>>)
    : [];
  let sum = 0;
  let found = false;
  for (const item of availableCredits) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rawAmt = item.creditAmount ?? item.amount ?? item.remainingCredits;
    const num =
      typeof rawAmt === 'number'
        ? rawAmt
        : typeof rawAmt === 'string' && rawAmt.trim()
        ? Number(rawAmt.trim())
        : NaN;
    if (Number.isFinite(num) && num >= 0) {
      sum += num;
      found = true;
    }
  }
  return found ? Math.round(sum) : null;
}

/**
 * Parses a raw `GetUserStatus` JSON response into a structured `QuotaSnapshot` (local RPC).
 * Supports AI credits from `userTier.availableCredits` and preserves backwards compatibility with unit tests.
 */
export function parseGetUserStatusResponse(
  rawJson: unknown,
  nowMs: number = Date.now(),
  activeModelId?: string
): QuotaSnapshot {
  const fallback: QuotaSnapshot = {
    available: false,
    primaryRemainingPct: null,
    primaryLabel: 'Quota: N/A',
    primaryResetCountdown: 'N/A',
    models: [],
    lastUpdatedIso: new Date(nowMs).toISOString(),
    sourceStatus: 'Schema unavailable',
    status: 'ERROR',
    stale: false,
    groups: [],
    buckets: [],
    modelsCatalog: [],
    credits: null,
    source: 'none',
  };

  if (!rawJson || typeof rawJson !== 'object') {
    return fallback;
  }

  const root = rawJson as Record<string, unknown>;
  const userStatus = (root.userStatus ?? root) as Record<string, unknown>;
  const cascadeData = userStatus.cascadeModelConfigData as Record<string, unknown> | undefined;
  const configs = Array.isArray(cascadeData?.clientModelConfigs)
    ? (cascadeData.clientModelConfigs as Array<Record<string, unknown>>)
    : [];

  if (configs.length === 0) {
    return fallback;
  }

  const models: ModelQuotaGroup[] = [];
  const buckets: ModelQuotaBucket[] = [];
  const seenBucketIds = new Set<string>();

  for (let idx = 0; idx < configs.length; idx++) {
    const cfg = configs[idx];
    const quotaInfo = cfg.quotaInfo as Record<string, unknown> | undefined;
    if (!quotaInfo) {
      continue;
    }

    const label =
      typeof cfg.label === 'string' && cfg.label.trim().length > 0
        ? cfg.label.trim()
        : 'Model Group';

    const modelOrAlias = cfg.modelOrAlias as Record<string, unknown> | undefined;
    const modelId =
      typeof modelOrAlias?.model === 'string'
        ? modelOrAlias.model
        : typeof cfg.model === 'string'
        ? cfg.model
        : label;

    let resetAt = normalizeIsoTimestamp(quotaInfo.resetTime);
    const rawFrac = quotaInfo.remainingFraction;
    if ((rawFrac === null || rawFrac === undefined) && resetAt === null) {
      continue;
    }
    const remainingPct = parseRemainingFraction(rawFrac);
    if (remainingPct === null) {
      continue;
    }
    const unusedFull = isUnusedFullQuota(remainingPct);
    if (unusedFull) {
      resetAt = null;
    }
    const remainingPercentage = formatQuotaDisplayPct(remainingPct);
    const resetCountdown = formatResetCountdown(resetAt, nowMs, unusedFull);
    const mappedWin = mapAgyWindow(quotaInfo.window);
    const inferredWin = inferWindowFromLabel(label);
    const windowType: QuotaWindowType =
      mappedWin !== 'UNKNOWN'
        ? mappedWin
        : inferredWin !== 'UNKNOWN'
        ? inferredWin
        : 'ROLLING_5H';

    const baseBucketId = slugifyBucketId(modelId);
    let bucketId = baseBucketId;
    if (seenBucketIds.has(bucketId)) {
      const winSuffix =
        windowType === 'WEEKLY_7D'
          ? 'weekly'
          : windowType === 'ROLLING_5H'
          ? '5h'
          : windowType === 'DAILY'
          ? 'daily'
          : String(idx);
      bucketId = `${baseBucketId}-${winSuffix}`;
      if (seenBucketIds.has(bucketId)) {
        bucketId = `${baseBucketId}-${idx}`;
      }
    }
    seenBucketIds.add(bucketId);

    models.push({
      label,
      modelId,
      remainingPercentage,
      resetTimeIso: resetAt ?? undefined,
      resetCountdown,
      bucketId,
      windowType,
      isUnusedFull: unusedFull,
    });
    buckets.push({
      bucketId,
      displayName: label,
      remainingPct,
      windowType,
      resetAt,
      resetCountdown,
      isUnusedFull: unusedFull,
    });
  }

  if (models.length === 0) {
    return fallback;
  }

  const groups = attachBucketsToGroups(buckets, []);
  for (const m of models) {
    const parentGrp = groups.find((g) => m.bucketId && g.bucketIds.includes(m.bucketId));
    if (parentGrp) {
      m.groupId = parentGrp.groupId;
    }
  }
  const { primaryGroup, primaryBucket, isWeeklyBottleneck } = selectPrimaryQuotaBucket(
    groups,
    buckets,
    activeModelId
  );
  const overallPct = Math.min(...buckets.map((b) => b.remainingPct));
  const rawCredits = extractUserStatusCredits(userStatus);
  const credits = buildAntigravityExtraCredits(rawCredits, overallPct, buckets);
  const primaryModel = models[0];
  return {
    available: true,
    primaryRemainingPct: primaryBucket
      ? formatQuotaDisplayPct(primaryBucket.remainingPct)
      : primaryModel.remainingPercentage,
    primaryLabel: primaryGroup?.groupName ?? primaryBucket?.displayName ?? primaryModel.label,
    primaryResetCountdown: primaryBucket?.resetCountdown ?? primaryModel.resetCountdown,
    models,
    lastUpdatedIso: new Date(nowMs).toISOString(),
    sourceStatus: 'Connected to local language_server',
    status: 'OK',
    stale: false,
    primaryGroupId: primaryGroup?.groupId ?? groups[0]?.groupId,
    primaryWindowType: primaryBucket?.windowType ?? primaryModel.windowType,
    primaryIsUnusedFull: primaryBucket?.isUnusedFull ?? primaryModel.isUnusedFull,
    primaryIsWeeklyBottleneck: isWeeklyBottleneck,
    groups,
    buckets,
    modelsCatalog: [],
    credits,
    source: 'local-rpc',
  };
}

/**
 * Compares a live local hub RPC quota snapshot (`GetUserStatus`) against an `agy /usage` CLI snapshot
 * to detect 2-account slot switches where the hub token rotated but the CLI token still belongs to the old account.
 * Returns `false` when any shared group's 5h bucket clearly belongs to a different account.
 */
export function areQuotaSnapshotsSameAccount(
  hubSnap: QuotaSnapshot,
  cliSnap: QuotaSnapshot
): boolean {
  if (!hubSnap.available || !cliSnap.available) {
    return false;
  }
  const cliByGroup = new Map<string, QuotaGroupSummary>();
  for (const g of cliSnap.groups) {
    cliByGroup.set(g.groupId, g);
  }

  let comparedAny = false;
  for (const hubGrp of hubSnap.groups) {
    const cliGrp = cliByGroup.get(hubGrp.groupId);
    const hub5h = hubGrp.bucket5h;
    const cli5h = cliGrp?.bucket5h;
    if (!hub5h || !cli5h) {
      continue;
    }
    comparedAny = true;

    // 1. One account untouched (100%) while the other has clearly consumed quota (<= 95%)
    if (hub5h.isUnusedFull !== cli5h.isUnusedFull) {
      const otherPct = hub5h.isUnusedFull ? cli5h.remainingPct : hub5h.remainingPct;
      if (otherPct <= 95.0) {
        return false;
      }
    }

    // 2. Both rolling 5h windows active -> reset timestamps must match within 3 minutes
    if (hub5h.resetAt && cli5h.resetAt) {
      const hubMs = Date.parse(hub5h.resetAt);
      const cliMs = Date.parse(cli5h.resetAt);
      if (Number.isFinite(hubMs) && Number.isFinite(cliMs) && Math.abs(hubMs - cliMs) > 180_000) {
        return false;
      }
    } else if (!hub5h.isUnusedFull && !cli5h.isUnusedFull) {
      // Both active without parseable resetAt: large gap (>25%p) signals different accounts
      if (Math.abs(hub5h.remainingPct - cli5h.remainingPct) > 25.0) {
        return false;
      }
    }
  }

  return comparedAny;
}

/**
 * Combines an authoritative local hub RPC snapshot (always reflecting the active hub account's 5h + AI credits)
 * with an `agy /usage` CLI snapshot (which also carries 7d weekly limits).
 * If an account switch mismatch is detected, discards the stale CLI snapshot and returns the live hub RPC snapshot.
 */
export function mergeHubRpcAndCliQuota(
  hubSnap: QuotaSnapshot,
  cliSnap: QuotaSnapshot
): { snapshot: QuotaSnapshot; accountMismatch: boolean } {
  if (!areQuotaSnapshotsSameAccount(hubSnap, cliSnap)) {
    return {
      accountMismatch: true,
      snapshot: {
        ...hubSnap,
        sourceStatus: '로컬 허브 RPC (활성 계정 · 5h)',
        diagnostics: {
          ...(hubSnap.diagnostics ?? {}),
          accountMismatchWithCli: true,
        },
      },
    };
  }

  return {
    accountMismatch: false,
    snapshot: {
      ...cliSnap,
      credits: cliSnap.credits ?? hubSnap.credits,
      sourceStatus: '로컬 허브 + agy CLI (5h/7d)',
      diagnostics: {
        ...(cliSnap.diagnostics ?? {}),
        accountMismatchWithCli: false,
        hubRpcVerified: true,
      },
    },
  };
}

/**
 * Builds a complete normalized `QuotaSnapshot` from `agy /usage`, optional `agy models`,
 * and optional `agy /credits` payloads. Pure & unit-testable.
 */
export function buildQuotaSnapshotFromAgyPayloads(options: {
  usagePayload: Record<string, unknown>;
  modelsCatalog?: QuotaModelCatalogEntry[];
  remainingCredits?: number | null;
  activeModelId?: string;
  nowMs?: number;
}): QuotaSnapshot | null {
  const nowMs = options.nowMs ?? Date.now();
  const rawBuckets = parseAgyUsageJson(options.usagePayload, nowMs);
  if (rawBuckets.length === 0) {
    return null;
  }

  let groups = parseAgyUsageGroups(options.usagePayload);
  if (groups.length === 0) {
    // Synthesize groups from TSV/flat buckets first so `agy models` pruning & `ag-3p` naming still apply!
    groups = attachBucketsToGroups(rawBuckets, []);
  }
  const catalog = options.modelsCatalog ?? [];
  if (catalog.length > 0 && groups.length > 0) {
    groups = mergeAgyModelsIntoGroups(groups, catalog);
  }
  const syncedBuckets = syncBucketDisplayNamesWithGroups(rawBuckets, groups);
  const hydratedGroups = attachBucketsToGroups(syncedBuckets, groups);

  const { primaryGroup, primaryBucket, isWeeklyBottleneck } = selectPrimaryQuotaBucket(
    hydratedGroups,
    syncedBuckets,
    options.activeModelId
  );

  const overallPct = Math.min(...syncedBuckets.map((b) => b.remainingPct));
  const credits = buildAntigravityExtraCredits(
    options.remainingCredits ?? null,
    overallPct,
    syncedBuckets
  );

  const models: ModelQuotaGroup[] = syncedBuckets.map((b) => {
    const parentGrp = hydratedGroups.find((g) => g.bucketIds.includes(b.bucketId));
    return {
      label: b.displayName,
      modelId: b.bucketId,
      remainingPercentage: formatQuotaDisplayPct(b.remainingPct),
      resetTimeIso: b.resetAt ?? undefined,
      resetCountdown: b.resetCountdown,
      bucketId: b.bucketId,
      windowType: b.windowType,
      isUnusedFull: b.isUnusedFull,
      groupId: parentGrp?.groupId,
    };
  });

  return {
    available: true,
    primaryRemainingPct: primaryBucket ? formatQuotaDisplayPct(primaryBucket.remainingPct) : null,
    primaryLabel: primaryGroup?.groupName ?? primaryBucket?.displayName ?? 'Antigravity',
    primaryResetCountdown: primaryBucket?.resetCountdown ?? 'N/A',
    models,
    lastUpdatedIso: new Date(nowMs).toISOString(),
    sourceStatus: 'agy CLI (/usage)',
    status: 'OK',
    stale: false,
    staleSinceIso: null,
    errorMessage: null,
    primaryGroupId: primaryGroup?.groupId,
    primaryWindowType: primaryBucket?.windowType ?? 'ROLLING_5H',
    primaryIsUnusedFull: primaryBucket?.isUnusedFull ?? false,
    primaryIsWeeklyBottleneck: isWeeklyBottleneck,
    groups: hydratedGroups,
    buckets: syncedBuckets,
    modelsCatalog: catalog,
    credits,
    source: 'agy-cli',
  };
}

export interface LocalQuotaClientOptions {
  pollIntervalSeconds?: number;
  agyCliPath?: string;
  timeoutMs?: number;
  focusDebounceMs?: number;
  minRefocusPollIntervalMs?: number;
  preferHubRpc?: boolean;
  localServerClient?: LocalAntigravityServerClient;
  runner?: AgySubprocessRunner;
  logger?: LocalServerLogger;
  onUpdate?: (snapshot: QuotaSnapshot) => void;
}

/**
 * Production Antigravity Quota & AI Credits Client.
 * Primary source: `agy -p "/usage" --output-format json`, `agy -p "/credits" --output-format json`,
 * and `agy models` (QuotaHub 1:1 port).
 * Fallback source: Local Antigravity server `GetUserStatus` RPC.
 * Features in-flight mutex, stale grace retention, and dedicated OutputChannel logging.
 */
export class LocalQuotaClient {
  private pollIntervalMs: number;
  private agyCliPath: string;
  private readonly timeoutMs: number;
  private readonly focusDebounceMs: number;
  private readonly minRefocusPollIntervalMs: number;
  private readonly preferHubRpc: boolean;
  private readonly localServer?: LocalAntigravityServerClient;
  private readonly runner: AgySubprocessRunner;
  private readonly logger?: LocalServerLogger;
  private onUpdateCallback?: (snapshot: QuotaSnapshot) => void;

  private pollTimer: NodeJS.Timeout | null = null;
  private focusDebounceTimer: NodeJS.Timeout | null = null;
  private lastPollCompletedAtMs: number = 0;
  private isWindowFocused: boolean = true;
  private inFlightPoll: Promise<QuotaSnapshot> | null = null;
  private activeModelId: string = '';

  private cachedCatalog: QuotaModelCatalogEntry[] = [];
  private cachedCatalogAtMs: number = 0;

  private lastSnapshot: QuotaSnapshot = {
    available: false,
    primaryRemainingPct: null,
    primaryLabel: 'Quota: N/A',
    primaryResetCountdown: 'N/A',
    models: [],
    lastUpdatedIso: null,
    sourceStatus: '초기 조회 대기 중',
    status: 'ERROR',
    stale: false,
    groups: [],
    buckets: [],
    modelsCatalog: [],
    credits: null,
    source: 'none',
  };

  constructor(
    pollIntervalOrOptions: number | LocalQuotaClientOptions = 300,
    onUpdate?: (snapshot: QuotaSnapshot) => void
  ) {
    if (typeof pollIntervalOrOptions === 'number') {
      this.pollIntervalMs = Math.max(15_000, pollIntervalOrOptions * 1000);
      this.agyCliPath = '';
      this.timeoutMs = 25_000;
      this.focusDebounceMs = 1_500;
      this.minRefocusPollIntervalMs = 30_000;
      this.preferHubRpc = process.platform === 'linux';
      this.runner = runAgySubprocess;
      this.onUpdateCallback = onUpdate;
    } else {
      this.pollIntervalMs = Math.max(15_000, (pollIntervalOrOptions.pollIntervalSeconds ?? 300) * 1000);
      this.agyCliPath = pollIntervalOrOptions.agyCliPath ?? '';
      this.timeoutMs = pollIntervalOrOptions.timeoutMs ?? 25_000;
      this.focusDebounceMs = Math.max(0, pollIntervalOrOptions.focusDebounceMs ?? 1_500);
      this.minRefocusPollIntervalMs = Math.max(
        0,
        pollIntervalOrOptions.minRefocusPollIntervalMs ?? 30_000
      );
      this.preferHubRpc = pollIntervalOrOptions.preferHubRpc ?? process.platform === 'linux';
      this.localServer = pollIntervalOrOptions.localServerClient;
      this.runner = pollIntervalOrOptions.runner ?? runAgySubprocess;
      this.logger = pollIntervalOrOptions.logger;
      this.onUpdateCallback = pollIntervalOrOptions.onUpdate ?? onUpdate;
    }
  }

  public setPollIntervalSeconds(seconds: number): void {
    const newMs = Math.max(15_000, seconds * 1000);
    if (newMs !== this.pollIntervalMs) {
      this.pollIntervalMs = newMs;
      if (this.pollTimer) {
        this.stop();
        this.start();
      }
    }
  }

  public setAgyCliPath(cliPath: string): void {
    this.agyCliPath = (cliPath || '').trim();
  }

  public setActiveModelId(modelId: string): void {
    if (modelId && modelId !== this.activeModelId) {
      this.activeModelId = modelId;
      if (this.lastSnapshot.available && this.lastSnapshot.buckets.length > 0) {
        const { primaryGroup, primaryBucket, isWeeklyBottleneck } = selectPrimaryQuotaBucket(
          this.lastSnapshot.groups,
          this.lastSnapshot.buckets,
          this.activeModelId
        );
        if (primaryBucket) {
          const liveCountdown = formatResetCountdown(
            primaryBucket.resetAt,
            Date.now(),
            primaryBucket.isUnusedFull
          );
          this.lastSnapshot = {
            ...this.lastSnapshot,
            primaryRemainingPct: formatQuotaDisplayPct(primaryBucket.remainingPct),
            primaryLabel: primaryGroup?.groupName ?? primaryBucket.displayName,
            primaryResetCountdown: liveCountdown,
            primaryGroupId: primaryGroup?.groupId,
            primaryWindowType: primaryBucket.windowType,
            primaryIsUnusedFull: primaryBucket.isUnusedFull,
            primaryIsWeeklyBottleneck: isWeeklyBottleneck,
          };
        }
      }
    }
  }

  public setWindowFocused(focused: boolean): void {
    const wasFocused = this.isWindowFocused;
    this.isWindowFocused = focused;
    if (!focused) {
      if (this.focusDebounceTimer) {
        clearTimeout(this.focusDebounceTimer);
        this.focusDebounceTimer = null;
      }
      return;
    }
    if (!wasFocused && focused) {
      const effectiveCooldownMs = Math.min(this.pollIntervalMs, this.minRefocusPollIntervalMs);
      const elapsedSinceLastPoll =
        this.lastPollCompletedAtMs > 0
          ? Date.now() - this.lastPollCompletedAtMs
          : Number.POSITIVE_INFINITY;
      if (elapsedSinceLastPoll < effectiveCooldownMs) {
        return;
      }
      if (this.focusDebounceTimer) {
        clearTimeout(this.focusDebounceTimer);
      }
      this.focusDebounceTimer = setTimeout(() => {
        this.focusDebounceTimer = null;
        if (!this.isWindowFocused) {
          return;
        }
        const elapsedNow =
          this.lastPollCompletedAtMs > 0
            ? Date.now() - this.lastPollCompletedAtMs
            : Number.POSITIVE_INFINITY;
        if (elapsedNow >= effectiveCooldownMs) {
          void this.pollOnce();
        }
      }, this.focusDebounceMs);
    }
  }

  public start(): void {
    if (this.pollTimer) {
      return;
    }
    if (this.isWindowFocused) {
      void this.pollOnce();
    }
    this.pollTimer = setInterval(() => {
      if (this.isWindowFocused) {
        void this.pollOnce();
      }
    }, this.pollIntervalMs);
  }

  public stop(): void {
    if (this.focusDebounceTimer) {
      clearTimeout(this.focusDebounceTimer);
      this.focusDebounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public getLastSnapshot(): QuotaSnapshot {
    return this.lastSnapshot;
  }

  public getModelsCatalog(): QuotaModelCatalogEntry[] {
    return this.cachedCatalog;
  }

  public async pollOnce(forceCatalogRefresh: boolean = false): Promise<QuotaSnapshot> {
    if (this.inFlightPoll) {
      this.logger?.('[Quota] Skipping duplicate poll (in-flight mutex active)');
      return this.inFlightPoll;
    }
    this.inFlightPoll = this.executePoll(forceCatalogRefresh).finally(() => {
      this.lastPollCompletedAtMs = Date.now();
      this.inFlightPoll = null;
    });
    return this.inFlightPoll;
  }

  private async executePoll(forceCatalogRefresh: boolean): Promise<QuotaSnapshot> {
    const agyBin = this.runner === runAgySubprocess ? resolveAgyBinary(this.agyCliPath) : (this.agyCliPath || 'agy');
    let cliFailureStatus: QuotaHealthStatus = 'ERROR';
    let cliFailureMessage: string | null = null;

    // On Linux hub hosts (e.g. headless `agy --hub`), query local hub `GetUserStatus` FIRST
    // so 2-account slot switches always reflect the active hub account immediately.
    // Optionally enrich with `agy /usage` 7d weekly limits ONLY when both snapshots match the same account.
    if (this.preferHubRpc && this.localServer) {
      let hubSnap: QuotaSnapshot | null = null;
      try {
        const raw = await this.localServer.fetchUserStatusRaw();
        if (raw) {
          const parsedRpc = parseGetUserStatusResponse(raw, Date.now(), this.activeModelId);
          if (parsedRpc.available) {
            hubSnap = parsedRpc;
          }
        }
      } catch (err) {
        this.logger?.(`[Quota] Local hub RPC primary check failed: ${String(err)}`);
      }

      if (hubSnap) {
        let finalSnap: QuotaSnapshot = {
          ...hubSnap,
          sourceStatus: '로컬 허브 RPC (활성 계정 · 5h)',
        };
        if (agyBin) {
          const cliResult = await this.pollViaAgyCli(agyBin, forceCatalogRefresh);
          if (cliResult.snapshot) {
            const merged = mergeHubRpcAndCliQuota(hubSnap, cliResult.snapshot);
            finalSnap = merged.snapshot;
            if (merged.accountMismatch) {
              this.logger?.(
                '[Quota] Detected account mismatch between active hub RPC and agy CLI token; using active hub RPC quota'
              );
            }
          }
        }
        const localModels = await this.localServer.fetchAvailableModels(forceCatalogRefresh);
        finalSnap.modelsCatalog = this.mergeMaxTokensIntoCatalog(
          finalSnap.modelsCatalog.length > 0 ? finalSnap.modelsCatalog : this.cachedCatalog,
          localModels
        );
        this.cachedCatalog = finalSnap.modelsCatalog;
        this.lastSnapshot = finalSnap;
        this.onUpdateCallback?.(this.lastSnapshot);
        return this.lastSnapshot;
      }
    }

    if (agyBin) {
      const cliResult = await this.pollViaAgyCli(agyBin, forceCatalogRefresh);
      if (cliResult.snapshot) {
        // Enrich catalog with local server maxTokens if available
        if (this.localServer) {
          const localModels = await this.localServer.fetchAvailableModels(forceCatalogRefresh);
          if (localModels.length > 0) {
            cliResult.snapshot.modelsCatalog = this.mergeMaxTokensIntoCatalog(
              cliResult.snapshot.modelsCatalog,
              localModels
            );
            this.cachedCatalog = cliResult.snapshot.modelsCatalog;
          }
        }
        this.lastSnapshot = cliResult.snapshot;
        this.onUpdateCallback?.(this.lastSnapshot);
        return this.lastSnapshot;
      }
      cliFailureStatus = cliResult.status;
      cliFailureMessage = cliResult.errorMessage;
      this.logger?.(`[Quota] agy CLI failed (${cliFailureStatus}): ${cliFailureMessage}`);
    } else {
      cliFailureMessage = 'agy CLI를 찾지 못했습니다 (PATH, ~/.local/bin, ~/.gemini/bin 확인).';
      this.logger?.(`[Quota] ${cliFailureMessage}`);
    }

    // Fallback: Local Antigravity RPC (`GetUserStatus`)
    if (this.localServer) {
      try {
        const raw = await this.localServer.fetchUserStatusRaw();
        if (raw) {
          const rpcSnap = parseGetUserStatusResponse(raw, Date.now(), this.activeModelId);
          if (rpcSnap.available) {
            const localModels = await this.localServer.fetchAvailableModels(forceCatalogRefresh);
            rpcSnap.modelsCatalog = this.mergeMaxTokensIntoCatalog(this.cachedCatalog, localModels);
            this.cachedCatalog = rpcSnap.modelsCatalog;
            this.logger?.('[Quota] Succeeded via local Antigravity RPC fallback');
            this.lastSnapshot = rpcSnap;
            this.onUpdateCallback?.(this.lastSnapshot);
            return this.lastSnapshot;
          }
        }
      } catch (err) {
        this.logger?.(`[Quota] Local RPC fallback error: ${String(err)}`);
      }
    }

    // Stale grace retention: never wipe a previously valid snapshot to N/A on transient errors!
    if (this.lastSnapshot.available && cliFailureStatus !== 'REAUTH_REQUIRED') {
      this.lastSnapshot = {
        ...this.lastSnapshot,
        stale: true,
        staleSinceIso: this.lastSnapshot.staleSinceIso ?? new Date().toISOString(),
        status: cliFailureStatus,
        errorMessage: cliFailureMessage,
        sourceStatus: `캐시 유지됨 (${cliFailureStatus})`,
      };
      this.onUpdateCallback?.(this.lastSnapshot);
      return this.lastSnapshot;
    }

    const keepAvailable =
      this.lastSnapshot.available && cliFailureStatus !== 'REAUTH_REQUIRED';
    this.lastSnapshot = {
      ...this.lastSnapshot,
      available: keepAvailable,
      status: cliFailureStatus,
      stale: keepAvailable,
      staleSinceIso: keepAvailable
        ? this.lastSnapshot.staleSinceIso ?? new Date().toISOString()
        : null,
      errorMessage: cliFailureMessage,
      lastUpdatedIso: this.lastSnapshot.lastUpdatedIso ?? new Date().toISOString(),
      sourceStatus:
        cliFailureStatus === 'REAUTH_REQUIRED'
          ? 'agy 재인증 필요 (`agy` 로그인)'
          : cliFailureMessage || '쿼터 조회 불가',
    };
    this.onUpdateCallback?.(this.lastSnapshot);
    return this.lastSnapshot;
  }

  private async pollViaAgyCli(
    agyBin: string,
    forceCatalogRefresh: boolean
  ): Promise<{
    snapshot: QuotaSnapshot | null;
    status: QuotaHealthStatus;
    errorMessage: string | null;
  }> {
    let usageRes: SubprocessExecResult;
    try {
      usageRes = await this.runner(
        agyBin,
        ['-p', '/usage', '--output-format', 'json'],
        this.timeoutMs
      );
    } catch (err) {
      const msg = safeTruncatedErrorBody(String(err));
      return { snapshot: null, status: classifyCliFailure(msg), errorMessage: msg };
    }

    const combined = `${usageRes.stderr}\n${usageRes.stdout}`.trim();
    if (usageRes.timedOut) {
      if (containsAuthPrompt(combined) && !isTransientNetworkError(combined)) {
        return {
          snapshot: null,
          status: 'REAUTH_REQUIRED',
          errorMessage: `agy 재인증 필요: ${safeTruncatedErrorBody(combined)}`,
        };
      }
      return {
        snapshot: null,
        status: 'ERROR',
        errorMessage: `agy /usage 타임아웃 (${Math.round(this.timeoutMs / 1000)}s)`,
      };
    }

    const parsed = decodeJsonObjectFromOutput(usageRes.stdout);
    if (
      (usageRes.authPromptDetected || containsAuthPrompt(combined)) &&
      !isTransientNetworkError(combined) &&
      (usageRes.returncode !== 0 || !parsed)
    ) {
      return {
        snapshot: null,
        status: 'REAUTH_REQUIRED',
        errorMessage: `agy 재인증 필요: ${safeTruncatedErrorBody(usageRes.stderr || usageRes.stdout)}`,
      };
    }

    if (usageRes.returncode !== 0) {
      const detail = safeTruncatedErrorBody(
        usageRes.stderr || usageRes.stdout || `exit code ${usageRes.returncode}`
      );
      return {
        snapshot: null,
        status: classifyCliFailure(detail),
        errorMessage: `agy /usage 실패 (exit ${usageRes.returncode}): ${detail}`,
      };
    }

    if (!parsed) {
      const snippet = safeTruncatedErrorBody(usageRes.stdout || usageRes.stderr || 'empty output');
      return {
        snapshot: null,
        status: classifyCliFailure(snippet),
        errorMessage: `agy /usage 비JSON 응답: ${snippet}`,
      };
    }

    const agyStatus = String(parsed.status ?? '').trim().toUpperCase();
    if (agyStatus && agyStatus !== 'SUCCESS') {
      const errMsg = safeTruncatedErrorBody(
        String(parsed.error ?? parsed.response ?? agyStatus)
      );
      return {
        snapshot: null,
        status: classifyCliFailure(errMsg),
        errorMessage: `agy status=${agyStatus}: ${errMsg}`,
      };
    }

    // Fetch models catalog (cached 10 minutes) & credits in parallel
    const now = Date.now();
    const shouldRefreshCatalog =
      forceCatalogRefresh ||
      this.cachedCatalog.length === 0 ||
      now - this.cachedCatalogAtMs >= 10 * 60_000;

    const [catalog, credits] = await Promise.all([
      shouldRefreshCatalog ? this.fetchModelsCatalog(agyBin) : Promise.resolve(this.cachedCatalog),
      this.fetchCredits(agyBin),
    ]);

    if (catalog.length > 0) {
      this.cachedCatalog = catalog;
      this.cachedCatalogAtMs = now;
    }

    const snapshot = buildQuotaSnapshotFromAgyPayloads({
      usagePayload: parsed,
      modelsCatalog: this.cachedCatalog,
      remainingCredits: credits,
      activeModelId: this.activeModelId,
      nowMs: now,
    });

    if (!snapshot) {
      return {
        snapshot: null,
        status: 'ERROR',
        errorMessage: 'agy /usage 응답에서 쿼터 버킷을 파싱하지 못했습니다.',
      };
    }

    this.logger?.(
      `[Quota] agy CLI OK: primary=${snapshot.primaryLabel} ${snapshot.primaryRemainingPct}% (${snapshot.primaryResetCountdown}), groups=${snapshot.groups.length}, credits=${credits ?? 'none'}`
    );
    return { snapshot, status: 'OK', errorMessage: null };
  }

  private async fetchModelsCatalog(agyBin: string): Promise<QuotaModelCatalogEntry[]> {
    try {
      const res = await this.runner(agyBin, ['models'], Math.min(this.timeoutMs, 15_000));
      if (res.returncode !== 0 || !res.stdout.trim()) {
        return this.cachedCatalog;
      }
      const parsed = parseAgyModelsOutput(res.stdout);
      return parsed.length > 0 ? parsed : this.cachedCatalog;
    } catch {
      return this.cachedCatalog;
    }
  }

  private async fetchCredits(agyBin: string): Promise<number | null> {
    try {
      const res = await this.runner(
        agyBin,
        ['-p', '/credits', '--output-format', 'json'],
        Math.min(this.timeoutMs, 15_000)
      );
      if (res.returncode !== 0 || !res.stdout.trim()) {
        return null;
      }
      const parsed = decodeJsonObjectFromOutput(res.stdout);
      if (!parsed) {
        return null;
      }
      return parseAgyCreditsJson(parsed);
    } catch {
      return null;
    }
  }

  private mergeMaxTokensIntoCatalog(
    baseCatalog: QuotaModelCatalogEntry[],
    localModels: QuotaModelCatalogEntry[]
  ): QuotaModelCatalogEntry[] {
    const merged = baseCatalog.map((m) => ({ ...m }));
    const byKey = new Map<string, QuotaModelCatalogEntry>();
    for (const m of merged) {
      byKey.set(modelNameKey(m.modelId), m);
    }
    for (const lm of localModels) {
      const key = modelNameKey(lm.modelId);
      const existing = byKey.get(key);
      if (existing) {
        if (lm.maxTokens && !existing.maxTokens) {
          existing.maxTokens = lm.maxTokens;
        }
      } else {
        const entry = { ...lm };
        merged.push(entry);
        byKey.set(key, entry);
      }
    }
    return merged;
  }
}
