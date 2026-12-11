# Modeling fidelity requirements

The project brief, name `modeling-fidelity`, and artifact folder `docs/planning/modeling-fidelity/pdd/` are confirmed. [Project brief](rough-idea.md)

The user chose to start with requirements clarification.

## First release

Which capabilities should ship in the first release?

- Trapezoid editing, denser round primitives, and smooth shading. Follow with cuts and bevels.
- Include cuts and bevels in the first release as well.
- Prioritize trapezoid editing, cuts, and bevels on existing parts. Follow with denser primitives and smooth shading.

The user chose to include cuts and bevels in the first release alongside trapezoid editing, denser round primitives, and smooth shading.

## Cut and bevel scope

Which geometry should the first release let users cut and bevel?

- A straight cut through one face and a bevel on one edge of a closed part.
- The same tools for closed parts, plus straight cuts on flat panels such as signs and awnings.
- Cuts across multiple faces and bevels along connected edges in the first release.

The user directed the remaining planning to continue with recommendations. The chosen scope includes straight cuts across a planar quad on a closed part or a two-sided flat panel, and a bevel on one convex edge of a closed part. Loop cuts and connected-edge bevels can follow.

## Workflow and release checks

- Resize the edge defined by two selected points. Keep its midpoint and let the user enter a length in the part's local units.
- Offer 8, 16, and 32 segments when adding round primitives. Keep 8 segments and flat shading as the default. Allow selected faces to switch between flat and smooth, with hard rims on round primitives.
- Preview a cut or bevel before applying it. Support keyboard entry and the existing trackpad selection workflow. Undo and redo each applied operation in one step.
- Keep paint registered to retained surfaces during cuts and bevels. Accept planar faces with an affine UV map, where one mapping applies across the whole face. Explain unsupported paint or mesh geometry before changing anything. Leave bevel strips paintable.
- Keep existing archives readable. Write a new archive version only when the document uses authored smooth shading or an explicit two-sided face setting.
- Ship the editor workflows first. Include the existing Add Part command in the primitive resolution work. Plan new topology and shading commands for a later automation pass.
- Use a painted trapezoid, a smooth 32-sided tube, a cut two-sided sign, a cut-and-pulled box panel, and a painted rounded box edge to verify the release.
