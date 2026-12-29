import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { requestedMethods } = require("../tools/godot-api-subset.cjs");
const EXPECTED_API_METHOD_COUNT = requestedMethods.length;

function readArgument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const route = readArgument("--route", "unknown");
const testUrl = readArgument("--url");
const outputPath = readArgument("--output");
const chromeEndpoint = readArgument("--chrome-endpoint", "http://127.0.0.1:9223");
const timeoutMs = Number(readArgument("--timeout-ms", "60000"));
const benchmark = process.argv.includes("--benchmark");
const scriptBenchmark = process.argv.includes("--script-benchmark");
const faultInjection = process.argv.includes("--fault-injection");
const requireStage1015 = process.argv.includes("--require-stage1-015");
const requireStage2001 = process.argv.includes("--require-stage2-001");
const commercial = process.argv.includes("--commercial");
const waitMarker = readArgument("--wait-marker", "");
const exceptionBenchmark = process.argv.includes("--exception-benchmark");
const firstFrameOnly = process.argv.includes("--first-frame-only");
const aotStrip = process.argv.includes("--aot-strip");
const userAgent = readArgument("--user-agent");
const viewport = readArgument("--viewport", "1280x800").split("x").map(Number);
if (viewport.length !== 2 || viewport.some(value => !Number.isInteger(value) || value <= 0)) {
  throw new Error("--viewport must use positive integer WIDTHxHEIGHT dimensions.");
}
if (!testUrl || !outputPath) {
  throw new Error("Usage: node run-chrome-checks.mjs --route <name> --url <url> --output <file>");
}

// MonoWasmHost omits the script fixture from timing and isolated fault-injection runs.
const checkScript = !benchmark && !scriptBenchmark && !faultInjection && !exceptionBenchmark && !firstFrameOnly;
const scriptMarkers = [
  "GODOTCSX_CHECK_SCRIPT_SCENE=PASS",
  "GODOTCSX_CHECK_SCRIPT_INSTANCE=PASS",
  "GODOTCSX_CHECK_SCRIPT_INIT=PASS",
  "GODOTCSX_CHECK_SCRIPT_GET=PASS",
  "GODOTCSX_CHECK_SCRIPT_SET=PASS",
  "GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS",
  "GODOTCSX_CHECK_SCRIPT_PROCESS=PASS",
  "GODOTCSX_CHECK_SCRIPT_PROPERTIES=PASS",
  "GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS",
  "GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS",
  "GODOTCSX_CHECK_SCRIPT_FREE=PASS",
  "GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS",
  "GODOTCSX_CHECK_HUD_INIT=PASS",
  "GODOTCSX_CHECK_HUD_READY=PASS",
  "GODOTCSX_CHECK_CONTROL_API=PASS",
  "GODOTCSX_CHECK_HUD_NOTIFICATION=PASS",
  "GODOTCSX_CHECK_HUD_PROCESS=PASS",
  "GODOTCSX_CHECK_GAMESTATE_INIT=PASS",
  "GODOTCSX_CHECK_GAMESTATE_READY=PASS",
  "GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS",
  "GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS",
  "GODOTCSX_CHECK_BASE_TYPE_MISMATCH=PASS",
  "GODOTCSX_CHECK_INT_BOUNDARY=PASS",
  "GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=PASS",
  "GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS",
  "GODOTCSX_CHECK_COLLECTIBLE_READY=PASS",
  "GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS",
  "GODOTCSX_CHECK_COLLECTIBLE_PROCESS=PASS",
  "GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS",
  "GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS",
];
const requiredMarkers = [
  "GODOTCSX_CHECK_MANAGED_CALL=PASS",
  "GODOTCSX_CHECK_EXCEPTION=PASS",
  "GODOTCSX_CHECK_TASK_DELAY=PASS",
  "GODOTCSX_ENGINE=PASS",
  "GODOTCSX_FIRST_FRAME=PASS",
  "GODOTCSX_MONO_UNMANAGED_ENTRY=PASS",
  "GODOTCSX_CHECK_NODE2D=PASS",
  "GODOTCSX_CHECK_GET_NAME=PASS",
  "GODOTCSX_CHECK_IS_INSIDE_TREE=PASS",
  benchmark ? "GODOTCSX_NODE_PROCESS=PASS" : "GODOTCSX_CHECK_NODE2D_PROCESS=PASS",
  "GODOTCSX_CHECK_SIGNAL_EMIT=PASS",
  "GODOTCSX_CHECK_SIGNAL_CONNECT=PASS",
  "GODOTCSX_CHECK_EXPORT_FIELD=PASS",
  "GODOTCSX_CHECK_TIMER_SIGNAL=PASS",
  aotStrip ? "GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP" : "GODOTCSX_CHECK_HOT_RELOAD=PASS",
  ...(checkScript ? scriptMarkers : []),
];
const runtimeVariant = /(?:^|-)aot(?:-|$)/.test(route) ? "AOT" : "INTERPRETER";
const supplementalMarkers = [
  `GODOTCSX_API_TABLE=PASS methods=${EXPECTED_API_METHOD_COUNT} `,
  "GODOTCSX_CHECK_EXPORT_PROPERTY=PASS",
  ...(checkScript ? ["GODOTCSX_CHECK_SCRIPT_REVERT=PASS", "GODOTCSX_CHECK_SCRIPT_CALL=PASS"] : []),
  `GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`,
  `GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`,
];
const startedAt = new Date().toISOString();
const hostCpuStart = os.cpus().map(cpu => ({ ...cpu.times }));
const hostSampleStart = performance.now();
const hostSamples = [];
let lastCpuSample = { elapsedMs: 0, times: hostCpuStart };
const artifactDirectory = readArgument("--artifact-directory");
const artifacts = [];
if (artifactDirectory) {
  for (const name of ["godot.wasm", "godot.pck", "godot.js"]) {
    const bytes = await fs.readFile(path.join(artifactDirectory, name));
    artifacts.push({ name, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
  }
}
const target = await fetch(`${chromeEndpoint}/json/new?about:blank`, { method: "PUT" });
if (!target.ok) throw new Error(`Chrome target creation failed with HTTP ${target.status}`);
const page = await target.json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

const events = [];
const memorySamples = [];
const requests = [];
const waiting = new Map();
let nextId = 1;
const requestsById = new Map();
socket.addEventListener("message", event => {
  const message = JSON.parse(event.data);
  if (message.method === "Runtime.consoleAPICalled") {
    events.push({
      type: "console",
      level: message.params.type,
      values: message.params.args.map(argument => argument.value ?? argument.description ?? null),
      timestamp: message.params.timestamp,
    });
  } else if (message.method === "Runtime.exceptionThrown") {
    events.push({ type: "exception", details: message.params.exceptionDetails });
  } else if (message.method === "Network.requestWillBeSent") {
    const request = { requestId: message.params.requestId, url: message.params.request.url, status: null, error: null };
    requests.push(request);
    requestsById.set(request.requestId, request);
  } else if (message.method === "Network.responseReceived") {
    const request = requestsById.get(message.params.requestId);
    if (request) request.status = message.params.response.status;
  } else if (message.method === "Network.loadingFailed") {
    const request = requestsById.get(message.params.requestId);
    if (request) {
      request.error = message.params.errorText;
      request.blockedReason = message.params.blockedReason ?? null;
    }
  }
  if (message.id && waiting.has(message.id)) {
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  }
});

function call(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!waiting.has(id)) return;
      waiting.delete(id);
      reject(new Error(`Timed out while waiting for ${method}`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
  });
}

try {
  await call("Runtime.enable");
  await call("Page.enable");
  await call("Network.enable");
  await call("Performance.enable");
  await call("Network.setCacheDisabled", { cacheDisabled: true });
  await call("Emulation.setDeviceMetricsOverride", { width: viewport[0], height: viewport[1], deviceScaleFactor: 1, mobile: false });
  if (userAgent) await call("Emulation.setUserAgentOverride", { userAgent });
  const requestId = `stage0-${crypto.randomUUID()}`;
  const navigationUrl = new URL(testUrl);
  navigationUrl.searchParams.set("run", requestId);
  if (benchmark) navigationUrl.searchParams.set("benchmark", "1");
  if (scriptBenchmark) navigationUrl.searchParams.set("script-benchmark", "1");
  if (faultInjection) navigationUrl.searchParams.set("fault-injection", "1");
  if (exceptionBenchmark) navigationUrl.searchParams.set("exception-benchmark", "1");
  if (firstFrameOnly) navigationUrl.searchParams.set("first-frame-only", "1");
  await call("Page.navigate", { url: navigationUrl.href });

  const benchmarkMarkers = benchmark ? ["GODOTCSX_BENCHMARK="] : [];
  const exceptionMarkers = exceptionBenchmark ? ["GODOTCSX_EH_BENCHMARK_CATCH=PASS", ...Array.from({ length: 6 }, (_, index) => `GODOTCSX_EH_BENCHMARK round=${index} `)] : [];
  const stage1015Markers = requireStage1015 ? [
    "GODOTCSX_ALLOCATION_CALIBRATION=",
    "GODOTCSX_ASYNC_LIFETIME_RESULT=",
    "GODOTCSX_EXCEPTION_SEMANTICS_RESULT=",
    "GODOTCSX_HOST_ASYNC_VERIFY=",
    "GODOTCSX_CHECK_ASYNC_CROSS_FRAME=PASS",
    "GODOTCSX_CHECK_ASYNC_CANCEL=PASS",
    "GODOTCSX_CHECK_ASYNC_DESTROY_FREE=PASS",
    "GODOTCSX_CHECK_ASYNC_HANDLE_REUSE=PASS",
    "GODOTCSX_CHECK_EXCEPTION_SEMANTICS=PASS",
    "GODOTCSX_STAGE1_015_SUITE=PASS",
  ] : [];
  const stage2001Markers = requireStage2001 ? [
    "GODOTCSX_STAGE2_001_EXPORT=PASS",
    "GODOTCSX_STAGE2_001_SUITE=PASS",
  ] : [];
  const commercialMarkers = [
    "GODOTCSX_ENGINE=PASS",
    "GODOTCSX_GODOT_BINDINGS=PASS",
    `GODOTCSX_API_TABLE=PASS methods=${EXPECTED_API_METHOD_COUNT} `,
    "GODOTCSX_COMMERCIAL_MODE=PASS",
    "GODOTCSX_MONO_UNMANAGED_ENTRY=PASS",
    "GODOTCSX_GODOT_HOST_BOOT=PASS",
    "GODOTCSX_FIRST_FRAME=PASS",
    ...(waitMarker ? [waitMarker] : []),
  ];
  const allMarkers = commercial
    ? commercialMarkers
    : firstFrameOnly
      ? ["GODOTCSX_ENGINE=PASS", "GODOTCSX_FIRST_FRAME=PASS"]
      : faultInjection
        ? ["GODOTCSX_ENGINE=PASS", "GODOTCSX_GODOT_BINDINGS=PASS", "GODOTCSX_FIRST_FRAME=PASS", "GODOTCSX_GODOT_HOST_BOOT=PASS", "GODOTCSX_AOT_REGISTERED_COUNT=", "GODOTCSX_FAULT_INJECTION_RESULT=", "GODOTCSX_CHECK_FAULT_INJECTION=PASS"]
        : scriptBenchmark
          ? ["GODOTCSX_ENGINE=PASS", "GODOTCSX_FIRST_FRAME=PASS", "GODOTCSX_GODOT_HOST_BOOT=PASS", "GODOTCSX_AOT_REGISTERED_COUNT=", "GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS", "GODOTCSX_SCRIPT_BENCHMARK="]
          : [...supplementalMarkers, ...requiredMarkers, ...benchmarkMarkers, ...exceptionMarkers, ...stage1015Markers, ...stage2001Markers];
  const deadline = Date.now() + timeoutMs;
  const minimumRunTime = Date.now() + 5000;
  let state;
  let hasLeftInitialPage = false;
  let evaluationFailuresDuringNavigation = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const result = await call("Runtime.evaluate", {
      expression: `JSON.stringify({ body: document.body.innerText, url: location.href, readyState: document.readyState,
        timeOrigin: performance.timeOrigin, elapsedMs: performance.now(),
        jsHeapTotalBytes: performance.memory?.totalJSHeapSize ?? null,
        jsHeapUsedBytes: performance.memory?.usedJSHeapSize ?? null })`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      if (!hasLeftInitialPage) {
        evaluationFailuresDuringNavigation++;
        continue;
      }
      events.push({ type: "evaluationException", details: result.exceptionDetails });
      break;
    }
    if (typeof result.result?.value !== "string") {
      if (!hasLeftInitialPage) {
        evaluationFailuresDuringNavigation++;
        continue;
      }
      events.push({ type: "evaluationException", details: result.result ?? null });
      break;
    }
    state = JSON.parse(result.result.value);
    if (state.url !== "about:blank") hasLeftInitialPage = true;
    memorySamples.push({ elapsedMs: state.elapsedMs, jsHeapUsedBytes: state.jsHeapUsedBytes });
    const currentTimes = os.cpus().map(cpu => ({ ...cpu.times }));
    let totalCpuTicks = 0;
    let idleCpuTicks = 0;
    for (let index = 0; index < currentTimes.length; index++) {
      for (const name of Object.keys(currentTimes[index])) {
        totalCpuTicks += currentTimes[index][name] - lastCpuSample.times[index][name];
      }
      idleCpuTicks += currentTimes[index].idle - lastCpuSample.times[index].idle;
    }
    const hostElapsedMs = performance.now() - hostSampleStart;
    hostSamples.push({ elapsedMs: hostElapsedMs, busyPercent: totalCpuTicks ? 100 * (1 - idleCpuTicks / totalCpuTicks) : null, freeMemoryBytes: os.freemem() });
    lastCpuSample = { elapsedMs: hostElapsedMs, times: currentTimes };

    const messages = events.filter(item => item.type === "console").flatMap(item => item.values.map(String));
    const hasUnexpectedConsoleError = !faultInjection && events.some(item => item.type === "console" && item.level === "error");
    if (state.readyState === "complete" && Date.now() >= minimumRunTime && allMarkers.every(marker => messages.some(message => message.includes(marker))) && !hasUnexpectedConsoleError) break;
  }

  const messages = events.filter(item => item.type === "console").flatMap(item => item.values.map(String));
  const scenePass = messages.some(message => message.includes("GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS"));
  const sceneSkip = messages.some(message => message.includes("GODOTCSX_CHECK_SCENE_INSTANTIATE=SKIP"));
  const checks = Object.fromEntries(allMarkers.map(marker => [marker, messages.some(message => message.includes(marker))]));
  if (!commercial && !firstFrameOnly && !scriptBenchmark && !faultInjection) checks["GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS|SKIP"] = scenePass || sceneSkip;
  checks["PAGE_READY=complete"] = state?.readyState === "complete";
  const criticalRequests = requests.filter(item => ["godot.wasm", "godot.js", "godot.pck"].includes(path.basename(new URL(item.url).pathname)));
  checks["CRITICAL_ASSETS_LOADED"] = criticalRequests.length === 3 && criticalRequests.every(item => item.status >= 200 && item.status < 400 && !item.error);
  const requiredMarkerChecks = Object.fromEntries(requiredMarkers.map(marker => [marker, messages.some(message => message.includes(marker))]));
  const browser = await (await fetch(`${chromeEndpoint}/json/version`)).json();
  const firstFrame = events.find(item => item.type === "console" && item.values.some(value => String(value).includes("GODOTCSX_FIRST_FRAME=PASS")));
  const benchmarkLog = events.filter(item => item.type === "console").flatMap(item => item.values.map(String)).find(value => value.includes("GODOTCSX_BENCHMARK="));
  const scriptBenchmarkLog = events.filter(item => item.type === "console").flatMap(item => item.values.map(String)).find(value => value.includes("GODOTCSX_SCRIPT_BENCHMARK="));
  const hostCpuPeak = Math.max(0, ...hostSamples.map(sample => sample.busyPercent ?? 0));
  const failedRequests = requests.filter(item => item.error || item.status >= 400);
  const fatalEvents = events.filter(item => item.type === "exception" || item.type === "evaluationException" || (item.type === "console" && item.values.some(value => /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync/.test(String(value)))));
  const peakWasmMemoryBytes = Math.max(0, ...events.filter(item => item.type === "console")
    .flatMap(item => item.values).map(String)
    .filter(value => value.includes("GODOTCSX_MEMORY_SAMPLE=") || value.includes("GODOTCSX_MEMORY_BASELINE=") || value.includes("GODOTCSX_MEMORY_BENCHMARK="))
    .map(value => Number(value.slice(value.indexOf("=") + 1))));
  const peakJsHeapUsedBytes = Math.max(0, ...memorySamples.map(sample => sample.jsHeapUsedBytes || 0));
  const toMB = bytes => Number((bytes / 1048576).toFixed(3));
  const record = { route, testUrl, fatalEvents, startedAt, finishedAt: new Date().toISOString(),
    browser, artifacts, failedRequests, evaluationFailuresDuringNavigation, host: { platform: os.platform(), release: os.release(), architecture: os.arch(), cpu: os.cpus()[0].model, logicalCpuCount: os.cpus().length, totalMemoryBytes: os.totalmem() }, hostSamples, state, checks, requiredMarkerChecks, requiredMarkerCount: requiredMarkers.length, sceneCheck: scenePass ? "PASS" : sceneSkip ? "SKIP" : "MISSING", firstFrameMs: firstFrame ? firstFrame.timestamp - state.timeOrigin : null,
    benchmark: benchmarkLog ? JSON.parse(benchmarkLog.slice(benchmarkLog.indexOf("GODOTCSX_BENCHMARK=") + "GODOTCSX_BENCHMARK=".length)) : null,
    scriptBenchmark: scriptBenchmarkLog ? JSON.parse(scriptBenchmarkLog.slice(scriptBenchmarkLog.indexOf("GODOTCSX_SCRIPT_BENCHMARK=") + "GODOTCSX_SCRIPT_BENCHMARK=".length)) : null,
    ehBenchmark: events.filter(item => item.type === "console").flatMap(item => item.values.map(String)).filter(value => value.includes("GODOTCSX_EH_BENCHMARK")),
    firstFrameMeasurement: firstFrame ? { eventTimestamp: firstFrame.timestamp, timeOrigin: state.timeOrigin, elapsedMs: firstFrame.timestamp - state.timeOrigin } : null,
    hostCpuPeakPercent: hostCpuPeak,
    wasmMemorySamples: events.filter(item => item.type === "console").flatMap(item => item.values)
      .map(String).filter(value => value.includes("GODOTCSX_MEMORY_SAMPLE="))
      .map(value => Number(value.split("GODOTCSX_MEMORY_SAMPLE=")[1])),
    wasmMemoryCurrentBytes: events.filter(item => item.type === "console").flatMap(item => item.values).map(String)
      .filter(value => value.includes("GODOTCSX_MEMORY_SAMPLE=") || value.includes("GODOTCSX_MEMORY_BASELINE=") || value.includes("GODOTCSX_MEMORY_BENCHMARK="))
      .map(value => Number(value.slice(value.indexOf("=") + 1))),
    peakWasmMemoryBytes,
    peakWasmMemoryMB: toMB(peakWasmMemoryBytes),
    peakJsHeapUsedBytes,
    peakJsHeapUsedMB: toMB(peakJsHeapUsedBytes),
    memorySampleIntervalMs: 250, memorySamples, events, requests };
  await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ route, outputPath, checks, requestCount: requests.length, consoleEventCount: events.length }));
  if (fatalEvents.length || Object.values(checks).some(passed => !passed) || (!commercial && !benchmark && !scriptBenchmark && !faultInjection && !exceptionBenchmark && !firstFrameOnly && Object.values(requiredMarkerChecks).some(passed => !passed))) {
    throw new Error(`Chrome checks did not pass. Raw events saved to ${outputPath}`);
  }
} finally {
  await call("Page.close").catch(() => {});
  socket.close();
  for (const pending of waiting.values()) clearTimeout(pending.timer);
}
