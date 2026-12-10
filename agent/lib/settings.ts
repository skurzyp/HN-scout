// Runtime settings (PRD section 5): each takes its default from env until the Owner sets it through an
// applied Proposed change. Upstash keeps only the values the Owner set, in the `settings` hash.
import type { Kv } from "./store";
import { isHhmm, isValidTimeZone } from "./time";

export type Severity = "high" | "critical";

export type Settings = {
  digestTime: string;
  timeZone: string;
  repos: "all" | string[];
  activeWithinMonths: number;
  includeForks: boolean;
  exclude: string[];
  alertMinSeverity: Severity;
};

export type SettingKey = keyof Settings;

export const SETTING_KEYS: readonly SettingKey[] = [
  "digestTime",
  "timeZone",
  "repos",
  "activeWithinMonths",
  "includeForks",
  "exclude",
  "alertMinSeverity",
];

/** Applying a change to one of these starts a Profile rebuild, so the Profile follows the selection. */
export const REBUILD_KEYS: ReadonlySet<SettingKey> = new Set([
  "repos",
  "activeWithinMonths",
  "includeForks",
  "exclude",
]);

export const SETTING_LABEL: Record<SettingKey, string> = {
  digestTime: "digest time",
  timeZone: "time zone",
  repos: "repos",
  activeWithinMonths: "activeWithinMonths",
  includeForks: "includeForks",
  exclude: "exclude",
  alertMinSeverity: "alertMinSeverity",
};

export const SETTINGS_KEY = "settings";

const list = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Parses one setting from text (env or the agent). Repo existence is checked separately, because it
 * needs GitHub (`proposals.ts`).
 */
export function parseSetting<K extends SettingKey>(
  key: K,
  raw: string,
): { value: Settings[K] } | { error: string } {
  const v = raw.trim();
  const ok = (value: unknown) => ({ value: value as Settings[K] });
  switch (key) {
    case "digestTime":
      return isHhmm(v) ? ok(v) : { error: `digest time must be HH:MM (24 h), got "${v}"` };
    case "timeZone":
      return v && isValidTimeZone(v) ? ok(v) : { error: `"${v}" is not an IANA time zone` };
    case "repos":
      if (v === "" || v.toLowerCase() === "all") return ok("all");
      return ok(list(v));
    case "activeWithinMonths": {
      const n = Number(v);
      return Number.isInteger(n) && n > 0
        ? ok(n)
        : { error: "activeWithinMonths must be a positive whole number" };
    }
    case "includeForks":
      if (v === "true" || v === "false") return ok(v === "true");
      return { error: "includeForks must be true or false" };
    case "exclude":
      return ok(list(v));
    case "alertMinSeverity":
      return v === "high" || v === "critical"
        ? ok(v)
        : { error: "alertMinSeverity must be high or critical" };
    default:
      return { error: `unknown setting ${key}` };
  }
}

const ENV_NAME: Record<SettingKey, string> = {
  digestTime: "DIGEST_TIME",
  timeZone: "TIME_ZONE",
  repos: "REPOS",
  activeWithinMonths: "ACTIVE_WITHIN_MONTHS",
  includeForks: "INCLUDE_FORKS",
  exclude: "EXCLUDE",
  alertMinSeverity: "ALERT_MIN_SEVERITY",
};

const ENV_DEFAULT: Record<SettingKey, string> = {
  digestTime: "07:00",
  timeZone: "",
  repos: "all",
  activeWithinMonths: "12",
  includeForks: "false",
  exclude: "",
  alertMinSeverity: "high",
};

/** The defaults from env. TIME_ZONE has none: it is required at setup. */
export function settingsFromEnv(env: Record<string, string | undefined>, problems: string[]) {
  const out = {} as Record<SettingKey, unknown>;
  for (const key of SETTING_KEYS) {
    const name = ENV_NAME[key];
    const raw = env[name] || ENV_DEFAULT[key];
    if (key === "timeZone" && !raw) {
      problems.push("TIME_ZONE is required");
      out[key] = "";
      continue;
    }
    const r = parseSetting(key, raw);
    if ("error" in r) problems.push(`${name}: ${r.error}`);
    // A bad value fails readConfig, so what is stored here on error never gets used.
    out[key] = "error" in r ? raw : r.value;
  }
  return out as Settings;
}

export type EffectiveSettings = { values: Settings; setByOwner: SettingKey[] };

export async function loadSettings(store: Kv, defaults: Settings): Promise<EffectiveSettings> {
  const set = await store.hgetall<unknown>(SETTINGS_KEY);
  const values = { ...defaults };
  const setByOwner: SettingKey[] = [];
  for (const key of SETTING_KEYS) {
    if (set[key] === undefined || set[key] === null) continue;
    (values as Record<SettingKey, unknown>)[key] = set[key];
    setByOwner.push(key);
  }
  return { values, setByOwner };
}

export function formatSetting(key: SettingKey, value: unknown): string {
  if (value === undefined || value === null) return "(default)";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "(none)";
  if (key === "activeWithinMonths") return `${value} months`;
  return String(value);
}

/** The `/settings` reply: every value, and whether it is the default or set by the Owner. */
export function settingsText(eff: EffectiveSettings): string {
  const lines = SETTING_KEYS.map((key) => {
    const mark = eff.setByOwner.includes(key) ? "set by you" : "default";
    return `• ${SETTING_LABEL[key]}: ${formatSetting(key, eff.values[key])} (${mark})`;
  });
  return [
    "Runtime settings",
    ...lines,
    "",
    'Ask me to change one ("send the digest at 08:30"), or "reset <setting>" to go back to the default.',
  ].join("\n");
}
