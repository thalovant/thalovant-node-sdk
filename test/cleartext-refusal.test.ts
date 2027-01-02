/**
 * `ws://` to a hub on another machine is refused unless the caller opts in.
 *
 * A hub's access key travels in the WebSocket URL's query. Over `wss://` TLS
 * covers it; over `ws://` anyone on the path reads it. So the WebSocket
 * transport builds no such URL for a host that is not this computer
 * (`localhost`, 127.0.0.0/8, `::1`) unless it was given `allowCleartext: true`,
 * and the refusal names the host and nothing else. The Python SDK has the same
 * rule (`allow_cleartext`).
 *
 * No test here opens a connection to another machine: a refused address is
 * refused before any socket, and an accepted one is only read as a URL.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";

import {
  HubSession,
  HubSessionPolicy,
  ThalovantCleartextRefusedError,
  ThalovantClient,
  ThalovantConnectionError,
  ThalovantHubRefusedError,
  ThalovantIdentity,
  ThalovantSubscription,
  type HubSessionClient,
} from "../src/index.js";
import { worthWaitingFor } from "../src/question.js";
import { HiveMindWSSTransport } from "../src/transport.js";

/** Made up for these tests: each must stay out of every refusal. */
const ACCESS_KEY = "synthetic-access-key-0123456789abcdef";
const PASSWORD = "synthetic-password-for-tests";
const USERINFO = "synthetic-userinfo";
const QUERY = "synthetic-query-ticket";

function identityAt(master: string): ThalovantIdentity {
  return new ThalovantIdentity({ access_key: ACCESS_KEY, password: PASSWORD, site_id: "site", default_master: master });
}

/** The refusal's one sentence, for the host a URL parser reads in `master`, an IPv6 one without its brackets. */
function refusalFor(master: string): string {
  return `Refusing ws:// to ${new URL(master).hostname.replace("[", "").replace("]", "")}: the access key would travel unencrypted. ` +
    "Use wss://, or set allowCleartext: true if you trust this network.";
}

/** Every form of an error a caller could print or log. */
function printedForms(error: Error): string[] {
  return [error.message, String(error), inspect(error), JSON.stringify(error), error.stack ?? ""];
}

/** The transport a client built for itself. */
function transportOf(client: ThalovantClient): HiveMindWSSTransport {
  const transport: unknown = Reflect.get(client, "transport");
  assert.ok(transport instanceof HiveMindWSSTransport);
  return transport;
}

const ELSEWHERE = [
  "ws://hub.example.test:5678",
  "ws://192.0.2.10:5678",
  "ws://10.0.0.5",
  "ws://[2001:db8::1]:5678",
  // Not loopback, though each may look like it.
  "ws://0.0.0.0:5678",
  "ws://128.0.0.1:5678",
  "ws://126.255.255.255:5678",
  "ws://localhost.example.test:5678",
  "ws://127.0.0.1.example.test:5678",
  "ws://[::ffff:127.0.0.1]:5678",
  "ws://[::2]:5678",
];

test("ws:// to another machine is refused by default, and the refusal names the host only", () => {
  for (const master of ELSEWHERE) {
    const transport = new HiveMindWSSTransport(identityAt(master));
    assert.throws(() => transport.endpoint, (error: unknown) => {
      assert.ok(error instanceof ThalovantCleartextRefusedError, `${master}: ${String(error)}`);
      // Still a connection error for code that catches those, and not the hub's refusal.
      assert.ok(error instanceof ThalovantConnectionError);
      assert.ok(!(error instanceof ThalovantHubRefusedError));
      assert.equal(error.message, refusalFor(master), master);
      assert.equal(error.host, new URL(master).hostname.replace("[", "").replace("]", ""), master);
      return true;
    });
  }
});

test("an IPv6 host is named without brackets, and no name is taken for this computer", () => {
  for (const [master, host] of [
    ["ws://[2001:db8::1]:5678", "2001:db8::1"],
    ["ws://Hub.Example.TEST", "hub.example.test"],
    ["ws://localhost.:5678", "localhost."],
  ]) {
    assert.throws(() => new HiveMindWSSTransport(identityAt(master)).endpoint, {
      message: `Refusing ws:// to ${host}: the access key would travel unencrypted. ` +
        "Use wss://, or set allowCleartext: true if you trust this network.",
    });
  }
});

test("a transport that refuses opens no socket and says so in its health", async () => {
  const master = "ws://hub.example.test:5678";
  const transport = new HiveMindWSSTransport(identityAt(master));
  await assert.rejects(transport.connect(5_000), { message: refusalFor(master) });
  const health = transport.healthcheck();
  assert.equal(health.connected, false);
  assert.equal(health.lastError, refusalFor(master));
  assert.equal(health.connection?.phase, "error");
  assert.equal(health.connection?.lastError, refusalFor(master));
  assert.equal(Reflect.get(transport, "socket"), undefined);
});

test("the refusal carries neither the key, the authorization, the query nor the userinfo", () => {
  const master = `ws://someone:${USERINFO}@hub.example.test:5678/socket?ticket=${QUERY}`;
  const transport = new HiveMindWSSTransport(identityAt(master));
  const secrets = [
    ACCESS_KEY,
    PASSWORD,
    USERINFO,
    QUERY,
    transport.authorization,
    encodeURIComponent(transport.authorization),
  ];
  assert.throws(() => transport.endpoint, (error: unknown) => {
    assert.ok(error instanceof ThalovantConnectionError);
    // The whole message, so the port, the path and the query's names are
    // known to be out of it too.
    assert.equal(
      error.message,
      "Refusing ws:// to hub.example.test: the access key would travel unencrypted. " +
        "Use wss://, or set allowCleartext: true if you trust this network.",
    );
    for (const form of printedForms(error)) {
      for (const secret of secrets) assert.ok(!form.includes(secret), "a refusal shows a secret");
    }
    return true;
  });
});

test("ws:// to this computer needs no opt-in: localhost, 127.0.0.0/8 and ::1", () => {
  const loopback = [
    "ws://localhost:5678",
    "ws://LOCALHOST:5678",
    "ws://127.0.0.1:5678",
    "ws://127.0.0.1",
    // Anywhere in 127.0.0.0/8, however the address is written.
    "ws://127.8.9.10:5678",
    "ws://127.255.255.254:5678",
    "ws://127.1:5678",
    "ws://[::1]:5678",
    "ws://[0:0:0:0:0:0:0:1]:5678",
  ];
  for (const master of loopback) {
    const transport = new HiveMindWSSTransport(identityAt(master));
    const url = new URL(transport.endpoint);
    assert.equal(url.protocol, "ws:", master);
    assert.equal(url.hostname, new URL(master).hostname, master);
    assert.equal(url.searchParams.get("authorization"), transport.authorization, master);
  }
});

test("allowCleartext: true lets ws:// reach another machine, and only true does", () => {
  for (const master of ELSEWHERE) {
    const transport = new HiveMindWSSTransport(identityAt(master), { allowCleartext: true });
    const url = new URL(transport.endpoint);
    assert.equal(url.protocol, "ws:", master);
    assert.equal(url.hostname, new URL(master).hostname, master);
    assert.equal(url.searchParams.get("authorization"), transport.authorization, master);
  }
  const master = "ws://hub.example.test:5678";
  for (const notTrue of [false, undefined, null, 0, 1, "true", "yes", {}]) {
    const transport = new HiveMindWSSTransport(identityAt(master), { allowCleartext: notTrue as unknown as boolean });
    assert.throws(() => transport.endpoint, { message: refusalFor(master) }, String(notTrue));
  }
});

test("wss:// is not affected, with the option or without", () => {
  for (const options of [{}, { allowCleartext: false }, { allowCleartext: true }]) {
    for (const master of ["wss://hub.example.test", "wss://192.0.2.10:5678", "wss://localhost:5678"]) {
      const transport = new HiveMindWSSTransport(identityAt(master), options);
      const url = new URL(transport.endpoint);
      assert.equal(url.protocol, "wss:");
      assert.equal(url.hostname, new URL(master).hostname);
      assert.equal(url.searchParams.get("authorization"), transport.authorization);
    }
  }
});

test("a client refuses at connect(), before any socket and before any Noise state is written", async (t) => {
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-cleartext-"));
  t.after(() => rm(noiseStateDir, { recursive: true, force: true }));
  const master = "ws://hub.example.test:5678";
  const client = new ThalovantClient(identityAt(master), { protocol: "wss", noiseStateDir });
  t.after(() => client.close());
  // A name under .test never resolves: had a socket been tried, the error
  // would be a failed lookup, not this sentence.
  await assert.rejects(client.connect(5_000), (error: unknown) => {
    assert.ok(error instanceof ThalovantConnectionError, String(error));
    assert.equal(error.message, refusalFor(master));
    for (const form of printedForms(error)) assert.ok(!form.includes(ACCESS_KEY), "a refusal shows a secret");
    return true;
  });
  const health = client.healthcheck();
  assert.equal(health.connected, false);
  assert.equal(health.lastError, refusalFor(master), "the health does not say why");
  assert.deepEqual(await readdir(noiseStateDir), [], "a key was made for a link that was refused");
  // Once more: the refusal is the same each time, not a leftover state.
  await assert.rejects(client.connect(5_000), { message: refusalFor(master) });
});

test("the option reaches the transport from the constructor and from every factory", async (t) => {
  const master = "ws://hub.example.test:5678";
  t.mock.method(ThalovantIdentity, "fromFile", async () => identityAt(master));
  t.mock.method(ThalovantIdentity, "fromConfig", async () => identityAt(master));
  t.mock.method(ThalovantIdentity, "fromEnv", () => identityAt(master));
  const build = async (options: { protocol: "wss"; allowCleartext?: boolean }): Promise<ThalovantClient[]> => [
    new ThalovantClient(identityAt(master), options),
    await ThalovantClient.fromIdentityFile("test-identity", options),
    await ThalovantClient.fromConfig({ ...options, path: "test-config" }),
    ThalovantClient.fromEnv(options),
  ];
  for (const client of await build({ protocol: "wss" })) {
    assert.throws(() => transportOf(client).endpoint, { message: refusalFor(master) });
  }
  for (const client of await build({ protocol: "wss", allowCleartext: false })) {
    assert.throws(() => transportOf(client).endpoint, { message: refusalFor(master) });
  }
  for (const client of await build({ protocol: "wss", allowCleartext: true })) {
    assert.equal(new URL(transportOf(client).endpoint).hostname, "hub.example.test");
  }
});

/** A session that is held to the refusal: its identity, and a folder for its Noise state. */
async function refusedSession(t: test.TestContext, options: { warm: boolean }): Promise<HubSession> {
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-cleartext-run-"));
  t.after(() => rm(noiseStateDir, { recursive: true, force: true }));
  const session = HubSession.forIdentity(identityAt("ws://hub.example.test:5678"), {
    client: { protocol: "wss", noiseStateDir },
    ...options,
  });
  t.after(() => session.close());
  return session;
}

/** How `running` ended, or a failure when it has not within `ms`. */
async function endedWithin(running: Promise<void>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`run() was still going after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([running.then(() => undefined, (error: unknown) => error), late]);
  } finally {
    clearTimeout(timer);
  }
}

test("run() rejects with the refusal at once", async (t) => {
  const session = await refusedSession(t, { warm: false });
  const error = await endedWithin(session.run(), 5_000);
  assert.ok(error instanceof ThalovantCleartextRefusedError, String(error));
  assert.equal(error.host, "hub.example.test");
  assert.equal(session.held, false);
});

test("run() does not wait out the retry that an earlier refused dial left", async (t) => {
  // The default policy: 10 seconds before the next attempt.
  const session = await refusedSession(t, { warm: true });
  await session.warm();
  assert.ok(session.retryAt > 0, "the warm-up dial was not made");
  const error = await endedWithin(session.run(), 5_000);
  assert.ok(error instanceof ThalovantCleartextRefusedError, String(error));
});

/** Short waits, so that a retry would show. */
const QUICK = new HubSessionPolicy(0.01, 0.02, 0.05, 0.01, 60);

test("run() dials a refused address once, and still retries any other connection error", async (t) => {
  let attempts = 0;
  const session = new HubSession(async () => {
    attempts += 1;
    if (attempts < 4) throw new ThalovantConnectionError("The network is down.");
    throw new ThalovantCleartextRefusedError("hub.example.test");
  }, { policy: QUICK, warm: false });
  t.after(() => session.close());
  const error = await endedWithin(session.run(), 5_000);
  assert.ok(error instanceof ThalovantCleartextRefusedError, String(error));
  assert.equal(attempts, 4);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(attempts, 4, "the refused address was dialled again");
});

test("a question does not wait for a refused address, even on a session that had a link", async (t) => {
  assert.equal(worthWaitingFor(new ThalovantCleartextRefusedError("hub.example.test")), false);
  assert.equal(worthWaitingFor(new ThalovantConnectionError("The link dropped.")), true);

  let phase = "ready";
  let attempts = 0;
  const client = {
    connectionInfo: () => ({ phase }),
    close: async () => undefined,
    ask: async () => assert.fail("the question was sent"),
    emit: async () => undefined,
    on: () => new ThalovantSubscription(() => undefined),
  } as unknown as HubSessionClient;
  const session = new HubSession(async () => {
    attempts += 1;
    if (attempts === 1) return client;
    throw new ThalovantCleartextRefusedError("hub.example.test");
  }, { policy: QUICK, warm: false });
  t.after(() => session.close());
  await session.warm();
  assert.equal(session.held, true);
  phase = "closed";
  await assert.rejects(session.ask("hello", { timeoutMs: 5_000 }), ThalovantCleartextRefusedError);
  // A question that waited would have looked for the link again.
  assert.equal(attempts, 2);
});

test("a session's question is told the same refusal", async (t) => {
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-cleartext-session-"));
  t.after(() => rm(noiseStateDir, { recursive: true, force: true }));
  const master = "ws://hub.example.test:5678";
  const session = HubSession.forIdentity(identityAt(master), {
    client: { protocol: "wss", noiseStateDir },
    connectTimeoutMs: 5_000,
    warm: false,
  });
  t.after(() => session.close());
  await assert.rejects(session.ask("hello", { timeoutMs: 5_000 }), (error: unknown) => {
    assert.ok(error instanceof ThalovantConnectionError, String(error));
    assert.equal(error.message, refusalFor(master));
    return true;
  });
});
