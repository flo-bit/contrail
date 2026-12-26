---
"@atmo-dev/contrail": minor
---

**Breaking:** remove `scheduledIngest` from `createWorker` and the options argument from `contrail.ingest(db?)` and `runIngestCycle(db, config, state?)`. Old arguments are rejected. Reschedule or isolate invocations that depended on a short `maxDrainMs` or a record cap. `ingestEvents` remains a single flat read with its own limits.

Scheduled ingestion now reads up to 2,000 candidates or 4 MiB at a time and resumes from each saved read while a backlog and time remain. Each batch saves its own checkpoint, handle and account updates atomically. A failed run keeps committed progress. Known actors are rechecked per read. Eligible authors become known with their records, but handle enrichment can wait for a later record or read. PDS exclusion checks still precede admission.

The fixed timing targets for record ingestion are 25 seconds for reads, 40 for starting further batches and 50 for identity work. The first batch can start late. In-flight, maintenance and other scheduled work can run longer. No platform request or CPU limit is guaranteed. See `docs/04-deploy-cloudflare.md` for migration, summary fields and local measurements.
