using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

try
{
    if (args.Length != 2) throw new Exception("Expected C# source and output directory.");
    var source = File.ReadAllBytes(args[0]);
    var tree = CSharpSyntaxTree.ParseText(Encoding.UTF8.GetString(source));
    var errors = tree.GetDiagnostics().Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error).ToArray();
    if (errors.Length != 0) throw new Exception(string.Join("\n", errors.Select(error => error.ToString())));
    var root = tree.GetCompilationUnitRoot();
    var classes = root.DescendantNodes().OfType<ClassDeclarationSyntax>().ToArray();
    if (classes.Length != 1 || classes[0].Identifier.ValueText != "MyCSharpNode" ||
        classes[0].BaseList?.Types.SingleOrDefault()?.Type.ToString() is not ("ScriptInstance" or "Godot.ScriptInstance"))
        throw new Exception("Only one MyCSharpNode : ScriptInstance script is supported.");
    var fields = new List<(string Name, string Kind, object Value)>();
    foreach (var member in classes[0].Members)
    {
        var attributes = member.AttributeLists.SelectMany(list => list.Attributes)
            .Where(attribute => attribute.Name.ToString() is "Export" or "ExportAttribute" or "Godot.Export" or "Godot.ExportAttribute").ToArray();
        if (attributes.Length == 0) continue;
        if (attributes.Length != 1 || attributes[0].ArgumentList != null || member is not FieldDeclarationSyntax field ||
            !field.Modifiers.Any(SyntaxKind.PublicKeyword) || field.Modifiers.Any(SyntaxKind.StaticKeyword) ||
            field.Modifiers.Any(SyntaxKind.ReadOnlyKeyword) || field.Modifiers.Any(SyntaxKind.ConstKeyword))
            throw new Exception("Exports must be public mutable instance fields without attribute arguments.");
        var kind = field.Declaration.Type.ToString();
        if (kind is not ("float" or "string")) throw new Exception("Unsupported export type: " + kind);
        foreach (var variable in field.Declaration.Variables)
        {
            var name = variable.Identifier.ValueText;
            if (fields.Any(existing => existing.Name == name)) throw new Exception("Duplicate export: " + name);
            var expression = variable.Initializer?.Value;
            var literal = expression as LiteralExpressionSyntax;
            var negative = expression is PrefixUnaryExpressionSyntax unary && unary.IsKind(SyntaxKind.UnaryMinusExpression);
            if (negative) literal = ((PrefixUnaryExpressionSyntax)expression!).Operand as LiteralExpressionSyntax;
            object value;
            if (kind == "string" && literal?.Token.Value is string text && !negative) value = text;
            else if (kind == "float" && literal?.Token.Value is float number && float.IsFinite(number)) value = negative ? -number : number;
            else throw new Exception("Unsupported literal default: " + name);
            fields.Add((name, kind, value));
        }
    }
    if (fields.Count == 0) throw new Exception("No supported [Export] fields.");
    Directory.CreateDirectory(args[1]);
    var json = JsonSerializer.Serialize(new {
        schema = 1, className = "MyCSharpNode", baseType = "Node2D",
        sourceSha256 = Convert.ToHexString(SHA256.HashData(source)).ToLowerInvariant(),
        fields = fields.Select((field, index) => new { index, name = field.Name, kind = field.Kind, value = field.Value })
    }, new JsonSerializerOptions { WriteIndented = true });
    File.WriteAllText(Path.Combine(args[1], "script-exports.json"), json, new UTF8Encoding(false));
    var header = new StringBuilder("#pragma once\nstruct ScriptExport { const char *name; Variant::Type type; Variant value; };\ninline const ScriptExport script_exports[] = {\n");
    foreach (var field in fields)
    {
        // JSON surrogate escapes are not valid C++ character escapes. Emit UTF-8
        // bytes and widen the actual C# Single for Godot's double-valued Variant.
        var value = field.Kind == "string"
            ? "String::utf8(\"" + string.Concat(Encoding.UTF8.GetBytes((string)field.Value).Select(b => $"\\x{b:X2}")) + "\")"
            : "double(" + ((double)(float)field.Value).ToString("R", CultureInfo.InvariantCulture) + ")";
        header.AppendLine($"    {{ {JsonSerializer.Serialize(field.Name)}, Variant::{(field.Kind == "string" ? "STRING" : "FLOAT")}, {value} }},");
    }
    header.AppendLine("};\ninline constexpr int script_export_count = sizeof(script_exports) / sizeof(script_exports[0]);");
    File.WriteAllText(Path.Combine(args[1], "script_exports.generated.h"), header.ToString());
    var managed = new StringBuilder("namespace GodotCSX.Stage0;\ninternal static class ScriptExports\n{\n    internal static unsafe byte Set(MyCSharpNode instance, int property, double number, byte* text, int length)\n    {\n        switch (property)\n        {\n");
    for (var index = 0; index < fields.Count; index++)
    {
        var field = fields[index];
        managed.AppendLine(field.Kind == "float"
            ? $"            case {index}: instance.@{field.Name} = (float)number; return 1;"
            : $"            case {index} when text != null && length >= 0: instance.@{field.Name} = System.Text.Encoding.UTF8.GetString(new System.ReadOnlySpan<byte>(text, length)); return 1;");
    }
    managed.AppendLine("            default: return 0;\n        }\n    }\n    internal static unsafe int Get(MyCSharpNode instance, int property, double* number, byte* text, int capacity)\n    {\n        switch (property)\n        {");
    for (var index = 0; index < fields.Count; index++)
    {
        var field = fields[index];
        managed.AppendLine(field.Kind == "float"
            ? $"            case {index} when number != null: *number = instance.@{field.Name}; return 0;"
            : $"            case {index} when text == null: return System.Text.Encoding.UTF8.GetByteCount(instance.@{field.Name});\n            case {index} when capacity >= 0: return System.Text.Encoding.UTF8.GetBytes(instance.@{field.Name}, new System.Span<byte>(text, capacity));");
    }
    managed.AppendLine("            default: return -1;\n        }\n    }\n}");
    File.WriteAllText(Path.Combine(args[1], "ScriptExports.g.cs"), managed.ToString());
    Console.WriteLine("GODOTCSX_EXPORT_GENERATION=PASS " + fields.Count);
    return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine("GODOTCSX_EXPORT_GENERATION=FAIL " + error.Message);
    return 1;
}
