// PROTOTYPE, throwaway. The agent's only write path (PRD section 5): it creates a Proposed change
// and posts it with buttons. Applying happens only in onCallbackQuery.
import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Propose a change to the Owner's Profile or Runtime settings. Shows before/after with Apply/Change/Cancel; nothing changes until the Owner taps Apply.",
  inputSchema: z.object({
    kind: z.enum(["stated", "correction", "setting", "issue_draft"]),
    after: z.record(z.string(), z.unknown()),
  }),
  async execute({ kind, after }) {
    // Real app: proposals.propose(store, ...) + Bot API sendMessage with reply_markup.
    return { proposed: true, kind, fields: Object.keys(after) };
  },
});
