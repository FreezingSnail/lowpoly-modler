extends SceneTree
## S6 shared-library probe: for each case in cases.json, instantiate the
## model, attach the animation library to a fresh AnimationPlayer, seek
## Bend at 0 and 1 s, and report track paths/resolution, bone names and
## CPU-deformed points (skin binds x bone global poses).
## Marker: GODOT_SKELETAL_SHARED_JSON:{...}

func _init() -> void:
	_run.call_deferred()

func _find(node: Node, cls: String, out: Node) -> Node:
	if node.is_class(cls):
		return node
	for c in node.get_children():
		var r := _find(c, cls, null)
		if r != null:
			return r
	return null

func _find_all(node: Node, cls: String, out: Array) -> void:
	if node.is_class(cls):
		out.append(node)
	for c in node.get_children():
		_find_all(c, cls, out)

func _v3(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

func _run() -> void:
	var f := FileAccess.open("res://cases.json", FileAccess.READ)
	if f == null:
		printerr("CASES_MISSING")
		quit(2)
		return
	var parsed = JSON.parse_string(f.get_as_text())
	if not (parsed is Array):
		printerr("CASES_INVALID")
		quit(2)
		return
	var cases := []
	for spec_v in parsed:
		cases.append(_run_case(spec_v))
	print("GODOT_SKELETAL_SHARED_JSON:" + JSON.stringify({
		"engine": Engine.get_version_info().get("string", ""),
		"cases": cases,
	}))
	quit(0)

func _run_case(spec: Dictionary) -> Dictionary:
	var result := {
		"label": spec.get("label", ""),
		"model": spec.get("model", ""),
		"library": spec.get("library", ""),
		"trackPaths": [],
		"resolved": false,
		"boneNames": [],
		"bindBones": [],
		"clipDuration": null,
		"points0": {},
		"points1": {},
		"rotationDeg": null,
		"error": null,
	}
	var packed: PackedScene = load("res://" + String(spec["model"]))
	if packed == null:
		result["error"] = "model load failed: " + String(spec["model"])
		return result
	var root: Node = packed.instantiate()
	get_root().add_child(root)
	var skeleton: Skeleton3D = _find(root, "Skeleton3D", null) as Skeleton3D
	var mesh_inst: MeshInstance3D = null
	var meshes: Array = []
	_find_all(root, "MeshInstance3D", meshes)
	for m in meshes:
		if (m as MeshInstance3D).skin != null:
			mesh_inst = m as MeshInstance3D
	if skeleton == null or mesh_inst == null:
		result["error"] = "no Skeleton3D/skinned mesh in model"
		root.queue_free()
		return result
	for i in range(skeleton.get_bone_count()):
		result["boneNames"].append(skeleton.get_bone_name(i))
	var skin: Skin = mesh_inst.skin
	for i in range(skin.get_bind_count()):
		result["bindBones"].append(skin.get_bind_bone(i))
	var player := AnimationPlayer.new()
	root.add_child(player)
	player.root_node = player.get_path_to(root)
	var lib_res = load("res://" + String(spec["library"]))
	if lib_res == null or not (lib_res is AnimationLibrary):
		result["error"] = "library load failed or not AnimationLibrary: %s" % str(lib_res)
		root.queue_free()
		return result
	player.add_animation_library("", lib_res)
	if not player.get_animation_list().has("Bend"):
		result["error"] = "no Bend clip; have %s" % str(player.get_animation_list())
		root.queue_free()
		return result
	var anim: Animation = player.get_animation("Bend")
	result["clipDuration"] = anim.length
	var all_resolved := anim.get_track_count() > 0
	for ti in range(anim.get_track_count()):
		var path := str(anim.track_get_path(ti))
		result["trackPaths"].append(path)
		var node_part := path.split(":")[0]
		var bone_part := path.split(":")
		var bone_ok := bone_part.size() >= 2 and skeleton.find_bone(bone_part[bone_part.size() - 1]) >= 0
		var node_ok: bool = root.get_node_or_null(NodePath(node_part)) != null or node_part.ends_with("Skeleton3D")
		if not bone_ok or not node_ok:
			all_resolved = false
	result["resolved"] = all_resolved
	player.play("Bend")
	player.seek(0.0, true)
	player.advance(0.0)
	for p_v in spec.get("points", []):
		result["points0"][String(p_v["name"])] = _deform(skeleton, skin, p_v)
	player.seek(1.0, true)
	player.advance(0.0)
	for p_v in spec.get("points", []):
		result["points1"][String(p_v["name"])] = _deform(skeleton, skin, p_v)
	var elbow_idx := skeleton.find_bone("elbow")
	if elbow_idx >= 0:
		var q := skeleton.get_bone_global_pose(elbow_idx).basis.get_rotation_quaternion()
		result["rotationDeg"] = rad_to_deg(2.0 * acos(clampf(absf(q.w), 0.0, 1.0)))
	root.queue_free()
	return result

func _bind_for(skeleton: Skeleton3D, skin: Skin, bone_name: String) -> Transform3D:
	var idx := skeleton.find_bone(bone_name)
	if idx < 0:
		return Transform3D.IDENTITY
	for i in range(skin.get_bind_count()):
		if skin.get_bind_bone(i) == idx:
			return skin.get_bind_pose(i)
	var rest: Transform3D = skeleton.get_bone_global_rest(idx).affine_inverse()
	for i in range(skin.get_bind_count()):
		var bp: Transform3D = skin.get_bind_pose(i)
		if bp.origin.distance_to(rest.origin) < 0.001 and bp.basis.get_rotation_quaternion().angle_to(rest.basis.get_rotation_quaternion()) < 0.01:
			return bp
	return Transform3D.IDENTITY

func _deform(skeleton: Skeleton3D, skin: Skin, point_spec: Dictionary) -> Array:
	var rest_v := Vector3(float(point_spec["rest"][0]), float(point_spec["rest"][1]), float(point_spec["rest"][2]))
	var out := Vector3.ZERO
	for inf_v in point_spec.get("influences", []):
		var bone_name := String(inf_v[0])
		var w := float(inf_v[1])
		var idx := skeleton.find_bone(bone_name)
		if idx < 0:
			continue
		var pose: Transform3D = skeleton.get_bone_global_pose(idx)
		var bind := _bind_for(skeleton, skin, bone_name)
		out += w * (pose * bind * rest_v)
	return _v3(skeleton.global_transform * out)
