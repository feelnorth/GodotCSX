# GodotCSX Mini-Game Host, Audio Adaptation & WeChat Verification Workflow

## 1. Build & Package

Build a WebAssembly template and managed application with `-MiniGameHost` and `-ModuleProfile slim-2d`:

```powershell
pwsh -NoProfile -File stage0/web/build-stage0.ps1 -Route net10 -Variant aot-strip -ModuleProfile slim-2d -MiniGameHost -GodotEditor <official-Godot-4.6.2>
```

Package a build with strict budget enforcement (Main Package `≤ 4.00 MB`, `godot` subpackage `≤ 5.00 MB`, Total Package `≤ 30.00 MB`), `godot.wasm.br` decompression verification, PCK scene/source/hot-reload policy inspection, and the bundled self-authored non-music PCM WAV test cue (`assets/stage1-test-cue.wav`, `~0.018 MB`):

```powershell
# Default self-authored PCM WAV cue (stage0/minigame/assets/stage1-test-cue.wav)
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json>

# Optional: substitute an authorized local audio file (no third-party downloads)
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json> --audio-file <local-audio.wav>

# Optional: omit bundled cue to test missing-asset handling
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json> --no-audio-cue
```

The generated `game.json` declares `godot` (`subpackage/godot/`) and `assets` (`subpackage/assets/`) subpackages (with no empty `"workers"` field). At runtime, `Stage0MiniGameHost`:
- Loads `godot` and `assets` subpackages, acquires CSPRNG entropy via `wx.getRandomValues` -> `wx.getUserCryptoManager().getRandomValues` -> native `crypto.getRandomValues` (failing explicitly if no secure source exists, never falling back to `Math.random()`), reads `subpackage/assets/godot.pck.bin.txt`, instantiates `WXWebAssembly.instantiate("subpackage/godot/godot.wasm.br", imports)` using the default proven **`sequential`** startup order, mounts the PCK, and boots Godot.
- Tracks active touches (`start`, `move`, `end`, `cancel`), normalizes `changedTouches` & CSS-to-canvas `pixelRatio` scaling, bridges `touchcancel` intent and reason (`platform` vs `wx.onHide`) via `godotcsx_minigame_consume_touch_cancel`, cancels active touches on `wx.onHide`, and aligns `wx.onHide` / `wx.onShow` with `visibilitychange` + `blur` / `focus`.
- **WeChat Audio Adaptation & Capability Separation**:
  - Emits `GODOTCSX_PACKAGE_IDENTITY=<JSON>` at boot (loaded from embedded `code/package-identity.js`) carrying `sessionId`, `runtimePayloadFingerprint`, `wasmDecompressedSha256`, `pckSha256`, `audioAssetSha256`, `variant`, `moduleProfile`, `platform`, `sdkVersion`, and `bootedAt` so unmodified plain-text console/vConsole dumps carry cryptographically verifiable package provenance without manual editing.
  - Records platform audio capabilities before and after `configureGlobals()` via `GODOTCSX_AUDIO_CAPABILITIES=<JSON>`.
  - Because WeChat MiniGame lacks `AudioWorkletNode` and Godot 4.6.2 upstream `library_godot_audio.js` unconditionally loads an AudioWorklet, `runtime.js` hides partial `AudioContext` so Godot cleanly falls back to the **`Dummy`** driver (`GODOTCSX_AUDIO_DRIVER=name=Dummy playback_verified=false`) without engine patches. Godot's built-in mixer output is therefore reported explicitly as **`unavailable_dummy_driver`**.
  - Provides a separate, minimal **WeChat Host Independent Audio** path backed by `wx.createInnerAudioContext` (`Stage0MiniGameHost.playHostAudio` / `pauseHostAudio` / `resumeHostAudio` / `stopHostAudio` / `destroyHostAudio`), triggered directly from C# (`MyCSharpNode` -> `Stage0Exports.InvokeHostAudio` -> `godotcsx_minigame_audio_command`) on explicit user touch gestures (`userGestureUnlocked` is set only on `touchstart`).
  - Separates page visibility (`hidden`), OS audio interruption (`hostAudioInterrupted`), and user playback intent (`hostAudioDesiredPlaying`): binds `wx.onAudioInterruptionBegin` / `wx.onAudioInterruptionEnd` at **host lifetime scope** (never unbinding them on `destroyHostAudio()` so destroying a context during an interruption still receives `onAudioInterruptionEnd`), reuses an un-destroyed context if `ctx.destroy()` throws (bounding `active_instances <= 1`), never resumes while hidden or still interrupted across any `hide`/`interruption` overlap order, ignores duplicate suspends/resumes, honors user `pause`/`stop`/`play` while suspended, drops same-context stale callbacks and superseded async rejections, and refuses to mask throwing/missing `pause`/`stop`/`destroy` APIs.
  - Measures **first-trigger API callback latency** (`first_trigger_status`, `first_trigger_api_latency_ms`) and **retrigger API callback latency** (`retrigger_api_latency_ms`) independently — never overwriting pending first-trigger start time on retrigger and marking overlapped starts `ambiguous_retriggered`.
  - Every automated host/callback log stamps `audible_verified=false`: `Dummy`, API presence, `onPlay`/`onTimeUpdate` callbacks, Chrome Worker simulation, and IDE `event-injection` NEVER prove human-audible output.

## 2. Automated Local Regressions (Not Real IDE / Device Proof)

- Host adapter & audio lifecycle regression: `node stage0/tests/minigame-host-regression.cjs`
- WeChat WASM static scanner regression: `node stage0/tests/wechat-wasm-scanner-regression.cjs`
- Full Editor / Stage 1 / STAGE1-009 / STAGE1-010 / STAGE1-011 suite: `node --test stage0/web/editor/*.test.cjs`
- Chrome Dedicated Worker simulation (`chrome-host-smoke.html`): runs the real packaged `godot.wasm.br`, `godot.pck`, and `assets/stage1-test-cue.wav` with simulated `wx` / `WXWebAssembly` / `InnerAudioContext` APIs (`source=chrome-worker-simulation`). Supports `--host-profile legacy-009|stage1-010|stage1-011|auto` and `verify-minigame-smoke.cjs --require-stage1-010 | --require-stage1-011` so historical STAGE1-009 and STAGE1-010 archives remain regression-testable while STAGE1-011 packages strictly enforce the full audio lifecycle gate.

## 3. Reusable WeChat DevTools & Device Evidence Workflow

All commands keep archived builds (`stage1-007/` through `stage1-010/` and `stage1-011/review-*`) and `-ExistingRunDir` inputs **strictly read-only**, copy the project into a fresh isolated staging subdirectory before opening, redact any real AppID/token/device serial from stdout/logs/reports, and stay strictly within local development & verification (**no upload, no external preview, no share, no review submission, no publish**).

### 3.1 Shortest Full Local Verification Command (STAGE1-011)

```powershell
$delivery = Get-Content .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance.json -Raw | ConvertFrom-Json
$output = Join-Path '.generated-checks/work-orders/stage1/stage1-011' ('rerun-' + [guid]::NewGuid().ToString('N'))
pwsh -NoProfile -File stage0/web/editor/run-stage1-011.ps1 -OutputDir $output `
  -ExistingRunDir $delivery.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig '<authorized-public-project.config.json>'
```

### 3.2 Read-only Preflight & Clean Isolated DevTools Launch

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --acceptance .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance.json `
  --output <dir>/preflight.json

node stage0/minigame/wechat-devtools-workflow.cjs launch `
  --acceptance .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance.json `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir .generated-checks/work-orders/stage1/stage1-011/local-probe `
  --cli-path "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  --close-after
```

### 3.3 Diagnostic Console-Mirror & Audio/Touch/Resume Event-Injection Probe

```powershell
# Plain sequential boot (wrapperVersion=5, coalesced flush)
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs --wrapper-version 5 --flush-mode coalesced --startup-mode sequential

# Explicitly labeled touch + 3-cycle resume + full audio lifecycle probe (waits for first cb_play before retrigger; NOT counted as manual or audible confirmation)
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs --wrapper-version 5 --flush-mode coalesced --startup-mode sequential `
  --interactive-probe --audio-probe --probe-cycles 3
```

### 3.4 Zero-Edit Evidence Import & Multi-Environment Summary (Manual IDE / Android / iOS ON & OFF)

Operators do **not** need to hand-edit or JSON-escape raw console/vConsole logs. The app automatically prints `GODOTCSX_PACKAGE_IDENTITY=<JSON>` at boot so both plain-text `.txt` dumps and JSON captures bind cryptographically to the active package without trusting self-declared opt-out flags (`requireRuntimeIdentity` is ignored). Legacy 009/010 preflights without `runtimePayloadFingerprint` may only replay legacy diagnostic captures and cannot enter device or manual acceptance slots. Conflicting `--heard-audio` flags are rejected; an operator recording `--heard-audio no --operator-confirmed` imports cleanly with `audibleHumanConfirmationStatus=failed` while boot, touch, resume, and host audio API statuses are graded independently. `summarize` re-hashes every original raw file on disk, verifies `sourceEnvelope` matches that unmodified original file, and re-verifies every verdict; both `import` and `summarize` refuse writing `--output` onto any input, hardlink, preflight, or sidecar file. Note: verification tools only prove internal consistency across hashes, fingerprints, and logs—they cannot by themselves prove a text log originated on a physical handset, so real-device acceptance still requires operator sign-off and disciplined capture procedures.

```powershell
# Optional: create a capture-time sidecar JSON bound to rawLogSha256 + GODOTCSX_PACKAGE_IDENTITY
node stage0/minigame/import-wechat-evidence.cjs create-sidecar `
  --preflight .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance-preflight.json `
  --raw <unmodified-android-vconsole.txt> --target android-device `
  --os Android --os-version "<e.g. Android 14>" --model "<device-model>" --wechat-version "<e.g. 8.0.x>" `
  --output <dir>/android-sidecar.json

# Import unmodified plain-text vConsole capture (e.g. Android physical device)
node stage0/minigame/import-wechat-evidence.cjs import `
  --preflight .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance-preflight.json `
  --raw <unmodified-android-vconsole.txt> `
  --meta <dir>/android-sidecar.json `
  --target android-device `
  --touch-source manual-touch --lifecycle-source manual-lifecycle `
  --heard-audio yes --operator-confirmed --cue-description "Two 440Hz->660Hz non-music beeps heard clearly from speaker" `
  --output <dir>/android-imported.json

# Aggregate verified multi-environment records (re-hashes original raw files on disk & re-verifies sourceEnvelope; rejects metadata-only/tampered inputs, mixed packages, duplicate sessions, or wrong iOS modes)
node stage0/minigame/import-wechat-evidence.cjs summarize `
  --preflight .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance-preflight.json `
  --inputs <dir>/devtools-manual.json <dir>/android-imported.json <dir>/ios-on-imported.json <dir>/ios-off-imported.json `
  --output <dir>/multi-env-summary.json
```

### 3.5 Observable Diagnostic Scene Layout for Manual / Physical Device Verification

The packaged scene attaches:
- Cyan `HudVisualSurface` (`ColorRect`) inside `HudPanel` under `CSharpScriptPlayer`: moves to the primary touch coordinate (`MyCSharpNode.SetPosition`), narrows width `320 -> 280` while pressed, increments height `96 / 108 / 120 / 132` on normal tap release, and resets cleanly to `96` on `touchcancel`.
- Four color-coded audio control bars (compact top bar `y=0..28` and large portrait-mobile bar `y=420..560`):
  - **Green** (`PLAY` / `RESUME`), **Yellow** (`PAUSE`), **Red** (`STOP`), **Purple** (`DESTROY`).
  - Tapping anywhere outside the Pause/Stop/Destroy zones also triggers **PLAY** on primary touch start.
- **Human-only confirmation items** (cannot be automated): visual smoothness during manual touch/drag, actual audible cue heard from speaker/headphones, physical Home/background/interruption recovery, and the WeChat iOS High-Performance Mode toggle setting.
