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

  // STAGE1-011: Verify self-authored WAV cue + WeChat host independent audio capabilities, gesture gate,
  // missing API, missing file, play denied (sync & async), single-instance overlap prevention,
  // pause/resume/stop/ended, hide/show & audio-interruption distinction (was_playing=true vs false),
  // listener cleanup, post-destroy late-callback ignore, and post-destroy reload.
  const fs = require('node:fs');
  const path = require('node:path');
  const cuePath = path.resolve(__dirname, '../minigame/assets/stage1-test-cue.wav');
  assert(fs.existsSync(cuePath), 'Self-authored stage1-test-cue.wav must exist');
  const wavBuf = fs.readFileSync(cuePath);
  assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wavBuf.readUInt16LE(20), 1, 'WAV cue must be uncompressed PCM');
  assert(wavBuf.length > 44 && wavBuf.length < 65536, 'WAV cue must be compact and non-empty');

  // 1) Missing wx.createInnerAudioContext: safe boot & explicit unavailable status.
  const noAudioLogs = [];
  const noAudioPlatform = {
    wx: { ...touchLifecycleApi },
    WXWebAssembly: wasm,
    WebAssembly,
    AudioContext: function FakePartialAudioContext() {},
  };
  const noAudioHost = new Stage0MiniGameHost(noAudioPlatform);
  const origNoAudioLog = noAudioHost.log.bind(noAudioHost);
  noAudioHost.log = msg => { noAudioLogs.push(String(msg)); origNoAudioLog(msg); };
  noAudioHost.configureGlobals();
  assert.equal(noAudioHost.audioCapabilities.beforeAdaptation.hasAudioContext, true);
  assert.equal(noAudioHost.audioCapabilities.beforeAdaptation.hasAudioWorkletNode, false);
  assert.equal(noAudioHost.audioCapabilities.afterAdaptation.hasAudioContext, false);
  assert.equal(noAudioHost.audioCapabilities.partialAudioContextHidden, true);
  assert.equal(noAudioHost.audioCapabilities.godotExpectedDriver, 'Dummy');
  assert.equal(noAudioHost.audioCapabilities.hostAudioBackend, 'unavailable');
  assert(noAudioLogs.some(l => l.startsWith('GODOTCSX_AUDIO_CAPABILITIES=')));
  noAudioHost.handleWxTouch('touchstart', { changedTouches: [{ identifier: 1, x: 10, y: 10 }] }, 'unit-test');
  const missingApiRes = noAudioHost.playHostAudio('unit-test', 1);
  assert.equal(missingApiRes.ok, false);
  assert.equal(missingApiRes.reason, 'missing_api');
  assert.equal(noAudioHost.hostAudioState, 'unavailable');
  assert(noAudioLogs.some(l => l.includes('GODOTCSX_HOST_AUDIO ') && l.includes('status=unavailable') && l.includes('reason=missing_api') && l.includes('audible_verified=false')));

  // 2) Full InnerAudioContext mock verifying all lifecycle & failure transitions.
  const createdContexts = [];
  const audioInterruptBindings = { begin: [], end: [] };
  let existingFiles = new Set(['assets/stage1-test-cue.wav']);
  let denyNextPlayMode = null; // null | 'throw' | 'reject'

  function createMockInnerAudioContext() {
    const callbacks = {
      onCanplay: [],
      onPlay: [],
      onPause: [],
      onStop: [],
      onEnded: [],
      onTimeUpdate: [],
      onError: [],
    };
    const staleSavedCallbacks = [];
    const ctx = {
      id: createdContexts.length + 1,
      src: '',
      autoplay: false,
      loop: false,
      obeyMuteSwitch: true,
      currentTime: 0,
      duration: 0.6,
      playCalls: 0,
      pauseCalls: 0,
      stopCalls: 0,
      seekCalls: 0,
      destroyCalls: 0,
      destroyed: false,
      callbacks,
      staleSavedCallbacks,
      play() {
        ctx.playCalls++;
        if (denyNextPlayMode === 'throw') {
          denyNextPlayMode = null;
          throw new Error('NotAllowedError: play denied synchronously');
        }
        if (denyNextPlayMode === 'reject') {
          denyNextPlayMode = null;
          return Promise.reject(new Error('NotAllowedError: play denied asynchronously'));
        }
        for (const fn of callbacks.onCanplay.slice()) fn();
        for (const fn of callbacks.onPlay.slice()) fn();
        ctx.currentTime = 0.25;
        for (const fn of callbacks.onTimeUpdate.slice()) fn();
      },
      pause() {
        ctx.pauseCalls++;
        for (const fn of callbacks.onPause.slice()) fn();
      },
      stop() {
        ctx.stopCalls++;
        ctx.currentTime = 0;
        for (const fn of callbacks.onStop.slice()) fn();
      },
      seek(t) {
        ctx.seekCalls++;
        ctx.currentTime = t;
      },
      destroy() {
        ctx.destroyCalls++;
        ctx.destroyed = true;
      },
      emitEnded() {
        for (const fn of callbacks.onEnded.slice()) fn();
      },
      emitError(err) {
        for (const fn of callbacks.onError.slice()) fn(err);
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
        callbacks[onName].push(fn);
        staleSavedCallbacks.push({ name: onName, fn });
      };
      ctx[offName] = fn => {
        callbacks[onName] = callbacks[onName].filter(f => f !== fn);
      };
    }
    createdContexts.push(ctx);
    return ctx;
  }

  const audioApi = {
    ...touchLifecycleApi,
    getFileSystemManager() {
      return {
        accessSync(filePath) {
          if (!existingFiles.has(filePath)) {
            const e = new Error(`accessSync:fail no such file or directory ${filePath}`);
            e.errMsg = e.message;
            throw e;
          }
        },
        readFile({ success }) { success({ data: new Uint8Array([1, 2]).buffer }); },
      };
    },
    createInnerAudioContext: () => createMockInnerAudioContext(),
    onAudioInterruptionBegin(cb) { audioInterruptBindings.begin.push(cb); },
    offAudioInterruptionBegin(cb) { audioInterruptBindings.begin = audioInterruptBindings.begin.filter(f => f !== cb); },
    onAudioInterruptionEnd(cb) { audioInterruptBindings.end.push(cb); },
    offAudioInterruptionEnd(cb) { audioInterruptBindings.end = audioInterruptBindings.end.filter(f => f !== cb); },
  };
  const audioPlatform = { wx: audioApi, WXWebAssembly: wasm, WebAssembly };
  const audioLogs = [];
  const audioHost = new Stage0MiniGameHost(audioPlatform);
  const origAudioLog = audioHost.log.bind(audioHost);
  audioHost.log = msg => { audioLogs.push(String(msg)); origAudioLog(msg); };
  audioHost.configureGlobals();
  assert.equal(audioHost.audioCapabilities.hostAudioBackend, 'wx.createInnerAudioContext');
  assert.equal(typeof audioPlatform.__godotcsxHostAudioCommand, 'function');

  // 2a) Without user gesture -> MUST block cleanly and create 0 contexts!
  const noGestureRes = audioHost.playHostAudio('csharp-touch-start', 1);
  assert.equal(noGestureRes.ok, false);
  assert.equal(noGestureRes.reason, 'no_user_gesture');
  assert.equal(audioHost.hostAudioStats.playBlockedNoGesture, 1);
  assert.equal(createdContexts.length, 0);

  // 2b) Missing audio file after user gesture -> fails cleanly without creating context!
  audioHost.handleWxTouch('touchstart', { changedTouches: [{ identifier: 50, x: 40, y: 40 }] }, 'unit-test');
  audioHost.handleWxTouch('touchend', { changedTouches: [{ identifier: 50, x: 40, y: 40 }] }, 'unit-test');
  const missingFileRes = audioHost.loadHostAudio('unit-test', 'assets/does-not-exist.wav');
  assert.equal(missingFileRes.ok, false);
  assert.equal(missingFileRes.reason, 'missing_audio_file');
  assert.equal(createdContexts.length, 0);
  // Restore valid cue path.
  audioHost.hostAudioSrc = 'assets/stage1-test-cue.wav';

  // 2c) Play via C# command bridge -> single context created, onPlay & onTimeUpdate observed, audible_verified=false!
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(1, 1, 1), 1);
  assert.equal(createdContexts.length, 1);
  assert.equal(audioHost.hostAudioState, 'playing');
  assert.equal(audioHost.hostAudioStats.playCallbacks, 1);
  assert.equal(audioHost.hostAudioStats.timeUpdateCallbacks, 1);
  assert(audioHost.hostAudioFirstTriggerLatencyMs !== null && audioHost.hostAudioFirstTriggerLatencyMs >= 0);
  assert.equal(audioInterruptBindings.begin.length, 1, 'onAudioInterruptionBegin bound once');
  assert.equal(audioInterruptBindings.end.length, 1, 'onAudioInterruptionEnd bound once');

  // 2d) Repeat trigger while playing -> NO overlap, NO second context, single instance restarted!
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(1, 1, 2), 1);
  assert.equal(createdContexts.length, 1, 'Repeat trigger must reuse single InnerAudioContext');
  assert.equal(audioHost.hostAudioStats.overlapPrevented, 1);
  assert.equal(audioHost.hostAudioStats.maxActiveInstances, 1);
  assert(audioLogs.some(l => l.includes('GODOTCSX_HOST_AUDIO ') && l.includes('overlap_prevented=true') && l.includes('active_instances=1')));

  // 2e) Hide/Show while PLAYING -> suspends & resumes cleanly (was_playing=true -> resumed=true).
  const ctx1 = createdContexts[0];
  const playsBeforeHide = ctx1.playCalls;
  audioHost.handleWxHide({ mode: 'back' }, 'unit-test');
  assert.equal(audioHost.hostAudioState, 'paused_by_hide');
  assert.equal(audioHost.hostAudioStats.hideSuspendedPlaying, 1);
  audioHost.handleWxShow({ scene: 1001 }, 'unit-test');
  assert.equal(audioHost.hostAudioState, 'playing');
  assert.equal(audioHost.hostAudioStats.showResumedPlaying, 1);
  assert.equal(ctx1.playCalls, playsBeforeHide + 1);

  // 2f) Audio interruption while PLAYING -> suspends & resumes cleanly.
  const playsBeforeInt = ctx1.playCalls;
  audioInterruptBindings.begin[0]({ __godotcsxSource: 'unit-test' });
  assert.equal(audioHost.hostAudioState, 'paused_by_interruption');
  assert.equal(audioHost.hostAudioStats.interruptionSuspendedPlaying, 1);
  audioInterruptBindings.end[0]({ __godotcsxSource: 'unit-test' });
  assert.equal(audioHost.hostAudioState, 'playing');
  assert.equal(audioHost.hostAudioStats.interruptionResumedPlaying, 1);
  assert.equal(ctx1.playCalls, playsBeforeInt + 1);

  // 2g) User Pause -> Resume -> Stop, then hide/show AND interruption while STOPPED must NOT auto-play!
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(2, 2, 3), 2);
  assert.equal(audioHost.hostAudioState, 'paused');
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(3, 2, 4), 3);
  assert.equal(audioHost.hostAudioState, 'playing');
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(4, 2, 5), 4);
  assert.equal(audioHost.hostAudioState, 'stopped');

  const playsWhileStopped = ctx1.playCalls;
  audioHost.handleWxHide({ mode: 'back' }, 'unit-test');
  audioHost.handleWxShow({ scene: 1001 }, 'unit-test');
  assert.equal(ctx1.playCalls, playsWhileStopped, 'Show after hide while stopped must NEVER auto-play');
  assert.equal(audioHost.hostAudioState, 'stopped');
  assert(audioLogs.some(l => l.includes('action=show_resume') && l.includes('was_playing=false') && l.includes('resumed=false')));

  audioInterruptBindings.begin[0]({ __godotcsxSource: 'unit-test' });
  audioInterruptBindings.end[0]({ __godotcsxSource: 'unit-test' });
  assert.equal(ctx1.playCalls, playsWhileStopped, 'AudioInterruptionEnd while stopped must NEVER auto-play');
  assert(audioLogs.some(l => l.includes('action=interruption_end') && l.includes('was_playing=false') && l.includes('resumed=false')));

  // 2h) Play denied (sync throw AND async rejection) -> fails gracefully without crashing.
  denyNextPlayMode = 'throw';
  const deniedSync = audioHost.playHostAudio('unit-test', 6);
  assert.equal(deniedSync.ok, false);
  assert.equal(deniedSync.reason, 'play_denied');
  assert.equal(audioHost.hostAudioState, 'error');
  denyNextPlayMode = 'reject';
  audioHost.playHostAudio('unit-test', 7);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(audioHost.hostAudioStats.playDenied, 2);
  assert.equal(audioHost.hostAudioState, 'error');

  // 2i) Destroy unbinds ALL per-context listeners, keeps host-scoped interruption hooks bound (R10), ignores late post-destroy callbacks, and allows clean reload!
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(5, 2, 8), 5);
  assert.equal(ctx1.destroyed, true);
  assert.equal(audioHost.hostAudioCtx, null);
  assert.equal(audioHost.hostAudioState, 'destroyed');
  assert.equal(audioInterruptBindings.begin.length, 1, 'R10: destroyHostAudio must keep host-scoped onAudioInterruptionBegin bound');
  assert.equal(audioInterruptBindings.end.length, 1, 'R10: destroyHostAudio must keep host-scoped onAudioInterruptionEnd bound');
  for (const [name, list] of Object.entries(ctx1.callbacks)) {
    assert.equal(list.length, 0, `destroy must unbind ${name}`);
  }
  // Fire late stale callbacks from destroyed ctx1 -> MUST be ignored without mutating state!
  for (const saved of ctx1.staleSavedCallbacks.filter(s => s.name === 'onPlay' || s.name === 'onEnded')) {
    saved.fn();
  }
  assert.equal(audioHost.hostAudioState, 'destroyed');
  assert(audioHost.hostAudioStats.lateCallbacksIgnored >= 2, 'Late callbacks after destroy must be ignored and counted');
  assert(audioLogs.some(l => l.includes('action=late_callback_ignored') && l.includes('status=ignored') && l.includes('reason=destroyed_context')));

  // Reload & play after destroy works cleanly with a new context, single active instance, and NO duplicate interruption listeners!
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(1, 2, 9), 1);
  assert.equal(createdContexts.length, 2);
  assert.equal(audioHost.hostAudioState, 'playing');
  assert.equal(audioHost.hostAudioStats.maxActiveInstances, 1);
  assert.equal(audioInterruptBindings.begin.length, 1, 'reload must not duplicate onAudioInterruptionBegin');
  assert.equal(audioInterruptBindings.end.length, 1, 'reload must not duplicate onAudioInterruptionEnd');
  createdContexts[1].emitEnded();
  assert.equal(audioHost.hostAudioState, 'ended');
  assert.equal(audioPlatform.__godotcsxHostAudioCommand(5, 2, 10), 5);
  assert.equal(audioHost.hostAudioCtx, null);
  assert.equal(audioHost.hostAudioStats.destroyedContexts, 2);
  // Explicit host-level disposal unbinds host interruption hooks cleanly.
  audioHost.disposeHostAudio('unit-test');
  assert.equal(audioInterruptBindings.begin.length, 0, 'disposeHostAudio must unbind onAudioInterruptionBegin');
  assert.equal(audioInterruptBindings.end.length, 0, 'disposeHostAudio must unbind onAudioInterruptionEnd');
  assert(audioLogs.filter(l => l.includes('GODOTCSX_HOST_AUDIO ')).every(l => l.includes('audible_verified=false')));

  // --- STAGE1-011 R3 & R4 Audio State Machine Overlap, Stale Callback/Rejection, Fault & First-Trigger Isolation Tests ---
  function runR3Trace(steps, { failMethod = null, missingMethod = null } = {}) {
    let playCount = 0;
    let pauseCount = 0;
    let stopCount = 0;
    let destroyCount = 0;
    let playing = false;
    const cbs = { onPlay: [], onPause: [], onStop: [], onEnded: [], onTimeUpdate: [], onError: [], onCanplay: [] };
    const intH = { begin: [], end: [] };
    const ctx = {
      src: '', autoplay: false, loop: false, obeyMuteSwitch: true, currentTime: 0, duration: 0.6,
      play() {
        playCount++;
        playing = true;
      },
      pause() {
        if (failMethod === 'pause') throw new Error('pause boom');
        pauseCount++;
        playing = false;
      },
      stop() {
        if (failMethod === 'stop') throw new Error('stop boom');
        stopCount++;
        playing = false;
      },
      seek() {},
      destroy() {
        if (failMethod === 'destroy') throw new Error('destroy boom');
        destroyCount++;
        playing = false;
      },
    };
    if (missingMethod) delete ctx[missingMethod];
    for (const [onN, offN] of [['onCanplay', 'offCanplay'], ['onPlay', 'offPlay'], ['onPause', 'offPause'], ['onStop', 'offStop'], ['onEnded', 'offEnded'], ['onTimeUpdate', 'offTimeUpdate'], ['onError', 'offError']]) {
      ctx[onN] = fn => cbs[onN].push(fn);
      ctx[offN] = fn => { cbs[onN] = cbs[onN].filter(f => f !== fn); };
    }
    const api = {
      ...touchLifecycleApi,
      getFileSystemManager: () => ({ accessSync() {}, readFile({ success }) { success({ data: new Uint8Array([1]).buffer }); } }),
      createInnerAudioContext: () => ctx,
      onAudioInterruptionBegin: cb => intH.begin.push(cb),
      offAudioInterruptionBegin: cb => { intH.begin = intH.begin.filter(f => f !== cb); },
      onAudioInterruptionEnd: cb => intH.end.push(cb),
      offAudioInterruptionEnd: cb => { intH.end = intH.end.filter(f => f !== cb); },
    };
    const plat = { wx: api, WXWebAssembly: wasm, WebAssembly };
    const h = new Stage0MiniGameHost(plat);
    const logs = [];
    const orig = h.log.bind(h);
    h.log = m => { logs.push(String(m)); orig(m); };
    h.configureGlobals();
    h.handleWxTouch('touchstart', { changedTouches: [{ identifier: 1, x: 50, y: 50 }] }, 'unit-test');
    h.handleWxTouch('touchend', { changedTouches: [{ identifier: 1, x: 50, y: 50 }] }, 'unit-test');
    h.playHostAudio('csharp-touch-start', 1);
    for (const fn of cbs.onPlay.slice()) fn();

    let lastResult = null;
    for (const step of steps) {
      if (step === 'hide') h.handleWxHide({}, 'unit-test');
      else if (step === 'show') h.handleWxShow({}, 'unit-test');
      else if (step === 'begin') intH.begin.slice().forEach(fn => fn({ __godotcsxSource: 'unit-test' }));
      else if (step === 'end') intH.end.slice().forEach(fn => fn({ __godotcsxSource: 'unit-test' }));
      else if (step === 'pause') lastResult = h.pauseHostAudio('csharp-hud-zone', 2);
      else if (step === 'play') lastResult = h.playHostAudio('csharp-hud-zone', 3);
      else if (step === 'stop') lastResult = h.stopHostAudio('csharp-hud-zone', 4);
      else if (step === 'destroy') lastResult = h.destroyHostAudio('csharp-hud-zone', 5);
      else if (step === 'cb_play') cbs.onPlay.slice().forEach(fn => fn());
      else if (step === 'cb_pause') cbs.onPause.slice().forEach(fn => fn());
      else if (step === 'cb_timeupdate') cbs.onTimeUpdate.slice().forEach(fn => fn());
      else throw new Error(`Unknown R3 trace step: ${step}`);
    }
    return {
      host: h,
      state: h.hostAudioState,
      playing,
      playCount,
      pauseCount,
      stopCount,
      destroyCount,
      activeInstances: h._activeHostAudioCount(),
      lastResult,
      logs,
    };
  }

  // All 12 lifecycle overlap / duplicate / user-intent / stale-callback sequences from R3 review:
  for (const [steps, expectPlaying, expectState] of [
    [['hide', 'show'], true, 'playing'],
    [['begin', 'end'], true, 'playing'],
    [['hide', 'begin', 'show', 'end'], true, 'playing'],
    [['begin', 'hide', 'end', 'show'], true, 'playing'],
    [['hide', 'begin', 'end', 'show'], true, 'playing'],
    [['begin', 'hide', 'show', 'end'], true, 'playing'],
    [['begin', 'begin', 'end'], true, 'playing'],
    [['begin', 'pause', 'end'], false, 'paused'],
    [['begin', 'play', 'end'], true, 'playing'],
    [['stop', 'hide', 'show'], false, 'stopped'],
    [['stop', 'cb_play', 'hide', 'show'], false, 'stopped'],
    [['pause', 'play', 'cb_pause', 'hide', 'show'], true, 'playing'],
  ]) {
    const r = runR3Trace(steps);
    assert.equal(r.playing, expectPlaying, `R3 trace [${steps.join(' ')}]: playing=${r.playing} != ${expectPlaying}`);
    assert.equal(r.state, expectState, `R3 trace [${steps.join(' ')}]: state=${r.state} != ${expectState}`);
  }
  // Never play while still hidden after interruption ends!
  const midHide = runR3Trace(['hide', 'begin', 'end']);
  assert.equal(midHide.playing, false, 'Audio must NOT resume in background when interruption ends while still hidden');
  assert.equal(midHide.state, 'paused_by_hide');
  // Never play while still interrupted after returning to foreground!
  const midInt = runR3Trace(['begin', 'hide', 'show']);
  assert.equal(midInt.playing, false, 'Audio must NOT resume when show occurs while interruption is still active');
  assert.equal(midInt.state, 'paused_by_interruption');
  // Throwing & missing pause / stop / destroy MUST return ok:false and never fake active_instances=0 on failed destroy!
  for (const [method, failType] of [['pause', 'throw'], ['stop', 'throw'], ['destroy', 'throw'], ['pause', 'missing'], ['stop', 'missing'], ['destroy', 'missing']]) {
    const r = runR3Trace([method], failType === 'throw' ? { failMethod: method } : { missingMethod: method });
    assert.equal(r.lastResult.ok, false, `R3 fault ${failType}_${method} must return ok:false`);
    if (method === 'destroy') {
      assert.equal(r.state, 'destroy_failed');
      assert(r.activeInstances >= 1, `R3 fault ${failType}_destroy must keep active_instances>=1`);
    } else {
      assert.equal(r.state, 'error');
    }
  }

  // Same-context stale async rejection MUST NOT corrupt subsequent valid play!
  let rejectFirstPlay = null;
  let playAttempt = 0;
  const staleRejCbs = { onPlay: [], onPause: [], onStop: [], onEnded: [], onTimeUpdate: [], onError: [], onCanplay: [] };
  const staleRejCtx = {
    src: '', autoplay: false, loop: false, obeyMuteSwitch: true, currentTime: 0, duration: 0.6,
    play() {
      playAttempt++;
      if (playAttempt === 1) {
        return new Promise((_, reject) => { rejectFirstPlay = reject; });
      }
      staleRejCbs.onPlay.forEach(fn => fn());
      return Promise.resolve();
    },
    pause() {}, stop() {}, seek() {}, destroy() {},
  };
  for (const [onN, offN] of [['onCanplay', 'offCanplay'], ['onPlay', 'offPlay'], ['onPause', 'offPause'], ['onStop', 'offStop'], ['onEnded', 'offEnded'], ['onTimeUpdate', 'offTimeUpdate'], ['onError', 'offError']]) {
    staleRejCtx[onN] = fn => staleRejCbs[onN].push(fn);
    staleRejCtx[offN] = fn => { staleRejCbs[onN] = staleRejCbs[onN].filter(f => f !== fn); };
  }
  const staleRejHost = new Stage0MiniGameHost({
    wx: {
      ...touchLifecycleApi,
      getFileSystemManager: () => ({ accessSync() {}, readFile({ success }) { success({ data: new Uint8Array([1]).buffer }); } }),
      createInnerAudioContext: () => staleRejCtx,
    },
    WXWebAssembly: wasm,
    WebAssembly,
  });
  staleRejHost.configureGlobals();
  staleRejHost.handleWxTouch('touchstart', { changedTouches: [{ identifier: 1, x: 50, y: 50 }] }, 'unit-test');
  staleRejHost.handleWxTouch('touchend', { changedTouches: [{ identifier: 1, x: 50, y: 50 }] }, 'unit-test');
  staleRejHost.playHostAudio('csharp-touch-start', 1); // op 1 (will reject late)
  staleRejHost.playHostAudio('csharp-touch-start', 2); // op 2 (retriggers before op 1 cb_play -> firstTrigger becomes ambiguous_retriggered!)
  assert.equal(staleRejHost.hostAudioFirstTrigger.status, 'ambiguous_retriggered', 'R4: retrigger before first cb_play must mark firstTrigger=ambiguous_retriggered');
  assert.equal(staleRejHost.hostAudioFirstTriggerLatencyMs, null, 'R4: ambiguous retrigger must NOT fabricate firstTriggerLatencyMs');
  assert(staleRejHost.hostAudioLastRetriggerLatencyMs !== null && staleRejHost.hostAudioLastRetriggerLatencyMs >= 0, 'R4: separate retrigger latency recorded independently');
  rejectFirstPlay(new Error('late rejection from op 1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(staleRejHost.hostAudioState, 'playing', 'Stale rejection from superseded op 1 must NOT corrupt active op 2 playing state');
  assert.equal(staleRejHost.hostAudioStats.staleRejectionsIgnored, 1);

  // --- STAGE1-011 R10: Host-scoped Interruption Across Destroy/Recreate & Bounded Reuse on Failed Destroy ---
  function runR10Scenario(events, { failDestroy = false } = {}) {
    const hooks = { begin: new Set(), end: new Set() };
    let plays = 0;
    let created = 0;
    const api = {
      createCanvas() { return {}; },
      loadSubpackage() {},
      getFileSystemManager() { return { accessSync() {}, readFile({ success }) { success({ data: new Uint8Array([1]).buffer }); } }; },
      createInnerAudioContext() {
        created++;
        return {
          play() { plays++; },
          pause() {},
          stop() {},
          seek() {},
          destroy() { if (failDestroy) throw new Error('test-destroy'); },
        };
      },
      onAudioInterruptionBegin: fn => hooks.begin.add(fn),
      onAudioInterruptionEnd: fn => hooks.end.add(fn),
      offAudioInterruptionBegin: fn => hooks.begin.delete(fn),
      offAudioInterruptionEnd: fn => hooks.end.delete(fn),
    };
    const h = new Stage0MiniGameHost({ wx: api, WXWebAssembly: WebAssembly, WebAssembly });
    h.log = () => {};
    h.handleWxTouch('touchstart', { changedTouches: [{ identifier: 1, x: 40, y: 40 }] }, 'unit-test');
    h.handleWxTouch('touchend', { changedTouches: [{ identifier: 1, x: 40, y: 40 }] }, 'unit-test');
    const trace = [];
    for (const event of events) {
      let res;
      if (hooks[event]) {
        for (const fn of [...hooks[event]]) fn({});
      } else {
        res = h[`${event}HostAudio`]('unit-test');
      }
      trace.push({
        event,
        plays,
        created,
        status: res?.code,
        interrupted: h.hostAudioInterrupted,
        active: h._activeHostAudioCount(),
        endHandlers: hooks.end.size,
        state: h.hostAudioState,
      });
    }
    return trace;
  }

  // R10-1: destroyDuringInterruption (play -> begin -> destroy -> end -> play -> play)
  const r10Gap = runR10Scenario(['play', 'begin', 'destroy', 'end', 'play', 'play']);
  assert.equal(r10Gap[2].status, 5);
  assert.equal(r10Gap[2].active, 0);
  assert.equal(r10Gap[2].endHandlers, 1, 'R10: destroy during interruption must keep interruptionEnd listener bound');
  assert.equal(r10Gap[3].interrupted, false, 'R10: interruptionEnd after destroy must clear hostAudioInterrupted');
  assert.equal(r10Gap[4].status, 1, 'R10: first play after destroy+end must succeed (not -6)');
  assert.equal(r10Gap[4].plays, 2, 'R10: ctx.play() must actually execute after interruption ends');
  assert.equal(r10Gap[5].status, 1);
  assert.equal(r10Gap[5].plays, 3);
  assert.equal(r10Gap[5].created, 2);
  assert.equal(r10Gap[5].active, 1);

  // R10-2: recreateBeforeEnd (play -> begin -> destroy -> play -> end)
  const r10Recreate = runR10Scenario(['play', 'begin', 'destroy', 'play', 'end']);
  assert.equal(r10Recreate[2].endHandlers, 1);
  assert.equal(r10Recreate[3].status, -6, 'R10: play while still interrupted must defer (-6)');
  assert.equal(r10Recreate[3].plays, 1);
  assert.equal(r10Recreate[4].interrupted, false);
  assert.equal(r10Recreate[4].plays, 2, 'R10: interruptionEnd resumes deferred play cleanly');
  assert.equal(r10Recreate[4].state, 'playing');

  // R10-3: failedDestroy (play -> destroy(throw) -> play -> destroy(throw) -> play)
  const r10Failed = runR10Scenario(['play', 'destroy', 'play', 'destroy', 'play'], { failDestroy: true });
  assert.equal(r10Failed[1].status, -9);
  assert.equal(r10Failed[1].state, 'destroy_failed');
  assert.equal(r10Failed[1].endHandlers, 1, 'R10: failed destroy must NOT lose interruptionEnd listener');
  assert.equal(r10Failed[1].active, 1);
  assert.equal(r10Failed[2].status, 1, 'R10: subsequent play reuses un-destroyed context');
  assert.equal(r10Failed[2].created, 1, 'R10: failed destroy must not leak unbounded new contexts');
  assert.equal(r10Failed[2].active, 1);
  assert.equal(r10Failed[3].status, -9);
  assert.equal(r10Failed[3].endHandlers, 1);
  assert.equal(r10Failed[4].status, 1);
  assert.equal(r10Failed[4].plays, 3);
  assert.equal(r10Failed[4].created, 1, 'R10: repeated failed destroys keep created=1 and active=1');
  assert.equal(r10Failed[4].active, 1);

  // R10-4: earlyInterruption before first load (begin -> play -> end)
  const r10Early = runR10Scenario(['begin', 'play', 'end']);
  assert.equal(r10Early[0].interrupted, true);
  assert.equal(r10Early[1].status, -6);
  assert.equal(r10Early[1].plays, 0);
  assert.equal(r10Early[2].interrupted, false);
  assert.equal(r10Early[2].plays, 1);
  assert.equal(r10Early[2].state, 'playing');

  console.log('PASS: mini-game host boots the Godot module, reads the PCK, enforces CSPRNG entropy, adapts touch input, manages independent WeChat audio lifecycle (including R3 overlaps/faults/stale callbacks, R4 isolated first-trigger timing, and R10 host-scoped interruption/failed-destroy reuse), and handles getter-only canvas and non-configurable host globals.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
