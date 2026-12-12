import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { resolveAntigravityDataDir } from './LocalAntigravityServer';

export interface TailerLineBatch {
  sessionId: string;
  filePath: string;
  lines: string[];
  isNewSession: boolean;
  isResetOrRotated: boolean;
  isFileUpgrade?: boolean;
  isCatchUp?: boolean;
  fileMtimeMs?: number;
  byteOffsetStart: number;
  byteOffsetEnd: number;
}

export interface FileOffsetState {
  lastByteOffset: number;
  remainderBuffer: Buffer;
}

export interface IncrementalLogTailerOptions {
  antigravityRootDir?: string;
  debounceMs?: number;
  sessionScanIntervalMs?: number;
  unfocusedScanIntervalMs?: number;
  maxIdleFocusedScanIntervalMs?: number;
  fullRescanIntervalMs?: number;
  activeWindowMs?: number;
  maxConcurrentSessions?: number;
  initialWindowFocused?: boolean;
  maxReadChunkBytes?: number;
}

export interface DiscoveredTranscript {
  sessionId: string;
  filePath: string;
  mtimeMs: number;
}

/**
 * High-performance async multi-session incremental byte-offset JSONL log tailer.
 * Tracks Root + all active parallel subagent/swarm transcripts simultaneously without
 * blocking the VS Code Extension Host with synchronous directory/stat scans.
 */
export class IncrementalLogTailer extends EventEmitter {
  private rootDir: string;
  private readonly debounceMs: number;
  private readonly sessionScanIntervalMs: number;
  private readonly unfocusedScanIntervalMs: number;
  private readonly maxIdleFocusedScanIntervalMs: number;
  private readonly fullRescanIntervalMs: number;
  private readonly activeWindowMs: number;
  private readonly maxConcurrentSessions: number;
  private readonly maxReadChunkBytes: number;

  private readonly fileOffsets: Map<string, FileOffsetState> = new Map();
  private readonly activeSessionFiles: Map<string, string> = new Map();
  private readonly sessionWatchers: Map<string, fs.FSWatcher> = new Map();
  private readonly sessionDebounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly pinnedSessionIds: Set<string> = new Set();
  private readonly readingFiles: Set<string> = new Set();
  private readonly pendingReads: Map<string, { sessionId: string; isCatchUp: boolean }> = new Map();
  private readonly knownDirMtimes: Map<string, number> = new Map();
  private readonly knownFileStats: Map<string, { mtimeMs: number; size: number }> = new Map();
  private readonly knownSessionDirs: Set<string> = new Set();

  private currentSessionId: string = '';
  private currentFilePath: string = '';

  private dirWatchers: fs.FSWatcher[] = [];
  private readonly watchedBrainDirs: Set<string> = new Set();
  private debounceTimer: NodeJS.Timeout | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private armedScanDelayMs: number = 0;
  private isWindowFocused: boolean;
  private consecutiveIdleScans: number = 0;
  private hasRecursiveWatcher: boolean = false;
  private lastFullScanAtMs: number = 0;
  private started: boolean = false;
  private isScanning: boolean = false;
  private hasCompletedInitialScan: boolean = false;
  private disposed: boolean = false;

  constructor(options?: IncrementalLogTailerOptions) {
    super();
    this.rootDir = resolveAntigravityDataDir(options?.antigravityRootDir);
    this.debounceMs = options?.debounceMs ?? 100;
    this.sessionScanIntervalMs = Math.max(50, options?.sessionScanIntervalMs ?? 800);
    this.unfocusedScanIntervalMs = Math.max(
      this.sessionScanIntervalMs,
      options?.unfocusedScanIntervalMs ?? 20_000
    );
    this.maxIdleFocusedScanIntervalMs = Math.max(
      this.sessionScanIntervalMs,
      options?.maxIdleFocusedScanIntervalMs ?? 10_000
    );
    this.fullRescanIntervalMs = Math.max(5_000, options?.fullRescanIntervalMs ?? 30_000);
    this.activeWindowMs = options?.activeWindowMs ?? 30 * 60_000;
    this.maxConcurrentSessions = options?.maxConcurrentSessions ?? 16;
    this.isWindowFocused = options?.initialWindowFocused ?? true;
    this.maxReadChunkBytes = Math.max(64 * 1024, options?.maxReadChunkBytes ?? 2 * 1024 * 1024);
  }

  public getAntigravityRootDir(): string {
    return this.rootDir;
  }

  public setAntigravityRootDir(newRootDir: string): void {
    const resolved = resolveAntigravityDataDir(newRootDir);
    if (resolved !== this.rootDir) {
      this.rootDir = resolved;
      this.knownDirMtimes.clear();
      this.knownFileStats.clear();
      this.knownSessionDirs.clear();
      this.restartWatchers();
    }
  }

  public getCurrentSessionId(): string {
    return this.currentSessionId;
  }

  public getCurrentFilePath(): string {
    return this.currentFilePath;
  }

  public getLastByteOffset(filePath?: string): number {
    const target = filePath ?? this.currentFilePath;
    return this.fileOffsets.get(target)?.lastByteOffset ?? 0;
  }

  public getCurrentScanIntervalMs(): number {
    if (!this.isWindowFocused) {
      return this.unfocusedScanIntervalMs;
    }
    if (this.consecutiveIdleScans <= 0) {
      return this.sessionScanIntervalMs;
    }
    const backedOff =
      this.sessionScanIntervalMs * Math.pow(2, Math.min(this.consecutiveIdleScans, 6));
    return Math.min(this.maxIdleFocusedScanIntervalMs, backedOff);
  }

  public setWindowFocused(focused: boolean): void {
    const wasFocused = this.isWindowFocused;
    this.isWindowFocused = focused;
    if (this.disposed || !this.started) {
      return;
    }
    if (!wasFocused && focused) {
      // Immediately scan once on focus regain and restore fast active scan cadence.
      this.consecutiveIdleScans = 0;
      this.clearScanTimer();
      void this.detectAndAttachActiveSessions().finally(() => {
        if (!this.disposed) {
          this.scheduleNextScan();
        }
      });
    } else if (wasFocused && !focused) {
      // Slow down periodic scan while unfocused; real-time updates rely on fs.watch.
      this.clearScanTimer();
      this.scheduleNextScan();
    }
  }

  public async start(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.started = true;
    await this.detectAndAttachActiveSessions();
    this.setupDirectoryWatcher();
    this.scheduleNextScan();
  }

  public stop(): void {
    this.disposed = true;
    this.started = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.clearScanTimer();
    this.closeWatchers();
  }

  private clearScanTimer(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
      this.armedScanDelayMs = 0;
    }
  }

  private scheduleNextScan(): void {
    if (this.disposed || !this.started) {
      return;
    }
    this.clearScanTimer();
    const delayMs = this.getCurrentScanIntervalMs();
    this.armedScanDelayMs = delayMs;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.armedScanDelayMs = 0;
      void this.runScheduledScan();
    }, delayMs);
  }

  private noteLiveActivity(): void {
    this.consecutiveIdleScans = 0;
    if (
      this.started &&
      !this.disposed &&
      this.isWindowFocused &&
      this.scanTimer &&
      this.armedScanDelayMs > this.sessionScanIntervalMs
    ) {
      this.scheduleNextScan();
    }
  }

  private async runScheduledScan(): Promise<void> {
    if (this.disposed || !this.started) {
      return;
    }
    let hadActivity = false;
    try {
      const shouldUseLightweightScan =
        this.hasRecursiveWatcher &&
        this.hasCompletedInitialScan &&
        (!this.isWindowFocused || Date.now() - this.lastFullScanAtMs < this.fullRescanIntervalMs);

      if (shouldUseLightweightScan) {
        hadActivity = await this.pollKnownActiveAndNewDirs();
      } else {
        hadActivity = await this.detectAndAttachActiveSessionsInternal();
      }
    } finally {
      if (hadActivity) {
        this.consecutiveIdleScans = 0;
      } else {
        this.consecutiveIdleScans = Math.min(this.consecutiveIdleScans + 1, 10);
      }
      if (!this.disposed && this.started) {
        this.scheduleNextScan();
      }
    }
  }

  private closeWatchers(): void {
    for (const timer of this.sessionDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.sessionDebounceTimers.clear();

    for (const watcher of this.sessionWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore
      }
    }
    this.sessionWatchers.clear();

    for (const watcher of this.dirWatchers) {
      try {
        watcher.close();
      } catch {
        // Ignore
      }
    }
    this.dirWatchers = [];
    this.watchedBrainDirs.clear();
    this.hasRecursiveWatcher = false;
  }

  private restartWatchers(): void {
    this.closeWatchers();
    this.activeSessionFiles.clear();
    this.currentSessionId = '';
    this.currentFilePath = '';
    this.hasCompletedInitialScan = false;
    this.consecutiveIdleScans = 0;
    void this.detectAndAttachActiveSessions().finally(() => {
      if (!this.disposed) {
        this.setupDirectoryWatcher();
      }
    });
  }

  private getCandidateRootDirs(): string[] {
    const baseName = path.basename(this.rootDir).toLowerCase();
    const rootCandidates: string[] = [this.rootDir];
    if (baseName.startsWith('antigravity')) {
      const parentDir = path.dirname(this.rootDir);
      for (const prod of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
        const cand = path.join(parentDir, prod);
        if (!rootCandidates.includes(cand)) {
          rootCandidates.push(cand);
        }
      }
    }
    return rootCandidates;
  }

  private setupDirectoryWatcher(): void {
    let anyRecursive = this.hasRecursiveWatcher;
    const preferRecursive = process.platform === 'win32' || process.platform === 'darwin';

    for (const root of this.getCandidateRootDirs()) {
      const brainDir = path.join(root, 'brain');
      if (this.watchedBrainDirs.has(brainDir) || !fs.existsSync(brainDir)) {
        continue;
      }
      const handleBrainFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
        if (this.disposed) {
          return;
        }
        const rawName = typeof filename === 'string' ? filename : filename?.toString('utf8') ?? '';
        const normName = rawName.replace(/\\/g, '/');
        // Fast path: recursive fs.watch tells us the exact transcript file that changed (<100ms!)
        const txMatch = /^([^/]+)\/\.system_generated\/logs\/(transcript(?:_full)?\.jsonl)$/i.exec(
          normName
        );
        if (txMatch && txMatch[1]) {
          const sid = txMatch[1];
          const logsDir = path.join(brainDir, sid, '.system_generated', 'logs');
          this.scheduleLiveSessionRead(sid, logsDir);
          return;
        }
        // Only trigger discovery scan for brand-new top-level session directories (ignore atime events on known dirs)
        if (!normName || (!normName.includes('/') && !this.knownSessionDirs.has(normName))) {
          this.scheduleDebouncedCheck(true);
        }
      };

      const attachWatcherErrorGuard = (watcher: fs.FSWatcher, isRec: boolean): void => {
        watcher.on('error', () => {
          try {
            watcher.close();
          } catch {
            // Ignore
          }
          const idx = this.dirWatchers.indexOf(watcher);
          if (idx >= 0) {
            this.dirWatchers.splice(idx, 1);
          }
          this.watchedBrainDirs.delete(brainDir);
          if (isRec) {
            this.hasRecursiveWatcher = false;
          }
        });
      };

      if (preferRecursive) {
        try {
          // Native low-overhead recursive watching on Windows/macOS
          const watcher = fs.watch(brainDir, { persistent: false, recursive: true }, handleBrainFsEvent);
          attachWatcherErrorGuard(watcher, true);
          this.dirWatchers.push(watcher);
          this.watchedBrainDirs.add(brainDir);
          anyRecursive = true;
          continue;
        } catch {
          // Fall through to non-recursive watch below
        }
      }

      // On Linux (or recursive fallback), avoid recursive inotify explosion across hundreds of session subdirs:
      // watch top-level `brain/` for new session dirs + individual active `logsDir` via `sessionWatchers`.
      try {
        const watcher = fs.watch(brainDir, { persistent: false }, handleBrainFsEvent);
        attachWatcherErrorGuard(watcher, false);
        this.dirWatchers.push(watcher);
        this.watchedBrainDirs.add(brainDir);
      } catch {
        // Fallback relies on scanTimer
      }
    }
    this.hasRecursiveWatcher = anyRecursive;
  }

  private scheduleLiveSessionRead(sessionId: string, logsDir: string): void {
    if (this.disposed || !sessionId) {
      return;
    }
    const prevTimer = this.sessionDebounceTimers.get(sessionId);
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    const timer = setTimeout(() => {
      this.sessionDebounceTimers.delete(sessionId);
      if (this.disposed) {
        return;
      }
      void this.readLiveSessionFromLogsDir(sessionId, logsDir);
    }, this.debounceMs);
    this.sessionDebounceTimers.set(sessionId, timer);
  }

  /**
   * Handles a watcher notification for a specific session's logs directory.
   * Guards against Windows atime-only events (reading an old transcript) by comparing
   * `(mtimeMs, size)` against previously seen stats and enforcing `activeWindowMs` for
   * never-before-seen files. Never mutates `currentSessionId` unless real new lines are read.
   */
  public async readLiveSessionFromLogsDir(sessionId: string, logsDir: string): Promise<boolean> {
    if (this.disposed || !sessionId) {
      return false;
    }
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    let targetPath: string | null = null;
    let targetStat: fs.Stats | null = null;
    try {
      const st = await fs.promises.stat(fullPath);
      if (st.isFile() && st.size > 0) {
        targetPath = fullPath;
        targetStat = st;
      }
    } catch {
      // Try compact
    }
    if (!targetPath) {
      try {
        const st = await fs.promises.stat(compactPath);
        if (st.isFile() && st.size > 0) {
          targetPath = compactPath;
          targetStat = st;
        }
      } catch {
        return false;
      }
    }
    if (!targetPath || !targetStat) {
      return false;
    }

    const prevStat = this.knownFileStats.get(targetPath);
    if (prevStat && prevStat.mtimeMs === targetStat.mtimeMs && prevStat.size === targetStat.size) {
      // Pure atime / metadata-only event (e.g. Windows read-only open of an old transcript): ignore!
      return false;
    }

    const isAlreadyTracked =
      this.activeSessionFiles.has(sessionId) || this.pinnedSessionIds.has(sessionId);
    const isStaleOutsideActiveWindow = targetStat.mtimeMs < Date.now() - this.activeWindowMs;

    // Record observed stat before any early exit so future atime events match immediately.
    this.knownFileStats.set(targetPath, { mtimeMs: targetStat.mtimeMs, size: targetStat.size });
    this.knownSessionDirs.add(sessionId);

    if (!prevStat && !isAlreadyTracked && isStaleOutsideActiveWindow) {
      // First-seen old file outside activeWindowMs: remember its stat, do NOT attach or switch currentSessionId!
      return false;
    }
    if (
      prevStat &&
      !isAlreadyTracked &&
      targetStat.size === prevStat.size &&
      isStaleOutsideActiveWindow
    ) {
      // Unchanged size on an old untracked file outside activeWindowMs: ignore!
      return false;
    }

    const prevPath = this.activeSessionFiles.get(sessionId);
    const isFirstAttach = !prevPath;
    const isFileUpgrade =
      Boolean(prevPath) &&
      prevPath !== targetPath &&
      prevPath!.endsWith('transcript.jsonl') &&
      targetPath.endsWith('transcript_full.jsonl');

    if (isFirstAttach || prevPath !== targetPath || !this.sessionWatchers.has(sessionId)) {
      this.activeSessionFiles.set(sessionId, targetPath);
      this.attachSessionWatcher(sessionId, targetPath);
    }

    const batch = await this.readIncrementalChunk(
      sessionId,
      targetPath,
      isFirstAttach,
      isFileUpgrade,
      !this.hasCompletedInitialScan
    );
    if (batch) {
      this.currentSessionId = sessionId;
      this.currentFilePath = targetPath;
      this.noteLiveActivity();
      return true;
    }
    return false;
  }

  /**
   * Synchronous helper retained for unit test backwards compatibility.
   * Runtime polling uses `findActiveSessionTranscriptsAsync()` so the Extension Host never blocks.
   */
  public findLatestSessionTranscript(): DiscoveredTranscript | null {
    const brainDir = path.join(this.rootDir, 'brain');
    if (!fs.existsSync(brainDir)) {
      return null;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return null;
    }

    let latest: DiscoveredTranscript | null = null;

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const sessionId = entry.name;
      const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');
      const compactPath = path.join(logsDir, 'transcript.jsonl');

      let candidatePath: string | null = null;
      let candidateMtime = 0;

      try {
        if (fs.existsSync(fullPath)) {
          const st = fs.statSync(fullPath);
          if (st.isFile() && st.size > 0) {
            candidatePath = fullPath;
            candidateMtime = st.mtimeMs;
          }
        }
        if (!candidatePath && fs.existsSync(compactPath)) {
          const st = fs.statSync(compactPath);
          if (st.isFile()) {
            candidatePath = compactPath;
            candidateMtime = st.mtimeMs;
          }
        } else if (candidatePath && fs.existsSync(compactPath)) {
          const stCompact = fs.statSync(compactPath);
          if (stCompact.mtimeMs > candidateMtime) {
            candidateMtime = stCompact.mtimeMs;
          }
        }
      } catch {
        continue;
      }

      if (candidatePath && (!latest || candidateMtime > latest.mtimeMs)) {
        latest = {
          sessionId,
          filePath: candidatePath,
          mtimeMs: candidateMtime,
        };
      }
    }

    return latest;
  }

  /**
   * Asynchronous batched discovery of active session transcripts under `<rootDir>/brain/`
   * (plus sibling `antigravity` / `antigravity-ide` / `antigravity-cli` product roots when running
   * under standard `~/.gemini/antigravity*` directories).
   * Never calls `statSync` on hundreds of directories; uses concurrency-limited `fs.promises.stat`.
   */
  public async findActiveSessionTranscriptsAsync(): Promise<DiscoveredTranscript[]> {
    const rootCandidates = this.getCandidateRootDirs();

    const bySession = new Map<string, DiscoveredTranscript>();
    const concurrency = 16;

    for (const root of rootCandidates) {
      const brainDir = path.join(root, 'brain');
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      for (const d of dirs) {
        this.knownSessionDirs.add(d);
      }
      for (let i = 0; i < dirs.length; i += concurrency) {
        const slice = dirs.slice(i, i + concurrency);
        const batchRes = await Promise.all(
          slice.map(async (sessionId): Promise<DiscoveredTranscript | null> => {
            const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
            const fullPath = path.join(logsDir, 'transcript_full.jsonl');
            const compactPath = path.join(logsDir, 'transcript.jsonl');

            let fullStat: fs.Stats | null = null;
            let compactStat: fs.Stats | null = null;
            try {
              fullStat = await fs.promises.stat(fullPath);
            } catch {
              fullStat = null;
            }
            try {
              compactStat = await fs.promises.stat(compactPath);
            } catch {
              compactStat = null;
            }

            if (fullStat && fullStat.isFile() && fullStat.size > 0) {
              this.knownFileStats.set(fullPath, { mtimeMs: fullStat.mtimeMs, size: fullStat.size });
              if (compactStat && compactStat.isFile() && compactStat.size > 0) {
                this.knownFileStats.set(compactPath, {
                  mtimeMs: compactStat.mtimeMs,
                  size: compactStat.size,
                });
              }
              const mtime = Math.max(fullStat.mtimeMs, compactStat?.mtimeMs ?? 0);
              return { sessionId, filePath: fullPath, mtimeMs: mtime };
            }
            if (compactStat && compactStat.isFile() && compactStat.size > 0) {
              this.knownFileStats.set(compactPath, {
                mtimeMs: compactStat.mtimeMs,
                size: compactStat.size,
              });
              return { sessionId, filePath: compactPath, mtimeMs: compactStat.mtimeMs };
            }
            return null;
          })
        );

        for (const item of batchRes) {
          if (!item) {
            continue;
          }
          const prev = bySession.get(item.sessionId);
          if (!prev) {
            bySession.set(item.sessionId, item);
          } else {
            const prevFull = prev.filePath.endsWith('transcript_full.jsonl');
            const nextFull = item.filePath.endsWith('transcript_full.jsonl');
            if ((nextFull && !prevFull) || (nextFull === prevFull && item.mtimeMs > prev.mtimeMs)) {
              bySession.set(item.sessionId, item);
            }
          }
        }
      }
    }

    const results = Array.from(bySession.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (results.length === 0) {
      return [];
    }

    const cutoff = Date.now() - this.activeWindowMs;
    const recent = results.filter((r, idx) => idx === 0 || r.mtimeMs >= cutoff);
    return recent.slice(0, this.maxConcurrentSessions);
  }

  public async detectAndAttachLatestSession(): Promise<void> {
    return this.detectAndAttachActiveSessions();
  }

  /**
   * Attaches and incrementally reads the primary session plus all recently active parallel sessions
   * (subagents & swarm workers).
   */
  public async detectAndAttachActiveSessions(): Promise<void> {
    await this.detectAndAttachActiveSessionsInternal();
  }

  private async detectAndAttachActiveSessionsInternal(): Promise<boolean> {
    if (this.disposed || this.isScanning) {
      return false;
    }
    this.isScanning = true;
    let hadActivity = false;
    try {
      // Attach directory watchers lazily when a fresh host creates `~/.gemini/antigravity*/brain` after startup
      if (this.started && !this.disposed) {
        this.setupDirectoryWatcher();
      }
      const activeList = await this.findActiveSessionTranscriptsAsync();
      this.lastFullScanAtMs = Date.now();
      if (activeList.length === 0) {
        return false;
      }

      const newest = activeList[0];
      if (!this.currentSessionId || newest.mtimeMs >= Date.now() - this.activeWindowMs) {
        this.currentSessionId = newest.sessionId;
        this.currentFilePath = newest.filePath;
      }

      // Read older active sessions first so Root is generally loaded before newer child subagents,
      // while still processing all newly appended bytes across every active session!
      const ordered = [...activeList].reverse();
      const activeIds = new Set<string>();

      for (const item of ordered) {
        activeIds.add(item.sessionId);
        const prevPath = this.activeSessionFiles.get(item.sessionId);
        const isFirstAttach = !prevPath;
        const isFileUpgrade =
          Boolean(prevPath) &&
          prevPath !== item.filePath &&
          prevPath!.endsWith('transcript.jsonl') &&
          item.filePath.endsWith('transcript_full.jsonl');

        if (isFirstAttach || prevPath !== item.filePath || !this.sessionWatchers.has(item.sessionId)) {
          this.activeSessionFiles.set(item.sessionId, item.filePath);
          this.attachSessionWatcher(item.sessionId, item.filePath);
        }

        // CRITICAL: Only the initial startup scan is catch-up (`!this.hasCompletedInitialScan`).
        // Any brand-new or resumed session discovered AFTER startup is real live activity (`isCatchUp = false`)
        // so MultiSessionTracker switches to it immediately!
        const isCatchUpBatch = !this.hasCompletedInitialScan && isFirstAttach;
        const batch = await this.readIncrementalChunk(
          item.sessionId,
          item.filePath,
          isFirstAttach,
          isFileUpgrade,
          isCatchUpBatch
        );
        if (batch) {
          hadActivity = true;
        }
      }

      // Also poll any explicitly pinned sessions (e.g. workspace Root >30m idle or subagent parent)
      // so Windows NTFS buffered writes are never missed even outside activeWindowMs!
      for (const pinnedId of this.pinnedSessionIds) {
        if (activeIds.has(pinnedId)) {
          continue;
        }
        const pinnedPath = this.activeSessionFiles.get(pinnedId);
        if (pinnedPath) {
          const batch = await this.readIncrementalChunk(pinnedId, pinnedPath, false, false, false);
          if (batch) {
            hadActivity = true;
          }
        }
      }

      // Clean up watchers for sessions that aged out of the active window (never evict pinned parents/roots)
      for (const [sid, watcher] of this.sessionWatchers.entries()) {
        if (!activeIds.has(sid) && !this.pinnedSessionIds.has(sid)) {
          const timer = this.sessionDebounceTimers.get(sid);
          if (timer) {
            clearTimeout(timer);
            this.sessionDebounceTimers.delete(sid);
          }
          try {
            watcher.close();
          } catch {
            // Ignore
          }
          this.sessionWatchers.delete(sid);
        }
      }
      return hadActivity;
    } finally {
      this.hasCompletedInitialScan = true;
      this.isScanning = false;
    }
  }

  /**
   * Lightweight periodic check used when recursive `fs.watch` is active:
   * checks `readdir` ONLY for brand-new session directories and polls ONLY currently active/pinned files,
   * avoiding hundreds of redundant `stat()` syscalls on old inactive conversation folders every second.
   */
  private async pollKnownActiveAndNewDirs(): Promise<boolean> {
    if (this.disposed || this.isScanning) {
      return false;
    }
    this.isScanning = true;
    let hadActivity = false;
    try {
      // 1. Check for brand-new session directories not yet seen
      for (const root of this.getCandidateRootDirs()) {
        const brainDir = path.join(root, 'brain');
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(brainDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || this.knownSessionDirs.has(entry.name)) {
            continue;
          }
          this.knownSessionDirs.add(entry.name);
          const logsDir = path.join(brainDir, entry.name, '.system_generated', 'logs');
          const attached = await this.readLiveSessionFromLogsDir(entry.name, logsDir);
          if (attached) {
            hadActivity = true;
          }
        }
      }

      // 2. Poll only currently watched/pinned active files for buffered writes
      const pollIds = new Set<string>([
        ...this.sessionWatchers.keys(),
        ...this.pinnedSessionIds.values(),
      ]);
      for (const sid of pollIds) {
        const filePath = this.activeSessionFiles.get(sid);
        if (!filePath) {
          continue;
        }
        // Check for transcript.jsonl -> transcript_full.jsonl upgrade without rescanning everything
        let targetPath = filePath;
        let isFileUpgrade = false;
        if (filePath.endsWith('transcript.jsonl')) {
          const fullCandidate = path.join(path.dirname(filePath), 'transcript_full.jsonl');
          try {
            const fullStat = await fs.promises.stat(fullCandidate);
            if (fullStat.isFile() && fullStat.size > 0) {
              targetPath = fullCandidate;
              isFileUpgrade = true;
              this.activeSessionFiles.set(sid, targetPath);
            }
          } catch {
            // Still using compact transcript.jsonl
          }
        }
        const batch = await this.readIncrementalChunk(sid, targetPath, false, isFileUpgrade, false);
        if (batch) {
          hadActivity = true;
        }
      }
      return hadActivity;
    } finally {
      this.isScanning = false;
    }
  }

  /**
   * Explicitly pins and attaches a session by ID (e.g. a Root/Parent conversation referenced
   * by an active subagent even if the parent was idle longer than `activeWindowMs`).
   */
  public async attachSessionById(
    sessionId: string,
    explicitFilePath?: string
  ): Promise<boolean> {
    if (!sessionId || this.disposed) {
      return false;
    }
    this.pinnedSessionIds.add(sessionId);

    const candidatePaths: string[] = [];
    if (explicitFilePath) {
      const explicitDir = path.dirname(explicitFilePath);
      candidatePaths.push(
        path.join(explicitDir, 'transcript_full.jsonl'),
        explicitFilePath,
        path.join(explicitDir, 'transcript.jsonl')
      );
    }
    const rootCandidates = this.getCandidateRootDirs();
    for (const root of rootCandidates) {
      const logsDir = path.join(root, 'brain', sessionId, '.system_generated', 'logs');
      candidatePaths.push(
        path.join(logsDir, 'transcript_full.jsonl'),
        path.join(logsDir, 'transcript.jsonl')
      );
    }

    let targetPath: string | null = null;
    for (const candidate of candidatePaths) {
      try {
        const st = await fs.promises.stat(candidate);
        if (st.isFile() && st.size > 0) {
          targetPath = candidate;
          break;
        }
      } catch {
        // Try next
      }
    }
    if (!targetPath) {
      return false;
    }

    const prevPath = this.activeSessionFiles.get(sessionId);
    const isFirstAttach = !prevPath;
    const isFileUpgrade =
      Boolean(prevPath) &&
      prevPath !== targetPath &&
      prevPath!.endsWith('transcript.jsonl') &&
      targetPath.endsWith('transcript_full.jsonl');

    if (isFirstAttach || prevPath !== targetPath) {
      this.activeSessionFiles.set(sessionId, targetPath);
      this.attachSessionWatcher(sessionId, targetPath);
    }

    await this.readIncrementalChunk(
      sessionId,
      targetPath,
      isFirstAttach,
      isFileUpgrade,
      isFirstAttach
    );
    return true;
  }

  private attachSessionWatcher(sessionId: string, filePath: string): void {
    const existing = this.sessionWatchers.get(sessionId);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Ignore
      }
      this.sessionWatchers.delete(sessionId);
    }

    const logsDir = path.dirname(filePath);
    try {
      const watcher = fs.watch(logsDir, { persistent: false }, () => {
        if (this.disposed) {
          return;
        }
        this.scheduleLiveSessionRead(sessionId, logsDir);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // Ignore
        }
        if (this.sessionWatchers.get(sessionId) === watcher) {
          this.sessionWatchers.delete(sessionId);
        }
      });
      this.sessionWatchers.set(sessionId, watcher);
    } catch {
      // Polling timer handles fallback
    }
  }

  public scheduleDebouncedCheck(checkSessionSwitch: boolean = false): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (checkSessionSwitch || !this.currentSessionId || !this.currentFilePath) {
        void this.detectAndAttachActiveSessions();
      } else {
        void this.readIncrementalChunk(this.currentSessionId, this.currentFilePath, false);
      }
    }, this.debounceMs);
  }

  /**
   * Reads only newly appended bytes from `lastByteOffset` up to `stat.size`.
   * Per-file non-blocking lock so multiple parallel subagents can be tailed cleanly.
   * Large reads are capped to `maxReadChunkBytes` per turn and seamlessly continued
   * via `setImmediate` without breaking line order or byte offsets.
   */
  public async readIncrementalChunk(
    sessionId: string,
    filePath: string,
    isNewSession: boolean = false,
    isFileUpgrade: boolean = false,
    isCatchUp: boolean = false
  ): Promise<TailerLineBatch | null> {
    if (this.readingFiles.has(filePath)) {
      this.pendingReads.set(filePath, { sessionId, isCatchUp });
      return null;
    }

    this.readingFiles.add(filePath);
    try {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        return null;
      }

      this.knownFileStats.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size });

      let state = this.fileOffsets.get(filePath);
      let isResetOrRotated = false;

      if (!state) {
        state = {
          lastByteOffset: 0,
          remainderBuffer: Buffer.alloc(0),
        };
        this.fileOffsets.set(filePath, state);
      } else if (stat.size < state.lastByteOffset) {
        state.lastByteOffset = 0;
        state.remainderBuffer = Buffer.alloc(0);
        isResetOrRotated = true;
      }

      const targetSize = stat.size;
      if (targetSize - state.lastByteOffset <= 0) {
        return null;
      }

      let pendingNewSession = isNewSession;
      let pendingFileUpgrade = isFileUpgrade;
      let pendingResetOrRotated = isResetOrRotated;
      let pendingBatchStartOffset: number | null = null;
      let lastEmittedBatch: TailerLineBatch | null = null;

      const fileHandle = await fs.promises.open(filePath, 'r');
      try {
        while (!this.disposed && state.lastByteOffset < targetSize) {
          const startOffset = state.lastByteOffset;
          const totalBytesRemaining = targetSize - startOffset;
          if (totalBytesRemaining <= 0) {
            break;
          }

          if (pendingBatchStartOffset === null) {
            pendingBatchStartOffset = startOffset;
          }

          const bytesToRead = Math.min(totalBytesRemaining, this.maxReadChunkBytes);
          let chunk = Buffer.allocUnsafe(bytesToRead);
          const { bytesRead } = await fileHandle.read(chunk, 0, bytesToRead, startOffset);
          if (bytesRead <= 0) {
            break;
          }
          if (bytesRead < bytesToRead) {
            chunk = chunk.subarray(0, bytesRead);
          }
          state.lastByteOffset = startOffset + bytesRead;

          const combined =
            state.remainderBuffer.length > 0
              ? Buffer.concat([state.remainderBuffer, chunk])
              : chunk;

          const lines: string[] = [];
          let lineStart = 0;

          for (let i = 0; i < combined.length; i++) {
            if (combined[i] === 0x0a) {
              let lineEnd = i;
              if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) {
                lineEnd--;
              }
              const lineStr = combined.subarray(lineStart, lineEnd).toString('utf8').trim();
              if (lineStr.length > 0) {
                lines.push(lineStr);
              }
              lineStart = i + 1;
            }
          }

          if (lineStart < combined.length) {
            state.remainderBuffer = Buffer.from(combined.subarray(lineStart));
          } else {
            state.remainderBuffer = Buffer.alloc(0);
          }

          if (lines.length > 0) {
            const batch: TailerLineBatch = {
              sessionId,
              filePath,
              lines,
              isNewSession: pendingNewSession,
              isResetOrRotated: pendingResetOrRotated,
              isFileUpgrade: pendingFileUpgrade,
              isCatchUp,
              fileMtimeMs: stat.mtimeMs,
              byteOffsetStart: pendingBatchStartOffset,
              byteOffsetEnd: state.lastByteOffset,
            };
            pendingNewSession = false;
            pendingFileUpgrade = false;
            pendingResetOrRotated = false;
            pendingBatchStartOffset = null;
            lastEmittedBatch = batch;
            this.emit('lines', batch);
          }

          if (state.lastByteOffset < targetSize && !this.disposed) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
      } finally {
        await fileHandle.close();
      }

      return lastEmittedBatch;
    } finally {
      this.readingFiles.delete(filePath);
      const pending = this.pendingReads.get(filePath);
      if (pending) {
        this.pendingReads.delete(filePath);
      }
      if (pending && !this.disposed) {
        setImmediate(() => {
          if (!this.disposed) {
            void this.readIncrementalChunk(
              pending.sessionId,
              filePath,
              false,
              false,
              pending.isCatchUp
            );
          }
        });
      }
    }
  }

  public resetOffsets(filePath?: string): void {
    if (filePath) {
      this.fileOffsets.delete(filePath);
    } else {
      this.fileOffsets.clear();
    }
  }
}
