# Snowglobe patch

`@openmeet__snowglobe@0.6.0.patch` is the patch the sibling apps use (`05-local-atproto`,
`45-atmo-rooms`), copied unchanged. pnpm applies it on install.

- Accounts can be given a fixed handle and password (`alice.test`, `pass`) on a local PDS. The
  passwords are public on purpose and exist only on this machine.
- `SG_HTTPS_PORT` moves the network's published HTTPS port, so a run never needs port 443.
  Inside the network services still use 443 and TLS is still checked against the network's CA.
