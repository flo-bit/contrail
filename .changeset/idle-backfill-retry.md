---
"@atmo-dev/contrail": patch
---

Scheduled backfill retries no longer write on idle ticks. A tick with nothing due and no interrupted rebuild is answered by one indexed read instead of acquiring and releasing the run lease (two writes, three reads).
