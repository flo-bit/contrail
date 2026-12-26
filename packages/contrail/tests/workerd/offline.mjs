// Imported first by the worker fixtures, so before the built package loads:
// it keeps the `fetch` it finds for the PLC fallback (core/client.ts,
// core/labels/subscribe.ts, core/service-auth.ts). Inside workerd only this
// machine can be reached. Whatever else is tried is refused and logged with
// REFUSED, which the scripts that drive the fixtures look for in the output.
export const REFUSED = "[offline] refused";

const LOCAL = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;
const isLocal = (url) => {
  try {
    return LOCAL.test(new URL(url).hostname);
  } catch {
    return false;
  }
};
const refuse = (kind, url) => {
  console.error(`${REFUSED} ${kind} ${url}`);
  return new Error(`${REFUSED} ${kind} ${url}: the workerd tests must not reach the network`);
};

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  // workerd insists on the global object as `this`.
  return isLocal(url) ? realFetch.call(globalThis, input, init) : Promise.reject(refuse("fetch", url));
};

if (globalThis.WebSocket) {
  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(target, args) {
      if (!isLocal(String(args[0]))) throw refuse("WebSocket", String(args[0]));
      return Reflect.construct(target, args);
    },
  });
}

/** For `networkOverrides.resolver`: no DID documents, so no directory. */
export const noDidDocuments = {
  resolve: async (did) => {
    throw new Error(`no DID document for ${did} in the workerd tests`);
  },
};
