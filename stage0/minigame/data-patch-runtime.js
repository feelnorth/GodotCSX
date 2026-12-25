'use strict';

// Pure-JS signed data hot-patch verification & atomic local cache manager for WeChat MiniGame / Chrome Worker / Node.
// Uses pinned vendored tweetnacl@1.0.3 (Ed25519) + fast-sha256@1.3.0 (SHA-256); zero runtime network fetches or Node crypto.

const BYTES_PER_MB = 1048576;
const SIGNING_DOMAIN_PREFIX = 'GODOTCSX-DATA-PATCH-V1\n';
const PCK_MAGIC = 0x43504447; // 'GDPC' LE
const PCK_VERSION = 3;

const FORBIDDEN_PATH_PREFIXES = [
  'managed/',
  'hot-reload/',
  'code/',
  'subpackage/',
  '.godot/',
  'addons/',
];

const FORBIDDEN_EXACT_PATHS = new Set([
  'project.godot',
  'game.js',
  'game.json',
  'index.js',
  'project.config.json',
  'project.private.config.json',
  'package-manifest.json',
  'main.gd',
  'main.tscn',
]);

const FORBIDDEN_CODE_EXTENSIONS = new Set([
  '.dll', '.exe', '.wasm', '.br',
  '.js', '.mjs', '.cjs', '.ts',
  '.cs', '.gd', '.gdc', '.gde',
  '.so', '.dylib', '.sh', '.bat', '.cmd', '.ps1', '.py',
  '.pck', '.zip',
]);

const ALLOWED_DATA_EXTENSIONS = new Set([
  '.json', '.tscn', '.tres', '.cfg', '.txt', '.csv',
  '.wav', '.ogg', '.mp3',
  '.png', '.webp', '.jpg', '.jpeg', '.svg',
  '.res', '.scn', '.bin', '.dat', '.import',
]);

const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_MANIFEST_KEYS = new Set([
  'formatVersion',
  'patchVersion',
  'baseRuntimePayloadFingerprint',
  'generatedAt',
  'files',
  'pack',
  'signatureAlgorithm',
  'publicKeyId',
  'signature',
]);
const ALLOWED_PACK_KEYS = new Set(['path', 'sha256', 'rawBytes', 'rawMB']);
const ALLOWED_FILE_ENTRY_KEYS = new Set(['path', 'sha256', 'rawBytes', 'rawMB']);

let _cachedNacl = null;
let _cachedNaclLoadPath = null;
let _cachedSha256 = null;

function loadNacl() {
  if (_cachedNacl) return _cachedNacl;
  if (typeof globalThis !== 'undefined' && globalThis.__GODOTCSX_VENDOR_NACL__) {
    _cachedNacl = globalThis.__GODOTCSX_VENDOR_NACL__;
    _cachedNaclLoadPath = 'global-vendor';
    return _cachedNacl;
  }
  if (typeof require === 'function') {
    // tweetnacl's IIFE inspects `self.crypto.getRandomValues` and otherwise calls `require("crypto")`,
    // which can throw on real WeChat devices when `self` or `self.crypto` is absent.
    // Data hot-patch verification only uses deterministic Ed25519 verify (`sign.detached.verify`), so
    // temporarily install a fail-closed verify-only `self.crypto.getRandomValues` stub ONLY during
    // module load when no CSPRNG is already present, then restore the exact prior global state and
    // lock tweetnacl's PRNG to fail closed so randomBytes can never fall back to weak entropy.
    const root = typeof globalThis !== 'undefined' ? globalThis : null;
    const hasRealSelfCrypto = Boolean(
      typeof self !== 'undefined'
      && self
      && ((self.crypto && typeof self.crypto.getRandomValues === 'function')
        || (self.msCrypto && typeof self.msCrypto.getRandomValues === 'function'))
    );
    const verifyOnlyPrng = function () {
      throw new Error('CSPRNG unavailable: tweetnacl loaded in verify-only Ed25519 mode');
    };
    let installedSelf = false;
    let prevSelfDesc = null;
    let installedCrypto = false;
    let prevCryptoDesc = null;
    let targetSelf = null;
    let loadPath = hasRealSelfCrypto ? 'existing-self-crypto' : 'fallback-direct';
    try {
      if (!hasRealSelfCrypto && root) {
        prevSelfDesc = Object.getOwnPropertyDescriptor(root, 'self') || null;
        if (typeof root.self === 'undefined' || !root.self || typeof root.self !== 'object') {
          try {
            Object.defineProperty(root, 'self', {
              configurable: true,
              writable: true,
              enumerable: false,
              value: { crypto: { getRandomValues: verifyOnlyPrng } },
            });
            installedSelf = true;
            loadPath = 'verify-only-stub-no-self';
          } catch {}
        } else {
          targetSelf = root.self;
          prevCryptoDesc = Object.getOwnPropertyDescriptor(targetSelf, 'crypto') || null;
          try {
            Object.defineProperty(targetSelf, 'crypto', {
              configurable: true,
              writable: true,
              enumerable: false,
              value: { getRandomValues: verifyOnlyPrng },
            });
            installedCrypto = true;
            loadPath = 'verify-only-stub-self-without-crypto';
          } catch {}
        }
      }
      const mod = require('./vendor/tweetnacl-1.0.3.nacl-fast.min.js');
      if (!hasRealSelfCrypto && mod && typeof mod.setPRNG === 'function') {
        mod.setPRNG(verifyOnlyPrng);
      }
      _cachedNacl = mod;
      _cachedNaclLoadPath = loadPath;
      return _cachedNacl;
    } finally {
      if (installedCrypto && targetSelf) {
        try {
          if (prevCryptoDesc) Object.defineProperty(targetSelf, 'crypto', prevCryptoDesc);
          else delete targetSelf.crypto;
        } catch {}
      }
      if (installedSelf && root) {
        try {
          if (prevSelfDesc) Object.defineProperty(root, 'self', prevSelfDesc);
          else delete root.self;
        } catch {}
      }
    }
  }
  throw new Error('Ed25519 implementation (tweetnacl) is unavailable in this environment');
}

function loadFastSha256() {
  if (_cachedSha256) return _cachedSha256;
  if (typeof globalThis !== 'undefined' && globalThis.__GODOTCSX_VENDOR_SHA256__) {
    _cachedSha256 = globalThis.__GODOTCSX_VENDOR_SHA256__;
    return _cachedSha256;
  }
  if (typeof require === 'function') {
    _cachedSha256 = require('./vendor/fast-sha256-1.3.0.min.js');
    return _cachedSha256;
  }
  throw new Error('SHA-256 implementation (fast-sha256) is unavailable in this environment');
}

function toMB(bytes) {
  return Number((bytes / BYTES_PER_MB).toFixed(3));
}

function toUint8Array(input) {
  if (input instanceof Uint8Array && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(input))) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new Error('Expected Uint8Array or ArrayBuffer');
}

function utf8Encode(str) {
  const s = String(str);
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(s);
  }
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  const u8 = toUint8Array(bytes);
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: false }).decode(u8);
  }
  let out = '';
  for (let i = 0; i < u8.length;) {
    const b0 = u8[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < u8.length) {
      const b1 = u8[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < u8.length) {
      const b1 = u8[i++];
      const b2 = u8[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < u8.length) {
      const b1 = u8[i++];
      const b2 = u8[i++];
      const b3 = u8[i++];
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string') throw new Error('Expected base64 string');
  const clean = b64.replace(/\s+/g, '');
  if (!clean.length || clean.length % 4 !== 0) {
    throw new Error('Invalid base64 length');
  }
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const byteLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(byteLen);
  let pos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
    const v2 = c2 === 61 ? 0 : (c2 < 128 ? B64_LOOKUP[c2] : -1);
    const v3 = c3 === 61 ? 0 : (c3 < 128 ? B64_LOOKUP[c3] : -1);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error('Invalid base64 character');
    }
    if ((c2 === 61 && c3 !== 61) || ((c2 === 61 || c3 === 61) && i + 4 < clean.length)) {
      throw new Error('Invalid base64 padding');
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[pos++] = (triple >> 16) & 0xff;
    if (pos < byteLen) out[pos++] = (triple >> 8) & 0xff;
    if (pos < byteLen) out[pos++] = triple & 0xff;
  }
  return out;
}

function bytesToBase64(bytes) {
  const u8 = toUint8Array(bytes);
  let out = '';
  for (let i = 0; i < u8.length; i += 3) {
    const b0 = u8[i];
    const has1 = i + 1 < u8.length;
    const has2 = i + 2 < u8.length;
    const b1 = has1 ? u8[i + 1] : 0;
    const b2 = has2 ? u8[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >> 18) & 63];
    out += B64_ALPHABET[(triple >> 12) & 63];
    out += has1 ? B64_ALPHABET[(triple >> 6) & 63] : '=';
    out += has2 ? B64_ALPHABET[triple & 63] : '=';
  }
  return out;
}

function bytesToHex(bytes) {
  const u8 = toUint8Array(bytes);
  let hex = '';
  for (let i = 0; i < u8.length; i++) {
    hex += u8[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function sha256Bytes(bytes) {
  const mod = loadFastSha256();
  const u8 = toUint8Array(bytes);
  // Copy into a plain Uint8Array if needed for strict typed-array checks.
  const input = (u8.constructor === Uint8Array) ? u8 : new Uint8Array(u8);
  return mod.hash(input);
}

function sha256Hex(bytes) {
  return bytesToHex(sha256Bytes(bytes));
}

function verifyEd25519Detached(messageBytes, signatureBytes, publicKeyBytes) {
  const nacl = loadNacl();
  const msg = new Uint8Array(toUint8Array(messageBytes));
  const sig = new Uint8Array(toUint8Array(signatureBytes));
  const pub = new Uint8Array(toUint8Array(publicKeyBytes));
  if (sig.length !== 64 || pub.length !== 32) return false;
  return Boolean(nacl.sign.detached.verify(msg, sig, pub));
}

function computePublicKeyId(publicKeyBytes) {
  const pub = toUint8Array(publicKeyBytes);
  if (pub.length !== 32) throw new Error('Ed25519 public key must be exactly 32 bytes');
  return sha256Hex(pub).slice(0, 16);
}

function validateStrictSchemaObject(obj, allowedKeys, contextName) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, reason: 'malformed_manifest', detail: `${contextName} must be a plain JSON object` };
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: 'manifest_forbidden_key', detail: `${contextName} has unexpected prototype` };
  }
  const ownKeys = Object.getOwnPropertyNames(obj);
  for (let i = 0; i < ownKeys.length; i++) {
    const key = ownKeys[i];
    if (FORBIDDEN_META_KEYS.has(key)) {
      return { ok: false, reason: 'manifest_forbidden_key', detail: `Forbidden key '${key}' in ${contextName}` };
    }
    if (!allowedKeys.has(key)) {
      return { ok: false, reason: 'manifest_unknown_field', detail: `Unknown field '${key}' in ${contextName}` };
    }
  }
  return { ok: true };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.getOwnPropertyNames(value).sort();
  for (let i = 0; i < keys.length; i++) {
    if (FORBIDDEN_META_KEYS.has(keys[i])) {
      throw new Error(`Forbidden key '${keys[i]}' cannot be canonicalized`);
    }
  }
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function buildCanonicalManifestSigningPayload(manifest) {
  const schemaCheck = validateStrictSchemaObject(manifest, ALLOWED_MANIFEST_KEYS, 'manifest');
  if (!schemaCheck.ok) {
    throw new Error(schemaCheck.detail);
  }
  const withoutSig = Object.create(null);
  const ownKeys = Object.getOwnPropertyNames(manifest);
  for (let i = 0; i < ownKeys.length; i++) {
    const key = ownKeys[i];
    if (key === 'signature') continue;
    withoutSig[key] = manifest[key];
  }
  return utf8Encode(SIGNING_DOMAIN_PREFIX + stableStringify(withoutSig));
}

function validatePatchFilePath(relPath, contentBytes = null) {
  if (typeof relPath !== 'string' || !relPath.length) {
    return { ok: false, reason: 'invalid_path', detail: 'Empty file path' };
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    return { ok: false, reason: 'path_traversal', detail: `Control character in path: ${relPath}` };
  }
  if (relPath.includes('\\') || relPath.startsWith('/') || relPath.endsWith('/') || relPath.includes('//') || relPath.includes(':')) {
    return { ok: false, reason: 'path_traversal', detail: `Unsafe path syntax: ${relPath}` };
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, reason: 'path_traversal', detail: `Path traversal segment in: ${relPath}` };
    }
  }
  const lower = relPath.toLowerCase();
  if (FORBIDDEN_EXACT_PATHS.has(lower)) {
    return { ok: false, reason: 'code_file_rejected', detail: `Protected base entry cannot be patched: ${relPath}` };
  }
  for (const prefix of FORBIDDEN_PATH_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return { ok: false, reason: 'code_file_rejected', detail: `Protected prefix '${prefix}' cannot be patched: ${relPath}` };
    }
  }
  const lastDot = lower.lastIndexOf('.');
  const ext = lastDot >= 0 ? lower.slice(lastDot) : '';
  if (FORBIDDEN_CODE_EXTENSIONS.has(ext)) {
    return { ok: false, reason: 'code_file_rejected', detail: `Executable/code extension '${ext}' is forbidden in data patch: ${relPath}` };
  }
  if (!ALLOWED_DATA_EXTENSIONS.has(ext)) {
    return { ok: false, reason: 'code_file_rejected', detail: `Extension '${ext || '(none)'}' is not in the data-only allowlist: ${relPath}` };
  }
  if (contentBytes && (ext === '.tscn' || ext === '.tres')) {
    const text = utf8Decode(contentBytes);
    if (/type\s*=\s*"GDScript"/i.test(text) || /\bscript\/source\s*=/i.test(text)) {
      return { ok: false, reason: 'code_file_rejected', detail: `Inline GDScript source is forbidden in data patch scene/resource: ${relPath}` };
    }
    if (/\[ext_resource[^\n]*\.(?:cs|gd|gdc|dll|js|wasm)"/i.test(text)) {
      return { ok: false, reason: 'code_file_rejected', detail: `Raw script/code ext_resource is forbidden in data patch scene/resource: ${relPath}` };
    }
  }
  return { ok: true, ext };
}

function readUInt32LE(u8, offset) {
  return (
    (u8[offset]) |
    (u8[offset + 1] << 8) |
    (u8[offset + 2] << 16) |
    ((u8[offset + 3] << 24) >>> 0)
  ) >>> 0;
}

function readUInt64LESafe(u8, offset) {
  const lo = readUInt32LE(u8, offset);
  const hi = readUInt32LE(u8, offset + 4);
  if (hi > 0x1fffff) {
    throw new Error('64-bit integer exceeds Number.MAX_SAFE_INTEGER in PCK header');
  }
  return hi * 4294967296 + lo;
}

function unpackPckV3Bytes(rawBytes) {
  const u8 = toUint8Array(rawBytes);
  if (u8.length < 40) throw new Error('PCK buffer is smaller than v3 header');
  const magic = readUInt32LE(u8, 0);
  if (magic !== PCK_MAGIC) throw new Error('Invalid PCK magic');
  const version = readUInt32LE(u8, 4);
  if (version !== PCK_VERSION) throw new Error(`Unsupported PCK format version: ${version}`);
  const headerFlags = readUInt32LE(u8, 20);
  if ((headerFlags & 1) !== 0) throw new Error('Encrypted PCK directory is not supported for data patches');
  const base = readUInt64LESafe(u8, 24);
  let offset = readUInt64LESafe(u8, 32);
  if (offset < 40 || offset + 4 > u8.length) throw new Error('PCK directory offset out of bounds');
  const count = readUInt32LE(u8, offset);
  offset += 4;
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (offset + 4 > u8.length) throw new Error('Truncated PCK entry path length');
    const nameLen = readUInt32LE(u8, offset);
    offset += 4;
    if (offset + nameLen + 36 > u8.length) throw new Error('Truncated PCK directory entry');
    const rawName = utf8Decode(u8.subarray(offset, offset + nameLen)).replace(/\x00+$/, '');
    offset += nameLen;
    const relStart = readUInt64LESafe(u8, offset);
    const size = readUInt64LESafe(u8, offset + 8);
    const entryFlags = readUInt32LE(u8, offset + 32);
    offset += 36;
    if (entryFlags !== 0) throw new Error(`Unsupported PCK entry flags (${entryFlags}) for ${rawName}`);
    const start = base + relStart;
    if (start < base || start + size > u8.length) throw new Error(`PCK entry ${rawName} exceeds file bounds`);
    if (files.has(rawName)) throw new Error(`Duplicate PCK entry: ${rawName}`);
    files.set(rawName, u8.subarray(start, start + size));
  }
  return files;
}

function nowMonotonicMs(platform) {
  if (platform && platform.performance && typeof platform.performance.now === 'function') {
    return platform.performance.now();
  }
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function verifyManifestMetadataAndSignature({
  manifest,
  expectedBaseRuntimePayloadFingerprint,
  publicKeyBytes,
  minAcceptedVersion = 0,
  embeddedMinPatchVersion = 0,
  requireStrictlyGreaterVersion = false,
  platform = null,
}) {
  const t0 = nowMonotonicMs(platform);
  const done = result => ({
    ...result,
    verifyMs: Number(Math.max(0, nowMonotonicMs(platform) - t0).toFixed(3)),
  });

  const topSchema = validateStrictSchemaObject(manifest, ALLOWED_MANIFEST_KEYS, 'manifest');
  if (!topSchema.ok) return done(topSchema);
  if (manifest.formatVersion !== 1) {
    return done({ ok: false, reason: 'unsupported_format_version', detail: `Unsupported formatVersion: ${manifest.formatVersion}` });
  }
  if (!Number.isInteger(manifest.patchVersion) || manifest.patchVersion < 1) {
    return done({ ok: false, reason: 'invalid_patch_version', detail: `Invalid patchVersion: ${manifest.patchVersion}` });
  }
  if (manifest.signatureAlgorithm !== 'Ed25519') {
    return done({ ok: false, reason: 'unsupported_signature_algorithm', detail: `Expected Ed25519, got ${manifest.signatureAlgorithm}` });
  }
  if (typeof manifest.generatedAt !== 'string' || Number.isNaN(Date.parse(manifest.generatedAt))) {
    return done({ ok: false, reason: 'invalid_generated_at', detail: 'Manifest missing valid ISO-8601 generatedAt' });
  }
  if (typeof manifest.baseRuntimePayloadFingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(manifest.baseRuntimePayloadFingerprint)) {
    return done({ ok: false, reason: 'invalid_base_fingerprint', detail: 'Manifest missing 64-hex baseRuntimePayloadFingerprint' });
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    return done({ ok: false, reason: 'empty_file_list', detail: 'Manifest files array must be non-empty' });
  }
  const packSchema = validateStrictSchemaObject(manifest.pack, ALLOWED_PACK_KEYS, 'manifest.pack');
  if (!packSchema.ok) return done(packSchema);
  if (manifest.pack.path !== 'patch.pck') {
    return done({ ok: false, reason: 'malformed_pack_descriptor', detail: 'Manifest missing patch.pck descriptor' });
  }
  if (typeof manifest.pack.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(manifest.pack.sha256) || !Number.isInteger(manifest.pack.rawBytes) || manifest.pack.rawBytes <= 0) {
    return done({ ok: false, reason: 'malformed_pack_descriptor', detail: 'Invalid patch.pck sha256 or rawBytes' });
  }
  if (manifest.pack.rawMB !== undefined && (typeof manifest.pack.rawMB !== 'number' || !Number.isFinite(manifest.pack.rawMB) || manifest.pack.rawMB < 0)) {
    return done({ ok: false, reason: 'malformed_pack_descriptor', detail: 'Invalid patch.pck rawMB' });
  }
  for (let i = 0; i < manifest.files.length; i++) {
    const fileSchema = validateStrictSchemaObject(manifest.files[i], ALLOWED_FILE_ENTRY_KEYS, `manifest.files[${i}]`);
    if (!fileSchema.ok) return done(fileSchema);
    if (manifest.files[i].rawMB !== undefined && (typeof manifest.files[i].rawMB !== 'number' || !Number.isFinite(manifest.files[i].rawMB) || manifest.files[i].rawMB < 0)) {
      return done({ ok: false, reason: 'malformed_file_entry', detail: `Invalid rawMB for files[${i}]` });
    }
  }

  let pubBytes;
  try {
    pubBytes = typeof publicKeyBytes === 'string' ? base64ToBytes(publicKeyBytes) : toUint8Array(publicKeyBytes);
  } catch (err) {
    return done({ ok: false, reason: 'invalid_public_key', detail: err.message });
  }
  if (pubBytes.length !== 32) {
    return done({ ok: false, reason: 'invalid_public_key', detail: `Expected 32-byte Ed25519 public key, got ${pubBytes.length}` });
  }

  let sigBytes;
  try {
    sigBytes = base64ToBytes(manifest.signature);
  } catch (err) {
    return done({ ok: false, reason: 'invalid_signature', detail: `Malformed base64 signature: ${err.message}` });
  }
  if (sigBytes.length !== 64) {
    return done({ ok: false, reason: 'invalid_signature', detail: `Expected 64-byte Ed25519 signature, got ${sigBytes.length}` });
  }

  const canonicalPayload = buildCanonicalManifestSigningPayload(manifest);
  const sigValid = verifyEd25519Detached(canonicalPayload, sigBytes, pubBytes);
  if (!sigValid) {
    return done({ ok: false, reason: 'invalid_signature', detail: 'Ed25519 signature verification failed (wrong key, wrong signature, or tampered manifest)' });
  }

  if (manifest.publicKeyId && manifest.publicKeyId !== computePublicKeyId(pubBytes)) {
    return done({ ok: false, reason: 'public_key_id_mismatch', detail: `Manifest publicKeyId '${manifest.publicKeyId}' disagrees with embedded public key` });
  }

  if (typeof expectedBaseRuntimePayloadFingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedBaseRuntimePayloadFingerprint)) {
    return done({ ok: false, reason: 'missing_base_identity', detail: 'Base package runtimePayloadFingerprint is unavailable' });
  }
  if (manifest.baseRuntimePayloadFingerprint.toLowerCase() !== expectedBaseRuntimePayloadFingerprint.toLowerCase()) {
    return done({
      ok: false,
      reason: 'base_fingerprint_mismatch',
      detail: `Patch targets base ${manifest.baseRuntimePayloadFingerprint.slice(0, 12)}..., current base is ${expectedBaseRuntimePayloadFingerprint.slice(0, 12)}...`,
    });
  }

  const embeddedFloor = Number.isInteger(embeddedMinPatchVersion) && embeddedMinPatchVersion > 0
    ? embeddedMinPatchVersion
    : 0;
  if (embeddedFloor > 0 && manifest.patchVersion < embeddedFloor) {
    return done({
      ok: false,
      reason: 'version_downgrade',
      detail: `Patch version ${manifest.patchVersion} is below base-package embedded minimum version ${embeddedFloor}`,
    });
  }

  if (requireStrictlyGreaterVersion) {
    if (manifest.patchVersion < minAcceptedVersion) {
      return done({
        ok: false,
        reason: 'version_downgrade',
        detail: `Incoming patchVersion ${manifest.patchVersion} is lower than current version ${minAcceptedVersion}`,
      });
    }
    if (manifest.patchVersion === minAcceptedVersion) {
      return done({
        ok: false,
        reason: 'version_replay',
        detail: `Incoming patchVersion ${manifest.patchVersion} is a replay of already applied version ${minAcceptedVersion}`,
      });
    }
  } else if (manifest.patchVersion < minAcceptedVersion) {
    return done({
      ok: false,
      reason: 'version_downgrade',
      detail: `Stored patchVersion ${manifest.patchVersion} is below monotonic floor ${minAcceptedVersion}`,
    });
  }

  const seenPaths = new Set();
  for (let i = 0; i < manifest.files.length; i++) {
    const f = manifest.files[i];
    if (!f || typeof f !== 'object') {
      return done({ ok: false, reason: 'malformed_file_entry', detail: `files[${i}] is not an object` });
    }
    const pathCheck = validatePatchFilePath(f.path, null);
    if (!pathCheck.ok) return done(pathCheck);
    if (seenPaths.has(f.path)) {
      return done({ ok: false, reason: 'duplicate_file_entry', detail: `Duplicate file path in manifest: ${f.path}` });
    }
    seenPaths.add(f.path);
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(f.sha256)) {
      return done({ ok: false, reason: 'malformed_file_entry', detail: `Invalid sha256 for ${f.path}` });
    }
    if (!Number.isInteger(f.rawBytes) || f.rawBytes < 0) {
      return done({ ok: false, reason: 'malformed_file_entry', detail: `Invalid rawBytes for ${f.path}` });
    }
  }

  return done({
    ok: true,
    patchVersion: manifest.patchVersion,
    fileCount: manifest.files.length,
    packRawBytes: manifest.pack.rawBytes,
    packMB: toMB(manifest.pack.rawBytes),
  });
}

function verifyDataPatchBundle({
  manifest,
  packBytes,
  expectedBaseRuntimePayloadFingerprint,
  publicKeyBytes,
  minAcceptedVersion = 0,
  embeddedMinPatchVersion = 0,
  requireStrictlyGreaterVersion = false,
  platform = null,
}) {
  const t0 = nowMonotonicMs(platform);
  const done = result => ({
    ...result,
    verifyMs: Number(Math.max(0, nowMonotonicMs(platform) - t0).toFixed(3)),
  });

  const metaCheck = verifyManifestMetadataAndSignature({
    manifest,
    expectedBaseRuntimePayloadFingerprint,
    publicKeyBytes,
    minAcceptedVersion,
    embeddedMinPatchVersion,
    requireStrictlyGreaterVersion,
    platform,
  });
  if (!metaCheck.ok) return done(metaCheck);

  let u8Pack;
  try {
    u8Pack = toUint8Array(packBytes);
  } catch (err) {
    return done({ ok: false, reason: 'invalid_pack_bytes', detail: err.message });
  }

  if (u8Pack.byteLength !== manifest.pack.rawBytes) {
    return done({
      ok: false,
      reason: 'pack_size_mismatch',
      detail: `patch.pck size ${u8Pack.byteLength} !== declared ${manifest.pack.rawBytes}`,
    });
  }

  const actualPackSha = sha256Hex(u8Pack);
  if (actualPackSha !== manifest.pack.sha256.toLowerCase()) {
    return done({
      ok: false,
      reason: 'pack_hash_mismatch',
      detail: `patch.pck SHA-256 ${actualPackSha} !== declared ${manifest.pack.sha256}`,
    });
  }

  let pckEntries;
  try {
    pckEntries = unpackPckV3Bytes(u8Pack);
  } catch (err) {
    return done({ ok: false, reason: 'corrupt_pck', detail: err.message });
  }

  const manifestMap = new Map(manifest.files.map(f => [f.path, f]));
  for (const entryPath of pckEntries.keys()) {
    if (!manifestMap.has(entryPath)) {
      return done({ ok: false, reason: 'extra_file', detail: `Unexpected unlisted file inside patch.pck: ${entryPath}` });
    }
  }
  for (const declared of manifest.files) {
    if (!pckEntries.has(declared.path)) {
      return done({ ok: false, reason: 'missing_file', detail: `Declared file missing from patch.pck: ${declared.path}` });
    }
    const entryBytes = pckEntries.get(declared.path);
    const contentCheck = validatePatchFilePath(declared.path, entryBytes);
    if (!contentCheck.ok) return done(contentCheck);
    if (entryBytes.byteLength !== declared.rawBytes) {
      return done({
        ok: false,
        reason: 'file_size_mismatch',
        detail: `File '${declared.path}' size ${entryBytes.byteLength} !== declared ${declared.rawBytes}`,
      });
    }
    const actualFileSha = sha256Hex(entryBytes);
    if (actualFileSha !== declared.sha256.toLowerCase()) {
      return done({
        ok: false,
        reason: 'file_hash_mismatch',
        detail: `File '${declared.path}' SHA-256 ${actualFileSha} !== declared ${declared.sha256}`,
      });
    }
  }

  return done({
    ok: true,
    patchVersion: manifest.patchVersion,
    fileCount: manifest.files.length,
    files: manifest.files.map(f => f.path),
    packRawBytes: u8Pack.byteLength,
    packMB: toMB(u8Pack.byteLength),
    packSha256: actualPackSha,
  });
}

function isLoopbackHttpUrl(urlStr) {
  if (typeof urlStr !== 'string') return false;
  return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(urlStr.trim());
}

function joinUrl(baseUrl, relFile) {
  const cleanBase = String(baseUrl).replace(/\/+$/, '');
  const idx = cleanBase.lastIndexOf('/');
  const dirBase = cleanBase.endsWith('.json') && idx >= 0 ? cleanBase.slice(0, idx) : cleanBase;
  return `${dirBase}/${String(relFile).replace(/^\/+/, '')}`;
}

class DataPatchManager {
  constructor({
    api = null,
    platform = globalThis,
    baseStorageDir = null,
    storageNamespace = 'default',
    fsAdapter = null,
    httpAdapter = null,
    log = null,
  } = {}) {
    this.api = api;
    this.platform = platform;
    this.log = typeof log === 'function' ? log : (msg => console.log(msg));
    const safeNs = String(storageNamespace || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
    const userDataRoot = baseStorageDir
      || (api && api.env && api.env.USER_DATA_PATH ? api.env.USER_DATA_PATH : null);
    this.rootDir = userDataRoot ? `${String(userDataRoot).replace(/[\\/]+$/, '')}/godotcsx-data-patch/${safeNs}` : null;
    this.fs = fsAdapter || this._createWxFsAdapter(api);
    this.http = httpAdapter || this._createWxHttpAdapter(api);
    this._activeAborters = new Set();
    this._aborted = false;
  }

  _createWxFsAdapter(api) {
    if (!api || typeof api.getFileSystemManager !== 'function') return null;
    const mgr = api.getFileSystemManager();
    return {
      mkdirp(dirPath) {
        try { mgr.mkdirSync(dirPath, true); } catch (err) {
          // Ignore EEXIST if directory already exists.
          try { mgr.accessSync(dirPath); } catch { throw err; }
        }
      },
      exists(filePath) {
        try { mgr.accessSync(filePath); return true; } catch { return false; }
      },
      readText(filePath) {
        return String(mgr.readFileSync(filePath, 'utf8'));
      },
      readBytes(filePath) {
        const res = mgr.readFileSync(filePath);
        return toUint8Array(res);
      },
      writeText(filePath, text) {
        mgr.writeFileSync(filePath, String(text), 'utf8');
      },
      writeBytes(filePath, bytes) {
        const u8 = toUint8Array(bytes);
        const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        mgr.writeFileSync(filePath, ab);
      },
      rename(oldPath, newPath) {
        if (typeof mgr.renameSync === 'function') {
          mgr.renameSync(oldPath, newPath);
        } else {
          const data = mgr.readFileSync(oldPath);
          mgr.writeFileSync(newPath, data);
          try { mgr.unlinkSync(oldPath); } catch {}
        }
      },
      rmrf(targetPath) {
        if (typeof mgr.rmdirSync === 'function') {
          try { mgr.rmdirSync(targetPath, true); return; } catch {}
        }
        try { mgr.unlinkSync(targetPath); } catch {}
      },
      readdir(dirPath) {
        if (typeof mgr.readdirSync === 'function') {
          try { return mgr.readdirSync(dirPath) || []; } catch { return []; }
        }
        return [];
      },
    };
  }

  _createWxHttpAdapter(api) {
    if (api && typeof api.request === 'function') {
      return ({ url, responseType, timeoutMs, onCancelRegister }) => new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          fn(val);
        };
        const task = api.request({
          url,
          method: 'GET',
          responseType: responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
          dataType: responseType === 'arraybuffer' ? 'other' : 'text',
          timeout: Math.max(200, Number(timeoutMs) || 3000),
          success(res) {
            const statusCode = Number(res && res.statusCode);
            if (statusCode >= 200 && statusCode < 300) {
              finish(resolve, res.data);
            } else {
              const err = new Error(`HTTP ${statusCode} for ${url}`);
              err.code = 'http_error';
              err.statusCode = statusCode;
              finish(reject, err);
            }
          },
          fail(err) {
            const msg = (err && (err.errMsg || err.message)) || String(err);
            const e = new Error(msg);
            e.code = /abort/i.test(msg) ? 'download_interrupted' : (/timeout/i.test(msg) ? 'timeout' : 'download_failed');
            finish(reject, e);
          },
        });
        if (typeof onCancelRegister === 'function') {
          onCancelRegister(() => {
            if (task && typeof task.abort === 'function') {
              try { task.abort(); } catch {}
            }
            const err = new Error('Data patch request aborted');
            err.code = 'download_interrupted';
            finish(reject, err);
          });
        }
      });
    }
    if (typeof fetch === 'function') {
      return ({ url, responseType, onCancelRegister }) => new Promise((resolve, reject) => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let settled = false;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          fn(val);
        };
        if (typeof onCancelRegister === 'function') {
          onCancelRegister(() => {
            if (controller) { try { controller.abort(); } catch {} }
            const err = new Error('Data patch fetch aborted');
            err.code = 'download_interrupted';
            finish(reject, err);
          });
        }
        fetch(url, controller ? { signal: controller.signal } : undefined)
          .then(resp => {
            if (!resp.ok) {
              const err = new Error(`HTTP ${resp.status} for ${url}`);
              err.code = 'http_error';
              throw err;
            }
            return responseType === 'arraybuffer' ? resp.arrayBuffer() : resp.text();
          })
          .then(data => finish(resolve, data))
          .catch(err => {
            if (err && err.name === 'AbortError') {
              const wrapped = new Error(err.message || 'Data patch fetch aborted');
              wrapped.code = 'download_interrupted';
              finish(reject, wrapped);
              return;
            }
            finish(reject, err);
          });
      });
    }
    return null;
  }

  abort(reason = 'aborted_by_caller') {
    this._aborted = true;
    this._abortReason = reason;
    for (const fn of [...this._activeAborters]) {
      try { fn(); } catch {}
    }
    this._activeAborters.clear();
  }

  _checkAborted() {
    if (this._aborted) {
      const err = new Error(`Data patch operation interrupted (${this._abortReason || 'aborted'})`);
      err.code = this._abortReason === 'timeout' ? 'timeout' : 'download_interrupted';
      throw err;
    }
  }

  _statePath() {
    return this.rootDir ? `${this.rootDir}/state.json` : null;
  }

  _versionDir(version) {
    return this.rootDir ? `${this.rootDir}/versions/v${version}` : null;
  }

  _readLocalState() {
    if (!this.fs || !this.rootDir) return null;
    const sp = this._statePath();
    if (!this.fs.exists(sp)) return null;
    try {
      const parsed = JSON.parse(this.fs.readText(sp));
      if (parsed && typeof parsed === 'object' && parsed.schema === 1) return parsed;
    } catch {}
    return null;
  }

  _loadAndVerifyLocalVersion({ version, minVersion, embeddedMinPatchVersion = 0, expectedBaseRuntimePayloadFingerprint, publicKeyBytes }) {
    if (!this.fs || !this.rootDir || !Number.isInteger(version) || version < 1) {
      return { ok: false, reason: 'no_local_patch', detail: 'No committed local patch version' };
    }
    const vDir = this._versionDir(version);
    const mPath = `${vDir}/patch-manifest.json`;
    const pPath = `${vDir}/patch.pck`;
    if (!this.fs.exists(mPath) || !this.fs.exists(pPath)) {
      return { ok: false, reason: 'local_patch_missing', detail: `Missing local files for version ${version}` };
    }
    let manifest;
    let packBytes;
    try {
      manifest = JSON.parse(this.fs.readText(mPath));
      packBytes = this.fs.readBytes(pPath);
    } catch (err) {
      return { ok: false, reason: 'local_patch_unreadable', detail: err.message };
    }
    const verified = verifyDataPatchBundle({
      manifest,
      packBytes,
      expectedBaseRuntimePayloadFingerprint,
      publicKeyBytes,
      minAcceptedVersion: minVersion,
      embeddedMinPatchVersion,
      requireStrictlyGreaterVersion: false,
      platform: this.platform,
    });
    if (!verified.ok) return verified;
    return { ...verified, manifest, packBytes };
  }

  async _fetchWithBudget({ url, responseType, deadlineMs }) {
    this._checkAborted();
    if (!this.http) {
      const err = new Error('No HTTP client available for data patch download');
      err.code = 'http_unavailable';
      throw err;
    }
    const remaining = Math.floor(deadlineMs - nowMonotonicMs(this.platform));
    if (remaining <= 0) {
      const err = new Error('Data patch startup timeout exceeded');
      err.code = 'timeout';
      throw err;
    }
    let cancelFn = null;
    const onCancelRegister = fn => {
      cancelFn = fn;
      this._activeAborters.add(fn);
    };
    let timer = null;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (cancelFn) { try { cancelFn(); } catch {} }
          const err = new Error(`Data patch download timed out after ${remaining}ms`);
          err.code = 'timeout';
          reject(err);
        }, remaining);
        this.http({ url, responseType, timeoutMs: remaining, onCancelRegister })
          .then(resolve, reject);
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (cancelFn) this._activeAborters.delete(cancelFn);
    }
  }

  _pruneOldVersions({ keepVersions, knownVersions = [] }) {
    if (!this.fs || !this.rootDir) return { pruned: [], warnings: [] };
    const versionsRoot = `${this.rootDir}/versions`;
    const candidates = new Set();
    for (const v of knownVersions) {
      if (Number.isInteger(v) && v > 0) candidates.add(v);
    }
    if (typeof this.fs.readdir === 'function') {
      try {
        const entries = this.fs.readdir(versionsRoot) || [];
        for (const name of entries) {
          const m = String(name).match(/^v(\d+)$/);
          if (m) candidates.add(Number(m[1]));
        }
      } catch {}
    }
    const pruned = [];
    const warnings = [];
    for (const ver of candidates) {
      if (keepVersions.has(ver)) continue;
      const oldDir = this._versionDir(ver);
      try {
        if (this.fs.exists(oldDir) || this.fs.exists(`${oldDir}/patch.pck`) || this.fs.exists(`${oldDir}/patch-manifest.json`)) {
          this.fs.rmrf(oldDir);
          pruned.push(ver);
        }
      } catch (err) {
        const detail = err && err.message ? err.message : String(err);
        warnings.push({ version: ver, detail });
        this.log(`GODOTCSX_DATA_PATCH_PRUNE=WARN version=${ver} detail=${detail}`);
      }
    }
    return { pruned, warnings };
  }

  _persistAtomically({ manifest, packBytes, manifestText, baseRuntimePayloadFingerprint, minVersion, prevVersion = 0, knownVersions = [] }) {
    if (!this.fs || !this.rootDir) {
      return { ok: true, persisted: false, prunedVersions: [], pruneWarnings: [] };
    }
    const txId = `tx-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const stageDir = `${this.rootDir}/staging/${txId}`;
    const versionDir = this._versionDir(manifest.patchVersion);
    const statePath = this._statePath();
    const stateTmpPath = `${this.rootDir}/state.${txId}.tmp.json`;
    const keepVersions = new Set([manifest.patchVersion]);
    if (Number.isInteger(prevVersion) && prevVersion > 0 && prevVersion !== manifest.patchVersion) {
      keepVersions.add(prevVersion);
    }
    let nextState = null;
    try {
      this._checkAborted();
      this.fs.mkdirp(stageDir);
      this.fs.writeText(`${stageDir}/patch-manifest.json`, manifestText);
      this.fs.writeBytes(`${stageDir}/patch.pck`, packBytes);
      // Verify staged bytes on disk before publishing to versions/v<N> and updating state.json!
      const stagedPackSha = sha256Hex(this.fs.readBytes(`${stageDir}/patch.pck`));
      if (stagedPackSha !== manifest.pack.sha256.toLowerCase()) {
        throw new Error('Staged patch.pck readback hash mismatch');
      }
      this._checkAborted();
      this.fs.mkdirp(versionDir);
      this.fs.writeText(`${versionDir}/patch-manifest.json`, manifestText);
      this.fs.writeBytes(`${versionDir}/patch.pck`, packBytes);
      nextState = {
        schema: 1,
        activeVersion: manifest.patchVersion,
        previousVersion: (Number.isInteger(prevVersion) && prevVersion > 0 && prevVersion !== manifest.patchVersion) ? prevVersion : null,
        retainedVersions: [...keepVersions].sort((a, b) => a - b),
        minVersion: Math.max(minVersion || 0, manifest.patchVersion),
        baseRuntimePayloadFingerprint: baseRuntimePayloadFingerprint.toLowerCase(),
        manifestSha256: sha256Hex(utf8Encode(manifestText)),
        packSha256: manifest.pack.sha256.toLowerCase(),
        updatedAt: new Date().toISOString(),
      };
      this._checkAborted();
      this.fs.writeText(stateTmpPath, `${JSON.stringify(nextState, null, 2)}\n`);
      this.fs.rename(stateTmpPath, statePath);
      try { this.fs.rmrf(stageDir); } catch {}
    } catch (err) {
      try { this.fs.rmrf(stageDir); } catch {}
      try { this.fs.rmrf(stateTmpPath); } catch {}
      const reason = err && (err.code === 'download_interrupted' || err.code === 'timeout')
        ? err.code
        : 'storage_write_failed';
      return { ok: false, reason, detail: err && err.message ? err.message : String(err) };
    }
    // Prune versions older than (activeVersion, previousVersion) strictly AFTER atomic commit so
    // any delete error NEVER damages or rolls back the committed active version!
    const pruneResult = this._pruneOldVersions({ keepVersions, knownVersions });
    return {
      ok: true,
      persisted: true,
      state: nextState,
      prunedVersions: pruneResult.pruned,
      pruneWarnings: pruneResult.warnings,
    };
  }

  async prepareAtStartup({
    manifestUrl = null,
    publicKeyBase64 = null,
    expectedBaseRuntimePayloadFingerprint = null,
    embeddedMinPatchVersion = 0,
    timeoutMs = 3000,
    requireLoopbackUrl = false,
    fallbackToBaseOnUpdateError = false,
  } = {}) {
    const tStart = nowMonotonicMs(this.platform);
    const elapsed = () => Number(Math.max(0, nowMonotonicMs(this.platform) - tStart).toFixed(3));
    this._aborted = false;
    this._abortReason = null;

    if (!publicKeyBase64 || !expectedBaseRuntimePayloadFingerprint) {
      if (manifestUrl) {
        const detail = !publicKeyBase64 ? 'Missing embedded Ed25519 public key' : 'Missing base package runtimePayloadFingerprint';
        this.log(`GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=missing_trust_anchor version=0 verify_ms=${elapsed()} detail=${detail}`);
        return { status: 'fallback_base', reason: 'missing_trust_anchor', detail, patchVersion: 0, packBytes: null, verifyMs: elapsed() };
      }
      this.log('GODOTCSX_DATA_PATCH=NONE reason=no_patch_configured');
      return { status: 'none', reason: 'no_patch_configured', patchVersion: 0, packBytes: null, verifyMs: elapsed() };
    }

    const baseMinFloor = Number.isInteger(embeddedMinPatchVersion) && embeddedMinPatchVersion > 0
      ? embeddedMinPatchVersion
      : 0;
    const localState = this._readLocalState();
    const sameBase = localState
      && typeof localState.baseRuntimePayloadFingerprint === 'string'
      && localState.baseRuntimePayloadFingerprint.toLowerCase() === expectedBaseRuntimePayloadFingerprint.toLowerCase();
    const prevVersion = sameBase && Number.isInteger(localState.activeVersion) ? localState.activeVersion : 0;
    const stateMinVersion = sameBase && Number.isInteger(localState.minVersion) ? Math.max(localState.minVersion, prevVersion) : prevVersion;
    const knownVersions = [];
    if (sameBase && localState) {
      if (Number.isInteger(localState.activeVersion)) knownVersions.push(localState.activeVersion);
      if (Number.isInteger(localState.previousVersion)) knownVersions.push(localState.previousVersion);
      if (Array.isArray(localState.retainedVersions)) {
        for (const rv of localState.retainedVersions) {
          if (Number.isInteger(rv)) knownVersions.push(rv);
        }
      }
    }

    let updateFailure = null;
    if (manifestUrl) {
      if (requireLoopbackUrl && !isLoopbackHttpUrl(manifestUrl)) {
        updateFailure = { reason: 'non_loopback_url_rejected', detail: `Refused non-loopback patch URL: ${manifestUrl}` };
      } else {
        const deadlineMs = tStart + Math.max(50, Number(timeoutMs) || 3000);
        try {
          const rawManifest = await this._fetchWithBudget({ url: manifestUrl, responseType: 'text', deadlineMs });
          const manifestText = typeof rawManifest === 'string' ? rawManifest : JSON.stringify(rawManifest);
          let manifest;
          try {
            manifest = JSON.parse(manifestText);
          } catch (err) {
            throw Object.assign(new Error(`Invalid manifest JSON: ${err.message}`), { code: 'malformed_manifest' });
          }
          const preCheck = verifyManifestMetadataAndSignature({
            manifest,
            expectedBaseRuntimePayloadFingerprint,
            publicKeyBytes: publicKeyBase64,
            minAcceptedVersion: stateMinVersion,
            embeddedMinPatchVersion: baseMinFloor,
            requireStrictlyGreaterVersion: true,
            platform: this.platform,
          });
          if (!preCheck.ok) {
            updateFailure = { reason: preCheck.reason, detail: preCheck.detail };
          } else {
            const packUrl = joinUrl(manifestUrl, manifest.pack.path);
            const rawPack = await this._fetchWithBudget({ url: packUrl, responseType: 'arraybuffer', deadlineMs });
            const packBytes = toUint8Array(rawPack);
            this._checkAborted();
            const fullCheck = verifyDataPatchBundle({
              manifest,
              packBytes,
              expectedBaseRuntimePayloadFingerprint,
              publicKeyBytes: publicKeyBase64,
              minAcceptedVersion: stateMinVersion,
              embeddedMinPatchVersion: baseMinFloor,
              requireStrictlyGreaterVersion: true,
              platform: this.platform,
            });
            if (!fullCheck.ok) {
              updateFailure = { reason: fullCheck.reason, detail: fullCheck.detail };
            } else {
              const saved = this._persistAtomically({
                manifest,
                packBytes,
                manifestText,
                baseRuntimePayloadFingerprint: expectedBaseRuntimePayloadFingerprint,
                minVersion: Math.max(baseMinFloor, stateMinVersion),
                prevVersion,
                knownVersions,
              });
              if (!saved.ok) {
                updateFailure = { reason: saved.reason, detail: saved.detail };
              } else {
                const totalMs = elapsed();
                this.log(
                  `GODOTCSX_DATA_PATCH=APPLIED version=${fullCheck.patchVersion} source=remote files=${fullCheck.fileCount} pack_mb=${fullCheck.packMB.toFixed(3)} verify_ms=${fullCheck.verifyMs} total_ms=${totalMs} base_fp=${expectedBaseRuntimePayloadFingerprint.slice(0, 16)}`
                );
                return {
                  status: 'applied',
                  source: 'remote',
                  patchVersion: fullCheck.patchVersion,
                  fileCount: fullCheck.fileCount,
                  files: fullCheck.files,
                  packMB: fullCheck.packMB,
                  packSha256: fullCheck.packSha256,
                  verifyMs: fullCheck.verifyMs,
                  totalMs,
                  prunedVersions: saved.prunedVersions || [],
                  pruneWarnings: saved.pruneWarnings || [],
                  packBytes,
                  manifest,
                };
              }
            }
          }
        } catch (err) {
          const reason = (err && err.code) || 'download_failed';
          updateFailure = { reason, detail: err && err.message ? err.message : String(err) };
        }
      }

      if (updateFailure) {
        this.log(
          `GODOTCSX_DATA_PATCH_UPDATE=REJECTED reason=${updateFailure.reason} preserved_version=${prevVersion} detail=${updateFailure.detail}`
        );
      }
    }

    // If a previous committed local version exists, re-verify it from disk unless caller explicitly forces base on update failure.
    if (prevVersion > 0 && !(updateFailure && fallbackToBaseOnUpdateError)) {
      const localCheck = this._loadAndVerifyLocalVersion({
        version: prevVersion,
        minVersion: stateMinVersion,
        embeddedMinPatchVersion: baseMinFloor,
        expectedBaseRuntimePayloadFingerprint,
        publicKeyBytes: publicKeyBase64,
      });
      if (localCheck.ok) {
        const totalMs = elapsed();
        if (updateFailure) {
          this.log(
            `GODOTCSX_DATA_PATCH=FALLBACK_PREVIOUS version=${localCheck.patchVersion} rejected_reason=${updateFailure.reason} files=${localCheck.fileCount} pack_mb=${localCheck.packMB.toFixed(3)} verify_ms=${localCheck.verifyMs} total_ms=${totalMs} base_fp=${expectedBaseRuntimePayloadFingerprint.slice(0, 16)}`
          );
          return {
            status: 'fallback_previous',
            source: 'local-cache',
            patchVersion: localCheck.patchVersion,
            rejectedReason: updateFailure.reason,
            rejectedDetail: updateFailure.detail,
            preservedPreviousVersion: prevVersion,
            fileCount: localCheck.fileCount,
            files: localCheck.files,
            packMB: localCheck.packMB,
            packSha256: localCheck.packSha256,
            verifyMs: localCheck.verifyMs,
            totalMs,
            packBytes: localCheck.packBytes,
            manifest: localCheck.manifest,
          };
        }
        this.log(
          `GODOTCSX_DATA_PATCH=APPLIED version=${localCheck.patchVersion} source=local-cache files=${localCheck.fileCount} pack_mb=${localCheck.packMB.toFixed(3)} verify_ms=${localCheck.verifyMs} total_ms=${totalMs} base_fp=${expectedBaseRuntimePayloadFingerprint.slice(0, 16)}`
        );
        return {
          status: 'applied',
          source: 'local-cache',
          patchVersion: localCheck.patchVersion,
          fileCount: localCheck.fileCount,
          files: localCheck.files,
          packMB: localCheck.packMB,
          packSha256: localCheck.packSha256,
          verifyMs: localCheck.verifyMs,
          totalMs,
          packBytes: localCheck.packBytes,
          manifest: localCheck.manifest,
        };
      }
      // Local committed version itself failed verification -> fall back safely to base package!
      const reason = localCheck.reason || 'local_patch_invalid';
      const detail = localCheck.detail || 'Local cached patch failed re-verification';
      const totalMs = elapsed();
      this.log(`GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=${reason} version=0 verify_ms=${localCheck.verifyMs ?? totalMs} total_ms=${totalMs} detail=${detail}`);
      return { status: 'fallback_base', reason, detail, patchVersion: 0, packBytes: null, verifyMs: localCheck.verifyMs ?? totalMs, totalMs };
    }

    if (updateFailure) {
      const totalMs = elapsed();
      this.log(
        `GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=${updateFailure.reason} version=0 verify_ms=${totalMs} total_ms=${totalMs} detail=${updateFailure.detail}`
      );
      return {
        status: 'fallback_base',
        reason: updateFailure.reason,
        detail: updateFailure.detail,
        preservedPreviousVersion: prevVersion,
        patchVersion: 0,
        packBytes: null,
        verifyMs: totalMs,
        totalMs,
      };
    }

    this.log('GODOTCSX_DATA_PATCH=NONE reason=no_local_or_remote_patch');
    return { status: 'none', reason: 'no_local_or_remote_patch', patchVersion: 0, packBytes: null, verifyMs: elapsed() };
  }
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function getNaclLoadPath() {
  return _cachedNaclLoadPath;
}

// Offline RFC 8032 Section 7.1 Test 1 self-test so real-device acceptance runs verify
// vendored tweetnacl loading and Ed25519 verification even when no hot-patch is configured.
function runTweetNaclSelfTest() {
  const hasRealSelfCrypto = Boolean(
    typeof self !== 'undefined'
    && self
    && ((self.crypto && typeof self.crypto.getRandomValues === 'function')
      || (self.msCrypto && typeof self.msCrypto.getRandomValues === 'function'))
  );
  try {
    const nacl = loadNacl();
    const pub = hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const sig = hexToBytes('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
    const bad = new Uint8Array(sig);
    bad[0] ^= 1;
    const validSignatureAccepted = Boolean(nacl.sign.detached.verify(new Uint8Array(0), sig, pub));
    const tamperedSignatureRejected = !nacl.sign.detached.verify(new Uint8Array(0), bad, pub);
    const ok = validSignatureAccepted && tamperedSignatureRejected;
    return {
      ok,
      loadPath: _cachedNaclLoadPath || 'unknown',
      vector: 'rfc8032-ed25519-test1',
      validSignatureAccepted,
      tamperedSignatureRejected,
      hasRealSelfCrypto,
      error: ok ? null : 'Ed25519 RFC 8032 self-test vector assertion failed',
    };
  } catch (err) {
    return {
      ok: false,
      loadPath: _cachedNaclLoadPath || 'load-failed',
      vector: 'rfc8032-ed25519-test1',
      validSignatureAccepted: false,
      tamperedSignatureRejected: false,
      hasRealSelfCrypto,
      error: err && err.message ? err.message : String(err),
    };
  }
}

const apiExports = {
  BYTES_PER_MB,
  SIGNING_DOMAIN_PREFIX,
  FORBIDDEN_META_KEYS,
  ALLOWED_MANIFEST_KEYS,
  ALLOWED_PACK_KEYS,
  ALLOWED_FILE_ENTRY_KEYS,
  FORBIDDEN_CODE_EXTENSIONS,
  ALLOWED_DATA_EXTENSIONS,
  loadNacl,
  getNaclLoadPath,
  runTweetNaclSelfTest,
  validateStrictSchemaObject,
  toMB,
  utf8Encode,
  utf8Decode,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  sha256Bytes,
  sha256Hex,
  verifyEd25519Detached,
  computePublicKeyId,
  stableStringify,
  buildCanonicalManifestSigningPayload,
  validatePatchFilePath,
  unpackPckV3Bytes,
  verifyManifestMetadataAndSignature,
  verifyDataPatchBundle,
  isLoopbackHttpUrl,
  DataPatchManager,
};

if (typeof module === 'object' && module.exports) {
  module.exports = apiExports;
} else if (typeof globalThis !== 'undefined') {
  globalThis.GodotCSXDataPatch = apiExports;
}
