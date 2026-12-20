# ADR 0001：Godot 4 C# 小游戏 Web 运行时路线

- 状态：历史研究记录；当前主线由 `docs/architecture-review.md` 的 AOT Secure 草案重新评审
- 日期：2026-12-15
- 范围：Godot 4.6.x、C#、微信/抖音小游戏 Web 宿主

## 背景

目标是新项目以 Godot 4.6 为基础，框架层使用 C#，首批支持微信和抖音小游戏，并允许后续增加其他小游戏宿主。Spine 和 VAT 由 Godot 4 适配层重新接入或实现。Godot 3.6.2 工程用于理解既有框架、协议和小游戏宿主桥接行为，不作为新项目的运行时基线。

本机 `D:\soft\Godot_v4.6.2` 是 Godot 4.6.2 标准版。Godot 4.6 官方文档明确说明 Godot 4 C# 项目当前不能导出 Web；这是 C# Web 支持边界，不代表 Godot 4 的 GDScript/C++ Web 导出也不能构建。本机 4.6.2 Web 模板存在，`.mono` 模板目录没有 Web 模板。

Godot 3.6 的官方文档历史上支持 Mono 项目导出 HTML5，但 C# Web 只支持 Regular 导出类型。仓库 Godot 3.6.2 Mono 源码进一步显示，JavaScript 平台使用静态 Mono WASM：Mono runtime 被链接进 Emscripten 引擎主模块，启动时调用 `mono_wasm_load_runtime("managed", ...)`，并依赖 WASM icall trampoline 和配套 JS glue。这不是把一个普通 .NET WASM side module 或若干 DLL 附加到 Godot Web 导出。

当前游戏程序集面向 Godot 3.6.2 / `net472`，并依赖 GodotSharp 3、Yoka/yokaverse 程序集及大量 Godot 3 API。程序集 AOT、运行时宿主与 C#→Godot 4 API 绑定是三个不同问题，不能用单一“把 DLL 编译成本机代码”概括。

## 历史决策（已被当前评审草案取代）

**当前不把任何 Godot 4 C# Web 方案视为已成立。优先开展 Godot 4.6 源码级 Mono WASM PoC；P0 通过前不迁移大批 C# 框架代码。**

Godot 4.6 源码树虽然包含桌面 Mono 模块和 Emscripten Web 主模块，但源码核查显示 Web 平台的 `supported` 配置没有声明 `mono`，Mono 模块没有 Godot 3 版本的 `mono_wasm_load_runtime` 启动路径、WASM icall trampoline 和 C# Web 程序集导出/装载实现。要走此路线，需移植整套宿主集成：Mono WASM runtime、Godot 4 C# glue、托管程序集打包/装载、Emscripten/JS glue、导出模板、小游戏文件系统及宿主 adapter。仅有 `modules/mono`、标准 Web 模板或 `JavaScriptBridge` 都不足以证明 C# Web 可运行。

保留两条路线用于验证和止损：

1. **路线 A：源码级 Mono WASM 移植（优先 PoC）**。以 Godot 4.6 Web Emscripten 模块作为主模块，在源码构建中集成 Mono WASM 和 Godot 4 C# 绑定。仅在最小 C# Node、程序集装载和桥接往返均通过后，才迁框架层。
2. **路线 B：程序集 AOT/IL2CPP 类方案（独立研究）**。只针对有合法使用权、能从托管 IL 处理中间产物的场景评估；不把 Unity IL2CPP 当作通用 Godot 编译器。需另外解决 GodotSharp API、对象生命周期、GC、反射元数据、链接模型和小游戏 ABI。没有源码会增加修复与授权风险，但本身不等于任何 AOT 都技术上不可能。

若路线 A 失败或超出可控边界，备选是 Godot 4 标准 Web/GDScript/C++ 运行时与 Native Godot 4 C# 运行时分开交付，共享 schema、协议、资源清单和平台 bridge 合同；不能声称浏览器端也执行同一套 C# 业务代码。

不采用 Godot 4 官方 `.NET` Web 作为当前路线。它的桌面 C# 工程、Godot 4 标准 Web 模板与小游戏目标是不同产物链；不能把其中任何一个单独当作完整方案。

## 方案比较

| 方案 | 技术判断 | 决策 |
|---|---|---|
| Godot 4.6 官方 .NET Web 导出 | 官方当前不支持 C# Web 导出；不能用它作为产品构建路径 | 不采用 |
| Godot 4.6 + 移植/嵌入 Mono WASM | Godot 4.6 Web 配置尚未接 Mono；需重建 Mono 初始化、绑定、托管程序集装载和 Web 导出链。与 Godot 3 历史方案有架构参考，但不是现成配置 | 首选研发 PoC，未通过前不批准产品路线 |
| 仅托管程序集 + NativeAOT/IL2CPP 类 | IL2CPP 不是通用 IL→C++ 产品；AOT 不自动提供 GodotSharp、GC/对象生命周期、反射元数据、WASM 主/副模块链接及 JS ABI。无源码时仍可对 IL 做部分编译，但修复和授权风险更高 | 独立研究；不作交付承诺 |
| Godot 4 Web/GDScript + Native C# | Web 与原生使用不同执行层，共享 schema、协议和平台接口；若要求同一 C# 业务在浏览器执行，此路线不满足 | Mono PoC 失败后的产品备选 |

## AOT / IL2CPP 与“没有源码”

- 没有 C# 源码不必然阻止 IL 层 AOT：部分编译器可以从托管程序集/IL 工作。因此“无源码所以 IL2CPP 绝对不可行”不是准确的技术论断。
- 但 Unity IL2CPP 不是通用工具，不能直接把 GodotSharp/yokaverse 程序集变成可由 Godot 4 使用的 WASM/C++ 游戏模块。自研通用转换器、运行时、Godot API 绑定、GC/对象生命周期、反射元数据和导出器属于新的运行时项目。
- NativeAOT 同样不会自动解决 Godot C# Web 的入口/链接模型、GodotSharp 内部调用、GodotObject 生命周期、动态程序集加载和反射保留问题。
- 本项目代码包含反射调用、`Activator.CreateInstance`、动态类型发现、异步流程和 Godot 3 API 绑定。若未来评估 AOT，必须先做无 Godot API 的纯 C# 小库试验，再逐层加入 Godot 绑定和真实程序集；每一步验证 GC、异常、反射、回调、包体和内存。
- AOT 或反编译都不会改变上游代码、程序集、资源、Spine 数据、SDK 和商标的权利归属。

## 小游戏平台适配边界

平台无关层定义统一能力接口，例如：

- 初始化与能力查询；
- 同步/异步 JS 调用及 callback ID；
- 登录、分享、支付、广告等平台服务；
- 下载、持久化、虚拟文件系统和资源包 staging；
- 生命周期、音频焦点、设备信息与平台日志。

Godot 核心/框架不直接依赖 `wx.*` 或 `tt.*`。微信 adapter 负责 `GameGlobal`、`WXWebAssembly`、文件系统、下载和 SDK API；抖音 adapter 单独处理 `tt.*`、其 WASM 装载和文件/网络生命周期。桥接协议可复用 JSON module/method/params/callbackId 的思路，但 Godot 3 `JavaScript.GetInterface`、Mono WASM glue 和导出 shell 不能原样假定适用于 Godot 4。

## 技术 PoC 与放行门槛

### P0：引擎与 Mono 主模块

1. 固定 Godot 4.6.2 源码 commit、Emscripten 版本和 Mono runtime 来源/commit。当前独立源码检出是 tag `4.6.2-stable`，commit `001aa128b1cd80dc4e47e823c360bccf45ed6bad`；需保留第三方模块改动边界。
2. 准备与平台匹配的 Emscripten、Mono WASM runtime、WASM BCL 和 SCons；本机目前 `emcc`/`emcmake` 不在 PATH，尚无 4.x Mono/WASM 模板。
3. 建立最小 Godot 4 Web Emscripten 模板，先确认 GDScript 主场景可在标准浏览器 WebGL2 运行，得到未集成 Mono 的基线。
4. 对 Godot 4 Web 平台显式加入 Mono 构建支持，完成 Mono WASM 静态链接、初始化、managed VFS 和一个纯 C# 程序集加载。
5. 生成/迁移 Godot 4 C# glue：实现一个 C# Node 类型注册、生命周期回调、属性读取和信号/方法回调。

当前可复用的 `godot-mono-builds` 仓库只测试 Mono 6.12.0.206 与 Emscripten 1.39.9，并明确 Windows 不是直接构建环境；Godot 4.6 Web 源码要求 Emscripten 4.0+。因此不能把该仓库脚本当作 Godot 4.6 构建方案，必须在 Linux/WSL 中为新工具链重新验证 Mono WASM、BCL 和补丁。

### P1：小游戏宿主

6. 在标准浏览器先跑通 JS bridge → Godot → C# → JS callback 往返；再把同一 WASM 主模块接到微信 `WXWebAssembly` 和 GameGlobal adapter。
7. 抽象文件/网络/音频/生命周期。微信链路跑通后，为抖音单独写 `tt.*` adapter；不得以微信 API 假实现抖音兼容。
8. 接入一个小型、权利来源清楚的 C# 测试程序集和一个自有测试场景；测冷启动、首屏、包体、内存、帧率、回调稳定性、异常和 GC。

### 放行条件

- C# 主线程回调和 Node 生命周期跨 Emscripten/Mono/Godot 边界稳定；
- 托管对象引用、GC/释放和异常可观察且不会造成 use-after-free 或静默卡死；
- Web 模板可重复构建，输出可在浏览器与微信容器运行；
- bridge、文件、HTTP、WebSocket 与生命周期有可测的 adapter 契约；
- 明确 Mono runtime、Godot 第三方库、Spine runtime、小游戏 SDK 及应用程序集的许可/再分发清单。

若 P0 的 Mono WASM 初始化或 Godot 4 C# 节点绑定需要不可控的大规模运行时重写，应暂停 Godot 4 C# Web 主线，重新比较 Godot 3 Mono Web、Godot 4 GDScript/C++、或外部纯 C# 服务三种产品路线；不得先迁移成千上万行框架代码再验证宿主。

## 权利与合规风险

仓库可以确认 Godot 主体使用 MIT/Expat，并包含多种第三方依赖许可证；Spine runtime 使用 Esoteric Software 的 Spine Runtimes License Agreement，需满足其适用条件。

仓库未能确认 Yoka/yokaverse 游戏代码、抽取程序集、反编译源码、游戏资源与平台 SDK 的完整授权链。现有恢复/反编译文件和程序集只能说明工程中存在这些产物，不能证明获得了复制、修改、AOT、再分发或商业使用许可。AOT/IL2CPP 转换不会消除这类风险。正式纳入新框架或发行包之前，应由权利人/法务核对原始合同、第三方依赖许可、反编译授权、Spine 许可、微信/抖音 SDK 条款和素材权属。

本 ADR 是工程决策记录，不构成法律意见。

## 证据来源

- Godot 4.6 Web 文档明确当前 C# 项目不能导出 Web：<https://docs.godotengine.org/en/4.6/tutorials/export/exporting_for_web.html>
- Godot 4.6 C# 文档平台声明：<https://docs.godotengine.org/en/4.6/tutorials/scripting/c_sharp/c_sharp_basics.html>
- Godot 官方说明 .NET WASM 主模块/动态链接限制：<https://godotengine.org/article/platform-state-in-csharp-for-godot-4-2/>
- Godot 3.6 官方 C# 文档历史上列出 HTML5 支持：<https://docs.godotengine.org/en/3.6/tutorials/scripting/c_sharp/c_sharp_basics.html>
- 本地 Godot 3 Mono JS 平台配置：`build/godot/modules/mono/config.py`、`modules/mono/build_scripts/mono_configure.py`、`modules/mono/mono_gd/gd_mono.cpp`、`modules/mono/mono_gd/gd_mono_wasm_m2n.cpp`。
- 本地 Godot 3 AOT 导出器边界：`build/godot/modules/mono/editor/GodotTools/GodotTools/Export/AotBuilder.cs`。
- 本地微信 Web 主机和 JS adapter：`extract/wxapp-original/game.js`；应用桥接：`restore/decompiled_main/WXBridge.cs`、`GSH5.cs`。
- Godot 许可证：`build/godot/LICENSE.txt`；Spine runtime 许可证：`build/spine/LICENSE`。
