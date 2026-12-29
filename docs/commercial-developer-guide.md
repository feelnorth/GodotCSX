# GodotCSX 商业 2D 项目接入与研发指南

> **适用版本**：Godot 4.6.2（官方标准版编辑器）+ `.NET 10`（Mono `browser-wasm` `aot-strip`）+ `slim-2d-v2` 裁减配置  
> **全局度量规范**：本文档中所有体积、包体预算与内存指标均以 **`MB`（`1 MB = 1,048,576 bytes`）** 与 **`MB/帧`** 表示，耗时以 **`ms`** 表示。

---

## 1. 环境要求与目录布局

### 1.1 开发环境依赖
- **Godot 4.6.2 官方标准版编辑器**（Windows `Godot_v4.6.2-stable_win64_console.exe` 或桌面 GUI 版，无需任何自定义魔改编辑器）
- **PowerShell 7+**（`pwsh`）
- **Node.js 20+**（用于 CLI 脚手架、资源打包、签名热更、WASM 静态兼容扫描与自动化验收）
- **Python 3 + SCons** 与 **Emscripten 4.0.23**（由仓库工作区 `.tools/` 与 `stage0/` 管线自动定位）
- **官方 `.NET 10` SDK + `wasm-tools` workload**（仓库隔离目录 `.tools/dotnet-10`，严禁修改官方 SDK 源码）
- **可选（本地小游戏联调）**：Google Chrome 与微信开发者工具

### 1.2 推荐商业工程目录结构
以完整三场景示范工程 [samples/commercial-2d-game/](file:///E:/project/cocos/workspace/godot/GodotCSX/samples/commercial-2d-game/project.godot) 为标准模板：

```text
my-2d-game/
├── project.godot                   # 启用 addons/godotcsx 与 [godotcsx] commercial_mode=true
├── godotcsx.project.json           # 工程元信息、入口场景与分包 MB 预算声明
├── MyGame.csproj                   # Import sdk/GodotCSX.Runtime/GodotCSX.Runtime.props
├── main.tscn                       # 固定宿主引导场景（MonoWasmHost + BootTimer）
├── script-exports.json             # ExportGenerator 生成的编辑器 Inspector 代理元数据
├── addons/godotcsx/                # 标准编辑器 C# 代理插件（由 CLI 同步）
├── data/
│   └── game-balance.json           # 只读数值/活动配置表（支持 Ed25519 数据热更覆盖）
├── scenes/
│   ├── title_menu.tscn             # 主菜单入口场景
│   ├── battle_arena.tscn           # 核心战斗场景 + CanvasLayer HUD
│   ├── enemy_unit.tscn             # 敌人预制体子场景
│   ├── loot_orb.tscn               # 掉落物预制体子场景
│   └── result_summary.tscn         # 结算场景
└── scripts/
    ├── TitleMenuController.cs      # ControlScript
    ├── BattleArenaController.cs    # Node2DScript
    ├── BattleHudController.cs      # ControlScript
    ├── ResultSummaryController.cs  # ControlScript
    ├── entities/                   # 子目录实体脚本（EnemyUnit / LootOrb）
    ├── models/                     # [JsonSerializable] DTO 与 JsonSerializerContext
    └── state/                      # 纯 C# 跨场景会话状态与实体注册表
```

---

## 2. 使用 CLI 初始化与维护商业工程

工具入口：[tools/godotcsx-cli.cjs](file:///E:/project/cocos/workspace/godot/GodotCSX/tools/godotcsx-cli.cjs) 提供 3 个正式子命令：

### 2.1 初始化新商业项目（`init`）
```powershell
node tools/godotcsx-cli.cjs init --project-dir samples/my-2d-game --name MyGame
```
自动生成 `project.godot`（含 `commercial_mode=true`）、`godotcsx.project.json`、`MyGame.csproj`（自动引用 `sdk/GodotCSX.Runtime/GodotCSX.Runtime.props`）、引导 `main.tscn`、示例场景/脚本，并同步 `addons/godotcsx/` 插件。

### 2.2 同步编辑器插件（`sync-addon`）
当仓库升级 `sdk/addons/godotcsx/` 后，运行以下命令将最新插件同步到你的商业工程：
```powershell
node tools/godotcsx-cli.cjs sync-addon --project-dir samples/my-2d-game
```

### 2.3 校验工程结构与配置（`check-project`）
```powershell
node tools/godotcsx-cli.cjs check-project --project-dir samples/my-2d-game
```
核验 `project.godot` 的 `commercial_mode=true`、`entry_scene`、`managed_assembly`、`.csproj` 与 `addons/godotcsx/plugin.cfg` 完整性。

---

## 3. 标准 Godot 4.6.2 编辑器插件与 `[Export]` 规范

### 3.1 编辑器工作流
1. 首次创建或新增/修改 `[Export]` 字段后，运行一次构建并带上 `-UpdateEditorMetadata`（更新工程根目录 `script-exports.json`）：
   ```powershell
   pwsh -NoProfile -File tools/build-commercial-project.ps1 `
     -ProjectDir samples/my-2d-game `
     -OutputDir dist/my-2d-game `
     -UpdateEditorMetadata
   ```
2. 直接使用官方原版 **Godot 4.6.2 编辑器**打开工程，`addons/godotcsx/csharp_loader.gd` 会自动将 `res://scripts/**/*.cs` 映射为带导出属性表的编辑器代理脚本。
3. 在场景树中选择节点、挂载 `.cs` 脚本、在 Inspector 中编辑导出字段并保存 `.tscn`；打包阶段 `pack-project.gd` 会校验所有导出字段类型、基类兼容性，并将 `.cs` 引用转换为运行时 `GodotCSXScript`（最终 PCK 内 **`0` 个 `.cs` 源码**）。

### 3.2 支持的 6 类强类型 `[Export]` 字段

| C# 字段类型 | Godot Inspector 类型 | 示例 |
| --- | --- | --- |
| `int` | `int`（完整支持 `int.MinValue..int.MaxValue` 32 位边界） | `[Export] public int MaxHp = 100;` |
| `bool` | `bool` | `[Export] public bool AutoAimEnabled = true;` |
| `float` | `float`（有限实数校验） | `[Export] public float HeroMoveSpeed = 340.0f;` |
| `string` | `String`（UTF-8 中文/Emoji 完整往返） | `[Export] public string TitleBannerText = "星陨先锋";` |
| `Godot.Vector2` | `Vector2` | `[Export] public Vector2 ArenaCenter = new(480.0f, 270.0f);` |
| `Godot.Color` | `Color` | `[Export] public Color HeroTint = new(0.24f, 0.82f, 1.0f, 1.0f);` |

- 允许纯逻辑控制器声明 **0 个 `[Export]` 字段**（继承 `NodeScript` / `Node2DScript` / `ControlScript` 即可自动注册到多脚本静态桥）；
- 普通 C# DTO / 静态状态类 / `JsonSerializerContext` 放在 `scripts/` 子目录下会被 `ExportGenerator --skip-non-scripts` 自动跳过。

---

## 4. C# 脚本编写规范与 API 速查表

### 4.1 支持的脚本基类
- **`Godot.NodeScript`**：对应 Godot `Node`（纯逻辑控制器、场景协调器）
- **`Godot.Node2DScript`**：对应 Godot `Node2D`（角色、敌人、战利品、战斗主控，提供 `GetPosition`/`SetPosition`/`SetRotation`/`SetScale`/`SetModulate`/`SetVisible`/`SetZIndex`）
- **`Godot.ControlScript`**：对应 Godot `Control`（主菜单、HUD、结算页，提供 `GetSize`/`SetSize`/`GetGlobalRect`/`SetCustomMinimumSize`/`SetModulate`）

> 严禁跨基类错配挂载（例如把 `ControlScript` 挂载到 `Node2D` 节点上），打包期与运行期均会严格拦截。

### 4.2 核心运行时 API 速查（145 槽位原生绑定）

| 能力领域 | 常用 API | 说明 |
| --- | --- | --- |
| 场景树与类型安全查找 | `GetLabel(path)`、`GetButton(path)`、`GetProgressBar(path)`、`GetHSlider(path)`、`GetCheckBox(path)`、`GetColorRect(path)`、`GetSprite2D(path)`、`GetAnimatedSprite2D(path)`、`GetCamera2D(path)`、`GetTimer(path)`、`GetAudioStreamPlayer(path)`、`GetCanvasLayer(path)` | 基于真实 `ClassDB.IsParentClass` 校验；路径不存在或类型不匹配安全返回 `null` |
| 场景切换与预制体 | `PackedScene.Load("res://scenes/foo.tscn")?.Instantiate()`、`AddChild(node)`、`QueueFree()` | 旧场景全部节点、`GCHandle` 与 `DestroyCancellationToken` 于帧末自动释放 |
| 信号与回调 | `AddUserSignal(name)`、`EmitSignal(name)`、`Callable.Create(Action)`、`ConnectNodeSignal(target, sig, callable)` | 必须在 `OnDisposing()` 中调用 `callable.Dispose()` 释放托管句柄 |
| 2D 纹理与精灵 | `Image.CreateEmpty(w, h, false, ImageFormat.FORMAT_RGBA8)`、`img.Fill(color)`、`ImageTexture.CreateFromImage(img)`、`sprite.SetTexture(tex)`、`sprite.SetFlipH(bool)` | 推荐用于零 `.ctex` 导入依赖的运行时纹理或程序化 2D 贴图 |
| 几何值类型 | `Vector2`、`Vector2I`、`Rect2`（`Intersects`/`HasPoint`）、`Color` | 栈值类型，稳态碰撞与移动判定 **`0.000000 MB/帧`** 托管分配 |
| 跨端指针/触摸输入 | `RegisterPointerInput()` + 覆写 `_OnPointerInput(PointerInputEvent)` | 重入安全派发，支持回调内安全注销，零稳态堆分配 |
| 前后台生命周期 | `RegisterAppLifecycle()` + 覆写 `_OnAppLifecycle(bool paused)` | 统一对接 Godot 窗口失焦/获焦与微信 `wx.onHide`/`wx.onShow` |
| 跨端持久化存档 | `SaveStorage.WriteText` / `ReadText` / `TryReadText` / `Exists` / `Delete` | 槽位键严格限定 `^[A-Za-z0-9_-]{1,64}$`；Web 走 `localStorage`，微信走 `wx.storageSync` + `wxfile://usr/` 兜底 |
| 只读/热更配置读取 | `GameConfig.ResFileExists("res://data/...")`、`GameConfig.ReadResText("res://data/...")` | 自动反映启动前挂载的 Ed25519 签名数据热更包覆盖 |
| 跨端音效触发 | `PlatformAudio.PlaySfx(player)`、`PlatformAudio.StopSfx(player)` | 微信小游戏自动桥接至 `wx.createInnerAudioContext`，桌面 Web 走 `AudioStreamPlayer` |
| 生命周期安全异步 | `CaptureLifetime()`、`IsAliveFor(token)`、`DestroyCancellationToken`、`WaitFramesAsync(frames, token)`、`MainLoopScheduler.TrackTask(task)` | 严格在主循环 `Pump` 中恢复，节点释放自动取消且无未观察异常 |

### 4.3 保持 `aot-strip` 100% `0.000 MB` 业务 IL 的 4 条铁律
1. **业务脚本方法内不写 `try` / `catch` / `finally` / `using`**：Mono WASM LLVM-only AOT 对含异常处理子句（EH Clause）的方法会保留解释器回退 IL；因此异常捕获由 `GodotCSX.Runtime.RuntimeExports` 边界层统一兜底，业务方法保持零 EH 子句即可确保 **100% `0.000 MB` 可执行 IL**。
2. **用 `WaitFramesAsync` + `GetAwaiter().OnCompleted` 替代业务方法上的 `async` 关键字**：`async` 状态机会由编译器生成隐式 `try/catch`。采用如下零 EH 写法即可同时获得帧调度与生命周期自动取消：
   ```csharp
   _lifetimeToken = CaptureLifetime();
   _waveTask = WaitFramesAsync(2, DestroyCancellationToken);
   MainLoopScheduler.TrackTask(_waveTask);
   _waveTask.GetAwaiter().OnCompleted(_onWaveDone);
   // 在 _onWaveDone 内先校验: if (!IsAliveFor(_lifetimeToken) || !_waveTask.IsCompletedSuccessfully) return;
   ```
3. **JSON 序列化严格使用 `.NET 10` 源生成**：`GodotCSX.Runtime.props` 默认开启 `JsonSerializerIsReflectionEnabledByDefault=false`，请为所有存档/配置模型声明 `[JsonSerializable(typeof(MyDto))]` 与 `partial class GameJsonContext : JsonSerializerContext`，可保证 **`0` 条裁剪警告**。
4. **`OnDisposing()` 析构安全纪律**：Godot 释放场景树时会先销毁子节点，再触发父节点的 `~GodotCSXScriptInstance()` → `OnDisposing()`。**严禁在 `OnDisposing()` 内访问子节点包装器**（如调用子 `Button`/`Timer` 的 `DisconnectNodeSignal`），只需调用自身持有的 `Callable?.Dispose()` 与清理静态注册表引用即可（Godot 析构子节点时已自动断开信号）。

---

## 5. 一键构建、Ed25519 数据热更与自动化发布总门禁

### 5.1 构建 H5 Web + 微信小游戏分包
```powershell
pwsh -NoProfile -File tools/build-commercial-project.ps1 `
  -ProjectDir samples/commercial-2d-game `
  -OutputDir dist/starfall-vanguard `
  -Variant aot-strip `
  -ModuleProfile slim-2d-v2 `
  -UpdateEditorMetadata `
  -MaxMainMB 4.0 `
  -MaxGodotSubpackageMB 3.6 `
  -MaxTotalMB 30.0
```
输出目录包含：
- `dist/starfall-vanguard/web/`：可直接部署的 H5 Web 产物（`index.html`、`godot.js`、`godot.wasm`、`godot.pck`）
- `dist/starfall-vanguard/wechat-minigame/`：微信小游戏标准分包目录（主包 `<= 4.00 MB`、`subpackage/godot/godot.wasm.br <= 3.60 MB`、`subpackage/assets/godot.pck.bin.txt`、全包 `<= 30.00 MB`）
- `dist/starfall-vanguard/commercial-build-manifest.json`：含全部 `*MB` 体积、零 IL 审计与 WASM 扫描结果

### 5.2 生成 Ed25519 签名 LiveOps 数据热更包
> **密钥安全红线**：签名私钥只能保存在离线/CI 密管环境中，**严禁提交进代码仓库、打包进游戏包体或打印到日志**。

```powershell
# 1. 从已发布包体清单读取 runtimePayloadFingerprint（绑定基础包防错配）
# 2. 使用 build-data-patch.cjs 打包纯数据目录（仅允许 .json/.tscn/.tres/.png/.wav 等白名单数据，严禁 .dll/.wasm/.js/.cs）
node stage0/minigame/build-data-patch.cjs `
  --source-dir ./liveops-v2-data `
  --output-dir ./dist/data-patch-v2 `
  --patch-version 2 `
  --base-fingerprint <64位运行期指纹> `
  --private-key <安全私钥PEM路径>
```
构建基础小游戏包时通过 `-DataPatchPublicKey <Base64公钥>` 将验签公钥嵌入主包；运行时宿主在加载 `godot.pck` 之后、加载业务场景之前验证签名与基础包指纹，验签通过则通过 `ProjectSettings.load_resource_pack` 优先挂载，任何网络中断、签名篡改、版本回滚或指纹错配均 `fail-closed` 回退至基础包。

### 5.3 执行三端自动化发布总门禁
```powershell
pwsh -NoProfile -File tools/verify-commercial-release.ps1 `
  -ProjectDir samples/commercial-2d-game `
  -OutputDir .generated-checks/work-orders/stage2/stage2-003/rerun-01 `
  -ModuleProfile slim-2d-v2 `
  -Jobs 10 `
  -DesktopRounds 30 `
  -WorkerBaseRounds 15 `
  -DevToolsRounds 5
```
自动完成：商业构建与零 IL/WASM 扫描 → 5 场景 Godot 4.6.2 编辑器保存重开 → 桌面 Web 30 轮长测与真实重载持久化 → Chrome 小游戏 Worker 15 轮 + LiveOps v2 热更 + 篡改签名与跨包指纹错配双负例 → 本机微信开发者工具 5 轮长测 → 宿主/扫描器回归与双时钟（真实时钟 + `+30d`）全量单元测试 → 临时目录/进程与控制台代码页卫生审计。

---

## 6. 已知平台边界与上线前核查清单

1. **服务端权威防作弊**：所有商业化货币结算、排行榜、抽卡/掉落概率与防篡改校验必须在服务端执行，客户端本地存档仅用于离线体验与快速恢复。
2. **单线程与稳态分配预算**：`slim-2d-v2` + 单线程 WASM 下，每帧战斗逻辑应保持 **`0.000000 MB/帧`** 托管分配（复用数组/列表、避免每帧字符串拼接与 LINQ），避免触发高频 GC 抖动。
3. **包体硬预算**：微信小游戏主包 **`<= 4.00 MB`**、单分包 **`<= 5.00 MB`**（建议 `godot.wasm.br <= 3.60 MB` 留足业务增量空间）、总包 **`<= 30.00 MB`**。
4. **真机发版核验流程**：正式提审前，在微信开发者工具生成本地预览二维码，于目标 Android 与 iOS（高性能模式与普通模式）真机完成首次冷启、多点触控、切后台恢复、音频听感与热更回退核验后再提交审核。
