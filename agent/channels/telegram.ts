// Owner-only Telegram channel (PRD section 5). Commands and buttons are handled in code with no agent
// turn; any other message from the Owner is the Conversation, an agent session on the `agent` slot.
import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";
import { BK } from "../lib/builds";
import { type Config, loadConfig } from "../lib/config";
import { CostLedger } from "../lib/cost";
import { parseTapData, type Tap } from "../lib/feedback";
import { listRepos } from "../lib/github";
import { applyIssue, issueLinkHtml, recordIssueTap, showStart, startIssue } from "../lib/issues";
import { loadProfile, renderProject } from "../lib/profile";
import { sendProfile } from "../lib/profile-build";
import {
  applyProposal,
  cancelProposal,
  closeMessage,
  closeMessageHtml,
  getProposal,
  postProposal,
  proposalForMessage,
  startEditing,
  TTL,
} from "../lib/proposals";
import { digestItem, keepSnapshot, recordTap, refreshKeyboard } from "../lib/reactions";
import { settingsText } from "../lib/settings";
import { assertSetupAtLoad } from "../lib/setup-check";
import { type Kv, kv } from "../lib/store";
import { escapeHtml, sendHtml, sendText } from "../lib/telegram";
import { hasProfile, startBuild, startRun } from "../lib/tick";

// Under `eve dev`, a bad Setup config fails here, at load, instead of on the first message.
assertSetupAtLoad();

const command = (text: string) =>
  /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(text.trim())?.[1]?.toLowerCase() ?? null;

const isOwner = (id: string | undefined) => {
  const ownerId = process.env.TELEGRAM_OWNER_ID;
  return !!ownerId && id === ownerId;
};

// A tap teaches the next Runs, not this Digest, so a toast says it was noted.
const TAP_TOAST: Record<Tap, string> = {
  up: "👍 Noted: more Items like this one.",
  more: "Noted: more on this subject.",
  down: "👎 Noted. Pick a reason if you like.",
  off_topic: "Noted: off-topic.",
  too_generic: "Noted: too generic.",
  wrong: "Noted: wrong.",
  already_knew: "Noted: you already knew it.",
  no_reason: "👎 Noted.",
  issue: "Drafting the issue…",
};

const capLine = (config: Config) =>
  `Daily cost cap ($${config.costCapUsd.toFixed(2)}) reached; I'll answer again after midnight.`;

async function underCap(store: Kv, config: Config) {
  return new CostLedger(store, config.costCapUsd, config.timeZone).canSpend();
}

const proposeDeps = (config: Config) => ({
  now: Date.now(),
  knownRepos: async () =>
    (await listRepos(config.githubHandle, config.githubReadToken)).map((r) => r.name),
});

async function handleCommand(cmd: string, replyTo: string): Promise<void> {
  const store = kv();
  const config = await loadConfig(store);
  switch (cmd) {
    case "start": {
      if (await hasProfile(store)) {
        await sendProfile(replyTo);
        await sendText("Write to me in plain words to change anything.");
        return;
      }
      if (await store.get(BK.lock)) {
        await sendText("Your profile is being built; it comes here when it's ready.", { replyTo });
        return;
      }
      if (!(await underCap(store, config))) return void (await sendText(capLine(config)));
      const id = await startBuild(store, config, { now: Date.now(), reason: "start", replyTo });
      if (!id) await sendText("Your profile is being built; it comes here when it's ready.");
      return;
    }
    case "profile":
      await sendProfile(replyTo);
      return;
    case "settings":
      await sendText(settingsText({ values: config.settings, setByOwner: config.setByOwner }), {
        replyTo,
      });
      return;
    case "refresh": {
      if (!(await underCap(store, config))) return void (await sendText(capLine(config)));
      const id = await startBuild(store, config, { now: Date.now(), reason: "refresh", replyTo });
      if (!id) await sendText("A Profile rebuild is already in progress.", { replyTo });
      return;
    }
    case "run": {
      if (!(await hasProfile(store))) {
        await sendText("No profile yet: send /start first.", { replyTo });
        return;
      }
      const runId = await startRun(store, config, { now: Date.now(), manual: true, replyTo });
      // A Run takes a minute or two, so say it started rather than stay silent.
      await sendText(
        runId
          ? "On it: reading today's HN and composing your Digest…"
          : "A Run is already in progress.",
        { replyTo },
      );
      return;
    }
    default:
      await sendText(
        "Commands: /profile, /settings, /refresh, /run. For anything else, just write to me.",
        { replyTo },
      );
  }
}

export default telegramChannel({
  async onMessage(_ctx, message) {
    if (message.chat.type !== "private" || !isOwner(message.from?.id)) {
      // Silent to everyone else; the id is logged so a wrong TELEGRAM_OWNER_ID can be found.
      console.log(`[telegram] ignored message from user ${message.from?.id ?? "?"}`);
      return null;
    }
    const cmd = command(message.text);
    if (cmd) {
      await handleCommand(cmd, message.messageId);
      return null;
    }
    // The Conversation. At the Cost cap it gets the fixed line and no model call.
    const store = kv();
    const config = await loadConfig(store);
    if (!(await underCap(store, config))) {
      await sendText(capLine(config), { replyTo: message.messageId });
      return null;
    }
    const auth = defaultTelegramAuth(message);
    const editing = await proposalForMessage(store, message.replyToMessage?.messageId);
    if (!editing) return { auth };
    if (editing.issue) {
      const { repo, title, body, hnId } = editing.issue;
      return {
        auth,
        context: [
          `This message may revise open Issue proposal ${editing.id} (HN item ${hnId}): ${JSON.stringify({ repo, title, body })}. If it does, call propose-issue with hnId ${hnId}, revise "${editing.id}" and only the fields that change (repo, title, or the full new body). Never start a new draft for a change. If it is about something else, handle it as ordinary conversation.`,
        ],
      };
    }
    return {
      auth,
      context: [
        `This message may revise open Proposed change ${editing.id} (${editing.kind}): ${JSON.stringify(editing.display)}. If it does, call propose-change with revise "${editing.id}" and the full new values. If it is about something else, handle it as ordinary conversation.`,
      ],
    };
  },

  async onCallbackQuery(ctx, query) {
    const answer = (text?: string) =>
      ctx.telegram.answerCallbackQuery({ callbackQueryId: query.id, ...(text ? { text } : {}) });
    if (!isOwner(query.from.id)) {
      console.log(`[telegram] ignored button from user ${query.from.id}`);
      return void (await answer());
    }
    const data = query.data ?? "";
    const store = kv();

    // pd:<index>: a project's detail from /profile.
    if (data.startsWith("pd:")) {
      const project = (await loadProfile(store)).projects[Number(data.slice(3))];
      if (project) await sendHtml(renderProject(project));
      return void (await answer(
        project ? undefined : "That project is gone; send /profile again.",
      ));
    }

    // f:<runId>:<index>:<act>: a tap on a Digest Item's row.
    const tap = parseTapData(data);
    if (tap) {
      const now = Date.now();
      const d = await digestItem(store, tap.runId, tap.index);
      if (!d) return void (await answer("That Digest is over 90 days old; too old to change."));
      if (tap.tap === "issue") {
        await answer("Drafting the issue…");
        const r = await recordIssueTap(store, d, now);
        if (r.changed) await refreshKeyboard(store, d.runId, d.digest);
        if (r.first) await keepSnapshot(store, d.item);
        const config = await loadConfig(store);
        try {
          await showStart(store, d, await startIssue(store, config, d, now));
        } catch (e) {
          await sendText(`I couldn't draft the issue: ${(e as Error).message}`);
        }
        return;
      }
      const r = await recordTap(store, d, tap.tap, now);
      await answer(r.changed ? TAP_TOAST[tap.tap] : "Already noted.");
      if (r.changed) await refreshKeyboard(store, d.runId, d.digest);
      if (r.first) await keepSnapshot(store, d.item);
      return;
    }

    // p:<id>:<a|k|e|c>: Apply / Keep mine / Change / Cancel on a Proposed change.
    const [kind, id, act] = data.split(":");
    if (kind !== "p" || !id) return void (await answer("Unsupported action."));
    const config = await loadConfig(store);
    const dropButtons = () =>
      query.message
        ? ctx.telegram
            .editMessageReplyMarkup({ messageId: query.message.messageId })
            .catch(() => {})
        : Promise.resolve();

    if (act === "e") {
      const p = await getProposal(store, id);
      if (p?.status !== "open" || Date.now() - p.createdAt >= TTL) {
        await dropButtons();
        return void (await answer("Expired, ask again."));
      }
      await startEditing(store, p);
      return void (await answer());
    }
    if (act === "c") {
      const r = await cancelProposal(store, id, Date.now());
      if (r.result === "expired") {
        await dropButtons();
        return void (await answer("Expired, ask again."));
      }
      if (r.result === "cancelled") await closeMessage(r.proposal, "✖️ Cancelled.");
      return void (await answer(
        r.result === "cancelled" ? "Cancelled" : `Already ${r.proposal.status}.`,
      ));
    }
    if (act !== "a" && act !== "k") return void (await answer("Unsupported action."));

    // Apply on an Issue proposal creates the issue (no Cost cap: the draft is already paid for).
    if ((await getProposal(store, id))?.kind === "issue") {
      const r = await applyIssue(store, config, id, Date.now(), (runId, index) =>
        digestItem(store, runId, index),
      );
      switch (r.result) {
        case "expired":
          await dropButtons();
          return void (await answer("Expired, ask again."));
        case "busy":
          return void (await answer());
        case "closed":
          return void (await answer(`Already ${r.proposal.status}.`));
        case "refused":
          await postProposal(store, r.proposal, null);
          return void (await answer(r.reason.slice(0, 190)));
        case "unclear":
          await closeMessageHtml(
            r.proposal,
            `<i>Not sure the issue was created; check <a href="${escapeHtml(r.link)}">${escapeHtml(r.proposal.issue?.repo ?? "")} issues</a>.</i>`,
          );
          return void (await answer("Not sure it was created"));
        case "created":
          await closeMessageHtml(r.proposal, `✅ Created ${issueLinkHtml(r.issue)}`);
          if (r.digest) await refreshKeyboard(store, r.digest.runId, r.digest.digest);
          return void (await answer(`Created #${r.issue.number}`));
      }
    }

    const r = await applyProposal(
      store,
      config,
      id,
      act === "k" ? "keep" : "apply",
      proposeDeps(config),
    );
    switch (r.result) {
      case "expired":
        await dropButtons();
        return void (await answer("Expired, ask again."));
      case "busy":
        return void (await answer());
      case "closed":
        return void (await answer(`Already ${r.proposal.status}.`));
      case "stale":
        await closeMessage(r.proposal, "Something changed meanwhile, so nothing was written.");
        if (r.fresh) await postProposal(store, r.fresh, null);
        else if (r.error) await sendText(`I couldn't redo that proposal: ${r.error}`);
        return void (await answer("Changed meanwhile: check the new proposal."));
      case "applied": {
        const line =
          act === "k"
            ? "Kept your correction."
            : r.proposal.kind === "correction_conflict"
              ? "✅ Using the inferred value."
              : "✅ Applied.";
        await closeMessage(r.proposal, line);
        await answer("Applied");
        // A repo selection change rebuilds the Profile at once (it restarts the weekly 7 days too).
        if (r.rebuild) {
          const replyTo = r.proposal.messageId ? String(r.proposal.messageId) : undefined;
          const started = await startBuild(store, config, {
            now: Date.now(),
            reason: "settings",
            ...(replyTo ? { replyTo } : {}),
          });
          if (!started)
            await sendText(
              "A Profile build is already running; send /refresh once it's done to pick up the new selection.",
            );
        }
        return;
      }
    }
  },
});
