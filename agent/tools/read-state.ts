// Read-only view of what the bot knows, for the Conversation's questions (PRD section 5): the
// Profile, Runtime settings, recent Digests, the change log and open Proposed changes.
import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/config";
import { feedbackFor } from "../lib/feedback";
import { loadLayers, mergeProfile, PK } from "../lib/profile";
import { openProposals } from "../lib/proposals";
import { K } from "../lib/runs";
import { kv } from "../lib/store";
import { localTime } from "../lib/time";

const PARTS = ["profile", "settings", "digests", "changelog", "proposals"] as const;

export default defineTool({
  description:
    "Read the Owner's Profile (Stated part, projects with Corrections marked), Runtime settings, recent Digests and their Items (with the Owner's Reaction and any filed issue), the log of applied changes (for undo), and open Proposed changes.",
  inputSchema: z.object({ parts: z.array(z.enum(PARTS)).min(1) }),
  async execute({ parts }) {
    const store = kv();
    const config = await loadConfig(store);
    const out: Record<string, unknown> = {};
    const fmt = (ms: number) => {
      const t = localTime(ms, config.timeZone);
      return `${t.weekday} ${t.date} ${t.hhmm}`;
    };
    if (parts.includes("profile")) {
      const layers = await loadLayers(store);
      const p = mergeProfile(layers);
      out.profile = {
        stated: {
          interests: p.stated.interests,
          skipTopics: p.stated.skipTopics,
          thingsToLearn: p.stated.thingsToLearn,
        },
        builtAt: p.builtAt ? fmt(p.builtAt) : "never: no Profile yet",
        projects: p.projects.map((x) => ({ ...x, dependencies: x.dependencies.slice(0, 25) })),
        dormantCorrections: Object.values(layers.corrections)
          .filter((c) => c.dormant)
          .map((c) => ({ repo: c.repo, field: c.field, value: c.value })),
      };
    }
    if (parts.includes("settings")) {
      out.settings = {
        values: config.settings,
        setByOwner: config.setByOwner,
        defaults: config.defaults,
      };
    }
    if (parts.includes("digests")) {
      const runs = await store.lrange<{ runId: string; status: string }>(K.runs, 0, 20);
      const sent = runs.filter((r) => r.status === "sent" || r.status === "capped").slice(0, 5);
      out.digests = await Promise.all(
        sent.map(async (r) => {
          const d = await store.get<{ kind: string; sentAt: number; items: { hnId: number }[] }>(
            `digest:${r.runId}`,
          );
          if (!d) return { runId: r.runId, items: "expired" };
          const fb = await feedbackFor(
            store,
            d.items.map((it) => it.hnId),
          );
          const items = d.items.map((it, i) => {
            const f = fb.get(it.hnId);
            return {
              number: i + 1,
              ...it,
              ...(f ? { reaction: f.reaction, reason: f.reason, issue: f.issue } : {}),
            };
          });
          return { kind: d.kind, sentAt: fmt(d.sentAt), items };
        }),
      );
    }
    if (parts.includes("changelog")) {
      out.changelog = (await store.lrange<{ appliedAt: number }>(PK.log, 0, 49)).map((e) => ({
        ...e,
        appliedAt: fmt(e.appliedAt),
      }));
    }
    if (parts.includes("proposals")) {
      out.proposals = (await openProposals(store)).map((p) => ({
        id: p.id,
        kind: p.kind,
        changes: p.display,
        createdAt: fmt(p.createdAt),
      }));
    }
    return out;
  },
});
