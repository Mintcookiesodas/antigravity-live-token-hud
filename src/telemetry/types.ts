export type StepCategory =
  | 'THOUGHT'
  | 'USER_PROMPT'
  | 'TOOL_CALL'
  | 'TOOL_RESULT'
  | 'ASSISTANT_OUTPUT'
  | 'SYSTEM_MESSAGE';

export type StepBadgeSeverity = 'low' | 'medium' | 'spike';

export type SaturationLevel = 'normal' | 'warning' | 'danger';

export type ContextThresholdMode = 'auto' | 'conservative' | 'relaxed' | 'manual';

export type EffortTier =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'default';

export type IntentTag =
  | 'explore'
  | 'plan'
  | 'edit'
  | 'verify'
  | 'delegate'
  | 'respond'
  | 'system';

export type QuotaWindowType =
  | 'ROLLING_5H'
  | 'WEEKLY_7D'
  | 'DAILY'
  | 'MONTHLY'
  | 'UNKNOWN';

export type QuotaHealthStatus = 'OK' | 'REAUTH_REQUIRED' | 'RATE_LIMITED' | 'ERROR';

export type ProjectStatsPeriod = 'today' | '7d' | 'all';

export type ProjectStatsMetric = 'effective' | 'total_with_cache';

export type AntigravityProduct = 'antigravity' | 'antigravity-cli' | 'antigravity-ide';

export interface RawTranscriptToolCall {
  name?: string;
  args?: Record<string, unknown> | string;
}

export interface RawTranscriptRecord {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  thinking?: string;
  tool_calls?: RawTranscriptToolCall[];
  truncated_fields?: string[];
}

export interface ParsedStepEvent {
  id: string;
  sessionId: string;
  stepIndex: number;
  subStepIndex: number;
  category: StepCategory;
  title: string;
  detail: string;
  rawDetail?: string;
  timestamp: string;
  status: 'DONE' | 'RUNNING' | 'ERROR';
  stepDeltaTokens: number;
  cumulativeContextTokensAfterStep: number;
  severity: StepBadgeSeverity;
  serverInputTokens?: number;
  serverCacheReadTokens?: number;
  serverOutputTokens?: number;
  isServerSynced: boolean;
  model?: string;
  toolName?: string;
  targetPath?: string;
  durationMs?: number;
  exitCode?: number;
  isError?: boolean;
  isCompaction?: boolean;
  intentTag?: IntentTag;
  summaryLine?: string;
  hiddenThoughtTokens?: number;
  pairedToolCallId?: string;
}

export interface ActivityToolBatchItem {
  callEventId?: string;
  toolName: string;
  title: string;
  targetPath?: string;
  status: 'DONE' | 'RUNNING' | 'ERROR';
  durationMs?: number;
  exitCode?: number;
  tokens: number;
  outputPreview?: string;
  rawOutput?: string;
  toolCategory: 'read' | 'edit' | 'command' | 'delegate' | 'other';
}

export interface ActivityStepCard {
  id: string;
  stepIndex: number;
  sessionId: string;
  timestamp: string;
  intentTag: IntentTag;
  intentLabel: string;
  headline: string;
  thoughtSummary?: string;
  rawThinking?: string;
  assistantPreview?: string;
  rawAssistant?: string;
  toolBatch: ActivityToolBatchItem[];
  totalTokens: number;
  thoughtTokens: number;
  toolTokens: number;
  contextAfter: number;
  severity: StepBadgeSeverity;
  isCompaction: boolean;
  compactionDropTokens?: number;
  hasError: boolean;
  categoryBuckets: Array<'read' | 'edit' | 'command' | 'thought' | 'system' | 'prompt' | 'output'>;
}

export interface ConsumerRankItem {
  key: string;
  label: string;
  kind: 'file' | 'tool' | 'thought' | 'system';
  tokens: number;
  count: number;
  sharePct: number;
  detail?: string;
}

export interface CompactionEvent {
  stepIndex: number;
  beforeTokens: number;
  afterTokens: number;
  dropTokens: number;
  dropPct: number;
  timestamp: string;
  model?: string;
  isManualCompact: boolean;
}

export interface CategoryTokenBreakdown {
  THOUGHT: number;
  USER_PROMPT: number;
  TOOL_CALL: number;
  TOOL_RESULT: number;
  ASSISTANT_OUTPUT: number;
  SYSTEM_MESSAGE: number;
}

export interface TurnChartPoint {
  turnNumber: number;
  stepIndex: number;
  activeContextTokens: number;
  turnDeltaTokens: number;
  isSpike: boolean;
  isCompaction?: boolean;
  label: string;
}

export interface PbCrossCheckSnapshot {
  available: boolean;
  pbFileSizeBytes: number;
  extractedUtf8Bytes: number;
  estimatedPbTokens: number;
  overheadDiffTokens: number;
}

export interface ContextRotSignal {
  kind: 'churn' | 'repeated_read' | 'tool_error_loop' | 'cache_drop';
  severity: 'warning' | 'danger';
  message: string;
  detail?: string;
}

export interface SaturationStatus {
  level: SaturationLevel;
  turnCount: number;
  activeContextTokens: number;
  warningThresholdTokens: number;
  dangerThresholdTokens: number;
  turnWarningThreshold: number;
  reasons: string[];
  prefixClearingRisk: boolean;
  modelId: string;
  modelDisplayName: string;
  modelMaxTokens: number;
  modelMaxTokensSource: 'catalog' | 'inferred' | 'fallback';
  effortTier: EffortTier;
  effortMultiplier: number;
  mode: ContextThresholdMode;
  observedCompactionCeiling: number | null;
  plannerStepCount: number;
  churnState: 'clean' | 'elevated' | 'high';
  rotSignals: ContextRotSignal[];
  estimatedRunwaySteps: number | null;
  rationale: string;
  contextUsagePct: number;
}

export interface QuotaModelCatalogEntry {
  modelId: string;
  displayName: string;
  family?: string;
  effortVariants: string[];
  maxTokens?: number;
}

export interface ModelQuotaBucket {
  bucketId: string;
  displayName: string;
  remainingPct: number;
  windowType: QuotaWindowType;
  resetAt: string | null;
  resetCountdown: string;
  isUnusedFull: boolean;
}

export interface QuotaGroupSummary {
  groupId: string;
  groupName: string;
  description: string;
  windowLabels: string[];
  bucketIds: string[];
  models: QuotaModelCatalogEntry[];
  bucket5h?: ModelQuotaBucket;
  bucket7d?: ModelQuotaBucket;
  isWeeklyBottleneck: boolean;
}

export interface ModelQuotaGroup {
  label: string;
  modelId: string;
  remainingPercentage: number;
  resetTimeIso?: string;
  resetCountdown: string;
  bucketId?: string;
  windowType?: QuotaWindowType;
  isUnusedFull?: boolean;
  groupId?: string;
}

export interface ExtraCreditsInfo {
  remainingCredits: number;
  enabled: boolean;
  isActivelyConsuming: boolean;
}

export interface QuotaSnapshot {
  available: boolean;
  primaryRemainingPct: number | null;
  primaryLabel: string;
  primaryResetCountdown: string;
  models: ModelQuotaGroup[];
  lastUpdatedIso: string | null;
  sourceStatus: string;
  status: QuotaHealthStatus;
  stale: boolean;
  staleSinceIso?: string | null;
  errorMessage?: string | null;
  primaryGroupId?: string;
  primaryWindowType?: QuotaWindowType;
  primaryIsUnusedFull?: boolean;
  primaryIsWeeklyBottleneck?: boolean;
  groups: QuotaGroupSummary[];
  buckets: ModelQuotaBucket[];
  modelsCatalog: QuotaModelCatalogEntry[];
  credits: ExtraCreditsInfo | null;
  source: 'agy-cli' | 'local-rpc' | 'none';
  diagnostics?: Record<string, unknown>;
}

export interface AgentSessionSummary {
  sessionId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  roleName: string;
  isRoot: boolean;
  isRunning: boolean;
  modelId: string;
  modelDisplayName: string;
  activeContextTokens: number;
  modelMaxTokens: number;
  contextUsagePct: number;
  effectiveTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  cacheHitRatePct: number | null;
  plannerStepCount: number;
  turnCount: number;
  lastUpdatedIso: string;
  saturationLevel: SaturationLevel;
  children: AgentSessionSummary[];
}

export interface MultiAgentRollup {
  rootSessionId: string;
  focusedSessionId: string;
  isFocusedOnSubagent: boolean;
  mainEffectiveTokens: number;
  subagentEffectiveTokens: number;
  mainSharePct: number;
  subagentSharePct: number;
  activeSubagentCount: number;
  totalSubagentCount: number;
  liveSubagents: AgentSessionSummary[];
  tree: AgentSessionSummary | null;
}

export interface ProjectConversationItem {
  sessionId: string;
  title: string;
  product: AntigravityProduct;
  isSubagent: boolean;
  parentSessionId: string | null;
  modelId: string;
  effectiveTokens: number;
  totalWithCacheTokens: number;
  cacheReadTokens: number;
  plannerStepCount: number;
  lastUpdatedIso: string;
  mtimeMs: number;
}

export interface ProjectStatsRow {
  projectKey: string;
  projectName: string;
  projectPath: string;
  isCurrentWorkspace: boolean;
  sessionCount: number;
  subagentSessionCount: number;
  effectiveTokens: number;
  totalWithCacheTokens: number;
  subagentEffectiveTokens: number;
  subagentSharePct: number;
  lastUpdatedIso: string;
  recentConversations: ProjectConversationItem[];
}

export interface ProjectStatsSnapshot {
  loading: boolean;
  period: ProjectStatsPeriod;
  metric: ProjectStatsMetric;
  lockToCurrentProject: boolean;
  currentWorkspacePath: string | null;
  projects: ProjectStatsRow[];
  lastScannedIso: string | null;
}

export interface HudConfigOptions {
  tokenCalibrationFactor: number;
  systemPromptBaselineTokens: number;
  contextThresholdMode: ContextThresholdMode;
  contextWarningThresholdTokens: number;
  contextDangerThresholdTokens: number;
  turnCountWarningThreshold: number;
  quotaPollIntervalSeconds: number;
  agyCliPath: string;
  lockToCurrentProject: boolean;
  enableSaturationNotifications: boolean;
  antigravityDataDir: string;
}

export interface RecentConversationOption {
  sessionId: string;
  title: string;
  projectName?: string;
  activeContextTokens?: number;
  effectiveTokens?: number;
  isRunning?: boolean;
  isCurrentRoot: boolean;
  lastUpdatedIso: string;
}

export interface RemoteEnvironmentInfo {
  isRemote: boolean;
  remoteName: string;
  hostLabel: string;
  shortHost: string;
  platform: string;
  arch: string;
}

export interface HudTelemetrySnapshot {
  sessionId: string;
  rootSessionId: string;
  focusedSessionId: string;
  remoteContext?: RemoteEnvironmentInfo;
  activeConversationTitle?: string;
  activeConversationSource?: 'live' | 'saved' | 'manual' | 'recent';
  isConversationPinned?: boolean;
  recentConversations?: RecentConversationOption[];
  transcriptFilePath: string;
  isAgentRunning: boolean;
  modelId: string;
  modelDisplayName: string;
  turnCount: number;
  plannerStepCount: number;
  stepDeltaTokens: number;
  lastTurnDeltaTokens: number;
  activeContextTokens: number;
  sessionCumulativeTokens: number;
  effectiveTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  serverLastInputTokens: number | null;
  serverLastCacheReadTokens: number | null;
  serverLastOutputTokens: number | null;
  cacheHitRatePct: number | null;
  calibrationFactor: number;
  systemPromptBaselineTokens: number;
  categories: CategoryTokenBreakdown;
  pbCrossCheck: PbCrossCheckSnapshot;
  compactions: CompactionEvent[];
  saturation: SaturationStatus;
  quota: QuotaSnapshot;
  events: ParsedStepEvent[];
  activityTimeline: ActivityStepCard[];
  topConsumers: ConsumerRankItem[];
  chartPoints: TurnChartPoint[];
  agentTree: MultiAgentRollup;
  projectStats: ProjectStatsSnapshot;
  lastUpdatedIso: string;
}
