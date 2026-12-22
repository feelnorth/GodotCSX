@tool
extends EditorPlugin

const LoaderScript = preload("res://addons/godotcsx/csharp_loader.gd")

# EditorFileSystem rebuilds global script loaders after each class scan.
# Let Godot own the instance and gate the format on the plugin's lifetime.
func _enter_tree() -> void:
    LoaderScript.enabled = true

func _exit_tree() -> void:
    LoaderScript.enabled = false
