'use strict';

// STAGE1-013 One-Click WeChat DevTools Preview QR Code Generator (preview ONLY; NEVER upload/publish/experience-version).
// Stages an isolated copy of the verified acceptance package, adds the on-screen Android acceptance panel,
// checks `cli islogin` (stopping cleanly without attempting login if unauthenticated), generates a preview QR PNG,
// records package fingerprint + timestamp + QR path, and restores/scrubs AppID + urlCheck in finally (including error/timeout).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {
  REPO_ROOT,
  DEFAULT_BUDGETS_MB,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  verifyPreflightAgainstPackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  redactSensitiveText,
  enumeratePackageFiles,
  summarizePackageSizes,
  computeProtectedStageDirs,
} = require('./wechat-devtools-lib.cjs');

const PANEL_SCRIPT_SOURCE = path.join(__dirname, 'android-acceptance-panel.js');
const FFLATE_VENDOR_SOURCE = path.join(__dirname, 'vendor', 'fflate-0.8.2.umd.min.js');
const FFLATE_VENDOR_SHA256 = 'c3b34f2e9f5e74d4d7d64e01cac7a0c01954c6c406414d42185c7b53d6875ddf';

function parseArgs(argv) {
  const opts = {
    acceptance: null,
    packageDir: null,
    runDir: null,
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
    appId: null,
    appIdConfig: null,
    cliPath: null,
    outputDir: null,
    qrOutput: null,
    timeoutMs: 60000,
    maxGenerations: 2,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--acceptance') opts.acceptance = argv[++i];
    else if (a === '--package-dir') opts.packageDir = argv[++i];
    else if (a === '--run-dir') opts.runDir = argv[++i];
    else if (a === '--variant') opts.variant = argv[++i];
    else if (a === '--module-profile') opts.moduleProfile = argv[++i];
    else if (a === '--appid') opts.appId = argv[++i];
    else if (a === '--appid-config') opts.appIdConfig = argv[++i];
    else if (a === '--cli-path') opts.cliPath = argv[++i];
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--qr-output') opts.qrOutput = argv[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--max-generations') opts.maxGenerations = Number(argv[++i]);
    else if (a === '--dry-run') opts.dryRun = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function buildAcceptancePanelEntryWrapper(originalGameJs, {
  preflight,
  sessionId,
  simWalkthrough = false,
  exportFileName = null,
  mirrorFileName = null,
  devtoolsVersion = null,
} = {}) {
  assert(preflight && preflight.packageFingerprint, 'preflight is required to build acceptance panel entry wrapper');
  const panelConfig = {
    sessionId: sessionId || `panel-${crypto.randomBytes(4).toString('hex')}`,
    sourcePackageFingerprint: preflight.packageFingerprint,
    runtimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant: preflight.variant,
    moduleProfile: preflight.moduleProfile,
    startExpanded: true,
    exportFileName: exportFileName || null,
    mirrorFileName: mirrorFileName || null,
    devtoolsVersion: simWalkthrough ? (devtoolsVersion || null) : null,
    silentUi: Boolean(simWalkthrough),
    // R1: Do NOT skip wx.setClipboardData in simulator walkthrough so real clipboard round-trip is verified!
    skipClipboard: false,
  };
  const lines = [
    "'use strict';",
    `// STAGE1-013 isolated acceptance-panel entry wrapper (session=${panelConfig.sessionId}). NOT part of base acceptance package.`,
    '(function installGodotCSXAcceptancePanelEntry() {',
  ];
  if (simWalkthrough) {
    lines.push(
      '  // R9 #6: Simulator-only read-only outer console tap (installed BEFORE panel so rawConsoleLog prints are captured',
      '  // into a mirror file for authentic vConsole [log] + CRLF zero-edit import verification; NEVER enabled in real QR preview).',
      '  const simConsoleLines = [];',
      '  const simOrigConsoleLog = (typeof console !== "undefined" && typeof console.log === "function") ? console.log.bind(console) : null;',
      '  if (simOrigConsoleLog) {',
      '    try {',
      '      console.log = function (...args) {',
      '        try {',
      '          const txt = args.map(a => (typeof a === "string" ? a : String(a))).join(" ");',
      '          simConsoleLines.push(txt);',
      '        } catch {}',
      '        return simOrigConsoleLog(...args);',
      '      };',
      '    } catch {}',
      '  }'
    );
  }
  lines.push(
    '  // R3: Isolate panel loading/installation in try/catch so panel errors can NEVER prevent game boot.',
    '  let panel = null;',
    `  const panelCfg = ${JSON.stringify(panelConfig)};`,
    '  try {',
    '    const panelMod = require("./code/android-acceptance-panel.js");',
    '    panel = panelMod.installAndroidAcceptancePanel(panelCfg);',
    '  } catch (err) {',
    '    try { console.error("GODOTCSX_ACCEPTANCE_PANEL_INSTALL=FAIL " + (err && err.message ? err.message : String(err))); } catch {}',
    '    return;',
    '  }'
  );
  if (simWalkthrough) {
    lines.push(
      '  // Automated simulator-only UI walkthrough (NEVER enabled in real-device QR preview packages).',
      '  let simRan = false;',
      '  const wait = ms => new Promise(r => setTimeout(r, ms));',
      '  const persistSimConsole = () => {',
      '    try {',
      '      if (panelCfg.mirrorFileName && typeof wx !== "undefined" && typeof wx.getFileSystemManager === "function" && wx.env && wx.env.USER_DATA_PATH) {',
      '        wx.getFileSystemManager().writeFileSync(',
      '          `${wx.env.USER_DATA_PATH}/${panelCfg.mirrorFileName}.console.json`,',
      '          JSON.stringify({ session: panelCfg.sessionId, lines: simConsoleLines }),',
      '          "utf8"',
      '        );',
      '      }',
      '    } catch {}',
      '  };',
      '  const origLog = console.log.bind(console);',
      '  try {',
      '    console.log = function (...args) {',
      '      const r = origLog(...args);',
      '      const txt = args.map(String).join(" ");',
      '      if (!simRan && txt.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS")) {',
      '        simRan = true;',
      '        (async function () {',
      '          try {',
      '            await wait(250);',
      '            panel.triggerButton("toggle");',
      '            await wait(80);',
      '            panel.triggerButton("toggle");',
      '            await wait(80);',
      '            // Honest automated walkthrough: no human speaker listening, so test [没听到] -> vConsole/fallback [导出记录] flow.',
      '            panel.triggerButton("heard_no");',
      '            await wait(120);',
      '            panel.triggerButton("export");',
      '            await wait(300);',
      '            persistSimConsole();',
      '          } catch (err) {',
      '            console.error("GODOTCSX_ACCEPTANCE_PANEL_SIM=FAIL " + (err && err.message ? err.message : String(err)));',
      '            persistSimConsole();',
      '          }',
      '        })();',
      '      }',
      '      return r;',
      '    };',
      '  } catch {}'
    );
  }
  lines.push('})();', originalGameJs);
  return lines.join('\n');
}

function stageAcceptancePanelCopy({
  preflight,
  stagedDir,
  requestedAppId,
  appIdSource,
  sessionId = null,
  simWalkthrough = false,
  exportFileName = null,
  mirrorFileName = null,
  devtoolsVersion = null,
  protectedDirs = null,
}) {
  assert(fs.existsSync(PANEL_SCRIPT_SOURCE), `Missing acceptance panel script: ${PANEL_SCRIPT_SOURCE}`);
  const staging = stageIsolatedDevToolsProject({
    preflight,
    stagedDir,
    requestedAppId,
    appIdSource,
    alignCompileType: true,
    disableUrlCheck: false,
    protectedDirs,
  });

  const panelDst = path.join(stagedDir, 'code', 'android-acceptance-panel.js');
  fs.copyFileSync(PANEL_SCRIPT_SOURCE, panelDst);

  // R1: Copy pinned vendored fflate@0.8.2 ONLY into the isolated acceptance/preview copy (never base acceptance-package).
  assert(fs.existsSync(FFLATE_VENDOR_SOURCE), `Missing vendored fflate library: ${FFLATE_VENDOR_SOURCE}`);
  const fflateBytes = fs.readFileSync(FFLATE_VENDOR_SOURCE);
  const actualFflateSha = crypto.createHash('sha256').update(fflateBytes).digest('hex');
  assert.equal(actualFflateSha, FFLATE_VENDOR_SHA256, `Vendored fflate SHA-256 mismatch: ${actualFflateSha} != ${FFLATE_VENDOR_SHA256}`);
  const fflateDstDir = path.join(stagedDir, 'code', 'vendor');
  fs.mkdirSync(fflateDstDir, { recursive: true });
  const fflateDst = path.join(fflateDstDir, 'fflate-0.8.2.umd.min.js');
  fs.writeFileSync(fflateDst, fflateBytes);

  const gameJsPath = path.join(stagedDir, 'game.js');
  const origGameJs = fs.readFileSync(gameJsPath, 'utf8');
  const wrappedGameJs = buildAcceptancePanelEntryWrapper(origGameJs, {
    preflight,
    sessionId,
    simWalkthrough,
    exportFileName,
    mirrorFileName,
    devtoolsVersion,
  });
  fs.writeFileSync(gameJsPath, wrappedGameJs, 'utf8');

  // Verify every non-entry base package file remains 100% byte-identical and package still fits budgets.
  const allFiles = enumeratePackageFiles(stagedDir);
  const sizes = summarizePackageSizes(allFiles, DEFAULT_BUDGETS_MB);
  assert(sizes.budgets.allPassed, `Acceptance-panel copy exceeded WeChat package budgets: ${JSON.stringify(sizes.budgets)}`);

  const baseMap = new Map(preflight.files.map(f => [f.path, f.sha256]));
  for (const [relPath, expectedSha] of baseMap.entries()) {
    if (relPath === 'game.js' || relPath === 'project.config.json') continue;
    const diskPath = path.join(stagedDir, ...relPath.split('/'));
    assert(fs.existsSync(diskPath), `Acceptance copy missing base file: ${relPath}`);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(diskPath)).digest('hex');
    assert.equal(actualSha, expectedSha, `Acceptance copy mutated base file: ${relPath}`);
  }

  return {
    staging,
    panelAssetMB: Number(((fs.statSync(panelDst).size + fflateBytes.length) / 1048576).toFixed(3)),
    sizes,
    nonEntryFilesVerified: baseMap.size - 2,
  };
}

function generateWeChatPreviewQr(opts = {}) {
  assert(opts.outputDir, 'Usage: generate-wechat-preview-qr.cjs --package-dir <pkg> --output-dir <dir> [--run-dir <run>] [--appid-config <cfg>] [--cli-path <cli>]');
  const outputDir = path.resolve(opts.outputDir);
  const protectedDirs = computeProtectedStageDirs({ repoRoot: REPO_ROOT, activeWorkOrder: 'stage1-013' });
  for (const p of protectedDirs) {
    const rel = path.relative(path.resolve(p), outputDir);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(`Refusing to generate preview QR inside read-only protected directory: ${p}`);
    }
  }
  fs.mkdirSync(outputDir, { recursive: true });

  // Enforce hard QR generation quota in this output directory (work order limit: max 2 during verification).
  const maxGen = Math.max(1, Number(opts.maxGenerations || 2));
  const counterPath = path.join(outputDir, 'preview-qr-counter.json');
  let prevCount = 0;
  if (fs.existsSync(counterPath)) {
    try { prevCount = Number(JSON.parse(fs.readFileSync(counterPath, 'utf8')).count || 0); } catch {}
  }
  if (!opts.dryRun && prevCount >= maxGen) {
    throw new Error(`Refusing preview QR generation: quota reached (${prevCount}/${maxGen} in ${outputDir}).`);
  }

  let preflight;
  if (opts.packageDir) {
    preflight = preflightMiniGamePackage({
      sourcePackageDir: opts.packageDir,
      runDir: opts.runDir || null,
      expectedVariant: opts.variant || 'aot-strip',
      expectedModuleProfile: opts.moduleProfile || 'slim-2d',
    });
  } else if (opts.acceptance) {
    const sel = selectPackageFromAcceptance(opts.acceptance, 'baseline-aot-strip');
    preflight = preflightMiniGamePackage({
      sourcePackageDir: sel.sourcePackageDir,
      runDir: sel.runDir,
      acceptanceCaseRecord: sel.caseRecord,
      expectedVariant: sel.caseRecord.variant || 'aot-strip',
      expectedModuleProfile: sel.caseRecord.moduleProfile || 'slim-2d',
    });
  } else {
    throw new Error('Provide either --package-dir or --acceptance');
  }
  verifyPreflightAgainstPackage(preflight, { packageDir: preflight.sourcePackageDir });

  const resolvedAppId = resolveRequestedAppId({
    explicitAppId: opts.appId,
    envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
    appIdConfigPath: opts.appIdConfig,
  });
  if (!resolvedAppId.appId) {
    throw new Error('Preview QR generation requires a valid MiniGame AppID via --appid, GODOTCSX_WECHAT_APP_ID, or --appid-config.');
  }
  const secrets = [resolvedAppId.appId, process.env.WECHAT_DEVTOOLS_CLI_TOKEN].filter(Boolean);

  const runId = `preview-${crypto.randomUUID().slice(0, 8)}`;
  const stagedDir = path.join(outputDir, `staged-${runId}`);
  const qrImagePath = path.resolve(opts.qrOutput || path.join(outputDir, `${runId}-qr.png`));
  const infoOutPath = path.join(outputDir, `${runId}-preview-info.raw.json`);
  const redactedInfoPath = path.join(outputDir, `${runId}-preview-info.redacted.json`);

  const stagedBundle = stageAcceptancePanelCopy({
    preflight,
    stagedDir,
    requestedAppId: resolvedAppId.appId,
    appIdSource: resolvedAppId.source,
    sessionId: runId,
    simWalkthrough: false,
    protectedDirs,
  });

  const devtools = detectWeChatDevTools(opts.cliPath);
  let isLoginProbe = null;
  let previewProbe = null;
  let status = 'blocked';
  let blockingReason = null;
  let postCloseScrubDetail = null;
  let postCloseAppIdScrubbed = false;
  let redactedInfo = null;

  try {
    if (opts.dryRun) {
      status = 'dry_run_ready';
    } else if (!devtools.cliAvailable) {
      status = 'blocked';
      blockingReason = 'WeChat DevTools CLI (cli.bat) not found on this machine.';
    } else {
      // Check login status FIRST; NEVER invoke `cli login`!
      isLoginProbe = runDevToolsCli(devtools.cliPath, ['islogin'], { timeoutMs: 25000, secrets });
      fs.writeFileSync(path.join(outputDir, `${runId}-cli-islogin.redacted.log`), `${isLoginProbe.output}\n`, 'utf8');
      const loggedIn = isLoginProbe.exitCode === 0 && /"login"\s*:\s*true/i.test(isLoginProbe.output);
      if (!loggedIn) {
        status = 'blocked';
        blockingReason = isLoginProbe.servicePortBlocked
          ? 'WeChat DevTools HTTP/CLI service port is disabled; stopping without modifying global settings.'
          : 'WeChat DevTools is not logged in (cli islogin != true); stopping cleanly without attempting login.';
      } else {
        // ONLY invoke `cli preview` (strictly NO upload, publish, review submission, or experience version!).
        fs.mkdirSync(path.dirname(qrImagePath), { recursive: true });
        const previewArgs = [
          'preview',
          '--project', stagedDir,
          '--qr-format', 'image',
          '--qr-output', qrImagePath,
          '--info-output', infoOutPath,
        ];
        previewProbe = runDevToolsCli(devtools.cliPath, previewArgs, { timeoutMs: opts.timeoutMs || 60000, secrets });
        fs.writeFileSync(path.join(outputDir, `${runId}-cli-preview.redacted.log`), `${previewProbe.output}\n`, 'utf8');

        if (fs.existsSync(infoOutPath)) {
          const rawInfo = fs.readFileSync(infoOutPath, 'utf8');
          const scrubbedInfoText = redactSensitiveText(rawInfo, secrets);
          fs.writeFileSync(redactedInfoPath, scrubbedInfoText, 'utf8');
          try { redactedInfo = JSON.parse(scrubbedInfoText); } catch { redactedInfo = { rawRedacted: scrubbedInfoText }; }
          // Remove unredacted raw info file immediately so no raw AppID/account remains on disk!
          fs.rmSync(infoOutPath, { force: true });
        }

        if (previewProbe.exitCode === 0 && !previewProbe.cliError.hasError && fs.existsSync(qrImagePath) && fs.statSync(qrImagePath).size > 0) {
          status = 'passed';
          fs.writeFileSync(counterPath, `${JSON.stringify({ count: prevCount + 1, lastRunId: runId, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
        } else if (previewProbe.cliError.loginRequired || previewProbe.cliError.blocked || /permission|权限|未登录|login/i.test(previewProbe.output)) {
          status = 'blocked';
          blockingReason = previewProbe.cliError.summary || 'WeChat DevTools preview blocked by login or AppID developer permission; stopping without attempting login.';
        } else {
          status = 'failed';
          blockingReason = previewProbe.cliError.summary || `cli preview failed (exit=${previewProbe.exitCode})`;
        }
      }
    }
  } finally {
    if (fs.existsSync(infoOutPath)) {
      try { fs.rmSync(infoOutPath, { force: true }); } catch {}
    }
    postCloseScrubDetail = scrubStagedAppId(stagedDir, {
      restoreUrlCheck: true,
      targetUrlCheck: stagedBundle.staging.originalUrlCheck !== false,
    });
    postCloseAppIdScrubbed = Boolean(postCloseScrubDetail && postCloseScrubDetail.cleaned);
  }

  // Re-verify base acceptance-package remained 100% untouched.
  verifyPreflightAgainstPackage(preflight, { packageDir: preflight.sourcePackageDir });

  const qrExists = fs.existsSync(qrImagePath) && fs.statSync(qrImagePath).size > 0;
  const qrBytes = qrExists ? fs.statSync(qrImagePath).size : 0;
  const record = {
    schema: 1,
    kind: 'wechat-devtools-preview-qr-record',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    authorization: 'preview-only (NO upload, NO review submission, NO experience version, NO publish)',
    runId,
    status,
    blockingReason,
    generatedAt: new Date().toISOString(),
    sourcePackageDir: preflight.sourcePackageDir,
    packageFingerprint: preflight.packageFingerprint,
    runtimePayloadFingerprint: preflight.runtimePayloadFingerprint,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    acceptancePanelAddedMB: stagedBundle.panelAssetMB,
    stagedPackageSizesMB: {
      mainPackageMB: stagedBundle.sizes.mainPackageMB,
      godotSubpackageMB: stagedBundle.sizes.godotSubpackageMB,
      assetsSubpackageMB: stagedBundle.sizes.assetsSubpackageMB,
      totalPackageMB: stagedBundle.sizes.totalPackageMB,
      budgetsPassed: stagedBundle.sizes.budgets.allPassed,
    },
    qrImagePath: qrExists ? qrImagePath : null,
    qrImageExists: qrExists,
    qrImageMB: qrExists ? Number((qrBytes / 1048576).toFixed(3)) : null,
    qrImageSha256: qrExists ? crypto.createHash('sha256').update(fs.readFileSync(qrImagePath)).digest('hex') : null,
    previewInfoPath: fs.existsSync(redactedInfoPath) ? redactedInfoPath : null,
    previewInfo: redactedInfo,
    devtoolsVersion: devtools.version,
    appIdSource: resolvedAppId.source,
    postCloseAppIdScrubbed,
    postCloseUrlCheckRestored: Boolean(postCloseScrubDetail && postCloseScrubDetail.urlCheck === (stagedBundle.staging.originalUrlCheck !== false)),
    sourceUntouched: true,
    generationCountInDir: status === 'passed' ? prevCount + 1 : prevCount,
    maxGenerations: maxGen,
    cliIsLoginExitCode: isLoginProbe ? isLoginProbe.exitCode : null,
    cliPreviewExitCode: previewProbe ? previewProbe.exitCode : null,
    cliPreviewDurationMs: previewProbe ? previewProbe.durationMs : null,
  };

  const recordPath = path.join(outputDir, 'preview-qr-record.json');
  fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { record, recordPath };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const { record, recordPath } = generateWeChatPreviewQr(opts);
  console.log(JSON.stringify({ ...record, recordPath }, null, 2));
  if (record.status === 'failed') {
    process.exit(1);
  }
}

module.exports = {
  buildAcceptancePanelEntryWrapper,
  stageAcceptancePanelCopy,
  generateWeChatPreviewQr,
};
