extends SceneTree
## Headless round-trip report: instantiate a staged .glb, walk
## MeshInstance3D nodes, and print one GODOT_REPORT_JSON line with
## mesh/surface/triangle counts, scene AABB, and distinct solid surface
## base colours (textured surfaces are skipped). Run after
## `godot --headless --editor --import` staged the model.

func _init() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	var glb_name := "model.glb"
	if args.size() > 0:
		glb_name = args[0]
	var scene: PackedScene = load("res://" + glb_name)
	if scene == null:
		printerr("LOAD_FAILED:" + glb_name)
		quit(3)
		return
	var root := scene.instantiate()
	get_root().add_child(root)

	var meshes := 0
	var surfaces := 0
	var triangles := 0
	var swatches: Array[String] = []
	var aabb := AABB()
	var have_aabb := false

	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		for child in node.get_children():
			stack.push_back(child)
		if node is MeshInstance3D:
			var mi := node as MeshInstance3D
			var mesh := mi.mesh
			if mesh == null:
				continue
			meshes += 1
			var world_aabb := mi.global_transform * mesh.get_aabb()
			if have_aabb:
				aabb = aabb.merge(world_aabb)
			else:
				aabb = world_aabb
				have_aabb = true
			for s in range(mesh.get_surface_count()):
				surfaces += 1
				var arrays := mesh.surface_get_arrays(s)
				var verts: Array = arrays[Mesh.ARRAY_VERTEX]
				var idx: Array = arrays[Mesh.ARRAY_INDEX]
				var count := 0
				if idx != null and not idx.is_empty():
					count = idx.size()
				else:
					count = verts.size()
				triangles += count / 3
				var mat := mesh.surface_get_material(s)
				if mat == null:
					mat = mi.get_surface_override_material(s)
				if mat is BaseMaterial3D:
					var bm := mat as BaseMaterial3D
					if bm.albedo_texture == null:
						var c := bm.albedo_color
						var hex := "#%02x%02x%02x" % [
							int(round(clampf(c.r * 255.0, 0.0, 255.0))),
							int(round(clampf(c.g * 255.0, 0.0, 255.0))),
							int(round(clampf(c.b * 255.0, 0.0, 255.0))),
						]
						if not swatches.has(hex):
							swatches.append(hex)

	var report := {
		"meshes": meshes,
		"surfaces": surfaces,
		"triangles": triangles,
		"aabb": {
			"min": [aabb.position.x, aabb.position.y, aabb.position.z],
			"max": [
				aabb.position.x + aabb.size.x,
				aabb.position.y + aabb.size.y,
				aabb.position.z + aabb.size.z,
			],
		},
		"swatches": swatches,
	}
	print("GODOT_REPORT_JSON:" + JSON.stringify(report))
	quit(0)
