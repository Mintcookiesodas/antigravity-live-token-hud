import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import {
  AntigravityProduct,
  ProjectConversationItem,
  ProjectStatsMetric,
  ProjectStatsPeriod,
  ProjectStatsRow,
  ProjectStatsSnapshot,
  RawTranscriptRecord,
} from './types';
import { decodeFileUriToPath, LocalConversationMeta } from './LocalAntigravityServer';
import { extractSenderParentId } from './StepParserAndTokenizer';

export interface CachedTranscriptStats {
  cacheKey: string; // `${mtimeMs}:${size}`
  sessionId: string;
  product: AntigravityProduct;
  title: string;
  modelId: string;
  parentSessionId: string | null;
  spawnedChildIds?: string[];
  effectiveTokens: number;
  totalWithCacheTokens: number;
  cacheReadTokens: number;
  plannerStepCount: number;
  observedPaths: string[];
  lastUpdatedIso: string;
  mtimeMs: number;
}

export type ProjectStatsCacheMap = Record<string, CachedTranscriptStats>;

const PROJECT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'tsconfig.json',
  'template.yaml',
  'samconfig.toml',
  'cdk.json',
  'serverless.yml',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'Makefile',
  'CMakeLists.txt',
  'pubspec.yaml',
  'pom.xml',
  'build.gradle',
  '.vscode',
  '.agents',
  'README.md',
];

const COMMON_SUBFOLDER_NAMES = new Set([
  'src',
  'lib',
  'app',
  'apps',
  'backend',
  'frontend',
  'server',
  'client',
  'web',
  'api',
  'pkg',
  'cmd',
  'internal',
  'scripts',
  'test',
  'tests',
  'docs',
  'config',
  'components',
  'pages',
  'routes',
  'utils',
  'ui',
  'telemetry',
  'dist',
  'out',
  'build',
]);

const CONTAINER_DIR_NAMES = new Set([
  'desktop',
  'documents',
  'downloads',
  'projects',
  'repos',
  'repositories',
  'workspace',
  'workspaces',
  'dev',
  'code',
  'work',
  'github',
  'ai&agents',
  'aws_lambda',
  'users',
  'home',
]);

const PRODUCTS: readonly AntigravityProduct[] = [
  'antigravity',
  'antigravity-cli',
  'antigravity-ide',
];

function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function getPathApi(p: string): typeof path.posix | typeof path.win32 {
  return isWindowsStylePath(p) ? path.win32 : path;
}

function normalizeFsPath(p: string): string {
  const cleaned = cleanRawPathCandidate(p);
  if (!cleaned) {
    return '';
  }
  const api = getPathApi(cleaned);
  const normalized = api.normalize(cleaned);
  return process.platform === 'win32' || isWindowsStylePath(cleaned)
    ? normalized.toLowerCase()
    : normalized;
}

function cleanRawPathCandidate(raw: string): string {
  let text = (raw || '').trim();
  if (!text) {
    return '';
  }
  // Repeatedly strip outer JSON/shell quotes (compact transcript.jsonl often double-quotes args)
  for (let i = 0; i < 3; i++) {
    const next = text.replace(/^["'`]+|["'`]+$/g, '').trim();
    if (next === text) {
      break;
    }
    text = next;
  }
  // Unescape doubled backslashes from embedded JSON strings
  if (/^[A-Za-z]:\\\\/.test(text)) {
    text = text.replace(/\\\\/g, '\\');
  }
  if (
    text.startsWith('file:///') ||
    text.startsWith('file://localhost/') ||
    text.startsWith('vscode-remote://')
  ) {
    text = decodeFileUriToPath(text);
  }
  // Strip markdown line anchor (#L10-L20) or trailing punctuation
  text = text.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/[),;]+$/, '').trim();
  return text;
}

export function isIgnoredSystemPath(rawPath: string): boolean {
  const cleaned = cleanRawPathCandidate(rawPath);
  if (!cleaned || cleaned.length < 3) {
    return true;
  }
  const lower = cleaned.replace(/\\/g, '/').toLowerCase();
  return (
    lower.includes('/.gemini/') ||
    lower.endsWith('/.gemini') ||
    lower.includes('/.agents/') ||
    lower.endsWith('/.agents') ||
    lower.includes('/.antigravity-server/') ||
    lower.includes('/.antigravity-ide-server/') ||
    lower.includes('/.vscode-server/') ||
    lower.includes('/.cache/') ||
    lower.includes('/.local/share/') ||
    lower.includes('/.local/bin/') ||
    lower.includes('/appdata/local/programs') ||
    lower.includes('/appdata/roaming/code') ||
    lower.includes('/program files') ||
    lower.startsWith('c:/windows/') ||
    lower.startsWith('/usr/') ||
    lower.startsWith('/etc/') ||
    lower.startsWith('/proc/') ||
    lower.startsWith('/sys/') ||
    lower.startsWith('/var/log/') ||
    lower.startsWith('/dev/') ||
    lower.startsWith('/run/') ||
    lower.includes('/node_modules/')
  );
}

function addCleanPath(raw: string, out: Set<string>, limit: number = 24): void {
  if (out.size >= limit) {
    return;
  }
  const cleaned = cleanRawPathCandidate(raw);
  if (!cleaned || isIgnoredSystemPath(cleaned)) {
    return;
  }
  // Must look like an absolute Windows or POSIX path
  if (!/^(?:[A-Za-z]:[\\/]|\/[^/])/.test(cleaned)) {
    return;
  }
  out.add(cleaned);
}

/**
 * Extracts clean, non-system file/workspace paths from a transcript line
 * (`workspaceUris`, `Active Workspaces`, `Command Working Directory`, `tool_calls` args, `Set-Location`, `file:///`).
 */
function extractPathsFromRecord(
  record: RawTranscriptRecord,
  priorityOut: Set<string>,
  fileOut: Set<string>,
  spawnedChildIds?: Set<string>
): void {
  const content = record.content;
  if (typeof content === 'string' && content.length > 0) {
    // 1. Authoritative workspace URIs (e.g. `invoke_subagent` result JSON or metadata, including Remote-SSH)
    const wsUriMatches = content.matchAll(
      /["']?((?:file:\/\/(?:localhost)?\/|vscode-remote:\/\/[^/"'\s)\]>]+\/)[^"'\s)\]>]+)["']?/gi
    );
    for (const m of wsUriMatches) {
      if (m[1]) {
        const decoded = decodeFileUriToPath(m[1]);
        // Only treat workspaceUris array entries as high-priority workspace roots
        if (content.includes('workspaceUris')) {
          addCleanPath(decoded, priorityOut, 12);
        } else {
          addCleanPath(decoded, fileOut, 24);
        }
      }
    }

    // 2. Active Workspaces & Command Working Directory headers
    const cwdMatch = /Command Working Directory:\s*([^\r\n]+)/i.exec(content);
    if (cwdMatch && cwdMatch[1]) {
      addCleanPath(cwdMatch[1], priorityOut, 12);
    }
    const wsBlockMatch = /Active Workspaces:\s*\r?\n((?:\s*-\s*[^\r\n]+\r?\n?)+)/i.exec(content);
    if (wsBlockMatch && wsBlockMatch[1]) {
      for (const line of wsBlockMatch[1].split(/\r?\n/)) {
        const m = /^\s*-\s*(.+)$/.exec(line);
        if (m && m[1]) {
          addCleanPath(m[1], priorityOut, 12);
        }
      }
    }

    // 3. Track spawned child conversationId so parent->child project roll-up works offline
    if (spawnedChildIds && content.includes('conversationId')) {
      const childMatch =
        /"conversationId"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/i.exec(
          content
        );
      if (childMatch && childMatch[1]) {
        spawnedChildIds.add(childMatch[1]);
      }
    }
  }

  if (Array.isArray(record.tool_calls)) {
    for (const tc of record.tool_calls) {
      let args: Record<string, unknown> = {};
      if (typeof tc.args === 'string') {
        try {
          args = JSON.parse(tc.args) as Record<string, unknown>;
        } catch {
          args = {};
        }
      } else if (tc.args && typeof tc.args === 'object') {
        args = tc.args;
      }
      for (const k of [
        'Cwd',
        'Workspace',
        'DirectoryPath',
        'SearchPath',
        'Path',
        'TargetFile',
        'filePath',
        'AbsolutePath',
        'path',
      ]) {
        const v = args[k];
        if (typeof v === 'string' && v.trim().length > 3) {
          if (k === 'Cwd' || k === 'Workspace') {
            addCleanPath(v, priorityOut, 12);
          } else {
            addCleanPath(v, fileOut, 24);
          }
        }
      }
      const cmdRaw = args.CommandLine ?? args.command;
      if (typeof cmdRaw === 'string' && cmdRaw.length > 0) {
        const cmd = cleanRawPathCandidate(cmdRaw);
        const cdMatch = /(?:Set-Location|cd|pushd)\s+['"]?([A-Za-z]:\\[^'"\r\n;|&]+|\/[^'"\s;|&]+)['"]?/i.exec(
          cmd
        );
        if (cdMatch && cdMatch[1]) {
          addCleanPath(cdMatch[1], priorityOut, 12);
        }
      }
    }
  }

  if (typeof content === 'string' && content.length > 0 && fileOut.size < 16) {
    const winMatches = content.matchAll(/\b([A-Za-z]:\\[^\r\n"'<>|*?\t`]{4,180})/g);
    for (const m of winMatches) {
      if (m[1]) {
        addCleanPath(m[1], fileOut, 24);
      }
    }
    const posixMatches = content.matchAll(/(?:^|\s)(\/(?:Users|home|workspace|opt|srv|mnt|data)\/[^\s"'<>|`]{4,180})/g);
    for (const m of posixMatches) {
      if (m[1]) {
        addCleanPath(m[1], fileOut, 24);
      }
    }
  }
}

function extractConversationTitle(record: RawTranscriptRecord): string {
  const raw = (record.content || '').trim();
  if (!raw) {
    return '';
  }
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const body = (reqMatch && reqMatch[1] ? reqMatch[1] : raw)
    .replace(/@\[[^\]]+\]/g, '')
    .trim();
  const firstLine = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (firstLine ?? '').slice(0, 72);
}

/**
 * Streams a transcript JSONL file line-by-line and sums EVERY `PLANNER_RESPONSE` record
 * (including across auto-compaction boundaries). Never reads only EOF!
 */
export async function streamTranscriptUsage(
  filePath: string,
  sessionId: string,
  product: AntigravityProduct,
  mtimeMs: number,
  size: number
): Promise<CachedTranscriptStats> {
  let title = '';
  let modelId = '';
  let parentSessionId: string | null = null;
  let effectiveTokens = 0;
  let totalWithCacheTokens = 0;
  let cacheReadTokens = 0;
  let plannerStepCount = 0;
  let lastUpdatedIso = new Date(mtimeMs).toISOString();
  const priorityPaths = new Set<string>();
  const filePaths = new Set<string>();
  const spawnedChildIds = new Set<string>();
  const plannerStepUsage = new Map<
    number,
    { inTok: number; cacheTok: number; outTok: number; isPlanner: boolean }
  >();

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    let lineNo = 0;
    for await (const rawLine of rl) {
      lineNo++;
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }
      let rec: RawTranscriptRecord;
      try {
        rec = JSON.parse(trimmed) as RawTranscriptRecord;
      } catch {
        continue;
      }

      if (typeof rec.created_at === 'string' && rec.created_at) {
        lastUpdatedIso = rec.created_at;
      }
      if (typeof rec.model === 'string' && rec.model.trim()) {
        modelId = rec.model.trim();
      }

      const recType = (rec.type ?? '').toUpperCase();
      if (recType === 'USER_INPUT' && !title) {
        title = extractConversationTitle(rec);
      }
      if (recType === 'SYSTEM_MESSAGE' && !parentSessionId && typeof rec.content === 'string') {
        const sender = extractSenderParentId(rec.content);
        if (sender && sender !== sessionId) {
          parentSessionId = sender;
        }
      }

      if (recType === 'PLANNER_RESPONSE' || recType === 'CHECKPOINT') {
        const isPlanner = recType === 'PLANNER_RESPONSE';
        const status = (rec.status ?? 'DONE').toUpperCase();
        const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : lineNo;
        const srvIn = typeof rec.input_tokens === 'number' ? rec.input_tokens : 0;
        const srvCache = typeof rec.cache_read_tokens === 'number' ? rec.cache_read_tokens : 0;
        const srvOut = typeof rec.output_tokens === 'number' ? rec.output_tokens : 0;

        // Reconcile RUNNING -> DONE in-place per step_index so final DONE tokens always win
        // without double-counting earlier RUNNING lines and without dropping late DONE tokens.
        const prev = plannerStepUsage.get(stepIdx);
        if (!prev) {
          if (srvIn > 0 || srvCache > 0 || srvOut > 0 || (isPlanner && status !== 'RUNNING')) {
            plannerStepUsage.set(stepIdx, {
              inTok: srvIn,
              cacheTok: srvCache,
              outTok: srvOut,
              isPlanner,
            });
          }
        } else if (status !== 'RUNNING' || srvIn + srvCache + srvOut >= prev.inTok + prev.cacheTok + prev.outTok) {
          plannerStepUsage.set(stepIdx, {
            inTok: Math.max(prev.inTok, srvIn),
            cacheTok: Math.max(prev.cacheTok, srvCache),
            outTok: Math.max(prev.outTok, srvOut),
            isPlanner: prev.isPlanner || isPlanner,
          });
        }
      }

      extractPathsFromRecord(rec, priorityPaths, filePaths, spawnedChildIds);
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  for (const step of plannerStepUsage.values()) {
    if (step.isPlanner) {
      plannerStepCount++;
    }
    effectiveTokens += step.inTok + step.outTok;
    cacheReadTokens += step.cacheTok;
    totalWithCacheTokens += step.inTok + step.cacheTok + step.outTok;
  }

  const mergedPaths = Array.from(new Set([...priorityPaths, ...filePaths])).slice(0, 24);

  return {
    cacheKey: `${Math.round(mtimeMs)}:${size}`,
    sessionId,
    product,
    title: title || `Session ${sessionId.slice(0, 8)}`,
    modelId,
    parentSessionId,
    spawnedChildIds: spawnedChildIds.size > 0 ? Array.from(spawnedChildIds) : undefined,
    effectiveTokens,
    totalWithCacheTokens,
    cacheReadTokens,
    plannerStepCount,
    observedPaths: mergedPaths,
    lastUpdatedIso,
    mtimeMs,
  };
}

/**
 * Resolves a project root directory for a list of observed file paths using:
 * 1. Longest-prefix match against currently open VS Code workspace folders
 * 2. Multi-ecosystem project root markers (`.git`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `.agents/`, etc.)
 */
export function resolveProjectRootForPaths(
  observedPaths: string[],
  openWorkspaceFolders: string[],
  projectRootCache: Map<string, string | null>
): { projectKey: string; projectName: string; projectPath: string; isCurrentWorkspace: boolean } | null {
  const normWorkspaces = openWorkspaceFolders
    .map((ws) => {
      const api = getPathApi(ws);
      return { raw: api.normalize(ws), norm: normalizeFsPath(ws), sep: api.sep };
    })
    .filter((w) => w.norm.length > 0)
    .sort((a, b) => b.norm.length - a.norm.length);

  // 1. Longest-prefix match against open workspaces
  for (const rawPath of observedPaths) {
    const normP = normalizeFsPath(rawPath);
    if (!normP) {
      continue;
    }
    for (const ws of normWorkspaces) {
      if (normP === ws.norm || normP.startsWith(ws.norm + ws.sep)) {
        const wsApi = getPathApi(ws.raw);
        return {
          projectKey: ws.norm,
          projectName: wsApi.basename(ws.raw) || ws.raw,
          projectPath: ws.raw,
          isCurrentWorkspace: true,
        };
      }
    }
  }

  // 2. Walk up to nearest project marker on disk (skipping system/skill/temp paths)
  for (const rawPath of observedPaths) {
    if (!rawPath || isIgnoredSystemPath(rawPath)) {
      continue;
    }
    const cleaned = cleanRawPathCandidate(rawPath);
    const api = getPathApi(cleaned);
    const resolved = api.normalize(cleaned);
    const startDir = api.extname(resolved) ? api.dirname(resolved) : resolved;
    const normStart = normalizeFsPath(startDir);
    if (projectRootCache.has(normStart)) {
      const cached = projectRootCache.get(normStart);
      if (cached) {
        const normCached = normalizeFsPath(cached);
        const isCurrent = normWorkspaces.some((w) => w.norm === normCached);
        const cachedApi = getPathApi(cached);
        return {
          projectKey: normCached,
          projectName: cachedApi.basename(cached) || cached,
          projectPath: cached,
          isCurrentWorkspace: isCurrent,
        };
      }
      continue;
    }

    let curr = startDir;
    let foundRoot: string | null = null;
    for (let depth = 0; depth < 8; depth++) {
      const baseLower = api.basename(curr).toLowerCase();
      if (CONTAINER_DIR_NAMES.has(baseLower)) {
        break;
      }
      try {
        for (const marker of PROJECT_MARKERS) {
          if (fs.existsSync(api.join(curr, marker))) {
            foundRoot = curr;
            break;
          }
        }
      } catch {
        // Ignore permission errors
      }
      if (foundRoot) {
        break;
      }
      const parent = api.dirname(curr);
      if (!parent || parent === curr) {
        break;
      }
      curr = parent;
    }

    projectRootCache.set(normStart, foundRoot);
    if (foundRoot) {
      const normFound = normalizeFsPath(foundRoot);
      const isCurrent = normWorkspaces.some((w) => w.norm === normFound);
      return {
        projectKey: normFound,
        projectName: api.basename(foundRoot) || foundRoot,
        projectPath: foundRoot,
        isCurrentWorkspace: isCurrent,
      };
    }
  }

  // 3. Smart folder fallback when a project has no marker file (or moved/deleted):
  // Walk up out of common subfolders (`src`, `backend`, `tests`, etc.) and pick the project folder.
  for (const rawPath of observedPaths) {
    if (!rawPath || isIgnoredSystemPath(rawPath)) {
      continue;
    }
    const cleaned = cleanRawPathCandidate(rawPath);
    const api = getPathApi(cleaned);
    const resolved = api.normalize(cleaned);
    let curr = api.extname(resolved) ? api.dirname(resolved) : resolved;
    const homeNorm = normalizeFsPath(os.homedir());
    for (let i = 0; i < 4; i++) {
      const base = api.basename(curr);
      const parent = api.dirname(curr);
      if (!parent || parent === curr || normalizeFsPath(curr) === homeNorm) {
        break;
      }
      if (COMMON_SUBFOLDER_NAMES.has(base.toLowerCase())) {
        curr = parent;
        continue;
      }
      break;
    }
    const baseName = api.basename(curr);
    const normCurr = normalizeFsPath(curr);
    if (
      baseName &&
      normCurr &&
      normCurr !== homeNorm &&
      !CONTAINER_DIR_NAMES.has(baseName.toLowerCase())
    ) {
      const isCurrent = normWorkspaces.some((w) => w.norm === normCurr);
      return {
        projectKey: normCurr,
        projectName: baseName,
        projectPath: curr,
        isCurrentWorkspace: isCurrent,
      };
    }
  }

  return null;
}

export interface ProjectStatsScannerOptions {
  geminiBaseDir?: string;
  antigravityDataDir?: string;
  customProductRoots?: Array<{ product: AntigravityProduct; rootDir: string }>;
  loadCache?: () => ProjectStatsCacheMap;
  saveCache?: (cache: ProjectStatsCacheMap) => void;
  logger?: (msg: string) => void;
}

export class ProjectStatsScanner {
  private readonly geminiBaseDir: string;
  private antigravityDataDir?: string;
  private readonly customProductRoots?: Array<{ product: AntigravityProduct; rootDir: string }>;
  private readonly saveCache?: (cache: ProjectStatsCacheMap) => void;
  private readonly logger?: (msg: string) => void;
  private cache: ProjectStatsCacheMap = {};
  private readonly projectRootMemo: Map<string, string | null> = new Map();
  private lastScannedEntries: CachedTranscriptStats[] = [];
  private lastScannedIso: string | null = null;
  private inFlightScan: Promise<CachedTranscriptStats[]> | null = null;

  constructor(options: ProjectStatsScannerOptions = {}) {
    this.geminiBaseDir = options.geminiBaseDir ?? path.join(os.homedir(), '.gemini');
    this.antigravityDataDir = options.antigravityDataDir?.trim() || undefined;
    this.customProductRoots = options.customProductRoots;
    this.saveCache = options.saveCache;
    this.logger = options.logger;
    if (options.loadCache) {
      try {
        const loaded = options.loadCache();
        if (loaded && typeof loaded === 'object') {
          this.cache = { ...loaded };
        }
      } catch {
        this.cache = {};
      }
    }
  }

  public setAntigravityDataDir(dir: string): void {
    const clean = (dir || '').trim() || undefined;
    if (clean !== this.antigravityDataDir) {
      this.antigravityDataDir = clean;
      this.lastScannedIso = null;
    }
  }

  public getCacheSize(): number {
    return Object.keys(this.cache).length;
  }

  public async scanAllProducts(force: boolean = false): Promise<CachedTranscriptStats[]> {
    if (this.inFlightScan) {
      return this.inFlightScan;
    }
    if (!force && this.lastScannedEntries.length > 0 && this.lastScannedIso) {
      const age = Date.now() - Date.parse(this.lastScannedIso);
      if (age < 20_000) {
        return this.lastScannedEntries;
      }
    }

    this.inFlightScan = this.executeScan().finally(() => {
      this.inFlightScan = null;
    });
    return this.inFlightScan;
  }

  private resolveProductRoots(): Array<{ product: AntigravityProduct; rootDir: string }> {
    if (this.customProductRoots) {
      return this.customProductRoots;
    }
    const roots: Array<{ product: AntigravityProduct; rootDir: string }> = [];
    const seen = new Set<string>();
    const addRoot = (product: AntigravityProduct, rootDir: string): void => {
      const norm = normalizeFsPath(rootDir);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        roots.push({ product, rootDir });
      }
    };

    if (this.antigravityDataDir) {
      addRoot('antigravity', this.antigravityDataDir);
      const customParent = path.dirname(this.antigravityDataDir);
      addRoot('antigravity-cli', path.join(customParent, 'antigravity-cli'));
      addRoot('antigravity-ide', path.join(customParent, 'antigravity-ide'));
    }
    for (const product of PRODUCTS) {
      addRoot(product, path.join(this.geminiBaseDir, product));
    }
    return roots;
  }

  private async executeScan(): Promise<CachedTranscriptStats[]> {
    const productRoots = this.resolveProductRoots();

    const candidates: Array<{
      product: AntigravityProduct;
      sessionId: string;
      filePath: string;
      mtimeMs: number;
      size: number;
    }> = [];

    for (const { product, rootDir } of productRoots) {
      const brainDir = path.join(rootDir, 'brain');
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      const concurrency = 16;
      for (let i = 0; i < dirs.length; i += concurrency) {
        const slice = dirs.slice(i, i + concurrency);
        const batch = await Promise.all(
          slice.map(async (sessionId) => {
            const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
            // Prefer compact transcript.jsonl for fast full-history scanning; fallback to transcript_full.jsonl
            const compactPath = path.join(logsDir, 'transcript.jsonl');
            const fullPath = path.join(logsDir, 'transcript_full.jsonl');
            for (const candidatePath of [compactPath, fullPath]) {
              try {
                const st = await fs.promises.stat(candidatePath);
                if (st.isFile() && st.size > 0) {
                  return {
                    product,
                    sessionId,
                    filePath: candidatePath,
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                  };
                }
              } catch {
                // Try next
              }
            }
            return null;
          })
        );
        for (const item of batch) {
          if (item) {
            candidates.push(item);
          }
        }
      }
    }

    let cacheHits = 0;
    let cacheMisses = 0;
    let cacheDirty = false;
    const seenPaths = new Set<string>();
    const results: CachedTranscriptStats[] = [];

    const concurrency = 8;
    for (let i = 0; i < candidates.length; i += concurrency) {
      const slice = candidates.slice(i, i + concurrency);
      const parsed = await Promise.all(
        slice.map(async (c) => {
          seenPaths.add(c.filePath);
          const expectedKey = `${Math.round(c.mtimeMs)}:${c.size}`;
          const cached = this.cache[c.filePath];
          if (cached && cached.cacheKey === expectedKey) {
            cacheHits++;
            return cached;
          }
          cacheMisses++;
          try {
            const stats = await streamTranscriptUsage(
              c.filePath,
              c.sessionId,
              c.product,
              c.mtimeMs,
              c.size
            );
            this.cache[c.filePath] = stats;
            cacheDirty = true;
            return stats;
          } catch {
            return null;
          }
        })
      );
      for (const item of parsed) {
        if (item) {
          results.push(item);
        }
      }
    }

    // Prune deleted files from cache
    for (const key of Object.keys(this.cache)) {
      if (!seenPaths.has(key)) {
        delete this.cache[key];
        cacheDirty = true;
      }
    }

    if (cacheDirty) {
      try {
        this.saveCache?.(this.cache);
      } catch {
        // Ignore persistence errors
      }
    }

    this.lastScannedEntries = results;
    this.lastScannedIso = new Date().toISOString();
    this.logger?.(
      `[ProjectStats] Scanned ${results.length} sessions (cacheHits=${cacheHits}, cacheMisses=${cacheMisses})`
    );
    return results;
  }

  /**
   * Aggregates scanned transcripts into ranked projects with period filter, metric selection,
   * automatic subagent -> parent project roll-up, and current workspace pinning.
   */
  public buildSnapshot(options: {
    period: ProjectStatsPeriod;
    metric: ProjectStatsMetric;
    lockToCurrentProject: boolean;
    openWorkspaceFolders: string[];
    conversationMeta?: Map<string, LocalConversationMeta>;
    nowMs?: number;
    loading?: boolean;
  }): ProjectStatsSnapshot {
    const nowMs = options.nowMs ?? Date.now();
    const cutoffMs =
      options.period === 'today'
        ? new Date(nowMs).setHours(0, 0, 0, 0)
        : options.period === '7d'
        ? nowMs - 7 * 24 * 60 * 60 * 1000
        : 0;

    // Build session lookup + parent reverse map from spawnedChildIds across ALL entries
    const entryBySessionId = new Map<string, CachedTranscriptStats>();
    const inferredParentByChild = new Map<string, string>();
    for (const item of this.lastScannedEntries) {
      const existing = entryBySessionId.get(item.sessionId);
      if (!existing || item.effectiveTokens > existing.effectiveTokens) {
        entryBySessionId.set(item.sessionId, item);
      }
      if (Array.isArray(item.spawnedChildIds)) {
        for (const cid of item.spawnedChildIds) {
          if (cid && cid !== item.sessionId && !inferredParentByChild.has(cid)) {
            inferredParentByChild.set(cid, item.sessionId);
          }
        }
      }
    }

    // Resolve each session's direct project
    const directProjectBySession = new Map<
      string,
      { projectKey: string; projectName: string; projectPath: string; isCurrentWorkspace: boolean }
    >();

    const resolveParentId = (sessionId: string): string | null => {
      const metaParent = options.conversationMeta?.get(sessionId)?.parentConversationId;
      if (metaParent && metaParent !== sessionId) {
        return metaParent;
      }
      const entryParent = entryBySessionId.get(sessionId)?.parentSessionId;
      if (entryParent && entryParent !== sessionId) {
        return entryParent;
      }
      const spawnedBy = inferredParentByChild.get(sessionId);
      if (spawnedBy && spawnedBy !== sessionId) {
        return spawnedBy;
      }
      return null;
    };

    const resolveSessionProject = (
      sessionId: string,
      visited: Set<string> = new Set()
    ): { projectKey: string; projectName: string; projectPath: string; isCurrentWorkspace: boolean } => {
      if (directProjectBySession.has(sessionId)) {
        return directProjectBySession.get(sessionId)!;
      }
      if (visited.has(sessionId)) {
        return {
          projectKey: '__unknown__',
          projectName: '기타 / 미분류',
          projectPath: '',
          isCurrentWorkspace: false,
        };
      }
      visited.add(sessionId);

      // 1. Subagent roll-up: inherit parent/root project first!
      const parentId = resolveParentId(sessionId);
      if (parentId) {
        const parentProj = resolveSessionProject(parentId, visited);
        if (parentProj.projectKey !== '__unknown__') {
          directProjectBySession.set(sessionId, parentProj);
          return parentProj;
        }
      }

      // 2. Local RPC metadata workspacePath
      const meta = options.conversationMeta?.get(sessionId);
      const candidatePaths: string[] = [];
      if (meta?.workspacePath) {
        candidatePaths.push(meta.workspacePath);
      }
      const entry = entryBySessionId.get(sessionId);
      if (entry) {
        candidatePaths.push(...entry.observedPaths);
      }

      const matched = resolveProjectRootForPaths(
        candidatePaths,
        options.openWorkspaceFolders,
        this.projectRootMemo
      );
      if (matched) {
        directProjectBySession.set(sessionId, matched);
        return matched;
      }

      if (meta?.projectId) {
        const fromId = {
          projectKey: `project:${meta.projectId}`,
          projectName: meta.projectId,
          projectPath: meta.workspacePath || '',
          isCurrentWorkspace: false,
        };
        directProjectBySession.set(sessionId, fromId);
        return fromId;
      }

      const fallback = {
        projectKey: '__unknown__',
        projectName: '기타 / 미분류',
        projectPath: '',
        isCurrentWorkspace: false,
      };
      directProjectBySession.set(sessionId, fallback);
      return fallback;
    };

    const projectBuckets = new Map<
      string,
      {
        projectKey: string;
        projectName: string;
        projectPath: string;
        isCurrentWorkspace: boolean;
        sessionCount: number;
        subagentSessionCount: number;
        effectiveTokens: number;
        totalWithCacheTokens: number;
        subagentEffectiveTokens: number;
        lastMtimeMs: number;
        lastUpdatedIso: string;
        conversations: ProjectConversationItem[];
      }
    >();

    // Ensure current open workspace appears even if 0 conversations yet
    const primaryWs = options.openWorkspaceFolders[0] ?? null;
    if (primaryWs) {
      const normWs = normalizeFsPath(primaryWs);
      projectBuckets.set(normWs, {
        projectKey: normWs,
        projectName: path.basename(primaryWs) || primaryWs,
        projectPath: path.normalize(primaryWs),
        isCurrentWorkspace: true,
        sessionCount: 0,
        subagentSessionCount: 0,
        effectiveTokens: 0,
        totalWithCacheTokens: 0,
        subagentEffectiveTokens: 0,
        lastMtimeMs: 0,
        lastUpdatedIso: new Date(nowMs).toISOString(),
        conversations: [],
      });
    }

    // Iterate deduplicated `entryBySessionId.values()` so a session present in multiple
    // product roots or path aliases is NEVER double-counted!
    for (const item of entryBySessionId.values()) {
      if (cutoffMs > 0 && item.mtimeMs < cutoffMs) {
        continue;
      }
      if (item.effectiveTokens <= 0 && item.totalWithCacheTokens <= 0) {
        continue;
      }

      const parentId = resolveParentId(item.sessionId);
      const isSubagent = Boolean(parentId);
      const proj = resolveSessionProject(item.sessionId);

      if (options.lockToCurrentProject && !proj.isCurrentWorkspace) {
        continue;
      }

      let bucket = projectBuckets.get(proj.projectKey);
      if (!bucket) {
        bucket = {
          projectKey: proj.projectKey,
          projectName: proj.projectName,
          projectPath: proj.projectPath,
          isCurrentWorkspace: proj.isCurrentWorkspace,
          sessionCount: 0,
          subagentSessionCount: 0,
          effectiveTokens: 0,
          totalWithCacheTokens: 0,
          subagentEffectiveTokens: 0,
          lastMtimeMs: 0,
          lastUpdatedIso: item.lastUpdatedIso,
          conversations: [],
        };
        projectBuckets.set(proj.projectKey, bucket);
      }

      bucket.sessionCount += 1;
      if (isSubagent) {
        bucket.subagentSessionCount += 1;
        bucket.subagentEffectiveTokens += item.effectiveTokens;
      }
      bucket.effectiveTokens += item.effectiveTokens;
      bucket.totalWithCacheTokens += item.totalWithCacheTokens;
      if (item.mtimeMs >= bucket.lastMtimeMs) {
        bucket.lastMtimeMs = item.mtimeMs;
        bucket.lastUpdatedIso = item.lastUpdatedIso;
      }

      const metaTitle = options.conversationMeta?.get(item.sessionId)?.title;
      bucket.conversations.push({
        sessionId: item.sessionId,
        title: metaTitle || item.title,
        product: item.product,
        isSubagent,
        parentSessionId: parentId,
        modelId: item.modelId,
        effectiveTokens: item.effectiveTokens,
        totalWithCacheTokens: item.totalWithCacheTokens,
        cacheReadTokens: item.cacheReadTokens,
        plannerStepCount: item.plannerStepCount,
        lastUpdatedIso: item.lastUpdatedIso,
        mtimeMs: item.mtimeMs,
      });
    }

    const rows: ProjectStatsRow[] = Array.from(projectBuckets.values())
      .map((b) => {
        b.conversations.sort((a, b2) => b2.mtimeMs - a.mtimeMs);
        const subSharePct =
          b.effectiveTokens > 0
            ? Math.round((b.subagentEffectiveTokens / b.effectiveTokens) * 100)
            : 0;
        return {
          projectKey: b.projectKey,
          projectName: b.projectName,
          projectPath: b.projectPath,
          isCurrentWorkspace: b.isCurrentWorkspace,
          sessionCount: b.sessionCount,
          subagentSessionCount: b.subagentSessionCount,
          effectiveTokens: b.effectiveTokens,
          totalWithCacheTokens: b.totalWithCacheTokens,
          subagentEffectiveTokens: b.subagentEffectiveTokens,
          subagentSharePct: subSharePct,
          lastUpdatedIso: b.lastUpdatedIso,
          recentConversations: b.conversations.slice(0, 10),
        };
      })
      .sort((a, b) => {
        // Pin current workspace strictly at top
        if (a.isCurrentWorkspace !== b.isCurrentWorkspace) {
          return a.isCurrentWorkspace ? -1 : 1;
        }
        const valA =
          options.metric === 'total_with_cache' ? a.totalWithCacheTokens : a.effectiveTokens;
        const valB =
          options.metric === 'total_with_cache' ? b.totalWithCacheTokens : b.effectiveTokens;
        return valB - valA;
      });

    return {
      loading: Boolean(options.loading),
      period: options.period,
      metric: options.metric,
      lockToCurrentProject: options.lockToCurrentProject,
      currentWorkspacePath: primaryWs,
      projects: rows,
      lastScannedIso: this.lastScannedIso,
    };
  }
}
