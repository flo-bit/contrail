---
"@atmo-dev/contrail": minor
---

Add opt-in `scope: "accounts"` for labelers. With `subjects: "known"`, Contrail checks existing and newly indexed authors by DID alone and accepts live labels even before identity resolution. The default scope still includes record labels. The backfill CLI now checks known accounts during bootstrap, including `--alluvium --profiles` and live-only sources. It exits nonzero on incomplete coverage. Resume with `backfill --only labels` without reimporting records.
