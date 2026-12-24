extends SceneTree
## V2 mixed-family probe: import-clean package play + hot-swap.
## Reads res://mixed-spec.json {libraries:[{file,profile}],models:[file],
## modules:[{file,anchor,file2}], clips:[name]}. Prints GODOT_MIXED_JSON.
## Hot-swap: find anchor node by stable NAME in first model, attach module
## instance, remove it, attach replacement module — no node-path repair.

func _init() -> void:
	_run.call_deferred()

func _find_by_name(node: Node, want: String) -> Node:
	if node.name == want:
		return node
	for c in node.get_children():
		var r := _find_by_name(c, want)
		if r != null:
			return r
	return null

func _find_player(node: Node) -> AnimationPlayer:
	if node is AnimationPlayer:
		return node as AnimationPlayer
	for c in node.get_children():
		var r := _find_player(c)
		if r != null:
			return r
	return null

func _run() -> void:
	var failures: Array = []
	var f := FileAccess.open("res://mixed-spec.json", FileAccess.READ)
	if f == null:
		print("GODOT_MIXED_JSON:" + JSON.stringify({"ok": false, "failures": ["mixed-spec.json missing"]}))
		quit(3)
		return
	var spec: Dictionary = JSON.parse_string(f.get_as_text())
	var libs_info: Array = []
	for entry in spec.get("libraries", []):
		var lib = load("res://" + str(entry.get("file", "")))
		var info := {"file": str(entry.get("file", "")), "clips": [], "is_library": lib is AnimationLibrary}
		if lib is AnimationLibrary:
			for cn in lib.get_animation_list():
				info["clips"].append(str(cn))
		else:
			# skeletal/rigid library may import as scene with AnimationPlayer (bundled fallback)
			var ps: PackedScene = lib as PackedScene
			if ps != null:
				var inst: Node = ps.instantiate()
				get_root().add_child(inst)
				var pl := _find_player(inst)
				if pl != null:
					for cn in pl.get_animation_list():
						info["clips"].append(str(cn))
					info["bundled_player"] = true
				inst.queue_free()
		if info["clips"].is_empty():
			failures.append("library %s exposes no clips" % str(entry.get("file", "")))
		libs_info.append(info)

	var models_info: Array = []
	for mf in spec.get("models", []):
		var ps2: PackedScene = load("res://" + str(mf))
		if ps2 == null:
			failures.append("model %s did not load" % str(mf))
			models_info.append({"file": str(mf), "ok": false})
			continue
		var root: Node = ps2.instantiate()
		get_root().add_child(root)
		var player := _find_player(root)
		var clips_played: Array = []
		if player != null:
			for cn in player.get_animation_list():
				player.play(str(cn))
				player.seek(player.current_animation_length * 0.5, true)
				clips_played.append(str(cn))
		models_info.append({"file": str(mf), "ok": true, "bundled_clips": clips_played})
		root.queue_free()

	# Library pairing: attach EACH library to EVERY model, seek clips, check tracks resolve.
	for entry in spec.get("libraries", []):
		var lib2 = load("res://" + str(entry.get("file", "")))
		if not (lib2 is AnimationLibrary):
			continue
		for mf3 in spec.get("models", []):
			var ps3: PackedScene = load("res://" + str(mf3))
			if ps3 == null:
				failures.append("library pairing model %s did not load" % str(mf3))
				continue
			var root3: Node = ps3.instantiate()
			get_root().add_child(root3)
			var pl3 := AnimationPlayer.new()
			pl3.name = "MixedPlayer"
			root3.add_child(pl3)
			pl3.root_node = pl3.get_path_to(root3)
			pl3.add_animation_library("", lib2)
			for cn in lib2.get_animation_list():
				var anim: Animation = lib2.get_animation(str(cn))
				for ti in range(anim.get_track_count()):
					var raw := str(anim.track_get_path(ti))
					var colon := raw.find(":")
					var np: String = raw.substr(0, colon) if colon >= 0 else raw
					if np != "" and root3.get_node_or_null(NodePath(np)) == null and _find_by_name(root3, np.get_slice("/", np.get_slice_count("/") - 1)) == null:
						failures.append("library %s track %s unresolved in %s" % [str(entry.get("file", "")), raw, str(mf3)])
				pl3.play(str(cn))
				pl3.seek(anim.length * 0.5, true)
			root3.queue_free()

	# Hot-swap: attach module under REAL anchor node, remove it, attach replacement
	# candidate (file2), verify old gone and new present under same anchor. Missing
	# anchor or missing file2 is a FAILURE, never tolerated.
	var swap_info := {"attempted": false, "ok": false}
	for mod in spec.get("modules", []):
		swap_info["attempted"] = true
		var anchor_name := str(mod.get("anchor", ""))
		var file_old := str(mod.get("file", ""))
		var file_new := str(mod.get("file2", ""))
		swap_info["anchor"] = anchor_name
		swap_info["old_file"] = file_old
		swap_info["new_file"] = file_new
		if spec.get("models", []).is_empty():
			failures.append("hot-swap: no model to anchor module %s" % file_old)
			swap_info["ok"] = false
			break
		var ps4: PackedScene = load("res://" + str(spec["models"][0]))
		if ps4 == null:
			failures.append("hot-swap: model %s did not load" % str(spec["models"][0]))
			swap_info["ok"] = false
			break
		var root4: Node = ps4.instantiate()
		get_root().add_child(root4)
		var anchor := _find_by_name(root4, anchor_name) if anchor_name != "" else null
		if anchor == null:
			failures.append("hot-swap anchor_missing: '%s' not found by name in %s (module %s)" % [anchor_name, str(spec["models"][0]), file_old])
			swap_info["anchor_missing"] = anchor_name
			swap_info["ok"] = false
			root4.queue_free()
			break
		swap_info["anchor_path"] = str(anchor.get_path())
		var ok_all := true
		var old_inst: Node = null
		var old_scene := ""
		var mps_old: PackedScene = load("res://" + file_old) as PackedScene
		if mps_old == null:
			failures.append("module %s did not load" % file_old)
			ok_all = false
		else:
			old_inst = mps_old.instantiate()
			old_scene = old_inst.get_scene_file_path()
			anchor.add_child(old_inst)
			if old_inst.get_parent() != anchor:
				failures.append("module %s failed to attach under anchor %s" % [file_old, anchor_name])
				ok_all = false
			anchor.remove_child(old_inst)
			swap_info["old_root"] = str(old_inst.name)
			old_inst.free()
		if file_new == "":
			failures.append("hot-swap: no replacement candidate (file2) staged for module %s" % file_old)
			ok_all = false
		else:
			var mps_new: PackedScene = load("res://" + file_new) as PackedScene
			if mps_new == null:
				failures.append("replacement module %s did not load" % file_new)
				ok_all = false
			else:
				var new_inst: Node = mps_new.instantiate()
				var new_scene := new_inst.get_scene_file_path()
				anchor.add_child(new_inst)
				var still_attached_old := false
				for c in anchor.get_children():
					if c == old_inst:
						still_attached_old = true
				if new_inst.get_parent() != anchor or still_attached_old or (old_inst != null and new_inst == old_inst):
					failures.append("hot-swap replacement %s not correctly installed under anchor %s (old still attached=%s)" % [file_new, anchor_name, str(still_attached_old)])
					ok_all = false
				swap_info["replaced"] = ok_all and new_inst.get_parent() == anchor and not still_attached_old
				swap_info["new_root"] = str(new_inst.name)
				swap_info["new_scene_file"] = new_scene
				swap_info["old_scene_file"] = old_scene
				anchor.remove_child(new_inst)
				new_inst.free()
		swap_info["ok"] = ok_all
		root4.queue_free()
		break

	print("GODOT_MIXED_JSON:" + JSON.stringify({
		"ok": failures.is_empty(),
		"engine": Engine.get_version_info().get("string", ""),
		"libraries": libs_info, "models": models_info, "hot_swap": swap_info,
		"failures": failures,
	}))
	quit(0 if failures.is_empty() else 1)
