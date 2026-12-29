using System;
using Godot;

namespace GodotCSX.Stage0;

// Commercial 2D UI + Gameplay Showcase Script (STAGE2-001)
// Zero try/catch/finally/using/foreach so 100% of methods strip to 0.000 MB executable IL under aot-strip.
internal sealed class CommercialUiShowcaseNode : ControlScript
{
    [Export] public int TargetLevel = 1;
    [Export] public bool AutoPlaySfx = false;
    [Export] public float UiZoom = 1.0f;
    [Export] public string BannerTitle = "default-ui";
    [Export] public Vector2 SpawnOffset = new Vector2(12.5f, -8.0f);
    [Export] public Color BadgeColor = new Color(0.25f, 0.75f, 1.0f, 1.0f);

    private bool _initialized;
    private bool _ready;
    private bool _suiteEmitted;
    private int _buttonPressCount;
    private int _timerTimeoutCount;
    private int _pointerEventCount;
    private PointerPhase _lastPointerPhase;
    private Vector2 _lastPointerPos;
    private Timer? _timerNode;
    private Callable? _timerCallable;
    private bool _timerConnected;

    public CommercialUiShowcaseNode(nint owner) : base(owner) { }

    protected override void OnDisposing()
    {
        if (_timerCallable != null)
        {
            if (_timerConnected && _timerNode != null && !IsDisposed)
            {
                DisconnectNodeSignal(_timerNode, "timeout", _timerCallable);
                _timerConnected = false;
            }
            _timerCallable.Dispose();
            _timerCallable = null;
        }
        _timerNode = null;
    }

    private static bool Near(float a, float b, float eps = 0.001f) => MathF.Abs(a - b) <= eps;
    private static bool NearD(double a, double b, double eps = 0.001) => Math.Abs(a - b) <= eps;

    private static bool ColorNear(Color a, Color b) =>
        Near(a.R, b.R) && Near(a.G, b.G) && Near(a.B, b.B) && Near(a.A, b.A);

    public override void _Init()
    {
        if (_initialized || TargetLevel != 1 || AutoPlaySfx || !Near(UiZoom, 1.0f) ||
            BannerTitle != "default-ui" ||
            !Near(SpawnOffset.X, 12.5f) || !Near(SpawnOffset.Y, -8.0f) ||
            !ColorNear(BadgeColor, new Color(0.25f, 0.75f, 1.0f, 1.0f)))
        {
            throw new InvalidOperationException(
                $"CommercialUiShowcaseNode init defaults invalid: level={TargetLevel}, sfx={AutoPlaySfx}, zoom={UiZoom}, title={BannerTitle}, offset={SpawnOffset}, color={BadgeColor}");
        }
        _initialized = true;
    }

    private void OnActionButtonPressed()
    {
        _buttonPressCount++;
    }

    public override void _OnPointerInput(PointerInputEvent pointerEvent)
    {
        _pointerEventCount++;
        _lastPointerPhase = pointerEvent.Phase;
        _lastPointerPos = pointerEvent.Position;
    }

    private void OnShowcaseTimerTimeout()
    {
        _timerTimeoutCount++;
        if (_timerNode != null && _timerCallable != null && _timerConnected)
        {
            DisconnectNodeSignal(_timerNode, "timeout", _timerCallable);
            _timerConnected = false;
            _timerCallable.Dispose();
            _timerCallable = null;
        }
        if (!_suiteEmitted && _timerNode != null)
        {
            if (!_timerNode.IsStopped())
                throw new InvalidOperationException("One-shot ShowcaseTimer expected IsStopped() == true after timeout.");

            // Verify unified cross-platform pointer dispatcher end-to-end (zero alloc path when idle).
            RegisterPointerInput();
            PointerInputDispatcher.Dispatch((int)PointerPhase.Start, 0, 120.5, 240.25);
            PointerInputDispatcher.Dispatch((int)PointerPhase.Move, 0, 136.5, 250.25);
            PointerInputDispatcher.Dispatch((int)PointerPhase.End, 0, 136.5, 250.25);
            UnregisterPointerInput();
            if (_pointerEventCount != 3 || _lastPointerPhase != PointerPhase.End ||
                !Near(_lastPointerPos.X, 136.5f) || !Near(_lastPointerPos.Y, 250.25f))
            {
                throw new InvalidOperationException(
                    $"PointerInputDispatcher check failed: count={_pointerEventCount}, phase={_lastPointerPhase}, pos={_lastPointerPos}");
            }

            _suiteEmitted = true;
            Console.WriteLine(
                $"GODOTCSX_STAGE2_001_SUITE=PASS controls=14 type_safety=true exports=6 timer_callbacks={_timerTimeoutCount} button_callbacks={_buttonPressCount} pointer_events={_pointerEventCount}");
        }
    }

    public override void _Ready()
    {
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "CommercialShowcase")
            throw new InvalidOperationException("CommercialUiShowcaseNode ready lifecycle state is invalid.");

        // 1. Verify all 6 Inspector-saved [Export] types (including Vector2 & Color).
        if (TargetLevel != 7 || !AutoPlaySfx || !Near(UiZoom, 1.5f) ||
            BannerTitle != "商业UI-测试-🚀" ||
            !Near(SpawnOffset.X, 48.25f) || !Near(SpawnOffset.Y, -16.5f) ||
            !ColorNear(BadgeColor, new Color(0.9f, 0.35f, 0.15f, 0.85f)))
        {
            throw new InvalidOperationException(
                $"CommercialUiShowcaseNode export restore mismatch: level={TargetLevel}, sfx={AutoPlaySfx}, zoom={UiZoom}, title={BannerTitle}, offset={SpawnOffset}, color={BadgeColor}");
        }

        // 2. Verify zero-allocation math & geometry value types.
        Vector2 v1 = new(3f, 4f);
        Vector2 v2 = new(6f, 8f);
        Vector2 vSum = v1 + v2;
        Vector2 vDiff = v2 - v1;
        Vector2 vScaled = v1 * 2f;
        Vector2 vNorm = v1.Normalized();
        Vector2 vLerp = Vector2.Zero.Lerp(v2, 0.5f);
        Vector2I vi = new Vector2I(4, 9) + Vector2I.One;
        Rect2 r1 = new(10f, 20f, 30f, 40f);
        Rect2 r2 = new(35f, 50f, 10f, 10f);
        Rect2 rTouch = new(40f, 20f, 10f, 10f);
        if (!Near(v1.Length(), 5f) || !Near(vNorm.X, 0.6f) || !Near(vNorm.Y, 0.8f) ||
            !Near(v1.DistanceTo(v2), 5f) || vSum != new Vector2(9f, 12f) ||
            vDiff != v1 || vScaled != v2 || vLerp != v1 ||
            vi != new Vector2I(5, 10) ||
            !r1.HasPoint(new Vector2(20f, 30f)) || r1.HasPoint(new Vector2(40f, 60f)) ||
            !r1.Intersects(r2) || r1.Intersects(rTouch, false) || !r1.Intersects(rTouch, true))
        {
            throw new InvalidOperationException("Commercial 2D Vector2/Vector2I/Rect2 math verification failed.");
        }

        // 3. Type-safe node lookups: positive hits + strict ClassDB incompatibility rejection.
        if (!HasNode("TitleLabel") || !HasNode("OverlayLayer/HeroSprite") || HasNode("MissingPath/None"))
            throw new InvalidOperationException("HasNode verification failed.");

        Label? titleLabel = GetLabel("TitleLabel");
        Control? asControl = GetControl("TitleLabel");
        Button? actionButton = GetButton("ActionButton");
        BaseButton? asBaseButton = GetBaseButton("ActionButton");
        CheckBox? audioToggle = GetCheckBox("AudioToggle");
        TextureButton? iconButton = GetTextureButton("IconButton");
        TextureRect? iconPreview = GetTextureRect("IconPreview");
        ProgressBar? healthBar = GetProgressBar("HealthBar");
        Godot.Range? asRange = GetRange("HealthBar");
        HSlider? volumeSlider = GetHSlider("VolumeSlider");
        ColorRect? tintPanel = GetColorRect("TintPanel");
        Panel? cardPanel = GetPanel("CardPanel");
        CanvasLayer? overlayLayer = GetCanvasLayer("OverlayLayer");
        Sprite2D? heroSprite = GetSprite2D("OverlayLayer/HeroSprite");
        Node2D? asNode2D = GetNode2D("OverlayLayer/HeroSprite");
        AnimatedSprite2D? heroAnim = GetAnimatedSprite2D("OverlayLayer/HeroAnim");
        Camera2D? mainCamera = GetCamera2D("OverlayLayer/MainCamera");
        Timer? showcaseTimer = GetTimer("ShowcaseTimer");
        AudioStreamPlayer? sfxPlayer = GetAudioStreamPlayer("SfxPlayer");

        if (titleLabel == null || asControl == null || actionButton == null || asBaseButton == null ||
            audioToggle == null || iconButton == null || iconPreview == null || healthBar == null ||
            asRange == null || volumeSlider == null || tintPanel == null || cardPanel == null ||
            overlayLayer == null || heroSprite == null || asNode2D == null || heroAnim == null ||
            mainCamera == null || showcaseTimer == null || sfxPlayer == null)
        {
            throw new InvalidOperationException("One or more CommercialShowcase typed child lookups returned null.");
        }

        // Incompatible ClassDB lookups and missing paths MUST safely return null (never miswrap).
        if (GetButton("OverlayLayer/HeroSprite") != null ||
            GetSprite2D("ActionButton") != null ||
            GetLabel("OverlayLayer/MainCamera") != null ||
            GetCamera2D("TitleLabel") != null ||
            GetTimer("SfxPlayer") != null ||
            GetAudioStreamPlayer("ShowcaseTimer") != null ||
            GetControl("OverlayLayer/HeroSprite") != null ||
            GetNode2D("ActionButton") != null ||
            GetSprite2D("MissingNode") != null)
        {
            throw new InvalidOperationException("Type-safe node lookup failed to reject incompatible or missing node.");
        }

        // 4. Runtime Image + ImageTexture creation & 2D Sprite2D / AnimatedSprite2D / Camera2D / CanvasLayer APIs.
        Image? img = Image.CreateEmpty(8, 8, false, ImageFormat.FORMAT_RGBA8);
        if (img == null || img.GetWidth() != 8 || img.GetHeight() != 8)
            throw new InvalidOperationException("Image.CreateEmpty failed.");
        img.Fill(BadgeColor);
        ImageTexture? tex = ImageTexture.CreateFromImage(img);
        if (tex == null)
            throw new InvalidOperationException("ImageTexture.CreateFromImage failed.");
        img.Dispose();

        heroSprite.SetTexture(tex);
        Resource? spriteTexBack = heroSprite.GetTexture();
        if (spriteTexBack == null)
            throw new InvalidOperationException("Sprite2D.GetTexture returned null after SetTexture.");
        spriteTexBack.Dispose();

        heroSprite.SetCentered(false);
        heroSprite.SetOffset(SpawnOffset);
        heroSprite.SetFlipH(true);
        heroSprite.SetFlipV(true);
        heroSprite.SetRegionEnabled(true);
        Rect2 region = new(1f, 2f, 4f, 4f);
        heroSprite.SetRegionRect(region);
        heroSprite.SetModulate(BadgeColor);
        heroSprite.SetSelfModulate(Color.White);
        heroSprite.SetZIndex(5);
        if (heroSprite.IsCentered() ||
            !Near(heroSprite.GetOffset().X, SpawnOffset.X) || !Near(heroSprite.GetOffset().Y, SpawnOffset.Y) ||
            !heroSprite.IsFlippedH() || !heroSprite.IsFlippedV() ||
            !heroSprite.IsRegionEnabled() || heroSprite.GetRegionRect() != region ||
            !ColorNear(heroSprite.GetModulate(), BadgeColor) ||
            !ColorNear(heroSprite.GetSelfModulate(), Color.White) ||
            heroSprite.GetZIndex() != 5)
        {
            tex.Dispose();
            throw new InvalidOperationException("Sprite2D property round-trip check failed.");
        }

        heroAnim.SetSpeedScale(1.25f);
        heroAnim.SetFrame(0);
        heroAnim.Stop();
        if (heroAnim.IsPlaying() || heroAnim.GetFrame() != 0 || !Near(heroAnim.GetSpeedScale(), 1.25f))
        {
            tex.Dispose();
            throw new InvalidOperationException("AnimatedSprite2D check failed.");
        }

        mainCamera.SetEnabled(true);
        mainCamera.SetZoom(new Vector2(UiZoom, UiZoom));
        mainCamera.SetOffset(SpawnOffset);
        mainCamera.MakeCurrent();
        if (!mainCamera.IsEnabled() ||
            !Near(mainCamera.GetZoom().X, UiZoom) || !Near(mainCamera.GetZoom().Y, UiZoom) ||
            !Near(mainCamera.GetOffset().X, SpawnOffset.X) || !Near(mainCamera.GetOffset().Y, SpawnOffset.Y))
        {
            tex.Dispose();
            throw new InvalidOperationException("Camera2D check failed.");
        }

        overlayLayer.SetLayer(3);
        overlayLayer.SetVisible(true);
        overlayLayer.SetOffset(new Vector2(4f, 6f));
        if (overlayLayer.GetLayer() != 3 || !overlayLayer.IsVisible() ||
            !Near(overlayLayer.GetOffset().X, 4f) || !Near(overlayLayer.GetOffset().Y, 6f))
        {
            tex.Dispose();
            throw new InvalidOperationException("CanvasLayer check failed.");
        }

        // 5. Commercial 2D UI Controls (Label, Button signal, CheckBox, TextureButton, TextureRect, ProgressBar, HSlider, ColorRect, Control).
        SetPosition(new Vector2(16f, 120f));
        SetCustomMinimumSize(new Vector2(240f, 160f));
        SetScale(new Vector2(1f, 1f));
        Rect2 globalRect = GetGlobalRect();
        if (!Near(GetPosition().X, 16f) || !Near(GetPosition().Y, 120f) ||
            !Near(GetCustomMinimumSize().X, 240f) || !Near(GetCustomMinimumSize().Y, 160f) ||
            !Near(GetScale().X, 1f) || globalRect.Size.X < 0f)
        {
            tex.Dispose();
            throw new InvalidOperationException("ControlScript layout API check failed.");
        }

        titleLabel.SetText(BannerTitle);
        if (titleLabel.GetText() != BannerTitle)
        {
            tex.Dispose();
            throw new InvalidOperationException($"Label UTF-8 text round-trip failed: got '{titleLabel.GetText()}'");
        }

        tintPanel.SetColor(BadgeColor);
        if (!ColorNear(tintPanel.GetColor(), BadgeColor))
        {
            tex.Dispose();
            throw new InvalidOperationException("ColorRect color round-trip failed.");
        }

        iconPreview.SetTexture(tex);
        iconPreview.SetFlipH(true);
        iconPreview.SetFlipV(false);
        Resource? previewTexBack = iconPreview.GetTexture();
        if (previewTexBack == null || !iconPreview.IsFlippedH() || iconPreview.IsFlippedV())
        {
            previewTexBack?.Dispose();
            tex.Dispose();
            throw new InvalidOperationException("TextureRect check failed.");
        }
        previewTexBack.Dispose();

        iconButton.SetTextureNormal(tex);
        iconButton.SetDisabled(false);
        Resource? btnTexBack = iconButton.GetTextureNormal();
        if (btnTexBack == null || iconButton.IsDisabled())
        {
            btnTexBack?.Dispose();
            tex.Dispose();
            throw new InvalidOperationException("TextureButton check failed.");
        }
        btnTexBack.Dispose();
        tex.Dispose();

        actionButton.SetText("开始战斗");
        actionButton.SetDisabled(false);
        Callable buttonCb = Callable.Create(OnActionButtonPressed);
        if (ConnectNodeSignal(actionButton, "pressed", buttonCb) != Error.OK ||
            !IsNodeSignalConnected(actionButton, "pressed", buttonCb))
        {
            buttonCb.Dispose();
            throw new InvalidOperationException("Failed to connect Button pressed signal.");
        }
        if (actionButton.SignalEmit("pressed") != Error.OK || _buttonPressCount != 1)
        {
            DisconnectNodeSignal(actionButton, "pressed", buttonCb);
            buttonCb.Dispose();
            throw new InvalidOperationException($"Button pressed C# callback failed: count={_buttonPressCount}");
        }
        DisconnectNodeSignal(actionButton, "pressed", buttonCb);
        buttonCb.Dispose();
        if (actionButton.GetText() != "开始战斗")
            throw new InvalidOperationException("Button text round-trip failed.");

        audioToggle.SetText("开启音效");
        audioToggle.SetButtonPressed(AutoPlaySfx);
        if (audioToggle.GetText() != "开启音效" || audioToggle.IsPressed() != AutoPlaySfx)
            throw new InvalidOperationException("CheckBox check failed.");

        healthBar.SetMin(0.0);
        healthBar.SetMax(100.0);
        healthBar.SetStep(5.0);
        healthBar.SetValue(65.0);
        if (!NearD(healthBar.GetMin(), 0.0) || !NearD(healthBar.GetMax(), 100.0) ||
            !NearD(healthBar.GetStep(), 5.0) || !NearD(healthBar.GetValue(), 65.0))
        {
            throw new InvalidOperationException("ProgressBar check failed.");
        }

        volumeSlider.SetMin(0.0);
        volumeSlider.SetMax(1.0);
        volumeSlider.SetStep(0.1);
        volumeSlider.SetValue(0.7);
        if (!NearD(volumeSlider.GetMin(), 0.0) || !NearD(volumeSlider.GetMax(), 1.0) ||
            !NearD(volumeSlider.GetStep(), 0.1) || !NearD(volumeSlider.GetValue(), 0.7))
        {
            throw new InvalidOperationException("HSlider check failed.");
        }

        // 6. AudioStreamPlayer controls.
        sfxPlayer.SetVolumeDb(-6.5f);
        sfxPlayer.SetPitchScale(1.25f);
        sfxPlayer.Stop();
        Resource? streamBack = sfxPlayer.GetStream();
        if (streamBack != null)
        {
            streamBack.Dispose();
            throw new InvalidOperationException("Expected null stream on default SfxPlayer.");
        }
        if (!Near(sfxPlayer.GetVolumeDb(), -6.5f) || !Near(sfxPlayer.GetPitchScale(), 1.25f) || sfxPlayer.IsPlaying())
            throw new InvalidOperationException("AudioStreamPlayer check failed.");

        // 7. Timer real timeout signal -> triggers OnShowcaseTimerTimeout & emits GODOTCSX_STAGE2_001_SUITE=PASS.
        _timerNode = showcaseTimer;
        _timerCallable = Callable.Create(OnShowcaseTimerTimeout);
        if (ConnectNodeSignal(showcaseTimer, "timeout", _timerCallable) != Error.OK ||
            !IsNodeSignalConnected(showcaseTimer, "timeout", _timerCallable))
        {
            _timerCallable.Dispose();
            _timerCallable = null;
            throw new InvalidOperationException("Failed to connect ShowcaseTimer timeout signal.");
        }
        _timerConnected = true;
        showcaseTimer.SetOneShot(true);
        showcaseTimer.SetWaitTime(0.05);
        showcaseTimer.Start(0.05);
        if (!showcaseTimer.IsOneShot() || !NearD(showcaseTimer.GetWaitTime(), 0.05) || showcaseTimer.IsStopped() || showcaseTimer.GetTimeLeft() <= 0.0)
            throw new InvalidOperationException("ShowcaseTimer start state invalid.");

        _ready = true;
    }
}
