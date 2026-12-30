'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { buildZipBuffer, listZipEntryNames } = require('./zip-builder.cjs');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a valid RGBA PNG icon in pure Node.js (zero external image dependencies).
 * Used as default compliant /logo.png for QuickGame .rpk packages when the project does not supply one.
 */
function generateSolidPng(width = 192, height = 192, rgba = [56, 132, 244, 255]) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      const border = x < 16 || x >= width - 16 || y < 16 || y >= height - 16;
      raw[p] = border ? 24 : rgba[0];
      raw[p + 1] = border ? 48 : rgba[1];
      raw[p + 2] = border ? 96 : rgba[2];
      raw[p + 3] = rgba[3];
    }
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Ensures a debug RSA keypair & certificate metadata exist under <projectDir>/.godotcsx/quickgame-cert/
 * (which is ignored by .gitignore and excluded from .pck exports), or loads user-supplied key/cert files.
 */
function ensureQuickGameSigningMaterial(projectDir, options = {}) {
  const explicitKey = options.privateKeyPath ? path.resolve(String(options.privateKeyPath)) : '';
  const explicitCert = options.certificatePath ? path.resolve(String(options.certificatePath)) : '';

  if (explicitKey && explicitCert) {
    if (!fs.existsSync(explicitKey)) throw new Error(`QuickGame private key not found: ${explicitKey}`);
    if (!fs.existsSync(explicitCert)) throw new Error(`QuickGame certificate not found: ${explicitCert}`);
    return {
      mode: 'custom',
      privateKeyPem: fs.readFileSync(explicitKey, 'utf8'),
      certificatePem: fs.readFileSync(explicitCert, 'utf8'),
      certDir: path.dirname(explicitKey),
    };
  }

  const certDir = path.join(projectDir, '.godotcsx', 'quickgame-cert');
  const keyPath = path.join(certDir, 'debug-private.pem');
  const certPath = path.join(certDir, 'debug-public.pem');

  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    fs.mkdirSync(certDir, { recursive: true });
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    fs.writeFileSync(keyPath, privateKey, 'utf8');
    fs.writeFileSync(certPath, publicKey, 'utf8');
  }

  return {
    mode: 'auto-debug',
    privateKeyPem: fs.readFileSync(keyPath, 'utf8'),
    certificatePem: fs.readFileSync(certPath, 'utf8'),
    certDir,
  };
}

function collectPackageFiles(stageDir) {
  const entries = [];
  function walk(dir, relPrefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === 'META-INF') continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (lower.endsWith('.rpk') || lower.endsWith('.pem') || lower.endsWith('.key')) continue;
        entries.push({ name: rel, data: fs.readFileSync(full) });
      }
    }
  }
  walk(stageDir, '');
  return entries;
}

/**
 * Builds a signed QuickGame .rpk archive (ZIP container with manifest.json, logo.png,
 * game payload/subpackages, and META-INF/{MANIFEST.MF,CERT.SF,CERT.RSA,CERT.PUB.PEM}).
 */
function buildSignedRpkPackage(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.projectDir || ''));
  const stageDir = path.resolve(String(options.stageDir || ''));
  const platformId = String(options.platformId || 'oppo').trim().toLowerCase();
  const packageName = String(options.packageName || `com.godotcsx.${platformId}.demo`).trim();
  const outRpkPath = path.resolve(String(options.outRpkPath || path.join(stageDir, `${packageName}.rpk`)));

  if (!fs.existsSync(path.join(stageDir, 'manifest.json'))) {
    throw new Error(`QuickGame stageDir missing manifest.json: ${stageDir}`);
  }

  // Ensure compliant /logo.png exists
  const logoPath = path.join(stageDir, 'logo.png');
  if (!fs.existsSync(logoPath)) {
    fs.writeFileSync(logoPath, generateSolidPng(192, 192));
  }

  const signing = ensureQuickGameSigningMaterial(projectDir, {
    privateKeyPath: options.privateKeyPath,
    certificatePath: options.certificatePath,
  });

  const payloadEntries = collectPackageFiles(stageDir);

  // Build JAR/RPK-compatible META-INF/MANIFEST.MF + META-INF/CERT.SF + RSA-SHA256 signature block
  const mfLines = [
    'Manifest-Version: 1.0',
    'Created-By: GodotCSX Commercial v1.1 RPK Builder',
    `X-GodotCSX-Platform: ${platformId}`,
    `X-GodotCSX-Package: ${packageName}`,
    '',
  ];
  for (const e of payloadEntries) {
    const digestB64 = crypto.createHash('sha256').update(e.data).digest('base64');
    mfLines.push(`Name: ${e.name}`);
    mfLines.push(`SHA-256-Digest: ${digestB64}`);
    mfLines.push('');
  }
  const manifestMfBuf = Buffer.from(mfLines.join('\r\n'), 'utf8');

  const mfDigestB64 = crypto.createHash('sha256').update(manifestMfBuf).digest('base64');
  const sfLines = [
    'Signature-Version: 1.0',
    'Created-By: GodotCSX Commercial v1.1 RPK Builder',
    `SHA-256-Digest-Manifest: ${mfDigestB64}`,
    '',
  ];
  const certSfBuf = Buffer.from(sfLines.join('\r\n'), 'utf8');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(certSfBuf);
  signer.end();
  const signatureBuf = signer.sign(signing.privateKeyPem);

  const metaInfEntries = [
    { name: 'META-INF/MANIFEST.MF', data: manifestMfBuf },
    { name: 'META-INF/CERT.SF', data: certSfBuf },
    { name: 'META-INF/CERT.RSA', data: signatureBuf },
    { name: 'META-INF/CERT.PUB', data: Buffer.from(signing.certificatePem, 'utf8') },
  ];

  const allEntries = [...payloadEntries, ...metaInfEntries];
  const rpkBuf = buildZipBuffer(allEntries);
  fs.mkdirSync(path.dirname(outRpkPath), { recursive: true });
  fs.writeFileSync(outRpkPath, rpkBuf);

  return {
    rpkPath: outRpkPath,
    packageName,
    platformId,
    signingMode: signing.mode,
    entryCount: allEntries.length,
    rpkSizeMB: toMB(rpkBuf.length),
    rpkSha256: crypto.createHash('sha256').update(rpkBuf).digest('hex'),
    hasManifestJson: payloadEntries.some(e => e.name === 'manifest.json'),
    hasLogoPng: payloadEntries.some(e => e.name === 'logo.png'),
    hasMetaInfSignature: true,
    elapsedMs: Date.now() - tStart,
  };
}

function inspectRpkArchive(rpkPath) {
  const buf = fs.readFileSync(rpkPath);
  const names = listZipEntryNames(buf);
  const nameSet = new Set(names);
  const hasManifestJson = nameSet.has('manifest.json');
  const hasLogoPng = nameSet.has('logo.png');
  const hasMetaInfManifest = nameSet.has('META-INF/MANIFEST.MF');
  const hasMetaInfSf = nameSet.has('META-INF/CERT.SF');
  const hasMetaInfSig = nameSet.has('META-INF/CERT.RSA');
  const leakedSecrets = names.filter(n => /\.(pem|key|keystore|jks|pdb)$/i.test(n) && !n.startsWith('META-INF/'));
  return {
    rpkPath,
    rpkSizeMB: toMB(buf.length),
    entryCount: names.length,
    hasManifestJson,
    hasLogoPng,
    hasMetaInfSignature: hasMetaInfManifest && hasMetaInfSf && hasMetaInfSig,
    leakedSecrets,
    passed: hasManifestJson && hasLogoPng && hasMetaInfManifest && hasMetaInfSf && hasMetaInfSig && leakedSecrets.length === 0,
  };
}

module.exports = {
  generateSolidPng,
  ensureQuickGameSigningMaterial,
  buildSignedRpkPackage,
  inspectRpkArchive,
};
