# Whole-system prototype results (PROTOTYPE, throwaway)

Nov 27, 2026 · branch `prototype/whole-system` · eve 1.5.0, AI SDK 7, Bun 1.4.3, Node 26

## The question

Can the whole v1 design in `PRD.md` be wired end to end on eve without an API key, and which technical problems would block or derail the build? Two parts:

1. **An eve skeleton** in `agent/` (root agent, Telegram channel, 15-minute tick, a durable digest workflow, the `propose_change` tool, the deep-matcher subagent). It is built with the real `eve build` and run with `eve dev` to see what the framework accepts.
2. **A simulation** in `sim.ts`. It drives the PRD's rules (`agent/lib/`) through four simulated days: onboarding, ticks, Digests, Reactions, Proposed changes, a failed Run and the Cost cap. It uses real free APIs and a fake model.

| Real | Fake |
| --- | --- |
| Algolia, HN Firebase API, article pages, GitHub REST (unauthenticated, disk-cached in `.cache/`), OSV | The model: a keyword scorer behind the **real** AI SDK providers via a custom `fetch`, so the request bodies are exactly what would go on the wire |
| eve 1.5.0 build and dev server | Telegram (enforces 4096 chars, 64-byte `callback_data`, allowed HTML tags) |
| | Upstash (in-memory map with the PRD's key names; counts commands) |

The fake model's picks are meaningless. Quality is out of scope here; the matching funnel (#6) covered it.

## Run it

```sh
cd prototypes/whole-system
bun install
bun sim.ts          # GH_HANDLE=<handle> DAYS=<n> to change the Owner or the length
bun run typecheck   # tsc over agent/ and sim.ts
bunx eve build      # the eve skeleton
bunx eve dev --no-ui --port 2077 &   # then: curl -X POST localhost:2077/eve/v1/dev/schedules/tick
```

## Verdict

v1 is buildable as designed, with the corrections below. Nothing found is a dead end. Five things the PRD states would fail or misbehave as written, and the prototype shows a working replacement for each.

### Settled by running the code

| # | Finding | Evidence | PRD change |
| --- | --- | --- | --- |
| 1 | **Durable per-deep-match steps work from plain code, but not as subagent calls.** A top-level `"use workflow"` function in `agent/lib/` with one `"use step"` per deep match builds. Started with `start()` from `eve/workflow/api` in the tick handler, it runs every step **without an agent session** (`sessionIds: []`). `/run` can start it the same way from the channel's `onMessage`. The pattern is undocumented: `export default async function` is rejected ("marks the nested function"), a named `export async function` is accepted, and an `agent/workflows/` directory is ignored with a warning. | `agent/lib/daily-run.ts`, `eve dev` log: `step fetchAndFilter → deepMatch 1/2/3 → sendDigest` | Section 3: "each deep match is a `"use step"` call inside the daily-run workflow (`lib/daily-run.ts`), started with `start()` from the tick and from `/run`", not a deep-matcher subagent. Drop `subagents/deep-matcher/`. Cost is about 3 events per step, so ~50 Workflow events a day. |
| 2 | **One 15-minute tick replaces `schedules/daily-digest.ts`.** `defineSchedule.cron` is fixed at build time, but digest time and zone are Runtime settings. In the simulation, `planTick` decides from stored state: due when local time ≥ digest time and today's Digest isn't sent. The same rule is the missing **watchdog** for the 95% reliability goal, since a missed or failed Run retries on the next tick (capped at 3 attempts). | `agent/lib/core.ts` `planTick`; sim: setting changed 07:00 → 06:30 took effect the next day with no redeploy | Section 5: one `schedules/tick.ts` on `*/15`. It answers the open question on run reliability. |
| 3 | **The catch-up rule conflicts with onboarding.** With catch-up alone, the first Digest went out at 20:15 on the evening of `/start`, but the PRD says Digests start at the next digest time. Fixed by marking today done when the first build lands after digest time. Changing the digest time to one that already passed today makes a Digest go out at the next tick. That's acceptable, but it should be stated. | sim run 1 vs run 2 | Section 5, Onboarding: state both behaviours. |
| 4 | **A failed Run loses its Items.** The first attempt marked every evaluated Story as seen, then the Telegram send failed. The retry found 0 fresh Stories and sent "Nothing matched today". The PRD's "dedupe by HN id" plus retries silently drops a day. | sim: `failed` then `ok … fresh 0 … Nothing matched today` | Sections 2 and 3: commit `seen` only after a successful send, or store the Run's Items and resend them on retry. |
| 5 | **Alerts on the Owner's real repos are noisy.** The 5 selected repos have 51 Watched dependencies, all with lockfile versions. They match 56 OSV records, and 25 of those have no severity. About 15 clusters (PYSEC ids with only a CVE alias, e.g. `torch 2.6.0+cu124`) have no GHSA twin, just a CVSS_V3 vector. The PRD's "no severity → alert" turns each into an Urgent alert. The baseline message was **4,854 characters**, over Telegram's 4,096. | sim baseline scan, severity breakdown | Section 8: severity per alias cluster, then a CVSS v3/v4 calculator over the vector, with "unknown" only when both fail. Split the baseline into several messages (or a count plus the top N). |
| 6 | **Lockfile reality.** `uv.lock`, `poetry.lock` and `bun.lock` all occur in the Owner's repos, and the PRD's list lacks `bun.lock`. A workspace monorepo has manifests under `apps/*` and one lockfile at the root, so the manifest-to-lockfile pairing must fall back to the workspace root. Without lockfiles, all 51 versions came from range minimums: `torch>=2.6.0` reads as 2.6.0. | `agent/lib/deps.ts` | Section 8: add `bun.lock` and the workspace-root rule. |
| 7 | **One message, one keyboard.** A Telegram message carries one inline keyboard, under the whole message. "Buttons per Item" in a one-message Digest means one numbered row per Item (`1 👍 👎 More Issue`). Swapping in the 👎 reason row edits the whole keyboard. | `agent/lib/telegram.ts` `digestKeyboard` | Section 6: say so, or send each Item as its own message. |
| 8 | **`/run` after today's Digest** re-runs over an already-seen window and sends a second, empty Digest (open question in the PRD). | sim | Decide: refuse with "today's Digest was sent at 07:02", or run with a fresh window. |
| 9 | **Provider layer works through all three strategies with strict structured output.** Direct OpenAI sends `/v1/responses` with `text.format` `json_schema strict` and `reasoning.effort: low`. Gateway sends the AI SDK spec to `/v4/ai/language-model` with `providerOptions.openai.reasoningEffort` forwarded as is. OpenAI-compatible sends `/v1/chat/completions` with `json_schema strict` and `reasoning_effort: low`, but only with `supportsStructuredOutputs: true`. eve's `openai()` helper takes only a model id (no `fetch`, no provider options), so per-call effort for pipeline calls goes through `providerOptions`. `@ai-sdk/openai` also adds `reasoning.summary: "detailed"` unless told otherwise. | sim "Provider matrix" | Section 7: per-strategy effort mapping; `supportsStructuredOutputs: true` on the generic strategy. |
| 10 | **Startup validation as specced works** and catches the right misconfigurations (missing models or context window on openai-compatible; unknown price warns that the Cost cap can't cover the slot). | sim "Startup validation" | none |
| 11 | **Proposed change rules hold up**: the 1,500-character cap, superseding, stale "before" → fresh proposal, 24 h expiry, and the stale-Correction conflict after a rebuild ("Keep mine / Use inferred"). The Cost cap holds mid-Run with the PRD's footer. | sim | none |
| 12 | **Bun works as package manager** for `bun install`, `eve build` and `eve dev` (eve's CLI runs on Node). `eve eval` was not tried. | this directory | none |

### Measured load (4 simulated days, the Owner's real repos)

- **GitHub:** 33 requests for a 5-repo Profile build (5–8 per repo, including lockfile blobs). Unauthenticated, 13 of 60 were left after one build, so the token is required, as the PRD says.
- **HN Firebase:** ~110–140 requests per Run for top comments. One Run with real network took **20–23 s** for HN plus 15 article fetches, done sequentially. Model calls come on top (fake here). Well inside 300 s, and parallel fetches would cut it further.
- **Articles:** 15–25% fail per Run (401/403/503, too short); the "based on discussion" fallback is needed daily.
- **Upstash:** ~4 commands per tick for the alert check (~12K a month) and ~8 per tick in total with the scheduler reads (~24K a month), against 500K free.
- **Model spend (fake token counts ≈ chars/4):** ~$0.006 a day at the PRD's prices, in line with the PRD's ~$0.01.

### Not settled

- Deploying to Vercel Hobby: the real Workflow event count per tick, OIDC inside schedule handlers, and the Telegram webhook behind Deployment Protection.
- `eve eval` under this setup, and the eval judge on the `deepMatch` slot (needs the experimental `decisionModel`).
- Deep-match latency with a real model (15 calls; run them in parallel inside the workflow if needed).

The local research notes cover what the docs say (eve, Vercel/Upstash, providers, external APIs). Those notes aren't committed.
