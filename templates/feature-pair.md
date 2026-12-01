---
name: feature-pair
description: Implement a feature with a cross-provider review partner.
steps:
  - role: coder
  - role: request_review
    note: Select a provider different from the coder.
  - role: merge
auto_review: true
max_rounds: 3
merge_strategy: local
---
Implement the feature with a coder, then run structured review using a different provider. Address every blocking finding and request the user-approved merge only after the current revision passes.
