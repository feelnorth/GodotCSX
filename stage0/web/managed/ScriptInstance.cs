namespace Godot;

public abstract class ScriptInstance
{
    private readonly Node2D _node;

    protected ScriptInstance(nint owner)
    {
        _node = new Node2D(new NodeHandle(owner));
    }

    protected string GetName() => _node.GetName();
    protected bool IsInsideTree() => _node.IsInsideTree();
    protected Vector2 GetPosition() => _node.GetPosition();
    protected void SetPosition(Vector2 position) => _node.SetPosition(position);

    public virtual void _Init() { }
    public virtual void _Ready() { }
    public virtual void _Process(double delta) { }
    public virtual void _Notification(int what) { }
}