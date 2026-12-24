# GodotCSX Mini-Game Host & WeChat DevTools Verification Workflow

## 1. Build & Package

Build a WebAssembly template and managed application with `-MiniGameHost` and `-ModuleProfile slim-2d`:

```powershell
pwsh -NoProfile -File stage0/web/build-stage0.ps1 -Route net10 -Variant aot-strip -ModuleProfile slim-2d -MiniGameHost -GodotEditor <official-Godot-4.6.2>
```

Package a build with strict budget enforcement (Main Package `≤ 4.00 MB`, `godot` subpackage `≤ 5.00 MB`, Total Package `≤ 30.00 MB`), `godot.wasm.br` decompression verification, and PCK scene/source/hot-reload policy inspection:

```powershell
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json>
```

The generated `game.json` declares `godot` (`subpackage/godot/`) and `assets` (`subpackage/assets/`) subpackages (with no empty `"workers"` field). Both have a `game.js` entry file, and the main `game.js` loads `Stage0MiniGameHost` via `index.js` -> `code/runtime.js`. At runtime, `Stage0MiniGameHost`:
- Loads `godot` and `assets` subpackages, acquires CSPRNG entropy via `wx.getRandomValues` -> `wx.getUserCryptoManager().getRandomValues` -> native `crypto.getRandomValues` (failing explicitly if no secure source exists, never falling back to `Math.random()`), reads `subpackage/assets/godot.pck.bin.txt`, instantiates `WXWebAssembly.instantiate("subpackage/godot/godot.wasm.br", imports)` using the default proven **`sequential`** startup order (non-FAIL `wx.showToast` spam disabled; **`experimental-parallel`** is preserved only as an explicit non-default opt-in for controlled Runtime A/B testing), mounts the PCK, and boots Godot.
- Tracks active touches (`start`, `move`, `end`, `cancel`), normalizes `changedTouches` & CSS-to-canvas `pixelRatio` scaling, emits sequential per-touch `active` / `primary` / `batch=<id>:<idx>/<size>` snapshots for batched multi-touch events matching Godot's per-touch dispatch loop, promotes the primary touch cleanly under multi-touch, deduplicates stale/duplicate triggers, exposes `ontouchstart` for Godot touchscreen detection, and prevents duplicate `wx.on*` bindings via reference-counted channels.
- Bridges WeChat `touchcancel` intent and reason (`platform` vs `wx.onHide`) synchronously via `godotcsx_minigame_consume_touch_cancel` in `library_stage0.js` without modifying Godot engine patches or the official .NET SDK, keeping raw Godot fields (`raw_phase=end canceled=0`) intact while delivering `phase=cancel` and `cancel_reason` to C# (`MyCSharpNode` and `HudPanelNode`) so cancellations never trigger normal tap-completion logic. `MyCSharpNode` logs both Godot Web's `engine_rel` and exact per-touch `touch_delta`.
- Aligns `wx.onHide` / `wx.onShow` with `document.visibilityState` / `document.hidden` + `visibilitychange` + `canvas`/`window` `blur`/`focus`, canceling all active touches on `wx.onHide` (including batched multi-finger holds) before dispatching focus-out notifications so zero stuck presses remain.
- Records single-monotonic-clock startup phases (`GODOTCSX_STARTUP_TIMELINE=`) covering `js_entry`, `subpackage_godot`, `subpackage_assets`, `entropy`, `pck_read`, `wasm_instantiate`, `pck_mount`, `call_main`, `aot_init`, `first_frame`, and `queue_free`, while the engine logs the active audio driver separately (`GODOTCSX_AUDIO_DRIVER=name=<driver> playback_verified=false`; `Dummy` never proves audio playback).

## 2. Automated Local Regressions (Not Real IDE / Device Proof)

- Host adapter unit regression: `node stage0/tests/minigame-host-regression.cjs`
- WeChat WASM static scanner regression: `node stage0/tests/wechat-wasm-scanner-regression.cjs`
- Full Editor / Stage 1 / STAGE1-009 / STAGE1-010 suite: `node --test stage0/web/editor/*.test.cjs`
- Chrome Dedicated Worker simulation (`chrome-host-smoke.html`): runs the real packaged `godot.wasm.br` and `godot.pck` with simulated `wx` / `WXWebAssembly` APIs (`source=chrome-worker-simulation`). Supports explicit `--host-profile legacy-009|stage1-010|auto` and `verify-minigame-smoke.cjs --require-stage1-010` so legacy STAGE1-009 archives remain regression-testable while STAGE1-010 packages strictly enforce batched multi-touch, cancel semantics, 3-cycle hide/show resume, and startup timeline gates. Per ADR-0006, Chrome Worker regression is accounted separately and **never** substitutes for WeChat Developer Tools or physical Android/iOS device evidence.

## 3. Reusable WeChat DevTools Local Verification Workflow

All commands keep archived builds (`stage1-007/`, `stage1-008/`, `stage1-009/`, `stage1-010/implementation-01/`, `stage1-010/review-*`) and `-ExistingRunDir` inputs **strictly read-only**, copy the project into a fresh isolated staging subdirectory before opening, redact any real AppID/token from stdout/logs/reports, and stay strictly within local development & verification (**no upload, no external preview, no share, no review submission, no publish**).

### 3.1 Read-only Package Preflight

When an acceptance record includes a package fingerprint, preflight checks it against the complete on-disk package. For a new verification run, choose a fresh output directory outside the input build. The runner automatically uses a new directory if its default already contains an acceptance record.

```powershell
$delivery = Get-Content .generated-checks/work-orders/stage1/stage1-010/implementation-02/acceptance.json -Raw | ConvertFrom-Json
$output = Join-Path '.generated-checks/work-orders/stage1/stage1-010' ('rerun-' + [guid]::NewGuid().ToString('N'))
pwsh -NoProfile -File stage0/web/editor/run-stage1-010.ps1 -OutputDir $output `
  -ExistingRunDir $delivery.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig '<authorized-public-project.config.json>'
```

```powershell
# Using STAGE1-010 implementation-02 acceptance.json (default)
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --acceptance .generated-checks/work-orders/stage1/stage1-010/implementation-02/acceptance.json `
  --output <dir>/preflight.json

# Or with explicit package & build run directories
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --package-dir <acceptance-package-dir> `
  --run-dir <build-run-dir> `
  --output <dir>/preflight.json
```

### 3.2 Clean Isolated Copy & WeChat DevTools Launch / Probe

Resolves AppID in priority order (`--appid` > `GODOTCSX_WECHAT_APP_ID` > optional `--appid-config <public-project.config.json>`), injects **only** `appid` (plus `urlCheck: false`) and aligns `compileType` to `"game"` without altering `libVersion`, rejects `project.private.config.json`, audits post-open diffs & MB budgets, and scrubs `appid` back to `touristappid` on `--close-after`:

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs launch `
  --acceptance .generated-checks/work-orders/stage1/stage1-010/implementation-02/acceptance.json `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir .generated-checks/work-orders/stage1/stage1-010/local-probe `
  --cli-path "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  --close-after
```

Standalone launcher (`--preflight-only` / `--stage-only` supported, locates the current delivery package & run directory dynamically from `acceptance.json`):

```powershell
node stage0/minigame/open-wechat-devtools-project.cjs `
  "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  --isolated-dir .generated-checks/work-orders/stage1/stage1-010/local-open `
  --preflight-only
```

### 3.3 Diagnostic Console-Mirror Capture, Event-Injection Probe & Controlled Startup A/B

Because WeChat DevTools `compileType=game` automator `App.enableLog` times out, `capture-devtools-diagnostic.cjs` creates a separate isolated copy where **only** `game.js` wraps `console.*` / `wx.onError` / `wx.onUnhandledRejection` (recording explicit `completionStatus`, `timedOut`, `captureOverhead`, and `periodicMemorySampleCount`) and verifies byte-identity of all remaining runtime/asset files:

```powershell
# Plain sequential boot + monotonic startup timeline (default runtime mode)
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs --flush-mode coalesced --startup-mode sequential

# Explicitly labeled batched+cancel event-injection touch + 3-cycle hide/show probe (NOT counted as manual-touch)
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs --flush-mode coalesced --startup-mode sequential --interactive-probe --probe-cycles 3

# Verify matched-capture 3+3 Runtime A/B (both arms coalesced + fail-only toast; separates experimentStatus from gainEstablished)
node stage0/web/editor/verify-stage1-010-startup-ab.cjs --kind runtime-ab <preflight.json> <r1-seq.json> <r1-par.json> <r2-seq.json> <r2-par.json> <r3-seq.json> <r3-par.json>

# Verify separate 3+3 Capture-Overhead A/B (both arms sequential; urgent-all vs coalesced)
node stage0/web/editor/verify-stage1-010-startup-ab.cjs --kind capture-ab <preflight.json> <r1-urg.json> <r1-coa.json> <r2-urg.json> <r2-coa.json> <r3-urg.json> <r3-coa.json>
```

### 3.4 Manual Interactive & Physical Device Verification Steps

The packaged scene attaches a visible cyan `HudVisualSurface` (`ColorRect`) inside `HudPanel` under `CSharpScriptPlayer`:
- **Visual touch response**: Touching or dragging with the primary finger invokes `MyCSharpNode.OnTouchInput` (`SetPosition` moves the cyan HUD surface to the touched canvas position) and `HudPanelNode.OnTouchInput` (`SetSize` narrows width to `280` while pressed, restores `320` on release, steps height `96 / 108 / 120 / 132` on normal tap completion, and resets height to `96` without incrementing `completed_taps` on `touchcancel`).
- **Manual steps (DevTools Simulator / Android / iOS high-perf ON & OFF)**:
  1. Launch an isolated copy (`open-wechat-devtools-project.cjs ... --appid-config <public-cfg>` or load on authorized local device debugging).
  2. Wait for `GODOTCSX_FIRST_FRAME=PASS`, `GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS`, and `GODOTCSX_STARTUP_TIMELINE=`.
  3. Touch, drag, multi-touch (release primary finger while holding second), and trigger cancel; confirm the cyan panel tracks your finger and `GODOTCSX_HOST_TOUCH` -> `GODOTCSX_GODOT_INPUT` -> `GODOTCSX_CSHARP_TOUCH` -> `GODOTCSX_HUD_TOUCH_FEEDBACK` logs show `active=0` after release and distinct `phase=cancel` vs `phase=end`.
  4. Perform **3 consecutive hide/show cycles** (hold finger(s) while switching to background/Home, return to foreground, observe the cyan panel continue moving via `_Process`, verify `GODOTCSX_CSHARP_POST_RESUME_FRAME` advances monotonically on the same `instance=1` across `MyCSharpNode`, `HudPanelNode`, `GameStateNode`, then tap again).
  5. Record raw console/vConsole lines into the generated template (`templates/<target>-capture-template.json`), setting `touchEvidence.source = "manual-touch"` and `lifecycleEvidence.source = "manual-lifecycle"`, and verify (physical targets strictly reject IDE diagnostic headers and `source=event-injection`):

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs verify-log `
  --preflight .generated-checks/work-orders/stage1/stage1-010/implementation-02/acceptance-preflight.json `
  --log <captured-manual-or-device-log.json> `
  --target <wechat-devtools|android-device|ios-high-perf-on|ios-high-perf-off> `
  --output <verified.json>
```
