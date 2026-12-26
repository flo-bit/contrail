import type { ContrailConfig, Database, IngestState } from "../src/index";
import { runScheduledIngest } from "../src/core/jetstream";

/** How a test shapes a cycle: the time it reads for, and bounds of a read small
 * enough to cut one with a few events. Applications cannot set any of this:
 * it goes through `runScheduledIngest`, which the package does not export.
 * A test that passes a bound here checks what a cut read leaves behind, not
 * that a caller can cap a cycle. */
export interface TestCycle {
  maxDrainMs?: number;
  maxCandidates?: number;
  maxIdentityUpdates?: number;
  maxAccountUpdates?: number;
  maxActorLookups?: number;
  maxSerializedBytes?: number;
  /** Reads a cycle makes. Default: one when a bound of a read is set, so that
   * a test can look at what a cut read left; otherwise as many as it takes. */
  maxReads?: number;
}

/** One scheduled cycle through the internal seam. Without `shape` it is the
 * cycle an application gets. */
export function runIngestCycle(
  db: Database,
  config: ContrailConfig,
  shape: TestCycle | number = {},
  state?: IngestState,
): Promise<void> {
  const { maxDrainMs, maxReads, ...read } = typeof shape === "number" ? { maxDrainMs: shape } : shape;
  const bounded = Object.keys(read).length > 0;
  return runScheduledIngest(
    db,
    config,
    {
      // A cycle reads for half its deadline.
      ...(maxDrainMs !== undefined ? { deadlineMs: 2 * maxDrainMs } : {}),
      ...(bounded ? { read } : {}),
      ...(maxReads !== undefined || bounded ? { maxReads: maxReads ?? 1 } : {}),
    },
    state,
  );
}
