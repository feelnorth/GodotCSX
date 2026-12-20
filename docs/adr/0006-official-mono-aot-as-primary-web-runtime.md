# ADR 0006：官方 Mono browser-wasm AOT 作为正式 Web 运行时；自研 C#→C++ 归档

- 状态：**已决策**
- 日期：2026-12-19
- 决策者：项目负责人 + 技术审查

---

## 背景

`docs/architecture-review.md`（2026-12-16）把"自研 C# → Roslyn → C++ codegen → FrameworkCppRuntime"列为正式主线（方案五），把 Mono embedding 列为辅助路线。这份 ADR 修正该决策。

触发修正的核心认识：

1. **代码保护的核心是"不能直接反编译"，不是"没有 Mono"**。
   - IL 反编译（ILSpy）→ AOT + IL 剥离可拦住
   - WASM 逆向 → 任何客户端方案都拦不住
   - Mono runtime 本身不是安全风险，关键看代码是否以 IL 形式暴露

2. **.NET browser-wasm 的 Mono runtime 是微软维护的**，不是 Godot 3.x 的旧 patch Mono：
   - `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 是微软官方 NuGet 包
   - .NET 10/11 提供现代 C# 语法支持
   - 包含 LLVM AOT 编译器（`RunAOTCompilation=true`）

3. **自研编译器（类 IL2CPP）的团队成本过高**：
   - 需要覆盖泛型、异常、async、委托、GC、反射子集
   - 这是完整 compiler/runtime 工程，不是简单工具
   - 官方 Mono browser-wasm AOT 已覆盖相同场景

4. **Mono 并未停止维护**：
   - Unity 用的 Mono 是旧版本（6.x），微软已发布 11.x
   - .NET 的 Mono runtime 是官方维护的项目
   - 我们用的是微软官方 SDK，不是 Godot 3.x 的 patch

---

## 决策

### 正式 Web 运行时

```
C# 源码（游戏/框架业务）
  → Roslyn 编译（Microsoft dotnet CLI）
  → dotnet publish --runtime browser-wasm
      RunAOTCompilation=true              ← 编译成 .dll.o 本机代码
      WasmStripILAfterAOT=true            ← 游戏程序集不保留 IL（代码保护关键）
      PublishTrimmed=true                 ← 裁剪未用 BCL 代码
  → 每个程序集 → Mono LLVM AOT → .dll.o
  → 静态链接进 godot.wasm
      Godot 4.x C++ engine
      + godotcsx_web_static module（自有胶水）
      + Microsoft.NETCore.App.Runtime.Mono.browser-wasm（官方 Mono runtime）
      + AOT .dll.o objects
  → Brotli 压缩 → 微信/抖音小游戏分包
```

**关键理解**：
- **Mono runtime 是必要的**，它提供 GC、异常处理、async 调度器等基础服务
- **微软官方 SDK 不是"旧 Mono"**，是 .NET 10/11 的现代 runtime
- **代码保护靠 AOT + IL 剥离**，不是靠"没有 Mono"
- **我们维护的是链接胶水和绑定生成，不是编译器**

### 代码保护水位

正式包（aot-strip 变体）：
- 游戏程序集 IL 已剥离，ILSpy 直接反编译流程失效；
- BCL 经过 `PublishTrimmed`，大量未引用类型不打包；
- 叠加包签名 + 服务端权威结算，达到 `architecture-review.md` 第 11.2 节定义的合理目标。

无法消除：WASM 控制流逆向、字符串/协议/资源路径暴露。这是所有客户端方案共同的边界，不是 Mono AOT 特有问题。

### Mono embedding（MonoEmbed）的定位修正

| 定位 | 说明 |
|-----|------|
| 行为 oracle | 对照验证 AOT 变体的语义正确性 |
| 开发诊断后端 | 本地 Native 开发时用 interpreter 变体，调试方便 |
| 迁移过渡 | 旧框架业务迁移期可临时用 interpreter 执行 |
| **不是正式安全包主线** | IL 未剥离，代码保护水位低，不用于发布包 |

Mono embedding 继续维护，但不作为正式小游戏发布包的运行时。**Mono runtime 本身不是安全风险，关键看游戏代码是否以 IL 形式暴露**。

### 自研 C#→C++ codegen（aot_cpp）归档

旧工作区 `D:\wechatgame\aot_cpp` 目录作为研究归档保留（参考性质，与 3.x 目录同等定位），不再投入工程资源。原因：

- 自研编译器是重新实现 IL2CPP 类系统，需要完整 compiler/runtime 团队；
- 微软官方 Mono browser-wasm AOT 已覆盖相同场景（编译成本机代码 + IL 剥离）；
- 代码保护收益与 aot-strip 同级，不值得为此承担 compiler 维护负担。

**关于"Unity IL2CPP vs Mono"的常见误解**：
- Unity 用 IL2CPP 是因为**代码保护**和**平台优化**，不是因为 Mono 已死
- Mono 仍是 .NET 官方维护的运行时（.NET 11 已发布）
- 我们用的是微软官方 SDK，不是 Unity 的旧 Mono

---

## 我们实际需要维护的三层

### 层 1：链接胶水（已完成 stage0 PoC）

`stage0/web/godotcsx_web_static/` 中的 C++ module：
- 把 Mono WASM runtime 归档 + AOT 对象链进 Godot Web 模板；
- 提供 `MonoWasmHost` 节点：启动 Mono、从 PCK 加载程序集、驱动帧循环；
- 微信/抖音 JS 宿主适配器（`stage0/minigame/`）。

**维护量**：Godot 大版本升级时调整 GDExtension 接口，Emscripten 升级时调整 SCons 参数。

### 层 2：绑定生成器（stage1 主要工作）

从 `extension_api.json` 生成 C↔C# 的 ptrcall shim 表。性质是**声明式薄胶水生成**，输入是 Godot API JSON，输出是查表调用，不是语义编译。覆盖范围按 `architecture-review.md` 第 10.5 节首期子集：

- `Node`/`Node2D`/`Control`/`Resource`；
- `[Export]`/`[Signal]`；
- `_Ready`/`_Process`/输入/`PackedScene`。

现有 `stage0/tools/generate-godot-api-table.cjs` 是起点，stage1 在此扩展。

**维护量**：Godot 大版本升级时重新跑生成器，不需要手写。

### 层 3：装载层（stage1 后期）

- PCK/VFS 程序集加载（已有最小实现）；
- 热更数据包（第一阶段：配置/场景/资源，不做代码热更）；
- 包签名校验（发布包完整性）。

---

## 与上一份 ADR 的关系

| ADR | 状态 | 说明 |
|-----|------|------|
| 0001 历史研究记录 | 已取代 | 本 ADR 是最新决策 |
| 0004 Mono embedding P0 矩阵 | **保留，降级为辅助路线** | MonoEmbed 继续，定位改为 oracle/诊断 |
| 0005 2dog 参考 | 保留 | libgodot/host 方向仍作备选参考 |
| architecture-review.md 方案五（自研 AOT） | **归档，不再投入** | 本 ADR 明确放弃 |

---

## 阶段路线图（修正后）

### 阶段 0（当前，收尾）

- R7-001：模块裁减（GDScript/WebRTC）构建验证，Codex 执行中；
- 微信开发者工具 + 真机（iOS 高性能开/关、Android）——需要有效 AppID；
- 确认 aot vs aot-strip 性能数据（第六轮 aot-strip p50 异常偏高需复现）；
- 正式包配置暂定为 **net10 + aot**（不 strip），IL 剥离效果待 R7 后重新评估。

### 阶段 1（绑定生成层）

目标：一个 C# `Node2D` 子类，用 `[Export]`、`_Ready`、`_Process`、Signal，经官方 `dotnet publish browser-wasm` + AOT，在微信真机上跑通。

1. 扩展 `generate-godot-api-table.cjs`，覆盖 Node/Node2D/Control/Resource/Signal/Export 绑定子集；
2. 建立 C# 侧薄 API 层（不是完整 GodotSharp，只是阶段 1 子集的强类型包装）；
3. 编辑器工作流：标准 GDScript editor + 外部 `dotnet build` CLI；
4. 验收矩阵按 `architecture-review.md` 第 15 节。

### 阶段 2（正式包工程化）

- 包体目标：Godot 分包 Brotli ≤ 5 MB（模块裁减路线继续，ENet/Navigation/Theora/Vorbis 逐个测量）；
- 发布链固定为 net10 + aot，产出带哈希清单的可重复构建；
- 抖音适配（微信真机通过后启动）；
- 热更：第一阶段只做数据热更，代码热更后置。

---

## 不做的事（明确边界）

- 不自己实现 C# 语义编译器；
- 不自己实现 GC、泛型实例化、async 状态机、反射子集（全部交给 Mono runtime）；
- 不实现官方 GodotSharp，只实现阶段 1 子集的薄包装；
- 不在阶段 1 承诺任意 C# 热更新；
- 不把 Mono embedding 当正式安全发布包（IL 未剥离）。
