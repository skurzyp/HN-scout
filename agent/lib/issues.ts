// Issue proposals (PRD section 6): an Improvement Item becomes a GitHub issue, created only after
// the Owner taps Apply. A Proposed change of kind `issue`, one open per Item. The draft is one
// plain-code call on the `agent` slot's model with no agent session (ADR 0005).
import { z } from "zod";
import { ensureSnapshot, type Snapshot } from "./article";
import type { Config } from "./config";
import { CostCapReached, CostLedger } from "./cost";
import { applyTap, feedbackFor, feedbackItem, type IssueRef, saveFeedback } from "./feedback";
import { createIssue, issuesEnabled, issuesLink, repoProblem } from "./github-issues";
import { structured } from "./llm";
import type { Item } from "./matching";
import { loadProfile, type Project } from "./profile";
import {
  getProposal,
  type IssueDraft,
  newId,
  PKEY,
  type Proposal,
  postProposal,
  saveProposal,
  TTL,
} from "./proposals";
import { type DigestItem, recordTap, storyOf } from "./reactions";
import type { Kv } from "./store";
import { escapeHtml, sendHtml, sendText } from "./telegram";
import { DAY, MINUTE } from "./time";

export const TITLE_MAX = 256; // GitHub's limit
export const BODY_MAX = 4000; // so the proposal fits one Telegram message
const DRAFT_TITLE_MAX = 80;

const DraftSchema = z.object({
  title: z.string().describe("imperative, at most 80 characters"),
  what: z.string().describe("the suggestion, 2-4 sentences"),
  why_repo: z
    .string()
    .describe("why it fits this repo, grounded in its summary, stack and current focus"),
  first_steps: z.array(z.string()).describe("2-4 concrete first steps"),
});

export function issueBody(item: Item, d: z.infer<typeof DraftSchema>): string {
  const steps = d.first_steps.slice(0, 4).map((s) => `- [ ] ${s}`);
  const source = [
    ...(item.url ? [`- Article: ${item.url}`] : []),
    `- HN discussion: https://news.ycombinator.com/item?id=${item.hnId}`,
  ];
  return [
    `## What\n\n${d.what}`,
    `## Why this repo\n\n${d.why_repo}`,
    `## First steps\n\n${steps.join("\n")}`,
    `## Source\n\n${source.join("\n")}`,
    "---\n_Proposed by HN Scout_",
  ].join("\n\n");
}

function draftPrompt(item: Item, snap: Snapshot, project: Project | undefined, condense: boolean) {
  const system = `You draft a GitHub issue from one HN Scout Improvement Item, for the Owner's own repo.
Write it as the Owner would file it for themselves: concrete, specific to this repo, no filler.
Title: imperative mood, at most ${DRAFT_TITLE_MAX} characters, no trailing period.
Say only what the article, the comments and the repo facts support; no invented versions or APIs.${condense ? "\nThe last draft was too long: keep every part short, under 2,500 characters in all." : ""}`;
  const repo = project
    ? `Repo ${project.name}\nSummary: ${project.summary}\nStack: ${project.stack.join(", ")}\nCurrent focus: ${project.focus}\nDependencies: ${project.dependencies.slice(0, 25).join(", ") || "none"}`
    : `Repo ${item.target} (no longer in the Profile; judge from the Item)`;
  const prompt = `${repo}

Item: ${item.title}
${item.body}
Why the Owner: ${item.why}

Article text${snap.basedOn === "discussion" ? " (partial or missing)" : ""}:
${snap.article.slice(0, 12_000) || "(unavailable)"}

Top comments:
${
  snap.comments
    .slice(0, 5)
    .map((c, i) => `${i + 1}. ${c}`)
    .join("\n") || "(none)"
}`;
  return { system, prompt };
}

/** Why `repo` can't take the issue, or null: in the current selection, public, open, issues on. */
async function checkRepo(store: Kv, config: Config, repo: string): Promise<string | null> {
  const projects = (await loadProfile(store)).projects.map((p) => p.name);
  if (!projects.includes(repo))
    return `${repo} is not in your current repo selection (${projects.join(", ") || "none"})`;
  return repoProblem(config.githubHandle, repo);
}

export function draftProblems(title: string, body: string): string[] {
  const out: string[] = [];
  if (!title.trim()) out.push("the title is empty");
  if (title.length > TITLE_MAX)
    out.push(`the title is ${title.length} characters; GitHub allows ${TITLE_MAX}`);
  if (body.length > BODY_MAX)
    out.push(`the body is ${body.length} characters; condense it to at most ${BODY_MAX}`);
  return out;
}

export type StartResult =
  | { result: "proposed"; proposal: Proposal; replaced: Proposal | null }
  | { result: "exists"; issue: IssueRef }
  | { result: "refused"; message: string };

/**
 * Drafts an Issue proposal for an Item (an Issue tap or a Conversation request). An Item that
 * already has an issue shows that issue instead; a new draft replaces the Item's open one.
 */
export async function startIssue(
  store: Kv,
  config: Config,
  d: DigestItem,
  now: number,
): Promise<StartResult> {
  if (d.item.outputType !== "improvement")
    return { result: "refused", message: "Issue proposals are only for Improvement Items." };
  if (now - d.digest.sentAt > 90 * DAY) return { result: "refused", message: "Too old to draft." };
  const existing = (await feedbackFor(store, [d.item.hnId])).get(d.item.hnId)?.issue;
  if (existing) return { result: "exists", issue: existing };
  if (!issuesEnabled())
    return {
      result: "refused",
      message: "Issue proposals are off: GITHUB_ISSUES_TOKEN is not set.",
    };
  const ledger = new CostLedger(store, config.costCapUsd, config.timeZone);
  const capLine = `Daily cost cap ($${config.costCapUsd.toFixed(2)}) reached; I'll draft again after midnight.`;
  if (!(await ledger.canSpend())) return { result: "refused", message: capLine };

  const snap = await ensureSnapshot(store, storyOf(d.item));
  const project = (await loadProfile(store)).projects.find((p) => p.name === d.item.target);
  let title = "";
  let body = "";
  try {
    for (const condense of [false, true]) {
      const res = await structured({
        config,
        ledger,
        slot: "agent",
        schema: DraftSchema,
        name: "issue_draft",
        ...draftPrompt(d.item, snap, project, condense),
      });
      title = res.output.title.trim().slice(0, TITLE_MAX);
      body = issueBody(d.item, res.output);
      if (body.length <= BODY_MAX) break;
    }
  } catch (e) {
    if (e instanceof CostCapReached) return { result: "refused", message: capLine };
    throw e;
  }
  const problem = [
    ...draftProblems(title, body),
    ...[await checkRepo(store, config, d.item.target)].filter((x): x is string => !!x),
  ].join("; ");
  const draft: IssueDraft = {
    hnId: d.item.hnId,
    runId: d.runId,
    index: d.index,
    repo: d.item.target,
    title,
    body,
    ...(problem ? { problem } : {}),
  };
  return { result: "proposed", ...(await storeIssue(store, draft, now)) };
}

async function storeIssue(store: Kv, draft: IssueDraft, now: number, inPlace?: Proposal) {
  const openKey = PKEY.open(`issue:${draft.hnId}`);
  const prevId = await store.get<string>(openKey);
  const prev = prevId && prevId !== inPlace?.id ? await getProposal(store, prevId) : null;
  const replaced = prev?.status === "open" ? prev : null;
  if (replaced) {
    replaced.status = "superseded";
    await saveProposal(store, replaced);
  }
  const proposal: Proposal = {
    id: inPlace?.id ?? newId(),
    kind: "issue",
    changes: [],
    status: "open",
    createdAt: now,
    openKey,
    issue: draft,
    display: [{ label: "issue", before: "(none)", after: `${draft.repo}: ${draft.title}` }],
    ...(inPlace?.messageId ? { messageId: inPlace.messageId } : {}),
  };
  if (inPlace && (await store.get<string>(PKEY.editing)) === inPlace.id)
    await store.del(PKEY.editing);
  await saveProposal(store, proposal);
  await store.set(openKey, proposal.id, { px: TTL });
  return { proposal, replaced };
}

/** ✏️ Change on an Issue proposal: the agent sends the full new repo, title and body. */
export async function reviseIssue(
  store: Kv,
  config: Config,
  id: string,
  next: { repo: string; title: string; body: string },
  now: number,
): Promise<{ proposal: Proposal } | { error: string }> {
  const p = await getProposal(store, id);
  if (!p?.issue || p.status !== "open" || now - p.createdAt >= TTL)
    return { error: `Issue proposal ${id} is not open any more; ask the Owner to tap Issue again` };
  const title = next.title.trim();
  const body = next.body.trim();
  const problems = draftProblems(title, body);
  const repoIssue = await checkRepo(store, config, next.repo);
  if (repoIssue) problems.push(repoIssue);
  if (problems.length) return { error: problems.join("; ") };
  const { problem: _, refused: __, ...rest } = p.issue;
  const draft: IssueDraft = { ...rest, repo: next.repo, title, body };
  return { proposal: (await storeIssue(store, draft, now, p)).proposal };
}

export type IssueApplyResult =
  | { result: "expired" }
  | { result: "closed"; proposal: Proposal }
  | { result: "busy" }
  | { result: "created"; proposal: Proposal; issue: IssueRef; digest: DigestItem | null }
  | { result: "refused"; proposal: Proposal; reason: string }
  | { result: "unclear"; proposal: Proposal; link: string };

/**
 * Apply: an NX lock on the proposal, the repo checked again, then one create. A 4xx created
 * nothing, so the proposal stays open; a timeout, a dropped connection or a 5xx may have created
 * it anyway, so nothing retries and the proposal closes as `unclear`.
 */
export async function applyIssue(
  store: Kv,
  config: Config,
  id: string,
  now: number,
  digestItem: (runId: string, index: number) => Promise<DigestItem | null>,
): Promise<IssueApplyResult> {
  const p = await getProposal(store, id);
  if (!p?.issue || now - p.createdAt >= TTL) return { result: "expired" };
  if (p.status !== "open") return { result: "closed", proposal: p };
  if (!(await store.set(PKEY.lock(id), 1, { nx: true, px: MINUTE }))) return { result: "busy" };
  const draft = p.issue;
  const close = async (status: Proposal["status"]) => {
    p.status = status;
    await saveProposal(store, p);
    if ((await store.get<string>(p.openKey)) === p.id) await store.del(p.openKey);
    if ((await store.get<string>(PKEY.editing)) === p.id) await store.del(PKEY.editing);
  };
  try {
    const problem = await checkRepo(store, config, draft.repo);
    if (problem) {
      draft.refused = problem;
      await saveProposal(store, p);
      return { result: "refused", proposal: p, reason: problem };
    }
    const res = await createIssue(config.githubHandle, draft.repo, draft.title, draft.body);
    if (res.result === "refused") {
      draft.refused = res.reason;
      await saveProposal(store, p);
      return { result: "refused", proposal: p, reason: res.reason };
    }
    if (res.result === "unclear") {
      await close("unclear");
      return { result: "unclear", proposal: p, link: issuesLink(config.githubHandle, draft.repo) };
    }
    delete draft.refused;
    await close("applied");
    const issue: IssueRef = { repo: draft.repo, number: res.number, url: res.url };
    const d = await digestItem(draft.runId, draft.index);
    if (d) {
      // The Item's Feedback record keeps the issue; with no Reaction yet it records 👍.
      const cur = (await feedbackFor(store, [draft.hnId])).get(draft.hnId) ?? null;
      const base =
        cur ??
        applyTap(null, feedbackItem(d.item, d.runId), "issue", now, {
          profileAt: d.digest.profileAt ?? 0,
        });
      if (base) await saveFeedback(store, { ...base, issue, updatedAt: base.updatedAt });
    }
    return { result: "created", proposal: p, issue, digest: d };
  } finally {
    await store.del(PKEY.lock(id));
  }
}

/** An Issue tap or Conversation request records 👍 when the Item has no Reaction yet. */
export const recordIssueTap = (store: Kv, d: DigestItem, now: number) =>
  recordTap(store, d, "issue", now);

const escapeAttr = (t: string) => escapeHtml(t).replace(/"/g, "&quot;");
export const issueLinkHtml = (i: IssueRef) =>
  `<a href="${escapeAttr(i.url)}">#${i.number}</a> in <code>${escapeHtml(i.repo)}</code>`;

/** Shows what startIssue did, as a reply to the Digest. Returns a line for the agent. */
export async function showStart(store: Kv, d: DigestItem, res: StartResult): Promise<string> {
  const replyTo = d.digest.messageIds[d.digest.messageIds.length - 1];
  const opts = replyTo ? { replyTo } : {};
  if (res.result === "exists") {
    await sendHtml(`Already filed: ${issueLinkHtml(res.issue)}`, opts);
    return `That Item already has issue #${res.issue.number} in ${res.issue.repo}; the Owner sees its link.`;
  }
  if (res.result === "refused") {
    await sendText(res.message, opts);
    return res.message;
  }
  await postProposal(store, res.proposal, res.replaced, replyTo);
  return `Issue proposal ${res.proposal.id} is shown with its buttons${res.proposal.issue?.problem ? `, without Apply: ${res.proposal.issue.problem}` : ""}.`;
}
