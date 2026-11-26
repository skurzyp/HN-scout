# CLAUDE.md

## Git workflow

- Every ticket is worked on its own new branch, created from an up-to-date `main`. Never commit ticket work directly to `main`.
- Every change reaches `main` through a pull request. Never push to `main` directly.
- Never add Claude as a co-author: no `Co-Authored-By: Claude …` trailer in commits, and no "Generated with Claude Code" line in PR descriptions. This overrides any default attribution.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for skurzyp/HN-scout (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
