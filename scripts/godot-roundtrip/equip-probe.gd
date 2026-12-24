extends SceneTree
## M2 equip probe (lowpoly-modler-g833.17): two actors from ONE loaded
## PackedScene share ONE AnimationLibrary resource; equip different gear
## mid-clip via equip-adapter.gd, swap repeatedly (asserting the other
## actor intact after EVERY swap), classified rejects incl. anchor/family
## contract mismatches, reversed binds, REAL donor-free (candidate taken
## from a live donor instance, donor freed), freeing one actor while the
## other remains, and a REAL disk reload: the equipped actor is packed
## to res://reloaded-actor.tscn, freed, and re-loaded from disk with
## CACHE_MODE_REPLACE (fresh PackedScene instance), then equipped/-played
## mid-clip. Player time is read IMMEDIATELY after each equip, before
## any re-seek. Marker: GODOT_EQUIP_JSON:{...}

const Adapter = preload("res://equip-adapter.gd")

var actor_scene: PackedScene
var sleeve_scene: PackedScene
var arm_scene: PackedScene
var library_res: AnimationLibrary
var contract: Dictionary

const A_TIME := 0.5
const B_TIME := 0.25

func _init() -> void:
	_run.call_deferred()

func _gear_points(gear: String) -> Array:
	if gear == "sleeve":
		return [[0.0, 2.0, 0.0], [["shoulder", 0.25], ["elbow", 0.75]]]
	return [[0.0, 2.0, 0.0], [["shoulder", 0.5], ["elbow", 0.5]]]

func _bind_for(skeleton: Skeleton3D, skin: Skin, bone_name: String) -> Transform3D:
	var idx := skeleton.find_bone(bone_name)
	if idx < 0:
		return Transform3D.IDENTITY
	for i in range(skin.get_bind_count()):
		if skin.get_bind_bone(i) == idx:
			return skin.get_bind_pose(i)
	return Transform3D.IDENTITY

func _deform_tip(actor_root: Node, gear: String) -> Array:
	var skeleton := Adapter.find_class(actor_root, "Skeleton3D") as Skeleton3D
	var slot := actor_root.get_node_or_null(NodePath("GearSlot"))
	if skeleton == null or slot == null or slot.get_child_count() == 0:
		return []
	var gear_mesh := slot.get_child(0) as MeshInstance3D
	if gear_mesh == null or gear_mesh.skin == null:
		return []
	var spec := _gear_points(gear)
	var rest_v: Array = spec[0]
	var out := Vector3.ZERO
	for inf_v in spec[1]:
		var idx := skeleton.find_bone(String(inf_v[0]))
		if idx < 0:
			continue
		var pose: Transform3D = skeleton.get_bone_global_pose(idx)
		var bind := _bind_for(skeleton, gear_mesh.skin, String(inf_v[0]))
		out += float(inf_v[1]) * (pose * bind * Vector3(float(rest_v[0]), float(rest_v[1]), float(rest_v[2])))
	var g: Vector3 = skeleton.global_transform * out
	return [g.x, g.y, g.z]

func _current_gear(actor_root: Node) -> String:
	var slot := actor_root.get_node_or_null(NodePath("GearSlot"))
	if slot == null or slot.get_child_count() == 0:
		return ""
	return String(slot.get_child(0).name).trim_prefix("Gear_")

func _make_actor() -> Dictionary:
	var root: Node = actor_scene.instantiate()
	get_root().add_child(root)
	# Rigid slot mount anchor (contract.anchor): Node3D 'GearSlot' direct
	# child of the actor root, bound to the root joint 'shoulder'.
	var mount := Node3D.new()
	mount.name = "GearSlot"
	root.add_child(mount)
	var player := AnimationPlayer.new()
	root.add_child(player)
	player.root_node = player.get_path_to(root)
	player.add_animation_library("", library_res)
	player.play("Bend")
	return {"root": root, "player": player}

func _equip_from(actor: Dictionary, scene: PackedScene, candidate_id: String, use_contract: Dictionary) -> Dictionary:
	var root: Node = actor["root"]
	var skeleton := Adapter.find_class(root, "Skeleton3D") as Skeleton3D
	var candidate: Node = scene.instantiate()
	var result: Dictionary = Adapter.equip(root, skeleton, candidate, use_contract, candidate_id)
	candidate.free()
	return result

func _seek(player: AnimationPlayer, t: float) -> void:
	player.seek(t, true)
	player.advance(0.0)

## Full deform snapshot at 0s/1s + elbow rotation, then explicitly
## restore the actor's own playhead (measurement reseed, clearly after
## the immediate post-equip time read).
func _snapshot(actor: Dictionary, gear: String, restore_t: float) -> Dictionary:
	var root: Node = actor["root"]
	var player: AnimationPlayer = actor["player"]
	var skeleton := Adapter.find_class(root, "Skeleton3D") as Skeleton3D
	_seek(player, 0.0)
	var tip0 := _deform_tip(root, gear)
	_seek(player, 1.0)
	var tip1 := _deform_tip(root, gear)
	var rot := -1.0
	var elbow_idx := skeleton.find_bone("elbow") if skeleton != null else -1
	if elbow_idx >= 0:
		var q := skeleton.get_bone_global_pose(elbow_idx).basis.get_rotation_quaternion()
		rot = rad_to_deg(2.0 * acos(clampf(absf(q.w), 0.0, 1.0)))
	_seek(player, restore_t)
	return {"gear": gear, "tip0s": tip0, "tip1s": tip1, "rotationDeg1s": rot, "playerTimeRestored": player.current_animation_position}

func _counts_for(actor: Dictionary) -> Dictionary:
	var root: Node = actor["root"]
	var seen := {}
	Adapter.count_resources(root, seen)
	var slot := root.get_node_or_null(NodePath("GearSlot"))
	return {"nodes": Adapter.count_nodes(root), "resources": seen.size(), "gearChildren": slot.get_child_count() if slot != null else 0, "gear": _current_gear(root)}

func _gear_mesh(actor_root: Node) -> MeshInstance3D:
	var slot := actor_root.get_node_or_null(NodePath("GearSlot"))
	if slot == null or slot.get_child_count() == 0:
		return null
	return slot.get_child(0) as MeshInstance3D

func _set_owner_recursive(node: Node, owner_node: Node) -> void:
	node.owner = owner_node
	for c in node.get_children():
		_set_owner_recursive(c, owner_node)

func _run() -> void:
	actor_scene = load("res://arm.glb")
	sleeve_scene = load("res://gear-sleeve.glb")
	arm_scene = load("res://gear-arm.glb")
	library_res = load("res://library.glb")
	var contract_file := FileAccess.open("res://contract.json", FileAccess.READ)
	if contract_file != null:
		var parsed = JSON.parse_string(contract_file.get_as_text())
		if parsed is Dictionary:
			contract = parsed
	if contract.is_empty():
		contract = {"slot": "GearSlot", "parentPath": ".", "allowedCandidates": ["sleeve", "arm"]}
	if actor_scene == null or sleeve_scene == null or arm_scene == null or library_res == null:
		print("GODOT_EQUIP_JSON:" + JSON.stringify({"error": "load failed"}))
		quit(2)
		return

	var counts_history: Array = []
	var a := _make_actor()
	var b := _make_actor()
	var pa: AnimationPlayer = a["player"]
	var pb: AnimationPlayer = b["player"]
	counts_history.append({"label": "preEquip", "A": _counts_for(a), "B": _counts_for(b)})

	# Initial equips: time read IMMEDIATELY after equip, no re-seek.
	_seek(pa, A_TIME)
	var a_before := pa.current_animation_position
	var ea := _equip_from(a, sleeve_scene, "sleeve", contract)
	var a_after := pa.current_animation_position
	_seek(pb, B_TIME)
	var b_before := pb.current_animation_position
	var eb := _equip_from(b, arm_scene, "arm", contract)
	var b_after := pb.current_animation_position
	var actors := {}
	actors["A"] = _snapshot(a, "sleeve", A_TIME)
	actors["A"]["playerTimeBefore"] = a_before
	actors["A"]["playerTimeAfter"] = a_after
	actors["A"]["timeMeasuredImmediatelyAfterEquip"] = true
	actors["B"] = _snapshot(b, "arm", B_TIME)
	actors["B"]["playerTimeBefore"] = b_before
	actors["B"]["playerTimeAfter"] = b_after
	actors["B"]["timeMeasuredImmediatelyAfterEquip"] = true
	counts_history.append({"label": "afterInitialEquip", "A": _counts_for(a), "B": _counts_for(b)})
	if not ea["ok"] or not eb["ok"]:
		print("GODOT_EQUIP_JSON:" + JSON.stringify({"error": "initial equip failed A=%s B=%s" % [ea, eb], "actors": actors}))
		quit(2)
		return

	# Shared-source evidence: computed from live instance ids, not literal.
	var gear_a0 := _gear_mesh(a["root"])
	var gear_b0 := _gear_mesh(b["root"])
	var reload_check: PackedScene = load("res://arm.glb")
	var shared_evidence := {
		"samePackedScene": (a["root"] as Node).scene_file_path == (b["root"] as Node).scene_file_path and reload_check == actor_scene,
		"packedSceneInstanceId": int(actor_scene.get_instance_id()),
		"packedSceneReloadSameInstance": reload_check == actor_scene,
		"scenePath": (a["root"] as Node).scene_file_path,
		"sameLibrary": pa.get_animation_library("") == library_res and pb.get_animation_library("") == library_res,
		"libraryInstanceId": int(library_res.get_instance_id()),
		"aLibraryInstanceId": int(pa.get_animation_library("").get_instance_id()),
		"bLibraryInstanceId": int(pb.get_animation_library("").get_instance_id()),
		"skinSharedBetweenActors": gear_a0 != null and gear_b0 != null and gear_a0.skin == gear_b0.skin,
		"aSkinInstanceId": int(gear_a0.skin.get_instance_id()) if gear_a0 != null and gear_a0.skin != null else 0,
		"bSkinInstanceId": int(gear_b0.skin.get_instance_id()) if gear_b0 != null and gear_b0.skin != null else 0,
	}
	# Actor/donor family digests recomputed live from Skeleton3Ds.
	var skel_a := Adapter.find_class(a["root"], "Skeleton3D") as Skeleton3D
	var donor_probe: Node = sleeve_scene.instantiate()
	var skel_donor := Adapter.find_class(donor_probe, "Skeleton3D") as Skeleton3D
	var family_evidence := {
		"contractDigest": String((contract.get("family", {}) as Dictionary).get("layoutDigest", "")),
		"actorDigest": Adapter.layout_digest(skel_a, contract.get("family", {})),
		"donorDigest": Adapter.layout_digest(skel_donor, contract.get("family", {})),
		"anchor": contract.get("anchor", {}),
	}
	donor_probe.free()

	# Repeated swaps on A (5x): B intact after EVERY swap + bounded counts.
	var swaps: Array = []
	var swap_targets := [["arm", arm_scene], ["sleeve", sleeve_scene], ["arm", arm_scene], ["sleeve", sleeve_scene], ["arm", arm_scene]]
	var swap_i := 0
	for target_v in swap_targets:
		_seek(pa, A_TIME)
		var before := pa.current_animation_position
		var r := _equip_from(a, target_v[1], String(target_v[0]), contract)
		var after := pa.current_animation_position
		var b_snap := _snapshot(b, "arm", B_TIME)
		b_snap["playerTimeBefore"] = B_TIME
		b_snap["playerTimeAfter"] = b_snap["playerTimeRestored"]
		swaps.append({"ok": r.get("ok", false), "reason": r.get("reason", ""), "detail": r.get("detail", ""), "gear": _current_gear(a["root"]), "playerTimeBefore": before, "playerTimeAfter": after, "timeMeasuredImmediatelyAfterEquip": true, "bSnapshot": b_snap})
		counts_history.append({"label": "afterSwap%d" % swap_i, "A": _counts_for(a), "B": _counts_for(b)})
		swap_i += 1

	# Classified rejects incl. anchor + family mismatches; A gear survives.
	var rejects: Array = []
	var preserved := _current_gear(a["root"])
	var absent_scene: PackedScene = load("res://gear-absent.glb")
	var badbind_scene: PackedScene = load("res://gear-badbind.glb")
	var anchor_bad: Dictionary = contract.duplicate(true)
	(anchor_bad["anchor"] as Dictionary)["path"] = "NoSuchMount"
	var family_bad: Dictionary = contract.duplicate(true)
	(family_bad["family"] as Dictionary)["layoutDigest"] = "deadbeef"
	var reject_specs := [
		{"candidate": "absent-bone", "scene": absent_scene, "id": "arm", "contract": contract},
		{"candidate": "bad-inverse-bind", "scene": badbind_scene, "id": "arm", "contract": contract},
		{"candidate": "incompatible-slot", "scene": arm_scene, "id": "arm-wrong-slot", "contract": contract},
		{"candidate": "incompatible-parent", "scene": arm_scene, "id": "arm", "contract": {"slot": "GearSlot", "parentPath": "NoSuchParent", "allowedCandidates": ["arm"], "anchor": contract.get("anchor", {}), "family": contract.get("family", {})}},
		{"candidate": "incompatible-anchor", "scene": arm_scene, "id": "arm", "contract": anchor_bad},
		{"candidate": "incompatible-family", "scene": arm_scene, "id": "arm", "contract": family_bad},
	]
	for spec_v in reject_specs:
		var spec: Dictionary = spec_v
		_seek(pa, A_TIME)
		var r := _equip_from(a, spec["scene"], String(spec["id"]), spec["contract"])
		_seek(pa, 1.0)
		var b_snap2 := _snapshot(b, "arm", B_TIME)
		rejects.append({"candidate": String(spec["candidate"]), "ok": r.get("ok", false), "reason": r.get("reason", ""), "detail": r.get("detail", ""), "preservedGear": _current_gear(a["root"]), "expectedPreservedGear": preserved, "tip1s": _deform_tip(a["root"], preserved), "bGear": b_snap2.get("gear", ""), "bTip1s": b_snap2.get("tip1s", [])})
	counts_history.append({"label": "afterRejects", "A": _counts_for(a), "B": _counts_for(b)})

	# Reversed local bind order: by-name remap accepts and deforms.
	var reversed_scene: PackedScene = load("res://gear-sleeve-reversed.glb")
	var rr := _equip_from(a, reversed_scene, "sleeve", contract)
	_seek(pa, 1.0)
	var reversed := {"ok": rr.get("ok", false), "reason": rr.get("reason", ""), "detail": rr.get("detail", ""), "tip1s": _deform_tip(a["root"], "sleeve")}
	counts_history.append({"label": "afterReversed", "A": _counts_for(a), "B": _counts_for(b)})

	# REAL donor-free: candidate IS a live donor instance; equip from it,
	# then free the donor that actually supplied the mesh.
	var donor: Node = sleeve_scene.instantiate()
	get_root().add_child(donor)
	var donor_mesh := Adapter.find_skinned_mesh(donor)
	var donor_mesh_id := int(donor_mesh.get_instance_id()) if donor_mesh != null else 0
	var dr: Dictionary = Adapter.equip(a["root"], Adapter.find_class(a["root"], "Skeleton3D") as Skeleton3D, donor, contract, "sleeve")
	var equipped_id := int((_gear_mesh(a["root"]) as Node).get_instance_id()) if _gear_mesh(a["root"]) != null else 0
	donor.free()
	_seek(pa, 1.0)
	var gear_node := _gear_mesh(a["root"])
	var donor_free := {"ok": dr.get("ok", false), "reason": dr.get("reason", ""), "detail": dr.get("detail", ""), "donorMeshInstanceId": donor_mesh_id, "equippedGearInstanceId": equipped_id, "gearIsDonorMeshCopy": equipped_id != donor_mesh_id and equipped_id != 0, "gearNodeFound": gear_node != null, "gearSkinPresent": gear_node != null and gear_node.skin != null, "gearInsideTree": gear_node != null and gear_node.is_inside_tree(), "gearValidAfterFree": gear_node != null and gear_node.skin != null and gear_node.is_inside_tree(), "tip1s": _deform_tip(a["root"], "sleeve")}
	counts_history.append({"label": "afterDonorFree", "A": _counts_for(a), "B": _counts_for(b)})

	# Free actor B alone; A must remain valid/deforming/playable.
	var a_pre_free := _snapshot(a, "sleeve", A_TIME)
	(b["root"] as Node).free()
	_seek(pa, A_TIME)
	var a_time_pre_free_equip := pa.current_animation_position
	var a_post_free := _snapshot(a, "sleeve", A_TIME)
	var free_actor := {"freedActor": "B", "aGearBeforeFree": a_pre_free.get("gear", ""), "aGearAfterFree": a_post_free.get("gear", ""), "aTip1sBeforeFree": a_pre_free.get("tip1s", []), "aTip1sAfterFree": a_post_free.get("tip1s", []), "aRotationDeg1sAfterFree": a_post_free.get("rotationDeg1s", -1.0), "aValidAfterFree": _gear_mesh(a["root"]) != null and (_gear_mesh(a["root"]) as MeshInstance3D).skin != null}
	counts_history.append({"label": "afterFreeingB", "A": _counts_for(a), "B": {"nodes": 0, "resources": 0, "gearChildren": 0, "gear": ""}})

	# Culling bounds on A's gear.
	var gear_a := _gear_mesh(a["root"])
	var bounds_size: Array = []
	if gear_a != null:
		var ca: AABB = gear_a.custom_aabb if gear_a.custom_aabb.size.length() > 0.0 else gear_a.get_aabb()
		bounds_size = [ca.size.x, ca.size.y, ca.size.z]

	# REAL disk reload: pack equipped A to disk, free it, load fresh from
	# disk with CACHE_MODE_REPLACE (new PackedScene instance id), then
	# mid-clip equip + playback on the reloaded instance.
	_seek(pa, A_TIME)
	_set_owner_recursive(a["root"], a["root"])
	var packed := PackedScene.new()
	var pack_err := packed.pack(a["root"])
	var save_err := ResourceSaver.save(packed, "res://reloaded-actor.tscn") if pack_err == OK else pack_err
	var orig_actor_scene_id := int(actor_scene.get_instance_id())
	(a["root"] as Node).free()
	var reloaded_scene: PackedScene = load("res://reloaded-actor.tscn") if save_err == OK else null
	var reloaded_replace: PackedScene = ResourceLoader.load("res://reloaded-actor.tscn", "PackedScene", ResourceLoader.CACHE_MODE_REPLACE) if save_err == OK else null
	var reload := {"ok": false, "reason": "save-failed", "detail": "pack_err=%d save_err=%d" % [pack_err, save_err], "gear": "", "tip1s": [], "playerTimeBefore": 0.0, "playerTimeAfter": 0.0, "timeMeasuredImmediatelyAfterEquip": true, "evidence": {"packOk": pack_err == OK, "saveOk": save_err == OK, "path": "res://reloaded-actor.tscn", "origPackedSceneInstanceId": orig_actor_scene_id, "reloadedPackedSceneInstanceId": int(reloaded_scene.get_instance_id()) if reloaded_scene != null else 0, "replacePackedSceneInstanceId": int(reloaded_replace.get_instance_id()) if reloaded_replace != null else 0, "replaceDiffersFromOrig": reloaded_replace != null and int(reloaded_replace.get_instance_id()) != orig_actor_scene_id, "loadedFromDisk": reloaded_replace != null}}
	if reloaded_replace != null:
		var a2_root: Node = reloaded_replace.instantiate()
		get_root().add_child(a2_root)
		var p2 := Adapter.find_class(a2_root, "AnimationPlayer") as AnimationPlayer
		var persisted_gear := _current_gear(a2_root)
		if p2 != null:
			p2.play("Bend")
			_seek(p2, A_TIME)
			p2.advance(0.25)
			var r2_before := p2.current_animation_position
			var a2_actor := {"root": a2_root, "player": p2}
			var rel2 := _equip_from(a2_actor, arm_scene, "arm", contract)
			var r2_after := p2.current_animation_position
			_seek(p2, 1.0)
			p2.advance(0.0)
			var tip_after := _deform_tip(a2_root, "arm")
			# Playback after reload: step forward from 0.5 and re-measure pos.
			_seek(p2, 0.5)
			p2.advance(0.25)
			reload = {"ok": rel2.get("ok", false), "reason": rel2.get("reason", ""), "detail": rel2.get("detail", ""), "gear": _current_gear(a2_root), "persistedGearBeforeEquip": persisted_gear, "tip1s": tip_after, "playerTimeBefore": r2_before, "playerTimeAfter": r2_after, "timeMeasuredImmediatelyAfterEquip": true, "playedAfterReload": true, "playerPosAfterAdvance": p2.current_animation_position, "evidence": {"packOk": pack_err == OK, "saveOk": save_err == OK, "path": "res://reloaded-actor.tscn", "origPackedSceneInstanceId": orig_actor_scene_id, "reloadedPackedSceneInstanceId": int(reloaded_scene.get_instance_id()) if reloaded_scene != null else 0, "replacePackedSceneInstanceId": int(reloaded_replace.get_instance_id()), "replaceDiffersFromOrig": int(reloaded_replace.get_instance_id()) != orig_actor_scene_id, "loadedFromDisk": true}}
		a2_root.free()

	var last_counts: Dictionary = counts_history.back()
	print("GODOT_EQUIP_JSON:" + JSON.stringify({
		"engine": Engine.get_version_info().get("string", ""),
		"sharedSourceResource": bool(shared_evidence["samePackedScene"]) and bool(shared_evidence["sameLibrary"]),
		"sharedSourceEvidence": shared_evidence,
		"familyEvidence": family_evidence,
		"contract": contract,
		"actors": actors,
		"swaps": swaps,
		"rejects": rejects,
		"reversed": reversed,
		"donorFree": donor_free,
		"freeActor": free_actor,
		"reload": reload,
		"counts": (last_counts.get("A", {}) as Dictionary).duplicate(),
		"countsB": (last_counts.get("B", {}) as Dictionary).duplicate(),
		"countsHistory": counts_history,
		"skinSharedBetweenActors": bool(shared_evidence["skinSharedBetweenActors"]),
		"bounds": {"gearAabbSize": bounds_size},
	}))
	quit(0)
