# ADR 0004：Godot 4 自有 Mono embedding / WASM P0 迁移矩阵

- 状态：备选研究记录；当前正式发行主线改为 AOT Secure，见 `docs/architecture-review.md`
- 日期：2026-12-16
- 目标：Godot 4.7 标准引擎内嵌自有 MonoHost，运行最小 C# assembly；Web 目标把 Mono 静态接入 Godot Web 主模块

## 目标架构

```text
Godot 4.7 standard C++ engine/runtime
  ├─ MonoEmbedHost C++ module
  │    ├─ Mono runtime init/shutdown
  │    ├─ managed assembly/VFS loader
  │    ├─ C# binding / Variant / Object bridge
  │    └─ C# entrypoint + frame/signal callbacks
  ├─ Game C# assemblies
  └─ platform provider
       ├─ Native desktop/mobile
       └─ Web Mono WASM + wx/tt JS host
```

当前状态：Godot 4.6.2 标准 GDScript Web shell 已在 `framework4/Web.Shell`
成功导出；Godot 4.7 标准源码已在 `build/godot47-source` 建立自有
`mono_embed` module，并已成功编译 module、链接 Mono 动态 import library，生成
`godot.windows.template_debug.x86_64.mono_embed.exe`。下一步是用 C++ module init
直接启动 Mono 并加载 managed fixture；当前 Web Mono WASM 仍未接入。

**Linux/WSL 是框架维护者的一次性 Web 构建环境，不是每个游戏开发者的使用依赖。**
普通开发者使用标准 Godot editor、C# compiler/binding package 和中台预构建模板；
Mono WASM/Web 模板由中台 CI 发布。当前仓库已在 Windows 上验证 Native MonoHost 的
动态 runtime 方向，Web WASM runtime 仍需单独的 wasm32 Mono 构建产物。

最终公共 C# 层是 `framework4/Framework.Contracts` + `Framework.Runtime`；它们由自有
Mono binding/assembly loader 引用。运行时 C# 由 C++ MonoHost 直接启动，不经 GDScript。
Web 的 JS/文件/PCK/小游戏能力经过 C++→JS bridge 和内容协议。

## 两个版本的关键差异

| 能力 | Godot 3.6.2 Mono Web | Godot 4.6.2 当前源码 | P0 动作 |
|---|---|---|---|
| 托管 runtime | 静态 Mono WASM，`mono_wasm_load_runtime("managed", ...)` | hostfxr/CoreCLR；Web 平台没有 `mono` supported flag | 不能整文件复制；P0 先验证 patched Mono WASM runtime |
| C++ runtime init | `gd_initialize_mono_runtime()` 有 `JAVASCRIPT_ENABLED` 分支 | `GDMono::initialize()` 通过 hostfxr、runtime config、plugin delegate | 新增 Web runtime backend，保持 4.x GodotPlugins/plugin callbacks 契约 |
| WASM trampoline | `gd_mono_wasm_m2n.cpp/.h` + patched Mono diff | 4.x Mono 目录没有对应文件 | 按 4.x managed callback/interop ABI 重建，不能直接复制 3.x header |
| Web platform build | `modules/mono/config.py` 支持 javascript，默认 mono_static | `platform/web/detect.py:get_flags()` 不声明 mono，`modules/mono/config.py` 缺 mono capability 会退出 | 先在 Web flags 中显式声明能力，再让 mono configure 接受 web |
| C# glue | Godot 3 GodotSharp/Mono glue | 自有 MonoHost/C# binding；不以官方 GodotSharp/source generators 为主方案 | 先实现最小 Object/Variant/Node bridge，再扩大 API |
| 程序集 | `.mono/assemblies` + `scripts_metadata.release` | 4.x desktop/native `.godot/mono` / runtime config；Web `dlopen` 仅用于 WASM side modules，不是 managed DLL loader | 设计独立 `managed` VFS 目录和 Web assembly manifest |
| AOT | 3.x exporter 对 WASM 有 TODO，Web 依赖 Mono interpreter | 4.x NativeAOT 主要服务 iOS/部分 native | P0 不做 AOT，先做 interpreter/managed runtime；AOT 另开研究分支 |

## 建议源码切片顺序

1. **Web 空壳基线**：不启用 Mono，构建 Godot 4 Web 模板，确认 `platform/web` 的 Emscripten 版本、JS shell 和标准场景运行。
2. **Mono runtime 选择**：在 Linux/WSL 准备 Emscripten 4.x；验证旧 Mono 6.12/WASM 是否能编译，若不能，评估与 Godot 4 C# glue 兼容的可嵌入 runtime。不能假设 `godot-mono-builds` 的 Emscripten 1.39.9 脚本可直接使用。
3. **C++ module bootstrap**：`modules/mono_embed` 直接注册 `MonoEmbedHost` singleton；从 project settings 读取 managed root/binding assembly/entrypoint，在 module init 中初始化 Mono、加载 binding、调用 C# entrypoint。GDScript 仅作为临时 smoke harness，最终运行路径不使用它。
4. **Native MonoHost**：Windows 先用动态 Mono import library 验证；Mono static archive 必须用匹配 CRT 重新构建，不能混用 `/MD` Mono archive 与 Godot `/MT`。实现 assembly loader、domain/thread attach、managed exception 和 shutdown。
5. **C# binding**：自有 managed binding assembly 直接对应 Godot 4.7 `Object`/`Variant`/`Node`/signals；先实现最小 C# GameEntry/Node，不接官方 GodotSharp/hostfxr。
6. **Web Mono**：为 `mono_embed` 增加 wasm32 runtime backend，将 Mono WASM runtime、BCL、静态库/objects、JS imports 和 Godot Web 主 WASM 放在同一链接图；P0 固定单线程、不使用 dlink。
7. **托管 VFS**：assembly loader 优先支持 Godot `res://`/PCK bytes → `mono_image_open_from_data_with_name`，再扩展依赖解析；不能依赖物理 DLL 的 `dlopen`。
8. **C++→JS bridge**：C++ MonoHost 的 native callbacks 直接调用 Godot Web JavaScript bridge，宿主只实现 wx/tt provider；不经过 GDScript。
9. **小游戏宿主**：微信 `WXWebAssembly` 和抖音 `tt` 分别提供 WASM/文件/网络/生命周期 adapter；协议共用，API 不混用。

## P0 放行标准

- 可重复构建 Godot 4 Web 模板；
- Mono runtime 初始化不依赖浏览器 JIT；
- 一个托管 assembly 可加载、调用、异常返回和 GC；
- 一个 Godot 4 C# Node 可注册、进入/退出树、收到帧回调；
- JS bridge 请求、响应、超时、取消、事件协议稳定；
- 浏览器和微信容器都能启动最小 PoC；
- 生成物中的 Godot、Mono、Spine、小游戏 SDK 和测试 assembly 权利清单明确。

## 停止条件

出现以下任一情况时停止把当前游戏框架迁入 Mono Web：

- 只能通过修改闭源/无授权 runtime 才能链接；
- CoreCLR/Mono runtime 与 Godot 4 Web 主模块 ABI 无法稳定接合；
- 没有可重复的 Linux/WSL 构建链；
- managed assembly 需要大量反射/动态加载而无法保留元数据；
- 微信或抖音容器无法提供所需 WASM/文件/生命周期能力。

停止后可转路线 B：Godot 4 标准 Web + GDScript/C++/JS/WASM 执行层，共用 `framework4` 协议和资源/平台 adapter；Native C# 继续用于桌面/移动目标。
