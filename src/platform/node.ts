/**
 * Node platform bindings. This is the only SDK module (besides
 * `../transport-mqtt.js`) allowed to import `node:` builtins or the `ws`
 * package. Browser bundlers swap this file for `./browser.js` through the
 * `browser` map in package.json, so nothing here may be imported from shared
 * code except through the `./platform/node.js` specifier.
 */
import { spawn } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes as nodeRandomBytes,
  randomUUID as nodeRandomUUID,
} from "node:crypto";
import { createSocket } from "node:dgram";
import { accessSync, constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { inflateSync } from "node:zlib";
import WebSocket from "ws";
import { parse as parseYaml } from "yaml";

import { ThalovantIdentityError } from "../errors.js";
import type { NoiseKeyPersistence, PlatformWebSocket } from "./types.js";

const AUTH_TAG_SIZE = 16;
/**
 * How long, in milliseconds, a socket this side closes waits for the other
 * side's close. Nobody answers on a network that is gone, and the socket keeps
 * the process alive meanwhile.
 */
const CLOSE_ANSWER_MS = 2_000;
/**
 * The ping of the Python SDK (`WSS_HEARTBEAT_SECONDS`), in milliseconds: after
 * `after` with nothing heard from the hub it is asked for a sign of life, and
 * after `wait` without one the link is over. Tests shorten them.
 */
export const PING_MS = { after: 20_000, wait: 10_000 };

export const isBrowserPlatform = false;

export function randomUUID(): string {
  return nodeRandomUUID();
}

export function randomBytes(size: number): Uint8Array {
  return nodeRandomBytes(size);
}

/** AES-128-GCM seal; returns `ciphertext || tag` (tag is 16 bytes). */
export function aesGcmEncryptSync(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** AES-128-GCM open; expects `ciphertext || tag` (tag is 16 bytes). */
export function aesGcmDecryptSync(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array {
  const raw = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const tag = raw.subarray(raw.length - AUTH_TAG_SIZE);
  const ciphertext = raw.subarray(0, raw.length - AUTH_TAG_SIZE);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export async function aesGcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  return aesGcmEncryptSync(key, nonce, plaintext);
}

export async function aesGcmDecrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  return aesGcmDecryptSync(key, nonce, sealed);
}

/**
 * Inflate a compressed part of a binary frame, to at most `maxOutputLength`
 * bytes. Past that the output buffer is refused ({@link RangeError}), and a
 * truncated stream fails as zlib fails it.
 */
export function inflateBytes(bytes: Uint8Array, maxOutputLength: number): Uint8Array {
  return inflateSync(bytes, { maxOutputLength });
}

export function createPlatformWebSocket(url: string): PlatformWebSocket {
  return new NodePlatformWebSocket(url);
}

class NodePlatformWebSocket implements PlatformWebSocket {
  private readonly socket: WebSocket;

  constructor(readonly url: string) {
    this.socket = new WebSocket(url);
    // Not before "open": the hub's first bytes would go to that listener alone.
    this.socket.once("upgrade", response => this.socket.once("open", () => keepAsking(this.socket, response.socket)));
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  onOpen(handler: () => void): void {
    this.socket.on("open", handler);
  }

  onMessage(handler: (data: string | Uint8Array) => void): void {
    this.socket.on("message", data => handler(normalizeWsData(data)));
  }

  onClose(handler: (code: number, reason: string) => void): void {
    this.socket.on("close", (code, reason) => handler(code, reason.toString("utf8")));
  }

  onError(handler: (error: Error) => void): void {
    this.socket.on("error", handler);
  }

  send(data: string | Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(data, error => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  close(): void {
    this.socket.close();
    setTimeout(() => this.socket.terminate(), CLOSE_ANSWER_MS).unref();
  }

  terminate(): void {
    this.socket.terminate();
  }
}

/**
 * Ping the hub whenever it has been silent for a while, and cut the link when
 * nothing at all comes back: it then ends as one the hub dropped. `wire` is the
 * connection under `socket`, for part of a long message is a sign of life too.
 */
function keepAsking(socket: WebSocket, wire: Duplex): void {
  const { after, wait } = PING_MS;
  let heard = performance.now();
  let timer: NodeJS.Timeout;
  const then = (step: () => void, ms: number) => { timer = setTimeout(step, ms).unref(); };
  const look = () => {
    if (socket.readyState !== WebSocket.OPEN) return; // closed between the timer and its answer
    const left = heard + after - performance.now();
    if (left > 0) return then(look, left);
    const asked = performance.now();
    socket.ping();
    // A program that kept the event loop busy meanwhile has read nothing. The
    // timers come before the sockets there, so the answer gets its turn first.
    then(() => setImmediate(() => {
      if (heard > asked) look();
      else socket.terminate();
    }), wait);
  };
  wire.on("data", () => { heard = performance.now(); });
  socket.once("close", () => clearTimeout(timer));
  look();
}

function normalizeWsData(data: WebSocket.RawData): string | Uint8Array {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

/**
 * The addresses this computer goes out from, for IPv4 and IPv6: another one
 * means another network. Nothing is sent, for a UDP socket only looks up its
 * way out, towards addresses kept for documentation. Never rejects.
 */
export async function ownAddresses(): Promise<string> {
  const both = await Promise.all([ownAddressTowards("udp4", "192.0.2.1"), ownAddressTowards("udp6", "2001:db8::1")]);
  return both.join(" ");
}

function ownAddressTowards(type: "udp4" | "udp6", far: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = createSocket(type);
    socket.unref();
    socket.once("close", () => reject(new Error("no address")));
    socket.once("error", () => socket.close());
    socket.once("connect", () => {
      try {
        resolve(socket.address().address);
      } catch {
        // No address, then.
      }
      socket.close();
    });
    socket.connect(9, far);
  }).catch(() => "");
}

/** Only a browser says when it is online again; here the addresses tell. */
export function onOnline(_heard: () => void): () => void {
  return () => {};
}

/** Whether timers may run far too late although the computer is awake. */
export function timersHeldBack(): boolean {
  return false;
}

/** Reads a secret file after enforcing owner-only permissions. */
export async function readSecretFile(path: string, description: string): Promise<string> {
  let mode: number;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch {
    throw new ThalovantIdentityError(`Unable to read ${description}: ${path}`);
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new ThalovantIdentityError(`${capitalize(description)} is too permissive: ${path}. Run \`chmod 600 ${path}\`.`);
  }
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new ThalovantIdentityError(`Unable to read ${description}: ${path}`);
  }
}

export function parseYamlText(text: string): unknown {
  return parseYaml(text);
}

export function defaultConfigPath(filename: string): string {
  if (process.env.XDG_CONFIG_HOME) {
    return join(process.env.XDG_CONFIG_HOME, "thalovant", filename);
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "Thalovant", filename);
  }
  return join(homedir(), ".config", "thalovant", filename);
}

/** An environment variable; a blank one counts as not set, so that it hides no other. */
export function envVar(name: string): string | undefined {
  const value = process.env[name];
  return value?.trim() ? value : undefined;
}

/**
 * Best-effort attempt to open a URL in the user's default browser. Resolves
 * `false` (never throws) when no opener is available, so callers can always
 * fall back to printing the URL.
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  const invocation = externalUrlCommand(url);
  if (!invocation) return false;
  const [command, args] = invocation;
  try {
    return await new Promise(resolve => {
      const child = spawn(command, args, { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    });
  } catch {
    return false;
  }
}

/** Internal platform command construction; the URL is data, never shell code. */
export function externalUrlCommand(url: string, platform: string = process.platform): [string, string[]] | undefined {
  const authority = url.match(/^https?:\/\/([^/?#]*)/i)?.[1];
  if (!authority || authority.includes("@") || /[\s\u0000-\u0020\u007f-\u009f]/u.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  const target = parsed.href;
  if (platform === "darwin") return ["open", ["--", target]];
  // cmd /c start interprets URL metacharacters. The Windows URL handler accepts
  // one URL argument directly; spawn performs native argument quoting.
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", target]];
  return ["xdg-open", [target]];
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Persistent state for the v3 Noise handshake, kept beside the SDK config file.
 *
 * `noise_key` holds this client's static X25519 private key and `noise_pins.json`
 * the hub keys it has pinned. Both are written `0600`, and the key file is
 * refused if it is group- or world-accessible, matching every other on-disk
 * secret the SDK reads.
 *
 * The static key has to persist: a hub pins it on first contact, so a client
 * that regenerates it looks like a different peer and is refused.
 */
export async function readNoiseState(directory: string, filename: string): Promise<string | undefined> {
  const path = join(directory, filename);
  try {
    await stat(path);
    if (filename === NOISE_KEY_FILENAME || filename === NOISE_PSK_FILENAME) {
      return await readSecretFile(path, filename === NOISE_KEY_FILENAME ? "Noise key file" : "Noise PSK cache");
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof ThalovantIdentityError) throw error;
    throw new ThalovantIdentityError(`Could not read ${filename}; existing Noise state was not reset.`);
  }
}

/** Serialize a complete state transaction across Node processes; never steal a lock. */
export async function withNoiseStateLock<T>(directory: string, work: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, ".noise-state.lock");
  const owner = `${process.pid}:${randomUUID()}`;
  const deadline = performance.now() + timeoutMs;
  let handle;
  for (;;) {
    try {
      handle = await open(path, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new ThalovantIdentityError("Could not acquire the Noise state lock.");
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new ThalovantIdentityError("Noise state is locked by another writer. If a writer crashed, confirm it has stopped before removing .noise-state.lock.");
      }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, remaining)));
    }
  }
  try {
    await handle.writeFile(owner, "utf8");
    return await work();
  } finally {
    await handle.close();
    // Recovery is supported only after this writer has stopped. The marker
    // detects an obvious replacement; it does not make live external removal safe.
    if (await readFile(path, "utf8").catch(() => undefined) === owner) {
      await rm(path);
    }
  }
}

export async function writeNoiseState(directory: string, filename: string, contents: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, filename);

  // Write to a unique temporary file in the same directory and rename it into
  // place. Truncating the real file first would leave it empty or half-written
  // if the write failed. The caller's transaction lock also prevents separate
  // processes from publishing competing read/modify/write results.
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    // mode on writeFile only applies at creation, so make it 0600 either way.
    if (process.platform !== "win32") {
      await chmod(temporary, 0o600);
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export const NOISE_KEY_FILENAME = "noise_key";
export const NOISE_PINS_FILENAME = "noise_pins.json";
export const NOISE_PSK_FILENAME = "noise_psks.json";

export function noiseStateDir(): string {
  return dirname(defaultConfigPath("config.yaml"));
}

/**
 * A setting for web pages ({@link NoiseKeyPersistence}), accepted here so that
 * code shared with a page can call it. It changes nothing in Node: the key is
 * a file only its owner can read (mode 0600) in the Noise state folder.
 *
 * Throws `RangeError` for a value a page would refuse too.
 */
export function setNoiseKeyPersistence(mode: NoiseKeyPersistence): void {
  if (mode !== "session" && mode !== "memory" && mode !== "persistent") {
    throw new RangeError('Noise key persistence must be "session", "memory" or "persistent".');
  }
}

/** Always `"persistent"` in Node, whatever {@link setNoiseKeyPersistence} was given. */
export function noiseKeyPersistence(): NoiseKeyPersistence {
  return "persistent";
}

/** A file's absolute path, for `ThalovantIdentity.sourcePath`. */
export function absoluteFilePath(path: string): string {
  return resolve(path);
}

/**
 * The folder an identity read from `sourcePath` keeps its Noise state in when
 * no folder is named: the file's own folder, so every program that reads the
 * same file presents the same key to the hub. Undefined -- the shared default,
 * {@link noiseStateDir} -- when the file already sits there, or when its folder
 * cannot be written (an identity in `/etc` read by an ordinary user).
 */
export function identityNoiseStateDir(sourcePath: string): string | undefined {
  const folder = dirname(resolve(sourcePath));
  if (folder === resolve(noiseStateDir())) return undefined;
  try {
    accessSync(folder, fsConstants.W_OK);
  } catch {
    return undefined;
  }
  return folder;
}

export function defaultInventoryCacheDirectory(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(),'.cache'),'thalovant');
}
export async function readInventoryCache(directory:string,filename:string):Promise<{contents:string;modifiedAt:number}> {
  const handle=await open(join(directory,filename),'r');
  try {
    const info=await handle.stat();
    const limit=8*1024*1024;
    if(info.size>limit)throw new RangeError('Inventory cache exceeds size limit');
    const chunks:Buffer[]=[];let size=0;
    for await (const chunk of handle.createReadStream({autoClose:false})) {
      size+=chunk.length;if(size>limit)throw new RangeError('Inventory cache exceeds size limit');chunks.push(chunk);
    }
    return {contents:Buffer.concat(chunks).toString('utf8'),modifiedAt:info.mtimeMs/1000};
  }
  finally {await handle.close();}
}
export async function writeInventoryCache(directory:string,filename:string,contents:string):Promise<void> {
  await mkdir(directory,{recursive:true,mode:0o700});
  const scratch=join(directory,`.intents-${randomUUID()}.partial`);
  try {
    const handle=await open(scratch,'wx',0o600);
    try {await handle.writeFile(contents,'utf8');await handle.sync();}finally {await handle.close();}
    await rename(scratch,join(directory,filename));
  } finally {await rm(scratch,{force:true});}
}
