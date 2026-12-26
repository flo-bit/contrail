/**
 * No test may reach the network. Vitest loads this file before every test file
 * (`setupFiles`), so before any module of the package or its dependencies.
 *
 * That order matters: a module can keep the `fetch` it finds when it loads. The
 * DID document resolver behind the PLC fallback in `src/core/client.ts` does, so
 * a test that stubs the global `fetch` later does not reach it, and its lookups
 * went to plc.directory. Loaded after this file, it keeps the guard instead.
 *
 * `fetch`, `WebSocket` and TCP sockets (which the `ws` package, `node:http` and
 * `pg` use) only work for this machine. Anything else is refused. The code
 * under test often swallows such an error, so every refused attempt is also
 * noted, and the test it happened in fails.
 *
 * Not covered: processes a test starts, UDP and DNS queries made directly, and
 * the scripts that do not run in Vitest (`test:built`, `test:workerd`).
 */
import net from "node:net";
import { afterAll, afterEach } from "vitest";

const LOCAL = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(\.\d{1,3}){3})$/i;

interface Guard {
  /** Attempts that were refused and no test has accounted for yet. */
  refused: string[];
}

const KEY = Symbol.for("contrail.tests.network-guard");
const globals = globalThis as typeof globalThis & { [KEY]?: Guard };
// Once per process: a worker that runs several test files loads this file again.
const guard = (globals[KEY] ??= install());

function install(): Guard {
  const refused: string[] = [];
  // A database a developer points the PostgreSQL tests at is their own choice.
  const allowed = new Set<string>();
  try {
    if (process.env.TEST_DATABASE_URL) allowed.add(new URL(process.env.TEST_DATABASE_URL).hostname);
  } catch {
    // Not a URL: the tests that use it say so.
  }
  const isLocal = (host: string) => LOCAL.test(host) || allowed.has(host);
  const hostOf = (url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return "";
    }
  };
  const refuse = (kind: string, target: string): Error => {
    refused.push(`${kind} ${target.slice(0, 200)}`);
    const error = new Error(
      `${kind} to ${target.slice(0, 200)} was refused: tests must not reach the network. ` +
        "Mock the request, or pass `networkOverrides` with a local resolver.",
    );
    error.name = "NetworkGuardError";
    return error;
  };

  const realFetch = globalThis.fetch;
  const guardedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return isLocal(hostOf(url)) ? realFetch(input, init) : Promise.reject(refuse("fetch", url));
  };
  globalThis.fetch = guardedFetch;

  if (globalThis.WebSocket) {
    globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
      construct(target, args) {
        if (!isLocal(hostOf(String(args[0])))) throw refuse("WebSocket", String(args[0]));
        return Reflect.construct(target, args);
      },
    });
  }

  // Below both, and all there is for the `ws` package, `node:http` and `pg`.
  // Refused before the host name is looked up.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // Node passes its own normalized `[options, callback]` or the public forms.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options: { host?: string; port?: unknown; path?: string } =
      typeof first === "object" && first !== null
        ? first
        : typeof first === "string" && Number.isNaN(Number(first))
          ? { path: first }
          : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if (options.path || isLocal(options.host ?? "localhost")) {
      return (connect as (...all: unknown[]) => net.Socket).apply(this, args);
    }
    const error = refuse("socket", `${options.host}:${String(options.port)}`);
    process.nextTick(() => this.destroy(error));
    return this;
  } as typeof net.Socket.prototype.connect;

  return { refused };
}

/** The attempts refused since the last call. A test that expects some takes
 * them here; whatever is left fails the test it happened in. */
export function takeRefusedRequests(): string[] {
  return guard.refused.splice(0);
}

function failOnRefused(): void {
  const made = takeRefusedRequests();
  if (made.length === 0) return;
  throw new Error(
    `${made.length} request(s) to the network were refused, and the code under test may have ` +
      `swallowed the error:\n  ${made.slice(0, 10).join("\n  ")}` +
      (made.length > 10 ? `\n  ... and ${made.length - 10} more` : ""),
  );
}

afterEach(failOnRefused);
// Also what started outside a test, or after the last one ended.
afterAll(failOnRefused);
