#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Godot;
using GodotCSX.Runtime;

namespace GodotCSX.WebTemplateHost;

/// <summary>
/// Project-independent WebAssembly template host root.
/// Ensures GodotCSX.Runtime (944 engine classes + NativeHostEntry + HotUpdate) and standard .NET 10 BCL
/// assemblies are included in the reusable template so business &lt;Game&gt;.dll assemblies can be loaded
/// dynamically via Assembly.Load(byte[]) with zero WASM relinking.
/// </summary>
public static class Program
{
    [DynamicDependency(DynamicallyAccessedMemberTypes.All, typeof(NativeHostEntry))]
    [DynamicDependency(DynamicallyAccessedMemberTypes.All, typeof(GodotBridge))]
    [DynamicDependency(DynamicallyAccessedMemberTypes.All, typeof(HotUpdate))]
    [DynamicDependency(DynamicallyAccessedMemberTypes.All, typeof(GodotSynchronizationContext))]
    public static void Main()
    {
        // Touch core BCL assemblies so the template carries unrestricted modern C# support.
        _ = typeof(Enumerable).Assembly;
        _ = typeof(JsonSerializer).Assembly;
        _ = typeof(Regex).Assembly;
        _ = typeof(Task).Assembly;
        _ = typeof(List<int>).Assembly;
        _ = typeof(MemoryStream).Assembly;
        _ = typeof(Assembly).Assembly;
        _ = typeof(CharacterBody3D).Assembly;
    }
}
