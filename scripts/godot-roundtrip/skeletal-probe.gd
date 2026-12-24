extends SceneTree
## S0 skeletal probe: for each library GLB (Animation Library import),
## instance fresh base model, attach library, seek Bend, report track
## path/resolution, elbow bone rotation, CPU skin-deformed tip.
## Args: base.glb lib1.glb lib2.glb ...  (clip name fixed "Bend")

func _init() -> void:
	_run.call_deferred()

func _find(node: Node, cls: String, out: Node) -> Node:
	if node.is_class(cls):
		out = node
		return out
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

func _vec3(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() < 2:
		printerr("usage: base.glb lib...")
		quit(2)
		return
	var base_name: String = args[0]
	var base_scene: PackedScene = load("res://" + base_name)
	if base_scene == null:
		printerr("LOAD_FAILED:" + base_name)
		quit(3)
		return
	var cases := []
	for li in range(1, args.size()):
		cases.append(_run_case(base_scene, String(args[li])))
	print("GODOT_SKELETAL_JSON:" + JSON.stringify({
		"engine": Engine.get_version_info().get("string", ""),
		"cases": cases,
	}))
	quit(0)

func _run_case(base_scene: PackedScene, lib_name: String) -> Dictionary:
	var root: Node = base_scene.instantiate()
	get_root().add_child(root)
	var skeleton: Skeleton3D = _find(root, "Skeleton3D", null) as Skeleton3D
	var mesh_inst: MeshInstance3D = null
	var meshes: Array = []
	_find_all(root, "MeshInstance3D", meshes)
	for m in meshes:
		if (m as MeshInstance3D).skin != null:
			mesh_inst = m
	var case := {
		"library": lib_name,
		"trackPath": null, "resolved": false, "clipDuration": null,
		"boneNames": [], "elbowParentBone": null,
		"restElbowOrigin": null, "restArmOrigin": null,
		"tip0s": null, "tip1s": null, "elbowOrigin1s": null,
		"elbowQuat1s": null, "rotationDeg": null,
		"importerParams": _importer_params(lib_name),
		"error": null,
	}
	if skeleton == null:
		case["error"] = "no Skeleton3D in base"
		root.queue_free()
		return case
	var elbow_idx := skeleton.find_bone("elbow")
	var arm_idx := skeleton.find_bone("arm")
	for i in range(skeleton.get_bone_count()):
		case["boneNames"].append(skeleton.get_bone_name(i))
	if elbow_idx >= 0:
		var p := skeleton.get_bone_parent(elbow_idx)
		case["elbowParentBone"] = skeleton.get_bone_name(p) if p >= 0 else null
		case["restElbowOrigin"] = _vec3(skeleton.global_transform * skeleton.get_bone_global_rest(elbow_idx).origin)
	if arm_idx >= 0:
		case["restArmOrigin"] = _vec3(skeleton.global_transform * skeleton.get_bone_global_rest(arm_idx).origin)
	cases_bind(skeleton, mesh_inst, case)
	if lib_name == "bundled.glb":
		var broot: Node = (load("res://" + lib_name) as PackedScene).instantiate()
		get_root().add_child(broot)
		var bplayer: AnimationPlayer = _find(broot, "AnimationPlayer", null) as AnimationPlayer
		var bskeleton: Skeleton3D = _find(broot, "Skeleton3D", null) as Skeleton3D
		var bmesh: MeshInstance3D = null
		var bmeshes: Array = []
		_find_all(broot, "MeshInstance3D", bmeshes)
		for m in bmeshes:
			if (m as MeshInstance3D).skin != null:
				bmesh = m
		var belbow := bskeleton.find_bone("elbow") if bskeleton else -1
		if bplayer and belbow >= 0:
			var banim: Animation = bplayer.get_animation("Bend")
			case["clipDuration"] = banim.length if banim else null
			case["trackPath"] = str(banim.track_get_path(0)) if banim and banim.get_track_count() > 0 else null
			case["resolved"] = case["trackPath"] != null
			bplayer.play("Bend")
			bplayer.seek(0.0, true)
			bplayer.advance(0.0)
			case["tip0s"] = _tip(bskeleton, bmesh, belbow)
			bplayer.seek(1.0, true)
			bplayer.advance(0.0)
			case["tip1s"] = _tip(bskeleton, bmesh, belbow)
			var bp: Transform3D = bskeleton.get_bone_global_pose(belbow)
			var bq := bp.basis.get_rotation_quaternion()
			case["elbowQuat1s"] = [bq.x, bq.y, bq.z, bq.w]
			case["rotationDeg"] = rad_to_deg(2.0 * acos(clampf(absf(bq.w), 0.0, 1.0)))
			case["elbowOrigin1s"] = _vec3(bskeleton.global_transform * bp.origin)
		else:
			case["error"] = "bundled: no player/skeleton"
		broot.queue_free()
		root.queue_free()
		return case
	# seek rest
	var player := AnimationPlayer.new()
	root.add_child(player)
	player.root_node = player.get_path_to(root)
	var lib_res = load("res://" + lib_name)
	if lib_res == null or not (lib_res is AnimationLibrary):
		case["error"] = "library load failed or not AnimationLibrary: %s" % str(lib_res)
		root.queue_free()
		return case
	player.add_animation_library("", lib_res)
	var names := player.get_animation_list()
	if not names.has("Bend"):
		case["error"] = "no Bend clip; have %s" % str(names)
		root.queue_free()
		return case
	var anim: Animation = player.get_animation("Bend")
	case["clipDuration"] = anim.length
	if anim.get_track_count() > 0:
		case["trackPath"] = str(anim.track_get_path(0))
		var pstr := str(anim.track_get_path(0))
		var node_part := pstr.split(":")[0]
		case["resolved"] = root.get_node_or_null(NodePath(node_part)) != null or (elbow_idx >= 0 and node_part.ends_with("Skeleton3D"))
	player.play("Bend")
	player.seek(0.0, true)
	player.advance(0.0)
	case["tip0s"] = _tip(skeleton, mesh_inst, elbow_idx)
	player.seek(1.0, true)
	player.advance(0.0)
	case["tip1s"] = _tip(skeleton, mesh_inst, elbow_idx)
	if elbow_idx >= 0:
		var pose: Transform3D = skeleton.get_bone_global_pose(elbow_idx)
		case["elbowOrigin1s"] = _vec3(skeleton.global_transform * pose.origin)
		var q := pose.basis.get_rotation_quaternion()
		case["elbowQuat1s"] = [q.x, q.y, q.z, q.w]
		case["rotationDeg"] = rad_to_deg(2.0 * acos(clampf(absf(q.w), 0.0, 1.0)))
	root.queue_free()
	return case

func cases_bind(skeleton: Skeleton3D, mesh_inst: MeshInstance3D, case: Dictionary) -> void:
	# reachability marker only; deformation computed in _tip via skin binds
	case["hasSkin"] = mesh_inst != null and mesh_inst.skin != null
	case["bindCount"] = 0 if (mesh_inst == null or mesh_inst.skin == null) else mesh_inst.skin.get_bind_count()
	var bb: Array = []
	if mesh_inst != null and mesh_inst.skin != null:
		for i in range(mesh_inst.skin.get_bind_count()):
			bb.append(str(mesh_inst.skin.get_bind_bone(i)))
	case["bindBones"] = bb
	var bps: Array = []
	if mesh_inst != null and mesh_inst.skin != null:
		for i in range(mesh_inst.skin.get_bind_count()):
			var bp2: Transform3D = mesh_inst.skin.get_bind_pose(i)
			bps.append({"origin": _vec3(bp2.origin), "quat": [bp2.basis.get_rotation_quaternion().x, bp2.basis.get_rotation_quaternion().y, bp2.basis.get_rotation_quaternion().z, bp2.basis.get_rotation_quaternion().w]})
	case["bindPoses"] = bps
	if skeleton != null and skeleton.find_bone("elbow") >= 0:
		var gr: Transform3D = skeleton.get_bone_global_rest(skeleton.find_bone("elbow"))
		case["elbowGlobalRest"] = {"origin": _vec3(gr.origin)}

func _tip(skeleton: Skeleton3D, mesh_inst: MeshInstance3D, elbow_idx: int) -> Array:
	if elbow_idx < 0 or mesh_inst == null or mesh_inst.skin == null:
		return []
	var skin: Skin = mesh_inst.skin
	var bind_pose := Transform3D.IDENTITY
	var found := false
	for i in range(skin.get_bind_count()):
		if skin.get_bind_bone(i) == elbow_idx:
			bind_pose = skin.get_bind_pose(i)
			found = true
			break
	if not found:
		# Named-skin imports report bind_bone=-1; match the actual Skin bind
		# pose against this bone's imported global rest pose (real resource).
		var rest: Transform3D = skeleton.get_bone_global_rest(elbow_idx).affine_inverse()
		for i in range(skin.get_bind_count()):
			var bp: Transform3D = skin.get_bind_pose(i)
			if bp.origin.distance_to(rest.origin) < 0.001 and bp.basis.get_rotation_quaternion().angle_to(rest.basis.get_rotation_quaternion()) < 0.01:
				bind_pose = bp
				found = true
				break
	if not found:
		return []
	var pose: Transform3D = skeleton.get_bone_global_pose(elbow_idx)
	# Godot Skin bind_pose already stores inverse(global rest); skinning is pose * bind * v.
	var deformed_skel: Vector3 = pose * bind_pose * Vector3(0, 2, 0)
	return _vec3(skeleton.global_transform * deformed_skel)

func _importer_params(name: String) -> Dictionary:
	var params := {}
	var f := FileAccess.open("res://" + name + ".import", FileAccess.READ)
	if f == null:
		return params
	var in_params := false
	for line in f.get_as_text().split("\n"):
		var t := line.strip_edges()
		if t == "[params]":
			in_params = true
			continue
		if t.begins_with("["):
			in_params = false
		if in_params:
			var eq := t.find("=")
			if eq > 0:
				params[t.substr(0, eq).strip_edges()] = t.substr(eq + 1).strip_edges()
	return params
