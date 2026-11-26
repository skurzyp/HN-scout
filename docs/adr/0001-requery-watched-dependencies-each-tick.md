# Urgent alerts re-query every Watched dependency on each tick

Every 15-minute tick sends the full list of Watched dependencies to OSV `querybatch` and compares the returned Advisory ids with the ones already handled, instead of reading OSV's `modified_id.csv` feed from a stored cursor (the shape the advisory-source research suggested). An Owner's direct dependencies fit in one or two batched calls and OSV states no rate limit, so the extra requests are free. In return, a missed or failed tick heals on the next one with no cursor to repair, and a newly added dependency is checked against old Advisories too, which a "modified since" feed never shows.

## Considered Options

- **Feed cursor** (`modified_id.csv` head via HTTP Range, intersect with tracked package names): work grows only with new Advisories, but the cursor must survive failed runs, and Advisories published before a dependency was added are missed.
- **GitHub Advisory Database `modified=>` polling**: same cursor problems, narrower ecosystem list. Kept only as the per-tick fallback, queried with `affects=` in the same re-query shape.

## Consequences

- Alert state is just the set of handled (canonical Advisory id, repo) keys, not a position in a feed. A tick that dies halfway is safe to repeat.
- Request volume grows with the number of Watched dependencies. Above roughly 1,000 per tick, the batch limit means several calls per tick.
