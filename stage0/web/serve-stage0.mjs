import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const root = path.resolve(option('--root', '.generated-checks/work-orders/stage0-round6'));
const port = Number(option('--port', '8783'));
const miniGameWasmPath = option('--mini-game-wasm-path');
const miniGamePackagePath = option('--mini-game-package-path');
const miniGameGodotRuntimePath = option('--mini-game-godot-runtime-path');
const miniGameMonoRuntimePath = option('--mini-game-mono-runtime-path');
const outputRoot = path.resolve(option('--output-root', root));
const cacheProfile = option('--cache-profile', '');
const cacheControlHeader = option(
  '--cache-control',
  cacheProfile === 'immutable' ? 'public, max-age=3600, immutable' : 'no-store'
);
const enableEtag = process.argv.includes('--enable-etag') || cacheProfile === 'immutable' || cacheControlHeader.toLowerCase() !== 'no-store';
const timingLogPath = option('--timing-log');
const storageFilePath = option('--storage-file');
let requestSeq = 0;

if (timingLogPath) {
  fs.mkdirSync(path.dirname(path.resolve(timingLogPath)), { recursive: true });
}
if (storageFilePath) {
  fs.mkdirSync(path.dirname(path.resolve(storageFilePath)), { recursive: true });
}

function readStorageMap() {
  if (!storageFilePath || !fs.existsSync(storageFilePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(storageFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStorageMap(map) {
  if (!storageFilePath) return;
  const tmp = `${storageFilePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, storageFilePath);
}

function appendTimingLog(entry) {
  if (!timingLogPath) return;
  try {
    fs.appendFileSync(timingLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {}
}

function makeWeakEtag(stat) {
  return `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
}
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.pck', 'application/octet-stream'],
  ['.wav', 'audio/wav'],
]);

function resolveWithinRoot(relativePath, baseRoot = root) {
  const target = path.resolve(baseRoot, relativePath);
  const relative = path.relative(baseRoot, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('The requested path is outside the output root.');
  }
  return target;
}

const server = http.createServer(async (request, response) => {
  const reqSeq = ++requestSeq;
  const reqReceivedAtIso = new Date().toISOString();
  const reqStartHr = process.hrtime.bigint();
  const elapsedMsFrom = startHr => Number((Number(process.hrtime.bigint() - startHr) / 1e6).toFixed(3));
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    response.setHeader('Cache-Control', cacheControlHeader);
    if (request.method === 'GET' && url.pathname === '/godot.runtime.js' && miniGameGodotRuntimePath) {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': fs.statSync(miniGameGodotRuntimePath).size });
      fs.createReadStream(miniGameGodotRuntimePath).pipe(response);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/runtime.js' && miniGameMonoRuntimePath) {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': fs.statSync(miniGameMonoRuntimePath).size });
      fs.createReadStream(miniGameMonoRuntimePath).pipe(response);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/__stage0/mini-game-wasm' && miniGameWasmPath) {
      if (miniGameWasmPath.toLowerCase().endsWith('.br')) {
        const decompressed = zlib.brotliDecompressSync(fs.readFileSync(miniGameWasmPath));
        response.writeHead(200, {
          'Content-Type': 'application/wasm',
          'Content-Length': decompressed.length,
          'X-GodotCSX-Wasm-Source': 'brotli-decompressed',
        });
        response.end(decompressed);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': fs.statSync(miniGameWasmPath).size });
      fs.createReadStream(miniGameWasmPath).pipe(response);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/__stage0/mini-game-pack' && miniGamePackagePath) {
      const requestedPackPath = url.searchParams.get('path');
      if (!['subpackage/assets/godot.pck.bin.txt', 'subpackage/assets/godot.pck', 'wxfile://game/subpackage/assets/godot.pck'].includes(requestedPackPath)) {
        response.writeHead(400);
        response.end('Unexpected PCK path');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(miniGamePackagePath).size });
      fs.createReadStream(miniGamePackagePath).pipe(response);
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/__stage0/mini-game-subpackage/')) {
      const name = decodeURIComponent(url.pathname.split('/').at(-1));
      if (!['godot', 'assets'].includes(name)) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(`Loaded ${name}`);
      return;
    }
    if (url.pathname === '/__stage0/minigame-storage') {
      const key = url.searchParams.get('key') || '';
      if (!key || key.length > 256) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Invalid storage key');
        return;
      }
      if (request.method === 'GET') {
        const map = readStorageMap();
        if (!Object.prototype.hasOwnProperty.call(map, key)) {
          response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('Not found');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(String(map[key]));
        return;
      }
      if (request.method === 'POST') {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            response.writeHead(413);
            response.end('Storage payload too large');
            return;
          }
          chunks.push(chunk);
        }
        const map = readStorageMap();
        map[key] = Buffer.concat(chunks).toString('utf8');
        writeStorageMap(map);
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end('{"ok":true}');
        return;
      }
      if (request.method === 'DELETE') {
        const map = readStorageMap();
        delete map[key];
        writeStorageMap(map);
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end('{"ok":true}');
        return;
      }
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method === 'POST' && url.pathname === '/__stage0/record') {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) throw new Error('The browser record exceeds 16 MiB.');
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const filename = resolveWithinRoot(payload.output, outputRoot);
      if (!filename.endsWith('.json')) throw new Error('Browser records must be JSON files.');
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, `${JSON.stringify(payload.record, null, 2)}\n`);
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ saved: path.relative(outputRoot, filename).split(path.sep).join('/'), savedPath: filename }));
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405);
      response.end();
      return;
    }
    const route = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const smokeSources = ['chrome-host-smoke.html', 'chrome-host-smoke-worker.js'];
    const sourceRoot = path.resolve(scriptDirectory, '..', 'minigame');
    const fileRoot = miniGameWasmPath && smokeSources.includes(route) ? sourceRoot : root;
    const filename = resolveWithinRoot(route, fileRoot);
    const statStartHr = process.hrtime.bigint();
    const stat = fs.statSync(filename);
    const fsStatMs = elapsedMsFrom(statStartHr);
    if (!stat.isFile()) throw new Error('The requested path is not a file.');
    const contentType = types.get(path.extname(filename)) ?? 'application/octet-stream';
    const etag = enableEtag ? makeWeakEtag(stat) : null;
    const ifNoneMatch = request.headers['if-none-match'] || null;
    if (enableEtag && etag && ifNoneMatch && ifNoneMatch === etag) {
      response.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControlHeader,
      });
      appendTimingLog({
        reqSeq,
        receivedAtIso: reqReceivedAtIso,
        method: request.method,
        pathname: url.pathname,
        search: url.search || '',
        status: 304,
        notModified304: true,
        fileSizeBytes: stat.size,
        fileSizeMB: Number((stat.size / 1048576).toFixed(4)),
        bytesSent: 0,
        bytesSentMB: 0,
        contentType,
        contentEncoding: 'identity',
        cacheControl: cacheControlHeader,
        etag,
        ifNoneMatch,
        fsStatMs,
        responseFinishMs: elapsedMsFrom(reqStartHr),
      });
      response.end();
      return;
    }
    const headers = {
      'Content-Type': contentType,
      'Content-Length': stat.size,
    };
    if (etag) headers.ETag = etag;
    response.writeHead(200, headers);
    if (request.method === 'HEAD') {
      appendTimingLog({
        reqSeq,
        receivedAtIso: reqReceivedAtIso,
        method: request.method,
        pathname: url.pathname,
        search: url.search || '',
        status: 200,
        notModified304: false,
        fileSizeBytes: stat.size,
        fileSizeMB: Number((stat.size / 1048576).toFixed(4)),
        bytesSent: 0,
        bytesSentMB: 0,
        contentType,
        contentEncoding: 'identity',
        cacheControl: cacheControlHeader,
        etag,
        ifNoneMatch,
        fsStatMs,
        responseFinishMs: elapsedMsFrom(reqStartHr),
      });
      response.end();
    } else {
      const readStartHr = process.hrtime.bigint();
      let firstChunkMs = null;
      const stream = fs.createReadStream(filename);
      stream.once('data', () => {
        firstChunkMs = elapsedMsFrom(readStartHr);
      });
      response.once('finish', () => {
        appendTimingLog({
          reqSeq,
          receivedAtIso: reqReceivedAtIso,
          method: request.method,
          pathname: url.pathname,
          search: url.search || '',
          status: 200,
          notModified304: false,
          fileSizeBytes: stat.size,
          fileSizeMB: Number((stat.size / 1048576).toFixed(4)),
          bytesSent: stat.size,
          bytesSentMB: Number((stat.size / 1048576).toFixed(4)),
          contentType,
          contentEncoding: 'identity',
          cacheControl: cacheControlHeader,
          etag,
          ifNoneMatch,
          fsStatMs,
          firstChunkMs,
          streamDurationMs: elapsedMsFrom(readStartHr),
          responseFinishMs: elapsedMsFrom(reqStartHr),
        });
      });
      stream.pipe(response);
    }
  } catch (error) {
    const errStatus = error.code === 'ENOENT' ? 404 : 400;
    response.writeHead(errStatus, { 'Content-Type': 'text/plain' });
    response.end(error.message);
    appendTimingLog({
      reqSeq,
      receivedAtIso: reqReceivedAtIso,
      method: request.method,
      pathname: request.url,
      status: errStatus,
      error: error.message,
      responseFinishMs: elapsedMsFrom(reqStartHr),
    });
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Stage 0 server listening at http://127.0.0.1:${port}`);
  console.log(`Output root: ${root}`);
});
