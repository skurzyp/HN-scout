# HN Scout — Product Requirements

Dec 10, 2026 · Status: Ready (single v1 release; every v1 decision locked, see #3)

## Overview

HN Scout is a personal agent that reads Hacker News every day and sends you only the 3–5 stories that matter to your own projects and interests, each with a concrete suggestion: an improvement, a weekend project to try, a short lesson, or a pointer to a story worth reading.

**The problem:** Hacker News publishes hundreds of stories a day. The ones relevant to what you are building get lost, and even when you find one, connecting it to your code is extra work you rarely do.

**The product:** HN Scout builds a profile from your GitHub repos and your stated interests. Each day it filters HN down to stories that match, reads them alongside the relevant repo, and messages you a short digest on Telegram. Your reactions teach it what to send next time.

**Built with:** Vercel's eve agent framework (TypeScript, v1.x, version pinned), a swappable LLM provider layer (OpenAI's `gpt-6-luna` via the OpenAI API by default), and free APIs (Hacker News, Algolia, GitHub, Telegram).

## Goals and non-goals

HN Scout ships as one release, **v1**, delivered as soon as possible. It has to show that a daily digest built from your real GitHub repos is useful enough to read most days, and that it gets better as you react to it.

**Goals (v1)**

- Deliver one Telegram digest per day with up to 5 items, 3 or more on most days.
- Ground every item in a specific repo, file or dependency of yours, or in an interest you listed.
- Cover four output types: improvement, playground project, TLDR lesson, worth reading.
- Run unattended on free hosting for under $10 a month in model costs.
- Learn from 👍 / 👎 feedback so picks improve week over week.
- Send urgent alerts for security advisories (vulnerabilities and malicious packages) in dependencies you use.
- Draft GitHub issues from an improvement, created only after your approval.
- Keep the LLM provider interchangeable: the pipeline talks to a provider interface, and config selects which provider and model each model slot uses. v1 ships three strategies: direct OpenAI (default), Vercel AI Gateway, and one generic OpenAI-compatible strategy (covers Nebius Token Factory and OpenRouter).

**Non-goals**

- Multi-user product, sign-up flow or billing. This is a single-user tool.
- Sources beyond Hacker News (Reddit, newsletters, arXiv).
- Channels other than Telegram (e.g. WhatsApp).
- Scraping LinkedIn or X. Their content enters as text you paste once.
- Real-time monitoring of HN. The Digest is daily; only Urgent alerts are checked every 15 minutes.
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
| 12 | change my digest time, time zone, repo selection and alert threshold from Telegram | I adjust the bot without a redeploy |

## Functional requirements

Eight components make up v1. Turning an Improvement into a GitHub issue is part of Feedback (section 6, Issue proposal).

### 1. Profile builder

- **Input:** the GitHub handle (setup config), the selected repos (Runtime settings, see section 5), and the Stated part the Owner writes in Telegram (below).
- Reads each repo through the GitHub REST API: README, languages, dependency files (manifests such as `package.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, and their lockfiles; see section 8), last 30 commit messages.
- Uses a fine-grained read-only token limited to public repositories (Contents: read, Metadata: read). The token (`GITHUB_READ_TOKEN`) is required, and the setup check fails a deploy without it: without one GitHub allows 60 requests an hour, and about 10 repos use that up. Private repos are out of v1 (#5), so the token never needs private access.
- Produces a structured profile: per project a summary, stack, key dependencies with versions, and current focus inferred from recent commits (the **Inferred part**), plus your Stated part as you wrote it. Matching uses both: in the matching-funnel prototype (#6), only 2 of 22 Stories the Owner wanted touched a repo, and most were general AI and tech news that a repos-only profile scores at zero.
- Refreshes weekly, on demand via `/refresh`, and straight after an applied change to a repo selection setting (`repos`, `activeWithinMonths`, `includeForks`, `exclude`), so the Profile and Watched dependencies follow the new selection at once.
- **The weekly rebuild** is due once the last successful build is at least 7 days old, counted from that build's stored instant so a time zone change cannot skip it. The tick starts it at the first tick at or after 03:00 in your time zone, so it lands before the morning Digest. `/refresh` and a repo selection change also restart the 7 days. Retries follow the Run's rules (section 5): attempts count at start, up to 3 a day, then one line ("Weekly Profile rebuild failed 3 times: <error>. /refresh to try again."). Until a build succeeds, the current Profile and Watched dependencies stay in use. It has its own lock, separate from the Run lock; a Run reads the Profile once when it starts, so a rebuild that finishes mid-Run does not change that Run.
- Runs as plain code, not a subagent: a second workflow (`agent/lib/profile-build.ts`, one step per repo plus a merge step) started with `start()`, the same pattern as the daily Run (section 3). It is started by `/start`, `/refresh`, the Apply of a repo selection change, and the weekly tick. Work started inline from a Telegram handler runs after the webhook has already answered, so a long rebuild there would be neither durable nor retried.
- Reads the repo tree once (recursive) and filters it in code, capping manifests per repo. A large monorepo's tree can be 17 MB with hundreds of `package.json` copies under `examples/`. Lockfiles over 1 MB are fetched with the raw media type, because the Contents API returns them empty.
- The profile is stored as JSON and readable by you.

**Profile shape.** Three layers, each with one owner:

| Layer | Contents | Owned by | Changed by |
| --- | --- | --- | --- |
| Stated part | Interests (subjects to follow), Skip topics, Things to learn: free text in your words, max 1,500 characters each | you | Proposed changes only |
| Inferred part | per project: summary, stack, dependencies, current focus | Profile builder | every rebuild, replaced in full |
| Corrections | your replacement for one inferred field (summary, stack or current focus) of one project | you | Proposed changes only |

- **Corrections win.** Matching sees a project's Corrections in place of the inferred values. The rebuild never reads or touches them ([ADR 0003](docs/adr/0003-corrections-are-a-separate-layer-over-the-inferred-profile.md)). Dependencies cannot be corrected: they come from manifests and drive Urgent alerts, so a repo that should not count goes in `exclude` instead.
- **Stale Corrections.** Each Correction keeps the inferred value it replaced. If a rebuild infers a different value, you get one Proposed change ("cli-tool focus: your correction 'X', newly inferred 'Y'") with Keep mine / Use inferred. If the inferred value is unchanged, nothing is sent.
- **Repos that leave.** Corrections of a repo that leaves the selection go dormant (kept, hidden) and come back if it returns. A deleted repo's Corrections are removed at the next rebuild.
- **No hand-added projects.** Projects come only from selected GitHub repos. Work elsewhere (private repos are out of v1) goes into Interests.
- **Skip topics** rule out interest-level sends: the Cheap filter scores skipped subjects down, and the Deep match makes no Worth reading or Playground project Item about them. A specific project link (an Improvement naming the repo and dependency) still gets through.
- **Size.** The Stated part goes into every Cheap filter call and Deep match. The 1,500-character cap per field keeps it to about 1,200 tokens at most. A change that would go over comes back from the agent condensed, shown in full, never cut off silently.
- **LinkedIn and X text** is pasted into the chat, never fetched. The agent reads it once and replies with a Proposed change adding to Interests and Things to learn. The raw text is not stored. Pasting again later makes another Proposed change.
- **Feedback never edits the Profile** ([ADR 0004](docs/adr/0004-learning-through-feedback-examples-only.md)).

**Viewing and editing.** Everything happens in the Telegram chat (section 5):

- `/profile` sends one message: the three Stated fields in full, then one line per project (`name · stack · current focus`, ✏️ on corrected fields) and an inline button per project that opens its detail (summary, stack, top dependencies, focus, which fields are corrected). Messages over 4,096 characters are split.
- To change anything, you write to the bot in plain words ("stop sending me crypto stuff", "my-app is a hobby game, not a fintech tool"). The `agent` Model slot turns that into a Proposed change. Its tools can only propose; only the Apply button writes.
- **Change log.** Every applied Proposed change is logged (kind, before, after, applied at; newest 50). There is no `/undo`: "undo that" or "put my interests back" makes the agent build the reverse Proposed change from the log.

### 2. HN scout

- Runs at the start of each Run (normally once a day). Fetches Stories via the Algolia HN search API (`search_by_date`, `tags=story`, `numericFilters` on `created_at_i` and `points`) from a window that **ends 4 hours before the Run** and starts where the last successful Run's window ended (about 24 h; longer after a missed day). The first Run takes the 24 h before that end.
- **Why the 4-hour lag:** each Story is checked against the points threshold once. Algolia's points are live, but young Stories have not reached 20 yet. Among Stories that end at 20+ points, about 20% of those 0–2 h old and 60% of those 2–4 h old were already there at query time, against about 96% at 4–8 h. A window ending at Run time loses about 10–12 qualifying Stories a day.
- `tags=story` already includes Show HN and Ask HN, so one query covers top stories, Show HN and Ask HN.
- Points threshold defaults to 20 (`HN_POINTS_THRESHOLD`). That yields about 80 stories a day (55–100 in a 7-day sample, Nov 20–26, 2026). Raising it to 30 or 50 only dropped Stories the Owner wanted, and the cheap filter costs about $0.001 a day at this volume.
- Skips stories already evaluated in earlier runs (dedupe by HN id), so overlapping windows are harmless.
- **Seen only after the send.** A Run's Stories are recorded as seen only once its Digest has been sent, or the Run ended with nothing to send. If the Run fails, they stay unseen and the retry (section 5) evaluates them again. In the whole-system prototype, marking them before the send made the retry find 0 fresh Stories and send "Nothing matched today", which silently lost the day.
- Top comments come from the official HN API: the first 10 live ids in a story's `kids` list (dead and deleted ids are skipped; about 1 in 6 is one), which are in ranked display order, fetched one request each. Algolia's items endpoint returns the whole tree in one request, but not in ranked order. It is the fallback.

### 3. Two-stage matching

1. **Cheap filter:** the filter model scores every story title + URL against the profile (projects and interests) in one batched call and keeps the top N, where N is the deep-match cap. This is a plain model call in the daily-run workflow, not an agent turn.
2. **Deep match:** the deep-match model reads the full article and top 10 HN comments for each survivor, together with the profile, and decides whether there is a real, specific link to a project or a listed interest.
    - **Hard cap per Run** on deep matches (default 15, `DEEP_MATCH_CAP`). This is a requirement, not a tuning knob: it bounds spend whichever model is selected. It counts per Run, not per day, so a `/run` after the day's Digest (section 5) still has deep matches to use. An evening `/run` covers about 11 h of Stories and can fill its cap. Spend stays bounded because each Story is evaluated only once across Runs. On the default `gpt-6-luna` at low reasoning effort a deep match costs about $0.0005 (about 4K tokens in, 200 out), but a larger model (or a long article with high reasoning effort) multiplies that. The Cost cap (section 7) is the backstop for what the count cap cannot catch.
    - **Each deep match is its own durable step:** a `"use step"` call inside the daily-run workflow, a standalone `"use workflow"` function in `agent/lib/daily-run.ts` started with `start()` (from `eve/workflow/api`) by the tick and by `/run` (section 5). No step comes near Vercel Hobby's 300 s function limit. A failed step retries without redoing the others, and no agent session starts, so there is no extra model turn. It cannot be a subagent call: eve gives plain code (schedule and channel handlers) no way to call a subagent. eve's docs don't show this pattern. The whole-system prototype confirmed it with `eve build` and `eve dev`: the workflow must be a named export (`export default` is rejected), and an `agent/workflows/` directory is ignored.
    - Items without a specific link are dropped.
    - Stories about the same topic on the same day (e.g. three separate "PostgreSQL 19" posts) become one Item before ranking.
    - Survivors are ranked by the deep match's confidence; the top 5 go into the digest. In the #6 sample week, a cap of 15 sent 2–7 Items a day and 1 day in 7 came up short of 3.
    - **When the Cost cap is reached:** deep matches run in Cheap filter order, so the strongest candidates are matched first. If the cap is reached mid-Run, the remaining deep matches are skipped and the Digest goes out with the Items already found, ranked as usual, plus a footer line ("Daily cost cap ($0.30) reached after 9 of 15 deep matches."). If the cap was already reached before the Run started, the Digest is a one-line note saying so. Either way the Run is recorded as `capped`; there is no separate alert message.

### 4. Output types

Each item in the digest is exactly one of these, chosen by the deep-match step:

| Type | Contains | Hard rule |
| --- | --- | --- |
| Improvement | what to change, in which repo and file or dependency, and why | must name a repo + file or dependency |
| Playground project | a weekend-sized idea using the new technology, tied to your interests | must say what you would learn |
| TLDR lesson | the concept in at most 5 lines | must link the article and the HN thread |
| Worth reading | why the story matters to an interest you listed, in 2–3 lines | must name the interest it matches; used only when no project link exists |

Urgent alerts are not Digest items. They are separate messages, described in section 8.

### 5. Delivery

- **The tick.** One eve schedule, `agent/schedules/tick.ts`, runs every 15 minutes (`*/15 * * * *`). On Vercel it runs as a Vercel Schedule (beta): on Hobby it starts within a 15-minute window and a failed run is not retried. Each tick first runs the Urgent alert check (section 8). Then it decides the Digest from stored state. The Run is due when all three hold:
  - the time in your time zone is at or past the digest time;
  - the last scheduled Digest went out on an earlier day, reading its stored send instant as a date in your **current** time zone;
  - today has had fewer than 3 scheduled attempts that did not send.

  **Days are judged by instants.** Send times and attempts are stored as instants (UTC), never as date strings, and read as local dates in the time zone set now. A time zone change can shorten or lengthen the gap between two Digests but never skips a day or sends two. Example: the Nov 30 Digest goes out at 07:00 in Tokyo, which is 23:00 Nov 29 in Warsaw. After a switch to Warsaw that Digest reads as Nov 29, so Nov 30's goes out at 07:00 Warsaw, 8 h later; a stored date string (`2026-11-30`) would have skipped the day.

  A due tick starts the daily-run workflow (section 3) and records the attempt at start. The **Run lock** in Upstash stops two overlapping ticks, or a tick and `/run`, from starting two Runs at once. It is set with NX to the Run id when a Run starts, by the tick or by `/run`, with a 30-minute TTL, and deleted when the Run ends (sent, capped or failed). Just before sending, the send step checks that the lock still holds its Run id and extends it. If the lock is gone or holds another id, the Run sends nothing and ends `failed` ("superseded"), so a Run stalled in step retries cannot wake up after its replacement and send a second Digest. A Run whose lock expired with no end recorded (a crash, or a kill at a function limit) is recorded by the next tick as `failed` ("no end recorded").

  A cron is fixed at build time, so this check is what lets the digest time and time zone be Runtime settings. It is also the retry: a scheduled Run that did not send is tried again on the next tick, up to 3 attempts a day. Attempts count when a Run starts, not when it fails, so a Run that crashes every time cannot restart every 30 minutes all day; superseded and crashed Runs count like failed ones. After the third attempt ends without a send, or its lock expires, the bot sends one line ("Today's Digest failed 3 times: <error>. /run to try again."), because Hobby keeps runtime logs for only an hour.
- **At-least-once send.** Telegram has no idempotency key. If `sendMessage` succeeds but the step dies before recording it, the step's retry sends the Digest again. The message id and send instant are written right after the send, in the same step, so a duplicate needs a crash in that gap. A rare duplicate is better than a lost day. Urgent alerts work the same way (section 8).
- **When the tick cannot act.** If Upstash is unreachable, the tick does nothing: no Run, no alerts and no message, since a notice could not be deduplicated and would repeat every 15 minutes. If the tick stops altogether (Schedule disabled, a broken deploy, Workflow events used up), nothing inside the app can notice: v1 has no outside monitor, a missing morning Digest is the signal, and Run records show the gap. Either way, the first tick that works sends today's Digest, late, with a window covering everything since the last Run. Missed days are not sent afterwards.
- **Plain code only** ([ADR 0005](docs/adr/0005-scheduled-work-is-plain-code-not-agent-sessions.md)). The tick, the workflows and Urgent alerts never start an eve agent session. They send through `agent/lib/telegram.ts`, which calls the Bot API (`sendMessage`, `editMessageText`) directly, never eve's `to(telegram, …).send`. Every eve session is a Vercel Workflow run, and a session on each of the 2,880 ticks a month would cost 17K–52K Workflow events against Hobby's 50K. Running out pauses the bot for about 30 days. Only the Conversation (below) uses agent sessions.
- **Changing the digest time** takes effect at the next tick. If you move it to a time that has already passed today and today's Digest hasn't gone out, the Digest goes out at the next tick. If today's Digest has already gone out, the next one comes tomorrow at the new time. **Changing the time zone** also takes effect at the next tick, judged by instants as above.
- Format: a header line, then per item its number, type, title, a 2–4 line body, "why you" line, article link and HN link. The feedback keyboard sits under the whole message (section 6).
- Sent with `parse_mode: HTML` through `lib/telegram.ts`:
  - It escapes `<`, `>` and `&` in every HN title, OSV summary and model output.
  - It splits a message over 4,096 characters only between Items or entries, never inside a tag. eve's own splitter can cut a tag, and eve's channel types lack `parse_mode`.
  - A 5-item digest is about 2.5K characters.
- Hard cap of 5 items. A day with no good match sends a one-line "nothing today" note.
- Commands: `/start` (onboarding, below; once a Profile exists it shows `/profile`), `/profile` (show profile), `/settings` (show Runtime settings), `/refresh` (rebuild profile), `/run` (run the digest now, below). eve has no command registry for private chats, so the channel's `onMessage` handler routes them. They are also registered for the menu with `setMyCommands`, by the `setup:telegram` script (Self-hosting setup). `/run` and `/refresh` start the same workflows as the tick, with `start()`.
- **`/run`.** It takes the same Run lock as the tick; if a Run is already in progress it replies "A Run is already in progress." Before today's Digest has gone out, it starts today's Run at once: the same Run the tick would start, and the manual retry after 3 failures. After today's Digest, it runs a fresh window, from where the last Run's window ended to 4 hours ago. If anything matches, it sends a second Digest; otherwise it replies "Nothing new since today's Digest at 07:02." That Run has its own deep-match cap (section 3) and counts against the day's Cost cap. The next scheduled Run's window starts where it ended. A `/run` is not a scheduled attempt: it never counts toward the tick's 3 and is never refused because of them. If it fails, the bot replies to the `/run` message with "Run failed: <error>" instead of the 3-failures line; if it crashes, the next tick sends that reply.
- **Conversation.** Any other message from you goes to the `agent` Model slot. It handles Profile and Runtime settings edits, questions about the Profile, settings and recent Digests ("why did you send the Postgres one?"), and Issue proposals for Improvement Items (section 6). It answers unrelated chat with one line saying what it is for, and never starts a Run or rebuild by itself: `/run` and `/refresh` stay explicit. When the Cost cap is reached it replies with a fixed line; commands and buttons keep working.
- **Proposed change.** The one way the bot changes anything on your behalf, reused by Issue proposals (section 6):
  - One message shows before → after for each field it touches, with ✅ Apply · ✏️ Change · ✖️ Cancel. `callback_data` carries its id.
  - ✏️ Change: you reply in text and the agent edits the same message in place. Several Proposed changes can be open at once (one Issue proposal per Item, plus settings and Profile ones), so a tap on ✏️ Change marks that proposal as the one being edited and the bot asks "What should change?" with ForceReply. Your next text message goes to the marked proposal, and a Telegram reply to any proposal message goes to that one. If the message is about something else, the agent handles it as ordinary Conversation. The mark is cleared by the edit, by Apply or Cancel, or after 30 minutes.
  - Values are validated before Apply is offered: an IANA time zone, `HH:MM`, a repo that exists among the handle's public repos, a severity from the allowed set, the 1,500-character cap.
  - Apply first checks that every "before" value is still current. If one changed meanwhile (say a rebuild ran), it shows a fresh Proposed change instead of writing over it.
  - It expires after 24 h; a newer one of the same kind replaces an open one (for Issue proposals, one of the same Item). Tapping an expired one answers "expired, ask again".
- **Runtime settings.** Stored in Upstash; each one takes its default from env until you set it. `/settings` lists each value and whether it is the default or set by you. You change them by asking the agent (a Proposed change); "reset X" removes your value so the default applies again.

  | Setting | Default (env) | Takes effect |
  | --- | --- | --- |
  | digest time | `07:00` (`DIGEST_TIME`) | next tick |
  | time zone (IANA) | none, required at setup (`TIME_ZONE`) | next tick |
  | `repos` | `all` (or an explicit list) (`REPOS`) | rebuild starts on Apply |
  | `activeWithinMonths` | `12` (only with `all`) (`ACTIVE_WITHIN_MONTHS`) | rebuild starts on Apply |
  | `includeForks` | `false` (`INCLUDE_FORKS`) | rebuild starts on Apply |
  | `exclude` | empty (`EXCLUDE`) | rebuild starts on Apply |
  | `alertMinSeverity` | `high` (`ALERT_MIN_SEVERITY`) | next tick |

  Model selection, effort and the Cost cap are setup config, not Runtime settings (see section 7 and Hosting and cost). Every env var is listed under Self-hosting setup.
- **Onboarding.** Telegram does not let a bot write first, so nothing happens until you send `/start`. With no Profile yet, `/start` first sends the setup summary (Self-hosting setup), then replies "building your profile from N repos…", runs the first build, sends `/profile`, then asks for Interests, Skip topics and Things to learn and offers the optional LinkedIn/X paste. Until the first build finishes, ticks skip the Digest; the Urgent alert baseline scan runs as soon as the build has produced Watched dependencies. Digests start at the next digest time after the build, even with an empty Stated part. If the first build finishes after today's digest time, today is marked done (an instant stored like a Digest's send time, so the same rule reads it), so the first Digest comes tomorrow. Without that marker, the tick's "at or past digest time, not sent today" rule would send one at the next tick, on the evening of `/start` (seen in the prototype). While Interests are empty, each Digest ends with a one-line nudge to add them.
- **Access:** the bot answers only your Telegram user id (allowlist in `onMessage`) and ignores everyone else. eve's default answers any private message, which would let anyone who finds the bot spend your model budget. An ignored message logs the sender's user id, so a wrong `TELEGRAM_OWNER_ID` can be found.

### 6. Feedback

- Inline buttons per item: 👍, 👎, "more like this", and for Improvements "Issue" (Issue proposal, below).
- **One keyboard, one row per Item.** A Telegram message carries one inline keyboard, under the whole message. So the Digest stays one message, and its keyboard has one numbered row per Item (`1 👍 · 1 👎 · 1 More · 1 Issue`, with Issue only on Improvements). Any change to a row edits the whole keyboard (`editMessageReplyMarkup`), and the other rows stay as they are.
- The buttons are custom: sent with `reply_markup` and handled in the channel's `onCallbackQuery` hook. eve's built-in buttons cover only tool approvals and questions. `callback_data` is limited to 64 bytes, so encode it compactly (e.g. `up:<hnId>`).
- **Issue proposal.** The Issue button turns an Improvement into a GitHub issue, created only after you tap Apply. It is a Proposed change of kind `issue` (section 5). It needs `GITHUB_ISSUES_TOKEN`; without it the button is left out of the keyboard. When the token is set, the Setup check calls `GET /user` with it and fails the deploy if GitHub rejects the token (401) or it belongs to an account other than the GitHub handle. If GitHub can't be reached, the check only warns. A fine-grained token's permissions can't be read in advance, so a missing Issues: write shows up on the first Apply as a 403.
  - **Start.** A tap on the Issue button, or a Conversation request that names an Improvement Item from a stored Digest ("make an issue from #2 today"). The Item must be at most 90 days old, the Article snapshot window; an older one answers "too old to draft". Free-form issues not tied to an Item are out of v1.
  - **Draft.** One plain-code model call on the `agent` slot's model, with no agent session (a session per tap would cost Workflow events, ADR 0005). It reads the stored Item, its Article snapshot (saved when the draft starts if the Item has none yet, as it would on a first Reaction) and the repo's Inferred part with Corrections. Title: imperative, ≤ 80 characters. Body: What (the suggestion), Why this repo (grounded in its summary, stack and current focus), First steps (a 2–4 item checklist), Source (article and HN links), and a "Proposed by HN Scout" footer. No labels, assignees or milestones.
  - **Shown** as a new message replying to the Digest: the repo, the title in bold, the body as escaped text in a `<blockquote>`, then ✅ Apply · ✏️ Change · ✖️ Cancel. ✏️ Change goes to the Conversation agent like any Proposed change and can rewrite the title, the body or the repo.
  - **Checked before Apply is offered:** the title is not empty and ≤ 256 characters (GitHub's limit); the body is ≤ 4,000 characters, so the message fits Telegram's 4,096 (an over-long redraft comes back condensed, never cut off); the repo is in your current selection, exists, is public, is not archived and has issues enabled. The repo defaults to the Item's.
  - **Several at once.** One open Issue proposal per Item, so proposals for different Items can be open together; a new one for the same Item replaces it.
  - **Apply** takes an NX lock on the proposal and re-checks the repo (an issue has no "before" values to compare). It creates the issue, saves its repo, number and URL on the Item's Feedback record, edits the proposal message to "Created #42 in `repo`" with a link, and turns that Item's Issue button into a URL button (`1 #42`). If GitHub refuses with a 4xx (403, 404, 410, 422), no issue was created: the proposal stays open with the reason shown, and Apply can be tapped again. If the call times out, the connection drops or GitHub answers 5xx, the issue may exist anyway, so nothing retries: the proposal closes as `unclear` and its message says "Not sure the issue was created; check <repo issues link>". Tapping Issue on that Item again drafts a new proposal. Issue on an Item that already has an issue shows that issue and never drafts a second one. After Cancel or expiry the row keeps its Issue button.
  - **Cost cap.** Drafts and ✏️ Change redrafts are refused at the cap with the fixed line; Apply on a proposal already shown still works.
  - **Out of v1:** searching for similar existing issues, `eve eval` on drafts (they are judged by eye), and tracking the issue after it is created (a closed or deleted issue keeps its `#42` button).
- **What each button means.** 👍 = a good, useful Item (the whole Item, not just its topic). 👎 = it should not have been sent; that Item's row is then replaced in place by an optional one-tap reason row: off-topic · too generic · wrong · already knew. More like this = 👍 plus "more on this subject". Each Item keeps one Reaction and the latest tap wins. An Issue tap on an Item with no Reaction records 👍 (it never overwrites one you set). No tap teaches nothing. Urgent alerts get no Reactions.
- **How Reactions shape picks.** Recent Reactions go into the prompts as Feedback examples; the Profile is never changed by feedback ([ADR 0004](docs/adr/0004-learning-through-feedback-examples-only.md)).

  | Stage | Examples | Picked by | Fed by |
  | --- | --- | --- | --- |
  | Cheap filter | up to 20: title, Reaction, 👎 reason (~400 tokens, once per Run) | every More like this first, then most recent; 👍 and 👎 balanced within 2:1 | 👍, More like this, bare 👎, off-topic, already knew |
  | Deep match | up to 6: title, Output type, repo or interest, "why you" line, Reaction, reason (~500 tokens per deep match) | most recent, at least 2 positive and 2 negative when available; one block shared by every deep match in a Run (the repo is not known before the match, and a shared prefix is cacheable) | 👍, More like this, bare 👎, too generic, wrong |

  Example counts are constants tuned against the eval set. Only Reactions from the last 90 days are used; older ones stay stored for metrics. With no recent Reactions the block is left out and nothing is seeded. The weekly Profile rebuild ignores feedback.
- **Is it working?** Monday's Digest ends with one line: last week's Useful rate and 👎 reason counts (e.g. "Last week: 4 of 6 rated Items useful · 👎: 1 off-topic, 1 too generic"). Off-topic and already knew point at the Cheap filter; too generic and wrong point at the Deep match.
- **Article snapshots.** When an Item gets a Reaction, the article text and top comments the deep match read are saved, so the eval set's rolling slice can replay it. Kept 90 days, at most the 200 newest (~10 MB).

### 7. LLM provider layer

The pipeline never calls a model vendor directly. Every model call goes through an `LlmProvider` strategy, and config decides which provider and model each model slot uses.

- **Strategies:**

  | Strategy | Notes |
  | --- | --- |
  | Direct OpenAI API | default; eve's `eve/models/openai` helper (Responses API, strict structured output, `reasoningEffort`), `OPENAI_API_KEY` |
  | Vercel AI Gateway | eve's native `"<provider>/<model>"` model strings; also the route to Claude models, which on Gateway need purchased credits (as does BYOK) |
  | OpenAI-compatible | one generic strategy configured by base URL + API key, one endpoint per deployment; covers Nebius Token Factory (formerly Nebius AI Studio) and OpenRouter, each with its own model catalog |

  There is no direct Anthropic strategy in v1: Claude stays reachable through Gateway or OpenRouter, and dropping it leaves one fewer strategy to build and test. There is no dedicated OpenRouter strategy: the generic one loses only eve-managed prompt caching, which saves under $1 a month here.

- **Model slots:** four places make model calls, and each gets its own provider and model, so slots can mix providers.

  | Slot | Used for |
  | --- | --- |
  | `filter` | Cheap filter |
  | `deepMatch` | Deep match; also the judge model for `eve eval` |
  | `profile` | Profile builder |
  | `agent` | root agent: Telegram conversation, `/profile` edits; also Issue proposal drafts (one plain-code call, no session) |

  eve's compaction model stays at eve's default.

- **Config:** selection is setup config (env vars), not a runtime setting, so switching a provider or model takes a redeploy, which is also when the eval set should run. `LLM_PROVIDER` sets every slot; per-slot variables override it.

  ```
  LLM_PROVIDER=openai             # openai | gateway | openai-compatible (default: openai)
  LLM_<SLOT>_PROVIDER=...         # optional override for one slot
  LLM_<SLOT>_MODEL=...            # optional on openai/gateway; required on openai-compatible
  LLM_<SLOT>_PRICE=<in>/<out>     # optional, $ per million tokens, for models outside the built-in table
  LLM_<SLOT>_CONTEXT_WINDOW=...   # required for DEEP_MATCH and AGENT on openai-compatible
  LLM_<SLOT>_EFFORT=...           # optional reasoning effort, passed as is (default: low)
  #   <SLOT> = FILTER | DEEP_MATCH | PROFILE | AGENT
  DAILY_COST_CAP_USD=0.30         # $ per day across all slots; 0 turns the cap off

  OPENAI_API_KEY
  AI_GATEWAY_API_KEY              # only off Vercel; on Vercel, Gateway authenticates with OIDC
  OPENAI_COMPATIBLE_BASE_URL
  OPENAI_COMPATIBLE_API_KEY
  ```

  Model ids use the provider's own format (e.g. `gpt-6-luna` on the OpenAI API, `openai/gpt-6-luna` on AI Gateway). Provider and model are separate variables because some ids contain colons (e.g. OpenRouter's `:free` suffix). Only the selected providers' secrets are required.

- **Defaults:** every slot defaults to `gpt-6-luna`, a small model that keeps cost near zero: `gpt-6-luna` on the OpenAI API, `openai/gpt-6-luna` on AI Gateway, with reasoning effort `low` (see below). The matching-funnel prototype (#6) picked it over `gpt-5.4-nano` (since marked deprecated by OpenAI), which sent too few Items to fill a digest (0 of 7 days with 3 or more) and costs twice as much. The eval set still checks it, and an Owner who wants more can set a larger model per slot (e.g. `gpt-5.4-mini` for `deepMatch`). The OpenAI-compatible strategy has no built-in defaults, because its base URL can point at any catalog: every slot it serves needs `LLM_<SLOT>_MODEL`. The setup guide lists recommended picks for Nebius and OpenRouter: a model, price and context window for each slot.
- **Reasoning effort:** `LLM_<SLOT>_EFFORT` defaults to `low` in every slot and is passed to the model as is (best-effort on OpenAI-compatible). `gpt-6-luna` accepts `none`, `low`, `medium` (its default), `high`, `xhigh` and `max`.
  - **Sent on every call.** Because the model's own default is `medium`, the effort is never left out: a call that drops it silently costs more. The `agent` slot sets it through `reasoningEffort` in `agent.ts`. Pipeline calls set it through `providerOptions`, because eve's `openai()` helper takes only a model id.
  - **Wire format per strategy:** `reasoning.effort` on the Responses API, `providerOptions.openai.reasoningEffort` forwarded as is on Gateway, `reasoning_effort` on OpenAI-compatible.
  - **No reasoning summary.** `@ai-sdk/openai` asks for a detailed reasoning summary unless told otherwise; v1 turns it off, since nothing reads it.
  - **Function calling over Chat Completions.** On a Chat Completions endpoint (the OpenAI-compatible strategy), `gpt-6-luna` supports function calling only with effort `none`. An `agent` slot routed that way needs `LLM_AGENT_EFFORT=none`.

  Only `low` was run end to end in #6 (2–7 sends a day, 6 of 7 days with 3 or more, $0.0005 per Story). After launch (#55), the eval set's frozen core compares `none`, `low` and `medium` once, and the default changes only if `none` also passes (fewer tokens) or `low` fails (then `medium`). Nothing in v1 waits on that comparison. Effort is setup config like the model, so changing it takes a redeploy.
- **Cost cap:** `DAILY_COST_CAP_USD` (default `0.30`, `0` turns it off) limits model spend across all four slots in one calendar day in your time zone, so `/run` re-runs, Telegram conversations and Profile rebuilds count as well as the daily Run. Each call's cost (token counts × price, see Pricing) is added to the day's spend record, and a model call is refused before it starts if the day's spend has already reached the cap, so the cap is overshot by at most one call. Spend is keyed by the local date, so on the day you change the time zone the cap can reset once a few hours early or late; that costs at most one extra cap's worth and is accepted. eve's hooks and `limits.sessionUsage` see only agent-loop calls, so there are two enforcement points:
  - The pipeline's own calls (Cheap filter, Deep match, Profile builder) check and add to the ledger inside the provider layer.
  - The `agent` slot does it in two hooks: `model.requested` refuses the call with `ctx.cancel()`, and `model.call.settled` adds the cost.

  Calls with an unknown price add nothing (see Pricing). `eve eval` runs happen outside the deployment and do not count. $0.30 is about 30× a normal day (~$0.01) and about 4× a day with `gpt-5.4-mini` for deep match, and it holds a month to about $9, inside the $10 goal. It is setup config, not a runtime setting: it belongs with the model and price choices made at deploy time, and a spending guardrail that can be raised from a chat is weaker. When the cap is reached:

  | What | Behaviour |
  | --- | --- |
  | Daily Run | partial Digest with a footer line, or a one-line note if the cap was reached before the Run; Run status `capped` (section 3) |
  | Telegram conversation | fixed reply, no model call: "Daily cost cap ($0.30) reached; I'll answer again after midnight." `/profile`, feedback buttons and Apply on an Issue proposal already shown keep working; drafting a new Issue proposal gets the fixed reply |
  | Profile rebuild | the current Profile stays; `/refresh` gets the fixed reply, and a rebuild cut off by the cap is discarded, not saved half-done; it does not count as a failed attempt, and the weekly rebuild tries again at the next day's 03:00 tick |
  | Urgent alerts | unaffected: they make no model calls |

  No budget is held back for the Digest: the cap resets at midnight, well before the digest time, and the one-line note covers the rare day it is used up first.
- **Setup check:** the build fails the deploy (Self-hosting setup) if a selected provider's key or base URL is missing, if an OpenAI-compatible slot has no model, or if `deepMatch` or `agent` runs on OpenAI-compatible without `LLM_<SLOT>_CONTEXT_WINDOW`. Those two slots run inside eve's agent loop, and eve fails a turn when the model is not in the Gateway catalog and its context window is unknown.
- **One interface, two uses:** each strategy provides a plain completion call (used by the Cheap filter, the Deep match steps and the Profile builder) and the model value that eve's `agent.ts` expects. eve's `model` field takes a Gateway string or any AI SDK language model, and the same value works in a plain AI SDK `generateText` call, so one model value per strategy serves both uses. The OpenAI-compatible strategy uses `@ai-sdk/openai-compatible` with `supportsStructuredOutputs: true`. Without that flag the SDK quietly downgrades strict `json_schema` to `json_object`. The prototype confirmed all three strategies send strict structured output and the effort on the wire.
- **Capabilities in v1:** each strategy provides the model value, plain completion, structured output (the cheap filter and deep match return JSON) and reasoning effort (passed through best-effort on OpenAI-compatible). Prompt caching is whatever eve does automatically inside the agent loop; pipeline calls add no cache markers (OpenAI still caches long prefixes on its own). The batch API is out of v1; its capability flag stays in the interface so it can be added later.
- **Pricing:** a built-in table holds per-million-token prices for `gpt-6-luna`, `gpt-5.6-luna` and `gpt-5.4-mini` under both id formats; `gpt-5.4-nano` is deprecated and left out.
  - **Four buckets:** uncached input, cached input, cache writes and output. GPT-5.6 and later models bill cache writes at 1.25× the input rate, and caching is on by default.
  - **Reasoning counted once.** OpenAI's output count already includes reasoning tokens, so they are not added again.
  - **Gaps priced as input.** `@ai-sdk/openai-compatible` reports no cache writes, so on that strategy writes are priced as plain input, a small undercount that is accepted.

  Any other model takes `LLM_<SLOT>_PRICE`, and its cached input and cache writes are priced at the input rate. Without a known price, the Setup check warns and names the slots the Cost cap cannot cover, and the Run records the cost as unknown; the deep-match cap still bounds deep-match spend. Prices feed the per-run cost estimate and the Cost cap.
- **Switching is measured:** changing a provider or model changes output quality, so the eval set runs before a new default is adopted.

### 8. Urgent alerts

An Urgent alert reports an Advisory (a vulnerability or a malicious package) that affects the version of a dependency you actually use. It is its own Telegram message, sent as soon as it is found, and never part of the Digest.

- **Trigger:** security Advisories from OSV.dev only. HN Stories reach you only through the Digest. Breaking changes (new major versions) are not alerted in v1.
- **Watched dependencies:** the direct dependencies of each selected repo, in npm, PyPI, Go and crates.io. Direct dependencies come from the manifest (`go.mod` lines not marked `// indirect`); the exact version comes from the lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `poetry.lock`, `uv.lock`, `Cargo.lock`) when there is one, otherwise from the manifest's minimum allowed version. A manifest with no lockfile beside it uses the nearest lockfile above it, because a workspace monorepo keeps one lockfile at its root for every package under `apps/*` or `packages/*`. A range that cannot be parsed is skipped, and so are wildcards (`*`, which would read as 0.0.0 and match almost every Advisory) and workspace references (`workspace:*`). Dependency files are found anywhere in the repo tree, skipping `node_modules/`, `vendor/`, `examples/` and test fixtures. The Owner's repos use `bun.lock`, `uv.lock` and `poetry.lock`, and one is a workspace monorepo. The list is built with the Profile and refreshes with it (weekly, on `/refresh` and after a repo selection change).
- **Detection:** the alert check is its own step of the 15-minute tick and runs before the Digest step, so a failure in one never blocks the other. Each tick sends every Watched dependency to OSV `querybatch` (up to 1,000 per call) and compares the returned Advisory ids with those already handled; only new Advisories are fetched in full (`GET /v1/vulns/{id}`). Ecosystem names are case-sensitive (`npm`, `PyPI`, `Go`, `crates.io`), and one bad name fails the whole batch with HTTP 400. `next_page_token` is followed when present: the batch limit and pagination are undocumented, and a missed page would hide Advisories. If OSV fails, the GitHub Advisory Database (`GET /advisories?affects=…&ecosystem=…`, with the public-read token) answers instead. It returns withdrawn Advisories too, so those with `withdrawn_at` set are dropped. No feed cursor is kept ([ADR 0001](docs/adr/0001-requery-watched-dependencies-each-tick.md)).
- **Severity** is decided per alias cluster (every record that names the same Advisory), never per record:
  1. The cluster takes the highest text severity of any record in it. A GO or PYSEC record without one usually lists a GHSA alias that has one, and that record is fetched when the batch did not return it.
  2. If no record has a text severity, a CVSS v3 or v4 calculator scores the vector. OSV gives vectors, never numeric scores.
  3. Only when both fail is the severity unknown.

  HIGH and CRITICAL (GHSA HIGH/CRITICAL, or CVSS ≥ 7.0) alert, and so do malicious packages (`MAL-` ids) and unknown severity. LOW and MODERATE never alert and appear nowhere else. The threshold is a runtime setting, `alertMinSeverity` (default `high`). Set to `critical`, HIGH stops alerting; malicious packages and unknown severity alert at either threshold, since an unknown one could be critical. On the Owner's 5 repos, 25 of 56 matching records had no severity of their own, and a per-record rule would have alerted on every one. Most have a severity on an alias record, and about 15 clusters have only a CVSS vector.
- **Dedupe:** one message per Advisory, listing every affected repo. Aliases (GHSA, CVE, PYSEC, GO, …) collapse into one canonical id: the GHSA id, else the CVE, else the OSV id. The key is (canonical id, repo) and is kept forever, so an Advisory you leave unfixed is never sent again. That holds on later ticks, after Profile rebuilds, and when a repo leaves the selection and comes back. A repo that becomes affected later gets a follow-up for that repo only. Later changes to an Advisory send nothing, with one exception, a withdrawal:
  - **Trigger.** `querybatch` leaves withdrawn records out, so a withdrawal shows up only as an alerted id that is missing from the batch. An id also goes missing when the repo was fixed, which is the common case.
  - **Check.** The id is fetched with `GET /v1/vulns/{id}` once, on the first tick it goes missing, and the result is recorded on the Alert record (missing since, withdrawal checked at). The retraction goes out only if the record has a `withdrawn` timestamp. A missing id that has been checked is never fetched again on later ticks.
  - **Message.** A one-line reply to the original message, worded by the stated reason. Withdrawals are often "duplicate advisory", where the vulnerability lives on under another id, so the reply names that id.
- **Check before sending:** the affected repo's dependency file is fetched again (one GitHub request per repo). Repos that no longer use a vulnerable version are dropped and their keys recorded silently; with no repo left, nothing is sent.
- **Bursts:** the first scan of a newly watched repo, including the first deployment, sends one baseline message, built to fit in 4,096 characters:
  - totals by severity;
  - the 10 worst Advisories, by severity and then newest;
  - one line counting the rest by package ("and 14 more: torch ×6, urllib3 ×3, …").

  Every Advisory in it, listed or only counted, is recorded as handled. On the Owner's repos, a full listing came to 4,854 characters. After the baseline, at most 5 alerts go out per tick, about 1 s apart (Telegram allows about one message per second per chat), and any more fold into one summary message.
- **Quiet hours:** alerts always go out at once. From 22:00 until the digest time, in your time zone, they are sent with `disable_notification` (silent), except malware and CRITICAL.
- **Outage notice:** each tick stores the instant of its last successful check, plus the source that answered and the latest error. A check succeeds when OSV or the GHSA fallback answered for every Watched dependency. The notice keys on how long ago that was, not on why it failed, so a revoked public-read token or a bug in the check counts as well as both sources being down. Ticks before the first Watched dependencies exist don't count, and an unreachable Upstash is covered in section 5.
  - **After 6 h without a successful check**, one line goes out: "Dependency alerts paused since 03:15: OSV and GitHub Advisories failing (<error>). Still retrying every 15 min." It is sent once per outage. While the outage lasts, each Digest ends with a footer line ("Dependency alerts paused since 03:15.").
  - **When a check succeeds again**, one more line: "Dependency alerts back (via OSV); checked everything missed." No cursor is kept, so that first check covers the whole gap.
  - **OSV failing while GHSA answers.** Alerts keep working, but GHSA has fewer malware (`MAL-`) records, and a lasting OSV failure is often a bug on our side, such as the HTTP 400 from a wrong ecosystem name. After 24 h on the fallback, each Digest ends with a footer line ("Dependency alerts on the GitHub fallback since Nov 28 (OSV: <error>)."). No standalone message is sent, and the footer goes away at the first tick OSV answers.
  - Both lines follow quiet hours. Like alerts, they are sent at least once: the state is written after the send.
- **No overlap with the Digest:** the Digest has no alert section and is not deduplicated against alerts. A Story about the same vulnerability can still win a Digest slot, because its discussion adds something the alert does not.
- **Format:** a fixed HTML template (OSV text escaped), with no model call and no buttons:

  ```
  🚨 HIGH · lodash 4.17.20 (npm)            ← 🦠 MALWARE for MAL- ids
  Prototype pollution in zipObjectDeep      ← OSV summary, ≤ 200 characters
  Repos: my-app (package-lock.json), cli-tool (package.json)
  Fix: upgrade to ≥ 4.17.21                 ← or "No fixed version yet"
  GHSA-xxxx · CVE-2021-23337                ← links to osv.dev and the GitHub advisory
  ```

- **Cost:** no model tokens. About one OSV request and ~4 Upstash commands per tick for the alert check (~8 with the tick's Digest check, about 24K commands a month, measured in the prototype). GitHub requests are made only when an alert is about to be sent.

## System architecture

HN Scout is one eve agent with a 15-minute tick, a daily-run workflow, a weekly profile build, a swappable LLM provider layer and a small store that keeps state between runs. Only the Telegram conversation uses eve agent sessions. Scheduled work is plain code ([ADR 0005](docs/adr/0005-scheduled-work-is-plain-code-not-agent-sessions.md)).

```mermaid
flowchart TD
    K["15-minute tick (Vercel Schedule, beta)<br/>plain code, no agent session"] --> A["Urgent alert check<br/>OSV querybatch, templated messages"]
    K -- "past digest time, not sent today, fewer than 3 attempts" --> S["Daily-run workflow (start())<br/>one durable step per deep match"]
    K -- "last build 7+ days old, from 03:00" --> P
    R["/run"] --> S
    S --> H["HN scout<br/>Algolia: last window end → now − 4 h, 20+ points, ~80 stories"]
    H --> F["Cheap filter · filter model (default gpt-6-luna)<br/>one batched call on titles vs projects + interests, keeps top N = cap"]
    F --> D["Deep match · deep-match model (default gpt-6-luna)<br/>article + top comments + profile, max 15 per Run, sends top 5"]
    D --> T["Digest to Telegram (HTML, owner only, direct Bot API)<br/>improvement, playground project, TLDR lesson, worth reading"]
    P["Profile build workflow (weekly, /refresh, /start, repo selection change)<br/>GitHub repos, READMEs, deps, commits;<br/>Stated part + Corrections kept apart"] -- writes profile --> DB[("Storage (Upstash Redis)<br/>profile JSON · seen story IDs · runs · feedback")]
    A --> TG["Telegram Bot API"]
    DB -- seen IDs, last run --> H
    DB -- profile --> F
    DB -- profile --> D
    F -.-> L["LLM provider layer<br/>OpenAI · AI Gateway · OpenAI-compatible"]
    D -.-> L
    P -.-> L
    T -- taps --> FB["Feedback buttons<br/>thumbs up/down, more like this, Issue"]
    FB -- stores reactions --> DB
```

The tick runs every 15 minutes. The daily pipeline runs top to bottom once a day, when the tick finds it due. Every model call goes through the provider layer, which config points at a provider. Storage carries the profile, the stories already evaluated, run history and your feedback from one run to the next.

### eve project layout (proposed)

Exact file names follow eve's conventions at scaffold time.

```
hn-scout/
  agent/
    agent.ts              # root agent; model comes from the LLM provider layer
    instructions.md       # role and quality rules
    lib/
      daily-run.ts        # "use workflow": fetch + Cheap filter, one "use step" per deep match, send; started by the tick and /run
      profile-build.ts    # "use workflow": one step per repo, then merge; weekly tick, /refresh, /start, repo-selection Apply
      tick.ts             # is the Run due? (digest time, sent today, attempts), Run lock
      telegram.ts         # direct Bot API: HTML escaping, splitting, keyboards; never eve's to(...).send
      hn.ts               # Algolia window + HN API top comments
      article.ts          # article text (Readability) with the "based on discussion" fallback
      github.ts           # repos, READMEs, dependency files, commits
      deps.ts             # manifests + lockfiles → Watched dependencies
      store.ts            # Upstash (@upstash/redis): profile, seen stories, runs, feedback, spend
      proposals.ts        # Proposed change: store, validate, apply, expire; Issue proposal drafting
      github-issues.ts    # the only reader of GITHUB_ISSUES_TOKEN: repo checks for Issue proposals, issue creation
      settings.ts         # Runtime settings: env defaults + values set in Upstash
      profile.ts          # merges Stated part, Inferred part and Corrections for matching and /profile
      alerts.ts           # urgent alert check, the first step of each tick
      llm/
        provider.ts       # LlmProvider interface, capabilities, pricing
        index.ts          # picks the strategy per model slot from config
        openai.ts         # direct OpenAI API (default)
        ai-gateway.ts     # Vercel AI Gateway
        openai-compatible.ts  # base URL + key: Nebius, OpenRouter
    tools/                # the agent's tools only; the pipeline calls lib/ directly
      read-state.ts       # Profile, settings, recent Digests, for questions
      propose-change.ts   # the agent's only write path: creates a Proposed change
    prompts/
      matching-rubric.md  # what counts as a specific link (read by the Deep match steps)
      output-formats.md   # improvement, project, lesson
    channels/
      telegram.ts         # allowlist, commands, feedback buttons
    schedules/
      tick.ts             # every 15 min: alerts, then start the daily Run when due
  evals/
    evals.config.ts
    matching.eval.ts      # ~20 labelled stories as an exported dataset
```

**State:** eve's built-in state (`defineState`) lasts one agent session, and scheduled work runs outside any session (ADR 0005). So seen stories, runs, feedback and the profile live in an external store, accessed through `lib/store.ts`. The default is Upstash Redis: its free tier (500K commands a month, 250 MB) fits easily. It is accessed with plain `@upstash/redis` (`Redis.fromEnv()`, mapping the Marketplace's variable names if they differ). `@upstash/agentkit-eve` is a set of memory, search and sandbox helpers, not a store. Neon Postgres is the alternative if SQL is wanted.

**Business logic** lives in plain TypeScript under `agent/lib/`, so it survives eve upgrades and can be tested outside the agent loop.

### Data model

| Entity | Key fields | Written by |
| --- | --- | --- |
| Profile: Stated part | Interests, Skip topics, Things to learn (free text, ≤ 1,500 chars each), updated at | Proposed change (Apply) |
| Profile: Inferred part | GitHub handle, projects (repo, summary, stack, dependencies, current focus), built at | profile builder |
| Correction | repo, field (summary / stack / current focus), value, inferred value it replaced, dormant flag, created at | Proposed change (Apply); dormant flag and removal by the profile builder |
| Proposed change | id, kind (stated / correction / setting / correction conflict / issue), HN id (issue only), before, after, Telegram message id, status (open / applied / cancelled / expired / superseded / unclear), created at | `agent` tools, profile builder (conflicts); Apply / Cancel buttons |
| Profile change log | kind, before, after, applied at (newest 50) | Proposed change (Apply) |
| Runtime settings | digest time, time zone, `repos`, `activeWithinMonths`, `includeForks`, `exclude`, `alertMinSeverity`; only values you set (missing = env default) | Proposed change (Apply) |
| Seen story | HN id, title, URL, evaluated at, verdict (sent / skipped), output type | daily run, only after its Digest is sent (or it ended with nothing to send) |
| Digest | date, kind (scheduled / extra `/run`), Items (HN id, title, article and HN URLs, Output type, repo or interest, body, "why you" line; full Items kept 90 days, ids kept for metrics), Telegram message id, sent at | daily run |
| Run | id, local date, started by (tick / `/run`), attempt, window start and end, started at, finished at, minutes after the digest time, status (`sent` / `capped` / `failed` / `onboarding`), error (incl. "superseded", "no end recorded"), stories fetched, deep matches used, provider + model per slot, token counts, estimated cost | daily run; `onboarding` by the first Profile build |
| Watched dependency | repo, ecosystem, package name, version, source file | profile builder |
| Alert record | canonical Advisory id, aliases, repo, sent or suppressed, Telegram message id, at, missing since, withdrawal checked at (withdrawn or not) | alert check |
| Feedback | HN id, Story title + URL, Output type, repo or interest, "why you" line, reaction (up / down / more), 👎 reason, issue (repo, number, URL), Run id, Profile updated at, created at, updated at | Telegram buttons; issue on Issue proposal Apply |
| Daily spend | date (your time zone), spent in $, calls with unknown cost | every model call, through the provider layer |
| Article snapshot | HN id, article text, top comments, saved at (only for Items with a Reaction or an Issue proposal; 90 days, max 200) | Telegram buttons, on the first Reaction; Issue proposal drafting, if the Item has none yet |

Redis keys for the Profile and settings: `profile:stated` and `profile:inferred` (JSON), `profile:corrections` (hash, field `<repo>:<field>`), `profile:log` (list, trimmed to 50), `settings` (hash of values you set), `proposal:<id>` (JSON, 24 h TTL) and `proposal:open:<kind>` (id of the open one per kind; Issue proposals use `proposal:open:issue:<hnId>`, one per Item) and `proposal:editing` (id of the proposal marked by ✏️ Change, 30 min TTL). For the tick: `digest:last` (send instant of the last scheduled Digest, or the onboarding "done" instant), `digest:attempts` (start instant, Run id and outcome of recent scheduled attempts), `run:lock` (the Run id, held only while a Run is in progress: set with NX when it starts, deleted when it ends, 30 min TTL in case it crashes or stalls), `window:end` (where the next Run's window starts), `build:last` (instant of the last successful Profile build), `build:attempts`, `build:lock`, `alerts:records` (hash of Alert records, field `<canonical id>|<repo>`, kept forever), `alerts:baselined` (set of repos whose baseline scan is done), `alerts:lock` (held while an alert check runs, 5 min TTL, so a doubled tick can't send twice), `alerts:lastOk` (instant of the last successful alert check, the source that answered and the latest error), `alerts:osvFailingSince` (instant OSV started failing while GHSA answered, cleared when OSV answers) and `alerts:outage` (set when the outage notice was sent, cleared by the recovery line). All times are instants, read as dates in the current time zone (section 5).

## Data sources and integrations

Every integration is free except the LLM providers.

| Integration | Used for | Auth | Cost |
| --- | --- | --- | --- |
| Algolia HN Search API | stories since the last run, filtered by points | none (10,000 requests / hour / IP) | free |
| Official HN API (Firebase) | story details and top comments (first 10 `kids`, ranked order) | none (no rate limit stated) | free |
| Article pages | full text for the deep match | none | free |
| OSV.dev API | Advisories for Watched dependencies (`querybatch`, `vulns/{id}`) | none (no rate limit stated) | free |
| GitHub Advisory Database | fallback Advisory source when OSV fails | the same public-read token | free |
| GitHub REST API | repos, READMEs, dependency files, commits | `GITHUB_READ_TOKEN`: fine-grained read-only token (Contents: read, Metadata: read); required, unauthenticated limit is 60 requests / hour | free |
| Telegram Bot API | digest delivery, commands, inline buttons (webhook) | `TELEGRAM_BOT_TOKEN` from BotFather; `TELEGRAM_WEBHOOK_SECRET_TOKEN` on every webhook call | free |
| Upstash Redis (Vercel Marketplace) | everything kept between Runs (Data model above) | Marketplace integration | free tier |
| OpenAI API | default LLM provider for every Model slot | API key | pay per token |
| Vercel AI Gateway | alternative LLM provider | Vercel OIDC, or BYOK with purchased credits | free tier (some models) / pay per token |
| OpenAI-compatible endpoint (Nebius Token Factory, OpenRouter) | alternative LLM provider | base URL + API key | pay per token |
| GitHub Issues API | creating issues from applied Issue proposals | optional `GITHUB_ISSUES_TOKEN`: fine-grained, Issues: write on All repositories (a selected-repos list would go stale as you add repos). Only `lib/github-issues.ts` reads it, so the read path stays read-only. Without it the Issue button is hidden | free |

**WhatsApp:** out of scope for v1. The WhatsApp Business Cloud API needs a Meta business account, and a daily digest is business-initiated, so it would need an approved template each day and per-message fees.

**LinkedIn and X:** not fetched. LinkedIn's User Agreement forbids scraping, and its self-serve API does not expose the About section. X's API is now pay-per-use with no free tier. You paste your LinkedIn "About" text or a few lines about your X activity into the chat, and the agent turns it into a Proposed change to the Stated part; the pasted text is not kept (section 1).

**Model access:** the default strategy gives eve the OpenAI API key directly (`import { openai } from "eve/models/openai"`, `OPENAI_API_KEY` as a Vercel env var, explicit model ids such as `gpt-6-luna`). eve knows OpenAI's catalog, so no context window needs configuring. Vercel AI Gateway is a selectable strategy, not the default: its free tier offers only some models, and BYOK requires purchased Gateway credits (requests are rejected with a 402 without a positive balance).

## Quality bar and success metrics

v1 succeeds if, after 2 weeks of daily use, at least half of the items are rated useful and you act on at least one suggestion a week. This is a success measure, not a gate: nothing waits on it.

**Quality rules every item must pass before it is sent**

- Names a specific repo, and for improvements a specific file or dependency; a Worth reading Item names the interest it matches instead.
- Says something the article actually supports; no invented facts or versions.
- Is not generic advice ("add tests", "consider caching") that would apply to any project.
- Has not been sent before, even if the same topic trends again, and does not repeat another Item's topic in the same digest.

**Metrics**

| Metric | Target after 2 weeks | Measured by |
| --- | --- | --- |
| Useful rate | ≥ 50% of rated Items 👍 or More like this, and weeks 3–4 above weeks 1–2 | feedback buttons; shown weekly in Monday's Digest |
| Actions taken | ≥ 1 a week | issues created through Issue proposals, counted from the issue numbers on Feedback records (a lower bound: fixes and projects done outside the bot are not counted) |
| Digest read rate | ≥ 5 of 7 days | days with any button tap (Telegram does not give bots read receipts) |
| Run reliability | ≥ 95% of days delivered | Run records in storage: a day in your time zone counts when its scheduled Digest went out at any time that day, including a "nothing today" note, a `capped` Digest or a `/run` before it; a second Digest from `/run` adds nothing, and days before the first Profile build are left out. Lateness is recorded per Run, not counted |
| Model cost | ≤ $10 a month | per-run cost estimate from token counts and provider prices, checked against the provider's usage dashboard |

**Evaluation:** run the eval set with `eve eval` after every prompt change and before switching LLM provider or model, so tuning is measured rather than guessed. It has two parts, scored separately:

- **Frozen core (the gate):** ~20 real HN stories labelled by hand (#55, after launch), with a checked-in Profile fixture and the expected verdict (send / skip, which Output type), in `evals/matching.eval.ts`. It changes only when you promote a case by PR; an export script turns reacted Items into candidate cases to choose from. Reactions cannot replace it: they exist only for sent Stories, so they never catch under-sending.
- **Rolling slice (a trend):** rebuilt on every eval run from reacted Items whose article snapshot still exists, against the current Profile. 👍 and More like this expect `send` with the same Output type; too generic and wrong expect `skip`; off-topic, already knew and a bare 👎 are left out.

Assertions are deterministic where possible: verdict, Output type, the Item names a Profile project (or, for Worth reading, a listed interest), improvements name a file or a dependency from that repo's Profile entry, TLDR has at most 5 lines and both links. Two are LLM-judged by the `deepMatch` slot's model (a small cost per run): every claim is supported by the article, and the suggestion is not generic advice. eve's judge takes a custom model only through the experimental `decisionModel` factory. If that doesn't hold up, the two judged checks call the `deepMatch` model directly from the eval file and assert on its structured verdict. The core runs with a fixed, checked-in set of Feedback examples (no eval Story may appear in it), plus a second pass with no examples, to show whether feedback helps.

## Hosting and cost

Hosting is free on Vercel Hobby. Model costs depend on the selected provider and models; with the default setup (`gpt-6-luna` in every slot) they are about $0.30 a month, and moving deep match to `gpt-5.4-mini` brings them to about $2. Whatever the setup, the daily Cost cap ($0.30 by default, section 7) holds a month to about $9.

**Hosting:** develop locally with `eve dev`, then deploy to the Vercel Hobby plan (free, personal non-commercial use). The bot's usage is far below Hobby's allowances:

| Resource | Hobby allowance | Expected use |
| --- | --- | --- |
| Function invocations | 1M / month | a few thousand |
| Fluid active CPU | 4 h / month | minutes (model calls are I/O wait, not CPU) |
| Workflow events | 50K / month | about 2K–5K: the daily-run workflow is about 3 events per step, ~50 a Run (~1.5K a month), plus Profile builds and Conversation sessions; ticks start no session (one per tick would be 17K–52K) |
| Function duration | 300 s per step | each deep match is its own workflow step; the prototype's sequential HN + 15 article fetches took 20–23 s |
| Schedules (beta) | every 15 min at most, starts within a 15-min window, 5,000 runs / billing period (manual runs count too) | ~2,900 runs / month (one 15-minute tick) |

Going over a Hobby allowance pauses the feature for about 30 days, so the deep-match cap and the no-session tick also protect hosting. Urgent alerts can run every 15 minutes on Hobby, with no external trigger and no Pro plan. Schedules is in beta, so re-check these limits before building. `eve dev` never fires schedules on its own; trigger them locally with `POST /eve/v1/dev/schedules/<name>`.

**Deploy notes:**
- Keep Deployment Protection on Standard, and register the Telegram webhook on the production alias, not on a deployment or preview URL (`setup:telegram` does this).
- Pin the exact eve version and run `eve build` in CI: eve shipped four minor versions in six days (1.2.0 to 1.5.0).
- Bun is the package manager. eve's CLI runs on Node; `bun install`, `eve build` and `eve dev` work this way.
- Leave `AI_GATEWAY_API_KEY` unset on Vercel: a non-empty key takes precedence over OIDC, even if it is invalid.

**Model costs.** These reference figures are for the direct OpenAI API. Assumptions, measured in the matching-funnel prototype (#6) at low reasoning effort: about 80 stories a day filtered, ~4K tokens in and ~200 out per deep match (long articles are cut at ~10K tokens), and a weekly profile rebuild (a few cents a month). The default row runs every slot on `gpt-6-luna`. Other providers are priced from the built-in table or `LLM_<SLOT>_PRICE`.

| Setup | Filter model | Deep-match model | Estimated cost / month |
| --- | --- | --- | --- |
| Default | gpt-6-luna | gpt-6-luna, max 15 per Run | about $0.30 |
| More matches | gpt-6-luna | gpt-6-luna, max 30 per Run (`DEEP_MATCH_CAP=30`) | about $0.55 |
| Mini deep match | gpt-6-luna | gpt-5.4-mini, max 15 per Run | about $2 |

Prices per million tokens (input / cached input / cache write / output, standard tier, checked on OpenAI's pricing page on Nov 26, 2026): `gpt-6-luna` $0.10 / $0.01 / $0.125 / $0.50, `gpt-5.6-luna` $0.20 / $0.02 / $0.25 / $1.20, `gpt-5.4-mini` $0.75 / $0.075 / none / $4.50. Cache writes are billed on GPT-5.6 and later models. One `gpt-6-luna` deep match costs about $0.0005, one mini deep match about $0.005. The $10 goal holds with room to spare on any of them.

What moves these numbers:

- **Reasoning tokens:** reasoning is billed as output. Every slot defaults to effort `low`; the pre-launch eval run checks whether `none` is enough. Real token counts are logged in the Run record.
- **Prompt caching:** OpenAI caches repeated prompt prefixes of 1,024+ tokens automatically, and eve sets a cache key per session. Only the profile and rubric prefix (~3K tokens) repeats, which saves under $1 a month here. On GPT-5.6 and later models each cache write costs 1.25× input (about $0.0004 per write on `gpt-6-luna`). That is negligible, but the Cost cap counts it. v1 adds no manual cache settings.
- **Batch API:** 50% off for a non-urgent daily digest. It needs direct calls outside eve's agent loop, and only some strategies support it. Out of v1; the capability flag stays in the provider interface.

Sources: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), [Vercel Hobby](https://vercel.com/docs/plans/hobby), [Vercel Schedules limits](https://vercel.com/docs/schedules/limits), [Workflows pricing](https://vercel.com/docs/workflows/pricing), [AI Gateway pricing](https://vercel.com/docs/ai-gateway/pricing).

## Self-hosting setup

Each Owner runs their own deployment (#5). Everything below is Setup config: it lives in env vars, and changing it takes a redeploy. The Runtime settings variables only give the defaults that the Owner can change later from Telegram (section 5).

**Env vars**

| Variable | Required | Default | Read by |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | yes | — | eve's Telegram channel, `lib/telegram.ts` |
| `TELEGRAM_WEBHOOK_SECRET_TOKEN` | yes | — (`openssl rand -hex 32`) | eve's Telegram channel, which rejects any webhook call without it in the `x-telegram-bot-api-secret-token` header; `setup:telegram` |
| `TELEGRAM_OWNER_ID` | yes | — | the channel's allowlist; `lib/telegram.ts` sends to this chat |
| `GITHUB_HANDLE` | yes | — | Profile builder; the `GITHUB_ISSUES_TOKEN` check |
| `GITHUB_READ_TOKEN` | yes | — | Profile builder; the alert check (re-check before send, GHSA fallback) |
| `GITHUB_ISSUES_TOKEN` | no | unset: no Issue button | `lib/github-issues.ts` only (section 6) |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | yes | — | the store, through `Redis.fromEnv()`, which also accepts the `KV_REST_API_URL` and `KV_REST_API_TOKEN` that the Vercel Marketplace integration adds |
| `LLM_PROVIDER` | no | `openai` | provider layer (section 7) |
| `LLM_<SLOT>_PROVIDER`, `_MODEL`, `_PRICE`, `_CONTEXT_WINDOW`, `_EFFORT` | see section 7 | see section 7 | provider layer |
| `OPENAI_API_KEY` | when a slot uses `openai` | — | provider layer |
| `AI_GATEWAY_API_KEY` | only off Vercel, when a slot uses `gateway` | — | provider layer |
| `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY` | when a slot uses `openai-compatible` | — | provider layer |
| `DAILY_COST_CAP_USD` | no | `0.30` (`0` turns it off) | provider layer, `agent` hooks |
| `HN_POINTS_THRESHOLD` | no | `20` | HN scout |
| `DEEP_MATCH_CAP` | no | `15` | Cheap filter and Deep match |
| `TIME_ZONE` | yes | — | Runtime settings (default) |
| `DIGEST_TIME` | no | `07:00` | Runtime settings (default) |
| `REPOS` | no | `all`, or comma-separated repo names | Runtime settings (default) |
| `ACTIVE_WITHIN_MONTHS` | no | `12` | Runtime settings (default) |
| `INCLUDE_FORKS` | no | `false` | Runtime settings (default) |
| `EXCLUDE` | no | empty; comma-separated repo names | Runtime settings (default) |
| `ALERT_MIN_SEVERITY` | no | `high` (`high` or `critical`) | Runtime settings (default) |

- **`TIME_ZONE`, not `TZ`:** `TZ` would change how Node reads every local date. It is required at deploy time because the first Profile build already needs it: the Cost cap's day and the "today is done" marker are counted in it. A UTC default would quietly send the Digest at the wrong hour. After setup it is an ordinary Runtime setting.
- **`GITHUB_READ_TOKEN` is required**, not just recommended. Unauthenticated, GitHub allows 60 requests an hour; one build of about 10 repos uses that up, and the alert check needs requests too.
- **Code constants:** every other number in this PRD stays in code: 5 alerts per tick, quiet hours from 22:00, 3 attempts a day, the 6 h and 24 h outage thresholds, the Feedback example counts and the 90-day windows. They are tied to Telegram limits or tuned against the eval set. The points threshold and the deep-match cap are the two exceptions: the first changes what reaches the Cheap filter, the second is the main cost lever (see "More matches" under Hosting and cost).
- **`.env.example`** ships in the repo: every variable, grouped as above, marked required or optional, with its default.

**Setup check.** On Vercel, an app that throws at startup fails out of sight: the webhook returns 500s, the tick fails silently, and Hobby keeps logs for only an hour. So one `checkSetup()` runs where a failure is visible, in the build, and a failed check stops the deploy while the previous deployment keeps serving.

- **When it runs:**
  - In the build (`bun run check && eve build`). On preview builds (`VERCEL_ENV=preview`), failures are reported as warnings, so a branch push doesn't fail over env vars scoped to Production.
  - At module load, static part only, so `eve dev` fails fast too.
  - Its findings feed the first `/start` summary (below).
- **Static checks:**
  - Every required variable is present.
  - `TIME_ZONE` is a valid IANA zone and `DIGEST_TIME` is `HH:MM`.
  - `HN_POINTS_THRESHOLD`, `DEEP_MATCH_CAP` and `ACTIVE_WITHIN_MONTHS` are positive integers, and `DAILY_COST_CAP_USD` is a number ≥ 0.
  - `INCLUDE_FORKS` is a boolean, and `ALERT_MIN_SEVERITY` is `high` or `critical`.
  - Section 7's rules hold: each selected provider has its key or base URL, every OpenAI-compatible slot has a model, `deepMatch` and `agent` on OpenAI-compatible have `_CONTEXT_WINDOW`, and every `_PRICE` reads as `<in>/<out>`.
- **Live checks:**
  - Telegram `getMe`, and Upstash `PING`.
  - `GITHUB_READ_TOKEN` with `GET /user`, and `GITHUB_HANDLE` with `GET /users/{handle}`.
  - `GITHUB_ISSUES_TOKEN`, as in section 6.
  - Each selected provider's free models listing: `GET /v1/models` on OpenAI, `GET {base}/models` on OpenAI-compatible. It also confirms that every `LLM_<SLOT>_MODEL` is in that catalog.

  The Gateway gets no live check, because OIDC isn't available at build time.
- **Fails the deploy:** a missing or malformed variable, a 401 from any service, an unknown handle (404), or a model id that isn't in the provider's catalog.
- **Only warns:**
  - a service that can't be reached;
  - slots with no known price, which the Cost cap can't cover;
  - no `GITHUB_ISSUES_TOKEN`, so the Issue button is hidden;
  - a webhook (`getWebhookInfo`) that doesn't point at this project's production URL.
- **First `/start`.** Before "building your profile from N repos…", the bot sends one setup summary:
  - the handle, with its public repo count and how many are selected;
  - the provider and model for each slot, and whether its price is known;
  - the Cost cap;
  - the time zone and digest time;
  - whether the Issue button is on.
- **A wrong `TELEGRAM_OWNER_ID`** can't show up in the chat, since the bot stays silent to everyone else. An ignored message logs the sender's user id, and the guide points there.

**Setup guide.** `docs/self-hosting.md` goes from fork to first Digest:

1. Fork the repo.
2. Create the bot with BotFather and copy its token, then get your numeric Telegram user id.
3. Create the fine-grained GitHub read token (public repositories; Contents: read, Metadata: read). If you want the Issue button, also create the issues token (Issues: write, All repositories).
4. Get a model key: OpenAI by default, or Nebius or OpenRouter with the picks below.
5. On Vercel:
   - import the fork;
   - add Upstash Redis from the Marketplace, whose env vars arrive on their own;
   - fill in the rest from `.env.example`;
   - generate the webhook secret with `openssl rand -hex 32`;
   - deploy. The setup check lists any problem in the build log.
6. Run `bun run setup:telegram <production-url>`. It does three things:
   - calls `setWebhook` on `<production-url>/eve/v1/telegram` with the secret token and `allowed_updates` set to `message` and `callback_query`;
   - calls `setMyCommands`, so no BotFather `/setcommands` step is needed;
   - prints `getWebhookInfo`.
7. Send `/start`. The first Digest comes at the next digest time after the first build.

A short closing section covers local development with `eve dev`. v1 has no interactive setup wizard: there is one Owner, and a wizard would be one more thing to keep in step with the guide.

**Recommended picks on the OpenAI-compatible strategy.** These were checked on 2026-11-29 against OpenRouter's models API and Nebius's model pages. Prices are per million tokens: input / cached input / output. Context windows are rounded down, which only makes eve compact a little earlier.

| Endpoint | Slots | `LLM_<SLOT>_MODEL` | Price | `_PRICE` | `_CONTEXT_WINDOW` | `_EFFORT` |
| --- | --- | --- | --- | --- | --- | --- |
| OpenRouter, `https://openrouter.ai/api/v1` | all | `openai/gpt-6-luna` | $0.10 / $0.01 / $0.50 | `0.10/0.50` | `1000000` | `low`; `agent`: `none` |
| OpenRouter | `deepMatch` upgrade | `openai/gpt-5.4-mini` | $0.75 / $0.075 / $4.50 | `0.75/4.50` | `400000` | `low` |
| Nebius Token Factory, `https://api.tokenfactory.nebius.com/v1/` | all | `zai-org/GLM-5.3-Flash` | $0.15 / $0.03 / $0.50 | `0.15/0.50` | `1000000` | `low` |
| Nebius | `deepMatch` upgrade | `zai-org/GLM-5.3` | $1.40 / $0.26 / $4.40 | `1.40/4.40` | `1000000` | `low` |

- **Cost:** from about $0.40 a month (OpenRouter, luna everywhere) to about $4.50 (Nebius, with GLM-5.3 for deep match). All of them fit the $10 goal and the Cost cap.
- **Effort must be set.** The GLM models default to `max` and can't turn reasoning off, and reasoning is billed as output.
- **`agent` on luna gets effort `none`**, because `gpt-6-luna` calls functions over Chat Completions only at `none` (section 7).
- **`_PRICE` stays `<in>/<out>`.** Cached input is then priced at the full input rate. That overcounts, so the Cost cap trips early, never late.
- **Left out:**
  - MiniMax-M3 on Nebius: it lists no effort values, so it may run at `max`.
  - Open-weight models on OpenRouter: tool and `json_schema` support varies by host there. Enforcing it needs `provider.require_parameters`, a request-body field the generic strategy doesn't send. Every host that serves `gpt-6-luna` supports both.
- **Not yet tried with a live key:** strict `json_schema` on Nebius, the `reasoning_effort` field on OpenRouter, and luna with tools at `none` on OpenRouter. One live call per pick is part of the first Hobby deploy (open questions).

## Milestones and roadmap

v1 is one release, built straight through and delivered as soon as possible: about 55–80 h of focused work, with no usage gate partway. The earlier 34–50 h figure (#4) predates the detail settled since: the Proposed change and Corrections layers, Issue proposals, alert severity clusters, withdrawals and outage notices, Run reliability and the build-time Setup check.

| Stage (build order) | Effort | Scope |
| --- | --- | --- |
| 1. Core digest | ~12–16 h | eve scaffold (exact version pinned, `eve build` in CI), `LlmProvider` interface + direct OpenAI strategy, Cost cap ledger, the 15-minute tick + daily-run workflow (attempts, Run lock, at-least-once send), HN scout, article extraction, Cheap filter + Deep match, Digest in Telegram (owner allowlist, HTML, direct Bot API). Runs end to end with `eve dev` and a hand-written Profile fixture. |
| 2. First Hobby deploy | ~2–3 h | Deploy to Vercel Hobby before building further, and settle the build-time open questions below (Workflow events per tick and per Run, OIDC in schedule handlers, the webhook behind Deployment Protection, article fetches from Vercel). |
| 3. Profile and state | ~12–18 h | GitHub Profile builder workflow (tree, manifests, lockfiles), the Stated part, Inferred part and Corrections, Proposed changes, the Conversation agent and its tools, Runtime settings, `/start` onboarding, `/profile`, `/settings`, `/refresh`, `/run`, weekly rebuild. |
| 4. Learning and actions | ~6–9 h | Feedback keyboard, Reactions and reasons, Feedback examples, Monday's Useful rate line, Article snapshots, Issue proposals with `GITHUB_ISSUES_TOKEN`. |
| 5. Urgent alerts | ~8–12 h | Watched dependencies from seven lockfile formats, OSV `querybatch` + GHSA fallback, severity per alias cluster with a CVSS calculator, dedupe, withdrawals, baseline message, quiet hours, outage notice. |
| 6. More providers | ~3–5 h | Vercel AI Gateway and OpenAI-compatible strategies, the price table, the `agent` slot's cost hooks; one live call per recommended pick. |
| 7. Launch | ~6–8 h | Setup check (static + live), `.env.example`, `setup:telegram`, `docs/self-hosting.md`, production deploy with the tick live. The hand-labelled frozen core, `eve eval`, prompt tuning and the one-off effort comparison moved to #55, after launch; effort stays `low` until then. |
| Out of scope | — | WhatsApp channel; sources beyond HN (Reddit, newsletters, arXiv); breaking-change detection (semver-major releases, deprecations, yanks), possibly a later Digest Output type. |

The core digest runs end to end before the rest is added, and the stages after the first deploy can be reordered if real usage says so.

Estimates assume Claude Code-driven development and include a 30–50% buffer for the beta platform pieces (Vercel Schedules) and eve upgrades. Most of the time goes into tuning prompts against real digests, not writing code.

## Risks and open questions

The biggest risk is generic, low-value suggestions; the quality rules and the eval set exist to catch it early.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Suggestions are generic or wrong | you stop reading the digest | hard rule: name a repo + file or dependency, or the matched interest; eval set; drop items without a specific link |
| eve changes between versions; Vercel Schedules is beta | rework, broken deploys | pin the eve version; keep business logic in plain TypeScript under `agent/lib/` |
| A scheduled run fails and the platform does not retry it | missed digest | the tick retries a due Run up to 3 attempts a day, counted at start; a Run lock holding the Run id, checked before the send; at-least-once send; Stories marked seen only after the send; a Telegram line after the third failure; `/run` fallback; Run records show gaps |
| The tick stops (Schedule disabled, broken deploy, Workflow events used up) or Upstash is unreachable | no Digest and no alerts, with no warning | accepted for v1, no outside monitor: the missing morning Digest is the signal; the first tick that works sends today's Digest late and alerts catch up; missed days are not sent afterwards |
| Workflow events run out on Hobby | bot paused for about 30 days | the tick, workflows and alerts never start an agent session (ADR 0005); measure events per tick and per Run on the first deploy |
| The workflow-from-plain-code pattern is undocumented in eve | breaks on an eve upgrade | pin eve, `eve build` in CI; fallback: deep matches as plain `generateText` calls with bounded concurrency and per-call timeouts in one function, which fits in 300 s |
| Article pages block fetching or are paywalled | thin deep matches | fall back to title + HN comments; mark the item as "based on discussion" |
| Schedule starts up to 15 min late on Hobby | digest arrives slightly late | acceptable for a daily digest |
| Model costs creep up (reasoning tokens, more matches) | over budget | hard deep-match cap per Run; Cost cap on all model spend ($0.30 a day by default); low effort setting; per-run cost estimate; usage alerts |
| Switching LLM provider or model lowers quality | worse picks | run the eval set before changing the default; per-slot selection lets you switch one model slot at a time |
| Anyone who finds the bot can talk to it | model budget spent by strangers | owner-only allowlist in the Telegram channel |
| Profile goes stale | irrelevant picks | weekly rebuild; `/refresh` command; Corrections; a Proposed change when a rebuild disagrees with a Correction |
| OSV has no SLA or stated rate limit | missed or late Urgent alerts | GitHub Advisory Database fallback each tick; re-query shape heals missed ticks; one notice after 6 h without a successful check (any cause), a Digest footer while it lasts, one line when it recovers; a Digest footer after 24 h on the GHSA fallback |

**Open questions**

None blocks the build. What is left can only be answered on a real deployment, at stage 2 of the roadmap:

- [ ] First Hobby deploy, which the whole-system prototype could not test: real Workflow events per tick and per Run, OIDC inside schedule handlers, the Telegram webhook behind Deployment Protection, a deploy with direct OpenAI keys only (Vercel's eve page lists AI Gateway access as a prerequisite), article fetch success from Vercel egress, `eve eval` under Bun + Node, and one live call per recommended OpenAI-compatible pick (strict `json_schema`, tools, effort) before the picks count as verified.

**Resolved**

- [x] Which GitHub handle and repos, which digest hour and time zone? These are the Owner's values, not spec decisions: `GITHUB_HANDLE` and `TIME_ZONE` are entered at setup, and the repo selection (`all`, active within 12 months, no forks, an exclude list) and digest time (07:00) have defaults the Owner can change from Telegram. Private repos are out of v1. See Self-hosting setup and #5.
- [x] Setup config and self-hosting guide? Every env var is named in one table with its default and reader: `TELEGRAM_OWNER_ID`, `GITHUB_HANDLE`, `GITHUB_READ_TOKEN` (required, a deploy without it fails), eve's own Telegram names, `Redis.fromEnv()` for Upstash, and the Runtime settings defaults (`TIME_ZONE` required). Only the points threshold and the deep-match cap become env-tunable. One setup check runs in the build, so a bad config fails the deploy instead of a silent runtime crash, and the first `/start` sends a setup summary. The guide runs from fork to first Digest, with a `.env.example` and a `setup:telegram` script (webhook and commands) but no wizard. Recommended Nebius and OpenRouter picks per slot, not yet tried with a live key. See Self-hosting setup and #34.
- [x] Run reliability details? Days are judged by stored instants read in the current time zone, so a time zone change never skips or doubles a Digest. Attempts count at start (3 a day), the Run lock holds the Run id with a 30 min TTL and is checked before the send, and the send is at-least-once. `/run` sits outside the attempt count and its failures come back as a reply. 6 h without a successful alert check, for any cause, sends one notice, a Digest footer while it lasts and one recovery line; 24 h on the GHSA fallback adds a Digest footer only. A stopped tick or unreachable Upstash is an accepted risk that heals on the next working tick. The weekly rebuild runs at 03:00 once the last build is 7 days old, with the same retry rules. A delivered day is any day whose scheduled Digest went out. See sections 1, 5, 7, 8 and #16.
- [x] GitHub issue drafting? An Issue proposal: a Proposed change of kind `issue`, started from an Improvement Item up to 90 days old (Issue button or Conversation). One plain-code call on the `agent` slot's model drafts it; it lands in the Item's repo unless ✏️ Change moves it, and Apply creates it with an optional, separate `GITHUB_ISSUES_TOKEN` (Issues: write). Digests now store full Items for 90 days. See section 6 and #15.
- [x] Run reliability and the shape of the daily Run? One 15-minute tick runs the alert check and starts the Run when it is past the digest time, today's Digest isn't sent and today has had fewer than 3 failures, which makes it the retry watchdog. Deep matches are durable steps in a standalone eve workflow, not subagent calls. Scheduled work never starts an agent session (ADR 0005). Stories are marked seen only after the send. `/run` after today's Digest runs a fresh window and may send a second Digest. The whole-system prototype (`prototype/whole-system`, #3) found and tested these, plus the alert severity, lockfile, baseline-size, Algolia-window and provider-layer corrections in sections 2, 7 and 8.
- [x] Profile input and editing, and Runtime settings over Telegram? Everything goes through the `agent` slot as a Proposed change (before → after, Apply / Change / Cancel); `/profile` and `/settings` are read views. The Stated part is three free-text fields; LinkedIn/X text becomes a Proposed change and is not kept. Corrections are a separate layer that takes precedence over the Inferred part and survives rebuilds ([ADR 0003](docs/adr/0003-corrections-are-a-separate-layer-over-the-inferred-profile.md)); `/start` runs the first build. See sections 1 and 5 and #14.
- [x] Which storage? Upstash Redis through plain `@upstash/redis`: eve has no built-in cross-run store, and the free tier fits. Neon if SQL is needed later.
- [x] Deep-match settings on `gpt-6-luna`? Effort `low` in every slot (`LLM_<SLOT>_EFFORT`), compared once against `none` and `medium` on the eval set after launch (#55). A daily Cost cap (`DAILY_COST_CAP_USD`, default $0.30, env) covers all model spend; when it is reached the Digest goes out partial with a footer line and other model calls are refused until midnight. See sections 3 and 7, and #7.
- [x] Matching funnel? Points threshold 20 (~80 stories a day), the cheap filter keeps the top 15, deep match sends the best 5, about $0.30 a month on `gpt-6-luna`. Matching uses stated interests as well as repos, interest-only Stories become Worth reading Items, and same-topic Stories are merged. Precision against the Owner's labels was about 30%, so re-run the funnel once real interests are entered. See #6.
- [x] How does eve store state between runs? It doesn't: `defineState` lasts one agent session, and scheduled work runs outside any session (ADR 0005). Cross-run state goes in our own store.
- [x] Does eve's Telegram channel support inline buttons? Only for tool approvals and questions; feedback buttons are custom code via `reply_markup` + `onCallbackQuery`, inside the channel file (no separate webhook).
- [x] Which LLM provider strategies ship? Direct OpenAI (default), Vercel AI Gateway, and one generic OpenAI-compatible strategy covering Nebius Token Factory and OpenRouter. Direct Anthropic was dropped: the Owner has an OpenAI key, not an Anthropic one, and Claude stays reachable through Gateway or OpenRouter.
- [x] Provider config and defaults? Four model slots (`filter`, `deepMatch`, `profile`, `agent`) set by env vars: `LLM_PROVIDER` plus per-slot `LLM_<SLOT>_PROVIDER` / `_MODEL` / `_PRICE` / `_CONTEXT_WINDOW`. Every slot defaults to `gpt-6-luna` on OpenAI and Gateway (changed from `gpt-5.4-nano` after #6); OpenAI-compatible needs an explicit model per slot. See section 7.
- [x] Urgent alerts: what triggers one, at what cadence and severity threshold, how they dedupe, and what they contain? OSV Advisories only, checked on every 15-minute tick; HIGH, CRITICAL, malware and unknown severity; one templated message per Advisory, deduped by (canonical id, repo). See section 8.
- [x] Feedback learning? 👍 = useful Item, 👎 = shouldn't have been sent (optional reason), More like this = 👍 plus more on the subject; recent Reactions become Feedback examples in the Cheap filter (≤ 20) and Deep match (≤ 6), 90-day window, Profile untouched; judged by the weekly Useful rate. See section 6.
- [x] Eval set? A hand-labelled frozen core stays the gate; Reactions feed a separately scored rolling slice and candidate cases you promote by PR; only "supported by the article" and "not generic" are LLM-judged. See Quality bar.
- [x] Which advisory source feeds urgent alerts? OSV.dev as primary (batched queries, no auth, ~40 ecosystems), the GitHub Advisory Database as fallback. Advisory feeds do not cover breaking changes; those need semver-major detection from package registry metadata.
