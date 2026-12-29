'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const { unpackPck, assertPckStripPolicy } = require('../web/editor/pck-tools.cjs');
const { verifyAotRuntime } = require('../web/editor/verify-aot-runtime.cjs');
const { bytesToMB, BYTES_PER_MB } = require('../web/editor/verify-script-benchmark.cjs');
const { getRequiredStage1Markers } = require('../web/editor/verify-minigame-smoke.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULT_BUDGETS_MB = {
  mainPackageMB: 4.0,
  godotSubpackageMB: 5.0,
  totalPackageMB: 30.0,
};

const EXCLUDED_PACKAGE_FILES = new Set([
  'package-manifest.json',
  'README.md',
  'chrome-host.raw.json',
  'chrome-minigame.raw.json',
  'project.private.config.json',
]);

// Markers emitted by the actual game.js -> index.js -> code/runtime.js + Godot WASM chain.
const REAL_MINIGAME_HOST_MARKERS = [
  'GODOTCSX_SUBPACKAGE_GODOT=PASS',
  'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
  'GODOTCSX_MINIGAME_WASM=PASS',
  'GODOTCSX_MINIGAME_PCK=PASS',
  'GODOTCSX_ENGINE=PASS',
];

// Markers that ONLY exist in Chrome Worker simulation (chrome-host-smoke.html / chrome-host-smoke-worker.js).
const CHROME_SIMULATION_ONLY_MARKERS = [
  'GODOTCSX_WX_WASM_PATH=PASS',
  'GODOTCSX_MINIGAME_TOUCH=PASS',
  'GODOTCSX_MINIGAME_HOST=PASS',
  'GODOTCSX_MINIGAME_CHECK_',
  'GODOTCSX_MINIGAME_RECORD_SAVED=',
];

const CHROME_SIMULATION_INDICATORS = [
  ...CHROME_SIMULATION_ONLY_MARKERS,
  'Chrome worker with simulated WeChat APIs',
  'Chrome worker with simulated mini-game APIs',
  'chrome-host-smoke.html',
  'chrome-host-smoke-worker.js',
  'HeadlessChrome',
  '/__stage0/mini-game-wasm',
];

const FATAL_LOG_PATTERNS = [
  /GODOTCSX_\S*=FAIL/,
  /GODOTCSX_MINIGAME=FAIL/,
  /Unsupported Mono import/,
  /WebAssembly\.(?:CompileError|LinkError|RuntimeError)/,
  /\bRuntimeError:/,
  /\bUncaught\b/,
  /\bUnhandledPromiseRejection/i,
  /\b(?:ReferenceError|TypeError|RangeError|SyntaxError|URIError|EvalError):/,
  /(?:^|[\s\[:])Error:\s/,
  /\bApp\.exceptionThrown\b/i,
  /\bwx\.onError\b/i,
  /\bwx\.onUnhandledRejection\b/i,
  /\bout of sync\b/,
  /\bFATAL:/,
];

function buildDiagnosticGameJsWrapper(originalGameJs, uniqueFileName, sessionToken, options = null) {
  if (!options) {
    return [
      "'use strict';",
      `// STAGE1-009 isolated diagnostic log capture wrapper (session=${sessionToken}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCapture() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      '  const records = [];',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const payload = JSON.stringify({',
      '        session: diagSession,',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        count: records.length,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        records,',
      '      });',
      '      fsMgr.writeFileSync(target, payload, "utf8");',
      '    } catch {}',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) { persistNow(); return; }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    records.push({ level, text, t: Date.now() });',
      '    const urgent = /GODOTCSX_|Error|FAIL|Exception/i.test(text);',
      '    scheduleFlush(urgent);',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession]);',
      '  try {',
      '    const capProbe = {',
      '      hasGlobalThis: typeof globalThis !== "undefined",',
      '      hasWindow: typeof window !== "undefined",',
      '      hasSelf: typeof self !== "undefined",',
      '      hasGameGlobal: typeof GameGlobal !== "undefined",',
      '      globalThisEqWindow: typeof globalThis !== "undefined" && typeof window !== "undefined" ? globalThis === window : null,',
      '      globalThisEqGameGlobal: typeof globalThis !== "undefined" && typeof GameGlobal !== "undefined" ? globalThis === GameGlobal : null,',
      '      typeofCryptoGlobal: typeof crypto,',
      '      typeofGlobalThisCrypto: typeof (typeof globalThis !== "undefined" && globalThis.crypto),',
      '      typeofWindowCrypto: typeof (typeof window !== "undefined" && window.crypto),',
      '      typeofSelfCrypto: typeof (typeof self !== "undefined" && self.crypto),',
      '      typeofGameGlobalCrypto: typeof (typeof GameGlobal !== "undefined" && GameGlobal.crypto),',
      '      hasCryptoGetRandomValues: typeof crypto !== "undefined" && Boolean(crypto && typeof crypto.getRandomValues === "function"),',
      '      hasWindowGetRandomValues: typeof window !== "undefined" && Boolean(window.crypto && typeof window.crypto.getRandomValues === "function"),',
      '      hasWxGetRandomValues: typeof wx !== "undefined" && typeof wx.getRandomValues,',
      '      wxMatchingApis: typeof wx !== "undefined" ? Object.keys(wx).filter(function (k) { return /rand|crypt|wasm|subpackage|canvas|touch|hide|show|mem|perf/i.test(k); }).sort() : [],',
      '      wxWebAssemblyKeys: typeof WXWebAssembly !== "undefined" && WXWebAssembly ? Object.getOwnPropertyNames(WXWebAssembly) : null,',
      '      webAssemblyKeys: typeof WebAssembly !== "undefined" && WebAssembly ? Object.getOwnPropertyNames(WebAssembly) : null,',
      '    };',
      '    pushEntry("diag-caps", ["GODOTCSX_DIAG_CAPS=" + JSON.stringify(capProbe)]);',
      '  } catch (e) {',
      '    pushEntry("diag-caps-err", [String(e)]);',
      '  }',
      '  persistNow();',
      '})();',
      originalGameJs,
    ].join('\n');
  }

  const wrapperVersion = Number(options.wrapperVersion || 2);
  const flushMode = options.flushMode === 'urgent-all' ? 'urgent-all' : 'coalesced';
  const interactiveProbe = Boolean(options.interactiveProbe);
  const audioProbe = Boolean(options.audioProbe);
  const probeCycles = Math.max(1, Number(options.probeCycles || 3));
  const sceneSoak = Boolean(options.sceneSoak);

  if (sceneSoak || wrapperVersion >= 7) {
    const allowedStartupModes = new Set(['sequential', 'experimental-parallel', 'legacy-baseline']);
    const startupMode = allowedStartupModes.has(options.startupMode) ? options.startupMode : 'sequential';
    const soakRounds = Math.max(1, Number(options.soakRounds || 10));
    const soakMinSeconds = Math.max(0, Number(options.soakMinSeconds ?? 0));
    const soakWarmupRounds = Math.max(1, Number(options.soakWarmupRounds || 1));
    const soakPostGc = options.soakPostGc !== false;
    const soakPostTouch = options.soakPostTouch !== false;
    const extraArgs = [
      '--stage1-scene-soak',
      `--soak-rounds=${soakRounds}`,
      `--soak-min-seconds=${soakMinSeconds}`,
      `--soak-warmup-rounds=${soakWarmupRounds}`,
      `--soak-post-gc=${soakPostGc ? 1 : 0}`,
      `--soak-post-touch=${soakPostTouch ? 1 : 0}`,
    ];
    const v7Lines = [
      "'use strict';",
      `// STAGE1-016 isolated diagnostic scene-soak wrapper v7 (session=${sessionToken}, rounds=${soakRounds}, minSeconds=${soakMinSeconds}, postTouch=${soakPostTouch}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCaptureV7() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      `  const flushMode = ${JSON.stringify(flushMode)};`,
      `  const startupMode = ${JSON.stringify(startupMode)};`,
      `  const soakPostTouch = ${JSON.stringify(soakPostTouch)};`,
      '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
      `  globalThis.__GODOTCSX_EXTRA_ARGS__ = ${JSON.stringify(extraArgs)};`,
      '  const nowMono = function () {',
      '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
      '    return Date.now();',
      '  };',
      '  const monoOrigin = nowMono();',
      '  const ndjsonFileName = diagFileName + ".ndjson";',
      '  const pending = [];',
      '  const FLUSH_BATCH_LIMIT = 8;',
      '  const EMERGENCY_PENDING_CAP = 2048;',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  let initializedNdjson = false;',
      '  let writtenCount = 0;',
      '  let flushCount = 0;',
      '  let flushErrorCount = 0;',
      '  let droppedCount = 0;',
      '  let maxPendingBatchSize = 0;',
      '  let lastFlushError = null;',
      '  let appendMethod = "appendFileSync";',
      '  let persistSyncCount = 0;',
      '  let persistSyncTotalMs = 0;',
      '  let persistSyncMaxMs = 0;',
      '  let postTouchSent = false;',
      '  const wxCaptured = { onTouchStart: [], onTouchMove: [], onTouchEnd: [], onTouchCancel: [] };',
      '  if (soakPostTouch && typeof wx !== "undefined") {',
      '    for (const pair of [["onTouchStart", "offTouchStart"], ["onTouchMove", "offTouchMove"], ["onTouchEnd", "offTouchEnd"], ["onTouchCancel", "offTouchCancel"]]) {',
      '      const onName = pair[0];',
      '      const offName = pair[1];',
      '      const origOn = typeof wx[onName] === "function" ? wx[onName].bind(wx) : null;',
      '      const origOff = typeof wx[offName] === "function" ? wx[offName].bind(wx) : null;',
      '      try {',
      '        Object.defineProperty(wx, onName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            if (typeof cb === "function" && wxCaptured[onName].indexOf(cb) < 0) wxCaptured[onName].push(cb);',
      '            if (origOn) return origOn(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '      try {',
      '        Object.defineProperty(wx, offName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            wxCaptured[onName] = wxCaptured[onName].filter(function (f) { return f !== cb; });',
      '            if (origOff) return origOff(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '    }',
      '  }',
      '  function emitInjectedWx(apiName, payload) {',
      '    const list = wxCaptured[apiName] ? wxCaptured[apiName].slice() : [];',
      '    for (let i = 0; i < list.length; i++) {',
      '      list[i](Object.assign({ __godotcsxSource: "event-injection" }, payload));',
      '    }',
      '  }',
      '  function sendPostSoakTouch() {',
      '    if (postTouchSent) return;',
      '    postTouchSent = true;',
      '    setTimeout(function () {',
      '      emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 901, x: 120, y: 140 }] });',
      '      setTimeout(function () {',
      '        emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 901, x: 150, y: 160 }] });',
      '        setTimeout(function () {',
      '          emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 901, x: 150, y: 160 }] });',
      '        }, 40);',
      '      }, 40);',
      '    }, 80);',
      '  }',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const t0 = nowMono();',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const metaTarget = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const ndjsonTarget = wx.env.USER_DATA_PATH + "/" + ndjsonFileName;',
      '      if (!initializedNdjson) {',
      '        fsMgr.writeFileSync(ndjsonTarget, "", "utf8");',
      '        initializedNdjson = true;',
      '      }',
      '      if (pending.length > 0) {',
      '        if (pending.length > maxPendingBatchSize) maxPendingBatchSize = pending.length;',
      '        const batchText = pending.map(function (r) { return JSON.stringify(r); }).join("\\n") + "\\n";',
      '        if (typeof fsMgr.appendFileSync === "function") {',
      '          fsMgr.appendFileSync(ndjsonTarget, batchText, "utf8");',
      '          appendMethod = "appendFileSync";',
      '        } else {',
      '          let prev = "";',
      '          try { prev = fsMgr.readFileSync(ndjsonTarget, "utf8") || ""; } catch {}',
      '          fsMgr.writeFileSync(ndjsonTarget, prev + batchText, "utf8");',
      '          appendMethod = "read-modify-write-fallback";',
      '        }',
      '        writtenCount += pending.length;',
      '        pending.length = 0;',
      '        flushCount++;',
      '      }',
      '      const metaPayload = JSON.stringify({',
      '        schema: 3,',
      '        wrapperVersion: 7,',
      '        format: "append-ndjson",',
      '        ndjsonFileName,',
      '        appendMethod,',
      '        session: diagSession,',
      '        sceneSoak: true,',
      '        flushMode,',
      '        startupMode,',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        writtenCount,',
      '        pendingCount: pending.length,',
      '        flushCount,',
      '        flushErrorCount,',
      '        droppedCount,',
      '        maxPendingBatchSize,',
      '        lastFlushError,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        captureOverhead: {',
      '          flushMode,',
      '          persistSyncCount,',
      '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
      '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
      '        },',
      '      });',
      '      fsMgr.writeFileSync(metaTarget, metaPayload, "utf8");',
      '      const dt = Math.max(0, nowMono() - t0);',
      '      persistSyncCount++;',
      '      persistSyncTotalMs += dt;',
      '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
      '    } catch (err) {',
      '      flushErrorCount++;',
      '      lastFlushError = err && err.message ? String(err.message) : String(err);',
      '    }',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) {',
      '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
      '      persistNow();',
      '      return;',
      '    }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 250);',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
      '    if (pending.length >= EMERGENCY_PENDING_CAP) {',
      '      pending.shift();',
      '      droppedCount++;',
      '    }',
      '    pending.push({ level, text, t: Date.now(), tMono });',
      '    if (pending.length > maxPendingBatchSize) maxPendingBatchSize = pending.length;',
      '    if (soakPostTouch && text.includes("GODOTCSX_SOAK_READY_FOR_POST_TOUCH=PASS")) {',
      '      sendPostSoakTouch();',
      '    }',
      '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
      '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_PACKAGE_IDENTITY=|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_SOAK_CONFIG=|GODOTCSX_SOAK_BASELINE=|GODOTCSX_SOAK_READY_FOR_POST_TOUCH=|GODOTCSX_SOAK_POST_TOUCH=|GODOTCSX_SOAK_FINAL=|GODOTCSX_SCENE_SOAK_SUMMARY=|GODOTCSX_SOAK_POST_GC=|GODOTCSX_CHECK_SCENE_SOAK=/.test(text);',
      '    scheduleFlush(isError || isMilestone || pending.length >= FLUSH_BATCH_LIMIT);',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " sceneSoak=true flushMode=" + flushMode + " startupMode=" + startupMode + " wrapperVersion=7"]);',
      '  persistNow();',
      '})();',
      originalGameJs,
    ];
    return v7Lines.join('\n');
  }

  if (wrapperVersion >= 6) {
    const allowedStartupModes = new Set(['sequential', 'experimental-parallel', 'legacy-baseline']);
    const startupMode = allowedStartupModes.has(options.startupMode) ? options.startupMode : 'sequential';
    const dataPatchConfig = options.dataPatchConfig || null;
    const v6Lines = [
      "'use strict';",
      `// STAGE1-012 isolated diagnostic wrapper v6 (session=${sessionToken}, flushMode=${flushMode}, startupMode=${startupMode}, interactiveProbe=${interactiveProbe}, audioProbe=${audioProbe}, probeCycles=${probeCycles}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCaptureV6() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      `  const flushMode = ${JSON.stringify(flushMode)};`,
      `  const startupMode = ${JSON.stringify(startupMode)};`,
      `  const interactiveProbe = ${JSON.stringify(interactiveProbe)};`,
      `  const audioProbe = ${JSON.stringify(audioProbe)};`,
      `  const probeCycles = ${JSON.stringify(probeCycles)};`,
      '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
      ...(dataPatchConfig ? [`  globalThis.__GODOTCSX_DATA_PATCH_CONFIG__ = ${JSON.stringify(dataPatchConfig)};`] : []),
      '  const nowMono = function () {',
      '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
      '    return Date.now();',
      '  };',
      '  const monoOrigin = nowMono();',
      '  const records = [];',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  let persistSyncCount = 0;',
      '  let persistSyncTotalMs = 0;',
      '  let persistSyncMaxMs = 0;',
      '  let persistAtFirstFrame = null;',
      '  let persistAtQueueFree = null;',
      '  let periodicMemorySampleCount = 0;',
      '  let firstFrameSeen = false;',
      '  let queueFreeSeen = false;',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const t0 = nowMono();',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const payload = JSON.stringify({',
      '        schema: 2,',
      '        wrapperVersion: 6,',
      '        session: diagSession,',
      '        flushMode,',
      '        startupMode,',
      '        interactiveProbe,',
      '        audioProbe,',
      '        probeCycles,',
      '        dataPatchEnabled: Boolean(globalThis.__GODOTCSX_DATA_PATCH_CONFIG__),',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        count: records.length,',
      '        periodicMemorySampleCount,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        captureOverhead: {',
      '          flushMode,',
      '          persistSyncCount,',
      '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
      '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
      '          atFirstFrame: persistAtFirstFrame,',
      '          atQueueFree: persistAtQueueFree,',
      '        },',
      '        records,',
      '      });',
      '      fsMgr.writeFileSync(target, payload, "utf8");',
      '      const dt = Math.max(0, nowMono() - t0);',
      '      persistSyncCount++;',
      '      persistSyncTotalMs += dt;',
      '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
      '    } catch {}',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) {',
      '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
      '      persistNow();',
      '      return;',
      '    }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
      '    records.push({ level, text, t: Date.now(), tMono });',
      '    if (text.includes("GODOTCSX_MEMORY_SAMPLE=")) periodicMemorySampleCount++;',
      '    if (text.includes("GODOTCSX_FIRST_FRAME=PASS") && !firstFrameSeen) { firstFrameSeen = true; persistAtFirstFrame = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    if (text.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") && !queueFreeSeen) { queueFreeSeen = true; persistAtQueueFree = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
      '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_PACKAGE_IDENTITY=|GODOTCSX_DATA_PATCH=|GODOTCSX_DATA_PATCH_MOUNT=|GODOTCSX_SCENE_DATA_STATE|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS|GODOTCSX_STARTUP_TIMELINE=|GODOTCSX_MEMORY_SAMPLE=/.test(text);',
      '    const urgent = flushMode === "urgent-all" ? (/GODOTCSX_|Error|FAIL|Exception/i.test(text) || isError) : (isError || isMilestone);',
      '    scheduleFlush(urgent);',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " flushMode=" + flushMode + " startupMode=" + startupMode + " interactiveProbe=" + interactiveProbe + " audioProbe=" + audioProbe + " probeCycles=" + probeCycles + " wrapperVersion=6"]);',
      '  persistNow();',
      '})();',
      originalGameJs,
    ];
    return v6Lines.join('\n');
  }

  if (wrapperVersion >= 5) {
    const allowedStartupModes = new Set(['sequential', 'experimental-parallel', 'legacy-baseline']);
    const startupMode = allowedStartupModes.has(options.startupMode) ? options.startupMode : 'sequential';
    const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs.map(String).filter(Boolean) : [];
    const v5Lines = [
      "'use strict';",
      `// STAGE1-011 R2 isolated diagnostic wrapper v5 (session=${sessionToken}, flushMode=${flushMode}, startupMode=${startupMode}, interactiveProbe=${interactiveProbe}, audioProbe=${audioProbe}, probeCycles=${probeCycles}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCaptureV5() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      `  const flushMode = ${JSON.stringify(flushMode)};`,
      `  const startupMode = ${JSON.stringify(startupMode)};`,
      `  const interactiveProbe = ${JSON.stringify(interactiveProbe)};`,
      `  const audioProbe = ${JSON.stringify(audioProbe)};`,
      `  const probeCycles = ${JSON.stringify(probeCycles)};`,
      '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
      ...(extraArgs.length > 0 ? [`  globalThis.__GODOTCSX_EXTRA_ARGS__ = ${JSON.stringify(extraArgs)};`] : []),
      '  const nowMono = function () {',
      '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
      '    return Date.now();',
      '  };',
      '  const monoOrigin = nowMono();',
      '  const records = [];',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  let persistSyncCount = 0;',
      '  let persistSyncTotalMs = 0;',
      '  let persistSyncMaxMs = 0;',
      '  let persistAtFirstFrame = null;',
      '  let persistAtQueueFree = null;',
      '  let periodicMemorySampleCount = 0;',
      '  let firstFrameSeen = false;',
      '  let queueFreeSeen = false;',
      '  let probeStarted = false;',
      '  let cbPlayCount = 0;',
      '  let latestCbPlayGen = 0;',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const t0 = nowMono();',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const payload = JSON.stringify({',
      '        schema: 2,',
      '        wrapperVersion: 5,',
      '        session: diagSession,',
      '        flushMode,',
      '        startupMode,',
      '        interactiveProbe,',
      '        audioProbe,',
      '        probeCycles,',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        count: records.length,',
      '        periodicMemorySampleCount,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        captureOverhead: {',
      '          flushMode,',
      '          persistSyncCount,',
      '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
      '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
      '          atFirstFrame: persistAtFirstFrame,',
      '          atQueueFree: persistAtQueueFree,',
      '        },',
      '        records,',
      '      });',
      '      fsMgr.writeFileSync(target, payload, "utf8");',
      '      const dt = Math.max(0, nowMono() - t0);',
      '      persistSyncCount++;',
      '      persistSyncTotalMs += dt;',
      '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
      '    } catch {}',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) {',
      '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
      '      persistNow();',
      '      return;',
      '    }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
      '  }',
      '  const wxCaptured = {',
      '    onTouchStart: [], onTouchMove: [], onTouchEnd: [], onTouchCancel: [],',
      '    onHide: [], onShow: [],',
      '    onAudioInterruptionBegin: [], onAudioInterruptionEnd: [],',
      '  };',
      '  if ((interactiveProbe || audioProbe) && typeof wx !== "undefined") {',
      '    for (const pair of [',
      '      ["onTouchStart", "offTouchStart"],',
      '      ["onTouchMove", "offTouchMove"],',
      '      ["onTouchEnd", "offTouchEnd"],',
      '      ["onTouchCancel", "offTouchCancel"],',
      '      ["onHide", "offHide"],',
      '      ["onShow", "offShow"],',
      '      ["onAudioInterruptionBegin", "offAudioInterruptionBegin"],',
      '      ["onAudioInterruptionEnd", "offAudioInterruptionEnd"],',
      '    ]) {',
      '      const onName = pair[0];',
      '      const offName = pair[1];',
      '      const origOn = typeof wx[onName] === "function" ? wx[onName].bind(wx) : null;',
      '      const origOff = typeof wx[offName] === "function" ? wx[offName].bind(wx) : null;',
      '      try {',
      '        Object.defineProperty(wx, onName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            if (typeof cb === "function" && wxCaptured[onName].indexOf(cb) < 0) wxCaptured[onName].push(cb);',
      '            if (origOn) return origOn(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '      try {',
      '        Object.defineProperty(wx, offName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            wxCaptured[onName] = wxCaptured[onName].filter(function (f) { return f !== cb; });',
      '            if (origOff) return origOff(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '    }',
      '  }',
      '  function emitInjectedWx(apiName, payload) {',
      '    const list = wxCaptured[apiName] ? wxCaptured[apiName].slice() : [];',
      '    for (let i = 0; i < list.length; i++) {',
      '      list[i](Object.assign({ __godotcsxSource: "event-injection" }, payload));',
      '    }',
      '  }',
      '  function runInteractiveProbe() {',
      '    if (probeStarted) return;',
      '    probeStarted = true;',
      '    const wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };',
      '    const waitForCbPlay = async function (prevCount, maxMs, minGen) {',
      '      const deadline = nowMono() + maxMs;',
      '      while (nowMono() < deadline) {',
      '        if (cbPlayCount > prevCount && (!minGen || latestCbPlayGen >= minGen)) return true;',
      '        await wait(25);',
      '      }',
      '      return cbPlayCount > prevCount && (!minGen || latestCbPlayGen >= minGen);',
      '    };',
      '    const getDpr = function () {',
      '      const info = (typeof wx !== "undefined" && ((wx.getWindowInfo && wx.getWindowInfo()) || (wx.getSystemInfoSync && wx.getSystemInfoSync()))) || {};',
      '      return Number(info.pixelRatio) > 0 ? Number(info.pixelRatio) : 1;',
      '    };',
      '    const tapCanvasPoint = async function (id, canvasX, canvasY) {',
      '      const dpr = getDpr();',
      '      const cx = Number((canvasX / dpr).toFixed(3));',
      '      const cy = Number((canvasY / dpr).toFixed(3));',
      '      emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: id, x: cx, y: cy }] });',
      '      await wait(40);',
      '      emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: id, x: cx, y: cy }] });',
      '    };',
      '    (async function () {',
      '      try {',
      '        await wait(120);',
      '        if (audioProbe && typeof globalThis.__godotcsxHostAudioCommand === "function") {',
      '          globalThis.__godotcsxHostAudioCommand(1, 3, 0);',
      '          await wait(40);',
      '        }',
      '        const cbBeforeFirst = cbPlayCount;',
      '        // Step 1: Batched two-finger start -> primary release -> move -> cancel (fires ONLY first trigger_seq=1 PLAY).',
      '        emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 10, x: 80, y: 60 }, { identifier: 20, x: 140, y: 90 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchCancel", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        if (audioProbe) {',
      '          // R4: Wait for unambiguous first-trigger cb_play BEFORE any retrigger, hide, or interruption!',
      '          const gotFirst = await waitForCbPlay(cbBeforeFirst, 3500, 1);',
      '          console.log("GODOTCSX_AUDIO_FIRST_TRIGGER_WAIT=" + (gotFirst ? "OBSERVED" : "TIMED_OUT") + " cb_play_count=" + cbPlayCount);',
      '          await wait(120);',
      '          // R4: Separate retrigger measurement (overlap_prevented=true, independent retrigger_api_latency_ms).',
      '          const cbBeforeRetrigger = cbPlayCount;',
      '          await tapCanvasPoint(300, 30, 12);',
      '          await waitForCbPlay(cbBeforeRetrigger, 1200, 1);',
      '          await wait(100);',
      '        } else {',
      '          await wait(80);',
      '        }',
      '        for (let cycle = 1; cycle <= probeCycles; cycle++) {',
      '          if (audioProbe && cycle === 3) {',
      '            await tapCanvasPoint(301, 30, 12);',
      '            await wait(140);',
      '            emitInjectedWx("onAudioInterruptionBegin", { cycle: 1 });',
      '            await wait(80);',
      '            emitInjectedWx("onAudioInterruptionEnd", { cycle: 1 });',
      '            await wait(140);',
      '            await tapCanvasPoint(302, 90, 12);',
      '            await wait(80);',
      '            await tapCanvasPoint(303, 30, 12);',
      '            await wait(140);',
      '            await tapCanvasPoint(304, 150, 12);',
      '            await wait(80);',
      '            emitInjectedWx("onAudioInterruptionBegin", { cycle: 2 });',
      '            await wait(60);',
      '            emitInjectedWx("onAudioInterruptionEnd", { cycle: 2 });',
      '            await wait(80);',
      '            const dpr = getDpr();',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 103, x: Number((150 / dpr).toFixed(3)), y: Number((12 / dpr).toFixed(3)) }] });',
      '          } else if (cycle === 1) {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 101, x: 40, y: 30 }, { identifier: 102, x: 100, y: 70 }] });',
      '          } else {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 100 + cycle, x: 40 * cycle, y: 30 * cycle }] });',
      '          }',
      '          await wait(50);',
      '          emitInjectedWx("onHide", { mode: "back", cycle });',
      '          await wait(120);',
      '          emitInjectedWx("onShow", { scene: 1001, cycle });',
      '          await wait(240);',
      '          if (audioProbe && cycle === 3) {',
      '            await tapCanvasPoint(203, 210, 12);',
      '            await wait(80);',
      '            const cbBeforeReload = cbPlayCount;',
      '            await tapCanvasPoint(305, 30, 12);',
      '            await waitForCbPlay(cbBeforeReload, 1500, 2);',
      '            await wait(120);',
      '            await tapCanvasPoint(306, 150, 12);',
      '            await wait(60);',
      '            await tapCanvasPoint(307, 210, 12);',
      '            await wait(80);',
      '          } else {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 200 + cycle, x: 90 + 10 * cycle, y: 70 + 10 * cycle }] });',
      '            await wait(40);',
      '            emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '            await wait(40);',
      '            emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '            await wait(audioProbe ? 180 : 100);',
      '          }',
      '        }',
      '        if (audioProbe) {',
      '          console.log("GODOTCSX_AUDIO_PROBE=PASS session=" + diagSession + " source=event-injection");',
      '        }',
      '        console.log("GODOTCSX_EVENT_INJECTION_PROBE=PASS session=" + diagSession + " source=event-injection cycles=" + probeCycles);',
      '      } catch (err) {',
      '        console.error("GODOTCSX_EVENT_INJECTION_PROBE=FAIL " + (err && err.stack ? err.stack : String(err)));',
      '      }',
      '      persistNow();',
      '    })();',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
      '    records.push({ level, text, t: Date.now(), tMono });',
      '    if (text.includes("GODOTCSX_HOST_AUDIO ") && text.includes("action=cb_play ")) {',
      '      cbPlayCount++;',
      '      const gm = text.match(/\\bctx_gen=(\\d+)/);',
      '      if (gm) latestCbPlayGen = Number(gm[1]);',
      '    }',
      '    if (text.includes("GODOTCSX_MEMORY_SAMPLE=")) periodicMemorySampleCount++;',
      '    if (text.includes("GODOTCSX_FIRST_FRAME=PASS") && !firstFrameSeen) { firstFrameSeen = true; persistAtFirstFrame = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    if (text.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") && !queueFreeSeen) { queueFreeSeen = true; persistAtQueueFree = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
      '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_PACKAGE_IDENTITY=|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS|GODOTCSX_STARTUP_TIMELINE=|GODOTCSX_AUDIO_FIRST_TRIGGER_WAIT=|GODOTCSX_AUDIO_PROBE=|GODOTCSX_EVENT_INJECTION_PROBE=|GODOTCSX_MEMORY_SAMPLE=/.test(text);',
      '    const urgent = flushMode === "urgent-all" ? (/GODOTCSX_|Error|FAIL|Exception/i.test(text) || isError) : (isError || isMilestone);',
      '    scheduleFlush(urgent);',
      '    if (interactiveProbe && firstFrameSeen && queueFreeSeen && !probeStarted) {',
      '      runInteractiveProbe();',
      '    }',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " flushMode=" + flushMode + " startupMode=" + startupMode + " interactiveProbe=" + interactiveProbe + " audioProbe=" + audioProbe + " probeCycles=" + probeCycles + " wrapperVersion=5"]);',
      '  persistNow();',
      '})();',
      originalGameJs,
    ];
    return v5Lines.join('\n');
  }

  if (wrapperVersion >= 4) {
    const allowedStartupModes = new Set(['sequential', 'experimental-parallel', 'legacy-baseline']);
    const startupMode = allowedStartupModes.has(options.startupMode) ? options.startupMode : 'sequential';
    const v4Lines = [
      "'use strict';",
      `// STAGE1-011 isolated diagnostic wrapper v4 (session=${sessionToken}, flushMode=${flushMode}, startupMode=${startupMode}, interactiveProbe=${interactiveProbe}, audioProbe=${audioProbe}, probeCycles=${probeCycles}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCaptureV4() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      `  const flushMode = ${JSON.stringify(flushMode)};`,
      `  const startupMode = ${JSON.stringify(startupMode)};`,
      `  const interactiveProbe = ${JSON.stringify(interactiveProbe)};`,
      `  const audioProbe = ${JSON.stringify(audioProbe)};`,
      `  const probeCycles = ${JSON.stringify(probeCycles)};`,
      '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
      '  const nowMono = function () {',
      '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
      '    return Date.now();',
      '  };',
      '  const monoOrigin = nowMono();',
      '  const records = [];',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  let persistSyncCount = 0;',
      '  let persistSyncTotalMs = 0;',
      '  let persistSyncMaxMs = 0;',
      '  let persistAtFirstFrame = null;',
      '  let persistAtQueueFree = null;',
      '  let periodicMemorySampleCount = 0;',
      '  let firstFrameSeen = false;',
      '  let queueFreeSeen = false;',
      '  let probeStarted = false;',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const t0 = nowMono();',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const payload = JSON.stringify({',
      '        schema: 2,',
      '        wrapperVersion: 4,',
      '        session: diagSession,',
      '        flushMode,',
      '        startupMode,',
      '        interactiveProbe,',
      '        audioProbe,',
      '        probeCycles,',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        count: records.length,',
      '        periodicMemorySampleCount,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        captureOverhead: {',
      '          flushMode,',
      '          persistSyncCount,',
      '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
      '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
      '          atFirstFrame: persistAtFirstFrame,',
      '          atQueueFree: persistAtQueueFree,',
      '        },',
      '        records,',
      '      });',
      '      fsMgr.writeFileSync(target, payload, "utf8");',
      '      const dt = Math.max(0, nowMono() - t0);',
      '      persistSyncCount++;',
      '      persistSyncTotalMs += dt;',
      '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
      '    } catch {}',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) {',
      '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
      '      persistNow();',
      '      return;',
      '    }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
      '  }',
      '  const wxCaptured = {',
      '    onTouchStart: [], onTouchMove: [], onTouchEnd: [], onTouchCancel: [],',
      '    onHide: [], onShow: [],',
      '    onAudioInterruptionBegin: [], onAudioInterruptionEnd: [],',
      '  };',
      '  if ((interactiveProbe || audioProbe) && typeof wx !== "undefined") {',
      '    for (const pair of [',
      '      ["onTouchStart", "offTouchStart"],',
      '      ["onTouchMove", "offTouchMove"],',
      '      ["onTouchEnd", "offTouchEnd"],',
      '      ["onTouchCancel", "offTouchCancel"],',
      '      ["onHide", "offHide"],',
      '      ["onShow", "offShow"],',
      '      ["onAudioInterruptionBegin", "offAudioInterruptionBegin"],',
      '      ["onAudioInterruptionEnd", "offAudioInterruptionEnd"],',
      '    ]) {',
      '      const onName = pair[0];',
      '      const offName = pair[1];',
      '      const origOn = typeof wx[onName] === "function" ? wx[onName].bind(wx) : null;',
      '      const origOff = typeof wx[offName] === "function" ? wx[offName].bind(wx) : null;',
      '      try {',
      '        Object.defineProperty(wx, onName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            if (typeof cb === "function" && wxCaptured[onName].indexOf(cb) < 0) wxCaptured[onName].push(cb);',
      '            if (origOn) return origOn(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '      try {',
      '        Object.defineProperty(wx, offName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            wxCaptured[onName] = wxCaptured[onName].filter(function (f) { return f !== cb; });',
      '            if (origOff) return origOff(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '    }',
      '  }',
      '  function emitInjectedWx(apiName, payload) {',
      '    const list = wxCaptured[apiName] ? wxCaptured[apiName].slice() : [];',
      '    for (let i = 0; i < list.length; i++) {',
      '      list[i](Object.assign({ __godotcsxSource: "event-injection" }, payload));',
      '    }',
      '  }',
      '  function runInteractiveProbe() {',
      '    if (probeStarted) return;',
      '    probeStarted = true;',
      '    const wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };',
      '    const getDpr = function () {',
      '      const info = (typeof wx !== "undefined" && ((wx.getWindowInfo && wx.getWindowInfo()) || (wx.getSystemInfoSync && wx.getSystemInfoSync()))) || {};',
      '      return Number(info.pixelRatio) > 0 ? Number(info.pixelRatio) : 1;',
      '    };',
      '    const tapCanvasPoint = async function (id, canvasX, canvasY) {',
      '      const dpr = getDpr();',
      '      const cx = Number((canvasX / dpr).toFixed(3));',
      '      const cy = Number((canvasY / dpr).toFixed(3));',
      '      emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: id, x: cx, y: cy }] });',
      '      await wait(40);',
      '      emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: id, x: cx, y: cy }] });',
      '    };',
      '    (async function () {',
      '      try {',
      '        await wait(120);',
      '        if (audioProbe && typeof globalThis.__godotcsxHostAudioCommand === "function") {',
      '          // Verify no-user-gesture block BEFORE any touchstart unlocks gesture.',
      '          globalThis.__godotcsxHostAudioCommand(1, 3, 0);',
      '          await wait(40);',
      '        }',
      '        // Batched two-finger start -> primary release -> move -> platform cancel (primary touch also triggers C# Play)',
      '        emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 10, x: 80, y: 60 }, { identifier: 20, x: 140, y: 90 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchCancel", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        await wait(audioProbe ? 220 : 80);',
      '        for (let cycle = 1; cycle <= probeCycles; cycle++) {',
      '          if (audioProbe && cycle === 3) {',
      '            // Mid-sequence audio controls: repeat play (overlap_prevented), pause->play, interruption while playing, stop, interruption while stopped.',
      '            await tapCanvasPoint(301, 30, 12);',
      '            await wait(120);',
      '            emitInjectedWx("onAudioInterruptionBegin", { cycle: 1 });',
      '            await wait(80);',
      '            emitInjectedWx("onAudioInterruptionEnd", { cycle: 1 });',
      '            await wait(120);',
      '            await tapCanvasPoint(302, 90, 12);',
      '            await wait(80);',
      '            await tapCanvasPoint(303, 30, 12);',
      '            await wait(120);',
      '            await tapCanvasPoint(304, 150, 12);',
      '            await wait(80);',
      '            emitInjectedWx("onAudioInterruptionBegin", { cycle: 2 });',
      '            await wait(60);',
      '            emitInjectedWx("onAudioInterruptionEnd", { cycle: 2 });',
      '            await wait(80);',
      '            // Hold finger 103 on STOP zone so audio remains STOPPED across Cycle 3 wx.onHide -> wx.onShow (must NOT auto-play!).',
      '            const dpr = getDpr();',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 103, x: Number((150 / dpr).toFixed(3)), y: Number((12 / dpr).toFixed(3)) }] });',
      '          } else if (cycle === 1) {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 101, x: 40, y: 30 }, { identifier: 102, x: 100, y: 70 }] });',
      '          } else {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 100 + cycle, x: 40 * cycle, y: 30 * cycle }] });',
      '          }',
      '          await wait(50);',
      '          emitInjectedWx("onHide", { mode: "back", cycle });',
      '          await wait(120);',
      '          emitInjectedWx("onShow", { scene: 1001, cycle });',
      '          await wait(240);',
      '          if (audioProbe && cycle === 3) {',
      '            // Post-resume: DESTROY context -> reload PLAY -> verify play/timeupdate -> STOP -> final DESTROY (active_instances=0).',
      '            await tapCanvasPoint(203, 210, 12);',
      '            await wait(80);',
      '            await tapCanvasPoint(305, 30, 12);',
      '            await wait(240);',
      '            await tapCanvasPoint(306, 150, 12);',
      '            await wait(60);',
      '            await tapCanvasPoint(307, 210, 12);',
      '            await wait(80);',
      '          } else {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 200 + cycle, x: 90 + 10 * cycle, y: 70 + 10 * cycle }] });',
      '            await wait(40);',
      '            emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '            await wait(40);',
      '            emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '            await wait(audioProbe ? 180 : 100);',
      '          }',
      '        }',
      '        if (audioProbe) {',
      '          console.log("GODOTCSX_AUDIO_PROBE=PASS session=" + diagSession + " source=event-injection");',
      '        }',
      '        console.log("GODOTCSX_EVENT_INJECTION_PROBE=PASS session=" + diagSession + " source=event-injection cycles=" + probeCycles);',
      '      } catch (err) {',
      '        console.error("GODOTCSX_EVENT_INJECTION_PROBE=FAIL " + (err && err.stack ? err.stack : String(err)));',
      '      }',
      '      persistNow();',
      '    })();',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
      '    records.push({ level, text, t: Date.now(), tMono });',
      '    if (text.includes("GODOTCSX_MEMORY_SAMPLE=")) periodicMemorySampleCount++;',
      '    if (text.includes("GODOTCSX_FIRST_FRAME=PASS") && !firstFrameSeen) { firstFrameSeen = true; persistAtFirstFrame = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    if (text.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") && !queueFreeSeen) { queueFreeSeen = true; persistAtQueueFree = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
      '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS|GODOTCSX_STARTUP_TIMELINE=|GODOTCSX_AUDIO_PROBE=|GODOTCSX_EVENT_INJECTION_PROBE=|GODOTCSX_MEMORY_SAMPLE=/.test(text);',
      '    const urgent = flushMode === "urgent-all" ? (/GODOTCSX_|Error|FAIL|Exception/i.test(text) || isError) : (isError || isMilestone);',
      '    scheduleFlush(urgent);',
      '    if (interactiveProbe && firstFrameSeen && queueFreeSeen && !probeStarted) {',
      '      runInteractiveProbe();',
      '    }',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " flushMode=" + flushMode + " startupMode=" + startupMode + " interactiveProbe=" + interactiveProbe + " audioProbe=" + audioProbe + " probeCycles=" + probeCycles + " wrapperVersion=4"]);',
      '  persistNow();',
      '})();',
      originalGameJs,
    ];
    return v4Lines.join('\n');
  }

  if (wrapperVersion >= 3) {
    const allowedStartupModes = new Set(['sequential', 'experimental-parallel', 'legacy-baseline']);
    const startupMode = allowedStartupModes.has(options.startupMode) ? options.startupMode : 'sequential';
    const v3Lines = [
      "'use strict';",
      `// STAGE1-010 isolated diagnostic wrapper v3 (session=${sessionToken}, flushMode=${flushMode}, startupMode=${startupMode}, interactiveProbe=${interactiveProbe}, probeCycles=${probeCycles}). NOT part of acceptance package.`,
      '(function installGodotCSXDiagnosticCaptureV3() {',
      `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
      `  const diagSession = ${JSON.stringify(sessionToken)};`,
      `  const flushMode = ${JSON.stringify(flushMode)};`,
      `  const startupMode = ${JSON.stringify(startupMode)};`,
      `  const interactiveProbe = ${JSON.stringify(interactiveProbe)};`,
      `  const probeCycles = ${JSON.stringify(probeCycles)};`,
      '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
      '  const nowMono = function () {',
      '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
      '    return Date.now();',
      '  };',
      '  const monoOrigin = nowMono();',
      '  const records = [];',
      '  const startedAt = new Date().toISOString();',
      '  let flushTimer = null;',
      '  let persistSyncCount = 0;',
      '  let persistSyncTotalMs = 0;',
      '  let persistSyncMaxMs = 0;',
      '  let persistAtFirstFrame = null;',
      '  let persistAtQueueFree = null;',
      '  let periodicMemorySampleCount = 0;',
      '  let firstFrameSeen = false;',
      '  let queueFreeSeen = false;',
      '  let probeStarted = false;',
      '  function persistNow() {',
      '    try {',
      '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
      '      const t0 = nowMono();',
      '      const fsMgr = wx.getFileSystemManager();',
      '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
      '      const payload = JSON.stringify({',
      '        schema: 2,',
      '        wrapperVersion: 3,',
      '        session: diagSession,',
      '        flushMode,',
      '        startupMode,',
      '        interactiveProbe,',
      '        probeCycles,',
      '        startedAt,',
      '        updatedAt: new Date().toISOString(),',
      '        count: records.length,',
      '        periodicMemorySampleCount,',
      '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
      '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
      '        captureOverhead: {',
      '          flushMode,',
      '          persistSyncCount,',
      '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
      '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
      '          atFirstFrame: persistAtFirstFrame,',
      '          atQueueFree: persistAtQueueFree,',
      '        },',
      '        records,',
      '      });',
      '      fsMgr.writeFileSync(target, payload, "utf8");',
      '      const dt = Math.max(0, nowMono() - t0);',
      '      persistSyncCount++;',
      '      persistSyncTotalMs += dt;',
      '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
      '    } catch {}',
      '  }',
      '  function scheduleFlush(immediate) {',
      '    if (immediate) {',
      '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
      '      persistNow();',
      '      return;',
      '    }',
      '    if (flushTimer) return;',
      '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
      '  }',
      '  const wxCaptured = { onTouchStart: [], onTouchMove: [], onTouchEnd: [], onTouchCancel: [], onHide: [], onShow: [] };',
      '  if (interactiveProbe && typeof wx !== "undefined") {',
      '    for (const pair of [',
      '      ["onTouchStart", "offTouchStart"],',
      '      ["onTouchMove", "offTouchMove"],',
      '      ["onTouchEnd", "offTouchEnd"],',
      '      ["onTouchCancel", "offTouchCancel"],',
      '      ["onHide", "offHide"],',
      '      ["onShow", "offShow"],',
      '    ]) {',
      '      const onName = pair[0];',
      '      const offName = pair[1];',
      '      const origOn = typeof wx[onName] === "function" ? wx[onName].bind(wx) : null;',
      '      const origOff = typeof wx[offName] === "function" ? wx[offName].bind(wx) : null;',
      '      try {',
      '        Object.defineProperty(wx, onName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            if (typeof cb === "function" && wxCaptured[onName].indexOf(cb) < 0) wxCaptured[onName].push(cb);',
      '            if (origOn) return origOn(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '      try {',
      '        Object.defineProperty(wx, offName, {',
      '          configurable: true, writable: true,',
      '          value: function (cb) {',
      '            wxCaptured[onName] = wxCaptured[onName].filter(function (f) { return f !== cb; });',
      '            if (origOff) return origOff(cb);',
      '          },',
      '        });',
      '      } catch {}',
      '    }',
      '  }',
      '  function emitInjectedWx(apiName, payload) {',
      '    const list = wxCaptured[apiName] ? wxCaptured[apiName].slice() : [];',
      '    for (let i = 0; i < list.length; i++) {',
      '      list[i](Object.assign({ __godotcsxSource: "event-injection" }, payload));',
      '    }',
      '  }',
      '  function runInteractiveProbe() {',
      '    if (probeStarted) return;',
      '    probeStarted = true;',
      '    const wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };',
      '    (async function () {',
      '      try {',
      '        await wait(120);',
      '        // Simultaneous batched two-finger touchstart -> partial release of primary -> move finger 20 -> explicit platform touchcancel',
      '        emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 10, x: 80, y: 60 }, { identifier: 20, x: 140, y: 90 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        await wait(40);',
      '        emitInjectedWx("onTouchCancel", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
      '        await wait(80);',
      '        for (let cycle = 1; cycle <= probeCycles; cycle++) {',
      '          if (cycle === 1) {',
      '            // Cycle 1 holds two simultaneous batched fingers across wx.onHide to prove batched multi-touch cancel cleanup.',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 101, x: 40, y: 30 }, { identifier: 102, x: 100, y: 70 }] });',
      '          } else {',
      '            emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 100 + cycle, x: 40 * cycle, y: 30 * cycle }] });',
      '          }',
      '          await wait(50);',
      '          emitInjectedWx("onHide", { mode: "back", cycle });',
      '          await wait(120);',
      '          emitInjectedWx("onShow", { scene: 1001, cycle });',
      '          await wait(240);',
      '          emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 200 + cycle, x: 90 + 10 * cycle, y: 70 + 10 * cycle }] });',
      '          await wait(40);',
      '          emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '          await wait(40);',
      '          emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
      '          await wait(100);',
      '        }',
      '        console.log("GODOTCSX_EVENT_INJECTION_PROBE=PASS session=" + diagSession + " source=event-injection cycles=" + probeCycles);',
      '      } catch (err) {',
      '        console.error("GODOTCSX_EVENT_INJECTION_PROBE=FAIL " + (err && err.stack ? err.stack : String(err)));',
      '      }',
      '      persistNow();',
      '    })();',
      '  }',
      '  function pushEntry(level, args) {',
      '    const text = args.map(function (v) {',
      '      if (v instanceof Error) return v.stack || v.message || String(v);',
      '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
      '      return String(v);',
      '    }).join(" ");',
      '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
      '    records.push({ level, text, t: Date.now(), tMono });',
      '    if (text.includes("GODOTCSX_MEMORY_SAMPLE=")) periodicMemorySampleCount++;',
      '    if (text.includes("GODOTCSX_FIRST_FRAME=PASS") && !firstFrameSeen) { firstFrameSeen = true; persistAtFirstFrame = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    if (text.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") && !queueFreeSeen) { queueFreeSeen = true; persistAtQueueFree = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
      '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
      '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS|GODOTCSX_STARTUP_TIMELINE=|GODOTCSX_EVENT_INJECTION_PROBE=|GODOTCSX_MEMORY_SAMPLE=/.test(text);',
      '    const urgent = flushMode === "urgent-all" ? (/GODOTCSX_|Error|FAIL|Exception/i.test(text) || isError) : (isError || isMilestone);',
      '    scheduleFlush(urgent);',
      '    if (interactiveProbe && firstFrameSeen && queueFreeSeen && !probeStarted) {',
      '      runInteractiveProbe();',
      '    }',
      '  }',
      '  for (const level of ["log", "info", "warn", "error"]) {',
      '    const orig = console[level] ? console[level].bind(console) : function () {};',
      '    console[level] = function (...args) {',
      '      pushEntry(level, args);',
      '      return orig(...args);',
      '    };',
      '  }',
      '  if (typeof wx !== "undefined") {',
      '    if (typeof wx.onError === "function") {',
      '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
      '    }',
      '    if (typeof wx.onUnhandledRejection === "function") {',
      '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
      '    }',
      '  }',
      '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " flushMode=" + flushMode + " startupMode=" + startupMode + " interactiveProbe=" + interactiveProbe + " probeCycles=" + probeCycles + " wrapperVersion=3"]);',
      '  persistNow();',
      '})();',
      originalGameJs,
    ];
    return v3Lines.join('\n');
  }

  const startupMode = options.startupMode === 'baseline' ? 'baseline' : 'optimized';

  const lines = [
    "'use strict';",
    `// STAGE1-010 isolated diagnostic wrapper (session=${sessionToken}, flushMode=${flushMode}, startupMode=${startupMode}, interactiveProbe=${interactiveProbe}). NOT part of acceptance package.`,
    '(function installGodotCSXDiagnosticCaptureV2() {',
    `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
    `  const diagSession = ${JSON.stringify(sessionToken)};`,
    `  const flushMode = ${JSON.stringify(flushMode)};`,
    `  const startupMode = ${JSON.stringify(startupMode)};`,
    `  const interactiveProbe = ${JSON.stringify(interactiveProbe)};`,
    `  const probeCycles = ${JSON.stringify(probeCycles)};`,
    '  globalThis.__GODOTCSX_STARTUP_MODE__ = startupMode;',
    '  const nowMono = function () {',
    '    if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();',
    '    return Date.now();',
    '  };',
    '  const monoOrigin = nowMono();',
    '  const records = [];',
    '  const startedAt = new Date().toISOString();',
    '  let flushTimer = null;',
    '  let persistSyncCount = 0;',
    '  let persistSyncTotalMs = 0;',
    '  let persistSyncMaxMs = 0;',
    '  let persistAtFirstFrame = null;',
    '  let persistAtQueueFree = null;',
    '  let firstFrameSeen = false;',
    '  let queueFreeSeen = false;',
    '  let probeStarted = false;',
    '  function persistNow() {',
    '    try {',
    '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
    '      const t0 = nowMono();',
    '      const fsMgr = wx.getFileSystemManager();',
    '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
    '      const payload = JSON.stringify({',
    '        schema: 2,',
    '        session: diagSession,',
    '        flushMode,',
    '        startupMode,',
    '        interactiveProbe,',
    '        startedAt,',
    '        updatedAt: new Date().toISOString(),',
    '        count: records.length,',
    '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
    '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
    '        captureOverhead: {',
    '          flushMode,',
    '          persistSyncCount,',
    '          persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)),',
    '          persistSyncMaxMs: Number(persistSyncMaxMs.toFixed(3)),',
    '          atFirstFrame: persistAtFirstFrame,',
    '          atQueueFree: persistAtQueueFree,',
    '        },',
    '        records,',
    '      });',
    '      fsMgr.writeFileSync(target, payload, "utf8");',
    '      const dt = Math.max(0, nowMono() - t0);',
    '      persistSyncCount++;',
    '      persistSyncTotalMs += dt;',
    '      if (dt > persistSyncMaxMs) persistSyncMaxMs = dt;',
    '    } catch {}',
    '  }',
    '  function scheduleFlush(immediate) {',
    '    if (immediate) {',
    '      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }',
    '      persistNow();',
    '      return;',
    '    }',
    '    if (flushTimer) return;',
    '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
    '  }',
    '  const wxCaptured = { onTouchStart: [], onTouchMove: [], onTouchEnd: [], onTouchCancel: [], onHide: [], onShow: [] };',
    '  if (interactiveProbe && typeof wx !== "undefined") {',
    '    for (const pair of [',
    '      ["onTouchStart", "offTouchStart"],',
    '      ["onTouchMove", "offTouchMove"],',
    '      ["onTouchEnd", "offTouchEnd"],',
    '      ["onTouchCancel", "offTouchCancel"],',
    '      ["onHide", "offHide"],',
    '      ["onShow", "offShow"],',
    '    ]) {',
    '      const onName = pair[0];',
    '      const offName = pair[1];',
    '      const origOn = typeof wx[onName] === "function" ? wx[onName].bind(wx) : null;',
    '      const origOff = typeof wx[offName] === "function" ? wx[offName].bind(wx) : null;',
    '      try {',
    '        Object.defineProperty(wx, onName, {',
    '          configurable: true, writable: true,',
    '          value: function (cb) {',
    '            if (typeof cb === "function" && wxCaptured[onName].indexOf(cb) < 0) wxCaptured[onName].push(cb);',
    '            if (origOn) return origOn(cb);',
    '          },',
    '        });',
    '      } catch {}',
    '      try {',
    '        Object.defineProperty(wx, offName, {',
    '          configurable: true, writable: true,',
    '          value: function (cb) {',
    '            wxCaptured[onName] = wxCaptured[onName].filter(function (f) { return f !== cb; });',
    '            if (origOff) return origOff(cb);',
    '          },',
    '        });',
    '      } catch {}',
    '    }',
    '  }',
    '  function emitInjectedWx(apiName, payload) {',
    '    const list = wxCaptured[apiName] ? wxCaptured[apiName].slice() : [];',
    '    for (let i = 0; i < list.length; i++) {',
    '      list[i](Object.assign({ __godotcsxSource: "event-injection" }, payload));',
    '    }',
    '  }',
    '  function runInteractiveProbe() {',
    '    if (probeStarted) return;',
    '    probeStarted = true;',
    '    const wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };',
    '    (async function () {',
    '      try {',
    '        await wait(120);',
    '        emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });',
    '        emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 20, x: 140, y: 90 }] });',
    '        await wait(40);',
    '        emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });',
    '        await wait(40);',
    '        emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
    '        await wait(40);',
    '        emitInjectedWx("onTouchCancel", { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });',
    '        await wait(80);',
    '        for (let cycle = 1; cycle <= probeCycles; cycle++) {',
    '          emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 100 + cycle, x: 40 * cycle, y: 30 * cycle }] });',
    '          await wait(50);',
    '          emitInjectedWx("onHide", { mode: "back", cycle });',
    '          await wait(120);',
    '          emitInjectedWx("onShow", { scene: 1001, cycle });',
    '          await wait(240);',
    '          emitInjectedWx("onTouchStart", { changedTouches: [{ identifier: 200 + cycle, x: 90 + 10 * cycle, y: 70 + 10 * cycle }] });',
    '          await wait(40);',
    '          emitInjectedWx("onTouchMove", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
    '          await wait(40);',
    '          emitInjectedWx("onTouchEnd", { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });',
    '          await wait(100);',
    '        }',
    '        console.log("GODOTCSX_EVENT_INJECTION_PROBE=PASS source=event-injection cycles=" + probeCycles);',
    '      } catch (err) {',
    '        console.error("GODOTCSX_EVENT_INJECTION_PROBE=FAIL " + (err && err.stack ? err.stack : String(err)));',
    '      }',
    '      persistNow();',
    '    })();',
    '  }',
    '  function pushEntry(level, args) {',
    '    const text = args.map(function (v) {',
    '      if (v instanceof Error) return v.stack || v.message || String(v);',
    '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
    '      return String(v);',
    '    }).join(" ");',
    '    const tMono = Number((nowMono() - monoOrigin).toFixed(3));',
    '    records.push({ level, text, t: Date.now(), tMono });',
    '    if (text.includes("GODOTCSX_FIRST_FRAME=PASS") && !firstFrameSeen) { firstFrameSeen = true; persistAtFirstFrame = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
    '    if (text.includes("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") && !queueFreeSeen) { queueFreeSeen = true; persistAtQueueFree = { persistSyncCount, persistSyncTotalMs: Number(persistSyncTotalMs.toFixed(3)) }; }',
    '    const isError = level === "error" || level === "wx.onError" || level === "wx.onUnhandledRejection" || /Error|FAIL|Exception|RuntimeError|TypeError|Uncaught/i.test(text);',
    '    const isMilestone = /GODOTCSX_DIAG_HOOK_READY|GODOTCSX_FIRST_FRAME=PASS|GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS|GODOTCSX_STARTUP_TIMELINE=|GODOTCSX_EVENT_INJECTION_PROBE=/.test(text);',
    '    const urgent = flushMode === "urgent-all" ? (/GODOTCSX_|Error|FAIL|Exception/i.test(text) || isError) : (isError || isMilestone);',
    '    scheduleFlush(urgent);',
    '    if (interactiveProbe && firstFrameSeen && queueFreeSeen && !probeStarted) {',
    '      runInteractiveProbe();',
    '    }',
    '  }',
    '  for (const level of ["log", "info", "warn", "error"]) {',
    '    const orig = console[level] ? console[level].bind(console) : function () {};',
    '    console[level] = function (...args) {',
    '      pushEntry(level, args);',
    '      return orig(...args);',
    '    };',
    '  }',
    '  if (typeof wx !== "undefined") {',
    '    if (typeof wx.onError === "function") {',
    '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
    '    }',
    '    if (typeof wx.onUnhandledRejection === "function") {',
    '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
    '    }',
    '  }',
    '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession + " flushMode=" + flushMode + " startupMode=" + startupMode + " interactiveProbe=" + interactiveProbe]);',
    '  persistNow();',
    '})();',
    originalGameJs,
  ];
  return lines.join('\n');
}

const VALID_TARGET_ENVIRONMENTS = [
  'wechat-devtools',
  'android-device',
  'ios-high-perf-on',
  'ios-high-perf-off',
];

const DEFAULT_DEVTOOLS_CANDIDATES = [
  'D:\\soft\\微信开发工具\\微信web开发者工具\\cli.bat',
  'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
  'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat',
  'D:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
  'D:\\Tencent\\微信web开发者工具\\cli.bat',
];

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const sha256File = filePath => sha256(fs.readFileSync(filePath));
const readJson = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));

function isPlaceholderAppId(appId) {
  if (!appId || typeof appId !== 'string') return true;
  const trimmed = appId.trim();
  if (!trimmed) return true;
  return trimmed.toLowerCase() === 'touristappid';
}

function classifyAppId(appId) {
  if (!appId || typeof appId !== 'string' || !appId.trim()) return 'missing';
  const trimmed = appId.trim();
  if (trimmed.toLowerCase() === 'touristappid') return 'placeholder:touristappid';
  if (/^wx[0-9a-f]{16}$/i.test(trimmed)) return 'configured:redacted';
  return 'invalid:redacted';
}

function redactSensitiveText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && typeof secret === 'string' && secret.trim().length >= 4 && secret.trim().toLowerCase() !== 'touristappid') {
      out = out.split(secret.trim()).join('[REDACTED_SECRET]');
    }
  }
  out = out.replace(/\bwx[0-9a-f]{16}\b/gi, '[REDACTED_APPID]');
  out = out.replace(/\bo6z[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_ACCOUNT]');
  out = out.replace(/(WeappFileSystem[\\/])([^\\/]+)([\\/])/gi, '$1[REDACTED_ACCOUNT]$3');
  out = out.replace(/(User Data[\\/])([0-9a-f]{16,})([\\/])/gi, '$1[REDACTED_PROFILE]$3');
  out = out.replace(/(--token|--ticket|--test-ticket|--appid|--ext-appid)(?:=|\s+)(?!Optional\.|miniprogram\b|\[)([^\s"'`]+)/gi, (_, flag, val) => {
    if (val.toLowerCase() === 'touristappid') return `${flag} ${val}`;
    return `${flag} [REDACTED]`;
  });
  out = out.replace(/("appid"\s*:\s*")([^"]+)(")/gi, (_, p1, val, p3) => {
    if (val.toLowerCase() === 'touristappid') return `${p1}${val}${p3}`;
    return `${p1}[REDACTED_APPID]${p3}`;
  });
  out = out.replace(/("(?:token|ticket|access_token|session_key|openid|unionid|nickname|deviceId|serial|imei)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3');
  return out;
}

function parseDevToolsCliError(output) {
  const text = String(output || '');
  const hasErrorBlock = /\[error\]/i.test(text);
  const hasFailCross = /×\s*(?:preparing|Fetching AppID|open|auto|compile|preview)/i.test(text);
  const appIdRejected = /APPID_ERROR|不存在此\s*AppID|invalid\s*appid|code\s*10\b/i.test(text);
  const loginRequired = /need\s*login|未登录|请先登录|"login"\s*:\s*false/i.test(text);
  const servicePortBlocked = /service port|服务端口|HTTP.*disabled|开启服务端口|安全设置/i.test(text);
  const hasError = hasErrorBlock || hasFailCross || appIdRejected || servicePortBlocked;
  let errorCode = null;
  const codeMatch = text.match(/\bcode\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/);
  if (codeMatch) errorCode = codeMatch[1];
  let summary = null;
  const msgMatch = text.match(/message\s*:\s*'([^'\n]+)/);
  if (msgMatch) summary = msgMatch[1].trim();
  else if (hasFailCross) {
    const line = text.split(/\r?\n/).find(l => /×/.test(l));
    summary = line ? line.trim() : null;
  }
  const blocked = appIdRejected || loginRequired || servicePortBlocked;
  return {
    hasError,
    blocked,
    appIdRejected,
    loginRequired,
    servicePortBlocked,
    errorCode,
    summary: summary ? redactSensitiveText(summary) : null,
  };
}

function canonicalizePath(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function isWithinOrSame(baseDir, targetDir) {
  const rel = path.relative(canonicalizePath(baseDir), canonicalizePath(targetDir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function enumeratePackageFiles(packageDir) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(packageDir, full).split(path.sep).join('/');
        if (!EXCLUDED_PACKAGE_FILES.has(rel)) {
          const bytes = fs.readFileSync(full);
          files.push({
            path: rel,
            rawBytes: bytes.length,
            rawMB: bytesToMB(bytes.length, 3),
            sha256: sha256(bytes),
          });
        }
      }
    }
  }
  walk(packageDir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function computePackageFingerprint(packageFiles) {
  const canonical = [...packageFiles]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`)
    .join('\n');
  return sha256(Buffer.from(canonical, 'utf8'));
}

function summarizePackageSizes(packageFiles, budgets = DEFAULT_BUDGETS_MB) {
  const mainPackageBytes = packageFiles
    .filter(item => !item.path.startsWith('subpackage/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const godotSubpackageBytes = packageFiles
    .filter(item => item.path.startsWith('subpackage/godot/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const assetsSubpackageBytes = packageFiles
    .filter(item => item.path.startsWith('subpackage/assets/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const totalPackageBytes = packageFiles.reduce((sum, item) => sum + item.rawBytes, 0);

  const mainPackagePassed = mainPackageBytes <= budgets.mainPackageMB * BYTES_PER_MB;
  const godotSubpackagePassed = godotSubpackageBytes <= budgets.godotSubpackageMB * BYTES_PER_MB;
  const totalPackagePassed = totalPackageBytes <= budgets.totalPackageMB * BYTES_PER_MB;

  return {
    mainPackageBytes,
    mainPackageMB: bytesToMB(mainPackageBytes, 3),
    godotSubpackageBytes,
    godotSubpackageMB: bytesToMB(godotSubpackageBytes, 3),
    assetsSubpackageBytes,
    assetsSubpackageMB: bytesToMB(assetsSubpackageBytes, 3),
    totalPackageBytes,
    totalPackageMB: bytesToMB(totalPackageBytes, 3),
    budgets: {
      maxMainPackageMB: budgets.mainPackageMB,
      maxGodotSubpackageMB: budgets.godotSubpackageMB,
      maxTotalPackageMB: budgets.totalPackageMB,
      mainPackagePassed,
      godotSubpackagePassed,
      totalPackagePassed,
      allPassed: mainPackagePassed && godotSubpackagePassed && totalPackagePassed,
    },
  };
}

function selectPackageFromAcceptance(acceptancePath, caseName = 'baseline-aot-strip', repoRoot = REPO_ROOT) {
  const resolvedAcceptance = path.resolve(repoRoot, acceptancePath);
  assert(fs.existsSync(resolvedAcceptance), `Acceptance file not found: ${resolvedAcceptance}`);
  const acceptance = readJson(resolvedAcceptance);

  // Support STAGE1-009 / STAGE1-010 acceptance formats (deliveredAcceptancePackage).
  if (acceptance.deliveredAcceptancePackage && acceptance.deliveredAcceptancePackage.packageDirectory) {
    const delivered = acceptance.deliveredAcceptancePackage;
    const rawRun = (acceptance.sourceWebBaseline && acceptance.sourceWebBaseline.run) || delivered.buildRunDirectory;
    assert(rawRun, `Acceptance JSON missing run directory (sourceWebBaseline.run or deliveredAcceptancePackage.buildRunDirectory): ${resolvedAcceptance}`);
    const runDir = path.resolve(repoRoot, rawRun);
    const sourcePackageDir = path.resolve(repoRoot, delivered.packageDirectory);
    const webDir = path.join(runDir, 'web');
    assert(fs.existsSync(runDir), `Run directory missing: ${runDir}`);
    assert(fs.existsSync(sourcePackageDir), `Mini-game package directory missing: ${sourcePackageDir}`);
    assert(fs.existsSync(webDir), `Web output directory missing: ${webDir}`);
    return {
      acceptancePath: resolvedAcceptance,
      caseName: (acceptance.sourceWebBaseline && acceptance.sourceWebBaseline.caseName) || caseName,
      caseRecord: {
        name: (acceptance.sourceWebBaseline && acceptance.sourceWebBaseline.caseName) || caseName,
        variant: delivered.variant,
        moduleProfile: delivered.moduleProfile,
        miniGameHost: delivered.miniGameHost,
        status: 'passed',
        run: rawRun,
        miniGamePackage: {
          packageDirectory: delivered.packageDirectory,
          packageFingerprint: delivered.packageFingerprint,
          wasmDecompressedSha256: delivered.hashes && delivered.hashes.wasmDecompressedSha256,
        },
      },
      runDir,
      webDir,
      sourcePackageDir,
      buildManifestPath: path.join(runDir, 'build-manifest.json'),
      templateHashesPath: path.join(runDir, 'template-hashes.json'),
      templateZipJsonPath: path.join(runDir, 'template-zip.json'),
      packageManifestPath: path.join(sourcePackageDir, 'package-manifest.json'),
    };
  }

  assert(Array.isArray(acceptance.cases), `Acceptance JSON missing cases array: ${resolvedAcceptance}`);
  const caseRecord = acceptance.cases.find(item => item.name === caseName);
  assert(caseRecord, `Case '${caseName}' not found in ${resolvedAcceptance}`);
  assert.equal(caseRecord.status, 'passed', `Selected case '${caseName}' is not passed (status=${caseRecord.status})`);
  assert(caseRecord.run, `Selected case '${caseName}' has no run directory`);
  assert(caseRecord.miniGamePackage && caseRecord.miniGamePackage.packageDirectory, `Selected case '${caseName}' has no miniGamePackage.packageDirectory`);

  const runDir = path.resolve(repoRoot, caseRecord.run);
  const sourcePackageDir = path.resolve(repoRoot, caseRecord.miniGamePackage.packageDirectory);
  const webDir = path.join(runDir, 'web');

  assert(fs.existsSync(runDir), `Run directory missing: ${runDir}`);
  assert(fs.existsSync(sourcePackageDir), `Mini-game package directory missing: ${sourcePackageDir}`);
  assert(fs.existsSync(webDir), `Web output directory missing: ${webDir}`);

  return {
    acceptancePath: resolvedAcceptance,
    caseName,
    caseRecord,
    runDir,
    webDir,
    sourcePackageDir,
    buildManifestPath: path.join(runDir, 'build-manifest.json'),
    templateHashesPath: path.join(runDir, 'template-hashes.json'),
    templateZipJsonPath: path.join(runDir, 'template-zip.json'),
    packageManifestPath: path.join(sourcePackageDir, 'package-manifest.json'),
  };
}

function preflightMiniGamePackage({
  sourcePackageDir,
  runDir = null,
  acceptanceCaseRecord = null,
  expectedVariant = 'aot-strip',
  expectedModuleProfile = 'slim-2d',
  budgets = DEFAULT_BUDGETS_MB,
}) {
  const resolvedPkgDir = path.resolve(sourcePackageDir);
  assert(fs.existsSync(resolvedPkgDir) && fs.statSync(resolvedPkgDir).isDirectory(), `Package directory missing: ${resolvedPkgDir}`);

  const packageManifestPath = path.join(resolvedPkgDir, 'package-manifest.json');
  assert(fs.existsSync(packageManifestPath), `Missing package-manifest.json in ${resolvedPkgDir}`);
  const packageManifest = readJson(packageManifestPath);

  const resolvedRunDir = runDir ? path.resolve(runDir) : path.resolve(resolvedPkgDir, '..');
  const buildManifestPath = path.join(resolvedRunDir, 'build-manifest.json');
  const templateHashesPath = path.join(resolvedRunDir, 'template-hashes.json');
  const webDir = path.join(resolvedRunDir, 'web');

  assert(fs.existsSync(buildManifestPath), `Missing build-manifest.json in ${resolvedRunDir}`);
  assert(fs.existsSync(templateHashesPath), `Missing template-hashes.json in ${resolvedRunDir}`);
  assert(fs.existsSync(webDir), `Missing web directory in ${resolvedRunDir}`);

  const buildManifest = readJson(buildManifestPath);
  const templateHashes = readJson(templateHashesPath);

  // 1. Matrix / manifest alignment and variant / moduleProfile checks.
  assert.equal(Boolean(buildManifest.miniGameHost), true, 'build-manifest.json must record miniGameHost=true');
  assert.equal(buildManifest.variant, expectedVariant, `Variant mismatch: build-manifest has '${buildManifest.variant}', expected '${expectedVariant}'`);
  assert.equal(buildManifest.moduleProfile || 'default', expectedModuleProfile, `ModuleProfile mismatch: build-manifest has '${buildManifest.moduleProfile}', expected '${expectedModuleProfile}'`);
  assert.equal(Boolean(buildManifest.hotReloadIncluded), expectedVariant !== 'aot-strip', 'hotReloadIncluded mismatches expected variant');
  assert.equal(packageManifest.variant, expectedVariant, `package-manifest.json variant '${packageManifest.variant}' mismatches expected '${expectedVariant}'`);
  assert.equal(packageManifest.moduleProfile || 'default', expectedModuleProfile, `package-manifest.json moduleProfile mismatches expected '${expectedModuleProfile}'`);
  assert.equal(Boolean(packageManifest.aotStrip), expectedVariant === 'aot-strip', 'package-manifest.json aotStrip flag mismatches expected variant');

  assert(Array.isArray(buildManifest.aotModules), 'build-manifest.json missing aotModules array');
  if (expectedVariant === 'interpreter') {
    assert.equal(buildManifest.aotModules.length, 0, `Expected 0 AOT modules in interpreter build-manifest.json, got ${buildManifest.aotModules.length}`);
  } else if (buildManifest.commercialMode === true) {
    const mainAsm = String(buildManifest.mainAssembly || '').replace(/[^A-Za-z0-9]/g, '_');
    const expectedMainSym = `mono_aot_module_${mainAsm}_info`;
    assert(buildManifest.aotModules.length >= 2, `Expected >= 2 AOT modules for commercial build, got ${buildManifest.aotModules.length}`);
    assert(mainAsm.length > 0 && buildManifest.aotModules.includes(expectedMainSym), `build-manifest.json missing commercial managed AOT module ${expectedMainSym}`);
    assert(buildManifest.aotModules.includes('mono_aot_module_System_Private_CoreLib_info'), 'build-manifest.json missing CoreLib AOT module');
  } else if (expectedModuleProfile === 'slim-2d-v2') {
    assert(
      buildManifest.aotModules.length >= 2 && buildManifest.aotModules.length <= 8,
      `Expected 2..8 AOT modules for slim-2d-v2 in build-manifest.json, got ${buildManifest.aotModules.length}`
    );
    assert(buildManifest.aotModules.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'), 'build-manifest.json missing managed AOT module');
    assert(buildManifest.aotModules.includes('mono_aot_module_System_Private_CoreLib_info'), 'build-manifest.json missing CoreLib AOT module');
  } else {
    assert.equal(buildManifest.aotModules.length, 8, `Expected 8 AOT modules in build-manifest.json, got ${buildManifest.aotModules.length}`);
    assert(buildManifest.aotModules.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'), 'build-manifest.json missing managed AOT module');
  }

  if (acceptanceCaseRecord) {
    assert.equal(acceptanceCaseRecord.variant, expectedVariant, 'Acceptance case variant mismatch');
    assert.equal(acceptanceCaseRecord.moduleProfile || 'default', expectedModuleProfile, 'Acceptance case moduleProfile mismatch');
    assert.equal(path.resolve(REPO_ROOT, acceptanceCaseRecord.run), resolvedRunDir, 'Acceptance case run directory mismatch');
    assert.equal(path.resolve(REPO_ROOT, acceptanceCaseRecord.miniGamePackage.packageDirectory), resolvedPkgDir, 'Acceptance case packageDirectory mismatch');
    if (acceptanceCaseRecord.miniGamePackage.wasmDecompressedSha256) {
      assert.equal(
        acceptanceCaseRecord.miniGamePackage.wasmDecompressedSha256.toLowerCase(),
        packageManifest.wasmDecompressedSha256.toLowerCase(),
        'Acceptance wasmDecompressedSha256 differs from package-manifest.json'
      );
    }
  }

  // 2. Entry points & subpackage declarations.
  const gameJsPath = path.join(resolvedPkgDir, 'game.js');
  const indexJsPath = path.join(resolvedPkgDir, 'index.js');
  const gameJsonPath = path.join(resolvedPkgDir, 'game.json');
  const projectConfigPath = path.join(resolvedPkgDir, 'project.config.json');
  const hostRuntimePath = path.join(resolvedPkgDir, 'code', 'runtime.js');
  const godotRuntimePkgPath = path.join(resolvedPkgDir, 'code', 'godot.runtime.js');
  const godotSubEntryPath = path.join(resolvedPkgDir, 'subpackage', 'godot', 'game.js');
  const assetsSubEntryPath = path.join(resolvedPkgDir, 'subpackage', 'assets', 'game.js');

  for (const requiredFile of [
    gameJsPath,
    indexJsPath,
    gameJsonPath,
    projectConfigPath,
    hostRuntimePath,
    godotRuntimePkgPath,
    godotSubEntryPath,
    assetsSubEntryPath,
  ]) {
    assert(fs.existsSync(requiredFile) && fs.statSync(requiredFile).isFile(), `Missing required mini-game entry/file: ${requiredFile}`);
  }

  const gameJs = fs.readFileSync(gameJsPath, 'utf8');
  assert(gameJs.includes("require('./index.js')") && gameJs.includes('startMiniGame()'), 'game.js does not invoke startMiniGame() from ./index.js');
  const indexJs = fs.readFileSync(indexJsPath, 'utf8');
  assert(indexJs.includes("require('./code/runtime.js')") && indexJs.includes('Stage0MiniGameHost'), 'index.js does not boot Stage0MiniGameHost from ./code/runtime.js');
  const hostRuntimeJs = fs.readFileSync(hostRuntimePath, 'utf8');
  assert(
    hostRuntimeJs.includes('subpackage/godot/godot.wasm.br')
    && (hostRuntimeJs.includes('subpackage/assets/godot.pck.bin.txt') || hostRuntimeJs.includes('subpackage/assets/godot.pck')),
    'code/runtime.js missing expected subpackage WASM/PCK paths'
  );

  const gameJson = readJson(gameJsonPath);
  if (Object.prototype.hasOwnProperty.call(gameJson, 'workers')) {
    const workersDir = typeof gameJson.workers === 'string' ? gameJson.workers.trim() : '';
    assert(workersDir.length > 0, 'game.json must not contain an empty "workers" field (causes WeChat DevTools Error: game.json: ["workers"])');
    assert(fs.existsSync(path.join(resolvedPkgDir, workersDir)), `game.json workers directory does not exist: ${workersDir}`);
  }
  assert(Array.isArray(gameJson.subpackages), 'game.json missing subpackages array');
  const godotSub = gameJson.subpackages.find(s => s && s.name === 'godot');
  const assetsSub = gameJson.subpackages.find(s => s && s.name === 'assets');
  assert(godotSub && godotSub.root === 'subpackage/godot/', 'game.json must declare godot subpackage at subpackage/godot/');
  assert(assetsSub && assetsSub.root === 'subpackage/assets/', 'game.json must declare assets subpackage at subpackage/assets/');

  const projectConfig = readJson(projectConfigPath);
  assert(['minigame', 'game'].includes(projectConfig.compileType), `project.config.json compileType must be 'minigame' or 'game', got '${projectConfig.compileType}'`);
  assert.equal(projectConfig.miniprogramRoot, './', `project.config.json miniprogramRoot must be './', got '${projectConfig.miniprogramRoot}'`);

  // 3. Disk file ownership & exact SHA-256 comparison against package-manifest.json.
  const diskFiles = enumeratePackageFiles(resolvedPkgDir);
  const manifestFiles = [...(packageManifest.packageFiles || [])].sort((a, b) => a.path.localeCompare(b.path));
  assert.equal(diskFiles.length, manifestFiles.length, `Package file count mismatch on disk (${diskFiles.length}) vs package-manifest.json (${manifestFiles.length})`);
  for (let i = 0; i < diskFiles.length; i++) {
    const disk = diskFiles[i];
    const rec = manifestFiles[i];
    assert.equal(disk.path, rec.path, `Package file list mismatch: disk='${disk.path}' vs manifest='${rec.path}'`);
    assert.equal(disk.rawBytes, rec.rawBytes, `Package file byte size changed for ${disk.path}: disk=${disk.rawBytes} manifest=${rec.rawBytes}`);
    assert.equal(disk.sha256.toLowerCase(), rec.sha256.toLowerCase(), `Package file SHA-256 mismatch for ${disk.path}`);
  }

  // 4. Raw & decompressed WASM + runtime JS + template-hashes cross-check.
  const findTemplateHash = name => {
    const matches = templateHashes.filter(entry => path.basename(entry.path) === name);
    assert.equal(matches.length, 1, `Expected one template-hashes.json entry for ${name}`);
    return matches[0].sha256.toLowerCase();
  };
  const templateWasmSha = findTemplateHash('godot.wasm');
  const templateJsSha = findTemplateHash('godot.js');
  const templateRuntimeJsSha = findTemplateHash('godot.runtime.js');

  const webWasmBytes = fs.readFileSync(path.join(webDir, 'godot.wasm'));
  const webWasmBrBytes = fs.readFileSync(path.join(webDir, 'godot.wasm.br'));
  const pkgWasmBrBytes = fs.readFileSync(path.join(resolvedPkgDir, 'subpackage', 'godot', 'godot.wasm.br'));
  const decompressedWasmBytes = zlib.brotliDecompressSync(pkgWasmBrBytes);

  assert.equal(sha256(webWasmBytes), templateWasmSha, 'web/godot.wasm SHA-256 differs from template-hashes.json');
  assert(pkgWasmBrBytes.equals(webWasmBrBytes), 'subpackage/godot/godot.wasm.br differs from web/godot.wasm.br');
  assert(decompressedWasmBytes.equals(webWasmBytes), 'Decompressed subpackage/godot/godot.wasm.br differs from web/godot.wasm');
  assert.equal(sha256(decompressedWasmBytes), templateWasmSha, 'Decompressed godot.wasm.br SHA-256 differs from template-hashes.json');
  assert.equal(packageManifest.wasmDecompressedSha256.toLowerCase(), templateWasmSha, 'package-manifest.json wasmDecompressedSha256 differs from template-hashes.json');

  const webGodotJsBytes = fs.readFileSync(path.join(webDir, 'godot.js'));
  const webRuntimeJsBytes = fs.readFileSync(path.join(webDir, 'godot.runtime.js'));
  assert.equal(sha256(webGodotJsBytes), templateJsSha, 'web/godot.js SHA-256 differs from template-hashes.json');
  assert.equal(sha256(webRuntimeJsBytes), templateRuntimeJsSha, 'web/godot.runtime.js SHA-256 differs from template-hashes.json');
  assert(webGodotJsBytes.subarray(0, webRuntimeJsBytes.length).equals(webRuntimeJsBytes), 'web/godot.runtime.js is not the exact prefix of web/godot.js');

  const pkgRuntimeText = fs.readFileSync(godotRuntimePkgPath, 'utf8');
  assert(pkgRuntimeText.startsWith('globalThis.GodotCSXCreateModule='), 'code/godot.runtime.js missing GodotCSXCreateModule declaration');
  assert(pkgRuntimeText.includes('module.exports = globalThis.GodotCSXCreateModule;'), 'code/godot.runtime.js missing CommonJS export');

  // 5. PCK dual scenes, 4 scripts, C# source & hot-reload exclusion.
  const webPckBytes = fs.readFileSync(path.join(webDir, 'godot.pck'));
  const pkgPckTxtPath = path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
  const pkgPckPath = fs.existsSync(pkgPckTxtPath) ? pkgPckTxtPath : path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck');
  const pkgPckBytes = fs.readFileSync(pkgPckPath);
  assert(pkgPckBytes.equals(webPckBytes), `Packaged PCK (${path.basename(pkgPckPath)}) differs from web/godot.pck`);

  const pckFiles = unpackPck(pkgPckBytes);
  assertPckStripPolicy(pckFiles, expectedVariant, null);
  if (buildManifest.commercialMode === true) {
    const mainAsm = String(buildManifest.mainAssembly || '').trim();
    assert(mainAsm.length > 0, 'Commercial build-manifest.json missing mainAssembly');
    assert(pckFiles.has(`managed/${mainAsm}.dll`), `PCK missing managed/${mainAsm}.dll`);
    assert(pckFiles.has(`managed/${mainAsm}.runtimeconfig.json`), `PCK missing managed/${mainAsm}.runtimeconfig.json`);
    const entrySceneRel = String(buildManifest.entryScene || '').replace(/^res:\/\//, '');
    assert(entrySceneRel.length > 0 && pckFiles.has(entrySceneRel), `PCK missing commercial entry scene: ${entrySceneRel}`);
    const entrySceneText = pckFiles.get(entrySceneRel).toString('utf8');
    assert(!/\[ext_resource[^\n]*\.cs"/.test(entrySceneText), `PCK ${entrySceneRel} still retains .cs ext_resource`);
    assert(entrySceneText.includes('script_path = "res://'), `PCK ${entrySceneRel} missing converted GodotCSXScript script_path binding`);
  } else {
    assert(pckFiles.has('managed/GodotCSX.Stage0.Managed.dll'), 'PCK missing managed/GodotCSX.Stage0.Managed.dll');
    assert(pckFiles.has('managed/GodotCSX.Stage0.Managed.runtimeconfig.json'), 'PCK missing managed runtimeconfig.json');
    assert(pckFiles.has('editor_scene.tscn'), 'PCK missing editor_scene.tscn');
    assert(pckFiles.has('scenes/collectible_item.tscn'), 'PCK missing scenes/collectible_item.tscn');

    const editorSceneText = pckFiles.get('editor_scene.tscn').toString('utf8');
    const subSceneText = pckFiles.get('scenes/collectible_item.tscn').toString('utf8');
    assert(!/\[ext_resource[^\n]*\.cs"/.test(editorSceneText), 'PCK editor_scene.tscn still retains .cs ext_resource');
    assert(!/\[ext_resource[^\n]*\.cs"/.test(subSceneText), 'PCK scenes/collectible_item.tscn still retains .cs ext_resource');

    for (const scriptPath of [
      'res://managed/MyCSharpNode.cs',
      'res://managed/HudPanelNode.cs',
      'res://managed/GameStateNode.cs',
    ]) {
      assert(editorSceneText.includes(`script_path = "${scriptPath}"`), `PCK editor_scene.tscn missing converted script binding for ${scriptPath}`);
    }
    assert(subSceneText.includes('script_path = "res://managed/CollectibleNode.cs"'), 'PCK scenes/collectible_item.tscn missing converted script binding for CollectibleNode.cs');
  }

  // 6. Optional audio asset check (STAGE1-011 self-authored WAV cue or custom local audio file; backward compatible with 008/009/010).
  let audioAsset = {
    present: false,
    path: null,
    sourceKind: 'legacy-absent',
    rawBytes: 0,
    rawMB: 0,
    sha256: null,
  };
  if (packageManifest.audioAsset && packageManifest.audioAsset.present) {
    const relAudio = String(packageManifest.audioAsset.path || '');
    assert(relAudio.length > 0, 'package-manifest.json audioAsset.path must be non-empty when present=true');
    const diskAudioPath = path.join(resolvedPkgDir, ...relAudio.split('/'));
    assert(fs.existsSync(diskAudioPath) && fs.statSync(diskAudioPath).isFile(), `Missing declared audioAsset on disk: ${relAudio}`);
    const audioBytes = fs.readFileSync(diskAudioPath);
    assert.equal(audioBytes.length, packageManifest.audioAsset.rawBytes, `audioAsset byte size mismatch for ${relAudio}`);
    assert.equal(sha256(audioBytes), String(packageManifest.audioAsset.sha256 || '').toLowerCase(), `audioAsset SHA-256 mismatch for ${relAudio}`);
    if (relAudio.toLowerCase().endsWith('.wav')) {
      assert.equal(audioBytes.subarray(0, 4).toString('ascii'), 'RIFF', `audioAsset ${relAudio} is not a valid RIFF WAV file`);
      assert.equal(audioBytes.subarray(8, 12).toString('ascii'), 'WAVE', `audioAsset ${relAudio} is missing WAVE header`);
    }
    audioAsset = {
      present: true,
      path: relAudio,
      sourceKind: packageManifest.audioAsset.sourceKind || 'unknown',
      rawBytes: audioBytes.length,
      rawMB: bytesToMB(audioBytes.length, 3),
      sha256: sha256(audioBytes),
    };
  }

  // 6b. Optional embedded runtime package identity verification (STAGE1-011 R2+).
  const pkgIdentityPath = path.join(resolvedPkgDir, 'code', 'package-identity.js');
  let runtimePayloadFingerprint = null;
  let packageIdentityEmbedded = false;
  if (fs.existsSync(pkgIdentityPath)) {
    const idText = fs.readFileSync(pkgIdentityPath, 'utf8');
    const idMatch = idText.match(/const PACKAGE_IDENTITY = (\{[^\n]+\});/);
    assert(idMatch, 'code/package-identity.js is malformed: missing PACKAGE_IDENTITY JSON payload');
    const embeddedId = JSON.parse(idMatch[1]);
    const expectedPayloadFp = computePackageFingerprint(diskFiles.filter(f => f.path !== 'code/package-identity.js'));
    assert.equal(
      String(embeddedId.runtimePayloadFingerprint || '').toLowerCase(),
      expectedPayloadFp,
      'code/package-identity.js runtimePayloadFingerprint disagrees with on-disk package payload'
    );
    assert.equal(
      String(embeddedId.wasmDecompressedSha256 || '').toLowerCase(),
      sha256(decompressedWasmBytes),
      'code/package-identity.js wasmDecompressedSha256 disagrees with package WASM'
    );
    assert.equal(
      String(embeddedId.pckSha256 || '').toLowerCase(),
      sha256(pkgPckBytes),
      'code/package-identity.js pckSha256 disagrees with package PCK'
    );
    assert.equal(embeddedId.variant, expectedVariant, 'code/package-identity.js variant mismatch');
    assert.equal(embeddedId.moduleProfile || 'default', expectedModuleProfile, 'code/package-identity.js moduleProfile mismatch');
    if (audioAsset.present) {
      assert.equal(
        String(embeddedId.audioAssetSha256 || '').toLowerCase(),
        audioAsset.sha256.toLowerCase(),
        'code/package-identity.js audioAssetSha256 disagrees with package audio asset'
      );
    }
    if (packageManifest.runtimePayloadFingerprint) {
      assert.equal(
        packageManifest.runtimePayloadFingerprint.toLowerCase(),
        expectedPayloadFp,
        'package-manifest.json runtimePayloadFingerprint disagrees with on-disk package payload'
      );
    }
    runtimePayloadFingerprint = expectedPayloadFp;
    packageIdentityEmbedded = true;
  }

  // 7. Budgets (MB).
  const sizeSummary = summarizePackageSizes(diskFiles, budgets);
  assert(sizeSummary.budgets.mainPackagePassed, `Main package ${sizeSummary.mainPackageMB.toFixed(3)} MB exceeds ${budgets.mainPackageMB.toFixed(2)} MB`);
  assert(sizeSummary.budgets.godotSubpackagePassed, `godot subpackage ${sizeSummary.godotSubpackageMB.toFixed(3)} MB exceeds ${budgets.godotSubpackageMB.toFixed(2)} MB`);
  assert(sizeSummary.budgets.totalPackagePassed, `Total package ${sizeSummary.totalPackageMB.toFixed(3)} MB exceeds ${budgets.totalPackageMB.toFixed(2)} MB`);

  const packageFingerprint = computePackageFingerprint(diskFiles);
  const expectedFingerprint = acceptanceCaseRecord?.miniGamePackage?.packageFingerprint;
  if (expectedFingerprint !== undefined) {
    assert.equal(packageFingerprint, expectedFingerprint, 'Package fingerprint differs from the selected acceptance record');
  }

  return {
    status: 'passed',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    checkedAt: new Date().toISOString(),
    sourcePackageDir: resolvedPkgDir,
    runDir: resolvedRunDir,
    variant: expectedVariant,
    moduleProfile: expectedModuleProfile,
    miniGameHost: true,
    packageGeneratedAt: packageManifest.generatedAt || buildManifest.createdAt || null,
    packageFingerprint,
    runtimePayloadFingerprint,
    packageIdentityEmbedded,
    appIdKind: classifyAppId(projectConfig.appid),
    aotModules: buildManifest.aotModules,
    entries: {
      mainEntry: 'game.js',
      subpackages: gameJson.subpackages,
      compileType: projectConfig.compileType,
      miniprogramRoot: projectConfig.miniprogramRoot,
    },
    hashes: {
      wasmRawSha256: templateWasmSha,
      wasmBrSha256: sha256(pkgWasmBrBytes),
      wasmDecompressedSha256: sha256(decompressedWasmBytes),
      pckSha256: sha256(pkgPckBytes),
      webGodotJsSha256: templateJsSha,
      webRuntimeJsSha256: templateRuntimeJsSha,
      packagedRuntimeJsSha256: sha256File(godotRuntimePkgPath),
    },
    pckInspection: {
      entryCount: pckFiles.size,
      containsPatchDll: pckFiles.has('hot-reload/patch.dll'),
      containsCSharpSources: false,
      convertedScenes: ['editor_scene.tscn', 'scenes/collectible_item.tscn'],
      convertedScripts: [
        'res://managed/CollectibleNode.cs',
        'res://managed/GameStateNode.cs',
        'res://managed/HudPanelNode.cs',
        'res://managed/MyCSharpNode.cs',
      ],
    },
    audioAsset,
    wasmRawBytes: webWasmBytes.length,
    wasmRawMB: bytesToMB(webWasmBytes.length, 3),
    wasmBrotliBytes: pkgWasmBrBytes.length,
    wasmBrotliMB: bytesToMB(pkgWasmBrBytes.length, 3),
    pckRawBytes: pkgPckBytes.length,
    pckRawMB: bytesToMB(pkgPckBytes.length, 3),
    ...sizeSummary,
    fileCount: diskFiles.length,
    files: diskFiles,
  };
}

function verifyPreflightAgainstPackage(preflight, { packageDir = null } = {}) {
  assert(preflight && typeof preflight === 'object' && preflight.status === 'passed', 'A passed preflight report is required');
  const candidateDir = packageDir || preflight.sourcePackageDir;
  assert(
    typeof candidateDir === 'string' && candidateDir.trim().length > 0,
    'Preflight report is missing sourcePackageDir; cannot recompute package fingerprint from delivered package'
  );
  const resolvedPkgDir = path.resolve(candidateDir);
  assert(
    fs.existsSync(resolvedPkgDir) && fs.statSync(resolvedPkgDir).isDirectory(),
    `Delivered package directory not found on disk: ${redactSensitiveText(resolvedPkgDir)}`
  );

  const packageManifestPath = path.join(resolvedPkgDir, 'package-manifest.json');
  assert(fs.existsSync(packageManifestPath) && fs.statSync(packageManifestPath).isFile(), `Missing package-manifest.json in ${redactSensitiveText(resolvedPkgDir)}`);
  const packageManifest = readJson(packageManifestPath);
  assert(packageManifest && typeof packageManifest === 'object' && !Array.isArray(packageManifest), 'Malformed package-manifest.json');

  const diskFiles = enumeratePackageFiles(resolvedPkgDir);
  const actualPackageFingerprint = computePackageFingerprint(diskFiles);
  assert(
    typeof preflight.packageFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(preflight.packageFingerprint),
    'Preflight report is missing valid 64-hex packageFingerprint'
  );
  assert.equal(
    actualPackageFingerprint,
    preflight.packageFingerprint.toLowerCase(),
    `Preflight packageFingerprint (${preflight.packageFingerprint}) does not match delivered package on disk (${actualPackageFingerprint})`
  );
  if (packageManifest.packageFingerprint) {
    assert.equal(
      actualPackageFingerprint,
      String(packageManifest.packageFingerprint).toLowerCase(),
      'Delivered package files on disk disagree with package-manifest.json packageFingerprint'
    );
  }
  if (packageManifest.variant && preflight.variant) {
    assert.equal(packageManifest.variant, preflight.variant, `Preflight variant '${preflight.variant}' disagrees with delivered package '${packageManifest.variant}'`);
  }
  if (packageManifest.moduleProfile && preflight.moduleProfile) {
    assert.equal(packageManifest.moduleProfile, preflight.moduleProfile, `Preflight moduleProfile '${preflight.moduleProfile}' disagrees with delivered package '${packageManifest.moduleProfile}'`);
  }

  // Recompute WASM (raw decompressed + Brotli) and PCK hashes from delivered package on disk.
  const pkgWasmBrPath = path.join(resolvedPkgDir, 'subpackage', 'godot', 'godot.wasm.br');
  assert(fs.existsSync(pkgWasmBrPath) && fs.statSync(pkgWasmBrPath).isFile(), 'Delivered package missing subpackage/godot/godot.wasm.br');
  const pkgWasmBrBytes = fs.readFileSync(pkgWasmBrPath);
  const actualWasmBrSha256 = sha256(pkgWasmBrBytes);
  const actualWasmDecompressedSha256 = sha256(zlib.brotliDecompressSync(pkgWasmBrBytes));
  assert(preflight.hashes && typeof preflight.hashes === 'object', 'Preflight report missing hashes object');
  assert.equal(
    actualWasmDecompressedSha256,
    String(preflight.hashes.wasmDecompressedSha256 || '').toLowerCase(),
    'Preflight wasmDecompressedSha256 does not match delivered package godot.wasm.br on disk'
  );
  if (preflight.hashes.wasmBrSha256) {
    assert.equal(
      actualWasmBrSha256,
      String(preflight.hashes.wasmBrSha256).toLowerCase(),
      'Preflight wasmBrSha256 does not match delivered package godot.wasm.br on disk'
    );
  }

  const pkgPckTxtPath = path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
  const pkgPckPath = fs.existsSync(pkgPckTxtPath) ? pkgPckTxtPath : path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck');
  assert(fs.existsSync(pkgPckPath) && fs.statSync(pkgPckPath).isFile(), 'Delivered package missing subpackage/assets PCK');
  const actualPckSha256 = sha256(fs.readFileSync(pkgPckPath));
  assert.equal(
    actualPckSha256,
    String(preflight.hashes.pckSha256 || '').toLowerCase(),
    'Preflight pckSha256 does not match delivered package PCK on disk'
  );

  // STAGE1-011+ packages embed code/package-identity.js and MUST carry a matching runtimePayloadFingerprint in preflight!
  const pkgIdentityPath = path.join(resolvedPkgDir, 'code', 'package-identity.js');
  const isStage1011OrNewer = fs.existsSync(pkgIdentityPath)
    || Boolean(packageManifest.runtimePayloadFingerprint)
    || Boolean(packageManifest.audioAsset && packageManifest.audioAsset.present)
    || fs.existsSync(path.join(resolvedPkgDir, 'code', 'data-patch-runtime.js'));

  let actualRuntimePayloadFingerprint = null;
  if (isStage1011OrNewer) {
    assert(
      fs.existsSync(pkgIdentityPath) && fs.statSync(pkgIdentityPath).isFile(),
      'STAGE1-011+ delivered package is missing code/package-identity.js'
    );
    const idText = fs.readFileSync(pkgIdentityPath, 'utf8');
    const idMatch = idText.match(/const PACKAGE_IDENTITY = (\{[^\n]+\});/);
    assert(idMatch, 'Malformed code/package-identity.js in delivered package');
    const embeddedId = JSON.parse(idMatch[1]);
    actualRuntimePayloadFingerprint = computePackageFingerprint(diskFiles.filter(f => f.path !== 'code/package-identity.js'));
    assert.equal(
      String(embeddedId.runtimePayloadFingerprint || '').toLowerCase(),
      actualRuntimePayloadFingerprint,
      'Delivered package code/package-identity.js runtimePayloadFingerprint disagrees with package files on disk'
    );
    assert.equal(
      String(embeddedId.wasmDecompressedSha256 || '').toLowerCase(),
      actualWasmDecompressedSha256,
      'Delivered package code/package-identity.js wasmDecompressedSha256 disagrees with WASM on disk'
    );
    assert.equal(
      String(embeddedId.pckSha256 || '').toLowerCase(),
      actualPckSha256,
      'Delivered package code/package-identity.js pckSha256 disagrees with PCK on disk'
    );
    assert(
      typeof preflight.runtimePayloadFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(preflight.runtimePayloadFingerprint),
      'STAGE1-011+ preflight is missing required runtimePayloadFingerprint (cannot strip package identity requirement from preflight)'
    );
    assert.equal(
      actualRuntimePayloadFingerprint,
      preflight.runtimePayloadFingerprint.toLowerCase(),
      `Preflight runtimePayloadFingerprint (${preflight.runtimePayloadFingerprint}) disagrees with delivered package on disk (${actualRuntimePayloadFingerprint})`
    );
  } else {
    assert(
      !preflight.runtimePayloadFingerprint,
      'Legacy preflight unexpectedly declares runtimePayloadFingerprint for a package without embedded code/package-identity.js'
    );
  }

  return {
    sourcePackageDir: resolvedPkgDir,
    packageFingerprint: actualPackageFingerprint,
    runtimePayloadFingerprint: actualRuntimePayloadFingerprint,
    wasmBrSha256: actualWasmBrSha256,
    wasmDecompressedSha256: actualWasmDecompressedSha256,
    pckSha256: actualPckSha256,
    isLegacyPackage: !isStage1011OrNewer,
  };
}

function computeProtectedStageDirs({ repoRoot = REPO_ROOT, activeWorkOrder = null } = {}) {
  const stage1Root = path.join(path.resolve(repoRoot), '.generated-checks', 'work-orders', 'stage1');
  const protectedDirs = [
    path.join(stage1Root, 'stage1-007'),
    path.join(stage1Root, 'stage1-008'),
    path.join(stage1Root, 'stage1-009'),
    path.join(stage1Root, 'stage1-010'),
  ];
  const stage1011Dir = path.join(stage1Root, 'stage1-011');
  if (activeWorkOrder === 'stage1-011') {
    if (fs.existsSync(stage1011Dir)) {
      for (const entry of fs.readdirSync(stage1011Dir, { withFileTypes: true })) {
        if (entry.isDirectory() && (/^(?:review|recheck|verification|release)-/i.test(entry.name) || /^implementation-0[123]$/i.test(entry.name))) {
          protectedDirs.push(path.join(stage1011Dir, entry.name));
        }
      }
    }
  } else {
    protectedDirs.push(stage1011Dir);
  }
  const stage1012Dir = path.join(stage1Root, 'stage1-012');
  if (activeWorkOrder === 'stage1-012') {
    if (fs.existsSync(stage1012Dir)) {
      for (const entry of fs.readdirSync(stage1012Dir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(?:review|recheck|verification|release)-/i.test(entry.name)) {
          protectedDirs.push(path.join(stage1012Dir, entry.name));
        }
      }
    }
  } else if (activeWorkOrder !== 'stage1-011') {
    protectedDirs.push(stage1012Dir);
  }
  const stage1013Dir = path.join(stage1Root, 'stage1-013');
  if (fs.existsSync(stage1013Dir)) {
    for (const entry of fs.readdirSync(stage1013Dir, { withFileTypes: true })) {
      if (
        entry.isDirectory()
        && (
          /^(?:review|recheck|verification|release|android-device)-/i.test(entry.name)
          || /^formal-qr(?:-\d+)?$/i.test(entry.name)
          || /^device-tools$/i.test(entry.name)
          || /^implementation-0[1-5]$/i.test(entry.name)
          || /^rerun-(?:0[1-9]|1[0-7])$/i.test(entry.name)
        )
      ) {
        protectedDirs.push(path.join(stage1013Dir, entry.name));
      }
    }
  }
  if (activeWorkOrder === 'stage1-015') {
    protectedDirs.push(stage1013Dir);
    protectedDirs.push(path.join(stage1Root, 'stage1-014'));
  }
  const stage1015Dir = path.join(stage1Root, 'stage1-015');
  if (fs.existsSync(stage1015Dir)) {
    for (const entry of fs.readdirSync(stage1015Dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(stage1015Dir, entry.name);
      if (/^(?:review|recheck|verification|release)-/i.test(entry.name) || fs.existsSync(path.join(full, 'acceptance.json'))) {
        protectedDirs.push(full);
      }
    }
  }
  return protectedDirs;
}

function copyDirectoryRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
    }
  }
}

function resolveRequestedAppId({ explicitAppId = null, envAppId = null, appIdConfigPath = null } = {}) {
  const cleanExplicit = typeof explicitAppId === 'string' ? explicitAppId.trim() : '';
  if (cleanExplicit) {
    return {
      appId: cleanExplicit,
      source: 'cli-arg',
      appIdKind: classifyAppId(cleanExplicit),
      configPath: null,
    };
  }
  const cleanEnv = typeof envAppId === 'string' ? envAppId.trim() : '';
  if (cleanEnv) {
    return {
      appId: cleanEnv,
      source: 'env:GODOTCSX_WECHAT_APP_ID',
      appIdKind: classifyAppId(cleanEnv),
      configPath: null,
    };
  }
  const cleanCfg = typeof appIdConfigPath === 'string' ? appIdConfigPath.trim() : '';
  if (cleanCfg) {
    let resolved = path.resolve(cleanCfg);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      resolved = path.join(resolved, 'project.config.json');
    }
    const baseName = path.basename(resolved).toLowerCase();
    if (baseName === 'project.private.config.json' || baseName.includes('private')) {
      throw new Error(`Refusing to read private WeChat configuration file: ${baseName}. Only public project.config.json is permitted.`);
    }
    if (baseName !== 'project.config.json') {
      throw new Error(`Reference AppID config must be a public project.config.json file, got: ${baseName}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Reference project.config.json not found: ${resolved}`);
    }
    let parsed;
    try {
      parsed = readJson(resolved);
    } catch (error) {
      throw new Error(`Failed to parse reference project.config.json: ${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Reference project.config.json must contain a JSON object.');
    }
    const candidate = typeof parsed.appid === 'string' ? parsed.appid.trim() : '';
    if (!candidate) {
      throw new Error('Reference project.config.json does not contain a non-empty appid string.');
    }
    if (isPlaceholderAppId(candidate)) {
      throw new Error('Reference project.config.json only contains placeholder touristappid.');
    }
    if (!/^wx[0-9a-f]{16}$/i.test(candidate)) {
      throw new Error('Reference project.config.json appid does not match valid WeChat AppID format.');
    }
    // Extract ONLY appid; never copy setting, libVersion, or other fields from reference config.
    return {
      appId: candidate,
      source: 'reference-project-config',
      appIdKind: 'configured:redacted',
      configPath: resolved,
    };
  }
  return {
    appId: null,
    source: 'none',
    appIdKind: 'placeholder:touristappid',
    configPath: null,
  };
}

function stageIsolatedDevToolsProject({
  preflight,
  stagedDir,
  requestedAppId = null,
  appIdSource = 'none',
  alignCompileType = true,
  disableUrlCheck = false,
  protectedDirs = null,
  activeWorkOrder = null,
  budgets = DEFAULT_BUDGETS_MB,
}) {
  assert(preflight && preflight.status === 'passed', 'Preflight must pass before staging an isolated DevTools copy');
  const resolvedSource = path.resolve(preflight.sourcePackageDir);
  const resolvedStaged = path.resolve(stagedDir);

  assert(!isWithinOrSame(resolvedSource, resolvedStaged), 'Isolated staged directory must not equal or be inside the source package directory');
  assert(!isWithinOrSame(resolvedStaged, resolvedSource), 'Source package directory must not be inside the staged directory');

  // P2 #4: Determine protected directories from explicit run-start snapshot (or env snapshot captured at run start),
  // so a brand-new output directory created during the current run is never falsely intercepted mid-run!
  let protectedStageDirs;
  if (Array.isArray(protectedDirs)) {
    protectedStageDirs = protectedDirs.map(d => path.resolve(d));
  } else if (process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT) {
    const parsedSnap = JSON.parse(process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT);
    assert(Array.isArray(parsedSnap), 'GODOTCSX_PROTECTED_DIRS_SNAPSHOT must be a JSON array');
    protectedStageDirs = parsedSnap.map(d => path.resolve(d));
  } else {
    protectedStageDirs = computeProtectedStageDirs({ repoRoot: REPO_ROOT, activeWorkOrder });
  }
  // Always unconditionally protect frozen historical work orders stage1-007..010 (and stage1-011 unless activeWorkOrder === 'stage1-011').
  const stage1Root = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1');
  for (const frozen of ['stage1-007', 'stage1-008', 'stage1-009', 'stage1-010']) {
    const p = path.join(stage1Root, frozen);
    if (!protectedStageDirs.some(existing => isWithinOrSame(existing, p))) protectedStageDirs.push(p);
  }
  if (activeWorkOrder !== 'stage1-011' && process.env.GODOTCSX_ACTIVE_WORK_ORDER !== 'stage1-011') {
    const p011 = path.join(stage1Root, 'stage1-011');
    if (!protectedStageDirs.some(existing => isWithinOrSame(existing, p011))) protectedStageDirs.push(p011);
  }
  for (const protectedDir of protectedStageDirs) {
    assert(!isWithinOrSame(protectedDir, resolvedStaged), `Refusing to stage inside read-only archived directory: ${protectedDir}`);
  }

  const allowedRoot = isWithinOrSame(REPO_ROOT, resolvedStaged) || isWithinOrSame(os.tmpdir(), resolvedStaged);
  assert(allowedRoot, 'Staged directory must be inside repository or system temp directory');

  // P0 safety: NEVER recursively delete or overwrite an existing caller directory or non-empty target!
  if (fs.existsSync(resolvedStaged)) {
    const existingStat = fs.statSync(resolvedStaged);
    assert(existingStat.isDirectory(), `Refusing to stage over existing non-directory path: ${resolvedStaged}`);
    const existingEntries = fs.readdirSync(resolvedStaged);
    assert.equal(
      existingEntries.length,
      0,
      `Refusing to stage into non-empty directory '${resolvedStaged}' (${existingEntries.length} existing entries). Provide a fresh empty target or unique subdirectory.`
    );
  }
  copyDirectoryRecursive(resolvedSource, resolvedStaged);

  const sourceConfigPath = path.join(resolvedSource, 'project.config.json');
  const stagedConfigPath = path.join(resolvedStaged, 'project.config.json');
  const sourceConfigRaw = fs.readFileSync(sourceConfigPath, 'utf8');
  const sourceConfig = JSON.parse(sourceConfigRaw);
  const stagedConfig = JSON.parse(sourceConfigRaw);

  const allowedConfigDiffs = [];
  const changedFields = [];
  const trimmedAppId = typeof requestedAppId === 'string' ? requestedAppId.trim() : '';
  const appIdInjected = Boolean(trimmedAppId) && trimmedAppId !== sourceConfig.appid;
  const compileTypeAligned = Boolean(alignCompileType) && stagedConfig.compileType !== 'game';
  const originalUrlCheck = sourceConfig.setting ? sourceConfig.setting.urlCheck : undefined;
  const urlCheckTemporarilyDisabled = Boolean(disableUrlCheck) && originalUrlCheck !== false;

  if (appIdInjected) {
    stagedConfig.appid = trimmedAppId;
    changedFields.push({
      field: 'appid',
      before: classifyAppId(sourceConfig.appid),
      after: classifyAppId(trimmedAppId),
      source: appIdSource,
    });
  }
  if (urlCheckTemporarilyDisabled) {
    stagedConfig.setting = { ...(stagedConfig.setting || {}), urlCheck: false };
    changedFields.push({
      field: 'setting.urlCheck',
      before: originalUrlCheck,
      after: false,
      reason: 'Temporarily disabled domain check in isolated copy ONLY for local loopback verification; restored on close/error/timeout',
    });
  }
  if (compileTypeAligned) {
    changedFields.push({
      field: 'compileType',
      before: sourceConfig.compileType,
      after: 'game',
    });
    stagedConfig.compileType = 'game';
  }

  const configModified = appIdInjected || urlCheckTemporarilyDisabled || compileTypeAligned;
  if (configModified) {
    fs.writeFileSync(stagedConfigPath, `${JSON.stringify(stagedConfig, null, 2)}\n`, 'utf8');
    allowedConfigDiffs.push({
      path: 'project.config.json',
      reason: [
        appIdInjected ? `Isolated copy AppID injection (${appIdSource})` : null,
        urlCheckTemporarilyDisabled ? 'Temporary isolated-copy setting.urlCheck=false for local loopback server (restored after run)' : null,
        compileTypeAligned ? 'Aligned WeChat MiniGame compileType to canonical "game" without altering libVersion or SDK settings' : null,
      ].filter(Boolean).join('; '),
      previousAppIdKind: classifyAppId(sourceConfig.appid),
      newAppIdKind: classifyAppId(stagedConfig.appid),
      libVersionPreserved: stagedConfig.libVersion,
      changedFields,
      sizeDeltaBytes: fs.statSync(stagedConfigPath).size - fs.statSync(sourceConfigPath).size,
      sizeDeltaMB: bytesToMB(Math.abs(fs.statSync(stagedConfigPath).size - fs.statSync(sourceConfigPath).size), 3),
    });
  }

  // Re-verify all staged files: every file except allowed config diff must match source byte-for-byte.
  const stagedFiles = enumeratePackageFiles(resolvedStaged);
  const sourceFilesMap = new Map(preflight.files.map(item => [item.path, item]));
  assert.equal(stagedFiles.length, preflight.files.length, 'Staged file count differs from preflight source');
  for (const sf of stagedFiles) {
    const srcFile = sourceFilesMap.get(sf.path);
    assert(srcFile, `Unexpected extra file in staged directory: ${sf.path}`);
    if (sf.path === 'project.config.json' && configModified) {
      continue;
    }
    assert.equal(sf.sha256, srcFile.sha256, `Staged file ${sf.path} differs from source archive`);
  }

  // Re-measure budgets on staged copy.
  const stagedSizes = summarizePackageSizes(stagedFiles, budgets);
  assert(stagedSizes.budgets.allPassed, 'Staged copy exceeded WeChat mini-game package budgets');

  // Re-verify source archive fingerprint was NOT mutated!
  const postSourceFingerprint = computePackageFingerprint(enumeratePackageFiles(resolvedSource));
  assert.equal(postSourceFingerprint, preflight.packageFingerprint, 'Source archived package changed during staging!');

  return {
    status: 'passed',
    stagedAt: new Date().toISOString(),
    sourcePackageDir: resolvedSource,
    stagedDir: resolvedStaged,
    sourceUntouched: true,
    sourcePackageFingerprint: preflight.packageFingerprint,
    stagedPackageFingerprint: computePackageFingerprint(stagedFiles),
    appIdInjected,
    appIdSource: appIdInjected ? appIdSource : 'none',
    appIdKind: classifyAppId(stagedConfig.appid),
    isPlaceholderAppId: isPlaceholderAppId(stagedConfig.appid),
    urlCheckTemporarilyDisabled,
    originalUrlCheck: originalUrlCheck === undefined ? true : Boolean(originalUrlCheck),
    compileType: stagedConfig.compileType,
    libVersion: stagedConfig.libVersion,
    allowedConfigDiffs,
    ...stagedSizes,
  };
}

function auditStagedProjectAfterIdeOpen({
  preflight,
  staging,
  budgets = DEFAULT_BUDGETS_MB,
}) {
  assert(preflight && staging, 'preflight and staging records are required');
  const resolvedSource = path.resolve(preflight.sourcePackageDir);
  const resolvedStaged = path.resolve(staging.stagedDir);

  // Check source archive remains 100% untouched.
  const sourceFingerprintNow = computePackageFingerprint(enumeratePackageFiles(resolvedSource));
  assert.equal(sourceFingerprintNow, preflight.packageFingerprint, 'Read-only archived source package changed after IDE open!');

  const stagedFiles = enumeratePackageFiles(resolvedStaged);
  const sourceFilesMap = new Map(preflight.files.map(item => [item.path, item]));
  const stagedFilesMap = new Map(stagedFiles.map(item => [item.path, item]));
  const ideConfigDiffs = [];

  // Verify the FULL file set: neither missing required files nor unexpected extra files are permitted!
  for (const expectedFile of preflight.files) {
    assert(
      stagedFilesMap.has(expectedFile.path),
      `Missing required package file in staged project after IDE open: ${expectedFile.path}`
    );
  }
  assert.equal(
    stagedFiles.length,
    preflight.files.length,
    `Staged package file count (${stagedFiles.length}) differs from preflight source (${preflight.files.length})`
  );

  // Determine exact expected project.config.json mutations from this run's allowedConfigDiffs.
  const expectedConfigFields = new Set();
  const allowedDiffEntries = Array.isArray(staging.allowedConfigDiffs) ? staging.allowedConfigDiffs : [];
  for (const diffEntry of allowedDiffEntries) {
    if (diffEntry && diffEntry.path === 'project.config.json' && Array.isArray(diffEntry.changedFields)) {
      for (const f of diffEntry.changedFields) {
        if (f && f.field) expectedConfigFields.add(f.field);
      }
    }
  }
  if (staging.appIdInjected) expectedConfigFields.add('appid');

  for (const sf of stagedFiles) {
    const srcFile = sourceFilesMap.get(sf.path);
    assert(srcFile, `Unexpected non-config file created inside staged package: ${sf.path}`);
    if (sf.sha256 !== srcFile.sha256) {
      assert.equal(sf.path, 'project.config.json', `Unexpected mutation of non-config package file after IDE open: ${sf.path}`);
      let beforeObj;
      let afterObj;
      try {
        beforeObj = readJson(path.join(resolvedSource, sf.path));
      } catch (err) {
        assert.fail(`Failed to parse source project.config.json during post-open audit: ${err.message}`);
      }
      try {
        afterObj = readJson(path.join(resolvedStaged, sf.path));
      } catch (err) {
        assert.fail(`Failed to parse staged project.config.json after IDE open: ${err.message}`);
      }
      assert(afterObj && typeof afterObj === 'object' && !Array.isArray(afterObj), 'Staged project.config.json must be a JSON object');

      const changedFields = [];
      for (const key of new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])) {
        if (JSON.stringify(beforeObj[key]) !== JSON.stringify(afterObj[key])) {
          if (key === 'appid') {
            assert(
              expectedConfigFields.has('appid'),
              'Unexpected project.config.json appid change after IDE open (not in allowedConfigDiffs)'
            );
            changedFields.push({ field: 'appid', before: classifyAppId(beforeObj[key]), after: classifyAppId(afterObj[key]) });
          } else if (key === 'compileType') {
            assert(
              expectedConfigFields.has('compileType') && afterObj.compileType === 'game',
              `Unexpected project.config.json compileType change after IDE open: ${beforeObj[key]} -> ${afterObj[key]}`
            );
            changedFields.push({ field: 'compileType', before: beforeObj[key], after: afterObj[key] });
          } else if (key === 'setting') {
            assert(
              expectedConfigFields.has('setting.urlCheck') || expectedConfigFields.has('appid'),
              'Unexpected project.config.json setting mutation after IDE open'
            );
            const beforeSetting = (beforeObj.setting && typeof beforeObj.setting === 'object') ? beforeObj.setting : {};
            const afterSetting = (afterObj.setting && typeof afterObj.setting === 'object') ? afterObj.setting : {};
            for (const sk of new Set([...Object.keys(beforeSetting), ...Object.keys(afterSetting)])) {
              if (JSON.stringify(beforeSetting[sk]) !== JSON.stringify(afterSetting[sk])) {
                assert(
                  sk === 'urlCheck' && afterSetting.urlCheck === false && expectedConfigFields.has('setting.urlCheck'),
                  `Unexpected project.config.json setting.${sk} mutation after IDE open: ${JSON.stringify(beforeSetting[sk])} -> ${JSON.stringify(afterSetting[sk])}`
                );
              }
            }
            changedFields.push({ field: 'setting.urlCheck', before: beforeSetting.urlCheck, after: afterSetting.urlCheck });
          } else {
            assert.fail(
              `Unexpected project.config.json field mutation after IDE open: '${key}' changed from ${JSON.stringify(beforeObj[key])} to ${JSON.stringify(afterObj[key])}`
            );
          }
        }
      }
      ideConfigDiffs.push({
        path: sf.path,
        previousBytes: srcFile.rawBytes,
        previousMB: bytesToMB(srcFile.rawBytes, 3),
        currentBytes: sf.rawBytes,
        currentMB: bytesToMB(sf.rawBytes, 3),
        sizeDeltaBytes: sf.rawBytes - srcFile.rawBytes,
        sizeDeltaMB: bytesToMB(Math.abs(sf.rawBytes - srcFile.rawBytes), 3),
        sha256Changed: true,
        changedFields,
      });
    }
  }

  const ideGeneratedFiles = [];
  const privateCfg = path.join(resolvedStaged, 'project.private.config.json');
  if (fs.existsSync(privateCfg)) {
    const size = fs.statSync(privateCfg).size;
    ideGeneratedFiles.push({ path: 'project.private.config.json', rawBytes: size, rawMB: bytesToMB(size, 3) });
  }

  const remeasured = summarizePackageSizes(stagedFiles, budgets);
  assert(remeasured.budgets.allPassed, 'Staged copy exceeded package budgets after IDE open');

  return {
    auditedAt: new Date().toISOString(),
    sourceUntouched: true,
    ideConfigDiffs,
    ideGeneratedFiles,
    stagedPackageFingerprintAfterOpen: computePackageFingerprint(stagedFiles),
    ...remeasured,
  };
}

function detectWeChatDevTools(explicitPath = null) {
  const candidates = [];
  if (explicitPath) {
    candidates.push(path.resolve(explicitPath));
  } else {
    if (process.env.WECHAT_DEVTOOLS_CLI) candidates.push(path.resolve(process.env.WECHAT_DEVTOOLS_CLI));
    candidates.push(...DEFAULT_DEVTOOLS_CANDIDATES);
  }

  let cliPath = null;
  let exePath = null;
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) {
      const c = path.join(candidate, 'cli.bat');
      const e = path.join(candidate, '微信开发者工具.exe');
      if (fs.existsSync(c)) cliPath = c;
      if (fs.existsSync(e)) exePath = e;
      if (cliPath || exePath) break;
    } else if (stat.isFile()) {
      const lower = path.basename(candidate).toLowerCase();
      const dir = path.dirname(candidate);
      if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
        cliPath = candidate;
        const e = path.join(dir, '微信开发者工具.exe');
        if (fs.existsSync(e)) exePath = e;
      } else {
        exePath = candidate;
        const c = path.join(dir, 'cli.bat');
        if (fs.existsSync(c)) cliPath = c;
      }
      break;
    }
  }

  let version = null;
  let nwVersion = null;
  if (cliPath || exePath) {
    const baseDir = path.dirname(cliPath || exePath);
    const verFile = path.join(baseDir, 'version');
    if (fs.existsSync(verFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(verFile, 'utf8'));
        nwVersion = parsed.latestNw || null;
      } catch {}
    }
    const pkgFile = path.join(baseDir, 'package.json');
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        if (parsed.version) version = parsed.version;
      } catch {}
    }
    if (!version && exePath && process.platform === 'win32') {
      const probe = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.ProductVersion`,
      ], { encoding: 'utf8', timeout: 8000 });
      if (probe.status === 0 && probe.stdout.trim()) {
        version = probe.stdout.trim();
      }
    }
  }

  return {
    installed: Boolean(cliPath || exePath),
    cliAvailable: Boolean(cliPath),
    cliPath,
    exePath,
    version,
    nwVersion,
  };
}

const { captureConsoleCodePage, restoreConsoleCodePage } = require('../web/runner-hygiene-lib.cjs');

function runDevToolsCli(cliPath, args, { timeoutMs = 45000, secrets = [] } = {}) {
  assert(cliPath && fs.existsSync(cliPath), `WeChat DevTools CLI not found: ${cliPath}`);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const cpBefore = captureConsoleCodePage();
  let result;
  let cpAfterCli = null;
  let cpRestore = null;
  try {
    result = spawnSync('cmd.exe', ['/d', '/s', '/c', cliPath, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    cpAfterCli = captureConsoleCodePage();
    cpRestore = restoreConsoleCodePage(cpBefore);
  }
  const durationMs = Date.now() - t0;
  const rawCombined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const redactedOutput = redactSensitiveText(rawCombined, secrets);
  const portMatch = redactedOutput.match(/http:\/\/127\.0\.0\.1:(\d+)/);
  const parsedError = parseDevToolsCliError(redactedOutput);
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    command: redactSensitiveText(`cli.bat ${args.join(' ')}`, secrets),
    exitCode: result.status,
    signal: result.signal || null,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    errorMessage: result.error ? redactSensitiveText(result.error.message, secrets) : null,
    servicePort: portMatch ? Number(portMatch[1]) : null,
    servicePortBlocked: parsedError.servicePortBlocked,
    cliError: parsedError,
    consoleCodePageState: {
      before: cpBefore,
      afterCli: cpAfterCli,
      restore: cpRestore,
    },
    output: redactedOutput,
  };
}

function isTcpPortListening(port, host = '127.0.0.1', timeoutMs = 400) {
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = new net.Socket();
    let settled = false;
    const finish = listening => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

async function waitForTcpPortClosed(port, { host = '127.0.0.1', timeoutMs = 15000, pollIntervalMs = 250 } = {}) {
  if (!Number.isInteger(port) || port <= 0) {
    return { port: null, closed: true, elapsedMs: 0 };
  }
  const t0 = Date.now();
  const deadline = t0 + Math.max(250, timeoutMs);
  while (Date.now() < deadline) {
    const open = await isTcpPortListening(port, host, 350);
    if (!open) {
      return { port, closed: true, elapsedMs: Date.now() - t0 };
    }
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  const stillOpen = await isTcpPortListening(port, host, 350);
  return { port, closed: !stillOpen, elapsedMs: Date.now() - t0 };
}

async function closeDevToolsProjectAndWaitIdle({
  cliPath,
  stagedDir,
  autoPort = null,
  settleMs = 3500,
  portWaitTimeoutMs = 15000,
  secrets = [],
} = {}) {
  const t0 = Date.now();
  let closeProbe = null;
  if (cliPath && fs.existsSync(cliPath) && stagedDir) {
    try {
      closeProbe = runDevToolsCli(cliPath, ['close', '--project', stagedDir], { timeoutMs: 20000, secrets });
    } catch (err) {
      closeProbe = {
        exitCode: null,
        timedOut: false,
        errorMessage: redactSensitiveText(err && err.message ? err.message : String(err), secrets),
        output: '',
        cliError: { hasError: true, summary: err && err.message ? err.message : String(err) },
      };
    }
  }
  const numericPort = autoPort !== null && autoPort !== undefined ? Number(autoPort) : null;
  const portResult = Number.isInteger(numericPort) && numericPort > 0
    ? await waitForTcpPortClosed(numericPort, { timeoutMs: portWaitTimeoutMs, pollIntervalMs: 250 })
    : { port: null, closed: true, elapsedMs: 0 };

  const effectiveSettleMs = Math.max(0, Number(settleMs) || 0);
  if (effectiveSettleMs > 0) {
    await new Promise(r => setTimeout(r, effectiveSettleMs));
  }

  let serviceResponsiveAfterClose = null;
  let idleCheckDurationMs = 0;
  if (cliPath && fs.existsSync(cliPath)) {
    const tIdle = Date.now();
    try {
      const probe = runDevToolsCli(cliPath, ['islogin'], { timeoutMs: 15000, secrets });
      idleCheckDurationMs = Date.now() - tIdle;
      serviceResponsiveAfterClose = probe.exitCode === 0 && !probe.timedOut;
    } catch {
      idleCheckDurationMs = Date.now() - tIdle;
      serviceResponsiveAfterClose = false;
    }
  }

  return {
    closeProbe,
    autoPort: numericPort,
    portClosed: Boolean(portResult.closed),
    portClosedAfterMs: portResult.elapsedMs,
    settleMs: effectiveSettleMs,
    serviceResponsiveAfterClose,
    idleCheckDurationMs,
    totalIdleWaitMs: Date.now() - t0,
  };
}

function sleepSync(ms) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {}
  }
}

function closeDevToolsProjectAndWaitIdleSync({
  cliPath,
  stagedDir,
  autoPort = null,
  settleMs = 3500,
  portWaitTimeoutMs = 15000,
  secrets = [],
} = {}) {
  const t0 = Date.now();
  let closeProbe = null;
  if (cliPath && fs.existsSync(cliPath) && stagedDir) {
    try {
      closeProbe = runDevToolsCli(cliPath, ['close', '--project', stagedDir], { timeoutMs: 20000, secrets });
    } catch (err) {
      closeProbe = {
        exitCode: null,
        timedOut: false,
        errorMessage: redactSensitiveText(err && err.message ? err.message : String(err), secrets),
        output: '',
        cliError: { hasError: true, summary: err && err.message ? err.message : String(err) },
      };
    }
  }
  const numericPort = autoPort !== null && autoPort !== undefined ? Number(autoPort) : null;
  let portClosed = true;
  let portClosedAfterMs = 0;
  if (Number.isInteger(numericPort) && numericPort > 0) {
    const waitProc = spawnSync(
      process.execPath,
      [
        '-e',
        'const { waitForTcpPortClosed } = require(process.argv[1]); waitForTcpPortClosed(Number(process.argv[2]), { timeoutMs: Number(process.argv[3]), pollIntervalMs: 250 }).then(r => console.log(JSON.stringify(r)));',
        __filename,
        String(numericPort),
        String(portWaitTimeoutMs),
      ],
      { encoding: 'utf8', timeout: portWaitTimeoutMs + 5000, windowsHide: true }
    );
    if (waitProc.status === 0 && waitProc.stdout) {
      try {
        const parsed = JSON.parse(waitProc.stdout.trim());
        portClosed = Boolean(parsed.closed);
        portClosedAfterMs = Number(parsed.elapsedMs || 0);
      } catch {}
    }
  }
  const effectiveSettleMs = Math.max(0, Number(settleMs) || 0);
  if (effectiveSettleMs > 0) {
    sleepSync(effectiveSettleMs);
  }
  let serviceResponsiveAfterClose = null;
  let idleCheckDurationMs = 0;
  if (cliPath && fs.existsSync(cliPath)) {
    const tIdle = Date.now();
    try {
      const probe = runDevToolsCli(cliPath, ['islogin'], { timeoutMs: 15000, secrets });
      idleCheckDurationMs = Date.now() - tIdle;
      serviceResponsiveAfterClose = probe.exitCode === 0 && !probe.timedOut;
    } catch {
      idleCheckDurationMs = Date.now() - tIdle;
      serviceResponsiveAfterClose = false;
    }
  }
  return {
    closeProbe,
    autoPort: numericPort,
    portClosed,
    portClosedAfterMs,
    settleMs: effectiveSettleMs,
    serviceResponsiveAfterClose,
    idleCheckDurationMs,
    totalIdleWaitMs: Date.now() - t0,
  };
}

function classifyDevToolsCaptureOutcome(captureRecord, { verifyError = null } = {}) {
  if (!captureRecord || typeof captureRecord !== 'object') {
    return {
      outcome: 'failed',
      failureCategory: 'verification_failure',
      retryable: false,
      reason: 'missing_capture_record',
    };
  }
  const hasCliErr = Boolean(captureRecord.cliAutoError && captureRecord.cliAutoError.hasError);
  const cliTimedOut = Boolean(captureRecord.cliAutoTimedOut);
  const hasFatal = captureRecord.completionStatus === 'failed_fatal'
    || (Array.isArray(captureRecord.fatalEvents) && captureRecord.fatalEvents.length > 0)
    || Number(captureRecord.fatalCount) > 0;

  if (hasFatal) {
    return {
      outcome: 'failed',
      failureCategory: 'verification_failure',
      retryable: false,
      reason: 'runtime_fatal_error',
    };
  }
  if (hasCliErr && !cliTimedOut) {
    return {
      outcome: 'failed',
      failureCategory: 'verification_failure',
      retryable: false,
      reason: `cli_error:${captureRecord.cliAutoError.errorCode || 'rejected'}`,
    };
  }
  if (captureRecord.completionStatus === 'timed_out' || captureRecord.timedOut === true || cliTimedOut) {
    return {
      outcome: 'failed',
      failureCategory: 'environment_timeout',
      retryable: true,
      reason: cliTimedOut
        ? 'cli_auto_timed_out'
        : (captureRecord.diagnosticFileFound
          ? 'simulator_boot_timed_out_after_partial_logs'
          : 'simulator_never_produced_diagnostic_file'),
    };
  }
  if (captureRecord.completionStatus === 'complete') {
    if (verifyError) {
      return {
        outcome: 'failed',
        failureCategory: 'verification_failure',
        retryable: false,
        reason: `verification_assertion:${String(verifyError.message || verifyError).split(/\r?\n/)[0].slice(0, 160)}`,
      };
    }
    return {
      outcome: 'passed',
      failureCategory: null,
      retryable: false,
      reason: 'complete',
    };
  }
  if (!captureRecord.diagnosticFileFound && Number(captureRecord.recordCount || 0) === 0 && !verifyError) {
    return {
      outcome: 'failed',
      failureCategory: 'environment_timeout',
      retryable: true,
      reason: 'simulator_empty_output',
    };
  }
  return {
    outcome: 'failed',
    failureCategory: 'verification_failure',
    retryable: false,
    reason: verifyError
      ? `verification_assertion:${String(verifyError.message || verifyError).split(/\r?\n/)[0].slice(0, 160)}`
      : `incomplete_capture:${captureRecord.completionStatus || 'unknown'}`,
  };
}

async function runWithSingleEnvironmentTimeoutRetry(fn, {
  label = 'devtools-session',
  maxRetries = 1,
  retryDelayMs = 4000,
  sleepFn = null,
  onLog = null,
} = {}) {
  const effectiveMaxRetries = Math.min(1, Math.max(0, Number(maxRetries) || 0));
  const sleep = typeof sleepFn === 'function' ? sleepFn : (ms => new Promise(r => setTimeout(r, ms)));
  const emit = typeof onLog === 'function' ? onLog : (() => {});
  const attempts = [];

  for (let attempt = 1; attempt <= 1 + effectiveMaxRetries; attempt++) {
    const t0 = Date.now();
    try {
      const result = await fn({ attempt, maxAttempts: 1 + effectiveMaxRetries });
      const durationMs = Date.now() - t0;
      const cls = result && result.classification
        ? result.classification
        : { outcome: 'passed', failureCategory: null, retryable: false, reason: 'complete' };
      if (cls.outcome === 'passed') {
        attempts.push({ attempt, status: 'passed', durationMs, failureCategory: null, reason: cls.reason });
        emit(`[DEVTOOLS_SESSION] label=${label} attempt=${attempt}/${1 + effectiveMaxRetries} status=passed duration_ms=${durationMs}`);
        return {
          ok: true,
          label,
          attempts,
          retried: attempt > 1,
          retryCount: attempt - 1,
          retryReason: attempt > 1 ? attempts[0].reason : null,
          failureCategory: null,
          result,
        };
      }
      attempts.push({ attempt, status: 'failed', durationMs, failureCategory: cls.failureCategory, reason: cls.reason });
      const canRetry = cls.failureCategory === 'environment_timeout' && cls.retryable === true && attempt <= effectiveMaxRetries;
      if (canRetry) {
        emit(`[DEVTOOLS_ENV_TIMEOUT_RETRY] label=${label} attempt=${attempt}/${1 + effectiveMaxRetries} category=${cls.failureCategory} reason=${cls.reason} duration_ms=${durationMs} wait_ms=${retryDelayMs}`);
        if (retryDelayMs > 0) await sleep(retryDelayMs);
        continue;
      }
      emit(`[DEVTOOLS_SESSION_FAILED] label=${label} attempt=${attempt}/${1 + effectiveMaxRetries} category=${cls.failureCategory} retry_allowed=false reason=${cls.reason} duration_ms=${durationMs}`);
      return {
        ok: false,
        label,
        attempts,
        retried: attempt > 1,
        retryCount: attempt - 1,
        retryReason: attempt > 1 ? attempts[0].reason : null,
        failureCategory: cls.failureCategory,
        reason: cls.reason,
        result,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const category = (err && err.failureCategory) || 'verification_failure';
      const reason = (err && err.failureReason) || (err && err.message ? String(err.message).split(/\r?\n/)[0].slice(0, 180) : String(err));
      attempts.push({ attempt, status: 'failed', durationMs, failureCategory: category, reason });
      const canRetry = category === 'environment_timeout' && attempt <= effectiveMaxRetries;
      if (canRetry) {
        emit(`[DEVTOOLS_ENV_TIMEOUT_RETRY] label=${label} attempt=${attempt}/${1 + effectiveMaxRetries} category=${category} reason=${reason} duration_ms=${durationMs} wait_ms=${retryDelayMs}`);
        if (retryDelayMs > 0) await sleep(retryDelayMs);
        continue;
      }
      emit(`[DEVTOOLS_SESSION_FAILED] label=${label} attempt=${attempt}/${1 + effectiveMaxRetries} category=${category} retry_allowed=false reason=${reason} duration_ms=${durationMs}`);
      return {
        ok: false,
        label,
        attempts,
        retried: attempt > 1,
        retryCount: attempt - 1,
        retryReason: attempt > 1 ? attempts[0].reason : null,
        failureCategory: category,
        reason,
        error: err,
      };
    }
  }
}

function detectConnectedDevices() {
  const android = { toolAvailable: false, devices: [] };
  const adbCheck = spawnSync('adb', ['devices', '-l'], { encoding: 'utf8', timeout: 8000 });
  if (!adbCheck.error && adbCheck.status === 0) {
    android.toolAvailable = true;
    const lines = (adbCheck.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('List of devices') || line.startsWith('*')) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        android.devices.push({ serialRedacted: `android-${sha256(Buffer.from(parts[0])).slice(0, 8)}`, state: parts[1] });
      }
    }
  }
  const ios = { toolAvailable: false, devices: [] };
  const ideviceCheck = spawnSync('idevice_id', ['-l'], { encoding: 'utf8', timeout: 5000 });
  if (!ideviceCheck.error && ideviceCheck.status === 0) {
    ios.toolAvailable = true;
    const lines = (ideviceCheck.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      ios.devices.push({ udidRedacted: `ios-${sha256(Buffer.from(line)).slice(0, 8)}` });
    }
  }
  return { android, ios };
}

function isTemplatePlaceholder(value) {
  return typeof value === 'string' && /^\s*<[^>]+>\s*$/.test(value);
}

function normalizeLogInput(rawInput) {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{')) {
      try {
        return normalizeLogInput(JSON.parse(trimmed));
      } catch {}
    }
    return {
      metadata: {},
      lines: rawInput.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      records: [],
      automatorLines: [],
      rawText: rawInput,
    };
  }
  assert(rawInput && typeof rawInput === 'object', 'Log input must be an object or string');
  const lines = [];
  const records = [];
  const automatorLines = [];
  if (Array.isArray(rawInput.lines)) {
    for (const item of rawInput.lines) lines.push(String(item));
  }
  if (Array.isArray(rawInput.records)) {
    for (const rec of rawInput.records) {
      if (rec && typeof rec === 'object') {
        const text = String(rec.text ?? '');
        records.push({
          level: String(rec.level ?? 'log'),
          text,
          t: typeof rec.t === 'number' && Number.isFinite(rec.t) ? rec.t : null,
          tMono: typeof rec.tMono === 'number' && Number.isFinite(rec.tMono) ? rec.tMono : null,
        });
        if (!Array.isArray(rawInput.lines)) lines.push(text);
      } else {
        const text = String(rec);
        records.push({ level: 'log', text, t: null, tMono: null });
        if (!Array.isArray(rawInput.lines)) lines.push(text);
      }
    }
  }
  if (Array.isArray(rawInput.automatorLines)) {
    for (const line of rawInput.automatorLines) automatorLines.push(String(line));
  }
  if (Array.isArray(rawInput.events)) {
    for (const ev of rawInput.events) {
      if (ev && typeof ev === 'object') {
        if (Array.isArray(ev.values)) {
          for (const v of ev.values) lines.push(String(v));
        } else if (typeof ev.message === 'string') {
          lines.push(ev.message);
        }
        if (ev.type === 'exception' || ev.type === 'error' || ev.type === 'unhandledrejection') {
          lines.push(`Uncaught ${ev.detail || ev.message || JSON.stringify(ev.details || ev)}`);
        }
      } else if (typeof ev === 'string') {
        lines.push(ev);
      }
    }
  }
  if (typeof rawInput.rawLog === 'string') {
    for (const line of rawInput.rawLog.split(/\r?\n/)) {
      const t = line.trim();
      if (t) lines.push(t);
    }
  }
  return {
    metadata: rawInput,
    lines,
    records,
    automatorLines,
    rawText: `${JSON.stringify({
      environment: rawInput.environment || null,
      targetEnvironment: rawInput.targetEnvironment || null,
      browser: rawInput.browser || null,
      testUrl: rawInput.testUrl || null,
    })}\n${lines.join('\n')}\n${records.map(r => r.text).join('\n')}\n${automatorLines.join('\n')}`,
  };
}

function verifyWeChatRuntimeLog({
  logInput,
  preflight,
  targetEnvironment = 'wechat-devtools',
  expectedVariant = null,
  referenceTimeMs = null,
}) {
  assert(VALID_TARGET_ENVIRONMENTS.includes(targetEnvironment), `Invalid targetEnvironment: ${targetEnvironment}`);
  assert(preflight && preflight.status === 'passed', 'Valid preflight report is required before verifying runtime logs');

  const variant = expectedVariant || preflight.variant;
  const runtimeVariant = variant === 'interpreter' ? 'INTERPRETER' : 'AOT';
  const normalized = normalizeLogInput(logInput);
  const meta = normalized.metadata || {};
  const lines = normalized.lines;
  const records = normalized.records;
  const automatorLines = normalized.automatorLines;

  assert(lines.length > 0, 'Runtime log contains no console lines');

  // 1. Anti-spoofing: strictly reject Chrome Worker simulation logs masquerading as real IDE / device logs.
  const spoofHits = CHROME_SIMULATION_INDICATORS.filter(indicator => normalized.rawText.includes(indicator));
  assert.equal(
    spoofHits.length,
    0,
    `Rejected Chrome simulation log masquerading as ${targetEnvironment} evidence (matched: ${spoofHits.join(', ')})`
  );

  // 2. Strict environment, capture-type, and device consistency checks.
  assert(
    typeof meta.targetEnvironment === 'string' && meta.targetEnvironment.trim().length > 0,
    `Runtime log must declare targetEnvironment matching '${targetEnvironment}'`
  );
  assert.equal(
    meta.targetEnvironment,
    targetEnvironment,
    `Log targetEnvironment '${meta.targetEnvironment}' does not match expected '${targetEnvironment}'`
  );
  assert(!isTemplatePlaceholder(meta.runId), 'Runtime log runId must not be an unfilled template placeholder');
  assert(!isTemplatePlaceholder(meta.baseLibVersion), 'Runtime log baseLibVersion must not be an unfilled template placeholder');

  const isDiagnosticCapture = (typeof meta.kind === 'string' && meta.kind.startsWith('diagnostic'))
    || Boolean(meta.payloadIntegrity)
    || meta.diagnosticFileFound !== undefined
    || meta.automatorConnected !== undefined;

  const hasDiagHookInLines = lines.some(l => l.includes('GODOTCSX_DIAG_HOOK_READY') || l.includes('GODOTCSX_DIAG_CAPS='));
  const hasEventInjectionInLines = lines.some(
    l => l.includes('source=event-injection') || l.includes('GODOTCSX_EVENT_INJECTION_PROBE=') || l.includes('GODOTCSX_AUDIO_PROBE=')
  );
  const isDiagnosticLog = isDiagnosticCapture || hasDiagHookInLines;

  if (targetEnvironment === 'wechat-devtools') {
    if (meta.platform != null) {
      assert.equal(String(meta.platform).toLowerCase(), 'devtools', `Expected platform='devtools' for wechat-devtools log, got '${meta.platform}'`);
    }
    const ver = meta.devtoolsVersion || (meta.automatorToolInfo && meta.automatorToolInfo.version) || null;
    assert(typeof ver === 'string' && ver.trim().length > 0 && !isTemplatePlaceholder(ver), 'wechat-devtools runtime log must include a real devtoolsVersion');
  } else {
    // Physical device targets must NEVER accept simulator / diagnostic-copy / event-injection captures!
    assert(!isDiagnosticCapture, `Rejected simulator/diagnostic capture submitted as '${targetEnvironment}' physical device evidence`);
    assert(String(meta.platform || '').toLowerCase() !== 'devtools', `Rejected devtools simulator platform submitted as '${targetEnvironment}'`);
    assert(!meta.devtoolsVersion, `Physical device log for '${targetEnvironment}' must not carry simulator devtoolsVersion`);
    const forbiddenPhysicalIndicators = [
      'GODOTCSX_DIAG_HOOK_READY',
      'GODOTCSX_DIAG_CAPS=',
      'GODOTCSX_EVENT_INJECTION_PROBE=',
      'GODOTCSX_AUDIO_PROBE=',
      'source=event-injection',
      'source=chrome-worker-simulation',
    ];
    const physicalSpoofHits = forbiddenPhysicalIndicators.filter(ind => lines.some(l => l.includes(ind)));
    assert.equal(
      physicalSpoofHits.length,
      0,
      `Rejected IDE/event-injection log lines submitted as physical device '${targetEnvironment}' evidence (matched: ${physicalSpoofHits.join(', ')})`
    );
    assert(!isDiagnosticLog, `Rejected simulator/diagnostic capture submitted as '${targetEnvironment}' physical device evidence`);
    const forbiddenPhysicalSources = new Set(['event-injection', 'chrome-worker-simulation']);
    if (meta.touchEvidence && typeof meta.touchEvidence.source === 'string') {
      assert(
        !forbiddenPhysicalSources.has(meta.touchEvidence.source),
        `Rejected non-physical touchEvidence.source '${meta.touchEvidence.source}' submitted as '${targetEnvironment}'`
      );
    }
    if (meta.lifecycleEvidence && typeof meta.lifecycleEvidence.source === 'string') {
      assert(
        !forbiddenPhysicalSources.has(meta.lifecycleEvidence.source),
        `Rejected non-physical lifecycleEvidence.source '${meta.lifecycleEvidence.source}' submitted as '${targetEnvironment}'`
      );
    }
    assert(meta.deviceInfo && typeof meta.deviceInfo === 'object', `Physical device log for '${targetEnvironment}' must include deviceInfo`);
    for (const field of ['os', 'osVersion', 'model', 'wechatVersion']) {
      const val = meta.deviceInfo[field];
      assert(typeof val === 'string' && val.trim().length > 0 && !isTemplatePlaceholder(val), `deviceInfo.${field} is required for '${targetEnvironment}'`);
    }
    if (targetEnvironment === 'android-device') {
      assert(/^android$/i.test(meta.deviceInfo.os.trim()), `Expected deviceInfo.os='Android' for android-device, got '${meta.deviceInfo.os}'`);
      if (meta.platform != null) {
        assert(/^android$/i.test(String(meta.platform).trim()), `Expected platform='android' for android-device, got '${meta.platform}'`);
      }
    } else if (targetEnvironment === 'ios-high-perf-on' || targetEnvironment === 'ios-high-perf-off') {
      assert(/^ios$/i.test(meta.deviceInfo.os.trim()), `Expected deviceInfo.os='iOS' for ${targetEnvironment}, got '${meta.deviceInfo.os}'`);
      const expectedHighPerf = targetEnvironment === 'ios-high-perf-on';
      assert.strictEqual(
        meta.deviceInfo.iosHighPerformanceMode,
        expectedHighPerf,
        `${targetEnvironment} requires deviceInfo.iosHighPerformanceMode === ${expectedHighPerf}, got ${JSON.stringify(meta.deviceInfo.iosHighPerformanceMode)}`
      );
      if (meta.platform != null) {
        assert(/^ios$/i.test(String(meta.platform).trim()), `Expected platform='ios' for ${targetEnvironment}, got '${meta.platform}'`);
      }
    }
  }

  // 3. Full package fingerprint & freshness binding (WASM + PCK hashes alone cannot prove identical JS host!).
  assert(meta.capturedAt && !isTemplatePlaceholder(meta.capturedAt) && !Number.isNaN(Date.parse(meta.capturedAt)), 'Runtime log must include a valid ISO-8601 capturedAt timestamp');
  if (preflight.packageGeneratedAt && !Number.isNaN(Date.parse(preflight.packageGeneratedAt))) {
    assert(
      Date.parse(meta.capturedAt) >= Date.parse(preflight.packageGeneratedAt),
      `Stale runtime log rejected: capturedAt (${meta.capturedAt}) predates package generatedAt (${preflight.packageGeneratedAt})`
    );
  }
  assert(
    typeof meta.sourcePackageFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(meta.sourcePackageFingerprint),
    'Runtime log must include a 64-hex sourcePackageFingerprint binding the full package (WASM/PCK hashes alone cannot rule out JS host drift)'
  );
  assert.equal(
    meta.sourcePackageFingerprint.toLowerCase(),
    preflight.packageFingerprint.toLowerCase(),
    'Runtime log sourcePackageFingerprint does not match preflight package'
  );
  if (meta.wasmDecompressedSha256) {
    assert.equal(
      meta.wasmDecompressedSha256.toLowerCase(),
      preflight.hashes.wasmDecompressedSha256.toLowerCase(),
      'Runtime log wasmDecompressedSha256 does not match preflight package'
    );
  }
  if (meta.pckSha256) {
    assert.equal(
      meta.pckSha256.toLowerCase(),
      preflight.hashes.pckSha256.toLowerCase(),
      'Runtime log pckSha256 does not match preflight package'
    );
  }
  if (meta.variant) {
    assert.equal(meta.variant, variant, `Runtime log variant '${meta.variant}' mismatches expected '${variant}'`);
  }
  if (meta.moduleProfile) {
    assert.equal(meta.moduleProfile, preflight.moduleProfile, `Runtime log moduleProfile '${meta.moduleProfile}' mismatches expected '${preflight.moduleProfile}'`);
  }

  // 4. Reject ANY fatal error, wx exception, or automator exception across ALL channels FIRST so exact fatal reasons always surface.
  const fatalIssues = [];
  if (typeof meta.recordCount === 'number' && Array.isArray(meta.records) && meta.recordCount !== meta.records.length) {
    assert.fail(`Runtime log recordCount (${meta.recordCount}) does not match records.length (${meta.records.length})`);
  }
  if (typeof meta.automatorEventCount === 'number' && Array.isArray(meta.automatorLines) && meta.automatorEventCount !== meta.automatorLines.length) {
    assert.fail(`Runtime log automatorEventCount (${meta.automatorEventCount}) does not match automatorLines.length (${meta.automatorLines.length})`);
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (/^(?:wx\.onError|wx\.onUnhandledRejection|error|exception|fatal)$/i.test(rec.level) || /error|exception|rejection|fatal/i.test(rec.level)) {
      fatalIssues.push(`record#${i}[${rec.level}]:${redactSensitiveText(rec.text)}`);
      continue;
    }
    if (FATAL_LOG_PATTERNS.some(pattern => pattern.test(rec.text))) {
      fatalIssues.push(`record#${i}:${redactSensitiveText(rec.text)}`);
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FATAL_LOG_PATTERNS.some(pattern => pattern.test(line))) {
      fatalIssues.push(`line#${i}:${redactSensitiveText(line)}`);
    }
  }
  for (let i = 0; i < automatorLines.length; i++) {
    const line = automatorLines[i];
    if (/App\.exceptionThrown|exception|error|fatal|halted/i.test(line) || FATAL_LOG_PATTERNS.some(pattern => pattern.test(line))) {
      fatalIssues.push(`automator#${i}:${redactSensitiveText(line)}`);
    }
  }
  assert.equal(
    fatalIssues.length,
    0,
    `Runtime log contains ${fatalIssues.length} fatal/failure event(s): ${fatalIssues.slice(0, 3).join(' | ')}`
  );
  if (Array.isArray(meta.fatalEvents) && meta.fatalEvents.length > 0) {
    assert.fail(`Runtime log metadata reports ${meta.fatalEvents.length} fatal event(s)`);
  }
  if (meta.error) {
    assert.fail(`Runtime log metadata reports error: ${redactSensitiveText(meta.error)}`);
  }

  // 5. Diagnostic capture integrity checks (capture completeness, non-entry file hashes, known game.js wrapper only).
  let diagnosticDiskVerified = false;
  if (isDiagnosticCapture) {
    assert.equal(meta.diagnosticFileFound, true, 'Diagnostic capture must confirm diagnosticFileFound === true');
    if (meta.completionStatus !== undefined) {
      assert.equal(
        meta.completionStatus,
        'complete',
        `Diagnostic capture did not complete cleanly (completionStatus='${meta.completionStatus}', timedOut=${Boolean(meta.timedOut)})`
      );
    }
    assert.notEqual(meta.timedOut, true, 'Diagnostic capture timed out before reaching required completion milestones');
    assert.equal(meta.cliAutoExitCode, 0, `Diagnostic capture cliAutoExitCode must be 0, got ${meta.cliAutoExitCode}`);
    assert(!meta.cliAutoError || !meta.cliAutoError.hasError, `Diagnostic capture reports CLI error: ${JSON.stringify(meta.cliAutoError)}`);
    assert(meta.payloadIntegrity && typeof meta.payloadIntegrity === 'object', 'Diagnostic capture must include payloadIntegrity');
    assert.strictEqual(
      meta.payloadIntegrity.allNonEntryFilesIdentical,
      true,
      'Diagnostic capture payloadIntegrity.allNonEntryFilesIdentical must be true'
    );
    const expectedNonEntryFiles = (preflight.files || []).filter(f => f.path !== 'game.js' && f.path !== 'project.config.json');
    assert.equal(
      Number(meta.payloadIntegrity.checkedFileCount),
      expectedNonEntryFiles.length,
      `Diagnostic payloadIntegrity.checkedFileCount (${meta.payloadIntegrity.checkedFileCount}) mismatches preflight non-entry file count (${expectedNonEntryFiles.length})`
    );
    if (meta.payloadIntegrity.entryWrapperVerified !== undefined) {
      assert.strictEqual(meta.payloadIntegrity.entryWrapperVerified, true, 'Diagnostic capture entryWrapperVerified must be true');
    }
    assert(Array.isArray(meta.records) && meta.records.length > 0, 'Diagnostic capture must include non-empty records array');
    if (Array.isArray(meta.lines)) {
      assert.equal(meta.lines.length, meta.records.length, 'Diagnostic capture lines/records length mismatch');
      for (let i = 0; i < meta.records.length; i++) {
        assert.equal(String(meta.records[i].text ?? ''), String(meta.lines[i] ?? ''), `Diagnostic capture records[${i}] disagrees with lines[${i}]`);
      }
    }
    assert(typeof meta.stagedDir === 'string' && meta.stagedDir.length > 0, 'Diagnostic capture must record stagedDir for on-disk file & entry verification');
    const resolvedDiagDir = path.resolve(meta.stagedDir);
    assert(fs.existsSync(resolvedDiagDir), `Diagnostic stagedDir missing on disk: ${resolvedDiagDir}`);
    for (const f of expectedNonEntryFiles) {
      const candidate = path.join(resolvedDiagDir, ...f.path.split('/'));
      assert(fs.existsSync(candidate), `Diagnostic stagedDir missing required runtime/asset file: ${f.path}`);
      assert.equal(sha256File(candidate), f.sha256, `Diagnostic stagedDir file SHA-256 differs from acceptance package: ${f.path}`);
    }
    // Verify diagnostic game.js ONLY adds the known console/wx.onError wrapper around the exact source game.js!
    const sourceGameJsPath = path.join(path.resolve(preflight.sourcePackageDir), 'game.js');
    const stagedGameJsPath = path.join(resolvedDiagDir, 'game.js');
    assert(fs.existsSync(sourceGameJsPath) && fs.existsSync(stagedGameJsPath), 'Cannot verify diagnostic game.js wrapper against source game.js');
    const origGameJs = fs.readFileSync(sourceGameJsPath, 'utf8');
    const stagedGameJs = fs.readFileSync(stagedGameJsPath, 'utf8');
    const expectedUniqueFile = meta.uniqueFileName || (meta.runId ? `godotcsx-stage1-009-${meta.runId}.json` : null);
    assert(expectedUniqueFile && meta.runId, 'Diagnostic capture must include runId for entry wrapper verification');
    const wrapperOptions = (meta.diagnosticWrapperOptions && typeof meta.diagnosticWrapperOptions === 'object')
      ? meta.diagnosticWrapperOptions
      : null;
    const expectedWrapped = buildDiagnosticGameJsWrapper(origGameJs, expectedUniqueFile, meta.runId, wrapperOptions);
    assert.equal(
      stagedGameJs,
      expectedWrapped,
      'Diagnostic stagedDir/game.js does not match the exact known read-only capture wrapper around source game.js'
    );
    diagnosticDiskVerified = true;
  }

  // Reject cross-session splicing: a single runtime log must belong to at most one diagnostic session,
  // match wrapper mode attributes, and preserve chronological wall-clock & monotonic record ordering.
  const hookReadyEntries = lines
    .map((line, lineIndex) => {
      if (!line.includes('GODOTCSX_DIAG_HOOK_READY')) return null;
      return { lineIndex, kv: parseKvTokens(line.slice(line.indexOf('GODOTCSX_DIAG_HOOK_READY'))) };
    })
    .filter(Boolean);
  assert(
    hookReadyEntries.length <= 1,
    `Cross-session log splicing detected: found ${hookReadyEntries.length} GODOTCSX_DIAG_HOOK_READY markers (${hookReadyEntries.map(e => e.kv.session).join(', ')})`
  );
  if (hookReadyEntries.length === 1 && meta.runId) {
    assert.equal(
      hookReadyEntries[0].kv.session,
      meta.runId,
      `Cross-session mismatch: log session '${hookReadyEntries[0].kv.session}' differs from metadata runId '${meta.runId}'`
    );
  }
  const wrapperOpts = (meta.diagnosticWrapperOptions && typeof meta.diagnosticWrapperOptions === 'object')
    ? meta.diagnosticWrapperOptions
    : null;
  const isInteractiveProbeCapture = Boolean(
    (wrapperOpts && wrapperOpts.interactiveProbe === true)
    || meta.kind === 'diagnostic-copy-event-injection-probe'
  );
  const isAudioProbeCapture = Boolean(wrapperOpts && wrapperOpts.audioProbe === true);
  const isEventInjectionLog = Boolean(isInteractiveProbeCapture || hasEventInjectionInLines);
  const isAudioProbeLog = Boolean(isAudioProbeCapture || lines.some(l => l.includes('GODOTCSX_AUDIO_PROBE=')));
  const effectiveCaptureKind = isEventInjectionLog
    ? 'diagnostic-copy-event-injection-probe'
    : (isDiagnosticLog ? 'diagnostic-copy-console-mirror' : (meta.kind || 'standard'));
  const isPlainDiagnosticCapture = Boolean(
    isDiagnosticCapture
    && !isInteractiveProbeCapture
    && ((wrapperOpts && wrapperOpts.interactiveProbe === false) || meta.kind === 'diagnostic-copy-console-mirror')
  );
  if (wrapperOpts) {
    assert.equal(hookReadyEntries.length, 1, 'Diagnostic v2/v3/v4/v5 capture must contain exactly one GODOTCSX_DIAG_HOOK_READY header');
    const hdr = hookReadyEntries[0].kv;
    if (hdr.flushMode !== undefined && wrapperOpts.flushMode !== undefined) {
      assert.equal(hdr.flushMode, String(wrapperOpts.flushMode), `Header flushMode '${hdr.flushMode}' disagrees with diagnosticWrapperOptions '${wrapperOpts.flushMode}'`);
    }
    if (hdr.startupMode !== undefined && wrapperOpts.startupMode !== undefined) {
      assert.equal(hdr.startupMode, String(wrapperOpts.startupMode), `Header startupMode '${hdr.startupMode}' disagrees with diagnosticWrapperOptions '${wrapperOpts.startupMode}'`);
    }
    if (hdr.interactiveProbe !== undefined) {
      assert.equal(hdr.interactiveProbe, String(Boolean(wrapperOpts.interactiveProbe)), `Header interactiveProbe '${hdr.interactiveProbe}' disagrees with diagnosticWrapperOptions`);
    }
    if (hdr.audioProbe !== undefined) {
      assert.equal(hdr.audioProbe, String(Boolean(wrapperOpts.audioProbe)), `Header audioProbe '${hdr.audioProbe}' disagrees with diagnosticWrapperOptions`);
    }
  }
  if (isPlainDiagnosticCapture) {
    assert(
      !lines.some(l => l.includes('source=event-injection') || l.includes('GODOTCSX_EVENT_INJECTION_PROBE=') || l.includes('GODOTCSX_AUDIO_PROBE=')),
      'Cross-session splicing detected: plain diagnostic boot capture (interactiveProbe=false) contains event-injection probe events'
    );
  }
  // Reject metadata overrides claiming manual/automation sources when raw lines contain event-injection markers!
  if (isEventInjectionLog) {
    const claimedTouchSrc = meta.touchEvidence && meta.touchEvidence.source;
    if (claimedTouchSrc && claimedTouchSrc !== 'event-injection') {
      assert.fail(`Contradictory touchEvidence.source='${claimedTouchSrc}' on log containing event-injection markers`);
    }
    const claimedLifeSrc = meta.lifecycleEvidence && meta.lifecycleEvidence.source;
    if (claimedLifeSrc && claimedLifeSrc !== 'event-injection') {
      assert.fail(`Contradictory lifecycleEvidence.source='${claimedLifeSrc}' on log containing event-injection markers`);
    }
  }
  if (records.length > 1) {
    let firstT = null;
    let firstMono = null;
    let prevT = null;
    let prevMono = null;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (typeof rec.t === 'number') {
        if (prevT !== null) {
          assert(rec.t >= prevT, `Non-monotonic record wall-clock timestamp at record#${i}: ${rec.t} < ${prevT}`);
        }
        if (firstT === null) firstT = rec.t;
        prevT = rec.t;
      }
      if (typeof rec.tMono === 'number') {
        if (prevMono !== null) {
          assert(rec.tMono >= prevMono, `Non-monotonic record tMono timestamp at record#${i}: ${rec.tMono} < ${prevMono}`);
        }
        if (firstMono === null) firstMono = rec.tMono;
        prevMono = rec.tMono;
        if (typeof rec.t === 'number' && firstT !== null && firstMono !== null) {
          const wallDelta = rec.t - firstT;
          const monoDelta = rec.tMono - firstMono;
          assert(
            Math.abs(wallDelta - monoDelta) <= 2500,
            `Record timestamp splice/clock divergence at record#${i}: wallDelta=${wallDelta}ms vs monoDelta=${monoDelta}ms`
          );
        }
      }
    }
  }
  const hostBootCount = lines.filter(line => line.includes('GODOTCSX_GODOT_HOST_BOOT=PASS')).length;
  assert(hostBootCount <= 1, `Duplicate engine/host initialization detected: GODOTCSX_GODOT_HOST_BOOT=PASS appeared ${hostBootCount} times`);
  const firstFrameCount = lines.filter(line => line.includes('GODOTCSX_FIRST_FRAME=PASS')).length;
  assert(firstFrameCount <= 1, `Duplicate first frame / re-init detected: GODOTCSX_FIRST_FRAME=PASS appeared ${firstFrameCount} times`);

  // 6. Real game.js host chain markers (strictly excluding Chrome-simulation-only markers).
  for (const marker of REAL_MINIGAME_HOST_MARKERS) {
    assert(lines.some(line => line.includes(marker)), `Missing real mini-game host marker: ${marker}`);
  }

  // 7. Full Stage 1 4-script / dual-scene / Signal / QueueFree / Control / hot-reload markers.
  const requiredStage1 = getRequiredStage1Markers(variant);
  for (const marker of requiredStage1) {
    assert(lines.some(line => line.includes(marker)), `Missing Stage 1 marker: ${marker}`);
  }
  if (variant === 'aot-strip') {
    assert(lines.some(line => line.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP')), 'aot-strip must emit GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP');
    assert(!lines.some(line => line.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS')), 'aot-strip must NOT emit GODOTCSX_CHECK_HOT_RELOAD=PASS');
  } else {
    assert(lines.some(line => line.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS result=42')), `${variant} must emit GODOTCSX_CHECK_HOT_RELOAD=PASS result=42`);
  }

  const apiTableLine = lines.find(line => line.includes('GODOTCSX_API_TABLE=PASS methods='));
  assert(apiTableLine, 'Missing GODOTCSX_API_TABLE=PASS methods=<N> marker');
  const apiTableMatch = apiTableLine.match(/GODOTCSX_API_TABLE=PASS methods=(\d+)\b/);
  assert(apiTableMatch, `Malformed GODOTCSX_API_TABLE marker: ${apiTableLine}`);
  const observedApiMethods = Number(apiTableMatch[1]);
  const { requestedMethods: stage2RequestedMethods } = require('../tools/godot-api-subset.cjs');
  assert(
    observedApiMethods === 38 || (observedApiMethods === stage2RequestedMethods.length && observedApiMethods >= 95),
    `Unexpected GODOTCSX_API_TABLE method count: ${observedApiMethods} (expected 38 or ${stage2RequestedMethods.length})`
  );

  const supplementalRequired = [
    'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
    'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
    'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
    `GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`,
    `GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`,
    'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
    ...(variant !== 'interpreter' ? ['GODOTCSX_CHECK_AOT_SCENE=PASS'] : []),
  ];
  for (const marker of supplementalRequired) {
    assert(lines.some(line => line.includes(marker)), `Missing supplemental Stage 1 marker: ${marker}`);
  }

  assert(lines.some(line => line.includes('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=')), 'Missing Control API marker');
  assert(lines.some(line => line.includes('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎')), 'Missing sub-scene Signal marker');
  assert(lines.some(line => line.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS')), 'Missing sub-scene QueueFree marker');

  // 8. Native ScriptInstance call counters.
  const nativeEntryLine = lines.find(line => line.includes('GODOTCSX_NATIVE_ENTRY_VERIFIED='));
  assert(nativeEntryLine, 'Missing GODOTCSX_NATIVE_ENTRY_VERIFIED marker');
  const nativeMatch = nativeEntryLine.match(/GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=(\d+) set=(\d+) get=(\d+) call=(\d+) free=(\d+)/);
  assert(nativeMatch, `Malformed GODOTCSX_NATIVE_ENTRY_VERIFIED marker: ${nativeEntryLine}`);
  const nativeEntryVerified = {
    marker: nativeMatch[0],
    create: Number(nativeMatch[1]),
    set: Number(nativeMatch[2]),
    get: Number(nativeMatch[3]),
    call: Number(nativeMatch[4]),
    free: Number(nativeMatch[5]),
  };
  assert(nativeEntryVerified.create >= 6, 'Expected >= 6 managed ScriptInstance creations');
  assert(nativeEntryVerified.set >= 12, 'Expected >= 12 managed ScriptInstance sets');
  assert(nativeEntryVerified.get >= 24, 'Expected >= 24 managed ScriptInstance gets');
  assert(nativeEntryVerified.call >= 6, 'Expected >= 6 managed ScriptInstance calls');
  assert(nativeEntryVerified.free >= 3, 'Expected >= 3 managed ScriptInstance frees');

  // 9. Reuse verifyAotRuntime for all 8 AOT modules including GodotCSX.Stage0.Managed.
  const cleanedAotLines = lines.map(line => {
    const m = line.match(/(GODOTCSX_AOT_(?:REGISTERED_COUNT|MODULE_REGISTERED)=[^\r\n]+)/);
    return m ? m[1] : line;
  });
  const runtimeAot = verifyAotRuntime(cleanedAotLines, preflight.aotModules, variant, { requireModuleLines: true });

  // 10. Runtime package identity, touch, background/foreground lifecycle, audio adaptation, and startup timeline verified strictly from real log chains.
  // Metadata flags NEVER substitute for verified log chains; interactive probes enforce full configured cycles and completion markers.
  const parsedTimeline = parseTouchAndLifecycleTimeline(lines);
  const parsedAudio = parseAudioTimeline(lines);
  const audioDriver = parsedTimeline.audioDriver;
  const audioCapabilities = parsedAudio.audioCapabilities;

  // R6: Ignore self-declared meta.requireRuntimeIdentity completely!
  // Whenever preflight carries runtimePayloadFingerprint (STAGE1-011+ packages), ALL input formats
  // (JSON or plain-text) MUST contain exactly one matching GODOTCSX_PACKAGE_IDENTITY marker.
  // Legacy preflights without runtimePayloadFingerprint (009/010) may ONLY replay legacy DevTools
  // diagnostic captures and CANNOT enter physical device or manual acceptance slots.
  assert(
    parsedAudio.packageIdentities.length <= 1,
    `Cross-session log splicing detected: found ${parsedAudio.packageIdentities.length} GODOTCSX_PACKAGE_IDENTITY markers`
  );
  if (preflight.runtimePayloadFingerprint) {
    assert.equal(
      parsedAudio.packageIdentities.length,
      1,
      'Runtime log is missing required GODOTCSX_PACKAGE_IDENTITY package binding marker for package with runtimePayloadFingerprint'
    );
  } else {
    assert(
      targetEnvironment === 'wechat-devtools' && isDiagnosticLog,
      `Legacy preflight without runtimePayloadFingerprint may only replay legacy DevTools diagnostic captures; refusing '${targetEnvironment}' / manual acceptance slot`
    );
  }
  let verifiedPackageIdentity = null;
  if (parsedAudio.packageIdentities.length === 1) {
    const idObj = parsedAudio.packageIdentities[0].identity;
    assert(idObj && typeof idObj === 'object', 'Malformed GODOTCSX_PACKAGE_IDENTITY JSON');
    assert(
      typeof idObj.sessionId === 'string' && idObj.sessionId.trim().length >= 8,
      'GODOTCSX_PACKAGE_IDENTITY missing valid sessionId'
    );
    if (preflight.runtimePayloadFingerprint) {
      assert.equal(
        String(idObj.runtimePayloadFingerprint || '').toLowerCase(),
        preflight.runtimePayloadFingerprint.toLowerCase(),
        'GODOTCSX_PACKAGE_IDENTITY runtimePayloadFingerprint does not match preflight package'
      );
    }
    assert.equal(
      String(idObj.wasmDecompressedSha256 || '').toLowerCase(),
      preflight.hashes.wasmDecompressedSha256.toLowerCase(),
      'GODOTCSX_PACKAGE_IDENTITY wasmDecompressedSha256 does not match preflight package'
    );
    assert.equal(
      String(idObj.pckSha256 || '').toLowerCase(),
      preflight.hashes.pckSha256.toLowerCase(),
      'GODOTCSX_PACKAGE_IDENTITY pckSha256 does not match preflight package'
    );
    if (preflight.audioAsset && preflight.audioAsset.present) {
      assert.equal(
        String(idObj.audioAssetSha256 || '').toLowerCase(),
        preflight.audioAsset.sha256.toLowerCase(),
        'GODOTCSX_PACKAGE_IDENTITY audioAssetSha256 does not match preflight package'
      );
    }
    assert.equal(idObj.variant, variant, `GODOTCSX_PACKAGE_IDENTITY variant '${idObj.variant}' mismatches expected '${variant}'`);
    assert.equal(
      idObj.moduleProfile || 'default',
      preflight.moduleProfile,
      `GODOTCSX_PACKAGE_IDENTITY moduleProfile '${idObj.moduleProfile}' mismatches preflight '${preflight.moduleProfile}'`
    );
    if (idObj.platform != null) {
      const idPlat = String(idObj.platform).trim().toLowerCase();
      if (targetEnvironment === 'wechat-devtools') {
        assert.equal(idPlat, 'devtools', `GODOTCSX_PACKAGE_IDENTITY platform '${idPlat}' mismatches targetEnvironment 'wechat-devtools'`);
      } else if (targetEnvironment === 'android-device') {
        assert.equal(idPlat, 'android', `GODOTCSX_PACKAGE_IDENTITY platform '${idPlat}' mismatches targetEnvironment 'android-device'`);
      } else {
        assert.equal(idPlat, 'ios', `GODOTCSX_PACKAGE_IDENTITY platform '${idPlat}' mismatches targetEnvironment '${targetEnvironment}'`);
      }
      if (meta.platform != null) {
        assert.equal(
          idPlat,
          String(meta.platform).trim().toLowerCase(),
          `GODOTCSX_PACKAGE_IDENTITY platform '${idPlat}' contradicts metadata platform '${meta.platform}'`
        );
      }
    }
    if (idObj.sdkVersion && meta.baseLibVersion) {
      assert.equal(
        String(idObj.sdkVersion).trim(),
        String(meta.baseLibVersion).trim(),
        `GODOTCSX_PACKAGE_IDENTITY sdkVersion '${idObj.sdkVersion}' contradicts metadata baseLibVersion '${meta.baseLibVersion}'`
      );
    }
    if (idObj.bootedAt && !Number.isNaN(Date.parse(idObj.bootedAt)) && preflight.packageGeneratedAt && !Number.isNaN(Date.parse(preflight.packageGeneratedAt))) {
      assert(
        Date.parse(idObj.bootedAt) >= Date.parse(preflight.packageGeneratedAt) - 5000,
        `Stale GODOTCSX_PACKAGE_IDENTITY bootedAt (${idObj.bootedAt}) predates package generatedAt (${preflight.packageGeneratedAt})`
      );
    }
    verifiedPackageIdentity = idObj;
  }

  // Evaluate touch & resume chains BEFORE host audio so we can bind C# audio triggers to the exact MyCSharpNode instance!
  const touchEvidence = (meta.touchEvidence && typeof meta.touchEvidence === 'object') ? meta.touchEvidence : null;
  const lifecycleEvidence = (meta.lifecycleEvidence && typeof meta.lifecycleEvidence === 'object') ? meta.lifecycleEvidence : null;

  if (touchEvidence && (touchEvidence.status === 'failed' || touchEvidence.passed === false)) {
    assert.fail(`Real touch verification failed: ${JSON.stringify(touchEvidence)}`);
  }
  if (lifecycleEvidence && (lifecycleEvidence.status === 'failed' || lifecycleEvidence.passed === false || lifecycleEvidence.crashedAfterResume === true)) {
    assert.fail(`Background/foreground resume verification failed: ${JSON.stringify(lifecycleEvidence)}`);
  }

  const claimsTouchPassed = Boolean(touchEvidence && (touchEvidence.status === 'passed' || touchEvidence.passed === true));
  const allLifecycleFlags = Boolean(
    lifecycleEvidence
    && lifecycleEvidence.hideObserved === true
    && lifecycleEvidence.showObserved === true
    && lifecycleEvidence.continuedRunningAfterResume === true
    && lifecycleEvidence.crashedAfterResume !== true
  );
  const claimsLifecyclePassed = Boolean(
    lifecycleEvidence
    && (lifecycleEvidence.status === 'passed' || lifecycleEvidence.passed === true || (allLifecycleFlags && lifecycleEvidence.status !== 'not_recorded'))
  );

  if (claimsTouchPassed) {
    const touchCount = Number(touchEvidence.eventCount);
    assert(
      Number.isFinite(touchCount) && touchCount > 0,
      `Contradictory touchEvidence: passed status requires positive eventCount > 0, got ${JSON.stringify(touchEvidence.eventCount)}`
    );
  }
  if (claimsLifecyclePassed) {
    assert(
      allLifecycleFlags,
      `Contradictory lifecycleEvidence: passed status requires hideObserved=true, showObserved=true, and continuedRunningAfterResume=true (got ${JSON.stringify(lifecycleEvidence)})`
    );
  }

  const hasTouchLines = parsedTimeline.hostTouches.length > 0 || parsedTimeline.csharpTouches.length > 0;
  const hasLifecycleLines = parsedTimeline.hostLifecycles.length > 0 || parsedTimeline.csharpLifecycles.length > 0;
  const batchProbe = isInteractiveProbeCapture && Number(wrapperOpts?.wrapperVersion) >= 3;

  let touchChainResult = null;
  if (isInteractiveProbeCapture || isEventInjectionLog || claimsTouchPassed || hasTouchLines || Boolean(touchEvidence && touchEvidence.requireChain)) {
    const claimedSource = isEventInjectionLog
      ? 'event-injection'
      : (touchEvidence && typeof touchEvidence.source === 'string'
        ? touchEvidence.source
        : (targetEnvironment !== 'wechat-devtools' ? 'manual-touch' : null));
    touchChainResult = verifyTouchSceneChain(lines, {
      expectedInputSource: claimedSource,
      requireBatchedProbe: batchProbe,
      requireAllPhases: isEventInjectionLog || Boolean(touchEvidence && touchEvidence.requireAllPhases !== false),
      requirePrimarySwitch: isEventInjectionLog || Boolean(touchEvidence && touchEvidence.requirePrimarySwitch),
      disallowSimulatedSources: targetEnvironment !== 'wechat-devtools',
    });
  }

  let resumeChainResult = null;
  if (isInteractiveProbeCapture || isEventInjectionLog || claimsLifecyclePassed || hasLifecycleLines || Boolean(lifecycleEvidence && lifecycleEvidence.requireChain)) {
    const claimedLifecycleSource = isEventInjectionLog
      ? 'event-injection'
      : (lifecycleEvidence && typeof lifecycleEvidence.source === 'string'
        ? lifecycleEvidence.source
        : (targetEnvironment !== 'wechat-devtools' ? 'manual-lifecycle' : null));
    const isManualLifecycle = !isEventInjectionLog && claimedLifecycleSource === 'manual-lifecycle';
    const defaultMinCycles = (isEventInjectionLog || (isManualLifecycle && targetEnvironment !== 'wechat-devtools')) ? 3 : 1;
    const requiredCycles = isEventInjectionLog
      ? Math.max(1, Number((wrapperOpts && wrapperOpts.probeCycles) || (lifecycleEvidence && lifecycleEvidence.minCycles) || 3))
      : Math.max(defaultMinCycles, Number((lifecycleEvidence && lifecycleEvidence.minCycles) || defaultMinCycles));
    resumeChainResult = verifyBackgroundResumeChain(lines, {
      minCycles: requiredCycles,
      requireContinuedFrames: batchProbe,
      requireHoldTouchCancelOnHide: isEventInjectionLog || Boolean(lifecycleEvidence && lifecycleEvidence.requireHoldTouchCancelOnHide),
      requirePostResumeTouch: isEventInjectionLog || Boolean(lifecycleEvidence ? lifecycleEvidence.requirePostResumeTouch !== false : true),
      allowUntouchedExtraCycles: isManualLifecycle,
      expectedSource: claimedLifecycleSource,
      disallowSimulatedSources: targetEnvironment !== 'wechat-devtools',
    });
  }

  // Cross-chain instance consistency: touch events and resume lifecycle must execute on the exact same script instances!
  if (touchChainResult && resumeChainResult) {
    assert.equal(
      touchChainResult.playerInstanceId,
      resumeChainResult.instanceIds.MyCSharpNode,
      `Cross-chain instance mismatch: MyCSharpNode touch instance=${touchChainResult.playerInstanceId} != resume lifecycle instance=${resumeChainResult.instanceIds.MyCSharpNode}`
    );
    assert.equal(
      touchChainResult.hudInstanceId,
      resumeChainResult.instanceIds.HudPanelNode,
      `Cross-chain instance mismatch: HudPanelNode touch instance=${touchChainResult.hudInstanceId} != resume lifecycle instance=${resumeChainResult.instanceIds.HudPanelNode}`
    );
  }

  // Separate Godot engine mixer output from WeChat host independent audio API, callbacks, progress & human audible confirmation.
  let audioPlaybackStatus = 'not_verified';
  let godotMixerAudioStatus = audioDriver && audioDriver.toLowerCase() === 'dummy'
    ? 'unavailable_dummy_driver'
    : 'not_verified';

  const audioMeta = (meta.audioEvidence && typeof meta.audioEvidence === 'object') ? meta.audioEvidence : null;
  if (audioMeta) {
    if (audioMeta.playbackStatus === 'failed' || (audioMeta.playbackVerified === false && audioMeta.playbackStatus === 'failed')) {
      assert.fail(`Audio playback verification failed: ${JSON.stringify(audioMeta)}`);
    }
    const claimsGodotMixerPassed = audioMeta.godotMixerStatus === 'passed'
      || audioMeta.playbackStatus === 'passed'
      || audioMeta.playbackVerified === true;
    if (claimsGodotMixerPassed) {
      assert(
        audioDriver && audioDriver.toLowerCase() !== 'dummy',
        `Contradictory audioEvidence: audio driver '${audioDriver || 'unknown'}' (Dummy) cannot prove real Godot mixer audio playback`
      );
      audioPlaybackStatus = 'passed';
      godotMixerAudioStatus = 'passed';
    }
  }

  const claimsHostAudioPassed = Boolean(
    audioMeta && (audioMeta.hostAudioStatus === 'passed' || audioMeta.wechatHostAudioApiStatus === 'passed')
  );
  const hasHostAudioEvidenceLines = parsedAudio.csharpAudioEvents.length > 0
    || parsedAudio.hostAudioEvents.some(e => e.action === 'play' || e.action === 'load' || e.action === 'cb_play');
  const hasCSharpSourceHostLines = parsedAudio.hostAudioEvents.some(
    e => e.source === 'csharp-touch-start' || e.source === 'csharp-hud-zone'
  );
  const expectedPlayerInstanceId = touchChainResult?.playerInstanceId
    ?? resumeChainResult?.instanceIds?.MyCSharpNode
    ?? null;

  let hostAudioChainResult = null;
  if (isAudioProbeLog || claimsHostAudioPassed || hasHostAudioEvidenceLines || Boolean(audioMeta && audioMeta.requireHostAudioChain)) {
    const strictAudioGate = Boolean(isAudioProbeLog || claimsHostAudioPassed || (audioMeta && audioMeta.requireHostAudioChain));
    hostAudioChainResult = verifyHostAudioChain(lines, {
      requireCapabilities: isAudioProbeLog || Boolean(audioCapabilities),
      requireCSharpTrigger: strictAudioGate || parsedAudio.csharpAudioEvents.length > 0 || hasCSharpSourceHostLines,
      requireCallbacks: strictAudioGate,
      requireLifecycleTransitions: isAudioProbeLog || Boolean(audioMeta && audioMeta.requireLifecycleTransitions),
      requireInterruptionLifecycle: isAudioProbeLog || Boolean(audioMeta && audioMeta.requireInterruptionLifecycle),
      requireNoGestureBlock: isAudioProbeLog || Boolean(audioMeta && audioMeta.requireNoGestureBlock),
      requireFinalDestroy: isAudioProbeLog || Boolean(audioMeta && audioMeta.requireFinalDestroy),
      requireUnambiguousFirstTrigger: Boolean(
        (isAudioProbeLog && Number(wrapperOpts?.wrapperVersion) >= 5)
        || (audioMeta && audioMeta.requireUnambiguousFirstTrigger)
      ),
      disallowSimulatedSources: targetEnvironment !== 'wechat-devtools',
      expectedPlayerInstanceId,
      isEventInjection: isEventInjectionLog,
      allowPartialNonPassing: !strictAudioGate,
    });
  }

  if (isAudioProbeLog) {
    assert(parsedAudio.audioProbeMarker, 'Audio probe capture missing GODOTCSX_AUDIO_PROBE=PASS completion marker');
    assert.equal(parsedAudio.audioProbeMarker.kv.source, 'event-injection', `Unexpected audio probe source: ${parsedAudio.audioProbeMarker.kv.source}`);
    if (meta.runId) {
      assert.equal(parsedAudio.audioProbeMarker.kv.session, meta.runId, `Audio probe session '${parsedAudio.audioProbeMarker.kv.session}' mismatches runId '${meta.runId}'`);
    }
  }

  let wechatHostAudioApiCallStatus = hostAudioChainResult ? hostAudioChainResult.apiCallStatus : 'not_recorded';
  let wechatHostAudioCallbackStatus = hostAudioChainResult ? hostAudioChainResult.callbackStatus : 'not_recorded';
  let wechatHostAudioProgressStatus = hostAudioChainResult ? hostAudioChainResult.progressStatus : 'not_recorded';
  let wechatHostAudioApiStatus = 'not_recorded';
  if (hostAudioChainResult) {
    if (hostAudioChainResult.status === 'passed') {
      wechatHostAudioApiStatus = isEventInjectionLog || isAudioProbeLog ? 'event_injection_passed' : 'passed';
    } else {
      wechatHostAudioApiStatus = hostAudioChainResult.status;
    }
  } else if (audioCapabilities && audioCapabilities.hostAudioBackend === 'unavailable') {
    wechatHostAudioApiStatus = 'unavailable';
    wechatHostAudioApiCallStatus = 'unavailable';
    wechatHostAudioCallbackStatus = 'unavailable';
    wechatHostAudioProgressStatus = 'unavailable';
  } else if (claimsHostAudioPassed) {
    assert.fail('Metadata-only hostAudioStatus=passed cannot pass without verified C# -> host audio log chain');
  }

  // Strict human audible confirmation gate: NEVER satisfied by Dummy, API presence, callbacks, Worker, diagnostic/event-injection, or host-only logs!
  const effectiveRefTimeMs = Number.isFinite(referenceTimeMs) ? referenceTimeMs : Date.now();
  const humanConf = (meta.audibleConfirmation && typeof meta.audibleConfirmation === 'object')
    ? meta.audibleConfirmation
    : (audioMeta && audioMeta.humanAudibleConfirmation && typeof audioMeta.humanAudibleConfirmation === 'object'
      ? audioMeta.humanAudibleConfirmation
      : null);
  if (humanConf && humanConf.source !== undefined && humanConf.source !== null) {
    assert(
      humanConf.source === 'panel-button' || humanConf.source === 'operator-statement',
      `Unsupported audibleConfirmation.source: '${humanConf.source}'`
    );
  }
  const isOperatorStatementSource = Boolean(humanConf && humanConf.source === 'operator-statement');
  if (isOperatorStatementSource) {
    assert(
      !isDiagnosticLog && !isEventInjectionLog && !isAudioProbeLog,
      'Rejected operator-statement audible confirmation on automated/diagnostic/event-injection capture'
    );
    assert.strictEqual(
      humanConf.operatorConfirmed,
      true,
      'operator-statement audible confirmation requires explicit operatorConfirmed === true'
    );
    assert(
      typeof humanConf.heardAudio === 'boolean',
      'operator-statement audible confirmation requires boolean heardAudio'
    );
    assert(
      typeof humanConf.confirmedAt === 'string' && !isTemplatePlaceholder(humanConf.confirmedAt) && !Number.isNaN(Date.parse(humanConf.confirmedAt)),
      'operator-statement audible confirmation requires a valid ISO-8601 confirmedAt timestamp'
    );
    assert(
      typeof humanConf.cueDescription === 'string' && humanConf.cueDescription.trim().length > 0 && !isTemplatePlaceholder(humanConf.cueDescription),
      'operator-statement audible confirmation requires a non-empty operator cueDescription'
    );
    const confirmedMs = Date.parse(humanConf.confirmedAt);
    const capturedMs = Date.parse(meta.capturedAt);
    assert(
      Number.isFinite(capturedMs) && confirmedMs >= capturedMs,
      `Operator statement confirmedAt (${humanConf.confirmedAt}) predates record capturedAt (${meta.capturedAt})`
    );
    assert(
      confirmedMs <= effectiveRefTimeMs,
      `Operator statement confirmedAt (${humanConf.confirmedAt}) is later than import time (${new Date(effectiveRefTimeMs).toISOString()})`
    );
    assert.equal(
      parsedAudio.operatorAudibleEvents.length,
      0,
      'Refused operator-statement audible confirmation: record already contains on-screen GODOTCSX_OPERATOR_AUDIBLE marker; on-screen button decision takes precedence'
    );
    if (meta.panelChecklist && meta.panelChecklist.audibleDecision !== undefined && meta.panelChecklist.audibleDecision !== null) {
      assert.equal(
        meta.panelChecklist.audibleDecision,
        'pending',
        `Refused operator-statement audible confirmation: panelChecklist.audibleDecision is '${meta.panelChecklist.audibleDecision}', expected 'pending'`
      );
    }
    // Host audio chain must still pass completely (not relaxed for operator-statement!).
    assert(
      wechatHostAudioApiStatus === 'passed'
      && hostAudioChainResult
      && hostAudioChainResult.sceneTriggerCorrelationStatus === 'correlated'
      && hostAudioChainResult.playCallbackCount > 0,
      'operator-statement audible confirmation cannot pass without verified C#-triggered host audio playback and valid active-context onPlay callback in the same session log'
    );
  }
  let audibleHumanConfirmationStatus = 'blocked_pending_human_confirmation';
  if (humanConf) {
    if (humanConf.heardAudio === true || humanConf.status === 'confirmed' || humanConf.status === 'passed') {
      assert(
        !isDiagnosticLog && !isEventInjectionLog && !isAudioProbeLog,
        'Rejected audible confirmation claim on automated/diagnostic/event-injection capture: human audible confirmation requires real manual/device listening.'
      );
      assert.strictEqual(
        humanConf.operatorConfirmed,
        true,
        'Audible confirmation requires explicit operatorConfirmed === true'
      );
      assert(
        typeof humanConf.confirmedAt === 'string' && !isTemplatePlaceholder(humanConf.confirmedAt) && !Number.isNaN(Date.parse(humanConf.confirmedAt)),
        'Audible confirmation requires a valid ISO-8601 confirmedAt timestamp'
      );
      assert(
        typeof humanConf.cueDescription === 'string' && humanConf.cueDescription.trim().length > 0 && !isTemplatePlaceholder(humanConf.cueDescription),
        'Audible confirmation requires a non-empty operator cueDescription'
      );
      assert(
        wechatHostAudioApiStatus === 'passed'
        && hostAudioChainResult
        && hostAudioChainResult.sceneTriggerCorrelationStatus === 'correlated'
        && hostAudioChainResult.playCallbackCount > 0,
        'Audible confirmation cannot pass without verified C#-triggered host audio playback and valid active-context onPlay callback in the same session log'
      );
      audibleHumanConfirmationStatus = 'confirmed';
    } else if (humanConf.heardAudio === false && humanConf.operatorConfirmed === true) {
      assert(
        !isDiagnosticLog && !isEventInjectionLog && !isAudioProbeLog,
        'Rejected human audible report on automated/diagnostic/event-injection capture: operator listening confirmation only applies to real manual/device sessions.'
      );
      if (humanConf.confirmedAt !== undefined && humanConf.confirmedAt !== null) {
        assert(
          typeof humanConf.confirmedAt === 'string' && !isTemplatePlaceholder(humanConf.confirmedAt) && !Number.isNaN(Date.parse(humanConf.confirmedAt)),
          'Negative audible confirmation requires a valid ISO-8601 confirmedAt timestamp'
        );
      }
      // R7: Record operator "not heard" cleanly as failed while evaluating boot, touch, resume, and host audio API independently!
      audibleHumanConfirmationStatus = 'failed';
    }
  }

  // STAGE1-013 Manual Acceptance Panel Export validation (strict session, timeline, and operator decision gates).
  const isManualAcceptancePanel = meta.kind === 'manual-acceptance-panel-export' || parsedAudio.panelReadyMarkers.length > 0;
  assert(
    parsedAudio.panelReadyMarkers.length <= 1,
    `Cross-session log splicing detected: found ${parsedAudio.panelReadyMarkers.length} GODOTCSX_ACCEPTANCE_PANEL_READY markers`
  );
  if (isManualAcceptancePanel) {
    assert(
      !isDiagnosticLog && !isEventInjectionLog && !isAudioProbeLog,
      'Rejected manual acceptance panel export contaminated with diagnostic/event-injection markers'
    );
    if (parsedAudio.operatorAudibleEvents.length > 0) {
      const lastAud = parsedAudio.operatorAudibleEvents[parsedAudio.operatorAudibleEvents.length - 1];
      if (verifiedPackageIdentity && lastAud.session) {
        assert(
          lastAud.session === verifiedPackageIdentity.sessionId || lastAud.session === meta.runId,
          `GODOTCSX_OPERATOR_AUDIBLE session '${lastAud.session}' mismatches runtime session '${verifiedPackageIdentity.sessionId}'`
        );
      }
      assert(
        humanConf && typeof humanConf.heardAudio === 'boolean' && humanConf.operatorConfirmed === true,
        'Log contains GODOTCSX_OPERATOR_AUDIBLE but audibleConfirmation metadata is missing or unconfirmed'
      );
      const expectedHeard = lastAud.heard === 'yes';
      assert.equal(
        humanConf.heardAudio,
        expectedHeard,
        `Contradiction between GODOTCSX_OPERATOR_AUDIBLE (heard=${lastAud.heard}) and audibleConfirmation.heardAudio (${humanConf.heardAudio})`
      );
    }
    if (targetEnvironment === 'android-device') {
      assert(
        humanConf && humanConf.operatorConfirmed === true && typeof humanConf.heardAudio === 'boolean',
        'Manual acceptance panel export missing explicit operator audible conclusion ([听到了]/[没听到]) cannot enter android-device slot'
      );
      if (!isOperatorStatementSource) {
        assert(
          parsedAudio.operatorAudibleEvents.length >= 1,
          'Manual acceptance panel export for android-device must contain a matching GODOTCSX_OPERATOR_AUDIBLE marker from the on-screen button'
        );
      }
    }
  }

  let resolvedAudibleConfirmation = null;
  let audibleConfirmationSource = null;
  if (humanConf && (audibleHumanConfirmationStatus === 'confirmed' || audibleHumanConfirmationStatus === 'failed')) {
    audibleConfirmationSource = isOperatorStatementSource
      ? 'operator-statement'
      : (isManualAcceptancePanel && parsedAudio.operatorAudibleEvents.length > 0
        ? 'panel-button'
        : (humanConf.source || null));
    resolvedAudibleConfirmation = {
      heardAudio: Boolean(humanConf.heardAudio),
      operatorConfirmed: Boolean(humanConf.operatorConfirmed),
      confirmedAt: humanConf.confirmedAt || null,
      cueDescription: humanConf.cueDescription || null,
      source: audibleConfirmationSource,
    };
  }

  // Interactive event-injection probe must emit matching completion marker AFTER the final touch & lifecycle events.
  if (isInteractiveProbeCapture || isEventInjectionLog) {
    const expectedCycles = Math.max(1, Number((wrapperOpts && wrapperOpts.probeCycles) || (hookReadyEntries[0]?.kv?.probeCycles) || 3));
    const completionMatches = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('GODOTCSX_EVENT_INJECTION_PROBE=PASS')) {
        completionMatches.push({ lineIndex: i, kv: parseKvTokens(lines[i].slice(lines[i].indexOf('GODOTCSX_EVENT_INJECTION_PROBE=PASS'))) });
      }
    }
    assert.equal(
      completionMatches.length,
      1,
      `Interactive probe must emit exactly one GODOTCSX_EVENT_INJECTION_PROBE=PASS completion marker (found ${completionMatches.length})`
    );
    const comp = completionMatches[0];
    assert.equal(comp.kv.source, 'event-injection', `Unexpected probe completion source: ${comp.kv.source}`);
    assert.equal(Number(comp.kv.cycles), expectedCycles, `Probe completion cycles=${comp.kv.cycles} mismatches expected ${expectedCycles}`);
    if (batchProbe || (comp.kv.session !== undefined && meta.runId)) {
      assert.equal(comp.kv.session, meta.runId, `Probe completion session '${comp.kv.session}' mismatches runId '${meta.runId}'`);
    }
    const lastTouchLineIdx = parsedTimeline.hudFeedbacks[parsedTimeline.hudFeedbacks.length - 1].lineIndex;
    const lastLifecycleLineIdx = parsedTimeline.hostLifecycles[parsedTimeline.hostLifecycles.length - 1].lineIndex;
    assert(
      comp.lineIndex > lastTouchLineIdx && comp.lineIndex > lastLifecycleLineIdx,
      `Probe completion marker@${comp.lineIndex} appeared before final touch@${lastTouchLineIdx} or lifecycle@${lastLifecycleLineIdx}`
    );
  }

  const requireStartupTimeline = Boolean(
    Number(meta.schema) >= 2
    || wrapperOpts
    || (meta.startupEvidence && meta.startupEvidence.requireTimeline)
    || parsedTimeline.startupTimeline
  );
  let startupTimelineResult = null;
  if (requireStartupTimeline) {
    startupTimelineResult = verifyStartupTimeline(lines, { requireTimeline: true });
    if (wrapperOpts && wrapperOpts.startupMode) {
      assert.equal(
        startupTimelineResult.startupMode,
        wrapperOpts.startupMode,
        `Startup timeline startupMode '${startupTimelineResult.startupMode}' mismatches diagnosticWrapperOptions '${wrapperOpts.startupMode}'`
      );
    }
  }

  let touchStatus = 'not_recorded';
  let touchSource = touchChainResult ? touchChainResult.dominantSource : null;
  if (claimsTouchPassed) {
    assert(
      touchChainResult && touchChainResult.status === 'passed',
      'Metadata-only touchEvidence cannot pass without verified host -> Godot -> C# scene response chain in console lines'
    );
    touchStatus = touchChainResult.dominantSource === 'event-injection' ? 'event_injection_passed' : 'passed';
    touchSource = touchEvidence.source || touchChainResult.dominantSource;
  } else if (touchChainResult && touchChainResult.status === 'passed') {
    touchStatus = touchChainResult.dominantSource === 'event-injection' ? 'event_injection_passed' : 'passed';
  }

  let backgroundResumeStatus = 'not_recorded';
  let backgroundResumeSource = resumeChainResult ? resumeChainResult.dominantSource : null;
  if (claimsLifecyclePassed) {
    assert(
      resumeChainResult && resumeChainResult.status === 'passed',
      'Metadata-only lifecycleEvidence cannot pass without verified hide -> focus_out -> show -> focus_in -> post-resume script frame chain in console lines'
    );
    backgroundResumeStatus = resumeChainResult.dominantSource === 'event-injection' ? 'event_injection_passed' : 'passed';
    backgroundResumeSource = lifecycleEvidence.source || resumeChainResult.dominantSource;
  } else if (resumeChainResult && resumeChainResult.status === 'passed') {
    backgroundResumeStatus = resumeChainResult.dominantSource === 'event-injection' ? 'event_injection_passed' : 'passed';
  }

  // Record explicit checklist gaps for manual/physical sessions (never inflate partial manual checks into full checklist pass).
  const manualChecklistGaps = [];
  if (!isDiagnosticLog && !isEventInjectionLog) {
    if (!touchChainResult) manualChecklistGaps.push('touch_interaction_not_recorded');
    else {
      if (!touchChainResult.sawPrimarySwitch) manualChecklistGaps.push('multi_touch_primary_switch_not_observed');
      if (touchChainResult.totalCancels === 0) manualChecklistGaps.push('touchcancel_not_observed');
    }
    if (!resumeChainResult) manualChecklistGaps.push('background_resume_not_recorded');
    else {
      if (resumeChainResult.completedCycles < 3) manualChecklistGaps.push(`resume_cycles_lt_3:${resumeChainResult.completedCycles}`);
      if (resumeChainResult.holdTouchCancelCount < 1) manualChecklistGaps.push('hold_touch_cancel_on_hide_not_observed');
    }
    if (!hostAudioChainResult || hostAudioChainResult.status !== 'passed') {
      manualChecklistGaps.push(`host_audio_not_passed:${wechatHostAudioApiStatus}`);
    } else {
      if (hostAudioChainResult.progressStatus !== 'passed') manualChecklistGaps.push('audio_timeupdate_progress_not_observed');
      if (hostAudioChainResult.firstTriggerTimingStatus !== 'measured') {
        manualChecklistGaps.push(`first_trigger_timing_${hostAudioChainResult.firstTriggerTimingStatus}`);
      }
    }
    if (audibleHumanConfirmationStatus === 'failed') {
      manualChecklistGaps.push('human_audible_confirmation_failed');
    } else if (audibleHumanConfirmationStatus !== 'confirmed') {
      manualChecklistGaps.push('human_audible_confirmation_pending');
    }
  }

  // 11. Memory in MB — explicitly separate baseline-only memory from periodic runtime sampling!
  const memoryBaselineValues = lines
    .map(line => { const m = line.match(/GODOTCSX_MEMORY_BASELINE=(\d+)/); return m ? Number(m[1]) : null; })
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const memoryPeriodicSamples = lines
    .map(line => { const m = line.match(/GODOTCSX_MEMORY_SAMPLE=(\d+)/); return m ? Number(m[1]) : null; })
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const memoryBenchmarkValues = lines
    .map(line => { const m = line.match(/GODOTCSX_MEMORY_BENCHMARK=(\d+)/); return m ? Number(m[1]) : null; })
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const allWasmMemValues = [...memoryBaselineValues, ...memoryPeriodicSamples, ...memoryBenchmarkValues];
  const memoryBaselineBytes = memoryBaselineValues.length ? Math.max(...memoryBaselineValues) : 0;
  const memoryPeriodicPeakBytes = memoryPeriodicSamples.length ? Math.max(...memoryPeriodicSamples) : 0;
  const peakWasmMemoryBytes = allWasmMemValues.length ? Math.max(...allWasmMemValues) : 0;
  const memoryBaselineMB = memoryBaselineBytes > 0 ? bytesToMB(memoryBaselineBytes, 3) : null;
  const memoryPeriodicPeakMB = memoryPeriodicPeakBytes > 0 ? bytesToMB(memoryPeriodicPeakBytes, 3) : null;
  const peakWasmMemoryMB = peakWasmMemoryBytes > 0 ? bytesToMB(peakWasmMemoryBytes, 3) : null;
  const platformMemoryMB = typeof meta.platformMemoryMB === 'number' && Number.isFinite(meta.platformMemoryMB)
    ? Number(meta.platformMemoryMB.toFixed(3))
    : null;

  return {
    status: 'passed',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    verifiedAt: new Date().toISOString(),
    targetEnvironment,
    variant,
    moduleProfile: preflight.moduleProfile,
    capturedAt: meta.capturedAt,
    runId: meta.runId || null,
    devtoolsVersion: meta.devtoolsVersion || (meta.automatorToolInfo && meta.automatorToolInfo.version) || null,
    deviceInfo: meta.deviceInfo || null,
    baseLibVersion: meta.baseLibVersion || null,
    sourcePackageFingerprint: preflight.packageFingerprint,
    runtimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
    packageIdentity: verifiedPackageIdentity,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    captureKind: effectiveCaptureKind,
    completionStatus: meta.completionStatus || 'complete',
    diagnosticDiskVerified,
    realHostMarkerCount: REAL_MINIGAME_HOST_MARKERS.length,
    chromeSimulationOnlyMarkersExcluded: CHROME_SIMULATION_ONLY_MARKERS,
    stage1RequiredMarkerCount: requiredStage1.length,
    supplementalMarkerCount: supplementalRequired.length,
    fatalCount: 0,
    runtimeAot,
    nativeEntryVerified,
    bootStatus: 'passed',
    audioDriver,
    audioPlaybackStatus,
    godotMixerAudioStatus,
    wechatHostAudioApiCallStatus,
    wechatHostAudioCallbackStatus,
    wechatHostAudioProgressStatus,
    wechatHostAudioApiStatus,
    audibleHumanConfirmationStatus,
    audibleConfirmationSource,
    audibleConfirmation: resolvedAudibleConfirmation,
    firstTriggerTimingStatus: hostAudioChainResult ? hostAudioChainResult.firstTriggerTimingStatus : 'not_measured',
    firstTriggerApiLatencyMs: hostAudioChainResult ? hostAudioChainResult.firstTriggerApiLatencyMs : null,
    retriggerApiLatencyMs: hostAudioChainResult ? hostAudioChainResult.retriggerApiLatencyMs : null,
    audioCapabilities,
    hostAudioChain: hostAudioChainResult,
    touchStatus,
    touchSource,
    touchChain: touchChainResult,
    resumeStatus: backgroundResumeStatus,
    backgroundResumeStatus,
    backgroundResumeSource,
    resumeChain: resumeChainResult,
    manualChecklistGaps,
    startupTimeline: startupTimelineResult,
    dataPatch: parseDataPatchLog(lines),
    memoryBaselineMB,
    memoryPeriodicSampleCount: memoryPeriodicSamples.length,
    memoryPeriodicPeakMB,
    periodicMemorySamplingObserved: memoryPeriodicSamples.length > 0,
    peakWasmMemoryBytes: peakWasmMemoryBytes || null,
    peakWasmMemoryMB,
    platformMemoryMB,
  };
}

function parseKvTokens(line) {
  const out = {};
  const parts = String(line).trim().split(/\s+/);
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }
  return out;
}

function parsePair(text) {
  if (!text || !text.includes(',')) return null;
  const [a, b] = text.split(',').map(Number);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return [a, b];
}

function parseDimPair(text) {
  if (!text || !text.includes('x')) return null;
  const parts = String(text).split('x');
  if (parts.length !== 2) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return [a, b];
}

function parseBatchTag(text) {
  if (!text) return null;
  const m = String(text).match(/^(\d+):(\d+)\/(\d+)$/);
  if (!m) return null;
  return { batchId: Number(m[1]), index: Number(m[2]), size: Number(m[3]) };
}

function parseTouchAndLifecycleTimeline(lines) {
  const hostTouches = [];
  const godotInputs = [];
  const csharpTouches = [];
  const hudFeedbacks = [];
  const hostLifecycles = [];
  const godotWindowEvents = [];
  const csharpLifecycles = [];
  const postResumeFrames = [];
  let audioDriver = null;
  let startupTimeline = null;

  for (let i = 0; i < lines.length; i++) {
    const line = String(lines[i] || '');
    if (line.includes('GODOTCSX_HOST_TOUCH ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_HOST_TOUCH ')));
      hostTouches.push({
        lineIndex: i,
        seq: Number(kv.seq),
        phase: kv.phase,
        source: kv.source,
        id: Number(kv.id),
        css: parsePair(kv.css),
        canvas: parsePair(kv.canvas),
        dpr: kv.dpr || null,
        dprPair: parseDimPair(kv.dpr),
        active: Number(kv.active),
        primary: Number(kv.primary),
        batch: parseBatchTag(kv.batch),
        reason: kv.reason || 'platform',
      });
    } else if (line.includes('GODOTCSX_GODOT_INPUT ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_GODOT_INPUT ')));
      godotInputs.push({
        lineIndex: i,
        type: kv.type,
        phase: kv.phase,
        rawPhase: kv.raw_phase || kv.phase,
        index: Number(kv.index),
        pressed: kv.pressed !== undefined ? kv.pressed === '1' : null,
        canceled: kv.canceled !== undefined ? kv.canceled === '1' : null,
        hostCanceled: kv.host_canceled !== undefined ? kv.host_canceled === '1' : null,
        cancelReason: kv.cancel_reason || null,
        pos: parsePair(kv.pos),
        rel: parsePair(kv.rel),
      });
    } else if (line.includes('GODOTCSX_CSHARP_TOUCH ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_CSHARP_TOUCH ')));
      csharpTouches.push({
        lineIndex: i,
        script: kv.script,
        instance: Number(kv.instance),
        frame: Number(kv.frame),
        phase: kv.phase,
        cancelReason: kv.cancel_reason || null,
        index: Number(kv.index),
        pos: parsePair(kv.pos),
        engineRel: parsePair(kv.engine_rel || kv.rel),
        touchDelta: parsePair(kv.touch_delta),
        nodePos: parsePair(kv.node_pos),
        active: Number(kv.active),
        primary: Number(kv.primary),
        starts: Number(kv.starts),
        moves: Number(kv.moves),
        ends: Number(kv.ends),
        cancels: kv.cancels !== undefined ? Number(kv.cancels) : null,
        postResumeStarts: Number(kv.post_resume_starts),
      });
    } else if (line.includes('GODOTCSX_HUD_TOUCH_FEEDBACK ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_HUD_TOUCH_FEEDBACK ')));
      hudFeedbacks.push({
        lineIndex: i,
        script: kv.script,
        instance: Number(kv.instance),
        frame: Number(kv.frame),
        phase: kv.phase,
        cancelReason: kv.cancel_reason || null,
        size: kv.size || null,
        sizePair: parseDimPair(kv.size),
        active: Number(kv.active),
        touches: Number(kv.touches),
        completedTaps: kv.completed_taps !== undefined ? Number(kv.completed_taps) : null,
        cancels: kv.cancels !== undefined ? Number(kv.cancels) : null,
      });
    } else if (line.includes('GODOTCSX_HOST_LIFECYCLE ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_HOST_LIFECYCLE ')));
      hostLifecycles.push({
        lineIndex: i,
        seq: Number(kv.seq),
        phase: kv.phase,
        cycle: Number(kv.cycle),
        source: kv.source,
        visibility: kv.visibility,
        hidden: kv.hidden === 'true',
        canceledTouches: kv.canceled_touches !== undefined ? Number(kv.canceled_touches) : null,
        activeAfter: kv.active_after !== undefined ? Number(kv.active_after) : (kv.active_touches !== undefined ? Number(kv.active_touches) : null),
      });
    } else if (line.includes('GODOTCSX_GODOT_WINDOW_EVENT=')) {
      const m = line.match(/GODOTCSX_GODOT_WINDOW_EVENT=(focus_out|focus_in)\s+what=(\d+)/);
      if (m) godotWindowEvents.push({ lineIndex: i, phase: m[1], what: Number(m[2]) });
    } else if (line.includes('GODOTCSX_CSHARP_LIFECYCLE ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_CSHARP_LIFECYCLE ')));
      csharpLifecycles.push({
        lineIndex: i,
        script: kv.script,
        instance: Number(kv.instance),
        phase: kv.phase,
        cycle: Number(kv.cycle),
        frame: Number(kv.frame),
        activeTouches: kv.active_touches !== undefined ? Number(kv.active_touches) : null,
      });
    } else if (line.includes('GODOTCSX_CSHARP_POST_RESUME_FRAME ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_CSHARP_POST_RESUME_FRAME ')));
      postResumeFrames.push({
        lineIndex: i,
        script: kv.script,
        instance: Number(kv.instance),
        cycle: Number(kv.cycle),
        frame: Number(kv.frame),
        postResumeFrames: Number(kv.post_resume_frames),
      });
    } else if (line.includes('GODOTCSX_AUDIO_DRIVER=name=')) {
      const m = line.match(/GODOTCSX_AUDIO_DRIVER=name=([^\s]+)/);
      if (m) audioDriver = m[1];
    } else if (line.includes('GODOTCSX_STARTUP_TIMELINE=')) {
      const raw = line.slice(line.indexOf('GODOTCSX_STARTUP_TIMELINE=') + 'GODOTCSX_STARTUP_TIMELINE='.length);
      try { startupTimeline = JSON.parse(raw); } catch {}
    }
  }

  return {
    hostTouches,
    godotInputs,
    csharpTouches,
    hudFeedbacks,
    hostLifecycles,
    godotWindowEvents,
    csharpLifecycles,
    postResumeFrames,
    audioDriver,
    startupTimeline,
  };
}

function verifyTouchSceneChain(lines, {
  expectedInputSource = null,
  requireBatchedProbe = false,
  requireAllPhases = true,
  requirePrimarySwitch = false,
  disallowSimulatedSources = false,
} = {}) {
  const parsed = parseTouchAndLifecycleTimeline(lines);
  const { hostTouches, godotInputs, csharpTouches, hudFeedbacks } = parsed;

  assert(hostTouches.length > 0, 'Missing GODOTCSX_HOST_TOUCH events');
  assert(godotInputs.length > 0, 'Host touch callbacks alone cannot pass: missing GODOTCSX_GODOT_INPUT engine events');
  assert(csharpTouches.length > 0, 'Host/Godot input alone cannot pass: missing GODOTCSX_CSHARP_TOUCH scene response events');
  assert(hudFeedbacks.length > 0, 'Missing GODOTCSX_HUD_TOUCH_FEEDBACK visual HUD response events');

  assert(hostTouches.every(t => t.source), 'HOST_TOUCH events must declare explicit input source');
  const sources = [...new Set(hostTouches.map(t => t.source))];
  if (disallowSimulatedSources) {
    assert(
      !sources.some(s => s === 'event-injection' || s === 'chrome-worker-simulation'),
      `Rejected simulated/event-injection touch source (${sources.join(', ')}) for physical target`
    );
  }
  if (expectedInputSource === 'manual-touch') {
    assert(
      !sources.some(s => s === 'event-injection' || s === 'automation' || s === 'chrome-worker-simulation'),
      `Rejected non-manual touch source (${sources.join(', ')}) masquerading as manual-touch`
    );
  } else if (expectedInputSource === 'automation') {
    assert(
      !sources.some(s => s === 'event-injection' || s === 'chrome-worker-simulation'),
      `Rejected simulated/event-injection touch source (${sources.join(', ')}) masquerading as automation`
    );
  } else if (expectedInputSource === 'event-injection' || expectedInputSource === 'chrome-worker-simulation') {
    assert(
      sources.every(s => s === expectedInputSource),
      `Expected ${expectedInputSource} touch source, got (${sources.join(', ')})`
    );
  }

  if (requireBatchedProbe) {
    let first = 0;
    let batchId = 0;
    while (first < hostTouches.length) {
      const h = hostTouches[first];
      assert(h.batch && h.batch.size > 0 && first + h.batch.size <= hostTouches.length, `Incomplete touch batch at seq=${h.seq}`);
      batchId++;
      const ids = new Set();
      for (let j = 0; j < h.batch.size; j++) {
        const t = hostTouches[first + j];
        assert(t.batch && t.batch.batchId === batchId && t.batch.index === j + 1 && t.batch.size === h.batch.size
          && t.phase === h.phase && t.reason === h.reason && !ids.has(t.id), `Invalid touch batch at seq=${t.seq}`);
        ids.add(t.id);
      }
      first += h.batch.size;
    }
  }

  // Strictly monotonic host sequence and CSS * DPR = canvas validation on every host touch event.
  for (let i = 0; i < hostTouches.length; i++) {
    const h = hostTouches[i];
    assert.equal(h.seq, i + 1, `Out-of-order or missing HOST_TOUCH sequence: expected seq=${i + 1}, got seq=${h.seq}`);
    assert(h.css, `HOST_TOUCH seq=${h.seq} missing CSS coordinates`);
    assert(h.canvas, `HOST_TOUCH seq=${h.seq} missing scaled canvas coordinates`);
    assert(h.dprPair && h.dprPair[0] > 0 && h.dprPair[1] > 0, `HOST_TOUCH seq=${h.seq} has invalid DPR '${h.dpr}' (must be > 0)`);
    const expectedCanvasX = h.css[0] * h.dprPair[0];
    const expectedCanvasY = h.css[1] * h.dprPair[1];
    assert(
      Math.abs(expectedCanvasX - h.canvas[0]) <= 1.5 && Math.abs(expectedCanvasY - h.canvas[1]) <= 1.5,
      `CSS*DPR scaling mismatch at seq=${h.seq}: css=${h.css} * dpr=${h.dprPair} != canvas=${h.canvas}`
    );
  }

  // R2: Godot 4.6.2 enables Input.use_accumulated_input by default, which coalesces consecutive
  // same-index screen_drag (move) events within a single frame. Godot -> C# -> HUD MUST still be
  // strictly 1:1, and start/end/cancel MUST remain strictly 1:1 across all four layers.
  assert(
    godotInputs.length > 0 && godotInputs.length <= hostTouches.length,
    `Invalid Godot input count (${godotInputs.length}) for host touch count (${hostTouches.length})`
  );
  assert.equal(
    csharpTouches.length,
    godotInputs.length,
    `Touch event count mismatch between Godot input (${godotInputs.length}) and C# MyCSharpNode (${csharpTouches.length}) — dropped or duplicate trigger detected`
  );
  assert.equal(
    hudFeedbacks.length,
    godotInputs.length,
    `Touch event count mismatch between Godot input (${godotInputs.length}) and C# HudPanelNode (${hudFeedbacks.length}) — dropped or duplicate trigger detected`
  );

  const hostStartCount = hostTouches.filter(t => t.phase === 'start').length;
  const hostEndCount = hostTouches.filter(t => t.phase === 'end').length;
  const hostCancelCount = hostTouches.filter(t => t.phase === 'cancel').length;
  const godotStartCount = godotInputs.filter(g => g.type === 'screen_touch' && g.pressed === true).length;
  const godotReleaseCount = godotInputs.filter(g => g.type === 'screen_touch' && g.pressed === false).length;
  assert.equal(
    godotStartCount,
    hostStartCount,
    `Non-move start count mismatch between host (${hostStartCount}) and Godot (${godotStartCount})`
  );
  assert.equal(
    godotReleaseCount,
    hostEndCount + hostCancelCount,
    `Non-move end/cancel count mismatch between host (${hostEndCount + hostCancelCount}) and Godot (${godotReleaseCount})`
  );

  const playerInstanceId = csharpTouches[0].instance;
  const hudInstanceId = hudFeedbacks[0].instance;
  let prevStarts = 0;
  let prevEnds = 0;
  let prevCancels = 0;
  let prevHudCompletedTaps = 0;
  let prevHudCancels = 0;
  let sawMultiTouch = false;
  let sawPrimarySwitch = false;
  let sawBatchedStart = false;
  let sawBatchedCancel = false;
  let cancelDistinguishedInManaged = false;
  let coalescedDragGroupCount = 0;
  let coalescedHostMoveCount = 0;
  let prevPrimary = -1;
  let prevActive = 0;
  const activeTouchLastCanvas = new Map();

  let hIdx = 0;
  for (let i = 0; i < godotInputs.length; i++) {
    assert(hIdx < hostTouches.length, `Godot input #${i} has no remaining host touch event (host exhausted at ${hIdx}/${hostTouches.length})`);
    const firstH = hostTouches[hIdx];
    const g = godotInputs[i];
    const c = csharpTouches[i];
    const u = hudFeedbacks[i];

    let groupEnd = hIdx;
    if (firstH.phase === 'move') {
      assert.equal(g.type, 'screen_drag', `seq=${firstH.seq} move must reach Godot as screen_drag (got ${g.type})`);
      assert.equal(g.index, firstH.id, `Touch identifier mismatch at seq=${firstH.seq}: host id=${firstH.id}, godot index=${g.index}`);
      let maxEnd = hIdx;
      while (maxEnd + 1 < hostTouches.length) {
        const nextH = hostTouches[maxEnd + 1];
        if (nextH.phase !== 'move' || nextH.id !== firstH.id) break;
        if (nextH.lineIndex >= g.lineIndex) break;
        maxEnd++;
      }
      // If consecutive Godot drags exist for the same touch ID (e.g., queued frames), match the
      // earliest move whose position equals g.pos while leaving moves for the next drag.
      const nextG = godotInputs[i + 1];
      if (maxEnd > hIdx && nextG && nextG.type === 'screen_drag' && nextG.index === firstH.id && g.pos) {
        let matchedSplit = -1;
        for (let k = hIdx; k < maxEnd; k++) {
          const cand = hostTouches[k];
          if (Math.abs(g.pos[0] - cand.canvas[0]) <= 1.5 && Math.abs(g.pos[1] - cand.canvas[1]) <= 1.5) {
            matchedSplit = k;
            break;
          }
        }
        groupEnd = matchedSplit >= 0 ? matchedSplit : maxEnd;
      } else {
        groupEnd = maxEnd;
      }
      if (groupEnd > hIdx) {
        coalescedDragGroupCount++;
        coalescedHostMoveCount += (groupEnd - hIdx);
      }
    }

    const group = hostTouches.slice(hIdx, groupEnd + 1);
    const h = group[group.length - 1];
    hIdx = groupEnd + 1;

    assert(firstH.lineIndex < g.lineIndex && h.lineIndex < g.lineIndex && g.lineIndex < c.lineIndex && c.lineIndex < u.lineIndex,
      `Out-of-order touch pipeline at seq=${h.seq}: host@${firstH.lineIndex}..${h.lineIndex} godot@${g.lineIndex} csharp@${c.lineIndex} hud@${u.lineIndex}`);
    assert.equal(g.index, h.id, `Touch identifier mismatch at seq=${h.seq}: host id=${h.id}, godot index=${g.index}`);
    assert.equal(c.index, h.id, `Touch identifier mismatch at seq=${h.seq}: host id=${h.id}, csharp index=${c.index}`);
    assert.equal(c.instance, playerInstanceId, `Unexpected MyCSharpNode re-instantiation during touch sequence (expected instance=${playerInstanceId}, got ${c.instance})`);
    assert.equal(u.instance, hudInstanceId, `Unexpected HudPanelNode re-instantiation during touch sequence (expected instance=${hudInstanceId}, got ${u.instance})`);

    // Coordinate correlation: for coalesced move groups, Godot drag pos MUST match the LAST host move in the group.
    assert(g.pos && Math.abs(g.pos[0] - h.canvas[0]) <= 1.5 && Math.abs(g.pos[1] - h.canvas[1]) <= 1.5,
      `Coordinate scaling mismatch at seq=${h.seq}: host canvas=${h.canvas} vs godot pos=${g.pos}`);
    assert.equal(c.active, h.active, `Active touch count mismatch at seq=${h.seq}: host=${h.active}, csharp=${c.active}`);
    assert.equal(u.active, h.active, `Active touch count mismatch at seq=${h.seq}: host=${h.active}, hud=${u.active}`);
    assert.equal(c.primary, h.primary, `Primary touch mismatch at seq=${h.seq}: host=${h.primary}, csharp=${c.primary}`);

    // Strict HUD size & feedback verification (width reflects pressed/idle; height reflects tap/cancel state).
    assert(u.sizePair && u.sizePair[0] > 0 && u.sizePair[1] > 0, `Invalid HUD feedback size '${u.size}' at seq=${h.seq} (must be positive WxH)`);
    const expectedHudWidth = h.active > 0 ? 280 : 320;
    assert.equal(
      u.sizePair[0],
      expectedHudWidth,
      `HUD width mismatch at seq=${h.seq}: got ${u.sizePair[0]} expected ${expectedHudWidth} (active=${h.active})`
    );
    const hasManagedCancelSemantics = c.cancels !== null && u.cancels !== null && u.completedTaps !== null;
    if (requireBatchedProbe) assert(hasManagedCancelSemantics, `Missing managed cancel counters at seq=${h.seq}`);
    if (hasManagedCancelSemantics) {
      assert.equal(c.phase, h.phase, `Managed MyCSharpNode phase mismatch at seq=${h.seq}: host=${h.phase}, csharp=${c.phase}`);
      assert.equal(u.phase, h.phase, `Managed HudPanelNode phase mismatch at seq=${h.seq}: host=${h.phase}, hud=${u.phase}`);
      const expectedHudHeight = h.phase === 'cancel'
        ? 96
        : (h.active > 0 ? 96 + (u.touches % 4) * 12 : 96 + (u.completedTaps % 4) * 12);
      assert.equal(
        u.sizePair[1],
        expectedHudHeight,
        `HUD height mismatch at seq=${h.seq}: got ${u.sizePair[1]} expected ${expectedHudHeight} (phase=${h.phase}, active=${h.active}, touches=${u.touches}, completed_taps=${u.completedTaps})`
      );
    } else {
      const expectedLegacyHeight = 96 + (u.touches % 4) * 12;
      assert.equal(
        u.sizePair[1],
        expectedLegacyHeight,
        `HUD height mismatch at seq=${h.seq}: got ${u.sizePair[1]} expected ${expectedLegacyHeight} (touches=${u.touches})`
      );
    }

    if (h.phase === 'start') {
      assert.equal(g.type, 'screen_touch', `seq=${h.seq} start must reach Godot as screen_touch`);
      assert.equal(g.pressed, true, `seq=${h.seq} start must have pressed=1`);
      assert.equal(c.starts, prevStarts + 1, `Duplicate or missing start trigger at seq=${h.seq}: starts=${c.starts}, expected=${prevStarts + 1}`);
      prevStarts = c.starts;
      if (h.id === h.primary) {
        assert(c.nodePos && Math.abs(c.nodePos[0] - h.canvas[0]) <= 1.5 && Math.abs(c.nodePos[1] - h.canvas[1]) <= 1.5,
          `C# MyCSharpNode SetPosition did not track primary touch start at seq=${h.seq}: node_pos=${c.nodePos} vs canvas=${h.canvas}`);
      }
      activeTouchLastCanvas.set(h.id, h.canvas);
      if (h.batch && h.batch.size >= 2) sawBatchedStart = true;
    } else if (h.phase === 'move') {
      assert.equal(g.type, 'screen_drag', `seq=${h.seq} move must reach Godot as screen_drag`);
      assert.equal(c.starts, prevStarts, `Touch move must not double-trigger start count at seq=${h.seq}`);
      const prevCanvas = activeTouchLastCanvas.get(h.id);
      if (requireBatchedProbe) assert(c.touchDelta && prevCanvas, `Missing per-touch displacement or prior position at seq=${h.seq}`);
      // Validate cumulative displacement using C# touch_delta (NOT Godot rel, which indexes changedTouches on web).
      if (c.touchDelta && prevCanvas) {
        const expectedDx = h.canvas[0] - prevCanvas[0];
        const expectedDy = h.canvas[1] - prevCanvas[1];
        assert(
          Math.abs(c.touchDelta[0] - expectedDx) <= 1.5 && Math.abs(c.touchDelta[1] - expectedDy) <= 1.5,
          `Per-touch displacement mismatch at seq=${h.seq} id=${h.id}: touch_delta=${c.touchDelta} vs expected=[${expectedDx},${expectedDy}] (cumulative groupSize=${group.length})`
        );
      }
      if (h.id === h.primary) {
        assert(c.nodePos && Math.abs(c.nodePos[0] - h.canvas[0]) <= 1.5 && Math.abs(c.nodePos[1] - h.canvas[1]) <= 1.5,
          `C# MyCSharpNode SetPosition did not track primary touch move at seq=${h.seq}: node_pos=${c.nodePos} vs canvas=${h.canvas}`);
      }
      activeTouchLastCanvas.set(h.id, h.canvas);
    } else {
      assert.equal(g.type, 'screen_touch', `seq=${h.seq} ${h.phase} must reach Godot as screen_touch`);
      assert.equal(g.pressed, false, `seq=${h.seq} ${h.phase} must have pressed=0`);
      assert.equal(c.starts, prevStarts, `Touch ${h.phase} must not increment start count at seq=${h.seq}`);
      activeTouchLastCanvas.delete(h.id);
      if (hasManagedCancelSemantics) {
        if (h.phase === 'cancel') {
          cancelDistinguishedInManaged = true;
          assert.equal(g.hostCanceled, true, `seq=${h.seq} cancel must propagate host_canceled=1 to MonoWasmHost`);
          assert.equal(g.cancelReason, h.reason, `seq=${h.seq} Godot cancel_reason '${g.cancelReason}' mismatches host reason '${h.reason}'`);
          assert.equal(c.cancelReason, h.reason, `seq=${h.seq} C# MyCSharpNode cancel_reason '${c.cancelReason}' mismatches host reason '${h.reason}'`);
          assert.equal(u.cancelReason, h.reason, `seq=${h.seq} C# HudPanelNode cancel_reason '${u.cancelReason}' mismatches host reason '${h.reason}'`);
          assert.equal(c.cancels, prevCancels + 1, `seq=${h.seq} cancel must increment MyCSharpNode cancels`);
          assert.equal(c.ends, prevEnds, `seq=${h.seq} cancel must NOT increment MyCSharpNode normal ends`);
          assert.equal(u.cancels, prevHudCancels + 1, `seq=${h.seq} cancel must increment HudPanelNode cancels`);
          assert.equal(u.completedTaps, prevHudCompletedTaps, `seq=${h.seq} cancel must NOT increment HudPanelNode completed_taps`);
          prevCancels = c.cancels;
          prevHudCancels = u.cancels;
          if (h.batch && h.batch.size >= 2) sawBatchedCancel = true;
        } else {
          assert.notEqual(g.hostCanceled, true, `seq=${h.seq} normal end must have host_canceled=0`);
          assert.equal(c.ends, prevEnds + 1, `seq=${h.seq} normal end must increment MyCSharpNode ends`);
          assert.equal(c.cancels, prevCancels, `seq=${h.seq} normal end must NOT increment MyCSharpNode cancels`);
          assert.equal(u.completedTaps, prevHudCompletedTaps + 1, `seq=${h.seq} normal end must increment HudPanelNode completed_taps`);
          assert.equal(u.cancels, prevHudCancels, `seq=${h.seq} normal end must NOT increment HudPanelNode cancels`);
          prevEnds = c.ends;
          prevHudCompletedTaps = u.completedTaps;
        }
      }
    }

    for (const gh of group) {
      if (gh.active >= 2) sawMultiTouch = true;
      if (prevActive >= 2 && gh.active >= 1 && prevPrimary >= 0 && gh.primary >= 0 && gh.primary !== prevPrimary && c.primary === gh.primary) {
        sawPrimarySwitch = true;
      }
      prevPrimary = gh.primary;
      prevActive = gh.active;
    }
  }

  assert.equal(
    hIdx,
    hostTouches.length,
    `Unmatched trailing host touch events (${hostTouches.length - hIdx} dropped before Godot input)`
  );

  const phasesSeen = new Set(hostTouches.map(t => t.phase));
  if (requireAllPhases) {
    for (const reqPhase of ['start', 'move', 'end', 'cancel']) {
      assert(phasesSeen.has(reqPhase), `Missing required touch phase '${reqPhase}' in touch sequence`);
    }
  }
  if (requirePrimarySwitch) {
    assert(sawMultiTouch && sawPrimarySwitch, 'Primary touch switching under multi-touch was not verified');
  }
  if (requireBatchedProbe) {
    assert(sawBatchedStart && sawBatchedCancel, 'Missing batched multi-touch start or cancel');
  }

  const lastHost = hostTouches[hostTouches.length - 1];
  const lastCsharp = csharpTouches[csharpTouches.length - 1];
  const lastHud = hudFeedbacks[hudFeedbacks.length - 1];
  assert.equal(lastHost.active, 0, `Stuck active touch remaining on host after sequence: active=${lastHost.active}`);
  assert.equal(lastCsharp.active, 0, `Stuck active touch remaining in C# MyCSharpNode after sequence: active=${lastCsharp.active}`);
  assert.equal(lastHud.active, 0, `Stuck active touch remaining in C# HudPanelNode after sequence: active=${lastHud.active}`);

  return {
    status: 'passed',
    dominantSource: sources.length === 1 ? sources[0] : sources.join(','),
    sources,
    eventCount: hostTouches.length,
    godotEventCount: godotInputs.length,
    coalescedDragGroupCount,
    coalescedHostMoveCount,
    phasesSeen: [...phasesSeen].sort(),
    sawMultiTouch,
    sawPrimarySwitch,
    sawBatchedStart,
    sawBatchedCancel,
    cancelDistinguishedInManaged,
    playerInstanceId,
    hudInstanceId,
    finalActiveTouches: 0,
    totalStarts: prevStarts,
    totalMoves: hostTouches.filter(t => t.phase === 'move').length,
    totalEnds: hostTouches.filter(t => t.phase === 'end').length,
    totalCancels: hostTouches.filter(t => t.phase === 'cancel').length,
  };
}

function verifyBackgroundResumeChain(lines, {
  minCycles = 3,
  requireContinuedFrames = false,
  requireHoldTouchCancelOnHide = true,
  requirePostResumeTouch = true,
  allowUntouchedExtraCycles = false,
  expectedSource = null,
  disallowSimulatedSources = false,
} = {}) {
  const parsed = parseTouchAndLifecycleTimeline(lines);
  const { hostLifecycles, godotWindowEvents, csharpLifecycles, postResumeFrames, hostTouches, csharpTouches } = parsed;

  assert(hostLifecycles.length > 0, 'Missing GODOTCSX_HOST_LIFECYCLE hide/show events');
  assert(hostLifecycles.every(e => e.source), 'HOST_LIFECYCLE events must declare explicit input source');
  const sources = [...new Set(hostLifecycles.map(e => e.source))];
  if (disallowSimulatedSources) {
    assert(
      !sources.some(s => s === 'event-injection' || s === 'chrome-worker-simulation'),
      `Rejected simulated/event-injection lifecycle source (${sources.join(', ')}) for physical target`
    );
  }
  if (expectedSource === 'manual-lifecycle') {
    assert(
      !sources.some(s => s === 'event-injection' || s === 'automation' || s === 'chrome-worker-simulation'),
      `Rejected non-manual lifecycle source (${sources.join(', ')}) masquerading as manual-lifecycle`
    );
  } else if (expectedSource === 'event-injection' || expectedSource === 'chrome-worker-simulation') {
    assert(
      sources.every(s => s === expectedSource),
      `Expected ${expectedSource} lifecycle source, got (${sources.join(', ')})`
    );
  }

  const hides = hostLifecycles.filter(e => e.phase === 'hide');
  const shows = hostLifecycles.filter(e => e.phase === 'show');
  assert(hides.length >= minCycles, `Expected at least ${minCycles} hide events, got ${hides.length}`);
  assert(shows.length >= minCycles, `Expected at least ${minCycles} show events, got ${shows.length}`);
  assert.equal(hides.length, shows.length, `Unpaired hide (${hides.length}) / show (${shows.length}) lifecycle events`);

  // Strictly alternating hide -> show order and monotonic seq.
  for (let i = 0; i < hostLifecycles.length; i++) {
    assert.equal(hostLifecycles[i].seq, i + 1, `Out-of-order HOST_LIFECYCLE seq at index ${i}: got ${hostLifecycles[i].seq}`);
    const expectedPhase = i % 2 === 0 ? 'hide' : 'show';
    assert.equal(hostLifecycles[i].phase, expectedPhase, `Out-of-order lifecycle phase at seq=${i + 1}: expected ${expectedPhase}, got ${hostLifecycles[i].phase}`);
  }

  // Zero duplicate init!
  assert.equal(lines.filter(l => l.includes('GODOTCSX_CHECK_SCRIPT_INIT=PASS')).length, 2, 'Duplicate MyCSharpNode init detected across hide/show');
  assert.equal(lines.filter(l => l.includes('GODOTCSX_CHECK_HUD_INIT=PASS')).length, 2, 'Duplicate HudPanelNode init detected across hide/show');
  assert.equal(lines.filter(l => l.includes('GODOTCSX_CHECK_GAMESTATE_INIT=PASS')).length, 2, 'Duplicate GameStateNode init detected across hide/show');

  const trackedScripts = ['MyCSharpNode', 'HudPanelNode', 'GameStateNode'];
  const instanceIds = {};
  const lastKnownFrameByScript = {};
  let holdTouchCancelCount = 0;
  let qualifiedPostResumeTouchCycles = 0;
  let passThroughNoTouchCycles = 0;
  const cyclesSummary = [];

  for (let c = 1; c <= hides.length; c++) {
    const hideEvt = hides[c - 1];
    const showEvt = shows[c - 1];
    const prevShowIdx = c > 1 ? shows[c - 2].lineIndex : -1;
    const nextHideIdx = c < hides.length ? hides[c].lineIndex : Infinity;

    assert.equal(hideEvt.cycle, c, `Expected hide cycle=${c}, got ${hideEvt.cycle}`);
    assert.equal(showEvt.cycle, c, `Expected show cycle=${c}, got ${showEvt.cycle}`);
    assert(hideEvt.lineIndex < showEvt.lineIndex, `Cycle ${c}: show@${showEvt.lineIndex} occurred before hide@${hideEvt.lineIndex}`);
    assert.equal(hideEvt.visibility, 'hidden', `Cycle ${c}: hide must set visibilityState=hidden`);
    assert.equal(hideEvt.hidden, true, `Cycle ${c}: hide must set hidden=true`);
    assert.equal(hideEvt.activeAfter, 0, `Cycle ${c}: stuck active touch remained after hide (active_after=${hideEvt.activeAfter})`);
    assert.equal(showEvt.visibility, 'visible', `Cycle ${c}: show must restore visibilityState=visible`);
    assert.equal(showEvt.hidden, false, `Cycle ${c}: show must restore hidden=false`);

    // Strictly match wx.onHide cancel touches inside THIS cycle's window (prevShowIdx < lineIndex < hideEvt.lineIndex),
    // preventing reuse of a cancel touch from an earlier cycle!
    const cycleCancelTouches = hostTouches.filter(
      t => t.phase === 'cancel' && t.reason === 'wx.onHide' && t.lineIndex > prevShowIdx && t.lineIndex < hideEvt.lineIndex
    );
    if (hideEvt.canceledTouches > 0) {
      holdTouchCancelCount++;
      assert.equal(
        cycleCancelTouches.length,
        hideEvt.canceledTouches,
        `Cycle ${c}: hide claimed canceled_touches=${hideEvt.canceledTouches} but found ${cycleCancelTouches.length} wx.onHide touchcancel events in this cycle window`
      );
      assert.equal(
        cycleCancelTouches[cycleCancelTouches.length - 1].active,
        0,
        `Cycle ${c}: final wx.onHide touchcancel did not clear active touches to 0`
      );
    }

    const focusOutWin = godotWindowEvents.find(e => e.phase === 'focus_out' && e.lineIndex > hideEvt.lineIndex && e.lineIndex < showEvt.lineIndex);
    const focusInWin = godotWindowEvents.find(e => e.phase === 'focus_in' && e.lineIndex > showEvt.lineIndex && e.lineIndex < nextHideIdx);
    assert(focusOutWin, `Cycle ${c}: Godot did not receive WINDOW_EVENT_FOCUS_OUT between hide and show`);
    assert(focusInWin, `Cycle ${c}: Godot did not receive WINDOW_EVENT_FOCUS_IN after show`);

    const cycleFrames = {};
    for (const scriptName of trackedScripts) {
      const outRec = csharpLifecycles.find(e => e.script === scriptName && e.phase === 'focus_out' && e.cycle === c && e.lineIndex > hideEvt.lineIndex && e.lineIndex < showEvt.lineIndex);
      const inRec = csharpLifecycles.find(e => e.script === scriptName && e.phase === 'focus_in' && e.cycle === c && e.lineIndex > showEvt.lineIndex && e.lineIndex < nextHideIdx);
      assert(outRec, `Cycle ${c}: ${scriptName} did not receive C# focus_out notification`);
      assert(inRec, `Cycle ${c}: ${scriptName} did not receive C# focus_in notification`);
      if (instanceIds[scriptName] === undefined) instanceIds[scriptName] = outRec.instance;
      assert.equal(outRec.instance, instanceIds[scriptName], `Cycle ${c}: ${scriptName} instance changed on focus_out`);
      assert.equal(inRec.instance, instanceIds[scriptName], `Cycle ${c}: ${scriptName} instance changed on focus_in`);
      if (lastKnownFrameByScript[scriptName] !== undefined) {
        assert(
          outRec.frame >= lastKnownFrameByScript[scriptName],
          `Cycle ${c}: ${scriptName} frame reversed before focus_out (${outRec.frame} < ${lastKnownFrameByScript[scriptName]})`
        );
      }
      assert(inRec.frame >= outRec.frame, `Cycle ${c}: ${scriptName} frame reversed between focus_out (${outRec.frame}) and focus_in (${inRec.frame})`);

      const resumedFrames = postResumeFrames.filter(e =>
        e.script === scriptName && e.cycle === c && e.instance === instanceIds[scriptName]
        && e.lineIndex > inRec.lineIndex && e.lineIndex < nextHideIdx
      );
      assert(resumedFrames.length > 0, `Cycle ${c}: ${scriptName} received show/focus_in with NO post-resume script frames`);
      let prevFrame = inRec.frame;
      let prevPostResume = 0;
      for (const rf of resumedFrames) {
        assert(
          Number.isFinite(rf.frame) && rf.frame > prevFrame,
          `Cycle ${c}: ${scriptName} post-resume frame did not advance strictly monotonically (got frame=${rf.frame}, previous=${prevFrame}, post_resume_frames=${rf.postResumeFrames})`
        );
        assert(
          Number.isFinite(rf.postResumeFrames) && rf.postResumeFrames > prevPostResume,
          `Cycle ${c}: ${scriptName} post_resume_frames did not advance strictly monotonically (got ${rf.postResumeFrames}, previous=${prevPostResume})`
        );
        prevFrame = rf.frame;
        prevPostResume = rf.postResumeFrames;
      }
      if (requireContinuedFrames) {
        assert(resumedFrames[0].postResumeFrames === 1 && prevPostResume >= 3,
          `Cycle ${c}: ${scriptName} missing first or continued post-resume frames`);
      }
      lastKnownFrameByScript[scriptName] = prevFrame;
      cycleFrames[scriptName] = {
        instance: instanceIds[scriptName],
        frameAtHide: outRec.frame,
        frameAtShow: inRec.frame,
        maxResumedFrame: prevFrame,
        resumedFrameMarkers: resumedFrames.length,
      };
    }

    const postTouches = csharpTouches.filter(t => t.lineIndex > showEvt.lineIndex && t.lineIndex < nextHideIdx);
    const firstPostStart = postTouches.find(t => t.phase === 'start');
    const lastPostEnd = [...postTouches].reverse().find(t => t.phase === 'end');
    const hasCompletedPostResumeTouch = Boolean(
      firstPostStart && lastPostEnd && firstPostStart.lineIndex < lastPostEnd.lineIndex && postTouches[postTouches.length - 1].active === 0
    );
    let postResumeTouchStatus = 'not_required';
    if (requirePostResumeTouch) {
      if (hasCompletedPostResumeTouch) {
        qualifiedPostResumeTouchCycles++;
        postResumeTouchStatus = 'qualified';
      } else if (allowUntouchedExtraCycles) {
        passThroughNoTouchCycles++;
        postResumeTouchStatus = 'passed_without_touch';
      } else {
        assert.fail(`Cycle ${c}: missing completed post-resume touch interaction (start -> end -> active=0)`);
      }
    } else if (hasCompletedPostResumeTouch) {
      qualifiedPostResumeTouchCycles++;
      postResumeTouchStatus = 'qualified';
    }

    cyclesSummary.push({
      cycle: c,
      canceledTouchesOnHide: hideEvt.canceledTouches,
      postResumeTouchEvents: postTouches.length,
      hasCompletedPostResumeTouch,
      postResumeTouchStatus,
      scripts: cycleFrames,
    });
  }

  if (requirePostResumeTouch && allowUntouchedExtraCycles) {
    assert(
      qualifiedPostResumeTouchCycles >= minCycles,
      `Expected at least ${minCycles} resume cycles with completed post-resume canvas touch (start -> end -> active=0), got ${qualifiedPostResumeTouchCycles} qualified (${passThroughNoTouchCycles} pass-through without canvas touch)`
    );
  }

  if (requireHoldTouchCancelOnHide) {
    assert(holdTouchCancelCount >= 1, 'Expected at least one hide cycle with held active touch canceled cleanly on hide');
  }

  return {
    status: 'passed',
    dominantSource: sources.length === 1 ? sources[0] : sources.join(','),
    sources,
    completedCycles: hides.length,
    qualifiedPostResumeTouchCycles,
    passThroughNoTouchCycles,
    allowUntouchedExtraCycles: Boolean(allowUntouchedExtraCycles),
    holdTouchCancelCount,
    instanceIds,
    cycles: cyclesSummary,
  };
}

function verifyStartupTimeline(lines, { requireTimeline = true } = {}) {
  const parsed = parseTouchAndLifecycleTimeline(lines);
  const tl = parsed.startupTimeline;
  if (!tl) {
    if (requireTimeline) assert.fail('Missing GODOTCSX_STARTUP_TIMELINE JSON marker');
    return null;
  }
  assert(tl.clockSource && typeof tl.clockSource === 'string', 'Startup timeline missing clockSource');
  assert(tl.phases && typeof tl.phases === 'object', 'Startup timeline missing phases');
  assert(tl.milestonesMs && typeof tl.milestonesMs === 'object', 'Startup timeline missing milestonesMs');

  const spanPhases = ['js_entry', 'subpackage_godot', 'subpackage_assets', 'entropy', 'pck_read', 'wasm_instantiate', 'pck_mount', 'call_main', 'aot_init'];
  for (const phase of spanPhases) {
    const entry = tl.phases[phase];
    assert(entry && typeof entry === 'object', `Startup timeline missing required phase: ${phase}`);
    assert(typeof entry.startMs === 'number' && Number.isFinite(entry.startMs) && entry.startMs >= 0, `Invalid startMs for phase ${phase}: ${entry.startMs}`);
    assert(typeof entry.endMs === 'number' && Number.isFinite(entry.endMs) && entry.endMs >= entry.startMs, `Invalid endMs for phase ${phase}: start=${entry.startMs}, end=${entry.endMs}`);
    assert(typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0, `Invalid durationMs for phase ${phase}: ${entry.durationMs}`);
    assert(
      Math.abs((entry.endMs - entry.startMs) - entry.durationMs) <= 0.5,
      `Phase ${phase} durationMs (${entry.durationMs}) disagrees with endMs-startMs (${entry.endMs - entry.startMs})`
    );
  }
  for (const pointPhase of ['first_frame', 'queue_free']) {
    const entry = tl.phases[pointPhase];
    assert(entry && typeof entry === 'object', `Startup timeline missing required point phase: ${pointPhase}`);
    assert(typeof entry.atMs === 'number' && Number.isFinite(entry.atMs) && entry.atMs > 0, `Invalid atMs for phase ${pointPhase}: ${entry.atMs}`);
  }

  const m = tl.milestonesMs;
  for (const key of ['jsEntryMs', 'subpackageGodotDoneMs', 'subpackageAssetsDoneMs', 'pckReadDoneMs', 'wasmReadyMs', 'pckMountDoneMs', 'callMainDoneMs', 'aotRegisteredMs', 'firstFrameMs', 'queueFreeMs']) {
    assert(typeof m[key] === 'number' && Number.isFinite(m[key]) && m[key] >= 0, `Startup timeline missing valid numeric milestone ${key}: ${m[key]}`);
  }
  assert(m.firstFrameMs > 0, `Startup timeline firstFrameMs must be > 0, got ${m.firstFrameMs}`);
  assert(m.queueFreeMs > 0, `Startup timeline queueFreeMs must be > 0, got ${m.queueFreeMs}`);
  assert(m.pckMountDoneMs >= m.wasmReadyMs, `Non-monotonic startup timeline: pckMountDoneMs (${m.pckMountDoneMs}) < wasmReadyMs (${m.wasmReadyMs})`);
  assert(m.pckMountDoneMs >= m.pckReadDoneMs, `Non-monotonic startup timeline: pckMountDoneMs (${m.pckMountDoneMs}) < pckReadDoneMs (${m.pckReadDoneMs})`);
  assert(m.callMainDoneMs >= m.pckMountDoneMs, `Non-monotonic startup timeline: callMainDoneMs (${m.callMainDoneMs}) < pckMountDoneMs (${m.pckMountDoneMs})`);
  // Godot can pump the first frame synchronously inside callMain or on a later tick.
  // Both paths enter callMain after mounting the PCK and before initializing AOT.
  assert(tl.phases.call_main.startMs >= m.pckMountDoneMs, 'Non-monotonic startup timeline: call_main started before PCK mount completed');
  assert(tl.phases.aot_init.startMs >= tl.phases.call_main.startMs, 'Non-monotonic startup timeline: aot_init started before call_main');
  assert(m.firstFrameMs >= m.aotRegisteredMs, `Non-monotonic startup timeline: firstFrameMs (${m.firstFrameMs}) < aotRegisteredMs (${m.aotRegisteredMs})`);
  assert(m.queueFreeMs >= m.firstFrameMs, `Non-monotonic startup timeline: queueFreeMs (${m.queueFreeMs}) < firstFrameMs (${m.firstFrameMs})`);

  // Cross-check every phase endpoint against its corresponding milestone (prevents partial tampering like setting queueFreeMs=0!).
  const phaseMilestonePairs = [
    ['subpackage_godot', 'endMs', 'subpackageGodotDoneMs'],
    ['subpackage_assets', 'endMs', 'subpackageAssetsDoneMs'],
    ['pck_read', 'endMs', 'pckReadDoneMs'],
    ['wasm_instantiate', 'endMs', 'wasmReadyMs'],
    ['pck_mount', 'endMs', 'pckMountDoneMs'],
    ['call_main', 'endMs', 'callMainDoneMs'],
    ['aot_init', 'endMs', 'aotRegisteredMs'],
    ['first_frame', 'atMs', 'firstFrameMs'],
    ['queue_free', 'atMs', 'queueFreeMs'],
  ];
  for (const [phaseName, field, milestoneKey] of phaseMilestonePairs) {
    const pv = tl.phases[phaseName][field];
    const mv = m[milestoneKey];
    assert(
      Math.abs(pv - mv) <= 0.5,
      `Startup timeline phase/milestone inconsistency: phases.${phaseName}.${field} (${pv}) != milestonesMs.${milestoneKey} (${mv})`
    );
  }

  return tl;
}

function parseAudioTimeline(lines) {
  let audioCapabilities = null;
  let audioDriver = null;
  const packageIdentities = [];
  const panelReadyMarkers = [];
  const operatorAudibleEvents = [];
  const csharpAudioEvents = [];
  const hostAudioEvents = [];
  let audioProbeMarker = null;
  let firstTriggerWaitMarker = null;

  for (let i = 0; i < lines.length; i++) {
    const line = String(lines[i] || '');
    if (line.includes('GODOTCSX_PACKAGE_IDENTITY=')) {
      const raw = line.slice(line.indexOf('GODOTCSX_PACKAGE_IDENTITY=') + 'GODOTCSX_PACKAGE_IDENTITY='.length).trim();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      packageIdentities.push({ lineIndex: i, identity: parsed, raw });
    } else if (line.includes('GODOTCSX_ACCEPTANCE_PANEL_READY ')) {
      panelReadyMarkers.push({ lineIndex: i, kv: parseKvTokens(line.slice(line.indexOf('GODOTCSX_ACCEPTANCE_PANEL_READY '))) });
    } else if (line.includes('GODOTCSX_OPERATOR_AUDIBLE ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_OPERATOR_AUDIBLE ')));
      operatorAudibleEvents.push({
        lineIndex: i,
        session: kv.session || null,
        heard: kv.heard || null,
        operatorConfirmed: kv.operator_confirmed === 'true',
        ts: kv.ts || null,
      });
    } else if (line.includes('GODOTCSX_AUDIO_CAPABILITIES=')) {
      const raw = line.slice(line.indexOf('GODOTCSX_AUDIO_CAPABILITIES=') + 'GODOTCSX_AUDIO_CAPABILITIES='.length);
      try { audioCapabilities = JSON.parse(raw); } catch {}
    } else if (line.includes('GODOTCSX_AUDIO_DRIVER=name=')) {
      const m = line.match(/GODOTCSX_AUDIO_DRIVER=name=([^\s]+)/);
      if (m) audioDriver = m[1];
    } else if (line.includes('GODOTCSX_CSHARP_AUDIO ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_CSHARP_AUDIO ')));
      csharpAudioEvents.push({
        lineIndex: i,
        script: kv.script || null,
        instance: Number(kv.instance),
        frame: Number(kv.frame),
        action: kv.action || null,
        trigger: kv.trigger || null,
        seq: Number(kv.seq),
        result: Number(kv.result),
      });
    } else if (line.includes('GODOTCSX_HOST_AUDIO ')) {
      const kv = parseKvTokens(line.slice(line.indexOf('GODOTCSX_HOST_AUDIO ')));
      hostAudioEvents.push({
        lineIndex: i,
        seq: Number(kv.seq),
        action: kv.action || null,
        source: kv.source || null,
        status: kv.status || null,
        reason: kv.reason || null,
        state: kv.state || null,
        activeInstances: Number(kv.active_instances),
        overlapPrevented: kv.overlap_prevented === 'true',
        wasPlaying: kv.was_playing !== undefined ? kv.was_playing === 'true' : null,
        resumed: kv.resumed !== undefined ? kv.resumed === 'true' : null,
        triggerSeq: kv.trigger_seq !== undefined ? Number(kv.trigger_seq) : null,
        opId: kv.op_id !== undefined ? Number(kv.op_id) : null,
        ctxGen: kv.ctx_gen !== undefined ? Number(kv.ctx_gen) : null,
        currentGen: kv.current_gen !== undefined ? Number(kv.current_gen) : null,
        cb: kv.cb || null,
        latencyMs: kv.latency_ms !== undefined ? Number(kv.latency_ms) : null,
        firstTriggerStatus: kv.first_trigger_status || null,
        firstTriggerApiLatencyMs: kv.first_trigger_api_latency_ms !== undefined ? Number(kv.first_trigger_api_latency_ms) : null,
        retriggerApiLatencyMs: kv.retrigger_api_latency_ms !== undefined ? Number(kv.retrigger_api_latency_ms) : null,
        firstTriggerMs: kv.first_trigger_ms !== undefined ? Number(kv.first_trigger_ms) : null,
        currentTime: kv.current_time !== undefined ? Number(kv.current_time) : null,
        duration: kv.duration !== undefined ? Number(kv.duration) : null,
        src: kv.src || null,
        errCode: kv.err_code !== undefined ? kv.err_code : null,
        audibleVerified: kv.audible_verified,
      });
    } else if (line.includes('GODOTCSX_AUDIO_FIRST_TRIGGER_WAIT=')) {
      const m = line.match(/GODOTCSX_AUDIO_FIRST_TRIGGER_WAIT=([^\s]+)/);
      firstTriggerWaitMarker = { lineIndex: i, status: m ? m[1] : null, kv: parseKvTokens(line.slice(line.indexOf('GODOTCSX_AUDIO_FIRST_TRIGGER_WAIT='))) };
    } else if (line.includes('GODOTCSX_AUDIO_PROBE=PASS')) {
      audioProbeMarker = {
        lineIndex: i,
        kv: parseKvTokens(line.slice(line.indexOf('GODOTCSX_AUDIO_PROBE=PASS'))),
      };
    }
  }

  return {
    audioCapabilities,
    audioDriver,
    packageIdentities,
    panelReadyMarkers,
    operatorAudibleEvents,
    csharpAudioEvents,
    hostAudioEvents,
    audioProbeMarker,
    firstTriggerWaitMarker,
  };
}

function expectedAudioCommandForTouchPos(x, y) {
  if (y >= 0.0 && y < 28.0 && x >= 0.0 && x < 240.0) {
    return {
      trigger: 'hud_zone',
      hostSource: 'csharp-hud-zone',
      action: x < 60.0 ? 'play' : (x < 120.0 ? 'pause' : (x < 180.0 ? 'stop' : 'destroy')),
    };
  }
  if (y >= 420.0 && y < 560.0 && x >= 0.0 && x < 880.0) {
    return {
      trigger: 'hud_zone',
      hostSource: 'csharp-hud-zone',
      action: x < 220.0 ? 'play' : (x < 440.0 ? 'pause' : (x < 660.0 ? 'stop' : 'destroy')),
    };
  }
  return {
    trigger: 'touch_start',
    hostSource: 'csharp-touch-start',
    action: 'play',
  };
}

function matchesAudioResultCode(action, hostStatus, result) {
  if (!Number.isFinite(result)) return false;
  if (action === 'play') {
    if (hostStatus === 'playing') return result === 1;
    if (hostStatus === 'blocked') return result === -2;
    if (hostStatus === 'deferred') return result === -6;
    if (hostStatus === 'unavailable') return result === -1;
    if (hostStatus === 'failed') return result < 0;
    return false;
  }
  if (action === 'pause') {
    if (hostStatus === 'paused') return result === 2;
    if (hostStatus === 'noop') return result === 0;
    if (hostStatus === 'failed') return result < 0;
    return false;
  }
  if (action === 'resume') {
    if (hostStatus === 'playing') return result === 3;
    if (hostStatus === 'noop') return result === 0;
    if (hostStatus === 'blocked') return result === -2;
    if (hostStatus === 'deferred') return result === -6;
    if (hostStatus === 'failed') return result < 0;
    return false;
  }
  if (action === 'stop') {
    if (hostStatus === 'stopped') return result === 4;
    if (hostStatus === 'noop') return result === 0;
    if (hostStatus === 'failed') return result < 0;
    return false;
  }
  if (action === 'destroy') {
    if (hostStatus === 'destroyed') return result === 5;
    if (hostStatus === 'noop') return result === 0;
    if (hostStatus === 'failed') return result < 0;
    return false;
  }
  return false;
}

function verifyHostAudioChain(lines, {
  requireCapabilities = true,
  requireCSharpTrigger = true,
  requireCallbacks = true,
  requireProgress = false,
  requireLifecycleTransitions = false,
  requireInterruptionLifecycle = false,
  requireNoGestureBlock = false,
  requireFinalDestroy = false,
  requireUnambiguousFirstTrigger = false,
  disallowSimulatedSources = false,
  expectedPlayerInstanceId = null,
  isEventInjection = false,
  allowPartialNonPassing = false,
} = {}) {
  const parsed = parseAudioTimeline(lines);
  const { audioCapabilities, audioDriver, csharpAudioEvents, hostAudioEvents } = parsed;
  const touchParsed = parseTouchAndLifecycleTimeline(lines);
  const csharpTouches = touchParsed.csharpTouches;

  if (requireCapabilities) {
    assert(audioCapabilities && typeof audioCapabilities === 'object', 'Missing GODOTCSX_AUDIO_CAPABILITIES JSON marker');
    assert(audioCapabilities.beforeAdaptation && audioCapabilities.afterAdaptation, 'GODOTCSX_AUDIO_CAPABILITIES missing before/after adaptation snapshots');
  }
  assert(hostAudioEvents.length > 0, 'Missing GODOTCSX_HOST_AUDIO events');

  // 1. Structural, context-generation lifecycle, progress ownership (R8), and error/recovery verification across ALL GODOTCSX_HOST_AUDIO lines.
  let maxActiveInstances = 0;
  const createdCtxGens = new Set();
  let activeCtxGen = null;
  let errorCount = 0;
  let unrecoveredError = false;
  let lastErrorEvent = null;
  let recoveredFromErrorCount = 0;
  let playAttemptAfterError = false;
  const validPlayCallbacks = [];
  const activePlayByGen = new Map();
  const validProgressCallbacks = [];
  const positiveProgressCallbacks = [];
  let unattributedTimeUpdateCount = 0;
  let malformedTimeUpdateCount = 0;
  let maxObservedCurrentTime = null;

  for (let i = 0; i < hostAudioEvents.length; i++) {
    const ev = hostAudioEvents[i];
    assert.equal(ev.seq, i + 1, `Out-of-order GODOTCSX_HOST_AUDIO seq: expected ${i + 1}, got ${ev.seq}`);
    assert(Number.isFinite(ev.activeInstances) && ev.activeInstances >= 0 && ev.activeInstances <= 1,
      `Host audio leaked or exceeded single active instance at seq=${ev.seq}: active_instances=${ev.activeInstances}`);
    if (ev.activeInstances > maxActiveInstances) maxActiveInstances = ev.activeInstances;
    assert.equal(
      ev.audibleVerified,
      'false',
      `Host audio automated log at seq=${ev.seq} illegally claimed audible_verified=${ev.audibleVerified} (only human confirmation can verify audible sound)`
    );
    if (disallowSimulatedSources) {
      assert(
        ev.source !== 'event-injection' && ev.source !== 'chrome-worker-simulation',
        `Rejected simulated audio source '${ev.source}' on physical device at seq=${ev.seq}`
      );
    }

    if (ev.action === 'load' && ev.status === 'loaded') {
      assert(Number.isFinite(ev.ctxGen) && ev.ctxGen > 0, `Host audio load at seq=${ev.seq} missing valid positive ctx_gen`);
      createdCtxGens.add(ev.ctxGen);
      activeCtxGen = ev.ctxGen;
    } else if (ev.action === 'destroy' && ev.status === 'destroyed') {
      if (Number.isFinite(ev.ctxGen) && activeCtxGen !== null) {
        assert.equal(ev.ctxGen, activeCtxGen, `Host audio destroy at seq=${ev.seq} targeted ctx_gen=${ev.ctxGen} != active ctx_gen=${activeCtxGen}`);
      }
      if (activeCtxGen !== null) activePlayByGen.delete(activeCtxGen);
      activeCtxGen = null;
    } else if (ev.action === 'late_callback_ignored') {
      assert(
        activeCtxGen === null || ev.ctxGen !== activeCtxGen,
        `late_callback_ignored at seq=${ev.seq} claimed active ctx_gen=${activeCtxGen}`
      );
    } else if (ev.action && ev.action.startsWith('cb_')) {
      assert(
        Number.isFinite(ev.ctxGen) && createdCtxGens.has(ev.ctxGen) && ev.ctxGen === activeCtxGen,
        `Host audio callback '${ev.action}' at seq=${ev.seq} referenced unrelated or inactive ctx_gen=${ev.ctxGen} (active=${activeCtxGen})`
      );
      if (ev.action === 'cb_error') {
        errorCount++;
        unrecoveredError = true;
        playAttemptAfterError = false;
        lastErrorEvent = ev;
        activePlayByGen.delete(ev.ctxGen);
      } else if (ev.action === 'cb_ended' || ev.action === 'cb_stop') {
        activePlayByGen.delete(ev.ctxGen);
      } else if (ev.action === 'cb_play') {
        assert.equal(ev.status, 'playing', `cb_play at seq=${ev.seq} has unexpected status '${ev.status}'`);
        // Correlate cb_play to either an earlier play/resume on the same ctx_gen OR a legitimate synchronous play/resume right after!
        const hasPriorPlay = hostAudioEvents.slice(0, i).some(
          p => (p.action === 'play' || p.action === 'resume' || p.action === 'show_resume' || p.action === 'interruption_end')
            && (p.status === 'playing' || p.status === 'resumed')
            && p.ctxGen === ev.ctxGen
            && (ev.opId === null || p.opId === null || p.opId === ev.opId)
        );
        let hasImmediateSyncPlay = false;
        if (!hasPriorPlay) {
          for (let j = i + 1; j < hostAudioEvents.length; j++) {
            const nxt = hostAudioEvents[j];
            if (nxt.action === 'destroy' || (nxt.action === 'load' && nxt.status === 'loaded')) break;
            if ((nxt.action === 'play' || nxt.action === 'resume' || nxt.action === 'show_resume' || nxt.action === 'interruption_end')
              && (nxt.status === 'playing' || nxt.status === 'resumed')
              && nxt.ctxGen === ev.ctxGen
              && (ev.opId === null || nxt.opId === null || nxt.opId === ev.opId)) {
              hasImmediateSyncPlay = true;
              break;
            }
            if (!nxt.action || !nxt.action.startsWith('cb_')) break;
          }
        }
        assert(
          hasPriorPlay || hasImmediateSyncPlay,
          `Host audio cb_play at seq=${ev.seq} (ctx_gen=${ev.ctxGen}) has no correlated play/resume request on that context`
        );
        validPlayCallbacks.push(ev);
        activePlayByGen.set(ev.ctxGen, { opId: ev.opId, lastCurrentTime: 0, cbPlayIndex: i });
        if (unrecoveredError && (playAttemptAfterError || hasImmediateSyncPlay)) {
          unrecoveredError = false;
          playAttemptAfterError = false;
          recoveredFromErrorCount++;
        }
      } else if (ev.action === 'cb_timeupdate') {
        // R8: Valid playback progress requires finite current_time>=0 & duration>0, ownership by the active valid cb_play
        // on the same ctx_gen & op_id, and non-decreasing progression above 0.
        const hasValidFields = Number.isFinite(ev.currentTime)
          && ev.currentTime >= 0
          && Number.isFinite(ev.duration)
          && ev.duration > 0
          && ev.currentTime <= ev.duration + 0.5;
        if (!hasValidFields) {
          malformedTimeUpdateCount++;
        } else {
          const activePlay = activePlayByGen.get(ev.ctxGen) || null;
          const opMatches = Boolean(
            activePlay
            && (activePlay.opId !== null
              ? (ev.opId !== null && ev.opId === activePlay.opId)
              : ev.opId === null)
          );
          if (!opMatches) {
            unattributedTimeUpdateCount++;
          } else {
            validProgressCallbacks.push(ev);
            if (ev.currentTime >= activePlay.lastCurrentTime) {
              if (ev.currentTime > 0) {
                positiveProgressCallbacks.push(ev);
                if (maxObservedCurrentTime === null || ev.currentTime > maxObservedCurrentTime) {
                  maxObservedCurrentTime = ev.currentTime;
                }
              }
              activePlay.lastCurrentTime = ev.currentTime;
            }
          }
        }
      }
    } else {
      if (ev.action === 'stop' && ev.status === 'stopped' && Number.isFinite(ev.ctxGen)) {
        activePlayByGen.delete(ev.ctxGen);
      }
      if (ev.status === 'failed') {
        errorCount++;
        unrecoveredError = true;
        playAttemptAfterError = false;
        lastErrorEvent = ev;
      } else if ((ev.action === 'play' || ev.action === 'resume' || ev.action === 'show_resume' || ev.action === 'interruption_end')
        && (ev.status === 'playing' || ev.status === 'resumed')) {
        if (unrecoveredError) {
          playAttemptAfterError = true;
        }
      }
    }
  }

  assert(
    !unrecoveredError,
    `Unrecovered host audio error detected at seq=${lastErrorEvent?.seq} (action=${lastErrorEvent?.action}, status=${lastErrorEvent?.status}, reason=${lastErrorEvent?.reason}, err_code=${lastErrorEvent?.errCode ?? 'none'})`
  );

  // 2. Strict 3-way correlation: primary GODOTCSX_CSHARP_TOUCH <-> GODOTCSX_CSHARP_AUDIO <-> GODOTCSX_HOST_AUDIO.
  const hostCSharpCommands = hostAudioEvents.filter(
    h => (h.source === 'csharp-touch-start' || h.source === 'csharp-hud-zone') && h.action !== 'load'
  );
  const matchedHostSeqs = new Set();
  const consumedTouchLineIndices = new Set();
  let correlatedCSharpTriggers = 0;

  if (csharpAudioEvents.length > 0 || hostCSharpCommands.length > 0 || requireCSharpTrigger) {
    if (hostCSharpCommands.length > 0 && csharpAudioEvents.length === 0) {
      assert.fail(
        `Host audio events claimed C# trigger source (${hostCSharpCommands.map(h => `${h.source}:seq=${h.seq}`).slice(0, 3).join(', ')}) with zero GODOTCSX_CSHARP_AUDIO events`
      );
    }
    if (requireCSharpTrigger) {
      assert(csharpAudioEvents.length > 0, 'Missing GODOTCSX_CSHARP_AUDIO events triggered by C# scene');
    }
    if (csharpAudioEvents.length > 0) {
      const playerInstanceId = expectedPlayerInstanceId ?? csharpAudioEvents[0].instance;
      if (expectedPlayerInstanceId !== null) {
        assert.equal(
          csharpAudioEvents[0].instance,
          expectedPlayerInstanceId,
          `Foreign C# audio instance=${csharpAudioEvents[0].instance} disagrees with scene MyCSharpNode instance=${expectedPlayerInstanceId}`
        );
      }
      if (csharpTouches.length === 0) {
        assert.fail('GODOTCSX_CSHARP_AUDIO events present without correlating primary GODOTCSX_CSHARP_TOUCH scene events');
      }
      for (let i = 0; i < csharpAudioEvents.length; i++) {
        const cs = csharpAudioEvents[i];
        assert.equal(cs.script, 'MyCSharpNode', `Unexpected audio trigger script: ${cs.script}`);
        assert.equal(cs.instance, playerInstanceId, `Foreign or mismatched MyCSharpNode instance on C# audio seq=${cs.seq}: ${cs.instance} != ${playerInstanceId}`);
        assert.equal(cs.seq, i + 1, `Out-of-order GODOTCSX_CSHARP_AUDIO seq: expected ${i + 1}, got ${cs.seq}`);

        // Correlate with the immediately preceding unconsumed primary touch start on the SAME instance & frame.
        let matchedTouch = null;
        for (let tIdx = csharpTouches.length - 1; tIdx >= 0; tIdx--) {
          const t = csharpTouches[tIdx];
          if (t.lineIndex >= cs.lineIndex) continue;
          if (t.phase !== 'start' || t.index !== t.primary) continue;
          if (consumedTouchLineIndices.has(t.lineIndex)) continue;
          if (t.instance === cs.instance && t.frame === cs.frame) {
            matchedTouch = t;
            break;
          }
        }
        assert(
          matchedTouch,
          `C# audio trigger seq=${cs.seq} (instance=${cs.instance}, frame=${cs.frame}, action=${cs.action}) has no correlated primary GODOTCSX_CSHARP_TOUCH start`
        );
        consumedTouchLineIndices.add(matchedTouch.lineIndex);
        if (matchedTouch.pos) {
          const expectedCmd = expectedAudioCommandForTouchPos(matchedTouch.pos[0], matchedTouch.pos[1]);
          assert.equal(
            cs.action,
            expectedCmd.action,
            `C# audio action mismatch at seq=${cs.seq}: touch pos=${matchedTouch.pos} expects '${expectedCmd.action}', got '${cs.action}'`
          );
          assert.equal(
            cs.trigger,
            expectedCmd.trigger,
            `C# audio trigger mismatch at seq=${cs.seq}: touch pos=${matchedTouch.pos} expects '${expectedCmd.trigger}', got '${cs.trigger}'`
          );
        }

        const expectedHostSource = cs.trigger === 'hud_zone' ? 'csharp-hud-zone' : 'csharp-touch-start';
        const candidateHosts = hostAudioEvents.filter(
          h => h.triggerSeq === cs.seq && h.source === expectedHostSource && h.action !== 'load' && h.lineIndex < cs.lineIndex
        );
        if (cs.result >= 0) {
          assert.equal(
            candidateHosts.length,
            1,
            `C# audio trigger seq=${cs.seq} (action=${cs.action}, source=${expectedHostSource}) expected exactly 1 correlated GODOTCSX_HOST_AUDIO event, found ${candidateHosts.length}`
          );
          const matchedHost = candidateHosts[0];
          assert.equal(
            matchedHost.action,
            cs.action,
            `C# audio action '${cs.action}' at seq=${cs.seq} disagrees with host action '${matchedHost.action}' (host seq=${matchedHost.seq})`
          );
          assert(
            matchesAudioResultCode(cs.action, matchedHost.status, cs.result),
            `C# audio result=${cs.result} at seq=${cs.seq} disagrees with host action='${matchedHost.action}' status='${matchedHost.status}'`
          );
          matchedHostSeqs.add(matchedHost.seq);
          correlatedCSharpTriggers++;
        } else if (candidateHosts.length === 1) {
          const matchedHost = candidateHosts[0];
          assert.equal(
            matchedHost.action,
            cs.action,
            `C# failed audio action '${cs.action}' at seq=${cs.seq} disagrees with host action '${matchedHost.action}'`
          );
          assert(
            matchesAudioResultCode(cs.action, matchedHost.status, cs.result),
            `C# failed audio result=${cs.result} at seq=${cs.seq} disagrees with host status='${matchedHost.status}'`
          );
          matchedHostSeqs.add(matchedHost.seq);
        } else {
          // Load failure returns negative code before logging a play line.
          const priorLoadFail = hostAudioEvents.some(
            h => h.action === 'load' && (h.status === 'failed' || h.status === 'unavailable') && h.source === expectedHostSource && h.lineIndex < cs.lineIndex
          );
          assert(priorLoadFail, `C# negative audio result=${cs.result} at seq=${cs.seq} had no correlated host error/block/load-failure event`);
        }
      }

      // Reverse check: every host C# command must correspond to a real C# audio event!
      for (const hc of hostCSharpCommands) {
        assert(
          matchedHostSeqs.has(hc.seq),
          `Uncorrelated GODOTCSX_HOST_AUDIO command at seq=${hc.seq} (source=${hc.source}, action=${hc.action}, trigger_seq=${hc.triggerSeq}) has no matching GODOTCSX_CSHARP_AUDIO`
        );
      }
      if (requireCSharpTrigger) {
        assert(correlatedCSharpTriggers > 0, 'No successful C# -> host audio trigger observed');
      }
    }
  }

  const playEvents = hostAudioEvents.filter(e => e.action === 'play' && e.status === 'playing');
  const canplayCallbacks = hostAudioEvents.filter(e => e.action === 'cb_canplay');
  const playCallbacks = validPlayCallbacks;
  const timeUpdateCallbacks = hostAudioEvents.filter(e => e.action === 'cb_timeupdate');
  const pauseEvents = hostAudioEvents.filter(e => e.action === 'pause' && e.status === 'paused');
  const stopEvents = hostAudioEvents.filter(e => e.action === 'stop' && e.status === 'stopped');
  const destroyEvents = hostAudioEvents.filter(e => e.action === 'destroy' && e.status === 'destroyed');
  const endedCallbacks = hostAudioEvents.filter(e => e.action === 'cb_ended');
  const lateCallbacksIgnored = hostAudioEvents.filter(e => e.action === 'late_callback_ignored');
  const staleCallbacksIgnored = hostAudioEvents.filter(e => e.action === 'stale_callback_ignored');
  const staleRejectionsIgnored = hostAudioEvents.filter(e => e.action === 'stale_rejection_ignored');
  const overlapPreventedEvents = hostAudioEvents.filter(e => e.overlapPrevented);
  const noGestureBlockedEvents = hostAudioEvents.filter(e => e.status === 'blocked' && e.reason === 'no_user_gesture');
  const hideWhilePlaying = hostAudioEvents.filter(e => e.action === 'hide_suspend' && e.wasPlaying === true && e.status === 'paused');
  const showResumedPlaying = hostAudioEvents.filter(e => e.action === 'show_resume' && e.wasPlaying === true && e.resumed === true && e.status === 'resumed');
  const hideWhileStopped = hostAudioEvents.filter(e => e.action === 'hide_suspend' && e.wasPlaying === false && e.status === 'noop');
  const showNoopStopped = hostAudioEvents.filter(e => e.action === 'show_resume' && e.wasPlaying === false && e.resumed === false && e.status === 'noop');
  const intBeginPlaying = hostAudioEvents.filter(e => e.action === 'interruption_begin' && e.wasPlaying === true && e.status === 'paused');
  const intEndPlaying = hostAudioEvents.filter(e => e.action === 'interruption_end' && e.wasPlaying === true && e.resumed === true && e.status === 'resumed');
  const intBeginStopped = hostAudioEvents.filter(e => e.action === 'interruption_begin' && e.wasPlaying === false && e.status === 'noop');
  const intEndStopped = hostAudioEvents.filter(e => e.action === 'interruption_end' && e.wasPlaying === false && e.resumed === false && e.status === 'noop');

  if (!allowPartialNonPassing) {
    assert(playEvents.length > 0, 'No successful host audio play event observed');
  }
  if (requireCallbacks) {
    assert(playCallbacks.length > 0, 'Host audio play was invoked but no valid active-context InnerAudioContext onPlay callback (cb_play) was observed');
  }
  if (requireNoGestureBlock) {
    assert(noGestureBlockedEvents.length > 0, 'Missing pre-gesture no_user_gesture block event');
  }
  if (requireLifecycleTransitions) {
    assert(overlapPreventedEvents.length > 0, 'Missing repeat-trigger overlap_prevented=true event');
    assert(pauseEvents.length > 0, 'Missing pause transition in host audio lifecycle');
    const resumeAfterPause = playEvents.some(e => e.lineIndex > pauseEvents[0].lineIndex)
      || hostAudioEvents.some(e => e.action === 'resume' && e.status === 'playing' && e.lineIndex > pauseEvents[0].lineIndex);
    assert(resumeAfterPause, 'Missing resume/play transition after pause');
    assert(stopEvents.length > 0, 'Missing stop transition in host audio lifecycle');
    assert(hideWhilePlaying.length > 0 && showResumedPlaying.length > 0, 'Missing hide/show suspend+resume cycle while playing (was_playing=true -> resumed=true)');
    assert(hideWhileStopped.length > 0 && showNoopStopped.length > 0, 'Missing hide/show noop cycle while stopped (was_playing=false -> resumed=false)');
  }
  if (requireInterruptionLifecycle) {
    assert(intBeginPlaying.length > 0 && intEndPlaying.length > 0, 'Missing audio interruption suspend+resume while playing');
    assert(intBeginStopped.length > 0 && intEndStopped.length > 0, 'Missing audio interruption noop while stopped');
  }
  if (requireFinalDestroy) {
    assert(destroyEvents.length > 0, 'Missing destroy transition in host audio lifecycle');
    const reloadedPlays = playEvents.filter(e => e.lineIndex > destroyEvents[0].lineIndex);
    assert(reloadedPlays.length > 0, 'Missing post-destroy reload & play verification');
    const hasReloadCbPlay = reloadedPlays.some(rp =>
      playCallbacks.some(
        cb => cb.ctxGen === rp.ctxGen && (cb.lineIndex > rp.lineIndex || (cb.opId !== null && rp.opId !== null && cb.opId === rp.opId))
      )
    );
    assert(hasReloadCbPlay, 'Missing valid cb_play callback on post-destroy reloaded context');
    const lastHostAudio = hostAudioEvents[hostAudioEvents.length - 1];
    assert.equal(lastHostAudio.activeInstances, 0, `Host audio context was not destroyed cleanly at end of sequence (active_instances=${lastHostAudio.activeInstances})`);
  }

  // 3. R4 Unambiguous First-Trigger API Callback Latency vs Separate Retrigger Latency.
  let firstTriggerTimingStatus = 'not_measured';
  let firstTriggerApiLatencyMs = null;
  let retriggerApiLatencyMs = null;

  const firstPlayEvt = playEvents[0] || null;
  const firstCbPlayEvt = playCallbacks[0] || null;
  if (firstPlayEvt) {
    if (!firstCbPlayEvt) {
      firstTriggerTimingStatus = 'timed_out';
    } else {
      const isSyncFirstCb = firstCbPlayEvt.lineIndex < firstPlayEvt.lineIndex
        && firstCbPlayEvt.ctxGen === firstPlayEvt.ctxGen
        && (firstCbPlayEvt.opId === null || firstPlayEvt.opId === null || firstCbPlayEvt.opId === firstPlayEvt.opId);
      if (isSyncFirstCb) {
        const rawLat = firstCbPlayEvt.firstTriggerApiLatencyMs ?? firstCbPlayEvt.firstTriggerMs ?? firstCbPlayEvt.latencyMs;
        if (firstCbPlayEvt.firstTriggerStatus && firstCbPlayEvt.firstTriggerStatus !== 'measured') {
          firstTriggerTimingStatus = firstCbPlayEvt.firstTriggerStatus;
        } else if (Number.isFinite(rawLat)) {
          firstTriggerTimingStatus = 'measured';
          firstTriggerApiLatencyMs = rawLat;
        }
      } else if (firstCbPlayEvt.lineIndex > firstPlayEvt.lineIndex) {
        const between = hostAudioEvents.filter(
          e => e.lineIndex > firstPlayEvt.lineIndex && e.lineIndex < firstCbPlayEvt.lineIndex
        );
        const sawRetriggerBeforeFirstCb = between.some(e => e.action === 'play' && e.status === 'playing');
        const sawErrorBeforeFirstCb = between.some(e => e.action === 'cb_error' || e.status === 'failed');
        const sawCancelBeforeFirstCb = between.some(
          e => e.action === 'pause' || e.action === 'stop' || e.action === 'destroy'
            || (e.action === 'hide_suspend' && e.status === 'paused')
            || (e.action === 'interruption_begin' && e.status === 'paused')
        );
        if (sawRetriggerBeforeFirstCb) {
          firstTriggerTimingStatus = 'ambiguous_retriggered';
        } else if (sawErrorBeforeFirstCb) {
          firstTriggerTimingStatus = 'failed';
        } else if (sawCancelBeforeFirstCb) {
          firstTriggerTimingStatus = 'cancelled';
        } else if (firstCbPlayEvt.ctxGen !== firstPlayEvt.ctxGen) {
          firstTriggerTimingStatus = 'cancelled';
        } else if (firstCbPlayEvt.firstTriggerStatus && firstCbPlayEvt.firstTriggerStatus !== 'measured') {
          firstTriggerTimingStatus = firstCbPlayEvt.firstTriggerStatus;
        } else {
          const rawLat = firstCbPlayEvt.firstTriggerApiLatencyMs ?? firstCbPlayEvt.firstTriggerMs ?? firstCbPlayEvt.latencyMs;
          if (Number.isFinite(rawLat)) {
            firstTriggerTimingStatus = 'measured';
            firstTriggerApiLatencyMs = rawLat;
          }
        }
      }
    }
  }

  // Separately measure retrigger API callback latency (from overlap_prevented=true play -> next cb_play).
  const explicitRetriggerCb = playCallbacks.find(cb => Number.isFinite(cb.retriggerApiLatencyMs));
  if (explicitRetriggerCb) {
    retriggerApiLatencyMs = explicitRetriggerCb.retriggerApiLatencyMs;
  } else {
    for (const rp of overlapPreventedEvents) {
      const nextCb = playCallbacks.find(
        cb => cb.ctxGen === rp.ctxGen
          && (cb.lineIndex > rp.lineIndex || (cb.opId !== null && rp.opId !== null && cb.opId === rp.opId))
          && Number.isFinite(cb.latencyMs)
      );
      if (nextCb) {
        const betweenRp = hostAudioEvents.filter(e => e.lineIndex > rp.lineIndex && e.lineIndex < nextCb.lineIndex);
        if (!betweenRp.some(e => e.action === 'play' || e.action === 'destroy' || e.action === 'stop' || e.action === 'pause')) {
          retriggerApiLatencyMs = nextCb.latencyMs;
          break;
        }
      }
    }
  }

  if (requireUnambiguousFirstTrigger) {
    assert.equal(
      firstTriggerTimingStatus,
      'measured',
      `First-trigger API callback latency is not unambiguously measured (status='${firstTriggerTimingStatus}'; retrigger or interruption overlapped first play before cb_play)`
    );
    assert(
      Number.isFinite(firstTriggerApiLatencyMs),
      'First-trigger API callback latency value must be finite when firstTriggerTimingStatus=measured'
    );
  }

  // 4. Granular status separation (R2 & R8).
  const apiCallStatus = playEvents.length > 0
    ? 'passed'
    : (noGestureBlockedEvents.length > 0 ? 'blocked_no_gesture' : 'not_called');
  const callbackStatus = playCallbacks.length > 0 ? 'passed' : 'missing_callback';
  const progressStatus = positiveProgressCallbacks.length > 0 ? 'passed' : 'not_observed';
  if (requireProgress) {
    assert.equal(
      progressStatus,
      'passed',
      `Host audio playback progress not verified (validTimeUpdates=${validProgressCallbacks.length}, positiveProgress=${positiveProgressCallbacks.length}, malformed=${malformedTimeUpdateCount}, unattributed=${unattributedTimeUpdateCount})`
    );
  }
  const sceneTriggerCorrelationStatus = correlatedCSharpTriggers > 0 ? 'correlated' : 'missing_scene_trigger';

  let overallStatus = 'passed';
  if (apiCallStatus !== 'passed') {
    overallStatus = 'incomplete';
  } else if (callbackStatus !== 'passed') {
    overallStatus = 'api_called_only';
  } else if (sceneTriggerCorrelationStatus !== 'correlated') {
    overallStatus = 'host_only_no_scene_trigger';
  }
  if (!allowPartialNonPassing) {
    assert.equal(
      overallStatus,
      'passed',
      `Host audio chain incomplete (status=${overallStatus}, api=${apiCallStatus}, callback=${callbackStatus}, sceneTrigger=${sceneTriggerCorrelationStatus})`
    );
  }

  return {
    status: overallStatus,
    apiCallStatus,
    callbackStatus,
    progressStatus,
    sceneTriggerCorrelationStatus,
    audioDriver,
    hostAudioBackend: audioCapabilities?.hostAudioBackend || 'wx.createInnerAudioContext',
    godotMixerAvailable: false,
    audibleConfirmedByHuman: false,
    isEventInjection: Boolean(isEventInjection),
    maxActiveInstances,
    finalActiveInstances: hostAudioEvents[hostAudioEvents.length - 1].activeInstances,
    csharpTriggerCount: csharpAudioEvents.length,
    correlatedCSharpTriggers,
    hostAudioEventCount: hostAudioEvents.length,
    playCount: playEvents.length,
    canplayCallbackCount: canplayCallbacks.length,
    playCallbackCount: playCallbacks.length,
    timeUpdateCallbackCount: timeUpdateCallbacks.length,
    validProgressCallbackCount: validProgressCallbacks.length,
    positiveProgressCallbackCount: positiveProgressCallbacks.length,
    malformedTimeUpdateCount,
    unattributedTimeUpdateCount,
    maxObservedCurrentTime,
    pauseCount: pauseEvents.length,
    stopCount: stopEvents.length,
    destroyCount: destroyEvents.length,
    endedCallbackCount: endedCallbacks.length,
    errorCount,
    recoveredFromErrorCount,
    lateCallbacksIgnoredCount: lateCallbacksIgnored.length,
    staleCallbacksIgnoredCount: staleCallbacksIgnored.length,
    staleRejectionsIgnoredCount: staleRejectionsIgnored.length,
    overlapPreventedCount: overlapPreventedEvents.length,
    noGestureBlockedCount: noGestureBlockedEvents.length,
    hideWhilePlayingCount: hideWhilePlaying.length,
    showResumedPlayingCount: showResumedPlaying.length,
    hideWhileStoppedCount: hideWhileStopped.length,
    showNoopStoppedCount: showNoopStopped.length,
    interruptionWhilePlayingCount: Math.min(intBeginPlaying.length, intEndPlaying.length),
    interruptionWhileStoppedCount: Math.min(intBeginStopped.length, intEndStopped.length),
    firstTriggerTimingStatus,
    firstTriggerLatencyKind: 'api_callback_latency_not_human_audible',
    firstTriggerApiLatencyMs,
    firstTriggerLatencyMs: firstTriggerApiLatencyMs,
    retriggerApiLatencyMs,
  };
}

function parseDataPatchLog(lines) {
  const result = {
    patchLine: null,
    status: null,
    reason: null,
    version: null,
    source: null,
    files: null,
    packMB: null,
    verifyMs: null,
    totalMs: null,
    updateRejectedLine: null,
    updateRejectedReason: null,
    preservedVersion: null,
    mountLine: null,
    mountStatus: null,
    mountPath: null,
    sceneDataStateLine: null,
    sceneDataState: null,
  };
  for (const raw of lines) {
    const line = String(raw || '');
    if (line.includes('GODOTCSX_DATA_PATCH_UPDATE=')) {
      result.updateRejectedLine = line;
      const rm = line.match(/\breason=([^\s]+)/);
      if (rm) result.updateRejectedReason = rm[1];
      const pm = line.match(/\bpreserved_version=(\d+)/);
      if (pm) result.preservedVersion = Number(pm[1]);
    } else if (line.includes('GODOTCSX_DATA_PATCH_MOUNT=')) {
      result.mountLine = line;
      const sm = line.match(/GODOTCSX_DATA_PATCH_MOUNT=([^\s]+)/);
      if (sm) result.mountStatus = sm[1];
      const pm = line.match(/\bpath=([^\s]+)/);
      if (pm) result.mountPath = pm[1];
    } else if (line.includes('GODOTCSX_DATA_PATCH=')) {
      result.patchLine = line;
      const sm = line.match(/GODOTCSX_DATA_PATCH=([^\s]+)/);
      if (sm) result.status = sm[1];
      const rm = line.match(/\breason=([^\s]+)/);
      if (rm) result.reason = rm[1];
      const vm = line.match(/\bversion=(\d+)/);
      if (vm) result.version = Number(vm[1]);
      const srcm = line.match(/\bsource=([^\s]+)/);
      if (srcm) result.source = srcm[1];
      const fm = line.match(/\bfiles=(\d+)/);
      if (fm) result.files = Number(fm[1]);
      const pmb = line.match(/\bpack_mb=([0-9.]+)/);
      if (pmb) result.packMB = Number(pmb[1]);
      const vms = line.match(/\bverify_ms=([0-9.]+)/);
      if (vms) result.verifyMs = Number(vms[1]);
      const tms = line.match(/\btotal_ms=([0-9.]+)/);
      if (tms) result.totalMs = Number(tms[1]);
    } else if (line.includes('GODOTCSX_SCENE_DATA_STATE')) {
      result.sceneDataStateLine = line;
      const pm = line.match(/\bpatch_mounted=(\d+)/);
      const sl = line.match(/\bscore_limit=(-?\d+)/);
      const sb = line.match(/\bshow_banner=([^\s]+)/);
      const ti = line.match(/\btitle=(.+?)\s+config_version=/);
      const cv = line.match(/\bconfig_version=([^\s]+)/);
      const bl = line.match(/\bbanner_label=([^\s]+)/);
      const bm = line.match(/\bbonus_multiplier=([^\s]+)/);
      const cvNum = cv ? Number(cv[1]) : NaN;
      const bmNum = bm ? Number(bm[1]) : NaN;
      result.sceneDataState = {
        patchMounted: pm ? pm[1] === '1' : null,
        scoreLimit: sl ? Number(sl[1]) : null,
        showBanner: sb ? sb[1].toLowerCase() === 'true' : null,
        title: ti ? ti[1] : null,
        configVersion: cv ? (Number.isFinite(cvNum) ? cvNum : cv[1]) : null,
        bannerLabel: bl ? bl[1] : null,
        bonusMultiplier: bm ? (Number.isFinite(bmNum) ? bmNum : bm[1]) : null,
      };
    }
  }
  return result;
}

function scrubStagedAppId(stagedDir, { restoreUrlCheck = true, targetUrlCheck = true } = {}) {
  const resolved = path.resolve(stagedDir);
  const configPath = path.join(resolved, 'project.config.json');
  assert(fs.existsSync(configPath), `Cannot scrub AppID: missing project.config.json in ${resolved}`);

  let cfg;
  try {
    cfg = readJson(configPath);
  } catch (err) {
    assert.fail(`Cannot scrub AppID: invalid JSON in ${configPath}: ${err.message}`);
  }
  assert(cfg && typeof cfg === 'object' && !Array.isArray(cfg), `Cannot scrub AppID: project.config.json is not a JSON object (${configPath})`);

  let dirty = false;
  if (cfg.appid !== 'touristappid') {
    cfg.appid = 'touristappid';
    dirty = true;
  }
  let urlCheckRestored = false;
  if (restoreUrlCheck && cfg.setting && typeof cfg.setting === 'object' && cfg.setting.urlCheck !== targetUrlCheck) {
    cfg.setting = { ...cfg.setting, urlCheck: Boolean(targetUrlCheck) };
    dirty = true;
    urlCheckRestored = true;
  }
  if (dirty) {
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }

  // Re-read and verify writeback on disk; never return fake success!
  const reloadedRaw = fs.readFileSync(configPath, 'utf8');
  const reloaded = JSON.parse(reloadedRaw.replace(/^\uFEFF/, ''));
  assert.equal(reloaded.appid, 'touristappid', `AppID scrub writeback verification failed in ${configPath}`);
  assert(!/\bwx[0-9a-f]{16}\b/i.test(reloadedRaw), `Residual WeChat AppID pattern detected in ${configPath} after scrub`);
  if (restoreUrlCheck && reloaded.setting && typeof reloaded.setting === 'object') {
    assert.equal(
      reloaded.setting.urlCheck,
      Boolean(targetUrlCheck),
      `urlCheck restore writeback verification failed in ${configPath}`
    );
  }

  const privateConfigPath = path.join(resolved, 'project.private.config.json');
  let privateConfigRemoved = false;
  if (fs.existsSync(privateConfigPath)) {
    fs.rmSync(privateConfigPath, { force: true });
    assert(!fs.existsSync(privateConfigPath), `Failed to remove ${privateConfigPath} during AppID scrub`);
    privateConfigRemoved = true;
  }

  return {
    cleaned: true,
    configPath,
    appIdKind: classifyAppId(reloaded.appid),
    urlCheck: reloaded.setting ? reloaded.setting.urlCheck : null,
    urlCheckRestored,
    privateConfigRemoved,
  };
}

// R1 + R5 #4: Extract, validate, reassemble (arbitrary order + noisy WeChat chat text), inflate, and
// decode chunked compressed acceptance panel exports back into a standard manual-acceptance-panel-export envelope.
// - Byte-identical duplicate chunks are deduplicated and counted; conflicting duplicates for the same part are rejected.
// - Multiple export groups (distinct SHA-256) in one file are grouped separately; if one or more groups are complete,
//   the complete group with the newest capturedAt is selected and all other groups are recorded in transferInfo.
// - If no group is complete, the import is rejected with missing parts listed per group.
function decodeAcceptancePanelChunkedText(rawText) {
  const text = String(rawText ?? '');
  const markerCount = (text.match(/<<<GODOTCSX_ACCEPTANCE_CHUNK\b/g) || []).length;
  assert(markerCount > 0, 'No GODOTCSX_ACCEPTANCE_CHUNK markers found in text');
  const isVConsoleFormat = /^\[(?:log|info|warn|error)\]\s/m.test(text);

  const blockRe = /<<<GODOTCSX_ACCEPTANCE_CHUNK\s+v=(\d+)\s+session=([^\s>]+)\s+part=(\d+)\/(\d+)\s+sha256=([0-9a-f]{64})\s+encoding=([a-z0-9_-]+)>>>([\s\S]*?)<<<END_GODOTCSX_ACCEPTANCE_CHUNK\s+part=(\d+)\/(\d+)\s+sha256=([0-9a-f]{64})>>>/gi;
  const groups = new Map();
  let matchedCount = 0;
  let totalDuplicateChunksIgnored = 0;
  let m;

  while ((m = blockRe.exec(text)) !== null) {
    matchedCount++;
    const fullBlock = m[0];
    const version = Number(m[1]);
    const session = m[2];
    const partNum = Number(m[3]);
    const totalNum = Number(m[4]);
    const sha = m[5].toLowerCase();
    const encoding = m[6].toLowerCase();
    const payloadRaw = m[7];
    const endPartNum = Number(m[8]);
    const endTotalNum = Number(m[9]);
    const endSha = m[10].toLowerCase();

    assert.equal(version, 1, `Unsupported acceptance chunk format version: ${version}`);
    assert.equal(encoding, 'zlib-b64', `Unsupported acceptance chunk encoding: ${encoding}`);
    assert.equal(partNum, endPartNum, `Chunk header part ${partNum}/${totalNum} disagrees with footer part ${endPartNum}/${endTotalNum}`);
    assert.equal(totalNum, endTotalNum, `Chunk header total ${totalNum} disagrees with footer total ${endTotalNum}`);
    assert.equal(sha, endSha, `Chunk ${partNum}/${totalNum} header sha256 disagrees with footer sha256`);
    assert(Number.isInteger(totalNum) && totalNum >= 1 && totalNum <= 999, `Invalid chunk total count: ${totalNum}`);
    assert(Number.isInteger(partNum) && partNum >= 1 && partNum <= totalNum, `Out-of-range chunk part ${partNum}/${totalNum}`);

    const cleanedB64 = payloadRaw.replace(/\s+/g, '');
    assert(cleanedB64.length > 0 && /^[A-Za-z0-9+/=]+$/.test(cleanedB64), `Corrupted base64 payload in chunk ${partNum}/${totalNum}`);

    const groupKey = `${sha}|${totalNum}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        sha,
        session,
        totalNum,
        encoding,
        parts: new Map(),
        maxChunkChars: 0,
        duplicateChunksIgnored: 0,
        firstSeenOrder: matchedCount,
        lastSeenOrder: matchedCount,
        complete: false,
        missingParts: [],
        envelope: null,
        capturedAt: null,
        capturedAtMs: -Infinity,
        base64Chars: 0,
        compressedBytes: 0,
        uncompressedBytes: 0,
      };
      groups.set(groupKey, group);
    } else {
      assert.equal(session, group.session, `Mixed sessions within chunk group sha256=${sha.slice(0, 12)}: '${session}' != '${group.session}'`);
      assert.equal(totalNum, group.totalNum, `Inconsistent chunk total within chunk group sha256=${sha.slice(0, 12)}: ${totalNum} != ${group.totalNum}`);
      assert.equal(encoding, group.encoding, `Inconsistent encoding within chunk group sha256=${sha.slice(0, 12)}: '${encoding}' != '${group.encoding}'`);
      group.lastSeenOrder = matchedCount;
    }

    if (fullBlock.length > group.maxChunkChars) group.maxChunkChars = fullBlock.length;

    if (group.parts.has(partNum)) {
      const existingB64 = group.parts.get(partNum);
      assert.equal(
        cleanedB64,
        existingB64,
        `Conflicting duplicate acceptance chunk part ${partNum}/${totalNum} for sha256=${sha.slice(0, 12)}`
      );
      group.duplicateChunksIgnored++;
      totalDuplicateChunksIgnored++;
      continue;
    }
    group.parts.set(partNum, cleanedB64);
  }

  assert.equal(
    matchedCount,
    markerCount,
    `Incomplete or truncated acceptance chunk detected (found ${markerCount} chunk start markers but only ${matchedCount} complete blocks)`
  );

  const completeGroups = [];
  const allGroups = Array.from(groups.values());
  for (const group of allGroups) {
    const missing = [];
    for (let p = 1; p <= group.totalNum; p++) {
      if (!group.parts.has(p)) missing.push(`${p}/${group.totalNum}`);
    }
    group.missingParts = missing;
    if (missing.length > 0) {
      group.complete = false;
      continue;
    }

    const orderedB64 = [];
    for (let p = 1; p <= group.totalNum; p++) orderedB64.push(group.parts.get(p));
    const combinedB64 = orderedB64.join('');
    assert(combinedB64.length % 4 === 0, `Reassembled base64 length (${combinedB64.length}) is not a multiple of 4 for sha256=${group.sha.slice(0, 12)}`);
    const compressedBuf = Buffer.from(combinedB64, 'base64');
    let inflatedBuf;
    try {
      inflatedBuf = zlib.inflateSync(compressedBuf, { maxOutputLength: 16 * 1024 * 1024 });
    } catch (err) {
      assert.fail(`Failed to inflate reassembled acceptance chunks (sha256=${group.sha.slice(0, 12)}): ${err && err.message ? err.message : String(err)}`);
    }

    const actualSha = crypto.createHash('sha256').update(inflatedBuf).digest('hex');
    assert.equal(
      actualSha,
      group.sha,
      `Reassembled acceptance payload SHA-256 mismatch: computed ${actualSha} != declared ${group.sha}`
    );

    let compact;
    try {
      compact = JSON.parse(inflatedBuf.toString('utf8'));
    } catch (err) {
      assert.fail(`Reassembled acceptance payload is not valid JSON: ${err && err.message ? err.message : String(err)}`);
    }
    assert(compact && typeof compact === 'object' && !Array.isArray(compact), 'Reassembled acceptance payload must be an object');
    assert.equal(compact.kind, 'manual-acceptance-panel-export-compact', `Unexpected compact export kind: ${compact.kind}`);
    assert(Array.isArray(compact.r) && Array.isArray(compact.lv), 'Compact acceptance export missing delta-encoded records table');

    const records = [];
    const lines = [];
    let curT = typeof compact.t0 === 'number' ? compact.t0 : 0;
    let curM = typeof compact.m0 === 'number' ? compact.m0 : 0;
    for (let i = 0; i < compact.r.length; i++) {
      const row = compact.r[i];
      assert(Array.isArray(row) && row.length >= 4, `Malformed compact record row #${i}`);
      const level = String(compact.lv[row[0]] || 'log');
      curT += Number(row[1]) || 0;
      curM = Number((curM + (Number(row[2]) || 0)).toFixed(3));
      const recText = String(row[3] ?? '');
      records.push({ level, text: recText, t: curT, tMono: curM });
      lines.push(recText);
    }
    assert.equal(records.length, Number(compact.recordCount ?? records.length), 'Compact acceptance recordCount disagrees with decoded rows');

    const envelope = {
      schema: compact.schema || 3,
      kind: 'manual-acceptance-panel-export',
      targetEnvironment: compact.targetEnvironment,
      runId: compact.runId,
      capturedAt: compact.capturedAt,
      sourcePackageFingerprint: compact.sourcePackageFingerprint,
      runtimePayloadFingerprint: compact.runtimePayloadFingerprint,
      wasmDecompressedSha256: compact.wasmDecompressedSha256,
      pckSha256: compact.pckSha256,
      variant: compact.variant,
      moduleProfile: compact.moduleProfile,
      platform: compact.platform,
      baseLibVersion: compact.baseLibVersion,
      devtoolsVersion: compact.devtoolsVersion,
      deviceInfo: compact.deviceInfo,
      firstFrameMs: compact.firstFrameMs,
      queueFreeMs: compact.queueFreeMs,
      clockInfo: compact.clockInfo || null,
      hookStatus: compact.hookStatus || null,
      naclSelfTest: compact.naclSelfTest || null,
      audioEvidence: compact.audioEvidence,
      audibleConfirmation: compact.audibleConfirmation,
      touchEvidence: compact.touchEvidence,
      lifecycleEvidence: compact.lifecycleEvidence,
      startupEvidence: compact.startupEvidence,
      panelChecklist: compact.panelChecklist,
      recordCount: records.length,
      records,
      lines,
    };

    const parsedCapMs = envelope.capturedAt ? Date.parse(envelope.capturedAt) : NaN;
    group.complete = true;
    group.envelope = envelope;
    group.capturedAt = envelope.capturedAt || null;
    group.capturedAtMs = Number.isFinite(parsedCapMs) ? parsedCapMs : -Infinity;
    group.base64Chars = combinedB64.length;
    group.compressedBytes = compressedBuf.length;
    group.uncompressedBytes = inflatedBuf.length;
    completeGroups.push(group);
  }

  if (completeGroups.length === 0) {
    const details = allGroups.map(
      g => `[session=${g.session} sha256=${g.sha.slice(0, 12)} found=${g.parts.size}/${g.totalNum} missing=${g.missingParts.join(',')}]`
    ).join('; ');
    assert.fail(`No complete acceptance chunk export group found (${allGroups.length} incomplete group(s)): ${details}`);
  }

  completeGroups.sort((a, b) => {
    if (b.capturedAtMs !== a.capturedAtMs) return b.capturedAtMs - a.capturedAtMs;
    const recDiff = (b.envelope.recordCount || 0) - (a.envelope.recordCount || 0);
    if (recDiff !== 0) return recDiff;
    return b.lastSeenOrder - a.lastSeenOrder;
  });

  const selected = completeGroups[0];
  const ignoredExportGroups = allGroups
    .filter(g => g !== selected)
    .map(g => ({
      session: g.session,
      fullSha256: g.sha,
      totalChunks: g.totalNum,
      receivedChunks: g.parts.size,
      complete: g.complete,
      capturedAt: g.capturedAt,
      duplicateChunksIgnored: g.duplicateChunksIgnored,
      missingParts: g.missingParts,
      reason: g.complete ? 'superseded_by_newer_capturedAt' : 'incomplete_group_ignored',
    }));

  return {
    envelope: selected.envelope,
    transferInfo: {
      sourceContainerFormat: isVConsoleFormat ? 'vconsole-log' : 'chunked-text',
      session: selected.session,
      encoding: selected.encoding,
      totalChunks: selected.totalNum,
      maxChunkChars: selected.maxChunkChars,
      base64Chars: selected.base64Chars,
      compressedBytes: selected.compressedBytes,
      uncompressedBytes: selected.uncompressedBytes,
      fullSha256: selected.sha,
      capturedAt: selected.capturedAt,
      duplicateChunksIgnored: selected.duplicateChunksIgnored,
      totalDuplicateChunksIgnored,
      totalExportGroupsFound: allGroups.length,
      completeExportGroupsFound: completeGroups.length,
      ignoredExportGroups,
    },
  };
}

module.exports = {
  REPO_ROOT,
  DEFAULT_BUDGETS_MB,
  REAL_MINIGAME_HOST_MARKERS,
  CHROME_SIMULATION_ONLY_MARKERS,
  CHROME_SIMULATION_INDICATORS,
  VALID_TARGET_ENVIRONMENTS,
  buildDiagnosticGameJsWrapper,
  canonicalizePath,
  isPlaceholderAppId,
  classifyAppId,
  redactSensitiveText,
  parseDevToolsCliError,
  enumeratePackageFiles,
  computePackageFingerprint,
  summarizePackageSizes,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  verifyPreflightAgainstPackage,
  computeProtectedStageDirs,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  auditStagedProjectAfterIdeOpen,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  isTcpPortListening,
  waitForTcpPortClosed,
  sleepSync,
  closeDevToolsProjectAndWaitIdle,
  closeDevToolsProjectAndWaitIdleSync,
  classifyDevToolsCaptureOutcome,
  runWithSingleEnvironmentTimeoutRetry,
  detectConnectedDevices,
  parseTouchAndLifecycleTimeline,
  parseAudioTimeline,
  parseDataPatchLog,
  decodeAcceptancePanelChunkedText,
  verifyTouchSceneChain,
  verifyBackgroundResumeChain,
  verifyHostAudioChain,
  verifyStartupTimeline,
  verifyWeChatRuntimeLog,
};
