import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

function parseArgs(argv) {
  const opts = {
    mode: 'desktop', // 'desktop' | 'minigame-worker' | 'douyin-worker'
    rootDir: '',
    outputPath: '',
    chromeExe: '',
    userDataDir: '',
    wxUserDir: '',
    hotupdateDir: '',
    remoteCdnDir: '',
    waitMarker: 'STAGE3_002_RUN=PASS',
    crashMarker: '',
    extraArgs: [],
    queryParams: {},
    port: 0,
    timeoutMs: 90000,
    keepProfile: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--root') opts.rootDir = argv[++i];
    else if (a === '--output') opts.outputPath = argv[++i];
    else if (a === '--chrome') opts.chromeExe = argv[++i];
    else if (a === '--user-data-dir') opts.userDataDir = argv[++i];
    else if (a === '--wx-user-dir') opts.wxUserDir = argv[++i];
    else if (a === '--hotupdate-dir') opts.hotupdateDir = argv[++i];
    else if (a === '--remote-cdn-dir') opts.remoteCdnDir = argv[++i];
    else if (a === '--wait-marker') opts.waitMarker = argv[++i];
    else if (a === '--crash-marker') opts.crashMarker = argv[++i];
    else if (a === '--arg') opts.extraArgs.push(argv[++i]);
    else if (a === '--query') {
      const kv = argv[++i];
      const eq = kv.indexOf('=');
      if (eq > 0) opts.queryParams[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--keep-profile') opts.keepProfile = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function findChromeExe(explicit) {
  const candidates = [
    explicit,
    process.env.GODOTCSX_CHROME_EXE,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Unable to locate Chrome executable.');
}

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.pck', 'application/octet-stream'],
  ['.dll', 'application/octet-stream'],
  ['.txt', 'application/octet-stream'],
  ['.wav', 'audio/wav'],
]);

function safeResolve(baseDir, relPath) {
  const cleaned = String(relPath || '').replace(/^\/+/, '');
  const full = path.resolve(baseDir, cleaned);
  const rel = path.relative(baseDir, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

function buildWorkerHarnessHtml(mode) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>GodotCSX Stage4 MiniGame Worker Harness (${mode})</title></head>
<body>
<canvas id="canvas" width="640" height="360"></canvas>
<script>
  const params = new URLSearchParams(location.search);
  const canvas = document.getElementById('canvas');
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker('/__s3/worker.js');
  worker.onmessage = ({ data }) => {
    if (data && data.type === 'log') {
      const fn = console[data.level] || console.log;
      fn(...data.values);
    }
  };
  worker.onerror = err => console.error('WORKER_ERROR:', err.message || err);
  const extraArgs = JSON.parse(params.get('extra-args') || '[]');
  worker.postMessage({ canvas: offscreen, extraArgs }, [offscreen]);
</script>
</body>
</html>`;
}

function buildWorkerHarnessJs(mode = 'minigame-worker') {
  const isDouyin = mode === 'douyin-worker';
  const apiGlobalName = isDouyin ? 'tt' : 'wx';
  const wasmGlobalName = isDouyin ? 'TTWebAssembly' : 'WXWebAssembly';
  const userDataRoot = isDouyin ? 'ttfile://user' : 'wxfile://usr';
  const platformId = isDouyin ? 'douyin' : 'wechat';
  const wasmPassMarker = isDouyin ? 'GODOTCSX_TT_WASM_PATH=PASS' : 'GODOTCSX_WX_WASM_PATH=PASS';

  return `'use strict';
const nativeWasm = globalThis.WebAssembly;
const nativeCrypto = globalThis.crypto;
const nativeRaf = globalThis.requestAnimationFrame.bind(globalThis);
const nativeCaf = globalThis.cancelAnimationFrame.bind(globalThis);
const HOST_PLATFORM_ID = ${JSON.stringify(platformId)};
const USER_DATA_ROOT = ${JSON.stringify(userDataRoot)};
const IS_DOUYIN = ${JSON.stringify(isDouyin)};

for (const level of ['log', 'warn', 'error']) {
  console[level] = (...values) => {
    postMessage({ type: 'log', level, values: values.map(v => v instanceof Error ? (v.stack || v.message) : String(v)) });
  };
}
addEventListener('error', ev => console.error('WORKER_UNCAUGHT:', ev.error?.stack || ev.message || String(ev)));
addEventListener('unhandledrejection', ev => console.error('WORKER_REJECTION:', ev.reason?.stack || String(ev.reason)));

function wxFsSync(method, relPath, bodyBytes) {
  const xhr = new XMLHttpRequest();
  xhr.open(method, '/__s3/wxfs?path=' + encodeURIComponent(relPath), false);
  if (method === 'GET') {
    xhr.responseType = 'arraybuffer';
    xhr.send(null);
    return { status: xhr.status, data: xhr.response };
  }
  if (method === 'POST') {
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.send(bodyBytes);
    return { status: xhr.status };
  }
  xhr.send(null);
  return { status: xhr.status, text: xhr.responseText };
}

function normalizeHostPath(filePath) {
  const s = String(filePath || '').replace(/\\\\/g, '/');
  for (const prefix of ['wxfile://usr/', 'ttfile://user/', 'ksfile://usr/', 'internal://files/']) {
    if (s.startsWith(prefix)) return s.slice(prefix.length);
  }
  if (s === 'wxfile://usr' || s === 'ttfile://user' || s === 'ksfile://usr' || s === 'internal://files') return '';
  return s.replace(/^\\/+/, '');
}

const moduleCache = new Map();
function makeRequire(baseRelDir) {
  return function syncRequire(spec) {
    let resolved = spec;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const parts = (baseRelDir ? baseRelDir.split('/') : []).concat(spec.split('/'));
      const norm = [];
      for (const p of parts) {
        if (!p || p === '.') continue;
        if (p === '..') norm.pop();
        else norm.push(p);
      }
      resolved = norm.join('/');
    }
    if (!resolved.endsWith('.js') && !resolved.endsWith('.json')) resolved += '.js';
    if (moduleCache.has(resolved)) return moduleCache.get(resolved).exports;
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/' + resolved, false);
    xhr.send(null);
    if (xhr.status < 200 || xhr.status >= 300) {
      throw new Error('Cannot require module ' + resolved + ' (HTTP ' + xhr.status + ')');
    }
    const mod = { exports: {} };
    moduleCache.set(resolved, mod);
    if (resolved.endsWith('.json')) {
      mod.exports = JSON.parse(xhr.responseText);
      return mod.exports;
    }
    const dir = resolved.includes('/') ? resolved.slice(0, resolved.lastIndexOf('/')) : '';
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', xhr.responseText);
    fn(makeRequire(dir), mod, mod.exports, '/' + resolved, '/' + dir);
    return mod.exports;
  };
}

onmessage = async ({ data }) => {
  // Assert true Worker isolation before runtime shim boots (no unauthorized window.document!)
  const hadUnauthorizedDom = (typeof globalThis.document !== 'undefined');
  if (IS_DOUYIN) {
    if (hadUnauthorizedDom) {
      console.error('GODOTCSX_DOUYIN_WORKER_ISOLATED=FAIL reason=unexpected_dom_document');
    } else {
      console.log('GODOTCSX_DOUYIN_WORKER_ISOLATED=PASS userData=' + USER_DATA_ROOT);
    }
  }

  globalThis.__GODOTCSX_EXTRA_ARGS__ = Array.isArray(data.extraArgs) ? data.extraArgs : [];
  const keyDownHandlers = new Set();
  const keyUpHandlers = new Set();

  const hostApi = {
    env: { USER_DATA_PATH: USER_DATA_ROOT },
    createCanvas: () => data.canvas,
    getWindowInfo: () => ({
      windowWidth: 640,
      windowHeight: 360,
      pixelRatio: 1,
      platform: 'devtools',
      safeArea: { left: 20, top: 36, right: 620, bottom: 348 },
    }),
    getSystemInfoSync: () => ({
      windowWidth: 640,
      windowHeight: 360,
      pixelRatio: 1,
      platform: 'devtools',
      SDKVersion: IS_DOUYIN ? '3.50.0-tt' : '3.7.0',
      safeArea: { left: 20, top: 36, right: 620, bottom: 348 },
    }),
    getAccountInfoSync: () => ({
      miniProgram: { appId: IS_DOUYIN ? 'tt0000000000000000' : 'touristappid' },
    }),
    requestAnimationFrame: nativeRaf,
    cancelAnimationFrame: nativeCaf,
    getRandomValues({ length, success }) {
      const buf = new Uint8Array(length);
      nativeCrypto.getRandomValues(buf);
      success({ randomValues: buf.buffer });
    },
    loadSubpackage({ name, success, fail }) {
      fetch('/__s3/subpackage/' + encodeURIComponent(name))
        .then(r => { if (!r.ok) throw new Error('Subpackage ' + name + ' HTTP ' + r.status); success(); })
        .catch(fail);
    },
    getFileSystemManager() {
      return {
        mkdirSync(dirPath) {
          wxFsSync('PUT', normalizeHostPath(dirPath));
        },
        writeFileSync(filePath, content) {
          let bytes;
          if (content instanceof ArrayBuffer) bytes = new Uint8Array(content);
          else if (ArrayBuffer.isView(content)) bytes = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
          else bytes = new TextEncoder().encode(String(content));
          const res = wxFsSync('POST', normalizeHostPath(filePath), bytes);
          if (res.status < 200 || res.status >= 300) throw new Error('writeFileSync failed: ' + filePath);
        },
        readFileSync(filePath, encoding) {
          const norm = normalizeHostPath(filePath);
          const res = wxFsSync('GET', norm);
          if (res.status < 200 || res.status >= 300) throw new Error('readFileSync ENOENT: ' + filePath);
          if (encoding === 'utf8') return new TextDecoder().decode(new Uint8Array(res.data));
          return res.data;
        },
        readFile({ filePath, success, fail }) {
          const isUserFile = String(filePath).startsWith('wxfile://usr/') || String(filePath).startsWith('ttfile://user/');
          const url = isUserFile
            ? '/__s3/wxfs?path=' + encodeURIComponent(normalizeHostPath(filePath))
            : '/' + String(filePath).replace(/^\\/+/, '');
          fetch(url)
            .then(r => { if (!r.ok) throw new Error('readFile HTTP ' + r.status + ' for ' + filePath); return r.arrayBuffer(); })
            .then(buf => success({ data: buf }))
            .catch(fail);
        },
        readdirSync(dirPath) {
          const res = wxFsSync('OPTIONS', normalizeHostPath(dirPath));
          if (res.status < 200 || res.status >= 300) throw new Error('readdirSync ENOENT: ' + dirPath);
          return JSON.parse(res.text || '[]');
        },
        unlinkSync(filePath) {
          wxFsSync('DELETE', normalizeHostPath(filePath));
        },
      };
    },
    request({ url, method, header, data: reqData, responseType, success, fail }) {
      fetch(url, { method: method || 'GET', headers: header || {}, body: reqData })
        .then(async r => {
          const headersObj = {};
          r.headers.forEach((v, k) => { headersObj[k] = v; });
          const body = responseType === 'arraybuffer' ? await r.arrayBuffer() : await r.text();
          success({ statusCode: r.status, header: headersObj, data: body });
        })
        .catch(err => fail({ errMsg: err.message || String(err) }));
    },
    login({ success }) {
      setTimeout(() => success && success({
        code: HOST_PLATFORM_ID + '-auth-code-001',
        anonymousCode: HOST_PLATFORM_ID + '-anon-001',
      }), 8);
    },
    createRewardedVideoAd({ adUnitId, simulateAbort }) {
      let closeCb = null;
      let errCb = null;
      return {
        onClose(cb) { closeCb = cb; },
        onError(cb) { errCb = cb; },
        show() {
          return new Promise(resolve => {
            setTimeout(() => {
              resolve();
              if (closeCb) closeCb({ isEnded: !simulateAbort });
            }, 12);
          });
        },
      };
    },
    requestGamePayment({ orderId, success }) {
      setTimeout(() => success && success({ transactionId: HOST_PLATFORM_ID + '-tx-' + (orderId || '001') }), 8);
    },
    requestMidasPayment({ orderId, success }) {
      setTimeout(() => success && success({ transactionId: HOST_PLATFORM_ID + '-tx-' + (orderId || '001') }), 8);
    },
    shareAppMessage({ success }) {
      setTimeout(() => success && success({}), 8);
    },
    setUserCloudStorage({ success }) {
      setTimeout(() => success && success({}), 8);
    },
    vibrateShort({ type, success }) {
      if (success) success({});
      return true;
    },
    onKeyDown(cb) { if (typeof cb === 'function') keyDownHandlers.add(cb); },
    offKeyDown(cb) { keyDownHandlers.delete(cb); },
    onKeyUp(cb) { if (typeof cb === 'function') keyUpHandlers.add(cb); },
    offKeyUp(cb) { keyUpHandlers.delete(cb); },
    onTouchStart() {}, offTouchStart() {},
    onTouchMove() {}, offTouchMove() {},
    onTouchEnd() {}, offTouchEnd() {},
    onTouchCancel() {}, offTouchCancel() {},
    onHide() {}, offHide() {},
    onShow() {}, offShow() {},
    onWindowResize() {}, offWindowResize() {},
    onAudioInterruptionBegin() {}, offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {}, offAudioInterruptionEnd() {},
    showToast() {},
  };

  globalThis[${JSON.stringify(apiGlobalName)}] = hostApi;

  globalThis[${JSON.stringify(wasmGlobalName)}] = {
    Memory: nativeWasm.Memory,
    Table: nativeWasm.Table,
    Global: nativeWasm.Global,
    Instance: nativeWasm.Instance,
    Module: nativeWasm.Module,
    CompileError: nativeWasm.CompileError,
    LinkError: nativeWasm.LinkError,
    RuntimeError: nativeWasm.RuntimeError,
    instantiate(wasmPath, imports) {
      if (wasmPath !== 'subpackage/godot/godot.wasm.br') {
        return Promise.reject(new Error('Unexpected ' + ${JSON.stringify(wasmGlobalName)} + ' path: ' + wasmPath));
      }
      console.log(${JSON.stringify(wasmPassMarker)});
      return fetch('/__s3/wasm')
        .then(r => { if (!r.ok) throw new Error('WASM HTTP ' + r.status); return r.arrayBuffer(); })
        .then(buf => nativeWasm.instantiate(buf, imports));
    }
  };
  delete globalThis.WebAssembly;

  if (IS_DOUYIN) {
    // Emit a real PC tt.onKeyDown / tt.onKeyUp probe shortly after runtime mounts its keyboard bridge!
    setTimeout(() => {
      for (const cb of keyDownHandlers) {
        try { cb({ key: ' ', code: 'Space', keyCode: 32, repeat: false }); } catch {}
      }
      setTimeout(() => {
        for (const cb of keyUpHandlers) {
          try { cb({ key: ' ', code: 'Space', keyCode: 32, repeat: false }); } catch {}
        }
      }, 40);
    }, 350);
  }

  const rootRequire = makeRequire('');
  const entry = rootRequire('./index.js');
  entry.startMiniGame(globalThis, { arguments: globalThis.__GODOTCSX_EXTRA_ARGS__, platformId: HOST_PLATFORM_ID });
};
`;
}

async function startServer(opts) {
  const rootDir = path.resolve(opts.rootDir);
  const wxUserDir = opts.wxUserDir ? path.resolve(opts.wxUserDir) : null;
  if (wxUserDir) fs.mkdirSync(wxUserDir, { recursive: true });
  const hotupdateDir = opts.hotupdateDir ? path.resolve(opts.hotupdateDir) : null;
  const remoteCdnDir = opts.remoteCdnDir ? path.resolve(opts.remoteCdnDir) : null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');

      if (url.pathname === '/__s3/harness.html') {
        const html = buildWorkerHarnessHtml(opts.mode);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (url.pathname === '/__s3/worker.js') {
        const js = buildWorkerHarnessJs(opts.mode);
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(js);
        return;
      }
      if (url.pathname === '/__s3/wasm') {
        const brPath = path.join(rootDir, 'subpackage', 'godot', 'godot.wasm.br');
        const raw = zlib.brotliDecompressSync(fs.readFileSync(brPath));
        res.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': raw.length });
        res.end(raw);
        return;
      }
      if (url.pathname.startsWith('/__s3/subpackage/')) {
        const name = decodeURIComponent(url.pathname.slice('/__s3/subpackage/'.length));
        const subDir = path.join(rootDir, 'subpackage', name);
        if (!fs.existsSync(subDir)) {
          res.writeHead(404);
          res.end('Subpackage not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }
      if (url.pathname === '/__s3/wxfs' && wxUserDir) {
        const rel = url.searchParams.get('path') || '';
        const target = rel ? safeResolve(wxUserDir, rel) : wxUserDir;
        if (req.method === 'PUT') {
          fs.mkdirSync(target, { recursive: true });
          res.writeHead(200);
          res.end('OK');
          return;
        }
        if (req.method === 'OPTIONS') {
          if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
            res.writeHead(404);
            res.end('ENOENT');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(fs.readdirSync(target)));
          return;
        }
        if (req.method === 'GET') {
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            res.writeHead(404);
            res.end('ENOENT');
            return;
          }
          const buf = fs.readFileSync(target);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
          res.end(buf);
          return;
        }
        if (req.method === 'POST') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const buf = Buffer.concat(chunks);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, buf);
          res.writeHead(200);
          res.end('OK');
          return;
        }
        if (req.method === 'DELETE') {
          try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
          res.writeHead(200);
          res.end('OK');
          return;
        }
      }
      if (url.pathname.startsWith('/__hotupdate/') && hotupdateDir) {
        const rel = decodeURIComponent(url.pathname.slice('/__hotupdate/'.length));
        const target = safeResolve(hotupdateDir, rel);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const buf = fs.readFileSync(target);
        const ct = MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': ct, 'Content-Length': buf.length });
        res.end(buf);
        return;
      }
      if (url.pathname.startsWith('/__remote_cdn/') && remoteCdnDir) {
        const rel = decodeURIComponent(url.pathname.slice('/__remote_cdn/'.length));
        const target = safeResolve(remoteCdnDir, rel);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const buf = fs.readFileSync(target);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
        res.end(buf);
        return;
      }

      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const target = safeResolve(rootDir, rel);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const buf = fs.readFileSync(target);
      const ct = MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': buf.length });
      res.end(buf);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err.message || err));
    }
  });

  await new Promise(resolve => server.listen(opts.port || 0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, port };
}

async function getFreePort() {
  const srv = http.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise(r => srv.close(r));
  return port;
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.rootDir || !opts.outputPath) {
    throw new Error('Usage: node run-stage3-web-check.mjs --mode <desktop|minigame-worker> --root <dir> --output <json> [options]');
  }
  const chromeExe = findChromeExe(opts.chromeExe);
  const { server, port } = await startServer(opts);
  const cdpPort = await getFreePort();
  const ephemeralProfile = !opts.userDataDir;
  const profileDir = opts.userDataDir
    ? path.resolve(opts.userDataDir)
    : path.join(os.tmpdir(), `godotcsx-s3-chrome-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const chromeArgs = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  const chromeProc = spawn(chromeExe, chromeArgs, { stdio: 'ignore', windowsHide: true });

  const startedMs = Date.now();
  const events = [];
  const fatalEvents = [];
  const FATAL_RE = /GODOTCSX_\S*=FAIL|STAGE3_002_\S*=FAIL|STAGE3_005_\S*=FAIL|SQUASH3D_\S*=FAIL|Unsupported Mono import|RuntimeError:|WORKER_UNCAUGHT|WORKER_REJECTION/;
  let matchedWait = false;
  let matchedCrash = false;
  let firstFrameMs = null;

  try {
    let browserInfo = null;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) { browserInfo = await r.json(); break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    if (!browserInfo) throw new Error('Chrome CDP failed to start.');

    const targetRes = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
    const page = await targetRes.json();
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled') {
        const vals = (msg.params.args || []).map(a => a.value ?? a.description ?? '');
        const line = vals.map(String).join(' ');
        const entry = { level: msg.params.type, text: line, elapsedMs: Date.now() - startedMs };
        events.push(entry);
        if (firstFrameMs === null && line.includes('GODOTCSX_FIRST_FRAME=PASS')) {
          firstFrameMs = entry.elapsedMs;
        }
        if (opts.crashMarker && line.includes(opts.crashMarker)) {
          matchedCrash = true;
        }
        if (opts.waitMarker && line.includes(opts.waitMarker)) {
          matchedWait = true;
        }
        if (FATAL_RE.test(line) && !(opts.crashMarker && line.includes(opts.crashMarker))) {
          fatalEvents.push(entry);
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const detail = JSON.stringify(msg.params.exceptionDetails || {});
        const entry = { level: 'exception', text: detail, elapsedMs: Date.now() - startedMs };
        events.push(entry);
        fatalEvents.push(entry);
      }
    });

    const cdpCall = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await cdpCall('Runtime.enable');
    await cdpCall('Page.enable');
    await cdpCall('Network.enable');
    await cdpCall('Network.setCacheDisabled', { cacheDisabled: true });

    // Resolve placeholder __ORIGIN__ inside query params or extraArgs
    const origin = `http://127.0.0.1:${port}`;
    const resolvedExtraArgs = opts.extraArgs.map(s => s.replace(/__ORIGIN__/g, origin));
    const isWorkerMode = opts.mode === 'minigame-worker' || opts.mode === 'douyin-worker';
    const navUrl = new URL(isWorkerMode ? `${origin}/__s3/harness.html` : `${origin}/index.html`);
    for (const [k, v] of Object.entries(opts.queryParams)) {
      navUrl.searchParams.set(k, String(v).replace(/__ORIGIN__/g, origin));
    }
    if (isWorkerMode) {
      navUrl.searchParams.set('extra-args', JSON.stringify(resolvedExtraArgs));
    }

    await cdpCall('Page.navigate', { url: navUrl.href });

    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      if (matchedWait || matchedCrash) {
        // Brief grace period so any HotUpdate sync_out flush completes cleanly before closing tab
        await new Promise(r => setTimeout(r, 400));
        break;
      }
      await new Promise(r => setTimeout(r, 150));
    }

    // Gracefully close Chrome via CDP Browser.close so localStorage/LevelDB flushes cleanly to disk!
    try {
      await Promise.race([
        cdpCall('Browser.close'),
        new Promise(r => setTimeout(r, 2000)),
      ]);
    } catch {}
    try { ws.close(); } catch {}
    await new Promise(resolve => {
      if (chromeProc.exitCode !== null) return resolve();
      const t = setTimeout(resolve, 4000);
      chromeProc.once('exit', () => { clearTimeout(t); resolve(); });
    });

    const elapsedMs = Date.now() - startedMs;
    const passed = opts.crashMarker ? matchedCrash : (matchedWait && fatalEvents.length === 0);
    const report = {
      schemaVersion: 1,
      mode: opts.mode,
      url: navUrl.href,
      browser: browserInfo.Browser,
      elapsedMs,
      firstFrameMs,
      waitMarker: opts.waitMarker,
      crashMarker: opts.crashMarker || null,
      matchedWait,
      matchedCrash,
      passed,
      fatalEventCount: fatalEvents.length,
      fatalEvents,
      eventCount: events.length,
      lines: events.map(e => e.text),
    };
    fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    fs.writeFileSync(opts.outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ mode: opts.mode, passed, matchedWait, matchedCrash, fatalEventCount: fatalEvents.length, elapsedMs }, null, 2));
    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    try { chromeProc.kill(); } catch {}
    await new Promise(r => server.close(r));
    if (ephemeralProfile && !opts.keepProfile) {
      for (let i = 0; i < 6; i++) {
        try { fs.rmSync(profileDir, { recursive: true, force: true }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
      }
    }
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
