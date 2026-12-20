# ADR 0003：Godot 4 C# Web P0 门禁状态（历史研究）

- 状态：历史研究记录；Mono 不再是当前正式发行主线，当前方案见 `docs/architecture-review.md`
- 日期：2026-12-16

## 已确认

### 本机资源

- Godot 4.6.2 标准编辑器：`D:\soft\Godot_v4.6.2`；
- Godot 4.6.2 标准 Web 模板：`C:\Users\Administrator\AppData\Roaming\Godot\export_templates\4.6.2.stable\web_*.zip`；
- Godot 4.6.2 `.mono` 模板目录只有 Windows、Android/iOS/native 条目，没有 Web 条目；
- Godot 4.6.2 源码独立检出：`build/godot4-source`，commit `001aa128b1cd80dc4e47e823c360bccf45ed6bad`；
- Mono Web P0 专用源码分支：`p0/godot4-mono-wasm-web`；当前尚未修改引擎源码；
- Godot 3.6.2 Mono 参考树：`build/godot`，保持只读参考；
- `emcc`、`emcmake` 当前不在 PATH；SCons 可通过 `python -m SCons` 调用；
- Mono WASM 构建脚本：`build/godot-mono-builds`。

### 源码差异

- Godot 3.6.2 Mono Web 有 `mono_wasm_load_runtime("managed", ...)`、WASM icall trampoline、静态 Mono 链接和 `library_mono.js`/`binding_support.js`/`dotnet_support.js` glue；
- Godot 4.6.2 `modules/mono` 使用 hostfxr/CoreCLR/桌面或移动 runtime，Web 平台的 `supported` 没有 `mono`，Mono 配置没有 Web 初始化路径；
- Godot 4.6.2 `platform/web` 是标准 Emscripten 主模块，包含 `godot.js`、`.wasm`、JS engine shell 和 WebGL2 逻辑，但不加载 C# runtime；
- `godot-mono-builds` 当前 README 固定 Mono 6.12.0.206、Emscripten 1.39.9，并注明 Windows 直接构建不受支持；这对应 Godot 3 时代工具链，不能直接用于 Godot 4.6 的 Emscripten 4.0+。

## 结论

Godot 4 C# Web 当前没有可直接使用的本机模板，也没有已验证的 Mono WASM 构建链。P0 尚未通过。以下工作在 P0 通过前不开始：

- 批量转换 934 个场景；
- 迁移当前 1,354 个 C# 文件；
- 把现有 Godot 3 程序集放入 Godot 4 Web；
- 把 `WXBridge` 的 Godot 3 实现直接改名为 Godot 4 实现。

## 继续路线

### 路线 A：Godot 4 Mono WASM 研究

需要 Linux/WSL 构建环境、Emscripten 4.x 兼容的 Mono/WASM runtime 或新的 runtime 方案、wasm BCL、Godot 4 C# glue、托管程序集装载和小游戏 JS shell。放行顺序：

1. 标准 Godot 4 Web GDScript 空壳；
2. Mono runtime 独立启动；
3. 一个纯 C# 程序集加载；
4. 一个 C# Node 的注册/回调；
5. 浏览器 bridge；
6. 微信 adapter；
7. 抖音 adapter。

### 路线 B：标准 Web + JS/WASM 执行层

Godot 4 Web 使用 GDScript/C++，小游戏宿主使用 JS/WASM loader；平台无关协议和 DTO 复用 `framework4/Framework.Contracts`，微信和抖音分别实现 provider。Native C# 只用于桌面/移动等支持 .NET 的目标。这条路线不满足“浏览器执行同一套 C# 业务逻辑”，但能够先交付 Godot 4 Web 宿主和平台层。

## 当前已交付的安全切片

- `framework4/Framework.Contracts`：`netstandard2.0`、0 警告/0 错误；
- `framework4/Framework.Runtime`：`netstandard2.0`，显式模块生命周期与内容包依赖服务，0 警告/0 错误；
- `framework4/Framework.Native.Godot4`：Godot.NET.Sdk 4.6.2、`net8.0`，0 警告/0 错误；
- `framework4/Framework.Web.Host`：版本化 JS bridge、超时、callback 清理、微信/抖音 provider seam；
- 以上实现不把 C# 假装接入 Godot 4 Web，也不复制反编译业务代码。

### 标准 Web 基线已通过

`framework4/Web.Shell` 已用本机 Godot 4.6.2 标准 Web 模板成功导出：

- `framework4/Web.Shell/build/framework4-web-shell.html`；
- `framework4/Web.Shell/build/framework4-web-shell.js`；
- `framework4/Web.Shell/build/framework4-web-shell.wasm`；
- `framework4/Web.Shell/build/framework4-web-shell.pck`。

这只证明 Godot 4 GDScript/标准 Web 主模块、自定义 HTML shell 和 host bridge 注入可构建。它不改变 C# Web P0 状态，也没有把 Mono runtime、托管程序集或微信/抖音真机 loader 接入产物。

`web_shell.generated.html` 由 `tools/prepare_framework4_web_shell.py` 将版本化 host bridge 内联后生成；浏览器使用 fallback provider，微信需要 `GameGlobal.godotSdk`，抖音需要显式 `tt` adapter。

## 已知边界

- `Framework.Native.Godot4` 的 HTTP/WebSocket/FileAccess/PCK 调用要求运行在 Godot 主线程；它是 Native adapter，不是 Web provider；
- WebSocket 当前以单个 Node 的 `_Process` 驱动 `Poll`，调用方必须通过该 Node 所在线程调度；
- PCK 的动态卸载和 `replace_files=true` 造成的全局路径覆盖仍由后续资源生命周期设计处理；
- `Framework.Web.Host` 的抖音 provider 只接受显式 `tt` adapter，不会自动把微信 `godotSdk` 当作抖音实现；
- 3.x manifest 中 `hashedPCK` 的 hash 语义必须在导入时显式配置 `hashAlgorithm`；新服务不根据长度猜测内容摘要。
