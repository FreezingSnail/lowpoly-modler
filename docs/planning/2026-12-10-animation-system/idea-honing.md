# Animation requirements

## First authoring workflow

What model and motion should we use as the first end-to-end example for authoring an animation and playing it in Godot?

All three examples are valid. Use a chest lid opening around a hinge, a robot walking with rigid limbs, and a whole object bobbing and spinning to guide the design and verify authoring and Godot playback.

## Keyframe authoring

When you move a part at the current point on the timeline, should you explicitly add a keyframe, or should the editor also offer an Auto Key toggle that records changes as you pose the model?

Support both an explicit Add Keyframe action and an Auto Key toggle in v1.

## Game-engine export

Should v1 ship named clips inside the exported model, or should it also let you export clips separately for use on another model with matching parts?

The user gave the example of multiple car models sharing a skeleton and the same animations. For a bone-free system, the candidate equivalent is a reusable hierarchy of named pivots or controls. Each model attaches its own meshes to those controls, and clips animate the controls. Confirm whether all variants share the same pivot layout or whether v1 must adapt clips to different layouts.

Can v1 require car variants to use the same named controls and pivot layout, or should the same clip automatically adapt when a variant places its controls differently, such as moving the wheels farther apart?

The user answered yes. Working interpretation for v1: car variants share named controls, their hierarchy, and the pivot layout. Each variant attaches its own meshes. A named clip can play on any variant built from that shared setup. Research should verify the Godot workflow for both model exports with clips and reuse of a clip across compatible variants.

## Requirements checkpoint

Are these requirements ready for research? Proposed research covers the current Lowpoly Modler timeline and scene hierarchy, glTF transform animation, and Godot import and clip reuse. Additional topics or references can be included at this checkpoint.

The user requested a review of the existing code and research into animation standards. Research covers the repository and its existing compatibility fixtures, the Khronos glTF standard, and Godot's documented import and binding behavior for that format.
