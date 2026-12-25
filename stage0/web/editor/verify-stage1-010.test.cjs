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
  selectPackageFromAcceptance,
  stageIsolatedDevToolsProject,
  verifyTouchSceneChain,
  verifyBackgroundResumeChain,
  verifyStartupTimeline,
  verifyWeChatRuntimeLog,
} = require('../../minigame/wechat-devtools-lib.cjs');
const { verifyStartupAbRuns } = require('./verify-stage1-010-startup-ab.cjs');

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

function createFixturePackage() {
  const runDir = makeTempDir('godotcsx-010-pkg-');
  const webDir = path.join(runDir, 'web');
  const pkgDir = path.join(runDir, 'minigame-package');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = Buffer.from('\0asm\x01\0\0\0' + 'godotcsx-stage1-010-fixture'.repeat(32));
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

  buildWeChatMiniGamePackage(webDir, pkgDir, { aotStrip: true, buildManifestPath });
  const preflight = preflightMiniGamePackage({ sourcePackageDir: pkgDir, runDir, expectedVariant: 'aot-strip', expectedModuleProfile: 'slim-2d' });
  return { runDir, webDir, pkgDir, preflight };
}

function buildCompleteStage1010Lines({
  session = 'diag-010-test',
  source = 'event-injection',
  startupMode = 'sequential',
  flushMode = 'coalesced',
  interactiveProbe = true,
  cycles = 3,
  dpr = 3,
  includeInteraction = true,
  includeProbeHeader = true,
} = {}) {
  const lines = [];
  if (includeProbeHeader) {
    lines.push(`GODOTCSX_DIAG_HOOK_READY session=${session} flushMode=${flushMode} startupMode=${startupMode} interactiveProbe=${interactiveProbe} probeCycles=${cycles} wrapperVersion=3`);
  }
  for (const m of REAL_MINIGAME_HOST_MARKERS) lines.push(m);
  lines.push('GODOTCSX_AUDIO_DRIVER=name=Dummy playback_verified=false');
  for (const m of getRequiredStage1Markers('aot-strip')) {
    if (m === 'GODOTCSX_CHECK_CONTROL_API=PASS') lines.push('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=True');
    else if (m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS') lines.push('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎');
    else lines.push(m);
  }
  lines.push('GODOTCSX_CHECK_SCRIPT_INIT=PASS');
  lines.push('GODOTCSX_CHECK_HUD_INIT=PASS');
  lines.push('GODOTCSX_CHECK_GAMESTATE_INIT=PASS');
  lines.push('GODOTCSX_API_TABLE=PASS methods=38 ok');
  lines.push('GODOTCSX_CHECK_EXPORT_PROPERTY=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_REVERT=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_CALL=PASS');
  lines.push('GODOTCSX_CHECK_AOT_SIGNAL=PASS');
  lines.push('GODOTCSX_CHECK_AOT_EXPORT=PASS');
  lines.push('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS');
  lines.push('GODOTCSX_CHECK_AOT_SCENE=PASS');
  for (const mod of SAMPLE_AOT_MODULES) lines.push(`GODOTCSX_AOT_MODULE_REGISTERED=${mod}`);
  lines.push(`GODOTCSX_AOT_REGISTERED_COUNT=${SAMPLE_AOT_MODULES.length} managed=1`);
  lines.push('GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=6 set=20 get=64 call=6 free=3');
  lines.push('GODOTCSX_GODOT_HOST_BOOT=PASS');
  lines.push('GODOTCSX_MEMORY_BASELINE=48365568');
  lines.push('GODOTCSX_MEMORY_SAMPLE=48365568');

  const startupTimeline = {
    schema: 1,
    startupMode,
    clockSource: 'performance.now',
    entropyMode: 'native.crypto.getRandomValues',
    audioDriver: 'Dummy',
    parallelWasmAndAssets: startupMode === 'experimental-parallel',
    toastOnEveryLog: startupMode === 'legacy-baseline',
    toastPolicy: startupMode === 'legacy-baseline' ? 'all-godotcsx' : 'fail-only',
    phases: {
      js_entry: { startMs: 0, endMs: 8.5, durationMs: 8.5 },
      subpackage_godot: { startMs: 9.0, endMs: 120.0, durationMs: 111.0 },
      subpackage_assets: { startMs: 9.1, endMs: 145.0, durationMs: 135.9 },
      entropy: { startMs: 9.2, endMs: 10.0, durationMs: 0.8 },
      pck_read: { startMs: 145.5, endMs: 190.0, durationMs: 44.5 },
      wasm_instantiate: { startMs: 191.0, endMs: 980.0, durationMs: 789.0 },
      pck_mount: { startMs: 981.0, endMs: 1015.0, durationMs: 34.0 },
      call_main: { startMs: 1015.5, endMs: 1580.0, durationMs: 564.5 },
      aot_init: { startMs: 1590.0, endMs: 1710.0, durationMs: 120.0 },
      first_frame: { atMs: 1890.0 },
      queue_free: { atMs: 2150.0 },
    },
    milestonesMs: {
      jsEntryMs: 0,
      subpackageGodotDoneMs: 120.0,
      subpackageAssetsDoneMs: 145.0,
      entropyDoneMs: 10.0,
      pckReadDoneMs: 190.0,
      wasmReadyMs: 980.0,
      pckMountDoneMs: 1015.0,
      callMainDoneMs: 1580.0,
      aotRegisteredMs: 1710.0,
      hostBootMs: 1850.0,
      firstFrameMs: 1890.0,
      queueFreeMs: 2150.0,
    },
  };
  lines.push(`GODOTCSX_STARTUP_TIMELINE=${JSON.stringify(startupTimeline)}`);

  if (!includeInteraction) return lines;

  let seq = 0;
  let batchSeq = 0;
  let lifeSeq = 0;
  let frame = 10;
  let starts = 0;
  let moves = 0;
  let ends = 0;
  let cancels = 0;
  let completedTaps = 0;
  let postResumeStarts = 0;
  let resumed = false;
  let nodePos = [0, 0];
  const activeMap = new Map();
  let primaryId = -1;

  const emitBatch = (phase, items, reason = 'platform') => {
    batchSeq++;
    const batchId = batchSeq;
    const batchSize = items.length;
    const snapshots = [];

    // Host emits per-touch sequential snapshots before dispatching the single DOM TouchEvent batch.
    for (let idx = 0; idx < items.length; idx++) {
      const { id, cssX, cssY } = items[idx];
      const cx = Number((cssX * dpr).toFixed(1));
      const cy = Number((cssY * dpr).toFixed(1));
      let prevPos = activeMap.get(id) || [cx, cy];
      if (phase === 'start') {
        activeMap.set(id, [cx, cy]);
        if (primaryId < 0) primaryId = id;
      } else if (phase === 'move') {
        activeMap.set(id, [cx, cy]);
      } else {
        activeMap.delete(id);
        if (primaryId === id) {
          const next = activeMap.keys().next();
          primaryId = next.done ? -1 : next.value;
        }
      }
      seq++;
      const stepActive = activeMap.size;
      const stepPrimary = primaryId;
      lines.push(`GODOTCSX_HOST_TOUCH seq=${seq} phase=${phase} source=${source} id=${id} css=${cssX},${cssY} canvas=${cx},${cy} dpr=${dpr}x${dpr} active=${stepActive} primary=${stepPrimary} batch=${batchId}:${idx + 1}/${batchSize} reason=${reason}`);
      snapshots.push({ id, cx, cy, prevPos, stepActive, stepPrimary });
    }

    // Godot iterates changedTouches in order and synchronously invokes C# MyCSharpNode + HudPanelNode per touch.
    for (const snap of snapshots) {
      const { id, cx, cy, prevPos, stepActive, stepPrimary } = snap;
      const dx = Number((cx - prevPos[0]).toFixed(1));
      const dy = Number((cy - prevPos[1]).toFixed(1));
      if (phase === 'start') {
        starts++;
        if (resumed) postResumeStarts++;
        if (id === stepPrimary) nodePos = [cx, cy];
        lines.push(`GODOTCSX_GODOT_INPUT type=screen_touch phase=start raw_phase=start index=${id} pressed=1 canceled=0 host_canceled=0 cancel_reason=none pos=${cx.toFixed(1)},${cy.toFixed(1)}`);
      } else if (phase === 'move') {
        moves++;
        if (id === stepPrimary) nodePos = [cx, cy];
        // Deliberately keep engine_rel different from touch_delta (mirroring Godot Web slot bug) while touch_delta is exact!
        lines.push(`GODOTCSX_GODOT_INPUT type=screen_drag phase=move index=${id} pos=${cx.toFixed(1)},${cy.toFixed(1)} rel=300.0,150.0`);
      } else if (phase === 'cancel') {
        cancels++;
        lines.push(`GODOTCSX_GODOT_INPUT type=screen_touch phase=end raw_phase=end index=${id} pressed=0 canceled=0 host_canceled=1 cancel_reason=${reason} pos=${cx.toFixed(1)},${cy.toFixed(1)}`);
      } else {
        ends++;
        completedTaps++;
        lines.push(`GODOTCSX_GODOT_INPUT type=screen_touch phase=end raw_phase=end index=${id} pressed=0 canceled=0 host_canceled=0 cancel_reason=none pos=${cx.toFixed(1)},${cy.toFixed(1)}`);
      }
      const cancelReasonName = phase === 'cancel' ? reason : 'none';
      const engRel = phase === 'move' ? '300.0,150.0' : '0.0,0.0';
      const tDelta = phase === 'move' ? `${dx.toFixed(1)},${dy.toFixed(1)}` : '0.0,0.0';
      lines.push(`GODOTCSX_CSHARP_TOUCH script=MyCSharpNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cancelReasonName} index=${id} pos=${cx.toFixed(1)},${cy.toFixed(1)} engine_rel=${engRel} touch_delta=${tDelta} node_pos=${nodePos[0].toFixed(1)},${nodePos[1].toFixed(1)} active=${stepActive} primary=${stepPrimary} starts=${starts} moves=${moves} ends=${ends} cancels=${cancels} post_resume_starts=${postResumeStarts}`);
      const hudW = stepActive > 0 ? 280 : 320;
      const hudH = phase === 'cancel' ? 96 : (stepActive > 0 ? 96 + (starts % 4) * 12 : 96 + (completedTaps % 4) * 12);
      lines.push(`GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode instance=1 frame=${frame} phase=${phase} cancel_reason=${cancelReasonName} size=${hudW}x${hudH} active=${stepActive} touches=${starts} completed_taps=${completedTaps} cancels=${cancels} pos=${cx.toFixed(1)},${cy.toFixed(1)}`);
    }
  };

  // Batched simultaneous two-finger touchstart -> partial release -> move finger 20 -> explicit platform touchcancel
  emitBatch('start', [{ id: 10, cssX: 80, cssY: 60 }, { id: 20, cssX: 140, cssY: 90 }]);
  emitBatch('end', [{ id: 10, cssX: 80, cssY: 60 }]);
  emitBatch('move', [{ id: 20, cssX: 180, cssY: 110 }]);
  emitBatch('cancel', [{ id: 20, cssX: 180, cssY: 110 }], 'platform');

  // N consecutive hide/show cycles: Cycle 1 tests batched 2-finger onHide cancel!
  for (let c = 1; c <= cycles; c++) {
    frame += 5;
    if (c === 1) {
      emitBatch('start', [{ id: 101, cssX: 40, cssY: 30 }, { id: 102, cssX: 100, cssY: 70 }]);
      emitBatch('cancel', [{ id: 101, cssX: 40, cssY: 30 }, { id: 102, cssX: 100, cssY: 70 }], 'wx.onHide');
    } else {
      emitBatch('start', [{ id: 100 + c, cssX: 40 * c, cssY: 30 * c }]);
      emitBatch('cancel', [{ id: 100 + c, cssX: 40 * c, cssY: 30 * c }], 'wx.onHide');
    }
    const canceledOnHide = c === 1 ? 2 : 1;
    lifeSeq++;
    lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lifeSeq} phase=hide cycle=${c} source=${source} visibility=hidden hidden=true canceled_touches=${canceledOnHide} active_after=0`);
    lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=1005');
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode instance=1 phase=focus_out cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=HudPanelNode instance=1 phase=focus_out cycle=${c} frame=${frame} active_touches=0 touches=${starts}`);
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=GameStateNode instance=1 phase=focus_out cycle=${c} frame=${frame} elapsed=1.0000`);

    lifeSeq++;
    lines.push(`GODOTCSX_HOST_LIFECYCLE seq=${lifeSeq} phase=show cycle=${c} source=${source} visibility=visible hidden=false active_touches=0`);
    lines.push('GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=1004');
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode instance=1 phase=focus_in cycle=${c} frame=${frame} active_touches=0 starts=${starts}`);
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=HudPanelNode instance=1 phase=focus_in cycle=${c} frame=${frame} active_touches=0 touches=${starts}`);
    lines.push(`GODOTCSX_CSHARP_LIFECYCLE script=GameStateNode instance=1 phase=focus_in cycle=${c} frame=${frame} elapsed=1.0000`);
    resumed = true;

    frame += 1;
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=MyCSharpNode instance=1 cycle=${c} frame=${frame} post_resume_frames=1 active_touches=0 starts=${starts} node_pos=100.0,100.0`);
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=HudPanelNode instance=1 cycle=${c} frame=${frame} post_resume_frames=1 active_touches=0 touches=${starts}`);
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=GameStateNode instance=1 cycle=${c} frame=${frame} post_resume_frames=1 elapsed=1.0200`);
    frame += 2;
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=MyCSharpNode instance=1 cycle=${c} frame=${frame} post_resume_frames=3 active_touches=0 starts=${starts} node_pos=110.0,100.0`);
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=HudPanelNode instance=1 cycle=${c} frame=${frame} post_resume_frames=3 active_touches=0 touches=${starts}`);
    lines.push(`GODOTCSX_CSHARP_POST_RESUME_FRAME script=GameStateNode instance=1 cycle=${c} frame=${frame} post_resume_frames=3 elapsed=1.0600`);

    emitBatch('start', [{ id: 200 + c, cssX: 90 + 10 * c, cssY: 70 + 10 * c }]);
    emitBatch('move', [{ id: 200 + c, cssX: 105 + 10 * c, cssY: 80 + 10 * c }]);
    emitBatch('end', [{ id: 200 + c, cssX: 105 + 10 * c, cssY: 80 + 10 * c }]);
  }

  if (interactiveProbe) {
    lines.push(`GODOTCSX_EVENT_INJECTION_PROBE=PASS session=${session} source=event-injection cycles=${cycles}`);
  }
  return lines;
}

function makeDiagnosticCaptureObject({ fixture, diagDir, runId, wrapperOptions, lines, baseTs = Date.now(), baseLibVersion = '3.18.1' }) {
  const uniqueFileName = `godotcsx-stage1-010-${runId}.json`;
  const origGameJs = fs.readFileSync(path.join(fixture.pkgDir, 'game.js'), 'utf8');
  stageIsolatedDevToolsProject({ preflight: fixture.preflight, stagedDir: diagDir });
  fs.writeFileSync(path.join(diagDir, 'game.js'), buildDiagnosticGameJsWrapper(origGameJs, uniqueFileName, runId, wrapperOptions), 'utf8');
  const fullLines = [...lines];
  if (fixture.preflight.runtimePayloadFingerprint && !fullLines.some(l => l.includes('GODOTCSX_PACKAGE_IDENTITY='))) {
    const idLine = `GODOTCSX_PACKAGE_IDENTITY=${JSON.stringify({
      schema: 1,
      sessionId: `sess-010-${runId}`,
      runtimePayloadFingerprint: fixture.preflight.runtimePayloadFingerprint,
      wasmDecompressedSha256: fixture.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fixture.preflight.hashes.pckSha256,
      audioAssetSha256: fixture.preflight.audioAsset?.present ? fixture.preflight.audioAsset.sha256 : null,
      variant: fixture.preflight.variant,
      moduleProfile: fixture.preflight.moduleProfile,
      platform: 'devtools',
      sdkVersion: baseLibVersion,
      bootedAt: new Date(Date.now() + 30_000).toISOString(),
    })}`;
    const insertAt = fullLines[0] && fullLines[0].includes('GODOTCSX_DIAG_HOOK_READY') ? 1 : 0;
    fullLines.splice(insertAt, 0, idLine);
  }
  return {
    schema: 2,
    kind: wrapperOptions.interactiveProbe ? 'diagnostic-copy-event-injection-probe' : 'diagnostic-copy-console-mirror',
    completionStatus: 'complete',
    timedOut: false,
    targetEnvironment: 'wechat-devtools',
    runId,
    capturedAt: new Date(Date.now() + 60_000).toISOString(),
    sourcePackageFingerprint: fixture.preflight.packageFingerprint,
    wasmDecompressedSha256: fixture.preflight.hashes.wasmDecompressedSha256,
    pckSha256: fixture.preflight.hashes.pckSha256,
    variant: 'aot-strip',
    moduleProfile: 'slim-2d',
    devtoolsVersion: '2.02.2612010',
    baseLibVersion,
    platform: 'devtools',
    stagedDir: diagDir,
    uniqueFileName,
    diagnosticWrapperOptions: wrapperOptions,
    cliAutoExitCode: 0,
    cliAutoError: { hasError: false },
    automatorConnected: true,
    diagnosticFileFound: true,
    payloadIntegrity: {
      allNonEntryFilesIdentical: true,
      entryWrapperVerified: true,
      checkedFileCount: fixture.preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length,
    },
    records: fullLines.map((text, idx) => ({ level: 'log', text, t: baseTs + idx * 5, tMono: idx * 5 })),
    recordCount: fullLines.length,
    lines: fullLines,
    automatorLines: [],
    automatorEventCount: 0,
  };
}

test('STAGE1-010 preflight binds the selected delivery to the full package fingerprint', () => {
  const fixture = createFixturePackage();
  try {
    const file = path.join(fixture.runDir, 'acceptance.json');
    const check = packageFingerprint => {
      fs.writeFileSync(file, JSON.stringify({ deliveredAcceptancePackage: {
        packageDirectory: fixture.pkgDir, buildRunDirectory: fixture.runDir,
        variant: 'aot-strip', moduleProfile: 'slim-2d', miniGameHost: true, packageFingerprint,
      } }));
      const { sourcePackageDir, runDir, caseRecord } = selectPackageFromAcceptance(file);
      return preflightMiniGamePackage({ sourcePackageDir, runDir, acceptanceCaseRecord: caseRecord });
    };
    assert.equal(check(fixture.preflight.packageFingerprint).status, 'passed');
    assert.throws(() => check('0'.repeat(64)), /Package fingerprint differs/);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('STAGE1-010 accepts AOT and first frame inside callMain while enforcing PCK, callMain and AOT entry order', () => {
  const lines = buildCompleteStage1010Lines({ includeInteraction: false });
  const tl = verifyStartupTimeline(lines);
  const check = () => verifyStartupTimeline(['GODOTCSX_STARTUP_TIMELINE=' + JSON.stringify(tl)]);
  const call = tl.phases.call_main;
  call.endMs = tl.milestonesMs.callMainDoneMs = tl.milestonesMs.firstFrameMs + 25.4;
  call.durationMs = call.endMs - call.startMs;
  assert.doesNotThrow(check);
  call.startMs = tl.milestonesMs.pckMountDoneMs - 1;
  call.durationMs = call.endMs - call.startMs;
  assert.throws(check, /before PCK mount/);
  call.startMs = tl.phases.aot_init.startMs + 1;
  call.durationMs = call.endMs - call.startMs;
  assert.throws(check, /before call_main/);
});

test('STAGE1-010 positive v3: batched 2-finger start, partial release, per-touch delta, explicit cancel vs end, batched 2-finger onHide cancel, 3-cycle resume, and diagnostic v3 disk verification pass', () => {
  const fixture = createFixturePackage();
  const diagStageRoot = makeTempDir('godotcsx-010-diag-');
  try {
    const runId = 'diag-010-valid-v3';
    const wrapperOptions = { wrapperVersion: 3, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: true, probeCycles: 3 };
    const diagDir = path.join(diagStageRoot, `staged-${runId}`);
    const lines = buildCompleteStage1010Lines({ session: runId, source: 'event-injection', startupMode: 'sequential', interactiveProbe: true, cycles: 3 });
    const log = makeDiagnosticCaptureObject({ fixture, diagDir, runId, wrapperOptions, lines });

    const verified = verifyWeChatRuntimeLog({ logInput: log, preflight: fixture.preflight, targetEnvironment: 'wechat-devtools' });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.diagnosticDiskVerified, true);
    assert.equal(verified.audioDriver, 'Dummy');
    assert.equal(verified.audioPlaybackStatus, 'not_verified');
    assert.equal(verified.touchStatus, 'event_injection_passed');
    assert.equal(verified.backgroundResumeStatus, 'event_injection_passed');
    assert.equal(verified.touchChain.sawMultiTouch, true);
    assert.equal(verified.touchChain.sawPrimarySwitch, true);
    assert.equal(verified.touchChain.sawBatchedStart, true);
    assert.equal(verified.touchChain.sawBatchedCancel, true);
    assert.equal(verified.touchChain.cancelDistinguishedInManaged, true);
    assert.equal(verified.touchChain.finalActiveTouches, 0);
    assert.equal(verified.resumeChain.completedCycles, 3);
    assert.equal(verified.resumeChain.holdTouchCancelCount, 3);
    assert.equal(verified.memoryBaselineMB, 46.125);
    assert.equal(verified.memoryPeriodicSampleCount, 1);
    assert.equal(verified.periodicMemorySamplingObserved, true);
    assert.equal(verified.startupTimeline.startupMode, 'sequential');
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(diagStageRoot, { recursive: true, force: true });
  }
});

test('STAGE1-010 P0 negative suite: closes all 12 review-01 bypasses plus timed_out, cancel-as-end, bad touch_delta, and cycle-cancel reuse', () => {
  const fixture = createFixturePackage();
  const diagStageRoot = makeTempDir('godotcsx-010-neg-');
  try {
    const plainId = 'diag-plain-01';
    const plainOpts = { wrapperVersion: 3, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: false, probeCycles: 3 };
    const plainLines = buildCompleteStage1010Lines({ session: plainId, startupMode: 'sequential', interactiveProbe: false, includeInteraction: false });
    const nowBase = Date.now();
    const plainLog = makeDiagnosticCaptureObject({ fixture, diagDir: path.join(diagStageRoot, 'staged-plain'), runId: plainId, wrapperOptions: plainOpts, lines: plainLines, baseTs: nowBase });

    const injId = 'diag-inj-01';
    const injOpts = { wrapperVersion: 3, flushMode: 'coalesced', startupMode: 'sequential', interactiveProbe: true, probeCycles: 3 };
    const injLines = buildCompleteStage1010Lines({ session: injId, source: 'event-injection', startupMode: 'sequential', interactiveProbe: true, cycles: 3 });
    const injLog = makeDiagnosticCaptureObject({ fixture, diagDir: path.join(diagStageRoot, 'staged-inj'), runId: injId, wrapperOptions: injOpts, lines: injLines, baseTs: nowBase + 100_000 });

    // Controls MUST pass first.
    assert.equal(verifyWeChatRuntimeLog({ logInput: plainLog, preflight: fixture.preflight, targetEnvironment: 'wechat-devtools' }).status, 'passed');
    assert.equal(verifyWeChatRuntimeLog({ logInput: injLog, preflight: fixture.preflight, targetEnvironment: 'wechat-devtools' }).status, 'passed');

    const syncRecords = obj => { obj.lines = obj.records.map(r => r.text); obj.recordCount = obj.records.length; return obj; };

    // A v3 probe must prove the complete batch and frame sequence even when all pass markers remain.
    for (const [pattern, replacement, failure] of [
      [/ batch=\S+/, '', /Incomplete touch batch/],
      [/batch=1:2\/2/, 'batch=1:1/2', /Invalid touch batch/],
      [/ touch_delta=\S+/, '', /Missing per-touch displacement/],
      [/(HOST_LIFECYCLE .+?) source=\S+/, '$1', /HOST_LIFECYCLE events must declare/],
      [/ completed_taps=\d+/, '', /Missing managed cancel counters/],
      [/(EVENT_INJECTION_PROBE=PASS) session=\S+/, '$1', /Probe completion session/],
    ]) {
      const copy = structuredClone(injLog);
      for (const rec of copy.records) rec.text = rec.text.replace(pattern, replacement);
      assert.throws(() => verifyWeChatRuntimeLog({ logInput: syncRecords(copy), preflight: fixture.preflight }), failure);
    }
    const stalled = structuredClone(injLog);
    stalled.records = stalled.records.filter(r => !r.text.includes('post_resume_frames=3 '));
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: syncRecords(stalled), preflight: fixture.preflight }), /continued post-resume frames/);

    // 1. metadata-only: bare passed flags on plain boot -> REJECT!
    const metaOnly = structuredClone(plainLog);
    metaOnly.touchEvidence = { status: 'passed', eventCount: 1 };
    metaOnly.lifecycleEvidence = { status: 'passed', hideObserved: true, showObserved: true, continuedRunningAfterResume: true };
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: metaOnly, preflight: fixture.preflight }), /Missing GODOTCSX_HOST_TOUCH/);

    // 2. splice-injection-after-plain: appending injection session events to plain boot -> REJECT!
    const spliced = structuredClone(plainLog);
    const startIdx = injLog.records.findIndex(r => r.text.includes('GODOTCSX_HOST_TOUCH seq=1 '));
    spliced.records.push(...structuredClone(injLog.records.slice(startIdx)));
    syncRecords(spliced);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: spliced, preflight: fixture.preflight }), /Cross-session splicing/);

    // 3. first-cycle-only-with-3-cycle-wrapper -> REJECT!
    const oneCycle = structuredClone(injLog);
    const c2StartIdx = oneCycle.records.findIndex(r => r.text.includes('GODOTCSX_HOST_TOUCH ') && r.text.includes('id=102 ') && r.text.includes('phase=start'));
    // Cycle 1 held [101, 102], Cycle 2 holds id=102 again — find the second occurrence (Cycle 2's start)!
    const c2StartIdx2 = oneCycle.records.findIndex((r, idx) => idx > c2StartIdx && r.text.includes('GODOTCSX_HOST_TOUCH ') && r.text.includes('id=102 ') && r.text.includes('phase=start'));
    oneCycle.records = oneCycle.records.slice(0, c2StartIdx2);
    syncRecords(oneCycle);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: oneCycle, preflight: fixture.preflight }), /Expected at least 3 hide events/);

    // 4. missing-probe-completion -> REJECT!
    const noCompletion = structuredClone(injLog);
    noCompletion.records = noCompletion.records.filter(r => !r.text.includes('GODOTCSX_EVENT_INJECTION_PROBE'));
    syncRecords(noCompletion);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: noCompletion, preflight: fixture.preflight }), /GODOTCSX_EVENT_INJECTION_PROBE=PASS/);

    // 5. mixed-player-instances -> REJECT!
    const mixedInst = structuredClone(injLog);
    for (const r of mixedInst.records) {
      if (r.text.includes('GODOTCSX_CSHARP_TOUCH ')) r.text = r.text.replace('instance=1', 'instance=99');
    }
    syncRecords(mixedInst);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: mixedInst, preflight: fixture.preflight }), /Cross-chain instance mismatch/);

    // 6. no-post-resume-tap on final cycle -> REJECT!
    const noLastTap = structuredClone(injLog);
    const c3ShowIdx = noLastTap.records.findIndex(r => r.text.includes('GODOTCSX_HOST_LIFECYCLE seq=6 '));
    noLastTap.records = noLastTap.records.filter((r, idx) => idx <= c3ShowIdx || !/HOST_TOUCH |GODOT_INPUT |CSHARP_TOUCH |HUD_TOUCH_FEEDBACK /.test(r.text));
    syncRecords(noLastTap);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: noLastTap, preflight: fixture.preflight }), /missing completed post-resume touch/);

    // 7. resumed-frame-reversal -> REJECT!
    const revFrame = structuredClone(injLog);
    for (const r of revFrame.records) {
      if (/CSHARP_POST_RESUME_FRAME .*post_resume_frames=3/.test(r.text)) r.text = r.text.replace(/ frame=\d+/, ' frame=0');
    }
    syncRecords(revFrame);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: revFrame, preflight: fixture.preflight }), /did not advance strictly monotonically/);

    // 8. bad-hud-state (size=0x0 and wrong cancel height) -> REJECT!
    const zeroHud = structuredClone(injLog);
    for (const r of zeroHud.records) {
      if (r.text.includes('GODOTCSX_HUD_TOUCH_FEEDBACK ')) r.text = r.text.replace(/size=\S+/, 'size=0x0');
    }
    syncRecords(zeroHud);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: zeroHud, preflight: fixture.preflight }), /Invalid HUD feedback size/);

    const wrongCancelHud = structuredClone(injLog);
    const firstCancelHud = wrongCancelHud.records.find(r => r.text.includes('GODOTCSX_HUD_TOUCH_FEEDBACK ') && r.text.includes('phase=cancel'));
    firstCancelHud.text = firstCancelHud.text.replace('size=320x96', 'size=320x120');
    syncRecords(wrongCancelHud);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: wrongCancelHud, preflight: fixture.preflight }), /HUD height mismatch/);

    // 9. wrong-css-and-dpr -> REJECT!
    const badDpr = structuredClone(injLog);
    for (const r of badDpr.records) {
      if (r.text.includes('GODOTCSX_HOST_TOUCH ')) r.text = r.text.replace(/css=\S+/, 'css=0,0').replace(/dpr=\S+/, 'dpr=0x0');
    }
    syncRecords(badDpr);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: badDpr, preflight: fixture.preflight }), /invalid DPR/);

    // 10. no-startup-timeline -> REJECT!
    const noTl = structuredClone(plainLog);
    noTl.records = noTl.records.filter(r => !r.text.includes('GODOTCSX_STARTUP_TIMELINE='));
    syncRecords(noTl);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: noTl, preflight: fixture.preflight }), /Missing GODOTCSX_STARTUP_TIMELINE/);

    // 11. queueFree-before-startup -> REJECT!
    const badQf = structuredClone(plainLog);
    for (const r of badQf.records) {
      if (r.text.includes('GODOTCSX_STARTUP_TIMELINE=')) r.text = r.text.replace(/"queueFreeMs":[\d.]+/, '"queueFreeMs":0');
    }
    syncRecords(badQf);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: badQf, preflight: fixture.preflight }), /queueFreeMs must be > 0/);

    // 12. android-with-IDE-lines -> REJECT!
    const androidSpoof = {
      schema: 1,
      targetEnvironment: 'android-device',
      runId: injId,
      capturedAt: injLog.capturedAt,
      sourcePackageFingerprint: fixture.preflight.packageFingerprint,
      wasmDecompressedSha256: fixture.preflight.hashes.wasmDecompressedSha256,
      pckSha256: fixture.preflight.hashes.pckSha256,
      variant: 'aot-strip',
      moduleProfile: 'slim-2d',
      platform: 'android',
      baseLibVersion: '3.18.1',
      deviceInfo: { os: 'Android', osVersion: '14', model: 'review-fixture', wechatVersion: '8.0.60' },
      touchEvidence: { status: 'passed', source: 'event-injection', eventCount: 20 },
      lifecycleEvidence: { status: 'passed', source: 'event-injection', hideObserved: true, showObserved: true, continuedRunningAfterResume: true },
      lines: injLog.lines,
    };
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: androidSpoof, preflight: fixture.preflight, targetEnvironment: 'android-device' }), /Rejected IDE\/event-injection/);

    // 13. Diagnostic capture timed_out -> REJECT!
    const timedOutLog = structuredClone(plainLog);
    timedOutLog.completionStatus = 'timed_out';
    timedOutLog.timedOut = true;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: timedOutLog, preflight: fixture.preflight }), /did not complete cleanly|timed out/i);

    // 14. Cancel misclassified as normal end in C# -> REJECT!
    const cancelAsEnd = structuredClone(injLog);
    const firstCancelCs = cancelAsEnd.records.find(r => r.text.includes('GODOTCSX_CSHARP_TOUCH ') && r.text.includes('phase=cancel'));
    firstCancelCs.text = firstCancelCs.text.replace('phase=cancel', 'phase=end');
    syncRecords(cancelAsEnd);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: cancelAsEnd, preflight: fixture.preflight }), /Managed MyCSharpNode phase mismatch/);

    // 15. Wrong per-touch displacement (touch_delta) on move -> REJECT!
    const badDelta = structuredClone(injLog);
    const firstMoveCs = badDelta.records.find(r => r.text.includes('GODOTCSX_CSHARP_TOUCH ') && r.text.includes('phase=move'));
    firstMoveCs.text = firstMoveCs.text.replace(/touch_delta=\S+/, 'touch_delta=300.0,150.0');
    syncRecords(badDelta);
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: badDelta, preflight: fixture.preflight }), /Per-touch displacement mismatch/);

    // 16. Read-only archive protection covers stage1-009, stage1-010/implementation-01, and stage1-010/review-01!
    for (const rel of [
      ['stage1-009', 'implementation-03', 'forbidden'],
      ['stage1-010', 'implementation-01', 'forbidden'],
      ['stage1-010', 'review-01', 'forbidden'],
    ]) {
      assert.throws(
        () => stageIsolatedDevToolsProject({
          preflight: fixture.preflight,
          stagedDir: path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', ...rel),
        }),
        /read-only archived directory/
      );
    }
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(diagStageRoot, { recursive: true, force: true });
  }
});

test('STAGE1-010 hardened startup A/B verifier separates runtime-ab from capture-ab, rejects confounded flushMode or missing overhead, and separates experimentStatus from gainEstablished', () => {
  const fixture = createFixturePackage();
  const abDir = makeTempDir('godotcsx-010-ab-');
  try {
    const buildAbSet = (schedule, prefix) => {
      const files = [];
      const baseTs = Date.now() + 60_000;
      for (let i = 0; i < schedule.length; i++) {
        const s = schedule[i];
        const runId = `${prefix}-${i + 1}`;
        const wrapperOptions = { wrapperVersion: 3, flushMode: s.flushMode, startupMode: s.mode, interactiveProbe: false, probeCycles: 3 };
        const stagedDir = path.join(abDir, `staged-${runId}`);
        const lines = buildCompleteStage1010Lines({
          session: runId,
          startupMode: s.mode,
          flushMode: s.flushMode,
          interactiveProbe: false,
          includeInteraction: false,
        }).map(line => {
          if (!line.startsWith('GODOTCSX_STARTUP_TIMELINE=')) return line;
          const tl = JSON.parse(line.slice('GODOTCSX_STARTUP_TIMELINE='.length));
          tl.milestonesMs.firstFrameMs = s.ff;
          tl.milestonesMs.queueFreeMs = s.qf;
          tl.phases.first_frame = { atMs: s.ff };
          tl.phases.queue_free = { atMs: s.qf };
          return `GODOTCSX_STARTUP_TIMELINE=${JSON.stringify(tl)}`;
        });
        const cap = makeDiagnosticCaptureObject({ fixture, diagDir: stagedDir, runId, wrapperOptions, lines, baseTs: baseTs + i * 10000, baseLibVersion: s.baseLibVersion || '3.18.1' });
        cap.capturedAt = new Date(baseTs + i * 10000).toISOString();
        if (!s.omitOverhead) {
          cap.captureOverhead = {
            flushMode: s.flushMode,
            persistSyncCount: s.flushMode === 'urgent-all' ? 75 : 6,
            persistSyncTotalMs: s.capQf,
            persistSyncMaxMs: 30,
            atFirstFrame: { persistSyncCount: s.flushMode === 'urgent-all' ? 60 : 3, persistSyncTotalMs: s.capFf },
            atQueueFree: { persistSyncCount: s.flushMode === 'urgent-all' ? 72 : 5, persistSyncTotalMs: s.capQf },
          };
        }
        const capPath = path.join(abDir, `${runId}-capture.redacted.json`);
        fs.writeFileSync(capPath, JSON.stringify(cap, null, 2), 'utf8');
        files.push(capPath);
      }
      return files;
    };

    // 1. Matched-capture runtime-ab with overlapping ranges -> experimentStatus='passed', gainEstablished=false!
    const overlappingRuntimeFiles = buildAbSet([
      { mode: 'sequential', flushMode: 'coalesced', ff: 3610, qf: 3695, capFf: 75, capQf: 90 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3550, qf: 3620, capFf: 74, capQf: 88 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3480, qf: 3560, capFf: 72, capQf: 85 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3490, qf: 3565, capFf: 73, capQf: 86 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3690, qf: 3770, capFf: 78, capQf: 92 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3620, qf: 3695, capFf: 77, capQf: 91 },
    ], 'rt-overlap');
    const rtOverlap = verifyStartupAbRuns({ captureFiles: overlappingRuntimeFiles, preflight: fixture.preflight, experimentKind: 'runtime-ab' });
    assert.equal(rtOverlap.experimentStatus, 'passed');
    assert.equal(rtOverlap.gainEstablished, false);
    assert.equal(rtOverlap.verdict, 'no_stable_gain_established');
    assert.equal(rtOverlap.matchedFlushMode, 'coalesced');
    assert.equal(rtOverlap.rangeOverlap.firstFrameNonOverlapping, false);

    // 2. Capture-overhead A/B (urgent-all vs coalesced, BOTH sequential) -> experimentStatus='passed', gainEstablished=true!
    const captureAbFiles = buildAbSet([
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4500, qf: 5100, capFf: 980, capQf: 1200 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3550, qf: 3650, capFf: 75, capQf: 90 },
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4400, qf: 5000, capFf: 950, capQf: 1150 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3480, qf: 3580, capFf: 70, capQf: 85 },
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4600, qf: 5200, capFf: 990, capQf: 1220 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3600, qf: 3700, capFf: 78, capQf: 92 },
    ], 'cap-clean');
    const capRes = verifyStartupAbRuns({ captureFiles: captureAbFiles, preflight: fixture.preflight, experimentKind: 'capture-ab' });
    assert.equal(capRes.experimentStatus, 'passed');
    assert.equal(capRes.gainEstablished, true);
    assert.equal(capRes.matchedStartupMode, 'sequential');

    // 3. Negative: Confounded runtime-ab mixing urgent-all & coalesced -> REJECT!
    const confoundedFiles = buildAbSet([
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4500, qf: 5100, capFf: 980, capQf: 1200 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3500, qf: 3600, capFf: 75, capQf: 90 },
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4400, qf: 5000, capFf: 950, capQf: 1150 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3450, qf: 3550, capFf: 70, capQf: 85 },
      { mode: 'sequential', flushMode: 'urgent-all', ff: 4600, qf: 5200, capFf: 990, capQf: 1220 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3550, qf: 3650, capFf: 78, capQf: 92 },
    ], 'rt-confound');
    assert.throws(
      () => verifyStartupAbRuns({ captureFiles: confoundedFiles, preflight: fixture.preflight, experimentKind: 'runtime-ab' }),
      /requires identical flushMode/
    );

    // 4. Negative: Missing captureOverhead MUST fail (NEVER default to 0)!
    const missingOverheadFiles = buildAbSet([
      { mode: 'sequential', flushMode: 'coalesced', ff: 3600, qf: 3700, omitOverhead: true },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3500, qf: 3600, capFf: 75, capQf: 90 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3620, qf: 3720, capFf: 76, capQf: 91 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3510, qf: 3610, capFf: 74, capQf: 89 },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3610, qf: 3710, capFf: 75, capQf: 90 },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3520, qf: 3620, capFf: 73, capQf: 88 },
    ], 'rt-no-ovh');
    assert.throws(
      () => verifyStartupAbRuns({ captureFiles: missingOverheadFiles, preflight: fixture.preflight, experimentKind: 'runtime-ab' }),
      /Missing captureOverhead/
    );

    // 5. Negative: Mismatched baseLibVersion across rounds -> REJECT!
    const badLibFiles = buildAbSet([
      { mode: 'sequential', flushMode: 'coalesced', ff: 3600, qf: 3700, capFf: 75, capQf: 90, baseLibVersion: '3.18.0' },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3500, qf: 3600, capFf: 75, capQf: 90, baseLibVersion: '3.18.1' },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3620, qf: 3720, capFf: 76, capQf: 91, baseLibVersion: '3.18.1' },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3510, qf: 3610, capFf: 74, capQf: 89, baseLibVersion: '3.18.1' },
      { mode: 'sequential', flushMode: 'coalesced', ff: 3610, qf: 3710, capFf: 75, capQf: 90, baseLibVersion: '3.18.1' },
      { mode: 'experimental-parallel', flushMode: 'coalesced', ff: 3520, qf: 3620, capFf: 73, capQf: 88, baseLibVersion: '3.18.1' },
    ], 'rt-badlib');
    assert.throws(
      () => verifyStartupAbRuns({ captureFiles: badLibFiles, preflight: fixture.preflight, experimentKind: 'runtime-ab' }),
      /same baseLibVersion/
    );

    // 6. Negative: Non-alternating order and duplicate file reuse -> REJECT!
    assert.throws(
      () => verifyStartupAbRuns({ captureFiles: [overlappingRuntimeFiles[0], overlappingRuntimeFiles[2], overlappingRuntimeFiles[1], overlappingRuntimeFiles[3], overlappingRuntimeFiles[4], overlappingRuntimeFiles[5]], preflight: fixture.preflight }),
      /must alternate control\/candidate/
    );
    assert.throws(
      () => verifyStartupAbRuns({ captureFiles: [overlappingRuntimeFiles[0], overlappingRuntimeFiles[1], overlappingRuntimeFiles[0], overlappingRuntimeFiles[3], overlappingRuntimeFiles[4], overlappingRuntimeFiles[5]], preflight: fixture.preflight }),
      /Duplicate startup capture file/
    );
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(abDir, { recursive: true, force: true });
  }
});

test('STAGE1-010 verifyMiniGameSmoke preserves legacy-009 compatibility while --require-stage1-010 strictly rejects legacy-009 records', () => {
  const fixture = createFixturePackage();
  try {
    const pkgManifest = JSON.parse(fs.readFileSync(path.join(fixture.pkgDir, 'package-manifest.json'), 'utf8'));
    const buildManifest = JSON.parse(fs.readFileSync(path.join(fixture.runDir, 'build-manifest.json'), 'utf8'));
    const templateHashes = JSON.parse(fs.readFileSync(path.join(fixture.runDir, 'template-hashes.json'), 'utf8'));
    const runtimeEntry = pkgManifest.packageFiles.find(f => f.path === 'code/runtime.js');
    const gameJsonEntry = pkgManifest.packageFiles.find(f => f.path === 'game.json');

    const legacyLines = [
      'GODOTCSX_SUBPACKAGE_GODOT=PASS',
      'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
      'GODOTCSX_WX_WASM_PATH=PASS',
      'GODOTCSX_MINIGAME_WASM=PASS',
      'GODOTCSX_MINIGAME_PCK=PASS',
      'GODOTCSX_MINIGAME_TOUCH=PASS',
      'GODOTCSX_MINIGAME_HOST=PASS',
      ...getRequiredStage1Markers('aot-strip').map(m =>
        m === 'GODOTCSX_CHECK_CONTROL_API=PASS' ? 'GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=True'
          : m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS' ? 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎' : m
      ),
      'GODOTCSX_API_TABLE=PASS methods=38 ok',
      'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
      'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
      'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
      'GODOTCSX_CHECK_AOT_SIGNAL=PASS',
      'GODOTCSX_CHECK_AOT_EXPORT=PASS',
      'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
      'GODOTCSX_CHECK_AOT_SCENE=PASS',
      ...SAMPLE_AOT_MODULES.map(mod => `GODOTCSX_AOT_MODULE_REGISTERED=${mod}`),
      `GODOTCSX_AOT_REGISTERED_COUNT=${SAMPLE_AOT_MODULES.length} managed=1`,
      'GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=6 set=20 get=64 call=6 free=3',
      'GODOTCSX_MEMORY_BASELINE=48365568',
    ];
    const legacySmoke = {
      route: 'net10-aot-strip-eh-js',
      aotStrip: true,
      effectiveHostProfile: 'legacy-009',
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
      events: legacyLines.map(v => ({ type: 'console', level: 'log', values: [v] })),
    };

    // Legacy-009 mode passes cleanly!
    const legacyResult = verifyMiniGameSmoke({
      smokeRecord: legacySmoke,
      packageManifest: pkgManifest,
      buildManifest,
      templateHashes,
      webDir: fixture.webDir,
      packageDir: fixture.pkgDir,
      requireStage1010: false,
    });
    assert.equal(legacyResult.effectiveHostProfile, 'legacy-009');
    assert.equal(legacyResult.fatalCount, 0);

    // Strict STAGE1-010 mode MUST reject a legacy-009 smoke record!
    assert.throws(
      () => verifyMiniGameSmoke({
        smokeRecord: legacySmoke,
        packageManifest: pkgManifest,
        buildManifest,
        templateHashes,
        webDir: fixture.webDir,
        packageDir: fixture.pkgDir,
        requireStage1010: true,
      }),
      /Expected effectiveHostProfile='stage1-010'/
    );
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('P0/P1 run-stage1-010.ps1 protects foreign OutputDir, read-only archives, and NEVER modifies -ExistingRunDir files (hash + mtime invariant)', () => {
  const script = path.join(__dirname, 'run-stage1-010.ps1');
  const foreignDir = makeTempDir('godotcsx-010-foreign-');
  const existingRunFixture = makeTempDir('godotcsx-010-ro-existing-');
  const scratchOut = makeTempDir('godotcsx-010-ro-out-');
  try {
    const foreignAcc = path.join(foreignDir, 'acceptance.json');
    const sentinel = path.join(foreignDir, 'keep-me.txt');
    const foreignPayload = JSON.stringify({ workOrder: 'FOREIGN-999', intact: true }, null, 2);
    fs.writeFileSync(foreignAcc, foreignPayload, 'utf8');
    fs.writeFileSync(sentinel, 'SENTINEL-010\n', 'utf8');

    const res1 = spawnSync('pwsh', ['-NoProfile', '-File', script, '-OutputDir', foreignDir, '-SkipStartupAb'], { encoding: 'utf8' });
    assert.notEqual(res1.status, 0, 'run-stage1-010.ps1 must fail on foreign OutputDir');
    assert.equal(fs.readFileSync(foreignAcc, 'utf8'), foreignPayload, 'Foreign acceptance.json must remain untouched');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SENTINEL-010\n', 'Foreign sentinel file must remain untouched');

    for (const protectedRel of [
      ['stage1-009', 'implementation-03'],
      ['stage1-010', 'implementation-01'],
      ['stage1-010', 'review-01'],
    ]) {
      const resProtected = spawnSync('pwsh', [
        '-NoProfile', '-File', script,
        '-OutputDir', path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1', ...protectedRel),
        '-SkipStartupAb',
      ], { encoding: 'utf8' });
      assert.notEqual(resProtected.status, 0, `run-stage1-010.ps1 must refuse read-only ${protectedRel.join('/')}`);
    }

    // Read-only -ExistingRunDir check: create fake run files, record exact SHA-256 and mtime,
    // verify run-stage1-010.ps1 NEVER modifies or writes into ExistingRunDir!
    const fakeInputPath = path.join(existingRunFixture, 'input.txt');
    fs.writeFileSync(fakeInputPath, 'frozen-input\n', 'utf8');
    const bmPath = path.join(existingRunFixture, 'build-manifest.json');
    const thPath = path.join(existingRunFixture, 'template-hashes.json');
    const verPath = path.join(existingRunFixture, 'verified.json');
    fs.writeFileSync(bmPath, JSON.stringify({
      projectRoot: existingRunFixture,
      inputHashes: [{ path: fakeInputPath, sha256: sha256(fs.readFileSync(fakeInputPath)).toUpperCase() }],
    }, null, 2), 'utf8');
    fs.writeFileSync(thPath, '[]\n', 'utf8');
    fs.writeFileSync(verPath, '{"sentinel":"do-not-overwrite"}\n', 'utf8');

    const snapshotFiles = dir => fs.readdirSync(dir).sort().map(name => {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      return { name, sha: sha256(fs.readFileSync(full)), mtimeMs: st.mtimeMs };
    });
    const before = snapshotFiles(existingRunFixture);
    const nested = path.join(existingRunFixture, 'output');
    const overlap = spawnSync('pwsh', [
      '-NoProfile', '-File', script, '-OutputDir', nested, '-ExistingRunDir', existingRunFixture, '-SkipStartupAb',
    ], { encoding: 'utf8' });
    assert.notEqual(overlap.status, 0);
    assert.match(overlap.stderr, /overlapping read-only ExistingRunDir/);
    assert.equal(fs.existsSync(nested), false, 'Output must be rejected before creating directories inside read-only inputs');

    // Run will fail inside verify-stage1-004.cjs replay (missing web artifacts), and MUST NOT touch ExistingRunDir!
    const resRo = spawnSync('pwsh', [
      '-NoProfile', '-File', script,
      '-OutputDir', scratchOut,
      '-ExistingRunDir', existingRunFixture,
      '-SkipStartupAb',
    ], { encoding: 'utf8' });
    assert.notEqual(resRo.status, 0);
    const after = snapshotFiles(existingRunFixture);
    assert.deepEqual(after, before, '-ExistingRunDir files (content hash + mtime + file list) MUST remain 100% untouched');

    // Also verify run-stage1-010.ps1 source never writes back to $existingVerifiedPath / $ExistingRunDir!
    const scriptText = fs.readFileSync(script, 'utf8');
    assert(!scriptText.includes('Set-Content -LiteralPath $verifiedPath'), 'run-stage1-010.ps1 must never write back into ExistingRunDir/verified.json');
    assert(scriptText.includes('Set-Content -LiteralPath $desktopReverifiedPath'), 'run-stage1-010.ps1 must write reverified output into OutputDir/desktop-web-reverified.json');
  } finally {
    fs.rmSync(foreignDir, { recursive: true, force: true });
    fs.rmSync(existingRunFixture, { recursive: true, force: true });
    fs.rmSync(scratchOut, { recursive: true, force: true });
  }
});
