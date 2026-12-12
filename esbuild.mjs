import * as esbuild from 'esbuild';

const isProduction = process.argv.includes('--production');
const coreOnly = process.argv.includes('--core-only');

if (!coreOnly) {
  await esbuild.build({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
    external: ['vscode', 'node:sqlite'],
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    sourcemap: !isProduction,
    minify: isProduction,
    logLevel: 'info',
  });
}

// Standalone zero-dependency shared domain core (for CLI / Mobile companion gateways)
await esbuild.build({
  entryPoints: ['src/shared/hudCore.ts'],
  bundle: true,
  outfile: 'dist/hud-core.js',
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: false,
  minify: false,
  banner: {
    js: '// Generated from Antigravity-Token-HUD src/shared/hudCore.ts — zero-dependency shared HUD domain core',
  },
  logLevel: 'info',
});
