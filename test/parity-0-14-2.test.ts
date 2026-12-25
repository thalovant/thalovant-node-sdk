/**
 * Python 0.14.2's behaviour changes (reference digest 1c4d9d53a07d; its
 * `docs/0.14.2-porting.md`), each against a real loopback HTTP peer:
 * intercom errors keep no `input` or `ctx`, an API out of reach keeps no
 * transport error, a native sign-in callback must reach the redirect URI's
 * port, and `asObject()` without secrets cuts only `user:password@`, leaving
 * the host as written. `detail` reading `message` and `fields` are run by the
 * shared `api-error-vectors.json` in `api-error-vectors.test.ts`.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { inspect } from "node:util";

import {
  ThalovantApiError,
  ThalovantApiUnreachableError,
  ThalovantControlPlane,
  ThalovantHubUnreachableError,
  ThalovantIdentity,
  ThalovantRateLimitedError,
  HubDataPlaneEndpoints,
  HubProtocolSettings,
  ThalovantIdentityError,
  beginNativeSignIn,
  codeFrom,
  selectDataPlaneEndpoint,
} from "../src/index.js";
import { redactUrlUserinfo, withoutSecretKeysOrUrlCredentials } from "../src/redact.js";

const HUB = "0f8a7c3e-2b1d-4c5e-9a6f-1d2c3b4a5e6f";
const ANN = "7a1d6c1e-6f0b-4f43-9d7e-3f4f0d9a7c11";
const BASE = `/v1/hubs/${HUB}/intercom`;
const SPOKEN = "Zoé Bérubé, le souper est prêt";

/** A 422 whose every validation entry repeats the request, as a regressed error handler might. */
function echoingProblem(text: string): Record<string, unknown> {
  return {
    status: 422,
    code: "validation_failed",
    message: "Request validation failed",
    input: { text },
    detail: [
      {
        type: "string_pattern_mismatch",
        loc: ["body", "text"],
        msg: "String should match pattern",
        input: text,
        ctx: { pattern: "^[^<>]*$", value: text },
      },
    ],
    errors: [{ loc: ["body", "text"], msg: "bad", input: { text }, ctx: { echo: [text] } }],
  };
}

/** A loopback API that answers every request with `status` and `body`. */
async function answering<T>(
  status: number,
  body: unknown,
  run: (api: ThalovantControlPlane) => Promise<T>,
  headers: Record<string, string> = {},
): Promise<T> {
  const http = createServer((_request: IncomingMessage, reply: ServerResponse) => {
    reply.writeHead(status, { "content-type": "application/json", ...headers });
    reply.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  try {
    const api = new ThalovantControlPlane(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, {
      accessToken: "synthetic-token",
    });
    return await run(api);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve, reject) => http.close(error => (error ? reject(error) : resolve())));
  }
}

async function failure(run: () => Promise<unknown>): Promise<ThalovantApiError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof ThalovantApiError, String(error));
    return error;
  }
  assert.fail("the call resolved on an error status");
}

/** Every form of the error a caller could print or log. */
function everythingTheErrorShows(error: ThalovantApiError): string {
  return [error.message, String(error), inspect(error), JSON.stringify(error.problem), String(error.detail), error.stack ?? ""].join("\n");
}

test("an intercom error keeps no input and no ctx, at any depth", async () => {
  const error = await answering(422, echoingProblem(SPOKEN), api =>
    failure(() => api.announce(HUB, { text: SPOKEN, targets: { all: true } })),
  );
  assert.ok(!everythingTheErrorShows(error).includes(SPOKEN));
  assert.ok(error.problem);
  assert.ok(!("input" in error.problem));
  assert.ok(!JSON.stringify(error.problem).includes("ctx"));
  assert.deepEqual(error.problem.detail, [
    { type: "string_pattern_mismatch", loc: ["body", "text"], msg: "String should match pattern" },
  ]);
  assert.deepEqual(error.problem.errors, [{ loc: ["body", "text"], msg: "bad" }]);
  // Everything else is still there: the status, the code and the sentence.
  assert.deepEqual([error.statusCode, error.code, error.detail], [422, "validation_failed", "Request validation failed"]);
});

test("an intercom error inside a detail object keeps no input either", async () => {
  const body = { detail: { code: "hub_unreachable", announcement_id: ANN, input: SPOKEN, ctx: { text: SPOKEN } } };
  const error = await answering(502, body, api => failure(() => api.announce(HUB, { text: SPOKEN, targets: { all: true } })));
  assert.ok(error instanceof ThalovantHubUnreachableError);
  assert.equal(error.announcementId, ANN);
  assert.ok(!everythingTheErrorShows(error).includes(SPOKEN));
  assert.deepEqual(error.problem, { detail: { code: "hub_unreachable", announcement_id: ANN } });
});

test("every intercom route drops the echo", async () => {
  const room = "Chambre de Zoé Bérubé";
  const calls: Array<[string, (api: ThalovantControlPlane) => Promise<unknown>]> = [
    ["settings", api => api.setIntercomSettings(HUB, true)],
    ["speaker", api => api.updateIntercomSpeaker(HUB, "c-1", { room })],
    ["cancel", api => api.cancelAnnouncement(HUB, ANN)],
    ["list", api => api.listAnnouncements(HUB, { limit: 5 })],
    ["get", api => api.getAnnouncement(HUB, ANN)],
    ["speakers", api => api.listIntercomSpeakers(HUB)],
    ["read settings", api => api.getIntercomSettings(HUB)],
  ];
  for (const [name, run] of calls) {
    const error = await answering(422, echoingProblem(room), api => failure(() => run(api)));
    assert.deepEqual([error.statusCode, error.code], [422, "validation_failed"], name);
    assert.ok(!everythingTheErrorShows(error).includes(room), name);
  }
});

test("an error on any other route still keeps the whole body", async () => {
  const body = echoingProblem("synthetic-echo-outside-intercom");
  const error = await answering(422, body, api => failure(() => api.getHub("h-1")));
  assert.deepEqual(error.problem, body);
  assert.ok(!error.message.includes("synthetic-echo-outside-intercom"));
});

test("an intercom rate limit still says how long to wait", async () => {
  const body = { code: "rate_limited", input: SPOKEN };
  const error = await answering(429, body, api => failure(() => api.announce(HUB, { text: SPOKEN, targets: { all: true } })), {
    "retry-after": "12",
  });
  assert.ok(error instanceof ThalovantRateLimitedError);
  assert.equal(error.retryAfterSeconds, 12);
  assert.ok(!everythingTheErrorShows(error).includes(SPOKEN));
});

test("an unreachable API keeps no transport error as its cause", async () => {
  // A transport error can hold the request, and an announcement's text is in its body.
  const announcement = SPOKEN;
  const transportError = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error(`connect ECONNREFUSED; request body ${announcement}`), { code: "ECONNREFUSED" }),
  });
  const api = new ThalovantControlPlane("https://api.example.invalid/", {
    accessToken: "synthetic-token",
    fetch: async () => {
      throw transportError;
    },
  });
  const error = await failure(() => api.announce(HUB, { text: announcement, targets: { all: true } }));
  assert.ok(error instanceof ThalovantApiUnreachableError);
  assert.equal(error.statusCode, undefined);
  assert.equal(error.cause, undefined);
  assert.ok(!Object.hasOwn(error, "cause"));
  assert.ok(!everythingTheErrorShows(error).includes(announcement));
  assert.ok(!everythingTheErrorShows(error).includes("ECONNREFUSED"));
});

test("a native sign-in callback is matched to its redirect URI by port", async () => {
  const begun = await beginNativeSignIn({ clientId: "app", redirectUri: "http://127.0.0.1:41234/callback" });
  const answer = (target: string): string => `${target}?code=abc&state=${begun.state}`;
  assert.equal(codeFrom(begun, answer("http://127.0.0.1:41234/callback")), "abc");
  assert.equal(codeFrom(begun, answer("http://127.0.0.1:41235/callback")), null);
  assert.equal(codeFrom(begun, answer("http://127.0.0.1/callback")), null);
  assert.equal(codeFrom(begun, answer("http://127.0.0.1:41234/other")), null);
  assert.equal(codeFrom(begun, answer("https://127.0.0.1:41234/callback")), null);
  // A default port written out or left out is the same port.
  const secure = await beginNativeSignIn({ clientId: "app", redirectUri: "https://app.example.invalid/callback" });
  const secureAnswer = (target: string): string => `${target}?code=abc&state=${secure.state}`;
  assert.equal(codeFrom(secure, secureAnswer("https://app.example.invalid:443/callback")), "abc");
  assert.equal(codeFrom(secure, secureAnswer("https://app.example.invalid:8443/callback")), null);
});

test("asObject() without secrets keeps the host as written and cuts only user:password@", () => {
  const cases: Array<[string, string]> = [
    ["https://zoe.berube:synthetic-pass@[::1]:8443/hive", "https://[::1]:8443/hive"],
    ["https://zoe.berube:synthetic-pass@example.invalid:bad", "https://example.invalid:bad"],
    ["https://zoe.berube:synthetic-pass@hub:99999", "https://hub:99999"],
    ["https://zoe.berube:synthetic-pass@:8443", "https://:8443"],
    ["https://zoe.berube:synthetic-pass@[::1/hive", "https://[::1/hive"],
    ["https://zoe.berube:synthetic-pass@hub.example.invalid", "https://hub.example.invalid"],
    ["//zoe.berube:synthetic-pass@example.invalid/x", "//example.invalid/x"],
    ["https://hub.example.invalid/x?y=1#z", "https://hub.example.invalid/x?y=1#z"],
    ["https://hub.example.invalid/x?mail=a@b#z", "https://hub.example.invalid/x?mail=a@b#z"],
    ["not a url@here", "not a url@here"],
  ];
  for (const [written, shown] of cases) {
    assert.equal(redactUrlUserinfo(written), shown, written);
    const identity = new ThalovantIdentity({
      access_key: "ak",
      password: "pw",
      crypto_key: "ck",
      site_id: "site",
      default_master: written,
    });
    const summary = identity.asObject(false);
    assert.equal(summary.default_master, shown, written);
    assert.ok(!JSON.stringify(summary).includes("synthetic-pass"), written);
    assert.equal(identity.asObject(true).default_master, written);
  }
});

test("a raw record shown without secrets loses user:password@ from scheme-less URLs too", () => {
  const shown = withoutSecretKeysOrUrlCredentials({
    ref: "//zoe.berube:synthetic-pass@example.invalid/x",
    callback: "https://zoe.berube:synthetic-pass@[::1]:8443/cb",
    note: "write to zoe@example.invalid",
  });
  assert.deepEqual(shown, {
    ref: "//example.invalid/x",
    callback: "https://[::1]:8443/cb",
    note: "write to zoe@example.invalid",
  });
});

test("redaction also cuts credentials from spellings the URL parser accepts without //", () => {
  const secret = "sentinel-password";
  const spellings: Array<[string, string]> = [
    [`https:/zoe:${secret}@hub.example.com/x`, "https:/hub.example.com/x"],
    [`https:\\\\zoe:${secret}@hub.example.com/x`, "https:\\\\hub.example.com/x"],
    [`ht\ttps://zoe:${secret}@hub.example.com/x`, "ht\ttps://hub.example.com/x"],
    [`HTTPS://zoe:${secret}@hub.example.com/x`, "HTTPS://hub.example.com/x"],
    [`wss:/zoe:${secret}@hub.example.com:8443/ws`, "wss:/hub.example.com:8443/ws"],
    // No slash at all, and it stays so: only the credentials go.
    [`https:zoe:${secret}@hub.example.com/x`, "https:hub.example.com/x"],
    // The copy without tabs and newlines only locates the credentials: the rest stays as written.
    [`ht\ttps://zoe:${secret}@hub.example.com/a\nb`, "ht\ttps://hub.example.com/a\nb"],
    [`https://zoe:\t${secret}@hub.example.com/a\nb`, "https://hub.example.com/a\nb"],
    // After "//" a backslash does not end the authority: a password can hold one.
    [`https://zoe:p\\${secret}@hub.example.com/x`, "https://hub.example.com/x"],
    [`mqtt://zoe:${secret}\\@hub.example.com/x`, "mqtt://hub.example.com/x"],
    [`mqtts://zoe:${secret}\\@hub.example.com`, "mqtts://hub.example.com"],
  ];
  for (const [value, expected] of spellings) {
    // The exact result: the credentials are gone and the host is kept.
    assert.equal(redactUrlUserinfo(value), expected, JSON.stringify(value));
  }
  // A URL without credentials, or no URL at all, is returned exactly as given.
  for (const value of ["https:/hub.example.com/x", "not a url", "https://hub.example.com"]) {
    assert.equal(redactUrlUserinfo(value), value);
  }
  // The identity's own display path goes through the same helper.
  const shown = JSON.stringify(withoutSecretKeysOrUrlCredentials({ default_master: `https:/zoe:${secret}@hub.example.com` }));
  assert.ok(!shown.includes(secret), shown);
});

test("the redaction table of the Python SDK's question-deadlines-porting.md", () => {
  const cases: Array<[string, string]> = [
    ["\0https://user:pw@host", "\0https://host"],
    ["\0\fhttps:user:pw@host", "\0\fhttps:host"],
    ["\0//user:pw@host/x", "\0//host/x"],
    ["ht\ttps://user:pw@\nhost/a", "ht\ttps://\nhost/a"],
    ["ht\ttps:/user:p\nw@\r\nhost/a\nb", "ht\ttps:/\r\nhost/a\nb"],
    ["https://\tuser:pw@host", "https://\thost"],
    ["HTTPS://user:pw@Host/x?#", "HTTPS://Host/x?#"],
    ["https:user:pw@host", "https:host"],
    ["ws:/user:pw@host", "ws:/host"],
    ["https:///user:pw@host", "https:///host"],
    ["https:\\\\user:pw@host/a@b", "https:\\\\host/a@b"],
    ["https://user:pw@[::1/hive", "https://[::1/hive"],
    ["mqtts://user:pw@host:8883/a@b", "mqtts://host:8883/a@b"],
    ["mqtt:\\\\user:pw@host", "mqtt:\\\\host"],
    ["mqtt:/alice@example.com", "mqtt:/alice@example.com"],
    ["mqtt:///topic@name", "mqtt:///topic@name"],
    ["mqtt:alice@example.com", "mqtt:alice@example.com"],
    ["https://host/a@b", "https://host/a@b"],
  ];
  for (const [written, shown] of cases) {
    const name = JSON.stringify(written);
    assert.equal(redactUrlUserinfo(written), shown, name);
    // A string inside a hub or client map goes through the same function.
    assert.deepEqual(withoutSecretKeysOrUrlCredentials({ urls: [written] }), { urls: [shown] }, name);
  }
});

test("printing a selected endpoint shows no user:password@", () => {
  const leaked = "wss://zoe.berube:synthetic-pass@hub.example.invalid:8443/hive";
  const selected = selectDataPlaneEndpoint(HubDataPlaneEndpoints.from({ wss: leaked }), new HubProtocolSettings());
  assert.ok(selected);
  for (const text of [String(selected), inspect(selected), inspect({ endpoint: selected })]) {
    assert.ok(!text.includes("synthetic-pass") && !text.includes("zoe.berube"), text);
    assert.ok(text.includes("wss://hub.example.invalid:8443/hive"), text);
  }
  assert.deepEqual({ ...selected }, { protocol: "wss", endpoint: leaked });
});

test("a blank port hides no other spelling", () => {
  const port = (fields: Record<string, unknown>): number => new ThalovantIdentity({
    access_key: "ak", password: "pw", site_id: "site", default_master: "http://hub.local", ...fields,
  }).defaultPort;
  assert.equal(port({ defaultPort: "", port: 5681 }), 5681);
  assert.equal(port({ default_port: "", defaultPort: 5681 }), 5681);
  assert.equal(port({ defaultPort: null, port: 5681 }), 5681);
  assert.equal(port({ defaultPort: "  ", port: 5681 }), 5681);
  assert.equal(port({ defaultPort: "  " }), 5679);
  assert.equal(port({ hub_http_port: 5682, port: 5681, defaultPort: 5680 }), 5680);
  assert.throws(() => port({ defaultPort: "nope", port: 5681 }), ThalovantIdentityError);
});

test("a blank environment variable hides no other", t => {
  const values: Record<string, string> = {
    ACCESS_KEY: "ak", PASSWORD: "pw", SITE_ID: "site",
    HUB_HTTP_HOST: "", DEFAULT_MASTER: "http://hub.local",
    HUB_HTTP_PORT: "  ", DEFAULT_PORT: "5681",
    HUB_HTTP_PATH: "", DEFAULT_PATH: "/hive",
    HUB_WSS_HOST: "", HUB_WEBSOCKET_HOST: "wss://hub.local/ws",
  };
  const names = Object.keys(values).map(name => `ZOE_${name}`);
  t.after(() => { for (const name of names) delete process.env[name]; });
  for (const [name, value] of Object.entries(values)) process.env[`ZOE_${name}`] = value;
  const read = ThalovantIdentity.fromEnv("ZOE_");
  assert.equal(read.defaultMaster, "http://hub.local");
  assert.equal(read.defaultPort, 5681);
  assert.equal(read.defaultPath, "/hive");
  assert.equal(read.endpointFor("wss"), "wss://hub.local/ws");
});
