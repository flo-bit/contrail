import type { Nsid } from "@atcute/lexicons/syntax";
import type { Hono } from "hono";
import { GraphQueryError, syncGraph } from "../graphs";
import type { ServiceAuthGate } from "../service-auth";
import type { ContrailConfig } from "../types";
import { getGraphs } from "../types";
import { resolveRequestDb, type DatabaseResolver } from "./index";

/** `POST <ns>.syncGraph`: a signed-in account asks for its own graphs to be
 * fetched. Registered only behind service auth; the actor is the token's
 * issuer and nothing in the request can name another one. Without
 * `serviceAuth.methods: ["syncGraph"]` there is no HTTP way to start a sync:
 * call `Contrail.syncGraph` from your own authenticated server code. */
export function registerGraphRoutes(
  app: Hono,
  db: DatabaseResolver,
  config: ContrailConfig,
  serviceAuth?: ServiceAuthGate | null,
): void {
  if (Object.keys(getGraphs(config)).length === 0) return;
  if (!serviceAuth?.protects("syncGraph")) return;
  const method = `${config.namespace}.syncGraph` as Nsid;

  app.post(`/xrpc/${method}`, async (c) => {
    const authorization = await serviceAuth.authorize(c.req.raw, method);
    if (authorization.response) return authorization.response;
    const actor = authorization.principal?.issuer;
    if (!actor) return c.json({ error: "AuthenticationRequired" }, 401);

    // No body means every graph. A body must be a JSON object: a malformed
    // one is refused, not read as "everything".
    const text = await c.req.text();
    let body: { graphs?: unknown } = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        return c.json({ error: "InvalidRequest", message: "body must be a JSON object" }, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return c.json({ error: "InvalidRequest", message: "body must be a JSON object" }, 400);
      }
    }
    const graphs = body.graphs;
    if (
      graphs !== undefined &&
      (!Array.isArray(graphs) || graphs.length > 32 || graphs.some((alias) => typeof alias !== "string"))
    ) {
      return c.json({ error: "InvalidRequest", message: "graphs must be a list of graph aliases" }, 400);
    }
    try {
      const states = await syncGraph(resolveRequestDb(db, c), config, actor, {
        graphs: graphs as string[] | undefined,
      });
      return c.json({
        // Unknown values are left out, as the Lexicon has no null.
        graphs: states.map((state) =>
          Object.fromEntries(Object.entries(state).filter(([, value]) => value !== null)),
        ),
      });
    } catch (error) {
      if (error instanceof GraphQueryError) {
        return c.json({ error: error.error, message: error.message }, 400);
      }
      throw error;
    }
  });
}
