// The agent's only write path (PRD section 5): it creates a Proposed change and shows it with
// ✅ Apply · ✏️ Change · ✖️ Cancel. Nothing changes until the Owner taps Apply.
import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/config";
import { listRepos } from "../lib/github";
import {
  CORRECTION_FIELDS,
  type CorrectionField,
  STATED_FIELDS,
  type StatedField,
} from "../lib/profile";
import { postProposal, propose, type Target } from "../lib/proposals";
import { parseSetting, SETTING_KEYS, type SettingKey } from "../lib/settings";
import { kv } from "../lib/store";

const FIELDS = [...STATED_FIELDS, ...SETTING_KEYS, ...CORRECTION_FIELDS] as [string, ...string[]];

export default defineTool({
  description: `Propose a change to the Owner's Stated part, a project Correction or a Runtime setting. The Owner sees before → after with Apply / Change / Cancel buttons; nothing changes until they tap Apply. One call covers one kind (Stated part, Corrections, or settings), with one or more fields.
Fields:
- interests, skipTopics, thingsToLearn: the full new text of that Stated field (max 1,500 characters each; to add, include the existing text). null clears it.
- digestTime (HH:MM), timeZone (IANA, e.g. Europe/Warsaw), repos ("all" or comma-separated repo names), activeWithinMonths (whole number), includeForks (true/false), exclude (comma-separated repo names), alertMinSeverity (high or critical). null resets the setting to its default.
- summary, stack (comma-separated), focus: a Correction of one project's inferred field; set repo to the project name. null removes the Correction so the inferred value applies again.
Pass revise with a proposal id when the Owner is changing that open proposal (✏️ Change): it is edited in place.`,
  inputSchema: z.object({
    changes: z
      .array(
        z.object({
          field: z.enum(FIELDS),
          repo: z.string().optional().describe("project name; only for summary, stack and focus"),
          value: z.string().nullable(),
        }),
      )
      .min(1),
    revise: z.string().optional().describe("id of the open proposal being changed"),
  }),
  async execute({ changes, revise }) {
    const store = kv();
    const config = await loadConfig(store);
    const errors: string[] = [];
    const parsed: { target: Target; after: unknown }[] = [];
    for (const c of changes) {
      if ((STATED_FIELDS as readonly string[]).includes(c.field)) {
        parsed.push({
          target: { layer: "stated", field: c.field as StatedField },
          after: c.value ?? "",
        });
      } else if ((SETTING_KEYS as readonly string[]).includes(c.field)) {
        const key = c.field as SettingKey;
        if (c.value === null) {
          parsed.push({ target: { layer: "setting", key }, after: null });
          continue;
        }
        const r = parseSetting(key, c.value);
        if ("error" in r) errors.push(r.error);
        else parsed.push({ target: { layer: "setting", key }, after: r.value });
      } else {
        if (!c.repo) {
          errors.push(`${c.field} is a project Correction: give repo`);
          continue;
        }
        const field = c.field as CorrectionField;
        const after =
          c.value === null
            ? null
            : field === "stack"
              ? c.value
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : c.value.trim();
        parsed.push({ target: { layer: "correction", repo: c.repo, field }, after });
      }
    }
    if (errors.length) return { ok: false, error: errors.join("; ") };
    const res = await propose(
      store,
      config,
      parsed,
      {
        now: Date.now(),
        knownRepos: async () =>
          (await listRepos(config.githubHandle, config.githubReadToken)).map((r) => r.name),
      },
      revise,
    );
    if ("error" in res) return { ok: false, error: res.error };
    await postProposal(store, res.proposal, res.replaced);
    return {
      ok: true,
      id: res.proposal.id,
      shown: res.proposal.display,
      note: "The Owner now sees this proposal with its buttons. Don't repeat it; nothing changes until they tap Apply.",
    };
  },
});
