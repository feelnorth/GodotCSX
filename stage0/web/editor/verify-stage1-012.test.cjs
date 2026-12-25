'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { packPckV3 } = require('./pck-tools.cjs');
const { getRequiredStage1Markers } = require('./verify-minigame-smoke.cjs');
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');
const { Stage0MiniGameHost } = require('../../minigame/runtime.js');
const {
  REPO_ROOT,
  REAL_MINIGAME_HOST_MARKERS,
  buildDiagnosticGameJsWrapper,
  preflightMiniGamePackage,
  verifyPreflightAgainstPackage,
  verifyWeChatRuntimeLog,
  stageIsolatedDevToolsProject,
  scrubStagedAppId,
  parseDataPatchLog,
} = require('../../minigame/wechat-devtools-lib.cjs');
const {
  createCaptureSidecar,
  importRawWeChatEvidence,
  computeSlotOverallStatus,
  summarizeImportedEvidence,
} = require('../../minigame/import-wechat-evidence.cjs');
const {
  sha256Hex,
  verifyDataPatchBundle,
  DataPatchManager,
} = require('../../minigame/data-patch-runtime.js');
const {
  generateEphemeralEd25519KeyPair,
  loadEd25519PrivateKey,
  signPatchManifestObject,
  buildDataPatch,
} = require('../../minigame/build-data-patch.cjs');
const { createLoopbackDataPatchServer } = require('../../minigame/serve-data-patch-loopback.cjs');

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
  const runDir = makeTempDir('godotcsx-012-pkg-');
  const webDir = path.join(runDir, 'web');
  const pkgDir = path.join(runDir, 'minigame-package');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = Buffer.from('\0asm\x01\0\0\0' + 'godotcsx-stage1-012-fixture'.repeat(32));
  const wasmBr = zlib.brotliCompressSync(wasm);
  const runtimeRaw = 'var Godot=(function(){return async function(){return {};};})();if(typeof exports==="object"&&typeof module==="object"){module.exports=Godot;}';
  const wrapped = `${runtimeRaw}\nvar Engine=(function(){return {};})();\n`;
  const pck = packPckV3({
    'project.godot': Buffer.from('[application]\nrun/main_scene="res://main.tscn"\n', 'utf8'),
    'main.tscn': Buffer.from('[gd_scene format=3]\n[node name="Main" type="MonoWasmHost"]\n', 'utf8'),
    'data/stage1-config.json': Buffer.from(JSON.stringify({ schema: 1, configVersion: 1, bannerLabel: 'base-v1', bonusMultiplier: 1 }), 'utf8'),
    'editor_scene.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_1"]',
      'script_path = "res://managed/GameStateNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_2"]',
      'script_path = "res://managed/HudPanelNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_3"]',
      'script_path = "res://managed/MyCSharpNode.cs"',
      '[node name="CSharpScriptPlayer" type="Node2D"]',
      'script = SubResource("GodotCSXScript_3")',
      '[node name="HudPanel" type="Control" parent="."]',
      'script = SubResource("GodotCSXScript_2")',
      'ScoreLimit = 2048',
      'ShowBanner = true',
      'Title = "HUD-计分板-🏆"',
    ].join('\n'), 'utf8'),
    'scenes/collectible_item.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]',
      'script_path = "res://managed/CollectibleNode.cs"',
      '[node name="CollectibleItem" type="Node2D"]',
      'script = SubResource("GodotCSXScript_0")',
    ].join('\n'), 'utf8'),
    'managed/GodotCSX.Stage0.Managed.dll': Buffer.from('MZ-stub-managed', 'utf8'),
    'managed/GodotCSX.Stage0.Managed.runtimeconfig.json': Buffer.from('{"runtimeOptions":{"configProperties":{}}}', 'utf8'),
  });

  fs.writeFileSync(path.join(webDir, 'godot.wasm'), wasm);
  fs.writeFileSync(path.join(webDir, 'godot.wasm.br'), wasmBr);
  fs.writeFileSync(path.join(webDir, 'godot.pck'), pck);
  fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), runtimeRaw, 'utf8');
  fs.writeFileSync(path.join(webDir, 'godot.js'), wrapped, 'utf8');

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

function createNodeFsAdapter(rootDir, { failWrite = false } = {}) {
  return {
    mkdirp(p) { fs.mkdirSync(p, { recursive: true }); },
    exists(p) { return fs.existsSync(p); },
    readText(p) { return fs.readFileSync(p, 'utf8'); },
    readBytes(p) { return new Uint8Array(fs.readFileSync(p)); },
    writeText(p, txt) {
      if (failWrite) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      fs.writeFileSync(p, txt, 'utf8');
    },
    writeBytes(p, bytes) {
      if (failWrite) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      fs.writeFileSync(p, Buffer.from(bytes));
    },
    rename(a, b) {
      if (failWrite) throw Object.assign(new Error('ENOSPC: rename failed'), { code: 'ENOSPC' });
      fs.renameSync(a, b);
    },
    rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); },
  };
}

function buildMinimalAndroidManualLines(preflight, { sessionId = `sess-${crypto.randomBytes(6).toString('hex')}`, bootedAt = null, platform = 'android', sdkVersion = '3.18.1' } = {}) {
  const effectiveBootedAt = bootedAt || new Date(((preflight && preflight.packageGeneratedAt && Number.isFinite(Date.parse(preflight.packageGeneratedAt))) ? Date.parse(preflight.packageGeneratedAt) : Date.now()) + 5_000).toISOString();
  const lines = [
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
      entropyMode: 'native.crypto.getRandomValues',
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
  // Minimal touch + 3-cycle resume + correlated C#->host audio with positive cb_timeupdate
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

test('STAGE1-012 P2 #1: summarizeImportedEvidence aggregates slot overall status from capability verdicts (heardAudio=no => failed, pending => blocked, all passed => passed)', () => {
  const fix = createFixturePackage();
  const workDir = makeTempDir('godotcsx-012-p2-1-');
  try {
    const rawPath = path.join(workDir, 'android-no-hear.txt');
    fs.writeFileSync(rawPath, `${buildMinimalAndroidManualLines(fix.preflight).join('\n')}\n`, 'utf8');
    const sidecarNo = path.join(workDir, 'sidecar-no.json');
    const capturedAt = new Date((Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000).toISOString();
    const baseDevice = {
      capturedAt,
      os: 'Android', osVersion: 'Android 14', model: 'TestDevice', wechatVersion: '8.0.54', platform: 'android',
      touchSource: 'manual-touch', lifecycleSource: 'manual-lifecycle', operatorConfirmed: true,
    };
    createCaptureSidecar({ preflight: fix.preflight, rawFilePath: rawPath, targetEnvironment: 'android-device', outputPath: sidecarNo, overrides: { ...baseDevice, heardAudio: 'no' } });
    const impFailedHear = importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: rawPath, targetEnvironment: 'android-device', metaSidecarPath: sidecarNo });
    assert.equal(impFailedHear.verdicts.audibleHumanConfirmationStatus, 'failed');
    assert.equal(impFailedHear.verdicts.bootStatus, 'passed');

    const sumFailed = summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [impFailedHear] });
    assert.equal(sumFailed.environments.androidDevice.evidenceAccepted, true);
    assert.equal(sumFailed.environments.androidDevice.status, 'failed', 'Slot status MUST be failed when operator recorded heardAudio=no');
    assert.equal(sumFailed.environments.androidDevice.verdicts.bootStatus, 'passed');
    assert.equal(sumFailed.environments.androidDevice.verdicts.audibleHumanConfirmationStatus, 'failed');

    // Pending human audible confirmation => overall slot status MUST be 'blocked' (never 'passed')!
    const rawPending = path.join(workDir, 'android-pending.txt');
    fs.writeFileSync(rawPending, `${buildMinimalAndroidManualLines(fix.preflight).join('\n')}\n`, 'utf8');
    const impPending = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: rawPending,
      targetEnvironment: 'android-device',
      overrides: { capturedAt, os: 'Android', osVersion: 'Android 14', model: 'TestDevice', wechatVersion: '8.0.54', platform: 'android' },
    });
    const sumPending = summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [impPending] });
    assert.equal(sumPending.environments.androidDevice.evidenceAccepted, true);
    assert.equal(sumPending.environments.androidDevice.status, 'blocked');

    // All capabilities passed + human audible confirmed => overall slot status === 'passed'!
    const rawPassed = path.join(workDir, 'android-passed.txt');
    fs.writeFileSync(rawPassed, `${buildMinimalAndroidManualLines(fix.preflight).join('\n')}\n`, 'utf8');
    const impPassed = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: rawPassed,
      targetEnvironment: 'android-device',
      overrides: { ...baseDevice, heardAudio: 'yes', cueDescription: 'Heard test beep' },
    });
    const sumPassed = summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [impPassed] });
    assert.equal(sumPassed.environments.androidDevice.evidenceAccepted, true);
    assert.equal(sumPassed.environments.androidDevice.status, 'passed');

    // Direct helper check
    assert.equal(computeSlotOverallStatus({ bootStatus: 'passed', touchStatus: 'failed' }, 'androidDevice'), 'failed');
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-012 P2 #2: import and summarize recompute preflight fingerprints from delivered package, reject stripped runtimePayloadFingerprint on 011+, and keep 009/010 legacy replay', () => {
  const fix = createFixturePackage();
  const workDir = makeTempDir('godotcsx-012-p2-2-');
  try {
    const rawPath = path.join(workDir, 'android.txt');
    fs.writeFileSync(rawPath, `${buildMinimalAndroidManualLines(fix.preflight).join('\n')}\n`, 'utf8');
    const capturedAt = new Date((Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000).toISOString();
    const goodImp = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: rawPath,
      targetEnvironment: 'android-device',
      overrides: { capturedAt, os: 'Android', osVersion: 'Android 14', model: 'TestDevice', wechatVersion: '8.0.54', platform: 'android' },
    });

    // 1) Stripping runtimePayloadFingerprint from preflight on a 011/012 package MUST BE REJECTED!
    const strippedPref = { ...fix.preflight, runtimePayloadFingerprint: null };
    assert.throws(
      () => verifyPreflightAgainstPackage(strippedPref),
      /STAGE1-011\+ preflight is missing required runtimePayloadFingerprint/
    );
    assert.throws(
      () => importRawWeChatEvidence({ preflight: strippedPref, rawFilePath: rawPath, targetEnvironment: 'android-device' }),
      /missing required runtimePayloadFingerprint/
    );
    assert.throws(
      () => summarizeImportedEvidence({ preflight: strippedPref, verifiedInputs: [goodImp] }),
      /missing required runtimePayloadFingerprint/
    );

    // 2) Missing delivered package directory MUST BE REJECTED!
    const missingPkgPref = { ...fix.preflight, sourcePackageDir: path.join(workDir, 'non-existent-pkg') };
    assert.throws(
      () => importRawWeChatEvidence({ preflight: missingPkgPref, rawFilePath: rawPath, targetEnvironment: 'android-device' }),
      /Delivered package directory not found on disk/
    );
    assert.throws(
      () => summarizeImportedEvidence({ preflight: missingPkgPref, verifiedInputs: [goodImp] }),
      /Delivered package directory not found on disk/
    );

    // 3) Mutating a delivered package file after preflight MUST BE REJECTED!
    const tamperedPkgDir = path.join(workDir, 'tampered-pkg');
    fs.cpSync(fix.pkgDir, tamperedPkgDir, { recursive: true });
    fs.appendFileSync(path.join(tamperedPkgDir, 'code', 'runtime.js'), '\n// tamper\n', 'utf8');
    const tamperedPref = { ...fix.preflight, sourcePackageDir: tamperedPkgDir };
    assert.throws(
      () => summarizeImportedEvidence({ preflight: tamperedPref, verifiedInputs: [goodImp] }),
      /Preflight packageFingerprint .* does not match delivered package on disk/
    );

    // 4) Archived genuine STAGE1-010 legacy package (no code/package-identity.js) still verifies cleanly for legacy replay!
    const pref010Path = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-010', 'implementation-02', 'acceptance-preflight.json');
    if (fs.existsSync(pref010Path)) {
      const pref010 = JSON.parse(fs.readFileSync(pref010Path, 'utf8'));
      const res010 = verifyPreflightAgainstPackage(pref010);
      assert.equal(res010.isLegacyPackage, true);
      assert.equal(res010.packageFingerprint, pref010.packageFingerprint.toLowerCase());
    }
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-012 P2 #3 & #4: README rerun commands parse against actual PowerShell script params (-AppIdConfig), rerun-NN is documented, and run-start protected snapshot never blocks current run dir', () => {
  const readmePath = path.join(REPO_ROOT, 'stage0', 'minigame', 'README.md');
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert(!readme.includes('-AppIdConfigPath'), 'README.md must NOT contain invalid parameter -AppIdConfigPath');
  assert(readme.includes('rerun-NN'), 'README.md must document the rerun-NN review rerun directory convention');

  // Extract documented pwsh commands invoking run-stage1-011.ps1 and run-stage1-012.ps1 and validate EVERY -Flag via PowerShell AST!
  const joined = readme.replace(/`\r?\n/g, ' ');
  for (const scriptName of ['run-stage1-011.ps1', 'run-stage1-012.ps1']) {
    const scriptPath = path.join(REPO_ROOT, 'stage0', 'web', 'editor', scriptName);
    const re = new RegExp(`pwsh[^\\r\\n]*${scriptName.replace('.', '\\.')}[^\\r\\n]*`, 'g');
    const cmds = joined.match(re) || [];
    assert(cmds.length >= 1, `README.md must document at least one pwsh command for ${scriptName}`);
    const astRes = spawnSync('pwsh', [
      '-NoProfile', '-Command',
      `$e=$null;$t=$null;$ast=[System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}',[ref]$t,[ref]$e); if($e.Count -gt 0){throw "parse error"}; ($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath }) -join ','`,
    ], { encoding: 'utf8' });
    assert.equal(astRes.status, 0, astRes.stderr);
    const declaredParams = new Set(astRes.stdout.trim().split(',').filter(Boolean).map(p => p.toLowerCase()));
    assert(declaredParams.has('appidconfig'), `${scriptName} must declare -AppIdConfig`);
    for (const cmd of cmds) {
      const afterScript = cmd.slice(cmd.indexOf(scriptName) + scriptName.length);
      const flags = [...afterScript.matchAll(/(?:^|\s)-([A-Za-z][A-Za-z0-9_]*)\b/g)].map(m => m[1]);
      assert(flags.includes('AppIdConfig'), `Documented command for ${scriptName} must use -AppIdConfig: ${cmd}`);
      for (const fl of flags) {
        assert(declaredParams.has(fl.toLowerCase()), `Documented flag -${fl} is not a real parameter of ${scriptName}`);
      }
    }
  }

  // P2 #4: Frozen stage1-011 archive is rejected; run-start snapshot allows a brand-new rerun-NN directory created during run!
  const fix = createFixturePackage();
  const tempWork = makeTempDir('godotcsx-012-p2-4-');
  const script012 = path.join(REPO_ROOT, 'stage0', 'web', 'editor', 'run-stage1-012.ps1');
  try {
    // stage1-011 (including implementation-03 and rerun-03) MUST be rejected!
    assert.throws(
      () => stageIsolatedDevToolsProject({
        preflight: fix.preflight,
        stagedDir: path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-011', 'implementation-03', 'bad-stage'),
      }),
      /read-only archived directory/
    );
    const res011 = spawnSync('pwsh', [
      '-NoProfile', '-File', script012,
      '-OutputDir', path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-011', 'implementation-03'),
    ], { encoding: 'utf8' });
    assert.notEqual(res011.status, 0, 'run-stage1-012.ps1 must refuse writing inside stage1-011');

    // Run-start protected snapshot: an already-existing dir in snapshot is blocked, while a new rerun-01 dir NOT in snapshot succeeds!
    const fakeProtected = path.join(tempWork, 'review-01');
    fs.mkdirSync(fakeProtected, { recursive: true });
    const snapshot = [fakeProtected];
    assert.throws(
      () => stageIsolatedDevToolsProject({
        preflight: fix.preflight,
        stagedDir: path.join(fakeProtected, 'staged'),
        protectedDirs: snapshot,
      }),
      /read-only archived directory/
    );
    const newRerunStaged = path.join(tempWork, 'rerun-01', 'staged-run');
    const stagedOk = stageIsolatedDevToolsProject({
      preflight: fix.preflight,
      stagedDir: newRerunStaged,
      protectedDirs: snapshot,
    });
    assert.equal(stagedOk.status, 'passed');
    // Also verify default urlCheck is true, temporary disableUrlCheck works, and scrub restores BOTH appid and urlCheck=true!
    const cleanCfg = JSON.parse(fs.readFileSync(path.join(newRerunStaged, 'project.config.json'), 'utf8'));
    assert.equal(cleanCfg.setting.urlCheck, true);

    const loopbackStaged = path.join(tempWork, 'rerun-02', 'staged-loopback');
    const stagedLoop = stageIsolatedDevToolsProject({
      preflight: fix.preflight,
      stagedDir: loopbackStaged,
      requestedAppId: 'wx1234567890abcdef',
      appIdSource: 'cli-arg',
      disableUrlCheck: true,
      protectedDirs: snapshot,
    });
    assert.equal(stagedLoop.urlCheckTemporarilyDisabled, true);
    const duringCfg = JSON.parse(fs.readFileSync(path.join(loopbackStaged, 'project.config.json'), 'utf8'));
    assert.equal(duringCfg.setting.urlCheck, false);
    const scrubbed = scrubStagedAppId(loopbackStaged, { restoreUrlCheck: true, targetUrlCheck: true });
    assert.equal(scrubbed.cleaned, true);
    assert.equal(scrubbed.urlCheck, true);
    assert.equal(scrubbed.urlCheckRestored, true);
    const afterCfg = JSON.parse(fs.readFileSync(path.join(loopbackStaged, 'project.config.json'), 'utf8'));
    assert.equal(afterCfg.appid, 'touristappid');
    assert.equal(afterCfg.setting.urlCheck, true);
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(tempWork, { recursive: true, force: true });
  }
});

test('STAGE1-012 vendored crypto integrity and strict private-key custody (refuses repo-local private keys and private keys in packager)', () => {
  const noticesPath = path.join(REPO_ROOT, 'stage0', 'minigame', 'vendor', 'THIRD-PARTY-NOTICES.json');
  const notices = JSON.parse(fs.readFileSync(noticesPath, 'utf8'));
  let totalBytes = 0;
  for (const pkg of notices.packages) {
    const licPath = path.join(path.dirname(noticesPath), pkg.licenseFile);
    assert.equal(sha256(fs.readFileSync(licPath)), pkg.licenseSha256);
    for (const f of pkg.files) {
      const full = path.join(path.dirname(noticesPath), f.path);
      const buf = fs.readFileSync(full);
      assert.equal(buf.length, f.rawBytes);
      assert.equal(sha256(buf), f.sha256);
      totalBytes += buf.length;
    }
  }
  assert.equal(totalBytes, notices.totalVendoredRuntimeBytes);

  // Refuses loading private key from inside repository!
  assert.throws(
    () => loadEd25519PrivateKey({ privateKeyPath: path.join(REPO_ROOT, 'stage0', 'minigame', 'README.md') }),
    /Refusing to load Ed25519 signing private key from inside repository/
  );

  // Refuses passing private key PEM into build-wechat-minigame --data-patch-pubkey!
  const kp = generateEphemeralEd25519KeyPair();
  const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(
    () => createFixturePackage({ dataPatchPublicKey: privPem }),
    /Refusing private key material in --data-patch-pubkey/
  );
});

test('STAGE1-012 signed data hot-patch: positive lifecycle + all 12+ mandatory negative cases (bad sig, wrong key, tampered manifest, file hash, base mismatch, downgrade/replay, code files, traversal, missing/extra file, abort, storage full, timeout)', async () => {
  const keyA = generateEphemeralEd25519KeyPair();
  const keyB = generateEphemeralEd25519KeyPair();
  const fix = createFixturePackage({ dataPatchPublicKey: keyA.publicKeyBase64 });
  const workDir = makeTempDir('godotcsx-012-patch-');
  const patchV2Dir = path.join(workDir, 'patch-v2');
  const patchV3Dir = path.join(workDir, 'patch-v3');
  const storageRoot = path.join(workDir, 'storage');
  const baseFp = fix.preflight.runtimePayloadFingerprint;

  const validFilesV2 = {
    'data/stage1-config.json': Buffer.from(JSON.stringify({ schema: 1, configVersion: 2, bannerLabel: 'patch-v2', bonusMultiplier: 3 }), 'utf8'),
    'editor_scene.tscn': Buffer.from('[gd_scene format=3]\n[sub_resource type="GodotCSXScript" id="GodotCSXScript_2"]\nscript_path = "res://managed/HudPanelNode.cs"\n[node name="HudPanel" type="Control"]\nscript = SubResource("GodotCSXScript_2")\nScoreLimit = 4096\nTitle = "HUD-热更-v2-🚀"\n', 'utf8'),
  };
  const validFilesV3 = {
    'data/stage1-config.json': Buffer.from(JSON.stringify({ schema: 1, configVersion: 3, bannerLabel: 'patch-v3', bonusMultiplier: 5 }), 'utf8'),
  };

  let srvV2 = null;
  let srvV3 = null;
  let srvSlow = null;
  let srvAbort = null;
  let srvTamper = null;
  try {
    const builtV2 = buildDataPatch({
      filesMap: validFilesV2,
      baseRuntimePayloadFingerprint: baseFp,
      patchVersion: 2,
      privateKey: keyA.privateKey,
      outputDir: patchV2Dir,
    });
    const builtV3 = buildDataPatch({
      filesMap: validFilesV3,
      baseRuntimePayloadFingerprint: baseFp,
      patchVersion: 3,
      privateKey: keyA.privateKey,
      outputDir: patchV3Dir,
    });

    // --- Offline verification negative suite ---
    // 1. Wrong signature (flip 1 bit)
    const badSigManifest = structuredClone(builtV2.manifest);
    const sigBytes = Buffer.from(badSigManifest.signature, 'base64');
    sigBytes[0] ^= 0x01;
    badSigManifest.signature = sigBytes.toString('base64');
    const rBadSig = verifyDataPatchBundle({ manifest: badSigManifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rBadSig.ok, false);
    assert.equal(rBadSig.reason, 'invalid_signature');

    // 2. Swapped public key (signed by keyA, verified against keyB)
    const rWrongKey = verifyDataPatchBundle({ manifest: builtV2.manifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyB.rawPublicKey });
    assert.equal(rWrongKey.ok, false);
    assert.equal(rWrongKey.reason, 'invalid_signature');

    // 3. Manifest field tampered after signing
    const tamperedManifest = structuredClone(builtV2.manifest);
    tamperedManifest.patchVersion = 99;
    const rTamperedManifest = verifyDataPatchBundle({ manifest: tamperedManifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rTamperedManifest.ok, false);
    assert.equal(rTamperedManifest.reason, 'invalid_signature');

    // 4a. File hash mismatch inside pack (tampered pack byte)
    const tamperedPack = Buffer.from(builtV2.packBuffer);
    tamperedPack[tamperedPack.length - 1] ^= 0xff;
    const rBadPackHash = verifyDataPatchBundle({ manifest: builtV2.manifest, packBytes: tamperedPack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rBadPackHash.ok, false);
    assert.equal(rBadPackHash.reason, 'pack_hash_mismatch');

    // 4b. Re-signed manifest whose pack.sha256 matches pack, but files[0].sha256 disagrees with file bytes inside pack!
    const mismatchFileUnsigned = structuredClone(builtV2.manifest);
    delete mismatchFileUnsigned.signature;
    mismatchFileUnsigned.files[0].sha256 = '0'.repeat(64);
    const mismatchFileManifest = signPatchManifestObject(mismatchFileUnsigned, keyA.privateKey);
    const rBadFileHash = verifyDataPatchBundle({ manifest: mismatchFileManifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rBadFileHash.ok, false);
    assert.equal(rBadFileHash.reason, 'file_hash_mismatch');

    // 5. Base package fingerprint mismatch
    const otherBaseFp = 'f'.repeat(64);
    const builtWrongBase = buildDataPatch({ filesMap: validFilesV2, baseRuntimePayloadFingerprint: otherBaseFp, patchVersion: 2, privateKey: keyA.privateKey });
    const rWrongBase = verifyDataPatchBundle({ manifest: builtWrongBase.manifest, packBytes: builtWrongBase.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rWrongBase.ok, false);
    assert.equal(rWrongBase.reason, 'base_fingerprint_mismatch');

    // 6. Version downgrade and replay
    const rDowngrade = verifyDataPatchBundle({ manifest: builtV2.manifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey, minAcceptedVersion: 3, requireStrictlyGreaterVersion: true });
    assert.equal(rDowngrade.ok, false);
    assert.equal(rDowngrade.reason, 'version_downgrade');
    const rReplay = verifyDataPatchBundle({ manifest: builtV2.manifest, packBytes: builtV2.packBuffer, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey, minAcceptedVersion: 2, requireStrictlyGreaterVersion: true });
    assert.equal(rReplay.ok, false);
    assert.equal(rReplay.reason, 'version_replay');

    // 7. Code files rejected by BOTH builder and runtime verifier!
    for (const badCodePath of ['evil.dll', 'bad.wasm', 'inject.js', 'hack.cs', 'script.gd', 'compiled.gdc', 'managed/GodotCSX.Stage0.Managed.dll']) {
      assert.throws(
        () => buildDataPatch({ filesMap: { [badCodePath]: Buffer.from('nope') }, baseRuntimePayloadFingerprint: baseFp, patchVersion: 2, privateKey: keyA.privateKey }),
        /code_file_rejected/
      );
      const codePack = packPckV3({ [badCodePath]: Buffer.from('nope') });
      const codeManifest = signPatchManifestObject({
        formatVersion: 1, patchVersion: 2, baseRuntimePayloadFingerprint: baseFp, generatedAt: new Date().toISOString(),
        files: [{ path: badCodePath, sha256: sha256Hex(Buffer.from('nope')), rawBytes: 4, rawMB: 0 }],
        pack: { path: 'patch.pck', sha256: sha256Hex(codePack), rawBytes: codePack.length, rawMB: 0 },
        signatureAlgorithm: 'Ed25519', publicKeyId: keyA.publicKeyId,
      }, keyA.privateKey);
      const rCode = verifyDataPatchBundle({ manifest: codeManifest, packBytes: codePack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
      assert.equal(rCode.ok, false);
      assert.equal(rCode.reason, 'code_file_rejected');
    }
    // Inline GDScript inside .tscn MUST also be rejected!
    const inlineGdTscn = Buffer.from('[gd_scene format=3]\n[sub_resource type="GDScript" id="1"]\nscript/source = "extends Node"\n', 'utf8');
    assert.throws(
      () => buildDataPatch({ filesMap: { 'editor_scene.tscn': inlineGdTscn }, baseRuntimePayloadFingerprint: baseFp, patchVersion: 2, privateKey: keyA.privateKey }),
      /code_file_rejected/
    );

    // 8. Path traversal rejected by BOTH builder and runtime verifier!
    for (const travPath of ['../escape.json', '/etc/passwd.json', 'a\\..\\b.json', 'C:evil.json']) {
      assert.throws(
        () => buildDataPatch({ filesMap: { [travPath]: Buffer.from('{}') }, baseRuntimePayloadFingerprint: baseFp, patchVersion: 2, privateKey: keyA.privateKey }),
        /path_traversal/
      );
      const travPack = packPckV3({ [travPath]: Buffer.from('{}') });
      const travManifest = signPatchManifestObject({
        formatVersion: 1, patchVersion: 2, baseRuntimePayloadFingerprint: baseFp, generatedAt: new Date().toISOString(),
        files: [{ path: travPath, sha256: sha256Hex(Buffer.from('{}')), rawBytes: 2, rawMB: 0 }],
        pack: { path: 'patch.pck', sha256: sha256Hex(travPack), rawBytes: travPack.length, rawMB: 0 },
        signatureAlgorithm: 'Ed25519', publicKeyId: keyA.publicKeyId,
      }, keyA.privateKey);
      const rTrav = verifyDataPatchBundle({ manifest: travManifest, packBytes: travPack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
      assert.equal(rTrav.ok, false);
      assert.equal(rTrav.reason, 'path_traversal');
    }

    // 9. Missing file & extra unlisted file inside patch.pck (even when manifest is validly signed for that pack.sha256!)
    const partialPack = packPckV3({ 'data/stage1-config.json': validFilesV2['data/stage1-config.json'] });
    const missingFileManifest = signPatchManifestObject({
      formatVersion: 1, patchVersion: 2, baseRuntimePayloadFingerprint: baseFp, generatedAt: new Date().toISOString(),
      files: builtV2.manifest.files,
      pack: { path: 'patch.pck', sha256: sha256Hex(partialPack), rawBytes: partialPack.length, rawMB: 0 },
      signatureAlgorithm: 'Ed25519', publicKeyId: keyA.publicKeyId,
    }, keyA.privateKey);
    const rMissing = verifyDataPatchBundle({ manifest: missingFileManifest, packBytes: partialPack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.reason, 'missing_file');

    const extraPack = packPckV3({ ...validFilesV2, 'data/unlisted.json': Buffer.from('{"sneaky":true}') });
    const extraFileManifest = signPatchManifestObject({
      formatVersion: 1, patchVersion: 2, baseRuntimePayloadFingerprint: baseFp, generatedAt: new Date().toISOString(),
      files: builtV2.manifest.files,
      pack: { path: 'patch.pck', sha256: sha256Hex(extraPack), rawBytes: extraPack.length, rawMB: 0 },
      signatureAlgorithm: 'Ed25519', publicKeyId: keyA.publicKeyId,
    }, keyA.privateKey);
    const rExtra = verifyDataPatchBundle({ manifest: extraFileManifest, packBytes: extraPack, expectedBaseRuntimePayloadFingerprint: baseFp, publicKeyBytes: keyA.rawPublicKey });
    assert.equal(rExtra.ok, false);
    assert.equal(rExtra.reason, 'extra_file');

    // --- Real Loopback HTTP + Atomic Persistence + Interrupt / Storage-Full / Timeout suite ---
    srvV2 = createLoopbackDataPatchServer({ patchDir: patchV2Dir });
    const infoV2 = await srvV2.start();
    srvV3 = createLoopbackDataPatchServer({ patchDir: patchV3Dir });
    const infoV3 = await srvV3.start();
    srvSlow = createLoopbackDataPatchServer({ patchDir: patchV3Dir, delayMs: 1200 });
    const infoSlow = await srvSlow.start();
    srvAbort = createLoopbackDataPatchServer({ patchDir: patchV3Dir, abortPackAfterBytes: 64 });
    const infoAbort = await srvAbort.start();
    srvTamper = createLoopbackDataPatchServer({ patchDir: patchV2Dir, tamperSignature: true });
    const infoTamper = await srvTamper.start();

    const fsOk = createNodeFsAdapter(storageRoot);
    const logs = [];

    // Positive 1: Fresh startup downloads, verifies, and commits v2 over 127.0.0.1 loopback
    const mgr1 = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns1', fsAdapter: fsOk, log: m => logs.push(m) });
    const res1 = await mgr1.prepareAtStartup({
      manifestUrl: infoV2.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(res1.status, 'applied');
    assert.equal(res1.source, 'remote');
    assert.equal(res1.patchVersion, 2);

    // Positive 2: Subsequent offline boot loads & re-verifies v2 from local cache
    const mgrLocal = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns1', fsAdapter: fsOk, log: m => logs.push(m) });
    const resLocal = await mgrLocal.prepareAtStartup({
      manifestUrl: null,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
    });
    assert.equal(resLocal.status, 'applied');
    assert.equal(resLocal.source, 'local-cache');
    assert.equal(resLocal.patchVersion, 2);

    // Negative 6 (live): Replaying v2 against active v2 is rejected, preserving v2 intact!
    const resReplayLive = await mgrLocal.prepareAtStartup({
      manifestUrl: infoV2.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      requireLoopbackUrl: true,
    });
    assert.equal(resReplayLive.status, 'fallback_previous');
    assert.equal(resReplayLive.rejectedReason, 'version_replay');
    assert.equal(resReplayLive.patchVersion, 2);

    // 10. Download interrupted mid-transfer (v3 socket destroyed after 64 bytes) -> preserves v2 intact!
    const resAbortWithPrev = await mgrLocal.prepareAtStartup({
      manifestUrl: infoAbort.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(resAbortWithPrev.status, 'fallback_previous');
    assert.equal(resAbortWithPrev.patchVersion, 2, 'Interrupted v3 download MUST NOT corrupt active v2');

    // Explicit caller abort() mid-flight on fresh namespace -> falls back cleanly to base!
    const mgrAbortFresh = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns-abort-fresh', fsAdapter: fsOk, log: m => logs.push(m) });
    setTimeout(() => mgrAbortFresh.abort('user_cancelled'), 60);
    const resCallerAbort = await mgrAbortFresh.prepareAtStartup({
      manifestUrl: infoSlow.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(resCallerAbort.status, 'fallback_base');
    assert.equal(resCallerAbort.reason, 'download_interrupted');

    // 11. Storage full / write failure (ENOSPC during v3) -> preserves v2 intact AND falls back cleanly on fresh storage!
    const fsFull = createNodeFsAdapter(storageRoot, { failWrite: true });
    const mgrFullWithPrev = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns1', fsAdapter: fsFull, log: m => logs.push(m) });
    const resFullPrev = await mgrFullWithPrev.prepareAtStartup({
      manifestUrl: infoV3.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(resFullPrev.status, 'fallback_previous');
    assert.equal(resFullPrev.rejectedReason, 'storage_write_failed');
    assert.equal(resFullPrev.patchVersion, 2, 'Storage ENOSPC during v3 MUST NOT damage committed v2');

    const mgrFullFresh = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns-full-fresh', fsAdapter: fsFull, log: m => logs.push(m) });
    const resFullFresh = await mgrFullFresh.prepareAtStartup({
      manifestUrl: infoV2.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(resFullFresh.status, 'fallback_base');
    assert.equal(resFullFresh.reason, 'storage_write_failed');

    // 12. Startup timeout -> aborts cleanly and boots base package!
    const mgrTimeout = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns-timeout', fsAdapter: fsOk, log: m => logs.push(m) });
    const resTimeout = await mgrTimeout.prepareAtStartup({
      manifestUrl: infoSlow.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 200,
      requireLoopbackUrl: true,
    });
    assert.equal(resTimeout.status, 'fallback_base');
    assert.equal(resTimeout.reason, 'timeout');

    // 13. Non-loopback URL rejected when requireLoopbackUrl=true -> falls back to base!
    const mgrNonLoop = new DataPatchManager({ baseStorageDir: storageRoot, storageNamespace: 'ns-nonloop', fsAdapter: fsOk, log: m => logs.push(m) });
    const resNonLoop = await mgrNonLoop.prepareAtStartup({
      manifestUrl: 'https://example.com/patch-manifest.json',
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      requireLoopbackUrl: true,
    });
    assert.equal(resNonLoop.status, 'fallback_base');
    assert.equal(resNonLoop.reason, 'non_loopback_url_rejected');

    // 14. Upgrade v2 -> v3 succeeds monotonically; corrupting local v3 on disk falls back cleanly to base!
    const resUpgrade = await mgrLocal.prepareAtStartup({
      manifestUrl: infoV3.manifestUrl,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
      timeoutMs: 3000,
      requireLoopbackUrl: true,
    });
    assert.equal(resUpgrade.status, 'applied');
    assert.equal(resUpgrade.patchVersion, 3);

    const v3PckOnDisk = path.join(storageRoot, 'godotcsx-data-patch', 'ns1', 'versions', 'v3', 'patch.pck');
    const diskBuf = fs.readFileSync(v3PckOnDisk);
    diskBuf[diskBuf.length - 1] ^= 0xff;
    fs.writeFileSync(v3PckOnDisk, diskBuf);
    const resCorruptLocal = await mgrLocal.prepareAtStartup({
      manifestUrl: null,
      publicKeyBase64: keyA.publicKeyBase64,
      expectedBaseRuntimePayloadFingerprint: baseFp,
    });
    assert.equal(resCorruptLocal.status, 'fallback_base');
    assert.equal(resCorruptLocal.reason, 'pack_hash_mismatch');

    // --- Stage0MiniGameHost boot integration (applied vs tampered fallback) ---
    async function bootMockHost(manifestUrl, ns) {
      const writtenFiles = new Map();
      let calledArgs = null;
      const hostLogs = [];
      const fakePlatform = {
        performance: { now: () => performance.now() },
        crypto: { getRandomValues: arr => crypto.randomFillSync(arr) },
        WXWebAssembly: { instantiate: async () => ({ instance: {}, module: {} }) },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      };
      const fakeApi = {
        createCanvas: () => ({ width: 320, height: 180, style: {} }),
        getWindowInfo: () => ({ windowWidth: 320, windowHeight: 180, pixelRatio: 1, platform: 'devtools' }),
        loadSubpackage: ({ success }) => success(),
        getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(16) }) }),
        getRandomValues: ({ length, success }) => success({ randomValues: crypto.randomBytes(length).buffer }),
      };
      const host = new Stage0MiniGameHost(fakePlatform, {
        api: fakeApi,
        packageIdentity: { runtimePayloadFingerprint: baseFp, wasmDecompressedSha256: 'a'.repeat(64), pckSha256: 'b'.repeat(64), variant: 'aot-strip', moduleProfile: 'slim-2d' },
        dataPatch: {
          manifestUrl,
          publicKeyBase64: keyA.publicKeyBase64,
          baseStorageDir: storageRoot,
          storageNamespace: ns,
          fsAdapter: fsOk,
          timeoutMs: 3000,
          requireLoopbackUrl: true,
        },
        createModule: async () => ({
          FS: {
            mkdirTree() {},
            writeFile(p, bytes) { writtenFiles.set(p, new Uint8Array(bytes)); },
          },
          initConfig() {},
          callMain(args) { calledArgs = args.slice(); },
        }),
      });
      const origLog = host.log.bind(host);
      host.log = msg => { hostLogs.push(String(msg)); origLog(msg); };
      await host.boot();
      return { writtenFiles, calledArgs, hostLogs, patchResult: host.dataPatchResult };
    }

    const appliedBoot = await bootMockHost(infoV2.manifestUrl, 'host-applied');
    assert.equal(appliedBoot.patchResult.status, 'applied');
    assert(appliedBoot.writtenFiles.has('/godotcsx-stage0/data-patch.pck'));
    assert(appliedBoot.calledArgs.includes('--data-patch-pack=/godotcsx-stage0/data-patch.pck'));
    assert.equal(parseDataPatchLog(appliedBoot.hostLogs).status, 'APPLIED');

    const fallbackBoot = await bootMockHost(infoTamper.manifestUrl, 'host-fallback');
    assert.equal(fallbackBoot.patchResult.status, 'fallback_base');
    assert(!fallbackBoot.writtenFiles.has('/godotcsx-stage0/data-patch.pck'));
    assert(!fallbackBoot.calledArgs.some(a => a.startsWith('--data-patch-pack=')));
    assert.equal(parseDataPatchLog(fallbackBoot.hostLogs).status, 'FALLBACK_BASE');
    assert.equal(parseDataPatchLog(fallbackBoot.hostLogs).reason, 'invalid_signature');
  } finally {
    if (srvV2) await srvV2.stop();
    if (srvV3) await srvV3.stop();
    if (srvSlow) await srvSlow.stop();
    if (srvAbort) await srvAbort.stop();
    if (srvTamper) await srvTamper.stop();
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-012 wrapper v6 + verifyWeChatRuntimeLog parses dataPatch applied/fallback logs and restores urlCheck on staging scrub', () => {
  const fix = createFixturePackage();
  const workDir = makeTempDir('godotcsx-012-v6-');
  try {
    // 1. Verify urlCheck is enabled in delivered package, disabled ONLY in isolated staging copy, and restored on scrub
    const pkgCfg = JSON.parse(fs.readFileSync(path.join(fix.pkgDir, 'project.config.json'), 'utf8'));
    assert.equal(pkgCfg.setting.urlCheck, true);

    const stagedDir = path.join(workDir, 'staged-v6');
    const staging = stageIsolatedDevToolsProject({
      preflight: fix.preflight,
      stagedDir,
      requestedAppId: 'wx1234567890abcdef',
      appIdSource: 'test-synthetic',
      alignCompileType: true,
      disableUrlCheck: true,
    });
    assert.equal(staging.urlCheckTemporarilyDisabled, true);
    const duringCfg = JSON.parse(fs.readFileSync(path.join(stagedDir, 'project.config.json'), 'utf8'));
    assert.equal(duringCfg.setting.urlCheck, false);
    assert.equal(duringCfg.appid, 'wx1234567890abcdef');

    // Original delivered package remains untouched
    const pkgCfgAfterStage = JSON.parse(fs.readFileSync(path.join(fix.pkgDir, 'project.config.json'), 'utf8'));
    assert.equal(pkgCfgAfterStage.setting.urlCheck, true);
    assert.equal(pkgCfgAfterStage.appid, 'touristappid');

    // Scrub restores BOTH appid and urlCheck=true (matching finally block on error/timeout/close)
    const scrub = scrubStagedAppId(stagedDir, { restoreUrlCheck: true, targetUrlCheck: true });
    assert.equal(scrub.cleaned, true);
    assert.equal(scrub.urlCheck, true);
    const afterCfg = JSON.parse(fs.readFileSync(path.join(stagedDir, 'project.config.json'), 'utf8'));
    assert.equal(afterCfg.appid, 'touristappid');
    assert.equal(afterCfg.setting.urlCheck, true);

    // 2. Verify wrapper v6 injects dataPatchConfig and verifyWeChatRuntimeLog parses dataPatch status + sceneDataState
    const runId = 'diag-v6test01';
    const uniqueFileName = `godotcsx-stage1-012-${runId}.json`;
    const wrapperOpts = {
      wrapperVersion: 6,
      flushMode: 'coalesced',
      startupMode: 'sequential',
      interactiveProbe: false,
      audioProbe: false,
      probeCycles: 3,
      dataPatchConfig: {
        manifestUrl: 'http://127.0.0.1:49999/patch-manifest.json',
        publicKeyBase64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        timeoutMs: 3000,
        storageNamespace: runId,
        requireLoopbackUrl: true,
      },
    };
    const origGameJs = fs.readFileSync(path.join(fix.pkgDir, 'game.js'), 'utf8');
    const wrapped = buildDiagnosticGameJsWrapper(origGameJs, uniqueFileName, runId, wrapperOpts);
    assert(wrapped.includes('__GODOTCSX_DATA_PATCH_CONFIG__'));
    assert(wrapped.includes('wrapperVersion=6'));
    fs.writeFileSync(path.join(stagedDir, 'game.js'), wrapped, 'utf8');

    const pkgBaseMs = (Date.parse(fix.preflight.packageGeneratedAt) || Date.now());
    const baseLines = buildMinimalAndroidManualLines(fix.preflight, {
      platform: 'devtools',
      sdkVersion: '3.15.0',
      bootedAt: new Date(pkgBaseMs + 5_000).toISOString(),
    });
    const nonTouchLines = baseLines.filter(l =>
      !l.includes('GODOTCSX_HOST_TOUCH') && !l.includes('GODOTCSX_GODOT_INPUT')
      && !l.includes('GODOTCSX_CSHARP_TOUCH') && !l.includes('GODOTCSX_HUD_TOUCH_FEEDBACK')
      && !l.includes('GODOTCSX_HOST_LIFECYCLE') && !l.includes('GODOTCSX_GODOT_WINDOW_EVENT')
      && !l.includes('GODOTCSX_CSHARP_LIFECYCLE') && !l.includes('GODOTCSX_CSHARP_POST_RESUME_FRAME')
      && !l.includes('GODOTCSX_HOST_AUDIO') && !l.includes('GODOTCSX_CSHARP_AUDIO')
    );
    const appliedLines = [
      `GODOTCSX_DIAG_HOOK_READY session=${runId} flushMode=coalesced startupMode=sequential interactiveProbe=false audioProbe=false probeCycles=3 wrapperVersion=6`,
      ...nonTouchLines,
      'GODOTCSX_DATA_PATCH=APPLIED version=2 source=network_update verify_ms=14.5 total_ms=28.2 files=2 pack_mb=0.004',
      'GODOTCSX_DATA_PATCH_MOUNT=PASS path=/godotcsx-stage0/data-patch.pck',
      'GODOTCSX_SCENE_DATA_STATE script=HudPanelNode patch_mounted=1 score_limit=4096 show_banner=True title=HUD-热更-v2-🚀 config_version=2.0 banner_label=patch-v2 bonus_multiplier=3.0',
    ];
    const records = appliedLines.map((text, idx) => ({ level: 'log', text, t: pkgBaseMs + 60_000 + idx * 10, tMono: idx * 10 }));
    const nonEntryCount = fix.preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length;
    const captureJson = {
      schema: 2,
      kind: 'diagnostic-copy-console-mirror',
      completionStatus: 'complete',
      timedOut: false,
      targetEnvironment: 'wechat-devtools',
      runId,
      capturedAt: new Date(pkgBaseMs + 60_000).toISOString(),
      sourcePackageFingerprint: fix.preflight.packageFingerprint,
      wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fix.preflight.hashes.pckSha256,
      variant: fix.preflight.variant,
      moduleProfile: fix.preflight.moduleProfile,
      devtoolsVersion: '1.06.2504060',
      baseLibVersion: '3.15.0',
      platform: 'devtools',
      stagedDir,
      uniqueFileName,
      diagnosticWrapperOptions: wrapperOpts,
      cliAutoExitCode: 0,
      cliAutoError: { hasError: false },
      diagnosticFileFound: true,
      payloadIntegrity: {
        allNonEntryFilesIdentical: true,
        entryWrapperVerified: true,
        checkedFileCount: nonEntryCount,
      },
      recordCount: records.length,
      records,
      lines: appliedLines,
      automatorEventCount: 0,
      automatorLines: [],
    };
    const verified = verifyWeChatRuntimeLog({
      logInput: captureJson,
      preflight: fix.preflight,
      targetEnvironment: 'wechat-devtools',
    });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.diagnosticDiskVerified, true);
    assert.equal(verified.dataPatch.status, 'APPLIED');
    assert.equal(verified.dataPatch.version, 2);
    assert.equal(verified.dataPatch.mountStatus, 'PASS');
    assert.equal(verified.dataPatch.sceneDataState.patchMounted, true);
    assert.equal(verified.dataPatch.sceneDataState.scoreLimit, 4096);
    assert.equal(verified.dataPatch.sceneDataState.configVersion, 2);
    assert.equal(verified.dataPatch.sceneDataState.bonusMultiplier, 3);
    assert.equal(verified.dataPatch.sceneDataState.bannerLabel, 'patch-v2');
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
