# -*- coding: utf-8 -*-
"""D7 disposable Unreal Editor Utility Python probe template.

Invoked by `scripts/unreal-probe/runner.mjs` inside an Unreal Editor process:

    UnrealEditor-Cmd <disposable.uproject> \
      -ExecutePythonScript=scripts/unreal-probe/ue_probe_template.py \
      -unattended -nop4 -nosplash -NullRHI

Configuration (environment variables, never paths baked into this template):
    UNREAL_PROBE_SPEC   path to the JSON probe spec produced by runner.mjs
    UNREAL_PROBE_REPORT path to write the JSON result
    UNREAL_PROBE_KEEP   '1' keeps disposable /Game/UnrealProbe assets

This template never mutates the source fixture. It writes only to
`/Game/UnrealProbe/{Original,Retimed}` inside the disposable project and
reports the real engine/importer/plugin versions, measured axis conversion,
pose/timing errors, event order, duplicate-instance identity, material and
lighting units, and exclusions. Version-specific API differences are recorded
as `apiWarnings` or `exclusions`, never hidden behind a success claim.
"""

import hashlib
import json
import math
import os
import sys
import traceback

MARKER = "UNREAL_PROBE_REPORT_JSON:"
DEFAULT_UNITS_PER_METRE = 100.0


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _files_sha256(root):
    hashes = {}
    if not root or not os.path.isdir(root):
        return hashes
    for base, _dirs, files in os.walk(root):
        for name in sorted(files):
            path = os.path.join(base, name)
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            hashes[rel] = _sha256(path)
    return hashes


def _vec_equal(a, b, tolerance=1e-3):
    return all(abs(a.get(k, 0.0) - b.get(k, 0.0)) <= tolerance for k in ("x", "y", "z"))


def _vec_to_unreal(value, units_per_metre=DEFAULT_UNITS_PER_METRE):
    # Candidate glTF (+Y up, RHS) -> Unreal (+Z up, LHS) axis map:
    # (x, y, z)_gltf -> (-z, x, y)_ue * 100
    return unreal.Vector(
        -float(value.get("z", 0.0)) * units_per_metre,
        float(value.get("x", 0.0)) * units_per_metre,
        float(value.get("y", 0.0)) * units_per_metre,
    )


def _quat_to_unreal(q):
    # Reflection conjugation R * M(q) * R^T with R = [[0,0,-1],[1,0,0],[0,1,0]].
    x, y, z, w = float(q["x"]), float(q["y"]), float(q["z"]), float(q["w"])
    m = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    r = [[0, 0, -1], [1, 0, 0], [0, 1, 0]]
    rt = [[0, 1, 0], [0, 0, 1], [-1, 0, 0]]

    def mul(a, b):
        return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]

    n = mul(mul(r, m), rt)
    trace = n[0][0] + n[1][1] + n[2][2]
    if trace > 0:
        s = (trace + 1.0) ** 0.5 * 2
        qw, qx, qy, qz = 0.25 * s, (n[2][1] - n[1][2]) / s, (n[0][2] - n[2][0]) / s, (n[1][0] - n[0][1]) / s
    elif n[0][0] > n[1][1] and n[0][0] > n[2][2]:
        s = (1 + n[0][0] - n[1][1] - n[2][2]) ** 0.5 * 2
        qw, qx, qy, qz = (n[2][1] - n[1][2]) / s, 0.25 * s, (n[0][1] + n[1][0]) / s, (n[0][2] + n[2][0]) / s
    elif n[1][1] > n[2][2]:
        s = (1 + n[1][1] - n[0][0] - n[2][2]) ** 0.5 * 2
        qw, qx, qy, qz = (n[0][2] - n[2][0]) / s, (n[0][1] + n[1][0]) / s, 0.25 * s, (n[1][2] + n[2][1]) / s
    else:
        s = (1 + n[2][2] - n[0][0] - n[1][1]) ** 0.5 * 2
        qw, qx, qy, qz = (n[1][0] - n[0][1]) / s, (n[0][2] + n[2][0]) / s, (n[1][2] + n[2][1]) / s, 0.25 * s
    length = (qx * qx + qy * qy + qz * qz + qw * qw) ** 0.5
    return unreal.Quat(qx / length, qy / length, qz / length, qw / length)


def _engine_versions(unreal_module, api_warnings):
    info = {
        "engineVersion": None,
        "engineDir": None,
        "projectDir": None,
        "importerPath": None,
        "importerVersion": None,
        "pythonPlugin": None,
        "pluginVersions": {},
    }
    try:
        info["engineVersion"] = unreal_module.SystemLibrary.get_engine_version()
    except Exception as exc:
        api_warnings.append("SystemLibrary.get_engine_version: " + str(exc))
    for key, getter in (
        ("engineDir", lambda: unreal_module.Paths.engine_dir()),
        ("projectDir", lambda: unreal_module.Paths.project_dir()),
    ):
        try:
            info[key] = getter()
        except Exception as exc:
            api_warnings.append("Paths." + key + ": " + str(exc))
    try:
        plugin_lib = getattr(unreal_module, "PluginBlueprintLibrary", None)
        if plugin_lib is not None:
            for name in ("PythonScriptPlugin", "Interchange", "InterchangeEditor", "GLTFImporter"):
                try:
                    descriptor = plugin_lib.get_plugin_descriptor(name)
                    if descriptor is not None:
                        info["pluginVersions"][name] = str(descriptor.get_version())
                except Exception:
                    pass
    except Exception as exc:
        api_warnings.append("PluginBlueprintLibrary: " + str(exc))
    info["pythonPlugin"] = "PythonScriptPlugin" in info["pluginVersions"] or info["engineVersion"] is not None
    return info


def _import_glb(unreal_module, glb_path, destination_path, pin, api_warnings, exclusions):
    """Pinned import path: Interchange glTF first, AssetImportTask fallback."""
    importer_module = None
    if pin in ("interchange-gltf", "auto"):
        try:
            interchange_manager = getattr(unreal_module, "InterchangeManager", None)
            if interchange_manager is not None:
                get_scripted = getattr(interchange_manager, "get_interchange_manager_scripted", None)
                if get_scripted is not None:
                    manager = get_scripted()
                    params = getattr(unreal_module, "InterchangeImportAssetParameters", None) or getattr(unreal_module, "ImportAssetParameters", None)
                    if params is not None and hasattr(manager, "import_asset"):
                        p = params()
                        p.is_automated = True
                        p.replace_existing = True
                        if hasattr(p, "reimport"):
                            p.reimport = False
                        source_data = None
                        create_source_data = getattr(manager, "create_source_data", None)
                        if create_source_data is not None:
                            try:
                                source_data = create_source_data(glb_path)
                            except Exception as exc:
                                api_warnings.append("Interchange create_source_data: " + str(exc))
                        source = source_data if source_data is not None else glb_path
                        results = manager.import_asset(destination_path, source, p)
                        importer_module = {
                            "path": "interchange-gltf",
                            "results": [str(r) for r in (results or [])],
                            "pin": pin,
                        }
                    else:
                        api_warnings.append("InterchangeManager scripted import_asset unavailable")
        except Exception as exc:
            api_warnings.append("interchange-gltf import failed: " + str(exc))
    if importer_module is None:
        try:
            task = unreal_module.AssetImportTask()
            task.set_editor_property("filename", glb_path)
            task.set_editor_property("destination_path", destination_path)
            task.set_editor_property("automated", True)
            task.set_editor_property("replace_existing", True)
            task.set_editor_property("save", False)
            asset_tools = unreal_module.AssetToolsHelpers.get_asset_tools()
            asset_tools.import_asset_tasks([task])
            imported = [str(p) for p in (task.get_editor_property("imported_object_paths") or [])]
            importer_module = {
                "path": "legacy-asset-import-task",
                "results": imported,
                "pin": pin,
            }
            exclusions.append({
                "scope": "import-path",
                "reason": "Interchange manager unavailable; fell back to AssetImportTask (actual importer version recorded via pluginVersions)",
            })
        except Exception as exc:
            api_warnings.append("AssetImportTask import failed: " + str(exc))
    return importer_module


def _guid_of(value):
    if value is None:
        return None
    for attr in ("guid", "get_guid", "get_editor_property"):
        try:
            item = getattr(value, attr)
            if attr == "get_editor_property":
                item = item("guid")
            if callable(item):
                item = item()
            if item is not None:
                return str(item)
        except Exception:
            pass
    return str(value)


def _section_range(section):
    try:
        return int(section.get_start_frame()), int(section.get_end_frame())
    except Exception:
        r = section.get_range()
        return int(r.get_lower_bound().value), int(r.get_upper_bound().value)


def _key_frame(key):
    for getter in ("get_frame_number", "get_time"):
        try:
            value = getattr(key, getter)()
            if hasattr(value, "frame_number"):
                return int(value.frame_number.value)
            if hasattr(value, "value"):
                return int(value.value)
            return int(value)
        except Exception:
            pass
    return None


def _event_id_from_key(key):
    """Read the authored stable event id back from a Sequencer event key."""
    for prop in ("event_name", "payload", "event_reference", "bound_events"):
        try:
            value = key.get_editor_property(prop)
            if value is None:
                continue
            text = str(value)
            if "seq-probe:evt:" in text:
                start = text.index("seq-probe:evt:")
                token = text[start:].split("\"")[0].split("'")[0].split(" ")[0].split(",")[0].rstrip("}")
                return token
            if "evt-" in text:
                return text
        except Exception:
            pass
    return None


def _make_level_sequence(unreal_module, name, destination_path, cuts, events, rate, api_warnings, exclusions):
    """Author the Level Sequence and report ONLY editor-readback tracks/keys."""
    asset_tools = unreal_module.AssetToolsHelpers.get_asset_tools()
    factory = unreal_module.LevelSequenceFactoryNew()
    full_path = destination_path + "/" + name
    if unreal_module.EditorAssetLibrary.does_asset_exist(full_path):
        unreal_module.EditorAssetLibrary.delete_asset(full_path)
    sequence = asset_tools.create_asset(name, destination_path, unreal_module.LevelSequence, factory)
    if sequence is None:
        raise RuntimeError("failed to create LevelSequence " + full_path)
    frame_rate = unreal_module.FrameRate(int(rate["numerator"]), int(rate["denominator"]))
    sequence.set_display_rate(frame_rate)
    end_frame = max([int(s["endFrameExclusive"]) for s in cuts] + [0])
    sequence.set_playback_start(0)
    sequence.set_playback_end(end_frame + 1)

    binding_map = {}
    for section in cuts:
        camera_id = section["cameraId"]
        if camera_id in binding_map:
            continue
        actor_name = "UnrealProbe_" + str(camera_id).replace("-", "_")
        try:
            actor = unreal_module.EditorLevelLibrary.spawn_actor_from_class(unreal_module.CineCameraActor, unreal_module.Vector(0, 0, 0))
            actor.set_actor_label(actor_name)
            binding = sequence.add_possessable(actor)
            binding_map[camera_id] = {"actor": actor, "bindingId": _guid_of(binding.get_id())}
        except Exception as exc:
            api_warnings.append("camera possessable " + camera_id + ": " + str(exc))
            exclusions.append({"scope": "camera-binding", "cameraId": camera_id, "reason": str(exc)})

    # Author MovieSceneCameraCutTrack sections.
    try:
        cut_track = sequence.add_master_track(unreal_module.MovieSceneCameraCutTrack)
        for section in cuts:
            ms_section = cut_track.add_section()
            ms_section.set_range(int(section["startFrame"]), int(section["endFrameExclusive"]))
            binding = binding_map.get(section["cameraId"])
            if binding is not None:
                ms_section.set_camera_binding_id(binding["bindingId"])
    except Exception as exc:
        api_warnings.append("MovieSceneCameraCutTrack authoring: " + str(exc))
        exclusions.append({"scope": "camera-cuts", "reason": "camera cut track authoring failed: " + str(exc)})

    # Author MovieSceneEventTrack keys with stable payload names when supported.
    try:
        event_track = sequence.add_master_track(unreal_module.MovieSceneEventTrack)
        for event in events:
            frame = int(event["outputFrame"])
            key = event_track.add_key(unreal_module.FrameNumber(frame))
            try:
                key.set_editor_property("event_name", str(event["eventId"]))
            except Exception:
                pass
    except Exception as exc:
        api_warnings.append("MovieSceneEventTrack authoring: " + str(exc))
        exclusions.append({"scope": "event-track", "reason": "event track authoring failed: " + str(exc)})

    # --- Real Sequencer readback (never echo the spec) ---
    master_tracks = list(sequence.get_master_tracks())
    cut_track_read = next((t for t in master_tracks if isinstance(t, unreal_module.MovieSceneCameraCutTrack)), None)
    cut_sections = []
    if cut_track_read is None:
        exclusions.append({"scope": "camera-cuts", "reason": "MovieSceneCameraCutTrack not found on readback"})
    else:
        for ms_section in cut_track_read.get_sections():
            try:
                start, end = _section_range(ms_section)
                binding_id = None
                try:
                    binding_id = _guid_of(ms_section.get_camera_binding_id())
                except Exception:
                    binding_id = _guid_of(ms_section.get_editor_property("camera_binding_id"))
                if binding_id is None:
                    exclusions.append({
                        "scope": "camera-cut-binding-id",
                        "reason": "camera binding id could not be read back from MovieSceneCameraCutSection",
                    })
                cut_sections.append({
                    "startFrame": start,
                    "endFrameExclusive": end,
                    "observedBindingId": binding_id,
                })
            except Exception as exc:
                api_warnings.append("camera cut section readback: " + str(exc))
                exclusions.append({"scope": "camera-cuts", "reason": "camera cut section readback failed: " + str(exc)})
        if len(cut_sections) == 0:
            exclusions.append({"scope": "camera-cuts", "reason": "camera cut track contains zero readable sections"})

    binding_readback = []
    for binding in sequence.get_bindings():
        bid = _guid_of(binding.get_id())
        actors = []
        try:
            actors = [str(a.get_actor_label()) for a in unreal_module.LevelSequenceEditorBlueprintLibrary.get_bound_actors(binding)]
        except Exception as exc:
            api_warnings.append("bound actor lookup: " + str(exc))
        binding_readback.append({"bindingId": bid, "displayName": str(binding.get_display_name()), "boundActors": actors})
    if len(binding_readback) == 0:
        exclusions.append({"scope": "camera-binding", "reason": "LevelSequence has zero readable possessable bindings"})
    bound_ids = {b["bindingId"] for b in binding_readback}
    for section in cut_sections:
        if section["observedBindingId"] not in bound_ids:
            exclusions.append({
                "scope": "camera-cut-binding-id",
                "reason": "camera cut section binding id is not a valid possessable binding on readback",
            })

    event_track_read = next((t for t in master_tracks if isinstance(t, unreal_module.MovieSceneEventTrack)), None)
    event_keys = []
    if event_track_read is None:
        exclusions.append({"scope": "event-track", "reason": "MovieSceneEventTrack not found on readback"})
    else:
        raw_keys = list(event_track_read.get_keys()) if hasattr(event_track_read, "get_keys") else []
        for key in sorted(raw_keys, key=lambda k: (_key_frame(k) if _key_frame(k) is not None else -1)):
            frame = _key_frame(key)
            event_id = _event_id_from_key(key)
            if frame is None or event_id is None:
                exclusions.append({
                    "scope": "event-track",
                    "reason": "Sequencer event key frame or stable eventId not readable from editor API",
                })
            event_keys.append({
                "eventId": event_id,
                "outputFrame": frame,
                "keyHandle": str(key),
                "readbackOk": frame is not None and event_id is not None,
            })
        if len(event_keys) == 0:
            exclusions.append({"scope": "event-track", "reason": "event track contains zero readable keys"})

    return {
        "assetPath": full_path,
        "displayRate": rate,
        "playbackEnd": end_frame + 1,
        "cameraBindings": binding_readback,
        "cutSections": cut_sections,
        "eventKeys": event_keys,
        "sequenceObject": sequence,
    }


def _spawn_instances(unreal_module, instances, shared_asset_paths, sequence, api_warnings, exclusions):
    """Verify duplicate instances from loaded imported assets and Sequencer bindings."""
    imported_assets = {}
    for path in shared_asset_paths:
        try:
            loaded = unreal_module.EditorAssetLibrary.load_asset(path)
            if loaded is not None:
                imported_assets[loaded.get_path_name()] = loaded
        except Exception as exc:
            api_warnings.append("load_asset " + str(path) + ": " + str(exc))
    mesh = next((a for a in imported_assets.values() if isinstance(a, unreal_module.StaticMesh)), None)
    if mesh is None:
        exclusions.append({"scope": "duplicate-instances", "reason": "no imported StaticMesh asset could be loaded from import results"})
        return {"importedAssetPaths": sorted(imported_assets.keys()), "sharedAssetPath": None, "actors": [], "sharedAssetOk": False, "distinctBindingsOk": False}

    created = []
    readback_bindings = {str(b.get_id()) for b in sequence.get_bindings()}
    for instance in instances:
        try:
            actor = unreal_module.EditorLevelLibrary.spawn_actor_from_class(unreal_module.StaticMeshActor, unreal_module.Vector(0, 0, 0))
            actor.set_actor_label("UnrealProbe_" + str(instance["instanceId"]).replace("-", "_"))
            actor.static_mesh_component.set_static_mesh(mesh)
            binding = sequence.add_possessable(actor)
            # Read back the actual assigned asset and possessable binding id.
            readback_mesh = actor.static_mesh_component.get_editor_property("static_mesh")
            readback_path = readback_mesh.get_path_name() if readback_mesh is not None else None
            binding_id = _guid_of(binding.get_id())
            created.append({
                "instanceId": instance["instanceId"],
                "assetId": instance["assetId"],
                "actorPath": actor.get_path_name(),
                "observedMeshAssetPath": readback_path,
                "observedBindingId": binding_id,
                "bindingInSequenceReadback": binding_id in readback_bindings,
                "clipBindings": instance.get("clipBindings", []),
                "socketBindings": instance.get("socketBindings", []),
            })
        except Exception as exc:
            api_warnings.append("spawn instance " + str(instance["instanceId"]) + ": " + str(exc))
            exclusions.append({"scope": "duplicate-instance", "instanceId": instance["instanceId"], "reason": str(exc)})

    readback_paths = {a["observedMeshAssetPath"] for a in created}
    readback_ids = {a["observedBindingId"] for a in created}
    shared_ok = (
        len(created) == len(instances)
        and len(created) > 0
        and len(readback_paths) == 1
        and next(iter(readback_paths)) in imported_assets
    )
    distinct_ok = (
        len(created) == len(instances)
        and len(readback_ids) == len(created)
        and all(a["bindingInSequenceReadback"] for a in created)
    )
    if not shared_ok:
        exclusions.append({"scope": "duplicate-instances", "reason": "readback mesh assets are not one shared imported asset"})
    if not distinct_ok:
        exclusions.append({"scope": "duplicate-instances", "reason": "readback possessable bindings are missing or not distinct"})
    return {
        "importedAssetPaths": sorted(imported_assets.keys()),
        "sharedAssetPath": mesh.get_path_name(),
        "actors": created,
        "sharedAssetOk": shared_ok,
        "distinctBindingsOk": distinct_ok,
    }


def _apply_lights_and_materials(unreal_module, shot, api_warnings, exclusions):
    applied_lights = []
    for light in (shot or {}).get("lights", []):
        kind = light.get("kind")
        cls = {"spot": unreal_module.SpotLight, "point": unreal_module.PointLight, "directional": unreal_module.DirectionalLight}.get(kind)
        if cls is None:
            exclusions.append({"scope": "light", "sourceId": light.get("sourceId"), "reason": "unsupported kind " + str(kind)})
            continue
        try:
            actor = unreal_module.EditorLevelLibrary.spawn_actor_from_class(cls, unreal_module.Vector(0, 0, 0))
            actor.set_actor_label("UnrealProbe_" + str(light.get("sourceId")).replace("-", "_"))
            component = getattr(actor, "spot_light_component", None) or getattr(actor, "point_light_component", None) or getattr(actor, "light_component", None)
            keys = light.get("keys", [])
            if keys:
                first = keys[0]
                position = _vec_to_unreal(first.get("position", {}))
                actor.set_actor_location(position, False, False)
                if component is not None and first.get("range") is not None:
                    component.set_editor_property("attenuation_radius", float(first["range"]) * DEFAULT_UNITS_PER_METRE)
                if kind == "spot" and component is not None and first.get("outerConeAngleDegrees") is not None:
                    component.set_editor_property("inner_cone_angle", float(first.get("innerConeAngleDegrees") or 0.0))
                    component.set_editor_property("outer_cone_angle", float(first["outerConeAngleDegrees"]))
                if component is not None and first.get("intensity") is not None:
                    component.set_editor_property("intensity", float(first["intensity"]))
            applied_lights.append({
                "sourceId": light["sourceId"], "kind": kind, "actorPath": actor.get_path_name(),
                "intensityCalibrationStatus": "unverified",
                "rangeUnit": "centimetres", "coneAngleUnit": "degrees",
            })
        except Exception as exc:
            api_warnings.append("light " + str(light.get("sourceId")) + ": " + str(exc))
            exclusions.append({"scope": "light", "sourceId": light.get("sourceId"), "reason": str(exc)})
    for unsupported in (shot or {}).get("unsupportedLights", []):
        exclusions.append({
            "scope": "unsupported-light",
            "sourceId": unsupported.get("sourceId"),
            "kind": unsupported.get("kind"),
            "downgradedToPoint": False,
            "reason": unsupported.get("reason", "no exact Unreal adapter"),
        })
    for effect in (shot or {}).get("effects", []):
        if effect.get("status") in ("omitted", "error"):
            exclusions.append({
                "scope": "effect", "feature": effect.get("feature"),
                "status": effect.get("status"), "reason": effect.get("reason"),
            })
    return applied_lights


def _rotate_dict_by_quat(v, q):
    x, y, z, w = float(q["x"]), float(q["y"]), float(q["z"]), float(q["w"])
    vx, vy, vz = float(v["x"]), float(v["y"]), float(v["z"])
    tx = 2 * (y * vz - z * vy)
    ty = 2 * (z * vx - x * vz)
    tz = 2 * (x * vy - y * vx)
    return {
        "x": vx + w * tx + (y * tz - z * ty),
        "y": vy + w * ty + (z * tx - x * tz),
        "z": vz + w * tz + (x * ty - y * tx),
    }


def _dot(a, b):
    return float(a["x"]) * float(b["x"]) + float(a["y"]) * float(b["y"]) + float(a["z"]) * float(b["z"])


def _angle_between_dicts(a, b):
    la = math.sqrt(_dot(a, a))
    lb = math.sqrt(_dot(b, b))
    if la <= 1e-9 or lb <= 1e-9:
        return None
    cosine = max(-1.0, min(1.0, _dot(a, b) / (la * lb)))
    return round(math.degrees(math.acos(cosine)), 6)


def _expected_screen_px(expected, viewport_w, viewport_h):
    """Project the native reference marker into expected pixels for this viewport."""
    eye = expected.get("cameraEyeCm")
    rot = expected.get("cameraRotationUnreal")
    fov_v = expected.get("fovVerticalDegrees")
    marker = expected.get("markerCm")
    if eye is None or rot is None or fov_v is None or marker is None:
        return None
    aspect = float(viewport_w) / float(viewport_h)
    forward = _rotate_dict_by_quat({"x": 1, "y": 0, "z": 0}, rot)
    right = _rotate_dict_by_quat({"x": 0, "y": 1, "z": 0}, rot)
    up = _rotate_dict_by_quat({"x": 0, "y": 0, "z": 1}, rot)
    delta = {k: float(marker[k]) - float(eye[k]) for k in ("x", "y", "z")}
    depth = _dot(delta, forward)
    if depth <= 1e-6:
        return None
    tan_half_v = math.tan(math.radians(float(fov_v)) / 2.0)
    tan_half_h = tan_half_v * aspect
    ndc_x = _dot(delta, right) / (depth * tan_half_h)
    ndc_y = _dot(delta, up) / (depth * tan_half_v)
    return {"x": (ndc_x + 1.0) * 0.5 * viewport_w, "y": (1.0 - ndc_y) * 0.5 * viewport_h}


def _viewport_size(unreal_module, world):
    try:
        controller = unreal_module.GameplayStatics.get_player_controller(world, 0)
        if controller is not None and hasattr(controller, "get_viewport_size"):
            size = controller.get_viewport_size()
            if size.x > 0 and size.y > 0:
                return int(size.x), int(size.y)
    except Exception:
        pass
    return None


def _project_marker_to_screen(unreal_module, world, location):
    try:
        projected = unreal_module.GameplayStatics.project_world_to_screen(world, location)
        if projected is not None and isinstance(projected, tuple) and len(projected) >= 2:
            point, ok = projected[0], projected[1]
            if ok:
                return {"x": float(point.x), "y": float(point.y)}
    except Exception:
        pass
    return None


def _sample_variant(unreal_module, spec, variant_label, sequence_data, reference, marker_ref, api_warnings, exclusions):
    """Measure pose, aim and framing from the editor only; never echo reference values."""
    samples = []
    tolerances = reference.get("tolerances", {})
    pos_limit = float(tolerances.get("positionCm", 0.1))
    aim_limit = float(tolerances.get("aimDegrees", 0.1))
    framing_limit = float(tolerances.get("framingPixels", 1))
    seek_api = getattr(unreal_module, "LevelSequenceEditorBlueprintLibrary", None)
    for expected in reference.get("samples", []):
        entry = {
            "sampleId": expected["sampleId"],
            "outputFrame": expected["outputFrame"],
            "positionCm": None,
            "rotation": None,
            "positionErrorCm": None,
            "aimErrorDegrees": None,
            "framingErrorPixels": None,
            "observedFromEditor": False,
            "editorSeekOk": False,
        }
        scene = None
        try:
            scene = unreal_module.EditorLevelLibrary.get_editor_world()
            if seek_api is not None and hasattr(seek_api, "set_current_time"):
                seek_api.set_current_time(float(expected["outputFrame"]))
                entry["editorSeekOk"] = True
        except Exception as exc:
            api_warnings.append("sample seek " + expected["sampleId"] + ": " + str(exc))

        marker_actor = None
        camera_actor = None
        if scene is not None:
            try:
                actors = unreal_module.GameplayStatics.get_all_actors_of_class(scene, unreal_module.Actor)
                for actor in actors:
                    label = actor.get_actor_label()
                    if label == "MarkerXYZ" or label.endswith("_MarkerXYZ"):
                        marker_actor = actor
                    if label == ("UnrealProbe_" + str(expected.get("cameraId", "")).replace("-", "_")):
                        camera_actor = actor
            except Exception as exc:
                api_warnings.append("sample actor lookup " + expected["sampleId"] + ": " + str(exc))

        if marker_actor is None:
            exclusions.append({
                "scope": "pose-sample", "variant": variant_label, "sampleId": expected["sampleId"],
                "reason": "imported MarkerXYZ actor not addressable in editor world; no reference echo allowed",
            })
            samples.append(entry)
            continue

        try:
            location = marker_actor.get_actor_location()
            rot = marker_actor.get_actor_rotation().quaternion()
            entry["positionCm"] = {"x": float(location.x), "y": float(location.y), "z": float(location.z)}
            entry["rotation"] = {"x": float(rot.x), "y": float(rot.y), "z": float(rot.z), "w": float(rot.w)}
            entry["observedFromEditor"] = True
            expected_pos = expected["markerCm"]
            entry["positionErrorCm"] = round(math.sqrt(
                (location.x - float(expected_pos["x"])) ** 2
                + (location.y - float(expected_pos["y"])) ** 2
                + (location.z - float(expected_pos["z"])) ** 2
            ), 6)
        except Exception as exc:
            api_warnings.append("sample pose read " + expected["sampleId"] + ": " + str(exc))
            exclusions.append({"scope": "pose-sample", "variant": variant_label, "sampleId": expected["sampleId"], "reason": str(exc)})
            samples.append(entry)
            continue

        # Editor-measured aim: active camera forward vs camera→marker direction.
        if camera_actor is not None:
            try:
                cam_loc = camera_actor.get_actor_location()
                cam_fwd = camera_actor.get_actor_forward_vector()
                aim_dir = unreal_module.Vector(location.x - cam_loc.x, location.y - cam_loc.y, location.z - cam_loc.z)
                entry["aimErrorDegrees"] = _angle_between_dicts(
                    {"x": cam_fwd.x, "y": cam_fwd.y, "z": cam_fwd.z},
                    {"x": aim_dir.x, "y": aim_dir.y, "z": aim_dir.z},
                )
            except Exception as exc:
                api_warnings.append("sample aim read " + expected["sampleId"] + ": " + str(exc))
        if entry["aimErrorDegrees"] is None:
            exclusions.append({
                "scope": "aim-measurement", "variant": variant_label, "sampleId": expected["sampleId"],
                "reason": "active Sequencer camera actor forward vector not readable in editor world",
            })

        # Editor-measured framing: projected marker pixel vs native projected pixel.
        viewport = _viewport_size(unreal_module, scene)
        observed_px = _project_marker_to_screen(unreal_module, scene, location) if viewport is not None else None
        expected_px = _expected_screen_px(expected, viewport[0], viewport[1]) if viewport is not None else None
        if observed_px is not None and expected_px is not None:
            entry["framingErrorPixels"] = round(math.hypot(observed_px["x"] - expected_px["x"], observed_px["y"] - expected_px["y"]), 6)
        else:
            exclusions.append({
                "scope": "framing-measurement", "variant": variant_label, "sampleId": expected["sampleId"],
                "reason": "viewport projection unavailable (e.g. -NullRHI); framing not measured, no 0-pixel fallback",
            })

        entry["pass"] = (
            entry["observedFromEditor"] is True
            and entry["positionErrorCm"] is not None
            and entry["aimErrorDegrees"] is not None
            and entry["framingErrorPixels"] is not None
            and entry["positionErrorCm"] <= pos_limit
            and entry["aimErrorDegrees"] <= aim_limit
            and entry["framingErrorPixels"] <= framing_limit
        )
        samples.append(entry)

    observed_events = []
    for index, key in enumerate(sequence_data["eventKeys"]):
        if key.get("readbackOk") is True:
            observed_events.append({
                "eventId": key.get("eventId"),
                "outputFrame": key.get("outputFrame"),
                "keyHandle": key.get("keyHandle"),
                "dispatchOrder": index,
                "readbackOk": True,
            })
    event_errors = []
    for expected in reference.get("events", []):
        obs = next((e for e in observed_events if e["eventId"] == expected["eventId"]), None)
        if obs is None:
            event_errors.append({"eventId": expected["eventId"], "pass": False, "reason": "missing readable Sequencer event key"})
            continue
        timing_error = abs(obs["outputFrame"] - expected["outputFrame"])
        event_errors.append({
            "eventId": expected["eventId"],
            "expectedFrame": expected["outputFrame"],
            "observedFrame": obs["outputFrame"],
            "timingErrorSamples": timing_error,
            "pass": timing_error <= float(tolerances.get("eventTimingSamples", 0.5)),
        })

    all_measured = (
        len(samples) > 0
        and len(reference.get("samples", [])) == len(samples)
        and all(s["observedFromEditor"] is True and s["positionErrorCm"] is not None
                and s["aimErrorDegrees"] is not None and s["framingErrorPixels"] is not None for s in samples)
    )
    events_ok = len(event_errors) > 0 and all(e["pass"] for e in event_errors)
    return {
        "source": "host" if all_measured else "contract-only",
        "hostVerified": all_measured,
        "variant": variant_label,
        "samples": samples,
        "events": observed_events,
        "poseErrors": samples,
        "eventErrors": event_errors,
        "allMeasuredInEditor": all_measured,
        "pass": all_measured and events_ok and all(s["pass"] for s in samples),
    }


def run_probe():
    spec_path = os.environ.get("UNREAL_PROBE_SPEC")
    report_path = os.environ.get("UNREAL_PROBE_REPORT")
    if not spec_path or not os.path.isfile(spec_path):
        return {"hostStatus": "UNAVAILABLE", "hostVerified": False, "errors": ["UNREAL_PROBE_SPEC missing or not a file"]}
    with open(spec_path, "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    fixture_dir = spec.get("fixtureDir")
    source_hashes_before = _files_sha256(fixture_dir)
    api_warnings = []
    exclusions = []
    report = {
        "hostStatus": "AVAILABLE",
        "hostVerified": False,
        "probeTemplate": "ue_probe_template.py@1",
        "contractVersion": spec.get("contractVersion"),
        "specFixtureSha256": None,
        "versions": {},
        "importPath": None,
        "variants": {},
        "sourceMutation": {"before": source_hashes_before, "after": {}, "unchanged": False},
        "apiWarnings": api_warnings,
        "exclusions": exclusions,
        "disposed": False,
        "errors": [],
    }
    try:
        import unreal
    except Exception as exc:
        report["hostStatus"] = "UNAVAILABLE"
        report["errors"].append("unreal Python module unavailable: " + str(exc))
        return report

    report["versions"] = _engine_versions(unreal, api_warnings)
    root = "/Game/UnrealProbe"
    glb_path = os.path.join(fixture_dir or "", "model.glb")
    if not os.path.isfile(glb_path):
        report["errors"].append("missing synthetic fixture model.glb: " + glb_path)
        return report
    report["specFixtureSha256"] = _sha256(glb_path)

    try:
        if unreal.EditorAssetLibrary.does_directory_exist(root):
            unreal.EditorAssetLibrary.delete_directory(root)
        for label, variant_dir in (("Original", ""), ("Retimed", "retimed")):
            asset_dir = root + "/" + label
            subdir = os.path.join(fixture_dir or "", variant_dir) if variant_dir else (fixture_dir or "")
            imported = _import_glb(
                unreal, glb_path, asset_dir, spec.get("importPathPin", "interchange-gltf"),
                api_warnings, exclusions,
            )
            report["importPath"] = imported
            sidecar_dir = os.path.join(subdir, "cinematic")
            shot_path = os.path.join(sidecar_dir, "shot-camera-light.json")
            bake_path = os.path.join(sidecar_dir, "runtime-bake.json")
            prefab_path = os.path.join(subdir, "prefabs", "prefab-families.json")
            reference_path = os.path.join(subdir, "native-reference.json")
            with open(shot_path, "r", encoding="utf-8") as h:
                shot = json.load(h)
            with open(bake_path, "r", encoding="utf-8") as h:
                bake = json.load(h)
            with open(prefab_path, "r", encoding="utf-8") as h:
                prefabs = json.load(h)
            with open(reference_path, "r", encoding="utf-8") as h:
                reference = json.load(h)
            expected_cuts = spec.get("cuts", {}).get("sections", [])
            expected_events = spec.get("events", {}).get("keys", [])
            if label == "Retimed":
                shift = int(spec.get("retimeFramesAtOutputRate", 0))
                expected_cuts = [dict(c, startFrame=c["startFrame"] + shift, endFrameExclusive=c["endFrameExclusive"] + shift,
                                      cutId="seq-probe:cut:" + str(c["startFrame"] + shift)) for c in expected_cuts]
                expected_events = [dict(e, outputFrame=e["outputFrame"] + shift) for e in expected_events]
            sequence_data = _make_level_sequence(
                unreal, "LS_UnrealProbe_" + label, asset_dir,
                expected_cuts, expected_events,
                shot["header"]["conventions"]["outputFrameRate"], api_warnings, exclusions,
            )
            instances = _spawn_instances(
                unreal, spec.get("instances", {}).get("actors", []),
                [str(p) for p in (imported or {}).get("results", [])],
                sequence_data["sequenceObject"], api_warnings, exclusions,
            )
            applied_lights = _apply_lights_and_materials(unreal, shot, api_warnings, exclusions)
            comparison = _sample_variant(
                unreal, spec, label, sequence_data, reference, spec.get("markerRef"), api_warnings, exclusions,
            )
            report["variants"][label] = {
                "import": imported,
                "sequence": {k: v for k, v in sequence_data.items() if k != "sequenceObject"},
                "instances": instances,
                "lights": applied_lights,
                "comparison": comparison,
                "bakeCutCount": len(bake.get("cuts", [])),
                "shotCutCount": len(shot.get("cuts", [])),
            }
        report["sourceMutation"]["after"] = _files_sha256(fixture_dir)
        report["sourceMutation"]["unchanged"] = report["sourceMutation"]["before"] == report["sourceMutation"]["after"]
        if not report["sourceMutation"]["unchanged"]:
            report["errors"].append("source fixture mutated during import/reimport")
        blocking_scopes = {
            "pose-sample", "aim-measurement", "framing-measurement",
            "camera-cut-binding-id", "camera-cuts", "event-track",
            "duplicate-instances", "duplicate-instance", "camera-binding",
        }
        report["hostVerified"] = (
            len(report["errors"]) == 0
            and all(v["comparison"].get("hostVerified") is True for v in report["variants"].values())
            and not any(e.get("scope") in blocking_scopes for e in exclusions)
        )
        if os.environ.get("UNREAL_PROBE_KEEP") != "1":
            try:
                unreal.EditorAssetLibrary.delete_directory(root)
                report["disposed"] = True
            except Exception as exc:
                api_warnings.append("dispose: " + str(exc))
    except Exception as exc:
        report["errors"].append("probe execution failed: " + str(exc) + "\n" + traceback.format_exc())
    return report


def main():
    report = run_probe()
    text = json.dumps(report, sort_keys=True, separators=(",", ":"))
    out_path = os.environ.get("UNREAL_PROBE_REPORT")
    if out_path:
        with open(out_path, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
    print(MARKER + text, flush=True)
    return 0 if report.get("hostStatus") != "UNAVAILABLE" and not report.get("errors") else 3


if __name__ == "__main__":
    sys.exit(main())
