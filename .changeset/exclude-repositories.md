---
"@atmo-dev/contrail": minor
---

Add `excludeRepos` to keep named accounts (`dids`) or every account on a PDS (`pds`, e.g. Bridgy Fed) out of the index. No admission path stores anything for them: Jetstream, persistent consumer, PDS backfill, Alluvium bootstrap, `notify` and actor read-through. That includes records, tombstones, identities and backfill rows. Ingest drops are counted as `excluded_repository`. Each author's PDS is resolved once and saved in a new `repo_hosts` table, created only when `pds` is set (the schema fingerprint is unchanged). Live ingest admits an author whose PDS cannot be resolved; the Alluvium bootstrap waits out resolver failures instead. Changing the list affects new records only.
