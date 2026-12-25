/**
 * One question, one deadline: a timeout covers the whole call, the time a
 * question may wait for a dropped link is one window, and a question that ran
 * out of time in line says nothing against a link others use.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { ThalovantClient } from "../src/client.js";
import { ThalovantConnectionError, ThalovantTimeoutError } from "../src/errors.js";
import { ThalovantIdentity } from "../src/identity.js";
import { HubSession, type HubSessionClient } from "../src/session.js";
import { HiveMindHttpTransport } from "../src/transport.js";
import { NotSentError } from "../src/question.js";

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const identity = new ThalovantIdentity({ access_key: "access", password: "secret", site_id: "site", default_master: "ws://127.0.0.1:1" });
const QUESTION = "recognizer_loop:utterance";

/** The SDK's own queue and Noise bookkeeping over a wire a test holds. */
class HeldTransport extends HiveMindHttpTransport {
  up = false;
  disconnects = 0;
  dial: () => void | Promise<void> = () => undefined;
  /** Awaited before each frame is written, with the frame's event type. */
  wire: (type: string) => void | Promise<void> = () => undefined;
  readonly written: string[] = [];

  constructor() {
    super(identity);
  }
  override async connect(): Promise<void> {
    if (this.up) return;
    await this.dial();
    this.up = true;
    const inner = this as unknown as Record<string, unknown>;
    inner.connected = true;
    inner.handshakeComplete = true;
    inner.session = { encryptMessage: (plain: Uint8Array) => [plain] };
    inner.currentConnection = { phase: "ready" };
  }
  lose(): void {
    this.up = false;
    (this as unknown as { failConnection(error: Error): void }).failConnection(new Error("the link went"));
  }
  override async disconnect(): Promise<void> {
    this.disconnects += 1;
    if (this.up) this.lose();
  }
  override healthcheck(): ReturnType<HiveMindHttpTransport["healthcheck"]> {
    return { ...super.healthcheck(), connected: this.up, handshakeComplete: this.up };
  }
  protected override async sendNoiseFrame(frame: Uint8Array): Promise<void> {
    const { payload } = JSON.parse(new TextDecoder().decode(frame)) as { payload: { type: string; context: unknown } };
    await this.wire(payload.type);
    this.written.push(payload.type);
    if (payload.type === QUESTION)
      this.dispatchEvent(new CustomEvent("bus", { detail: { type: "speak", data: { utterance: "done" }, context: payload.context } }));
  }
  questions(): number {
    return this.written.filter(type => type === QUESTION).length;
  }
}

function over(transport: HeldTransport): ThalovantClient {
  return new ThalovantClient(identity, { transport, replySettleMs: 10 });
}

function fake(ask: () => Promise<unknown>): { value: HubSessionClient; state: { phase: string; closed: number } } {
  const state = { phase: "ready", closed: 0 };
  return {
    state,
    value: {
      ask,
      emit: async () => undefined,
      on: () => ({ close: () => undefined }),
      connectionInfo: () => ({ phase: state.phase }),
      close: async () => { state.closed += 1; },
    } as unknown as HubSessionClient,
  };
}

/** How long `work` took to reject, and why; fails when it does not within `limitMs`. */
async function refused(work: Promise<unknown>, limitMs: number): Promise<{ took: number; error: Error }> {
  const began = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), limitMs); });
  const ended = await Promise.race([work.then(() => "answered", (error: Error) => error), late]);
  clearTimeout(timer);
  assert.ok(ended instanceof Error, `expected a rejection within ${limitMs} ms, got ${String(ended)}`);
  return { took: performance.now() - began, error: ended };
}

test("a session question's timeout covers the wait for the session's other calls", async () => {
  let release!: () => void;
  let asked = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const live = fake(async () => { asked += 1; await held; return { text: "ok" }; });
  const session = new HubSession(async () => live.value, { warm: false });
  const first = session.ask("first");
  await sleep(20);
  try {
    const { error } = await refused(session.ask("second", { timeoutMs: 100 }), 1000);
    assert.ok(error instanceof ThalovantTimeoutError);
    const stop = new AbortController();
    const aborted = refused(session.ask("third", { signal: stop.signal }), 1000);
    stop.abort();
    assert.equal((await aborted).error.name, "AbortError");
  } finally {
    release();
    await first;
  }
  await sleep(20);
  assert.deepEqual([asked, live.state.closed, session.held], [1, 0, true]);
  await session.close();
});

for (const how of ["timeout", "abort", "close"] as const) {
  test(`a dial that hangs does not hold a session question past its ${how}`, async () => {
    let connected!: (client: HubSessionClient) => void;
    const live = fake(async () => ({ text: "ok" }));
    const session = new HubSession(() => new Promise(resolve => { connected = resolve; }), { warm: false });
    const stop = new AbortController();
    const question = refused(session.ask("hello", how === "timeout" ? { timeoutMs: 100 } : { signal: stop.signal }), 1000);
    await sleep(50);
    let closed: Promise<void> | undefined;
    if (how === "abort") stop.abort();
    if (how === "close") closed = session.close();
    try {
      const { error } = await question;
      if (how === "abort") assert.equal(error.name, "AbortError");
      else assert.ok(error instanceof (how === "close" ? ThalovantConnectionError : ThalovantTimeoutError));
      if (closed) assert.notEqual(await Promise.race([closed.then(() => "closed"), sleep(500).then(() => "late")]), "late");
    } finally {
      connected(live.value);
    }
    await sleep(20);
    if (how === "close") {
      assert.deepEqual([session.held, live.state.closed], [false, 1]);
    } else {
      // The link came up after all, and serves the next question.
      assert.equal((await session.ask("again")).text, "ok");
      assert.equal(live.state.closed, 0);
      await session.close();
    }
  });
}

test("closing a session does not wait for an unattended dial that hangs", async () => {
  let connected!: (client: HubSessionClient) => void;
  const live = fake(async () => ({ text: "ok" }));
  const session = new HubSession(() => new Promise(resolve => { connected = resolve; }));
  await sleep(10);
  const ended = await Promise.race([session.close().then(() => "closed"), sleep(1000).then(() => "late")]);
  connected(live.value);
  await sleep(10);
  assert.equal(ended, "closed");
  assert.deepEqual([session.held, live.state.closed], [false, 1]);
});

test("a question behind an unattended redial that hangs waits one window", { timeout: 30_000 }, async () => {
  const live = fake(async () => ({ text: "ok" }));
  let dials = 0;
  let connected: ((client: HubSessionClient) => void) | undefined;
  const session = new HubSession(async () => {
    dials += 1;
    return dials === 1 ? live.value : new Promise<HubSessionClient>(resolve => { connected = resolve; });
  }, { warm: false });
  await session.ask("first");
  live.state.phase = "closed";
  const probing = session.probe();
  while (!connected) await sleep(10);
  try {
    const { took } = await refused(session.ask("second"), 9000);
    assert.ok(took > 5000 && took < 7000, `gave up after ${took} ms, want one window of 6 s`);
    // The same dial has already cost one question its window.
    assert.ok((await refused(session.ask("third"), 9000)).took < 1000);
  } finally {
    connected(fake(async () => ({ text: "late" })).value);
    await probing;
  }
  assert.equal((await session.ask("fourth")).text, "late");
  await session.close();
});

test("a question that timed out behind another frame is not written and keeps the link", async () => {
  const transport = new HeldTransport();
  const client = over(transport);
  const session = new HubSession(async () => { await client.connect(); return client; }, { warm: false });
  assert.equal((await session.ask("first")).text, "done");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  transport.wire = type => type === "somebody.else" ? held : undefined;
  const other = client.emit("somebody.else");
  await sleep(10);
  const { error } = await refused(session.ask("second", { timeoutMs: 100 }), 1000);
  assert.ok(error instanceof ThalovantTimeoutError);
  release();
  await other;
  await sleep(20);
  assert.deepEqual([transport.questions(), transport.disconnects, session.held], [1, 0, true]);
  await session.close();
});

test("a question is not written after its window behind another frame", { timeout: 30_000 }, async () => {
  const transport = new HeldTransport();
  const client = over(transport);
  await client.connect();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let other: Promise<void> | undefined;
  let dials = 0;
  let before = 0;
  transport.lose();
  transport.dial = () => {
    dials += 1;
    // Closing after a dial that failed is no loss: count from the one that worked.
    before = transport.disconnects;
    if (dials === 1) throw new ThalovantConnectionError("the hub is away");
  };
  transport.wire = type => type === "somebody.else" ? held : undefined;
  const emitBus = transport.emitBus.bind(transport);
  transport.emitBus = (...args: Parameters<typeof emitBus>) => {
    // Another caller's frame is first in line on the link that came back.
    if (args[0] === QUESTION && !other) other = emitBus("somebody.else", {}, {});
    return emitBus(...args);
  };
  const timer = setTimeout(release, 7000);
  const { took, error } = await refused(client.ask("turn on the lamp", { timeoutMs: 20_000 }), 9000);
  clearTimeout(timer);
  release();
  await other;
  await sleep(20);
  assert.ok(error instanceof ThalovantConnectionError && took < 6900, `${error.name} after ${took} ms`);
  assert.deepEqual([transport.questions(), transport.disconnects - before], [0, 0]);
  await client.close();
});

test("a session and its client share one recovery window", { timeout: 30_000 }, async () => {
  const first = fake(async () => ({ text: "ok" }));
  const transport = new HeldTransport();
  let began = 0;
  let dials = 0;
  const session = new HubSession(async () => {
    dials += 1;
    if (dials === 1) return first.value;
    if (performance.now() - began < 3000) throw new ThalovantConnectionError("the hub is away");
    const client = over(transport);
    await client.connect();
    // The link goes before the first byte of the question, and stays away.
    transport.emitBus = async () => {
      transport.lose();
      transport.dial = () => { throw new ThalovantConnectionError("the hub is away"); };
      throw new NotSentError("the link went");
    };
    return client;
  }, { warm: false });
  await session.ask("first");
  first.state.phase = "closed";
  began = performance.now();
  const { took } = await refused(session.ask("second", { timeoutMs: 20_000 }), 15_000);
  assert.ok(took > 5000 && took < 7000, `gave up after ${took} ms, want one window of 6 s`);
  await session.close();
});

test("a wait that ends keeps what a newer connection proved", { timeout: 30_000 }, async () => {
  const transport = new HeldTransport();
  const client = over(transport);
  await client.connect();
  transport.lose();
  let dials = 0;
  transport.dial = () => {
    dials += 1;
    // Up once inside the window, then away again.
    if (dials !== 2) throw new ThalovantConnectionError("the hub is away");
  };
  transport.emitBus = async () => {
    transport.lose();
    throw new NotSentError("the link went");
  };
  await refused(client.ask("first", { timeoutMs: 20_000 }), 9000);
  const { took } = await refused(client.ask("second", { timeoutMs: 1000 }), 3000);
  assert.ok(took > 700, `gave up after ${took} ms: the link that came back was forgotten`);
  await client.close();
});

test("a short timeout is not started again by the client", async () => {
  const transport = new HeldTransport();
  const client = over(transport);
  let redials = 0;
  const session = new HubSession(async () => {
    // Part of the timeout goes to the dial.
    if (redials++ > 0) await sleep(30);
    await client.connect();
    return client;
  }, { warm: false });
  assert.equal((await session.ask("first")).text, "done");
  transport.lose();
  const emitBus = transport.emitBus.bind(transport);
  transport.emitBus = async (...args: Parameters<typeof emitBus>) => {
    // The thread is held past the caller's deadline, not past a new one.
    const until = asked + 65;
    while (performance.now() < until);
    return emitBus(...args);
  };
  const asked = performance.now();
  await refused(session.ask("second", { timeoutMs: 60 }), 1000);
  await sleep(20);
  assert.equal(transport.questions(), 1);
  await session.close();
});

test("a timeout that is no duration is refused after a reconnect too", async () => {
  const live = fake(async () => ({ text: "ok" }));
  const transport = new HeldTransport();
  let dials = 0;
  const session = new HubSession(async () => {
    dials += 1;
    if (dials === 1) return live.value;
    if (dials === 2) throw new ThalovantConnectionError("the hub is away");
    const client = over(transport);
    await client.connect();
    return client;
  }, { warm: false });
  await session.ask("first");
  live.state.phase = "closed";
  await refused(session.ask("second", { timeoutMs: -1 }), 5000);
  assert.deepEqual([dials, transport.questions()], [3, 0]);
  await session.close();
});

test("a client that comes up after close() and fails to close is tried again by close()", async () => {
  let connected!: (client: HubSessionClient) => void;
  const live = fake(async () => ({ text: "ok" }));
  let failing = true;
  live.value.close = async () => {
    if (failing) throw new Error("still open");
    live.state.closed += 1;
  };
  const session = new HubSession(() => new Promise(resolve => { connected = resolve; }));
  await sleep(10);
  await session.close();
  connected(live.value);
  await sleep(10);
  await assert.rejects(() => session.close(), /still open/);
  failing = false;
  await session.close();
  assert.equal(live.state.closed, 1);
});

// The abort can come at any microtask between the end of the write before the
// question and the question's own turn.
test("a question aborted as the send lock comes free is not written after ask() has rejected", async () => {
  for (let hops = 0; hops < 30; hops += 1) {
    const transport = new HeldTransport();
    const client = over(transport);
    await client.connect();
    const stop = new AbortController();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let begun = false;
    transport.wire = async type => { if (type === "test.first") await held; else begun = true; };
    const first = client.emit("test.first");
    const question = client.ask("Zoé Bérubé", { signal: stop.signal }).then(() => "answered", (error: Error) => error.name);
    await sleep(5);
    release();
    for (let hop = 0; hop < hops; hop += 1) await Promise.resolve();
    const begunAtAbort = begun;
    stop.abort();
    const ended = await question;
    await first;
    await sleep(1);
    // Aborted before the write began: never written.
    if (!begunAtAbort) assert.deepEqual([hops, ended, transport.questions()], [hops, "AbortError", 0]);
    assert.deepEqual([transport.disconnects, transport.up], [0, true], `after ${hops} microtasks`);
    await client.close();
  }
});
