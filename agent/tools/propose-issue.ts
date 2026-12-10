// Issue proposals from the Conversation (PRD section 6): start one for an Improvement Item the Owner
// names, or rewrite an open one after ✏️ Change. Nothing is created until the Owner taps Apply.
import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/config";
import { recordIssueTap, reviseIssue, showStart, startIssue } from "../lib/issues";
import { postProposal } from "../lib/proposals";
import { findItem, refreshKeyboard } from "../lib/reactions";
import { kv } from "../lib/store";

export default defineTool({
  description: `Turn an Improvement Item from a stored Digest into a GitHub issue proposal, shown to the Owner with Apply / Change / Cancel. Nothing is created until they tap Apply.
- To start one: give hnId (from read-state digests). The bot drafts it itself; an Item that already has an issue shows that issue instead. Items over 90 days old can't be drafted.
- To change an open one (you are told its id): give hnId, revise, and the full new repo, title (imperative, at most 80 characters) and body (Markdown, at most 4,000 characters; keep its What / Why this repo / First steps / Source sections and the "Proposed by HN Scout" footer unless the Owner asks otherwise). If it is too long, condense it yourself; never cut it off.`,
  inputSchema: z.object({
    hnId: z.number().int(),
    revise: z.string().optional().describe("id of the open Issue proposal being changed"),
    repo: z.string().optional(),
    title: z.string().optional(),
    body: z.string().optional(),
  }),
  async execute({ hnId, revise, repo, title, body }) {
    const store = kv();
    const config = await loadConfig(store);
    const now = Date.now();
    if (revise) {
      if (!repo || !title || !body)
        return { ok: false, error: "revise needs the full repo, title and body" };
      const res = await reviseIssue(store, config, revise, { repo, title, body }, now);
      if ("error" in res) return { ok: false, error: res.error };
      await postProposal(store, res.proposal, null);
      return { ok: true, note: "The proposal message now shows the new draft. Don't repeat it." };
    }
    const d = await findItem(store, hnId);
    if (!d)
      return { ok: false, error: `No stored Digest Item with HN id ${hnId} (too old to draft?)` };
    if (d.item.outputType === "improvement") {
      const r = await recordIssueTap(store, d, now);
      if (r.changed) await refreshKeyboard(store, d.runId, d.digest);
    }
    const line = await showStart(store, d, await startIssue(store, config, d, now));
    return { ok: true, note: `${line} Don't repeat the draft.` };
  },
});
