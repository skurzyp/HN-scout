# Owner Corrections are a separate layer over the inferred Profile

The Owner fixes a wrong inferred project field (summary, stack or current focus) with a Correction. A Correction is stored apart from the Inferred part, keyed by (repo, field), and takes precedence over it. The weekly rebuild replaces the Inferred part in full and never reads, merges or deletes Corrections. We chose this over a single editable Profile because the rebuild would wipe hand edits, and a merge would need rules nobody can predict. Keeping the two apart also means `/profile` can always show which fields are the Owner's and which were inferred. This is the same principle as [ADR 0004](0004-learning-through-feedback-examples-only.md): every change to the Profile has one clear owner, and feedback owns none.

## Considered Options

- **Rebuild overwrites everything**: simplest, but every correction is lost within a week, so correcting anything is pointless.
- **Corrections as hints in the rebuild prompt**: the model folds them into the next inferred value. Softer, but the model can drop or reword a correction without saying so, and afterwards nothing shows what was corrected.

## Consequences

- A Correction can go stale while the repo moves on (current focus most often). Each Correction stores the inferred value it replaced. When a rebuild infers something different from that value, the Owner gets one Proposed change offering to keep the Correction or use the new inferred value.
- When a repo leaves the repo selection, its Corrections go dormant and come back if it returns. A deleted repo's Corrections are removed at the next rebuild.
- Dependencies cannot be corrected. They come from manifests and drive Urgent alerts. A repo that should not count is left out with the `exclude` Runtime setting instead.
