---
"@atmo-dev/contrail-spaces": minor
---

`snapshot`: one consistent, bounded read of up to four of an authority's own stored Spaces (facts, exact records, pages by exact seek, the caller's own statements) in one database call, for trusted code that decides for other people from those records. A Space type takes part with a `storedInSnapshot` rule. D1 and the SQLite adapter only.
