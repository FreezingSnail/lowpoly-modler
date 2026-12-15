# Optional normal maps for Lowpoly Modler

Beads epic `lowpoly-modler-7t3` tracks this work. The current request covers design and implementation planning only.

## Problem

Fine modeled fittings consume much of the geometry budget on detailed assets. A painted hull should catch light along panel edges, recesses and small surface irregularities without requiring a separate mesh for every detail. Keep geometry for features that change the outline or need physical depth.

## Confirmed scope

- Add optional normal map support to the modeling tool.
- Treat a missing normal map as an ordinary unassigned state when opening a model. A user who never authored a map should see their existing appearance without an error.
- Leave existing examples, the frigate files and the live project untouched.
- Plan implementation in Beads with explicit dependencies, acceptance criteria, tests and a demonstration for each increment.

## Topics for design review

Candidate workflows include importing tangent-space PNGs, generating normals from painted brightness, independently painting height and controlling strength. Decide how these interact with shared surfaces, editing, undo, lighting, storage, interchange, MCP and performance. A dark stripe may be paint alone, so generating relief from brightness needs a deliberate user choice.

Distinguish an unassigned map from an explicit assignment whose image is unreadable. Establish the desired recovery behavior before choosing a file format.
