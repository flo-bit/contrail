---
"@atmo-dev/contrail": minor
---

Live ingestion can move to another Jetstream service. List more than one in `jetstreams`: after two minutes of failure, and only if another service has one of our last commits and newer events, ingestion resumes there from that commit with an overlap. A known account takedown stays in force until a provably later activation. A single service, the default, never switches hosts. After a rollback with an expired proof it can re-anchor on that same service under a new epoch, but only with verified overlap. See `docs/advanced/jetstream-failover.md` for limits, assumptions and rollback.

In a pool, searches continue across runs with bounded probes. Sparse configurations can receive profile traffic for proof even with `profiles: []` when a filter slot is available. These additional profiles are not indexed or resolved, but cost bandwidth and time.

Changes for a single service:

- A saved sequence number that the service has never assigned now stops ingestion with an error instead of silently continuing from the newest events. The host then points at another instance. That number is not used again without proof.
- The HTTP check before a connection ends after ten seconds. A scheduled run then fails if the host accepted the request and never answered; before, it ended normally. Alerts on failed runs therefore fire from the first run of such an outage. With several services this holds for any `maxDrainMs`, with one only above ten seconds (default 25).
- The same commit observed twice no longer counts as newer because of a later timestamp.
- Decoder and subscription errors stop a read instead of allowing checkpoints past a damaged frame. Unknown data envelopes also fail closed.
- Re-upgrading after a legacy rollback quarantines potentially stale takedowns above the last verified sequence. Automatic reactivation stops for these accounts. See the rollback guide before changing versions.

Run normal schema initialization to add nine nullable columns to `cursor` and three columns to `account_state`; positions are kept. Upgrade every writer before adding a second service.
