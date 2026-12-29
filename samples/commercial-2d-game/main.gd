extends Node2D

var host: Node

func _ready() -> void:
	host = ClassDB.instantiate("MonoWasmHost")
	if host == null:
		print("GODOTCSX_ENGINE=FAIL_NO_HOST")
		return
	host.name = "MonoWasmHost"
	add_child(host)
	print("GODOTCSX_ENGINE=PASS" if host.boot() else "GODOTCSX_ENGINE=FAIL_BOOT")
