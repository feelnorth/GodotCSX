# GodotCSX

**GodotCSX** 是面向 **H5 Web 与微信小游戏** 的商业 2D C# 运行时与工程化工具链：使用**标准官方 Godot 4.6.2 编辑器**（零魔改编辑器）+ **官方 `.NET 10` Mono `browser-wasm` `aot-strip` 全静态 AOT**，实现**业务 C# 脚本 100% `0.000 MB` 可执行 IL 零残留**、**`slim-2d-v2` 极简分包（`godot.wasm.br = 3.426 MB`）**与 **Ed25519 签名 LiveOps 数据热更**。

---

## 核心技术特性

- **标准 Godot 4.6.2 编辑器无缝工作流**：通过 [sdk/addons/godotcsx/](file:///E:/project/cocos/workspace/godot/GodotCSX/sdk/addons/godotcsx/plugin.cfg) 编辑器插件与 Roslyn `ExportGenerator`，在官方原版 Godot 4.6.2 编辑器中直接挂载 C# 脚本并在 Inspector 中可视化编辑 6 类强类型 `[Export]` 属性（`int`、`bool`、`float`、`string`、`Vector2`、`Color`）。
- **独立零反射 SDK（`sdk/GodotCSX.Runtime`）**：任意外部商业 `.csproj` 直接引用 [GodotCSX.Runtime.props](file:///E:/project/cocos/workspace/godot/GodotCSX/sdk/GodotCSX.Runtime/GodotCSX.Runtime.props)，提供 `NodeScript` / `Node2DScript` / `ControlScript` 基类、145 槽位原生绑定表、`SaveStorage`、`GameConfig`、`PlatformAudio`、`PointerInputDispatcher`、`AppLifecycleDispatcher` 与 `MainLoopScheduler` / `NodeLifetimeToken`。
- **商业级 AOT 零业务 IL 与合规门禁**：采用 `.NET 10` `AOTMode=LLVMOnlyInterp` + `WasmStripILAfterAOT=true`，商业示范工程全部 6 个业务脚本类与 9 个运行时/桥接核心类均达到 **100% `0.000 MB` 可执行 IL**、`0` 裁剪警告、`0` `.cs` 源码入包，并通过微信 `strict` 与 `strict-full` WASM 静态兼容性扫描。
- **跨端持久化存档与 Ed25519 签名 LiveOps 热更**：
  - `Godot.SaveStorage` 在桌面 Web 对接 `window.localStorage`、在微信小游戏对接 `wx.storageSync`（附 `wxfile://usr/godotcsx_save/` 原子兜底），配合 `.NET 10` 源生成 `[JsonSerializable]` 实现零反射跨重载存档；
  - `Godot.GameConfig` 配合 Ed25519 签名纯数据热更包（绑定基础包运行期 SHA-256 指纹与单调版本），验签通过即刻覆盖配置表，签名篡改或跨包指纹错配 100% `fail-closed` 回退至基础包。

---

## 商业示范工程实测基线（`samples/commercial-2d-game/` · `StarfallVanguard`）

> 全部体积与内存指标统一使用 **`MB`（`1 MB = 1,048,576 bytes`）**，稳态分配使用 **`MB/帧`**，耗时使用 **`ms`**。

| 指标 | 实测值 | 发布门禁 | 状态 |
| --- | ---: | ---: | --- |
| `godot.wasm` 原始 / `godot.wasm.br`（`godot` 分包） | `16.058 MB` / **`3.426 MB`** | `<= 3.600 MB`（微信单分包硬上限 `5.000 MB`） | **PASS** |
| 微信小游戏主包（宿主 JS + Ed25519 + 音频资源） | **`0.540 MB`** | `<= 4.000 MB` | **PASS** |
| 微信小游戏 `assets` 分包（`godot.pck`） | `1.370 MB`（Brotli `0.326 MB`） | — | **PASS** |
| 微信小游戏全包总计 | **`5.336 MB`** | `<= 30.000 MB` | **PASS** |
| 业务 C# 脚本 + 运行时核心类可执行 IL（15 个类型） | **`0.000 MB`**（`0` 方法残留） | `0.000 MB`（100% 零 IL） | **PASS** |
| 桌面 Web Chrome 30 轮三场景实战长测 + 重载恢复 | 30 轮全通，480 稳态帧 **`0.000000 MB/帧`**，重载 `loaded_prev=1` 精确恢复；冷首帧 `3357.92 ms` / 复载首帧 `738.86 ms`；峰值 WASM 内存 `46.125 MB` | `>= 30` 轮、0 泄漏、精确持久化 | **PASS** |
| Chrome 小游戏 Worker 15 轮 + LiveOps v2 热更 + 双负例 | 15 轮全通（240 稳态帧 **`0.000000 MB/帧`**），`v2` 签名热更即时生效，篡改签名与跨包指纹错配均 `FALLBACK_BASE`；峰值 WASM 内存 `46.125 MB` | `>= 15` 轮 + 热更正反例全通 | **PASS** |
| 本机微信开发者工具 5 轮三场景长测 | 5 轮全通（80 稳态帧 **`0.000000 MB/帧`**），`active_scripts=1` / `active_gchandles=1` | `>= 5` 轮、0 异常 | **PASS** |

---

## 仓库目录结构

```text
GodotCSX/
├── sdk/
│   ├── GodotCSX.Runtime/          # 独立可引用的商业运行时 SDK (.props/.csproj/PlatformServices/RuntimeExports)
│   └── addons/godotcsx/           # 标准 Godot 4.6.2 编辑器 C# 插件 (plugin.cfg / plugin.gd / csharp_loader.gd)
├── tools/
│   ├── godotcsx-cli.cjs           # 商业工程 CLI (init / sync-addon / check-project)
│   ├── build-commercial-project.ps1  # 一键构建 Web + 微信小游戏分包 + Ed25519 数据热更 + 零 IL/WASM 门禁
│   └── verify-commercial-release.ps1 # 三端长测、5 场景编辑器核验与发布总门禁脚本
├── samples/
│   └── commercial-2d-game/        # 独立 2D 垂直切片商业示范工程《星陨先锋 StarfallVanguard》（3 场景 + 2 预制体）
├── docs/
│   ├── commercial-developer-guide.md # 商业项目接入与研发指南
│   └── adr/                       # 架构决策记录 (ADR)
└── stage0/                        # 引擎静态模块源码 (godotcsx_web_static)、小游戏宿主桥接与回归测试集
```

---

## 快速开始

> 完整环境要求、API 速查与零 IL 编码规范请阅读 [docs/commercial-developer-guide.md](file:///E:/project/cocos/workspace/godot/GodotCSX/docs/commercial-developer-guide.md)。

### 1. 创建新商业 2D 工程
```powershell
node tools/godotcsx-cli.cjs init --project-dir my-2d-game --name MyCommercialGame
node tools/godotcsx-cli.cjs check-project --project-dir my-2d-game
```

### 2. 同步编辑器插件（SDK 升级后）
```powershell
node tools/godotcsx-cli.cjs sync-addon --project-dir my-2d-game
```

### 3. 一键构建 H5 Web 包与微信小游戏分包（`aot-strip` + `slim-2d-v2`）
```powershell
pwsh -NoProfile -File tools/build-commercial-project.ps1 `
  -ProjectDir samples/commercial-2d-game `
  -OutputDir dist/starfall-vanguard `
  -Variant aot-strip `
  -ModuleProfile slim-2d-v2 `
  -UpdateEditorMetadata
```

### 4. 运行商业示范工程三端发布总门禁验收
```powershell
pwsh -NoProfile -File tools/verify-commercial-release.ps1 `
  -ProjectDir samples/commercial-2d-game `
  -OutputDir .generated-checks/work-orders/stage2/stage2-003/rerun-01 `
  -ModuleProfile slim-2d-v2 `
  -Jobs 10
```
*(如需同时自动运行本机微信开发者工具 5 轮长测，可附加 `-AppIdConfig <公开 project.config.json 路径>`，脚本仅向临时隔离副本注入并自动脱敏还原。)*

---

## 诚实的安全与平台边界

1. **服务端权威结算**：客户端 `aot-strip` 与 `SaveStorage` 仅用于本地进度持久化与降低逆向暴露面，**不可替代服务端权威校验**；涉及排行、内购、竞技奖励的商业逻辑必须在服务端完成验算与防作弊校验。
2. **单线程 WebAssembly 模型**：为兼容微信小游戏与无 COOP/COEP 头的常规 Web 托管环境，运行时采用单线程 WASM（`threads=no`），异步调度基于 `MainLoopScheduler` 主线程帧泵，不依赖 `SharedArrayBuffer` 或多线程 `Task.Run`。
3. **微信小游戏音频路径**：微信小游戏宿主下 Godot 原生混音器以 `Dummy` 驱动运行，音效须统一通过 `Godot.PlatformAudio.PlaySfx` 桥接至 `wx.createInnerAudioContext` 独立通道，并受平台用户手势解锁与前后台中断策略约束。
4. **真机发版核验**：自动化验收覆盖标准 Godot 编辑器、桌面 Web Chrome、Chrome 小游戏 Worker 与本机微信开发者工具；正式上线提审前仍须按团队常规流程在目标 Android 与 iOS（高性能/普通双模式）真机完成预览扫码、触控与人工听感复核。
