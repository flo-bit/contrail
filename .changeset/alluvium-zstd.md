---
"@atmo-dev/contrail": minor
---

Alluvium bootstrap downloads exports as zstd (`Accept: application/zstd`; 33 MB for `community.lexicon.calendar.event`, against 49 MB with the old gzip) and decodes them frame by frame with the runtime's built-in zstd: Node 22.15+ and Workers with `nodejs_compat`. Elsewhere it asks for uncompressed lines. Alluvium no longer serves gzip. New `zstd` option on `loadAlluviumExport` to supply a decoder or turn zstd off.
