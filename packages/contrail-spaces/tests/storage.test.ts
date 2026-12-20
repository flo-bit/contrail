import { createTestDb } from "./helpers";
import { resolveConfig, type Database } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { policyCheckpoint, writerChanged } from "../src/anonymous";
import { describe, expect, it } from "vitest";
import { generateCredentialEncryptionKey } from "../src/crypto";
import {
  acquireSyncLease,
  advanceSpaceRev,
  ensureSpaceWatch,
  getSpaceWatch,
  hasAccessLease,
  hideDeletedSpace,
  initSpacesStorage,
  invalidateAccessLease,
  invalidateRevokedCredential,
  listConnectedSpaceWatches,
  listRepoStatesAndFailures,
  recordRepoFailure,
  saveRepoStateStatement,
  loadAccessLease,
  loadCredential,
  readSyncTail,
  rediscoverSpace,
  renewSyncLease,
  saveAccessLease,
  saveCredential,
  spaceNotifyToken,
  updateWatch,
  verifyNotifyToken,
} from "../src/storage";

const projection = resolveConfig({
  namespace: "garden.atmo.circle",
  profiles: [],
  collections: {
    note: { collection: "garden.atmo.circle.note" },
  },
});

const space = "at:space/did:plc:alice/garden.atmo.circle/self";

describe("Spaces storage boundaries", () => {
  it("gives renewed read grants distinct evidence and fences stale invalidations", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const input = { userDid: "did:plc:bob", spaceUri: space, generation: 1 };
    const expiresAt = Date.now() + 60_000;
    expect(await loadAccessLease(db, input)).toBeNull();
    await saveAccessLease(db, { ...input, expiresAt });
    const original = (await loadAccessLease(db, input))!;
    await saveAccessLease(db, { ...input, expiresAt });
    const replacement = (await loadAccessLease(db, input))!;
    expect(replacement.evidence).not.toBe(original.evidence);
    expect(replacement.expiresAt).toBe(expiresAt);
    await invalidateAccessLease(db, { ...input, evidence: original.evidence });
    expect(await loadAccessLease(db, input)).toEqual(replacement);
    await invalidateAccessLease(db, { ...input, evidence: replacement.evidence });
    expect(await hasAccessLease(db, input)).toBe(false);
  });

  it("patches only supplied columns in updateWatch so concurrent updates do not clobber", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await Promise.all([
      updateWatch(db, space, {
        registrationExpiresAt: "2027-01-01T00:00:00.000Z",
        registrationPdsUrl: "https://pds.example",
      }),
      updateWatch(db, space, {
        reconciledAt: 123_456,
        fullReconciledAt: 123_456,
        error: "transient",
      }),
    ]);
    expect(await getSpaceWatch(db, space)).toMatchObject({
      registrationExpiresAt: "2027-01-01T00:00:00.000Z",
      registrationPdsUrl: "https://pds.example",
      lastReconciledAt: 123_456,
      lastFullReconcileAt: 123_456,
      lastError: "transient",
    });
  });

  it("returns false from advanceSpaceRev if CAS retries are exhausted without advancing", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await advanceSpaceRev(db, watch, { spaceRev: "3m22222222221" });
    // Intercept UPDATE to report 0 rows changed (simulating persistent CAS contention).
    const wrapped = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (sql.includes("UPDATE spaces_watches SET space_rev")) {
          return {
            bind: (...args: unknown[]) => ({
              ...stmt.bind(...args),
              run: async () => ({ meta: { changes: 0 } }),
            }),
          };
        }
        return stmt;
      },
    };
    expect(
      await advanceSpaceRev(wrapped as never, watch, {
        spaceRev: "3m22222222222",
        prevSpaceRev: "3m22222222221",
        contiguousOnly: true,
      }),
    ).toBe(false);
  });

  it("reads what a pass needs at its end together, and makes the writer clock only when there is none", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const quiet = await readSyncTail(db, watch, false);
    expect(quiet).toMatchObject({ watch: { spaceUri: space }, failures: [], authority: null, clock: null });
    expect(await db.prepare("SELECT token FROM spaces_writer_clock").first()).toBeNull();
    // A projection from before the clock existed gets one, once.
    const first = await readSyncTail(db, watch, true);
    expect(first.clock).toEqual(expect.any(String));
    expect(first.states).toEqual([]);
    expect((await readSyncTail(db, watch, true)).clock).toBe(first.clock);
  });

  it.each([false, true])("handles a dialectless wrapper (batch returns rows: %s)", async (rows) => {
    const raw = createSqliteDatabase(":memory:");
    await initSpacesStorage(raw, projection);
    // SQLite's normal batch returns write metadata. Its row-returning mode
    // exercises the D1 SQL, including the checkpoint join, without workerd.
    let batches = 0;
    const db: Database = {
      prepare: raw.prepare,
      batch(statements) {
        batches++;
        return rows ? raw.readBatch!(statements) : raw.batch(statements);
      },
    };
    const watch = await ensureSpaceWatch(db, {
      spaceUri: space, anonymous: { generation: 1, epoch: 0 },
    });
    expect(batches).toBe(1);
    const hash = new Uint8Array([1, 2, 3]);
    const rev = "3kaaaaaaaaaaa";
    await raw.batch([
      saveRepoStateStatement(raw, {
        spaceUri: space, spaceGeneration: 1, repoDid: watch.authorityDid,
        rev, commitHash: hash, ltHash: hash, pdsUrl: "https://example.test",
      }),
      policyCheckpoint(raw, space, 1, rev, hash, "policy"),
      writerChanged(raw, space, 1),
    ]);
    await recordRepoFailure(raw, watch, "did:plc:bob", { error: "retry" });
    const view = await listRepoStatesAndFailures(db, watch);
    expect(view.states).toMatchObject([{ repoDid: watch.authorityDid, rev }]);
    expect(view.failures).toMatchObject([{ repoDid: "did:plc:bob" }]);
    expect(await readSyncTail(db, watch, true)).toMatchObject({
      ...view, authority: view.states[0], clock: expect.any(String), checkpointPolicy: "policy",
    });
    await policyCheckpoint(raw, space, 1, rev, new Uint8Array([9]), "policy").run();
    expect((await readSyncTail(db, watch, true)).checkpointPolicy).toBeNull();
    expect(batches).toBe(4);
  });

  it("derives deterministic per-generation notify tokens without database writes", async () => {
    const encryptionKey = await generateCredentialEncryptionKey();
    const otherKey = await generateCredentialEncryptionKey();
    const [first, second] = await Promise.all([
      spaceNotifyToken({
        spaceUri: space,
        generation: 1,
        encryptionKey,
      }),
      spaceNotifyToken({
        spaceUri: space,
        generation: 1,
        encryptionKey,
      }),
    ]);
    expect(first).toBe(second);
    expect(first).toHaveLength(43);
    expect(
      await verifyNotifyToken({
        spaceUri: space,
        generation: 1,
        token: first,
        encryptionKey,
      }),
    ).toBe(true);
    expect(
      await verifyNotifyToken({
        spaceUri: space,
        generation: 1,
        token: "wrong-token",
        encryptionKey,
      }),
    ).toBe(false);
    // Changing generation (as on Space deletion/rediscovery) or key invalidates old tokens.
    expect(
      await verifyNotifyToken({
        spaceUri: space,
        generation: 2,
        token: first,
        encryptionKey,
      }),
    ).toBe(false);
    expect(
      await verifyNotifyToken({
        spaceUri: space,
        generation: 1,
        token: first,
        encryptionKey: otherKey,
      }),
    ).toBe(false);
  });

  it("binds encrypted credentials and access leases to the Space generation", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const key = await generateCredentialEncryptionKey();
    await saveCredential(db, {
      spaceUri: space,
      generation: watch.generation,
      viewerDid: "did:plc:alice",
      encryptionKey: key,
      credential: {
        format: "http-signature-v1",
        token: "private-token",
        privateKey: "private",
        expiresAt: Date.now() + 60_000,
      },
    });
    await saveAccessLease(db, {
      userDid: "did:plc:alice",
      spaceUri: space,
      generation: watch.generation,
      expiresAt: Date.now() + 60_000,
    });
    expect(
      (
        await loadCredential(db, {
          spaceUri: space,
          generation: watch.generation,
          encryptionKey: key,
        })
      )?.credential.token,
    ).toBe("private-token");
    expect(
      await hasAccessLease(db, {
        userDid: "did:plc:alice",
        spaceUri: space,
        generation: watch.generation,
      }),
    ).toBe(true);
    expect(
      await hasAccessLease(db, {
        userDid: "did:plc:alice",
        spaceUri: space,
        generation: watch.generation + 1,
      }),
    ).toBe(false);

    await hideDeletedSpace(db, watch);
    expect((await getSpaceWatch(db, space))?.status).toBe("hidden");
    expect(
      await loadCredential(db, {
        spaceUri: space,
        generation: watch.generation,
        encryptionKey: key,
      }),
    ).toBeNull();
    expect(
      await hasAccessLease(db, {
        userDid: "did:plc:alice",
        spaceUri: space,
        generation: watch.generation,
      }),
    ).toBe(false);
  });

  it.each([false, true])(
    "invalidates only the failed credential (concurrent replacement=%s)",
    async (replace) => {
      const db = createTestDb();
      await initSpacesStorage(db, projection);
      await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
      const encryptionKey = await generateCredentialEncryptionKey();
      const input = {
        spaceUri: space,
        generation: 1,
        viewerDid: "did:plc:bob",
        encryptionKey,
        credential: {
          format: "http-signature-v1" as const,
          token: "old",
          privateKey: "private",
          expiresAt: Date.now() + 60_000,
        },
      };
      await saveCredential(db, input);
      await saveAccessLease(db, {
        userDid: input.viewerDid,
        spaceUri: space,
        generation: 1,
        expiresAt: Date.now() + 60_000,
      });
      const old = (await loadCredential(db, input))!;
      const lease = {
        spaceUri: space,
        generation: 1,
        repoDid: "did:plc:bob",
        owner: "in-flight",
      };
      expect(await acquireSyncLease(db, lease)).toBe(true);
      if (replace) {
        await saveCredential(db, {
          ...input,
          credential: { ...input.credential, token: "replacement" },
        });
      }
      // A delayed failure must not invalidate a fresh credential or read grant.
      await invalidateRevokedCredential(db, {
        spaceUri: space,
        generation: 1,
        encryptedValue: old.encryptedValue,
      });
      const retained = await loadCredential(db, input);
      expect(retained?.credential.token ?? null).toBe(
        replace ? "replacement" : null,
      );
      expect((await getSpaceWatch(db, space))?.status).toBe(
        replace ? "active" : "idle",
      );
      expect(
        await hasAccessLease(db, {
          userDid: input.viewerDid,
          spaceUri: space,
          generation: 1,
        }),
      ).toBe(replace);
      // Reauthorization must not let work using the revoked credential regain
      // its old sync fence. A concurrently replaced credential is unaffected.
      await updateWatch(db, space, { status: "active" });
      expect(await renewSyncLease(db, lease)).toBe(replace);
    },
  );

  it("does not let an in-flight reconciliation reactivate a paused watch", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await updateWatch(db, space, { status: "paused" });
    await updateWatch(db, space, {
      status: "active",
      expectedGeneration: 1,
      expectedStatus: "active",
    });
    expect((await getSpaceWatch(db, space))?.status).toBe("paused");
  });

  it("lists only owned or currently authorized provider connections", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    expect(
      await listConnectedSpaceWatches(db, {
        userDid: "did:plc:bob",
        limit: 10,
      }),
    ).toEqual([]);
    await saveAccessLease(db, {
      userDid: "did:plc:bob",
      spaceUri: space,
      generation: watch.generation,
      expiresAt: Date.now() + 60_000,
    });
    expect(
      (
        await listConnectedSpaceWatches(db, {
          userDid: "did:plc:bob",
          limit: 10,
        })
      ).map((item) => item.spaceUri),
    ).toEqual([space]);
    expect(
      (
        await listConnectedSpaceWatches(db, {
          userDid: "did:plc:alice",
          limit: 10,
        })
      ).map((item) => item.spaceUri),
    ).toEqual([space]);
  });

  it("allows only one unexpired sync-lease owner and fences stale owners", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const lease = {
      spaceUri: space,
      generation: 1,
      repoDid: "did:plc:bob",
      ttlMs: 60_000,
    };
    expect(await acquireSyncLease(db, { ...lease, owner: "one" })).toBe(true);
    expect(await acquireSyncLease(db, { ...lease, owner: "two" })).toBe(false);
    expect(await renewSyncLease(db, { ...lease, owner: "one" })).toBe(true);

    await db
      .prepare(
        `UPDATE spaces_sync_leases SET expires_at = 0
       WHERE space_uri = ? AND space_generation = ? AND repo_did = ?`,
      )
      .bind(space, 1, "did:plc:bob")
      .run();
    expect(await renewSyncLease(db, { ...lease, owner: "one" })).toBe(false);
    expect(await acquireSyncLease(db, { ...lease, owner: "two" })).toBe(true);
    expect(await renewSyncLease(db, { ...lease, owner: "one" })).toBe(false);
  });

  it("rediscovery is hidden-only and stale deletion cannot clear the new generation", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, projection);
    const oldWatch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await expect(rediscoverSpace(db, space)).rejects.toThrow(
      /previously deleted/,
    );

    await hideDeletedSpace(db, oldWatch);
    await expect(rediscoverSpace(db, space, { expectedGeneration: oldWatch.generation }))
      .rejects.toThrow(/generation changed/);
    const watch = await rediscoverSpace(db, space);
    expect(watch.generation).toBe(oldWatch.generation + 1);
    const key = await generateCredentialEncryptionKey();
    // Deletion can also land after ensureSpaceWatch, just before a write.
    const stale = { spaceUri: space, generation: oldWatch.generation, encryptionKey: key };
    await saveCredential(db, {
      ...stale,
      viewerDid: "did:plc:alice",
      credential: {
        format: "http-signature-v1", token: "old", privateKey: "private", expiresAt: Date.now() + 60_000,
      },
    });
    expect(await loadCredential(db, stale)).toBeNull();
    expect(await saveAccessLease(db, {
      ...stale, userDid: "did:plc:alice", expiresAt: Date.now() + 60_000,
    })).toBe(false);
    await saveCredential(db, {
      spaceUri: space,
      generation: watch.generation,
      viewerDid: "did:plc:alice",
      encryptionKey: key,
      credential: {
        format: "http-signature-v1",
        token: "new-generation-token",
        privateKey: "private",
        expiresAt: Date.now() + 60_000,
      },
    });
    await saveAccessLease(db, {
      userDid: "did:plc:alice",
      spaceUri: space,
      generation: watch.generation,
      expiresAt: Date.now() + 60_000,
    });
    expect(
      await acquireSyncLease(db, {
        spaceUri: space,
        generation: watch.generation,
        repoDid: "did:plc:bob",
        owner: "new-generation",
        ttlMs: 60_000,
      }),
    ).toBe(true);

    // Simulate delayed deletion work retaining the pre-rediscovery watch.
    await hideDeletedSpace(db, oldWatch);
    expect(await getSpaceWatch(db, space)).toMatchObject({
      status: "active",
      generation: watch.generation,
    });
    expect(
      (
        await loadCredential(db, {
          spaceUri: space,
          generation: watch.generation,
          encryptionKey: key,
        })
      )?.credential.token,
    ).toBe("new-generation-token");
    expect(
      await hasAccessLease(db, {
        userDid: "did:plc:alice",
        spaceUri: space,
        generation: watch.generation,
      }),
    ).toBe(true);
    expect(
      await acquireSyncLease(db, {
        spaceUri: space,
        generation: watch.generation,
        repoDid: "did:plc:bob",
        owner: "stale-contender",
        ttlMs: 60_000,
      }),
    ).toBe(false);
  });
});
