# GodotCSX CLI 与 GodotCSX Studio 全参考手册

> **全局度量规范**：全部工具输出、体积报告与配额阈值均统一采用 **`MB`（`1 MB = 1,048,576 bytes`）** 与 **`ms`**（除 Android 系统 `16 KB` 页对齐专有名词外，不使用 `KB`）。

---

## 1. `godotcsx-cli` 全部 20 个商业子命令速查

CLI 入口：
- **源码仓库模式**：`npm run godotcsx -- <command> [options]`（或 `node tools/godotcsx-cli/godotcsx-cli.cjs <command> [options]`）；
- **独立工程模式（`v1.1.0`）**：`node ./libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs <command> [options]`（完全脱离源码仓库，支持离线 NuGet 与缓存运行库）。

所有命令默认输出结构化 JSON，零第三方 `npm` 依赖，可直接集成进 CI/CD 与编辑器插件（其中 `STAGE3_SUBCOMMANDS` 保持 14 项向后兼容，`STAGE4_SUBCOMMANDS` 包含 `pack-release`、`export-linux`、`export-macos`、`prepare-ios`、`prepare-harmonyos-next`、`android-run` 共 6 项，合计 `ALL_SUBCOMMANDS` 共 20 项）。

### 1.1 子命令总览表

| # | 子命令 | 核心作用 | 关键参数 |
| :-: | :--- | :--- | :--- |
| 1 | **`init`** | 初始化完整引擎无限制 C# 工程（`project.godot`、`.csproj`、独立模式下的离线 `NuGet.Config`、`.vscode/` F5 调试配置、防虚胖 `export_presets.cfg`、`godotcsx.minigame.json`、`GodotCSX Studio` 插件） | `--project <dir>` `[--name <Name>]` `[--with-starter]` `[--allow-online-nuget]` `[--version <tag>]` `[--cache-dir <dir>]` `[--no-enable-plugin]` `[--force]` |
| 2 | **`install-runtime`** | 按平台安装受管原生运行库与 Web 静态模板元信息（独立缓存模式下先按 `SHA256SUMS.txt` 强校验再解压，同版本未修改自动 `skipped: true`），并写入 `.godotcsx/runtime-ownership.json` | `--project <dir>` `[--platforms host\|windows,android,web\|all]` `[--version <tag>]` `[--cache-dir <dir>]` `[--with-starter]` `[--force]` |
| 3 | **`upgrade`** | 升级编辑器插件、`godotcsx_runtime.gdextension`、`.csproj` SDK / NuGet 引用、离线 `NuGet.Config` 与防虚胖导出排除规则，**100% 保留用户脚本与场景** | `--project <dir>` `[--allow-online-nuget]` `[--dry-run]` |
| 4 | **`doctor`** | 一键体检 Node.js、`.NET 10`、Godot `4.6.2`、PC/Android/Web 运行库（兼容工程本地 `.godotcsx/runtime-cache/`）、官方导出模板、Android NDK/JDK/Build-Tools、微信开发者工具与**抖音开发者工具** | `[--project <dir>]` `[--json]` |
| 5 | **`new-script`** | 生成带 `[Export]` 与生命周期骨架的强类型 C# 13 脚本 | `--project <dir>` `--name <ClassName>` `[--base Node3D]` `[--dir scripts]` `[--force]` |
| 6 | **`build`** | 编译 `<Game>.csproj`（禁用构建后台服务防编辑器管道阻塞）、拷贝 `.dll`/`.pdb` 并运行 Roslyn `MetadataGenerator`（独立模式直调预编译程序集）；加 `--watch` 开启保存自动增量编译与运行期保状态 HMR | `--project <dir>` `[--configuration Debug\|Release]` `[--watch]` |
| 7 | **`codegen`** | 扫描工程内全部 `.tscn` 场景，生成 `.godotcsx/generated/SceneNodes.g.cs` 强类型节点路径与 `Get<Node>()` 访问器 | `--project <dir>` `[--skip-build]` |
| 8 | **`export-windows`** | 基于官方 Godot 4.6.2 模板导出 Windows x86_64 独立 `.exe` + `.pck` + `GDExtension` + 自包含 `.NET 10` 运行时与 `distribution.json`（自动剔除 `libs/godotcsx/**` 与 `*.nupkg`） | `--project <dir>` `--out <dir>` `[--name <Exe>]` `[--configuration Release\|Debug]` `[--write-report]` |
| 9 | **`export-android`** | 基于官方模板导出 `arm64` / `x86_64` 双架构 `16 KB` 页对齐签名 `.apk`（支持从 `.godotcsx/runtime-cache/android/` 全离线组装），自动执行 `apksigner` v2/v3 验签与防泄漏审计 | `--project <dir>` `--out <apk>` `[--archs arm64\|arm64,x86_64]` `[--package-name <id>]` `[--write-report]` |
| 10 | **`export-web-h5`** | 导出严格 CSP（零内联、零 `eval`）WebGL2 流式 H5 包（支持 5 大渠道、Brotli/Gzip 预压缩、服务器配置与一键上传 ZIP，支持离线读取 `.godotcsx/runtime-cache/web/`） | `--project <dir>` `[--channel standard\|itch\|poki\|discord\|telegram]` `[--compression br-gz\|gz\|br\|none]` `[--max-dpr 2]` `[--scale-mode responsive\|fit-landscape\|fit-portrait]` `--out <dir>` `[--zip]` |
| 11 | **`export-minigame`** | 导出完整引擎国内 **13 大平台小游戏与快游戏（`.rpk`）**（`wechat`/`douyin`/`kuaishou`/`bilibili`/`qq`/`alipay`/`taobao`/`meituan`/`oppo`/`vivo`/`xiaomi`/`huawei`/`honor`，支持本地分包与 `--remote-url` CDN 双模式，零 WASM 重编） | `--project <dir>` `--platform <13平台之一>` `[--out <dir>]` `[--orientation landscape\|portrait]` `[--app-id <id>]` `[--package-name <pkg>]` `[--private-key <pem>]` `[--certificate <pem>]` `[--remote-url <url>]` `[--use-saved-profile]` |
| 12 | **`hotupdate-build`** | 构建跨平台双槽 C# `.dll` + 可选 `patch.pck` 热更新补丁包与四端 SHA-256 清单 | `--project <dir>` `--version <ver>` `[--version-code <int>]` `[--target windows\|android\|web\|minigame\|all]` `[--patch-assets <dir>]` `--out <dir>` |
| 13 | **`audit-minigame`** | 按所选 13 平台精确体检 `MB` 包体配额（`30.0000 MB` vs `20.0000 MB`）、`.rpk` 签名与布局、GDPC `.pck` Top-10 大文件归因、敏感/调试文件（`.pdb`/`.pem`/真实 `wx`/`tt` AppID）防泄漏与移动端 `ETC2/ASTC` 贴图防黑块风险 | `--project <dir>` `[--minigame-dir <dir>]` `[--platform <13平台之一>]` `[--fail-on-error]` `[--json]` |
| 14 | **`open-devtools`** | 调起本机微信开发者工具或**抖音开发者工具**（`bytedanceide:?path=<encoded>&project-type=microgame`）打开已导出的小游戏工程（支持 `--dry-run` 预检命令行与 URI） | `--project <dir>` `[--minigame-dir <dir>]` `--platform wechat\|douyin` `[--dry-run]` |
| 15 | **`pack-release`** | （`v1.1.0` · 源码仓库）一键打包全套独立发行资产：`GodotCSX.Runtime.<ver>.nupkg`、`godotcsx-addon.zip`、`godotcsx-assetlib.zip`、`godotcsx-toolchain.tar.gz`、分平台/全平台运行库 `.tar.gz`、`SHA256SUMS.txt` 与 `release-manifest.json` | `[--version 1.1.0]` `[--release-tag v1.1.0]` `[--out release/v1.1.0]` |
| 16 | **`export-linux`** | 基于官方 Godot 4.6.2 `linux_release.<arch>` 模板导出 Linux / Steam Deck ELF64 发行包，支持 `--bundle-dotnet` 内置微软官方 `.NET 10` Linux 运行时、纯 LF `launch.sh`、防虚胖 `.pck` 与 `.tar.gz` | `--project <dir>` `--out <dir>` `[--name <Exe>]` `[--arch x86_64\|arm64]` `[--bundle-dotnet]` `[--tar-gz]` `[--write-report]` |
| 17 | **`export-macos`** | 基于官方 `macos.zip` 模板构建标准 Mach-O Universal `<Name>.app` 与 `<Name>-macos-universal.zip`（含防虚胖 `.pck` 与托管目录） | `--project <dir>` `--out <dir>` `[--name <App>]` `[--bundle-id <id>]` |
| 18 | **`prepare-ios`** | 基于官方 `ios.zip` 模板准备 iOS Xcode 交付舞台与 `ios-hotupdate-compliance.json`（强制 `MONO_AOT_MODE_INTERP_ONLY` App Store 合规热更） | `--project <dir>` `--out <dir>` `[--name <App>]` `[--bundle-id <id>]` |
| 19 | **`prepare-harmonyos-next`** | 生成符合华为 AppGallery 规范的 HarmonyOS NEXT DevEco Studio Stage 模型工程（严格三段式 `--bundle-name` 校验、`__OHOS__` jitless Mono `CMakeLists.txt` 与 `rawfile/` 载荷） | `--project <dir>` `--out <dir>` `--bundle-name <com.org.app>` `[--orientation landscape\|portrait]` |
| 20 | **`android-run`** | 一键 Android 真机/模拟器 ADB 安装、反向代理端口转发（`--reverse-port`）与 `logcat` 异常采集（无在线设备时支持 `--if-online` 优雅跳过） | `--project <dir>` `[--apk <apk>]` `[--package-name <id>]` `[--reverse-port <port>]` `[--wait-marker <str>]` `[--if-online]` `[--json]` |

### 1.2 常用命令组合示例

```powershell
# 初始化新工程 + 体检 + 强类型节点生成 + 开启实时 HMR 监听
npm run godotcsx -- init --project my-game --name MyGame --with-starter
npm run godotcsx -- doctor --project my-game --json
npm run godotcsx -- codegen --project my-game
npm run godotcsx -- build --project my-game --configuration Debug --watch

# 四端全量发布（以旗舰 3D 示例 samples/squash-the-creeps-3d 为例）
npm run godotcsx -- export-windows --project samples/squash-the-creeps-3d --out dist/win --name SquashTheCreeps3D --write-report
npm run godotcsx -- export-web-h5 --project samples/squash-the-creeps-3d --channel standard --compression br-gz --out dist/h5 --zip
npm run godotcsx -- export-android --project samples/squash-the-creeps-3d --archs arm64,x86_64 --package-name com.godotcsx.squashthecreeps3d --out dist/android/SquashTheCreeps3D.apk --write-report
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform wechat --orientation landscape --out dist/wechat
npm run godotcsx -- audit-minigame --project samples/squash-the-creeps-3d --minigame-dir dist/wechat/wechat-minigame --platform wechat --fail-on-error --json
```

---

## 2. `GodotCSX Studio` 编辑器工作台与全平台发布中心

启用工程插件 **项目设置 -> 插件 -> `GodotCSX Studio`**（`addons/godotcsx_editor/plugin.cfg`）后，官方原版 Godot 4.6.2 编辑器即获得与 `GodotTSX Studio` 对齐的完整可视化研发工作台（中英文随编辑器语言自动切换，亦可在项目设置 `godotcsx/editor/language` 显式设为 `"auto"` / `"zh"` / `"en"`；CLI 路径解析自动优先选择独立工程内的 `libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs`）：

```text
GodotCSX Studio (addons/godotcsx_editor/)
├── 编辑器底部面板 (GodotCSX Studio)
│   ├── New C# Script          # 快速新建强类型 C# 脚本
│   ├── Build C#               # 增量编译 .csproj + 刷新 Roslyn 元数据（不锁 DLL）
│   ├── Watch HMR              # 一键启停后台 --watch 实时保状态热重载
│   ├── Doctor                 # 一键运行全栈环境体检并输出诊断日志
│   ├── Installer              # 打开 760 × 540 一键安装与环境向导
│   ├── Open Build & Export    # 打开 1060 × 700 独立全平台构建发布中心窗口
│   └── BuildLogView           # 实时展示编译耗时 (ms)、产物大小 (MB) 与文件行号错误定位
├── F5 运行前自动编译钩子 (_build() -> bool)
│   ├── 按 F5 运行前自动执行 C# 增量编译
│   └── 编译存在语法/类型错误时自动阻断启动，并在底部日志高亮定位 `脚本.cs(行,列)`
├── 一键安装与环境向导窗口 (760 × 540 · godotcsx_installer_wizard.gd)
│   ├── 零预装 libs/godotcsx 即可启动：纯 GDScript 解析并按 FileAccess.get_sha256() 强校验缓存目录 SHA256SUMS.txt
│   ├── 一键解压 godotcsx-toolchain.tar.gz -> 初始化离线 NuGet.Config/.csproj -> 安装所选三端运行库 -> 离线编译 -> doctor
│   └── 仅在真实 GUI 编辑器且缺失运行库时延迟自动弹出（无头 --headless 模式绝不弹窗阻塞）
├── 独立全平台构建发布中心窗口 (1060 × 700)
│   ├── 左侧搜索框 + 8 大平台导航：Windows x64 / Linux & Steam Deck / Android APK (+ ADB android-run 按钮) / Apple (macOS & iOS) / HarmonyOS NEXT / WebGL2 & Overseas H5 / 国内 13 平台小游戏与快游戏 (.rpk) / C# HotUpdate
│   ├── 小游戏页签内置 13 平台下拉选择、实时 MB 配额上限提示与一键 Export / Audit / Open DevTools (微信 & 抖音)
│   └── 配置自动持久化至 .godotcsx/export-profiles.json（关闭重开自动回填）
└── GodotCSXUniversalExporter (EditorExportPlugin)
    ├── 自动剔除 libs/godotcsx/**、*.nupkg、NuGet.Config、*.rpk、*.pem、bin/、obj/、.godotcsx/、addons/godotcsx_editor/、*.pdb、*.keystore、*.jks、*.key
    └── 按目标平台智能剔除跨平台原生库（如导出 Windows 时剥离 Android .so，导出 Web 时剥离所有桌面/移动原生库）
```

> 也可随时通过编辑器顶部菜单 **项目 -> 工具 -> GodotCSX: 一键安装与环境向导 (Installer)...** 或 **GodotCSX: 打开构建与全平台发布中心...** 打开对应窗口。

---

## 3. `audit-minigame` 包体配额、PCK 归因与防黑块体检说明

`audit-minigame` 是小游戏提审前的自动化红线检查工具（传 `--fail-on-error` 可在 CI 中直接阻断不合规构建）：

| 检查维度 | 校验规则（`MB`） | 失败拦截场景 |
| :--- | :--- | :--- |
| **13 平台包体配额** | 主包 `<= 4.0000 MB` · 微信/抖音/快手/B站/QQ 单分包 `<= 20.0000 MB` / 总包 `<= 30.0000 MB`；支付宝/淘宝/美团/OPPO/vivo/小米/华为/荣耀 单分包 `<= 16.0000 MB` / 总包 `<= 20.0000 MB` | 任一配额超标即报 Error 并建议开启 `--remote-url` CDN 缓存模式 |
| **快游戏 `.rpk` 签名与布局** | 校验 `manifest.json`、`logo.png`、`META-INF/{MANIFEST.MF,CERT.SF,CERT.RSA}`（vivo 额外核对 `minigame.config.json`） | 缺失 `.rpk`、签名不完整或混入 `.pem`/`.key` 私钥即失败 |
| **GDPC `.pck` 资源归因** | 解析 `godot.pck` V3 索引并输出 **Top-10 最大资源文件清单（单位 `MB`）** | 快速定位意外打入的未压缩音频、超大贴图或冗余资源 |
| **敏感与调试文件防泄漏** | 扫描 `.pck` 与分包目录中的非法后缀与配置文件 | 发现 `.pdb`、`.pem`、`.keystore`、`.jks`、`.key`、`.rpk`、`libs/godotcsx/`、`.cs` 原始源码或真实 `wx`/`tt` 18 位十六进制 AppID 即强制失败 |
| **移动端 `ETC2/ASTC` 贴图防黑块** | 扫描工程 `*.import` 中的 `CompressedTexture2D`（`compress/mode=2` VRAM 压缩）并核对 `project.godot` | 存在 VRAM 压缩贴图且 `textures/vram_compression/import_etc2_astc != true` 时标记 `blackTextureRisk=true` 并报错阻断 |

---

## 4. 常见问题排查（FAQ）

1. **Q：打开示例工程按 `F5` 提示找不到 `godotcsx_runtime` 动态库怎么办？**  
   **A**：仓库 `.gitignore` 严格忽略二进制 `.dll`/`.so` 文件。首次拉取仓库后运行一次：
   ```powershell
   npm run godotcsx -- install-runtime --project samples/squash-the-creeps-3d --platforms all
   npm run godotcsx -- build --project samples/squash-the-creeps-3d --configuration Debug
   ```
   即可在 1 秒内补齐本机运行库并生成元数据。

2. **Q：`install-runtime` 提示拒绝覆盖已修改文件（`Refusing to overwrite locally modified runtime file`）？**  
   **A**：`install-runtime` 通过 `.godotcsx/runtime-ownership.json` 的 SHA-256 记录保护用户手工修改的运行库配置。确认需要强制刷新为官方受管版本时追加 `--force`。

3. **Q：在 Web H5 或微信小游戏中如何将包体从 `15.0822 MB` 进一步压低到本地 `7.6340 MB`？**  
   **A**：使用 `export-minigame --platform wechat --remote-url https://your-cdn.example.com/game/`。`godot.pck`（`7.4482 MB`）会自动输出到独立 `remote-cdn/` 目录供上传 CDN，小游戏本地仅保留 `0.5279 MB` 主包 + `7.1061 MB` 引擎分包，首次启动后按 SHA-256 缓存于 `wxfile://usr/godotcsx_remote_cache/` 实现秒开。

4. **Q：WebGL2 H5 部署到 Nginx / Cloudflare Pages / Vercel 后如何生效 Brotli 流式加载？**  
   **A**：`export-web-h5 --channel standard --compression br-gz` 已自动在输出目录生成 `_headers`、`vercel.json` 与 `nginx-brotli.conf`，直接随静态目录上传或在 Nginx `server {}` 中 `include nginx-brotli.conf;` 即可生效 `Content-Encoding: br`（`godot.wasm.br = 7.1061 MB`）。

5. **Q：热更新发布坏包导致启动崩溃怎么办？**  
   **A**：无需人工介入。`Godot.HotUpdate` 在每次加载业务程序集前先持久化递增失败计数；连续 3 次未到达 `HotUpdate.MarkBootHealthy()` 即自动触发无感回滚至上一健康槽位（`slot-a` / `slot-b` 或基础包 `res://`），确保线上玩家永不陷入白屏死循环。
