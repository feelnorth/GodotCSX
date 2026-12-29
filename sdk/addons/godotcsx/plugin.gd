@tool
extends EditorPlugin

const LoaderScript = preload("res://addons/godotcsx/csharp_loader.gd")

func _enter_tree() -> void:
	LoaderScript.enabled = true

func _exit_tree() -> void:
	LoaderScript.enabled = false
