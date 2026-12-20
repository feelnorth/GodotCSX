# ADR 0005：2dog 架构参考与本项目路线区别

- 状态：已核对，仅作为 host/libgodot/Web packaging 参考；不构成当前主线决策
- 日期：2026-12-16

## 2dog 实际做法

2dog 的公开文档和源码 README 描述的是一条“Godot as a library”路线：

```text
Godot project + C# scripts
        │
        ├─ game C# assembly / GodotSharp bindings
        ├─ custom Godot fork
        │    └─ libgodot
        └─ host project
             ├─ desktop .NET host → libgodot shared library
             └─ web .NET host → libgodot.a + browser-wasm .NET runtime
```

桌面 host 由 .NET 应用先启动，调用 `Start()`，之后由 host 负责 `Update()` 帧循环和退出。Web host 使用 `browser-wasm`，把 Godot 的 `libgodot.a` 在 publish 阶段链接进 `dotnet.native.wasm`，浏览器运行的是 .NET WASM + Godot，而不是 Godot 自己的标准 Web exporter。

2dog 的公开文档明确写到：

- C# 项目仍使用 GodotSharp；
- GDScript 和 GDExtension 可以与 C# 并存；
- Godot fork 允许 .NET host 启动 Godot；
- Web 项目目标是 `browser-wasm`，通过 `dotnet publish` 生成静态站点；
- 自定义 Godot fork 的 Web build 产物是 `libgodot.a`，由 .NET browser-wasm host 消费；
- 2dog fork 分支为 `2dog-4.8`，其 CI/build 脚本按平台构建 editor、C# glue、libgodot 和 Web static library。

参考：

- <https://2dog.dev/concepts.html>
- <https://2dog.dev/hosts/web.html>
- <https://2dog.dev/configuration/web.html>
- <https://2dog.dev/godot-forks.html>
- <https://github.com/outfox/2dog>
- <https://github.com/outfox/godot/tree/2dog-4.8>

## 与本项目中台路线的关系

本项目目标是：

```text
标准 Godot GDScript editor/engine
        │
        ├─ 保留编辑器/场景/资源工具
        ├─ 运行时自有 C++ MonoHost
        ├─ 自有 C# binding / Variant / Object bridge
        ├─ 自有 managed assembly/VFS loader
        └─ Web Mono WASM + 微信/抖音 JS host adapter
```

区别如下：

| 项目 | 2dog | 本项目中台目标 |
|---|---|---|
| 引擎形态 | 自定义 Godot fork，导出为 `libgodot` | 标准 Godot editor/engine 基线，加自有 Mono module/embedding |
| .NET 关系 | C# 仍使用 GodotSharp/source generators | 不以官方 Godot .NET editor/SDK 作为主方案 |
| 主进程控制 | .NET host 先启动 Godot，host 驱动帧循环 | Godot engine 主进程内嵌 Mono，engine 驱动 C# 生命周期 |
| GDScript | 文档显示可与 C# 并存 | 可保留编辑器能力；是否去掉运行时 GDScript VM 由中台产品目标决定，不应过早破坏 editor |
| Web | `libgodot.a` 链入 `dotnet.native.wasm` | Mono WASM 静态嵌入 Godot Web 主模块，或者评估 host-style libgodot 方案后择优 |
| 开发者工作流 | 官方 Godot .NET editor + host projects | 标准 GDScript editor + 中台自有 C# compiler/binding/runtime package |
| 平台桥接 | Web host/JS shell 由 .NET host 提供 | 微信/抖音由独立 JS/WASM adapter 提供同一平台协议 |

## 关键判断

2dog 证明了：**官方 Godot 4 C# Web exporter 不支持，不等于 Godot 4 C# Web 产品绝对做不到。** 只要改变进程/运行时组合，把 Godot 构建为 library，并把兼容的 .NET/browser-wasm runtime 纳入同一发布链，就可以实现 C# Web。

但 2dog 本身不是“标准 Godot GDScript editor 里嵌入 Mono”的直接实现证据。它使用的是 GodotSharp + .NET host + custom libgodot fork；本项目应吸收它的：

- custom Godot fork 管理；
- `libgodot`/static library 产物；
- browser-wasm publish；
- C# binding/glue 生成；
- per-platform native variant；
- host/engine 生命周期；
- Web PCK、BCL、程序集和压缩/预加载打包；

再结合中台要求实现自己的 `MonoHost`、binding 和小游戏宿主。

## 当前实现调整

- `framework4/Framework.Contracts` 和 `Framework.Runtime` 保留为平台无关公共层；
- `framework4/Framework.Native.Godot4` 标注为临时 Native API 验证 adapter，不再代表最终中台绑定；
- `framework4/Web.Shell` 标准 Godot Web export 只作为 GDScript/Emscripten 基线；
- `build/godot47-source/modules/mono_embed` 是独立自有 Mono embedding 起点，不引用官方 GodotSharp/hostfxr；
- 未来若采用 2dog-style host，则增加 `Framework.Host`/`libgodot` 构建链；若采用 engine-owned Mono，则继续扩展 `mono_embed`。

## AOT/IL2CPP 备选

2dog 还说明浏览器侧可以使用 .NET Mono AOT（其 Web 配置提供 `RunAOTCompilation`），但这属于浏览器 .NET runtime 的 AOT，不等于 Unity IL2CPP，也不自动适用于本项目的自有 MonoHost。IL→C++/AOT 仍作为独立备选研究，不影响 Mono embedding 主线。
