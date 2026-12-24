extends SceneTree
## Model/library pair verification: load one imported AnimationLibrary
## and attach it to fresh instances of each imported model scene.
## For every pair, report clip durations + raw track paths, per-track
## node resolution, rest transforms (before any playback) and sampled
## local transforms at fixed times. Prints one GODOT_PAIR_JSON line.
## Args after `--`: <library.glb> <model.glb>...

const SAMPLE_TIMES := [0.0, 0.25, 0.5, 0.75, 1.0]

func _init() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() < 2:
		printerr("PAIR_FAILED:need library and at least one model argument")
		quit(3)
		return
	var lib_name: String = args[0]
	var lib = load("res://" + lib_name)
	if lib == null or not (lib is AnimationLibrary):
		printerr("PAIR_FAILED:library did not import as AnimationLibrary: " + lib_name)
		quit(3)
		return
	var library_info := {"clips": {}}
	for clip_name in lib.get_animation_list():
		var anim: Animation = lib.get_animation(clip_name)
		var tracks: Array = []
		for ti in range(anim.get_track_count()):
			tracks.append(str(anim.track_get_path(ti)))
		library_info["clips"][str(clip_name)] = {"duration": anim.length, "tracks": tracks}

	var models: Array = []
	for mi in range(1, args.size()):
		models.append(_check_model(lib, str(args[mi])))
	print("GODOT_PAIR_JSON:" + JSON.stringify({"library": library_info, "models": models}))
	quit(0)

func _check_model(lib: AnimationLibrary, glb_name: String) -> Dictionary:
	var packed: PackedScene = load("res://" + glb_name)
	if packed == null:
		printerr("PAIR_FAILED:model did not load: " + glb_name)
		quit(3)
		return {}
	var clip_names := lib.get_animation_list()
	# Track node paths per clip, from the library itself.
	var track_nodes := {}
	for clip_name in clip_names:
		var anim: Animation = lib.get_animation(clip_name)
		var nodes: Array = []
		for ti in range(anim.get_track_count()):
			var node_path := str(anim.track_get_path(ti).get_concatenated_subnames())
			# track_get_path subname is the property; node part precedes ':'.
			var raw := str(anim.track_get_path(ti))
			var colon := raw.find(":")
			node_path = raw.substr(0, colon) if colon >= 0 else raw
			if not nodes.has(node_path):
				nodes.append(node_path)
		track_nodes[str(clip_name)] = nodes

	var rests := {}
	var resolved := {}
	var samples := {}

	for clip_name in clip_names:
		var clip := str(clip_name)
		var root = packed.instantiate()
		get_root().add_child(root)
		var player := AnimationPlayer.new()
		player.name = "PairPlayer"
		root.add_child(player)
		player.root_node = player.get_path_to(root)
		player.add_animation_library("", lib)

		if clip == str(clip_names[0]):
			for any_clip in clip_names:
				for node_path in track_nodes[str(any_clip)]:
					if not rests.has(node_path):
						rests[node_path] = _transform_of(root, node_path)

		var clip_resolved := {}
		for node_path in track_nodes[clip]:
			clip_resolved[node_path] = root.get_node_or_null(NodePath(node_path)) != null
		resolved[clip] = clip_resolved

		var clip_samples := {}
		player.play(clip_name)
		for t in SAMPLE_TIMES:
			player.seek(t, true)
			player.advance(0.0)
			var at_time := {}
			for node_path in track_nodes[clip]:
				at_time[node_path] = _transform_of(root, node_path)
			clip_samples[str(t)] = at_time
		samples[clip] = clip_samples

		get_root().remove_child(root)
		root.free()
	return {"file": glb_name, "rests": rests, "resolved": resolved, "samples": samples}

func _transform_of(root: Node, node_path: String) -> Dictionary:
	var node = root.get_node_or_null(NodePath(node_path))
	if node == null or not (node is Node3D):
		return {}
	var n3 := node as Node3D
	return {
		"position": [n3.position.x, n3.position.y, n3.position.z],
		"quaternion": [n3.quaternion.x, n3.quaternion.y, n3.quaternion.z, n3.quaternion.w],
		"scale": [n3.scale.x, n3.scale.y, n3.scale.z],
	}
