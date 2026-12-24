extends SceneTree
## S5 skeletal-model probe: instantiate the bundled skinned GLB as a
## Scene, seek Bend at 0 / 0.5 / 1.0 s, and report CPU-deformed vertices
## (skin binds x bone global poses), bone names, track paths, and the
## rigid cuff origin. Marker: GODOT_SKELETAL_MODEL_JSON:{...}

func _init() -> void:
	_run.call_deferred()

func _find(node: Node, cls: String) -> Node:
	if node.is_class(cls):
		return node
	for c in node.get_children():
		var r := _find(c, cls)
		if r != null:
			return r
	return null

func _find_all(node: Node, cls: String, out: Array) -> void:
	if node.is_class(cls):
		out.append(node)
	for c in node.get_children():
		_find_all(c, cls, out)

func _tkey(t: float) -> String:
	if t < 0.25:
		return "0"
	if t < 0.75:
		return "0.5"
	return "1"

func _v3(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() < 1:
		printerr("usage: bundled.glb")
		quit(2)
		return
	var packed: PackedScene = load("res://" + String(args[0]))
	if packed == null:
		printerr("LOAD_FAILED:" + String(args[0]))
		quit(3)
		return
	var root: Node = packed.instantiate()
	get_root().add_child(root)
	var report := {"engine": Engine.get_version_info().get("string", ""), "error": null}
	var skeleton: Skeleton3D = _find(root, "Skeleton3D") as Skeleton3D
	var player: AnimationPlayer = _find(root, "AnimationPlayer") as AnimationPlayer
	var mesh_inst: MeshInstance3D = null
	var meshes: Array = []
	_find_all(root, "MeshInstance3D", meshes)
	for m in meshes:
		if (m as MeshInstance3D).skin != null:
			mesh_inst = m
	var cuff: Node3D = null
	var nodes: Array = []
	_find_all(root, "Node3D", nodes)
	for n in nodes:
		var nm := (n as Node3D).name
		if nm.begins_with("Cuff") and nm != "Cuff":
			cuff = n as Node3D
	if skeleton == null or player == null or mesh_inst == null:
		report["error"] = "missing skeleton/player/skinned mesh"
		print("GODOT_SKELETAL_MODEL_JSON:" + JSON.stringify(report))
		quit(0)
		return
	var bone_names: Array = []
	for i in range(skeleton.get_bone_count()):
		bone_names.append(skeleton.get_bone_name(i))
	report["boneNames"] = bone_names
	var anim: Animation = player.get_animation("Bend")
	if anim == null:
		report["error"] = "no Bend clip; have %s" % str(player.get_animation_list())
		print("GODOT_SKELETAL_MODEL_JSON:" + JSON.stringify(report))
		quit(0)
		return
	report["clipDuration"] = anim.length
	var track_paths: Array = []
	for t in range(anim.get_track_count()):
		track_paths.append(str(anim.track_get_path(t)))
	report["trackPaths"] = track_paths
	var bind_bones := _resolve_binds(skeleton, mesh_inst.skin)
	report["bindBones"] = bind_bones
	if cuff != null:
		var chain: Array = []
		var cur: Node = cuff
		while cur != null:
			chain.append(str(cur.name) + "(" + cur.get_class() + ")")
			cur = cur.get_parent()
		report["cuffChain"] = chain
	report["bindCount"] = mesh_inst.skin.get_bind_count()
	player.play("Bend")
	player.seek(0.0, true)
	player.advance(0.0)
	# Pause so awaited frames (BoneAttachment updates) cannot drift the
	# sampled time; seek(t, true) still evaluates poses while paused.
	player.pause()
	var poses := {}
	for t in [0.0, 0.5, 1.0]:
		player.seek(t, true)
		player.advance(0.0)
		# BoneAttachment3D transforms update during skeleton processing,
		# not on seek; let two frames run before reading world transforms.
		await process_frame
		await process_frame
		if cuff != null:
			cuff.force_update_transform()
		poses[_tkey(t)] = {
			"tip": _deformed(skeleton, mesh_inst, bind_bones, Vector3(0, 2, 0)),
			"side": _deformed(skeleton, mesh_inst, bind_bones, Vector3(1, 1, 0)),
			"base": _deformed(skeleton, mesh_inst, bind_bones, Vector3(1, 0, 0)),
			"cuff": _v3(cuff.global_transform.origin) if cuff != null else null,
		}
	report["poses"] = poses
	print("GODOT_SKELETAL_MODEL_JSON:" + JSON.stringify(report))
	quit(0)

## bind index -> skeleton bone index (-1 unresolved). Godot may report
## bind_bone=-1 for named binds; match bind pose to inverse global rest.
func _resolve_binds(skeleton: Skeleton3D, skin: Skin) -> Array:
	var out: Array = []
	for i in range(skin.get_bind_count()):
		var b := skin.get_bind_bone(i)
		if b < 0:
			var bp: Transform3D = skin.get_bind_pose(i)
			for bi in range(skeleton.get_bone_count()):
				var rest: Transform3D = skeleton.get_bone_global_rest(bi).affine_inverse()
				if bp.origin.distance_to(rest.origin) < 0.001 and bp.basis.get_rotation_quaternion().angle_to(rest.basis.get_rotation_quaternion()) < 0.01:
					b = bi
					break
		out.append(b)
	return out

func _deformed(skeleton: Skeleton3D, mesh_inst: MeshInstance3D, bind_bones: Array, rest_pos: Vector3) -> Array:
	var mesh: ArrayMesh = mesh_inst.mesh as ArrayMesh
	if mesh == null:
		return []
	for surf in range(mesh.get_surface_count()):
		var arrays: Array = mesh.surface_get_arrays(surf)
		var verts: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
		var bones_arr: PackedInt32Array = arrays[Mesh.ARRAY_BONES]
		var weights_arr: PackedFloat32Array = arrays[Mesh.ARRAY_WEIGHTS]
		var idx := -1
		for i in range(verts.size()):
			if verts[i].distance_to(rest_pos) < 0.0001:
				idx = i
				break
		if idx < 0:
			continue
		var out := Vector3.ZERO
		for slot in range(4):
			var w: float = weights_arr[idx * 4 + slot]
			if w <= 0.0:
				continue
			var bind_idx: int = bones_arr[idx * 4 + slot]
			var bone_idx: int = bind_bones[bind_idx]
			if bone_idx < 0:
				continue
			var pose: Transform3D = skeleton.get_bone_global_pose(bone_idx)
			var bind_pose: Transform3D = mesh_inst.skin.get_bind_pose(bind_idx)
			out += w * (pose * bind_pose * verts[idx])
		return _v3(skeleton.global_transform * out)
	return []
