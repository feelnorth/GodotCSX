'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { packPckV3 } = require('./pck-tools.cjs');
const { getRequiredStage1Markers } = require('./verify-minigame-smoke.cjs');
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');
const {
  REPO_ROOT,
  REAL_MINIGAME_HOST_MARKERS,
  preflightMiniGamePackage,
  redactSensitiveText,
  decodeAcceptancePanelChunkedText,
  verifyTouchSceneChain,
  verifyBackgroundResumeChain,
  isTcpPortListening,
  waitForTcpPortClosed,
  classifyDevToolsCaptureOutcome,
  runWithSingleEnvironmentTimeoutRetry,
} = require('../../minigame/wechat-devtools-lib.cjs');
const {
  importRawWeChatEvidence,
  summarizeImportedEvidence,
} = require('../../minigame/import-wechat-evidence.cjs');
const {
  verifyManifestMetadataAndSignature,
  verifyDataPatchBundle,
  runTweetNaclSelfTest,
  DataPatchManager,
} = require('../../minigame/data-patch-runtime.js');
const {
  generateEphemeralEd25519KeyPair,
  buildDataPatch,
} = require('../../minigame/build-data-patch.cjs');
const {
  MAX_CONSOLE_CHUNK_CHARS,
  MAX_FALLBACK_COPY_CHUNK_CHARS,
  MAX_CHUNK_CHARS,
  DEBUG_REQUIRED_BANNER,
  CANCEL_HINT_TEXT,
  AUDIBLE_REQUIRED_MODAL_CONTENT,
  redactExportText,
  detectEnableDebug,
  collectAllowedDeviceMetadata,
  createCalibratedMonotonicClock,
  encodeAcceptanceExportChunks,
  createAcceptanceChecklistState,
  installAndroidAcceptancePanel,
} = require('../../minigame/android-acceptance-panel.js');
const {
  buildAcceptancePanelEntryWrapper,
  generateWeChatPreviewQr,
} = require('../../minigame/generate-wechat-preview-qr.cjs');
const { Stage0MiniGameHost } = require('../../minigame/runtime.js');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const makeTempDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const SAMPLE_AOT_MODULES = [
  'mono_aot_module_GodotCSX_Stage0_Managed_info',
  'mono_aot_module_System_Console_info',
  'mono_aot_module_System_Private_CoreLib_info',
  'mono_aot_module_System_Runtime_InteropServices_JavaScript_info',
  'mono_aot_module_System_Runtime_InteropServices_info',
  'mono_aot_module_System_Runtime_info',
  'mono_aot_module_System_Threading_info',
  'mono_aot_module_aot_instances_info',
];

function createFixturePackage(pkgOptions = {}) {
  const runDir = makeTempDir('godotcsx-013-pkg-');
  const webDir = path.join(runDir, 'web');
  const pkgDir = path.join(runDir, 'pkg');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const wasmBr = zlib.brotliCompressSync(wasm);
  const pck = packPckV3({
    'project.godot': Buffer.from('config_version=5\n'),
    'managed/GodotCSX.Stage0.Managed.dll': Buffer.from('MZ-stripped'),
    'managed/GodotCSX.Stage0.Managed.runtimeconfig.json': Buffer.from('{}'),
    'editor_scene.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_1"]',
      'script_path = "res://managed/GameStateNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_2"]',
      'script_path = "res://managed/HudPanelNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_3"]',
      'script_path = "res://managed/MyCSharpNode.cs"',
      'ScoreLimit = 2048',
      'Title = "HUD-计分板-🏆"',
    ].join('\n')),
    'scenes/collectible_item.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]',
      'script_path = "res://managed/CollectibleNode.cs"',
    ].join('\n')),
    'data/stage1-config.json': Buffer.from(JSON.stringify({ schema: 1, configVersion: 1, bannerLabel: 'base-v1', bonusMultiplier: 1 })),
  });
  const runtimeRaw = 'var Godot=function(){return{};};if(typeof exports==="object"&&typeof module==="object")module.exports=Godot;';
  const wrapped = `${runtimeRaw}\nwindow.Engine={};`;
  fs.writeFileSync(path.join(webDir, 'godot.wasm'), wasm);
  fs.writeFileSync(path.join(webDir, 'godot.wasm.br'), wasmBr);
  fs.writeFileSync(path.join(webDir, 'godot.pck'), pck);
  fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), runtimeRaw);
  fs.writeFileSync(path.join(webDir, 'godot.js'), wrapped);

  const buildManifest = {
    createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    outputRoot: runDir,
    route: 'net10',
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
    miniGameHost: true,
    hotReloadIncluded: false,
    exceptionMode: 'js',
    aotModules: SAMPLE_AOT_MODULES,
  };
  const buildManifestPath = path.join(runDir, 'build-manifest.json');
  fs.writeFileSync(buildManifestPath, JSON.stringify(buildManifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(runDir, 'template-hashes.json'), JSON.stringify([
    { path: path.join(webDir, 'godot.js'), sha256: sha256(Buffer.from(wrapped, 'utf8')).toUpperCase() },
    { path: path.join(webDir, 'godot.wasm'), sha256: sha256(wasm).toUpperCase() },
    { path: path.join(webDir, 'godot.runtime.js'), sha256: sha256(Buffer.from(runtimeRaw, 'utf8')).toUpperCase() },
  ], null, 2), 'utf8');

  const manifest = buildWeChatMiniGamePackage(webDir, pkgDir, { aotStrip: true, buildManifestPath, ...pkgOptions });
  const preflight = preflightMiniGamePackage({ sourcePackageDir: pkgDir, runDir, expectedVariant: 'aot-strip', expectedModuleProfile: 'slim-2d' });
  return { runDir, webDir, pkgDir, manifest, preflight };
}

function createMemFs({ withReaddir = true, failRmrfForVersion = null } = {}) {
  const files = new Map();
  const dirs = new Set();
  const api = {
    files,
    dirs,
    mkdirp(p) { dirs.add(p); },
    exists(p) { return files.has(p) || dirs.has(p); },
    readText(p) {
      if (!files.has(p)) throw new Error(`ENOENT ${p}`);
      return Buffer.from(files.get(p)).toString('utf8');
    },
    readBytes(p) {
      if (!files.has(p)) throw new Error(`ENOENT ${p}`);
      return new Uint8Array(files.get(p));
    },
    writeText(p, s) { files.set(p, new Uint8Array(Buffer.from(String(s), 'utf8'))); },
    writeBytes(p, b) { files.set(p, new Uint8Array(b)); },
    rename(a, b) { files.set(b, files.get(a)); files.delete(a); },
    rmrf(p) {
      if (failRmrfForVersion !== null && p.endsWith(`/v${failRmrfForVersion}`)) {
        throw new Error(`EPERM: failed to delete old version v${failRmrfForVersion}`);
      }
      for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k);
      for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d);
    },
  };
  if (withReaddir) {
    api.readdir = dirPath => {
      const prefix = `${dirPath.replace(/\/+$/, '')}/`;
      const names = new Set();
      for (const k of [...files.keys(), ...dirs]) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length);
          const first = rest.split('/')[0];
          if (first) names.add(first);
        }
      }
      return [...names];
    };
  }
  return api;
}

function makeMockHttp(bundle) {
  return ({ url, responseType }) => Promise.resolve(
    url.endsWith('.json')
      ? JSON.stringify(bundle.manifest)
      : (responseType === 'arraybuffer'
        ? bundle.packBuffer.buffer.slice(bundle.packBuffer.byteOffset, bundle.packBuffer.byteOffset + bundle.packBuffer.byteLength)
        : bundle.packBuffer)
  );
}

function buildManualPanelFullLines(preflight, { sessionId = `sess-${crypto.randomBytes(6).toString('hex')}`, platform = 'android', sdkVersion = '3.18.1', bootedAt = null } = {}) {
  const effectiveBootedAt = bootedAt || new Date(((preflight && preflight.packageGeneratedAt && Number.isFinite(Date.parse(preflight.packageGeneratedAt))) ? Date.parse(preflight.packageGeneratedAt) : Date.now()) + 5_000).toISOString();
  const lines = [
    `GODOTCSX_ACCEPTANCE_PANEL_READY session=${sessionId} mode=manual-panel platform=${platform}`,
    `GODOTCSX_AUDIO_CAPABILITIES=${JSON.stringify({
      schema: 1,
      beforeAdaptation: { hasAudioContext: true, hasWebkitAudioContext: false, hasAudioWorkletNode: false, hasWxCreateInnerAudioContext: true, hasWxCreateWebAudioContext: true, hasWxOnAudioInterruptionBegin: true, hasWxOnAudioInterruptionEnd: true, hasWxSetInnerAudioOption: true },
      afterAdaptation: { hasAudioContext: false, hasWebkitAudioContext: false, hasAudioWorkletNode: false },
      partialAudioContextHidden: true,
      godotExpectedDriver: 'Dummy',
      godotMixerAvailableOnWeChat: false,
      hostAudioBackend: 'wx.createInnerAudioContext',
      hostAudioAssetPath: 'assets/stage1-test-cue.wav',
      userGestureRequired: true,
    })}`,
    `GODOTCSX_PACKAGE_IDENTITY=${JSON.stringify({
      schema: 1,
      sessionId,
      runtimePayloadFingerprint: preflight.runtimePayloadFingerprint,
      wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
      pckSha256: preflight.hashes.pckSha256,
      audioAssetSha256: preflight.audioAsset?.present ? preflight.audioAsset.sha256 : null,
      variant: preflight.variant,
      moduleProfile: preflight.moduleProfile,
      platform,
      sdkVersion,
      bootedAt: effectiveBootedAt,
    })}`,
    ...REAL_MINIGAME_HOST_MARKERS,
    'GODOTCSX_AUDIO_DRIVER=name=Dummy playback_verified=false',
    'GODOTCSX_GODOT_BINDINGS=PASS',
    ...SAMPLE_AOT_MODULES.map(m => `GODOTCSX_AOT_MODULE_REGISTERED=${m}`),
    `GODOTCSX_AOT_REGISTERED_COUNT=${SAMPLE_AOT_MODULES.length} managed=1`,
    'GODOTCSX_MEMORY_BASELINE=48365568',
    'GODOTCSX_API_TABLE=PASS methods=38 ok',
  ];
  for (const m of getRequiredStage1Markers('aot-strip')) {
    if (m === 'GODOTCSX_CHECK_CONTROL_API=PASS') lines.push('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=True');
    else if (m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS') lines.push('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎');
    else {
      lines.push(m);
      if (['GODOTCSX_CHECK_SCRIPT_INIT=PASS', 'GODOTCSX_CHECK_HUD_INIT=PASS', 'GODOTCSX_CHECK_GAMESTATE_INIT=PASS'].includes(m)) lines.push(m);
    }
  }
  lines.push(
    'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
    'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
    'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
    'GODOTCSX_CHECK_AOT_SIGNAL=PASS',
    'GODOTCSX_CHECK_AOT_EXPORT=PASS',
    'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
    'GODOTCSX_CHECK_AOT_SCENE=PASS',
    'GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=6 set=20 get=64 call=6 free=3',
    'GODOTCSX_GODOT_HOST_BOOT=PASS',
    'GODOTCSX_MEMORY_SAMPLE=48365568',
    `GODOTCSX_STARTUP_TIMELINE=${JSON.stringify({
      schema: 1,
      startupMode: 'sequential',
      clockSource: 'performance.now',
      entropyMode: 'wx.getUserCryptoManager.getRandomValues',
      audioDriver: 'Dummy',
      hostAudioBackend: 'wx.createInnerAudioContext',
      parallelWasmAndAssets: false,
      toastOnEveryLog: false,
      toastPolicy: 'fail-only',
      phases: {
        js_entry: { startMs: 0, endMs: 5, durationMs: 5 },
        subpackage_godot: { startMs: 5, endMs: 120, durationMs: 115 },
        subpackage_assets: { startMs: 120, endMs: 200, durationMs: 80 },
        entropy: { startMs: 200, endMs: 205, durationMs: 5 },
        pck_read: { startMs: 205, endMs: 260, durationMs: 55 },
        wasm_instantiate: { startMs: 260, endMs: 800, durationMs: 540 },
        pck_mount: { startMs: 800, endMs: 860, durationMs: 60 },
        call_main: { startMs: 860, endMs: 1400, durationMs: 540 },
        aot_init: { startMs: 1400, endMs: 1800, durationMs: 400 },
        first_frame: { atMs: 2500 },
        queue_free: { atMs: 2600 },
      },
      milestonesMs: {
        jsEntryMs: 0,
        subpackageGodotDoneMs: 120,
        subpackageAssetsDoneMs: 200,
        pckReadDoneMs: 260,
        wasmReadyMs: 800,
        pckMountDoneMs: 860,
        callMainDoneMs: 1400,
        aotRegisteredMs: 1800,
        firstFrameMs: 2500,
        queueFreeMs: 2600,
      },
    })}`
  );
  let tSeq = 0; let bId = 0; let frame = 10; let starts = 0; let moves = 0; let ends = 0; let cancels = 0;
  let prStarts = 0; let hTouches = 0; let hDone = 0; let hCancels = 0; let focusIn = 0; let lSeq = 0; let aSeq = 0; let csSeq = 0;
  const active = new Map(); let primary = -1;
  const pushAudio = (act, src, st, rsn, state, ai, extra = '') => {
    aSeq++;
    lines.push(`GODOTCSX_HOST_AUDIO seq=${aSeq} action=${act} source=${src} status=${st} reason=${rsn} state=${state} active_instances=${ai} overlap_prevented=${extra.includes('overlap_prevented=true') ? 'true' : 'false'}${extra ? ' ' + extra.replace(/overlap_prevented=(?:true|false)\s*/g, '').trim() : ''} audible_verified=false`.replace(/\s+/g, ' '));
  };
  const batch = (phase, items, reason = 'platform', hook = null) => {
    bId++;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]; tSeq++; frame++;
      let dx = 0; let dy = 0;
      if (phase === 'start') { active.set(it.id, [it.x, it.y]); if (primary < 0) primary = it.id; starts++; if (focusIn > 0) prStarts++; hTouches++; }
      else if (phase === 'move') { const p = active.get(it.id) || [it.x, it.y]; dx = it.x - p[0]; dy = it.y - p[1]; active.set(it.id, [it.x, it.y]); moves++; }
      else { const p = active.get(it.id) || [it.x, it.y]; dx = it.x - p[0]; dy = it.y - p[1]; active.delete(it.id); if (primary === it.id) { const n = active.keys().next(); primary = n.done ? -1 : n.value; } if (phase === 'cancel') { cancels++; hCancels++; } else { ends++; hDone++; } }
      const ac = active.size;
      lines.push(`GODOTCSX_HOST_TOUCH seq=${tSeq} phase=${phase} source=wx-platform id=${it.id} css=${it.x},${it.y} canvas=${it.x},${it.y} dpr=1x1 active=${ac} primary=${primary} batch=${bId}:${i + 1}/${items.length} reason=${reason}`);
      if (phase === 'move') lines.push(`GODOTCSX_GODOT_INPUT type=screen_drag phase=move index=${it.id} pos=${it.x},${it.y} rel=${dx},${dy}`);
      else lines.push(`GODOTCSX_GODOT_INPUT type=screen_touch phase=${phase} raw_phase=${phase === 'start' ? 'start' : 'end'} index=${it.id} pressed=${phase === 'start' ? 1 : 0} canceled=0 host_canceled=${phase === 'cancel' ? 1 : 0} cancel_reason=${phase === 'cancel' ? reason : 'none'} pos=${it.x},${it.y}`);
      const cr = phase === 'cancel' ? reason : 'none';
      lines.push(`GODOTCSX_CSHARP_TOUCH script=MyCSharpNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cr} index=${it.id} pos=${it.x.toFixed(1)},${it.y.toFixed(1)} engine_rel=${dx.toFixed(1)},${dy.toFixed(1)} touch_delta=${dx.toFixed(1)},${dy.toFixed(1)} node_pos=${it.x.toFixed(1)},${it.y.toFixed(1)} active=${ac} primary=${primary} starts=${starts} moves=${moves} ends=${ends} cancels=${cancels} post_resume_starts=${prStarts}`);
      const w = ac > 0 ? 280 : 320;
      const h = phase === 'cancel' ? 96 : (ac > 0 ? 96 + (hTouches % 4) * 12 : 96 + (hDone % 4) * 12);
      lines.push(`GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cr} size=${w}x${h} active=${ac} touches=${hTouches} completed_taps=${hDone} cancels=${hCancels} pos=${it.x.toFixed(1)},${it.y.toFixed(1)}`);
      if (hook && phase === 'start' && it.id === primary) hook();
    }
  };
  batch('start', [{ id: 10, x: 80, y: 60 }, { id: 20, x: 140, y: 90 }], 'platform', () => {
    csSeq++;
    pushAudio('load', 'csharp-touch-start', 'loaded', 'none', 'loaded', 1, 'ctx_gen=1 src=assets/stage1-test-cue.wav');
    pushAudio('play', 'csharp-touch-start', 'playing', 'started', 'playing', 1, `trigger_seq=${csSeq} op_id=1 ctx_gen=1 first_trigger_status=pending src=assets/stage1-test-cue.wav`);
    lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=touch_start seq=${csSeq} result=1`);
    pushAudio('cb_canplay', 'callback', 'ready', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 src=assets/stage1-test-cue.wav');
    pushAudio('cb_play', 'callback', 'playing', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 latency_ms=15.0 first_trigger_status=measured first_trigger_api_latency_ms=15.0 src=assets/stage1-test-cue.wav');
    pushAudio('cb_timeupdate', 'callback', 'progress', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 current_time=0.25 duration=0.6');
  });
  batch('end', [{ id: 10, x: 80, y: 60 }]);
  batch('move', [{ id: 20, x: 180, y: 110 }]);
  batch('cancel', [{ id: 20, x: 180, y: 110 }], 'platform');
  for (let c = 1; c <= 3; c++) {
    batch('start', [{ id: 100 + c, x: 40 * c, y: 30 * c }]);
    batch('cancel', [{ id: 100 + c, x: 40 * c, y: 30 * c }], 'wx.onHide');
    lSeq++;
    lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lSeq} phase=hide cycle=${c} source=wx-platform visibility=hidden hidden=true canceled_touches=1 active_after=0`);
    lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005');
    for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_out cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
    lSeq++; focusIn++;
    lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lSeq} phase=show cycle=${c} source=wx-platform visibility=visible hidden=false active_touches=0`);
    lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004');
    for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_in cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
    for (const prf of [1, 3]) {
      frame += 2;
      for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=${s} instance=1 cycle=${c} frame=${frame} post_resume_frames=${prf} active_touches=0 starts=${starts}`);
    }
    batch('start', [{ id: 200 + c, x: 90 + 10 * c, y: 70 + 10 * c }]);
    batch('move', [{ id: 200 + c, x: 105 + 10 * c, y: 80 + 10 * c }]);
    batch('end', [{ id: 200 + c, x: 105 + 10 * c, y: 80 + 10 * c }]);
  }
  return lines;
}

test('STAGE1-013 P1 stability: TCP port quiescence, environment_timeout vs verification_failure classification, and single-retry policy', async () => {
  // 1. Live TCP port detection + waitForTcpPortClosed
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  assert.equal(await isTcpPortListening(port), true);
  setTimeout(() => srv.close(), 120);
  const closed = await waitForTcpPortClosed(port, { timeoutMs: 3000, pollIntervalMs: 50 });
  assert.equal(closed.closed, true);
  assert.equal(await isTcpPortListening(port), false);

  // 2. Outcome classification strictly separates environment_timeout vs verification_failure
  const envTimeoutNoFile = classifyDevToolsCaptureOutcome({
    completionStatus: 'timed_out', timedOut: true, diagnosticFileFound: false, recordCount: 0,
    cliAutoExitCode: 0, cliAutoError: { hasError: false },
  });
  assert.equal(envTimeoutNoFile.failureCategory, 'environment_timeout');
  assert.equal(envTimeoutNoFile.retryable, true);

  const envTimeoutPartial = classifyDevToolsCaptureOutcome({
    completionStatus: 'timed_out', timedOut: true, diagnosticFileFound: true, recordCount: 6,
    cliAutoExitCode: 0, cliAutoError: { hasError: false },
  });
  assert.equal(envTimeoutPartial.failureCategory, 'environment_timeout');
  assert.equal(envTimeoutPartial.retryable, true);

  const fatalFailure = classifyDevToolsCaptureOutcome({
    completionStatus: 'failed_fatal', timedOut: false, diagnosticFileFound: true, recordCount: 12,
    cliAutoExitCode: 0, cliAutoError: { hasError: false },
  });
  assert.equal(fatalFailure.failureCategory, 'verification_failure');
  assert.equal(fatalFailure.retryable, false);

  const verifyAssertFailure = classifyDevToolsCaptureOutcome(
    { completionStatus: 'complete', timedOut: false, diagnosticFileFound: true, recordCount: 90, cliAutoExitCode: 0, cliAutoError: { hasError: false } },
    { verifyError: new Error('Missing GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS') }
  );
  assert.equal(verifyAssertFailure.failureCategory, 'verification_failure');
  assert.equal(verifyAssertFailure.retryable, false);

  // 3. Single retry allowed ONLY on environment_timeout; ZERO retries on verification_failure; max 1 retry enforced!
  const logs = [];
  let calls = 0;
  const retryPass = await runWithSingleEnvironmentTimeoutRetry(async ({ attempt }) => {
    calls++;
    if (attempt === 1) return { classification: envTimeoutNoFile };
    return { classification: { outcome: 'passed', failureCategory: null, retryable: false, reason: 'complete' } };
  }, { label: 'plain-boot', maxRetries: 1, retryDelayMs: 0, sleepFn: async () => {}, onLog: l => logs.push(l) });
  assert.equal(retryPass.ok, true);
  assert.equal(calls, 2);
  assert.equal(retryPass.retried, true);
  assert.equal(retryPass.retryCount, 1);
  assert(logs.some(l => l.includes('DEVTOOLS_ENV_TIMEOUT_RETRY')));

  let verifyCalls = 0;
  const noRetryOnVerify = await runWithSingleEnvironmentTimeoutRetry(async () => {
    verifyCalls++;
    return { classification: verifyAssertFailure };
  }, { label: 'verify-fail', maxRetries: 1, retryDelayMs: 0, sleepFn: async () => {} });
  assert.equal(noRetryOnVerify.ok, false);
  assert.equal(verifyCalls, 1, 'Verification failure must NEVER retry');
  assert.equal(noRetryOnVerify.retried, false);
  assert.equal(noRetryOnVerify.failureCategory, 'verification_failure');

  let doubleTimeoutCalls = 0;
  const maxOneRetry = await runWithSingleEnvironmentTimeoutRetry(async () => {
    doubleTimeoutCalls++;
    return { classification: envTimeoutPartial };
  }, { label: 'double-timeout', maxRetries: 5, retryDelayMs: 0, sleepFn: async () => {} });
  assert.equal(maxOneRetry.ok, false);
  assert.equal(doubleTimeoutCalls, 2, 'Hard cap must allow at most 1 retry (2 total attempts)');
  assert.equal(maxOneRetry.failureCategory, 'environment_timeout');
});

test('STAGE1-013 P2 #1: tweetnacl loads and verifies Ed25519 offline without require("crypto") in 3 sandboxed environments (no self, no crypto, throwing require)', () => {
  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'data-patch-runtime.js'), 'utf8');
  const naclSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'tweetnacl-1.0.3.nacl-fast.min.js'), 'utf8');
  const shaSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'fast-sha256-1.3.0.min.js'), 'utf8');

  const kp = generateEphemeralEd25519KeyPair();
  const msg = Buffer.from('GODOTCSX-STAGE1-013-VERIFY-ONLY-TEST', 'utf8');
  const validSig = crypto.sign(null, msg, kp.privateKey);
  const badSig = Buffer.from(validSig);
  badSig[0] ^= 0xff;

  function runIsolatedEnv({ includeSelf, includeCrypto, cryptoRequireThrows }) {
    let cryptoRequireAttempted = false;
    const sandbox = {
      console,
      Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float64Array, ArrayBuffer, DataView,
      Set, Map, WeakMap, Object, Array, Number, String, Boolean, Error, TypeError, RegExp, Date, JSON, Math, Promise,
      setTimeout, clearTimeout,
      TextEncoder, TextDecoder,
    };
    sandbox.globalThis = sandbox;
    if (includeSelf) {
      sandbox.self = includeCrypto ? { crypto: {} } : {};
    }
    const ctx = vm.createContext(sandbox);

    function sandboxRequire(id) {
      if (id === 'crypto') {
        cryptoRequireAttempted = true;
        if (cryptoRequireThrows) throw new Error('Simulated real WeChat device: require("crypto") is unavailable');
        return null;
      }
      if (id === './vendor/tweetnacl-1.0.3.nacl-fast.min.js') {
        const mod = { exports: {} };
        const fn = vm.runInContext('(function(module, exports, require){' + naclSrc + '\n})', ctx);
        fn(mod, mod.exports, sandboxRequire);
        return mod.exports;
      }
      if (id === './vendor/fast-sha256-1.3.0.min.js') {
        const mod = { exports: {} };
        const fn = vm.runInContext('(function(module, exports, require){' + shaSrc + '\n})', ctx);
        fn(mod, mod.exports, sandboxRequire);
        return mod.exports;
      }
      throw new Error(`Unexpected require inside sandbox: ${id}`);
    }

    const mod = { exports: {} };
    const loader = vm.runInContext('(function(module, exports, require){' + runtimeSrc + '\n})', ctx);
    loader(mod, mod.exports, sandboxRequire);
    const rt = mod.exports;

    const ok = rt.verifyEd25519Detached(new Uint8Array(msg), new Uint8Array(validSig), new Uint8Array(kp.rawPublicKey));
    const bad = rt.verifyEd25519Detached(new Uint8Array(msg), new Uint8Array(badSig), new Uint8Array(kp.rawPublicKey));
    const nacl = rt.loadNacl();
    let prngThrew = false;
    try { nacl.randomBytes(16); } catch { prngThrew = true; }
    return {
      ok,
      bad,
      prngThrew,
      cryptoRequireAttempted,
      selfStillAbsent: !includeSelf ? typeof sandbox.self === 'undefined' : true,
      cryptoStillAbsent: (includeSelf && !includeCrypto) ? typeof sandbox.self.crypto === 'undefined' : true,
    };
  }

  // Env 1: no `self` at all + require("crypto") throws
  const envNoSelf = runIsolatedEnv({ includeSelf: false, includeCrypto: false, cryptoRequireThrows: true });
  assert.equal(envNoSelf.ok, true);
  assert.equal(envNoSelf.bad, false);
  assert.equal(envNoSelf.cryptoRequireAttempted, false, 'Must NEVER call require("crypto") when self is absent');
  assert.equal(envNoSelf.prngThrew, true, 'Verify-only tweetnacl PRNG must fail closed');
  assert.equal(envNoSelf.selfStillAbsent, true, 'Original absent self must be restored after load');

  // Env 2: `self` exists, no `self.crypto` + require("crypto") throws
  const envNoCrypto = runIsolatedEnv({ includeSelf: true, includeCrypto: false, cryptoRequireThrows: true });
  assert.equal(envNoCrypto.ok, true);
  assert.equal(envNoCrypto.bad, false);
  assert.equal(envNoCrypto.cryptoRequireAttempted, false, 'Must NEVER call require("crypto") when self.crypto is absent');
  assert.equal(envNoCrypto.prngThrew, true);
  assert.equal(envNoCrypto.cryptoStillAbsent, true);

  // Env 3: `self.crypto` exists without `getRandomValues` + require("crypto") throws
  const envPartialCrypto = runIsolatedEnv({ includeSelf: true, includeCrypto: true, cryptoRequireThrows: true });
  assert.equal(envPartialCrypto.ok, true);
  assert.equal(envPartialCrypto.bad, false);
  assert.equal(envPartialCrypto.cryptoRequireAttempted, false);
  assert.equal(envPartialCrypto.prngThrew, true);
});

test('STAGE1-013 P2 #2, #3, #4: old-version pruning (2-version cap + delete-failure safety), base-package embedded minPatchVersion floor, and strict manifest whitelist (incl. __proto__)', async () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  try {
    // Verify minPatchVersion=2 is embedded in code/data-patch-pubkey.js and package-manifest.json
    assert.equal(fix.manifest.dataPatchPublicKey.minPatchVersion, 2);
    const pubJs = fs.readFileSync(path.join(fix.pkgDir, 'code', 'data-patch-pubkey.js'), 'utf8');
    assert(pubJs.includes('"minPatchVersion":2'));

    const baseFp = fix.preflight.runtimePayloadFingerprint;
    const mk = ver => buildDataPatch({
      filesMap: { 'data/stage1-config.json': Buffer.from(JSON.stringify({ configVersion: ver, bannerLabel: `v${ver}`, bonusMultiplier: ver })) },
      baseRuntimePayloadFingerprint: baseFp,
      patchVersion: ver,
      privateKey: kp.privateKey,
      generatedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const v1 = mk(1);
    const v2 = mk(2);
    const v3 = mk(3);
    const v4 = mk(4);

    // --- P2 #4: Strict manifest field whitelist (top-level, pack, files[], and __proto__/constructor/prototype) ---
    const protoRaw = JSON.stringify(v2.manifest).replace(/^\{/, '{"__proto__":{"patchVersion":99},');
    const protoObj = JSON.parse(protoRaw);
    const resProto = verifyDataPatchBundle({ manifest: protoObj, packBytes: v2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resProto.ok, false);
    assert.equal(resProto.reason, 'manifest_forbidden_key');

    const ctorObj = JSON.parse(JSON.stringify(v2.manifest).replace(/^\{/, '{"constructor":{"x":1},'));
    const resCtor = verifyManifestMetadataAndSignature({ manifest: ctorObj, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resCtor.ok, false);
    assert.equal(resCtor.reason, 'manifest_forbidden_key');

    const unknownTop = { ...JSON.parse(JSON.stringify(v2.manifest)), extraField: 'injected' };
    const resUnknownTop = verifyManifestMetadataAndSignature({ manifest: unknownTop, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resUnknownTop.ok, false);
    assert.equal(resUnknownTop.reason, 'manifest_unknown_field');

    const unknownPack = JSON.parse(JSON.stringify(v2.manifest));
    unknownPack.pack.extraPackKey = 1;
    const resUnknownPack = verifyManifestMetadataAndSignature({ manifest: unknownPack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resUnknownPack.ok, false);
    assert.equal(resUnknownPack.reason, 'manifest_unknown_field');

    const unknownFile = JSON.parse(JSON.stringify(v2.manifest));
    unknownFile.files[0].extraFileKey = true;
    const resUnknownFile = verifyManifestMetadataAndSignature({ manifest: unknownFile, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resUnknownFile.ok, false);
    assert.equal(resUnknownFile.reason, 'manifest_unknown_field');

    // Reordered valid keys must still pass
    const reordered = {};
    for (const k of Object.keys(v2.manifest).reverse()) reordered[k] = v2.manifest[k];
    const resReordered = verifyDataPatchBundle({ manifest: reordered, packBytes: v2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: kp.rawPublicKey });
    assert.equal(resReordered.ok, true);

    // --- P2 #2: Retain ONLY active + previous version (both with and without fs.readdir) + prune error resilience ---
    for (const withReaddir of [true, false]) {
      const mem = createMemFs({ withReaddir });
      const mgr = new DataPatchManager({ baseStorageDir: '/user', fsAdapter: mem, httpAdapter: makeMockHttp(v2), log: () => {} });
      const r2 = await mgr.prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
      assert.equal(r2.status, 'applied');
      assert.equal(r2.patchVersion, 2);

      const mgr3 = new DataPatchManager({ baseStorageDir: '/user', fsAdapter: mem, httpAdapter: makeMockHttp(v3), log: () => {} });
      const r3 = await mgr3.prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
      assert.equal(r3.status, 'applied');
      assert.equal(r3.patchVersion, 3);

      const mgr4 = new DataPatchManager({ baseStorageDir: '/user', fsAdapter: mem, httpAdapter: makeMockHttp(v4), log: () => {} });
      const r4 = await mgr4.prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
      assert.equal(r4.status, 'applied');
      assert.equal(r4.patchVersion, 4);
      assert.deepEqual(r4.prunedVersions, [2]);

      const storedVersions = [...mem.files.keys()]
        .filter(k => /\/versions\/v\d+\/patch\.pck$/.test(k))
        .map(k => Number(k.match(/\/versions\/v(\d+)\/patch\.pck$/)[1]))
        .sort((a, b) => a - b);
      assert.deepEqual(storedVersions, [3, 4], `Expected only current & previous versions [3,4] (withReaddir=${withReaddir}), got ${storedVersions}`);
    }

    // Delete failure during pruning must NOT break active version v4!
    const memFailPrune = createMemFs({ withReaddir: true, failRmrfForVersion: 2 });
    const pruneLogs = [];
    for (const bundle of [v2, v3, v4]) {
      const m = new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memFailPrune, httpAdapter: makeMockHttp(bundle), log: l => pruneLogs.push(l) });
      const res = await m.prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
      assert.equal(res.status, 'applied');
      assert.equal(res.patchVersion, bundle.manifest.patchVersion);
    }
    assert(pruneLogs.some(l => l.includes('GODOTCSX_DATA_PATCH_PRUNE=WARN version=2')));
    const offlineAfterPruneWarn = await new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memFailPrune, httpAdapter: null, log: () => {} })
      .prepareAtStartup({ manifestUrl: null, publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2 });
    assert.equal(offlineAfterPruneWarn.status, 'applied');
    assert.equal(offlineAfterPruneWarn.patchVersion, 4);

    // --- P2 #3: Embedded base-package minPatchVersion=2 floor survives missing OR corrupted state.json! ---
    const memCorrupt = createMemFs({ withReaddir: true });
    await new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memCorrupt, httpAdapter: makeMockHttp(v3), log: () => {} })
      .prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
    // Corrupt state.json
    memCorrupt.writeText('/user/godotcsx-data-patch/default/state.json', '{corrupt json!!!');
    const tryV1Corrupt = await new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memCorrupt, httpAdapter: makeMockHttp(v1), log: () => {} })
      .prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
    assert.equal(tryV1Corrupt.status, 'fallback_base');
    assert.equal(tryV1Corrupt.reason, 'version_downgrade');

    // Delete state.json completely -> v1 still rejected, v2 still allowed
    memCorrupt.rmrf('/user/godotcsx-data-patch/default/state.json');
    const tryV1Deleted = await new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memCorrupt, httpAdapter: makeMockHttp(v1), log: () => {} })
      .prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
    assert.equal(tryV1Deleted.status, 'fallback_base');
    assert.equal(tryV1Deleted.reason, 'version_downgrade');

    const tryV2AfterWipe = await new DataPatchManager({ baseStorageDir: '/user', fsAdapter: memCorrupt, httpAdapter: makeMockHttp(v2), log: () => {} })
      .prepareAtStartup({ manifestUrl: 'http://127.0.0.1:9/patch-manifest.json', publicKeyBase64: kp.publicKeyBase64, expectedBaseRuntimePayloadFingerprint: baseFp, embeddedMinPatchVersion: 2, requireLoopbackUrl: true });
    assert.equal(tryV2AfterWipe.status, 'applied');
    assert.equal(tryV2AfterWipe.patchVersion, 2);
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 Android Acceptance Panel: live checklist, privacy redaction, zero-edit import gate (android-device requires operator decision), and Preview QR dry-run/quota/hygiene', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-panel-');
  try {
    // 1. Privacy redaction check (never emits AppID, openid, or WeappFileSystem user/appid path)
    const leaked = 'App wx1234567890abcdef user o6zSyntheticTestAccount00001 path WeappFileSystem/o6zSyntheticTestAccount00001/wx1234567890abcdef/usr/x.json';
    const clean = redactExportText(leaked);
    assert(!clean.includes('wx1234567890abcdef'));
    assert(!clean.includes('o6zSyntheticTestAccount00001'));

    // Allowed device metadata keeps strictly technical fields (no account/openid/serial)
    const devMeta = collectAllowedDeviceMetadata({
      getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC', deviceId: 'SECRET_SERIAL' }),
      getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1', appId: 'wx1234567890abcdef' }),
    });
    assert.equal(devMeta.platform, 'android');
    assert.equal(devMeta.deviceInfo.os, 'Android');
    assert.equal(devMeta.deviceInfo.osVersion, 'Android 14');
    assert.equal(devMeta.deviceInfo.model, 'Xiaomi 23127PN0CC');
    assert.equal(devMeta.deviceInfo.wechatVersion, '8.0.54');
    assert.equal(devMeta.baseLibVersion, '3.18.1');
    assert(!JSON.stringify(devMeta).includes('SECRET_SERIAL'));
    assert(!JSON.stringify(devMeta).includes('wx1234567890abcdef'));

    // 2. Checklist tracker ingests complete manual session + builds zero-edit export JSON
    const sessionId = 'sess-panel013abcd';
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'android', sdkVersion: '3.18.1' });

    function makeExport({ decision = null, platform = 'android', tamperEventInjection = false } = {}) {
      const tracker = createAcceptanceChecklistState({
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
      });
      const srcLines = platform === 'android'
        ? baseLines.slice()
        : buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'devtools', sdkVersion: '3.18.1' });
      if (tamperEventInjection) srcLines.push('GODOTCSX_EVENT_INJECTION_PROBE=PASS session=bad source=event-injection cycles=3');
      const recs = [];
      let t = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000;
      let tMono = 0;
      for (const l of srcLines) {
        t += 10; tMono += 10;
        tracker.ingestLine(l, 'log');
        recs.push({ level: 'log', text: l, t, tMono });
      }
      if (decision !== null) {
        const res = tracker.recordAudibleDecision(decision);
        t += 10; tMono += 10;
        recs.push({ level: 'log', text: res.logLine, t, tMono });
      }
      const dm = platform === 'android'
        ? devMeta
        : { platform: 'devtools', baseLibVersion: '3.18.1', deviceInfo: null, displayDeviceSummary: 'DevTools' };
      const payload = tracker.buildExportPayload({ deviceMeta: dm, records: recs, devtoolsVersion: platform === 'devtools' ? '2.02.2612010' : null });
      return { tracker, payload };
    }

    // 2a. Complete Android session WITH [听到了] -> zero-edit import PASSES, androidDevice slot status === 'passed'
    const okYes = makeExport({ decision: true, platform: 'android' });
    assert(okYes.tracker.getChecklistRows().every(r => r.status === 'passed'), 'All 9 checklist items should be passed');
    const yesFile = path.join(workDir, 'android-yes.json');
    fs.writeFileSync(yesFile, JSON.stringify(okYes.payload, null, 2), 'utf8');
    const impYes = importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: yesFile, targetEnvironment: 'android-device' });
    assert.equal(impYes.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    const sumYes = summarizeImportedEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, verifiedInputs: [impYes] });
    assert.equal(sumYes.environments.androidDevice.status, 'passed');
    assert.equal(sumYes.environments.androidDevice.evidenceAccepted, true);

    // 2b. Complete Android session WITH [没听到] -> zero-edit import PASSES (audible=failed), androidDevice slot status === 'failed'
    const okNo = makeExport({ decision: false, platform: 'android' });
    const noFile = path.join(workDir, 'android-no.json');
    fs.writeFileSync(noFile, JSON.stringify(okNo.payload, null, 2), 'utf8');
    const impNo = importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: noFile, targetEnvironment: 'android-device' });
    assert.equal(impNo.verdicts.audibleHumanConfirmationStatus, 'failed');
    const sumNo = summarizeImportedEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, verifiedInputs: [impNo] });
    assert.equal(sumNo.environments.androidDevice.status, 'failed');
    assert.equal(sumNo.environments.androidDevice.evidenceAccepted, true);

    // 2c. Android session WITHOUT operator decision ([听到了]/[没听到] NOT clicked) -> MUST BE REJECTED from android-device!
    const noDecision = makeExport({ decision: null, platform: 'android' });
    const noDecFile = path.join(workDir, 'android-missing-decision.json');
    fs.writeFileSync(noDecFile, JSON.stringify(noDecision.payload, null, 2), 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: noDecFile, targetEnvironment: 'android-device' }),
      /missing explicit operator audible conclusion/i
    );

    // 2d. DevTools export submitted as android-device -> REJECTED!
    const devExport = makeExport({ decision: false, platform: 'devtools' });
    const devFile = path.join(workDir, 'devtools-export.json');
    fs.writeFileSync(devFile, JSON.stringify(devExport.payload, null, 2), 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: devFile, targetEnvironment: 'android-device' }),
      /does not match expected|devtools/i
    );

    // 2e. Contaminated with event-injection -> REJECTED!
    const contam = makeExport({ decision: true, platform: 'android', tamperEventInjection: true });
    const contamFile = path.join(workDir, 'android-contam.json');
    fs.writeFileSync(contamFile, JSON.stringify(contam.payload, null, 2), 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: contamFile, targetEnvironment: 'android-device' }),
      /event-injection|contaminated/i
    );

    // 3. Preview QR script dry-run verifies isolated staging, budget compliance, AppID/urlCheck scrub, and quota enforcement
    const qrOutDir = path.join(workDir, 'qr-dry');
    const dry = generateWeChatPreviewQr({
      packageDir: fix.pkgDir,
      runDir: fix.runDir,
      appId: 'wx1234567890abcdef',
      outputDir: qrOutDir,
      dryRun: true,
    });
    assert.equal(dry.record.status, 'dry_run_ready');
    assert.equal(dry.record.postCloseAppIdScrubbed, true);
    assert.equal(dry.record.postCloseUrlCheckRestored, true);
    assert.equal(dry.record.sourceUntouched, true);
    assert.equal(dry.record.stagedPackageSizesMB.budgetsPassed, true);
    const stagedProj = fs.readdirSync(qrOutDir).find(n => n.startsWith('staged-preview-'));
    const stagedCfg = JSON.parse(fs.readFileSync(path.join(qrOutDir, stagedProj, 'project.config.json'), 'utf8'));
    assert.equal(stagedCfg.appid, 'touristappid');
    assert.equal(stagedCfg.setting.urlCheck, true);
    assert(!fs.readFileSync(dry.recordPath, 'utf8').includes('wx1234567890abcdef'));

    // Quota cap enforced when counter >= maxGenerations
    fs.writeFileSync(path.join(qrOutDir, 'preview-qr-counter.json'), JSON.stringify({ count: 2 }), 'utf8');
    assert.throws(
      () => generateWeChatPreviewQr({ packageDir: fix.pkgDir, runDir: fix.runDir, appId: 'wx1234567890abcdef', outputDir: qrOutDir, maxGenerations: 2, dryRun: false }),
      /quota reached/i
    );

    // 4. redactSensitiveText MUST scrub WeChat openid, WeappFileSystem account dir, User Data profile hash, and JSON account/device fields
    const fakePath = 'C:\\Users\\Test\\AppData\\Local\\微信开发者工具\\User Data\\0123456789abcdef0123456789abcdef\\WeappSimulator\\WeappFileSystem\\o6zFakeAccountId1234567890\\wx1234567890abcdef\\usr\\diag.json';
    const scrubbedPath = redactSensitiveText(fakePath, ['wx1234567890abcdef']);
    assert(!scrubbedPath.includes('o6zFakeAccountId1234567890'), 'openid must be redacted');
    assert(!scrubbedPath.includes('0123456789abcdef0123456789abcdef'), 'User Data profile hash must be redacted');
    assert(!scrubbedPath.includes('wx1234567890abcdef'), 'AppID must be redacted');
    assert(scrubbedPath.includes('[REDACTED_PROFILE]'));
    assert(scrubbedPath.includes('[REDACTED_ACCOUNT]'));
    const scrubbedJson = redactSensitiveText('{"openid":"o6zOther123456789012","deviceId":"SER-999","unionid":"u1234"}', []);
    assert(!scrubbedJson.includes('o6zOther123456789012'));
    assert(!scrubbedJson.includes('SER-999'));
    assert(!scrubbedJson.includes('u1234'));
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R1: vendored fflate integrity, compact chunked export (<=8000 chars), arbitrary-order noisy chat reassembly, and corruption rejections', () => {
  // 1. Vendored fflate@0.8.2 integrity in THIRD-PARTY-NOTICES.json (acceptance-only, NEVER in base acceptance-package)
  const noticesPath = path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'THIRD-PARTY-NOTICES.json');
  const notices = JSON.parse(fs.readFileSync(noticesPath, 'utf8'));
  assert(Array.isArray(notices.acceptanceOnlyPackages) && notices.acceptanceOnlyPackages.length >= 1, 'acceptanceOnlyPackages missing');
  let accBytes = 0;
  for (const pkg of notices.acceptanceOnlyPackages) {
    const licPath = path.join(path.dirname(noticesPath), pkg.licenseFile);
    assert.equal(sha256(fs.readFileSync(licPath)), pkg.licenseSha256);
    for (const f of pkg.files) {
      const full = path.join(path.dirname(noticesPath), f.path);
      const buf = fs.readFileSync(full);
      assert.equal(buf.length, f.rawBytes);
      assert.equal(sha256(buf), f.sha256);
      accBytes += buf.length;
    }
  }
  assert.equal(accBytes, notices.totalAcceptanceOnlyBytes);

  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r1-');
  try {
    // Base acceptance-package MUST NOT include fflate!
    assert(!fs.existsSync(path.join(fix.pkgDir, 'code', 'vendor', 'fflate-0.8.2.umd.min.js')), 'fflate must not be copied into base acceptance-package');

    // Build a gesture-paced multi-chunk export (60 drag moves -> realistic short-gesture Android session)
    const sessionId = 'sess-r1chunks001';
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'android', sdkVersion: '3.18.1' });
    const devMeta = collectAllowedDeviceMetadata({
      getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
      getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
    });
    const tracker = createAcceptanceChecklistState({
      sessionId,
      sourcePackageFingerprint: fix.preflight.packageFingerprint,
      runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
      wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fix.preflight.hashes.pckSha256,
      variant: fix.preflight.variant,
      moduleProfile: fix.preflight.moduleProfile,
    });
    const recs = [];
    let t = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000;
    let m = 0;
    const pushLine = line => {
      t += 12; m += 12;
      tracker.ingestLine(line, 'log');
      recs.push({ level: 'log', text: line, t, tMono: m });
    };
    for (const l of baseLines) pushLine(l);
    // Add 60 realistic diagnostic frame/memory lines to exercise multi-chunk output (force 3 chunks with maxChunkChars=2500 too)
    for (let k = 0; k < 60; k++) {
      pushLine(`GODOTCSX_NOTE seq=${k} pos=${100 + k * 2},${120 + k} msg=short_gesture_telemetry_sample_${k}_${crypto.createHash('md5').update(String(k)).digest('hex')}`);
    }
    pushLine(tracker.recordAudibleDecision(true).logLine);
    const payload = tracker.buildExportPayload({ deviceMeta: devMeta, records: recs });
    assert.equal(payload.lines, undefined, 'Compact export payload must not duplicate lines array');

    // Default 4,500-char fallback copy cap produces compact chunks and every chunk <= 4,500 chars
    const encodedDefault = encodeAcceptanceExportChunks(payload);
    assert(encodedDefault.maxChunkChars <= MAX_FALLBACK_COPY_CHUNK_CHARS, `Chunk exceeded ${MAX_FALLBACK_COPY_CHUNK_CHARS}: ${encodedDefault.maxChunkChars}`);
    assert(encodedDefault.totalChunks <= 4, `Expected <= 4 chunks for short-gesture session at 4500-char cap, got ${encodedDefault.totalChunks}`);
    assert(encodedDefault.consoleMaxChunkChars <= MAX_CONSOLE_CHUNK_CHARS, `Console chunk exceeded ${MAX_CONSOLE_CHUNK_CHARS}: ${encodedDefault.consoleMaxChunkChars}`);

    // Force 3 chunks via maxChunkChars=3000 so we test multi-chunk out-of-order noisy WeChat chat reassembly thoroughly!
    const encoded3 = encodeAcceptanceExportChunks(payload, { maxChunkChars: 3000 });
    assert(encoded3.totalChunks >= 3, `Expected >= 3 chunks at maxChunkChars=3000, got ${encoded3.totalChunks}`);
    for (const ch of encoded3.chunks) assert(ch.chars <= 3000);

    // Shuffle order (last, first, middle...) AND interleave realistic WeChat File Transfer Assistant nicknames, timestamps, and wrapped base64 lines!
    const shuffled = [encoded3.chunks[encoded3.chunks.length - 1], ...encoded3.chunks.slice(0, encoded3.chunks.length - 1)];
    const noisyWeChatText = shuffled.map((ch, idx) => {
      const [hdr, body, ftr] = ch.text.split('\n');
      const wrappedBody = body.replace(/(.{120})/g, '$1\r\n');
      return `文件传输助手  2026/12/24 17:${30 + idx}\r\n我:\r\n${hdr}\r\n${wrappedBody}\r\n${ftr}\r\n--- 微信消息分隔 ---`;
    }).join('\r\n\r\n');
    const noisyFile = path.join(workDir, 'wechat-file-transfer.txt');
    fs.writeFileSync(noisyFile, noisyWeChatText, 'utf8');

    const imported = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: noisyFile,
      targetEnvironment: 'android-device',
    });
    assert.equal(imported.importInfo.rawInputFormat, 'chunked-compressed');
    assert.equal(imported.importInfo.chunkTransferInfo.totalChunks, encoded3.totalChunks);
    assert.equal(imported.importInfo.chunkTransferInfo.fullSha256, encoded3.fullSha256);
    assert.equal(imported.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    assert.equal(imported.verified.status, 'passed');

    const summary = summarizeImportedEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      verifiedInputs: [imported],
    });
    assert.equal(summary.environments.androidDevice.status, 'passed');

    // Negative 1: missing chunk -> REJECTED with per-group missing part listing
    const missingText = encoded3.chunks.slice(0, encoded3.chunks.length - 1).map(c => c.text).join('\n\n');
    assert.throws(() => decodeAcceptancePanelChunkedText(missingText), /No complete acceptance chunk export group found.*missing=/i);

    // Positive (R5 #4): byte-identical duplicate chunk -> deduplicated and counted
    const dupText = `${encoded3.chunks[0].text}\n\n${encoded3.chunks.map(c => c.text).join('\n\n')}`;
    const decodedDup = decodeAcceptancePanelChunkedText(dupText);
    assert.equal(decodedDup.transferInfo.totalChunks, encoded3.totalChunks);
    assert.equal(decodedDup.transferInfo.duplicateChunksIgnored, 1);
    assert.equal(decodedDup.transferInfo.totalDuplicateChunksIgnored, 1);

    // Negative 2 (R5 #4): conflicting duplicate chunk (same part & sha, different content) -> STILL REJECTED
    const conflictChunk0 = (() => {
      const lines0 = encoded3.chunks[0].text.split('\n');
      lines0[1] = (lines0[1][0] === 'A' ? 'B' : 'A') + lines0[1].slice(1);
      return lines0.join('\n');
    })();
    assert.throws(
      () => decodeAcceptancePanelChunkedText(`${encoded3.chunks[0].text}\n\n${conflictChunk0}\n\n${encoded3.chunks.slice(1).map(c => c.text).join('\n\n')}`),
      /Conflicting duplicate acceptance chunk/i
    );

    // Negative 3: tampered base64 byte -> SHA-256 or inflate REJECTED
    const parts = encoded3.chunks.map(c => c.text);
    const bodyLines = parts[0].split('\n');
    bodyLines[1] = (bodyLines[1][0] === 'A' ? 'B' : 'A') + bodyLines[1].slice(1);
    parts[0] = bodyLines.join('\n');
    assert.throws(() => decodeAcceptancePanelChunkedText(parts.join('\n\n')), /SHA-256 mismatch|Failed to inflate/i);

    // Negative 4: mixed sessions within same SHA group -> REJECTED
    const mixed = encoded3.chunks.map(c => c.text);
    mixed[1] = mixed[1].replace(`session=${encoded3.session}`, 'session=sess-other');
    assert.throws(() => decodeAcceptancePanelChunkedText(mixed.join('\n\n')), /Mixed sessions within chunk group/i);

    // Negative 5: truncated chunk missing footer -> REJECTED
    const truncated = `${encoded3.combinedText}\n<<<GODOTCSX_ACCEPTANCE_CHUNK v=1 session=x part=1/1`;
    assert.throws(() => decodeAcceptancePanelChunkedText(truncated), /Incomplete or truncated/i);

    // Positive + Negative (R5 #4): multiple export groups in one file (older complete + newer complete + incomplete aborted)
    const olderPayload = { ...payload, capturedAt: new Date(Date.parse(payload.capturedAt) - 5_000).toISOString() };
    const newerPayload = { ...payload, capturedAt: new Date(Date.parse(payload.capturedAt) + 5_000).toISOString() };
    const abortedPayload = { ...payload, capturedAt: new Date(Date.parse(payload.capturedAt) + 10_000).toISOString(), firstFrameMs: 1234 };
    const encOlder = encodeAcceptanceExportChunks(olderPayload, { maxChunkChars: 3000 });
    const encNewer = encodeAcceptanceExportChunks(newerPayload, { maxChunkChars: 3000 });
    const encAborted = encodeAcceptanceExportChunks(abortedPayload, { maxChunkChars: 3000 });
    assert.notEqual(encOlder.fullSha256, encNewer.fullSha256);

    // Two complete exports + one incomplete aborted export -> selects newest complete group and logs the other two in chunkTransferInfo!
    const multiExportText = [
      encOlder.combinedText,
      encAborted.chunks[0].text,
      encNewer.combinedText,
    ].join('\n\n文件传输助手 17:45\n\n');
    const multiDecoded = decodeAcceptancePanelChunkedText(multiExportText);
    assert.equal(multiDecoded.transferInfo.fullSha256, encNewer.fullSha256, 'Must pick complete group with newest capturedAt');
    assert.equal(multiDecoded.transferInfo.totalExportGroupsFound, 3);
    assert.equal(multiDecoded.transferInfo.completeExportGroupsFound, 2);
    assert.equal(multiDecoded.transferInfo.ignoredExportGroups.length, 2);
    assert(multiDecoded.transferInfo.ignoredExportGroups.some(g => g.fullSha256 === encOlder.fullSha256 && g.reason === 'superseded_by_newer_capturedAt'));
    assert(multiDecoded.transferInfo.ignoredExportGroups.some(g => g.fullSha256 === encAborted.fullSha256 && g.reason === 'incomplete_group_ignored' && g.missingParts.length >= 2));

    // Only incomplete groups across two different exports -> REJECTED listing missing parts for BOTH groups!
    const twoIncomplete = `${encOlder.chunks[0].text}\n\n${encNewer.chunks[encNewer.chunks.length - 1].text}`;
    assert.throws(
      () => decodeAcceptancePanelChunkedText(twoIncomplete),
      new RegExp(`2 incomplete group.*${encOlder.fullSha256.slice(0, 12)}.*${encNewer.fullSha256.slice(0, 12)}`, 'i')
    );

    // 6. Privacy-blocked wx.setClipboardData (errno 1026) automatically falls back to wx.showKeyboard (confirmHold=false) and imports zero-edit!
    const kbChunks = [];
    const kbApi = {
      getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
      getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
      getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
      createCanvas: () => ({ getContext: () => null }),
      onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
      setClipboardData: ({ fail }) => {
        if (fail) fail({ errno: 1026, errMsg: 'setClipboardData:fail please go to mp to announce your privacy usage' });
      },
      showKeyboard: ({ defaultValue, maxLength, multiple, confirmHold, success }) => {
        assert(defaultValue.length <= MAX_FALLBACK_COPY_CHUNK_CHARS && maxLength === MAX_FALLBACK_COPY_CHUNK_CHARS && multiple === true);
        assert.equal(confirmHold, false, 'P2 #4: showKeyboard must use confirmHold=false so Done dismisses keyboard');
        kbChunks.push(defaultValue);
        if (success) success({ errMsg: 'showKeyboard:ok', height: 200 });
      },
      hideKeyboard: () => {},
    };
    const savedLog = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    try {
      const kbPanel = installAndroidAcceptancePanel({
        root: { Date, performance, requestAnimationFrame: () => 0 },
        api: kbApi,
        sessionId: 'sess-r1kbfallback',
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        silentUi: true,
      });
      for (const l of baseLines) {
        if (l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) continue;
        console.log(l);
      }
      kbPanel.handleAudibleClick(true);
      const firstKb = kbPanel.handleExportClick();
      for (let p = 1; p < firstKb.total; p++) kbPanel.handleExportClick();
      assert.equal(kbPanel.tracker.state.lastExportStatus, 'keyboard_fallback_ok');
      assert.equal(kbChunks.length, firstKb.total);
      const kbFile = path.join(workDir, 'keyboard-fallback-export.txt');
      fs.writeFileSync(kbFile, kbChunks.join('\n\n'), 'utf8');
      const impKb = importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: kbFile,
        targetEnvironment: 'android-device',
      });
      assert.equal(impKb.verified.status, 'passed');
      assert.equal(impKb.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    } finally {
      console.log = savedLog.log;
      console.info = savedLog.info;
      console.warn = savedLog.warn;
      console.error = savedLog.error;
    }
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R2: touch verifier accepts Godot coalesced same-index moves (2..4 -> 1 via C# touch_delta) and rejects C# drop, HUD extra, bad coalesced pos, and cross-start/end merge', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  try {
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r2test', platform: 'android', sdkVersion: '3.18.1' });

    function renumberHostTouches(lines) {
      let seq = 0;
      let batch = 0;
      return lines.map(l => {
        if (!l.startsWith('GODOTCSX_HOST_TOUCH ')) return l;
        seq++;
        return l.replace(/seq=\d+/, `seq=${seq}`).replace(/batch=\d+:(\d+)\/(\d+)/, (m, i, n) => {
          if (i === '1') batch++;
          return `batch=${batch}:${i}/${n}`;
        });
      });
    }

    function insertCoalescedHostMoves(lines, extraCount) {
      const idx = lines.findIndex(l => /^GODOTCSX_HOST_TOUCH .*phase=move/.test(l));
      assert(idx >= 0);
      const target = lines[idx];
      const extras = [];
      for (let k = extraCount; k >= 1; k--) {
        extras.push(
          target
            .replace(/css=([\d.]+),([\d.]+)/, (_, x, y) => `css=${Number(x) - k * 4},${Number(y) - k * 2}`)
            .replace(/canvas=([\d.]+),([\d.]+)/, (_, x, y) => `canvas=${Number(x) - k * 4},${Number(y) - k * 2}`)
            .replace(/batch=\d+:\d+\/\d+/, 'batch=0:1/1')
        );
      }
      // Deliberately set Godot's `rel=` to an inaccurate multi-touch index value to prove R2 checks C# touch_delta, NOT Godot rel!
      const out = [...lines.slice(0, idx), ...extras, ...lines.slice(idx)];
      const godotDragIdx = out.findIndex((l, i) => i > idx && l.startsWith('GODOTCSX_GODOT_INPUT type=screen_drag'));
      out[godotDragIdx] = out[godotDragIdx].replace(/rel=[-\d.]+,[-\d.]+/, 'rel=-999,999');
      return renumberHostTouches(out);
    }

    // Positive: 2, 3, and 4 consecutive same-index host moves coalesced into 1 Godot drag all PASS!
    for (const totalInGroup of [2, 3, 4]) {
      const coalesced = insertCoalescedHostMoves(baseLines, totalInGroup - 1);
      const res = verifyTouchSceneChain(coalesced, {
        expectedSource: 'manual-touch',
        requireAllPhases: true,
        requirePrimarySwitch: true,
        disallowSimulatedSources: true,
      });
      assert.equal(res.status, 'passed');
      assert.equal(res.coalescedDragGroupCount, 1);
      assert.equal(res.coalescedHostMoveCount, totalInGroup - 1);
      assert.equal(res.eventCount - res.godotEventCount, totalInGroup - 1);
    }

    // Negative 1: C# drops 1 touch event -> REJECTED
    const csharpDropped = baseLines.slice();
    const csIdx = csharpDropped.findIndex(l => l.startsWith('GODOTCSX_CSHARP_TOUCH '));
    csharpDropped.splice(csIdx, 1);
    assert.throws(
      () => verifyTouchSceneChain(csharpDropped, { expectedSource: 'manual-touch' }),
      /count mismatch between Godot input .* and C# MyCSharpNode/i
    );

    // Negative 2: HUD adds 1 extra event -> REJECTED
    const hudExtra = baseLines.slice();
    const hudIdx = hudExtra.findIndex(l => l.startsWith('GODOTCSX_HUD_TOUCH_FEEDBACK '));
    hudExtra.splice(hudIdx, 0, hudExtra[hudIdx]);
    assert.throws(
      () => verifyTouchSceneChain(hudExtra, { expectedSource: 'manual-touch' }),
      /count mismatch between Godot input .* and C# HudPanelNode/i
    );

    // Negative 3: Coalesced drag position does NOT match last host move -> REJECTED
    const badPos = insertCoalescedHostMoves(baseLines, 2);
    const dragIdx = badPos.findIndex(l => l.startsWith('GODOTCSX_GODOT_INPUT type=screen_drag'));
    badPos[dragIdx] = badPos[dragIdx].replace(/pos=([\d.]+),([\d.]+)/, (_, x, y) => `pos=${Number(x) + 15},${Number(y) + 15}`);
    assert.throws(
      () => verifyTouchSceneChain(badPos, { expectedSource: 'manual-touch' }),
      /Coordinate scaling mismatch/i
    );

    // Negative 4a: Attempting to coalesce across start (host start dropped from Godot/C#/HUD) -> REJECTED
    const crossStart = baseLines.slice();
    const gStartIdx = crossStart.findIndex(l => l.startsWith('GODOTCSX_GODOT_INPUT type=screen_touch phase=start'));
    crossStart.splice(gStartIdx, 3); // drop Godot+C#+HUD for a start
    assert.throws(
      () => verifyTouchSceneChain(crossStart, { expectedSource: 'manual-touch' }),
      /Non-move start count mismatch/i
    );

    // Negative 4b: Attempting to coalesce across end (host end dropped from Godot/C#/HUD) -> REJECTED
    const crossEnd = baseLines.slice();
    const gEndIdx = crossEnd.findIndex(l => l.startsWith('GODOTCSX_GODOT_INPUT type=screen_touch phase=end'));
    crossEnd.splice(gEndIdx, 3); // drop Godot+C#+HUD for an end
    assert.throws(
      () => verifyTouchSceneChain(crossEnd, { expectedSource: 'manual-touch' }),
      /Non-move end\/cancel count mismatch/i
    );
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R3: read-only, frozen, and getter-only wx never block game boot and degraded ActionSheet/Modal flow exports zero-edit importable records', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r3-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require('../../minigame/vendor/fflate-0.8.2.umd.min.js');
  const dprMod = require('../../minigame/data-patch-runtime.js');
  try {
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r3degraded', platform: 'android', sdkVersion: '3.18.1' });

    function makeBaseWx(mode, { withActionSheet = true } = {}) {
      const clipboardHistory = [];
      const modalCalls = [];
      const actionSheetCalls = [];
      const onShowCbs = [];
      const obj = {
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
        createCanvas: () => ({ getContext: () => null }),
        onTouchStart: () => {},
        onTouchMove: () => {},
        onTouchEnd: () => {},
        onTouchCancel: () => {},
        onShow: cb => { onShowCbs.push(cb); },
        setClipboardData: ({ data, success }) => { clipboardHistory.push(data); if (success) success(); },
        showModal: opts => {
          modalCalls.push(opts);
          if (opts && typeof opts.success === 'function') opts.success({ confirm: true, cancel: false });
        },
      };
      if (withActionSheet) {
        let sheetStep = 0;
        obj.showActionSheet = opts => {
          actionSheetCalls.push(opts);
          // Initial menu (before export): step 0 -> [听到了] (1), step 1 -> [导出记录] (3);
          // Pending-chunk menu (after chunk 1): item 0 is [复制第 k+1/n 段]!
          const isPendingMenu = opts && Array.isArray(opts.itemList) && /复制第\s*\d+\/\d+\s*段/.test(String(opts.itemList[0] || ''));
          const idx = isPendingMenu ? 0 : (sheetStep === 0 ? 1 : 3);
          sheetStep++;
          if (opts && typeof opts.success === 'function') opts.success({ tapIndex: idx });
        };
      }
      if (mode === 'readonly') {
        for (const prop of ['createCanvas', 'onTouchStart', 'onTouchMove', 'onTouchEnd', 'onTouchCancel']) {
          const fn = obj[prop];
          delete obj[prop];
          Object.defineProperty(obj, prop, { value: fn, writable: false, configurable: false, enumerable: true });
        }
      } else if (mode === 'getter-only') {
        for (const prop of ['createCanvas', 'onTouchStart', 'onTouchMove', 'onTouchEnd', 'onTouchCancel']) {
          const fn = obj[prop];
          delete obj[prop];
          Object.defineProperty(obj, prop, { get: () => fn, configurable: false, enumerable: true });
        }
      } else if (mode === 'frozen') {
        Object.freeze(obj);
      }
      return { wx: obj, getClipboardCombined: () => clipboardHistory.join('\n\n文件传输助手 17:40\n'), clipboardHistory, modalCalls, actionSheetCalls, onShowCbs };
    }

    for (const [mode, withActionSheet] of [['readonly', true], ['frozen', true], ['getter-only', false]]) {
      const env = makeBaseWx(mode, { withActionSheet });
      const logs = [];
      let gameBooted = false;
      const sandbox = vm.createContext({
        console: {
          log: (...a) => logs.push(a.join(' ')),
          info: (...a) => logs.push(a.join(' ')),
          warn: (...a) => logs.push(a.join(' ')),
          error: (...a) => logs.push(a.join(' ')),
        },
        wx: env.wx,
        Uint8Array,
        Float32Array,
        TextEncoder,
        TextDecoder,
        Date,
        setTimeout: () => 0,
        clearTimeout: () => {},
        __GODOTCSX_VENDOR_FFLATE__: fflateMod,
        GodotCSXDataPatch: dprMod,
      });
      sandbox.globalThis = sandbox;
      const panelModBox = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, sandbox)(panelModBox, panelModBox.exports);
      sandbox.require = id => {
        if (id === './code/android-acceptance-panel.js') return panelModBox.exports;
        throw new Error(`unexpected require ${id}`);
      };
      const wrappedGame = buildAcceptancePanelEntryWrapper('globalThis.__GAME_BOOTED__ = true;', {
        preflight: fix.preflight,
        sessionId: `sess-r3-${mode}`,
        simWalkthrough: false,
      });
      vm.runInContext(wrappedGame, sandbox);
      gameBooted = Boolean(sandbox.__GAME_BOOTED__);
      assert.equal(gameBooted, true, `Game failed to boot under ${mode} wx`);

      const hooksLine = logs.find(l => l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_HOOKS='));
      assert(hooksLine && hooksLine.includes('canvas:fail') && hooksLine.includes('touch:fail') && hooksLine.includes('degraded:true'), `Missing degraded hooks log for ${mode}: ${hooksLine}`);
      assert(logs.some(l => l.includes('GODOTCSX_TWEETNACL_SELFTEST=PASS')), `Missing tweetnacl self-test PASS under ${mode}`);

      // Feed real runtime lines through console.log (skipping duplicate PANEL_READY since live panel already emitted it), then drive degraded menu!
      for (const l of baseLines) {
        if (l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) continue;
        sandbox.console.log(l);
      }
      const panel = sandbox.__GODOTCSX_ACCEPTANCE_PANEL__;
      assert(panel.openDegradedMenu(), `openDegradedMenu failed under ${mode}`);
      let guard = 0;
      while (panel.hasPendingChunks() && guard < 16) {
        guard++;
        assert(panel.openDegradedMenu(), `openDegradedMenu failed for chunk #${guard + 1} under ${mode}`);
      }
      const clipText = env.getClipboardCombined();
      assert(clipText && clipText.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK'), `Degraded export did not write chunk to clipboard under ${mode}`);

      const clipFile = path.join(workDir, `degraded-${mode}.txt`);
      fs.writeFileSync(clipFile, clipText, 'utf8');
      const imp = importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: clipFile,
        targetEnvironment: 'android-device',
      });
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verdicts.audibleHumanConfirmationStatus, 'confirmed');
      assert.equal(imp.sourceEnvelope.hookStatus.degraded, true);
      const sum = summarizeImportedEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, verifiedInputs: [imp] });
      assert.equal(sum.environments.androidDevice.status, 'passed');
    }
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 P2 #1-#3 & #5: microsecond clock calibration, touchend-only button trigger, dirty-only GL texture upload & <=4Hz redraw throttle, and tweetnacl self-test', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-p2-');
  try {
    // 1. P2 #1: Microsecond Performance.now() (1000x faster than Date.now, both relative & Unix-epoch) calibrates accurately to ms!
    let mockWallMs = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000;
    let mockPerfUs = 50000; // relative microseconds
    const fakeRootUs = {
      Date: { now: () => mockWallMs },
      performance: { now: () => mockPerfUs },
    };
    const rescaledRecords = [];
    const clk = createCalibratedMonotonicClock(fakeRootUs, null, {
      onRescaleToUs: () => {
        for (const r of rescaledRecords) r.tMono = Number((r.tMono / 1000).toFixed(3));
      },
    });
    rescaledRecords.push({ t: mockWallMs, tMono: clk.elapsedMs() });
    mockWallMs += 5; mockPerfUs += 5000;
    rescaledRecords.push({ t: mockWallMs, tMono: clk.elapsedMs() });
    mockWallMs += 20; mockPerfUs += 20000; // wallDelta=25ms >= 10ms -> calibrates to us!
    rescaledRecords.push({ t: mockWallMs, tMono: clk.elapsedMs() });
    assert.equal(clk.getInfo().rawUnit, 'us');
    assert.equal(clk.getInfo().divisor, 1000);
    assert.equal(clk.getInfo().method, 'wall-clock-calibrated');
    assert.equal(rescaledRecords[1].tMono, 5);
    assert.equal(rescaledRecords[2].tMono, 25);

    // Epoch-microsecond wx.getPerformance().now() calibrates immediately at init!
    const epochClk = createCalibratedMonotonicClock(
      { Date: { now: () => mockWallMs } },
      { getPerformance: () => ({ now: () => mockWallMs * 1000 }) }
    );
    assert.equal(epochClk.getInfo().source, 'wx.getPerformance.now');
    assert.equal(epochClk.getInfo().rawUnit, 'us');
    assert.equal(epochClk.getInfo().divisor, 1000);
    assert.equal(epochClk.getInfo().method, 'magnitude-epoch-us');

    // Stage0MiniGameHost in runtime.js also calibrates microsecond performance.now() and rescales early startup phases!
    let hostWall = Date.now();
    let hostPerfUs = 0;
    const hostLogs = [];
    const host = new Stage0MiniGameHost(
      {
        Date: { now: () => hostWall },
        performance: { now: () => hostPerfUs },
        WXWebAssembly: {},
        console: { log: s => hostLogs.push(String(s)), warn: s => hostLogs.push(String(s)), error: s => hostLogs.push(String(s)) },
      },
      {
        api: {
          createCanvas: () => ({}),
          loadSubpackage: () => {},
          getFileSystemManager: () => ({}),
        },
      }
    );
    host.log = s => hostLogs.push(String(s));
    host.bootOriginMs = host.monotonicNowMs();
    host.beginPhase('js_entry');
    hostWall += 4; hostPerfUs += 4000;
    host.endPhase('js_entry');
    hostWall += 50; hostPerfUs += 50000;
    host.startupMilestonesMs.firstFrameMs = host.elapsedSinceBootMs();
    hostWall += 10; hostPerfUs += 10000;
    host.startupMilestonesMs.queueFreeMs = host.elapsedSinceBootMs();
    host.emitStartupTimelineIfReady();
    const tlLine = hostLogs.find(l => l.startsWith('GODOTCSX_STARTUP_TIMELINE='));
    assert(tlLine, 'Expected GODOTCSX_STARTUP_TIMELINE from calibrated Stage0MiniGameHost');
    const tlObj = JSON.parse(tlLine.slice('GODOTCSX_STARTUP_TIMELINE='.length));
    assert.equal(tlObj.clockUnit, 'us->ms');
    assert.equal(tlObj.clockDivisor, 1000);
    assert.equal(tlObj.phases.js_entry.durationMs, 4);
    assert.equal(tlObj.milestonesMs.firstFrameMs, 54);
    assert.equal(tlObj.milestonesMs.queueFreeMs, 64);
    assert(hostLogs.some(l => l.includes('GODOTCSX_CLOCK_CALIBRATION') && l.includes('raw_unit=us') && l.includes('divisor=1000')));

    // Full panel export recorded under microsecond clock imports cleanly with zero wall/mono divergence (closes b3)!
    let pWall = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000;
    let pPerfUs = 1000;
    const pRoot = { Date: { now: () => pWall }, performance: { now: () => pPerfUs }, requestAnimationFrame: () => 0 };
    const pReg = {};
    const pApi = {
      getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
      getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
      getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
      createCanvas: () => ({ getContext: () => null }),
      onTouchStart: fn => { pReg.start = fn; },
      onTouchMove: fn => { pReg.move = fn; },
      onTouchEnd: fn => { pReg.end = fn; },
      onTouchCancel: fn => { pReg.cancel = fn; },
      setClipboardData: ({ data, success }) => { pReg.clip = data; if (success) success(); },
    };
    const savedConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    try {
      const panel = installAndroidAcceptancePanel({
        root: pRoot,
        api: pApi,
        sessionId: 'sess-p2clock',
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        silentUi: true,
      });
      const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-p2clock', platform: 'android', sdkVersion: '3.18.1' });
      for (const l of baseLines) {
        if (l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) continue;
        pWall += 10; pPerfUs += 10000;
        console.log(l);
      }

      // 2. P2 #2: Button triggers ONLY on touchend inside the SAME button (closes b6)!
      const forwarded = [];
      pApi.onTouchStart(ev => forwarded.push(ev));
      pApi.onTouchMove(ev => forwarded.push(ev));
      pApi.onTouchEnd(ev => forwarded.push(ev));
      pApi.onTouchCancel(ev => forwarded.push(ev));
      const noBtn = panel.getLayout().buttons.find(b => b.id === 'heard_no');
      const yesBtn = panel.getLayout().buttons.find(b => b.id === 'heard_yes');
      // 2a. touchstart alone MUST NOT trigger decision!
      pReg.start({ changedTouches: [{ identifier: 1, clientX: noBtn.x + noBtn.w / 2, clientY: noBtn.y + noBtn.h / 2 }] });
      assert.equal(panel.tracker.state.audibleDecision, 'pending', 'touchstart alone must NOT trigger button');
      // 2b. drag outside + touchend MUST NOT trigger!
      pReg.move({ changedTouches: [{ identifier: 1, clientX: 20, clientY: 20 }] });
      pReg.end({ changedTouches: [{ identifier: 1, clientX: 20, clientY: 20 }] });
      assert.equal(panel.tracker.state.audibleDecision, 'pending', 'touchend outside button must NOT trigger');
      // 2c. touchstart + touchcancel (bottom-edge swipe) MUST NOT trigger!
      pReg.start({ changedTouches: [{ identifier: 2, clientX: noBtn.x + noBtn.w / 2, clientY: noBtn.y + noBtn.h / 2 }] });
      pReg.cancel({ changedTouches: [{ identifier: 2, clientX: noBtn.x + noBtn.w / 2, clientY: noBtn.y + noBtn.h / 2 }] });
      assert.equal(panel.tracker.state.audibleDecision, 'pending', 'touchcancel must NOT trigger');
      // 2d. touchstart + touchend inside [听到了] DOES trigger!
      pReg.start({ changedTouches: [{ identifier: 3, clientX: yesBtn.x + yesBtn.w / 2, clientY: yesBtn.y + yesBtn.h / 2 }] });
      assert.equal(panel.tracker.state.audibleDecision, 'pending');
      pReg.end({ changedTouches: [{ identifier: 3, clientX: yesBtn.x + yesBtn.w / 2, clientY: yesBtn.y + yesBtn.h / 2 }] });
      assert.equal(panel.tracker.state.audibleDecision, 'yes', 'touchend inside SAME button must trigger');
      assert.equal(forwarded.length, 0, 'Panel button touches must not leak to game');

      pReg.clips = [];
      pApi.setClipboardData = ({ data, success }) => { pReg.clips.push(data); if (success) success(); };
      // Export all chunks & import under microsecond clock -> passes wall/mono divergence check cleanly!
      const firstExport = panel.handleExportClick();
      for (let c = 1; c < firstExport.total; c++) panel.handleExportClick();
      const clipFile = path.join(workDir, 'us-clock-export.txt');
      fs.writeFileSync(clipFile, pReg.clips.join('\n\n'), 'utf8');
      const imp = importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: clipFile,
        targetEnvironment: 'android-device',
      });
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.sourceEnvelope.clockInfo.rawUnit, 'us');
      // P2 Other #2: Panel MUST log a final calibrated GODOTCSX_PANEL_CLOCK_CALIBRATION line after calibration completes!
      const calLines = panel.records.map(r => r.text).filter(t => t.startsWith('GODOTCSX_PANEL_CLOCK_CALIBRATION '));
      assert(calLines.some(l => l.includes('calibrated=false') && l.includes('method=provisional-ms')), `Expected initial provisional clock log, got: ${JSON.stringify(calLines)}`);
      assert(calLines.some(l => l.includes('calibrated=true') && l.includes('raw_unit=us') && l.includes('method=wall-clock-calibrated')), `Expected final calibrated clock log, got: ${JSON.stringify(calLines)}`);
      assert.equal(imp.sourceEnvelope.clockInfo.divisor, 1000);
    } finally {
      console.log = savedConsole.log;
      console.info = savedConsole.info;
      console.warn = savedConsole.warn;
      console.error = savedConsole.error;
    }

    // 3. P2 #3: Dirty-only GL texture upload + <= 4 Hz redraw throttle
    let rClock = 1000;
    const mockCtx2d = {
      save() {}, scale() {}, clearRect() {}, fillRect() {}, strokeRect() {}, fillText() {}, restore() {},
      fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '', textBaseline: '',
    };
    const mockGl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      CURRENT_PROGRAM: 5, ARRAY_BUFFER_BINDING: 6, ACTIVE_TEXTURE: 7, FRAMEBUFFER_BINDING: 8,
      VIEWPORT: 9, BLEND: 10, DEPTH_TEST: 11, CULL_FACE: 12, SCISSOR_TEST: 13, STENCIL_TEST: 14,
      BLEND_SRC_RGB: 15, BLEND_DST_RGB: 16, BLEND_SRC_ALPHA: 17, BLEND_DST_ALPHA: 18,
      UNPACK_FLIP_Y_WEBGL: 19, FRAMEBUFFER: 20, TEXTURE0: 21, TEXTURE_BINDING_2D: 22, TEXTURE_2D: 23,
      TEXTURE_MIN_FILTER: 24, LINEAR: 25, TEXTURE_MAG_FILTER: 26, TEXTURE_WRAP_S: 27, CLAMP_TO_EDGE: 28,
      TEXTURE_WRAP_T: 29, RGBA: 30, UNSIGNED_BYTE: 31, ARRAY_BUFFER: 32, STREAM_DRAW: 33, FLOAT: 34, TRIANGLE_STRIP: 35,
      drawingBufferWidth: 390, drawingBufferHeight: 844,
      createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
      createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true,
      createBuffer: () => ({}), createTexture: () => ({}), getAttribLocation: () => 0, getUniformLocation: () => ({}),
      getParameter: k => (k === 9 ? [0, 0, 390, 844] : 0), isEnabled: () => false,
      bindFramebuffer() {}, viewport() {}, disable() {}, enable() {}, blendFuncSeparate() {},
      activeTexture() {}, bindTexture() {}, pixelStorei() {}, texParameteri() {}, texImage2D() {},
      useProgram() {}, bindBuffer() {}, bufferData() {}, enableVertexAttribArray() {}, vertexAttribPointer() {},
      uniform1i() {}, drawArrays() {}, disableVertexAttribArray() {},
    };
    let createCanvasCalls = 0;
    const glApi = {
      getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
      getDeviceInfo: () => ({ platform: 'android' }),
      getAppBaseInfo: () => ({ SDKVersion: '3.18.1' }),
      createCanvas: () => {
        createCanvasCalls++;
        if (createCanvasCalls === 1) return { getContext: () => mockGl };
        return { width: 0, height: 0, getContext: () => mockCtx2d };
      },
      onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
    };
    const glRoot = { Date: { now: () => rClock }, performance: { now: () => rClock }, requestAnimationFrame: () => 0 };
    const savedConsole2 = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    try {
      const glPanel = installAndroidAcceptancePanel({ root: glRoot, api: glApi, sessionId: 'sess-p2gl', silentUi: true });
      const primary = glApi.createCanvas();
      primary.getContext('webgl');
      // 20 frames with no changes -> ONLY 1 redraw and ONLY 1 texImage2D upload!
      for (let f = 0; f < 20; f++) {
        rClock += 16;
        glPanel._compositeNow();
      }
      const statsIdle = glPanel.getRenderStats();
      assert.equal(statsIdle.compositeCount, 20);
      assert.equal(statsIdle.redrawCount, 1, `Expected 1 redraw across 20 idle frames, got ${statsIdle.redrawCount}`);
      assert.equal(statsIdle.textureUploadCount, 1, `Expected 1 texImage2D upload across 20 idle frames, got ${statsIdle.textureUploadCount}`);

      // Burst of 40 log lines within 80ms -> throttled (0 extra redraws before 250ms interval!)
      for (let b = 0; b < 40; b++) {
        rClock += 2;
        console.log(`burst line ${b}`);
        glPanel._compositeNow();
      }
      const statsBurst = glPanel.getRenderStats();
      assert.equal(statsBurst.redrawCount, 2, `Expected throttled redraw count <= 2 during 80ms burst, got ${statsBurst.redrawCount}`);
      assert.equal(statsBurst.textureUploadCount, 2);

      // Advance 300ms -> next composite performs 1 redraw + 1 upload!
      rClock += 300;
      glPanel._compositeNow();
      const statsAfter = glPanel.getRenderStats();
      assert.equal(statsAfter.redrawCount, 3);
      assert.equal(statsAfter.textureUploadCount, 3);
    } finally {
      console.log = savedConsole2.log;
      console.info = savedConsole2.info;
      console.warn = savedConsole2.warn;
      console.error = savedConsole2.error;
    }

    // 4. P2 #5: Offline RFC 8032 Ed25519 tweetnacl self-test reports exact loadPath!
    const selfTest = runTweetNaclSelfTest();
    assert.equal(selfTest.ok, true);
    assert.equal(selfTest.validSignatureAccepted, true);
    assert.equal(selfTest.tamperedSignatureRejected, true);
    assert.equal(selfTest.vector, 'rfc8032-ed25519-test1');
    assert(typeof selfTest.loadPath === 'string' && selfTest.loadPath.length > 0);
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  // Verify R5 real-device multi-chunk export paste round-trip across clipboard, keyboard fallback, and frozen wx degraded mode!
  // Plus confirm README commands parse cleanly against run-stage1-013.ps1 parameters.
});

test('STAGE1-013 R5: real-device paste round-trip keeps frozen snapshot across hide/show + new touch/audio logs in clipboard, keyboard-fallback, and frozen-wx degraded modes', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r5-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'fflate-0.8.2.umd.min.js'));
  const dprMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'data-patch-runtime.js'));
  try {
    const sessionId = 'sess-r5roundtrip';
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'android', sdkVersion: '3.18.1' });
    const filler = Array.from({ length: 40 }, (_, k) => `GODOTCSX_NOTE seq=${k} msg=short_gesture_sample_${crypto.createHash('md5').update(String(k)).digest('hex')}`);
    const makeRoundTripLogs = cycle => [
      `GODOTCSX_HOST_LIFECYCLE seq=${100 + cycle * 2} phase=hide cycle=${cycle} source=wx-platform visibility=hidden hidden=true canceled_touches=0 active_after=0`,
      'GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005',
      ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_out cycle=${cycle} frame=${900 + cycle} active_touches=0 starts=9`),
      `GODOTCSX_HOST_LIFECYCLE seq=${101 + cycle * 2} phase=show cycle=${cycle} source=wx-platform visibility=visible hidden=false active_touches=0`,
      'GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004',
      ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_in cycle=${cycle} frame=${901 + cycle} active_touches=0 starts=9`),
      ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_POST_RESUME_FRAME script=${s} instance=1 cycle=${cycle} frame=${903 + cycle} post_resume_frames=1 active_touches=0 starts=9`),
      `GODOTCSX_HOST_TOUCH seq=${50 + cycle} phase=start source=wx-platform id=${300 + cycle} css=180,520 canvas=540,1560 dpr=3x3 active=1 primary=${300 + cycle} batch=${30 + cycle}:1/1 reason=platform`,
      `GODOTCSX_HOST_AUDIO seq=${60 + cycle} action=cb_play source=callback status=playing reason=none state=playing active_instances=1 overlap_prevented=false op_id=${cycle} ctx_gen=1 latency_ms=2.0 src=assets/stage1-test-cue.wav audible_verified=false`,
    ];

    function runRoundTripScenario({ clipboardOk, frozen }) {
      const logs = [];
      const st = { clipboardWrites: [], keyboards: [], modals: [], sheets: [], toasts: [], onShow: [], timers: [] };
      const rawApi = {
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
        createCanvas: () => ({ getContext: () => null }),
        onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
        onShow: cb => st.onShow.push(cb),
        setClipboardData: o => {
          if (clipboardOk) { st.clipboardWrites.push(o.data); if (o.success) o.success({ errMsg: 'setClipboardData:ok' }); }
          else if (o.fail) o.fail({ errno: 1026, errMsg: 'setClipboardData:fail please go to mp to announce your privacy usage' });
        },
        showKeyboard: o => {
          assert.equal(o.confirmHold, false, 'confirmHold must be false');
          st.keyboards.push(o.defaultValue);
          if (o.success) o.success({ errMsg: 'showKeyboard:ok' });
        },
        hideKeyboard: () => {},
        showModal: o => { st.modals.push(o); },
        showActionSheet: o => { st.sheets.push(o); },
        showToast: o => { st.toasts.push(o); },
      };
      const api = frozen ? Object.freeze(rawApi) : rawApi;
      const sandbox = vm.createContext({
        console: {
          log: (...a) => logs.push(a.join(' ')),
          info: (...a) => logs.push(a.join(' ')),
          warn: (...a) => logs.push(a.join(' ')),
          error: (...a) => logs.push(a.join(' ')),
        },
        setTimeout: fn => { st.timers.push(fn); return st.timers.length; },
        clearTimeout: () => {},
        Date,
        performance,
        Uint8Array,
        Float32Array,
        TextEncoder,
        TextDecoder,
      });
      const mod = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, sandbox)(mod, mod.exports);
      const panel = mod.exports.installAndroidAcceptancePanel({
        root: { Date, performance, requestAnimationFrame: () => 0 },
        api,
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        maxChunkChars: 3000,
        silentUi: false,
        fflate: fflateMod,
        dataPatchRuntime: dprMod,
      });
      const flushTimers = () => {
        while (st.timers.length) {
          const fn = st.timers.shift();
          fn();
        }
      };
      const feed = arr => {
        for (const l of arr) {
          if (l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) continue;
          sandbox.console.log(l);
        }
      };
      feed(baseLines);
      feed(filler);
      flushTimers(); // drain initial degraded notice modal if any

      if (frozen) {
        assert.equal(panel.hookResults.degraded, true);
        for (const cb of st.onShow) cb();
        flushTimers();
        assert(st.sheets.length >= 1, 'Degraded menu must open on 3rd show');
        st.sheets[st.sheets.length - 1].success({ tapIndex: 1 }); // 听到了
        st.sheets[st.sheets.length - 1].success({ tapIndex: 3 }); // 导出记录 (chunk 1)
      } else {
        panel.handleAudibleClick(true);
        panel.handleExportClick(); // chunk 1
      }

      const exportedList = () => (clipboardOk ? st.clipboardWrites : st.keyboards);
      assert.equal(exportedList().length, 1);

      // Post-copy modal MUST only have "知道了" and NEVER overwrite clipboard on confirm!
      if (clipboardOk) {
        const modal1 = st.modals[st.modals.length - 1];
        assert(modal1 && modal1.showCancel === false && modal1.confirmText === '知道了', `Unexpected post-copy modal: ${JSON.stringify(modal1)}`);
        if (typeof modal1.success === 'function') modal1.success({ confirm: true, cancel: false });
        assert.equal(st.clipboardWrites.length, 1, 'Modal confirm MUST NOT copy next chunk before user pastes');
      }

      // Loop remaining chunks with REAL paste round-trips (hide/show + cycle 4,5,6 + new touch + new audio + onShow) between EVERY chunk!
      let cycle = 4;
      while (panel.hasPendingChunks()) {
        const sheetsBefore = st.sheets.length;
        const toastsBefore = st.toasts.length;
        feed(makeRoundTripLogs(cycle));
        for (const cb of st.onShow) cb();
        flushTimers();
        if (frozen) {
          assert(st.sheets.length > sheetsBefore, `Degraded menu must reopen on foreground return for cycle ${cycle}`);
          const latestSheet = st.sheets[st.sheets.length - 1];
          assert(/复制第\s*\d+\/\d+\s*段/.test(latestSheet.itemList[0]), `Item 0 must copy next chunk, got: ${latestSheet.itemList[0]}`);
          latestSheet.success({ tapIndex: 0 });
        } else {
          assert(st.toasts.length > toastsBefore, `Foreground return must prompt next chunk copy on cycle ${cycle}`);
          assert(logs.some(l => l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_RESUME_PROMPT ')));
          panel.handleExportClick();
        }
        cycle++;
      }

      const copied = exportedList();
      assert(copied.length >= 3, `Expected >= 3 chunks, got ${copied.length}`);
      const shas = copied.map(txt => /sha256=([0-9a-f]{64})/.exec(txt)[1]);
      assert(shas.every(s => s === shas[0]), `All chunks across paste round-trips must share one SHA-256: ${shas.join(', ')}`);

      // Zero-edit import of pasted chunks (with realistic chat noise & reverse order) MUST PASS!
      const pastedFile = path.join(workDir, `r5-${clipboardOk ? 'clip' : 'kb'}-${frozen ? 'frozen' : 'normal'}.txt`);
      const noisyPasted = copied.slice().reverse().map((c, idx) => `我 21:0${idx}\r\n${c}`).join('\r\n\r\n');
      fs.writeFileSync(pastedFile, noisyPasted, 'utf8');
      const imp = importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pastedFile,
        targetEnvironment: 'android-device',
      });
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verdicts.audibleHumanConfirmationStatus, 'confirmed');
      if (frozen) assert.equal(imp.sourceEnvelope.hookStatus.degraded, true);
      return { panel, st, logs, firstSha: shas[0] };
    }

    // Cover all 3 modes required by R5 #5
    const normalRes = runRoundTripScenario({ clipboardOk: true, frozen: false });
    runRoundTripScenario({ clipboardOk: false, frozen: false });
    runRoundTripScenario({ clipboardOk: true, frozen: true });

    // Also verify explicit "重新导出" & audible change invalidate previous chunks and start fresh from 1/n!
    const { panel: pReset, st: stReset, logs: logsReset } = normalRes;
    const first = pReset.handleExportClick(); // start a fresh multi-chunk export (part 1/n)
    assert.equal(first.part, 1);
    assert(pReset.hasPendingChunks());
    const reexportRes = pReset.handleRestartExportClick(); // explicit re-export -> fresh snapshot from 1/n
    assert.equal(reexportRes.part, 1);
    assert(logsReset.some(l => l.includes('GODOTCSX_ACCEPTANCE_PANEL_EXPORT_RESET reason=operator_reexport')));
    const reModal = stReset.modals[stReset.modals.length - 1];
    assert(reModal && reModal.content.includes('之前发出的分段均已作废'), 'Re-export UI must explicitly state previous chunks are invalidated');

    // Changing audible decision mid-export invalidates frozen snapshot and notifies UI!
    pReset.handleAudibleClick(false);
    assert.equal(pReset.hasPendingChunks(), false);
    assert(logsReset.some(l => l.includes('GODOTCSX_ACCEPTANCE_PANEL_EXPORT_RESET reason=audible_changed')));
    const audModal = stReset.modals[stReset.modals.length - 1];
    assert(audModal && audModal.content.includes('作废'), 'Audible change mid-export must notify user previous chunks are invalidated');
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R7: manual-lifecycle allows extra pass-through cycles while enforcing >=3 qualified cycles, per-cycle integrity, strict event-injection, and panel item #7', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r7-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'fflate-0.8.2.umd.min.js'));
  const dprMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'data-patch-runtime.js'));
  try {
    const sessionId = 'sess-r7manual';
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'android', sdkVersion: '3.18.1' });
    const filler = Array.from({ length: 40 }, (_, k) => `GODOTCSX_NOTE seq=${k} msg=short_gesture_sample_${crypto.createHash('md5').update(String(k)).digest('hex')}`);
    const makeNoTouchCycle = (c, { dropFocusIn = false, dropPostFrames = false, addCrashAfter = false, source = 'wx-platform' } = {}) => {
      const out = [
        `GODOTCSX_HOST_LIFECYCLE seq=${2 * c - 1} phase=hide cycle=${c} source=${source} visibility=hidden hidden=true canceled_touches=0 active_after=0`,
        'GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005',
        ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_out cycle=${c} frame=${900 + c * 10} active_touches=0 starts=9`),
        `GODOTCSX_HOST_LIFECYCLE seq=${2 * c} phase=show cycle=${c} source=${source} visibility=visible hidden=false active_touches=0`,
      ];
      if (!dropFocusIn) {
        out.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004');
        for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) {
          out.push(`GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_in cycle=${c} frame=${900 + c * 10} active_touches=0 starts=9`);
        }
      }
      if (!dropPostFrames) {
        for (const prf of [1, 3]) {
          for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) {
            out.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=${s} instance=1 cycle=${c} frame=${902 + c * 10 + prf} post_resume_frames=${prf} active_touches=0 starts=9`);
          }
        }
      }
      if (addCrashAfter) {
        out.push('GODOTCSX_MINIGAME=FAIL RuntimeError: crash after pass-through resume');
      }
      return out;
    };

    function bootPanel(initialLines = [...baseLines, ...filler]) {
      const st = { writes: [], modals: [], onShow: [], toasts: [] };
      const api = {
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
        createCanvas: () => ({ getContext: () => null }),
        onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
        onShow: cb => st.onShow.push(cb),
        setClipboardData: o => { st.writes.push(o.data); if (o.success) o.success({ errMsg: 'setClipboardData:ok' }); },
        showModal: o => st.modals.push(o),
        showToast: o => st.toasts.push(o),
      };
      const ctx = vm.createContext({ console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout, clearTimeout, Date, performance, Uint8Array, Float32Array, TextEncoder, TextDecoder });
      const mod = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, ctx)(mod, mod.exports);
      const panel = mod.exports.installAndroidAcceptancePanel({
        root: { Date, performance, requestAnimationFrame: () => 0 },
        api,
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        maxChunkChars: 3000,
        silentUi: false,
        fflate: fflateMod,
        dataPatchRuntime: dprMod,
      });
      const feed = arr => { for (const l of arr) if (!l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) ctx.console.log(l); };
      feed(initialLines);
      return { panel, st, feed };
    }

    function importChunks(chunks, name) {
      const p = path.join(workDir, `${name}.txt`);
      fs.writeFileSync(p, chunks.join('\n\n'), 'utf8');
      return importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: p, targetEnvironment: 'android-device' });
    }

    // Positive 1 (c4): copy chunk 1 -> paste round-trip (cycle 4, no canvas tap) -> re-export -> copy all chunks -> import PASSES!
    {
      const { panel, st, feed } = bootPanel();
      panel.handleAudibleClick(true);
      panel.handleExportClick(); // A1
      feed(makeNoTouchCycle(4));
      panel.triggerButton('reexport'); // B1 (A void)
      let cyc = 5;
      while (panel.hasPendingChunks()) {
        feed(makeNoTouchCycle(cyc++));
        panel.handleExportClick();
      }
      const imp = importChunks(st.writes, 'r7-c4');
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verdicts.audibleHumanConfirmationStatus, 'confirmed');
      assert.equal(imp.verified.resumeChain.qualifiedPostResumeTouchCycles, 3);
      assert.equal(imp.verified.resumeChain.passThroughNoTouchCycles, 1);
      assert.equal(imp.importInfo.chunkTransferInfo.ignoredExportGroups.length, 1);
    }

    // Positive 2 (c5): copy chunk 1 -> paste round-trip (cycle 4) -> change audible to [没听到] -> export all -> import PASSES (audible=failed)!
    {
      const { panel, st, feed } = bootPanel();
      panel.handleAudibleClick(true);
      panel.handleExportClick(); // A1
      feed(makeNoTouchCycle(4));
      panel.handleAudibleClick(false);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      const imp = importChunks(st.writes, 'r7-c5');
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verdicts.audibleHumanConfirmationStatus, 'failed');
      assert.equal(imp.verified.resumeChain.qualifiedPostResumeTouchCycles, 3);
      assert.equal(imp.verified.resumeChain.passThroughNoTouchCycles, 1);
    }

    // Positive 3 (c8): extra hide/show cycle 4 before export (lock screen/call, no canvas tap) -> import PASSES!
    {
      const { panel, st, feed } = bootPanel();
      feed(makeNoTouchCycle(4));
      panel.handleAudibleClick(true);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      const imp = importChunks(st.writes, 'r7-c8');
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verified.resumeChain.completedCycles, 4);
      assert.equal(imp.verified.resumeChain.qualifiedPostResumeTouchCycles, 3);
      assert.equal(imp.verified.resumeChain.passThroughNoTouchCycles, 1);
    }

    // Panel Item #7 counts ONLY qualified resume cycles (hide + show + post-resume frames + completed canvas tap)!
    // Strip cycle 3's post-resume canvas touch (keep cycle 3 hide/show/focus_in/post_resume_frames).
    const c3ShowIdx = baseLines.findIndex(l => /^GODOTCSX_HOST_LIFECYCLE .*phase=show cycle=3/.test(l));
    const c3TouchStartIdx = baseLines.findIndex((l, idx) => idx > c3ShowIdx && l.startsWith('GODOTCSX_HOST_TOUCH '));
    const twoQualifiedOneNoTouch = baseLines.slice(0, c3TouchStartIdx);
    {
      const { panel, st } = bootPanel(twoQualifiedOneNoTouch);
      assert.equal(panel.tracker.state.resumeCyclesCompleted, 3, 'Raw post-resume frame cycle count is 3');
      assert.equal(panel.tracker.state.qualifiedResumeCycles, 2, 'Qualified cycle count MUST stay 2 when cycle 3 had no canvas tap');
      const row7 = panel.getChecklistRows().find(r => r.id === 'resume');
      assert.equal(row7.status, 'progress', 'Panel item #7 must NOT turn green with only 2 qualified cycles');
      assert(row7.label.includes('(2/3)'), `Expected (2/3) in item #7 label, got: ${row7.label}`);
      assert.equal(panel.isPreExportChecklistComplete(), false);

      // Negative 1: exporting with 2 qualified cycles + 1 no-touch cycle MUST BE REJECTED!
      panel.handleAudibleClick(true);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      assert.throws(
        () => importChunks(st.writes, 'r7-neg-2qual'),
        /Expected at least 3 resume cycles with completed post-resume canvas touch.*got 2 qualified \(1 pass-through/i
      );
    }

    // Negative 2a: pass-through cycle 4 missing focus_in -> REJECTED!
    {
      const { panel, st, feed } = bootPanel();
      feed(makeNoTouchCycle(4, { dropFocusIn: true }));
      panel.handleAudibleClick(true);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      assert.throws(() => importChunks(st.writes, 'r7-neg-no-focusin'), /Cycle 4:.*WINDOW_EVENT_FOCUS_IN|focus_in/i);
    }

    // Negative 2b: pass-through cycle 4 missing post-resume frames -> REJECTED!
    {
      const { panel, st, feed } = bootPanel();
      feed(makeNoTouchCycle(4, { dropPostFrames: true }));
      panel.handleAudibleClick(true);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      assert.throws(() => importChunks(st.writes, 'r7-neg-no-frames'), /Cycle 4:.*NO post-resume script frames/i);
    }

    // Negative 3: crash after pass-through cycle 4 -> REJECTED!
    {
      const { panel, st, feed } = bootPanel();
      feed(makeNoTouchCycle(4, { addCrashAfter: true }));
      panel.handleAudibleClick(true);
      const first = panel.handleExportClick();
      for (let p = 1; p < first.total; p++) panel.handleExportClick();
      assert.throws(() => importChunks(st.writes, 'r7-neg-crash'), /fatal|GODOTCSX_MINIGAME=FAIL/i);
    }

    // Event-injection strictness preserved: cycle 4 missing post-resume touch under event-injection MUST STILL BE REJECTED!
    const eventInjLines = baseLines
      .map(l => l.replace(/source=wx-platform/g, 'source=event-injection'))
      .concat(makeNoTouchCycle(4, { source: 'event-injection' }));
    assert.throws(
      () => verifyBackgroundResumeChain(eventInjLines, {
        minCycles: 3,
        requirePostResumeTouch: true,
        allowUntouchedExtraCycles: false,
        expectedSource: 'event-injection',
      }),
      /Cycle 4: missing completed post-resume touch interaction/i
    );
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R8: degraded menu opens only after all 8 pre-export items complete under realistic onShow-before-logs order and completes full multi-chunk import', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r8-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'fflate-0.8.2.umd.min.js'));
  const dprMod = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'data-patch-runtime.js'));
  try {
    const sessionId = 'sess-r8degraded';
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId, platform: 'android', sdkVersion: '3.18.1' });
    const filler = Array.from({ length: 40 }, (_, k) => `GODOTCSX_NOTE seq=${k} msg=short_gesture_sample_${crypto.createHash('md5').update(String(k)).digest('hex')}`);
    const makeNoTouchCycle = c => [
      `GODOTCSX_HOST_LIFECYCLE seq=${2 * c - 1} phase=hide cycle=${c} source=wx-platform visibility=hidden hidden=true canceled_touches=0 active_after=0`,
      'GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005',
      ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_out cycle=${c} frame=${900 + c * 10} active_touches=0 starts=9`),
      `GODOTCSX_HOST_LIFECYCLE seq=${2 * c} phase=show cycle=${c} source=wx-platform visibility=visible hidden=false active_touches=0`,
      'GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004',
      ...['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_in cycle=${c} frame=${900 + c * 10} active_touches=0 starts=9`),
      ...[1, 3].flatMap(prf => ['MyCSharpNode', 'HudPanelNode', 'GameStateNode'].map(s => `GODOTCSX_CSHARP_POST_RESUME_FRAME script=${s} instance=1 cycle=${c} frame=${902 + c * 10 + prf} post_resume_frames=${prf} active_touches=0 starts=9`)),
    ];

    function makeFrozenHarness() {
      const st = { writes: [], modals: [], sheets: [], onShow: [], timers: new Map(), nextTimerId: 1 };
      const api = Object.freeze({
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Xiaomi', model: '23127PN0CC' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1' }),
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
        createCanvas: () => ({ getContext: () => null }),
        onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
        onShow: cb => st.onShow.push(cb),
        setClipboardData: o => { st.writes.push(o.data); if (o.success) o.success({ errMsg: 'setClipboardData:ok' }); },
        showModal: o => st.modals.push(o),
        showActionSheet: o => st.sheets.push(o),
        showToast: () => {},
      });
      const ctx = vm.createContext({
        console: { log() {}, info() {}, warn() {}, error() {} },
        setTimeout: fn => { const id = st.nextTimerId++; st.timers.set(id, fn); return id; },
        clearTimeout: id => { st.timers.delete(id); },
        Date, performance, Uint8Array, Float32Array, TextEncoder, TextDecoder,
      });
      const mod = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, ctx)(mod, mod.exports);
      const panel = mod.exports.installAndroidAcceptancePanel({
        root: { Date, performance, requestAnimationFrame: () => 0 },
        api,
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        maxChunkChars: 3000,
        silentUi: false,
        fflate: fflateMod,
        dataPatchRuntime: dprMod,
      });
      const flushTimers = () => {
        for (const [id, fn] of [...st.timers.entries()]) {
          st.timers.delete(id);
          fn();
        }
      };
      const feed = arr => { for (const l of arr) if (!l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) ctx.console.log(l); };
      flushTimers(); // drain initial 1500ms degraded notice modal
      return { panel, st, feed, flushTimers };
    }

    // 1. Realistic order (onShow fires BEFORE runtime show logs): menu MUST NOT open at show 1, 2, or 3 (before cycle 3 tap),
    //    and MUST open once cycle 3's completed canvas tap finishes all 8 pre-export items!
    {
      const { panel, st, feed, flushTimers } = makeFrozenHarness();
      assert.equal(panel.hookResults.degraded, true);
      const menuAtShow = {};
      for (const l of baseLines) {
        const m = /^GODOTCSX_HOST_LIFECYCLE .*phase=show cycle=(\d+)/.exec(l);
        if (m) {
          const before = st.sheets.length;
          for (const cb of st.onShow) cb();
          feed([l]);
          flushTimers();
          menuAtShow[m[1]] = st.sheets.length > before;
          continue;
        }
        feed([l]);
      }
      assert.deepEqual(menuAtShow, { '1': false, '2': false, '3': false }, 'Menu must NOT open before cycle 3 post-resume canvas tap');
      assert.equal(panel.isPreExportChecklistComplete(), true, 'All 8 pre-export items complete after cycle 3 tap');
      assert.equal(st.sheets.length, 0, 'Pending 400ms timer not yet flushed');
      flushTimers();
      assert.equal(st.sheets.length, 1, 'Menu MUST open automatically once all 8 pre-export items complete');
    }

    // 2. If audio has NOT played yet after cycle 3's canvas tap, menu MUST wait until audio cb_play completes (even after a 4th onShow)!
    {
      const { panel, st, feed, flushTimers } = makeFrozenHarness();
      const audioLines = baseLines.filter(l => l.startsWith('GODOTCSX_HOST_AUDIO ') || l.startsWith('GODOTCSX_CSHARP_AUDIO '));
      const withoutAudio = baseLines.filter(l => !l.startsWith('GODOTCSX_HOST_AUDIO ') && !l.startsWith('GODOTCSX_CSHARP_AUDIO '));
      feed(withoutAudio);
      flushTimers();
      assert.equal(panel.tracker.state.qualifiedResumeCycles, 3);
      assert.equal(panel.isPreExportChecklistComplete(), false);
      assert.equal(st.sheets.length, 0, 'Menu must NOT open before test audio completes');
      // Even an extra 4th hide/show must NOT open the menu early!
      const c4 = makeNoTouchCycle(4);
      const s4Idx = c4.findIndex(l => l.includes('phase=show'));
      feed(c4.slice(0, s4Idx));
      for (const cb of st.onShow) cb();
      feed(c4.slice(s4Idx));
      flushTimers();
      assert.equal(st.sheets.length, 0, 'Menu must NOT open on 4th onShow while audio item is still incomplete');
      // Now play test audio -> menu opens!
      feed(audioLines);
      assert.equal(panel.isPreExportChecklistComplete(), true);
      flushTimers();
      assert.equal(st.sheets.length, 1, 'Menu MUST open once final missing audio item completes');
    }

    // 3. Full c9 flow (realistic onShow-before-logs + extra 4th switch -> degraded menu -> all chunks copied across round-trips -> android-device import PASSES)!
    {
      const { panel, st, feed, flushTimers } = makeFrozenHarness();
      for (const l of [...baseLines, ...filler]) {
        const m = /^GODOTCSX_HOST_LIFECYCLE .*phase=show cycle=(\d+)/.exec(l);
        if (m) {
          for (const cb of st.onShow) cb();
          feed([l]);
          flushTimers();
          continue;
        }
        feed([l]);
      }
      // Extra 4th switch (realistic operator returning after completing gestures)
      const c4 = makeNoTouchCycle(4);
      const s4Idx = c4.findIndex(l => l.includes('phase=show'));
      feed(c4.slice(0, s4Idx));
      for (const cb of st.onShow) cb();
      feed(c4.slice(s4Idx));
      flushTimers();
      assert(st.sheets.length >= 1, 'Degraded menu must be open');
      st.sheets[st.sheets.length - 1].success({ tapIndex: 1 }); // 听到了
      st.sheets[st.sheets.length - 1].success({ tapIndex: 3 }); // 导出记录 (chunk 1)
      let cyc = 5;
      while (panel.hasPendingChunks()) {
        const before = st.sheets.length;
        const round = makeNoTouchCycle(cyc++);
        const sIdx = round.findIndex(l => l.includes('phase=show'));
        feed(round.slice(0, sIdx));
        for (const cb of st.onShow) cb();
        feed(round.slice(sIdx));
        flushTimers();
        assert(st.sheets.length > before, `Degraded menu must reopen for chunk return at cycle ${cyc - 1}`);
        assert(/复制第\s*\d+\/\d+\s*段/.test(st.sheets[st.sheets.length - 1].itemList[0]));
        st.sheets[st.sheets.length - 1].success({ tapIndex: 0 });
      }
      const rawFile = path.join(workDir, 'r8-c9.txt');
      fs.writeFileSync(rawFile, st.writes.join('\n\n'), 'utf8');
      const imp = importRawWeChatEvidence({ preflight: fix.preflight, packageDir: fix.pkgDir, rawFilePath: rawFile, targetEnvironment: 'android-device' });
      assert.equal(imp.verified.status, 'passed');
      assert.equal(imp.verdicts.audibleHumanConfirmationStatus, 'confirmed');
      assert.equal(imp.sourceEnvelope.hookStatus.degraded, true);
      assert.equal(imp.verified.resumeChain.qualifiedPostResumeTouchCycles, 3);
      assert.equal(imp.verified.resumeChain.passThroughNoTouchCycles, 1);
    }
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R9: vConsole single-line <=2000-char chunk print, zero self-ingestion, 1000-line evicted vConsole zero-edit import, multi-reexport, missing-part errors, and enableDebug UX/fallback (synthetic only)', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r9-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require('../../minigame/vendor/fflate-0.8.2.umd.min.js');
  const dprMod = require('../../minigame/data-patch-runtime.js');

  try {
    const baseLines = buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r9vc001', platform: 'android', sdkVersion: '3.18.1' });

    // Helper: create isolated VM running android-acceptance-panel.js with configurable enableDebug & wx mode.
    function makeR9Harness({ sessionId = 'sess-r9vc001', enableDebug = null, frozenWx = false, clipboardErrno1026 = false } = {}) {
      const rawConsoleOutput = [];
      const clipboardWrites = [];
      const keyboardWrites = [];
      const modals = [];
      const sheets = [];
      const onShowCbs = [];
      const pendingTimers = [];
      let wallMs = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 120_000;
      let monoMs = 0;

      const appBaseInfo = { version: '8.0.54', SDKVersion: '3.18.1' };
      if (typeof enableDebug === 'boolean') appBaseInfo.enableDebug = enableDebug;

      const wxObj = {
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Synthetic', model: 'SynPhone-01' }),
        getAppBaseInfo: () => appBaseInfo,
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
        createCanvas: () => ({ getContext: () => null }),
        onTouchStart: () => {},
        onTouchMove: () => {},
        onTouchEnd: () => {},
        onTouchCancel: () => {},
        onShow: cb => { onShowCbs.push(cb); },
        setClipboardData: ({ data, success, fail }) => {
          if (clipboardErrno1026) {
            if (fail) fail({ errno: 1026, errMsg: 'setClipboardData:fail privacy restricted' });
            return;
          }
          clipboardWrites.push(data);
          if (success) success();
        },
        showKeyboard: opts => {
          keyboardWrites.push(opts);
          if (opts && opts.success) opts.success({ errMsg: 'showKeyboard:ok', height: 220 });
        },
        hideKeyboard: () => {},
        showModal: opts => { modals.push(opts); },
        showToast: () => {},
        showActionSheet: opts => { sheets.push(opts); },
      };
      if (frozenWx) Object.freeze(wxObj);

      const RealDate = Date;
      class MockDate extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(wallMs);
          else super(...args);
        }
        static now() { return wallMs; }
      }

      const sandbox = vm.createContext({
        console: {
          log: (...a) => rawConsoleOutput.push(a.join(' ')),
          info: (...a) => rawConsoleOutput.push(a.join(' ')),
          warn: (...a) => rawConsoleOutput.push(a.join(' ')),
          error: (...a) => rawConsoleOutput.push(a.join(' ')),
        },
        wx: wxObj,
        Uint8Array,
        Float32Array,
        TextEncoder,
        TextDecoder,
        Date: MockDate,
        performance: { now: () => monoMs },
        requestAnimationFrame: () => 0,
        setTimeout: fn => { pendingTimers.push(fn); return pendingTimers.length; },
        clearTimeout: () => {},
        __GODOTCSX_VENDOR_FFLATE__: fflateMod,
        GodotCSXDataPatch: dprMod,
      });
      sandbox.globalThis = sandbox;
      const box = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, sandbox)(box, box.exports);

      const panel = box.exports.installAndroidAcceptancePanel({
        root: sandbox,
        api: wxObj,
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        silentUi: false,
      });

      const feedLines = lines => {
        for (const l of lines) {
          if (l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_READY')) continue;
          wallMs += 15;
          monoMs += 15;
          sandbox.console.log(l);
        }
      };
      const flushTimers = () => {
        let guard = 0;
        while (pendingTimers.length > 0 && guard++ < 32) {
          const fn = pendingTimers.shift();
          fn();
        }
      };

      return {
        panel,
        sandbox,
        rawConsoleOutput,
        clipboardWrites,
        keyboardWrites,
        modals,
        sheets,
        onShowCbs,
        feedLines,
        flushTimers,
        advanceClock: ms => { wallMs += ms; monoMs += ms; },
      };
    }

    // 1. enableDebug === true: single-line <= 2,000-char chunks printed to rawConsoleLog, zero self-ingestion into panel.records,
    //    NO clipboard write, NO showKeyboard call, exact vConsole modal wording, and repeat export does NOT nest/grow!
    const h1 = makeR9Harness({ sessionId: 'sess-r9vc001', enableDebug: true });
    assert.equal(detectEnableDebug({ getAppBaseInfo: () => ({ enableDebug: true }) }), true);
    assert.equal(detectEnableDebug({ getAppBaseInfo: () => ({ enableDebug: false }) }), false);
    assert.equal(detectEnableDebug({ getAppBaseInfo: () => ({}) }), null);
    assert.equal(h1.panel.enableDebug, true);
    assert(!h1.panel.getTopBannerText().includes(DEBUG_REQUIRED_BANNER));

    h1.feedLines(baseLines);
    // Add synthetic telemetry lines so compressed payload spans multiple <= 2,000-char console chunks (5+ chunks).
    const syntheticFiller = [];
    for (let k = 0; k < 160; k++) {
      syntheticFiller.push(`GODOTCSX_SYNTH_SAMPLE seq=${k} hash=${crypto.createHash('sha256').update(`r9-synth-${k}`).digest('hex')}`);
    }
    h1.feedLines(syntheticFiller);
    h1.panel.handleAudibleClick(true);

    const recordsBeforeExport = h1.panel.records.length;
    const exp1 = h1.panel.handleExportClick();
    assert.equal(exp1.mode, 'vconsole');
    assert.equal(h1.clipboardWrites.length, 0, 'enableDebug=true MUST NOT write clipboard');
    assert.equal(h1.keyboardWrites.length, 0, 'enableDebug=true MUST NOT open showKeyboard');
    assert.equal(h1.panel.hasPendingChunks(), false, 'enableDebug=true prints all chunks at once without pending copy queue');
    assert.equal(h1.panel.tracker.state.lastExportStatus, 'console_export_ok');

    // Exact modal wording check (R9 #4)
    const expModal = h1.modals.find(m => m && typeof m.content === 'string' && m.content.includes('记录已写入调试日志'));
    assert(expModal, 'Expected vConsole post-export modal when enableDebug=true');
    assert(
      expModal.content.includes(`记录已写入调试日志，共 ${exp1.total} 条；请打开 vConsole 导出日志，发到电脑`),
      `Unexpected vConsole modal content: ${expModal.content}`
    );

    // Every emitted chunk is single-line, <= 2,000 chars, complete 1..n, followed by CONSOLE_EXPORT=PASS
    const emittedChunks1 = h1.rawConsoleOutput.filter(l => l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK '));
    const summaryLines1 = h1.rawConsoleOutput.filter(l => l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS'));
    assert(emittedChunks1.length >= 3, `Expected >= 3 console chunks for synthetic workload, got ${emittedChunks1.length}`);
    assert.equal(emittedChunks1.length, exp1.total);
    assert.equal(summaryLines1.length, 1);
    assert(summaryLines1[0].includes(`session=sess-r9vc001`) && summaryLines1[0].includes(`parts=${emittedChunks1.length}`) && summaryLines1[0].includes(`sha256=${exp1.bundle.fullSha256}`));
    for (let i = 0; i < emittedChunks1.length; i++) {
      assert(!/[\r\n]/.test(emittedChunks1[i]), `Console chunk #${i + 1} must be strictly single-line`);
      assert(emittedChunks1[i].length <= MAX_CONSOLE_CHUNK_CHARS, `Console chunk #${i + 1} length ${emittedChunks1[i].length} exceeded ${MAX_CONSOLE_CHUNK_CHARS}`);
      assert(emittedChunks1[i].includes(`part=${i + 1}/${emittedChunks1.length}`), `Console chunk #${i + 1} missing part header`);
    }

    // Zero self-ingestion: panel.records MUST NOT contain any exported chunk or CONSOLE_EXPORT line,
    // and repeating export does NOT nest or grow records!
    assert.equal(h1.panel.records.length, recordsBeforeExport, 'Console chunk printing must NOT append to panel.records');
    assert(!h1.panel.records.some(r => r.text.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK') || r.text.includes('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=')), 'Exported chunks leaked into panel.records');
    assert.equal(h1.panel.tracker.state.fatalCount, 0, 'Exported chunks must not trigger panel fatal detection');

    // 2. Synthetic 1,000-line vConsole ring-buffer file (evicted boot / AOT / first 3 cycles from outer log, chunks intact at tail)
    //    imports ZERO-EDIT via importRawWeChatEvidence(..., { targetEnvironment: 'android-device' })!
    const syntheticNoiseBefore = [];
    for (let n = 0; n < 1200; n++) {
      syntheticNoiseBefore.push(`GODOTCSX_SYNTH_RING_NOISE idx=${n} note=evicts_boot_from_outer_vconsole_buffer`);
    }
    const allSimulatedVConsoleLines = [
      ...h1.rawConsoleOutput.filter(l => !l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK ') && !l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=')),
      ...syntheticNoiseBefore,
      ...emittedChunks1,
      summaryLines1[0],
    ];
    // Trim strictly to the last 1,000 lines just like WeChat Android vConsole ring buffer!
    const last1000Lines = allSimulatedVConsoleLines.slice(-1000);
    assert.equal(last1000Lines.length, 1000);
    assert(!last1000Lines.some(l => l.includes('GODOTCSX_PACKAGE_IDENTITY=')), 'Outer 1000-line ring buffer must have evicted boot lines');
    assert(!last1000Lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS')), 'Outer 1000-line ring buffer must have evicted first-frame line');

    const vconsoleLogContent = `${last1000Lines.map(l => `[log] ${l}`).join('\r\n')}\r\n`;
    const vconsoleFilePath = path.join(workDir, 'vconsole_synthetic_1000.log');
    fs.writeFileSync(vconsoleFilePath, vconsoleLogContent, 'utf8');

    const importedVc = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: vconsoleFilePath,
      targetEnvironment: 'android-device',
    });
    assert.equal(importedVc.importInfo.rawInputFormat, 'chunked-compressed');
    assert.equal(importedVc.importInfo.chunkTransferInfo.sourceContainerFormat, 'vconsole-log');
    assert.equal(importedVc.importInfo.chunkTransferInfo.totalChunks, emittedChunks1.length);
    assert.equal(importedVc.importInfo.chunkTransferInfo.fullSha256, exp1.bundle.fullSha256);
    assert.equal(importedVc.verified.status, 'passed');
    assert.equal(importedVc.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    const summaryVc = summarizeImportedEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      verifiedInputs: [importedVc],
    });
    assert.equal(summaryVc.environments.androidDevice.status, 'passed');

    // 3. Multiple re-exports in one vConsole file (including evicted early chunks of export #1 + complete newer export #2) -> selects newest!
    h1.advanceClock(4000);
    h1.feedLines(['GODOTCSX_SYNTH_AFTER_REEXPORT seq=999']);
    const countBeforeExp2 = h1.rawConsoleOutput.length;
    const exp2 = h1.panel.handleRestartExportClick();
    assert.notEqual(exp2.bundle.fullSha256, exp1.bundle.fullSha256);
    assert.equal(h1.panel.records.length, recordsBeforeExport + 1, 'Re-export must not nest previous export chunks into panel.records');
    const emittedChunks2 = h1.rawConsoleOutput.slice(countBeforeExp2).filter(l => l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK '));
    const summaryLine2 = h1.rawConsoleOutput.slice(countBeforeExp2).find(l => l.startsWith('GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS'));
    assert(emittedChunks2.length >= 3 && summaryLine2);

    const multiReexportVConsole = [
      ...emittedChunks1.slice(1), // partial older export (part 1/n evicted!)
      '[log] GODOTCSX_SYNTH_BETWEEN_EXPORTS',
      ...emittedChunks2,          // complete newer export
      summaryLine2,
    ].map(l => (l.startsWith('[log] ') ? l : `[log] ${l}`)).join('\r\n') + '\r\n';
    const multiVcPath = path.join(workDir, 'vconsole_multi_reexport.log');
    fs.writeFileSync(multiVcPath, multiReexportVConsole, 'utf8');
    const impMulti = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: multiVcPath,
      targetEnvironment: 'android-device',
    });
    assert.equal(impMulti.verified.status, 'passed');
    assert.equal(impMulti.importInfo.chunkTransferInfo.fullSha256, exp2.bundle.fullSha256);
    assert.equal(impMulti.importInfo.chunkTransferInfo.sourceContainerFormat, 'vconsole-log');
    assert.equal(impMulti.importInfo.chunkTransferInfo.ignoredExportGroups.length, 1);
    assert.equal(impMulti.importInfo.chunkTransferInfo.ignoredExportGroups[0].reason, 'incomplete_group_ignored');

    // 4. Missing chunks in vConsole file -> REJECTED with explicit found=k/n and exact missing part numbers!
    const missingTwo = emittedChunks2.filter((_, idx) => idx !== 0 && idx !== emittedChunks2.length - 1);
    const missingVcText = missingTwo.map(l => `[log] ${l}`).join('\r\n') + '\r\n';
    const missingVcPath = path.join(workDir, 'vconsole_missing_parts.log');
    fs.writeFileSync(missingVcPath, missingVcText, 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: missingVcPath,
        targetEnvironment: 'android-device',
      }),
      new RegExp(`found=${missingTwo.length}/${emittedChunks2.length}.*missing=1/${emittedChunks2.length},${emittedChunks2.length}/${emittedChunks2.length}`, 'i')
    );

    // 5. enableDebug === false: top banner warns user to open debug, fallback copy flow runs with <= 4,500 chars!
    const hFalse = makeR9Harness({ sessionId: 'sess-r9dbgfalse', enableDebug: false, clipboardErrno1026: true });
    assert.equal(hFalse.panel.enableDebug, false);
    assert.equal(hFalse.panel.getTopBannerText(), DEBUG_REQUIRED_BANNER);
    hFalse.feedLines(buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r9dbgfalse', platform: 'android', sdkVersion: '3.18.1' }));
    hFalse.feedLines(syntheticFiller);
    hFalse.panel.handleAudibleClick(true);
    const fbFirst = hFalse.panel.handleExportClick();
    assert(fbFirst.total >= 2, `Expected multi-chunk fallback copy at 4500-char cap, got ${fbFirst.total}`);
    for (let p = 1; p < fbFirst.total; p++) hFalse.panel.handleExportClick();
    assert.equal(hFalse.keyboardWrites.length, fbFirst.total, 'Fallback copy flow must run showKeyboard when clipboard hits errno 1026');
    for (const kw of hFalse.keyboardWrites) {
      assert.equal(kw.maxLength, MAX_FALLBACK_COPY_CHUNK_CHARS);
      assert(kw.defaultValue.length <= MAX_FALLBACK_COPY_CHUNK_CHARS, `Fallback copy chunk exceeded ${MAX_FALLBACK_COPY_CHUNK_CHARS}: ${kw.defaultValue.length}`);
      assert.equal(kw.confirmHold, false);
    }
    const fbFile = path.join(workDir, 'fallback-copy-4500.txt');
    fs.writeFileSync(fbFile, hFalse.keyboardWrites.map(k => k.defaultValue).join('\n\n'), 'utf8');
    const impFb = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: fbFile,
      targetEnvironment: 'android-device',
    });
    assert.equal(impFb.verified.status, 'passed');
    assert.equal(impFb.importInfo.chunkTransferInfo.sourceContainerFormat, 'chunked-text');

    // 5b. enableDebug === undefined (unreadable): keeps fallback copy flow without showing debug-required warning banner!
    const hUndef = makeR9Harness({ sessionId: 'sess-r9dbgundef', enableDebug: null, clipboardErrno1026: false });
    assert.equal(hUndef.panel.enableDebug, null);
    assert(!hUndef.panel.getTopBannerText().includes(DEBUG_REQUIRED_BANNER), 'Unreadable enableDebug must not show false warning banner');
    hUndef.feedLines(buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r9dbgundef', platform: 'android', sdkVersion: '3.18.1' }));
    hUndef.panel.handleAudibleClick(true);
    const uFirst = hUndef.panel.handleExportClick();
    for (let p = 1; p < uFirst.total; p++) hUndef.panel.handleExportClick();
    assert.equal(hUndef.clipboardWrites.length, uFirst.total, 'Unreadable enableDebug must keep existing copy flow');
    for (const cw of hUndef.clipboardWrites) assert(cw.length <= MAX_FALLBACK_COPY_CHUNK_CHARS);

    // 6. Degraded mode + enableDebug === true: ActionSheet item 3 exports directly to vConsole without clipboard/keyboard!
    const hDeg = makeR9Harness({ sessionId: 'sess-r9degvc', enableDebug: true, frozenWx: true });
    assert.equal(hDeg.panel.hookResults.degraded, true);
    hDeg.feedLines(buildManualPanelFullLines(fix.preflight, { sessionId: 'sess-r9degvc', platform: 'android', sdkVersion: '3.18.1' }));
    hDeg.flushTimers();
    assert(hDeg.sheets.length >= 1, 'Degraded menu must open after checklist completes');
    hDeg.sheets[hDeg.sheets.length - 1].success({ tapIndex: 1 }); // 听到了
    assert(hDeg.sheets[hDeg.sheets.length - 1].itemList[3].includes('写入调试日志'));
    hDeg.sheets[hDeg.sheets.length - 1].success({ tapIndex: 3 }); // 导出记录
    assert.equal(hDeg.clipboardWrites.length, 0);
    assert.equal(hDeg.keyboardWrites.length, 0);
    const degVcText = hDeg.rawConsoleOutput.map(l => `[log] ${l}`).join('\r\n') + '\r\n';
    const degVcPath = path.join(workDir, 'vconsole_degraded.log');
    fs.writeFileSync(degVcPath, degVcText, 'utf8');
    const impDeg = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: degVcPath,
      targetEnvironment: 'android-device',
    });
    assert.equal(impDeg.verified.status, 'passed');
    assert.equal(impDeg.sourceEnvelope.hookStatus.degraded, true);
    assert.equal(impDeg.importInfo.chunkTransferInfo.sourceContainerFormat, 'vconsole-log');
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 R10-R13: operator-statement audible import & summary, normal-mode export guard, lock-screen item #6 hint, and actionable missing-chunk vConsole error (synthetic only)', () => {
  const kp = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: kp.publicKeyBase64, dataPatchMinVersion: 2 });
  const workDir = makeTempDir('godotcsx-013-r10-13-');
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'android-acceptance-panel.js'), 'utf8');
  const fflateMod = require('../../minigame/vendor/fflate-0.8.2.umd.min.js');
  const dprMod = require('../../minigame/data-patch-runtime.js');
  const importerCli = path.join(REPO_ROOT, 'stage0', 'minigame', 'import-wechat-evidence.cjs');

  try {
    // Helper: build a synthetic vConsole file whose frozen compressed snapshot has audibleDecision='pending' (or 'yes'/'no')
    // and valid capturedAt slightly in the past so confirmedAt fits cleanly in [capturedAt, Date.now()] under ANY clock offset!
    function buildSyntheticVConsoleExport({ sessionId, decision = null, dropHostAudio = false, offsetCapturedMs = -10_000 } = {}) {
      const nowMs = Date.now();
      const pkgGenMs = Date.parse(fix.preflight.packageGeneratedAt);
      const safeCapturedMs = Number.isFinite(pkgGenMs) ? Math.max(nowMs + offsetCapturedMs, pkgGenMs) : (nowMs + offsetCapturedMs);
      const bootedAtIso = new Date(safeCapturedMs).toISOString();
      let srcLines = buildManualPanelFullLines(fix.preflight, {
        sessionId,
        platform: 'android',
        sdkVersion: '3.18.1',
        bootedAt: bootedAtIso,
      });
      if (dropHostAudio) {
        srcLines = srcLines.filter(l => !l.startsWith('GODOTCSX_HOST_AUDIO ') && !l.startsWith('GODOTCSX_CSHARP_AUDIO '));
      }
      const devMeta = collectAllowedDeviceMetadata({
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Synthetic', model: 'SynPhone-R10' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1', enableDebug: true }),
      });
      const tracker = createAcceptanceChecklistState({
        sessionId,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
      });
      const recs = [];
      let t = safeCapturedMs;
      let m = 0;
      for (const l of srcLines) {
        t += 10; m += 10;
        tracker.ingestLine(l, 'log');
        recs.push({ level: 'log', text: l, t, tMono: m });
      }
      if (decision !== null) {
        const res = tracker.recordAudibleDecision(decision);
        assert.equal(res.audibleConfirmation.source, 'panel-button');
        t += 10; m += 10;
        recs.push({ level: 'log', text: res.logLine, t, tMono: m });
      }
      const payload = tracker.buildExportPayload({ deviceMeta: devMeta, records: recs });
      // Align exportedAt / capturedAt with packageGeneratedAt so packageGeneratedAt <= capturedAt <= confirmedAt <= Date.now() under any clock!
      payload.capturedAt = new Date(safeCapturedMs).toISOString();
      payload.panelChecklist.exportedAt = payload.capturedAt;
      if (payload.audibleConfirmation) {
        payload.audibleConfirmation.confirmedAt = payload.capturedAt;
      }
      const encoded = encodeAcceptanceExportChunks(payload);
      const vcText = [
        '[log] GODOTCSX_SYNTH_NOISE_BEFORE_EXPORT',
        ...encoded.consoleChunks.map(c => `[log] ${c.text}`),
        `[log] GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS session=${sessionId} parts=${encoded.consoleTotalChunks} sha256=${encoded.fullSha256} max_line_chars=${encoded.consoleMaxChunkChars}`,
      ].join('\r\n') + '\r\n';
      const filePath = path.join(workDir, `${sessionId}.log`);
      fs.writeFileSync(filePath, vcText, 'utf8');
      return { filePath, rawSha256: sha256(Buffer.from(vcText, 'utf8')), capturedAtMs: safeCapturedMs, payload };
    }

    const pendingRec = buildSyntheticVConsoleExport({ sessionId: 'sess-r10pending', decision: null, offsetCapturedMs: -8_000 });
    const validConfirmedAt = new Date(Math.max(pendingRec.capturedAtMs, Date.now())).toISOString();

    // --- R10 #1: Pending + operator-statement "yes" PASSES, tags source='operator-statement', preserves raw file SHA-256, and summarize PASSES ---
    const preflightFile = path.join(workDir, 'preflight.json');
    fs.writeFileSync(preflightFile, `${JSON.stringify(fix.preflight, null, 2)}\n`, 'utf8');
    const cliOutPath = path.join(workDir, 'r10-cli-yes.json');
    const inheritedNodeArgs = [];
    for (let i = 0; i < process.execArgv.length; i++) {
      if ((process.execArgv[i] === '--require' || process.execArgv[i] === '-r') && i + 1 < process.execArgv.length) {
        inheritedNodeArgs.push(process.execArgv[i], process.execArgv[i + 1]);
        i++;
      } else if (/^(?:--require=|-r=)/.test(process.execArgv[i])) {
        inheritedNodeArgs.push(process.execArgv[i]);
      }
    }
    const cliRun = spawnSync(process.execPath, [
      ...inheritedNodeArgs,
      importerCli, 'import',
      '--preflight', preflightFile,
      '--package-dir', fix.pkgDir,
      '--raw', pendingRec.filePath,
      '--target', 'android-device',
      '--heard-audio', 'yes',
      '--operator-confirmed',
      '--audible-source', 'operator-statement',
      '--confirmed-at', validConfirmedAt,
      '--cue-description', 'Operator confirmed hearing two-beep cue in chat after export',
      '--output', cliOutPath,
    ], { encoding: 'utf8' });
    assert.equal(cliRun.status, 0, `R10 CLI import failed: ${cliRun.stderr}`);
    const impOpYes = JSON.parse(fs.readFileSync(cliOutPath, 'utf8'));
    assert.equal(impOpYes.verified.status, 'passed');
    assert.equal(impOpYes.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    assert.equal(impOpYes.verdicts.audibleConfirmationSource, 'operator-statement');
    assert.equal(impOpYes.audibleConfirmation.source, 'operator-statement');
    assert.equal(impOpYes.verified.audibleConfirmation.source, 'operator-statement');
    assert.equal(impOpYes.sourceEnvelope.audibleConfirmation.source, 'operator-statement');
    assert.equal(impOpYes.sourceEnvelope.panelChecklist.audibleDecision, 'pending', 'Raw checklist state must remain unmodified');
    assert.equal(sha256(fs.readFileSync(pendingRec.filePath)), pendingRec.rawSha256, 'Raw vConsole file MUST stay unmodified');

    // summarizeImportedEvidence re-verifies operator-statement cleanly and surfaces source!
    const sumOpYes = summarizeImportedEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      verifiedInputs: [impOpYes],
    });
    assert.equal(sumOpYes.environments.androidDevice.status, 'passed');
    assert.equal(sumOpYes.environments.androidDevice.evidenceAccepted, true);
    assert.equal(sumOpYes.environments.androidDevice.audibleConfirmationSource, 'operator-statement');
    assert.equal(sumOpYes.environments.androidDevice.audibleConfirmation.source, 'operator-statement');
    assert.equal(sumOpYes.environments.androidDevice.verdicts.audibleConfirmationSource, 'operator-statement');

    // --- R10 #2: Pending WITHOUT --audible-source operator-statement MUST STILL BE REJECTED (both bare & with --heard-audio) ---
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
      }),
      /missing explicit operator audible conclusion/i
    );
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          confirmedAt: validConfirmedAt,
          cueDescription: 'Missing audible-source flag',
        },
      }),
      /missing explicit operator audible conclusion|must contain a matching GODOTCSX_OPERATOR_AUDIBLE/i
    );

    // --- R10 #3: Record ALREADY has on-screen button decision -> REJECTS --audible-source operator-statement; default import tags 'panel-button' ---
    const panelYesRec = buildSyntheticVConsoleExport({ sessionId: 'sess-r10panelyes', decision: true, offsetCapturedMs: -8_000 });
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: panelYesRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          audibleSource: 'operator-statement',
          confirmedAt: validConfirmedAt,
          cueDescription: 'Should be rejected because on-screen tap exists',
        },
      }),
      /already contains an on-screen panel button audible decision/i
    );
    const impPanelBtn = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: panelYesRec.filePath,
      targetEnvironment: 'android-device',
    });
    assert.equal(impPanelBtn.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    assert.equal(impPanelBtn.verdicts.audibleConfirmationSource, 'panel-button');
    assert.equal(impPanelBtn.audibleConfirmation.source, 'panel-button');
    const sumPanelBtn = summarizeImportedEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      verifiedInputs: [impPanelBtn],
    });
    assert.equal(sumPanelBtn.environments.androidDevice.status, 'passed');
    assert.equal(sumPanelBtn.environments.androidDevice.audibleConfirmationSource, 'panel-button');

    // --- R10 #4: confirmedAt before capturedAt OR after import time -> REJECTED ---
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          audibleSource: 'operator-statement',
          confirmedAt: new Date(pendingRec.capturedAtMs - 5_000).toISOString(),
          cueDescription: 'Too early confirmedAt',
        },
      }),
      /predates record capturedAt/i
    );
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          audibleSource: 'operator-statement',
          confirmedAt: new Date(Date.now() + 60_000).toISOString(),
          cueDescription: 'Future confirmedAt',
        },
      }),
      /later than import time/i
    );

    // --- R10 #5: Missing cueDescription, confirmedAt, or operatorConfirmed -> REJECTED ---
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          audibleSource: 'operator-statement',
          confirmedAt: validConfirmedAt,
          cueDescription: '   ',
        },
      }),
      /non-empty --cue-description/i
    );
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: pendingRec.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: false,
          audibleSource: 'operator-statement',
          confirmedAt: validConfirmedAt,
          cueDescription: 'Missing operatorConfirmed flag',
        },
      }),
      /requires --operator-confirmed/i
    );

    // --- R10 #6: Operator statement "no" -> audibleHumanConfirmationStatus='failed' & summary androidDevice.status='failed' ---
    const impOpNo = importRawWeChatEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      rawFilePath: pendingRec.filePath,
      targetEnvironment: 'android-device',
      overrides: {
        heardAudio: 'no',
        operatorConfirmed: true,
        audibleSource: 'operator-statement',
        confirmedAt: validConfirmedAt,
        cueDescription: 'Operator confirmed NOT hearing sound in chat after export',
      },
    });
    assert.equal(impOpNo.verified.status, 'passed');
    assert.equal(impOpNo.verdicts.audibleHumanConfirmationStatus, 'failed');
    assert.equal(impOpNo.verdicts.audibleConfirmationSource, 'operator-statement');
    const sumOpNo = summarizeImportedEvidence({
      preflight: fix.preflight,
      packageDir: fix.pkgDir,
      verifiedInputs: [impOpNo],
    });
    assert.equal(sumOpNo.environments.androidDevice.status, 'failed');
    assert.equal(sumOpNo.environments.androidDevice.evidenceAccepted, true);
    assert.equal(sumOpNo.environments.androidDevice.audibleConfirmationSource, 'operator-statement');

    // --- R10 #7: Host audio chain is NOT relaxed under operator-statement (missing host audio -> STILL REJECTED) ---
    const noAudioPending = buildSyntheticVConsoleExport({ sessionId: 'sess-r10noaudio', decision: null, dropHostAudio: true, offsetCapturedMs: -8_000 });
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: noAudioPending.filePath,
        targetEnvironment: 'android-device',
        overrides: {
          heardAudio: 'yes',
          operatorConfirmed: true,
          audibleSource: 'operator-statement',
          confirmedAt: new Date(Math.max(noAudioPending.capturedAtMs, Date.now() - 100)).toISOString(),
          cueDescription: 'Must fail because host audio chain is absent',
        },
      }),
      /host audio|cannot pass without verified C#-triggered host audio/i
    );

    // --- R11 & R12: Normal mode blocks export until audible selected (both enableDebug=true and copy fallback); item #6 lock-screen hint ---
    function makePanelVm({ enableDebug = true, frozenWx = false } = {}) {
      const rawOut = [];
      const clipWrites = [];
      const kbWrites = [];
      const modals = [];
      const drawnTexts = [];
      const fake2dCtx = {
        save() {}, restore() {}, scale() {}, clearRect() {}, fillRect() {}, strokeRect() {},
        fillText(t) { drawnTexts.push(String(t)); },
      };
      const wxObj = {
        getDeviceInfo: () => ({ platform: 'android', system: 'Android 14', brand: 'Synthetic', model: 'SynPhone-R11' }),
        getAppBaseInfo: () => ({ version: '8.0.54', SDKVersion: '3.18.1', enableDebug }),
        getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
        createCanvas: () => ({ width: 390, height: 844, getContext: type => (type === '2d' ? fake2dCtx : null) }),
        onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
        onShow: () => {},
        setClipboardData: ({ data, success }) => { clipWrites.push(data); if (success) success(); },
        showKeyboard: opts => { kbWrites.push(opts); if (opts.success) opts.success(); },
        showModal: opts => { modals.push(opts); },
        showActionSheet: () => {},
        showToast: () => {},
      };
      if (frozenWx) Object.freeze(wxObj);
      const sandbox = vm.createContext({
        console: { log: (...a) => rawOut.push(a.join(' ')), info() {}, warn() {}, error() {} },
        wx: wxObj, Uint8Array, Float32Array, TextEncoder, TextDecoder, Date, performance,
        requestAnimationFrame: () => 0, setTimeout: () => 0, clearTimeout: () => {},
        __GODOTCSX_VENDOR_FFLATE__: fflateMod, GodotCSXDataPatch: dprMod,
      });
      sandbox.globalThis = sandbox;
      const box = { exports: {} };
      vm.runInContext(`(function(module, exports){ ${panelSrc} })`, sandbox)(box, box.exports);
      const panel = box.exports.installAndroidAcceptancePanel({
        root: sandbox,
        api: wxObj,
        sessionId: `sess-r11-${enableDebug}`,
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        runtimePayloadFingerprint: fix.preflight.runtimePayloadFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: fix.preflight.variant,
        moduleProfile: fix.preflight.moduleProfile,
        silentUi: false,
      });
      return { panel, sandbox, rawOut, clipWrites, kbWrites, modals, drawnTexts };
    }

    for (const dbgFlag of [true, false]) {
      const h = makePanelVm({ enableDebug: dbgFlag });
      // R12: Before touchcancel happens, item #6 is pending and short lock-screen hint is shown!
      assert.equal(h.panel.getCancelHintText(), CANCEL_HINT_TEXT);
      const row6Pending = h.panel.getChecklistRows().find(r => r.id === 'cancel');
      assert.equal(row6Pending.status, 'pending');
      assert(row6Pending.label.includes('锁屏'), `Item #6 pending label should mention lock-screen: ${row6Pending.label}`);

      // Trigger touchcancel -> item #6 turns passed and cancel hint clears!
      h.sandbox.console.log('GODOTCSX_HOST_TOUCH seq=1 phase=cancel source=wx-platform id=1 css=100,500 canvas=200,1000 dpr=2x2 active=0 primary=-1 batch=1:1/1 reason=wx.onHide');
      assert.equal(h.panel.getCancelHintText(), null, 'Cancel hint must hide once item #6 passes');
      assert.equal(h.panel.getChecklistRows().find(r => r.id === 'cancel').status, 'passed');

      // R11: With audibleDecision='pending', export and reexport are BOTH blocked!
      const blocked1 = h.panel.handleExportClick();
      assert.equal(blocked1.blocked, true);
      assert.equal(blocked1.reason, 'audible_pending');
      const blocked2 = h.panel.handleRestartExportClick();
      assert.equal(blocked2.blocked, true);
      assert.equal(h.panel.tracker.state.exportedCount, 0);
      assert.equal(h.rawOut.filter(l => l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK ')).length, 0, 'Blocked export must NOT print chunks to vConsole');
      assert.equal(h.clipWrites.length, 0, 'Blocked export must NOT write clipboard');
      assert.equal(h.kbWrites.length, 0, 'Blocked export must NOT open keyboard');
      const blockModal = h.modals[h.modals.length - 1];
      assert(blockModal && blockModal.content === AUDIBLE_REQUIRED_MODAL_CONTENT, `Unexpected R11 modal: ${JSON.stringify(blockModal)}`);

      // Once audible decision is selected, export proceeds normally!
      h.panel.handleAudibleClick(true);
      const allowed = h.panel.handleExportClick();
      assert(!allowed.blocked, 'Export should succeed after selecting audible decision');
      assert(h.rawOut.some(l => l.startsWith('<<<GODOTCSX_ACCEPTANCE_CHUNK ')), 'Chunks should print after selecting audible decision');
      if (dbgFlag) {
        assert.equal(h.clipWrites.length, 0, 'enableDebug=true still skips clipboard after selecting audible');
      } else {
        assert(h.clipWrites.length >= 1, 'enableDebug=false fallback copy runs after selecting audible');
      }
    }

    // --- R13: vConsole-formatted log WITHOUT any GODOTCSX_ACCEPTANCE_CHUNK blocks -> clear actionable error! ---
    const noChunksVcLines = [];
    for (let i = 0; i < 1000; i++) {
      noChunksVcLines.push(`[log] GODOTCSX_SYNTH_VCONSOLE_LINE idx=${i}`);
    }
    const noChunksFile = path.join(workDir, 'vconsole_no_chunks.log');
    fs.writeFileSync(noChunksFile, `${noChunksVcLines.join('\r\n')}\r\n`, 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        packageDir: fix.pkgDir,
        rawFilePath: noChunksFile,
        targetEnvironment: 'android-device',
      }),
      err => {
        const msg = String(err && err.message ? err.message : err);
        assert(msg.includes('没有找到验收记录分段，请先在面板上点「导出记录」，再导出 vConsole 日志'), `Expected R13 Chinese message, got: ${msg}`);
        assert(/No GODOTCSX_ACCEPTANCE_CHUNK/i.test(msg), `Expected R13 English message, got: ${msg}`);
        assert(!msg.includes('GODOTCSX_PACKAGE_IDENTITY'), `R13 error must not fall through to missing GODOTCSX_PACKAGE_IDENTITY: ${msg}`);
        return true;
      }
    );
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-013 README commands parse cleanly against run-stage1-013.ps1 parameters', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'README.md'), 'utf8');
  assert(readme.includes('run-stage1-013.ps1'), 'README.md must document run-stage1-013.ps1');
  assert(readme.includes('generate-wechat-preview-qr.cjs'), 'README.md must document generate-wechat-preview-qr.cjs');
  const scriptPath = path.join(REPO_ROOT, 'stage0', 'web', 'editor', 'run-stage1-013.ps1');
  const joined = readme.replace(/`\r?\n/g, ' ');
  const cmdMatches = [...joined.matchAll(/pwsh[^\n]*?run-stage1-013\.ps1[^\n]*/g)].map(m => m[0]);
  assert(cmdMatches.length >= 1, 'Expected at least one documented run-stage1-013.ps1 command in README.md');
  const psCheck = spawnSync('pwsh', ['-NoProfile', '-Command', `
    $tokens = $null; $errs = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TARGET_PS1, [ref]$tokens, [ref]$errs)
    if ($errs.Count -gt 0) { throw "Parse errors in script" }
    $paramNames = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
    Write-Output ($paramNames -join ',')
  `], { encoding: 'utf8', env: { ...process.env, TARGET_PS1: scriptPath } });
  assert.equal(psCheck.status, 0, psCheck.stderr);
  const validParams = new Set(psCheck.stdout.trim().split(',').filter(Boolean));
  for (const cmd of cmdMatches) {
    const afterScript = cmd.slice(cmd.indexOf('run-stage1-013.ps1') + 'run-stage1-013.ps1'.length);
    for (const m of afterScript.matchAll(/(?:^|\s)-([A-Za-z][A-Za-z0-9_]*)\b/g)) {
      assert(validParams.has(m[1]), `Invalid parameter -${m[1]} in README command: ${cmd}`);
    }
  }
});
