// The Profile (PRD section 1): three layers with one owner each. The Stated part and Corrections are
// the Owner's, written only by an applied Proposed change; the Inferred part is the Profile builder's,
// replaced in full by every rebuild. Matching sees Corrections in place of inferred values (ADR 0003).
import { type Dep, depLabel } from "./deps";
import type { Kv } from "./store";
import { escapeHtml, packBlocks } from "./telegram";

export const PK = {
  stated: "profile:stated",
  inferred: "profile:inferred",
  corrections: "profile:corrections", // hash, field `<repo>:<field>`
  log: "profile:log", // applied Proposed changes, newest first, 50 kept
} as const;

export type StatedField = "interests" | "skipTopics" | "thingsToLearn";
export const STATED_FIELDS: readonly StatedField[] = ["interests", "skipTopics", "thingsToLearn"];
export const STATED_LABEL: Record<StatedField, string> = {
  interests: "Interests",
  skipTopics: "Skip topics",
  thingsToLearn: "Things to learn",
};
export const STATED_MAX = 1500;

export type Stated = Record<StatedField, string> & { updatedAt?: number };
export const EMPTY_STATED: Stated = { interests: "", skipTopics: "", thingsToLearn: "" };

export type InferredProject = {
  name: string;
  summary: string;
  stack: string[];
  dependencies: Dep[];
  focus: string;
};
export type Inferred = { handle: string; projects: InferredProject[]; builtAt: number };

export type CorrectionField = "summary" | "stack" | "focus";
export const CORRECTION_FIELDS: readonly CorrectionField[] = ["summary", "stack", "focus"];
export const FIELD_LABEL: Record<CorrectionField, string> = {
  summary: "summary",
  stack: "stack",
  focus: "current focus",
};
export type FieldValue = string | string[];

export type Correction = {
  repo: string;
  field: CorrectionField;
  value: FieldValue;
  /** The inferred value it replaced: a rebuild that infers something else asks Keep mine / Use inferred. */
  inferredValue: FieldValue;
  /** Its repo left the selection: kept, hidden, back if the repo returns. */
  dormant: boolean;
  createdAt: number;
};

export const correctionKey = (repo: string, field: CorrectionField) => `${repo}:${field}`;

/** A project as matching and /profile see it: Corrections applied, dependencies as labels. */
export type Project = {
  name: string;
  summary: string;
  stack: string[];
  dependencies: string[];
  focus: string;
  corrected: CorrectionField[];
};

export type Profile = {
  handle: string;
  projects: Project[];
  stated: Stated;
  builtAt: number | null;
};

export type Layers = {
  stated: Stated;
  inferred: Inferred | null;
  corrections: Record<string, Correction>;
};

export async function loadLayers(store: Kv): Promise<Layers> {
  const [stated, inferred, corrections] = await Promise.all([
    store.get<Stated>(PK.stated),
    store.get<Inferred>(PK.inferred),
    store.hgetall<Correction>(PK.corrections),
  ]);
  return { stated: { ...EMPTY_STATED, ...stated }, inferred, corrections };
}

export const sameValue = (a: FieldValue | undefined, b: FieldValue | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function mergeProfile(l: Layers): Profile {
  const projects = (l.inferred?.projects ?? []).map((p): Project => {
    const out: Project = {
      name: p.name,
      summary: p.summary,
      stack: p.stack,
      dependencies: p.dependencies.map(depLabel),
      focus: p.focus,
      corrected: [],
    };
    for (const field of CORRECTION_FIELDS) {
      const c = l.corrections[correctionKey(p.name, field)];
      if (!c || c.dormant) continue;
      if (field === "stack") out.stack = Array.isArray(c.value) ? c.value : [c.value];
      else out[field] = Array.isArray(c.value) ? c.value.join(", ") : c.value;
      out.corrected.push(field);
    }
    return out;
  });
  return {
    handle: l.inferred?.handle ?? "",
    projects,
    stated: l.stated,
    builtAt: l.inferred?.builtAt ?? null,
  };
}

/** The Profile a Run reads once when it starts. Empty projects until the first build. */
export async function loadProfile(store: Kv): Promise<Profile> {
  return mergeProfile(await loadLayers(store));
}

const MAX_DEPS_IN_PROMPT = 30;

export function profileText(p: Profile): string {
  const projects = p.projects
    .map((x) => {
      const deps = x.dependencies.slice(0, MAX_DEPS_IN_PROMPT);
      const more = x.dependencies.length - deps.length;
      return `### ${x.name}\n${x.summary}\n- Stack: ${x.stack.join(", ")}\n- Dependencies: ${deps.join(", ") || "none"}${more > 0 ? ` (+${more} more)` : ""}\n- Current focus: ${x.focus}`;
    })
    .join("\n\n");
  const stated = [
    `Interests: ${p.stated.interests || "(none given)"}`,
    `Skip topics: ${p.stated.skipTopics || "(none)"}`,
    `Things to learn: ${p.stated.thingsToLearn || "(none given)"}`,
  ].join("\n");
  return `## Projects\n\n${projects || "(none yet)"}\n\n## Stated\n\n${stated}`;
}

const pen = (p: Project, f: CorrectionField) => (p.corrected.includes(f) ? " ✏️" : "");

export type Keyboard = { text: string; callback_data: string }[][];

/** `/profile`: the Stated part in full, one line per project, and a detail button per project. */
export function renderProfile(p: Profile): { texts: string[]; keyboard: Keyboard } {
  const stated = STATED_FIELDS.map(
    (f) => `<b>${STATED_LABEL[f]}</b>\n${escapeHtml(p.stated[f]) || "<i>(empty)</i>"}`,
  );
  const lines = p.projects.map(
    (x) =>
      `• <b>${escapeHtml(x.name)}</b> · ${escapeHtml(x.stack.slice(0, 5).join(", "))}${pen(x, "stack")} · ${escapeHtml(x.focus)}${pen(x, "focus")}`,
  );
  // Project lines are grouped so a long list splits between lines, never inside a tag.
  const groups: string[] = [];
  for (const line of lines) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.length + line.length + 1 <= 3500)
      groups[groups.length - 1] = `${last}\n${line}`;
    else groups.push(line);
  }
  const header = p.projects.length
    ? `<b>Projects</b> (from github.com/${escapeHtml(p.handle)})`
    : "<b>Projects</b>\n<i>none yet: send /start or /refresh to build them</i>";
  const projects = groups.length ? [`${header}\n${groups[0]}`, ...groups.slice(1)] : [header];
  const blocks = [
    "<b>Your profile</b>",
    ...stated,
    ...projects,
    "<i>Tell me in plain words what to change. ✏️ marks a field you corrected.</i>",
  ];
  // callback_data is capped at 64 bytes and repo names can be 100 characters, so buttons carry an index.
  const keyboard: Keyboard = [];
  p.projects.forEach((x, i) => {
    const button = { text: x.name.slice(0, 40), callback_data: `pd:${i}` };
    const row = keyboard[keyboard.length - 1];
    if (row && row.length < 2) row.push(button);
    else keyboard.push([button]);
  });
  return { texts: packBlocks(blocks), keyboard };
}

export function renderProject(x: Project): string {
  const deps = x.dependencies.slice(0, 15);
  return [
    `<b>${escapeHtml(x.name)}</b>`,
    `<b>Summary${pen(x, "summary")}</b>\n${escapeHtml(x.summary)}`,
    `<b>Stack${pen(x, "stack")}</b>\n${escapeHtml(x.stack.join(", ")) || "<i>(none)</i>"}`,
    `<b>Top dependencies</b>\n${escapeHtml(deps.join(", ")) || "<i>(none found)</i>"}${x.dependencies.length > deps.length ? ` (+${x.dependencies.length - deps.length} more)` : ""}`,
    `<b>Current focus${pen(x, "focus")}</b>\n${escapeHtml(x.focus)}`,
    x.corrected.length
      ? `<i>Corrected by you: ${x.corrected.map((f) => FIELD_LABEL[f]).join(", ")}</i>`
      : "<i>No corrections.</i>",
  ].join("\n\n");
}
