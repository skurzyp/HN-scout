# HN-scout

## Development

Requires Bun (version in `package.json` `packageManager`) and Node (`.node-version`).

```sh
bun install
bun run lint       # Biome lint + format check
bun run fix        # apply Biome fixes and formatting
bun run typecheck  # tsc
bun run test       # bun test
bun run build      # eve build
```

## Run it locally

```sh
cp .env.example .env.local   # fill in the required values
bun run dev                  # eve dev
curl -X POST localhost:2000/eve/v1/dev/schedules/tick   # eve dev never fires schedules on its own
```

The tick starts today's Run once the digest time has passed. To get a Digest right away, set
`DIGEST_TIME` to a time already past. Telegram commands need the webhook pointed at a public URL;
`/run` works once deployed (stage 2).

CI (`.github/workflows/ci.yml`) runs lint, typecheck, test and `eve build` on every PR and on `main`.
Renovate updates dependencies monthly and pins GitHub Actions to commit SHAs.
