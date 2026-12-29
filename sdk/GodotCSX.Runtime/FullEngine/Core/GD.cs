#nullable enable
using System;
using System.Text;

namespace Godot;

public static class GD
{
    private static readonly Random Rng = new();

    public static void Print(params object?[] what)
    {
        GodotBridge.Print(JoinArgs(what), isError: false);
    }

    public static void PrintErr(params object?[] what)
    {
        GodotBridge.Print(JoinArgs(what), isError: true);
    }

    public static void PushWarning(params object?[] what)
    {
        GodotBridge.Print("[WARN] " + JoinArgs(what), isError: false);
    }

    public static void PushError(params object?[] what)
    {
        GodotBridge.Print("[ERROR] " + JoinArgs(what), isError: true);
    }

    public static float Randf() => (float)Rng.NextDouble();

    public static uint Randi() => unchecked((uint)Rng.NextInt64(0, (long)uint.MaxValue + 1));

    public static int RandiRange(int from, int to)
    {
        if (to < from) (from, to) = (to, from);
        return from == to ? from : Rng.Next(from, to + 1);
    }

    public static double RandRange(double from, double to) => from + (to - from) * Rng.NextDouble();

    public static double Randfn(double mean = 0.0, double deviation = 1.0)
    {
        double u1 = 1.0 - Rng.NextDouble();
        double u2 = 1.0 - Rng.NextDouble();
        double z = Math.Sqrt(-2.0 * Math.Log(u1)) * Math.Sin(2.0 * Math.PI * u2);
        return mean + deviation * z;
    }

    public static T? Load<T>(string path) where T : Resource
    {
        Resource? res = ResourceLoader.Singleton.Load(path);
        return res as T;
    }

    private static string JoinArgs(object?[] what)
    {
        if (what == null || what.Length == 0) return string.Empty;
        if (what.Length == 1) return what[0]?.ToString() ?? "null";
        StringBuilder sb = new();
        for (int i = 0; i < what.Length; i++)
        {
            sb.Append(what[i]?.ToString() ?? "null");
        }
        return sb.ToString();
    }
}
