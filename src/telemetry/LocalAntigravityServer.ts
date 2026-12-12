import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import * as https from 'https';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { QuotaModelCatalogEntry, RemoteEnvironmentInfo } from './types';

const execFileAsync = promisify(execFile);

export interface DiscoveredLanguageServer {
  pid?: number;
  csrfToken: string;
  extensionServerPort?: number;
  extensionServerCsrfToken?: string;
  appDataDir?: string;
  candidatePorts: number[];
  source: 'extension-api' | 'daemon-file' | 'env' | 'process-scan';
  daemonFilePath?: string;
  daemonFileMtimeMs?: number;
  daemonFileSize?: number;
}

export interface ExtensionApiServerHint {
  csrfToken?: string;
  port?: number;
  httpPort?: number;
  localHttpPort?: number;
  httpsPort?: number;
}

export interface LocalConversationMeta {
  conversationId: string;
  parentConversationId?: string;
  rootConversationId?: string;
  projectId?: string;
  workspacePath?: string;
  title?: string;
  roleName?: string;
}

export interface LocalServerLogger {
  (message: string): void;
}

/**
 * Expands a leading `~` (`~`, `~/...`, `~\...`) to `os.homedir()`.
 */
export function expandHomeTilde(rawPath: string, homeDir: string = os.homedir()): string {
  const clean = (rawPath ?? '').trim();
  if (!clean) {
    return '';
  }
  if (clean === '~') {
    return homeDir;
  }
  if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    return path.join(homeDir, clean.slice(2));
  }
  return clean;
}

/**
 * Detects an obvious cross-OS path mismatch (e.g. Windows `C:\...` path leaked into a Linux Remote-SSH host,
 * or Linux `/home/...` path leaked into a Windows host) so config loaders can fall back safely.
 */
export function isMismatchedPlatformPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const clean = (rawPath ?? '').trim();
  if (!clean) {
    return false;
  }
  if (platform !== 'win32') {
    return /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith('\\\\');
  }
  return /^\/(?:home|Users|root|opt|usr|var|etc|srv|mnt)\b/i.test(clean);
}

/**
 * Resolves structured remote/local environment metadata for UI badges and diagnostics.
 * Pure helper (no vscode runtime dependency) for deterministic unit testing.
 */
export function detectRemoteEnvironment(options: {
  remoteName?: string;
  workspaceAuthority?: string;
  hostname?: string;
  platform?: NodeJS.Platform;
  arch?: string;
} = {}): RemoteEnvironmentInfo {
  const remoteName = (options.remoteName ?? '').trim();
  const isRemote = remoteName.length > 0;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  let shortHost = '';
  const authority = (options.workspaceAuthority ?? '').trim();
  if (authority) {
    const plusIdx = authority.indexOf('+');
    const rawHost = plusIdx >= 0 ? authority.slice(plusIdx + 1) : authority;
    try {
      shortHost = decodeURIComponent(rawHost).trim();
    } catch {
      shortHost = rawHost.trim();
    }
  }
  if (!shortHost && isRemote) {
    shortHost = (options.hostname ?? os.hostname() ?? '').trim();
  }

  let hostLabel = '';
  if (isRemote) {
    const lowerRemote = remoteName.toLowerCase();
    if (lowerRemote === 'ssh-remote') {
      hostLabel = shortHost ? `SSH: ${shortHost}` : 'SSH';
    } else if (lowerRemote === 'wsl') {
      hostLabel = shortHost ? `WSL: ${shortHost}` : 'WSL';
    } else if (lowerRemote.includes('container')) {
      hostLabel = shortHost ? `Container: ${shortHost}` : 'Container';
    } else if (lowerRemote === 'tunnel') {
      hostLabel = shortHost ? `Tunnel: ${shortHost}` : 'Tunnel';
    } else {
      hostLabel = shortHost ? `${remoteName}: ${shortHost}` : remoteName;
    }
  }

  return {
    isRemote,
    remoteName,
    hostLabel,
    shortHost: isRemote ? shortHost : '',
    platform,
    arch,
  };
}

/**
 * Resolves the Antigravity data directory respecting custom settings,
 * `ANTIGRAVITY_APP_DATA_DIR`, and the `~/.gemini/antigravity` default.
 * Supports leading `~/` expansion across Windows, Linux, and macOS.
 */
export function resolveAntigravityDataDir(customDir?: string): string {
  const cleanCustom = expandHomeTilde(customDir ?? '');
  if (cleanCustom.length > 0) {
    return cleanCustom;
  }
  const envDir = expandHomeTilde(process.env.ANTIGRAVITY_APP_DATA_DIR ?? '');
  if (envDir.length > 0) {
    return envDir;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

/**
 * Extracts CLI flags (`--csrf_token`, `--extension_server_port`, `--hub-port`, `--extension_server_csrf_token`, `--app_data_dir`)
 * from a `language_server` or `agy --hub` command line string.
 */
export function parseLanguageServerCommandLine(
  pid: number,
  commandLine: string
): Omit<DiscoveredLanguageServer, 'candidatePorts' | 'source'> | null {
  const isBackendProc =
    /language_server/i.test(commandLine) ||
    (/\bagy(?:\.exe)?\b/i.test(commandLine) && /--hub\b/i.test(commandLine));
  if (!commandLine || !isBackendProc) {
    return null;
  }

  const extractFlag = (flagName: string): string | undefined => {
    const regex = new RegExp(`--${flagName}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s"']+))`, 'i');
    const match = regex.exec(commandLine);
    if (!match) {
      return undefined;
    }
    return match[1] ?? match[2] ?? match[3];
  };

  const csrfToken = extractFlag('csrf_token') ?? extractFlag('extension_server_csrf_token') ?? '';
  if (!csrfToken) {
    return null;
  }

  const extPortStr =
    extractFlag('extension_server_port') ?? extractFlag('hub-port') ?? extractFlag('hub_port');
  const extPort = extPortStr ? parseInt(extPortStr, 10) : undefined;

  return {
    pid,
    csrfToken,
    extensionServerPort: extPort && !Number.isNaN(extPort) ? extPort : undefined,
    extensionServerCsrfToken: extractFlag('extension_server_csrf_token'),
    appDataDir: extractFlag('app_data_dir'),
  };
}

/**
 * Parses daemon discovery JSON (`hub_*.json`, `ls_*.json`) written by local Antigravity servers.
 */
export function parseDaemonMetadataJson(rawJson: unknown): DiscoveredLanguageServer | null {
  if (!rawJson || typeof rawJson !== 'object') {
    return null;
  }
  const obj = rawJson as Record<string, unknown>;
  const csrfToken =
    typeof obj.csrfToken === 'string'
      ? obj.csrfToken.trim()
      : typeof obj.csrf_token === 'string'
      ? obj.csrf_token.trim()
      : typeof obj.token === 'string'
      ? obj.token.trim()
      : '';

  const candidatePorts: number[] = [];
  const portFields = [
    obj.httpPort,
    obj.localHttpPort,
    obj.httpsPort,
    obj.port,
    obj.http_port,
    obj.local_http_port,
    obj.https_port,
  ];
  for (const val of portFields) {
    const num = typeof val === 'number' ? val : typeof val === 'string' ? parseInt(val, 10) : NaN;
    if (Number.isInteger(num) && num > 0 && num <= 65535 && !candidatePorts.includes(num)) {
      candidatePorts.push(num);
    }
  }

  if (!csrfToken || candidatePorts.length === 0) {
    return null;
  }

  const pid =
    typeof obj.pid === 'number' && Number.isInteger(obj.pid) && obj.pid > 0 ? obj.pid : undefined;

  return {
    pid,
    csrfToken,
    candidatePorts,
    source: 'daemon-file',
  };
}

/**
 * Parses `GetAvailableModels` response (multiple known Antigravity RPC shapes)
 * to extract model IDs, display names, effort variants, and `maxTokens`.
 */
export function parseGetAvailableModelsResponse(rawJson: unknown): QuotaModelCatalogEntry[] {
  if (!rawJson || typeof rawJson !== 'object') {
    return [];
  }
  const root = rawJson as Record<string, unknown>;
  const responseObj =
    root.response && typeof root.response === 'object'
      ? (root.response as Record<string, unknown>)
      : null;
  const userStatus = (root.userStatus ?? root) as Record<string, unknown>;
  const cascadeData = (userStatus.cascadeModelConfigData ?? root.cascadeModelConfigData) as
    | Record<string, unknown>
    | undefined;

  const rawItems: Array<Record<string, unknown>> = [];
  const modelsSource = root.models ?? responseObj?.models;
  if (Array.isArray(modelsSource)) {
    for (const m of modelsSource) {
      if (m && typeof m === 'object') {
        rawItems.push(m as Record<string, unknown>);
      }
    }
  } else if (modelsSource && typeof modelsSource === 'object') {
    for (const [k, v] of Object.entries(modelsSource as Record<string, unknown>)) {
      if (v && typeof v === 'object') {
        rawItems.push({ model: k, ...(v as Record<string, unknown>) });
      }
    }
  }
  if (Array.isArray(cascadeData?.clientModelConfigs)) {
    for (const cfg of cascadeData.clientModelConfigs) {
      if (cfg && typeof cfg === 'object') {
        rawItems.push(cfg as Record<string, unknown>);
      }
    }
  }

  const byId = new Map<string, QuotaModelCatalogEntry>();
  for (const item of rawItems) {
    const modelOrAlias = item.modelOrAlias as Record<string, unknown> | undefined;
    const rawId =
      (typeof modelOrAlias?.model === 'string' && modelOrAlias.model) ||
      (typeof item.model === 'string' && item.model) ||
      (typeof item.modelId === 'string' && item.modelId) ||
      (typeof item.id === 'string' && item.id) ||
      (typeof item.name === 'string' && item.name) ||
      '';
    const cleanId = rawId.trim();
    if (!cleanId) {
      continue;
    }

    const displayName =
      (typeof item.displayName === 'string' && item.displayName.trim()) ||
      (typeof item.display_name === 'string' && item.display_name.trim()) ||
      (typeof item.label === 'string' && item.label.trim()) ||
      cleanId;

    const rawMax =
      item.maxTokens ??
      item.max_tokens ??
      item.maxInputTokens ??
      item.contextWindow ??
      item.context_window ??
      item.contextLength;
    const parsedMax =
      typeof rawMax === 'number'
        ? rawMax
        : typeof rawMax === 'string'
        ? parseInt(rawMax, 10)
        : NaN;
    const maxTokens =
      Number.isFinite(parsedMax) && parsedMax >= 8_192 && parsedMax <= 100_000_000
        ? Math.round(parsedMax)
        : undefined;

    const existing = byId.get(cleanId);
    if (!existing) {
      byId.set(cleanId, {
        modelId: cleanId,
        displayName,
        effortVariants: [],
        maxTokens,
      });
    } else if (maxTokens && !existing.maxTokens) {
      existing.maxTokens = maxTokens;
    }
  }

  return Array.from(byId.values());
}

export function decodeFileUriToPath(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.startsWith('vscode-remote://')) {
    try {
      const rest = trimmed.slice('vscode-remote://'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx >= 0) {
        const decoded = decodeURIComponent(rest.slice(slashIdx));
        if (/^\/+[A-Za-z]:/.test(decoded)) {
          const cleanWin = decoded.replace(/^\/+([A-Za-z]:)/, '$1');
          return process.platform === 'win32' ? cleanWin.replace(/\//g, '\\') : cleanWin;
        }
        return decoded.startsWith('/') ? decoded : `/${decoded}`;
      }
    } catch {
      return trimmed;
    }
  }
  if (trimmed.startsWith('file:///') || trimmed.startsWith('file://localhost/')) {
    try {
      const prefixLen = trimmed.startsWith('file://localhost/')
        ? 'file://localhost/'.length
        : 'file:///'.length;
      const decoded = decodeURIComponent(trimmed.slice(prefixLen));
      if (process.platform === 'win32') {
        const cleanWin = decoded.replace(/^\/+([A-Za-z]:)/, '$1');
        return cleanWin.replace(/\//g, '\\');
      }
      return decoded.startsWith('/') ? decoded : `/${decoded}`;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Parses Linux `ss -tlnp` output to extract TCP listening ports owned by a specific PID.
 */
export function parseSsListeningPortsOutput(stdout: string, pid: number): number[] {
  const ports: number[] = [];
  if (!stdout || !Number.isInteger(pid) || pid <= 0) {
    return ports;
  }
  const pidNeedle = new RegExp(`\\bpid=${pid}\\b`);
  for (const line of stdout.split(/\r?\n/)) {
    if (!pidNeedle.test(line)) {
      continue;
    }
    const cols = line.trim().split(/\s+/);
    // Standard `ss -tlnp` columns: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port Process
    const localAddr = cols[3] ?? '';
    const portMatch = /:(\d+)$/.exec(localAddr);
    if (portMatch) {
      const p = parseInt(portMatch[1], 10);
      if (!Number.isNaN(p) && p > 0 && p <= 65535 && !ports.includes(p)) {
        ports.push(p);
      }
    }
  }
  return ports;
}

/**
 * Extracts conversation/project tree metadata from local Antigravity RPC responses.
 */
export function parseConversationTreeMetadataResponse(
  rawJson: unknown
): Map<string, LocalConversationMeta> {
  const result = new Map<string, LocalConversationMeta>();
  if (!rawJson || typeof rawJson !== 'object') {
    return result;
  }
  const root = rawJson as Record<string, unknown>;
  const summaries = (root.trajectorySummaries ??
    root.trajectories ??
    root.conversations ??
    root.items) as unknown;

  const entries: Array<[string, Record<string, unknown>]> = [];
  if (Array.isArray(summaries)) {
    for (const item of summaries) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const metaObj =
          rec.metadata && typeof rec.metadata === 'object'
            ? (rec.metadata as Record<string, unknown>)
            : null;
        const id = String(
          rec.cascadeId ?? rec.conversationId ?? metaObj?.conversationId ?? rec.id ?? ''
        ).trim();
        if (id) {
          entries.push([id, rec]);
        }
      }
    }
  } else if (summaries && typeof summaries === 'object') {
    for (const [k, v] of Object.entries(summaries as Record<string, unknown>)) {
      if (v && typeof v === 'object') {
        entries.push([k, v as Record<string, unknown>]);
      }
    }
  }

  for (const [id, rec] of entries) {
    const metaObj =
      rec.metadata && typeof rec.metadata === 'object'
        ? (rec.metadata as Record<string, unknown>)
        : {};
    const annObj =
      rec.annotations && typeof rec.annotations === 'object'
        ? (rec.annotations as Record<string, unknown>)
        : {};
    const stateObj =
      rec.state && typeof rec.state === 'object' ? (rec.state as Record<string, unknown>) : {};

    const parentId = String(
      rec.parentConversationId ??
        metaObj.parentConversationId ??
        rec.parentCascadeId ??
        rec.parentId ??
        ''
    ).trim();
    const rootId = String(
      rec.rootConversationId ??
        metaObj.rootConversationId ??
        rec.rootCascadeId ??
        rec.rootId ??
        ''
    ).trim();
    const rawProjectId = String(
      rec.projectId ?? metaObj.projectId ?? rec.workspaceId ?? ''
    ).trim();
    const projectId =
      rawProjectId && rawProjectId.toLowerCase() !== 'outside-of-project' ? rawProjectId : '';
    let workspacePath = String(
      rec.workspacePath ?? metaObj.workspacePath ?? rec.cwd ?? ''
    ).trim();
    if (!workspacePath && Array.isArray(rec.workspaces) && rec.workspaces.length > 0) {
      const firstWs = rec.workspaces[0] as Record<string, unknown> | string;
      if (typeof firstWs === 'string') {
        workspacePath = firstWs;
      } else if (firstWs && typeof firstWs === 'object') {
        workspacePath = String(
          firstWs.workspaceFolderAbsoluteUri ??
            firstWs.folderUri ??
            firstWs.path ??
            firstWs.uri ??
            ''
        ).trim();
      }
    }
    workspacePath = decodeFileUriToPath(workspacePath);
    const title = String(
      annObj.title ?? stateObj.summary ?? rec.summary ?? rec.title ?? ''
    ).trim();
    const roleName = String(
      rec.agentName ?? rec.role ?? rec.subagentType ?? metaObj.roleName ?? ''
    ).trim();

    result.set(id, {
      conversationId: id,
      parentConversationId: parentId || undefined,
      rootConversationId: rootId || undefined,
      projectId: projectId || undefined,
      workspacePath: workspacePath || undefined,
      title: title || undefined,
      roleName: roleName || undefined,
    });
  }

  return result;
}

/**
 * Parses `ReadProjects` response to map `projectId -> folderPath` and `conversationId -> folderPath`.
 */
export function parseReadProjectsResponse(rawJson: unknown): {
  projectPathById: Map<string, string>;
  conversationProjectPath: Map<string, { projectId?: string; workspacePath: string }>;
} {
  const projectPathById = new Map<string, string>();
  const conversationProjectPath = new Map<string, { projectId?: string; workspacePath: string }>();
  if (!rawJson || typeof rawJson !== 'object') {
    return { projectPathById, conversationProjectPath };
  }
  const root = rawJson as Record<string, unknown>;
  const projects = Array.isArray(root.projects) ? root.projects : [];
  for (const item of projects) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const proj = item as Record<string, unknown>;
    const pid = String(proj.id ?? proj.projectId ?? '').trim();

    const folderCandidates: string[] = [];
    const pushUri = (val: unknown): void => {
      if (typeof val === 'string' && val.trim()) {
        const decoded = decodeFileUriToPath(val);
        if (decoded) {
          folderCandidates.push(decoded);
        }
      }
    };

    const projResources = proj.projectResources as Record<string, unknown> | undefined;
    if (Array.isArray(projResources?.resources)) {
      for (const r of projResources.resources) {
        if (r && typeof r === 'object') {
          const ro = r as Record<string, unknown>;
          pushUri(ro.folderUri ?? ro.uri ?? ro.path);
          const gitFolder = ro.gitFolder as Record<string, unknown> | undefined;
          pushUri(gitFolder?.folderUri);
        }
      }
    }
    const gitFolderTop = proj.gitFolder as Record<string, unknown> | undefined;
    pushUri(gitFolderTop?.folderUri);
    const envsWrap = proj.environments as Record<string, unknown> | undefined;
    if (Array.isArray(envsWrap?.environments)) {
      for (const envItem of envsWrap.environments) {
        if (envItem && typeof envItem === 'object') {
          const resWrap = (envItem as Record<string, unknown>).resources as
            | Record<string, unknown>
            | undefined;
          if (Array.isArray(resWrap?.resources)) {
            for (const r of resWrap.resources) {
              if (r && typeof r === 'object') {
                pushUri((r as Record<string, unknown>).folderUri);
              }
            }
          }
        }
      }
    }

    const folderPath = folderCandidates[0] ?? '';
    if (pid && folderPath) {
      projectPathById.set(pid, folderPath);
    }

    const projConvos = proj.projectConversations as Record<string, unknown> | undefined;
    if (folderPath && Array.isArray(projConvos?.conversations)) {
      for (const c of projConvos.conversations) {
        if (c && typeof c === 'object') {
          const cid = String((c as Record<string, unknown>).conversationId ?? '').trim();
          if (cid) {
            conversationProjectPath.set(cid, {
              projectId: pid || undefined,
              workspacePath: folderPath,
            });
          }
        }
      }
    }
  }
  return { projectPathById, conversationProjectPath };
}

export type RpcErrorKind =
  | 'timeout'
  | 'auth_error'
  | 'http_not_found'
  | 'tls_mismatch'
  | 'http_error'
  | 'connection'
  | 'parse';

class RpcRequestError extends Error {
  constructor(
    public readonly kind: RpcErrorKind,
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'RpcRequestError';
  }
}

interface NodeSqliteStatement {
  all: () => Array<Record<string, unknown>>;
}

interface NodeSqliteDatabase {
  prepare: (sql: string) => NodeSqliteStatement;
  close: () => void;
}

type NodeSqliteDatabaseCtor = new (
  location: string,
  options?: { readOnly?: boolean; timeout?: number }
) => NodeSqliteDatabase;

let cachedSqliteCtor: NodeSqliteDatabaseCtor | null | undefined;

function getNodeSqliteDatabaseCtor(): NodeSqliteDatabaseCtor | null {
  if (cachedSqliteCtor !== undefined) {
    return cachedSqliteCtor;
  }
  try {
    // Load Node's built-in node:sqlite (Node >= 22.5 / Electron 39) lazily without breaking older Node versions.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('node:sqlite') as { DatabaseSync?: NodeSqliteDatabaseCtor };
    cachedSqliteCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

function parseWorkspaceUrisField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '[]') {
    return undefined;
  }
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) {
            const decoded = decodeFileUriToPath(item);
            if (decoded) {
              return decoded;
            }
          }
        }
      }
      return undefined;
    } catch {
      // Fall through to plain string decode
    }
  }
  const decoded = decodeFileUriToPath(trimmed);
  return decoded || undefined;
}

function resolveRootConversationIds(map: Map<string, LocalConversationMeta>): void {
  for (const [id, info] of map.entries()) {
    if (!info.parentConversationId || info.rootConversationId) {
      continue;
    }
    const visited = new Set<string>([id]);
    let curr = info.parentConversationId;
    while (curr && !visited.has(curr)) {
      visited.add(curr);
      const nextParent = map.get(curr)?.parentConversationId;
      if (!nextParent || nextParent === curr) {
        break;
      }
      curr = nextParent;
    }
    if (curr && curr !== id) {
      info.rootConversationId = curr;
      map.set(id, info);
    }
  }
}

/**
 * Reads lightweight conversation metadata (title, project_id, workspace_uris, parent_conversation_id, agent_name)
 * directly from local `conversation_summaries.db` in strict read-only mode (~10-15ms, avoiding the multi-GB
 * `GetAllCascadeTrajectories` RPC disk scan).
 *
 * Returns `null` if `node:sqlite` is unavailable or the DB cannot be opened.
 */
export function readConversationSummariesFromSqliteDb(
  dbPath: string
): Map<string, LocalConversationMeta> | null {
  const DatabaseSync = getNodeSqliteDatabaseCtor();
  if (!DatabaseSync || !dbPath) {
    return null;
  }
  let db: NodeSqliteDatabase | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const tableInfo = db.prepare('PRAGMA table_info(conversation_summaries)').all();
    const availableCols = new Set<string>(
      tableInfo
        .map((r) => (typeof r.name === 'string' ? r.name : ''))
        .filter((n) => n.length > 0)
    );
    if (!availableCols.has('conversation_id')) {
      return new Map();
    }

    const desiredCols = [
      'conversation_id',
      'title',
      'project_id',
      'workspace_uris',
      'parent_conversation_id',
      'agent_name',
    ].filter((c) => availableCols.has(c));

    const rows = db.prepare(`SELECT ${desiredCols.join(', ')} FROM conversation_summaries`).all();
    const result = new Map<string, LocalConversationMeta>();

    for (const row of rows) {
      const id = String(row.conversation_id ?? '').trim();
      if (!id) {
        continue;
      }
      const rawParent = String(row.parent_conversation_id ?? '').trim();
      const parentConversationId = rawParent && rawParent !== id ? rawParent : undefined;
      const rawProjectId = String(row.project_id ?? '').trim();
      const projectId =
        rawProjectId && rawProjectId.toLowerCase() !== 'outside-of-project'
          ? rawProjectId
          : undefined;
      const workspacePath = parseWorkspaceUrisField(row.workspace_uris);
      const title = String(row.title ?? '').trim() || undefined;
      const roleName = String(row.agent_name ?? '').trim() || undefined;

      result.set(id, {
        conversationId: id,
        parentConversationId,
        projectId,
        workspacePath,
        title,
        roleName,
      });
    }

    resolveRootConversationIds(result);
    return result;
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

async function readAnnotationTitlesFallback(
  annotationsDir: string
): Promise<Map<string, LocalConversationMeta>> {
  const result = new Map<string, LocalConversationMeta>();
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(annotationsDir, { withFileTypes: true });
  } catch {
    return result;
  }
  const pbtxtFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.pbtxt'));
  const concurrency = 16;
  for (let i = 0; i < pbtxtFiles.length; i += concurrency) {
    const slice = pbtxtFiles.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async (ent) => {
        const cid = ent.name.slice(0, -'.pbtxt'.length).trim();
        if (!cid) {
          return;
        }
        try {
          const text = await fs.promises.readFile(path.join(annotationsDir, ent.name), 'utf8');
          const m = /\btitle:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
          if (m && m[1]) {
            let decodedTitle = m[1];
            try {
              decodedTitle = JSON.parse(`"${m[1]}"`) as string;
            } catch {
              // Keep raw title
            }
            const clean = decodedTitle.trim();
            if (clean) {
              result.set(cid, { conversationId: cid, title: clean });
            }
          }
        } catch {
          // Ignore unreadable annotation file
        }
      })
    );
  }
  return result;
}

export class LocalAntigravityServerClient {
  private cachedServer: DiscoveredLanguageServer | null = null;
  private preferredEndpoint: { protocol: 'http' | 'https'; port: number } | null = null;
  private inFlightDiscover: Promise<DiscoveredLanguageServer | null> | null = null;
  private inFlightConversationMeta: Promise<Map<string, LocalConversationMeta>> | null = null;
  private lastFailedDiscoverAtMs = 0;
  private antigravityDataDir?: string;
  private cachedModels: QuotaModelCatalogEntry[] = [];
  private cachedModelsAtMs = 0;
  private cachedConversations: Map<string, LocalConversationMeta> = new Map();
  private cachedConversationsAtMs = 0;
  private lastMetadataFetchAtMs = 0;
  private lastLoggedMetaSignature = '';
  private readonly sessionsWithoutParent: Set<string> = new Set();
  private readonly pendingReasonSessionIds: Set<string> = new Set();
  private readonly unsupportedRpcPaths: Set<string> = new Set();
  private unsupportedRpcServerKey = '';
  private readonly sqliteDbCache: Map<
    string,
    { sig: string; entries: Map<string, LocalConversationMeta> }
  > = new Map();

  constructor(
    private readonly options: {
      antigravityDataDir?: string;
      getExtensionApiHint?: () => ExtensionApiServerHint | null;
      logger?: LocalServerLogger;
      negativeDiscoveryCooldownMs?: number;
      rpcTimeoutMs?: number;
      metadataCacheTtlMs?: number;
      minForceMetadataRefreshIntervalMs?: number;
    } = {}
  ) {
    this.antigravityDataDir = options.antigravityDataDir;
  }

  public setAntigravityDataDir(dir: string): void {
    const clean = (dir || '').trim() || undefined;
    if (clean !== this.antigravityDataDir) {
      this.antigravityDataDir = clean;
      this.invalidateCache();
    }
  }

  public invalidateCache(): void {
    this.cachedServer = null;
    this.preferredEndpoint = null;
    this.lastFailedDiscoverAtMs = 0;
    this.cachedConversationsAtMs = 0;
    this.lastMetadataFetchAtMs = 0;
    this.sessionsWithoutParent.clear();
    this.pendingReasonSessionIds.clear();
    this.unsupportedRpcPaths.clear();
    this.unsupportedRpcServerKey = '';
    this.sqliteDbCache.clear();
  }

  public getCachedModels(): QuotaModelCatalogEntry[] {
    return this.cachedModels;
  }

  public getCachedConversationMeta(): Map<string, LocalConversationMeta> {
    return this.cachedConversations;
  }

  public getPreferredEndpointForTesting(): { protocol: 'http' | 'https'; port: number } | null {
    return this.preferredEndpoint ? { ...this.preferredEndpoint } : null;
  }

  public isRpcMarkedUnsupported(rpcPath: string): boolean {
    return this.unsupportedRpcPaths.has(rpcPath);
  }

  private async isCachedServerStale(server: DiscoveredLanguageServer): Promise<boolean> {
    if (server.source !== 'daemon-file') {
      return false;
    }
    if (server.pid) {
      try {
        process.kill(server.pid, 0);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ESRCH') {
          return true;
        }
      }
    }
    if (server.daemonFilePath) {
      try {
        const st = await fs.promises.stat(server.daemonFilePath);
        if (
          (server.daemonFileMtimeMs !== undefined && st.mtimeMs !== server.daemonFileMtimeMs) ||
          (server.daemonFileSize !== undefined && st.size !== server.daemonFileSize)
        ) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  public async discoverServer(force: boolean = false): Promise<DiscoveredLanguageServer | null> {
    if (this.cachedServer && !force) {
      if (await this.isCachedServerStale(this.cachedServer)) {
        this.options.logger?.(
          '[LocalServer] Daemon file or PID changed (hub restart/account switch); refreshing discovery'
        );
        this.cachedServer = null;
        this.preferredEndpoint = null;
      } else {
        return this.cachedServer;
      }
    }
    const cooldownMs = this.options.negativeDiscoveryCooldownMs ?? 60_000;
    if (
      !force &&
      this.lastFailedDiscoverAtMs > 0 &&
      Date.now() - this.lastFailedDiscoverAtMs < cooldownMs
    ) {
      return null;
    }
    if (this.inFlightDiscover) {
      return this.inFlightDiscover;
    }

    this.inFlightDiscover = this.executeDiscover().finally(() => {
      this.inFlightDiscover = null;
    });
    return this.inFlightDiscover;
  }

  private async executeDiscover(): Promise<DiscoveredLanguageServer | null> {
    // 1. Extension API exports (`google.google-antigravity`)
    try {
      const hint = this.options.getExtensionApiHint?.();
      if (hint && hint.csrfToken) {
        const ports: number[] = [];
        for (const p of [hint.port, hint.httpPort, hint.localHttpPort, hint.httpsPort]) {
          if (typeof p === 'number' && p > 0 && !ports.includes(p)) {
            ports.push(p);
          }
        }
        if (ports.length > 0) {
          this.cachedServer = {
            csrfToken: hint.csrfToken,
            candidatePorts: ports,
            source: 'extension-api',
          };
          this.lastFailedDiscoverAtMs = 0;
          this.options.logger?.(
            `[LocalServer] Discovered via google.google-antigravity extension API (ports=${ports.join(',')})`
          );
          return this.cachedServer;
        }
      }
    } catch {
      // Ignore extension API errors
    }

    // 2. Daemon JSON files under ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/daemon/{hub_*,ls_*}.json
    const daemonServer = await this.discoverFromDaemonFiles();
    if (daemonServer) {
      this.cachedServer = daemonServer;
      this.lastFailedDiscoverAtMs = 0;
      this.options.logger?.(
        `[LocalServer] Discovered via daemon file (ports=${daemonServer.candidatePorts.join(',')})`
      );
      return this.cachedServer;
    }

    // 3. Environment variables
    const envPortRaw =
      process.env.ANTIGRAVITY_SERVER_PORT ||
      process.env.ANTIGRAVITY_HTTP_PORT ||
      process.env.ANTIGRAVITY_LS_PORT;
    const envCsrf =
      process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.CODEIUM_CSRF_TOKEN || '';
    if (envPortRaw && envCsrf) {
      const envPort = parseInt(envPortRaw, 10);
      if (Number.isInteger(envPort) && envPort > 0) {
        this.cachedServer = {
          csrfToken: envCsrf.trim(),
          candidatePorts: [envPort],
          source: 'env',
        };
        this.lastFailedDiscoverAtMs = 0;
        return this.cachedServer;
      }
    }

    // 4. Process scan fallback
    const procServer =
      process.platform === 'win32' ? await this.discoverOnWindows() : await this.discoverOnUnix();
    if (procServer) {
      this.cachedServer = procServer;
      this.lastFailedDiscoverAtMs = 0;
      this.options.logger?.(
        `[LocalServer] Discovered via process scan (pid=${procServer.pid}, ports=${procServer.candidatePorts.join(',')})`
      );
      return this.cachedServer;
    }

    this.lastFailedDiscoverAtMs = Date.now();
    return null;
  }

  public async fetchAvailableModels(force: boolean = false): Promise<QuotaModelCatalogEntry[]> {
    const now = Date.now();
    if (!force && this.cachedModels.length > 0 && now - this.cachedModelsAtMs < 5 * 60_000) {
      return this.cachedModels;
    }

    const server = await this.discoverServer(force);
    if (!server) {
      return this.cachedModels;
    }

    const endpoints = [
      '/exa.language_server_pb.LanguageServerService/GetAvailableModels',
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
    ];
    for (const ep of endpoints) {
      const raw = await this.callLocalRpc(server, ep, {
        metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
      });
      if (raw) {
        const models = parseGetAvailableModelsResponse(raw);
        if (models.length > 0) {
          this.cachedModels = models;
          this.cachedModelsAtMs = now;
          return models;
        }
      }
    }
    return this.cachedModels;
  }

  public async fetchUserStatusRaw(force: boolean = false): Promise<unknown | null> {
    const server = await this.discoverServer(force);
    if (!server) {
      return null;
    }
    const { data, failureKind } = await this.callLocalRpcWithStatus(
      server,
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
      {
        metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
      }
    );
    // Invalidate cached server/endpoint on connection, TLS, or auth (401/403) failures (never on timeout or HTTP 404).
    if (
      !data &&
      (failureKind === 'connection' || failureKind === 'tls_mismatch' || failureKind === 'auth_error')
    ) {
      this.cachedServer = null;
      this.preferredEndpoint = null;
    }
    return data;
  }

  private getCandidateDataRoots(): string[] {
    const customRoot = resolveAntigravityDataDir(this.antigravityDataDir);
    const roots: string[] = [customRoot];
    const baseName = path.basename(customRoot).toLowerCase();
    // Only expand sibling product directories for standard `~/.gemini/antigravity*` layouts
    // (keeps isolated custom/test data directories cleanly scoped).
    if (baseName.startsWith('antigravity')) {
      const parentDir = path.dirname(customRoot);
      for (const prod of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
        const cand = path.join(parentDir, prod);
        if (!roots.includes(cand)) {
          roots.push(cand);
        }
      }
    }
    return roots;
  }

  private async loadLocalConversationSummaries(): Promise<{
    entries: Map<string, LocalConversationMeta>;
    usedSqlite: boolean;
  }> {
    const merged = new Map<string, LocalConversationMeta>();
    const roots = this.getCandidateDataRoots();
    let anySqliteSuccess = false;

    const mergeInto = (src: Map<string, LocalConversationMeta>): void => {
      for (const [id, info] of src.entries()) {
        const prev = merged.get(id);
        if (!prev) {
          merged.set(id, { ...info });
        } else {
          merged.set(id, {
            conversationId: id,
            parentConversationId: prev.parentConversationId || info.parentConversationId,
            rootConversationId: prev.rootConversationId || info.rootConversationId,
            projectId: prev.projectId || info.projectId,
            workspacePath: prev.workspacePath || info.workspacePath,
            title: prev.title || info.title,
            roleName: prev.roleName || info.roleName,
          });
        }
      }
    };

    for (const root of roots) {
      const dbPath = path.join(root, 'conversation_summaries.db');
      let dbStat: fs.Stats | null = null;
      try {
        dbStat = await fs.promises.stat(dbPath);
      } catch {
        dbStat = null;
      }
      if (!dbStat || !dbStat.isFile() || dbStat.size <= 0) {
        continue;
      }

      let walStat: fs.Stats | null = null;
      try {
        walStat = await fs.promises.stat(`${dbPath}-wal`);
      } catch {
        walStat = null;
      }
      const sig = `${dbStat.mtimeMs}:${dbStat.size}|${walStat?.mtimeMs ?? 0}:${walStat?.size ?? 0}`;
      const cached = this.sqliteDbCache.get(dbPath);
      if (cached && cached.sig === sig) {
        anySqliteSuccess = true;
        mergeInto(cached.entries);
        continue;
      }

      const loaded = readConversationSummariesFromSqliteDb(dbPath);
      if (loaded !== null) {
        anySqliteSuccess = true;
        this.sqliteDbCache.set(dbPath, { sig, entries: loaded });
        mergeInto(loaded);
      }
    }

    // Fallback when SQLite is unavailable or cannot be opened: load titles from lightweight annotations/*.pbtxt
    if (!anySqliteSuccess) {
      for (const root of roots) {
        const annDir = path.join(root, 'annotations');
        const fallbackTitles = await readAnnotationTitlesFallback(annDir);
        if (fallbackTitles.size > 0) {
          mergeInto(fallbackTitles);
        }
      }
    }

    return { entries: merged, usedSqlite: anySqliteSuccess };
  }

  public async fetchConversationMetadata(
    force: boolean = false,
    options?: { reasonSessionId?: string; bypassCooldown?: boolean }
  ): Promise<Map<string, LocalConversationMeta>> {
    const reasonSessionId = (options?.reasonSessionId ?? '').trim();

    // 1. Deduplicate concurrent calls (share single in-flight promise just like LocalQuotaClient.inFlightPoll)
    if (this.inFlightConversationMeta) {
      if (reasonSessionId) {
        this.pendingReasonSessionIds.add(reasonSessionId);
      }
      return this.inFlightConversationMeta;
    }

    if (reasonSessionId) {
      if (this.sessionsWithoutParent.has(reasonSessionId)) {
        return this.cachedConversations;
      }
      const existing = this.cachedConversations.get(reasonSessionId);
      if (existing?.parentConversationId) {
        return this.cachedConversations;
      }
    }

    const now = Date.now();
    const cacheTtlMs = this.options.metadataCacheTtlMs ?? 30_000;
    const minForceIntervalMs = this.options.minForceMetadataRefreshIntervalMs ?? 20_000;

    if (!force && this.cachedConversations.size > 0 && now - this.cachedConversationsAtMs < cacheTtlMs) {
      return this.cachedConversations;
    }
    if (
      !options?.bypassCooldown &&
      this.lastMetadataFetchAtMs > 0 &&
      now - this.lastMetadataFetchAtMs < minForceIntervalMs
    ) {
      return this.cachedConversations;
    }

    if (reasonSessionId) {
      this.pendingReasonSessionIds.add(reasonSessionId);
    }
    this.inFlightConversationMeta = this.executeFetchConversationMetadata(force).finally(() => {
      this.inFlightConversationMeta = null;
    });
    return this.inFlightConversationMeta;
  }

  private async executeFetchConversationMetadata(
    force: boolean
  ): Promise<Map<string, LocalConversationMeta>> {
    const now = Date.now();
    this.lastMetadataFetchAtMs = now;

    const merged = new Map<string, LocalConversationMeta>();
    const mergeMeta = (incoming: Map<string, LocalConversationMeta>): void => {
      for (const [id, info] of incoming.entries()) {
        const prev = merged.get(id);
        if (!prev) {
          merged.set(id, { ...info });
        } else {
          merged.set(id, {
            conversationId: id,
            parentConversationId: prev.parentConversationId || info.parentConversationId,
            rootConversationId: prev.rootConversationId || info.rootConversationId,
            projectId: prev.projectId || info.projectId,
            workspacePath: prev.workspacePath || info.workspacePath,
            title: prev.title || info.title,
            roleName: prev.roleName || info.roleName,
          });
        }
      }
    };

    // 1. Lightweight read-only local SQLite (`conversation_summaries.db`):
    //    provides title, project_id, workspace_uris, parent_conversation_id, and agent_name in ~10ms
    //    WITHOUT invoking the heavy multi-GB `GetAllCascadeTrajectories` RPC!
    const { entries: localSummaries, usedSqlite } = await this.loadLocalConversationSummaries();
    if (localSummaries.size > 0) {
      mergeMeta(localSummaries);
    }

    // 2. Lightweight RPC `ListProjects` + `ReadProjects` (projectId <-> folderUri <-> conversationId map)
    //    NOTE: `GetAllCascadeTrajectories` (scans 1.4GB of conversations/*.db and always times out)
    //    and `/product.v1.ConversationService/ListConversations` (always HTTP 404) are intentionally NOT called.
    let projIds: string[] = [];
    let rpcSucceeded = false;
    const server = await this.discoverServer(force && !this.cachedServer);
    if (server) {
      const rawListProj = await this.callLocalRpc(
        server,
        '/exa.language_server_pb.LanguageServerService/ListProjects',
        {}
      );
      if (rawListProj && typeof rawListProj === 'object') {
        rpcSucceeded = true;
      }
      projIds =
        rawListProj &&
        typeof rawListProj === 'object' &&
        Array.isArray((rawListProj as Record<string, unknown>).projectIds)
          ? ((rawListProj as Record<string, unknown>).projectIds as unknown[]).filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0
            )
          : [];
      if (projIds.length > 0) {
        const rawReadProj = await this.callLocalRpc(
          server,
          '/exa.language_server_pb.LanguageServerService/ReadProjects',
          { ids: projIds }
        );
        if (rawReadProj) {
          const { projectPathById, conversationProjectPath } = parseReadProjectsResponse(rawReadProj);
          for (const [cid, pInfo] of conversationProjectPath.entries()) {
            const prev = merged.get(cid);
            merged.set(cid, {
              conversationId: cid,
              parentConversationId: prev?.parentConversationId,
              rootConversationId: prev?.rootConversationId,
              projectId: prev?.projectId || pInfo.projectId,
              workspacePath: prev?.workspacePath || pInfo.workspacePath,
              title: prev?.title,
              roleName: prev?.roleName,
            });
          }
          for (const [cid, info] of merged.entries()) {
            if (!info.workspacePath && info.projectId && projectPathById.has(info.projectId)) {
              info.workspacePath = projectPathById.get(info.projectId);
            }
            merged.set(cid, info);
          }
        }
      }
    }

    resolveRootConversationIds(merged);

    const reasonIdsToRecord = Array.from(this.pendingReasonSessionIds);
    this.pendingReasonSessionIds.clear();
    // Only remember parentless sessions when at least one metadata source actually responded,
    // so transient total outages never permanently blacklist a session ID.
    const metadataSourceResponded = usedSqlite || rpcSucceeded || merged.size > 0;
    if (metadataSourceResponded && reasonIdsToRecord.length > 0) {
      for (const sid of reasonIdsToRecord) {
        if (!merged.get(sid)?.parentConversationId) {
          if (this.sessionsWithoutParent.size >= 2000) {
            this.sessionsWithoutParent.clear();
          }
          this.sessionsWithoutParent.add(sid);
        }
      }
    }

    if (merged.size > 0) {
      this.cachedConversations = merged;
      this.cachedConversationsAtMs = Date.now();
      const logSig = `${merged.size}:${projIds.length}:${usedSqlite ? 'db' : 'rpc'}`;
      if (logSig !== this.lastLoggedMetaSignature) {
        this.lastLoggedMetaSignature = logSig;
        this.options.logger?.(
          `[LocalServer] Loaded conversation metadata: ${merged.size} entries (projects=${projIds.length}, sqlite=${usedSqlite})`
        );
      }
    }
    return this.cachedConversations;
  }

  private async discoverFromDaemonFiles(): Promise<DiscoveredLanguageServer | null> {
    const geminiDir = path.join(os.homedir(), '.gemini');
    const customRoot = resolveAntigravityDataDir(this.antigravityDataDir);
    const candidateDirs = Array.from(
      new Set([
        path.join(customRoot, 'daemon'),
        path.join(geminiDir, 'antigravity', 'daemon'),
        path.join(geminiDir, 'antigravity-ide', 'daemon'),
        path.join(geminiDir, 'antigravity-cli', 'daemon'),
      ])
    );

    const files: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
    for (const dir of candidateDirs) {
      try {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (
            entry.isFile() &&
            entry.name.endsWith('.json') &&
            (entry.name.startsWith('hub_') || entry.name.startsWith('ls_'))
          ) {
            const fullPath = path.join(dir, entry.name);
            try {
              const st = await fs.promises.stat(fullPath);
              files.push({ filePath: fullPath, mtimeMs: st.mtimeMs, size: st.size });
            } catch {
              // Ignore unreadable file
            }
          }
        }
      } catch {
        // Directory does not exist or permission denied
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files) {
      try {
        const raw = await fs.promises.readFile(f.filePath, 'utf8');
        const parsed = parseDaemonMetadataJson(JSON.parse(raw));
        if (!parsed) {
          continue;
        }
        if (parsed.pid) {
          try {
            process.kill(parsed.pid, 0);
          } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ESRCH') {
              continue; // Stale daemon file
            }
          }
        }
        return {
          ...parsed,
          daemonFilePath: f.filePath,
          daemonFileMtimeMs: f.mtimeMs,
          daemonFileSize: f.size,
        };
      } catch {
        // Ignore invalid JSON
      }
    }
    return null;
  }

  private async callLocalRpc(
    server: DiscoveredLanguageServer,
    rpcPath: string,
    body: Record<string, unknown>
  ): Promise<unknown | null> {
    const { data } = await this.callLocalRpcWithStatus(server, rpcPath, body);
    return data;
  }

  private async callLocalRpcWithStatus(
    server: DiscoveredLanguageServer,
    rpcPath: string,
    body: Record<string, unknown>,
    allowAuthRetry: boolean = true
  ): Promise<{ data: unknown | null; failureKind: RpcErrorKind | null }> {
    const serverKey = `${server.pid ?? ''}:${server.csrfToken}:${server.candidatePorts.join(',')}`;
    if (serverKey !== this.unsupportedRpcServerKey) {
      this.unsupportedRpcPaths.clear();
      this.unsupportedRpcServerKey = serverKey;
    }
    if (this.unsupportedRpcPaths.has(rpcPath)) {
      return { data: null, failureKind: 'http_not_found' };
    }

    const candidates: Array<{ protocol: 'http' | 'https'; port: number }> = [];
    const seenKeys = new Set<string>();
    const addCandidate = (protocol: 'http' | 'https', port: number): void => {
      const key = `${protocol}:${port}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidates.push({ protocol, port });
      }
    };

    if (this.preferredEndpoint && server.candidatePorts.includes(this.preferredEndpoint.port)) {
      addCandidate(this.preferredEndpoint.protocol, this.preferredEndpoint.port);
    }
    for (const port of server.candidatePorts) {
      addCandidate('http', port);
      addCandidate('https', port);
    }

    let lastFailureKind: RpcErrorKind | null = null;
    for (const cand of candidates) {
      try {
        const res = await this.requestJson(cand.protocol, cand.port, rpcPath, server.csrfToken, body);
        this.preferredEndpoint = { protocol: cand.protocol, port: cand.port };
        return { data: res, failureKind: null };
      } catch (err) {
        const kind: RpcErrorKind = err instanceof RpcRequestError ? err.kind : 'connection';
        lastFailureKind = kind;

        if (kind === 'timeout') {
          // Timeout means the server is alive and accepted the request.
          // Do NOT clear preferredEndpoint and do NOT retry the same request on other ports/protocols.
          this.options.logger?.(
            `[LocalServer] RPC timed out (${rpcPath} on ${cand.protocol}:${cand.port}); aborting retries`
          );
          return { data: null, failureKind: 'timeout' };
        }

        if (kind === 'http_not_found') {
          // HTTP 404 means the endpoint spoke HTTP, but this RPC method does not exist on this server.
          // Preserve an already-confirmed preferredEndpoint (without promoting an unconfirmed port).
          this.unsupportedRpcPaths.add(rpcPath);
          this.options.logger?.(
            `[LocalServer] RPC not found (HTTP 404: ${rpcPath}); cached as unsupported for current server`
          );
          return { data: null, failureKind: 'http_not_found' };
        }

        if (kind === 'auth_error') {
          // HTTP 401/403 typically means `agy --hub` restarted on the same fixed port (e.g. 8790)
          // with a rotated csrfToken. Invalidate cache and retry once after re-discovering daemon metadata.
          this.options.logger?.(
            `[LocalServer] RPC auth error (401/403 on ${cand.protocol}:${cand.port}); invalidating cached server${
              allowAuthRetry ? ' and retrying once' : ''
            }`
          );
          if (this.cachedServer === server) {
            this.cachedServer = null;
          }
          this.preferredEndpoint = null;
          if (allowAuthRetry) {
            const refreshed = await this.discoverServer(true);
            if (
              refreshed &&
              (refreshed.csrfToken !== server.csrfToken ||
                refreshed.pid !== server.pid ||
                refreshed.candidatePorts.join(',') !== server.candidatePorts.join(','))
            ) {
              return this.callLocalRpcWithStatus(refreshed, rpcPath, body, false);
            }
          }
          return { data: null, failureKind: 'auth_error' };
        }

        if (kind === 'http_error' || kind === 'parse') {
          // Server spoke valid HTTP/HTTPS; preserve preferredEndpoint and stop retrying.
          return { data: null, failureKind: kind };
        }

        // Only connection errors (refused/reset/etc.) or TLS mismatches advance to the next candidate.
        if (
          this.preferredEndpoint &&
          this.preferredEndpoint.protocol === cand.protocol &&
          this.preferredEndpoint.port === cand.port
        ) {
          this.preferredEndpoint = null;
        }
      }
    }

    // All candidate ports/protocols failed with connection/TLS errors -> cached server is likely restarted/gone.
    if (
      (lastFailureKind === 'connection' || lastFailureKind === 'tls_mismatch') &&
      this.cachedServer === server
    ) {
      this.cachedServer = null;
      this.preferredEndpoint = null;
    }

    return { data: null, failureKind: lastFailureKind };
  }

  private requestJson(
    protocol: 'https' | 'http',
    port: number,
    rpcPath: string,
    csrfToken: string,
    body: Record<string, unknown>
  ): Promise<unknown> {
    const timeoutMs = this.options.rpcTimeoutMs ?? 2500;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = (val: unknown): void => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const finishReject = (err: RpcRequestError): void => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const payload = JSON.stringify(body);
      const options: https.RequestOptions = {
        hostname: '127.0.0.1',
        port,
        path: rpcPath,
        method: 'POST',
        rejectUnauthorized: false,
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
          'x-antigravity-csrf-token': csrfToken,
        },
      };

      const requester = protocol === 'https' ? https.request : http.request;
      const req = requester(options, (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          if (statusCode === 401 || statusCode === 403) {
            res.resume();
            finishReject(new RpcRequestError('auth_error', `HTTP ${statusCode}`, statusCode));
            return;
          }
          if (statusCode === 404) {
            res.resume();
            finishReject(new RpcRequestError('http_not_found', 'HTTP 404', 404));
            return;
          }
          if (statusCode === 400 && protocol === 'http') {
            // Go net/http servers return HTTP 400 ("Client sent an HTTP request to an HTTPS server")
            const errChunks: Buffer[] = [];
            let errLen = 0;
            res.on('data', (c: Buffer) => {
              if (errLen < 512) {
                errChunks.push(c);
                errLen += c.length;
              }
            });
            res.on('end', () => {
              const snippet = Buffer.concat(errChunks).toString('utf8');
              if (/https|tls/i.test(snippet)) {
                finishReject(
                  new RpcRequestError('tls_mismatch', `HTTP 400 TLS mismatch: ${snippet.trim()}`, 400)
                );
              } else {
                finishReject(new RpcRequestError('http_error', 'HTTP 400', 400));
              }
            });
            return;
          }
          res.resume();
          finishReject(new RpcRequestError('http_error', `HTTP ${statusCode}`, statusCode));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            finishResolve(JSON.parse(text));
          } catch (err) {
            finishReject(new RpcRequestError('parse', String(err)));
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        finishReject(new RpcRequestError('timeout', 'Request timeout'));
      });
      req.on('error', (err) => {
        const msg = String(err?.message ?? err);
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        const isTls =
          code.startsWith('ERR_SSL_') ||
          code === 'EPROTO' ||
          /wrong version number|packet length too long|ssl|tls/i.test(msg);
        finishReject(new RpcRequestError(isTls ? 'tls_mismatch' : 'connection', msg));
      });
      req.write(payload);
      req.end();
    });
  }

  private async discoverOnWindows(): Promise<DiscoveredLanguageServer | null> {
    try {
      const psScript =
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'language_server' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 5000, windowsHide: true }
      );
      const trimmed = stdout.trim();
      if (!trimmed) {
        return null;
      }
      const parsed = JSON.parse(trimmed);
      const list: Array<{ ProcessId?: number; CommandLine?: string }> = Array.isArray(parsed)
        ? parsed
        : [parsed];

      for (const item of list) {
        if (typeof item.ProcessId === 'number' && typeof item.CommandLine === 'string') {
          const info = parseLanguageServerCommandLine(item.ProcessId, item.CommandLine);
          if (info) {
            const ports = await this.findListeningPortsWindows(item.ProcessId);
            if (info.extensionServerPort && !ports.includes(info.extensionServerPort)) {
              ports.push(info.extensionServerPort);
            }
            return { ...info, candidatePorts: ports, source: 'process-scan' };
          }
        }
      }
    } catch {
      // Graceful fallback
    }
    return null;
  }

  private async findListeningPortsWindows(pid: number): Promise<number[]> {
    const ports: number[] = [];
    try {
      const psScript = `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 4000, windowsHide: true }
      );
      for (const line of stdout.split(/\r?\n/)) {
        const p = parseInt(line.trim(), 10);
        if (!Number.isNaN(p) && p > 0 && !ports.includes(p)) {
          ports.push(p);
        }
      }
    } catch {
      try {
        const { stdout } = await execFileAsync('netstat.exe', ['-ano'], {
          timeout: 4000,
          windowsHide: true,
        });
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.includes('LISTENING')) {
            continue;
          }
          const parts = line.trim().split(/\s+/);
          const linePid = parseInt(parts[parts.length - 1] ?? '', 10);
          if (linePid === pid && parts[1]) {
            const portPart = parts[1].split(':').pop();
            const p = portPart ? parseInt(portPart, 10) : NaN;
            if (!Number.isNaN(p) && p > 0 && !ports.includes(p)) {
              ports.push(p);
            }
          }
        }
      } catch {
        // Ignore
      }
    }
    return ports;
  }

  private async discoverOnUnix(): Promise<DiscoveredLanguageServer | null> {
    let stdout = '';
    try {
      const res = await execFileAsync('ps', ['-eo', 'pid=,args='], {
        timeout: 4000,
      });
      stdout = res.stdout;
    } catch {
      try {
        const res = await execFileAsync('ps', ['-ax', '-o', 'pid=,command='], {
          timeout: 4000,
        });
        stdout = res.stdout;
      } catch {
        return null;
      }
    }

    for (const line of stdout.split(/\r?\n/)) {
      const isCandidate =
        line.includes('language_server') ||
        (line.includes('agy') && line.includes('--hub'));
      if (!isCandidate) {
        continue;
      }
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) {
        continue;
      }
      const pid = parseInt(match[1], 10);
      const info = parseLanguageServerCommandLine(pid, match[2]);
      if (info) {
        const ports = await this.findListeningPortsUnix(pid);
        if (info.extensionServerPort && !ports.includes(info.extensionServerPort)) {
          ports.push(info.extensionServerPort);
        }
        return { ...info, candidatePorts: ports, source: 'process-scan' };
      }
    }
    return null;
  }

  private async findListeningPortsUnix(pid: number): Promise<number[]> {
    const ports: number[] = [];
    try {
      const { stdout } = await execFileAsync(
        'lsof',
        ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)],
        { timeout: 4000 }
      );
      for (const line of stdout.split(/\r?\n/)) {
        const m = /:(\d+)\s+\(LISTEN\)/i.exec(line);
        if (m) {
          const p = parseInt(m[1], 10);
          if (!Number.isNaN(p) && p > 0 && !ports.includes(p)) {
            ports.push(p);
          }
        }
      }
    } catch {
      // Fallback to `ss` below on Linux hosts without lsof
    }
    if (ports.length === 0 && process.platform === 'linux') {
      try {
        const { stdout } = await execFileAsync('ss', ['-tlnp'], { timeout: 4000 });
        for (const p of parseSsListeningPortsOutput(stdout, pid)) {
          if (!ports.includes(p)) {
            ports.push(p);
          }
        }
      } catch {
        // Ignore
      }
    }
    return ports;
  }
}
