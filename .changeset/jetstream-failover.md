---
"@atmo-dev/contrail": minor
---

Live ingestion can move to another Jetstream service. List more than one in `jetstreams`: after two minutes without saved progress, and only if another service demonstrably has newer events, ingestion resumes there by witnessed time with an overlap. A single service, the default, behaves as before. See `docs/advanced/jetstream-failover.md` for limits and rollback.

Run normal schema initialization to add five nullable columns to `cursor`; positions are kept. Upgrade every writer before adding a second service. The same commit observed twice no longer counts as newer because of a later timestamp, and account events from different epochs are ordered by the time they carry from their origin.
