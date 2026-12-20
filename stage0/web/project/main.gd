extends Node

var host

func _ready():
	host = MonoWasmHost.new()
	add_child(host)
	if not host.boot():
		push_error("GodotCSX Mono host failed to boot")
