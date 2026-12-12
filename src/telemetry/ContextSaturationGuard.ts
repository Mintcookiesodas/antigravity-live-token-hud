import {
  ContextRotSignal,
  ContextThresholdMode,
  EffortTier,
  QuotaModelCatalogEntry,
  SaturationLevel,
  SaturationStatus,
} from './types';
import {
  ParsedModelSpec,
  roundToNearest5k,
  normalizeBaseModelId,
  extractEffortTier,
  formatModelDisplayName,
  resolveModelSpec,
  computeSublinearThresholds,
} from '../shared/hudCore';

export {
  ParsedModelSpec,
  normalizeBaseModelId,
  extractEffortTier,
  formatModelDisplayName,
  resolveModelSpec,
  computeSublinearThresholds,
};

export interface SaturationGuardConfig {
  mode: ContextThresholdMode;
  warningThresholdTokens: number;
  dangerThresholdTokens: number;
  turnWarningThreshold: number;
}

export interface ContextEvaluationInput {
  turnCount: number;
  activeContextTokens: number;
  modelId?: string;
  plannerStepCount?: number;
  modelsCatalog?: QuotaModelCatalogEntry[];
  repeatedFileReads?: Array<{ path: string; count: number }>;
  consecutiveToolErrors?: number;
  cacheHitRatePct?: number | null;
  previousCacheHitRatePct?: number | null;
  wasCompactedRecently?: boolean;
  lastPlannerGapMs?: number | null;
  didModelChangeOnLastPlanner?: boolean;
  recentStepGrowthTokens?: number[];
}

export interface CompactionCeilingStore {
  [baseModelId: string]: number[];
}

function median(values: number[]): number | null {
  if (!values || values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * 4-Layer Self-Adapting Context Sweet-Spot & Saturation Guard.
 */
export class ContextSaturationGuard {
  private mode: ContextThresholdMode;
  private warningThresholdTokens: number;
  private dangerThresholdTokens: number;
  private turnWarningThreshold: number;

  private readonly notifiedLevelsBySession: Map<string, SaturationLevel> = new Map();
  private readonly observedCompactions: CompactionCeilingStore = {};
  private readonly persistCeilings?: (store: CompactionCeilingStore) => void;

  constructor(
    config?: Partial<SaturationGuardConfig>,
    options?: {
      initialObservedCeilings?: CompactionCeilingStore;
      persistCeilings?: (store: CompactionCeilingStore) => void;
    }
  ) {
    // Preserve exact backwards compatibility: if explicit manual thresholds are passed without `mode`,
    // use 'manual' mode so existing legacy tests behave deterministically.
    const hasExplicitThresholds =
      typeof config?.warningThresholdTokens === 'number' ||
      typeof config?.dangerThresholdTokens === 'number';
    this.mode = config?.mode ?? (hasExplicitThresholds ? 'manual' : 'auto');
    this.warningThresholdTokens = config?.warningThresholdTokens ?? 250_000;
    this.dangerThresholdTokens = config?.dangerThresholdTokens ?? 380_000;
    this.turnWarningThreshold = config?.turnWarningThreshold ?? 30;
    this.persistCeilings = options?.persistCeilings;

    if (options?.initialObservedCeilings) {
      for (const [k, arr] of Object.entries(options.initialObservedCeilings)) {
        if (Array.isArray(arr) && arr.length > 0) {
          this.observedCompactions[k] = arr
            .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 20_000)
            .slice(-9);
        }
      }
    }
  }

  public updateConfig(config: Partial<SaturationGuardConfig>): void {
    if (config.mode) {
      this.mode = config.mode;
    }
    if (
      typeof config.warningThresholdTokens === 'number' &&
      config.warningThresholdTokens > 0
    ) {
      this.warningThresholdTokens = config.warningThresholdTokens;
    }
    if (
      typeof config.dangerThresholdTokens === 'number' &&
      config.dangerThresholdTokens > 0
    ) {
      this.dangerThresholdTokens = config.dangerThresholdTokens;
    }
    if (
      typeof config.turnWarningThreshold === 'number' &&
      config.turnWarningThreshold > 0
    ) {
      this.turnWarningThreshold = config.turnWarningThreshold;
    }
  }

  /**
   * Layer 3: Records an empirically observed server auto-compaction drop (`>= 20%` and `>= 20k` tokens)
   * to learn the platform's real compaction ceiling per model.
   */
  public recordObservedCompaction(
    modelId: string,
    beforeTokens: number,
    afterTokens: number,
    isManualCompact: boolean = false
  ): number | null {
    if (isManualCompact) {
      return this.getObservedCompactionCeiling(modelId);
    }
    const drop = beforeTokens - afterTokens;
    if (beforeTokens <= 0 || drop < 20_000 || drop / beforeTokens < 0.2) {
      return this.getObservedCompactionCeiling(modelId);
    }
    const key = normalizeBaseModelId(modelId);
    if (!key || key === 'unknown') {
      return null;
    }
    const list = this.observedCompactions[key] ?? [];
    list.push(Math.round(beforeTokens));
    if (list.length > 9) {
      list.shift();
    }
    this.observedCompactions[key] = list;
    this.persistCeilings?.({ ...this.observedCompactions });
    return median(list);
  }

  public getObservedCompactionCeiling(modelId: string): number | null {
    const key = normalizeBaseModelId(modelId);
    return median(this.observedCompactions[key] ?? []);
  }

  public getObservedCeilingsSnapshot(): CompactionCeilingStore {
    const copy: CompactionCeilingStore = {};
    for (const [k, v] of Object.entries(this.observedCompactions)) {
      copy[k] = [...v];
    }
    return copy;
  }

  /**
   * Evaluates context saturation & health across all 4 layers.
   * Supports both legacy positional signature `(turnCount, activeContextTokens)`
   * and rich `ContextEvaluationInput`.
   */
  public evaluate(
    turnCountOrInput: number | ContextEvaluationInput,
    activeContextTokensArg?: number
  ): SaturationStatus {
    const input: ContextEvaluationInput =
      typeof turnCountOrInput === 'number'
        ? {
            turnCount: turnCountOrInput,
            activeContextTokens: activeContextTokensArg ?? 0,
          }
        : turnCountOrInput;

    const turnCount = Math.max(0, input.turnCount || 0);
    const activeContextTokens = Math.max(0, input.activeContextTokens || 0);
    const plannerStepCount = Math.max(0, input.plannerStepCount ?? 0);
    const spec = resolveModelSpec(input.modelId, input.modelsCatalog);
    const observedCeiling = this.getObservedCompactionCeiling(input.modelId || '');

    // Compute Warning & Danger thresholds
    let warnTokens: number;
    let dangerTokens: number;

    if (this.mode === 'manual') {
      warnTokens = this.warningThresholdTokens;
      dangerTokens = Math.max(this.dangerThresholdTokens, warnTokens + 10_000);
    } else {
      const sub = computeSublinearThresholds(spec.maxTokens, spec.effortMultiplier, this.mode);
      warnTokens = sub.warningTokens;
      dangerTokens = sub.dangerTokens;

      // Layer 3 clamp: danger <= 0.90 * min(maxTokens, observedCompactionCeiling)
      if (observedCeiling !== null && observedCeiling > 0) {
        const ceilingCap = roundToNearest5k(0.9 * Math.min(spec.maxTokens, observedCeiling));
        if (ceilingCap < dangerTokens) {
          dangerTokens = Math.max(20_000, ceilingCap);
          warnTokens = Math.min(warnTokens, roundToNearest5k(dangerTokens * 0.78));
        }
      }
    }

    const reasons: string[] = [];
    const rotSignals: ContextRotSignal[] = [];
    let level: SaturationLevel = 'normal';

    const escalate = (next: SaturationLevel): void => {
      const rank: Record<SaturationLevel, number> = { normal: 0, warning: 1, danger: 2 };
      if (rank[next] > rank[level]) {
        level = next;
      }
    };

    // Context token thresholds
    if (activeContextTokens >= dangerTokens) {
      escalate('danger');
      reasons.push(
        `활성 컨텍스트(${this.formatK(activeContextTokens)})가 위험 임계치(${this.formatK(
          dangerTokens
        )})를 초과했습니다 — /compact 또는 새 대화 권장.`
      );
    } else if (activeContextTokens >= warnTokens) {
      escalate('warning');
      reasons.push(
        `활성 컨텍스트(${this.formatK(activeContextTokens)})가 주의 임계치(${this.formatK(
          warnTokens
        )})에 도달했습니다.`
      );
    }

    // Legacy turn threshold in manual mode
    if (this.mode === 'manual' && turnCount > this.turnWarningThreshold) {
      escalate(turnCount >= this.turnWarningThreshold * 1.5 ? 'danger' : 'warning');
      reasons.push(
        `세션 턴 수(${turnCount} turns)가 임계치(${this.turnWarningThreshold} turns)를 초과했습니다 — /compact 권장.`
      );
    }

    // Layer 4a: Trajectory Churn (PLANNER_RESPONSE steps)
    const churnState: 'clean' | 'elevated' | 'high' =
      plannerStepCount >= 45 ? 'high' : plannerStepCount >= 25 ? 'elevated' : 'clean';

    if (this.mode !== 'manual') {
      const churnDangerGate = Math.round(0.72 * dangerTokens);
      const churnWarnGate = Math.round(0.72 * warnTokens);
      if (plannerStepCount >= 45 && activeContextTokens >= churnDangerGate) {
        escalate('danger');
        const msg = `고회전 스텝 노이즈(${plannerStepCount}스텝 · ${this.formatK(activeContextTokens)}) — 추론 정확도 저하 위험, /compact 권장.`;
        reasons.push(msg);
        rotSignals.push({ kind: 'churn', severity: 'danger', message: msg });
      } else if (plannerStepCount >= 25 && activeContextTokens >= churnWarnGate) {
        escalate('warning');
        const msg = `스텝 누적(${plannerStepCount}스텝 · ${this.formatK(activeContextTokens)}) — 컨텍스트 노이즈 주의.`;
        reasons.push(msg);
        rotSignals.push({ kind: 'churn', severity: 'warning', message: msg });
      }
    }

    // Layer 4b: Repeated unread-needed file reads (>= 3 times without edits above 150k)
    if (activeContextTokens >= 150_000 && input.repeatedFileReads && input.repeatedFileReads.length > 0) {
      const worst = input.repeatedFileReads
        .filter((r) => r.count >= 3)
        .sort((a, b) => b.count - a.count)[0];
      if (worst) {
        escalate('warning');
        const msg = `망각/루프 징후 감지 — 동일 파일(${worst.path}) 수정 없이 ${worst.count}회 반복 읽기, /compact 권장`;
        reasons.push(msg);
        rotSignals.push({
          kind: 'repeated_read',
          severity: 'warning',
          message: msg,
          detail: `${worst.path} (${worst.count}회)`,
        });
      }
    }

    // Layer 4c: Consecutive tool errors (>= 3)
    if ((input.consecutiveToolErrors ?? 0) >= 3) {
      escalate('warning');
      const count = input.consecutiveToolErrors!;
      const msg = `망각/루프 징후 감지 — 연속 도구 오류 ${count}회 발생, /compact 권장`;
      reasons.push(msg);
      rotSignals.push({
        kind: 'tool_error_loop',
        severity: 'warning',
        message: msg,
        detail: `${count}회 연속 실패`,
      });
    }

    // Layer 4d: Unexpected Cache Prefix Instability (>85% -> <40% without compaction,
    // excluding natural >=4m server prompt-cache TTL expiry, model switches, and tiny <30k contexts)
    const isLikelyCacheTtlExpiry =
      typeof input.lastPlannerGapMs === 'number' && input.lastPlannerGapMs >= 4 * 60_000;
    if (
      !input.wasCompactedRecently &&
      !input.didModelChangeOnLastPlanner &&
      !isLikelyCacheTtlExpiry &&
      activeContextTokens >= 30_000 &&
      typeof input.previousCacheHitRatePct === 'number' &&
      typeof input.cacheHitRatePct === 'number' &&
      input.previousCacheHitRatePct > 85 &&
      input.cacheHitRatePct < 40
    ) {
      escalate('warning');
      const msg = `캐시 프리픽스 급락 감지 (${input.previousCacheHitRatePct.toFixed(
        0
      )}% → ${input.cacheHitRatePct.toFixed(0)}%) — 프리픽스 손상 주의`;
      reasons.push(msg);
      rotSignals.push({
        kind: 'cache_drop',
        severity: 'warning',
        message: msg,
      });
    }

    // Context Runway estimation (steps remaining until danger threshold)
    let estimatedRunwaySteps: number | null = null;
    if (input.recentStepGrowthTokens && input.recentStepGrowthTokens.length > 0) {
      const positives = input.recentStepGrowthTokens.filter((g) => g > 0);
      if (positives.length > 0) {
        const avgGrowth = positives.reduce((a, b) => a + b, 0) / positives.length;
        if (avgGrowth >= 200) {
          const remaining = Math.max(0, dangerTokens - activeContextTokens);
          estimatedRunwaySteps = Math.max(0, Math.floor(remaining / avgGrowth));
        }
      }
    }

    const effortLabel =
      spec.isLightweight
        ? '경량'
        : spec.effortTier === 'default'
        ? '기본'
        : spec.effortTier.charAt(0).toUpperCase() + spec.effortTier.slice(1);
    const churnKo =
      churnState === 'high' ? '고회전' : churnState === 'elevated' ? '주의' : '클린';
    const maxLabel =
      spec.maxTokens >= 1_000_000
        ? `${(spec.maxTokens / 1_000_000).toFixed(spec.maxTokens % 1_000_000 === 0 ? 0 : 1)}M`
        : `${Math.round(spec.maxTokens / 1000)}k`;
    const ceilingNote = observedCeiling ? ` · 컴팩션천장 ${this.formatK(observedCeiling)}` : '';
    const rationale =
      this.mode === 'manual'
        ? `수동 고정 · ${this.formatK(warnTokens)}/${this.formatK(dangerTokens)} · ${plannerStepCount}스텝`
        : `${maxLabel} ${
            spec.maxTokensSource === 'catalog' ? '카탈로그' : '자동감지'
          } · ${effortLabel}(${spec.effortMultiplier.toFixed(2)}×) · ${this.formatK(
            warnTokens
          )}/${this.formatK(dangerTokens)} · ${plannerStepCount}스텝(${churnKo})${ceilingNote}`;

    const contextUsagePct = Math.min(
      100,
      Math.round((activeContextTokens / Math.max(1, spec.maxTokens)) * 1000) / 10
    );

    return {
      level,
      turnCount,
      activeContextTokens,
      warningThresholdTokens: warnTokens,
      dangerThresholdTokens: dangerTokens,
      turnWarningThreshold: this.turnWarningThreshold,
      reasons,
      prefixClearingRisk: level !== 'normal',
      modelId: input.modelId || '',
      modelDisplayName: spec.displayName,
      modelMaxTokens: spec.maxTokens,
      modelMaxTokensSource: spec.maxTokensSource,
      effortTier: spec.effortTier,
      effortMultiplier: spec.effortMultiplier,
      mode: this.mode,
      observedCompactionCeiling: observedCeiling,
      plannerStepCount,
      churnState,
      rotSignals,
      estimatedRunwaySteps,
      rationale,
      contextUsagePct,
    };
  }

  /**
   * Per-session notification deduplication with catch-up suppression.
   * Tracks every session independently so switching between Root and subagents never re-fires popups.
   */
  public shouldNotifyTransition(
    sessionId: string,
    status: SaturationStatus,
    isCatchUp: boolean = false
  ): boolean {
    const key = sessionId || '__default__';
    const prevLevel = this.notifiedLevelsBySession.get(key) ?? 'normal';
    const rank: Record<SaturationLevel, number> = {
      normal: 0,
      warning: 1,
      danger: 2,
    };

    if (isCatchUp) {
      // Seed state during initial history load without firing popups
      if (rank[status.level] > rank[prevLevel]) {
        this.notifiedLevelsBySession.set(key, status.level);
      }
      return false;
    }

    if (rank[status.level] > rank[prevLevel]) {
      this.notifiedLevelsBySession.set(key, status.level);
      return true;
    }

    if (status.level === 'normal') {
      this.notifiedLevelsBySession.set(key, 'normal');
    }

    return false;
  }

  public clearSessionNotification(sessionId: string): void {
    this.notifiedLevelsBySession.delete(sessionId);
  }

  private formatK(tokens: number): string {
    if (tokens >= 1_000_000) {
      return `${(tokens / 1_000_000).toFixed(2)}M`;
    }
    if (tokens >= 1000) {
      return `${Math.round(tokens / 1000)}k`;
    }
    return `${tokens}`;
  }
}
