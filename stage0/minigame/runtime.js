"use strict";
const WASM_PATH = "subpackage/godot/godot.wasm.br";
const PACK_PATH = "subpackage/assets/godot.pck.bin.txt";
const PACK_FILE_PATH = PACK_PATH;
const INSTALLED_PACK = "/godotcsx-stage0/godot.pck";
const INSTALLED_DATA_PATCH_PACK = "/godotcsx-stage0/data-patch.pck";
const ENTROPY_BATCH_BYTES = 65536;

function findPropertyDescriptor(target, name) {
  let current = target;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return descriptor;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

function safeSetProperty(target, name, value) {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
  const descriptor = findPropertyDescriptor(target, name);
  if (descriptor && descriptor.get && !descriptor.set) {
    try {
      const own = Object.getOwnPropertyDescriptor(target, name);
      if (!own || own.configurable) {
        Object.defineProperty(target, name, { configurable: true, writable: true, value });
        return true;
      }
    } catch {}
    return false;
  }
  try {
    target[name] = value;
    return true;
  } catch {
    try {
      Object.defineProperty(target, name, { configurable: true, writable: true, value });
      return true;
    } catch {
      return false;
    }
  }
}

function roundMs(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

function toFiniteNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

class Stage0MiniGameHost {
  constructor(platform = globalThis, options = {}) {
    this.platform = platform;
    const detectedNamespace = options.api
      ? null
      : (platform.tt ? { id: "douyin", api: platform.tt }
        : platform.wx ? { id: "wechat", api: platform.wx }
          : platform.ks ? { id: "kuaishou", api: platform.ks }
            : platform.bl ? { id: "bilibili", api: platform.bl }
              : platform.qq ? { id: "qq", api: platform.qq }
                : platform.mt ? { id: "meituan", api: platform.mt }
                  : platform.my ? { id: "alipay", api: platform.my }
                    : platform.qg ? { id: "oppo", api: platform.qg }
                      : null);
    this.platformId = String(
      options.platformId ||
      platform.__GODOTCSX_PLATFORM_ID__ ||
      (detectedNamespace ? detectedNamespace.id : "wechat")
    ).trim().toLowerCase();
    this.api = options.api || (detectedNamespace ? detectedNamespace.api : (platform.wx || platform.tt || platform.ks || platform.bl || platform.qq || platform.mt || platform.my || platform.qg));
    this.wasm = platform.WXWebAssembly || platform.TTWebAssembly || this.api?.WXWebAssembly || this.api?.TTWebAssembly || platform.WebAssembly;
    this.keyboardStats = { keyDowns: 0, keyUps: 0, lastKey: "", lastCode: "" };
    this._platformBridgeTasks = new Map();
    this._platformBridgeNextId = 1;
    this.createModule = options.createModule;
    this.arguments = Array.isArray(options.arguments)
      ? options.arguments.slice()
      : (Array.isArray(platform.__GODOTCSX_EXTRA_ARGS__) ? platform.__GODOTCSX_EXTRA_ARGS__.slice() : []);
    const requestedStartupMode = options.startupMode || platform.__GODOTCSX_STARTUP_MODE__ || "sequential";
    if (requestedStartupMode === "experimental-parallel" || requestedStartupMode === "optimized") {
      this.startupMode = requestedStartupMode;
    } else if (requestedStartupMode === "legacy-baseline" || requestedStartupMode === "baseline") {
      this.startupMode = requestedStartupMode;
    } else {
      this.startupMode = "sequential";
    }
    this.listeners = new WeakMap();
    this.channelListeners = new Map();
    this.wxChannelBindings = new Map();
    this.entropy = [];
    this.entropyOffset = 0;
    this.entropyRequest = null;
    this.launchPromise = null;
    this.activeTouches = new Map();
    this.primaryTouchId = null;
    this.touchSeq = 0;
    this.touchBatchSeq = 0;
    this.lifecycleSeq = 0;
    this.visibilityState = "visible";
    this.hidden = false;
    this.windowMetrics = { width: 320, height: 180, pixelRatio: 1 };
    this.touchStats = {
      starts: 0,
      moves: 0,
      ends: 0,
      cancels: 0,
      duplicateStartsIgnored: 0,
      strayMovesIgnored: 0,
      staleEndsIgnored: 0,
      hideCancelCleanups: 0,
    };
    this.lifecycleStats = {
      hideCount: 0,
      showCount: 0,
    };
    this.audioDriver = null;
    this.audioCapabilities = null;
    this.packageIdentity = options.packageIdentity || platform.__GODOTCSX_PACKAGE_IDENTITY__ || null;
    this.dataPatchConfig = options.dataPatch || platform.__GODOTCSX_DATA_PATCH_CONFIG__ || null;
    this.dataPatchManager = null;
    this.dataPatchResult = null;
    this.runtimeSessionId = null;
    this.hostAudioSrc = options.audioSrc || platform.__GODOTCSX_AUDIO_SRC__ || "assets/stage1-test-cue.wav";
    this.userGestureUnlocked = false;
    this.hostAudioCtx = null;
    this.hostAudioGen = 0;
    this.hostAudioSeq = 0;
    this.hostAudioState = "unloaded";
    this.hostAudioListeners = null;
    this.hostAudioInterruptionHandlers = null;
    this.hostAudioInterrupted = false;
    this.hostAudioDesiredPlaying = false;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioActiveOpId = 0;
    this.hostAudioPlayingOpId = null;
    this.hostAudioPendingPlayOpId = null;
    this.hostAudioPendingPlayAtMs = null;
    this.hostAudioPendingPlayIsRetrigger = false;
    this.hostAudioUnreleasedCount = 0;
    this.hostAudioFirstTrigger = {
      status: "idle",
      requestSeq: null,
      opId: null,
      ctxGen: null,
      startedAtMs: null,
      callbackAtMs: null,
      latencyMs: null,
      ambiguityReason: null,
    };
    this.hostAudioFirstTriggerLatencyMs = null;
    this.hostAudioLastRetriggerLatencyMs = null;
    this.hostAudioLastTimeUpdateLogMs = -Infinity;
    this.hostAudioStats = {
      createdContexts: 0,
      destroyedContexts: 0,
      maxActiveInstances: 0,
      playRequests: 0,
      playBlockedNoGesture: 0,
      playDeferredSuspended: 0,
      playDenied: 0,
      failedLoads: 0,
      operationErrors: 0,
      overlapPrevented: 0,
      canplayCallbacks: 0,
      playCallbacks: 0,
      timeUpdateCallbacks: 0,
      pauseCallbacks: 0,
      stopCallbacks: 0,
      endedCallbacks: 0,
      errorCallbacks: 0,
      lateCallbacksIgnored: 0,
      staleCallbacksIgnored: 0,
      staleRejectionsIgnored: 0,
      hideSuspendedPlaying: 0,
      hideNoopStopped: 0,
      showResumedPlaying: 0,
      showNoopStopped: 0,
      interruptionSuspendedPlaying: 0,
      interruptionNoopStopped: 0,
      interruptionResumedPlaying: 0,
      interruptionNoopEnd: 0,
    };
    this._lastMonotonicMs = 0;
    this._dateNowFn = (platform.Date && typeof platform.Date.now === "function")
      ? () => platform.Date.now()
      : () => Date.now();
    this._perfNowFn = null;
    if (typeof platform.performance?.now === "function") {
      this._clockSource = "performance.now";
      this._perfNowFn = () => platform.performance.now();
    } else if (typeof this.api?.getPerformance === "function") {
      try {
        const wxPerf = this.api.getPerformance();
        if (wxPerf && typeof wxPerf.now === "function") {
          this._clockSource = "wx.getPerformance.now";
          this._perfNowFn = () => wxPerf.now();
        }
      } catch {}
    }
    if (!this._perfNowFn) {
      this._clockSource = "date.now-monotonic";
    }
    this._clockDivisor = 1;
    this._clockRawUnit = "ms";
    this._clockCalibrated = (this._clockSource === "date.now-monotonic");
    this._clockCalibrationMethod = this._clockCalibrated ? "date.now" : "provisional-ms";
    this._clockCalibrationLogged = false;
    this._clockWallOrigin = this._dateNowFn();
    this._clockPerfOrigin = null;
    if (this._perfNowFn) {
      try {
        const initialRaw = this._perfNowFn();
        if (Number.isFinite(initialRaw)) {
          this._clockPerfOrigin = initialRaw;
          // WeChat real-device Performance.now() can report Unix epoch microseconds (~1.7e15 vs ~1.7e12 ms).
          if (initialRaw > 1e13) {
            this._clockDivisor = 1000;
            this._clockRawUnit = "us";
            this._clockCalibrated = true;
            this._clockCalibrationMethod = "magnitude-epoch-us";
          }
        }
      } catch {}
    }
    this.bootOriginMs = null;
    this.startupPhases = {};
    this.startupMilestonesMs = {};
    this.startupTimelineEmitted = false;
    if (!this.api?.createCanvas || !this.api.loadSubpackage || !this.api.getFileSystemManager || !this.wasm) {
      throw new Error("A mini-game canvas, subpackage loader, filesystem and platform WebAssembly implementation are required.");
    }
    // Bind OS audio interruption listeners at host lifetime scope so destroying/recreating an
    // InnerAudioContext during an interruption never drops wx.onAudioInterruptionEnd (R10).
    this._bindHostAudioInterruption();
  }

  _rescaleStartupClockToUs() {
    this._clockDivisor = 1000;
    this._clockRawUnit = "us";
    this._clockCalibrated = true;
    this._clockCalibrationMethod = "wall-clock-calibrated";
    if (this.bootOriginMs !== null) this.bootOriginMs = this.bootOriginMs / 1000;
    this._lastMonotonicMs = this._lastMonotonicMs / 1000;
    for (const key of Object.keys(this.startupPhases)) {
      const p = this.startupPhases[key];
      if (!p || typeof p !== "object") continue;
      if (typeof p.startMs === "number") p.startMs = roundMs(p.startMs / 1000);
      if (typeof p.endMs === "number") p.endMs = roundMs(p.endMs / 1000);
      if (typeof p.durationMs === "number") p.durationMs = roundMs(p.durationMs / 1000);
      if (typeof p.atMs === "number") p.atMs = roundMs(p.atMs / 1000);
    }
    for (const key of Object.keys(this.startupMilestonesMs)) {
      const v = this.startupMilestonesMs[key];
      if (typeof v === "number") this.startupMilestonesMs[key] = roundMs(v / 1000);
    }
  }

  _maybeCalibrateClock(rawPerf) {
    if (this._clockCalibrated || !this._perfNowFn || !Number.isFinite(rawPerf)) return;
    if (rawPerf > 1e13) {
      this._rescaleStartupClockToUs();
      this._clockCalibrationMethod = "magnitude-epoch-us";
      return;
    }
    if (this._clockPerfOrigin === null) {
      this._clockPerfOrigin = rawPerf;
      this._clockWallOrigin = this._dateNowFn();
      return;
    }
    const wallDelta = this._dateNowFn() - this._clockWallOrigin;
    const rawDelta = rawPerf - this._clockPerfOrigin;
    if (wallDelta >= 10 && rawDelta > 0) {
      const ratio = rawDelta / wallDelta;
      if (ratio >= 200) {
        this._rescaleStartupClockToUs();
      } else if (ratio >= 0.2 && ratio <= 5) {
        this._clockDivisor = 1;
        this._clockRawUnit = "ms";
        this._clockCalibrated = true;
        this._clockCalibrationMethod = "wall-clock-calibrated";
      }
    }
  }

  _emitClockCalibrationOnce() {
    if (this._clockCalibrationLogged) return;
    this._clockCalibrationLogged = true;
    this.log(
      `GODOTCSX_CLOCK_CALIBRATION source=${this._clockSource} raw_unit=${this._clockRawUnit} output_unit=ms divisor=${this._clockDivisor} method=${this._clockCalibrationMethod}`
    );
  }

  monotonicNowMs() {
    let value;
    if (this._perfNowFn) {
      const raw = this._perfNowFn();
      if (Number.isFinite(raw)) {
        this._maybeCalibrateClock(raw);
        value = raw / this._clockDivisor;
      } else {
        value = this._dateNowFn();
      }
    } else {
      value = this._dateNowFn();
    }
    if (!Number.isFinite(value)) value = this._dateNowFn();
    if (value < this._lastMonotonicMs) value = this._lastMonotonicMs;
    this._lastMonotonicMs = value;
    return value;
  }

  elapsedSinceBootMs() {
    if (this.bootOriginMs === null) this.bootOriginMs = this.monotonicNowMs();
    return roundMs(this.monotonicNowMs() - this.bootOriginMs);
  }

  beginPhase(name) {
    const startMs = this.elapsedSinceBootMs();
    this.startupPhases[name] = { startMs, endMs: null, durationMs: null };
    return startMs;
  }

  endPhase(name) {
    const endMs = this.elapsedSinceBootMs();
    const existing = this.startupPhases[name] || { startMs: endMs };
    const durationMs = roundMs(Math.max(0, endMs - existing.startMs));
    this.startupPhases[name] = { startMs: existing.startMs, endMs, durationMs };
    return this.startupPhases[name];
  }

  emitStartupTimelineIfReady() {
    if (this.startupTimelineEmitted) return;
    if (this.startupMilestonesMs.firstFrameMs == null || this.startupMilestonesMs.queueFreeMs == null) return;
    this.startupTimelineEmitted = true;
    this._emitClockCalibrationOnce();
    const isParallel = this.startupMode === "experimental-parallel" || this.startupMode === "optimized";
    const isLegacyToast = this.startupMode === "legacy-baseline" || this.startupMode === "baseline";
    const summary = {
      schema: 1,
      startupMode: this.startupMode,
      clockSource: this._clockSource,
      clockRawUnit: this._clockRawUnit,
      clockUnit: this._clockDivisor === 1000 ? "us->ms" : "ms",
      clockDivisor: this._clockDivisor,
      clockCalibration: this._clockCalibrationMethod,
      entropyMode: this.entropyMode || null,
      audioDriver: this.audioDriver,
      hostAudioBackend: this.audioCapabilities ? this.audioCapabilities.hostAudioBackend : null,
      dataPatchStatus: this.dataPatchResult ? this.dataPatchResult.status : "none",
      dataPatchVersion: this.dataPatchResult ? (this.dataPatchResult.patchVersion || 0) : 0,
      dataPatchVerifyMs: this.dataPatchResult ? (this.dataPatchResult.verifyMs ?? null) : null,
      parallelWasmAndAssets: isParallel,
      toastOnEveryLog: isLegacyToast,
      toastPolicy: isLegacyToast ? "all-godotcsx" : "fail-only",
      phases: this.startupPhases,
      milestonesMs: this.startupMilestonesMs,
    };
    this.log(`GODOTCSX_STARTUP_TIMELINE=${JSON.stringify(summary)}`);
  }

  boot() {
    if (!this.launchPromise) this.launchPromise = this.launch();
    return this.launchPromise;
  }

  async launch() {
    this.bootOriginMs = this.monotonicNowMs();
    this.startupPhases = {};
    this.startupMilestonesMs = { jsEntryMs: 0 };
    this.startupTimelineEmitted = false;
    this.beginPhase("js_entry");
    this.configureGlobals();
    this.endPhase("js_entry");

    const emitPackageIdentity = () => {
      let pkgId = this.packageIdentity || this.platform.__GODOTCSX_PACKAGE_IDENTITY__ || null;
      if (!pkgId && typeof require === "function") {
        try { pkgId = require("./package-identity.js"); } catch {}
      }
      if (!pkgId) return;
      this.packageIdentity = pkgId;
      let sessionHex = "";
      try {
        const bytes = new Uint8Array(8);
        this.platform.crypto.getRandomValues(bytes);
        sessionHex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
      } catch {
        sessionHex = `${Date.now().toString(16)}-${Math.floor(this.monotonicNowMs()).toString(16)}`;
      }
      this.runtimeSessionId = `sess-${sessionHex}`;
      const baseInfo = (typeof this.api.getAppBaseInfo === "function" ? this.api.getAppBaseInfo() : null) || {};
      const devInfo = (typeof this.api.getDeviceInfo === "function" ? this.api.getDeviceInfo() : null) || {};
      const sysInfo = (typeof this.api.getSystemInfoSync === "function" ? this.api.getSystemInfoSync() : null) || {};
      const identityLine = {
        schema: 1,
        sessionId: this.runtimeSessionId,
        runtimePayloadFingerprint: pkgId.runtimePayloadFingerprint || null,
        wasmDecompressedSha256: pkgId.wasmDecompressedSha256 || null,
        pckSha256: pkgId.pckSha256 || null,
        audioAssetSha256: pkgId.audioAssetSha256 || null,
        variant: pkgId.variant || null,
        moduleProfile: pkgId.moduleProfile || null,
        buildCreatedAt: pkgId.buildCreatedAt || pkgId.generatedAt || null,
        platform: devInfo.platform || sysInfo.platform || null,
        sdkVersion: baseInfo.SDKVersion || sysInfo.SDKVersion || null,
        bootedAt: new Date().toISOString(),
      };
      this.log(`GODOTCSX_PACKAGE_IDENTITY=${JSON.stringify(identityLine)}`);
    };

    const createModule = this.createModule || this.platform.GodotCSXCreateModule || require("./godot.runtime.js");
    const instantiateGodotModule = () => {
      let rejectInstantiation;
      const failed = new Promise((resolve, reject) => { rejectInstantiation = reject; });
      const ready = createModule({
        canvas: this.canvas, noInitialRun: true, noExitRuntime: true,
        locateFile: file => file,
        print: message => this.log(message),
        printErr: message => console.error(message),
        instantiateWasm: (imports, onSuccess) => {
          this.beginPhase("wasm_instantiate");
          this.wasm.instantiate(WASM_PATH, imports).then(result => {
            const span = this.endPhase("wasm_instantiate");
            this.startupMilestonesMs.wasmReadyMs = span.endMs;
            onSuccess(result.instance || result, result.module);
            this.log("GODOTCSX_MINIGAME_WASM=PASS");
          }).catch(rejectInstantiation);
          return {};
        },
      });
      return Promise.race([ready, failed]);
    };

    let module;
    let pack;
    let patchResult = null;
    if (this.startupMode === "experimental-parallel" || this.startupMode === "optimized") {
      const godotSubPromise = this.loadSubpackage("godot");
      const assetsSubPromise = this.loadSubpackage("assets");
      const entropyPromise = this.requestEntropy().then(() => emitPackageIdentity());
      const assetsAndPackPromise = assetsSubPromise.then(() => this.readPack());
      const patchPromise = entropyPromise.then(() => this.prepareDataPatch());
      const wasmModulePromise = Promise.all([godotSubPromise, entropyPromise]).then(() => instantiateGodotModule());
      [module, pack, patchResult] = await Promise.all([wasmModulePromise, assetsAndPackPromise, patchPromise]);
    } else {
      await Promise.all([this.loadSubpackage("godot"), this.loadSubpackage("assets"), this.requestEntropy()]);
      emitPackageIdentity();
      pack = await this.readPack();
      patchResult = await this.prepareDataPatch();
      module = await instantiateGodotModule();
    }

    this.beginPhase("pck_mount");
    module.FS.mkdirTree("/godotcsx-stage0");
    module.FS.writeFile(INSTALLED_PACK, new Uint8Array(pack), { canOwn: true });
    const effectiveUserArgs = this.arguments.slice();
    if (patchResult && patchResult.packBytes && (patchResult.status === "applied" || patchResult.status === "fallback_previous")) {
      module.FS.writeFile(INSTALLED_DATA_PATCH_PACK, new Uint8Array(patchResult.packBytes), { canOwn: true });
      effectiveUserArgs.push(`--data-patch-pack=${INSTALLED_DATA_PATCH_PACK}`);
    }
    const pckMountSpan = this.endPhase("pck_mount");
    this.startupMilestonesMs.pckMountDoneMs = pckMountSpan.endMs;
    this.log("GODOTCSX_MINIGAME_PCK=PASS");

    module.initConfig({ canvas: this.canvas, canvasResizePolicy: 0, locale: "zh_CN", focusCanvas: false, virtualKeyboard: false, persistentDrops: false, godotPoolSize: 0 });
    const args = ["--main-pack", INSTALLED_PACK];
    if (effectiveUserArgs.length) args.push("--", ...effectiveUserArgs);
    this.beginPhase("call_main");
    module.callMain(args);
    const callMainSpan = this.endPhase("call_main");
    this.startupMilestonesMs.callMainDoneMs = callMainSpan.endMs;
    this.module = module;
    this.log("GODOTCSX_ENGINE=PASS");
    return module;
  }

  abortDataPatch(reason = "aborted_by_host") {
    if (this.dataPatchManager && typeof this.dataPatchManager.abort === "function") {
      this.dataPatchManager.abort(reason);
    }
  }

  async prepareDataPatch() {
    this.beginPhase("data_patch_verify");
    const cfg = this.dataPatchConfig || this.platform.__GODOTCSX_DATA_PATCH_CONFIG__ || null;
    let embeddedPub = this.platform.__GODOTCSX_DATA_PATCH_PUBKEY__ || null;
    if (!embeddedPub && typeof require === "function") {
      try { embeddedPub = require("./data-patch-pubkey.js"); } catch {}
    }
    const publicKeyBase64 = (cfg && cfg.publicKeyBase64)
      || (embeddedPub && embeddedPub.publicKeyBase64)
      || null;
    const manifestUrl = (cfg && cfg.manifestUrl) || null;
    const baseFp = (this.packageIdentity && this.packageIdentity.runtimePayloadFingerprint)
      || (cfg && cfg.expectedBaseRuntimePayloadFingerprint)
      || null;

    if (!manifestUrl && !publicKeyBase64) {
      const span = this.endPhase("data_patch_verify");
      this.startupMilestonesMs.dataPatchVerifyMs = span.durationMs;
      this.dataPatchResult = { status: "none", reason: "no_patch_configured", patchVersion: 0, packBytes: null, verifyMs: span.durationMs };
      this.log("GODOTCSX_DATA_PATCH=NONE reason=no_patch_configured");
      return this.dataPatchResult;
    }

    let mod = this.platform.GodotCSXDataPatch || null;
    if (!mod && typeof require === "function") {
      try { mod = require("./data-patch-runtime.js"); } catch {}
    }
    if (!mod || typeof mod.DataPatchManager !== "function") {
      const span = this.endPhase("data_patch_verify");
      this.startupMilestonesMs.dataPatchVerifyMs = span.durationMs;
      this.dataPatchResult = { status: "fallback_base", reason: "data_patch_runtime_missing", patchVersion: 0, packBytes: null, verifyMs: span.durationMs };
      this.log(`GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=data_patch_runtime_missing version=0 verify_ms=${span.durationMs}`);
      return this.dataPatchResult;
    }

    try {
      this.dataPatchManager = new mod.DataPatchManager({
        api: this.api,
        platform: this.platform,
        baseStorageDir: (cfg && cfg.baseStorageDir) || null,
        storageNamespace: (cfg && cfg.storageNamespace) || "default",
        fsAdapter: (cfg && cfg.fsAdapter) || null,
        httpAdapter: (cfg && cfg.httpAdapter) || null,
        log: msg => this.log(msg),
      });
      const embeddedMin = (embeddedPub && Number.isInteger(embeddedPub.minPatchVersion) && embeddedPub.minPatchVersion > 0)
        ? embeddedPub.minPatchVersion
        : 0;
      const cfgMin = (cfg && Number.isInteger(cfg.embeddedMinPatchVersion) && cfg.embeddedMinPatchVersion > 0)
        ? cfg.embeddedMinPatchVersion
        : 0;
      this.dataPatchResult = await this.dataPatchManager.prepareAtStartup({
        manifestUrl,
        publicKeyBase64,
        expectedBaseRuntimePayloadFingerprint: baseFp,
        embeddedMinPatchVersion: Math.max(embeddedMin, cfgMin),
        timeoutMs: (cfg && cfg.timeoutMs) || 3000,
        requireLoopbackUrl: Boolean(cfg && cfg.requireLoopbackUrl),
        fallbackToBaseOnUpdateError: Boolean(cfg && cfg.fallbackToBaseOnUpdateError),
      });
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      this.dataPatchResult = { status: "fallback_base", reason: "unexpected_patch_error", detail, patchVersion: 0, packBytes: null, verifyMs: 0 };
      this.log(`GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=unexpected_patch_error version=0 detail=${detail}`);
    }
    const span = this.endPhase("data_patch_verify");
    this.startupMilestonesMs.dataPatchVerifyMs = span.durationMs;
    return this.dataPatchResult;
  }

  configureGlobals() {
    const api = this.api;
    const platform = this.platform;
    const information = api.getWindowInfo?.() || api.getSystemInfoSync?.() || {};
    const width = information.windowWidth || 320;
    const height = information.windowHeight || 180;
    const pixelRatio = information.pixelRatio || 1;
    this.windowMetrics = { width, height, pixelRatio };
    const canvas = api.createCanvas();
    safeSetProperty(canvas, "id", "canvas");
    safeSetProperty(canvas, "width", Math.floor(width * pixelRatio));
    safeSetProperty(canvas, "height", Math.floor(height * pixelRatio));
    if (!canvas.style) safeSetProperty(canvas, "style", {});
    safeSetProperty(canvas, "focus", () => undefined);
    safeSetProperty(canvas, "blur", () => undefined);
    safeSetProperty(canvas, "getBoundingClientRect", () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: this.windowMetrics.width,
      bottom: this.windowMetrics.height,
      width: this.windowMetrics.width,
      height: this.windowMetrics.height,
    }));
    safeSetProperty(canvas, "addEventListener", (name, callback) => this.addListener(canvas, name, callback));
    safeSetProperty(canvas, "removeEventListener", (name, callback) => this.removeListener(canvas, name, callback));
    if (!("ontouchstart" in canvas)) safeSetProperty(canvas, "ontouchstart", null);
    this.canvas = canvas;

    const makeElement = () => ({
      style: {}, value: "", parentElement: null,
      focus() {}, blur() {}, remove() {}, click() {}, setAttribute() {}, setSelectionRange() {}, insertAdjacentElement() {}, addEventListener() {}, removeEventListener() {},
      appendChild(element) { safeSetProperty(element, "parentElement", this); return element; },
      removeChild(element) { safeSetProperty(element, "parentElement", null); return element; },
    });
    const host = this;
    const document = {
      title: "GodotCSX Stage 0", currentScript: { src: "godot.runtime.js" }, activeElement: canvas,
      get visibilityState() { return host.visibilityState; },
      set visibilityState(v) { host.visibilityState = String(v); },
      get hidden() { return host.hidden; },
      set hidden(v) { host.hidden = Boolean(v); },
      fullscreenElement: null, fullscreenEnabled: false, pointerLockElement: null,
      body: makeElement(), head: makeElement(), documentElement: { style: {} },
      getElementById: id => id === "canvas" ? canvas : null,
      querySelector: selector => selector === "#canvas" ? canvas : null,
      getElementsByTagName: name => name === "canvas" ? [canvas] : [],
      createElement: name => name === "canvas" ? api.createCanvas() : makeElement(),
      addEventListener: (name, callback) => this.addListener(document, name, callback),
      removeEventListener: (name, callback) => this.removeListener(document, name, callback),
      exitPointerLock() {}, exitFullscreen: () => Promise.resolve(), hasFocus: () => !host.hidden,
    };
    this.shimDocument = document;
    safeSetProperty(canvas, "parentElement", document.body);
    safeSetProperty(canvas, "parentNode", document.body);

    const requestAnimationFrame = api.requestAnimationFrame?.bind(api) || canvas.requestAnimationFrame?.bind(canvas) || platform.requestAnimationFrame?.bind(platform);
    const cancelAnimationFrame = api.cancelAnimationFrame?.bind(api) || canvas.cancelAnimationFrame?.bind(canvas) || platform.cancelAnimationFrame?.bind(platform);
    if (!requestAnimationFrame) throw new Error("The mini-game platform has no animation-frame scheduler.");

    const hasNativeCanvasClass = typeof platform.HTMLCanvasElement === "function" && (canvas instanceof platform.HTMLCanvasElement);
    class HTMLCanvasElement {}
    Object.defineProperty(HTMLCanvasElement, Symbol.hasInstance, { value: value => value === canvas });
    const RuntimeError = this.wasm.RuntimeError
      || platform.WebAssembly?.RuntimeError
      || class RuntimeError extends Error {};
    const webAssembly = Object.create(this.wasm, {
      RuntimeError: { configurable: true, value: RuntimeError },
    });
    const globals = {
      window: platform, self: platform, document, WebAssembly: webAssembly,
      innerWidth: width, innerHeight: height, devicePixelRatio: pixelRatio,
      screen: { width: information.screenWidth || width, height: information.screenHeight || height },
      requestAnimationFrame, cancelAnimationFrame,
      addEventListener: (name, callback) => this.addListener(platform, name, callback),
      removeEventListener: (name, callback) => this.removeListener(platform, name, callback),
      alert: message => this.log(message), open() {},
    };
    if (!("ontouchstart" in platform)) globals.ontouchstart = null;
    if (!hasNativeCanvasClass) {
      globals.HTMLCanvasElement = HTMLCanvasElement;
    }
    for (const [name, value] of Object.entries(globals)) {
      if (platform[name] !== value) {
        safeSetProperty(platform, name, value);
      }
    }
    if (platform.document && platform.document !== document) {
      const nativeDoc = platform.document;
      const origGetById = typeof nativeDoc.getElementById === "function" ? nativeDoc.getElementById.bind(nativeDoc) : null;
      const origQuery = typeof nativeDoc.querySelector === "function" ? nativeDoc.querySelector.bind(nativeDoc) : null;
      const origByTag = typeof nativeDoc.getElementsByTagName === "function" ? nativeDoc.getElementsByTagName.bind(nativeDoc) : null;
      const origAdd = typeof nativeDoc.addEventListener === "function" ? nativeDoc.addEventListener.bind(nativeDoc) : null;
      const origRemove = typeof nativeDoc.removeEventListener === "function" ? nativeDoc.removeEventListener.bind(nativeDoc) : null;
      safeSetProperty(nativeDoc, "title", "GodotCSX Stage 0");
      safeSetProperty(nativeDoc, "getElementById", id => id === "canvas" ? canvas : (origGetById ? origGetById(id) : null));
      safeSetProperty(nativeDoc, "querySelector", selector => selector === "#canvas" ? canvas : (origQuery ? origQuery(selector) : null));
      safeSetProperty(nativeDoc, "getElementsByTagName", name => name === "canvas" ? [canvas] : (origByTag ? origByTag(name) : []));
      safeSetProperty(nativeDoc, "addEventListener", (name, callback, options) => {
        if (name === "visibilitychange") this.addListener(nativeDoc, name, callback);
        if (origAdd) { try { origAdd(name, callback, options); } catch {} }
      });
      safeSetProperty(nativeDoc, "removeEventListener", (name, callback, options) => {
        if (name === "visibilitychange") this.removeListener(nativeDoc, name, callback);
        if (origRemove) { try { origRemove(name, callback, options); } catch {} }
      });
      safeSetProperty(nativeDoc, "visibilityState", this.visibilityState);
      safeSetProperty(nativeDoc, "hidden", this.hidden);
    }
    const audioCapsBefore = {
      hasAudioContext: typeof platform.AudioContext === "function",
      hasWebkitAudioContext: typeof platform.webkitAudioContext === "function",
      hasAudioWorkletNode: typeof platform.AudioWorkletNode === "function",
      hasWxCreateInnerAudioContext: typeof api.createInnerAudioContext === "function",
      hasWxCreateWebAudioContext: typeof api.createWebAudioContext === "function",
      hasWxOnAudioInterruptionBegin: typeof api.onAudioInterruptionBegin === "function",
      hasWxOnAudioInterruptionEnd: typeof api.onAudioInterruptionEnd === "function",
      hasWxSetInnerAudioOption: typeof api.setInnerAudioOption === "function",
    };
    if (typeof platform.AudioWorkletNode !== "function") {
      if (platform.AudioContext) safeSetProperty(platform, "AudioContext", undefined);
      if (platform.webkitAudioContext) safeSetProperty(platform, "webkitAudioContext", undefined);
    }
    const audioCapsAfter = {
      hasAudioContext: typeof platform.AudioContext === "function",
      hasWebkitAudioContext: typeof platform.webkitAudioContext === "function",
      hasAudioWorkletNode: typeof platform.AudioWorkletNode === "function",
    };
    this.audioCapabilities = {
      schema: 1,
      beforeAdaptation: audioCapsBefore,
      afterAdaptation: audioCapsAfter,
      partialAudioContextHidden: Boolean((audioCapsBefore.hasAudioContext && !audioCapsAfter.hasAudioContext) || (audioCapsBefore.hasWebkitAudioContext && !audioCapsAfter.hasWebkitAudioContext)),
      godotExpectedDriver: (audioCapsAfter.hasAudioWorkletNode && (audioCapsAfter.hasAudioContext || audioCapsAfter.hasWebkitAudioContext)) ? "WebAudio" : "Dummy",
      godotMixerAvailableOnWeChat: false,
      hostAudioBackend: audioCapsBefore.hasWxCreateInnerAudioContext ? "wx.createInnerAudioContext" : "unavailable",
      hostAudioAssetPath: this.hostAudioSrc,
      userGestureRequired: true,
    };
    safeSetProperty(platform, "__godotcsxHostAudioCommand", (actionCode, sourceCode, triggerSeq) =>
      this.handleHostAudioCommand(actionCode, sourceCode, triggerSeq));
    safeSetProperty(platform, "__godotcsxHostSaveStorage", this.createHostSaveStorageBridge(api));
    safeSetProperty(platform, "__GodotCSXPlatformBridge", this.createPlatformSdkBridge(api));
    this._bindEagerHostKeyboard();
    this.log(`GODOTCSX_AUDIO_CAPABILITIES=${JSON.stringify(this.audioCapabilities)}`);
    if (!platform.performance) safeSetProperty(platform, "performance", { now: () => this.monotonicNowMs() });

    let MiniGameBlob = null;
    if (typeof platform.Blob !== "function") {
      MiniGameBlob = class MiniGameBlob {
        constructor(parts = [], options = {}) {
          this.parts = Array.isArray(parts) ? parts.slice() : [];
          this.type = options && options.type ? String(options.type) : "";
          this.size = this.parts.reduce((total, part) => {
            if (typeof part === "string") return total + part.length;
            if (part && typeof part.byteLength === "number") return total + part.byteLength;
            if (part && typeof part.length === "number") return total + part.length;
            return total;
          }, 0);
        }
      };
      safeSetProperty(platform, "Blob", MiniGameBlob);
    }
    if (!platform.URL) {
      safeSetProperty(platform, "URL", { createObjectURL: () => "", revokeObjectURL() {} });
    } else {
      const origCreateObjectURL = typeof platform.URL.createObjectURL === "function"
        ? platform.URL.createObjectURL.bind(platform.URL)
        : null;
      if (!origCreateObjectURL || MiniGameBlob) {
        safeSetProperty(platform.URL, "createObjectURL", value => {
          if (MiniGameBlob && value instanceof MiniGameBlob) return "";
          if (origCreateObjectURL) return origCreateObjectURL(value);
          return "";
        });
      }
      if (typeof platform.URL.revokeObjectURL !== "function") safeSetProperty(platform.URL, "revokeObjectURL", () => {});
    }

    const nativeCrypto = platform.crypto || platform.GameGlobal?.crypto || null;
    const nativeGetRandomValues = nativeCrypto && typeof nativeCrypto.getRandomValues === "function"
      ? nativeCrypto.getRandomValues.bind(nativeCrypto)
      : null;
    const userCryptoManager = typeof api.getUserCryptoManager === "function" ? api.getUserCryptoManager() : null;
    if (typeof api.getRandomValues === "function") {
      this.entropyMode = "wx.getRandomValues";
      this.platformGetRandomValues = api.getRandomValues.bind(api);
      const cryptoShim = { getRandomValues: destination => this.copyEntropy(destination) };
      if (!safeSetProperty(platform, "crypto", cryptoShim) && platform.crypto) {
        safeSetProperty(platform.crypto, "getRandomValues", destination => this.copyEntropy(destination));
      }
    } else if (userCryptoManager && typeof userCryptoManager.getRandomValues === "function") {
      this.entropyMode = "wx.getUserCryptoManager.getRandomValues";
      this.platformGetRandomValues = userCryptoManager.getRandomValues.bind(userCryptoManager);
      const cryptoShim = { getRandomValues: destination => this.copyEntropy(destination) };
      if (!safeSetProperty(platform, "crypto", cryptoShim) && platform.crypto) {
        safeSetProperty(platform.crypto, "getRandomValues", destination => this.copyEntropy(destination));
      }
    } else if (nativeGetRandomValues) {
      nativeGetRandomValues(new Uint8Array(16));
      this.entropyMode = "native.crypto.getRandomValues";
      this.nativeGetRandomValues = nativeGetRandomValues;
      if (!platform.crypto || typeof platform.crypto.getRandomValues !== "function") {
        safeSetProperty(platform, "crypto", { getRandomValues: destination => nativeGetRandomValues(destination) });
      }
    } else {
      this.entropyMode = "unavailable";
      throw new Error("No cryptographically secure random source (wx.getRandomValues, wx.getUserCryptoManager().getRandomValues, or native crypto.getRandomValues) is available.");
    }

    const navigatorShim = {
      userAgent: information.platform || "MiniGame",
      platform: information.platform || "",
      language: "zh-CN",
      languages: ["zh-CN"],
      hardwareConcurrency: 1,
      getGamepads: () => [],
    };
    if (!safeSetProperty(platform, "navigator", navigatorShim) && platform.navigator) {
      if (typeof platform.navigator.getGamepads !== "function") {
        safeSetProperty(platform.navigator, "getGamepads", () => []);
      }
    }
  }

  _channelSpecForEvent(name) {
    switch (name) {
      case "touchstart": return { channel: "touchstart", on: "onTouchStart", off: "offTouchStart" };
      case "touchmove": return { channel: "touchmove", on: "onTouchMove", off: "offTouchMove" };
      case "touchend": return { channel: "touchend", on: "onTouchEnd", off: "offTouchEnd" };
      case "touchcancel": return { channel: "touchcancel", on: "onTouchCancel", off: "offTouchCancel" };
      case "keydown": return { channel: "keydown", on: "onKeyDown", off: "offKeyDown" };
      case "keyup": return { channel: "keyup", on: "onKeyUp", off: "offKeyUp" };
      case "resize": return { channel: "resize", on: "onWindowResize", off: "offWindowResize" };
      case "blur": return { channel: "hide", on: "onHide", off: "offHide" };
      case "focus": return { channel: "show", on: "onShow", off: "offShow" };
      case "visibilitychange": return { channel: "visibility", pair: [
        { channel: "hide", on: "onHide", off: "offHide" },
        { channel: "show", on: "onShow", off: "offShow" },
      ] };
      default: return null;
    }
  }

  _bindWxChannel(spec) {
    if (this.wxChannelBindings.has(spec.channel)) {
      this.wxChannelBindings.get(spec.channel).refCount++;
      return;
    }
    const handler = event => {
      if (spec.channel === "touchstart" || spec.channel === "touchmove" || spec.channel === "touchend" || spec.channel === "touchcancel") {
        this.handleWxTouch(spec.channel, event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "keydown" || spec.channel === "keyup") {
        this.handleHostKeyEvent(spec.channel, event || {});
      } else if (spec.channel === "hide") {
        this.handleWxHide(event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "show") {
        this.handleWxShow(event || {}, (event && event.__godotcsxSource) || "wx-platform");
      } else if (spec.channel === "resize") {
        this.handleWxResize(event || {});
      }
    };
    this.wxChannelBindings.set(spec.channel, { spec, handler, refCount: 1 });
    if (typeof this.api[spec.on] === "function") {
      this.api[spec.on](handler);
    }
  }

  _bindEagerHostKeyboard() {
    if (!this.api) return;
    if (typeof this.api.onKeyDown === "function") {
      this._bindWxChannel({ channel: "keydown", on: "onKeyDown", off: "offKeyDown" });
    }
    if (typeof this.api.onKeyUp === "function") {
      this._bindWxChannel({ channel: "keyup", on: "onKeyUp", off: "offKeyUp" });
    }
  }

  handleHostKeyEvent(eventName, rawEvent = {}) {
    const rawKey = String(rawEvent.key ?? rawEvent.code ?? "");
    const rawCode = String(rawEvent.code ?? rawEvent.key ?? "");
    const keyMap = {
      Space: { key: " ", code: "Space", keyCode: 32 },
      " ": { key: " ", code: "Space", keyCode: 32 },
      Enter: { key: "Enter", code: "Enter", keyCode: 13 },
      ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
      ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
      ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
      ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      KeyW: { key: "w", code: "KeyW", keyCode: 87 },
      KeyA: { key: "a", code: "KeyA", keyCode: 65 },
      KeyS: { key: "s", code: "KeyS", keyCode: 83 },
      KeyD: { key: "d", code: "KeyD", keyCode: 68 },
    };
    const mapped = keyMap[rawCode] || keyMap[rawKey] || {
      key: rawKey || "Unidentified",
      code: rawCode || rawKey || "Unidentified",
      keyCode: Number(rawEvent.keyCode || 0),
    };
    if (eventName === "keydown") this.keyboardStats.keyDowns++;
    else this.keyboardStats.keyUps++;
    this.keyboardStats.lastKey = mapped.key;
    this.keyboardStats.lastCode = mapped.code;
    const dispatched = this._dispatchToListeners(eventName, target => ({
      type: eventName,
      key: mapped.key,
      code: mapped.code,
      keyCode: mapped.keyCode,
      which: mapped.keyCode,
      repeat: Boolean(rawEvent.repeat),
      altKey: Boolean(rawEvent.altKey),
      ctrlKey: Boolean(rawEvent.ctrlKey),
      shiftKey: Boolean(rawEvent.shiftKey),
      metaKey: Boolean(rawEvent.metaKey),
      location: 0,
      target: this.canvas,
      currentTarget: target,
      timeStamp: this.monotonicNowMs(),
      cancelable: true,
      preventDefault() {},
      stopPropagation() {},
    }));
    if ((eventName === "keydown" && this.keyboardStats.keyDowns === 1) || (eventName === "keyup" && this.keyboardStats.keyUps === 1)) {
      this.log(`GODOTCSX_HOST_KEY_BRIDGE=PASS platform=${this.platformId} type=${eventName} code=${mapped.code} listeners=${dispatched}`);
    }
    return dispatched;
  }

  createPlatformSdkBridge(api) {
    const host = this;
    const platformId = this.platformId || "wechat";
    const quickGameIds = new Set(["oppo", "vivo", "xiaomi", "huawei", "honor"]);
    const family = quickGameIds.has(platformId) ? "quickgame-rpk" : "minigame";

    const readSysInfo = () => {
      try {
        if (api && typeof api.getSystemInfoSync === "function") return api.getSystemInfoSync() || {};
      } catch {}
      try {
        if (api && typeof api.getWindowInfo === "function") return api.getWindowInfo() || {};
      } catch {}
      return {};
    };

    const settleTask = (taskId, obj) => {
      host._platformBridgeTasks.set(taskId, JSON.stringify(obj));
    };

    return {
      getPlatformInfoJson() {
        const sys = readSysInfo();
        const winW = toFiniteNumber(sys.windowWidth ?? sys.screenWidth, host.windowMetrics.width);
        const winH = toFiniteNumber(sys.windowHeight ?? sys.screenHeight, host.windowMetrics.height);
        const dpr = toFiniteNumber(sys.pixelRatio, host.windowMetrics.pixelRatio);
        let appId = "";
        try {
          if (api && typeof api.getAccountInfoSync === "function") {
            appId = String(api.getAccountInfoSync()?.miniProgram?.appId || "");
          }
        } catch {}
        return JSON.stringify({
          platformId,
          family,
          isMock: false,
          appId: appId || String(host.platform.__GODOTCSX_APP_ID__ || ""),
          hostVersion: String(sys.SDKVersion || sys.version || sys.platformVersionName || "1.0.0"),
          screenWidth: Math.round(winW),
          screenHeight: Math.round(winH),
          pixelRatio: dpr,
        });
      },
      getSafeAreaJson() {
        const sys = readSysInfo();
        const winW = toFiniteNumber(sys.windowWidth ?? sys.screenWidth, host.windowMetrics.width);
        const winH = toFiniteNumber(sys.windowHeight ?? sys.screenHeight, host.windowMetrics.height);
        const sa = sys.safeArea || null;
        if (sa && typeof sa === "object") {
          const left = Math.max(0, toFiniteNumber(sa.left, 0));
          const top = Math.max(0, toFiniteNumber(sa.top, 0));
          const right = Math.max(0, winW - toFiniteNumber(sa.right, winW));
          const bottom = Math.max(0, winH - toFiniteNumber(sa.bottom, winH));
          return JSON.stringify({ left, top, right, bottom });
        }
        return JSON.stringify({ left: 0, top: 0, right: 0, bottom: 0 });
      },
      vibrateShort(style) {
        const typeStr = String(style || "medium").toLowerCase();
        if (api && typeof api.vibrateShort === "function") {
          try {
            api.vibrateShort({ type: typeStr });
            return true;
          } catch {}
        }
        return false;
      },
      getKeyStatsJson() {
        return JSON.stringify(host.keyboardStats);
      },
      beginTask(action, payloadJson) {
        const taskId = `ptask_${host._platformBridgeNextId++}`;
        let payload = {};
        try {
          payload = payloadJson ? JSON.parse(String(payloadJson)) : {};
        } catch {}
        const t0 = host.monotonicNowMs();

        if (action === "login") {
          if (api && typeof api.login === "function") {
            try {
              api.login({
                force: Boolean(payload.force),
                success(res) {
                  settleTask(taskId, {
                    success: true,
                    platformId,
                    code: String((res && (res.code || res.authCode || res.token)) || `${platformId}-code`),
                    anonymousCode: String((res && res.anonymousCode) || ""),
                    mockUserId: "",
                    error: "",
                  });
                },
                fail(err) {
                  settleTask(taskId, {
                    success: false,
                    platformId,
                    code: "",
                    anonymousCode: "",
                    mockUserId: "",
                    error: String((err && (err.errMsg || err.message)) || "login_failed"),
                  });
                },
              });
              return taskId;
            } catch (err) {
              settleTask(taskId, { success: false, platformId, code: "", anonymousCode: "", mockUserId: "", error: String(err?.message || err) });
              return taskId;
            }
          }
          settleTask(taskId, { success: false, platformId, code: "", anonymousCode: "", mockUserId: "", error: "host_login_unavailable" });
          return taskId;
        }

        if (action === "rewardedAd") {
          const adUnitId = String(payload.adUnitId || "");
          if (api && typeof api.createRewardedVideoAd === "function") {
            try {
              const ad = api.createRewardedVideoAd({ adUnitId, simulateAbort: Boolean(payload.simulateAbort) });
              let settled = false;
              const finish = obj => {
                if (settled) return;
                settled = true;
                settleTask(taskId, {
                  adUnitId,
                  elapsedMs: roundMs(Math.max(0, host.monotonicNowMs() - t0)) || 0,
                  ...obj,
                });
              };
              if (ad && typeof ad.onClose === "function") {
                ad.onClose(res => {
                  const ended = res === undefined || res === null ? true : Boolean(res.isEnded);
                  finish({ success: true, rewardGranted: ended, error: "" });
                });
              }
              if (ad && typeof ad.onError === "function") {
                ad.onError(err => {
                  finish({ success: false, rewardGranted: false, error: String((err && (err.errMsg || err.message)) || "ad_error") });
                });
              }
              const showRes = ad && typeof ad.show === "function" ? ad.show() : null;
              if (showRes && typeof showRes.catch === "function") {
                showRes.catch(err => finish({ success: false, rewardGranted: false, error: String((err && (err.errMsg || err.message)) || "ad_show_failed") }));
              }
              return taskId;
            } catch (err) {
              settleTask(taskId, { success: false, rewardGranted: false, adUnitId, elapsedMs: 0, error: String(err?.message || err) });
              return taskId;
            }
          }
          settleTask(taskId, { success: false, rewardGranted: false, adUnitId, elapsedMs: 0, error: "host_rewarded_ad_unavailable" });
          return taskId;
        }

        if (action === "payment") {
          const orderId = String(payload.orderId || "");
          const productId = String(payload.productId || "");
          const amountCents = Math.trunc(toFiniteNumber(payload.amountCents, 0));
          const payFn = api && (api.requestGamePayment || api.requestMidasPayment || api.pay || api.requestPayment);
          if (typeof payFn === "function") {
            try {
              payFn.call(api, {
                orderId,
                productId,
                buyQuantity: Math.max(1, Math.round(amountCents / 100)),
                amountCents,
                currency: String(payload.currency || "CNY"),
                success(res) {
                  settleTask(taskId, {
                    success: true,
                    orderId,
                    productId,
                    amountCents,
                    transactionId: String((res && (res.transactionId || res.orderNo || res.tradeNo)) || `${platformId}-tx-${orderId}`),
                    error: "",
                  });
                },
                fail(err) {
                  settleTask(taskId, {
                    success: false,
                    orderId,
                    productId,
                    amountCents,
                    transactionId: "",
                    error: String((err && (err.errMsg || err.message)) || "payment_failed"),
                  });
                },
              });
              return taskId;
            } catch (err) {
              settleTask(taskId, { success: false, orderId, productId, amountCents, transactionId: "", error: String(err?.message || err) });
              return taskId;
            }
          }
          settleTask(taskId, { success: false, orderId, productId, amountCents, transactionId: "", error: "host_payment_unavailable" });
          return taskId;
        }

        if (action === "share") {
          const title = String(payload.title || "");
          const query = String(payload.query || "");
          const imageUrl = String(payload.imageUrl || "");
          if (api && typeof api.shareAppMessage === "function") {
            try {
              let settled = false;
              const done = (ok, errMsg = "") => {
                if (settled) return;
                settled = true;
                settleTask(taskId, { success: ok, title, query, error: errMsg });
              };
              api.shareAppMessage({
                title,
                query,
                imageUrl,
                success() { done(true); },
                fail(err) { done(false, String((err && (err.errMsg || err.message)) || "share_failed")); },
              });
              // WeChat wx.shareAppMessage does not always invoke success callback synchronously
              setTimeout(() => done(true), 20);
              return taskId;
            } catch (err) {
              settleTask(taskId, { success: false, title, query, error: String(err?.message || err) });
              return taskId;
            }
          }
          settleTask(taskId, { success: false, title, query, error: "host_share_unavailable" });
          return taskId;
        }

        if (action === "leaderboard") {
          const boardId = String(payload.boardId || "default");
          const score = Math.trunc(toFiniteNumber(payload.score, 0));
          const extraJson = String(payload.extraJson || "");
          const kv = [{ key: boardId, value: JSON.stringify({ score, extra: extraJson }) }];
          const reportFn = api && (api.setUserCloudStorage || api.setImRankData);
          if (typeof reportFn === "function") {
            try {
              reportFn.call(api, {
                KVDataList: kv,
                dataType: 0,
                value: String(score),
                zoneId: boardId,
                success() { settleTask(taskId, { success: true }); },
                fail() { settleTask(taskId, { success: false }); },
              });
              return taskId;
            } catch {
              settleTask(taskId, { success: false });
              return taskId;
            }
          }
          settleTask(taskId, { success: false });
          return taskId;
        }

        settleTask(taskId, { success: false, error: `unknown_action:${action}` });
        return taskId;
      },
      pollTask(taskId) {
        const key = String(taskId || "");
        if (!host._platformBridgeTasks.has(key)) return "";
        const val = host._platformBridgeTasks.get(key);
        host._platformBridgeTasks.delete(key);
        return val;
      },
    };
  }

  _unbindWxChannel(spec) {
    const binding = this.wxChannelBindings.get(spec.channel);
    if (!binding) return;
    binding.refCount--;
    if (binding.refCount <= 0) {
      this.wxChannelBindings.delete(spec.channel);
      if (typeof this.api[spec.off] === "function") {
        this.api[spec.off](binding.handler);
      }
    }
  }

  addListener(target, name, callback) {
    if (typeof callback !== "function") return;
    let handlers = this.listeners.get(target);
    if (!handlers) { handlers = new Map(); this.listeners.set(target, handlers); }
    let callbacks = handlers.get(name);
    if (!callbacks) { callbacks = new Set(); handlers.set(name, callbacks); }
    if (callbacks.has(callback)) return;
    callbacks.add(callback);

    let bucket = this.channelListeners.get(name);
    if (!bucket) { bucket = []; this.channelListeners.set(name, bucket); }
    bucket.push({ target, callback });

    const spec = this._channelSpecForEvent(name);
    if (spec) {
      if (spec.pair) {
        for (const sub of spec.pair) this._bindWxChannel(sub);
      } else {
        this._bindWxChannel(spec);
      }
    }
  }

  removeListener(target, name, callback) {
    const callbacks = this.listeners.get(target)?.get(name);
    if (!callbacks || !callbacks.has(callback)) return;
    callbacks.delete(callback);

    const bucket = this.channelListeners.get(name);
    if (bucket) {
      const idx = bucket.findIndex(entry => entry.target === target && entry.callback === callback);
      if (idx >= 0) bucket.splice(idx, 1);
    }

    const spec = this._channelSpecForEvent(name);
    if (spec) {
      if (spec.pair) {
        for (const sub of spec.pair) this._unbindWxChannel(sub);
      } else {
        this._unbindWxChannel(spec);
      }
    }
  }

  _dispatchToListeners(name, eventFactory, targetFilter = null) {
    const bucket = this.channelListeners.get(name);
    if (!bucket || !bucket.length) return 0;
    let dispatched = 0;
    for (const entry of bucket.slice()) {
      if (targetFilter && !targetFilter(entry.target)) continue;
      entry.callback(eventFactory(entry.target));
      dispatched++;
    }
    return dispatched;
  }

  handleWxResize(payload) {
    const size = (payload && typeof payload === "object" && payload.size) ? payload.size : (payload || {});
    const width = toFiniteNumber(size.windowWidth ?? size.width, this.windowMetrics.width);
    const height = toFiniteNumber(size.windowHeight ?? size.height, this.windowMetrics.height);
    if (width > 0 && height > 0) {
      this.windowMetrics.width = width;
      this.windowMetrics.height = height;
      safeSetProperty(this.platform, "innerWidth", width);
      safeSetProperty(this.platform, "innerHeight", height);
      if (this.canvas) {
        safeSetProperty(this.canvas, "width", Math.floor(width * this.windowMetrics.pixelRatio));
        safeSetProperty(this.canvas, "height", Math.floor(height * this.windowMetrics.pixelRatio));
      }
    }
    this._dispatchToListeners("resize", target => ({
      type: "resize",
      target: this.canvas,
      currentTarget: target,
      windowWidth: this.windowMetrics.width,
      windowHeight: this.windowMetrics.height,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    }));
  }

  handleWxTouch(eventName, rawEvent = {}, source = "wx-platform") {
    const phase = eventName === "touchstart" ? "start"
      : eventName === "touchmove" ? "move"
        : eventName === "touchend" ? "end"
          : "cancel";
    const reason = (rawEvent && typeof rawEvent.reason === "string" && rawEvent.reason) || "platform";
    const rect = this.canvas && typeof this.canvas.getBoundingClientRect === "function"
      ? this.canvas.getBoundingClientRect()
      : { x: 0, y: 0, width: this.windowMetrics.width, height: this.windowMetrics.height };
    const dprX = rect.width > 0 && this.canvas ? (this.canvas.width / rect.width) : this.windowMetrics.pixelRatio;
    const dprY = rect.height > 0 && this.canvas ? (this.canvas.height / rect.height) : this.windowMetrics.pixelRatio;

    let rawList = Array.isArray(rawEvent?.changedTouches) && rawEvent.changedTouches.length > 0
      ? rawEvent.changedTouches
      : (Array.isArray(rawEvent?.touches) ? rawEvent.touches : []);
    if (phase === "cancel" && rawList.length === 0 && this.activeTouches.size > 0) {
      rawList = [...this.activeTouches.values()];
    }
    if (!rawList.length) return false;

    const accepted = [];
    for (let i = 0; i < rawList.length; i++) {
      const t = rawList[i] || {};
      const identifier = Math.trunc(toFiniteNumber(t.identifier ?? t.id, i));
      const clientX = toFiniteNumber(t.clientX ?? t.x, 0);
      const clientY = toFiniteNumber(t.clientY ?? t.y, 0);
      const canvasX = roundMs((clientX - toFiniteNumber(rect.x, 0)) * dprX);
      const canvasY = roundMs((clientY - toFiniteNumber(rect.y, 0)) * dprY);
      const normalized = {
        identifier,
        clientX,
        clientY,
        pageX: toFiniteNumber(t.pageX, clientX),
        pageY: toFiniteNumber(t.pageY, clientY),
        screenX: toFiniteNumber(t.screenX, clientX),
        screenY: toFiniteNumber(t.screenY, clientY),
        x: clientX,
        y: clientY,
        canvasX,
        canvasY,
      };

      if (phase === "start") {
        if (this.activeTouches.has(identifier)) {
          this.touchStats.duplicateStartsIgnored++;
          continue;
        }
        this.activeTouches.set(identifier, normalized);
        if (this.primaryTouchId === null) this.primaryTouchId = identifier;
        this.touchStats.starts++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      } else if (phase === "move") {
        if (!this.activeTouches.has(identifier)) {
          this.touchStats.strayMovesIgnored++;
          continue;
        }
        this.activeTouches.set(identifier, normalized);
        this.touchStats.moves++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      } else {
        if (!this.activeTouches.has(identifier)) {
          this.touchStats.staleEndsIgnored++;
          continue;
        }
        this.activeTouches.delete(identifier);
        if (this.primaryTouchId === identifier) {
          const nextPrimary = this.activeTouches.keys().next();
          this.primaryTouchId = nextPrimary.done ? null : nextPrimary.value;
        }
        if (phase === "cancel") this.touchStats.cancels++;
        else this.touchStats.ends++;
        normalized.stepActive = this.activeTouches.size;
        normalized.stepPrimary = this.primaryTouchId === null ? -1 : this.primaryTouchId;
        accepted.push(normalized);
      }
    }

    if (!accepted.length) return false;
    if (phase === "start") {
      this.userGestureUnlocked = true;
    }

    if (this.primaryTouchId !== null && !this.activeTouches.has(this.primaryTouchId)) {
      const nextPrimary = this.activeTouches.keys().next();
      this.primaryTouchId = nextPrimary.done ? null : nextPrimary.value;
    }

    this.touchBatchSeq++;
    const batchId = this.touchBatchSeq;
    const batchSize = accepted.length;
    const activeSnapshot = [...this.activeTouches.values()];
    for (let idx = 0; idx < accepted.length; idx++) {
      const touch = accepted[idx];
      this.touchSeq++;
      touch.seq = this.touchSeq;
      this.log(
        `GODOTCSX_HOST_TOUCH seq=${this.touchSeq} phase=${phase} source=${source} id=${touch.identifier} css=${roundMs(touch.clientX)},${roundMs(touch.clientY)} canvas=${touch.canvasX},${touch.canvasY} dpr=${roundMs(dprX)}x${roundMs(dprY)} active=${touch.stepActive} primary=${touch.stepPrimary} batch=${batchId}:${idx + 1}/${batchSize} reason=${reason}`
      );
    }

    const dispatch = () => this._dispatchToListeners(eventName, target => ({
      type: eventName,
      target: this.canvas,
      currentTarget: target,
      changedTouches: accepted.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
        pageX: t.pageX,
        pageY: t.pageY,
        screenX: t.screenX,
        screenY: t.screenY,
      })),
      touches: activeSnapshot.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
      })),
      targetTouches: activeSnapshot.map(t => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
      })),
      timeStamp: this.monotonicNowMs(),
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    }));

    if (phase === "cancel") {
      const reasonCode = reason === "wx.onHide" ? 2 : 1;
      const queued = accepted.map(t => ({ id: t.identifier, seq: t.seq, reasonCode }));
      const prevQueue = Array.isArray(this.platform.__godotcsxPendingTouchCancels)
        ? this.platform.__godotcsxPendingTouchCancels
        : [];
      this.platform.__godotcsxPendingTouchCancels = prevQueue.concat(queued);
      try {
        dispatch();
      } finally {
        const queuedSeqs = new Set(queued.map(item => item.seq));
        if (Array.isArray(this.platform.__godotcsxPendingTouchCancels)) {
          this.platform.__godotcsxPendingTouchCancels = this.platform.__godotcsxPendingTouchCancels.filter(item => !queuedSeqs.has(item.seq));
        }
      }
    } else {
      dispatch();
    }
    return true;
  }

  handleWxHide(rawEvent = {}, source = "wx-platform") {
    const activeBefore = this.activeTouches.size;
    if (activeBefore > 0) {
      this.touchStats.hideCancelCleanups += activeBefore;
      this.handleWxTouch("touchcancel", {
        changedTouches: [...this.activeTouches.values()],
        reason: "wx.onHide",
      }, source);
    }
    this.visibilityState = "hidden";
    this.hidden = true;
    if (this.platform.document && this.platform.document !== this.shimDocument) {
      safeSetProperty(this.platform.document, "visibilityState", "hidden");
      safeSetProperty(this.platform.document, "hidden", true);
    }
    this.lifecycleSeq++;
    this.lifecycleStats.hideCount++;
    const cycle = this.lifecycleStats.hideCount;
    this.log(
      `GODOTCSX_HOST_LIFECYCLE seq=${this.lifecycleSeq} phase=hide cycle=${cycle} source=${source} visibility=hidden hidden=true canceled_touches=${activeBefore} active_after=${this.activeTouches.size}`
    );

    const makeEvt = (type, target) => ({
      type,
      target,
      currentTarget: target,
      visibilityState: "hidden",
      hidden: true,
      detail: rawEvent,
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    });
    this._dispatchToListeners("visibilitychange", target => makeEvt("visibilitychange", target));
    this._dispatchToListeners("blur", target => makeEvt("blur", target), target => target === this.canvas);
    this._dispatchToListeners("blur", target => makeEvt("blur", target), target => target !== this.canvas);
    this._suspendHostAudio("hide", source);
  }

  handleWxShow(rawEvent = {}, source = "wx-platform") {
    this.visibilityState = "visible";
    this.hidden = false;
    if (this.platform.document && this.platform.document !== this.shimDocument) {
      safeSetProperty(this.platform.document, "visibilityState", "visible");
      safeSetProperty(this.platform.document, "hidden", false);
    }
    this.lifecycleSeq++;
    this.lifecycleStats.showCount++;
    const cycle = this.lifecycleStats.showCount;
    this.log(
      `GODOTCSX_HOST_LIFECYCLE seq=${this.lifecycleSeq} phase=show cycle=${cycle} source=${source} visibility=visible hidden=false active_touches=${this.activeTouches.size}`
    );

    const makeEvt = (type, target) => ({
      type,
      target,
      currentTarget: target,
      visibilityState: "visible",
      hidden: false,
      detail: rawEvent,
      godotcsxSource: source,
      cancelable: false,
      preventDefault() {},
      stopPropagation() {},
    });
    this._dispatchToListeners("visibilitychange", target => makeEvt("visibilitychange", target));
    this._dispatchToListeners("focus", target => makeEvt("focus", target), target => target !== this.canvas);
    this._dispatchToListeners("focus", target => makeEvt("focus", target), target => target === this.canvas);
    this._resumeHostAudio("show", source);
  }

  _activeHostAudioCount() {
    return (this.hostAudioCtx ? 1 : 0) + this.hostAudioUnreleasedCount;
  }

  _isAudioBlocked() {
    return Boolean(this.hidden || this.hostAudioInterrupted);
  }

  _suspendedStateName() {
    if (this.hidden && this.hostAudioInterrupted) return "paused_by_hide_and_interruption";
    if (this.hidden) return "paused_by_hide";
    if (this.hostAudioInterrupted) return "paused_by_interruption";
    return "paused";
  }

  _invalidatePendingFirstTrigger(newStatus, reason) {
    if (this.hostAudioFirstTrigger && this.hostAudioFirstTrigger.status === "pending") {
      this.hostAudioFirstTrigger.status = newStatus;
      this.hostAudioFirstTrigger.ambiguityReason = reason;
    }
  }

  _safeCallCtxMethod(ctx, methodName) {
    if (!ctx || typeof ctx[methodName] !== "function") {
      return { ok: false, reason: `missing_${methodName}_api` };
    }
    try {
      const ret = ctx[methodName]();
      return { ok: true, ret };
    } catch (err) {
      return { ok: false, reason: `${methodName}_failed`, error: String(err?.message || err) };
    }
  }

  _logHostAudio(action, source, status, reason = "none", extra = {}) {
    this.hostAudioSeq++;
    const parts = [
      `GODOTCSX_HOST_AUDIO`,
      `seq=${this.hostAudioSeq}`,
      `action=${action}`,
      `source=${source || "host-api"}`,
      `status=${status}`,
      `reason=${reason || "none"}`,
      `state=${this.hostAudioState}`,
      `active_instances=${this._activeHostAudioCount()}`,
      `overlap_prevented=${Boolean(extra.overlapPrevented)}`,
    ];
    if (extra.wasPlaying !== undefined) parts.push(`was_playing=${Boolean(extra.wasPlaying)}`);
    if (extra.resumed !== undefined) parts.push(`resumed=${Boolean(extra.resumed)}`);
    if (extra.triggerSeq !== undefined && extra.triggerSeq !== null) parts.push(`trigger_seq=${extra.triggerSeq}`);
    if (extra.opId !== undefined && extra.opId !== null) parts.push(`op_id=${extra.opId}`);
    if (extra.ctxGen !== undefined && extra.ctxGen !== null) parts.push(`ctx_gen=${extra.ctxGen}`);
    if (extra.currentGen !== undefined && extra.currentGen !== null) parts.push(`current_gen=${extra.currentGen}`);
    if (extra.cb) parts.push(`cb=${extra.cb}`);
    if (extra.latencyMs !== undefined && extra.latencyMs !== null) parts.push(`latency_ms=${extra.latencyMs}`);
    if (extra.firstTriggerStatus !== undefined && extra.firstTriggerStatus !== null) parts.push(`first_trigger_status=${extra.firstTriggerStatus}`);
    if (extra.firstTriggerApiLatencyMs !== undefined && extra.firstTriggerApiLatencyMs !== null) parts.push(`first_trigger_api_latency_ms=${extra.firstTriggerApiLatencyMs}`);
    if (extra.retriggerApiLatencyMs !== undefined && extra.retriggerApiLatencyMs !== null) parts.push(`retrigger_api_latency_ms=${extra.retriggerApiLatencyMs}`);
    if (extra.currentTime !== undefined && extra.currentTime !== null) parts.push(`current_time=${extra.currentTime}`);
    if (extra.duration !== undefined && extra.duration !== null) parts.push(`duration=${extra.duration}`);
    if (extra.src) parts.push(`src=${extra.src}`);
    if (extra.errCode !== undefined && extra.errCode !== null) parts.push(`err_code=${extra.errCode}`);
    parts.push("audible_verified=false");
    this.log(parts.join(" "));
  }

  _bindHostAudioInterruption() {
    if (this.hostAudioInterruptionHandlers) return;
    const onBegin = event => this.handleWxAudioInterruptionBegin(event || {}, (event && event.__godotcsxSource) || "wx-platform");
    const onEnd = event => this.handleWxAudioInterruptionEnd(event || {}, (event && event.__godotcsxSource) || "wx-platform");
    this.hostAudioInterruptionHandlers = { onBegin, onEnd };
    if (typeof this.api.onAudioInterruptionBegin === "function") {
      try { this.api.onAudioInterruptionBegin(onBegin); } catch {}
    }
    if (typeof this.api.onAudioInterruptionEnd === "function") {
      try { this.api.onAudioInterruptionEnd(onEnd); } catch {}
    }
  }

  _unbindHostAudioInterruption() {
    if (!this.hostAudioInterruptionHandlers) return;
    const { onBegin, onEnd } = this.hostAudioInterruptionHandlers;
    this.hostAudioInterruptionHandlers = null;
    if (typeof this.api.offAudioInterruptionBegin === "function") {
      try { this.api.offAudioInterruptionBegin(onBegin); } catch {}
    }
    if (typeof this.api.offAudioInterruptionEnd === "function") {
      try { this.api.offAudioInterruptionEnd(onEnd); } catch {}
    }
  }

  _checkAudioFileExists(src) {
    if (!src || typeof src !== "string") {
      return { ok: false, reason: "missing_audio_file" };
    }
    try {
      const fsMgr = typeof this.api.getFileSystemManager === "function" ? this.api.getFileSystemManager() : null;
      if (fsMgr && typeof fsMgr.accessSync === "function") {
        fsMgr.accessSync(src);
      }
      return { ok: true };
    } catch (err) {
      const msg = String(err?.errMsg || err?.message || err || "");
      if (/no such file|ENOENT|not found|not exist/i.test(msg)) {
        return { ok: false, reason: "missing_audio_file" };
      }
      return { ok: true };
    }
  }

  _attachHostAudioListeners(ctx, src, source = "host-api", reason = "none") {
    this.hostAudioGen++;
    const gen = this.hostAudioGen;

    try { ctx.autoplay = false; } catch {}
    try { ctx.loop = false; } catch {}
    try { if ("obeyMuteSwitch" in ctx) ctx.obeyMuteSwitch = false; } catch {}
    try { ctx.src = src; } catch {}

    const guardLate = cbName => {
      if (gen !== this.hostAudioGen || this.hostAudioCtx !== ctx) {
        this.hostAudioStats.lateCallbacksIgnored++;
        this._logHostAudio("late_callback_ignored", "callback", "ignored", "destroyed_context", {
          cb: cbName,
          ctxGen: gen,
          currentGen: this.hostAudioGen,
        });
        return true;
      }
      return false;
    };

    const listeners = {
      onCanplay: () => {
        if (guardLate("onCanplay")) return;
        this.hostAudioStats.canplayCallbacks++;
        this._logHostAudio("cb_canplay", "callback", "ready", "none", { ctxGen: gen, opId: this.hostAudioActiveOpId, src });
      },
      onPlay: () => {
        if (guardLate("onPlay")) return;
        if (
          !this.hostAudioDesiredPlaying
          || this._isAudioBlocked()
          || this.hostAudioState === "stopped"
          || this.hostAudioState === "paused"
          || this.hostAudioState.startsWith("paused_by_")
          || this.hostAudioState === "ended"
          || this.hostAudioState === "error"
        ) {
          this.hostAudioStats.staleCallbacksIgnored++;
          this._logHostAudio("stale_callback_ignored", "callback", "ignored", "stale_play_callback", {
            cb: "onPlay",
            ctxGen: gen,
            opId: this.hostAudioActiveOpId,
          });
          return;
        }
        this.hostAudioStats.playCallbacks++;
        const now = this.monotonicNowMs();
        let latencyMs = null;
        let retriggerApiLatencyMs = null;
        if (this.hostAudioPendingPlayAtMs !== null && this.hostAudioPendingPlayOpId === this.hostAudioPlayingOpId) {
          latencyMs = roundMs(Math.max(0, now - this.hostAudioPendingPlayAtMs));
          if (
            this.hostAudioFirstTrigger.status === "pending"
            && this.hostAudioFirstTrigger.ctxGen === gen
            && this.hostAudioFirstTrigger.opId === this.hostAudioPlayingOpId
          ) {
            this.hostAudioFirstTrigger.status = "measured";
            this.hostAudioFirstTrigger.callbackAtMs = now;
            this.hostAudioFirstTrigger.latencyMs = latencyMs;
            this.hostAudioFirstTriggerLatencyMs = latencyMs;
          } else if (this.hostAudioPendingPlayIsRetrigger) {
            retriggerApiLatencyMs = latencyMs;
            this.hostAudioLastRetriggerLatencyMs = latencyMs;
          }
          this.hostAudioPendingPlayAtMs = null;
          this.hostAudioPendingPlayOpId = null;
          this.hostAudioPendingPlayIsRetrigger = false;
        }
        this.hostAudioState = "playing";
        this._logHostAudio("cb_play", "callback", "playing", "none", {
          ctxGen: gen,
          opId: this.hostAudioPlayingOpId ?? this.hostAudioActiveOpId,
          latencyMs,
          firstTriggerStatus: this.hostAudioFirstTrigger.status,
          firstTriggerApiLatencyMs: this.hostAudioFirstTrigger.status === "measured" ? this.hostAudioFirstTrigger.latencyMs : null,
          retriggerApiLatencyMs,
          src,
        });
      },
      onTimeUpdate: () => {
        if (guardLate("onTimeUpdate")) return;
        if (!this.hostAudioDesiredPlaying || this._isAudioBlocked() || this.hostAudioState !== "playing") {
          this.hostAudioStats.staleCallbacksIgnored++;
          this._logHostAudio("stale_callback_ignored", "callback", "ignored", "stale_timeupdate_callback", {
            cb: "onTimeUpdate",
            ctxGen: gen,
            opId: this.hostAudioActiveOpId,
          });
          return;
        }
        this.hostAudioStats.timeUpdateCallbacks++;
        const now = this.monotonicNowMs();
        if (now - this.hostAudioLastTimeUpdateLogMs >= 120 || this.hostAudioStats.timeUpdateCallbacks === 1) {
          this.hostAudioLastTimeUpdateLogMs = now;
          this._logHostAudio("cb_timeupdate", "callback", "progress", "none", {
            ctxGen: gen,
            opId: this.hostAudioPlayingOpId ?? this.hostAudioActiveOpId,
            currentTime: roundMs(toFiniteNumber(ctx.currentTime, 0)),
            duration: roundMs(toFiniteNumber(ctx.duration, 0)),
          });
        }
      },
      onPause: () => {
        if (guardLate("onPause")) return;
        if (this.hostAudioDesiredPlaying && !this._isAudioBlocked() && this.hostAudioState === "playing") {
          this.hostAudioStats.staleCallbacksIgnored++;
          this._logHostAudio("stale_callback_ignored", "callback", "ignored", "stale_pause_callback", {
            cb: "onPause",
            ctxGen: gen,
            opId: this.hostAudioActiveOpId,
          });
          return;
        }
        this.hostAudioStats.pauseCallbacks++;
        if (!this.hostAudioState.startsWith("paused_by_") && this.hostAudioState !== "stopped" && this.hostAudioState !== "error") {
          this.hostAudioState = "paused";
        }
        this._logHostAudio("cb_pause", "callback", "paused", "none", { ctxGen: gen, opId: this.hostAudioActiveOpId });
      },
      onStop: () => {
        if (guardLate("onStop")) return;
        this.hostAudioStats.stopCallbacks++;
        if (this.hostAudioState !== "playing" && this.hostAudioState !== "error") {
          this.hostAudioState = "stopped";
        }
        this._logHostAudio("cb_stop", "callback", "stopped", "none", { ctxGen: gen, opId: this.hostAudioActiveOpId });
      },
      onEnded: () => {
        if (guardLate("onEnded")) return;
        if (!this.hostAudioDesiredPlaying && (this.hostAudioState === "stopped" || this.hostAudioState === "paused")) {
          this.hostAudioStats.staleCallbacksIgnored++;
          this._logHostAudio("stale_callback_ignored", "callback", "ignored", "stale_ended_callback", {
            cb: "onEnded",
            ctxGen: gen,
            opId: this.hostAudioActiveOpId,
          });
          return;
        }
        this.hostAudioStats.endedCallbacks++;
        this.hostAudioDesiredPlaying = false;
        this.hostAudioCtxPausedForSuspend = false;
        this.hostAudioPlayingOpId = null;
        this.hostAudioPendingPlayOpId = null;
        this.hostAudioState = "ended";
        this._logHostAudio("cb_ended", "callback", "ended", "none", { ctxGen: gen, opId: this.hostAudioActiveOpId });
      },
      onError: err => {
        if (guardLate("onError")) return;
        this.hostAudioStats.errorCallbacks++;
        this.hostAudioDesiredPlaying = false;
        this.hostAudioCtxPausedForSuspend = false;
        this.hostAudioPlayingOpId = null;
        this.hostAudioPendingPlayOpId = null;
        this.hostAudioState = "error";
        if (this.hostAudioFirstTrigger.status === "pending" && this.hostAudioFirstTrigger.ctxGen === gen) {
          this._invalidatePendingFirstTrigger("failed", "inner_audio_error_before_first_onplay");
        }
        const errCode = err && err.errCode !== undefined ? err.errCode : "unknown";
        this._logHostAudio("cb_error", "callback", "failed", "inner_audio_error", { ctxGen: gen, opId: this.hostAudioActiveOpId, errCode, src });
      },
    };
    this.hostAudioListeners = listeners;
    for (const [hookName, fn] of Object.entries(listeners)) {
      if (typeof ctx[hookName] === "function") {
        try { ctx[hookName](fn); } catch {}
      }
    }
    this._bindHostAudioInterruption();
    this.hostAudioState = "loaded";
    this._logHostAudio("load", source, "loaded", reason, { ctxGen: gen, src });
  }

  loadHostAudio(source = "host-api", overrideSrc = null) {
    if (overrideSrc !== null && overrideSrc !== undefined) {
      this.hostAudioSrc = String(overrideSrc);
    }
    const src = this.hostAudioSrc;
    if (typeof this.api.createInnerAudioContext !== "function") {
      this.hostAudioState = "unavailable";
      this._logHostAudio("load", source, "unavailable", "missing_api", { src });
      return { ok: false, code: -1, reason: "missing_api" };
    }
    const fileCheck = this._checkAudioFileExists(src);
    if (!fileCheck.ok) {
      this.hostAudioStats.failedLoads++;
      this.hostAudioState = "error";
      this._logHostAudio("load", source, "failed", fileCheck.reason, { src });
      return { ok: false, code: -3, reason: fileCheck.reason };
    }
    if (this.hostAudioCtx) {
      if (!this.hostAudioListeners) {
        // Reuse the still-live instance retained after a failed destroy() instead of leaking unbounded contexts (R10).
        this._attachHostAudioListeners(this.hostAudioCtx, src, source, "reused_after_destroy_failed");
      } else if (this.hostAudioCtx.src !== src) {
        try { this.hostAudioCtx.src = src; } catch {}
      }
      return { ok: true, code: 0, reused: true };
    }
    let ctx;
    try {
      ctx = this.api.createInnerAudioContext();
    } catch {
      this.hostAudioStats.failedLoads++;
      this.hostAudioState = "error";
      this._logHostAudio("load", source, "failed", "create_context_failed", { src });
      return { ok: false, code: -5, reason: "create_context_failed" };
    }
    if (!ctx || typeof ctx.play !== "function") {
      this.hostAudioStats.failedLoads++;
      this.hostAudioState = "unavailable";
      this._logHostAudio("load", source, "unavailable", "invalid_context", { src });
      return { ok: false, code: -1, reason: "invalid_context" };
    }

    this.hostAudioCtx = ctx;
    this.hostAudioStats.createdContexts++;
    this.hostAudioStats.maxActiveInstances = Math.max(this.hostAudioStats.maxActiveInstances, this._activeHostAudioCount());
    this._attachHostAudioListeners(ctx, src, source, "none");
    return { ok: true, code: 0, reused: false };
  }

  playHostAudio(source = "host-api", triggerSeq = 0) {
    this.hostAudioStats.playRequests++;
    if (!this.userGestureUnlocked) {
      this.hostAudioStats.playBlockedNoGesture++;
      this._logHostAudio("play", source, "blocked", "no_user_gesture", { triggerSeq, src: this.hostAudioSrc });
      return { ok: false, code: -2, reason: "no_user_gesture" };
    }
    if (!this.hostAudioCtx || !this.hostAudioListeners) {
      const loaded = this.loadHostAudio(source);
      if (!loaded.ok) return loaded;
    }
    const ctx = this.hostAudioCtx;
    const gen = this.hostAudioGen;

    // Never call ctx.play() while page is hidden or an OS audio interruption is active!
    if (this._isAudioBlocked()) {
      this.hostAudioActiveOpId++;
      const opId = this.hostAudioActiveOpId;
      this.hostAudioDesiredPlaying = true;
      this.hostAudioState = this._suspendedStateName();
      this.hostAudioStats.playDeferredSuspended++;
      const blockReason = this.hidden ? "suspended_by_hide" : "suspended_by_interruption";
      this._logHostAudio("play", source, "deferred", blockReason, {
        triggerSeq,
        ctxGen: gen,
        opId,
        src: this.hostAudioSrc,
      });
      return { ok: false, code: -6, reason: blockReason, deferred: true };
    }

    const wasAlreadyPlaying = this.hostAudioState === "playing";
    const wasPaused = this.hostAudioState === "paused" || this.hostAudioState.startsWith("paused_by_");
    if (wasAlreadyPlaying) {
      if (this.hostAudioFirstTrigger.status === "pending") {
        this._invalidatePendingFirstTrigger("ambiguous_retriggered", "retriggered_before_first_onplay");
      }
      this.hostAudioStats.overlapPrevented++;
      try {
        if (typeof ctx.stop === "function") ctx.stop();
        else if (typeof ctx.seek === "function") ctx.seek(0);
      } catch {}
    } else if (this.hostAudioState === "ended" || this.hostAudioState === "stopped") {
      try { if (typeof ctx.seek === "function") ctx.seek(0); } catch {}
    }

    this.hostAudioActiveOpId++;
    const opId = this.hostAudioActiveOpId;
    this.hostAudioDesiredPlaying = true;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioPlayingOpId = opId;
    this.hostAudioPendingPlayOpId = opId;
    this.hostAudioPendingPlayAtMs = this.monotonicNowMs();
    this.hostAudioPendingPlayIsRetrigger = wasAlreadyPlaying;
    this.hostAudioLastTimeUpdateLogMs = -Infinity;
    if (this.hostAudioFirstTrigger.status === "idle") {
      this.hostAudioFirstTrigger = {
        status: "pending",
        requestSeq: triggerSeq,
        opId,
        ctxGen: gen,
        startedAtMs: this.hostAudioPendingPlayAtMs,
        callbackAtMs: null,
        latencyMs: null,
        ambiguityReason: null,
      };
    }

    // Set state before ctx.play() so legitimate synchronous onPlay callbacks observe valid playing intent.
    this.hostAudioState = "playing";
    try {
      const maybePromise = ctx.play();
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {
          if (gen !== this.hostAudioGen || this.hostAudioCtx !== ctx) {
            this.hostAudioStats.lateCallbacksIgnored++;
            return;
          }
          if (opId !== this.hostAudioActiveOpId) {
            this.hostAudioStats.staleRejectionsIgnored++;
            this._logHostAudio("stale_rejection_ignored", source, "ignored", "superseded_play_request", {
              triggerSeq,
              ctxGen: gen,
              opId,
            });
            return;
          }
          this.hostAudioStats.playDenied++;
          this.hostAudioDesiredPlaying = false;
          this.hostAudioPlayingOpId = null;
          this.hostAudioPendingPlayOpId = null;
          this.hostAudioState = "error";
          if (this.hostAudioFirstTrigger.status === "pending" && this.hostAudioFirstTrigger.opId === opId) {
            this._invalidatePendingFirstTrigger("failed", "play_denied_async");
          }
          this._logHostAudio("play", source, "failed", "play_denied", { triggerSeq, ctxGen: gen, opId, src: this.hostAudioSrc });
        });
      }
    } catch {
      this.hostAudioStats.playDenied++;
      this.hostAudioDesiredPlaying = false;
      this.hostAudioPlayingOpId = null;
      this.hostAudioPendingPlayOpId = null;
      this.hostAudioState = "error";
      if (this.hostAudioFirstTrigger.status === "pending" && this.hostAudioFirstTrigger.opId === opId) {
        this._invalidatePendingFirstTrigger("failed", "play_denied_sync");
      }
      this._logHostAudio("play", source, "failed", "play_denied", { triggerSeq, ctxGen: gen, opId, src: this.hostAudioSrc });
      return { ok: false, code: -4, reason: "play_denied" };
    }

    const reason = wasAlreadyPlaying ? "restarted_single_instance" : (wasPaused ? "resumed_from_pause" : "started");
    this._logHostAudio("play", source, "playing", reason, {
      overlapPrevented: wasAlreadyPlaying,
      triggerSeq,
      ctxGen: gen,
      opId,
      firstTriggerStatus: this.hostAudioFirstTrigger.status,
      src: this.hostAudioSrc,
    });
    return { ok: true, code: 1, overlapPrevented: wasAlreadyPlaying, opId };
  }

  pauseHostAudio(source = "host-api", triggerSeq = 0) {
    if (!this.hostAudioCtx) {
      this._logHostAudio("pause", source, "noop", "no_context", { triggerSeq });
      return { ok: true, code: 0, noop: true };
    }
    if (this.hostAudioState.startsWith("paused_by_")) {
      this.hostAudioActiveOpId++;
      const opId = this.hostAudioActiveOpId;
      this.hostAudioDesiredPlaying = false;
      this.hostAudioCtxPausedForSuspend = false;
      this.hostAudioPlayingOpId = null;
      this.hostAudioPendingPlayOpId = null;
      this._invalidatePendingFirstTrigger("cancelled", "paused_before_first_onplay");
      this.hostAudioState = "paused";
      this._logHostAudio("pause", source, "paused", "user_pause_while_suspended", { triggerSeq, ctxGen: this.hostAudioGen, opId });
      return { ok: true, code: 2 };
    }
    if (this.hostAudioState !== "playing") {
      this._logHostAudio("pause", source, "noop", "not_playing", { triggerSeq });
      return { ok: true, code: 0, noop: true };
    }
    this.hostAudioActiveOpId++;
    const opId = this.hostAudioActiveOpId;
    this.hostAudioDesiredPlaying = false;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioPlayingOpId = null;
    this.hostAudioPendingPlayOpId = null;
    this._invalidatePendingFirstTrigger("cancelled", "paused_before_first_onplay");

    const callRes = this._safeCallCtxMethod(this.hostAudioCtx, "pause");
    if (!callRes.ok) {
      this.hostAudioState = "error";
      this.hostAudioStats.operationErrors++;
      this._logHostAudio("pause", source, "failed", callRes.reason, { triggerSeq, ctxGen: this.hostAudioGen, opId });
      return { ok: false, code: -7, reason: callRes.reason };
    }
    this.hostAudioState = "paused";
    this._logHostAudio("pause", source, "paused", "user_pause", { triggerSeq, ctxGen: this.hostAudioGen, opId });
    return { ok: true, code: 2 };
  }

  resumeHostAudio(source = "host-api", triggerSeq = 0) {
    if (!this.userGestureUnlocked) {
      this.hostAudioStats.playBlockedNoGesture++;
      this._logHostAudio("resume", source, "blocked", "no_user_gesture", { triggerSeq });
      return { ok: false, code: -2, reason: "no_user_gesture" };
    }
    if (!this.hostAudioCtx || (this.hostAudioState !== "paused" && !this.hostAudioState.startsWith("paused_by_"))) {
      this._logHostAudio("resume", source, "noop", "not_paused", { triggerSeq });
      return { ok: true, code: 0, noop: true };
    }
    if (this._isAudioBlocked()) {
      this.hostAudioActiveOpId++;
      const opId = this.hostAudioActiveOpId;
      this.hostAudioDesiredPlaying = true;
      this.hostAudioState = this._suspendedStateName();
      this.hostAudioStats.playDeferredSuspended++;
      const blockReason = this.hidden ? "suspended_by_hide" : "suspended_by_interruption";
      this._logHostAudio("resume", source, "deferred", blockReason, { triggerSeq, ctxGen: this.hostAudioGen, opId });
      return { ok: false, code: -6, reason: blockReason, deferred: true };
    }
    const ctx = this.hostAudioCtx;
    const gen = this.hostAudioGen;
    this.hostAudioActiveOpId++;
    const opId = this.hostAudioActiveOpId;
    this.hostAudioDesiredPlaying = true;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioPlayingOpId = opId;
    this.hostAudioPendingPlayOpId = opId;
    this.hostAudioPendingPlayAtMs = this.monotonicNowMs();
    this.hostAudioPendingPlayIsRetrigger = false;
    this.hostAudioState = "playing";
    try {
      const maybePromise = ctx.play();
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {
          if (gen !== this.hostAudioGen || this.hostAudioCtx !== ctx) return;
          if (opId !== this.hostAudioActiveOpId) {
            this.hostAudioStats.staleRejectionsIgnored++;
            return;
          }
          this.hostAudioStats.playDenied++;
          this.hostAudioDesiredPlaying = false;
          this.hostAudioPlayingOpId = null;
          this.hostAudioPendingPlayOpId = null;
          this.hostAudioState = "error";
          this._logHostAudio("resume", source, "failed", "play_denied", { triggerSeq, ctxGen: gen, opId });
        });
      }
    } catch {
      this.hostAudioStats.playDenied++;
      this.hostAudioDesiredPlaying = false;
      this.hostAudioPlayingOpId = null;
      this.hostAudioPendingPlayOpId = null;
      this.hostAudioState = "error";
      this._logHostAudio("resume", source, "failed", "play_denied", { triggerSeq, ctxGen: gen, opId });
      return { ok: false, code: -4, reason: "play_denied" };
    }
    this._logHostAudio("resume", source, "playing", "user_resume", { triggerSeq, ctxGen: gen, opId });
    return { ok: true, code: 3 };
  }

  stopHostAudio(source = "host-api", triggerSeq = 0) {
    if (!this.hostAudioCtx) {
      this._logHostAudio("stop", source, "noop", "no_context", { triggerSeq });
      return { ok: true, code: 0, noop: true };
    }
    this.hostAudioActiveOpId++;
    const opId = this.hostAudioActiveOpId;
    this.hostAudioDesiredPlaying = false;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioPlayingOpId = null;
    this.hostAudioPendingPlayOpId = null;
    this._invalidatePendingFirstTrigger("cancelled", "stopped_before_first_onplay");

    const callRes = this._safeCallCtxMethod(this.hostAudioCtx, "stop");
    if (!callRes.ok) {
      this.hostAudioState = "error";
      this.hostAudioStats.operationErrors++;
      this._logHostAudio("stop", source, "failed", callRes.reason, { triggerSeq, ctxGen: this.hostAudioGen, opId });
      return { ok: false, code: -8, reason: callRes.reason };
    }
    this.hostAudioState = "stopped";
    this._logHostAudio("stop", source, "stopped", "user_stop", { triggerSeq, ctxGen: this.hostAudioGen, opId });
    return { ok: true, code: 4 };
  }

  destroyHostAudio(source = "host-api", triggerSeq = 0) {
    // Keep host-scoped wx.onAudioInterruptionBegin/End bound across instance destroy/recreate (R10).
    if (!this.hostAudioCtx) {
      if (this.hostAudioState !== "unloaded" && this.hostAudioState !== "destroy_failed") {
        this.hostAudioState = "destroyed";
      }
      this._logHostAudio("destroy", source, "noop", "no_context", { triggerSeq });
      return { ok: true, code: 0, noop: true };
    }
    const ctx = this.hostAudioCtx;
    const listeners = this.hostAudioListeners || {};
    const prevGen = this.hostAudioGen;
    this.hostAudioActiveOpId++;
    const opId = this.hostAudioActiveOpId;
    this.hostAudioGen++;
    this.hostAudioListeners = null;
    this.hostAudioDesiredPlaying = false;
    this.hostAudioCtxPausedForSuspend = false;
    this.hostAudioPlayingOpId = null;
    this.hostAudioPendingPlayOpId = null;
    this._invalidatePendingFirstTrigger("cancelled", "destroyed_before_first_onplay");

    const offPairs = [
      ["offCanplay", listeners.onCanplay],
      ["offPlay", listeners.onPlay],
      ["offPause", listeners.onPause],
      ["offStop", listeners.onStop],
      ["offEnded", listeners.onEnded],
      ["offTimeUpdate", listeners.onTimeUpdate],
      ["offError", listeners.onError],
    ];
    for (const [offName, fn] of offPairs) {
      if (fn && typeof ctx[offName] === "function") {
        try { ctx[offName](fn); } catch {}
      }
    }
    try { if (typeof ctx.stop === "function") ctx.stop(); } catch {}

    const destroyRes = this._safeCallCtxMethod(ctx, "destroy");
    if (!destroyRes.ok) {
      // Keep the un-destroyed ctx as the single active instance (active_instances stays 1) so future
      // plays reuse it cleanly instead of leaking unbounded new instances (R10).
      this.hostAudioCtx = ctx;
      this.hostAudioState = "destroy_failed";
      this.hostAudioStats.operationErrors++;
      this._logHostAudio("destroy", source, "failed", destroyRes.reason, {
        triggerSeq,
        opId,
        ctxGen: prevGen,
        currentGen: this.hostAudioGen,
      });
      return { ok: false, code: -9, reason: destroyRes.reason };
    }

    this.hostAudioCtx = null;
    this.hostAudioState = "destroyed";
    this.hostAudioStats.destroyedContexts++;
    this._logHostAudio("destroy", source, "destroyed", "user_destroy", {
      triggerSeq,
      opId,
      ctxGen: prevGen,
      currentGen: this.hostAudioGen,
    });
    return { ok: true, code: 5 };
  }

  disposeHostAudio(source = "host-dispose") {
    const res = this.destroyHostAudio(source, 0);
    this._unbindHostAudioInterruption();
    this.hostAudioInterrupted = false;
    return res;
  }

  _suspendHostAudio(kind, source) {
    const isHide = kind === "hide";
    const action = isHide ? "hide_suspend" : "interruption_begin";
    if (!isHide) {
      this.hostAudioInterrupted = true;
    }

    if (this.hostAudioCtx && this.hostAudioDesiredPlaying) {
      if (this.hostAudioCtxPausedForSuspend) {
        this.hostAudioState = this._suspendedStateName();
        this._logHostAudio(action, source, "already_paused", "overlapping_suspend", {
          wasPlaying: true,
          resumed: false,
          ctxGen: this.hostAudioGen,
          opId: this.hostAudioActiveOpId,
        });
        return true;
      }
      this.hostAudioActiveOpId++;
      const opId = this.hostAudioActiveOpId;
      this._invalidatePendingFirstTrigger("cancelled", isHide ? "hidden_before_first_onplay" : "interrupted_before_first_onplay");
      const pauseRes = this._safeCallCtxMethod(this.hostAudioCtx, "pause");
      if (!pauseRes.ok) {
        this.hostAudioDesiredPlaying = false;
        this.hostAudioCtxPausedForSuspend = false;
        this.hostAudioPlayingOpId = null;
        this.hostAudioPendingPlayOpId = null;
        this.hostAudioState = "error";
        this.hostAudioStats.operationErrors++;
        this._logHostAudio(action, source, "failed", pauseRes.reason, {
          wasPlaying: true,
          resumed: false,
          ctxGen: this.hostAudioGen,
          opId,
        });
        return false;
      }
      this.hostAudioCtxPausedForSuspend = true;
      this.hostAudioPlayingOpId = null;
      this.hostAudioPendingPlayOpId = null;
      this.hostAudioState = this._suspendedStateName();
      if (isHide) this.hostAudioStats.hideSuspendedPlaying++;
      else this.hostAudioStats.interruptionSuspendedPlaying++;
      this._logHostAudio(action, source, "paused", isHide ? "wx.onHide" : "wx.onAudioInterruptionBegin", {
        wasPlaying: true,
        resumed: false,
        ctxGen: this.hostAudioGen,
        opId,
      });
      return true;
    }

    if (isHide) this.hostAudioStats.hideNoopStopped++;
    else this.hostAudioStats.interruptionNoopStopped++;
    this._logHostAudio(action, source, "noop", "not_playing", {
      wasPlaying: false,
      resumed: false,
    });
    return false;
  }

  _resumeHostAudio(kind, source) {
    const isShow = kind === "show";
    const action = isShow ? "show_resume" : "interruption_end";
    if (!isShow) {
      this.hostAudioInterrupted = false;
    }

    if (this.hostAudioCtx && this.hostAudioDesiredPlaying) {
      if (this._isAudioBlocked()) {
        this.hostAudioState = this._suspendedStateName();
        this._logHostAudio(action, source, "deferred", this.hidden ? "still_hidden" : "still_interrupted", {
          wasPlaying: true,
          resumed: false,
          ctxGen: this.hostAudioGen,
          opId: this.hostAudioActiveOpId,
        });
        return false;
      }
      if (this.hostAudioState === "playing" && !this.hostAudioCtxPausedForSuspend) {
        this._logHostAudio(action, source, "noop", "already_playing", {
          wasPlaying: true,
          resumed: false,
          ctxGen: this.hostAudioGen,
          opId: this.hostAudioActiveOpId,
        });
        return false;
      }
      const ctx = this.hostAudioCtx;
      const gen = this.hostAudioGen;
      this.hostAudioActiveOpId++;
      const opId = this.hostAudioActiveOpId;
      this.hostAudioCtxPausedForSuspend = false;
      this.hostAudioPlayingOpId = opId;
      this.hostAudioPendingPlayOpId = opId;
      this.hostAudioPendingPlayAtMs = this.monotonicNowMs();
      this.hostAudioPendingPlayIsRetrigger = false;
      this.hostAudioState = "playing";
      try {
        const maybePromise = ctx.play();
        if (maybePromise && typeof maybePromise.catch === "function") {
          maybePromise.catch(() => {
            if (gen !== this.hostAudioGen || this.hostAudioCtx !== ctx) return;
            if (opId !== this.hostAudioActiveOpId) {
              this.hostAudioStats.staleRejectionsIgnored++;
              return;
            }
            this.hostAudioStats.playDenied++;
            this.hostAudioDesiredPlaying = false;
            this.hostAudioPlayingOpId = null;
            this.hostAudioPendingPlayOpId = null;
            this.hostAudioState = "error";
            this._logHostAudio(action, source, "failed", "play_denied", { wasPlaying: true, resumed: false, ctxGen: gen, opId });
          });
        }
      } catch {
        this.hostAudioStats.playDenied++;
        this.hostAudioDesiredPlaying = false;
        this.hostAudioPlayingOpId = null;
        this.hostAudioPendingPlayOpId = null;
        this.hostAudioState = "error";
        this._logHostAudio(action, source, "failed", "play_denied", { wasPlaying: true, resumed: false, ctxGen: gen, opId });
        return false;
      }
      if (isShow) this.hostAudioStats.showResumedPlaying++;
      else this.hostAudioStats.interruptionResumedPlaying++;
      this._logHostAudio(action, source, "resumed", isShow ? "wx.onShow" : "wx.onAudioInterruptionEnd", {
        wasPlaying: true,
        resumed: true,
        ctxGen: gen,
        opId,
      });
      return true;
    }

    if (isShow) this.hostAudioStats.showNoopStopped++;
    else this.hostAudioStats.interruptionNoopEnd++;
    this._logHostAudio(action, source, "noop", "was_not_playing", {
      wasPlaying: false,
      resumed: false,
    });
    return false;
  }

  handleWxAudioInterruptionBegin(rawEvent = {}, source = "wx-platform") {
    return this._suspendHostAudio("interruption", source);
  }

  handleWxAudioInterruptionEnd(rawEvent = {}, source = "wx-platform") {
    return this._resumeHostAudio("interruption", source);
  }

  handleHostAudioCommand(actionCode, sourceCode = 1, triggerSeq = 0) {
    const source = sourceCode === 2 ? "csharp-hud-zone" : (sourceCode === 1 ? "csharp-touch-start" : "host-api");
    if (actionCode === 1) return this.playHostAudio(source, triggerSeq).code;
    if (actionCode === 2) return this.pauseHostAudio(source, triggerSeq).code;
    if (actionCode === 3) return this.resumeHostAudio(source, triggerSeq).code;
    if (actionCode === 4) return this.stopHostAudio(source, triggerSeq).code;
    if (actionCode === 5) return this.destroyHostAudio(source, triggerSeq).code;
    return -99;
  }

  loadSubpackage(name) {
    const phaseName = `subpackage_${name}`;
    this.beginPhase(phaseName);
    return new Promise((resolve, reject) => this.api.loadSubpackage({
      name,
      success: () => {
        const span = this.endPhase(phaseName);
        if (name === "godot") this.startupMilestonesMs.subpackageGodotDoneMs = span.endMs;
        if (name === "assets") this.startupMilestonesMs.subpackageAssetsDoneMs = span.endMs;
        this.log(`GODOTCSX_SUBPACKAGE_${name.toUpperCase()}=PASS`);
        resolve();
      },
      fail: reject,
    }));
  }

  readPack() {
    this.beginPhase("pck_read");
    return new Promise((resolve, reject) => this.api.getFileSystemManager().readFile({
      filePath: PACK_FILE_PATH,
      success: result => {
        const span = this.endPhase("pck_read");
        this.startupMilestonesMs.pckReadDoneMs = span.endMs;
        resolve(result.data);
      },
      fail: error => reject(new Error(`Cannot read the Godot PCK from its loaded subpackage: ${error.errMsg || error.message || error}`)),
    }));
  }

  requestEntropy() {
    this.beginPhase("entropy");
    if (this.entropyMode === "native.crypto.getRandomValues") {
      const span = this.endPhase("entropy");
      this.startupMilestonesMs.entropyDoneMs = span.endMs;
      return Promise.resolve();
    }
    if (typeof this.platformGetRandomValues !== "function") {
      return Promise.reject(new Error("No cryptographically secure random source (wx.getRandomValues, wx.getUserCryptoManager().getRandomValues, or native crypto.getRandomValues) is available."));
    }
    if (!this.entropyRequest) {
      this.entropyRequest = new Promise((resolve, reject) => {
        this.platformGetRandomValues({
          length: ENTROPY_BATCH_BYTES,
          success: result => {
            const bytes = new Uint8Array(result.randomValues);
            if (bytes.byteLength !== ENTROPY_BATCH_BYTES) {
              reject(new Error("The mini-game entropy provider returned an unexpected byte count."));
              return;
            }
            this.entropy.push(bytes);
            const span = this.endPhase("entropy");
            if (this.startupMilestonesMs.entropyDoneMs == null) {
              this.startupMilestonesMs.entropyDoneMs = span.endMs;
            }
            resolve();
          },
          fail: reject,
        });
      }).finally(() => { this.entropyRequest = null; });
    }
    return this.entropyRequest;
  }

  copyEntropy(destination) {
    const bytes = new Uint8Array(destination.buffer, destination.byteOffset, destination.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.entropy.length) throw new Error("The mini-game random-value cache is empty.");
      const current = this.entropy[0];
      const count = Math.min(bytes.length - offset, current.length - this.entropyOffset);
      bytes.set(current.subarray(this.entropyOffset, this.entropyOffset + count), offset);
      this.entropyOffset += count;
      offset += count;
      if (this.entropyOffset === current.length) {
        this.entropy.shift();
        this.entropyOffset = 0;
      }
    }
    const remaining = this.entropy.reduce((sum, item) => sum + item.byteLength, 0) - this.entropyOffset;
    if (remaining < ENTROPY_BATCH_BYTES / 2) this.requestEntropy().catch(error => this.fail(error));
    return destination;
  }

  log(message) {
    const text = String(message);
    if (this.bootOriginMs !== null) {
      if (text.startsWith("GODOTCSX_AUDIO_DRIVER=name=")) {
        const match = text.match(/GODOTCSX_AUDIO_DRIVER=name=([^\s]+)/);
        if (match) this.audioDriver = match[1];
      } else if (text === "GODOTCSX_ENGINE=PASS") {
        this.startupMilestonesMs.engineReadyMs = this.elapsedSinceBootMs();
      } else if (text === "GODOTCSX_GODOT_BINDINGS=PASS") {
        this.beginPhase("aot_init");
      } else if (text.startsWith("GODOTCSX_AOT_REGISTERED_COUNT=")) {
        const span = this.endPhase("aot_init");
        this.startupMilestonesMs.aotRegisteredMs = span.endMs;
      } else if (text === "GODOTCSX_GODOT_HOST_BOOT=PASS") {
        this.startupMilestonesMs.hostBootMs = this.elapsedSinceBootMs();
      } else if (text === "GODOTCSX_FIRST_FRAME=PASS") {
        const t = this.elapsedSinceBootMs();
        this.startupPhases.first_frame = { atMs: t };
        this.startupMilestonesMs.firstFrameMs = t;
      } else if (text === "GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") {
        const t = this.elapsedSinceBootMs();
        this.startupPhases.queue_free = { atMs: t };
        this.startupMilestonesMs.queueFreeMs = t;
      }
    }
    console.log(message);
    if (this.startupMode === "legacy-baseline" || this.startupMode === "baseline") {
      if (text.includes("GODOTCSX") && typeof this.api.showToast === "function") {
        this.api.showToast({ title: text.slice(0, 20), icon: "none" });
      }
    } else if (text.includes("=FAIL") && typeof this.api.showToast === "function") {
      this.api.showToast({ title: text.slice(0, 20), icon: "none" });
    }
    if (text === "GODOTCSX_FIRST_FRAME=PASS" || text === "GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS") {
      this.emitStartupTimelineIfReady();
    }
  }

  createHostSaveStorageBridge(api) {
    const keyRe = /^[A-Za-z0-9_-]{1,64}$/;
    const useObjectArgStorage = this.platformId === "alipay" || this.platformId === "taobao" || (api && api === this.platform.my);
    const hasSyncStorage = Boolean(
      api &&
      typeof api.setStorageSync === "function" &&
      typeof api.getStorageSync === "function" &&
      typeof api.removeStorageSync === "function"
    );
    const getFsDir = () => {
      const userRoot = api && api.env && typeof api.env.USER_DATA_PATH === "string" && api.env.USER_DATA_PATH
        ? api.env.USER_DATA_PATH
        : null;
      const fsApi = api && typeof api.getFileSystemManager === "function" ? api.getFileSystemManager() : null;
      if (!userRoot || !fsApi || typeof fsApi.writeFileSync !== "function" || typeof fsApi.readFileSync !== "function") {
        return null;
      }
      const dir = `${userRoot.replace(/\/+$/, "")}/godotcsx_save`;
      try {
        if (typeof fsApi.mkdirSync === "function") fsApi.mkdirSync(dir, true);
      } catch {}
      return { fsApi, dir };
    };
    const slotFilePath = (dir, slotKey) => `${dir}/${slotKey}.txt`;
    return {
      backend: hasSyncStorage ? (useObjectArgStorage ? "my.storageSync" : `${this.platformId}.storageSync`) : `${this.platformId}.userDataFs`,
      writeText(slotKey, fullKey, text) {
        if (!keyRe.test(String(slotKey || ""))) return false;
        const payload = String(text ?? "");
        if (hasSyncStorage) {
          try {
            if (useObjectArgStorage) api.setStorageSync({ key: fullKey, data: payload });
            else api.setStorageSync(fullKey, payload);
            return true;
          } catch {}
        }
        const fsInfo = getFsDir();
        if (!fsInfo) return false;
        const finalPath = slotFilePath(fsInfo.dir, slotKey);
        const tmpPath = `${finalPath}.tmp`;
        try {
          fsInfo.fsApi.writeFileSync(tmpPath, payload, "utf8");
          if (typeof fsInfo.fsApi.renameSync === "function") {
            fsInfo.fsApi.renameSync(tmpPath, finalPath);
          } else {
            fsInfo.fsApi.writeFileSync(finalPath, payload, "utf8");
          }
          return true;
        } catch {
          return false;
        }
      },
      readText(slotKey, fullKey) {
        if (!keyRe.test(String(slotKey || ""))) return null;
        if (hasSyncStorage) {
          try {
            const raw = useObjectArgStorage ? api.getStorageSync({ key: fullKey }) : api.getStorageSync(fullKey);
            const val = useObjectArgStorage && raw && typeof raw === "object" ? raw.data : raw;
            if (typeof val === "string" && val.length > 0) return val;
            return null;
          } catch {}
        }
        const fsInfo = getFsDir();
        if (!fsInfo) return null;
        try {
          const val = fsInfo.fsApi.readFileSync(slotFilePath(fsInfo.dir, slotKey), "utf8");
          return typeof val === "string" ? val : null;
        } catch {
          return null;
        }
      },
      exists(slotKey, fullKey) {
        if (!keyRe.test(String(slotKey || ""))) return false;
        if (hasSyncStorage) {
          try {
            const raw = useObjectArgStorage ? api.getStorageSync({ key: fullKey }) : api.getStorageSync(fullKey);
            const val = useObjectArgStorage && raw && typeof raw === "object" ? raw.data : raw;
            return typeof val === "string" && val.length > 0;
          } catch {}
        }
        const fsInfo = getFsDir();
        if (!fsInfo) return false;
        try {
          if (typeof fsInfo.fsApi.accessSync === "function") {
            fsInfo.fsApi.accessSync(slotFilePath(fsInfo.dir, slotKey));
            return true;
          }
          const val = fsInfo.fsApi.readFileSync(slotFilePath(fsInfo.dir, slotKey), "utf8");
          return typeof val === "string";
        } catch {
          return false;
        }
      },
      deleteText(slotKey, fullKey) {
        if (!keyRe.test(String(slotKey || ""))) return false;
        if (hasSyncStorage) {
          try {
            if (useObjectArgStorage) api.removeStorageSync({ key: fullKey });
            else api.removeStorageSync(fullKey);
            return true;
          } catch {}
        }
        const fsInfo = getFsDir();
        if (!fsInfo) return false;
        try {
          if (typeof fsInfo.fsApi.unlinkSync === "function") {
            fsInfo.fsApi.unlinkSync(slotFilePath(fsInfo.dir, slotKey));
          }
          return true;
        } catch {
          return true;
        }
      },
    };
  }

  fail(error) {
    const value = error instanceof Error ? error : new Error(String(error));
    this.log(`GODOTCSX_MINIGAME=FAIL ${value.stack || value.message}`);
  }
}

if (typeof module === "object" && module.exports) {
  module.exports = { Stage0MiniGameHost };
} else {
  globalThis.GodotCSXMiniGameHost = Stage0MiniGameHost;
}
