using System;
using System.IO;
using System.Reflection;

namespace GodotCSX.Stage0.HotReload;

public static class HotReloadEntry
{
    public static void Run(nint assemblyPointer, int assemblySize)
    {
        byte[] assemblyBytes = new byte[assemblySize];
        MarshalCopy(assemblyPointer, assemblyBytes);
        Assembly assembly = Assembly.Load(assemblyBytes);
        Type entryType = assembly.GetType("GodotCSX.Stage0.HotReload.Patch", throwOnError: true)!;
        MethodInfo run = entryType.GetMethod("Run", BindingFlags.Public | BindingFlags.Static)!;
        object? result = run.Invoke(null, null);
        if (result is not int value || value != 42)
            throw new InvalidOperationException("The in-memory hot-reload assembly returned an unexpected value.");
        Console.WriteLine($"GODOTCSX_CHECK_HOT_RELOAD=PASS result={value}");
    }

    private static unsafe void MarshalCopy(nint source, byte[] destination)
    {
        fixed (byte* target = destination)
            Buffer.MemoryCopy((void*)source, target, destination.Length, destination.Length);
    }
}
