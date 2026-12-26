---
"@atmo-dev/contrail": minor
---

Live ingestion can move to another Jetstream service. List more than one in `jetstreams`: after two minutes of failure, and only if another service has one of our last commits and newer events, ingestion resumes there from that commit with an overlap. A known account takedown stays in force until a provably later activation. A single service, the default, never switches hosts. Only sustained source failures or rejected positions qualify, not quiet connections. A connected frozen service can stall indefinitely. See `docs/advanced/jetstream-failover.md` for limits, assumptions and rollback.

In a pool, searches continue across runs with bounded probes. Sparse configurations can receive profile traffic for proof even with `profiles: []` when a filter slot is available. These additional profiles are not indexed or resolved, but cost bandwidth and time.

Changes for a single service:

- A saved sequence number that the service has never assigned now stops ingestion with an error instead of silently continuing from the newest events. The host then points at another instance. That number is not used again without proof.
- The cursor HTTP check and WebSocket upgrade each time out after ten seconds. An unanswered handshake can now fail a scheduled run.
- The same commit observed twice no longer counts as newer because of a later timestamp.
- Decoder and subscription errors stop a read instead of allowing checkpoints past a damaged frame. Unknown data envelopes also fail closed.
- Stop all old writers before upgrading. An older writer moving a marked cursor now blocks startup and ingestion. Restore a pre-downgrade backup or rebuild; existing quarantined accounts remain hidden.

Run normal schema initialization to add nine nullable columns to `cursor` and three columns to `account_state`; positions are kept. Upgrade every writer before adding a second service.
