// Proposed change (PRD section 5): the one way the bot changes anything for the Owner. The agent's
// tool and the Profile builder create them; only the Apply button (or Keep mine on a conflict) writes.
import type { Config } from "./config";
import {
  type Correction,
  type CorrectionField,
  correctionKey,
  FIELD_LABEL,
  type FieldValue,
  loadLayers,
  PK,
  STATED_LABEL,
  STATED_MAX,
  type StatedField,
  sameValue,
} from "./profile";
import {
  formatSetting,
  REBUILD_KEYS,
  SETTING_LABEL,
  SETTINGS_KEY,
  type SettingKey,
} from "./settings";
import type { Kv } from "./store";
import { botApi, escapeHtml, MAX_MESSAGE } from "./telegram";
import { DAY, MINUTE } from "./time";

export type ProposalKind = "stated" | "correction" | "setting" | "correction_conflict" | "issue";

/** An Issue proposal's draft (PRD section 6): one open per Item, keyed by its HN id. */
export type IssueDraft = {
  hnId: number;
  runId: string;
  index: number;
  repo: string;
  title: string;
  body: string;
  /** Why Apply is not offered (a repo that can't take the issue); ✏️ Change can fix it. */
  problem?: string;
  /** Why GitHub refused the last Apply (a 4xx); Apply can be tapped again. */
  refused?: string;
};
export type ProposalStatus =
  | "open"
  | "applied"
  | "cancelled"
  | "expired"
  | "superseded"
  | "unclear";

export type Target =
  | { layer: "stated"; field: StatedField }
  | { layer: "setting"; key: SettingKey }
  | { layer: "correction"; repo: string; field: CorrectionField };

/** `after: null` resets a setting to its default or removes a Correction. */
export type Change = { target: Target; before: unknown; after: unknown };

export type Proposal = {
  id: string;
  kind: ProposalKind;
  changes: Change[];
  status: ProposalStatus;
  createdAt: number;
  openKey: string;
  messageId?: number;
  /** issue only. */
  issue?: IssueDraft;
  /** correction_conflict only: the newly inferred value that Keep mine records as seen. */
  inferred?: FieldValue;
  /** Display text for each change, worked out at propose time (settings show their defaults). */
  display: { label: string; before: string; after: string }[];
};

export const TTL = DAY;
export const EDITING_TTL = 30 * MINUTE;
export const PKEY = {
  proposal: (id: string) => `proposal:${id}`,
  open: (suffix: string) => `proposal:open:${suffix}`,
  byMessage: (messageId: number | string) => `proposal:msg:${messageId}`,
  lock: (id: string) => `proposal:lock:${id}`,
  editing: "proposal:editing",
} as const;

export const newId = () => Math.random().toString(36).slice(2, 10);

export function targetLabel(t: Target): string {
  if (t.layer === "stated") return STATED_LABEL[t.field];
  if (t.layer === "setting") return SETTING_LABEL[t.key];
  return `${t.repo} ${FIELD_LABEL[t.field]}`;
}

/** The value Apply compares with "before": what the Owner's layers hold now (null = unset). */
export async function readTarget(store: Kv, t: Target): Promise<unknown> {
  if (t.layer === "stated") {
    const stated = await store.get<Record<string, string>>(PK.stated);
    return stated?.[t.field] ?? "";
  }
  if (t.layer === "setting") {
    return (await store.hgetall<unknown>(SETTINGS_KEY))[t.key] ?? null;
  }
  const c = (await store.hgetall<Correction>(PK.corrections))[correctionKey(t.repo, t.field)];
  return c && !c.dormant ? c.value : null;
}

const show = (v: unknown) =>
  v === null || v === undefined || v === ""
    ? "(empty)"
    : Array.isArray(v)
      ? v.join(", ") || "(none)"
      : String(v);

function displayFor(config: Config, t: Target, before: unknown, after: unknown, inferred: unknown) {
  if (t.layer === "setting") {
    const fmt = (v: unknown) =>
      v === null
        ? `${formatSetting(t.key, config.defaults[t.key]).replace(/^\((.*)\)$/, "$1")} (default)`
        : formatSetting(t.key, v);
    return { label: targetLabel(t), before: fmt(before), after: fmt(after) };
  }
  if (t.layer === "correction") {
    const b =
      before === null ? `${show(inferred)} (inferred)` : `${show(before)} (your correction)`;
    const a = after === null ? `${show(inferred)} (inferred)` : show(after);
    return { label: targetLabel(t), before: b, after: a };
  }
  return { label: targetLabel(t), before: show(before), after: show(after) };
}

export type ProposeDeps = { now: number; knownRepos: () => Promise<string[]> };

function kindOf(changes: { target: Target }[]): ProposalKind | null {
  const layers = new Set(changes.map((c) => c.target.layer));
  if (layers.size !== 1) return null;
  return changes[0]?.target.layer ?? null;
}

/**
 * Validates and stores a Proposed change, superseding the open one of the same kind. Returns the
 * proposal and the one it replaced, or an error the agent can act on (condense, fix a value).
 */
export async function propose(
  store: Kv,
  config: Config,
  changes: { target: Target; after: unknown }[],
  deps: ProposeDeps,
  reviseId?: string,
): Promise<{ proposal: Proposal; replaced: Proposal | null } | { error: string }> {
  if (!changes.length) return { error: "no changes given" };
  const kind = kindOf(changes);
  if (!kind)
    return {
      error: "one Proposed change covers one kind: Stated part, Corrections or settings",
    };
  const layers = await loadLayers(store);
  const problems: string[] = [];
  let repos: string[] | null = null;
  const display: Proposal["display"] = [];
  const out: Change[] = [];
  for (const c of changes) {
    const t = c.target;
    if (t.layer === "stated") {
      const text = String(c.after ?? "").trim();
      if (text.length > STATED_MAX)
        problems.push(
          `${STATED_LABEL[t.field]} is ${text.length} characters; condense it to at most ${STATED_MAX} and show it in full`,
        );
      c.after = text;
    } else if (t.layer === "setting") {
      if ((t.key === "repos" || t.key === "exclude") && Array.isArray(c.after)) {
        repos ??= await deps.knownRepos();
        const unknown = (c.after as string[]).filter((r) => !repos?.includes(r));
        if (unknown.length)
          problems.push(
            `not among github.com/${config.githubHandle}'s public repos: ${unknown.join(", ")}`,
          );
      }
    } else {
      const project = layers.inferred?.projects.find((p) => p.name === t.repo);
      if (!project) {
        problems.push(
          `"${t.repo}" is not a project in the Profile (projects: ${layers.inferred?.projects.map((p) => p.name).join(", ") || "none yet"})`,
        );
        continue;
      }
      if (c.after !== null && show(c.after) === "(empty)")
        problems.push(`${targetLabel(t)} cannot be empty; to undo a Correction, propose null`);
    }
    const before = await readTarget(store, t);
    const inferred =
      t.layer === "correction"
        ? layers.inferred?.projects.find((p) => p.name === t.repo)?.[t.field]
        : undefined;
    out.push({ target: t, before, after: c.after });
    display.push(displayFor(config, t, before, c.after, inferred));
  }
  if (problems.length) return { error: problems.join("; ") };
  if (out.every((c) => sameValue(c.before as FieldValue, c.after as FieldValue)))
    return { error: "nothing would change: every value is already as proposed" };

  const openKey = PKEY.open(kind);
  // ✏️ Change edits the same proposal (same id, same message) when the kind still matches.
  const revising = reviseId ? await getProposal(store, reviseId) : null;
  const inPlace = revising?.status === "open" && revising.kind === kind ? revising : null;
  const prevId = await store.get<string>(openKey);
  const prev = prevId && prevId !== inPlace?.id ? await getProposal(store, prevId) : null;
  const replaced = prev?.status === "open" ? prev : null;
  const proposal: Proposal = {
    id: inPlace?.id ?? newId(),
    kind,
    changes: out,
    status: "open",
    createdAt: deps.now,
    openKey,
    display,
    ...(inPlace?.messageId ? { messageId: inPlace.messageId } : {}),
  };
  if (replaced) {
    replaced.status = "superseded";
    await saveProposal(store, replaced);
  }
  if (inPlace && (await store.get<string>(PKEY.editing)) === inPlace.id)
    await store.del(PKEY.editing);
  await saveProposal(store, proposal);
  await store.set(openKey, proposal.id, { px: TTL });
  return { proposal, replaced };
}

/** A rebuild inferred a different value under a Correction: Keep mine / Use inferred. */
export async function proposeConflict(
  store: Kv,
  c: Correction,
  inferred: FieldValue,
  now: number,
): Promise<{ proposal: Proposal; replaced: Proposal | null }> {
  const openKey = PKEY.open(`correction_conflict:${correctionKey(c.repo, c.field)}`);
  const prevId = await store.get<string>(openKey);
  const replaced = prevId ? await getProposal(store, prevId) : null;
  if (replaced?.status === "open") {
    replaced.status = "superseded";
    await saveProposal(store, replaced);
  }
  const target: Target = { layer: "correction", repo: c.repo, field: c.field };
  const proposal: Proposal = {
    id: newId(),
    kind: "correction_conflict",
    changes: [{ target, before: c.value, after: null }],
    status: "open",
    createdAt: now,
    openKey,
    inferred,
    display: [
      {
        label: targetLabel(target),
        before: `your correction '${show(c.value)}'`,
        after: `newly inferred '${show(inferred)}'`,
      },
    ],
  };
  await saveProposal(store, proposal);
  await store.set(openKey, proposal.id, { px: TTL });
  return { proposal, replaced: replaced?.status === "superseded" ? replaced : null };
}

export async function getProposal(store: Kv, id: string): Promise<Proposal | null> {
  return store.get<Proposal>(PKEY.proposal(id));
}

// Kept a little past its 24 h so a late tap reads "expired" from createdAt rather than a missing key.
export async function saveProposal(store: Kv, p: Proposal) {
  await store.set(PKEY.proposal(p.id), p, { px: TTL + DAY });
}

export type ApplyResult =
  | { result: "applied"; proposal: Proposal; rebuild: boolean }
  | { result: "expired" }
  | { result: "closed"; proposal: Proposal }
  | { result: "busy" }
  | { result: "stale"; proposal: Proposal; fresh: Proposal | null; error?: string };

/**
 * Apply (or Keep mine on a conflict). Checks that every "before" is still current; if one changed
 * meanwhile it offers a fresh Proposed change instead of writing over it.
 */
export async function applyProposal(
  store: Kv,
  config: Config,
  id: string,
  action: "apply" | "keep",
  deps: ProposeDeps,
): Promise<ApplyResult> {
  const p = await getProposal(store, id);
  if (!p || deps.now - p.createdAt >= TTL) return { result: "expired" };
  if (p.status !== "open") return { result: "closed", proposal: p };
  if (!(await store.set(PKEY.lock(id), 1, { nx: true, px: MINUTE }))) return { result: "busy" };
  try {
    for (const c of p.changes) {
      if (!sameValue((await readTarget(store, c.target)) as FieldValue, c.before as FieldValue)) {
        p.status = "superseded";
        await saveProposal(store, p);
        if (p.kind === "correction_conflict") return { result: "stale", proposal: p, fresh: null };
        const res = await propose(
          store,
          config,
          p.changes.map((x) => ({ target: x.target, after: x.after })),
          deps,
        );
        return "error" in res
          ? { result: "stale", proposal: p, fresh: null, error: res.error }
          : { result: "stale", proposal: p, fresh: res.proposal };
      }
    }
    const layers = await loadLayers(store);
    for (const c of p.changes) {
      const t = c.target;
      if (t.layer === "stated") {
        await store.set(PK.stated, { ...layers.stated, [t.field]: c.after, updatedAt: deps.now });
        layers.stated = { ...layers.stated, [t.field]: c.after as string };
      } else if (t.layer === "setting") {
        if (c.after === null) await store.hdel(SETTINGS_KEY, t.key);
        else await store.hset(SETTINGS_KEY, t.key, c.after);
      } else {
        const key = correctionKey(t.repo, t.field);
        const inferredNow = layers.inferred?.projects.find((x) => x.name === t.repo)?.[t.field];
        if (p.kind === "correction_conflict" && action === "keep") {
          const cur = layers.corrections[key];
          if (cur) await store.hset(PK.corrections, key, { ...cur, inferredValue: p.inferred });
        } else if (c.after === null) {
          await store.hdel(PK.corrections, key);
        } else {
          const correction: Correction = {
            repo: t.repo,
            field: t.field,
            value: c.after as FieldValue,
            inferredValue: (inferredNow ?? "") as FieldValue,
            dormant: false,
            createdAt: deps.now,
          };
          await store.hset(PK.corrections, key, correction);
        }
      }
    }
    p.status = "applied";
    await saveProposal(store, p);
    if ((await store.get<string>(p.openKey)) === p.id) await store.del(p.openKey);
    if ((await store.get<string>(PKEY.editing)) === p.id) await store.del(PKEY.editing);
    await store.lpushTrim(
      PK.log,
      {
        kind: p.kind,
        action,
        changes: p.changes.map((c, i) => ({
          target: c.target,
          before: c.before,
          after: c.after,
          shown: p.display[i],
        })),
        appliedAt: deps.now,
      },
      50,
    );
    const rebuild = p.changes.some(
      (c) => c.target.layer === "setting" && REBUILD_KEYS.has(c.target.key),
    );
    return { result: "applied", proposal: p, rebuild };
  } finally {
    await store.del(PKEY.lock(id));
  }
}

export async function cancelProposal(store: Kv, id: string, now: number) {
  const p = await getProposal(store, id);
  if (!p || now - p.createdAt >= TTL) return { result: "expired" as const };
  if (p.status !== "open") return { result: "closed" as const, proposal: p };
  p.status = "cancelled";
  await saveProposal(store, p);
  if ((await store.get<string>(p.openKey)) === p.id) await store.del(p.openKey);
  if ((await store.get<string>(PKEY.editing)) === p.id) await store.del(PKEY.editing);
  return { result: "cancelled" as const, proposal: p };
}

// ---------------------------------------------------------------- Telegram rendering and sends

const KIND_TITLE: Record<ProposalKind, string> = {
  stated: "your Stated part",
  correction: "a project in your Profile",
  setting: "Runtime settings",
  correction_conflict: "a Correction the rebuild disagrees with",
  issue: "a GitHub issue",
};

function issueText(d: IssueDraft): string {
  return [
    `<b>Issue proposal</b> · ${escapeHtml(d.repo)}`,
    `<b>${escapeHtml(d.title)}</b>`,
    `<blockquote expandable>${escapeHtml(d.body)}</blockquote>`,
    ...(d.problem ? [`<i>Can't apply: ${escapeHtml(d.problem)}. ✏️ Change can fix it.</i>`] : []),
    ...(d.refused
      ? [`<i>GitHub refused it: ${escapeHtml(d.refused)}. Tap Apply to try again.</i>`]
      : []),
  ].join("\n");
}

export function proposalText(p: Proposal, beforeMax = Number.POSITIVE_INFINITY): string {
  if (p.issue) return issueText(p.issue);
  const cut = (s: string) => (s.length > beforeMax ? `${s.slice(0, beforeMax)}…` : s);
  const rows = p.display.map((d) => {
    const long = d.before.length + d.after.length > 120;
    return long
      ? `<b>${escapeHtml(d.label)}</b>\nbefore:<blockquote>${escapeHtml(cut(d.before))}</blockquote>after:<blockquote>${escapeHtml(d.after)}</blockquote>`
      : `<b>${escapeHtml(d.label)}</b>: ${escapeHtml(d.before)} → ${escapeHtml(d.after)}`;
  });
  return [`<b>Proposed change</b> · ${KIND_TITLE[p.kind]}`, ...rows].join("\n\n");
}

/** The message text, with "before" values shortened when it would not fit one message. */
export function fittedText(p: Proposal, footer = ""): string {
  const tail = footer ? `\n\n${footer}` : "";
  for (const max of [Number.POSITIVE_INFINITY, 400, 120, 0]) {
    const text = proposalText(p, max) + tail;
    if (text.length <= MAX_MESSAGE) return text;
  }
  return `${proposalText(p, 0).slice(0, MAX_MESSAGE - tail.length - 1)}…${tail}`;
}

export function proposalKeyboard(p: Proposal) {
  if (p.kind === "correction_conflict")
    return {
      inline_keyboard: [
        [
          { text: "Keep mine", callback_data: `p:${p.id}:k` },
          { text: "Use inferred", callback_data: `p:${p.id}:a` },
        ],
      ],
    };
  const change = { text: "✏️ Change", callback_data: `p:${p.id}:e` };
  const cancel = { text: "✖️ Cancel", callback_data: `p:${p.id}:c` };
  if (p.issue?.problem) return { inline_keyboard: [[change, cancel]] };
  return {
    inline_keyboard: [
      [
        { text: "✅ Apply", callback_data: `p:${p.id}:a` },
        { text: "✏️ Change", callback_data: `p:${p.id}:e` },
        { text: "✖️ Cancel", callback_data: `p:${p.id}:c` },
      ],
    ],
  };
}

const chatId = () => {
  const id = process.env.TELEGRAM_OWNER_ID;
  if (!id) throw new Error("TELEGRAM_OWNER_ID is not set");
  return id;
};

/** Closes a proposal's message: its text with a status line, and no buttons. */
export async function closeMessage(p: Proposal, line: string): Promise<void> {
  await closeMessageHtml(p, `<i>${escapeHtml(line)}</i>`);
}

export async function closeMessageHtml(p: Proposal, html: string): Promise<void> {
  if (!p.messageId) return;
  await botApi("editMessageText", {
    chat_id: chatId(),
    message_id: p.messageId,
    text: fittedText(p, html),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  }).catch((e) => console.warn(`[proposals] could not close ${p.id}: ${(e as Error).message}`));
}

/**
 * Shows a proposal: edits its message in place when it already has one (✏️ Change), else sends a
 * new one. The proposal it replaced gets its buttons taken away.
 */
export async function postProposal(
  store: Kv,
  p: Proposal,
  replaced: Proposal | null,
  replyTo?: string | number,
): Promise<number> {
  if (replaced) await closeMessage(replaced, "Replaced by a newer proposal.");
  const body = {
    chat_id: chatId(),
    text: fittedText(p),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: proposalKeyboard(p),
  };
  let messageId = p.messageId;
  if (messageId) {
    try {
      await botApi("editMessageText", { ...body, message_id: messageId });
    } catch (e) {
      if (!/not modified/i.test((e as Error).message)) messageId = undefined;
    }
  }
  if (!messageId) {
    const msg = await botApi<{ message_id: number }>("sendMessage", {
      ...body,
      ...(replyTo
        ? {
            reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true },
          }
        : {}),
    });
    messageId = msg.message_id;
  }
  p.messageId = messageId;
  await saveProposal(store, p);
  await store.set(PKEY.byMessage(messageId), p.id, { px: TTL });
  return messageId;
}

/** ✏️ Change: marks the proposal as the one being edited and asks what should change. */
export async function startEditing(store: Kv, p: Proposal): Promise<void> {
  await store.set(PKEY.editing, p.id, { px: EDITING_TTL });
  const msg = await botApi<{ message_id: number }>("sendMessage", {
    chat_id: chatId(),
    text: "What should change?",
    reply_markup: { force_reply: true, input_field_placeholder: "Describe the change" },
    ...(p.messageId
      ? { reply_parameters: { message_id: p.messageId, allow_sending_without_reply: true } }
      : {}),
  });
  await store.set(PKEY.byMessage(msg.message_id), p.id, { px: EDITING_TTL });
}

/**
 * Which open proposal a text message is about: a Telegram reply to a proposal message, else the one
 * marked by ✏️ Change. The mark stays until the edit, Apply, Cancel or 30 minutes.
 */
export async function proposalForMessage(
  store: Kv,
  replyToMessageId: string | undefined,
): Promise<Proposal | null> {
  const id =
    (replyToMessageId ? await store.get<string>(PKEY.byMessage(replyToMessageId)) : null) ??
    (await store.get<string>(PKEY.editing));
  if (!id) return null;
  const p = await getProposal(store, id);
  return p?.status === "open" ? p : null;
}

export async function openProposals(store: Kv): Promise<Proposal[]> {
  const keys = ["stated", "correction", "setting"].map(PKEY.open);
  const ids = await Promise.all(keys.map((k) => store.get<string>(k)));
  const ps = await Promise.all(ids.map((id) => (id ? getProposal(store, id) : null)));
  return ps.filter((p): p is Proposal => p?.status === "open");
}
