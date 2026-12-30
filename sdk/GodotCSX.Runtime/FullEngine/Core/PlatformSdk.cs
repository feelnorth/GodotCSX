#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Tasks;

namespace Godot;

public enum VibrationStyle
{
    Light = 0,
    Medium = 1,
    Heavy = 2,
}

public sealed record SafeAreaInsets(float Left, float Top, float Right, float Bottom);

public sealed record PlatformInfo(
    string PlatformId,
    string Family,
    bool IsMock,
    string AppId,
    string HostVersion,
    int ScreenWidth,
    int ScreenHeight,
    float PixelRatio);

public sealed class PlatformLoginOptions
{
    public bool Force { get; set; }
    public int TimeoutMs { get; set; } = 15000;
}

public sealed record PlatformLoginResult(
    bool Success,
    string PlatformId,
    string Code,
    string AnonymousCode,
    string MockUserId,
    string Error);

public sealed record RewardedAdResult(
    bool Success,
    bool RewardGranted,
    string AdUnitId,
    double ElapsedMs,
    string Error);

public sealed class PlatformPaymentOrder
{
    public string OrderId { get; set; } = string.Empty;
    public string ProductId { get; set; } = string.Empty;
    public long AmountCents { get; set; }
    public string Currency { get; set; } = "CNY";
    public string Description { get; set; } = string.Empty;
}

public sealed record PlatformPaymentResult(
    bool Success,
    string OrderId,
    string ProductId,
    long AmountCents,
    string TransactionId,
    string Error);

public sealed class PlatformSharePayload
{
    public string Title { get; set; } = string.Empty;
    public string Query { get; set; } = string.Empty;
    public string ImageUrl { get; set; } = string.Empty;
}

public sealed record PlatformShareResult(
    bool Success,
    string Title,
    string Query,
    string Error);

public sealed class PlatformMockConfig
{
    public string PlatformId { get; set; } = "desktop-mock";
    public string Family { get; set; } = "desktop";
    public string AppId { get; set; } = "mock-app-0000";
    public string HostVersion { get; set; } = "1.1.0-mock";
    public int ScreenWidth { get; set; } = 1280;
    public int ScreenHeight { get; set; } = 720;
    public float PixelRatio { get; set; } = 1.0f;
    public SafeAreaInsets SafeArea { get; set; } = new(16f, 28f, 16f, 12f);
    public bool LoginSucceeds { get; set; } = true;
    public bool RewardedAdSucceeds { get; set; } = true;
    public bool RewardedAdGrantsReward { get; set; } = true;
    public int RewardedAdDelayMs { get; set; } = 10;
    public bool PaymentSucceeds { get; set; } = true;
    public bool ShareSucceeds { get; set; } = true;
    public bool LeaderboardSucceeds { get; set; } = true;
    public string MockUserId { get; set; } = "mock-player-001";
    public string MockLoginCode { get; set; } = "mock-auth-code-001";
}

public interface IPlatformSdkProvider
{
    string Name { get; }
    PlatformInfo GetPlatformInfo();
    SafeAreaInsets GetSafeAreaInsets();
    Task<PlatformLoginResult> LoginAsync(PlatformLoginOptions? options = null);
    Task<RewardedAdResult> ShowRewardedVideoAdAsync(string adUnitId);
    Task<PlatformPaymentResult> RequestPaymentAsync(PlatformPaymentOrder order);
    Task<PlatformShareResult> ShareAppMessageAsync(PlatformSharePayload payload);
    Task<bool> ReportLeaderboardScoreAsync(string boardId, long score, string? extraJson = null);
    bool VibrateShort(VibrationStyle style = VibrationStyle.Medium);
}

/// <summary>
/// Unified strongly-typed commercial platform SDK facade for GodotCSX Commercial v1.1.
/// Works identically across Desktop / Editor F5 / Standard Web H5 (deterministic Local Mock),
/// 13 domestic MiniGames &amp; QuickGames (zero-eval JavaScriptBridge.GetInterface host bridge),
/// and Android native (DisplayServer / Input / custom IPlatformSdkProvider).
/// Zero WASM rebuild required.
/// </summary>
public static class PlatformSdk
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private static PlatformMockConfig _mockConfig = CreateDefaultMockConfig();
    private static IPlatformSdkProvider? _customProvider;
    private static bool _envMockApplied;

    private static PlatformMockConfig CreateDefaultMockConfig()
    {
        string defaultPlatformId = OperatingSystem.IsBrowser()
            ? "web-h5-mock"
            : (OperatingSystem.IsAndroid() ? "android" : "desktop-mock");
        string defaultFamily = OperatingSystem.IsBrowser()
            ? "web"
            : (OperatingSystem.IsAndroid() ? "android" : "desktop");
        return new PlatformMockConfig
        {
            PlatformId = defaultPlatformId,
            Family = defaultFamily,
        };
    }

    public static void ConfigureMock(PlatformMockConfig config)
    {
        _mockConfig = config ?? CreateDefaultMockConfig();
        _envMockApplied = true;
    }

    public static PlatformMockConfig GetMockConfig()
    {
        EnsureEnvMockApplied();
        return _mockConfig;
    }

    public static void RegisterProvider(IPlatformSdkProvider? provider)
    {
        _customProvider = provider;
    }

    public static void ResetToDefault()
    {
        _customProvider = null;
        _mockConfig = CreateDefaultMockConfig();
        _envMockApplied = false;
    }

    public static string GetActiveProviderName() => ResolveProvider().Name;

    public static PlatformInfo GetPlatformInfo() => ResolveProvider().GetPlatformInfo();

    public static SafeAreaInsets GetSafeAreaInsets() => ResolveProvider().GetSafeAreaInsets();

    public static Task<PlatformLoginResult> LoginAsync(PlatformLoginOptions? options = null)
        => ResolveProvider().LoginAsync(options);

    public static Task<RewardedAdResult> ShowRewardedVideoAdAsync(string adUnitId)
        => ResolveProvider().ShowRewardedVideoAdAsync(adUnitId);

    public static Task<PlatformPaymentResult> RequestPaymentAsync(PlatformPaymentOrder order)
        => ResolveProvider().RequestPaymentAsync(order);

    public static Task<PlatformShareResult> ShareAppMessageAsync(PlatformSharePayload payload)
        => ResolveProvider().ShareAppMessageAsync(payload);

    public static Task<bool> ReportLeaderboardScoreAsync(string boardId, long score, string? extraJson = null)
        => ResolveProvider().ReportLeaderboardScoreAsync(boardId, score, extraJson);

    public static bool VibrateShort(VibrationStyle style = VibrationStyle.Medium)
        => ResolveProvider().VibrateShort(style);

    /// <summary>
    /// Returns raw host keyboard bridge statistics JSON on MiniGame hosts (e.g. Douyin PC tt.onKeyDown),
    /// or empty string when not running inside a MiniGame host bridge.
    /// </summary>
    public static string GetHostKeyboardStatsJson()
    {
        JavaScriptObject? bridge = TryGetJsPlatformBridge();
        if (bridge == null) return string.Empty;
        try
        {
            return bridge.Call("getKeyStatsJson").AsString();
        }
        catch
        {
            return string.Empty;
        }
    }

    private static IPlatformSdkProvider ResolveProvider()
    {
        EnsureEnvMockApplied();
        if (_customProvider != null)
        {
            return _customProvider;
        }

        if (OperatingSystem.IsBrowser())
        {
            JavaScriptObject? bridge = TryGetJsPlatformBridge();
            if (bridge != null)
            {
                return new MiniGameJsBridgeProvider(bridge);
            }
            return new LocalMockProvider(_mockConfig);
        }

        if (OperatingSystem.IsAndroid())
        {
            return new AndroidNativePlatformProvider(_mockConfig);
        }

        return new LocalMockProvider(_mockConfig);
    }

    private static JavaScriptObject? TryGetJsPlatformBridge()
    {
        if (!OperatingSystem.IsBrowser() || !GodotBridge.IsInitialized) return null;
        try
        {
            JavaScriptBridge js = JavaScriptBridge.Singleton;
            if (!js.IsNativeValid) return null;
            JavaScriptObject? proxy = js.GetInterface("__GodotCSXPlatformBridge");
            return proxy != null && proxy.IsNativeValid ? proxy : null;
        }
        catch
        {
            return null;
        }
    }

    private static void EnsureEnvMockApplied()
    {
        if (_envMockApplied) return;
        _envMockApplied = true;

        string? raw = System.Environment.GetEnvironmentVariable("GODOTCSX_PLATFORM_MOCK");
        if (string.IsNullOrWhiteSpace(raw))
        {
            try
            {
                string[] args = System.Environment.GetCommandLineArgs();
                const string prefix = "--platform-mock=";
                foreach (string a in args)
                {
                    if (a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        raw = a.Substring(prefix.Length);
                        break;
                    }
                }
            }
            catch { }
        }

        if (string.IsNullOrWhiteSpace(raw)) return;
        string trimmed = raw.Trim();
        if (trimmed.StartsWith("{", StringComparison.Ordinal))
        {
            try
            {
                PlatformMockConfig? parsed = JsonSerializer.Deserialize<PlatformMockConfig>(trimmed, JsonOpts);
                if (parsed != null) _mockConfig = parsed;
            }
            catch { }
            return;
        }

        // Support compact key=value pairs: e.g. "adGrant=false,platform=desktop-mock"
        foreach (string token in trimmed.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = token.IndexOf('=');
            if (eq <= 0) continue;
            string k = token.Substring(0, eq).Trim().ToLowerInvariant();
            string v = token.Substring(eq + 1).Trim();
            switch (k)
            {
                case "platform":
                case "platformid":
                    _mockConfig.PlatformId = v;
                    break;
                case "adgrant":
                case "rewardedadgrantsreward":
                    _mockConfig.RewardedAdGrantsReward = v.Equals("true", StringComparison.OrdinalIgnoreCase) || v == "1";
                    break;
                case "login":
                case "loginsucceeds":
                    _mockConfig.LoginSucceeds = v.Equals("true", StringComparison.OrdinalIgnoreCase) || v == "1";
                    break;
                case "payment":
                case "paymentsucceeds":
                    _mockConfig.PaymentSucceeds = v.Equals("true", StringComparison.OrdinalIgnoreCase) || v == "1";
                    break;
            }
        }
    }

    private sealed class LocalMockProvider : IPlatformSdkProvider
    {
        private readonly PlatformMockConfig _cfg;
        public string Name => "local-mock";

        public LocalMockProvider(PlatformMockConfig cfg) => _cfg = cfg;

        public PlatformInfo GetPlatformInfo()
        {
            int w = _cfg.ScreenWidth;
            int h = _cfg.ScreenHeight;
            if (GodotBridge.IsInitialized)
            {
                try
                {
                    DisplayServer ds = DisplayServer.Singleton;
                    if (ds.IsNativeValid)
                    {
                        Vector2I sz = ds.WindowGetSize(0);
                        if (sz.X > 0 && sz.Y > 0)
                        {
                            w = sz.X;
                            h = sz.Y;
                        }
                    }
                }
                catch { }
            }
            return new PlatformInfo(
                _cfg.PlatformId,
                _cfg.Family,
                true,
                _cfg.AppId,
                _cfg.HostVersion,
                w,
                h,
                _cfg.PixelRatio);
        }

        public SafeAreaInsets GetSafeAreaInsets() => _cfg.SafeArea;

        public async Task<PlatformLoginResult> LoginAsync(PlatformLoginOptions? options = null)
        {
            await Task.Delay(5);
            if (!_cfg.LoginSucceeds)
            {
                return new PlatformLoginResult(false, _cfg.PlatformId, string.Empty, string.Empty, string.Empty, "mock_login_denied");
            }
            return new PlatformLoginResult(
                true,
                _cfg.PlatformId,
                _cfg.MockLoginCode,
                "mock-anon-001",
                _cfg.MockUserId,
                string.Empty);
        }

        public async Task<RewardedAdResult> ShowRewardedVideoAdAsync(string adUnitId)
        {
            int delay = Math.Clamp(_cfg.RewardedAdDelayMs, 0, 2000);
            DateTime t0 = DateTime.UtcNow;
            if (delay > 0) await Task.Delay(delay);
            double elapsedMs = Math.Round((DateTime.UtcNow - t0).TotalMilliseconds, 2);

            if (!_cfg.RewardedAdSucceeds)
            {
                return new RewardedAdResult(false, false, adUnitId ?? string.Empty, elapsedMs, "mock_ad_load_failed");
            }

            bool abortByUnitId = !string.IsNullOrEmpty(adUnitId) &&
                                 adUnitId.Contains("abort", StringComparison.OrdinalIgnoreCase);
            bool granted = _cfg.RewardedAdGrantsReward && !abortByUnitId;
            return new RewardedAdResult(true, granted, adUnitId ?? string.Empty, elapsedMs, string.Empty);
        }

        public async Task<PlatformPaymentResult> RequestPaymentAsync(PlatformPaymentOrder order)
        {
            if (order == null) throw new ArgumentNullException(nameof(order));
            await Task.Delay(5);
            if (!_cfg.PaymentSucceeds)
            {
                return new PlatformPaymentResult(false, order.OrderId, order.ProductId, order.AmountCents, string.Empty, "mock_payment_cancelled");
            }
            return new PlatformPaymentResult(
                true,
                order.OrderId,
                order.ProductId,
                order.AmountCents,
                $"mock-tx-{order.OrderId}",
                string.Empty);
        }

        public async Task<PlatformShareResult> ShareAppMessageAsync(PlatformSharePayload payload)
        {
            if (payload == null) throw new ArgumentNullException(nameof(payload));
            await Task.Delay(5);
            if (!_cfg.ShareSucceeds)
            {
                return new PlatformShareResult(false, payload.Title, payload.Query, "mock_share_cancelled");
            }
            return new PlatformShareResult(true, payload.Title, payload.Query, string.Empty);
        }

        public async Task<bool> ReportLeaderboardScoreAsync(string boardId, long score, string? extraJson = null)
        {
            await Task.Delay(5);
            return _cfg.LeaderboardSucceeds;
        }

        public bool VibrateShort(VibrationStyle style = VibrationStyle.Medium)
        {
            return true;
        }
    }

    private sealed class AndroidNativePlatformProvider : IPlatformSdkProvider
    {
        private readonly LocalMockProvider _fallback;
        public string Name => "android-native";

        public AndroidNativePlatformProvider(PlatformMockConfig cfg)
        {
            _fallback = new LocalMockProvider(cfg);
        }

        public PlatformInfo GetPlatformInfo()
        {
            PlatformInfo baseInfo = _fallback.GetPlatformInfo();
            return baseInfo with { PlatformId = "android", Family = "android", IsMock = false };
        }

        public SafeAreaInsets GetSafeAreaInsets()
        {
            if (GodotBridge.IsInitialized)
            {
                try
                {
                    DisplayServer ds = DisplayServer.Singleton;
                    if (ds.IsNativeValid)
                    {
                        Rect2I safe = ds.GetDisplaySafeArea();
                        Vector2I win = ds.WindowGetSize(0);
                        if (win.X > 0 && win.Y > 0 && safe.Size.X > 0 && safe.Size.Y > 0)
                        {
                            float left = Math.Max(0, safe.Position.X);
                            float top = Math.Max(0, safe.Position.Y);
                            float right = Math.Max(0, win.X - (safe.Position.X + safe.Size.X));
                            float bottom = Math.Max(0, win.Y - (safe.Position.Y + safe.Size.Y));
                            return new SafeAreaInsets(left, top, right, bottom);
                        }
                    }
                }
                catch { }
            }
            return _fallback.GetSafeAreaInsets();
        }

        public Task<PlatformLoginResult> LoginAsync(PlatformLoginOptions? options = null) => _fallback.LoginAsync(options);
        public Task<RewardedAdResult> ShowRewardedVideoAdAsync(string adUnitId) => _fallback.ShowRewardedVideoAdAsync(adUnitId);
        public Task<PlatformPaymentResult> RequestPaymentAsync(PlatformPaymentOrder order) => _fallback.RequestPaymentAsync(order);
        public Task<PlatformShareResult> ShareAppMessageAsync(PlatformSharePayload payload) => _fallback.ShareAppMessageAsync(payload);
        public Task<bool> ReportLeaderboardScoreAsync(string boardId, long score, string? extraJson = null) => _fallback.ReportLeaderboardScoreAsync(boardId, score, extraJson);

        public bool VibrateShort(VibrationStyle style = VibrationStyle.Medium)
        {
            if (GodotBridge.IsInitialized)
            {
                try
                {
                    int ms = style switch
                    {
                        VibrationStyle.Light => 15,
                        VibrationStyle.Heavy => 45,
                        _ => 25,
                    };
                    Input.Singleton.VibrateHandheld(ms, -1.0f);
                    return true;
                }
                catch { }
            }
            return false;
        }
    }

    private sealed class MiniGameJsBridgeProvider : IPlatformSdkProvider
    {
        private readonly JavaScriptObject _bridge;
        public string Name => "minigame-js-bridge";

        public MiniGameJsBridgeProvider(JavaScriptObject bridge) => _bridge = bridge;

        public PlatformInfo GetPlatformInfo()
        {
            try
            {
                string json = _bridge.Call("getPlatformInfoJson").AsString();
                PlatformInfoDto? dto = JsonSerializer.Deserialize<PlatformInfoDto>(json, JsonOpts);
                if (dto != null && !string.IsNullOrEmpty(dto.PlatformId))
                {
                    return new PlatformInfo(
                        dto.PlatformId,
                        dto.Family ?? "minigame",
                        dto.IsMock,
                        dto.AppId ?? string.Empty,
                        dto.HostVersion ?? string.Empty,
                        dto.ScreenWidth,
                        dto.ScreenHeight,
                        dto.PixelRatio > 0 ? dto.PixelRatio : 1.0f);
                }
            }
            catch { }
            return new PlatformInfo("minigame", "minigame", false, string.Empty, string.Empty, 640, 360, 1.0f);
        }

        public SafeAreaInsets GetSafeAreaInsets()
        {
            try
            {
                string json = _bridge.Call("getSafeAreaJson").AsString();
                SafeAreaDto? dto = JsonSerializer.Deserialize<SafeAreaDto>(json, JsonOpts);
                if (dto != null)
                {
                    return new SafeAreaInsets(dto.Left, dto.Top, dto.Right, dto.Bottom);
                }
            }
            catch { }
            return new SafeAreaInsets(0f, 0f, 0f, 0f);
        }

        public async Task<PlatformLoginResult> LoginAsync(PlatformLoginOptions? options = null)
        {
            string payload = JsonSerializer.Serialize(new { force = options?.Force ?? false });
            string resJson = await InvokeAsyncTask("login", payload, options?.TimeoutMs ?? 15000);
            LoginDto? dto = TryDeserialize<LoginDto>(resJson);
            if (dto == null)
            {
                return new PlatformLoginResult(false, GetPlatformInfo().PlatformId, string.Empty, string.Empty, string.Empty, "bridge_login_timeout");
            }
            return new PlatformLoginResult(
                dto.Success,
                dto.PlatformId ?? GetPlatformInfo().PlatformId,
                dto.Code ?? string.Empty,
                dto.AnonymousCode ?? string.Empty,
                dto.MockUserId ?? string.Empty,
                dto.Error ?? string.Empty);
        }

        public async Task<RewardedAdResult> ShowRewardedVideoAdAsync(string adUnitId)
        {
            bool simulateAbort = !_mockConfig.RewardedAdGrantsReward ||
                                 (!string.IsNullOrEmpty(adUnitId) && adUnitId.Contains("abort", StringComparison.OrdinalIgnoreCase));
            string payload = JsonSerializer.Serialize(new { adUnitId = adUnitId ?? string.Empty, simulateAbort });
            string resJson = await InvokeAsyncTask("rewardedAd", payload, 30000);
            RewardedAdDto? dto = TryDeserialize<RewardedAdDto>(resJson);
            if (dto == null)
            {
                return new RewardedAdResult(false, false, adUnitId ?? string.Empty, 0, "bridge_ad_timeout");
            }
            return new RewardedAdResult(
                dto.Success,
                dto.RewardGranted,
                dto.AdUnitId ?? adUnitId ?? string.Empty,
                dto.ElapsedMs,
                dto.Error ?? string.Empty);
        }

        public async Task<PlatformPaymentResult> RequestPaymentAsync(PlatformPaymentOrder order)
        {
            if (order == null) throw new ArgumentNullException(nameof(order));
            string payload = JsonSerializer.Serialize(new
            {
                orderId = order.OrderId,
                productId = order.ProductId,
                amountCents = order.AmountCents,
                currency = order.Currency,
                description = order.Description,
            });
            string resJson = await InvokeAsyncTask("payment", payload, 30000);
            PaymentDto? dto = TryDeserialize<PaymentDto>(resJson);
            if (dto == null)
            {
                return new PlatformPaymentResult(false, order.OrderId, order.ProductId, order.AmountCents, string.Empty, "bridge_payment_timeout");
            }
            return new PlatformPaymentResult(
                dto.Success,
                dto.OrderId ?? order.OrderId,
                dto.ProductId ?? order.ProductId,
                dto.AmountCents,
                dto.TransactionId ?? string.Empty,
                dto.Error ?? string.Empty);
        }

        public async Task<PlatformShareResult> ShareAppMessageAsync(PlatformSharePayload payload)
        {
            if (payload == null) throw new ArgumentNullException(nameof(payload));
            string json = JsonSerializer.Serialize(new
            {
                title = payload.Title,
                query = payload.Query,
                imageUrl = payload.ImageUrl,
            });
            string resJson = await InvokeAsyncTask("share", json, 15000);
            ShareDto? dto = TryDeserialize<ShareDto>(resJson);
            if (dto == null)
            {
                return new PlatformShareResult(false, payload.Title, payload.Query, "bridge_share_timeout");
            }
            return new PlatformShareResult(dto.Success, dto.Title ?? payload.Title, dto.Query ?? payload.Query, dto.Error ?? string.Empty);
        }

        public async Task<bool> ReportLeaderboardScoreAsync(string boardId, long score, string? extraJson = null)
        {
            string json = JsonSerializer.Serialize(new { boardId, score, extraJson = extraJson ?? string.Empty });
            string resJson = await InvokeAsyncTask("leaderboard", json, 15000);
            SimpleBoolDto? dto = TryDeserialize<SimpleBoolDto>(resJson);
            return dto?.Success ?? false;
        }

        public bool VibrateShort(VibrationStyle style = VibrationStyle.Medium)
        {
            try
            {
                string s = style.ToString().ToLowerInvariant();
                return _bridge.Call("vibrateShort", s).AsBool();
            }
            catch
            {
                return false;
            }
        }

        private async Task<string> InvokeAsyncTask(string action, string payloadJson, int timeoutMs)
        {
            string taskId = _bridge.Call("beginTask", action, payloadJson).AsString();
            if (string.IsNullOrEmpty(taskId)) return string.Empty;

            int maxPolls = Math.Max(10, timeoutMs / 16);
            for (int i = 0; i < maxPolls; i++)
            {
                string result = _bridge.Call("pollTask", taskId).AsString();
                if (!string.IsNullOrEmpty(result)) return result;
                await Task.Delay(16);
            }
            return string.Empty;
        }

        private static T? TryDeserialize<T>(string json) where T : class
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            try { return JsonSerializer.Deserialize<T>(json, JsonOpts); }
            catch { return null; }
        }
    }

    private sealed class PlatformInfoDto
    {
        public string? PlatformId { get; set; }
        public string? Family { get; set; }
        public bool IsMock { get; set; }
        public string? AppId { get; set; }
        public string? HostVersion { get; set; }
        public int ScreenWidth { get; set; }
        public int ScreenHeight { get; set; }
        public float PixelRatio { get; set; }
    }

    private sealed class SafeAreaDto
    {
        public float Left { get; set; }
        public float Top { get; set; }
        public float Right { get; set; }
        public float Bottom { get; set; }
    }

    private sealed class LoginDto
    {
        public bool Success { get; set; }
        public string? PlatformId { get; set; }
        public string? Code { get; set; }
        public string? AnonymousCode { get; set; }
        public string? MockUserId { get; set; }
        public string? Error { get; set; }
    }

    private sealed class RewardedAdDto
    {
        public bool Success { get; set; }
        public bool RewardGranted { get; set; }
        public string? AdUnitId { get; set; }
        public double ElapsedMs { get; set; }
        public string? Error { get; set; }
    }

    private sealed class PaymentDto
    {
        public bool Success { get; set; }
        public string? OrderId { get; set; }
        public string? ProductId { get; set; }
        public long AmountCents { get; set; }
        public string? TransactionId { get; set; }
        public string? Error { get; set; }
    }

    private sealed class ShareDto
    {
        public bool Success { get; set; }
        public string? Title { get; set; }
        public string? Query { get; set; }
        public string? Error { get; set; }
    }

    private sealed class SimpleBoolDto
    {
        public bool Success { get; set; }
    }
}
