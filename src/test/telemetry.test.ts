import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import * as net from 'node:net';
import * as vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { IncrementalLogTailer } from '../telemetry/IncrementalLogTailer';
import {
  StepParserAndTokenizer,
  classifyStepSeverity,
  extractPrintableUtf8FromPb,
  stripToolResultTimestampHeaders,
  summarizeThinkingDeterministically,
} from '../telemetry/StepParserAndTokenizer';
import { MultiSessionTracker } from '../telemetry/MultiSessionTracker';
import {
  ContextSaturationGuard,
  computeSublinearThresholds,
  resolveModelSpec,
} from '../telemetry/ContextSaturationGuard';
import {
  LocalQuotaClient,
  areQuotaSnapshotsSameAccount,
  buildAntigravityExtraCredits,
  buildQuotaSnapshotFromAgyPayloads,
  classifyCliFailure,
  decodeJsonObjectFromOutput,
  formatQuotaDisplayPct,
  formatResetCountdown,
  isQuotaExhausted,
  isWeeklyBottleneckForBuckets,
  mergeAgyModelsIntoGroups,
  mergeHubRpcAndCliQuota,
  normalizeIsoTimestamp,
  parseAgyCreditsJson,
  parseAgyModelsOutput,
  parseAgyUsageGroups,
  parseAgyUsageJson,
  parseGetUserStatusResponse,
  parseLanguageServerCommandLine,
  resolveAgyBinary,
  runAgySubprocess,
  selectPrimaryQuotaBucket,
  syncBucketDisplayNamesWithGroups,
} from '../telemetry/LocalQuotaClient';
import {
  LocalAntigravityServerClient,
  decodeFileUriToPath,
  detectRemoteEnvironment,
  expandHomeTilde,
  isMismatchedPlatformPath,
  parseConversationTreeMetadataResponse,
  parseDaemonMetadataJson,
  parseGetAvailableModelsResponse,
  parseReadProjectsResponse,
  parseSsListeningPortsOutput,
  readConversationSummariesFromSqliteDb,
  resolveAntigravityDataDir,
} from '../telemetry/LocalAntigravityServer';
import { ProjectScanScheduler } from '../telemetry/ProjectScanScheduler';
import {
  ProjectStatsCacheMap,
  ProjectStatsScanner,
  isIgnoredSystemPath,
  streamTranscriptUsage,
} from '../telemetry/ProjectStatsScanner';
import {
  buildSafeHooksJsonTemplate,
  buildStandaloneCliStatuslineScript,
  executeStopHookHandler,
  formatCliStatuslineFromStdinJson,
  writeFileWithMandatoryBackup,
} from '../telemetry/CliStatuslineFormatter';

describe('Phase 2 & 4 Unit Tests: Antigravity Live Token & Thought-Step HUD', () => {
  it('1. IncrementalLogTailer reads only newly appended byte chunks and handles truncation/rotation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-tailer-'));
    const sessionDir = path.join(tmpDir, 'brain', 'session-1', '.system_generated', 'logs');
    fs.mkdirSync(sessionDir, { recursive: true });
    const filePath = path.join(sessionDir, 'transcript_full.jsonl');

    const line1 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Hello world' });
    fs.writeFileSync(filePath, line1 + '\n', 'utf8');

    const tailer = new IncrementalLogTailer({ antigravityRootDir: tmpDir, debounceMs: 50 });
    const batch1 = await tailer.readIncrementalChunk('session-1', filePath, true);
    assert.ok(batch1, 'First batch should be returned');
    assert.equal(batch1.lines.length, 1);
    assert.equal(batch1.byteOffsetStart, 0);
    assert.ok(batch1.byteOffsetEnd > 0);

    const firstEndOffset = tailer.getLastByteOffset(filePath);

    // Append second line and partial third line without newline
    const line2 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: 'Checking files',
    });
    const partialLine3 = '{"step_index":2,"type":"GENERIC","content":"Partial 한국어 ';
    fs.appendFileSync(filePath, line2 + '\n' + partialLine3, 'utf8');

    const batch2 = await tailer.readIncrementalChunk('session-1', filePath, false);
    assert.ok(batch2, 'Second batch should read only newly appended bytes');
    assert.equal(batch2.byteOffsetStart, firstEndOffset);
    assert.equal(batch2.lines.length, 1);
    assert.ok(batch2.lines[0].includes('Checking files'));

    // Complete the partial third line
    fs.appendFileSync(filePath, '완성"}\n', 'utf8');
    const batch3 = await tailer.readIncrementalChunk('session-1', filePath, false);
    assert.ok(batch3, 'Third batch should complete buffered UTF-8 line');
    assert.equal(batch3.lines.length, 1);
    assert.ok(batch3.lines[0].includes('Partial 한국어 완성'));

    // Truncate / rotate file
    fs.writeFileSync(filePath, line1 + '\n', 'utf8');
    const batch4 = await tailer.readIncrementalChunk('session-1', filePath, false);
    assert.ok(batch4, 'Should detect truncation and reset offset to 0');
    assert.equal(batch4.isResetOrRotated, true);
    assert.equal(batch4.byteOffsetStart, 0);

    tailer.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('2. StepParserAndTokenizer classifies all 5 step categories and separates stepDelta, activeContext, and sessionCumulative tokens', () => {
    const parser = new StepParserAndTokenizer({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-03T08:00:00Z',
        content: '<USER_REQUEST>\n@[src/app.ts] Fix the bug\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-03T08:00:02Z',
        input_tokens: 4200,
        cache_read_tokens: 1800,
        output_tokens: 150,
        thinking: 'I need to read src/app.ts first to inspect the bug.',
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: 'c:\\workspace\\src\\app.ts' },
          },
        ],
        content: 'Reading src/app.ts now.',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-03T08:00:04Z',
        content: 'Showing lines 1-50 of 50\nconst x = 1;\n'.repeat(40),
      }),
    ];

    const emitted = parser.ingestJsonlLines('session-a', lines, true, false);
    assert.equal(emitted.length, 5);

    const categories = emitted.map((e) => e.category);
    assert.deepEqual(categories, [
      'USER_PROMPT',
      'THOUGHT',
      'TOOL_CALL',
      'ASSISTANT_OUTPUT',
      'TOOL_RESULT',
    ]);

    assert.ok(emitted[0].title.includes('Prompt #1'));
    assert.ok(emitted[0].title.includes('app.ts'));
    assert.equal(emitted[1].title, 'Thought #1');
    assert.equal(emitted[2].title, 'Tool: read_file (app.ts)');
    assert.equal(emitted[3].title, 'Output #1');
    assert.ok(emitted[4].title.includes('Result: read_file'));

    const stateAfterSessionA = parser.getState();
    assert.equal(stateAfterSessionA.turnCount, 1);
    assert.equal(stateAfterSessionA.serverLastInputTokens, 4200);
    assert.equal(stateAfterSessionA.serverLastCacheReadTokens, 1800);
    assert.equal(stateAfterSessionA.cacheHitRatePct, 30);

    const step2Delta = emitted[4].stepDeltaTokens;
    const retainedOut = 150 - (emitted[1].hiddenThoughtTokens ?? 0);
    assert.equal(stateAfterSessionA.stepDeltaTokens, step2Delta);
    assert.equal(stateAfterSessionA.activeContextTokens, 6000 + retainedOut + step2Delta);

    const cumAfterA = stateAfterSessionA.sessionCumulativeTokens;
    assert.ok(cumAfterA > 0);

    const sessionBLine = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: 'New conversation prompt',
    });
    parser.ingestJsonlLines('session-b', [sessionBLine], true, false);
    const stateAfterSessionB = parser.getState();

    assert.equal(stateAfterSessionB.sessionId, 'session-b');
    assert.ok(
      stateAfterSessionB.activeContextTokens < stateAfterSessionA.activeContextTokens,
      'Active context must reset on new session'
    );
    assert.ok(
      stateAfterSessionB.sessionCumulativeTokens > cumAfterA,
      'Session cumulative tokens must continue accumulating across sessions until manual reset'
    );

    parser.resetSessionCumulativeTokens();
    assert.equal(parser.getState().sessionCumulativeTokens, 0);
  });

  it('3. extractPrintableUtf8FromPb extracts readable UTF-8 sequences and filters binary noise', () => {
    const headerNoise = Buffer.from([0x08, 0x96, 0x01, 0x12, 0x00, 0x03, 0x01]);
    const textChunk1 = Buffer.from('System instruction: Follow strict TypeScript rules.', 'utf8');
    const midNoise = Buffer.from([0x00, 0x01, 0x02, 0x00]);
    const textChunk2 = Buffer.from('사용자 프롬프트 및 사고과정 토큰 테스트', 'utf8');
    const combined = Buffer.concat([headerNoise, textChunk1, midNoise, textChunk2]);

    const res = extractPrintableUtf8FromPb(combined, 4);
    assert.ok(res.extractedText.includes('System instruction'));
    assert.ok(res.extractedText.includes('사용자 프롬프트'));
    assert.ok(res.extractedBytes >= textChunk1.length + textChunk2.length);
  });

  it('4. ContextSaturationGuard transitions normal -> warning -> danger on token and turn thresholds', () => {
    const guard = new ContextSaturationGuard({
      warningThresholdTokens: 150_000,
      dangerThresholdTokens: 200_000,
      turnWarningThreshold: 30,
    });

    const normal = guard.evaluate(10, 45_000);
    assert.equal(normal.level, 'normal');
    assert.equal(normal.prefixClearingRisk, false);

    const turnWarn = guard.evaluate(31, 45_000);
    assert.equal(turnWarn.level, 'warning');
    assert.equal(turnWarn.prefixClearingRisk, true);
    assert.equal(guard.shouldNotifyTransition('sess-1', turnWarn), true);
    assert.equal(guard.shouldNotifyTransition('sess-1', turnWarn), false);

    const tokenWarn = guard.evaluate(12, 165_000);
    assert.equal(tokenWarn.level, 'warning');

    const tokenDanger = guard.evaluate(15, 210_000);
    assert.equal(tokenDanger.level, 'danger');
    assert.equal(guard.shouldNotifyTransition('sess-1', tokenDanger), true);
  });

  it('5. LocalQuotaClient parses command-line flags, GetUserStatus responses, and degrades gracefully', () => {
    const cmdLine =
      '"C:\\Users\\alice\\.gemini\\antigravity\\bin\\language_server_windows_x64.exe" --csrf_token "secret-csrf-123" --extension_server_port 54321 --app_data_dir "C:\\Users\\alice\\.gemini\\antigravity"';
    const parsedCmd = parseLanguageServerCommandLine(4321, cmdLine);
    assert.ok(parsedCmd);
    assert.equal(parsedCmd.pid, 4321);
    assert.equal(parsedCmd.csrfToken, 'secret-csrf-123');
    assert.equal(parsedCmd.extensionServerPort, 54321);

    const nowMs = Date.parse('2026-11-03T09:00:00Z');
    const mockApiResponse = {
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini 4 Argon (High)',
              modelOrAlias: { model: 'gemini-4-argon' },
              quotaInfo: {
                remainingFraction: 0.86,
                resetTime: '2026-11-03T12:30:00Z',
              },
            },
          ],
        },
      },
    };

    const snapshot = parseGetUserStatusResponse(mockApiResponse, nowMs);
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.primaryRemainingPct, 86);
    assert.equal(snapshot.primaryResetCountdown, '3h 30m');

    const fallback = parseGetUserStatusResponse(null, nowMs);
    assert.equal(fallback.available, false);
    assert.equal(fallback.primaryLabel, 'Quota: N/A');
    assert.equal(formatResetCountdown(undefined, nowMs), 'N/A');
  });

  it('6. CliStatuslineFormatter formats agy stdin JSON with model/countdown, enforces Stop hook {"decision":"stop"}, and creates non-overwriting timestamped .bak backups', () => {
    const nowMs = Date.parse('2026-12-01T09:00:00Z');
    const statusLine = formatCliStatuslineFromStdinJson(
      JSON.stringify({
        model: 'gemini-4-neon-high',
        context_window: {
          total_input_tokens: 41200,
          total_output_tokens: 3800,
          used_percentage: 22.5,
        },
        quota: {
          remaining_percentage: 86,
          reset_time: '2026-12-01T12:30:00Z',
        },
      }),
      nowMs
    );
    assert.ok(statusLine.includes('Gemini 4 Neon'));
    assert.ok(statusLine.includes('41.2k in'));
    assert.ok(statusLine.includes('3.8k out'));
    assert.ok(statusLine.includes('86%'));
    assert.ok(statusLine.includes('3h 30m'));

    // Untouched 100% quota prints "사용 전"
    const unusedStatusLine = formatCliStatuslineFromStdinJson(
      JSON.stringify({
        model: 'claude-opus-5-5-high',
        context_window: { total_input_tokens: 1000, total_output_tokens: 200 },
        quota: { remaining_percentage: 100, reset_time: '2026-12-01T14:00:00Z' },
      }),
      nowMs
    );
    assert.ok(unusedStatusLine.includes('사용 전'));

    const stopHookResult = executeStopHookHandler(
      '{"conversationId":"123","terminationReason":"NO_TOOL_CALL"}'
    );
    assert.equal(stopHookResult.exitCode, 0);
    assert.deepEqual(JSON.parse(stopHookResult.stdout), { decision: 'stop' });

    const hooksJson = JSON.parse(
      buildSafeHooksJsonTemplate('/home/user/.gemini/config/stop-hook-hud.mjs')
    );
    assert.ok(hooksJson['antigravity-token-hud'].Stop[0].command.includes('stop-hook-hud.mjs'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-cli-'));
    const targetFile = path.join(tmpDir, 'statusline-hud.mjs');
    fs.writeFileSync(targetFile, 'old-content-1', 'utf8');

    const fixedDate = new Date(2026, 11, 1, 17, 45, 30);
    const writeRes1 = writeFileWithMandatoryBackup(targetFile, 'new-content-1', fixedDate);
    assert.ok(writeRes1.backupPath);
    assert.match(writeRes1.backupPath, /statusline-hud\.mjs\.\d{8}-\d{6}\.bak$/);
    assert.equal(fs.readFileSync(writeRes1.backupPath, 'utf8'), 'old-content-1');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'new-content-1');

    // Second backup at exact same second must NOT overwrite the first .bak!
    const writeRes2 = writeFileWithMandatoryBackup(targetFile, 'new-content-2', fixedDate);
    assert.ok(writeRes2.backupPath);
    assert.notEqual(writeRes2.backupPath, writeRes1.backupPath);
    assert.equal(fs.readFileSync(writeRes1.backupPath, 'utf8'), 'old-content-1');
    assert.equal(fs.readFileSync(writeRes2.backupPath, 'utf8'), 'new-content-1');

    // Execute generated standalone script end-to-end with Node
    const scriptContent = buildStandaloneCliStatuslineScript();
    fs.writeFileSync(targetFile, scriptContent, 'utf8');
    const cliOut = execFileSync(process.execPath, [targetFile], {
      input: JSON.stringify({
        model: 'gemini-4-neon-high',
        context_window: { total_input_tokens: 180000, total_output_tokens: 5000 },
        quota: { remaining_percentage: 72, reset_time: '2099-01-01T00:00:00Z' },
      }),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ok(cliOut.includes('gemini-4-neon-high'));
    assert.ok(cliOut.includes('180.0k in'));
    assert.ok(cliOut.includes('72%'));

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('7. classifyStepSeverity assigns low / medium / spike badge colors accurately', () => {
    assert.equal(classifyStepSeverity(120), 'low');
    assert.equal(classifyStepSeverity(840), 'medium');
    assert.equal(classifyStepSeverity(3200), 'spike');
  });

  it('8. StepParserAndTokenizer applies tokenCalibrationFactor and accounts for <truncated N bytes> markers in compact transcript.jsonl', () => {
    const parser1 = new StepParserAndTokenizer({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });
    const parserCalibrated = new StepParserAndTokenizer({
      tokenCalibrationFactor: 1.5,
      systemPromptBaselineTokens: 4000,
    });

    const sampleText = 'function calculateTotalTokens(input, output) { return input + output; }';
    const baseCount = parser1.countTokens(sampleText);
    const calibratedCount = parserCalibrated.countTokens(sampleText);
    assert.equal(calibratedCount, Math.round(baseCount * 1.5));

    const truncatedText = 'Short header\n<truncated 3800 bytes>\nShort footer';
    const countWithTruncated = parser1.countTokens(truncatedText);
    assert.ok(
      countWithTruncated >= 1000,
      `Expected truncated 3800 bytes to add ~1000 tokens, got ${countWithTruncated}`
    );
  });

  it('9. End-to-End empirical verification against live local ~/.gemini/antigravity/brain transcript', async () => {
    const realRoot = path.join(os.homedir(), '.gemini', 'antigravity');
    const tailer = new IncrementalLogTailer({ antigravityRootDir: realRoot });
    const latest = tailer.findLatestSessionTranscript();
    if (latest && fs.existsSync(latest.filePath)) {
      const parser = new StepParserAndTokenizer({
        tokenCalibrationFactor: 1.0,
        systemPromptBaselineTokens: 4000,
        antigravityRootDir: realRoot,
      });
      const batch = await tailer.readIncrementalChunk(latest.sessionId, latest.filePath, true);
      assert.ok(batch && batch.lines.length > 0, 'Should read lines from live Antigravity session');
      const events = parser.ingestJsonlLines(latest.sessionId, batch.lines, true, false);
      assert.ok(events.length > 0, 'Should emit classified step events from live session');
      const state = parser.getState();
      assert.ok(state.activeContextTokens > 4000, 'Live activeContextTokens should exceed baseline');
      assert.ok(state.sessionCumulativeTokens > 0, 'Live sessionCumulativeTokens should be positive');
    }
    tailer.stop();
  });
});

describe('v2.0 QuotaHub 1:1 Port Tests (agy CLI, normalization, bottleneck, auth kill)', () => {
  it('10. Parses agy /usage JSON, handles 0% null remaining_fraction, 100% "사용 전", Epoch 0 discard, and TSV fallback', () => {
    const nowMs = Date.parse('2026-12-01T10:00:00Z');
    const payload = {
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: '5-hour limit',
                  window: '5h',
                  remaining_fraction: 0.86,
                  reset_time: '2026-12-01T13:30:00Z',
                },
                {
                  id: 'gemini-weekly',
                  name: 'Weekly limit',
                  window: 'weekly',
                  remaining_fraction: 0.9997, // rounds to 100.0% -> unused full!
                  reset_time: '2026-12-08T10:00:00Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5, GPT-OSS-120B',
              buckets: [
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit',
                  remaining_fraction: null, // omitted/null with reset_time => 0.0%!
                  reset_time: '2026-12-01T12:00:00Z',
                },
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit',
                  remaining_fraction: 0.12,
                  reset_time: '1970-01-01T00:00:00Z', // Epoch 0 must be discarded!
                },
              ],
            },
          ],
        },
      },
    };

    const buckets = parseAgyUsageJson(payload, nowMs);
    assert.equal(buckets.length, 4);

    const gem5h = buckets.find((b) => b.bucketId === 'ag-gemini-5h')!;
    assert.equal(gem5h.remainingPct, 86);
    assert.equal(gem5h.windowType, 'ROLLING_5H');
    assert.equal(gem5h.isUnusedFull, false);
    assert.equal(gem5h.resetCountdown, '3h 30m');

    const gem7d = buckets.find((b) => b.bucketId === 'ag-gemini-weekly')!;
    assert.equal(gem7d.remainingPct, 100);
    assert.equal(gem7d.isUnusedFull, true);
    assert.equal(gem7d.resetAt, null);
    assert.equal(gem7d.resetCountdown, '사용 전');

    const p3_5h = buckets.find((b) => b.bucketId === 'ag-3p-5h')!;
    assert.equal(p3_5h.remainingPct, 0);
    assert.equal(p3_5h.windowType, 'ROLLING_5H');

    const p3_7d = buckets.find((b) => b.bucketId === 'ag-3p-weekly')!;
    assert.equal(p3_7d.remainingPct, 12);
    assert.equal(p3_7d.windowType, 'WEEKLY_7D');
    assert.equal(p3_7d.resetAt, null, 'Epoch 0 timestamp must be discarded');

    // Pre-2000 & bare date timestamp rejection
    assert.equal(normalizeIsoTimestamp('1999-12-31T23:59:59Z'), null);
    assert.equal(normalizeIsoTimestamp('2026-12-01'), null);
    assert.equal(normalizeIsoTimestamp(0), null);
    assert.ok(normalizeIsoTimestamp(1796119200));

    // TSV fallback when command.data.groups is absent
    const tsvBuckets = parseAgyUsageJson(
      {
        status: 'SUCCESS',
        response:
          'Gemini Models\t5-hour limit\t82%\t2026-12-01T14:00:00Z\nClaude\tWeekly limit\t100%\t2026-12-08T10:00:00Z',
      },
      nowMs
    );
    assert.equal(tsvBuckets.length, 2);
    assert.equal(tsvBuckets[0].bucketId, 'ag-gemini-5h');
    assert.equal(tsvBuckets[0].remainingPct, 82);
    assert.equal(tsvBuckets[1].bucketId, 'ag-3p-weekly');
    assert.equal(tsvBuckets[1].isUnusedFull, true);
    assert.equal(tsvBuckets[1].resetAt, null);
  });

  it('11. Dynamically normalizes ag-3p ("Claude/GPT" -> "Claude" after GPT-OSS retirement via agy models) and prioritizes weekly <= 15% bottleneck', () => {
    const nowMs = Date.parse('2026-12-01T10:00:00Z');
    const usagePayload = {
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [
                { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-01T14:00:00Z' },
                { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.85, reset_time: '2026-12-06T10:00:00Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5, GPT-OSS-120B',
              buckets: [
                { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.78, reset_time: '2026-12-01T13:00:00Z' },
                { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.12, reset_time: '2026-12-05T10:00:00Z' },
              ],
            },
          ],
        },
      },
    };

    // Before agy models cross-check: description still mentions GPT-OSS -> "Claude/GPT"
    const rawGroups = parseAgyUsageGroups(usagePayload);
    assert.equal(rawGroups.find((g) => g.groupId === 'ag-3p')?.groupName, 'Claude/GPT');

    // Authoritative `agy models` output has only Gemini 4 Neon & Claude Opus 5.5 (GPT-OSS retired!)
    const modelsCatalog = parseAgyModelsOutput(
      'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n'
    );
    assert.equal(modelsCatalog.length, 2);
    assert.deepEqual(modelsCatalog[0].effortVariants, ['High', 'XHigh']);

    const mergedGroups = mergeAgyModelsIntoGroups(rawGroups, modelsCatalog);
    assert.equal(mergedGroups.find((g) => g.groupId === 'ag-3p')?.groupName, 'Claude');

    const rawBuckets = parseAgyUsageJson(usagePayload, nowMs);
    const syncedBuckets = syncBucketDisplayNamesWithGroups(rawBuckets, mergedGroups);
    assert.ok(
      syncedBuckets.filter((b) => b.bucketId.startsWith('ag-3p')).every((b) => !b.displayName.includes('GPT'))
    );

    // Build full snapshot with activeModelId = claude-opus-5-5-high -> weekly 12% <= 15% MUST be primary bottleneck!
    const snap = buildQuotaSnapshotFromAgyPayloads({
      usagePayload,
      modelsCatalog,
      remainingCredits: 420,
      activeModelId: 'claude-opus-5-5-high',
      nowMs,
    });
    assert.ok(snap);
    assert.equal(snap.primaryLabel, 'Claude');
    assert.equal(snap.primaryRemainingPct, 12);
    assert.equal(snap.primaryWindowType, 'WEEKLY_7D');
    assert.equal(snap.primaryIsWeeklyBottleneck, true);
    assert.equal(snap.credits?.remainingCredits, 420);

    // Credits <= 0 must be hidden (null)
    assert.equal(parseAgyCreditsJson({ status: 'SUCCESS', command: { data: { remaining_credits: 0 } } }), 0);
    assert.equal(buildAntigravityExtraCredits(0, 80, syncedBuckets), null);
    assert.equal(parseAgyCreditsJson({ status: 'SUCCESS', response: 'Remaining credits: 1,250' }), 1250);
  });

  it('12. Classifies transient network/DNS errors BEFORE auth markers (oauth2.googleapis.com DNS -> ERROR, never REAUTH_REQUIRED) and kills interactive auth prompt early', async () => {
    assert.equal(
      classifyCliFailure('Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host'),
      'ERROR'
    );
    assert.equal(classifyCliFailure('oauth token refresh wsarecv: connection reset by peer'), 'ERROR');
    assert.equal(classifyCliFailure('getaddrinfo EAI_AGAIN accounts.google.com'), 'ERROR');
    assert.equal(classifyCliFailure('TLS handshake timeout EOF'), 'ERROR');
    assert.equal(classifyCliFailure('HTTP 429 Too Many Requests'), 'RATE_LIMITED');
    assert.equal(classifyCliFailure('invalid_grant: Token has been expired or revoked'), 'REAUTH_REQUIRED');
    assert.equal(classifyCliFailure('Authentication required. Please visit the URL to log in'), 'REAUTH_REQUIRED');

    // Mixed log prefix before JSON payload
    const extracted = decodeJsonObjectFromOutput(
      'I1201 server.go:100] Starting\n{"status":"SUCCESS","command":{"data":{"groups":[]}}}\n'
    );
    assert.equal(extracted?.status, 'SUCCESS');

    // Early process-tree termination on interactive auth prompt without waiting for 15s timeout
    const startMs = Date.now();
    const res = await runAgySubprocess(
      process.execPath,
      [
        '-e',
        'process.stderr.write("Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth"); setTimeout(() => {}, 30000);',
      ],
      15_000
    );
    const elapsedMs = Date.now() - startMs;
    assert.equal(res.authPromptDetected, true);
    assert.notEqual(res.returncode, 0);
    assert.ok(elapsedMs < 5000, `Expected fast early kill (<5s), took ${elapsedMs}ms`);
  });

  it('13. LocalQuotaClient deduplicates concurrent polls (in-flight mutex) and retains stale snapshot on transient failure', async () => {
    let calls = 0;
    let shouldFail = false;
    const client = new LocalQuotaClient({
      agyCliPath: 'mock-agy',
      runner: async (_cmd, args) => {
        if (args.includes('/usage')) {
          calls++;
          await new Promise((r) => setTimeout(r, 40));
          if (shouldFail) {
            return { returncode: 1, stdout: '', stderr: 'lookup oauth2.googleapis.com: no such host' };
          }
          return {
            returncode: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      buckets: [
                        { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.75, reset_time: '2099-01-01T00:00:00Z' },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: '',
          };
        }
        return { returncode: 0, stdout: '', stderr: '' };
      },
    });

    // Fire 3 concurrent polls -> only 1 subprocess execution!
    const [r1, r2, r3] = await Promise.all([client.pollOnce(), client.pollOnce(), client.pollOnce()]);
    assert.equal(calls, 1);
    assert.equal(r1.available, true);
    assert.equal(r2.primaryRemainingPct, 75);
    assert.equal(r3.stale, false);

    // Next poll hits transient DNS error -> retains 75% with stale=true (never wipes to N/A!)
    shouldFail = true;
    const staleSnap = await client.pollOnce();
    assert.equal(staleSnap.available, true);
    assert.equal(staleSnap.primaryRemainingPct, 75);
    assert.equal(staleSnap.stale, true);
    assert.equal(staleSnap.status, 'ERROR');
  });

  it('14. LocalAntigravityServer parses daemon JSON, GetAvailableModels maxTokens, conversation metadata, and ANTIGRAVITY_APP_DATA_DIR', () => {
    const daemon = parseDaemonMetadataJson({
      pid: process.pid,
      csrfToken: 'tok-abc',
      httpPort: 51234,
      httpsPort: 51235,
    });
    assert.ok(daemon);
    assert.deepEqual(daemon.candidatePorts, [51234, 51235]);

    const models = parseGetAvailableModelsResponse({
      models: [
        { model: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon', maxTokens: 1_000_000 },
        { model: 'gemini-5-future', displayName: 'Gemini 5 Future', maxTokens: 2_000_000 },
      ],
    });
    assert.equal(models.length, 2);
    assert.equal(models[1].maxTokens, 2_000_000);

    const convos = parseConversationTreeMetadataResponse({
      trajectorySummaries: {
        'child-1': {
          parentConversationId: 'root-1',
          rootConversationId: 'root-1',
          projectId: 'proj-a',
          summary: 'Implement patch',
        },
      },
    });
    assert.equal(convos.get('child-1')?.parentConversationId, 'root-1');

    const prevEnv = process.env.ANTIGRAVITY_APP_DATA_DIR;
    try {
      process.env.ANTIGRAVITY_APP_DATA_DIR = 'C:\\custom\\ag-data';
      assert.equal(resolveAntigravityDataDir(''), 'C:\\custom\\ag-data');
      assert.equal(resolveAntigravityDataDir('C:\\override\\dir'), 'C:\\override\\dir');
    } finally {
      if (prevEnv === undefined) {
        delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      } else {
        process.env.ANTIGRAVITY_APP_DATA_DIR = prevEnv;
      }
    }
  });
});

describe('v2.0 4-Layer Self-Adapting Context Sweet-Spot Engine Tests', () => {
  it('15. Computes exact sublinear thresholds for 200k, 1M (high/xhigh/medium/low/lightweight), and future 2M models', () => {
    // 200k model -> 145k / 180k
    const t200k = computeSublinearThresholds(200_000, 1.0, 'auto');
    assert.deepEqual(t200k, { warningTokens: 145_000, dangerTokens: 180_000 });

    // 1M high (1.00x) -> 250k / 380k
    const specHigh = resolveModelSpec('gemini-4-neon-high');
    assert.equal(specHigh.maxTokens, 1_000_000);
    assert.equal(specHigh.effortMultiplier, 1.0);
    assert.deepEqual(computeSublinearThresholds(specHigh.maxTokens, specHigh.effortMultiplier), {
      warningTokens: 250_000,
      dangerTokens: 380_000,
    });

    // 1M xhigh/max (1.10x) -> 275k / 420k
    const specXHigh = resolveModelSpec('claude-opus-5-5-xhigh');
    assert.equal(specXHigh.maxTokens, 1_000_000);
    assert.equal(specXHigh.effortMultiplier, 1.1);
    assert.deepEqual(computeSublinearThresholds(specXHigh.maxTokens, specXHigh.effortMultiplier), {
      warningTokens: 275_000,
      dangerTokens: 420_000,
    });

    // 1M medium (0.90x) -> 225k / 340k
    const specMed = resolveModelSpec('gemini-4-carbon-medium');
    assert.equal(specMed.effortMultiplier, 0.9);
    assert.deepEqual(computeSublinearThresholds(specMed.maxTokens, specMed.effortMultiplier), {
      warningTokens: 225_000,
      dangerTokens: 340_000,
    });

    // 1M low / lightweight (hydrogen / flash / haiku) (0.75x) -> 190k / 285k
    const specHydro = resolveModelSpec('gemini-4-hydrogen');
    assert.equal(specHydro.effortMultiplier, 0.75);
    assert.deepEqual(computeSublinearThresholds(specHydro.maxTokens, specHydro.effortMultiplier), {
      warningTokens: 190_000,
      dangerTokens: 285_000,
    });

    // Future 2M model auto-scaling -> 380k / 575k
    const spec2M = resolveModelSpec('gemini-5-ultra-high', [
      { modelId: 'gemini-5-ultra', displayName: 'Gemini 5 Ultra', effortVariants: ['High'], maxTokens: 2_000_000 },
    ]);
    assert.equal(spec2M.maxTokens, 2_000_000);
    assert.equal(spec2M.maxTokensSource, 'catalog');
    assert.deepEqual(computeSublinearThresholds(spec2M.maxTokens, spec2M.effortMultiplier), {
      warningTokens: 380_000,
      dangerTokens: 575_000,
    });
  });

  it('16. Learns empirical compaction ceiling (Layer 3), detects live Context Rot (Layer 4), and deduplicates per-session notifications with catch-up suppression', () => {
    let persistedCount = 0;
    const guard = new ContextSaturationGuard(
      { mode: 'auto' },
      {
        persistCeilings: () => {
          persistedCount++;
        },
      }
    );

    // Manual /compact must NOT pollute learned ceiling
    guard.recordObservedCompaction('gemini-4-neon-high', 120_000, 40_000, true);
    assert.equal(guard.getObservedCompactionCeiling('gemini-4-neon-high'), null);

    // Auto-compaction at 300k -> clamps danger <= 0.90 * 300k = 270k
    guard.recordObservedCompaction('gemini-4-neon-high', 300_000, 90_000, false);
    assert.equal(persistedCount, 1);
    assert.equal(guard.getObservedCompactionCeiling('gemini-4-neon-high'), 300_000);

    const satClamped = guard.evaluate({
      turnCount: 5,
      activeContextTokens: 100_000,
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 5,
    });
    assert.equal(satClamped.dangerThresholdTokens, 270_000);
    assert.ok(satClamped.warningThresholdTokens <= 215_000);

    // Layer 4: Trajectory churn (25 steps @ >= 0.72*warn -> warning; 45 steps @ >= 0.72*danger -> danger)
    const freshGuard = new ContextSaturationGuard({ mode: 'auto' });
    const churnWarn = freshGuard.evaluate({
      turnCount: 6,
      activeContextTokens: 185_000, // 0.72 * 250k = 180k
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 26,
    });
    assert.equal(churnWarn.level, 'warning');
    assert.ok(churnWarn.rotSignals.some((s) => s.kind === 'churn'));

    const churnDanger = freshGuard.evaluate({
      turnCount: 10,
      activeContextTokens: 280_000, // 0.72 * 380k = 273.6k
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 46,
    });
    assert.equal(churnDanger.level, 'danger');

    // Layer 4: Repeated unread-needed file reads (>= 3 above 150k) & consecutive errors & cache drop
    const rotSat = freshGuard.evaluate({
      turnCount: 4,
      activeContextTokens: 160_000,
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 10,
      repeatedFileReads: [{ path: 'extension.ts', count: 3 }],
      consecutiveToolErrors: 3,
      previousCacheHitRatePct: 92,
      cacheHitRatePct: 25,
      wasCompactedRecently: false,
    });
    assert.equal(rotSat.level, 'warning');
    assert.ok(rotSat.rotSignals.some((s) => s.kind === 'repeated_read'));
    assert.ok(rotSat.rotSignals.some((s) => s.kind === 'tool_error_loop'));
    assert.ok(rotSat.rotSignals.some((s) => s.kind === 'cache_drop'));

    // Catch-up suppression & per-session deduplication across root/subagent switches
    assert.equal(freshGuard.shouldNotifyTransition('root-1', churnWarn, true), false, 'Catch-up must suppress popup');
    assert.equal(freshGuard.shouldNotifyTransition('root-1', churnWarn, false), false, 'Already seeded at warning');
    assert.equal(freshGuard.shouldNotifyTransition('sub-1', churnWarn, false), true, 'Independent subagent tracks separately');
    assert.equal(freshGuard.shouldNotifyTransition('root-1', churnWarn, false), false, 'Returning to root must NOT re-fire warning');
    assert.equal(freshGuard.shouldNotifyTransition('root-1', churnDanger, false), true, 'Escalation to danger fires once');
  });
});

describe('v2.0 Multi-Session Subagent Tree & Parser Bug-Fix Regression Tests', () => {
  it('17. Prevents RUNNING->DONE double counting, attributes hidden CoT to THOUGHT (never TOOL_CALL), separates SYSTEM_MESSAGE, pairs parallel tools FIFO, and strips duplicated timestamps', () => {
    const parser = new StepParserAndTokenizer({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });

    const lines = [
      // SYSTEM_MESSAGE with sender=<parent-uuid>
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-01T08:00:00Z',
        content: '[Message] sender=6f9b2eba-7853-436f-ad41-8c06cd477430 task: implement fix',
      }),
      // PLANNER_RESPONSE with NO visible thinking, 2 parallel tool_calls, and huge hidden output_tokens (1200)
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-01T08:00:02Z',
        input_tokens: 10_000,
        cache_read_tokens: 5_000,
        output_tokens: 1200,
        tool_calls: [
          { name: 'read_file', args: { Path: 'c:\\repo\\alpha.ts' } },
          { name: 'read_file', args: { Path: 'c:\\repo\\beta.ts' } },
        ],
      }),
      // Parallel tool result #1 -> paired FIFO to alpha.ts with duplicated 4-line headers
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-01T08:00:05Z',
        content:
          'Created At: 2026-12-01T17:00:02+09:00\nCompleted At: 2026-12-01T17:00:05+09:00\nCreated At: 2026-12-01T17:00:02+09:00\nCompleted At: 2026-12-01T17:00:05+09:00\nShowing lines 1-20 of 20\nexport const alpha = 1;',
      }),
      // Parallel tool result #2 starts RUNNING then finishes DONE on SAME step_index 3!
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-01T08:00:05Z',
        content: 'Created At: 2026-12-01T17:00:05+09:00\nRunning...',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-01T08:00:07Z',
        content:
          'Created At: 2026-12-01T17:00:05+09:00\nCompleted At: 2026-12-01T17:00:07+09:00\nShowing lines 1-10 of 10\nexport const beta = 2;',
      }),
    ];

    parser.ingestJsonlLines('sub-worker-1', lines, true, false);
    const st = parser.getState();

    // SYSTEM_MESSAGE separated and sender extracted
    assert.equal(st.parentSessionId, '6f9b2eba-7853-436f-ad41-8c06cd477430');
    assert.ok(st.categories.SYSTEM_MESSAGE > 0);
    assert.equal(st.events[0].category, 'SYSTEM_MESSAGE');

    // Hidden CoT attributed to THOUGHT (NOT TOOL_CALL!)
    assert.ok(st.categories.THOUGHT > 900, `Expected hidden CoT in THOUGHT, got ${st.categories.THOUGHT}`);
    assert.ok(st.categories.TOOL_CALL < 150, `TOOL_CALL should NOT absorb hidden CoT, got ${st.categories.TOOL_CALL}`);

    // FIFO pairing: step 2 -> alpha.ts, step 3 -> beta.ts (NO duplicate step 3 event!)
    const resultEvents = st.events.filter((e) => e.category === 'TOOL_RESULT');
    assert.equal(resultEvents.length, 2, 'RUNNING->DONE must update in-place without duplicating events');
    assert.equal(resultEvents[0].targetPath, 'c:\\repo\\alpha.ts');
    assert.equal(resultEvents[0].durationMs, 3000);
    assert.equal(resultEvents[1].targetPath, 'c:\\repo\\beta.ts');
    assert.equal(resultEvents[1].durationMs, 2000);
    assert.equal(resultEvents[1].status, 'DONE');

    // Timestamp header stripping utility check
    const stripped = stripToolResultTimestampHeaders(
      'Created At: 2026-12-01T17:00:00+09:00\nCompleted At: 2026-12-01T17:00:04+09:00\nCommand exited with code 2\nCommand output:\nTypeError: boom'
    );
    assert.equal(stripped.durationMs, 4000);
    assert.equal(stripped.exitCode, 2);
    assert.equal(stripped.firstMeaningfulLine, 'TypeError: boom');

    // 3-format deterministic thought summary
    assert.equal(summarizeThinkingDeterministically('**Analyzing Quota Adapter**\nDetails here'), 'Analyzing Quota Adapter');
    assert.equal(summarizeThinkingDeterministically('Checking the build pipeline first. Then testing.'), 'Checking the build pipeline first.');
    assert.equal(summarizeThinkingDeterministically('', 1400), '내부 추론 (+1.4k tok)');

    // Agent running state machine: still running after tool result, false after final PLANNER_RESPONSE without tool_calls
    assert.equal(st.isAgentRunning, true);
    parser.ingestJsonlLines(
      'sub-worker-1',
      [
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 1500,
          cache_read_tokens: 15000,
          output_tokens: 200,
          content: 'All done!',
        }),
      ],
      false,
      false
    );
    assert.equal(parser.getState().isAgentRunning, false);

    // transcript.jsonl -> transcript_full.jsonl upgrade must NOT double-count cumulative tokens
    const beforeUpgradeCum = parser.getState().sessionCumulativeTokens;
    parser.ingestJsonlLines('sub-worker-1', lines, false, false, true);
    assert.ok(parser.getState().sessionCumulativeTokens <= beforeUpgradeCum);
  });

  it('18. MultiSessionTracker preserves Root context when parallel /boost subagents run and computes 1:4 Main:Subagent ratio', () => {
    const tracker = new MultiSessionTracker({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });
    const guard = new ContextSaturationGuard({ mode: 'auto' });

    const rootId = '11111111-1111-4111-8111-111111111111';
    const sub1Id = '22222222-2222-4222-8222-222222222222';
    const sub2Id = '33333333-3333-4333-8333-333333333333';

    tracker.ingestBatch({
      sessionId: rootId,
      filePath: '/root/transcript_full.jsonl',
      isNewSession: true,
      saturationGuard: guard,
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Refactor HUD' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          input_tokens: 18_000,
          cache_read_tokens: 100_000,
          output_tokens: 2_000,
          tool_calls: [{ name: 'launch_subagent', args: { Role: 'DeepCoder' } }],
        }),
      ],
    });

    // Two parallel subagents report work -> Root active context (120k) MUST remain intact!
    tracker.ingestBatch({
      sessionId: sub1Id,
      filePath: '/sub1/transcript_full.jsonl',
      isNewSession: true,
      saturationGuard: guard,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `[Message] sender=${rootId} role: DeepCoder`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          input_tokens: 35_000,
          cache_read_tokens: 50_000,
          output_tokens: 5_000,
          tool_calls: [{ name: 'edit_file', args: { Path: 'a.ts' } }],
        }),
      ],
    });

    tracker.ingestBatch({
      sessionId: sub2Id,
      filePath: '/sub2/transcript_full.jsonl',
      isNewSession: true,
      saturationGuard: guard,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `[Message] sender=${rootId} role: Verifier`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-hydrogen',
          input_tokens: 35_000,
          cache_read_tokens: 10_000,
          output_tokens: 5_000,
          content: 'Tests verified',
        }),
      ],
    });

    const { rollup } = tracker.buildMultiAgentRollup(guard, []);
    assert.equal(rollup.rootSessionId, rootId);
    assert.equal(rollup.focusedSessionId, rootId, 'Focus must stay on Root by default');
    assert.equal(rollup.totalSubagentCount, 2);
    assert.equal(rollup.activeSubagentCount, 1); // sub1 still has tool_calls, sub2 finished
    // Main effective = 20k, Sub1 = 40k + Sub2 = 40k = 80k -> 1:4 ratio (20% / 80%)!
    assert.equal(rollup.mainEffectiveTokens, 20_000);
    assert.equal(rollup.subagentEffectiveTokens, 80_000);
    assert.equal(rollup.mainSharePct, 20);
    assert.equal(rollup.subagentSharePct, 80);

    // Root active context preserved (18k input + 100k cache + visible tool_call, excluding transient hidden CoT)
    const rootState = tracker.getSessionEntry(rootId)!.parser.getState();
    assert.ok(
      rootState.activeContextTokens >= 118_000 && rootState.activeContextTokens <= 118_200,
      `Expected preserved Root activeContext ~118k (excluding hidden CoT), got ${rootState.activeContextTokens}`
    );

    // Focus switch & return to root
    tracker.setFocusedSessionId(sub1Id);
    assert.equal(tracker.getFocusedSessionId(), sub1Id);
    tracker.returnToRoot();
    assert.equal(tracker.getFocusedSessionId(), rootId);
  });
});

describe('v2.0 Project Statistics & Persistent Cache Tests', () => {
  it('19. Streams ALL PLANNER_RESPONSE lines across compactions, caches by mtime:size, and rolls up subagents into parent project', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-proj-'));
    const wsAlpha = path.join(tmpBase, 'workspace-alpha');
    const wsBeta = path.join(tmpBase, 'workspace-beta');
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });
    fs.writeFileSync(path.join(wsAlpha, 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(wsBeta, 'pyproject.toml'), '', 'utf8');

    const rootUuid = 'aaaa1111-1111-4111-8111-111111111111';
    const subUuid = 'bbbb2222-2222-4222-8222-222222222222';
    const cliUuid = 'cccc3333-3333-4333-8333-333333333333';

    const rootDir = path.join(tmpBase, 'antigravity', 'brain', rootUuid, '.system_generated', 'logs');
    const subDir = path.join(tmpBase, 'antigravity', 'brain', subUuid, '.system_generated', 'logs');
    const cliDir = path.join(tmpBase, 'antigravity-cli', 'brain', cliUuid, '.system_generated', 'logs');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });

    // Root session with 2 PLANNER_RESPONSE calls separated by compaction (must sum BOTH, not just EOF!)
    const rootTranscript = path.join(rootDir, 'transcript.jsonl');
    fs.writeFileSync(
      rootTranscript,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Active Workspaces:\n- ${wsAlpha}\nBuild feature` }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 40_000, cache_read_tokens: 200_000, output_tokens: 5_000 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 15_000, cache_read_tokens: 50_000, output_tokens: 5_000 }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Subagent without workspace path of its own, linked via sender=rootUuid -> must roll up into workspace-alpha!
    const subTranscript = path.join(subDir, 'transcript.jsonl');
    fs.writeFileSync(
      subTranscript,
      [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${rootUuid} run tests` }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 30_000, cache_read_tokens: 20_000, output_tokens: 5_000 }),
      ].join('\n') + '\n',
      'utf8'
    );

    // CLI session in antigravity-cli folder belonging to workspace-beta
    const cliTranscript = path.join(cliDir, 'transcript.jsonl');
    fs.writeFileSync(
      cliTranscript,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Command Working Directory: ${wsBeta}\nFix python` }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 2_000 }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Direct stream test verifies sum across both PLANNER_RESPONSE records (45k + 20k = 65k effective)
    const rootStat = fs.statSync(rootTranscript);
    const streamed = await streamTranscriptUsage(rootTranscript, rootUuid, 'antigravity', rootStat.mtimeMs, rootStat.size);
    assert.equal(streamed.effectiveTokens, 65_000);
    assert.equal(streamed.cacheReadTokens, 250_000);
    assert.equal(streamed.totalWithCacheTokens, 315_000);

    // Scanner test with persistent cache save/reload
    let savedCache: ProjectStatsCacheMap = {};
    const scanner = new ProjectStatsScanner({
      geminiBaseDir: tmpBase,
      loadCache: () => savedCache,
      saveCache: (c) => {
        savedCache = { ...c };
      },
    });

    await scanner.scanAllProducts(true);
    assert.equal(Object.keys(savedCache).length, 3);

    const snap = scanner.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: false,
      openWorkspaceFolders: [wsAlpha],
    });
    assert.equal(snap.projects.length, 2);
    // workspace-alpha pinned at top with root (65k) + subagent (35k) = 100k effective, 35% subagent share!
    assert.equal(snap.projects[0].projectName, 'workspace-alpha');
    assert.equal(snap.projects[0].isCurrentWorkspace, true);
    assert.equal(snap.projects[0].effectiveTokens, 100_000);
    assert.equal(snap.projects[0].subagentSharePct, 35);
    assert.equal(snap.projects[1].projectName, 'workspace-beta');
    assert.equal(snap.projects[1].effectiveTokens, 12_000);

    // lockToCurrentProject filters out workspace-beta
    const lockedSnap = scanner.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: true,
      openWorkspaceFolders: [wsAlpha],
    });
    assert.equal(lockedSnap.projects.length, 1);
    assert.equal(lockedSnap.projects[0].projectName, 'workspace-alpha');

    // Second scanner initialized from savedCache hits cache, then invalidates when file grows
    const scanner2 = new ProjectStatsScanner({
      geminiBaseDir: tmpBase,
      loadCache: () => savedCache,
      saveCache: (c) => {
        savedCache = { ...c };
      },
    });
    await scanner2.scanAllProducts(true);
    assert.equal(scanner2.getCacheSize(), 3);

    // Append another PLANNER_RESPONSE to cliTranscript -> mtime:size changes -> cache invalidates & updates!
    fs.appendFileSync(
      cliTranscript,
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 8_000, cache_read_tokens: 0, output_tokens: 2_000 }) + '\n',
      'utf8'
    );
    await scanner2.scanAllProducts(true);
    const updatedSnap = scanner2.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: false,
      openWorkspaceFolders: [wsAlpha],
    });
    assert.equal(updatedSnap.projects.find((p) => p.projectName === 'workspace-beta')?.effectiveTokens, 22_000);

    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('20. Webview inline script compiles cleanly with zero syntax errors under strict CSP, and StatusBarHud formats slim normal & 7d! bottleneck strings', () => {
    // Load compiled UI modules with a minimal vscode stub for pure Node test verification
    const Module = require('node:module') as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'vscode') {
        return {
          ThemeColor: class ThemeColor {
            constructor(public id: string) {}
          },
          MarkdownString: class MarkdownString {
            public value = '';
            public isTrusted = false;
            public supportHtml = false;
            public appendMarkdown(s: string) {
              this.value += s;
            }
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider') as {
        ThoughtTokenStreamProvider: {
          prototype: { getHtmlForWebview: (w: { cspSource: string }) => string };
        };
      };
      const html = ThoughtTokenStreamProvider.prototype.getHtmlForWebview({
        cspSource: 'vscode-webview://test',
      });
      assert.ok(html.includes("default-src 'none'"), 'Must enforce strict CSP');
      assert.ok(html.includes('활동 요약') && html.includes('에이전트 트리') && html.includes('프로젝트별 통계'));
      assert.ok(!html.includes('세션 누적 총합'), 'Low-signal 세션 누적 총합 card must be removed');
      assert.ok(!html.includes('직전 턴'), 'Low-signal 직전 턴 card must be removed');

      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch && scriptMatch[1], 'Webview must contain nonced inline script');
      // Compiles entire Webview JS with V8 parser to guarantee zero syntax/escape bugs!
      assert.doesNotThrow(() => {
        new vm.Script(scriptMatch[1], { filename: 'webview-inline.js' });
      });

      const { buildSlimStatusBarText } = require('../ui/StatusBarHud') as {
        buildSlimStatusBarText: (snap: Record<string, unknown>) => string;
      };
      const normalBar = buildSlimStatusBarText({
        isAgentRunning: false,
        activeContextTokens: 167_000,
        saturation: { level: 'normal', contextUsagePct: 16.7 },
        agentTree: { activeSubagentCount: 2, totalSubagentCount: 2 },
        quota: {
          available: true,
          primaryRemainingPct: 86,
          primaryWindowType: 'ROLLING_5H',
          primaryIsWeeklyBottleneck: false,
          stale: false,
          status: 'OK',
        },
      });
      assert.equal(normalBar, '$(pulse) Ctx 17% (167.0k) · ⚡Sub +2 · Q 86% (5h)');

      const bottleneckBar = buildSlimStatusBarText({
        isAgentRunning: false,
        activeContextTokens: 167_000,
        saturation: { level: 'normal', contextUsagePct: 16.7 },
        agentTree: { activeSubagentCount: 0, totalSubagentCount: 0 },
        quota: {
          available: true,
          primaryRemainingPct: 12,
          primaryWindowType: 'WEEKLY_7D',
          primaryIsWeeklyBottleneck: true,
          stale: false,
          status: 'OK',
        },
      });
      assert.equal(bottleneckBar, '$(flame) Ctx 17% (167.0k) · Q 12% (7d!)');
    } finally {
      Module._load = origLoad;
    }
  });
});

describe('v2.0 Adversarial Review Regression Tests', () => {
  it('21. Reconciles streamed PLANNER_RESPONSE RUNNING->DONE (tool_calls, content, hidden CoT, compaction), pairs identical parallel commands, avoids grep false rot, and ignores prose role tags', () => {
    const parser = new StepParserAndTokenizer({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });

    const lines = [
      // Prose "You are running as a subagent..." must NOT be captured as roleName!
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'You are running as a subagent, invoked by a caller agent. sender=aaaaaaaa-1111-4111-8111-111111111111',
      }),
      // Baseline large step so next step can trigger compaction
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        input_tokens: 50_000,
        cache_read_tokens: 250_000,
        output_tokens: 300,
        content: 'Initial analysis',
      }),
      // Step 2 starts RUNNING with NO thinking, NO tool_calls, NO server tokens
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        model: 'gemini-4-neon-high',
      }),
      // Step 2 finishes DONE with compaction drop (300k -> 90k), 2 identical parallel run_command calls, and hidden CoT (output_tokens=1500)
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        input_tokens: 20_000,
        cache_read_tokens: 70_000,
        output_tokens: 1500,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'npm run check', toolSummary: 'Check' } },
          { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Test' } },
        ],
        content: 'Running checks now',
      }),
      // Parallel result #1 RUNNING -> DONE
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Running check...' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0\nCheck OK' }),
      // Parallel result #2 RUNNING -> DONE (must update toolBatch[1], NOT overwrite toolBatch[0]!)
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'RUNNING', content: 'Running tests...' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1\nTest Failed' }),
      // 3 grep_search calls on same directory must NOT count as repeated FILE reads
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'grep_search', args: { SearchPath: 'c:\\repo', Query: 'foo' } },
          { name: 'grep_search', args: { SearchPath: 'c:\\repo', Query: 'bar' } },
          { name: 'grep_search', args: { SearchPath: 'c:\\repo', Query: 'baz' } },
        ],
      }),
    ];

    parser.ingestJsonlLines('sub-stream', lines, true, false);
    const st = parser.getState();

    // Strict role regex must ignore prose
    assert.equal(st.detectedRoleName, '');
    assert.equal(st.parentSessionId, 'aaaaaaaa-1111-4111-8111-111111111111');

    // Compaction detected on RUNNING -> DONE planner transition!
    assert.equal(st.compactions.length, 1);
    assert.equal(st.compactions[0].beforeTokens, 300_000);
    assert.equal(st.compactions[0].afterTokens, 90_000);

    // Hidden CoT created synthetic THOUGHT even though RUNNING had no thinking
    assert.ok(st.categories.THOUGHT > 1000, `Expected hidden CoT > 1000, got ${st.categories.THOUGHT}`);

    // Both parallel identical run_command items in step 2's card updated independently
    const step2Card = st.activityTimeline.find((c) => c.stepIndex === 2)!;
    assert.equal(step2Card.toolBatch.length, 2);
    assert.equal(step2Card.toolBatch[0].status, 'DONE');
    assert.equal(step2Card.toolBatch[0].exitCode, 0);
    assert.equal(step2Card.toolBatch[1].status, 'ERROR');
    assert.equal(step2Card.toolBatch[1].exitCode, 1);
    assert.equal(step2Card.isCompaction, true);

    // grep_search directory queries must NOT trigger repeated file read rot
    assert.equal(st.repeatedFileReads.length, 0);
  });

  it('22. ProjectStatsScanner reconciles RUNNING->DONE partial tokens and respects custom antigravityDataDir', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-proj-custom-'));
    const customDataDir = path.join(tmpBase, 'custom-ag-root');
    const wsDir = path.join(tmpBase, 'my-proj');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'package.json'), '{}', 'utf8');

    const logsDir = path.join(customDataDir, 'brain', 'sess-r2d', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      filePath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Command Working Directory: ${wsDir}` }),
        // RUNNING with partial tokens followed by DONE with final tokens on same step_index=1
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', input_tokens: 10_000, cache_read_tokens: 5_000, output_tokens: 50 }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10_000, cache_read_tokens: 5_000, output_tokens: 1200 }),
      ].join('\n') + '\n',
      'utf8'
    );

    const st = fs.statSync(filePath);
    const usage = await streamTranscriptUsage(filePath, 'sess-r2d', 'antigravity', st.mtimeMs, st.size);
    assert.equal(usage.plannerStepCount, 1);
    assert.equal(usage.effectiveTokens, 11_200, 'Final DONE output_tokens (1200) must reconcile without double counting');

    const scanner = new ProjectStatsScanner({
      geminiBaseDir: path.join(tmpBase, 'empty-gemini'),
      antigravityDataDir: customDataDir,
    });
    await scanner.scanAllProducts(true);
    const snap = scanner.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: false,
      openWorkspaceFolders: [wsDir],
    });
    assert.equal(snap.projects[0].projectName, 'my-proj');
    assert.equal(snap.projects[0].effectiveTokens, 11_200);

    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('23. LocalQuotaClient clears stale on REAUTH_REQUIRED, normalizes TSV fallback with agy models, matches neon/orchestrator models, and CLI statusline checks unusedFull before rounding', async () => {
    // 1. REAUTH_REQUIRED after a valid snapshot must set available=false AND stale=false
    let mode: 'ok' | 'reauth' = 'ok';
    const client = new LocalQuotaClient({
      agyCliPath: 'mock-agy',
      runner: async (_cmd, args) => {
        if (!args.includes('/usage')) {
          return { returncode: 0, stdout: '', stderr: '' };
        }
        if (mode === 'ok') {
          return {
            returncode: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.8, reset_time: '2099-01-01T00:00:00Z' }],
                    },
                  ],
                },
              },
            }),
            stderr: '',
          };
        }
        return { returncode: 1, stdout: '', stderr: 'invalid_grant: token revoked' };
      },
    });
    const okSnap = await client.pollOnce();
    assert.equal(okSnap.available, true);
    mode = 'reauth';
    const reauthSnap = await client.pollOnce();
    assert.equal(reauthSnap.status, 'REAUTH_REQUIRED');
    assert.equal(reauthSnap.available, false);
    assert.equal(reauthSnap.stale, false, 'REAUTH_REQUIRED must NOT leave stale=true');

    // 2. TSV fallback + agy models catalog narrows Claude/GPT -> Claude & matches bare `neon-high`
    const tsvSnap = buildQuotaSnapshotFromAgyPayloads({
      usagePayload: {
        status: 'SUCCESS',
        response:
          'Gemini Models\t5-hour limit\t90%\t2099-01-01T05:00:00Z\nClaude and GPT models\t5-hour limit\t70%\t2099-01-01T04:00:00Z',
      },
      modelsCatalog: parseAgyModelsOutput('gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n'),
      activeModelId: 'neon-high',
    });
    assert.ok(tsvSnap);
    assert.equal(tsvSnap.primaryGroupId, 'ag-gemini');
    assert.equal(tsvSnap.groups.find((g) => g.groupId === 'ag-3p')?.groupName, 'Claude');

    // 3. CliStatuslineFormatter checks >= 99.95% BEFORE Math.round() so 99.6% is NOT "사용 전"
    const nowMs = Date.parse('2026-12-01T09:00:00Z');
    const almostFull = formatCliStatuslineFromStdinJson(
      JSON.stringify({
        model: 'gemini-4-neon-high',
        context_window: { total_input_tokens: 1000, total_output_tokens: 100 },
        quota: { remaining_percentage: 99.6, reset_time: '2026-12-01T12:00:00Z' },
      }),
      nowMs
    );
    assert.ok(!almostFull.includes('사용 전'), '99.6% must NOT be classified as unused full');
    assert.ok(almostFull.includes('3h 0m'));

    const untouchedFull = formatCliStatuslineFromStdinJson(
      JSON.stringify({
        model: 'gemini-4-neon-high',
        context_window: { total_input_tokens: 1000, total_output_tokens: 100 },
        quota: { remaining_percentage: 99.97, reset_time: '2026-12-01T12:00:00Z' },
      }),
      nowMs
    );
    assert.ok(untouchedFull.includes('사용 전'), '99.97% must be classified as unused full');
  });

  it('24. MultiSessionTracker honors lockToCurrentProject and IncrementalLogTailer.attachSessionById loads aged-out parent Root', async () => {
    const tracker = new MultiSessionTracker({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });
    const wsA = 'C:\\work\\project-alpha';
    const wsB = 'C:\\work\\project-beta';
    tracker.setProjectLock(true, [wsA]);

    tracker.ingestBatch({
      sessionId: 'root-a',
      filePath: '/root-a/transcript.jsonl',
      isNewSession: true,
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Active Workspaces:\n- ${wsA}\nWork on A` }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'root-a');

    // Foreign workspace session updates while locked -> must NOT hijack Root!
    tracker.ingestBatch({
      sessionId: 'root-b',
      filePath: '/root-b/transcript.jsonl',
      isNewSession: true,
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Active Workspaces:\n- ${wsB}\nWork on B` }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'root-a', 'Locked project must prevent foreign session hijack');

    // Unlocking switches to newer root-b
    tracker.setProjectLock(false, [wsA]);
    assert.equal(tracker.getRootSessionId(), 'root-a'); // stays on valid current root until new update

    // Test missingParentSessionId + IncrementalLogTailer.attachSessionById on an aged-out parent (>15m old)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-pin-'));
    const parentId = '11111111-aaaa-4111-8111-111111111111';
    const parentLogs = path.join(tmpDir, 'brain', parentId, '.system_generated', 'logs');
    fs.mkdirSync(parentLogs, { recursive: true });
    const parentFile = path.join(parentLogs, 'transcript_full.jsonl');
    fs.writeFileSync(
      parentFile,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Old root prompt' }) + '\n',
      'utf8'
    );
    const oldTime = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(parentFile, oldTime, oldTime);

    const subRes = tracker.ingestBatch({
      sessionId: '22222222-bbbb-4222-8222-222222222222',
      filePath: '/sub/transcript.jsonl',
      isNewSession: true,
      lines: [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${parentId}` }),
      ],
    });
    assert.equal(subRes.missingParentSessionId, parentId);

    const tailer = new IncrementalLogTailer({ antigravityRootDir: tmpDir, activeWindowMs: 5 * 60_000 });
    const attached = await tailer.attachSessionById(parentId);
    assert.equal(attached, true);
    assert.ok(tailer.getLastByteOffset(parentFile) > 0);
    tailer.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('25. LocalAntigravityServerClient deduplicates concurrent discovery and enforces negative-discovery cooldown', async () => {
    let hintCalls = 0;
    const client = new LocalAntigravityServerClient({
      antigravityDataDir: path.join(os.tmpdir(), 'nonexistent-ag-dir-xyz'),
      negativeDiscoveryCooldownMs: 60_000,
      getExtensionApiHint: () => {
        hintCalls++;
        return null;
      },
    });

    // Monkey-patch daemon file & process scans so the test is 100% hermetic even while Antigravity IDE is running
    let scanCalls = 0;
    const priv = client as unknown as {
      discoverFromDaemonFiles: () => Promise<null>;
      discoverOnWindows: () => Promise<null>;
      discoverOnUnix: () => Promise<null>;
    };
    priv.discoverFromDaemonFiles = async () => null;
    priv.discoverOnWindows = async () => {
      scanCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return null;
    };
    priv.discoverOnUnix = async () => {
      scanCalls++;
      return null;
    };

    // 3 concurrent calls -> 1 discovery
    await Promise.all([client.discoverServer(), client.discoverServer(), client.discoverServer()]);
    assert.equal(scanCalls, 1);
    assert.equal(hintCalls, 1);

    // Subsequent call inside cooldown -> 0 new scans!
    const cachedMiss = await client.discoverServer();
    assert.equal(cachedMiss, null);
    assert.equal(scanCalls, 1);

    // invalidateCache() clears cooldown
    client.invalidateCache();
    await client.discoverServer();
    assert.equal(scanCalls, 2);
  });

  it('26. Webview inline JS executes cleanly at runtime with valid DOM IDs, handles REAUTH priority, and skips redundant innerHTML rebuilds on unchanged quota polls', () => {
    const Module = require('node:module') as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'vscode') {
        return {};
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider') as {
        ThoughtTokenStreamProvider: {
          prototype: { getHtmlForWebview: (w: { cspSource: string }) => string };
        };
      };
      const html = ThoughtTokenStreamProvider.prototype.getHtmlForWebview({
        cspSource: 'vscode-webview://test',
      });

      // Extract every id="..." declared in HTML
      const htmlIds = new Set<string>();
      for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        htmlIds.add(m[1]);
      }

      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch && scriptMatch[1]);
      const scriptCode = scriptMatch[1];

      // Verify EVERY document.getElementById('...') in script exists in HTML!
      for (const m of scriptCode.matchAll(/getElementById\('([^']+)'\)/g)) {
        assert.ok(htmlIds.has(m[1]), `Missing HTML element id="${m[1]}" referenced by Webview JS`);
      }

      // Build lightweight DOM harness to execute the inline script at runtime
      class MockEl {
        public id: string;
        public style: Record<string, string> = {};
        public textContent = '';
        public title = '';
        public scrollTop = 0;
        public innerHtmlWrites = 0;
        private _innerHTML = '';
        public classes = new Set<string>();
        public attrs = new Map<string, string>();
        public listeners = new Map<string, Array<(e?: unknown) => void>>();
        constructor(id: string) {
          this.id = id;
        }
        get innerHTML(): string {
          return this._innerHTML;
        }
        set innerHTML(v: string) {
          this._innerHTML = v;
          this.innerHtmlWrites++;
        }
        get className(): string {
          return Array.from(this.classes).join(' ');
        }
        set className(v: string) {
          this.classes = new Set(v.split(/\s+/).filter(Boolean));
        }
        public classList = {
          toggle: (cls: string, force?: boolean) => {
            if (force === undefined) {
              if (this.classes.has(cls)) this.classes.delete(cls);
              else this.classes.add(cls);
            } else if (force) this.classes.add(cls);
            else this.classes.delete(cls);
          },
          add: (cls: string) => this.classes.add(cls),
          remove: (cls: string) => this.classes.delete(cls),
        };
        public addEventListener(ev: string, fn: (e?: unknown) => void): void {
          const list = this.listeners.get(ev) ?? [];
          list.push(fn);
          this.listeners.set(ev, list);
        }
        public getAttribute(name: string): string | null {
          return this.attrs.get(name) ?? null;
        }
        public querySelector(): MockEl | null {
          return null;
        }
        public querySelectorAll(): MockEl[] {
          return [];
        }
      }

      const elements = new Map<string, MockEl>();
      for (const id of htmlIds) {
        elements.set(id, new MockEl(id));
      }
      const postedMessages: unknown[] = [];
      const handlerBox: { fn: ((ev: { data: unknown }) => void) | null } = { fn: null };
      const sandbox = {
        acquireVsCodeApi: () => ({
          postMessage: (m: unknown) => postedMessages.push(m),
        }),
        document: {
          getElementById: (id: string) => {
            const el = elements.get(id);
            if (!el) throw new Error(`Unknown element #${id}`);
            return el;
          },
          querySelectorAll: () => [],
        },
        window: {
          addEventListener: (ev: string, fn: (e: { data: unknown }) => void) => {
            if (ev === 'message') handlerBox.fn = fn;
          },
          getSelection: () => ({ toString: () => '' }),
        },
        setInterval: () => 0,
        Date,
        Math,
        JSON,
        Set,
        Map,
        Array,
        Object,
        String,
        Number,
        Boolean,
      };

      vm.runInNewContext(scriptCode, sandbox, { filename: 'webview-runtime-test.js' });
      assert.equal((postedMessages[0] as { type: string }).type, 'ready');
      assert.ok(handlerBox.fn, 'Webview must register window message listener');
      const dispatchMessage = handlerBox.fn;

      const baseSnapshot = {
        sessionId: 'root-1',
        rootSessionId: 'root-1',
        focusedSessionId: 'root-1',
        isAgentRunning: true,
        activeContextTokens: 167_000,
        cacheHitRatePct: 88.5,
        compactions: [],
        saturation: {
          level: 'warning',
          modelDisplayName: 'Gemini 4 Neon',
          modelMaxTokens: 1_000_000,
          effortTier: 'high',
          warningThresholdTokens: 250_000,
          dangerThresholdTokens: 380_000,
          plannerStepCount: 26,
          churnState: 'elevated',
          estimatedRunwaySteps: 14,
          rationale: '1M 자동감지 · High(1.00×) · 250k/380k · 26스텝(주의)',
          reasons: ['스텝 누적(26스텝) — 컨텍스트 노이즈 주의.', '망각/루프 징후 감지'],
        },
        quota: {
          available: true,
          status: 'OK',
          stale: false,
          primaryGroupId: 'ag-gemini',
          primaryLabel: 'Gemini Models',
          primaryRemainingPct: 86,
          primaryIsWeeklyBottleneck: false,
          credits: { remainingCredits: 500, enabled: true, isActivelyConsuming: false },
          groups: [
            {
              groupId: 'ag-gemini',
              groupName: 'Gemini Models',
              isWeeklyBottleneck: false,
              bucketIds: ['ag-gemini-5h', 'ag-gemini-weekly'],
              bucket5h: { remainingPct: 86, resetAt: '2099-01-01T05:00:00Z', isUnusedFull: false },
              bucket7d: { remainingPct: 100, resetAt: null, isUnusedFull: true },
            },
          ],
          buckets: [],
        },
        activityTimeline: [
          {
            id: 'card-1',
            stepIndex: 1,
            intentTag: 'edit',
            intentLabel: '🛠️ 수정',
            headline: 'Patch parser',
            totalTokens: 1200,
            contextAfter: 167_000,
            severity: 'medium',
            isCompaction: false,
            hasError: false,
            categoryBuckets: ['edit', 'thought'],
            toolBatch: [{ title: 'Tool: edit_file (a.ts)', status: 'DONE', tokens: 400 }],
          },
        ],
        topConsumers: [{ key: 'file:a.ts', label: 'a.ts', kind: 'file', tokens: 400, count: 1, sharePct: 100 }],
        agentTree: {
          rootSessionId: 'root-1',
          focusedSessionId: 'root-1',
          isFocusedOnSubagent: false,
          mainSharePct: 20,
          subagentSharePct: 80,
          mainEffectiveTokens: 20_000,
          subagentEffectiveTokens: 80_000,
          activeSubagentCount: 1,
          totalSubagentCount: 1,
          liveSubagents: [
            { sessionId: 'sub-1', roleName: 'DeepCoder', isRunning: true, activeContextTokens: 80_000, contextUsagePct: 8, plannerStepCount: 5 },
          ],
          tree: {
            sessionId: 'root-1',
            roleName: 'Main Agent',
            isRoot: true,
            isRunning: true,
            modelDisplayName: 'Gemini 4 Neon',
            contextUsagePct: 16.7,
            activeContextTokens: 167_000,
            effectiveTokens: 20_000,
            plannerStepCount: 26,
            saturationLevel: 'warning',
            children: [],
          },
        },
        projectStats: {
          loading: false,
          period: '7d',
          metric: 'effective',
          lockToCurrentProject: false,
          projects: [],
        },
      };

      // Dispatch first telemetryUpdate
      dispatchMessage({ data: { type: 'telemetryUpdate', snapshot: baseSnapshot } });
      const tlWrap = elements.get('activityTimelineWrap')!;
      assert.equal(tlWrap.innerHtmlWrites, 1);
      assert.ok(elements.get('quotaDonutsBody')!.innerHTML.includes('사용 전'));
      assert.ok(elements.get('quotaCreditsBadge')!.textContent.includes('500'));
      assert.ok(elements.get('rotBanner')!.innerHTML.includes('망각/루프 징후 감지'));

      // Dispatch a second update where ONLY quota changed -> activityTimelineWrap MUST NOT rebuild!
      const quotaOnlyUpdate = {
        ...baseSnapshot,
        quota: {
          ...baseSnapshot.quota,
          primaryRemainingPct: 84,
          groups: [
            {
              ...baseSnapshot.quota.groups[0],
              bucket5h: { remainingPct: 84, resetAt: '2099-01-01T05:00:00Z', isUnusedFull: false },
            },
          ],
        },
      };
      dispatchMessage({ data: { type: 'telemetryUpdate', snapshot: quotaOnlyUpdate } });
      assert.equal(
        tlWrap.innerHtmlWrites,
        1,
        'Unchanged activity timeline must NOT rewrite innerHTML during periodic quota poll!'
      );

      // Dispatch REAUTH_REQUIRED -> must display "재인증 필요" even if stale were somehow set
      const reauthUpdate = {
        ...baseSnapshot,
        quota: {
          ...baseSnapshot.quota,
          available: false,
          status: 'REAUTH_REQUIRED',
          stale: true,
          sourceStatus: 'agy 재인증 필요',
        },
      };
      dispatchMessage({ data: { type: 'telemetryUpdate', snapshot: reauthUpdate } });
      assert.equal(elements.get('quotaStaleBadge')!.textContent, '재인증 필요');
    } finally {
      Module._load = origLoad;
    }
  });

  it('27. v2.1 UX & Accuracy: ignores .gemini/.agents noise in project stats, maps ReadProjects, names subagents via invoke_subagent, formats Korean activity/Top3, and removes header clutter & horizontal slider', async () => {
    // 1. ProjectStatsScanner ignores 10+ ~/.gemini & ~/.agents paths and discovers real project via workspaceUris & folder fallback
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-v21-'));
    const fakeProjA = path.join(tmpRoot, 'Desktop', 'AI&Agents', 'QuotaHub', 'backend');
    fs.mkdirSync(fakeProjA, { recursive: true });
    const brainLogs = path.join(tmpRoot, 'antigravity', 'brain', 'root-v21', '.system_generated', 'logs');
    fs.mkdirSync(brainLogs, { recursive: true });
    const noiseLines: string[] = [];
    for (let i = 0; i < 12; i++) {
      noiseLines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_file', args: { Path: `"C:\\Users\\alice\\.agents\\skills\\skill-${i}\\SKILL.md"` } }],
        })
      );
    }
    const realFile = path.join(fakeProjA, 'app.py');
    noiseLines.push(
      JSON.stringify({
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 15_000,
        cache_read_tokens: 10_000,
        output_tokens: 2_000,
        tool_calls: [{ name: 'read_file', args: { Path: `"${realFile.replace(/\\/g, '\\\\')}"` } }],
      })
    );
    fs.writeFileSync(path.join(brainLogs, 'transcript.jsonl'), noiseLines.join('\n') + '\n', 'utf8');

    const scanner = new ProjectStatsScanner({
      customProductRoots: [{ product: 'antigravity', rootDir: path.join(tmpRoot, 'antigravity') }],
    });
    await scanner.scanAllProducts(true);
    const psSnap = scanner.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: false,
      openWorkspaceFolders: [],
    });
    assert.equal(psSnap.projects.length, 1);
    assert.equal(psSnap.projects[0].projectName, 'QuotaHub', 'Markerless backend/ subfolder must resolve cleanly to QuotaHub');
    assert.equal(psSnap.projects[0].effectiveTokens, 17_000);

    // 2. parseReadProjectsResponse extracts projectId & conversationId -> folder path
    const readProj = parseReadProjectsResponse({
      projects: [
        {
          id: 'proj-1',
          projectResources: { resources: [{ folderUri: 'file:///c%3A/Users/alice/Desktop/AI%26Agents/QuotaHub' }] },
          projectConversations: { conversations: [{ conversationId: 'conv-abc' }] },
        },
      ],
    });
    assert.ok(readProj.projectPathById.get('proj-1')?.includes('QuotaHub'));
    assert.ok(readProj.conversationProjectPath.get('conv-abc')?.workspacePath.includes('QuotaHub'));

    // 3. MultiSessionTracker extracts real subagent name from parent invoke_subagent -> conversationId
    const childUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const tracker = new MultiSessionTracker({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
    tracker.ingestBatch({
      sessionId: 'parent-v21',
      filePath: '/parent/transcript.jsonl',
      isNewSession: true,
      lines: [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Initial assessment requires spawning a worker to refactor telemetry modules.',
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 1_500,
          tool_calls: [
            { name: 'invoke_subagent', args: { TypeName: 'DeepCoder', Role: 'HUD Overhaul Coder', Prompt: 'Fix HUD' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content: `Created At: 2026-12-01T17:38:55+09:00\nCompleted At: 2026-12-01T17:38:57+09:00\nCreated the following subagent:\n{"conversationId":"${childUuid}"}`,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Inspecting QuotaHub client implementation now.',
          input_tokens: 12_000,
          cache_read_tokens: 10_000,
          output_tokens: 800,
          tool_calls: [
            { name: 'read_file', args: { Path: 'C:\\work\\src\\LocalQuotaClient.ts' } },
            { name: 'read_file', args: { Path: 'C:\\work\\src\\StatusBarHud.ts' } },
          ],
        }),
        JSON.stringify({
          step_index: 4,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Showing lines 1-100 of 100\n' + 'const x = 1;\n'.repeat(200),
        }),
      ],
    });
    tracker.ingestBatch({
      sessionId: childUuid,
      filePath: '/child/transcript.jsonl',
      isNewSession: true,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[Message] sender=parent-v21 content=Work on HUD',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 20_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
          content: '완료했습니다.',
        }),
      ],
    });

    const guard = new ContextSaturationGuard();
    const { rollup } = tracker.buildMultiAgentRollup(guard, []);
    assert.equal(rollup.tree?.roleName, '메인 에이전트');
    assert.equal(rollup.liveSubagents.length, 1);
    assert.equal(
      rollup.liveSubagents[0].roleName,
      'DeepCoder · HUD Overhaul Coder',
      'Subagent name must come from parent invoke_subagent TypeName + Role'
    );

    // 4. Activity headline is Korean action-first (not raw English thinking) & Top consumers have Korean action labels
    const parentState = tracker.getSessionEntry('parent-v21')!.parser.getState();
    const readCard = parentState.activityTimeline.find((c) => c.stepIndex === 3);
    assert.ok(readCard);
    assert.ok(readCard.headline.includes('파일 2개 분석'), `Expected Korean headline, got: ${readCard.headline}`);
    assert.ok(!readCard.headline.includes('Inspecting QuotaHub'), 'Must not leak raw English thinking on collapsed headline');

    const fileConsumer = parentState.topConsumers.find((c) => c.kind === 'file');
    assert.ok(fileConsumer);
    assert.ok(fileConsumer.label.startsWith('파일 읽기 · '), `Expected intuitive Korean action prefix, got: ${fileConsumer.label}`);

    // 5. Webview HTML hides JSON/CSV/CLI inside #moreMenu and removes overflow-x: auto horizontal slider
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Module = require('module');
    const origLoad = Module._load;
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') {
        return { ThemeColor: class {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider');
      const provider = new ThoughtTokenStreamProvider({ fsPath: '' });
      const html: string = provider.getHtmlForWebview({ cspSource: 'vscode-webview:' });
      assert.ok(html.includes('id="btnMoreMenu"'), 'Header must have compact ⋯ menu button');
      assert.ok(html.includes('id="moreMenu"'), 'JSON/CSV/CLI must live inside #moreMenu');
      assert.ok(!html.includes('overflow-x: auto;'), 'Horizontal slider on sub-strip must be removed');
      assert.ok(html.includes('class="top3-row"'), 'TOP 3 must render as clean 3 full-width rows');
    } finally {
      Module._load = origLoad;
    }

    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('28. v2.2 Token Audit & Turn Story Timeline: prevents cross-product double-counting, excludes hidden CoT from activeContext, prefers current workspace Root, and groups steps into Turn Story Cards', async () => {
    // 1. ProjectStatsScanner must NEVER double-count a session UUID present in two product roots
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-v22-'));
    const wsDir = path.join(tmpBase, 'workspace-main');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'package.json'), '{"name":"ws-main"}', 'utf8');

    const dupSession = 'dup-session-1111';
    const sampleLine =
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 8_000,
        cache_read_tokens: 4_000,
        output_tokens: 2_000,
        tool_calls: [{ name: 'read_file', args: { Path: path.join(wsDir, 'index.ts') } }],
      }) + '\n';
    for (const prod of ['antigravity', 'antigravity-ide'] as const) {
      const logs = path.join(tmpBase, prod, 'brain', dupSession, '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'transcript.jsonl'), sampleLine, 'utf8');
    }
    const scanner = new ProjectStatsScanner({
      customProductRoots: [
        { product: 'antigravity', rootDir: path.join(tmpBase, 'antigravity') },
        { product: 'antigravity-ide', rootDir: path.join(tmpBase, 'antigravity-ide') },
      ],
    });
    await scanner.scanAllProducts(true);
    const snap = scanner.buildSnapshot({
      period: 'all',
      metric: 'effective',
      lockToCurrentProject: false,
      openWorkspaceFolders: [wsDir],
    });
    assert.equal(snap.projects[0].sessionCount, 1, 'Duplicate UUID across products must be deduplicated');
    assert.equal(snap.projects[0].effectiveTokens, 10_000, 'Must NOT double-count 10k as 20k');

    // 2. Active Context excludes transient hidden CoT while effectiveTokens still bills full server output
    const parser = new StepParserAndTokenizer({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
    parser.ingestJsonlLines(
      'cot-check',
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 20_000,
          cache_read_tokens: 100_000,
          output_tokens: 12_000,
          thinking: 'Short summary.',
          content: 'Done.',
        }),
      ],
      true
    );
    const st = parser.getState();
    assert.equal(st.effectiveTokens, 32_000, 'Effective spend includes full billed input + output');
    assert.ok(
      st.activeContextTokens < 121_000 && st.activeContextTokens >= 120_000,
      `Active context (${st.activeContextTokens}) must NOT overshoot by ~12k hidden CoT`
    );

    // 3. MultiSessionTracker:
    //    - Does NOT let a 1-hour-old workspace chat hijack a fresher active chat when lock=false
    //    - Prefers workspace chat as tie-breaker when timestamps are within 5 minutes
    //    - Respects restored window conversation across catch-up, and switches immediately on live writes or selectConversation()
    const tracker = new MultiSessionTracker({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
    tracker.setProjectLock(false, [wsDir]);
    tracker.ingestBatch({
      sessionId: 'ws-root',
      filePath: '/ws-root/transcript.jsonl',
      isNewSession: true,
      isCatchUp: true,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-01T09:00:00Z',
          content: `Active Workspaces:\n- ${wsDir}\nFix ws-main`,
        }),
      ],
    });
    tracker.ingestBatch({
      sessionId: 'foreign-root',
      filePath: '/foreign-root/transcript.jsonl',
      isNewSession: true,
      isCatchUp: true,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-01T10:00:00Z',
          content: 'Active Workspaces:\n- C:\\other\\foreign-app\nOther chat',
        }),
      ],
    });
    assert.equal(
      tracker.getRootSessionId(),
      'foreign-root',
      'A 1-hour-old workspace chat must NOT hijack a fresher active conversation when lock=false'
    );
    tracker.selectConversation('ws-root');
    assert.equal(tracker.getRootSessionId(), 'ws-root', 'Explicit conversation click must switch immediately');
    // Strict lock enforces workspace filtering
    tracker.setProjectLock(true, [wsDir]);
    assert.equal(tracker.getRootSessionId(), 'ws-root', 'Locked mode keeps workspace Root');

    // 4. Webview Turn Story Card & Active Conversation Switcher in Context Health Card
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Module = require('module');
    const origLoad = Module._load;
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') {
        return { ThemeColor: class {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider');
      const provider = new ThoughtTokenStreamProvider({ fsPath: '' });
      const html: string = provider.getHtmlForWebview({ cspSource: 'vscode-webview:' });
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch);
      assert.ok(html.includes('buildTurnStories'), 'Timeline must use Turn Story Card grouper');
      assert.ok(html.includes('turn-stack-bar'), 'Turn Story Card must render 4-color composition bar');
      assert.ok(html.includes('data-open-convo'), 'Project conversations must be clickable to load context');
      assert.ok(html.includes('ctxConvoSelect'), 'Context Health card must include active conversation switcher');
      new Function('acquireVsCodeApi', 'window', 'document', scriptMatch[1]);
    } finally {
      Module._load = origLoad;
    }

    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('29. Parses CHECKPOINT auto-compaction tokens matching ProjectStatsScanner and suppresses false cache_drop', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-chk-'));
    const logPath = path.join(tmpBase, 'transcript_full.jsonl');
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Analyze large repo' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:01:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4_000,
        cache_read_tokens: 506_000,
        output_tokens: 500,
        content: 'Reading...',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-01T10:01:20Z',
        input_tokens: 2_800,
        cache_read_tokens: 510_000,
        output_tokens: 5_600,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:01:30Z',
        model: 'gemini-4-neon-high',
        input_tokens: 27_000,
        cache_read_tokens: 0,
        output_tokens: 400,
        content: 'Continuing after compaction',
      }),
    ];
    fs.writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');

    const parser = new StepParserAndTokenizer({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
    parser.ingestJsonlLines('chk-sess', lines, true);
    const st = parser.getState();

    // Effective tokens must include CHECKPOINT billed tokens too: (4k+0.5k) + (2.8k+5.6k) + (27k+0.4k) = 40,300
    assert.equal(st.effectiveTokens, 40_300);
    assert.equal(st.plannerStepCount, 2, 'CHECKPOINT must not inflate plannerStepCount');
    assert.equal(st.compactions.length, 1, 'Post-checkpoint drop must be recorded as compaction');
    assert.equal(st.wasCompactedOnLastPlanner, true);

    // Must match ProjectStatsScanner streamTranscriptUsage to the exact token!
    const stat = fs.statSync(logPath);
    const streamed = await streamTranscriptUsage(logPath, 'chk-sess', 'antigravity', stat.mtimeMs, stat.size);
    assert.equal(streamed.effectiveTokens, st.effectiveTokens);
    assert.equal(streamed.cacheReadTokens, st.totalCacheReadTokens);
    assert.equal(streamed.plannerStepCount, st.plannerStepCount);

    // Guard must NOT emit false cache_drop warning right after compaction
    const guard = new ContextSaturationGuard({ mode: 'auto' });
    const sat = guard.evaluate({
      turnCount: st.turnCount,
      activeContextTokens: st.activeContextTokens,
      modelId: st.modelId,
      plannerStepCount: st.plannerStepCount,
      cacheHitRatePct: st.cacheHitRatePct,
      previousCacheHitRatePct: st.previousCacheHitRatePct,
      wasCompactedRecently: st.wasCompactedOnLastPlanner,
      lastPlannerGapMs: st.lastPlannerGapMs,
      didModelChangeOnLastPlanner: st.didModelChangeOnLastPlanner,
    });
    assert.equal(
      sat.rotSignals.some((r) => r.kind === 'cache_drop'),
      false,
      'Post-compaction cache rebuild must NOT trigger false cache_drop alarm'
    );
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('30. Suppresses cache_drop on >=4m TTL expiry and model switch, while firing on active-turn prefix break', () => {
    const guard = new ContextSaturationGuard({ mode: 'auto' });

    // 1. 6-minute idle gap (server KV-cache TTL expiry) -> NO false alarm
    const ttlExpired = guard.evaluate({
      turnCount: 5,
      activeContextTokens: 120_000,
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 10,
      cacheHitRatePct: 0,
      previousCacheHitRatePct: 96,
      wasCompactedRecently: false,
      lastPlannerGapMs: 6 * 60_000,
      didModelChangeOnLastPlanner: false,
    });
    assert.equal(ttlExpired.rotSignals.some((r) => r.kind === 'cache_drop'), false);
    assert.equal(ttlExpired.level, 'normal');

    // 2. Model switch -> NO false alarm
    const modelSwitched = guard.evaluate({
      turnCount: 5,
      activeContextTokens: 120_000,
      modelId: 'claude-opus-5.5',
      plannerStepCount: 10,
      cacheHitRatePct: 0,
      previousCacheHitRatePct: 96,
      wasCompactedRecently: false,
      lastPlannerGapMs: 15_000,
      didModelChangeOnLastPlanner: true,
    });
    assert.equal(modelSwitched.rotSignals.some((r) => r.kind === 'cache_drop'), false);

    // 3. Active turn loop (<4m gap, same model, >=30k context, no compaction) -> DOES flag cache_drop!
    const realDrop = guard.evaluate({
      turnCount: 5,
      activeContextTokens: 120_000,
      modelId: 'gemini-4-neon-high',
      plannerStepCount: 10,
      cacheHitRatePct: 5,
      previousCacheHitRatePct: 96,
      wasCompactedRecently: false,
      lastPlannerGapMs: 20_000,
      didModelChangeOnLastPlanner: false,
    });
    assert.equal(realDrop.rotSignals.some((r) => r.kind === 'cache_drop'), true);
    assert.equal(realDrop.level, 'warning');
  });

  it('31. Restores saved window conversation across Reload Window catch-up and auto-switches on live message', () => {
    const tracker = new MultiSessionTracker({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
    tracker.setRestoredRootSessionId('saved-danger-chat');

    // Catch-up loads another newer chat AND the saved chat (in arbitrary order)
    tracker.ingestBatch({
      sessionId: 'other-safe-chat',
      filePath: '/other/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: true,
      fileMtimeMs: Date.parse('2026-12-01T10:30:00Z'),
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:30:00Z', content: 'Small safe chat' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:30:05Z', model: 'gemini-4-neon-high', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 200 }),
      ],
    });
    tracker.ingestBatch({
      sessionId: 'saved-danger-chat',
      filePath: '/saved/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: true,
      fileMtimeMs: Date.parse('2026-12-01T10:20:00Z'),
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Huge 450k chat' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:20:00Z', model: 'gemini-4-neon-high', input_tokens: 5_000, cache_read_tokens: 445_000, output_tokens: 400 }),
      ],
    });

    assert.equal(
      tracker.getRootSessionId(),
      'saved-danger-chat',
      'Reload catch-up must hold the window-saved conversation instead of showing another safe chat'
    );
    assert.equal(tracker.getRootSelectionSource(), 'saved');

    // When a real live (non-catch-up) message arrives on another chat, immediately auto-follow it!
    tracker.ingestBatch({
      sessionId: 'other-safe-chat',
      filePath: '/other/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2026-12-01T10:35:00Z', content: 'New live message' }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'other-safe-chat');
    assert.equal(tracker.getRootSelectionSource(), 'live');
  });

  it('32. Prevents ping-pong when 2 parallel sessions run simultaneously, honors pin lock, and follows brand-new post-startup sessions', async () => {
    // Part A: Anti-ping-pong in Auto mode & Pin lock in Pinned mode
    const tracker = new MultiSessionTracker({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });

    // User sends USER_INPUT in Session A -> switches to A
    tracker.ingestBatch({
      sessionId: 'session-A',
      filePath: '/a/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Work on A' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), model: 'gemini-4-neon-high', input_tokens: 12_000, cache_read_tokens: 0, output_tokens: 300, tool_calls: [{ name: 'read_file', args: { Path: '/a.ts' } }] }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'session-A');

    // Session B runs in parallel and emits background PLANNER_RESPONSE / TOOL_RESULT (NO new USER_INPUT) -> MUST NOT ping-pong to B!
    tracker.ingestBatch({
      sessionId: 'session-B',
      filePath: '/b/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), model: 'gemini-4-neon-high', input_tokens: 20_000, cache_read_tokens: 50_000, output_tokens: 500, content: 'Background step in B' }),
      ],
    });
    assert.equal(
      tracker.getRootSessionId(),
      'session-A',
      'Parallel background agent step in Session B must NOT ping-pong away from active Session A'
    );

    // Now user actually types USER_INPUT in Session B -> Auto mode MUST switch immediately to B!
    tracker.ingestBatch({
      sessionId: 'session-B',
      filePath: '/b/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 6, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Now focus on B' }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'session-B', 'Explicit USER_INPUT in B must switch immediately in Auto mode');

    // User pins Session A via dropdown -> even a new USER_INPUT in Session B must NOT leave Session A!
    tracker.selectConversation('session-A', true);
    assert.equal(tracker.getRootSessionId(), 'session-A');
    assert.equal(tracker.isRootConversationPinned(), true);
    tracker.ingestBatch({
      sessionId: 'session-B',
      filePath: '/b/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 7, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Another prompt in B' }),
      ],
    });
    assert.equal(
      tracker.getRootSessionId(),
      'session-A',
      'Pinned conversation must stay locked even when USER_INPUT arrives in another session'
    );

    // Unpin back to Auto -> next USER_INPUT in B switches immediately!
    tracker.setConversationPinned(false);
    tracker.ingestBatch({
      sessionId: 'session-B',
      filePath: '/b/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      lines: [
        JSON.stringify({ step_index: 8, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Unpinned follow B' }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'session-B');

    // Part B: IncrementalLogTailer emits isCatchUp=false for brand-new sessions discovered AFTER initial startup scan
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-live-'));
    const s1Logs = path.join(tmpBase, 'brain', 'sess-initial', '.system_generated', 'logs');
    fs.mkdirSync(s1Logs, { recursive: true });
    fs.writeFileSync(
      path.join(s1Logs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Initial chat' }) + '\n',
      'utf8'
    );

    const tailer = new IncrementalLogTailer({ antigravityRootDir: tmpBase, debounceMs: 20, sessionScanIntervalMs: 5000 });
    const batches: Array<{ sessionId: string; isCatchUp?: boolean }> = [];
    tailer.on('lines', (b) => batches.push({ sessionId: b.sessionId, isCatchUp: b.isCatchUp }));

    await tailer.detectAndAttachActiveSessions();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].sessionId, 'sess-initial');
    assert.equal(batches[0].isCatchUp, true, 'Initial startup scan must mark existing session as catch-up');

    // Brand-new session created AFTER initial scan
    const s2Logs = path.join(tmpBase, 'brain', 'sess-brand-new', '.system_generated', 'logs');
    fs.mkdirSync(s2Logs, { recursive: true });
    fs.writeFileSync(
      path.join(s2Logs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Brand new chat!' }) + '\n',
      'utf8'
    );

    await tailer.detectAndAttachActiveSessions();
    const newBatch = batches.find((b) => b.sessionId === 'sess-brand-new');
    assert.ok(newBatch, 'Post-startup brand-new session must be discovered');
    assert.equal(
      newBatch!.isCatchUp,
      false,
      'Post-startup brand-new session must emit isCatchUp=false so HUD switches immediately'
    );

    tailer.stop();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });
});

describe('v2.3.2 Idle CPU/Disk Spike Fixes & Regression Tests', () => {
  it('33. Timed-out RPC hits fake HTTP server exactly once, preserves preferredEndpoint, caches HTTP 404, and falls back only on connection failure', async () => {
    const requestCounts = new Map<string, number>();
    let delayStatusMs = 400;
    const delayedTimers: NodeJS.Timeout[] = [];

    const server = http.createServer((req, res) => {
      const urlPath = req.url ?? '';
      requestCounts.set(urlPath, (requestCounts.get(urlPath) ?? 0) + 1);

      if (urlPath === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ model: 'gemini-3-pro', displayName: 'Gemini 3 Pro', maxTokens: 1_000_000 }],
          })
        );
        return;
      }

      if (urlPath === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ userStatus: {} }));
          }
        }, delayStatusMs);
        delayedTimers.push(timer);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    // Reserve a second unused port that immediately refuses connections (ECONNREFUSED)
    const closedProbe = net.createServer();
    await new Promise<void>((resolve) => closedProbe.listen(0, '127.0.0.1', resolve));
    const closedPort = (closedProbe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closedProbe.close(() => resolve()));

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const livePort = (server.address() as net.AddressInfo).port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-rpc-timeout-'));

    try {
      const client = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        rpcTimeoutMs: 120,
        getExtensionApiHint: () => ({
          csrfToken: 'test-csrf',
          // Put closedPort FIRST to verify connection-refused fallback, and livePort SECOND
          port: closedPort,
          httpPort: livePort,
        }),
      });

      // Step 1: Connection-refused on closedPort falls back cleanly to livePort and sets preferredEndpoint
      const models = await client.fetchAvailableModels(true);
      assert.equal(models.length, 1);
      assert.deepEqual(client.getPreferredEndpointForTesting(), {
        protocol: 'http',
        port: livePort,
      });

      // Step 2: Timeout on GetUserStatus MUST hit server EXACTLY ONCE (no duplicate http/https or closedPort retry!)
      // and MUST preserve preferredEndpoint!
      const statusRes = await client.fetchUserStatusRaw(false);
      assert.equal(statusRes, null);
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/GetUserStatus'),
        1,
        'Timed-out RPC must arrive at server exactly once without retrying same or other endpoints'
      );
      assert.deepEqual(
        client.getPreferredEndpointForTesting(),
        { protocol: 'http', port: livePort },
        'Timeout must NOT clear preferredEndpoint because the server is alive'
      );

      // Step 3: HTTP 404 on ListProjects must hit server once, cache as unsupported, and skip future requests
      await client.fetchConversationMetadata(true);
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        1,
        'HTTP 404 RPC should only be attempted once per server'
      );
      assert.equal(
        client.isRpcMarkedUnsupported('/exa.language_server_pb.LanguageServerService/ListProjects'),
        true
      );
      await client.fetchConversationMetadata(true, { bypassCooldown: true });
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        1,
        'Cached HTTP 404 RPC must not be called again while the same server is alive'
      );
    } finally {
      for (const t of delayedTimers) {
        clearTimeout(t);
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('34. 10 concurrent fetchConversationMetadata(true) calls trigger only 1 fetch, enforce force cooldown, remember parentless sessions, and read SQLite summaries read-only', async () => {
    const requestCounts = new Map<string, number>();
    const server = http.createServer((req, res) => {
      const urlPath = req.url ?? '';
      requestCounts.set(urlPath, (requestCounts.get(urlPath) ?? 0) + 1);
      setTimeout(() => {
        if (urlPath === '/exa.language_server_pb.LanguageServerService/ListProjects') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ projectIds: ['proj-1'] }));
          return;
        }
        if (urlPath === '/exa.language_server_pb.LanguageServerService/ReadProjects') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              projects: [
                {
                  id: 'proj-1',
                  projectResources: {
                    resources: [{ gitFolder: { folderUri: 'file:///C:/work/DemoRepo' } }],
                  },
                },
              ],
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      }, 60);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-meta-dedup-'));

    // Create a real SQLite conversation_summaries.db in tmpDir when node:sqlite is available
    let createdSqliteDb = false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const sqliteMod = require('node:sqlite') as {
        DatabaseSync?: new (p: string) => { exec: (sql: string) => void; close: () => void };
      };
      if (sqliteMod?.DatabaseSync) {
        const dbPath = path.join(tmpDir, 'conversation_summaries.db');
        const db = new sqliteMod.DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            project_id TEXT NOT NULL DEFAULT '',
            workspace_uris TEXT NOT NULL DEFAULT '',
            parent_conversation_id TEXT NOT NULL DEFAULT '',
            agent_name TEXT NOT NULL DEFAULT ''
          );
          INSERT INTO conversation_summaries VALUES
            ('root-1', 'SQLite Root Title', 'proj-1', '', '', ''),
            ('child-1', '', 'proj-1', '["file:///C:/work/DemoRepo"]', 'root-1', 'DeepCoder'),
            ('grandchild-1', '', 'proj-1', '', 'child-1', 'DeepCoderWorkerL0');
        `);
        db.close();
        createdSqliteDb = true;
      }
    } catch {
      createdSqliteDb = false;
    }

    try {
      const client = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        minForceMetadataRefreshIntervalMs: 15_000,
        getExtensionApiHint: () => ({ csrfToken: 'test-csrf', port }),
      });

      // Fire 10 concurrent force=true calls simultaneously
      const results = await Promise.all(
        Array.from({ length: 10 }, () => client.fetchConversationMetadata(true))
      );

      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        1,
        '10 concurrent fetchConversationMetadata(true) calls must execute ListProjects exactly once'
      );
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ReadProjects'),
        1,
        '10 concurrent fetchConversationMetadata(true) calls must execute ReadProjects exactly once'
      );
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') ?? 0,
        0,
        'Heavy GetAllCascadeTrajectories RPC must NOT be called'
      );
      assert.equal(
        requestCounts.get('/product.v1.ConversationService/ListConversations') ?? 0,
        0,
        'Always-404 ListConversations RPC must NOT be called'
      );

      if (createdSqliteDb) {
        const directRead = readConversationSummariesFromSqliteDb(
          path.join(tmpDir, 'conversation_summaries.db')
        );
        assert.ok(directRead && directRead.size === 3);
        const meta = results[0];
        assert.equal(meta.get('root-1')?.title, 'SQLite Root Title');
        // workspacePath for root-1 was empty in SQLite and must be resolved via ReadProjects(proj-1)!
        assert.ok(
          meta.get('root-1')?.workspacePath?.toLowerCase().includes('demorepo'),
          `Expected root-1 workspacePath from ReadProjects, got ${meta.get('root-1')?.workspacePath}`
        );
        assert.equal(meta.get('child-1')?.parentConversationId, 'root-1');
        assert.equal(meta.get('child-1')?.roleName, 'DeepCoder');
        assert.equal(meta.get('grandchild-1')?.parentConversationId, 'child-1');
        assert.equal(meta.get('grandchild-1')?.rootConversationId, 'root-1');
      }

      // Immediate subsequent force=true must be suppressed by minForceMetadataRefreshIntervalMs
      await client.fetchConversationMetadata(true);
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        1,
        'force=true within minimum cooldown interval must reuse cached metadata'
      );

      // Verify sessionsWithoutParent memory with cooldown disabled
      const client2 = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        minForceMetadataRefreshIntervalMs: 0,
        getExtensionApiHint: () => ({ csrfToken: 'test-csrf', port }),
      });
      const beforeCount =
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects') ?? 0;
      await client2.fetchConversationMetadata(true, { reasonSessionId: 'root-no-parent' });
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        beforeCount + 1
      );
      // Calling again for the same parentless session ID must NOT re-query!
      await client2.fetchConversationMetadata(true, { reasonSessionId: 'root-no-parent' });
      assert.equal(
        requestCounts.get('/exa.language_server_pb.LanguageServerService/ListProjects'),
        beforeCount + 1,
        'Same session ID without parent must be remembered and must not trigger repeated forced fetches'
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('35. Old transcript with atime-only update is ignored and preserves currentSessionId', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-atime-'));
    const activeLogs = path.join(tmpBase, 'brain', 'sess-active', '.system_generated', 'logs');
    const oldLogs = path.join(tmpBase, 'brain', 'sess-old-seen', '.system_generated', 'logs');
    const unseenOldLogs = path.join(tmpBase, 'brain', 'sess-old-unseen', '.system_generated', 'logs');
    fs.mkdirSync(activeLogs, { recursive: true });
    fs.mkdirSync(oldLogs, { recursive: true });

    const activePath = path.join(activeLogs, 'transcript.jsonl');
    const oldPath = path.join(oldLogs, 'transcript.jsonl');
    const unseenOldPath = path.join(unseenOldLogs, 'transcript.jsonl');

    fs.writeFileSync(
      activePath,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Active session' }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      oldPath,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Old archived session' }) + '\n',
      'utf8'
    );
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(oldPath, twoHoursAgo, twoHoursAgo);

    const tailer = new IncrementalLogTailer({
      antigravityRootDir: tmpBase,
      debounceMs: 20,
      activeWindowMs: 30 * 60_000,
    });
    const emittedSessionIds: string[] = [];
    tailer.on('lines', (b) => emittedSessionIds.push(b.sessionId));

    try {
      await tailer.detectAndAttachActiveSessions();
      assert.equal(tailer.getCurrentSessionId(), 'sess-active');
      assert.deepEqual(emittedSessionIds, ['sess-active']);

      // Case A: Simulate Windows read-only open updating ONLY atime on a previously seen old file
      fs.utimesSync(oldPath, new Date(), twoHoursAgo);
      const handledSeen = await tailer.readLiveSessionFromLogsDir('sess-old-seen', oldLogs);
      assert.equal(handledSeen, false, 'atime-only event on known old transcript must be ignored');
      assert.equal(tailer.getCurrentSessionId(), 'sess-active');
      assert.equal(tailer.getLastByteOffset(oldPath), 0);
      assert.deepEqual(emittedSessionIds, ['sess-active']);

      // Case B: Simulate an old file never seen during initial scan (outside activeWindowMs)
      fs.mkdirSync(unseenOldLogs, { recursive: true });
      fs.writeFileSync(
        unseenOldPath,
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Unseen old session' }) + '\n',
        'utf8'
      );
      fs.utimesSync(unseenOldPath, new Date(), twoHoursAgo);
      const handledUnseen = await tailer.readLiveSessionFromLogsDir('sess-old-unseen', unseenOldLogs);
      assert.equal(
        handledUnseen,
        false,
        'First-seen old file outside activeWindowMs must only record stat and not attach'
      );
      assert.equal(tailer.getCurrentSessionId(), 'sess-active');
      assert.equal(tailer.getLastByteOffset(unseenOldPath), 0);
      assert.deepEqual(emittedSessionIds, ['sess-active']);
    } finally {
      tailer.stop();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('36. Appending a new line to an old transcript attaches and reads normally', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-resume-old-'));
    const activeLogs = path.join(tmpBase, 'brain', 'sess-active', '.system_generated', 'logs');
    const oldLogs = path.join(tmpBase, 'brain', 'sess-old-resumed', '.system_generated', 'logs');
    fs.mkdirSync(activeLogs, { recursive: true });
    fs.mkdirSync(oldLogs, { recursive: true });

    const activePath = path.join(activeLogs, 'transcript.jsonl');
    const oldPath = path.join(oldLogs, 'transcript.jsonl');

    fs.writeFileSync(
      activePath,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Current session' }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      oldPath,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Earlier prompt 2h ago' }) + '\n',
      'utf8'
    );
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(oldPath, twoHoursAgo, twoHoursAgo);

    const tailer = new IncrementalLogTailer({
      antigravityRootDir: tmpBase,
      debounceMs: 20,
      activeWindowMs: 30 * 60_000,
    });
    const batches: Array<{ sessionId: string; lines: string[]; byteOffsetStart: number }> = [];
    tailer.on('lines', (b) =>
      batches.push({ sessionId: b.sessionId, lines: b.lines, byteOffsetStart: b.byteOffsetStart })
    );

    try {
      await tailer.detectAndAttachActiveSessions();
      assert.equal(tailer.getCurrentSessionId(), 'sess-active');

      // First verify atime-only does NOT attach
      fs.utimesSync(oldPath, new Date(), twoHoursAgo);
      assert.equal(await tailer.readLiveSessionFromLogsDir('sess-old-resumed', oldLogs), false);
      assert.equal(batches.length, 1);

      // Now user resumes the old conversation -> new line appended (size & mtimeMs both change!)
      fs.appendFileSync(
        oldPath,
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'Resuming old conversation!' }) + '\n',
        'utf8'
      );
      const handledResume = await tailer.readLiveSessionFromLogsDir('sess-old-resumed', oldLogs);
      assert.equal(handledResume, true, 'Appending a new line to an old session must attach and read');
      assert.equal(tailer.getCurrentSessionId(), 'sess-old-resumed');
      const resumedBatch = batches.find((b) => b.sessionId === 'sess-old-resumed');
      assert.ok(resumedBatch);
      assert.equal(resumedBatch!.lines.length, 2);
      assert.ok(resumedBatch!.lines[1].includes('Resuming old conversation!'));

      // Appending a second incremental line must read only the newly appended bytes
      const offsetAfterResume = tailer.getLastByteOffset(oldPath);
      fs.appendFileSync(
        oldPath,
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Welcome back!' }) + '\n',
        'utf8'
      );
      const handledFollowUp = await tailer.readLiveSessionFromLogsDir('sess-old-resumed', oldLogs);
      assert.equal(handledFollowUp, true);
      const lastBatch = batches[batches.length - 1];
      assert.equal(lastBatch.sessionId, 'sess-old-resumed');
      assert.equal(lastBatch.byteOffsetStart, offsetAfterResume);
      assert.equal(lastBatch.lines.length, 1);
      assert.ok(lastBatch.lines[0].includes('Welcome back!'));
    } finally {
      tailer.stop();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('37. ProjectScanScheduler skips 90s scans while unfocused, runs once on refocus (debounced + cooldown), and IncrementalLogTailer slows/backs off scan interval', async () => {
    let fakeNow = 1_000_000;
    let scanCount = 0;

    const scheduler = new ProjectScanScheduler({
      intervalMs: 60,
      focusDebounceMs: 40,
      minRefocusRefreshMs: 500,
      initialFocused: false,
      now: () => fakeNow,
      onScan: async () => {
        scanCount++;
        return true;
      },
    });

    try {
      scheduler.start(true);
      // Wait > 3 periodic intervals while unfocused -> MUST NOT run!
      await new Promise((r) => setTimeout(r, 210));
      assert.equal(scanCount, 0, 'Periodic scan must NEVER execute while window is unfocused');

      // Rapidly oscillate focus -> blur -> focus -> MUST debounce into a SINGLE run!
      scheduler.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 15));
      scheduler.setWindowFocused(false);
      await new Promise((r) => setTimeout(r, 15));
      scheduler.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(scanCount, 1, 'Regaining focus must run exactly once after debounce');

      // Rapidly switch away and back within minRefocusRefreshMs -> MUST NOT trigger extra scan!
      scheduler.setWindowFocused(false);
      fakeNow += 100; // < 500ms minRefocusRefreshMs
      scheduler.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 55));
      assert.equal(
        scanCount,
        1,
        'Quick focus toggle within minRefocusRefreshMs after last success must not re-trigger scan'
      );

      // Blur again for > 3 intervals while advancing clock past minRefocusRefreshMs
      scheduler.setWindowFocused(false);
      fakeNow += 600;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(scanCount, 1, 'Periodic timer must remain stopped while unfocused');

      // Focus once more -> runs once after debounce
      scheduler.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(scanCount, 2, 'Refocusing after cooldown elapsed should run one refresh');
    } finally {
      scheduler.stop();
    }

    // Verify IncrementalLogTailer slows down while unfocused and snaps back on focus regain
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-focus-tailer-'));
    const tailer = new IncrementalLogTailer({
      antigravityRootDir: tmpBase,
      sessionScanIntervalMs: 800,
      unfocusedScanIntervalMs: 20_000,
      maxIdleFocusedScanIntervalMs: 10_000,
      initialWindowFocused: true,
    });
    try {
      assert.equal(tailer.getCurrentScanIntervalMs(), 800);
      tailer.setWindowFocused(false);
      assert.equal(
        tailer.getCurrentScanIntervalMs(),
        20_000,
        'Unfocused tailer must slow down periodic scan to 10-30s range'
      );
      tailer.setWindowFocused(true);
      assert.equal(
        tailer.getCurrentScanIntervalMs(),
        800,
        'Focused tailer must immediately restore active scan interval'
      );
    } finally {
      tailer.stop();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('38. Chunked async tokenization yields to event loop without altering line order or token totals', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(
        JSON.stringify({
          step_index: i * 2,
          type: 'USER_INPUT',
          created_at: new Date(1_700_000_000_000 + i * 2000).toISOString(),
          content: `사용자 질문 #${i}: 긴 컨텍스트 토큰 계산이 이벤트 루프를 막지 않는지 검증합니다.`,
        })
      );
      lines.push(
        JSON.stringify({
          step_index: i * 2 + 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-3-pro',
          created_at: new Date(1_700_000_000_000 + i * 2000 + 1000).toISOString(),
          thinking: `Step ${i} reasoning chunk with detailed analysis of token budgeting and non-blocking event loop yielding.`,
          content: `응답 #${i}: 분할 토큰화가 정상 동작합니다.`,
          usage: {
            input_tokens: 1000 + i * 50,
            output_tokens: 80,
            cache_read_tokens: 500 + i * 20,
          },
        })
      );
    }
    const followUpLine = JSON.stringify({
      step_index: 999,
      type: 'USER_INPUT',
      created_at: new Date(1_700_000_999_000).toISOString(),
      content: 'Strict FIFO follow-up line queued mid-flight',
    });

    const cfg = { tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 };
    const syncTracker = new MultiSessionTracker(cfg);
    syncTracker.ingestBatch({
      sessionId: 'large-sess',
      filePath: '/tmp/large.jsonl',
      lines,
      isNewSession: true,
      isCatchUp: true,
    });
    syncTracker.ingestBatch({
      sessionId: 'large-sess',
      filePath: '/tmp/large.jsonl',
      lines: [followUpLine],
      isNewSession: false,
      isCatchUp: false,
    });

    const asyncTracker = new MultiSessionTracker(cfg);
    let interleavedTicks = 0;
    let keepTicking = true;
    const tickLoop = (): void => {
      if (!keepTicking) {
        return;
      }
      interleavedTicks++;
      setImmediate(tickLoop);
    };
    setImmediate(tickLoop);

    // Queue large batch AND immediately queue follow-up batch mid-flight for the SAME session
    const p1 = asyncTracker.ingestBatchAsync({
      sessionId: 'large-sess',
      filePath: '/tmp/large.jsonl',
      lines,
      isNewSession: true,
      isCatchUp: true,
      maxLinesPerChunk: 10,
    });
    const p2 = asyncTracker.ingestBatchAsync({
      sessionId: 'large-sess',
      filePath: '/tmp/large.jsonl',
      lines: [followUpLine],
      isNewSession: false,
      isCatchUp: false,
      maxLinesPerChunk: 10,
    });

    await Promise.all([p1, p2]);
    keepTicking = false;

    assert.ok(
      interleavedTicks >= 5,
      `Expected >= 5 interleaved setImmediate ticks during chunked ingestion, got ${interleavedTicks}`
    );

    const syncState = syncTracker.getSessionEntry('large-sess')!.parser.getState();
    const asyncState = asyncTracker.getSessionEntry('large-sess')!.parser.getState();
    assert.equal(asyncState.activeContextTokens, syncState.activeContextTokens);
    assert.equal(asyncState.sessionCumulativeTokens, syncState.sessionCumulativeTokens);
    assert.equal(asyncState.effectiveTokens, syncState.effectiveTokens);
    assert.equal(asyncState.turnCount, syncState.turnCount);
    assert.equal(asyncState.plannerStepCount, syncState.plannerStepCount);

    const syncEvents = syncTracker.getAllEventsForExport('large-sess');
    const asyncEvents = asyncTracker.getAllEventsForExport('large-sess');
    assert.equal(asyncEvents.length, syncEvents.length);
    assert.deepEqual(
      asyncEvents.map((e) => `${e.stepIndex}:${e.category}:${e.stepDeltaTokens}`),
      syncEvents.map((e) => `${e.stepIndex}:${e.category}:${e.stepDeltaTokens}`),
      'Chunked async ingestion must preserve exact event order and per-step token counts'
    );
    assert.equal(
      asyncEvents[asyncEvents.length - 1].stepIndex,
      999,
      'Mid-flight queued follow-up batch must be processed strictly AFTER the initial large batch'
    );
  });

  it('39. Filters outside-of-project sentinel, clears dead cachedServer on connection failure, tracks concurrent reasonSessionIds without blacklisting on outage, and falls back to annotations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-review-b-'));
    let activePort = 0;
    let listProjectsCalls = 0;

    const server1 = http.createServer((req, res) => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/ListProjects') {
        listProjectsCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projectIds: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const server2 = http.createServer((req, res) => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/ListProjects') {
        listProjectsCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projectIds: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server1.listen(0, '127.0.0.1', r));
    const port1 = (server1.address() as net.AddressInfo).port;
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', r));
    const port2 = (server2.address() as net.AddressInfo).port;
    activePort = port1;

    try {
      // 1. SQLite sentinel `outside-of-project` must be stripped to undefined
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const sqliteMod = require('node:sqlite') as {
          DatabaseSync?: new (p: string) => { exec: (sql: string) => void; close: () => void };
        };
        if (sqliteMod?.DatabaseSync) {
          const dbPath = path.join(tmpDir, 'conversation_summaries.db');
          const db = new sqliteMod.DatabaseSync(dbPath);
          db.exec(`
            CREATE TABLE conversation_summaries (
              conversation_id TEXT PRIMARY KEY,
              title TEXT NOT NULL DEFAULT '',
              project_id TEXT NOT NULL DEFAULT '',
              workspace_uris TEXT NOT NULL DEFAULT '',
              parent_conversation_id TEXT NOT NULL DEFAULT '',
              agent_name TEXT NOT NULL DEFAULT ''
            );
            INSERT INTO conversation_summaries VALUES
              ('orphan-1', 'Standalone Chat', 'outside-of-project', '', '', '');
          `);
          db.close();

          const readMap = readConversationSummariesFromSqliteDb(dbPath);
          assert.ok(readMap && readMap.has('orphan-1'));
          assert.equal(
            readMap!.get('orphan-1')?.projectId,
            undefined,
            'outside-of-project sentinel must not leak as a projectId'
          );
          fs.rmSync(dbPath, { force: true });
        }
      } catch {
        // node:sqlite unavailable
      }

      // 2. Fallback to annotations/*.pbtxt even if node:sqlite is available when DB is absent/unreadable
      const annDir = path.join(tmpDir, 'annotations');
      fs.mkdirSync(annDir, { recursive: true });
      fs.writeFileSync(path.join(annDir, 'ann-sess.pbtxt'), 'title: "Annotation Fallback Title"\n', 'utf8');

      // 3. Total outage must NOT permanently blacklist reasonSessionId
      const closedProbe = net.createServer();
      await new Promise<void>((r) => closedProbe.listen(0, '127.0.0.1', r));
      const deadPort = (closedProbe.address() as net.AddressInfo).port;
      await new Promise<void>((r) => closedProbe.close(() => r()));

      const outageTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-outage-'));
      let hintPort = deadPort;
      const outageClient = new LocalAntigravityServerClient({
        antigravityDataDir: outageTmpDir,
        minForceMetadataRefreshIntervalMs: 0,
        getExtensionApiHint: () => ({ csrfToken: 'c', port: hintPort }),
      });
      await outageClient.fetchConversationMetadata(true, { reasonSessionId: 'retry-after-outage' });
      // Now bring up live server on port1: dead cachedServer must have been cleared AND retry-after-outage must NOT be blacklisted!
      hintPort = port1;
      const beforeRetry = listProjectsCalls;
      await outageClient.fetchConversationMetadata(true, { reasonSessionId: 'retry-after-outage' });
      assert.equal(
        listProjectsCalls,
        beforeRetry + 1,
        'After connection outage clears cachedServer, reasonSessionId must still be retried once server recovers'
      );
      fs.rmSync(outageTmpDir, { recursive: true, force: true });

      // 4. Concurrent calls with DIFFERENT reasonSessionIds must record ALL parentless IDs,
      //    and restarting server on a new port must invalidate dead cachedServer cleanly
      const client = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        minForceMetadataRefreshIntervalMs: 0,
        getExtensionApiHint: () => ({ csrfToken: `tok-${activePort}`, port: activePort }),
      });
      const [mA, mB] = await Promise.all([
        client.fetchConversationMetadata(true, { reasonSessionId: 'root-A' }),
        client.fetchConversationMetadata(true, { reasonSessionId: 'root-B' }),
      ]);
      assert.equal(mA.get('ann-sess')?.title, 'Annotation Fallback Title');
      assert.equal(mB.get('ann-sess')?.title, 'Annotation Fallback Title');

      const callsAfterConcurrent = listProjectsCalls;
      // Both root-A and root-B should now be remembered as parentless!
      await client.fetchConversationMetadata(true, { reasonSessionId: 'root-A' });
      await client.fetchConversationMetadata(true, { reasonSessionId: 'root-B' });
      assert.equal(
        listProjectsCalls,
        callsAfterConcurrent,
        'Concurrent callers reasonSessionIds must all be remembered as parentless'
      );

      // Kill server1 and switch extension hint to server2 (simulating agy.exe restart)
      server1.closeAllConnections?.();
      await new Promise<void>((r) => server1.close(() => r()));
      activePort = port2;

      // First call fails against dead port1 and clears cachedServer; second call discovers port2!
      await client.fetchConversationMetadata(true, { bypassCooldown: true });
      const beforePort2 = listProjectsCalls;
      await client.fetchConversationMetadata(true, { bypassCooldown: true });
      assert.equal(
        listProjectsCalls,
        beforePort2 + 1,
        'Dead cachedServer must be invalidated on connection failure so restarted server is discovered'
      );
    } finally {
      server1.closeAllConnections?.();
      server2.closeAllConnections?.();
      await new Promise<void>((r) => server1.close(() => r()));
      await new Promise<void>((r) => server2.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('40. ingestBatchAsync preserves exact isFirstSeen lastActivityMs and cross-chunk USER_INPUT root switching parity with sync ingestBatch', async () => {
    const oldTs = Date.now() - 2 * 60 * 60_000;
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(oldTs + i * 1000).toISOString(),
          content: `Historical turn line ${i}`,
        })
      );
    }

    const cfg = { tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 };
    const syncTracker = new MultiSessionTracker(cfg);
    syncTracker.ingestBatch({
      sessionId: 'hist-sess',
      filePath: '/tmp/hist.jsonl',
      lines,
      isNewSession: true,
      isCatchUp: false,
      fileMtimeMs: oldTs + 40_000,
    });

    const asyncTracker = new MultiSessionTracker(cfg);
    await asyncTracker.ingestBatchAsync({
      sessionId: 'hist-sess',
      filePath: '/tmp/hist.jsonl',
      lines,
      isNewSession: true,
      isCatchUp: false,
      fileMtimeMs: oldTs + 40_000,
      maxLinesPerChunk: 10,
    });

    assert.equal(
      asyncTracker.getSessionEntry('hist-sess')!.lastActivityMs,
      syncTracker.getSessionEntry('hist-sess')!.lastActivityMs,
      'Chunked async ingestion must not overwrite first-seen historical lastActivityMs with Date.now()'
    );

    // Also verify cross-chunk USER_INPUT in chunk 0 still switches active Root when followed by non-USER_INPUT chunks
    const liveLines: string[] = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date().toISOString(),
        content: 'Switch root from chunk 0!',
      }),
    ];
    for (let i = 1; i <= 25; i++) {
      liveLines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: `Follow-up planner step ${i}`,
        })
      );
    }
    await asyncTracker.ingestBatchAsync({
      sessionId: 'new-live-root',
      filePath: '/tmp/live.jsonl',
      lines: liveLines,
      isNewSession: true,
      isCatchUp: false,
      maxLinesPerChunk: 10,
    });
    assert.equal(
      asyncTracker.getRootSessionId(),
      'new-live-root',
      'USER_INPUT in chunk 0 must switch Root even when final chunk has only PLANNER_RESPONSE'
    );
  });

  it('41. attachSessionById completes multi-chunk reads and preserves isNewSession and byteOffsetStart when chunk 1 has no newline', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-multichunk-'));
    const logsDir = path.join(tmpDir, 'brain', 'big-sess', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, 'transcript_full.jsonl');

    const hugeLine =
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'X'.repeat(80 * 1024) }) + '\n';
    const tailLine =
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished' }) +
      '\n';
    fs.writeFileSync(filePath, hugeLine + tailLine, 'utf8');
    const totalSize = fs.statSync(filePath).size;

    const tailer = new IncrementalLogTailer({
      antigravityRootDir: tmpDir,
      maxReadChunkBytes: 64 * 1024,
    });
    const emitted: Array<{
      lineCount: number;
      isNewSession: boolean;
      byteOffsetStart: number;
      byteOffsetEnd: number;
    }> = [];
    tailer.on('lines', (b) =>
      emitted.push({
        lineCount: b.lines.length,
        isNewSession: b.isNewSession,
        byteOffsetStart: b.byteOffsetStart,
        byteOffsetEnd: b.byteOffsetEnd,
      })
    );

    try {
      const ok = await tailer.attachSessionById('big-sess');
      assert.equal(ok, true);
      assert.equal(
        tailer.getLastByteOffset(filePath),
        totalSize,
        'attachSessionById must finish reading all chunks before resolving'
      );
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].lineCount, 2);
      assert.equal(
        emitted[0].isNewSession,
        true,
        'isNewSession must be preserved when chunk 1 contains no newline'
      );
      assert.equal(emitted[0].byteOffsetStart, 0);
      assert.equal(emitted[0].byteOffsetEnd, totalSize);
    } finally {
      tailer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('42. Root conversation spawning a subagent and receiving its sender=<childUuid> reply never becomes a child of its own subagent', async () => {
    const rootUuid = '726ff042-2a59-4cc7-ac9b-e8aa39e8e075';
    const childUuid = '0daecc3e-54c8-4781-bd7e-f06ae5681ceb';
    const otherRootUuid = '903da9b2-ef79-438c-ae30-33309aa1d86f';

    const tracker = new MultiSessionTracker({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });

    // Another active Root conversation exists
    tracker.ingestBatch({
      sessionId: otherRootUuid,
      filePath: '/other/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: true,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-02T11:00:00Z',
          content: 'Other project chat',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-02T11:01:00Z',
          input_tokens: 10_000,
          cache_read_tokens: 80_000,
          output_tokens: 500,
        }),
      ],
    });

    // Main Root conversation spawns a subagent, then receives its completion SYSTEM_MESSAGE (`sender=<childUuid>`)
    tracker.ingestBatch({
      sessionId: rootUuid,
      filePath: '/root/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: false,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-02T11:10:00Z',
          content: 'Fix CPU spike /boost',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-02T11:10:15Z',
          input_tokens: 5_000,
          cache_read_tokens: 25_000,
          output_tokens: 400,
          tool_calls: [
            { name: 'invoke_subagent', args: { TypeName: 'DeepCoder', Role: 'Fix Engineer', Prompt: 'Fix it' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-02T11:10:16Z',
          content: `Created the following subagent:\n{"conversationId":"${childUuid}"}`,
        }),
        // Subagent reports completion back to parent Root with sender=<childUuid>!
        JSON.stringify({
          step_index: 13,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-02T11:44:55Z',
          content: `[Message] timestamp=2026-12-02T11:44:55Z sender=${childUuid} priority=MESSAGE_PRIORITY_HIGH content=DeepCoder pipeline completed.`,
        }),
        JSON.stringify({
          step_index: 14,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-02T11:45:00Z',
          input_tokens: 6_000,
          cache_read_tokens: 205_000,
          output_tokens: 800,
          content: 'All fixed!',
        }),
      ],
    });

    // Subagent transcript itself has sender=<rootUuid>
    tracker.ingestBatch({
      sessionId: childUuid,
      filePath: '/child/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: false,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-02T11:10:16Z',
          content: `[Message] timestamp=2026-12-02T11:10:16Z sender=${rootUuid} content=Fix it`,
        }),
      ],
    });

    const rootEntry = tracker.getSessionEntry(rootUuid)!;
    const childEntry = tracker.getSessionEntry(childUuid)!;
    assert.equal(
      rootEntry.parentSessionId,
      null,
      'Root conversation must NEVER be demoted to a child of its own subagent'
    );
    assert.equal(rootEntry.parser.getParentSessionId(), null);
    assert.equal(childEntry.parentSessionId, rootUuid);
    assert.equal(tracker.getRootSessionId(), rootUuid, 'Root conversation must remain active in HUD');
    assert.ok(
      rootEntry.parser.getState().activeContextTokens >= 210_000,
      'Root conversation live tokens must continue updating'
    );
  });

  it('43. LocalQuotaClient debounces rapid window refocus toggles and enforces minimum refocus cooldown', async () => {
    let usageCalls = 0;
    const client = new LocalQuotaClient({
      pollIntervalSeconds: 60,
      focusDebounceMs: 30,
      minRefocusPollIntervalMs: 300,
      runner: async (_cmd, args) => {
        if (args.includes('/usage')) {
          usageCalls++;
          return {
            returncode: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              buckets: [
                {
                  group_id: 'gemini',
                  group_name: 'Gemini Models',
                  remaining_fraction: 0.85,
                  window_type: '5h',
                },
              ],
            }),
            stderr: '',
          };
        }
        return { returncode: 0, stdout: '{}', stderr: '' };
      },
    });

    try {
      await client.pollOnce();
      assert.equal(usageCalls, 1);

      // Rapid blur -> focus toggles within minRefocusPollIntervalMs must NOT trigger extra agy polls!
      client.setWindowFocused(false);
      client.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        usageCalls,
        1,
        'Quick focus regain within cooldown must not spam agy CLI subprocesses'
      );

      // Wait past cooldown, then oscillate blur -> focus -> blur -> focus -> debounces to ONE poll
      await new Promise((r) => setTimeout(r, 280));
      client.setWindowFocused(false);
      client.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 10));
      client.setWindowFocused(false);
      client.setWindowFocused(true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(usageCalls, 2, 'Refocus after cooldown should run exactly once after debounce');
    } finally {
      client.stop();
    }
  });
});

describe('v2.3.3 Root Stability & QuotaHub v2.3.1 Synchronization Tests', () => {
  it('44. 90s metadata refresh and catch-up batches never overwrite active live Root or flicker live -> recent', () => {
    const tracker = new MultiSessionTracker({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });
    const now = Date.now();
    tracker.setProjectLock(false, ['/ws/alpha']);

    // 1. User actively sends USER_INPUT in Root A -> active Root is A with source === 'live'
    tracker.ingestBatch({
      sessionId: 'root-A',
      filePath: '/a/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: false,
      fileMtimeMs: now - 5_000,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(now - 5_000).toISOString(),
          content: 'Active Workspaces:\n- /ws/alpha\nWork on A',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(now - 4_000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 15_000,
          cache_read_tokens: 0,
          output_tokens: 300,
        }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'root-A');
    assert.equal(tracker.getRootSelectionSource(), 'live');

    // 2. Parallel background Root B emits an autonomous step with a NEWER timestamp -> anti-ping-pong keeps A
    tracker.ingestBatch({
      sessionId: 'root-B',
      filePath: '/b/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: false,
      fileMtimeMs: now,
      lines: [
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(now).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 20_000,
          cache_read_tokens: 0,
          output_tokens: 400,
          content: 'Background autonomous step in B',
        }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'root-A');
    assert.equal(tracker.getRootSelectionSource(), 'live');

    // 3. 90s periodic project scan calls updateConversationMetadata(meta) (candidateSessionId === undefined, isCatchUp === true)
    //    MUST NOT overwrite root-A with fresher root-B AND MUST NOT downgrade 'live' -> 'recent'!
    tracker.updateConversationMetadata(
      new Map([
        ['root-A', { conversationId: 'root-A', title: 'Alpha Chat', workspacePath: '/ws/alpha' }],
        ['root-B', { conversationId: 'root-B', title: 'Beta Chat', workspacePath: '/ws/beta' }],
      ])
    );
    assert.equal(
      tracker.getRootSessionId(),
      'root-A',
      '90s metadata refresh must NOT overwrite active live Root with fresher background Root B'
    );
    assert.equal(
      tracker.getRootSelectionSource(),
      'live',
      '90s metadata refresh must NOT downgrade live -> recent'
    );

    // 4. Late catch-up batch on another session C also must NOT overwrite root-A or flicker live -> recent
    tracker.ingestBatch({
      sessionId: 'root-C',
      filePath: '/c/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: true,
      fileMtimeMs: now + 2_000,
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(now + 2_000).toISOString(),
          content: 'Catch-up C',
        }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'root-A');
    assert.equal(tracker.getRootSelectionSource(), 'live');

    // 5. Enabling strict project lock to a DIFFERENT workspace invalidates root-A and switches cleanly to matching root-B
    tracker.setProjectLock(true, ['/ws/beta']);
    assert.equal(
      tracker.getRootSessionId(),
      'root-B',
      'Enabling strict project lock must still filter out non-matching live Root'
    );
  });

  it('45. QuotaHub v2.3.1 integer percentage rule (<= 0.5% -> 0%) is consistent across all output paths', () => {
    // Direct helper boundaries
    assert.equal(formatQuotaDisplayPct(0.0), 0);
    assert.equal(formatQuotaDisplayPct(0.4), 0);
    assert.equal(formatQuotaDisplayPct(0.5), 0, '0.5% must clamp to 0%, never JS Math.round(0.5)=1');
    assert.equal(formatQuotaDisplayPct(0.6), 1);
    assert.equal(formatQuotaDisplayPct(15.0), 15);
    assert.equal(formatQuotaDisplayPct(99.95), 100);
    assert.equal(isQuotaExhausted(0.4), true);
    assert.equal(isQuotaExhausted(0.5), true);
    assert.equal(isQuotaExhausted(0.6), false);

    // agy CLI snapshot path: 0.4% -> 0%, 0.6% -> 1%
    const nowMs = Date.parse('2026-12-11T10:00:00Z');
    const snap04 = buildQuotaSnapshotFromAgyPayloads({
      usagePayload: {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.004, reset_time: '2026-12-11T12:00:00Z' },
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.006, reset_time: '2026-12-15T10:00:00Z' },
                ],
              },
            ],
          },
        },
      },
      nowMs,
    });
    assert.ok(snap04);
    assert.equal(snap04.primaryRemainingPct, 0);
    assert.equal(snap04.models.find((m) => m.windowType === 'ROLLING_5H')?.remainingPercentage, 0);
    assert.equal(snap04.models.find((m) => m.windowType === 'WEEKLY_7D')?.remainingPercentage, 1);

    // RPC fallback path: 0.4% -> 0%, 0.5% -> 0%, 0.6% -> 1%
    const rpcSnap = parseGetUserStatusResponse(
      {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini Models (5h)',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0.005, resetTime: '2026-12-11T12:00:00Z' },
              },
              {
                label: 'Gemini Models (Weekly)',
                modelOrAlias: { model: 'gemini-4-neon-weekly' },
                quotaInfo: { remainingFraction: 0.006, resetTime: '2026-12-15T10:00:00Z' },
              },
            ],
          },
        },
      },
      nowMs
    );
    assert.equal(rpcSnap.models[0].remainingPercentage, 0);
    assert.equal(rpcSnap.models[1].remainingPercentage, 1);
    assert.equal(rpcSnap.primaryRemainingPct, 0);

    // CLI statusline formatter & standalone script: 0.4% and 0.5% -> 0%, 0.6% -> 1%
    const cli04 = formatCliStatuslineFromStdinJson(
      JSON.stringify({ context_window: { total_input_tokens: 1000 }, quota: 0.4 }),
      nowMs
    );
    const cli05 = formatCliStatuslineFromStdinJson(
      JSON.stringify({ context_window: { total_input_tokens: 1000 }, quota: 0.5 }),
      nowMs
    );
    const cli06 = formatCliStatuslineFromStdinJson(
      JSON.stringify({ context_window: { total_input_tokens: 1000 }, quota: 0.6 }),
      nowMs
    );
    assert.ok(cli04.includes('0%'), `Expected 0% for 0.4%, got: ${cli04}`);
    assert.ok(cli05.includes('0%'), `Expected 0% for 0.5%, got: ${cli05}`);
    assert.ok(cli06.includes('1%'), `Expected 1% for 0.6%, got: ${cli06}`);

    const tmpScript = path.join(os.tmpdir(), `ag-hud-cli-pct-${Date.now()}.mjs`);
    fs.writeFileSync(tmpScript, buildStandaloneCliStatuslineScript(), 'utf8');
    try {
      const out05 = execFileSync(process.execPath, [tmpScript], {
        input: JSON.stringify({ context_window: { total_input_tokens: 1000 }, quota: 0.5 }),
        encoding: 'utf8',
      });
      const out06 = execFileSync(process.execPath, [tmpScript], {
        input: JSON.stringify({ context_window: { total_input_tokens: 1000 }, quota: 0.6 }),
        encoding: 'utf8',
      });
      assert.ok(out05.includes('0%'), `Standalone script must display 0% for 0.5%, got: ${out05}`);
      assert.ok(out06.includes('1%'), `Standalone script must display 1% for 0.6%, got: ${out06}`);
    } finally {
      fs.rmSync(tmpScript, { force: true });
    }
  });

  it('46. QuotaHub v2.3.1 weekly bottleneck rule prevents 7d=15% from hiding 5h=0% exhaustion across CLI and RPC paths', () => {
    const nowMs = Date.parse('2026-12-11T10:00:00Z');
    const makeBucket = (win: 'ROLLING_5H' | 'WEEKLY_7D', pct: number) => ({
      bucketId: win === 'ROLLING_5H' ? 'ag-gemini-5h' : 'ag-gemini-weekly',
      displayName: win === 'ROLLING_5H' ? 'Gemini · 5h' : 'Gemini · Weekly',
      remainingPct: pct,
      windowType: win,
      resetAt: '2026-12-11T14:00:00Z',
      resetCountdown: '4h 0m',
      isUnusedFull: false,
    });

    // 5h = 0%, 7d = 15% -> NOT weekly bottleneck (5h exhaustion must surface!)
    assert.equal(isWeeklyBottleneckForBuckets(makeBucket('ROLLING_5H', 0), makeBucket('WEEKLY_7D', 15)), false);
    // 5h = 10%, 7d = 15% -> NOT weekly bottleneck (5h is tighter!)
    assert.equal(isWeeklyBottleneckForBuckets(makeBucket('ROLLING_5H', 10), makeBucket('WEEKLY_7D', 15)), false);
    // 5h = 78%, 7d = 12% -> IS weekly bottleneck
    assert.equal(isWeeklyBottleneckForBuckets(makeBucket('ROLLING_5H', 78), makeBucket('WEEKLY_7D', 12)), true);
    // 5h = 0.0%, 7d = 0.5% -> BOTH exhausted (<= 0.5%) -> IS weekly bottleneck
    assert.equal(isWeeklyBottleneckForBuckets(makeBucket('ROLLING_5H', 0.0), makeBucket('WEEKLY_7D', 0.5)), true);

    // Full CLI snapshot: 5h = 0%, 7d = 15% -> primary MUST be 5h (0%), primaryIsWeeklyBottleneck === false!
    const snap5hZero = buildQuotaSnapshotFromAgyPayloads({
      usagePayload: {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-11T12:00:00Z' },
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.15, reset_time: '2026-12-16T10:00:00Z' },
                ],
              },
            ],
          },
        },
      },
      remainingCredits: 500,
      nowMs,
    });
    assert.ok(snap5hZero);
    assert.equal(snap5hZero.primaryWindowType, 'ROLLING_5H');
    assert.equal(snap5hZero.primaryRemainingPct, 0);
    assert.equal(snap5hZero.primaryIsWeeklyBottleneck, false);
    assert.equal(snap5hZero.credits?.isActivelyConsuming, true, 'Credits must flag isActivelyConsuming when 5h <= 0.5%');

    // Full CLI snapshot: 5h = 0.4%, 7d = 0.4% -> BOTH exhausted -> primary MUST be 7d (0%), primaryIsWeeklyBottleneck === true!
    const snapBothExhausted = buildQuotaSnapshotFromAgyPayloads({
      usagePayload: {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.004, reset_time: '2026-12-11T12:00:00Z' },
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.004, reset_time: '2026-12-16T10:00:00Z' },
                ],
              },
            ],
          },
        },
      },
      nowMs,
    });
    assert.ok(snapBothExhausted);
    assert.equal(snapBothExhausted.primaryWindowType, 'WEEKLY_7D');
    assert.equal(snapBothExhausted.primaryRemainingPct, 0);
    assert.equal(snapBothExhausted.primaryIsWeeklyBottleneck, true);

    // RPC fallback path: 5h = 0%, 7d = 15% -> primary is 5h (0%), NOT bottleneck
    const rpc5hZero = parseGetUserStatusResponse(
      {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini Models · 5h',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0, resetTime: '2026-12-11T12:00:00Z' },
              },
              {
                label: 'Gemini Models · Weekly',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0.15, resetTime: '2026-12-16T10:00:00Z' },
              },
            ],
          },
        },
      },
      nowMs
    );
    assert.equal(rpc5hZero.primaryWindowType, 'ROLLING_5H');
    assert.equal(rpc5hZero.primaryRemainingPct, 0);
    assert.equal(rpc5hZero.primaryIsWeeklyBottleneck, false);

    // RPC fallback path: 5h = 80%, 7d = 12% -> primary MUST switch to 7d (12%) with weekly bottleneck = true!
    const rpcWeeklyBn = parseGetUserStatusResponse(
      {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini Models · 5h',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0.8, resetTime: '2026-12-11T12:00:00Z' },
              },
              {
                label: 'Gemini Models · Weekly',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0.12, resetTime: '2026-12-16T10:00:00Z' },
              },
            ],
          },
        },
      },
      nowMs
    );
    assert.equal(rpcWeeklyBn.primaryWindowType, 'WEEKLY_7D');
    assert.equal(rpcWeeklyBn.primaryRemainingPct, 12);
    assert.equal(rpcWeeklyBn.primaryIsWeeklyBottleneck, true);
  });

  it('47. StatusBarHud tooltip and Webview render "🔴 완전 소진" (<=0.5%) and "✨ 크레딧 사용 중" when credits actively consume', () => {
    const Module = require('node:module') as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    class MockMarkdownString {
      public value = '';
      public isTrusted = false;
      public supportHtml = false;
      public appendMarkdown(s: string): void {
        this.value += s;
      }
    }
    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'vscode') {
        return {
          MarkdownString: MockMarkdownString,
          ThemeColor: class {
            constructor(public id: string) {}
          },
          StatusBarAlignment: { Right: 2 },
          window: {
            createStatusBarItem: () => ({
              text: '',
              name: '',
              command: '',
              tooltip: null,
              backgroundColor: undefined,
              show: () => {},
              dispose: () => {},
            }),
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const statusBarHudResolved = require.resolve('../ui/StatusBarHud');
    const prevCachedStatusBarHud = require.cache[statusBarHudResolved];
    delete require.cache[statusBarHudResolved];
    try {
      const { StatusBarHud, buildSlimStatusBarText } = require('../ui/StatusBarHud');
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider');

      const nowMs = Date.parse('2026-12-11T10:00:00Z');
      const quotaSnap = buildQuotaSnapshotFromAgyPayloads({
        usagePayload: {
          status: 'SUCCESS',
          command: {
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.004, reset_time: '2026-12-11T12:00:00Z' },
                    { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.15, reset_time: '2026-12-16T10:00:00Z' },
                  ],
                },
                {
                  name: 'Claude',
                  buckets: [
                    { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.006, reset_time: '2026-12-11T12:00:00Z' },
                  ],
                },
              ],
            },
          },
        },
        remainingCredits: 320,
        activeModelId: 'gemini-4-neon-high',
        nowMs,
      });
      assert.ok(quotaSnap);

      const fullSnap = {
        sessionId: 'sess-ui',
        rootSessionId: 'sess-ui',
        focusedSessionId: 'sess-ui',
        transcriptFilePath: '',
        isAgentRunning: false,
        modelId: 'gemini-4-neon-high',
        modelDisplayName: 'Gemini 4 Neon',
        turnCount: 3,
        plannerStepCount: 5,
        stepDeltaTokens: 1000,
        lastTurnDeltaTokens: 1000,
        activeContextTokens: 50_000,
        sessionCumulativeTokens: 50_000,
        effectiveTokens: 50_000,
        totalInputTokens: 45_000,
        totalOutputTokens: 5_000,
        totalCacheReadTokens: 0,
        serverLastInputTokens: 45_000,
        serverLastCacheReadTokens: 0,
        serverLastOutputTokens: 5_000,
        cacheHitRatePct: 0,
        calibrationFactor: 1,
        systemPromptBaselineTokens: 4000,
        categories: {
          THOUGHT: 10_000,
          USER_PROMPT: 5_000,
          TOOL_CALL: 5_000,
          TOOL_RESULT: 20_000,
          ASSISTANT_OUTPUT: 10_000,
          SYSTEM_MESSAGE: 0,
        },
        pbCrossCheck: {
          available: false,
          pbFileSizeBytes: 0,
          extractedUtf8Bytes: 0,
          estimatedPbTokens: 0,
          overheadDiffTokens: 0,
        },
        compactions: [],
        saturation: {
          level: 'normal',
          turnCount: 3,
          activeContextTokens: 50_000,
          warningThresholdTokens: 250_000,
          dangerThresholdTokens: 380_000,
          turnWarningThreshold: 30,
          reasons: [],
          prefixClearingRisk: false,
          modelId: 'gemini-4-neon-high',
          modelDisplayName: 'Gemini 4 Neon',
          modelMaxTokens: 1_000_000,
          modelMaxTokensSource: 'catalog',
          effortTier: 'high',
          effortMultiplier: 1.0,
          mode: 'auto',
          observedCompactionCeiling: null,
          plannerStepCount: 5,
          churnState: 'clean',
          rotSignals: [],
          estimatedRunwaySteps: 40,
          rationale: 'auto',
          contextUsagePct: 5,
        },
        quota: quotaSnap,
        events: [],
        activityTimeline: [],
        topConsumers: [],
        chartPoints: [],
        agentTree: {
          rootSessionId: 'sess-ui',
          focusedSessionId: 'sess-ui',
          isFocusedOnSubagent: false,
          mainEffectiveTokens: 50_000,
          subagentEffectiveTokens: 0,
          mainSharePct: 100,
          subagentSharePct: 0,
          activeSubagentCount: 0,
          totalSubagentCount: 0,
          liveSubagents: [],
          tree: null,
        },
        projectStats: {
          loading: false,
          period: 'all',
          metric: 'effective',
          lockToCurrentProject: false,
          currentWorkspacePath: null,
          projects: [],
          lastScannedIso: null,
        },
        lastUpdatedIso: new Date(nowMs).toISOString(),
      };

      // 1. StatusBarHud slim text & Markdown tooltip
      const barText = buildSlimStatusBarText(fullSnap);
      assert.ok(barText.includes('$(flame)'), `Exhausted 0% quota should show flame icon: ${barText}`);
      assert.ok(barText.includes('Q 0% (5h)'), `Exhausted 0.4% 5h should show Q 0% (5h): ${barText}`);

      const hud = new StatusBarHud();
      const md = hud.buildMarkdownTooltip(fullSnap);
      assert.ok(md.value.includes('**0%**'), 'Tooltip must display 0.4% as 0%');
      assert.ok(md.value.includes('**1%**'), 'Tooltip must display 0.6% as 1%');
      assert.ok(md.value.includes('🔴 완전 소진'), 'Tooltip must display 🔴 완전 소진 for <=0.5% bucket');
      assert.ok(md.value.includes('✨ 크레딧 사용 중'), 'Tooltip must display ✨ 크레딧 사용 중 when isActivelyConsuming');
      hud.dispose();

      // 2. Webview inline JS execution
      const html: string = ThoughtTokenStreamProvider.prototype.getHtmlForWebview({
        cspSource: 'vscode-webview://test',
      });
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch && scriptMatch[1]);

      const elements = new Map<string, Record<string, unknown>>();
      const getEl = (id: string): Record<string, unknown> => {
        let el = elements.get(id);
        if (!el) {
          const classes = new Set<string>();
          el = {
            id,
            style: {} as Record<string, string>,
            textContent: '',
            title: '',
            innerHTML: '',
            value: '',
            className: '',
            classList: {
              toggle: (c: string, f?: boolean) => {
                if (f === undefined) {
                  if (classes.has(c)) classes.delete(c);
                  else classes.add(c);
                } else if (f) classes.add(c);
                else classes.delete(c);
              },
              add: (c: string) => classes.add(c),
              remove: (c: string) => classes.delete(c),
            },
            addEventListener: () => {},
            querySelector: () => null,
            querySelectorAll: () => [],
            getAttribute: () => null,
            setAttribute: () => {},
            closest: () => null,
          };
          elements.set(id, el);
        }
        return el;
      };

      const msgHandlers: Array<(ev: { data: unknown }) => void> = [];
      const ctx = {
        acquireVsCodeApi: () => ({ postMessage: () => {} }),
        window: {
          addEventListener: (ev: string, fn: (e: { data: unknown }) => void) => {
            if (ev === 'message') msgHandlers.push(fn);
          },
          setInterval: () => 0,
        },
        document: {
          getElementById: (id: string) => getEl(id),
          querySelectorAll: () => [],
          querySelector: () => null,
          addEventListener: () => {},
        },
        setInterval: () => 0,
        clearInterval: () => {},
        Date,
        Math,
        JSON,
        Array,
        Object,
        Number,
        String,
        Boolean,
        Map,
        Set,
        RegExp,
        Error,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
      };
      vm.runInNewContext(scriptMatch[1], ctx);
      for (const h of msgHandlers) {
        h({ data: { type: 'telemetryUpdate', snapshot: fullSnap } });
      }

      const exhaustedEl = getEl('quotaExhaustedBadge');
      const credEl = getEl('quotaCreditsBadge');
      const donutsEl = getEl('quotaDonutsBody');
      const secEl = getEl('quotaSecondaryGroups');
      assert.equal((exhaustedEl.style as Record<string, string>).display, 'inline-block');
      assert.ok(String(credEl.textContent).includes('✨ 크레딧 사용 중'), `Credits badge must show consuming state, got: ${credEl.textContent}`);
      assert.ok(String(donutsEl.innerHTML).includes('>0%</text>'), 'Donut must render 0.4% as 0%');
      assert.ok(String(donutsEl.innerHTML).includes('🔴 완전 소진'), 'Donut must show 🔴 완전 소진');
      assert.ok(String(secEl.innerHTML).includes('5h 1%'), `Secondary group 0.6% must render as 1%, got: ${secEl.innerHTML}`);
    } finally {
      if (prevCachedStatusBarHud) {
        require.cache[statusBarHudResolved] = prevCachedStatusBarHud;
      } else {
        delete require.cache[statusBarHudResolved];
      }
      Module._load = origLoad;
    }
  });

  it('48. Restored saved Root promoted to live on user message never reverts to saved on 90s metadata refresh', () => {
    const tracker = new MultiSessionTracker({
      tokenCalibrationFactor: 1.0,
      systemPromptBaselineTokens: 4000,
    });
    tracker.setRestoredRootSessionId('restored-chat');

    // Initial catch-up loads restored-chat and an older background chat
    tracker.ingestBatch({
      sessionId: 'restored-chat',
      filePath: '/proj/restored/transcript_full.jsonl',
      isNewSession: true,
      isCatchUp: true,
      fileMtimeMs: Date.parse('2026-12-11T10:00:00Z'),
      lines: [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-11T10:00:00Z',
          content: 'Restored session',
        }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'restored-chat');
    assert.equal(tracker.getRootSelectionSource(), 'saved');

    // User sends a live message in the SAME restored conversation -> promotes to 'live'
    tracker.ingestBatch({
      sessionId: 'restored-chat',
      filePath: '/proj/restored/transcript_full.jsonl',
      isNewSession: false,
      isCatchUp: false,
      fileMtimeMs: Date.parse('2026-12-11T10:05:00Z'),
      lines: [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: '2026-12-11T10:05:00Z',
          content: 'Follow-up message in restored chat',
        }),
      ],
    });
    assert.equal(tracker.getRootSessionId(), 'restored-chat');
    assert.equal(tracker.getRootSelectionSource(), 'live');

    // 90s periodic metadata refresh triggers recomputeRootSession(undefined, true)
    tracker.updateConversationMetadata(
      new Map([
        ['restored-chat', { conversationId: 'restored-chat', title: 'Restored Chat', workspacePath: '/proj' }],
      ])
    );
    assert.equal(tracker.getRootSessionId(), 'restored-chat');
    assert.equal(
      tracker.getRootSelectionSource(),
      'live',
      'Live-promoted restored Root must stay live across 90s metadata refreshes instead of reverting to saved'
    );
  });

  it('49. CLI statusline formatter and standalone script gracefully handle null and non-object JSON stdin', () => {
    for (const badInput of ['null', '123', 'true', '"hello"', '[]', '{invalid']) {
      const tsOut = formatCliStatuslineFromStdinJson(badInput);
      assert.ok(
        tsOut.includes('[AG HUD]') && tsOut.includes('Ctx: N/A | Quota: N/A'),
        `TS formatter must fall back gracefully for ${badInput}, got: ${tsOut}`
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-cli-null-'));
    const scriptPath = path.join(tmpDir, 'statusline-hud.mjs');
    try {
      fs.writeFileSync(scriptPath, buildStandaloneCliStatuslineScript(), 'utf8');
      for (const badInput of ['null', '123', '[]', '{invalid']) {
        const stdout = execFileSync(process.execPath, [scriptPath], {
          input: badInput,
          encoding: 'utf8',
        });
        assert.ok(
          stdout.includes('[AG HUD]') && stdout.includes('Ctx: N/A | Quota: N/A'),
          `Standalone script must print N/A fallback for ${badInput}, got: ${stdout}`
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('50. v2.3.4 package.json declares workspace/ui extensionKind + machine-overridable path scopes and tilde/OS mismatch helpers work', () => {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      version: string;
      extensionKind?: string[];
      contributes?: {
        configuration?: {
          properties?: Record<string, { scope?: string }>;
        };
      };
    };
    assert.deepEqual(pkg.extensionKind, ['workspace', 'ui']);
    const props = pkg.contributes?.configuration?.properties ?? {};
    assert.equal(props['antigravityHud.antigravityDataDir']?.scope, 'machine-overridable');
    assert.equal(props['antigravityHud.agyCliPath']?.scope, 'machine-overridable');

    assert.equal(expandHomeTilde('~/.gemini/antigravity', '/home/dev'), path.join('/home/dev', '.gemini/antigravity'));
    assert.equal(expandHomeTilde('~', '/home/dev'), '/home/dev');
    assert.equal(resolveAntigravityDataDir('~/.gemini/antigravity'), path.join(os.homedir(), '.gemini', 'antigravity'));

    assert.equal(isMismatchedPlatformPath('C:\\Users\\developer\\.gemini\\antigravity', 'linux'), true);
    assert.equal(isMismatchedPlatformPath('/home/dev/.gemini/antigravity', 'linux'), false);
    assert.equal(isMismatchedPlatformPath('/home/dev/.gemini/antigravity', 'win32'), true);
    assert.equal(isMismatchedPlatformPath('C:\\Users\\developer\\.gemini\\antigravity', 'win32'), false);
  });

  it('51. decodeFileUriToPath and scanners handle vscode-remote:// SSH URIs and Linux noise paths', async () => {
    const decodedSsh = decodeFileUriToPath(
      'vscode-remote://ssh-remote%2Bdev-server/home/dev/workspace/Antigravity-Token-HUD'
    );
    assert.equal(decodedSsh, '/home/dev/workspace/Antigravity-Token-HUD');

    assert.equal(isIgnoredSystemPath('/home/dev/.antigravity-server/bin/abc/node'), true);
    assert.equal(isIgnoredSystemPath('/home/dev/.vscode-server/extensions/foo'), true);
    assert.equal(isIgnoredSystemPath('/etc/hosts'), true);
    assert.equal(isIgnoredSystemPath('/proc/1234/cmdline'), true);
    assert.equal(isIgnoredSystemPath('/home/dev/workspace/Antigravity-Token-HUD/src/extension.ts'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-ssh-uri-'));
    try {
      const txPath = path.join(tmpDir, 'transcript.jsonl');
      const lines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-12T06:00:00Z',
          content:
            'workspaceUris: ["vscode-remote://ssh-remote+nightshift/home/dev/workspace/Nightshift"]\nCheck server',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-12T06:00:05Z',
          input_tokens: 1200,
          output_tokens: 300,
          tool_calls: [
            { name: 'read_file', args: { Path: '/home/dev/.antigravity-server/data/Machine/settings.json' } },
            { name: 'read_file', args: { Path: '/home/dev/workspace/Nightshift/README.md' } },
          ],
        }),
      ];
      fs.writeFileSync(txPath, lines.join('\n') + '\n', 'utf8');

      const stats = await streamTranscriptUsage(txPath, 'ssh-sess-1', 'antigravity', Date.now(), 512);
      assert.ok(
        stats.observedPaths.includes('/home/dev/workspace/Nightshift'),
        `Expected decoded SSH workspace path, got: ${JSON.stringify(stats.observedPaths)}`
      );
      assert.ok(
        !stats.observedPaths.some((p) => p.includes('.antigravity-server')),
        'Must filter out .antigravity-server noise paths'
      );

      const parser = new StepParserAndTokenizer({ tokenCalibrationFactor: 1.0, systemPromptBaselineTokens: 4000 });
      parser.ingestJsonlLines('ssh-sess-1', lines, true);
      const observed = parser.getObservedPaths();
      assert.ok(
        observed.includes('/home/dev/workspace/Nightshift'),
        `StepParser must capture vscode-remote:// URI path, got: ${JSON.stringify(observed)}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('52. resolveAgyBinary discovers ~/.local/bin/agy on Linux when PATH is empty and expands ~ in customPath', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-home-'));
    try {
      const localBin = path.join(fakeHome, '.local', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      const agyFile = path.join(localBin, 'agy');
      fs.writeFileSync(agyFile, '#!/bin/sh\necho ok\n', 'utf8');

      const foundFallback = resolveAgyBinary('', {
        homeDir: fakeHome,
        pathEnv: '',
        platform: 'linux',
      });
      assert.equal(foundFallback, agyFile);

      const foundCustomTilde = resolveAgyBinary('~/.local/bin/agy', {
        homeDir: fakeHome,
        pathEnv: '',
        platform: 'linux',
      });
      assert.equal(foundCustomTilde, agyFile);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('53. parseLanguageServerCommandLine supports agy --hub and parseSsListeningPortsOutput parses Linux ss -tlnp', () => {
    const hubInfo = parseLanguageServerCommandLine(
      11519,
      '/home/dev/.local/bin/agy --hub --hub-port=8790 --csrf_token=tok_abc123 --app_data_dir=antigravity'
    );
    assert.ok(hubInfo, 'agy --hub with csrf_token should be parsed');
    assert.equal(hubInfo.pid, 11519);
    assert.equal(hubInfo.csrfToken, 'tok_abc123');
    assert.equal(hubInfo.extensionServerPort, 8790);
    assert.equal(hubInfo.appDataDir, 'antigravity');

    const ssOutput = [
      'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
      'LISTEN 0      4096   127.0.0.1:8790      0.0.0.0:*         users:(("agy",pid=11519,fd=9))',
      'LISTEN 0      4096   [::1]:42421         [::]:*            users:(("agy",pid=11519,fd=12))',
      'LISTEN 0      128    0.0.0.0:22          0.0.0.0:*         users:(("sshd",pid=999,fd=3))',
    ].join('\n');
    assert.deepEqual(parseSsListeningPortsOutput(ssOutput, 11519), [8790, 42421]);
    assert.deepEqual(parseSsListeningPortsOutput(ssOutput, 99999), []);
  });

  it('54. detectRemoteEnvironment, StatusBarHud, and Webview render remote host badge only when remote', () => {
    const sshEnv = detectRemoteEnvironment({
      remoteName: 'ssh-remote',
      workspaceAuthority: 'ssh-remote+nightshift',
      hostname: 'nightshift',
      platform: 'linux',
      arch: 'arm64',
    });
    assert.equal(sshEnv.isRemote, true);
    assert.equal(sshEnv.hostLabel, 'SSH: nightshift');
    assert.equal(sshEnv.shortHost, 'nightshift');

    const localEnv = detectRemoteEnvironment({
      remoteName: '',
      hostname: 'win-laptop',
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(localEnv.isRemote, false);
    assert.equal(localEnv.hostLabel, '');

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Module = require('module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    const statusBarHudResolved = require.resolve('../ui/StatusBarHud');
    const prevCachedStatusBarHud = require.cache[statusBarHudResolved];
    delete require.cache[statusBarHudResolved];

    class FakeMarkdownString {
      public value = '';
      public isTrusted = false;
      public supportHtml = false;
      public appendMarkdown(s: string): void {
        this.value += s;
      }
    }

    Module._load = function (request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') {
        return {
          MarkdownString: FakeMarkdownString,
          StatusBarAlignment: { Right: 2 },
          ThemeColor: class {
            constructor(public id: string) {}
          },
          window: {
            createStatusBarItem: () => ({
              name: '',
              command: '',
              text: '',
              tooltip: undefined,
              backgroundColor: undefined,
              show: () => {},
              dispose: () => {},
            }),
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { buildSlimStatusBarText, StatusBarHud } = require('../ui/StatusBarHud');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ThoughtTokenStreamProvider } = require('../ui/ThoughtTokenStreamProvider');

      const baseSnap: Record<string, unknown> = {
        sessionId: 'ssh-root',
        rootSessionId: 'ssh-root',
        focusedSessionId: 'ssh-root',
        transcriptFilePath: '/home/dev/.gemini/antigravity/brain/ssh-root/.system_generated/logs/transcript_full.jsonl',
        isAgentRunning: false,
        modelId: 'gemini-4-neon-high',
        modelDisplayName: 'Gemini 4 Neon High',
        turnCount: 2,
        plannerStepCount: 3,
        stepDeltaTokens: 500,
        lastTurnDeltaTokens: 500,
        activeContextTokens: 45_000,
        sessionCumulativeTokens: 45_000,
        effectiveTokens: 45_000,
        totalInputTokens: 42_000,
        totalOutputTokens: 3_000,
        totalCacheReadTokens: 0,
        serverLastInputTokens: 42_000,
        serverLastCacheReadTokens: 0,
        serverLastOutputTokens: 3_000,
        cacheHitRatePct: 0,
        calibrationFactor: 1.0,
        systemPromptBaselineTokens: 4000,
        categories: { THOUGHT: 1000, USER_PROMPT: 500, TOOL_CALL: 500, TOOL_RESULT: 500, ASSISTANT_OUTPUT: 1000, SYSTEM_MESSAGE: 0 },
        pbCrossCheck: { available: false, pbFileSizeBytes: 0, extractedUtf8Bytes: 0, estimatedPbTokens: 0, overheadDiffTokens: 0 },
        compactions: [],
        saturation: {
          level: 'normal',
          turnCount: 2,
          activeContextTokens: 45_000,
          warningThresholdTokens: 250_000,
          dangerThresholdTokens: 380_000,
          turnWarningThreshold: 30,
          reasons: [],
          prefixClearingRisk: false,
          modelId: 'gemini-4-neon-high',
          modelDisplayName: 'Gemini 4 Neon High',
          modelMaxTokens: 1_000_000,
          modelMaxTokensSource: 'catalog',
          effortTier: 'high',
          effortMultiplier: 1.0,
          mode: 'auto',
          observedCompactionCeiling: null,
          plannerStepCount: 3,
          churnState: 'clean',
          rotSignals: [],
          estimatedRunwaySteps: 40,
          rationale: '1M',
          contextUsagePct: 4.5,
        },
        quota: {
          available: true,
          primaryRemainingPct: 80,
          primaryLabel: 'Gemini',
          primaryResetCountdown: '4h',
          primaryWindowType: 'ROLLING_5H',
          primaryIsWeeklyBottleneck: false,
          models: [],
          lastUpdatedIso: '2026-12-12T06:00:00Z',
          sourceStatus: 'agy CLI',
          status: 'OK',
          stale: false,
          groups: [],
          buckets: [],
          modelsCatalog: [],
          credits: null,
          source: 'agy-cli',
        },
        events: [],
        activityTimeline: [],
        topConsumers: [],
        chartPoints: [],
        agentTree: {
          rootSessionId: 'ssh-root',
          focusedSessionId: 'ssh-root',
          isFocusedOnSubagent: false,
          mainEffectiveTokens: 45_000,
          subagentEffectiveTokens: 0,
          mainSharePct: 100,
          subagentSharePct: 0,
          activeSubagentCount: 0,
          totalSubagentCount: 0,
          liveSubagents: [],
          tree: null,
        },
        projectStats: {
          loading: false,
          period: 'all',
          metric: 'effective',
          lockToCurrentProject: false,
          currentWorkspacePath: '/home/dev/workspace/Antigravity-Token-HUD',
          projects: [],
          lastScannedIso: null,
        },
        lastUpdatedIso: '2026-12-12T06:00:00Z',
      };

      const remoteSnap = { ...baseSnap, remoteContext: sshEnv };
      const localSnap = { ...baseSnap, remoteContext: localEnv };

      const remoteBar: string = buildSlimStatusBarText(remoteSnap);
      const localBar: string = buildSlimStatusBarText(localSnap);
      assert.ok(remoteBar.includes('[nightshift] Ctx 5% (45.0k)'), `Remote status bar must include [nightshift], got: ${remoteBar}`);
      assert.ok(!localBar.includes('[win-laptop]') && !localBar.includes('[Remote]'), `Local status bar must omit remote tag, got: ${localBar}`);

      const hud = new StatusBarHud();
      const remoteTooltip: FakeMarkdownString = hud.buildMarkdownTooltip(remoteSnap);
      const localTooltip: FakeMarkdownString = hud.buildMarkdownTooltip(localSnap);
      assert.ok(remoteTooltip.value.includes('SSH: nightshift') && remoteTooltip.value.includes('linux/arm64'));
      assert.ok(!localTooltip.value.includes('원격 환경'));
      hud.dispose();

      // Verify Webview header remoteHostBadge toggles visibility cleanly
      const provider = new ThoughtTokenStreamProvider({ fsPath: '/ext' });
      const html: string = provider.getHtmlForWebview({ cspSource: 'vscode-webview:' });
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch, 'Webview script must exist');

      const elements = new Map<string, Record<string, unknown>>();
      const getEl = (id: string): Record<string, unknown> => {
        if (!elements.has(id)) {
          elements.set(id, {
            id,
            textContent: '',
            innerHTML: '',
            title: '',
            value: '',
            style: {},
            className: '',
            classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
            addEventListener: () => {},
            querySelectorAll: () => [],
            closest: () => null,
            getAttribute: () => null,
            scrollHeight: 0,
            scrollTop: 0,
            clientHeight: 0,
          });
        }
        return elements.get(id)!;
      };
      const msgHandlers: Array<(ev: { data: unknown }) => void> = [];
      const ctx = {
        acquireVsCodeApi: () => ({ postMessage: () => {} }),
        document: {
          getElementById: (id: string) => getEl(id),
          querySelectorAll: () => [],
          addEventListener: () => {},
        },
        window: {
          addEventListener: (ev: string, fn: (e: { data: unknown }) => void) => {
            if (ev === 'message') msgHandlers.push(fn);
          },
        },
        setInterval: () => 1,
        clearInterval: () => {},
        Date,
        Math,
        JSON,
        Number,
        Array,
        Object,
        String,
        Boolean,
        Set,
        Map,
        RegExp,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
      };
      vm.runInNewContext(scriptMatch[1], ctx);
      for (const h of msgHandlers) h({ data: { type: 'telemetryUpdate', snapshot: remoteSnap } });
      const badgeEl = getEl('remoteHostBadge');
      assert.equal((badgeEl.style as Record<string, string>).display, 'inline-flex');
      assert.ok(String(badgeEl.textContent).includes('SSH: nightshift'));

      for (const h of msgHandlers) h({ data: { type: 'telemetryUpdate', snapshot: localSnap } });
      assert.equal((badgeEl.style as Record<string, string>).display, 'none');
    } finally {
      if (prevCachedStatusBarHud) {
        require.cache[statusBarHudResolved] = prevCachedStatusBarHud;
      } else {
        delete require.cache[statusBarHudResolved];
      }
      Module._load = origLoad;
    }
  });

  it('55. IncrementalLogTailer lazily attaches watchers and streams when brain/ starts empty on a fresh Linux host', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-fresh-host-'));
    const tailer = new IncrementalLogTailer({
      antigravityRootDir: tmpRoot,
      debounceMs: 25,
      sessionScanIntervalMs: 80,
      maxIdleFocusedScanIntervalMs: 120,
    });
    const received: Array<{ sessionId: string; lines: string[] }> = [];
    tailer.on('lines', (b) => received.push({ sessionId: b.sessionId, lines: b.lines }));

    try {
      // Start BEFORE `brain/` even exists (simulating fresh nightshift server before first chat)
      await tailer.start();
      assert.equal(received.length, 0);

      // Now create brain/<sid>/.system_generated/logs/transcript_full.jsonl
      const logsDir = path.join(tmpRoot, 'brain', 'fresh-linux-chat', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Hello from Tokyo ARM64!' }) + '\n',
        'utf8'
      );

      await tailer.detectAndAttachActiveSessions();
      assert.equal(received.length, 1);
      assert.equal(received[0].sessionId, 'fresh-linux-chat');
      assert.ok(received[0].lines[0].includes('Tokyo ARM64'));
    } finally {
      tailer.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('56. P0-2a: LocalAntigravityServer invalidates cache on HTTP 401/403 (fixed port hub restart) and retries exactly once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-p02-auth-'));
    const daemonDir = path.join(tmpDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const hubFile = path.join(daemonDir, 'hub_8790.json');

    let activeToken = 'tok-slot-1-aaa';
    const seenTokens: string[] = [];
    const server = http.createServer((req, res) => {
      const tok = String(req.headers['x-codeium-csrf-token'] ?? '');
      seenTokens.push(tok);
      if (tok !== activeToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated', message: 'invalid CSRF token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                {
                  label: 'Gemini 4 Neon (High)',
                  modelOrAlias: { model: 'gemini-4-neon' },
                  quotaInfo: { remainingFraction: 0.91, resetTime: '2026-12-13T05:00:00Z' },
                },
              ],
            },
          },
        })
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      let hintToken = 'tok-slot-1-aaa';
      const client = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        rpcTimeoutMs: 2000,
        getExtensionApiHint: () => ({ csrfToken: hintToken, httpPort: port }),
      });

      const first = await client.fetchUserStatusRaw();
      assert.ok(first, 'Initial hub call with slot-1 token must succeed');
      assert.deepEqual(seenTokens, ['tok-slot-1-aaa']);

      // Simulate `agy --hub` restart on the SAME fixed port with rotated token:
      // cachedServer still holds tok-slot-1-aaa -> server returns HTTP 401 -> client must invalidate & retry once!
      activeToken = 'tok-slot-2-bbb';
      hintToken = 'tok-slot-2-bbb';

      const second = await client.fetchUserStatusRaw();
      assert.ok(second, 'HTTP 401 must invalidate cachedServer, re-discover, and retry once');
      assert.deepEqual(seenTokens, ['tok-slot-1-aaa', 'tok-slot-1-aaa', 'tok-slot-2-bbb']);

      // Also verify bounded retries (no infinite loop when server rejects even the refreshed token)
      activeToken = 'tok-never-written';
      const beforeFailCalls = seenTokens.length;
      const failed = await client.fetchUserStatusRaw();
      assert.equal(failed, null);
      assert.equal(seenTokens.length - beforeFailCalls, 1, 'Must not loop infinitely when token stays unchanged');
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('57. P0-2b: discoverServer proactively detects hub_8790.json mtime/size changes before sending stale CSRF', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-p02-mtime-'));
    const daemonDir = path.join(tmpDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const hubFile = path.join(daemonDir, 'hub_8790.json');

    try {
      fs.writeFileSync(
        hubFile,
        JSON.stringify({ csrfToken: 'old-token', httpPort: 8790, pid: process.pid }),
        'utf8'
      );
      const client = new LocalAntigravityServerClient({ antigravityDataDir: tmpDir });
      const d1 = await client.discoverServer();
      assert.equal(d1?.csrfToken, 'old-token');

      // Rotate hub_8790.json (new token & size/mtime change)
      fs.writeFileSync(
        hubFile,
        JSON.stringify({ csrfToken: 'rotated-new-token-after-switch', httpPort: 8790, pid: process.pid }),
        'utf8'
      );
      const d2 = await client.discoverServer();
      assert.equal(
        d2?.csrfToken,
        'rotated-new-token-after-switch',
        'discoverServer must detect daemon JSON change proactively without waiting for 401'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('58. P0-1a: parseGetUserStatusResponse parses AI credits and mergeHubRpcAndCliQuota guards against 2-account mismatch', () => {
    const nowMs = Date.parse('2026-12-13T01:00:00Z');
    const hubSnap = parseGetUserStatusResponse(
      {
        userStatus: {
          userTier: {
            availableCredits: [
              { creditType: 'GOOGLE_ONE_AI', creditAmount: '1300', minimumCreditAmountForUsage: '50' },
            ],
          },
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 4 Neon (High)',
                modelOrAlias: { model: 'gemini-4-neon' },
                quotaInfo: { remainingFraction: 0.82, resetTime: '2026-12-13T05:00:00Z' },
              },
              {
                label: 'Claude Opus 5.5 (High)',
                modelOrAlias: { model: 'claude-opus-5-5' },
                quotaInfo: { remainingFraction: 1.0, resetTime: '2026-12-13T06:00:00Z' },
              },
            ],
          },
        },
      },
      nowMs
    );
    assert.equal(hubSnap.available, true);
    assert.equal(hubSnap.primaryRemainingPct, 82);
    assert.equal(hubSnap.credits?.remainingCredits, 1300);

    // Same account CLI snapshot (matching Gemini 5h resetTime + extra 7d weekly bucket)
    const cliSame = buildQuotaSnapshotFromAgyPayloads({
      nowMs,
      usagePayload: {
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: 'Five Hour Limit', window: '5h', remaining_fraction: 0.80, reset_time: '2026-12-13T05:00:10Z' },
                  { id: 'gemini-weekly', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.67, reset_time: '2026-12-19T00:00:00Z' },
                ],
              },
            ],
          },
        },
      },
    })!;
    assert.equal(areQuotaSnapshotsSameAccount(hubSnap, cliSame), true);
    const mergedSame = mergeHubRpcAndCliQuota(hubSnap, cliSame);
    assert.equal(mergedSame.accountMismatch, false);
    assert.equal(mergedSame.snapshot.credits?.remainingCredits, 1300, 'Hub AI credits should enrich CLI snapshot');
    assert.ok(mergedSame.snapshot.groups[0].bucket7d, 'Same-account merge must retain 7d weekly bucket');

    // Different account CLI snapshot (slot 1↔2 switched: hub is 82% @ 05:00Z, CLI still on old account 35% @ 02:30Z)
    const cliDifferent = buildQuotaSnapshotFromAgyPayloads({
      nowMs,
      usagePayload: {
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: 'Five Hour Limit', window: '5h', remaining_fraction: 0.35, reset_time: '2026-12-13T02:30:00Z' },
                  { id: 'gemini-weekly', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.10, reset_time: '2026-12-18T00:00:00Z' },
                ],
              },
            ],
          },
        },
      },
    })!;
    assert.equal(areQuotaSnapshotsSameAccount(hubSnap, cliDifferent), false);
    const mergedDiff = mergeHubRpcAndCliQuota(hubSnap, cliDifferent);
    assert.equal(mergedDiff.accountMismatch, true);
    assert.equal(mergedDiff.snapshot.primaryRemainingPct, 82, 'Must discard stale CLI 35%/10% and keep active hub 82%');
    assert.equal(mergedDiff.snapshot.source, 'local-rpc');
  });

  it('59. P0-1b: LocalQuotaClient with preferHubRpc=true follows active hub account over stale CLI token on slot switch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hud-p01-e2e-'));
    const daemonDir = path.join(tmpDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });

    const server = http.createServer((req, res) => {
      if (req.url?.includes('GetUserStatus')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userStatus: {
              userTier: {
                availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '2000' }],
              },
              cascadeModelConfigData: {
                clientModelConfigs: [
                  {
                    label: 'Gemini 4 Neon (High)',
                    modelOrAlias: { model: 'gemini-4-neon' },
                    quotaInfo: { remainingFraction: 0.94, resetTime: '2026-12-13T06:00:00Z' },
                  },
                ],
              },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      fs.writeFileSync(
        path.join(daemonDir, 'hub_8790.json'),
        JSON.stringify({ csrfToken: 'live-hub-tok', httpPort: port, pid: process.pid }),
        'utf8'
      );

      const localServer = new LocalAntigravityServerClient({
        antigravityDataDir: tmpDir,
        rpcTimeoutMs: 2000,
      });

      // Mock stale CLI still returning Account 1 (20% remaining, different reset time)
      const staleCliRunner = async (_cmd: string, args: string[]) => {
        if (args.includes('/usage')) {
          return {
            returncode: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      buckets: [
                        { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.20, reset_time: '2026-12-13T02:00:00Z' },
                        { id: 'gemini-weekly', name: 'weekly', window: 'weekly', remaining_fraction: 0.11, reset_time: '2026-12-17T00:00:00Z' },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: '',
          };
        }
        return { returncode: 0, stdout: '', stderr: '' };
      };

      const quotaClient = new LocalQuotaClient({
        preferHubRpc: true,
        localServerClient: localServer,
        runner: staleCliRunner,
      });

      const snap = await quotaClient.pollOnce();
      assert.equal(snap.available, true);
      assert.equal(snap.primaryRemainingPct, 94, 'Active hub account (94%) must win over stale CLI account (20%)');
      assert.equal(snap.credits?.remainingCredits, 2000);
      assert.equal(snap.source, 'local-rpc');
      assert.equal(snap.diagnostics?.accountMismatchWithCli, true);
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('60. Shared zero-dependency hudCore module stays 100% consistent with IDE quota & context rules', async () => {
    const core = await import('../shared/hudCore');
    assert.equal(core.formatQuotaDisplayPct(0.5), 0);
    assert.equal(core.formatQuotaDisplayPct(0.51), 1);
    assert.equal(core.isQuotaExhausted(0.5), true);
    assert.equal(core.isQuotaExhausted(0.6), false);

    assert.equal(
      core.isWeeklyBottleneckForBuckets({ remainingPct: 0.4 }, { remainingPct: 15 }),
      false,
      'Exhausted 5h must not be masked by 15% 7d'
    );
    assert.equal(
      core.isWeeklyBottleneckForBuckets({ remainingPct: 0.4 }, { remainingPct: 0.4 }),
      true,
      'Both exhausted must trigger weekly bottleneck'
    );
    assert.equal(
      core.isWeeklyBottleneckForBuckets({ remainingPct: 80 }, { remainingPct: 12 }),
      true
    );

    const spec = core.resolveModelSpec('gemini-4-neon-high');
    assert.equal(spec.maxTokens, 1_000_000);
    assert.equal(spec.effortTier, 'high');
    assert.equal(spec.displayName, 'Gemini 4 Neon');

    const thresholds = core.computeSublinearThresholds(spec.maxTokens, spec.effortMultiplier);
    assert.equal(thresholds.warningTokens, 250_000);
    assert.equal(thresholds.dangerTokens, 380_000);

    const health = core.evaluateSimpleContextHealth({
      activeTokens: 260_000,
      turnCount: 8,
      plannerStepCount: 22,
      modelId: 'gemini-4-neon-high',
    });
    assert.equal(health.level, 'warning');
    assert.equal(health.modelDisplayName, 'Gemini 4 Neon');
    assert.equal(health.warningTokens, 250_000);
    assert.equal(health.dangerTokens, 380_000);

    const expiredKo = core.formatResetCountdown(
      '2026-01-01T00:00:00Z',
      Date.parse('2026-01-02T00:00:00Z'),
      false,
      '곧 리셋'
    );
    assert.equal(expiredKo, '곧 리셋');
  });
});
