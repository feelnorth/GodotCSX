<div align="center">

# GodotCSX Commercial v1.1

**面向官方标准版 Godot 4.6.2 的完整引擎、无限制 `.NET 10` C# 13 运行时、代码热更、独立离线发行包与四端交付工具链**

[![Godot Engine](https://img.shields.io/badge/Godot-4.6.2%20Standard-478CBF?logo=godotengine&logoColor=white)](https://godotengine.org/)
[![.NET 10 / C# 13](https://img.shields.io/badge/.NET%2010-C%23%2013%20Unrestricted-512BD4?logo=dotnet&logoColor=white)](https://dotnet.microsoft.com/)
[![GDExtension](https://img.shields.io/badge/ABI-Standard%20GDExtension-2EA44F)](./docs/commercial-developer-guide.md)
[![API Coverage](https://img.shields.io/badge/Godot%20API-944%20Classes%20(2D%2B3D%2BPhysics)-2563EB)](./docs/commercial-developer-guide.md)
[![HotUpdate](https://img.shields.io/badge/HotUpdate-Dual--Slot%20C%23%20.dll%20%2B%20.pck-F59E0B)](./docs/commercial-developer-guide.md#7-生产期双槽-godothotupdate-c-代码与资源热更新实战)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[快速开始](#3-分钟快速上手) · [旗舰 3D 示范工程](#旗舰-3d2d-商业示范工程squash-the-creeps-3d) · [完整引擎包体与性能基准](#完整未裁剪引擎四端真实包体mb与-3d-物理性能ms基准) · [架构概览](#架构概览) · [研发手册](./docs/commercial-developer-guide.md) · [CLI 与 Studio 参考](./docs/cli-and-studio-reference.md)

</div>

---

## 项目简介

**GodotCSX Commercial v1.0** 是面向商业全平台游戏研发的 **无限制 `.NET 10` / C# 13 运行时与全链路发布工具链**：

- **100% 官方标准版 Godot 4.6.2 接入（零魔改编辑器、零 `MonoWasmHost` 引导节点）**：PC（Windows x86_64）与 Android（`arm64-v8a` / `x86_64`）直接使用官方原版未修改 Godot 4.6.2 编辑器与官方导出模板 + 原生 C++ `GDExtension`（`godotcsx_runtime`）；Web H5 与微信小游戏采用 **完整未裁剪引擎（Full 2D + 3D + Physics2D/3D + Navigation + GUI + Audio + Animation）项目无关静态模板**，修改业务 C# 代码无需重编 WASM。
- **100% 无限制现代 `.NET 10` / C# 13 与 `944` 个全量引擎类**：由官方 `extension_api.json` 全量生成 `namespace Godot` 强类型绑定，业务项目可自由使用 `try / catch / finally`、`using`、`async / await`、`ToSignal(...)`、`System.Linq`、`System.Text.Json`、泛型、委托事件与常规反射，彻底取消零 IL 与语法限制。
- **开发期保状态 HMR 热重载 & VS Code `F5` CoreCLR 断点调试**：编辑器态不加载 CoreCLR、不锁 `.dll`；运行期通过 `godotcsx-cli build --watch` 增量编译，在**不重启 Godot 进程**的情况下保留 `[Export]` 与 `[PersistState]` 字段及 3D 节点状态并秒级生效新代码（实测 `1995.67 ms`）。
- **生产期双槽 `Godot.HotUpdate` 真实 C# `.dll` 代码 + `.pck` 资源热更新与崩溃自动回滚**：业务 `<Game>.dll` 与宿主彻底解耦，通过 `slot-a` / `slot-b` 原子切换 + 纯托管 RFC 6234 SHA-256 校验 + 单调 `versionCode` 保护 + 启动前连续 3 次崩溃自动回滚（`BeginBootAttempt` / `CheckAndUpdateAsync` / `MarkBootHealthy` / `Rollback`），**无需重新编译 `.exe` 或 `godot.wasm.br`**。
- **对齐 `GodotTSX` 的 20 命令 `godotcsx-cli`、独立离线发行体系与 `GodotCSX Studio` 发布中心**：内置编辑器底部工作台、`F5` 运行前 `_build()` 编译报错定位、`760 × 540` 一键安装与环境向导（`Installer`，纯 GDScript 强校验 `SHA256SUMS.txt` 并离线安装 `libs/godotcsx/` + `GodotCSX.Runtime.1.1.0.nupkg`）、`1060 × 700` 独立全平台构建发布中心（覆盖 Windows、Linux/Steam Deck、Android APK + ADB、macOS/iOS、HarmonyOS NEXT、WebGL2 H5、13 平台小游戏/快游戏与 C# 热更共 8 大导航页签）、`GodotCSXUniversalExporter` 自动防虚胖裁剪与 `audit-minigame` 包体/PCK/移动端 `ETC2/ASTC` 贴图防黑块体检器。
- **国内 13 平台小游戏/快游戏矩阵（抖音优先）与统一 `Godot.PlatformSdk`**：`export-minigame` / `audit-minigame` 完整覆盖 **微信、抖音（`tt.*` / `TTWebAssembly` / `ttfile://user` / PC `tt.onKeyDown` / 抖音开发者工具探测）、快手、B站、QQ、支付宝、淘宝、美团** 及 **OPPO、vivo、小米、华为、荣耀（自动签发 `.rpk`）** 共 13 平台，完整 2D+3D 引擎本地分包（`~15.10 MB`）一次性通过 `20.0000 MB` 与 `30.0000 MB` 两档上限；内置强类型 `Godot.PlatformSdk`（登录、激励视频完播发奖/中途关闭不发奖、内购、分享、排行榜、短震动、安全区 `SafeAreaInsets`），零 `eval` / 零 WASM 重编即可跨端运行，桌面/编辑器 `F5` 自带可配置本地 Mock。

> **全局度量规范**：本仓库全部文档、基准表与验收报告中，一切包体、分包与内存指标统一使用 **`MB`（`1 MB = 1,048,576 bytes`）**，耗时统一使用 **`ms`**（除 Android 操作系统专有名词 `16 KB` 页对齐外，文件体积严禁使用 `KB`）。

---

## 旗舰 3D+2D 商业示范工程：《Squash the Creeps 3D》

[`samples/squash-the-creeps-3d/`](./samples/squash-the-creeps-3d/README.md) 是 GodotCSX Commercial v1.0 的完整引擎旗舰 3D+2D 商业示范游戏：**0 `.gd` 业务胶水脚本、0 `MonoWasmHost` 引导节点**，主场景 `res://Main.tscn` 完全使用 Godot 4.6.2 原生 3D 几何体、`StandardMaterial3D`、`AnimationPlayer`、`DirectionalLight3D`、`WorldEnvironment`、`Camera3D`、`StaticBody3D`、`Path3D`/`PathFollow3D` 与纯 `StyleBoxFlat` 移动端多点触控虚拟摇杆（`TouchControls.cs`）干净构建。

同一份 C# 13 业务源码已完成 **四大目标平台 + 本机微信开发者工具真实 IDE** 全链路实测验收（验收命令见 `tools/verify-commercial-v1.ps1`）：

| 目标平台 | 运行时后端 | 3D 物理与无限制 C# | 跨重启/刷新存档 | 真实 C# `.dll` 热更 + 3 次崩溃自动回滚 | 实测状态 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **PC（Windows x86_64 `.exe`）** | 官方 Godot 4.6.2 + `GDExtension`（CoreCLR `.NET 10`） | 3 轮 3D 踩怪 + 60 实体压测 | `PASS` | `v1.0.0 → v1.1.0` + 篡改拦截 + 回滚（`0` `.exe` 重编） | **PASS** |
| **Web（WebGL2 流式 H5）** | 完整引擎 Web 静态模板 + Mono `.NET 10` 动态装载 | Chrome WebGL2 3 轮 + 60 实体压测 | `PASS` | `v1.0.0 → v1.1.0` + 篡改拦截 + 回滚（`0` WASM 重编） | **PASS** |
| **Android（双架构 `.apk`）** | 官方 Godot 4.6.2 + `GDExtension`（Mono `.NET 10` `arm64`+`x86_64`） | `16 KB` ELF & ZIP 对齐 + `apksigner` v2/v3 | 兼容 `user://` | `hotupdate-build --target android` 清单与 SHA-256 校验通过 | **PASS** |
| **微信小游戏（本地分包 / CDN）** | 完整引擎微信 WASM 分包（`strict` & `strict-full` 扫描全通） | Chrome Worker 3 轮 + 触控 + 60 实体压测 + `PlatformSdk` + **真实微信开发者工具 IDE（SDK `3.18.3`、`0` fatal）** | `PASS` | `v1.0.0 → v1.1.0` + 篡改拦截 + 回滚（`0` WASM 重编） | **PASS** |
| **抖音小游戏（`douyin` · `tt.*`）** | 完整引擎 `TTWebAssembly` + `ttfile://user` + PC `tt.onKeyDown` | Chrome `douyin-worker` 3 轮 + 60 实体压测 + `PlatformSdk` (`platform=douyin`) + 抖音开发者工具自动探测 | `PASS` | `v1.0.0 → v1.1.0` + 篡改拦截 + 3 次崩溃回滚（`0` WASM 重编） | **PASS** |
| **其余 11 大国内小游戏 & 厂商快游戏（`.rpk`）** | 快手 / B站 / QQ / 支付宝 / 淘宝 / 美团 + OPPO / vivo / 小米 / 华为 / 荣耀（签名 `.rpk` `14.6182–14.6184 MB`） | 完整 2D+3D 本地分包 **`15.10 MB`** 一次性通过 `20.0000 MB` & `30.0000 MB` 双档配额体检 | 兼容 `my.*` / `qg.*` | 统一 `hotupdate-build --target minigame` | **PASS** |

> 历史 2D `aot-strip` 示范工程 [`samples/commercial-2d-game/`](./samples/commercial-2d-game/project.godot)（《星陨先锋 StarfallVanguard》）完整保留，全部既有 23 组历史回归单测 100% 持续绿灯。

---

## 完整未裁剪引擎四端真实包体（`MB`）与 3D 物理性能（`ms`）基准

以下全部数据均源自本次对 `samples/squash-the-creeps-3d/` 执行 `tools/verify-commercial-v1.ps1` 的真实实测归档（**未裁剪任何引擎模块，保留完整 2D + 3D + Physics2D/3D + Navigation + GUI + Audio + Animation**）：

### 1. 四端真实包体基准表（100% `MB`）

| 平台与交付形态 | 核心组件拆解（`MB`） | 发行总计 / 配额状态 |
| :--- | :--- | :--- |
| **PC（Windows x86_64 独立目录）** | 官方 `.exe` `99.6709 MB` · `.pck` `0.0854 MB` · `godotcsx_runtime.dll` `0.6406 MB` · 托管目录 `3.9484 MB` · 内置 `.NET 10` `76.6944 MB` | **`181.0876 MB`**（零外部依赖，开箱直跑） |
| **Linux / Steam Deck（`x86_64` · `--bundle-dotnet --tar-gz`）** | 官方 ELF64 `67.7793 MB` · `.pck` `0.0897 MB` · 托管目录 `3.9892 MB` · 内置 Linux `.NET 10`（`libhostfxr.so`+`libcoreclr.so`）`79.1241 MB` + 纯 LF `launch.sh` | 目录 **`150.9828 MB`** / 发行 `.tar.gz` **`60.9282 MB`** |
| **macOS Universal（`.app` + `.zip`）** | 官方 Mach-O Universal `176.1815 MB` · `.pck` `0.0897 MB` · 托管目录 `3.9892 MB` + `build-macos-universal-gdextension.sh` | `.app` **`180.3269 MB`** / 发行 `.zip` **`60.9753 MB`** |
| **Apple iOS Stage（`prepare-ios` · 合规热更）** | `.pck` `0.0897 MB` · 托管+BCL `11.3633 MB` · 官方 `ios.zip` 运行时 `769.4978 MB`（强制 `MONO_AOT_MODE_INTERP_ONLY`） | 工程舞台 **`780.9511 MB`**（0 JIT 内存页） |
| **华为鸿蒙 HarmonyOS NEXT（`prepare-harmonyos-next`）** | DevEco Studio Stage 模型 + `__OHOS__` `CMakeLists.txt` + `rawfile/`（`godot.pck` `0.0897 MB` + 托管/BCL `11.3633 MB`） | 工程总计 **`11.4555 MB`**（免 `RUN_DYN_CODE` 权限） |
| **Android（双架构 `arm64-v8a` + `x86_64` 签名 `.apk`）** | 官方双架构 `libgodot_android.so` 未压 `137.4306 MB` · Mono 双架构 `6.3157 MB` · `GDExtension` 双架构 `4.1064 MB` · `bcl-bundle.gz` `6.8108 MB` · `GodotCSX.Runtime.dll` `3.8843 MB` · 业务 `.dll` `0.0586 MB` | **`66.7646 MB`**（v2/v3 签名 + `16 KB` 页对齐全通） |
| **Web（WebGL2 流式 H5 · `standard` 渠道 `br-gz`）** | `godot.wasm` 原始 `38.5925 MB` / **Brotli `7.1061 MB`** / Gzip `10.0657 MB` · `godot.pck` 原始 `7.4442 MB` / **Brotli `7.3736 MB`** / Gzip `7.3641 MB` | 严格 CSP 零内联，含双压缩上传包 ZIP **`49.5098 MB`** |
| **微信小游戏（本地分包模式）** | 主包 **`0.5280 MB`**（限 `<= 4.0000 MB`） · `godot` 引擎分包 **`7.1061 MB`**（限 `<= 20.0000 MB`） · `assets` 分包 **`7.4482 MB`**（含 138 个 BCL + `GodotCSX.Runtime.dll` + 业务 `.dll`） | 全包总计 **`15.0822 MB`**（限 `<= 30.0000 MB`，**PASS**） |
| **微信小游戏（`--remote-url` CDN 缓存模式）** | 主包 **`0.5279 MB`** · `godot` 引擎分包 **`7.1061 MB`** · `assets` 分包 **`0.0000 MB`**（`godot.pck` `7.4482 MB` 首屏 CDN 拉取 + SHA-256 本地缓存） | 本地总包 **`7.6340 MB`**（**PASS**） |
| **生产热更新补丁（`v1.1.0` 新增 C# 类 + 规则表）** | 业务 `SquashTheCreeps3D.dll` **`0.0483 MB`** · `patch.pck` **`0.0056 MB`** | 补丁总计 **`0.0539 MB`**（`0` `.exe` / WASM 重编） |

### 2. 开发热重载与同屏 `60` 个 3D `CharacterBody3D` 物理实体性能基准表（`ms` / `MB`）

| 运行环境 | 首帧耗时（冷 / 热） | 60 实体帧耗时 Avg | 60 实体帧耗时 P50 | 60 实体帧耗时 P95 | 峰值内存 / WASM 堆 / 托管堆（`MB`） |
| :--- | :---: | ---: | ---: | ---: | :---: |
| **开发期实时 `--watch` 保状态 HMR** | 增量编译 + 活体热重载 **`1995.67 ms`** | — | — | — | 同 PID 保留分数、连击与 3D 坐标 |
| **Windows x86_64 独立 `.exe`（无头 Release）** | 全程 3 轮 + 压测 `7656.59 ms` / 复启 `3136.07 ms` | **`6.911 ms`** | **`6.901 ms`** | **`8.125 ms`** | 进程工作集 `112.0664 MB` / 托管 `5.7791 MB` |
| **WebGL2 H5（Chrome Headless SwiftShader）** | **`8638 ms`** / **`2916 ms`** | **`17.493 ms`** | **`17.500 ms`** | **`22.201 ms`** | WASM 初始堆 `95.8125 MB` / 托管 `4.7569 MB` |
| **微信小游戏（Chrome MiniGame Worker）** | **`6793 ms`** / **`8350 ms`** | **`21.227 ms`** | **`17.599 ms`** | **`38.699 ms`** | WASM 初始堆 `95.8125 MB` / 托管 `4.7571 MB` |
| **本机微信开发者工具真实 IDE（SDK `3.18.3`）** | 3 轮完整 3D 踩怪全通 **`29606 ms`** | — | — | — | `0` fatal events、`0` AppID 泄漏 |

> 注：Chrome Headless WebGL2 与 Worker 运行在软件渲染（SwiftShader）环境下，`60` 个 3D 实体每帧中位数稳定在 `17.5–17.6 ms`（C# 物理逻辑脚本单帧自身开销仅 `0.009 ms` PC / `0.059 ms` Web / `0.056 ms` Worker）。

---

## 架构概览

```mermaid
flowchart TD
    subgraph CS["无限制 .NET 10 / C# 13 业务层与全量引擎 SDK"]
        A["业务 2D/3D 脚本 (Player.cs / Mob.cs / Main.cs)"]
        B["944 个全量 Godot 4.6.2 绑定类 (namespace Godot)"]
        C["现代特性 (async/await ToSignal / LINQ / JSON / try-catch) & 双槽 Godot.HotUpdate"]
    end

    subgraph TOOLCHAIN["工程化工具链与编辑器工作台"]
        D["13 命令 godotcsx-cli (init / build --watch / export-* / audit-minigame / hotupdate-build)"]
        E["GodotCSX Studio 插件 (底部面板 / F5 _build 钩子 / 1060x700 发布中心 / EditorExportPlugin)"]
        F["Roslyn MetadataGenerator (.godotcsx/scripts-metadata.json 零锁编辑器元数据)"]
    end

    subgraph RUNTIME["统一 37 槽位 C-ABI 跨端运行时"]
        G["PC Windows x64: 官方 Godot 4.6.2 + GDExtension + CoreCLR hostfxr (可卸载 ALC HMR)"]
        H["Android arm64/x64: 官方 Godot 4.6.2 + 16 KB 对齐 GDExtension + Mono .NET 10"]
        I["Web H5 / 微信小游戏: 完整 2D+3D 静态 WASM 模板 + Mono 动态 Assembly.Load(byte[])"]
    end

    CS --> TOOLCHAIN --> RUNTIME
```

---

## 3 分钟快速上手

### 环境要求

| 依赖项 | 版本要求 | 说明 |
| :--- | :--- | :--- |
| **Godot Engine** | `4.6.2` 官方标准版 | 直接使用官方标准版编辑器与导出模板，无需 `.NET` 版 Godot |
| **.NET SDK** | `10.0+` | 编译无限制 C# 13 业务程序集与 Roslyn 元数据 |
| **Node.js** | `20.0.0+` | 运行 `godotcsx-cli` 13 命令工具链、H5/小游戏打包与体检器 |
| **可选平台工具** | Android NDK `28.1` + Build-Tools `36` / 微信开发者工具 | 分别用于 Android 签名 `.apk` 导出与微信小游戏真机预览 |

### 路径 A：体验旗舰 3D 示例工程（编辑器 `F5` + `GodotCSX Studio`）

```powershell
# 1. 为《Squash the Creeps 3D》一键安装全平台本机运行库
npm run godotcsx -- install-runtime --project samples/squash-the-creeps-3d --platforms all

# 2. 编译 C# 业务程序集并生成编辑器零锁元数据
npm run godotcsx -- build --project samples/squash-the-creeps-3d --configuration Debug

# 3. 环境健康体检
npm run godotcsx -- doctor --project samples/squash-the-creeps-3d --json
```

用 **官方原版 Godot 4.6.2 编辑器** 打开 `samples/squash-the-creeps-3d/project.godot`：
1. 直接按 **`F5`** 启动 3D 游戏（`WASD`/方向键移动，`Space` 跳跃，或拖动左下角虚拟摇杆点击 `JUMP`）；
2. 在底部 **`GodotCSX Studio`** 面板中点击 **Watch HMR** 开启实时保状态热重载，或点击 **打开构建与全平台发布中心（`1060 × 700`）** 一键配置并导出 PC / Android / Web H5 / 微信小游戏与 C# 热更包；
3. 或用 VS Code 打开 `samples/squash-the-creeps-3d/` 按 **`F5`** 启动 CoreCLR 源码断点调试。

### 路径 B：独立业务工程离线安装（无需克隆 `GodotCSX` 源码仓库 · `v1.1.0`）

业务团队无需克隆本源码仓库，只需从 Releases 下载独立发行资产即可在任意空白 Godot 4.6.2 工程中离线闭环开发与四端发布：

1. 将 **`godotcsx-addon.zip`**（`0.0203 MB`，或 Godot Asset Library 专用的 `godotcsx-assetlib.zip` `0.0205 MB`）解压到空白工程根目录，并在 Godot 4.6.2 中启用 **`GodotCSX Studio`** 插件；
2. 将对应版本的离线归档与 `SHA256SUMS.txt` 放入 `%USERPROFILE%\.godotcsx\cache\v1.1.0\`（或通过环境变量 `GODOTCSX_CACHE_DIR` 指定）；
3. 在编辑器中打开 **`项目 -> 工具 -> GodotCSX: 一键安装与环境向导 (Installer)...`**（`760 × 540`，中英双语），点击 **一键安装所选平台并初始化项目**，向导将自动完成 `SHA256SUMS.txt` 强校验、解压 `libs/godotcsx/`（含离线 `GodotCSX.Runtime.1.1.0.nupkg` 与预编译 Roslyn `MetadataGenerator`）、生成离线 `NuGet.Config` 与 `<PackageReference Include="GodotCSX.Runtime" Version="1.1.0" />` 的 `.csproj`、安装所选平台运行库并完成首轮离线编译与 `doctor` 体检（实测外置带空格空白工程全链路安装编译仅 `7090 ms`，导出 `.pck` `0` 工具链泄漏）。

#### `v1.1.0` 独立发行资产清单（`npm run package:release` · 100% `MB`）

| 发行资产文件名 | 体积（`MB`） | 用途说明 |
| :--- | ---: | :--- |
| `GodotCSX.Runtime.1.1.0.nupkg` | `1.0013 MB` | 标准离线 NuGet 运行时包（含 XML 注释文档） |
| `godotcsx-addon.zip` | `0.0203 MB` | 标准插件包（`addons/godotcsx_editor/*` + `installer_manifest.json`） |
| `godotcsx-assetlib.zip` | `0.0205 MB` | Godot Asset Library 单级顶层目录归档（`godotcsx-1.1.0/addons/godotcsx_editor/*`） |
| `godotcsx-toolchain.tar.gz` | `13.7120 MB` | 自包含项目本地工具链（`libs/godotcsx/`：CLI + 导出脚本 + 离线 `.nupkg` + 预编译 `MetadataGenerator`） |
| `godotcsx-runtime-windows-x86_64.tar.gz` | `1.5573 MB` | Windows x86_64 原生 `GDExtension` 与托管运行时 |
| `godotcsx-runtime-android.tar.gz` | `13.1537 MB` | Android `arm64`+`x86_64` `16 KB` 页对齐 `GDExtension` + Mono 原生库与离线 `bcl-bundle.gz` |
| `godotcsx-runtime-web-wasm.tar.gz` | `24.5781 MB` | 完整 2D+3D Web / 微信静态 WASM 模板（含 `godot.wasm.br` `7.1061 MB` 与 `bcl-bundle.gz`） |
| `godotcsx-runtime-all-platforms.tar.gz` | `39.2954 MB` | Windows + Android + Web 三端一站式合集归档 |
| **合计（含 `SHA256SUMS.txt` 与 `release-manifest.json`）** | **`93.3386 MB`** | 打包总耗时 `13811 ms`，所有归档安装前强制 SHA-256 校验 |

### 路径 C：源码仓库命令行初始化全新商业 3D/2D 工程

```powershell
# 初始化新工程（自动生成 .csproj、VS Code F5 调试配置、防虚胖 export_presets.cfg 与 Studio 插件）
npm run godotcsx -- init --project my-3d-game --name My3DGame --with-starter

# 新建强类型 C# 脚本并开启增量监听 HMR
npm run godotcsx -- new-script --project my-3d-game --name BossController --base CharacterBody3D
npm run godotcsx -- build --project my-3d-game --configuration Debug --watch

# 构建本机独立发行资产目录（含 .nupkg / .zip / .tar.gz / SHA256SUMS.txt / release-manifest.json）
npm run package:release -- --version 1.1.0 --output-dir release/v1.1.0
```

---

## 无限制现代 C# 13 脚本示例

```csharp
#nullable enable
using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;

namespace My3DGame;

public partial class Hero3D : CharacterBody3D
{
    [ExportRange(1.0, 50.0, 0.5)] public float Speed { get; set; } = 14.0f;
    [ExportRange(5.0, 50.0, 0.5)] public float JumpImpulse { get; set; } = 20.0f;
    [PersistState] public int CurrentScore { get; set; }

    [Signal] public delegate void HitEventHandler();
    [GodotNode("Pivot")] private Node3D? _pivot = null;

    public override void _PhysicsProcess(double delta)
    {
        MoveAndSlide();
        for (int i = 0; i < GetSlideCollisionCount(); i++)
        {
            KinematicCollision3D? col = GetSlideCollision(i);
            if (col?.GetCollider() is Mob mob && Vector3.Up.Dot(col.GetNormal()) > 0.1f)
            {
                CurrentScore += 10;
                mob.Squash(10);
                Velocity = new Vector3(Velocity.X, 16.0f, Velocity.Z);
                break;
            }
        }
    }

    public async Task CheckHotUpdateAsync(string manifestUrl)
    {
        try
        {
            HotUpdateResult res = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
            {
                ManifestUrl = manifestUrl,
                MaxBootFailures = 3,
                HttpHostNode = this
            });
            if (res.Success && res.Updated) GD.Print($"HotUpdate staged v{res.Version} -> {res.TargetSlot}");
        }
        catch (Exception ex) { GD.PrintErr($"HotUpdate check error: {ex.Message}"); }
        finally { HotUpdate.MarkBootHealthy(); }
    }
}
```

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| **[商业研发手册 (`docs/commercial-developer-guide.md`)](./docs/commercial-developer-guide.md)** | 环境体检、工程结构、无限制 C# 13 与 944 类全量 2D/3D API、`[Export]`/`[Signal]`/`[GodotNode]`/`[PersistState]`、`async/await ToSignal`、VS Code `F5` 调试、`--watch` 保状态 HMR、四端打包与 `Godot.HotUpdate` 代码热更实战 |
| **[CLI 与 Studio 全参考 (`docs/cli-and-studio-reference.md`)](./docs/cli-and-studio-reference.md)** | 全部 13 个 `godotcsx-cli` 子命令参数速查、`GodotCSX Studio` 面板与 `1060 × 700` 全平台发布中心指南、`audit-minigame` 体检规则与常见问题排查 |
| **[旗舰 3D 示例指南 (`samples/squash-the-creeps-3d/README.md`)](./samples/squash-the-creeps-3d/README.md)** | 《Squash the Creeps 3D》目录结构、编辑器 `F5` / CLI 上手、自动走查 AI 与 60 实体压测参数 |
| **[架构决策记录 (`docs/adr/`)](./docs/adr/0007-full-engine-gdextension-unrestricted-csharp-and-hotupdate.md)** | 从 Stage 1/2 `aot-strip` 演进至 Commercial v1.0 全引擎无限制 C# 与双槽代码热更的完整架构决策 |

---

## 许可证与第三方声明

本项目遵循 [MIT License](./LICENSE)，第三方依赖署名见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
