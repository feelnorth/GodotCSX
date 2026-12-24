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
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    response.setHeader('Cache-Control', 'no-store');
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
    const stat = fs.statSync(filename);
    if (!stat.isFile()) throw new Error('The requested path is not a file.');
    response.writeHead(200, {
      'Content-Type': types.get(path.extname(filename)) ?? 'application/octet-stream',
      'Content-Length': stat.size,
    });
    if (request.method === 'HEAD') response.end();
    else fs.createReadStream(filename).pipe(response);
  } catch (error) {
    response.writeHead(error.code === 'ENOENT' ? 404 : 400, { 'Content-Type': 'text/plain' });
    response.end(error.message);
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Stage 0 server listening at http://127.0.0.1:${port}`);
  console.log(`Output root: ${root}`);
});
