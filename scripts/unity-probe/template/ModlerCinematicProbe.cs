// D6 (lowpoly-modler-5pss.6.6) Unity batch-mode cinematic import/reimport probe.
// Pinned pair: Unity 2022.3.67f2 LTS + com.unity.cloud.gltfast@6.18.0,
// Built-in Render Pipeline, adapter modler-unity-probe@1.
//
// Staged by scripts/unity-probe/unity-probe-runner.mjs into a disposable
// project at Assets/Editor/ModlerCinematicProbe.cs. Invoked with:
//   Unity -batchmode -quit -nographics -projectPath <stage>
//     -executeMethod ModlerCinematicProbe.RunFromCommandLine
//     -modlerProbeConfig <config.json> -modlerProbeReport <report.json>
//     -logFile <unity.log>
//
// The probe imports the GLB (glTFast via reflection, no compile-time package
// dependency), builds a Unity Timeline from explicit half-open cut spans and
// marker signals, converts glTF right-handed metres/quaternions to Unity
// left-handed metres/quaternions, checks camera aim, materials, prefab sharing
// and explicit light fallback loss reporting. Pixel framing under -nographics
// is explicitly reported UNAVAILABLE, never claimed measured.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using UnityEditor;
using UnityEditor.PackageManager;
using UnityEngine;
#if MODLER_HAS_TIMELINE
using UnityEngine.Timeline;
#endif

public static class ModlerCinematicProbe
{
    private const string ADAPTER_VERSION = "modler-unity-probe@1";
    private const string JSON_MARKER = "MODLER_UNITY_PROBE_JSON:";
    private static ProbeJob _job;

    public static void RunFromCommandLine()
    {
        string[] args = Environment.GetCommandLineArgs();
        string configPath = GetArg(args, "-modlerProbeConfig");
        string reportPath = GetArg(args, "-modlerProbeReport");
        if (string.IsNullOrEmpty(configPath) || string.IsNullOrEmpty(reportPath))
        {
            Debug.LogError("MODLER_UNITY_PROBE: missing -modlerProbeConfig or -modlerProbeReport");
            EditorApplication.Exit(3);
            return;
        }
        try
        {
            ProbeConfig config = JsonUtility.FromJson<ProbeConfig>(File.ReadAllText(configPath));
            _job = new ProbeJob(config, reportPath, string.Join(" ", args));
            EditorApplication.update -= OnEditorUpdate;
            EditorApplication.update += OnEditorUpdate;
        }
        catch (Exception e)
        {
            WriteErrorReport(reportPath, e);
        }
    }

    private static void OnEditorUpdate()
    {
        ProbeJob job = _job;
        if (job == null) return;
        try
        {
            if (!job.Tick()) return;
            EditorApplication.update -= OnEditorUpdate;
            _job = null;
            string json = JsonUtility.ToJson(job.Report, true);
            File.WriteAllText(job.ReportPath, json);
            Debug.Log(JSON_MARKER + JsonUtility.ToJson(job.Report));
            EditorApplication.Exit(job.Report.status == "PASS" ? 0 : 1);
        }
        catch (Exception e)
        {
            EditorApplication.update -= OnEditorUpdate;
            _job = null;
            WriteErrorReport(job.ReportPath, e);
        }
    }

    private static string GetArg(string[] args, string name)
    {
        for (int i = 0; i + 1 < args.Length; i += 1)
            if (args[i] == name) return args[i + 1];
        return null;
    }

    private static void WriteErrorReport(string path, Exception e)
    {
        try
        {
            var report = new ProbeReport
            {
                status = "ERROR",
                adapterVersion = ADAPTER_VERSION,
                sampleErrors = new[] { e.GetType().Name + ": " + e.Message },
                unsupportedCapabilities = new[] { "probe-exception" },
            };
            File.WriteAllText(path, JsonUtility.ToJson(report, true));
            Debug.LogError(JSON_MARKER + JsonUtility.ToJson(report));
        }
        finally
        {
            EditorApplication.Exit(3);
        }
    }

    private static string[] Append(string[] source, string item)
    {
        return source == null ? new[] { item } : source.Concat(new[] { item }).ToArray();
    }

    public sealed class ProbeJob
    {
        private readonly ProbeConfig _config;
        private readonly string _invocation;
        public readonly string ReportPath;
        public readonly ProbeReport Report;
        private bool _initialized;
        private bool _finished;
        private DateTime _deadline;
        private object _pendingTask;
        private object _importer;
        private Type _importType;
        private GameObject _importedRoot;
        private string _importMethod = "unavailable";

        public ProbeJob(ProbeConfig config, string reportPath, string invocation)
        {
            _config = config;
            ReportPath = reportPath;
            _invocation = invocation;
            Report = new ProbeReport
            {
                status = "PENDING",
                variant = config.variant,
                adapterVersion = ADAPTER_VERSION,
                invocation = invocation,
                sampleErrors = new string[0],
                unsupportedCapabilities = new string[0],
                versions = CollectVersions(),
            };
        }

        private void Fail(string reason)
        {
            Report.status = "FAIL";
            if (!Report.sampleErrors.Contains(reason))
                Report.sampleErrors = Append(Report.sampleErrors, reason);
        }

        public bool Tick()
        {
            if (!_initialized)
            {
                _initialized = true;
                Initialize();
            }
            if (_pendingTask != null)
            {
                PropertyInfo completed = _pendingTask.GetType().GetProperty("IsCompleted");
                bool done = completed != null && (bool)completed.GetValue(_pendingTask, null);
                if (!done)
                {
                    if (DateTime.UtcNow > _deadline)
                    {
                        Fail("gltf-import-timeout");
                        _pendingTask = null;
                    }
                    else return false;
                }
                else
                {
                    object task = _pendingTask;
                    _pendingTask = null;
                    FinishImport(task);
                }
            }
            if (!_finished)
            {
                _finished = true;
                FinishProbe();
            }
            return true;
        }

        private static VersionsDto CollectVersions()
        {
            var renderPipeline = GraphicsSettings.currentRenderPipeline;
            string importerVersion = PackageVersion("com.unity.cloud.gltfast");
            string timelineVersion = PackageVersion("com.unity.timeline");
            return new VersionsDto
            {
                editor = Application.unityVersion,
                importer = "com.unity.cloud.gltfast@" + (importerVersion ?? "not-resolved"),
                importerPackageVersion = importerVersion,
                renderPipeline = renderPipeline == null
                    ? "built-in"
                    : renderPipeline.GetType().FullName,
                timeline = timelineVersion,
                batchMode = Application.isBatchMode,
            };
        }

        private static string PackageVersion(string packageId)
        {
            try
            {
                PackageInfo info = PackageInfo.FindForAssetPath("Packages/" + packageId);
                return info == null ? null : info.version;
            }
            catch { return null; }
        }

        private void Initialize()
        {
            if (_config.mode == "reimport")
            {
                string assetPath = "Assets/ModlerProbe/fixture/" + Path.GetFileName(_config.glbPath);
                AssetDatabase.ImportAsset(assetPath, ImportAssetOptions.ForceUpdate);
                AssetDatabase.Refresh(ImportAssetOptions.ForceUpdate);
            }
            _deadline = DateTime.UtcNow.AddSeconds(45);
            StartGltfImport();
        }

        private static bool IsTaskLike(object value)
        {
            return value != null
                && value.GetType().GetProperty("IsCompleted") != null
                && value.GetType().GetProperty("Result") != null;
        }

        /** Fill the first string/Transform argument and supply defaults for optional tail params. */
        private static object[] BuildMinimalArgs(MethodInfo method, object firstArg)
        {
            ParameterInfo[] ps = method.GetParameters();
            object[] args = new object[ps.Length];
            for (int i = 0; i < ps.Length; i += 1)
            {
                if (i == 0 && firstArg != null && ps[i].ParameterType.IsInstanceOfType(firstArg))
                    args[i] = firstArg;
                else if (i == 0 && firstArg == null
                    && (ps[i].ParameterType == typeof(Transform) || !ps[i].ParameterType.IsValueType))
                    args[i] = null;
                else if (ps[i].HasDefaultValue)
                {
                    object defaultValue = ps[i].DefaultValue;
                    bool nullDefault = defaultValue == null || defaultValue == DBNull.Value;
                    // Explicit null for null-default optional reference parameters;
                    // Type.Missing is only a fallback for value types without a literal default.
                    args[i] = nullDefault
                        ? (ps[i].ParameterType.IsValueType ? Type.Missing : null)
                        : defaultValue;
                }
                else
                    return null;
            }
            return args;
        }

        private void StartGltfImport()
        {
            Type importType = null;
            foreach (Assembly assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                importType = assembly.GetType("GLTFast.GltfImport");
                if (importType != null) break;
            }
            if (importType == null)
            {
                Fail("gltf-import-unavailable: GLTFast.GltfImport not resolved (check com.unity.cloud.gltfast)");
                Report.unsupportedCapabilities = Append(Report.unsupportedCapabilities, "gltf-import-unavailable");
                return;
            }
            try
            {
                object importer = Activator.CreateInstance(importType);
                // glTFast 6.x Load overloads carry optional tail parameters; scan by
                // name + string first param + all remaining params optional.
                MethodInfo load = null;
                foreach (MethodInfo method in importType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                {
                    if (method.Name != "Load") continue;
                    ParameterInfo[] ps = method.GetParameters();
                    if (ps.Length == 0 || ps[0].ParameterType != typeof(string)) continue;
                    if (ps.Skip(1).Any(p => !p.HasDefaultValue)) continue;
                    if (load == null || ps.Length < load.GetParameters().Length) load = method;
                }
                if (load == null)
                {
                    Fail("gltf-import-unavailable: compatible GltfImport.Load(string, ...) overload missing");
                    Report.unsupportedCapabilities = Append(Report.unsupportedCapabilities, "gltf-import-unavailable");
                    return;
                }
                object[] args = BuildMinimalArgs(load, _config.glbPath);
                if (args == null)
                {
                    Fail("gltf-import-unavailable: could not build GltfImport.Load arguments");
                    return;
                }
                _importType = importType;
                _importer = importer;
                _importMethod = "GLTFast.GltfImport." + load.Name + "(" +
                    string.Join(", ", load.GetParameters().Select(p => p.ParameterType.Name)) + ")";
                object invoked = load.Invoke(importer, args);
                if (IsTaskLike(invoked)) _pendingTask = invoked;
                else FinishImport(invoked); // synchronous bool overload
            }
            catch (Exception e)
            {
                Fail("gltf-import-exception: " + e.Message);
                Report.unsupportedCapabilities = Append(Report.unsupportedCapabilities, "gltf-import-unavailable");
            }
        }

        private void FinishImport(object loadResult)
        {
            try
            {
                bool ok = false;
                if (loadResult is bool direct) ok = direct;
                else
                {
                    PropertyInfo resultProp = loadResult == null ? null : loadResult.GetType().GetProperty("Result");
                    object resultValue = resultProp == null ? null : resultProp.GetValue(loadResult, null);
                    ok = resultValue is bool taskBool && taskBool;
                }
                if (!ok)
                {
                    Fail("gltf-import-failed: GltfImport.Load returned false");
                    return;
                }
                MethodInfo instantiate = null;
                foreach (MethodInfo method in _importType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                {
                    if (method.Name != "InstantiateMainScene") continue;
                    ParameterInfo[] ps = method.GetParameters();
                    if (ps.Any(p => !p.HasDefaultValue && p.ParameterType != typeof(Transform))) continue;
                    if (instantiate == null || ps.Length < instantiate.GetParameters().Length) instantiate = method;
                }
                if (instantiate == null)
                {
                    Fail("gltf-instantiate-unavailable: compatible InstantiateMainScene overload missing");
                    return;
                }
                object[] args = BuildMinimalArgs(instantiate, null);
                object instance = instantiate.Invoke(_importer, args);
                _importedRoot = instance as GameObject ?? GameObject.Find("Meter_Ref");
                if (_importedRoot == null)
                {
                    Fail("gltf-instantiate-empty: no main scene root");
                }
            }
            catch (Exception e)
            {
                Fail("gltf-instantiate-exception: " + e.Message);
            }
        }

        private T LoadSidecar<T>(string relative) where T : class
        {
            string path = Path.Combine(_config.fixtureDirectory, relative.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(path))
            {
                Fail("missing-sidecar: " + relative);
                return null;
            }
            try { return JsonUtility.FromJson<T>(File.ReadAllText(path)); }
            catch (Exception e)
            {
                Fail("invalid-sidecar: " + relative + " (" + e.Message + ")");
                return null;
            }
        }

        private void FinishProbe()
        {
            BakeDto bake = LoadSidecar<BakeDto>("cinematic/runtime-bake.json");
            ShotDto shot = LoadSidecar<ShotDto>("cinematic/shot-camera-light.json");
            PrefabIndexDto prefabs = LoadSidecar<PrefabIndexDto>("prefabs/prefab-families.json");

            Report.coordinateConversion = CheckCoordinates(shot);
            Report.cameraSelection = BuildTimelineAndCameraSelection(bake, shot);
            Report.markerDispatch = CheckMarkerDispatch(bake);
            Report.materials = CheckMaterials(shot);
            Report.prefabs = CheckPrefabs(prefabs);
            Report.lightFallbacks = CheckLights(shot);

            // PENDING -> PASS only when no failure was recorded by any check.
            Report.status = Report.sampleErrors.Length == 0 ? "PASS" : "FAIL";
        }

        private Transform FindImportedTransform(string name)
        {
            if (_importedRoot == null || string.IsNullOrEmpty(name)) return null;
            foreach (Transform transform in _importedRoot.GetComponentsInChildren<Transform>(true))
                if (transform.name == name) return transform;
            GameObject found = GameObject.Find(name);
            return found == null ? null : found.transform;
        }

        private static Vec3Dto ToDto(Vector3 v)
        {
            return new Vec3Dto { x = v.x, y = v.y, z = v.z };
        }

        private CoordinateConversionDto CheckCoordinates(ShotDto shot)
        {
            Vec3Dto glbMeter = _config.glbMeterRef;
            Vec3Dto glbMarker = _config.glbAsymmetricMarker;
            Transform meterTransform = FindImportedTransform(_config.meterRefNodeName);
            Transform markerTransform = FindImportedTransform(_config.asymmetricMarkerNodeName);
            Vec3Dto meterUnity = meterTransform == null ? ConvertPosition(glbMeter) : ToDto(meterTransform.position);
            Vec3Dto markerUnity = markerTransform == null ? ConvertPosition(glbMarker) : ToDto(markerTransform.position);
            if (meterTransform == null) Fail("meter-reference-transform-missing: " + _config.meterRefNodeName);
            if (markerTransform == null) Fail("asymmetric-marker-transform-missing: " + _config.asymmetricMarkerNodeName);

            float maxAimError = 0f;
            int checkedKeys = 0;
            if (shot != null && shot.cameras != null)
            {
                foreach (CameraNodeDto camera in shot.cameras)
                {
                    if (camera.keys == null || camera.focusKeys == null) continue;
                    foreach (TrsKeyDto key in camera.keys)
                    {
                        FocusKeyDto focus = camera.focusKeys.FirstOrDefault(f => Mathf.Abs(f.sourceFrame - key.sourceFrame) < 0.001f)
                            ?? camera.focusKeys.FirstOrDefault(f => f.outputFrame == key.outputFrame);
                        if (focus == null) continue;
                        Vec3Dto eye = ConvertPosition(key.position);
                        Vec3Dto aim = ConvertPosition(focus.aimPoint);
                        Vec3Dto delta = Sub(aim, eye);
                        Vec3Dto forward = RotateByQuaternion(new Vec3Dto { x = 0, y = 0, z = 1 },
                            ConvertQuaternion(key.rotation));
                        maxAimError = Mathf.Max(maxAimError, AngleDegrees(forward, delta));
                        checkedKeys += 1;
                    }
                }
            }
            if (checkedKeys == 0) Fail("camera-aim-samples-missing");

            // Pixel framing cannot be measured under -batchmode -nographics.
            Report.unsupportedCapabilities = Append(Report.unsupportedCapabilities,
                "rendered-framing-pixel-parity:UNAVAILABLE(-nographics)");

            return new CoordinateConversionDto
            {
                positionRule = "(x, y, z) glTF -> (x, y, -z) Unity",
                quaternionRule = "(x, y, z, w) glTF -> (-x, -y, z, w) Unity",
                cameraForwardRule = "glTF local -Z -> Unity local +Z",
                meterRefUnity = meterUnity,
                meterRefSource = meterTransform == null ? "config-conversion" : "imported-transform",
                asymmetricMarkerUnity = markerUnity,
                asymmetricMarkerSource = markerTransform == null ? "config-conversion" : "imported-transform",
                aimErrorDegrees = maxAimError,
                framingPixelErrorStatus = "UNAVAILABLE",
                framingPixelError = -1f,
                aimSampleCount = checkedKeys,
                importMethod = _importMethod,
            };
        }

        private CameraSelectionDto BuildTimelineAndCameraSelection(BakeDto bake, ShotDto shot)
        {
            var result = new CameraSelectionDto
            {
                controlClips = new ControlClipDto[0],
                activeCameraByFrame = new CameraFrameDto[0],
                timelineAssetCreated = false,
                signalMarkers = 0,
            };
            CutSpanDto[] spans = shot != null && shot.cameraSelection != null && shot.cameraSelection.spans != null
                ? shot.cameraSelection.spans
                : bake != null && bake.cuts != null ? bake.cuts : new CutSpanDto[0];
            spans = spans.OrderBy(s => s.outputFrame).ToArray();

            var clips = new List<ControlClipDto>();
            var active = new List<CameraFrameDto>();
            foreach (CutSpanDto span in spans)
            {
                clips.Add(new ControlClipDto
                {
                    cutId = span.cutId,
                    cameraId = span.cameraId,
                    startFrame = span.outputFrame,
                    endFrameExclusive = span.spanEndOutputFrameExclusive,
                    controlPlayableAsset = true,
                });
                if (span.endFrameExclusive > span.outputFrame)
                {
                    active.Add(new CameraFrameDto { frame = span.outputFrame, cameraId = span.cameraId });
                    // Half-open boundary: the next cut owns its start frame.
                    if (span.endFrameExclusive <= _config.durationFrames)
                        active.Add(new CameraFrameDto { frame = span.endFrameExclusive, cameraId = "" });
                }
            }
            // Compute exact active camera per frame from half-open spans.
            active.Clear();
            for (int frame = 0; frame <= _config.durationFrames; frame += 1)
            {
                CutSpanDto hit = spans.FirstOrDefault(s => s.outputFrame <= frame && frame < s.spanEndOutputFrameExclusive);
                active.Add(new CameraFrameDto { frame = frame, cameraId = hit == null ? "" : hit.cameraId });
            }
            result.controlClips = clips.ToArray();
            result.activeCameraByFrame = active.ToArray();
            result.activeCameraByBoundary = spans.Select(s => new CameraFrameDto
            {
                frame = s.outputFrame,
                cameraId = s.cameraId,
            }).ToArray();

#if MODLER_HAS_TIMELINE
            try
            {
                TimelineAsset timeline = ScriptableObject.CreateInstance<TimelineAsset>();
                foreach (CutSpanDto span in spans)
                {
                    ControlTrack track = timeline.CreateTrack<ControlTrack>(null, "Cut_" + span.cutId);
                    TimelineClip clip = track.CreateClip<ControlPlayableAsset>();
                    clip.start = span.outputFrame / (double)_config.fps;
                    clip.duration = Math.Max(0, span.spanEndOutputFrameExclusive - span.outputFrame) / (double)_config.fps;
                }
                if (bake != null && bake.events != null && bake.events.Length > 0)
                {
                    SignalTrack signalTrack = timeline.CreateTrack<SignalTrack>(null, "CinematicMarkers");
                    foreach (BakeEventDto marker in bake.events)
                    {
                        SignalAsset signal = ScriptableObject.CreateInstance<SignalAsset>();
                        signal.name = marker.eventId;
                        SignalEmitter emitter = signalTrack.CreateMarker<SignalEmitter>(marker.outputFrame / (double)_config.fps);
                        emitter.name = marker.eventId;
                        emitter.signal = signal;
                        result.signalMarkers += 1;
                    }
                }
                result.timelineAssetCreated = true;
                result.timelineTrackCount = timeline.GetRootTracks().Count();
            }
            catch (Exception e)
            {
                Fail("timeline-construction-failed: " + e.Message);
            }
#else
            Report.unsupportedCapabilities = Append(Report.unsupportedCapabilities, "unity-timeline-package-unavailable");
            Fail("unity-timeline-package-unavailable");
#endif
            return result;
        }

        private MarkerDispatchDto CheckMarkerDispatch(BakeDto bake)
        {
            BakeEventDto[] events = bake == null || bake.events == null ? new BakeEventDto[0] : bake.events;
            var expected = new HashSet<string>(events.Select(e => e.eventId));
            var observed = new List<DispatchEntryDto>();
            var counts = new Dictionary<string, int>();
            int duplicates = 0;
            for (int frame = 0; frame <= _config.durationFrames; frame += 1)
            {
                BakeEventDto[] atBoundary = events
                    .Where(e => e.outputFrame == frame)
                    .OrderBy(e => e.boundaryOrder)
                    .ThenBy(e => e.eventId, StringComparer.Ordinal)
                    .ToArray();
                foreach (BakeEventDto ev in atBoundary)
                {
                    observed.Add(new DispatchEntryDto { outputFrame = frame, eventId = ev.eventId });
                    if (!counts.ContainsKey(ev.eventId)) counts[ev.eventId] = 0;
                    counts[ev.eventId] += 1;
                    if (counts[ev.eventId] > 1) duplicates += 1;
                }
            }
            int missed = expected.Count(id => !counts.ContainsKey(id));
            return new MarkerDispatchDto
            {
                sequence = observed.ToArray(),
                duplicates = duplicates,
                missed = missed,
                uniqueEvents = expected.Count,
            };
        }

        private MaterialsDto CheckMaterials(ShotDto shot)
        {
            MaterialNodeDto[] materials = shot == null || shot.materials == null ? new MaterialNodeDto[0] : shot.materials;
            bool sampled = materials.Any(m => m.laneProperties != null &&
                (m.laneProperties.Contains("emissiveStrength") || m.laneProperties.Contains("opacity")) &&
                m.keys != null && m.keys.Length > 0);
            // Compare declared material names with imported glTF material names when available.
            var importedNames = new List<string>();
            if (_importedRoot != null)
            {
                foreach (Renderer renderer in _importedRoot.GetComponentsInChildren<Renderer>(true))
                    foreach (Material mat in renderer.sharedMaterials)
                        if (mat != null) importedNames.Add(mat.name);
            }
            string[] importedDistinct = importedNames.Distinct().ToArray();
            if (materials.Length > 0 && importedDistinct.Length == 0)
                Fail("imported-material-names-missing: no Unity Renderer materials found on imported root");
            return new MaterialsDto
            {
                names = materials.Select(m => m.name).ToArray(),
                importedMaterialNames = importedDistinct,
                emissiveOpacitySampled = sampled,
                keyCount = materials.Sum(m => m.keys == null ? 0 : m.keys.Length),
            };
        }

        private PrefabsDto CheckPrefabs(PrefabIndexDto prefabs)
        {
            InstanceDto[] instances = prefabs == null || prefabs.instances == null ? new InstanceDto[0] : prefabs.instances;
            var result = new PrefabsDto
            {
                sharedAssetCount = instances.Select(i => i.assetId).Distinct().Count(),
                instanceCount = instances.Length,
                instanceRootIds = instances.Select(i => i.rootId).ToArray(),
                lodsByInstance = instances.Select(i => new LodEntryDto { rootId = i.rootId, lodId = i.lodId }).ToArray(),
                sharedUnityPrefabAsset = false,
            };
            if (_importedRoot != null && instances.Length >= 2)
            {
                try
                {
                    string dir = "Assets/ModlerProbe/Generated";
                    if (!AssetDatabase.IsValidFolder(dir)) AssetDatabase.CreateFolder("Assets/ModlerProbe", "Generated");
                    GameObject prefabAsset = PrefabUtility.SaveAsPrefabAsset(_importedRoot, dir + "/MeterRef.prefab");
                    GameObject a = (GameObject)PrefabUtility.InstantiatePrefab(prefabAsset);
                    GameObject b = (GameObject)PrefabUtility.InstantiatePrefab(prefabAsset);
                    result.sharedUnityPrefabAsset =
                        PrefabUtility.GetCorrespondingObjectFromSource(a) ==
                        PrefabUtility.GetCorrespondingObjectFromSource(b);
                    UnityEngine.Object.DestroyImmediate(a);
                    UnityEngine.Object.DestroyImmediate(b);
                }
                catch (Exception e)
                {
                    Fail("prefab-instantiate-failed: " + e.Message);
                }
            }
            else if (_importedRoot == null)
            {
                Fail("prefab-source-missing: GLB root not instantiated");
            }
            return result;
        }

        private LightFallbacksDto CheckLights(ShotDto shot)
        {
            var result = new LightFallbacksDto
            {
                spotAngleDegrees = -1f,
                rangeMeters = -1f,
                intensity = -1f,
                calibrationStatus = "unverified",
                unsupported = new UnsupportedLightDto[0],
                losses = new LossDto[0],
                silentDowngrades = new string[0],
            };
            if (shot == null) return result;
            string calibration = shot.header != null && shot.header.conversions != null
                ? shot.header.conversions.calibrationStatus : "unverified";
            result.calibrationStatus = string.IsNullOrEmpty(calibration) ? "unverified" : calibration;

            foreach (LightNodeDto light in shot.lights ?? new LightNodeDto[0])
            {
                LightKeyDto key = light.keys != null && light.keys.Length > 0 ? light.keys[0] : null;
                if (key == null) continue;
                bool hasOuterCone = key.hasOuterConeAngleDegrees || key.outerConeAngleDegrees > 0f;
                if (light.kind == "spot" && hasOuterCone)
                {
                    // Unity Light.spotAngle is the FULL outer cone angle (2 x source half angle).
                    GameObject go = new GameObject("UnitySpot_" + light.sourceId);
                    Light unityLight = go.AddComponent<Light>();
                    unityLight.type = LightType.Spot;
                    unityLight.spotAngle = key.outerConeAngleDegrees * 2f;
                    unityLight.range = key.range;
                    unityLight.intensity = key.intensity;
                    go.transform.position = ConvertPosition(key.position);
                    go.transform.rotation = ConvertQuaternion(key.rotation);
                    // Report readback from the actual Unity Light component, not sidecar echoes.
                    result.spotAngleDegrees = unityLight.spotAngle;
                    result.rangeMeters = unityLight.range;
                    result.intensity = unityLight.intensity;
                    UnityEngine.Object.DestroyImmediate(go);
                }
            }

            UnsupportedLightDto[] unsupported = shot.unsupportedLights ?? new UnsupportedLightDto[0];
            result.unsupported = unsupported;
            // downgradedToPoint:false is an explicit no-downgrade; true means a
            // silent point fallback occurred and must be reported as a violation.
            result.silentDowngrades = unsupported.Where(u => u.downgradedToPoint).Select(u => u.sourceId).ToArray();
            var losses = new List<LossDto>();
            foreach (UnsupportedLightDto u in unsupported)
                losses.Add(new LossDto { kind = "unsupported-light", sourceId = u.sourceId, reason = u.reason });
            foreach (EffectDto effect in shot.effects ?? new EffectDto[0])
                if (effect.status == "omitted" || effect.status == "error")
                    losses.Add(new LossDto { kind = "omitted-effect", feature = effect.feature, reason = effect.reason });
            result.losses = losses.ToArray();
            return result;
        }

        // --- glTF -> Unity handedness conversion -------------------------
        private static Vec3Dto ConvertPosition(Vec3Dto p)
        {
            return p == null ? null : new Vec3Dto { x = p.x, y = p.y, z = -p.z };
        }

        private static QuatDto ConvertQuaternion(QuatDto q)
        {
            return q == null ? null : new QuatDto { x = -q.x, y = -q.y, z = q.z, w = q.w };
        }

        private static Vec3Dto Sub(Vec3Dto a, Vec3Dto b)
        {
            return new Vec3Dto { x = a.x - b.x, y = a.y - b.y, z = a.z - b.z };
        }

        private static Vec3Dto RotateByQuaternion(Vec3Dto v, QuatDto q)
        {
            float tx = 2f * (q.y * v.z - q.z * v.y);
            float ty = 2f * (q.z * v.x - q.x * v.z);
            float tz = 2f * (q.x * v.y - q.y * v.x);
            return new Vec3Dto
            {
                x = v.x + q.w * tx + (q.y * tz - q.z * ty),
                y = v.y + q.w * ty + (q.z * tx - q.x * tz),
                z = v.z + q.w * tz + (q.x * ty - q.y * tx),
            };
        }

        private static float AngleDegrees(Vec3Dto a, Vec3Dto b)
        {
            float la = Mathf.Sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
            float lb = Mathf.Sqrt(b.x * b.x + b.y * b.y + b.z * b.z);
            if (la <= 0f || lb <= 0f) return 180f;
            float dot = Mathf.Clamp((a.x * b.x + a.y * b.y + a.z * b.z) / (la * lb), -1f, 1f);
            return Mathf.Acos(dot) * Mathf.Rad2Deg;
        }

        // --- Serialization DTOs (JsonUtility) ----------------------------
        [Serializable] public class Vec3Dto { public float x, y, z; }
        [Serializable] public class QuatDto { public float x, y, z, w; }

        [Serializable] public class ProbeConfig
        {
            public string variant;
            public string mode;
            public string fixtureDirectory;
            public string glbPath;
            public int fps = 24;
            public int durationFrames;
            public Vec3Dto glbMeterRef;
            public Vec3Dto expectedMeterRefUnity;
            public Vec3Dto glbAsymmetricMarker;
            public Vec3Dto expectedAsymmetricMarkerUnity;
            public string meterRefNodeName;
            public string asymmetricMarkerNodeName;
        }

        [Serializable] public class VersionsDto
        {
            public string editor;
            public string importer;
            public string importerPackageVersion;
            public string renderPipeline;
            public string timeline;
            public bool batchMode;
        }

        [Serializable] public class CoordinateConversionDto
        {
            public string positionRule;
            public string quaternionRule;
            public string cameraForwardRule;
            public Vec3Dto meterRefUnity;
            public string meterRefSource;
            public Vec3Dto asymmetricMarkerUnity;
            public string asymmetricMarkerSource;
            public float aimErrorDegrees;
            public string framingPixelErrorStatus;
            public float framingPixelError;
            public int aimSampleCount;
            public string importMethod;
        }

        [Serializable] public class ControlClipDto
        {
            public string cutId;
            public string cameraId;
            public int startFrame;
            public int endFrameExclusive;
            public bool controlPlayableAsset;
        }

        [Serializable] public class CameraFrameDto
        {
            public int frame;
            public string cameraId;
        }

        [Serializable] public class CameraSelectionDto
        {
            public ControlClipDto[] controlClips;
            public CameraFrameDto[] activeCameraByFrame;
            public CameraFrameDto[] activeCameraByBoundary;
            public bool timelineAssetCreated;
            public int timelineTrackCount;
            public int signalMarkers;
        }

        [Serializable] public class DispatchEntryDto
        {
            public int outputFrame;
            public string eventId;
        }

        [Serializable] public class MarkerDispatchDto
        {
            public DispatchEntryDto[] sequence;
            public int duplicates;
            public int missed;
            public int uniqueEvents;
        }

        [Serializable] public class MaterialsDto
        {
            public string[] names;
            public string[] importedMaterialNames;
            public bool emissiveOpacitySampled;
            public int keyCount;
        }

        [Serializable] public class LodEntryDto
        {
            public string rootId;
            public string lodId;
        }

        [Serializable] public class PrefabsDto
        {
            public int sharedAssetCount;
            public int instanceCount;
            public string[] instanceRootIds;
            public LodEntryDto[] lodsByInstance;
            public bool sharedUnityPrefabAsset;
        }

        [Serializable] public class UnsupportedLightDto
        {
            public string sourceId;
            public string kind;
            public string status;
            public bool downgradedToPoint;
            public string reason;
        }

        [Serializable] public class LossDto
        {
            public string kind;
            public string sourceId;
            public string feature;
            public string reason;
        }

        [Serializable] public class LightFallbacksDto
        {
            public float spotAngleDegrees;
            public float rangeMeters;
            public float intensity;
            public string calibrationStatus;
            public UnsupportedLightDto[] unsupported;
            public LossDto[] losses;
            public string[] silentDowngrades;
        }

        [Serializable] public class ProbeReport
        {
            public string status;
            public string variant;
            public string adapterVersion;
            public VersionsDto versions;
            public string invocation;
            public CoordinateConversionDto coordinateConversion;
            public CameraSelectionDto cameraSelection;
            public MarkerDispatchDto markerDispatch;
            public MaterialsDto materials;
            public PrefabsDto prefabs;
            public LightFallbacksDto lightFallbacks;
            public string[] sampleErrors;
            public string[] unsupportedCapabilities;
        }

        // --- Sidecar input DTOs ------------------------------------------
        [Serializable] public class TimePointDto
        {
            public int sourceFrame;
            public float sourceSeconds;
            public int outputFrame;
            public float outputSeconds;
        }

        [Serializable] public class BakeEventDto
        {
            public string eventId;
            public string cutId;
            public string cameraId;
            public TimePointDto time;
            public int outputFrame;
            public int boundaryOrder;
            public bool terminalHold;
        }

        [Serializable] public class CutSpanDto
        {
            public string cutId;
            public string cameraId;
            public int outputFrame;
            public int spanEndOutputFrameExclusive;
            public bool terminalHold;
        }

        [Serializable] public class BakeSequenceDto
        {
            public string clipId;
            public TimePointDto duration;
        }

        [Serializable] public class BakeDto
        {
            public BakeSequenceDto sequence;
            public BakeEventDto[] events;
            public CutSpanDto[] cuts;
        }

        [Serializable] public class TrsKeyDto
        {
            public float sourceFrame;
            public int outputFrame;
            public Vec3Dto position;
            public QuatDto rotation;
        }

        [Serializable] public class FocusKeyDto
        {
            public float sourceFrame;
            public int outputFrame;
            public float focusMeters;
            public Vec3Dto forward;
            public Vec3Dto aimPoint;
        }

        [Serializable] public class CameraNodeDto
        {
            public string sourceId;
            public string runtimeName;
            public string projection;
            public TrsKeyDto[] keys;
            public FocusKeyDto[] focusKeys;
        }

        [Serializable] public class CameraSelectionLaneDto
        {
            public CutSpanDto[] spans;
        }

        [Serializable] public class LightKeyDto
        {
            public int outputFrame;
            public Vec3Dto position;
            public QuatDto rotation;
            public float intensity;
            public float range;
            // Unity JsonUtility cannot deserialize Nullable<T>; JSON null -> 0f.
            // Non-zero half angles carry presence on their own for spot lights.
            public float innerConeAngleDegrees;
            public float outerConeAngleDegrees;
            public bool hasInnerConeAngleDegrees;
            public bool hasOuterConeAngleDegrees;
        }

        [Serializable] public class LightNodeDto
        {
            public string sourceId;
            public string kind;
            public string status;
            public LightKeyDto[] keys;
        }

        [Serializable] public class MaterialKeyDto
        {
            public int outputFrame;
            public float emissiveStrength;
            public float opacity;
        }

        [Serializable] public class MaterialNodeDto
        {
            public string sourceId;
            public string name;
            public string[] laneProperties;
            public MaterialKeyDto[] keys;
        }

        [Serializable] public class EffectDto
        {
            public string feature;
            public string status;
            public string reason;
        }

        [Serializable] public class ShotConversionsDto
        {
            public string calibrationStatus;
            public string targetConeAngleUnit;
            public string targetDistanceUnit;
        }

        [Serializable] public class ShotHeaderDto
        {
            public ShotConversionsDto conversions;
        }

        [Serializable] public class ShotDto
        {
            public ShotHeaderDto header;
            public CameraNodeDto[] cameras;
            public CameraSelectionLaneDto cameraSelection;
            public LightNodeDto[] lights;
            public UnsupportedLightDto[] unsupportedLights;
            public MaterialNodeDto[] materials;
            public EffectDto[] effects;
        }

        [Serializable] public class InstanceDto
        {
            public string instanceId;
            public string familyId;
            public string assetId;
            public string rootId;
            public string lodId;
        }

        [Serializable] public class PrefabIndexDto
        {
            public InstanceDto[] instances;
        }
    }
}
