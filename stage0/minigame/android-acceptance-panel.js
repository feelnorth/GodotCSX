'use strict';

// STAGE1-013 Android Real-Device QR Preview On-Screen Acceptance Panel (isolated preview copy ONLY).
// Features:
// - R1: Compact delta-encoded lossless payload + vendored fflate zlib/DEFLATE + SHA-256 + <= 8,000-char chunks
//       designed for WeChat clipboard -> File Transfer Assistant -> PC zero-edit import.
// - R3: Per-hook isolated installation (try assign -> defineProperty -> skip+log), never blocks game boot;
//       automatic degraded mode via wx.showActionSheet / wx.showModal when wx hooks are read-only/frozen/getter-only.
// - P2 #1: Monotonic clock unit calibration against Date.now() (handles WeChat real-device microsecond Performance.now).
// - P2 #2: Buttons fire on touchend inside the SAME button (prevents accidental triggers on bottom-edge Home swipe).
// - P2 #3: Dirty-only GL texture upload + 2D canvas redraw throttled to <= 4 Hz.
// - P2 #5: Offline RFC 8032 Ed25519 tweetnacl self-test logging exact load path on real devices.

const PANEL_SCHEMA = 3;
const COMPACT_EXPORT_KIND = 'manual-acceptance-panel-export-compact';
const CHUNK_FORMAT_VERSION = 1;
const MAX_CONSOLE_CHUNK_CHARS = 2000;
const MAX_FALLBACK_COPY_CHUNK_CHARS = 4500;
const MAX_CHUNK_CHARS = MAX_FALLBACK_COPY_CHUNK_CHARS;
const MAX_CHUNK_SLICE_CHARS = 4200;
const REDRAW_MIN_INTERVAL_MS = 250; // <= 4 redraws/sec
const DEFAULT_LEVEL_TABLE = ['log', 'info', 'warn', 'error', 'wx.onError', 'wx.onUnhandledRejection'];
const DEBUG_REQUIRED_BANNER = '请先点右上角 ··· 打开调试，否则无法导出记录';
const CANCEL_HINT_TEXT = '第6项：按住下半屏不放→按电源键锁屏，解锁后轻点空白（做3次同完第7项）';
const AUDIBLE_REQUIRED_MODAL_CONTENT = '请先点「听到了」或「没听到」，再点「导出记录」';

function roundMs(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : 0;
}

function redactExportText(text) {
  let out = String(text ?? '');
  out = out.replace(/\bwx[0-9a-f]{16}\b/gi, '[REDACTED_APPID]');
  out = out.replace(/\bo6z[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_ACCOUNT]');
  out = out.replace(/(WeappFileSystem[\\/])([^\\/]+)([\\/])/gi, '$1[REDACTED_ACCOUNT]$3');
  out = out.replace(/(User Data[\\/])([0-9a-f]{16,})([\\/])/gi, '$1[REDACTED_PROFILE]$3');
  out = out.replace(/("(?:openid|unionid|nickname|deviceId|serial|imei|token|ticket|access_token|session_key)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3');
  return out;
}

function detectEnableDebug(api) {
  try {
    const appBase = (api && typeof api.getAppBaseInfo === 'function' ? api.getAppBaseInfo() : null)
      || (api && typeof api.getSystemInfoSync === 'function' ? api.getSystemInfoSync() : null)
      || null;
    if (appBase && typeof appBase.enableDebug === 'boolean') {
      return appBase.enableDebug;
    }
  } catch {}
  return null;
}

function collectAllowedDeviceMetadata(api) {
  const deviceInfoRaw = (api && typeof api.getDeviceInfo === 'function' ? api.getDeviceInfo() : null)
    || (api && typeof api.getSystemInfoSync === 'function' ? api.getSystemInfoSync() : null)
    || {};
  const appBaseRaw = (api && typeof api.getAppBaseInfo === 'function' ? api.getAppBaseInfo() : null)
    || (api && typeof api.getSystemInfoSync === 'function' ? api.getSystemInfoSync() : null)
    || {};

  const platform = String(deviceInfoRaw.platform || 'unknown').toLowerCase();
  const systemStr = String(deviceInfoRaw.system || '').trim();
  let osName = 'Unknown';
  if (platform === 'android' || /^android/i.test(systemStr)) osName = 'Android';
  else if (platform === 'ios' || /^ios/i.test(systemStr)) osName = 'iOS';
  else if (platform === 'devtools') osName = 'DevTools';
  else if (systemStr) osName = systemStr.split(/\s+/)[0];

  const brand = String(deviceInfoRaw.brand || '').trim();
  const modelRaw = String(deviceInfoRaw.model || '').trim();
  let model = modelRaw || null;
  if (brand && modelRaw && !modelRaw.toLowerCase().startsWith(brand.toLowerCase())) {
    model = `${brand} ${modelRaw}`;
  }
  const wechatVersion = String(appBaseRaw.version || '').trim() || null;
  const baseLibVersion = String(appBaseRaw.SDKVersion || '').trim() || null;
  const osVersion = systemStr || null;

  return {
    platform,
    baseLibVersion,
    deviceInfo: platform === 'devtools' ? null : {
      os: osName,
      osVersion,
      model,
      wechatVersion,
    },
    displayDeviceSummary: platform === 'devtools'
      ? `DevTools | 基础库 ${baseLibVersion || '?'}`
      : `${osVersion || osName} | ${model || 'Android'} | 微信 ${wechatVersion || '?'} | 基础库 ${baseLibVersion || '?'}`,
  };
}

function parseKv(text) {
  const out = {};
  const re = /([a-zA-Z0-9_]+)=([^\s]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) out[m[1]] = m[2];
  return out;
}

// P2 #1: Monotonic clock calibrated against Date.now() so microsecond Performance.now() on real
// WeChat Android/iOS devices is converted accurately to milliseconds without wall/mono divergence.
function createCalibratedMonotonicClock(root, api, { onRescaleToUs = null, onCalibrated = null } = {}) {
  const dateNowFn = (root && root.Date && typeof root.Date.now === 'function')
    ? () => root.Date.now()
    : () => Date.now();
  let source = 'date.now-monotonic';
  let perfNowFn = null;
  if (root && root.performance && typeof root.performance.now === 'function') {
    source = 'performance.now';
    perfNowFn = () => root.performance.now();
  } else if (api && typeof api.getPerformance === 'function') {
    try {
      const wxPerf = api.getPerformance();
      if (wxPerf && typeof wxPerf.now === 'function') {
        source = 'wx.getPerformance.now';
        perfNowFn = () => wxPerf.now();
      }
    } catch {}
  }

  let divisor = 1;
  let rawUnit = 'ms';
  let calibrated = (source === 'date.now-monotonic');
  let method = calibrated ? 'date.now' : 'provisional-ms';
  let calibrationNotified = calibrated;
  const wallOrigin = dateNowFn();
  let perfOrigin = null;
  let lastElapsedMs = 0;

  if (perfNowFn) {
    try {
      const initialRaw = perfNowFn();
      if (Number.isFinite(initialRaw)) {
        perfOrigin = initialRaw;
        if (initialRaw > 1e13) {
          divisor = 1000;
          rawUnit = 'us';
          calibrated = true;
          calibrationNotified = true;
          method = 'magnitude-epoch-us';
        }
      }
    } catch {}
  }

  function notifyCalibratedIfNeeded() {
    if (calibrated && !calibrationNotified) {
      calibrationNotified = true;
      if (typeof onCalibrated === 'function') {
        try { onCalibrated(getInfo()); } catch {}
      }
    }
  }

  function elapsedMs() {
    if (!perfNowFn) {
      const e = Math.max(lastElapsedMs, dateNowFn() - wallOrigin);
      lastElapsedMs = e;
      return roundMs(e);
    }
    let raw;
    try { raw = perfNowFn(); } catch { raw = NaN; }
    if (!Number.isFinite(raw)) {
      const e = Math.max(lastElapsedMs, dateNowFn() - wallOrigin);
      lastElapsedMs = e;
      return roundMs(e);
    }
    if (perfOrigin === null) perfOrigin = raw;
    if (!calibrated) {
      if (raw > 1e13) {
        divisor = 1000;
        rawUnit = 'us';
        calibrated = true;
        method = 'magnitude-epoch-us';
        lastElapsedMs = lastElapsedMs / 1000;
        if (typeof onRescaleToUs === 'function') onRescaleToUs();
        notifyCalibratedIfNeeded();
      } else {
        const wallDelta = dateNowFn() - wallOrigin;
        const rawDelta = raw - perfOrigin;
        if (wallDelta >= 10 && rawDelta > 0) {
          const ratio = rawDelta / wallDelta;
          if (ratio >= 200) {
            divisor = 1000;
            rawUnit = 'us';
            calibrated = true;
            method = 'wall-clock-calibrated';
            lastElapsedMs = lastElapsedMs / 1000;
            if (typeof onRescaleToUs === 'function') onRescaleToUs();
            notifyCalibratedIfNeeded();
          } else if (ratio >= 0.2 && ratio <= 5) {
            divisor = 1;
            rawUnit = 'ms';
            calibrated = true;
            method = 'wall-clock-calibrated';
            notifyCalibratedIfNeeded();
          }
        }
      }
    }
    let e = Math.max(0, (raw - perfOrigin) / divisor);
    if (e < lastElapsedMs) e = lastElapsedMs;
    lastElapsedMs = e;
    return roundMs(e);
  }

  function getInfo() {
    return {
      source,
      rawUnit,
      outputUnit: 'ms',
      divisor,
      calibrated,
      method,
    };
  }

  return { elapsedMs, dateNow: dateNowFn, getInfo };
}

function loadVendoredFflate() {
  if (typeof globalThis !== 'undefined' && globalThis.__GODOTCSX_VENDOR_FFLATE__) {
    return globalThis.__GODOTCSX_VENDOR_FFLATE__;
  }
  if (typeof require === 'function') {
    for (const rel of ['./vendor/fflate-0.8.2.umd.min.js', '../vendor/fflate-0.8.2.umd.min.js']) {
      try {
        const mod = require(rel);
        if (mod && typeof mod.zlibSync === 'function') return mod;
      } catch {}
    }
  }
  throw new Error('Vendored fflate@0.8.2 compression library is unavailable');
}

function loadDataPatchRuntime(injected = null) {
  if (injected) return injected;
  if (typeof globalThis !== 'undefined' && globalThis.GodotCSXDataPatch) {
    return globalThis.GodotCSXDataPatch;
  }
  if (typeof require === 'function') {
    for (const rel of ['./data-patch-runtime.js', '../data-patch-runtime.js']) {
      try {
        const mod = require(rel);
        if (mod && typeof mod.sha256Hex === 'function') return mod;
      } catch {}
    }
  }
  return null;
}

function utf8EncodeBytes(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(++i);
      cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes).toString('base64');
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(triple >> 18) & 0x3f];
    out += alphabet[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? alphabet[triple & 0x3f] : '=';
  }
  return out;
}

function computeSha256Hex(bytes, dataPatchMod = null) {
  const dpr = loadDataPatchRuntime(dataPatchMod);
  if (dpr && typeof dpr.sha256Hex === 'function') return dpr.sha256Hex(bytes);
  if (typeof require === 'function') {
    try {
      const crypto = require('node:crypto');
      return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
    } catch {}
  }
  throw new Error('SHA-256 helper unavailable for acceptance export integrity hash');
}

function sliceBase64IntoAcceptanceChunks({
  sessionTag,
  fullSha256,
  b64,
  maxChunkChars,
  singleLine = false,
}) {
  const capLimit = singleLine ? MAX_CONSOLE_CHUNK_CHARS : MAX_FALLBACK_COPY_CHUNK_CHARS;
  const effectiveMax = Math.min(capLimit, Math.max(512, Number(maxChunkChars) || capLimit));
  const sep = singleLine ? '' : '\n';
  const sampleHeader = `<<<GODOTCSX_ACCEPTANCE_CHUNK v=${CHUNK_FORMAT_VERSION} session=${sessionTag} part=999/999 sha256=${fullSha256} encoding=zlib-b64>>>${sep}`;
  const sampleFooter = `${sep}<<<END_GODOTCSX_ACCEPTANCE_CHUNK part=999/999 sha256=${fullSha256}>>>`;
  const sliceCap = singleLine ? MAX_CONSOLE_CHUNK_CHARS : MAX_CHUNK_SLICE_CHARS;
  const sliceMax = Math.min(sliceCap, Math.max(128, effectiveMax - sampleHeader.length - sampleFooter.length));
  const totalChunks = Math.max(1, Math.ceil(b64.length / sliceMax));

  const chunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const part = i + 1;
    const slice = b64.slice(i * sliceMax, (i + 1) * sliceMax);
    const header = `<<<GODOTCSX_ACCEPTANCE_CHUNK v=${CHUNK_FORMAT_VERSION} session=${sessionTag} part=${part}/${totalChunks} sha256=${fullSha256} encoding=zlib-b64>>>`;
    const footer = `<<<END_GODOTCSX_ACCEPTANCE_CHUNK part=${part}/${totalChunks} sha256=${fullSha256}>>>`;
    const text = singleLine ? `${header}${slice}${footer}` : `${header}\n${slice}\n${footer}`;
    if (text.length > effectiveMax) {
      throw new Error(`Chunk ${part}/${totalChunks} length ${text.length} exceeded limit ${effectiveMax}`);
    }
    if (singleLine && (text.includes('\n') || text.includes('\r'))) {
      throw new Error(`Single-line console chunk ${part}/${totalChunks} unexpectedly contained a newline`);
    }
    chunks.push({ part, total: totalChunks, chars: text.length, text });
  }
  return {
    totalChunks,
    maxChunkChars: chunks.reduce((m, c) => Math.max(m, c.chars), 0),
    chunks,
    combinedText: chunks.map(c => c.text).join(singleLine ? '\n' : '\n\n'),
  };
}

// R1 + R9: Encode full acceptance payload into compact delta-encoded schema=3 JSON (zero duplicate lines),
// compress with vendored fflate zlibSync(level=9), compute full SHA-256, and slice into BOTH:
// - single-line vConsole chunks (<= 2,000 chars/line, zero embedded newlines), and
// - fallback copy chunks (<= 4,500 chars/chunk, or caller-specified <= 4,500 limit).
function encodeAcceptanceExportChunks(payload, {
  maxChunkChars = MAX_FALLBACK_COPY_CHUNK_CHARS,
  consoleMaxChunkChars = MAX_CONSOLE_CHUNK_CHARS,
  singleLine = false,
  fflate = null,
  dataPatchMod = null,
} = {}) {
  const rawRecords = Array.isArray(payload.records) ? payload.records : [];
  const levelTable = DEFAULT_LEVEL_TABLE.slice();
  const levelIdxMap = new Map(levelTable.map((l, i) => [l, i]));
  const t0 = rawRecords.length > 0 && typeof rawRecords[0].t === 'number' ? rawRecords[0].t : Date.now();
  const m0 = rawRecords.length > 0 && typeof rawRecords[0].tMono === 'number' ? rawRecords[0].tMono : 0;
  let prevT = t0;
  let prevM = m0;
  const compactRows = new Array(rawRecords.length);
  for (let i = 0; i < rawRecords.length; i++) {
    const rec = rawRecords[i];
    const lvl = String(rec.level || 'log');
    let li = levelIdxMap.get(lvl);
    if (li === undefined) {
      li = levelTable.length;
      levelTable.push(lvl);
      levelIdxMap.set(lvl, li);
    }
    const curT = typeof rec.t === 'number' ? rec.t : prevT;
    const curM = typeof rec.tMono === 'number' ? rec.tMono : prevM;
    const dt = curT - prevT;
    const dm = roundMs(curM - prevM);
    prevT = curT;
    prevM = curM;
    compactRows[i] = [li, dt, dm, String(rec.text ?? '')];
  }

  const compactObj = {
    schema: PANEL_SCHEMA,
    kind: COMPACT_EXPORT_KIND,
    targetEnvironment: payload.targetEnvironment,
    runId: payload.runId,
    capturedAt: payload.capturedAt,
    sourcePackageFingerprint: payload.sourcePackageFingerprint,
    runtimePayloadFingerprint: payload.runtimePayloadFingerprint,
    wasmDecompressedSha256: payload.wasmDecompressedSha256,
    pckSha256: payload.pckSha256,
    variant: payload.variant,
    moduleProfile: payload.moduleProfile,
    platform: payload.platform,
    baseLibVersion: payload.baseLibVersion,
    devtoolsVersion: payload.devtoolsVersion,
    deviceInfo: payload.deviceInfo,
    firstFrameMs: payload.firstFrameMs,
    queueFreeMs: payload.queueFreeMs,
    clockInfo: payload.clockInfo || null,
    hookStatus: payload.hookStatus || null,
    naclSelfTest: payload.naclSelfTest || null,
    audioEvidence: payload.audioEvidence,
    audibleConfirmation: payload.audibleConfirmation,
    touchEvidence: payload.touchEvidence,
    lifecycleEvidence: payload.lifecycleEvidence,
    startupEvidence: payload.startupEvidence,
    panelChecklist: payload.panelChecklist,
    recordCount: compactRows.length,
    lv: levelTable,
    t0,
    m0,
    r: compactRows,
  };

  const compactJson = JSON.stringify(compactObj);
  const compactBytes = utf8EncodeBytes(compactJson);
  const fullSha256 = computeSha256Hex(compactBytes, dataPatchMod);
  const fl = fflate || loadVendoredFflate();
  const compressed = fl.zlibSync(compactBytes, { level: 9 });
  const b64 = bytesToBase64(compressed);

  const sessionTag = String(payload.runId || 'unknown').replace(/\s+/g, '_');
  const primarySlice = sliceBase64IntoAcceptanceChunks({
    sessionTag,
    fullSha256,
    b64,
    maxChunkChars,
    singleLine,
  });
  const consoleSlice = singleLine
    ? primarySlice
    : sliceBase64IntoAcceptanceChunks({
      sessionTag,
      fullSha256,
      b64,
      maxChunkChars: consoleMaxChunkChars,
      singleLine: true,
    });

  return {
    schema: PANEL_SCHEMA,
    session: sessionTag,
    fullSha256,
    encoding: 'zlib-b64',
    uncompressedChars: compactJson.length,
    uncompressedBytes: compactBytes.length,
    compressedBytes: compressed.length,
    base64Chars: b64.length,
    totalChunks: primarySlice.totalChunks,
    maxChunkChars: primarySlice.maxChunkChars,
    chunks: primarySlice.chunks,
    combinedText: primarySlice.combinedText,
    consoleTotalChunks: consoleSlice.totalChunks,
    consoleMaxChunkChars: consoleSlice.maxChunkChars,
    consoleChunks: consoleSlice.chunks,
    consoleCombinedText: consoleSlice.combinedText,
  };
}

// R3: Safe per-hook wrapper that tries direct assignment first, then Object.defineProperty,
// and cleanly skips without throwing on frozen / non-configurable read-only / getter-only wx objects.
function safeHookProperty(target, prop, makeWrapper) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
    return { ok: false, method: 'none', reason: 'missing_target' };
  }
  let orig;
  try {
    orig = target[prop];
  } catch (err) {
    return { ok: false, method: 'none', reason: `read_failed:${err && err.message ? err.message : String(err)}` };
  }
  if (typeof orig !== 'function') {
    return { ok: false, method: 'none', reason: 'not_a_function' };
  }
  const boundOrig = orig.bind(target);
  const wrapped = makeWrapper(boundOrig);

  // Attempt 1: direct assignment (works when writable; verifies actual change in non-strict environments).
  try {
    target[prop] = wrapped;
    if (target[prop] === wrapped) {
      return { ok: true, method: 'assign', reason: null };
    }
  } catch {}

  // Attempt 2: Object.defineProperty (works when configurable even if getter-only or non-writable).
  try {
    Object.defineProperty(target, prop, {
      configurable: true,
      writable: true,
      enumerable: true,
      value: wrapped,
    });
    if (target[prop] === wrapped) {
      return { ok: true, method: 'defineProperty', reason: null };
    }
  } catch (err) {
    return { ok: false, method: 'failed', reason: err && err.message ? err.message : String(err) };
  }
  return { ok: false, method: 'failed', reason: 'unchanged_after_defineProperty' };
}

function createAcceptanceChecklistState(config = {}) {
  const state = {
    sessionId: config.sessionId || `panel-${Date.now().toString(36)}`,
    runtimeSessionId: null,
    sourcePackageFingerprint: config.sourcePackageFingerprint || null,
    runtimePayloadFingerprint: config.runtimePayloadFingerprint || null,
    wasmDecompressedSha256: config.wasmDecompressedSha256 || null,
    pckSha256: config.pckSha256 || null,
    variant: config.variant || 'aot-strip',
    moduleProfile: config.moduleProfile || 'slim-2d',
    bootPassed: false,
    aotRegistered: false,
    firstFramePassed: false,
    firstFrameMs: null,
    queueFreePassed: false,
    queueFreeMs: null,
    singleTapStarted: false,
    singleTapPassed: false,
    dragPassed: false,
    multiTouchSeen: false,
    multiTouchPrimaryBefore: null,
    multiTouchSwitchPassed: false,
    touchCancelPassed: false,
    hideObserved: false,
    showObserved: false,
    resumeCyclesCompleted: 0,
    qualifiedResumeCycles: 0,
    postResumeTouchAfterShow: false,
    audioDriver: null,
    csharpAudioTriggers: 0,
    hostAudioCbPlay: 0,
    hostAudioPositiveProgress: false,
    hostAudioPassed: false,
    audibleDecision: 'pending', // 'pending' | 'yes' | 'no'
    audibleConfirmation: null,
    fatalCount: 0,
    touchEventCount: 0,
    exportedCount: 0,
    lastExportStatus: null,
    lastExportChars: 0,
    lastExportChunks: 0,
    _lastHideCycle: 0,
    _lastShowCycle: 0,
    _lastCyclePostResumeFrames: 0,
    _currentCycle: null,
  };

  function tryMarkCurrentCycleQualified() {
    const cur = state._currentCycle;
    if (!cur || cur.qualified) return false;
    const allScriptsResumed = cur.resumedScripts.has('MyCSharpNode')
      && cur.resumedScripts.has('HudPanelNode')
      && cur.resumedScripts.has('GameStateNode');
    if (cur.sawHide && cur.sawShow && allScriptsResumed && cur.sawPostStart && cur.sawPostEndActive0) {
      cur.qualified = true;
      state.qualifiedResumeCycles++;
      return true;
    }
    return false;
  }

  function isPreExportChecklistComplete() {
    return Boolean(
      state.bootPassed
      && state.aotRegistered
      && state.firstFramePassed
      && state.singleTapPassed
      && state.dragPassed
      && state.multiTouchSwitchPassed
      && state.touchCancelPassed
      && state.qualifiedResumeCycles >= 3
      && state.hostAudioPassed
    );
  }

  function ingestLine(rawLine, level = 'log') {
    const line = String(rawLine || '');
    if (level === 'wx.onError' || level === 'wx.onUnhandledRejection'
      || /GODOTCSX_\S*=FAIL|GODOTCSX_MINIGAME=FAIL|TypeError:|ReferenceError:|RuntimeError:|CompileError|LinkError|Uncaught/i.test(line)) {
      state.fatalCount++;
    }
    if (line.includes('GODOTCSX_PACKAGE_IDENTITY=')) {
      try {
        const idObj = JSON.parse(line.slice(line.indexOf('GODOTCSX_PACKAGE_IDENTITY=') + 'GODOTCSX_PACKAGE_IDENTITY='.length));
        if (idObj.sessionId) state.runtimeSessionId = String(idObj.sessionId);
        if (!state.runtimePayloadFingerprint && idObj.runtimePayloadFingerprint) state.runtimePayloadFingerprint = idObj.runtimePayloadFingerprint;
        if (!state.wasmDecompressedSha256 && idObj.wasmDecompressedSha256) state.wasmDecompressedSha256 = idObj.wasmDecompressedSha256;
        if (!state.pckSha256 && idObj.pckSha256) state.pckSha256 = idObj.pckSha256;
      } catch {}
    } else if (line.includes('GODOTCSX_AOT_REGISTERED_COUNT=')) {
      state.aotRegistered = true;
    } else if (line.includes('GODOTCSX_GODOT_HOST_BOOT=PASS')) {
      state.bootPassed = true;
    } else if (line.includes('GODOTCSX_FIRST_FRAME=PASS')) {
      state.firstFramePassed = true;
    } else if (line.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS')) {
      state.queueFreePassed = true;
    } else if (line.includes('GODOTCSX_AUDIO_DRIVER=')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_AUDIO_DRIVER=') + 'GODOTCSX_AUDIO_DRIVER='.length));
      if (kv.name) state.audioDriver = kv.name;
    } else if (line.includes('GODOTCSX_STARTUP_TIMELINE=')) {
      try {
        const tl = JSON.parse(line.slice(line.indexOf('GODOTCSX_STARTUP_TIMELINE=') + 'GODOTCSX_STARTUP_TIMELINE='.length));
        if (tl && tl.milestonesMs) {
          if (typeof tl.milestonesMs.firstFrameMs === 'number') state.firstFrameMs = tl.milestonesMs.firstFrameMs;
          if (typeof tl.milestonesMs.queueFreeMs === 'number') state.queueFreeMs = tl.milestonesMs.queueFreeMs;
        }
      } catch {}
    } else if (line.includes('GODOTCSX_HOST_TOUCH ')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_HOST_TOUCH ')));
      state.touchEventCount++;
      const active = Number(kv.active);
      const primary = Number(kv.primary);
      if (active >= 2 && Number.isFinite(primary) && primary >= 0) {
        if (!state.multiTouchSeen) {
          state.multiTouchSeen = true;
          state.multiTouchPrimaryBefore = primary;
        }
      } else if (state.multiTouchSeen && active >= 1 && Number.isFinite(primary) && primary >= 0 && state.multiTouchPrimaryBefore !== null && primary !== state.multiTouchPrimaryBefore) {
        state.multiTouchSwitchPassed = true;
      }
      if (kv.phase === 'cancel') state.touchCancelPassed = true;
    } else if (line.includes('GODOTCSX_CSHARP_TOUCH ')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_CSHARP_TOUCH ')));
      if (kv.phase === 'start') {
        state.singleTapStarted = true;
        if (state.showObserved) state.postResumeTouchAfterShow = true;
        if (state._currentCycle && state._currentCycle.sawShow) {
          state._currentCycle.sawPostStart = true;
        }
      } else if (kv.phase === 'move') {
        state.dragPassed = true;
      } else if (kv.phase === 'end' && state.singleTapStarted && Number(kv.active) === 0) {
        state.singleTapPassed = true;
        if (state._currentCycle && state._currentCycle.sawShow && state._currentCycle.sawPostStart) {
          state._currentCycle.sawPostEndActive0 = true;
          tryMarkCurrentCycleQualified();
        }
      } else if (kv.phase === 'cancel') {
        state.touchCancelPassed = true;
      }
    } else if (line.includes('GODOTCSX_HOST_LIFECYCLE ')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_HOST_LIFECYCLE ')));
      const cyc = Number(kv.cycle);
      if (kv.phase === 'hide') {
        state.hideObserved = true;
        if (Number.isFinite(cyc)) {
          state._lastHideCycle = Math.max(state._lastHideCycle, cyc);
          state._currentCycle = {
            cycle: cyc,
            sawHide: true,
            sawShow: false,
            resumedScripts: new Set(),
            sawPostStart: false,
            sawPostEndActive0: false,
            qualified: false,
          };
        }
      } else if (kv.phase === 'show') {
        state.showObserved = true;
        if (Number.isFinite(cyc)) {
          state._lastShowCycle = Math.max(state._lastShowCycle, cyc);
          if (!state._currentCycle || state._currentCycle.cycle !== cyc) {
            state._currentCycle = {
              cycle: cyc,
              sawHide: state.hideObserved,
              sawShow: true,
              resumedScripts: new Set(),
              sawPostStart: false,
              sawPostEndActive0: false,
              qualified: false,
            };
          } else {
            state._currentCycle.sawShow = true;
          }
        }
      }
    } else if (line.includes('GODOTCSX_CSHARP_POST_RESUME_FRAME ')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_CSHARP_POST_RESUME_FRAME ')));
      const cyc = Number(kv.cycle);
      const prf = Number(kv.post_resume_frames);
      if (Number.isFinite(cyc) && Number.isFinite(prf) && prf >= 1) {
        if (cyc > state.resumeCyclesCompleted) {
          state.resumeCyclesCompleted = cyc;
          state._lastCyclePostResumeFrames = prf;
        }
        if (state._currentCycle && state._currentCycle.cycle === cyc && kv.script) {
          state._currentCycle.resumedScripts.add(kv.script);
          tryMarkCurrentCycleQualified();
        }
      }
    } else if (line.includes('GODOTCSX_CSHARP_AUDIO ')) {
      state.csharpAudioTriggers++;
      if (state.csharpAudioTriggers > 0 && state.hostAudioCbPlay > 0) {
        state.hostAudioPassed = true;
      }
    } else if (line.includes('GODOTCSX_HOST_AUDIO ')) {
      const kv = parseKv(line.slice(line.indexOf('GODOTCSX_HOST_AUDIO ')));
      if (kv.action === 'cb_play') {
        state.hostAudioCbPlay++;
      } else if (kv.action === 'cb_timeupdate') {
        const ct = Number(kv.current_time);
        if (Number.isFinite(ct) && ct > 0) state.hostAudioPositiveProgress = true;
      }
      if (state.csharpAudioTriggers > 0 && state.hostAudioCbPlay > 0) {
        state.hostAudioPassed = true;
      }
    }
  }

  function recordAudibleDecision(heardBool) {
    const heard = Boolean(heardBool);
    const ts = new Date().toISOString();
    state.audibleDecision = heard ? 'yes' : 'no';
    state.audibleConfirmation = {
      heardAudio: heard,
      operatorConfirmed: true,
      confirmedAt: ts,
      source: 'panel-button',
      cueDescription: heard
        ? 'Operator confirmed hearing two-beep 440Hz->660Hz non-music PCM cue via acceptance panel [听到了]'
        : 'Operator reported NOT hearing test cue via acceptance panel [没听到]',
    };
    return {
      logLine: `GODOTCSX_OPERATOR_AUDIBLE session=${state.runtimeSessionId || state.sessionId} heard=${heard ? 'yes' : 'no'} operator_confirmed=true ts=${ts}`,
      audibleConfirmation: state.audibleConfirmation,
    };
  }

  function getChecklistRows() {
    return [
      { id: 'boot', label: '1. 启动与AOT注册', status: state.bootPassed && state.aotRegistered ? 'passed' : 'pending' },
      { id: 'firstFrame', label: `2. 首帧渲染${state.firstFrameMs !== null ? ` (${Math.round(state.firstFrameMs)}ms)` : ''}`, status: state.firstFramePassed ? 'passed' : 'pending' },
      { id: 'singleTap', label: '3. 单指点击画布', status: state.singleTapPassed ? 'passed' : 'pending' },
      { id: 'drag', label: '4. 单指短拖动(~0.5s)', status: state.dragPassed ? 'passed' : 'pending' },
      { id: 'multiTouch', label: '5. 双指与主触点切换', status: state.multiTouchSwitchPassed ? 'passed' : (state.multiTouchSeen ? 'progress' : 'pending') },
      { id: 'cancel', label: state.touchCancelPassed ? '6. 按住取消(touchcancel)' : '6. 按住取消（按住下半屏→锁屏解锁→轻点）', status: state.touchCancelPassed ? 'passed' : 'pending' },
      { id: 'resume', label: `7. 前后台切换 (${Math.min(state.qualifiedResumeCycles, 3)}/3)`, status: state.qualifiedResumeCycles >= 3 ? 'passed' : (state.qualifiedResumeCycles > 0 ? 'progress' : 'pending') },
      { id: 'audio', label: `8. 播放测试音效${state.hostAudioPositiveProgress ? ' (有进度)' : ''}`, status: state.hostAudioPassed ? 'passed' : 'pending' },
      {
        id: 'audible',
        label: `9. 听感结论: ${state.audibleDecision === 'yes' ? '听到了' : (state.audibleDecision === 'no' ? '没听到' : '待点按钮')}`,
        status: state.audibleDecision === 'yes' ? 'passed' : (state.audibleDecision === 'no' ? 'failed' : 'pending'),
      },
    ];
  }

  function buildExportPayload({
    deviceMeta,
    records,
    devtoolsVersion = null,
    clockInfo = null,
    hookStatus = null,
    naclSelfTest = null,
  }) {
    const cleanRecords = records.map(r => ({
      level: String(r.level || 'log'),
      text: redactExportText(r.text),
      t: typeof r.t === 'number' ? r.t : Date.now(),
      tMono: typeof r.tMono === 'number' ? r.tMono : 0,
    }));
    const plat = deviceMeta.platform;
    let targetEnvironment = 'wechat-devtools';
    if (plat === 'android') targetEnvironment = 'android-device';
    else if (plat === 'ios') targetEnvironment = 'ios-high-perf-on';

    const touchPassed = state.singleTapPassed && state.dragPassed;
    const resumePassed = state.hideObserved && state.showObserved && state.qualifiedResumeCycles >= 3;
    const hasAnyLifecycle = state.hideObserved || state.showObserved;
    // R1: Omit duplicate `lines` array; importer reconstructs lines losslessly from `records`.
    return {
      schema: PANEL_SCHEMA,
      kind: 'manual-acceptance-panel-export',
      targetEnvironment,
      runId: state.runtimeSessionId || state.sessionId,
      capturedAt: new Date().toISOString(),
      sourcePackageFingerprint: state.sourcePackageFingerprint,
      runtimePayloadFingerprint: state.runtimePayloadFingerprint,
      wasmDecompressedSha256: state.wasmDecompressedSha256,
      pckSha256: state.pckSha256,
      variant: state.variant,
      moduleProfile: state.moduleProfile,
      platform: plat,
      baseLibVersion: deviceMeta.baseLibVersion,
      devtoolsVersion: plat === 'devtools' ? (devtoolsVersion || null) : null,
      deviceInfo: deviceMeta.deviceInfo,
      firstFrameMs: state.firstFrameMs,
      queueFreeMs: state.queueFreeMs,
      clockInfo: clockInfo || null,
      hookStatus: hookStatus || null,
      naclSelfTest: naclSelfTest || null,
      audioEvidence: {
        driver: state.audioDriver || 'Dummy',
        godotMixerStatus: 'unavailable_dummy_driver',
        playbackStatus: 'not_verified',
        playbackVerified: false,
        hostAudioBackend: 'wx.createInnerAudioContext',
        hostAudioStatus: state.hostAudioPassed ? 'passed' : 'not_recorded',
        requireHostAudioChain: state.hostAudioPassed,
      },
      audibleConfirmation: state.audibleConfirmation,
      touchEvidence: {
        status: touchPassed ? 'passed' : 'not_recorded',
        source: 'manual-touch',
        eventCount: state.touchEventCount,
        requireChain: touchPassed,
        requireAllPhases: state.singleTapPassed && state.dragPassed && state.touchCancelPassed,
        requirePrimarySwitch: state.multiTouchSwitchPassed,
      },
      lifecycleEvidence: {
        status: resumePassed ? 'passed' : 'not_recorded',
        source: 'manual-lifecycle',
        minCycles: targetEnvironment === 'wechat-devtools' ? Math.max(1, Math.min(3, state.qualifiedResumeCycles || 1)) : 3,
        qualifiedCycles: state.qualifiedResumeCycles,
        hideObserved: state.hideObserved,
        showObserved: state.showObserved,
        continuedRunningAfterResume: state.resumeCyclesCompleted >= 1,
        crashedAfterResume: state.fatalCount > 0,
        requireChain: resumePassed || (targetEnvironment !== 'wechat-devtools' && hasAnyLifecycle),
        requireHoldTouchCancelOnHide: state.touchCancelPassed,
        requirePostResumeTouch: state.postResumeTouchAfterShow || (targetEnvironment !== 'wechat-devtools' && hasAnyLifecycle),
      },
      startupEvidence: {
        requireTimeline: true,
      },
      panelChecklist: {
        exportedAt: new Date().toISOString(),
        fatalCount: state.fatalCount,
        audibleDecision: state.audibleDecision,
        items: getChecklistRows(),
      },
      recordCount: cleanRecords.length,
      records: cleanRecords,
    };
  }

  return {
    state,
    ingestLine,
    recordAudibleDecision,
    getChecklistRows,
    isPreExportChecklistComplete,
    buildExportPayload,
  };
}

function installAndroidAcceptancePanel(config = {}) {
  const root = config.root || (typeof globalThis !== 'undefined' ? globalThis : {});
  if (root.__GODOTCSX_ACCEPTANCE_PANEL_INSTALLED__) {
    return root.__GODOTCSX_ACCEPTANCE_PANEL__;
  }
  const api = config.api || root.wx || null;
  const records = [];
  let panelClockCalibratedLogged = false;
  let consoleHookReady = false;
  const clock = createCalibratedMonotonicClock(root, api, {
    onRescaleToUs: () => {
      for (let i = 0; i < records.length; i++) {
        if (typeof records[i].tMono === 'number') {
          records[i].tMono = roundMs(records[i].tMono / 1000);
        }
      }
    },
    onCalibrated: info => {
      if (panelClockCalibratedLogged || !consoleHookReady) return;
      panelClockCalibratedLogged = true;
      const line = `GODOTCSX_PANEL_CLOCK_CALIBRATION source=${info.source} raw_unit=${info.rawUnit} output_unit=ms divisor=${info.divisor} calibrated=${info.calibrated} method=${info.method}`;
      try { console.log(line); } catch {}
    },
  });

  const deviceMeta = collectAllowedDeviceMetadata(api);
  const enableDebugState = typeof config.enableDebugOverride === 'boolean' ? config.enableDebugOverride : detectEnableDebug(api);
  const tracker = createAcceptanceChecklistState(config);
  let expanded = config.startExpanded !== false;
  let overlayDirty = true;
  let forceRedraw = true;
  let textureDirty = false;
  let hasDrawnOnce = false;
  let lastRedrawMs = -REDRAW_MIN_INTERVAL_MS;
  let redrawCount = 0;
  let textureUploadCount = 0;
  let compositeCount = 0;
  let primaryCanvas = null;
  let capturedGl = null;
  let overlay2dCanvas = null;
  let overlay2dCtx = null;
  let glResources = null;
  let glReadyLogged = false;
  let glOverlayFailed = false;
  let buttons = [];
  let pressedButtonId = null;
  const panelOwnedTouches = new Map();

  // R5: Frozen multi-chunk export snapshot. Once the user taps "导出记录", the bundle stays frozen
  // across background/foreground paste round-trips and any subsequent logs until all n chunks are copied,
  // or until the user explicitly taps "重新导出" or changes their audible decision.
  let frozenExportBundle = null;
  let frozenNextPartIndex = 0;
  let degradedNoticeShown = false;
  let degradedAutoOpenTimer = null;
  let degradedReadyPromptedOnce = false;

  function hasPendingChunks() {
    return Boolean(frozenExportBundle && frozenNextPartIndex > 0 && frozenNextPartIndex < frozenExportBundle.totalChunks);
  }

  function scheduleDegradedMenuAutoOpen(delayMs = 400) {
    if (!hookResults.degraded || config.silentUi) return;
    if (degradedAutoOpenTimer !== null && typeof clearTimeout === 'function') {
      try { clearTimeout(degradedAutoOpenTimer); } catch {}
      degradedAutoOpenTimer = null;
    }
    if (typeof setTimeout === 'function') {
      degradedAutoOpenTimer = setTimeout(() => {
        degradedAutoOpenTimer = null;
        if (hasPendingChunks() || (tracker.isPreExportChecklistComplete() && tracker.state.exportedCount === 0)) {
          openDegradedMenu();
        }
      }, delayMs);
    } else if (hasPendingChunks() || (tracker.isPreExportChecklistComplete() && tracker.state.exportedCount === 0)) {
      openDegradedMenu();
    }
  }

  function getWindowSize() {
    let info = {};
    try {
      info = (api && ((api.getWindowInfo && api.getWindowInfo()) || (api.getSystemInfoSync && api.getSystemInfoSync()))) || {};
    } catch {}
    return {
      width: Number(info.windowWidth) > 0 ? Number(info.windowWidth) : 390,
      height: Number(info.windowHeight) > 0 ? Number(info.windowHeight) : 844,
      dpr: Number(info.pixelRatio) > 0 ? Number(info.pixelRatio) : 2,
    };
  }

  function pushRecord(level, args) {
    const text = args.map(v => {
      if (v instanceof Error) return v.stack || v.message || String(v);
      if (typeof v === 'object' && v !== null) {
        try { return JSON.stringify(v); } catch { return String(v); }
      }
      return String(v);
    }).join(' ');
    const tMono = clock.elapsedMs();
    records.push({ level, text, t: clock.dateNow(), tMono });
    const wasReady = tracker.isPreExportChecklistComplete();
    tracker.ingestLine(text, level);
    const isNowReady = tracker.isPreExportChecklistComplete();
    if (!wasReady && isNowReady && hookResults.degraded && !degradedReadyPromptedOnce && tracker.state.exportedCount === 0) {
      degradedReadyPromptedOnce = true;
      scheduleDegradedMenuAutoOpen(400);
    }
    if (!text.startsWith('GODOTCSX_PANEL_CLOCK_CALIBRATION ')) {
      overlayDirty = true;
    }
  }

  // R3: Protect EVERY hook individually so frozen/read-only/getter-only hosts NEVER abort boot.
  const hookResults = {
    console: { ok: false, details: {} },
    errors: { ok: false },
    canvas: { ok: false, reason: 'not_attempted' },
    touch: { ok: false, details: {} },
    raf: { ok: false, reason: 'not_attempted' },
    degraded: false,
  };

  // Save original console.log BEFORE hooking so R9 vConsole export lines bypass pushRecord / records[] / tracker.ingestLine!
  const rawConsoleLog = (typeof console !== 'undefined' && typeof console.log === 'function')
    ? console.log.bind(console)
    : () => {};

  let consoleOkCount = 0;
  for (const level of ['log', 'info', 'warn', 'error']) {
    const res = safeHookProperty(console, level, orig => function (...args) {
      pushRecord(level, args);
      return orig(...args);
    });
    hookResults.console.details[level] = res.ok ? 'ok' : 'fail';
    if (res.ok) consoleOkCount++;
  }
  hookResults.console.ok = consoleOkCount > 0;

  if (api) {
    try {
      let errBound = false;
      if (typeof api.onError === 'function') {
        api.onError(err => pushRecord('wx.onError', [err && err.message ? err.message : err]));
        errBound = true;
      }
      if (typeof api.onUnhandledRejection === 'function') {
        api.onUnhandledRejection(res => pushRecord('wx.onUnhandledRejection', [res && res.reason ? res.reason : res]));
        errBound = true;
      }
      hookResults.errors.ok = errBound;
    } catch {}
  }

  // P2 #5: Offline tweetnacl self-test inside acceptance copy so real Android proves Ed25519 load path.
  let naclSelfTest = null;
  try {
    const dpr = loadDataPatchRuntime(config.dataPatchRuntime);
    if (dpr && typeof dpr.runTweetNaclSelfTest === 'function') {
      naclSelfTest = dpr.runTweetNaclSelfTest();
    } else {
      naclSelfTest = { ok: false, loadPath: 'missing-data-patch-runtime', vector: 'rfc8032-ed25519-test1', validSignatureAccepted: false, tamperedSignatureRejected: false, error: 'data-patch-runtime unavailable' };
    }
  } catch (err) {
    naclSelfTest = { ok: false, loadPath: 'exception', vector: 'rfc8032-ed25519-test1', validSignatureAccepted: false, tamperedSignatureRejected: false, error: err && err.message ? err.message : String(err) };
  }

  function persistExportTextToFile(textContent) {
    if (!api || typeof api.getFileSystemManager !== 'function' || !api.env || !api.env.USER_DATA_PATH) {
      return { ok: false, fileName: null };
    }
    try {
      const fsMgr = api.getFileSystemManager();
      const fileName = config.exportFileName || `godotcsx-stage1-013-panel-${tracker.state.sessionId}.txt`;
      const target = `${api.env.USER_DATA_PATH}/${fileName}`;
      fsMgr.writeFileSync(target, textContent, 'utf8');
      return { ok: true, fileName };
    } catch {
      return { ok: false, fileName: null };
    }
  }

  function handleAudibleClick(heard) {
    const hadPending = hasPendingChunks();
    const res = tracker.recordAudibleDecision(heard);
    console.log(res.logLine);
    // R5: Changing audible decision invalidates any in-progress frozen export snapshot so export restarts from 1/n.
    frozenExportBundle = null;
    frozenNextPartIndex = 0;
    if (hadPending) {
      console.log(`GODOTCSX_ACCEPTANCE_PANEL_EXPORT_RESET reason=audible_changed audible=${heard ? 'yes' : 'no'}`);
    }
    overlayDirty = true;
    forceRedraw = true;
    if (!config.silentUi && api) {
      if (hadPending && typeof api.showModal === 'function') {
        try {
          api.showModal({
            title: '听感结论已更新，前段已作废',
            content: `已改记为「${heard ? '听到了' : '没听到'}」。之前发出的导出分段已全部作废，请点「导出记录」从第 1 段重新开始。`,
            showCancel: false,
            confirmText: '知道了',
          });
        } catch {}
      } else if (typeof api.showToast === 'function') {
        try {
          api.showToast({
            title: hadPending
              ? `已改记「${heard ? '听到了' : '没听到'}」，前段已作废，请重新导出`
              : (heard ? '已记录：听到了' : '已记录：没听到'),
            icon: 'none',
            duration: hadPending ? 2500 : 1500,
          });
        } catch {}
      }
    }
    return res;
  }

  function buildOrReuseChunkBundle(forceRebuild = false) {
    if (!forceRebuild && frozenExportBundle && frozenNextPartIndex < frozenExportBundle.totalChunks) {
      return frozenExportBundle;
    }
    const payload = tracker.buildExportPayload({
      deviceMeta,
      records,
      devtoolsVersion: config.devtoolsVersion || null,
      clockInfo: clock.getInfo(),
      hookStatus: {
        console: hookResults.console.ok ? 'ok' : 'fail',
        canvas: hookResults.canvas.ok ? 'ok' : 'fail',
        touch: hookResults.touch.ok ? 'ok' : 'fail',
        raf: hookResults.raf.ok ? 'ok' : 'fail',
        degraded: hookResults.degraded,
      },
      naclSelfTest,
    });
    frozenExportBundle = encodeAcceptanceExportChunks(payload, {
      maxChunkChars: config.maxChunkChars || MAX_CHUNK_CHARS,
      fflate: config.fflate || null,
      dataPatchMod: config.dataPatchRuntime || null,
    });
    frozenNextPartIndex = 0;
    return frozenExportBundle;
  }

  function emitBundleToVConsole(bundle) {
    // R9 #1: Emit ALL single-line (<= 2,000 chars) chunks + summary directly to rawConsoleLog,
    // bypassing pushRecord / records[] / tracker.ingestLine so exported chunks never nest or trigger false markers.
    const consoleChunks = Array.isArray(bundle.consoleChunks) ? bundle.consoleChunks : bundle.chunks;
    for (let i = 0; i < consoleChunks.length; i++) {
      rawConsoleLog(consoleChunks[i].text);
    }
    const summaryLine = `GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS session=${bundle.session} parts=${consoleChunks.length} sha256=${bundle.fullSha256} max_line_chars=${bundle.consoleMaxChunkChars || bundle.maxChunkChars}`;
    rawConsoleLog(summaryLine);
    return {
      parts: consoleChunks.length,
      maxLineChars: bundle.consoleMaxChunkChars || bundle.maxChunkChars,
      chunkLengths: consoleChunks.map(c => c.chars),
      summaryLine,
    };
  }

  function writeMirrorFiles(bundle, status, extra = null) {
    if (!config.mirrorFileName || !api || typeof api.getFileSystemManager !== 'function' || !api.env || !api.env.USER_DATA_PATH) {
      return;
    }
    const info = (extra && typeof extra === 'object') ? extra : (extra ? { detail: String(extra) } : {});
    try {
      const fsMgr = api.getFileSystemManager();
      fsMgr.writeFileSync(`${api.env.USER_DATA_PATH}/${config.mirrorFileName}`, bundle.combinedText, 'utf8');
      fsMgr.writeFileSync(
        `${api.env.USER_DATA_PATH}/${config.mirrorFileName}.status.json`,
        JSON.stringify({
          schema: 3,
          session: bundle.session,
          status,
          enableDebug: enableDebugState,
          clipboardErrno: info.clipboardErrno ?? null,
          clipboardError: info.clipboardError ?? info.detail ?? null,
          keyboardFallbackOk: Boolean(info.keyboardFallbackOk),
          keyboardError: info.keyboardError ?? null,
          consoleExportOk: Boolean(info.consoleExportOk),
          consoleParts: bundle.consoleTotalChunks ?? bundle.totalChunks,
          consoleMaxLineChars: bundle.consoleMaxChunkChars ?? bundle.maxChunkChars,
          consoleChunkChars: (bundle.consoleChunks || bundle.chunks).map(c => c.chars),
          part: info.part ?? 1,
          totalChunks: bundle.totalChunks,
          chunkChars: bundle.chunks.map(c => c.chars),
          maxChunkChars: bundle.maxChunkChars,
          base64Chars: bundle.base64Chars,
          uncompressedBytes: bundle.uncompressedBytes,
          compressedBytes: bundle.compressedBytes,
          fullSha256: bundle.fullSha256,
          audibleDecision: tracker.state.audibleDecision,
          updatedAt: new Date().toISOString(),
        }),
        'utf8'
      );
    } catch {}
  }

  function copyChunkAtIndex(partIndex, { autoRebuild = false, restartedNotice = false } = {}) {
    // R11: In normal mode, block export while audible decision is still pending (both vConsole primary and copy fallback).
    if (!hookResults.degraded && tracker.state.audibleDecision === 'pending') {
      tracker.state.lastExportStatus = 'blocked_missing_audible';
      overlayDirty = true;
      forceRedraw = true;
      console.log('GODOTCSX_ACCEPTANCE_PANEL_EXPORT=BLOCKED reason=audible_pending');
      if (!config.silentUi && api && typeof api.showModal === 'function') {
        try {
          api.showModal({
            title: '请先选择听感结论',
            content: AUDIBLE_REQUIRED_MODAL_CONTENT,
            showCancel: false,
            confirmText: '知道了',
          });
        } catch {}
      }
      return { blocked: true, reason: 'audible_pending', total: 0, part: 0 };
    }

    const bundle = buildOrReuseChunkBundle(autoRebuild);
    const idx = Math.max(0, Math.min(bundle.totalChunks - 1, Number(partIndex) || 0));
    const chunk = bundle.chunks[idx];
    const fileRes = persistExportTextToFile(bundle.combinedText);

    // R9 #1: Whenever a fresh frozen snapshot starts exporting (idx === 0), print all single-line <= 2,000-char chunks to vConsole!
    let consoleEmitInfo = null;
    if (idx === 0) {
      consoleEmitInfo = emitBundleToVConsole(bundle);
    }

    // R9 #3 & #4: When enableDebug === true, vConsole log export is primary: do NOT touch clipboard or keyboard!
    if (enableDebugState === true) {
      tracker.state.exportedCount++;
      tracker.state.lastExportChars = consoleEmitInfo ? consoleEmitInfo.maxLineChars : bundle.consoleMaxChunkChars;
      tracker.state.lastExportChunks = consoleEmitInfo ? consoleEmitInfo.parts : bundle.consoleTotalChunks;
      tracker.state.lastExportStatus = 'console_export_ok';
      // All console parts have already been printed in full; release frozen bundle so next tap exports fresh.
      frozenExportBundle = null;
      frozenNextPartIndex = 0;
      overlayDirty = true;
      forceRedraw = true;
      writeMirrorFiles(bundle, 'console_export_ok', {
        consoleExportOk: true,
        part: bundle.consoleTotalChunks,
      });
      if (!config.silentUi && api && typeof api.showModal === 'function') {
        try {
          api.showModal({
            title: '记录已写入调试日志',
            content: `记录已写入调试日志，共 ${bundle.consoleTotalChunks} 条；请打开 vConsole 导出日志，发到电脑。`,
            showCancel: false,
            confirmText: '知道了',
          });
        } catch {}
      }
      return {
        bundle,
        chunk: (bundle.consoleChunks && bundle.consoleChunks[0]) || chunk,
        part: bundle.consoleTotalChunks,
        total: bundle.consoleTotalChunks,
        mode: 'vconsole',
        consoleExport: consoleEmitInfo,
      };
    }

    const hasMore = chunk.part < bundle.totalChunks;
    tracker.state.exportedCount++;
    tracker.state.lastExportChars = chunk.chars;
    tracker.state.lastExportChunks = bundle.totalChunks;
    if (hasMore) {
      frozenNextPartIndex = idx + 1;
    } else {
      // All n chunks of this frozen snapshot have been copied; next tap starts a fresh snapshot from 1/n.
      frozenExportBundle = null;
      frozenNextPartIndex = 0;
    }
    overlayDirty = true;
    forceRedraw = true;

    const logExportDone = (status, extra = null) => {
      const info = (extra && typeof extra === 'object') ? extra : (extra ? { detail: String(extra) } : {});
      tracker.state.lastExportStatus = status;
      overlayDirty = true;
      forceRedraw = true;
      console.log(
        `GODOTCSX_ACCEPTANCE_PANEL_EXPORT=PASS session=${bundle.session} chunks=${bundle.totalChunks} part=${chunk.part}/${bundle.totalChunks} chunk_chars=${chunk.chars} max_chunk_chars=${bundle.maxChunkChars} total_b64_chars=${bundle.base64Chars} sha256=${bundle.fullSha256} status=${status} audible=${tracker.state.audibleDecision}${info.clipboardErrno ? ` clipboard_errno=${info.clipboardErrno}` : ''}${info.keyboardFallbackOk ? ' keyboard_fallback=ok' : ''}`
      );
      writeMirrorFiles(bundle, status, {
        ...info,
        consoleExportOk: Boolean(consoleEmitInfo),
        part: chunk.part,
      });
    };

    // R5 #2: Post-copy modal ONLY has "知道了" and NEVER copies the next chunk (prevents overwriting clipboard before pasting).
    const showChunkModal = (copyOk, errDetail = null) => {
      if (!api || typeof api.showModal !== 'function' || config.silentUi) return;
      const audibleZh = tracker.state.audibleDecision === 'yes' ? '听到了' : (tracker.state.audibleDecision === 'no' ? '没听到' : '未点按钮');
      const resetPrefix = restartedNotice ? '提示：已重新导出，之前发出的分段均已作废。\n' : '';
      const title = copyOk ? `已复制第 ${chunk.part}/${bundle.totalChunks} 段` : `第 ${chunk.part}/${bundle.totalChunks} 段剪贴板受限`;
      const content = copyOk
        ? `${resetPrefix}本段 ${chunk.chars} 字符（听感：${audibleZh}，整份校验 ${bundle.fullSha256.slice(0, 12)}）。请先切回微信粘贴发给「文件传输助手」${hasMore ? `，发完返回小游戏后再点「复制 ${chunk.part + 1}/${bundle.totalChunks}」（快照已冻结，切回不会改变校验码）。` : '，全部段均已复制完成；在电脑逐条复制进同一个 UTF-8 文本文件即可导入。'}`
        : `${resetPrefix}系统剪贴板接口返回受限（${errDetail || '隐私未声明'}），请长按输入框全选复制后点「完成」收起，再切回微信发给「文件传输助手」${hasMore ? `；发完返回后再点「复制 ${chunk.part + 1}/${bundle.totalChunks}」。` : '。'}`;
      try {
        api.showModal({
          title,
          content,
          showCancel: false,
          confirmText: '知道了',
        });
      } catch {}
    };

    const runKeyboardFallback = (clipboardErrno, clipboardError) => {
      if (api && typeof api.showKeyboard === 'function') {
        try {
          api.showKeyboard({
            defaultValue: chunk.text,
            maxLength: MAX_CHUNK_CHARS,
            multiple: true,
            confirmHold: false,
            confirmType: 'done',
            success: () => {
              if (config.silentUi && typeof api.hideKeyboard === 'function') {
                try { api.hideKeyboard(); } catch {}
              }
              logExportDone('keyboard_fallback_ok', {
                clipboardErrno,
                clipboardError,
                keyboardFallbackOk: true,
              });
              if (!config.silentUi && typeof api.showToast === 'function') {
                try {
                  api.showToast({
                    title: `${restartedNotice ? '前段作废；' : ''}已预填 ${chunk.part}/${bundle.totalChunks} 段，全选复制后点「完成」收起`,
                    icon: 'none',
                    duration: 3000,
                  });
                } catch {}
              }
            },
            fail: kbErr => {
              const kbMsg = kbErr && kbErr.errMsg ? kbErr.errMsg : String(kbErr || 'showKeyboard_fail');
              logExportDone(fileRes.ok ? 'file_only' : 'clipboard_failed', {
                clipboardErrno,
                clipboardError,
                keyboardFallbackOk: false,
                keyboardError: kbMsg,
              });
              showChunkModal(false, clipboardError);
            },
          });
          return;
        } catch (kbErr) {
          logExportDone(fileRes.ok ? 'file_only' : 'clipboard_failed', {
            clipboardErrno,
            clipboardError,
            keyboardFallbackOk: false,
            keyboardError: kbErr && kbErr.message ? kbErr.message : String(kbErr),
          });
          showChunkModal(false, clipboardError);
          return;
        }
      }
      logExportDone(fileRes.ok ? 'file_only' : 'clipboard_failed', {
        clipboardErrno,
        clipboardError,
        keyboardFallbackOk: false,
      });
      showChunkModal(false, clipboardError);
    };

    if (api && typeof api.setClipboardData === 'function' && !config.skipClipboard) {
      try {
        api.setClipboardData({
          data: chunk.text,
          success: () => {
            logExportDone('clipboard_ok');
            showChunkModal(true);
          },
          fail: err => {
            const clipboardErrno = err && typeof err.errno === 'number' ? err.errno : null;
            const errMsg = err && err.errMsg ? err.errMsg : (err && err.message ? err.message : String(err || 'unknown_fail'));
            runKeyboardFallback(clipboardErrno, errMsg);
          },
        });
        return { bundle, chunk, part: chunk.part, total: bundle.totalChunks };
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err || 'throw');
        runKeyboardFallback(null, errMsg);
        return { bundle, chunk, part: chunk.part, total: bundle.totalChunks };
      }
    }
    logExportDone(fileRes.ok ? 'file_only' : 'memory_only');
    return { bundle, chunk, part: chunk.part, total: bundle.totalChunks };
  }

  function handleExportClick() {
    if (hasPendingChunks()) {
      return copyChunkAtIndex(frozenNextPartIndex, { autoRebuild: false });
    }
    return copyChunkAtIndex(0, { autoRebuild: true });
  }

  function handleRestartExportClick() {
    const hadPending = hasPendingChunks();
    frozenExportBundle = null;
    frozenNextPartIndex = 0;
    if (hadPending) {
      console.log('GODOTCSX_ACCEPTANCE_PANEL_EXPORT_RESET reason=operator_reexport');
    }
    return copyChunkAtIndex(0, { autoRebuild: true, restartedNotice: hadPending });
  }

  // R3 + R5 #3: Degraded interactive flow using wx.showActionSheet / wx.showModal when wx hooks cannot be installed.
  function formatChecklistText() {
    const rows = tracker.getChecklistRows();
    return rows.map(r => `${r.status === 'passed' ? '[PASS]' : (r.status === 'failed' ? '[FAIL]' : (r.status === 'progress' ? '[进行]' : '[待测]'))} ${r.label}`).join('\n');
  }

  function openDegradedMenu() {
    if (!api) return false;
    const pending = hasPendingChunks();
    const nextPart = pending ? (frozenNextPartIndex + 1) : 1;
    const total = pending ? frozenExportBundle.totalChunks : 0;

    if (typeof api.showActionSheet === 'function') {
      try {
        if (pending) {
          // R5 #3: While chunks remain, item 0 is ALWAYS copying the next frozen chunk.
          const items = [
            `复制第 ${nextPart}/${total} 段（继续导出）`,
            '重新导出（作废前段，从 1 段重来）',
            '查看当前验收进度',
            `听感：听到了（改结论将作废前段）`,
            `听感：没听到（改结论将作废前段）`,
          ];
          api.showActionSheet({
            itemList: items,
            success: res => {
              const tapIndex = res && typeof res.tapIndex === 'number' ? res.tapIndex : -1;
              if (tapIndex === 0) {
                handleExportClick();
              } else if (tapIndex === 1) {
                handleRestartExportClick();
              } else if (tapIndex === 2) {
                if (typeof api.showModal === 'function') {
                  api.showModal({
                    title: `STAGE1-013 验收进度（待复制 ${nextPart}/${total} 段）`,
                    content: formatChecklistText(),
                    showCancel: true,
                    cancelText: '返回游戏',
                    confirmText: '继续菜单',
                    success: mRes => { if (mRes && mRes.confirm) openDegradedMenu(); },
                  });
                }
              } else if (tapIndex === 3) {
                handleAudibleClick(true);
                if (!config.silentUi) openDegradedMenu();
              } else if (tapIndex === 4) {
                handleAudibleClick(false);
                if (!config.silentUi) openDegradedMenu();
              }
            },
          });
          return true;
        }
        const items = [
          '查看当前验收进度',
          `听感结论：听到了${tracker.state.audibleDecision === 'yes' ? ' ✓' : ''}`,
          `听感结论：没听到${tracker.state.audibleDecision === 'no' ? ' ✓' : ''}`,
          enableDebugState === true ? '导出记录（写入调试日志）' : '导出记录（压缩分段复制到剪贴板）',
        ];
        api.showActionSheet({
          itemList: items,
          success: res => {
            const tapIndex = res && typeof res.tapIndex === 'number' ? res.tapIndex : -1;
            if (tapIndex === 0) {
              if (typeof api.showModal === 'function') {
                api.showModal({
                  title: 'STAGE1-013 验收进度（降级模式）',
                  content: formatChecklistText(),
                  showCancel: true,
                  cancelText: '返回游戏',
                  confirmText: '继续菜单',
                  success: mRes => { if (mRes && mRes.confirm) openDegradedMenu(); },
                });
              }
            } else if (tapIndex === 1) {
              handleAudibleClick(true);
              if (!config.silentUi) openDegradedMenu();
            } else if (tapIndex === 2) {
              handleAudibleClick(false);
              if (!config.silentUi) openDegradedMenu();
            } else if (tapIndex === 3) {
              handleExportClick();
            }
          },
        });
        return true;
      } catch {}
    }
    // Fallback when wx.showActionSheet is unavailable: chained wx.showModal!
    if (typeof api.showModal === 'function') {
      try {
        if (pending) {
          api.showModal({
            title: `继续复制第 ${nextPart}/${total} 段（降级模式）`,
            content: `尚有未复制的分段（校验 ${frozenExportBundle.fullSha256.slice(0, 12)}）。请点击下方按钮继续复制第 ${nextPart}/${total} 段。`,
            showCancel: true,
            cancelText: '稍后',
            confirmText: `复制第 ${nextPart}/${total} 段`,
            success: res => {
              if (res && res.confirm) handleExportClick();
            },
          });
          return true;
        }
        api.showModal({
          title: 'STAGE1-013 降级验收菜单',
          content: `${formatChecklistText()}\n\n请选择听感结论（确定=听到了，取消=没听到；随后立即导出记录）。`,
          showCancel: true,
          cancelText: '没听到并导出',
          confirmText: '听到了并导出',
          success: res => {
            if (res && res.confirm) {
              handleAudibleClick(true);
              handleExportClick();
            } else if (res && res.cancel) {
              handleAudibleClick(false);
              handleExportClick();
            }
          },
        });
        return true;
      } catch {}
    }
    return false;
  }

  function computeLayout(win) {
    const w = win.width;
    const h = win.height;
    const pad = 8;
    const btnH = 38;
    const collapsedHintH = 18;
    const showCancelHint = expanded && !tracker.state.touchCancelPassed;
    const panelH = expanded
      ? (showCancelHint ? Math.min(288, Math.max(218, Math.floor(h * 0.46))) : Math.min(272, Math.max(204, Math.floor(h * 0.44))))
      : (btnH + pad * 2 + collapsedHintH);
    const panelY = Math.max(32, h - panelH);
    const btnY = h - btnH - pad;
    const gap = 6;
    const btnW = Math.floor((w - pad * 2 - gap * 3) / 4);
    const pending = hasPendingChunks();
    const exportLabel = pending
      ? `复制 ${frozenNextPartIndex + 1}/${frozenExportBundle.totalChunks}`
      : (tracker.state.exportedCount > 0 ? '再次导出' : '导出记录');
    const layoutButtons = [
      { id: 'toggle', label: expanded ? '收起面板' : '展开验收', x: pad, y: btnY, w: btnW, h: btnH, bg: '#334155', fg: '#f8fafc' },
      { id: 'heard_yes', label: tracker.state.audibleDecision === 'yes' ? '✓ 听到了' : '听到了', x: pad + (btnW + gap), y: btnY, w: btnW, h: btnH, bg: tracker.state.audibleDecision === 'yes' ? '#15803d' : '#166534', fg: '#ffffff' },
      { id: 'heard_no', label: tracker.state.audibleDecision === 'no' ? '✓ 没听到' : '没听到', x: pad + (btnW + gap) * 2, y: btnY, w: btnW, h: btnH, bg: tracker.state.audibleDecision === 'no' ? '#b91c1c' : '#991b1b', fg: '#ffffff' },
      { id: 'export', label: exportLabel, x: pad + (btnW + gap) * 3, y: btnY, w: w - pad - (pad + (btnW + gap) * 3), h: btnH, bg: '#1d4ed8', fg: '#ffffff' },
    ];
    if (pending && expanded) {
      layoutButtons.push({
        id: 'reexport',
        label: '重导(作废前段)',
        x: Math.max(pad, w - pad - 102),
        y: panelY + 4,
        w: 102,
        h: 20,
        bg: '#b45309',
        fg: '#ffffff',
      });
    }
    return { w, h, pad, panelX: 0, panelY, panelW: w, panelH, buttons: layoutButtons };
  }

  function getTopBannerText() {
    if (enableDebugState === false) {
      return DEBUG_REQUIRED_BANNER;
    }
    if (hasPendingChunks()) {
      return `待继续：点右下角「复制 ${frozenNextPartIndex + 1}/${frozenExportBundle.totalChunks}」（快照已冻结）`;
    }
    return '▲ 测试区：在此上方·屏幕下半部操作（点击重播音效，勿碰上半屏）';
  }

  function getCancelHintText() {
    return tracker.state.touchCancelPassed ? null : CANCEL_HINT_TEXT;
  }

  function redrawOverlayCanvas() {
    if (!overlay2dCanvas || !overlay2dCtx) return null;
    const win = getWindowSize();
    const layout = computeLayout(win);
    buttons = layout.buttons;
    const scale = Math.min(2, win.dpr);
    const texW = Math.max(64, Math.floor(layout.panelW * scale));
    const texH = Math.max(40, Math.floor(layout.panelH * scale));
    if (overlay2dCanvas.width !== texW || overlay2dCanvas.height !== texH) {
      overlay2dCanvas.width = texW;
      overlay2dCanvas.height = texH;
    }
    const ctx = overlay2dCtx;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.clearRect(0, 0, layout.panelW, layout.panelH);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(0, 0, layout.panelW, layout.panelH);
    ctx.fillStyle = enableDebugState === false ? '#f59e0b' : '#38bdf8';
    ctx.fillRect(0, 0, layout.panelW, 2);

    const pending = hasPendingChunks();
    const hintText = getTopBannerText();
    const hintColor = enableDebugState === false ? '#fbbf24' : (pending ? '#fbbf24' : '#38bdf8');

    if (expanded) {
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 11px sans-serif';
      ctx.fillText(`STAGE1-013 真机验收 | ${deviceMeta.displayDeviceSummary}`, 10, 17);
      ctx.fillStyle = hintColor;
      ctx.font = enableDebugState === false ? 'bold 10px sans-serif' : '10px sans-serif';
      ctx.fillText(hintText, 10, 31);
      const cancelHint = getCancelHintText();
      if (cancelHint) {
        ctx.fillStyle = '#fde047';
        ctx.font = '10px sans-serif';
        ctx.fillText(cancelHint, 10, 44);
      }
      const rows = tracker.getChecklistRows();
      const rowStartY = cancelHint ? 58 : 46;
      const availH = Math.max(110, layout.panelH - rowStartY - 46);
      const rowStep = Math.floor(availH / rows.length);
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const y = rowStartY + i * rowStep;
        const badgeColor = row.status === 'passed' ? '#22c55e' : (row.status === 'failed' ? '#ef4444' : (row.status === 'progress' ? '#f59e0b' : '#64748b'));
        const badgeText = row.status === 'passed' ? 'PASS' : (row.status === 'failed' ? 'FAIL' : (row.status === 'progress' ? '进行' : '待测'));
        ctx.fillStyle = badgeColor;
        ctx.fillRect(10, y - 10, 36, 13);
        ctx.fillStyle = '#0f172a';
        ctx.font = 'bold 9px sans-serif';
        ctx.fillText(badgeText, 13, y);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '11px sans-serif';
        ctx.fillText(row.label, 52, y);
      }
    } else {
      ctx.fillStyle = hintColor;
      ctx.font = enableDebugState === false ? 'bold 10px sans-serif' : '10px sans-serif';
      ctx.fillText(hintText, 10, 14);
    }

    for (const b of layout.buttons) {
      const localY = b.y - layout.panelY;
      ctx.fillStyle = pressedButtonId === b.id ? '#0ea5e9' : b.bg;
      ctx.fillRect(b.x, localY, b.w, b.h);
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.strokeRect(b.x + 0.5, localY + 0.5, b.w - 1, b.h - 1);
      ctx.fillStyle = b.fg;
      ctx.font = b.id === 'reexport' ? 'bold 10px sans-serif' : 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.label, b.x + b.w / 2, localY + b.h / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    ctx.restore();
    lastRedrawMs = clock.elapsedMs();
    overlayDirty = false;
    forceRedraw = false;
    hasDrawnOnce = true;
    textureDirty = true;
    redrawCount++;
    return layout;
  }

  function initGlResources(gl) {
    const vsSrc = 'attribute vec2 aPos; attribute vec2 aUv; varying vec2 vUv; void main(){ vUv=aUv; gl_Position=vec4(aPos,0.0,1.0); }';
    const fsSrc = 'precision mediump float; varying vec2 vUv; uniform sampler2D uTex; void main(){ gl_FragColor=texture2D(uTex,vUv); }';
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader compile failed');
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'program link failed');
    const buf = gl.createBuffer();
    const tex = gl.createTexture();
    const aPos = gl.getAttribLocation(prog, 'aPos');
    const aUv = gl.getAttribLocation(prog, 'aUv');
    const uTex = gl.getUniformLocation(prog, 'uTex');
    return { prog, buf, tex, aPos, aUv, uTex };
  }

  function compositeOverlayToGl() {
    if (glOverlayFailed || !capturedGl || !overlay2dCanvas) return;
    const gl = capturedGl;
    const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    let prevProg, prevVao, prevBuf, prevActiveTex, prevTex2d, prevFb, prevViewport;
    let prevBlend, prevDepth, prevCull, prevScissor, prevStencil, prevFlipY;
    let prevSrcRgb, prevDstRgb, prevSrcAlpha, prevDstAlpha;
    try {
      // Initialize GL resources before the first 2D redraw so the GL=READY log does not immediately re-dirty the canvas.
      if (!glResources) {
        glResources = initGlResources(gl);
        textureDirty = true;
        if (!glReadyLogged) {
          glReadyLogged = true;
          console.log('GODOTCSX_ACCEPTANCE_PANEL_GL=READY');
        }
      }
      // P2 #3: Throttle 2D canvas redraws to <= 4 Hz (250 ms) unless explicitly forced; upload GL texture ONLY when dirty!
      const nowMs = clock.elapsedMs();
      const shouldRedraw = !hasDrawnOnce || (overlayDirty && (forceRedraw || (nowMs - lastRedrawMs >= REDRAW_MIN_INTERVAL_MS)));
      const layout = shouldRedraw ? redrawOverlayCanvas() : computeLayout(getWindowSize());
      if (!layout) return;
      prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
      prevVao = isWebGL2 ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : null;
      prevBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
      prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
      prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      prevViewport = gl.getParameter(gl.VIEWPORT);
      prevBlend = gl.isEnabled(gl.BLEND);
      prevDepth = gl.isEnabled(gl.DEPTH_TEST);
      prevCull = gl.isEnabled(gl.CULL_FACE);
      prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
      prevStencil = gl.isEnabled(gl.STENCIL_TEST);
      prevSrcRgb = gl.getParameter(gl.BLEND_SRC_RGB);
      prevDstRgb = gl.getParameter(gl.BLEND_DST_RGB);
      prevSrcAlpha = gl.getParameter(gl.BLEND_SRC_ALPHA);
      prevDstAlpha = gl.getParameter(gl.BLEND_DST_ALPHA);
      prevFlipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      if (isWebGL2) gl.bindVertexArray(null);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      gl.activeTexture(gl.TEXTURE0);
      prevTex2d = gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.bindTexture(gl.TEXTURE_2D, glResources.tex);
      if (textureDirty) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, overlay2dCanvas);
        textureDirty = false;
        textureUploadCount++;
      }

      const yTopNdc = 1.0 - 2.0 * (layout.panelY / layout.h);
      const yBotNdc = -1.0;
      const verts = new Float32Array([
        -1.0, yBotNdc, 0.0, 0.0,
        1.0, yBotNdc, 1.0, 0.0,
        -1.0, yTopNdc, 0.0, 1.0,
        1.0, yTopNdc, 1.0, 1.0,
      ]);
      gl.useProgram(glResources.prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, glResources.buf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(glResources.aPos);
      gl.enableVertexAttribArray(glResources.aUv);
      gl.vertexAttribPointer(glResources.aPos, 2, gl.FLOAT, false, 16, 0);
      gl.vertexAttribPointer(glResources.aUv, 2, gl.FLOAT, false, 16, 8);
      gl.uniform1i(glResources.uTex, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      compositeCount++;

      gl.disableVertexAttribArray(glResources.aPos);
      gl.disableVertexAttribArray(glResources.aUv);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY);
      gl.bindTexture(gl.TEXTURE_2D, prevTex2d);
      gl.activeTexture(prevActiveTex);
      gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
      if (isWebGL2) gl.bindVertexArray(prevVao);
      gl.useProgram(prevProg);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
      if (prevViewport) gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      gl.blendFuncSeparate(prevSrcRgb, prevDstRgb, prevSrcAlpha, prevDstAlpha);
      if (!prevBlend) gl.disable(gl.BLEND);
      if (prevDepth) gl.enable(gl.DEPTH_TEST);
      if (prevCull) gl.enable(gl.CULL_FACE);
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
      if (prevStencil) gl.enable(gl.STENCIL_TEST);
    } catch (err) {
      glOverlayFailed = true;
      console.warn(`GODOTCSX_ACCEPTANCE_PANEL_GL=FALLBACK detail=${err && err.message ? err.message : String(err)}`);
    }
  }

  function findHitButton(x, y) {
    const win = getWindowSize();
    const layout = computeLayout(win);
    buttons = layout.buttons;
    for (const b of buttons) {
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
        return b;
      }
    }
    return null;
  }

  function triggerButton(id) {
    if (id === 'toggle') {
      expanded = !expanded;
      overlayDirty = true;
      forceRedraw = true;
      return true;
    }
    if (id === 'heard_yes') {
      handleAudibleClick(true);
      return true;
    }
    if (id === 'heard_no') {
      handleAudibleClick(false);
      return true;
    }
    if (id === 'export') {
      handleExportClick();
      return true;
    }
    if (id === 'reexport') {
      handleRestartExportClick();
      return true;
    }
    return false;
  }

  // R3: Protected wx.createCanvas hook.
  if (api) {
    const canvasHook = safeHookProperty(api, 'createCanvas', origCreateCanvas => function (...args) {
      const canvas = origCreateCanvas(...args);
      if (!primaryCanvas) {
        primaryCanvas = canvas;
        try {
          overlay2dCanvas = origCreateCanvas();
          overlay2dCtx = overlay2dCanvas && typeof overlay2dCanvas.getContext === 'function'
            ? overlay2dCanvas.getContext('2d')
            : null;
        } catch {}
        if (canvas && typeof canvas.getContext === 'function') {
          safeHookProperty(canvas, 'getContext', origGetContext => function (type, attrs) {
            const ctx = origGetContext(type, attrs);
            if (!capturedGl && ctx && /^webgl/i.test(String(type || ''))) {
              capturedGl = ctx;
            }
            return ctx;
          });
        }
      }
      return canvas;
    });
    hookResults.canvas = canvasHook;
  }

  // R3: Protected requestAnimationFrame hook.
  hookResults.raf = safeHookProperty(root, 'requestAnimationFrame', origRaf => function (cb) {
    return origRaf(ts => {
      try {
        if (typeof cb === 'function') cb(ts);
      } finally {
        compositeOverlayToGl();
      }
    });
  });

  // R3 + P2 #2: Protected touch hooks; buttons fire ONLY on touchend inside the SAME button!
  if (api) {
    let touchOkCount = 0;
    let touchAttempted = 0;
    for (const [hookName, phase] of [
      ['onTouchStart', 'start'],
      ['onTouchMove', 'move'],
      ['onTouchEnd', 'end'],
      ['onTouchCancel', 'cancel'],
    ]) {
      touchAttempted++;
      const tHook = safeHookProperty(api, hookName, origOn => function (listener) {
        if (typeof listener !== 'function') return origOn(listener);
        return origOn(event => {
          const changed = (event && Array.isArray(event.changedTouches)) ? event.changedTouches : [];
          if (!changed.length) return listener(event);
          const forwardChanged = [];
          for (const t of changed) {
            const id = t.identifier ?? t.id ?? 0;
            const x = Number(t.clientX ?? t.pageX ?? t.x ?? 0);
            const y = Number(t.clientY ?? t.pageY ?? t.y ?? 0);
            if (phase === 'start') {
              const hit = findHitButton(x, y);
              if (hit) {
                panelOwnedTouches.set(id, { buttonId: hit.id, inside: true });
                pressedButtonId = hit.id;
                overlayDirty = true;
                forceRedraw = true;
                continue;
              }
            } else if (panelOwnedTouches.has(id)) {
              const entry = panelOwnedTouches.get(id);
              const hitNow = findHitButton(x, y);
              if (phase === 'move') {
                entry.inside = Boolean(hitNow && hitNow.id === entry.buttonId);
                pressedButtonId = entry.inside ? entry.buttonId : null;
                overlayDirty = true;
                forceRedraw = true;
              } else if (phase === 'end') {
                panelOwnedTouches.delete(id);
                if (pressedButtonId === entry.buttonId) pressedButtonId = null;
                overlayDirty = true;
                forceRedraw = true;
                if (hitNow && hitNow.id === entry.buttonId) {
                  triggerButton(entry.buttonId);
                }
              } else if (phase === 'cancel') {
                panelOwnedTouches.delete(id);
                if (pressedButtonId === entry.buttonId) pressedButtonId = null;
                overlayDirty = true;
                forceRedraw = true;
              }
              continue;
            }
            forwardChanged.push(t);
          }
          if (!forwardChanged.length) return;
          if (forwardChanged.length === changed.length) return listener(event);
          return listener({ ...event, changedTouches: forwardChanged });
        });
      });
      hookResults.touch.details[hookName] = tHook.ok ? 'ok' : 'fail';
      if (tHook.ok) touchOkCount++;
    }
    hookResults.touch.ok = touchAttempted > 0 && touchOkCount === touchAttempted;
  }

  hookResults.degraded = !(hookResults.canvas.ok && hookResults.touch.ok && hookResults.raf.ok);

  // R3 + R5 #3: Register read-only wx.onShow listener in BOTH normal and degraded modes.
  // - Whenever frozen chunks remain uncopied, returning to foreground prompts the operator to copy the next chunk
  //   (in degraded mode, automatically reopens the ActionSheet with "复制第 k+1/n 段" as item 0).
  // - In degraded mode before first export, opens the menu after 3 hide/show resume cycles.
  if (api && typeof api.onShow === 'function') {
    try {
      api.onShow(() => {
        if (hasPendingChunks()) {
          const nextPart = frozenNextPartIndex + 1;
          const total = frozenExportBundle.totalChunks;
          overlayDirty = true;
          forceRedraw = true;
          console.log(
            `GODOTCSX_ACCEPTANCE_PANEL_RESUME_PROMPT next_part=${nextPart}/${total} sha256=${frozenExportBundle.fullSha256} degraded=${hookResults.degraded}`
          );
          if (config.silentUi) return;
          if (hookResults.degraded) {
            scheduleDegradedMenuAutoOpen(400);
          } else if (typeof api.showToast === 'function') {
            try {
              api.showToast({
                title: `继续复制第 ${nextPart}/${total} 段`,
                icon: 'none',
                duration: 2800,
              });
            } catch {}
          } else if (typeof api.showModal === 'function') {
            try {
              api.showModal({
                title: `继续复制第 ${nextPart}/${total} 段`,
                content: `尚有未复制的分段，请点击右下角「复制 ${nextPart}/${total}」继续导出。`,
                showCancel: false,
                confirmText: '知道了',
              });
            } catch {}
          }
          return;
        }
        // R8: In degraded mode, only open the initial menu after ALL pre-export checklist items
        // (including 3 qualified resume cycles with post-resume canvas taps, cancel, tap, drag, multi-touch, and audio)
        // are complete; check after the 400ms timer so runtime show/resume logs from this foreground transition have settled.
        if (hookResults.degraded && !config.silentUi && tracker.state.exportedCount === 0) {
          scheduleDegradedMenuAutoOpen(400);
        }
      });
    } catch {}
  }

  if (hookResults.degraded && api && !config.silentUi && !degradedNoticeShown && typeof api.showModal === 'function') {
    degradedNoticeShown = true;
    setTimeout(() => {
      try {
        api.showModal({
          title: '验收面板已切入降级菜单模式',
          content: `${enableDebugState === false ? `提示：${DEBUG_REQUIRED_BANNER}。\n` : ''}当前宿主限制覆写绘图/触控钩子，游戏本身正常运行不受影响。请按清单完成单击、短拖动、双指切换、按住取消、3 轮「切后台→切回→单指点击空白画布」与测试音效；全部 8 项完成后会自动弹出听感与导出菜单（如不小心点掉菜单，切到后台再切回小游戏即可重新弹出）。`,
          showCancel: false,
          confirmText: '开始测试',
        });
      } catch {}
    }, 1500);
  }

  consoleHookReady = true;
  const clk = clock.getInfo();
  if (clk.calibrated) panelClockCalibratedLogged = true;
  console.log(
    `GODOTCSX_ACCEPTANCE_PANEL_DEBUG_CHECK enable_debug=${enableDebugState === null ? 'unknown' : String(enableDebugState)} export_mode=${enableDebugState === true ? 'vconsole-primary' : 'copy-fallback-with-console'}`
  );
  console.log(
    `GODOTCSX_ACCEPTANCE_PANEL_HOOKS=console:${hookResults.console.ok ? 'ok' : 'fail'},canvas:${hookResults.canvas.ok ? 'ok' : 'fail'},touch:${hookResults.touch.ok ? 'ok' : 'fail'},raf:${hookResults.raf.ok ? 'ok' : 'fail'},degraded:${hookResults.degraded}`
  );
  console.log(
    `GODOTCSX_PANEL_CLOCK_CALIBRATION source=${clk.source} raw_unit=${clk.rawUnit} output_unit=ms divisor=${clk.divisor} calibrated=${clk.calibrated} method=${clk.method}`
  );
  if (naclSelfTest && naclSelfTest.ok) {
    console.log(
      `GODOTCSX_TWEETNACL_SELFTEST=PASS load_path=${naclSelfTest.loadPath} vector=${naclSelfTest.vector} valid=${naclSelfTest.validSignatureAccepted} tampered_rejected=${naclSelfTest.tamperedSignatureRejected}`
    );
  } else {
    console.warn(
      `GODOTCSX_TWEETNACL_SELFTEST=WARN load_path=${naclSelfTest ? naclSelfTest.loadPath : 'unknown'} detail=${naclSelfTest && naclSelfTest.error ? naclSelfTest.error : 'unavailable'}`
    );
  }

  const panelHandle = {
    tracker,
    deviceMeta,
    enableDebug: enableDebugState,
    records,
    clock,
    hookResults,
    naclSelfTest,
    triggerButton,
    handleAudibleClick,
    handleExportClick,
    handleRestartExportClick,
    hasPendingChunks,
    isPreExportChecklistComplete: () => tracker.isPreExportChecklistComplete(),
    getTopBannerText,
    getCancelHintText,
    copyChunkAtIndex,
    openDegradedMenu,
    buildChunkBundle: forceRebuild => buildOrReuseChunkBundle(Boolean(forceRebuild)),
    getChecklistRows: () => tracker.getChecklistRows(),
    getLayout: () => computeLayout(getWindowSize()),
    getGlReady: () => glReadyLogged,
    getRenderStats: () => ({ redrawCount, textureUploadCount, compositeCount }),
    _compositeNow: () => compositeOverlayToGl(),
  };
  try {
    root.__GODOTCSX_ACCEPTANCE_PANEL_INSTALLED__ = true;
    root.__GODOTCSX_ACCEPTANCE_PANEL__ = panelHandle;
  } catch {}

  console.log(`GODOTCSX_ACCEPTANCE_PANEL_READY session=${tracker.state.sessionId} mode=${hookResults.degraded ? 'degraded-modal' : 'manual-panel'} platform=${deviceMeta.platform}`);
  return panelHandle;
}

const panelExports = {
  PANEL_SCHEMA,
  COMPACT_EXPORT_KIND,
  CHUNK_FORMAT_VERSION,
  MAX_CONSOLE_CHUNK_CHARS,
  MAX_FALLBACK_COPY_CHUNK_CHARS,
  MAX_CHUNK_CHARS,
  DEBUG_REQUIRED_BANNER,
  CANCEL_HINT_TEXT,
  AUDIBLE_REQUIRED_MODAL_CONTENT,
  REDRAW_MIN_INTERVAL_MS,
  redactExportText,
  detectEnableDebug,
  collectAllowedDeviceMetadata,
  createCalibratedMonotonicClock,
  encodeAcceptanceExportChunks,
  safeHookProperty,
  createAcceptanceChecklistState,
  installAndroidAcceptancePanel,
};

if (typeof module === 'object' && module.exports) {
  module.exports = panelExports;
} else if (typeof globalThis !== 'undefined') {
  globalThis.GodotCSXAcceptancePanel = panelExports;
}
