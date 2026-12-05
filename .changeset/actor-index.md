---
"@atmo-dev/contrail": minor
---

Add `actorIndex` to queryable fields: `queryable: { startsAt: { type: "range", actorIndex: true } }` also indexes `(did, field, time_us DESC, uri ASC)` as `idx_<collection>_did_<field>`. A list of one actor's records filtered or sorted by that field (`actor=…&startsAtMin=…&sort=startsAt`) then reads its page from the index instead of reading and sorting every record of the actor. Ascending lists need no sort; descending ones only order records that tie on the field. Measured on SQLite with 71,000 records under one account: 1,000,000 VM steps before, under 1,000 after.

Setting it on an existing database changes the schema fingerprint, so the next `init` builds the index (about a second per 170,000 records on local SQLite; on a large D1 database, create the index by hand first with the same name and columns, and `init` finds it there). Removing the option leaves the index in place. A queryable field named `did_<field>` cannot be combined with `actorIndex` on `<field>`: `validateConfig` throws.
