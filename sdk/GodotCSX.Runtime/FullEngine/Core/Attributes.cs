#nullable enable
using System;

namespace Godot;

[AttributeUsage(AttributeTargets.Field | AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
public sealed class ExportAttribute : Attribute
{
    public PropertyHint Hint { get; }
    public string HintString { get; }

    public ExportAttribute(PropertyHint hint = PropertyHint.None, string hintString = "")
    {
        Hint = hint;
        HintString = hintString ?? string.Empty;
    }
}

[AttributeUsage(AttributeTargets.Field | AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
public sealed class ExportRangeAttribute : Attribute
{
    public double Min { get; }
    public double Max { get; }
    public double Step { get; }
    public string ExtraHints { get; }

    public ExportRangeAttribute(double min, double max, double step = 1.0, string extraHints = "")
    {
        Min = min;
        Max = max;
        Step = step;
        ExtraHints = extraHints ?? string.Empty;
    }

    public string BuildHintString()
    {
        string baseStr = string.Format(
            System.Globalization.CultureInfo.InvariantCulture,
            "{0},{1},{2}",
            Min, Max, Step);
        return string.IsNullOrEmpty(ExtraHints) ? baseStr : $"{baseStr},{ExtraHints}";
    }
}

[AttributeUsage(AttributeTargets.Delegate | AttributeTargets.Event | AttributeTargets.Field | AttributeTargets.Method, AllowMultiple = false, Inherited = true)]
public sealed class SignalAttribute : Attribute
{
    public string? Name { get; }
    public SignalAttribute(string? name = null) => Name = name;
}

[AttributeUsage(AttributeTargets.Field | AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
public sealed class GodotNodeAttribute : Attribute
{
    public string Path { get; }
    public GodotNodeAttribute(string path) => Path = path ?? throw new ArgumentNullException(nameof(path));
}

[AttributeUsage(AttributeTargets.Field | AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
public sealed class PersistStateAttribute : Attribute
{
}

[AttributeUsage(AttributeTargets.Class, AllowMultiple = false, Inherited = false)]
public sealed class ToolAttribute : Attribute
{
}
