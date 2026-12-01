---
name: standard-pipeline
description: Plan, implement, review across providers, test, and merge.
steps:
  - role: planner
  - role: coder
    note: Spawn one or more coders as the approved plan requires.
  - role: request_review
    note: Review each writer with a different provider.
  - role: tester
  - role: merge
auto_review: true
max_rounds: 3
merge_strategy: local
---
Use the standard pipeline:

1. Ask a planner to refine the work and verification strategy.
2. Spawn one or more coders for the approved, separable implementation tasks.
3. Request a cross-provider review for every writer and address blocking findings.
4. Ask a tester to run the relevant verification and change tests only.
5. Request the user-approved merge after reviews and tests pass.
