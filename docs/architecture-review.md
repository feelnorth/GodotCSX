# Godot 小游戏 C# 运行时与代码保护方案评审材料

- 状态：当前唯一主方案草案，等待人工/多模型审查；尚未获批准
- 日期：2026-12-16
- 目标读者：架构评审、引擎/编译器工程师、平台工程师、代码安全评审
- 评审对象：Godot 4.8 标准编辑器/引擎、C# 开发体验、微信/抖音小游戏 Web、正式包代码保护

> 本文刻意区分事实、外部公开资料、用户提供但本工作区没有复现的数据和设计建议。请审核者不要把“设计建议”当成已经完成的能力。

---

## 1. 目标和约束

### 1.1 目标

1. 使用 Godot 标准 GDScript 版编辑器/引擎作为编辑器基线。
2. C# 继续作为游戏和框架的主要开发语言。
3. 正式运行包使用微软官方 Mono browser-wasm SDK + AOT，不依赖官方 Godot `.NET` 编辑器、`GodotSharp.dll` 或 `hostfxr/CoreCLR` 作为正式游戏运行时。
4. 支持 Windows/native、WebAssembly、微信小游戏、抖音小游戏，并保留其他小游戏平台的扩展口。
5. 正式 Web 包尽量减少可直接恢复的 C# IL、源代码和完整反射元数据。
6. 运行时不通过 GDScript 作为 C# 的中间调用层。
7. Spine、VAT、资源分包和平台 SDK 都作为 Godot C++/JS 适配层重新接入。

### 1.2 约束

- 当前旧工程是 Godot 3.6.2 Mono + C#，有约 1,354 个 C#、934 个场景、556 个资源 PCK；旧工程大量依赖 Godot 3 API、Spine、VAT、微信 JS/虚拟文件系统。
- 当前工作区没有完整的原项目源码权利证明；旧工程含反编译/抽取程序集和资源。正式发布前必须另行核实权利链。
- 微信/抖音小游戏的 JS、文件系统、WASM、生命周期、网络和音频能力由平台宿主提供，不能把浏览器 HTML5 假设直接套到小游戏容器。
- “代码保护”不能保证客户端逻辑不可逆。目标是提高直接恢复成本、减少 IL 暴露、把关键权威逻辑放到服务端。

### 1.3 非目标

- 不承诺完整复刻全部 .NET/BCL/反射语义。
- 不承诺客户端 C++/WASM 对高水平逆向不可见。
- 不把当前 1,354 个旧 C# 文件直接丢进新 runtime。
- 不在没有垂直切片通过前承诺完整热更新。

---

## 2. 证据分级

### A：当前工作区已验证

- `build/godot47-source` 是 Godot 4.7 upstream，commit `5b4e0cb0fd279832bbdd69fed5354d4e5ad26f88`。
- `build/godot47-source/modules/mono_embed` 是本次新增的自有 C++ Mono embedding 实验模块；它是备选/对照切片，不是正式 AOT 主线。
- Godot 4.7 Windows template 已使用本机 Mono 6.12 动态 import library 构建成功，产物：
  `build/godot47-source/bin/godot.windows.template_debug.x86_64.mono_embed.exe`。
- `mono_embed` 已成功注册 `MonoEmbedHost` singleton；临时 GDScript smoke harness 日志能够看到：
  `MonoEmbedHost visible`。
- 使用 Mono 6.12 编译的两个最小 DLL 已通过 `MonoEmbedHost.initialize`、`load_assembly`、`invoke_static`，日志输出：
  `managed result: hello-from-mono-embed`。
- `aot_cpp` 目录的手写 generated C++ fixture 已由 MSVC/CMake 构建并输出：
  `hello-from-aot-cpp`。
- `framework4/Framework.Contracts`、`framework4/Framework.Runtime`、`framework4/Framework.Native.Godot4` 已多次构建通过；`Framework.Native.Godot4` 依赖官方 Godot.NET.Sdk，只作为 Native API 验证，不是正式 AOT binding；`Framework.Smoke` 的模块生命周期、内容依赖环和路径穿越测试通过。
- `framework4/Web.Shell` 已用本机 Godot 4.6.2 标准 Web 模板导出 `.html/.js/.wasm/.pck`；这是 GDScript/标准 Web 基线，不是 C# Web。

### B：官方/公开资料可核对

- Godot 4.6/4.x 官方文档当前明确官方 `.NET` C# 项目不能直接导出 Web；这只约束官方 `.NET` 产物链，不能单独否定自有 C++ embedding 或 host-style 方案。
- Godot 3 Mono Web 使用静态 Mono WASM、managed VFS、WASM glue 和 Emscripten 主模块；它是历史参考，不是 Godot 4 现成配置。
- 2dog 公开项目采用“Godot as a library”：Godot fork 编译为 `libgodot`，由 .NET host 启动；Web 将 `libgodot.a` 链入 browser-wasm .NET host。2dog 仍使用 GodotSharp。
- LeanCLR Godot 公开项目采用：官方 Godot .NET 编辑器用于开发，发布游戏由 LeanCLR 解释器/混合 AOT 运行，复用 GodotSharp API；Web/Android/Windows 有明确兼容限制。

参考链接：

- [2dog 官网](https://2dog.dev/)
- [2dog Core Concepts](https://2dog.dev/concepts.html)
- [2dog Web 配置](https://2dog.dev/configuration/web.html)
- [2dog GitHub README](https://github.com/outfox/2dog)
- [2dog Godot fork 4.8](https://github.com/outfox/godot/tree/2dog-4.8)
- [LeanCLR Godot README](https://github.com/focus-creative-games/leanclr-godot)
- [LeanCLR Godot 技术方案](https://raw.githubusercontent.com/focus-creative-games/leanclr-godot/main/docs/dotnet-development-leanclr-publishing.md)
- [Godot 许可证](https://godotengine.org/license/)

### C：用户提供但本工作区未复现

用户提供的截图/描述包含以下指标：

- 自研 IL2CPP 类方案：约 23 个 Chrome 测试通过；
- Godot 游戏改版：桌面、网页、微信小游戏模拟环境三端跑通；
- Web 引擎 WASM 约 16.65 MB，压缩后约 3.57 MB；小游戏总包约 13.96 MB，主包约 0.04 MB；
- 某些测试场景的步骤耗时从约 6.5 ms 降到约 0.27 ms；
- 热更新、签名和加密已有部分实现；
- LeanCLR/类似方案存在 H5 多线程、语法或 API 限制。

这些数据对本方案很有参考价值，但当前工作区没有独立复现，因此本文只把它们作为待核验基线，不作为已完成能力或外部事实。

---

## 3. 候选方案总览

| 方案 | 核心运行方式 | C# 兼容性 | Web/小游戏 | 正式包代码暴露 | 实现复杂度 | 适合定位 |
|---|---|---:|---:|---:|---:|---|
| 官方 Godot `.NET` | Godot `.NET` editor + GodotSharp + hostfxr/CoreCLR | 高 | 官方 Godot 4 Web 当前不成立 | 高 | 中 | Native 开发工具，不适合作为本项目 Web 主线 |
| 官方 Mono browser-wasm AOT | Microsoft SDK + AOT 编译 + IL 剥离 | 高 | 可做，微软维护的 runtime | 低（AOT + IL 剥离） | 低 | **正式包主线**（当前决策） |
| 2dog 类 host/libgodot | .NET host 启动 `libgodot`，Web 链到 browser-wasm .NET | 高 | 已证明路线可行，但 host/包体复杂 | 中到高 | 高 | 绕过官方 exporter、host 型产品 |
| LeanCLR/HybridCLR 类 | 发布模板内解释 IL/部分 AOT，复用 GodotSharp | 高到中 | 有平台/线程/语法/API限制 | 中到高 | 中高 | 快速迁移、兼容性 oracle、实验包 |
| 自研 C#→C++ AOT | C#/IL/语义 → C++，自有 C++ runtime | 初期低，逐步提高 | 原生/WebAssembly 都可控 | 低到中，仍可逆 | 极高 | 归档（团队规模不支持） |
| GDScript/C++ 重写 | 游戏逻辑迁出 C# | 低 | 官方 Web 最稳 | 低到中 | 高 | AOT/Mono 都失败时的退路 |

---

## 4. 方案一：官方 Godot `.NET`

### 做法

```text
Godot .NET editor
  -> GodotSharp / Godot.NET.Sdk
  -> hostfxr/CoreCLR
  -> native/mobile/desktop export
```

### 优点

- 官方 C# API、Inspector、调试和源生成工具链完整度最高。
- 业务代码迁移成本最低。
- 第三方 Godot C# 生态最容易复用。

### 缺点

- Godot 4 官方 Web C# exporter 当前不作为产品路径。
- Web 需要 .NET WASM runtime、主 WASM 链接和 Godot runtime 的组合，官方产物链没有直接提供。
- 不能解决正式包包含 IL、元数据和反射信息的问题。
- 与”标准 GDScript editor + 官方 Mono browser-wasm AOT”的中台目标不一致。

### 结论

可作为桌面开发参考或临时 Native adapter，不作为目标小游戏运行时。

---

## 5. 方案二：Godot C++ 内嵌 Mono

### 做法

```text
Godot C++ engine
  -> Mono C embedding API
  -> managed assembly loader
  -> C# binding / Variant / Object bridge
  -> C# GameEntry
```

### 优点

- C# 兼容性最高，能最大化复用现有业务。
- 不需要官方 `.NET` editor 作为产品运行时。
- 可在 C++ 层控制 VM 初始化、线程、GC handle、异常和生命周期。
- 适合作为开发后端、迁移兼容后端和对照 oracle。

### 缺点

- 正式包已通过 AOT + IL 剥离保护（见 ADR 0006），IL 和元数据暴露问题已解决。
- Mono WASM 需要静态链接、BCL、JS glue、managed VFS、异常和线程适配。
- Web 首版通常应单线程，线程/SharedArrayBuffer/小游戏容器会带来额外限制。
- Mono 版本、ABI、平台 runtime、许可证和构建链都需要长期维护。
- 代码保护目标无法仅靠 Mono 满足。

### 适合定位

- 开发诊断；
- 迁移阶段；
- C# API 对照实现；
- 早期业务垂直切片；
- AOT 方案的行为 oracle。
- **不建议作为正式安全包主线**（正式包使用官方 Mono browser-wasm AOT）。

---

## 6. 方案三：2dog 类 host/libgodot

### 做法

```text
.NET host
  -> libgodot
  -> Godot game

Web:
.NET browser-wasm host
  + libgodot.a
  + GodotSharp / game assemblies
```

### 优点

- 绕开官方 Godot Web C# exporter 的限制。
- 2dog 已公开展示了 Windows/Web/测试 host 组合。
- Host 可以控制启动、帧循环、暂停、退出和容器 UI。
- Web 产物可由 .NET publish 统一管理。

### 缺点

- Web 空包和 .NET/browser-wasm runtime 体积需要严格核验；用户指出其空包不适合小游戏，这是需要重点复核的风险。
- 仍依赖 GodotSharp 和 .NET runtime，正式包的 IL/metadata 暴露问题仍在。
- 进程/主模块组合比 engine-owned Mono 更复杂。
- 微信/抖音小游戏并不是普通浏览器页面，host、WASM、虚拟 FS、canvas、生命周期需要额外适配。
- 它的生命周期是 `.NET host → Godot`，和你们想要的 `Godot C++ engine → Mono/AOT` 不同。

### 适合定位

- 作为 Web host/static library/发布流程的参考；
- 如果 engine-owned Mono Web 很难，可作为独立备选；
- 不作为代码保护主线。

---

## 7. 方案四：LeanCLR/HybridCLR 类

### 做法

```text
开发：官方 Godot .NET editor + GodotSharp
发布：Godot 模板 + LeanCLR/HybridCLR runtime + IL
```

### 优点

- 兼容性和迁移速度通常优于自研 AOT。
- 可以先解释执行，再对热点方法做混合 AOT。
- 能复用 C# API 表面，适合快速覆盖现有业务。
- 可以作为 AOT 生成结果的行为对照。

### 缺点

- IL 和元数据依然存在，AI/人工逆向门槛低于 AOT C++。
- Web 多线程、动态代码、反射、P/Invoke、BCL/API、泛型等有明确限制。
- 解释执行在小游戏平台的包体、启动和内存需要实测。
- 混合 AOT 只覆盖已编译热点，不能自动等同于全量 native。
- 发布模板、GodotSharp 适配和 runtime 仍需维护。

### 适合定位

- 开发/迁移后端；
- 兼容性 oracle；
- 实验包；
- AOT 安全主线失败时的可交付降级方案。

不建议把它描述成“代码已经变成 C++”。

---

## 8. 方案五：自研 C#→C++ AOT / IL2CPP 类

### 做法

```text
C# source
  -> Roslyn semantic model / IL analysis
  -> custom IR
  -> C++ code generation
  -> FrameworkCppRuntime
  -> Godot 4 C++ binding/module
  -> native/WebAssembly
```

### 当前已验证的最小切片

`aot_cpp` 中已经有一个手写生成 C++ fixture，CMake/MSVC 构建输出：

```text
hello-from-aot-cpp
```

这只证明“手写 generated C++ 可以链接一个很小的 C++ runtime”，不证明 C# 编译器、完整 runtime、Godot binding、Web/小游戏和热更新已经完成。

### 优点

- 正式包可以不包含完整 C# IL。
- 可以针对 Godot 游戏实际使用的 C# 子集做优化。
- native/WebAssembly 都能走同一份生成 C++/runtime ABI。
- 可控制 metadata、符号、反射、包体和平台依赖。
- 适合最终安全包和长期中台能力。

### 缺点

- 本质上是再造一个面向 Godot 的 IL2CPP 类系统。
- 需要维护语言前端、类型系统、泛型、虚方法、异常、委托、async、iterator、GC、序列化、反射子集。
- Godot binding 必须覆盖 Object、Node、Resource、Variant、Signal、Callable、PackedScene、生命周期、线程规则。
- C++/WASM 仍然可逆；删除 IL 不等于不可逆。
- 代码热更新比 IL/解释器路线难很多。
- C++ ABI、WebAssembly ABI、微信/抖音 host、调试和崩溃诊断都要自己建立。
- 如果目标是“完整 C# 兼容”，复杂度接近一个完整 runtime/compiler 产品。

### 正式安全包的正确安全边界

AOT 可以减少：

- 直接提取完整 IL；
- 直接使用 .NET 反射恢复类型；
- 直接替换 DLL；
- 现成 IL 反编译流程。

AOT 不能消除：

- C++/WASM 控制流逆向；
- 字符串、协议、资源路径；
- 序列化和 metadata；
- Godot binding 调用；
- 客户端逻辑的动态观察。

安全设计必须配合：

- 服务端权威结算；
- metadata 最小化；
- 符号和调试信息剥离；
- 代码/资源包签名；
- 热更包签名和版本校验；
- 重要算法服务端化；
- 不在客户端放真正的长期秘密。

### 适合定位

正式产品主线，但必须先通过垂直切片，不能直接承诺完整 C#。

---

## 9. 方案六：GDScript/C++ 重写

### 优点

- Godot 官方 Web/Emscripten 支持最直接。
- 不需要 C# runtime、IL、Mono、LeanCLR 或自研 C# compiler。
- 包体和启动链最容易控制。
- C++ 逻辑和 WebAssembly 性能可控。

### 缺点

- 现有 C# 业务几乎需要重写或大量转换。
- C# 业务框架、协议、UI、状态机和工具链复用率低。
- 开发者生态和现有代码投入损失很大。

### 适合定位

AOT 主线和 Mono/LeanCLR 方案都失败时的退路；也适合新的高性能底层模块。

---

## 10. 我建议的最终架构

### 10.1 编辑器

使用标准 Godot GDScript editor：

- 场景编辑；
- 资源导入；
- Inspector；
- GDScript 工具脚本；
- AOT 脚本资源插件；
- C# 外部 IDE/CLI 编译。

是否在最终游戏模板中关闭 GDScript VM，与编辑器是否保留 GDScript 是两个独立选项：

```text
Editor build: 保留 GDScript，保证编辑器工具和资源工作流
Game template: 可关闭 GDScript module，正式运行不经过 GDScript
```

### 10.2 游戏运行时（正式主线 - 官方 Mono browser-wasm AOT）

正式路径使用微软官方 `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` SDK + AOT 编译 + IL 剥离：

```
Godot C++ engine
    + Microsoft.NETCore.App.Runtime.Mono.browser-wasm（官方 Mono runtime）
    + AOT 编译的 C# 代码（.dll.o 本机代码）
    + IL 剥离（代码保护关键）
    + godotcsx_web_static module（自有胶水）
    + WebAssembly/native
```

**关键理解**：
- **Mono runtime 是必要的**，它提供 GC、异常处理、async 调度器等基础服务
- **微软官方 SDK 不是"旧 Mono"**，是 .NET 10/11 的现代 runtime
- **代码保护靠 AOT + IL 剥离**，不是靠"没有 Mono"
- **我们维护的是链接胶水和绑定生成，不是编译器**

### 10.3 分层（官方 Mono browser-wasm AOT 方案）

```text
Framework.Contracts
    协议、资源、网络、平台能力

Framework.Runtime
    IOC、生命周期、内容包依赖、平台无关业务基础设施

GodotCSX binding generator（stage1 主要工作）
    从 extension_api.json 生成 C↔C# ptrcall shim 表（声明式薄胶水）

GodotCSX managed API layer（stage1 主要工作）
    C# 侧薄包装（不是完整 GodotSharp）

GodotCSX web module（stage0 完成）
    godotcsx_web_static C++ module（链接胶水）

Platform Adapters
    Windows、Android、iOS、WebAssembly、WeChat、Douyin
```

### 10.4 编译链（官方 Mono browser-wasm AOT）

```text
C# source
  -> Roslyn parser + semantic model（微软 dotnet CLI）
  -> dotnet publish --runtime browser-wasm
      RunAOTCompilation=true        ← 编译成 .dll.o 本机代码
      WasmStripILAfterAOT=true      ← IL 剥离（代码保护关键）
      PublishTrimmed=true           ← 裁剪未用 BCL
  -> 每个程序集 → Mono LLVM AOT → .dll.o
  -> 静态链接进 godot.wasm
  -> Brotli 压缩 → 微信/抖音小游戏分包
```

注意：**.NET browser-wasm 的 AOT 是微软维护的**，不是自研编译器。我们只维护链接胶水和绑定生成层。

### 10.5 首期支持子集

首期只承诺：

- class/struct、字段、属性、静态/实例方法；
- 基本数值、string、数组；
- if/for/while；
- 异常、try/finally；
- 简单继承、虚方法；
- `Node`/`Node2D`/`Control`/`Resource`；
- `[Export]`；
- `_Ready`、`_Process`、输入、Signal；
- `PackedScene`/Resource 基础加载；
- 显式 metadata 和类型注册。

第二阶段再加入：

- 委托/lambda；
- 泛型实例化；
- List/Dictionary；
- iterator；
- async/await 状态机；
- 序列化；
- 受控反射。

明确阻止或要求声明：

- dynamic；
- Reflection.Emit；
- 任意 P/Invoke；
- 任意 native library；
- 任意 assembly 动态加载；
- 未声明的反射字符串；
- Thread/ThreadPool/Task.Run 的 Web 使用。

---

## 11. Metadata 与代码保护设计

### 11.1 不现实的承诺

以下说法都不应通过评审：

- “转成 C++ 后无法逆向”；
- “没有 IL 就完全安全”；
- “AI 无法理解 WASM”；
- “字符串和 metadata 可以全部删除”；
- “加密后客户端无法拿到密钥”。

### 11.2 合理目标

- 让常规 ILSpy/反编译流程失效；
- 减少完整 C# 类型和方法名泄露；
- 让核心逻辑恢复成本高于直接 IL 反编译；
- 让经济、战斗结算、进度和权威数据由服务端控制；
- 对代码包、资源包和热更新包做签名验证。

### 11.3 Metadata 分级

| 元数据 | 首期策略 |
|---|---|
| 类型 ID | 保留，使用数字 ID |
| 方法 ID | 保留，使用数字 ID |
| 方法名 | 发布包默认删除 |
| 源路径 | 发布包删除 |
| Export 属性 | 生成紧凑表 |
| Signal | 生成 ID/签名表 |
| 序列化字段 | 保留稳定 ID，不保留完整源码名 |
| 反射 | 默认关闭或显式保留根 |
| 调试符号 | 独立保存，不进正式包 |
| 字符串 | 能去重/拆分则处理，不能承诺全部隐藏 |

---

## 12. 热更新策略

### 第一阶段：只做数据热更新

支持：

- 配置表；
- 关卡；
- 贴图；
- 音频；
- 场景参数；
- 活动数据。

### 第二阶段：签名 AOT 代码包

可以研究：

```text
base runtime/native/WASM
        +
签名 generated-code side module
        +
签名 metadata
```

但 Web/小游戏的 WASM side module、导出符号、内存共享和平台 loader 都需要单独验收。

### 不承诺

在第一版中不承诺：

- 直接替换 C# DLL；
- 运行时替换任意方法；
- 进程内完整 AssemblyLoadContext 卸载；
- 让未编译代码在正式 AOT 包中即时执行。

---

## 13. Web、微信、抖音

### Web

```text
Godot Web Emscripten 主 WASM
  ├─ FrameworkCppRuntime
  ├─ generated C++
  ├─ GodotAotModule
  └─ C++/JS bridge
```

首期固定：

```text
threads = false
proxy_to_pthread = false
dlink = false
```

### 微信

```text
Godot WASM
  -> C++ platform interface
  -> JS bridge
  -> WXWebAssembly / wx.* / GameGlobal
```

### 抖音

```text
Godot WASM
  -> C++ platform interface
  -> JS bridge
  -> tt.* / GameGlobal / Douyin WASM API
```

业务层不直接引用 `wx.*` 或 `tt.*`。微信和抖音只共享协议，不共享实现。

---

## 14. 迁移当前旧工程的策略

当前旧工程不能直接进入 AOT 编译：

- 代码规模约 1,354 个 C#；
- 使用大量 Godot 3 API；
- 有反射、动态创建、异步、第三方程序集、protobuf、Spine、VAT；
- 部分代码是还原/反编译产物；
- 当前 assembly/source 权利链未完全确认。

建议顺序：

1. 先编译 Framework.Contracts/Runtime 的纯逻辑子集；
2. 建立 C# → AOT IR 的语义覆盖报告；
3. 迁移一条启动链；
4. 迁移一个 Node2D UI/输入/Signal 垂直切片；
5. 迁移一个 Resource/PackedScene；
6. 接入一段战斗纯逻辑；
7. 再处理 Spine/VAT；
8. 最后处理 PCK/CDN/微信/抖音热更和平台能力。

不应先把 934 个场景和所有旧业务脚本批量转换。

---

## 15. 验收矩阵

首个正式 PoC 必须用同一份 C# 源码验证：

```text
Player : Node2D
[Export] speed
_Ready
_Process
Input
Signal
PackedScene
Resource
异常
async 状态机
```

至少输出以下结果：

| 维度 | 需要测量 |
|---|---|
| 编译 | dotnet publish browser-wasm + AOT 是否可重复 |
| 语义 | 数值、继承、虚方法、异常、Signal、Resource |
| Godot | Node 生命周期、Scene、Variant、Input、PackedScene |
| 性能 | 启动、帧时间 P50/P95/P99、每帧分配 |
| 内存 | native heap、runtime heap、metadata、句柄、资源 |
| Web | 浏览器、WASM、内存增长、刷新缓存 |
| 微信 | 真机/开发工具、WASM、文件、网络、音频、生命周期 |
| 抖音 | 真机/模拟器、WASM、文件、网络、生命周期 |
| 更新 | 数据热更、签名包、版本拒绝、回滚 |
| 安全 | IL 是否存在、metadata 规模、符号、字符串和逆向成本 |
| 兼容 | 不支持语法是否在编译期明确拒绝 |

用户提供的 23 个 Chrome 测试、三端一致性和包体指标可作为外部基线，但必须拿到可复现的测试代码、commit、构建命令和产物清单后，才能写入正式验收结论。

---

## 16. 建议决策（已更新 - ADR 0006）

### 正式主线

```text
Godot 4.x 标准 GDScript editor
  + 外部 C# 编译器（dotnet CLI）
  + Microsoft.NETCore.App.Runtime.Mono.browser-wasm（官方 Mono runtime）
  + dotnet publish browser-wasm + AOT（RunAOTCompilation=true）
  + WasmStripILAfterAOT=true（IL 剥离，代码保护关键）
  + godotcsx_web_static module（自有链接胶水）
  + GodotCSX binding generator（从 extension_api.json 生成 ptrcall shim）
  + WebAssembly/native
  + WeChat/Douyin adapters
```

### 辅助路线（3.x 目录仅作技术参考和性能对比）

```text
Mono interpreter 变体：开发诊断、行为 oracle、迁移过渡
3.x 中台：技术参考、性能对比基线
2dog：libgodot/host/Web packaging 参考，或未来 host-style 备选
```

### 已归档，不再投入

- 自研 C#→C++ codegen（`aot_cpp`）：团队规模不支持，微软 AOT 已覆盖相同场景

### 不建议

- 直接依赖官方 Godot `.NET` Web exporter；
- 自研类 IL2CPP 编译器；
- 在未完成 stage0 平台验收前批量迁移旧框架代码；
- 把 metadata/混淆描述成绝对安全；
- 第一版就承诺任意代码热更新；
- 把用户提供的截图指标当成当前仓库已复现结果。

### 已回答的审核问题

1. **这个 AOT 方案是否在重复实现 IL2CPP？** → 否。我们用微软官方 `dotnet publish browser-wasm + AOT`，不自己实现编译器。
2. **有没有 Mono 是重点吗？** → 否。.NET browser-wasm 平台必须依赖 Mono runtime，这是微软官方方案，不是旧 Godot 3.x 的 patch Mono。代码保护靠 AOT + IL 剥离实现。
3. 是否应该保留 LeanCLR/Mono 作为开发和兼容后端？
4. 代码保护目标是否应改成“提高直接恢复成本”，而不是“防止逆向”？
5. 热更新是否应先只支持数据，代码热更后置？ → **是，第一阶段只做数据热更**（已决策）
6. Godot 运行时应采用 engine-owned Mono/AOT，还是 2dog-style `libgodot + host`？ → **engine-owned Mono AOT**（官方 SDK，当前决策）
7. 微信/抖音是否允许单线程首发，还是必须第一版支持 worker/thread？ → 单线程首发（stage0 已验证）
8. C# editor integration 的最低要求是什么？外部 IDE + CLI 是否够用？ → 外部 IDE + `dotnet build` CLI 够用
9. 旧工程中哪些逻辑应该服务端化而不是 AOT 客户端化？ → 经济结算、战斗权威、进度验证
10. 用户提供的 23 测试和包体指标，能否提供可复现实验仓库/commit/产物？ → 未完成，作为外部参考基线

---

## 17. 当前工作区证据（主要参考 GodotCSX）

**GodotCSX 仓库（主文档归属，优先）**：
- stage0 六轮完整数据：`.generated-checks/work-orders/stage0-round6/`
- 构建脚本：`stage0/web/build-stage0.ps1`
- Chrome 验证：6 种构建变体全部通过 10 个 marker
- WeChat strict 检查：全部通过（无 EH section）
- 微信小游戏三种包（interpreter/aot/aot-strip）：本地验证通过，待真机验收

**3.x 旧工作区（仅作技术参考和性能对比基线）**：
- Godot 3.6.2 Mono 源码：`build/godot`（Mono WASM 机制参考）
- 自有 Mono embedding smoke：`build/godot47-source/modules/mono_embed`（已归档）
- 2dog 架构参考：ADR 0005

本文是当前唯一主方案草案，尚未获得用户批准。本文不声称自研 AOT 方案已完成，只提供可被多模型审核的架构决策材料。`aot_cpp` 目前仅是 C++ runtime smoke；没有 Roslyn frontend、C#→C++ codegen、Godot AOT binding、Web/小游戏 AOT 产物或完整代码热更新实现。
