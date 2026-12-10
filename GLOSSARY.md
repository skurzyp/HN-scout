# HN Scout

A personal, self-hosted agent that reads Hacker News daily and sends its Owner only the few stories that matter to their own projects, each with a concrete suggestion.

## Language

### Sources and the Owner

**Owner**:
The one person a deployment serves: whose GitHub repos build the Profile and whose Telegram account receives the Digest. Each Owner runs their own deployment.
_Avoid_: User, account, operator

**Story**:
A Hacker News submission (link, Show HN or Ask HN) together with its top comments.
_Avoid_: Post, article, link

**Profile**:
What HN Scout knows about the Owner: the Stated part they wrote, the Inferred part built from their GitHub repos, and their Corrections to it.
_Avoid_: User model, persona, settings

**Stated part**:
The part of the Profile the Owner writes and owns, kept in their own words: Interests (subjects to follow), Skip topics (subjects not to be sent) and Things to learn.
_Avoid_: Interests form, preferences, bio

**Inferred part**:
The part of the Profile the Profile builder derives from the Owner's repos: per project a summary, stack, dependencies and current focus. Replaced on every rebuild.
_Avoid_: Auto profile, GitHub data

**Correction**:
The Owner's replacement for one inferred field of one project, which takes precedence over what the rebuild infers until the Owner removes it.
_Avoid_: Override, manual edit, pin

**Proposed change**:
A change the bot shows the Owner as before and after, with buttons to apply, revise or cancel; nothing it describes happens until the Owner applies it.
_Avoid_: Draft, suggestion, confirmation

**Issue proposal**:
A Proposed change whose apply creates a GitHub issue in one of the Owner's repos. It always starts from an Item of the improvement Output type and shows the exact title, body and repo the issue will have.
_Avoid_: Issue draft, ticket, task

### Matching

**Cheap filter**:
The first matching stage: a fast pass over every new Story's title and URL against the Profile that keeps only the most promising few.
_Avoid_: Pre-filter, triage, first pass

**Deep match**:
The second matching stage: a careful read of one Story's full text and comments next to the Profile, deciding whether a real, specific link to a project or a stated interest exists.
_Avoid_: Analysis, scoring, evaluation

**Deep-match cap**:
The most Stories that get a Deep match in one Run; the Cheap filter keeps exactly that many.
_Avoid_: Limit, quota, top N

### Models

**Provider**:
The service HN Scout sends its model calls to: OpenAI directly, Vercel AI Gateway, or an OpenAI-compatible endpoint.
_Avoid_: Vendor, backend, LLM host

**Model slot**:
One kind of work that calls a model and gets its own Provider and model: the Cheap filter, the Deep match, building the Profile, and the agent that talks with the Owner.
_Avoid_: Stage, step

### What the Owner receives

**Digest**:
The Telegram message a Run sends, holding up to five Items, or a short note that nothing matched. Normally one a day; a `/run` after it can send a second.
_Avoid_: Newsletter, report, summary

**Item**:
One entry in a Digest: a single Story turned into a suggestion of exactly one Output type, with the reason it was picked.
_Avoid_: Pick, card, entry

**Output type**:
The kind of suggestion an Item makes: improvement, playground project, TLDR lesson, or worth reading (a Story tied to one of the Owner's stated interests rather than to a project).
_Avoid_: Category, format, item type

**Conversation**:
Any message from the Owner that is not a command or a button tap, answered by the agent: questions about the Profile, settings and recent Digests, and requests that become Proposed changes. The only part of HN Scout that runs as an agent session.
_Avoid_: Chat, assistant, DM

**Urgent alert**:
A Telegram message sent outside the Digest, as soon as it is found, about an Advisory that affects the version of a Watched dependency the Owner actually uses.
_Avoid_: Notification, warning, security digest

**Advisory**:
A published security record, a vulnerability or a malicious package, that names the affected versions of a package.
_Avoid_: CVE, vuln, security issue

**Watched dependency**:
A direct dependency of one of the Owner's repos, together with the version that repo uses, checked against new Advisories.
_Avoid_: Package, dep, inventory

### Operations

**Setup config**:
What is fixed when a deployment is set up, such as secrets, the GitHub handle and the Owner's Telegram id; changing it takes a redeploy.
_Avoid_: Settings, env

**Setup check**:
The check of Setup config that runs when a deployment is built: anything missing, malformed or rejected stops the deploy, so the previous deployment keeps serving. The Owner sees what it found once more in the first `/start`.
_Avoid_: Startup validation, health check, preflight

**Runtime setting**:
A preference the Owner can change from Telegram without a redeploy, such as the digest time, time zone, repo selection or alert threshold; until set, it takes its default from Setup config.
_Avoid_: Config, preference, option

**Run**:
One execution of the daily pipeline, from fetching Stories to sending (or failing to send) the Digest. Started by the Tick when due, or by `/run`.
_Avoid_: Job, execution, batch

**Tick**:
The 15-minute scheduled check that runs the Urgent alert check, then starts the day's Run once the digest time has passed and today's Digest has not gone out, trying again on later Ticks up to three times a day. It also starts the weekly Profile rebuild. It is plain code and never starts an agent session.
_Avoid_: Cron, heartbeat, daily schedule

**Cost cap**:
The most the deployment may spend on model calls in one day of the Owner's time zone, across every Model slot. Once it is reached, no model call starts until midnight; a Digest still goes out with what was found before it.
_Avoid_: Budget, spend limit, quota

### Learning

**Reaction**:
The Owner's current verdict on one Item, set by tapping its button: 👍 (a good, useful pick), 👎 (should not have been sent, optionally with a reason: off-topic, too generic, wrong, already knew), or More like this (a good pick, and more on that subject wanted). An Item has at most one Reaction and the latest tap wins; an Item nobody tapped has none. Urgent alerts do not get Reactions.
_Avoid_: Rating, vote, like

**Feedback example**:
A recent Reaction, with its Story and the Item's reason, shown to the Cheap filter or the Deep match as an example of what the Owner does and does not want sent.
_Avoid_: Training data, few-shot, preference

**Useful rate**:
The share of Items with a Reaction that got 👍 or More like this, counted per week; the measure of whether learning works.
_Avoid_: Hit rate, accuracy, satisfaction

**Delivered day**:
A day in the Owner's time zone on which that day's scheduled Digest went out, however late, including a "nothing today" note or a Digest cut short by the Cost cap. A second Digest from `/run` adds nothing. Days before the first Profile build don't count. Run reliability is the share of delivered days.
_Avoid_: Uptime, success rate, on-time day

**Article snapshot**:
The article text and top comments a Deep match read for one Item, saved when the Item gets a Reaction or an Issue proposal, so the Eval set can replay it later. Kept 90 days.
_Avoid_: Cache, archive, copy

**Eval set**:
Stories with the verdict and Output type they should get, used to score matching before a prompt or model change: a frozen core labelled by hand, plus a rolling slice rebuilt from recent Reactions and scored separately.
_Avoid_: Test set, benchmark, golden set
