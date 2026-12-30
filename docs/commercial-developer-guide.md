# GodotCSX Commercial v1.1 商业研发手册

> **适用版本**：Godot 4.6.2 官方标准版 + `.NET 10`（C# 13 无限制模式）+ 全量 `944` 引擎类 SDK（支持离线 NuGet 包 `GodotCSX.Runtime.1.1.0.nupkg`）+ 原生 `GDExtension`（PC / Android）+ 完整引擎 Web / 微信小游戏静态模板（`full-engine-v3`）  
> **全局度量规范**：本文档一切包体、分包与内存指标均以 **`MB`（`1 MB = 1,048,576 bytes`）** 表示，一切耗时均以 **`ms`** 表示（除 Android 系统 `16 KB` 页对齐专有名词外，不使用 `KB`）。

---

## 1. 环境准备与 `doctor` 健康体检

### 1.1 基础开发环境
- **Godot 4.6.2 官方标准版**（Windows `Godot_v4.6.2-stable_win64_console.exe` / 桌面编辑器，无需 `.NET` 版 Godot，零引擎编辑器修改）
- **`.NET 10` SDK**（用于编译无限制 C# 13 业务程序集与 Roslyn 元数据生成器）
- **Node.js `20.0.0+`**（运行 `godotcsx-cli` 全部 20 个商业子命令）
- **VS Code + C# Dev Kit / C# 扩展**（可选，支持 `F5` CoreCLR 源码断点调试）

### 1.2 平台导出可选环境
- **Windows PC / Android 官方导出模板**：安装 Godot `4.6.2.stable` 官方标准导出模板（`windows_release_x86_64.exe`、`android_release.apk`）
- **Android 原生工具链**：Android SDK Build-Tools `36+`（`apksigner`）、NDK `28.1+`（`llvm-readobj` / `llvm-nm`）、JDK `17+`、ADB（真机/模拟器联调）
- **WebGL2 / 微信小游戏工具**：Google Chrome（本地 WebGL2 / Worker 回归）与微信开发者工具（真机二维码预览与 IDE 联调）

### 1.3 运行 `doctor` 体检
```powershell
npm run godotcsx -- doctor --project samples/squash-the-creeps-3d --json
```
`doctor` 会一次性核验 Node.js、`.NET 10`、Godot `4.6.2`、PC/Android 原生 `GDExtension` 库体积（`MB`）、完整引擎 Web 静态模板（`godot.wasm.br = 7.1061 MB`）、官方导出模板、Android NDK/JDK/Build-Tools、微信开发者工具 CLI 以及工程内的 `import_etc2_astc=true` 与 `.vscode/` 配置。

---

## 2. 商业工程结构规范

通过 `godotcsx-cli init` 或参考旗舰 3D 示范工程 [`samples/squash-the-creeps-3d/`](../samples/squash-the-creeps-3d/README.md)，标准商业工程目录如下：

```text
my-commercial-game/
├── project.godot                       # 标准 Godot 4.6.2 配置（直接指向 3D/2D 主场景，启用 godotcsx_editor）
├── MyCommercialGame.csproj             # .NET 10 / C# 13 工程，引用 GodotCSX.FullRuntime
├── export_presets.cfg                  # 防虚胖三端导出预设（Windows / Android / Web）
├── godotcsx.minigame.json              # 微信小游戏横竖屏与 MB 预算配置（默认占位 touristappid）
├── Main.tscn / Player.tscn / Mob.tscn  # 0 MonoWasmHost、0 .gd 业务胶水脚本的原生 Godot 场景
├── data/
│   └── game-rules.json                 # 玩法配置表（可由 HotUpdate patch.pck 热更覆盖）
├── scripts/                            # 100% 无限制现代 C# 13 脚本目录
├── addons/
│   ├── godotcsx_editor/                # GodotCSX Studio 编辑器面板、F5 钩子与 1060x700 发布中心
│   └── godotcsx_runtime/               # GDExtension 描述符（bin/ 下原生二进制由 install-runtime 按需安装，不入库）
├── .vscode/
│   ├── launch.json                     # CoreCLR F5 启动与附加调试配置
│   └── tasks.json                      # godotcsx build / watch / codegen 任务
└── .gitignore                          # 严格忽略 .godot/、.godotcsx/、bin/、obj/、*.dll、*.so、*.pck、*.apk、*.keystore
```

> **重要**：Git 仓库绝不提交二进制运行库或私钥证书。
> - **源码仓库开发模式**：团队新成员拉取代码后只需运行两条命令即可直接按 `F5`：
>   ```powershell
>   npm run godotcsx -- install-runtime --project <project-dir> --platforms all
>   npm run godotcsx -- build --project <project-dir> --configuration Debug
>   ```
> - **独立商业工程离线模式（`v1.1.0` Standalone Mode，零源码仓库依赖）**：
>   1. 将 `godotcsx-addon.zip`（`0.0203 MB`）解压到任意空白 Godot 4.6.2 工程（支持带空格路径），在编辑器打开 **`GodotCSX Studio` -> `安装向导 (Installer)`**（`760 × 540`），或将发行缓存置于 `%USERPROFILE%\.godotcsx\cache\v1.1.0\`（或 `GODOTCSX_CACHE_DIR`）；
>   2. 向导在纯 GDScript 中强制校验 `SHA256SUMS.txt`（缺失清单、缺条目或 1 字节篡改均会立即阻断且不修改工程文件），校验通过后解压 `godotcsx-toolchain.tar.gz`（`13.7120 MB`）至工程内 `libs/godotcsx/`；
>   3. 自动生成工程根 `NuGet.Config`（`<clear />` + `./libs/godotcsx/nuget` 本地包源，确保离线零联网秒级还原；如需引入外部 NuGet 包可传 `--allow-online-nuget` 追加 `nuget.org`）以及使用 `<PackageReference Include="GodotCSX.Runtime" Version="1.1.0" />` 与 `<RestorePackagesPath>.godotcsx/nuget-packages</RestorePackagesPath>` 的 `.csproj`；
>   4. 编译时自动调用 `libs/godotcsx/prebuilt/metadata-generator/GodotCSX.MetadataGenerator.dll` 预编译程序集生成元数据；导出四端时 `MANAGED_EXCLUDE_RULES` 与 `GodotCSXUniversalExporter` 自动彻底剔除 `libs/godotcsx/**`、`*.nupkg`、`NuGet.Config` 与 `.godotcsx/**`，保证业务 `.pck` 与 `.apk` **0 工具链文件混入**。

---

## 3. 无限制现代 C# 13 与 `944` 类全量 Godot 4.6.2 API

`GodotCSX.FullRuntime` 由官方 `extension_api.json` 全量生成 **944 个原生类**（完整覆盖 2D、3D、Physics2D/3D、Navigation2D/3D、GUI Control、Animation、Audio、Networking 与资源类），命名空间与 Godot 官方 C# 保持一致（`using Godot;`）。

### 3.1 节点生命周期与核心特性注解

| 特性 / 基类 | 用途说明 | 示例 |
| :--- | :--- | :--- |
| `public partial class Foo : CharacterBody3D` | 继承任意 944 个 Godot 原生类（`Node` / `Node2D` / `Node3D` / `CharacterBody3D` / `Control` 等） | 覆写 `_EnterTree` / `_Ready` / `_Process(double delta)` / `_PhysicsProcess(double delta)` / `_Input(InputEvent)` / `_UnhandledInput(InputEvent)` / `_ExitTree` |
| `[Export]` | 导出强类型属性到 Godot Inspector（支持 `int` / `float` / `bool` / `string` / `Vector2` / `Vector3` / `Color` / `Enum` / `PackedScene` / `Resource`） | `[Export] public PackedScene? MobScene { get; set; }` |
| `[ExportRange(min, max, step)]` | 带范围滑条约束的数值导出 | `[ExportRange(1.0, 50.0, 0.5)] public float Speed { get; set; } = 14.0f;` |
| `[Signal]` | 声明 Godot 原生自定义信号（委托名 `XxxEventHandler` 自动映射为 `snake_case` 信号名，如 `HitEventHandler` -> `"hit"`） | `[Signal] public delegate void SquashedEventHandler(int points);` |
| `[GodotNode("Relative/Path")]` | 在 `_Ready()` 前与 HMR 热重载后自动按路径注入子节点引用 | `[GodotNode("Pivot")] private Node3D? _pivot = null;` |
| `[PersistState]` | 标记需在 `--watch` 实时热重载（HMR）期间跨程序集无缝保留的运行期状态 | `[PersistState] public int CurrentScore { get; set; }` |
| `[Tool]` | 标记编辑器工具类元数据 | `[Tool] public partial class LevelHelper : Node3D` |

### 3.2 强类型场景节点代码生成（`codegen`）
执行 `npm run godotcsx -- codegen --project <dir>` 会自动扫描工程内全部 `.tscn` 文件，在 `.godotcsx/generated/SceneNodes.g.cs` 生成强类型节点路径与访问器（例如 `SceneNodes.Main.GetPlayer(this)`），消除手写字符串路径拼写错误。

### 3.3 对象身份往返（Object Identity Round-Trip）
通过 `GetNode<T>()`、`GetSlideCollision(i).GetCollider()` 或信号参数回调取回的原生节点，若挂载了 C# 脚本，运行时会通过 `GCHandle` 直接返回**同一个托管脚本实例**（`ReferenceEquals(GetNode<Player>("Player"), _player) == true`），可直接模式匹配 `if (collider is Mob mob) mob.Squash(10);`。

---

## 4. `async / await ToSignal` 协程、异常处理与跨端 JSON 持久化

Commercial v1.0 彻底解除旧版 `aot-strip` 语法限制，项目组可按最自然的 `.NET 10` 现代工程风格编写业务代码：

### 4.1 生命周期安全的 `async Task` 与 `await ToSignal(...)`
所有 `async` 续体均自动封送回 Godot 主线程（`GodotSynchronizationContext.IsOnMainThread == true`），并在源节点或当前节点被 `QueueFree()` 释放时自动取消，杜绝悬空指针崩溃：

```csharp
private async Task RunWaveRoutineAsync()
{
    try
    {
        _mobTimer!.OneShot = true;
        _mobTimer.WaitTime = 0.5;
        _mobTimer.Start();
        await ToSignal(_mobTimer, "timeout");   // 自动在主线程恢复
        await Task.Delay(50);                   // 同样自动回到 Godot 主线程
        SpawnNextWave();
    }
    catch (OperationCanceledException)
    {
        // 节点被释放时的正常取消
    }
    catch (Exception ex)
    {
        GD.PrintErr($"Wave routine failed: {ex.Message}");
    }
}
```

### 4.2 `try / catch / finally` + `using` + `System.Text.Json` + `System.Linq`
```csharp
public sealed class SquashSaveData
{
    public int BestScore { get; set; }
    public int TotalSquashed { get; set; }
    public int RunsCompleted { get; set; }
    public List<int> RecentRoundScores { get; set; } = new();
}

// 使用 using + try/catch/finally 安全读取 user://squash3d_save.json
try
{
    string path = ProjectSettings.Singleton!.GlobalizePath("user://squash3d_save.json");
    using FileStream fs = File.OpenRead(path);
    using StreamReader reader = new(fs, Encoding.UTF8);
    var save = JsonSerializer.Deserialize<SquashSaveData>(reader.ReadToEnd()) ?? new();
    double avgTop3 = save.RecentRoundScores.OrderByDescending(x => x).Take(3).DefaultIfEmpty(0).Average();
}
catch (Exception ex)
{
    GD.PrintErr($"Fallback to fresh save: {ex.Message}");
}
```
> **Web H5 与微信小游戏同步持久化提示**：在浏览器/微信端（`OperatingSystem.IsBrowser()`），`user://godotcsx_hotupdate/` 目录会在每帧变更时同步落盘至 `localStorage`（Web）或 `wxfile://usr/godotcsx_hotupdate/`（微信小游戏）。参考 `samples/squash-the-creeps-3d/scripts/Main.cs` 的 `SaveGameData()` 实现将存档镜像写入该目录，即可零配置实现跨浏览器刷新与跨小游戏冷启动的 100% 同步持久化。

---

## 5. VS Code `F5` CoreCLR 断点调试与 `--watch` 保状态 HMR

### 5.1 编辑器零锁架构与 VS Code `F5` 断点调试
- 在标准版 Godot 4.6.2 编辑器中打开场景时，`godotcsx_runtime` 仅读取 Roslyn 生成的 `.godotcsx/scripts-metadata.json` 注册类、属性与信号，**不加载 CoreCLR、不占用任何 `.dll` 文件句柄**，随时可外部编译。
- `godotcsx-cli init` 自动生成的 `.vscode/launch.json` 与 `.vscode/tasks.json` 已预置：
  - **`GodotCSX: Launch & Debug (F5)`**：自动执行 `godotcsx: build`（生成便携式 `.pdb` 符号），启动官方 Godot 4.6.2 并直接附加 `.NET 10` CoreCLR 调试器命中 C# 源码断点；
  - **`GodotCSX: Attach to Running Godot`**：附加到已在运行中的 Godot 4.6.2 进程实时调试。

### 5.2 运行期 `--watch` 保状态热重载（HMR）
启动监听编译（命令行或点击 **GodotCSX Studio -> Watch HMR**）：
```powershell
npm run godotcsx -- build --project samples/squash-the-creeps-3d --configuration Debug --watch
```
游戏运行期间修改并保存任意 `.cs` 文件：
1. `--watch` 自动增量编译 `<Game>.dll` + `.pdb`，更新元数据并原子写入 `.godotcsx/hmr-trigger.json`；
2. 运行中的 `godotcsx_runtime` 检测到 `generation` 递增，自动快照所有存活脚本实例的 `[Export]` 与 `[PersistState]` 字段；
3. 在新的可卸载 `AssemblyLoadContext` 中从内存字节流加载新程序集，热替换全部存活实例、恢复状态并重新绑定 `[GodotNode]`，调用可选回调 `OnAfterHotReload()`，最后卸载旧 `AssemblyLoadContext`。
4. 在《Squash the Creeps 3D》实测中，同一 Godot PID 内实时修改 `Player.cs` 计分倍率仅需 **`1995.67 ms`**，玩家当前分数、连击与 3D 坐标 100% 保留。

---

## 6. 四大目标平台一键导出与部署

详细参数见 [CLI 与 Studio 全参考](./cli-and-studio-reference.md)，以下为四端标准发布流程：

### 6.1 PC（Windows x86_64 独立 `.exe`）
```powershell
npm run godotcsx -- export-windows --project samples/squash-the-creeps-3d --out dist/squash3d-windows --name SquashTheCreeps3D --write-report
```
自动使用官方 Godot 4.6.2 模板导出 `.exe` + `.pck`，并打包 `godotcsx_runtime.dll`、托管程序集与精简自包含 `.NET 10` 运行时（总计 `181.0876 MB`），目标机器无需预装 `.NET`。

### 6.2 Web（WebGL2 流式 H5 · 5 大发行渠道）
```powershell
npm run godotcsx -- export-web-h5 --project samples/squash-the-creeps-3d --channel standard --compression br-gz --max-dpr 2 --scale-mode responsive --out dist/squash3d-web-h5 --zip
```
- 支持 `standard` / `itch` / `poki` / `discord` / `telegram` 5 种出海与自托管渠道容器；
- 严格 CSP（零内联 `<script>`、零 `eval`）、首屏触控音频自动解锁、自动生成 `_headers`（Cloudflare Pages/Netlify）、`vercel.json` 与 `nginx-brotli.conf` 预压缩流式配置；
- 完整引擎 `godot.wasm.br` 仅 **`7.1061 MB`**，`godot.pck.br` 为 **`7.3736 MB`**，业务改代码无需重编 WASM。

### 6.3 Android（双架构 `arm64-v8a` + `x86_64` 签名 `.apk` 与 `android-run` 真机联调）
```powershell
npm run godotcsx -- export-android --project samples/squash-the-creeps-3d --archs arm64,x86_64 --package-name com.godotcsx.squashthecreeps3d --out dist/squash3d-android/SquashTheCreeps3D.apk --write-report
npm run godotcsx -- android-run --project samples/squash-the-creeps-3d --apk dist/squash3d-android/SquashTheCreeps3D.apk --package-name com.godotcsx.squashthecreeps3d --reverse-port 18080 --if-online --json
```
- 基于官方未修改 `android_release.apk` 模板注入 NDK `28.1` `16 KB` 页对齐 `GDExtension`（`libgodotcsx_runtime.android.template_release.*.so`）与微软官方 `.NET 10` Mono Android 运行时；
- 导出后自动执行 `apksigner` v2/v3 验签、ZIP `16 KB` `.so` 对齐与防泄漏审计（双架构签名 `.apk` 实测 `66.7646 MB`）；
- `android-run` 支持 `adb install -r`、`adb reverse tcp:<port> tcp:<port>`（供真机直连开发机本地热更服务）、`logcat` C# 异常栈采集及无设备时的 `--if-online` 优雅跳过。

### 6.3b Linux / Steam Deck、macOS Universal、iOS 合规热更与 HarmonyOS NEXT
原生 `GDExtension`（`native/godotcsx_runtime/`，提供 `CMakeLists.txt` + `SConstruct` 双构建系统）现已覆盖 POSIX 桌面 CoreCLR（`dlopen("libhostfxr.so" / "libhostfxr.dylib")`）与无 JIT 移动平台纯解释器模式（`MONO_AOT_MODE_INTERP_ONLY`，兼容 Apple App Store 与 HarmonyOS NEXT 无 `RUN_DYN_CODE` 权限要求且保留完整 C# `.dll` 热更新）：

```powershell
# Linux / Steam Deck（官方 ELF64 x86_64 + 自包含 .NET 10 + 纯 LF launch.sh + .tar.gz 实测 60.9282 MB）
npm run godotcsx -- export-linux --project samples/squash-the-creeps-3d --out dist/linux/SquashTheCreeps3D --name SquashTheCreeps3D --arch x86_64 --bundle-dotnet --tar-gz --write-report

# macOS Universal（官方 .app 180.3269 MB / .zip 60.9753 MB）
npm run godotcsx -- export-macos --project samples/squash-the-creeps-3d --out dist/macos --name SquashTheCreeps3D --bundle-id com.godotcsx.squashthecreeps3d

# Apple iOS Stage（MONO_AOT_MODE_INTERP_ONLY 合规热更工程舞台）
npm run godotcsx -- prepare-ios --project samples/squash-the-creeps-3d --out dist/ios-stage --name SquashTheCreeps3D --bundle-id com.godotcsx.squashthecreeps3d

# 华为鸿蒙 HarmonyOS NEXT（DevEco Studio Stage 模型，严格三段式包名校验，rawfile 11.4530 MB）
npm run godotcsx -- prepare-harmonyos-next --project samples/squash-the-creeps-3d --out dist/harmonyos-next --bundle-name com.godotcsx.squashthecreeps3d --orientation landscape
```

### 6.4 微信、抖音及国内 13 平台小游戏与厂商快游戏（`.rpk`）
`export-minigame` 与 `audit-minigame` 原生支持国内 **13 大主流小游戏与快游戏平台**（共享同一套 `godot.wasm.br = 7.1061 MB` 完整 2D+3D 引擎静态模板，零 WASM 重编）：
- **8 大小程序/小游戏系**：`wechat`（`wx`，`<= 30.0000 MB`）、`douyin`（`tt` + `TTWebAssembly` + `ttfile://user` + PC `tt.onKeyDown`，`<= 30.0000 MB`）、`kuaishou`（`ks`，`<= 30.0000 MB`）、`bilibili`（`bl`，`<= 30.0000 MB`）、`qq`（`qq`，`<= 30.0000 MB`）、`alipay`（`my` 对象参数式存储，`mini.project.json`，`<= 20.0000 MB`）、`taobao`（`my`，`mini.project.json`，`<= 20.0000 MB`）、`meituan`（`mt` 小写分包目录，`<= 20.0000 MB`）；
- **5 大手机厂商快游戏 `.rpk` 系**（`qg`，自动在 `.godotcsx/quickgame-cert/` 生成调试密钥并产出带 `META-INF/` 签名的 `<packageName>.rpk`，默认 `.gitignore` 且绝不打入 `.pck`）：`oppo`（`minPlatformVersion: 1090`）、`vivo`（`1080` + `minigame.config.json`）、`xiaomi`（`1080`）、`huawei`（`1078`）、`honor`（`1078`），总包上限 `<= 20.0000 MB`（实测《Squash the Creeps 3D》全本地分包 `15.10 MB`，签名 `.rpk` 仅 `14.6182 MB`，留有近 `5 MB` 余量）。

```powershell
# 1. 抖音小游戏（本地分包 15.1009 MB，自动生成 project.config.json + game.json + tt.* 桥接）
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform douyin --orientation landscape --out dist/squash3d-douyin
npm run godotcsx -- audit-minigame --project samples/squash-the-creeps-3d --minigame-dir dist/squash3d-douyin/douyin-minigame --platform douyin --fail-on-error --json
npm run godotcsx -- open-devtools --project samples/squash-the-creeps-3d --minigame-dir dist/squash3d-douyin/douyin-minigame --platform douyin

# 2. OPPO / vivo / 华为等手机厂商快游戏（自动产出签名 .rpk，约 14.6182 MB）
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform oppo --package-name com.godotcsx.squash3d --out dist/squash3d-oppo
npm run godotcsx -- audit-minigame --project samples/squash-the-creeps-3d --minigame-dir dist/squash3d-oppo/oppo-quickgame --platform oppo --fail-on-error --json

# 3. 微信小游戏本地分包与 --remote-url CDN 持久化缓存模式（本地仅 7.6340 MB）
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform wechat --orientation landscape --out dist/squash3d-wechat
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform wechat --orientation landscape --remote-url https://cdn.example.com/squash3d/ --out dist/squash3d-wechat-remote
npm run godotcsx -- audit-minigame --project samples/squash-the-creeps-3d --minigame-dir dist/squash3d-wechat/wechat-minigame --platform wechat --fail-on-error --json
```

### 6.5 统一跨平台商业渠道 SDK（`Godot.PlatformSdk`）
`GodotCSX.FullRuntime` 在 `namespace Godot` 中内置零第三方依赖、全异步强类型商业 SDK 门面 **`PlatformSdk`**（**零 `eval`、零 WASM 重编**）：
- **编辑器 `F5` / Windows PC / 标准 Web H5**：内置确定性可配置 Local Mock（支持 `PlatformSdk.ConfigureMock(...)`、环境变量 `GODOTCSX_PLATFORM_MOCK` 或 `--platform-mock=...`），按 `F5` 即可联调登录、激励广告完播发奖 vs 中途关闭不发奖、内购回调与异形屏安全区 UI；
- **13 大国内小游戏 / 快游戏**：通过 `JavaScriptBridge.Singleton.GetInterface("__GodotCSXPlatformBridge")`（纯属性代理调用，完全兼容严格 CSP 与微信/抖音禁用 `eval` 规范）无缝桥接 `wx.*` / `tt.*` / `ks.*` / `bl.*` / `qq.*` / `my.*` / `mt.*` / `qg.*` 宿主 API；
- **Android 原生宿主**：默认读取 `DisplayServer.Singleton.GetDisplaySafeArea()` 与 `Input.Singleton.VibrateHandheld(...)`，并支持通过 `PlatformSdk.RegisterProvider(IPlatformSdkProvider)` 注入自定义原生渠道插件。

```csharp
// 1. 适配刘海屏与小游戏右上角胶囊安全区
SafeAreaInsets safe = PlatformSdk.GetSafeAreaInsets();
_hudRoot.SetOffset(Side.Left, safe.Left);
_hudRoot.SetOffset(Side.Top, safe.Top);

// 2. 登录 + 激励视频广告（严格区分完播发奖与中途关闭不发奖）+ 排行榜 + 短震动
PlatformLoginResult login = await PlatformSdk.LoginAsync();
RewardedAdResult ad = await PlatformSdk.ShowRewardedVideoAdAsync("adunit-revive-001");
if (ad.Success && ad.RewardGranted)
{
    GrantShieldBonus();
    PlatformSdk.VibrateShort(VibrationStyle.Light);
}
await PlatformSdk.ReportLeaderboardScoreAsync("global_best", bestScore);
```

---

## 7. 生产期双槽 `Godot.HotUpdate` C# 代码与资源热更新实战

`Godot.HotUpdate` 在 **Windows PC、Web H5、微信小游戏与 Android** 上提供完全一致的 C# API 与双槽状态机，**支持热更全新 C# 玩法类/方法与 `.pck` 资源补丁，且零 `.exe` 或 WASM 重编**。

### 7.1 构建 C# 代码 + 资源热更新补丁包
```powershell
npm run godotcsx -- hotupdate-build `
  --project samples/squash-the-creeps-3d `
  --version 1.1.0 `
  --version-code 10100 `
  --target all `
  --patch-assets ./patch-assets-v110 `
  --out dist/hotupdate-v110
```
产出包含：
- `SquashTheCreeps3D.dll`（`0.0483 MB`）
- `patch.pck`（`0.0056 MB`，包含更新后的 `res://data/game-rules.json` 与 `.godotcsx/scripts-metadata.json`）
- `hotupdate.manifest.json` 及四端目标清单（`windows` / `android` / `web` / `minigame`），内置 RFC 6234 SHA-256 哈希与单调 `versionCode`。

### 7.2 客户端接入与自动崩溃回滚流程
1. **启动前自动护航（宿主内置）**：每次启动在加载任何业务 `.dll` 之前，宿主自动调用 `BeginBootAttempt(maxFailures: 3)`：
   - 若活跃槽位连续失败次数 `< 3`，计数器 `+1` 并持久化落盘，再按序挂载该槽位的 `patch.pck` 并从内存字节流加载 `<Game>.dll`；
   - 若活跃槽位连续失败次数 `>= 3`，宿主在**加载坏包 `.dll` 之前**原子回滚至上一个健康槽位（`lastHealthySlot` 或基础包 `res://`），记录 `rolled_back=1` 与 `rollbackCount++`。
2. **首帧健康确认**：业务入口场景完成首帧初始化后调用 `HotUpdate.MarkBootHealthy()`，清零崩溃计数并将当前槽位锁定为健康基准。
3. **后台静默检查更新**：
```csharp
HotUpdateResult res = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
{
    ManifestUrl = "https://cdn.example.com/hotupdate/v1.1.0/hotupdate.manifest.json",
    MaxBootFailures = 3,
    HttpHostNode = this
});
// 校验 SHA-256 与单调 versionCode 通过后，原子写入空闲槽位（slot-a / slot-b）并切换 activeSlot，下次重启生效。
// 若 SHA-256 篡改或版本降级，自动拒绝并保持当前活跃版本不变！
```

---

## 8. 平台边界与商业上线前核查清单

1. **服务端权威防作弊**：客户端本地存档与热更包不可替代服务端权威结算；涉及数值校验、排行榜、内购与联机状态的核心逻辑必须由服务端权威验算。
2. **单线程 WebAssembly 与异步调度**：为保证微信小游戏与无 `COOP/COEP` 头的常规 Web 服务器零配置兼容，Web/小游戏端采用单线程 WASM（`threads=no`），异步请使用 `async/await ToSignal` 与 `Task.Delay`（主循环帧泵调度），避免在浏览器端依赖多线程 `Task.Run` 或 `System.Diagnostics.Process`。
3. **移动端贴图防黑块**：工程 `project.godot` 必须开启 `textures/vram_compression/import_etc2_astc=true`（`init` 与 `audit-minigame` 均会自动强校验），防止 Android 与 iOS/微信移动端 VRAM 压缩贴图变黑。
4. **真机发版核验**：自动化总验收已覆盖官方标准编辑器、Windows 独立 `.exe`、Chrome WebGL2、Android 签名 APK 审计、Chrome 小游戏 Worker 与本机微信开发者工具真实 IDE；正式提审上线前，仍请按团队常规流程在目标 Android / iOS 真机完成扫码预览、多点触控与听感复核。
