---
"@atmo-dev/contrail": minor
---

Add `excludeRepos` to keep named accounts (`dids`) or every account on a PDS (`pds`, e.g. Bridgy Fed) out of the index. Records are dropped before storage on every admission path (Jetstream, persistent consumer, PDS backfill, Alluvium bootstrap, `notify`) without writing a row, and counted as `excluded_repository` in the ingest diagnostics. Each author's PDS is resolved once and cached in a new `repo_hosts` table, created only when `pds` is set; an author whose PDS cannot be resolved is admitted. Changing the list affects new records only.
