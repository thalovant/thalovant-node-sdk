/**
 * A send that returns means the hub holds the session.
 *
 * In XXpsk2 the client's static key travels in the last handshake message.
 * The client writes it and is ready to send; a hub that accepts says nothing,
 * a hub that refuses closes. A fire-and-forget send that returns as soon as
 * its frame is written reports success on a link the hub is closing.
 *
 * The fake hub refuses the way a real network shows it: it completes the
 * handshake, READS the client's next frames without answering, and then
 * closes. A hub that closes at once would make the write fail on a loopback
 * socket and hide the hole. The cases are the Python SDK's
 * (`tests/test_sent_means_the_hub_has_it.py`).
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";

import {
  HiveMindHttpTransport,
  HiveMindMqttTransport,
  HiveMindWSSTransport,
  HubSession,
  REFUSAL_SETTLE_MS,
  ThalovantClient,
  ThalovantClientKeyRejectedError,
  ThalovantConnectionError,
  ThalovantHubRefusedError,
  ThalovantIdentity,
  type EventContext,
  type HiveMessage,
  type HiveMindRuntimeTransport,
  type TransportHealth,
} from "../src/index.js";
import { hexToBytes } from "../src/bytes.js";
import { Moves } from "../src/moves.js";
import { NotSentError } from "../src/question.js";
import { SessionVerdict, VERDICT_WAIT_LIMIT_MS } from "../src/transport-core.js";
import { httpsHub, MqttBroker } from "./carrier-hub.js";
import { createV3HubPeer } from "./v3-hub.js";

const HUB_KEY = new Uint8Array(32).fill(9);
const PASSWORD = "the-right-password";
/** Well under the refusal window: a send that took this long did not wait for it. */
const NO_WAIT_MS = 400;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How the hub ends a link it does not keep. */
interface Refusal {
  /** Encrypted frames to read first: 1 is the HELLO, 2 the HELLO and one message. */
  afterFrames: number;
  /** The close code; undefined closes with no status (1005 at the client). */
  code?: number;
  /** Wait this long after the last frame before closing. */
  delayMs?: number;
  /** Hold the event loop this long right after the close is written. */
  holdLoopMs?: number;
}

interface Link {
  /** The pattern the client chose: "XX" or "KK". */
  pattern: string;
  /** The frames the client sent after the handshake, decrypted. */
  received: string[];
}

/**
 * A hub on a loopback WebSocket: the responder side of the real v3 Noise
 * handshake, then silence, a frame, or a close, as the test says.
 */
class FakeHub {
  refusal?: Refusal;
  /** Send one encrypted frame as soon as the HELLO is read. */
  speakAfterHello = false;
  /** Pin the client's key on first contact and offer KK from then on. */
  offerKk = false;
  readonly links: Link[] = [];
  private clientKey?: Uint8Array;
  private server?: WebSocketServer;

  async start(): Promise<void> {
    this.server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(this.server, "listening");
    this.server.on("connection", (socket) => this.serve(socket));
  }

  async stop(): Promise<void> {
    // Each socket is waited for: the server reports itself closed before its
    // sockets have let go of their timers, and a later test mocks timers.
    const sockets = [...(this.server?.clients ?? [])];
    const closed = sockets.map((socket) => once(socket, "close"));
    for (const socket of sockets) socket.terminate();
    await Promise.all(closed);
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  identity(): ThalovantIdentity {
    return new ThalovantIdentity({
      access_key: "access",
      password: PASSWORD,
      site_id: "kitchen",
      default_master: `ws://127.0.0.1:${(this.server!.address() as AddressInfo).port}`,
    });
  }

  /** Every message the hub read after a HELLO, across links: `[type, ...]` of the bus events and hive kinds. */
  messages(): string[] {
    return this.links.flatMap((link) => link.received.slice(1).map((frame) => {
      const message = JSON.parse(frame) as { msg_type: string; payload?: { type?: string } };
      return message.msg_type === "bus" ? String(message.payload?.type) : message.msg_type;
    }));
  }

  private serve(socket: WebSocket): void {
    const peer = createV3HubPeer(PASSWORD, (data, binary) => socket.send(data, { binary }), {
      staticPrivateKey: HUB_KEY,
      pinnedClientKey: this.offerKk ? this.clientKey : undefined,
    });
    const link: Link = { pattern: "", received: peer.received };
    this.links.push(link);
    const refusal = this.refusal;
    let closing = false;
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const pattern = (JSON.parse(data.toString()) as { payload?: { noise?: { pattern?: string } } }).payload?.noise?.pattern;
        if (pattern) link.pattern = pattern.slice(0, 2);
      }
      const before = peer.received.length;
      peer.onMessage(isBinary ? new Uint8Array(data) : data.toString());
      if (peer.clientStaticKey && !this.clientKey) this.clientKey = hexToBytes(peer.clientStaticKey);
      if (peer.received.length === before) return;
      if (this.speakAfterHello && peer.received.length === 1) peer.sendBus({ type: "hub.ready", data: {}, context: {} });
      if (!refusal || closing || peer.received.length < refusal.afterFrames) return;
      closing = true;
      const close = (): void => {
        if (refusal.code === undefined) socket.close();
        else socket.close(refusal.code);
        if (refusal.holdLoopMs) {
          // The close is on the wire and nothing in this process runs until
          // the hold ends: the client shares this event loop.
          const until = performance.now() + refusal.holdLoopMs;
          while (performance.now() < until) { /* hold the loop */ }
        }
      };
      if (refusal.delayMs) setTimeout(close, refusal.delayMs);
      else close();
    });
    peer.start();
  }
}

interface Scene {
  hub: FakeHub;
  /** The folder the client's Noise key and pins are in. */
  folder: string;
  client(): ThalovantClient;
}

/**
 * One folder for the whole file: the client keeps its Noise key and its
 * derived pre-shared key there, so only the first link pays for argon2id.
 * Every hub here has the same static key and a memory of its own.
 */
let root = "";
let previousConfigHome: string | undefined;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "thalovant-sent-"));
  // Nothing of this machine's own configuration is read or written.
  previousConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
});

after(async () => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
  await rm(root, { recursive: true, force: true });
});

async function scene(t: test.TestContext, configure: (hub: FakeHub) => void = () => undefined): Promise<Scene> {
  const folder = join(root, "noise");
  const hub = new FakeHub();
  configure(hub);
  await hub.start();
  const clients: ThalovantClient[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await hub.stop();
  });
  return {
    hub,
    folder,
    client: () => {
      const client = new ThalovantClient(hub.identity(), { protocol: "wss", noiseStateDir: folder });
      clients.push(client);
      return client;
    },
  };
}

/** Wait until the hub has read `count` messages after the HELLOs: a send returns when its frame is written. */
async function hubRead(hub: FakeHub, count: number): Promise<string[]> {
  const until = performance.now() + 2_000;
  while (hub.messages().length < count && performance.now() < until) await delay(5);
  return hub.messages();
}

const outcome = <T>(work: Promise<T>): Promise<unknown> => work.then(() => "returned", (error: unknown) => error);

function assertKeyRejected(error: unknown, folder: string): void {
  assert.ok(error instanceof ThalovantClientKeyRejectedError, `expected the client-key-rejected error, got: ${String(error)}`);
  assert.ok(error instanceof ThalovantHubRefusedError);
  assert.equal(error.keyFolder, folder, "it names the key folder in use");
}

/** Every public send that waits for no answer, with the message the hub reads for it. */
const SENDS: Array<{ name: string; reads: string; send(client: ThalovantClient): Promise<void> }> = [
  { name: "emit", reads: "test.event", send: (client) => client.emit("test.event", { n: 1 }) },
  {
    name: "reply",
    reads: "test.answer",
    send: (client) => client.reply({ context: { source: "skill", destination: "kitchen" } }, "test.answer", { ok: true }),
  },
  { name: "sendUtterance", reads: "recognizer_loop:utterance", send: (client) => client.sendUtterance("allume la lumière, Zoé Bérubé") },
  { name: "sendAction", reads: "recognizer_loop:utterance", send: (client) => client.sendAction("lights_on", { title: "Lights" }) },
  { name: "sendCode", reads: "recognizer_loop:utterance", send: (client) => client.sendCode("4921") },
  { name: "propagate", reads: "propagate", send: (client) => client.propagate("test.event") },
  { name: "escalate", reads: "escalate", send: (client) => client.escalate("test.event") },
  { name: "broadcast", reads: "broadcast", send: (client) => client.broadcast("test.event") },
  { name: "conversation.sendUtterance", reads: "recognizer_loop:utterance", send: (client) => client.conversation().sendUtterance("bonjour") },
  { name: "conversation.sendAction", reads: "recognizer_loop:utterance", send: (client) => client.conversation().sendAction("lights_on") },
  { name: "conversation.sendCode", reads: "recognizer_loop:utterance", send: (client) => client.conversation().sendCode("4921") },
];

for (const { name, reads, send } of SENDS) {
  for (const code of [1008, undefined]) {
    test(`${name}() on a link the hub refuses (it reads the message, then closes with ${code ?? "no status"}) rejects with the client-key-rejected error`, async (t) => {
      const { hub, folder, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 2, code }; });
      const client = build();
      await client.connect(10_000);
      assertKeyRejected(await outcome(send(client)), folder);
      assert.deepEqual(hub.messages(), [reads], "the hub read the message, once, on one link");
      assert.equal(hub.links.length, 1, "nothing was dialled or written again");
    });
  }
}

for (const code of [1008, undefined]) {
  test(`HubSession.emit() and reply() on a link the hub refuses (${code ?? "no status"}) reject with the client-key-rejected error`, async (t) => {
    const { hub, folder, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 2, code }; });
    for (const send of [
      (session: HubSession) => session.emit("test.event", {}),
      (session: HubSession) => session.reply({ context: { source: "skill", destination: "kitchen" } }, "test.answer"),
    ]) {
      const session = new HubSession(async () => {
        const client = build();
        await client.connect(10_000);
        return client;
      }, { warm: false });
      try {
        assertKeyRejected(await outcome(send(session)), folder);
      } finally {
        await session.close();
      }
    }
    assert.deepEqual(hub.messages(), ["test.event", "test.answer"]);
  });
}

/** A session on a real client, with a question under way that the hub has read. */
async function asking(t: test.TestContext): Promise<{ session: HubSession; hub: FakeHub; withdraw(): Promise<void> }> {
  const { hub, client: build } = await scene(t);
  const session = new HubSession(async () => {
    const client = build();
    await client.connect(10_000);
    return client;
  }, { warm: false, settleSeconds: 0 });
  const controller = new AbortController();
  const question = outcome(session.ask("one", { timeoutMs: 20_000, signal: controller.signal }));
  const withdraw = async (): Promise<void> => {
    controller.abort();
    await question;
  };
  t.after(async () => {
    await withdraw();
    await session.close();
  });
  while (hub.messages().length < 1) await delay(5);
  return { session, hub, withdraw };
}

test("a reply that cannot be encoded fails at once and leaves the link to the question", async (t) => {
  const { session, hub } = await asking(t);
  const reply = outcome(session.reply({ context: {} }, "test.answer", { value: 1n }));
  assert.ok(await Promise.race([reply, delay(2_000)]) instanceof TypeError);
  assert.ok(session.connected);
  assert.equal(await outcome(session.reply({ context: {} }, "test.answer", { value: 1 })), "returned");
  assert.deepEqual(await hubRead(hub, 2), ["recognizer_loop:utterance", "test.answer"]);
  assert.equal(hub.links.length, 1);
});

test("a reply whose link a move closes before the hub's verdict rejects", async (t) => {
  const { hub, client: build } = await scene(t);
  const session = new HubSession(async () => {
    const client = build();
    await client.connect(10_000);
    return client;
  }, { warm: false, settleSeconds: 0 });
  t.after(() => session.close());
  let address = "";
  const moves = new Moves({ look: async () => address, clock: () => 0, lookMs: 20 });
  const run = (session as unknown as { runWatching(moves: Moves): Promise<void> }).runWatching(moves);
  while (!session.connected) await delay(5);
  const reply = outcome(session.reply({ context: {} }, "test.answer"));
  await hubRead(hub, 1);
  address = "198.51.100.7";
  const error = await reply;
  assert.ok(error instanceof ThalovantConnectionError, String(error));
  await session.close();
  await run;
});

test("a reply whose link a move closed rejects on a client that has connected again", async (t) => {
  const { hub, client: build } = await scene(t);
  const client = build();
  const { transport } = client as unknown as { transport: { emitBus(...args: unknown[]): Promise<void> } };
  const emitBus = transport.emitBus.bind(transport);
  let release = (): void => undefined;
  const written = new Promise<void>((resolve) => { release = resolve; });
  transport.emitBus = async (...args) => {
    await emitBus(...args);
    await written;
  };
  const session = new HubSession(async () => {
    await client.connect(10_000);
    return client;
  }, { warm: false, settleSeconds: 0 });
  t.after(() => session.close());
  let address = "";
  const moves = new Moves({ look: async () => address, clock: () => 0, lookMs: 20 });
  const run = (session as unknown as { runWatching(moves: Moves): Promise<void> }).runWatching(moves);
  while (!session.connected) await delay(5);
  const reply = outcome(session.reply({ context: {} }, "test.answer"));
  await hubRead(hub, 1);
  address = "198.51.100.7";
  while (hub.links.length < 2 || !session.connected) await delay(5);
  release();
  const error = await reply;
  assert.ok(error instanceof ThalovantConnectionError, String(error));
  await session.close();
  await run;
});

test("closing the session while a reply waits ends the wait without an error", async (t) => {
  const { hub, client: build } = await scene(t);
  const session = new HubSession(async () => {
    const client = build();
    await client.connect(10_000);
    return client;
  }, { warm: false });
  await session.warm();
  const reply = outcome(session.reply({ context: {} }, "test.answer"));
  await hubRead(hub, 1);
  await session.close();
  assert.equal(await reply, "returned");
});

/** A WebSocket transport whose next writes wait, so a close can win the race against them. */
class HeldWrites extends HiveMindWSSTransport {
  hold?: Promise<void>;
  protected override async sendNoiseFrame(frame: Uint8Array): Promise<void> {
    if (this.hold) await this.hold;
    await super.sendNoiseFrame(frame);
  }
}

for (const code of [1008, undefined]) {
  test(`the hub closes (${code ?? "no status"}) before the write: the send fails with the refusal, not "not connected"`, async (t) => {
    const { hub, folder } = await scene(t, (fake) => { fake.refusal = { afterFrames: 1, code }; });
    const transport = new HeldWrites(hub.identity(), { noiseStateDir: folder });
    const client = new ThalovantClient(hub.identity(), { transport });
    t.after(() => client.close());
    await client.connect(10_000);
    transport.hold = delay(150); // the hub's close is read while the write waits
    assertKeyRejected(await outcome(client.emit("test.event")), folder);
    assert.deepEqual(hub.messages(), [], "nothing reached the hub");
    assert.equal(client.connectionInfo().refused, true);
    assert.equal(client.connectionInfo().clientKeyRejected, true);
  });
}

test("a link the hub already refused is dialled again by the next send, and its refusal is raised again", async (t) => {
  const { hub, folder, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 1, code: 1008 }; });
  const client = build();
  await client.connect(10_000);
  await delay(150); // the close has been read: the link is down, and known refused
  assert.equal(client.connectionInfo().refused, true);
  assertKeyRejected(await outcome(client.emit("test.event")), folder);
  assert.equal(hub.links.length, 2, "one new link, not more");
});

test("a close that is not a refusal (1011) inside the window rejects with the connection error, not a refusal", async (t) => {
  const { hub, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 2, code: 1011 }; });
  const client = build();
  await client.connect(10_000);
  const error = await outcome(client.emit("test.event"));
  assert.ok(error instanceof ThalovantConnectionError, String(error));
  assert.ok(!(error instanceof ThalovantHubRefusedError), "a hub in trouble is not a hub refusing the key");
  assert.deepEqual(hub.messages(), ["test.event"]);
});

test("the first send on a silent first-contact link returns once the window has passed, and the hub has the message once", async (t) => {
  const { hub, client: build } = await scene(t);
  const client = build();
  await client.connect(10_000);
  assert.equal(client.healthcheck().confirmed, false, "the handshake alone is not the hub's acceptance");
  const started = performance.now();
  await client.emit("test.event");
  const took = performance.now() - started;
  // The window is counted from the end of the handshake, a moment before `started`.
  assert.ok(took >= REFUSAL_SETTLE_MS - 100 && took < REFUSAL_SETTLE_MS + 1_000, `took ${Math.round(took)} ms`);
  assert.equal(hub.links[0].pattern, "XX");
  assert.deepEqual(hub.messages(), ["test.event"]);
  assert.equal(client.healthcheck().confirmed, true);
  // The link is proven now: nothing waits any more.
  const again = performance.now();
  await client.sendUtterance("encore");
  assert.ok(performance.now() - again < NO_WAIT_MS);
});

test("a frame is on the wire at once: the wait comes after the write, not before it", async (t) => {
  const { hub, client: build } = await scene(t);
  const client = build();
  await client.connect(10_000);
  const sending = client.emit("test.event");
  await delay(150);
  assert.deepEqual(hub.messages(), ["test.event"], "the hub has it long before the window ends");
  await sending;
});

test("a link opened with KK does not wait", async (t) => {
  const { hub, client: build } = await scene(t, (fake) => { fake.offerKk = true; });
  const first = build();
  await first.connect(10_000); // first contact: XX, and both sides pin
  await first.close();
  const client = build();
  await client.connect(10_000);
  assert.equal(hub.links[1].pattern, "KK");
  assert.equal(client.healthcheck().confirmed, true, "the hub answered KK with the key it pinned");
  const started = performance.now();
  await client.emit("test.event");
  assert.ok(performance.now() - started < NO_WAIT_MS, "no wait after KK");
  assert.deepEqual(await hubRead(hub, 1), ["test.event"]);
});

test("a link the hub has already spoken on does not wait", async (t) => {
  const { hub, client: build } = await scene(t, (fake) => { fake.speakAfterHello = true; });
  const client = build();
  const heard = new Promise<void>((resolve) => client.on("hub.ready", () => resolve()));
  await client.connect(10_000);
  await heard;
  assert.equal(client.healthcheck().confirmed, true);
  const started = performance.now();
  await client.emit("test.event");
  assert.ok(performance.now() - started < NO_WAIT_MS, "no wait once the hub has sent a frame");
  assert.deepEqual(await hubRead(hub, 1), ["test.event"]);
});

test("a link older than the window does not wait, and a close with a refusal code after it is a drop", async (t) => {
  const { hub, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 2, code: 1008 }; });
  const client = build();
  await client.connect(10_000);
  await delay(REFUSAL_SETTLE_MS + 150);
  assert.equal(client.healthcheck().confirmed, true);
  const started = performance.now();
  await client.emit("test.event"); // the hub closes on it, later than a refusal comes
  assert.ok(performance.now() - started < NO_WAIT_MS);
  assert.deepEqual(await hubRead(hub, 1), ["test.event"]);
  await delay(100);
  assert.equal(client.connectionInfo().phase, "closed");
  assert.notEqual(client.connectionInfo().refused, true, "past the window the same close is a drop");
});

test("closing the client while a send waits ends the wait without an error", async (t) => {
  const { client: build } = await scene(t);
  const client = build();
  await client.connect(10_000);
  const sending = outcome(client.emit("test.event"));
  await delay(100);
  const started = performance.now();
  await client.close();
  assert.equal(await sending, "returned");
  assert.ok(performance.now() - started < NO_WAIT_MS, "it did not wait out the window");
});

test("a teardown of the link while a send waits ends the wait at once with the connection error", async (t) => {
  const { hub, folder } = await scene(t);
  const transport = new HiveMindWSSTransport(hub.identity(), { noiseStateDir: folder });
  const client = new ThalovantClient(hub.identity(), { transport });
  t.after(() => client.close());
  await client.connect(10_000);
  const sending = outcome(client.emit("test.event"));
  await delay(100);
  const started = performance.now();
  await transport.disconnect(); // not the caller closing the client
  const error = await sending;
  assert.ok(performance.now() - started < NO_WAIT_MS);
  assert.ok(error instanceof ThalovantConnectionError, String(error));
  assert.ok(!(error instanceof ThalovantHubRefusedError), "this side ended the link: the hub refused nothing");
});

for (const code of [1008, undefined]) {
  test(`the program holds the event loop past the window while the hub's close (${code ?? "no status"}) is on the socket: the refusal, not a return`, async (t) => {
    // The hub closes as it reads the message, and the loop is then held until
    // well after the window: when it runs again, the window's timer is due
    // and the close is still unread on the socket.
    const { hub, folder, client: build } = await scene(t, (fake) => {
      fake.refusal = { afterFrames: 2, code, holdLoopMs: REFUSAL_SETTLE_MS + 250 };
    });
    const client = build();
    await client.connect(10_000);
    assertKeyRejected(await outcome(client.emit("test.event")), folder);
    assert.deepEqual(hub.messages(), ["test.event"]);
    assert.equal(client.connectionInfo().refused, true, "read late, but sent in time: still the refusal");
    assert.equal(client.connectionInfo().clientKeyRejected, true);
  });
}

// -- The client's own rules, on a transport the test drives -----------------

/** A transport that is up as soon as it is asked, with a verdict the test settles. */
class DrivenTransport extends EventTarget implements HiveMindRuntimeTransport {
  up = false;
  verdict?: SessionVerdict;
  written: string[] = [];
  /** Runs in place of the write. */
  onWrite?: (type: string) => Promise<void> | void;
  /** How long disconnect() takes. */
  cleanupMs = 0;
  /** A transport that says nothing about the session when it is taken down. */
  silentDisconnect = false;

  async connect(): Promise<void> {
    this.up = true;
    this.verdict ??= new SessionVerdict(true);
  }

  async disconnect(): Promise<void> {
    this.up = false;
    if (!this.silentDisconnect) this.verdict?.end();
    if (this.cleanupMs) await delay(this.cleanupMs);
  }

  healthcheck(): TransportHealth {
    return { connected: this.up, handshakeComplete: this.up, transportAlive: this.up, confirmed: this.up && this.verdict?.accepted === true };
  }

  sessionVerdict(): SessionVerdict | undefined {
    return this.verdict;
  }

  async emitBus(eventType: string, _data: Record<string, unknown>, _context: EventContext): Promise<void> {
    if (this.onWrite) await this.onWrite(eventType);
    else this.written.push(eventType);
  }

  async sendHiveMessage(message: HiveMessage): Promise<void> {
    if (this.onWrite) await this.onWrite(message.msg_type);
    else this.written.push(message.msg_type);
  }
}

function driven(t: test.TestContext): { transport: DrivenTransport; client: ThalovantClient } {
  const transport = new DrivenTransport();
  const client = new ThalovantClient(
    new ThalovantIdentity({ access_key: "access", password: PASSWORD, site_id: "kitchen", default_master: "wss://hub.invalid" }),
    { transport },
  );
  t.after(() => client.close().catch(() => undefined));
  return { transport, client };
}

const folders = (keyFolder: string) => () => ({ keyFolder, otherKeyFolder: `${keyFolder}-other` });

test("the write fails because the link is gone, and the hub's close is read a moment later: the refusal", async (t) => {
  const { transport, client } = driven(t);
  const verdict = new SessionVerdict(true, folders("/keys/here"));
  transport.verdict = verdict;
  transport.onWrite = () => {
    setTimeout(() => verdict.end(true), 30); // the reader hands the close over after the write failed
    throw new NotSentError("HiveMind WSS transport is not connected.");
  };
  const error = await outcome(client.emit("test.event"));
  assertKeyRejected(error, "/keys/here");
  assert.equal((error as ThalovantClientKeyRejectedError).otherKeyFolder, "/keys/here-other");
});

test("a write that fails on a link that ended without a refusal keeps its own error", async (t) => {
  const { transport, client } = driven(t);
  const verdict = new SessionVerdict(true);
  transport.verdict = verdict;
  transport.onWrite = () => {
    verdict.end();
    throw new NotSentError("HiveMind WSS transport is not connected.");
  };
  const error = await outcome(client.sendUtterance("bonjour"));
  assert.ok(error instanceof NotSentError, String(error));
});

test("the refusal is read and the caller closes the client, after the write and before the send looks: still the refusal", async (t) => {
  const { transport, client } = driven(t);
  const verdict = new SessionVerdict(true, folders("/keys/here"));
  transport.verdict = verdict;
  transport.onWrite = () => {
    verdict.end(true);
    void client.close();
  };
  assertKeyRejected(await outcome(client.emit("test.event")), "/keys/here");
});

test("the caller closes the client while a send waits and the cleanup is slow: the send returns at once, without an error", async (t) => {
  const { transport, client } = driven(t);
  transport.cleanupMs = 600;
  const sending = outcome(client.sendAction("lights_on"));
  await delay(20);
  const started = performance.now();
  const closing = client.close();
  assert.equal(await sending, "returned");
  assert.ok(performance.now() - started < 200, "woken when the close starts, not when it is done");
  await closing;
});

test("the caller's signal ends the wait: the send rejects as aborted, and a refusal already read still wins", async (t) => {
  const { transport, client } = driven(t);
  const aborting = new AbortController();
  const started = performance.now();
  const sending = outcome(client.emit("test.event", {}, {}, { signal: aborting.signal }));
  await delay(20);
  aborting.abort();
  const error = await sending;
  assert.ok(error instanceof Error && error.name === "AbortError", String(error));
  assert.ok(performance.now() - started < 300, "woken by the signal, not by the window");
  assert.deepEqual(transport.written, ["test.event"]);

  const verdict = new SessionVerdict(true, folders("/keys/here"));
  transport.verdict = verdict;
  const refused = new AbortController();
  transport.onWrite = () => {
    verdict.end(true);
    refused.abort();
  };
  assertKeyRejected(await outcome(client.emit("test.event", {}, {}, { signal: refused.signal })), "/keys/here");
});

test("a signal that aborts during the write ends the send at once, as aborted", async (t) => {
  const { transport, client } = driven(t);
  const aborting = new AbortController();
  transport.onWrite = () => aborting.abort(); // no abort event will fire for the wait that follows
  const started = performance.now();
  const error = await outcome(client.emit("test.event", {}, {}, { signal: aborting.signal }));
  assert.ok(error instanceof Error && error.name === "AbortError", String(error));
  assert.ok(performance.now() - started < 300, "not held until the wait's limit");
});

test("the write fails and the caller's signal aborts while the close is awaited: the write's own error, at once", async (t) => {
  const { transport, client } = driven(t);
  const aborting = new AbortController();
  transport.onWrite = () => {
    setTimeout(() => aborting.abort(), 20);
    throw new NotSentError("HiveMind WSS transport is not connected.");
  };
  const started = performance.now();
  const error = await outcome(client.emit("test.event", {}, {}, { signal: aborting.signal }));
  assert.ok(error instanceof NotSentError, String(error));
  assert.ok(performance.now() - started < 300, "woken by the signal, not by the wait's limit");
});

test("the caller closes the client during the write, on a transport that then says nothing: the send returns at once", async (t) => {
  const { transport, client } = driven(t);
  transport.silentDisconnect = true;
  transport.onWrite = () => {
    void client.close(); // before the send has begun to wait: this close wakes nobody
  };
  const started = performance.now();
  assert.equal(await outcome(client.emit("test.event")), "returned");
  assert.ok(performance.now() - started < 300, "not held until the wait's limit");
});

test("two refused sessions in a row: a send that wrote on the first gets the first one's refusal", async (t) => {
  const { transport, client } = driven(t);
  const first = new SessionVerdict(true, folders("/keys/first"));
  const second = new SessionVerdict(true, folders("/keys/second"));
  transport.verdict = first;
  const sending = outcome(client.emit("test.event"));
  await delay(20);
  transport.verdict = second; // the transport has moved on to another session
  second.end(true);
  first.end(true);
  assertKeyRejected(await sending, "/keys/first");
});

test("a session the transport moved on from, that the hub then confirms, is a send that returns", async (t) => {
  const { transport, client } = driven(t);
  const first = new SessionVerdict(true);
  transport.verdict = first;
  const sending = outcome(client.propagate("test.event"));
  await delay(20);
  transport.verdict = new SessionVerdict(true);
  transport.verdict.end(true); // a later session's refusal is not this send's
  first.accept();
  assert.equal(await sending, "returned");
});

test("a verdict settles once: a close after the hub confirmed the session changes nothing", () => {
  const verdict = new SessionVerdict(true, folders("/keys/here"));
  verdict.accept();
  verdict.end(true);
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.refusal(), undefined);
  const refused = new SessionVerdict(false);
  refused.end(true);
  refused.accept();
  assert.equal(refused.accepted, false);
  const refusal = refused.refusal();
  assert.ok(refusal instanceof ThalovantHubRefusedError && !(refusal instanceof ThalovantClientKeyRejectedError), "after KK it is a plain refusal");
  assert.notEqual(refused.refusal(), refusal, "each caller gets its own error");
});

test("a wait that runs out of time is an error, never acceptance", async (t) => {
  const { transport, client } = driven(t);
  await client.connect();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sending = outcome(client.emit("test.event"));
  await new Promise((resolve) => setImmediate(resolve)); // the write is done, the wait has begun
  assert.deepEqual(transport.written, ["test.event"]);
  t.mock.timers.tick(VERDICT_WAIT_LIMIT_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1);
  const error = await sending;
  t.mock.timers.reset();
  assert.ok(error instanceof ThalovantConnectionError && !(error instanceof ThalovantHubRefusedError), String(error));
  assert.match((error as Error).message, /did not confirm the session in time/);
  assert.deepEqual(transport.written, ["test.event"], "never written twice");
});

test("a transport that has no verdict to give is not waited on", async (t) => {
  const { transport, client } = driven(t);
  (transport as { sessionVerdict?: unknown }).sessionVerdict = undefined;
  const started = performance.now();
  await client.emit("test.event");
  await client.broadcast("test.event");
  assert.ok(performance.now() - started < NO_WAIT_MS);
  assert.deepEqual(transport.written, ["test.event", "broadcast"]);
});

// -- Health ------------------------------------------------------------------

for (const refusal of [
  { afterFrames: 1, code: 1008, delayMs: 200 },
  { afterFrames: 1, code: undefined, delayMs: 200 },
  { afterFrames: 1, code: 1008 },
  { afterFrames: 1, code: undefined },
] as Refusal[]) {
  const when = refusal.delayMs ? `${refusal.delayMs} ms after reading the HELLO` : "as the handshake ends";
  test(`checkHealth() on a link the hub refuses (${refusal.code ?? "no status"}, ${when}) rejects with the refusal`, async (t) => {
    const { folder, client: build } = await scene(t, (fake) => { fake.refusal = refusal; });
    const client = build();
    assertKeyRejected(await outcome(client.checkHealth(10_000)), folder);
  });
}

test("checkHealth(): a refusal already read wins over the caller's signal", async (t) => {
  const { transport, client } = driven(t);
  const verdict = new SessionVerdict(true, folders("/keys/here"));
  transport.verdict = verdict;
  const aborting = new AbortController();
  const checking = outcome(client.checkHealth(undefined, aborting.signal));
  await delay(20);
  verdict.end(true);
  aborting.abort();
  assertKeyRejected(await checking, "/keys/here");
});

test("intents() on a link the hub refuses rejects with the refusal, not with a timeout", async (t) => {
  const { folder, client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 2, code: 1008 }; });
  const client = build();
  await client.connect(10_000);
  const started = performance.now();
  assertKeyRejected(await outcome(client.intents(["fr-ca"], { timeoutMs: 3_000 })), folder);
  assert.ok(performance.now() - started < 2_000, "said when the close is read, not when the deadline passes");
});

test("the published typings name nothing that is stripped from them", async () => {
  // SessionVerdict and the wait limit are internal: stripInternal removes them
  // from the declarations, so no declaration left may mention them.
  const built = fileURLToPath(new URL("../src/", import.meta.url));
  const declarations = (await readdir(built, { recursive: true })).filter((name) => name.endsWith(".d.ts"));
  assert.ok(declarations.includes("transport-core.d.ts") && declarations.includes("client.d.ts"), "the declarations are where the build puts them");
  for (const name of declarations) {
    const text = await readFile(join(built, name), "utf8");
    for (const internal of ["SessionVerdict", "VERDICT_WAIT_LIMIT_MS"]) {
      assert.ok(!text.includes(internal), `${name} mentions ${internal}`);
    }
  }
});

test("healthcheck() right after the handshake does not call a link the hub is refusing confirmed", async (t) => {
  const { client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 1, code: 1008, delayMs: 200 }; });
  const client = build();
  await client.connect(10_000);
  const health = client.healthcheck();
  assert.equal(health.handshakeComplete, true, "this side finished the handshake");
  assert.equal(health.confirmed, false, "and the hub has not said it holds the session");
  await delay(350);
  assert.equal(client.healthcheck().confirmed, false);
  assert.equal(client.healthcheck().connected, false);
});

test("checkHealth() on a link the hub keeps returns the snapshot it always did, confirmed", async (t) => {
  const { client: build } = await scene(t);
  const client = build();
  const started = performance.now();
  const health = await client.checkHealth(10_000);
  assert.ok(performance.now() - started >= REFUSAL_SETTLE_MS - 100, "it waited for the window on a silent first-contact link");
  const { connection, ...flags } = health;
  assert.deepEqual(flags, { connected: true, handshakeComplete: true, transportAlive: true, confirmed: true, lastError: undefined });
  assert.equal(connection?.phase, "ready");
  const again = performance.now();
  assert.equal((await client.checkHealth()).confirmed, true);
  assert.ok(performance.now() - again < NO_WAIT_MS, "a link already confirmed is not waited on again");
});

test("checkHealth() on a link that drops without a refusal returns a snapshot that is not up, and does not throw", async (t) => {
  const { client: build } = await scene(t, (fake) => { fake.refusal = { afterFrames: 1, code: 1011, delayMs: 200 }; });
  const client = build();
  const health = await client.checkHealth(10_000);
  assert.equal(health.connected, false);
  assert.equal(health.confirmed, false);
  assert.equal(health.connection?.phase, "closed");
  assert.notEqual(health.connection?.refused, true);
});

test("checkHealth() on a link that looks up while the hub's verdict could not be had says it is not confirmed", async (t) => {
  const { transport, client } = driven(t);
  await client.connect();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const checking = client.checkHealth();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(VERDICT_WAIT_LIMIT_MS);
  const health = await checking;
  t.mock.timers.reset();
  assert.equal(health.connected, true);
  assert.equal(health.confirmed, false);
  assert.match(health.lastError ?? "", /not confirmed/);
  assert.equal(transport.up, true);
});

test("over HTTPS polling every send is answered: no wait, and a session the hub dropped is a refusal", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "thalovant-sent-https-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const hub = httpsHub();
  t.mock.method(globalThis, "fetch", hub.fetch);
  const transport = new HiveMindHttpTransport(hub.identity(), { noiseStateDir: directory, pollIntervalMs: 5 });
  const client = new ThalovantClient(hub.identity(), { transport });
  t.after(() => client.close());
  const health = await client.checkHealth(10_000);
  assert.equal(hub.peer.patterns.at(-1), "XX");
  assert.equal(health.confirmed, true, "the hub answered the encrypted HELLO");
  const started = performance.now();
  await client.emit("test.event");
  assert.ok(performance.now() - started < NO_WAIT_MS);
  hub.peer.aborted = true; // every request is answered 401 from now on
  const error = await outcome(client.emit("test.event"));
  assert.ok(error instanceof ThalovantHubRefusedError, String(error));
});

test("over MQTT there is no close to read: a send returns when it is written, as before", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "thalovant-sent-mqtt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const broker = new MqttBroker();
  t.mock.method(HiveMindMqttTransport.prototype as unknown as { createMqttClient(): unknown }, "createMqttClient", () => broker.connect());
  const transport = new HiveMindMqttTransport(broker.identity(), { noiseStateDir: directory });
  const client = new ThalovantClient(broker.identity(), { transport });
  t.after(() => client.close());
  await client.connect(10_000);
  assert.equal(broker.peer.patterns.at(-1), "XX");
  const started = performance.now();
  await client.emit("test.event");
  assert.ok(performance.now() - started < NO_WAIT_MS);
  assert.equal((await client.checkHealth()).confirmed, true);
});
