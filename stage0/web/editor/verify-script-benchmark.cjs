'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const BYTES_PER_MB = 1048576;

function bytesToMB(bytes, decimals = 3) {
    assert(typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0, `Invalid byte count: ${bytes}`);
    return Number((bytes / BYTES_PER_MB).toFixed(decimals));
}

function formatMB(bytes, decimals = 2) {
    assert(typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0, `Invalid byte count: ${bytes}`);
    return `${(bytes / BYTES_PER_MB).toFixed(decimals)} MB`;
}

function summarizeDistribution(values) {
    assert(Array.isArray(values) && values.length > 0, 'Distribution series must be a non-empty array');
    const sorted = values.map(v => {
        assert(typeof v === 'number' && Number.isFinite(v) && v >= 0, `Invalid sample value: ${v}`);
        return v;
    }).sort((a, b) => a - b);

    const percentile = p => {
        const n = sorted.length;
        if (n === 1) return sorted[0];
        const rank = (p / 100) * (n - 1);
        const lo = Math.floor(rank);
        const hi = Math.ceil(rank);
        const frac = rank - lo;
        return sorted[lo] * (1 - frac) + sorted[hi] * frac;
    };

    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const round3 = v => Number(v.toFixed(3));
    return {
        min: round3(sorted[0]),
        p50: round3(percentile(50)),
        p95: round3(percentile(95)),
        p99: round3(percentile(99)),
        max: round3(sorted[sorted.length - 1]),
        mean: round3(sum / sorted.length),
    };
}

function verifyScriptBenchmarkRecord(record, expectedRoute, expectedAotCount = null) {
    assert(record && typeof record === 'object', 'Missing script benchmark record');
    if (expectedRoute) {
        assert.equal(record.route, expectedRoute, `Route mismatch: ${record.route} !== ${expectedRoute}`);
    }
    assert(Array.isArray(record.fatalEvents) && record.fatalEvents.length === 0, `Benchmark had fatal events: ${JSON.stringify(record.fatalEvents)}`);
    const nonFaviconFailures = (record.failedRequests || []).filter(req => {
        try {
            return path.basename(new URL(req.url).pathname) !== 'favicon.ico';
        } catch {
            return true;
        }
    });
    assert.equal(nonFaviconFailures.length, 0, `Benchmark had failed requests: ${JSON.stringify(nonFaviconFailures)}`);
    assert(record.checks && Object.values(record.checks).every(v => v === true), `Benchmark checks did not all pass: ${JSON.stringify(record.checks)}`);
    assert.equal(record.checks.CRITICAL_ASSETS_LOADED, true, 'Benchmark critical assets did not load');

    const bench = record.scriptBenchmark;
    assert(bench && typeof bench === 'object', 'Missing scriptBenchmark JSON payload');
    assert.equal(bench.node_count, 1000, `Expected node_count === 1000, got ${bench.node_count}`);
    assert.equal(bench.warmup_frames, 60, `Expected warmup_frames === 60, got ${bench.warmup_frames}`);
    assert.equal(bench.measurement_frames, 180, `Expected measurement_frames === 180, got ${bench.measurement_frames}`);
    assert(Array.isArray(bench.samples) && bench.samples.length === 180, `Expected 180 benchmark samples, got ${bench.samples?.length}`);
    assert(
        typeof bench.total_script_calls === 'number' && bench.total_script_calls >= 240000,
        `Expected total_script_calls >= 240000, got ${bench.total_script_calls}`
    );
    assert(
        typeof bench.total_script_notifications === 'number' && bench.total_script_notifications >= 240000,
        `Expected total_script_notifications >= 240000, got ${bench.total_script_notifications}`
    );
    assert(
        typeof bench.total_script_frees === 'number' && bench.total_script_frees >= 1000,
        `Expected total_script_frees >= 1000, got ${bench.total_script_frees}`
    );
    assert(
        typeof bench.peak_wasm_heap_bytes === 'number' && bench.peak_wasm_heap_bytes > 0,
        `Invalid peak_wasm_heap_bytes: ${bench.peak_wasm_heap_bytes}`
    );

    const treeMsValues = [];
    const deltaMsValues = [];
    for (let i = 0; i < bench.samples.length; i++) {
        const s = bench.samples[i];
        assert.equal(s.frame, i + 1, `Sample ${i} has non-sequential frame ${s.frame}`);
        assert(typeof s.script_tree_ms === 'number' && Number.isFinite(s.script_tree_ms) && s.script_tree_ms >= 0, `Invalid script_tree_ms at frame ${s.frame}`);
        assert(typeof s.frame_delta_ms === 'number' && Number.isFinite(s.frame_delta_ms) && s.frame_delta_ms > 0, `Invalid frame_delta_ms at frame ${s.frame}`);
        assert(typeof s.wasm_heap_bytes === 'number' && s.wasm_heap_bytes > 0, `Invalid wasm_heap_bytes at frame ${s.frame}`);
        assert.equal(s.frame_script_calls, 1000, `Expected 1000 script calls at frame ${s.frame}, got ${s.frame_script_calls}`);
        assert(s.frame_script_notifications >= 1000, `Expected >= 1000 script notifications at frame ${s.frame}, got ${s.frame_script_notifications}`);
        treeMsValues.push(s.script_tree_ms);
        deltaMsValues.push(s.frame_delta_ms);
    }

    const scriptTreeMs = summarizeDistribution(treeMsValues);
    const frameDeltaMs = summarizeDistribution(deltaMsValues);

    if (bench.summary && bench.summary.script_tree_ms) {
        assert(Math.abs(bench.summary.script_tree_ms.p50 - scriptTreeMs.p50) < 0.01, 'Reported p50 disagrees with recomputed p50');
        assert(Math.abs(bench.summary.script_tree_ms.p95 - scriptTreeMs.p95) < 0.01, 'Reported p95 disagrees with recomputed p95');
        assert(Math.abs(bench.summary.script_tree_ms.p99 - scriptTreeMs.p99) < 0.01, 'Reported p99 disagrees with recomputed p99');
    }

    const events = (record.events || []).filter(e => e.type === 'console').flatMap(e => e.values ?? []).map(String);
    const aotLine = events.find(line => line.startsWith('GODOTCSX_AOT_REGISTERED_COUNT='));
    assert(aotLine, 'Missing GODOTCSX_AOT_REGISTERED_COUNT marker in benchmark log');
    const aotMatch = aotLine.match(/^GODOTCSX_AOT_REGISTERED_COUNT=(\d+) managed=(\d+)$/);
    assert(aotMatch, `Malformed AOT marker: ${aotLine}`);
    const aotCount = Number(aotMatch[1]);
    const aotManaged = Number(aotMatch[2]);
    if (expectedAotCount !== null) {
        assert.equal(aotCount, expectedAotCount, `Expected AOT module count ${expectedAotCount}, got ${aotCount}`);
    }

    const peakWasmHeapBytes = Math.max(bench.peak_wasm_heap_bytes, record.peakWasmMemoryBytes || 0);
    const peakJsHeapBytes = record.peakJsHeapUsedBytes || 0;

    return {
        route: record.route,
        nodeCount: bench.node_count,
        warmupFrames: bench.warmup_frames,
        measurementFrames: bench.measurement_frames,
        totalScriptCalls: bench.total_script_calls,
        totalScriptNotifications: bench.total_script_notifications,
        totalScriptFrees: bench.total_script_frees,
        aotRegisteredCount: aotCount,
        aotManagedRegistered: aotManaged,
        scriptTreeMs,
        frameDeltaMs,
        peakWasmHeapBytes,
        peakWasmHeapMB: bytesToMB(peakWasmHeapBytes, 3),
        peakJsHeapBytes,
        peakJsHeapMB: bytesToMB(peakJsHeapBytes, 3),
        firstFrameMs: typeof record.firstFrameMs === 'number' ? Number(record.firstFrameMs.toFixed(3)) : null,
    };
}

if (require.main === module) {
    const [filePath, expectedRoute, expectedAotCountArg] = process.argv.slice(2);
    assert(filePath, 'Usage: node verify-script-benchmark.cjs <chrome-script-benchmark.json> [expectedRoute] [expectedAotCount]');
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    const expectedAot = expectedAotCountArg !== undefined && expectedAotCountArg !== '' ? Number(expectedAotCountArg) : null;
    const summary = verifyScriptBenchmarkRecord(raw, expectedRoute || null, expectedAot);
    console.log(JSON.stringify(summary, null, 2));
}

module.exports = {
    BYTES_PER_MB,
    bytesToMB,
    formatMB,
    summarizeDistribution,
    verifyScriptBenchmarkRecord,
};
