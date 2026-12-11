# HN-scout

I rarely have time to go through all of the Hacker News stories and find the topics that interest me.
Usually I just scan a few of the top-rated posts and decide from the title whether they're worth reading.

For Vercel's eve Builder Challenge, I decided to build a tool that changes that.

Hacker News Scout does the heavy lifting for you. It learns your preferences, scans your GitHub
projects, and listens to your feedback. Based on that, it recommends articles you'll likely find
interesting, suggests new project ideas, and opens issues with possible improvements in your existing
projects. It also alerts you to vulnerabilities in your projects, so you can fix them before anyone
exploits them.

Try it out yourself!

HN Scout builds a **Profile** from your GitHub repositories and your own stated interests, filters new Hacker News stories through a two-stage **Cheap filter** and **Deep match** pipeline, and delivers a daily **Digest** of up to five **Items** in Telegram. Between digests, you can react to items, turn improvements into GitHub issues, adjust settings or your profile in plain language, and receive **Urgent alerts** when a watched dependency has a known security advisory.

## Telegram Commands

| Command | What it does |
| --- | --- |
| `/start` | Builds your Profile on first use; on later uses, shows your Profile |
| `/profile` | Displays your Stated part and Inferred projects, with buttons to open each project's details |
| `/settings` | Displays your current Runtime settings and defaults |
| `/refresh` | Rebuilds the Inferred part of your Profile from GitHub on demand (runs weekly automatically) |
| `/run` | Starts a Digest Run right away (in addition to the daily scheduled Digest) |
| *Plain-language message* | Opens a **Conversation** to ask about your Profile, settings, or recent Digests, or request edits via **Proposed changes** |

## Capabilities Guide

### 1. Profile & Project Details

Send `/profile` to view everything HN Scout knows about you: your **Stated part** (*Interests*, *Skip topics*, and *Things to learn*) alongside your **Inferred projects** from GitHub. Any field you corrected in chat is marked with a `✏️` icon and preserved across weekly rebuilds.

![HN Scout /profile output in Telegram](docs/guide/profile.png)

Tap any project button below `/profile` to inspect its full inferred card: **Summary**, **Stack**, **Top dependencies** (with pinned versions), **Current focus** from recent commits, and active **Corrections**.

![HN Scout project detail card in Telegram](docs/guide/project-detail.png)

### 2. Daily Digest

Each day at your configured digest time (or whenever you send `/run`), HN Scout delivers up to five matched **Items** across four **Output types**:

- **Worth reading** — A story tied directly to one of your stated interests
- **TLDR lesson** — A practical takeaway applied to one of your projects
- **Improvement** — A concrete change suggested for one of your repos
- **Playground project** — A small hands-on prototype idea combining an article with your stack

Every item includes a *Why you* explanation and direct links to the article and Hacker News discussion.

![HN Scout daily Digest items 1 to 3 in Telegram](docs/guide/digest.png)

### 3. Inline Reactions & Learning

Every Digest comes with an inline keyboard of one numbered row per Item (`1 👍 · 1 👎 · 1 More`), so you can give one-tap **Reactions**. Tapping `👎` swaps that row for an optional reason (`off-topic`, `generic`, `wrong`, `knew it`, or `↩` for none). Your latest tap on an Item wins. Reactions are stored as **Feedback examples** to sharpen matching in future Runs.

![HN Scout Digest item 5 and inline Reaction keyboard in Telegram](docs/guide/reactions.png)

### 4. GitHub Issue Proposals

When `GITHUB_ISSUES_TOKEN` is configured, *Improvement* items get an extra `Issue` button in their keyboard row (or you can ask in chat, e.g. `"make an issue from #3 today"`). HN Scout drafts an **Issue proposal** showing the target repo, title, and body—you can review, revise in chat, or apply it to open the GitHub issue directly. Proposals can be drafted from Digests up to 90 days old, and each Item gets at most one issue: once it is created, the Item's button links to it.

![Applied Issue proposal in Telegram](docs/guide/issue-proposal.png)

### 5. Runtime Settings & Conversation

Send `/settings` to inspect your active **Runtime settings** (`digest time`, `time zone`, `repos`, `activeWithinMonths`, `includeForks`, `exclude`, and `alertMinSeverity`).

![HN Scout /settings output in Telegram](docs/guide/settings.png)

To change any Runtime setting, edit your Stated part, or add a project **Correction**, write to the bot in plain language (for example, `"send the digest at 08:30"` or `"skip crypto"`). Nothing is modified until you confirm: the bot always shows a before/after **Proposed change** with **Apply**, **Change**, and **Cancel** buttons.

### 6. Urgent Security Alerts

On every 15-minute **Tick**, HN Scout checks **Watched dependencies** (direct dependencies with known versions across your selected repos) against OSV, falling back to the GitHub Advisory Database when OSV is unavailable. When a new advisory at or above your `alertMinSeverity` (default `high`; set it to `critical` to hear only about critical ones) matches a version you actually use, it sends an out-of-band **Urgent alert** with the package, affected repo and lockfile, fixed version, and advisory links.

![HN Scout Urgent security alert in Telegram](docs/guide/urgent-alert.png)

## Development

Requires Bun (version in `package.json` `packageManager`) and Node (`.node-version`).

```sh
bun install
bun run lint       # Biome lint + format check
bun run fix        # apply Biome fixes and formatting
bun run typecheck  # tsc
bun run test       # bun test
bun run build      # eve build
bun run check      # Setup check against your env (the Vercel build runs it before eve build)
```

## Deploy your own

[`docs/self-hosting.md`](docs/self-hosting.md) goes from a fork to your first Digest on Vercel Hobby:
the bot, the GitHub tokens, a model key, Upstash, the deploy (the build runs a Setup check first) and
`bun run setup:telegram <production-url>` for the webhook and command menu.

## Run it locally

```sh
cp .env.example .env.local   # fill in the required values
bun run dev                  # eve dev
curl -X POST localhost:2000/eve/v1/dev/schedules/tick   # eve dev never fires schedules on its own
```

The tick starts today's Run once the digest time has passed. To get a Digest right away, set
`DIGEST_TIME` to a time already past. Telegram commands need the webhook pointed at a public URL
(`bun run setup:telegram <url>`).

`eve dev` doesn't register standalone `"use workflow"` functions, so the daily Run and the Profile
build fail to start there ("'start' received an invalid workflow function"). To test them locally,
run the production build instead, which also fires the cron schedules:

```sh
bun run build && bun --env-file=.env.local run start --port 2000   # pass the env file explicitly
cloudflared tunnel --url http://127.0.0.1:2000   # public URL for the Telegram webhook
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, test and `eve build` on every PR and on `main`.
Renovate updates dependencies monthly and pins GitHub Actions to commit SHAs.
