# HN Scout PRD: validation against primary sources

Validated: 2026-11-26. Subject: `/Users/stanislawkurzyp/Documents/codding/HN-scout/PRD.md` (Draft, Nov 26, 2026). PRD.md was not edited.

Verdict legend: **Verified** (primary source confirms), **Contradicted** (primary source gives a different value, stated), **Partly** (right in part, with a caveat), **Unverified** (no primary source found, or I could not test it).

Method notes: Vercel and Anthropic docs were read from their own sites. eve was checked three ways: the npm tarball (`npm pack eve`, v1.5.0, whose `docs/` and `dist/` ship inside the package), `gh api repos/vercel/eve`, and Vercel's eve docs page. Algolia and HN were queried live on 2026-11-26. Where I infer something rather than read it, it is labelled "inference".

---

## 1. Summary: issues that would change the PRD, ranked by impact

1. **The Hobby cron constraint is wrong for eve, and the external-trigger workaround is probably unnecessary.** eve does not use legacy Vercel Cron Jobs. On Vercel, each `agent/schedules/*` file becomes a **Vercel Schedule** (beta). On Hobby, Schedules can run **every 15 minutes at most**, with a **fixed 15-minute jitter window**, not "once a day, plus or minus 59 min". The legacy Cron Jobs page still says once a day, so the PRD quoted the wrong product. Consequences:
   - v1 urgent alerts can run on a 15-minute schedule on Hobby, with no GitHub Actions trigger. That is 2,880 runs a month against a Hobby cap of **5,000 schedule runs per billing period**.
   - Schedules are in beta, and failed runs are **not retried**. The PRD needs a retry or watchdog answer for its 95% reliability metric.
2. **"~150 stories/day with 50+ points" is about 3x too high.** Live Algolia queries for 7 consecutive 24h windows returned **37–68 stories/day with points ≥ 50 (mean 54)**. With points ≥ 20 the range was 53–91, and the total of all stories in 24h was 1,024. Two knock-on effects:
   - The cheap filter sees about 55 titles, not 150. "Keep top ~15" then means keeping about 27% of candidates, which is weak filtering.
   - Show HN and Ask HN are already `story`-tagged, so a separate query is redundant.
3. **The cost-table arithmetic is correct, but the budget model is internally inconsistent.** I recomputed every row from verified prices and they hold (section 4). The problem is the recommended setup:
   - It deep-matches exactly 5 stories to emit 3–5 digest items, but the deep-match step is also supposed to *drop* items without a specific link. To reliably fill 3–5 items you need to deep-match more than 5.
   - The deep-match model is Sonnet 5.5, which has adaptive thinking that cannot be disabled (`thinking.types.disabled.supported = false`). Thinking tokens bill as output, so "~2K out" is likely an underestimate. Magnitude unverified.
4. **The Telegram "read status" metric cannot be measured.** The Bot API has no read-receipt field. The metric needs a proxy (see section 3).
5. **The eve Telegram channel is a good fit, but a few PRD assumptions need correcting:**
   - It sends plain text by default (no `parse_mode`) and answers *every* private message from *anyone* unless `onMessage` restricts it. The PRD does not mention restricting access, so as written a public bot can burn the Anthropic budget.
   - Built-in inline buttons exist only for tool approvals and questions. 👍/👎/"more like this" need custom code via `onCallbackQuery` plus `reply_markup`, which the channel exposes.
   - There is no documented slash-command registry for private chats, so `/profile`, `/refresh` and `/run` need custom `onMessage` routing.
6. **eve is no longer "preview" in package terms.** `eve` is at **v1.5.0** (npm, 2026-11-25), Apache-2.0, and its GitHub releases are not marked prerelease. The PRD's "preview status, +30–50% buffer" is stale, though pinning the version is still sensible because 0.x to 1.x had upgrade guides. The beta parts are the platform pieces it depends on, notably Vercel Schedules.
7. **eve's `evals/` convention is different from the PRD's.** Evals are `evals/**/*.eval.ts` files using `defineEval`, with a required `evals/evals.config.ts`. A dataset is an exported array that runs once per row. The PRD's `evals/stories.json` needs to become a TS dataset. `eve eval` is real and boots a local server, or targets `--url`.
8. **Cross-run state: eve's built-in state is per-session only.** `defineState` dies with the session, and each schedule fire starts a new session. Dedup IDs and feedback must live in an external store (Neon, Upstash, or Blob). Upstash publishes `@upstash/agentkit-eve` (v0.20.0, 2026-11-17), so Redis has a ready adapter and Neon needs your own tool code.
9. **GitHub token is effectively mandatory.** Unauthenticated REST is 60 requests/hour per IP. Reading ~6 endpoints per repo for 10 repos is already about 60 calls. Mark the token "required".
10. **Minor and housekeeping items:**
    - Model price/name claims are all correct.
    - The Vercel non-commercial clause is verified. Your tool is personal, so fine.
    - Workflow-event estimate "about 3K/mo" is plausible but depends on step count (section 5).

---

## 2. Answers to the PRD's open questions that research settles

| PRD open question | Answer | Source |
| --- | --- | --- |
| Which storage: Neon or Upstash? Depends on what eve supports best. | **eve has no built-in structured store.** Its supported persistence is (a) Vercel Workflows for session durability (automatic), (b) memory providers: built-in `fileMemory()` on Vercel Blob, Upstash AgentKit (Redis), Supermemory, or a custom provider. Memory providers are conversational recall/capture, not a place for a "seen story IDs" table. **Recommendation (inference):** use a plain DB called from a tool. **Upstash Redis** has the only first-party adapter (`@upstash/agentkit-eve`), and a SET of seen IDs plus a few JSON keys fits easily in the free 500K commands/month and 250 MB. **Neon** also fits (1 GB/project free, scale-to-zero after 5 min) if you want SQL. Either is fine, so pick Redis for least code. | https://unpkg.com/eve@1.5.0/docs/memory/index.mdx (also in the npm tarball), https://vercel.com/docs/frameworks/agents/eve, https://www.npmjs.com/package/@upstash/agentkit-eve, https://upstash.com/pricing/redis, https://neon.com/pricing |
| How does eve store state between runs? | Within a session: `defineState` (durable across steps, crashes, redeploys). **Across sessions: not stored.** The docs say verbatim "Markdown-form schedules start a new session each time they fire... Store data that must carry over between runs outside session state." Use a memory provider or your own DB. | `docs/concepts/state.md` and `docs/schedules.mdx` in the eve@1.5.0 tarball; https://vercel.com/docs/frameworks/agents/eve |
| Does eve's Telegram channel support inline buttons, or custom webhook? | **Both, partly.** Built in: inline-keyboard buttons for tool approvals and option questions (human-in-the-loop), `answerCallbackQuery` handling, and an `onCallbackQuery(ctx, query)` hook for any other callback. `ctx.telegram.sendMessage` accepts a `reply_markup` body, and `ctx.telegram.request` issues any raw Bot API method. So custom 👍/👎 buttons are feasible inside the channel file, with no separate webhook. **Not built in:** feedback buttons, `parse_mode` (default is plain text), slash-command routing in private chats. Webhook route is `POST /eve/v1/telegram`. Registered via Vercel Connect, or manually with `setWebhook` if you use portable credentials. | https://vercel.com/docs/frameworks/agents/eve, eve tarball `docs/channels/telegram/index.mdx`, `docs/channels/telegram/reference.mdx`, `dist/src/public/channels/telegram/api.d.ts` and `telegramChannel.d.ts` |
| Is the deep-match model Sonnet 5.5 or Haiku 5.5? | Cost does not force the choice. Sonnet 5.5 deep match at 5 stories is about $6.6/mo for deep match alone ($7.7 with filter and profile), Haiku 5.5 is about $0.7/mo. The $10/mo goal holds for up to about 7 Sonnet deep matches/day (section 4). Quality is an eval question, not a pricing one. Sensible plan: run the eval set on both. | Anthropic pricing page (section 4) |
| How many cheap-filter survivors (~5 or ~15)? | Given only ~55 candidate stories/day clear 50 points, ~15 survivors is a 27% pass rate, so the cheap filter does little. Two defensible options: (a) lower the points threshold to ~20 (53–91 candidates/day) and keep ~10–15, with a Haiku first pass; or (b) keep the 50 threshold, skip the cheap filter, and send the ~55 titles straight to a Haiku 5.5 scorer that keeps ~8. Deep-match with Sonnet at most 5–7/day to stay under $10. | Live Algolia sample (section 3, row 4.x); cost table (section 4) |
| Which GitHub handle / private repos; digest hour / timezone | Not research questions. For timezone: eve `defineSchedule` takes an IANA `timezone` field, so "09:00 Europe/Warsaw" is expressible, but Hobby's 15-min jitter still applies. | `docs/schedules.mdx` in the eve tarball; https://vercel.com/docs/schedules/concepts |

---

## 3. Claim-by-claim table

### 3.1 eve framework

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 1.1 | "Vercel's eve agent framework (TypeScript)" exists | **Verified** | npm package `eve`, CLI `eve`, repo `vercel/eve` (Apache-2.0, ~6.1K stars, pushed 2026-11-26). Maintainers include `rauchg` and `vercel-release-bot`. "Filesystem-first framework for durable backend AI agents that run anywhere." | https://github.com/vercel/eve, `npm view eve` (v1.5.0, published 2026-11-25) |
| 1.2 | eve is "in preview; APIs change" | **Contradicted / stale** | Version is **1.5.0**; GitHub release `eve@1.5.0` has `prerelease: false`. The Vercel eve doc page I fetched carries no beta label. Search-result snippets claimed "beta"/"public preview" on other pages, which I could not confirm in a fetched page. Pin the version anyway: the package ships upgrade guides (`docs/guides/upgrade/*`) because breaking changes did occur. | `gh api repos/vercel/eve/releases`; https://vercel.com/docs/frameworks/agents/eve |
| 1.3 | Layout: `agent/agent.ts`, `instructions.md`, `tools/`, `skills/`, `subagents/`, `channels/`, `schedules/` | **Verified** (with corrections) | All exist in the README "Authored Directory". Corrections: (a) the Telegram channel is a file `agent/channels/telegram.ts`, created by `eve add channel/telegram`; (b) a schedule is `agent/schedules/daily-digest.ts` (the docs' own Telegram example uses exactly this filename); (c) a subagent is `subagents/<id>/agent.ts`, not an empty dir; (d) skills can be `.md` or `.ts`; (e) eve also has `hooks/`, `connections/`, `sandbox/`, `workspace/`, `memory/`, and **`lib/`** for shared code (the right home for the PRD's "plain TypeScript modules" mitigation). | eve tarball `README.md` (Authored Directory), https://unpkg.com/eve@1.5.0/README.md |
| 1.4 | `eve dev` is a command | **Verified** | "Start the local development server and terminal UI." | `docs/reference/cli/index.md` in tarball |
| 1.5 | `eve eval` is a command | **Verified** | Runs `*.eval.ts` under `evals/`, boots a local dev server or targets `--url`; flags `--strict`, `--repeat`, `--junit`, `--tag`. Default LLM-judge model is `typesafe-ai/jev`, so judged assertions call another model (cost not stated). | `docs/evals/running.mdx`, `docs/evals/index.mdx` in tarball |
| 1.6 | Evals live in `evals/stories.json` | **Contradicted** | Evals are `evals/<name>.eval.ts` with `defineEval({ async test(t){...} })`, plus a required `evals/evals.config.ts`. A dataset is an exported array that runs once per row. Encode the ~20 stories as a TS array, or load the JSON inside an eval. | `docs/evals/index.mdx`, `docs/evals/cases.mdx` |
| 1.7 | eve has a Telegram channel | **Verified** | `telegramChannel` from `eve/channels/telegram`; setup `eve add channel/telegram`; webhook `POST /eve/v1/telegram`. | `docs/channels/telegram/index.mdx` in tarball; https://vercel.com/docs/frameworks/agents/eve |
| 1.8 | Telegram channel supports inline buttons | **Partly** | Built-in only for tool approvals and option questions (HITL). Custom buttons via `onCallbackQuery` and `reply_markup` in `TelegramMessageBody`. See section 2. | `docs/channels/telegram/reference.mdx`, `dist/.../telegram/api.d.ts` |
| 1.9 | Schedules map to Vercel cron | **Contradicted (more precise)** | They map to **Vercel Schedules** (beta), one Vercel schedule per file, named `eve.<name>`, invoking a private function (no `CRON_SECRET` needed). Not legacy Cron Jobs. Failed invocations are not retried. `eve dev` never fires schedules on cadence; use `POST /eve/v1/dev/schedules/<name>` to trigger one manually. | `docs/schedules.mdx` in tarball ("On Vercel" section) |
| 1.10 | State between runs | See section 2 | `defineState` is per-session; memory providers or own DB for cross-run. | `docs/concepts/state.md` |
| 1.11 | Model config via direct Anthropic key, not AI Gateway | **Verified (supported)** | `model: "<provider>/<id>"` string routes through AI Gateway (OIDC auth on Vercel, no provider key needed). Direct: `import { anthropic } from "eve/models/anthropic"; model: anthropic("<native id>")` reads `ANTHROPIC_API_KEY`. In deployment the key must be in the server env. Note the docs' direct-helper default is `claude-sonnet-5`, so pass the model ID explicitly. Gateway IDs in the docs use a dotted form (`anthropic/claude-opus-5.5`), while Anthropic's native IDs are `claude-opus-5-5`; do not mix them. | `docs/agent-config.md` in tarball; https://platform.claude.com/docs/en/about-claude/models/overview |
| 1.12 | eve runs a Haiku filter and a Sonnet deep match as separate stages | **Partly** | An eve agent has one root model; declared subagents have their own `agent.ts` and accept the same config, so "deep-matcher" as a Sonnet subagent works. The "one batched Haiku call" is simplest as a plain AI SDK/Anthropic call inside a tool, rather than a whole agent turn. Note also that each agent turn re-sends context on every tool step, which raises input tokens versus the PRD's flat 12K. Unverified magnitude. | `docs/agent-config.md`, `docs/subagents/index.mdx` |
| 1.13 | (Not in PRD) Hobby support / hosting prerequisites | **Note** | eve compiles to Vercel Functions + Workflows + AI Gateway. Docs prerequisites: Node.js 24+, pnpm, a Vercel account/team "with AI Gateway access". `eve deploy` deploys to Production. | https://vercel.com/docs/frameworks/agents/eve |

### 3.2 Claude models and pricing

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 2.1 | Model names Haiku 5.5, Sonnet 5.5, Opus 5.5 | **Verified** | API IDs `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`; all 1M context, 128K max output. Earliest retirement among the three: Opus 5.5 "not sooner than September 22, 2027". | https://platform.claude.com/docs/en/about-claude/models/overview |
| 2.2 | Haiku 5.5 $0.10 in / $0.50 out, "prompts up to 100K tokens" | **Verified** | Over 100K tokens per request: $0.50 / $2.50. The threshold counts cache reads and writes. Not a risk here (filter prompt is about 10K). | https://platform.claude.com/docs/en/about-claude/pricing |
| 2.3 | Sonnet 5.5 $2 / $10 | **Verified** | Matches. | same |
| 2.4 | Opus 5.5 $4 / $20 | **Verified** | Matches. | same |
| 2.5 | "Prompt caching of the profile lowers these further" | **Verified, but small** | 5-min write 1.25x input, 1-h write 2x, read 0.1x (Sonnet 5.5 and Opus 5.5 reads are 0.05x: $0.10 and $0.20/MTok; Haiku 5.5 read $0.01). Only the ~3K-token profile/rubric prefix is cacheable; article and comments differ per call. Saving is at most about $0.9/mo on the recommended setup (section 4). | same |
| 2.6 | (Not in PRD) Batch API | **Note** | 50% off input and output. Sonnet 5.5 batch is $1 / $5. A daily non-urgent digest could use it, which would halve deep-match cost, but eve's agent loop is synchronous, so this requires calling Anthropic directly from a tool. | same |
| 2.7 | (Not in PRD) tokenizer | **Note** | Claude 4.7+ models (which include all 5.x) use a tokenizer that produces ~30% more tokens for the same text than earlier models. Token budgets estimated from older rules of thumb may be low. | same |

### 3.3 Vercel Hobby, AI Gateway, storage

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 3.1 | Cron "once a day, ±59 min" on Hobby | **Contradicted for eve** (true for legacy Cron Jobs) | Legacy Cron Jobs on Hobby: once per day, ±59 min (page marks them "a legacy feature" being migrated to Schedules). **Schedules (what eve uses): Hobby min interval 15 min, jitter always 15 min, 5,000 runs and 500 dynamic-schedule creations per billing period, up to 100 static schedules per deployment.** Late runs expire after jitter + shortest interval (at least 10 min). | https://vercel.com/docs/cron-jobs/usage-and-pricing, https://vercel.com/docs/schedules/limits, https://vercel.com/docs/schedules/concepts, eve `docs/schedules.mdx` |
| 3.2 | Function invocations 1M/mo | **Verified** | "1 million included". | https://vercel.com/docs/functions/usage-and-pricing, https://vercel.com/docs/plans/hobby |
| 3.3 | Fluid active CPU 4 h/mo | **Verified** | 4 hours; billing pauses during I/O waits such as model calls. Also 360 GB-hrs provisioned memory, which bills during I/O. Exceeding a Hobby allowance can pause the deployment for about 30 days. | same |
| 3.4 | Workflow events 50K/mo | **Verified** | 50,000 events/mo plus 1 GB data written. A normal step is 3 events; run itself 3; sleep 2; hook 2+. Hard cap 25,000 events/run. | https://vercel.com/docs/workflows/pricing |
| 3.5 | Workflow events "about 3K" expected | **Unverified (plausible)** | At 3 events per step, 3K/mo is about 1,000 steps/mo (~33 steps/day). A daily run that makes 5-7 deep matches with a tool loop each could be 30-100+ steps, i.e. 3K-9K/mo plus Telegram turns. Still far below 50K. Treat as order-of-magnitude. | https://vercel.com/docs/workflows/pricing (formula), my arithmetic |
| 3.6 | "Hobby (free, personal non-commercial use)" | **Verified** | Terms: "You shall only use the Services under a Hobby plan for your personal or non-commercial use." | https://vercel.com/legal/terms |
| 3.7 | Function max duration vs deep-matching 5-15 articles in one run | **Fits, with a design note** | Hobby max function duration: 300 s (default and max). eve sessions run as Vercel Workflows, each step is its own function invocation (the 300 s applies per step), and workflow run duration has no limit. So a 15-story run fits provided no single step (one model call, or one tool that loops over all stories) exceeds 300 s. Do not write one tool that loops through all 15 deep matches serially. Unverified: how eve sets `maxDuration` by default. | https://vercel.com/docs/functions/limitations, https://vercel.com/docs/workflows/pricing, eve `docs/guides/deployment/vercel.mdx` |
| 3.8 | AI Gateway free tier "offers only some models" | **Verified** | "The free tier includes a subset of models, not the full catalog," with lower per-model rate limits. Whether Claude 5.5 models are in the free subset: **Unverified** (the list is a dynamic page). | https://vercel.com/docs/ai-gateway/pricing |
| 3.9 | BYOK requires buying Gateway credits | **Verified** | "BYOK is available on the paid tier... your team needs purchased AI Gateway credits and a positive credit balance. Without a positive balance, AI Gateway rejects BYOK requests with a 402." Extra: fallback to Vercel keys is on by default; turning it off costs $0.20/1,000 requests. | https://vercel.com/docs/ai-gateway/authentication-and-byok/byok, https://vercel.com/docs/ai-gateway/pricing |
| 3.10 | Marketplace free tiers for Neon / Upstash Redis | **Verified** (limits per provider sites) | Marketplace lists Neon and "Upstash for Redis"; installs on all plans (`vercel install neon --billing-plan free`). Neon Free: 100 projects, 1 GB/project, 100 CU-hours/project, scale-to-zero after 5 min. Upstash Free: 500K commands/mo, 250 MB, 1 DB, 10 GB bandwidth. Whether the Marketplace-provisioned free plan has identical limits to the provider's own site is **Unverified**. | https://vercel.com/docs/marketplace-storage, https://neon.com/pricing, https://upstash.com/pricing/redis |

### 3.4 HN data sources

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 4.1 | Algolia can filter last-24h stories by points | **Verified (executed)** | `search_by_date?tags=story&numericFilters=created_at_i>T,points>=50` works. `hitsPerPage=1000` accepted. | Live query 2026-11-26; https://hn.algolia.com/api |
| 4.2 | "~150 stories/day with 50+ points" | **Contradicted** | 24h windows ending 2026-11-26 back 7 days, points ≥ 50: **37, 56, 61, 68, 38, 58, 59** (7-day total 377, mean 54). Points ≥ 20: 53, 84, 90, 91, 57, 82, 90. Points ≥ 100: 24-47. All stories in 24h: 1,024. | Live queries (script run by me) |
| 4.3 | Tags for Show HN and Ask HN | **Verified** | `show_hn`, `ask_hn` tags work; those posts also carry the `story` tag (e.g. `["story","author_x","story_ID","show_hn"]`), so `tags=story` already includes them. 7-day counts at 50+ points: 15 Show HN, 6 Ask HN, out of 377. | Live queries |
| 4.4 | Algolia rate limits | **Verified** | "We are limiting the number of API requests from a single IP to 10,000 per hour" (stated in the Rate limits panel of the HN Search API page; I read it from the page's shipped JS bundle). Pagination max (Algolia default of 1,000 retrievable hits): **Unverified** for this index. Irrelevant at ~55 hits/day. | https://hn.algolia.com/api (page bundle) |
| 4.5 | "Skips stories already evaluated" | n/a | Design claim, no source needed. Works because stories are never re-scored. Note that a 24h window run daily at a jittered time would miss or double-count boundary stories, so dedupe by ID and use a 26-30 h window. | design inference |
| 4.6 | Official HN API gives top comments | **Verified, with ordering note** | Item field `kids`: "The ids of the item's comments, in ranked display order". So the first 10 `kids` are the top-ranked top-level comments; each needs its own `GET /v0/item/{id}.json` (10 calls/story). "There is currently no rate limit." Caveat from live test: Algolia's `GET /api/v1/items/{id}` returns the whole comment tree in **one** call, but its `children` order differed from Firebase's ranked order for the same story, so it cannot give "top by rank". Use Firebase `kids` for ranking; Algolia items as a one-request fallback. Text fields are HTML. | https://github.com/HackerNews/API, live test |
| 4.7 | (Not in PRD) lists | **Note** | `topstories` 500 max (live: 500), `beststories` (live: 200), `askstories`/`showstories` up to 200. The API is versioned, and v0 "won't always be backward compatible". | https://github.com/HackerNews/API, live test |

### 3.5 GitHub REST API

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 5.1 | Token "optional... raises rate limit" | **Partly** | Unauthenticated: **60 requests/hour per IP**. Authenticated PAT: **5,000/hour**. Per repo you need README (1) + languages (1) + dependency files (1-4) + commits (1) = about 4-7 calls; 10 repos already exhaust the unauthenticated hour. Treat the token as required. Secondary limits: 100 concurrent requests, 900 points/min for REST. | https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api |
| 5.2 | Endpoints for README, files, commits, languages | **Verified** | `GET /repos/{o}/{r}/readme`, `/contents/{path}` (full features ≤ 1 MB; 1-100 MB raw only; >100 MB unsupported), `/languages`, `/commits`. | https://docs.github.com/en/rest/repos/contents |
| 5.3 | Read-only token for private repos | **Verified** | Fine-grained PAT: **Contents (read)** for readme, contents and commits; **Metadata (read)** for languages. | https://docs.github.com/en/rest/overview/permissions-required-for-fine-grained-personal-access-tokens |
| 5.4 | "Token with issues write scope" (v1) | **Verified** | `POST /repos/{o}/{r}/issues` needs **Issues (write)** on a fine-grained token. Use a *separate* token for this so the read path stays read-only. (Recommendation.) | same |

### 3.6 Telegram

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 6.1 | Inline keyboards, callback queries | **Verified** | `InlineKeyboardMarkup`; button `callback_data` is **1-64 bytes** (so encode `👍:<hnId>` compactly, never a title). | https://core.telegram.org/bots/api |
| 6.2 | Message limit 4096 vs a 5-item digest | **Verified (fits)** | `sendMessage` text "1-4096 characters after entities parsing". Five items at about 500 chars each is about 2.5K. eve also splits replies over 4096 automatically. | https://core.telegram.org/bots/api; eve `docs/channels/telegram/reference.mdx` |
| 6.3 | Formatting | **Verified** | `parse_mode` supports MarkdownV2 and HTML. eve's default delivery sends **plain text with no `parse_mode`** ("Markdown shows as typed"), so for formatted links and bold, override delivery or send via `ctx.telegram.sendMessage` with your own body. (HTML is safer than MarkdownV2, which needs heavy escaping.) | same |
| 6.4 | Webhook vs polling on serverless | **Verified** | Webhook and `getUpdates` are mutually exclusive. Webhook ports 443/80/88/8443; optional `secret_token` header `X-Telegram-Bot-Api-Secret-Token`; undelivered updates kept ≤ 24 h. Webhook suits serverless; eve uses it. | https://core.telegram.org/bots/api |
| 6.5 | "Telegram read status" for the read-rate metric | **Contradicted (not available)** | I found no read-receipt field in the Bot API; searching the full Bot API text for "read receipt", "message_read" and "read status" gave 0 hits, and the only "read" method I found is `readBusinessMessage`, which applies to business-connected accounts, not to a plain bot. The FAQ is silent on it. Conclusion: **bots cannot observe whether a user read a digest** (absence of evidence in the primary docs, not an explicit prohibition statement). Proxies: (a) a "Mark read" or 👍 button tap; (b) link-click tracking via a redirect endpoint on your own domain; (c) the user's own reaction. | https://core.telegram.org/bots/api, https://core.telegram.org/bots/faq |
| 6.6 | (Not in PRD) flood limits | **Note** | ~1 message/sec per chat, 20/min in groups, ~30/sec broadcast. Irrelevant at one digest a day. | https://core.telegram.org/bots/faq |
| 6.7 | (Not in PRD) bot discoverability | **Risk** | eve's default private-chat behaviour answers every message. Add an `onMessage` allowlist on your numeric user ID (docs show the pattern). | eve `docs/channels/telegram/index.mdx` ("Restrict access") |

### 3.7 LinkedIn, X, WhatsApp

| # | PRD claim | Verdict | Correct value / notes | Source |
| --- | --- | --- | --- | --- |
| 7.1 | "LinkedIn forbids scraping" | **Verified** | User Agreement 8.2 prohibits scripts/robots "to scrape or copy the Services, including profiles and other data" and "bots or other unauthorized automated methods". | https://www.linkedin.com/legal/user-agreement |
| 7.2 | "No open API" | **Partly** | Self-serve ("Open") permissions: `profile` (name, headline, photo), `email`, `w_member_social` (post). Nothing exposes the About section; other products need partner approval. | https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access |
| 7.3 | "X's API is paid and restricted" | **Verified (model changed)** | Now **pay-per-usage with no subscriptions**; no free tier mentioned on the page. Post read $0.005/resource, user read $0.01, owned reads $0.001, post create $0.015; $20 promo credits after first purchase; cap 3M post reads/cycle. The page gives no effective date. Your own-posts read would cost about $0.001 each, but the PRD's non-goal (paste text once) is still the right call. | https://docs.x.com/x-api/getting-started/pricing |
| 7.4 | WhatsApp Cloud API "per-message fees, approved templates" | **Verified** | Per-message pricing since 2025-07-01; charges are per delivered business-to-user message; rate depends on category and recipient country. Business-initiated messages need approved templates; free-form only inside the 24-h customer-service window opened by a user message. From 2026-10-01, 1,000 free service messages/month per number. A daily digest is business-initiated, so it needs a utility/marketing template each day (or the user must message first to open the window). "Meta business verification" requirement: **Unverified** (not on the pricing page). | https://developers.facebook.com/docs/whatsapp/pricing |

---

## 4. Recomputed cost table

All prices from https://platform.claude.com/docs/en/about-claude/pricing (verified in 3.2). 30-day month. Per-deep-match tokens as in the PRD: 12K in, 2K out.

**Per deep match**

- Sonnet 5.5: 12,000 x $2/1M = $0.0240; 2,000 x $10/1M = $0.0200; total **$0.0440**
- Haiku 5.5: 12,000 x $0.10/1M = $0.0012; 2,000 x $0.50/1M = $0.0010; total **$0.0022**
- Opus 5.5: 12,000 x $4/1M = $0.0480; 2,000 x $20/1M = $0.0400; total **$0.0880**

**Filter call** (my assumption; the PRD gives no figures): 150 titles x ~40 tokens + ~4K profile/instructions = ~10K in; ~3K out. Haiku 5.5: 10,000 x $0.10/1M = $0.0010; 3,000 x $0.50/1M = $0.0015; **$0.0025/day = $0.075/mo**. Negligible. (With the real ~55 stories it is even less.)

**Weekly profile rebuild** (my assumption): ~10 repos, 80K in + 8K out per rebuild; 4.33 rebuilds/mo.
- Sonnet 5.5: 80,000 x $2/1M = $0.16; 8,000 x $10/1M = $0.08; $0.24/run = **$1.04/mo**
- Haiku 5.5: $0.008 + $0.004 = $0.012/run = **$0.05/mo**
- Opus 5.5: $0.32 + $0.16 = $0.48/run = **$2.08/mo**

**Scenarios**

| Setup | Deep matches/day | Deep $/day | Deep $/mo | + filter $0.075 + profile | Total $/mo | PRD says | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Sonnet, 3 items | 3 | 3 x 0.044 = 0.132 | 3.96 | + 1.04 (Sonnet profile) | **5.07** | $5-7 | in range |
| Sonnet, 5 items | 5 | 5 x 0.044 = 0.22 | 6.60 | + 1.04 | **7.72** | $5-7 | slightly above $7 at the top end (6.8 if profile on Haiku) |
| Sonnet, 10 items ("Balanced") | 10 | 0.44 | 13.20 | + 1.04 | **14.3** | ~$14 | correct |
| Sonnet, 15 items | 15 | 0.66 | 19.80 | + 1.04 | **20.9** | ~$20 | correct |
| Haiku, 10 items ("Budget") | 10 | 0.022 | 0.66 | + 0.05 (Haiku profile) | **0.79** | < $1 | correct |
| Opus, 10 items ("Premium") | 10 | 0.88 | 26.40 | + 2.08 (Opus profile) | **28.6** | ~$29 | correct (needs Opus profile rebuild; with Sonnet profile it is 27.5) |

**Check of the PRD note.** "$0.22/day for 5" = 5 x $0.044 = $0.22. Correct. "$0.66/day for 15, roughly $20/month" = 15 x $0.044 = $0.66, x30 = $19.80. Correct.

**Break-even for the $10/mo goal** (Sonnet deep match, with $1.12 filter + profile overhead): ($10 - 1.12) / (30 x 0.044) = about **6.7 deep matches/day**.

**Prompt caching effect** (Sonnet 5.5, ~3K-token cacheable profile/rubric prefix per deep match): saved per read = 3,000 x ($2 - $0.10)/1M = $0.0057; for 5 reads/day = $0.0285/day = **$0.85/mo**, minus a one-time 5-min write premium of 3,000 x ($2.50 - $2)/1M = $0.0015 per day. So caching is real but worth under $1/mo here. The article and comments (the bulk of the 12K) cannot be cached.

**Batch API alternative.** Sonnet 5.5 batch $1/$5: 5 items = 5 x ($0.012 + $0.010) = $0.11/day = **$3.30/mo**. Not usable inside a synchronous eve turn without calling Anthropic's Batch API from a tool.

**Risks that move the numbers (unverified magnitudes):**
- Sonnet 5.5 cannot disable adaptive thinking (`thinking.types.disabled.supported = false` per the models page; use effort to reduce it), and thinking tokens bill as output. If thinking is ~3K tokens per deep match, output rises from 2K to 5K and cost per match to 0.024 + 0.050 = $0.074 (+68%).
- New tokenizer gives ~30% more tokens for the same text than pre-4.7 models, so a "12K" estimate based on old heuristics could be ~15K.
- eve re-sends accumulated context on every tool step. Each article/comment fetch tool call adds a model round-trip with the full prefix.
- Tool-use system prompt overhead is only 286 tokens on 5.5 models, so it is negligible.

Conclusion: the PRD's dollar figures are arithmetically right, and the recommended $5-7 holds only if deep matches are about 3-5/day and thinking stays small. Add a 1.5-2x safety margin and set a hard daily cap on deep matches (the PRD already lists this as a mitigation; make it a requirement).

---

## 5. Internal inconsistencies in the PRD

| # | Inconsistency | Detail / fix |
| --- | --- | --- |
| I1 | Filter survivors (~15) vs budget (5) | The PRD already flags it. Added wrinkle: deep match both *drops* non-specific items and emits 3-5, so deep-matching exactly 5 cannot guarantee 3-5 output. Either deep-match ~7 (still about $10/mo break-even) or let a Haiku first pass thin ~15 to ~7 before Sonnet. |
| I2 | "~150 stories" appears in the mermaid diagram, cost paragraph and Section 2 | Real number is ~55 at 50+ points (section 3.4). Update diagram and cost text; the filter and its "keeps ~15" lose meaning at this volume. |
| I3 | Mermaid: "Daily schedule (Vercel cron) once a day, ±59 min" | Wrong product for eve (section 3.3, row 3.1). Replace with "Vercel Schedule (beta), Hobby jitter 15 min". |
| I4 | "More frequent runs (needed for urgent alerts in v1) use a free external trigger... instead of the $20/month Pro plan" | Probably unnecessary: Hobby Schedules allow every 15 min (2,880 runs/mo vs 5,000 cap). Still beta and no retries. Also, "urgent" alerting every 15 min requires the dependency-advisory data source, which the PRD does not specify (no source named, e.g. GitHub Advisory Database/Dependabot). |
| I5 | Metric "Digest read rate: Telegram read status" | Not measurable (row 6.5). Drop or replace with a tap/click proxy. |
| I6 | Metric "Useful rate: feedback buttons (v1), manual log in PoC" but buttons are v1 | Consistent, but then "Actions taken >= 1/week" has no capture mechanism in the PoC beyond self-report. State that explicitly. |
| I7 | Metric "Model cost: Anthropic usage dashboard" | The Console shows spend, but with eve routing it may also appear in AI Gateway logs if Gateway is used. Fine for the direct-key route; just name the source accurately. |
| I8 | Commands `/profile`, `/refresh`, `/run` listed as delivery features | eve docs only describe group `/ask`-style dispatch; no private-chat command registry. Needs custom `onMessage` routing (and BotFather `/setcommands` for the menu). |
| I9 | `/run` triggers the digest "now" | Sessions started by a user message are chat turns, not schedule runs. Share the digest logic as a function in `agent/lib/` called by both the schedule and the `/run` handler. |
| I10 | PoC effort 8-12 h across 2 days, including GitHub profile builder, Telegram channel, deploy, schedule | Optimistic given what the research found you must build yourself: Telegram access allowlist and formatting override, state store, command routing, Hobby-jitter-aware schedule, plus the eval conversion to `.eval.ts`. A 3-day PoC is more honest. The "30-50% buffer for eve's preview status" is stale (1.5.0) but the buffer is still fine for the platform's beta pieces. Judgement, not a sourced fact. |
| I11 | Open question "How does eve store state" while the layout lists `tools/store.ts` and a Storage box | Resolved by section 2: store via your own tool; eve does not provide it. |
| I12 | "Skips stories already evaluated" plus "last 24 hours" window | Jitter (up to 15 min) and failed-run gaps leave holes or overlaps; use a window of last-successful-run time (or 26-30 h) with ID dedupe. |
| I13 | Workflow events "about 3K" | Plausible but depends on step count (row 3.5). |

---

## 6. Suggested concrete PRD edits

1. **Overview/Built with:** change nothing material; optionally add "eve v1.x (pin the minor)".
2. **Section 2 (HN scout) and mermaid node H:** replace "~150 stories" with "~55 stories/day at 50+ points (sampled 2026-11 range 37-68); `tags=story` already includes Show HN/Ask HN". Add "window = since last successful run (+ ID dedupe)".
3. **Section 3 (Two-stage matching):** pick one of: (a) threshold 20 points (~55-91 candidates), Haiku keeps ~10; Sonnet deep-matches max 7/day (hard cap); or (b) threshold 50, drop the filter, Haiku scores ~55 titles. State the cap as a requirement, not a mitigation.
4. **Section 5 (Delivery):**
   - Replace "Telegram bot message once a day at a fixed hour (approximate on Vercel Hobby: ±59 min)" with "Vercel Schedule (beta); on Hobby the run starts within a 15-minute window after the scheduled time; failed runs are not retried".
   - Add: "Only the owner's Telegram user ID is allowed (`onMessage` allowlist)."
   - Add: "Digest is sent as HTML `parse_mode`; text limit 4096 chars; `callback_data` <= 64 bytes."
6. **Metrics table:** replace "Telegram read status, self-reported" with a measurable proxy ("days with any tap or link click"), or mark the metric self-reported only.
7. **Section 6 (Feedback):** "Inline buttons are custom: `onCallbackQuery` + `reply_markup`; eve's built-in buttons cover only tool approvals/questions."
8. **Architecture/layout block:**
   - Add `agent/lib/` (shared logic reused by the schedule and `/run`), and note `channels/telegram.ts`, `schedules/daily-digest.ts`, `subagents/<id>/agent.ts`.
   - Change `evals/stories.json` to `evals/*.eval.ts` plus `evals/evals.config.ts` (dataset as exported array).
   - Add a "State" note: eve per-session state does not persist across scheduled runs; use Upstash Redis (adapter `@upstash/agentkit-eve`) or Neon via your own tool.
9. **Data sources table:** GitHub token row to "required in practice (unauthenticated limit 60 req/hour); fine-grained read-only PAT: Contents:read + Metadata:read; separate Issues:write token in v1". HN row: "top comments = first 10 `kids` (ranked order) via Firebase item calls; no rate limit stated". Algolia row: "10,000 requests/hour/IP".
10. **Model access paragraph:** keep the direct-key decision, add the how: `import { anthropic } from "eve/models/anthropic"` with `ANTHROPIC_API_KEY` as a Vercel env var; pass explicit IDs (`claude-haiku-5-5`, `claude-sonnet-5-5`). Keep the Gateway sentences (both verified).
11. **Hosting table:** replace the "Cron jobs: once a day, ±59 min" row with "Schedules (beta): min interval 15 min, 15-min jitter, 5,000 runs/billing period". Replace the sentence "The one real limit is the daily cron..." with "urgent alerts can run every 15 min on Hobby; no external trigger needed (re-verify while Schedules is in beta)". Add "Function max duration 300 s per step; keep each deep match its own step/subagent call".
12. **Cost section:** keep the table; add the break-even line "about 6.7 Sonnet deep matches/day ~= $10/mo", the thinking-token and tokenizer caveats, and "cache saves under $1/mo here". Optionally mention Batch API ($1/$5 for Sonnet 5.5) as a later optimization.
13. **Risks table:** change "eve is in preview" to "eve is v1.x but Vercel Schedules is beta and failed schedule runs are not retried; add a watchdog or a manual `/run` fallback". Add risk "open bot answers any Telegram user (allowlist)".
14. **Open questions:** mark as resolved: storage (own tool; Upstash adapter exists), eve state (per-session only), Telegram buttons (custom via `onCallbackQuery`). Keep GitHub handle, digest hour/time zone, model choice, survivor count.
15. **Milestones:** raise PoC to ~3 days (or state the added scope above); drop "eve preview status" as the reason for the buffer.

---

## 7. Items I could not verify (listed for transparency)

- Whether Claude models are in AI Gateway's free-tier model list (dynamic page).
- Whether Marketplace-provisioned Neon/Upstash free plans match the providers' own limits.
- Algolia's maximum retrievable hits per query on the HN index.
- eve's default `maxDuration` on Hobby, and exact per-run workflow event counts for a given agent.
- Whether Vercel labels eve itself "beta" (search snippets said so; the fetched Vercel eve page did not).
- WhatsApp "Meta business verification" requirement (not on the pricing page).
- Sonnet 5.5 thinking-token volume for this task, and whether Telegram has any undocumented read signal for bots (the Bot API document has none).

## 8. Source index

- eve package (npm) and docs shipped in it: https://www.npmjs.com/package/eve (v1.5.0), https://unpkg.com/eve@1.5.0/README.md, https://github.com/vercel/eve
- Vercel eve docs page: https://vercel.com/docs/frameworks/agents/eve
- Vercel Hobby: https://vercel.com/docs/plans/hobby ; Terms: https://vercel.com/legal/terms
- Vercel Cron (legacy): https://vercel.com/docs/cron-jobs/usage-and-pricing ; Schedules: https://vercel.com/docs/schedules/limits, https://vercel.com/docs/schedules/concepts
- Vercel Functions: https://vercel.com/docs/functions/usage-and-pricing, https://vercel.com/docs/functions/limitations
- Vercel Workflows pricing: https://vercel.com/docs/workflows/pricing
- AI Gateway: https://vercel.com/docs/ai-gateway/pricing, https://vercel.com/docs/ai-gateway/authentication-and-byok/byok
- Marketplace storage: https://vercel.com/docs/marketplace-storage ; Neon: https://neon.com/pricing ; Upstash: https://upstash.com/pricing/redis ; adapter: https://www.npmjs.com/package/@upstash/agentkit-eve
- Anthropic: https://platform.claude.com/docs/en/about-claude/pricing, https://platform.claude.com/docs/en/about-claude/models/overview
- HN: https://hn.algolia.com/api, https://github.com/HackerNews/API
- GitHub: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api, https://docs.github.com/en/rest/repos/contents, https://docs.github.com/en/rest/overview/permissions-required-for-fine-grained-personal-access-tokens
- Telegram: https://core.telegram.org/bots/api, https://core.telegram.org/bots/faq
- X: https://docs.x.com/x-api/getting-started/pricing
- LinkedIn: https://www.linkedin.com/legal/user-agreement, https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access
- WhatsApp: https://developers.facebook.com/docs/whatsapp/pricing
