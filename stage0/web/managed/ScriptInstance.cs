#nullable enable
namespace Godot;

public abstract class NodeScript
{
    private readonly Node _node;

    protected NodeScript(nint owner)
    {
        _node = new Node(new NodeHandle(owner));
    }

    protected string GetName() => _node.GetName();
    protected bool IsInsideTree() => _node.IsInsideTree();
    protected int GetChildCount() => _node.GetChildCount();
    protected Node? GetParent() => _node.GetParent();
    protected void AddChild(Node child) => _node.AddChild(child);
    protected void RemoveChild(Node child) => _node.RemoveChild(child);
    protected void QueueFree() => _node.QueueFree();
    protected void AddUserSignal(string signal) => _node.AddUserSignal(signal);
    protected Error ConnectSignal(string signal, Callable callable) => _node.SignalConnect(signal, callable);
    protected bool IsSignalConnected(string signal, Callable callable) => _node.IsConnected(signal, callable);
    protected void DisconnectSignal(string signal, Callable callable) => _node.Disconnect(signal, callable);
    protected Error EmitSignal(string signal) => _node.SignalEmit(signal);

    public virtual void _Init() { }
    public virtual void _Ready() { }
    public virtual void _Process(double delta) { }
    public virtual void _Notification(int what) { }
}

public abstract class Node2DScript : NodeScript
{
    private readonly Node2D _node2D;

    protected Node2DScript(nint owner) : base(owner)
    {
        _node2D = new Node2D(new NodeHandle(owner));
    }

    protected Vector2 GetPosition() => _node2D.GetPosition();
    protected void SetPosition(Vector2 position) => _node2D.SetPosition(position);
}

public abstract class ControlScript : NodeScript
{
    private readonly Control _control;

    protected ControlScript(nint owner) : base(owner)
    {
        _control = new Control(new NodeHandle(owner));
    }

    protected Vector2 GetSize() => _control.GetSize();
    protected void SetSize(Vector2 size, bool keepOffsets = false) => _control.SetSize(size, keepOffsets);
    protected bool IsVisibleInTree() => _control.IsVisibleInTree();
    protected void SetVisible(bool visible) => _control.SetVisible(visible);
}

public abstract class ScriptInstance : Node2DScript
{
    protected ScriptInstance(nint owner) : base(owner)
    {
    }
}
