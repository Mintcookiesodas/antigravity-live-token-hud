import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import { IncrementalLogTailer, TailerLineBatch } from './telemetry/IncrementalLogTailer';
import { MultiSessionTracker } from './telemetry/MultiSessionTracker';
import {
  CompactionCeilingStore,
  ContextSaturationGuard,
} from './telemetry/ContextSaturationGuard';
import { LocalQuotaClient } from './telemetry/LocalQuotaClient';
import {
  detectRemoteEnvironment,
  ExtensionApiServerHint,
  isMismatchedPlatformPath,
  LocalAntigravityServerClient,
  resolveAntigravityDataDir,
} from './telemetry/LocalAntigravityServer';
import {
  ProjectStatsCacheMap,
  ProjectStatsScanner,
} from './telemetry/ProjectStatsScanner';
import { ProjectScanScheduler } from './telemetry/ProjectScanScheduler';
import {
  ContextThresholdMode,
  HudConfigOptions,
  HudTelemetrySnapshot,
  ProjectStatsMetric,
  ProjectStatsPeriod,
  RecentConversationOption,
  RemoteEnvironmentInfo,
} from './telemetry/types';
import { StatusBarHud } from './ui/StatusBarHud';
import { ThoughtTokenStreamProvider } from './ui/ThoughtTokenStreamProvider';
import { runGenerateCliStatuslineCommand } from './ui/CliStatuslineGenerator';

const GLOBAL_STATE_COMPACTION_KEY = 'antigravityHud.observedCompactionCeilings.v1';
const GLOBAL_STATE_PROJECT_CACHE_KEY = 'antigravityHud.projectStatsCache.v2';
const WORKSPACE_STATE_ROOT_SESSION_KEY = 'antigravityHud.lastRootSessionId.v1';
const WORKSPACE_STATE_PINNED_KEY = 'antigravityHud.isRootPinned.v1';

function readHudConfig(logger?: (msg: string) => void): HudConfigOptions {
  const cfg = vscode.workspace.getConfiguration('antigravityHud');
  const rawDirSetting = cfg.get<string>('antigravityDataDir', '').trim();
  const rawAgySetting = cfg.get<string>('agyCliPath', '').trim();

  let effectiveRawDir = rawDirSetting;
  if (rawDirSetting && isMismatchedPlatformPath(rawDirSetting)) {
    logger?.(
      `[Config] Ignoring antigravityDataDir "${rawDirSetting}" (OS mismatch on ${process.platform}); falling back to local default.`
    );
    effectiveRawDir = '';
  }

  let effectiveAgyCliPath = rawAgySetting;
  if (rawAgySetting && isMismatchedPlatformPath(rawAgySetting)) {
    logger?.(
      `[Config] Ignoring agyCliPath "${rawAgySetting}" (OS mismatch on ${process.platform}); falling back to auto-discovery.`
    );
    effectiveAgyCliPath = '';
  }

  const resolvedDir = resolveAntigravityDataDir(effectiveRawDir);

  return {
    tokenCalibrationFactor: cfg.get<number>('tokenCalibrationFactor', 1.0),
    systemPromptBaselineTokens: cfg.get<number>('systemPromptBaselineTokens', 4000),
    contextThresholdMode: cfg.get<ContextThresholdMode>('contextThresholdMode', 'auto'),
    contextWarningThresholdTokens: cfg.get<number>('contextWarningThresholdTokens', 250_000),
    contextDangerThresholdTokens: cfg.get<number>('contextDangerThresholdTokens', 380_000),
    turnCountWarningThreshold: cfg.get<number>('turnCountWarningThreshold', 30),
    quotaPollIntervalSeconds: cfg.get<number>('quotaPollIntervalSeconds', 300),
    agyCliPath: effectiveAgyCliPath,
    lockToCurrentProject: cfg.get<boolean>('lockToCurrentProject', false),
    enableSaturationNotifications: cfg.get<boolean>('enableSaturationNotifications', true),
    antigravityDataDir: resolvedDir,
  };
}

function getCurrentRemoteEnvironment(): RemoteEnvironmentInfo {
  const wsAuthority = vscode.workspace.workspaceFolders?.[0]?.uri.authority ?? '';
  return detectRemoteEnvironment({
    remoteName: vscode.env.remoteName,
    workspaceAuthority: wsAuthority,
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
  });
}

function readAntigravityExtensionApiHint(): ExtensionApiServerHint | null {
  try {
    const ext = vscode.extensions.getExtension('google.google-antigravity');
    const exp = ext?.exports as Record<string, unknown> | undefined;
    if (!exp || typeof exp !== 'object') {
      return null;
    }
    const csrfToken =
      typeof exp.csrfToken === 'string'
        ? exp.csrfToken
        : typeof exp.csrf_token === 'string'
        ? exp.csrf_token
        : undefined;
    const port = typeof exp.port === 'number' ? exp.port : undefined;
    const httpPort = typeof exp.httpPort === 'number' ? exp.httpPort : undefined;
    const localHttpPort = typeof exp.localHttpPort === 'number' ? exp.localHttpPort : undefined;
    const httpsPort = typeof exp.httpsPort === 'number' ? exp.httpsPort : undefined;
    if (csrfToken && (port || httpPort || localHttpPort || httpsPort)) {
      return { csrfToken, port, httpPort, localHttpPort, httpsPort };
    }
  } catch {
    // Extension not installed or exports unavailable
  }
  return null;
}

function getOpenWorkspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('Antigravity Token HUD');
  const log = (msg: string): void => {
    outputChannel.appendLine(`[${new Date().toISOString()}] ${msg}`);
  };

  let config = readHudConfig(log);
  const initialWindowFocused = vscode.window.state.focused;
  const initialRemoteEnv = getCurrentRemoteEnvironment();
  log(
    `Activating Antigravity Token HUD v2.3.5 (env=${
      initialRemoteEnv.isRemote ? initialRemoteEnv.hostLabel : 'local'
    }, platform=${initialRemoteEnv.platform}/${initialRemoteEnv.arch}, dataDir=${
      config.antigravityDataDir
    }, mode=${config.contextThresholdMode}, focused=${initialWindowFocused})`
  );

  let projectPeriod: ProjectStatsPeriod = 'all';
  let projectMetric: ProjectStatsMetric = 'effective';
  let lockToCurrentProject: boolean = config.lockToCurrentProject;
  let isScanningProjects: boolean = false;

  const localServer = new LocalAntigravityServerClient({
    antigravityDataDir: config.antigravityDataDir,
    getExtensionApiHint: readAntigravityExtensionApiHint,
    logger: log,
  });

  const savedCeilings = context.globalState.get<CompactionCeilingStore>(
    GLOBAL_STATE_COMPACTION_KEY,
    {}
  );
  const saturationGuard = new ContextSaturationGuard(
    {
      mode: config.contextThresholdMode,
      warningThresholdTokens: config.contextWarningThresholdTokens,
      dangerThresholdTokens: config.contextDangerThresholdTokens,
      turnWarningThreshold: config.turnCountWarningThreshold,
    },
    {
      initialObservedCeilings: savedCeilings,
      persistCeilings: (store) => {
        void context.globalState.update(GLOBAL_STATE_COMPACTION_KEY, store);
      },
    }
  );

  const tracker = new MultiSessionTracker({
    tokenCalibrationFactor: config.tokenCalibrationFactor,
    systemPromptBaselineTokens: config.systemPromptBaselineTokens,
    antigravityRootDir: config.antigravityDataDir,
  });
  tracker.setProjectLock(lockToCurrentProject, getOpenWorkspaceFolderPaths());

  const savedWindowRootId = context.workspaceState.get<string>(
    WORKSPACE_STATE_ROOT_SESSION_KEY,
    ''
  );
  const savedWindowPinned = context.workspaceState.get<boolean>(
    WORKSPACE_STATE_PINNED_KEY,
    false
  );
  if (savedWindowRootId) {
    tracker.setRestoredRootSessionId(savedWindowRootId, savedWindowPinned);
    log(
      `[Startup] Restoring last window conversation: ${savedWindowRootId.slice(0, 8)} (pinned=${savedWindowPinned})`
    );
  }

  let lastLoggedRootSignature = '';
  let lastPersistedRootId = savedWindowRootId;

  const tailer = new IncrementalLogTailer({
    antigravityRootDir: config.antigravityDataDir,
    debounceMs: 100,
    sessionScanIntervalMs: 800,
    unfocusedScanIntervalMs: 20_000,
    maxIdleFocusedScanIntervalMs: 10_000,
    initialWindowFocused,
  });

  const projectScanner = new ProjectStatsScanner({
    antigravityDataDir: config.antigravityDataDir,
    loadCache: () =>
      context.globalState.get<ProjectStatsCacheMap>(GLOBAL_STATE_PROJECT_CACHE_KEY, {}),
    saveCache: (cache) => {
      void context.globalState.update(GLOBAL_STATE_PROJECT_CACHE_KEY, cache);
    },
    logger: log,
  });

  const statusBarHud = new StatusBarHud();

  const quotaClient = new LocalQuotaClient({
    pollIntervalSeconds: config.quotaPollIntervalSeconds,
    agyCliPath: config.agyCliPath,
    localServerClient: localServer,
    logger: log,
    onUpdate: () => {
      broadcastSnapshot();
    },
  });

  const streamProvider = new ThoughtTokenStreamProvider(context.extensionUri, {
    onSelectAgentSession: (sessionId) => {
      tracker.setFocusedSessionId(sessionId);
      broadcastSnapshot();
    },
    onSelectConversation: async (sessionId) => {
      if (!sessionId) {
        return;
      }
      if (!tracker.getSessionEntry(sessionId)) {
        await tailer.attachSessionById(sessionId);
      }
      await tracker.whenSessionIdle(sessionId);
      tracker.selectConversation(sessionId, true);
      const nextRoot = tracker.getRootSessionId();
      if (nextRoot) {
        lastPersistedRootId = nextRoot;
        void context.workspaceState.update(WORKSPACE_STATE_ROOT_SESSION_KEY, nextRoot);
        void context.workspaceState.update(WORKSPACE_STATE_PINNED_KEY, true);
      }
      broadcastSnapshot(true);
    },
    onToggleConversationPin: () => {
      const nextPinned = !tracker.isRootConversationPinned();
      tracker.setConversationPinned(nextPinned);
      void context.workspaceState.update(WORKSPACE_STATE_PINNED_KEY, nextPinned);
      log(`[Tracker] Conversation pin toggled -> ${nextPinned ? 'PINNED' : 'AUTO'}`);
      broadcastSnapshot(true);
    },
    onReturnToRoot: () => {
      tracker.returnToRoot();
      broadcastSnapshot();
    },
    onProjectStatsFilterChange: (opts) => {
      if (opts.period) {
        projectPeriod = opts.period;
      }
      if (opts.metric) {
        projectMetric = opts.metric;
      }
      if (typeof opts.lockToCurrentProject === 'boolean') {
        lockToCurrentProject = opts.lockToCurrentProject;
        tracker.setProjectLock(lockToCurrentProject, getOpenWorkspaceFolderPaths());
      }
      if (opts.forceRescan) {
        void projectScanScheduler.triggerManualScan(true);
      } else {
        broadcastSnapshot();
      }
    },
  });

  function buildCurrentSnapshot(isCatchUpBatch: boolean = false): HudTelemetrySnapshot {
    const quotaSnap = quotaClient.getLastSnapshot();
    const modelsCatalog =
      quotaSnap.modelsCatalog.length > 0
        ? quotaSnap.modelsCatalog
        : localServer.getCachedModels();

    const { rollup, focusedSaturation, rootSaturation, totalCumulativeAcrossTree } =
      tracker.buildMultiAgentRollup(saturationGuard, modelsCatalog);

    const focusedEntry = tracker.getSessionEntry(rollup.focusedSessionId);
    const pState = focusedEntry?.parser.getState();

    // Update active model for quota primary group selection (using Root's model when available)
    const rootEntry = tracker.getSessionEntry(rollup.rootSessionId);
    const rootModelId = rootEntry?.parser.getState().modelId || pState?.modelId || '';
    if (rootModelId) {
      quotaClient.setActiveModelId(rootModelId);
    }

    // Notifications fire strictly on Root session transitions, suppressed during initial catch-up
    if (
      config.enableSaturationNotifications &&
      rollup.rootSessionId &&
      saturationGuard.shouldNotifyTransition(
        rollup.rootSessionId,
        rootSaturation,
        isCatchUpBatch
      )
    ) {
      const msg = rootSaturation.reasons[0] ?? '컨텍스트 포화 임계치에 도달했습니다.';
      if (rootSaturation.level === 'danger') {
        void vscode.window.showWarningMessage(`🔴 [Antigravity Token HUD] ${msg}`);
      } else if (rootSaturation.level === 'warning') {
        void vscode.window.showInformationMessage(`🟡 [Antigravity Token HUD] ${msg}`);
      }
    }

    const projectStats = projectScanner.buildSnapshot({
      period: projectPeriod,
      metric: projectMetric,
      lockToCurrentProject,
      openWorkspaceFolders: getOpenWorkspaceFolderPaths(),
      conversationMeta: localServer.getCachedConversationMeta(),
      loading: isScanningProjects,
    });

    const activeRootTitle = rollup.rootSessionId
      ? tracker.getSessionDisplayTitle(rollup.rootSessionId)
      : '';
    const rootSource = tracker.getRootSelectionSource();

    if (rollup.rootSessionId && rollup.rootSessionId !== lastPersistedRootId) {
      lastPersistedRootId = rollup.rootSessionId;
      void context.workspaceState.update(WORKSPACE_STATE_ROOT_SESSION_KEY, rollup.rootSessionId);
    }

    const rootSig = `${rollup.rootSessionId}|${rootSource}|${rootSaturation.level}`;
    if (rollup.rootSessionId && rootSig !== lastLoggedRootSignature) {
      lastLoggedRootSignature = rootSig;
      log(
        `[Tracker] Active Root -> ${rollup.rootSessionId.slice(0, 8)} ("${activeRootTitle}", ctx=${rootSaturation.activeContextTokens}, level=${rootSaturation.level}, source=${rootSource})`
      );
    }

    // Build deduplicated recent Root conversation list for 1-click switching in Context Health Card
    const recentById = new Map<string, RecentConversationOption & { sortMs: number }>();
    for (const sid of tracker.getAllTrackedSessionIds()) {
      const ent = tracker.getSessionEntry(sid);
      if (!ent || ent.parentSessionId) {
        continue;
      }
      const st = ent.parser.getState();
      const sortMs = Date.parse(st.lastUpdatedIso) || ent.lastActivityMs || 0;
      recentById.set(sid, {
        sessionId: sid,
        title: tracker.getSessionDisplayTitle(sid),
        activeContextTokens: st.activeContextTokens,
        effectiveTokens: st.effectiveTokens,
        isRunning: st.isAgentRunning,
        isCurrentRoot: sid === rollup.rootSessionId,
        lastUpdatedIso: st.lastUpdatedIso,
        sortMs,
      });
    }
    for (const proj of projectStats.projects) {
      for (const convo of proj.recentConversations) {
        if (convo.isSubagent) {
          continue;
        }
        const existing = recentById.get(convo.sessionId);
        if (existing) {
          if (!existing.projectName) {
            existing.projectName = proj.projectName;
          }
          if ((!existing.title || existing.title.startsWith('대화 ')) && convo.title) {
            existing.title = convo.title;
          }
        } else {
          recentById.set(convo.sessionId, {
            sessionId: convo.sessionId,
            title: convo.title || `대화 ${convo.sessionId.slice(0, 8)}`,
            projectName: proj.projectName,
            effectiveTokens: convo.effectiveTokens,
            isRunning: false,
            isCurrentRoot: convo.sessionId === rollup.rootSessionId,
            lastUpdatedIso: convo.lastUpdatedIso,
            sortMs: convo.mtimeMs || Date.parse(convo.lastUpdatedIso) || 0,
          });
        }
      }
    }
    const recentConversations: RecentConversationOption[] = Array.from(recentById.values())
      .sort((a, b) => {
        if (a.isCurrentRoot !== b.isCurrentRoot) {
          return a.isCurrentRoot ? -1 : 1;
        }
        return b.sortMs - a.sortMs;
      })
      .slice(0, 12)
      .map(({ sortMs: _s, ...opt }) => opt);

    return {
      sessionId: pState?.sessionId ?? '',
      rootSessionId: rollup.rootSessionId,
      focusedSessionId: rollup.focusedSessionId,
      remoteContext: getCurrentRemoteEnvironment(),
      activeConversationTitle: activeRootTitle || undefined,
      activeConversationSource: rootSource,
      isConversationPinned: tracker.isRootConversationPinned(),
      recentConversations,
      transcriptFilePath: focusedEntry?.filePath ?? tailer.getCurrentFilePath(),
      isAgentRunning: pState?.isAgentRunning ?? false,
      modelId: pState?.modelId ?? '',
      modelDisplayName: focusedSaturation.modelDisplayName,
      turnCount: pState?.turnCount ?? 0,
      plannerStepCount: pState?.plannerStepCount ?? 0,
      stepDeltaTokens: pState?.stepDeltaTokens ?? 0,
      lastTurnDeltaTokens: pState?.lastTurnDeltaTokens ?? 0,
      activeContextTokens: pState?.activeContextTokens ?? config.systemPromptBaselineTokens,
      sessionCumulativeTokens: totalCumulativeAcrossTree,
      effectiveTokens: pState?.effectiveTokens ?? 0,
      totalInputTokens: pState?.totalInputTokens ?? 0,
      totalOutputTokens: pState?.totalOutputTokens ?? 0,
      totalCacheReadTokens: pState?.totalCacheReadTokens ?? 0,
      serverLastInputTokens: pState?.serverLastInputTokens ?? null,
      serverLastCacheReadTokens: pState?.serverLastCacheReadTokens ?? null,
      serverLastOutputTokens: pState?.serverLastOutputTokens ?? null,
      cacheHitRatePct: pState?.cacheHitRatePct ?? null,
      calibrationFactor: config.tokenCalibrationFactor,
      systemPromptBaselineTokens: config.systemPromptBaselineTokens,
      categories: pState?.categories ?? {
        THOUGHT: 0,
        USER_PROMPT: 0,
        TOOL_CALL: 0,
        TOOL_RESULT: 0,
        ASSISTANT_OUTPUT: 0,
        SYSTEM_MESSAGE: 0,
      },
      pbCrossCheck: pState?.pbCrossCheck ?? {
        available: false,
        pbFileSizeBytes: 0,
        extractedUtf8Bytes: 0,
        estimatedPbTokens: 0,
        overheadDiffTokens: 0,
      },
      compactions: pState?.compactions ?? [],
      saturation: focusedSaturation,
      quota: quotaClient.getLastSnapshot(),
      events: pState?.events ?? [],
      activityTimeline: pState?.activityTimeline ?? [],
      topConsumers: pState?.topConsumers ?? [],
      chartPoints: pState?.chartPoints ?? [],
      agentTree: rollup,
      projectStats,
      lastUpdatedIso: new Date().toISOString(),
    };
  }

  function broadcastSnapshot(isCatchUpBatch: boolean = false): void {
    const snapshot = buildCurrentSnapshot(isCatchUpBatch);
    statusBarHud.update(snapshot);
    streamProvider.update(snapshot);
  }

  async function triggerProjectScan(force: boolean = false): Promise<boolean> {
    isScanningProjects = true;
    broadcastSnapshot(true);
    try {
      const meta = await localServer.fetchConversationMetadata(force, {
        bypassCooldown: force,
      });
      if (meta.size > 0) {
        tracker.updateConversationMetadata(meta);
      }
      await projectScanner.scanAllProducts(force);

      // Fallback ONLY when no Root session is active yet (e.g. every chat has been idle > 30m
      // and no prior session was saved for this window): attach the workspace's latest root.
      // Never hijack an already-active or fresher conversation!
      const openWs = getOpenWorkspaceFolderPaths();
      if (!tracker.getRootSessionId() && openWs.length > 0) {
        const ps = projectScanner.buildSnapshot({
          period: 'all',
          metric: projectMetric,
          lockToCurrentProject: true,
          openWorkspaceFolders: openWs,
          conversationMeta: localServer.getCachedConversationMeta(),
          loading: false,
        });
        const wsProj = ps.projects.find((p) => p.isCurrentWorkspace);
        const latestWsRoot =
          wsProj?.recentConversations.find((c) => !c.isSubagent) ??
          wsProj?.recentConversations[0];
        if (latestWsRoot && !tracker.getSessionEntry(latestWsRoot.sessionId)) {
          await tailer.attachSessionById(latestWsRoot.sessionId);
          await tracker.whenSessionIdle(latestWsRoot.sessionId);
        }
      }
      return true;
    } catch (err) {
      log(`[ProjectStats] Scan failed: ${String(err)}`);
      return false;
    } finally {
      isScanningProjects = false;
      broadcastSnapshot(true);
    }
  }

  tailer.on('lines', (batch: TailerLineBatch) => {
    void tracker
      .ingestBatchAsync({
        sessionId: batch.sessionId,
        filePath: batch.filePath,
        lines: batch.lines,
        isNewSession: batch.isNewSession,
        isResetOrRotated: batch.isResetOrRotated,
        isFileUpgrade: batch.isFileUpgrade,
        isCatchUp: batch.isCatchUp,
        fileMtimeMs: batch.fileMtimeMs,
        saturationGuard,
        onChunkProgress: () => {
          // Suppress saturation notifications while mid-batch (historical pre-compaction slices)
          broadcastSnapshot(true);
        },
      })
      .then((ingestRes) => {
        if (ingestRes.missingParentSessionId) {
          void tailer.attachSessionById(ingestRes.missingParentSessionId);
        }
        if (batch.isNewSession) {
          void tracker.tryLoadSwarmMembers(batch.sessionId, config.antigravityDataDir);
          // Refresh metadata only when parent is unknown; LocalAntigravityServerClient deduplicates
          // concurrent calls, enforces a minimum cooldown even on force=true, and remembers
          // sessions that have no parent so repeated lookups never happen.
          if (!ingestRes.entry.parentSessionId) {
            void localServer
              .fetchConversationMetadata(true, { reasonSessionId: batch.sessionId })
              .then((meta) => {
                if (meta.size > 0) {
                  tracker.updateConversationMetadata(meta);
                  broadcastSnapshot(true);
                }
              });
          }
        }
        broadcastSnapshot(Boolean(batch.isCatchUp));
      })
      .catch((err) => {
        log(`[Tailer] Failed to ingest batch for ${batch.sessionId.slice(0, 8)}: ${String(err)}`);
      });
  });

  // Periodic background project stats refresh (strictly paused while window is unfocused;
  // debounced single refresh on refocus gated by last successful scan timestamp).
  const projectScanScheduler = new ProjectScanScheduler({
    intervalMs: 90_000,
    focusDebounceMs: 1_500,
    minRefocusRefreshMs: 30_000,
    initialFocused: initialWindowFocused,
    onScan: triggerProjectScan,
  });

  context.subscriptions.push(
    outputChannel,
    vscode.window.registerWebviewViewProvider(
      ThoughtTokenStreamProvider.viewType,
      streamProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
      }
    ),
    statusBarHud,
    vscode.window.onDidChangeWindowState((windowState) => {
      quotaClient.setWindowFocused(windowState.focused);
      tailer.setWindowFocused(windowState.focused);
      projectScanScheduler.setWindowFocused(windowState.focused);
      if (windowState.focused) {
        void tracker.whenAllIngestsIdle().then(() => broadcastSnapshot(true));
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      tracker.setProjectLock(lockToCurrentProject, getOpenWorkspaceFolderPaths());
      broadcastSnapshot(true);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravityHud')) {
        config = readHudConfig(log);
        lockToCurrentProject = config.lockToCurrentProject;
        tracker.updateConfig({
          tokenCalibrationFactor: config.tokenCalibrationFactor,
          systemPromptBaselineTokens: config.systemPromptBaselineTokens,
          antigravityRootDir: config.antigravityDataDir,
        });
        tracker.setProjectLock(lockToCurrentProject, getOpenWorkspaceFolderPaths());
        saturationGuard.updateConfig({
          mode: config.contextThresholdMode,
          warningThresholdTokens: config.contextWarningThresholdTokens,
          dangerThresholdTokens: config.contextDangerThresholdTokens,
          turnWarningThreshold: config.turnCountWarningThreshold,
        });
        localServer.setAntigravityDataDir(config.antigravityDataDir);
        projectScanner.setAntigravityDataDir(config.antigravityDataDir);
        tailer.setAntigravityRootDir(config.antigravityDataDir);
        quotaClient.setPollIntervalSeconds(config.quotaPollIntervalSeconds);
        quotaClient.setAgyCliPath(config.agyCliPath);
        broadcastSnapshot(true);
      }
    }),
    vscode.commands.registerCommand('antigravityHud.openStreamView', async () => {
      await vscode.commands.executeCommand('antigravityHud.streamView.focus');
      broadcastSnapshot(true);
    }),
    vscode.commands.registerCommand('antigravityHud.resetSessionTokens', () => {
      tracker.resetSessionCumulativeTokens();
      broadcastSnapshot(true);
      void vscode.window.showInformationMessage(
        'Antigravity Token HUD: 누적 세션 토큰이 리셋되었습니다.'
      );
    }),
    vscode.commands.registerCommand('antigravityHud.refreshQuota', async () => {
      log('[Command] Manual quota refresh requested');
      localServer.invalidateCache();
      await quotaClient.pollOnce(true);
      broadcastSnapshot(true);
    }),
    vscode.commands.registerCommand('antigravityHud.generateCliStatusline', async () => {
      await runGenerateCliStatuslineCommand();
    }),
    vscode.commands.registerCommand('antigravityHud.openDiagnosticsLog', () => {
      outputChannel.show(true);
    }),
    vscode.commands.registerCommand(
      'antigravityHud.exportTelemetry',
      async (requestedFormat?: string) => {
        const snapshot = buildCurrentSnapshot(true);
        let format: 'json' | 'csv';
        if (requestedFormat === 'csv' || requestedFormat === 'json') {
          format = requestedFormat;
        } else {
          const picked = await vscode.window.showQuickPick(['json', 'csv'], {
            placeHolder: '내보낼 포맷을 선택하세요 (Select export format)',
          });
          // Properly abort on Escape/cancel instead of falling back to JSON!
          if (!picked) {
            return;
          }
          format = picked as 'json' | 'csv';
        }

        const fullEvents = tracker.getAllEventsForExport(snapshot.focusedSessionId);
        const defaultFileName = `antigravity-telemetry-${
          snapshot.sessionId ? snapshot.sessionId.slice(0, 8) : 'session'
        }.${format}`;
        const firstWorkspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        const defaultUri = firstWorkspaceUri
          ? vscode.Uri.joinPath(firstWorkspaceUri, defaultFileName)
          : vscode.Uri.file(path.join(os.homedir(), defaultFileName));
        const saveUri = await vscode.window.showSaveDialog({
          defaultUri,
          filters: format === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
        });

        if (!saveUri) {
          return;
        }

        if (format === 'csv') {
          const header =
            'stepIndex,subStepIndex,category,title,status,stepDeltaTokens,cumulativeContextTokensAfterStep,severity,isServerSynced,model,durationMs,exitCode,timestamp\n';
          const rows = fullEvents
            .map((ev) => {
              const safeTitle = `"${ev.title.replace(/"/g, '""')}"`;
              return `${ev.stepIndex},${ev.subStepIndex},${ev.category},${safeTitle},${ev.status},${ev.stepDeltaTokens},${ev.cumulativeContextTokensAfterStep},${ev.severity},${ev.isServerSynced},${ev.model ?? ''},${ev.durationMs ?? ''},${ev.exitCode ?? ''},${ev.timestamp}`;
            })
            .join('\n');
          await vscode.workspace.fs.writeFile(saveUri, Buffer.from(header + rows, 'utf8'));
        } else {
          const fullExportPayload = {
            ...snapshot,
            events: fullEvents,
            exportedEventCount: fullEvents.length,
          };
          await vscode.workspace.fs.writeFile(
            saveUri,
            Buffer.from(JSON.stringify(fullExportPayload, null, 2), 'utf8')
          );
        }

        const displayTarget = saveUri.scheme === 'file' ? saveUri.fsPath : saveUri.toString(true);
        void vscode.window.showInformationMessage(
          `텔레메트리 전체 내보내기 완료 (${fullEvents.length}건): ${displayTarget}`
        );
      }
    ),
    {
      dispose: () => {
        projectScanScheduler.stop();
        tailer.stop();
        quotaClient.stop();
      },
    }
  );

  broadcastSnapshot(true);
  void (async () => {
    if (savedWindowRootId) {
      await tailer.attachSessionById(savedWindowRootId);
      await tracker.whenSessionIdle(savedWindowRootId);
    }
    await tailer.start();
  })();
  quotaClient.setWindowFocused(initialWindowFocused);
  quotaClient.start();
  projectScanScheduler.start(true);
}

export function deactivate(): void {
  // Disposables registered in context.subscriptions clean up timers, tailer, quotaClient, and outputChannel
}
