/**
 * How an ask ends when nothing is said, against the vectors every SDK shares.
 *
 * `contracts/conformance/no-reply-vectors.json` in the Python SDK, vendored
 * here unchanged and pinned by the parity contract: handled with nothing said
 * is its own kind of timeout, and a hub that never said it finished is a plain
 * one. A `bus` case is an `ask()`, a `query` case is a `query()`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  HubSession,
  ThalovantClient,
  ThalovantIdentity,
  ThalovantNoReplyError,
  ThalovantTimeoutError,
  ThalovantUnansweredError,
  type EventContext,
  type HiveMessage,
} from "../src/index.js";

function loadVectors(name: string): any {
  return JSON.parse(readFileSync(new URL(`../../test/${name}`, import.meta.url), "utf8"));
}
const spec = loadVectors("no-reply-vectors.json");

type WireEvent = { type: string; data?: Record<string, unknown> };

/** A hub that answers whatever is sent with the scripted events, then goes quiet. */
class Hub extends EventTarget {
  ready = false;
  connects = 0;
  disconnects = 0;
  constructor(private readonly events: WireEvent[]) { super(); }
  async connect() { this.connects += 1; this.ready = true; }
  async disconnect() { this.disconnects += 1; this.ready = false; }
  healthcheck() { return { connected: this.ready, handshakeComplete: this.ready, transportAlive: this.ready }; }
  async emitBus(_name: string, _data: Record<string, unknown>, context: EventContext) {
    for (const { type, data = {} } of this.events) this.bus(type, data, context);
  }
  async sendHiveMessage(message: HiveMessage) {
    const queryId = message.metadata?.query_id;
    for (const { type, data = {} } of this.events) {
      this.dispatchEvent(new CustomEvent("query", {
        detail: { msg_type: "query", metadata: { query_id: queryId }, payload: { msg_type: "bus", payload: { type, data, context: {} } } },
      }));
    }
  }
  bus(type: string, data: Record<string, unknown>, context: EventContext) {
    this.dispatchEvent(new CustomEvent("bus", { detail: { type, data, context } }));
  }
}

function client(hub: Hub, emptyReplyWaitMs = 20) {
  return new ThalovantClient(
    new ThalovantIdentity({ key: "fixture", password: "fixture", host: "https://fixture.invalid", site: "fixture" }),
    { transport: hub, replySettleMs: 20, emptyReplyWaitMs },
  );
}

/** The plain timeout: a hub that never said it finished, in words that agree. */
function neverFinished(error: unknown): true {
  assert.ok(error instanceof ThalovantTimeoutError, String(error));
  assert.ok(!(error instanceof ThalovantNoReplyError), "the hub never said it finished");
  assert.match(error.message, /^Hub did not finish (handling the utterance|the query) within \d+ms\.$/);
  return true;
}

for (const vector of spec.cases) {
  test(`no reply: ${vector.name}`, async () => {
    assert.ok(vector.transport === "bus" || vector.transport === "query", vector.transport);
    const sdk = client(new Hub(vector.events));
    const ask = () => vector.transport === "query"
      ? sdk.query("stop", { timeoutMs: 200 })
      : sdk.ask("stop", { timeoutMs: 200 });
    try {
      switch (vector.expect.kind) {
        case "reply":
          assert.equal((await ask()).text, vector.expect.text);
          break;
        case "no_reply":
          await assert.rejects(ask(), error => {
            assert.ok(error instanceof ThalovantNoReplyError, String(error));
            assert.ok(error instanceof ThalovantTimeoutError, "existing timeout handlers still match");
            assert.match(error.message, /did not emit a speak reply/);
            return true;
          });
          break;
        case "timeout":
          await assert.rejects(ask(), neverFinished);
          break;
        case "unanswered":
          await assert.rejects(ask(), ThalovantUnansweredError);
          break;
        default:
          assert.fail(`unknown expectation: ${vector.expect.kind}`);
      }
    } finally { await sdk.close(); }
  });
}

test("the vectors cover both transports and every way an ask ends", () => {
  assert.deepEqual(new Set(spec.cases.map((v: any) => v.transport)), new Set(["bus", "query"]));
  assert.deepEqual(new Set(spec.cases.map((v: any) => v.expect.kind)), new Set(["no_reply", "timeout", "reply", "unanswered"]));
});

test("a deadline after other events, with no end of turn, is a plain timeout", async () => {
  const audio = { type: "mycroft.audio.queue", data: { binary_data: "00" } };
  const silence = { type: "speak", data: { utterance: " " } };
  const unmatched = { type: "ovos.intent.unmatched", data: { utterance: "blorp" } };
  for (const [channel, events] of [["bus", [audio, silence]], ["query", [audio, silence]], ["query", [unmatched]]] as const) {
    const sdk = client(new Hub([...events]));
    try {
      await assert.rejects(
        channel === "query" ? sdk.query("stop", { timeoutMs: 50 }) : sdk.ask("stop", { timeoutMs: 50 }),
        neverFinished,
      );
    } finally { await sdk.close(); }
  }
});

test("another request's end of turn does not finish this ask", async () => {
  class Elsewhere extends Hub {
    override async emitBus() { this.bus("ovos.utterance.handled", {}, { request_id: "someone-else" }); }
  }
  const sdk = client(new Elsewhere([]));
  try {
    await assert.rejects(sdk.ask("stop", { timeoutMs: 50 }), neverFinished);
  } finally { await sdk.close(); }
});

test("handled with nothing said is no reply even when the deadline cuts the empty window short", async () => {
  const sdk = client(new Hub([{ type: "ovos.utterance.handled" }]), 5000);
  try {
    await assert.rejects(sdk.ask("stop", { timeoutMs: 50 }), ThalovantNoReplyError);
  } finally { await sdk.close(); }
});

test("a hub session keeps its link through asks handled with nothing said", async () => {
  const hub = new Hub([{ type: "ovos.utterance.handled" }]);
  const session = new HubSession(async () => {
    const sdk = client(hub);
    await sdk.connect();
    return sdk;
  }, { warm: false });
  try {
    for (let turn = 0; turn < 2; turn += 1) await assert.rejects(session.ask("stop"), ThalovantNoReplyError);
    assert.equal(session.connected, true);
    assert.deepEqual([hub.connects, hub.disconnects], [1, 0]);
  } finally { await session.close(); }
});
