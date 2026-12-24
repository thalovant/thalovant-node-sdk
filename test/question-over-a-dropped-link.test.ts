/**
 * A question asked while the link to the hub is down, against a real socket.
 *
 * The hub is the v3 Noise hub of `v3-hub.ts` behind a `ws` server that is
 * closed and opened again on the same port: the connection is really cut, and
 * a redial is really refused until the hub is back.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";

import { ThalovantClient } from "../src/client.js";
import { ThalovantConnectionError } from "../src/errors.js";
import { ThalovantIdentity } from "../src/identity.js";
import { HubSession } from "../src/session.js";
import { HiveMindWSSTransport } from "../src/transport.js";
import { createV3HubPeer } from "./v3-hub.js";

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

class Hub {
  private server?: WebSocketServer;
  /** One key for every connection: the client pins it. */
  private readonly staticPrivateKey = Uint8Array.from(randomBytes(32));
  port = 0;
  /** Every question the hub was sent, in order. */
  readonly questions: string[] = [];
  /** Cut the connection as soon as a question has arrived, unanswered. */
  cutOnQuestion = false;
  holdMs = 0;

  async open(): Promise<void> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: this.port });
    await once(server, "listening");
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    server.on("connection", socket => {
      let read = 0;
      const peer = createV3HubPeer("secret", (data, binary) => socket.send(data, { binary }), { staticPrivateKey: this.staticPrivateKey });
      socket.on("message", (data: Buffer, isBinary: boolean) => {
        peer.onMessage(isBinary ? new Uint8Array(data) : data.toString());
        for (; read < peer.received.length; read += 1) {
          const message = JSON.parse(peer.received[read]) as {
            msg_type: string;
            payload: { type?: string; data?: { utterances?: string[] }; context?: Record<string, unknown> };
          };
          if (message.msg_type !== "bus" || message.payload.type !== "recognizer_loop:utterance") continue;
          const text = message.payload.data?.utterances?.[0] ?? "";
          this.questions.push(text);
          if (this.cutOnQuestion) { socket.terminate(); continue; }
          const context = message.payload.context ?? {};
          if (this.holdMs) {
            peer.sendBus({ type: "thalovant.runtime.waiting", data: {}, context: { ...context, thalovant_interim: true } });
            setTimeout(() => peer.sendBus({ type: "speak", data: { utterance: "back" }, context }), this.holdMs);
            continue;
          }
          peer.sendBus({ type: "speak", data: { utterance: `You said ${text}` }, context });
          peer.sendBus({ type: "ovos.utterance.handled", data: {}, context });
        }
      });
      peer.start();
    });
  }

  /** Cut every connection and stop listening: a redial is refused. */
  async goAway(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function setUp(t: TestContext): Promise<{ hub: Hub; identity: ThalovantIdentity; noiseStateDir: string }> {
  const hub = new Hub();
  await hub.open();
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-question-"));
  t.after(async () => {
    await hub.goAway();
    await rm(noiseStateDir, { recursive: true, force: true });
  });
  const identity = new ThalovantIdentity({
    access_key: "access", password: "secret", site_id: "site", default_master: `ws://127.0.0.1:${hub.port}`,
  });
  return { hub, identity, noiseStateDir };
}

function clientFor(t: TestContext, identity: ThalovantIdentity, noiseStateDir: string): ThalovantClient {
  const client = new ThalovantClient(identity, { protocol: "wss", noiseStateDir, replySettleMs: 50 });
  t.after(() => client.close().catch(() => undefined));
  return client;
}

async function noticed(client: { connectionInfo(): { phase: string } }): Promise<void> {
  for (let waited = 0; !["closed", "error"].includes(client.connectionInfo().phase); waited += 20) {
    assert.ok(waited < 5000, "the client never noticed its link go");
    await sleep(20);
  }
}

test("a question asked while the link is down is answered when it is back", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await noticed(client);
  const back = sleep(1500).then(() => hub.open());
  try {
    const reply = await client.ask("éteins la lumière de Zoé", { timeoutMs: 12_000 });
    assert.equal(reply.text, "You said éteins la lumière de Zoé");
  } finally {
    await back;
  }
  assert.deepEqual(hub.questions, ["one", "éteins la lumière de Zoé"]);
});

test("a question whose link dies before its first byte is sent once", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const transport = new HiveMindWSSTransport(identity, { noiseStateDir });
  const client = new ThalovantClient(identity, { transport, replySettleMs: 50 });
  t.after(() => client.close().catch(() => undefined));
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  const real = transport.emitBus.bind(transport);
  transport.emitBus = async (...args: Parameters<typeof real>) => {
    // The client has found its link ready; the socket goes now.
    transport.emitBus = real;
    (transport as unknown as { socket: { terminate(): void } }).socket.terminate();
    for (let waited = 0; transport.healthcheck().transportAlive; waited += 10) {
      assert.ok(waited < 5000);
      await sleep(10);
    }
    return real(...args);
  };
  assert.equal((await client.ask("two", { timeoutMs: 12_000 })).text, "You said two");
  assert.deepEqual(hub.questions, ["one", "two"]);
});

test("a question the hub received is never sent again", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  hub.cutOnQuestion = true;
  await assert.rejects(() => client.ask("set a timer", { timeoutMs: 4000 }));
  hub.cutOnQuestion = false;
  await sleep(1500);
  assert.deepEqual(hub.questions, ["one", "set a timer"]);
});

test("a link that stays away fails in the window, nothing goes late, and the next fails at once", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await noticed(client);
  let started = performance.now();
  await assert.rejects(() => client.ask("too late", { timeoutMs: 30_000 }), ThalovantConnectionError);
  assert.ok(performance.now() - started > 3000, "it did not wait for the link");
  assert.ok(performance.now() - started < 7500);
  started = performance.now();
  await assert.rejects(() => client.ask("too late again", { timeoutMs: 30_000 }), ThalovantConnectionError);
  assert.ok(performance.now() - started < 2000);
  await hub.open();
  await sleep(1500);
  assert.deepEqual(hub.questions, ["one"]);
  // A link that comes up again earns the wait again.
  assert.equal((await client.ask("four", { timeoutMs: 5000 })).text, "You said four");
  await hub.goAway();
  await noticed(client);
  const back = sleep(1500).then(() => hub.open());
  try {
    assert.equal((await client.ask("five", { timeoutMs: 12_000 })).text, "You said five");
  } finally {
    await back;
  }
});

test("a hub that was never there is said at once", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  await hub.goAway();
  const started = performance.now();
  await assert.rejects(() => client.ask("anyone", { timeoutMs: 30_000 }));
  assert.ok(performance.now() - started < 2000);
});

test("the caller's timeout ends the wait", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await noticed(client);
  const started = performance.now();
  await assert.rejects(() => client.ask("short", { timeoutMs: 1000 }));
  assert.ok(performance.now() - started < 2000);
});

test("closing the client, or aborting, ends the wait", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  assert.equal((await client.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await noticed(client);
  const abort = new AbortController();
  let asking = client.ask("never mind", { timeoutMs: 30_000, signal: abort.signal });
  setTimeout(() => abort.abort(), 1000);
  let started = performance.now();
  await assert.rejects(asking);
  assert.ok(performance.now() - started < 2500);
  asking = client.ask("never mind either", { timeoutMs: 30_000 });
  const outcome = assert.rejects(asking);
  await sleep(1000);
  started = performance.now();
  await client.close();
  await outcome;
  assert.ok(performance.now() - started < 2000);
  await hub.open();
  await sleep(1500);
  assert.deepEqual(hub.questions, ["one"]);
});

test("a session waits for its link to come back", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const session = HubSession.forIdentity(identity, {
    warm: false, client: { protocol: "wss", noiseStateDir, replySettleMs: 50 },
  });
  t.after(() => session.close().catch(() => undefined));
  assert.equal((await session.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await sleep(500);
  const back = sleep(1500).then(() => hub.open());
  try {
    assert.equal((await session.ask("two", { timeoutMs: 12_000 })).text, "You said two");
  } finally {
    await back;
  }
  assert.deepEqual(hub.questions, ["one", "two"]);
});

test("a redial that hangs does not outlast the question's window", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  let dials = 0;
  let firstClient: ThalovantClient | undefined;
  const session = new HubSession(async () => {
    dials += 1;
    if (dials === 1) {
      firstClient = clientFor(t, identity, noiseStateDir);
      await firstClient.connect();
      return firstClient;
    }
    if (dials === 2) throw new ThalovantConnectionError("refused");
    return new Promise<never>(() => undefined);
  }, { warm: false });
  assert.equal((await session.ask("one", { timeoutMs: 5000 })).text, "You said one");
  await hub.goAway();
  await noticed(firstClient!);
  const started = performance.now();
  await assert.rejects(() => session.ask("stuck", { timeoutMs: 30_000 }), /not back in time/);
  assert.ok(performance.now() - started < 7500);
  assert.equal(dials, 3);
  assert.deepEqual(hub.questions, ["one"]);
});

test("a queued answer survives the default 12s over an encrypted socket", async t => {
  const { hub, identity, noiseStateDir } = await setUp(t);
  const client = clientFor(t, identity, noiseStateDir);
  hub.holdMs = 13_000;
  assert.equal((await client.ask("ready?")).text, "back");
  assert.deepEqual(hub.questions, ["ready?"]);
});
