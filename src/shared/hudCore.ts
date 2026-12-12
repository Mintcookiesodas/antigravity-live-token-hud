import {
  ContextThresholdMode,
  EffortTier,
  ExtraCreditsInfo,
  ModelQuotaBucket,
  QuotaModelCatalogEntry,
  QuotaWindowType,
  SaturationLevel,
} from '../telemetry/types';

/**
 * Zero-dependency shared HUD domain core (`src/shared/hudCore.ts`).
 *
 * Designed as the single source of truth shared between:
 *  - Antigravity Live Token & Thought-Step HUD (VS Code / Antigravity IDE extension)
 *  - Standalone Node.js / Mobile companion gateways (via `dist/hud-core.js`)
 *
 * Intentionally imports NO `vscode`, NO `fs`, and NO third-party runtime packages.
 */

export const MIN_VALID_RESET_EPOCH_SECONDS = 946_684_800; // 2000-01-01T00:00:00Z
export const UNUSED_FULL_THRESHOLD_PCT = 99.95;
export const WEEKLY_BOTTLENECK_THRESHOLD_PCT = 15.0;
export const EXHAUSTED_QUOTA_THRESHOLD_PCT = 0.5;

const EFFORT_SUFFIX_RE = /[-_/:](minimal|low|medium|med|high|xhigh|max)$/i;
const EFFORT_PAREN_RE = /\(\s*(minimal|low|medium|med|high|xhigh|max)\s*\)$/i;
const LIGHTWEIGHT_MODEL_RE = /\b(hydrogen|flash|haiku|mini|lite)\b/i;

export interface ParsedModelSpec {
  baseModelId: string;
  displayName: string;
  effortTier: EffortTier;
  effortMultiplier: number;
  isLightweight: boolean;
  maxTokens: number;
  maxTokensSource: 'catalog' | 'inferred' | 'fallback';
}

export interface SimpleContextHealthInput {
  activeTokens?: number;
  turnCount?: number;
  plannerStepCount?: number;
  modelId?: string;
  catalog?: QuotaModelCatalogEntry[];
  mode?: ContextThresholdMode;
}

export interface SimpleContextHealthResult {
  modelId: string;
  modelDisplayName: string;
  activeTokens: number;
  maxTokens: number;
  usagePct: number;
  turnCount: number;
  plannerStepCount: number;
  level: SaturationLevel;
  warningTokens: number;
  dangerTokens: number;
  reasons: string[];
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const bounded = Math.max(0, Math.min(100, value));
  return Math.round(bounded * 10) / 10;
}

export function fractionToRemaining(fraction: number): number {
  return clampPct(fraction * 100.0);
}

/**
 * Unified quota exhaustion predicate (`<= 0.5%`).
 */
export function isQuotaExhausted(remainingPct: number | null | undefined): boolean {
  if (remainingPct === null || remainingPct === undefined || !Number.isFinite(remainingPct)) {
    return false;
  }
  return remainingPct <= EXHAUSTED_QUOTA_THRESHOLD_PCT;
}

/**
 * Unified integer percentage display rule:
 * - Values `<= 0.5%` are clamped to `0` (exhausted) rather than rounding `0.5` up to `1`.
 * - Otherwise bounded to `[0, 100]` and rounded via `Math.round`.
 */
export function formatQuotaDisplayPct(remainingPct: number): number {
  if (!Number.isFinite(remainingPct) || remainingPct <= EXHAUSTED_QUOTA_THRESHOLD_PCT) {
    return 0;
  }
  return Math.min(100, Math.round(remainingPct));
}

export function isUnusedFullQuota(
  remainingPct: number | null | undefined,
  _windowType?: QuotaWindowType,
  _resetAt?: string | null
): boolean {
  if (remainingPct === null || remainingPct === undefined || !Number.isFinite(remainingPct)) {
    return false;
  }
  // Antigravity 5h & 7d windows are rolling-on-first-use.
  return remainingPct >= UNUSED_FULL_THRESHOLD_PCT;
}

/**
 * Unified weekly bottleneck comparison rule:
 * `(7d <= 15% && 7d < 5h) || (7d <= 0.5% && 5h <= 0.5%)`
 * Prevents an exhausted 5h bucket (`0%`) from being masked by a non-exhausted 7d bucket (`15%`).
 */
export function isWeeklyBottleneckForBuckets(
  bucket5h?: Pick<ModelQuotaBucket, 'remainingPct'> | null,
  bucket7d?: Pick<ModelQuotaBucket, 'remainingPct'> | null
): boolean {
  if (!bucket7d) {
    return false;
  }
  const pct7d = bucket7d.remainingPct;
  if (!bucket5h) {
    return pct7d <= WEEKLY_BOTTLENECK_THRESHOLD_PCT;
  }
  const pct5h = bucket5h.remainingPct;
  return (
    (pct7d <= WEEKLY_BOTTLENECK_THRESHOLD_PCT && pct7d < pct5h) ||
    (isQuotaExhausted(pct7d) && isQuotaExhausted(pct5h))
  );
}

export function normalizeIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }

  const fromEpoch = (rawNum: number): string | null => {
    if (!Number.isFinite(rawNum) || rawNum <= 0) {
      return null;
    }
    const seconds = rawNum > 32_503_680_000 ? rawNum / 1000 : rawNum;
    if (seconds < MIN_VALID_RESET_EPOCH_SECONDS) {
      return null;
    }
    const dt = new Date(Math.round(seconds * 1000));
    if (Number.isNaN(dt.getTime())) {
      return null;
    }
    return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  };

  if (typeof value === 'number') {
    return fromEpoch(value);
  }

  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) {
      return null;
    }
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      return fromEpoch(Number(text));
    }
    // Reject bare dates without a time component
    if ((!text.includes('T') && !text.includes('t') && !text.includes(' ')) || !text.includes(':')) {
      return null;
    }
    const ms = Date.parse(text);
    if (Number.isNaN(ms)) {
      return null;
    }
    if (ms / 1000 < MIN_VALID_RESET_EPOCH_SECONDS) {
      return null;
    }
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  return null;
}

/**
 * Formats an ISO 8601 reset timestamp into a human-readable countdown string (e.g., "3h 42m", "4d 11h").
 * Returns "사용 전" for untouched 100% rolling-on-first-use buckets.
 */
export function formatResetCountdown(
  resetTimeIso?: string | null,
  nowMs: number = Date.now(),
  isUnusedFull: boolean = false,
  expiredLabel: string = 'Resetting soon'
): string {
  if (isUnusedFull) {
    return '사용 전';
  }
  const normalized = normalizeIsoTimestamp(resetTimeIso);
  if (!normalized) {
    return 'N/A';
  }
  const targetMs = Date.parse(normalized);
  if (Number.isNaN(targetMs)) {
    return 'N/A';
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return expiredLabel;
  }

  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${Math.max(1, minutes)}m`;
}

export function buildAntigravityExtraCredits(
  remainingCredits: number | null,
  overallRemainingPct: number | null,
  buckets: Array<Pick<ModelQuotaBucket, 'bucketId' | 'remainingPct'>>
): ExtraCreditsInfo | null {
  if (remainingCredits === null || remainingCredits <= 0) {
    return null;
  }
  let basicExhausted = isQuotaExhausted(overallRemainingPct);
  if (!basicExhausted && buckets.length > 0) {
    const primaryBuckets = buckets.filter((b) => b.bucketId.startsWith('ag-gemini'));
    const checkList = primaryBuckets.length > 0 ? primaryBuckets : buckets;
    basicExhausted = checkList.some((b) => isQuotaExhausted(b.remainingPct));
  }
  return {
    remainingCredits,
    enabled: true,
    isActivelyConsuming: basicExhausted,
  };
}

export function formatTokensCompact(tokens: number): string {
  const num = Math.max(0, Number(tokens) || 0);
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`;
  }
  if (num >= 1_000) {
    return `${Math.round(num / 1_000)}k`;
  }
  return String(Math.round(num));
}

export function roundToNearest5k(value: number): number {
  return Math.max(10_000, Math.round(value / 5000) * 5000);
}

export function normalizeBaseModelId(modelId: string): string {
  const clean = (modelId || '').trim();
  if (!clean) {
    return 'unknown';
  }
  const stripped = clean
    .replace(EFFORT_PAREN_RE, '')
    .trim()
    .replace(EFFORT_SUFFIX_RE, '')
    .trim();
  return stripped
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function extractEffortTier(modelId: string): EffortTier {
  const clean = (modelId || '').trim();
  if (!clean) {
    return 'default';
  }
  const match = EFFORT_PAREN_RE.exec(clean) ?? EFFORT_SUFFIX_RE.exec(clean);
  if (!match) {
    return 'default';
  }
  const raw = match[1].toLowerCase();
  if (raw === 'med') {
    return 'medium';
  }
  if (
    raw === 'minimal' ||
    raw === 'low' ||
    raw === 'medium' ||
    raw === 'high' ||
    raw === 'xhigh' ||
    raw === 'max'
  ) {
    return raw;
  }
  return 'default';
}

export function formatModelDisplayName(
  modelId: string,
  catalog?: QuotaModelCatalogEntry[],
  emptyFallback: string = 'Antigravity Model'
): string {
  const clean = (modelId || '').trim();
  if (!clean) {
    return emptyFallback;
  }
  const baseKey = normalizeBaseModelId(clean);
  if (catalog && catalog.length > 0) {
    const match = catalog.find(
      (c) =>
        normalizeBaseModelId(c.modelId) === baseKey ||
        normalizeBaseModelId(c.displayName) === baseKey
    );
    if (match && match.displayName) {
      return match.displayName;
    }
  }
  // Format slug nicely: `gemini-4-neon-high` -> `Gemini 4 Neon`
  const stripped = clean
    .replace(EFFORT_PAREN_RE, '')
    .trim()
    .replace(EFFORT_SUFFIX_RE, '')
    .trim();
  return stripped
    .split(/[-_]+/)
    .filter(Boolean)
    .map((tok) => {
      if (/^\d+(\.\d+)?$/.test(tok)) {
        return tok;
      }
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    })
    .join(' ');
}

/**
 * Layer 1: Resolves real model `maxTokens` and effort multiplier from live catalog or model ID heuristics.
 */
export function resolveModelSpec(
  modelId: string = '',
  catalog?: QuotaModelCatalogEntry[],
  emptyFallback: string = 'Antigravity Model'
): ParsedModelSpec {
  const clean = (modelId || '').trim();
  const baseModelId = normalizeBaseModelId(clean);
  const effortTier = extractEffortTier(clean);
  const displayName = formatModelDisplayName(clean, catalog, emptyFallback);
  const combined = `${clean} ${displayName}`.toLowerCase();
  const isLightweight = LIGHTWEIGHT_MODEL_RE.test(combined);

  let effortMultiplier = 1.0;
  if (isLightweight || effortTier === 'low' || effortTier === 'minimal') {
    effortMultiplier = 0.75;
  } else if (effortTier === 'xhigh' || effortTier === 'max') {
    effortMultiplier = 1.1;
  } else if (effortTier === 'medium') {
    effortMultiplier = 0.9;
  } else {
    effortMultiplier = 1.0;
  }

  // 1. Live catalog lookup (`GetAvailableModels` / `agy models`)
  if (catalog && catalog.length > 0 && clean) {
    const exact = catalog.find(
      (c) =>
        c.maxTokens &&
        (c.modelId.toLowerCase() === clean.toLowerCase() ||
          normalizeBaseModelId(c.modelId) === baseModelId ||
          normalizeBaseModelId(c.displayName) === baseModelId)
    );
    if (exact?.maxTokens && exact.maxTokens >= 8192) {
      return {
        baseModelId,
        displayName: exact.displayName || displayName,
        effortTier,
        effortMultiplier,
        isLightweight,
        maxTokens: exact.maxTokens,
        maxTokensSource: 'catalog',
      };
    }
  }

  // 2. Explicit size token in model name (`2m`, `1m`, `200k`, `256k`, `128k`)
  const explicitM = /\b(\d+(?:\.\d+)?)m\b/i.exec(combined);
  if (explicitM) {
    const num = Number(explicitM[1]);
    if (Number.isFinite(num) && num >= 1 && num <= 20) {
      return {
        baseModelId,
        displayName,
        effortTier,
        effortMultiplier,
        isLightweight,
        maxTokens: Math.round(num * 1_000_000),
        maxTokensSource: 'inferred',
      };
    }
  }
  const explicitK = /\b(\d+)k\b/i.exec(combined);
  if (explicitK) {
    const num = Number(explicitK[1]);
    if (Number.isFinite(num) && num >= 32 && num <= 2000) {
      return {
        baseModelId,
        displayName,
        effortTier,
        effortMultiplier,
        isLightweight,
        maxTokens: Math.round(num * 1000),
        maxTokensSource: 'inferred',
      };
    }
  }

  // 3. Known modern model families
  if (
    combined.includes('gemini-4') ||
    combined.includes('gemini 4') ||
    combined.includes('neon') ||
    combined.includes('carbon') ||
    combined.includes('argon') ||
    combined.includes('hydrogen') ||
    combined.includes('orchestrator') ||
    combined.includes('gemini-3') ||
    combined.includes('gemini-2.5') ||
    combined.includes('gemini-2.0') ||
    combined.includes('gemini-1.5')
  ) {
    return {
      baseModelId,
      displayName,
      effortTier,
      effortMultiplier,
      isLightweight,
      maxTokens: 1_000_000,
      maxTokensSource: 'inferred',
    };
  }

  if (
    combined.includes('claude') ||
    combined.includes('opus') ||
    combined.includes('sonnet') ||
    combined.includes('haiku') ||
    combined.includes('fable')
  ) {
    const is1MClaude =
      /5[.\-_]5|5[.\-_][12]|fable|4[.\-_][67]|opus-5|sonnet-5|haiku-5/i.test(combined);
    return {
      baseModelId,
      displayName,
      effortTier,
      effortMultiplier,
      isLightweight,
      maxTokens: is1MClaude ? 1_000_000 : 200_000,
      maxTokensSource: 'inferred',
    };
  }

  if (/\b(?:gpt|o1|o3|o4|codex)\b/i.test(combined)) {
    return {
      baseModelId,
      displayName,
      effortTier,
      effortMultiplier,
      isLightweight,
      maxTokens: 200_000,
      maxTokensSource: 'inferred',
    };
  }

  return {
    baseModelId,
    displayName,
    effortTier,
    effortMultiplier,
    isLightweight,
    maxTokens: 1_000_000,
    maxTokensSource: 'fallback',
  };
}

/**
 * Layer 2: Sublinear context threshold scaling formula.
 * - W <= 256k: 0.72W / 0.90W (e.g. 200k -> 145k / 180k)
 * - W > 256k:  min(0.72W, 250k*(W/1M)^0.60) / min(0.90W, 380k*(W/1M)^0.60)
 */
export function computeSublinearThresholds(
  maxTokens: number,
  effortMultiplier: number = 1.0,
  mode: ContextThresholdMode = 'auto'
): { warningTokens: number; dangerTokens: number } {
  const W = Math.max(32_000, Number(maxTokens) || 1_000_000);
  const modeMult = mode === 'conservative' ? 0.8 : mode === 'relaxed' ? 1.2 : 1.0;

  let baseWarn: number;
  let baseDanger: number;
  if (W <= 256_000) {
    baseWarn = 0.72 * W;
    baseDanger = 0.9 * W;
  } else {
    const scale = Math.pow(W / 1_000_000, 0.6);
    baseWarn = Math.min(0.72 * W, 250_000 * scale);
    baseDanger = Math.min(0.9 * W, 380_000 * scale);
  }

  // For W <= 256k, only apply effort reduction (<= 1.0) so we never push danger above 90% of window
  const effMultForSmall = W <= 256_000 ? Math.min(1.0, effortMultiplier) : effortMultiplier;
  let dangerTokens = roundToNearest5k(baseDanger * effMultForSmall * modeMult);
  let warningTokens = roundToNearest5k(baseWarn * effMultForSmall * modeMult);

  const hardCapDanger = roundToNearest5k(0.92 * W);
  dangerTokens = Math.min(dangerTokens, hardCapDanger);
  warningTokens = Math.min(warningTokens, Math.max(10_000, dangerTokens - 10_000));

  return { warningTokens, dangerTokens };
}

/**
 * Lightweight context health evaluator shared with mobile/CLI companions.
 */
export function evaluateSimpleContextHealth(
  input: SimpleContextHealthInput = {}
): SimpleContextHealthResult {
  const modelId = String(input.modelId || '');
  const spec = resolveModelSpec(modelId, input.catalog, 'Antigravity');
  const { warningTokens, dangerTokens } = computeSublinearThresholds(
    spec.maxTokens,
    spec.effortMultiplier,
    input.mode ?? 'auto'
  );
  const safeTokens = Math.max(0, Math.round(Number(input.activeTokens) || 0));
  const turnCount = Math.max(0, Number(input.turnCount) || 0);
  const plannerStepCount = Math.max(0, Number(input.plannerStepCount) || 0);
  const usagePct =
    spec.maxTokens > 0 ? Math.min(100, Math.round((safeTokens / spec.maxTokens) * 100)) : 0;

  let level: SaturationLevel = 'normal';
  const reasons: string[] = [];
  if (safeTokens >= dangerTokens) {
    level = 'danger';
    reasons.push(
      `활성 컨텍스트(${formatTokensCompact(safeTokens)})가 위험 임계치(${formatTokensCompact(dangerTokens)})를 초과했습니다 — /compact 또는 새 대화 권장.`
    );
  } else if (safeTokens >= warningTokens) {
    level = 'warning';
    reasons.push(
      `활성 컨텍스트(${formatTokensCompact(safeTokens)})가 주의 임계치(${formatTokensCompact(warningTokens)})에 도달했습니다.`
    );
  }

  if (plannerStepCount >= 60) {
    if (level === 'normal') {
      level = 'warning';
    }
    reasons.push(`누적 에이전트 스텝이 ${plannerStepCount}회로 길어졌습니다.`);
  }

  return {
    modelId,
    modelDisplayName: spec.displayName,
    activeTokens: safeTokens,
    maxTokens: spec.maxTokens,
    usagePct,
    turnCount,
    plannerStepCount,
    level,
    warningTokens,
    dangerTokens,
    reasons,
  };
}
