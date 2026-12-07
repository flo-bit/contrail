import { P256Keypair } from "@atproto/crypto";
import { verifyCredentialSig } from "@atproto/space";
import { describe, expect, it } from "vitest";
import {
  authorizeSpaceSync,
  getRepoStar,
  SpaceCredentialTransport,
  SpaceIdentityResolver,
  SpaceProtocolError,
} from "../src/protocol";

const space = "at:space/did:plc:alice/garden.atmo.circle/self";
const jwt = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

describe("Spaces alpha transport", () => {
  it.each([
    "SpaceNotFound",
    "AccountNotAuthorized",
    "NotAuthorized",
    "AppNotAuthorized",
  ])(
    "keeps authorization refusals ambiguous and non-destructive: %s",
    async (code) => {
      let requests = 0;
      await expect(
        authorizeSpaceSync({
          authorityPds: "https://pds.example",
          delegationToken: "delegation",
          spaceUri: space,
          fetch: async () => {
            requests++;
            return Response.json({ error: code }, { status: 400 });
          },
        }),
      ).rejects.toMatchObject({ code, outcome: "refused", deleted: false });
      expect(requests).toBe(1);
      expect(new SpaceProtocolError(400, code).deleted).toBe(false);
    },
  );

  it("exchanges assertions via authorizeSpaceSync, binds a fresh P-256 key, and passes notify", async () => {
    const transport = await authorizeSpaceSync({
      authorityPds: "https://pds.example",
      delegationToken: "delegation",
      spaceUri: space,
      notify: { endpoint: "https://syncer.example", token: "secret-token" },
      fetch: async (input) => {
        const request = input as Request;
        expect(new URL(request.url).pathname).toBe(
          "/xrpc/com.atproto.space.authorizeSpaceSync",
        );
        expect(request.headers.has("authorization")).toBe(false);
        expect(request.headers.has("dpop")).toBe(false);
        const body = (await request.json()) as {
          credentialKey: string;
          delegationToken: string;
          notify?: { endpoint: string; token: string };
        };
        expect(body.delegationToken).toBe("delegation");
        expect(body.notify).toEqual({
          endpoint: "https://syncer.example",
          token: "secret-token",
        });
        const now = Math.floor(Date.now() / 1000);
        return Response.json({
          credential: `${jwt({ typ: "atproto-space-credential+jwt", kid: "#atproto" })}.${jwt(
            {
              iss: "did:plc:alice",
              sub: space,
              iat: now,
              exp: now + 600,
              jti: "one",
              cnf: { kid: body.credentialKey },
            },
          )}.signature`,
          spaceRev: "3m22222222222",
        });
      },
    });
    expect(transport.spaceRev).toBe("3m22222222222");
    expect((await transport.serialize()).format).toBe("http-signature-v1");
    const restored = await SpaceCredentialTransport.restore(
      await transport.serialize(),
    );
    expect(restored.key.did()).toBe(transport.key.did());
  });

  it("rejects malformed credential JWTs as InvalidResponse", async () => {
    await expect(
      authorizeSpaceSync({
        authorityPds: "https://pds.example",
        delegationToken: "delegation",
        spaceUri: space,
        fetch: async () => Response.json({ credential: "not-a-jwt" }),
      }),
    ).rejects.toMatchObject({ status: 502, code: "InvalidResponse" });
  });

  it("uses tagged HTTP signatures bound to the exact account audience", async () => {
    const key = await P256Keypair.create({ exportable: true });
    const transport = new SpaceCredentialTransport(
      "credential",
      key,
      Date.now() + 60_000,
      async (input) => {
        const request = input as Request;
        expect(request.redirect).toBe("manual");
        expect(request.headers.get("authorization")).toBe(
          "Atproto-Space-Credential credential",
        );
        expect(request.headers.get("atproto-space-audience")).toBe(
          "did:plc:bob",
        );
        expect(request.headers.get("signature-input")).toContain(
          'tag="atproto-space-credential"',
        );
        expect(request.headers.has("dpop")).toBe(false);
        await verifyCredentialSig(
          Object.fromEntries(request.headers.entries()),
          key.did() as never,
        );
        return Response.json({});
      },
    );
    await transport.fetch("https://shared.pds/xrpc/example", {}, "did:plc:bob");
  });

  it("resolves the normal PDS, ignoring obsolete space-host services", async () => {
    const resolver = new SpaceIdentityResolver({
      fetch: async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return Response.json({
          id: "did:plc:alice",
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: "https://pds.example",
            },
            {
              id: "#atproto_space_host",
              type: "Old",
              serviceEndpoint: "https://obsolete.example",
            },
          ],
        });
      },
    });
    expect(await resolver.resolvePds("did:plc:alice")).toBe(
      "https://pds.example",
    );
  });

  it("rejects stored credentials with a missing format discriminator", async () => {
    await expect(
      SpaceCredentialTransport.restore({ token: "invalid" } as never),
    ).rejects.toMatchObject({
      name: "SpaceCredentialMissingError",
      code: "CredentialMissing",
    });
  });

  it("requests application/vnd.dasl.star with Accept-Signature, bounds STAR downloads, and cancels oversized streams", async () => {
    const kem = await P256Keypair.create();
    const seenHeaders: Headers[] = [];
    const transport = (response: Response) =>
      ({
        fetch: async (_url: unknown, init?: RequestInit) => {
          seenHeaders.push(new Headers(init?.headers));
          return response;
        },
      }) as unknown as SpaceCredentialTransport;
    const result = await getRepoStar(
      transport(new Response(Uint8Array.of(1, 2, 3))),
      "https://pds.example",
      {
        space,
        repo: "did:plc:alice",
        kemDidKey: kem.did(),
        maxBytes: 3,
      },
    );
    expect([...result.bytes]).toEqual([1, 2, 3]);
    expect(seenHeaders[0].get("accept")).toBe("application/vnd.dasl.star");
    expect(seenHeaders[0].get("accept-signature")).toContain(
      'tag="atproto-space-commit"',
    );
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(5));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    await expect(
      getRepoStar(transport(response), "https://pds.example", {
        space,
        repo: "did:plc:alice",
        kemDidKey: kem.did(),
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: "RepoTooLarge" });
    expect(cancelled).toBe(true);
  });

  it("times out a stalled STAR download per chunk, not per transfer", async () => {
    const kem = await P256Keypair.create();
    const input = {
      space,
      repo: "did:plc:alice",
      kemDidKey: kem.did(),
      stallTimeoutMs: 40,
    };
    const streaming = (gapsMs: number[], onCancel?: () => void) =>
      ({
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                for (const gap of gapsMs) {
                  await new Promise((resolve) => setTimeout(resolve, gap));
                  controller.enqueue(Uint8Array.of(1));
                }
                if (Number.isFinite(gapsMs.at(-1))) controller.close();
              },
              cancel: onCancel,
            }),
          ),
      }) as unknown as SpaceCredentialTransport;
    // Slower in total than the stall timeout, but never idle that long.
    const slow = await getRepoStar(
      streaming([25, 25, 25, 25]),
      "https://pds.example",
      input,
    );
    expect(slow.bytes).toHaveLength(4);
    let cancelled = false;
    await expect(
      getRepoStar(
        streaming([5, 2 ** 30], () => (cancelled = true)),
        "https://pds.example",
        input,
      ),
    ).rejects.toMatchObject({ code: "UpstreamTimeout" });
    expect(cancelled).toBe(true);
    await expect(
      getRepoStar(
        {
          fetch: () => new Promise<Response>(() => {}),
        } as unknown as SpaceCredentialTransport,
        "https://pds.example",
        input,
      ),
    ).rejects.toMatchObject({ code: "UpstreamTimeout" });
  });

  it("lets the application choose or refuse an account's host", async () => {
    const document = (did: string) =>
      Response.json({
        id: did,
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: "https://moved.example/",
          },
        ],
      });
    const resolver = new SpaceIdentityResolver({
      fetch: async (input) =>
        document(decodeURIComponent(new URL(String(input)).pathname.slice(1))),
      hostFor: (did, resolved) => {
        expect(resolved).toBe("https://moved.example");
        if (did === "did:plc:group") return "https://approved.example/";
        return did === "did:plc:alice" ? resolved : null;
      },
    });
    expect(await resolver.resolvePds("did:plc:alice")).toBe(
      "https://moved.example",
    );
    // Pinned to the host it was approved at, whatever its document says now.
    expect(await resolver.resolvePds("did:plc:group")).toBe(
      "https://approved.example",
    );
    await expect(resolver.resolvePds("did:plc:other")).rejects.toMatchObject({
      code: "HostNotAllowed",
    });
  });
});
