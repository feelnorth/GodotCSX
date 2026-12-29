'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  REPO_ROOT,
  buildDiagnosticGameJsWrapper,
  decodeAcceptancePanelChunkedText,
  redactSensitiveText,
  preflightMiniGamePackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  closeDevToolsProjectAndWaitIdle,
  classifyDevToolsCaptureOutcome,
} = require('./wechat-devtools-lib.cjs');
const { stageAcceptancePanelCopy } = require('./generate-wechat-preview-qr.cjs');
const { extractDevToolsSoakEvents } = require('./soak-capture-parser.cjs');

function readOsClipboardText() {
  if (process.platform === 'win32') {
    for (const exe of ['pwsh', 'powershell']) {
      const r = spawnSync(exe, ['-NoProfile', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      if (!r.error && r.status === 0 && typeof r.stdout === 'string') {
        return r.stdout;
      }
    }
  }
  return null;
}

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
    acceptancePanelWalkthrough: false,
    requireStage1015: false,
    sceneSoak: false,
    soakRounds: 10,
    soakMinSeconds: 0,
    soakWarmupRounds: 1,
    soakPostTouch: true,
    soakPostGc: true,
    batchId: null,
    evidenceRunId: null,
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
    else if (a === '--acceptance-panel-walkthrough') opts.acceptancePanelWalkthrough = true;
    else if (a === '--require-stage1-015') opts.requireStage1015 = true;
    else if (a === '--require-stage2-001') opts.requireStage2001 = true;
    else if (a === '--commercial') opts.commercial = true;
    else if (a === '--wait-marker') opts.waitMarker = argv[++i];
    else if (a === '--auto-play-rounds') opts.autoPlayRounds = Number(argv[++i]);
    else if (a === '--auto-play-pause-cycle') opts.autoPlayPauseCycle = true;
    else if (a === '--auto-play-reset-save') opts.autoPlayResetSave = true;
    else if (a === '--scene-soak') opts.sceneSoak = true;
    else if (a === '--soak-rounds') opts.soakRounds = Number(argv[++i]);
    else if (a === '--soak-min-seconds') opts.soakMinSeconds = Number(argv[++i]);
    else if (a === '--soak-warmup-rounds') opts.soakWarmupRounds = Number(argv[++i]);
    else if (a === '--no-soak-post-touch') opts.soakPostTouch = false;
    else if (a === '--no-soak-post-gc') opts.soakPostGc = false;
    else if (a === '--batch-id') opts.batchId = argv[++i];
    else if (a === '--evidence-run-id') opts.evidenceRunId = argv[++i];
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

  try { toolInfo = await sendRpc('Tool.getInfo', {}, 2500); } catch (e) { toolInfo = { error: e.message }; }
  // MiniGame mode in WeChat DevTools frequently does not implement App.enableLog RPC; use a short
  // timeout so we never stall 5+ seconds before polling the session diagnostic file.
  try { enableLogResult = await sendRpc('App.enableLog', {}, 1000); } catch (e) { enableLogResult = { error: e.message, miniGameOptional: true }; }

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

  const devtools = detectWeChatDevTools(opts.cliPath);
  const stagedDir = path.join(outputDir, `staged-${runId}`);
  let staging;
  let uniqueFileName;
  let diagnosticWrapperOptions = null;
  let hookInfo = null;

  if (opts.acceptancePanelWalkthrough) {
    uniqueFileName = `godotcsx-stage1-013-panel-${runId}.txt`;
    const stagedPanel = stageAcceptancePanelCopy({
      preflight,
      stagedDir,
      requestedAppId: resolvedAppId.appId,
      appIdSource: resolvedAppId.source,
      sessionId: runId,
      simWalkthrough: true,
      exportFileName: uniqueFileName,
      mirrorFileName: uniqueFileName,
      devtoolsVersion: devtools.version || null,
    });
    staging = stagedPanel.staging;
  } else {
    staging = stageIsolatedDevToolsProject({
      preflight,
      stagedDir,
      requestedAppId: resolvedAppId.appId,
      appIdSource: resolvedAppId.source,
      alignCompileType: true,
      disableUrlCheck: needTempDisableUrlCheck,
    });

    uniqueFileName = opts.sceneSoak ? `godotcsx-stage1-016-soak-${runId}.json` : `godotcsx-stage1-012-${runId}.json`;
    const effectiveWrapperVersion = opts.sceneSoak ? 7 : (opts.dataPatchUrl ? Math.max(6, opts.wrapperVersion) : opts.wrapperVersion);
    diagnosticWrapperOptions = {
      wrapperVersion: effectiveWrapperVersion,
      flushMode: opts.flushMode,
      startupMode: opts.startupMode,
      interactiveProbe: opts.interactiveProbe,
      audioProbe: opts.audioProbe,
      probeCycles: opts.probeCycles,
      sceneSoak: opts.sceneSoak,
      soakRounds: opts.soakRounds,
      soakMinSeconds: opts.soakMinSeconds,
      soakWarmupRounds: opts.soakWarmupRounds,
      soakPostTouch: opts.soakPostTouch,
      soakPostGc: opts.soakPostGc,
      extraArgs: [
        ...(opts.autoPlayRounds > 0 ? [`--auto-play-rounds=${Math.floor(opts.autoPlayRounds)}`] : []),
        ...(opts.autoPlayPauseCycle ? ['--auto-play-pause-cycle=1'] : []),
        ...(opts.autoPlayResetSave ? ['--auto-play-reset-save=1'] : []),
      ],
      dataPatchConfig: opts.dataPatchUrl ? {
        manifestUrl: opts.dataPatchUrl,
        publicKeyBase64: opts.dataPatchPubkey || null,
        timeoutMs: opts.dataPatchTimeoutMs,
        storageNamespace: opts.dataPatchNamespace || runId,
        requireLoopbackUrl: true,
      } : null,
    };
    hookInfo = injectDiagnosticLogHook(stagedDir, uniqueFileName, runId, diagnosticWrapperOptions);
  }

  const sessionT0 = Date.now();
  let wsHandle = null;
  let autoPort = 39700 + Math.floor(Math.random() * 200);
  let autoProbe = null;
  let diagData = null;
  let diagRawText = null;
  let panelStatusObj = null;
  let panelTransferInfo = null;
  let panelConsoleLines = null;
  let vconsoleExport = null;
  let vconsoleExportPath = null;
  let clipboardRoundTrip = null;
  let diagFileRedactedPath = null;
  let payloadChecks = [];
  let allNonEntryFilesIdentical = false;
  let entryWrapperVerified = false;
  let postCloseAppIdScrubbed = false;
  let postCloseScrubDetail = null;
  let closeQuiescence = null;
  let captureTimedOut = false;
  let wsConnectDurationMs = 0;
  let pollDurationMs = 0;

  try {
    if (!devtools.cliAvailable) throw new Error('WeChat DevTools cli.bat not found.');

    autoProbe = runDevToolsCli(
      devtools.cliPath,
      ['auto', '--project', stagedDir, '--auto-port', String(autoPort), '--trust-project'],
      { timeoutMs: 45000, secrets }
    );
    fs.writeFileSync(path.join(outputDir, `${runId}-cli-auto.redacted.log`), `${autoProbe.output}\n`, 'utf8');

    if (autoProbe.exitCode === 0 && !autoProbe.cliError.hasError) {
      const tWs = Date.now();
      wsHandle = await connectAutomatorWebSocket(autoPort, opts.timeoutMs, secrets);
      wsConnectDurationMs = Date.now() - tWs;
    }

    // Poll the unique diagnostic USER_DATA_PATH file until we see completion markers, fatal errors, or timeout.
    const tPoll = Date.now();
    const pollDeadline = tPoll + opts.timeoutMs;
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
          const rawText = fs.readFileSync(foundPath, 'utf8');
          let parsed = null;
          let sessionMatches = false;
          if (opts.acceptancePanelWalkthrough) {
            if (rawText.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK')) {
              const decoded = decodeAcceptancePanelChunkedText(rawText);
              parsed = decoded.envelope;
              panelTransferInfo = decoded.transferInfo;
              sessionMatches = Boolean(parsed && parsed.kind === 'manual-acceptance-panel-export' && Array.isArray(parsed.records));
              const statusPath = `${foundPath}.status.json`;
              if (fs.existsSync(statusPath)) {
                try { panelStatusObj = JSON.parse(fs.readFileSync(statusPath, 'utf8')); } catch {}
              }
              const consolePath = `${foundPath}.console.json`;
              if (fs.existsSync(consolePath)) {
                try {
                  const consoleObj = JSON.parse(fs.readFileSync(consolePath, 'utf8'));
                  if (consoleObj && Array.isArray(consoleObj.lines)) {
                    panelConsoleLines = consoleObj.lines.map(String);
                  }
                } catch {}
              }
            }
          } else {
            parsed = JSON.parse(rawText);
            if (parsed && parsed.format === 'append-ndjson' && parsed.ndjsonFileName) {
              const ndjsonFilePath = path.join(path.dirname(foundPath), parsed.ndjsonFileName);
              const parsedRecords = [];
              if (fs.existsSync(ndjsonFilePath)) {
                const ndRaw = fs.readFileSync(ndjsonFilePath, 'utf8');
                for (const line of ndRaw.split(/\r?\n/)) {
                  const trimmed = line.trim();
                  if (!trimmed) continue;
                  try { parsedRecords.push(JSON.parse(trimmed)); } catch {}
                }
              }
              parsed.records = parsedRecords;
            }
            sessionMatches = Boolean(parsed && parsed.session === runId);
          }
          if (sessionMatches) {
            diagData = parsed;
            diagRawText = rawText;
            const texts = (parsed.records || []).map(r => String(r.text || ''));
            const hasFatal = texts.some(t => /GODOTCSX_\S*=FAIL|GODOTCSX_MINIGAME=FAIL|TypeError:|ReferenceError:|RuntimeError:|CompileError|LinkError|Uncaught/i.test(t))
              || (parsed.records || []).some(r => r.level === 'wx.onError' || r.level === 'wx.onUnhandledRejection');
            const hasQueueFree = texts.some(t => t.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'));
            const hasFirstFrame = texts.some(t => t.includes('GODOTCSX_FIRST_FRAME=PASS'));
            const hasTimeline = texts.some(t => t.includes('GODOTCSX_STARTUP_TIMELINE='));
            const hasMemSample = texts.some(t => t.includes('GODOTCSX_MEMORY_SAMPLE='));
            const hasProbeDone = !opts.interactiveProbe || texts.some(t => t.includes('GODOTCSX_EVENT_INJECTION_PROBE=PASS'));
            const hasAudioProbeDone = !opts.audioProbe || texts.some(t => t.includes('GODOTCSX_AUDIO_PROBE=PASS'));
            const hasStage1015Done = !opts.requireStage1015 || (
              texts.some(t => t.includes('GODOTCSX_STAGE1_015_SUITE=PASS'))
              && texts.some(t => t.includes('GODOTCSX_HOST_ASYNC_VERIFY='))
              && texts.some(t => t.includes('GODOTCSX_ALLOCATION_CALIBRATION='))
            );
            const hasStage2001Done = !opts.requireStage2001 || (
              texts.some(t => t.includes('GODOTCSX_STAGE2_001_EXPORT=PASS'))
              && texts.some(t => t.includes('GODOTCSX_STAGE2_001_SUITE=PASS'))
            );
            const hasConsoleExportMarker = Boolean(
              Array.isArray(panelConsoleLines)
              && panelConsoleLines.some(l => l.includes('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS'))
            );
            const hasPanelExportDone = !opts.acceptancePanelWalkthrough
              || Boolean(
                panelStatusObj
                && (panelStatusObj.status === 'console_export_ok' || panelStatusObj.status === 'clipboard_ok' || panelStatusObj.status === 'keyboard_fallback_ok')
                && panelTransferInfo
                && hasConsoleExportMarker
                && parsed.audibleConfirmation?.operatorConfirmed
              );
            if (hasFatal) {
              observedFatalDuringPoll = true;
              if (!firstFatalAt) firstFatalAt = Date.now();
            }
            if (hasMemSample) periodicSampleObservedAtPoll = true;
            const soakCoreReady = opts.sceneSoak
              && hasFirstFrame
              && texts.some(t => t.includes('GODOTCSX_SOAK_BASELINE='))
              && texts.some(t => t.includes('GODOTCSX_SOAK_FINAL='))
              && texts.some(t => t.includes('GODOTCSX_SCENE_SOAK_SUMMARY='))
              && texts.some(t => t.includes('GODOTCSX_CHECK_SCENE_SOAK=PASS'))
              && (!opts.soakPostTouch || texts.some(t => t.includes('GODOTCSX_SOAK_POST_TOUCH=PASS')))
              && (!opts.soakPostGc || texts.some(t => t.includes('GODOTCSX_SOAK_POST_GC=')));
            const commercialCoreReady = opts.commercial
              && hasFirstFrame
              && texts.some(t => t.includes('GODOTCSX_COMMERCIAL_MODE=PASS'))
              && texts.some(t => t.includes('GODOTCSX_GODOT_HOST_BOOT=PASS'))
              && (!opts.waitMarker || texts.some(t => t.includes(opts.waitMarker)));
            if (commercialCoreReady || soakCoreReady || (!opts.sceneSoak && !opts.commercial && hasQueueFree && hasFirstFrame && hasTimeline && hasProbeDone && hasAudioProbeDone && hasStage1015Done && hasStage2001Done && hasPanelExportDone)) {
              coreMilestonesComplete = true;
              if (!allCoreSeenAt) allCoreSeenAt = Date.now();
              if (opts.acceptancePanelWalkthrough && !vconsoleExport && Array.isArray(panelConsoleLines)) {
                const summaryLine = panelConsoleLines.find(l => l.includes('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS')) || '';
                const partsMatch = summaryLine.match(/\bparts=(\d+)/);
                const shaMatch = summaryLine.match(/\bsha256=([0-9a-f]{64})/i);
                const declaredParts = partsMatch ? Number(partsMatch[1]) : null;
                const declaredSha = shaMatch ? shaMatch[1].toLowerCase() : null;
                const chunkLines = panelConsoleLines.filter(l => l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK '));
                const chunkLengths = chunkLines.map(l => l.length);
                const maxLineChars = chunkLengths.length > 0 ? Math.max(...chunkLengths) : 0;
                const allSingleLine = chunkLines.every(l => !/[\r\n]/.test(l));
                const allWithin2000Chars = chunkLines.every(l => l.length <= 2000);
                const leakedIntoRecords = texts.some(
                  t => t.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK') || t.includes('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=')
                );
                const zeroLeakIntoPanelRecords = !leakedIntoRecords;
                const countMatches = declaredParts !== null && chunkLines.length === declaredParts && chunkLines.length > 0;
                const shaMatches = Boolean(declaredSha && declaredSha === panelTransferInfo.fullSha256);
                const vconsoleText = `${panelConsoleLines.map(line => `[log] ${line}`).join('\r\n')}\r\n`;
                const scrubbedVc = redactSensitiveText(vconsoleText, secrets);
                if (scrubbedVc !== vconsoleText) {
                  throw new Error('Captured vConsole export lines contained an unredacted secret.');
                }
                vconsoleExportPath = path.join(outputDir, `${runId}-vconsole-export.log`);
                fs.writeFileSync(vconsoleExportPath, vconsoleText, 'utf8');
                const vconsolePassed = countMatches && shaMatches && allSingleLine && allWithin2000Chars && zeroLeakIntoPanelRecords;
                vconsoleExport = {
                  status: vconsolePassed ? 'passed' : 'failed',
                  enableDebug: panelStatusObj.enableDebug ?? null,
                  parts: chunkLines.length,
                  declaredParts,
                  maxLineChars,
                  chunkLengths,
                  allSingleLine,
                  allWithin2000Chars,
                  zeroLeakIntoPanelRecords,
                  fullSha256: declaredSha,
                  totalConsoleLines: panelConsoleLines.length,
                  vconsoleFilePath: vconsoleExportPath,
                  summaryLine,
                };
              }
              if (opts.acceptancePanelWalkthrough && !clipboardRoundTrip) {
                if (panelStatusObj.status === 'console_export_ok') {
                  clipboardRoundTrip = {
                    status: 'skipped_vconsole_primary',
                    verified: false,
                    keyboardFallbackVerified: false,
                    vconsolePrimaryVerified: Boolean(vconsoleExport && vconsoleExport.status === 'passed'),
                    totalChunks: panelStatusObj.consoleParts ?? panelTransferInfo.totalChunks,
                    chunkChars: panelStatusObj.consoleChunkChars || (vconsoleExport ? vconsoleExport.chunkLengths : null),
                    maxChunkChars: panelStatusObj.consoleMaxLineChars ?? (vconsoleExport ? vconsoleExport.maxLineChars : null),
                    fullSha256: panelTransferInfo.fullSha256,
                    compressedMB: Number((panelTransferInfo.compressedBytes / 1048576).toFixed(3)),
                    uncompressedMB: Number((panelTransferInfo.uncompressedBytes / 1048576).toFixed(3)),
                  };
                } else if (panelStatusObj.status === 'clipboard_ok') {
                  // R1 #5: Read the ACTUAL OS clipboard written by wx.setClipboardData in WeChat DevTools!
                  await new Promise(r => setTimeout(r, 300));
                  const clipText = readOsClipboardText();
                  if (clipText && clipText.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK')) {
                    try {
                      const clipDecoded = decodeAcceptancePanelChunkedText(clipText);
                      if (clipDecoded.transferInfo.fullSha256 === panelTransferInfo.fullSha256) {
                        clipboardRoundTrip = {
                          status: 'passed',
                          verified: true,
                          keyboardFallbackVerified: false,
                          rawText: clipText,
                          totalChunks: clipDecoded.transferInfo.totalChunks,
                          chunkChars: panelStatusObj.chunkChars || [clipDecoded.transferInfo.maxChunkChars],
                          maxChunkChars: clipDecoded.transferInfo.maxChunkChars,
                          fullSha256: clipDecoded.transferInfo.fullSha256,
                          compressedMB: Number((clipDecoded.transferInfo.compressedBytes / 1048576).toFixed(3)),
                          uncompressedMB: Number((clipDecoded.transferInfo.uncompressedBytes / 1048576).toFixed(3)),
                        };
                      }
                    } catch (clipErr) {
                      clipboardRoundTrip = { status: 'failed', verified: false, error: clipErr && clipErr.message ? clipErr.message : String(clipErr) };
                    }
                  } else {
                    clipboardRoundTrip = { status: 'failed', verified: false, error: 'OS clipboard did not contain expected GODOTCSX_ACCEPTANCE_CHUNK block' };
                  }
                } else if (panelStatusObj.status === 'keyboard_fallback_ok') {
                  // Honest capture when AppID lacks MP privacy declaration for setClipboardData (errno 1026) and showKeyboard fallback succeeded!
                  clipboardRoundTrip = {
                    status: panelStatusObj.clipboardErrno === 1026 ? 'blocked_mp_privacy_1026' : 'clipboard_blocked_keyboard_fallback',
                    verified: false,
                    keyboardFallbackVerified: true,
                    clipboardErrno: panelStatusObj.clipboardErrno ?? null,
                    clipboardError: panelStatusObj.clipboardError ?? null,
                    totalChunks: panelTransferInfo.totalChunks,
                    chunkChars: panelStatusObj.chunkChars || [panelTransferInfo.maxChunkChars],
                    maxChunkChars: panelTransferInfo.maxChunkChars,
                    fullSha256: panelTransferInfo.fullSha256,
                    compressedMB: Number((panelTransferInfo.compressedBytes / 1048576).toFixed(3)),
                    uncompressedMB: Number((panelTransferInfo.uncompressedBytes / 1048576).toFixed(3)),
                  };
                }
              }
            }
            if (firstFatalAt && Date.now() - firstFatalAt >= 3000) break;
            // Wait up to 4.5s after core milestones for at least one periodic GODOTCSX_MEMORY_SAMPLE, or finish promptly once seen.
            if (allCoreSeenAt && (opts.sceneSoak || (hasMemSample && Date.now() - allCoreSeenAt >= 1000) || (opts.acceptancePanelWalkthrough && clipboardRoundTrip && Date.now() - allCoreSeenAt >= 800) || Date.now() - allCoreSeenAt >= 4500)) break;
          }
        } catch {}
      }
      await new Promise(r => setTimeout(r, 500));
    }
    if (!coreMilestonesComplete && !observedFatalDuringPoll && Date.now() >= pollDeadline) {
      captureTimedOut = true;
    }
    pollDurationMs = Date.now() - tPoll;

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
    entryWrapperVerified = opts.acceptancePanelWalkthrough
      ? currentStagedGameJs.includes('installAndroidAcceptancePanel')
      : (currentStagedGameJs === hookInfo.wrapped && currentStagedGameJs.endsWith(hookInfo.originalGameJs));
  } finally {
    if (wsHandle) wsHandle.close();
    if (!opts.keepOpen) {
      if (devtools.cliAvailable) {
        try {
          closeQuiescence = await closeDevToolsProjectAndWaitIdle({
            cliPath: devtools.cliPath,
            stagedDir,
            autoPort,
            settleMs: 3500,
            portWaitTimeoutMs: 15000,
            secrets,
          });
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
  const hasAllRequiredLines = opts.commercial
    ? (
        redactedRecords.some(r => r.text.includes('GODOTCSX_FIRST_FRAME=PASS'))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_COMMERCIAL_MODE=PASS'))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_GODOT_HOST_BOOT=PASS'))
        && (!opts.waitMarker || redactedRecords.some(r => r.text.includes(opts.waitMarker)))
      )
    : opts.sceneSoak
    ? (
        redactedRecords.some(r => r.text.includes('GODOTCSX_FIRST_FRAME=PASS'))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_SOAK_BASELINE='))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_SOAK_FINAL='))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_SCENE_SOAK_SUMMARY='))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_CHECK_SCENE_SOAK=PASS'))
        && (!opts.soakPostTouch || redactedRecords.some(r => r.text.includes('GODOTCSX_SOAK_POST_TOUCH=PASS')))
        && (!opts.soakPostGc || redactedRecords.some(r => r.text.includes('GODOTCSX_SOAK_POST_GC=')))
      )
    : (
        redactedRecords.some(r => r.text.includes('GODOTCSX_FIRST_FRAME=PASS'))
        && redactedRecords.some(r => r.text.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'))
        && Boolean(parsedStartupTimeline)
        && (!opts.interactiveProbe || redactedRecords.some(r => r.text.includes('GODOTCSX_EVENT_INJECTION_PROBE=PASS')))
        && (!opts.audioProbe || redactedRecords.some(r => r.text.includes('GODOTCSX_AUDIO_PROBE=PASS')))
        && (!opts.requireStage2001 || (
          redactedRecords.some(r => r.text.includes('GODOTCSX_STAGE2_001_EXPORT=PASS'))
          && redactedRecords.some(r => r.text.includes('GODOTCSX_STAGE2_001_SUITE=PASS'))
        ))
        && (!opts.acceptancePanelWalkthrough || Boolean(
          panelStatusObj
          && panelTransferInfo
          && vconsoleExport
          && vconsoleExport.status === 'passed'
          && clipboardRoundTrip
          && (clipboardRoundTrip.vconsolePrimaryVerified || clipboardRoundTrip.verified || clipboardRoundTrip.keyboardFallbackVerified)
        ))
      );
  const boundedCaptureInfo = (diagData && diagData.format === 'append-ndjson') ? {
    format: diagData.format,
    appendMethod: diagData.appendMethod || null,
    writtenCount: Number(diagData.writtenCount || 0),
    parsedCount: redactedRecords.length,
    pendingCount: Number(diagData.pendingCount || 0),
    flushCount: Number(diagData.flushCount || 0),
    flushErrorCount: Number(diagData.flushErrorCount || 0),
    droppedCount: Number(diagData.droppedCount || 0),
    maxPendingBatchSize: Number(diagData.maxPendingBatchSize || 0),
    lastFlushError: diagData.lastFlushError || null,
    integrityOk: Number(diagData.flushErrorCount || 0) === 0
      && Number(diagData.droppedCount || 0) === 0
      && Number(diagData.writtenCount || 0) === redactedRecords.length,
  } : null;
  const hasFatalRecord = redactedRecords.some(r =>
    r.level === 'wx.onError' || r.level === 'wx.onUnhandledRejection' || r.level === 'error'
    || /GODOTCSX_\S*=FAIL|GODOTCSX_MINIGAME=FAIL|TypeError:|ReferenceError:|RuntimeError:|CompileError|LinkError|Uncaught/i.test(r.text)
  ) || Boolean(boundedCaptureInfo && !boundedCaptureInfo.integrityOk);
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
    failureCategory: null,
    failureReason: null,
    retryable: false,
    periodicMemorySampleCount,
    periodicMemorySamplingObserved: periodicMemorySampleCount > 0,
    note: opts.interactiveProbe
      ? 'Captured from an isolated diagnostic copy of the verified acceptance package where ONLY game.js wraps console/wx.onError/wx.onUnhandledRejection AND explicitly tagged event-injection callbacks (source=event-injection; NOT manual-touch or real device hide/show). All runtime JS, game.json, WASM, and PCK files are verified byte-identical to acceptance-package.'
      : 'Captured from an isolated copy of the verified acceptance package where ONLY game.js wraps console/wx.onError/wx.onUnhandledRejection to persist logs into a unique USER_DATA_PATH session file. All runtime JS, game.json, WASM, and PCK files are verified byte-identical to acceptance-package.',
    targetEnvironment: 'wechat-devtools',
    runId,
    capturedAt: new Date().toISOString(),
    sourcePackageFingerprint: preflight.packageFingerprint,
    sourceRuntimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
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
    boundedCapture: boundedCaptureInfo,
    captureOverhead: (diagData && diagData.captureOverhead) || null,
    startupTimeline: parsedStartupTimeline,
    postCloseAppIdScrubbed,
    postCloseUrlCheckRestored: Boolean(postCloseScrubDetail && postCloseScrubDetail.urlCheck === (staging.originalUrlCheck !== false)),
    urlCheckTemporarilyDisabled: Boolean(staging.urlCheckTemporarilyDisabled),
    closeQuiescence: closeQuiescence ? {
      autoPort: closeQuiescence.autoPort,
      portClosed: closeQuiescence.portClosed,
      portClosedAfterMs: closeQuiescence.portClosedAfterMs,
      settleMs: closeQuiescence.settleMs,
      serviceResponsiveAfterClose: closeQuiescence.serviceResponsiveAfterClose,
      totalIdleWaitMs: closeQuiescence.totalIdleWaitMs,
    } : null,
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
      cliAutoDurationMs: autoProbe ? autoProbe.durationMs : null,
      wsConnectDurationMs,
      pollDurationMs,
      closeAndIdleMs: closeQuiescence ? closeQuiescence.totalIdleWaitMs : null,
      totalSessionDurationMs: Date.now() - sessionT0,
    },
    autoPort,
    cliAutoExitCode: autoProbe ? autoProbe.exitCode : null,
    cliAutoTimedOut: Boolean(autoProbe && autoProbe.timedOut),
    cliAutoError: autoProbe ? autoProbe.cliError : null,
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

  const classification = classifyDevToolsCaptureOutcome(result);
  result.failureCategory = classification.failureCategory;
  result.failureReason = classification.reason;
  result.retryable = classification.retryable;

  let panelExportPath = null;
  let clipboardRoundTripPath = null;
  if (opts.acceptancePanelWalkthrough && diagData && diagData.kind === 'manual-acceptance-panel-export' && diagRawText) {
    // Save the raw panel export verbatim (asserting no unredacted secret ever leaked into it!).
    const scrubbedRaw = redactSensitiveText(diagRawText, secrets);
    if (scrubbedRaw !== diagRawText) {
      throw new Error('Acceptance panel export contained an unredacted secret before export redaction.');
    }
    panelExportPath = path.join(outputDir, `${runId}-panel-export.redacted.txt`);
    fs.writeFileSync(panelExportPath, diagRawText, 'utf8');
    if (clipboardRoundTrip && clipboardRoundTrip.verified && clipboardRoundTrip.rawText) {
      const scrubbedClip = redactSensitiveText(clipboardRoundTrip.rawText, secrets);
      if (scrubbedClip !== clipboardRoundTrip.rawText) {
        throw new Error('Clipboard round-trip text contained an unredacted secret.');
      }
      clipboardRoundTripPath = path.join(outputDir, `${runId}-clipboard-roundtrip.txt`);
      fs.writeFileSync(clipboardRoundTripPath, clipboardRoundTrip.rawText, 'utf8');
    }
  }

  if (vconsoleExport) {
    result.vconsoleExport = vconsoleExport;
  }
  if (clipboardRoundTrip) {
    result.clipboardRoundTrip = {
      status: clipboardRoundTrip.status || (clipboardRoundTrip.verified ? 'passed' : 'failed'),
      verified: Boolean(clipboardRoundTrip.verified),
      keyboardFallbackVerified: Boolean(clipboardRoundTrip.keyboardFallbackVerified),
      vconsolePrimaryVerified: Boolean(clipboardRoundTrip.vconsolePrimaryVerified),
      clipboardErrno: clipboardRoundTrip.clipboardErrno ?? null,
      clipboardError: clipboardRoundTrip.clipboardError ?? null,
      error: clipboardRoundTrip.error || null,
      clipboardFilePath: clipboardRoundTripPath,
      totalChunks: clipboardRoundTrip.totalChunks ?? null,
      chunkChars: clipboardRoundTrip.chunkChars ?? null,
      maxChunkChars: clipboardRoundTrip.maxChunkChars ?? null,
      fullSha256: clipboardRoundTrip.fullSha256 ?? null,
      compressedMB: clipboardRoundTrip.compressedMB ?? null,
      uncompressedMB: clipboardRoundTrip.uncompressedMB ?? null,
    };
  }
  if (panelStatusObj) {
    result.panelExportStatus = panelStatusObj;
  }

  const outPath = path.join(outputDir, `${runId}-capture.redacted.json`);
  const captureJsonText = `${JSON.stringify(result, null, 2)}\n`;
  fs.writeFileSync(outPath, captureJsonText, 'utf8');
  const captureFileSha256 = crypto.createHash('sha256').update(captureJsonText, 'utf8').digest('hex');

  let soakNdjsonPath = null;
  let soakSummaryPath = null;
  if (opts.sceneSoak) {
    const cryptoMod = crypto;
    const soakEvidenceRunId = opts.evidenceRunId || `ide-soak-${runId}`;
    const soakBatchId = opts.batchId || opts.label || `wechat-devtools/${runId}`;
    soakNdjsonPath = path.join(outputDir, `${runId}-soak-rounds.ndjson`);
    soakSummaryPath = path.join(outputDir, `${runId}-soak-summary.json`);

    const buildIdentity = {
      packageFingerprint: String(preflight.packageFingerprint).toLowerCase(),
      runtimePayloadFingerprint: preflight.runtimePayloadFingerprint ? String(preflight.runtimePayloadFingerprint).toLowerCase() : null,
      wasmSha256: String(preflight.hashes.wasmDecompressedSha256).toLowerCase(),
      pckSha256: String(preflight.hashes.pckSha256).toLowerCase(),
    };

    const extracted = extractDevToolsSoakEvents(redactedRecords, { strict: false });
    const soakConfig = extracted.singletons.soakConfig;
    const soakBaseline = extracted.singletons.soakBaseline;
    const soakFinal = extracted.singletons.soakFinal;
    const soakSummary = extracted.singletons.soakSummary;
    const soakPostGc = extracted.singletons.soakPostGc;
    const derivedEntries = extracted.events.map(ev => ({
      captureRecordIndex: ev.captureRecordIndex,
      type: ev.type,
      t: ev.t,
      tMono: ev.tMono,
      raw: ev.raw,
      payload: ev.payload,
      jsHeap: {
        available: false,
        usedBytes: null,
        usedMB: null,
        reason: 'WeChat DevTools MiniGame runtime does not expose V8 performance.memory in game.js',
      },
    }));

    const hostBootId = soakConfig?.host_boot_id || soakBaseline?.host_boot_id || soakFinal?.host_boot_id || null;
    const headerRec = {
      seq: 0,
      evidenceRunId: soakEvidenceRunId,
      type: 'GODOTCSX_SOAK_RUN_HEADER',
      wallIso: result.capturedAt,
      payload: {
        schema: 3,
        evidenceRunId: soakEvidenceRunId,
        batchId: soakBatchId,
        environment: 'wechat-devtools',
        hostBootId,
        captureRunId: runId,
        captureFileName: path.basename(outPath),
        captureFileSha256,
        startedAt: result.capturedAt,
        buildIdentity,
        targetRounds: opts.soakRounds,
        minSeconds: opts.soakMinSeconds,
      },
    };
    const allBoundRecords = [
      headerRec,
      ...derivedEntries.map((entry, idx) => ({
        seq: idx + 1,
        evidenceRunId: soakEvidenceRunId,
        ...entry,
      })),
    ];
    const ndjsonText = allBoundRecords.map(r => `${JSON.stringify(r)}\n`).join('');
    fs.writeFileSync(soakNdjsonPath, ndjsonText, 'utf8');
    const ndjsonSha256 = cryptoMod.createHash('sha256').update(ndjsonText, 'utf8').digest('hex');

    const soakSummaryDoc = {
      schema: 3,
      environment: 'wechat-devtools',
      unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      capturedAt: result.capturedAt,
      captureRunId: runId,
      captureFileName: path.basename(outPath),
      captureFileSha256,
      wallDurationSec: Number(((result.timing.totalSessionDurationMs || 0) / 1000).toFixed(3)),
      requested: {
        rounds: opts.soakRounds,
        minSeconds: opts.soakMinSeconds,
        warmupRounds: opts.soakWarmupRounds,
        postTouch: opts.soakPostTouch,
        postGc: opts.soakPostGc,
      },
      packageVerification: {
        packageFingerprint: buildIdentity.packageFingerprint,
        runtimePayloadFingerprint: buildIdentity.runtimePayloadFingerprint,
        wasmDecompressedSha256: buildIdentity.wasmSha256,
        pckSha256: buildIdentity.pckSha256,
        allNonEntryFilesIdentical: Boolean(result.payloadIntegrity?.allNonEntryFilesIdentical),
        entryWrapperVerified: Boolean(result.payloadIntegrity?.entryWrapperVerified),
      },
      evidenceBinding: {
        schema: 3,
        evidenceRunId: soakEvidenceRunId,
        batchId: soakBatchId,
        environment: 'wechat-devtools',
        hostBootId,
        captureRunId: runId,
        captureFileName: path.basename(outPath),
        captureFileSha256,
        buildIdentity,
        ndjsonFileName: path.basename(soakNdjsonPath),
        ndjsonLineCount: allBoundRecords.length,
        ndjsonByteLength: Buffer.byteLength(ndjsonText, 'utf8'),
        ndjsonSha256,
        canonicalRecordsSha256: ndjsonSha256,
        recordSequenceStart: 0,
        recordSequenceEnd: allBoundRecords.length - 1,
      },
      soakConfig,
      soakBaseline,
      soakFinal,
      soakSummary,
      soakPostGc,
      fatalEvents: extracted.fatalRecords,
      failedRequests: [],
      parseErrors: extracted.parseErrors,
      passed: result.completionStatus === 'complete' && !result.failureCategory && extracted.fatalRecords.length === 0 && extracted.parseErrors.length === 0,
    };
    fs.writeFileSync(soakSummaryPath, `${JSON.stringify(soakSummaryDoc, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({
    runId,
    outPath,
    soakNdjsonPath,
    soakSummaryPath,
    vconsoleExportPath,
    vconsoleExport: result.vconsoleExport || null,
    panelExportPath: vconsoleExportPath || clipboardRoundTripPath || panelExportPath,
    panelFileExportPath: panelExportPath,
    clipboardRoundTripPath,
    clipboardRoundTrip: result.clipboardRoundTrip || null,
    completionStatus: result.completionStatus,
    failureCategory: result.failureCategory,
    failureReason: result.failureReason,
    retryable: result.retryable,
    totalSessionDurationMs: result.timing.totalSessionDurationMs,
    closeAndIdleMs: result.timing.closeAndIdleMs,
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
