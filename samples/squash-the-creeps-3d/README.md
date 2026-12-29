# Squash the Creeps 3D — GodotCSX 无限制 C# 商业旗舰示范工程

本工程是 **GodotCSX Commercial v1.0** 的完整引擎（Full 2D + 3D + Physics）旗舰商业示范游戏，完全使用 **Godot 4.6.2 原生 3D 几何体与材质** + **100% 无限制现代 `.NET 10` / C# 13** 构建：**0 `.gd` 业务胶水脚本、0 `MonoWasmHost` 引导节点**，一套 C# 源码直通 **Windows PC、WebGL2 H5、Android APK 与微信小游戏** 四大平台。

---

## 目录结构

```text
samples/squash-the-creeps-3d/
├── Main.tscn                      # 主 3D 场景（WorldEnvironment / DirectionalLight3D / Camera3D / Ground / Path3D / CanvasLayer HUD）
├── Player.tscn                    # 多部件 3D 主角（CharacterBody3D + Area3D MobDetector + AnimationPlayer）
├── Mob.tscn                       # 多部件 3D Creep 怪物（CharacterBody3D + AnimationPlayer）
├── SquashTheCreeps3D.csproj       # .NET 10 / C# 13 工程（引用 GodotCSX.FullRuntime）
├── data/game-rules.json           # 玩法规则表（支持 HotUpdate patch.pck 热更覆盖）
├── scripts/
│   ├── Main.cs                    # 刷怪调度、async/await ToSignal、try/catch/using、System.Text.Json 存档、LINQ 战绩统计、60+ 3D 压测与自动走查 AI
│   ├── Player.cs                  # CharacterBody3D 3D 移动跳跃、MoveAndSlide 踩怪反弹、[ExportRange]、[Signal]、[GodotNode]、[PersistState] HMR
│   ├── Mob.cs                     # 随机朝向与速度、LookAtFromPosition、踩扁缩放与 [Signal] Squashed
│   ├── ScoreLabel.cs              # 实时分数 / 连击 / 最高分 / 局数 HUD
│   ├── HotUpdateBanner.cs         # 顶栏 Godot.HotUpdate 版本与活跃槽位（base / slot-a / slot-b）横幅
│   └── TouchControls.cs           # 纯 StyleBoxFlat 移动端/微信多点触控虚拟摇杆 + JUMP 按钮
├── addons/godotcsx_editor/        # GodotCSX Studio 编辑器插件与全平台构建发布中心
├── addons/godotcsx_runtime/       # GDExtension 运行库描述符（二进制经 CLI 一键安装，不入库）
├── .vscode/                       # VS Code CoreCLR F5 断点调试与 --watch HMR 任务配置
├── export_presets.cfg             # 防虚胖三端导出预设（Windows / Android / Web）
├── godotcsx.minigame.json         # 微信小游戏横屏与 MB 配额配置
└── project.godot                  # 标准官方 Godot 4.6.2 工程配置（import_etc2_astc=true）
```

---

## 3 分钟快速上手（编辑器 F5 与 CLI 双路径）

在仓库根目录执行：

```powershell
# 1. 为示例工程一键补齐全平台本机运行库（Windows / Android / Web）
npm run godotcsx -- install-runtime --project samples/squash-the-creeps-3d --platforms all

# 2. 编译 C# 业务程序集并生成 Roslyn 场景脚本元数据（加 --watch 开启运行期保状态 HMR）
npm run godotcsx -- build --project samples/squash-the-creeps-3d --configuration Debug

# 3. 环境体检
npm run godotcsx -- doctor --project samples/squash-the-creeps-3d --json
```

完成后：
- **官方标准版 Godot 4.6.2 编辑器**：直接打开 `samples/squash-the-creeps-3d/project.godot`，按 **`F5`** 即可在编辑器中游玩（底部 **GodotCSX Studio** 面板支持一键构建、Watch HMR 与打开 `1060 × 700` 全平台构建发布中心）；
- **VS Code 断点调试**：打开 `samples/squash-the-creeps-3d/` 文件夹并按 **`F5`**，自动编译并附加 `.NET 10` CoreCLR 源码断点。

---

## 操控方式与自动化走查 / 3D 压测参数

- **桌面端**：`WASD` 或方向键移动，`Space` 跳跃（也可鼠标拖动左下角虚拟摇杆并点击 `JUMP`）；
- **移动端 / 微信小游戏**：多点触控左下角虚拟摇杆移动 + 右下角橙色 `JUMP` 按钮跳跃；
- **自动化 3D 实战走查与压测开关**（支持桌面命令行参数 `-- --auto-play-rounds=3 --stress-mobs=60` 与 Web URL 查询参数 `?auto-play-rounds=3&stress-mobs=60`）：
  - `--auto-play-rounds=<N>`：自动验证多点触控虚拟摇杆并操控主角在 3D 空间真实物理起跳踩扁 Creep 怪物完成 `N` 轮结算与存档持久化；
  - `--stress-mobs=<N>`：同屏生成 `N` 个 3D `CharacterBody3D` 怪物实体并采样每帧平均 / P50 / P95 耗时（`ms`）与峰值内存（`MB`）。

---

## 四大平台一键导出命令

```powershell
# PC (Windows x86_64 独立 .exe)
npm run godotcsx -- export-windows --project samples/squash-the-creeps-3d --out dist/squash3d-windows --name SquashTheCreeps3D --write-report

# Web (WebGL2 H5 流式包 + 严格 CSP + ZIP)
npm run godotcsx -- export-web-h5 --project samples/squash-the-creeps-3d --channel standard --compression br-gz --out dist/squash3d-web-h5 --zip

# Android (ARM64 + x86_64 16 KB 页对齐签名 .apk)
npm run godotcsx -- export-android --project samples/squash-the-creeps-3d --archs arm64,x86_64 --package-name com.godotcsx.squashthecreeps3d --out dist/squash3d-android/SquashTheCreeps3D.apk --write-report

# 微信小游戏 (本地分包模式 + 包体与防黑块体检)
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform wechat --orientation landscape --out dist/squash3d-wechat
npm run godotcsx -- audit-minigame --project samples/squash-the-creeps-3d --minigame-dir dist/squash3d-wechat/wechat-minigame --platform wechat --fail-on-error --json

# 微信小游戏 (CDN 远程加载模式)
npm run godotcsx -- export-minigame --project samples/squash-the-creeps-3d --platform wechat --orientation landscape --remote-url https://cdn.example.com/squash3d/ --out dist/squash3d-wechat-remote

# C# .dll + patch.pck 热更新补丁包构建（无需重编 .exe 或 WASM）
npm run godotcsx -- hotupdate-build --project samples/squash-the-creeps-3d --version 1.1.0 --version-code 10100 --target all --out dist/squash3d-hotupdate-v110
```
