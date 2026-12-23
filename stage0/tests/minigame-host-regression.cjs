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
