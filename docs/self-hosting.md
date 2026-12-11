# Self-hosting HN Scout

Each Owner runs their own deployment: one bot, one Telegram chat, one GitHub handle. This guide goes
from a fork to your first Digest on the Vercel Hobby plan, which is free for personal use. Plan on
about 30 minutes.

What you need before you start:

- a GitHub account (the handle whose public repos the bot learns from);
- a Telegram account;
- a Vercel account on the Hobby plan;
- a model key: OpenAI by default, or an OpenAI-compatible endpoint such as OpenRouter or Nebius;
- Bun and Node locally (versions in `package.json` and `.node-version`) to run the setup script.

Every setting lives in an env var. `.env.example` lists them all, grouped, with what is required and
what each default is. The full table is in `PRD.md`, under Self-hosting setup.

## 1. Fork the repo

Fork it on GitHub, then clone your fork and run `bun install`.

## 2. Create the Telegram bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts.
   Copy the token it gives you: that is `TELEGRAM_BOT_TOKEN`.
2. Get your numeric Telegram user id, for example from [@userinfobot](https://t.me/userinfobot).
   That is `TELEGRAM_OWNER_ID`. The bot answers this id only and stays silent to everyone else.
3. Generate the webhook secret, `TELEGRAM_WEBHOOK_SECRET_TOKEN`:

   ```sh
   openssl rand -hex 32
   ```

You don't need BotFather's `/setcommands`: `setup:telegram` (step 6) registers the command menu.

## 3. Create the GitHub tokens

Create these at GitHub → Settings → Developer settings → Fine-grained tokens.

- **`GITHUB_READ_TOKEN` (required).** Resource owner: you. Repository access: *Public repositories*.
  Permissions: *Contents: read* and *Metadata: read*. Without a token GitHub allows 60 requests an
  hour, and one Profile build of about 10 repos uses that up.
- **`GITHUB_ISSUES_TOKEN` (optional).** This turns on the Issue button on Improvement Items.
  Repository access: *All repositories*. Permissions: *Issues: read and write*. It must belong to
  `GITHUB_HANDLE`, or the Setup check fails the deploy. Leave it out and the button is hidden.

Set `GITHUB_HANDLE` to your GitHub username.

## 4. Get a model key

**OpenAI (default).** Create a key at [platform.openai.com](https://platform.openai.com/api-keys)
and set `OPENAI_API_KEY`. Every slot then runs `gpt-6-luna` at effort `low`, about $0.30 a month.
The daily Cost cap (`DAILY_COST_CAP_USD`, $0.30 by default) holds a month to about $9 whatever you
pick.

**AI Gateway.** Set `LLM_PROVIDER=gateway`. On Vercel it authenticates with OIDC, so set no key.
Leave `AI_GATEWAY_API_KEY` unset on Vercel: a non-empty key takes precedence over OIDC, even an
invalid one.

**OpenAI-compatible (OpenRouter, Nebius, others).** Set `LLM_PROVIDER=openai-compatible`,
`OPENAI_COMPATIBLE_BASE_URL` and `OPENAI_COMPATIBLE_API_KEY`, then for every slot (`FILTER`,
`DEEP_MATCH`, `PROFILE`, `AGENT`) its model, price and effort. `DEEP_MATCH` and `AGENT` also need a
context window. With OpenRouter's `openai/gpt-6-luna` everywhere, for example:

```sh
LLM_PROVIDER=openai-compatible
OPENAI_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1
OPENAI_COMPATIBLE_API_KEY=...
LLM_FILTER_MODEL=openai/gpt-6-luna
LLM_DEEP_MATCH_MODEL=openai/gpt-6-luna
LLM_PROFILE_MODEL=openai/gpt-6-luna
LLM_AGENT_MODEL=openai/gpt-6-luna
LLM_FILTER_PRICE=0.10/0.50
LLM_DEEP_MATCH_PRICE=0.10/0.50
LLM_PROFILE_PRICE=0.10/0.50
LLM_AGENT_PRICE=0.10/0.50
LLM_DEEP_MATCH_CONTEXT_WINDOW=1000000
LLM_AGENT_CONTEXT_WINDOW=1000000
LLM_AGENT_EFFORT=none
```

The recommended picks for OpenRouter and Nebius, with their prices and context windows, are in
`PRD.md` under Self-hosting setup → Recommended picks. They have not been tried with a live key yet.

## 5. Deploy on Vercel

1. **Import the fork.** In Vercel, choose *Add New → Project* and import your fork. Leave the build
   settings alone: `vercel.json` sets the build command, which runs the Setup check and then
   `eve build`.
2. **Add Upstash Redis.** In the project, open *Storage* (or the Marketplace), add *Upstash Redis*
   and connect it to the project. Its env vars (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) arrive on
   their own, and the bot reads them as they are.
3. **Fill in the rest** under *Settings → Environment Variables*, for the *Production*
   environment, from `.env.example`. The required ones:

   | Variable | From |
   | --- | --- |
   | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID`, `TELEGRAM_WEBHOOK_SECRET_TOKEN` | step 2 |
   | `GITHUB_HANDLE`, `GITHUB_READ_TOKEN` | step 3 |
   | `OPENAI_API_KEY`, or your provider's variables | step 4 |
   | `TIME_ZONE` | your IANA time zone, such as `Europe/Warsaw` (not `TZ`) |

   Optional ones keep their defaults when left out: digest time 07:00, all repos active within 12
   months, no forks, alerts from `high`. You can change those later from Telegram.
4. **Keep Deployment Protection on Standard** (*Settings → Deployment Protection*). Standard
   protects preview deployments and leaves the production alias public, which the Telegram webhook
   needs.
5. **Deploy.** The build runs the Setup check first. It checks every variable, then calls each
   service once: Telegram `getMe`, Upstash `PING`, GitHub with each token, and the model provider's
   models listing. Any problem is listed in the build log:

   - **`FAIL`** stops the deploy: a missing or malformed variable, a rejected credential (401), an
     unknown GitHub handle, or a model id that isn't in the provider's catalog. Fix it and redeploy.
     The previous deployment keeps serving meanwhile.
   - **`warn`** lets the deploy through: a service that couldn't be reached, a slot with no known
     price (the Cost cap can't count it), no issues token, or a webhook that doesn't point at this
     project yet. The webhook warning is expected on the first deploy, before step 6.

   Preview deployments (branch pushes) report failures as warnings, because the variables are
   scoped to Production.

When the deploy is live, check the health route:

```sh
curl https://<your-project>.vercel.app/eve/v1/health
```

## 6. Point Telegram at the deployment

Use the **production alias**, such as `https://hn-scout-yourname.vercel.app`, from the project's
*Domains*. Don't use a deployment URL (with a hash in it): that one changes on every deploy.

With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET_TOKEN` in a local `.env.local` or `.env` (the
same values as on Vercel), run:

```sh
bun run setup:telegram https://<your-production-alias>
```

It registers the webhook at `<alias>/eve/v1/telegram` with the secret and the `message` and
`callback_query` updates, sets the command menu, and prints `getWebhookInfo`. Re-run it whenever
the production domain changes.

## 7. Send `/start`

Telegram doesn't let a bot write first, so nothing happens until you message it. Send `/start` to
your bot. It replies with a setup summary (handle and repo counts, the model for each slot, the
Cost cap, time zone and digest time, and whether the Issue button is on). Then it builds your
Profile from your repos and asks about your interests.

The first Digest comes at the next digest time after the build. If the build finishes after
today's digest time, the first Digest comes tomorrow. Urgent alerts start as soon as the build has
found your dependencies. `/run` runs a Digest right away.

## Troubleshooting

- **The bot doesn't answer at all.** Most likely `TELEGRAM_OWNER_ID` is wrong: the bot is silent to
  every other id. Send it a message, then look at the project's runtime logs on Vercel (*Logs*) for
  `[telegram] ignored message from user <id>`. Put that id in `TELEGRAM_OWNER_ID` and redeploy.
  Hobby keeps runtime logs for only an hour, so look soon after sending.
- **Still silent.** Re-run `bun run setup:telegram` and check the printed `getWebhookInfo`: `url`
  must be the production alias, and `last_error_message` says why Telegram's calls failed. A 401
  there means the secret on Vercel differs from the one you registered. A 403 or a redirect means
  Deployment Protection covers the production alias.
- **No Digest one morning.** A failed Run retries on the next ticks, up to 3 attempts a day. After
  the third, the bot sends one line with the error, and `/run` tries again. If nothing arrives,
  check that the tick schedule is on in the project's settings.
- **A setting changed in `.env` has no effect.** Env vars only give the Runtime settings' defaults.
  Once you change a setting from Telegram, your value wins. `/settings` shows which is which, and
  "reset <setting>" goes back to the default.
- **Changing setup config** (models, keys, the Cost cap, tokens) takes a redeploy. Vercel doesn't
  redeploy when you edit a variable, so redeploy the latest deployment afterwards.

## Local development

```sh
cp .env.example .env.local   # fill in the required values
bun run dev                  # eve dev
bun run check                # the same Setup check the build runs, against your local env
```

Under `eve dev`, a bad config fails at startup with the list of problems. `eve dev` never fires
schedules on its own; trigger the tick with
`curl -X POST localhost:2000/eve/v1/dev/schedules/tick`. The README's *Run it locally* section
covers running the production build locally and a tunnel for the webhook.
