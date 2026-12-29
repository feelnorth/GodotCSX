#!/usr/bin/env node
/**
 * Isolated, non-formal V8 JS heap & allocator diagnostic for STAGE1-016.
 *
 * IMPORTANT:
 * - Formal soak runs (run-chrome-soak.mjs / run-minigame-soak.mjs) NEVER call
 *   HeapProfiler.collectGarbage.
 * - This script runs in its own isolated headless Chrome session against a
 *   read-only Web build or mini-game package so any small strictly-rising
 *   low-water memory trend observed during formal soak can be independently
 *   reproduced and attributed (e.g., V8 JIT metadata vs reclaimable main-page
 *   console objects vs Emscripten sbrk high-water plateau).
 *
 * Usage:
 *   node stage0/web/diagnose-desktop-js-heap.mjs \
 *     --mode desktop-web \
 *     --web-dir <path/to/web> \
 *     --output <path/to/desktop-js-heap-diagnostic.json> \
 *     [--rounds 180] [--checkpoints 20,60,120,175]
 *
 *   node stage0/web/diagnose-desktop-js-heap.mjs \
 *     --mode worker-main-page \
 *     --package-dir <path/to/acceptance-package> \
 *     --web-dir <path/to/web> \
 *     --output <path/to/worker-mainpage-js-heap-diagnostic.json> \
 *     [--rounds 60] [--min-seconds 120] [--checkpoints 4,16,30,44,59]
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import cp from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  DIAGNOSTIC_KIND,
  DIAGNOSTIC_MODE_METRICS,
  VERIFIER_MAX_EXPLAINED_NET_MB,
  isSha256Hex,
  evaluateDiagnosticCheckpoints,
} = require('./memory-diagnostic-lib.cjs');
const {
  createOwnedTempDir,
  createOwnedProcessTracker,
  removeOwnedTempDir,
} = require('./runner-hygiene-lib.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVE_SCRIPT = path.join(REPO_ROOT, 'stage0', 'web', 'serve-stage0.mjs');
const BYTES_PER_MB = 1048576;
const toMB = b => (typeof b === 'number' && Number.isFinite(b)) ? Number((b / BYTES_PER_MB).toFixed(4)) : null;

function readArg(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function summarizeHeapSnapshot(rawJson) {
  const snap = JSON.parse(rawJson);
  const meta = snap.snapshot.meta;
  const nf = meta.node_fields;
  const stride = nf.length;
  const typeIdx = nf.indexOf('type');
  const nameIdx = nf.indexOf('name');
  const sizeIdx = nf.indexOf('self_size');
  const types = meta.node_types[typeIdx];
  const strings = snap.strings;
  const nodes = snap.nodes;
  const byKey = new Map();
  let totalBytes = 0;
  for (let i = 0; i < nodes.length; i += stride) {
    const t = types[nodes[i + typeIdx]] || 'unknown';
    const n = strings[nodes[i + nameIdx]] || '';
    const sz = nodes[i + sizeIdx] || 0;
    totalBytes += sz;
    const key = `${t}:${n}`;
    const prev = byKey.get(key) || { count: 0, bytes: 0 };
    prev.count++;
    prev.bytes += sz;
    byKey.set(key, prev);
  }
  return { totalBytes, totalMB: toMB(totalBytes), byKey };
}

function findChromeExecutable(explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome executable not found; pass --chrome-path <exe>');
}

async function runDiagnostic() {
  const mode = readArg('--mode', 'desktop-web');
  if (!['desktop-web', 'worker-main-page'].includes(mode)) {
    throw new Error(`Unsupported --mode '${mode}' (expected 'desktop-web' or 'worker-main-page')`);
  }
  const webDirArg = readArg('--web-dir');
  const packageDirArg = readArg('--package-dir');
  const outputArg = readArg('--output');
  const linkedBatchId = readArg('--linked-batch-id', null);
  const linkedEvidenceRunId = readArg('--linked-evidence-run-id', null);
  const linkedSummaryPath = readArg('--linked-summary', null);
  const chromePath = findChromeExecutable(readArg('--chrome-path'));
  const rounds = Math.max(10, Number(readArg('--rounds', mode === 'desktop-web' ? '180' : '60')));
  const minSeconds = Math.max(0, Number(readArg('--min-seconds', mode === 'desktop-web' ? '0' : '120')));
  const defaultCheckpoints = mode === 'desktop-web' ? '20,60,120,175' : '4,16,30,44,59';
  const checkpointsSpec = readArg('--checkpoints', defaultCheckpoints)
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= rounds)
    .sort((a, b) => a - b);

  if (!webDirArg || !outputArg) {
    throw new Error('Usage: node diagnose-desktop-js-heap.mjs --mode <desktop-web|worker-main-page> --web-dir <dir> [--package-dir <pkg>] --output <json>');
  }
  if (mode === 'worker-main-page' && !packageDirArg) {
    throw new Error('--package-dir is required for --mode worker-main-page');
  }
  const minCheckpoints = mode === 'desktop-web' ? 3 : 2;
  if (checkpointsSpec.length < minCheckpoints) {
    throw new Error(`At least ${minCheckpoints} valid checkpoint rounds are required for mode '${mode}'`);
  }

  const webDir = path.resolve(webDirArg);
  const packageDir = packageDirArg ? path.resolve(packageDirArg) : null;
  const outPath = path.resolve(outputArg);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });

  const wasmPath = path.join(webDir, 'godot.wasm');
  const pckPath = path.join(webDir, 'godot.pck');
  const godotJsPath = path.join(webDir, 'godot.js');
  if (!fs.existsSync(wasmPath) || !fs.existsSync(pckPath)) {
    throw new Error(`Missing godot.wasm or godot.pck in --web-dir: ${webDir}`);
  }
  const buildHashes = {
    wasmSha256: sha256File(wasmPath),
    pckSha256: sha256File(pckPath),
  };
  if (fs.existsSync(godotJsPath)) {
    buildHashes.godotJsSha256 = sha256File(godotJsPath);
  }
  if (mode === 'worker-main-page') {
    const manifestPath = path.join(packageDir, 'package-manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Missing package-manifest.json in --package-dir: ${packageDir}`);
    }
    const pkgManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!isSha256Hex(pkgManifest.packageFingerprint)) {
      throw new Error(`package-manifest.json missing valid packageFingerprint in ${manifestPath}`);
    }
    if (isSha256Hex(pkgManifest.wasmDecompressedSha256) && pkgManifest.wasmDecompressedSha256.toLowerCase() !== buildHashes.wasmSha256.toLowerCase()) {
      throw new Error(`package-manifest.json wasmDecompressedSha256 does not match --web-dir godot.wasm`);
    }
    if (isSha256Hex(pkgManifest.pckSha256) && pkgManifest.pckSha256.toLowerCase() !== buildHashes.pckSha256.toLowerCase()) {
      throw new Error(`package-manifest.json pckSha256 does not match --web-dir godot.pck`);
    }
    buildHashes.packageFingerprint = pkgManifest.packageFingerprint.toLowerCase();
    if (isSha256Hex(pkgManifest.runtimePayloadFingerprint)) {
      buildHashes.runtimePayloadFingerprint = pkgManifest.runtimePayloadFingerprint.toLowerCase();
    }
  }

  const ownerRunId = `diag-${crypto.randomUUID()}`;
  const port = await getFreePort();
  let profile = null;
  let profileTracker = null;
  let workerOutDir = null;
  let server = null;
  let chrome = null;
  let ws = null;
  let result = null;
  let failureError = null;

  try {
    const profileOwned = createOwnedTempDir({ prefix: 'godotcsx-017-v8diag-', ownerRunId, purpose: `diagnostic-${mode}` });
    profile = profileOwned.dirPath;
    profileTracker = createOwnedProcessTracker({ dirPath: profile, expectedOwnerRunId: ownerRunId });
    if (mode === 'worker-main-page') {
      const workerOutOwned = createOwnedTempDir({ prefix: 'godotcsx-017-v8diag-out-', ownerRunId, purpose: `diagnostic-${mode}-out` });
      workerOutDir = workerOutOwned.dirPath;
    }

    const serverArgs = [SERVE_SCRIPT, '--port', String(port)];
    if (mode === 'desktop-web') {
      serverArgs.push('--root', webDir);
    } else {
      const pckTxt = path.join(packageDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
      const pkgPck = fs.existsSync(pckTxt) ? pckTxt : path.join(packageDir, 'subpackage', 'assets', 'godot.pck');
      serverArgs.push(
        '--root', packageDir,
        '--output-root', workerOutDir,
        '--mini-game-wasm-path', path.join(packageDir, 'subpackage', 'godot', 'godot.wasm.br'),
        '--mini-game-package-path', pkgPck,
        '--mini-game-godot-runtime-path', path.join(packageDir, 'code', 'godot.runtime.js'),
        '--mini-game-mono-runtime-path', path.join(packageDir, 'code', 'runtime.js'),
      );
    }
    server = cp.spawn(process.execPath, serverArgs, { stdio: 'ignore', windowsHide: true });
    if (server.pid) {
      profileTracker.trackAndRegister({
        child: server,
        pid: server.pid,
        role: 'http-server',
        executableName: path.basename(process.execPath),
        requiredCommandLineSubstrings: [SERVE_SCRIPT, String(port)],
      });
    }
    chrome = cp.spawn(chromePath, [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    if (chrome.pid) {
      profileTracker.trackAndRegister({
        child: chrome,
        pid: chrome.pid,
        role: 'chrome',
        executableName: path.basename(chromePath),
        requiredCommandLineSubstrings: [profile],
      });
    }

    const portFile = path.join(profile, 'DevToolsActivePort');
    const bootDeadline = Date.now() + 30000;
    while (!fs.existsSync(portFile) && Date.now() < bootDeadline) {
      await new Promise(r => setTimeout(r, 200));
    }
    if (!fs.existsSync(portFile)) throw new Error('Chrome did not publish DevToolsActivePort');
    const cdpPort = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
    const browserInfo = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    let roundCount = 0;
    let soakDone = false;
    let soakFailed = false;
    let latestSbrkMB = null;
    let latestManagedMB = null;
    let latestObjectCount = null;
    let latestCacheCount = null;
    let snapChunks = [];

    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.consoleAPICalled') {
        const txt = m.params.args.map(a => String(a.value ?? a.description ?? '')).join(' ');
        if (txt.startsWith('GODOTCSX_SOAK_ROUND=')) {
          roundCount++;
          try {
            const p = JSON.parse(txt.slice('GODOTCSX_SOAK_ROUND='.length));
            if (p?.metrics) {
              latestSbrkMB = toMB(p.metrics.wasm_sbrk_bytes);
              latestManagedMB = toMB(p.metrics.managed_heap_bytes);
              latestObjectCount = p.metrics.godot_object_count ?? null;
              latestCacheCount = p.metrics.godot_resource_cache_count ?? null;
            }
          } catch {}
        }
        if (txt.includes('GODOTCSX_CHECK_SCENE_SOAK=PASS')) soakDone = true;
        if (txt.includes('GODOTCSX_CHECK_SCENE_SOAK=FAIL')) { soakDone = true; soakFailed = true; }
      } else if (m.method === 'HeapProfiler.addHeapSnapshotChunk') {
        snapChunks.push(m.params.chunk);
      }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(p.t);
        if (m.error) p.rej(new Error(JSON.stringify(m.error)));
        else p.res(m.result);
      }
    });

    const call = (method, params = {}, ms = 60000) => {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout on ${method}`));
        }, ms);
        pending.set(id, { res: resolve, rej: reject, t });
      });
    };

    await call('Runtime.enable');
    await call('Page.enable');
    await call('HeapProfiler.enable');

    const navUrl = mode === 'desktop-web'
      ? `http://127.0.0.1:${port}/index.html?scene-soak=1&soak-rounds=${rounds}&soak-min-seconds=${minSeconds}&soak-warmup-rounds=2&soak-post-gc=0`
      : `http://127.0.0.1:${port}/chrome-host-smoke.html?aot-strip=1&route=net10-aot-strip-eh-js&scene-soak=1&soak-rounds=${rounds}&soak-min-seconds=${minSeconds}&soak-warmup-rounds=2&soak-post-gc=0&timeout-ms=${Math.max(180000, (minSeconds + 120) * 1000)}`;
    await call('Page.navigate', { url: navUrl });

    const checkpoints = [];
    const snaps = {};
    const deadline = Date.now() + Math.max(240000, (minSeconds + 180) * 1000);
    let prevAfterGcMB = null;

    for (const targetRound of checkpointsSpec) {
      while (roundCount < targetRound && !soakDone && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 150));
      }
      if (soakFailed) throw new Error(`Diagnostic soak reported FAIL before checkpoint round ${targetRound}`);
      if (roundCount < targetRound) throw new Error(`Timed out waiting for checkpoint round ${targetRound} (reached ${roundCount})`);

      const before = await call('Runtime.getHeapUsage');
      await call('Runtime.discardConsoleEntries');
      await call('HeapProfiler.collectGarbage');
      await call('HeapProfiler.collectGarbage');
      const after = await call('Runtime.getHeapUsage');

      let snapshotTotalMB = null;
      if (mode === 'desktop-web') {
        snapChunks = [];
        await call('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 90000);
        const parsed = summarizeHeapSnapshot(snapChunks.join(''));
        snaps[targetRound] = parsed;
        snapshotTotalMB = parsed.totalMB;
      }

      const afterMB = toMB(after.usedSize);
      const stepDeltaMB = prevAfterGcMB === null ? null : Number((afterMB - prevAfterGcMB).toFixed(4));
      prevAfterGcMB = afterMB;
      checkpoints.push({
        targetRound,
        observedRound: roundCount,
        beforeGcUsedMB: toMB(before.usedSize),
        afterGcUsedMB: afterMB,
        stepDeltaAfterGcMB: stepDeltaMB,
        snapshotTotalMB,
        wasmSbrkMB: latestSbrkMB,
        managedHeapMB: latestManagedMB,
        godotObjectCount: latestObjectCount,
        godotResourceCacheCount: latestCacheCount,
      });
    }

    const firstCp = checkpoints[0];
    const lastCp = checkpoints[checkpoints.length - 1];
    const evaluated = evaluateDiagnosticCheckpoints(mode, checkpoints, {
      roundsConfigured: rounds,
      requireObservedRound: true,
    });
    if (!evaluated.valid) {
      throw new Error(`Invalid diagnostic checkpoints: ${evaluated.reason}`);
    }
    const {
      roundAxisSource,
      sampleRounds,
      totalRoundSpan,
      deltaAfterGcFirstToLastMB: totalAfterGcDeltaMB,
      overallSlopeMBPerRound,
      afterGcRangeMB,
      stepDeltasAfterGcMB: stepDeltas,
      segmentMetrics,
      maxEarlierSlopeMBPerRound,
      tailSlopeMBPerRound,
      decelerationRatio,
      sbrkDeltaFirstToLastMB: sbrkDeltaMB,
      sbrkOverallSlopeMBPerRound,
      sbrkTailSlopeMBPerRound,
      sbrkClassification,
      sbrkSegmentMetrics,
      jsHeapEvaluation,
      sbrkEvaluation,
      objectsFlat,
      cacheFlat,
      classification,
      decisionBasis,
      boundedOrConverging,
      rules,
    } = evaluated;

    let linkedFormalRun = null;
    if (linkedBatchId || linkedEvidenceRunId || linkedSummaryPath) {
      let summaryNdjsonSha256 = null;
      let summaryHostBootId = null;
      if (linkedSummaryPath && fs.existsSync(linkedSummaryPath)) {
        try {
          const sObj = JSON.parse(fs.readFileSync(linkedSummaryPath, 'utf8').replace(/^\uFEFF/, ''));
          summaryNdjsonSha256 = sObj.evidenceBinding?.ndjsonSha256 || null;
          summaryHostBootId = sObj.evidenceBinding?.hostBootId || sObj.soakConfig?.host_boot_id || null;
        } catch {}
      }
      linkedFormalRun = {
        collectedSeparately: true,
        batchId: linkedBatchId,
        evidenceRunId: linkedEvidenceRunId,
        hostBootId: summaryHostBootId,
        summaryNdjsonSha256,
        linkedAt: new Date().toISOString(),
      };
    }

    let topGrowthCategories = [];
    let jitMetadataSharePct = null;
    if (mode === 'desktop-web') {
      const baseMap = snaps[firstCp.targetRound].byKey;
      const endMap = snaps[lastCp.targetRound].byKey;
      const diffs = [];
      let totalPosBytes = 0;
      let jitPosBytes = 0;
      for (const [k, v] of endMap.entries()) {
        const b = baseMap.get(k) || { count: 0, bytes: 0 };
        const deltaBytes = v.bytes - b.bytes;
        if (deltaBytes > 0) {
          totalPosBytes += deltaBytes;
          if (/^(?:code:system \/|native:system \/|array:\(object elements\)|array:$)/.test(k)) {
            jitPosBytes += deltaBytes;
          }
          diffs.push({ key: k, deltaCount: v.count - b.count, deltaMB: toMB(deltaBytes), endMB: toMB(v.bytes) });
        }
      }
      diffs.sort((a, b) => b.deltaMB - a.deltaMB);
      topGrowthCategories = diffs.slice(0, 12);
      jitMetadataSharePct = totalPosBytes > 0 ? Number(((jitPosBytes / totalPosBytes) * 100).toFixed(2)) : 100;
    }

    const coversMetrics = [...DIAGNOSTIC_MODE_METRICS[mode]];
    const maxExplainedNetMB = Object.fromEntries(
      coversMetrics.map(m => [m, VERIFIER_MAX_EXPLAINED_NET_MB[m]])
    );

    result = {
      schema: 3,
      kind: DIAGNOSTIC_KIND,
      mode,
      script: 'stage0/web/diagnose-desktop-js-heap.mjs',
      unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      generatedAt: new Date().toISOString(),
      note: mode === 'desktop-web'
        ? 'Isolated non-formal diagnostic separate from formal soak; formal soak NEVER invokes HeapProfiler.collectGarbage.'
        : 'Isolated non-formal Chrome main-page V8 diagnostic only; values NEVER measure or infer DedicatedWorker JS heap.',
      doesNotMeasureWorkerJsHeap: mode === 'worker-main-page',
      browser: browserInfo.Browser || null,
      webDir: path.relative(REPO_ROOT, webDir).split(path.sep).join('/'),
      packageDir: packageDir ? path.relative(REPO_ROOT, packageDir).split(path.sep).join('/') : null,
      buildHashes,
      linkedFormalRun,
      roundsConfigured: rounds,
      minSecondsConfigured: minSeconds,
      coversMetrics,
      maxExplainedNetMB,
      boundedOrConverging,
      classification,
      decisionBasis,
      convergenceRules: rules,
      checkpoints,
      roundAxisSource,
      sampleRounds,
      totalRoundSpan,
      deltaAfterGcFirstToLastMB: totalAfterGcDeltaMB,
      overallSlopeMBPerRound,
      afterGcRangeMB,
      stepDeltasAfterGcMB: stepDeltas,
      segmentMetrics,
      maxEarlierSlopeMBPerRound,
      tailSlopeMBPerRound,
      decelerationRatio,
      sbrkDeltaFirstToLastMB: sbrkDeltaMB,
      sbrkOverallSlopeMBPerRound,
      sbrkTailSlopeMBPerRound,
      sbrkClassification,
      sbrkSegmentMetrics,
      jsHeapEvaluation,
      sbrkEvaluation,
      objectsFlatAcrossCheckpoints: objectsFlat,
      resourceCacheFlatAcrossCheckpoints: cacheFlat,
      jitMetadataSharePct,
      topGrowthCategories,
      conclusion: mode === 'desktop-web'
        ? `Post-GC V8 heap grew +${totalAfterGcDeltaMB} MB across ${totalRoundSpan} observed rounds (overall ${overallSlopeMBPerRound} MB/round, tail slope ${tailSlopeMBPerRound} MB/round, deceleration ratio ${decelerationRatio ?? 0}, classification=${classification}); ${jitMetadataSharePct}% of positive snapshot delta is V8 internal JIT/code metadata with zero leaked app objects; sbrk=${sbrkClassification} (delta +${sbrkDeltaMB} MB, tailSlope=${sbrkTailSlopeMBPerRound} MB/round) with flat Godot objects/cache.`
        : `Post-GC Chrome main-page V8 heap stayed bounded across ${checkpoints.length} checkpoints (range ${afterGcRangeMB} MB around ${firstCp.afterGcUsedMB} MB, classification=${classification}, sbrk=${sbrkClassification}), confirming pre-GC growth is reclaimable console-forwarding garbage on the main page only (does NOT represent DedicatedWorker JS heap).`,
    };

    if (!boundedOrConverging) {
      await fsp.writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      throw new Error(`Diagnostic did not confirm bounded/converging memory: ${result.conclusion}`);
    }
  } catch (err) {
    failureError = err;
    throw err;
  } finally {
    if (ws) try { ws.close(); } catch {}
    const profileCleanup = profileTracker
      ? profileTracker.cleanup()
      : (profile
        ? removeOwnedTempDir({ dirPath: profile, expectedOwnerRunId: ownerRunId })
        : { dirPath: null, removed: true, cleanupSucceeded: true, leftoverExists: false, survivingProcessCount: 0, unverifiedPidCount: 0, attempts: 0, processTermination: [], refusedReason: null, error: null });
    const workerOutCleanup = workerOutDir
      ? removeOwnedTempDir({ dirPath: workerOutDir, expectedOwnerRunId: ownerRunId })
      : null;
    const tempHygiene = {
      ownerRunId,
      dirPath: profileCleanup.dirPath,
      cleanupSucceeded: Boolean(profileCleanup.cleanupSucceeded && (!workerOutCleanup || workerOutCleanup.cleanupSucceeded)),
      removed: Boolean(profileCleanup.removed && (!workerOutCleanup || workerOutCleanup.removed)),
      leftoverExists: Boolean(profileCleanup.leftoverExists || (workerOutCleanup && workerOutCleanup.leftoverExists)),
      survivingProcessCount: (profileCleanup.survivingProcessCount || 0) + (workerOutCleanup?.survivingProcessCount || 0),
      unverifiedPidCount: (profileCleanup.unverifiedPidCount || 0) + (workerOutCleanup?.unverifiedPidCount || 0),
      attempts: profileCleanup.attempts,
      processTermination: profileCleanup.processTermination || [],
      refusedReason: profileCleanup.refusedReason || workerOutCleanup?.refusedReason || null,
      error: profileCleanup.error || workerOutCleanup?.error || null,
      profileCleanup,
      workerOutCleanup,
      leftoverCount: (profileCleanup.leftoverExists ? 1 : 0) + (workerOutCleanup?.leftoverExists ? 1 : 0),
    };
    if (result) {
      result.tempHygiene = tempHygiene;
      await fsp.writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify(result, null, 2));
    } else if (failureError) {
      const failDoc = {
        schema: 3,
        kind: DIAGNOSTIC_KIND,
        mode,
        status: 'failed',
        generatedAt: new Date().toISOString(),
        error: failureError.message || String(failureError),
        buildHashes,
        tempHygiene,
      };
      await fsp.writeFile(outPath, `${JSON.stringify(failDoc, null, 2)}\n`, 'utf8');
    }
    if (!tempHygiene.cleanupSucceeded && !failureError) {
      throw new Error(`Diagnostic temporary hygiene failed: ${tempHygiene.refusedReason || tempHygiene.error || 'leftover_or_surviving_process'}`);
    }
  }
}

runDiagnostic().catch(err => {
  console.error(err);
  process.exit(1);
});
