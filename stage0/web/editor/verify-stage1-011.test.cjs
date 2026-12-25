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
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');
const { getRequiredStage1Markers, verifyMiniGameSmoke } = require('./verify-minigame-smoke.cjs');
const {
  REPO_ROOT,
  REAL_MINIGAME_HOST_MARKERS,
  buildDiagnosticGameJsWrapper,
  preflightMiniGamePackage,
  stageIsolatedDevToolsProject,
  verifyHostAudioChain,
  verifyWeChatRuntimeLog,
} = require('../../minigame/wechat-devtools-lib.cjs');
const {
  createCaptureSidecar,
  importRawWeChatEvidence,
  classifyEvidenceSlot,
  summarizeImportedEvidence,
} = require('../../minigame/import-wechat-evidence.cjs');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
  const runDir = makeTempDir('godotcsx-011-pkg-');
  const webDir = path.join(runDir, 'web');
  const pkgDir = path.join(runDir, 'minigame-package');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = Buffer.from('\0asm\x01\0\0\0' + 'godotcsx-stage1-011-fixture'.repeat(32));
  const wasmBr = zlib.brotliCompressSync(wasm);
  const runtimeRaw = 'var Godot=(function(){return async function(){return {};};})();if(typeof exports==="object"&&typeof module==="object"){module.exports=Godot;}';
  const wrapped = `${runtimeRaw}\nvar Engine=(function(){return {};})();\n`;
  const pck = packPckV3({
    'project.godot': Buffer.from('[application]\nrun/main_scene="res://main.tscn"\n', 'utf8'),
    'main.tscn': Buffer.from('[gd_scene format=3]\n[node name="Main" type="MonoWasmHost"]\n', 'utf8'),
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

function buildCompleteStage1011Lines({
  preflight = null,
  session = 'diag-011-test',
  runtimeSessionId = null,
  platform = 'android',
  sdkVersion = '3.18.1',
  bootedAt = null,
  includePackageIdentity = true,
  source = 'wx-platform',
  includeDiagHeader = false,
  includeAudioProbeMarker = false,
  includeFullAudioLifecycle = true,
  includeLateCallback = true,
  includeTouchAndResume = true,
  includeWorkerMarkers = false,
  syncCbPlay = false,
  audioDriver = 'Dummy',
} = {}) {
  const effectiveBootedAt = bootedAt || new Date(((preflight && preflight.packageGeneratedAt && Number.isFinite(Date.parse(preflight.packageGeneratedAt))) ? Date.parse(preflight.packageGeneratedAt) : Date.now()) + 5_000).toISOString();
  const lines = [];
  if (includeDiagHeader) {
    lines.push(`GODOTCSX_DIAG_HOOK_READY session=${session} flushMode=coalesced startupMode=sequential interactiveProbe=true audioProbe=${includeAudioProbeMarker} probeCycles=3 wrapperVersion=5`);
  }
  lines.push(`GODOTCSX_AUDIO_CAPABILITIES=${JSON.stringify({
    schema: 1,
    beforeAdaptation: {
      hasAudioContext: true,
      hasWebkitAudioContext: false,
      hasAudioWorkletNode: false,
      hasWxCreateInnerAudioContext: true,
      hasWxCreateWebAudioContext: true,
      hasWxOnAudioInterruptionBegin: true,
      hasWxOnAudioInterruptionEnd: true,
      hasWxSetInnerAudioOption: true,
    },
    afterAdaptation: { hasAudioContext: false, hasWebkitAudioContext: false, hasAudioWorkletNode: false },
    partialAudioContextHidden: true,
    godotExpectedDriver: 'Dummy',
    godotMixerAvailableOnWeChat: false,
    hostAudioBackend: 'wx.createInnerAudioContext',
    hostAudioAssetPath: 'assets/stage1-test-cue.wav',
    userGestureRequired: true,
  })}`);
  if (includePackageIdentity && preflight) {
    lines.push(`GODOTCSX_PACKAGE_IDENTITY=${JSON.stringify({
      schema: 1,
      sessionId: runtimeSessionId || `sess-${crypto.randomBytes(6).toString('hex')}`,
      runtimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
      wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
      pckSha256: preflight.hashes.pckSha256,
      audioAssetSha256: preflight.audioAsset?.present ? preflight.audioAsset.sha256 : null,
      variant: preflight.variant,
      moduleProfile: preflight.moduleProfile,
      packageGeneratedAt: preflight.packageGeneratedAt,
      platform,
      sdkVersion,
      bootedAt: effectiveBootedAt,
    })}`);
  }

  for (const m of REAL_MINIGAME_HOST_MARKERS) lines.push(m);
  if (includeWorkerMarkers) {
    lines.push('GODOTCSX_WX_WASM_PATH=PASS');
    lines.push('GODOTCSX_MINIGAME_TOUCH=PASS');
  }
  lines.push(`GODOTCSX_AUDIO_DRIVER=name=${audioDriver} playback_verified=false`);
  lines.push('GODOTCSX_GODOT_BINDINGS=PASS');
  for (const mod of SAMPLE_AOT_MODULES) lines.push(`GODOTCSX_AOT_MODULE_REGISTERED=${mod}`);
  lines.push(`GODOTCSX_AOT_REGISTERED_COUNT=${SAMPLE_AOT_MODULES.length} managed=1`);
  lines.push('GODOTCSX_MEMORY_BASELINE=48365568');
  lines.push('GODOTCSX_API_TABLE=PASS methods=38 ok');
  for (const m of getRequiredStage1Markers('aot-strip')) {
    if (m === 'GODOTCSX_CHECK_CONTROL_API=PASS') {
      lines.push('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=True');
    } else if (m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS') {
      lines.push('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎');
    } else {
      lines.push(m);
      if (['GODOTCSX_CHECK_SCRIPT_INIT=PASS', 'GODOTCSX_CHECK_HUD_INIT=PASS', 'GODOTCSX_CHECK_GAMESTATE_INIT=PASS'].includes(m)) {
        lines.push(m);
      }
    }
  }
  lines.push('GODOTCSX_CHECK_EXPORT_PROPERTY=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_REVERT=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_CALL=PASS');
  lines.push('GODOTCSX_CHECK_AOT_SIGNAL=PASS');
  lines.push('GODOTCSX_CHECK_AOT_EXPORT=PASS');
  lines.push('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS');
  lines.push('GODOTCSX_CHECK_AOT_SCENE=PASS');
  lines.push('GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=6 set=20 get=64 call=6 free=3');
  lines.push('GODOTCSX_GODOT_HOST_BOOT=PASS');
  lines.push('GODOTCSX_MEMORY_SAMPLE=48365568');
  lines.push(`GODOTCSX_STARTUP_TIMELINE=${JSON.stringify({
    schema: 1,
    startupMode: 'sequential',
    clockSource: 'performance.now',
    entropyMode: 'native.crypto.getRandomValues',
    audioDriver,
    hostAudioBackend: 'wx.createInnerAudioContext',
    parallelWasmAndAssets: false,
    toastOnEveryLog: false,
    toastPolicy: 'fail-only',
    phases: {
      js_entry: { startMs: 0, endMs: 5, durationMs: 5 },
      subpackage_godot: { startMs: 5, endMs: 25, durationMs: 20 },
      subpackage_assets: { startMs: 5, endMs: 30, durationMs: 25 },
      entropy: { startMs: 5, endMs: 7, durationMs: 2 },
      pck_read: { startMs: 30, endMs: 70, durationMs: 40 },
      wasm_instantiate: { startMs: 70, endMs: 1200, durationMs: 1130 },
      pck_mount: { startMs: 1200, endMs: 1210, durationMs: 10 },
      call_main: { startMs: 1210, endMs: 3200, durationMs: 1990 },
      aot_init: { startMs: 1250, endMs: 2600, durationMs: 1350 },
      first_frame: { atMs: 3500 },
      queue_free: { atMs: 3600 },
    },
    milestonesMs: {
      jsEntryMs: 0,
      subpackageGodotDoneMs: 25,
      subpackageAssetsDoneMs: 30,
      entropyDoneMs: 7,
      pckReadDoneMs: 70,
      wasmReadyMs: 1200,
      pckMountDoneMs: 1210,
      callMainDoneMs: 3200,
      aotRegisteredMs: 2600,
      firstFrameMs: 3500,
      queueFreeMs: 3600,
    },
  })}`);

  if (includeTouchAndResume) {
    let touchSeq = 0;
    let batchId = 0;
    let frame = 10;
    let starts = 0;
    let moves = 0;
    let ends = 0;
    let cancels = 0;
    let postResumeStarts = 0;
    let hudTouches = 0;
    let hudCompleted = 0;
    let hudCancels = 0;
    let focusIn = 0;
    let lifeSeq = 0;
    let audioSeq = 0;
    let csAudioSeq = 0;
    const active = new Map();
    let primary = -1;
    const dpr = 1;

    const emitAudioHost = (action, aSrc, status, reason, state, activeInst, extra = '') => {
      audioSeq++;
      lines.push(`GODOTCSX_HOST_AUDIO seq=${audioSeq} action=${action} source=${aSrc} status=${status} reason=${reason} state=${state} active_instances=${activeInst} overlap_prevented=${extra.includes('overlap_prevented=true') ? 'true' : 'false'}${extra ? ' ' + extra.replace(/overlap_prevented=(?:true|false)\s*/g, '').trim() : ''} audible_verified=false`.replace(/\s+/g, ' '));
    };

    const emitTouchBatch = (phase, items, reason = 'platform', audioHook = null) => {
      batchId++;
      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        touchSeq++;
        frame++;
        let dx = 0;
        let dy = 0;
        if (phase === 'start') {
          active.set(it.id, [it.x, it.y]);
          if (primary < 0) primary = it.id;
          starts++;
          if (focusIn > 0) postResumeStarts++;
          hudTouches++;
        } else if (phase === 'move') {
          const prev = active.get(it.id) || [it.x, it.y];
          dx = it.x - prev[0];
          dy = it.y - prev[1];
          active.set(it.id, [it.x, it.y]);
          moves++;
        } else {
          const prev = active.get(it.id) || [it.x, it.y];
          dx = it.x - prev[0];
          dy = it.y - prev[1];
          active.delete(it.id);
          if (primary === it.id) {
            const nxt = active.keys().next();
            primary = nxt.done ? -1 : nxt.value;
          }
          if (phase === 'cancel') { cancels++; hudCancels++; }
          else { ends++; hudCompleted++; }
        }
        const actCount = active.size;
        lines.push(`GODOTCSX_HOST_TOUCH seq=${touchSeq} phase=${phase} source=${source} id=${it.id} css=${it.x},${it.y} canvas=${it.x * dpr},${it.y * dpr} dpr=${dpr}x${dpr} active=${actCount} primary=${primary} batch=${batchId}:${idx + 1}/${items.length} reason=${reason}`);
        if (phase === 'move') {
          lines.push(`GODOTCSX_GODOT_INPUT type=screen_drag phase=move index=${it.id} pos=${it.x},${it.y} rel=${dx},${dy}`);
        } else {
          const isCancel = phase === 'cancel';
          lines.push(`GODOTCSX_GODOT_INPUT type=screen_touch phase=${phase} raw_phase=${phase === 'start' ? 'start' : 'end'} index=${it.id} pressed=${phase === 'start' ? 1 : 0} canceled=0 host_canceled=${isCancel ? 1 : 0} cancel_reason=${isCancel ? reason : 'none'} pos=${it.x},${it.y}`);
        }
        const cReason = phase === 'cancel' ? reason : 'none';
        lines.push(`GODOTCSX_CSHARP_TOUCH script=MyCSharpNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cReason} index=${it.id} pos=${it.x.toFixed(1)},${it.y.toFixed(1)} engine_rel=${dx.toFixed(1)},${dy.toFixed(1)} touch_delta=${dx.toFixed(1)},${dy.toFixed(1)} node_pos=${it.x.toFixed(1)},${it.y.toFixed(1)} active=${actCount} primary=${primary} starts=${starts} moves=${moves} ends=${ends} cancels=${cancels} post_resume_starts=${postResumeStarts}`);
        const w = actCount > 0 ? 280 : 320;
        const h = phase === 'cancel' ? 96 : (actCount > 0 ? 96 + (hudTouches % 4) * 12 : 96 + (hudCompleted % 4) * 12);
        lines.push(`GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cReason} size=${w}x${h} active=${actCount} touches=${hudTouches} completed_taps=${hudCompleted} cancels=${hudCancels} pos=${it.x.toFixed(1)},${it.y.toFixed(1)}`);
        if (audioHook && phase === 'start' && it.id === primary) {
          audioHook();
        }
      }
    };

    if (includeFullAudioLifecycle) {
      emitAudioHost('play', 'host-api', 'blocked', 'no_user_gesture', 'unloaded', 0, 'trigger_seq=0 src=assets/stage1-test-cue.wav');
    }

    // Batched start (triggers C# play -> load -> play -> cb_canplay -> cb_play -> cb_timeupdate)
    emitTouchBatch('start', [{ id: 10, x: 80, y: 60 }, { id: 20, x: 140, y: 90 }], 'platform', () => {
      csAudioSeq++;
      emitAudioHost('load', 'csharp-touch-start', 'loaded', 'none', 'loaded', 1, 'ctx_gen=1 src=assets/stage1-test-cue.wav');
      if (syncCbPlay) {
        emitAudioHost('cb_canplay', 'callback', 'ready', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 src=assets/stage1-test-cue.wav');
        emitAudioHost('cb_play', 'callback', 'playing', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 latency_ms=0.5 first_trigger_status=measured first_trigger_api_latency_ms=0.5 src=assets/stage1-test-cue.wav');
        emitAudioHost('play', 'csharp-touch-start', 'playing', 'started', 'playing', 1, `trigger_seq=${csAudioSeq} op_id=1 ctx_gen=1 first_trigger_status=measured src=assets/stage1-test-cue.wav`);
        lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=touch_start seq=${csAudioSeq} result=1`);
        emitAudioHost('cb_timeupdate', 'callback', 'progress', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 current_time=0.25 duration=0.6');
      } else {
        emitAudioHost('play', 'csharp-touch-start', 'playing', 'started', 'playing', 1, `trigger_seq=${csAudioSeq} op_id=1 ctx_gen=1 first_trigger_status=pending src=assets/stage1-test-cue.wav`);
        lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=touch_start seq=${csAudioSeq} result=1`);
        emitAudioHost('cb_canplay', 'callback', 'ready', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 src=assets/stage1-test-cue.wav');
        emitAudioHost('cb_play', 'callback', 'playing', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 latency_ms=14.5 first_trigger_status=measured first_trigger_api_latency_ms=14.5 src=assets/stage1-test-cue.wav');
        emitAudioHost('cb_timeupdate', 'callback', 'progress', 'none', 'playing', 1, 'op_id=1 ctx_gen=1 current_time=0.25 duration=0.6');
      }
    });
    emitTouchBatch('end', [{ id: 10, x: 80, y: 60 }]);
    emitTouchBatch('move', [{ id: 20, x: 180, y: 110 }]);
    emitTouchBatch('cancel', [{ id: 20, x: 180, y: 110 }], 'platform');

    // 3 Hide/Show cycles (Cycles 1-2 playing -> suspended/resumed; Cycle 3 stopped -> noop)
    for (let c = 1; c <= 3; c++) {
      if (c === 1) {
        emitTouchBatch('start', [{ id: 101, x: 40, y: 30 }, { id: 102, x: 100, y: 70 }], 'platform', () => {
          csAudioSeq++;
          emitAudioHost('play', 'csharp-touch-start', 'playing', 'restarted_single_instance', 'playing', 1, `overlap_prevented=true trigger_seq=${csAudioSeq} op_id=2 ctx_gen=1 first_trigger_status=measured src=assets/stage1-test-cue.wav`);
          lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=touch_start seq=${csAudioSeq} result=1`);
          emitAudioHost('cb_play', 'callback', 'playing', 'none', 'playing', 1, 'op_id=2 ctx_gen=1 latency_ms=11.2 first_trigger_status=measured first_trigger_api_latency_ms=14.5 retrigger_api_latency_ms=11.2 src=assets/stage1-test-cue.wav');
        });
        emitTouchBatch('cancel', [{ id: 101, x: 40, y: 30 }, { id: 102, x: 100, y: 70 }], 'wx.onHide');
      } else if (c === 2) {
        emitTouchBatch('start', [{ id: 102, x: 80, y: 60 }]);
        emitTouchBatch('cancel', [{ id: 102, x: 80, y: 60 }], 'wx.onHide');
      } else {
        if (includeFullAudioLifecycle) {
          emitAudioHost('interruption_begin', source, 'paused', 'wx.onAudioInterruptionBegin', 'paused_by_interruption', 1, 'was_playing=true resumed=false ctx_gen=1');
          emitAudioHost('interruption_end', source, 'resumed', 'wx.onAudioInterruptionEnd', 'playing', 1, 'was_playing=true resumed=true ctx_gen=1');
          emitTouchBatch('start', [{ id: 302, x: 90, y: 12 }], 'platform', () => {
            csAudioSeq++;
            emitAudioHost('pause', 'csharp-hud-zone', 'paused', 'user_pause', 'paused', 1, `trigger_seq=${csAudioSeq} ctx_gen=1`);
            lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=pause trigger=hud_zone seq=${csAudioSeq} result=2`);
          });
          emitTouchBatch('end', [{ id: 302, x: 90, y: 12 }]);
          emitTouchBatch('start', [{ id: 303, x: 30, y: 12 }], 'platform', () => {
            csAudioSeq++;
            emitAudioHost('play', 'csharp-hud-zone', 'playing', 'resumed_from_pause', 'playing', 1, `trigger_seq=${csAudioSeq} ctx_gen=1`);
            lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=hud_zone seq=${csAudioSeq} result=1`);
          });
          emitTouchBatch('end', [{ id: 303, x: 30, y: 12 }]);
          emitTouchBatch('start', [{ id: 304, x: 150, y: 12 }], 'platform', () => {
            csAudioSeq++;
            emitAudioHost('stop', 'csharp-hud-zone', 'stopped', 'user_stop', 'stopped', 1, `trigger_seq=${csAudioSeq} ctx_gen=1`);
            lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=stop trigger=hud_zone seq=${csAudioSeq} result=4`);
          });
          emitTouchBatch('end', [{ id: 304, x: 150, y: 12 }]);
          emitAudioHost('interruption_begin', source, 'noop', 'not_playing', 'stopped', 1, 'was_playing=false resumed=false');
          emitAudioHost('interruption_end', source, 'noop', 'was_not_playing', 'stopped', 1, 'was_playing=false resumed=false');
        }
        emitTouchBatch('start', [{ id: 103, x: 150, y: 12 }]);
        emitTouchBatch('cancel', [{ id: 103, x: 150, y: 12 }], 'wx.onHide');
      }

      lifeSeq++;
      const canceledCnt = c === 1 ? 2 : 1;
      lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lifeSeq} phase=hide cycle=${c} source=${source} visibility=hidden hidden=true canceled_touches=${canceledCnt} active_after=0`);
      lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005');
      for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) {
        lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_out cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
      }
      if (c < 3) {
        emitAudioHost('hide_suspend', source, 'paused', 'wx.onHide', 'paused_by_hide', 1, 'was_playing=true resumed=false ctx_gen=1');
      } else {
        emitAudioHost('hide_suspend', source, 'noop', 'not_playing', 'stopped', 1, 'was_playing=false resumed=false');
      }

      lifeSeq++;
      focusIn++;
      lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lifeSeq} phase=show cycle=${c} source=${source} visibility=visible hidden=false active_touches=0`);
      lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004');
      for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) {
        lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=${s} instance=1 phase=focus_in cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
      }
      if (c < 3) {
        emitAudioHost('show_resume', source, 'resumed', 'wx.onShow', 'playing', 1, 'was_playing=true resumed=true ctx_gen=1');
      } else {
        emitAudioHost('show_resume', source, 'noop', 'was_not_playing', 'stopped', 1, 'was_playing=false resumed=false');
      }

      for (const prf of [1, 3]) {
        frame += 2;
        for (const s of ['MyCSharpNode', 'HudPanelNode', 'GameStateNode']) {
          lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=${s} instance=1 cycle=${c} frame=${frame} post_resume_frames=${prf} active_touches=0 starts=${starts}`);
        }
      }

      if (c === 3 && includeFullAudioLifecycle) {
        emitTouchBatch('start', [{ id: 203, x: 210, y: 12 }], 'platform', () => {
          csAudioSeq++;
          emitAudioHost('destroy', 'csharp-hud-zone', 'destroyed', 'user_destroy', 'destroyed', 0, `trigger_seq=${csAudioSeq} ctx_gen=1 current_gen=2`);
          lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=destroy trigger=hud_zone seq=${csAudioSeq} result=5`);
        });
        emitTouchBatch('end', [{ id: 203, x: 210, y: 12 }]);
        if (includeLateCallback) {
          emitAudioHost('late_callback_ignored', 'callback', 'ignored', 'destroyed_context', 'destroyed', 0, 'ctx_gen=1 current_gen=2 cb=onPlay');
        }
        emitTouchBatch('start', [{ id: 305, x: 30, y: 12 }], 'platform', () => {
          csAudioSeq++;
          emitAudioHost('load', 'csharp-hud-zone', 'loaded', 'none', 'loaded', 1, 'ctx_gen=3 src=assets/stage1-test-cue.wav');
          emitAudioHost('play', 'csharp-hud-zone', 'playing', 'started', 'playing', 1, `trigger_seq=${csAudioSeq} op_id=9 ctx_gen=3 first_trigger_status=measured src=assets/stage1-test-cue.wav`);
          lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=play trigger=hud_zone seq=${csAudioSeq} result=1`);
          emitAudioHost('cb_play', 'callback', 'playing', 'none', 'playing', 1, 'op_id=9 ctx_gen=3 latency_ms=12.4 first_trigger_status=measured first_trigger_api_latency_ms=14.5 src=assets/stage1-test-cue.wav');
        });
        emitTouchBatch('end', [{ id: 305, x: 30, y: 12 }]);
        emitTouchBatch('start', [{ id: 307, x: 210, y: 12 }], 'platform', () => {
          csAudioSeq++;
          emitAudioHost('destroy', 'csharp-hud-zone', 'destroyed', 'user_destroy', 'destroyed', 0, `trigger_seq=${csAudioSeq} ctx_gen=3 current_gen=4`);
          lines.push(`GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance=1 frame=${frame} action=destroy trigger=hud_zone seq=${csAudioSeq} result=5`);
        });
        emitTouchBatch('end', [{ id: 307, x: 210, y: 12 }]);
      } else {
        emitTouchBatch('start', [{ id: 200 + c, x: 90 + 10 * c, y: 70 + 10 * c }]);
        emitTouchBatch('move', [{ id: 200 + c, x: 105 + 10 * c, y: 80 + 10 * c }]);
        emitTouchBatch('end', [{ id: 200 + c, x: 105 + 10 * c, y: 80 + 10 * c }]);
      }
    }
  }

  if (includeAudioProbeMarker) {
    lines.push(`GODOTCSX_AUDIO_PROBE=PASS session=${session} source=event-injection`);
    lines.push(`GODOTCSX_EVENT_INJECTION_PROBE=PASS session=${session} source=event-injection cycles=3`);
  }
  if (includeWorkerMarkers) {
    lines.push('GODOTCSX_MINIGAME_HOST=PASS');
  }
  return lines;
}

test('STAGE1-011 packager bundles self-authored WAV cue, supports --audio-file override / --no-audio-cue, and rejects missing custom audio', () => {
  const defaultFix = createFixturePackage();
  const customDir = makeTempDir('godotcsx-011-audio-');
  const noCueFix = createFixturePackage({ noAudioCue: true });
  try {
    assert.equal(defaultFix.manifest.audioAsset.present, true);
    assert.equal(defaultFix.manifest.audioAsset.path, 'assets/stage1-test-cue.wav');
    assert.equal(defaultFix.manifest.audioAsset.sourceKind, 'self-authored-pcm-wav');
    assert.equal(defaultFix.preflight.audioAsset.present, true);
    assert(defaultFix.preflight.audioAsset.rawMB > 0 && defaultFix.preflight.audioAsset.rawMB < 0.05);

    assert.equal(noCueFix.manifest.audioAsset.present, false);
    assert.equal(noCueFix.preflight.audioAsset.present, false);

    // Custom local WAV file override
    const customWav = path.join(customDir, 'custom-cue.wav');
    fs.copyFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'assets', 'stage1-test-cue.wav'), customWav);
    const customFix = createFixturePackage({ audioFilePath: customWav });
    try {
      assert.equal(customFix.manifest.audioAsset.present, true);
      assert.equal(customFix.manifest.audioAsset.sourceKind, 'custom-local-file');
    } finally {
      fs.rmSync(customFix.runDir, { recursive: true, force: true });
    }

    // Missing custom audio file must fail cleanly!
    const missingOut = path.join(customDir, 'out-missing');
    assert.throws(
      () => buildWeChatMiniGamePackage(defaultFix.webDir, missingOut, {
        aotStrip: true,
        buildManifestPath: path.join(defaultFix.runDir, 'build-manifest.json'),
        audioFilePath: path.join(customDir, 'does-not-exist.wav'),
      }),
      /Requested local --audio-file not found/
    );
  } finally {
    fs.rmSync(defaultFix.runDir, { recursive: true, force: true });
    fs.rmSync(noCueFix.runDir, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
  }
});

test('STAGE1-011 verifyHostAudioChain validates complete audio lifecycle and rejects leaks, spoofed audible_verified, or missing hide/show distinction', () => {
  const lines = buildCompleteStage1011Lines({ source: 'wx-platform', includeFullAudioLifecycle: true });
  const chain = verifyHostAudioChain(lines, {
    requireCapabilities: true,
    requireCSharpTrigger: true,
    requireCallbacks: true,
    requireLifecycleTransitions: true,
    requireInterruptionLifecycle: true,
    requireNoGestureBlock: true,
    requireFinalDestroy: true,
  });
  assert.equal(chain.status, 'passed');
  assert.equal(chain.maxActiveInstances, 1);
  assert.equal(chain.finalActiveInstances, 0);
  assert.equal(chain.audibleConfirmedByHuman, false);
  assert.equal(chain.firstTriggerLatencyMs, 14.5);
  assert(chain.overlapPreventedCount >= 1);
  assert(chain.lateCallbacksIgnoredCount >= 1);

  // Negative 1: Automated host line claiming audible_verified=true -> REJECT!
  const spoofedAudible = lines.map(l => l.includes('action=cb_play') ? l.replace('audible_verified=false', 'audible_verified=true') : l);
  assert.throws(() => verifyHostAudioChain(spoofedAudible, {}), /illegally claimed audible_verified=true/);

  // Negative 2: Leaked second active instance (active_instances=2) -> REJECT!
  const leaked = lines.map(l => l.includes('overlap_prevented=true') ? l.replace('active_instances=1', 'active_instances=2') : l);
  assert.throws(() => verifyHostAudioChain(leaked, {}), /leaked or exceeded single active instance/);

  // Negative 3: Stopped hide/show illegally auto-resuming -> REJECT!
  const badStoppedResume = lines.map(l =>
    (l.includes('action=show_resume') && l.includes('was_playing=false'))
      ? l.replace('status=noop reason=was_not_playing state=stopped', 'status=resumed reason=wx.onShow state=playing').replace('resumed=false', 'resumed=true')
      : l
  );
  assert.throws(() => verifyHostAudioChain(badStoppedResume, { requireLifecycleTransitions: true }), /Missing hide\/show noop cycle while stopped/);
});

test('STAGE1-011 zero-edit evidence importer preserves raw .txt unchanged, grades 6 statuses separately, and blocks all spoofed/mixed/fatal cases', () => {
  const fix1 = createFixturePackage();
  const fix2 = createFixturePackage({ noAudioCue: true }); // distinct packageFingerprint
  const workDir = makeTempDir('godotcsx-011-import-');
  try {
    const capturedAt = new Date((Date.parse(fix1.preflight.packageGeneratedAt) || Date.now()) + 60_000).toISOString();

    // 1. Positive: Zero-edit plain-text Android raw console log + human audible confirmation
    const androidRawPath = path.join(workDir, 'android-vconsole.txt');
    const androidLines = buildCompleteStage1011Lines({
      preflight: fix1.preflight,
      platform: 'android',
      source: 'wx-platform',
      includeFullAudioLifecycle: true,
    });
    fs.writeFileSync(androidRawPath, `${androidLines.join('\n')}\n`, 'utf8');
    const androidShaBefore = sha256(fs.readFileSync(androidRawPath));

    const androidImported = importRawWeChatEvidence({
      preflight: fix1.preflight,
      rawFilePath: androidRawPath,
      targetEnvironment: 'android-device',
      overrides: {
        runId: 'android-real-01',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'android',
        os: 'Android',
        osVersion: 'Android 14',
        model: 'Pixel 8',
        wechatVersion: '8.0.54',
        touchSource: 'manual-touch',
        lifecycleSource: 'manual-lifecycle',
        heardAudio: 'yes',
        operatorConfirmed: true,
        cueDescription: 'Two distinct 440Hz->660Hz non-music test beeps heard from speaker',
        confirmedAt: new Date(Date.parse(capturedAt) + 60_000).toISOString(),
        platformMemoryMB: 62.5,
      },
    });
    assert.equal(sha256(fs.readFileSync(androidRawPath)), androidShaBefore, 'Raw .txt file MUST remain byte-identical');
    assert.equal(androidImported.importInfo.rawLogUnmodified, true);
    assert.equal(androidImported.importInfo.rawInputFormat, 'plain-text');
    assert.equal(androidImported.verdicts.bootStatus, 'passed');
    assert.equal(androidImported.verdicts.touchStatus, 'passed');
    assert.equal(androidImported.verdicts.resumeStatus, 'passed');
    assert.equal(androidImported.verdicts.godotMixerAudioStatus, 'unavailable_dummy_driver');
    assert.equal(androidImported.verdicts.wechatHostAudioApiStatus, 'passed');
    assert.equal(androidImported.verdicts.audibleHumanConfirmationStatus, 'confirmed');

    // 2. Positive: iOS High-Performance ON vs OFF without human audible confirmation -> audible stays blocked_pending_human_confirmation!
    const iosOnLines = buildCompleteStage1011Lines({
      preflight: fix1.preflight,
      platform: 'ios',
      source: 'wx-platform',
      includeFullAudioLifecycle: true,
    });
    const iosOnRawPath = path.join(workDir, 'ios-on-vconsole.txt');
    fs.writeFileSync(iosOnRawPath, `${iosOnLines.join('\n')}\n`, 'utf8');
    const iosOnImported = importRawWeChatEvidence({
      preflight: fix1.preflight,
      rawFilePath: iosOnRawPath,
      targetEnvironment: 'ios-high-perf-on',
      overrides: {
        runId: 'ios-on-01',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'ios',
        os: 'iOS',
        osVersion: 'iOS 18.2',
        model: 'iPhone 15',
        wechatVersion: '8.0.54',
        iosHighPerf: 'on',
      },
    });
    assert.equal(iosOnImported.verdicts.wechatHostAudioApiStatus, 'passed');
    assert.equal(iosOnImported.verdicts.audibleHumanConfirmationStatus, 'blocked_pending_human_confirmation');

    // 3. Negative: Dummy driver claiming Godot mixer audio passed -> REJECTED!
    assert.throws(
      () => verifyWeChatRuntimeLog({
        logInput: {
          targetEnvironment: 'android-device',
          runId: 'dummy-mixer-claim',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'android',
          sourcePackageFingerprint: fix1.preflight.packageFingerprint,
          deviceInfo: { os: 'Android', osVersion: 'Android 14', model: 'Pixel 8', wechatVersion: '8.0.54' },
          audioEvidence: { godotMixerStatus: 'passed', playbackVerified: true },
          lines: androidLines,
        },
        preflight: fix1.preflight,
        targetEnvironment: 'android-device',
      }),
      /Dummy.*cannot prove real Godot mixer audio playback/
    );

    // 4. Negative: Event-injection / diagnostic capture claiming human audible confirmation -> REJECTED!
    const injLines = buildCompleteStage1011Lines({
      preflight: fix1.preflight,
      platform: 'devtools',
      session: 'diag-aud-spoof',
      source: 'event-injection',
      includeDiagHeader: true,
      includeAudioProbeMarker: true,
    });
    const diagStageDir = path.join(workDir, 'staged-diag-aud-spoof');
    fs.cpSync(fix1.pkgDir, diagStageDir, { recursive: true });
    const wrapOpts = { wrapperVersion: 5, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: true, audioProbe: true, probeCycles: 3 };
    fs.writeFileSync(
      path.join(diagStageDir, 'game.js'),
      buildDiagnosticGameJsWrapper(fs.readFileSync(path.join(fix1.pkgDir, 'game.js'), 'utf8'), 'u.json', 'diag-aud-spoof', wrapOpts),
      'utf8'
    );
    const nonEntryCount = fix1.preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length;
    assert.throws(
      () => verifyWeChatRuntimeLog({
        logInput: {
          schema: 2,
          kind: 'diagnostic-copy-event-injection-probe',
          targetEnvironment: 'wechat-devtools',
          runId: 'diag-aud-spoof',
          capturedAt,
          devtoolsVersion: '2.02.0',
          baseLibVersion: '3.18.1',
          platform: 'devtools',
          sourcePackageFingerprint: fix1.preflight.packageFingerprint,
          stagedDir: diagStageDir,
          uniqueFileName: 'u.json',
          diagnosticWrapperOptions: wrapOpts,
          diagnosticFileFound: true,
          cliAutoExitCode: 0,
          payloadIntegrity: { allNonEntryFilesIdentical: true, entryWrapperVerified: true, checkedFileCount: nonEntryCount },
          audibleConfirmation: { heardAudio: true, operatorConfirmed: true, confirmedAt: capturedAt, cueDescription: 'spoofed' },
          records: injLines.map((text, idx) => ({ level: 'log', text, t: Date.parse(capturedAt) + idx * 10, tMono: idx * 10 })),
          lines: injLines,
        },
        preflight: fix1.preflight,
        targetEnvironment: 'wechat-devtools',
      }),
      /Rejected audible confirmation claim on automated\/diagnostic\/event-injection capture/
    );

    // 5. Negative: Wrong package fingerprint -> REJECTED!
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix1.preflight,
        rawFilePath: androidRawPath,
        targetEnvironment: 'android-device',
        overrides: {
          runId: 'wrong-pkg',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'android',
          os: 'Android',
          osVersion: 'Android 14',
          model: 'Pixel 8',
          wechatVersion: '8.0.54',
          packageFingerprint: fix2.preflight.packageFingerprint,
        },
      }),
      /sourcePackageFingerprint does not match preflight/
    );

    // 6. Negative: Cross-session splicing (two GODOTCSX_DIAG_HOOK_READY sessions) -> REJECTED!
    const splicedPath = path.join(workDir, 'spliced.txt');
    const devLines = buildCompleteStage1011Lines({ preflight: fix1.preflight, platform: 'devtools', source: 'wx-platform' });
    fs.writeFileSync(splicedPath, [
      'GODOTCSX_DIAG_HOOK_READY session=s1 flushMode=coalesced startupMode=sequential interactiveProbe=false audioProbe=false probeCycles=3 wrapperVersion=5',
      ...devLines,
      'GODOTCSX_DIAG_HOOK_READY session=s2 flushMode=coalesced startupMode=sequential interactiveProbe=false audioProbe=false probeCycles=3 wrapperVersion=5',
    ].join('\n'), 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix1.preflight,
        rawFilePath: splicedPath,
        targetEnvironment: 'wechat-devtools',
        overrides: { runId: 's1', capturedAt, devtoolsVersion: '2.02.0', baseLibVersion: '3.18.1', platform: 'devtools' },
      }),
      /Cross-session log splicing detected/
    );

    // 7. Negative: Wrong iOS High-Performance mode (ios-high-perf-on with iosHighPerf=off) -> REJECTED!
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix1.preflight,
        rawFilePath: iosOnRawPath,
        targetEnvironment: 'ios-high-perf-on',
        overrides: {
          runId: 'ios-wrong-mode',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'ios',
          os: 'iOS',
          osVersion: 'iOS 18.2',
          model: 'iPhone 15',
          wechatVersion: '8.0.54',
          iosHighPerf: 'off',
        },
      }),
      /ios-high-perf-on requires deviceInfo.iosHighPerformanceMode === true/
    );

    // 8. Negative: Event-injection log masquerading as Android physical device -> REJECTED!
    const injRawPath = path.join(workDir, 'inj.txt');
    fs.writeFileSync(injRawPath, `${injLines.join('\n')}\n`, 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix1.preflight,
        rawFilePath: injRawPath,
        targetEnvironment: 'android-device',
        overrides: {
          runId: 'spoof-android',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'android',
          os: 'Android',
          osVersion: 'Android 14',
          model: 'Pixel 8',
          wechatVersion: '8.0.54',
        },
      }),
      /Contradictory override for 'platform'|Rejected IDE\/event-injection|simulator\/diagnostic/
    );

    // 9. Negative: Metadata-only hostAudioStatus=passed without C#->host audio lines -> REJECTED!
    const bootOnlyLines = buildCompleteStage1011Lines({ preflight: fix1.preflight, platform: 'android', includeTouchAndResume: false });
    assert.throws(
      () => verifyWeChatRuntimeLog({
        logInput: {
          targetEnvironment: 'android-device',
          runId: 'meta-only-audio',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'android',
          sourcePackageFingerprint: fix1.preflight.packageFingerprint,
          deviceInfo: { os: 'Android', osVersion: 'Android 14', model: 'Pixel 8', wechatVersion: '8.0.54' },
          audioEvidence: { hostAudioStatus: 'passed' },
          lines: bootOnlyLines,
        },
        preflight: fix1.preflight,
        targetEnvironment: 'android-device',
      }),
      /Missing GODOTCSX_HOST_AUDIO events/
    );

    // 10. Negative: Trailing fatal exception at end of otherwise valid log -> REJECTED!
    const trailingFatalPath = path.join(workDir, 'trailing-fatal.txt');
    fs.writeFileSync(trailingFatalPath, [...androidLines, 'TypeError: Cannot read properties of null (reading "play")'].join('\n'), 'utf8');
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix1.preflight,
        rawFilePath: trailingFatalPath,
        targetEnvironment: 'android-device',
        overrides: {
          runId: 'trailing-fatal',
          capturedAt,
          baseLibVersion: '3.18.1',
          platform: 'android',
          os: 'Android',
          osVersion: 'Android 14',
          model: 'Pixel 8',
          wechatVersion: '8.0.54',
        },
      }),
      /fatal\/failure event/
    );

    // 11. Summarize positive + negative (rejects mixed packages, duplicate slots, duplicate raw log hashes, duplicate sessionId!)
    const iosOnDistinctLines = buildCompleteStage1011Lines({
      preflight: fix1.preflight,
      platform: 'ios',
      source: 'wx-platform',
      includeFullAudioLifecycle: true,
    });
    const iosOnRawDistinct = path.join(workDir, 'ios-on-distinct.txt');
    fs.writeFileSync(iosOnRawDistinct, `${iosOnDistinctLines.join('\n')}\n`, 'utf8');
    const iosOnDistinct = importRawWeChatEvidence({
      preflight: fix1.preflight,
      rawFilePath: iosOnRawDistinct,
      targetEnvironment: 'ios-high-perf-on',
      overrides: {
        runId: 'ios-on-distinct-01',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'ios',
        os: 'iOS',
        osVersion: 'iOS 18.2',
        model: 'iPhone 15',
        wechatVersion: '8.0.54',
        iosHighPerf: 'on',
      },
    });
    const summary = summarizeImportedEvidence({
      preflight: fix1.preflight,
      verifiedInputs: [androidImported, iosOnDistinct],
    });
    assert.equal(summary.importedCount, 2);
    assert.equal(summary.sourceEvidenceReverified, true);
    assert.equal(summary.environments.androidDevice.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    assert.equal(summary.environments.iosHighPerfOn.verdicts.audibleHumanConfirmationStatus, 'blocked_pending_human_confirmation');
    assert.equal(summary.environments.iosHighPerfOff, null);

    // Negative summary A: duplicate raw log hash across two slots -> REJECTED!
    const androidImportedSameRaw = importRawWeChatEvidence({
      preflight: fix1.preflight,
      rawFilePath: iosOnRawPath,
      targetEnvironment: 'ios-high-perf-off',
      overrides: {
        runId: 'ios-off-dup-raw',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'ios',
        os: 'iOS',
        osVersion: 'iOS 18.2',
        model: 'iPhone 15',
        wechatVersion: '8.0.54',
        iosHighPerf: 'off',
      },
    });
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix1.preflight, verifiedInputs: [iosOnImported, androidImportedSameRaw] }),
      /Refused duplicate runtime sessionId|Refused duplicate raw log hash/
    );

    // Negative summary B: mixing two different rounds/devices into same androidDevice slot -> REJECTED!
    const androidRaw2 = path.join(workDir, 'android-2.txt');
    const androidLines2 = buildCompleteStage1011Lines({ preflight: fix1.preflight, platform: 'android', source: 'wx-platform' });
    fs.writeFileSync(androidRaw2, `${androidLines2.join('\n')}\n`, 'utf8');
    const androidImported2 = importRawWeChatEvidence({
      preflight: fix1.preflight,
      rawFilePath: androidRaw2,
      targetEnvironment: 'android-device',
      overrides: {
        runId: 'android-real-02',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'android',
        os: 'Android',
        osVersion: 'Android 14',
        model: 'Xiaomi 14',
        wechatVersion: '8.0.54',
      },
    });
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix1.preflight, verifiedInputs: [androidImported, androidImported2] }),
      /Refused mixing multiple sessions\/devices\/rounds into slot 'androidDevice'/
    );

    // Negative summary C: mixing different package fingerprint -> REJECTED!
    const pkg2Lines = buildCompleteStage1011Lines({ preflight: fix2.preflight, platform: 'ios', source: 'wx-platform' });
    const pkg2RawPath = path.join(workDir, 'pkg2-ios.txt');
    fs.writeFileSync(pkg2RawPath, `${pkg2Lines.join('\n')}\n`, 'utf8');
    const pkg2Imported = importRawWeChatEvidence({
      preflight: fix2.preflight,
      rawFilePath: pkg2RawPath,
      targetEnvironment: 'ios-high-perf-off',
      overrides: {
        runId: 'ios-off-pkg2',
        capturedAt,
        baseLibVersion: '3.18.1',
        platform: 'ios',
        os: 'iOS',
        osVersion: 'iOS 18.2',
        model: 'iPhone 15',
        wechatVersion: '8.0.54',
        iosHighPerf: 'off',
      },
    });
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix1.preflight, verifiedInputs: [androidImported, pkg2Imported] }),
      /does not match preflight|Refused mixed-package evidence/
    );
  } finally {
    fs.rmSync(fix1.runDir, { recursive: true, force: true });
    fs.rmSync(fix2.runDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('STAGE1-011 verifyMiniGameSmoke enforces --require-stage1-011 while preserving legacy-009 and stage1-010 compatibility', () => {
  const fixture = createFixturePackage();
  try {
    const pkgManifest = JSON.parse(fs.readFileSync(path.join(fixture.pkgDir, 'package-manifest.json'), 'utf8'));
    const buildManifest = JSON.parse(fs.readFileSync(path.join(fixture.runDir, 'build-manifest.json'), 'utf8'));
    const templateHashes = JSON.parse(fs.readFileSync(path.join(fixture.runDir, 'template-hashes.json'), 'utf8'));
    const runtimeEntry = pkgManifest.packageFiles.find(f => f.path === 'code/runtime.js');
    const gameJsonEntry = pkgManifest.packageFiles.find(f => f.path === 'game.json');

    const lines011 = buildCompleteStage1011Lines({
      preflight: fixture.preflight,
      platform: 'Chrome simulation',
      source: 'chrome-worker-simulation',
      includeFullAudioLifecycle: true,
      includeLateCallback: true,
      includeWorkerMarkers: true,
    });
    const smoke011 = {
      route: 'net10-aot-strip-eh-js',
      aotStrip: true,
      effectiveHostProfile: 'stage1-011',
      sceneCheck: 'PASS',
      fatalEvents: [],
      failedRequests: [],
      checks: {
        engineStarted: true,
        subpackageGodot: true,
        subpackageAssets: true,
        wasmPath: true,
        minigameWasm: true,
        pckRead: true,
        randomValuesFromPlatform: true,
        touchCoordinatesAdapted: true,
        touchSceneChainSimulated: true,
        batchedTouchAndCancelSimulated: true,
        resumeLifecycleSimulated: true,
        startupTimelineRecorded: true,
        hostAudioLifecycleSimulated: true,
        hotReloadIsolation: true,
        godotManagedChecks: true,
        minigameHost: true,
      },
      peakWasmMemoryBytes: 48365568,
      peakJsHeapUsedBytes: 2097152,
      packageVerification: {
        packageFingerprint: pkgManifest.packageFingerprint,
        packageHostRuntimeJsSha256: runtimeEntry.sha256,
        packageGameJsonSha256: gameJsonEntry.sha256,
        packageTotalBytes: pkgManifest.totalBytes,
        wasmDecompressedMatchesWeb: true,
        pckMatchesWeb: true,
        packageWasmDecompressedSha256: pkgManifest.wasmDecompressedSha256,
        webRuntimeJsSha256: templateHashes.find(e => path.basename(e.path) === 'godot.runtime.js').sha256.toLowerCase(),
      },
      events: lines011.map(v => ({ type: 'console', level: 'log', values: [v] })),
    };

    const res011 = verifyMiniGameSmoke({
      smokeRecord: smoke011,
      packageManifest: pkgManifest,
      buildManifest,
      templateHashes,
      webDir: fixture.webDir,
      packageDir: fixture.pkgDir,
      requireStage1011: true,
    });
    assert.equal(res011.effectiveHostProfile, 'stage1-011');
    assert.equal(res011.hostAudioChain.status, 'passed');
    assert.equal(res011.hostAudioChain.finalActiveInstances, 0);

    // Stage1-010 profile record must be rejected by --require-stage1-011!
    const smoke010Profile = { ...smoke011, effectiveHostProfile: 'stage1-010' };
    assert.throws(
      () => verifyMiniGameSmoke({
        smokeRecord: smoke010Profile,
        packageManifest: pkgManifest,
        buildManifest,
        templateHashes,
        requireStage1011: true,
      }),
      /Expected effectiveHostProfile='stage1-011'/
    );
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('P0 STAGE1-011 archive protection & run-stage1-011.ps1 protect stage1-007..010, foreign OutputDir, and read-only -ExistingRunDir', () => {
  const fixture = createFixturePackage();
  const script = path.join(__dirname, 'run-stage1-011.ps1');
  const foreignDir = makeTempDir('godotcsx-011-foreign-');
  const existingRunFixture = makeTempDir('godotcsx-011-ro-existing-');
  const scratchOut = makeTempDir('godotcsx-011-ro-out-');
  try {
    for (const rel of [
      ['stage1-007', 'forbidden'],
      ['stage1-008', 'forbidden'],
      ['stage1-009', 'forbidden'],
      ['stage1-010', 'implementation-02', 'forbidden'],
    ]) {
      assert.throws(
        () => stageIsolatedDevToolsProject({
          preflight: fixture.preflight,
          stagedDir: path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', ...rel),
        }),
        /read-only archived directory/
      );
    }

    const foreignAcc = path.join(foreignDir, 'acceptance.json');
    const sentinel = path.join(foreignDir, 'keep-me.txt');
    const foreignPayload = JSON.stringify({ workOrder: 'FOREIGN-011', intact: true }, null, 2);
    fs.writeFileSync(foreignAcc, foreignPayload, 'utf8');
    fs.writeFileSync(sentinel, 'SENTINEL-011\n', 'utf8');

    const resForeign = spawnSync('pwsh', ['-NoProfile', '-File', script, '-OutputDir', foreignDir], { encoding: 'utf8' });
    assert.notEqual(resForeign.status, 0);
    assert.equal(fs.readFileSync(foreignAcc, 'utf8'), foreignPayload);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SENTINEL-011\n');

    const resProtected010 = spawnSync('pwsh', [
      '-NoProfile', '-File', script,
      '-OutputDir', path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-010', 'implementation-02'),
    ], { encoding: 'utf8' });
    assert.notEqual(resProtected010.status, 0);

    // Read-only -ExistingRunDir invariant (hash + mtime untouched even on failure)
    const fakeInputPath = path.join(existingRunFixture, 'input.txt');
    fs.writeFileSync(fakeInputPath, 'frozen-011\n', 'utf8');
    fs.writeFileSync(path.join(existingRunFixture, 'build-manifest.json'), JSON.stringify({
      projectRoot: existingRunFixture,
      inputHashes: [{ path: fakeInputPath, sha256: sha256(fs.readFileSync(fakeInputPath)).toUpperCase() }],
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(existingRunFixture, 'template-hashes.json'), '[]\n', 'utf8');
    fs.writeFileSync(path.join(existingRunFixture, 'verified.json'), '{"sentinel":"ro-011"}\n', 'utf8');

    const snap = dir => fs.readdirSync(dir).sort().map(name => {
      const full = path.join(dir, name);
      return { name, sha: sha256(fs.readFileSync(full)), mtimeMs: fs.statSync(full).mtimeMs };
    });
    const before = snap(existingRunFixture);
    const resRo = spawnSync('pwsh', [
      '-NoProfile', '-File', script,
      '-OutputDir', scratchOut,
      '-ExistingRunDir', existingRunFixture,
    ], { encoding: 'utf8' });
    assert.notEqual(resRo.status, 0);
    assert.deepEqual(snap(existingRunFixture), before, '-ExistingRunDir files must remain 100% untouched');

    // Protect stage1-011/implementation-01/02, review-*, recheck-*, verification-* from accidental overwrite!
    for (const protectedSub of ['implementation-01', 'implementation-02', 'review-01', 'review-02', 'recheck-02', 'verification-01']) {
      const targetProtected = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', 'stage1-011', protectedSub);
      if (fs.existsSync(targetProtected)) {
        const resProt = spawnSync('pwsh', ['-NoProfile', '-File', script, '-OutputDir', targetProtected], { encoding: 'utf8' });
        assert.notEqual(resProt.status, 0, `run-stage1-011.ps1 must refuse writing into read-only ${protectedSub}`);
      }
    }
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(foreignDir, { recursive: true, force: true });
    fs.rmSync(existingRunFixture, { recursive: true, force: true });
    fs.rmSync(scratchOut, { recursive: true, force: true });
  }
});

test('STAGE1-011 R1/R2/R4/R5 review-01 ported 16 negative scenarios + positive sync/recovery/sidecar + --output collision protection (isolated temp dir)', () => {
  const fix = createFixturePackage();
  const oldFix = createFixturePackage({ noAudioCue: true });
  const tempDir = makeTempDir('godotcsx-011-r2-review-');
  const importerCli = path.join(REPO_ROOT, 'stage0', 'minigame', 'import-wechat-evidence.cjs');
  try {
    const capturedAt = new Date((Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000).toISOString();
    const preflightPath = path.join(tempDir, 'preflight.json');
    fs.writeFileSync(preflightPath, JSON.stringify(fix.preflight, null, 2), 'utf8');

    const nonEntryCount = fix.preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length;
    const makeDiagCapture = (runId, wrapOpts, lines) => {
      const staged = path.join(tempDir, `staged-${runId}`);
      fs.cpSync(fix.pkgDir, staged, { recursive: true });
      fs.writeFileSync(
        path.join(staged, 'game.js'),
        buildDiagnosticGameJsWrapper(fs.readFileSync(path.join(fix.pkgDir, 'game.js'), 'utf8'), `${runId}.json`, runId, wrapOpts),
        'utf8'
      );
      return {
        schema: 2,
        kind: wrapOpts.interactiveProbe ? 'diagnostic-copy-event-injection-probe' : 'diagnostic-copy-console-mirror',
        targetEnvironment: 'wechat-devtools',
        runId,
        capturedAt,
        devtoolsVersion: '2.02.2612010',
        baseLibVersion: '3.18.1',
        platform: 'devtools',
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: 'aot-strip',
        moduleProfile: 'slim-2d',
        stagedDir: staged,
        uniqueFileName: `${runId}.json`,
        diagnosticWrapperOptions: wrapOpts,
        diagnosticFileFound: true,
        completionStatus: 'complete',
        timedOut: false,
        cliAutoExitCode: 0,
        payloadIntegrity: { allNonEntryFilesIdentical: true, entryWrapperVerified: true, checkedFileCount: nonEntryCount },
        records: lines.map((text, idx) => ({ level: 'log', text, t: Date.parse(capturedAt) + idx * 10, tMono: idx * 10 })),
        lines,
      };
    };

    const bootWrap = { wrapperVersion: 5, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: false, audioProbe: false, probeCycles: 3 };
    const injWrap = { wrapperVersion: 5, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: true, audioProbe: true, probeCycles: 3 };
    const bootLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'devtools',
      session: 'diag-boot-r2',
      includeDiagHeader: false,
      includeTouchAndResume: false,
    });
    bootLines.unshift('GODOTCSX_DIAG_HOOK_READY session=diag-boot-r2 flushMode=coalesced startupMode=sequential interactiveProbe=false audioProbe=false probeCycles=3 wrapperVersion=5');
    const injLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'devtools',
      session: 'diag-inj-r2',
      source: 'event-injection',
      includeDiagHeader: true,
      includeAudioProbeMarker: true,
      includeFullAudioLifecycle: true,
    });

    const bootCap = makeDiagCapture('diag-boot-r2', bootWrap, bootLines);
    const injCap = makeDiagCapture('diag-inj-r2', injWrap, injLines);
    const oldLinesNoId = buildCompleteStage1011Lines({
      preflight: oldFix.preflight,
      includePackageIdentity: false,
      platform: 'devtools',
      includeTouchAndResume: false,
    });
    const oldCap = {
      ...bootCap,
      runId: 'diag-old-010',
      sourcePackageFingerprint: oldFix.preflight.packageFingerprint,
      records: oldLinesNoId.map((text, idx) => ({ level: 'log', text, t: Date.parse(capturedAt) + idx * 10, tMono: idx * 10 })),
      lines: oldLinesNoId,
    };

    // --- 2 Positives (originalBoot, originalInjection) ---
    const okBoot = verifyWeChatRuntimeLog({ preflight: fix.preflight, logInput: bootCap, targetEnvironment: 'wechat-devtools' });
    assert.equal(okBoot.bootStatus, 'passed');
    assert.equal(classifyEvidenceSlot(okBoot), 'wechatDevToolsDiagnosticBoot');

    const okInj = verifyWeChatRuntimeLog({ preflight: fix.preflight, logInput: injCap, targetEnvironment: 'wechat-devtools' });
    assert.equal(okInj.wechatHostAudioApiStatus, 'event_injection_passed');
    assert.equal(okInj.firstTriggerTimingStatus, 'measured');
    assert.equal(okInj.firstTriggerApiLatencyMs, 14.5);
    assert.equal(okInj.retriggerApiLatencyMs, 11.2);
    assert.equal(classifyEvidenceSlot(okInj), 'wechatDevToolsEventInjection');

    // --- Positive: Legitimate synchronous cb_play before play log ---
    const syncLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'android',
      source: 'wx-platform',
      syncCbPlay: true,
    });
    const syncRaw = path.join(tempDir, 'sync-android.txt');
    fs.writeFileSync(syncRaw, `${syncLines.join('\n')}\n`, 'utf8');
    const syncImp = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: syncRaw,
      targetEnvironment: 'android-device',
      overrides: { capturedAt, os: 'Android', osVersion: 'Android 14', model: 'Pixel 8', wechatVersion: '8.0.54' },
    });
    assert.equal(syncImp.verdicts.wechatHostAudioApiStatus, 'passed');
    assert.equal(syncImp.verified.firstTriggerTimingStatus, 'measured');
    assert.equal(syncImp.verified.firstTriggerApiLatencyMs, 0.5);

    // --- Positive: Legitimate error-then-recovery (cb_error on ctx_gen=3 followed by destroy + reload ctx_gen=5 + cb_play) ---
    const recLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'android',
      source: 'wx-platform',
    });
    const reloadCbIdx = recLines.findLastIndex(l => l.includes('action=cb_play ') && l.includes('ctx_gen=3'));
    assert(reloadCbIdx > 0);
    // Replace reload cb_play with cb_error, then insert recovery play + cb_play right after (renumbering seq cleanly).
    const beforeErr = recLines.slice(0, reloadCbIdx);
    const afterErr = recLines.slice(reloadCbIdx + 1);
    const errLine = recLines[reloadCbIdx]
      .replace('action=cb_play', 'action=cb_error')
      .replace('status=playing reason=none state=playing', 'status=failed reason=inner_audio_error state=error err_code=10003');
    const recPlayLine = 'GODOTCSX_HOST_AUDIO seq=999 action=play source=host-api status=playing reason=recovery_retry state=playing active_instances=1 overlap_prevented=false op_id=12 ctx_gen=3 first_trigger_status=measured src=assets/stage1-test-cue.wav audible_verified=false';
    const recCbPlayLine = 'GODOTCSX_HOST_AUDIO seq=1000 action=cb_play source=callback status=playing reason=none state=playing active_instances=1 overlap_prevented=false op_id=12 ctx_gen=3 latency_ms=9.5 first_trigger_status=measured first_trigger_api_latency_ms=14.5 src=assets/stage1-test-cue.wav audible_verified=false';
    let reseq = 0;
    const recoveredFull = [...beforeErr, errLine, recPlayLine, recCbPlayLine, ...afterErr].map(l => {
      if (!l.includes('GODOTCSX_HOST_AUDIO ')) return l;
      reseq++;
      return l.replace(/seq=\d+ /, `seq=${reseq} `);
    });
    const recChain = verifyHostAudioChain(recoveredFull, { expectedPlayerInstanceId: 1, requireFinalDestroy: true, requireUnambiguousFirstTrigger: true });
    assert.equal(recChain.status, 'passed');
    assert.equal(recChain.recoveredFromErrorCount, 1);

    // --- Ported 16 Negative Scenarios from review-01/evidence-review.cjs (ALL 16 MUST REJECT!) ---
    const alterInj = fn => {
      const x = structuredClone(injCap);
      fn(x);
      x.recordCount = x.records.length;
      x.lines = x.records.map(r => r.text);
      return verifyWeChatRuntimeLog({ preflight: fix.preflight, logInput: x, targetEnvironment: 'wechat-devtools' });
    };
    const fakeConf = { heardAudio: 'yes', operatorConfirmed: true, cueDescription: 'negative review fixture' };
    const writeRawAndImport = (name, lines, extra = {}, target = 'wechat-devtools') => {
      const f = path.join(tempDir, `neg-${name}.txt`);
      fs.writeFileSync(f, `${lines.join('\n')}\n`, 'utf8');
      const md = target === 'wechat-devtools'
        ? { platform: 'devtools', devtoolsVersion: '2.02.2612010' }
        : { platform: 'android', os: 'Android', osVersion: 'Android 14', model: 'Review-fixture', wechatVersion: '8.0.54' };
      return importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: f, targetEnvironment: target, overrides: { ...md, baseLibVersion: '3.18.1', ...extra } });
    };

    // 1. oldJson
    assert.throws(() => verifyWeChatRuntimeLog({ preflight: fix.preflight, logInput: oldCap, targetEnvironment: 'wechat-devtools' }), /sourcePackageFingerprint does not match/);
    // 2. wrongCsActions
    assert.throws(() => alterInj(x => x.records.forEach(r => { if (r.text.includes('GODOTCSX_CSHARP_AUDIO')) r.text = r.text.replace('action=play', 'action=stop').replace('result=1', 'result=4'); })), /C# audio action mismatch|disagrees with host action/);
    // 3. foreignCsInstance
    assert.throws(() => alterInj(x => x.records.forEach(r => { if (r.text.includes('GODOTCSX_CSHARP_AUDIO')) r.text = r.text.replace('instance=1 ', 'instance=991 '); })), /Foreign C# audio instance/);
    // 4. callbacksUnrelatedCtx
    assert.throws(() => alterInj(x => x.records.forEach(r => { if (r.text.includes('action=cb_')) r.text = r.text.replace(/ctx_gen=\d+/, 'ctx_gen=999'); })), /unrelated or inactive ctx_gen=999/);
    // 5. noCallbacks
    assert.throws(() => alterInj(x => x.records.forEach(r => { if (r.text.includes('action=cb_play ')) r.text = r.text.replace('action=cb_play ', 'action=cb_stop '); })), /no valid active-context InnerAudioContext onPlay callback/);
    // 6. failedAfterPlayback
    assert.throws(() => alterInj(x => {
      const r = x.records.findLast(rec => rec.text.includes('action=cb_play '));
      r.text = r.text.replace('action=cb_play', 'action=cb_error').replace('status=playing reason=none state=playing', 'status=failed reason=inner_audio_error state=error err_code=10003');
    }), /Unrecovered host audio error/);
    // 7. decreasingTime
    assert.throws(() => alterInj(x => {
      const rr = x.records.filter(r => r.text.includes('GODOTCSX_HOST_AUDIO'));
      [rr[3].t, rr[3].tMono] = [rr.at(-1).t + 1, rr.at(-1).tMono + 1];
    }), /Non-monotonic record/);
    // 8. fatalAtEnd
    assert.throws(() => alterInj(x => x.records.push({ ...x.records.at(-1), text: 'Uncaught TypeError: review', level: 'error' })), /fatal\/failure event/);
    // 9. oldPlainTextUnchanged (no GODOTCSX_PACKAGE_IDENTITY -> refuses to auto-fill preflight fingerprint or Date.now!)
    assert.throws(() => writeRawAndImport('old-plain', oldLinesNoId, { runId: 'diag-old-010' }), /missing GODOTCSX_PACKAGE_IDENTITY/);
    // 10. injectionPlainTextUnchanged (raw text of event-injection + audible confirmation -> detected from lines & rejected!)
    assert.throws(() => writeRawAndImport('inj-plain', injLines, { runId: 'diag-inj-r2', ...fakeConf }), /Rejected audible confirmation claim on automated\/diagnostic\/event-injection/);
    // 11. injectionPlainTextAndroid
    assert.throws(() => writeRawAndImport('inj-android', injLines, { runId: 'diag-inj-r2', ...fakeConf }, 'android-device'), /Contradictory override for 'platform'|simulator\/diagnostic|IDE\/event-injection/);
    // 12. priorConsoleOnlyAndroid (plain console lines without GODOTCSX_PACKAGE_IDENTITY)
    assert.throws(() => writeRawAndImport('prior-console-android', oldLinesNoId, {}, 'android-device'), /missing GODOTCSX_PACKAGE_IDENTITY/);

    // Construct valid-identity Android plain boot lines to prove hostOnlyNoCallback & noCsNoTouchHasCallback ALSO fail even WITH current package identity!
    const plainAndroidBoot = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'android',
      includeTouchAndResume: false,
    });
    const injHostLines = injLines.filter(l => l.includes('GODOTCSX_HOST_AUDIO'));
    const hostOnlySlice = injHostLines.slice(1, injHostLines.findIndex(l => l.includes('action=cb_play ')) + 1)
      .map((l, idx) => l.replace(/seq=\d+ /, `seq=${idx + 1} `));
    // 13. hostOnlyNoCallback (load + play with source=csharp-touch-start, 0 C#, 0 cb_play)
    assert.throws(() => writeRawAndImport('host-only-no-cb', [...plainAndroidBoot, ...hostOnlySlice.slice(0, 2)], {}, 'android-device'), /zero GODOTCSX_CSHARP_AUDIO/);
    // 14. noCsNoTouchHasCallback (load + play + cb_play without C#/touch + audible confirmation)
    assert.throws(() => writeRawAndImport('no-cs-has-cb', [...plainAndroidBoot, ...hostOnlySlice], fakeConf, 'android-device'), /zero GODOTCSX_CSHARP_AUDIO/);
    // Also test host-api source (not claiming C#) without C# triggers -> NEVER passes wechatHostAudioApiStatus nor unlocks audible confirmation!
    const hostApiOnly = hostOnlySlice.map(l => l.replace('source=csharp-touch-start', 'source=host-api'));
    assert.throws(() => writeRawAndImport('host-api-only-heard', [...plainAndroidBoot, ...hostApiOnly], fakeConf, 'android-device'), /Audible confirmation cannot pass without verified C#-triggered host audio/);
    const hostApiNoHeard = writeRawAndImport('host-api-only-noheard', [...plainAndroidBoot, ...hostApiOnly], {}, 'android-device');
    assert.equal(hostApiNoHeard.verdicts.wechatHostAudioApiStatus, 'host_only_no_scene_trigger');
    assert.equal(hostApiNoHeard.verdicts.audibleHumanConfirmationStatus, 'blocked_pending_human_confirmation');

    // 15. manualBootTwice
    assert.throws(() => writeRawAndImport('double-boot', [...plainAndroidBoot, ...plainAndroidBoot], {}, 'android-device'), /Cross-session log splicing|Duplicate engine\/host initialization/);
    // 16. summaryMetadataOnly (bare metadata object without rawLogSha256 & sourceEnvelope)
    const bareSummaryInput = {
      status: 'passed',
      targetEnvironment: 'android-device',
      deviceInfo: { os: 'Android' },
      sourcePackageFingerprint: fix.preflight.packageFingerprint,
      wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fix.preflight.hashes.pckSha256,
      bootStatus: 'passed',
      touchStatus: 'passed',
      resumeStatus: 'passed',
      wechatHostAudioApiStatus: 'passed',
      audibleHumanConfirmationStatus: 'confirmed',
    };
    assert.throws(() => summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [bareSummaryInput] }), /metadata-only summaries are forbidden/);

    // Extra R1 negative: tampered verified verdict inside valid bundle -> caught by summarize source re-verification!
    const tamperedBundle = structuredClone(syncImp);
    tamperedBundle.verified.audibleHumanConfirmationStatus = 'confirmed';
    assert.throws(() => summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [tamperedBundle] }), /Tampered or inconsistent summary input/);

    // --- R4 Negative: Ambiguous first-trigger (2nd play before 1st cb_play, matching diag-a74de491 pattern) ---
    assert.throws(() => alterInj(x => {
      const idxPlay1 = x.records.findIndex(r => r.text.includes('action=play ') && r.text.includes('trigger_seq=1'));
      const idxCbPlay1 = x.records.findIndex(r => r.text.includes('action=cb_play '));
      assert(idxPlay1 > 0 && idxCbPlay1 > idxPlay1);
      // Inject an intervening overlap play before 1st cb_play with monotonic timestamps and re-sequence HOST_AUDIO lines
      const prevRec = x.records[idxCbPlay1 - 1];
      x.records.splice(idxCbPlay1, 0, {
        level: 'log',
        t: prevRec.t + 1,
        tMono: prevRec.tMono + 1,
        text: 'GODOTCSX_HOST_AUDIO seq=999 action=play source=host-api status=playing reason=restarted_single_instance state=playing active_instances=1 overlap_prevented=true op_id=99 ctx_gen=1 src=assets/stage1-test-cue.wav audible_verified=false',
      });
      let s = 0;
      for (const rec of x.records) {
        if (rec.text.includes('GODOTCSX_HOST_AUDIO ')) {
          s++;
          rec.text = rec.text.replace(/seq=\d+ /, `seq=${s} `);
        }
      }
    }), /First-trigger API callback latency is not unambiguously measured \(status='ambiguous_retriggered'/);

    // --- Sidecar creation positive + tampered rawLogSha256 negative ---
    const sidecarPath = path.join(tempDir, 'sync-sidecar.json');
    const sidecar = createCaptureSidecar({
      preflight: fix.preflight,
      preflightPath,
      rawFilePath: syncRaw,
      targetEnvironment: 'android-device',
      outputPath: sidecarPath,
      overrides: { capturedAt, os: 'Android', osVersion: 'Android 14', model: 'Pixel 8', wechatVersion: '8.0.54' },
    });
    assert.equal(sidecar.rawLogSha256, sha256(fs.readFileSync(syncRaw)));
    const impWithSidecar = importRawWeChatEvidence({
      preflight: fix.preflight,
      preflightPath,
      rawFilePath: syncRaw,
      targetEnvironment: 'android-device',
      metaSidecarPath: sidecarPath,
    });
    assert.equal(impWithSidecar.importInfo.packageBindingSource, 'runtime-package-identity+bound-sidecar');
    const badSidecarPath = path.join(tempDir, 'bad-sidecar.json');
    fs.writeFileSync(badSidecarPath, JSON.stringify({ ...sidecar, rawLogSha256: '0'.repeat(64) }, null, 2), 'utf8');
    assert.throws(() => importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: syncRaw, targetEnvironment: 'android-device', metaSidecarPath: badSidecarPath }), /rawLogSha256.*does not match/);

    // --- R5 CLI --output collision protection (raw exact, raw case-alias, preflight, sidecar, summarize input) ---
    const syncRawBefore = fs.readFileSync(syncRaw);
    const prefBefore = fs.readFileSync(preflightPath);
    const sidecarBefore = fs.readFileSync(sidecarPath);

    // 1) --output == --raw (same path)
    const r5SameRaw = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', syncRaw,
    ], { encoding: 'utf8' });
    assert.notEqual(r5SameRaw.status, 0);
    assert.match(r5SameRaw.stderr, /resolves to the same file as --raw/);
    assert(fs.readFileSync(syncRaw).equals(syncRawBefore), 'Raw file must remain byte-identical after rejected --output collision');

    // 2) --output == --raw via Windows case-insensitive alias + relative '..' segment
    const aliasRaw = path.join(tempDir, 'sub', '..', path.basename(syncRaw).toUpperCase());
    const r5AliasRaw = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', aliasRaw,
    ], { encoding: 'utf8' });
    assert.notEqual(r5AliasRaw.status, 0);
    assert.match(r5AliasRaw.stderr, /resolves to the same file as --raw/);
    assert(fs.readFileSync(syncRaw).equals(syncRawBefore));

    // 3) --output == --preflight
    const r5SamePref = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', preflightPath,
    ], { encoding: 'utf8' });
    assert.notEqual(r5SamePref.status, 0);
    assert.match(r5SamePref.stderr, /resolves to the same file as --preflight/);
    assert(fs.readFileSync(preflightPath).equals(prefBefore));

    // 4) --output == --meta
    const r5SameMeta = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', sidecarPath,
    ], { encoding: 'utf8' });
    assert.notEqual(r5SameMeta.status, 0);
    assert.match(r5SameMeta.stderr, /resolves to the same file as --meta/);
    assert(fs.readFileSync(sidecarPath).equals(sidecarBefore));

    // 5) summarize --output == --inputs[0]
    const importedOut = path.join(tempDir, 'sync-imported.json');
    const r5GoodImport = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', importedOut,
    ], { encoding: 'utf8' });
    assert.equal(r5GoodImport.status, 0, r5GoodImport.stderr);
    const importedBefore = fs.readFileSync(importedOut);
    const r5SameSumInput = spawnSync(process.execPath, [
      importerCli, 'summarize', '--preflight', preflightPath, '--inputs', importedOut, '--output', importedOut,
    ], { encoding: 'utf8' });
    assert.notEqual(r5SameSumInput.status, 0);
    assert.match(r5SameSumInput.stderr, /resolves to the same file as --inputs\[0\]/);
    assert(fs.readFileSync(importedOut).equals(importedBefore));

    // 6) --output == hard-link alias of --raw
    const hardLinkRaw = path.join(tempDir, 'sync-hardlink.txt');
    fs.linkSync(syncRaw, hardLinkRaw);
    const r5HardLink = spawnSync(process.execPath, [
      importerCli, 'import', '--preflight', preflightPath, '--raw', syncRaw, '--meta', sidecarPath, '--target', 'android-device', '--output', hardLinkRaw,
    ], { encoding: 'utf8' });
    assert.notEqual(r5HardLink.status, 0);
    assert.match(r5HardLink.stderr, /resolves to the same file as --raw/);
    assert(fs.readFileSync(syncRaw).equals(syncRawBefore));
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(oldFix.runDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('STAGE1-011 R6/R7/R8/R9 review-02 ported boundary scenarios (10 newly closed negatives + 6 controls + 3 existing negatives + legacy preflight guard)', () => {
  const fix = createFixturePackage();
  const tempDir = makeTempDir('godotcsx-011-r3-boundary-');
  const file = n => path.join(tempDir, n);
  const save = (n, v) => {
    const p = file(n);
    fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2), 'utf8');
    return p;
  };
  try {
    const capturedAt = new Date((Date.parse(fix.preflight.packageGeneratedAt) || Date.now()) + 60_000).toISOString();
    const nonEntryCount = fix.preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length;
    const makeDiag = (runId, wrapOpts, lines) => {
      const staged = file(`staged-${runId}`);
      fs.cpSync(fix.pkgDir, staged, { recursive: true });
      fs.writeFileSync(
        path.join(staged, 'game.js'),
        buildDiagnosticGameJsWrapper(fs.readFileSync(path.join(fix.pkgDir, 'game.js'), 'utf8'), `${runId}.json`, runId, wrapOpts),
        'utf8'
      );
      return {
        schema: 2,
        kind: wrapOpts.interactiveProbe ? 'diagnostic-copy-event-injection-probe' : 'diagnostic-copy-console-mirror',
        targetEnvironment: 'wechat-devtools',
        runId,
        capturedAt,
        devtoolsVersion: '2.02.2612010',
        baseLibVersion: '3.18.1',
        platform: 'devtools',
        sourcePackageFingerprint: fix.preflight.packageFingerprint,
        wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
        pckSha256: fix.preflight.hashes.pckSha256,
        variant: 'aot-strip',
        moduleProfile: 'slim-2d',
        stagedDir: staged,
        uniqueFileName: `${runId}.json`,
        diagnosticWrapperOptions: wrapOpts,
        diagnosticFileFound: true,
        completionStatus: 'complete',
        timedOut: false,
        cliAutoExitCode: 0,
        payloadIntegrity: { allNonEntryFilesIdentical: true, entryWrapperVerified: true, checkedFileCount: nonEntryCount },
        records: lines.map((text, idx) => ({ level: 'log', text, t: Date.parse(capturedAt) + idx * 10, tMono: idx * 10 })),
        lines,
      };
    };

    const bootWrap = { wrapperVersion: 5, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: false, audioProbe: false, probeCycles: 3 };
    const injWrap = { wrapperVersion: 5, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: true, audioProbe: true, probeCycles: 3 };
    const plainBootLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'devtools',
      bootedAt: capturedAt,
      runtimeSessionId: 'sess-r3-boot-ctrl',
      includeTouchAndResume: false,
    });
    const oldLinesNoId = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      includePackageIdentity: false,
      platform: 'devtools',
      includeTouchAndResume: false,
    });
    const injLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'devtools',
      bootedAt: capturedAt,
      session: 'diag-r3-inj',
      runtimeSessionId: 'sess-r3-inj-ctrl',
      source: 'event-injection',
      includeDiagHeader: true,
      includeAudioProbeMarker: true,
      includeFullAudioLifecycle: true,
    });
    const injCap = makeDiag('diag-r3-inj', injWrap, injLines);
    const injJsonPath = save('inj.json', injCap);

    // Controls & existing negatives (same-platform host-only, old plain text, wrong first-play op_id):
    const bootTxtPath = save('boot-ctrl.txt', plainBootLines.join('\n'));
    const ctrlBoot = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: bootTxtPath,
      targetEnvironment: 'wechat-devtools',
      overrides: { devtoolsVersion: '2.02.2612010' },
    });
    assert.equal(ctrlBoot.verdicts.bootStatus, 'passed');
    assert.equal(ctrlBoot.verified.packageIdentity.sessionId, 'sess-r3-boot-ctrl');

    const hostOnly = injLines.filter(l => l.includes('GODOTCSX_HOST_AUDIO')).slice(1, 4).map((l, i) => l.replace(/seq=\d+ /, `seq=${i + 1} `));
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('same-plat-nocs.txt', [...plainBootLines, ...hostOnly.slice(0, 2)].join('\n')),
        targetEnvironment: 'wechat-devtools',
        overrides: { devtoolsVersion: '2.02.2612010' },
      }),
      /zero GODOTCSX_CSHARP_AUDIO/
    );
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('same-plat-nocs-heard.txt', [...plainBootLines, ...hostOnly].join('\n')),
        targetEnvironment: 'wechat-devtools',
        overrides: { devtoolsVersion: '2.02.2612010', operatorConfirmed: true, heardAudio: 'yes', cueDescription: 'test' },
      }),
      /zero GODOTCSX_CSHARP_AUDIO/
    );
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('old-text.txt', oldLinesNoId.join('\n')),
        targetEnvironment: 'wechat-devtools',
        overrides: { devtoolsVersion: '2.02.2612010' },
      }),
      /missing GODOTCSX_PACKAGE_IDENTITY/
    );

    // --- R6 (4 newly closed negatives): JSON envelope MUST NOT bypass GODOTCSX_PACKAGE_IDENTITY ---
    const oldInNewEnv = {
      schema: 2,
      runId: 'review-mixed-envelope',
      platform: 'devtools',
      capturedAt,
      targetEnvironment: 'wechat-devtools',
      devtoolsVersion: '2.02.2612010',
      baseLibVersion: '3.18.1',
      sourcePackageFingerprint: fix.preflight.packageFingerprint,
      wasmDecompressedSha256: fix.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fix.preflight.hashes.pckSha256,
      lines: oldLinesNoId,
    };
    // R6-1: old-raw-lines-in-new-json
    assert.throws(
      () => importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: save('r6-old.json', oldInNewEnv), targetEnvironment: 'wechat-devtools' }),
      /missing required GODOTCSX_PACKAGE_IDENTITY/
    );
    // R6-2: old-raw-lines-in-new-android-json
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('r6-old-android.json', {
          ...oldInNewEnv,
          targetEnvironment: 'android-device',
          devtoolsVersion: null,
          platform: 'android',
          deviceInfo: { os: 'Android', osVersion: '14', model: 'review-fixture', wechatVersion: '8.0.54' },
        }),
        targetEnvironment: 'android-device',
      }),
      /missing required GODOTCSX_PACKAGE_IDENTITY/
    );
    // R6-3: standard-identity-missing
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('r6-removed.json', { ...oldInNewEnv, lines: plainBootLines.filter(l => !l.includes('GODOTCSX_PACKAGE_IDENTITY=')) }),
        targetEnvironment: 'wechat-devtools',
      }),
      /missing required GODOTCSX_PACKAGE_IDENTITY/
    );

    // Manual Android fixture (for R6-4, R7, R9 controls & negatives):
    const manualLines = buildCompleteStage1011Lines({
      preflight: fix.preflight,
      platform: 'android',
      bootedAt: capturedAt,
      runtimeSessionId: 'sess-r3-manual-android',
      source: 'wx-platform',
    });
    const manualTxtPath = save('android-manual.txt', manualLines.join('\n'));
    const androidInfo = {
      os: 'Android', osVersion: '14', model: 'test-fixture', wechatVersion: '8.0.54', platform: 'android',
      touchSource: 'manual-touch', lifecycleSource: 'manual-lifecycle',
      operatorConfirmed: true, heardAudio: 'yes', cueDescription: 'test assertion only',
    };
    const ctrlManual = importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: manualTxtPath, targetEnvironment: 'android-device', overrides: androidInfo });
    assert.equal(ctrlManual.verdicts.audibleHumanConfirmationStatus, 'confirmed');
    assert.equal(ctrlManual.verdicts.wechatHostAudioProgressStatus, 'passed');

    // R6-4: manual-json-no-identity with self-declared requireRuntimeIdentity:false -> MUST IGNORE FLAG & REJECT!
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: save('r6-manual-no-id.json', {
          ...ctrlManual.sourceEnvelope,
          lines: manualLines.filter(l => !l.includes('GODOTCSX_PACKAGE_IDENTITY=')),
          requireRuntimeIdentity: false,
        }),
        targetEnvironment: 'android-device',
      }),
      /missing required GODOTCSX_PACKAGE_IDENTITY/
    );

    // R6-5: Legacy preflight without runtimePayloadFingerprint CANNOT enter device or manual IDE slots (only legacy DevTools diagnostic replay)!
    const legacyPreflight = { ...fix.preflight, runtimePayloadFingerprint: null, packageIdentityEmbedded: false };
    assert.throws(
      () => verifyWeChatRuntimeLog({
        preflight: legacyPreflight,
        logInput: {
          ...oldInNewEnv,
          targetEnvironment: 'android-device',
          devtoolsVersion: null,
          platform: 'android',
          deviceInfo: { os: 'Android', osVersion: '14', model: 'legacy-spoof', wechatVersion: '8.0.54' },
        },
        targetEnvironment: 'android-device',
      }),
      /Legacy preflight without runtimePayloadFingerprint may only replay legacy DevTools diagnostic captures/
    );
    assert.throws(
      () => verifyWeChatRuntimeLog({ preflight: legacyPreflight, logInput: oldInNewEnv, targetEnvironment: 'wechat-devtools' }),
      /Legacy preflight without runtimePayloadFingerprint may only replay legacy DevTools diagnostic captures/
    );
    const legacyBootCap = makeDiag('diag-legacy-boot', { ...bootWrap, wrapperVersion: 4 }, [
      'GODOTCSX_DIAG_HOOK_READY session=diag-legacy-boot flushMode=coalesced startupMode=sequential interactiveProbe=false audioProbe=false probeCycles=3 wrapperVersion=4',
      ...oldLinesNoId,
    ]);
    assert.equal(verifyWeChatRuntimeLog({ preflight: legacyPreflight, logInput: legacyBootCap, targetEnvironment: 'wechat-devtools' }).bootStatus, 'passed');

    // --- R7: Negative hearing sidecar imports cleanly with heard=failed & independent verdicts; CLI --heard-audio yes conflict REJECTED! ---
    const noHearCard = file('no-hear-sidecar.json');
    createCaptureSidecar({
      preflight: fix.preflight,
      rawFilePath: manualTxtPath,
      targetEnvironment: 'android-device',
      outputPath: noHearCard,
      overrides: { ...androidInfo, heardAudio: 'no' },
    });
    const ctrlNegHear = importRawWeChatEvidence({
      preflight: fix.preflight,
      rawFilePath: manualTxtPath,
      targetEnvironment: 'android-device',
      metaSidecarPath: noHearCard,
    });
    assert.equal(ctrlNegHear.verdicts.bootStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.touchStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.resumeStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.wechatHostAudioApiStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.wechatHostAudioCallbackStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.wechatHostAudioProgressStatus, 'passed');
    assert.equal(ctrlNegHear.verdicts.audibleHumanConfirmationStatus, 'failed');
    assert(ctrlNegHear.verified.manualChecklistGaps.includes('human_audible_confirmation_failed'));
    const negHearSummary = summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [ctrlNegHear] });
    assert.equal(negHearSummary.environments.androidDevice.verdicts.audibleHumanConfirmationStatus, 'failed');
    assert.equal(negHearSummary.environments.androidDevice.verdicts.bootStatus, 'passed');

    // R7 conflict: sidecar heardAudio=false vs CLI --heard-audio yes -> MUST REJECT!
    assert.throws(
      () => importRawWeChatEvidence({
        preflight: fix.preflight,
        rawFilePath: manualTxtPath,
        targetEnvironment: 'android-device',
        metaSidecarPath: noHearCard,
        overrides: { heardAudio: 'yes' },
      }),
      /Contradictory override for 'audibleConfirmation\.heardAudio'/
    );

    // --- R8 (3 newly closed progress negatives + existing first-play-wrong-operation) ---
    const editInj = fn => {
      const c = structuredClone(injCap);
      fn(c);
      c.lines = c.records.map(r => r.text);
      return verifyWeChatRuntimeLog({ preflight: fix.preflight, logInput: c, targetEnvironment: 'wechat-devtools' });
    };
    // R8-1: no-progress-zero (all current_time=0 -> progress MUST be not_observed, NOT passed!)
    const zeroProg = editInj(c => c.records.forEach(r => {
      if (r.text.includes('action=cb_timeupdate ')) r.text = r.text.replace(/current_time=\S+/, 'current_time=0');
    }));
    assert.equal(zeroProg.wechatHostAudioCallbackStatus, 'passed');
    assert.equal(zeroProg.wechatHostAudioProgressStatus, 'not_observed');
    assert.equal(zeroProg.hostAudioChain.positiveProgressCallbackCount, 0);

    // R8-2: no-progress-fields (missing current_time & duration -> progress MUST be not_observed!)
    const noFieldProg = editInj(c => c.records.forEach(r => {
      if (r.text.includes('action=cb_timeupdate ')) r.text = r.text.replace(/current_time=\S+ duration=\S+/, '');
    }));
    assert.equal(noFieldProg.wechatHostAudioCallbackStatus, 'passed');
    assert.equal(noFieldProg.wechatHostAudioProgressStatus, 'not_observed');
    assert(noFieldProg.hostAudioChain.malformedTimeUpdateCount > 0);

    // R8-3: progress-wrong-operation (op_id=900 -> unattributed, NOT counted, progress MUST be not_observed!)
    const wrongOpProg = editInj(c => c.records.forEach(r => {
      if (r.text.includes('action=cb_timeupdate ')) r.text = r.text.replace(/op_id=\d+/, 'op_id=900');
    }));
    assert.equal(wrongOpProg.wechatHostAudioCallbackStatus, 'passed');
    assert.equal(wrongOpProg.wechatHostAudioProgressStatus, 'not_observed');
    assert(wrongOpProg.hostAudioChain.unattributedTimeUpdateCount > 0);

    // Existing R2 negative: first-play-wrong-operation -> REJECTED!
    assert.throws(
      () => editInj(c => {
        const r = c.records.find(rec => rec.text.includes('action=cb_play '));
        r.text = r.text.replace(/op_id=\d+/, 'op_id=900');
      }),
      /no correlated play\/resume request/
    );

    // --- R9 (2 newly closed summarize integrity negatives + control-summary + control-raw-changed-reimport) ---
    const importedInj = importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: injJsonPath, targetEnvironment: 'wechat-devtools' });
    const ctrlSum = summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [importedInj] });
    assert.equal(ctrlSum.environments.wechatDevToolsEventInjection.verdicts.wechatHostAudioProgressStatus, 'passed');

    // R9-1: summary-changed-raw-hash -> REJECTED!
    const badHashCopy = structuredClone(importedInj);
    badHashCopy.importInfo.rawLogSha256 = 'a'.repeat(64);
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [badHashCopy] }),
      /rawLogSha256 .* does not match current original file on disk/
    );

    // R9-2: summary-raw-changed (raw .txt mutated after import) -> summarize MUST REJECT (and reimport MUST REJECT)!
    const mutableManualPath = save('android-mutable.txt', manualLines.join('\n'));
    const importedMutable = importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: mutableManualPath, targetEnvironment: 'android-device', overrides: androidInfo });
    fs.appendFileSync(mutableManualPath, '\nUncaught TypeError: test late fatal\n', 'utf8');
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [importedMutable] }),
      /rawLogSha256 .* does not match current original file on disk/
    );
    // Even if someone ALSO overwrites rawLogSha256 to match the mutated raw file while keeping the stale clean sourceEnvelope -> REJECTED!
    const forgedHashCopy = structuredClone(importedMutable);
    forgedHashCopy.importInfo.rawLogSha256 = sha256(fs.readFileSync(mutableManualPath));
    assert.throws(
      () => summarizeImportedEvidence({ preflight: fix.preflight, verifiedInputs: [forgedHashCopy] }),
      /sourceEnvelope lines do not match original plain-text raw file on disk/
    );
    // control-raw-changed-reimport -> REJECTED on fatal!
    assert.throws(
      () => importRawWeChatEvidence({ preflight: fix.preflight, rawFilePath: mutableManualPath, targetEnvironment: 'android-device', overrides: androidInfo }),
      /fatal\/failure event/
    );
  } finally {
    fs.rmSync(fix.runDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
