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

The generated `game.json` declares `godot` (`subpackage/godot/`) and `assets` (`subpackage/assets/`) subpackages (with no empty `"workers"` field). Both have a `game.js` entry file, and the main `game.js` loads `Stage0MiniGameHost` via `index.js` -> `code/runtime.js`. At runtime, `Stage0MiniGameHost` loads both subpackages, calls `WXWebAssembly.instantiate("subpackage/godot/godot.wasm.br", imports)`, reads `subpackage/assets/godot.pck.bin.txt` (`.txt` satisfies WeChat's code-package allowlist while keeping raw PCK binary content), mounts it into Emscripten FS, supplies CSPRNG entropy via `wx.getRandomValues` -> `wx.getUserCryptoManager().getRandomValues` -> native `crypto.getRandomValues` (failing explicitly if no secure source exists, never falling back to `Math.random()`), adapts touch/lifecycle events while preserving read-only/non-configurable host globals (`canvas.parentElement`, `document`, `URL`, `Blob`), and boots Godot.

## 2. Automated Local Regressions (Not Real IDE / Device Proof)

- Host adapter unit regression: `node stage0/tests/minigame-host-regression.cjs`
- WeChat WASM static scanner regression: `node stage0/tests/wechat-wasm-scanner-regression.cjs`
- Editor / Stage 1 / STAGE1-009 suite: `node --test stage0/web/editor/*.test.cjs`
- Chrome Dedicated Worker simulation (`chrome-host-smoke.html`): runs the real packaged `godot.wasm.br` and `godot.pck` with simulated `wx` / `WXWebAssembly` APIs. Per ADR-0006, Chrome Worker regression is accounted for separately and **never** substitutes for WeChat Developer Tools or physical Android/iOS device evidence.

## 3. Reusable WeChat DevTools Local Verification Workflow

All commands keep archived builds (`stage1-007/`, `stage1-008/`, etc.) **strictly read-only**, copy the project into an isolated staging directory before opening, redact any real AppID/token from stdout/logs/reports, and stay strictly within local development & verification (**no upload, no review submission, no external share, no publish**).

### 3.1 Read-only Package Preflight

Verifies the repackaged `STAGE1-009` mini-game package (paired with the read-only `STAGE1-008` `baseline-aot-strip` build run) — checking matrix/manifest/disk SHA-256 alignment, `game.js` / `index.js` / `game.json` subpackages (and rejecting legacy empty `"workers": ""`), raw & decompressed `godot.wasm.br`, `godot.runtime.js`, PCK dual scenes & 4 scripts, source/hot-reload exclusion, and MB budgets:

```powershell
# Using the repackaged STAGE1-009 acceptance package + read-only STAGE1-008 run
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --package-dir .generated-checks/work-orders/stage1/stage1-009/implementation-03/acceptance-package `
  --run-dir .generated-checks/work-orders/stage1/stage1-008/implementation-01/matrix/baseline-aot-strip/minigame/run-8fb76fbe044743ebaae9b063936aa57f `
  --output <dir>/preflight.json

# Or directly via STAGE1-009 acceptance.json
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --acceptance .generated-checks/work-orders/stage1/stage1-009/implementation-03/acceptance.json `
  --output <dir>/preflight.json
```

> Note: Running `preflight` directly against the archived `stage1-008/implementation-01/.../minigame-package` intentionally fails because that read-only archive retains `"workers": ""` in `game.json` (which triggers `Error: game.json: ["workers"]` in WeChat DevTools). Always target the repackaged `STAGE1-009` `acceptance-package` paired with the read-only `STAGE1-008` run directory.

### 3.2 Isolated Copy & WeChat DevTools Launch / Probe

Copies the preflight-verified package into a fresh unique isolated subdirectory (never deleting or overwriting pre-existing caller files), resolves AppID in priority order (`--appid` > `GODOTCSX_WECHAT_APP_ID` > optional `--appid-config <public-project.config.json>`), injects **only** `appid` (plus `urlCheck: false`) and aligns `compileType` to `"game"` in the isolated copy without copying legacy settings or downgrading `libVersion`, rejects any `project.private.config.json`, redacts raw AppIDs from all outputs/logs, re-checks budgets, probes the local WeChat DevTools CLI (`islogin`, `open --project <staged>`), and scrubs `appid` back to `touristappid` on `--close-after` (including on abnormal exit):

```powershell
# Option A: pass via process environment variable (never commit or log it)
# $env:GODOTCSX_WECHAT_APP_ID = "<your-minigame-appid>"

# Option B: read ONLY `appid` from an explicit public project.config.json (never hardcoded)
node stage0/minigame/wechat-devtools-workflow.cjs launch `
  --package-dir .generated-checks/work-orders/stage1/stage1-009/implementation-03/acceptance-package `
  --run-dir .generated-checks/work-orders/stage1/stage1-008/implementation-01/matrix/baseline-aot-strip/minigame/run-8fb76fbe044743ebaae9b063936aa57f `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir .generated-checks/work-orders/stage1/stage1-009/local-probe `
  --cli-path "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  --close-after
```

The standalone launcher `stage0/minigame/open-wechat-devtools-project.cjs` also defaults to the repackaged `STAGE1-009` package, accepts `--run-dir` and `--acceptance`, enforces preflight + non-destructive unique subdirectory staging under `--isolated-dir` + AppID redaction, and supports `--preflight-only` and `--stage-only`:

```powershell
node stage0/minigame/open-wechat-devtools-project.cjs `
  "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  .generated-checks/work-orders/stage1/stage1-009/implementation-03/acceptance-package `
  --run-dir .generated-checks/work-orders/stage1/stage1-008/implementation-01/matrix/baseline-aot-strip/minigame/run-8fb76fbe044743ebaae9b063936aa57f `
  --isolated-dir .generated-checks/work-orders/stage1/stage1-009/local-open `
  --preflight-only
```

### 3.4 Isolated DevTools Console-Mirror Capture (When `App.enableLog` Is Unavailable for MiniGames)

WeChat DevTools `compileType=game` automator connections expose `Tool.getInfo`, while `App.enableLog` may time out on MiniGames. To capture real simulator console output without modifying the clean acceptance package, `stage0/minigame/capture-devtools-diagnostic.cjs` creates a separate isolated copy where **only** `game.js` mirrors `console.*` / `wx.onError` / `wx.onUnhandledRejection` into a unique `wx.env.USER_DATA_PATH/godotcsx-stage1-009-<runId>.json` file, verifies SHA-256 identity of all 10 runtime/asset files (`code/runtime.js`, `code/godot.runtime.js`, `godot.wasm.br`, `godot.pck.bin.txt`, etc.), redacts secrets, and scrubs `appid` back to `touristappid` after closing:

```powershell
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> `
  --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs `
  --timeout-ms 45000
```

Keep the clean unmodified acceptance package (`launch --close-after` + `post-open-audit.json`) and any diagnostic console-mirror copy clearly separated in reports and verification manifests.

### 3.3 Real Runtime Log Verification (WeChat DevTools & Real Devices)

Generate a package-bound capture template for `wechat-devtools`, `android-device`, `ios-high-perf-on`, or `ios-high-perf-off`:

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs device-template `
  --preflight <dir>/preflight.json `
  --target wechat-devtools `
  --output <dir>/ide-capture-template.json
```

Fill in the captured Console / vConsole lines, device/base-lib info, and real touch / background-resume observations, then run strict verification:

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs verify-log `
  --preflight <dir>/preflight.json `
  --log <captured-log.json> `
  --target wechat-devtools `
  --output <dir>/ide-verified.json
```

`verify-log` checks:
- **Real `game.js` host markers** (`GODOTCSX_SUBPACKAGE_GODOT=PASS`, `GODOTCSX_SUBPACKAGE_ASSETS=PASS`, `GODOTCSX_MINIGAME_WASM=PASS`, `GODOTCSX_MINIGAME_PCK=PASS`, `GODOTCSX_ENGINE=PASS`) — and **rejects** Chrome-simulation-only markers (`GODOTCSX_WX_WASM_PATH=PASS`, `GODOTCSX_MINIGAME_TOUCH=PASS`, `GODOTCSX_MINIGAME_HOST=PASS`, `GODOTCSX_MINIGAME_CHECK_*`, `GODOTCSX_MINIGAME_RECORD_SAVED=`) so Chrome Worker logs cannot masquerade as IDE/device evidence.
- **Package binding & freshness**: rejects stale timestamps (`capturedAt < packageGeneratedAt`) or mismatched `sourcePackageFingerprint` / `wasmDecompressedSha256` / `pckSha256`.
- **Stage 1 full runtime checks**: first frame, all 8 `GODOTCSX_AOT_MODULE_REGISTERED=` modules including `GodotCSX.Stage0.Managed`, `GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP` (no `HOT_RELOAD=PASS`), `GODOTCSX_NATIVE_ENTRY_VERIFIED`, 4 scripts, dual scenes, Signal, `QueueFree`, and `0` fatal errors anywhere in the log (including after `=PASS` markers).
- **Real interaction & lifecycle**: touch input and background/foreground resume (`onHide` -> `onShow` -> continued ticks) are tracked separately from real events and never forged.
