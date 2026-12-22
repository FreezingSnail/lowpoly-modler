# Requirements and planning decisions

## Requested outcomes

- Prioritize human authorship, especially for people with little modeling experience.
- Give the viewport more room and make the next action easier to find.
- Include built-in objects and reusable personal props. Treat posed hands as a flagship use case.
- Plan delivery in waves with concrete implementation work.

## Proposed defaults

These choices make the plan executable. They remain open to revision after the pilot.

| Decision | Reason | Revisit when |
| --- | --- | --- |
| One Build workspace with Edit shape inside it | Avoid asking people to choose an expertise level | Users repeatedly lose the route back to whole-object editing |
| Always-visible Add, transient library | Reclaim stage space between insertions | Repeated placement is slower than a pinned browser |
| Editable independent copies, static rest geometry | A reused glove can change without affecting the original | A demonstrated need for linked or animated props justifies a separate contract |
| Same browser origin or desktop profile for My Props | Cross-project reuse without accounts | Real desktop restart tests fail or people need device sync |
| 12 pilot, 24 intermediate, 40 launch objects | Learn before multiplying authoring and support costs | Pilot quality or download cost is poor |
| 60% usable stage at 1280×800, 15-minute build | Concrete checks for the review goals | Baseline or observed sessions show a stronger measure |

## Unresolved evidence

Verify the exact Medusa source before labeling or distributing its hands. The local Manta example is a study candidate. If unavailable, make original replacements and record the remaining difference. Verify distribution rights for every shipped asset. Verify WebView storage in a real packaged app before claiming persistence. Collect novice observations before claiming usability improvements.

The scope excludes product code during planning, an online marketplace, cloud accounts, automatic linked updates, general rig transfer, autonomous scene generation and replacing the native project format.
