'use strict';

const assert = require('node:assert/strict');
const { Stage0MiniGameHost } = require('../minigame/runtime.js');

async function main() {
  const listeners = new Set();
  const requests = { subpackages: [], pckPath: '', wasmPath: '', installedPack: null, mainArguments: [] };
  let entropyCall = 0;
  const canvas = { style: {}, addEventListener() {}, removeEventListener() {} };
  const api = {
    createCanvas: () => canvas,
    getWindowInfo: () => ({ windowWidth: 320, windowHeight: 180, pixelRatio: 2 }),
    requestAnimationFrame: callback => setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
    loadSubpackage({ name, success }) { requests.subpackages.push(name); success(); },
    getFileSystemManager() {
      return { readFile({ filePath, success }) {
        requests.pckPath = filePath;
        success({ data: new Uint8Array([1, 2, 3, 4]).buffer });
      } };
    },
    getRandomValues({ length, success }) {
      const bytes = new Uint8Array(length);
      bytes.fill(++entropyCall);
      setTimeout(() => success({ randomValues: bytes.buffer }), 0);
    },
    onTouchStart(callback) { listeners.add(callback); },
    offTouchStart(callback) { listeners.delete(callback); },
  };
  const wasm = {
    instantiate(path, imports) {
      requests.wasmPath = path;
      assert.equal(imports.env.mockWasmImport, true);
      return Promise.resolve({ instance: {}, module: {} });
    },
  };
  const platform = { wx: api, WXWebAssembly: wasm, WebAssembly };
  const fakeModule = {
    FS: {
      mkdirTree() {},
      writeFile(path, bytes) { requests.installedPack = { path, bytes: Array.from(bytes) }; },
    },
    initConfig() {},
    callMain(args) { requests.mainArguments = args; },
  };
  const host = new Stage0MiniGameHost(platform, {
    createModule: async options => {
      options.instantiateWasm({ env: { mockWasmImport: true } }, () => undefined);
      await new Promise(resolve => setTimeout(resolve, 0));
      return fakeModule;
    },
  });

  await host.boot();
  assert.equal(platform.WebAssembly.RuntimeError, WebAssembly.RuntimeError);
  assert.equal(platform.WebAssembly.instantiate, wasm.instantiate);
  assert.ok(new platform.WebAssembly.RuntimeError('test') instanceof WebAssembly.RuntimeError);

  const platformWithoutNativeWasm = { wx: api, WXWebAssembly: wasm };
  const fallbackHost = new Stage0MiniGameHost(platformWithoutNativeWasm);
  fallbackHost.configureGlobals();
  assert.ok(new platformWithoutNativeWasm.WebAssembly.RuntimeError('test') instanceof Error);
  assert.equal(platformWithoutNativeWasm.WebAssembly.instantiate, wasm.instantiate);

  const platformWithRuntimeError = { wx: api, WXWebAssembly: { ...wasm, RuntimeError: WebAssembly.RuntimeError } };
  new Stage0MiniGameHost(platformWithRuntimeError).configureGlobals();
  assert.equal(platformWithRuntimeError.WebAssembly.RuntimeError, WebAssembly.RuntimeError);
  assert.deepEqual(requests.subpackages.sort(), ['assets', 'godot']);
  assert.equal(requests.pckPath, 'subpackage/assets/godot.pck.bin.txt');
  assert.equal(requests.wasmPath, 'subpackage/godot/godot.wasm.br');
  assert.equal(requests.installedPack.path, '/godotcsx-stage0/godot.pck');
  assert.deepEqual(requests.installedPack.bytes, [1, 2, 3, 4]);
  assert.deepEqual(requests.mainArguments, ['--main-pack', '/godotcsx-stage0/godot.pck']);

  const random = new Uint8Array(40_000);
  platform.crypto.getRandomValues(random);
  assert.equal(random[0], 1);
  const refill = host.entropyRequest;
  assert.ok(refill, 'A new platform entropy request should begin as the cache runs low.');
  await refill;
  const acrossBoundary = new Uint8Array(40_000);
  platform.crypto.getRandomValues(acrossBoundary);
  assert.equal(acrossBoundary[0], 1);
  assert.equal(acrossBoundary[25_535], 1);
  assert.equal(acrossBoundary[25_536], 2);

  let touchEvent;
  const callback = event => { touchEvent = event; };
  host.addListener(canvas, 'touchstart', callback);
  assert.equal(listeners.size, 1);
  [...listeners][0]({ changedTouches: [{ identifier: 9, x: 21, y: 37 }] });
  assert.equal(touchEvent.changedTouches[0].clientX, 21);
  assert.equal(touchEvent.changedTouches[0].clientY, 37);
  host.removeListener(canvas, 'touchstart', callback);
  assert.equal(listeners.size, 0);

  // STAGE1-010: Full touch state machine (start/move/end/cancel, pixelRatio scaling, primary switching,
  // duplicate listener prevention, stale/duplicate dedup, onHide active-touch cancel, visibilitychange/blur/focus,
  // and 3 consecutive hide/show cycles + monotonic startup timeline).
  const wxRegistry = {
    onTouchStart: [],
    onTouchMove: [],
    onTouchEnd: [],
    onTouchCancel: [],
    onHide: [],
    onShow: [],
    onWindowResize: [],
  };
  const toastCalls = [];
  const touchLifecycleApi = {
    createCanvas: () => ({ style: {} }),
    getWindowInfo: () => ({ windowWidth: 320, windowHeight: 180, pixelRatio: 2 }),
    requestAnimationFrame: cb => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
    showToast(arg) { toastCalls.push(arg); },
    loadSubpackage({ name, success }) { setTimeout(() => success(), name === 'godot' ? 5 : 20); },
    getFileSystemManager() {
      return {
        readFile({ success }) {
          setTimeout(() => success({ data: new Uint8Array([7, 8, 9]).buffer }), 10);
        },
      };
    },
    getRandomValues({ length, success }) {
      const bytes = new Uint8Array(length);
      bytes.fill(0xab);
      setTimeout(() => success({ randomValues: bytes.buffer }), 0);
    },
    onTouchStart(cb) { wxRegistry.onTouchStart.push(cb); },
    offTouchStart(cb) { wxRegistry.onTouchStart = wxRegistry.onTouchStart.filter(f => f !== cb); },
    onTouchMove(cb) { wxRegistry.onTouchMove.push(cb); },
    offTouchMove(cb) { wxRegistry.onTouchMove = wxRegistry.onTouchMove.filter(f => f !== cb); },
    onTouchEnd(cb) { wxRegistry.onTouchEnd.push(cb); },
    offTouchEnd(cb) { wxRegistry.onTouchEnd = wxRegistry.onTouchEnd.filter(f => f !== cb); },
    onTouchCancel(cb) { wxRegistry.onTouchCancel.push(cb); },
    offTouchCancel(cb) { wxRegistry.onTouchCancel = wxRegistry.onTouchCancel.filter(f => f !== cb); },
    onHide(cb) { wxRegistry.onHide.push(cb); },
    offHide(cb) { wxRegistry.onHide = wxRegistry.onHide.filter(f => f !== cb); },
    onShow(cb) { wxRegistry.onShow.push(cb); },
    offShow(cb) { wxRegistry.onShow = wxRegistry.onShow.filter(f => f !== cb); },
    onWindowResize(cb) { wxRegistry.onWindowResize.push(cb); },
    offWindowResize(cb) { wxRegistry.onWindowResize = wxRegistry.onWindowResize.filter(f => f !== cb); },
  };
  let wasmInstantiatedBeforeAssetsDone = false;
  const phaseOrder = [];
  const lifecyclePlatform = { wx: touchLifecycleApi, WXWebAssembly: {
    instantiate(p, imports) {
      phaseOrder.push('wasm_start');
      if (!phaseOrder.includes('assets_done')) wasmInstantiatedBeforeAssetsDone = true;
      return Promise.resolve({ instance: {}, module: {} });
    },
  }, WebAssembly };
  const origLoadSub = touchLifecycleApi.loadSubpackage;
  touchLifecycleApi.loadSubpackage = ({ name, success }) => origLoadSub({
    name,
    success: () => {
      phaseOrder.push(`${name}_done`);
      success();
    },
  });
  const capturedLogs = [];
  const origConsoleLog = console.log;
  console.log = (...args) => { capturedLogs.push(args.map(String).join(' ')); };
  let lifecycleHost;
  try {
    lifecycleHost = new Stage0MiniGameHost(lifecyclePlatform, {
      startupMode: 'experimental-parallel',
      createModule: async opts => {
        opts.instantiateWasm({}, () => undefined);
        return {
          FS: { mkdirTree() {}, writeFile() {} },
          initConfig() {},
          callMain() {
            opts.print('GODOTCSX_AUDIO_DRIVER=name=Dummy playback_verified=false');
            opts.print('GODOTCSX_GODOT_BINDINGS=PASS');
            opts.print('GODOTCSX_AOT_REGISTERED_COUNT=8 managed=1');
            opts.print('GODOTCSX_GODOT_HOST_BOOT=PASS');
            opts.print('GODOTCSX_FIRST_FRAME=PASS');
            opts.print('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS');
          },
        };
      },
    });
    await lifecycleHost.boot();
  } finally {
    console.log = origConsoleLog;
  }

  assert.equal('ontouchstart' in lifecyclePlatform, true, 'Platform must expose ontouchstart for Godot touchscreen detection');
  assert.equal(wasmInstantiatedBeforeAssetsDone, true, 'experimental-parallel opt-in mode must overlap WXWebAssembly.instantiate with assets subpackage/readPack');
  assert.equal(toastCalls.length, 0, 'Default/parallel fail-only toast policy must not spam wx.showToast on normal PASS logs');
  const timelineLine = capturedLogs.find(line => line.startsWith('GODOTCSX_STARTUP_TIMELINE='));
  assert(timelineLine, 'Host must emit GODOTCSX_STARTUP_TIMELINE=');
  const timeline = JSON.parse(timelineLine.slice('GODOTCSX_STARTUP_TIMELINE='.length));
  assert.equal(timeline.startupMode, 'experimental-parallel');
  assert.equal(timeline.parallelWasmAndAssets, true);
  assert.equal(timeline.toastPolicy, 'fail-only');
  assert.equal(timeline.audioDriver, 'Dummy');
  for (const key of ['js_entry', 'subpackage_godot', 'subpackage_assets', 'entropy', 'pck_read', 'wasm_instantiate', 'pck_mount', 'call_main', 'aot_init', 'first_frame', 'queue_free']) {
    assert(timeline.phases[key], `Missing startup phase: ${key}`);
  }

  // Default startupMode MUST be sequential (unverified parallel instantiation is NOT default), with fail-only toast policy.
  const defaultPhaseOrder = [];
  const defaultToasts = [];
  const defaultLogs = [];
  const defaultApi = {
    ...touchLifecycleApi,
    showToast(arg) { defaultToasts.push(arg); },
    loadSubpackage({ name, success }) {
      setTimeout(() => { defaultPhaseOrder.push(`${name}_done`); success(); }, name === 'godot' ? 5 : 20);
    },
    getFileSystemManager() {
      return {
        readFile({ success }) {
          setTimeout(() => { defaultPhaseOrder.push('pck_read_done'); success({ data: new Uint8Array([7, 8, 9]).buffer }); }, 10);
        },
      };
    },
  };
  const defaultPlatform = {
    wx: defaultApi,
    WXWebAssembly: {
      instantiate() {
        defaultPhaseOrder.push('wasm_start');
        return Promise.resolve({ instance: {}, module: {} });
      },
    },
    WebAssembly,
  };
  const origLog2 = console.log;
  console.log = (...args) => defaultLogs.push(args.map(String).join(' '));
  let defaultHost;
  try {
    defaultHost = new Stage0MiniGameHost(defaultPlatform, {
      createModule: async opts => {
        opts.instantiateWasm({}, () => undefined);
        return {
          FS: { mkdirTree() {}, writeFile() {} },
          initConfig() {},
          callMain() {
            opts.print('GODOTCSX_AUDIO_DRIVER=name=Dummy playback_verified=false');
            opts.print('GODOTCSX_GODOT_BINDINGS=PASS');
            opts.print('GODOTCSX_AOT_REGISTERED_COUNT=8 managed=1');
            opts.print('GODOTCSX_GODOT_HOST_BOOT=PASS');
            opts.print('GODOTCSX_FIRST_FRAME=PASS');
            opts.print('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS');
          },
        };
      },
    });
    await defaultHost.boot();
  } finally {
    console.log = origLog2;
  }
  assert.equal(defaultHost.startupMode, 'sequential', 'Default startupMode must be sequential');
  assert(defaultPhaseOrder.indexOf('pck_read_done') < defaultPhaseOrder.indexOf('wasm_start'), 'Default sequential startup must finish pck_read before wasm_instantiate');
  assert.equal(defaultToasts.length, 0, 'Default sequential mode keeps fail-only toast policy');
  const defaultTlLine = defaultLogs.find(l => l.startsWith('GODOTCSX_STARTUP_TIMELINE='));
  assert(defaultTlLine);
  const defaultTl = JSON.parse(defaultTlLine.slice('GODOTCSX_STARTUP_TIMELINE='.length));
  assert.equal(defaultTl.startupMode, 'sequential');
  assert.equal(defaultTl.parallelWasmAndAssets, false);
  assert.equal(defaultTl.toastPolicy, 'fail-only');

  // Register canvas + window + document listeners including intentional duplicates to verify zero duplicate wx bindings!
  const receivedCanvasEvents = [];
  const receivedWindowEvents = [];
  const receivedVisibilityEvents = [];
  const onCanvasTouch = ev => receivedCanvasEvents.push(ev);
  const onCanvasBlur = ev => receivedCanvasEvents.push(ev);
  const onCanvasFocus = ev => receivedCanvasEvents.push(ev);
  const onWindowBlur = ev => receivedWindowEvents.push(ev);
  const onWindowFocus = ev => receivedWindowEvents.push(ev);
  const onVisChange = ev => receivedVisibilityEvents.push({
    state: lifecyclePlatform.document.visibilityState,
    hidden: lifecyclePlatform.document.hidden,
    ev,
  });

  for (const name of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    lifecycleHost.canvas.addEventListener(name, onCanvasTouch);
    lifecycleHost.canvas.addEventListener(name, onCanvasTouch); // duplicate same callback ignored
  }
  lifecycleHost.canvas.addEventListener('blur', onCanvasBlur);
  lifecycleHost.canvas.addEventListener('focus', onCanvasFocus);
  lifecyclePlatform.addEventListener('blur', onWindowBlur);
  lifecyclePlatform.addEventListener('focus', onWindowFocus);
  lifecyclePlatform.document.addEventListener('visibilitychange', onVisChange);

  assert.equal(wxRegistry.onTouchStart.length, 1, 'wx.onTouchStart must be bound exactly once');
  assert.equal(wxRegistry.onTouchMove.length, 1, 'wx.onTouchMove must be bound exactly once');
  assert.equal(wxRegistry.onTouchEnd.length, 1, 'wx.onTouchEnd must be bound exactly once');
  assert.equal(wxRegistry.onTouchCancel.length, 1, 'wx.onTouchCancel must be bound exactly once');
  assert.equal(wxRegistry.onHide.length, 1, 'wx.onHide must be bound once across document/canvas/window listeners');
  assert.equal(wxRegistry.onShow.length, 1, 'wx.onShow must be bound once across document/canvas/window listeners');

  // 1) Multi-touch start (10, then 20), duplicate start ignored, primary switching on end(10) -> primary=20, move(20), stale end(99) ignored, touchcancel empty fallback cleans active touch(20).
  wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 10, x: 40, y: 50 }] });
  wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 10, x: 40, y: 50 }] }); // duplicate start -> ignored
  wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 20, x: 100, y: 80 }] });
  assert.equal(lifecycleHost.activeTouches.size, 2);
  assert.equal(lifecycleHost.primaryTouchId, 10);
  assert.equal(lifecycleHost.touchStats.duplicateStartsIgnored, 1);

  wxRegistry.onTouchEnd[0]({ changedTouches: [{ identifier: 10, x: 40, y: 50 }] });
  assert.equal(lifecycleHost.activeTouches.size, 1);
  assert.equal(lifecycleHost.primaryTouchId, 20, 'Primary touch must switch to remaining active touch 20');
  wxRegistry.onTouchEnd[0]({ changedTouches: [{ identifier: 10, x: 40, y: 50 }] }); // stale duplicate end -> ignored
  assert.equal(lifecycleHost.touchStats.staleEndsIgnored, 1);

  wxRegistry.onTouchMove[0]({ changedTouches: [{ identifier: 20, x: 125, y: 95 }] });
  assert.equal(lifecycleHost.activeTouches.get(20).canvasX, 250, 'Canvas X must scale by pixelRatio=2');
  assert.equal(lifecycleHost.activeTouches.get(20).canvasY, 190, 'Canvas Y must scale by pixelRatio=2');

  // Empty-payload touchcancel must synthesize cancel for remaining active touch 20 -> 0 stuck presses!
  wxRegistry.onTouchCancel[0]({});
  assert.equal(lifecycleHost.activeTouches.size, 0, 'Empty touchcancel must clear all active touches');
  assert.equal(lifecycleHost.primaryTouchId, null);

  // 2) Batched simultaneous two-finger touchstart -> partial release -> batched two-finger cancel on wx.onHide
  // verifies sequential per-touch active/primary snapshots and synchronous __godotcsxPendingTouchCancels delivery!
  const batchedLogs = [];
  const cancelQueueObservedInListener = [];
  const origLogBatch = lifecycleHost.log.bind(lifecycleHost);
  lifecycleHost.log = msg => {
    batchedLogs.push(String(msg));
    origLogBatch(msg);
  };
  const onCancelInspect = () => {
    cancelQueueObservedInListener.push((lifecyclePlatform.__godotcsxPendingTouchCancels || []).map(x => ({ ...x })));
  };
  lifecycleHost.canvas.addEventListener('touchcancel', onCancelInspect);
  try {
    wxRegistry.onTouchStart[0]({
      changedTouches: [
        { identifier: 31, x: 50, y: 60 },
        { identifier: 32, x: 110, y: 90 },
      ],
    });
    assert.equal(lifecycleHost.activeTouches.size, 2);
    assert.equal(lifecycleHost.primaryTouchId, 31);
    const startBatchLines = batchedLogs.filter(l => l.includes('GODOTCSX_HOST_TOUCH ') && l.includes('phase=start'));
    assert.equal(startBatchLines.length, 2);
    assert(startBatchLines[0].includes('id=31') && startBatchLines[0].includes('active=1 primary=31') && startBatchLines[0].includes(':1/2'));
    assert(startBatchLines[1].includes('id=32') && startBatchLines[1].includes('active=2 primary=31') && startBatchLines[1].includes(':2/2'));

    // Partial release of primary 31 switches primary to 32
    wxRegistry.onTouchEnd[0]({ changedTouches: [{ identifier: 31, x: 50, y: 60 }] });
    assert.equal(lifecycleHost.activeTouches.size, 1);
    assert.equal(lifecycleHost.primaryTouchId, 32);

    // Add finger 33 so two fingers [32, 33] are active, then trigger wx.onHide -> batched 2-finger cancel!
    wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 33, x: 150, y: 100 }] });
    assert.equal(lifecycleHost.activeTouches.size, 2);
    assert.equal(lifecycleHost.primaryTouchId, 32);

    wxRegistry.onHide[0]({ mode: 'back' });
    assert.equal(lifecycleHost.activeTouches.size, 0);
    assert.equal(lifecycleHost.primaryTouchId, null);
    assert.equal(cancelQueueObservedInListener.length, 1);
    assert.deepEqual(
      cancelQueueObservedInListener[0].map(e => ({ id: e.id, reasonCode: e.reasonCode })),
      [{ id: 32, reasonCode: 2 }, { id: 33, reasonCode: 2 }],
      'Pending touch cancel queue must expose exact ordered wx.onHide cancel IDs synchronously during touchcancel dispatch'
    );
    assert.equal((lifecyclePlatform.__godotcsxPendingTouchCancels || []).length, 0, 'Pending cancel queue must be cleaned up in finally');
    const hideBatchLines = batchedLogs.filter(l => l.includes('GODOTCSX_HOST_TOUCH ') && l.includes('reason=wx.onHide'));
    assert.equal(hideBatchLines.length, 2);
    assert(hideBatchLines[0].includes('id=32') && hideBatchLines[0].includes('active=1 primary=33') && hideBatchLines[0].includes(':1/2'));
    assert(hideBatchLines[1].includes('id=33') && hideBatchLines[1].includes('active=0 primary=-1') && hideBatchLines[1].includes(':2/2'));

    wxRegistry.onShow[0]({ scene: 1001 });
  } finally {
    lifecycleHost.canvas.removeEventListener('touchcancel', onCancelInspect);
    lifecycleHost.log = origLogBatch;
  }

  // Reset lifecycle counters for the 3-cycle check below
  const hidesBefore3 = lifecycleHost.lifecycleStats.hideCount;
  const showsBefore3 = lifecycleHost.lifecycleStats.showCount;
  const hideCancelsBefore3 = lifecycleHost.touchStats.hideCancelCleanups;

  // 3) 3 consecutive hide/show cycles including hold-touch-then-hide -> cancel cleanup -> show -> post-resume tap!
  for (let cycle = 1; cycle <= 3; cycle++) {
    wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 100 + cycle, x: 30 * cycle, y: 20 * cycle }] });
    assert.equal(lifecycleHost.activeTouches.size, 1);
    wxRegistry.onHide[0]({ mode: 'back' });
    assert.equal(lifecycleHost.activeTouches.size, 0, `Cycle ${cycle}: onHide must cancel held active touch`);
    assert.equal(lifecycleHost.primaryTouchId, null);
    assert.equal(lifecyclePlatform.document.visibilityState, 'hidden');
    assert.equal(lifecyclePlatform.document.hidden, true);
    wxRegistry.onShow[0]({ scene: 1001 });
    assert.equal(lifecyclePlatform.document.visibilityState, 'visible');
    assert.equal(lifecyclePlatform.document.hidden, false);
    // Post-resume tap start -> end
    wxRegistry.onTouchStart[0]({ changedTouches: [{ identifier: 200 + cycle, x: 60, y: 70 }] });
    wxRegistry.onTouchEnd[0]({ changedTouches: [{ identifier: 200 + cycle, x: 60, y: 70 }] });
    assert.equal(lifecycleHost.activeTouches.size, 0);
  }
  assert.equal(lifecycleHost.lifecycleStats.hideCount - hidesBefore3, 3);
  assert.equal(lifecycleHost.lifecycleStats.showCount - showsBefore3, 3);
  assert.equal(lifecycleHost.touchStats.hideCancelCleanups - hideCancelsBefore3, 3);
  assert.equal(receivedVisibilityEvents.length, 8);
  assert.equal(receivedWindowEvents.filter(e => e.type === 'blur').length, 4);
  assert.equal(receivedWindowEvents.filter(e => e.type === 'focus').length, 4);
  assert.equal(receivedCanvasEvents.filter(e => e.type === 'blur').length, 4);
  assert.equal(receivedCanvasEvents.filter(e => e.type === 'focus').length, 4);

  // Baseline startup mode preserves sequential launch + showToast behavior for controlled A/B comparison.
  const baselineToasts = [];
  const baselineHost = new Stage0MiniGameHost({
    wx: { ...touchLifecycleApi, showToast(arg) { baselineToasts.push(arg); } },
    WXWebAssembly: wasm,
    WebAssembly,
  }, {
    startupMode: 'baseline',
    createModule: async opts => {
      opts.instantiateWasm({ env: { mockWasmImport: true } }, () => undefined);
      return fakeModule;
    },
  });
  await baselineHost.boot();
  assert(baselineToasts.length >= 3, 'Baseline startup mode must preserve legacy showToast calls for A/B comparison');

  // Verify getter-only native canvas properties (e.g., DOM Node.prototype.parentElement / non-configurable own getter) do not throw and preserve native canvas identity.
  const domNodeProto = {};
  Object.defineProperty(domNodeProto, 'parentElement', { get() { return null; }, configurable: true });
  Object.defineProperty(domNodeProto, 'style', { get() { return {}; }, configurable: true });
  const getterOnlyCanvas = Object.create(domNodeProto);
  Object.defineProperty(getterOnlyCanvas, 'nodeType', { get() { return 1; }, configurable: false });
  getterOnlyCanvas.width = 0;
  getterOnlyCanvas.height = 0;
  const getterOnlyPlatform = {
    wx: { ...api, createCanvas: () => getterOnlyCanvas },
    WXWebAssembly: wasm,
    WebAssembly,
  };
  const getterOnlyHost = new Stage0MiniGameHost(getterOnlyPlatform);
  getterOnlyHost.configureGlobals();
  assert.equal(getterOnlyHost.canvas, getterOnlyCanvas, 'Native canvas identity must be preserved');
  assert.equal(getterOnlyCanvas.parentElement, getterOnlyPlatform.document.body);
  // Appending/removing a native getter-only DOM Node (e.g., IME input from _godot_js_set_ime_cb2) must not throw.
  const getterOnlyInput = Object.create(domNodeProto);
  getterOnlyCanvas.parentElement.appendChild(getterOnlyInput);
  getterOnlyCanvas.parentElement.removeChild(getterOnlyInput);

  // Also test non-configurable getter-only parentElement and non-configurable host globals (document/crypto/navigator/window, as in WeChat DevTools simulator).
  const strictReadOnlyCanvas = {};
  Object.defineProperty(strictReadOnlyCanvas, 'parentElement', { get() { return null; }, configurable: false });
  const nativeDocument = { getElementById: () => null, querySelector: () => null, getElementsByTagName: () => [] };
  Object.defineProperty(nativeDocument, 'title', { value: 'ReadOnlyTitle', writable: false, configurable: true });
  const nativeCrypto = { getRandomValues: arr => arr };
  const nativeNavigator = { userAgent: 'WeChatDevTools' };
  const strictPlatform = {
    wx: { ...api, createCanvas: () => strictReadOnlyCanvas },
    WXWebAssembly: wasm,
    WebAssembly,
    AudioContext: function PartialAudioContext() {},
  };
  Object.defineProperty(strictPlatform, 'window', { get: () => strictPlatform, configurable: false });
  Object.defineProperty(strictPlatform, 'document', { get: () => nativeDocument, configurable: false });
  Object.defineProperty(strictPlatform, 'crypto', { get: () => nativeCrypto, configurable: false });
  Object.defineProperty(strictPlatform, 'navigator', { get: () => nativeNavigator, configurable: false });
  const strictHost = new Stage0MiniGameHost(strictPlatform);
  strictHost.configureGlobals();
  assert.equal(strictHost.canvas, strictReadOnlyCanvas, 'Native strict canvas identity must be preserved');
  assert.equal(strictReadOnlyCanvas.parentElement, null);
  strictPlatform.document.title = 'UpdatedByGodot';
  assert.equal(strictPlatform.document.title, 'UpdatedByGodot');
  assert.equal(strictPlatform.AudioContext, undefined, 'Partial AudioContext without AudioWorkletNode must be disabled');
  assert.equal(strictPlatform.document.getElementById('canvas'), strictReadOnlyCanvas);
  assert.equal(strictPlatform.document.querySelector('#canvas'), strictReadOnlyCanvas);
  assert.equal(typeof strictPlatform.navigator.getGamepads, 'function');

  // When wx.getRandomValues is absent (e.g., DevTools simulator), native crypto.getRandomValues CSPRNG must be used.
  const apiWithoutWxRandom = { ...api };
  delete apiWithoutWxRandom.getRandomValues;
  let nativeRandomCalls = 0;
  const nativeCryptoPlatform = {
    wx: apiWithoutWxRandom,
    WXWebAssembly: wasm,
    WebAssembly,
    crypto: {
      getRandomValues(dest) {
        nativeRandomCalls++;
        dest.fill(0x5a);
        return dest;
      },
    },
  };
  const nativeCryptoHost = new Stage0MiniGameHost(nativeCryptoPlatform);
  nativeCryptoHost.configureGlobals();
  await nativeCryptoHost.requestEntropy();
  assert.equal(nativeCryptoHost.entropyMode, 'native.crypto.getRandomValues');
  assert(nativeRandomCalls >= 1, 'Native crypto.getRandomValues must be probed');

  // When wx.getRandomValues is absent, wx.getUserCryptoManager().getRandomValues (official WeChat MiniGame CSPRNG) must be used.
  let userCryptoCalls = 0;
  const apiWithUserCrypto = {
    ...apiWithoutWxRandom,
    getUserCryptoManager: () => ({
      getRandomValues({ length, success }) {
        userCryptoCalls++;
        const bytes = new Uint8Array(length);
        bytes.fill(0x3c);
        setTimeout(() => success({ randomValues: bytes.buffer }), 0);
      },
    }),
  };
  const userCryptoPlatform = {
    wx: apiWithUserCrypto,
    WXWebAssembly: wasm,
    WebAssembly,
  };
  const userCryptoHost = new Stage0MiniGameHost(userCryptoPlatform);
  userCryptoHost.configureGlobals();
  await userCryptoHost.requestEntropy();
  assert.equal(userCryptoHost.entropyMode, 'wx.getUserCryptoManager.getRandomValues');
  assert.equal(userCryptoCalls, 1);
  const ucOut = new Uint8Array(32);
  userCryptoPlatform.crypto.getRandomValues(ucOut);
  assert.equal(ucOut[0], 0x3c);
  assert.equal(typeof userCryptoPlatform.Blob, 'function', 'Host must provide a Blob fallback when the platform lacks Blob');
  const testBlob = new userCryptoPlatform.Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
  assert.equal(testBlob.type, 'image/png');
  assert.equal(testBlob.size, 4);
  assert.equal(typeof userCryptoPlatform.URL.createObjectURL, 'function');
  assert.equal(typeof userCryptoPlatform.URL.revokeObjectURL, 'function');
  assert.equal(userCryptoPlatform.URL.createObjectURL(testBlob), '');

  // When a platform defines native URL.createObjectURL (strict WebIDL) without Blob, MiniGameBlob must not trigger TypeError.
  const strictUrlPlatform = {
    wx: apiWithUserCrypto,
    WXWebAssembly: wasm,
    WebAssembly,
    URL: {
      createObjectURL(val) {
        if (!val || !val.__nativeBlob) throw new TypeError('Overload resolution failed.');
        return 'blob:native/1';
      },
      revokeObjectURL() {},
    },
  };
  new Stage0MiniGameHost(strictUrlPlatform).configureGlobals();
  const shimBlob = new strictUrlPlatform.Blob([new Uint8Array([9])], { type: 'image/png' });
  assert.equal(strictUrlPlatform.URL.createObjectURL(shimBlob), '');
  assert.equal(strictUrlPlatform.URL.createObjectURL({ __nativeBlob: true }), 'blob:native/1');

  // When BOTH wx.getRandomValues, wx.getUserCryptoManager, and native crypto.getRandomValues are missing, host must fail explicitly (never fall back to Math.random).
  const noEntropyPlatform = {
    wx: apiWithoutWxRandom,
    WXWebAssembly: wasm,
    WebAssembly,
  };
  const noEntropyHost = new Stage0MiniGameHost(noEntropyPlatform);
  assert.throws(
    () => noEntropyHost.configureGlobals(),
    /No cryptographically secure random source/
  );

  console.log('PASS: mini-game host boots the Godot module, reads the PCK, enforces CSPRNG entropy, adapts touch input, and handles getter-only canvas and non-configurable host globals.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
