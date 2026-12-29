'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

function createLoopbackDataPatchServer({
  patchDir,
  host = '127.0.0.1',
  port = 0,
  delayMs = 0,
  tamperSignature = false,
  tamperPackByte = false,
  abortPackAfterBytes = null,
} = {}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Loopback data patch server MUST bind to 127.0.0.1 or localhost, got '${host}'`);
  }
  const resolvedDir = path.resolve(patchDir);
  const manifestPath = path.join(resolvedDir, 'patch-manifest.json');
  const packPath = path.join(resolvedDir, 'patch.pck');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(packPath)) {
    throw new Error(`Patch directory missing patch-manifest.json or patch.pck: ${resolvedDir}`);
  }

  const requestLog = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    requestLog.push({ method: req.method, pathname, at: new Date().toISOString() });

    const respond = () => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (pathname === '/patch-manifest.json') {
        const raw = fs.readFileSync(manifestPath, 'utf8');
        let body = raw;
        if (tamperSignature) {
          const parsed = JSON.parse(raw);
          const sigBuf = Buffer.from(parsed.signature, 'base64');
          sigBuf[0] ^= 0xff;
          parsed.signature = sigBuf.toString('base64');
          body = `${JSON.stringify(parsed, null, 2)}\n`;
        }
        const buf = Buffer.from(body, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
        res.end(buf);
        return;
      }
      if (pathname === '/patch.pck') {
        const rawBuf = Buffer.from(fs.readFileSync(packPath));
        if (tamperPackByte && rawBuf.length > 0) {
          rawBuf[rawBuf.length - 1] ^= 0x01;
        }
        if (Number.isInteger(abortPackAfterBytes) && abortPackAfterBytes > 0 && abortPackAfterBytes < rawBuf.length) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': rawBuf.length });
          res.write(rawBuf.subarray(0, abortPackAfterBytes));
          setTimeout(() => { try { req.socket.destroy(); } catch {} }, 15);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': rawBuf.length });
        res.end(rawBuf);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    };

    if (delayMs > 0) {
      const timer = setTimeout(respond, delayMs);
      req.on('close', () => clearTimeout(timer));
    } else {
      respond();
    }
  });

  return {
    server,
    requestLog,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const baseUrl = `http://${host}:${actualPort}`;
          resolve({
            host,
            port: actualPort,
            baseUrl,
            manifestUrl: `${baseUrl}/patch-manifest.json`,
            packUrl: `${baseUrl}/patch.pck`,
          });
        });
      });
    },
    stop() {
      return new Promise(resolve => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    patchDir: null,
    port: 0,
    delayMs: 0,
    tamperSignature: false,
    tamperPackByte: false,
    readyFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--patch-dir') opts.patchDir = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--delay-ms') opts.delayMs = Number(argv[++i]);
    else if (a === '--tamper-signature') opts.tamperSignature = true;
    else if (a === '--tamper-pack-byte') opts.tamperPackByte = true;
    else if (a === '--ready-file') opts.readyFile = argv[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.patchDir) {
    console.error('Usage: node stage0/minigame/serve-data-patch-loopback.cjs --patch-dir <dir> [--port 0] [--delay-ms 0] [--tamper-signature] [--tamper-pack-byte] [--ready-file <json>]');
    process.exit(1);
  }
  const handle = createLoopbackDataPatchServer(opts);
  handle.start().then(info => {
    if (opts.readyFile) {
      fs.mkdirSync(path.dirname(path.resolve(opts.readyFile)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.readyFile), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(info));
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createLoopbackDataPatchServer };
