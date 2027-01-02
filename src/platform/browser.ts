/**
 * Browser platform bindings. Bundlers substitute this module for
 * `./node.js` through the `browser` map in package.json. It must not import
 * any `node:` builtin, `ws`, `mqtt`, or `yaml` — only Web platform APIs
 * (`globalThis.crypto`, the global `WebSocket`, `TextEncoder`).
 *
 * Every export mirrors `./node.js`. Capabilities that have no Web equivalent
 * (identity files, YAML configs, synchronous AES-GCM, zlib inflate) throw a
 * descriptive error instead of breaking the bundle.
 */
import { ThalovantConnectionError, ThalovantIdentityError } from "../errors.js";
import type { NoiseKeyPersistence, PlatformWebSocket } from "./types.js";

const AUTH_TAG_BITS = 128;

const SYNC_CRYPTO_ERROR =
  "Synchronous AES-GCM helpers are not available in browsers. Use the async variants " +
  "(encryptAsJsonAsync, decryptFromJsonAsync, encryptAsBinaryAsync, decryptBinaryAsync) instead.";

interface BrowserWebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
}

type BrowserWebSocketConstructor = new (url: string) => BrowserWebSocketLike;

export const isBrowserPlatform = true;

function requireCrypto(): Crypto {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj) {
    throw new Error("The Web Crypto API (globalThis.crypto) is not available in this environment.");
  }
  return cryptoObj;
}

export function randomUUID(): string {
  const cryptoObj = requireCrypto();
  if (typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function randomBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  requireCrypto().getRandomValues(out);
  return out;
}

export function aesGcmEncryptSync(_key: Uint8Array, _nonce: Uint8Array, _plaintext: Uint8Array): Uint8Array {
  throw new Error(SYNC_CRYPTO_ERROR);
}

export function aesGcmDecryptSync(_key: Uint8Array, _nonce: Uint8Array, _sealed: Uint8Array): Uint8Array {
  throw new Error(SYNC_CRYPTO_ERROR);
}

/** AES-128-GCM seal via Web Crypto; returns `ciphertext || tag` (tag is 16 bytes). */
export async function aesGcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const subtle = requireCrypto().subtle;
  const cryptoKey = await subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["encrypt"]);
  const sealed = await subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, tagLength: AUTH_TAG_BITS },
    cryptoKey,
    plaintext as BufferSource,
  );
  return new Uint8Array(sealed);
}

/** AES-128-GCM open via Web Crypto; expects `ciphertext || tag` (tag is 16 bytes). */
export async function aesGcmDecrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  const subtle = requireCrypto().subtle;
  const cryptoKey = await subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["decrypt"]);
  const plaintext = await subtle.decrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, tagLength: AUTH_TAG_BITS },
    cryptoKey,
    sealed as BufferSource,
  );
  return new Uint8Array(plaintext);
}

export function inflateBytes(_bytes: Uint8Array, _maxOutputLength: number): Uint8Array {
  throw new Error("Compressed HiveMind binary frames are not supported in browsers.");
}

export function createPlatformWebSocket(url: string): PlatformWebSocket {
  return new BrowserPlatformWebSocket(url);
}

class BrowserPlatformWebSocket implements PlatformWebSocket {
  private readonly socket: BrowserWebSocketLike;

  constructor(readonly url: string) {
    const WebSocketCtor = (globalThis as { WebSocket?: BrowserWebSocketConstructor }).WebSocket;
    if (!WebSocketCtor) {
      throw new ThalovantConnectionError("The global WebSocket constructor is not available in this environment.");
    }
    this.socket = new WebSocketCtor(url);
    this.socket.binaryType = "arraybuffer";
  }

  get isOpen(): boolean {
    return this.socket.readyState === 1;
  }

  onOpen(handler: () => void): void {
    this.socket.addEventListener("open", () => handler());
  }

  onMessage(handler: (data: string | Uint8Array) => void): void {
    this.socket.addEventListener("message", (event: { data?: unknown }) => {
      const data = event?.data;
      if (typeof data === "string") {
        handler(data);
      } else if (data instanceof ArrayBuffer) {
        handler(new Uint8Array(data));
      } else if (data instanceof Uint8Array) {
        handler(data);
      }
    });
  }

  onClose(handler: (code: number, reason: string) => void): void {
    this.socket.addEventListener("close", (event: { code?: unknown; reason?: unknown }) => {
      handler(Number(event?.code ?? 1006), String(event?.reason ?? ""));
    });
  }

  onError(handler: (error: Error) => void): void {
    this.socket.addEventListener("error", () => handler(new Error("WebSocket error")));
  }

  async send(data: string | Uint8Array): Promise<void> {
    this.socket.send(data);
  }

  close(): void {
    this.socket.close();
  }

  terminate(): void {
    this.socket.close();
  }
}

/** A page cannot read its own address: {@link onOnline} tells of another network. */
export async function ownAddresses(): Promise<string> {
  return "";
}

/** Call `heard` each time the browser is online again, until the returned function is called. */
export function onOnline(heard: () => void): () => void {
  const page = globalThis as Partial<Pick<EventTarget, "addEventListener" | "removeEventListener">>;
  page.addEventListener?.("online", heard);
  return () => page.removeEventListener?.("online", heard);
}

/** Whether timers may run far too late although the computer is awake: those of a hidden page do. */
export function timersHeldBack(): boolean {
  return (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === "hidden";
}

export async function readSecretFile(path: string, description: string): Promise<string> {
  throw new ThalovantIdentityError(
    `Reading the ${description} from disk is not supported in browsers: ${path}. ` +
    "Construct ThalovantIdentity with an in-memory identity object instead.",
  );
}

export function parseYamlText(_text: string): unknown {
  throw new ThalovantIdentityError("YAML config files are not supported in browsers.");
}

export function defaultConfigPath(_filename: string): string {
  throw new ThalovantIdentityError("The Thalovant config file path is not available in browsers.");
}

/** An environment variable; a blank one counts as not set, so that it hides no other. */
export function envVar(name: string): string | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  return value?.trim() ? value : undefined;
}

/**
 * Best-effort attempt to open a URL in a new browser tab. Resolves `false`
 * (never throws) when blocked, for example by a popup blocker, so callers can
 * always fall back to showing the URL.
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  try {
    const opener = (globalThis as { open?: (url: string, target?: string) => unknown }).open;
    if (typeof opener !== "function") {
      return false;
    }
    return opener(url, "_blank") != null;
  } catch {
    return false;
  }
}

export const NOISE_KEY_FILENAME = "noise_key";
export const NOISE_PINS_FILENAME = "noise_pins.json";
export const NOISE_PSK_FILENAME = "noise_psks.json";

/**
 * Browsers have no config directory, so the Noise state is namespaced under a
 * single web-storage prefix instead.
 */
export function noiseStateDir(): string {
  return "thalovant:noise";
}

/** Browsers read no identity files; a path is kept as given. */
export function absoluteFilePath(path: string): string {
  return path;
}

/** A browser keeps every identity's Noise state under one namespace. */
export function identityNoiseStateDir(_sourcePath: string): string | undefined {
  return undefined;
}

const memoryNoiseState = new Map<string, string>();

/**
 * The Noise state that is secret: this client's static private key, and the
 * pre-shared keys derived from the password. The hub pins (`noise_pins.json`)
 * are public keys and stay in `localStorage` whatever the setting.
 */
const SECRET_NOISE_STATE: ReadonlySet<string> = new Set([NOISE_KEY_FILENAME, NOISE_PSK_FILENAME]);

const NOISE_KEY_PERSISTENCE: readonly NoiseKeyPersistence[] = ["session", "memory", "persistent"];

let noiseKeyPersistenceMode: NoiseKeyPersistence = "session";

/**
 * Choose where this page keeps its Noise secrets ({@link NoiseKeyPersistence}).
 * Call it before the first connect; it applies to every client on the page.
 *
 * The default, `"session"`, keeps them in `sessionStorage`: out of
 * `localStorage`, where versions before this setting left the private key
 * readable by any script on the origin for as long as the browser kept it.
 * `"persistent"` is that old behaviour, as an explicit choice. Whatever is
 * chosen, the secrets are moved to that place the next time they are read and
 * removed from the others, so an entry an older version left in
 * `localStorage` is gone after the first connect unless `"persistent"` is set.
 *
 * Throws `RangeError` for any other value.
 */
export function setNoiseKeyPersistence(mode: NoiseKeyPersistence): void {
  if (!NOISE_KEY_PERSISTENCE.includes(mode)) {
    throw new RangeError('Noise key persistence must be "session", "memory" or "persistent".');
  }
  noiseKeyPersistenceMode = mode;
}

/** Where this page keeps its Noise secrets: see {@link setNoiseKeyPersistence}. */
export function noiseKeyPersistence(): NoiseKeyPersistence {
  return noiseKeyPersistenceMode;
}

function webStore(name: "localStorage" | "sessionStorage"): Storage | undefined {
  try {
    const storage = (globalThis as { localStorage?: Storage; sessionStorage?: Storage })[name];
    // Touch it: a browser with site data blocked exposes the object but throws
    // on access, and a private window can throw on write.
    storage?.getItem("thalovant:noise:probe");
    return storage;
  } catch {
    return undefined;
  }
}

function localStore(): Storage | undefined {
  return webStore("localStorage");
}

/** `storage.getItem`, with a store that fails read as holding nothing. */
function storedItem(storage: Storage | undefined, key: string): string | undefined {
  try {
    return storage?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `storage.setItem`; false when there is no store or it refused (quota, a private window). */
function storeItem(storage: Storage | undefined, key: string, contents: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, contents);
    return true;
  } catch {
    return false;
  }
}

/** `storage.removeItem`, with a store that fails left as it is. */
function dropItem(storage: Storage | undefined, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing more can be done from a page; the next read tries again.
  }
}

/**
 * A secret an SDK before {@link setNoiseKeyPersistence} left in
 * `localStorage`, taken out of it: the entry is removed, and its value is
 * returned to be kept where the setting says.
 *
 * A key that is not 64 hex digits is removed and not returned. Handing it on
 * would end every connect with "the stored Noise key is not a 32-byte hex
 * key", and a page has no file to restore; with nothing returned the client
 * makes a new key, which the hub refuses until the connection is paired again.
 */
function takeFromLocalStorage(key: string, filename: string): string | undefined {
  const local = localStore();
  const left = storedItem(local, key);
  if (left === undefined) return undefined;
  dropItem(local, key);
  if (filename === NOISE_KEY_FILENAME && !/^[0-9a-fA-F]{64}$/.test(left.trim())) return undefined;
  return left;
}

/**
 * Read one of the secrets, moving it to where the setting says when it is
 * found somewhere else. It is only ever left in one web store.
 */
function readNoiseSecret(key: string, filename: string): string | undefined {
  const session = webStore("sessionStorage");
  if (noiseKeyPersistenceMode === "persistent") {
    const local = localStore();
    const kept = storedItem(local, key);
    if (kept !== undefined) {
      dropItem(session, key);
      return kept;
    }
    // Chosen after a first connect: the key this tab already showed its hub
    // is the one kept from now on.
    const carried = storedItem(session, key) ?? memoryNoiseState.get(key);
    if (carried !== undefined && storeItem(local, key, carried)) dropItem(session, key);
    return carried;
  }
  const left = takeFromLocalStorage(key, filename);
  if (noiseKeyPersistenceMode === "session") {
    const kept = storedItem(session, key);
    if (kept !== undefined) return kept;
    // The key this page already used wins over one another tab left behind.
    const carried = memoryNoiseState.get(key) ?? left;
    if (carried !== undefined) {
      memoryNoiseState.set(key, carried);
      storeItem(session, key, carried);
    }
    return carried;
  }
  // "memory": nothing stays in a web store.
  const carried = memoryNoiseState.get(key) ?? storedItem(session, key) ?? left;
  dropItem(session, key);
  if (carried !== undefined) memoryNoiseState.set(key, carried);
  return carried;
}

/** Keep one of the secrets where the setting says, and nowhere else a script can look it up. */
function writeNoiseSecret(key: string, contents: string): void {
  memoryNoiseState.set(key, contents);
  const local = localStore();
  const session = webStore("sessionStorage");
  if (noiseKeyPersistenceMode === "persistent") {
    // Quota or a private window: the in-memory copy still serves this page.
    if (storeItem(local, key, contents)) dropItem(session, key);
    return;
  }
  dropItem(local, key);
  if (noiseKeyPersistenceMode === "session") storeItem(session, key, contents);
  else dropItem(session, key);
}

/**
 * Read Noise state.
 *
 * The hub pins are public keys and live in `localStorage`. The static private
 * key and the cached pre-shared keys live where {@link setNoiseKeyPersistence}
 * says: `sessionStorage` by default, so that a reload keeps the key a hub
 * pinned on first contact, and a closed tab ends it. An entry an earlier
 * version left in `localStorage` is moved out of it here, on the first read.
 *
 * Where the chosen store is unavailable (a private window, site data blocked)
 * this falls back to memory: the key lasts one page, and a hub that has
 * pinned this client refuses the next one until it is paired again. That is a
 * browser storage limit, not something the SDK can work around.
 */
export async function readNoiseState(directory: string, filename: string): Promise<string | undefined> {
  const key = `${directory}:${filename}`;
  if (SECRET_NOISE_STATE.has(filename)) return readNoiseSecret(key, filename);
  return storedItem(localStore(), key) ?? memoryNoiseState.get(key) ?? undefined;
}

/** Write Noise state: a secret where the setting says, the hub pins in `localStorage`. */
export async function writeNoiseState(directory: string, filename: string, contents: string): Promise<void> {
  const key = `${directory}:${filename}`;
  if (SECRET_NOISE_STATE.has(filename)) {
    writeNoiseSecret(key, contents);
    return;
  }
  memoryNoiseState.set(key, contents);
  // Quota or a private window; the in-memory copy above still serves this page.
  storeItem(localStore(), key, contents);
}

/** Browser transactions use noise-store's in-page queue; namespaces must not be shared across tabs. */
export async function withNoiseStateLock<T>(_directory: string, work: () => Promise<T>): Promise<T> {
  return work();
}

export function defaultInventoryCacheDirectory(): string { return 'thalovant-inventory'; }
export async function readInventoryCache(directory:string,filename:string):Promise<{contents:string;modifiedAt:number}|undefined> {
  const raw=globalThis.localStorage.getItem(`${directory}:${filename}`);
  if(!raw||raw.length>8*1024*1024)return undefined;
  const value:unknown=JSON.parse(raw);
  if(!value||typeof value!=='object'||!('contents' in value)||typeof value.contents!=='string'||!('modifiedAt' in value)||typeof value.modifiedAt!=='number'||!Number.isFinite(value.modifiedAt))return undefined;
  return {contents:value.contents,modifiedAt:value.modifiedAt};
}
export async function writeInventoryCache(directory:string,filename:string,contents:string):Promise<void> {
  globalThis.localStorage.setItem(`${directory}:${filename}`,JSON.stringify({contents,modifiedAt:Date.now()/1000}));
}
