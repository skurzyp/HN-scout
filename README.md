# HN-scout

## Development

Requires Bun (version in `package.json` `packageManager`) and Node (`.node-version`).

```sh
bun install
bun run lint       # Biome lint + format check
bun run fix        # apply Biome fixes and formatting
bun run typecheck  # tsc
bun run test       # bun test
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck and test on every PR and on `main`.
Renovate updates dependencies monthly and pins GitHub Actions to commit SHAs.
