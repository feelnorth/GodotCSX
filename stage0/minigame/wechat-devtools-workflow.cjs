'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  REPO_ROOT,
  REAL_MINIGAME_HOST_MARKERS,
  CHROME_SIMULATION_ONLY_MARKERS,
  classifyAppId,
  isPlaceholderAppId,
  redactSensitiveText,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  verifyPreflightAgainstPackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  auditStagedProjectAfterIdeOpen,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  sleepSync,
  closeDevToolsProjectAndWaitIdleSync,
  detectConnectedDevices,
  verifyWeChatRuntimeLog,
} = require('./wechat-devtools-lib.cjs');

const {
  assertOutputDoesNotCollideWithInputs,
  importRawWeChatEvidence,
  summarizeImportedEvidence,
  HUMAN_ONLY_CONFIRMATION_ITEMS,
} = require('./import-wechat-evidence.cjs');

const DEFAULT_ACCEPTANCE = '.generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance.json';

function parseArgs(argv) {
  const command = argv[0];
  const opts = {
    acceptance: DEFAULT_ACCEPTANCE,
    caseName: 'baseline-aot-strip',
    packageDir: null,
    runDir: null,
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
    outputDir: null,
    output: null,
    cliPath: null,
    appId: null,
    appIdConfig: null,
    logPath: null,
    metaPath: null,
    inputs: [],
    preflightPath: null,
    target: 'wechat-devtools',
    tryAuto: false,
    closeAfter: false,
    timeoutMs: 45000,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--acceptance') opts.acceptance = argv[++i];
    else if (a === '--case') opts.caseName = argv[++i];
    else if (a === '--package-dir') opts.packageDir = argv[++i];
    else if (a === '--run-dir') opts.runDir = argv[++i];
    else if (a === '--variant') opts.variant = argv[++i];
    else if (a === '--module-profile') opts.moduleProfile = argv[++i];
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--output') opts.output = argv[++i];
    else if (a === '--cli-path' || a === '--devtools-path') opts.cliPath = argv[++i];
    else if (a === '--appid') opts.appId = argv[++i];
    else if (a === '--appid-config') opts.appIdConfig = argv[++i];
    else if (a === '--log' || a === '--raw') opts.logPath = argv[++i];
    else if (a === '--meta') opts.metaPath = argv[++i];
    else if (a === '--inputs') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts.inputs.push(argv[++i]);
    }
    else if (a === '--input') opts.inputs.push(argv[++i]);
    else if (a === '--preflight') opts.preflightPath = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--try-auto') opts.tryAuto = true;
    else if (a === '--close-after') opts.closeAfter = true;
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return { command, opts };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function resolvePreflight(opts) {
  if (opts.preflightPath) {
    const loaded = JSON.parse(fs.readFileSync(path.resolve(opts.preflightPath), 'utf8').replace(/^\uFEFF/, ''));
    verifyPreflightAgainstPackage(loaded, { packageDir: opts.packageDir });
    return loaded;
  }
  if (opts.packageDir) {
    return preflightMiniGamePackage({
      sourcePackageDir: opts.packageDir,
      runDir: opts.runDir,
      expectedVariant: opts.variant,
      expectedModuleProfile: opts.moduleProfile,
    });
  }
  const selected = selectPackageFromAcceptance(opts.acceptance, opts.caseName);
  return preflightMiniGamePackage({
    sourcePackageDir: selected.sourcePackageDir,
    runDir: selected.runDir,
    acceptanceCaseRecord: selected.caseRecord,
    expectedVariant: selected.caseRecord.variant,
    expectedModuleProfile: selected.caseRecord.moduleProfile || 'slim-2d',
  });
}

function runLaunch(opts) {
  const runId = `devtools-${crypto.randomUUID()}`;
  const outputDir = path.resolve(opts.outputDir || path.join(REPO_ROOT, '.generated-checks/work-orders/stage1/stage1-012/local-probe'));
  fs.mkdirSync(outputDir, { recursive: true });

  const preflight = resolvePreflight(opts);
  writeJson(path.join(outputDir, 'preflight.json'), preflight);

  const resolvedAppId = resolveRequestedAppId({
    explicitAppId: opts.appId,
    envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
    appIdConfigPath: opts.appIdConfig,
  });
  const secrets = [resolvedAppId.appId, process.env.WECHAT_DEVTOOLS_CLI_TOKEN].filter(Boolean);

  const stagedDir = path.join(outputDir, `staged-project-${runId.slice(-8)}`);
  const staging = stageIsolatedDevToolsProject({
    preflight,
    stagedDir,
    requestedAppId: resolvedAppId.appId,
    appIdSource: resolvedAppId.source,
    alignCompileType: true,
  });
  writeJson(path.join(outputDir, 'staging.json'), staging);

  const devtools = detectWeChatDevTools(opts.cliPath);
  const devices = detectConnectedDevices();

  const stages = {
    preflight: 'passed',
    isolatedStaging: 'passed',
    toolDetected: devtools.installed ? 'passed' : 'blocked',
    cliServiceProbe: 'not_run',
    ideProcessStarted: 'not_run',
    projectOpened: 'not_run',
    compileCompleted: 'not_run',
    simulatorRuntimeVerified: 'blocked',
  };

  const cliLogs = {};
  let loggedIn = null;
  let servicePort = null;
  const blockingReasons = [];

  let postOpenAudit = null;
  let postCloseAppIdScrubbed = false;
  let postCloseScrubDetail = null;
  let projectCloseAttempted = false;
  let usedAutoPort = null;
  let closeQuiescence = null;

  try {
    if (!devtools.cliAvailable) {
      stages.cliServiceProbe = 'blocked';
      stages.ideProcessStarted = 'blocked';
      stages.projectOpened = 'blocked';
      stages.compileCompleted = 'blocked';
      blockingReasons.push('WeChat DevTools CLI (cli.bat) not found on this machine; pass --cli-path or install WeChat DevTools.');
    } else {
      const helpProbe = runDevToolsCli(devtools.cliPath, ['--help'], { timeoutMs: 20000, secrets });
      cliLogs.help = helpProbe;
      fs.writeFileSync(path.join(outputDir, 'cli-help.redacted.log'), `${helpProbe.output}\n`, 'utf8');

      const isLoginProbe = runDevToolsCli(devtools.cliPath, ['islogin'], { timeoutMs: opts.timeoutMs, secrets });
      cliLogs.islogin = isLoginProbe;
      fs.writeFileSync(path.join(outputDir, 'cli-islogin.redacted.log'), `${isLoginProbe.output}\n`, 'utf8');
      servicePort = isLoginProbe.servicePort;

      if (isLoginProbe.exitCode === 0 && /"login"\s*:\s*true/i.test(isLoginProbe.output)) {
        loggedIn = true;
        stages.cliServiceProbe = 'passed';
        stages.ideProcessStarted = 'passed';
      } else if (isLoginProbe.exitCode === 0 && /"login"\s*:\s*false/i.test(isLoginProbe.output)) {
        loggedIn = false;
        stages.cliServiceProbe = 'passed';
        stages.ideProcessStarted = 'passed';
        blockingReasons.push('WeChat DevTools is not signed in (cli islogin returned login=false).');
      } else {
        stages.cliServiceProbe = isLoginProbe.servicePortBlocked ? 'blocked' : 'failed';
        blockingReasons.push(
          isLoginProbe.servicePortBlocked
            ? 'WeChat DevTools CLI/HTTP service port is disabled in IDE Security Settings.'
            : `WeChat DevTools CLI islogin failed (exit=${isLoginProbe.exitCode}).`
        );
      }

      if (staging.isPlaceholderAppId) {
        blockingReasons.push('No formal MiniGame AppID configured (project.config.json uses placeholder touristappid; GODOTCSX_WECHAT_APP_ID is unset).');
      }

      // Attempt local open of the isolated staged project (NEVER uploads or publishes).
      if (stages.cliServiceProbe === 'passed') {
        const openProbe = runDevToolsCli(devtools.cliPath, ['open', '--project', stagedDir], {
          timeoutMs: opts.timeoutMs,
          secrets,
        });
        cliLogs.open = openProbe;
        fs.writeFileSync(path.join(outputDir, 'cli-open.redacted.log'), `${openProbe.output}\n`, 'utf8');
        if (!servicePort && openProbe.servicePort) servicePort = openProbe.servicePort;

        if (openProbe.exitCode === 0 && !openProbe.cliError.hasError) {
          stages.ideProcessStarted = 'passed';
          stages.projectOpened = 'passed';
        } else {
          const err = openProbe.cliError;
          stages.projectOpened = err.blocked ? 'blocked' : 'failed';
          blockingReasons.push(
            `cli open did not open project (exit=${openProbe.exitCode}, code=${err.errorCode || 'unknown'}): ${err.summary || redactSensitiveText(openProbe.output.split(/\r?\n/).slice(-3).join(' | '), secrets)}`
          );
        }

        if (opts.tryAuto) {
          // Give the just-opened project window a brief settle window before attaching `cli auto`.
          sleepSync(1500);
          usedAutoPort = 39420 + Math.floor(Math.random() * 500);
          const autoProbe = runDevToolsCli(devtools.cliPath, ['auto', '--project', stagedDir, '--auto-port', String(usedAutoPort), '--trust-project'], {
            timeoutMs: opts.timeoutMs,
            secrets,
          });
          cliLogs.auto = autoProbe;
          fs.writeFileSync(path.join(outputDir, 'cli-auto.redacted.log'), `${autoProbe.output}\n`, 'utf8');
          if (autoProbe.exitCode !== 0 || autoProbe.cliError.hasError) {
            const err = autoProbe.cliError;
            blockingReasons.push(
              `cli auto did not attach (exit=${autoProbe.exitCode}, code=${err.errorCode || 'unknown'}): ${err.summary || 'automation unavailable for current AppID/project'}`
            );
          }
        }

        if (opts.closeAfter && stages.projectOpened === 'passed') {
          projectCloseAttempted = true;
          closeQuiescence = closeDevToolsProjectAndWaitIdleSync({
            cliPath: devtools.cliPath,
            stagedDir,
            autoPort: usedAutoPort,
            settleMs: 4000,
            portWaitTimeoutMs: 15000,
            secrets,
          });
          cliLogs.close = closeQuiescence.closeProbe;
          fs.writeFileSync(path.join(outputDir, 'cli-close.redacted.log'), `${(closeQuiescence.closeProbe && closeQuiescence.closeProbe.output) || ''}\n`, 'utf8');
        }
      }

      // Audit staged project after IDE open to capture any IDE config diffs and re-measure budgets.
      postOpenAudit = auditStagedProjectAfterIdeOpen({ preflight, staging });
      writeJson(path.join(outputDir, 'post-open-audit.json'), postOpenAudit);

      // Never mark compile or simulator runtime passed from CLI exit alone!
      if (stages.projectOpened === 'passed') {
        stages.compileCompleted = 'blocked';
        stages.simulatorRuntimeVerified = 'blocked';
        blockingReasons.push(
          'WeChat DevTools CLI open alone does not prove MiniGame compilation or simulator runtime execution; capture real Console logs from the opened isolated project (with a valid MiniGame AppID if tourist mode blocks subpackages/WXWebAssembly) and verify via `wechat-devtools-workflow.cjs verify-log`.'
        );
      } else if (stages.compileCompleted === 'not_run') {
        stages.compileCompleted = 'blocked';
        stages.simulatorRuntimeVerified = 'blocked';
      }
    }
  } finally {
    // Always close auto-closed projects and verify AppID cleanup even when an error aborts mid-run!
    if (opts.closeAfter) {
      if (devtools.cliAvailable && !projectCloseAttempted && stages.projectOpened === 'passed') {
        try {
          closeQuiescence = closeDevToolsProjectAndWaitIdleSync({
            cliPath: devtools.cliPath,
            stagedDir,
            autoPort: usedAutoPort,
            settleMs: 3500,
            portWaitTimeoutMs: 15000,
            secrets,
          });
        } catch {}
      }
      if (!staging.isPlaceholderAppId || staging.urlCheckTemporarilyDisabled) {
        postCloseScrubDetail = scrubStagedAppId(stagedDir, {
          restoreUrlCheck: true,
          targetUrlCheck: staging.originalUrlCheck !== false,
        });
        postCloseAppIdScrubbed = Boolean(postCloseScrubDetail && postCloseScrubDetail.cleaned);
      }
    }
  }

  const relOrAbs = targetPath => {
    if (!targetPath) return null;
    const rel = path.relative(REPO_ROOT, path.resolve(targetPath));
    return (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel.split(path.sep).join('/') : path.resolve(targetPath);
  };
  const pkgDisplay = relOrAbs(preflight.sourcePackageDir);
  const runDisplay = relOrAbs(preflight.runDir);
  const preflightDisplay = relOrAbs(path.join(outputDir, 'preflight.json'));
  const targetFlags = runDisplay
    ? `--package-dir "${pkgDisplay}" --run-dir "${runDisplay}"`
    : `--package-dir "${pkgDisplay}"`;

  const record = {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    runId,
    recordedAt: new Date().toISOString(),
    scope: 'local-development-and-verification-only (no upload, no review submission, no external share, no publish)',
    devtools: {
      installed: devtools.installed,
      cliAvailable: devtools.cliAvailable,
      cliPath: devtools.cliPath,
      exePath: devtools.exePath,
      version: devtools.version,
      nwVersion: devtools.nwVersion,
      servicePort,
      loggedIn,
    },
    appIdStatus: {
      envConfigured: Boolean(process.env.GODOTCSX_WECHAT_APP_ID),
      appIdSource: resolvedAppId.source,
      referenceConfigUsed: Boolean(resolvedAppId.configPath),
      referenceConfigPath: resolvedAppId.configPath,
      stagedAppIdKind: staging.appIdKind,
      isPlaceholderAppId: staging.isPlaceholderAppId,
      compileType: staging.compileType,
      libVersion: staging.libVersion,
    },
    devices,
    packageIdentity: {
      sourcePackageDir: preflight.sourcePackageDir,
      stagedDir,
      sourcePackageFingerprint: preflight.packageFingerprint,
      stagedPackageFingerprint: staging.stagedPackageFingerprint,
      wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
      pckSha256: preflight.hashes.pckSha256,
      mainPackageMB: staging.mainPackageMB,
      godotSubpackageMB: staging.godotSubpackageMB,
      assetsSubpackageMB: staging.assetsSubpackageMB,
      totalPackageMB: staging.totalPackageMB,
      budgetsPassed: staging.budgets.allPassed,
      allowedConfigDiffs: staging.allowedConfigDiffs,
      postOpenAudit,
      postCloseAppIdScrubbed,
      postCloseScrubDetail,
      closeQuiescence: closeQuiescence ? {
        autoPort: closeQuiescence.autoPort,
        portClosed: closeQuiescence.portClosed,
        portClosedAfterMs: closeQuiescence.portClosedAfterMs,
        settleMs: closeQuiescence.settleMs,
        serviceResponsiveAfterClose: closeQuiescence.serviceResponsiveAfterClose,
        totalIdleWaitMs: closeQuiescence.totalIdleWaitMs,
      } : null,
    },
    stages,
    blockingReasons,
    cliLogs,
    markerTaxonomy: {
      realMiniGameHostMarkers: REAL_MINIGAME_HOST_MARKERS,
      chromeSimulationOnlyMarkers: CHROME_SIMULATION_ONLY_MARKERS,
    },
    nextCommands: {
      preflightOnly: `node stage0/minigame/wechat-devtools-workflow.cjs preflight ${targetFlags}`,
      launchWithAppId: `$env:GODOTCSX_WECHAT_APP_ID="<your-minigame-appid>"; node stage0/minigame/wechat-devtools-workflow.cjs launch ${targetFlags} --output-dir <isolated-dir> --close-after`,
      verifyImportedIdeLog: `node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight "${preflightDisplay}" --log <captured-ide-log.json> --target wechat-devtools --output <ide-verified.json>`,
      verifyAndroidLog: `node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight "${preflightDisplay}" --log <captured-android-log.json> --target android-device --output <android-verified.json>`,
      verifyIosHighPerfOnLog: `node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight "${preflightDisplay}" --log <captured-ios-on-log.json> --target ios-high-perf-on --output <ios-on-verified.json>`,
      verifyIosHighPerfOffLog: `node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight "${preflightDisplay}" --log <captured-ios-off-log.json> --target ios-high-perf-off --output <ios-off-verified.json>`,
    },
  };

  writeJson(path.join(outputDir, 'devtools-probe.json'), record);
  return record;
}

function buildDeviceCaptureTemplate(preflight, target) {
  return {
    schema: 1,
    targetEnvironment: target,
    runId: `${target}-capture-replace-me`,
    capturedAt: '<ISO-8601 timestamp after package generatedAt>',
    sourcePackageFingerprint: preflight.packageFingerprint,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant: preflight.variant,
    moduleProfile: preflight.moduleProfile,
    devtoolsVersion: target === 'wechat-devtools' ? '<e.g. 2.02.2612010>' : null,
    deviceInfo: target === 'wechat-devtools' ? null : {
      os: '<Android / iOS>',
      osVersion: '<e.g. Android 14 / iOS 18.2>',
      model: '<device model>',
      wechatVersion: '<e.g. 8.0.x>',
      iosHighPerformanceMode: target === 'ios-high-perf-on' ? true : target === 'ios-high-perf-off' ? false : null,
    },
    baseLibVersion: '<WeChat MiniGame base library version, e.g. 3.x.x>',
    coldStartMs: null,
    firstFrameMs: null,
    platformMemoryMB: null,
    platformMemoryNotes: 'Fill MB value if exposed by WeChat performance panel/profiler; otherwise leave null and note unavailable.',
    audioEvidence: {
      driver: '<observed GODOTCSX_AUDIO_DRIVER name, e.g. Dummy>',
      godotMixerStatus: 'unavailable_dummy_driver',
      playbackStatus: 'not_verified',
      playbackVerified: false,
      hostAudioBackend: 'wx.createInnerAudioContext',
      hostAudioAssetPath: preflight.audioAsset?.path || 'assets/stage1-test-cue.wav',
      hostAudioStatus: 'not_recorded',
      requireHostAudioChain: true,
      requireLifecycleTransitions: false,
      notes: 'Dummy driver NEVER proves Godot mixer audio works. Set hostAudioStatus=passed ONLY with real C#-triggered GODOTCSX_CSHARP_AUDIO -> GODOTCSX_HOST_AUDIO + onPlay callbacks in the same session log.',
    },
    audibleConfirmation: {
      heardAudio: false,
      operatorConfirmed: false,
      confirmedAt: '<ISO-8601 timestamp when a human operator heard the test cue>',
      cueDescription: '<e.g. two-beep 440Hz->660Hz non-music PCM cue heard clearly from device speaker>',
      notes: 'ONLY a human operator can confirm heardAudio=true + operatorConfirmed=true; automated/event-injection/Worker callbacks NEVER prove audible sound.',
    },
    humanOnlyConfirmationItems: HUMAN_ONLY_CONFIRMATION_ITEMS,
    touchEvidence: {
      status: 'not_recorded',
      source: 'manual-touch',
      eventCount: 0,
      requireChain: true,
      requireAllPhases: true,
      notes: 'Set status=passed with source=manual-touch|automation|event-injection ONLY with matching GODOTCSX_HOST_TOUCH -> GODOTCSX_GODOT_INPUT -> GODOTCSX_CSHARP_TOUCH -> GODOTCSX_HUD_TOUCH_FEEDBACK lines in the same session log.',
    },
    lifecycleEvidence: {
      status: 'not_recorded',
      source: 'manual-lifecycle',
      minCycles: 3,
      hideObserved: false,
      showObserved: false,
      continuedRunningAfterResume: false,
      crashedAfterResume: false,
      requireChain: true,
      requireHoldTouchCancelOnHide: true,
      requirePostResumeTouch: true,
      notes: 'Set status=passed only after observing real hide -> focus_out -> show -> focus_in -> same-instance GODOTCSX_CSHARP_POST_RESUME_FRAME -> post-resume tap without error.',
    },
    startupEvidence: {
      requireTimeline: true,
      coldOrWarm: '<cold|warm>',
      notes: 'Preserve GODOTCSX_STARTUP_TIMELINE JSON line emitted on the single monotonic host clock.',
    },
    lines: [
      '<Paste raw console lines captured from WeChat DevTools Console / vConsole here. Do NOT paste Chrome worker simulation logs.>',
    ],
  };
}

function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (!command || opts.help) {
    console.log([
      'Usage: node stage0/minigame/wechat-devtools-workflow.cjs <command> [options]',
      '',
      'Commands:',
      '  preflight        Read-only verification of archived package, hashes, PCK scenes/scripts, and MB budgets',
      '  stage            Run preflight and create an isolated DevTools project copy (optional AppID injection)',
      '  launch           Run preflight, stage isolated copy, probe local WeChat DevTools CLI (no upload/publish)',
      '  verify-log          Strictly verify an imported WeChat DevTools or real-device runtime log',
      '  import-evidence     Zero-edit import + strict verification of raw console .txt/.log or .json capture',
      '  summarize-evidence  Aggregate verified multi-environment captures (rejects mixed packages/sessions/devices)',
      '  device-template     Generate a package-bound real-device/IDE log capture template JSON',
      '',
      'Options:',
      '  --acceptance <path>    Acceptance JSON path (default STAGE1-010 implementation-02 acceptance.json)',
      '  --case <name>          Case name in acceptance JSON (default baseline-aot-strip)',
      '  --package-dir <path>   Explicit mini-game package directory (overrides --acceptance)',
      '  --run-dir <path>       Explicit run directory (when using --package-dir)',
      '  --output-dir <path>    Isolated output directory for stage/launch',
      '  --output <path>        Output JSON file path',
      '  --cli-path <path>      Explicit path to WeChat DevTools cli.bat or executable',
      '  --appid <id>           Inject AppID into isolated staged copy ONLY (priority 1; never printed)',
      '  --appid-config <path>  Optional public project.config.json to read ONLY appid (priority 3; never reads private configs)',
      '  --preflight <path>     Existing preflight.json for verify-log / device-template',
      '  --log <path>           Captured IDE or device runtime log file (.json or .txt) for verify-log',
      '  --target <env>         wechat-devtools | android-device | ios-high-perf-on | ios-high-perf-off',
      '  --try-auto             Also probe `cli auto` after `cli open`',
      '  --close-after          Close the staged project via `cli close` after probe',
    ].join('\n'));
    return;
  }

  if (command === 'preflight') {
    assertOutputDoesNotCollideWithInputs(opts.output, [
      { label: '--preflight', path: opts.preflightPath },
      { label: '--acceptance', path: opts.acceptance },
    ]);
    const report = resolvePreflight(opts);
    if (opts.output) writeJson(path.resolve(opts.output), report);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'stage') {
    const preflight = resolvePreflight(opts);
    const outDir = path.resolve(opts.outputDir || path.join(REPO_ROOT, '.generated-checks/work-orders/stage1/stage1-012/local-stage'));
    const resolvedAppId = resolveRequestedAppId({
      explicitAppId: opts.appId,
      envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
      appIdConfigPath: opts.appIdConfig,
    });
    const stageId = crypto.randomUUID().slice(0, 8);
    const staged = stageIsolatedDevToolsProject({
      preflight,
      stagedDir: path.join(outDir, `staged-project-${stageId}`),
      requestedAppId: resolvedAppId.appId,
      appIdSource: resolvedAppId.source,
      alignCompileType: true,
    });
    writeJson(path.join(outDir, 'preflight.json'), preflight);
    writeJson(path.join(outDir, 'staging.json'), staged);
    console.log(JSON.stringify(staged, null, 2));
    return;
  }

  if (command === 'launch') {
    const record = runLaunch(opts);
    if (opts.output) writeJson(path.resolve(opts.output), record);
    console.log(JSON.stringify(record, null, 2));
    return;
  }

  if (command === 'verify-log') {
    if (!opts.logPath) throw new Error('verify-log requires --log <file>');
    assertOutputDoesNotCollideWithInputs(opts.output, [
      { label: '--log', path: opts.logPath },
      { label: '--preflight', path: opts.preflightPath },
    ]);
    const preflight = resolvePreflight(opts);
    const rawText = fs.readFileSync(path.resolve(opts.logPath), 'utf8').replace(/^\uFEFF/, '');
    const verified = verifyWeChatRuntimeLog({
      logInput: rawText,
      preflight,
      targetEnvironment: opts.target,
    });
    if (opts.output) writeJson(path.resolve(opts.output), verified);
    console.log(JSON.stringify(verified, null, 2));
    return;
  }

  if (command === 'import-evidence') {
    if (!opts.logPath) throw new Error('import-evidence requires --raw <file> (or --log <file>)');
    const preflight = resolvePreflight(opts);
    const result = importRawWeChatEvidence({
      preflight,
      preflightPath: opts.preflightPath,
      rawFilePath: opts.logPath,
      targetEnvironment: opts.target,
      metaSidecarPath: opts.metaPath,
      outputPath: opts.output,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'summarize-evidence') {
    assertOutputDoesNotCollideWithInputs(opts.output, [
      { label: '--preflight', path: opts.preflightPath },
      ...opts.inputs.map((p, idx) => ({ label: `--inputs[${idx}]`, path: p })),
    ]);
    const preflight = resolvePreflight(opts);
    const loaded = opts.inputs.map(p => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8').replace(/^\uFEFF/, '')));
    const summary = summarizeImportedEvidence({ preflight, verifiedInputs: loaded });
    if (opts.output) writeJson(path.resolve(opts.output), summary);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === 'device-template') {
    assertOutputDoesNotCollideWithInputs(opts.output, [{ label: '--preflight', path: opts.preflightPath }]);
    const preflight = resolvePreflight(opts);
    const template = buildDeviceCaptureTemplate(preflight, opts.target);
    if (opts.output) writeJson(path.resolve(opts.output), template);
    console.log(JSON.stringify(template, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  main();
}

module.exports = { runLaunch, buildDeviceCaptureTemplate };
