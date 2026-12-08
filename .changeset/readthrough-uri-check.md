---
"@atmo-dev/contrail": patch
---

Security: a record is only stored under its own URI. `ingestRecords` now drops any event whose `uri` is not `at://<did>/<collection>/<rkey>` in every collection mode (before, only `repos` mode), and PDS backfill and moderator reconcile skip listing entries that name another repo, collection or record key. Before this, a PDS could return another DID's URIs from `listRecords` and overwrite that DID's indexed rows through read-through backfill.
