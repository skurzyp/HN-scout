# HN Scout — Product Requirements

Nov 26, 2026 · Status: Draft (single v1 release; decisions still being locked)

## Overview

HN Scout is a personal agent that reads Hacker News every day and sends you only the 3–5 stories that matter to your own projects, each with a concrete suggestion: an improvement, a weekend project to try, or a short lesson.

**The problem:** Hacker News publishes hundreds of stories a day. The ones relevant to what you are building get lost, and even when you find one, connecting it to your code is extra work you rarely do.

**The product:** HN Scout builds a profile from your GitHub repos and your stated interests. Each day it filters HN down to stories that match, reads them alongside the relevant repo, and messages you a short digest on Telegram. Your reactions teach it what to send next time.

**Built with:** Vercel's eve agent framework (TypeScript, v1.x, version pinned), a swappable LLM provider layer (Claude models via the Anthropic API by default), and free APIs (Hacker News, Algolia, GitHub, Telegram).

## Goals and non-goals

HN Scout ships as one release, **v1**, delivered as soon as possible. It has to show that a daily digest built from your real GitHub repos is useful enough to read most days, and that it gets better as you react to it.

**Goals (v1)**

- Deliver one Telegram digest per day with 3–5 items.
- Ground every item in a specific repo, file or dependency of yours.
- Cover three output types: improvement, playground project, TLDR lesson.
- Run unattended on free hosting for under $10 a month in model costs.
- Learn from 👍 / 👎 feedback so picks improve week over week.
- Send urgent alerts for security issues or breaking changes in dependencies you use.
- Draft GitHub issues from an improvement, created only after your approval.
- Keep the LLM provider interchangeable: the pipeline talks to a provider interface, and config selects which provider and model each model slot uses. v1 ships three strategies: direct Anthropic (default), Vercel AI Gateway, and one generic OpenAI-compatible strategy (covers Nebius AI Studio, OpenRouter and OpenAI).

**Non-goals**

- Multi-user product, sign-up flow or billing. This is a single-user tool.
- Sources beyond Hacker News (Reddit, newsletters, arXiv).
- Channels other than Telegram (e.g. WhatsApp).
- Scraping LinkedIn or X. Their content enters as text you paste once.
- Real-time monitoring. Daily is the default cadence.
- Writing or changing code in your repos automatically.

## Target user and user stories

The user is a single developer (you) with several active side projects on GitHub, who reads HN irregularly and wants its signal without the time cost.

All stories ship in v1.

| # | As the user, I want to… | So that… |
| --- | --- | --- |
| 1 | connect my GitHub handle and list my interests once | the bot knows my stack and goals without manual upkeep |
| 2 | get one short digest on Telegram each morning | I read HN's best bits for me in under 3 minutes |
| 3 | see why each item was picked and which repo it relates to | I trust the pick and can act on it |
| 4 | get a concrete improvement tied to a file or dependency | I can fix or upgrade something the same day |
| 5 | get a small project idea using a new technology | I learn by building, not just reading |
| 6 | read a 5-line explanation of a concept with the source link | I understand it quickly and can go deeper |
| 7 | choose which LLM provider and model each part of the pipeline uses, by config | I can trade cost, quality and hosting without code changes |
| 8 | react with 👍 / 👎 / more like this | future digests fit me better |
| 9 | be alerted right away about a vulnerability in a dependency I use | I patch before it bites |
| 10 | approve turning an improvement into a GitHub issue | good ideas land in my backlog with one tap |
| 11 | view and edit the profile the bot inferred | wrong guesses about me get fixed |

## Functional requirements

Seven components make up v1. Urgent alerts, profile viewing and editing, and GitHub issue drafting are in scope; their detailed designs are still open (see Open questions).

### 1. Profile builder

- **Input:** GitHub handle, an interests form (topics to follow, topics to skip, things to learn), and pasted LinkedIn "About" and X bio text.
- Reads each repo through the GitHub REST API: README, languages, dependency files (`package.json`, `requirements.txt`, `go.mod`, etc.), last 30 commit messages.
- Uses a fine-grained read-only token (Contents: read, Metadata: read). The token is required in practice: without one GitHub allows 60 requests an hour, and about 10 repos use that up. The same token also gives access to private repos if you choose to include them.
- Produces a structured profile: per project a summary, stack, key dependencies with versions, and current focus inferred from recent commits.
- Refreshes weekly, or on demand via a Telegram command.
- The profile is stored as JSON and readable by you.

### 2. HN scout

- Runs once a day. Fetches stories posted since the last successful run (at least 24 h, at most ~30 h) via the Algolia HN search API (`search_by_date`, `tags=story`, `numericFilters` on `created_at_i` and `points`).
- `tags=story` already includes Show HN and Ask HN, so one query covers top stories, Show HN and Ask HN.
- Points threshold defaults to 50 (configurable). That yields about 55 stories a day (a 7-day sample in Nov 2026 ranged from 37 to 68).
- Skips stories already evaluated in earlier runs (dedupe by HN id), so overlapping windows are harmless.
- Top comments come from the official HN API: the first 10 ids in a story's `kids` list, which are in ranked display order, fetched one request each. Algolia's items endpoint returns the whole tree in one request, but not in ranked order. It is the fallback.

### 3. Two-stage matching

1. **Cheap filter:** the filter model scores every story title + URL against the profile in one batched call and keeps the top N, where N is the daily deep-match cap. This is a plain model call inside a tool, not a full agent turn.
2. **Deep match:** the deep-match model reads the full article and top 10 HN comments for each survivor, together with the most relevant repo's profile entry, and decides whether there is a real, specific link.
    - **Hard daily cap** on deep matches (default 5, configurable). This is a requirement, not a tuning knob: it bounds spend whichever model is selected. On the default Haiku 5.5 a deep match costs a fraction of a cent, but after an upgrade to Sonnet 5.5 the $10 goal breaks at about 6.7 deep matches a day.
    - Each deep match runs as its own step (a deep-matcher subagent call), so no single step approaches Vercel Hobby's 300 s function limit.
    - Items without a specific link are dropped.
    - Survivors are ranked; the top 3–5 go into the digest. Because items get dropped, a cap of 5 can yield fewer than 3 items on some days.

### 4. Output types

Each item in the digest is exactly one of these, chosen by the deep-match step:

| Type | Contains | Hard rule |
| --- | --- | --- |
| Improvement | what to change, in which repo and file or dependency, and why | must name a repo + file or dependency |
| Playground project | a weekend-sized idea using the new technology, tied to your interests | must say what you would learn |
| TLDR lesson | the concept in at most 5 lines | must link the article and the HN thread |
| Urgent alert | vulnerability or breaking change, affected repo, suggested fix | only for a dependency you actually use; sent immediately |

### 5. Delivery

- An eve schedule (`agent/schedules/daily-digest.ts`) sends the digest once a day at a fixed hour in your IANA time zone. On Vercel it runs as a Vercel Schedule (beta). On Hobby the run starts within a 15-minute window after the scheduled time. Failed runs are not retried; `/run` is the manual fallback.
- Format: a header line, then per item its type, title, a 2–4 line body, "why you" line, article link and HN link.
- Sent with `parse_mode: HTML`. eve's channel sends plain text by default, so the digest uses its own `sendMessage` body. Telegram's limit is 4096 characters; a 5-item digest is about 2.5K.
- Hard cap of 5 items. A day with no good match sends a one-line "nothing today" note.
- Commands: `/profile` (show profile), `/refresh` (rebuild profile), `/run` (run the digest now). eve has no command registry for private chats, so the channel's `onMessage` handler routes them. They are also registered with BotFather `/setcommands` for the menu. `/run` calls the same digest function (`agent/lib/digest.ts`) as the schedule.
- **Access:** the bot answers only your Telegram user id (allowlist in `onMessage`) and ignores everyone else. eve's default answers any private message, which would let anyone who finds the bot spend your model budget.

### 6. Feedback

- Inline buttons per item: 👍, 👎, "more like this", and for improvements "create issue".
- The buttons are custom: sent with `reply_markup` and handled in the channel's `onCallbackQuery` hook. eve's built-in buttons cover only tool approvals and questions. `callback_data` is limited to 64 bytes, so encode it compactly (e.g. `up:<hnId>`).
- Reactions are stored and fed into the matching prompt as examples of what you like and dislike.
- "Create issue" drafts a GitHub issue and creates it only after you tap approve.

### 7. LLM provider layer

The pipeline never calls a model vendor directly. Every model call goes through an `LlmProvider` strategy, and config decides which provider and model each model slot uses.

- **Strategies:**

  | Strategy | Notes |
  | --- | --- |
  | Direct Anthropic API | default; eve's `eve/models/anthropic` helper, `ANTHROPIC_API_KEY` |
  | Vercel AI Gateway | eve's native `"<provider>/<model>"` model strings; the free tier's models are not Claude, so Claude on Gateway needs purchased credits (as does BYOK) |
  | OpenAI-compatible | one generic strategy configured by base URL + API key, one endpoint per deployment; covers Nebius AI Studio (now Nebius Token Factory), OpenRouter and the direct OpenAI API, each with its own model catalog |

  There is no dedicated OpenAI or OpenRouter strategy: the generic one loses only eve-managed prompt caching, which saves under $1 a month here.

- **Model slots:** four places make model calls, and each gets its own provider and model, so slots can mix providers.

  | Slot | Used for |
  | --- | --- |
  | `filter` | Cheap filter |
  | `deepMatch` | Deep match; also the judge model for `eve eval` |
  | `profile` | Profile builder |
  | `agent` | root agent: Telegram conversation, `/profile` edits, issue drafts, Urgent alert wording |

  eve's compaction model stays at eve's default.

- **Config:** selection is setup config (env vars), not a runtime setting, so switching a provider or model takes a redeploy, which is also when the eval set should run. `LLM_PROVIDER` sets every slot; per-slot variables override it.

  ```
  LLM_PROVIDER=anthropic          # anthropic | gateway | openai-compatible (default: anthropic)
  LLM_<SLOT>_PROVIDER=...         # optional override for one slot
  LLM_<SLOT>_MODEL=...            # optional on anthropic/gateway; required on openai-compatible
  LLM_<SLOT>_PRICE=<in>/<out>     # optional, $ per million tokens, for models outside the built-in table
  LLM_<SLOT>_CONTEXT_WINDOW=...   # required for DEEP_MATCH and AGENT on openai-compatible
  #   <SLOT> = FILTER | DEEP_MATCH | PROFILE | AGENT

  ANTHROPIC_API_KEY
  AI_GATEWAY_API_KEY              # only off Vercel; on Vercel, Gateway authenticates with OIDC
  OPENAI_COMPATIBLE_BASE_URL
  OPENAI_COMPATIBLE_API_KEY
  ```

  Model ids use the provider's own format (e.g. `claude-haiku-5-5` on the Anthropic API, `anthropic/claude-haiku-5.5` on AI Gateway). Provider and model are separate variables because some ids contain colons (e.g. OpenRouter's `:free` suffix). Only the selected providers' secrets are required.

- **Defaults:** every slot defaults to Haiku 5.5 to keep cost near zero: `claude-haiku-5-5` on the Anthropic API, `anthropic/claude-haiku-5.5` on AI Gateway. These defaults are provisional: running the eval set decides whether deep match moves to Sonnet 5.5 (see Open questions). The OpenAI-compatible strategy has no built-in defaults, because its base URL can point at any catalog: every slot it serves needs `LLM_<SLOT>_MODEL`. The setup guide lists recommended picks for Nebius, OpenRouter and OpenAI: a model, price and context window for each slot.
- **Startup validation:** the app refuses to start if a selected provider's key or base URL is missing, if an OpenAI-compatible slot has no model, or if `deepMatch` or `agent` runs on OpenAI-compatible without `LLM_<SLOT>_CONTEXT_WINDOW`. Those two slots run inside eve's agent loop, and eve fails a turn when the model is not in the Gateway catalog and its context window is unknown.
- **One interface, two uses:** each strategy provides a plain completion call (used by the cheap filter and other tool-level calls) and the model value that eve's `agent.ts` and subagent `agent.ts` files expect. eve's `model` field takes a Gateway string or any AI SDK language model, and the same value works in a plain AI SDK `generateText` call, so one model value per strategy serves both uses. The OpenAI-compatible strategy uses `@ai-sdk/openai-compatible`.
- **Capabilities in v1:** each strategy provides the model value, plain completion, structured output (the cheap filter and deep match return JSON) and reasoning effort (passed through best-effort on OpenAI-compatible). Prompt caching is whatever eve does automatically inside the agent loop; tool-level calls add no cache markers. The batch API is out of v1; its capability flag stays in the interface so it can be added later.
- **Pricing:** a built-in table holds per-million-token prices for Claude Haiku, Sonnet and Opus 5.5 under both id formats. Any other model takes `LLM_<SLOT>_PRICE`. Without a known price, startup logs a warning and the Run records the cost as unknown; the daily deep-match cap still bounds spend. Prices feed the per-run cost estimate and the daily cost cap.
- **Switching is measured:** changing a provider or model changes output quality, so the eval set runs before a new default is adopted.

## System architecture

HN Scout is one eve agent with a daily pipeline, a weekly profile builder, a swappable LLM provider layer and a small store that keeps state between runs.

```mermaid
flowchart TD
    S["Daily schedule (Vercel Schedule, beta)<br/>Hobby: starts within 15 min, no retries"] --> H["HN scout<br/>Algolia: since last run, 50+ points, ~55 stories"]
    H --> F["Cheap filter · filter model (default Haiku 5.5)<br/>one batched call on titles, keeps top N = cap"]
    F --> D["Deep match · deep-match model (default Haiku 5.5)<br/>article + top comments + repo, max 5/day, keeps 3–5"]
    D --> T["Digest to Telegram (HTML, owner only)<br/>improvement, playground project, TLDR lesson"]
    P["Profile builder (weekly)<br/>GitHub repos, READMEs, deps, commits + interests form"] -- writes profile --> DB[("Storage (Upstash Redis)<br/>profile JSON · seen story IDs · runs · feedback")]
    DB -- seen IDs, last run --> H
    DB -- profile --> F
    DB -- profile --> D
    F -.-> L["LLM provider layer<br/>Anthropic · AI Gateway · OpenAI-compatible"]
    D -.-> L
    P -.-> L
    T -- taps --> FB["Feedback buttons<br/>thumbs up/down, more like this, approve issue"]
    FB -- stores reactions --> DB
```

The daily pipeline runs top to bottom once a day. Every model call goes through the provider layer, which config points at a provider. Storage carries the profile, the stories already evaluated, run history and your feedback from one run to the next.

### eve project layout (proposed)

Exact file names follow eve's conventions at scaffold time.

```
hn-scout/
  agent/
    agent.ts              # root agent; model comes from the LLM provider layer
    instructions.md       # role and quality rules
    lib/
      digest.ts           # daily pipeline, shared by the schedule and /run
      llm/
        provider.ts       # LlmProvider interface, capabilities, pricing
        index.ts          # picks the strategy per model slot from config
        anthropic.ts      # direct Anthropic API (default)
        ai-gateway.ts     # Vercel AI Gateway
        openai-compatible.ts  # base URL + key: Nebius, OpenRouter, OpenAI
    tools/
      fetch-hn.ts         # Algolia + HN API
      fetch-article.ts    # article text
      github.ts           # repos, READMEs, deps, commits
      store.ts            # profile, seen stories, runs, feedback
      send-telegram.ts
    skills/
      matching-rubric.md  # what counts as a specific link
      output-formats.md   # improvement, project, lesson, alert
    subagents/
      profile-builder/agent.ts
      deep-matcher/agent.ts
    channels/
      telegram.ts         # allowlist, commands, feedback buttons
    schedules/
      daily-digest.ts     # once a day, IANA time zone
  evals/
    evals.config.ts
    matching.eval.ts      # ~20 labelled stories as an exported dataset
```

**State:** eve's built-in state (`defineState`) lasts one session, and every schedule run starts a new session. So seen stories, runs, feedback and the profile live in an external store, accessed through `tools/store.ts`. The default is Upstash Redis: its free tier (500K commands a month, 250 MB) fits easily, and Upstash publishes an eve adapter (`@upstash/agentkit-eve`). Neon Postgres is the alternative if SQL is wanted.

**Business logic** lives in plain TypeScript under `agent/lib/`, so it survives eve upgrades and can be tested outside the agent loop.

### Data model

| Entity | Key fields | Written by |
| --- | --- | --- |
| Profile | GitHub handle, interests, skip topics, projects (repo, summary, stack, dependencies, current focus), updated at | profile builder |
| Seen story | HN id, title, URL, evaluated at, verdict (sent / skipped), output type | daily run |
| Digest | date, item HN ids, sent at | daily run |
| Run | started at, finished at, status, stories fetched, deep matches used, provider + model per slot, estimated cost | daily run |
| Feedback | HN id, reaction, created at | Telegram buttons |

## Data sources and integrations

Every integration is free except the LLM providers.

| Integration | Used for | Auth | Cost |
| --- | --- | --- | --- |
| Algolia HN Search API | stories since the last run, filtered by points | none (10,000 requests / hour / IP) | free |
| Official HN API (Firebase) | story details and top comments (first 10 `kids`, ranked order) | none (no rate limit stated) | free |
| Article pages | full text for the deep match | none | free |
| GitHub REST API | repos, READMEs, dependency files, commits | fine-grained read-only token (Contents: read, Metadata: read); required in practice, unauthenticated limit is 60 requests / hour | free |
| Telegram Bot API | digest delivery, commands, inline buttons (webhook) | bot token from BotFather | free |
| Upstash Redis (Vercel Marketplace) | profile, seen stories, runs, feedback | Marketplace integration | free tier |
| Anthropic Claude API | default LLM provider: filtering, deep match, writing, profile | API key | pay per token |
| Vercel AI Gateway | alternative LLM provider | Vercel OIDC, or BYOK with purchased credits | free tier (some models) / pay per token |
| OpenAI-compatible endpoint (Nebius AI Studio, OpenRouter, OpenAI) | alternative LLM provider | base URL + API key | pay per token |
| GitHub Issues API | creating approved issues | separate fine-grained token with Issues: write, so the read path stays read-only | free |

**WhatsApp:** out of scope for v1. The WhatsApp Business Cloud API needs a Meta business account, and a daily digest is business-initiated, so it would need an approved template each day and per-message fees.

**LinkedIn and X:** not fetched. LinkedIn's User Agreement forbids scraping, and its self-serve API does not expose the About section. X's API is now pay-per-use with no free tier. You paste your LinkedIn "About" text and a few lines describing your X activity into the profile form once.

**Model access:** the default strategy gives eve the Anthropic API key directly (`import { anthropic } from "eve/models/anthropic"`, `ANTHROPIC_API_KEY` as a Vercel env var, explicit model ids such as `claude-haiku-5-5` and `claude-sonnet-5-5`). Vercel AI Gateway is a selectable strategy, not the default: its free tier offers only some models, and BYOK requires purchased Gateway credits (requests are rejected with a 402 without a positive balance).

## Quality bar and success metrics

v1 succeeds if, after 2 weeks of daily use, at least half of the items are rated useful and you act on at least one suggestion a week. This is a success measure, not a gate: nothing waits on it.

**Quality rules every item must pass before it is sent**

- Names a specific repo, and for improvements a specific file or dependency.
- Says something the article actually supports; no invented facts or versions.
- Is not generic advice ("add tests", "consider caching") that would apply to any project.
- Has not been sent before, even if the same topic trends again.

**Metrics**

| Metric | Target after 2 weeks | Measured by |
| --- | --- | --- |
| Useful rate | ≥ 50% of items 👍 | 👍 / 👎 feedback buttons |
| Actions taken | ≥ 1 a week | issues created through the "create issue" button (a lower bound: fixes and projects done outside the bot are not counted) |
| Digest read rate | ≥ 5 of 7 days | days with any button tap (Telegram does not give bots read receipts) |
| Run reliability | ≥ 95% of days delivered | Run records in storage |
| Model cost | ≤ $10 a month | per-run cost estimate from token counts and provider prices, checked against the provider's usage dashboard |

**Evaluation:** keep a small eval set of ~20 real HN stories paired with your profile and the expected verdict (send / skip, which type), written as a dataset in `evals/matching.eval.ts`. Run it with `eve eval` after every prompt change and before switching LLM provider or model, so tuning is measured rather than guessed. eve's LLM-judged assertions call a judge model (the `deepMatch` slot's provider and model), which adds a small cost per run.

## Hosting and cost

Hosting is free on Vercel Hobby. Model costs depend on the selected provider and models; with the default setup (Haiku 5.5 in every slot) they are under $1 a month, and upgrading deep match to Sonnet 5.5 brings them to about $8.

**Hosting:** develop locally with `eve dev`, then deploy to the Vercel Hobby plan (free, personal non-commercial use). The bot's usage is far below Hobby's allowances:

| Resource | Hobby allowance | Expected use |
| --- | --- | --- |
| Function invocations | 1M / month | a few thousand |
| Fluid active CPU | 4 h / month | minutes (model calls are I/O wait, not CPU) |
| Workflow events | 50K / month | about 3K–9K, depending on steps per run |
| Function duration | 300 s per step | each deep match is its own step |
| Schedules (beta) | every 15 min at most, starts within a 15-min window, 5,000 runs / billing period | ~2,900 runs / month (daily digest + 15-min alerts) |

Going over a Hobby allowance can pause the deployment, so the daily deep-match cap also protects hosting. Urgent alerts can run every 15 minutes on Hobby, with no external trigger and no Pro plan. Schedules is in beta, so re-check these limits before building. `eve dev` never fires schedules on its own; trigger them locally with `POST /eve/v1/dev/schedules/<name>`.

**Model costs.** These reference figures are for Claude via the direct Anthropic API. Assumptions: about 55 stories a day filtered, ~12K tokens in and ~2K out per deep match, and a weekly profile rebuild (~$1 a month on Sonnet 5.5, a few cents on Haiku 5.5). The default row runs every slot on Haiku 5.5; the upgrade rows assume `profile` and `agent` on Sonnet 5.5. Other providers are priced from the built-in table or `LLM_<SLOT>_PRICE`.

| Setup | Filter model | Deep-match model | Estimated cost / month |
| --- | --- | --- | --- |
| Default | Haiku 5.5 | Haiku 5.5, max 5 a day | under $1 |
| Budget, more matches | Haiku 5.5 | Haiku 5.5, 10 a day | under $1 |
| Sonnet deep match | Haiku 5.5 | Sonnet 5.5, max 5 a day | about $8 |
| Balanced | Haiku 5.5 | Sonnet 5.5, 10 a day | about $14 |
| Premium | Haiku 5.5 | Opus 5.5, 10 a day | about $29 |

Prices per million tokens (input / output): Haiku 5.5 $0.10 / $0.50 (prompts up to 100K tokens), Sonnet 5.5 $2 / $10, Opus 5.5 $4 / $20. One Haiku 5.5 deep match costs about $0.002, one Sonnet 5.5 deep match about $0.044. The $10 goal holds up to about 6.7 Sonnet deep matches a day.

What moves these numbers:

- **Thinking tokens:** Sonnet 5.5's adaptive thinking cannot be turned off (Haiku 5.5's can), and thinking is billed as output. At ~3K thinking tokens per deep match, cost per match rises about 70%. Use a low effort setting, and log real token counts in the Run record.
- **Tokenizer:** Claude 5.x models produce about 30% more tokens for the same text than older models, so token estimates from older rules of thumb run low.
- **Prompt caching:** only the profile and rubric prefix (~3K tokens) is cacheable, which saves under $1 a month here. v1 relies on eve's automatic caching inside the agent loop and adds no manual cache markers.
- **Batch API:** 50% off (Sonnet 5.5 $1 / $5) for a non-urgent daily digest. It needs direct calls outside eve's agent loop, and only some strategies support it. Out of v1; the capability flag stays in the provider interface.

Sources: [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [Vercel Hobby](https://vercel.com/docs/plans/hobby), [Vercel Schedules limits](https://vercel.com/docs/schedules/limits), [Workflows pricing](https://vercel.com/docs/workflows/pricing), [AI Gateway pricing](https://vercel.com/docs/ai-gateway/pricing).

## Milestones and roadmap

v1 is one release, built straight through and delivered as soon as possible: about 34–50 h of focused work, with no usage gate partway.

| Release | Effort | Scope |
| --- | --- | --- |
| v1 | ~34–50 h | Core digest: local run with `eve dev`, LLM provider interface + direct Anthropic strategy, HN scout + 2-stage matching, digest arrives in Telegram (owner allowlist, HTML). Profile and state: GitHub profile builder, profile view and edit, Upstash store, `/profile` `/refresh` `/run` commands. Learning and actions: feedback buttons + learning, GitHub issues after approval, urgent dependency alerts on a 15-min schedule. Providers: Vercel AI Gateway and OpenAI-compatible strategies. Quality and launch: eval set, prompt tuning against it, deploy to Vercel Hobby, daily schedule live. |
| Out of scope | — | WhatsApp channel; sources beyond HN (Reddit, newsletters, arXiv). |

The scope is listed in build order, so the core digest can run end to end before the rest is added.

Estimates assume Claude Code-driven development with a 30–50% buffer for the beta platform pieces (Vercel Schedules) and eve upgrades. Most of the time goes into tuning prompts against real digests, not writing code.

## Risks and open questions

The biggest risk is generic, low-value suggestions; the quality rules and the eval set exist to catch it early.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Suggestions are generic or wrong | you stop reading the digest | hard rule: name a repo + file or dependency; eval set; drop items without a specific link |
| eve changes between versions; Vercel Schedules is beta | rework, broken deploys | pin the eve version; keep business logic in plain TypeScript under `agent/lib/` |
| A scheduled run fails and is not retried | missed digest | window since last successful run + dedupe; `/run` fallback; Run records show gaps |
| Article pages block fetching or are paywalled | thin deep matches | fall back to title + HN comments; mark the item as "based on discussion" |
| Schedule starts up to 15 min late on Hobby | digest arrives slightly late | acceptable for a daily digest |
| Model costs creep up (thinking tokens, more matches) | over budget | hard daily deep-match cap; low effort setting; per-run cost estimate; usage alerts |
| Switching LLM provider or model lowers quality | worse picks | run the eval set before changing the default; per-slot selection lets you switch one model slot at a time |
| Anyone who finds the bot can talk to it | model budget spent by strangers | owner-only allowlist in the Telegram channel |
| Profile goes stale | irrelevant picks | weekly rebuild; `/refresh` command |

**Open questions**

Listed roughly in build order.

- [ ] Which GitHub handle, and which repos count (private, forks, archived, an activity cut-off)?
- [ ] Digest hour and IANA time zone?
- [ ] Matching funnel: which points threshold, how many cheap-filter survivors, and what daily deep-match cap reliably fill a 3–5 item digest within budget? Options include cap 5 (fits the budget, some days under 3 items), cap 7 (fills the digest, ~$10+), or a Haiku first pass over ~15 with Sonnet only for the final ~5.
- [ ] Deep-match model: v1 defaults every slot to Haiku 5.5; does deep match need Sonnet 5.5? Also its effort setting, the daily cost cap, and what happens when the cap is hit. Decide by running the eval set on both models.
- [ ] Run reliability: how v1 reaches ≥ 95% delivered days when failed schedule runs are not retried (a watchdog on the 15-min schedule?), how a run is made idempotent, and what `/run` does when today's digest was already sent.
- [ ] Profile input and editing: how interests, skip topics and pasted LinkedIn/X text get in, how you view and correct the inferred profile, and how manual edits survive the weekly rebuild.
- [ ] Feedback learning: what 👍, 👎 and "more like this" each mean, how reactions shape later picks, how many are used, whether old feedback decays, and how to tell learning is working.
- [ ] Urgent alerts: what triggers one, at what cadence and severity threshold, how alerts dedupe against each other and the digest, and what the message contains.
- [ ] GitHub issue drafting: what goes into the draft, how it is approved or edited in Telegram, and which repo it lands in.
- [ ] Eval set: can real 👍 / 👎 reactions seed or replace the hand-labelled ~20-story set, and which assertions are LLM-judged?
- [ ] Setup guide: the full env var list, and recommended picks (model, price, context window per slot) for Nebius, OpenRouter and OpenAI on the OpenAI-compatible strategy.

**Resolved**

- [x] Which storage? Upstash Redis: eve has no built-in cross-run store, Upstash has an eve adapter, and the free tier fits. Neon if SQL is needed later.
- [x] How does eve store state between runs? It doesn't: `defineState` lasts one session and each schedule run is a new session. Cross-run state goes in our own store.
- [x] Does eve's Telegram channel support inline buttons? Only for tool approvals and questions; feedback buttons are custom code via `reply_markup` + `onCallbackQuery`, inside the channel file (no separate webhook).
- [x] Which LLM provider strategies ship? Direct Anthropic (default), Vercel AI Gateway, and one generic OpenAI-compatible strategy covering Nebius AI Studio, OpenRouter and OpenAI.
- [x] Provider config and defaults? Four model slots (`filter`, `deepMatch`, `profile`, `agent`) set by env vars: `LLM_PROVIDER` plus per-slot `LLM_<SLOT>_PROVIDER` / `_MODEL` / `_PRICE` / `_CONTEXT_WINDOW`. Every slot defaults to Haiku 5.5 on Anthropic and Gateway (provisional); OpenAI-compatible needs an explicit model per slot. See section 7.
- [x] Which advisory source feeds urgent alerts? OSV.dev as primary (batched queries, no auth, ~40 ecosystems), the GitHub Advisory Database as fallback. Advisory feeds do not cover breaking changes; those need semver-major detection from package registry metadata.
