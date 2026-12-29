#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace Godot;

public sealed class HotUpdateSlotInfo
{
    [JsonPropertyName("version")]
    public string Version { get; set; } = string.Empty;

    [JsonPropertyName("versionCode")]
    public int VersionCode { get; set; }

    [JsonPropertyName("assemblyName")]
    public string AssemblyName { get; set; } = string.Empty;

    [JsonPropertyName("assemblyFile")]
    public string AssemblyFile { get; set; } = string.Empty;

    [JsonPropertyName("assemblySha256")]
    public string AssemblySha256 { get; set; } = string.Empty;

    [JsonPropertyName("assemblySizeMB")]
    public double AssemblySizeMB { get; set; }

    [JsonPropertyName("patchPckFile")]
    public string PatchPckFile { get; set; } = string.Empty;

    [JsonPropertyName("patchPckSha256")]
    public string PatchPckSha256 { get; set; } = string.Empty;

    [JsonPropertyName("patchPckSizeMB")]
    public double PatchPckSizeMB { get; set; }

    [JsonPropertyName("installedAtUtc")]
    public string InstalledAtUtc { get; set; } = string.Empty;
}

public sealed class HotUpdateState
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; set; } = 1;

    [JsonPropertyName("activeSlot")]
    public string ActiveSlot { get; set; } = string.Empty;

    [JsonPropertyName("lastHealthySlot")]
    public string LastHealthySlot { get; set; } = string.Empty;

    [JsonPropertyName("activeVersion")]
    public string ActiveVersion { get; set; } = "1.0.0";

    [JsonPropertyName("activeVersionCode")]
    public int ActiveVersionCode { get; set; } = 100;

    [JsonPropertyName("lastHealthyVersion")]
    public string LastHealthyVersion { get; set; } = "1.0.0";

    [JsonPropertyName("lastHealthyVersionCode")]
    public int LastHealthyVersionCode { get; set; } = 100;

    [JsonPropertyName("consecutiveBootFailures")]
    public int ConsecutiveBootFailures { get; set; }

    [JsonPropertyName("maxBootFailures")]
    public int MaxBootFailures { get; set; } = 3;

    [JsonPropertyName("healthy")]
    public bool Healthy { get; set; } = true;

    [JsonPropertyName("rolledBackFromVersion")]
    public string RolledBackFromVersion { get; set; } = string.Empty;

    [JsonPropertyName("rolledBackFromSlot")]
    public string RolledBackFromSlot { get; set; } = string.Empty;

    [JsonPropertyName("rollbackCount")]
    public int RollbackCount { get; set; }

    [JsonPropertyName("slotA")]
    public HotUpdateSlotInfo? SlotA { get; set; }

    [JsonPropertyName("slotB")]
    public HotUpdateSlotInfo? SlotB { get; set; }

    public HotUpdateSlotInfo? GetSlot(string slotName)
    {
        if (string.Equals(slotName, HotUpdate.SlotAName, StringComparison.Ordinal)) return SlotA;
        if (string.Equals(slotName, HotUpdate.SlotBName, StringComparison.Ordinal)) return SlotB;
        return null;
    }

    public void SetSlot(string slotName, HotUpdateSlotInfo? info)
    {
        if (string.Equals(slotName, HotUpdate.SlotAName, StringComparison.Ordinal)) SlotA = info;
        else if (string.Equals(slotName, HotUpdate.SlotBName, StringComparison.Ordinal)) SlotB = info;
    }
}

public sealed class HotUpdateManifest
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; set; } = 1;

    [JsonPropertyName("version")]
    public string Version { get; set; } = string.Empty;

    [JsonPropertyName("versionCode")]
    public int VersionCode { get; set; }

    [JsonPropertyName("assemblyName")]
    public string AssemblyName { get; set; } = string.Empty;

    [JsonPropertyName("assemblyFile")]
    public string AssemblyFile { get; set; } = string.Empty;

    [JsonPropertyName("assemblySha256")]
    public string AssemblySha256 { get; set; } = string.Empty;

    [JsonPropertyName("assemblySizeMB")]
    public double AssemblySizeMB { get; set; }

    [JsonPropertyName("patchPckFile")]
    public string? PatchPckFile { get; set; }

    [JsonPropertyName("patchPckSha256")]
    public string? PatchPckSha256 { get; set; }

    [JsonPropertyName("patchPckSizeMB")]
    public double PatchPckSizeMB { get; set; }

    [JsonPropertyName("minBaseVersion")]
    public string? MinBaseVersion { get; set; }

    [JsonPropertyName("createdAtUtc")]
    public string? CreatedAtUtc { get; set; }
}

public sealed class HotUpdateOptions
{
    public string ManifestUrl { get; set; } = string.Empty;
    public int MaxBootFailures { get; set; } = 3;
    public bool AllowDowngrade { get; set; }
    public string? RootDirectory { get; set; }
    public Func<string, CancellationToken, Task<byte[]>>? CustomFetcher { get; set; }
    public Node? HttpHostNode { get; set; }
}

public sealed class HotUpdateBootDecision
{
    public string ActiveSlot { get; set; } = string.Empty;
    public string ActiveVersion { get; set; } = "1.0.0";
    public int ActiveVersionCode { get; set; } = 100;
    public int ConsecutiveBootFailures { get; set; }
    public int MaxBootFailures { get; set; } = 3;
    public bool RolledBack { get; set; }
    public string RolledBackFromVersion { get; set; } = string.Empty;
    public string RolledBackFromSlot { get; set; } = string.Empty;
    public string ActiveAssemblyPath { get; set; } = string.Empty;
    public string ActivePatchPckPath { get; set; } = string.Empty;
}

public sealed class HotUpdateResult
{
    public bool Success { get; set; }
    public bool Updated { get; set; }
    public string Version { get; set; } = string.Empty;
    public int VersionCode { get; set; }
    public string TargetSlot { get; set; } = string.Empty;
    public bool Sha256Verified { get; set; }
    public bool PatchPckInstalled { get; set; }
    public string Error { get; set; } = string.Empty;
}

/// <summary>
/// Cross-platform dual-slot (slot-a / slot-b) C# assembly (.dll) + resource (.pck) hot-update system
/// with SHA-256 integrity checks, monotonic version enforcement, and automatic boot-crash rollback.
/// Works identically across Windows PC, Web (H5), WeChat MiniGame, and Android.
/// </summary>
public static class HotUpdate
{
    public const string SlotAName = "slot-a";
    public const string SlotBName = "slot-b";
    public const string StateFileName = "state.json";
    public const string DefaultUserResDir = "user://godotcsx_hotupdate";
    private const double BytesPerMB = 1048576.0;

    private sealed class FlexibleInt32Converter : JsonConverter<int>
    {
        public override int Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            if (reader.TokenType == JsonTokenType.Number)
            {
                if (reader.TryGetInt32(out int i)) return i;
                if (reader.TryGetDouble(out double d)) return (int)Math.Round(d);
            }
            if (reader.TokenType == JsonTokenType.String && int.TryParse(reader.GetString(), out int parsed))
            {
                return parsed;
            }
            return 0;
        }

        public override void Write(Utf8JsonWriter writer, int value, JsonSerializerOptions options)
        {
            writer.WriteNumberValue(value);
        }
    }

    private static readonly object SyncLock = new();
    private static readonly JsonSerializerOptions JsonOptions = CreateJsonOptions();

    private static JsonSerializerOptions CreateJsonOptions()
    {
        var opts = new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNameCaseInsensitive = true
        };
        opts.Converters.Add(new FlexibleInt32Converter());
        return opts;
    }
    private static HttpClient? _sharedHttpClient;

    private static HttpClient GetDesktopHttpClient()
    {
        return _sharedHttpClient ??= new HttpClient
        {
            Timeout = TimeSpan.FromSeconds(30)
        };
    }

    private static string? _rootOverride;
    private static int _downloadSeq;

    public static void SetRootDirectoryOverride(string? directoryPath)
    {
        lock (SyncLock)
        {
            _rootOverride = string.IsNullOrWhiteSpace(directoryPath) ? null : directoryPath;
        }
    }

    public static string ResolveRootDirectory(string? explicitRoot = null)
    {
        if (!string.IsNullOrWhiteSpace(explicitRoot))
        {
            Directory.CreateDirectory(explicitRoot);
            return explicitRoot;
        }

        lock (SyncLock)
        {
            if (!string.IsNullOrWhiteSpace(_rootOverride))
            {
                Directory.CreateDirectory(_rootOverride);
                return _rootOverride;
            }
        }

        string? envOverride = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_DIR");
        if (!string.IsNullOrWhiteSpace(envOverride))
        {
            Directory.CreateDirectory(envOverride);
            return envOverride;
        }

        if (GodotBridge.IsInitialized)
        {
            ProjectSettings? ps = ProjectSettings.Singleton;
            if (ps != null)
            {
                string globalized = ps.GlobalizePath(DefaultUserResDir);
                if (!string.IsNullOrWhiteSpace(globalized))
                {
                    Directory.CreateDirectory(globalized);
                    return globalized;
                }
            }
        }

        string fallback = Path.Combine(Path.GetTempPath(), "godotcsx_hotupdate");
        Directory.CreateDirectory(fallback);
        return fallback;
    }

    public static HotUpdateState GetState(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            return LoadStateUnsafe(root);
        }
    }

    public static string? GetActiveAssemblyPath(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);
            if (string.IsNullOrEmpty(state.ActiveSlot)) return null;
            HotUpdateSlotInfo? slot = state.GetSlot(state.ActiveSlot);
            if (slot == null || string.IsNullOrEmpty(slot.AssemblyFile)) return null;
            string full = Path.Combine(root, state.ActiveSlot, Path.GetFileName(slot.AssemblyFile));
            return File.Exists(full) ? full : null;
        }
    }

    public static string? GetActivePatchPckPath(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);
            if (string.IsNullOrEmpty(state.ActiveSlot)) return null;
            HotUpdateSlotInfo? slot = state.GetSlot(state.ActiveSlot);
            if (slot == null || string.IsNullOrEmpty(slot.PatchPckFile)) return null;
            string full = Path.Combine(root, state.ActiveSlot, Path.GetFileName(slot.PatchPckFile));
            return File.Exists(full) ? full : null;
        }
    }

    /// <summary>
    /// Increments consecutive boot failure count BEFORE loading the active slot's assembly.
    /// If consecutive failures have reached maxFailures, atomically rolls back to the last healthy slot (or base res://).
    /// </summary>
    public static HotUpdateBootDecision BeginBootAttempt(int maxFailures = 3, string? rootDirectory = null)
    {
        if (maxFailures < 1) maxFailures = 1;

        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);
            state.MaxBootFailures = maxFailures;

            bool rolledBack = false;
            string rolledFromVer = string.Empty;
            string rolledFromSlot = string.Empty;

            if (!string.IsNullOrEmpty(state.ActiveSlot))
            {
                if (state.ConsecutiveBootFailures >= maxFailures)
                {
                    rolledFromVer = state.ActiveVersion;
                    rolledFromSlot = state.ActiveSlot;
                    ApplyRollbackOnState(state, root);
                    rolledBack = true;
                }
                else
                {
                    state.ConsecutiveBootFailures++;
                    SaveStateAtomicUnsafe(root, state);
                }
            }

            string activeAsm = string.Empty;
            string activePck = string.Empty;
            if (!string.IsNullOrEmpty(state.ActiveSlot))
            {
                HotUpdateSlotInfo? slot = state.GetSlot(state.ActiveSlot);
                if (slot != null)
                {
                    if (!string.IsNullOrEmpty(slot.AssemblyFile))
                    {
                        string p = Path.Combine(root, state.ActiveSlot, Path.GetFileName(slot.AssemblyFile));
                        if (File.Exists(p)) activeAsm = p;
                    }
                    if (!string.IsNullOrEmpty(slot.PatchPckFile))
                    {
                        string p = Path.Combine(root, state.ActiveSlot, Path.GetFileName(slot.PatchPckFile));
                        if (File.Exists(p)) activePck = p;
                    }
                }
            }

            return new HotUpdateBootDecision
            {
                ActiveSlot = state.ActiveSlot,
                ActiveVersion = state.ActiveVersion,
                ActiveVersionCode = state.ActiveVersionCode,
                ConsecutiveBootFailures = state.ConsecutiveBootFailures,
                MaxBootFailures = maxFailures,
                RolledBack = rolledBack,
                RolledBackFromVersion = rolledFromVer,
                RolledBackFromSlot = rolledFromSlot,
                ActiveAssemblyPath = activeAsm,
                ActivePatchPckPath = activePck
            };
        }
    }

    /// <summary>
    /// Marks the currently active slot healthy after first-frame stabilization, clearing the boot failure counter.
    /// </summary>
    public static HotUpdateState MarkBootHealthy(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);
            state.ConsecutiveBootFailures = 0;
            state.Healthy = true;
            state.LastHealthySlot = state.ActiveSlot;
            state.LastHealthyVersion = state.ActiveVersion;
            state.LastHealthyVersionCode = state.ActiveVersionCode;
            SaveStateAtomicUnsafe(root, state);
            return state;
        }
    }

    /// <summary>
    /// Explicitly rolls back from the active slot to the last healthy slot (or base res:// package).
    /// </summary>
    public static HotUpdateState Rollback(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);
            ApplyRollbackOnState(state, root);
            return state;
        }
    }

    /// <summary>
    /// Mounts the active slot's optional patch.pck via ProjectSettings.LoadResourcePack if present.
    /// </summary>
    public static bool MountActivePatchPck(string? rootDirectory = null)
    {
        string? pckPath = GetActivePatchPckPath(rootDirectory);
        if (string.IsNullOrEmpty(pckPath) || !GodotBridge.IsInitialized) return false;
        ProjectSettings? ps = ProjectSettings.Singleton;
        return ps != null && ps.LoadResourcePack(pckPath, true, 0);
    }

    /// <summary>
    /// Validates and installs a hot-update package into the inactive slot, then atomically switches activeSlot.
    /// </summary>
    public static HotUpdateResult ApplyPackage(
        string manifestJson,
        byte[] assemblyBytes,
        byte[]? patchPckBytes = null,
        bool allowDowngrade = false,
        int maxBootFailures = 3,
        string? rootDirectory = null)
    {
        if (string.IsNullOrWhiteSpace(manifestJson))
        {
            return Fail("Manifest JSON is empty.");
        }
        if (assemblyBytes == null || assemblyBytes.Length == 0)
        {
            return Fail("Assembly payload bytes are empty.");
        }

        HotUpdateManifest? manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<HotUpdateManifest>(manifestJson, JsonOptions);
        }
        catch (Exception ex)
        {
            return Fail($"Invalid manifest JSON: {ex.Message}");
        }

        if (manifest == null || string.IsNullOrWhiteSpace(manifest.Version) || manifest.VersionCode <= 0)
        {
            return Fail("Manifest is missing required version or positive versionCode.");
        }
        if (string.IsNullOrWhiteSpace(manifest.AssemblyFile) || string.IsNullOrWhiteSpace(manifest.AssemblySha256))
        {
            return Fail("Manifest is missing assemblyFile or assemblySha256.");
        }

        string safeAsmFile = Path.GetFileName(manifest.AssemblyFile);
        if (!safeAsmFile.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
        {
            return Fail($"Invalid assemblyFile name: {manifest.AssemblyFile}");
        }

        string actualAsmSha = ComputeSha256Hex(assemblyBytes);
        string expectedAsmSha = manifest.AssemblySha256.Trim().ToLowerInvariant();
        if (!string.Equals(actualAsmSha, expectedAsmSha, StringComparison.Ordinal))
        {
            return Fail($"Assembly SHA-256 mismatch: expected {expectedAsmSha}, got {actualAsmSha}.");
        }

        bool hasPatchPck = !string.IsNullOrWhiteSpace(manifest.PatchPckFile);
        string safePckFile = string.Empty;
        string expectedPckSha = string.Empty;
        if (hasPatchPck)
        {
            safePckFile = Path.GetFileName(manifest.PatchPckFile!);
            if (!safePckFile.EndsWith(".pck", StringComparison.OrdinalIgnoreCase))
            {
                return Fail($"Invalid patchPckFile name: {manifest.PatchPckFile}");
            }
            if (patchPckBytes == null || patchPckBytes.Length == 0)
            {
                return Fail("Manifest declares patchPckFile, but patchPckBytes is empty.");
            }
            if (string.IsNullOrWhiteSpace(manifest.PatchPckSha256))
            {
                return Fail("Manifest declares patchPckFile without patchPckSha256.");
            }
            expectedPckSha = manifest.PatchPckSha256.Trim().ToLowerInvariant();
            string actualPckSha = ComputeSha256Hex(patchPckBytes);
            if (!string.Equals(actualPckSha, expectedPckSha, StringComparison.Ordinal))
            {
                return Fail($"Patch PCK SHA-256 mismatch: expected {expectedPckSha}, got {actualPckSha}.");
            }
        }

        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            HotUpdateState state = LoadStateUnsafe(root);

            if (!allowDowngrade && manifest.VersionCode <= state.ActiveVersionCode)
            {
                if (manifest.VersionCode == state.ActiveVersionCode &&
                    string.Equals(manifest.Version, state.ActiveVersion, StringComparison.Ordinal))
                {
                    return new HotUpdateResult
                    {
                        Success = true,
                        Updated = false,
                        Version = state.ActiveVersion,
                        VersionCode = state.ActiveVersionCode,
                        TargetSlot = state.ActiveSlot,
                        Sha256Verified = true
                    };
                }
                return Fail($"Monotonic version check failed: incoming versionCode {manifest.VersionCode} <= current {state.ActiveVersionCode}.");
            }

            string targetSlot = string.Equals(state.ActiveSlot, SlotAName, StringComparison.Ordinal)
                ? SlotBName
                : SlotAName;

            string slotDir = Path.Combine(root, targetSlot);
            Directory.CreateDirectory(slotDir);

            string asmDst = Path.Combine(slotDir, safeAsmFile);
            WriteBytesAtomicUnsafe(asmDst, assemblyBytes);

            if (hasPatchPck && patchPckBytes != null)
            {
                string pckDst = Path.Combine(slotDir, safePckFile);
                WriteBytesAtomicUnsafe(pckDst, patchPckBytes);
            }

            string manifestDst = Path.Combine(slotDir, "hotupdate.manifest.json");
            WriteTextAtomicUnsafe(manifestDst, manifestJson);

            var slotInfo = new HotUpdateSlotInfo
            {
                Version = manifest.Version,
                VersionCode = manifest.VersionCode,
                AssemblyName = string.IsNullOrWhiteSpace(manifest.AssemblyName)
                    ? Path.GetFileNameWithoutExtension(safeAsmFile)
                    : manifest.AssemblyName,
                AssemblyFile = safeAsmFile,
                AssemblySha256 = actualAsmSha,
                AssemblySizeMB = Math.Round(assemblyBytes.Length / BytesPerMB, 4),
                PatchPckFile = safePckFile,
                PatchPckSha256 = expectedPckSha,
                PatchPckSizeMB = patchPckBytes != null ? Math.Round(patchPckBytes.Length / BytesPerMB, 4) : 0.0,
                InstalledAtUtc = DateTime.UtcNow.ToString("O")
            };

            // Preserve the current healthy slot before switching activeSlot so rollback always has a safe target.
            if (state.Healthy)
            {
                state.LastHealthySlot = state.ActiveSlot;
                state.LastHealthyVersion = state.ActiveVersion;
                state.LastHealthyVersionCode = state.ActiveVersionCode;
            }

            state.SetSlot(targetSlot, slotInfo);
            state.ActiveSlot = targetSlot;
            state.ActiveVersion = manifest.Version;
            state.ActiveVersionCode = manifest.VersionCode;
            state.ConsecutiveBootFailures = 0;
            state.MaxBootFailures = Math.Max(1, maxBootFailures);
            state.Healthy = false;
            SaveStateAtomicUnsafe(root, state);

            return new HotUpdateResult
            {
                Success = true,
                Updated = true,
                Version = manifest.Version,
                VersionCode = manifest.VersionCode,
                TargetSlot = targetSlot,
                Sha256Verified = true,
                PatchPckInstalled = hasPatchPck
            };
        }
    }

    /// <summary>
    /// Downloads hotupdate.manifest.json + assembly (.dll) + optional patch (.pck), verifies SHA-256 & monotonic version,
    /// writes into the inactive slot, and atomically updates state.json.
    /// </summary>
    public static async Task<HotUpdateResult> CheckAndUpdateAsync(HotUpdateOptions options, CancellationToken cancellationToken = default)
    {
        if (options == null || string.IsNullOrWhiteSpace(options.ManifestUrl))
        {
            return Fail("HotUpdateOptions.ManifestUrl is required.");
        }

        try
        {
            byte[] manifestBytes = await FetchBytesAsync(options.ManifestUrl, options, cancellationToken);
            string manifestJson = Encoding.UTF8.GetString(manifestBytes);
            if (manifestJson.Length > 0 && manifestJson[0] == '\uFEFF')
            {
                manifestJson = manifestJson.Substring(1);
            }

            HotUpdateManifest? manifest = JsonSerializer.Deserialize<HotUpdateManifest>(manifestJson, JsonOptions);
            if (manifest == null || string.IsNullOrWhiteSpace(manifest.AssemblyFile))
            {
                return Fail("Invalid hotupdate.manifest.json payload.");
            }

            HotUpdateState current = GetState(options.RootDirectory);
            if (!options.AllowDowngrade && manifest.VersionCode <= current.ActiveVersionCode)
            {
                if (manifest.VersionCode == current.ActiveVersionCode &&
                    string.Equals(manifest.Version, current.ActiveVersion, StringComparison.Ordinal))
                {
                    return new HotUpdateResult
                    {
                        Success = true,
                        Updated = false,
                        Version = current.ActiveVersion,
                        VersionCode = current.ActiveVersionCode,
                        TargetSlot = current.ActiveSlot,
                        Sha256Verified = true
                    };
                }
                return Fail($"Monotonic version check rejected versionCode {manifest.VersionCode} <= {current.ActiveVersionCode}.");
            }

            string asmUrl = ResolveRelativeUrl(options.ManifestUrl, manifest.AssemblyFile);
            byte[] asmBytes = await FetchBytesAsync(asmUrl, options, cancellationToken);

            byte[]? pckBytes = null;
            if (!string.IsNullOrWhiteSpace(manifest.PatchPckFile))
            {
                string pckUrl = ResolveRelativeUrl(options.ManifestUrl, manifest.PatchPckFile!);
                pckBytes = await FetchBytesAsync(pckUrl, options, cancellationToken);
            }

            return ApplyPackage(
                manifestJson,
                asmBytes,
                pckBytes,
                options.AllowDowngrade,
                options.MaxBootFailures,
                options.RootDirectory);
        }
        catch (Exception ex)
        {
            return Fail($"CheckAndUpdateAsync failed: {ex.Message}");
        }
    }

    public static void ClearAll(string? rootDirectory = null)
    {
        lock (SyncLock)
        {
            string root = ResolveRootDirectory(rootDirectory);
            if (Directory.Exists(root))
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
            Directory.CreateDirectory(root);
        }
    }

    private static async Task<byte[]> FetchBytesAsync(string url, HotUpdateOptions options, CancellationToken ct)
    {
        if (options.CustomFetcher != null)
        {
            return await options.CustomFetcher(url, ct);
        }

        if (url.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            Uri uri = new(url);
            return File.ReadAllBytes(uri.LocalPath);
        }

        if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return File.ReadAllBytes(url);
        }

        if ((OperatingSystem.IsBrowser() || OperatingSystem.IsAndroid()) && GodotBridge.IsInitialized)
        {
            return await FetchViaGodotHttpRequestAsync(url, options, ct);
        }

        using HttpResponseMessage resp = await GetDesktopHttpClient().GetAsync(url, ct);
        resp.EnsureSuccessStatusCode();
        return await resp.Content.ReadAsByteArrayAsync(ct);
    }

    private static async Task<byte[]> FetchViaGodotHttpRequestAsync(string url, HotUpdateOptions options, CancellationToken ct)
    {
        Node? parent = options.HttpHostNode;
        if (parent == null)
        {
            SceneTree? tree = Engine.Singleton?.GetMainLoop() as SceneTree;
            parent = tree?.Root;
        }
        if (parent == null)
        {
            throw new InvalidOperationException("No active SceneTree root available for browser/WeChat HTTPRequest.");
        }

        string rootDir = ResolveRootDirectory(options.RootDirectory);
        int seq = Interlocked.Increment(ref _downloadSeq);
        string tmpFileName = $"_dl_{seq}.tmp";
        string tmpResPath = $"{DefaultUserResDir}/{tmpFileName}";
        string tmpFsPath = Path.Combine(rootDir, tmpFileName);

        HTTPRequest req = new();
        req.DownloadFile = tmpResPath;
        parent.AddChild(req);
        try
        {
            Error startErr = req.Request(url, null, HTTPClient.Method.Get, string.Empty);
            if (startErr != Error.Ok)
            {
                throw new InvalidOperationException($"HTTPRequest.Request failed with Error.{startErr} for {url}");
            }

            Variant[] args = await parent.ToSignal(req, "request_completed");
            ct.ThrowIfCancellationRequested();

            int result = args.Length > 0 ? args[0].AsInt32() : -1;
            int statusCode = args.Length > 1 ? args[1].AsInt32() : 0;
            if (result != (int)HTTPRequest.Result.Success || statusCode < 200 || statusCode >= 300)
            {
                throw new InvalidOperationException($"HTTPRequest failed for {url}: result={result}, status={statusCode}");
            }

            if (!File.Exists(tmpFsPath))
            {
                throw new IOException($"HTTPRequest did not produce downloaded file: {tmpFsPath}");
            }
            return File.ReadAllBytes(tmpFsPath);
        }
        finally
        {
            try { if (File.Exists(tmpFsPath)) File.Delete(tmpFsPath); } catch { }
            try { parent.RemoveChild(req); } catch { }
            try { req.QueueFree(); } catch { }
        }
    }

    private static string ResolveRelativeUrl(string manifestUrl, string relativeFile)
    {
        if (relativeFile.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            relativeFile.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            relativeFile.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            return relativeFile;
        }

        if (Uri.TryCreate(manifestUrl, UriKind.Absolute, out Uri? baseUri) &&
            (baseUri.Scheme == Uri.UriSchemeHttp || baseUri.Scheme == Uri.UriSchemeHttps || baseUri.Scheme == Uri.UriSchemeFile))
        {
            return new Uri(baseUri, relativeFile).ToString();
        }

        string dir = Path.GetDirectoryName(manifestUrl) ?? string.Empty;
        return Path.Combine(dir, relativeFile);
    }

    private static void ApplyRollbackOnState(HotUpdateState state, string root)
    {
        string failedSlot = state.ActiveSlot;
        string failedVersion = state.ActiveVersion;

        string targetSlot = state.LastHealthySlot;
        string targetVersion = state.LastHealthyVersion;
        int targetVersionCode = state.LastHealthyVersionCode;

        // Prevent rolling back into the same failing slot; fall back to base package (res://) instead.
        if (string.Equals(targetSlot, failedSlot, StringComparison.Ordinal))
        {
            targetSlot = string.Empty;
            targetVersion = "1.0.0";
            targetVersionCode = 100;
        }

        // Verify target slot files actually exist if rolling back to a non-base slot.
        if (!string.IsNullOrEmpty(targetSlot))
        {
            HotUpdateSlotInfo? slot = state.GetSlot(targetSlot);
            string? asmPath = slot != null && !string.IsNullOrEmpty(slot.AssemblyFile)
                ? Path.Combine(root, targetSlot, Path.GetFileName(slot.AssemblyFile))
                : null;
            if (asmPath == null || !File.Exists(asmPath))
            {
                targetSlot = string.Empty;
                targetVersion = "1.0.0";
                targetVersionCode = 100;
            }
        }

        state.ActiveSlot = targetSlot;
        state.ActiveVersion = string.IsNullOrEmpty(targetVersion) ? "1.0.0" : targetVersion;
        state.ActiveVersionCode = targetVersionCode > 0 ? targetVersionCode : 100;
        state.ConsecutiveBootFailures = 0;
        state.Healthy = true;
        state.RolledBackFromSlot = failedSlot;
        state.RolledBackFromVersion = failedVersion;
        state.RollbackCount++;
        SaveStateAtomicUnsafe(root, state);
    }

    private static HotUpdateState LoadStateUnsafe(string root)
    {
        string path = Path.Combine(root, StateFileName);
        if (!File.Exists(path))
        {
            return new HotUpdateState();
        }
        try
        {
            string json = File.ReadAllText(path, Encoding.UTF8);
            HotUpdateState? parsed = JsonSerializer.Deserialize<HotUpdateState>(json, JsonOptions);
            return parsed ?? new HotUpdateState();
        }
        catch
        {
            return new HotUpdateState();
        }
    }

    private static void SaveStateAtomicUnsafe(string root, HotUpdateState state)
    {
        Directory.CreateDirectory(root);
        string json = JsonSerializer.Serialize(state, JsonOptions);
        WriteTextAtomicUnsafe(Path.Combine(root, StateFileName), json);
    }

    private static void WriteTextAtomicUnsafe(string path, string content)
    {
        WriteBytesAtomicUnsafe(path, new UTF8Encoding(false).GetBytes(content));
    }

    private static void WriteBytesAtomicUnsafe(string path, byte[] bytes)
    {
        string? dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }
        string tmp = path + ".tmp";
        File.WriteAllBytes(tmp, bytes);
        if (File.Exists(path))
        {
            File.Delete(path);
        }
        File.Move(tmp, path);
    }

    private static HotUpdateResult Fail(string error) => new()
    {
        Success = false,
        Updated = false,
        Error = error
    };

    /// <summary>
    /// Pure managed RFC 6234 SHA-256 implementation (zero platform crypto / SubtleCrypto dependencies;
    /// guaranteed identical across Windows PC, Web H5, WeChat MiniGame, and Android).
    /// </summary>
    public static string ComputeSha256Hex(ReadOnlySpan<byte> data)
    {
        uint h0 = 0x6a09e667u, h1 = 0xbb67ae85u, h2 = 0x3c6ef372u, h3 = 0xa54ff53au;
        uint h4 = 0x510e527fu, h5 = 0x9b05688cu, h6 = 0x1f83d9abu, h7 = 0x5be0cd19u;

        ReadOnlySpan<uint> k = stackalloc uint[64]
        {
            0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
            0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
            0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
            0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
            0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
            0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
            0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
            0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
        };

        int len = data.Length;
        ulong bitLen = (ulong)len * 8UL;
        int paddedLen = ((len + 9 + 63) / 64) * 64;
        Span<uint> w = stackalloc uint[64];
        Span<byte> block = stackalloc byte[64];

        for (int offset = 0; offset < paddedLen; offset += 64)
        {
            block.Clear();
            for (int i = 0; i < 64; i++)
            {
                int idx = offset + i;
                if (idx < len)
                {
                    block[i] = data[idx];
                }
                else if (idx == len)
                {
                    block[i] = 0x80;
                }
                else if (idx >= paddedLen - 8)
                {
                    int shift = (paddedLen - 1 - idx) * 8;
                    block[i] = (byte)((bitLen >> shift) & 0xFF);
                }
            }

            for (int i = 0; i < 16; i++)
            {
                int j = i * 4;
                w[i] = ((uint)block[j] << 24) | ((uint)block[j + 1] << 16) | ((uint)block[j + 2] << 8) | block[j + 3];
            }
            for (int i = 16; i < 64; i++)
            {
                uint s0 = RotR(w[i - 15], 7) ^ RotR(w[i - 15], 18) ^ (w[i - 15] >> 3);
                uint s1 = RotR(w[i - 2], 17) ^ RotR(w[i - 2], 19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16] + s0 + w[i - 7] + s1;
            }

            uint a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
            for (int i = 0; i < 64; i++)
            {
                uint S1 = RotR(e, 6) ^ RotR(e, 11) ^ RotR(e, 25);
                uint ch = (e & f) ^ (~e & g);
                uint temp1 = h + S1 + ch + k[i] + w[i];
                uint S0 = RotR(a, 2) ^ RotR(a, 13) ^ RotR(a, 22);
                uint maj = (a & b) ^ (a & c) ^ (b & c);
                uint temp2 = S0 + maj;

                h = g;
                g = f;
                f = e;
                e = d + temp1;
                d = c;
                c = b;
                b = a;
                a = temp1 + temp2;
            }

            h0 += a; h1 += b; h2 += c; h3 += d;
            h4 += e; h5 += f; h6 += g; h7 += h;
        }

        Span<uint> digest = stackalloc uint[8] { h0, h1, h2, h3, h4, h5, h6, h7 };
        char[] hex = new char[64];
        const string HexChars = "0123456789abcdef";
        for (int i = 0; i < 8; i++)
        {
            uint v = digest[i];
            for (int n = 0; n < 8; n++)
            {
                hex[i * 8 + n] = HexChars[(int)((v >> (28 - n * 4)) & 0xFu)];
            }
        }
        return new string(hex);
    }

    private static uint RotR(uint x, int bits) => (x >> bits) | (x << (32 - bits));
}
