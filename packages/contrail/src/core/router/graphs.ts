import type { Nsid } from "@atcute/lexicons/syntax";
import type { Context, Hono } from "hono";
import {
  GraphQueryError,
  syncGraph,
} from "../graphs";
import type { ServiceAuthGate } from "../service-auth";
import type { ContrailConfig } from "../types";
import { getGraphs } from "../types";
import { resolveRequestDb, type DatabaseResolver } from "./index";

/** `POST <ns>.syncGraph`: a signed-in account asks for its own graphs to be
 * fetched. Registered only behind service auth, with a token bound to this
 * exact method. The actor is always the token's issuer. A body may state the
 * `actor` it expects that to be; a mismatch is refused before any work, so a
 * client that does not know who it is signed in as cannot start work for
 * someone else's network.
 *
 * Cold syncs are awaited. Workers may refresh stale snapshots under the
 * request lifetime. Without the grant only trusted server code can sync. */
export function registerGraphRoutes(
  app: Hono,
  db: DatabaseResolver,
  config: ContrailConfig,
  serviceAuth?: ServiceAuthGate | null,
): void {
  if (Object.keys(getGraphs(config)).length === 0) return;
  if (!serviceAuth?.protects("syncGraph")) return;
  const method = `${config.namespace}.syncGraph` as Nsid;
  const invalid = (c: Context, message: string) => c.json({ error: "InvalidRequest", message }, 400);

  app.post(`/xrpc/${method}`, async (c) => {
    const authorization = await serviceAuth.authorize(c.req.raw, method);
    if (authorization.response) return authorization.response;
    const actor = authorization.principal?.issuer;
    if (!actor) return c.json({ error: "AuthenticationRequired" }, 401);

    // No body selects the same default as a read.
    const text = await c.req.text();
    let body: { graphs?: unknown; actor?: unknown } = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        return invalid(c, "body must be a JSON object");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return invalid(c, "body must be a JSON object");
      }
    }
    if (body.actor !== undefined && typeof body.actor !== "string") return invalid(c, "actor must be a DID");
    if (body.actor !== undefined && body.actor !== actor) {
      return c.json({ error: "ActorMismatch", message: "actor is not the service-auth issuer" }, 403);
    }
    if ("read" in body) return invalid(c, "syncGraph no longer accepts read");
    const graphs = body.graphs;
    if (
      graphs !== undefined &&
      (!Array.isArray(graphs) || graphs.length > 32 || graphs.some((alias) => typeof alias !== "string"))
    ) {
      return invalid(c, "graphs must be a list of graph aliases");
    }
    const selected = graphs as string[] | undefined;
    const database = resolveRequestDb(db, c);
    try {
      let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
      try {
        const context = c.executionCtx;
        waitUntil = (promise) => context.waitUntil(promise);
      } catch {
        // No execution context: await the refresh.
      }
      const states = await syncGraph(database, config, actor, { graphs: selected, waitUntil });
      return c.json({
        // Unknown values are left out, as the Lexicon has no null.
        graphs: states.map((state) =>
          Object.fromEntries(Object.entries(state).filter(([, value]) => value !== null)),
        ),
      });
    } catch (error) {
      if (error instanceof GraphQueryError) {
        return c.json({ error: error.error, message: error.message }, error.status as 400);
      }
      throw error;
    }
  });
}
