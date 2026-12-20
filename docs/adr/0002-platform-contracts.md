# ADR 0002：平台无关契约层

- 状态：已实施第一版
- 日期：2026-12-16
- 目录：`framework4/Framework.Contracts`

## 决策

先迁移不依赖 Godot、Mono、微信或抖音 API 的能力契约，暂不复制 Godot 3 反编译业务实现。平台适配器分别实现这些契约：

- Native Godot 4 C#：Godot 4 节点、`FileAccess`/`DirAccess`、HTTP、WebSocket 和主线程调度；
- Godot 4 标准 Web：GDScript/C++/JS 壳，资源与小游戏宿主由 JS/WASM loader 处理；
- 微信：`GameGlobal`、`WXWebAssembly`、文件、网络、音频、生命周期和 SDK；
- 抖音：`tt.*` 对应能力，不把微信 API 当成抖音实现；
- Mock/Editor：桌面开发和契约回归。

## 已实现

- `BootPipeline`：可取消、可观察、统一失败状态的启动阶段；
- `IHostBridge`：版本号、平台、能力握手、同步/异步调用和事件；
- `ContentManifest`、`IContentStore`、`IPackMounter`、`IContentService`：资源包描述、校验工件和挂载结果；
- `IHttpTransport`、`IWebSocketTransport`：不暴露 Godot 或平台网络类型；
- 目标框架为 `netstandard2.0`，便于未来由不同执行层共享；
- 构建验证：`dotnet build framework4/Framework.Contracts/Framework.Contracts.csproj`，0 警告、0 错误。
- `Framework.Runtime`：显式单例模块容器、初始化/失败重试/逆序释放、内容包依赖解析；
- `Framework.Native.Godot4`：Godot 4.6.2 的 HTTPRequest、WebSocketPeer、FileAccess 和 PCK mount adapter；
- `Framework.Web.Host/bridge.js`：浏览器/小游戏侧 bridge 超时、取消、响应回调和微信/抖音 provider seam。

## 约束

这不是 Godot 4 C# Web runtime，也没有声称 Godot 4 Web 已支持 C#。运行时路线仍需通过 [ADR 0001](0001-godot4-csharp-web-runtime.md) 的 Mono WASM P0，或者采用 Godot 4 标准 Web + 非 C# 执行层。
