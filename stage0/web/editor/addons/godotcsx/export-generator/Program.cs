using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

try
{
    string? rootDir = null;
    string? outputDir = null;
    var rawInputs = new List<string>();
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--root" && i + 1 < args.Length)
        {
            rootDir = Path.GetFullPath(args[++i]);
        }
        else if (args[i] == "--output" && i + 1 < args.Length)
        {
            outputDir = Path.GetFullPath(args[++i]);
        }
        else if (args[i].StartsWith("--", StringComparison.Ordinal))
        {
            throw new Exception("Unknown option: " + args[i]);
        }
        else
        {
            rawInputs.Add(args[i]);
        }
    }

    if (outputDir == null)
    {
        if (rawInputs.Count < 2) throw new Exception("Expected one or more C# source files/directories and an output directory.");
        outputDir = Path.GetFullPath(rawInputs[^1]);
        rawInputs.RemoveAt(rawInputs.Count - 1);
    }
    if (rawInputs.Count == 0) throw new Exception("Expected at least one C# source file or directory.");

    var candidateFiles = new List<(string FullPath, string ResPath)>();
    foreach (var input in rawInputs)
    {
        var full = Path.GetFullPath(input);
        if (Directory.Exists(full))
        {
            var csFiles = Directory.GetFiles(full, "*.cs", SearchOption.TopDirectoryOnly)
                .OrderBy(p => p, StringComparer.OrdinalIgnoreCase);
            foreach (var file in csFiles)
            {
                candidateFiles.Add((file, ResolveResPath(file, rootDir)));
            }
        }
        else if (File.Exists(full))
        {
            candidateFiles.Add((full, ResolveResPath(full, rootDir)));
        }
        else
        {
            throw new Exception("Input C# source does not exist: " + input);
        }
    }

    if (candidateFiles.Count == 0) throw new Exception("No C# script files found.");

    var seenResPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var (_, resPath) in candidateFiles)
    {
        if (!seenResPaths.Add(resPath)) throw new Exception("Duplicate script resource path: " + resPath);
    }

    var orderedInputs = candidateFiles
        .OrderBy(item => item.ResPath, StringComparer.Ordinal)
        .ToList();

    var scripts = new List<ScriptRecord>();
    var seenClassNames = new HashSet<string>(StringComparer.Ordinal);
    var seenFullTypeNames = new HashSet<string>(StringComparer.Ordinal);

    for (int scriptId = 0; scriptId < orderedInputs.Count; scriptId++)
    {
        var (fullPath, resPath) = orderedInputs[scriptId];
        var source = File.ReadAllBytes(fullPath);
        var sha256 = Convert.ToHexString(SHA256.HashData(source)).ToLowerInvariant();
        var tree = CSharpSyntaxTree.ParseText(Encoding.UTF8.GetString(source));
        var errors = tree.GetDiagnostics().Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error).ToArray();
        if (errors.Length != 0) throw new Exception($"Syntax errors in {resPath}:\n" + string.Join("\n", errors.Select(error => error.ToString())));

        var root = tree.GetCompilationUnitRoot();
        var classes = root.DescendantNodes().OfType<ClassDeclarationSyntax>().ToArray();
        if (classes.Length != 1)
            throw new Exception($"Expected exactly one class declaration in {resPath}, found {classes.Length}.");

        var cls = classes[0];
        if (cls.TypeParameterList != null)
            throw new Exception($"Generic script classes are not supported: {cls.Identifier.ValueText} ({resPath}).");
        if (cls.Modifiers.Any(SyntaxKind.StaticKeyword) || cls.Modifiers.Any(SyntaxKind.AbstractKeyword))
            throw new Exception($"Script class must be concrete non-static: {cls.Identifier.ValueText} ({resPath}).");

        var className = cls.Identifier.ValueText;
        var nsParts = cls.Ancestors().OfType<BaseNamespaceDeclarationSyntax>()
            .Reverse()
            .Select(ns => ns.Name.ToString())
            .ToArray();
        var fullTypeName = nsParts.Length > 0 ? string.Join(".", nsParts) + "." + className : className;

        if (!seenClassNames.Add(className))
            throw new Exception("Duplicate script class name: " + className);
        if (!seenFullTypeNames.Add(fullTypeName))
            throw new Exception("Duplicate script full type name: " + fullTypeName);

        if (cls.BaseList == null || cls.BaseList.Types.Count != 1)
            throw new Exception($"Script class {className} ({resPath}) must inherit exactly one supported base class.");

        var rawBase = cls.BaseList.Types[0].Type.ToString();
        var baseType = rawBase switch
        {
            "NodeScript" or "Godot.NodeScript" => "Node",
            "Node2DScript" or "Godot.Node2DScript" or "ScriptInstance" or "Godot.ScriptInstance" => "Node2D",
            "ControlScript" or "Godot.ControlScript" => "Control",
            _ => throw new Exception($"Unsupported script base class '{rawBase}' on {className} ({resPath}).")
        };

        var fields = new List<FieldRecord>();
        foreach (var member in cls.Members)
        {
            var attributes = member.AttributeLists.SelectMany(list => list.Attributes)
                .Where(attribute => attribute.Name.ToString() is "Export" or "ExportAttribute" or "Godot.Export" or "Godot.ExportAttribute")
                .ToArray();
            if (attributes.Length == 0) continue;

            if (attributes.Length != 1 || attributes[0].ArgumentList != null || member is not FieldDeclarationSyntax field ||
                !field.Modifiers.Any(SyntaxKind.PublicKeyword) || field.Modifiers.Any(SyntaxKind.StaticKeyword) ||
                field.Modifiers.Any(SyntaxKind.ReadOnlyKeyword) || field.Modifiers.Any(SyntaxKind.ConstKeyword))
                throw new Exception($"Exports in {className} must be public mutable instance fields without attribute arguments.");

            var kind = field.Declaration.Type.ToString();
            if (kind is not ("int" or "bool" or "float" or "string"))
                throw new Exception($"Unsupported export type '{kind}' in {className} ({resPath}).");

            foreach (var variable in field.Declaration.Variables)
            {
                var name = variable.Identifier.ValueText;
                if (fields.Any(existing => existing.Name == name))
                    throw new Exception($"Duplicate export field '{name}' in {className}.");

                var expression = variable.Initializer?.Value;
                if (expression == null)
                    throw new Exception($"Missing literal default for export '{className}.{name}'.");

                var negative = expression is PrefixUnaryExpressionSyntax unary && unary.IsKind(SyntaxKind.UnaryMinusExpression);
                var literal = negative
                    ? ((PrefixUnaryExpressionSyntax)expression).Operand as LiteralExpressionSyntax
                    : expression as LiteralExpressionSyntax;

                object value;
                if (kind == "string" && !negative && literal?.Token.Value is string text)
                {
                    value = text;
                }
                else if (kind == "bool" && !negative && literal != null &&
                         (literal.IsKind(SyntaxKind.TrueLiteralExpression) || literal.IsKind(SyntaxKind.FalseLiteralExpression)))
                {
                    value = (bool)literal.Token.Value!;
                }
                else if (kind == "int" && literal != null)
                {
                    if (negative && literal.Token.Value is uint u && u == 2147483648u)
                    {
                        value = int.MinValue;
                    }
                    else if (literal.Token.Value is int i)
                    {
                        value = negative ? checked(-i) : i;
                    }
                    else
                    {
                        throw new Exception($"Unsupported int literal default for '{className}.{name}'.");
                    }
                }
                else if (kind == "float" && literal != null)
                {
                    if (literal.Token.Value is float f && float.IsFinite(f))
                    {
                        value = negative ? -f : f;
                    }
                    else if (literal.Token.Value is int i)
                    {
                        value = (float)(negative ? -i : i);
                    }
                    else
                    {
                        throw new Exception($"Unsupported float literal default for '{className}.{name}'.");
                    }
                }
                else
                {
                    throw new Exception($"Unsupported literal default for '{className}.{name}' ({kind}).");
                }

                fields.Add(new FieldRecord(fields.Count, name, kind, value));
            }
        }

        if (fields.Count == 0)
            throw new Exception($"No supported [Export] fields in {className} ({resPath}).");

        scripts.Add(new ScriptRecord(scriptId, resPath, className, fullTypeName, baseType, sha256, fields));
    }

    Directory.CreateDirectory(outputDir);

    // 1. script-exports.json (schema = 2)
    var json = JsonSerializer.Serialize(new
    {
        schema = 2,
        scripts = scripts.Select(s => new
        {
            scriptId = s.ScriptId,
            resPath = s.ResPath,
            className = s.ClassName,
            fullTypeName = s.FullTypeName,
            baseType = s.BaseType,
            sourceSha256 = s.SourceSha256,
            fields = s.Fields.Select(f => new
            {
                index = f.Index,
                name = f.Name,
                kind = f.Kind,
                value = f.Value
            })
        })
    }, new JsonSerializerOptions { WriteIndented = true });
    File.WriteAllText(Path.Combine(outputDir, "script-exports.json"), json, new UTF8Encoding(false));

    // 2. script_exports.generated.h
    var header = new StringBuilder();
    header.AppendLine("#pragma once");
    header.AppendLine();
    header.AppendLine("#include \"core/variant/variant.h\"");
    header.AppendLine("#include <cstdint>");
    header.AppendLine("#include <cstring>");
    header.AppendLine();
    header.AppendLine("enum GodotCSXValueKind : int32_t {");
    header.AppendLine("    GODOTCSX_VALUE_BOOL = 1,");
    header.AppendLine("    GODOTCSX_VALUE_INT = 2,");
    header.AppendLine("    GODOTCSX_VALUE_FLOAT = 3,");
    header.AppendLine("    GODOTCSX_VALUE_STRING = 4,");
    header.AppendLine("};");
    header.AppendLine();
    header.AppendLine("struct ScriptExport {");
    header.AppendLine("    const char *name;");
    header.AppendLine("    Variant::Type type;");
    header.AppendLine("    Variant value;");
    header.AppendLine("};");
    header.AppendLine();
    header.AppendLine("struct ScriptDescriptor {");
    header.AppendLine("    int32_t script_id;");
    header.AppendLine("    const char *res_path;");
    header.AppendLine("    const char *class_name;");
    header.AppendLine("    const char *full_type_name;");
    header.AppendLine("    const char *base_type;");
    header.AppendLine("    const char *source_sha256;");
    header.AppendLine("    int32_t field_offset;");
    header.AppendLine("    int32_t field_count;");
    header.AppendLine("};");
    header.AppendLine();
    header.AppendLine("inline const ScriptExport script_exports[] = {");
    var offsets = new int[scripts.Count];
    int cursor = 0;
    for (int sIdx = 0; sIdx < scripts.Count; sIdx++)
    {
        var s = scripts[sIdx];
        offsets[sIdx] = cursor;
        header.AppendLine($"    // script {s.ScriptId}: {s.ClassName} ({s.BaseType})");
        foreach (var field in s.Fields)
        {
            string variantType = field.Kind switch
            {
                "bool" => "Variant::BOOL",
                "int" => "Variant::INT",
                "float" => "Variant::FLOAT",
                "string" => "Variant::STRING",
                _ => throw new InvalidOperationException("Unexpected kind: " + field.Kind)
            };
            string cppValue = field.Kind switch
            {
                "bool" => (bool)field.Value ? "true" : "false",
                "int" => "int64_t(" + ((int)field.Value).ToString(CultureInfo.InvariantCulture) + "LL)",
                "float" => "double(" + ((double)(float)field.Value).ToString("R", CultureInfo.InvariantCulture) + ")",
                "string" => "String::utf8(\"" + string.Concat(Encoding.UTF8.GetBytes((string)field.Value).Select(b => $"\\x{b:X2}")) + "\")",
                _ => throw new InvalidOperationException("Unexpected kind: " + field.Kind)
            };
            header.AppendLine($"    {{ {JsonSerializer.Serialize(field.Name)}, {variantType}, {cppValue} }},");
            cursor++;
        }
    }
    header.AppendLine("};");
    header.AppendLine("inline constexpr int script_export_count = sizeof(script_exports) / sizeof(script_exports[0]);");
    header.AppendLine();
    header.AppendLine("inline const ScriptDescriptor script_descriptors[] = {");
    for (int sIdx = 0; sIdx < scripts.Count; sIdx++)
    {
        var s = scripts[sIdx];
        header.AppendLine($"    {{ {s.ScriptId}, {JsonSerializer.Serialize(s.ResPath)}, {JsonSerializer.Serialize(s.ClassName)}, {JsonSerializer.Serialize(s.FullTypeName)}, {JsonSerializer.Serialize(s.BaseType)}, {JsonSerializer.Serialize(s.SourceSha256)}, {offsets[sIdx]}, {s.Fields.Count} }},");
    }
    header.AppendLine("};");
    header.AppendLine("inline constexpr int script_descriptor_count = sizeof(script_descriptors) / sizeof(script_descriptors[0]);");
    header.AppendLine();
    header.AppendLine("inline const ScriptDescriptor *find_script_descriptor_by_path(const char *p_path) {");
    header.AppendLine("    if (!p_path) return nullptr;");
    header.AppendLine("    for (int i = 0; i < script_descriptor_count; i++) {");
    header.AppendLine("        if (strcmp(script_descriptors[i].res_path, p_path) == 0) {");
    header.AppendLine("            return &script_descriptors[i];");
    header.AppendLine("        }");
    header.AppendLine("    }");
    header.AppendLine("    return nullptr;");
    header.AppendLine("}");
    header.AppendLine();
    header.AppendLine("inline const ScriptDescriptor *find_script_descriptor_by_id(int32_t p_id) {");
    header.AppendLine("    if (p_id < 0 || p_id >= script_descriptor_count) return nullptr;");
    header.AppendLine("    return &script_descriptors[p_id];");
    header.AppendLine("}");
    File.WriteAllText(Path.Combine(outputDir, "script_exports.generated.h"), header.ToString(), new UTF8Encoding(false));

    // 3. ScriptExports.g.cs (zero-reflection static multi-script dispatcher)
    var managed = new StringBuilder();
    managed.AppendLine("#nullable enable");
    managed.AppendLine("namespace GodotCSX.Stage0;");
    managed.AppendLine();
    managed.AppendLine("internal static class ScriptExports");
    managed.AppendLine("{");
    managed.AppendLine("    internal const int KindBool = 1;");
    managed.AppendLine("    internal const int KindInt = 2;");
    managed.AppendLine("    internal const int KindFloat = 3;");
    managed.AppendLine("    internal const int KindString = 4;");
    managed.AppendLine();
    managed.AppendLine("    internal static Godot.NodeScript? Create(int scriptId, nint owner)");
    managed.AppendLine("    {");
    managed.AppendLine("        switch (scriptId)");
    managed.AppendLine("        {");
    foreach (var s in scripts)
    {
        managed.AppendLine($"            case {s.ScriptId}: return new global::{s.FullTypeName}(owner);");
    }
    managed.AppendLine("            default: return null;");
    managed.AppendLine("        }");
    managed.AppendLine("    }");
    managed.AppendLine();
    managed.AppendLine("    internal static unsafe byte Set(int scriptId, Godot.NodeScript instance, int property, int valueKind, long intValue, double floatValue, byte* text, int length)");
    managed.AppendLine("    {");
    managed.AppendLine("        switch (scriptId)");
    managed.AppendLine("        {");
    foreach (var s in scripts)
    {
        managed.AppendLine($"            case {s.ScriptId}:");
        managed.AppendLine("            {");
        managed.AppendLine($"                var target = (global::{s.FullTypeName})instance;");
        managed.AppendLine("                switch (property)");
        managed.AppendLine("                {");
        foreach (var field in s.Fields)
        {
            switch (field.Kind)
            {
                case "bool":
                    managed.AppendLine($"                    case {field.Index} when valueKind == KindBool && (intValue == 0 || intValue == 1): target.@{field.Name} = intValue != 0; return 1;");
                    break;
                case "int":
                    managed.AppendLine($"                    case {field.Index} when valueKind == KindInt && intValue >= int.MinValue && intValue <= int.MaxValue: target.@{field.Name} = (int)intValue; return 1;");
                    break;
                case "float":
                    managed.AppendLine($"                    case {field.Index} when valueKind == KindFloat: target.@{field.Name} = (float)floatValue; return 1;");
                    break;
                case "string":
                    managed.AppendLine($"                    case {field.Index} when valueKind == KindString && length >= 0 && (length == 0 || text != null): target.@{field.Name} = length == 0 ? string.Empty : System.Text.Encoding.UTF8.GetString(new System.ReadOnlySpan<byte>(text, length)); return 1;");
                    break;
            }
        }
        managed.AppendLine("                    default: return 0;");
        managed.AppendLine("                }");
        managed.AppendLine("            }");
    }
    managed.AppendLine("            default: return 0;");
    managed.AppendLine("        }");
    managed.AppendLine("    }");
    managed.AppendLine();
    managed.AppendLine("    internal static unsafe int Get(int scriptId, Godot.NodeScript instance, int property, int* valueKind, long* intValue, double* floatValue, byte* text, int capacity)");
    managed.AppendLine("    {");
    managed.AppendLine("        switch (scriptId)");
    managed.AppendLine("        {");
    foreach (var s in scripts)
    {
        managed.AppendLine($"            case {s.ScriptId}:");
        managed.AppendLine("            {");
        managed.AppendLine($"                var target = (global::{s.FullTypeName})instance;");
        managed.AppendLine("                switch (property)");
        managed.AppendLine("                {");
        foreach (var field in s.Fields)
        {
            switch (field.Kind)
            {
                case "bool":
                    managed.AppendLine($"                    case {field.Index} when valueKind != null && intValue != null: *valueKind = KindBool; *intValue = target.@{field.Name} ? 1 : 0; return 0;");
                    break;
                case "int":
                    managed.AppendLine($"                    case {field.Index} when valueKind != null && intValue != null: *valueKind = KindInt; *intValue = target.@{field.Name}; return 0;");
                    break;
                case "float":
                    managed.AppendLine($"                    case {field.Index} when valueKind != null && floatValue != null: *valueKind = KindFloat; *floatValue = target.@{field.Name}; return 0;");
                    break;
                case "string":
                    managed.AppendLine($"                    case {field.Index} when valueKind != null && text == null: *valueKind = KindString; return System.Text.Encoding.UTF8.GetByteCount(target.@{field.Name});");
                    managed.AppendLine($"                    case {field.Index} when valueKind != null && capacity >= 0: *valueKind = KindString; return System.Text.Encoding.UTF8.GetBytes(target.@{field.Name}, new System.Span<byte>(text, capacity));");
                    break;
            }
        }
        managed.AppendLine("                    default: return -1;");
        managed.AppendLine("                }");
        managed.AppendLine("            }");
    }
    managed.AppendLine("            default: return -1;");
    managed.AppendLine("        }");
    managed.AppendLine("    }");
    managed.AppendLine("}");
    File.WriteAllText(Path.Combine(outputDir, "ScriptExports.g.cs"), managed.ToString(), new UTF8Encoding(false));

    Console.WriteLine($"GODOTCSX_EXPORT_GENERATION=PASS scripts={scripts.Count} fields={cursor}");
    return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine("GODOTCSX_EXPORT_GENERATION=FAIL " + error.Message);
    return 1;
}

static string ResolveResPath(string fullPath, string? rootDir)
{
    if (rootDir != null)
    {
        var rel = Path.GetRelativePath(rootDir, fullPath).Replace('\\', '/');
        if (Path.IsPathRooted(rel) || rel == ".." || rel.StartsWith("../", StringComparison.Ordinal))
            throw new Exception($"Script file '{fullPath}' is outside project root '{rootDir}'.");
        return "res://" + rel.TrimStart('/');
    }
    return "res://managed/" + Path.GetFileName(fullPath);
}

sealed record FieldRecord(int Index, string Name, string Kind, object Value);
sealed record ScriptRecord(int ScriptId, string ResPath, string ClassName, string FullTypeName, string BaseType, string SourceSha256, List<FieldRecord> Fields);
