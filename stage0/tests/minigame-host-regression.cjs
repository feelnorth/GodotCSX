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
  assert.equal(requests.pckPath, 'wxfile://game/subpackage/assets/godot.pck');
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
  console.log('PASS: mini-game host boots the Godot module, reads the PCK, schedules platform entropy, and adapts touch input.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
