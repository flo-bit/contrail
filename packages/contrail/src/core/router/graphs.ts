import type { Nsid } from "@atcute/lexicons/syntax";
import type { Context, Hono } from "hono";
import {
  GraphQueryError,
  ensureOwnGraphs,
  getGraphStatus,
  selectGraphs,
  syncGraph,
  type GraphSyncState,
} from "../graphs";
import { isAccountHidden } from "../moderation";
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
 * Plain: sync the named graphs (default all), waiting for the result.
 * `read: true`: prepare a `networkOf` read of the same selection (default
 * graph when none is named). A missing graph is fetched and awaited, a fresh
 * one costs nothing, a stale one is refreshed behind the answer.
 *
 * Without `serviceAuth.methods: ["syncGraph"]` there is no HTTP way to start
 * a sync: call `Contrail.syncGraph` or `Contrail.query` with a `viewer`. */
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

    // No body means every graph. A body must be a JSON object: a malformed
    // one is refused, not read as "everything".
    const text = await c.req.text();
    let body: { graphs?: unknown; actor?: unknown; read?: unknown } = {};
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
    if (body.read !== undefined && typeof body.read !== "boolean") return invalid(c, "read must be a boolean");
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
      let states: GraphSyncState[];
      if (body.read) {
        const selection = { networkOf: actor, graphs: selected };
        const aliases = selectGraphs(config, selected).map((graph) => graph.alias);
        // A hidden account's reads answer empty; nothing to prepare.
        if (await isAccountHidden(database, actor)) return c.json({ graphs: [] });
        let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
        try {
          const context = c.executionCtx;
          waitUntil = (promise) => context.waitUntil(promise);
        } catch {
          // No execution context (Node, Bun).
        }
        await ensureOwnGraphs(database, config, selection, { viewer: actor, waitUntil });
        states = await getGraphStatus(database, config, actor, aliases);
      } else {
        states = await syncGraph(database, config, actor, { graphs: selected });
      }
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
