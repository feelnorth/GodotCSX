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
const FATAL_PATTERN = /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync/;

for (const level of ['log', 'warn', 'error']) {
  console[level] = (...values) => {
    const textValues = values.map(String);
    const entry = { type: 'console', level, values: textValues, elapsedMs: performance.now() };
    report.events.push(entry);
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
  const route = String(data.route || (aotStrip ? 'net10-aot-strip-eh-js' : 'net10-aot-eh-js'));
  const timeoutMs = Math.max(5000, Number(data.timeoutMs || 60000));
  const runtimeVariant = /(?:^|-)aot(?:-|$)/.test(route) ? 'AOT' : 'INTERPRETER';

  report.route = route;
  report.aotStrip = aotStrip;
  report.runtimeVariant = runtimeVariant;
  report.timeoutMs = timeoutMs;

  globalThis.wx = {
    createCanvas: () => data.canvas,
    getWindowInfo: () => ({ windowWidth: 640, windowHeight: 360, pixelRatio: 1, platform: 'Chrome simulation' }),
    requestAnimationFrame: nativeRequestAnimationFrame,
    cancelAnimationFrame: nativeCancelAnimationFrame,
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
    onTouchStart(callback) { registeredTouchStart = callback; },
    offTouchStart(callback) { if (registeredTouchStart === callback) registeredTouchStart = undefined; },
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
    'GODOTCSX_API_TABLE=PASS methods=38 ',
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

  const allStage1WaitMarkers = [...requiredStage1Markers, ...supplementalStage1Markers];

  const getMessages = () => report.events.flatMap(event => event.values || []).map(String);
  const hasMarker = marker => getMessages().some(value => value.includes(marker));

  try {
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

    const touches = [];
    const onTouch = event => touches.push(event.changedTouches?.[0]);
    host.addListener(host.canvas, 'touchstart', onTouch);
    registeredTouchStart({ changedTouches: [{ identifier: 7, x: 23, y: 41 }] });
    host.removeListener(host.canvas, 'touchstart', onTouch);
    report.checks.touchCoordinatesAdapted = touches.length === 1
      && touches[0].identifier === 7
      && touches[0].clientX === 23
      && touches[0].clientY === 41;
    console.log(`GODOTCSX_MINIGAME_TOUCH=${report.checks.touchCoordinatesAdapted ? 'PASS' : 'FAIL'}`);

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

    const hostChecksOk = report.checks.engineStarted
      && report.checks.subpackageGodot
      && report.checks.subpackageAssets
      && report.checks.wasmPath
      && report.checks.minigameWasm
      && report.checks.pckRead
      && report.checks.randomValuesFromPlatform
      && report.checks.touchCoordinatesAdapted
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
