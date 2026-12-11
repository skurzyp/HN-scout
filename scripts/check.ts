// `bun run check`: the Setup check, run before `eve build` on Vercel (vercel.json). A failure stops
// the deploy and the previous deployment keeps serving. On preview builds failures only warn, so a
// branch push doesn't fail over env vars scoped to Production. Locally Bun loads .env on its own.
import { checkSetup } from "../agent/lib/setup-check";

const preview = process.env.VERCEL_ENV === "preview";
const findings = await checkSetup(process.env);
const fails = findings.filter((f) => f.level === "fail");
const warns = findings.filter((f) => f.level === "warn");

for (const f of fails) console.error(`${preview ? "warn (preview)" : "FAIL"}: ${f.message}`);
for (const f of warns) console.warn(`warn: ${f.message}`);

if (fails.length && !preview) {
  console.error(`\nSetup check failed: ${fails.length} problem(s). See docs/self-hosting.md.`);
  process.exit(1);
}
console.log(`Setup check passed${warns.length || fails.length ? " with warnings" : ""}.`);
