import * as fs from 'fs';
import * as path from 'path';
import { StepParserAndTokenizer, StepParserConfig } from './StepParserAndTokenizer';
import { ContextSaturationGuard, resolveModelSpec } from './ContextSaturationGuard';
import { LocalConversationMeta } from './LocalAntigravityServer';
import {
  AgentSessionSummary,
  MultiAgentRollup,
  ParsedStepEvent,
  QuotaModelCatalogEntry,
  SaturationStatus,
} from './types';

interface TrackedSessionEntry {
  sessionId: string;
  filePath: string;
  parser: StepParserAndTokenizer;
  parentSessionId: string | null;
  roleName: string;
  lastActivityMs: number;
  recordedCompactionSteps: Set<number>;
}

/**
 * Multi-session agent tree tracker for Antigravity IDE + `/boost` (1:4 Main:Subagent) workflows.
 * Maintains an isolated `StepParserAndTokenizer` per session so subagent activity NEVER resets
 * or corrupts the parent/root conversation's context, events, or charts.
 */
export class MultiSessionTracker {
  private parserConfig: StepParserConfig;
  private readonly sessions: Map<string, TrackedSessionEntry> = new Map();
  private readonly conversationMeta: Map<string, LocalConversationMeta> = new Map();
  private readonly swarmParentMap: Map<string, { parentId: string; roleName?: string }> = new Map();
  private readonly spawnedChildRoles: Map<string, { parentId: string; roleName: string }> = new Map();
  private readonly sessionIngestQueues: Map<string, Promise<unknown>> = new Map();

  private rootSessionId: string = '';
  private focusedSessionId: string = '';
  private preferredRootSessionId: string = '';
  private preferredRootSource: 'saved' | 'manual' = 'saved';
  private rootSelectionSource: 'live' | 'saved' | 'manual' | 'recent' = 'recent';
  private isConversationPinned: boolean = false;
  private userPinnedFocus: boolean = false;
  private manualCumulativeResetOffset: number = 0;
  private lockToCurrentProject: boolean = false;
  private openWorkspaceFolders: string[] = [];

  constructor(config: StepParserConfig) {
    this.parserConfig = { ...config };
  }

  /**
   * Restores the previously active Root conversation for this VS Code window across Reload Window.
   * Held during startup catch-up until a live USER_INPUT arrives on another conversation
   * or the user explicitly switches/unpins conversations.
   */
  public setRestoredRootSessionId(sessionId: string, pinned: boolean = false): void {
    const clean = (sessionId || '').trim();
    if (!clean) {
      return;
    }
    this.preferredRootSessionId = clean;
    this.preferredRootSource = pinned ? 'manual' : 'saved';
    this.rootSelectionSource = this.preferredRootSource;
    this.isConversationPinned = pinned;
    if (this.sessions.has(clean)) {
      this.rootSessionId = this.resolveRootAncestor(clean);
      if (!this.userPinnedFocus) {
        this.focusedSessionId = this.rootSessionId;
      }
    }
  }

  public setConversationPinned(pinned: boolean): void {
    this.isConversationPinned = pinned;
    if (pinned) {
      if (this.rootSessionId) {
        this.preferredRootSessionId = this.rootSessionId;
        this.preferredRootSource = 'manual';
        this.rootSelectionSource = 'manual';
      }
    } else {
      this.preferredRootSessionId = '';
      if (this.rootSelectionSource === 'manual') {
        this.rootSelectionSource = 'live';
      }
    }
  }

  public isRootConversationPinned(): boolean {
    return this.isConversationPinned;
  }

  public getRootSelectionSource(): 'live' | 'saved' | 'manual' | 'recent' {
    return this.rootSelectionSource;
  }

  public getSessionDisplayTitle(sessionId: string): string {
    const clean = (sessionId || '').trim();
    if (!clean) {
      return '';
    }
    const meta = this.conversationMeta.get(clean);
    if (meta?.title && meta.title.trim()) {
      return meta.title.trim();
    }
    const entry = this.sessions.get(clean);
    const firstPrompt = entry?.parser.getState().firstUserPromptTitle;
    if (firstPrompt && firstPrompt.trim()) {
      return firstPrompt.trim();
    }
    if (entry?.roleName) {
      return entry.roleName;
    }
    return `대화 ${clean.slice(0, 8)}`;
  }

  private normalizeComparablePath(raw: string): { norm: string; sep: string } {
    const trimmed = (raw || '').trim();
    if (!trimmed) {
      return { norm: '', sep: path.sep };
    }
    const isWin = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
    const api = isWin ? path.win32 : path;
    const norm = api.normalize(trimmed);
    return {
      norm: process.platform === 'win32' || isWin ? norm.toLowerCase() : norm,
      sep: api.sep,
    };
  }

  public setProjectLock(lock: boolean, openWorkspaceFolders: string[]): void {
    this.lockToCurrentProject = lock;
    this.openWorkspaceFolders = openWorkspaceFolders
      .map((p) => this.normalizeComparablePath(p).norm)
      .filter(Boolean);
    this.recomputeRootSession(undefined, true);
    if (!this.userPinnedFocus || !this.sessions.has(this.focusedSessionId)) {
      this.focusedSessionId = this.rootSessionId;
      this.userPinnedFocus = false;
    }
  }

  public updateConfig(config: Partial<StepParserConfig>): void {
    this.parserConfig = { ...this.parserConfig, ...config };
    for (const entry of this.sessions.values()) {
      entry.parser.updateConfig(config);
    }
  }

  public updateConversationMetadata(meta: Map<string, LocalConversationMeta>): void {
    for (const [id, info] of meta.entries()) {
      this.conversationMeta.set(id, info);
      const existing = this.sessions.get(id);
      if (existing) {
        if (info.parentConversationId && info.parentConversationId !== id) {
          const parentEntry = this.sessions.get(info.parentConversationId);
          if (parentEntry && parentEntry.parentSessionId === id) {
            parentEntry.parentSessionId = null;
          }
          if (!this.wouldCreateParentCycle(id, info.parentConversationId)) {
            existing.parentSessionId = info.parentConversationId;
          }
        } else if (existing.parentSessionId) {
          const curParent = existing.parentSessionId;
          const isReverseEdge =
            meta.get(curParent)?.parentConversationId === id ||
            this.spawnedChildRoles.get(curParent)?.parentId === id;
          if (isReverseEdge || existing.parser.getState().turnCount > 0) {
            existing.parentSessionId = null;
          }
        }
        if (info.roleName && !existing.roleName) {
          existing.roleName = info.roleName;
        }
      }
    }
    this.recomputeRootSession(undefined, true);
    if (!this.userPinnedFocus || !this.sessions.has(this.focusedSessionId)) {
      this.focusedSessionId = this.rootSessionId;
      this.userPinnedFocus = false;
    }
  }

  /**
   * Scans Swarm `members.json` under `<antigravityRootDir>/brain/<sessionId>/` (or `swarm/`)
   * to discover parent-child worker links when local RPC metadata is unavailable.
   */
  public async tryLoadSwarmMembers(sessionId: string, antigravityRootDir: string): Promise<void> {
    if (!sessionId || !antigravityRootDir) {
      return;
    }
    const candidates = [
      path.join(antigravityRootDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json'),
      path.join(antigravityRootDir, 'brain', sessionId, 'members.json'),
      path.join(antigravityRootDir, 'brain', sessionId, '.system_generated', 'members.json'),
      path.join(antigravityRootDir, 'brain', sessionId, 'swarm', 'members.json'),
    ];
    for (const filePath of candidates) {
      try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        const members = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).members)
          ? ((parsed as Record<string, unknown>).members as unknown[])
          : [];
        for (const m of members) {
          if (!m || typeof m !== 'object') {
            continue;
          }
          const rec = m as Record<string, unknown>;
          const childId = String(
            rec.conversation_id ?? rec.conversationId ?? rec.sessionId ?? rec.id ?? ''
          ).trim();
          const role = String(rec.name ?? rec.role ?? rec.agentName ?? '').trim();
          if (childId && childId !== sessionId) {
            this.swarmParentMap.set(childId, {
              parentId: sessionId,
              roleName: role || undefined,
            });
            const childEntry = this.sessions.get(childId);
            if (childEntry) {
              childEntry.parentSessionId = sessionId;
              if (role && !childEntry.roleName) {
                childEntry.roleName = role;
              }
            }
          }
        }
        break;
      } catch {
        // File does not exist
      }
    }
  }

  public ingestBatch(options: {
    sessionId: string;
    filePath: string;
    lines: string[];
    isNewSession?: boolean;
    isResetOrRotated?: boolean;
    isFileUpgrade?: boolean;
    isCatchUp?: boolean;
    fileMtimeMs?: number;
    saturationGuard?: ContextSaturationGuard;
  }): {
    entry: TrackedSessionEntry;
    emitted: ParsedStepEvent[];
    isRootSession: boolean;
    missingParentSessionId: string | null;
  } {
    return this.ingestBatchInternal(options);
  }

  private ingestBatchInternal(
    options: {
      sessionId: string;
      filePath: string;
      lines: string[];
      isNewSession?: boolean;
      isResetOrRotated?: boolean;
      isFileUpgrade?: boolean;
      isCatchUp?: boolean;
      fileMtimeMs?: number;
      saturationGuard?: ContextSaturationGuard;
    },
    chunkMeta?: {
      batchIsFirstSeen: boolean;
      isFirstChunk: boolean;
      deferRootRecompute: boolean;
      batchHasNewUserInput?: boolean;
      batchHasEmitted?: boolean;
    }
  ): {
    entry: TrackedSessionEntry;
    emitted: ParsedStepEvent[];
    isRootSession: boolean;
    missingParentSessionId: string | null;
  } {
    const {
      sessionId,
      filePath,
      lines,
      isResetOrRotated,
      isFileUpgrade,
      isCatchUp,
      fileMtimeMs,
      saturationGuard,
    } = options;
    let entry = this.sessions.get(sessionId);
    const isFirstSeen = chunkMeta ? chunkMeta.batchIsFirstSeen : !entry;
    const isParserNewSession = chunkMeta ? chunkMeta.batchIsFirstSeen && chunkMeta.isFirstChunk : !entry;
    const treatAsCatchUp = Boolean(isCatchUp);

    if (!entry) {
      const parser = new StepParserAndTokenizer(this.parserConfig);
      const rpcMeta = this.conversationMeta.get(sessionId);
      const swarmMeta = this.swarmParentMap.get(sessionId);
      const spawnedMeta = this.spawnedChildRoles.get(sessionId);
      entry = {
        sessionId,
        filePath,
        parser,
        parentSessionId:
          rpcMeta?.parentConversationId ?? swarmMeta?.parentId ?? spawnedMeta?.parentId ?? null,
        roleName: spawnedMeta?.roleName ?? rpcMeta?.roleName ?? swarmMeta?.roleName ?? '',
        lastActivityMs:
          typeof fileMtimeMs === 'number' && Number.isFinite(fileMtimeMs) && fileMtimeMs > 0
            ? fileMtimeMs
            : Date.now(),
        recordedCompactionSteps: new Set(),
      };
      this.sessions.set(sessionId, entry);
    }

    const upgradedFile =
      Boolean(isFileUpgrade) ||
      (entry.filePath !== filePath &&
        entry.filePath.endsWith('transcript.jsonl') &&
        filePath.endsWith('transcript_full.jsonl'));

    entry.filePath = filePath;

    const emitted = entry.parser.ingestJsonlLines(
      sessionId,
      lines,
      isParserNewSession,
      Boolean(isResetOrRotated),
      upgradedFile
    );

    const postLastTs = Date.parse(entry.parser.getState().lastUpdatedIso);
    const validMtime =
      typeof fileMtimeMs === 'number' && Number.isFinite(fileMtimeMs) && fileMtimeMs > 0
        ? fileMtimeMs
        : 0;
    const validParsedTs = Number.isFinite(postLastTs) && postLastTs > 0 ? postLastTs : 0;

    if (treatAsCatchUp || isFirstSeen) {
      const historicalTs = Math.max(validMtime, validParsedTs);
      if (historicalTs > 0) {
        entry.lastActivityMs = historicalTs;
      }
    } else if (emitted.length > 0) {
      entry.lastActivityMs = Math.max(Date.now(), validMtime, validParsedTs);
    }

    // Sync parent link & role detected from SYSTEM_MESSAGE (`sender=<uuid>`),
    // strictly guarding against user-driven Root conversations and parent-child cycles.
    const isUserDrivenRoot = entry.parser.getState().turnCount > 0;
    if (
      isUserDrivenRoot &&
      entry.parentSessionId &&
      this.conversationMeta.get(sessionId)?.parentConversationId !== entry.parentSessionId
    ) {
      entry.parentSessionId = null;
    }
    const detectedParent = entry.parser.getParentSessionId();
    if (
      detectedParent &&
      detectedParent !== sessionId &&
      !entry.parentSessionId &&
      !isUserDrivenRoot &&
      !this.wouldCreateParentCycle(sessionId, detectedParent)
    ) {
      entry.parentSessionId = detectedParent;
    }
    const detectedRole = entry.parser.getDetectedRoleName();
    if (detectedRole && !entry.roleName) {
      entry.roleName = detectedRole;
    }

    // Propagate parent-side `invoke_subagent` (TypeName / Role -> child conversationId) to children!
    const spawnedRoles = entry.parser.getSpawnedSubagentRoles();
    for (const [childId, roleLabel] of spawnedRoles.entries()) {
      if (childId && childId !== sessionId && roleLabel) {
        // Self-heal if a child completion message had ever been misattributed as our parent
        if (entry.parentSessionId === childId) {
          entry.parentSessionId = null;
        }
        this.spawnedChildRoles.set(childId, { parentId: sessionId, roleName: roleLabel });
        const childEntry = this.sessions.get(childId);
        if (childEntry) {
          if (!childEntry.parentSessionId && !this.wouldCreateParentCycle(childId, sessionId)) {
            childEntry.parentSessionId = sessionId;
          }
          childEntry.roleName = roleLabel;
        }
      }
    }

    // Feed newly observed auto-compactions to Layer 3 ceiling learner
    if (saturationGuard) {
      const st = entry.parser.getState();
      for (const comp of st.compactions) {
        if (!entry.recordedCompactionSteps.has(comp.stepIndex)) {
          entry.recordedCompactionSteps.add(comp.stepIndex);
          saturationGuard.recordObservedCompaction(
            comp.model || st.modelId,
            comp.beforeTokens,
            comp.afterTokens,
            comp.isManualCompact
          );
        }
      }
    }

    // Update Root session selection (deferred until final chunk when ingesting in async slices):
    // A subagent (parentSessionId != null) must NEVER hijack rootSessionId!
    // Distinguish explicit USER_INPUT (user actively typing in a chat) from autonomous background agent steps
    // so running 2+ parallel sessions NEVER ping-pongs back and forth!
    if (!chunkMeta?.deferRootRecompute) {
      const hasNewUserInput =
        !treatAsCatchUp &&
        (chunkMeta?.batchHasNewUserInput ?? emitted.some((ev) => ev.category === 'USER_PROMPT'));
      const hasAnyEmitted = chunkMeta?.batchHasEmitted ?? emitted.length > 0;
      const hasLiveActivity = !treatAsCatchUp && (hasAnyEmitted || isFirstSeen);
      this.recomputeRootSession(sessionId, treatAsCatchUp, hasNewUserInput, hasLiveActivity);

      // If user hasn't explicitly focused a subagent, keep focus pinned to Root
      if (!this.userPinnedFocus || !this.sessions.has(this.focusedSessionId)) {
        this.focusedSessionId = this.rootSessionId;
        this.userPinnedFocus = false;
      }
    }

    const missingParentSessionId =
      entry.parentSessionId && !this.sessions.has(entry.parentSessionId)
        ? entry.parentSessionId
        : null;

    return {
      entry,
      emitted,
      isRootSession: sessionId === this.rootSessionId,
      missingParentSessionId,
    };
  }

  /**
   * Non-blocking chunked ingestion serialized per `sessionId`.
   * Splits large transcripts into bounded slices and yields via `setImmediate` between chunks
   * so heavy `js-tiktoken` tokenization never freezes the VS Code Extension Host event loop,
   * while strictly preserving FIFO line order, `isFirstSeen` timestamp semantics, and Root selection.
   */
  public ingestBatchAsync(options: {
    sessionId: string;
    filePath: string;
    lines: string[];
    isNewSession?: boolean;
    isResetOrRotated?: boolean;
    isFileUpgrade?: boolean;
    isCatchUp?: boolean;
    fileMtimeMs?: number;
    saturationGuard?: ContextSaturationGuard;
    maxLinesPerChunk?: number;
    maxCharsPerChunk?: number;
    onChunkProgress?: () => void;
  }): Promise<{
    entry: TrackedSessionEntry;
    emitted: ParsedStepEvent[];
    isRootSession: boolean;
    missingParentSessionId: string | null;
  }> {
    const {
      sessionId,
      lines,
      maxLinesPerChunk = 20,
      maxCharsPerChunk = 24_000,
      onChunkProgress,
    } = options;

    const prevQueue = this.sessionIngestQueues.get(sessionId) ?? Promise.resolve();
    const run = prevQueue
      .catch(() => undefined)
      .then(async () => {
        if (lines.length === 0) {
          return this.ingestBatchInternal(options);
        }

        const batchIsFirstSeen = !this.sessions.has(sessionId);
        const allEmitted: ParsedStepEvent[] = [];
        let batchHasNewUserInput = false;
        let lastResult: {
          entry: TrackedSessionEntry;
          emitted: ParsedStepEvent[];
          isRootSession: boolean;
          missingParentSessionId: string | null;
        } | null = null;
        let lastProgressEmitMs = Date.now();
        let cursor = 0;
        let chunkIdx = 0;

        while (cursor < lines.length) {
          const chunkLines: string[] = [];
          let chunkChars = 0;
          while (cursor < lines.length && chunkLines.length < maxLinesPerChunk) {
            const nextLine = lines[cursor];
            if (chunkLines.length > 0 && chunkChars + nextLine.length > maxCharsPerChunk) {
              break;
            }
            chunkLines.push(nextLine);
            chunkChars += nextLine.length;
            cursor++;
          }

          const isLastChunk = cursor >= lines.length;
          // Parse lines first; if this is the last chunk, include prior chunks' emitted events in root selection.
          const res = this.ingestBatchInternal(
            {
              sessionId: options.sessionId,
              filePath: options.filePath,
              lines: chunkLines,
              isNewSession: chunkIdx === 0 ? options.isNewSession : false,
              isResetOrRotated: chunkIdx === 0 ? options.isResetOrRotated : false,
              isFileUpgrade: chunkIdx === 0 ? options.isFileUpgrade : false,
              isCatchUp: options.isCatchUp,
              fileMtimeMs: options.fileMtimeMs,
              saturationGuard: options.saturationGuard,
            },
            {
              batchIsFirstSeen,
              isFirstChunk: chunkIdx === 0,
              deferRootRecompute: true,
            }
          );

          lastResult = res;
          for (const ev of res.emitted) {
            allEmitted.push(ev);
            if (ev.category === 'USER_PROMPT') {
              batchHasNewUserInput = true;
            }
          }
          chunkIdx++;

          if (isLastChunk) {
            const treatAsCatchUp = Boolean(options.isCatchUp);
            const hasNewUserInput = !treatAsCatchUp && batchHasNewUserInput;
            const hasLiveActivity = !treatAsCatchUp && (allEmitted.length > 0 || batchIsFirstSeen);
            this.recomputeRootSession(sessionId, treatAsCatchUp, hasNewUserInput, hasLiveActivity);
            if (!this.userPinnedFocus || !this.sessions.has(this.focusedSessionId)) {
              this.focusedSessionId = this.rootSessionId;
              this.userPinnedFocus = false;
            }
            lastResult = {
              ...res,
              isRootSession: sessionId === this.rootSessionId,
            };
          } else {
            if (onChunkProgress) {
              const nowMs = Date.now();
              if (nowMs - lastProgressEmitMs >= 250) {
                lastProgressEmitMs = nowMs;
                onChunkProgress();
              }
            }
            // Yield control back to the Node.js / Extension Host event loop between chunks
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }

        const finalRes = lastResult ?? this.ingestBatchInternal(options);
        return {
          entry: finalRes.entry,
          emitted: allEmitted,
          isRootSession: finalRes.isRootSession,
          missingParentSessionId: finalRes.missingParentSessionId,
        };
      });

    const tracked = run.finally(() => {
      if (this.sessionIngestQueues.get(sessionId) === tracked) {
        this.sessionIngestQueues.delete(sessionId);
      }
    });
    this.sessionIngestQueues.set(sessionId, tracked);
    return tracked;
  }

  public async whenSessionIdle(sessionId: string): Promise<void> {
    let pending = this.sessionIngestQueues.get(sessionId);
    while (pending) {
      await pending.catch(() => undefined);
      const next = this.sessionIngestQueues.get(sessionId);
      if (next === pending) {
        break;
      }
      pending = next;
    }
  }

  public async whenAllIngestsIdle(): Promise<void> {
    while (this.sessionIngestQueues.size > 0) {
      const snapshot = Array.from(this.sessionIngestQueues.values());
      await Promise.all(snapshot.map((p) => p.catch(() => undefined)));
      if (snapshot.every((p) => !Array.from(this.sessionIngestQueues.values()).includes(p))) {
        break;
      }
    }
  }

  public setFocusedSessionId(sessionId: string): void {
    if (!sessionId || sessionId === this.rootSessionId) {
      this.focusedSessionId = this.rootSessionId;
      this.userPinnedFocus = false;
      return;
    }
    if (this.sessions.has(sessionId)) {
      this.focusedSessionId = sessionId;
      this.userPinnedFocus = true;
    }
  }

  /**
   * Explicitly switches the active Root (or focuses a child within its Root) when the user clicks
   * a conversation in `프로젝트별 통계`, without needing to type a new chat message!
   */
  public selectConversation(sessionId: string, pin: boolean = true): void {
    if (!sessionId || !this.sessions.has(sessionId)) {
      return;
    }
    const ancestor = this.resolveRootAncestor(sessionId);
    if (this.sessions.has(ancestor)) {
      this.rootSessionId = ancestor;
      this.preferredRootSessionId = ancestor;
      this.preferredRootSource = 'manual';
      this.rootSelectionSource = 'manual';
      this.isConversationPinned = pin;
      if (ancestor !== sessionId) {
        this.focusedSessionId = sessionId;
        this.userPinnedFocus = true;
      } else {
        this.focusedSessionId = ancestor;
        this.userPinnedFocus = false;
      }
    } else {
      this.rootSessionId = sessionId;
      this.preferredRootSessionId = sessionId;
      this.preferredRootSource = 'manual';
      this.rootSelectionSource = 'manual';
      this.isConversationPinned = pin;
      this.focusedSessionId = sessionId;
      this.userPinnedFocus = false;
    }
  }

  public returnToRoot(): void {
    this.focusedSessionId = this.rootSessionId;
    this.userPinnedFocus = false;
  }

  public getRootSessionId(): string {
    return this.rootSessionId;
  }

  public getFocusedSessionId(): string {
    return this.focusedSessionId || this.rootSessionId;
  }

  public getSessionEntry(sessionId?: string): TrackedSessionEntry | undefined {
    const target = sessionId || this.getFocusedSessionId();
    return this.sessions.get(target);
  }

  public getAllTrackedSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  public getSessionObservedPaths(sessionId?: string): string[] {
    const entry = this.getSessionEntry(sessionId);
    return entry ? entry.parser.getObservedPaths() : [];
  }

  public resetSessionCumulativeTokens(): void {
    let total = 0;
    for (const entry of this.sessions.values()) {
      entry.parser.resetSessionCumulativeTokens();
      total += entry.parser.getState().sessionCumulativeTokens;
    }
    this.manualCumulativeResetOffset = total;
  }

  public getAllEventsForExport(sessionId?: string): ParsedStepEvent[] {
    const entry = this.getSessionEntry(sessionId);
    return entry ? entry.parser.getAllEventsForExport() : [];
  }

  /**
   * Returns true if assigning `candidateParentId` as the parent of `childId` would introduce a cycle.
   */
  private wouldCreateParentCycle(childId: string, candidateParentId: string): boolean {
    if (!childId || !candidateParentId) {
      return false;
    }
    if (childId === candidateParentId) {
      return true;
    }
    const visited = new Set<string>([childId]);
    let curr: string | null = candidateParentId;
    while (curr) {
      if (visited.has(curr)) {
        return true;
      }
      visited.add(curr);
      const entry = this.sessions.get(curr);
      const next: string | null =
        entry?.parentSessionId ??
        this.conversationMeta.get(curr)?.parentConversationId ??
        this.swarmParentMap.get(curr)?.parentId ??
        this.spawnedChildRoles.get(curr)?.parentId ??
        null;
      if (!next || next === curr) {
        break;
      }
      curr = next;
    }
    return false;
  }

  /**
   * Resolves the root ancestor of any session ID by walking `parentSessionId` links safely.
   */
  public resolveRootAncestor(sessionId: string): string {
    const visited = new Set<string>();
    let curr = sessionId;
    while (curr && !visited.has(curr)) {
      visited.add(curr);
      const entry = this.sessions.get(curr);
      const parent =
        entry?.parentSessionId ??
        this.conversationMeta.get(curr)?.parentConversationId ??
        this.swarmParentMap.get(curr)?.parentId ??
        null;
      if (!parent || parent === curr) {
        break;
      }
      curr = parent;
    }
    return curr;
  }

  private sessionMatchesOpenWorkspaces(sessionId: string): boolean {
    if (this.openWorkspaceFolders.length === 0) {
      return true;
    }
    const candidatePaths: string[] = [];
    const meta = this.conversationMeta.get(sessionId);
    if (meta?.workspacePath) {
      candidatePaths.push(meta.workspacePath);
    }
    const entry = this.sessions.get(sessionId);
    if (entry) {
      candidatePaths.push(...entry.parser.getObservedPaths());
    }
    // Also check children's observed paths in case subagent touched workspace files
    for (const s of this.sessions.values()) {
      if (s.sessionId !== sessionId && this.resolveRootAncestor(s.sessionId) === sessionId) {
        const cMeta = this.conversationMeta.get(s.sessionId);
        if (cMeta?.workspacePath) {
          candidatePaths.push(cMeta.workspacePath);
        }
        candidatePaths.push(...s.parser.getObservedPaths());
      }
    }

    for (const raw of candidatePaths) {
      const { norm, sep } = this.normalizeComparablePath(raw);
      if (!norm) {
        continue;
      }
      for (const ws of this.openWorkspaceFolders) {
        if (norm === ws || norm.startsWith(ws + sep)) {
          return true;
        }
      }
    }
    return false;
  }

  private recomputeRootSession(
    candidateSessionId?: string,
    isCatchUp: boolean = false,
    hasNewUserInput: boolean = false,
    hasLiveActivity: boolean = false
  ): void {
    if (this.sessions.size === 0) {
      this.rootSessionId = '';
      return;
    }

    const filterByLock = this.lockToCurrentProject && this.openWorkspaceFolders.length > 0;
    const matchesLock = (sid: string): boolean =>
      !filterByLock || this.sessionMatchesOpenWorkspaces(sid);
    const matchesCurrentWorkspace = (sid: string): boolean =>
      this.openWorkspaceFolders.length > 0 && this.sessionMatchesOpenWorkspaces(sid);

    // 0. If the user explicitly pinned a conversation (`📌 고정`), NEVER let any other session hijack it!
    if (this.isConversationPinned && this.preferredRootSessionId && this.sessions.has(this.preferredRootSessionId)) {
      const pinnedRootId = this.resolveRootAncestor(this.preferredRootSessionId);
      const pinnedEntry = this.sessions.get(pinnedRootId);
      if (pinnedEntry && !pinnedEntry.parentSessionId && matchesLock(pinnedRootId)) {
        this.rootSessionId = pinnedRootId;
        this.rootSelectionSource = 'manual';
        return;
      }
    }

    // 1. Live (non-catchup) transcript activity in Auto mode:
    //    - New USER_INPUT (user actively sent a message in that chat) ALWAYS switches immediately!
    //    - Autonomous agent steps (PLANNER_RESPONSE / TOOL_RESULT) from a SECOND parallel session
    //      NEVER ping-pong away from an active/recently-active current Root!
    if (candidateSessionId && !isCatchUp && hasLiveActivity) {
      const cand = this.sessions.get(candidateSessionId);
      const targetRootId = cand?.parentSessionId
        ? this.resolveRootAncestor(candidateSessionId)
        : candidateSessionId;
      const targetRoot = this.sessions.get(targetRootId);
      if (targetRoot && !targetRoot.parentSessionId && matchesLock(targetRootId)) {
        if (targetRootId === this.rootSessionId) {
          if (!this.isConversationPinned && this.preferredRootSessionId === this.rootSessionId) {
            this.preferredRootSessionId = '';
          }
          this.rootSelectionSource = 'live';
          return;
        }
        if (hasNewUserInput) {
          this.rootSessionId = targetRootId;
          this.preferredRootSessionId = '';
          this.rootSelectionSource = 'live';
          return;
        }
        // Non-USER_INPUT step from another Root: only switch if current Root is absent, filtered out,
        // or completely idle (not running AND > 60s since last activity) and not a restored session.
        const curRoot = this.rootSessionId ? this.sessions.get(this.rootSessionId) : undefined;
        const curValid = Boolean(curRoot && !curRoot.parentSessionId && matchesLock(this.rootSessionId));
        const curIsActive =
          curValid &&
          curRoot !== undefined &&
          (curRoot.parser.getState().isAgentRunning ||
            Date.now() - curRoot.lastActivityMs < 60_000 ||
            this.preferredRootSessionId === this.rootSessionId);
        if (!curIsActive) {
          this.rootSessionId = targetRootId;
          this.preferredRootSessionId = '';
          this.rootSelectionSource = 'live';
          return;
        }
        // Anti-ping-pong: keep current active Root steady!
        return;
      }
    }

    // 2. During startup/reload catch-up (or saved window restoration), preserve the restored Root
    // so scanning other conversations NEVER hijacks the active conversation!
    if (this.preferredRootSessionId && this.sessions.has(this.preferredRootSessionId)) {
      const prefRootId = this.resolveRootAncestor(this.preferredRootSessionId);
      const prefEntry = this.sessions.get(prefRootId);
      if (prefEntry && !prefEntry.parentSessionId && matchesLock(prefRootId)) {
        this.rootSessionId = prefRootId;
        this.rootSelectionSource = this.preferredRootSource;
        return;
      }
    }

    // 2.5. Preserve an already-active valid Root across background metadata refreshes
    // (90s project scan / `updateConversationMetadata` where candidateSessionId is undefined),
    // catch-up batches while already tracking a live Root, or non-activity ticks so active Root
    // & `live` state NEVER get overwritten by background sessions or flicker to `recent`.
    if (this.rootSessionId && this.sessions.has(this.rootSessionId)) {
      const curEntry = this.sessions.get(this.rootSessionId)!;
      const curResolvedRootId = curEntry.parentSessionId
        ? this.resolveRootAncestor(this.rootSessionId)
        : this.rootSessionId;
      const curResolvedRoot = this.sessions.get(curResolvedRootId);
      const curValid = Boolean(
        curResolvedRoot && !curResolvedRoot.parentSessionId && matchesLock(curResolvedRootId)
      );
      if (curValid) {
        if (this.rootSelectionSource === 'live' || !candidateSessionId || !isCatchUp) {
          this.rootSessionId = curResolvedRootId;
          return;
        }
      }
    }

    // 3. Pick the genuinely most recently active top-level Root session!
    // Only tie-break by workspace when two Roots were updated within 15 seconds of each other.
    const allRoots = Array.from(this.sessions.values())
      .filter((s) => !s.parentSessionId)
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs);

    const workspaceRoots =
      this.openWorkspaceFolders.length > 0
        ? allRoots.filter((s) => matchesCurrentWorkspace(s.sessionId))
        : [];

    if (filterByLock) {
      if (workspaceRoots.length > 0) {
        this.rootSessionId = workspaceRoots[0].sessionId;
        this.rootSelectionSource = 'recent';
        return;
      }
      this.rootSessionId = '';
      return;
    }

    if (allRoots.length > 0) {
      const freshest = allRoots[0];
      const freshestWs = workspaceRoots[0];
      const TIE_WINDOW_MS = 15_000;
      if (
        freshestWs &&
        freshestWs.sessionId !== freshest.sessionId &&
        freshest.lastActivityMs - freshestWs.lastActivityMs <= TIE_WINDOW_MS
      ) {
        this.rootSessionId = freshestWs.sessionId;
      } else {
        this.rootSessionId = freshest.sessionId;
      }
      this.rootSelectionSource = 'recent';
    } else {
      const latest = Array.from(this.sessions.values()).sort(
        (a, b) => b.lastActivityMs - a.lastActivityMs
      )[0];
      this.rootSessionId = latest.sessionId;
      this.rootSelectionSource = 'recent';
    }
  }

  /**
   * Builds the multi-level agent tree rollup for the active Root conversation,
   * including 1:4 Main vs Subagent effective token ratio and live subagent strip.
   */
  public buildMultiAgentRollup(
    saturationGuard: ContextSaturationGuard,
    modelsCatalog: QuotaModelCatalogEntry[]
  ): {
    rollup: MultiAgentRollup;
    focusedSaturation: SaturationStatus;
    rootSaturation: SaturationStatus;
    totalCumulativeAcrossTree: number;
  } {
    const emptySat = saturationGuard.evaluate({
      turnCount: 0,
      activeContextTokens: this.parserConfig.systemPromptBaselineTokens,
      modelsCatalog,
    });

    if (!this.rootSessionId || !this.sessions.has(this.rootSessionId)) {
      return {
        rollup: {
          rootSessionId: '',
          focusedSessionId: '',
          isFocusedOnSubagent: false,
          mainEffectiveTokens: 0,
          subagentEffectiveTokens: 0,
          mainSharePct: 100,
          subagentSharePct: 0,
          activeSubagentCount: 0,
          totalSubagentCount: 0,
          liveSubagents: [],
          tree: null,
        },
        focusedSaturation: emptySat,
        rootSaturation: emptySat,
        totalCumulativeAcrossTree: 0,
      };
    }

    // Gather Root + all descendants belonging to this Root
    const familyEntries: TrackedSessionEntry[] = [];
    for (const entry of this.sessions.values()) {
      if (
        entry.sessionId === this.rootSessionId ||
        this.resolveRootAncestor(entry.sessionId) === this.rootSessionId
      ) {
        familyEntries.push(entry);
      }
    }

    const summaryById = new Map<string, AgentSessionSummary>();
    const satById = new Map<string, SaturationStatus>();
    let totalCumulativeAcrossTree = 0;

    for (const entry of familyEntries) {
      const st = entry.parser.getState();
      const spec = resolveModelSpec(st.modelId, modelsCatalog);
      const sat = saturationGuard.evaluate({
        turnCount: st.turnCount,
        activeContextTokens: st.activeContextTokens,
        modelId: st.modelId,
        plannerStepCount: st.plannerStepCount,
        modelsCatalog,
        repeatedFileReads: st.repeatedFileReads,
        consecutiveToolErrors: st.consecutiveToolErrors,
        cacheHitRatePct: st.cacheHitRatePct,
        previousCacheHitRatePct: st.previousCacheHitRatePct,
        wasCompactedRecently: st.wasCompactedOnLastPlanner,
        lastPlannerGapMs: st.lastPlannerGapMs,
        didModelChangeOnLastPlanner: st.didModelChangeOnLastPlanner,
        recentStepGrowthTokens: st.recentStepGrowthTokens,
      });
      satById.set(entry.sessionId, sat);
      totalCumulativeAcrossTree += st.sessionCumulativeTokens;

      const isRoot = entry.sessionId === this.rootSessionId;
      const rpcMeta = this.conversationMeta.get(entry.sessionId);
      const spawnedMeta = this.spawnedChildRoles.get(entry.sessionId);
      const resolvedSubRole =
        spawnedMeta?.roleName ||
        entry.roleName ||
        rpcMeta?.roleName ||
        (rpcMeta?.title ? rpcMeta.title.slice(0, 36) : '') ||
        `서브에이전트 (${entry.sessionId.slice(0, 6)})`;
      const fallbackRole = isRoot ? '메인 에이전트' : resolvedSubRole;

      summaryById.set(entry.sessionId, {
        sessionId: entry.sessionId,
        parentSessionId: isRoot ? null : entry.parentSessionId ?? this.rootSessionId,
        rootSessionId: this.rootSessionId,
        roleName: fallbackRole,
        isRoot,
        isRunning: st.isAgentRunning,
        modelId: st.modelId,
        modelDisplayName: spec.displayName,
        activeContextTokens: st.activeContextTokens,
        modelMaxTokens: spec.maxTokens,
        contextUsagePct: sat.contextUsagePct,
        effectiveTokens: st.effectiveTokens,
        totalInputTokens: st.totalInputTokens,
        totalOutputTokens: st.totalOutputTokens,
        totalCacheReadTokens: st.totalCacheReadTokens,
        cacheHitRatePct: st.cacheHitRatePct,
        plannerStepCount: st.plannerStepCount,
        turnCount: st.turnCount,
        lastUpdatedIso: st.lastUpdatedIso,
        saturationLevel: sat.level,
        children: [],
      });
    }

    // Wire tree hierarchy
    const rootNode = summaryById.get(this.rootSessionId)!;
    const subagents: AgentSessionSummary[] = [];

    for (const node of summaryById.values()) {
      if (node.isRoot) {
        continue;
      }
      subagents.push(node);
      const parentNode = node.parentSessionId
        ? summaryById.get(node.parentSessionId) ?? rootNode
        : rootNode;
      parentNode.children.push(node);
    }

    // Sort children: running first, then most recently updated
    const sortNodes = (nodes: AgentSessionSummary[]): void => {
      nodes.sort((a, b) => {
        if (a.isRunning !== b.isRunning) {
          return a.isRunning ? -1 : 1;
        }
        return Date.parse(b.lastUpdatedIso) - Date.parse(a.lastUpdatedIso);
      });
      for (const n of nodes) {
        sortNodes(n.children);
      }
    };
    sortNodes(rootNode.children);

    const mainEffective = rootNode.effectiveTokens;
    const subEffective = subagents.reduce((sum, s) => sum + s.effectiveTokens, 0);
    const combinedEffective = mainEffective + subEffective;
    const mainSharePct =
      combinedEffective > 0 ? Math.round((mainEffective / combinedEffective) * 100) : 100;
    const subagentSharePct = combinedEffective > 0 ? 100 - mainSharePct : 0;

    const liveSubagents = [...subagents].sort((a, b) => {
      if (a.isRunning !== b.isRunning) {
        return a.isRunning ? -1 : 1;
      }
      return Date.parse(b.lastUpdatedIso) - Date.parse(a.lastUpdatedIso);
    });

    const focusedId = this.getFocusedSessionId();
    const focusedSat = satById.get(focusedId) ?? satById.get(this.rootSessionId) ?? emptySat;
    const rootSat = satById.get(this.rootSessionId) ?? emptySat;

    return {
      rollup: {
        rootSessionId: this.rootSessionId,
        focusedSessionId: focusedId,
        isFocusedOnSubagent: focusedId !== this.rootSessionId && summaryById.has(focusedId),
        mainEffectiveTokens: mainEffective,
        subagentEffectiveTokens: subEffective,
        mainSharePct,
        subagentSharePct,
        activeSubagentCount: subagents.filter((s) => s.isRunning).length,
        totalSubagentCount: subagents.length,
        liveSubagents: liveSubagents.slice(0, 8),
        tree: rootNode,
      },
      focusedSaturation: focusedSat,
      rootSaturation: rootSat,
      totalCumulativeAcrossTree: Math.max(
        0,
        totalCumulativeAcrossTree - this.manualCumulativeResetOffset
      ),
    };
  }
}
