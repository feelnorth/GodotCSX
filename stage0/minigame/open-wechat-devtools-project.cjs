'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  REPO_ROOT,
  classifyAppId,
  redactSensitiveText,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  detectWeChatDevTools,
  runDevToolsCli,
} = require('./wechat-devtools-lib.cjs');

function parseArgs(argv) {
  const positional = [];
  const options = {
    acceptance: null,
    caseName: 'baseline-aot-strip',
    runDir: null,
    isolatedDir: null,
    appId: null,
    appIdConfig: null,
    preflightOnly: false,
    stageOnly: false,
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--acceptance') options.acceptance = argv[++i];
    else if (arg === '--case') options.caseName = argv[++i];
    else if (arg === '--run-dir') options.runDir = argv[++i];
    else if (arg === '--isolated-dir') options.isolatedDir = argv[++i];
    else if (arg === '--appid') options.appId = argv[++i];
    else if (arg === '--appid-config') options.appIdConfig = argv[++i];
    else if (arg === '--variant') options.variant = argv[++i];
    else if (arg === '--module-profile') options.moduleProfile = argv[++i];
    else if (arg === '--preflight-only') options.preflightOnly = true;
    else if (arg === '--stage-only') options.stageOnly = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { positional, options };
}

function openWeChatDevToolsProject(argv = process.argv.slice(2)) {
  const { positional, options } = parseArgs(argv);
  const explicitTool = positional[0] || null;
  const sourceArg = positional[1] || null;
  const resolvedAppId = resolveRequestedAppId({
    explicitAppId: options.appId || positional[2] || null,
    envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
    appIdConfigPath: options.appIdConfig,
  });
  const secrets = [resolvedAppId.appId, process.env.WECHAT_DEVTOOLS_CLI_TOKEN].filter(Boolean);

  if (!explicitTool && !options.preflightOnly && !options.stageOnly) {
    throw new Error(
      'Usage: node open-wechat-devtools-project.cjs <devtools-cli-or-exe> [source-package-dir] [appid] [--run-dir <008-run-dir>] [--isolated-dir <parent-dir>] [--acceptance <path> --case baseline-aot-strip] [--appid-config <public-project.config.json>] [--preflight-only] [--stage-only]'
    );
  }

  let preflight;
  if (options.acceptance) {
    const selected = selectPackageFromAcceptance(options.acceptance, options.caseName);
    preflight = preflightMiniGamePackage({
      sourcePackageDir: selected.sourcePackageDir,
      runDir: options.runDir ? path.resolve(options.runDir) : selected.runDir,
      acceptanceCaseRecord: selected.caseRecord,
      expectedVariant: selected.caseRecord.variant,
      expectedModuleProfile: selected.caseRecord.moduleProfile || 'slim-2d',
    });
  } else {
    const defaultPkgDir = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-009', 'implementation-03', 'acceptance-package');
    const defaultRunDir = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-008', 'implementation-01', 'matrix', 'baseline-aot-strip', 'minigame', 'run-8fb76fbe044743ebaae9b063936aa57f');
    const sourcePackageDir = path.resolve(sourceArg || defaultPkgDir);
    const runDir = options.runDir
      ? path.resolve(options.runDir)
      : (!sourceArg && fs.existsSync(defaultRunDir) ? defaultRunDir : null);
    preflight = preflightMiniGamePackage({
      sourcePackageDir,
      runDir,
      expectedVariant: options.variant,
      expectedModuleProfile: options.moduleProfile,
    });
  }

  if (options.preflightOnly) {
    return {
      mode: 'preflight-only',
      sourcePackageDir: preflight.sourcePackageDir,
      sourceUntouched: true,
      packageFingerprint: preflight.packageFingerprint,
      appIdKind: preflight.appIdKind,
      mainPackageMB: preflight.mainPackageMB,
      godotSubpackageMB: preflight.godotSubpackageMB,
      assetsSubpackageMB: preflight.assetsSubpackageMB,
      totalPackageMB: preflight.totalPackageMB,
      launched: false,
    };
  }

  const runId = `open-${crypto.randomUUID()}`;
  // P0 caller directory safety: NEVER wipe or write directly over --isolated-dir; always create a unique per-run subdirectory!
  const isolatedBaseDir = path.resolve(
    options.isolatedDir || path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-009', 'local-open')
  );
  const stagedDir = path.join(isolatedBaseDir, `staged-${runId}`);
  // Strictly stage into a fresh isolated copy; NEVER mutate the archived source package directory or pre-existing caller files.
  const staging = stageIsolatedDevToolsProject({
    preflight,
    stagedDir,
    requestedAppId: resolvedAppId.appId,
    appIdSource: resolvedAppId.source,
    alignCompileType: true,
  });

  if (options.stageOnly) {
    return {
      mode: 'stage-only',
      runId,
      sourcePackageDir: preflight.sourcePackageDir,
      stagedProjectDir: stagedDir,
      sourceUntouched: staging.sourceUntouched,
      appIdInjected: staging.appIdInjected,
      appIdSource: staging.appIdSource,
      appIdKind: staging.appIdKind,
      compileType: staging.compileType,
      libVersion: staging.libVersion,
      allowedConfigDiffs: staging.allowedConfigDiffs,
      mainPackageMB: staging.mainPackageMB,
      godotSubpackageMB: staging.godotSubpackageMB,
      assetsSubpackageMB: staging.assetsSubpackageMB,
      totalPackageMB: staging.totalPackageMB,
      launched: false,
    };
  }

  const detected = detectWeChatDevTools(explicitTool);
  if (!detected.installed) {
    throw new Error(`WeChat DevTools executable or CLI not found: ${explicitTool}`);
  }

  let launchMethod = null;
  let cliResult = null;
  let launched = false;
  if (detected.cliAvailable) {
    launchMethod = 'cli-open';
    cliResult = runDevToolsCli(detected.cliPath, ['open', '--project', stagedDir], {
      timeoutMs: 45000,
      secrets,
    });
    launched = cliResult.exitCode === 0 && !cliResult.cliError.hasError;
  } else {
    launchMethod = 'exe-spawn';
    const child = spawn(detected.exePath, [stagedDir], {
      cwd: path.dirname(detected.exePath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    launched = true;
  }

  // Never output raw AppID or tokens!
  return {
    mode: 'launch',
    runId,
    devtoolsPath: detected.cliPath || detected.exePath,
    devtoolsVersion: detected.version,
    sourcePackageDir: preflight.sourcePackageDir,
    stagedProjectDir: stagedDir,
    sourceUntouched: staging.sourceUntouched,
    appIdInjected: staging.appIdInjected,
    appIdSource: staging.appIdSource,
    appIdKind: staging.appIdKind,
    compileType: staging.compileType,
    libVersion: staging.libVersion,
    allowedConfigDiffs: staging.allowedConfigDiffs,
    mainPackageMB: staging.mainPackageMB,
    godotSubpackageMB: staging.godotSubpackageMB,
    assetsSubpackageMB: staging.assetsSubpackageMB,
    totalPackageMB: staging.totalPackageMB,
    launchMethod,
    launched,
    cliExitCode: cliResult ? cliResult.exitCode : null,
    cliOutput: cliResult ? redactSensitiveText(cliResult.output, secrets) : null,
    note: 'Launching the IDE does not prove compilation or simulator runtime execution; verify real Console logs via wechat-devtools-workflow.cjs verify-log.',
  };
}

if (require.main === module) {
  const result = openWeChatDevToolsProject(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { openWeChatDevToolsProject };
