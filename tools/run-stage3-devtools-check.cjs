'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  buildDiagnosticGameJsWrapper,
  redactSensitiveText,
  resolveRequestedAppId,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  closeDevToolsProjectAndWaitIdleSync,
} = require('../stage0/minigame/wechat-devtools-lib.cjs');

function parseArgs(argv) {
  const opts = {
    packageDir: '',
    outputDir: '',
    appId: null,
    appIdConfig: null,
    cliPath: null,
    waitMarker: 'STAGE3_002_RUN=PASS',
    extraArgs: [],
    timeoutMs: 90000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--package-dir') opts.packageDir = argv[++i];
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--appid') opts.appId = argv[++i];
    else if (a === '--appid-config') opts.appIdConfig = argv[++i];
    else if (a === '--cli-path') opts.cliPath = argv[++i];
    else if (a === '--wait-marker') opts.waitMarker = argv[++i];
    else if (a === '--arg') opts.extraArgs.push(argv[++i]);
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function findDiagnosticFile(appId, fileName) {
  const localAppData = process.env.LOCALAPPDATA || '';
  if (!localAppData || !appId) return null;
  const roots = [
    path.join(localAppData, '微信开发者工具', 'User Data'),
    path.join(localAppData, '微信web开发者工具', 'User Data'),
  ];
  const found = [];
  function walk(dir, depth) {
    if (depth > 8 || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 3 || /WeappSimulator|WeappFileSystem|usr|^[a-zA-Z0-9_-]+$/.test(e.name) || e.name === appId) {
          walk(full, depth + 1);
        }
      } else if (e.name === fileName && full.includes(appId)) {
        found.push(full);
      }
    }
  }
  for (const r of roots) walk(r, 0);
  if (!found.length) return null;
  found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return found[0];
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.packageDir || !opts.outputDir) {
    throw new Error('Usage: node run-stage3-devtools-check.cjs --package-dir <pkg> --output-dir <out> [--appid-config <cfg>] [--cli-path <cli>] [--wait-marker <marker>]');
  }
  const pkgDir = path.resolve(opts.packageDir);
  const outDir = path.resolve(opts.outputDir);
  fs.mkdirSync(outDir, { recursive: true });

  const devtools = detectWeChatDevTools(opts.cliPath);
  const resolvedAppId = resolveRequestedAppId({
    explicitAppId: opts.appId,
    envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
    appIdConfigPath: opts.appIdConfig,
  });

  if (!devtools.cliAvailable || !resolvedAppId.appId) {
    const blocked = {
      status: 'blocked',
      passed: false,
      cliAvailable: devtools.cliAvailable,
      hasAppId: Boolean(resolvedAppId.appId),
      reason: !devtools.cliAvailable ? 'WeChat DevTools CLI not installed' : 'No WeChat AppID configured',
    };
    fs.writeFileSync(path.join(outDir, 'devtools-result.json'), `${JSON.stringify(blocked, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(blocked, null, 2));
    process.exitCode = 2;
    return;
  }

  const secrets = [resolvedAppId.appId, process.env.WECHAT_DEVTOOLS_CLI_TOKEN].filter(Boolean);
  const runToken = crypto.randomUUID().slice(0, 8);
  const stagedDir = path.join(outDir, `staged-devtools-${runToken}`);
  const diagFileName = `godotcsx-s302-diag-${runToken}.json`;
  const startedMs = Date.now();

  copyDirRecursive(pkgDir, stagedDir);
  const projCfgPath = path.join(stagedDir, 'project.config.json');
  const projCfg = JSON.parse(fs.readFileSync(projCfgPath, 'utf8'));
  projCfg.appid = resolvedAppId.appId;
  projCfg.compileType = 'game';
  fs.writeFileSync(projCfgPath, `${JSON.stringify(projCfg, null, 2)}\n`, 'utf8');

  const gameJsPath = path.join(stagedDir, 'game.js');
  const origGameJs = fs.readFileSync(gameJsPath, 'utf8');
  const extraArgsPrelude = opts.extraArgs.length > 0
    ? `globalThis.__GODOTCSX_EXTRA_ARGS__ = ${JSON.stringify(opts.extraArgs)};\n`
    : '';
  const wrapped = buildDiagnosticGameJsWrapper(extraArgsPrelude + origGameJs, diagFileName, runToken, null);
  fs.writeFileSync(gameJsPath, wrapped, 'utf8');

  let projectOpened = false;
  let diagPayload = null;
  const FATAL_RE = /GODOTCSX_\S*=FAIL|STAGE3_002_\S*=FAIL|STAGE3_005_\S*=FAIL|SQUASH3D_\S*=FAIL|Unsupported Mono import|RuntimeError:|WebAssembly\.(?:CompileError|LinkError|RuntimeError)/;

  try {
    const isLogin = runDevToolsCli(devtools.cliPath, ['islogin'], { timeoutMs: 30000, secrets });
    fs.writeFileSync(path.join(outDir, 'cli-islogin.redacted.log'), `${isLogin.output}\n`, 'utf8');

    const openRes = runDevToolsCli(devtools.cliPath, ['open', '--project', stagedDir], { timeoutMs: 45000, secrets });
    fs.writeFileSync(path.join(outDir, 'cli-open.redacted.log'), `${openRes.output}\n`, 'utf8');
    if (openRes.exitCode === 0 && !openRes.cliError.hasError) {
      projectOpened = true;
    } else {
      throw new Error(`WeChat DevTools cli open failed (exit=${openRes.exitCode}): ${openRes.cliError.summary || 'unknown'}`);
    }

    const deadline = Date.now() + opts.timeoutMs;
    let foundPath = null;
    while (Date.now() < deadline) {
      if (!foundPath) {
        foundPath = findDiagnosticFile(resolvedAppId.appId, diagFileName);
      }
      if (foundPath && fs.existsSync(foundPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(foundPath, 'utf8'));
          diagPayload = parsed;
          const texts = (parsed.records || []).map(r => String(r.text || ''));
          if (texts.some(t => t.includes(opts.waitMarker))) {
            await sleep(500);
            try { diagPayload = JSON.parse(fs.readFileSync(foundPath, 'utf8')); } catch {}
            break;
          }
        } catch {}
      }
      await sleep(500);
    }
  } finally {
    if (projectOpened) {
      try {
        closeDevToolsProjectAndWaitIdleSync({
          cliPath: devtools.cliPath,
          stagedDir,
          settleMs: 3500,
          portWaitTimeoutMs: 15000,
          secrets,
        });
      } catch {}
    }
    try { scrubStagedAppId(stagedDir, { restoreUrlCheck: true, targetUrlCheck: true }); } catch {}
    try { fs.rmSync(stagedDir, { recursive: true, force: true }); } catch {}
  }

  const lines = (diagPayload?.records || []).map(r => redactSensitiveText(String(r.text || ''), secrets));
  const fatalLines = lines.filter(l => FATAL_RE.test(l));
  const matchedWait = lines.some(l => l.includes(opts.waitMarker));
  const hasRealHostMarkers =
    lines.some(l => l.includes('GODOTCSX_MINIGAME_WASM=PASS')) &&
    lines.some(l => l.includes('GODOTCSX_ENGINE=PASS')) &&
    lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS'));

  const result = {
    status: (matchedWait && hasRealHostMarkers && fatalLines.length === 0) ? 'passed' : 'failed',
    passed: matchedWait && hasRealHostMarkers && fatalLines.length === 0,
    elapsedMs: Date.now() - startedMs,
    libVersion: diagPayload?.libVersion || null,
    platform: diagPayload?.platform || null,
    waitMarker: opts.waitMarker,
    matchedWait,
    hasRealHostMarkers,
    fatalEventCount: fatalLines.length,
    fatalLines,
    lineCount: lines.length,
    lines,
  };
  fs.writeFileSync(path.join(outDir, 'devtools-result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    status: result.status,
    passed: result.passed,
    elapsedMs: result.elapsedMs,
    libVersion: result.libVersion,
    platform: result.platform,
    matchedWait: result.matchedWait,
    hasRealHostMarkers: result.hasRealHostMarkers,
    fatalEventCount: result.fatalEventCount,
  }, null, 2));
  if (!result.passed) process.exitCode = 1;
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
