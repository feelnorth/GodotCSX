'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  REPO_ROOT,
  buildDiagnosticGameJsWrapper,
  redactSensitiveText,
  preflightMiniGamePackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
} = require('./wechat-devtools-lib.cjs');

function parseArgs(argv) {
  const opts = {
    packageDir: null,
    runDir: null,
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
    appId: null,
    appIdConfig: null,
    cliPath: null,
    outputDir: null,
    timeoutMs: 35000,
    keepOpen: false,
    flushMode: 'coalesced',
    startupMode: 'sequential',
    wrapperVersion: 5,
    interactiveProbe: false,
    audioProbe: false,
    probeCycles: 3,
    dataPatchUrl: null,
    dataPatchPubkey: null,
    dataPatchTimeoutMs: 3000,
    dataPatchNamespace: null,
    disableUrlCheck: false,
    label: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--package-dir') opts.packageDir = argv[++i];
    else if (a === '--run-dir') opts.runDir = argv[++i];
    else if (a === '--variant') opts.variant = argv[++i];
    else if (a === '--module-profile') opts.moduleProfile = argv[++i];
    else if (a === '--appid') opts.appId = argv[++i];
    else if (a === '--appid-config') opts.appIdConfig = argv[++i];
    else if (a === '--cli-path') opts.cliPath = argv[++i];
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--keep-open') opts.keepOpen = true;
    else if (a === '--flush-mode') opts.flushMode = argv[++i];
    else if (a === '--startup-mode') opts.startupMode = argv[++i];
    else if (a === '--wrapper-version') opts.wrapperVersion = Number(argv[++i]);
    else if (a === '--interactive-probe') opts.interactiveProbe = true;
    else if (a === '--audio-probe') opts.audioProbe = true;
    else if (a === '--probe-cycles') opts.probeCycles = Number(argv[++i]);
    else if (a === '--data-patch-url') opts.dataPatchUrl = argv[++i];
    else if (a === '--data-patch-pubkey') opts.dataPatchPubkey = argv[++i];
    else if (a === '--data-patch-timeout-ms') opts.dataPatchTimeoutMs = Number(argv[++i]);
    else if (a === '--data-patch-namespace') opts.dataPatchNamespace = argv[++i];
    else if (a === '--disable-url-check') opts.disableUrlCheck = true;
    else if (a === '--label') opts.label = argv[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function injectDiagnosticLogHook(stagedDir, uniqueFileName, sessionToken, wrapperOptions) {
  const gameJsPath = path.join(stagedDir, 'game.js');
  const originalGameJs = fs.readFileSync(gameJsPath, 'utf8');
  const wrapped = buildDiagnosticGameJsWrapper(originalGameJs, uniqueFileName, sessionToken, wrapperOptions);
  fs.writeFileSync(gameJsPath, wrapped, 'utf8');
  return { originalGameJs, wrapped };
}

function findUniqueDiagnosticFile(appId, uniqueFileName) {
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
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3 || /WeappSimulator|WeappFileSystem|usr|^[a-zA-Z0-9_-]+$/.test(entry.name) || entry.name === appId) {
          walk(full, depth + 1);
        }
      } else if (entry.name === uniqueFileName && full.includes(appId)) {
        found.push(full);
      }
    }
  }
  for (const r of roots) walk(r, 0);
  if (!found.length) return null;
  found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return found[0];
}

async function connectAutomatorWebSocket(autoPort, timeoutMs, secrets) {
  const wsEvents = [];
  let toolInfo = null;
  let enableLogResult = null;
  let connected = false;
  let connectError = null;
  let ws = null;
  const pending = new Map();
  let nextId = 1;

  const deadline = Date.now() + Math.min(12000, timeoutMs);
  while (Date.now() < deadline && !connected) {
    try {
      ws = new WebSocket(`ws://127.0.0.1:${autoPort}`);
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('ws open timeout')), 2000);
        ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
        ws.addEventListener('error', err => { clearTimeout(t); reject(err); }, { once: true });
      });
      connected = true;
    } catch (err) {
      connectError = err.message || String(err);
      await new Promise(r => setTimeout(r, 500));
    }
  }
  if (!connected || !ws) {
    return { connected: false, connectError, toolInfo, enableLogResult, wsEvents, close: () => {} };
  }

  ws.addEventListener('message', event => {
    try {
      const msg = JSON.parse(String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        wsEvents.push({
          method: msg.method,
          params: JSON.parse(redactSensitiveText(JSON.stringify(msg.params || {}), secrets)),
          receivedAt: new Date().toISOString(),
        });
      }
    } catch {}
  });

  function sendRpc(method, params = {}, rpcTimeout = 5000) {
    const id = `rpc-${nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} timed out`));
      }, rpcTimeout);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  try { toolInfo = await sendRpc('Tool.getInfo', {}, 5000); } catch (e) { toolInfo = { error: e.message }; }
  try { enableLogResult = await sendRpc('App.enableLog', {}, 5000); } catch (e) { enableLogResult = { error: e.message }; }

  return {
    connected: true,
    connectError: null,
    toolInfo,
    enableLogResult,
    wsEvents,
    close: () => { try { ws.close(); } catch {} },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.packageDir || !opts.outputDir) {
    throw new Error('Usage: node capture-devtools-diagnostic.cjs --package-dir <pkg> --output-dir <dir> [--run-dir <run>] [--appid-config <cfg>] [--cli-path <cli>] [--timeout-ms 35000]');
  }
  const runId = `diag-${crypto.randomUUID().slice(0, 8)}`;
  const outputDir = path.resolve(opts.outputDir);
  fs.mkdirSync(outputDir, { recursive: true });

  const preflight = preflightMiniGamePackage({
    sourcePackageDir: opts.packageDir,
    runDir: opts.runDir,
    expectedVariant: opts.variant,
    expectedModuleProfile: opts.moduleProfile,
  });
  const resolvedAppId = resolveRequestedAppId({
    explicitAppId: opts.appId,
    envAppId: process.env.GODOTCSX_WECHAT_APP_ID,
    appIdConfigPath: opts.appIdConfig,
  });
  if (!resolvedAppId.appId) {
    throw new Error('Diagnostic runtime capture requires a valid MiniGame AppID via --appid, GODOTCSX_WECHAT_APP_ID, or --appid-config.');
  }
  const secrets = [resolvedAppId.appId, process.env.WECHAT_DEVTOOLS_CLI_TOKEN].filter(Boolean);

  if (opts.dataPatchUrl && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(String(opts.dataPatchUrl).trim())) {
    throw new Error(`Refusing non-loopback --data-patch-url: ${opts.dataPatchUrl}. Local verification MUST use 127.0.0.1 or localhost.`);
  }
  const needTempDisableUrlCheck = Boolean(opts.dataPatchUrl || opts.disableUrlCheck);

  const stagedDir = path.join(outputDir, `staged-${runId}`);
  const staging = stageIsolatedDevToolsProject({
    preflight,
    stagedDir,
    requestedAppId: resolvedAppId.appId,
    appIdSource: resolvedAppId.source,
    alignCompileType: true,
    disableUrlCheck: needTempDisableUrlCheck,
  });

  const uniqueFileName = `godotcsx-stage1-012-${runId}.json`;
  const effectiveWrapperVersion = opts.dataPatchUrl ? Math.max(6, opts.wrapperVersion) : opts.wrapperVersion;
  const diagnosticWrapperOptions = {
    wrapperVersion: effectiveWrapperVersion,
    flushMode: opts.flushMode,
    startupMode: opts.startupMode,
    interactiveProbe: opts.interactiveProbe,
    audioProbe: opts.audioProbe,
    probeCycles: opts.probeCycles,
    dataPatchConfig: opts.dataPatchUrl ? {
      manifestUrl: opts.dataPatchUrl,
      publicKeyBase64: opts.dataPatchPubkey || null,
      timeoutMs: opts.dataPatchTimeoutMs,
      storageNamespace: opts.dataPatchNamespace || runId,
      requireLoopbackUrl: true,
    } : null,
  };
  const hookInfo = injectDiagnosticLogHook(stagedDir, uniqueFileName, runId, diagnosticWrapperOptions);

  const devtools = detectWeChatDevTools(opts.cliPath);
  let wsHandle = null;
  let autoPort = 39700 + Math.floor(Math.random() * 200);
  let autoProbe = null;
  let diagData = null;
  let diagFileRedactedPath = null;
  let payloadChecks = [];
  let allNonEntryFilesIdentical = false;
  let entryWrapperVerified = false;
  let postCloseAppIdScrubbed = false;
  let postCloseScrubDetail = null;
  let captureTimedOut = false;

  try {
    if (!devtools.cliAvailable) throw new Error('WeChat DevTools cli.bat not found.');

    autoProbe = runDevToolsCli(
      devtools.cliPath,
      ['auto', '--project', stagedDir, '--auto-port', String(autoPort), '--trust-project'],
      { timeoutMs: 45000, secrets }
    );
    fs.writeFileSync(path.join(outputDir, `${runId}-cli-auto.redacted.log`), `${autoProbe.output}\n`, 'utf8');

    if (autoProbe.exitCode === 0 && !autoProbe.cliError.hasError) {
      wsHandle = await connectAutomatorWebSocket(autoPort, opts.timeoutMs, secrets);
    }

    // Poll the unique diagnostic USER_DATA_PATH file until we see completion markers, fatal errors, or timeout.
    const pollDeadline = Date.now() + opts.timeoutMs;
    let firstFatalAt = null;
    let allCoreSeenAt = null;
    let coreMilestonesComplete = false;
    let periodicSampleObservedAtPoll = false;
    let observedFatalDuringPoll = false;
    while (Date.now() < pollDeadline) {
      const foundPath = findUniqueDiagnosticFile(resolvedAppId.appId, uniqueFileName);
      if (foundPath) {
        diagFileRedactedPath = redactSensitiveText(foundPath, secrets);
        try {
          const parsed = JSON.parse(fs.readFileSync(foundPath, 'utf8'));
          if (parsed && parsed.session === runId) {
            diagData = parsed;
            const texts = (parsed.records || []).map(r => String(r.text || ''));
            const hasFatal = texts.some(t => /GODOTCSX_\S*=FAIL|GODOTCSX_MINIGAME=FAIL|TypeError:|ReferenceError:|RuntimeError:|CompileError|LinkError|Uncaught/i.test(t))
              || (parsed.records || []).some(r => r.level === 'wx.onError' || r.level === 'wx.onUnhandledRejection');
            const hasQueueFree = texts.some(t => t.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'));
            const hasFirstFrame = texts.some(t => t.includes('GODOTCSX_FIRST_FRAME=PASS'));
            const hasTimeline = texts.some(t => t.includes('GODOTCSX_STARTUP_TIMELINE='));
            const hasMemSample = texts.some(t => t.includes('GODOTCSX_MEMORY_SAMPLE='));
            const hasProbeDone = !opts.interactiveProbe || texts.some(t => t.includes('GODOTCSX_EVENT_INJECTION_PROBE=PASS'));
            const hasAudioProbeDone = !opts.audioProbe || texts.some(t => t.includes('GODOTCSX_AUDIO_PROBE=PASS'));
            if (hasFatal) {
              observedFatalDuringPoll = true;
              if (!firstFatalAt) firstFatalAt = Date.now();
            }
            if (hasMemSample) periodicSampleObservedAtPoll = true;
            if (hasQueueFree && hasFirstFrame && hasTimeline && hasProbeDone && hasAudioProbeDone) {
              coreMilestonesComplete = true;
              if (!allCoreSeenAt) allCoreSeenAt = Date.now();
            }
            if (firstFatalAt && Date.now() - firstFatalAt >= 3000) break;
            // Wait up to 4.5s after core milestones for at least one periodic GODOTCSX_MEMORY_SAMPLE, or finish promptly once seen.
            if (allCoreSeenAt && ((hasMemSample && Date.now() - allCoreSeenAt >= 1000) || Date.now() - allCoreSeenAt >= 4500)) break;
          }
        } catch {}
      }
      await new Promise(r => setTimeout(r, 500));
    }
    if (!coreMilestonesComplete && !observedFatalDuringPoll && Date.now() >= pollDeadline) {
      captureTimedOut = true;
    }

    payloadChecks = [];
    for (const fileEntry of preflight.files) {
      if (fileEntry.path === 'game.js' || fileEntry.path === 'project.config.json') continue;
      const stagedFilePath = path.join(stagedDir, ...fileEntry.path.split('/'));
      const actualSha = fs.existsSync(stagedFilePath)
        ? crypto.createHash('sha256').update(fs.readFileSync(stagedFilePath)).digest('hex')
        : null;
      payloadChecks.push({
        path: fileEntry.path,
        expectedSha256: fileEntry.sha256,
        actualSha256: actualSha,
        identical: actualSha === fileEntry.sha256,
      });
    }
    allNonEntryFilesIdentical = payloadChecks.every(item => item.identical);
    const currentStagedGameJs = fs.readFileSync(path.join(stagedDir, 'game.js'), 'utf8');
    entryWrapperVerified = currentStagedGameJs === hookInfo.wrapped && currentStagedGameJs.endsWith(hookInfo.originalGameJs);
  } finally {
    if (wsHandle) wsHandle.close();
    if (!opts.keepOpen) {
      if (devtools.cliAvailable) {
        try {
          runDevToolsCli(devtools.cliPath, ['close', '--project', stagedDir], { timeoutMs: 15000, secrets });
        } catch {}
      }
      postCloseScrubDetail = scrubStagedAppId(stagedDir, {
        restoreUrlCheck: true,
        targetUrlCheck: staging.originalUrlCheck !== false,
      });
      postCloseAppIdScrubbed = Boolean(postCloseScrubDetail && postCloseScrubDetail.cleaned);
    }
  }

  const redactedRecords = ((diagData && diagData.records) || []).map(r => ({
    level: r.level,
    text: redactSensitiveText(r.text, secrets),
    t: r.t,
    tMono: typeof r.tMono === 'number' ? r.tMono : null,
  }));
  const hookReadyRec = redactedRecords.find(r => r.text.includes('GODOTCSX_DIAG_HOOK_READY'));
  const firstFrameRec = redactedRecords.find(r => r.text.includes('GODOTCSX_FIRST_FRAME=PASS'));
  const queueFreeRec = redactedRecords.find(r => r.text.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'));
  const timelineRec = redactedRecords.find(r => r.text.includes('GODOTCSX_STARTUP_TIMELINE='));
  const parsedStartupTimeline = timelineRec
    ? (() => { try { return JSON.parse(timelineRec.text.slice(timelineRec.text.indexOf('GODOTCSX_STARTUP_TIMELINE=') + 'GODOTCSX_STARTUP_TIMELINE='.length)); } catch { return null; } })()
    : null;
  const firstFrameElapsedMs = (hookReadyRec && firstFrameRec && typeof hookReadyRec.tMono === 'number' && typeof firstFrameRec.tMono === 'number')
    ? Number((firstFrameRec.tMono - hookReadyRec.tMono).toFixed(3))
    : ((hookReadyRec && firstFrameRec && typeof hookReadyRec.t === 'number' && typeof firstFrameRec.t === 'number')
      ? (firstFrameRec.t - hookReadyRec.t)
      : null);
  const fullSmokeElapsedMs = (hookReadyRec && queueFreeRec && typeof hookReadyRec.tMono === 'number' && typeof queueFreeRec.tMono === 'number')
    ? Number((queueFreeRec.tMono - hookReadyRec.tMono).toFixed(3))
    : ((hookReadyRec && queueFreeRec && typeof hookReadyRec.t === 'number' && typeof queueFreeRec.t === 'number')
      ? (queueFreeRec.t - hookReadyRec.t)
      : null);
  const wsLines = ((wsHandle && wsHandle.wsEvents) || []).map(ev => {
    if (ev.method === 'App.logAdded') {
      const args = Array.isArray(ev.params?.args) ? ev.params.args.map(a => a?.value ?? a?.description ?? JSON.stringify(a)).join(' ') : JSON.stringify(ev.params);
      return `[ws:${ev.params?.type || 'log'}] ${args}`;
    }
    return `[ws:${ev.method}] ${JSON.stringify(ev.params)}`;
  });

  const periodicMemorySampleCount = redactedRecords.filter(r => r.text.includes('GODOTCSX_MEMORY_SAMPLE=')).length;
  const hasAllRequiredLines = redactedRecords.some(r => r.text.includes('GODOTCSX_FIRST_FRAME=PASS'))
    && redactedRecords.some(r => r.text.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'))
    && Boolean(parsedStartupTimeline)
    && (!opts.interactiveProbe || redactedRecords.some(r => r.text.includes('GODOTCSX_EVENT_INJECTION_PROBE=PASS')))
    && (!opts.audioProbe || redactedRecords.some(r => r.text.includes('GODOTCSX_AUDIO_PROBE=PASS')));
  const hasFatalRecord = redactedRecords.some(r =>
    r.level === 'wx.onError' || r.level === 'wx.onUnhandledRejection' || r.level === 'error'
    || /GODOTCSX_\S*=FAIL|GODOTCSX_MINIGAME=FAIL|TypeError:|ReferenceError:|RuntimeError:|CompileError|LinkError|Uncaught/i.test(r.text)
  );
  const completionStatus = hasFatalRecord
    ? 'failed_fatal'
    : (hasAllRequiredLines
      ? 'complete'
      : (captureTimedOut ? 'timed_out' : 'incomplete'));

  const result = {
    schema: 2,
    kind: opts.interactiveProbe ? 'diagnostic-copy-event-injection-probe' : 'diagnostic-copy-console-mirror',
    label: opts.label || null,
    completionStatus,
    timedOut: Boolean(captureTimedOut),
    periodicMemorySampleCount,
    periodicMemorySamplingObserved: periodicMemorySampleCount > 0,
    note: opts.interactiveProbe
      ? 'Captured from an isolated diagnostic copy of the verified acceptance package where ONLY game.js wraps console/wx.onError/wx.onUnhandledRejection AND explicitly tagged event-injection callbacks (source=event-injection; NOT manual-touch or real device hide/show). All runtime JS, game.json, WASM, and PCK files are verified byte-identical to acceptance-package.'
      : 'Captured from an isolated copy of the verified acceptance package where ONLY game.js wraps console/wx.onError/wx.onUnhandledRejection to persist logs into a unique USER_DATA_PATH session file. All runtime JS, game.json, WASM, and PCK files are verified byte-identical to acceptance-package.',
    targetEnvironment: 'wechat-devtools',
    runId,
    capturedAt: new Date().toISOString(),
    sourcePackageFingerprint: preflight.packageFingerprint,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant: preflight.variant,
    moduleProfile: preflight.moduleProfile,
    devtoolsVersion: (wsHandle && wsHandle.toolInfo && wsHandle.toolInfo.version) || devtools.version,
    devtoolsExecutableVersion: devtools.version,
    baseLibVersion: (diagData && diagData.libVersion) || (wsHandle && wsHandle.toolInfo && wsHandle.toolInfo.SDKVersion) || null,
    platform: (diagData && diagData.platform) || null,
    stagedDir,
    uniqueFileName,
    diagnosticWrapperOptions,
    captureOverhead: (diagData && diagData.captureOverhead) || null,
    startupTimeline: parsedStartupTimeline,
    postCloseAppIdScrubbed,
    postCloseUrlCheckRestored: Boolean(postCloseScrubDetail && postCloseScrubDetail.urlCheck === (staging.originalUrlCheck !== false)),
    urlCheckTemporarilyDisabled: Boolean(staging.urlCheckTemporarilyDisabled),
    payloadIntegrity: {
      allNonEntryFilesIdentical,
      entryWrapperVerified,
      checkedFileCount: payloadChecks.length,
      mutatedFiles: [
        opts.interactiveProbe
          ? 'game.js (diagnostic console mirror + labeled event-injection probe wrapper)'
          : (opts.dataPatchUrl
            ? 'game.js (diagnostic console mirror + loopback data-patch diagnostic wrapper)'
            : 'game.js (read-only console/wx.onError mirror hook)'),
        staging.urlCheckTemporarilyDisabled
          ? 'project.config.json (appid + compileType=game + temporary urlCheck=false, both scrubbed/restored to touristappid & urlCheck=true after close)'
          : 'project.config.json (appid + compileType=game, scrubbed to touristappid after close)',
      ],
    },
    timing: {
      firstFrameElapsedMs,
      fullSmokeElapsedMs,
      hostFirstFrameMs: parsedStartupTimeline?.milestonesMs?.firstFrameMs ?? null,
      hostQueueFreeMs: parsedStartupTimeline?.milestonesMs?.queueFreeMs ?? null,
    },
    autoPort,
    cliAutoExitCode: autoProbe.exitCode,
    cliAutoError: autoProbe.cliError,
    automatorConnected: Boolean(wsHandle && wsHandle.connected),
    automatorToolInfo: wsHandle ? wsHandle.toolInfo : null,
    automatorEnableLog: wsHandle ? wsHandle.enableLogResult : null,
    automatorEventCount: wsLines.length,
    diagnosticFileFound: Boolean(diagData),
    diagnosticFileRedactedPath: diagFileRedactedPath,
    recordCount: redactedRecords.length,
    records: redactedRecords,
    lines: redactedRecords.map(r => r.text),
    automatorLines: wsLines,
  };

  const outPath = path.join(outputDir, `${runId}-capture.redacted.json`);
  fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    runId,
    outPath,
    automatorConnected: result.automatorConnected,
    baseLibVersion: result.baseLibVersion,
    diagnosticFileFound: result.diagnosticFileFound,
    recordCount: result.recordCount,
    automatorEventCount: result.automatorEventCount,
    sampleLines: result.lines.slice(0, 30),
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
