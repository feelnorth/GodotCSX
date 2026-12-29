#nullable enable
using System.Threading.Tasks;
using Godot;

namespace SquashTheCreeps3D;

/// <summary>
/// Top-right HUD pill displaying live Godot.HotUpdate version, active slot (base/slot-a/slot-b),
/// and gameplay rules tag, with async CheckForUpdateAsync helper.
/// </summary>
public partial class HotUpdateBanner : Panel
{
    [GodotNode("BannerLabel")]
    private Label? _bannerLabel = null;

    public override void _Ready()
    {
        var style = new StyleBoxFlat();
        style.BgColor = new Color(0.08f, 0.14f, 0.24f, 0.86f);
        style.BorderColor = new Color(0.24f, 0.72f, 0.96f, 0.9f);
        style.SetBorderWidthAll(2);
        style.SetCornerRadiusAll(10);
        AddThemeStyleboxOverride("panel", style);
        RefreshStatus("1.0.0", "Full 3D+2D Base");
    }

    public void RefreshStatus(string rulesVersion, string note)
    {
        HotUpdateState state = HotUpdate.GetState();
        string slot = string.IsNullOrEmpty(state.ActiveSlot) ? "base" : state.ActiveSlot;
        string rbSuffix = state.RollbackCount > 0 ? $" | RB:{state.RollbackCount}" : string.Empty;
        if (_bannerLabel != null)
        {
            _bannerLabel.Text = $"GodotCSX {state.ActiveVersion} | Slot: {slot} | Rules: {rulesVersion} | {note}{rbSuffix}";
        }
    }

    public async Task<HotUpdateResult> TriggerCheckAsync(string manifestUrl, Node hostNode)
    {
        return await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
        {
            ManifestUrl = manifestUrl,
            MaxBootFailures = 3,
            HttpHostNode = hostNode
        });
    }
}
