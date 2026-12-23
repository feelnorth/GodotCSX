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
class Stage0MiniGameHost {
  constructor(platform = globalThis, options = {}) {
    this.platform = platform;
    this.api = options.api || platform.wx || platform.tt;
    this.wasm = platform.WXWebAssembly || platform.TTWebAssembly || this.api?.WXWebAssembly;
    this.createModule = options.createModule;
    this.arguments = options.arguments || [];
    this.listeners = new WeakMap();
    this.entropy = [];
    this.entropyOffset = 0;
    this.entropyRequest = null;
    this.launchPromise = null;
    if (!this.api?.createCanvas || !this.api.loadSubpackage || !this.api.getFileSystemManager || !this.wasm) {
      throw new Error("A mini-game canvas, subpackage loader, filesystem and platform WebAssembly implementation are required.");
    }
  }
  boot() {
    if (!this.launchPromise) this.launchPromise = this.launch();
    return this.launchPromise;
  }
  async launch() {
    this.configureGlobals();
    await Promise.all([this.loadSubpackage("godot"), this.loadSubpackage("assets"), this.requestEntropy()]);
    const pack = await this.readPack();
    const createModule = this.createModule || this.platform.GodotCSXCreateModule || require("./godot.runtime.js");
    let rejectInstantiation;
    const failed = new Promise((resolve, reject) => { rejectInstantiation = reject; });
    const ready = createModule({
      canvas: this.canvas, noInitialRun: true, noExitRuntime: true,
      locateFile: file => file,
      print: message => this.log(message),
      printErr: message => console.error(message),
      instantiateWasm: (imports, onSuccess) => {
        this.wasm.instantiate(WASM_PATH, imports).then(result => {
          onSuccess(result.instance || result, result.module);
          this.log("GODOTCSX_MINIGAME_WASM=PASS");
        }).catch(rejectInstantiation);
        return {};
      },
    });
    const module = await Promise.race([ready, failed]);
    module.FS.mkdirTree("/godotcsx-stage0");
    module.FS.writeFile(INSTALLED_PACK, new Uint8Array(pack), { canOwn: true });
    this.log("GODOTCSX_MINIGAME_PCK=PASS");
    module.initConfig({ canvas: this.canvas, canvasResizePolicy: 0, locale: "zh_CN", focusCanvas: false, virtualKeyboard: false, persistentDrops: false, godotPoolSize: 0 });
    const args = ["--main-pack", INSTALLED_PACK];
    if (this.arguments.length) args.push("--", ...this.arguments);
    module.callMain(args);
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
    const canvas = api.createCanvas();
    safeSetProperty(canvas, "id", "canvas");
    safeSetProperty(canvas, "width", Math.floor(width * pixelRatio));
    safeSetProperty(canvas, "height", Math.floor(height * pixelRatio));
    if (!canvas.style) safeSetProperty(canvas, "style", {});
    safeSetProperty(canvas, "focus", () => undefined);
    safeSetProperty(canvas, "blur", () => undefined);
    safeSetProperty(canvas, "getBoundingClientRect", () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height }));
    safeSetProperty(canvas, "addEventListener", (name, callback) => this.addListener(canvas, name, callback));
    safeSetProperty(canvas, "removeEventListener", (name, callback) => this.removeListener(canvas, name, callback));
    this.canvas = canvas;
    const makeElement = () => ({
      style: {}, value: "", parentElement: null,
      focus() {}, blur() {}, remove() {}, click() {}, setAttribute() {}, setSelectionRange() {}, insertAdjacentElement() {}, addEventListener() {}, removeEventListener() {},
      appendChild(element) { safeSetProperty(element, "parentElement", this); return element; },
      removeChild(element) { safeSetProperty(element, "parentElement", null); return element; },
    });
    const document = {
      title: "GodotCSX Stage 0", currentScript: { src: "godot.runtime.js" }, activeElement: canvas, visibilityState: "visible", hidden: false,
      fullscreenElement: null, fullscreenEnabled: false, pointerLockElement: null,
      body: makeElement(), head: makeElement(), documentElement: { style: {} },
      getElementById: id => id === "canvas" ? canvas : null,
      querySelector: selector => selector === "#canvas" ? canvas : null,
      getElementsByTagName: name => name === "canvas" ? [canvas] : [],
      createElement: name => name === "canvas" ? api.createCanvas() : makeElement(),
      addEventListener: (name, callback) => this.addListener(document, name, callback),
      removeEventListener: (name, callback) => this.removeListener(document, name, callback),
      exitPointerLock() {}, exitFullscreen: () => Promise.resolve(), hasFocus: () => true,
    };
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
      safeSetProperty(nativeDoc, "title", "GodotCSX Stage 0");
      safeSetProperty(nativeDoc, "getElementById", id => id === "canvas" ? canvas : (origGetById ? origGetById(id) : null));
      safeSetProperty(nativeDoc, "querySelector", selector => selector === "#canvas" ? canvas : (origQuery ? origQuery(selector) : null));
      safeSetProperty(nativeDoc, "getElementsByTagName", name => name === "canvas" ? [canvas] : (origByTag ? origByTag(name) : []));
    }
    if (typeof platform.AudioWorkletNode !== "function") {
      if (platform.AudioContext) safeSetProperty(platform, "AudioContext", undefined);
      if (platform.webkitAudioContext) safeSetProperty(platform, "webkitAudioContext", undefined);
    }
    if (!platform.performance) safeSetProperty(platform, "performance", api.getPerformance?.() || { now: () => Date.now() });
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
  addListener(target, name, callback) {
    let handlers = this.listeners.get(target);
    if (!handlers) { handlers = new Map(); this.listeners.set(target, handlers); }
    let callbacks = handlers.get(name);
    if (!callbacks) { callbacks = new Map(); handlers.set(name, callbacks); }
    if (callbacks.has(callback)) return;
    const registration = {
      touchstart: ["onTouchStart", "offTouchStart"], touchmove: ["onTouchMove", "offTouchMove"], touchend: ["onTouchEnd", "offTouchEnd"], touchcancel: ["onTouchCancel", "offTouchCancel"],
      resize: ["onWindowResize", "offWindowResize"], blur: ["onHide", "offHide"], focus: ["onShow", "offShow"],
    }[name];
    const adapted = event => {
      const value = Object.assign({ target: this.canvas, currentTarget: target, cancelable: false, preventDefault() {}, stopPropagation() {} }, event);
      if (event?.changedTouches) {
        value.changedTouches = event.changedTouches.map(touch => ({
          identifier: touch.identifier,
          clientX: touch.clientX ?? touch.x,
          clientY: touch.clientY ?? touch.y,
        }));
      }
      callback(value);
    };
    callbacks.set(callback, { adapted, registration });
    if (registration) this.api[registration[0]]?.(adapted);
  }
  removeListener(target, name, callback) {
    const callbacks = this.listeners.get(target)?.get(name);
    const listener = callbacks?.get(callback);
    if (listener?.registration) this.api[listener.registration[1]]?.(listener.adapted);
    callbacks?.delete(callback);
  }
  loadSubpackage(name) {
    return new Promise((resolve, reject) => this.api.loadSubpackage({ name, success: () => { this.log(`GODOTCSX_SUBPACKAGE_${name.toUpperCase()}=PASS`); resolve(); }, fail: reject }));
  }
  readPack() {
    return new Promise((resolve, reject) => this.api.getFileSystemManager().readFile({
      filePath: PACK_FILE_PATH,
      success: result => resolve(result.data),
      fail: error => reject(new Error(`Cannot read the Godot PCK from its loaded subpackage: ${error.errMsg || error.message || error}`)),
    }));
  }
  requestEntropy() {
    if (this.entropyMode === "native.crypto.getRandomValues") {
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
    console.log(message);
    if (String(message).includes("GODOTCSX") && typeof this.api.showToast === "function") this.api.showToast({ title: String(message).slice(0, 20), icon: "none" });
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



