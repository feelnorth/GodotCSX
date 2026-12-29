'use strict';

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(3));

const nativeWasm = globalThis.WebAssembly;
const nativeCrypto = globalThis.crypto;
const nativeRequestAnimationFrame = globalThis.requestAnimationFrame.bind(globalThis);
const nativeCancelAnimationFrame = globalThis.cancelAnimationFrame.bind(globalThis);

const report = {
  environment: 'Chrome worker with simulated WeChat APIs',
  unitStandard: 'MB (1 MB = 1,048,576 bytes)',
  route: 'unknown',
  aotStrip: false,
  timeoutMs: 60000,
  checks: {},
  events: [],
  fatalEvents: [],
};

let registeredTouchStart;
const wxListeners = {
  touchstart: [],
  touchmove: [],
  touchend: [],
  touchcancel: [],
  hide: [],
  show: [],
  resize: [],
  audioInterruptionBegin: [],
  audioInterruptionEnd: [],
};
const mockAudioContexts = [];
let cueAssetVerified = false;
let boundedSoakMode = false;
const MAX_SOAK_EVENTS = 64;
const seenSoakMarkers = new Set();
const SOAK_TRACKED_PREFIXES = [
  'GODOTCSX_SUBPACKAGE_GODOT=PASS',
  'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
  'GODOTCSX_WX_WASM_PATH=PASS',
  'GODOTCSX_MINIGAME_WASM=PASS',
  'GODOTCSX_MINIGAME_PCK=PASS',
  'GODOTCSX_ENGINE=PASS',
  'GODOTCSX_GODOT_BINDINGS=PASS',
  'GODOTCSX_FIRST_FRAME=PASS',
  'GODOTCSX_GODOT_HOST_BOOT=PASS',
  'GODOTCSX_AOT_REGISTERED_COUNT=',
  'GODOTCSX_SOAK_CONFIG=',
  'GODOTCSX_SOAK_BASELINE=',
  'GODOTCSX_SOAK_FINAL=',
  'GODOTCSX_SCENE_SOAK_SUMMARY=',
  'GODOTCSX_SOAK_POST_GC=',
  'GODOTCSX_CHECK_SCENE_SOAK=PASS',
  'GODOTCSX_CHECK_SCENE_SOAK=FAIL',
];
const FATAL_PATTERN = /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync/;

function readWorkerJsHeapSnapshot() {
  if (typeof performance !== 'undefined' && performance.memory && typeof performance.memory.usedJSHeapSize === 'number') {
    return {
      available: true,
      usedBytes: performance.memory.usedJSHeapSize,
      usedMB: toMB(performance.memory.usedJSHeapSize),
      totalBytes: performance.memory.totalJSHeapSize ?? null,
      totalMB: typeof performance.memory.totalJSHeapSize === 'number' ? toMB(performance.memory.totalJSHeapSize) : null,
      reason: null,
    };
  }
  return {
    available: false,
    usedBytes: null,
    usedMB: null,
    totalBytes: null,
    totalMB: null,
    reason: 'performance.memory is unavailable in DedicatedWorkerGlobalScope in this Chromium build',
  };
}

for (const level of ['log', 'warn', 'error']) {
  console[level] = (...values) => {
    const textValues = values.map(String);
    const entry = { type: 'console', level, values: textValues, elapsedMs: performance.now() };
    if (!boundedSoakMode) {
      report.events.push(entry);
    }
    if (boundedSoakMode) {
      for (const text of textValues) {
        for (const prefix of SOAK_TRACKED_PREFIXES) {
          if (text.includes(prefix)) seenSoakMarkers.add(prefix);
        }
        if (text.startsWith('GODOTCSX_SOAK_ROUND=') || text.startsWith('GODOTCSX_SOAK_BASELINE=') || text.startsWith('GODOTCSX_SOAK_FINAL=')) {
          const heap = readWorkerJsHeapSnapshot();
          let tag = 'unknown';
          let round = null;
          if (text.startsWith('GODOTCSX_SOAK_BASELINE=')) tag = 'baseline';
          else if (text.startsWith('GODOTCSX_SOAK_FINAL=')) tag = 'final';
          else {
            tag = 'round';
            const m = text.match(/"round":(\d+)/);
            if (m) round = Number(m[1]);
          }
          const heapLine = `GODOTCSX_WORKER_HEAP_SAMPLE=${JSON.stringify({ tag, round, elapsedMs: Number(entry.elapsedMs.toFixed(3)), workerJsHeap: heap })}`;
          postMessage({ level: 'log', values: [heapLine], time: entry.elapsedMs });
        }
      }
    }
    if (textValues.some(value => FATAL_PATTERN.test(value))) {
      report.fatalEvents.push(entry);
    }
    postMessage({ level, values: textValues, time: entry.elapsedMs });
  };
}
addEventListener('error', event => {
  const detail = event.error?.stack || event.message || String(event);
  report.fatalEvents.push({ type: 'error', detail, elapsedMs: performance.now() });
  console.error(detail);
});
addEventListener('unhandledrejection', event => {
  const detail = event.reason?.stack || String(event.reason);
  report.fatalEvents.push({ type: 'unhandledrejection', detail, elapsedMs: performance.now() });
  console.error(detail);
});

onmessage = async ({ data }) => {
  const aotStrip = Boolean(data.aotStrip);
  const faultInjection = Boolean(data.faultInjection);
  const sceneSoak = Boolean(data.sceneSoak) && !faultInjection;
  boundedSoakMode = sceneSoak;
  const soakRounds = Math.max(1, Number(data.soakRounds || 60));
  const soakMinSeconds = Math.max(0, Number(data.soakMinSeconds ?? 120));
  const soakWarmupRounds = Math.max(1, Number(data.soakWarmupRounds || 2));
  const soakPostGc = data.soakPostGc !== false;
  const soakPostTouch = Boolean(data.soakPostTouch);
  const requireStage1015 = Boolean(data.requireStage1015) && !faultInjection && !sceneSoak;
  const requireStage2001 = Boolean(data.requireStage2001) && !faultInjection && !sceneSoak;
  const commercial = Boolean(data.commercial) && !faultInjection && !sceneSoak;
  const dataPatchUrl = String(data.dataPatchUrl || '');
  const dataPatchPubkey = String(data.dataPatchPubkey || '');
  const waitMarker = String(data.waitMarker || '');
  const triggerLifecycle = Boolean(data.triggerLifecycle);
  const autoPlayRounds = Math.max(0, Number(data.autoPlayRounds || 0));
  const autoPlayPauseCycle = Boolean(data.autoPlayPauseCycle);
  const autoPlayResetSave = Boolean(data.autoPlayResetSave);
  const route = String(data.route || (aotStrip ? 'net10-aot-strip-eh-js' : 'net10-aot-eh-js'));
  const timeoutMs = Math.max(5000, Number(data.timeoutMs || (sceneSoak ? 300000 : 60000)));
  const requestedHostProfile = ['auto', 'legacy-009', 'stage1-010', 'stage1-011'].includes(data.hostProfile) ? data.hostProfile : 'auto';
  const runtimeVariant = /(?:^|-)aot(?:-|$)/.test(route) ? 'AOT' : 'INTERPRETER';

  report.route = route;
  report.aotStrip = aotStrip;
  report.faultInjection = faultInjection;
  report.sceneSoak = sceneSoak;
  report.requireStage1015 = requireStage1015;
  report.runtimeVariant = runtimeVariant;
  report.timeoutMs = timeoutMs;
  report.requestedHostProfile = requestedHostProfile;

  const fallbackStorage = new Map();
  const virtualUserFiles = new Map();
  function syncStorageRequest(method, key, body) {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open(method, `/__stage0/minigame-storage?key=${encodeURIComponent(key)}`, false);
      if (method === 'POST') {
        xhr.setRequestHeader('Content-Type', 'text/plain; charset=utf-8');
        xhr.send(String(body ?? ''));
      } else {
        xhr.send(null);
      }
      if (xhr.status >= 200 && xhr.status < 300) return { ok: true, status: xhr.status, text: xhr.responseText };
      if (xhr.status === 404) return { ok: false, status: 404, text: null };
    } catch {}
    return null;
  }

  globalThis.wx = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    createCanvas: () => data.canvas,
    getWindowInfo: () => ({ windowWidth: 640, windowHeight: 360, pixelRatio: 1, platform: 'Chrome simulation' }),
    requestAnimationFrame: nativeRequestAnimationFrame,
    cancelAnimationFrame: nativeCancelAnimationFrame,
    setStorageSync(key, value) {
      const strVal = String(value ?? '');
      const remote = syncStorageRequest('POST', key, strVal);
      if (!remote || !remote.ok) fallbackStorage.set(key, strVal);
    },
    getStorageSync(key) {
      const remote = syncStorageRequest('GET', key);
      if (remote) return remote.ok ? remote.text : '';
      return fallbackStorage.has(key) ? fallbackStorage.get(key) : '';
    },
    removeStorageSync(key) {
      syncStorageRequest('DELETE', key);
      fallbackStorage.delete(key);
    },
    loadSubpackage({ name, success, fail }) {
      fetch(`/__stage0/mini-game-subpackage/${encodeURIComponent(name)}`)
        .then(response => {
          if (!response.ok) throw new Error(`Subpackage ${name}: ${response.status}`);
          success();
        })
        .catch(fail);
    },
    getFileSystemManager() {
      return {
        accessSync(filePath) {
          if (filePath === 'assets/stage1-test-cue.wav' && cueAssetVerified) return;
          if (virtualUserFiles.has(filePath)) return;
          const err = new Error(`accessSync:fail no such file or directory ${filePath}`);
          err.errMsg = err.message;
          throw err;
        },
        mkdirSync() {},
        writeFileSync(filePath, content) {
          if (content instanceof ArrayBuffer) {
            virtualUserFiles.set(filePath, new Uint8Array(content.slice(0)));
          } else if (ArrayBuffer.isView(content)) {
            virtualUserFiles.set(filePath, new Uint8Array(content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength)));
          } else {
            virtualUserFiles.set(filePath, String(content));
          }
        },
        readFileSync(filePath, encoding) {
          if (!virtualUserFiles.has(filePath)) {
            const err = new Error(`readFileSync:fail no such file ${filePath}`);
            err.errMsg = err.message;
            throw err;
          }
          const v = virtualUserFiles.get(filePath);
          if (encoding === 'utf8') {
            return v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v);
          }
          return v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : new TextEncoder().encode(String(v)).buffer;
        },
        unlinkSync(filePath) {
          virtualUserFiles.delete(filePath);
        },
        rmdirSync(dirPath) {
          const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
          for (const k of [...virtualUserFiles.keys()]) {
            if (k === dirPath || k.startsWith(prefix)) virtualUserFiles.delete(k);
          }
        },
        readdirSync(dirPath) {
          const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
          const out = new Set();
          for (const k of virtualUserFiles.keys()) {
            if (k.startsWith(prefix)) {
              const rest = k.slice(prefix.length).split('/')[0];
              if (rest) out.add(rest);
            }
          }
          return [...out];
        },
        renameSync(oldPath, newPath) {
          if (virtualUserFiles.has(oldPath)) {
            virtualUserFiles.set(newPath, virtualUserFiles.get(oldPath));
            virtualUserFiles.delete(oldPath);
          }
        },
        readFile({ filePath, success, fail }) {
          fetch(`/__stage0/mini-game-pack?path=${encodeURIComponent(filePath)}`)
            .then(response => {
              if (!response.ok) throw new Error(`PCK: ${response.status}`);
              return response.arrayBuffer();
            })
            .then(bytes => success({ data: bytes }))
            .catch(fail);
        },
      };
    },
    createInnerAudioContext() {
      const listeners = {
        onCanplay: [],
        onPlay: [],
        onPause: [],
        onStop: [],
        onEnded: [],
        onTimeUpdate: [],
        onError: [],
      };
      const savedCallbacks = [];
      const ctx = {
        id: mockAudioContexts.length + 1,
        src: '',
        autoplay: false,
        loop: false,
        obeyMuteSwitch: true,
        currentTime: 0,
        duration: 0.6,
        destroyed: false,
        listeners,
        savedCallbacks,
        play() {
          if (ctx.destroyed) return;
          setTimeout(() => {
            if (ctx.destroyed) return;
            for (const fn of listeners.onCanplay.slice()) fn();
            for (const fn of listeners.onPlay.slice()) fn();
          }, 6);
          setTimeout(() => {
            if (ctx.destroyed) return;
            ctx.currentTime = 0.25;
            for (const fn of listeners.onTimeUpdate.slice()) fn();
          }, 18);
        },
        pause() {
          if (ctx.destroyed) return;
          for (const fn of listeners.onPause.slice()) fn();
        },
        stop() {
          if (ctx.destroyed) return;
          ctx.currentTime = 0;
          for (const fn of listeners.onStop.slice()) fn();
        },
        seek(pos) {
          ctx.currentTime = Number(pos) || 0;
        },
        destroy() {
          ctx.destroyed = true;
        },
      };
      for (const [onName, offName] of [
        ['onCanplay', 'offCanplay'],
        ['onPlay', 'offPlay'],
        ['onPause', 'offPause'],
        ['onStop', 'offStop'],
        ['onEnded', 'offEnded'],
        ['onTimeUpdate', 'offTimeUpdate'],
        ['onError', 'offError'],
      ]) {
        ctx[onName] = fn => {
          listeners[onName].push(fn);
          savedCallbacks.push({ name: onName, fn });
        };
        ctx[offName] = fn => {
          listeners[onName] = listeners[onName].filter(f => f !== fn);
        };
      }
      mockAudioContexts.push(ctx);
      return ctx;
    },
    onAudioInterruptionBegin(callback) { wxListeners.audioInterruptionBegin.push(callback); },
    offAudioInterruptionBegin(callback) { wxListeners.audioInterruptionBegin = wxListeners.audioInterruptionBegin.filter(fn => fn !== callback); },
    onAudioInterruptionEnd(callback) { wxListeners.audioInterruptionEnd.push(callback); },
    offAudioInterruptionEnd(callback) { wxListeners.audioInterruptionEnd = wxListeners.audioInterruptionEnd.filter(fn => fn !== callback); },
    onTouchStart(callback) { registeredTouchStart = callback; wxListeners.touchstart.push(callback); },
    offTouchStart(callback) {
      if (registeredTouchStart === callback) registeredTouchStart = undefined;
      wxListeners.touchstart = wxListeners.touchstart.filter(fn => fn !== callback);
    },
    onTouchMove(callback) { wxListeners.touchmove.push(callback); },
    offTouchMove(callback) { wxListeners.touchmove = wxListeners.touchmove.filter(fn => fn !== callback); },
    onTouchEnd(callback) { wxListeners.touchend.push(callback); },
    offTouchEnd(callback) { wxListeners.touchend = wxListeners.touchend.filter(fn => fn !== callback); },
    onTouchCancel(callback) { wxListeners.touchcancel.push(callback); },
    offTouchCancel(callback) { wxListeners.touchcancel = wxListeners.touchcancel.filter(fn => fn !== callback); },
    onHide(callback) { wxListeners.hide.push(callback); },
    offHide(callback) { wxListeners.hide = wxListeners.hide.filter(fn => fn !== callback); },
    onShow(callback) { wxListeners.show.push(callback); },
    offShow(callback) { wxListeners.show = wxListeners.show.filter(fn => fn !== callback); },
    onWindowResize(callback) { wxListeners.resize.push(callback); },
    offWindowResize(callback) { wxListeners.resize = wxListeners.resize.filter(fn => fn !== callback); },
    getRandomValues({ length, success, fail }) {
      queueMicrotask(() => {
        try {
          const bytes = new Uint8Array(length);
          nativeCrypto.getRandomValues(bytes);
          success({ randomValues: bytes.buffer });
        } catch (error) {
          fail(error);
        }
      });
    },
  };
  globalThis.WXWebAssembly = Object.assign({}, nativeWasm, {
    Memory: nativeWasm.Memory,
    Table: nativeWasm.Table,
    Global: nativeWasm.Global,
    Module: nativeWasm.Module,
    Instance: nativeWasm.Instance,
    RuntimeError: nativeWasm.RuntimeError,
    compile: nativeWasm.compile.bind(nativeWasm),
    validate: nativeWasm.validate.bind(nativeWasm),
    instantiate(source, imports) {
      if (source !== 'subpackage/godot/godot.wasm.br') throw new Error(`Unexpected WASM path: ${source}`);
      console.log('GODOTCSX_WX_WASM_PATH=PASS');
      return fetch('/__stage0/mini-game-wasm')
        .then(response => {
          if (!response.ok) throw new Error(`WASM: ${response.status}`);
          return response.arrayBuffer();
        })
        .then(bytes => nativeWasm.instantiate(bytes, imports));
    },
  });
  globalThis.module = { exports: {} };
  importScripts('runtime.js');
  const { Stage0MiniGameHost } = module.exports;
  importScripts('godot.runtime.js');
  const host = new Stage0MiniGameHost(globalThis);
  globalThis.godotcsxMiniGameHost = host;
  const hostSupportsStage1010 = (host.activeTouches instanceof Map)
    && typeof host.handleWxTouch === 'function'
    && typeof host.handleWxHide === 'function';
  const hostSupportsStage1011 = hostSupportsStage1010
    && typeof host.playHostAudio === 'function'
    && typeof host.destroyHostAudio === 'function';
  const effectiveHostProfile = requestedHostProfile === 'legacy-009'
    ? 'legacy-009'
    : (requestedHostProfile === 'stage1-010'
      ? 'stage1-010'
      : (requestedHostProfile === 'stage1-011'
        ? 'stage1-011'
        : (hostSupportsStage1011 ? 'stage1-011' : (hostSupportsStage1010 ? 'stage1-010' : 'legacy-009'))));
  report.hostSupportsStage1010 = hostSupportsStage1010;
  report.hostSupportsStage1011 = hostSupportsStage1011;
  report.effectiveHostProfile = effectiveHostProfile;

  const scriptMarkers = [
    'GODOTCSX_CHECK_SCRIPT_SCENE=PASS',
    'GODOTCSX_CHECK_SCRIPT_INSTANCE=PASS',
    'GODOTCSX_CHECK_SCRIPT_INIT=PASS',
    'GODOTCSX_CHECK_SCRIPT_GET=PASS',
    'GODOTCSX_CHECK_SCRIPT_SET=PASS',
    'GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS',
    'GODOTCSX_CHECK_SCRIPT_PROCESS=PASS',
    'GODOTCSX_CHECK_SCRIPT_PROPERTIES=PASS',
    'GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS',
    'GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS',
    'GODOTCSX_CHECK_SCRIPT_FREE=PASS',
    'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
    'GODOTCSX_CHECK_HUD_INIT=PASS',
    'GODOTCSX_CHECK_HUD_READY=PASS',
    'GODOTCSX_CHECK_CONTROL_API=PASS',
    'GODOTCSX_CHECK_HUD_NOTIFICATION=PASS',
    'GODOTCSX_CHECK_HUD_PROCESS=PASS',
    'GODOTCSX_CHECK_GAMESTATE_INIT=PASS',
    'GODOTCSX_CHECK_GAMESTATE_READY=PASS',
    'GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS',
    'GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS',
    'GODOTCSX_CHECK_BASE_TYPE_MISMATCH=PASS',
    'GODOTCSX_CHECK_INT_BOUNDARY=PASS',
    'GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=PASS',
    'GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS',
    'GODOTCSX_CHECK_COLLECTIBLE_READY=PASS',
    'GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS',
    'GODOTCSX_CHECK_COLLECTIBLE_PROCESS=PASS',
    'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS',
    'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS',
  ];

  const requiredStage1Markers = [
    'GODOTCSX_CHECK_MANAGED_CALL=PASS',
    'GODOTCSX_CHECK_EXCEPTION=PASS',
    'GODOTCSX_CHECK_TASK_DELAY=PASS',
    'GODOTCSX_ENGINE=PASS',
    'GODOTCSX_FIRST_FRAME=PASS',
    'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS',
    'GODOTCSX_CHECK_NODE2D=PASS',
    'GODOTCSX_CHECK_GET_NAME=PASS',
    'GODOTCSX_CHECK_IS_INSIDE_TREE=PASS',
    'GODOTCSX_CHECK_NODE2D_PROCESS=PASS',
    'GODOTCSX_CHECK_SIGNAL_EMIT=PASS',
    'GODOTCSX_CHECK_SIGNAL_CONNECT=PASS',
    'GODOTCSX_CHECK_EXPORT_FIELD=PASS',
    'GODOTCSX_CHECK_TIMER_SIGNAL=PASS',
    aotStrip ? 'GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP' : 'GODOTCSX_CHECK_HOT_RELOAD=PASS',
    ...scriptMarkers,
  ];

  const supplementalStage1Markers = [
    'GODOTCSX_API_TABLE=PASS methods=',
    'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
    'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
    'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
    `GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`,
    `GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`,
    'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
    'GODOTCSX_AOT_REGISTERED_COUNT=',
    'GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS',
    ...(runtimeVariant === 'AOT' ? ['GODOTCSX_CHECK_AOT_SCENE=PASS', 'GODOTCSX_AOT_MODULE_REGISTERED='] : []),
  ];

  const stage1015WaitMarkers = requireStage1015 ? [
    'GODOTCSX_ALLOCATION_CALIBRATION=',
    'GODOTCSX_ASYNC_LIFETIME_RESULT=',
    'GODOTCSX_EXCEPTION_SEMANTICS_RESULT=',
    'GODOTCSX_HOST_ASYNC_VERIFY=',
    'GODOTCSX_CHECK_ASYNC_CROSS_FRAME=PASS',
    'GODOTCSX_CHECK_ASYNC_CANCEL=PASS',
    'GODOTCSX_CHECK_ASYNC_DESTROY_FREE=PASS',
    'GODOTCSX_CHECK_ASYNC_HANDLE_REUSE=PASS',
    'GODOTCSX_CHECK_EXCEPTION_SEMANTICS=PASS',
    'GODOTCSX_STAGE1_015_SUITE=PASS',
  ] : [];

  const stage2001WaitMarkers = requireStage2001 ? [
    'GODOTCSX_STAGE2_001_EXPORT=PASS',
    'GODOTCSX_STAGE2_001_SUITE=PASS',
  ] : [];

  const allStage1WaitMarkers = faultInjection
    ? [
        'GODOTCSX_SUBPACKAGE_GODOT=PASS',
        'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
        'GODOTCSX_MINIGAME_WASM=PASS',
        'GODOTCSX_MINIGAME_PCK=PASS',
        'GODOTCSX_ENGINE=PASS',
        'GODOTCSX_GODOT_BINDINGS=PASS',
        'GODOTCSX_FIRST_FRAME=PASS',
        'GODOTCSX_GODOT_HOST_BOOT=PASS',
        'GODOTCSX_AOT_REGISTERED_COUNT=',
        'GODOTCSX_FAULT_INJECTION_RESULT=',
        'GODOTCSX_CHECK_FAULT_INJECTION=PASS',
      ]
    : [...requiredStage1Markers, ...supplementalStage1Markers, ...stage1015WaitMarkers, ...stage2001WaitMarkers];

  const getMessages = () => report.events.flatMap(event => event.values || []).map(String);
  const hasMarker = marker => (boundedSoakMode && seenSoakMarkers.has(marker)) || getMessages().some(value => value.includes(marker));

  try {
    if (requestedHostProfile === 'stage1-010' && !hostSupportsStage1010) {
      throw new Error('Requested hostProfile=stage1-010, but packaged code/runtime.js does not expose STAGE1-010 activeTouches/handleWxTouch/handleWxHide.');
    }
    if (requestedHostProfile === 'stage1-011' && !hostSupportsStage1011) {
      throw new Error('Requested hostProfile=stage1-011, but packaged code/runtime.js does not expose STAGE1-011 playHostAudio/destroyHostAudio.');
    }
    if (effectiveHostProfile === 'stage1-011') {
      const cueResp = await fetch('assets/stage1-test-cue.wav');
      if (cueResp.ok) {
        const cueBytes = new Uint8Array(await cueResp.arrayBuffer());
        cueAssetVerified = cueBytes.length > 44
          && cueBytes[0] === 0x52 && cueBytes[1] === 0x49 && cueBytes[2] === 0x46 && cueBytes[3] === 0x46;
      }
      if (!cueAssetVerified) {
        throw new Error('STAGE1-011 mini-game package missing valid assets/stage1-test-cue.wav');
      }
      const idResp = await fetch('code/package-identity.js');
      if (idResp.ok) {
        const idSrc = await idResp.text();
        const idMatch = idSrc.match(/const PACKAGE_IDENTITY = (\{[^\n]+\});/);
        if (idMatch) {
          host.packageIdentity = JSON.parse(idMatch[1]);
        }
      }
    }
    if (commercial && dataPatchUrl) {
      const loadCjs = async (relPath, customRequire) => {
        const resp = await fetch(relPath);
        if (!resp.ok) throw new Error(`Failed to load ${relPath}: HTTP ${resp.status}`);
        const src = await resp.text();
        const m = { exports: {} };
        const req = customRequire || (id => { throw new Error(`Unsupported worker require: ${id}`); });
        const fn = new Function('exports', 'require', 'module', src);
        fn(m.exports, req, m);
        return m.exports;
      };
      const naclMod = await loadCjs('code/vendor/tweetnacl-1.0.3.nacl-fast.min.js');
      const shaMod = await loadCjs('code/vendor/fast-sha256-1.3.0.min.js');
      globalThis.__GODOTCSX_VENDOR_NACL__ = naclMod;
      globalThis.__GODOTCSX_VENDOR_SHA256__ = shaMod;
      const dpMod = await loadCjs('code/data-patch-runtime.js', id => {
        if (id.includes('tweetnacl')) return naclMod;
        if (id.includes('fast-sha256')) return shaMod;
        throw new Error(`Unsupported worker require: ${id}`);
      });
      globalThis.GodotCSXDataPatch = dpMod;
      host.dataPatchConfig = {
        manifestUrl: dataPatchUrl,
        publicKeyBase64: dataPatchPubkey || undefined,
        storageNamespace: 'worker-commercial',
      };
    }
    if (commercial) {
      const commercialArgs = [];
      if (autoPlayRounds > 0) commercialArgs.push(`--auto-play-rounds=${Math.floor(autoPlayRounds)}`);
      if (autoPlayPauseCycle) commercialArgs.push('--auto-play-pause-cycle=1');
      if (autoPlayResetSave) commercialArgs.push('--auto-play-reset-save=1');
      if (commercialArgs.length > 0) host.arguments = commercialArgs;
    } else if (faultInjection) {
      host.arguments = ['--stage1-fault-injection'];
    } else if (sceneSoak) {
      host.arguments = [
        '--stage1-scene-soak',
        `--soak-rounds=${soakRounds}`,
        `--soak-min-seconds=${soakMinSeconds}`,
        `--soak-warmup-rounds=${soakWarmupRounds}`,
        `--soak-post-gc=${soakPostGc ? 1 : 0}`,
        `--soak-post-touch=${soakPostTouch ? 1 : 0}`,
      ];
    }
    await host.boot();
    report.checks.engineStarted = Boolean(host.module);
    report.checks.subpackageGodot = hasMarker('GODOTCSX_SUBPACKAGE_GODOT=PASS');
    report.checks.subpackageAssets = hasMarker('GODOTCSX_SUBPACKAGE_ASSETS=PASS');
    report.checks.wasmPath = hasMarker('GODOTCSX_WX_WASM_PATH=PASS');
    report.checks.minigameWasm = hasMarker('GODOTCSX_MINIGAME_WASM=PASS');
    report.checks.pckRead = hasMarker('GODOTCSX_MINIGAME_PCK=PASS');

    const random = new Uint8Array(256);
    globalThis.crypto.getRandomValues(random);
    report.checks.randomValuesFromPlatform = random.some(value => value !== 0);

    if (commercial) {
      const commercialWaitMarkers = [
        'GODOTCSX_SUBPACKAGE_GODOT=PASS',
        'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
        'GODOTCSX_WX_WASM_PATH=PASS',
        'GODOTCSX_MINIGAME_WASM=PASS',
        'GODOTCSX_MINIGAME_PCK=PASS',
        'GODOTCSX_ENGINE=PASS',
        'GODOTCSX_GODOT_BINDINGS=PASS',
        'GODOTCSX_COMMERCIAL_MODE=PASS',
        'GODOTCSX_GODOT_HOST_BOOT=PASS',
        'GODOTCSX_FIRST_FRAME=PASS',
      ];
      if (waitMarker) commercialWaitMarkers.push(waitMarker);
      const deadline = performance.now() + timeoutMs;
      let lifecycleTriggeredDuringBattle = false;
      while (performance.now() < deadline) {
        if (triggerLifecycle && autoPlayRounds > 0 && !lifecycleTriggeredDuringBattle && hasMarker('GODOTCSX_GAME_BATTLE_ACTIVE=PASS')) {
          lifecycleTriggeredDuringBattle = true;
          for (const cb of (wxListeners.hide || []).slice()) cb({ __godotcsxSource: 'chrome-worker-simulation' });
          await new Promise(resolve => setTimeout(resolve, 120));
          for (const cb of (wxListeners.show || []).slice()) cb({ __godotcsxSource: 'chrome-worker-simulation' });
        }
        if (commercialWaitMarkers.every(m => hasMarker(m)) || report.fatalEvents.length > 0) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (triggerLifecycle && !lifecycleTriggeredDuringBattle && report.fatalEvents.length === 0) {
        for (const cb of (wxListeners.hide || []).slice()) cb({ __godotcsxSource: 'chrome-worker-simulation' });
        await new Promise(resolve => setTimeout(resolve, 120));
        for (const cb of (wxListeners.show || []).slice()) cb({ __godotcsxSource: 'chrome-worker-simulation' });
        await new Promise(resolve => setTimeout(resolve, 180));
      }
      const msgs = getMessages();
      const wasmMemoryValues = msgs
        .filter(value => value.includes('GODOTCSX_MEMORY_SAMPLE=') || value.includes('GODOTCSX_MEMORY_BASELINE='))
        .map(value => Number(value.slice(value.indexOf('=') + 1)))
        .filter(value => Number.isFinite(value) && value > 0);
      report.peakWasmMemoryBytes = wasmMemoryValues.length ? Math.max(...wasmMemoryValues) : 0;
      report.peakWasmMemoryMB = toMB(report.peakWasmMemoryBytes);
      report.checks.commercialMarkers = commercialWaitMarkers.every(m => msgs.some(v => v.includes(m)));
      report.checks.noFatalEvents = report.fatalEvents.length === 0;
      report.recordedAt = new Date().toISOString();
      postMessage({ type: 'stage0-record', record: report });
      return;
    }

    if (sceneSoak) {
      const soakWaitMarkers = [
        'GODOTCSX_SUBPACKAGE_GODOT=PASS',
        'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
        'GODOTCSX_WX_WASM_PATH=PASS',
        'GODOTCSX_MINIGAME_WASM=PASS',
        'GODOTCSX_MINIGAME_PCK=PASS',
        'GODOTCSX_ENGINE=PASS',
        'GODOTCSX_GODOT_BINDINGS=PASS',
        'GODOTCSX_FIRST_FRAME=PASS',
        'GODOTCSX_GODOT_HOST_BOOT=PASS',
        'GODOTCSX_SOAK_CONFIG=',
        'GODOTCSX_SOAK_BASELINE=',
        'GODOTCSX_SOAK_FINAL=',
        'GODOTCSX_SCENE_SOAK_SUMMARY=',
        'GODOTCSX_CHECK_SCENE_SOAK=PASS',
      ];
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (soakWaitMarkers.every(marker => hasMarker(marker)) || hasMarker('GODOTCSX_CHECK_SCENE_SOAK=FAIL') || report.fatalEvents.length > 0) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const workerHeapEnd = readWorkerJsHeapSnapshot();
      report.workerJsHeap = workerHeapEnd;
      report.workerPeakJsHeapUsedBytes = (workerHeapEnd.available && typeof workerHeapEnd.usedBytes === 'number') ? workerHeapEnd.usedBytes : null;
      report.workerPeakJsHeapUsedMB = (workerHeapEnd.available && typeof workerHeapEnd.usedMB === 'number') ? workerHeapEnd.usedMB : null;
      report.workerJsHeapUnavailableReason = workerHeapEnd.available ? null : workerHeapEnd.reason;
      report.checks.sceneSoakMarkers = soakWaitMarkers.every(marker => hasMarker(marker));
      report.checks.noFatalEvents = report.fatalEvents.length === 0;
      report.recordedAt = new Date().toISOString();
      postMessage({ type: 'stage0-record', record: report });
      return;
    }

    if (faultInjection) {
      const waitStarted = performance.now();
      const deadline = waitStarted + timeoutMs;
      while (performance.now() < deadline) {
        if (allStage1WaitMarkers.every(marker => hasMarker(marker)) || report.fatalEvents.length > 0) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const msgs = getMessages();
      report.checks.faultInjectionMarkers = allStage1WaitMarkers.every(marker => msgs.some(v => v.includes(marker)));
      report.checks.noFatalEvents = report.fatalEvents.length === 0;
      const wasmMemoryValues = msgs
        .filter(value => value.includes('GODOTCSX_MEMORY_SAMPLE=') || value.includes('GODOTCSX_MEMORY_BASELINE=') || value.includes('GODOTCSX_MEMORY_BENCHMARK='))
        .map(value => Number(value.slice(value.indexOf('=') + 1)))
        .filter(value => Number.isFinite(value) && value > 0);
      report.peakWasmMemoryBytes = wasmMemoryValues.length ? Math.max(...wasmMemoryValues) : 0;
      report.peakWasmMemoryMB = toMB(report.peakWasmMemoryBytes);
      report.recordedAt = new Date().toISOString();
      postMessage({ type: 'stage0-record', record: report });
      return;
    }

    if (effectiveHostProfile !== 'stage1-010' && effectiveHostProfile !== 'stage1-011') {
      const touches = [];
      const onTouch = event => touches.push(event.changedTouches?.[0]);
      host.addListener(host.canvas, 'touchstart', onTouch);
      for (const cb of wxListeners.touchstart.slice()) {
        cb({ __godotcsxSource: 'chrome-worker-simulation', changedTouches: [{ identifier: 7, x: 23, y: 41 }] });
      }
      host.removeListener(host.canvas, 'touchstart', onTouch);
      report.checks.touchCoordinatesAdapted = touches.length === 1
        && touches[0].identifier === 7
        && touches[0].clientX === 23
        && touches[0].clientY === 41;
      console.log(`GODOTCSX_MINIGAME_TOUCH=${report.checks.touchCoordinatesAdapted ? 'PASS' : 'FAIL'}`);
    }

    const waitStarted = performance.now();
    const deadline = waitStarted + timeoutMs;
    const minSampleGrace = waitStarted + 2500;
    const workerMemorySamples = [];
    const sampleWorkerMemory = () => {
      if (performance.memory && typeof performance.memory.usedJSHeapSize === 'number') {
        workerMemorySamples.push({
          elapsedMs: performance.now(),
          jsHeapUsedBytes: performance.memory.usedJSHeapSize,
          jsHeapTotalBytes: performance.memory.totalJSHeapSize ?? null,
        });
      }
    };
    sampleWorkerMemory();
    while (performance.now() < deadline) {
      sampleWorkerMemory();
      const allFound = allStage1WaitMarkers.every(marker => hasMarker(marker));
      const hasMemorySample = hasMarker('GODOTCSX_MEMORY_SAMPLE=');
      if (allFound && (hasMemorySample || performance.now() >= minSampleGrace)) {
        break;
      }
      if (report.fatalEvents.length > 0) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // STAGE1-010 / STAGE1-011: Drive batched touch + cancel + 3-cycle resume + startup timeline (and STAGE1-011 audio lifecycle)
    // while keeping legacy-009 and archived stage1-010 packages 100% backward compatible!
    if (effectiveHostProfile === 'stage1-010' || effectiveHostProfile === 'stage1-011') {
      const emitWx = (channel, payload) => {
        for (const cb of (wxListeners[channel] || []).slice()) {
          cb(Object.assign({ __godotcsxSource: 'chrome-worker-simulation' }, payload));
        }
      };
      const waitFrames = async count => {
        for (let i = 0; i < count; i++) {
          await new Promise(resolve => nativeRequestAnimationFrame(resolve));
        }
      };
      const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));
      const tapZone = async (id, x, y) => {
        emitWx('touchstart', { changedTouches: [{ identifier: id, x, y }] });
        await waitFrames(1);
        emitWx('touchend', { changedTouches: [{ identifier: id, x, y }] });
      };
      if (report.fatalEvents.length === 0 && hasMarker('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS')) {
        if (effectiveHostProfile === 'stage1-011') {
          // Verify pre-gesture audio trigger is blocked before any touchstart unlocks user gesture.
          host.playHostAudio('chrome-worker-simulation', 0);
        }
        // Basic coordinate adaptation probe after scene scripts are ready so host -> Godot -> C# stays 1-to-1.
        const touches = [];
        const onTouch = event => touches.push(event.changedTouches?.[0]);
        host.addListener(host.canvas, 'touchstart', onTouch);
        emitWx('touchstart', { changedTouches: [{ identifier: 7, x: 23, y: 41 }] });
        emitWx('touchend', { changedTouches: [{ identifier: 7, x: 23, y: 41 }] });
        host.removeListener(host.canvas, 'touchstart', onTouch);
        report.checks.touchCoordinatesAdapted = touches.length === 1
          && touches[0].identifier === 7
          && touches[0].clientX === 23
          && touches[0].clientY === 41
          && host.activeTouches.size === 0;
        console.log(`GODOTCSX_MINIGAME_TOUCH=${report.checks.touchCoordinatesAdapted ? 'PASS' : 'FAIL'}`);
        if (effectiveHostProfile === 'stage1-011') {
          const cbDeadline = performance.now() + 800;
          while (performance.now() < cbDeadline && !hasMarker('action=cb_play ')) {
            await waitMs(15);
          }
          await waitMs(25);
        }
        await waitFrames(1);

        // Simultaneous batched two-finger start -> partial release -> move -> explicit platform touchcancel
        emitWx('touchstart', { changedTouches: [{ identifier: 10, x: 80, y: 60 }, { identifier: 20, x: 140, y: 90 }] });
        await waitFrames(1);
        emitWx('touchend', { changedTouches: [{ identifier: 10, x: 80, y: 60 }] });
        await waitFrames(1);
        emitWx('touchmove', { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });
        await waitFrames(1);
        emitWx('touchcancel', { changedTouches: [{ identifier: 20, x: 180, y: 110 }] });
        await waitFrames(2);

        // 3 consecutive hide/show cycles: Cycle 1 holds two batched fingers across wx.onHide; Cycles 2-3 hold one finger;
        // in stage1-011, Cycle 3 holds on STOP zone to verify hide/show while stopped + destroy/late-callback/reload cleanup!
        for (let cycle = 1; cycle <= 3; cycle++) {
          if (effectiveHostProfile === 'stage1-011' && cycle === 3) {
            await tapZone(301, 30, 12);
            await waitMs(35);
            emitWx('audioInterruptionBegin', { cycle: 1 });
            await waitFrames(1);
            emitWx('audioInterruptionEnd', { cycle: 1 });
            await waitMs(35);
            await tapZone(302, 90, 12);
            await waitFrames(1);
            await tapZone(303, 30, 12);
            await waitMs(35);
            await tapZone(304, 150, 12);
            await waitFrames(1);
            emitWx('audioInterruptionBegin', { cycle: 2 });
            await waitFrames(1);
            emitWx('audioInterruptionEnd', { cycle: 2 });
            await waitFrames(1);
            emitWx('touchstart', { changedTouches: [{ identifier: 103, x: 150, y: 12 }] });
          } else if (cycle === 1) {
            emitWx('touchstart', { changedTouches: [{ identifier: 101, x: 40, y: 30 }, { identifier: 102, x: 100, y: 70 }] });
          } else {
            emitWx('touchstart', { changedTouches: [{ identifier: 100 + cycle, x: 40 * cycle, y: 30 * cycle }] });
          }
          await waitFrames(1);
          emitWx('hide', { mode: 'back', cycle });
          await waitFrames(2);
          emitWx('show', { scene: 1001, cycle });
          await waitFrames(5);
          if (effectiveHostProfile === 'stage1-011' && cycle === 3) {
            const ctxBeforeDestroy = mockAudioContexts[mockAudioContexts.length - 1];
            await tapZone(203, 210, 12);
            await waitFrames(1);
            // Fire late stale callback on destroyed mock context to prove post-destroy guard in live WASM Worker!
            if (ctxBeforeDestroy) {
              for (const saved of ctxBeforeDestroy.savedCallbacks.filter(s => s.name === 'onPlay')) {
                saved.fn();
              }
            }
            await tapZone(305, 30, 12);
            await waitMs(40);
            await tapZone(306, 150, 12);
            await waitFrames(1);
            await tapZone(307, 210, 12);
            await waitFrames(2);
          } else {
            emitWx('touchstart', { changedTouches: [{ identifier: 200 + cycle, x: 90 + 10 * cycle, y: 70 + 10 * cycle }] });
            emitWx('touchmove', { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });
            emitWx('touchend', { changedTouches: [{ identifier: 200 + cycle, x: 105 + 10 * cycle, y: 80 + 10 * cycle }] });
            await waitMs(effectiveHostProfile === 'stage1-011' ? 35 : 0);
            await waitFrames(2);
          }
        }
        sampleWorkerMemory();
      }

      const postSimMessages = getMessages();
      report.checks.touchSceneChainSimulated = postSimMessages.some(v => v.includes('GODOTCSX_GODOT_INPUT type=screen_touch'))
        && postSimMessages.some(v => v.includes('GODOTCSX_GODOT_INPUT type=screen_drag'))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_TOUCH script=MyCSharpNode'))
        && postSimMessages.some(v => v.includes('GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode'))
        && host.activeTouches.size === 0;
      report.checks.batchedTouchAndCancelSimulated = postSimMessages.some(v => v.includes('GODOTCSX_HOST_TOUCH ') && v.includes(':2/2'))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_TOUCH ') && v.includes('phase=cancel') && v.includes('cancel_reason=wx.onHide'))
        && postSimMessages.some(v => v.includes('GODOTCSX_HUD_TOUCH_FEEDBACK ') && v.includes('phase=cancel') && v.includes('size=320x96'));
      report.checks.resumeLifecycleSimulated = [1, 2, 3].every(c =>
        postSimMessages.some(v => v.includes('GODOTCSX_HOST_LIFECYCLE') && v.includes(`phase=hide cycle=${c}`))
        && postSimMessages.some(v => v.includes('GODOTCSX_HOST_LIFECYCLE') && v.includes(`phase=show cycle=${c}`))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode') && v.includes(`phase=focus_out cycle=${c}`))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode') && v.includes(`phase=focus_in cycle=${c}`))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_POST_RESUME_FRAME script=MyCSharpNode') && v.includes(`cycle=${c}`) && v.includes('post_resume_frames=3'))
        && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_POST_RESUME_FRAME script=GameStateNode') && v.includes(`cycle=${c}`) && v.includes('post_resume_frames=3'))
      ) && host.activeTouches.size === 0;
      const startupLine = postSimMessages.find(v => v.startsWith('GODOTCSX_STARTUP_TIMELINE='));
      report.startupTimeline = startupLine ? JSON.parse(startupLine.slice('GODOTCSX_STARTUP_TIMELINE='.length)) : null;
      const audioLine = postSimMessages.find(v => v.startsWith('GODOTCSX_AUDIO_DRIVER='));
      report.audioDriver = audioLine ? (audioLine.match(/name=([^\s]+)/)?.[1] || null) : null;
      report.checks.startupTimelineRecorded = Boolean(report.startupTimeline && report.startupTimeline.milestonesMs && report.startupTimeline.milestonesMs.firstFrameMs != null);

      if (effectiveHostProfile === 'stage1-011') {
        const capsLine = postSimMessages.find(v => v.startsWith('GODOTCSX_AUDIO_CAPABILITIES='));
        report.audioCapabilities = capsLine ? JSON.parse(capsLine.slice('GODOTCSX_AUDIO_CAPABILITIES='.length)) : null;
        report.hostAudioFirstTriggerStatus = host.hostAudioFirstTrigger ? host.hostAudioFirstTrigger.status : null;
        report.hostAudioFirstTriggerLatencyMs = host.hostAudioFirstTriggerLatencyMs;
        report.hostAudioLastRetriggerLatencyMs = host.hostAudioLastRetriggerLatencyMs ?? null;
        report.checks.hostAudioLifecycleSimulated = Boolean(report.audioCapabilities)
          && postSimMessages.some(v => v.includes('GODOTCSX_CSHARP_AUDIO script=MyCSharpNode'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('reason=no_user_gesture'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('action=cb_play'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('overlap_prevented=true'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('action=show_resume') && v.includes('was_playing=true') && v.includes('resumed=true'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('action=show_resume') && v.includes('was_playing=false') && v.includes('resumed=false'))
          && postSimMessages.some(v => v.includes('GODOTCSX_HOST_AUDIO ') && v.includes('action=late_callback_ignored'))
          && host.hostAudioCtx === null;
      }
    } else {
      const legacyMessages = getMessages();
      const audioLine = legacyMessages.find(v => v.startsWith('GODOTCSX_AUDIO_DRIVER='));
      report.audioDriver = audioLine ? (audioLine.match(/name=([^\s]+)/)?.[1] || null) : null;
      report.startupTimeline = null;
    }

    sampleWorkerMemory();
    const workerPeakJsHeapUsedBytes = workerMemorySamples.length
      ? Math.max(...workerMemorySamples.map(item => item.jsHeapUsedBytes || 0))
      : 0;
    report.workerMemorySamples = workerMemorySamples;
    report.workerPeakJsHeapUsedBytes = workerPeakJsHeapUsedBytes;
    report.workerPeakJsHeapUsedMB = toMB(workerPeakJsHeapUsedBytes);

    const messages = getMessages();
    const hotReloadPassLeaked = aotStrip && messages.some(value => value.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS'));
    report.checks.hotReloadIsolation = !hotReloadPassLeaked;

    report.godotMarkers = requiredStage1Markers.map(marker => ({
      marker,
      passed: messages.some(value => value.includes(marker)),
    }));
    report.supplementalMarkers = supplementalStage1Markers.map(marker => ({
      marker,
      passed: messages.some(value => value.includes(marker)),
    }));
    report.requiredMarkerCount = requiredStage1Markers.length;
    report.checks.godotManagedChecks = report.godotMarkers.every(item => item.passed)
      && report.supplementalMarkers.every(item => item.passed)
      && report.fatalEvents.length === 0;

    const stage1010ChecksOk = (effectiveHostProfile !== 'stage1-010' && effectiveHostProfile !== 'stage1-011') || (
      report.checks.touchSceneChainSimulated
      && report.checks.batchedTouchAndCancelSimulated
      && report.checks.resumeLifecycleSimulated
      && report.checks.startupTimelineRecorded
    );
    const stage1011ChecksOk = effectiveHostProfile !== 'stage1-011' || Boolean(report.checks.hostAudioLifecycleSimulated);
    const hostChecksOk = report.checks.engineStarted
      && report.checks.subpackageGodot
      && report.checks.subpackageAssets
      && report.checks.wasmPath
      && report.checks.minigameWasm
      && report.checks.pckRead
      && report.checks.randomValuesFromPlatform
      && report.checks.touchCoordinatesAdapted
      && stage1010ChecksOk
      && stage1011ChecksOk
      && report.checks.hotReloadIsolation
      && report.checks.godotManagedChecks;
    report.checks.minigameHost = hostChecksOk;
    console.log(`GODOTCSX_MINIGAME_HOST=${hostChecksOk ? 'PASS' : 'FAIL'}`);

    const hostMarkerNames = [
      'GODOTCSX_SUBPACKAGE_GODOT=PASS',
      'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
      'GODOTCSX_WX_WASM_PATH=PASS',
      'GODOTCSX_MINIGAME_WASM=PASS',
      'GODOTCSX_MINIGAME_PCK=PASS',
      'GODOTCSX_MINIGAME_TOUCH=PASS',
      'GODOTCSX_MINIGAME_HOST=PASS',
    ];
    const finalMessages = getMessages();
    report.hostMarkers = hostMarkerNames.map(marker => ({
      marker,
      passed: finalMessages.some(value => value.includes(marker)),
    }));
    report.sceneCheck = finalMessages.some(value => value.includes('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS'))
      ? 'PASS'
      : finalMessages.some(value => value.includes('GODOTCSX_CHECK_SCENE_INSTANTIATE=SKIP'))
        ? 'SKIP'
        : 'MISSING';
    report.aotRegisteredModules = finalMessages
      .filter(value => value.startsWith('GODOTCSX_AOT_MODULE_REGISTERED='))
      .map(value => value.slice('GODOTCSX_AOT_MODULE_REGISTERED='.length));
    report.aotRegisteredCountLine = finalMessages.find(value => value.startsWith('GODOTCSX_AOT_REGISTERED_COUNT=')) || null;
    report.nativeEntryLine = finalMessages.find(value => value.startsWith('GODOTCSX_NATIVE_ENTRY_VERIFIED=')) || null;

    const wasmMemoryValues = finalMessages
      .filter(value => value.includes('GODOTCSX_MEMORY_SAMPLE=') || value.includes('GODOTCSX_MEMORY_BASELINE=') || value.includes('GODOTCSX_MEMORY_BENCHMARK='))
      .map(value => Number(value.slice(value.indexOf('=') + 1)))
      .filter(value => Number.isFinite(value) && value > 0);
    const peakWasmMemoryBytes = wasmMemoryValues.length ? Math.max(...wasmMemoryValues) : 0;
    report.wasmMemorySamples = finalMessages
      .filter(value => value.includes('GODOTCSX_MEMORY_SAMPLE='))
      .map(value => Number(value.split('GODOTCSX_MEMORY_SAMPLE=')[1]))
      .filter(value => Number.isFinite(value) && value > 0);
    report.peakWasmMemoryBytes = peakWasmMemoryBytes;
    report.peakWasmMemoryMB = toMB(peakWasmMemoryBytes);
    report.recordedAt = new Date().toISOString();

    for (const [name, passed] of Object.entries(report.checks)) {
      const label = name.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase();
      console.log(`GODOTCSX_MINIGAME_CHECK_${label}=${passed ? 'PASS' : 'FAIL'}`);
    }
    if (Object.values(report.checks).some(passed => !passed)) {
      const missingRequired = report.godotMarkers.filter(item => !item.passed).map(item => item.marker);
      const missingSupp = report.supplementalMarkers.filter(item => !item.passed).map(item => item.marker);
      throw new Error(`Mini-game worker checks failed: ${JSON.stringify({ checks: report.checks, missingRequired, missingSupp, fatalCount: report.fatalEvents.length })}`);
    }
    postMessage({ type: 'stage0-record', record: report });
  } catch (error) {
    host.fail(error);
    report.error = error.stack || String(error);
    report.recordedAt = new Date().toISOString();
    postMessage({ type: 'stage0-record', record: report });
  }
};
