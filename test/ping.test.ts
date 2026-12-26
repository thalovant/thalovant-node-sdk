/**
 * A hub that has gone without a word is found out by a ping, and one that is
 * there keeps its link. The times are shortened; the sockets are real.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { WebSocketServer, type WebSocket } from "ws";

import { HubSession, HubSessionPolicy, ThalovantIdentity } from "../src/index.js";
import { createPlatformWebSocket, PING_MS } from "../src/platform/node.js";
import type { PlatformWebSocket } from "../src/platform/types.js";
import { createV3HubPeer } from "./v3-hub.js";

const usual = { ...PING_MS };
Object.assign(PING_MS, { after: 100, wait: 100 });
after(() => Object.assign(PING_MS, usual));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function eventually(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "the condition never became true");
    await sleep(5);
  }
}

async function hubFor(t: TestContext, autoPong: boolean): Promise<{ hub: WebSocketServer; port: number }> {
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong });
  await once(hub, "listening");
  t.after(() => {
    for (const socket of hub.clients) socket.terminate();
    hub.close();
  });
  return { hub, port: (hub.address() as AddressInfo).port };
}

/** An open link, and the codes it was closed with. */
async function linkTo(t: TestContext, port: number): Promise<{ link: PlatformWebSocket; closed: number[] }> {
  const link = createPlatformWebSocket(`ws://127.0.0.1:${port}`);
  const closed: number[] = [];
  link.onClose((code) => closed.push(code));
  link.onError(() => {});
  t.after(() => link.terminate());
  await new Promise<void>((resolve) => link.onOpen(resolve));
  return { link, closed };
}

test("the hub is asked after 20 seconds, and has 10 to answer", () => {
  assert.deepEqual(usual, { after: 20_000, wait: 10_000 });
});

test("a hub that stops answering ends the link, and run() dials again", async (t) => {
  const { hub, port } = await hubFor(t, false);
  const staticPrivateKey = Uint8Array.from(randomBytes(32));
  let links = 0;
  let mute = false;
  hub.on("connection", (socket: WebSocket) => {
    links += 1;
    mute = false;
    socket.on("ping", () => { if (!mute) socket.pong(); });
    const peer = createV3HubPeer("secret", (data, binary) => socket.send(data, { binary }), { staticPrivateKey });
    socket.on("message", (data: Buffer, binary: boolean) => peer.onMessage(binary ? new Uint8Array(data) : data.toString()));
    peer.start();
  });
  const noiseStateDir = await mkdtemp(join(tmpdir(), "thalovant-ping-"));
  t.after(() => rm(noiseStateDir, { recursive: true, force: true }));
  const session = HubSession.forIdentity(new ThalovantIdentity({
    access_key: "access", password: "secret", site_id: "site", default_master: `ws://127.0.0.1:${port}`,
  }), { client: { protocol: "wss", noiseStateDir }, policy: new HubSessionPolicy(0.05, 1, 60, 30), warm: false, settleSeconds: 0 });
  const run = session.run();
  t.after(async () => {
    await session.close();
    await run;
  });
  await eventually(() => links === 1 && session.connected, 20_000);
  await sleep(1_000);
  assert.equal(links, 1);
  mute = true;
  await eventually(() => links === 2 && session.connected);
  await sleep(1_000);
  assert.equal(links, 2, "a hub that answers keeps its link");
  assert.ok(session.connected);
});

test("a hub that answers keeps its link, and is asked again", async (t) => {
  const { hub, port } = await hubFor(t, true);
  let asked = 0;
  hub.on("connection", (socket: WebSocket) => socket.on("ping", () => { asked += 1; }));
  const { link, closed } = await linkTo(t, port);
  await eventually(() => asked >= 5);
  assert.ok(link.isOpen);
  assert.deepEqual(closed, []);
});

test("anything the hub sends is a sign of life", async (t) => {
  const { hub, port } = await hubFor(t, false);
  let asked = 0;
  hub.on("connection", (socket: WebSocket) => {
    socket.on("ping", () => { asked += 1; });
    const talk = setInterval(() => socket.send("still here"), 20);
    socket.on("close", () => clearInterval(talk));
  });
  const { link, closed } = await linkTo(t, port);
  await sleep(1_000);
  assert.ok(link.isOpen);
  assert.deepEqual(closed, []);
  assert.ok(asked <= 2, `asked ${asked} times while the hub was talking`);
});

test("a program that keeps the event loop busy does not lose its link", async (t) => {
  // In a thread of its own, the hub answers while this one is busy.
  const hub = new Worker(`
    const { parentPort } = require("node:worker_threads");
    const { WebSocketServer } = require("ws");
    const hub = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    hub.on("listening", () => parentPort.postMessage(hub.address().port));
    hub.on("connection", (socket) => socket.on("ping", () => {
      parentPort.postMessage("asked");
      setTimeout(() => socket.pong(), 50);
    }));
  `, { eval: true });
  t.after(() => hub.terminate());
  const [port] = await once(hub, "message") as [number];
  let asked = 0;
  hub.on("message", () => { asked += 1; });
  const { link, closed } = await linkTo(t, port);
  for (let round = 0; round < 5; round += 1) {
    const before = asked;
    await eventually(() => asked > before);
    // The ping has gone out. Busy until well past its deadline, and in the
    // place from which the timers are next, before the sockets.
    await new Promise((resolve) => setImmediate(resolve));
    const until = performance.now() + 3 * PING_MS.wait;
    while (performance.now() < until);
  }
  await sleep(50);
  assert.ok(link.isOpen);
  assert.deepEqual(closed, []);
});

test("the first words of the hub are heard, with the opening of the link too", async (t) => {
  const { hub, port } = await hubFor(t, true);
  hub.on("connection", (socket: WebSocket) => socket.send("welcome"));
  for (let round = 0; round < 20; round += 1) {
    const link = createPlatformWebSocket(`ws://127.0.0.1:${port}`);
    t.after(() => link.terminate());
    assert.equal(await new Promise((resolve) => link.onMessage((data) => resolve(Buffer.from(data).toString()))), "welcome");
  }
});

test("nothing is asked once the link is closed", async (t) => {
  const { hub, port } = await hubFor(t, true);
  let asked = 0;
  hub.on("connection", (socket: WebSocket) => socket.on("ping", () => { asked += 1; }));
  const { link, closed } = await linkTo(t, port);
  await eventually(() => asked >= 1);
  link.close();
  await eventually(() => closed.length === 1);
  const before = asked;
  await sleep(500);
  assert.equal(asked, before);
  assert.deepEqual(closed, [1005]);
});
