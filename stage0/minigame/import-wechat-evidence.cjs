'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {
  VALID_TARGET_ENVIRONMENTS,
  canonicalizePath,
  decodeAcceptancePanelChunkedText,
  parseAudioTimeline,
  redactSensitiveText,
  verifyPreflightAgainstPackage,
  verifyWeChatRuntimeLog,
} = require('./wechat-devtools-lib.cjs');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));

const HUMAN_ONLY_CONFIRMATION_ITEMS = [
  'Visual smoothness and finger-to-HUD alignment during real manual touch, drag, multi-touch, and cancel.',
  'Actual audible output heard from the speaker/headphones (InnerAudioContext onPlay/onTimeUpdate callbacks NEVER prove sound is audible).',
  'Physical Home/background switch, phone lock or call interruption, and foreground return behavior on a real device.',
  'WeChat client iOS High-Performance Mode toggle setting (ON vs OFF) confirmed in WeChat client settings before launching the session.',
];

function sameFileTarget(pathA, pathB) {
  if (!pathA || !pathB) return false;
  const canonA = canonicalizePath(pathA);
  const canonB = canonicalizePath(pathB);
  if (process.platform === 'win32'
    ? canonA.toLowerCase() === canonB.toLowerCase()
    : canonA === canonB) {
    return true;
  }
  try {
    if (fs.existsSync(canonA) && fs.existsSync(canonB)) {
      const stA = fs.statSync(canonA, { bigint: true });
      const stB = fs.statSync(canonB, { bigint: true });
      if (stA.dev === stB.dev && stA.ino === stB.ino && stA.ino !== 0n) {
        return true;
      }
    }
  } catch {}
  return false;
}

function assertOutputDoesNotCollideWithInputs(outputPath, forbiddenInputs) {
  if (!outputPath) return;
  const resolvedOut = path.resolve(outputPath);
  for (const entry of forbiddenInputs) {
    if (!entry || !entry.path) continue;
    if (sameFileTarget(resolvedOut, entry.path)) {
      throw new Error(
        `Refusing to write --output (${redactSensitiveText(resolvedOut)}) because it resolves to the same file as ${entry.label} (${redactSensitiveText(path.resolve(entry.path))}). Choose a distinct output file path.`
      );
    }
  }
}

function parseBooleanFlag(val, fieldName) {
  if (typeof val === 'boolean') return val;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'yes' || lower === 'true' || lower === '1') return true;
  if (lower === 'no' || lower === 'false' || lower === '0') return false;
  throw new Error(`Invalid boolean value for ${fieldName}: '${val}'`);
}

function assertNoConflict(fieldName, existingVal, incomingVal, { caseInsensitive = false } = {}) {
  if (existingVal === null || existingVal === undefined || String(existingVal).trim() === '') return;
  if (incomingVal === null || incomingVal === undefined || String(incomingVal).trim() === '') return;
  const left = caseInsensitive ? String(existingVal).trim().toLowerCase() : String(existingVal).trim();
  const right = caseInsensitive ? String(incomingVal).trim().toLowerCase() : String(incomingVal).trim();
  assert.equal(
    left,
    right,
    `Contradictory override for '${fieldName}': source has '${existingVal}' vs override '${incomingVal}'`
  );
}

function parseDiagHookSession(lines) {
  const sessions = [];
  for (const line of lines) {
    const idx = line.indexOf('GODOTCSX_DIAG_HOOK_READY');
    if (idx < 0) continue;
    const m = line.slice(idx).match(/\bsession=([^\s]+)/);
    if (m) sessions.push(m[1]);
  }
  return sessions;
}

function parseImportCliArgs(argv) {
  const command = argv[0];
  const opts = {
    preflight: null,
    packageDir: null,
    raw: null,
    meta: null,
    target: null,
    output: null,
    runId: null,
    capturedAt: null,
    devtoolsVersion: null,
    baseLibVersion: null,
    platform: null,
    os: null,
    osVersion: null,
    model: null,
    wechatVersion: null,
    iosHighPerf: null,
    touchSource: null,
    lifecycleSource: null,
    heardAudio: null,
    operatorConfirmed: false,
    audibleSource: null,
    cueDescription: null,
    confirmedAt: null,
    platformMemoryMB: null,
    packageFingerprint: null,
    inputs: [],
    help: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--preflight') opts.preflight = argv[++i];
    else if (a === '--package-dir') opts.packageDir = argv[++i];
    else if (a === '--raw' || a === '--log') opts.raw = argv[++i];
    else if (a === '--meta') opts.meta = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--output') opts.output = argv[++i];
    else if (a === '--run-id') opts.runId = argv[++i];
    else if (a === '--captured-at') opts.capturedAt = argv[++i];
    else if (a === '--devtools-version') opts.devtoolsVersion = argv[++i];
    else if (a === '--baselib-version') opts.baseLibVersion = argv[++i];
    else if (a === '--platform') opts.platform = argv[++i];
    else if (a === '--os') opts.os = argv[++i];
    else if (a === '--os-version') opts.osVersion = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--wechat-version') opts.wechatVersion = argv[++i];
    else if (a === '--ios-high-perf') opts.iosHighPerf = argv[++i];
    else if (a === '--touch-source') opts.touchSource = argv[++i];
    else if (a === '--lifecycle-source') opts.lifecycleSource = argv[++i];
    else if (a === '--heard-audio') opts.heardAudio = argv[++i];
    else if (a === '--operator-confirmed') opts.operatorConfirmed = true;
    else if (a === '--audible-source') opts.audibleSource = argv[++i];
    else if (a === '--cue-description') opts.cueDescription = argv[++i];
    else if (a === '--confirmed-at') opts.confirmedAt = argv[++i];
    else if (a === '--platform-memory-mb') opts.platformMemoryMB = Number(argv[++i]);
    else if (a === '--package-fingerprint') opts.packageFingerprint = argv[++i];
    else if (a === '--inputs') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.inputs.push(argv[++i]);
      }
    } else if (a === '--input') {
      opts.inputs.push(argv[++i]);
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return { command, opts };
}

function createCaptureSidecar({
  preflight,
  preflightPath = null,
  packageDir = null,
  rawFilePath,
  targetEnvironment,
  outputPath = null,
  overrides = {},
}) {
  verifyPreflightAgainstPackage(preflight, { packageDir });
  assert(VALID_TARGET_ENVIRONMENTS.includes(targetEnvironment), `Invalid targetEnvironment: ${targetEnvironment}`);
  const resolvedRaw = path.resolve(rawFilePath);
  assert(fs.existsSync(resolvedRaw) && fs.statSync(resolvedRaw).isFile(), `Raw evidence file not found: ${resolvedRaw}`);
  assertOutputDoesNotCollideWithInputs(outputPath, [
    { label: '--raw', path: resolvedRaw },
    { label: '--preflight', path: preflightPath },
  ]);

  const rawBytes = fs.readFileSync(resolvedRaw);
  const rawLogSha256 = sha256(rawBytes);
  const rawText = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
  const rawLines = rawText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const parsedAudio = parseAudioTimeline(rawLines);
  assert.equal(
    parsedAudio.packageIdentities.length,
    1,
    `Cannot create capture sidecar: raw log must contain exactly one GODOTCSX_PACKAGE_IDENTITY marker (found ${parsedAudio.packageIdentities.length})`
  );
  const idObj = parsedAudio.packageIdentities[0].identity;
  assert(idObj && typeof idObj === 'object', 'Malformed GODOTCSX_PACKAGE_IDENTITY in raw log');
  if (preflight.runtimePayloadFingerprint) {
    assert.equal(
      String(idObj.runtimePayloadFingerprint || '').toLowerCase(),
      preflight.runtimePayloadFingerprint.toLowerCase(),
      'Raw log GODOTCSX_PACKAGE_IDENTITY runtimePayloadFingerprint does not match preflight'
    );
  }
  assert.equal(
    String(idObj.wasmDecompressedSha256 || '').toLowerCase(),
    preflight.hashes.wasmDecompressedSha256.toLowerCase(),
    'Raw log GODOTCSX_PACKAGE_IDENTITY wasmDecompressedSha256 does not match preflight'
  );
  assert.equal(
    String(idObj.pckSha256 || '').toLowerCase(),
    preflight.hashes.pckSha256.toLowerCase(),
    'Raw log GODOTCSX_PACKAGE_IDENTITY pckSha256 does not match preflight'
  );

  const capturedAt = overrides.capturedAt || idObj.bootedAt;
  assert(capturedAt && !Number.isNaN(Date.parse(capturedAt)), 'Valid capturedAt (or runtime bootedAt) is required for capture sidecar');

  const sidecar = {
    schema: 2,
    kind: 'wechat-capture-sidecar',
    rawFileName: path.basename(resolvedRaw),
    rawLogSha256,
    targetEnvironment,
    runId: overrides.runId || idObj.sessionId,
    capturedAt,
    sourcePackageFingerprint: preflight.packageFingerprint,
    runtimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant: preflight.variant,
    moduleProfile: preflight.moduleProfile,
    platform: overrides.platform || idObj.platform || null,
    baseLibVersion: overrides.baseLibVersion || idObj.sdkVersion || null,
    devtoolsVersion: overrides.devtoolsVersion || null,
  };
  if (overrides.os || overrides.osVersion || overrides.model || overrides.wechatVersion || overrides.iosHighPerf !== null && overrides.iosHighPerf !== undefined) {
    sidecar.deviceInfo = {
      os: overrides.os || null,
      osVersion: overrides.osVersion || null,
      model: overrides.model || null,
      wechatVersion: overrides.wechatVersion || null,
      iosHighPerformanceMode: overrides.iosHighPerf === 'on' || overrides.iosHighPerf === true
        ? true
        : (overrides.iosHighPerf === 'off' || overrides.iosHighPerf === false ? false : null),
    };
  }
  if (typeof overrides.platformMemoryMB === 'number' && Number.isFinite(overrides.platformMemoryMB)) {
    sidecar.platformMemoryMB = overrides.platformMemoryMB;
  }
  if (overrides.touchSource) sidecar.touchEvidence = { source: overrides.touchSource };
  if (overrides.lifecycleSource) sidecar.lifecycleEvidence = { source: overrides.lifecycleSource };
  if (overrides.heardAudio !== null && overrides.heardAudio !== undefined) {
    const heard = parseBooleanFlag(overrides.heardAudio, '--heard-audio');
    sidecar.audibleConfirmation = {
      heardAudio: heard,
      operatorConfirmed: Boolean(overrides.operatorConfirmed),
      confirmedAt: overrides.confirmedAt || capturedAt,
      cueDescription: overrides.cueDescription || null,
    };
  }

  if (outputPath) {
    const resolvedOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
    assert.equal(sha256(fs.readFileSync(resolvedRaw)), rawLogSha256, 'Raw evidence file changed unexpectedly during sidecar creation');
  }
  return sidecar;
}

function importRawWeChatEvidence({
  preflight,
  preflightPath = null,
  packageDir = null,
  rawFilePath,
  targetEnvironment,
  metaSidecarPath = null,
  outputPath = null,
  overrides = {},
}) {
  verifyPreflightAgainstPackage(preflight, { packageDir });
  assert(VALID_TARGET_ENVIRONMENTS.includes(targetEnvironment), `Invalid targetEnvironment: ${targetEnvironment}`);
  const resolvedRaw = path.resolve(rawFilePath);
  assert(fs.existsSync(resolvedRaw) && fs.statSync(resolvedRaw).isFile(), `Raw evidence file not found: ${resolvedRaw}`);

  let sidecarMeta = {};
  let resolvedMetaPath = null;
  if (metaSidecarPath) {
    resolvedMetaPath = path.resolve(metaSidecarPath);
    assert(fs.existsSync(resolvedMetaPath) && fs.statSync(resolvedMetaPath).isFile(), `Meta sidecar file not found: ${resolvedMetaPath}`);
    sidecarMeta = readJson(resolvedMetaPath);
    assert(sidecarMeta && typeof sidecarMeta === 'object' && !Array.isArray(sidecarMeta), 'Meta sidecar must be a JSON object');
  }

  // R5: Refuse any --output that resolves to the same file as --raw, --preflight, or --meta BEFORE any write!
  assertOutputDoesNotCollideWithInputs(outputPath, [
    { label: '--raw', path: resolvedRaw },
    { label: '--preflight', path: preflightPath },
    { label: '--meta', path: resolvedMetaPath },
  ]);

  const rawBytes = fs.readFileSync(resolvedRaw);
  const rawLogSha256 = sha256(rawBytes);
  const rawText = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
  const trimmed = rawText.trim();

  if (sidecarMeta.rawLogSha256) {
    assert.equal(
      String(sidecarMeta.rawLogSha256).toLowerCase(),
      rawLogSha256,
      `Meta sidecar rawLogSha256 (${sidecarMeta.rawLogSha256}) does not match raw file SHA-256 (${rawLogSha256})`
    );
  }
  if (sidecarMeta.targetEnvironment) {
    assertNoConflict('targetEnvironment', sidecarMeta.targetEnvironment, targetEnvironment);
  }

  let rawInputFormat = 'plain-text';
  let packageBindingSource = 'json-envelope';
  let chunkTransferInfo = null;
  let envelope;

  const isChunkedAcceptanceExport = rawText.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK');
  if (isChunkedAcceptanceExport || trimmed.startsWith('{')) {
    let parsedRaw;
    if (isChunkedAcceptanceExport) {
      rawInputFormat = 'chunked-compressed';
      packageBindingSource = 'chunked-acceptance-panel';
      const decoded = decodeAcceptancePanelChunkedText(rawText);
      parsedRaw = decoded.envelope;
      chunkTransferInfo = decoded.transferInfo;
    } else {
      rawInputFormat = 'json';
      parsedRaw = JSON.parse(trimmed);
      assert(parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw), 'JSON raw evidence must be an object');
      if (!Array.isArray(parsedRaw.lines) && Array.isArray(parsedRaw.records)) {
        parsedRaw = { ...parsedRaw, lines: parsedRaw.records.map(r => String(r?.text ?? r)) };
      }
    }

    // R1: Never let CLI overrides or sidecar silently overwrite existing provenance in a JSON/chunked capture!
    assertNoConflict('targetEnvironment', parsedRaw.targetEnvironment, targetEnvironment);
    assertNoConflict('sourcePackageFingerprint', parsedRaw.sourcePackageFingerprint, overrides.packageFingerprint, { caseInsensitive: true });
    assertNoConflict('sourcePackageFingerprint', parsedRaw.sourcePackageFingerprint, sidecarMeta.sourcePackageFingerprint, { caseInsensitive: true });
    assertNoConflict('runId', parsedRaw.runId, overrides.runId);
    assertNoConflict('runId', parsedRaw.runId, sidecarMeta.runId);
    assertNoConflict('capturedAt', parsedRaw.capturedAt, overrides.capturedAt);
    assertNoConflict('capturedAt', parsedRaw.capturedAt, sidecarMeta.capturedAt);
    assertNoConflict('platform', parsedRaw.platform, overrides.platform, { caseInsensitive: true });
    assertNoConflict('baseLibVersion', parsedRaw.baseLibVersion, overrides.baseLibVersion);
    assertNoConflict('devtoolsVersion', parsedRaw.devtoolsVersion, overrides.devtoolsVersion);
    if (typeof parsedRaw.audibleConfirmation?.heardAudio === 'boolean'
      && typeof sidecarMeta.audibleConfirmation?.heardAudio === 'boolean') {
      assert.equal(
        parsedRaw.audibleConfirmation.heardAudio,
        sidecarMeta.audibleConfirmation.heardAudio,
        `Contradictory audibleConfirmation.heardAudio between JSON log (${parsedRaw.audibleConfirmation.heardAudio}) and meta sidecar (${sidecarMeta.audibleConfirmation.heardAudio})`
      );
    }

    envelope = {
      ...sidecarMeta,
      ...parsedRaw,
    };
    // R6: Never trust a self-declared requireRuntimeIdentity flag inside untrusted JSON inputs!
    delete envelope.requireRuntimeIdentity;
    if (!envelope.targetEnvironment) envelope.targetEnvironment = targetEnvironment;
    if (overrides.runId && !envelope.runId) envelope.runId = overrides.runId;
    if (overrides.capturedAt && !envelope.capturedAt) envelope.capturedAt = overrides.capturedAt;
    if (overrides.devtoolsVersion && !envelope.devtoolsVersion) envelope.devtoolsVersion = overrides.devtoolsVersion;
    if (overrides.baseLibVersion && !envelope.baseLibVersion) envelope.baseLibVersion = overrides.baseLibVersion;
    if (overrides.platform && !envelope.platform) envelope.platform = overrides.platform;
    if (overrides.packageFingerprint && !envelope.sourcePackageFingerprint) envelope.sourcePackageFingerprint = overrides.packageFingerprint;
  } else {
    const rawLines = rawText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    assert(rawLines.length > 0, 'Raw plain-text console log contains no non-empty lines');

    // R13: If --raw looks like a WeChat vConsole log export ([log] / [info] / [warn] / [error] / [debug] prefix)
    // and contains no GODOTCSX_ACCEPTANCE_CHUNK blocks, give a clear actionable error before checking GODOTCSX_PACKAGE_IDENTITY.
    if (/^\[(?:log|info|warn|error|debug)\]\s/m.test(rawText)) {
      assert.fail(
        '没有找到验收记录分段，请先在面板上点「导出记录」，再导出 vConsole 日志 '
        + '(No GODOTCSX_ACCEPTANCE_CHUNK blocks found in vConsole log; tap "导出记录" on the acceptance panel before exporting the vConsole log).'
      );
    }

    // R1: Plain-text console/vConsole logs MUST NEVER auto-fill sourcePackageFingerprint from preflight
    // or capturedAt from import time (Date.now()). Package provenance MUST be cryptographically carried
    // by the runtime's GODOTCSX_PACKAGE_IDENTITY=<JSON> marker emitted at boot!
    const parsedAudio = parseAudioTimeline(rawLines);
    assert(
      parsedAudio.packageIdentities.length <= 1,
      `Cross-session log splicing detected: found ${parsedAudio.packageIdentities.length} GODOTCSX_PACKAGE_IDENTITY markers`
    );
    assert.equal(
      parsedAudio.packageIdentities.length,
      1,
      'Plain-text console log is missing GODOTCSX_PACKAGE_IDENTITY runtime package binding; refusing to fabricate sourcePackageFingerprint from preflight or capturedAt from import time.'
    );
    const idObj = parsedAudio.packageIdentities[0].identity;
    assert(idObj && typeof idObj === 'object', 'Malformed GODOTCSX_PACKAGE_IDENTITY JSON in plain-text log');

    if (preflight.runtimePayloadFingerprint) {
      assert.equal(
        String(idObj.runtimePayloadFingerprint || '').toLowerCase(),
        preflight.runtimePayloadFingerprint.toLowerCase(),
        'Plain-text log GODOTCSX_PACKAGE_IDENTITY runtimePayloadFingerprint does not match preflight package'
      );
    }
    assert.equal(
      String(idObj.wasmDecompressedSha256 || '').toLowerCase(),
      preflight.hashes.wasmDecompressedSha256.toLowerCase(),
      'Plain-text log GODOTCSX_PACKAGE_IDENTITY wasmDecompressedSha256 does not match preflight package'
    );
    assert.equal(
      String(idObj.pckSha256 || '').toLowerCase(),
      preflight.hashes.pckSha256.toLowerCase(),
      'Plain-text log GODOTCSX_PACKAGE_IDENTITY pckSha256 does not match preflight package'
    );
    if (preflight.audioAsset && preflight.audioAsset.present) {
      assert.equal(
        String(idObj.audioAssetSha256 || '').toLowerCase(),
        preflight.audioAsset.sha256.toLowerCase(),
        'Plain-text log GODOTCSX_PACKAGE_IDENTITY audioAssetSha256 does not match preflight package'
      );
    }
    assert.equal(idObj.variant, preflight.variant, `Plain-text log variant '${idObj.variant}' mismatches preflight '${preflight.variant}'`);
    assert.equal(
      idObj.moduleProfile || 'default',
      preflight.moduleProfile,
      `Plain-text log moduleProfile '${idObj.moduleProfile}' mismatches preflight '${preflight.moduleProfile}'`
    );

    // Reject explicit conflicting packageFingerprint in sidecar or CLI overrides!
    assertNoConflict('sourcePackageFingerprint', sidecarMeta.sourcePackageFingerprint, overrides.packageFingerprint, { caseInsensitive: true });
    const explicitFp = overrides.packageFingerprint || sidecarMeta.sourcePackageFingerprint || null;
    if (explicitFp) {
      assert.equal(
        String(explicitFp).toLowerCase(),
        preflight.packageFingerprint.toLowerCase(),
        'Explicit sourcePackageFingerprint does not match preflight package'
      );
    }

    // Check contradictions on capturedAt, platform, baseLibVersion, and runId (never synthesize Date.now()!).
    assertNoConflict('capturedAt', sidecarMeta.capturedAt, overrides.capturedAt);
    const resolvedCapturedAt = overrides.capturedAt || sidecarMeta.capturedAt || idObj.bootedAt || null;
    assert(
      typeof resolvedCapturedAt === 'string' && !Number.isNaN(Date.parse(resolvedCapturedAt)),
      'Plain-text import requires a valid capturedAt timestamp from capture sidecar, --captured-at, or GODOTCSX_PACKAGE_IDENTITY.bootedAt (refusing to default to import time)'
    );
    if (idObj.bootedAt && !Number.isNaN(Date.parse(idObj.bootedAt))) {
      assert(
        Date.parse(resolvedCapturedAt) >= Date.parse(idObj.bootedAt) - 5000,
        `capturedAt (${resolvedCapturedAt}) predates runtime GODOTCSX_PACKAGE_IDENTITY.bootedAt (${idObj.bootedAt})`
      );
    }

    assertNoConflict('platform', sidecarMeta.platform, overrides.platform, { caseInsensitive: true });
    assertNoConflict('platform', idObj.platform, overrides.platform || sidecarMeta.platform, { caseInsensitive: true });
    const resolvedPlatform = overrides.platform || sidecarMeta.platform || idObj.platform || null;

    assertNoConflict('baseLibVersion', sidecarMeta.baseLibVersion, overrides.baseLibVersion);
    assertNoConflict('baseLibVersion', idObj.sdkVersion, overrides.baseLibVersion || sidecarMeta.baseLibVersion);
    const resolvedBaseLib = overrides.baseLibVersion || sidecarMeta.baseLibVersion || idObj.sdkVersion || null;

    const diagSessions = parseDiagHookSession(rawLines);
    assert(diagSessions.length <= 1, `Cross-session log splicing detected: found ${diagSessions.length} GODOTCSX_DIAG_HOOK_READY sessions`);
    const diagSession = diagSessions[0] || null;
    assertNoConflict('runId', sidecarMeta.runId, overrides.runId);
    if (diagSession) {
      assertNoConflict('runId', diagSession, overrides.runId || sidecarMeta.runId);
    }
    const resolvedRunId = overrides.runId || sidecarMeta.runId || diagSession || idObj.sessionId;
    assert(typeof resolvedRunId === 'string' && resolvedRunId.trim().length > 0, 'Missing verifiable session runId');

    packageBindingSource = resolvedMetaPath && sidecarMeta.rawLogSha256
      ? 'runtime-package-identity+bound-sidecar'
      : 'runtime-package-identity';

    envelope = {
      schema: 2,
      ...sidecarMeta,
      targetEnvironment,
      sourcePackageFingerprint: preflight.packageFingerprint,
      wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
      pckSha256: preflight.hashes.pckSha256,
      variant: preflight.variant,
      moduleProfile: preflight.moduleProfile,
      capturedAt: resolvedCapturedAt,
      runId: resolvedRunId,
      platform: resolvedPlatform,
      baseLibVersion: resolvedBaseLib,
      devtoolsVersion: overrides.devtoolsVersion || sidecarMeta.devtoolsVersion || null,
      packageBindingSource,
      lines: rawLines,
    };
    if (envelope.kind === 'wechat-capture-sidecar') delete envelope.kind;
    delete envelope.requireRuntimeIdentity;
  }

  if (typeof overrides.platformMemoryMB === 'number' && Number.isFinite(overrides.platformMemoryMB)) {
    envelope.platformMemoryMB = overrides.platformMemoryMB;
  }

  if (overrides.os || overrides.osVersion || overrides.model || overrides.wechatVersion || (overrides.iosHighPerf !== null && overrides.iosHighPerf !== undefined)) {
    const baseDevice = (envelope.deviceInfo && typeof envelope.deviceInfo === 'object') ? { ...envelope.deviceInfo } : {};
    assertNoConflict('deviceInfo.os', baseDevice.os, overrides.os, { caseInsensitive: true });
    if (overrides.os) baseDevice.os = overrides.os;
    if (overrides.osVersion) baseDevice.osVersion = overrides.osVersion;
    if (overrides.model) baseDevice.model = overrides.model;
    if (overrides.wechatVersion) baseDevice.wechatVersion = overrides.wechatVersion;
    if (overrides.iosHighPerf === 'on' || overrides.iosHighPerf === true) {
      if (baseDevice.iosHighPerformanceMode === false) {
        assert.fail('Contradictory override for deviceInfo.iosHighPerformanceMode: source has false vs override true');
      }
      baseDevice.iosHighPerformanceMode = true;
    } else if (overrides.iosHighPerf === 'off' || overrides.iosHighPerf === false) {
      if (baseDevice.iosHighPerformanceMode === true) {
        assert.fail('Contradictory override for deviceInfo.iosHighPerformanceMode: source has true vs override false');
      }
      baseDevice.iosHighPerformanceMode = false;
    }
    envelope.deviceInfo = baseDevice;
  }

  if (overrides.touchSource) {
    assertNoConflict('touchEvidence.source', envelope.touchEvidence?.source, overrides.touchSource);
    envelope.touchEvidence = { ...(envelope.touchEvidence || {}), source: overrides.touchSource };
  }
  if (overrides.lifecycleSource) {
    assertNoConflict('lifecycleEvidence.source', envelope.lifecycleEvidence?.source, overrides.lifecycleSource);
    envelope.lifecycleEvidence = { ...(envelope.lifecycleEvidence || {}), source: overrides.lifecycleSource };
  }
  const importNowMs = Date.now();
  const envelopeRawLines = Array.isArray(envelope.lines)
    ? envelope.lines.map(String)
    : (Array.isArray(envelope.records) ? envelope.records.map(r => String(r?.text ?? r)) : []);
  const envelopeParsedAudio = parseAudioTimeline(envelopeRawLines);
  const isManualPanelEnvelope = envelope.kind === 'manual-acceptance-panel-export'
    || envelopeParsedAudio.panelReadyMarkers.length > 0;

  if (overrides.audibleSource !== null && overrides.audibleSource !== undefined) {
    assert.equal(
      String(overrides.audibleSource).trim(),
      'operator-statement',
      `Invalid --audible-source '${overrides.audibleSource}': only 'operator-statement' is supported`
    );
    // R10: Explicit operator-statement entry is ONLY allowed when the raw record has NO on-screen button conclusion
    // (no GODOTCSX_OPERATOR_AUDIBLE marker and panelChecklist.audibleDecision === 'pending').
    const existingDecision = envelope.panelChecklist && envelope.panelChecklist.audibleDecision;
    const existingAudible = (envelope.audibleConfirmation && typeof envelope.audibleConfirmation === 'object')
      ? envelope.audibleConfirmation
      : null;
    if (
      envelopeParsedAudio.operatorAudibleEvents.length > 0
      || (existingDecision !== undefined && existingDecision !== null && existingDecision !== 'pending')
      || (existingAudible && (existingAudible.operatorConfirmed === true || typeof existingAudible.heardAudio === 'boolean'))
    ) {
      assert.fail(
        'Refused --audible-source operator-statement: record already contains an on-screen panel button audible decision; on-screen button decision takes precedence.'
      );
    }
    assert.strictEqual(
      overrides.operatorConfirmed,
      true,
      '--audible-source operator-statement requires --operator-confirmed'
    );
    assert(
      overrides.heardAudio !== null && overrides.heardAudio !== undefined && String(overrides.heardAudio).trim().length > 0,
      '--audible-source operator-statement requires --heard-audio yes|no'
    );
    assert(
      typeof overrides.confirmedAt === 'string'
        && overrides.confirmedAt.trim().length > 0
        && !/^\s*<[^>]+>\s*$/.test(overrides.confirmedAt)
        && !Number.isNaN(Date.parse(overrides.confirmedAt)),
      '--audible-source operator-statement requires an explicit valid ISO-8601 --confirmed-at timestamp'
    );
    assert(
      typeof overrides.cueDescription === 'string'
        && overrides.cueDescription.trim().length > 0
        && !/^\s*<[^>]+>\s*$/.test(overrides.cueDescription),
      '--audible-source operator-statement requires a non-empty --cue-description'
    );
    const confirmedMs = Date.parse(overrides.confirmedAt);
    const capturedMs = Date.parse(envelope.capturedAt);
    assert(
      Number.isFinite(capturedMs) && confirmedMs >= capturedMs,
      `Operator statement --confirmed-at (${overrides.confirmedAt}) predates record capturedAt (${envelope.capturedAt})`
    );
    assert(
      confirmedMs <= importNowMs,
      `Operator statement --confirmed-at (${overrides.confirmedAt}) is later than import time (${new Date(importNowMs).toISOString()})`
    );
    const heard = parseBooleanFlag(overrides.heardAudio, '--heard-audio');
    envelope.audibleConfirmation = {
      heardAudio: heard,
      operatorConfirmed: true,
      confirmedAt: overrides.confirmedAt.trim(),
      cueDescription: overrides.cueDescription.trim(),
      source: 'operator-statement',
    };
  } else if (overrides.heardAudio !== null && overrides.heardAudio !== undefined) {
    const heard = parseBooleanFlag(overrides.heardAudio, '--heard-audio');
    const existingAudible = (envelope.audibleConfirmation && typeof envelope.audibleConfirmation === 'object')
      ? envelope.audibleConfirmation
      : null;
    // R7: Refuse any CLI --heard-audio override that contradicts an existing sidecar or JSON audibleConfirmation!
    if (existingAudible && typeof existingAudible.heardAudio === 'boolean' && existingAudible.heardAudio !== heard) {
      assert.fail(
        `Contradictory override for 'audibleConfirmation.heardAudio': source/sidecar has '${existingAudible.heardAudio}' vs override '${heard}'`
      );
    }
    if (existingAudible && existingAudible.cueDescription && overrides.cueDescription) {
      assertNoConflict('audibleConfirmation.cueDescription', existingAudible.cueDescription, overrides.cueDescription);
    }
    // Preserve exact default rejection for pending manual acceptance panel exports when --audible-source operator-statement is NOT passed.
    if (!isManualPanelEnvelope || existingAudible) {
      envelope.audibleConfirmation = {
        ...(existingAudible || {}),
        heardAudio: heard,
        operatorConfirmed: Boolean(overrides.operatorConfirmed || (existingAudible && existingAudible.operatorConfirmed)),
        confirmedAt: overrides.confirmedAt || (existingAudible && existingAudible.confirmedAt) || envelope.capturedAt,
        cueDescription: overrides.cueDescription || (existingAudible && existingAudible.cueDescription) || null,
      };
    }
  }

  const verified = verifyWeChatRuntimeLog({
    logInput: envelope,
    preflight,
    targetEnvironment,
    referenceTimeMs: importNowMs,
  });

  // Normalize audibleConfirmation.source on sourceEnvelope for panel-button exports (including pre-R10 archives)
  // without mutating raw lines/records or raw file on disk.
  if (verified.audibleConfirmation && envelope.audibleConfirmation && !envelope.audibleConfirmation.source && verified.audibleConfirmation.source) {
    envelope.audibleConfirmation = {
      ...envelope.audibleConfirmation,
      source: verified.audibleConfirmation.source,
    };
  }

  // Preserve a clean, redacted sourceEnvelope so summarizeImportedEvidence ALWAYS re-verifies source evidence (kills metadata-only & tampered summaries!).
  const sourceEnvelope = JSON.parse(redactSensitiveText(JSON.stringify(envelope)));

  const bundle = {
    schema: 2,
    kind: 'wechat-imported-verified-evidence',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    importInfo: {
      importedAt: new Date(importNowMs).toISOString(),
      rawFile: redactSensitiveText(resolvedRaw),
      rawLogSha256,
      rawLogUnmodified: true,
      rawInputFormat,
      packageBindingSource,
      chunkTransferInfo,
      metaSidecarFile: resolvedMetaPath ? redactSensitiveText(resolvedMetaPath) : null,
    },
    audibleConfirmation: verified.audibleConfirmation || null,
    verdicts: {
      bootStatus: verified.bootStatus,
      touchStatus: verified.touchStatus,
      resumeStatus: verified.resumeStatus,
      godotMixerAudioStatus: verified.godotMixerAudioStatus,
      wechatHostAudioApiCallStatus: verified.wechatHostAudioApiCallStatus,
      wechatHostAudioCallbackStatus: verified.wechatHostAudioCallbackStatus,
      wechatHostAudioProgressStatus: verified.wechatHostAudioProgressStatus,
      wechatHostAudioApiStatus: verified.wechatHostAudioApiStatus,
      firstTriggerTimingStatus: verified.firstTriggerTimingStatus,
      audibleHumanConfirmationStatus: verified.audibleHumanConfirmationStatus,
      audibleConfirmationSource: verified.audibleConfirmationSource || null,
    },
    humanOnlyConfirmationItems: HUMAN_ONLY_CONFIRMATION_ITEMS,
    sourceEnvelope,
    verified,
  };

  if (outputPath) {
    const resolvedOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  }

  // R5: Verify raw input file remained 100% unmodified AFTER writing --output!
  assert.equal(sha256(fs.readFileSync(resolvedRaw)), rawLogSha256, 'Raw evidence file changed unexpectedly during import/output write');

  return bundle;
}

function classifyEvidenceSlot(verifiedRecord) {
  assert(verifiedRecord && typeof verifiedRecord === 'object', 'Invalid verified evidence record');
  const target = verifiedRecord.targetEnvironment;
  assert(VALID_TARGET_ENVIRONMENTS.includes(target), `Unknown targetEnvironment in verified record: ${target}`);
  if (target === 'android-device') return 'androidDevice';
  if (target === 'ios-high-perf-on') return 'iosHighPerfOn';
  if (target === 'ios-high-perf-off') return 'iosHighPerfOff';
  const kind = String(verifiedRecord.captureKind || 'standard');
  const isEventInjection = kind === 'diagnostic-copy-event-injection-probe'
    || verifiedRecord.touchStatus === 'event_injection_passed'
    || verifiedRecord.wechatHostAudioApiStatus === 'event_injection_passed';
  if (isEventInjection) return 'wechatDevToolsEventInjection';
  if (kind.startsWith('diagnostic')) return 'wechatDevToolsDiagnosticBoot';
  return 'wechatDevToolsManual';
}

function computeSlotOverallStatus(verdicts, slot) {
  assert(verdicts && typeof verdicts === 'object', 'verdicts object is required');
  const capabilityValues = [
    verdicts.bootStatus,
    verdicts.touchStatus,
    verdicts.resumeStatus,
    verdicts.wechatHostAudioApiCallStatus,
    verdicts.wechatHostAudioCallbackStatus,
    verdicts.wechatHostAudioProgressStatus,
    verdicts.wechatHostAudioApiStatus,
    verdicts.audibleHumanConfirmationStatus,
  ];
  // P2 #1: If ANY required/evaluated capability is explicitly 'failed' (e.g. operator recorded 'heardAudio=no'),
  // the environment overall status MUST be 'failed' and NEVER 'passed'.
  if (capabilityValues.some(v => v === 'failed')) {
    return 'failed';
  }
  if (slot === 'wechatDevToolsDiagnosticBoot') {
    return verdicts.bootStatus === 'passed' ? 'passed' : 'failed';
  }
  if (slot === 'wechatDevToolsEventInjection') {
    const allInjOk = verdicts.bootStatus === 'passed'
      && verdicts.touchStatus === 'event_injection_passed'
      && verdicts.resumeStatus === 'event_injection_passed'
      && verdicts.wechatHostAudioApiCallStatus === 'passed'
      && verdicts.wechatHostAudioCallbackStatus === 'passed'
      && verdicts.wechatHostAudioProgressStatus === 'passed';
    return allInjOk ? 'passed' : 'failed';
  }
  // Manual IDE & physical device slots require all interactive, host audio, and human audible capabilities to pass.
  const fullManualPassed = verdicts.bootStatus === 'passed'
    && verdicts.touchStatus === 'passed'
    && verdicts.resumeStatus === 'passed'
    && verdicts.wechatHostAudioApiCallStatus === 'passed'
    && verdicts.wechatHostAudioCallbackStatus === 'passed'
    && verdicts.wechatHostAudioProgressStatus === 'passed'
    && verdicts.audibleHumanConfirmationStatus === 'confirmed';
  return fullManualPassed ? 'passed' : 'blocked';
}

function summarizeImportedEvidence({ preflight, packageDir = null, verifiedInputs }) {
  verifyPreflightAgainstPackage(preflight, { packageDir });
  assert(Array.isArray(verifiedInputs), 'verifiedInputs must be an array');

  const slots = {
    wechatDevToolsDiagnosticBoot: null,
    wechatDevToolsEventInjection: null,
    wechatDevToolsManual: null,
    androidDevice: null,
    iosHighPerfOn: null,
    iosHighPerfOff: null,
  };

  const seenRunIds = new Map();
  const seenSessionIds = new Map();
  const seenRawHashes = new Set();

  for (let i = 0; i < verifiedInputs.length; i++) {
    const item = verifiedInputs[i];
    // R1: Reject bare conclusion/metadata-only objects that lack raw-log provenance and re-verifiable source evidence!
    assert(
      item && typeof item === 'object' && item.kind === 'wechat-imported-verified-evidence',
      `Input #${i} rejected: summarize requires verified import bundles (kind='wechat-imported-verified-evidence') with rawLogSha256 and sourceEnvelope; metadata-only summaries are forbidden`
    );
    const rawHash = item.importInfo && item.importInfo.rawLogSha256;
    assert(
      typeof rawHash === 'string' && /^[0-9a-f]{64}$/i.test(rawHash),
      `Input #${i} rejected: missing valid 64-hex importInfo.rawLogSha256`
    );
    const lowerHash = rawHash.toLowerCase();
    // R9: Re-read the original raw file on disk, verify its SHA-256 matches rawLogSha256,
    // AND verify sourceEnvelope was derived from that exact unmodified original file!
    const rawFileRef = item.importInfo && item.importInfo.rawFile;
    assert(
      typeof rawFileRef === 'string' && rawFileRef.trim().length > 0 && !rawFileRef.includes('[REDACTED'),
      `Input #${i} rejected: missing verifiable importInfo.rawFile path on disk`
    );
    const resolvedRawFile = path.resolve(rawFileRef);
    assert(
      fs.existsSync(resolvedRawFile) && fs.statSync(resolvedRawFile).isFile(),
      `Input #${i} rejected: original raw file not found on disk (${redactSensitiveText(resolvedRawFile)})`
    );
    const diskRawBytes = fs.readFileSync(resolvedRawFile);
    const diskRawSha256 = sha256(diskRawBytes);
    assert.equal(
      diskRawSha256,
      lowerHash,
      `Input #${i} rejected: rawLogSha256 (${lowerHash}) does not match current original file on disk (${diskRawSha256})`
    );
    assert(
      item.sourceEnvelope && typeof item.sourceEnvelope === 'object'
        && ((Array.isArray(item.sourceEnvelope.lines) && item.sourceEnvelope.lines.length > 0)
          || (Array.isArray(item.sourceEnvelope.records) && item.sourceEnvelope.records.length > 0)),
      `Input #${i} rejected: missing re-verifiable sourceEnvelope console lines/records`
    );
    const diskRawText = diskRawBytes.toString('utf8').replace(/^\uFEFF/, '');
    const diskTrimmed = diskRawText.trim();
    const envLines = Array.isArray(item.sourceEnvelope.lines)
      ? item.sourceEnvelope.lines.map(String)
      : (Array.isArray(item.sourceEnvelope.records) ? item.sourceEnvelope.records.map(r => String(r?.text ?? r)) : []);
    if (item.importInfo.rawInputFormat === 'chunked-compressed' || diskRawText.includes('<<<GODOTCSX_ACCEPTANCE_CHUNK')) {
      const decodedDisk = decodeAcceptancePanelChunkedText(diskRawText);
      const diskParsed = decodedDisk.envelope;
      const diskLines = diskParsed.lines.map(l => redactSensitiveText(String(l)));
      assert(diskLines.length > 0, `Input #${i} rejected: decoded chunked raw file contains no lines`);
      assert.deepEqual(
        envLines,
        diskLines,
        `Input #${i} rejected: sourceEnvelope lines do not match decoded chunked raw file on disk`
      );
      for (const provKey of ['sourcePackageFingerprint', 'runId', 'capturedAt', 'targetEnvironment', 'kind']) {
        if (diskParsed[provKey] !== undefined && diskParsed[provKey] !== null) {
          assert.equal(
            item.sourceEnvelope[provKey],
            redactSensitiveText(String(diskParsed[provKey])),
            `Input #${i} rejected: sourceEnvelope.${provKey} disagrees with decoded chunked raw file`
          );
        }
      }
      if (diskParsed.panelChecklist && diskParsed.panelChecklist.audibleDecision !== undefined) {
        assert.equal(
          item.sourceEnvelope.panelChecklist?.audibleDecision,
          diskParsed.panelChecklist.audibleDecision,
          `Input #${i} rejected: sourceEnvelope.panelChecklist.audibleDecision disagrees with decoded chunked raw file`
        );
      }
    } else if (item.importInfo.rawInputFormat === 'json' || diskTrimmed.startsWith('{')) {
      let diskParsed;
      try { diskParsed = JSON.parse(diskTrimmed); } catch (err) {
        assert.fail(`Input #${i} rejected: original JSON raw file is unreadable: ${err.message}`);
      }
      assert(diskParsed && typeof diskParsed === 'object' && !Array.isArray(diskParsed), `Input #${i} rejected: original JSON raw file is not an object`);
      const diskLines = Array.isArray(diskParsed.lines)
        ? diskParsed.lines.map(l => redactSensitiveText(String(l)))
        : (Array.isArray(diskParsed.records)
          ? diskParsed.records.map(r => redactSensitiveText(String(r?.text ?? r)))
          : (typeof diskParsed.rawLog === 'string'
            ? diskParsed.rawLog.split(/\r?\n/).map(l => redactSensitiveText(l.trim())).filter(Boolean)
            : []));
      assert(diskLines.length > 0, `Input #${i} rejected: original JSON raw file contains no lines/records`);
      assert.deepEqual(
        envLines,
        diskLines,
        `Input #${i} rejected: sourceEnvelope lines do not match original raw JSON file on disk`
      );
      if (Array.isArray(diskParsed.records)) {
        assert(Array.isArray(item.sourceEnvelope.records), `Input #${i} rejected: sourceEnvelope missing records present in original raw JSON`);
        assert.equal(item.sourceEnvelope.records.length, diskParsed.records.length, `Input #${i} rejected: sourceEnvelope records length differs from original raw JSON`);
        for (let rIdx = 0; rIdx < diskParsed.records.length; rIdx++) {
          const dRec = diskParsed.records[rIdx];
          const eRec = item.sourceEnvelope.records[rIdx];
          if (dRec && typeof dRec === 'object') {
            assert.equal(String(eRec?.level ?? 'log'), String(dRec.level ?? 'log'), `Input #${i} rejected: sourceEnvelope records[${rIdx}].level differs from raw JSON`);
            assert.equal(String(eRec?.text ?? ''), redactSensitiveText(String(dRec.text ?? '')), `Input #${i} rejected: sourceEnvelope records[${rIdx}].text differs from raw JSON`);
            assert.equal(eRec?.t ?? null, dRec.t ?? null, `Input #${i} rejected: sourceEnvelope records[${rIdx}].t differs from raw JSON`);
            assert.equal(eRec?.tMono ?? null, dRec.tMono ?? null, `Input #${i} rejected: sourceEnvelope records[${rIdx}].tMono differs from raw JSON`);
          }
        }
      }
      for (const provKey of ['sourcePackageFingerprint', 'runId', 'capturedAt', 'targetEnvironment', 'kind']) {
        if (diskParsed[provKey] !== undefined && diskParsed[provKey] !== null) {
          assert.equal(
            item.sourceEnvelope[provKey],
            redactSensitiveText(String(diskParsed[provKey])),
            `Input #${i} rejected: sourceEnvelope.${provKey} disagrees with original raw JSON`
          );
        }
      }
    } else {
      const diskLines = diskRawText.split(/\r?\n/).map(l => redactSensitiveText(l.trim())).filter(Boolean);
      assert(diskLines.length > 0, `Input #${i} rejected: original plain-text raw file is empty`);
      assert.deepEqual(
        envLines,
        diskLines,
        `Input #${i} rejected: sourceEnvelope lines do not match original plain-text raw file on disk`
      );
    }
    if (item.importInfo.metaSidecarFile) {
      const resolvedMeta = path.resolve(item.importInfo.metaSidecarFile);
      assert(
        fs.existsSync(resolvedMeta) && fs.statSync(resolvedMeta).isFile(),
        `Input #${i} rejected: meta sidecar file not found on disk (${redactSensitiveText(resolvedMeta)})`
      );
      const diskSidecar = readJson(resolvedMeta);
      if (diskSidecar.rawLogSha256) {
        assert.equal(
          String(diskSidecar.rawLogSha256).toLowerCase(),
          diskRawSha256,
          `Input #${i} rejected: meta sidecar rawLogSha256 disagrees with raw file on disk`
        );
      }
    }

    const claimed = item.verified;
    assert(claimed && typeof claimed === 'object', `Input #${i} missing verified record`);
    assert.equal(claimed.status, 'passed', `Input #${i} is not passed (status=${claimed.status})`);

    // Strip any untrusted requireRuntimeIdentity before re-verification (R6).
    const cleanEnvelope = { ...item.sourceEnvelope };
    delete cleanEnvelope.requireRuntimeIdentity;

    // Re-verify the underlying raw sourceEnvelope directly against preflight so tampered conclusions can NEVER pass!
    const importRefMs = item.importInfo && item.importInfo.importedAt && !Number.isNaN(Date.parse(item.importInfo.importedAt))
      ? Date.parse(item.importInfo.importedAt)
      : Date.now();
    const reverified = verifyWeChatRuntimeLog({
      logInput: cleanEnvelope,
      preflight,
      targetEnvironment: claimed.targetEnvironment,
      referenceTimeMs: importRefMs,
    });

    for (const key of [
      'targetEnvironment',
      'captureKind',
      'runId',
      'sourcePackageFingerprint',
      'bootStatus',
      'touchStatus',
      'resumeStatus',
      'godotMixerAudioStatus',
      'wechatHostAudioApiCallStatus',
      'wechatHostAudioCallbackStatus',
      'wechatHostAudioProgressStatus',
      'wechatHostAudioApiStatus',
      'firstTriggerTimingStatus',
      'audibleHumanConfirmationStatus',
      'audibleConfirmationSource',
    ]) {
      if (claimed[key] !== undefined) {
        assert.equal(
          claimed[key],
          reverified[key],
          `Tampered or inconsistent summary input #${i}: claimed verified.${key}='${claimed[key]}' disagrees with re-verified '${reverified[key]}'`
        );
      }
      if (item.verdicts && item.verdicts[key] !== undefined) {
        assert.equal(
          item.verdicts[key],
          reverified[key],
          `Tampered or inconsistent summary input #${i}: claimed verdicts.${key}='${item.verdicts[key]}' disagrees with re-verified '${reverified[key]}'`
        );
      }
    }

    // 1. Reject mixing different packages!
    assert.equal(
      String(reverified.sourcePackageFingerprint || '').toLowerCase(),
      preflight.packageFingerprint.toLowerCase(),
      `Refused mixed-package evidence at input #${i}: fingerprint '${reverified.sourcePackageFingerprint}' != preflight '${preflight.packageFingerprint}'`
    );
    assert.equal(
      String(reverified.wasmDecompressedSha256 || '').toLowerCase(),
      preflight.hashes.wasmDecompressedSha256.toLowerCase(),
      `Refused mixed-WASM evidence at input #${i}`
    );
    assert.equal(
      String(reverified.pckSha256 || '').toLowerCase(),
      preflight.hashes.pckSha256.toLowerCase(),
      `Refused mixed-PCK evidence at input #${i}`
    );

    // 2. Validate physical device mode consistency.
    if (reverified.targetEnvironment === 'ios-high-perf-on') {
      assert.strictEqual(reverified.deviceInfo?.iosHighPerformanceMode, true, `Input #${i} claims ios-high-perf-on without iosHighPerformanceMode=true`);
    } else if (reverified.targetEnvironment === 'ios-high-perf-off') {
      assert.strictEqual(reverified.deviceInfo?.iosHighPerformanceMode, false, `Input #${i} claims ios-high-perf-off without iosHighPerformanceMode=false`);
    } else if (reverified.targetEnvironment === 'android-device') {
      assert(/^android$/i.test(String(reverified.deviceInfo?.os || '')), `Input #${i} claims android-device without Android OS`);
    }

    // 3. Reject duplicate/conflicting sessions or mixing two devices/rounds into the same slot!
    const slot = classifyEvidenceSlot(reverified);
    if (slots[slot] !== null) {
      assert.fail(
        `Refused mixing multiple sessions/devices/rounds into slot '${slot}': existing runId='${slots[slot].runId}', duplicate runId='${reverified.runId}'`
      );
    }
    if (reverified.runId) {
      if (seenRunIds.has(reverified.runId)) {
        assert.fail(
          `Refused duplicate session runId '${reverified.runId}' reused across slots '${seenRunIds.get(reverified.runId)}' and '${slot}'`
        );
      }
      seenRunIds.set(reverified.runId, slot);
    }
    const runtimeSessionId = reverified.packageIdentity && reverified.packageIdentity.sessionId;
    if (runtimeSessionId) {
      if (seenSessionIds.has(runtimeSessionId)) {
        assert.fail(
          `Refused duplicate runtime sessionId '${runtimeSessionId}' reused across slots '${seenSessionIds.get(runtimeSessionId)}' and '${slot}'`
        );
      }
      seenSessionIds.set(runtimeSessionId, slot);
    }
    if (seenRawHashes.has(lowerHash)) {
      assert.fail(`Refused duplicate raw log hash '${lowerHash}' reused across multiple slots`);
    }
    seenRawHashes.add(lowerHash);

    const slotVerdicts = {
      bootStatus: reverified.bootStatus,
      touchStatus: reverified.touchStatus,
      resumeStatus: reverified.resumeStatus,
      godotMixerAudioStatus: reverified.godotMixerAudioStatus,
      wechatHostAudioApiCallStatus: reverified.wechatHostAudioApiCallStatus,
      wechatHostAudioCallbackStatus: reverified.wechatHostAudioCallbackStatus,
      wechatHostAudioProgressStatus: reverified.wechatHostAudioProgressStatus,
      wechatHostAudioApiStatus: reverified.wechatHostAudioApiStatus,
      firstTriggerTimingStatus: reverified.firstTriggerTimingStatus,
      audibleHumanConfirmationStatus: reverified.audibleHumanConfirmationStatus,
      audibleConfirmationSource: reverified.audibleConfirmationSource || null,
    };
    const slotOverallStatus = computeSlotOverallStatus(slotVerdicts, slot);

    slots[slot] = {
      status: slotOverallStatus,
      evidenceAccepted: true,
      runId: reverified.runId,
      runtimeSessionId: runtimeSessionId || null,
      capturedAt: reverified.capturedAt,
      targetEnvironment: reverified.targetEnvironment,
      captureKind: reverified.captureKind,
      devtoolsVersion: reverified.devtoolsVersion || null,
      baseLibVersion: reverified.baseLibVersion || null,
      deviceInfo: reverified.deviceInfo || null,
      rawLogSha256: lowerHash,
      packageBindingSource: item.importInfo.packageBindingSource || null,
      audibleConfirmationSource: reverified.audibleConfirmationSource || null,
      audibleConfirmation: reverified.audibleConfirmation || null,
      verdicts: slotVerdicts,
      manualChecklistGaps: reverified.manualChecklistGaps || [],
      audioDriver: reverified.audioDriver || null,
      firstTriggerTimingStatus: reverified.firstTriggerTimingStatus,
      firstTriggerApiLatencyMs: reverified.firstTriggerApiLatencyMs ?? null,
      hostAudioFirstTriggerLatencyMs: reverified.firstTriggerApiLatencyMs ?? null,
      retriggerApiLatencyMs: reverified.retriggerApiLatencyMs ?? null,
      memoryBaselineMB: reverified.memoryBaselineMB ?? null,
      memoryPeriodicPeakMB: reverified.memoryPeriodicPeakMB ?? null,
      peakWasmMemoryMB: reverified.peakWasmMemoryMB ?? null,
      platformMemoryMB: reverified.platformMemoryMB ?? null,
    };
  }

  const missingOrBlocked = [];
  for (const [slotName, label] of [
    ['wechatDevToolsManual', 'WeChat DevTools manual interactive touch/resume/audio session'],
    ['androidDevice', 'Physical Android device WeChat MiniGame session'],
    ['iosHighPerfOn', 'Physical iOS device (High-Performance Mode ON) session'],
    ['iosHighPerfOff', 'Physical iOS device (High-Performance Mode OFF) session'],
  ]) {
    if (!slots[slotName]) {
      missingOrBlocked.push({ slot: slotName, status: 'blocked', reason: `No verified capture imported for ${label}.` });
    }
  }

  return {
    schema: 2,
    kind: 'wechat-multi-environment-evidence-summary',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    summarizedAt: new Date().toISOString(),
    packageFingerprint: preflight.packageFingerprint,
    runtimePayloadFingerprint: preflight.runtimePayloadFingerprint || null,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant: preflight.variant,
    moduleProfile: preflight.moduleProfile,
    importedCount: verifiedInputs.length,
    sourceEvidenceReverified: true,
    environments: slots,
    missingOrBlocked,
    humanOnlyConfirmationItems: HUMAN_ONLY_CONFIRMATION_ITEMS,
  };
}

function main() {
  const { command, opts } = parseImportCliArgs(process.argv.slice(2));
  if (!command || opts.help) {
    console.log([
      'Usage: node stage0/minigame/import-wechat-evidence.cjs <create-sidecar|import|summarize> [options]',
      '',
      'Create a capture-time sidecar JSON bound to rawLogSha256 + GODOTCSX_PACKAGE_IDENTITY:',
      '  create-sidecar --preflight <preflight.json> --raw <raw.txt> --target <env> --output <sidecar.json> [device/audible flags]',
      '',
      'Zero-edit evidence import (keeps raw console .txt/.log or .json completely unmodified; refuses --output collisions):',
      '  import --preflight <preflight.json> --raw <raw.txt|raw.json> --target <wechat-devtools|android-device|ios-high-perf-on|ios-high-perf-off> [--meta <meta.json>] [--output <out.json>]',
      '',
      'Multi-environment summary (re-verifies source evidence; rejects metadata-only inputs, mixed packages, duplicate sessions, or --output collisions):',
      '  summarize --preflight <preflight.json> --inputs <v1.json> [v2.json ...] [--output <summary.json>]',
    ].join('\n'));
    return;
  }

  assert(opts.preflight, '--preflight <preflight.json> is required');
  const resolvedPreflight = path.resolve(opts.preflight);
  const preflight = readJson(resolvedPreflight);

  const sharedOverrides = {
    targetEnvironment: opts.target,
    runId: opts.runId,
    capturedAt: opts.capturedAt,
    devtoolsVersion: opts.devtoolsVersion,
    baseLibVersion: opts.baseLibVersion,
    platform: opts.platform,
    os: opts.os,
    osVersion: opts.osVersion,
    model: opts.model,
    wechatVersion: opts.wechatVersion,
    iosHighPerf: opts.iosHighPerf,
    touchSource: opts.touchSource,
    lifecycleSource: opts.lifecycleSource,
    heardAudio: opts.heardAudio,
    operatorConfirmed: opts.operatorConfirmed,
    audibleSource: opts.audibleSource,
    cueDescription: opts.cueDescription,
    confirmedAt: opts.confirmedAt,
    platformMemoryMB: opts.platformMemoryMB,
    packageFingerprint: opts.packageFingerprint,
  };

  if (command === 'create-sidecar') {
    assert(opts.raw, 'create-sidecar requires --raw <raw-console-txt>');
    assert(opts.target, 'create-sidecar requires --target <env>');
    const sidecar = createCaptureSidecar({
      preflight,
      preflightPath: resolvedPreflight,
      packageDir: opts.packageDir,
      rawFilePath: opts.raw,
      targetEnvironment: opts.target,
      outputPath: opts.output,
      overrides: sharedOverrides,
    });
    console.log(JSON.stringify(sidecar, null, 2));
    return;
  }

  if (command === 'import') {
    assert(opts.raw, 'import requires --raw <raw-console-or-json>');
    assert(opts.target, 'import requires --target <wechat-devtools|android-device|ios-high-perf-on|ios-high-perf-off>');
    const result = importRawWeChatEvidence({
      preflight,
      preflightPath: resolvedPreflight,
      packageDir: opts.packageDir,
      rawFilePath: opts.raw,
      targetEnvironment: opts.target,
      metaSidecarPath: opts.meta,
      outputPath: opts.output,
      overrides: sharedOverrides,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'summarize') {
    assertOutputDoesNotCollideWithInputs(opts.output, [
      { label: '--preflight', path: resolvedPreflight },
      ...opts.inputs.map((p, idx) => ({ label: `--inputs[${idx}]`, path: p })),
    ]);
    const loaded = opts.inputs.map(p => readJson(path.resolve(p)));
    const summary = summarizeImportedEvidence({ preflight, packageDir: opts.packageDir, verifiedInputs: loaded });
    if (opts.output) {
      fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.output), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  HUMAN_ONLY_CONFIRMATION_ITEMS,
  sameFileTarget,
  assertOutputDoesNotCollideWithInputs,
  createCaptureSidecar,
  importRawWeChatEvidence,
  classifyEvidenceSlot,
  computeSlotOverallStatus,
  summarizeImportedEvidence,
};
