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
What HN Scout knows about the Owner: their projects (stack, dependencies, current focus) inferred from GitHub, plus their stated interests, skip topics and things to learn.
_Avoid_: User model, persona, settings

### Matching

**Cheap filter**:
The first matching stage: a fast pass over every new Story's title and URL against the Profile that keeps only the most promising few.
_Avoid_: Pre-filter, triage, first pass

**Deep match**:
The second matching stage: a careful read of one Story's full text and comments next to the Profile, deciding whether a real, specific link to a project or a stated interest exists.
_Avoid_: Analysis, scoring, evaluation

### Models

**Provider**:
The service HN Scout sends its model calls to: OpenAI directly, Vercel AI Gateway, or an OpenAI-compatible endpoint.
_Avoid_: Vendor, backend, LLM host

**Model slot**:
One kind of work that calls a model and gets its own Provider and model: the Cheap filter, the Deep match, building the Profile, and the agent that talks with the Owner.
_Avoid_: Stage, step

### What the Owner receives

**Digest**:
The one Telegram message sent each day, holding up to five Items, or a short note that nothing matched.
_Avoid_: Newsletter, report, summary

**Item**:
One entry in a Digest: a single Story turned into a suggestion of exactly one Output type, with the reason it was picked.
_Avoid_: Pick, card, entry

**Output type**:
The kind of suggestion an Item makes: improvement, playground project, TLDR lesson, or worth reading (a Story tied to one of the Owner's stated interests rather than to a project).
_Avoid_: Category, format, item type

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

**Run**:
One execution of the daily pipeline, from fetching Stories to sending (or failing to send) the Digest.
_Avoid_: Job, execution, batch
