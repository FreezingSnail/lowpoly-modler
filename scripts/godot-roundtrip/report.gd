extends SceneTree
## Headless round-trip report: instantiate a staged .glb, walk the whole
## tree, and print one GODOT_REPORT_JSON line with mesh/surface/triangle
## counts, scene AABB, distinct solid surface base colours (textured
## surfaces are skipped for swatches), per-node records (name, relative
## path, world position, preserved node extras from meta["extras"] —
## where Godot's glTF importer stores node extras), and per-surface
## material names in traversal order. Run after
## `godot --headless --editor --import` staged the model.

var _meshes := 0
var _surfaces := 0
var _triangles := 0
var _swatches: Array[String] = []
var _aabb := AABB()
var _have_aabb := false
var _nodes: Array = []
var _surface_materials: Array = []
var _surface_normals: Array = []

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
	_walk(root, String(root.name))

	var report := {
		"meshes": _meshes,
		"surfaces": _surfaces,
		"triangles": _triangles,
		"aabb": {
			"min": [_aabb.position.x, _aabb.position.y, _aabb.position.z],
			"max": [
				_aabb.position.x + _aabb.size.x,
				_aabb.position.y + _aabb.size.y,
				_aabb.position.z + _aabb.size.z,
			],
		},
		"swatches": _swatches,
		"nodes": _nodes,
		"surfaceMaterials": _surface_materials,
		"surfaceNormals": _surface_normals,
		"renderer": _renderer_info(),
		"importer": _importer_params(glb_name),
	}
	print("GODOT_REPORT_JSON:" + JSON.stringify(report))
	quit(0)

func _walk(node: Node, path: String) -> void:
	var extras = null
	if node.has_meta("extras"):
		extras = node.get_meta("extras")
	var position = null
	if node is Node3D:
		var gp := (node as Node3D).global_position
		position = [gp.x, gp.y, gp.z]
	_nodes.append({
		"name": String(node.name),
		"path": path,
		"position": position,
		"extras": extras,
	})

	if node is MeshInstance3D:
		var mi := node as MeshInstance3D
		var mesh := mi.mesh
		if mesh != null:
			_meshes += 1
			var world_aabb := mi.global_transform * mesh.get_aabb()
			if _have_aabb:
				_aabb = _aabb.merge(world_aabb)
			else:
				_aabb = world_aabb
				_have_aabb = true
			for s in range(mesh.get_surface_count()):
				_surfaces += 1
				var arrays := mesh.surface_get_arrays(s)
				var verts: Array = arrays[Mesh.ARRAY_VERTEX]
				var idx: Array = arrays[Mesh.ARRAY_INDEX]
				var count := 0
				if idx != null and not idx.is_empty():
					count = idx.size()
				else:
					count = verts.size()
				_triangles += count / 3
				var mat := mesh.surface_get_material(s)
				if mat == null:
					mat = mi.get_surface_override_material(s)
				if mat != null:
					_surface_materials.append(String(mat.resource_name))
				else:
					_surface_materials.append(null)
				_surface_normals.append(_surface_normal_info(String(node.name), s, mat, arrays))
				if mat is BaseMaterial3D:
					var bm := mat as BaseMaterial3D
					if bm.albedo_texture == null:
						var c := bm.albedo_color
						var hex := "#%02x%02x%02x" % [
							int(round(clampf(c.r * 255.0, 0.0, 255.0))),
							int(round(clampf(c.g * 255.0, 0.0, 255.0))),
							int(round(clampf(c.b * 255.0, 0.0, 255.0))),
						]
						if not _swatches.has(hex):
							_swatches.append(hex)

	for child in node.get_children():
		_walk(child, path + "/" + String(child.name))

func _surface_normal_info(node_name: String, surface: int, mat: Material, arrays: Array) -> Dictionary:
	var tang = arrays[Mesh.ARRAY_TANGENT]
	var w_pos := 0
	var w_neg := 0
	if tang != null:
		for i in range(3, tang.size(), 4):
			if tang[i] >= 0.0:
				w_pos += 1
			else:
				w_neg += 1
	var uv = arrays[Mesh.ARRAY_TEX_UV]
	var verts: Array = arrays[Mesh.ARRAY_VERTEX]
	var info := {
		"node": node_name,
		"surface": surface,
		"material": null,
		"vertexCount": 0 if verts == null else verts.size(),
		"hasUV": uv != null,
		"hasTangent": tang != null,
		"tangentVertexCount": 0 if tang == null else tang.size() / 4,
		"tangentWPositive": w_pos,
		"tangentWNegative": w_neg,
		"shadingMode": null,
		"normalEnabled": false,
		"normalScale": null,
		"normalTextureSize": null,
		"albedoTextureSize": null,
		"uv1Scale": null,
	}
	if mat is BaseMaterial3D:
		var bm := mat as BaseMaterial3D
		info["material"] = String(bm.resource_name)
		info["shadingMode"] = ["unshaded", "per-pixel", "per-vertex"][clampi(bm.shading_mode, 0, 2)]
		info["normalEnabled"] = bm.normal_enabled
		info["normalScale"] = bm.normal_scale
		info["uv1Scale"] = [bm.uv1_scale.x, bm.uv1_scale.y, bm.uv1_offset.x, bm.uv1_offset.y]
		if bm.normal_texture != null:
			info["normalTextureSize"] = [bm.normal_texture.get_width(), bm.normal_texture.get_height()]
		if bm.albedo_texture != null:
			info["albedoTextureSize"] = [bm.albedo_texture.get_width(), bm.albedo_texture.get_height()]
	elif mat != null:
		info["material"] = String(mat.resource_name)
	return info

func _renderer_info() -> Dictionary:
	return {
		"method": str(ProjectSettings.get_setting("rendering/renderer/rendering_method", "")),
		"driver": str(ProjectSettings.get_setting("rendering/renderer/rendering_driver", "")),
		"videoAdapter": OS.get_video_adapter_driver_info(),
		"display": DisplayServer.get_name(),
		"version": Engine.get_version_info().get("string", ""),
	}

func _importer_params(glb_name: String) -> Dictionary:
	var params := {}
	var file := FileAccess.open("res://" + glb_name + ".import", FileAccess.READ)
	if file == null:
		return params
	var in_params := false
	for line in file.get_as_text().split("\n"):
		var trimmed := line.strip_edges()
		if trimmed == "[params]":
			in_params = true
			continue
		if trimmed.begins_with("["):
			in_params = false
		if not in_params:
			continue
		var eq := trimmed.find("=")
		if eq > 0:
			params[trimmed.substr(0, eq).strip_edges()] = trimmed.substr(eq + 1).strip_edges().trim_prefix("\"").trim_suffix("\"")
	return params
