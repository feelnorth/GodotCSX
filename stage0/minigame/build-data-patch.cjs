'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { packPckV3 } = require('../web/editor/pck-tools.cjs');
const {
  toMB,
  sha256Hex,
  bytesToBase64,
  base64ToBytes,
  computePublicKeyId,
  buildCanonicalManifestSigningPayload,
  validatePatchFilePath,
  verifyDataPatchBundle,
} = require('./data-patch-runtime.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function isInsideRepo(filePath) {
  const rel = path.relative(path.resolve(REPO_ROOT), path.resolve(filePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extractRawEd25519PublicKey(publicKeyObj) {
  const spki = publicKeyObj.export({ type: 'spki', format: 'der' });
  assert(spki.length >= 32, 'Unexpected Ed25519 SPKI DER length');
  return new Uint8Array(spki.subarray(spki.length - 32));
}

function generateEphemeralEd25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPublicKey = extractRawEd25519PublicKey(publicKey);
  const publicKeyBase64 = bytesToBase64(rawPublicKey);
  const publicKeyId = computePublicKeyId(rawPublicKey);
  return {
    publicKey,
    privateKey,
    rawPublicKey,
    publicKeyBase64,
    publicKeyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

function loadEd25519PrivateKey({ privateKeyPath = null, allowEnv = true } = {}) {
  let pem = null;
  if (privateKeyPath) {
    const resolved = path.resolve(privateKeyPath);
    if (isInsideRepo(resolved)) {
      throw new Error(`Refusing to load Ed25519 signing private key from inside repository: ${resolved}. Store formal keys outside the repository or in system temp dir for ephemeral tests.`);
    }
    assert(fs.existsSync(resolved) && fs.statSync(resolved).isFile(), `Private key file not found: ${resolved}`);
    pem = fs.readFileSync(resolved, 'utf8');
  } else if (allowEnv && process.env.GODOTCSX_DATA_PATCH_PRIVATE_KEY_FILE) {
    return loadEd25519PrivateKey({ privateKeyPath: process.env.GODOTCSX_DATA_PATCH_PRIVATE_KEY_FILE, allowEnv: false });
  } else if (allowEnv && process.env.GODOTCSX_DATA_PATCH_PRIVATE_KEY_PEM) {
    pem = process.env.GODOTCSX_DATA_PATCH_PRIVATE_KEY_PEM;
  } else {
    throw new Error('Ed25519 signing private key is required via --private-key <outside-repo-path>, GODOTCSX_DATA_PATCH_PRIVATE_KEY_FILE, or GODOTCSX_DATA_PATCH_PRIVATE_KEY_PEM');
  }
  const privateKey = crypto.createPrivateKey(pem);
  assert.equal(privateKey.asymmetricKeyType, 'ed25519', `Expected Ed25519 private key, got '${privateKey.asymmetricKeyType}'`);
  const publicKey = crypto.createPublicKey(privateKey);
  const rawPublicKey = extractRawEd25519PublicKey(publicKey);
  return {
    privateKey,
    publicKey,
    rawPublicKey,
    publicKeyBase64: bytesToBase64(rawPublicKey),
    publicKeyId: computePublicKeyId(rawPublicKey),
  };
}

function collectDataPatchFilesFromDir(sourceDir) {
  const resolved = path.resolve(sourceDir);
  assert(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory(), `Patch source directory not found: ${resolved}`);
  const entries = new Map();
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside data patch source directory: ${full}`);
      }
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(resolved, full).split(path.sep).join('/');
        const bytes = fs.readFileSync(full);
        const check = validatePatchFilePath(rel, bytes);
        if (!check.ok) {
          throw new Error(`Rejected data patch source file '${rel}' (${check.reason}): ${check.detail}`);
        }
        assert(!entries.has(rel), `Duplicate data patch file: ${rel}`);
        entries.set(rel, bytes);
      }
    }
  }
  walk(resolved);
  assert(entries.size > 0, `Patch source directory contains no data files: ${resolved}`);
  return new Map([...entries.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function signPatchManifestObject(unsignedManifest, privateKeyObj) {
  assert(privateKeyObj && privateKeyObj.asymmetricKeyType === 'ed25519', 'Valid Ed25519 KeyObject is required');
  const payload = buildCanonicalManifestSigningPayload(unsignedManifest);
  const sig = crypto.sign(null, Buffer.from(payload), privateKeyObj);
  return {
    ...unsignedManifest,
    signature: bytesToBase64(new Uint8Array(sig)),
  };
}

function buildDataPatch({
  sourceDir = null,
  filesMap = null,
  baseRuntimePayloadFingerprint,
  patchVersion,
  outputDir = null,
  privateKey = null,
  privateKeyPath = null,
  generatedAt = null,
  writeRawFilesCopy = true,
}) {
  assert(
    typeof baseRuntimePayloadFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(baseRuntimePayloadFingerprint),
    'Valid 64-hex baseRuntimePayloadFingerprint is required'
  );
  const versionInt = Number(patchVersion);
  assert(Number.isInteger(versionInt) && versionInt >= 1, `patchVersion must be a positive integer, got ${patchVersion}`);

  const keyBundle = privateKey
    ? (() => {
      assert.equal(privateKey.asymmetricKeyType, 'ed25519', 'privateKey must be an Ed25519 KeyObject');
      const publicKey = crypto.createPublicKey(privateKey);
      const rawPublicKey = extractRawEd25519PublicKey(publicKey);
      return {
        privateKey,
        publicKey,
        rawPublicKey,
        publicKeyBase64: bytesToBase64(rawPublicKey),
        publicKeyId: computePublicKeyId(rawPublicKey),
      };
    })()
    : loadEd25519PrivateKey({ privateKeyPath });

  let entries;
  if (filesMap) {
    entries = new Map();
    const list = filesMap instanceof Map ? [...filesMap.entries()] : Object.entries(filesMap);
    assert(list.length > 0, 'filesMap must contain at least one data file');
    for (const [rel, raw] of list) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const check = validatePatchFilePath(rel, buf);
      if (!check.ok) {
        throw new Error(`Rejected data patch file '${rel}' (${check.reason}): ${check.detail}`);
      }
      assert(!entries.has(rel), `Duplicate data patch file: ${rel}`);
      entries.set(rel, buf);
    }
    entries = new Map([...entries.entries()].sort((a, b) => a[0].localeCompare(b[0])));
  } else {
    entries = collectDataPatchFilesFromDir(sourceDir);
  }

  const fileDescriptors = [];
  for (const [rel, buf] of entries.entries()) {
    fileDescriptors.push({
      path: rel,
      sha256: sha256Hex(buf),
      rawBytes: buf.length,
      rawMB: toMB(buf.length),
    });
  }

  const packBuffer = packPckV3(entries);
  const packSha256 = sha256Hex(packBuffer);
  const unsignedManifest = {
    formatVersion: 1,
    patchVersion: versionInt,
    baseRuntimePayloadFingerprint: baseRuntimePayloadFingerprint.toLowerCase(),
    generatedAt: generatedAt || new Date().toISOString(),
    files: fileDescriptors,
    pack: {
      path: 'patch.pck',
      sha256: packSha256,
      rawBytes: packBuffer.length,
      rawMB: toMB(packBuffer.length),
    },
    signatureAlgorithm: 'Ed25519',
    publicKeyId: keyBundle.publicKeyId,
  };

  const manifest = signPatchManifestObject(unsignedManifest, keyBundle.privateKey);

  // Self-verify using the exact pure-JS runtime verifier before writing any outputs!
  const selfCheck = verifyDataPatchBundle({
    manifest,
    packBytes: packBuffer,
    expectedBaseRuntimePayloadFingerprint: baseRuntimePayloadFingerprint,
    publicKeyBytes: keyBundle.rawPublicKey,
    minAcceptedVersion: 0,
    requireStrictlyGreaterVersion: true,
  });
  assert(selfCheck.ok, `Data patch self-verification failed: ${selfCheck.reason} (${selfCheck.detail})`);

  if (outputDir) {
    const resolvedOut = path.resolve(outputDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    fs.writeFileSync(path.join(resolvedOut, 'patch-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(resolvedOut, 'patch.pck'), packBuffer);
    if (writeRawFilesCopy) {
      for (const [rel, buf] of entries.entries()) {
        const dst = path.join(resolvedOut, 'files', ...rel.split('/'));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, buf);
      }
    }
  }

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    manifest,
    packBuffer,
    publicKeyBase64: keyBundle.publicKeyBase64,
    publicKeyId: keyBundle.publicKeyId,
    packRawBytes: packBuffer.length,
    packMB: toMB(packBuffer.length),
    fileCount: fileDescriptors.length,
    outputDir: outputDir ? path.resolve(outputDir) : null,
  };
}

function parseCliArgs(argv) {
  const opts = {
    sourceDir: null,
    preflightPath: null,
    baseFingerprint: null,
    patchVersion: null,
    outputDir: null,
    privateKeyPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source-dir') opts.sourceDir = argv[++i];
    else if (a === '--preflight') opts.preflightPath = argv[++i];
    else if (a === '--base-fingerprint') opts.baseFingerprint = argv[++i];
    else if (a === '--patch-version') opts.patchVersion = Number(argv[++i]);
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--private-key') opts.privateKeyPath = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.sourceDir || !opts.outputDir || !opts.patchVersion) {
    console.log([
      'Usage: node stage0/minigame/build-data-patch.cjs --source-dir <dir> --output-dir <dir> --patch-version <int> (--preflight <preflight.json> | --base-fingerprint <64hex>) [--private-key <outside-repo.pem>]',
      '',
      'Private keys are NEVER stored in the repository; supply via --private-key <outside-repo-path>, GODOTCSX_DATA_PATCH_PRIVATE_KEY_FILE, or GODOTCSX_DATA_PATCH_PRIVATE_KEY_PEM.',
    ].join('\n'));
    return;
  }
  let baseFp = opts.baseFingerprint;
  if (!baseFp && opts.preflightPath) {
    const pref = JSON.parse(fs.readFileSync(path.resolve(opts.preflightPath), 'utf8').replace(/^\uFEFF/, ''));
    baseFp = pref.runtimePayloadFingerprint;
    assert(baseFp, 'Preflight JSON is missing runtimePayloadFingerprint');
  }
  const built = buildDataPatch({
    sourceDir: opts.sourceDir,
    baseRuntimePayloadFingerprint: baseFp,
    patchVersion: opts.patchVersion,
    outputDir: opts.outputDir,
    privateKeyPath: opts.privateKeyPath,
  });
  console.log(JSON.stringify({
    unitStandard: built.unitStandard,
    patchVersion: built.manifest.patchVersion,
    baseRuntimePayloadFingerprint: built.manifest.baseRuntimePayloadFingerprint,
    publicKeyId: built.publicKeyId,
    publicKeyBase64: built.publicKeyBase64,
    fileCount: built.fileCount,
    packMB: built.packMB,
    packSha256: built.manifest.pack.sha256,
    outputDir: built.outputDir,
  }, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = {
  isInsideRepo,
  extractRawEd25519PublicKey,
  generateEphemeralEd25519KeyPair,
  loadEd25519PrivateKey,
  collectDataPatchFilesFromDir,
  signPatchManifestObject,
  buildDataPatch,
  base64ToBytes,
};
