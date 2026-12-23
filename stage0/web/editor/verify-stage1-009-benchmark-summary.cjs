'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { verifyScriptBenchmarkRecord } = require('./verify-script-benchmark.cjs');

const sha256File = filePath => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const readJson = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));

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

function isWithinOrEqual(baseDir, candidatePath) {
  const rel = path.relative(canonicalizePath(baseDir), canonicalizePath(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function round3(v) {
  return Number(Number(v).toFixed(3));
}

function median3(values) {
  const sorted = [...values].map(Number).sort((a, b) => a - b);
  const n = sorted.length;
  assert(n > 0, 'Cannot compute median of empty array');
  if (n % 2 === 1) return round3(sorted[Math.floor(n / 2)]);
  return round3((sorted[n / 2 - 1] + sorted[n / 2]) / 2);
}

function mean3(values) {
  assert(values.length > 0, 'Cannot compute mean of empty array');
  return round3(values.reduce((sum, v) => sum + Number(v), 0) / values.length);
}

function summarizeGroup(items) {
  const p50s = items.map(x => Number(x.scriptTreeMs.p50));
  const p95s = items.map(x => Number(x.scriptTreeMs.p95));
  const p99s = items.map(x => Number(x.scriptTreeMs.p99));
  const means = items.map(x => Number(x.scriptTreeMs.mean));
  const wasms = items.map(x => Number(x.peakWasmHeapMB));
  const jsHeaps = items.map(x => Number(x.peakJsHeapMB));
  return {
    rounds: items.length,
    p50MedianMs: median3(p50s),
    p50MeanMs: mean3(p50s),
    p95MedianMs: median3(p95s),
    p95MeanMs: mean3(p95s),
    p99MedianMs: median3(p99s),
    p99MeanMs: mean3(p99s),
    treeMeanMedianMs: median3(means),
    treeMeanAverageMs: mean3(means),
    peakWasmHeapMaxMB: round3(Math.max(...wasms)),
    peakJsHeapMedianMB: median3(jsHeaps),
    peakJsHeapMaxMB: round3(Math.max(...jsHeaps)),
  };
}

function assertNearlyEqual(actual, expected, label, eps = 0.002) {
  assert(typeof actual === 'number' && Number.isFinite(actual), `Benchmark summary field ${label} must be a finite number, got ${JSON.stringify(actual)}`);
  assert(
    Math.abs(actual - expected) <= eps,
    `Benchmark summary tampered or stale at ${label}: stored=${actual}, recomputed=${expected}`
  );
}

function verifyAlternatingBenchmarkSummary({
  summaryPath,
  expectedBenchDir,
  requiredRounds = 3,
  web007Dir,
  web008Dir,
  repoRoot = path.resolve(__dirname, '..', '..', '..'),
}) {
  const resolvedSummary = path.resolve(summaryPath);
  assert(fs.existsSync(resolvedSummary), `Missing benchmark summary: ${resolvedSummary}`);
  const b = readJson(resolvedSummary);
  assert(b && typeof b === 'object' && !Array.isArray(b), 'Benchmark summary must be a JSON object');

  const minRounds = Math.max(3, Number(requiredRounds || 3));
  assert(Number.isInteger(b.roundsPerPackage) && b.roundsPerPackage >= minRounds, `Expected roundsPerPackage >= ${minRounds}, got ${b.roundsPerPackage}`);
  assert(Array.isArray(b.rounds) && b.rounds.length === b.roundsPerPackage * 2, `Expected ${b.roundsPerPackage * 2} alternating rounds, got ${Array.isArray(b.rounds) ? b.rounds.length : 0}`);
  assert.strictEqual(b.archivedPackagesUntouched, true, 'Benchmark summary must record archivedPackagesUntouched === true');
  assert(b.targets && b.targets.stage1_007 && b.targets.stage1_008, 'Benchmark summary missing targets.stage1_007 or targets.stage1_008');
  assert(b.aggregate && b.aggregate.stage1_007 && b.aggregate.stage1_008 && b.aggregate.delta008Minus007, 'Benchmark summary missing aggregate statistics');

  const expectedHashes007 = {};
  const expectedHashes008 = {};
  for (const fileName of ['godot.wasm', 'godot.pck', 'godot.js']) {
    expectedHashes007[fileName] = sha256File(path.join(web007Dir, fileName)).toLowerCase();
    expectedHashes008[fileName] = sha256File(path.join(web008Dir, fileName)).toLowerCase();
    assert.equal(
      String(b.targets.stage1_007.hashes && b.targets.stage1_007.hashes[fileName] || '').toLowerCase(),
      expectedHashes007[fileName],
      `Target stage1_007 hash mismatch for ${fileName}`
    );
    assert.equal(
      String(b.targets.stage1_008.hashes && b.targets.stage1_008.hashes[fileName] || '').toLowerCase(),
      expectedHashes008[fileName],
      `Target stage1_008 hash mismatch for ${fileName}`
    );
  }

  const seenRawPaths = new Set();
  const seenVerPaths = new Set();
  const seenRawHashes = new Set();
  const replayed007 = [];
  const replayed008 = [];
  let expectedBrowser = null;

  for (let i = 0; i < b.rounds.length; i++) {
    const r = b.rounds[i];
    const seq = i + 1;
    const is007 = seq % 2 === 1;
    const expectedLabel = is007 ? 'stage1-007' : 'stage1-008';
    const expectedRoundNum = is007 ? (seq + 1) / 2 : seq / 2;
    const expectedProfile = is007 ? 'default' : 'slim-2d';
    const expectedMgHost = !is007;
    const expectedArtifacts = is007 ? expectedHashes007 : expectedHashes008;

    assert.equal(Number(r.sequence), seq, `Round #${i} sequence mismatch: expected ${seq}, got ${r.sequence}`);
    assert.equal(r.label, expectedLabel, `Round seq=${seq} label mismatch: expected ${expectedLabel}, got ${r.label}`);
    assert.equal(Number(r.round), expectedRoundNum, `Round seq=${seq} round index mismatch: expected ${expectedRoundNum}, got ${r.round}`);
    assert.equal(r.moduleProfile, expectedProfile, `Round seq=${seq} moduleProfile mismatch`);
    assert.strictEqual(Boolean(r.miniGameHost), expectedMgHost, `Round seq=${seq} miniGameHost mismatch`);
    assert(typeof r.rawFile === 'string' && r.rawFile.length > 0, `Round seq=${seq} missing rawFile`);
    assert(typeof r.verifiedFile === 'string' && r.verifiedFile.length > 0, `Round seq=${seq} missing verifiedFile`);

    const rawAbs = canonicalizePath(path.resolve(repoRoot, r.rawFile));
    const verAbs = canonicalizePath(path.resolve(repoRoot, r.verifiedFile));
    assert(isWithinOrEqual(expectedBenchDir, rawAbs), `Round seq=${seq} rawFile points outside benchmark directory: ${r.rawFile}`);
    assert(isWithinOrEqual(expectedBenchDir, verAbs), `Round seq=${seq} verifiedFile points outside benchmark directory: ${r.verifiedFile}`);
    assert(fs.existsSync(rawAbs) && fs.statSync(rawAbs).isFile(), `Round seq=${seq} rawFile missing on disk: ${rawAbs}`);
    assert(fs.existsSync(verAbs) && fs.statSync(verAbs).isFile(), `Round seq=${seq} verifiedFile missing on disk: ${verAbs}`);

    const rawKey = rawAbs.toLowerCase();
    const verKey = verAbs.toLowerCase();
    assert(!seenRawPaths.has(rawKey), `Duplicate rawFile reused across rounds at seq=${seq}: ${r.rawFile}`);
    assert(!seenVerPaths.has(verKey), `Duplicate verifiedFile reused across rounds at seq=${seq}: ${r.verifiedFile}`);
    seenRawPaths.add(rawKey);
    seenVerPaths.add(verKey);

    const rawHash = sha256File(rawAbs);
    assert(!seenRawHashes.has(rawHash), `Duplicate raw benchmark file content reused across rounds at seq=${seq}`);
    seenRawHashes.add(rawHash);

    const rawObj = readJson(rawAbs);
    const browserName = rawObj && rawObj.browser && rawObj.browser.Browser ? String(rawObj.browser.Browser) : '';
    assert(browserName.length > 0, `Round seq=${seq} rawFile missing browser.Browser`);
    if (!expectedBrowser) expectedBrowser = browserName;
    else assert.equal(browserName, expectedBrowser, `Round seq=${seq} browser '${browserName}' differs from '${expectedBrowser}'`);

    const rawArtifacts = Array.isArray(rawObj.artifacts) ? rawObj.artifacts : [];
    for (const fileName of ['godot.wasm', 'godot.pck', 'godot.js']) {
      const entry = rawArtifacts.find(item => item && item.name === fileName);
      assert(entry && typeof entry.sha256 === 'string', `Round seq=${seq} rawFile missing artifacts entry for ${fileName}`);
      assert.equal(
        entry.sha256.toLowerCase(),
        expectedArtifacts[fileName],
        `Round seq=${seq} (${expectedLabel}) rawFile artifact ${fileName} SHA-256 does not match archived ${expectedLabel} binary`
      );
    }

    const rep = verifyScriptBenchmarkRecord(rawObj, 'net10-aot-strip-eh-js', 8);
    assert.equal(rep.nodeCount, 1000);
    assert.equal(rep.warmupFrames, 60);
    assert.equal(rep.measurementFrames, 180);
    assert(rep.totalScriptCalls >= 240000);
    assert(rep.totalScriptFrees >= 1000);
    assert.equal(rep.aotRegisteredCount, 8);
    assert.equal(rep.aotManagedRegistered, 1);

    assertNearlyEqual(Number(r.scriptTreeMs.p50), rep.scriptTreeMs.p50, `rounds[${i}].scriptTreeMs.p50`);
    assertNearlyEqual(Number(r.scriptTreeMs.p95), rep.scriptTreeMs.p95, `rounds[${i}].scriptTreeMs.p95`);
    assertNearlyEqual(Number(r.scriptTreeMs.p99), rep.scriptTreeMs.p99, `rounds[${i}].scriptTreeMs.p99`);
    assertNearlyEqual(Number(r.scriptTreeMs.mean), rep.scriptTreeMs.mean, `rounds[${i}].scriptTreeMs.mean`);
    assertNearlyEqual(Number(r.peakWasmHeapMB), rep.peakWasmHeapMB, `rounds[${i}].peakWasmHeapMB`);
    assertNearlyEqual(Number(r.peakJsHeapMB), rep.peakJsHeapMB, `rounds[${i}].peakJsHeapMB`);

    if (is007) replayed007.push(rep);
    else replayed008.push(rep);
  }

  const calc007 = summarizeGroup(replayed007);
  const calc008 = summarizeGroup(replayed008);
  const fields = [
    'p50MedianMs', 'p50MeanMs', 'p95MedianMs', 'p95MeanMs', 'p99MedianMs', 'p99MeanMs',
    'treeMeanMedianMs', 'treeMeanAverageMs', 'peakWasmHeapMaxMB', 'peakJsHeapMedianMB', 'peakJsHeapMaxMB',
  ];
  for (const [groupName, stored, calc] of [
    ['stage1_007', b.aggregate.stage1_007, calc007],
    ['stage1_008', b.aggregate.stage1_008, calc008],
  ]) {
    assert.equal(Number(stored.rounds), calc.rounds, `aggregate.${groupName}.rounds mismatch`);
    for (const field of fields) {
      assertNearlyEqual(Number(stored[field]), calc[field], `aggregate.${groupName}.${field}`);
    }
  }

  const delta = b.aggregate.delta008Minus007;
  assertNearlyEqual(Number(delta.p50MedianDeltaMs), round3(calc008.p50MedianMs - calc007.p50MedianMs), 'delta008Minus007.p50MedianDeltaMs');
  assertNearlyEqual(Number(delta.p95MedianDeltaMs), round3(calc008.p95MedianMs - calc007.p95MedianMs), 'delta008Minus007.p95MedianDeltaMs');
  assertNearlyEqual(Number(delta.p99MedianDeltaMs), round3(calc008.p99MedianMs - calc007.p99MedianMs), 'delta008Minus007.p99MedianDeltaMs');
  assertNearlyEqual(Number(delta.treeMeanAverageDeltaMs), round3(calc008.treeMeanAverageMs - calc007.treeMeanAverageMs), 'delta008Minus007.treeMeanAverageDeltaMs');
  assertNearlyEqual(Number(delta.peakWasmHeapDeltaMB), round3(calc008.peakWasmHeapMaxMB - calc007.peakWasmHeapMaxMB), 'delta008Minus007.peakWasmHeapDeltaMB');
  assertNearlyEqual(Number(delta.peakJsHeapMedianDeltaMB), round3(calc008.peakJsHeapMedianMB - calc007.peakJsHeapMedianMB), 'delta008Minus007.peakJsHeapMedianDeltaMB');

  return {
    status: 'passed',
    roundsPerPackage: b.roundsPerPackage,
    browserVersion: expectedBrowser,
    aggregate: {
      stage1_007: calc007,
      stage1_008: calc008,
      delta008Minus007: {
        p50MedianDeltaMs: round3(calc008.p50MedianMs - calc007.p50MedianMs),
        p95MedianDeltaMs: round3(calc008.p95MedianMs - calc007.p95MedianMs),
        p99MedianDeltaMs: round3(calc008.p99MedianMs - calc007.p99MedianMs),
        treeMeanAverageDeltaMs: round3(calc008.treeMeanAverageMs - calc007.treeMeanAverageMs),
        peakWasmHeapDeltaMB: round3(calc008.peakWasmHeapMaxMB - calc007.peakWasmHeapMaxMB),
        peakJsHeapMedianDeltaMB: round3(calc008.peakJsHeapMedianMB - calc007.peakJsHeapMedianMB),
      },
    },
  };
}

if (require.main === module) {
  const [summaryPath, expectedBenchDir, requiredRounds, web007Dir, web008Dir, repoRoot] = process.argv.slice(2);
  if (!summaryPath || !expectedBenchDir || !web007Dir || !web008Dir) {
    throw new Error('Usage: node verify-stage1-009-benchmark-summary.cjs <summary.json> <benchDir> <rounds> <web007Dir> <web008Dir> [repoRoot]');
  }
  const result = verifyAlternatingBenchmarkSummary({
    summaryPath,
    expectedBenchDir,
    requiredRounds: Number(requiredRounds || 3),
    web007Dir,
    web008Dir,
    repoRoot: repoRoot || path.resolve(__dirname, '..', '..', '..'),
  });
  console.log(JSON.stringify(result, null, 2));
}

module.exports = {
  verifyAlternatingBenchmarkSummary,
  summarizeGroup,
};
