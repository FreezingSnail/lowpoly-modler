# Camera state and persistence

Terra camera investigation, checked against the repository. The reported origin lock has two causes. The rig starts orbiting the origin and free look has no independent control. GIF then replaces even a panned pose with a fitted camera.

```mermaid
flowchart LR
  Input --> Rig[ViewportCamera]
  Rig -->|capture| Picker
  Picker -->|save-camera| Document --> Manifest
  Document -->|recall| Picker --> Rig
  Rig -->|heading and tilt only| GIF
```

- [Gesture resolver](../../../../src/viewport/cameraGesture.ts) maps right drag and Alt+left to pan. [ViewportCamera](../../../../src/viewport/cameraControls.ts) initializes target at zero, translates it on pan, and orbits that target. Frame sets a bounds center. Switching back from a named axis can restore a prior perspective target. Distance, ortho height and clipping adapt to scene scale. Keep existing gestures. Show the pivot and provide independent eye rotation, local movement and a pickable target.
- [Named picker](../../../../src/ui/namedCameraPicker.ts) captures active position, target and the applicable lens. The stored [document](../../../../src/editor/document.ts) permits an up vector but the picker and yaw/pitch state omit it. A rolled camera can lose orientation on recall. [App](../../../../src/App.tsx) applies the startup pose once per project generation, while recall is transient. A selected picker ID can outlive manual navigation. Export must snapshot actual pose or explicitly resolve the saved ID.
- [Manifest reader and writer](../../../../src/storage/projectManifest.ts) currently support versions 1 through 26. Named cameras require at least 12 and startup at least 21. Follow actual feature selection, clone paths and validator gates, including combined features. Keep existing documents on their existing minimum version when new fields are absent. Use the next available version per new persisted feature at landing.
- [Turntable renderer](../../../../src/export/turntableRenderer.ts) has pinned perspective, fixed orthographic and baseline matrix code with single-frame guards. [Scene math](../../../../src/scene/sceneMath.ts) already contains shared orbit math. Extract reusable camera resolution without relaxing turntable guards. Preserve the existing viewport clip planes in an exact snapshot. Evaluate named auto-clipping from posed bounds with the same rule at every consumer.
- Regression anchors include [camera controls](../../../../src/viewport/cameraControls.test.ts), [named camera tests](../../../../src/ui/namedCameraPicker.test.ts), [projection tests](../../../../src/scripting/renderProjection.test.ts) and [manifest tests](../../../../src/storage/projectManifest.test.ts). Extend the existing desktop camera and toolbar flows for focused keyboard access, small viewports and escape from pilot.
