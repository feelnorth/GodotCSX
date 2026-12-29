# GodotCSX Mini-Game Host, Signed Data Hot-Patch & WeChat Verification Workflow

## 1. Build & Package

Build a WebAssembly template and managed application with `-MiniGameHost` and `-ModuleProfile slim-2d-v2` (or legacy baseline `-ModuleProfile slim-2d`):

`slim-2d-v2` targets the current 2D acceptance scenes. Managed local time uses UTC (`InvariantTimezone`). Keep `slim-2d` for local time zone conversions or features removed from the profile, such as 2D physics. Recheck the profile against new scenes and PCK resources before switching an existing game.

```powershell
# Recommended STAGE1-014 low-footprint 2D profile (build_profile + unused module trim + official Mono rsp + minimal trimming + InvariantTimezone)
pwsh -NoProfile -File stage0/web/build-stage0.ps1 -Route net10 -Variant aot-strip -ModuleProfile slim-2d-v2 -MiniGameHost -GodotEditor <official-Godot-4.6.2>

# Legacy STAGE1-008..013 baseline profile (preserved untouched for A/B comparison)
pwsh -NoProfile -File stage0/web/build-stage0.ps1 -Route net10 -Variant aot-strip -ModuleProfile slim-2d -MiniGameHost -GodotEditor <official-Godot-4.6.2>
```

Package a build with strict budget enforcement (Main Package `≤ 4.00 MB`, `godot` subpackage `≤ 5.00 MB` with remaining headroom printed in MB as `GODOTCSX_GODOT_SUBPACKAGE_HEADROOM`, Total Package `≤ 30.00 MB`), `godot.wasm.br` decompression verification, PCK scene/source/hot-reload policy inspection, the bundled self-authored non-music PCM WAV test cue (`assets/stage1-test-cue.wav`, `0.018 MB`), the vendored Ed25519/SHA-256 verifiers (`0.037 MB`), and `project.config.json` with `setting.urlCheck = true` by default:

```powershell
# Default self-authored PCM WAV cue + optional Ed25519 PUBLIC key + embedded minimum patch version floor (never pass a private key)
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json> [--data-patch-pubkey <public-key.pem-or-b64>] [--data-patch-min-version 2]

# Optional: substitute an authorized local audio file (no third-party downloads)
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json> --audio-file <local-audio.wav>

# Optional: omit bundled cue to test missing-asset handling
node stage0/minigame/build-wechat-minigame.cjs <web-output> <package-output> --aot-strip --build-manifest <run/build-manifest.json> --no-audio-cue
```

The generated `game.json` declares `godot` (`subpackage/godot/`) and `assets` (`subpackage/assets/`) subpackages (with no empty `"workers"` field). At runtime, `Stage0MiniGameHost`:
- Loads `godot` and `assets` subpackages, acquires CSPRNG entropy via `wx.getRandomValues` -> `wx.getUserCryptoManager().getRandomValues` -> native `crypto.getRandomValues` (failing explicitly if no secure source exists, never falling back to `Math.random()`), emits `GODOTCSX_PACKAGE_IDENTITY=<JSON>`, reads `subpackage/assets/godot.pck.bin.txt`, prepares any signed data hot-patch (bounded by startup timeout), instantiates `WXWebAssembly.instantiate("subpackage/godot/godot.wasm.br", imports)` using the default proven **`sequential`** startup order, mounts the base PCK (and optional verified `/godotcsx-stage0/data-patch.pck`), and boots Godot.
- Tracks active touches (`start`, `move`, `end`, `cancel`), normalizes `changedTouches` & CSS-to-canvas `pixelRatio` scaling, bridges `touchcancel` intent and reason (`platform` vs `wx.onHide`) via `godotcsx_minigame_consume_touch_cancel`, cancels active touches on `wx.onHide`, and aligns `wx.onHide` / `wx.onShow` with `visibilitychange` + `blur` / `focus`.
- **WeChat Audio Adaptation & Capability Separation**:
  - Hides partial `AudioContext` when `AudioWorkletNode` is absent so Godot 4.6.2 cleanly selects `Dummy` without engine source patches (`godotMixerAudioStatus = unavailable_dummy_driver`).
  - Provides independent `wx.createInnerAudioContext` audio triggered from C# on user touch gestures, binds OS audio interruption listeners at host lifetime scope (`onAudioInterruptionBegin`/`End` are never unbound by `destroyHostAudio()`), reuses an un-destroyed context on failed `destroy()`, never resumes while hidden or still interrupted, and measures first-trigger vs retrigger API callback latencies independently.
  - Every automated log stamps `audible_verified=false`: callbacks, Chrome Worker simulation, and IDE `event-injection` NEVER prove human-audible output.

## 2. Stage 1 Signed Data Hot-Patch (ADR-0006 Layer 3 — Data Only, Zero Code Replacement)

Stage 1 data hot-patching updates **only** data files (configs, converted scenes, textures, audio, resources) and **never** replaces code (`.dll`, `.wasm`, `.js`, `.cs`, `.gd`, `.gdc`, or inline `GDScript` in `.tscn`/`.tres` are rejected by both the builder and the runtime verifier).

### 2.1 Cryptographic Signing, Key Hygiene & Vendored Code

- **Algorithm**: Ed25519 detached signatures over `"GODOTCSX-DATA-PATCH-V1\n" + canonicalSortedJson(manifestWithoutSignature)` + SHA-256 per-pack and per-file integrity.
- **Vendored Offline Crypto (`stage0/minigame/vendor/THIRD-PARTY-NOTICES.json`)**:
  - `tweetnacl@1.0.3` (`nacl-fast.min.js`, `0.031 MB`, Unlicense, Cure53 public security audit) — loaded via a verify-only guard so it **never** calls `require("crypto")` even when `self` or `self.crypto` is absent on real devices, and locks `randomBytes` to fail closed if no CSPRNG is present.
  - `fast-sha256@1.3.0` (`sha256.min.js`, `0.006 MB`, Unlicense, NIST FIPS 180-4 SHA-256 verified)
  - Zero runtime network fetches for crypto dependencies.
- **Hardening Invariants (STAGE1-013)**:
  - **Strict Manifest Whitelist**: Top-level, `pack`, and `files[]` objects accept ONLY whitelisted schema keys; unknown fields and `__proto__`/`constructor`/`prototype` are rejected prior to verification.
  - **Two-Version Storage Retention**: After atomically committing a new version, `DataPatchManager` retains ONLY the active version and the immediately previous version (`versions/v<N>`, `versions/v<prev>`); prune errors log `GODOTCSX_DATA_PATCH_PRUNE=WARN` and never damage the active committed version.
  - **Embedded Base-Package Floor**: `--data-patch-min-version <N>` embeds `minPatchVersion` into `code/data-patch-pubkey.js`; even if local `state.json` is deleted or corrupted, patches older than `minPatchVersion` are rejected as `version_downgrade`.
- **Signing Private Key Custody (MANDATORY)**:
  - **NEVER** commit, store, copy, or log a signing private key inside this repository, inside any delivered mini-game package, or in any log/report!
  - Production signing keys MUST live strictly outside the repository (HSM / CI secret store / external read-only key path) and be supplied ONLY via `--private-key <outside-repo-path>`, `GODOTCSX_DATA_PATCH_PRIVATE_KEY_FILE`, or `GODOTCSX_DATA_PATCH_PRIVATE_KEY_PEM`. `build-data-patch.cjs` actively refuses loading a private key from any path inside the repository.
  - Automated tests and local verification runs MUST generate ephemeral one-time Ed25519 keypairs in memory or an isolated system temp directory and delete them in `finally`.
  - Only the 32-byte Ed25519 **public key** is embedded in the main package (`code/data-patch-pubkey.js`).

### 2.2 Building & Mounting a Data Patch

```powershell
# Build a signed data hot-patch targeting a specific base package runtimePayloadFingerprint
node stage0/minigame/build-data-patch.cjs `
  --source-dir <changed-data-dir> `
  --preflight <base-acceptance-preflight.json> `
  --patch-version 2 `
  --private-key <outside-repo-ed25519-private.pem> `
  --output-dir <patch-output-dir>
```

At runtime (`code/data-patch-runtime.js` + `MonoWasmHost.cpp`):
1. Before Godot loads affected scenes (`editor_scene.tscn`, `data/stage1-config.json`), JS host checks/downloads the patch within `timeoutMs`, verifies the Ed25519 signature, `formatVersion === 1`, `baseRuntimePayloadFingerprint`, strictly monotonic `patchVersion` (rejecting downgrades and replays), data-only allowlist & path traversal guards, `patch.pck` SHA-256, and every unpacked file's SHA-256.
2. Downloads stage to a temporary directory and commit atomically to `versions/v<N>/` + `state.json`. Mid-download aborts or storage write failures clean up staging without damaging any previously committed version.
3. On verification pass, `runtime.js` writes `/godotcsx-stage0/data-patch.pck` to Emscripten VFS and passes `--data-patch-pack=/godotcsx-stage0/data-patch.pck`; `MonoWasmHost::boot()` loads managed DLLs strictly from the base pack FIRST, then mounts the data patch via Godot's built-in `ProjectSettings.load_resource_pack(..., true)` BEFORE loading `editor_scene.tscn` and `res://data/stage1-config.json`.
4. Any signature, hash, version, code-file, path-traversal, storage, abort, or timeout failure logs a readable `GODOTCSX_DATA_PATCH=FALLBACK_BASE|FALLBACK_PREVIOUS` line and falls back cleanly without breaking boot.
5. Local DevTools testing binds the patch HTTP server strictly to `127.0.0.1` (loopback), temporarily sets `setting.urlCheck = false` **only** inside the isolated staging copy, and restores `setting.urlCheck = true` + `appid = "touristappid"` on close, error, and timeout.

## 3. Automated Local Regressions (Not Real IDE / Device Proof)

- Host adapter & audio lifecycle regression: `node stage0/tests/minigame-host-regression.cjs`
- WeChat WASM static scanner regression: `node stage0/tests/wechat-wasm-scanner-regression.cjs`
- Full Editor / Stage 1 / STAGE1-009 / STAGE1-010 / STAGE1-011 / STAGE1-012 / STAGE1-013 / STAGE1-014 suite: `node --test stage0/web/editor/*.test.cjs`
- Chrome Dedicated Worker simulation (`chrome-host-smoke.html`): runs packaged `godot.wasm.br`, `godot.pck`, and `assets/stage1-test-cue.wav` with simulated WeChat APIs (`source=chrome-worker-simulation`), preserving backward regression compatibility for `legacy-009`, `stage1-010`, and `stage1-011` archives.

## 4. Reusable WeChat DevTools & Device Evidence Workflow

All commands keep archived builds (`stage1-007/` through `stage1-011/` including every subdirectory under `stage1-011/`) and `-ExistingRunDir` inputs **strictly read-only**, snapshot protected directories once at run start (so the run's newly created output directory is never falsely intercepted mid-run), copy the project into a fresh isolated staging subdirectory before opening, redact any real AppID/token/device serial from stdout/logs/reports, and stay strictly within local development & verification (**no upload, no external preview, no share, no review submission, no publish**).

- **Reviewer Rerun Directory Convention (`rerun-NN`)**: Independent review/verification reruns MUST write to sequential `rerun-NN` directories (e.g., `.generated-checks/work-orders/stage1/stage1-012/rerun-01`, `rerun-02`, ...), never inside existing `implementation-*`, `review-*`, `recheck-*`, `verification-*`, or `release-*` directories.

### 4.1 Shortest Full Local Verification Commands

STAGE1-016 adds explicit independent scene-switching & memory soak verification (`--stage1-scene-soak`, never run during normal player boot): repeated real multi-node `PackedScene` switching (`res://editor_scene.tscn` -> `res://scenes/soak_arena.tscn` -> new `res://editor_scene.tscn` via `queue_free()` in the same `MonoWasmHost` and WASM instance), alternating 4 two-script shared `MainLoopGate` async scenarios (`MyCSharpNode` and `HudPanelNode` each independently invoking `WaitAsync` on the same gate with per-participant identity, suspend/resume frames, thread, cleanup, and stale-token rejection), exact round/tail frame attribution separating frame delta from operation duration, per-round NDJSON streaming with strict real `BASELINE`/`FINAL` CDP `Runtime.getHeapUsage` sampling (no fallback to round samples), stream-order `cdpTimestamp` (Chrome) and `tMono`/`t` (WeChat DevTools) monotonicity & `elapsed_sec` alignment, strictly-rising 3-window memory trend flagging requiring reproducible isolated non-formal `--memory-diagnostic` proof (`stage0/web/diagnose-desktop-js-heap.mjs`, sharing checkpoint convergence recomputation via `stage0/web/memory-diagnostic-lib.cjs`, mandatory build/package fingerprint binding, and verifier-owned explained growth caps — never running forced GC during formal soak), bounded append-NDJSON DevTools capture, Desktop Web (`>= 10 min` and `>= 300 rounds`), Chrome Dedicated Worker (`>= 2 min` and `>= 60 rounds`, strictly propagating `null` for unavailable Worker JS heap and rejecting main-page heap substitution), WeChat DevTools (`>= 10 rounds` + post-switch touch), fixed-cadence paired A/B (`>= 4` cadence-matched alternating pairs vs STAGE1-015 recomputed from raw benchmark files), archived Workers 009–015, all 6 DevTools sessions, 1,000-node zero-alloc steady-state benchmark, 3-endpoint log diff vs STAGE1-015, and 100% self-contained dual-clock unit regressions (including all 87+ soak negatives, 18+ diagnostic contract negatives, 3+ DevTools clock negatives, 15 paired-A/B negatives, and 4 unaltered controls on strict CLI flags).

```powershell
# STAGE1-016 selects the next free rerun-NN after delivery (e.g. rerun-07). No preview QR.
$delivery016 = Get-Content .generated-checks/work-orders/stage1/stage1-016/implementation-04/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-016.ps1 `
  -ModuleProfile slim-2d-v2 `
  -ExistingRunDir $delivery016.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"

# Reproducible isolated V8 heap & Emscripten allocator diagnostics (non-formal; separate Chrome session):
node stage0/web/diagnose-desktop-js-heap.mjs --mode desktop-web --web-dir "<buildRunDirectory>/web" --output "<dir>/desktop-js-heap-diagnostic.json"
node stage0/web/diagnose-desktop-js-heap.mjs --mode worker-main-page --package-dir "<acceptance-package>" --web-dir "<buildRunDirectory>/web" --rounds 60 --min-seconds 120 --output "<dir>/worker-mainpage-js-heap-diagnostic.json"

# STAGE1-016 shortest full verification rerun from Git Bash (UTF-8 / gb2312 safe; use forward slashes for -AppIdConfig):
# pwsh -NoProfile -File stage0/web/editor/run-stage1-016.ps1 -ModuleProfile slim-2d-v2 -ExistingRunDir "<buildRunDirectory>" -AppIdConfig "<authorized-public-project.config.json>"
```

STAGE1-015 checks desktop Web (including Stage 1-015 cross-frame async, multi-waiter shared `MainLoopGate` safe-point dispatch — each awaiting script must call `WaitAsync(...)` independently rather than sharing one returned `Task<int>` — lifetime safety, and exception semantics), isolated desktop Web & Chrome Worker fault-injection boundary runs, 1,000-node managed allocation calibration & steady-state measurement, 4-pair alternating A/B performance comparison vs STAGE1-014, the current Worker and archived Workers 009 through 014, five IDE sessions (including Stage 1-015 DevTools evidence), 3-endpoint startup log diff vs STAGE1-014, host and scanner regressions, and the unit suite at real time and 30 days ahead. The clock shift applies only to the second Node test run.

DevTools sessions wait for the closed project's `autoPort` to stop listening plus IDE quiescence before starting the next session, log `environment_timeout` vs `verification_failure` distinctly in `devtools-sessions.log`, retry **at most once** ONLY on `environment_timeout`, and NEVER retry on `verification_failure`.

```powershell
# STAGE1-015 selects the next free rerun-NN after delivery. No preview QR.
$delivery015 = Get-Content .generated-checks/work-orders/stage1/stage1-015/implementation-04/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-015.ps1 `
  -ModuleProfile slim-2d-v2 `
  -ExistingRunDir $delivery015.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-015 shortest full verification rerun from Git Bash (UTF-8 / gb2312 safe):
# pwsh -NoProfile -File stage0/web/editor/run-stage1-015.ps1 -ModuleProfile slim-2d-v2 -ExistingRunDir "<buildRunDirectory>" -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-014 selects the next free rerun-NN after delivery. No preview QR.
$delivery014 = Get-Content .generated-checks/work-orders/stage1/stage1-014/implementation-01/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-014.ps1 `
  -ModuleProfile slim-2d-v2 `
  -ExistingRunDir $delivery014.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-014 shortest full verification rerun from Git Bash (UTF-8 / gb2312 safe):
# pwsh -NoProfile -File stage0/web/editor/run-stage1-014.ps1 -ModuleProfile slim-2d-v2 -ExistingRunDir "<buildRunDirectory>" -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-013 shortest full verification rerun (writes to rerun-19; note parameter name is -AppIdConfig)
$delivery013 = Get-Content .generated-checks/work-orders/stage1/stage1-013/implementation-06/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-013.ps1 `
  -OutputDir ".generated-checks/work-orders/stage1/stage1-013/rerun-19" `
  -ExistingRunDir $delivery013.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-012 shortest verification rerun (writes to rerun-01; note parameter name is -AppIdConfig)
$delivery = Get-Content .generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-012.ps1 `
  -OutputDir ".generated-checks/work-orders/stage1/stage1-012/rerun-01" `
  -ExistingRunDir $delivery.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"

# STAGE1-011 legacy verification rerun (corrected parameter name: -AppIdConfig)
$delivery011 = Get-Content .generated-checks/work-orders/stage1/stage1-011/implementation-03/acceptance.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File stage0/web/editor/run-stage1-011.ps1 `
  -OutputDir ".generated-checks/work-orders/stage1/stage1-011/rerun-04" `
  -ExistingRunDir $delivery011.deliveredAcceptancePackage.buildRunDirectory `
  -AppIdConfig "<authorized-public-project.config.json>"
```

### 4.1b One-Click Android Preview QR Generation (Preview ONLY — No Upload/Publish)

Generates a time-limited WeChat DevTools **preview** QR PNG from an isolated copy containing the on-screen Android Acceptance Panel (`code/android-acceptance-panel.js`) and acceptance-only vendored compression (`code/vendor/fflate-0.8.2.umd.min.js`, MIT, SHA-256 locked — never added to base `acceptance-package`), verifies `cli islogin` first (stopping cleanly if unauthenticated; never calls `cli login` or `upload`), records package fingerprint & QR path, and scrubs AppID + restores `urlCheck = true` in `finally`. The panel protects each `wx` hook individually (degrading safely to `wx.showActionSheet`/`wx.showModal` on read-only/frozen/getter-only `wx` without blocking game boot), calibrates microsecond `Performance.now()` clocks against `Date.now()`, runs an offline RFC 8032 `tweetnacl` self-test, fires buttons on `touchend` inside the same button, throttles 2D redraws to `<= 4 Hz` with dirty-only GL texture uploads, checks `wx.getAppBaseInfo().enableDebug` on startup (showing a top warning banner when `false`), displays a lock-screen short hint while item #6 (`按住取消`) is pending, requires selecting `[听到了]`/`[没听到]` before exporting in normal mode (R11), and exports the frozen compressed snapshot as single-line `<= 2,000`-character chunks (`<<<GODOTCSX_ACCEPTANCE_CHUNK ...>>>BASE64<<<END_GODOTCSX_ACCEPTANCE_CHUNK ...>>>`) directly to vConsole via raw `console.log` (bypassing `panel.records` so chunks never nest) followed by `GODOTCSX_ACCEPTANCE_PANEL_CONSOLE_EXPORT=PASS`:
- When `enableDebug === true`: skips clipboard and `showKeyboard` completely and pops a single modal instructing the user to export the vConsole log file to PC.
- When `enableDebug` is `false` or unreadable: retains the frozen-snapshot copy fallback (`setClipboardData` -> `wx.showKeyboard(..., confirmHold: false)`) with chunks capped at `<= 4,500` characters.

```powershell
node stage0/minigame/generate-wechat-preview-qr.cjs `
  --acceptance .generated-checks/work-orders/stage1/stage1-013/implementation-06/acceptance.json `
  --appid-config "<authorized-public-project.config.json>" `
  --output-dir .generated-checks/work-orders/stage1/stage1-013/formal-qr-03 `
  --cli-path "D:\soft\微信开发工具\微信web开发者工具\cli.bat"
```

After the user enables debug mode (`···` -> `开发调试`/`打开调试`), completes the checklist in the lower-half test zone, taps `[听到了]` or `[没听到]`, taps `[导出记录]`, exports the vConsole log file (`vconsole_xxx.log`) to PC, and drops it into the workspace/chat, verify **zero-edit** directly on the unmodified vConsole log file (supports `[log] ` prefixes, CRLF, 1,000-line ring-buffer eviction of earlier boot lines, multiple re-exports picking the newest complete `capturedAt` group, byte-identical duplicate deduplication, explicit `found=k/n missing=...` errors on incomplete groups, an actionable error when a vConsole log contains no exported chunk blocks, `manual-lifecycle` `>= 3` qualified cycles with pass-through extra cycles, and Godot coalesced drag move pairing via C# `touch_delta`):

```powershell
# Standard zero-edit import (on-screen [听到了]/[没听到] tap recorded as source='panel-button')
node stage0/minigame/import-wechat-evidence.cjs import `
  --preflight .generated-checks/work-orders/stage1/stage1-013/implementation-06/acceptance-preflight.json `
  --raw <vconsole_xxx.log> `
  --target android-device `
  --output .generated-checks/work-orders/stage1/stage1-013/android-imported/android.verified.json

# R10 operator-statement import (ONLY when the raw unmodified record has NO on-screen button decision / audibleDecision='pending'):
# Keeps the raw file 100% unmodified, still enforces the full host audio chain, rejects overriding an existing button tap,
# requires confirmedAt within [capturedAt, importTime] and non-empty --cue-description, and tags source='operator-statement'.
node stage0/minigame/import-wechat-evidence.cjs import `
  --preflight .generated-checks/work-orders/stage1/stage1-013/implementation-05/acceptance-preflight.json `
  --raw <vconsole_xxx.log> `
  --target android-device `
  --heard-audio yes `
  --operator-confirmed `
  --audible-source operator-statement `
  --confirmed-at <ISO-8601-timestamp> `
  --cue-description "<operator confirmation statement>" `
  --output .generated-checks/work-orders/stage1/stage1-013/android-imported/android.verified.json
```

### 4.2 Read-only Preflight, Isolated Launch & Diagnostic / Data-Patch Capture

```powershell
node stage0/minigame/wechat-devtools-workflow.cjs preflight `
  --acceptance .generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance.json `
  --output <dir>/preflight.json

node stage0/minigame/wechat-devtools-workflow.cjs launch `
  --acceptance .generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance.json `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir .generated-checks/work-orders/stage1/stage1-012/local-probe `
  --cli-path "D:\soft\微信开发工具\微信web开发者工具\cli.bat" `
  --close-after

# Loopback data hot-patch capture (temporarily disables urlCheck ONLY in isolated copy; restores urlCheck=true & touristappid in finally)
node stage0/minigame/capture-devtools-diagnostic.cjs `
  --package-dir <acceptance-package> --run-dir <build-run-dir> `
  --appid-config "<path-to-authorized-public-project.config.json>" `
  --output-dir <dir>/diagnostic-runs --wrapper-version 6 --flush-mode coalesced --startup-mode sequential `
  --data-patch-url "http://127.0.0.1:<port>/patch-manifest.json" --data-patch-pubkey "<base64-ed25519-pubkey>"
```

### 4.3 Zero-Edit Evidence Import & Multi-Environment Summary

- `create-sidecar`, `import`, `summarize`, and `verify-log` ALWAYS recompute `packageFingerprint`, `wasmDecompressedSha256`, `pckSha256`, and (for STAGE1-011+ packages) `runtimePayloadFingerprint` directly from the delivered package on disk (`preflight.sourcePackageDir`), rejecting missing packages, mismatches, or stripped `runtimePayloadFingerprint` while keeping 009/010 legacy DevTools diagnostic replay working.
- In `summarize`, each populated environment slot reports `evidenceAccepted: true` alongside an aggregated `status` (`passed` / `failed` / `blocked`) computed strictly from capability verdicts — if any capability is `failed` (e.g., operator recorded `--heard-audio no --operator-confirmed`), the slot's overall `status` is **`failed`** (never `passed`).
- Verification tools prove internal consistency across hashes, fingerprints, and logs—they cannot by themselves prove a text log originated on a physical handset, so real-device acceptance still requires operator sign-off and disciplined capture procedures.

```powershell
node stage0/minigame/import-wechat-evidence.cjs import `
  --preflight .generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance-preflight.json `
  --raw <unmodified-android-vconsole.txt> --meta <dir>/android-sidecar.json `
  --target android-device --touch-source manual-touch --lifecycle-source manual-lifecycle `
  --heard-audio yes --operator-confirmed --cue-description "Two 440Hz->660Hz non-music beeps heard clearly from speaker" `
  --output <dir>/android-imported.json

node stage0/minigame/import-wechat-evidence.cjs summarize `
  --preflight .generated-checks/work-orders/stage1/stage1-012/implementation-01/acceptance-preflight.json `
  --inputs <dir>/devtools-manual.json <dir>/android-imported.json <dir>/ios-on-imported.json <dir>/ios-off-imported.json `
  --output <dir>/multi-env-summary.json
```

---

## 5. STAGE1-017 Soak Evidence Hardening & Runner Hygiene

`stage0/web/editor/run-stage1-017.ps1` reuses the verified `slim-2d-v2` Web build read-only (defaulting to `stage1-016/implementation-02`) and runs the full STAGE1-016/017 acceptance matrix with strict evidence binding and runner hygiene:

```powershell
# Full STAGE1-017 verification (PowerShell 7; auto-selects rerun-01, rerun-02... if implementation-01/acceptance.json exists)
pwsh -NoProfile -File stage0/web/editor/run-stage1-017.ps1 `
  -AppIdConfig "<path-to-authorized-public-project.config.json>"
```

Key guarantees enforced by `stage0/web/memory-diagnostic-lib.cjs`, `stage0/web/runner-hygiene-lib.cjs`, and `stage0/web/editor/verify-stage1-016.cjs`:
1. **Per-round slope memory convergence**: `evaluateDiagnosticCheckpoints` computes per-segment `slopeMBPerRound` across arbitrary (including unequal) checkpoint intervals, rejecting slow uniform linear growth (`insufficient_convergence_evidence`) as well as hard-ceiling breaches (`confirmed_growth`).
2. **Stream integrity & anti-cross-batch binding (`--require-evidence-binding`)**: Soak runners emit `GODOTCSX_SOAK_RUN_HEADER` (`seq: 0`) plus per-record `seq`/`evidenceRunId`, SHA-256 digests (`ndjsonSha256`, `canonicalRecordsSha256`), and diagnostic `linkedFormalRun`; legacy 016 records remain readable read-only without `--require-evidence-binding` with `evidenceBindingStatus.mode = "legacy_read_only"` and `cannotPassStrictStage1017Acceptance = true`.
3. **WeChat DevTools tight clocks**: `max(0.10 s, 25%)` per round step, `max(0.25 s, 8%)` full span, wall vs monotonic coherence, and `BASELINE -> FINAL` span reconciliation.
4. **Paired A/B path containment (`--evidence-root`)**: Every `rawFile` must canonically resolve strictly inside `--evidence-root` (rejecting absolute escapes, `..` traversal, sibling-prefix paths, symlinks/NTFS junctions, and external copies) while keeping normal directory relocation working via relative paths.
5. **Frame rate observability**: `frameRateObservability` reports measured FPS, implied refresh Hz, and throttling assessment; soak pass/fail never depends on raw FPS, while performance comparisons rely exclusively on cadence-matched alternating A/B pairs.
6. **Owned Chrome temp hygiene (`chrome-temp-hygiene.json`)**: Every Chrome profile directory carries `.godotcsx-owned-temp.json`; only owned process trees are terminated (`taskkill /F /T /PID`), canonical containment inside `os.tmpdir()` and ownership are verified, symlinks/junctions are never followed, and historical directories or unrelated processes are never touched.
7. **Console code page restoration (`console-hygiene.json`)**: Session-only capture/restore of Windows console input/output code pages across PowerShell 7, Git Bash, and `runDevToolsCli` (`cli.bat`) on success, failure, and timeout without altering user or system registry settings.

Self-contained verification suite (zero `.generated-checks/` dependency):
```powershell
node --test stage0/web/editor/verify-stage1-017.test.cjs
```
