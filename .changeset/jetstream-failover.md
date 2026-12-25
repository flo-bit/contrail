---
"@atmo-dev/contrail": minor
---

Live ingestion can move to another Jetstream service. List more than one in `jetstreams`: after two minutes of failure, and only if another service has one of our last commits and newer events, ingestion resumes there from that commit with an overlap. A known account takedown stays in force until a provably later activation. A single service, the default, never moves. See `docs/advanced/jetstream-failover.md` for limits, assumptions and rollback.

Changes for a single service:

- A saved sequence number that the service has never assigned now stops ingestion with an error instead of silently continuing from the newest events. The host then points at another instance. That number is not used again without proof.
- The HTTP check before a connection ends after ten seconds. A scheduled run then fails if the host accepted the request and never answered; before, it ended normally. Alerts on failed runs therefore fire from the first run of such an outage. With several services this holds for any `maxDrainMs`, with one only above ten seconds (default 25).
- The same commit observed twice no longer counts as newer because of a later timestamp.

Run normal schema initialization to add nine nullable columns to `cursor` and three columns to `account_state`; positions are kept. Upgrade every writer before adding a second service.
