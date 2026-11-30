---
name: bugfix
description: Reproduce a bug with a failing test before fixing it, then review.
steps:
  - role: coder
    note: Reproduce the bug in a failing test before changing production code.
  - role: request_review
  - role: merge
auto_review: true
max_rounds: 3
merge_strategy: local
---
Have the coder first reproduce the bug with a focused failing test, then implement the smallest safe fix and run the relevant suite. Request structured review of the fix and regression coverage before asking to merge.
