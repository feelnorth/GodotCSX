#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace GodotCSX.MetadataGenerator;

internal sealed class ScriptsMetadataManifest
{
    [JsonPropertyName("schemaVersion")] public int SchemaVersion { get; set; } = 1;
    [JsonPropertyName("assemblyName")] public string AssemblyName { get; set; } = string.Empty;
    [JsonPropertyName("assemblyResPath")] public string AssemblyResPath { get; set; } = string.Empty;
    [JsonPropertyName("pdbResPath")] public string PdbResPath { get; set; } = string.Empty;
    [JsonPropertyName("generatedAtUtc")] public string GeneratedAtUtc { get; set; } = string.Empty;
    [JsonPropertyName("scripts")] public List<ScriptMetadataEntry> Scripts { get; set; } = new();
}

internal sealed class ScriptMetadataEntry
{
    [JsonPropertyName("resPath")] public string ResPath { get; set; } = string.Empty;
    [JsonPropertyName("fullTypeName")] public string FullTypeName { get; set; } = string.Empty;
    [JsonPropertyName("className")] public string ClassName { get; set; } = string.Empty;
    [JsonPropertyName("baseType")] public string BaseType { get; set; } = "Node";
    [JsonPropertyName("isTool")] public bool IsTool { get; set; }
    [JsonPropertyName("lifecycleHooks")] public List<string> LifecycleHooks { get; set; } = new();
    [JsonPropertyName("exports")] public List<ExportPropertyMetadata> Exports { get; set; } = new();
    [JsonPropertyName("signals")] public List<SignalMetadata> Signals { get; set; } = new();
    [JsonPropertyName("methods")] public List<string> Methods { get; set; } = new();
}

internal sealed class ExportPropertyMetadata
{
    [JsonPropertyName("name")] public string Name { get; set; } = string.Empty;
    [JsonPropertyName("clrType")] public string ClrType { get; set; } = string.Empty;
    [JsonPropertyName("variantType")] public int VariantType { get; set; }
    [JsonPropertyName("hint")] public int Hint { get; set; }
    [JsonPropertyName("hintString")] public string HintString { get; set; } = string.Empty;
    [JsonPropertyName("defaultValue")] public object? DefaultValue { get; set; }
}

internal sealed class SignalMetadata
{
    [JsonPropertyName("name")] public string Name { get; set; } = string.Empty;
    [JsonPropertyName("arguments")] public List<SignalArgMetadata> Arguments { get; set; } = new();
}

internal sealed class SignalArgMetadata
{
    [JsonPropertyName("name")] public string Name { get; set; } = string.Empty;
    [JsonPropertyName("variantType")] public int VariantType { get; set; }
}

internal static class Program
{
    private static readonly Dictionary<string, string> LifecycleMethodToGodot = new(StringComparer.Ordinal)
    {
        ["_EnterTree"] = "_enter_tree",
        ["_Ready"] = "_ready",
        ["_Process"] = "_process",
        ["_PhysicsProcess"] = "_physics_process",
        ["_Input"] = "_input",
        ["_UnhandledInput"] = "_unhandled_input",
        ["_ExitTree"] = "_exit_tree",
        ["_Notification"] = "_notification"
    };

    private static readonly HashSet<string> GodotBuiltinValueTypes = new(StringComparer.Ordinal)
    {
        "Vector2", "Vector2I", "Rect2", "Rect2I", "Vector3", "Vector3I",
        "Transform2D", "Vector4", "Vector4I", "Plane", "Quaternion",
        "AABB", "Basis", "Transform3D", "Projection", "Color", "RID",
        "StringName", "NodePath"
    };

    public static int Main(string[] args)
    {
        try
        {
            string? projectDir = null;
            string? outPath = null;
            string? assemblyName = null;
            string? scriptsSubdir = "scripts";

            for (int i = 0; i < args.Length; i++)
            {
                switch (args[i])
                {
                    case "--project" when i + 1 < args.Length:
                        projectDir = Path.GetFullPath(args[++i]);
                        break;
                    case "--out" when i + 1 < args.Length:
                        outPath = Path.GetFullPath(args[++i]);
                        break;
                    case "--assembly-name" when i + 1 < args.Length:
                        assemblyName = args[++i];
                        break;
                    case "--scripts-dir" when i + 1 < args.Length:
                        scriptsSubdir = args[++i];
                        break;
                }
            }

            if (string.IsNullOrWhiteSpace(projectDir) || !Directory.Exists(projectDir))
            {
                Console.Error.WriteLine("Usage: GodotCSX.MetadataGenerator --project <godot_project_dir> [--out <metadata.json>] [--assembly-name <name>] [--scripts-dir scripts]");
                return 1;
            }

            if (string.IsNullOrWhiteSpace(assemblyName))
            {
                string? csproj = Directory.GetFiles(projectDir, "*.csproj", SearchOption.TopDirectoryOnly).FirstOrDefault();
                assemblyName = csproj != null ? Path.GetFileNameWithoutExtension(csproj) : new DirectoryInfo(projectDir).Name;
            }

            outPath ??= Path.Combine(projectDir, ".godotcsx", "scripts-metadata.json");
            string scriptsRoot = Path.Combine(projectDir, scriptsSubdir);
            if (!Directory.Exists(scriptsRoot))
            {
                scriptsRoot = projectDir;
            }

            var csFiles = Directory.GetFiles(scriptsRoot, "*.cs", SearchOption.AllDirectories)
                .Where(f => !IsIgnoredPath(projectDir, f))
                .OrderBy(f => f, StringComparer.OrdinalIgnoreCase)
                .ToList();

            // First pass: parse all syntax trees and collect enum declarations and user class inheritance.
            var trees = new List<(string FilePath, SyntaxTree Tree, CompilationUnitSyntax Root)>();
            var enumMap = new Dictionary<string, List<(string Name, long Value)>>(StringComparer.Ordinal);
            var userClassBaseMap = new Dictionary<string, string>(StringComparer.Ordinal);

            foreach (string file in csFiles)
            {
                string src = File.ReadAllText(file, Encoding.UTF8);
                SyntaxTree tree = CSharpSyntaxTree.ParseText(src, new CSharpParseOptions(LanguageVersion.Preview), file);
                CompilationUnitSyntax root = tree.GetCompilationUnitRoot();
                trees.Add((file, tree, root));

                foreach (EnumDeclarationSyntax en in root.DescendantNodes().OfType<EnumDeclarationSyntax>())
                {
                    string enumName = en.Identifier.ValueText;
                    string fullEnumName = GetQualifiedTypeName(en, enumName);
                    var members = ExtractEnumMembers(en);
                    enumMap[enumName] = members;
                    enumMap[fullEnumName] = members;
                }

                foreach (ClassDeclarationSyntax cls in root.DescendantNodes().OfType<ClassDeclarationSyntax>())
                {
                    string? baseName = ExtractPrimaryBaseTypeName(cls);
                    if (!string.IsNullOrEmpty(baseName))
                    {
                        userClassBaseMap[cls.Identifier.ValueText] = baseName;
                        userClassBaseMap[GetQualifiedTypeName(cls, cls.Identifier.ValueText)] = baseName;
                    }
                }
            }

            var manifest = new ScriptsMetadataManifest
            {
                SchemaVersion = 1,
                AssemblyName = assemblyName,
                AssemblyResPath = $"res://.godotcsx/bin/{assemblyName}.dll",
                PdbResPath = $"res://.godotcsx/bin/{assemblyName}.pdb",
                GeneratedAtUtc = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture)
            };

            foreach (var (filePath, _, root) in trees)
            {
                string relPath = Path.GetRelativePath(projectDir, filePath).Replace('\\', '/');
                string resPath = "res://" + relPath;
                string fileStem = Path.GetFileNameWithoutExtension(filePath);

                var classDecls = root.DescendantNodes().OfType<ClassDeclarationSyntax>()
                    .Where(c => !c.Modifiers.Any(m => m.IsKind(SyntaxKind.StaticKeyword) || m.IsKind(SyntaxKind.AbstractKeyword)))
                    .ToList();

                // Prefer class matching filename; otherwise include all classes inheriting a Godot Node/Resource base.
                ClassDeclarationSyntax? primary = classDecls.FirstOrDefault(c =>
                    string.Equals(c.Identifier.ValueText, fileStem, StringComparison.OrdinalIgnoreCase));

                var targets = primary != null ? new List<ClassDeclarationSyntax> { primary } : classDecls;
                foreach (ClassDeclarationSyntax cls in targets)
                {
                    string? directBase = ExtractPrimaryBaseTypeName(cls);
                    if (string.IsNullOrEmpty(directBase)) continue;

                    string godotBase = ResolveGodotBaseType(directBase, userClassBaseMap);
                    if (string.IsNullOrEmpty(godotBase)) continue;

                    var entry = new ScriptMetadataEntry
                    {
                        ResPath = resPath,
                        ClassName = cls.Identifier.ValueText,
                        FullTypeName = GetQualifiedTypeName(cls, cls.Identifier.ValueText),
                        BaseType = godotBase,
                        IsTool = HasAttribute(cls.AttributeLists, "Tool")
                    };

                    // Lifecycle hooks & public methods.
                    bool hasGodotNodeAttr = false;
                    foreach (MemberDeclarationSyntax member in cls.Members)
                    {
                        if (member is MethodDeclarationSyntax method)
                        {
                            string mName = method.Identifier.ValueText;
                            if (LifecycleMethodToGodot.TryGetValue(mName, out string? godotHook))
                            {
                                if (!entry.LifecycleHooks.Contains(godotHook))
                                {
                                    entry.LifecycleHooks.Add(godotHook);
                                }
                            }
                            else if (method.Modifiers.Any(m => m.IsKind(SyntaxKind.PublicKeyword)) &&
                                     !method.Modifiers.Any(m => m.IsKind(SyntaxKind.StaticKeyword)))
                            {
                                if (!entry.Methods.Contains(mName))
                                {
                                    entry.Methods.Add(mName);
                                }
                            }
                        }
                        else if (member is DelegateDeclarationSyntax del && HasAttribute(del.AttributeLists, "Signal"))
                        {
                            entry.Signals.Add(ExtractDelegateSignal(del));
                        }
                        else if (member is EventFieldDeclarationSyntax ev && HasAttribute(ev.AttributeLists, "Signal"))
                        {
                            foreach (var v in ev.Declaration.Variables)
                            {
                                entry.Signals.Add(new SignalMetadata { Name = ToSnakeCase(v.Identifier.ValueText) });
                            }
                        }
                        else if (member is FieldDeclarationSyntax field)
                        {
                            if (HasAttribute(field.AttributeLists, "GodotNode")) hasGodotNodeAttr = true;
                            if (HasAttribute(field.AttributeLists, "Signal"))
                            {
                                foreach (var v in field.Declaration.Variables)
                                {
                                    string sigName = ExtractSignalNameOverride(field.AttributeLists) ?? ToSnakeCase(v.Identifier.ValueText);
                                    entry.Signals.Add(new SignalMetadata { Name = sigName });
                                }
                            }
                            if (HasAttribute(field.AttributeLists, "Export") || HasAttribute(field.AttributeLists, "ExportRange"))
                            {
                                string typeStr = StripNullable(field.Declaration.Type.ToString());
                                foreach (var variable in field.Declaration.Variables)
                                {
                                    entry.Exports.Add(BuildExportMetadata(
                                        variable.Identifier.ValueText,
                                        typeStr,
                                        field.AttributeLists,
                                        variable.Initializer?.Value,
                                        enumMap));
                                }
                            }
                        }
                        else if (member is PropertyDeclarationSyntax prop)
                        {
                            if (HasAttribute(prop.AttributeLists, "GodotNode")) hasGodotNodeAttr = true;
                            if (HasAttribute(prop.AttributeLists, "Export") || HasAttribute(prop.AttributeLists, "ExportRange"))
                            {
                                string typeStr = StripNullable(prop.Type.ToString());
                                entry.Exports.Add(BuildExportMetadata(
                                    prop.Identifier.ValueText,
                                    typeStr,
                                    prop.AttributeLists,
                                    prop.Initializer?.Value,
                                    enumMap));
                            }
                        }
                    }

                    if (hasGodotNodeAttr && !entry.LifecycleHooks.Contains("_ready"))
                    {
                        entry.LifecycleHooks.Add("_ready");
                    }

                    manifest.Scripts.Add(entry);
                }
            }

            Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
            var jsonOpts = new JsonSerializerOptions
            {
                WriteIndented = true,
                DefaultIgnoreCondition = JsonIgnoreCondition.Never
            };
            File.WriteAllText(outPath, JsonSerializer.Serialize(manifest, jsonOpts), new UTF8Encoding(false));
            Console.WriteLine($"[GodotCSX.MetadataGenerator] Wrote {manifest.Scripts.Count} script(s) to {outPath}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[GodotCSX.MetadataGenerator] Error: {ex}");
            return 2;
        }
    }

    private static bool IsIgnoredPath(string projectDir, string fullPath)
    {
        string rel = Path.GetRelativePath(projectDir, fullPath).Replace('\\', '/');
        string[] segs = rel.Split('/');
        foreach (string s in segs)
        {
            if (s.Equals("bin", StringComparison.OrdinalIgnoreCase) ||
                s.Equals("obj", StringComparison.OrdinalIgnoreCase) ||
                s.Equals(".godot", StringComparison.OrdinalIgnoreCase) ||
                s.Equals(".godotcsx", StringComparison.OrdinalIgnoreCase) ||
                s.Equals("addons", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string GetQualifiedTypeName(SyntaxNode node, string simpleName)
    {
        var nsParts = new Stack<string>();
        SyntaxNode? cur = node.Parent;
        while (cur != null)
        {
            if (cur is BaseNamespaceDeclarationSyntax ns)
            {
                nsParts.Push(ns.Name.ToString());
            }
            cur = cur.Parent;
        }
        return nsParts.Count == 0 ? simpleName : string.Join(".", nsParts) + "." + simpleName;
    }

    private static string? ExtractPrimaryBaseTypeName(ClassDeclarationSyntax cls)
    {
        if (cls.BaseList == null || cls.BaseList.Types.Count == 0) return null;
        string raw = cls.BaseList.Types[0].Type.ToString().Trim();
        int dot = raw.LastIndexOf('.');
        return dot >= 0 ? raw[(dot + 1)..] : raw;
    }

    private static string ResolveGodotBaseType(string directBase, Dictionary<string, string> userBaseMap)
    {
        string cur = directBase;
        var visited = new HashSet<string>(StringComparer.Ordinal);
        while (!string.IsNullOrEmpty(cur) && visited.Add(cur))
        {
            if (userBaseMap.TryGetValue(cur, out string? next))
            {
                cur = next;
                continue;
            }
            // Reject obvious non-Godot base types like Attribute, Exception, EventArgs, etc.
            if (cur.EndsWith("Attribute", StringComparison.Ordinal) ||
                cur.EndsWith("Exception", StringComparison.Ordinal) ||
                cur is "object" or "Object" or "ValueType" or "Enum" or "IDisposable")
            {
                return string.Empty;
            }
            return cur == "GodotObject" ? "Object" : cur;
        }
        return string.Empty;
    }

    private static bool HasAttribute(SyntaxList<AttributeListSyntax> lists, string shortName)
    {
        return FindAttribute(lists, shortName) != null;
    }

    private static AttributeSyntax? FindAttribute(SyntaxList<AttributeListSyntax> lists, string shortName)
    {
        foreach (var list in lists)
        {
            foreach (var attr in list.Attributes)
            {
                string name = attr.Name.ToString();
                int dot = name.LastIndexOf('.');
                if (dot >= 0) name = name[(dot + 1)..];
                if (name.EndsWith("Attribute", StringComparison.Ordinal))
                {
                    name = name[..^"Attribute".Length];
                }
                if (string.Equals(name, shortName, StringComparison.Ordinal))
                {
                    return attr;
                }
            }
        }
        return null;
    }

    private static string? ExtractSignalNameOverride(SyntaxList<AttributeListSyntax> lists)
    {
        AttributeSyntax? attr = FindAttribute(lists, "Signal");
        if (attr?.ArgumentList?.Arguments.Count > 0)
        {
            string raw = attr.ArgumentList.Arguments[0].Expression.ToString().Trim();
            if (raw.Length >= 2 && raw[0] == '"' && raw[^1] == '"')
            {
                return raw[1..^1];
            }
        }
        return null;
    }

    private static SignalMetadata ExtractDelegateSignal(DelegateDeclarationSyntax del)
    {
        string? explicitName = ExtractSignalNameOverride(del.AttributeLists);
        string rawName = del.Identifier.ValueText;
        if (rawName.EndsWith("EventHandler", StringComparison.Ordinal))
        {
            rawName = rawName[..^"EventHandler".Length];
        }
        string sigName = explicitName ?? ToSnakeCase(rawName);
        var sig = new SignalMetadata { Name = sigName };
        foreach (var p in del.ParameterList.Parameters)
        {
            string pType = StripNullable(p.Type?.ToString() ?? "Variant");
            sig.Arguments.Add(new SignalArgMetadata
            {
                Name = p.Identifier.ValueText,
                VariantType = MapClrTypeToVariantType(pType, null)
            });
        }
        return sig;
    }

    private static List<(string Name, long Value)> ExtractEnumMembers(EnumDeclarationSyntax en)
    {
        var result = new List<(string Name, long Value)>();
        long nextVal = 0;
        foreach (var m in en.Members)
        {
            if (m.EqualsValue != null && TryParseLong(m.EqualsValue.Value.ToString(), out long parsed))
            {
                nextVal = parsed;
            }
            result.Add((m.Identifier.ValueText, nextVal));
            nextVal++;
        }
        return result;
    }

    private static ExportPropertyMetadata BuildExportMetadata(
        string propName,
        string clrType,
        SyntaxList<AttributeListSyntax> attrLists,
        ExpressionSyntax? initializer,
        Dictionary<string, List<(string Name, long Value)>> enumMap)
    {
        string simpleType = clrType.Contains('.') ? clrType[(clrType.LastIndexOf('.') + 1)..] : clrType;
        int variantType = MapClrTypeToVariantType(simpleType, enumMap);
        int hint = 0; // PROPERTY_HINT_NONE
        string hintString = string.Empty;

        // Check [ExportRange(min, max, step)]
        AttributeSyntax? rangeAttr = FindAttribute(attrLists, "ExportRange");
        if (rangeAttr?.ArgumentList != null && rangeAttr.ArgumentList.Arguments.Count >= 2)
        {
            hint = 1; // PROPERTY_HINT_RANGE
            var parts = rangeAttr.ArgumentList.Arguments
                .Select(a => a.Expression.ToString().Trim().Trim('"').TrimEnd('f', 'F', 'd', 'D'))
                .ToList();
            hintString = string.Join(",", parts);
        }

        // Check Enum
        if (enumMap.TryGetValue(clrType, out var enumMembers) || enumMap.TryGetValue(simpleType, out enumMembers))
        {
            variantType = 2; // INT
            hint = 2; // PROPERTY_HINT_ENUM
            hintString = string.Join(",", enumMembers.Select(e => $"{e.Name}:{e.Value}"));
        }
        else if (variantType == 24) // OBJECT / Resource
        {
            hint = 17; // PROPERTY_HINT_RESOURCE_TYPE
            hintString = simpleType;
        }

        // Explicit [Export(PropertyHint.X, "...")] override
        AttributeSyntax? exportAttr = FindAttribute(attrLists, "Export");
        if (exportAttr?.ArgumentList != null && exportAttr.ArgumentList.Arguments.Count >= 2)
        {
            string rawHintStr = exportAttr.ArgumentList.Arguments[1].Expression.ToString().Trim();
            if (rawHintStr.Length >= 2 && rawHintStr[0] == '"' && rawHintStr[^1] == '"')
            {
                hintString = rawHintStr[1..^1];
            }
        }

        object? defaultVal = ParseDefaultValue(variantType, initializer, enumMap, simpleType);
        return new ExportPropertyMetadata
        {
            Name = propName,
            ClrType = clrType,
            VariantType = variantType,
            Hint = hint,
            HintString = hintString,
            DefaultValue = defaultVal
        };
    }

    private static int MapClrTypeToVariantType(string simpleType, Dictionary<string, List<(string Name, long Value)>>? enumMap)
    {
        return simpleType switch
        {
            "bool" or "Boolean" => 1,
            "int" or "Int32" or "long" or "Int64" or "uint" or "UInt32" or "short" or "byte" => 2,
            "float" or "Single" or "double" or "Double" => 3,
            "string" or "String" => 4,
            "Vector2" => 5,
            "Vector2I" or "Vector2i" => 6,
            "Rect2" => 7,
            "Rect2I" or "Rect2i" => 8,
            "Vector3" => 9,
            "Vector3I" or "Vector3i" => 10,
            "Transform2D" => 11,
            "Vector4" => 12,
            "Vector4I" or "Vector4i" => 13,
            "Plane" => 14,
            "Quaternion" => 15,
            "AABB" => 16,
            "Basis" => 17,
            "Transform3D" => 18,
            "Projection" => 19,
            "Color" => 20,
            "StringName" => 21,
            "NodePath" => 22,
            "RID" => 23,
            "GodotArray" or "Array" => 28,
            "GodotDictionary" or "Dictionary" => 27,
            _ when enumMap != null && enumMap.ContainsKey(simpleType) => 2,
            _ => 24 // OBJECT / Resource / PackedScene / Texture2D / etc.
        };
    }

    private static object? ParseDefaultValue(
        int variantType,
        ExpressionSyntax? expr,
        Dictionary<string, List<(string Name, long Value)>> enumMap,
        string simpleType)
    {
        if (expr == null) return GetFallbackDefault(variantType);
        string text = expr.ToString().Trim();

        switch (variantType)
        {
            case 1: // Bool
                return string.Equals(text, "true", StringComparison.OrdinalIgnoreCase);
            case 2: // Int or Enum
                if (TryParseLong(text, out long lv)) return lv;
                if (enumMap.TryGetValue(simpleType, out var members))
                {
                    int dot = text.LastIndexOf('.');
                    string memberName = dot >= 0 ? text[(dot + 1)..] : text;
                    var hit = members.FirstOrDefault(m => string.Equals(m.Name, memberName, StringComparison.Ordinal));
                    if (!string.IsNullOrEmpty(hit.Name)) return hit.Value;
                }
                return 0L;
            case 3: // Float
                if (TryParseDouble(text, out double dv)) return dv;
                return 0.0;
            case 4: // String
            case 21: // StringName
            case 22: // NodePath
                if (text.Length >= 2 && text[0] == '"' && text[^1] == '"') return text[1..^1];
                if (text.StartsWith("new", StringComparison.Ordinal))
                {
                    var args = ExtractCtorArgs(expr);
                    if (args.Count > 0 && args[0].Length >= 2 && args[0][0] == '"' && args[0][^1] == '"')
                    {
                        return args[0][1..^1];
                    }
                }
                return string.Empty;
            case 5: // Vector2
            {
                if (text.EndsWith(".Zero", StringComparison.Ordinal)) return new[] { 0.0, 0.0 };
                if (text.EndsWith(".One", StringComparison.Ordinal)) return new[] { 1.0, 1.0 };
                var nums = ExtractNumericArgs(expr);
                return nums.Count >= 2 ? new[] { nums[0], nums[1] } : new[] { 0.0, 0.0 };
            }
            case 9: // Vector3
            {
                if (text.EndsWith(".Zero", StringComparison.Ordinal)) return new[] { 0.0, 0.0, 0.0 };
                if (text.EndsWith(".One", StringComparison.Ordinal)) return new[] { 1.0, 1.0, 1.0 };
                if (text.EndsWith(".Up", StringComparison.Ordinal)) return new[] { 0.0, 1.0, 0.0 };
                var nums = ExtractNumericArgs(expr);
                return nums.Count >= 3 ? new[] { nums[0], nums[1], nums[2] } : new[] { 0.0, 0.0, 0.0 };
            }
            case 20: // Color
            {
                if (text.EndsWith(".White", StringComparison.Ordinal)) return new[] { 1.0, 1.0, 1.0, 1.0 };
                if (text.EndsWith(".Black", StringComparison.Ordinal)) return new[] { 0.0, 0.0, 0.0, 1.0 };
                if (text.EndsWith(".Red", StringComparison.Ordinal)) return new[] { 1.0, 0.0, 0.0, 1.0 };
                if (text.EndsWith(".Green", StringComparison.Ordinal)) return new[] { 0.0, 1.0, 0.0, 1.0 };
                if (text.EndsWith(".Blue", StringComparison.Ordinal)) return new[] { 0.0, 0.0, 1.0, 1.0 };
                var nums = ExtractNumericArgs(expr);
                if (nums.Count >= 4) return new[] { nums[0], nums[1], nums[2], nums[3] };
                if (nums.Count == 3) return new[] { nums[0], nums[1], nums[2], 1.0 };
                return new[] { 1.0, 1.0, 1.0, 1.0 };
            }
            case 7: // Rect2
            {
                var nums = ExtractNumericArgs(expr);
                return nums.Count >= 4 ? new[] { nums[0], nums[1], nums[2], nums[3] } : new[] { 0.0, 0.0, 0.0, 0.0 };
            }
            case 24: // Object / Resource
                return null;
            default:
                return GetFallbackDefault(variantType);
        }
    }

    private static object? GetFallbackDefault(int variantType) => variantType switch
    {
        1 => false,
        2 => 0L,
        3 => 0.0,
        4 or 21 or 22 => string.Empty,
        5 or 6 => new[] { 0.0, 0.0 },
        7 or 8 or 12 or 13 or 14 => new[] { 0.0, 0.0, 0.0, 0.0 },
        9 or 10 => new[] { 0.0, 0.0, 0.0 },
        20 => new[] { 1.0, 1.0, 1.0, 1.0 },
        _ => null
    };

    private static List<string> ExtractCtorArgs(ExpressionSyntax expr)
    {
        var list = new List<string>();
        ArgumentListSyntax? argList = expr switch
        {
            ObjectCreationExpressionSyntax oce => oce.ArgumentList,
            ImplicitObjectCreationExpressionSyntax ioce => ioce.ArgumentList,
            _ => null
        };
        if (argList == null) return list;
        foreach (var a in argList.Arguments) list.Add(a.Expression.ToString().Trim());
        return list;
    }

    private static List<double> ExtractNumericArgs(ExpressionSyntax expr)
    {
        var nums = new List<double>();
        foreach (string s in ExtractCtorArgs(expr))
        {
            if (TryParseDouble(s, out double d)) nums.Add(d);
        }
        return nums;
    }

    private static bool TryParseLong(string text, out long val)
    {
        string clean = text.Trim().TrimEnd('l', 'L', 'u', 'U').Replace("_", "");
        return long.TryParse(clean, NumberStyles.Integer, CultureInfo.InvariantCulture, out val);
    }

    private static bool TryParseDouble(string text, out double val)
    {
        string clean = text.Trim().TrimEnd('f', 'F', 'd', 'D', 'm', 'M').Replace("_", "");
        return double.TryParse(clean, NumberStyles.Float, CultureInfo.InvariantCulture, out val);
    }

    private static string StripNullable(string typeStr) => typeStr.Trim().TrimEnd('?');

    private static string ToSnakeCase(string input)
    {
        if (string.IsNullOrEmpty(input)) return string.Empty;
        var sb = new StringBuilder();
        for (int i = 0; i < input.Length; i++)
        {
            char c = input[i];
            if (char.IsUpper(c))
            {
                if (i > 0 && input[i - 1] != '_' && !char.IsUpper(input[i - 1])) sb.Append('_');
                sb.Append(char.ToLowerInvariant(c));
            }
            else
            {
                sb.Append(c);
            }
        }
        return sb.ToString();
    }
}
