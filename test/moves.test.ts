/**
 * `HubSession.run()` follows a sleep and a new network instead of waiting for
 * the dead link to be noticed. The computer moves when the test says so.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { connect as dialTcp, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import { connect as connectMqtt } from "mqtt";
import { WebSocketServer } from "ws";

import {
  HiveMindMqttTransport,
  HubSession,
  HubSessionPolicy,
  LinkSupervisor,
  ThalovantConnectionError,
  ThalovantIdentity,
  ThalovantSubscription,
  type HubSessionClient,
  type HubSessionOptions,
} from "../src/index.js";
import { Moves } from "../src/moves.js";
import { ownAddresses } from "../src/platform/node.js";
import { MqttBroker } from "./carrier-hub.js";
import { createV3HubPeer } from "./v3-hub.js";

const LOOK_MS = 20;
/** No probe and no second step of the ladder within a test: only a move explains a new link. */
const SLOW = new HubSessionPolicy(30, 120, 60, 30);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `work`, for a test to fail rather than wait for ever. */
function soon<T>(work: Promise<T>, timeoutMs = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("it took too long")), timeoutMs); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function eventually(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "the condition never became true");
    await sleep(2);
  }
}

/** One that moves, and sleeps, when the test says so. */
class Computer {
  address = "";
  wall = 0;
  looks = 0;
  moves(lookMs = LOOK_MS): Moves {
    return new Moves({
      look: async () => {
        this.looks += 1;
        return this.address;
      },
      clock: () => this.wall,
      lookMs,
    });
  }
}

class FakeClient {
  phase = "ready";
  closes = 0;
  /** What each `close()` does, once it has been counted. */
  closing: () => Promise<void> = async () => {};
  readonly replies: string[] = [];
  readonly answers: Array<() => void> = [];
  connectionInfo() { return { phase: this.phase }; }
  on() { return new ThalovantSubscription(() => {}); }
  async emit() {}
  async reply(_event: unknown, type: string) { this.replies.push(type); }
  async ask(text: string) {
    await new Promise<void>((resolve) => this.answers.push(resolve));
    return { text };
  }
  async close() {
    this.phase = "closed";
    this.closes += 1;
    await this.closing();
  }
}

/** A test that fails half way leaves no `run()` to keep the process alive. */
const sessions: HubSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) void session.close().catch(() => undefined);
});

function building(options: HubSessionOptions & { dial?: (attempt: number) => Promise<void> } = {}) {
  const { dial, ...sessionOptions } = options;
  const built: FakeClient[] = [];
  const tries: number[] = [];
  const session = new HubSession(async () => {
    tries.push(performance.now());
    await dial?.(tries.length);
    built.push(new FakeClient());
    return built.at(-1) as unknown as HubSessionClient;
  }, { policy: SLOW, warm: false, settleSeconds: 0, ...sessionOptions });
  sessions.push(session);
  return { session, built, tries };
}

/** `run()` on a computer the test moves: that entry point is not public. */
function running(session: HubSession, moves: Moves, signal?: AbortSignal): Promise<void> {
  return (session as unknown as { runWatching(moves: Moves, signal?: AbortSignal): Promise<void> }).runWatching(moves, signal);
}

async function ended(session: HubSession, run: Promise<void>): Promise<void> {
  await session.close();
  await run;
}

test("a link the computer moved away from is replaced, once", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const states: boolean[] = [];
  session.onStateChange((up) => states.push(up));
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  await sleep(LOOK_MS * 5);
  assert.equal(built.length, 1);

  computer.address = "198.51.100.7";
  await eventually(() => built.length === 2 && session.connected);
  assert.equal(built[0].closes, 1);
  await sleep(LOOK_MS * 10);
  assert.equal(built.length, 2);
  assert.deepEqual(states, [true, false, true]);
  await ended(session, run);
});

test("a sleep is seen by the look", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  computer.wall += 3_600_000;
  await eventually(() => built.length === 2 && session.connected);
  await sleep(LOOK_MS * 10);
  assert.equal(built.length, 2);
  await ended(session, run);
});

test("a sleep is seen when the probe ends the wait first", async () => {
  // After a sleep every timer is due at once: the first one must not hide the others.
  const computer = new Computer();
  const { session, built } = building({ policy: new HubSessionPolicy(30, 120, 0.1, 30) });
  // The look would end long after the probe.
  const run = running(session, computer.moves(30_000));
  await eventually(() => session.connected);
  await sleep(20);
  computer.wall += 3_600_000;
  await eventually(() => built.length === 2 && session.connected);
  await sleep(300);
  assert.equal(built.length, 2);
  await ended(session, run);
});

test("a link is not taken from under a question, and a reply goes out meanwhile", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  const [old] = built;
  const first = session.ask("one", { timeoutMs: 30_000 });
  const second = session.ask("two", { timeoutMs: 30_000 });
  await eventually(() => old.answers.length === 1);

  computer.address = "198.51.100.7";
  await sleep(LOOK_MS * 5);
  // What the hub asks meanwhile can be part of the answer.
  await session.reply({ context: {} }, "ask.response");
  assert.deepEqual(old.replies, ["ask.response"]);
  old.answers[0]();
  assert.equal((await first).text, "one");
  await eventually(() => old.answers.length === 2);
  await sleep(LOOK_MS * 5);
  assert.deepEqual([built.length, old.closes, session.connected], [1, 0, true]);
  old.answers[1]();
  assert.equal((await second).text, "two");
  await eventually(() => built.length === 2 && session.connected);
  assert.equal(old.closes, 1);
  await ended(session, run);
});

test("a link a question replaced after the move is kept", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  const [old] = built;
  old.ask = async () => {
    await new Promise<void>((resolve) => old.answers.push(resolve));
    throw new ThalovantConnectionError("the old network is gone");
  };
  const lost = assert.rejects(session.ask("one"), ThalovantConnectionError);
  const next = session.ask("two");
  await eventually(() => old.answers.length === 1);
  computer.address = "198.51.100.7";
  await sleep(LOOK_MS * 5);
  old.answers[0]();
  await lost;
  await eventually(() => built.length === 2 && built[1].answers.length === 1);
  built[1].answers[0]();
  assert.equal((await next).text, "two");
  await sleep(LOOK_MS * 5);
  assert.deepEqual([built.length, built[1].closes], [2, 0]);
  await ended(session, run);
});

test("with no link, a move dials at once and starts the ladder afresh", async () => {
  const computer = new Computer();
  const { session, tries } = building({
    policy: new HubSessionPolicy(0.2, 60, 60, 60),
    dial: async () => { throw new ThalovantConnectionError("no way out"); },
  });
  const run = running(session, computer.moves());
  // After 0, 0.2 and 0.6 s: the next step is 0.8 s.
  await eventually(() => tries.length === 3);
  await sleep(LOOK_MS * 3);
  assert.equal(tries.length, 3);
  computer.address = "198.51.100.7";
  const moved = performance.now();
  await eventually(() => tries.length === 5);
  assert.ok(tries[3] - moved < 200, `dialled ${tries[3] - moved} ms after the move`);
  const step = tries[4] - tries[3];
  assert.ok(step >= 195 && step < 390, `the next attempt came after ${step} ms`);
  await ended(session, run);
});

test("a change while dialling is seen once the link is up", async () => {
  const computer = new Computer();
  const { session, built } = building({
    dial: async (attempt) => {
      if (attempt > 1) return;
      await sleep(LOOK_MS);
      computer.address = "198.51.100.7";
    },
  });
  const run = running(session, computer.moves());
  await eventually(() => built.length === 2 && session.connected);
  await sleep(LOOK_MS * 5);
  assert.equal(built.length, 2);
  await ended(session, run);
});

test("a move starts the ladder afresh and leaves the refusal clock", () => {
  const supervisor = new LinkSupervisor();
  assert.deepEqual([0, 10, 30].map((now) => supervisor.after("refused", now).waitSeconds), [10, 20, 40]);
  supervisor.moved();
  assert.equal(supervisor.after("refused", 70).waitSeconds, 10);
  assert.equal(supervisor.after("refused", 600).action, "give_up");
});

test("an old link whose close is never answered does not hold up the new one", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  let answered!: () => void;
  const answer = new Promise<void>((resolve) => { answered = resolve; });
  built[0].closing = () => answer;
  computer.address = "198.51.100.7";
  const moved = performance.now();
  await eventually(() => built.length === 2 && session.connected);
  assert.ok(performance.now() - moved < 1_000);
  // Still the session's own: close() waits for it.
  let closed = false;
  const closing = session.close().then(() => { closed = true; });
  await run;
  await sleep(LOOK_MS * 5);
  assert.equal(closed, false);
  answered();
  await closing;
});

test("an old link that fails to close stops nothing, and close() tries it again", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  built[0].closing = async () => { throw new Error("no way out"); };
  computer.address = "198.51.100.7";
  await eventually(() => built.length === 2 && session.connected);
  assert.equal(built[0].closes, 1);
  await assert.rejects(session.close(), /no way out/);
  await run;
  built[0].closing = async () => {};
  await session.close();
  assert.deepEqual(built.map((client) => client.closes), [3, 1]);
});

test("a dropped link that fails to close leaves run() on the ladder", async () => {
  const { session, built } = building({ policy: new HubSessionPolicy(0.1, 0.2, 0.02, 0.1) });
  const run = running(session, new Computer().moves());
  await eventually(() => session.connected);
  built[0].closing = async () => {
    if (built[0].closes < 4) throw new Error("no way out");
  };
  const dropped = performance.now();
  built[0].phase = "closed";
  await eventually(() => built.length === 2 && session.connected);
  // The drop and the first dial at once, then a step of the ladder for each try.
  assert.equal(built[0].closes, 4);
  assert.ok(performance.now() - dropped >= 290);
  await ended(session, run);
});

test("a dial that an old link's failed close stopped is a step of the ladder", async () => {
  const { session, built, tries } = building({
    policy: new HubSessionPolicy(0.2, 10, 0.02, 10),
    dial: async (attempt) => { if (attempt === 2) throw new ThalovantConnectionError("no way out"); },
  });
  const run = running(session, new Computer().moves());
  await eventually(() => session.connected);
  // The drop closes it, and the first dial closes it again.
  built[0].closing = async () => {
    if (built[0].closes < 3) throw new Error("no way out");
  };
  built[0].phase = "closed";
  await eventually(() => built.length === 2 && session.connected);
  assert.equal(tries.length, 3);
  const step = tries[2] - tries[1];
  assert.ok(step >= 390 && step < 790, `the second step took ${step} ms`);
  await ended(session, run);
});

test("close() ends the loop at once, a question under way or not, and nothing looks any more", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const run = running(session, computer.moves());
  await eventually(() => session.connected);
  const question = session.ask("one", { timeoutMs: 30_000 });
  await eventually(() => built[0].answers.length === 1);
  computer.address = "198.51.100.7";
  await sleep(LOOK_MS * 5);
  const closing = session.close();
  await run;
  const { looks } = computer;
  await sleep(LOOK_MS * 5);
  assert.equal(computer.looks, looks);
  built[0].answers[0]();
  await question;
  await closing;
  assert.equal(built.length, 1);
});

test("a signal ends the loop behind a question, and leaves the link as it is", async () => {
  const computer = new Computer();
  const { session, built } = building();
  const controller = new AbortController();
  const run = running(session, computer.moves(), controller.signal);
  await eventually(() => session.connected);
  const question = session.ask("one", { timeoutMs: 30_000 });
  await eventually(() => built[0].answers.length === 1);
  computer.address = "198.51.100.7";
  await sleep(LOOK_MS * 5);
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  built[0].answers[0]();
  await question;
  assert.ok(session.connected);
  assert.equal(built[0].closes, 0);
  await session.close();
});

test("another address is a move, and is told once", async (t) => {
  const computer = new Computer();
  const moves = computer.moves();
  moves.start();
  t.after(() => moves.stop());
  await sleep(LOOK_MS * 5);
  assert.equal(moves.moved(), false);
  // With nobody listening, too: run() does not listen while it dials.
  computer.address = "198.51.100.7";
  await sleep(LOOK_MS * 5);
  assert.equal(moves.moved(), true);
  assert.equal(moves.moved(), false);
  computer.address = "";
  moves.settle();
  await sleep(LOOK_MS * 5);
  assert.equal(moves.moved(), false);
});

test("looking up the way out never fails, and leaves no socket", async (t) => {
  const sockets: dgram.Socket[] = [];
  const createSocket = dgram.createSocket;
  let broken: "create" | "connect" | "address" | undefined;
  dgram.createSocket = ((type: dgram.SocketType) => {
    if (broken === "create") throw new Error("no socket");
    const socket = createSocket(type);
    sockets.push(socket);
    if (broken === "connect") socket.connect = () => { process.nextTick(() => socket.emit("error", new Error("no route"))); };
    if (broken === "address") socket.address = () => { throw new Error("no address"); };
    return socket;
  }) as typeof dgram.createSocket;
  syncBuiltinESMExports();
  t.after(() => {
    dgram.createSocket = createSocket;
    syncBuiltinESMExports();
  });
  let closed = 0;
  assert.equal(await ownAddresses(), await ownAddresses());
  assert.equal(sockets.length, 4);
  for (broken of ["create", "connect", "address"] as const) assert.equal(await ownAddresses(), " ", broken);
  for (const socket of sockets) {
    socket.once("close", () => { closed += 1; });
    try {
      socket.close();
    } catch {
      closed += 1; // already
    }
  }
  assert.equal(closed, sockets.length);
});

test("an MQTT client that leaves does not come back to say it is offline", async (t) => {
  // It loses its connection on the way out, by when a newer link may be "online".
  let connections = 0;
  let published = 0;
  const broker = createServer((socket) => {
    connections += 1;
    socket.on("error", () => {});
    socket.on("data", (bytes) => {
      if (bytes[0] >> 4 === 1) socket.write(Uint8Array.of(0x20, 2, 0, 0)); // CONNECT: CONNACK
      if (bytes[0] >> 4 !== 3) return;
      published += 1;
      socket.destroy();
    });
  });
  broker.listen(0, "127.0.0.1");
  await once(broker, "listening");
  const client = connectMqtt(`mqtt://127.0.0.1:${(broker.address() as AddressInfo).port}`, { clean: true, reconnectPeriod: LOOK_MS });
  t.after(() => {
    client.end(true);
    broker.close();
  });
  await new Promise<void>((resolve) => { client.once("connect", () => resolve()); });
  const transport = new HiveMindMqttTransport(new MqttBroker().identity());
  (transport as unknown as { client: typeof client }).client = client;
  await soon(transport.disconnect());
  await sleep(LOOK_MS * 10);
  assert.deepEqual([connections, published], [1, 1]);
});

test("an MQTT client that has no connection leaves without a word", async (t) => {
  let connections = 0;
  const broker = createServer((socket) => {
    connections += 1;
    socket.on("error", () => {});
    socket.once("data", () => { socket.write(Uint8Array.of(0x20, 2, 0, 0)); });
    if (connections === 1) setTimeout(() => socket.destroy(), LOOK_MS);
  });
  broker.listen(0, "127.0.0.1");
  await once(broker, "listening");
  const client = connectMqtt(`mqtt://127.0.0.1:${(broker.address() as AddressInfo).port}`, { clean: true, reconnectPeriod: LOOK_MS * 5 });
  t.after(() => {
    client.end(true);
    broker.close();
  });
  await new Promise<void>((resolve) => { client.once("offline", () => resolve()); });
  const transport = new HiveMindMqttTransport(new MqttBroker().identity());
  (transport as unknown as { client: typeof client }).client = client;
  await soon(transport.disconnect());
  await sleep(LOOK_MS * 10);
  assert.equal(connections, 1);
});

/** Forwards TCP to `port`; `silence()` leaves every open connection open and forwards nothing on it. */
async function proxyTo(port: number, t: test.TestContext): Promise<{ port: number; opened(): number; left(): number; silence(): void }> {
  const pairs: Array<{ silent: boolean; ends: Socket[] }> = [];
  const server = createServer((near) => {
    const far = dialTcp(port, "127.0.0.1");
    const pair = { silent: false, ends: [near, far] };
    pairs.push(pair);
    for (const [from, to] of [[near, far], [far, near]]) {
      from.on("data", (bytes) => { if (!pair.silent) to.write(bytes); });
      from.on("error", () => {});
      from.on("close", () => { if (!pair.silent) to.destroy(); });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const { ends } of pairs) for (const end of ends) end.destroy();
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    opened: () => pairs.length,
    left: () => pairs.filter(({ ends }) => ends[0].destroyed).length,
    silence: () => { for (const pair of pairs) pair.silent = true; },
  };
}

test("a real link that has gone silent does not hold up the new one", async (t) => {
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  const staticPrivateKey = Uint8Array.from(randomBytes(32));
  hub.on("connection", (socket) => {
    const peer = createV3HubPeer("secret", (data, binary) => socket.send(data, { binary }), { staticPrivateKey });
    socket.on("message", (data: Buffer, binary: boolean) => peer.onMessage(binary ? new Uint8Array(data) : data.toString()));
    peer.start();
  });
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-moves-"));
  t.after(async () => {
    for (const socket of hub.clients) socket.terminate();
    hub.close();
    await rm(noiseStateDir, { recursive: true, force: true });
  });
  const proxy = await proxyTo((hub.address() as AddressInfo).port, t);
  const session = HubSession.forIdentity(new ThalovantIdentity({
    access_key: "access", password: "secret", site_id: "site", default_master: `ws://127.0.0.1:${proxy.port}`,
  }), { client: { protocol: "wss", noiseStateDir }, policy: SLOW, warm: false, settleSeconds: 0 });
  sessions.push(session);
  const computer = new Computer();
  const run = running(session, computer.moves());
  await eventually(() => session.connected, 20_000);
  assert.equal(proxy.opened(), 1);

  proxy.silence();
  computer.address = "198.51.100.7";
  const moved = performance.now();
  await eventually(() => proxy.opened() === 2 && session.connected);
  assert.ok(performance.now() - moved < 1_500, `${performance.now() - moved} ms`);
  await session.emit("still.there");
  const closing = performance.now();
  await ended(session, run);
  assert.ok(performance.now() - closing < 1_000);
  // The old socket goes too, though nobody answers its close: it would keep the process alive.
  await eventually(() => proxy.left() === 2);
});
