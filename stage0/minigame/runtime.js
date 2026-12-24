"use strict";
const WASM_PATH = "subpackage/godot/godot.wasm.br";
const PACK_PATH = "subpackage/assets/godot.pck.bin.txt";
const PACK_FILE_PATH = PACK_PATH;
const INSTALLED_PACK = "/godotcsx-stage0/godot.pck";
const ENTROPY_BATCH_BYTES = 65536;

function findPropertyDescriptor(target, name) {
  let current = target;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return descriptor;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

function safeSetProperty(target, name, value) {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
  const descriptor = findPropertyDescriptor(target, name);
  if (descriptor && descriptor.get && !descriptor.set) {
    try {
      const own = Object.getOwnPropertyDescriptor(target, name);
      if (!own || own.configurable) {
        Object.defineProperty(target, name, { configurable: true, writable: true, value });
        return true;
      }
    } catch {}
    return false;
  }
  try {
    target[name] = value;
    return true;
  } catch {
    try {
      Object.defineProperty(target, name, { configurable: true, writable: true, value });
      return true;
    } catch {
      return false;
    }
  }
}

function roundMs(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

function toFiniteNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

class Stage0MiniGameHost {
  constructor(platform = globalThis, options = {}) {
    this.platform = platform;
    this.api = options.api || platform.wx || platform.tt;
    this.wasm = platform.WXWebAssembly || platform.TTWebAssembly || this.api?.WXWebAssembly;
    this.createModule = options.createModule;
    this.arguments = options.arguments || [];
    const requestedStartupMode = options.startupMode || platform.__GODOTCSX_STARTUP_MODE__ || "sequential";
    if (requestedStartupMode === "experimental-parallel" || requestedStartupMode === "optimized") {
      this.startupMode = requestedStartupMode;
    } else if (requestedStartupMode === "legacy-baseline" || requestedStartupMode === "baseline") {
      this.startupMode = requestedStartupMode;
    } else {
      this.startupMode = "sequential";
    }
    this.listeners = new WeakMap();
    this.channelListeners = new Map();
    this.wxChannelBindings = new Map();
    this.entropy = [];
    this.entropyOffset = 0;
    this.entropyRequest = null;
    this.launchPromise = null;
    this.activeTouches = new Map();
    this.primaryTouchId = null;
    this.touchSeq = 0;
    this.touchBatchSeq = 0;
    this.lifecycleSeq = 0;
    this.visibilityState = "visible";
    this.hidden = false;
    this.windowMetrics = { width: 320, height: 180, pixelRatio: 1 };
    this.touchStats = {
      starts: 0,
      moves: 0,
      ends: 0,
      cancels: 0,
      duplicateStartsIgnored: 0,
      strayMovesIgnored: 0,
      staleEndsIgnored: 0,
      hideCancelCleanups: 0,
    };
    this.lifecycleStats = {
      hideCount: 0,
      showCount: 0,
    };
    this.audioDriver = null;
    this._lastMonotonicMs = 0;
    this._clockSource = (typeof platform.performance?.now === "function")
      ? "performance.now"
      : "date.now-monotonic";
    this.bootOriginMs = null;
    this.startupPhases = {};
    this.startupMilestonesMs = {};
    this.startupTimelineEmitted = false;
    if (!this.api?.createCanvas || !this.api.loadSubpackage || !this.api.getFileSystemManager || !this.wasm) {
      throw new Error("A mini-game canvas, subpackage loader, filesystem and platform WebAssembly implementation are required.");
    }
  }

  monotonicNowMs() {
    let value;
    if (this._clockSource === "performance.now" && typeof this.platform.performance?.now === "function") {
      value = this.platform.performance.now();
    } else {
      value = Date.now();
    }
    if (!Number.isFinite(value)) value = Date.now();
    if (value < this._lastMonotonicMs) value = this._lastMonotonicMs;
    this._lastMonotonicMs = value;
    return value;
  }

  elapsedSinceBootMs() {
    if (this.bootOriginMs === null) this.bootOriginMs = this.monotonicNowMs();
    return roundMs(this.monotonicNowMs() - this.bootOriginMs);
  }

  beginPhase(name) {
    const startMs = this.elapsedSinceBootMs();
    this.startupPhases[name] = { startMs, endMs: null, durationMs: null };
    return startMs;
  }

  endPhase(name) {
    const endMs = this.elapsedSinceBootMs();
    const existing = this.startupPhases[name] || { startMs: endMs };
    const durationMs = roundMs(Math.max(0, endMs - existing.startMs));
    this.startupPhases[name] = { startMs: existing.startMs, endMs, durationMs };
    return this.startupPhases[name];
  }

  emitStartupTimelineIfReady() {
    if (this.startupTimelineEmitted) return;
    if (this.startupMilestonesMs.firstFrameMs == null || this.startupMilestonesMs.queueFreeMs == null) return;
    this.startupTimelineEmitted = true;
    const isParallel = this.startupMode === "experimental-parallel" || this.startupMode === "optimized";
    const isLegacyToast = this.startupMode === "legacy-baseline" || this.startupMode === "baseline";
    const summary = {
      schema: 1,
      startupMode: this.startupMode,
      clockSource: this._clockSource,
      entropyMode: this.entropyMode || null,
      audioDriver: this.audioDriver,
      parallelWasmAndAssets: isParallel,
      toastOnEveryLog: isLegacyToast,
      toastPolicy: isLegacyToast ? "all-godotcsx" : "fail-only",
      phases: this.startupPhases,
      milestonesMs: this.startupMilestonesMs,
    };
    this.log(`GODOTCSX_STARTUP_TIMELINE=${JSON.stringify(summary)}`);
  }

  boot() {
    if (!this.launchPromise) this.launchPromise = this.launch();
    return this.launchPromise;
  }

  async launch() {
    this.bootOriginMs = this.monotonicNowMs();
    this.startupPhases = {};
    this.startupMilestonesMs = { jsEntryMs: 0 };
    this.startupTimelineEmitted = false;
    this.beginPhase("js_entry");
    this.configureGlobals();
    this.endPhase("js_entry");

    const createModule = this.createModule || this.platform.GodotCSXCreateModule || require("./godot.runtime.js");
    const instantiateGodotModule = () => {
      let rejectInstantiation;
      const failed = new Promise((resolve, reject) => { rejectInstantiation = reject; });
      const ready = createModule({
        canvas: this.canvas, noInitialRun: true, noExitRuntime: true,
        locateFile: file => file,
        print: message => this.log(message),
        printErr: message => console.error(message),
        instantiateWasm: (imports, onSuccess) => {
          this.beginPhase("wasm_instantiate");
          this.wasm.instantiate(WASM_PATH, imports).then(result => {
            const span = this.endPhase("wasm_instantiate");
            this.startupMilestonesMs.wasmReadyMs = span.endMs;
            onSuccess(result.instance || result, result.module);
            this.log("GODOTCSX_MINIGAME_WASM=PASS");
          }).catch(rejectInstantiation);
          return {};
        },
      });
      return Promise.race([ready, failed]);
    };

    let module;
    let pack;
    if (this.startupMode === "experimental-parallel" || this.startupMode === "optimized") {
      const godotSubPromise = this.loadSubpackage("godot");
      const assetsSubPromise = this.loadSubpackage("assets");
      const entropyPromise = this.requestEntropy();
      const assetsAndPackPromise = assetsSubPromise.then(() => this.readPack());
      const wasmModulePromise = Promise.all([godotSubPromise, entropyPromise]).then(() => instantiateGodotModule());
      [module, pack] = await Promise.all([wasmModulePromise, assetsAndPackPromise]);
    } else {
      await Promise.all([this.loadSubpackage("godot"), this.loadSubpackage("assets"), this.requestEntropy()]);
      pack = await this.readPack();
      module = await instantiateGodotModule();
    }

    this.beginPhase("pck_mount");
    module.FS.mkdirTree("/godotcsx-stage0");
    module.FS.writeFile(INSTALLED_PACK, new Uint8Array(pack), { canOwn: true });
    const pckMountSpan = this.endPhase("pck_mount");
    this.startupMilestonesMs.pckMountDoneMs = pckMountSpan.endMs;
    this.log("GODOTCSX_MINIGAME_PCK=PASS");

    module.initConfig({ canvas: this.canvas, canvasResizePolicy: 0, locale: "zh_CN", focusCanvas: false, virtualKeyboard: false, persistentDrops: false, godotPoolSize: 0 });
    const args = ["--main-pack", INSTALLED_PACK];
    if (this.arguments.length) args.push("--", ...this.arguments);
    this.beginPhase("call_main");
    module.callMain(args);
    const callMainSpan = this.endPhase("call_main");
    this.startupMilestonesMs.callMainDoneMs = callMainSpan.endMs;
    this.module = module;
    this.log("GODOTCSX_ENGINE=PASS");
    return module;
  }

  configureGlobals() {
    const api = this.api;
    const platform = this.platform;
    const information = api.getWindowInfo?.() || api.getSystemInfoSync?.() || {};
    const width = information.windowWidth || 320;
    const height = information.windowHeight || 180;
    const pixelRatio = information.pixelRatio || 1;
    this.windowMetrics = { width, height, pixelRatio };
    const canvas = api.createCanvas();
    safeSetProperty(canvas, "id", "canvas");
    safeSetProperty(canvas, "width", Math.floor(width * pixelRatio));
    safeSetProperty(canvas, "height", Math.floor(height * pixelRatio));
    if (!canvas.style) safeSetProperty(canvas, "style", {});
    safeSetProperty(canvas, "focus", () => undefined);
    safeSetProperty(canvas, "blur", () => undefined);
    safeSetProperty(canvas, "getBoundingClientRect", () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: this.windowMetrics.width,
      bottom: this.windowMetrics.height,
      width: this.windowMetrics.width,
      height: this.windowMetrics.height,
    }));
    safeSetProperty(canvas, "addEventListener", (name, callback) => this.addListener(canvas, name, callback));
    safeSetProperty(canvas, "removeEventListener", (name, callback) => this.removeListener(canvas, name, callback));
    if (!("ontouchstart" in canvas)) safeSetProperty(canvas, "ontouchstart", null);
    this.canvas = canvas;

    const makeElement = () => ({
      style: {}, value: "", parentElement: null,
      focus() {}, blur() {}, remove() {}, click() {}, setAttribute() {}, setSelectionRange() {}, insertAdjacentElement() {}, addEventListener() {}, removeEventListener() {},
      appendChild(element) { safeSetProperty(element, "parentElement", this); return element; },
      removeChild(element) { safeSetProperty(element, "parentElement", null); return element; },
    });
    const host = this;
    const document = {
      title: "GodotCSX Stage 0", currentScript: { src: "godot.runtime.js" }, activeElement: canvas,
      get visibilityState() { return host.visibilityState; },
      set visibilityState(v) { host.visibilityState = String(v); },
      get hidden() { return host.hidden; },
      set hidden(v) { host.hidden = Boolean(v); },
      fullscreenElement: null, fullscreenEnabled: false, pointerLockElement: null,
      body: makeElement(), head: makeElement(), documentElement: { style: {} },
      getElementById: id => id === "canvas" ? canvas : null,
      querySelector: selector => selector === "#canvas" ? canvas : null,
      getElementsByTagName: name => name === "canvas" ? [canvas] : [],
      createElement: name => name === "canvas" ? api.createCanvas() : makeElement(),
      addEventListener: (name, callback) => this.addListener(document, name, callback),
      removeEventListener: (name, callback) => this.removeListener(document, name, callback),
      exitPointerLock() {}, exitFullscreen: () => Promise.resolve(), hasFocus: () => !host.hidden,
    };
    this.shimDocument = document;
    safeSetProperty(canvas, "parentElement", document.body);
    safeSetProperty(canvas, "parentNode", document.body);

    const requestAnimationFrame = api.requestAnimationFrame?.bind(api) || canvas.requestAnimationFrame?.bind(canvas) || platform.requestAnimationFrame?.bind(platform);
    const cancelAnimationFrame = api.cancelAnimationFrame?.bind(api) || canvas.cancelAnimationFrame?.bind(canvas) || platform.cancelAnimationFrame?.bind(platform);
    if (!requestAnimationFrame) throw new Error("The mini-game platform has no animation-frame scheduler.");

    const hasNativeCanvasClass = typeof platform.HTMLCanvasElement === "function" && (canvas instanceof platform.HTMLCanvasElement);
    class HTMLCanvasElement {}
    Object.defineProperty(HTMLCanvasElement, Symbol.hasInstance, { value: value => value === canvas });
    const RuntimeError = this.wasm.RuntimeError
      || platform.WebAssembly?.RuntimeError
      || class RuntimeError extends Error {};
    const webAssembly = Object.create(this.wasm, {
      RuntimeError: { configurable: true, value: RuntimeError },
    });
    const globals = {
      window: platform, self: platform, document, WebAssembly: webAssembly,
      innerWidth: width, innerHeight: height, devicePixelRatio: pixelRatio,
      screen: { width: information.screenWidth || width, height: information.screenHeight || height },
      requestAnimationFrame, cancelAnimationFrame,
      addEventListener: (name, callback) => this.addListener(platform, name, callback),
      removeEventListener: (name, callback) => this.removeListener(platform, name, callback),
      alert: message => this.log(message), open() {},
    };
    if (!("ontouchstart" in platform)) globals.ontouchstart = null;
    if (!hasNativeCanvasClass) {
      globals.HTMLCanvasElement = HTMLCanvasElement;
    }
    for (const [name, value] of Object.entries(globals)) {
      if (platform[name] !== value) {
        safeSetProperty(platform, name, value);
      }
    }
    if (platform.document && platform.document !== document) {
      const nativeDoc = platform.document;
      const origGetById = typeof nativeDoc.getElementById === "function" ? nativeDoc.getElementById.bind(nativeDoc) : null;
      const origQuery = typeof nativeDoc.querySelector === "function" ? nativeDoc.querySelector.bind(nativeDoc) : null;
      const origByTag = typeof nativeDoc.getElementsByTagName === "function" ? nativeDoc.getElementsByTagName.bind(nativeDoc) : null;
      const origAdd = typeof nativeDoc.addEventListener === "function" ? nativeDoc.addEventListener.bind(nativeDoc) : null;
      const origRemove = typeof nativeDoc.removeEventListener === "function" ? nativeDoc.removeEventListener.bind(nativeDoc) : null;
      safeSetProperty(nativeDoc, "title", "GodotCSX Stage 0");
      safeSetProperty(nativeDoc, "getElementById", id => id === "canvas" ? canvas : (origGetById ? origGetById(id) : null));
      safeSetProperty(nativeDoc, "querySelector", selector => selector === "#canvas" ? canvas : (origQuery ? origQuery(selector) : null));
      safeSetProperty(nativeDoc, "getElementsByTagName", name => name === "canvas" ? [canvas] : (origByTag ? origByTag(name) : []));
      safeSetProperty(nativeDoc, "addEventListener", (name, callback, options) => {
        if (name === "visibilitychange") this.addListener(nativeDoc, name, callback);
        if (origAdd) { try { origAdd(name, callback, options); } catch {} }
      });
      safeSetProperty(nativeDoc, "removeEventListener", (name, callback, options) => {
        if (name === "visibilitychange") this.removeListener(nativeDoc, name, callback);
        if (origRemove) { try { origRemove(name, callback, options); } catch {} }
      });
      safeSetProperty(nativeDoc, "visibilityState", this.visibilityState);
      safeSetProperty(nativeDoc, "hidden", this.hidden);
    }
    if (typeof platform.AudioWorkletNode !== "function") {
      if (platform.AudioContext) safeSetProperty(platform, "AudioContext", undefined);
      if (platform.webkitAudioContext) safeSetProperty(platform, "webkitAudioContext", undefined);
    }
    if (!platform.performance) safeSetProperty(platform, "performance", { now: () => this.monotonicNowMs() });

    let MiniGameBlob = null;
    if (typeof platform.Blob !== "function") {
      MiniGameBlob = class MiniGameBlob {
        constructor(parts = [], options = {}) {
          this.parts = Array.isArray(parts) ? parts.slice() : [];
          this.type = options && options.type ? String(options.type) : "";
          this.size = this.parts.reduce((total, part) => {
            if (typeof part === "string") return total + part.length;
            if (part && typeof part.byteLength === "number") return total + part.byteLength;
            if (part && typeof part.length === "number") return total + part.length;
            return total;
          }, 0);
        }
      };
      safeSetProperty(platform, "Blob", MiniGameBlob);
    }
    if (!platform.URL) {
      safeSetProperty(platform, "URL", { createObjectURL: () => "", revokeObjectURL() {} });
    } else {
      const origCreateObjectURL = typeof platform.URL.createObjectURL === "function"
        ? platform.URL.createObjectURL.bind(platform.URL)
        : null;
      if (!origCreateObjectURL || MiniGameBlob) {
        safeSetProperty(platform.URL, "createObjectURL", value => {
          if (MiniGameBlob && value instanceof MiniGameBlob) return "";
          if (origCreateObjectURL) return origCreateObjectURL(value);
          return "";
        });
      }
      if (typeof platform.URL.revokeObjectURL !== "function") safeSetProperty(platform.URL, "revokeObjectURL", () => {});
    }

    const nativeCrypto = platform.crypto || platform.GameGlobal?.crypto || null;
    const nativeGetRandomValues = nativeCrypto && typeof nativeCrypto.getRandomValues === "function"
      ? nativeCrypto.getRandomValues.bind(nativeCrypto)
      : null;
    const userCryptoManager = typeof api.getUserCryptoManager === "function" ? api.getUserCryptoManager() : null;
    if (typeof api.getRandomValues === "function") {
      this.entropyMode = "wx.getRandomValues";
      this.platformGetRandomValues = api.getRandomValues.bind(api);
      const cryptoShim = { getRandomValues: destination => this.copyEntropy(destination) };
      if (!safeSetProperty(platform, "crypto", cryptoShim) && platform.crypto) {
        safeSetProperty(platform.crypto, "getRandomValues", destination => this.copyEntropy(destination));
      }
    } else if (userCryptoManager && typeof userCryptoManager.getRandomValues === "function") {
      this.entropyMode = "wx.getUserCryptoManager.getRandomValues";
      this.platformGetRandomValues = userCryptoManager.getRandomValues.bind(userCryptoManager);
      const cryptoShim = { getRandomValues: destination => this.copyEntropy(destination) };
      if (!safeSetProperty(platform, "crypto", cryptoShim) && platform.crypto) {
        safeSetProperty(platform.crypto, "getRandomValues", destination => this.copyEntropy(destination));
      }
    } else if (nativeGetRandomValues) {
      nativeGetRandomValues(new Uint8Array(16));
      this.entropyMode = "native.crypto.getRandomValues";
      this.nativeGetRandomValues = nativeGetRandomValues;
      if (!platform.crypto || typeof platform.crypto.getRandomValues !== "function") {
        safeSetProperty(platform, "crypto", { getRandomValues: destination => nativeGetRandomValues(destination) });
      }
    } else {
      this.entropyMode = "unavailable";
      throw new Error("No cryptographically secure random source (wx.getRandomValues, wx.getUserCryptoManager().getRandomValues, or native crypto.getRandomValues) is available.");
    }

    const navigatorShim = {
      userAgent: information.platform || "MiniGame",
      platform: information.platform || "",
      language: "zh-CN",
      languages: ["zh-CN"],
      hardwareConcurrency: 1,
      getGamepads: () => [],
    };
    if (!safeSetProperty(platform, "navigator", navigatorShim) && platform.navigator) {
      if (typeof platform.navigator.getGamepads !== "function") {
        safeSetProperty(platform.navigator, "getGamepads", () => []);
      }
    }
  }

  _channelSpecForEvent(name) {
    switch (name) {
      case "touchstart": return { channel: "touchstart", on: "onTouchStart", off: "offTouchStart" };
      case "touchmove": return { channel: "touchmove", on: "onTouchMove", off: "offTouchMove" };
      case "touchend": return { channel: "touchend", on: "onTouchEnd", off: "offTouchEnd" };
      case "touchcancel": return { channel: "touchcancel", on: "onTouchCancel", off: "offTouchCancel" };
      case "resize": return { channel: "resize", on: "onWindowResize", off: "offWindowResize" };
      case "blur": return { channel: "hide", on: "onHide", off: "offHide" };
      case "focus": return { channel: "show", on: "onShow", off: "offShow" };
      case "visibilitychange": return { channel: "visibility", pair: [
        { channel: "hide", on: "onHide", off: "offHide" },
        { channel: "show", on: "onShow", off: "offShow" },
      ] };
      default: return null;
    }
  }

  _bindWxChannel(spec) {
    if (this.wxChannelBindings.has(spec.channel)) {
      this.wxChannelBindings.get(spec.channel).refCount++;
      return;
    }
    const handler = event => {
      if (spec.channel === "touchstart" || spec.channel === "touchmove" || spec.channel === "touchend" || spec.channel === "touchcancel") {
        this.handleWxTouch(spec.channel, event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "hide") {
        this.handleWxHide(event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "show") {
        this.handleWxShow(event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "resize") {
        this.handleWxResize(event || {});
      }
    };
    this.wxChannelBindings.set(spec.channel, { spec, handler, refCount: 1 });
    if (typeof this.api[spec.on] === "function") {
      this.api[spec.on](handler);
    }
  }

  _unbindWxChannel(spec) {
    const binding = this.wxChannelBindings.get(spec.channel);
    if (!binding) return;
    binding.refCount--;
    if (binding.refCount <= 0) {
      this.wxChannelBindings.delete(spec.channel);
      if (typeof this.api[spec.off] === "function") {
        this.api[spec.off](binding.handler);
      }
    }
  }

  addListener(target, name, callback) {
    if (typeof callback !== "function") return;
    let handlers = this.listeners.get(target);
    if (!handlers) { handlers = new Map(); this.listeners.set(target, handlers); }
    let callbacks = handlers.get(name);
    if (!callbacks) { callbacks = new Set(); handlers.set(name, callbacks); }
    if (callbacks.has(callback)) return;
    callbacks.add(callback);

    let bucket = this.channelListeners.get(name);
    if (!bucket) { bucket = []; this.channelListeners.set(name, bucket); }
    bucket.push({ target, callback });

    const spec = this._channelSpecForEvent(name);
    if (spec) {
      if (spec.pair) {
        for (const sub of spec.pair) this._bindWxChannel(sub);
      } else {
        this._bindWxChannel(spec);
      }
    }
  }

  removeListener(target, name, callback) {
    const callbacks = this.listeners.get(target)?.get(name);
    if (!callbacks || !callbacks.has(callback)) return;
    callbacks.delete(callback);

    const bucket = this.channelListeners.get(name);
    if (bucket) {
      const idx = bucket.findIndex(entry => entry.target === target && entry.callback === callback);
      if (idx >= 0) bucket.splice(idx, 1);
    }

    const spec = this._channelSpecForEvent(name);
    if (spec) {
      if (spec.pair) {
        for (const sub of spec.pair) this._unbindWxChannel(sub);
      } else {
        this._unbindWxChannel(spec);
      }
    }
  }

  _dispatchToListeners(name, eventFactory, targetFilter = null) {
    const bucket = this.channelListeners.get(name);
    if (!bucket || !bucket.length) return 0;
    let dispatched = 0;
    for (const entry of bucket.slice()) {
      if (targetFilter && !targetFilter(entry.target)) continue;
      entry.callback(eventFactory(entry.target));
      dispatched++;
    }
    return dispatched;
  }

  handleWxResize(payload) {
    const size = (payload && typeof payload === "object" && payload.size) ? payload.size : (payload || {});
    const width = toFiniteNumber(size.windowWidth ?? size.width, this.windowMetrics.width);
    const height = toFiniteNumber(size.windowHeight ?? size.height, this.windowMetrics.height);
    if (width > 0 && height > 0) {
      this.windowMetrics.width = width;
      this.windowMetrics.height = height;
      safeSetProperty(this.platform, "innerWidth", width);
      safeSetProperty(this.platform, "innerHeight", height);
      if (this.canvas) {
        safeSetProperty(this.canvas, "width", Math.floor(width * this.windowMetrics.pixelRatio));
        safeSetProperty(this.canvas, "height", Math.floor(height * this.windowMetrics.pixelRatio));
      }
    }
    this._dispatchToListeners("resize", target => ({
      type: "resize",
      target: this.canvas,
      currentTarget: target,
      windowWidth: this.windowMetrics.width,
      windowHeight: this.windowMetrics.height,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    }));
  }

  handleWxTouch(eventName, rawEvent = {}, source = "wx-platform") {
    const phase = eventName === "touchstart" ? "start"
      : eventName === "touchmove" ? "move"
        : eventName === "touchend" ? "end"
          : "cancel";
    const reason = (rawEvent && typeof rawEvent.reason === "string" && rawEvent.reason) || "platform";
    const rect = this.canvas && typeof this.canvas.getBoundingClientRect === "function"
      ? this.canvas.getBoundingClientRect()
      : { x: 0, y: 0, width: this.windowMetrics.width, height: this.windowMetrics.height };
    const dprX = rect.width > 0 && this.canvas ? (this.canvas.width / rect.width) : this.windowMetrics.pixelRatio;
    const dprY = rect.height > 0 && this.canvas ? (this.canvas.height / rect.height) : this.windowMetrics.pixelRatio;

    let rawList = Array.isArray(rawEvent?.changedTouches) && rawEvent.changedTouches.length > 0
      ? rawEvent.changedTouches
      : (Array.isArray(rawEvent?.touches) ? rawEvent.touches : []);
    if (phase === "cancel" && rawList.length === 0 && this.activeTouches.size > 0) {
      rawList = [...this.activeTouches.values()];
    }
    if (!rawList.length) return false;

    const accepted = [];
    for (let i = 0; i < rawList.length; i++) {
      const t = rawList[i] || {};
      const identifier = Math.trunc(toFiniteNumber(t.identifier ?? t.id, i));
      const clientX = toFiniteNumber(t.clientX ?? t.x, 0);
      const clientY = toFiniteNumber(t.clientY ?? t.y, 0);
      const canvasX = roundMs((clientX - toFiniteNumber(rect.x, 0)) * dprX);
      const canvasY = roundMs((clientY - toFiniteNumber(rect.y, 0)) * dprY);
      const normalized = {
        identifier,
        clientX,
        clientY,
        pageX: toFiniteNumber(t.pageX, clientX),
        pageY: toFiniteNumber(t.pageY, clientY),
        screenX: toFiniteNumber(t.screenX, clientX),
        screenY: toFiniteNumber(t.screenY, clientY),
        x: clientX,
        y: clientY,
        canvasX,
        canvasY,
      };

      if (phase === "start") {
        if (this.activeTouches.has(identifier)) {
          this.touchStats.duplicateStartsIgnored++;
          continue;
        }
        this.activeTouches.set(identifier, normalized);
        if (this.primaryTouchId === null) this.primaryTouchId = identifier;
        this.touchStats.starts++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      } else if (phase === "move") {
        if (!this.activeTouches.has(identifier)) {
          this.touchStats.strayMovesIgnored++;
          continue;
        }
        this.activeTouches.set(identifier, normalized);
        this.touchStats.moves++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      } else {
        if (!this.activeTouches.has(identifier)) {
          this.touchStats.staleEndsIgnored++;
          continue;
        }
        this.activeTouches.delete(identifier);
        if (this.primaryTouchId === identifier) {
          const nextPrimary = this.activeTouches.keys().next();
          this.primaryTouchId = nextPrimary.done ? null : nextPrimary.value;
        }
        if (phase === "cancel") this.touchStats.cancels++;
        else this.touchStats.ends++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      }
    }

    if (!accepted.length) return false;

    if (this.primaryTouchId !== null && !this.activeTouches.has(this.primaryTouchId)) {
      const nextPrimary = this.activeTouches.keys().next();
      this.primaryTouchId = nextPrimary.done ? null : nextPrimary.value;
    }

    this.touchBatchSeq++;
    const batchId = this.touchBatchSeq;
    const batchSize = accepted.length;
    const activeSnapshot = [...this.activeTouches.values()];
    for (let idx = 0; idx < accepted.length; idx++) {
      const touch = accepted[idx];
      this.touchSeq++;
      touch.seq = this.touchSeq;
      this.log(
        `GODOTCSX_HOST_TOUCH seq=${this.touchSeq} phase=${phase} source=${source} id=${touch.identifier} css=${roundMs(touch.clientX)},${roundMs(touch.clientY)} canvas=${touch.canvasX},${touch.canvasY} dpr=${roundMs(dprX)}x${roundMs(dprY)} active=${touch.stepActive} primary=${touch.stepPrimary} batch=${batchId}:${idx + 1}/${batchSize} reason=${reason}`
      );
    }

    const dispatch = () => this._dispatchToListeners(eventName, target => ({
      type: eventName,
      target: this.canvas,
      currentTarget: target,
      changedTouches: accepted.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
        pageX: t.pageX,
        pageY: t.pageY,
        screenX: t.screenX,
        screenY: t.screenY,
      })),
      touches: activeSnapshot.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
      })),
      targetTouches: activeSnapshot.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
      })),
      timeStamp: this.monotonicNowMs(),
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    }));

    if (phase === "cancel") {
      const reasonCode = reason === "wx.onHide" ? 2 : 1;
      const queued = accepted.map(t => ({ id: t.identifier, seq: t.seq, reasonCode }));
      const prevQueue = Array.isArray(this.platform.__godotcsxPendingTouchCancels)
        ? this.platform.__godotcsxPendingTouchCancels
        : [];
      this.platform.__godotcsxPendingTouchCancels = prevQueue.concat(queued);
      try {
        dispatch();
      } finally {
        const queuedSeqs = new Set(queued.map(item => item.seq));
        if (Array.isArray(this.platform.__godotcsxPendingTouchCancels)) {
          this.platform.__godotcsxPendingTouchCancels = this.platform.__godotcsxPendingTouchCancels.filter(item => !queuedSeqs.has(item.seq));
        }
      }
    } else {
      dispatch();
    }
    return true;
  }

  handleWxHide(rawEvent = {}, source = "wx-platform") {
    const activeBefore = this.activeTouches.size;
    if (activeBefore > 0) {
      this.touchStats.hideCancelCleanups += activeBefore;
      this.handleWxTouch("touchcancel", {
        changedTouches: [...this.activeTouches.values()],
        reason: "wx.onHide",
      }, source);
    }
    this.visibilityState = "hidden";
    this.hidden = true;
    if (this.platform.document && this.platform.document !== this.shimDocument) {
      safeSetProperty(this.platform.document, "visibilityState", "hidden");
      safeSetProperty(this.platform.document, "hidden", true);
    }
    this.lifecycleSeq++;
    this.lifecycleStats.hideCount++;
    const cycle = this.lifecycleStats.hideCount;
    this.log(
      `GODOTCSX_HOST_LIFECYCLE seq=${this.lifecycleSeq} phase=hide cycle=${cycle} source=${source} visibility=hidden hidden=true canceled_touches=${activeBefore} active_after=${this.activeTouches.size}`
    );

    const makeEvt = (type, target) => ({
      type,
      target,
      currentTarget: target,
      visibilityState: "hidden",
      hidden: true,
      detail: rawEvent,
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    });
    this._dispatchToListeners("visibilitychange", target => makeEvt("visibilitychange", target));
    this._dispatchToListeners("blur", target => makeEvt("blur", target), target => target === this.canvas);
    this._dispatchToListeners("blur", target => makeEvt("blur", target), target => target !== this.canvas);
  }

  handleWxShow(rawEvent = {}, source = "wx-platform") {
    this.visibilityState = "visible";
    this.hidden = false;
    if (this.platform.document && this.platform.document !== this.shimDocument) {
      safeSetProperty(this.platform.document, "visibilityState", "visible");
      safeSetProperty(this.platform.document, "hidden", false);
    }
    this.lifecycleSeq++;
    this.lifecycleStats.showCount++;
    const cycle = this.lifecycleStats.showCount;
    this.log(
      `GODOTCSX_HOST_LIFECYCLE seq=${this.lifecycleSeq} phase=show cycle=${cycle} source=${source} visibility=visible hidden=false active_touches=${this.activeTouches.size}`
    );

    const makeEvt = (type, target) => ({
      type,
      target,
      currentTarget: target,
      visibilityState: "visible",
      hidden: false,
      detail: rawEvent,
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    });
    this._dispatchToListeners("visibilitychange", target => makeEvt("visibilitychange", target));
    this._dispatchToListeners("focus", target => makeEvt("focus", target), target => target !== this.canvas);
    this._dispatchToListeners("focus", target => makeEvt("focus", target), target => target === this.canvas);
  }

  loadSubpackage(name) {
    const phaseName = `subpackage_${name}`;
    this.beginPhase(phaseName);
    return new Promise((resolve, reject) => this.api.loadSubpackage({
      name,
      success: () => {
        const span = this.endPhase(phaseName);
        if (name === "godot") this.startupMilestonesMs.subpackageGodotDoneMs = span.endMs;
        if (name === "assets") this.startupMilestonesMs.subpackageAssetsDoneMs = span.endMs;
        this.log(`GODOTCSX_SUBPACKAGE_${name.toUpperCase()}=PASS`);
        resolve();
      },
      fail: reject,
    }));
  }

  readPack() {
    this.beginPhase("pck_read");
    return new Promise((resolve, reject) => this.api.getFileSystemManager().readFile({
      filePath: PACK_FILE_PATH,
      success: result => {
        const span = this.endPhase("pck_read");
        this.startupMilestonesMs.pckReadDoneMs = span.endMs;
        resolve(result.data);
      },
      fail: error => reject(new Error(`Cannot read the Godot PCK from its loaded subpackage: ${error.errMsg || error.message || error}`)),
    }));
  }

  requestEntropy() {
    this.beginPhase("entropy");
    if (this.entropyMode === "native.crypto.getRandomValues") {
      const span = this.endPhase("entropy");
      this.startupMilestonesMs.entropyDoneMs = span.endMs;
      return Promise.resolve();
    }
    if (typeof this.platformGetRandomValues !== "function") {
      return Promise.reject(new Error("No cryptographically secure random source (wx.getRandomValues, wx.getUserCryptoManager().getRandomValues, or native crypto.getRandomValues) is available."));
    }
    if (!this.entropyRequest) {
      this.entropyRequest = new Promise((resolve, reject) => {
        this.platformGetRandomValues({
          length: ENTROPY_BATCH_BYTES,
          success: result => {
            const bytes = new Uint8Array(result.randomValues);
            if (bytes.byteLength !== ENTROPY_BATCH_BYTES) {
              reject(new Error("The mini-game entropy provider returned an unexpected byte count."));
              return;
            }
            this.entropy.push(bytes);
            const span = this.endPhase("entropy");
            if (this.startupMilestonesMs.entropyDoneMs == null) {
              this.startupMilestonesMs.entropyDoneMs = span.endMs;
            }
            resolve();
          },
          fail: reject,
        });
      }).finally(() => { this.entropyRequest = null; });
    }
    return this.entropyRequest;
  }

  copyEntropy(destination) {
    const bytes = new Uint8Array(destination.buffer, destination.byteOffset, destination.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.entropy.length) throw new Error("The mini-game random-value cache is empty.");
      const current = this.entropy[0];
      const count = Math.min(bytes.length - offset, current.length - this.entropyOffset);
      bytes.set(current.subarray(this.entropyOffset, this.entropyOffset + count), offset);
      this.entropyOffset += count;
      offset += count;
      if (this.entropyOffset === current.length) {
        this.entropy.shift();
        this.entropyOffset = 0;
      }
    }
    const remaining = this.entropy.reduce((sum, item) => sum + item.byteLength, 0) - this.entropyOffset;
    if (remaining < ENTROPY_BATCH_BYTES / 2) this.requestEntropy().catch(error => this.fail(error));
    return destination;
  }

  log(message) {
    const text = String(message);
    if (this.bootOriginMs !== null) {
      if (text.startsWith("GODOTCSX_AUDIO_DRIVER=name=")) {
        const match = text.match(/GODOTCSX_AUDIO_DRIVER=name=([^\s]+)/);
        if (match) this.audioDriver = match[1];
      } else if (text === "GODOTCSX_ENGINE=PASS") {
        this.startupMilestonesMs.engineReadyMs = this.elapsedSinceBootMs();
      } else if (text === "GODOTCSX_GODOT_BINDINGS=PASS") {
        this.beginPhase("aot_init");
      } else if (text.startsWith("GODOTCSX_AOT_REGISTERED_COUNT=")) {
        const span = this.endPhase("aot_init");
        this.startupMilestonesMs.aotRegisteredMs = span.endMs;
      } else if (text === "GODOTCSX_GODOT_HOST_BOOT=PASS") {
        this.startupMilestonesMs.hostBootMs = this.elapsedSinceBootMs();
      } else if (text === "GODOTCSX_FIRST_FRAME=PASS") {
        const t = this.elapsedSinceBootMs();
        this.startupPhases.first_frame = { atMs: t };
        this.startupMilestonesMs.firstFrameMs = t;
      } else if (text === "GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") {
        const t = this.elapsedSinceBootMs();
        this.startupPhases.queue_free = { atMs: t };
        this.startupMilestonesMs.queueFreeMs = t;
      }
    }
    console.log(message);
    if (this.startupMode === "legacy-baseline" || this.startupMode === "baseline") {
      if (text.includes("GODOTCSX") && typeof this.api.showToast === "function") {
        this.api.showToast({ title: text.slice(0, 20), icon: "none" });
      }
    } else if (text.includes("=FAIL") && typeof this.api.showToast === "function") {
      this.api.showToast({ title: text.slice(0, 20), icon: "none" });
    }
    if (text === "GODOTCSX_FIRST_FRAME=PASS" || text === "GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") {
      this.emitStartupTimelineIfReady();
    }
  }

  fail(error) {
    const value = error instanceof Error ? error : new Error(String(error));
    this.log(`GODOTCSX_MINIGAME=FAIL ${value.stack || value.message}`);
  }
}

if (typeof module === "object" && module.exports) {
  module.exports = { Stage0MiniGameHost };
} else {
  globalThis.GodotCSXMiniGameHost = Stage0MiniGameHost;
}
