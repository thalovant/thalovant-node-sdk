import { NOT_BACK_IN_TIME, NotSentError, QuestionLateError, type QuestionSendOptions } from "./question.js";
import { base64FromUtf8, base64ToBytes, bytesToBase64, bytesToHex, hexToBytes, utf8Decode, utf8Encode } from "./bytes.js";
import { DEFAULT_USER_AGENT } from "./constants.js";
import {
  ThalovantClientKeyRejectedError,
  ThalovantConnectionError,
  ThalovantHubKeyChangedError,
  ThalovantHubRefusedError,
  ThalovantRuntimeError,
} from "./errors.js";
import {
  buildPrologue,
  canonicalJson,
  derivePskAsync,
  NoiseHandshake,
  NoiseSession,
  NOISE_PATTERN_KK,
  NOISE_PATTERN_XX,
  noiseProtocolName,
  selectNoiseOptions,
} from "./noise.js";
import {
  adoptNoiseState,
  forgetCachedPsk,
  loadCachedPsk,
  loadNoisePin,
  loadOrCreateNoiseKey,
  noiseStateDir as defaultNoiseStateDir,
  pinHubKey,
  saveCachedPsk,
} from "./noise-store.js";
import { BusPayload, EventContext, type ThalovantBinary } from "./events.js";
import { ThalovantIdentity } from "./identity.js";
import { createPlatformWebSocket, identityNoiseStateDir, randomUUID } from "./platform/node.js";
import type { PlatformWebSocket } from "./platform/types.js";
import { decodeHiveBinaryFrame } from "./wire.js";
import { closeRefuses, REFUSAL_SETTLE_MS } from "./link-keeping.js";

const MESH_KINDS = new Set(["broadcast", "propagate", "escalate", "intercom", "rendezvous"]);

/**
 * Turns of the event loop between the end of the refusal window and believing
 * a link that is still open. When the window's timer runs, a close the hub
 * sent in time may still be on the socket, unread: timers run before I/O, so
 * on a loop that was held up the timer and the close are handled in the same
 * turn, the timer first. Counted in turns, not in time, so that a program
 * holding the loop only delays the count and never lets it pass the reader.
 */
const READER_TURNS = 8;

/**
 * The longest a wait for a session's verdict lasts, in milliseconds: the
 * refusal window, plus ten seconds for a socket to hand over a close it has
 * begun to answer. Reaching it is an error, never acceptance.
 *
 * @internal
 */
export const VERDICT_WAIT_LIMIT_MS = REFUSAL_SETTLE_MS + 10_000;


export interface HiveMessage {
  msg_type: string;
  payload: Record<string, unknown>;
  /** Present only on a BINARY frame, whose payload is bytes rather than JSON. */
  binary?: ThalovantBinary;
  metadata?: Record<string, unknown>;
  route?: unknown[];
  node?: string | null;
  target_site_id?: string | null;
  target_pubkey?: string | null;
  source_peer?: string | null;
}

/** Options for one send. */
export interface SendOptions {
  /** Withdraws the send while it is still queued; a frame already being written is finished. */
  signal?: AbortSignal;
}

export interface TransportHealth {
  connected: boolean;
  /**
   * Whether this client has finished its side of the handshake. After an XX
   * handshake that is before the hub has judged this client's key: see
   * {@link TransportHealth.confirmed}.
   */
  handshakeComplete: boolean;
  transportAlive: boolean;
  /**
   * Whether the hub is known to hold the live session: the handshake was KK,
   * the hub has sent a frame under the session's keys, the link stayed up for
   * the refusal window (750 ms) after the handshake, or the carrier answers
   * each request (HTTPS). `false` on a WebSocket link whose XX handshake just
   * ended, while the hub may still refuse it by closing, and whenever no
   * session is up. Over MQTT no refusal can be seen, so it only says the
   * handshake completed. Undefined when the transport cannot say (a transport
   * of the caller's own). `ThalovantClient.checkHealth()` waits for it.
   */
  confirmed?: boolean;
  lastError?: string;
  connection?: TransportConnectionInfo;
}

export type TransportConnectionPhase = "idle" | "connecting" | "open" | "handshake" | "ready" | "closed" | "error";

export interface TransportConnectionInfo {
  phase: TransportConnectionPhase;
  startedAt?: string;
  connectedAt?: string;
  transportOpenMs?: number;
  socketOpenMs?: number;
  handshakeMs?: number;
  connectMs?: number;
  lastError?: string;
  /** The WebSocket close code, when the hub closed an established link. */
  closeCode?: number;
  /**
   * Whether the hub closed the last link the way it refuses credentials (no
   * status, 1000 or 1008). Only a close right after the handshake is a verdict;
   * the same code later is an ordinary drop. `HubSession.run()` reads it.
   */
  refused?: boolean;
  /**
   * Whether that refusal came as an XX handshake ended: the hub refusing this
   * client's own key, because it pinned another one for the connection. See
   * {@link ThalovantClientKeyRejectedError}.
   */
  clientKeyRejected?: boolean;
  /** The folder this client's Noise key is in, when the platform keeps it in one. */
  keyFolder?: string;
  /** Where another program reading the same identity likely keeps its key. */
  otherKeyFolder?: string;
}

/**
 * The error for a link the hub closed right after its handshake, with a
 * refusal: {@link ThalovantClientKeyRejectedError} when it came as an XX
 * handshake ended, a plain {@link ThalovantHubRefusedError} otherwise.
 *
 * @internal
 */
export function refusalAfterHandshake(info: TransportConnectionInfo): ThalovantHubRefusedError {
  if (!info.clientKeyRejected) {
    return new ThalovantHubRefusedError(
      "The hub closed the link right after the handshake: it does not accept these credentials, or not yet.",
    );
  }
  return clientKeyRejected(info.keyFolder, info.otherKeyFolder);
}

function clientKeyRejected(keyFolder?: string, otherKeyFolder?: string): ThalovantClientKeyRejectedError {
  const here = keyFolder ? ` This client's key is in ${keyFolder}.` : "";
  const elsewhere = otherKeyFolder
    ? ` Another program that reads the same identity may keep its key in ${otherKeyFolder}, and the hub may have pinned that one.`
    : "";
  return new ThalovantClientKeyRejectedError(
    "The hub refused this client's Noise key: it pinned a different key for this connection when it first " +
      `connected.${here}${elsewhere} A new handshake cannot fix this. Re-pair, or share the key folder: point every ` +
      "program that uses this identity at the folder holding the key the hub trusts (noiseStateDir).",
    { keyFolder, otherKeyFolder },
  );
}

/**
 * What the hub made of one session, kept for whoever waits on that session.
 *
 * `connect()` returns when this client has finished its side of the
 * handshake. After XX that is before the hub has judged the key it was shown
 * last, and its refusal is a close. A send holds the verdict of the session
 * it writes on, so a redial or a disconnect that moves the transport on
 * meanwhile changes neither what the send is told nor when it is woken.
 *
 * It settles once: accepted (the hub is known to hold the session) or ended
 * (the session is over before that, as a refusal or not).
 *
 * @internal
 */
export class SessionVerdict {
  /** Whether the hub is known to hold the session. */
  accepted = false;
  /** Whether the session ended before the hub was known to hold it. */
  ended = false;
  /** Whether it ended as the hub refusing the credentials. */
  refused = false;
  private keyFolder?: string;
  private otherKeyFolder?: string;
  private readonly listeners = new Set<() => void>();

  /**
   * @param afterXx whether the session's handshake was XX: a refusal of it is
   *   then the hub refusing this client's own key. Kept here because the
   *   transport's record of the pattern is reset by the next dial.
   * @param folders where this client's key is, read only if the hub refuses it.
   */
  constructor(
    readonly afterXx: boolean,
    private readonly folders?: () => { keyFolder?: string; otherKeyFolder?: string },
  ) {}

  get settled(): boolean {
    return this.accepted || this.ended;
  }

  /** The hub is known to hold the session. */
  accept(): void {
    if (this.settled) return;
    this.accepted = true;
    this.wake();
  }

  /** The session is over; `refused` when the hub closed it the way it refuses credentials. */
  end(refused = false): void {
    if (this.settled) return;
    this.ended = true;
    this.refused = refused;
    if (refused && this.afterXx) {
      try {
        ({ keyFolder: this.keyFolder, otherKeyFolder: this.otherKeyFolder } = this.folders?.() ?? {});
      } catch {
        // The error names no folder; it is still the refusal.
      }
    }
    this.wake();
  }

  /** The hub's refusal, when the session ended as one: a new error for each caller. */
  refusal(): ThalovantHubRefusedError | undefined {
    if (!this.refused) return undefined;
    return refusalAfterHandshake({
      phase: "closed",
      clientKeyRejected: this.afterXx,
      keyFolder: this.keyFolder,
      otherKeyFolder: this.otherKeyFolder,
    });
  }

  /** Call `listener` once the verdict settles (at once when it has). Returns a function that withdraws it. */
  onSettled(listener: () => void): () => void {
    if (this.settled) {
      listener();
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private wake(): void {
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const listener of listeners) listener();
  }
}

export interface HiveMindRuntimeTransport extends EventTarget {
  connect(timeoutMs?: number): Promise<void>;
  disconnect(): Promise<void>;
  healthcheck(): TransportHealth;
  connectionInfo?(): TransportConnectionInfo;
  /**
   * The hub's verdict on the session last opened, for a send to hold across
   * its write. A transport without it is never waited on.
   *
   * @internal
   */
  sessionVerdict?(): SessionVerdict | undefined;
  /**
   * `options.signal` withdraws the send while it is still queued behind other
   * frames; a frame already being written is finished.
   */
  emitBus(eventType: string, data: Record<string, unknown>, context: EventContext, options?: SendOptions): Promise<void>;
  sendHiveMessage?(message: HiveMessage, encrypt?: boolean, options?: SendOptions): Promise<void>;
}

export class HiveMindHttpTransport extends EventTarget {
  readonly identity: ThalovantIdentity;
  readonly userAgent: string;
  readonly pollIntervalMs: number;
  protected connected = false;
  protected handshakeComplete = false;
  private polling = false;
  private cookies = "";
  protected connectionEpoch = 0;
  protected receiveChain: Promise<void> = Promise.resolve();
  protected readonly sendTimeoutMs: number;
  /**
   * Where the Noise static key and the pin file live. Undefined uses the
   * platform default: beside the SDK config file in Node, the
   * `thalovant:noise` namespace in a browser (the key in `sessionStorage`
   * unless `setNoiseKeyPersistence` says otherwise, the pins in
   * `localStorage`).
   */
  private readonly noiseStateDir?: string;
  /**
   * The shared folder an SDK before 0.9.1 kept this identity's key in, when
   * its key now lives beside its identity file instead; copied from once, on
   * first use (see `adoptNoiseState`).
   */
  private readonly legacyNoiseStateDir?: string;

  /**
   * The hub's cleartext HELLO payload, kept verbatim because it is bound into
   * the Noise prologue rather than read for the node id alone.
   */
  private serverHello?: Record<string, unknown>;
  private nodeId = "";
  private noiseHandshake?: NoiseHandshake;
  private session?: NoiseSession;
  /** Choose XX whatever is pinned: the KK attempt before this one was refused. */
  private forceXx = false;
  /** The pattern this connect's latest attempt used, once it chose one. */
  protected attemptPattern?: string;
  /** The hub key pinned when this attempt started, checked against the one the hub presents. */
  private attemptPin?: string;
  /** When the handshake completed (monotonic ms), to tell a refusal close from a drop. */
  private handshakeCompletedAt = 0;
  /**
   * Whether the hub has sent a frame that decrypted under this connection's
   * session keys. A hub refuses a key before it sends anything, so once it
   * has, no close is a refusal.
   */
  protected heardFromHub = false;
  /** Whether this client finished its side of the handshake: XX message 3 sent, or KK message 2 read. */
  private handshakeDoneHere = false;
  /**
   * Whether the hub closed the socket. From then on the close decides how the
   * connection ended: a send that fails on the closed socket does not.
   */
  protected peerClosed = false;
  /**
   * The hub's verdict on the session last opened; undefined while a dial has
   * not finished its handshake. A session that ended keeps its own object.
   */
  private verdict?: SessionVerdict;

  /**
   * Deriving the pre-shared key costs 64 MiB and a few hundred milliseconds,
   * and the result is fixed for a (password, node id) pair, so a reconnect to
   * the same hub reuses it.
   */
  // Keyed on the password as well as the node id: a caller that swaps
  // `identity.password` and reconnects on this same transport would otherwise
  // be handed the PSK for the old one and fail the handshake. The password is
  // already in memory on the identity and is never written beside the key.
  private cachedPsk?: { nodeId: string; password: string; psk: Uint8Array };

  /**
   * Serializes sends. Encrypting a message advances the cipher state nonce
   * counter, so two concurrent callers must not interleave: the hub decrypts
   * strictly in counter order and would reject the second message onward.
   */
  private sendChain: Promise<void> = Promise.resolve();


  private pollTimer?: ReturnType<typeof setInterval>;
  protected lastError?: Error;
  private connectStartedMs = 0;
  private transportOpenedMs = 0;
  private handshakeWaiters = new Set<{
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private currentConnection: TransportConnectionInfo = { phase: "idle" };

  private connectionAttempt?: Promise<void>;
  private httpAdmitted = false;
  private httpCleanup?: Promise<void>;
  private pendingRequests = new Set<AbortController>();

  protected connectOnce(work: () => Promise<void>): Promise<void> {
    if (this.connectionAttempt) return this.connectionAttempt;
    const attempt = work();
    this.connectionAttempt = attempt;
    const clear = () => { if (this.connectionAttempt === attempt) this.connectionAttempt = undefined; };
    attempt.then(clear, clear);
    return attempt;
  }

  protected abandonConnectAttempt(): void { this.connectionAttempt = undefined; }

  protected assertConnection(epoch: number): void {
    if (epoch !== this.connectionEpoch) throw new ThalovantConnectionError("HiveMind connection changed during an operation.");
  }

  constructor(identity: ThalovantIdentity, options: { userAgent?: string; pollIntervalMs?: number; sendTimeoutMs?: number; noiseStateDir?: string } = {}) {
    super();
    this.identity = identity;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.sendTimeoutMs = options.sendTimeoutMs ?? 10000;
    // An identity read from a file keeps its key in that file's folder, so
    // every program that reads the file presents the same key to the hub.
    const beside = options.noiseStateDir === undefined && identity.sourcePath
      ? identityNoiseStateDir(identity.sourcePath)
      : undefined;
    this.noiseStateDir = options.noiseStateDir ?? beside;
    this.legacyNoiseStateDir = beside ? defaultNoiseStateDir() : undefined;
  }

  /**
   * The folder this client's Noise key is in, and the other folder where a
   * program reading the same identity would likely keep its own: beside the
   * identity file, or the shared default.
   */
  protected keyFolders(): { keyFolder?: string; otherKeyFolder?: string } {
    const used = this.noiseStateDir ?? defaultNoiseStateDir();
    const candidates = [
      this.identity.sourcePath ? identityNoiseStateDir(this.identity.sourcePath) : undefined,
      defaultNoiseStateDir(),
    ];
    return { keyFolder: used, otherKeyFolder: candidates.find((candidate) => candidate && candidate !== used) };
  }

  /** The refusal for this attempt: the client's own key, when it came as XX ended. */
  protected handshakeRefusal(message: string): ThalovantHubRefusedError {
    if (this.attemptPattern === NOISE_PATTERN_XX && this.handshakeDoneHere) {
      const { keyFolder, otherKeyFolder } = this.keyFolders();
      return clientKeyRejected(keyFolder, otherKeyFolder);
    }
    return new ThalovantHubRefusedError(message);
  }

  get baseUrl(): string {
    const base = this.identity.endpointBase();
    // TLS protects admission credentials; Noise protects runtime messages.
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      throw new ThalovantConnectionError(`The HTTP transport needs a valid https:// endpoint; got ${base}.`);
    }
    if (parsed.protocol !== "https:") {
      throw new ThalovantConnectionError(
        `Refusing to use the HTTP transport over ${parsed.protocol}//. It needs an https:// endpoint: TLS is required for admission credentials.`,
      );
    }
    return base;
  }

  get authorization(): string {
    return base64FromUtf8(`${this.userAgent}:${this.identity.accessKey}`);
  }

  get remoteStaticKey(): string | undefined {
    return this.session?.remoteStaticKey;
  }

  async connect(timeoutMs = 20000): Promise<void> {
    return this.connectOnce(() => this.withXxFallback((budget) => this.connectHttp(budget), timeoutMs));
  }

  /**
   * One connect, and when its KK attempt is refused, one XX attempt at once.
   *
   * A KK handshake that does not authenticate -- the hub closing on its first
   * message with a refusal code, or its answer failing here -- means the
   * password or the hub's key is not what was pinned, and only XX can say
   * which: a wrong password is a refusal, a changed hub key a
   * {@link ThalovantHubKeyChangedError}. The XX attempt is not a downgrade:
   * the pinned key is still checked when it completes. Its outcome is the
   * connect's, inside the same budget.
   */
  protected async withXxFallback(attempt: (timeoutMs: number) => Promise<void>, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    this.forceXx = false;
    this.attemptPattern = undefined;
    try {
      await attempt(timeoutMs);
    } catch (error) {
      // Any refusal during the KK exchange -- its answer failing here, the hub
      // closing with a refusal code (WSS), a request answered 401 or 403
      // (HTTP) -- is followed by XX. MQTT has only the first: a broker relays
      // no refusal of its own. A KK attempt that ran out of time is not
      // retried: the caller's budget is spent.
      // A KK handshake this client completed was not refused over its key or
      // password: the hub could only complete it with the ones it pinned.
      if (!(error instanceof ThalovantHubRefusedError) || this.attemptPattern !== NOISE_PATTERN_KK || this.handshakeDoneHere) {
        throw error;
      }
      this.refusedDuringHandshake();
      this.forceXx = true;
      try {
        await attempt(Math.max(1, deadline - Date.now()));
      } finally {
        this.forceXx = false;
      }
    }
  }

  /** Clean up an owned admission before starting a fresh authenticated session. */
  private async connectHttp(timeoutMs: number): Promise<void> {
    if (this.connected && this.handshakeComplete) return;
    const deadline = Date.now() + timeoutMs;
    // A caller may start reconnect without awaiting disconnect. Finish that
    // owned remote cleanup before admitting a replacement session.
    if (this.httpCleanup) {
      const previousEpoch = this.connectionEpoch;
      await withinDeadline(this.httpCleanup.catch(() => undefined), deadline);
      this.assertConnection(previousEpoch);
    }
    this.beginConnection();
    const epoch = this.connectionEpoch;
    try {
      if (this.httpAdmitted) await this.cleanupHttpAdmission(deadline);
      this.assertConnection(epoch);
      // Track remote admission separately from Noise readiness: a failed poll or
      // send does not remove the access-key session retained by the HTTP plugin.
      await this.httpRequest("/connect", { method: "POST" }, deadline);
      this.assertConnection(epoch);
      this.httpAdmitted = true;
      this.markTransportOpen();
      this.connected = true;
      while (!this.handshakeComplete && Date.now() < deadline) {
        await this.pollOnce(deadline);
        this.assertConnection(epoch);
        if (!this.handshakeComplete) await sleep(50);
        this.assertConnection(epoch);
      }
      if (!this.handshakeComplete) throw new ThalovantConnectionError("HiveMind HTTP Noise handshake timed out.");
      this.startPolling();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new ThalovantConnectionError("HiveMind HTTP connection failed.");
      if (epoch === this.connectionEpoch) {
        const cleanup = this.disconnectHttp(deadline);
        const cleanupEpoch = this.connectionEpoch;
        // Report the connection failure that triggered retirement. Cleanup
        // keeps its remote admission on failure and a later close can retry it.
        await cleanup.catch(() => undefined);
        if (cleanupEpoch === this.connectionEpoch) this.failConnection(error);
      }
      throw error;
    }
  }

  /** Retire local state and retry any HTTP admission still owned by this client. */
  async disconnect(): Promise<void> {
    await this.disconnectHttp();
  }

  /** Keep failure cleanup inside its connect budget while retaining admission ownership. */
  private async disconnectHttp(deadline?: number): Promise<void> {
    this.stopPolling();
    this.abandonConnectAttempt();
    this.clearNoiseState();
    const epoch = this.connectionEpoch;
    this.connected = false;
    this.handshakeComplete = false;
    try {
      if (this.httpAdmitted) await this.cleanupHttpAdmission(deadline);
    } catch (error) {
      if (epoch === this.connectionEpoch) this.failConnection(error as Error);
      throw error;
    }
    if (epoch === this.connectionEpoch) {
      // Keep replica affinity across reconnects: another replica may still
      // own an older admission for this identity.
      this.markClosed();
    }
  }

  /** Clear admission ownership only after the matching replica confirms cleanup. */
  private cleanupHttpAdmission(deadline?: number): Promise<void> {
    if (this.httpCleanup) return this.httpCleanup;
    const epoch = this.connectionEpoch;
    const work = this.httpRequest("/disconnect", { method: "POST" }, deadline).then(() => {
      this.assertConnection(epoch);
      this.httpAdmitted = false;
    });
    this.httpCleanup = work;
    const clear = () => { if (this.httpCleanup === work) this.httpCleanup = undefined; };
    void work.then(clear, clear);
    return work;
  }

  healthcheck(): TransportHealth {
    return {
      connected: this.connected,
      handshakeComplete: this.handshakeComplete,
      transportAlive: this.connected && Boolean(this.pollTimer),
      confirmed: this.sessionConfirmed(),
      lastError: this.lastError?.message,
      connection: this.connectionInfo(),
    };
  }

  connectionInfo(): TransportConnectionInfo {
    return { ...this.currentConnection };
  }

  /** @internal */
  sessionVerdict(): SessionVerdict | undefined {
    return this.verdict;
  }

  /** Whether a session is up and the hub is known to hold it; see {@link TransportHealth.confirmed}. */
  protected sessionConfirmed(): boolean {
    return this.connected && this.handshakeComplete && this.verdict?.accepted === true;
  }

  /**
   * The handshake has just ended on this side: say when the hub is known to
   * hold the session. Here, at once: over HTTPS every send is a request the
   * hub answers (the encrypted HELLO was, before this), and a session it
   * aborted is answered 401. A broker relays no close, so over MQTT there is
   * nothing more to wait for either. A WebSocket overrides this.
   *
   * @internal
   */
  protected beginSettling(verdict: SessionVerdict): void {
    verdict.accept();
  }

  async emitBus(eventType: string, data: Record<string, unknown>, context: EventContext, options?: SendOptions): Promise<void> {
    await this.sendHiveMessage({
      msg_type: "bus",
      payload: { type: eventType, data, context },
      metadata: {},
      route: [],
      node: null,
      target_site_id: null,
      target_pubkey: null,
      source_peer: null,
    }, true, options);
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    const epoch = this.connectionEpoch;
    this.pollTimer = setInterval(() => {
      if (this.polling || epoch !== this.connectionEpoch) return;
      this.polling = true;
      this.pollOnce().catch((error: Error) => {
        if (epoch === this.connectionEpoch) {
          this.stopPolling();
          this.rejectHandshake(error);
          // A poll answered 401 or 403 before the hub sent anything: the hub's
          // listener refusing the session it aborted, as a WebSocket close with
          // a refusal code right after the handshake does.
          if (error instanceof ThalovantHubRefusedError && !this.heardFromHub) this.markRefused();
        }
      }).finally(() => { if (epoch === this.connectionEpoch) this.polling = false; });
    }, this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async httpRequest(path: string, init: RequestInit = {}, deadline = Date.now() + this.sendTimeoutMs): Promise<Record<string, unknown>> {
    const epoch = this.connectionEpoch;
    const controller = new AbortController();
    this.pendingRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    try {
      const headers = new Headers(init.headers);
      if (this.cookies) headers.set("cookie", this.cookies);
      const response = await fetch(`${this.baseUrl}${path}?authorization=${encodeURIComponent(this.authorization)}`, {
        ...init, headers, signal: controller.signal, credentials: "include", redirect: "error",
      });
      this.assertConnection(epoch);
      if (!response.ok) {
        // The hub's HTTP listener turning the credentials away, on any request
        // -- the admission or one during the Noise exchange -- as a WebSocket
        // upgrade answered 401 or 403 does.
        if (response.status === 401 || response.status === 403) {
          throw new ThalovantHubRefusedError(`The hub refused this connection's credentials (HTTP ${response.status}).`);
        }
        throw new ThalovantConnectionError(`HiveMind HTTP request failed (${response.status}).`);
      }
      const cookieValues = response.headers?.getSetCookie?.() ?? [response.headers?.get("set-cookie") ?? ""];
      for (const value of cookieValues) {
        const cookie = value.split(";", 1)[0];
        if (epoch === this.connectionEpoch && cookie.startsWith("hivemind_http_replica=")) this.cookies = cookie;
      }
      const body = await response.json() as Record<string, unknown>;
      this.assertConnection(epoch);
      // Only a complete known no-session acknowledgment confirms idempotent cleanup.
      const alreadyDisconnected = path === "/disconnect" && body && Object.keys(body).length === 1 &&
        (body.error === "Already Disconnected" || body.error === "Client is not connected");
      if (!body || typeof body !== "object" || (body.error && !alreadyDisconnected)) throw new ThalovantRuntimeError("HiveMind HTTP rejected the request.");
      if (path === "/connect" && body.status !== "Connected") throw new ThalovantConnectionError("Invalid HiveMind HTTP admission response.");
      if (path === "/send_message" && !["message sent", "buffered"].includes(String(body.status))) throw new ThalovantConnectionError("Invalid HiveMind HTTP send response.");
      if (path === "/disconnect" && (body.ok === false || (body.status !== "Disconnected" && !alreadyDisconnected))) throw new ThalovantConnectionError("Invalid HiveMind HTTP disconnect response.");
      return body;
    } catch (error) {
      if (error instanceof ThalovantConnectionError || error instanceof ThalovantRuntimeError) throw error;
      // Native fetch/JSON errors may embed the authorization URL or a response
      // preview. Keep those details out of public exceptions and diagnostics.
      throw new ThalovantConnectionError("HiveMind HTTP request failed.");
    } finally { clearTimeout(timer); this.pendingRequests.delete(controller); }
  }

  private async pollOnce(deadline?: number): Promise<void> {
    if (!this.connected) return;
    const epoch = this.connectionEpoch;
    const body = await this.httpRequest("/get_messages", {}, deadline);
    if (epoch !== this.connectionEpoch) return;
    if (!Array.isArray(body.messages)) throw new ThalovantConnectionError("Invalid HiveMind HTTP message response.");
    for (const raw of body.messages) {
      this.assertConnection(epoch);
      await this.receiveRawMessage(raw);
    }
    if (this.session) {
      const binary = await this.httpRequest("/get_binary_messages", {}, deadline);
      if (epoch !== this.connectionEpoch) return;
      if (!Array.isArray(binary.b64_messages)) throw new ThalovantConnectionError("Invalid HiveMind HTTP binary response.");
      for (const raw of binary.b64_messages) {
        this.assertConnection(epoch);
        if (typeof raw !== "string") throw new ThalovantConnectionError("Invalid HiveMind HTTP Noise frame.");
        await this.receiveRawMessage(base64ToBytes(raw));
      }
    }
  }

  protected receiveRawMessage(raw: unknown): Promise<void> {
    const epoch = this.connectionEpoch;
    const received = this.receiveChain.then(async () => {
      if (epoch === this.connectionEpoch) await this.handleRawMessage(raw);
    });
    this.receiveChain = received.catch(() => undefined);
    return received;
  }

  protected clearNoiseState(reason = new ThalovantConnectionError("HiveMind connection was closed or replaced.")): void {
    this.connectionEpoch++;
    this.polling = false;
    for (const controller of this.pendingRequests) controller.abort();
    this.pendingRequests.clear();
    for (const waiter of this.handshakeWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
    this.handshakeWaiters.clear();
    this.session = undefined;
    this.noiseHandshake = undefined;
    this.serverHello = undefined;
    this.nodeId = "";
    this.sendChain = Promise.resolve();
    this.receiveChain = Promise.resolve();
  }

  /**
   * Handle one HiveMind frame after serial transport delivery.
   *
   * Before the Noise session exists the frames are cleartext JSON handshake
   * traffic. After it they are Noise transport messages, and the plaintext
   * underneath is what gets parsed.
   */
  protected async handleRawMessage(raw: unknown): Promise<void> {
    let decoded = raw;

    if (this.session) {
      const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
      if (!(bytes instanceof Uint8Array)) {
        throw new ThalovantConnectionError("A text frame arrived on an established v3 Noise session.");
      }
      const frame = this.session.decryptFrame(bytes);
      // Any frame that decrypts, a chunk included: the hub has accepted this
      // client's credentials.
      this.heardFromHub = true;
      this.verdict?.accept();
      if (!frame.complete) return;
      decoded = frame.isJson ? utf8Decode(frame.payload) : frame.payload;
    }

    const message = decodeRawHiveMessage(decoded);
    if (message.msg_type === "hello") {
      this.recordServerHello(message.payload);
      return;
    }
    if (message.msg_type === "handshake" || message.msg_type === "shake") {
      await this.handleHandshake(message.payload);
      return;
    }
    if (!this.session) throw new ThalovantConnectionError("Application message arrived before Noise authentication.");
    if (message.msg_type === "bus") {
      this.dispatchEvent(new CustomEvent<BusPayload>("bus", { detail: message.payload as unknown as BusPayload }));
    } else if (message.msg_type === "bin") {
      // This is how a hub answers speak:synth -- the rendered audio itself --
      // and how a file arrives. Decoded above; without this branch it reached
      // nobody.
      if (message.binary) {
        this.dispatchEvent(new CustomEvent<ThalovantBinary>("binary", { detail: message.binary }));
      }
    } else if (MESH_KINDS.has(message.msg_type) || message.msg_type === "query" || message.msg_type === "cascade") {
      // The five mesh kinds used to fall off the end of this chain with no
      // branch and no log line: a hub relaying them had nobody listening.
      this.dispatchEvent(new CustomEvent<HiveMessage>(message.msg_type, { detail: message }));
    }
  }

  /**
   * Record the hub's cleartext HELLO. Both its payload and the parameter
   * HANDSHAKE payload are bound into the Noise prologue, so it is kept whole
   * rather than reduced to the node id.
   */
  private recordServerHello(payload: Record<string, unknown>): void {
    if (this.session || this.serverHello) return;
    this.serverHello = payload;
    this.nodeId = typeof payload.node_id === "string" ? payload.node_id : "";
  }

  protected async handleHandshake(payload: Record<string, unknown>): Promise<void> {
    const noiseParams = payload.noise as Record<string, unknown> | undefined;
    if (!noiseParams || typeof noiseParams !== "object") {
      throw new ThalovantConnectionError(
        "This hub did not offer the v3 Noise handshake; the SDK requires a hub running HiveMind-core 5.x or newer.",
      );
    }
    if (typeof noiseParams.msg === "string") {
      await this.continueNoiseHandshake(noiseParams);
      return;
    }
    await this.startNoiseHandshake(payload, noiseParams);
  }

  /**
   * Select a pattern and suite, bind the negotiation into the prologue, and
   * send Noise message 1.
   */
  private async startNoiseHandshake(
    handshakePayload: Record<string, unknown>,
    noiseParams: Record<string, unknown>,
  ): Promise<void> {
    if (!this.nodeId) {
      throw new ThalovantConnectionError(
        "The hub sent its HANDSHAKE parameters before a HELLO carrying node_id.",
      );
    }
    const epoch = this.connectionEpoch;
    if (this.noiseHandshake || this.session) throw new ThalovantConnectionError("Duplicate Noise negotiation.");
    if (this.legacyNoiseStateDir && this.noiseStateDir) {
      // Keep the key this identity's hub already pinned, from the folder an
      // SDK before 0.9.1 kept it in. An old folder it cannot read is no
      // reason to fail (that copies nothing), but a copy that fails here is:
      // going on would make a key of this client's own beside the pins it
      // just copied, which the hub refuses, and the copy would never be made
      // again. Failing leaves no key, so the next connect copies again.
      await adoptNoiseState(this.noiseStateDir, this.legacyNoiseStateDir, this.nodeId);
    }
    const pinned = await loadNoisePin(this.noiseStateDir, this.nodeId);
    // After a KK attempt the hub refused, XX: the pin is still checked when it
    // completes, below and in pinHubKey().
    const selection = selectNoiseOptions(
      stringList(noiseParams.patterns),
      stringList(noiseParams.suites),
      this.forceXx ? undefined : pinned,
    );
    if (!selection) {
      throw new ThalovantConnectionError(
        "No Noise pattern and suite this SDK supports are on offer from the hub.",
      );
    }

    const protocolName = noiseProtocolName(selection.pattern, selection.suite);
    const prologue = buildPrologue(this.serverHello ?? {}, handshakePayload, protocolName);
    const staticKey = await loadOrCreateNoiseKey(this.noiseStateDir);
    const psk = await this.pskFor(this.nodeId);

    if (epoch !== this.connectionEpoch || !this.connected) return;
    this.attemptPattern = selection.pattern;
    this.attemptPin = pinned;
    this.noiseHandshake = new NoiseHandshake(
      selection.pattern,
      selection.suite,
      psk,
      prologue,
      staticKey,
      pinned ? hexToBytes(pinned) : undefined,
    );

    // Message 1 carries this node's binarize capability and its
    // preference-ordered encodings, canonicalized so both peers hash the same
    // bytes.
    const message = this.noiseHandshake.writeMessage(
      utf8Encode(canonicalJson({ binarize: false, encodings: [] })),
    );
    await this.sendCleartext({
      msg_type: "shake",
      payload: { noise: { pattern: selection.pattern, suite: selection.suite, msg: bytesToHex(message) } },
      metadata: {},
      route: [],
    });
  }

  /**
   * Consume the hub's Noise message, send the final one where the pattern needs
   * it, and bring the transport up.
   */
  private async continueNoiseHandshake(noiseParams: Record<string, unknown>): Promise<void> {
    const epoch = this.connectionEpoch;
    const handshake = this.noiseHandshake;
    const nodeId = this.nodeId;
    if (!handshake) {
      throw new ThalovantConnectionError("The hub sent a Noise handshake message before its parameters.");
    }

    try {
      handshake.readMessage(hexToBytes(String(noiseParams.msg)));
    } catch (error) {
      // Authentication failure never erases a trusted server identity.
      // The PSK is the other thing this message authenticates, so a rejection
      // may mean the stored key came from a password that has since been
      // rotated. Drop it; the next attempt derives from the current one.
      await this.forgetPsk(nodeId);
      throw error;
    }

    // The hub's key is known now: a pinned hub answering with another key is
    // not the pinned hub, and hears nothing more from this client -- not even
    // message 3, which carries this client's static key.
    const presented = handshake.remoteStaticKey;
    if (this.attemptPin && presented && presented.toLowerCase() !== this.attemptPin.toLowerCase()) {
      throw new ThalovantHubKeyChangedError("The hub's Noise static key is not the one pinned for it; refusing the connection.");
    }

    try {
      if (!handshake.isFinished) {
        // XXpsk2 message 3: our encrypted static key and the final DH mix. The
        // pattern and suite are named only on message 1.
        const final = handshake.writeMessage();
        // Done here from the moment message 3 exists: a refusal while it goes
        // out -- a 401 to it, a close before its send settles -- comes after
        // the hub has read this client's key, as one right after it does.
        this.handshakeDoneHere = true;
        await this.sendCleartext({
          msg_type: "shake",
          payload: { noise: { msg: bytesToHex(final) } },
          metadata: {},
          route: [],
        });
      }
      this.handshakeDoneHere = true;

      this.assertConnection(epoch);
      const session = handshake.intoSession();
      if (session.remoteStaticKey) {
        await pinHubKey(this.noiseStateDir, nodeId, session.remoteStaticKey);
      }
      if (epoch !== this.connectionEpoch || !this.connected) return;
      this.session = session;
      this.noiseHandshake = undefined;

      // The first Noise transport message is the encrypted HELLO.
      await this.sendHiveMessage({
        msg_type: "hello",
        payload: {
          pubkey: this.identity.publicKey ?? "",
          session: { session_id: `thalovant-node-${randomUUID()}` },
          site_id: this.identity.siteId,
        },
        metadata: {},
        route: [],
      });
    } catch (error) {
      // Refused while the last frames of a handshake this client completed
      // were going out -- an HTTPS hub answers them with 401 once it has
      // aborted on the key XX just showed it. After XX that is the hub
      // refusing this client's own key.
      if (error instanceof ThalovantHubRefusedError && !(error instanceof ThalovantClientKeyRejectedError)) {
        throw this.handshakeRefusal(error.message);
      }
      throw error;
    }
    if (epoch === this.connectionEpoch && this.connected) this.completeHandshake();
  }

  /** Forget the pre-shared key for a hub, here and on disk: the next attempt derives it afresh. */
  private async forgetPsk(nodeId: string): Promise<void> {
    this.cachedPsk = undefined;
    await forgetCachedPsk(this.noiseStateDir, nodeId).catch(() => undefined);
  }

  /**
   * The hub refused during this client's KK handshake. That is what a hub
   * does when it cannot authenticate a KK first message -- because the
   * password changed, or the hub's own key did -- so the PSK may be stale;
   * the XX attempt that follows derives it afresh.
   */
  protected refusedDuringHandshake(): void {
    if (this.attemptPattern === NOISE_PATTERN_KK && this.nodeId) void this.forgetPsk(this.nodeId);
  }

  /** Derive, or reuse, the pre-shared key for a hub. */
  private async pskFor(nodeId: string): Promise<Uint8Array> {
    const password = this.identity.password ?? "";
    const derivedHereForThisHub = this.cachedPsk?.nodeId === nodeId;
    if (derivedHereForThisHub && this.cachedPsk?.password === password) {
      return this.cachedPsk.psk;
    }

    // On disk first: the derivation is argon2id at 64 MiB and its answer never
    // changes for a given password and hub, so a reconnect or a restart should
    // not pay for it again.
    //
    // Unless this transport already derived for this hub under a different
    // password -- then the stored key belongs to that one, and reading it back
    // would only return something known to be stale.
    const stored = derivedHereForThisHub
      ? undefined
      : await loadCachedPsk(this.noiseStateDir, nodeId);
    if (stored) {
      this.cachedPsk = { nodeId, password, psk: stored };
      return stored;
    }

    const psk = await derivePskAsync(password, nodeId);
    this.cachedPsk = { nodeId, password, psk };
    // Persisting is an optimisation, never a reason to fail the connection.
    await saveCachedPsk(this.noiseStateDir, nodeId, psk).catch(() => undefined);
    return psk;
  }

  protected beginConnection(): void {
    if (!this.identity.password) throw new ThalovantConnectionError("The v3 Noise handshake requires the identity password.");
    this.clearNoiseState();
    this.connected = false;
    this.handshakeComplete = false;
    this.heardFromHub = false;
    this.handshakeDoneHere = false;
    this.peerClosed = false;
    // A new dial has no verdict yet. The session before it keeps its own.
    this.verdict = undefined;
    this.lastError = undefined;
    this.connectStartedMs = Date.now();
    this.transportOpenedMs = 0;
    this.currentConnection = {
      phase: "connecting",
      startedAt: new Date(this.connectStartedMs).toISOString(),
    };
  }

  protected markTransportOpen(options: { socket?: boolean } = {}): void {
    const now = Date.now();
    this.transportOpenedMs = now;
    const openMs = Math.max(0, now - this.connectStartedMs);
    this.currentConnection = {
      ...this.currentConnection,
      phase: "handshake",
      transportOpenMs: openMs,
      ...(options.socket ? { socketOpenMs: openMs } : {}),
    };
  }

  protected completeHandshake(): void {
    if (this.handshakeComplete) return;
    this.handshakeComplete = true;
    this.handshakeCompletedAt = performance.now();
    const verdict = new SessionVerdict(this.attemptPattern === NOISE_PATTERN_XX, () => this.keyFolders());
    this.verdict = verdict;
    this.beginSettling(verdict);
    const now = Date.now();
    this.currentConnection = {
      ...this.currentConnection,
      phase: "ready",
      connectedAt: new Date(now).toISOString(),
      handshakeMs: Math.max(0, now - (this.transportOpenedMs || this.connectStartedMs)),
      connectMs: Math.max(0, now - this.connectStartedMs),
    };
    for (const waiter of this.handshakeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.handshakeWaiters.clear();
  }

  protected waitForHandshake(timeoutMs: number, timeoutMessage: string): Promise<void> {
    if (this.handshakeComplete) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.handshakeWaiters.delete(waiter);
          const error = new ThalovantConnectionError(timeoutMessage);
          this.failConnection(error);
          reject(error);
        }, timeoutMs),
      };
      this.handshakeWaiters.add(waiter);
    });
  }

  protected rejectHandshake(error: Error): void {
    this.failConnection(error);
    for (const waiter of this.handshakeWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.handshakeWaiters.clear();
  }

  protected failConnection(error: Error): void {
    this.connected = false;
    this.handshakeComplete = false;
    this.clearNoiseState(error);
    this.lastError = error;
    this.currentConnection = {
      ...this.currentConnection,
      phase: "error",
      lastError: error.message,
      connectMs: this.connectStartedMs ? Math.max(0, Date.now() - this.connectStartedMs) : undefined,
    };
  }

  protected markClosed(): void {
    this.currentConnection = {
      ...this.currentConnection,
      phase: "closed",
    };
  }

  /**
   * The hub closed an established link with `code`, at `closedAt` (monotonic
   * ms). Whether that is a refusal is decided by the close's own time: within
   * the settle window after the handshake, before the hub has sent anything
   * that decrypts, a refusal code is the hub's answer to the credentials. A
   * WebSocket learns a close's code with the close itself, so it is never late.
   *
   * `beforeConfirmed` says the close was the refusal of a session the hub had
   * not confirmed yet (the session's verdict). It is the same rule, held
   * to the order of events and not to this side's clock: a close the hub sent
   * inside the window can be read after it, when the program held the event
   * loop or the socket handed the close over late.
   */
  protected markClosedBy(code: number, closedAt = performance.now(), beforeConfirmed = false): void {
    const refused = beforeConfirmed || closeRefuses(code, {
      closedAfterHandshakeMs: closedAt - this.handshakeCompletedAt,
      codeLateMs: 0,
      afterAuthenticatedFrame: this.heardFromHub,
    });
    this.currentConnection = {
      ...this.currentConnection,
      phase: "closed",
      closeCode: code,
      refused,
    };
    if (refused) this.markRefused();
  }

  /** The link just ended with a refusal: record whether it was of this client's key, and where the key is. */
  protected markRefused(): void {
    const keyRejected = this.attemptPattern === NOISE_PATTERN_XX;
    this.currentConnection = {
      ...this.currentConnection,
      refused: true,
      clientKeyRejected: keyRejected,
      ...(keyRejected ? this.keyFolders() : {}),
    };
  }

  protected async sendCleartext(message: HiveMessage): Promise<void> {
    await this.httpRequest("/send_message", {
      method: "POST", body: new URLSearchParams({ message: JSON.stringify(message) }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  }

  protected async sendNoiseFrame(frame: Uint8Array): Promise<void> {
    await this.httpRequest("/send_message", {
      method: "POST", body: new URLSearchParams({ message: bytesToBase64(frame), binary: "1" }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  }

  async sendHiveMessage(message: HiveMessage, _encrypt = true, options?: SendOptions): Promise<void> {
    const session = this.session;
    if (!this.connected || !session) throw new NotSentError("Refusing to send before the v3 Noise session is established.");
    const epoch = this.connectionEpoch;
    const serialized = utf8Encode(JSON.stringify(message));
    const question = (options as QuestionSendOptions | undefined)?.question;
    question?.queue();
    const send = this.sendChain.then(async () => {
      // Withdrawn while queued: nothing was encrypted, so the session's nonce
      // has not moved and the next frame is unaffected.
      if (options?.signal?.aborted) throw withdrawnError();
      if (epoch !== this.connectionEpoch || session !== this.session) throw new NotSentError("Noise session changed before send.");
      if (question && !question.begin()) throw new QuestionLateError(NOT_BACK_IN_TIME);
      try {
        let written = false;
        for (const frame of session.encryptMessage(serialized, true)) {
          this.assertConnection(epoch);
          if (session !== this.session) throw new ThalovantConnectionError("Noise session changed during send.");
          try {
            await this.sendNoiseFrame(frame);
          } catch (error) {
            // Part of the message is out: no longer "not sent".
            if (written && error instanceof NotSentError) throw new ThalovantConnectionError(error.message);
            throw error;
          }
          written = true;
          this.assertConnection(epoch);
        }
      } catch (error) {
        // A send that fails because the hub closed the socket leaves the
        // verdict to the close, which reads the frames that came before it.
        if (epoch === this.connectionEpoch && !this.peerClosed) {
          this.failConnection(error instanceof Error ? error : new Error("Noise send failed."));
        }
        throw error;
      }
    });
    this.sendChain = send.catch(() => undefined);
    return send;
  }
}

export class HiveMindWSSTransport extends HiveMindHttpTransport {
  private socket?: PlatformWebSocket;
  /** The verdict of the session each socket carried, for the close that ends it. */
  private readonly socketVerdicts = new WeakMap<PlatformWebSocket, SessionVerdict>();
  /** Cancels the refusal window's timer, while one is running. */
  private stopWindow?: () => void;
  /** Whether a `ws://` endpoint on another machine may be dialled: see the constructor. */
  private readonly allowCleartext: boolean;

  constructor(
    identity: ThalovantIdentity,
    options: {
      userAgent?: string;
      pollIntervalMs?: number;
      sendTimeoutMs?: number;
      noiseStateDir?: string;
      /**
       * Dial a `ws://` endpoint that is not on this computer. Off by default:
       * the access key is in the URL's query, so without TLS anyone on the
       * path reads it. `ws://` to `localhost`, 127.0.0.0/8 and `::1` needs no
       * opt-in, and `wss://` is never affected. Only `true` opts in.
       */
      allowCleartext?: boolean;
    } = {},
  ) {
    super(identity, options);
    this.allowCleartext = options.allowCleartext === true;
  }

  /**
   * The URL this transport dials, the access key in its query.
   *
   * Throws {@link ThalovantConnectionError} for an identity with no WSS
   * endpoint, for one that is neither `ws://` nor `wss://`, and for `ws://` to
   * a host that is not loopback unless the transport was built with
   * `allowCleartext: true`. The refusal is made before the key is put in the
   * URL, and names the host only.
   */
  get endpoint(): string {
    const endpoint = this.identity.endpointFor("wss");
    if (!endpoint) {
      throw new ThalovantConnectionError("The identity does not include a WSS endpoint.");
    }
    return authorizedUrl(endpoint, this.authorization, "wss", this.allowCleartext);
  }

  /**
   * @param timeoutMs budget for the whole connect. The first handshake with a
   *   hub runs argon2id at 64 MiB, which costs a few hundred milliseconds on
   *   top of the round trips, so the default is generous rather than tight.
   */
  override async connect(timeoutMs = 20000): Promise<void> {
    return this.connectOnce(() => this.withXxFallback((budget) => this.connectWss(budget), timeoutMs));
  }

  private async connectWss(timeoutMs: number): Promise<void> {
    if (this.connected && this.handshakeComplete) return;
    if (!this.identity.password) {
      throw new ThalovantConnectionError(
        "The v3 Noise handshake derives its pre-shared key from the identity password, which is missing.",
      );
    }
    const previous = this.socket;
    this.socket = undefined;
    this.stopSettling();
    if (previous) this.retire(previous);
    this.beginConnection();
    const epoch = this.connectionEpoch;
    const deadline = Date.now() + timeoutMs;
    let url: string;
    try {
      url = this.endpoint;
    } catch (error) {
      // Refused before any socket: the health says so, not "connecting".
      if (error instanceof Error) this.failConnection(error);
      throw error;
    }
    const socket = createPlatformWebSocket(url);
    this.socket = socket;
    socket.onMessage(data => {
      if (socket !== this.socket) return;
      const receivedEpoch = this.connectionEpoch;
      this.receiveRawMessage(data).catch((error: Error) => {
        if (socket !== this.socket || receivedEpoch !== this.connectionEpoch) return;
        // Failed because the hub closed the socket meanwhile: the close decides.
        if (this.peerClosed) return;
        this.lastError = error;
        this.connected = false;
        this.rejectHandshake(error);
        this.retire(socket);
      });
    });
    socket.onClose((code, reason) => {
      const closedAt = performance.now();
      // The verdict of the session this socket carried, if its handshake
      // completed. It is settled here whatever the transport has moved on to:
      // whoever wrote on that session is owed how it ended.
      const verdict = this.socketVerdicts.get(socket);
      if (socket !== this.socket) {
        verdict?.end(closeRefuses(code));
        return;
      }
      this.stopSettling();
      this.peerClosed = true;
      // Frames the hub sent before it closed may still be on their way through
      // the receive chain, and one that decrypts shows the hub accepted the
      // credentials: the verdict waits for them.
      void this.receiveChain.then(() => {
        // A close before the hub was known to hold the session: with a refusal
        // code it is the hub's answer to the credentials, however late this
        // side came to read it. Later, or after a frame from the hub, the
        // verdict is settled already and this changes nothing.
        const beforeConfirmed = verdict !== undefined && !verdict.settled && closeRefuses(code);
        verdict?.end(beforeConfirmed);
        if (socket !== this.socket) return;
        this.connected = false;
        // A session whose write failed first is no longer "complete" here,
        // but its handshake was: the close still says how it ended.
        if (!this.handshakeComplete && !verdict) {
          const suffix = reason ? `: ${reason}` : "";
          // Any step of the handshake, the hub's HELLO and its offer included.
          const refused = closeRefuses(code, { afterAuthenticatedFrame: this.heardFromHub });
          this.rejectHandshake(
            refused
              ? this.handshakeRefusal(`The hub refused this connection's credentials (${code}).`)
              : new ThalovantConnectionError(`HiveMind WSS closed before handshake completed (${code})${suffix}.`),
          );
        } else {
          this.handshakeComplete = false;
          this.clearNoiseState();
          this.markClosedBy(code, closedAt, beforeConfirmed);
        }
      });
    });
    socket.onError(error => {
      if (socket !== this.socket) return;
      this.lastError = error;
      this.connected = false;
      this.rejectHandshake(error);
    });
    try {
      await waitForSocketOpen(socket, timeoutMs);
      this.assertConnection(epoch);
      if (socket !== this.socket) throw new ThalovantConnectionError("HiveMind socket was replaced.");
      this.markTransportOpen({ socket: true });
      this.connected = true;
      await this.waitForHandshake(Math.max(1, deadline - Date.now()), "HiveMind WSS handshake timed out.");
      this.assertConnection(epoch);
    } catch (error) {
      this.retire(socket);
      if (socket === this.socket && epoch === this.connectionEpoch) {
        this.connected = false;
        if (error instanceof Error) this.failConnection(error);
      }
      throw error;
    }
  }

  override async disconnect(): Promise<void> {
    this.abandonConnectAttempt();
    this.stopSettling();
    // Before anything else: whoever waits on the session is told now that it
    // is over. A refusal the hub already gave stays the session's verdict.
    this.sessionVerdict()?.end();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      if (socket.isOpen) socket.close();
      else socket.terminate();
    }
    this.connected = false;
    this.handshakeComplete = false;
    this.clearNoiseState();
    this.markClosed();
  }

  override healthcheck(): TransportHealth {
    return {
      connected: this.connected,
      handshakeComplete: this.handshakeComplete,
      transportAlive: this.connected && (this.socket?.isOpen ?? false),
      confirmed: this.sessionConfirmed(),
      lastError: this.lastError?.message,
      connection: this.connectionInfo(),
    };
  }

  /**
   * Start the doubt a finished handshake leaves, or end it at once.
   *
   * The handshake ends when this side has written its last message. After KK
   * the hub's answer could only be written with this client's pinned key and
   * the password, so the session is held already. After XX the hub's verdict
   * on the key it was shown last is still to come, and comes only as a close:
   * the session counts as held once the hub sends a frame under its keys
   * (`handleRawMessage`) or has kept the link for `REFUSAL_SETTLE_MS`.
   *
   * @internal
   */
  protected override beginSettling(verdict: SessionVerdict): void {
    const socket = this.socket;
    if (!socket) {
      verdict.end();
      return;
    }
    this.socketVerdicts.set(socket, verdict);
    if (this.attemptPattern === NOISE_PATTERN_KK || this.heardFromHub) {
      verdict.accept();
      return;
    }
    this.stopSettling();
    const timer = setTimeout(() => this.windowClosing(socket, verdict, READER_TURNS), REFUSAL_SETTLE_MS);
    this.stopWindow = () => clearTimeout(timer);
  }

  /**
   * The refusal window has run out: believe the link once the reader has had
   * its turns.
   *
   * "Still open" is only true after the socket has been read. Timers run
   * before I/O, so on an event loop that was held up this runs in the same
   * turn as a close the hub sent long before, and ahead of it; accepting on
   * the spot would call a refused link kept. So this runs again for
   * `READER_TURNS` turns of the loop, each after the socket was read, and
   * accepts on the last. A socket that is no longer open by then has the
   * hub's close: the close event settles the verdict, not this.
   */
  private windowClosing(socket: PlatformWebSocket, verdict: SessionVerdict, turns: number): void {
    this.stopWindow = undefined;
    if (verdict.settled || socket !== this.socket || this.peerClosed || !socket.isOpen) return;
    if (turns <= 0) {
      verdict.accept();
      return;
    }
    this.stopWindow = afterSocketRead(() => this.windowClosing(socket, verdict, turns - 1));
  }

  private stopSettling(): void {
    this.stopWindow?.();
    this.stopWindow = undefined;
  }

  /**
   * This side is ending `socket`. While it is still open the hub has said
   * nothing, so its session ends unconfirmed, not refused; a socket that is
   * closing already holds the hub's close, and that close settles it.
   */
  private retire(socket: PlatformWebSocket): void {
    if (socket.isOpen) this.socketVerdicts.get(socket)?.end();
    socket.terminate();
  }

  /**
   * Write a handshake message as a cleartext JSON text frame. Only the
   * handshake exchange travels this way; everything after it goes through the
   * Noise session.
   */
  protected override async sendCleartext(message: HiveMessage): Promise<void> {
    const socket = this.socket;
    if (!socket?.isOpen) {
      throw new ThalovantConnectionError("HiveMind WSS transport is not connected.");
    }
    await sendSocketPayload(socket, JSON.stringify(message), this.sendTimeoutMs);
  }

  protected override async sendNoiseFrame(frame: Uint8Array): Promise<void> {
    const socket = this.socket;
    if (!socket?.isOpen) throw new NotSentError("HiveMind WSS transport is not connected.");
    await sendSocketPayload(socket, frame, this.sendTimeoutMs);
  }

}

/** The string entries of a JSON array, ignoring anything else in it. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Whether a parsed URL's host is this computer: `localhost`, an address in
 * 127.0.0.0/8, or `::1`.
 *
 * `hostname` is a `URL`'s, so an IPv4 address is already dotted (`127.1`
 * reads `127.0.0.1`) and an IPv6 one is bracketed and compressed. Nothing
 * else counts: not `0.0.0.0`, not an IPv4-mapped `::ffff:127.0.0.1`, not
 * `localhost.` or a name under it, and not a name that happens to resolve
 * here -- a name is looked up after this check, by whoever answers the lookup.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return octets !== null && octets.slice(1).every(octet => Number(octet) <= 255);
}

/**
 * The hub's WebSocket URL with the access key in its query.
 *
 * `ws://` is refused for a host that is not loopback unless `allowCleartext`
 * is set: the key would cross the network in the clear. The refusal is thrown
 * before the key is added, and its message carries the host only -- never the
 * key, the query, the path or any `user:password@`.
 */
function authorizedUrl(endpoint: string, authorization: string, expected: "wss", allowCleartext = false): string {
  const parsed = new URL(endpoint);
  if (expected === "wss" && !["ws:", "wss:"].includes(parsed.protocol)) {
    throw new ThalovantConnectionError("WSS endpoint must start with ws:// or wss://.");
  }
  if (parsed.protocol === "ws:" && !allowCleartext && !isLoopbackHost(parsed.hostname)) {
    // An IPv6 host is named without the brackets a URL puts around it, as the other SDKs do.
    throw new ThalovantConnectionError(
      `Refusing ws:// to ${parsed.hostname.replace(/^\[|\]$/g, "")}: the access key would travel unencrypted. ` +
        "Use wss://, or set allowCleartext: true if you trust this network.",
    );
  }
  parsed.searchParams.delete("authorization");
  parsed.searchParams.set("authorization", authorization);
  return parsed.toString();
}

function waitForSocketOpen(socket: PlatformWebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      socket.terminate();
      settle(() => reject(new ThalovantConnectionError("HiveMind WSS connect timed out.")));
    }, timeoutMs);
    socket.onOpen(() => settle(resolve));
    socket.onError(error => settle(() => {
      // The `ws` package names a refused upgrade by its status and nothing
      // else; a browser WebSocket cannot see the status at all.
      const status = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
      reject(status === "401" || status === "403"
        ? new ThalovantHubRefusedError(`The hub refused this connection's credentials (HTTP ${status}).`)
        : new ThalovantConnectionError(`HiveMind WSS connect failed: ${error.message}`));
    }));
    socket.onClose((code, reason) => {
      const suffix = reason ? `: ${reason}` : "";
      settle(() => reject(new ThalovantConnectionError(`HiveMind WSS closed before opening (${code})${suffix}.`)));
    });
  });
}

function sendSocketPayload(socket: PlatformWebSocket, payload: string | Uint8Array, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.terminate();
      reject(new ThalovantConnectionError("HiveMind WSS send timed out."));
    }, timeoutMs);
    socket.send(payload).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ThalovantConnectionError(`HiveMind WSS send failed: ${error.message}`));
      },
    );
  });
}

function decodeRawHiveMessage(raw: unknown): HiveMessage {
  if (raw instanceof ArrayBuffer) {
    raw = new Uint8Array(raw);
  }
  if (raw instanceof Uint8Array) {
    try {
      return JSON.parse(utf8Decode(raw)) as HiveMessage;
    } catch {
      // MQTT delivers HiveMind binary frames rather than JSON text.
    }
    return decodeHiveBinaryFrame(raw) as HiveMessage;
  }
  if (typeof raw === "string") {
    return JSON.parse(raw) as HiveMessage;
  }
  return raw as HiveMessage;
}

/**
 * Run `callback` on a later turn of the event loop, after the socket was
 * read: `setImmediate` runs right after the I/O of its turn where there is
 * one (Node), a zero timer is the closest elsewhere. Returns a function that
 * cancels it.
 */
function afterSocketRead(callback: () => void): () => void {
  if (typeof setImmediate === "function") {
    const handle = setImmediate(callback);
    return () => clearImmediate(handle);
  }
  const handle = setTimeout(callback, 0);
  return () => clearTimeout(handle);
}

function withdrawnError(): Error {
  return new DOMException("The send was withdrawn before it went out.", "AbortError");
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Bound the wait without cancelling cleanup owned by an earlier connection. */
function withinDeadline(work: Promise<void>, deadline: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ThalovantConnectionError("HiveMind HTTP connect timed out while waiting for disconnect.")), Math.max(1, deadline - Date.now()));
    work.then(
      () => { clearTimeout(timer); resolve(); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}
