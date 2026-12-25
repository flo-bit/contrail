// Keep this import first: it installs the guard before `src/core/client.ts`
// loads below, also if this file is ever run without the setup file.
import { takeRefusedRequests } from "./network-guard";
import net from "node:net";
import { PlcDidDocumentResolver } from "@atcute/identity-resolver";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePDS } from "../src/core/client";

// Addresses that are reserved for documentation and never routed, and no host
// names: even without the guard nothing here would look a name up.
const ELSEWHERE = "192.0.2.1";
const refusal = expect.objectContaining({ name: "NetworkGuardError" });

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Nothing listens there. What comes back is whatever is below the guards. */
function openLocalWebSocket(): Error | null {
  try {
    const socket = new WebSocket("ws://127.0.0.1:9/");
    socket.addEventListener("error", () => {});
    socket.close();
    return null;
  } catch (error) {
    return error as Error;
  }
}

describe("network guard", () => {
  it("refuses fetch to another machine, and notes it", async () => {
    await expect(fetch(`https://${ELSEWHERE}/a`)).rejects.toEqual(refusal);
    await expect(fetch(new Request(`https://${ELSEWHERE}/b`))).rejects.toEqual(refusal);
    expect(takeRefusedRequests()).toEqual([
      `fetch https://${ELSEWHERE}/a`,
      `fetch https://${ELSEWHERE}/b`,
    ]);
  });

  it("notes an attempt whose error the code under test swallows", async () => {
    await fetch(`https://${ELSEWHERE}/swallowed`).catch(() => {});
    // Left alone, the hook after this test would fail it with this list.
    expect(takeRefusedRequests()).toEqual([`fetch https://${ELSEWHERE}/swallowed`]);
    expect(takeRefusedRequests()).toEqual([]);
  });

  it("refuses a WebSocket and a socket to another machine", async () => {
    expect(() => new WebSocket(`wss://${ELSEWHERE}/subscribe`)).toThrow(refusal);
    const error = await new Promise((resolve) =>
      net.connect(443, ELSEWHERE).once("error", resolve),
    );
    expect(error).toEqual(refusal);
    const options = await new Promise((resolve) =>
      net.connect({ host: ELSEWHERE, port: 5432 }).once("error", resolve),
    );
    expect(options).toEqual(refusal);
    expect(takeRefusedRequests()).toEqual([
      `WebSocket wss://${ELSEWHERE}/subscribe`,
      `socket ${ELSEWHERE}:443`,
      `socket ${ELSEWHERE}:5432`,
    ]);
  });

  it("lets requests to this machine through", async () => {
    // Nothing listens there, or a sandbox refuses it. Either way it was tried.
    const tried = await fetch("http://127.0.0.1:9/").then(
      () => null,
      (error: Error) => error,
    );
    expect(tried?.name).not.toBe("NetworkGuardError");
    const socket = await new Promise<Error | null>((resolve) => {
      const connection = net.connect(9, "localhost");
      connection.once("error", resolve).once("connect", () => {
        connection.destroy();
        resolve(null);
      });
    });
    expect(socket?.name).not.toBe("NetworkGuardError");
    expect(openLocalWebSocket()?.name).not.toBe("NetworkGuardError");
    expect(takeRefusedRequests()).toEqual([]);
  });

  it("still holds for a module that kept `fetch` before a test stubbed it", async () => {
    // What `src/core/client.ts` does for its fallback, pointed at no real host.
    const resolver = new PlcDidDocumentResolver({ apiUrl: `https://${ELSEWHERE}` });
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
    await expect(resolver.resolve("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")).rejects.toThrow();
    expect(takeRefusedRequests()).toEqual([
      `fetch https://${ELSEWHERE}/did%3Aplc%3Aaaaaaaaaaaaaaaaaaaaaaaaa`,
    ]);
  });

  it("covers the PLC fallback when the resolver gives no answer", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      asked.push(new URL(String(input)).hostname);
      return new Response("not found", { status: 404 });
    });
    // The stub answers the resolver. The fallback does not go through the
    // stub, is refused, and the lookup ends without an identity.
    expect(await resolvePDS("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")).toBeUndefined();
    expect(asked).toEqual(["slingshot.microcosm.blue"]);
    expect(takeRefusedRequests()).toEqual([
      "fetch https://plc.directory/did%3Aplc%3Aaaaaaaaaaaaaaaaaaaaaaaaa",
    ]);
  });
});

describe("the guard of the workerd fixtures", () => {
  // The same module the Workers import first, run here in Node. It cannot be
  // run in workerd without the network of this machine.
  it("refuses and logs what is not local, and lets the rest through", async () => {
    const before = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
    const logged: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((line) => void logged.push(String(line)));
    try {
      const path = "./workerd/offline.mjs";
      const offline = await import(/* @vite-ignore */ path);
      await expect(fetch(`https://${ELSEWHERE}/from-a-worker`)).rejects.toThrow(offline.REFUSED);
      expect(() => new WebSocket(`wss://${ELSEWHERE}/subscribe`)).toThrow(offline.REFUSED);
      await expect(offline.noDidDocuments.resolve("did:plc:x")).rejects.toThrow("no DID document");
      expect(logged).toEqual([
        `[offline] refused fetch https://${ELSEWHERE}/from-a-worker`,
        `[offline] refused WebSocket wss://${ELSEWHERE}/subscribe`,
      ]);
      // Local requests go on, here to the guard of this file, which lets them through too.
      const tried = await fetch("http://127.0.0.1:9/").then(
        () => null,
        (error: Error) => error,
      );
      expect(String(tried?.message ?? "")).not.toContain(offline.REFUSED);
      expect(String(openLocalWebSocket()?.message ?? "")).not.toContain(offline.REFUSED);
      // Refused above this file's guard, so it has noted nothing.
      expect(takeRefusedRequests()).toEqual([]);
    } finally {
      globalThis.fetch = before.fetch;
      globalThis.WebSocket = before.WebSocket;
      log.mockRestore();
    }
  });
});
