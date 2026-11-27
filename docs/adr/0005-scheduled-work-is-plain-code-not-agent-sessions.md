# Scheduled work is plain code, not agent sessions

The 15-minute Tick, the daily-run and profile-build workflows, and Urgent alerts are plain TypeScript. They never start an eve agent session. They send to Telegram through our own `lib/telegram.ts`, which calls the Bot API directly, never eve's `to(telegram, …).send`. Deep matches are `"use step"` calls inside a standalone `"use workflow"` function in `agent/lib/`, started with `start()`. They are not subagent calls. Only the Telegram conversation uses agent sessions.

Every eve session is a Vercel Workflow run, billed in Workflow events (about 3 per run plus 3 per step). If the Tick started a session on each of its 2,880 runs a month, it would cost 17K–52K events against Vercel Hobby's 50K allowance. Running out pauses the feature for about 30 days, and the Digest stops with it. This failure is silent: the design looks fine until the allowance is gone. A workflow without a session costs only its steps, about 50 events per daily Run. Subagents were never an option from plain code anyway, because eve gives schedule and channel handlers no way to call one.

## Considered Options

- **Agent session per Tick or per Digest** (`to(telegram, …).send`, a deep-matcher subagent): the most eve-idiomatic, but it uses up the Hobby event allowance, and subagents can't be reached from a schedule handler.
- **Plain `generateText` calls in one function, no workflow**: no events at all, and it fits in 300 s (the prototype's fetches took 20–23 s). But a failure redoes every deep match, and nothing is durable. It is kept as the fallback if eve drops the undocumented workflow pattern.

## Consequences

- The standalone-workflow pattern is not in eve's docs, so it was confirmed by the whole-system prototype with `eve build` and `eve dev`. The workflow must be a named export, and an `agent/workflows/` directory is ignored. Pin eve and run `eve build` in CI.
- eve's Telegram helpers (HTML `parse_mode`, splitting, keyboards) are not used on these paths. `lib/telegram.ts` owns escaping and the 4,096-character split.
- eve's hooks see only agent-loop model calls, so the Cost cap is enforced in the provider layer for pipeline calls, and through hooks only for the `agent` slot.
- Real events per Tick and per Run are measured on the first Hobby deploy.
