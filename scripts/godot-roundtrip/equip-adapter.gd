extends RefCounted
## M2 reference equip adapter (lowpoly-modler-g833.17).
## Resolves the family contract against an imported actor Skeleton3D,
## remaps a candidate module's Skin binds by bone NAME into a fresh
## per-actor Skin (rest space preserved: actor global-rest inverses),
## and attaches the candidate BEFORE removing the previous gear in the
## slot. Any validation failure rejects without touching the slot.

const BIND_TOLERANCE := 0.002

static func find_class(node: Node, cls: String) -> Node:
	if node.is_class(cls):
		return node
	for c in node.get_children():
		var r := find_class(c, cls)
		if r != null:
			return r
	return null

static func find_skinned_mesh(root: Node) -> MeshInstance3D:
	var found: MeshInstance3D = null
	var stack: Array = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is MeshInstance3D and (n as MeshInstance3D).skin != null:
			found = n as MeshInstance3D
			break
		for c in n.get_children():
			stack.append(c)
	return found

static func count_nodes(root: Node) -> int:
	var n := 1
	for c in root.get_children():
		n += count_nodes(c)
	return n

static func count_resources(root: Node, seen: Dictionary) -> void:
	var stack: Array = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is MeshInstance3D:
			var mi := n as MeshInstance3D
			if mi.mesh != null:
				seen[mi.mesh.get_instance_id()] = mi.mesh.resource_path
			if mi.skin != null:
				seen[mi.skin.get_instance_id()] = mi.skin.resource_path
			if mi.mesh != null and mi.mesh.get_surface_count() > 0:
				var mat = mi.get_surface_override_material(0)
				if mat != null:
					seen[mat.get_instance_id()] = mat.resource_path
		for c in n.get_children():
			stack.append(c)

static func _fnv1a(s: String) -> String:
	var h := 2166136261
	for b in s.to_utf8_buffer():
		h = (h ^ int(b)) & 0xffffffff
		h = (h * 16777619) & 0xffffffff
	return "%08x" % h

static func _fmt3(v: Vector3) -> String:
	return "%.3f,%.3f,%.3f" % [v.x, v.y, v.z]

## Family layout digest over (name,parent,global-rest-origin) in contract
## joint order, prefixed by family profile|namespace|revision. Must agree
## with the digest equip.ts derives from the production plan
## (planSkeletalExport + familyJointRestMatrices) via the same FNV-1a.
static func layout_digest(skeleton: Skeleton3D, family: Dictionary) -> String:
	var parts: Array = []
	var order: Array = family.get("jointOrder", [])
	for name_v in order:
		var idx := skeleton.find_bone(String(name_v))
		if idx < 0:
			parts.append("%s^MISSING^0.000,0.000,0.000" % String(name_v))
			continue
		var pidx := skeleton.get_bone_parent(idx)
		var pname := String(skeleton.get_bone_name(pidx)) if pidx >= 0 else ""
		parts.append("%s^%s^%s" % [String(name_v), pname, _fmt3(skeleton.get_bone_global_rest(idx).origin)])
	var canonical := "%s|%s|%d|%s" % [String(family.get("profile", "")), String(family.get("namespace", "")), int(family.get("revision", 1)), ";".join(parts)]
	return _fnv1a(canonical)

## Resolve the rigid slot mount/anchor: slot node must exist under the
## contract parentPath, be of the declared kind, be a direct child of that
## parent, and its anchorBinding bone must exist on the actor skeleton.
static func resolve_anchor(actor_root: Node, actor_skel: Skeleton3D, contract: Dictionary) -> Dictionary:
	var anchor: Dictionary = contract.get("anchor", {})
	if anchor.is_empty():
		return {"ok": true, "reason": "ok", "anchorBinding": "", "mount": null}
	var mount_path := String(anchor.get("path", contract.get("slot", "GearSlot")))
	var kind := String(anchor.get("kind", "Node3D"))
	var parent_path := String(anchor.get("parentPath", contract.get("parentPath", ".")))
	var parent: Node = actor_root if parent_path == "." else actor_root.get_node_or_null(NodePath(parent_path))
	if parent == null:
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor parentPath '%s' absent" % parent_path}
	var mount := parent.get_node_or_null(NodePath(mount_path)) as Node
	if mount != null and mount_path.contains("/"):
		mount = actor_root.get_node_or_null(NodePath(parent_path + "/" + mount_path)) if parent_path != "." else actor_root.get_node_or_null(NodePath(mount_path))
	if mount == null:
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor mount '%s' absent under '%s'" % [mount_path, parent_path]}
	if not mount.is_class(kind):
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor mount '%s' kind %s want %s" % [mount_path, mount.get_class(), kind]}
	if mount.get_parent() != parent:
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor mount '%s' parentage wrong (want direct child of '%s')" % [mount_path, parent_path]}
	var binding := String(anchor.get("anchorBinding", ""))
	if binding != "" and (actor_skel == null or actor_skel.find_bone(binding) < 0):
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor binding bone '%s' absent from actor skeleton" % binding}
	var kinds: Array = anchor.get("kinds", [])
	if not kinds.is_empty() and not kinds.has("skin"):
		return {"ok": false, "reason": "incompatible-anchor", "detail": "anchor kinds %s do not include 'skin'" % str(kinds)}
	return {"ok": true, "reason": "ok", "anchorBinding": binding, "mount": mount}

## Family rest/parentage contract: skeleton bone set, parents and global
## rest origins must match contract.family.joints, and the computed
## layout digest must equal contract.family.layoutDigest.
static func family_matches(skeleton: Skeleton3D, contract: Dictionary, label: String) -> Dictionary:
	var family: Dictionary = contract.get("family", {})
	if family.is_empty() or skeleton == null:
		return {"ok": false, "reason": "incompatible-family", "detail": "%s: no family contract / no skeleton" % label, "digest": ""}
	var joints: Array = family.get("joints", [])
	if skeleton.get_bone_count() != joints.size():
		return {"ok": false, "reason": "incompatible-family", "detail": "%s: bone count %d want %d" % [label, skeleton.get_bone_count(), joints.size()], "digest": layout_digest(skeleton, family)}
	for jv in joints:
		var j: Dictionary = jv
		var idx := skeleton.find_bone(String(j["name"]))
		if idx < 0:
			return {"ok": false, "reason": "incompatible-family", "detail": "%s: bone '%s' absent" % [label, String(j["name"])], "digest": layout_digest(skeleton, family)}
		var pidx := skeleton.get_bone_parent(idx)
		var pname := String(skeleton.get_bone_name(pidx)) if pidx >= 0 else ""
		if pname != String(j.get("parent", "")):
			return {"ok": false, "reason": "incompatible-family", "detail": "%s: bone '%s' parent '%s' want '%s'" % [label, String(j["name"]), pname, String(j.get("parent", ""))], "digest": layout_digest(skeleton, family)}
		var want_o: Array = j.get("origin", [])
		var got_o := skeleton.get_bone_global_rest(idx).origin
		if want_o.size() == 3 and got_o.distance_to(Vector3(float(want_o[0]), float(want_o[1]), float(want_o[2]))) > BIND_TOLERANCE:
			return {"ok": false, "reason": "incompatible-family", "detail": "%s: bone '%s' global rest %s want %s" % [label, String(j["name"]), str(got_o), str(want_o)], "digest": layout_digest(skeleton, family)}
	var digest := layout_digest(skeleton, family)
	if digest != String(family.get("layoutDigest", "")):
		return {"ok": false, "reason": "incompatible-family", "detail": "%s: layout digest %s want %s" % [label, digest, String(family.get("layoutDigest", ""))], "digest": digest}
	return {"ok": true, "reason": "ok", "digest": digest}

## Validate candidate (already instantiated, donor skeleton present)
## against the actor skeleton + contract. Returns {ok, reason, remap}
## where remap is [{donor_bind, bone_name, actor_idx, bind_pose}].
## reason classes: absent-bone | bad-inverse-bind | incompatible-slot |
## incompatible-parent | ok. No actor mutation happens here.
static func validate_candidate(actor_root: Node, actor_skel: Skeleton3D, candidate: Node, contract: Dictionary) -> Dictionary:
	var cand_mesh := find_skinned_mesh(candidate)
	if cand_mesh == null or actor_skel == null:
		return {"ok": false, "reason": "incompatible-slot", "detail": "candidate has no skinned mesh"}
	var donor_skel := find_class(candidate, "Skeleton3D") as Skeleton3D
	if donor_skel == null:
		return {"ok": false, "reason": "absent-bone", "detail": "candidate has no Skeleton3D"}
	var parent_path := String(contract.get("parentPath", "."))
	if parent_path != "." and actor_root.get_node_or_null(NodePath(parent_path)) == null:
		return {"ok": false, "reason": "incompatible-parent", "detail": "parentPath '%s' absent under actor" % parent_path}
	var anchor_v := resolve_anchor(actor_root, actor_skel, contract)
	if not anchor_v["ok"]:
		return {"ok": false, "reason": "incompatible-anchor", "detail": String(anchor_v.get("detail", ""))}
	var actor_fam := family_matches(actor_skel, contract, "actor")
	if not actor_fam["ok"]:
		return {"ok": false, "reason": "incompatible-family", "detail": String(actor_fam.get("detail", "")), "digest": actor_fam.get("digest", "")}
	# Donor family check runs AFTER the bind loop below so a donor missing
	# a bone classifies absent-bone (more specific) rather than family.
	var skin: Skin = cand_mesh.skin
	var remap: Array = []
	for i in range(skin.get_bind_count()):
		var donor_idx := skin.get_bind_bone(i)
		var bone_name := ""
		if donor_idx >= 0 and donor_idx < donor_skel.get_bone_count():
			bone_name = String(donor_skel.get_bone_name(donor_idx))
		if bone_name == "":
			# Named-skin imports can report bind_bone -1; name the bind by
			# its NEAREST donor global-rest inverse. A corrupted bind then
			# still names its bone and is caught by the rest-space check
			# below as bad-inverse-bind, not misread as an absent bone.
			var pose: Transform3D = skin.get_bind_pose(i)
			var best := -1
			var best_d := INF
			for bi in range(donor_skel.get_bone_count()):
				var rest_inv: Transform3D = donor_skel.get_bone_global_rest(bi).affine_inverse()
				var d := pose.origin.distance_to(rest_inv.origin)
				if d < best_d:
					best_d = d
					best = bi
			if best >= 0:
				bone_name = String(donor_skel.get_bone_name(best))
		if bone_name == "":
			return {"ok": false, "reason": "absent-bone", "detail": "bind %d names no donor bone" % i}
		var actor_idx := actor_skel.find_bone(bone_name)
		if actor_idx < 0:
			return {"ok": false, "reason": "absent-bone", "detail": "bone '%s' absent from actor skeleton" % bone_name}
		# Rest-space check: candidate bind must equal actor global-rest inverse.
		var expected: Transform3D = actor_skel.get_bone_global_rest(actor_idx).affine_inverse()
		var got: Transform3D = skin.get_bind_pose(i)
		var origin_err := got.origin.distance_to(expected.origin)
		var angle_err := got.basis.get_rotation_quaternion().angle_to(expected.basis.get_rotation_quaternion())
		if origin_err > BIND_TOLERANCE or angle_err > 0.01:
			return {"ok": false, "reason": "bad-inverse-bind", "detail": "bind for '%s' origin_err=%.4f angle_err=%.4f (rest space not preserved)" % [bone_name, origin_err, angle_err]}
		remap.append({"donor_bind": i, "bone_name": bone_name, "actor_idx": actor_idx, "bind_pose": got})
	var donor_fam := family_matches(donor_skel, contract, "donor")
	if not donor_fam["ok"]:
		return {"ok": false, "reason": "incompatible-family", "detail": String(donor_fam.get("detail", "")), "digest": donor_fam.get("digest", "")}
	return {"ok": true, "reason": "ok", "remap": remap}

## Build a fresh per-actor Skin with binds remapped to actor bone indices.
## Bind ORDER follows the candidate's local bind order (reversed modules
## keep their order; indices are remapped by name, poses unchanged), so
## mesh JOINTS indices stay valid and no source Skin is mutated/shared.
static func build_actor_skin(remap: Array) -> Skin:
	var skin := Skin.new()
	for entry_v in remap:
		var e: Dictionary = entry_v
		skin.add_bind(int(e["actor_idx"]), e["bind_pose"] as Transform3D)
	return skin

static func get_slot(actor_root: Node, slot_name: String, create: bool) -> Node3D:
	var existing := actor_root.get_node_or_null(NodePath(slot_name)) as Node3D
	if existing != null:
		return existing
	if not create:
		return null
	var slot := Node3D.new()
	slot.name = slot_name
	actor_root.add_child(slot)
	return slot

## Transactional equip: validate fully, duplicate the candidate mesh
## (independent of the donor instance), attach it into the slot, and
## only then free the previously equipped gear. Returns a report dict;
## on rejection the previous gear is untouched.
static func equip(actor_root: Node, actor_skel: Skeleton3D, candidate: Node, contract: Dictionary, candidate_id: String) -> Dictionary:
	var slot_name := String(contract.get("slot", "GearSlot"))
	var allowed: Array = contract.get("allowedCandidates", [])
	if not allowed.is_empty() and not allowed.has(candidate_id):
		return {"ok": false, "reason": "incompatible-slot", "detail": "candidate '%s' not allowed in slot '%s'" % [candidate_id, slot_name]}
	var verdict := validate_candidate(actor_root, actor_skel, candidate, contract)
	if not verdict["ok"]:
		return verdict
	var cand_mesh := find_skinned_mesh(candidate)
	var gear := cand_mesh.duplicate() as MeshInstance3D
	if gear == null:
		return {"ok": false, "reason": "incompatible-slot", "detail": "candidate mesh duplicate failed"}
	gear.skin = build_actor_skin(verdict["remap"])
	var slot := get_slot(actor_root, slot_name, true)
	# Attach candidate first...
	slot.add_child(gear)
	gear.skeleton = gear.get_path_to(actor_skel)
	# Valid culling bounds even for flat (zero-depth) skinned meshes.
	var aabb: AABB = gear.get_aabb()
	if aabb.size.x < 0.02 or aabb.size.y < 0.02 or aabb.size.z < 0.02:
		aabb.size = Vector3(maxf(aabb.size.x, 0.02), maxf(aabb.size.y, 0.02), maxf(aabb.size.z, 0.02))
	gear.custom_aabb = aabb
	# ...then remove previous gear in the same slot.
	for c in slot.get_children():
		if c != gear:
			slot.remove_child(c)
			c.free()
	# Name only after the old gear is gone (same-gear re-equip would
	# otherwise auto-rename the candidate on attach).
	gear.name = "Gear_" + candidate_id
	return {"ok": true, "reason": "ok", "remap_count": (verdict["remap"] as Array).size()}
