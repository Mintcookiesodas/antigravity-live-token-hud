import * as path from 'path';
import { Tiktoken } from 'js-tiktoken/lite';
import cl100k_base from 'js-tiktoken/ranks/cl100k_base';
import {
  ActivityStepCard,
  ActivityToolBatchItem,
  CategoryTokenBreakdown,
  CompactionEvent,
  ConsumerRankItem,
  IntentTag,
  ParsedStepEvent,
  PbCrossCheckSnapshot,
  RawTranscriptRecord,
  RawTranscriptToolCall,
  StepBadgeSeverity,
  StepCategory,
  TurnChartPoint,
} from './types';

export interface StepParserConfig {
  tokenCalibrationFactor: number;
  systemPromptBaselineTokens: number;
  antigravityRootDir?: string;
}

interface PendingToolCall {
  eventId: string;
  stepIndex: number;
  toolName: string;
  targetPath?: string;
  title: string;
  toolCategory: ActivityToolBatchItem['toolCategory'];
  callTokens: number;
  subagentDisplayName?: string;
  summaryHint?: string;
}

interface TrackedStepMeta {
  stepIndex: number;
  status: 'DONE' | 'RUNNING' | 'ERROR';
  eventIds: string[];
  totalDeltaTokens: number;
  serverInputTokens?: number;
  serverCacheReadTokens?: number;
  serverOutputTokens?: number;
  countedInServerTotals: boolean;
  countedAsPlannerStep: boolean;
  toolCallCount: number;
  checkedCompaction: boolean;
  hiddenThoughtAccounted: number;
}

const TRUNCATED_MARKER_REGEX = /<truncated\s+(\d+)\s+bytes>/gi;
const SENDER_UUID_REGEX =
  /\bsender=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b/;
const ROLE_TAG_REGEX =
  /(?:\b(?:agentName|subagentType|subagent_type|role)\s*[:=]\s*["']?([A-Za-z][A-Za-z0-9_-]{1,28})["']?|\bSubagent\s*[:=]\s*["']?([A-Za-z][A-Za-z0-9_-]{1,28})["']?)/i;
const CHILD_CONV_UUID_REGEX =
  /"conversationId"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/i;
const HEADER_TS_LINE_REGEX = /^(Created At|Completed At):\s*(.+)$/i;

function hasKoreanChars(text: string): boolean {
  return /[가-힣]/.test(text || '');
}

function shortBasename(p: string | undefined): string {
  if (!p) {
    return '';
  }
  return path.win32.basename(p.replace(/\//g, '\\'));
}

function formatSubagentLabel(typeName: string, role: string): string {
  const cleanType = (typeName || '').trim();
  const cleanRole = (role || '').trim();
  if (cleanType && cleanRole) {
    if (cleanRole.toLowerCase().includes(cleanType.toLowerCase())) {
      return cleanRole.slice(0, 42);
    }
    return `${cleanType} · ${cleanRole}`.slice(0, 46);
  }
  return (cleanRole || cleanType).slice(0, 42);
}

/**
 * Builds an intuitive, Korean action-first 1-line headline for an ActivityStepCard
 * instead of dumping cryptic raw English `thinking` or raw `read_file(...)` calls.
 */
export function buildActionFirstKoreanHeadline(options: {
  intentTag: IntentTag;
  toolBatch: ActivityToolBatchItem[];
  thoughtSummary?: string;
  assistantPreview?: string;
  stepIndex: number;
}): string {
  const { toolBatch, thoughtSummary, assistantPreview, stepIndex } = options;

  if (toolBatch.length > 0) {
    const reads = toolBatch.filter((t) => t.toolCategory === 'read');
    const edits = toolBatch.filter((t) => t.toolCategory === 'edit');
    const cmds = toolBatch.filter((t) => t.toolCategory === 'command');
    const delegates = toolBatch.filter((t) => t.toolCategory === 'delegate');
    const others = toolBatch.filter((t) => t.toolCategory === 'other');

    if (delegates.length > 0) {
      const firstLabel = delegates[0].title
        .replace(/^Tool:\s*/i, '')
        .replace(/^서브에이전트 호출[:\s]*/i, '')
        .replace(/^invoke_subagent\s*\(?/i, '')
        .replace(/\)$/, '')
        .trim();
      return delegates.length === 1
        ? `서브에이전트 호출 · ${firstLabel || '에이전트'}`
        : `서브에이전트 ${delegates.length}명 호출 (${firstLabel || '병렬 작업'})`;
    }

    const parts: string[] = [];
    if (edits.length > 0) {
      const uniqueFiles = Array.from(
        new Set(edits.map((e) => shortBasename(e.targetPath)).filter(Boolean))
      );
      if (uniqueFiles.length === 1) {
        parts.push(`코드 수정 · ${uniqueFiles[0]}`);
      } else if (uniqueFiles.length > 1) {
        parts.push(`파일 ${uniqueFiles.length}개 수정 (${uniqueFiles[0]} 외 ${uniqueFiles.length - 1}건)`);
      } else {
        parts.push(`파일 ${edits.length}건 수정`);
      }
    }
    if (cmds.length > 0) {
      const firstCmd = cmds[0].title
        .replace(/^Tool:\s*run_command\s*\(/i, '')
        .replace(/^Tool:\s*\w+\s*\(/i, '')
        .replace(/\)$/, '')
        .trim();
      const anyErr = cmds.some((c) => c.status === 'ERROR' || (typeof c.exitCode === 'number' && c.exitCode !== 0));
      const allDone = cmds.every((c) => c.status === 'DONE');
      const statusSuffix = anyErr ? ' · 오류 ✗' : allDone ? ' · 완료 ✓' : '';
      if (cmds.length === 1 && firstCmd) {
        parts.push(`명령 실행 · ${firstCmd.slice(0, 34)}${statusSuffix}`);
      } else {
        parts.push(`명령 ${cmds.length}회 실행${statusSuffix}`);
      }
    }
    if (reads.length > 0) {
      const directReads = reads.filter((r) => isDirectFileReadTool(r.toolName));
      const searches = reads.filter((r) => !isDirectFileReadTool(r.toolName));
      if (directReads.length > 0) {
        const uniqueFiles = Array.from(
          new Set(directReads.map((r) => shortBasename(r.targetPath)).filter(Boolean))
        );
        if (uniqueFiles.length === 1) {
          parts.push(`파일 분석 · ${uniqueFiles[0]}`);
        } else if (uniqueFiles.length > 1) {
          parts.push(`파일 ${uniqueFiles.length}개 분석 (${uniqueFiles[0]} 외 ${uniqueFiles.length - 1}건)`);
        } else {
          parts.push(`파일 ${directReads.length}건 읽기`);
        }
      }
      if (searches.length > 0) {
        parts.push(searches.length === 1 ? '코드/웹 검색 1회' : `코드/웹 검색 ${searches.length}회`);
      }
    }
    if (parts.length === 0 && others.length > 0) {
      const firstOther = others[0].title.replace(/^Tool:\s*/i, '').trim();
      parts.push(
        others.length === 1
          ? `도구 실행 · ${firstOther.slice(0, 38)}`
          : `도구 ${others.length}건 실행 (${firstOther.slice(0, 24)})`
      );
    }

    if (parts.length > 0) {
      return parts.slice(0, 2).join(' · ');
    }
  }

  if (assistantPreview && assistantPreview.trim().length > 0) {
    const cleanReply = assistantPreview
      .replace(/^#+\s*/, '')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .trim();
    if (cleanReply) {
      return `응답: ${cleanReply.slice(0, 64)}${cleanReply.length > 64 ? '…' : ''}`;
    }
  }

  if (thoughtSummary && hasKoreanChars(thoughtSummary)) {
    return thoughtSummary;
  }

  if (options.intentTag === 'plan') {
    return '심층 추론 및 계획 수립';
  }
  return `내부 추론 및 판단 (스텝 #${stepIndex})`;
}

function isDirectFileReadTool(toolName: string): boolean {
  const lower = (toolName || '').toLowerCase();
  if (
    lower.includes('grep') ||
    lower.includes('find') ||
    lower.includes('list') ||
    lower.includes('search')
  ) {
    return false;
  }
  return lower.includes('read') || lower.includes('view') || lower.includes('open');
}

export const INTENT_LABELS_KO: Record<IntentTag, string> = {
  explore: '🔍 탐색',
  plan: '🧭 계획',
  edit: '🛠️ 수정',
  verify: '🧪 검증',
  delegate: '🤖 위임',
  respond: '💬 응답',
  system: '⚙️ 시스템',
};

let sharedTokenizer: Tiktoken | null | undefined;
function getSharedTokenizer(): Tiktoken | null {
  if (sharedTokenizer === undefined) {
    try {
      sharedTokenizer = new Tiktoken(cl100k_base);
    } catch {
      sharedTokenizer = null;
    }
  }
  return sharedTokenizer;
}

/**
 * Extracts printable UTF-8 text sequences from a binary Protocol Buffer (.pb) buffer
 * without assuming private field tags. Preserved as a pure utility (never called synchronously on hot path).
 */
export function extractPrintableUtf8FromPb(
  buffer: Buffer,
  minRunLength: number = 4
): {
  extractedText: string;
  extractedBytes: number;
} {
  if (!buffer || buffer.length === 0) {
    return { extractedText: '', extractedBytes: 0 };
  }

  const chunks: string[] = [];
  let totalBytes = 0;
  let runStart = -1;

  for (let i = 0; i < buffer.length; i++) {
    const b = buffer[i];
    const isTextByte =
      (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x80;

    if (isTextByte) {
      if (runStart === -1) {
        runStart = i;
      }
    } else if (runStart !== -1) {
      const len = i - runStart;
      if (len >= minRunLength) {
        const sub = buffer.subarray(runStart, i);
        const decoded = sub.toString('utf8');
        const replacementCount = (decoded.match(/\uFFFD/g) || []).length;
        if (replacementCount * 3 < decoded.length) {
          chunks.push(decoded);
          totalBytes += len;
        }
      }
      runStart = -1;
    }
  }

  if (runStart !== -1 && buffer.length - runStart >= minRunLength) {
    const len = buffer.length - runStart;
    const sub = buffer.subarray(runStart);
    const decoded = sub.toString('utf8');
    const replacementCount = (decoded.match(/\uFFFD/g) || []).length;
    if (replacementCount * 3 < decoded.length) {
      chunks.push(decoded);
      totalBytes += len;
    }
  }

  return {
    extractedText: chunks.join('\n'),
    extractedBytes: totalBytes,
  };
}

export function classifyStepSeverity(deltaTokens: number): StepBadgeSeverity {
  if (deltaTokens >= 2500) {
    return 'spike';
  }
  if (deltaTokens >= 500) {
    return 'medium';
  }
  return 'low';
}

/**
 * Strips duplicated leading `Created At:` / `Completed At:` header lines from Antigravity tool results
 * and extracts duration (ms), exit code, and the real first output line.
 */
export function stripToolResultTimestampHeaders(rawContent: string): {
  body: string;
  durationMs?: number;
  exitCode?: number;
  firstMeaningfulLine: string;
} {
  const lines = (rawContent || '').split(/\r?\n/);
  let createdMs: number | null = null;
  let completedMs: number | null = null;
  let idx = 0;

  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    if (!trimmed) {
      idx++;
      continue;
    }
    const m = HEADER_TS_LINE_REGEX.exec(trimmed);
    if (!m) {
      break;
    }
    const label = m[1].toLowerCase();
    const tsMs = Date.parse(m[2].trim());
    if (!Number.isNaN(tsMs)) {
      if (label.startsWith('created') && createdMs === null) {
        createdMs = tsMs;
      } else if (label.startsWith('completed')) {
        completedMs = tsMs;
      }
    }
    idx++;
  }

  const bodyLines = lines.slice(idx);
  const body = bodyLines.join('\n').trim();
  const durationMs =
    createdMs !== null && completedMs !== null && completedMs >= createdMs
      ? completedMs - createdMs
      : undefined;

  const exitMatch = /Command exited with code\s+(-?\d+)/i.exec(body);
  const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : undefined;

  // Find first meaningful non-boilerplate line
  const firstMeaningfulLine =
    bodyLines
      .map((l) => l.trim())
      .find(
        (l) =>
          l.length > 0 &&
          !/^Command output:?$/i.test(l) &&
          !/^Command exited with code/i.test(l)
      )
      ?.slice(0, 120) ??
    body.replace(/\s+/g, ' ').slice(0, 120);

  return {
    body,
    durationMs,
    exitCode,
    firstMeaningfulLine,
  };
}

/**
 * Deterministic, LLM-free 1-line thinking summary supporting all 3 Antigravity thinking formats:
 * 1. Markdown bold heading (`**Checking QuotaHub adapter**`)
 * 2. Plain text reasoning (first meaningful sentence)
 * 3. Omitted / hidden CoT (`내부 추론 (+Xk tok)`)
 */
export function summarizeThinkingDeterministically(
  thinking: string | undefined,
  hiddenThoughtTokens: number = 0
): string {
  const clean = (thinking || '').trim();
  if (!clean) {
    if (hiddenThoughtTokens > 0) {
      const k =
        hiddenThoughtTokens >= 1000
          ? `${(hiddenThoughtTokens / 1000).toFixed(1)}k`
          : `${hiddenThoughtTokens}`;
      return `내부 추론 (+${k} tok)`;
    }
    return '';
  }

  // Format 1: Markdown bold heading `**Heading**`
  const headingMatch = /\*\*([^*\n]{3,90})\*\*/.exec(clean);
  if (headingMatch && headingMatch[1]) {
    return headingMatch[1].trim();
  }

  // Format 2: Plain text — pick first meaningful line/sentence
  const firstLine =
    clean
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim())
      .find((l) => l.length > 0) ?? clean;

  const sentenceMatch = /^(.{10,110}?[.!?。])(?:\s|$)/.exec(firstLine);
  const picked = sentenceMatch ? sentenceMatch[1] : firstLine;
  return picked.length > 100 ? `${picked.slice(0, 97)}...` : picked;
}

export function classifyToolCategory(
  toolName: string
): ActivityToolBatchItem['toolCategory'] {
  const lower = (toolName || '').toLowerCase();
  if (
    lower.includes('read') ||
    lower.includes('view') ||
    lower.includes('grep') ||
    lower.includes('find') ||
    lower.includes('list') ||
    lower.includes('search') ||
    lower.includes('outline')
  ) {
    return 'read';
  }
  if (
    lower.includes('edit') ||
    lower.includes('write') ||
    lower.includes('replace') ||
    lower.includes('patch') ||
    lower.includes('create') ||
    lower.includes('delete')
  ) {
    return 'edit';
  }
  if (
    lower.includes('command') ||
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('exec') ||
    lower.includes('terminal') ||
    lower.includes('task')
  ) {
    return 'command';
  }
  if (
    lower.includes('subagent') ||
    lower.includes('agent') ||
    lower.includes('message') ||
    lower.includes('spawn') ||
    lower.includes('swarm')
  ) {
    return 'delegate';
  }
  return 'other';
}

function inferPlannerIntentTag(
  toolCalls: Array<{ toolName: string; detail: string; targetPath?: string }>,
  thinking: string | undefined,
  hasAssistantOutput: boolean
): IntentTag {
  if (toolCalls.length === 0) {
    if (hasAssistantOutput) {
      return 'respond';
    }
    return 'plan';
  }
  const names = toolCalls.map((t) => t.toolName.toLowerCase());
  const details = toolCalls.map((t) => `${t.toolName} ${t.detail} ${t.targetPath ?? ''}`.toLowerCase());

  if (names.some((n) => classifyToolCategory(n) === 'delegate')) {
    return 'delegate';
  }
  if (
    details.some(
      (d) =>
        d.includes('test') ||
        d.includes('pytest') ||
        d.includes('tsc') ||
        d.includes('build') ||
        d.includes('lint') ||
        d.includes('check') ||
        d.includes('vsce')
    ) &&
    names.some((n) => classifyToolCategory(n) === 'command')
  ) {
    return 'verify';
  }
  if (names.some((n) => classifyToolCategory(n) === 'edit')) {
    const allPlanFiles = toolCalls
      .filter((t) => classifyToolCategory(t.toolName) === 'edit')
      .every((t) => /(?:plan|task|walkthrough|design)\.md$/i.test(t.targetPath ?? ''));
    return allPlanFiles ? 'plan' : 'edit';
  }
  if (names.some((n) => classifyToolCategory(n) === 'read')) {
    return 'explore';
  }
  if (names.some((n) => classifyToolCategory(n) === 'command')) {
    return 'verify';
  }
  if (thinking && /plan|설계|아키텍처|design/i.test(thinking)) {
    return 'plan';
  }
  return 'explore';
}

export function extractSenderParentId(content: string): string | null {
  const m = SENDER_UUID_REGEX.exec(content || '');
  return m ? m[1] : null;
}

/**
 * Real-time JSONL step parser and hybrid token calculator.
 * Fixes RUNNING->DONE double counting, hidden CoT attribution, SYSTEM_MESSAGE separation,
 * FIFO parallel tool call/result pairing, duplicated timestamp headers, and compaction detection.
 */
export class StepParserAndTokenizer {
  private tokenizer: Tiktoken | null = null;
  private calibrationFactor: number;
  private systemPromptBaselineTokens: number;
  private antigravityRootDir: string;

  private currentSessionId: string = '';
  private modelId: string = '';
  private parentSessionId: string | null = null;
  private detectedRoleName: string = '';
  private spawnedSubagentRoles: Map<string, string> = new Map();
  private observedPaths: Set<string> = new Set();

  private turnCount: number = 0;
  private plannerStepCount: number = 0;
  private thoughtCounter: number = 0;
  private promptCounter: number = 0;
  private outputCounter: number = 0;

  private stepDeltaTokens: number = 0;
  private lastTurnDeltaTokens: number = 0;
  private activeContextTokens: number = 0;
  private sessionCumulativeTokens: number = 0;
  private heuristicSessionContextTokens: number = 0;

  private totalInputTokens: number = 0;
  private totalOutputTokens: number = 0;
  private totalCacheReadTokens: number = 0;
  private hasReceivedServerUsage: boolean = false;

  private serverLastInputTokens: number | null = null;
  private serverLastCacheReadTokens: number | null = null;
  private serverLastOutputTokens: number | null = null;
  private previousServerPromptTokens: number | null = null;
  private previousCacheHitRatePct: number | null = null;
  private lastUserWasManualCompact: boolean = false;
  private wasCompactedOnLastPlanner: boolean = false;
  private pendingCheckpointCompaction: boolean = false;
  private stepsSinceCompaction: number = 999;
  private lastDonePlannerTimestampMs: number | null = null;
  private lastPlannerGapMs: number | null = null;
  private lastDonePlannerModelId: string = '';
  private didModelChangeOnLastPlanner: boolean = false;
  private firstUserPromptTitle: string = '';
  private recentStepGrowthTokens: number[] = [];

  private isAgentRunning: boolean = false;
  private lastSubmittedToolName: string = 'tool';
  private pendingToolCalls: PendingToolCall[] = [];
  private fileReadCountsSinceEdit: Map<string, number> = new Map();
  private consecutiveToolErrors: number = 0;

  private categories: CategoryTokenBreakdown = {
    THOUGHT: 0,
    USER_PROMPT: 0,
    TOOL_CALL: 0,
    TOOL_RESULT: 0,
    ASSISTANT_OUTPUT: 0,
    SYSTEM_MESSAGE: 0,
  };

  private pbCrossCheck: PbCrossCheckSnapshot = {
    available: false,
    pbFileSizeBytes: 0,
    extractedUtf8Bytes: 0,
    estimatedPbTokens: 0,
    overheadDiffTokens: 0,
  };

  private events: ParsedStepEvent[] = [];
  private allEventsArchive: ParsedStepEvent[] = [];
  private eventById: Map<string, ParsedStepEvent> = new Map();
  private chartPoints: TurnChartPoint[] = [];
  private compactions: CompactionEvent[] = [];
  private stepRecords: Map<number, TrackedStepMeta> = new Map();
  private syntheticStepCounter: number = 1_000_000;
  private activityCards: ActivityStepCard[] = [];
  private cardByStepIndex: Map<number, ActivityStepCard> = new Map();
  private lastPlannerCard: ActivityStepCard | null = null;
  private lastUpdatedIso: string = new Date().toISOString();

  constructor(config: StepParserConfig) {
    this.calibrationFactor =
      config.tokenCalibrationFactor > 0 ? config.tokenCalibrationFactor : 1.0;
    this.systemPromptBaselineTokens =
      config.systemPromptBaselineTokens >= 0 ? config.systemPromptBaselineTokens : 4000;
    this.antigravityRootDir = config.antigravityRootDir ?? '';
    this.activeContextTokens = this.systemPromptBaselineTokens;
    this.heuristicSessionContextTokens = this.systemPromptBaselineTokens;

    this.tokenizer = getSharedTokenizer();
  }

  public updateConfig(config: Partial<StepParserConfig>): void {
    if (
      typeof config.tokenCalibrationFactor === 'number' &&
      config.tokenCalibrationFactor > 0
    ) {
      this.calibrationFactor = config.tokenCalibrationFactor;
    }
    if (
      typeof config.systemPromptBaselineTokens === 'number' &&
      config.systemPromptBaselineTokens >= 0
    ) {
      this.systemPromptBaselineTokens = config.systemPromptBaselineTokens;
      if (this.events.length === 0) {
        this.activeContextTokens = this.systemPromptBaselineTokens;
        this.heuristicSessionContextTokens = this.systemPromptBaselineTokens;
      }
    }
    if (typeof config.antigravityRootDir === 'string') {
      this.antigravityRootDir = config.antigravityRootDir;
    }
  }

  public countTokens(text: string): number {
    if (!text || text.length === 0) {
      return 0;
    }

    let truncatedExtraBytes = 0;
    TRUNCATED_MARKER_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TRUNCATED_MARKER_REGEX.exec(text)) !== null) {
      const parsed = parseInt(match[1], 10);
      if (!Number.isNaN(parsed) && parsed > 0) {
        truncatedExtraBytes += parsed;
      }
    }

    let rawTokens = 0;
    if (this.tokenizer && text.length <= 120_000) {
      try {
        rawTokens = this.tokenizer.encode(text).length;
      } catch {
        rawTokens = this.estimateTokensByUtf8Heuristic(text);
      }
    } else if (this.tokenizer && text.length > 120_000) {
      try {
        const sample = text.slice(0, 32_000);
        const sampleTokens = this.tokenizer.encode(sample).length;
        const ratio = sampleTokens / 32_000;
        rawTokens = Math.ceil(text.length * ratio);
      } catch {
        rawTokens = this.estimateTokensByUtf8Heuristic(text);
      }
    } else {
      rawTokens = this.estimateTokensByUtf8Heuristic(text);
    }

    if (truncatedExtraBytes > 0) {
      rawTokens += Math.ceil(truncatedExtraBytes / 3.8);
    }

    return Math.max(1, Math.round(rawTokens * this.calibrationFactor));
  }

  private estimateTokensByUtf8Heuristic(text: string): number {
    const byteLen = Buffer.byteLength(text, 'utf8');
    return Math.max(1, Math.ceil(byteLen / 3.6));
  }

  public resetActiveConversation(
    newSessionId: string = '',
    options?: { resetCumulative?: boolean }
  ): void {
    this.currentSessionId = newSessionId;
    this.modelId = '';
    this.parentSessionId = null;
    this.detectedRoleName = '';
    this.spawnedSubagentRoles.clear();
    this.observedPaths.clear();
    this.turnCount = 0;
    this.plannerStepCount = 0;
    this.thoughtCounter = 0;
    this.promptCounter = 0;
    this.outputCounter = 0;
    this.stepDeltaTokens = 0;
    this.lastTurnDeltaTokens = 0;
    this.activeContextTokens = this.systemPromptBaselineTokens;
    this.heuristicSessionContextTokens = this.systemPromptBaselineTokens;
    this.totalInputTokens = 0;
    this.totalOutputTokens = 0;
    this.totalCacheReadTokens = 0;
    this.hasReceivedServerUsage = false;
    if (options?.resetCumulative) {
      this.sessionCumulativeTokens = 0;
    }
    this.serverLastInputTokens = null;
    this.serverLastCacheReadTokens = null;
    this.serverLastOutputTokens = null;
    this.previousServerPromptTokens = null;
    this.previousCacheHitRatePct = null;
    this.lastUserWasManualCompact = false;
    this.wasCompactedOnLastPlanner = false;
    this.pendingCheckpointCompaction = false;
    this.stepsSinceCompaction = 999;
    this.lastDonePlannerTimestampMs = null;
    this.lastPlannerGapMs = null;
    this.lastDonePlannerModelId = '';
    this.didModelChangeOnLastPlanner = false;
    this.firstUserPromptTitle = '';
    this.recentStepGrowthTokens = [];
    this.isAgentRunning = false;
    this.lastSubmittedToolName = 'tool';
    this.pendingToolCalls = [];
    this.fileReadCountsSinceEdit.clear();
    this.consecutiveToolErrors = 0;
    this.categories = {
      THOUGHT: 0,
      USER_PROMPT: 0,
      TOOL_CALL: 0,
      TOOL_RESULT: 0,
      ASSISTANT_OUTPUT: 0,
      SYSTEM_MESSAGE: 0,
    };
    this.events = [];
    this.allEventsArchive = [];
    this.eventById.clear();
    this.chartPoints = [];
    this.compactions = [];
    this.stepRecords.clear();
    this.syntheticStepCounter = 1_000_000;
    this.activityCards = [];
    this.cardByStepIndex.clear();
    this.lastPlannerCard = null;
  }

  public resetSessionCumulativeTokens(): void {
    this.sessionCumulativeTokens = 0;
    this.stepDeltaTokens = 0;
    this.lastTurnDeltaTokens = 0;
  }

  public ingestJsonlLines(
    sessionId: string,
    lines: string[],
    isNewSession: boolean = false,
    isResetOrRotated: boolean = false,
    isFileUpgrade: boolean = false
  ): ParsedStepEvent[] {
    if (isFileUpgrade) {
      // Upgrading from transcript.jsonl to transcript_full.jsonl for the SAME session:
      // reset cleanly INCLUDING cumulative so we don't double-count the re-read transcript!
      this.resetActiveConversation(sessionId, { resetCumulative: true });
    } else if (
      isNewSession ||
      isResetOrRotated ||
      (sessionId && sessionId !== this.currentSessionId)
    ) {
      this.resetActiveConversation(sessionId, { resetCumulative: isResetOrRotated });
    }

    const newlyParsedEvents: ParsedStepEvent[] = [];

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }

      let record: RawTranscriptRecord;
      try {
        record = JSON.parse(trimmed) as RawTranscriptRecord;
      } catch {
        continue;
      }

      const eventsFromRecord = this.parseTranscriptRecord(sessionId, record);
      for (const ev of eventsFromRecord) {
        newlyParsedEvents.push(ev);
      }
    }

    return newlyParsedEvents;
  }

  public parseTranscriptRecord(
    sessionId: string,
    record: RawTranscriptRecord
  ): ParsedStepEvent[] {
    let stepIndex: number;
    if (typeof record.step_index === 'number') {
      stepIndex = record.step_index;
    } else {
      stepIndex = this.syntheticStepCounter++;
      while (this.stepRecords.has(stepIndex)) {
        stepIndex = this.syntheticStepCounter++;
      }
    }
    const statusRaw = (record.status ?? 'DONE').toUpperCase();
    const status: 'DONE' | 'RUNNING' | 'ERROR' =
      statusRaw === 'RUNNING' ? 'RUNNING' : statusRaw === 'ERROR' ? 'ERROR' : 'DONE';

    const timestamp = record.created_at ?? new Date().toISOString();
    this.lastUpdatedIso = timestamp;
    const recordType = (record.type ?? '').toUpperCase();

    if (typeof record.model === 'string' && record.model.trim().length > 0) {
      this.modelId = record.model.trim();
    }

    const existingMeta = this.stepRecords.get(stepIndex);
    // Exact duplicate (same step_index and already finalized as DONE/ERROR)
    if (existingMeta && existingMeta.status !== 'RUNNING' && existingMeta.status === status) {
      return [];
    }

    // Handle RUNNING -> DONE / ERROR in-place upgrade without double counting!
    if (existingMeta) {
      return this.updateExistingStepInPlace(sessionId, stepIndex, record, recordType, status, timestamp, existingMeta);
    }

    const emitted: ParsedStepEvent[] = [];

    if (recordType === 'USER_INPUT') {
      this.turnCount++;
      this.promptCounter++;
      this.isAgentRunning = true;
      // Real user prompts only occur in top-level conversations, never in spawned subagents.
      if (this.parentSessionId) {
        this.parentSessionId = null;
      }
      const rawContent = record.content ?? '';
      this.lastUserWasManualCompact = /^\s*\/compact\b/i.test(
        this.extractUserRequestBody(rawContent)
      );
      const delta = this.countTokens(rawContent);
      const summary = this.summarizeUserPrompt(rawContent, this.promptCounter);
      if (!this.firstUserPromptTitle && summary.detail) {
        this.firstUserPromptTitle = summary.detail.slice(0, 64);
      }
      this.capturePathsFromText(rawContent);

      this.applyStepDelta('USER_PROMPT', delta);
      const ev: ParsedStepEvent = {
        id: `${sessionId}-${stepIndex}-prompt`,
        sessionId,
        stepIndex,
        subStepIndex: 0,
        category: 'USER_PROMPT',
        title: summary.title,
        detail: summary.detail,
        rawDetail: rawContent.slice(0, 4000),
        timestamp,
        status,
        stepDeltaTokens: delta,
        cumulativeContextTokensAfterStep: this.activeContextTokens,
        severity: classifyStepSeverity(delta),
        isServerSynced: false,
        intentTag: 'respond',
      };
      this.pushEvent(ev);
      emitted.push(ev);

      this.registerStepMeta(stepIndex, status, emitted, delta);
      this.recordActivityCard({
        id: `card-${sessionId}-${stepIndex}`,
        stepIndex,
        sessionId,
        timestamp,
        intentTag: 'respond',
        intentLabel: '💬 내 요청',
        headline: summary.detail ? `${summary.detail.slice(0, 68)}` : summary.title,
        assistantPreview: summary.detail,
        rawAssistant: rawContent.slice(0, 4000),
        toolBatch: [],
        totalTokens: delta,
        thoughtTokens: 0,
        toolTokens: 0,
        contextAfter: this.activeContextTokens,
        severity: classifyStepSeverity(delta),
        isCompaction: false,
        hasError: status === 'ERROR',
        categoryBuckets: ['prompt'],
      });
      return emitted;
    }

    if (recordType === 'SYSTEM_MESSAGE') {
      const rawContent = record.content ?? '';
      const sender = extractSenderParentId(rawContent);
      // Only infer parentSessionId from a SYSTEM_MESSAGE sender when this session is NOT a
      // user-driven root conversation (turnCount === 0) and the sender is NOT a child subagent
      // spawned by this very session (which reports completion back via `sender=<childUuid>`).
      if (
        sender &&
        sender !== sessionId &&
        !this.parentSessionId &&
        this.turnCount === 0 &&
        !this.spawnedSubagentRoles.has(sender)
      ) {
        this.parentSessionId = sender;
      }
      if (!this.detectedRoleName) {
        const rm = ROLE_TAG_REGEX.exec(rawContent);
        const extractedRole = rm?.[1] ?? rm?.[2];
        if (extractedRole) {
          this.detectedRoleName = extractedRole.trim();
        }
      }
      this.capturePathsFromText(rawContent);
      this.isAgentRunning = true;

      if (rawContent.trim().length > 0) {
        const delta = this.countTokens(rawContent);
        this.applyStepDelta('SYSTEM_MESSAGE', delta);

        const cleanPreview = rawContent
          .replace(/<SYSTEM_MESSAGE>|<\/SYSTEM_MESSAGE>/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 110);

        const knownSenderRole = sender ? this.spawnedSubagentRoles.get(sender) : undefined;
        const isPipelineDone = /pipeline completed/i.test(rawContent);
        const title = knownSenderRole
          ? isPipelineDone
            ? `서브에이전트 완료 보고 · ${knownSenderRole}`
            : `서브에이전트 메시지 · ${knownSenderRole}`
          : sender
          ? isPipelineDone
            ? `서브에이전트 완료 보고 (${sender.slice(0, 6)})`
            : `에이전트 간 메시지 (${sender.slice(0, 6)})`
          : /subagent/i.test(rawContent)
          ? `서브에이전트 알림 (#${stepIndex})`
          : /task id/i.test(rawContent)
          ? `백그라운드 작업 완료 알림`
          : `시스템 알림 (#${stepIndex})`;

        const ev: ParsedStepEvent = {
          id: `${sessionId}-${stepIndex}-system`,
          sessionId,
          stepIndex,
          subStepIndex: 0,
          category: 'SYSTEM_MESSAGE',
          title,
          detail: cleanPreview,
          rawDetail: rawContent.slice(0, 4000),
          timestamp,
          status,
          stepDeltaTokens: delta,
          cumulativeContextTokensAfterStep: this.activeContextTokens,
          severity: classifyStepSeverity(delta),
          isServerSynced: false,
          intentTag: 'system',
        };
        this.pushEvent(ev);
        emitted.push(ev);
        this.registerStepMeta(stepIndex, status, emitted, delta);
        this.recordActivityCard({
          id: `card-${sessionId}-${stepIndex}`,
          stepIndex,
          sessionId,
          timestamp,
          intentTag: 'system',
          intentLabel: INTENT_LABELS_KO.system,
          headline: title,
          assistantPreview: cleanPreview,
          rawAssistant: rawContent.slice(0, 4000),
          toolBatch: [],
          totalTokens: delta,
          thoughtTokens: 0,
          toolTokens: 0,
          contextAfter: this.activeContextTokens,
          severity: classifyStepSeverity(delta),
          isCompaction: false,
          hasError: status === 'ERROR',
          categoryBuckets: ['system'],
        });
      }
      return emitted;
    }

    if (recordType === 'CHECKPOINT') {
      const hasServerTokens =
        typeof record.input_tokens === 'number' ||
        typeof record.cache_read_tokens === 'number' ||
        typeof record.output_tokens === 'number';
      const srvInput = typeof record.input_tokens === 'number' ? record.input_tokens : 0;
      const srvCache = typeof record.cache_read_tokens === 'number' ? record.cache_read_tokens : 0;
      const srvOutput = typeof record.output_tokens === 'number' ? record.output_tokens : 0;

      if (hasServerTokens) {
        this.totalInputTokens += srvInput;
        this.totalCacheReadTokens += srvCache;
        this.totalOutputTokens += srvOutput;
        this.hasReceivedServerUsage = true;
      }

      this.pendingCheckpointCompaction = true;
      this.stepsSinceCompaction = 0;
      this.isAgentRunning = true;

      const ev: ParsedStepEvent = {
        id: `${sessionId}-${stepIndex}-checkpoint`,
        sessionId,
        stepIndex,
        subStepIndex: 0,
        category: 'SYSTEM_MESSAGE',
        title: '자동 컴팩션 체크포인트',
        detail: '컨텍스트 요약(컴팩션) 생성 완료',
        timestamp,
        status,
        stepDeltaTokens: srvOutput,
        cumulativeContextTokensAfterStep: this.activeContextTokens,
        severity: 'low',
        serverInputTokens: hasServerTokens ? srvInput : undefined,
        serverCacheReadTokens: hasServerTokens ? srvCache : undefined,
        serverOutputTokens: hasServerTokens ? srvOutput : undefined,
        isServerSynced: hasServerTokens,
        model: this.modelId || undefined,
        isCompaction: true,
        intentTag: 'system',
      };
      this.pushEvent(ev);
      emitted.push(ev);
      this.registerStepMeta(
        stepIndex,
        status,
        emitted,
        srvOutput,
        hasServerTokens ? srvInput : undefined,
        hasServerTokens ? srvCache : undefined,
        hasServerTokens ? srvOutput : undefined,
        hasServerTokens,
        false,
        0,
        true,
        0
      );
      this.recordActivityCard({
        id: `card-${sessionId}-${stepIndex}`,
        stepIndex,
        sessionId,
        timestamp,
        intentTag: 'system',
        intentLabel: '🗜️ 컴팩션',
        headline: '자동 컴팩션 요약 생성 완료',
        toolBatch: [],
        totalTokens: srvOutput,
        thoughtTokens: 0,
        toolTokens: 0,
        contextAfter: this.activeContextTokens,
        severity: 'low',
        isCompaction: true,
        hasError: status === 'ERROR',
        categoryBuckets: ['system'],
      });
      return emitted;
    }

    if (recordType === 'PLANNER_RESPONSE') {
      return this.parsePlannerResponse(sessionId, stepIndex, record, status, timestamp);
    }

    // GENERIC -> TOOL_RESULT paired FIFO with pending tool call
    const resultContent = record.content ?? '';
    if (resultContent.trim().length > 0 || status === 'RUNNING') {
      const stripped = stripToolResultTimestampHeaders(resultContent);
      const paired = this.pendingToolCalls.length > 0 ? this.pendingToolCalls.shift() : undefined;
      const toolName = paired?.toolName ?? this.lastSubmittedToolName;
      const targetPath = paired?.targetPath;
      const isErr =
        status === 'ERROR' ||
        (typeof stripped.exitCode === 'number' && stripped.exitCode !== 0) ||
        /^Error:/i.test(stripped.body);

      if (status !== 'RUNNING') {
        if (isErr) {
          this.consecutiveToolErrors++;
        } else {
          this.consecutiveToolErrors = 0;
        }
      }

      // State machine: tool completion keeps agent running (waiting for next PLANNER_RESPONSE)
      this.isAgentRunning = true;

      const resultDelta = this.countTokens(stripped.body || resultContent);
      const resultInfo = this.summarizeToolResult(
        stripped.body || resultContent,
        stepIndex,
        toolName,
        targetPath,
        stripped.exitCode,
        stripped.durationMs,
        stripped.firstMeaningfulLine
      );
      this.applyStepDelta('TOOL_RESULT', resultDelta);

      const ev: ParsedStepEvent = {
        id: `${sessionId}-${stepIndex}-result`,
        sessionId,
        stepIndex,
        subStepIndex: 0,
        category: 'TOOL_RESULT',
        title: resultInfo.title,
        detail: resultInfo.detail,
        rawDetail: (stripped.body || resultContent).slice(0, 4000),
        timestamp,
        status: isErr ? 'ERROR' : status,
        stepDeltaTokens: resultDelta,
        cumulativeContextTokensAfterStep: this.activeContextTokens,
        severity: classifyStepSeverity(resultDelta),
        isServerSynced: false,
        toolName,
        targetPath,
        durationMs: stripped.durationMs,
        exitCode: stripped.exitCode,
        isError: isErr,
        pairedToolCallId: paired?.eventId,
      };
      this.pushEvent(ev);
      emitted.push(ev);
      this.registerStepMeta(stepIndex, status, emitted, resultDelta);

      // Capture spawned child subagent conversationId -> Role/TypeName mapping!
      if (paired?.subagentDisplayName) {
        const childMatch = CHILD_CONV_UUID_REGEX.exec(stripped.body || resultContent);
        if (childMatch && childMatch[1]) {
          this.spawnedSubagentRoles.set(childMatch[1], paired.subagentDisplayName);
        }
      }

      // Attach tool result into the parent planner card's toolBatch!
      this.attachToolResultToCard(paired, ev, stripped.firstMeaningfulLine);
    }

    return emitted;
  }

  private parsePlannerResponse(
    sessionId: string,
    stepIndex: number,
    record: RawTranscriptRecord,
    status: 'DONE' | 'RUNNING' | 'ERROR',
    timestamp: string
  ): ParsedStepEvent[] {
    const emitted: ParsedStepEvent[] = [];
    this.plannerStepCount++;

    const hasServerTokens =
      typeof record.input_tokens === 'number' ||
      typeof record.cache_read_tokens === 'number' ||
      typeof record.output_tokens === 'number';

    const srvInput = typeof record.input_tokens === 'number' ? record.input_tokens : 0;
    const srvCache = typeof record.cache_read_tokens === 'number' ? record.cache_read_tokens : 0;
    const srvOutput = typeof record.output_tokens === 'number' ? record.output_tokens : 0;

    // Compaction & cache drop detection
    let isCompaction = false;
    let compactionDropTokens = 0;
    if (hasServerTokens) {
      const currentPromptTokens = srvInput + srvCache;
      const isFinalizedPlanner = status !== 'RUNNING';
      const parsedTsMs = Date.parse(timestamp);

      if (isFinalizedPlanner) {
        if (this.serverLastInputTokens !== null && this.serverLastCacheReadTokens !== null) {
          const prevTotalIn = this.serverLastInputTokens + this.serverLastCacheReadTokens;
          if (prevTotalIn > 0) {
            this.previousCacheHitRatePct =
              Math.round((this.serverLastCacheReadTokens / prevTotalIn) * 1000) / 10;
          }
        }
        if (Number.isFinite(parsedTsMs) && parsedTsMs > 0) {
          this.lastPlannerGapMs =
            this.lastDonePlannerTimestampMs !== null
              ? Math.max(0, parsedTsMs - this.lastDonePlannerTimestampMs)
              : null;
          this.lastDonePlannerTimestampMs = parsedTsMs;
        }
        const currModelNorm = (this.modelId || '').trim().toLowerCase();
        this.didModelChangeOnLastPlanner =
          Boolean(this.lastDonePlannerModelId) &&
          Boolean(currModelNorm) &&
          currModelNorm !== this.lastDonePlannerModelId;
        if (currModelNorm) {
          this.lastDonePlannerModelId = currModelNorm;
        }
      }

      if (
        this.previousServerPromptTokens !== null &&
        this.previousServerPromptTokens > 0 &&
        currentPromptTokens > 0
      ) {
        const drop = this.previousServerPromptTokens - currentPromptTokens;
        const dropPct = drop / this.previousServerPromptTokens;
        if ((drop >= 20_000 && dropPct >= 0.2) || (this.pendingCheckpointCompaction && drop > 0)) {
          isCompaction = true;
          compactionDropTokens = drop;
          this.pendingCheckpointCompaction = false;
          this.stepsSinceCompaction = 0;
          this.compactions.push({
            stepIndex,
            beforeTokens: this.previousServerPromptTokens,
            afterTokens: currentPromptTokens,
            dropTokens: drop,
            dropPct: Math.round(dropPct * 1000) / 10,
            timestamp,
            model: this.modelId || undefined,
            isManualCompact: this.lastUserWasManualCompact,
          });
        } else {
          if (this.pendingCheckpointCompaction && isFinalizedPlanner) {
            this.pendingCheckpointCompaction = false;
          }
          if (isFinalizedPlanner) {
            this.stepsSinceCompaction = Math.min(999, this.stepsSinceCompaction + 1);
          }
          const growth = currentPromptTokens - this.previousServerPromptTokens;
          if (growth > 0) {
            this.recentStepGrowthTokens.push(growth);
            if (this.recentStepGrowthTokens.length > 10) {
              this.recentStepGrowthTokens.shift();
            }
          }
        }
      } else if (this.pendingCheckpointCompaction) {
        isCompaction = true;
        this.pendingCheckpointCompaction = false;
        this.stepsSinceCompaction = 0;
      } else if (isFinalizedPlanner) {
        this.stepsSinceCompaction = Math.min(999, this.stepsSinceCompaction + 1);
      }
      this.wasCompactedOnLastPlanner = isCompaction || this.stepsSinceCompaction <= 1;
      if (currentPromptTokens > 0) {
        this.previousServerPromptTokens = currentPromptTokens;
      }

      this.serverLastInputTokens = srvInput;
      this.serverLastCacheReadTokens = srvCache;
      this.serverLastOutputTokens = srvOutput;
      this.totalInputTokens += srvInput;
      this.totalOutputTokens += srvOutput;
      this.totalCacheReadTokens += srvCache;
      this.hasReceivedServerUsage = true;
    }

    const hasToolCalls = Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
    // Fixed isAgentRunning state machine:
    // RUNNING or tool calls pending -> true; DONE with no tool calls -> false
    this.isAgentRunning = status === 'RUNNING' || hasToolCalls;

    let subIdx = 0;
    let turnSubStepsSum = 0;
    let thoughtEvent: ParsedStepEvent | null = null;
    const cardTools: ActivityToolBatchItem[] = [];
    const intentToolInfo: Array<{ toolName: string; detail: string; targetPath?: string }> = [];
    const cardBuckets = new Set<ActivityStepCard['categoryBuckets'][number]>();
    let thoughtTokensTotal = 0;
    let toolCallTokensTotal = 0;

    // 1. THOUGHT
    if (record.thinking && record.thinking.trim().length > 0) {
      this.thoughtCounter++;
      const thoughtDelta = this.countTokens(record.thinking);
      turnSubStepsSum += thoughtDelta;
      thoughtTokensTotal += thoughtDelta;
      this.applyStepDelta('THOUGHT', thoughtDelta);
      cardBuckets.add('thought');

      const summaryLine = summarizeThinkingDeterministically(record.thinking);
      const ev: ParsedStepEvent = {
        id: `${sessionId}-${stepIndex}-thought-${subIdx}`,
        sessionId,
        stepIndex,
        subStepIndex: subIdx++,
        category: 'THOUGHT',
        title: `Thought #${this.thoughtCounter}`,
        detail: summaryLine || record.thinking.trim().split(/\r?\n/)[0]?.slice(0, 90) || '',
        rawDetail: record.thinking.slice(0, 4000),
        timestamp,
        status,
        stepDeltaTokens: thoughtDelta,
        cumulativeContextTokensAfterStep: this.activeContextTokens,
        severity: classifyStepSeverity(thoughtDelta),
        serverInputTokens: hasServerTokens ? srvInput : undefined,
        serverCacheReadTokens: hasServerTokens ? srvCache : undefined,
        serverOutputTokens: hasServerTokens ? srvOutput : undefined,
        isServerSynced: hasServerTokens,
        model: this.modelId || undefined,
        summaryLine,
        isCompaction,
      };
      this.pushEvent(ev);
      emitted.push(ev);
      thoughtEvent = ev;
    }

    // 2. TOOL_CALLs
    if (hasToolCalls && record.tool_calls) {
      for (const tc of record.tool_calls) {
        const toolInfo = this.summarizeToolCall(tc);
        this.lastSubmittedToolName = toolInfo.toolName;
        const serializedArgs =
          typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {});
        const callDelta = this.countTokens(`${toolInfo.toolName} ${serializedArgs}`);
        turnSubStepsSum += callDelta;
        toolCallTokensTotal += callDelta;
        this.applyStepDelta('TOOL_CALL', callDelta);

        const toolCat = classifyToolCategory(toolInfo.toolName);
        if (toolCat === 'read') {
          cardBuckets.add('read');
          if (toolInfo.targetPath && isDirectFileReadTool(toolInfo.toolName)) {
            const normPath = toolInfo.targetPath.toLowerCase();
            this.fileReadCountsSinceEdit.set(
              normPath,
              (this.fileReadCountsSinceEdit.get(normPath) ?? 0) + 1
            );
          }
        } else if (toolCat === 'edit') {
          cardBuckets.add('edit');
          if (toolInfo.targetPath) {
            // File was edited -> clear repeated-read loop counter for this file
            this.fileReadCountsSinceEdit.set(toolInfo.targetPath.toLowerCase(), 0);
          }
        } else if (toolCat === 'command') {
          cardBuckets.add('command');
        }

        if (toolInfo.targetPath) {
          this.observedPaths.add(toolInfo.targetPath);
        }

        const evId = `${sessionId}-${stepIndex}-toolcall-${subIdx}`;
        const ev: ParsedStepEvent = {
          id: evId,
          sessionId,
          stepIndex,
          subStepIndex: subIdx++,
          category: 'TOOL_CALL',
          title: toolInfo.title,
          detail: toolInfo.detail,
          rawDetail: serializedArgs.slice(0, 4000),
          timestamp,
          status,
          stepDeltaTokens: callDelta,
          cumulativeContextTokensAfterStep: this.activeContextTokens,
          severity: classifyStepSeverity(callDelta),
          isServerSynced: hasServerTokens,
          model: this.modelId || undefined,
          toolName: toolInfo.toolName,
          targetPath: toolInfo.targetPath,
        };
        this.pushEvent(ev);
        emitted.push(ev);

        this.pendingToolCalls.push({
          eventId: evId,
          stepIndex,
          toolName: toolInfo.toolName,
          targetPath: toolInfo.targetPath,
          title: toolInfo.title,
          toolCategory: toolCat,
          callTokens: callDelta,
          subagentDisplayName: toolInfo.subagentDisplayName,
          summaryHint: toolInfo.summaryHint,
        });

        cardTools.push({
          callEventId: evId,
          toolName: toolInfo.toolName,
          title: toolInfo.title,
          targetPath: toolInfo.targetPath,
          status: 'RUNNING',
          tokens: callDelta,
          toolCategory: toolCat,
        });
        intentToolInfo.push({
          toolName: toolInfo.toolName,
          detail: toolInfo.detail,
          targetPath: toolInfo.targetPath,
        });
      }
    }

    // 3. ASSISTANT_OUTPUT
    let assistantPreview: string | undefined;
    if (record.content && record.content.trim().length > 0) {
      this.outputCounter++;
      const outDelta = this.countTokens(record.content);
      turnSubStepsSum += outDelta;
      this.applyStepDelta('ASSISTANT_OUTPUT', outDelta);
      cardBuckets.add('output');

      assistantPreview = record.content.trim().split(/\r?\n/)[0]?.slice(0, 110) ?? '';
      const ev: ParsedStepEvent = {
        id: `${sessionId}-${stepIndex}-output-${subIdx}`,
        sessionId,
        stepIndex,
        subStepIndex: subIdx++,
        category: 'ASSISTANT_OUTPUT',
        title: `Output #${this.outputCounter}`,
        detail: assistantPreview,
        rawDetail: record.content.slice(0, 4000),
        timestamp,
        status,
        stepDeltaTokens: outDelta,
        cumulativeContextTokensAfterStep: this.activeContextTokens,
        severity: classifyStepSeverity(outDelta),
        serverInputTokens: hasServerTokens ? srvInput : undefined,
        serverCacheReadTokens: hasServerTokens ? srvCache : undefined,
        serverOutputTokens: hasServerTokens ? srvOutput : undefined,
        isServerSynced: hasServerTokens,
        model: this.modelId || undefined,
      };
      this.pushEvent(ev);
      emitted.push(ev);
    }

    // 4. Hidden CoT Reconciliation -> ALWAYS attribute excess server output_tokens to THOUGHT (never TOOL_CALL!)
    let hiddenThoughtTokens = 0;
    if (hasServerTokens) {
      if (srvOutput > turnSubStepsSum) {
        hiddenThoughtTokens = srvOutput - turnSubStepsSum;
        thoughtTokensTotal += hiddenThoughtTokens;
        cardBuckets.add('thought');

        if (thoughtEvent) {
          thoughtEvent.stepDeltaTokens += hiddenThoughtTokens;
          thoughtEvent.hiddenThoughtTokens = hiddenThoughtTokens;
          thoughtEvent.severity = classifyStepSeverity(thoughtEvent.stepDeltaTokens);
          this.categories.THOUGHT += hiddenThoughtTokens;
          this.heuristicSessionContextTokens += hiddenThoughtTokens;
          this.stepDeltaTokens = thoughtEvent.stepDeltaTokens;
          this.sessionCumulativeTokens += hiddenThoughtTokens;
        } else {
          // 0 visible thinking substeps (or 0 visible substeps total): emit synthetic THOUGHT event!
          this.thoughtCounter++;
          const summaryLine = summarizeThinkingDeterministically('', hiddenThoughtTokens);
          this.applyStepDelta('THOUGHT', hiddenThoughtTokens);
          const syntheticThought: ParsedStepEvent = {
            id: `${sessionId}-${stepIndex}-thought-hidden`,
            sessionId,
            stepIndex,
            subStepIndex: subIdx++,
            category: 'THOUGHT',
            title: `Thought #${this.thoughtCounter} (내부 추론)`,
            detail: summaryLine,
            timestamp,
            status,
            stepDeltaTokens: hiddenThoughtTokens,
            cumulativeContextTokensAfterStep: this.activeContextTokens,
            severity: classifyStepSeverity(hiddenThoughtTokens),
            serverInputTokens: srvInput,
            serverCacheReadTokens: srvCache,
            serverOutputTokens: srvOutput,
            isServerSynced: true,
            model: this.modelId || undefined,
            summaryLine,
            hiddenThoughtTokens,
            isCompaction,
          };
          this.pushEvent(syntheticThought);
          emitted.push(syntheticThought);
          thoughtEvent = syntheticThought;
        }
      }

      // Hidden thinking tokens are billed in totalOutputTokens/effectiveTokens,
      // but are NOT retained in the next turn's prompt context window!
      const retainedOutput = Math.max(0, srvOutput - hiddenThoughtTokens);
      const serverTotalActive = srvInput + srvCache + retainedOutput;
      if (serverTotalActive > 0) {
        this.activeContextTokens = serverTotalActive;
        // Guarantee sessionCumulativeTokens is never inverted below activeContextTokens
        if (this.sessionCumulativeTokens < this.activeContextTokens) {
          this.sessionCumulativeTokens = this.activeContextTokens;
        }
        if (emitted.length > 0) {
          emitted[emitted.length - 1].cumulativeContextTokensAfterStep = this.activeContextTokens;
        }
      }
      this.lastTurnDeltaTokens = Math.max(turnSubStepsSum, srvOutput);
    } else {
      this.lastTurnDeltaTokens = turnSubStepsSum;
    }

    const intentTag = inferPlannerIntentTag(
      intentToolInfo,
      record.thinking,
      Boolean(assistantPreview)
    );
    for (const ev of emitted) {
      ev.intentTag = intentTag;
    }

    const thoughtSummary = summarizeThinkingDeterministically(record.thinking, hiddenThoughtTokens);
    const headline = buildActionFirstKoreanHeadline({
      intentTag,
      toolBatch: cardTools,
      thoughtSummary,
      assistantPreview,
      stepIndex,
    });

    const card: ActivityStepCard = {
      id: `card-${sessionId}-${stepIndex}`,
      stepIndex,
      sessionId,
      timestamp,
      intentTag,
      intentLabel: INTENT_LABELS_KO[intentTag],
      headline,
      thoughtSummary: thoughtSummary || undefined,
      rawThinking: record.thinking?.slice(0, 4000),
      assistantPreview,
      rawAssistant: record.content?.slice(0, 4000),
      toolBatch: cardTools,
      totalTokens: Math.max(turnSubStepsSum, hasServerTokens ? srvOutput : 0),
      thoughtTokens: thoughtTokensTotal,
      toolTokens: toolCallTokensTotal,
      contextAfter: this.activeContextTokens,
      severity: classifyStepSeverity(Math.max(turnSubStepsSum, hasServerTokens ? srvOutput : 0)),
      isCompaction,
      compactionDropTokens: isCompaction ? compactionDropTokens : undefined,
      hasError: status === 'ERROR',
      categoryBuckets: Array.from(cardBuckets),
    };
    this.recordActivityCard(card);
    this.lastPlannerCard = card;

    this.chartPoints.push({
      turnNumber: this.chartPoints.length + 1,
      stepIndex,
      activeContextTokens: this.activeContextTokens,
      turnDeltaTokens: this.lastTurnDeltaTokens,
      isSpike: this.lastTurnDeltaTokens >= 2500,
      isCompaction,
      label: `Step #${stepIndex}`,
    });

    this.registerStepMeta(
      stepIndex,
      status,
      emitted,
      this.lastTurnDeltaTokens,
      hasServerTokens ? srvInput : undefined,
      hasServerTokens ? srvCache : undefined,
      hasServerTokens ? srvOutput : undefined,
      hasServerTokens,
      true,
      cardTools.length,
      hasServerTokens && srvInput + srvCache > 0,
      hiddenThoughtTokens
    );

    if (hasServerTokens && srvInput + srvCache > 0) {
      this.lastUserWasManualCompact = false;
    }
    return emitted;
  }

  /**
   * Updates an already-tracked RUNNING step in-place when its DONE / ERROR record arrives.
   * Reconciles thinking, tool_calls, assistant content, hidden CoT, compaction, and server tokens
   * strictly incrementally so zero double-counting occurs AND zero streamed fields are dropped.
   */
  private updateExistingStepInPlace(
    sessionId: string,
    stepIndex: number,
    record: RawTranscriptRecord,
    recordType: string,
    status: 'DONE' | 'RUNNING' | 'ERROR',
    timestamp: string,
    meta: TrackedStepMeta
  ): ParsedStepEvent[] {
    meta.status = status;
    const updated: ParsedStepEvent[] = [];

    if (recordType === 'GENERIC' || recordType === 'TOOL_RESULT' || recordType === '') {
      const existingEv = meta.eventIds.length > 0 ? this.eventById.get(meta.eventIds[0]) : undefined;
      if (!existingEv) {
        return [];
      }
      const rawContent = record.content ?? '';
      const stripped = stripToolResultTimestampHeaders(rawContent);
      const isErr =
        status === 'ERROR' ||
        (typeof stripped.exitCode === 'number' && stripped.exitCode !== 0) ||
        /^Error:/i.test(stripped.body);

      if (status !== 'RUNNING') {
        if (isErr) {
          this.consecutiveToolErrors++;
        } else {
          this.consecutiveToolErrors = 0;
        }
      }

      const newDelta = this.countTokens(stripped.body || rawContent);
      const incremental = newDelta - existingEv.stepDeltaTokens;
      if (incremental !== 0) {
        this.categories.TOOL_RESULT = Math.max(0, this.categories.TOOL_RESULT + incremental);
        this.activeContextTokens = Math.max(0, this.activeContextTokens + incremental);
        this.heuristicSessionContextTokens = Math.max(
          0,
          this.heuristicSessionContextTokens + incremental
        );
        this.sessionCumulativeTokens = Math.max(
          this.activeContextTokens,
          this.sessionCumulativeTokens + incremental
        );
        this.stepDeltaTokens = newDelta;
      }

      const info = this.summarizeToolResult(
        stripped.body || rawContent,
        stepIndex,
        existingEv.toolName ?? this.lastSubmittedToolName,
        existingEv.targetPath,
        stripped.exitCode,
        stripped.durationMs,
        stripped.firstMeaningfulLine
      );

      existingEv.status = isErr ? 'ERROR' : status;
      existingEv.title = info.title;
      existingEv.detail = info.detail;
      existingEv.rawDetail = (stripped.body || rawContent).slice(0, 4000);
      existingEv.timestamp = timestamp;
      existingEv.stepDeltaTokens = newDelta;
      existingEv.cumulativeContextTokensAfterStep = this.activeContextTokens;
      existingEv.severity = classifyStepSeverity(newDelta);
      existingEv.durationMs = stripped.durationMs;
      existingEv.exitCode = stripped.exitCode;
      existingEv.isError = isErr;
      meta.totalDeltaTokens = newDelta;

      // Update exact paired item inside owning planner card toolBatch
      const ownerCard = this.findPlannerCardForToolEvent(existingEv);
      if (ownerCard) {
        const batchItem =
          (existingEv.pairedToolCallId
            ? ownerCard.toolBatch.find((b) => b.callEventId === existingEv.pairedToolCallId)
            : undefined) ??
          ownerCard.toolBatch.find(
            (b) =>
              b.status === 'RUNNING' &&
              b.toolName === existingEv.toolName &&
              b.targetPath === existingEv.targetPath
          ) ??
          ownerCard.toolBatch.find(
            (b) => b.toolName === existingEv.toolName && b.targetPath === existingEv.targetPath
          );
        if (batchItem) {
          batchItem.status = existingEv.status;
          batchItem.durationMs = stripped.durationMs;
          batchItem.exitCode = stripped.exitCode;
          batchItem.tokens = Math.max(0, batchItem.tokens + incremental);
          batchItem.outputPreview = stripped.firstMeaningfulLine;
          batchItem.rawOutput = existingEv.rawDetail;
          ownerCard.totalTokens = Math.max(0, ownerCard.totalTokens + incremental);
          ownerCard.toolTokens = Math.max(0, ownerCard.toolTokens + incremental);
          ownerCard.contextAfter = this.activeContextTokens;
          ownerCard.severity = classifyStepSeverity(ownerCard.totalTokens);
          if (isErr) {
            ownerCard.hasError = true;
          }
          ownerCard.headline = buildActionFirstKoreanHeadline({
            intentTag: ownerCard.intentTag,
            toolBatch: ownerCard.toolBatch,
            thoughtSummary: ownerCard.thoughtSummary,
            assistantPreview: ownerCard.assistantPreview,
            stepIndex: ownerCard.stepIndex,
          });
        }
      }

      if (existingEv.toolName && classifyToolCategory(existingEv.toolName) === 'delegate') {
        const childMatch = CHILD_CONV_UUID_REGEX.exec(stripped.body || rawContent);
        const callEv = existingEv.pairedToolCallId
          ? this.eventById.get(existingEv.pairedToolCallId)
          : undefined;
        if (childMatch && childMatch[1] && callEv?.detail) {
          this.spawnedSubagentRoles.set(childMatch[1], callEv.detail);
        }
      }

      updated.push(existingEv);
      return updated;
    }

    if (recordType === 'PLANNER_RESPONSE') {
      const hasServerTokens =
        typeof record.input_tokens === 'number' ||
        typeof record.cache_read_tokens === 'number' ||
        typeof record.output_tokens === 'number';
      const srvInput = typeof record.input_tokens === 'number' ? record.input_tokens : 0;
      const srvCache = typeof record.cache_read_tokens === 'number' ? record.cache_read_tokens : 0;
      const srvOutput = typeof record.output_tokens === 'number' ? record.output_tokens : 0;

      const card = this.cardByStepIndex.get(stepIndex);
      const cardBuckets = new Set<ActivityStepCard['categoryBuckets'][number]>(
        card?.categoryBuckets ?? []
      );
      let nextSubIdx = meta.eventIds.length;
      let isCompaction = card?.isCompaction ?? false;
      let compactionDropTokens = card?.compactionDropTokens ?? 0;

      // 1. Reconcile thinking (new or expanded from RUNNING -> DONE)
      let thoughtEv = meta.eventIds
        .map((id) => this.eventById.get(id))
        .find((e) => e?.category === 'THOUGHT');

      if (record.thinking && record.thinking.trim().length > 0) {
        const newThoughtVisible = this.countTokens(record.thinking);
        const summaryLine = summarizeThinkingDeterministically(record.thinking);
        cardBuckets.add('thought');

        if (thoughtEv) {
          const prevVisible = Math.max(0, thoughtEv.stepDeltaTokens - meta.hiddenThoughtAccounted);
          const inc = Math.max(0, newThoughtVisible - prevVisible);
          if (inc > 0) {
            thoughtEv.stepDeltaTokens += inc;
            this.applyStepDelta('THOUGHT', inc);
            meta.totalDeltaTokens += inc;
            if (card) {
              card.thoughtTokens += inc;
              card.totalTokens += inc;
            }
          }
          thoughtEv.detail =
            summaryLine || record.thinking.trim().split(/\r?\n/)[0]?.slice(0, 90) || '';
          thoughtEv.rawDetail = record.thinking.slice(0, 4000);
          thoughtEv.summaryLine = summaryLine;
          thoughtEv.severity = classifyStepSeverity(thoughtEv.stepDeltaTokens);
        } else {
          this.thoughtCounter++;
          this.applyStepDelta('THOUGHT', newThoughtVisible);
          meta.totalDeltaTokens += newThoughtVisible;
          const evId = `${sessionId}-${stepIndex}-thought-${nextSubIdx}`;
          const createdThought: ParsedStepEvent = {
            id: evId,
            sessionId,
            stepIndex,
            subStepIndex: nextSubIdx++,
            category: 'THOUGHT',
            title: `Thought #${this.thoughtCounter}`,
            detail: summaryLine || record.thinking.trim().split(/\r?\n/)[0]?.slice(0, 90) || '',
            rawDetail: record.thinking.slice(0, 4000),
            timestamp,
            status,
            stepDeltaTokens: newThoughtVisible,
            cumulativeContextTokensAfterStep: this.activeContextTokens,
            severity: classifyStepSeverity(newThoughtVisible),
            isServerSynced: hasServerTokens,
            model: this.modelId || undefined,
            summaryLine,
          };
          this.pushEvent(createdThought);
          meta.eventIds.push(evId);
          thoughtEv = createdThought;
          if (card) {
            card.thoughtTokens += newThoughtVisible;
            card.totalTokens += newThoughtVisible;
          }
        }
        if (card) {
          card.rawThinking = record.thinking.slice(0, 4000);
          card.thoughtSummary = summaryLine || card.thoughtSummary;
        }
      }

      // 2. Reconcile newly arrived tool_calls (critical when RUNNING had 0 tool_calls and DONE emits them!)
      const incomingToolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
      const intentToolInfo: Array<{ toolName: string; detail: string; targetPath?: string }> = [];
      for (let i = 0; i < incomingToolCalls.length; i++) {
        const tc = incomingToolCalls[i];
        const toolInfo = this.summarizeToolCall(tc);
        intentToolInfo.push({
          toolName: toolInfo.toolName,
          detail: toolInfo.detail,
          targetPath: toolInfo.targetPath,
        });

        if (i < meta.toolCallCount) {
          continue;
        }

        this.lastSubmittedToolName = toolInfo.toolName;
        const serializedArgs =
          typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {});
        const callDelta = this.countTokens(`${toolInfo.toolName} ${serializedArgs}`);
        this.applyStepDelta('TOOL_CALL', callDelta);
        meta.totalDeltaTokens += callDelta;

        const toolCat = classifyToolCategory(toolInfo.toolName);
        if (toolCat === 'read') {
          cardBuckets.add('read');
          if (toolInfo.targetPath && isDirectFileReadTool(toolInfo.toolName)) {
            const normPath = toolInfo.targetPath.toLowerCase();
            this.fileReadCountsSinceEdit.set(
              normPath,
              (this.fileReadCountsSinceEdit.get(normPath) ?? 0) + 1
            );
          }
        } else if (toolCat === 'edit') {
          cardBuckets.add('edit');
          if (toolInfo.targetPath) {
            this.fileReadCountsSinceEdit.set(toolInfo.targetPath.toLowerCase(), 0);
          }
        } else if (toolCat === 'command') {
          cardBuckets.add('command');
        }

        if (toolInfo.targetPath) {
          this.observedPaths.add(toolInfo.targetPath);
        }

        const evId = `${sessionId}-${stepIndex}-toolcall-${nextSubIdx}`;
        const toolEv: ParsedStepEvent = {
          id: evId,
          sessionId,
          stepIndex,
          subStepIndex: nextSubIdx++,
          category: 'TOOL_CALL',
          title: toolInfo.title,
          detail: toolInfo.detail,
          rawDetail: serializedArgs.slice(0, 4000),
          timestamp,
          status,
          stepDeltaTokens: callDelta,
          cumulativeContextTokensAfterStep: this.activeContextTokens,
          severity: classifyStepSeverity(callDelta),
          isServerSynced: hasServerTokens,
          model: this.modelId || undefined,
          toolName: toolInfo.toolName,
          targetPath: toolInfo.targetPath,
        };
        this.pushEvent(toolEv);
        meta.eventIds.push(evId);

        this.pendingToolCalls.push({
          eventId: evId,
          stepIndex,
          toolName: toolInfo.toolName,
          targetPath: toolInfo.targetPath,
          title: toolInfo.title,
          toolCategory: toolCat,
          callTokens: callDelta,
          subagentDisplayName: toolInfo.subagentDisplayName,
          summaryHint: toolInfo.summaryHint,
        });

        if (card) {
          card.toolBatch.push({
            callEventId: evId,
            toolName: toolInfo.toolName,
            title: toolInfo.title,
            targetPath: toolInfo.targetPath,
            status: 'RUNNING',
            tokens: callDelta,
            toolCategory: toolCat,
          });
          card.toolTokens += callDelta;
          card.totalTokens += callDelta;
        }
      }
      meta.toolCallCount = Math.max(meta.toolCallCount, incomingToolCalls.length);

      // 3. Reconcile assistant output content (new or expanded from RUNNING -> DONE)
      let assistantPreview = card?.assistantPreview;
      if (record.content && record.content.trim().length > 0) {
        const newOutDelta = this.countTokens(record.content);
        assistantPreview = record.content.trim().split(/\r?\n/)[0]?.slice(0, 110) ?? '';
        cardBuckets.add('output');

        const existingOutEv = meta.eventIds
          .map((id) => this.eventById.get(id))
          .find((e) => e?.category === 'ASSISTANT_OUTPUT');

        if (existingOutEv) {
          const inc = Math.max(0, newOutDelta - existingOutEv.stepDeltaTokens);
          if (inc > 0) {
            existingOutEv.stepDeltaTokens += inc;
            this.applyStepDelta('ASSISTANT_OUTPUT', inc);
            meta.totalDeltaTokens += inc;
            if (card) {
              card.totalTokens += inc;
            }
          }
          existingOutEv.detail = assistantPreview;
          existingOutEv.rawDetail = record.content.slice(0, 4000);
          existingOutEv.severity = classifyStepSeverity(existingOutEv.stepDeltaTokens);
        } else {
          this.outputCounter++;
          this.applyStepDelta('ASSISTANT_OUTPUT', newOutDelta);
          meta.totalDeltaTokens += newOutDelta;
          const evId = `${sessionId}-${stepIndex}-output-${nextSubIdx}`;
          const outEv: ParsedStepEvent = {
            id: evId,
            sessionId,
            stepIndex,
            subStepIndex: nextSubIdx++,
            category: 'ASSISTANT_OUTPUT',
            title: `Output #${this.outputCounter}`,
            detail: assistantPreview,
            rawDetail: record.content.slice(0, 4000),
            timestamp,
            status,
            stepDeltaTokens: newOutDelta,
            cumulativeContextTokensAfterStep: this.activeContextTokens,
            severity: classifyStepSeverity(newOutDelta),
            serverInputTokens: hasServerTokens ? srvInput : undefined,
            serverCacheReadTokens: hasServerTokens ? srvCache : undefined,
            serverOutputTokens: hasServerTokens ? srvOutput : undefined,
            isServerSynced: hasServerTokens,
            model: this.modelId || undefined,
          };
          this.pushEvent(outEv);
          meta.eventIds.push(evId);
          if (card) {
            card.totalTokens += newOutDelta;
          }
        }
        if (card) {
          card.assistantPreview = assistantPreview;
          card.rawAssistant = record.content.slice(0, 4000);
        }
      }

      // 4. Reconcile authoritative server tokens, compaction detection, & hidden CoT
      if (hasServerTokens) {
        const currentPromptTokens = srvInput + srvCache;
        const isFinalizedPlanner = status !== 'RUNNING';
        const parsedTsMs = Date.parse(timestamp);

        if (!meta.checkedCompaction && currentPromptTokens > 0 && isFinalizedPlanner) {
          meta.checkedCompaction = true;
          if (this.serverLastInputTokens !== null && this.serverLastCacheReadTokens !== null) {
            const prevTotalIn = this.serverLastInputTokens + this.serverLastCacheReadTokens;
            if (prevTotalIn > 0) {
              this.previousCacheHitRatePct =
                Math.round((this.serverLastCacheReadTokens / prevTotalIn) * 1000) / 10;
            }
          }
          if (Number.isFinite(parsedTsMs) && parsedTsMs > 0) {
            this.lastPlannerGapMs =
              this.lastDonePlannerTimestampMs !== null
                ? Math.max(0, parsedTsMs - this.lastDonePlannerTimestampMs)
                : null;
            this.lastDonePlannerTimestampMs = parsedTsMs;
          }
          const currModelNorm = (this.modelId || '').trim().toLowerCase();
          this.didModelChangeOnLastPlanner =
            Boolean(this.lastDonePlannerModelId) &&
            Boolean(currModelNorm) &&
            currModelNorm !== this.lastDonePlannerModelId;
          if (currModelNorm) {
            this.lastDonePlannerModelId = currModelNorm;
          }

          if (this.previousServerPromptTokens !== null && this.previousServerPromptTokens > 0) {
            const drop = this.previousServerPromptTokens - currentPromptTokens;
            const dropPct = drop / this.previousServerPromptTokens;
            if ((drop >= 20_000 && dropPct >= 0.2) || (this.pendingCheckpointCompaction && drop > 0)) {
              isCompaction = true;
              compactionDropTokens = drop;
              this.pendingCheckpointCompaction = false;
              this.stepsSinceCompaction = 0;
              this.compactions.push({
                stepIndex,
                beforeTokens: this.previousServerPromptTokens,
                afterTokens: currentPromptTokens,
                dropTokens: drop,
                dropPct: Math.round(dropPct * 1000) / 10,
                timestamp,
                model: this.modelId || undefined,
                isManualCompact: this.lastUserWasManualCompact,
              });
            } else {
              if (this.pendingCheckpointCompaction) {
                this.pendingCheckpointCompaction = false;
              }
              this.stepsSinceCompaction = Math.min(999, this.stepsSinceCompaction + 1);
              const growth = currentPromptTokens - this.previousServerPromptTokens;
              if (growth > 0) {
                this.recentStepGrowthTokens.push(growth);
                if (this.recentStepGrowthTokens.length > 10) {
                  this.recentStepGrowthTokens.shift();
                }
              }
            }
          } else if (this.pendingCheckpointCompaction) {
            isCompaction = true;
            this.pendingCheckpointCompaction = false;
            this.stepsSinceCompaction = 0;
          } else {
            this.stepsSinceCompaction = Math.min(999, this.stepsSinceCompaction + 1);
          }
          this.wasCompactedOnLastPlanner = isCompaction || this.stepsSinceCompaction <= 1;
          this.previousServerPromptTokens = currentPromptTokens;
          this.lastUserWasManualCompact = false;
        }

        const prevIn = meta.serverInputTokens ?? 0;
        const prevCache = meta.serverCacheReadTokens ?? 0;
        const prevOut = meta.serverOutputTokens ?? 0;

        this.totalInputTokens += Math.max(0, srvInput - prevIn);
        this.totalCacheReadTokens += Math.max(0, srvCache - prevCache);
        this.totalOutputTokens += Math.max(0, srvOutput - prevOut);
        this.serverLastInputTokens = srvInput;
        this.serverLastCacheReadTokens = srvCache;
        this.serverLastOutputTokens = srvOutput;
        this.hasReceivedServerUsage = true;

        meta.serverInputTokens = srvInput;
        meta.serverCacheReadTokens = srvCache;
        meta.serverOutputTokens = srvOutput;
        meta.countedInServerTotals = true;

        const outDiff = srvOutput - meta.totalDeltaTokens;
        if (outDiff > 0) {
          meta.hiddenThoughtAccounted += outDiff;
          meta.totalDeltaTokens += outDiff;
          cardBuckets.add('thought');
          if (thoughtEv) {
            thoughtEv.stepDeltaTokens += outDiff;
            thoughtEv.hiddenThoughtTokens = (thoughtEv.hiddenThoughtTokens ?? 0) + outDiff;
            thoughtEv.severity = classifyStepSeverity(thoughtEv.stepDeltaTokens);
            this.categories.THOUGHT += outDiff;
            this.heuristicSessionContextTokens += outDiff;
            this.sessionCumulativeTokens += outDiff;
            this.stepDeltaTokens = thoughtEv.stepDeltaTokens;
          } else {
            // No visible thinking in RUNNING or DONE -> emit synthetic THOUGHT event!
            this.thoughtCounter++;
            const summaryLine = summarizeThinkingDeterministically('', outDiff);
            this.applyStepDelta('THOUGHT', outDiff);
            const evId = `${sessionId}-${stepIndex}-thought-hidden`;
            const syntheticThought: ParsedStepEvent = {
              id: evId,
              sessionId,
              stepIndex,
              subStepIndex: nextSubIdx++,
              category: 'THOUGHT',
              title: `Thought #${this.thoughtCounter} (내부 추론)`,
              detail: summaryLine,
              timestamp,
              status,
              stepDeltaTokens: outDiff,
              cumulativeContextTokensAfterStep: this.activeContextTokens,
              severity: classifyStepSeverity(outDiff),
              serverInputTokens: srvInput,
              serverCacheReadTokens: srvCache,
              serverOutputTokens: srvOutput,
              isServerSynced: true,
              model: this.modelId || undefined,
              summaryLine,
              hiddenThoughtTokens: outDiff,
              isCompaction,
            };
            this.pushEvent(syntheticThought);
            meta.eventIds.push(evId);
            thoughtEv = syntheticThought;
          }
          if (card) {
            card.thoughtTokens += outDiff;
            card.totalTokens = Math.max(card.totalTokens + outDiff, srvOutput);
          }
        }

        const retainedOutput = Math.max(0, srvOutput - meta.hiddenThoughtAccounted);
        const serverTotalActive = srvInput + srvCache + retainedOutput;
        if (serverTotalActive > 0) {
          this.activeContextTokens = serverTotalActive;
          if (this.sessionCumulativeTokens < this.activeContextTokens) {
            this.sessionCumulativeTokens = this.activeContextTokens;
          }
        }
        this.lastTurnDeltaTokens = Math.max(meta.totalDeltaTokens, srvOutput);
      }

      const hasToolCalls = incomingToolCalls.length > 0;
      this.isAgentRunning = status === 'RUNNING' || hasToolCalls;

      const intentTag = inferPlannerIntentTag(
        intentToolInfo,
        record.thinking,
        Boolean(assistantPreview)
      );

      for (const id of meta.eventIds) {
        const ev = this.eventById.get(id);
        if (ev) {
          ev.status = status;
          ev.timestamp = timestamp;
          ev.intentTag = intentTag;
          ev.isServerSynced = ev.isServerSynced || hasServerTokens;
          ev.cumulativeContextTokensAfterStep = this.activeContextTokens;
          if (hasServerTokens && (ev.category === 'THOUGHT' || ev.category === 'ASSISTANT_OUTPUT')) {
            ev.serverInputTokens = srvInput;
            ev.serverCacheReadTokens = srvCache;
            ev.serverOutputTokens = srvOutput;
          }
          updated.push(ev);
        }
      }

      if (card) {
        const thoughtSummary = summarizeThinkingDeterministically(
          record.thinking ?? card.rawThinking,
          meta.hiddenThoughtAccounted
        );
        card.intentTag = intentTag;
        card.intentLabel = INTENT_LABELS_KO[intentTag];
        card.thoughtSummary = thoughtSummary || card.thoughtSummary;
        card.headline = buildActionFirstKoreanHeadline({
          intentTag,
          toolBatch: card.toolBatch,
          thoughtSummary: card.thoughtSummary,
          assistantPreview: assistantPreview ?? card.assistantPreview,
          stepIndex,
        });
        card.contextAfter = this.activeContextTokens;
        card.totalTokens = Math.max(card.totalTokens, hasServerTokens ? srvOutput : 0);
        card.severity = classifyStepSeverity(card.totalTokens);
        card.isCompaction = isCompaction;
        card.compactionDropTokens = isCompaction ? compactionDropTokens : undefined;
        card.categoryBuckets = Array.from(cardBuckets);
        if (status === 'ERROR') {
          card.hasError = true;
        }
      }

      const cp = this.chartPoints.find((pt) => pt.stepIndex === stepIndex);
      if (cp) {
        cp.activeContextTokens = this.activeContextTokens;
        cp.turnDeltaTokens = this.lastTurnDeltaTokens;
        cp.isSpike = this.lastTurnDeltaTokens >= 2500;
        cp.isCompaction = isCompaction;
      }
    }

    return updated;
  }

  private findPlannerCardForToolEvent(ev: ParsedStepEvent): ActivityStepCard | null {
    if (ev.pairedToolCallId) {
      for (let i = this.activityCards.length - 1; i >= 0; i--) {
        if (this.activityCards[i].toolBatch.some((b) => b.callEventId === ev.pairedToolCallId)) {
          return this.activityCards[i];
        }
      }
    }
    return this.lastPlannerCard;
  }

  private attachToolResultToCard(
    paired: PendingToolCall | undefined,
    resultEv: ParsedStepEvent,
    outputPreview: string
  ): void {
    const targetCard =
      (paired ? this.cardByStepIndex.get(paired.stepIndex) : undefined) ?? this.lastPlannerCard;
    if (!targetCard) {
      return;
    }

    const matchItem =
      (paired?.eventId
        ? targetCard.toolBatch.find((b) => b.callEventId === paired.eventId)
        : undefined) ??
      targetCard.toolBatch.find(
        (b) =>
          b.status === 'RUNNING' &&
          b.toolName === resultEv.toolName &&
          (!paired?.targetPath || b.targetPath === paired.targetPath)
      );

    if (matchItem) {
      matchItem.status = resultEv.status;
      matchItem.durationMs = resultEv.durationMs;
      matchItem.exitCode = resultEv.exitCode;
      matchItem.tokens += resultEv.stepDeltaTokens;
      matchItem.outputPreview = outputPreview;
      matchItem.rawOutput = resultEv.rawDetail;
    } else {
      targetCard.toolBatch.push({
        callEventId: paired?.eventId,
        toolName: resultEv.toolName ?? 'tool',
        title: resultEv.title,
        targetPath: resultEv.targetPath,
        status: resultEv.status,
        durationMs: resultEv.durationMs,
        exitCode: resultEv.exitCode,
        tokens: resultEv.stepDeltaTokens,
        outputPreview,
        rawOutput: resultEv.rawDetail,
        toolCategory: classifyToolCategory(resultEv.toolName ?? 'tool'),
      });
    }

    targetCard.totalTokens += resultEv.stepDeltaTokens;
    targetCard.toolTokens += resultEv.stepDeltaTokens;
    targetCard.contextAfter = this.activeContextTokens;
    targetCard.severity = classifyStepSeverity(targetCard.totalTokens);
    if (resultEv.isError) {
      targetCard.hasError = true;
    }
    targetCard.headline = buildActionFirstKoreanHeadline({
      intentTag: targetCard.intentTag,
      toolBatch: targetCard.toolBatch,
      thoughtSummary: targetCard.thoughtSummary,
      assistantPreview: targetCard.assistantPreview,
      stepIndex: targetCard.stepIndex,
    });
  }

  private registerStepMeta(
    stepIndex: number,
    status: 'DONE' | 'RUNNING' | 'ERROR',
    emitted: ParsedStepEvent[],
    totalDeltaTokens: number,
    serverInputTokens?: number,
    serverCacheReadTokens?: number,
    serverOutputTokens?: number,
    countedInServerTotals: boolean = false,
    countedAsPlannerStep: boolean = false,
    toolCallCount: number = 0,
    checkedCompaction: boolean = false,
    hiddenThoughtAccounted: number = 0
  ): void {
    this.stepRecords.set(stepIndex, {
      stepIndex,
      status,
      eventIds: emitted.map((e) => e.id),
      totalDeltaTokens,
      serverInputTokens,
      serverCacheReadTokens,
      serverOutputTokens,
      countedInServerTotals,
      countedAsPlannerStep,
      toolCallCount,
      checkedCompaction,
      hiddenThoughtAccounted,
    });
  }

  private recordActivityCard(card: ActivityStepCard): void {
    this.activityCards.push(card);
    this.cardByStepIndex.set(card.stepIndex, card);
    if (this.activityCards.length > 200) {
      const removed = this.activityCards.shift();
      if (removed) {
        this.cardByStepIndex.delete(removed.stepIndex);
      }
    }
  }

  private applyStepDelta(category: StepCategory, delta: number): void {
    this.stepDeltaTokens = delta;
    this.categories[category] += delta;
    this.heuristicSessionContextTokens += delta;
    this.activeContextTokens += delta;
    this.sessionCumulativeTokens += delta;
  }

  private pushEvent(ev: ParsedStepEvent): void {
    this.events.push(ev);
    this.allEventsArchive.push(ev);
    this.eventById.set(ev.id, ev);
    if (this.events.length > 250) {
      this.events.shift();
    }
    if (this.allEventsArchive.length > 50_000) {
      const oldest = this.allEventsArchive.shift();
      if (oldest) {
        this.eventById.delete(oldest.id);
      }
    }
  }

  private extractUserRequestBody(rawContent: string): string {
    const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(rawContent);
    return reqMatch && reqMatch[1] ? reqMatch[1].trim() : rawContent.trim();
  }

  private capturePathsFromText(text: string): void {
    if (!text) {
      return;
    }
    const isNoisePath = (p: string): boolean => {
      const lower = p.replace(/\\/g, '/').toLowerCase();
      return (
        lower.includes('/.gemini/') ||
        lower.includes('/.agents/') ||
        lower.includes('/.antigravity-server/') ||
        lower.includes('/.antigravity-ide-server/') ||
        lower.includes('/.vscode-server/') ||
        lower.includes('/node_modules/') ||
        lower.includes('/program files') ||
        lower.startsWith('c:/windows/') ||
        lower.startsWith('/etc/') ||
        lower.startsWith('/proc/') ||
        lower.startsWith('/sys/')
      );
    };
    // Authoritative workspace headers (Windows or any POSIX absolute path including /home, /srv, /mnt, /tmp)
    const cwdMatch = /Command Working Directory:\s*([^\r\n]+)/i.exec(text);
    if (cwdMatch && cwdMatch[1]) {
      const candidate = cwdMatch[1].trim().replace(/^["'`]+|["'`]+$/g, '');
      if (candidate && /^(?:[A-Za-z]:[\\/]|\/[^/])/.test(candidate) && !isNoisePath(candidate)) {
        this.observedPaths.add(candidate);
      }
    }
    const wsBlockMatch = /Active Workspaces:\s*\r?\n((?:\s*-\s*[^\r\n]+\r?\n?)+)/i.exec(text);
    if (wsBlockMatch && wsBlockMatch[1]) {
      for (const line of wsBlockMatch[1].split(/\r?\n/)) {
        const m = /^\s*-\s*(.+)$/.exec(line);
        if (m && m[1]) {
          const candidate = m[1].trim().replace(/^["'`]+|["'`]+$/g, '');
          if (candidate && /^(?:[A-Za-z]:[\\/]|\/[^/])/.test(candidate) && !isNoisePath(candidate)) {
            this.observedPaths.add(candidate);
          }
        }
      }
    }
    const wsUriMatches = text.matchAll(
      /(?:file:\/\/(?:localhost)?\/|vscode-remote:\/\/[^/"'\s)\]>]+\/)([^"'\s)\]>]+)/gi
    );
    for (const m of wsUriMatches) {
      if (m[1]) {
        try {
          const decoded = decodeURIComponent(m[1]);
          const isWinDrive = /^\/?[A-Za-z]:/.test(decoded);
          const fsPath =
            process.platform === 'win32' && isWinDrive
              ? decoded.replace(/^\/+([A-Za-z]:)/, '$1').replace(/\//g, '\\')
              : decoded.startsWith('/')
              ? decoded
              : `/${decoded}`;
          if (!isNoisePath(fsPath)) {
            this.observedPaths.add(fsPath);
          }
        } catch {
          // Ignore malformed URI
        }
      }
    }
    const winMatches = text.matchAll(/\b([A-Za-z]:\\[^\r\n"'<>|*?\t`]{4,180})/g);
    let count = 0;
    for (const m of winMatches) {
      const candidate = m[1].trim();
      if (isNoisePath(candidate)) {
        continue;
      }
      this.observedPaths.add(candidate);
      if (++count >= 8) {
        break;
      }
    }
    const posixMatches = text.matchAll(/(?:^|\s)(\/(?:Users|home|workspace|opt|var|srv|mnt|data|root|tmp)\/[^\s"'<>|`]{4,180})/g);
    for (const m of posixMatches) {
      const candidate = m[1].trim();
      if (isNoisePath(candidate)) {
        continue;
      }
      this.observedPaths.add(candidate);
      if (++count >= 12) {
        break;
      }
    }
  }

  private summarizeUserPrompt(
    rawContent: string,
    promptIndex: number
  ): { title: string; detail: string } {
    const userReq = this.extractUserRequestBody(rawContent);
    const mentions = Array.from(userReq.matchAll(/@\[([^\]]+)\]/g)).map((m) => m[1]);
    const cleanFirstLine =
      userReq
        .replace(/@\[[^\]]+\]/g, '')
        .trim()
        .split(/\r?\n/)
        .find((l) => l.trim().length > 0)
        ?.trim()
        .slice(0, 80) ?? 'User input';

    const mentionSuffix =
      mentions.length > 0 ? ` (@${mentions.map((m) => path.basename(m)).join(', ')})` : '';

    return {
      title: `Prompt #${promptIndex}${mentionSuffix}`,
      detail: cleanFirstLine,
    };
  }

  private summarizeToolCall(tc: RawTranscriptToolCall): {
    toolName: string;
    title: string;
    detail: string;
    targetPath?: string;
    subagentDisplayName?: string;
    summaryHint?: string;
  } {
    const toolName = tc.name ?? 'tool';
    let parsedArgs: Record<string, unknown> = {};

    if (typeof tc.args === 'string') {
      try {
        parsedArgs = JSON.parse(tc.args) as Record<string, unknown>;
      } catch {
        parsedArgs = { raw: tc.args };
      }
    } else if (tc.args && typeof tc.args === 'object') {
      parsedArgs = tc.args;
    }

    const cleanStr = (val: unknown): string => {
      if (typeof val !== 'string') {
        return '';
      }
      return val.replace(/^"+|"+$/g, '').trim();
    };

    const typeNameArg = cleanStr(parsedArgs.TypeName) || cleanStr(parsedArgs.typeName);
    const roleArg = cleanStr(parsedArgs.Role) || cleanStr(parsedArgs.role);
    const swarmNameArg = cleanStr(parsedArgs.name);
    if (
      toolName === 'invoke_subagent' ||
      (toolName === 'swarm' && (cleanStr(parsedArgs.action) === 'add' || swarmNameArg))
    ) {
      const subLabel = formatSubagentLabel(typeNameArg, roleArg || swarmNameArg) || toolName;
      return {
        toolName,
        title: `서브에이전트 호출: ${subLabel}`,
        detail: subLabel,
        subagentDisplayName: subLabel,
        summaryHint: subLabel,
      };
    }

    const filePathArg =
      cleanStr(parsedArgs.Path) ||
      cleanStr(parsedArgs.TargetFile) ||
      cleanStr(parsedArgs.filePath) ||
      cleanStr(parsedArgs.AbsolutePath) ||
      cleanStr(parsedArgs.DirectoryPath) ||
      cleanStr(parsedArgs.SearchPath) ||
      cleanStr(parsedArgs.path);

    const cmdArg = cleanStr(parsedArgs.CommandLine) || cleanStr(parsedArgs.command);
    const summaryArg = cleanStr(parsedArgs.toolSummary) || roleArg;

    if (filePathArg) {
      const base = path.win32.basename(filePathArg.replace(/\//g, '\\'));
      return {
        toolName,
        title: `Tool: ${toolName} (${base})`,
        detail: filePathArg,
        targetPath: filePathArg,
        summaryHint: base,
      };
    }

    if (cmdArg) {
      const shortCmd = summaryArg || cmdArg.slice(0, 48);
      return {
        toolName,
        title: `Tool: ${toolName} (${shortCmd})`,
        detail: cmdArg.slice(0, 120),
        summaryHint: shortCmd,
      };
    }

    if (summaryArg) {
      return {
        toolName,
        title: `Tool: ${toolName} (${summaryArg})`,
        detail: summaryArg,
        summaryHint: summaryArg,
      };
    }

    return {
      toolName,
      title: `Tool: ${toolName}`,
      detail: JSON.stringify(parsedArgs).slice(0, 80),
    };
  }

  private summarizeToolResult(
    cleanBody: string,
    stepIndex: number,
    toolName: string,
    targetPath: string | undefined,
    exitCode: number | undefined,
    durationMs: number | undefined,
    firstLine: string
  ): { title: string; detail: string } {
    const durSuffix =
      typeof durationMs === 'number' && durationMs >= 100
        ? ` · ${durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`}`
        : '';
    const baseName = targetPath ? path.win32.basename(targetPath.replace(/\//g, '\\')) : '';

    const linesMatch = /Showing lines (\d+-\d+ of \d+)/i.exec(cleanBody);
    if (linesMatch) {
      return {
        title: `Result: ${toolName} (${baseName ? `${baseName} ` : ''}lines ${linesMatch[1]})${durSuffix}`,
        detail: firstLine || `Read lines ${linesMatch[1]}`,
      };
    }

    if (typeof exitCode === 'number') {
      return {
        title: `Result: ${toolName} (exit ${exitCode})${durSuffix}`,
        detail: firstLine || `Command exited with code ${exitCode}`,
      };
    }

    if (cleanBody.includes('Created file')) {
      return {
        title: `Result: ${toolName} (${baseName || 'created'})${durSuffix}`,
        detail: firstLine || 'Created file successfully',
      };
    }

    const replaceMatch = /Made (\d+) replacement in ([^\s]+)/i.exec(cleanBody);
    if (replaceMatch) {
      const base = path.win32.basename(replaceMatch[2].replace(/\//g, '\\'));
      return {
        title: `Result: edit_file (${base})${durSuffix}`,
        detail: `Made ${replaceMatch[1]} replacement(s)`,
      };
    }

    return {
      title: `Result: ${toolName} (${baseName || `#${stepIndex}`})${durSuffix}`,
      detail: firstLine || cleanBody.replace(/\s+/g, ' ').slice(0, 100),
    };
  }

  /**
   * Computes ranked top token consumers with intuitive Korean action + target labels
   * (so users immediately understand WHY a file/command/thought consumed tokens).
   */
  public computeTopConsumers(limit: number = 15): ConsumerRankItem[] {
    const map = new Map<
      string,
      { label: string; kind: ConsumerRankItem['kind']; tokens: number; count: number; detail?: string }
    >();
    let totalTokens = 0;

    for (const ev of this.allEventsArchive) {
      if (ev.stepDeltaTokens <= 0) {
        continue;
      }
      let key: string;
      let label: string;
      let kind: ConsumerRankItem['kind'];
      let detail: string | undefined;

      if ((ev.category === 'TOOL_CALL' || ev.category === 'TOOL_RESULT') && ev.targetPath) {
        const base = shortBasename(ev.targetPath);
        const toolCat = classifyToolCategory(ev.toolName ?? 'tool');
        const isLogOrTranscript = /\.jsonl$|\.log$/i.test(base);
        const actionKo =
          toolCat === 'edit'
            ? '파일 수정'
            : toolCat === 'read' && !isDirectFileReadTool(ev.toolName ?? '')
            ? '코드 검색'
            : isLogOrTranscript
            ? '대화/로그 읽기'
            : '파일 읽기';
        key = `file:${actionKo}:${ev.targetPath.toLowerCase()}`;
        label = `${actionKo} · ${base}`;
        kind = 'file';
        detail = `${actionKo}: ${ev.targetPath}`;
      } else if (ev.category === 'TOOL_CALL' || ev.category === 'TOOL_RESULT') {
        const tn = ev.toolName || 'tool';
        const toolCat = classifyToolCategory(tn);
        const pairedCall = ev.pairedToolCallId ? this.eventById.get(ev.pairedToolCallId) : undefined;
        const callHint = (pairedCall?.title ?? ev.title ?? '')
          .replace(/^Tool:\s*\w+\s*\(/i, '')
          .replace(/^서브에이전트 호출:\s*/i, '')
          .replace(/^Result:\s*\w+\s*\(/i, '')
          .replace(/\)$/, '')
          .trim();

        if (toolCat === 'command') {
          const shortSummary =
            callHint && !/^exit\s+-?\d+/i.test(callHint) && !/^#\d+$/.test(callHint)
              ? callHint.slice(0, 28)
              : '터미널 명령';
          key = `cmd:${shortSummary.toLowerCase()}`;
          label = `명령 실행 · ${shortSummary}`;
          kind = 'tool';
          detail = pairedCall?.detail || ev.detail;
        } else if (toolCat === 'delegate') {
          const subName = callHint ? callHint.slice(0, 28) : '서브에이전트';
          key = `delegate:${subName.toLowerCase()}`;
          label = `서브에이전트 · ${subName}`;
          kind = 'tool';
          detail = ev.detail;
        } else if (toolCat === 'read') {
          key = `search:${tn}`;
          label = tn.includes('web') ? '웹 검색 결과' : '코드/파일 검색';
          kind = 'tool';
          detail = ev.detail;
        } else {
          key = `tool:${tn}`;
          label = `도구 실행 · ${tn}`;
          kind = 'tool';
          detail = ev.detail;
        }
      } else if (ev.category === 'THOUGHT') {
        // Aggregate thinking cleanly into one intuitive entry (or per-step if Korean heading exists)
        const hasKo = Boolean(ev.summaryLine && hasKoreanChars(ev.summaryLine));
        if (hasKo && ev.summaryLine) {
          key = `thought:step-${ev.stepIndex}`;
          label = `AI 추론 · ${ev.summaryLine.slice(0, 28)}`;
        } else {
          key = 'thought:aggregate';
          label = 'AI 심층 추론 (사고 과정)';
        }
        kind = 'thought';
        detail = `스텝 #${ev.stepIndex} 추론 과정`;
      } else if (ev.category === 'SYSTEM_MESSAGE') {
        const isSubReply = /pipeline completed|서브에이전트/i.test(ev.title + ' ' + ev.detail);
        key = isSubReply ? 'system:subagent-reply' : 'system:messages';
        label = isSubReply ? '서브에이전트 결과 수신' : '시스템 · 에이전트 지시';
        kind = 'system';
        detail = ev.title;
      } else {
        continue;
      }

      totalTokens += ev.stepDeltaTokens;
      const prev = map.get(key);
      if (prev) {
        prev.tokens += ev.stepDeltaTokens;
        prev.count += 1;
      } else {
        map.set(key, { label, kind, tokens: ev.stepDeltaTokens, count: 1, detail });
      }
    }

    const denom = Math.max(1, totalTokens);
    return Array.from(map.entries())
      .map(([key, val]) => ({
        key,
        label: val.label,
        kind: val.kind,
        tokens: val.tokens,
        count: val.count,
        sharePct: Math.round((val.tokens / denom) * 1000) / 10,
        detail: val.detail,
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, limit);
  }

  public getSpawnedSubagentRoles(): Map<string, string> {
    return new Map(this.spawnedSubagentRoles);
  }

  public getAllEventsForExport(): ParsedStepEvent[] {
    return [...this.allEventsArchive];
  }

  public getRepeatedFileReads(): Array<{ path: string; count: number }> {
    const out: Array<{ path: string; count: number }> = [];
    for (const [p, count] of this.fileReadCountsSinceEdit.entries()) {
      if (count >= 3) {
        out.push({ path: path.win32.basename(p.replace(/\//g, '\\')), count });
      }
    }
    return out;
  }

  public getObservedPaths(): string[] {
    return Array.from(this.observedPaths);
  }

  public getParentSessionId(): string | null {
    return this.parentSessionId;
  }

  public getDetectedRoleName(): string {
    return this.detectedRoleName;
  }

  public getEffectiveTokens(): number {
    if (this.hasReceivedServerUsage) {
      return this.totalInputTokens + this.totalOutputTokens;
    }
    return (
      this.categories.USER_PROMPT +
      this.categories.THOUGHT +
      this.categories.TOOL_CALL +
      this.categories.TOOL_RESULT +
      this.categories.ASSISTANT_OUTPUT +
      this.categories.SYSTEM_MESSAGE
    );
  }

  public getState() {
    const srvInput = this.serverLastInputTokens;
    const srvCache = this.serverLastCacheReadTokens;
    let cacheHitRatePct: number | null = null;
    if (srvInput !== null && srvCache !== null && srvInput + srvCache > 0) {
      cacheHitRatePct = Math.round((srvCache / (srvInput + srvCache)) * 1000) / 10;
    }

    return {
      sessionId: this.currentSessionId,
      modelId: this.modelId,
      parentSessionId: this.parentSessionId,
      detectedRoleName: this.detectedRoleName,
      isAgentRunning: this.isAgentRunning,
      turnCount: this.turnCount,
      plannerStepCount: this.plannerStepCount,
      stepDeltaTokens: this.stepDeltaTokens,
      lastTurnDeltaTokens: this.lastTurnDeltaTokens,
      activeContextTokens: this.activeContextTokens,
      sessionCumulativeTokens: this.sessionCumulativeTokens,
      effectiveTokens: this.getEffectiveTokens(),
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalCacheReadTokens: this.totalCacheReadTokens,
      serverLastInputTokens: this.serverLastInputTokens,
      serverLastCacheReadTokens: this.serverLastCacheReadTokens,
      serverLastOutputTokens: this.serverLastOutputTokens,
      cacheHitRatePct,
      previousCacheHitRatePct: this.previousCacheHitRatePct,
      wasCompactedOnLastPlanner: this.wasCompactedOnLastPlanner,
      lastPlannerGapMs: this.lastPlannerGapMs,
      didModelChangeOnLastPlanner: this.didModelChangeOnLastPlanner,
      firstUserPromptTitle: this.firstUserPromptTitle,
      recentStepGrowthTokens: [...this.recentStepGrowthTokens],
      repeatedFileReads: this.getRepeatedFileReads(),
      consecutiveToolErrors: this.consecutiveToolErrors,
      calibrationFactor: this.calibrationFactor,
      systemPromptBaselineTokens: this.systemPromptBaselineTokens,
      categories: { ...this.categories },
      pbCrossCheck: { ...this.pbCrossCheck },
      compactions: [...this.compactions],
      events: [...this.events],
      activityTimeline: [...this.activityCards],
      topConsumers: this.computeTopConsumers(15),
      chartPoints: [...this.chartPoints],
      lastUpdatedIso: this.lastUpdatedIso,
    };
  }
}
