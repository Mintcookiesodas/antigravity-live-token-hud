import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import {
  buildSafeHooksJsonTemplate,
  buildSafeStopHookScript,
  buildStandaloneCliStatuslineScript,
  executeStopHookHandler,
  formatCliStatuslineFromStdinJson,
  writeFileWithMandatoryBackup,
} from '../telemetry/CliStatuslineFormatter';

export {
  buildSafeHooksJsonTemplate,
  buildSafeStopHookScript,
  buildStandaloneCliStatuslineScript,
  executeStopHookHandler,
  formatCliStatuslineFromStdinJson,
  writeFileWithMandatoryBackup,
};

/**
 * Interactive VS Code command handler for `antigravityHud.generateCliStatusline`.
 * Never modifies user configuration without explicit opt-in and `.bak` backup.
 */
export async function runGenerateCliStatuslineCommand(): Promise<void> {
  const homeDir = os.homedir();
  const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  const configDir = path.join(homeDir, '.gemini', 'config');

  const statuslineScriptPath = path.join(cliDir, 'statusline-hud.mjs');
  const stopHookScriptPath = path.join(configDir, 'stop-hook-hud.mjs');
  const hooksTemplatePath = path.join(configDir, 'hooks.hud-template.json');

  const choice = await vscode.window.showInformationMessage(
    'Antigravity CLI (agy) 실시간 토큰/쿼터 상태줄 스크립트(모델별 1M/200k 임계치·리셋 카운트다운 지원) 및 안전한 Stop Hook 템플릿을 생성하시겠습니까? (기존 파일이 있으면 타임스탬프 .bak 백업이 자동 생성됩니다.)',
    { modal: true },
    '스크립트 + Hook 템플릿 생성',
    '상태줄 스크립트만 생성'
  );

  if (!choice) {
    return;
  }

  try {
    const statusRes = writeFileWithMandatoryBackup(
      statuslineScriptPath,
      buildStandaloneCliStatuslineScript()
    );

    const createdFiles: string[] = [statusRes.writtenPath];
    if (statusRes.backupPath) {
      createdFiles.push(`(백업: ${statusRes.backupPath})`);
    }

    if (choice === '스크립트 + Hook 템플릿 생성') {
      const hookScriptRes = writeFileWithMandatoryBackup(
        stopHookScriptPath,
        buildSafeStopHookScript()
      );
      const hookJsonRes = writeFileWithMandatoryBackup(
        hooksTemplatePath,
        buildSafeHooksJsonTemplate(stopHookScriptPath)
      );
      createdFiles.push(hookScriptRes.writtenPath, hookJsonRes.writtenPath);
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(statuslineScriptPath));
    await vscode.window.showTextDocument(doc, { preview: false });

    void vscode.window.showInformationMessage(
      `생성 완료: ${createdFiles.join(', ')}`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`CLI 상태줄 스크립트 생성 실패: ${message}`);
  }
}
