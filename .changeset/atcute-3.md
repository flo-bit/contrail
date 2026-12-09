---
"@atmo-dev/contrail": minor
---

Upgrade to the latest `@atcute/*` majors (`lexicons` 3, `client` 6, `identity`/`identity-resolver` 3, `xrpc-server` 3, `atproto` 5, `lexicon-doc` 4), so apps no longer carry `@atcute/lexicons` 2. Types taken or returned from `@atcute/*` (such as `Client` and `DidDocumentResolver`) now come from these versions; `at:space/` URIs are still rejected where a public `at://` URI is expected.
