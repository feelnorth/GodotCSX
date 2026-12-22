@tool
extends Node2D
class_name GodotCSXInspectorProxy

@export_file("*.cs") var csharp_source: String = "res://managed/MyCSharpNode.cs"
@export var speed: float = 100.0
@export_multiline var tag: String = "player"
