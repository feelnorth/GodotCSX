'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const { unpackPck, assertPckStripPolicy } = require('../web/editor/pck-tools.cjs');
const { verifyAotRuntime } = require('../web/editor/verify-aot-runtime.cjs');
const { bytesToMB, BYTES_PER_MB } = require('../web/editor/verify-script-benchmark.cjs');
const { getRequiredStage1Markers } = require('../web/editor/verify-minigame-smoke.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULT_BUDGETS_MB = {
  mainPackageMB: 4.0,
  godotSubpackageMB: 5.0,
  totalPackageMB: 30.0,
};

const EXCLUDED_PACKAGE_FILES = new Set([
  'package-manifest.json',
  'README.md',
  'chrome-host.raw.json',
  'chrome-minigame.raw.json',
  'project.private.config.json',
]);

// Markers emitted by the actual game.js -> index.js -> code/runtime.js + Godot WASM chain.
const REAL_MINIGAME_HOST_MARKERS = [
  'GODOTCSX_SUBPACKAGE_GODOT=PASS',
  'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
  'GODOTCSX_MINIGAME_WASM=PASS',
  'GODOTCSX_MINIGAME_PCK=PASS',
  'GODOTCSX_ENGINE=PASS',
];

// Markers that ONLY exist in Chrome Worker simulation (chrome-host-smoke.html / chrome-host-smoke-worker.js).
const CHROME_SIMULATION_ONLY_MARKERS = [
  'GODOTCSX_WX_WASM_PATH=PASS',
  'GODOTCSX_MINIGAME_TOUCH=PASS',
  'GODOTCSX_MINIGAME_HOST=PASS',
  'GODOTCSX_MINIGAME_CHECK_',
  'GODOTCSX_MINIGAME_RECORD_SAVED=',
];

const CHROME_SIMULATION_INDICATORS = [
  ...CHROME_SIMULATION_ONLY_MARKERS,
  'Chrome worker with simulated WeChat APIs',
  'Chrome worker with simulated mini-game APIs',
  'chrome-host-smoke.html',
  'chrome-host-smoke-worker.js',
  'HeadlessChrome',
  '/__stage0/mini-game-wasm',
];

const FATAL_LOG_PATTERNS = [
  /GODOTCSX_\S*=FAIL/,
  /GODOTCSX_MINIGAME=FAIL/,
  /Unsupported Mono import/,
  /WebAssembly\.(?:CompileError|LinkError|RuntimeError)/,
  /\bRuntimeError:/,
  /\bUncaught\b/,
  /\bUnhandledPromiseRejection/i,
  /\b(?:ReferenceError|TypeError|RangeError|SyntaxError|URIError|EvalError):/,
  /(?:^|[\s\[:])Error:\s/,
  /\bApp\.exceptionThrown\b/i,
  /\bwx\.onError\b/i,
  /\bwx\.onUnhandledRejection\b/i,
  /\bout of sync\b/,
  /\bFATAL:/,
];

function buildDiagnosticGameJsWrapper(originalGameJs, uniqueFileName, sessionToken) {
  return [
    "'use strict';",
    `// STAGE1-009 isolated diagnostic log capture wrapper (session=${sessionToken}). NOT part of acceptance package.`,
    '(function installGodotCSXDiagnosticCapture() {',
    `  const diagFileName = ${JSON.stringify(uniqueFileName)};`,
    `  const diagSession = ${JSON.stringify(sessionToken)};`,
    '  const records = [];',
    '  const startedAt = new Date().toISOString();',
    '  let flushTimer = null;',
    '  function persistNow() {',
    '    try {',
    '      if (typeof wx === "undefined" || !wx.getFileSystemManager || !wx.env || !wx.env.USER_DATA_PATH) return;',
    '      const fsMgr = wx.getFileSystemManager();',
    '      const target = wx.env.USER_DATA_PATH + "/" + diagFileName;',
    '      const payload = JSON.stringify({',
    '        session: diagSession,',
    '        startedAt,',
    '        updatedAt: new Date().toISOString(),',
    '        count: records.length,',
    '        libVersion: (wx.getAppBaseInfo && wx.getAppBaseInfo().SDKVersion) || (wx.getSystemInfoSync && wx.getSystemInfoSync().SDKVersion) || null,',
    '        platform: (wx.getDeviceInfo && wx.getDeviceInfo().platform) || (wx.getSystemInfoSync && wx.getSystemInfoSync().platform) || null,',
    '        records,',
    '      });',
    '      fsMgr.writeFileSync(target, payload, "utf8");',
    '    } catch {}',
    '  }',
    '  function scheduleFlush(immediate) {',
    '    if (immediate) { persistNow(); return; }',
    '    if (flushTimer) return;',
    '    flushTimer = setTimeout(function () { flushTimer = null; persistNow(); }, 150);',
    '  }',
    '  function pushEntry(level, args) {',
    '    const text = args.map(function (v) {',
    '      if (v instanceof Error) return v.stack || v.message || String(v);',
    '      if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }',
    '      return String(v);',
    '    }).join(" ");',
    '    records.push({ level, text, t: Date.now() });',
    '    const urgent = /GODOTCSX_|Error|FAIL|Exception/i.test(text);',
    '    scheduleFlush(urgent);',
    '  }',
    '  for (const level of ["log", "info", "warn", "error"]) {',
    '    const orig = console[level] ? console[level].bind(console) : function () {};',
    '    console[level] = function (...args) {',
    '      pushEntry(level, args);',
    '      return orig(...args);',
    '    };',
    '  }',
    '  if (typeof wx !== "undefined") {',
    '    if (typeof wx.onError === "function") {',
    '      wx.onError(function (err) { pushEntry("wx.onError", [err && err.message ? err.message : err]); });',
    '    }',
    '    if (typeof wx.onUnhandledRejection === "function") {',
    '      wx.onUnhandledRejection(function (res) { pushEntry("wx.onUnhandledRejection", [res && res.reason ? res.reason : res]); });',
    '    }',
    '  }',
    '  pushEntry("diag", ["GODOTCSX_DIAG_HOOK_READY session=" + diagSession]);',
    '  try {',
    '    const capProbe = {',
    '      hasGlobalThis: typeof globalThis !== "undefined",',
    '      hasWindow: typeof window !== "undefined",',
    '      hasSelf: typeof self !== "undefined",',
    '      hasGameGlobal: typeof GameGlobal !== "undefined",',
    '      globalThisEqWindow: typeof globalThis !== "undefined" && typeof window !== "undefined" ? globalThis === window : null,',
    '      globalThisEqGameGlobal: typeof globalThis !== "undefined" && typeof GameGlobal !== "undefined" ? globalThis === GameGlobal : null,',
    '      typeofCryptoGlobal: typeof crypto,',
    '      typeofGlobalThisCrypto: typeof (typeof globalThis !== "undefined" && globalThis.crypto),',
    '      typeofWindowCrypto: typeof (typeof window !== "undefined" && window.crypto),',
    '      typeofSelfCrypto: typeof (typeof self !== "undefined" && self.crypto),',
    '      typeofGameGlobalCrypto: typeof (typeof GameGlobal !== "undefined" && GameGlobal.crypto),',
    '      hasCryptoGetRandomValues: typeof crypto !== "undefined" && Boolean(crypto && typeof crypto.getRandomValues === "function"),',
    '      hasWindowGetRandomValues: typeof window !== "undefined" && Boolean(window.crypto && typeof window.crypto.getRandomValues === "function"),',
    '      hasWxGetRandomValues: typeof wx !== "undefined" && typeof wx.getRandomValues,',
    '      wxMatchingApis: typeof wx !== "undefined" ? Object.keys(wx).filter(function (k) { return /rand|crypt|wasm|subpackage|canvas|touch|hide|show|mem|perf/i.test(k); }).sort() : [],',
    '      wxWebAssemblyKeys: typeof WXWebAssembly !== "undefined" && WXWebAssembly ? Object.getOwnPropertyNames(WXWebAssembly) : null,',
    '      webAssemblyKeys: typeof WebAssembly !== "undefined" && WebAssembly ? Object.getOwnPropertyNames(WebAssembly) : null,',
    '    };',
    '    pushEntry("diag-caps", ["GODOTCSX_DIAG_CAPS=" + JSON.stringify(capProbe)]);',
    '  } catch (e) {',
    '    pushEntry("diag-caps-err", [String(e)]);',
    '  }',
    '  persistNow();',
    '})();',
    originalGameJs,
  ].join('\n');
}

const VALID_TARGET_ENVIRONMENTS = [
  'wechat-devtools',
  'android-device',
  'ios-high-perf-on',
  'ios-high-perf-off',
];

const DEFAULT_DEVTOOLS_CANDIDATES = [
  'D:\\soft\\微信开发工具\\微信web开发者工具\\cli.bat',
  'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
  'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat',
  'D:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
  'D:\\Tencent\\微信web开发者工具\\cli.bat',
];

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const sha256File = filePath => sha256(fs.readFileSync(filePath));
const readJson = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));

function isPlaceholderAppId(appId) {
  if (!appId || typeof appId !== 'string') return true;
  const trimmed = appId.trim();
  if (!trimmed) return true;
  return trimmed.toLowerCase() === 'touristappid';
}

function classifyAppId(appId) {
  if (!appId || typeof appId !== 'string' || !appId.trim()) return 'missing';
  const trimmed = appId.trim();
  if (trimmed.toLowerCase() === 'touristappid') return 'placeholder:touristappid';
  if (/^wx[0-9a-f]{16}$/i.test(trimmed)) return 'configured:redacted';
  return 'invalid:redacted';
}

function redactSensitiveText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && typeof secret === 'string' && secret.trim().length >= 4 && secret.trim().toLowerCase() !== 'touristappid') {
      out = out.split(secret.trim()).join('[REDACTED_SECRET]');
    }
  }
  out = out.replace(/\bwx[0-9a-f]{16}\b/gi, '[REDACTED_APPID]');
  out = out.replace(/(--token|--ticket|--test-ticket|--appid|--ext-appid)(?:=|\s+)(?!Optional\.|miniprogram\b|\[)([^\s"'`]+)/gi, (_, flag, val) => {
    if (val.toLowerCase() === 'touristappid') return `${flag} ${val}`;
    return `${flag} [REDACTED]`;
  });
  out = out.replace(/("appid"\s*:\s*")([^"]+)(")/gi, (_, p1, val, p3) => {
    if (val.toLowerCase() === 'touristappid') return `${p1}${val}${p3}`;
    return `${p1}[REDACTED_APPID]${p3}`;
  });
  out = out.replace(/("(?:token|ticket|access_token|session_key)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED_TOKEN]$3');
  return out;
}

function parseDevToolsCliError(output) {
  const text = String(output || '');
  const hasErrorBlock = /\[error\]/i.test(text);
  const hasFailCross = /×\s*(?:preparing|Fetching AppID|open|auto|compile|preview)/i.test(text);
  const appIdRejected = /APPID_ERROR|不存在此\s*AppID|invalid\s*appid|code\s*10\b/i.test(text);
  const loginRequired = /need\s*login|未登录|请先登录|"login"\s*:\s*false/i.test(text);
  const servicePortBlocked = /service port|服务端口|HTTP.*disabled|开启服务端口|安全设置/i.test(text);
  const hasError = hasErrorBlock || hasFailCross || appIdRejected || servicePortBlocked;
  let errorCode = null;
  const codeMatch = text.match(/\bcode\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/);
  if (codeMatch) errorCode = codeMatch[1];
  let summary = null;
  const msgMatch = text.match(/message\s*:\s*'([^'\n]+)/);
  if (msgMatch) summary = msgMatch[1].trim();
  else if (hasFailCross) {
    const line = text.split(/\r?\n/).find(l => /×/.test(l));
    summary = line ? line.trim() : null;
  }
  const blocked = appIdRejected || loginRequired || servicePortBlocked;
  return {
    hasError,
    blocked,
    appIdRejected,
    loginRequired,
    servicePortBlocked,
    errorCode,
    summary: summary ? redactSensitiveText(summary) : null,
  };
}

function canonicalizePath(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function isWithinOrSame(baseDir, targetDir) {
  const rel = path.relative(canonicalizePath(baseDir), canonicalizePath(targetDir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function enumeratePackageFiles(packageDir) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(packageDir, full).split(path.sep).join('/');
        if (!EXCLUDED_PACKAGE_FILES.has(rel)) {
          const bytes = fs.readFileSync(full);
          files.push({
            path: rel,
            rawBytes: bytes.length,
            rawMB: bytesToMB(bytes.length, 3),
            sha256: sha256(bytes),
          });
        }
      }
    }
  }
  walk(packageDir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function computePackageFingerprint(packageFiles) {
  const canonical = [...packageFiles]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`)
    .join('\n');
  return sha256(Buffer.from(canonical, 'utf8'));
}

function summarizePackageSizes(packageFiles, budgets = DEFAULT_BUDGETS_MB) {
  const mainPackageBytes = packageFiles
    .filter(item => !item.path.startsWith('subpackage/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const godotSubpackageBytes = packageFiles
    .filter(item => item.path.startsWith('subpackage/godot/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const assetsSubpackageBytes = packageFiles
    .filter(item => item.path.startsWith('subpackage/assets/'))
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const totalPackageBytes = packageFiles.reduce((sum, item) => sum + item.rawBytes, 0);

  const mainPackagePassed = mainPackageBytes <= budgets.mainPackageMB * BYTES_PER_MB;
  const godotSubpackagePassed = godotSubpackageBytes <= budgets.godotSubpackageMB * BYTES_PER_MB;
  const totalPackagePassed = totalPackageBytes <= budgets.totalPackageMB * BYTES_PER_MB;

  return {
    mainPackageBytes,
    mainPackageMB: bytesToMB(mainPackageBytes, 3),
    godotSubpackageBytes,
    godotSubpackageMB: bytesToMB(godotSubpackageBytes, 3),
    assetsSubpackageBytes,
    assetsSubpackageMB: bytesToMB(assetsSubpackageBytes, 3),
    totalPackageBytes,
    totalPackageMB: bytesToMB(totalPackageBytes, 3),
    budgets: {
      maxMainPackageMB: budgets.mainPackageMB,
      maxGodotSubpackageMB: budgets.godotSubpackageMB,
      maxTotalPackageMB: budgets.totalPackageMB,
      mainPackagePassed,
      godotSubpackagePassed,
      totalPackagePassed,
      allPassed: mainPackagePassed && godotSubpackagePassed && totalPackagePassed,
    },
  };
}

function selectPackageFromAcceptance(acceptancePath, caseName = 'baseline-aot-strip', repoRoot = REPO_ROOT) {
  const resolvedAcceptance = path.resolve(repoRoot, acceptancePath);
  assert(fs.existsSync(resolvedAcceptance), `Acceptance file not found: ${resolvedAcceptance}`);
  const acceptance = readJson(resolvedAcceptance);

  // Support STAGE1-009 acceptance format (deliveredAcceptancePackage + sourceWebBaseline).
  if (acceptance.deliveredAcceptancePackage && acceptance.deliveredAcceptancePackage.packageDirectory) {
    assert(acceptance.sourceWebBaseline && acceptance.sourceWebBaseline.run, `STAGE1-009 acceptance JSON missing sourceWebBaseline.run: ${resolvedAcceptance}`);
    const runDir = path.resolve(repoRoot, acceptance.sourceWebBaseline.run);
    const sourcePackageDir = path.resolve(repoRoot, acceptance.deliveredAcceptancePackage.packageDirectory);
    const webDir = path.join(runDir, 'web');
    assert(fs.existsSync(runDir), `Run directory missing: ${runDir}`);
    assert(fs.existsSync(sourcePackageDir), `Mini-game package directory missing: ${sourcePackageDir}`);
    assert(fs.existsSync(webDir), `Web output directory missing: ${webDir}`);
    const delivered = acceptance.deliveredAcceptancePackage;
    return {
      acceptancePath: resolvedAcceptance,
      caseName: acceptance.sourceWebBaseline.caseName || caseName,
      caseRecord: {
        name: acceptance.sourceWebBaseline.caseName || caseName,
        variant: delivered.variant,
        moduleProfile: delivered.moduleProfile,
        miniGameHost: delivered.miniGameHost,
        status: 'passed',
        run: acceptance.sourceWebBaseline.run,
        miniGamePackage: {
          packageDirectory: delivered.packageDirectory,
          wasmDecompressedSha256: delivered.hashes && delivered.hashes.wasmDecompressedSha256,
        },
      },
      runDir,
      webDir,
      sourcePackageDir,
      buildManifestPath: path.join(runDir, 'build-manifest.json'),
      templateHashesPath: path.join(runDir, 'template-hashes.json'),
      templateZipJsonPath: path.join(runDir, 'template-zip.json'),
      packageManifestPath: path.join(sourcePackageDir, 'package-manifest.json'),
    };
  }

  assert(Array.isArray(acceptance.cases), `Acceptance JSON missing cases array: ${resolvedAcceptance}`);
  const caseRecord = acceptance.cases.find(item => item.name === caseName);
  assert(caseRecord, `Case '${caseName}' not found in ${resolvedAcceptance}`);
  assert.equal(caseRecord.status, 'passed', `Selected case '${caseName}' is not passed (status=${caseRecord.status})`);
  assert(caseRecord.run, `Selected case '${caseName}' has no run directory`);
  assert(caseRecord.miniGamePackage && caseRecord.miniGamePackage.packageDirectory, `Selected case '${caseName}' has no miniGamePackage.packageDirectory`);

  const runDir = path.resolve(repoRoot, caseRecord.run);
  const sourcePackageDir = path.resolve(repoRoot, caseRecord.miniGamePackage.packageDirectory);
  const webDir = path.join(runDir, 'web');

  assert(fs.existsSync(runDir), `Run directory missing: ${runDir}`);
  assert(fs.existsSync(sourcePackageDir), `Mini-game package directory missing: ${sourcePackageDir}`);
  assert(fs.existsSync(webDir), `Web output directory missing: ${webDir}`);

  return {
    acceptancePath: resolvedAcceptance,
    caseName,
    caseRecord,
    runDir,
    webDir,
    sourcePackageDir,
    buildManifestPath: path.join(runDir, 'build-manifest.json'),
    templateHashesPath: path.join(runDir, 'template-hashes.json'),
    templateZipJsonPath: path.join(runDir, 'template-zip.json'),
    packageManifestPath: path.join(sourcePackageDir, 'package-manifest.json'),
  };
}

function preflightMiniGamePackage({
  sourcePackageDir,
  runDir = null,
  acceptanceCaseRecord = null,
  expectedVariant = 'aot-strip',
  expectedModuleProfile = 'slim-2d',
  budgets = DEFAULT_BUDGETS_MB,
}) {
  const resolvedPkgDir = path.resolve(sourcePackageDir);
  assert(fs.existsSync(resolvedPkgDir) && fs.statSync(resolvedPkgDir).isDirectory(), `Package directory missing: ${resolvedPkgDir}`);

  const packageManifestPath = path.join(resolvedPkgDir, 'package-manifest.json');
  assert(fs.existsSync(packageManifestPath), `Missing package-manifest.json in ${resolvedPkgDir}`);
  const packageManifest = readJson(packageManifestPath);

  const resolvedRunDir = runDir ? path.resolve(runDir) : path.resolve(resolvedPkgDir, '..');
  const buildManifestPath = path.join(resolvedRunDir, 'build-manifest.json');
  const templateHashesPath = path.join(resolvedRunDir, 'template-hashes.json');
  const webDir = path.join(resolvedRunDir, 'web');

  assert(fs.existsSync(buildManifestPath), `Missing build-manifest.json in ${resolvedRunDir}`);
  assert(fs.existsSync(templateHashesPath), `Missing template-hashes.json in ${resolvedRunDir}`);
  assert(fs.existsSync(webDir), `Missing web directory in ${resolvedRunDir}`);

  const buildManifest = readJson(buildManifestPath);
  const templateHashes = readJson(templateHashesPath);

  // 1. Matrix / manifest alignment and variant / moduleProfile checks.
  assert.equal(Boolean(buildManifest.miniGameHost), true, 'build-manifest.json must record miniGameHost=true');
  assert.equal(buildManifest.variant, expectedVariant, `Variant mismatch: build-manifest has '${buildManifest.variant}', expected '${expectedVariant}'`);
  assert.equal(buildManifest.moduleProfile || 'default', expectedModuleProfile, `ModuleProfile mismatch: build-manifest has '${buildManifest.moduleProfile}', expected '${expectedModuleProfile}'`);
  assert.equal(Boolean(buildManifest.hotReloadIncluded), expectedVariant !== 'aot-strip', 'hotReloadIncluded mismatches expected variant');
  assert.equal(packageManifest.variant, expectedVariant, `package-manifest.json variant '${packageManifest.variant}' mismatches expected '${expectedVariant}'`);
  assert.equal(packageManifest.moduleProfile || 'default', expectedModuleProfile, `package-manifest.json moduleProfile mismatches expected '${expectedModuleProfile}'`);
  assert.equal(Boolean(packageManifest.aotStrip), expectedVariant === 'aot-strip', 'package-manifest.json aotStrip flag mismatches expected variant');

  const expectedAotCount = expectedVariant === 'interpreter' ? 0 : 8;
  assert(Array.isArray(buildManifest.aotModules), 'build-manifest.json missing aotModules array');
  assert.equal(buildManifest.aotModules.length, expectedAotCount, `Expected ${expectedAotCount} AOT modules in build-manifest.json, got ${buildManifest.aotModules.length}`);
  if (expectedVariant !== 'interpreter') {
    assert(buildManifest.aotModules.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'), 'build-manifest.json missing managed AOT module');
  }

  if (acceptanceCaseRecord) {
    assert.equal(acceptanceCaseRecord.variant, expectedVariant, 'Acceptance case variant mismatch');
    assert.equal(acceptanceCaseRecord.moduleProfile || 'default', expectedModuleProfile, 'Acceptance case moduleProfile mismatch');
    assert.equal(path.resolve(REPO_ROOT, acceptanceCaseRecord.run), resolvedRunDir, 'Acceptance case run directory mismatch');
    assert.equal(path.resolve(REPO_ROOT, acceptanceCaseRecord.miniGamePackage.packageDirectory), resolvedPkgDir, 'Acceptance case packageDirectory mismatch');
    if (acceptanceCaseRecord.miniGamePackage.wasmDecompressedSha256) {
      assert.equal(
        acceptanceCaseRecord.miniGamePackage.wasmDecompressedSha256.toLowerCase(),
        packageManifest.wasmDecompressedSha256.toLowerCase(),
        'Acceptance wasmDecompressedSha256 differs from package-manifest.json'
      );
    }
  }

  // 2. Entry points & subpackage declarations.
  const gameJsPath = path.join(resolvedPkgDir, 'game.js');
  const indexJsPath = path.join(resolvedPkgDir, 'index.js');
  const gameJsonPath = path.join(resolvedPkgDir, 'game.json');
  const projectConfigPath = path.join(resolvedPkgDir, 'project.config.json');
  const hostRuntimePath = path.join(resolvedPkgDir, 'code', 'runtime.js');
  const godotRuntimePkgPath = path.join(resolvedPkgDir, 'code', 'godot.runtime.js');
  const godotSubEntryPath = path.join(resolvedPkgDir, 'subpackage', 'godot', 'game.js');
  const assetsSubEntryPath = path.join(resolvedPkgDir, 'subpackage', 'assets', 'game.js');

  for (const requiredFile of [
    gameJsPath,
    indexJsPath,
    gameJsonPath,
    projectConfigPath,
    hostRuntimePath,
    godotRuntimePkgPath,
    godotSubEntryPath,
    assetsSubEntryPath,
  ]) {
    assert(fs.existsSync(requiredFile) && fs.statSync(requiredFile).isFile(), `Missing required mini-game entry/file: ${requiredFile}`);
  }

  const gameJs = fs.readFileSync(gameJsPath, 'utf8');
  assert(gameJs.includes("require('./index.js')") && gameJs.includes('startMiniGame()'), 'game.js does not invoke startMiniGame() from ./index.js');
  const indexJs = fs.readFileSync(indexJsPath, 'utf8');
  assert(indexJs.includes("require('./code/runtime.js')") && indexJs.includes('Stage0MiniGameHost'), 'index.js does not boot Stage0MiniGameHost from ./code/runtime.js');
  const hostRuntimeJs = fs.readFileSync(hostRuntimePath, 'utf8');
  assert(
    hostRuntimeJs.includes('subpackage/godot/godot.wasm.br')
    && (hostRuntimeJs.includes('subpackage/assets/godot.pck.bin.txt') || hostRuntimeJs.includes('subpackage/assets/godot.pck')),
    'code/runtime.js missing expected subpackage WASM/PCK paths'
  );

  const gameJson = readJson(gameJsonPath);
  if (Object.prototype.hasOwnProperty.call(gameJson, 'workers')) {
    const workersDir = typeof gameJson.workers === 'string' ? gameJson.workers.trim() : '';
    assert(workersDir.length > 0, 'game.json must not contain an empty "workers" field (causes WeChat DevTools Error: game.json: ["workers"])');
    assert(fs.existsSync(path.join(resolvedPkgDir, workersDir)), `game.json workers directory does not exist: ${workersDir}`);
  }
  assert(Array.isArray(gameJson.subpackages), 'game.json missing subpackages array');
  const godotSub = gameJson.subpackages.find(s => s && s.name === 'godot');
  const assetsSub = gameJson.subpackages.find(s => s && s.name === 'assets');
  assert(godotSub && godotSub.root === 'subpackage/godot/', 'game.json must declare godot subpackage at subpackage/godot/');
  assert(assetsSub && assetsSub.root === 'subpackage/assets/', 'game.json must declare assets subpackage at subpackage/assets/');

  const projectConfig = readJson(projectConfigPath);
  assert(['minigame', 'game'].includes(projectConfig.compileType), `project.config.json compileType must be 'minigame' or 'game', got '${projectConfig.compileType}'`);
  assert.equal(projectConfig.miniprogramRoot, './', `project.config.json miniprogramRoot must be './', got '${projectConfig.miniprogramRoot}'`);

  // 3. Disk file ownership & exact SHA-256 comparison against package-manifest.json.
  const diskFiles = enumeratePackageFiles(resolvedPkgDir);
  const manifestFiles = [...(packageManifest.packageFiles || [])].sort((a, b) => a.path.localeCompare(b.path));
  assert.equal(diskFiles.length, manifestFiles.length, `Package file count mismatch on disk (${diskFiles.length}) vs package-manifest.json (${manifestFiles.length})`);
  for (let i = 0; i < diskFiles.length; i++) {
    const disk = diskFiles[i];
    const rec = manifestFiles[i];
    assert.equal(disk.path, rec.path, `Package file list mismatch: disk='${disk.path}' vs manifest='${rec.path}'`);
    assert.equal(disk.rawBytes, rec.rawBytes, `Package file byte size changed for ${disk.path}: disk=${disk.rawBytes} manifest=${rec.rawBytes}`);
    assert.equal(disk.sha256.toLowerCase(), rec.sha256.toLowerCase(), `Package file SHA-256 mismatch for ${disk.path}`);
  }

  // 4. Raw & decompressed WASM + runtime JS + template-hashes cross-check.
  const findTemplateHash = name => {
    const matches = templateHashes.filter(entry => path.basename(entry.path) === name);
    assert.equal(matches.length, 1, `Expected one template-hashes.json entry for ${name}`);
    return matches[0].sha256.toLowerCase();
  };
  const templateWasmSha = findTemplateHash('godot.wasm');
  const templateJsSha = findTemplateHash('godot.js');
  const templateRuntimeJsSha = findTemplateHash('godot.runtime.js');

  const webWasmBytes = fs.readFileSync(path.join(webDir, 'godot.wasm'));
  const webWasmBrBytes = fs.readFileSync(path.join(webDir, 'godot.wasm.br'));
  const pkgWasmBrBytes = fs.readFileSync(path.join(resolvedPkgDir, 'subpackage', 'godot', 'godot.wasm.br'));
  const decompressedWasmBytes = zlib.brotliDecompressSync(pkgWasmBrBytes);

  assert.equal(sha256(webWasmBytes), templateWasmSha, 'web/godot.wasm SHA-256 differs from template-hashes.json');
  assert(pkgWasmBrBytes.equals(webWasmBrBytes), 'subpackage/godot/godot.wasm.br differs from web/godot.wasm.br');
  assert(decompressedWasmBytes.equals(webWasmBytes), 'Decompressed subpackage/godot/godot.wasm.br differs from web/godot.wasm');
  assert.equal(sha256(decompressedWasmBytes), templateWasmSha, 'Decompressed godot.wasm.br SHA-256 differs from template-hashes.json');
  assert.equal(packageManifest.wasmDecompressedSha256.toLowerCase(), templateWasmSha, 'package-manifest.json wasmDecompressedSha256 differs from template-hashes.json');

  const webGodotJsBytes = fs.readFileSync(path.join(webDir, 'godot.js'));
  const webRuntimeJsBytes = fs.readFileSync(path.join(webDir, 'godot.runtime.js'));
  assert.equal(sha256(webGodotJsBytes), templateJsSha, 'web/godot.js SHA-256 differs from template-hashes.json');
  assert.equal(sha256(webRuntimeJsBytes), templateRuntimeJsSha, 'web/godot.runtime.js SHA-256 differs from template-hashes.json');
  assert(webGodotJsBytes.subarray(0, webRuntimeJsBytes.length).equals(webRuntimeJsBytes), 'web/godot.runtime.js is not the exact prefix of web/godot.js');

  const pkgRuntimeText = fs.readFileSync(godotRuntimePkgPath, 'utf8');
  assert(pkgRuntimeText.startsWith('globalThis.GodotCSXCreateModule='), 'code/godot.runtime.js missing GodotCSXCreateModule declaration');
  assert(pkgRuntimeText.includes('module.exports = globalThis.GodotCSXCreateModule;'), 'code/godot.runtime.js missing CommonJS export');

  // 5. PCK dual scenes, 4 scripts, C# source & hot-reload exclusion.
  const webPckBytes = fs.readFileSync(path.join(webDir, 'godot.pck'));
  const pkgPckTxtPath = path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
  const pkgPckPath = fs.existsSync(pkgPckTxtPath) ? pkgPckTxtPath : path.join(resolvedPkgDir, 'subpackage', 'assets', 'godot.pck');
  const pkgPckBytes = fs.readFileSync(pkgPckPath);
  assert(pkgPckBytes.equals(webPckBytes), `Packaged PCK (${path.basename(pkgPckPath)}) differs from web/godot.pck`);

  const pckFiles = unpackPck(pkgPckBytes);
  assertPckStripPolicy(pckFiles, expectedVariant, null);
  assert(pckFiles.has('managed/GodotCSX.Stage0.Managed.dll'), 'PCK missing managed/GodotCSX.Stage0.Managed.dll');
  assert(pckFiles.has('managed/GodotCSX.Stage0.Managed.runtimeconfig.json'), 'PCK missing managed runtimeconfig.json');
  assert(pckFiles.has('editor_scene.tscn'), 'PCK missing editor_scene.tscn');
  assert(pckFiles.has('scenes/collectible_item.tscn'), 'PCK missing scenes/collectible_item.tscn');

  const editorSceneText = pckFiles.get('editor_scene.tscn').toString('utf8');
  const subSceneText = pckFiles.get('scenes/collectible_item.tscn').toString('utf8');
  assert(!/\[ext_resource[^\n]*\.cs"/.test(editorSceneText), 'PCK editor_scene.tscn still retains .cs ext_resource');
  assert(!/\[ext_resource[^\n]*\.cs"/.test(subSceneText), 'PCK scenes/collectible_item.tscn still retains .cs ext_resource');

  for (const scriptPath of [
    'res://managed/MyCSharpNode.cs',
    'res://managed/HudPanelNode.cs',
    'res://managed/GameStateNode.cs',
  ]) {
    assert(editorSceneText.includes(`script_path = "${scriptPath}"`), `PCK editor_scene.tscn missing converted script binding for ${scriptPath}`);
  }
  assert(subSceneText.includes('script_path = "res://managed/CollectibleNode.cs"'), 'PCK scenes/collectible_item.tscn missing converted script binding for CollectibleNode.cs');

  // 6. Budgets (MB).
  const sizeSummary = summarizePackageSizes(diskFiles, budgets);
  assert(sizeSummary.budgets.mainPackagePassed, `Main package ${sizeSummary.mainPackageMB.toFixed(3)} MB exceeds ${budgets.mainPackageMB.toFixed(2)} MB`);
  assert(sizeSummary.budgets.godotSubpackagePassed, `godot subpackage ${sizeSummary.godotSubpackageMB.toFixed(3)} MB exceeds ${budgets.godotSubpackageMB.toFixed(2)} MB`);
  assert(sizeSummary.budgets.totalPackagePassed, `Total package ${sizeSummary.totalPackageMB.toFixed(3)} MB exceeds ${budgets.totalPackageMB.toFixed(2)} MB`);

  const packageFingerprint = computePackageFingerprint(diskFiles);

  return {
    status: 'passed',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    checkedAt: new Date().toISOString(),
    sourcePackageDir: resolvedPkgDir,
    runDir: resolvedRunDir,
    variant: expectedVariant,
    moduleProfile: expectedModuleProfile,
    miniGameHost: true,
    packageGeneratedAt: packageManifest.generatedAt || buildManifest.createdAt || null,
    packageFingerprint,
    appIdKind: classifyAppId(projectConfig.appid),
    aotModules: buildManifest.aotModules,
    entries: {
      mainEntry: 'game.js',
      subpackages: gameJson.subpackages,
      compileType: projectConfig.compileType,
      miniprogramRoot: projectConfig.miniprogramRoot,
    },
    hashes: {
      wasmRawSha256: templateWasmSha,
      wasmBrSha256: sha256(pkgWasmBrBytes),
      wasmDecompressedSha256: sha256(decompressedWasmBytes),
      pckSha256: sha256(pkgPckBytes),
      webGodotJsSha256: templateJsSha,
      webRuntimeJsSha256: templateRuntimeJsSha,
      packagedRuntimeJsSha256: sha256File(godotRuntimePkgPath),
    },
    pckInspection: {
      entryCount: pckFiles.size,
      containsPatchDll: pckFiles.has('hot-reload/patch.dll'),
      containsCSharpSources: false,
      convertedScenes: ['editor_scene.tscn', 'scenes/collectible_item.tscn'],
      convertedScripts: [
        'res://managed/CollectibleNode.cs',
        'res://managed/GameStateNode.cs',
        'res://managed/HudPanelNode.cs',
        'res://managed/MyCSharpNode.cs',
      ],
    },
    wasmRawBytes: webWasmBytes.length,
    wasmRawMB: bytesToMB(webWasmBytes.length, 3),
    wasmBrotliBytes: pkgWasmBrBytes.length,
    wasmBrotliMB: bytesToMB(pkgWasmBrBytes.length, 3),
    pckRawBytes: pkgPckBytes.length,
    pckRawMB: bytesToMB(pkgPckBytes.length, 3),
    ...sizeSummary,
    fileCount: diskFiles.length,
    files: diskFiles,
  };
}

function copyDirectoryRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
    }
  }
}

function resolveRequestedAppId({ explicitAppId = null, envAppId = null, appIdConfigPath = null } = {}) {
  const cleanExplicit = typeof explicitAppId === 'string' ? explicitAppId.trim() : '';
  if (cleanExplicit) {
    return {
      appId: cleanExplicit,
      source: 'cli-arg',
      appIdKind: classifyAppId(cleanExplicit),
      configPath: null,
    };
  }
  const cleanEnv = typeof envAppId === 'string' ? envAppId.trim() : '';
  if (cleanEnv) {
    return {
      appId: cleanEnv,
      source: 'env:GODOTCSX_WECHAT_APP_ID',
      appIdKind: classifyAppId(cleanEnv),
      configPath: null,
    };
  }
  const cleanCfg = typeof appIdConfigPath === 'string' ? appIdConfigPath.trim() : '';
  if (cleanCfg) {
    let resolved = path.resolve(cleanCfg);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      resolved = path.join(resolved, 'project.config.json');
    }
    const baseName = path.basename(resolved).toLowerCase();
    if (baseName === 'project.private.config.json' || baseName.includes('private')) {
      throw new Error(`Refusing to read private WeChat configuration file: ${baseName}. Only public project.config.json is permitted.`);
    }
    if (baseName !== 'project.config.json') {
      throw new Error(`Reference AppID config must be a public project.config.json file, got: ${baseName}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Reference project.config.json not found: ${resolved}`);
    }
    let parsed;
    try {
      parsed = readJson(resolved);
    } catch (error) {
      throw new Error(`Failed to parse reference project.config.json: ${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Reference project.config.json must contain a JSON object.');
    }
    const candidate = typeof parsed.appid === 'string' ? parsed.appid.trim() : '';
    if (!candidate) {
      throw new Error('Reference project.config.json does not contain a non-empty appid string.');
    }
    if (isPlaceholderAppId(candidate)) {
      throw new Error('Reference project.config.json only contains placeholder touristappid.');
    }
    if (!/^wx[0-9a-f]{16}$/i.test(candidate)) {
      throw new Error('Reference project.config.json appid does not match valid WeChat AppID format.');
    }
    // Extract ONLY appid; never copy setting, libVersion, or other fields from reference config.
    return {
      appId: candidate,
      source: 'reference-project-config',
      appIdKind: 'configured:redacted',
      configPath: resolved,
    };
  }
  return {
    appId: null,
    source: 'none',
    appIdKind: 'placeholder:touristappid',
    configPath: null,
  };
}

function stageIsolatedDevToolsProject({
  preflight,
  stagedDir,
  requestedAppId = null,
  appIdSource = 'none',
  alignCompileType = true,
  budgets = DEFAULT_BUDGETS_MB,
}) {
  assert(preflight && preflight.status === 'passed', 'Preflight must pass before staging an isolated DevTools copy');
  const resolvedSource = path.resolve(preflight.sourcePackageDir);
  const resolvedStaged = path.resolve(stagedDir);

  assert(!isWithinOrSame(resolvedSource, resolvedStaged), 'Isolated staged directory must not equal or be inside the source package directory');
  assert(!isWithinOrSame(resolvedStaged, resolvedSource), 'Source package directory must not be inside the staged directory');
  const stage1Root = path.join(REPO_ROOT, '.generated-checks', 'work-orders', 'stage1');
  const protectedStageDirs = [
    path.join(stage1Root, 'stage1-007'),
    path.join(stage1Root, 'stage1-008'),
    path.join(stage1Root, 'stage1-009', 'implementation-01'),
    path.join(stage1Root, 'stage1-009', 'implementation-02'),
    path.join(stage1Root, 'stage1-009', 'verification-03'),
  ];
  const stage1_009Dir = path.join(stage1Root, 'stage1-009');
  if (fs.existsSync(stage1_009Dir)) {
    for (const entry of fs.readdirSync(stage1_009Dir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^review-/i.test(entry.name)) {
        protectedStageDirs.push(path.join(stage1_009Dir, entry.name));
      }
    }
  }
  for (const protectedDir of protectedStageDirs) {
    assert(!isWithinOrSame(protectedDir, resolvedStaged), `Refusing to stage inside read-only archived directory: ${protectedDir}`);
  }

  const allowedRoot = isWithinOrSame(REPO_ROOT, resolvedStaged) || isWithinOrSame(os.tmpdir(), resolvedStaged);
  assert(allowedRoot, 'Staged directory must be inside repository or system temp directory');

  // P0 safety: NEVER recursively delete or overwrite an existing caller directory or non-empty target!
  if (fs.existsSync(resolvedStaged)) {
    const existingStat = fs.statSync(resolvedStaged);
    assert(existingStat.isDirectory(), `Refusing to stage over existing non-directory path: ${resolvedStaged}`);
    const existingEntries = fs.readdirSync(resolvedStaged);
    assert.equal(
      existingEntries.length,
      0,
      `Refusing to stage into non-empty directory '${resolvedStaged}' (${existingEntries.length} existing entries). Provide a fresh empty target or unique subdirectory.`
    );
  }
  copyDirectoryRecursive(resolvedSource, resolvedStaged);

  const sourceConfigPath = path.join(resolvedSource, 'project.config.json');
  const stagedConfigPath = path.join(resolvedStaged, 'project.config.json');
  const sourceConfigRaw = fs.readFileSync(sourceConfigPath, 'utf8');
  const sourceConfig = JSON.parse(sourceConfigRaw);
  const stagedConfig = JSON.parse(sourceConfigRaw);

  const allowedConfigDiffs = [];
  const changedFields = [];
  const trimmedAppId = typeof requestedAppId === 'string' ? requestedAppId.trim() : '';
  const appIdInjected = Boolean(trimmedAppId) && trimmedAppId !== sourceConfig.appid;
  const compileTypeAligned = Boolean(alignCompileType) && stagedConfig.compileType !== 'game';

  if (appIdInjected) {
    stagedConfig.appid = trimmedAppId;
    stagedConfig.setting = { ...(stagedConfig.setting || {}), urlCheck: false };
    changedFields.push({
      field: 'appid',
      before: classifyAppId(sourceConfig.appid),
      after: classifyAppId(trimmedAppId),
      source: appIdSource,
    });
  }
  if (compileTypeAligned) {
    changedFields.push({
      field: 'compileType',
      before: sourceConfig.compileType,
      after: 'game',
    });
    stagedConfig.compileType = 'game';
  }

  const configModified = appIdInjected || compileTypeAligned;
  if (configModified) {
    fs.writeFileSync(stagedConfigPath, `${JSON.stringify(stagedConfig, null, 2)}\n`, 'utf8');
    allowedConfigDiffs.push({
      path: 'project.config.json',
      reason: [
        appIdInjected ? `Isolated copy AppID injection (${appIdSource}) and urlCheck=false` : null,
        compileTypeAligned ? 'Aligned WeChat MiniGame compileType to canonical "game" without altering libVersion or SDK settings' : null,
      ].filter(Boolean).join('; '),
      previousAppIdKind: classifyAppId(sourceConfig.appid),
      newAppIdKind: classifyAppId(stagedConfig.appid),
      libVersionPreserved: stagedConfig.libVersion,
      changedFields,
      sizeDeltaBytes: fs.statSync(stagedConfigPath).size - fs.statSync(sourceConfigPath).size,
      sizeDeltaMB: bytesToMB(Math.abs(fs.statSync(stagedConfigPath).size - fs.statSync(sourceConfigPath).size), 3),
    });
  }

  // Re-verify all staged files: every file except allowed config diff must match source byte-for-byte.
  const stagedFiles = enumeratePackageFiles(resolvedStaged);
  const sourceFilesMap = new Map(preflight.files.map(item => [item.path, item]));
  assert.equal(stagedFiles.length, preflight.files.length, 'Staged file count differs from preflight source');
  for (const sf of stagedFiles) {
    const srcFile = sourceFilesMap.get(sf.path);
    assert(srcFile, `Unexpected extra file in staged directory: ${sf.path}`);
    if (sf.path === 'project.config.json' && configModified) {
      continue;
    }
    assert.equal(sf.sha256, srcFile.sha256, `Staged file ${sf.path} differs from source archive`);
  }

  // Re-measure budgets on staged copy.
  const stagedSizes = summarizePackageSizes(stagedFiles, budgets);
  assert(stagedSizes.budgets.allPassed, 'Staged copy exceeded WeChat mini-game package budgets');

  // Re-verify source archive fingerprint was NOT mutated!
  const postSourceFingerprint = computePackageFingerprint(enumeratePackageFiles(resolvedSource));
  assert.equal(postSourceFingerprint, preflight.packageFingerprint, 'Source archived package changed during staging!');

  return {
    status: 'passed',
    stagedAt: new Date().toISOString(),
    sourcePackageDir: resolvedSource,
    stagedDir: resolvedStaged,
    sourceUntouched: true,
    sourcePackageFingerprint: preflight.packageFingerprint,
    stagedPackageFingerprint: computePackageFingerprint(stagedFiles),
    appIdInjected,
    appIdSource: appIdInjected ? appIdSource : 'none',
    appIdKind: classifyAppId(stagedConfig.appid),
    isPlaceholderAppId: isPlaceholderAppId(stagedConfig.appid),
    compileType: stagedConfig.compileType,
    libVersion: stagedConfig.libVersion,
    allowedConfigDiffs,
    ...stagedSizes,
  };
}

function auditStagedProjectAfterIdeOpen({
  preflight,
  staging,
  budgets = DEFAULT_BUDGETS_MB,
}) {
  assert(preflight && staging, 'preflight and staging records are required');
  const resolvedSource = path.resolve(preflight.sourcePackageDir);
  const resolvedStaged = path.resolve(staging.stagedDir);

  // Check source archive remains 100% untouched.
  const sourceFingerprintNow = computePackageFingerprint(enumeratePackageFiles(resolvedSource));
  assert.equal(sourceFingerprintNow, preflight.packageFingerprint, 'Read-only archived source package changed after IDE open!');

  const stagedFiles = enumeratePackageFiles(resolvedStaged);
  const sourceFilesMap = new Map(preflight.files.map(item => [item.path, item]));
  const stagedFilesMap = new Map(stagedFiles.map(item => [item.path, item]));
  const ideConfigDiffs = [];

  // Verify the FULL file set: neither missing required files nor unexpected extra files are permitted!
  for (const expectedFile of preflight.files) {
    assert(
      stagedFilesMap.has(expectedFile.path),
      `Missing required package file in staged project after IDE open: ${expectedFile.path}`
    );
  }
  assert.equal(
    stagedFiles.length,
    preflight.files.length,
    `Staged package file count (${stagedFiles.length}) differs from preflight source (${preflight.files.length})`
  );

  // Determine exact expected project.config.json mutations from this run's allowedConfigDiffs.
  const expectedConfigFields = new Set();
  const allowedDiffEntries = Array.isArray(staging.allowedConfigDiffs) ? staging.allowedConfigDiffs : [];
  for (const diffEntry of allowedDiffEntries) {
    if (diffEntry && diffEntry.path === 'project.config.json' && Array.isArray(diffEntry.changedFields)) {
      for (const f of diffEntry.changedFields) {
        if (f && f.field) expectedConfigFields.add(f.field);
      }
    }
  }
  if (staging.appIdInjected) expectedConfigFields.add('appid');

  for (const sf of stagedFiles) {
    const srcFile = sourceFilesMap.get(sf.path);
    assert(srcFile, `Unexpected non-config file created inside staged package: ${sf.path}`);
    if (sf.sha256 !== srcFile.sha256) {
      assert.equal(sf.path, 'project.config.json', `Unexpected mutation of non-config package file after IDE open: ${sf.path}`);
      let beforeObj;
      let afterObj;
      try {
        beforeObj = readJson(path.join(resolvedSource, sf.path));
      } catch (err) {
        assert.fail(`Failed to parse source project.config.json during post-open audit: ${err.message}`);
      }
      try {
        afterObj = readJson(path.join(resolvedStaged, sf.path));
      } catch (err) {
        assert.fail(`Failed to parse staged project.config.json after IDE open: ${err.message}`);
      }
      assert(afterObj && typeof afterObj === 'object' && !Array.isArray(afterObj), 'Staged project.config.json must be a JSON object');

      const changedFields = [];
      for (const key of new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])) {
        if (JSON.stringify(beforeObj[key]) !== JSON.stringify(afterObj[key])) {
          if (key === 'appid') {
            assert(
              expectedConfigFields.has('appid'),
              'Unexpected project.config.json appid change after IDE open (not in allowedConfigDiffs)'
            );
            changedFields.push({ field: 'appid', before: classifyAppId(beforeObj[key]), after: classifyAppId(afterObj[key]) });
          } else if (key === 'compileType') {
            assert(
              expectedConfigFields.has('compileType') && afterObj.compileType === 'game',
              `Unexpected project.config.json compileType change after IDE open: ${beforeObj[key]} -> ${afterObj[key]}`
            );
            changedFields.push({ field: 'compileType', before: beforeObj[key], after: afterObj[key] });
          } else if (key === 'setting') {
            assert(
              expectedConfigFields.has('appid'),
              'Unexpected project.config.json setting mutation after IDE open without AppID injection'
            );
            const beforeSetting = (beforeObj.setting && typeof beforeObj.setting === 'object') ? beforeObj.setting : {};
            const afterSetting = (afterObj.setting && typeof afterObj.setting === 'object') ? afterObj.setting : {};
            for (const sk of new Set([...Object.keys(beforeSetting), ...Object.keys(afterSetting)])) {
              if (JSON.stringify(beforeSetting[sk]) !== JSON.stringify(afterSetting[sk])) {
                assert(
                  sk === 'urlCheck' && afterSetting.urlCheck === false,
                  `Unexpected project.config.json setting.${sk} mutation after IDE open: ${JSON.stringify(beforeSetting[sk])} -> ${JSON.stringify(afterSetting[sk])}`
                );
              }
            }
            changedFields.push({ field: 'setting.urlCheck', before: beforeSetting.urlCheck, after: afterSetting.urlCheck });
          } else {
            assert.fail(
              `Unexpected project.config.json field mutation after IDE open: '${key}' changed from ${JSON.stringify(beforeObj[key])} to ${JSON.stringify(afterObj[key])}`
            );
          }
        }
      }
      ideConfigDiffs.push({
        path: sf.path,
        previousBytes: srcFile.rawBytes,
        previousMB: bytesToMB(srcFile.rawBytes, 3),
        currentBytes: sf.rawBytes,
        currentMB: bytesToMB(sf.rawBytes, 3),
        sizeDeltaBytes: sf.rawBytes - srcFile.rawBytes,
        sizeDeltaMB: bytesToMB(Math.abs(sf.rawBytes - srcFile.rawBytes), 3),
        sha256Changed: true,
        changedFields,
      });
    }
  }

  const ideGeneratedFiles = [];
  const privateCfg = path.join(resolvedStaged, 'project.private.config.json');
  if (fs.existsSync(privateCfg)) {
    const size = fs.statSync(privateCfg).size;
    ideGeneratedFiles.push({ path: 'project.private.config.json', rawBytes: size, rawMB: bytesToMB(size, 3) });
  }

  const remeasured = summarizePackageSizes(stagedFiles, budgets);
  assert(remeasured.budgets.allPassed, 'Staged copy exceeded package budgets after IDE open');

  return {
    auditedAt: new Date().toISOString(),
    sourceUntouched: true,
    ideConfigDiffs,
    ideGeneratedFiles,
    stagedPackageFingerprintAfterOpen: computePackageFingerprint(stagedFiles),
    ...remeasured,
  };
}

function detectWeChatDevTools(explicitPath = null) {
  const candidates = [];
  if (explicitPath) {
    candidates.push(path.resolve(explicitPath));
  } else {
    if (process.env.WECHAT_DEVTOOLS_CLI) candidates.push(path.resolve(process.env.WECHAT_DEVTOOLS_CLI));
    candidates.push(...DEFAULT_DEVTOOLS_CANDIDATES);
  }

  let cliPath = null;
  let exePath = null;
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) {
      const c = path.join(candidate, 'cli.bat');
      const e = path.join(candidate, '微信开发者工具.exe');
      if (fs.existsSync(c)) cliPath = c;
      if (fs.existsSync(e)) exePath = e;
      if (cliPath || exePath) break;
    } else if (stat.isFile()) {
      const lower = path.basename(candidate).toLowerCase();
      const dir = path.dirname(candidate);
      if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
        cliPath = candidate;
        const e = path.join(dir, '微信开发者工具.exe');
        if (fs.existsSync(e)) exePath = e;
      } else {
        exePath = candidate;
        const c = path.join(dir, 'cli.bat');
        if (fs.existsSync(c)) cliPath = c;
      }
      break;
    }
  }

  let version = null;
  let nwVersion = null;
  if (cliPath || exePath) {
    const baseDir = path.dirname(cliPath || exePath);
    const verFile = path.join(baseDir, 'version');
    if (fs.existsSync(verFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(verFile, 'utf8'));
        nwVersion = parsed.latestNw || null;
      } catch {}
    }
    const pkgFile = path.join(baseDir, 'package.json');
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        if (parsed.version) version = parsed.version;
      } catch {}
    }
    if (!version && exePath && process.platform === 'win32') {
      const probe = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.ProductVersion`,
      ], { encoding: 'utf8', timeout: 8000 });
      if (probe.status === 0 && probe.stdout.trim()) {
        version = probe.stdout.trim();
      }
    }
  }

  return {
    installed: Boolean(cliPath || exePath),
    cliAvailable: Boolean(cliPath),
    cliPath,
    exePath,
    version,
    nwVersion,
  };
}

function runDevToolsCli(cliPath, args, { timeoutMs = 45000, secrets = [] } = {}) {
  assert(cliPath && fs.existsSync(cliPath), `WeChat DevTools CLI not found: ${cliPath}`);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', cliPath, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const durationMs = Date.now() - t0;
  const rawCombined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const redactedOutput = redactSensitiveText(rawCombined, secrets);
  const portMatch = redactedOutput.match(/http:\/\/127\.0\.0\.1:(\d+)/);
  const parsedError = parseDevToolsCliError(redactedOutput);
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    command: redactSensitiveText(`cli.bat ${args.join(' ')}`, secrets),
    exitCode: result.status,
    signal: result.signal || null,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    errorMessage: result.error ? redactSensitiveText(result.error.message, secrets) : null,
    servicePort: portMatch ? Number(portMatch[1]) : null,
    servicePortBlocked: parsedError.servicePortBlocked,
    cliError: parsedError,
    output: redactedOutput,
  };
}

function detectConnectedDevices() {
  const android = { toolAvailable: false, devices: [] };
  const adbCheck = spawnSync('adb', ['devices', '-l'], { encoding: 'utf8', timeout: 8000 });
  if (!adbCheck.error && adbCheck.status === 0) {
    android.toolAvailable = true;
    const lines = (adbCheck.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('List of devices') || line.startsWith('*')) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        android.devices.push({ serialRedacted: `android-${sha256(Buffer.from(parts[0])).slice(0, 8)}`, state: parts[1] });
      }
    }
  }
  const ios = { toolAvailable: false, devices: [] };
  const ideviceCheck = spawnSync('idevice_id', ['-l'], { encoding: 'utf8', timeout: 5000 });
  if (!ideviceCheck.error && ideviceCheck.status === 0) {
    ios.toolAvailable = true;
    const lines = (ideviceCheck.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      ios.devices.push({ udidRedacted: `ios-${sha256(Buffer.from(line)).slice(0, 8)}` });
    }
  }
  return { android, ios };
}

function isTemplatePlaceholder(value) {
  return typeof value === 'string' && /^\s*<[^>]+>\s*$/.test(value);
}

function normalizeLogInput(rawInput) {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{')) {
      try {
        return normalizeLogInput(JSON.parse(trimmed));
      } catch {}
    }
    return {
      metadata: {},
      lines: rawInput.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      records: [],
      automatorLines: [],
      rawText: rawInput,
    };
  }
  assert(rawInput && typeof rawInput === 'object', 'Log input must be an object or string');
  const lines = [];
  const records = [];
  const automatorLines = [];
  if (Array.isArray(rawInput.lines)) {
    for (const item of rawInput.lines) lines.push(String(item));
  }
  if (Array.isArray(rawInput.records)) {
    for (const rec of rawInput.records) {
      if (rec && typeof rec === 'object') {
        const text = String(rec.text ?? '');
        records.push({ level: String(rec.level ?? 'log'), text, t: rec.t ?? null });
        if (!Array.isArray(rawInput.lines)) lines.push(text);
      } else {
        const text = String(rec);
        records.push({ level: 'log', text, t: null });
        if (!Array.isArray(rawInput.lines)) lines.push(text);
      }
    }
  }
  if (Array.isArray(rawInput.automatorLines)) {
    for (const line of rawInput.automatorLines) automatorLines.push(String(line));
  }
  if (Array.isArray(rawInput.events)) {
    for (const ev of rawInput.events) {
      if (ev && typeof ev === 'object') {
        if (Array.isArray(ev.values)) {
          for (const v of ev.values) lines.push(String(v));
        } else if (typeof ev.message === 'string') {
          lines.push(ev.message);
        }
        if (ev.type === 'exception' || ev.type === 'error' || ev.type === 'unhandledrejection') {
          lines.push(`Uncaught ${ev.detail || ev.message || JSON.stringify(ev.details || ev)}`);
        }
      } else if (typeof ev === 'string') {
        lines.push(ev);
      }
    }
  }
  if (typeof rawInput.rawLog === 'string') {
    for (const line of rawInput.rawLog.split(/\r?\n/)) {
      const t = line.trim();
      if (t) lines.push(t);
    }
  }
  return {
    metadata: rawInput,
    lines,
    records,
    automatorLines,
    rawText: `${JSON.stringify({
      environment: rawInput.environment || null,
      targetEnvironment: rawInput.targetEnvironment || null,
      browser: rawInput.browser || null,
      testUrl: rawInput.testUrl || null,
    })}\n${lines.join('\n')}\n${records.map(r => r.text).join('\n')}\n${automatorLines.join('\n')}`,
  };
}

function verifyWeChatRuntimeLog({
  logInput,
  preflight,
  targetEnvironment = 'wechat-devtools',
  expectedVariant = null,
}) {
  assert(VALID_TARGET_ENVIRONMENTS.includes(targetEnvironment), `Invalid targetEnvironment: ${targetEnvironment}`);
  assert(preflight && preflight.status === 'passed', 'Valid preflight report is required before verifying runtime logs');

  const variant = expectedVariant || preflight.variant;
  const runtimeVariant = variant === 'interpreter' ? 'INTERPRETER' : 'AOT';
  const normalized = normalizeLogInput(logInput);
  const meta = normalized.metadata || {};
  const lines = normalized.lines;
  const records = normalized.records;
  const automatorLines = normalized.automatorLines;

  assert(lines.length > 0, 'Runtime log contains no console lines');

  // 1. Anti-spoofing: strictly reject Chrome Worker simulation logs masquerading as real IDE / device logs.
  const spoofHits = CHROME_SIMULATION_INDICATORS.filter(indicator => normalized.rawText.includes(indicator));
  assert.equal(
    spoofHits.length,
    0,
    `Rejected Chrome simulation log masquerading as ${targetEnvironment} evidence (matched: ${spoofHits.join(', ')})`
  );

  // 2. Strict environment, capture-type, and device consistency checks.
  assert(
    typeof meta.targetEnvironment === 'string' && meta.targetEnvironment.trim().length > 0,
    `Runtime log must declare targetEnvironment matching '${targetEnvironment}'`
  );
  assert.equal(
    meta.targetEnvironment,
    targetEnvironment,
    `Log targetEnvironment '${meta.targetEnvironment}' does not match expected '${targetEnvironment}'`
  );
  assert(!isTemplatePlaceholder(meta.runId), 'Runtime log runId must not be an unfilled template placeholder');
  assert(!isTemplatePlaceholder(meta.baseLibVersion), 'Runtime log baseLibVersion must not be an unfilled template placeholder');

  const isDiagnosticCapture = (typeof meta.kind === 'string' && meta.kind.startsWith('diagnostic'))
    || Boolean(meta.payloadIntegrity)
    || meta.diagnosticFileFound !== undefined
    || meta.automatorConnected !== undefined;

  if (targetEnvironment === 'wechat-devtools') {
    if (meta.platform != null) {
      assert.equal(String(meta.platform).toLowerCase(), 'devtools', `Expected platform='devtools' for wechat-devtools log, got '${meta.platform}'`);
    }
    const ver = meta.devtoolsVersion || (meta.automatorToolInfo && meta.automatorToolInfo.version) || null;
    assert(typeof ver === 'string' && ver.trim().length > 0 && !isTemplatePlaceholder(ver), 'wechat-devtools runtime log must include a real devtoolsVersion');
  } else {
    // Physical device targets must NEVER accept simulator / diagnostic-copy captures!
    assert(!isDiagnosticCapture, `Rejected simulator/diagnostic capture submitted as '${targetEnvironment}' physical device evidence`);
    assert(String(meta.platform || '').toLowerCase() !== 'devtools', `Rejected devtools simulator platform submitted as '${targetEnvironment}'`);
    assert(!meta.devtoolsVersion, `Physical device log for '${targetEnvironment}' must not carry simulator devtoolsVersion`);
    assert(meta.deviceInfo && typeof meta.deviceInfo === 'object', `Physical device log for '${targetEnvironment}' must include deviceInfo`);
    for (const field of ['os', 'osVersion', 'model', 'wechatVersion']) {
      const val = meta.deviceInfo[field];
      assert(typeof val === 'string' && val.trim().length > 0 && !isTemplatePlaceholder(val), `deviceInfo.${field} is required for '${targetEnvironment}'`);
    }
    if (targetEnvironment === 'android-device') {
      assert(/^android$/i.test(meta.deviceInfo.os.trim()), `Expected deviceInfo.os='Android' for android-device, got '${meta.deviceInfo.os}'`);
      if (meta.platform != null) {
        assert(/^android$/i.test(String(meta.platform).trim()), `Expected platform='android' for android-device, got '${meta.platform}'`);
      }
    } else if (targetEnvironment === 'ios-high-perf-on' || targetEnvironment === 'ios-high-perf-off') {
      assert(/^ios$/i.test(meta.deviceInfo.os.trim()), `Expected deviceInfo.os='iOS' for ${targetEnvironment}, got '${meta.deviceInfo.os}'`);
      const expectedHighPerf = targetEnvironment === 'ios-high-perf-on';
      assert.strictEqual(
        meta.deviceInfo.iosHighPerformanceMode,
        expectedHighPerf,
        `${targetEnvironment} requires deviceInfo.iosHighPerformanceMode === ${expectedHighPerf}, got ${JSON.stringify(meta.deviceInfo.iosHighPerformanceMode)}`
      );
      if (meta.platform != null) {
        assert(/^ios$/i.test(String(meta.platform).trim()), `Expected platform='ios' for ${targetEnvironment}, got '${meta.platform}'`);
      }
    }
  }

  // 3. Full package fingerprint & freshness binding (WASM + PCK hashes alone cannot prove identical JS host!).
  assert(meta.capturedAt && !isTemplatePlaceholder(meta.capturedAt) && !Number.isNaN(Date.parse(meta.capturedAt)), 'Runtime log must include a valid ISO-8601 capturedAt timestamp');
  if (preflight.packageGeneratedAt && !Number.isNaN(Date.parse(preflight.packageGeneratedAt))) {
    assert(
      Date.parse(meta.capturedAt) >= Date.parse(preflight.packageGeneratedAt),
      `Stale runtime log rejected: capturedAt (${meta.capturedAt}) predates package generatedAt (${preflight.packageGeneratedAt})`
    );
  }
  assert(
    typeof meta.sourcePackageFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(meta.sourcePackageFingerprint),
    'Runtime log must include a 64-hex sourcePackageFingerprint binding the full package (WASM/PCK hashes alone cannot rule out JS host drift)'
  );
  assert.equal(
    meta.sourcePackageFingerprint.toLowerCase(),
    preflight.packageFingerprint.toLowerCase(),
    'Runtime log sourcePackageFingerprint does not match preflight package'
  );
  if (meta.wasmDecompressedSha256) {
    assert.equal(
      meta.wasmDecompressedSha256.toLowerCase(),
      preflight.hashes.wasmDecompressedSha256.toLowerCase(),
      'Runtime log wasmDecompressedSha256 does not match preflight package'
    );
  }
  if (meta.pckSha256) {
    assert.equal(
      meta.pckSha256.toLowerCase(),
      preflight.hashes.pckSha256.toLowerCase(),
      'Runtime log pckSha256 does not match preflight package'
    );
  }
  if (meta.variant) {
    assert.equal(meta.variant, variant, `Runtime log variant '${meta.variant}' mismatches expected '${variant}'`);
  }
  if (meta.moduleProfile) {
    assert.equal(meta.moduleProfile, preflight.moduleProfile, `Runtime log moduleProfile '${meta.moduleProfile}' mismatches expected '${preflight.moduleProfile}'`);
  }

  // 4. Reject ANY fatal error, wx exception, or automator exception across ALL channels FIRST so exact fatal reasons always surface.
  const fatalIssues = [];
  if (typeof meta.recordCount === 'number' && Array.isArray(meta.records) && meta.recordCount !== meta.records.length) {
    assert.fail(`Runtime log recordCount (${meta.recordCount}) does not match records.length (${meta.records.length})`);
  }
  if (typeof meta.automatorEventCount === 'number' && Array.isArray(meta.automatorLines) && meta.automatorEventCount !== meta.automatorLines.length) {
    assert.fail(`Runtime log automatorEventCount (${meta.automatorEventCount}) does not match automatorLines.length (${meta.automatorLines.length})`);
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (/^(?:wx\.onError|wx\.onUnhandledRejection|error|exception|fatal)$/i.test(rec.level) || /error|exception|rejection|fatal/i.test(rec.level)) {
      fatalIssues.push(`record#${i}[${rec.level}]:${redactSensitiveText(rec.text)}`);
      continue;
    }
    if (FATAL_LOG_PATTERNS.some(pattern => pattern.test(rec.text))) {
      fatalIssues.push(`record#${i}:${redactSensitiveText(rec.text)}`);
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FATAL_LOG_PATTERNS.some(pattern => pattern.test(line))) {
      fatalIssues.push(`line#${i}:${redactSensitiveText(line)}`);
    }
  }
  for (let i = 0; i < automatorLines.length; i++) {
    const line = automatorLines[i];
    if (/App\.exceptionThrown|exception|error|fatal|halted/i.test(line) || FATAL_LOG_PATTERNS.some(pattern => pattern.test(line))) {
      fatalIssues.push(`automator#${i}:${redactSensitiveText(line)}`);
    }
  }
  assert.equal(
    fatalIssues.length,
    0,
    `Runtime log contains ${fatalIssues.length} fatal/failure event(s): ${fatalIssues.slice(0, 3).join(' | ')}`
  );
  if (Array.isArray(meta.fatalEvents) && meta.fatalEvents.length > 0) {
    assert.fail(`Runtime log metadata reports ${meta.fatalEvents.length} fatal event(s)`);
  }
  if (meta.error) {
    assert.fail(`Runtime log metadata reports error: ${redactSensitiveText(meta.error)}`);
  }

  // 5. Diagnostic capture integrity checks (capture success, non-entry file hashes, known game.js wrapper only).
  let diagnosticDiskVerified = false;
  if (isDiagnosticCapture) {
    assert.equal(meta.diagnosticFileFound, true, 'Diagnostic capture must confirm diagnosticFileFound === true');
    assert.equal(meta.cliAutoExitCode, 0, `Diagnostic capture cliAutoExitCode must be 0, got ${meta.cliAutoExitCode}`);
    assert(!meta.cliAutoError || !meta.cliAutoError.hasError, `Diagnostic capture reports CLI error: ${JSON.stringify(meta.cliAutoError)}`);
    assert(meta.payloadIntegrity && typeof meta.payloadIntegrity === 'object', 'Diagnostic capture must include payloadIntegrity');
    assert.strictEqual(
      meta.payloadIntegrity.allNonEntryFilesIdentical,
      true,
      'Diagnostic capture payloadIntegrity.allNonEntryFilesIdentical must be true'
    );
    const expectedNonEntryFiles = (preflight.files || []).filter(f => f.path !== 'game.js' && f.path !== 'project.config.json');
    assert.equal(
      Number(meta.payloadIntegrity.checkedFileCount),
      expectedNonEntryFiles.length,
      `Diagnostic payloadIntegrity.checkedFileCount (${meta.payloadIntegrity.checkedFileCount}) mismatches preflight non-entry file count (${expectedNonEntryFiles.length})`
    );
    if (meta.payloadIntegrity.entryWrapperVerified !== undefined) {
      assert.strictEqual(meta.payloadIntegrity.entryWrapperVerified, true, 'Diagnostic capture entryWrapperVerified must be true');
    }
    assert(Array.isArray(meta.records) && meta.records.length > 0, 'Diagnostic capture must include non-empty records array');
    if (Array.isArray(meta.lines)) {
      assert.equal(meta.lines.length, meta.records.length, 'Diagnostic capture lines/records length mismatch');
      for (let i = 0; i < meta.records.length; i++) {
        assert.equal(String(meta.records[i].text ?? ''), String(meta.lines[i] ?? ''), `Diagnostic capture records[${i}] disagrees with lines[${i}]`);
      }
    }
    assert(typeof meta.stagedDir === 'string' && meta.stagedDir.length > 0, 'Diagnostic capture must record stagedDir for on-disk file & entry verification');
    const resolvedDiagDir = path.resolve(meta.stagedDir);
    assert(fs.existsSync(resolvedDiagDir), `Diagnostic stagedDir missing on disk: ${resolvedDiagDir}`);
    for (const f of expectedNonEntryFiles) {
      const candidate = path.join(resolvedDiagDir, ...f.path.split('/'));
      assert(fs.existsSync(candidate), `Diagnostic stagedDir missing required runtime/asset file: ${f.path}`);
      assert.equal(sha256File(candidate), f.sha256, `Diagnostic stagedDir file SHA-256 differs from acceptance package: ${f.path}`);
    }
    // Verify diagnostic game.js ONLY adds the known console/wx.onError wrapper around the exact source game.js!
    const sourceGameJsPath = path.join(path.resolve(preflight.sourcePackageDir), 'game.js');
    const stagedGameJsPath = path.join(resolvedDiagDir, 'game.js');
    assert(fs.existsSync(sourceGameJsPath) && fs.existsSync(stagedGameJsPath), 'Cannot verify diagnostic game.js wrapper against source game.js');
    const origGameJs = fs.readFileSync(sourceGameJsPath, 'utf8');
    const stagedGameJs = fs.readFileSync(stagedGameJsPath, 'utf8');
    const expectedUniqueFile = meta.uniqueFileName || (meta.runId ? `godotcsx-stage1-009-${meta.runId}.json` : null);
    assert(expectedUniqueFile && meta.runId, 'Diagnostic capture must include runId for entry wrapper verification');
    const expectedWrapped = buildDiagnosticGameJsWrapper(origGameJs, expectedUniqueFile, meta.runId);
    assert.equal(
      stagedGameJs,
      expectedWrapped,
      'Diagnostic stagedDir/game.js does not match the exact known read-only capture wrapper around source game.js'
    );
    diagnosticDiskVerified = true;
  }

  // 6. Real game.js host chain markers (strictly excluding Chrome-simulation-only markers).
  for (const marker of REAL_MINIGAME_HOST_MARKERS) {
    assert(lines.some(line => line.includes(marker)), `Missing real mini-game host marker: ${marker}`);
  }

  // 7. Full Stage 1 4-script / dual-scene / Signal / QueueFree / Control / hot-reload markers.
  const requiredStage1 = getRequiredStage1Markers(variant);
  for (const marker of requiredStage1) {
    assert(lines.some(line => line.includes(marker)), `Missing Stage 1 marker: ${marker}`);
  }
  if (variant === 'aot-strip') {
    assert(lines.some(line => line.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP')), 'aot-strip must emit GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP');
    assert(!lines.some(line => line.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS')), 'aot-strip must NOT emit GODOTCSX_CHECK_HOT_RELOAD=PASS');
  } else {
    assert(lines.some(line => line.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS result=42')), `${variant} must emit GODOTCSX_CHECK_HOT_RELOAD=PASS result=42`);
  }

  const supplementalRequired = [
    'GODOTCSX_API_TABLE=PASS methods=38 ',
    'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
    'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
    'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
    `GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`,
    `GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`,
    'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
    ...(variant !== 'interpreter' ? ['GODOTCSX_CHECK_AOT_SCENE=PASS'] : []),
  ];
  for (const marker of supplementalRequired) {
    assert(lines.some(line => line.includes(marker)), `Missing supplemental Stage 1 marker: ${marker}`);
  }

  assert(lines.some(line => line.includes('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=')), 'Missing Control API marker');
  assert(lines.some(line => line.includes('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎')), 'Missing sub-scene Signal marker');
  assert(lines.some(line => line.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS')), 'Missing sub-scene QueueFree marker');

  // 8. Native ScriptInstance call counters.
  const nativeEntryLine = lines.find(line => line.includes('GODOTCSX_NATIVE_ENTRY_VERIFIED='));
  assert(nativeEntryLine, 'Missing GODOTCSX_NATIVE_ENTRY_VERIFIED marker');
  const nativeMatch = nativeEntryLine.match(/GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=(\d+) set=(\d+) get=(\d+) call=(\d+) free=(\d+)/);
  assert(nativeMatch, `Malformed GODOTCSX_NATIVE_ENTRY_VERIFIED marker: ${nativeEntryLine}`);
  const nativeEntryVerified = {
    marker: nativeMatch[0],
    create: Number(nativeMatch[1]),
    set: Number(nativeMatch[2]),
    get: Number(nativeMatch[3]),
    call: Number(nativeMatch[4]),
    free: Number(nativeMatch[5]),
  };
  assert(nativeEntryVerified.create >= 6, 'Expected >= 6 managed ScriptInstance creations');
  assert(nativeEntryVerified.set >= 12, 'Expected >= 12 managed ScriptInstance sets');
  assert(nativeEntryVerified.get >= 24, 'Expected >= 24 managed ScriptInstance gets');
  assert(nativeEntryVerified.call >= 6, 'Expected >= 6 managed ScriptInstance calls');
  assert(nativeEntryVerified.free >= 3, 'Expected >= 3 managed ScriptInstance frees');

  // 9. Reuse verifyAotRuntime for all 8 AOT modules including GodotCSX.Stage0.Managed.
  const cleanedAotLines = lines.map(line => {
    const m = line.match(/(GODOTCSX_AOT_(?:REGISTERED_COUNT|MODULE_REGISTERED)=[^\r\n]+)/);
    return m ? m[1] : line;
  });
  const runtimeAot = verifyAotRuntime(cleanedAotLines, preflight.aotModules, variant, { requireModuleLines: true });

  // 10. Touch & background/foreground lifecycle tracked strictly from real non-contradictory evidence (a bare passed flag never overrides missing counts/events!).
  const touchEvidence = meta.touchEvidence || null;
  let touchStatus = 'not_recorded';
  if (touchEvidence && typeof touchEvidence === 'object') {
    if (touchEvidence.status === 'failed' || touchEvidence.passed === false) {
      assert.fail(`Real touch verification failed: ${JSON.stringify(touchEvidence)}`);
    }
    const touchCount = Number(touchEvidence.eventCount);
    const claimsTouchPassed = touchEvidence.status === 'passed' || touchEvidence.passed === true;
    if (claimsTouchPassed) {
      assert(
        Number.isFinite(touchCount) && touchCount > 0,
        `Contradictory touchEvidence: passed status requires positive eventCount > 0, got ${JSON.stringify(touchEvidence.eventCount)}`
      );
      touchStatus = 'passed';
    }
  }

  const lifecycleEvidence = meta.lifecycleEvidence || null;
  let backgroundResumeStatus = 'not_recorded';
  if (lifecycleEvidence && typeof lifecycleEvidence === 'object') {
    if (lifecycleEvidence.status === 'failed' || lifecycleEvidence.passed === false || lifecycleEvidence.crashedAfterResume === true) {
      assert.fail(`Background/foreground resume verification failed: ${JSON.stringify(lifecycleEvidence)}`);
    }
    const allLifecycleObserved = lifecycleEvidence.hideObserved === true
      && lifecycleEvidence.showObserved === true
      && lifecycleEvidence.continuedRunningAfterResume === true
      && lifecycleEvidence.crashedAfterResume !== true;
    const claimsLifecyclePassed = lifecycleEvidence.status === 'passed' || lifecycleEvidence.passed === true;
    if (claimsLifecyclePassed) {
      assert(
        allLifecycleObserved,
        `Contradictory lifecycleEvidence: passed status requires hideObserved=true, showObserved=true, and continuedRunningAfterResume=true (got ${JSON.stringify(lifecycleEvidence)})`
      );
      backgroundResumeStatus = 'passed';
    } else if (allLifecycleObserved && lifecycleEvidence.status !== 'not_recorded') {
      backgroundResumeStatus = 'passed';
    }
  }

  // 11. Memory in MB.
  const wasmMemValues = lines
    .map(line => {
      const m = line.match(/GODOTCSX_MEMORY_(?:BASELINE|BENCHMARK|SAMPLE)=(\d+)/);
      return m ? Number(m[1]) : null;
    })
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const peakWasmMemoryBytes = wasmMemValues.length ? Math.max(...wasmMemValues) : 0;
  const peakWasmMemoryMB = peakWasmMemoryBytes > 0 ? bytesToMB(peakWasmMemoryBytes, 3) : null;
  const platformMemoryMB = typeof meta.platformMemoryMB === 'number' && Number.isFinite(meta.platformMemoryMB)
    ? Number(meta.platformMemoryMB.toFixed(3))
    : null;

  return {
    status: 'passed',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    verifiedAt: new Date().toISOString(),
    targetEnvironment,
    variant,
    moduleProfile: preflight.moduleProfile,
    capturedAt: meta.capturedAt,
    runId: meta.runId || null,
    devtoolsVersion: meta.devtoolsVersion || (meta.automatorToolInfo && meta.automatorToolInfo.version) || null,
    deviceInfo: meta.deviceInfo || null,
    baseLibVersion: meta.baseLibVersion || null,
    sourcePackageFingerprint: preflight.packageFingerprint,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    captureKind: meta.kind || 'standard',
    diagnosticDiskVerified,
    realHostMarkerCount: REAL_MINIGAME_HOST_MARKERS.length,
    chromeSimulationOnlyMarkersExcluded: CHROME_SIMULATION_ONLY_MARKERS,
    stage1RequiredMarkerCount: requiredStage1.length,
    supplementalMarkerCount: supplementalRequired.length,
    fatalCount: 0,
    runtimeAot,
    nativeEntryVerified,
    touchStatus,
    backgroundResumeStatus,
    peakWasmMemoryBytes: peakWasmMemoryBytes || null,
    peakWasmMemoryMB,
    platformMemoryMB,
  };
}

function scrubStagedAppId(stagedDir) {
  const resolved = path.resolve(stagedDir);
  const configPath = path.join(resolved, 'project.config.json');
  assert(fs.existsSync(configPath), `Cannot scrub AppID: missing project.config.json in ${resolved}`);

  let cfg;
  try {
    cfg = readJson(configPath);
  } catch (err) {
    assert.fail(`Cannot scrub AppID: invalid JSON in ${configPath}: ${err.message}`);
  }
  assert(cfg && typeof cfg === 'object' && !Array.isArray(cfg), `Cannot scrub AppID: project.config.json is not a JSON object (${configPath})`);

  if (cfg.appid !== 'touristappid') {
    cfg.appid = 'touristappid';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }

  // Re-read and verify writeback on disk; never return fake success!
  const reloadedRaw = fs.readFileSync(configPath, 'utf8');
  const reloaded = JSON.parse(reloadedRaw.replace(/^\uFEFF/, ''));
  assert.equal(reloaded.appid, 'touristappid', `AppID scrub writeback verification failed in ${configPath}`);
  assert(!/\bwx[0-9a-f]{16}\b/i.test(reloadedRaw), `Residual WeChat AppID pattern detected in ${configPath} after scrub`);

  const privateConfigPath = path.join(resolved, 'project.private.config.json');
  let privateConfigRemoved = false;
  if (fs.existsSync(privateConfigPath)) {
    fs.rmSync(privateConfigPath, { force: true });
    assert(!fs.existsSync(privateConfigPath), `Failed to remove ${privateConfigPath} during AppID scrub`);
    privateConfigRemoved = true;
  }

  return {
    cleaned: true,
    configPath,
    appIdKind: classifyAppId(reloaded.appid),
    privateConfigRemoved,
  };
}

module.exports = {
  REPO_ROOT,
  DEFAULT_BUDGETS_MB,
  REAL_MINIGAME_HOST_MARKERS,
  CHROME_SIMULATION_ONLY_MARKERS,
  CHROME_SIMULATION_INDICATORS,
  VALID_TARGET_ENVIRONMENTS,
  buildDiagnosticGameJsWrapper,
  isPlaceholderAppId,
  classifyAppId,
  redactSensitiveText,
  parseDevToolsCliError,
  enumeratePackageFiles,
  computePackageFingerprint,
  summarizePackageSizes,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  auditStagedProjectAfterIdeOpen,
  scrubStagedAppId,
  detectWeChatDevTools,
  runDevToolsCli,
  detectConnectedDevices,
  verifyWeChatRuntimeLog,
};
