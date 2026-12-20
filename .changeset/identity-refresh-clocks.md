---
"@atmo-dev/contrail": patch
---

Keep failed identity lookups on a one-day retry schedule without renewing old handle or PDS evidence. Profile reads respect stored PDS exclusions, and delayed refreshes no longer overwrite a newer lookup or identity event. Run normal schema initialization before serving requests to add two nullable timestamps to `identities`. Existing rows keep their previous timestamps.
