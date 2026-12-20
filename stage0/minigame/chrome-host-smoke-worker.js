'use strict';

const nativeWasm = globalThis.WebAssembly;
const nativeCrypto = globalThis.crypto;
const nativeRequestAnimationFrame = globalThis.requestAnimationFrame.bind(globalThis);
const nativeCancelAnimationFrame = globalThis.cancelAnimationFrame.bind(globalThis);
const report = {
  environment: 'Chrome worker with simulated WeChat APIs',
  checks: {},
  events: [],
};
let registeredTouchStart;
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...values) => {
    const textValues = values.map(String);
    report.events.push({ type: 'console', level, values: textValues, elapsedMs: performance.now() });
    postMessage({ level, values: textValues, time: performance.now() });
  };
}
addEventListener('error', event => console.error(event.error?.stack || event.message));
addEventListener('unhandledrejection', event => console.error(event.reason?.stack || event.reason));

onmessage = async ({ data }) => {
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

  try {
    await host.boot();
    report.checks.engineStarted = Boolean(host.module);
    report.checks.wasmPath = report.events.some(event => event.values.includes('GODOTCSX_WX_WASM_PATH=PASS'));
    report.checks.pckRead = report.events.some(event => event.values.includes('GODOTCSX_MINIGAME_PCK=PASS'));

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

    const markerNames = [
      'GODOTCSX_CHECK_MANAGED_CALL',
      'GODOTCSX_CHECK_EXCEPTION',
      'GODOTCSX_CHECK_TASK_DELAY',
      'GODOTCSX_CHECK_NODE2D',
      'GODOTCSX_CHECK_NODE2D_PROCESS',
      'GODOTCSX_CHECK_TIMER_SIGNAL',
      'GODOTCSX_CHECK_HOT_RELOAD',
      'GODOTCSX_MONO_UNMANAGED_ENTRY',
      'GODOTCSX_ENGINE',
    ];
    const waitForManagedChecks = async () => {
      const required = new Set(markerNames.map(name => name + '=PASS'));
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        const found = new Set(report.events.flatMap(event => event.values));
        if ([...required].every(marker => [...found].some(value => value.startsWith(marker)))) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    await waitForManagedChecks();
    report.godotMarkers = markerNames.map(name => {
      const marker = name + '=PASS';
      return { marker, passed: report.events.some(event => event.values.some(value => value.startsWith(marker))) };
    });
    report.checks.godotManagedChecks = report.godotMarkers.every(item => item.passed);
    report.recordedAt = new Date().toISOString();
    for (const [name, passed] of Object.entries(report.checks)) {
      const label = name.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase();
      console.log(`GODOTCSX_MINIGAME_${label}=${passed ? 'PASS' : 'FAIL'}`);
    }
    if (Object.values(report.checks).some(passed => !passed)) {
      throw new Error(`Mini-game worker checks failed: ${JSON.stringify(report.checks)}`);
    }
    postMessage({ type: 'stage0-record', record: report });
  } catch (error) {
    host.fail(error);
    report.error = error.stack || String(error);
    report.recordedAt = new Date().toISOString();
    postMessage({ type: 'stage0-record', record: report });
  }
};
