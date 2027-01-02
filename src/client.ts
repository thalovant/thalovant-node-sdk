import {
  NOT_BACK_IN_TIME,
  NotSentError,
  QuestionLateError,
  QuestionSend,
  QuestionWait,
  handedWindow,
  isGivenUp,
  markUnsent,
  worthWaitingFor,
  type QuestionSendOptions,
} from "./question.js";
import { replyClaimMetadata } from "./events.js";
import {
  EVENT_AUDIO_QUEUE,
  MEDIA_EVENTS,
  EVENT_INTENT_FAILURE,
  EVENT_INTENT_UNMATCHED,
  EVENT_OVOS_UTTERANCE_SPEAK,
  EVENT_POLICY_DENIED,
  EVENT_QUERY_TIMEOUT,
  EVENT_RECOGNIZER_LOOP_UTTERANCE,
  EVENT_SPEAK,
  EVENT_UTTERANCE_HANDLED,
} from "./constants.js";
import { failureError, refusalBelongsToAsk, UNTRACKED_UTTERANCE_GRACE_MS } from "./refusal.js";
import {
  ThalovantConnectionError,
  ThalovantHubRefusedError,
  ThalovantNoReplyError,
  ThalovantRuntimeError,
  ThalovantTimeoutError,
  ThalovantUnsupportedProtocolError,
} from "./errors.js";
import {
  contextWithCorrelation,
  carryConversation,
  CONVERSATION_SESSION_FIELDS,
  HIVE_KINDS,
  BusPayload,
  eventFromBusPayload,
  eventMatchesContext,
  EventContext,
  mergeContext,
  newRequestId,
  newSessionId,
  replyContextFor,
  type ThalovantBinary,
  ThalovantEvent,
  ThalovantReply,
  ReplyMediaBudget,
  utterancePayload,
} from "./events.js";
import { requestContext, type RequestContextOptions } from "./context.js";
import { ThalovantIdentity } from "./identity.js";
import * as intentQueries from "./intents.js";
import { HubIntentInventory, IntentDefinition, IntentRegistration } from "./intents.js";
import { DEFAULT_PROTOCOL_PREFERENCE, HubProtocol } from "./protocols.js";
import { stripSsml, ThalovantDisplayItem } from "./rich.js";
import {
  HiveMindHttpTransport,
  HiveMindMqttTransport,
  HiveMindRuntimeTransport,
  HiveMindWSSTransport,
  HiveMessage,
  refusalAfterHandshake,
  type SendOptions,
  type SessionVerdict,
  TransportConnectionInfo,
  TransportHealth,
  VERDICT_WAIT_LIMIT_MS,
} from "./transport.js";

export type EventHandler = (event: ThalovantEvent) => void | Promise<void>;
export type EventPredicate = (event: ThalovantEvent) => boolean;

export class ThalovantSubscription {
  constructor(private readonly closeFn: () => void) {}
  close(): void {
    this.closeFn();
  }
  unsubscribe(): void {
    this.close();
  }
}

export class ThalovantClient {
  readonly identity: ThalovantIdentity;
  private readonly transport: HiveMindRuntimeTransport;
  /**
   * The conversation each session id is in the middle of.
   *
   * A hub is stateless for a named session, so what the last turn
   * activated comes back on ovos.utterance.handled and has to be sent
   * again with the next utterance or it is gone. Bounded, because a
   * long-lived client handed a fresh session id per turn must not
   * accumulate one entry per turn for ever.
   */
  private readonly conversations = new Map<string, { group: string[]; kept: Record<string, unknown> }>();
  private static readonly MAX_REMEMBERED_CONVERSATIONS = 32;
  /**
   * Session ids one conversation answers to. The cap above counts a group
   * once, so without this a hub that re-translates the id every turn could
   * grow a single group without limit.
   */
  private static readonly MAX_CONVERSATION_ALIASES = 8;

  private readonly replySettleMs: number;
  private readonly emptyReplyWaitMs: number;
  private readonly activeReplyIds = new Set<string>();
  /** When each fire-and-forget utterance went out; see utterancesInFlight(). */
  private readonly untrackedSends: number[] = [];
  private connected = false;
  // Whether this client has had a link since it was last closed and since a
  // question last waited for one in vain. Only then does a question wait for
  // the link: a hub that was away all along is said at once (question.ts).
  // It is 0 when it does not, and else the number of the latest link that came
  // up (`linksProven` counts them), so that a wait which ends takes back only
  // what was known when it began.
  private linkProof = 0;
  private linksProven = 0;
  /** Counts close() calls: each ends the questions waiting for a link. */
  private closes = 0;
  /** Those of them that were the caller hanging up, and not a session letting go of a link. */
  private hangUps = 0;
  /** Woken when close() is called: the sends waiting for the hub's verdict on their session. */
  private readonly closeWakers = new Set<() => void>();
  // Retain timed-out work until both its connect and cleanup settle. A later
  // call may time out waiting here, but may never race an abandoned session.
  private lifecycle: Promise<void> = Promise.resolve();
  private closing: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private cancelConnect?: () => void;

  constructor(
    identity: ThalovantIdentity,
    options: {
      transport?: HiveMindRuntimeTransport;
      protocol?: HubProtocol;
      replySettleMs?: number;
      emptyReplyWaitMs?: number;
      /**
       * Where the v3 Noise static key and pin file live. Undefined uses
       * the platform default: beside the SDK config file in Node, the
       * `thalovant:noise` namespace in a browser (see
       * `setNoiseKeyPersistence` for where a page keeps the key).
       */
      noiseStateDir?: string;
      /**
       * Let the WebSocket link use `ws://` to a hub that is not on this
       * computer. Off by default: the access key travels in the URL, so
       * without TLS anyone on the path reads it, and `connect()` rejects with
       * a `ThalovantCleartextRefusedError` that names the host. `ws://` to
       * `localhost`, 127.0.0.0/8 and `::1` needs no opt-in; `wss://`, HTTPS
       * and MQTT are not affected, and a `transport` of your own decides for
       * itself. Set it only on a network you trust.
       */
      allowCleartext?: boolean;
    } = {},
  ) {
    this.identity = identity;
    this.transport =
      options.transport ??
      transportForProtocol(identity, options.protocol ?? defaultRuntimeProtocol(identity), {
        noiseStateDir: options.noiseStateDir,
        allowCleartext: options.allowCleartext,
      });
    this.replySettleMs = options.replySettleMs ?? 250;
    this.emptyReplyWaitMs = options.emptyReplyWaitMs ?? 5000;
  }

  /** A client for the identity file at `path`. `allowCleartext` is the constructor's: `ws://` off this computer is refused without it. */
  static async fromIdentityFile(path: string, options: { protocol?: HubProtocol; noiseStateDir?: string; allowCleartext?: boolean } = {}): Promise<ThalovantClient> {
    return new ThalovantClient(await ThalovantIdentity.fromFile(path), options);
  }

  /** A client for a profile of the SDK config file. `allowCleartext` is the constructor's: `ws://` off this computer is refused without it. */
  static async fromConfig(options: { path?: string; profile?: string; protocol?: HubProtocol; noiseStateDir?: string; allowCleartext?: boolean } = {}): Promise<ThalovantClient> {
    return new ThalovantClient(await ThalovantIdentity.fromConfig(options), {
      protocol: options.protocol,
      noiseStateDir: options.noiseStateDir,
      allowCleartext: options.allowCleartext,
    });
  }

  /** A client for the identity in the environment. `allowCleartext` is the constructor's: `ws://` off this computer is refused without it. */
  static fromEnv(options: { protocol?: HubProtocol; noiseStateDir?: string; allowCleartext?: boolean } = {}): ThalovantClient {
    return new ThalovantClient(ThalovantIdentity.fromEnv(), options);
  }

  /** Connect and reach authenticated readiness within one caller deadline. */
  async connect(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw operationAbortedError();
    if (this.connected && this.transport.healthcheck().connected && this.transport.healthcheck().handshakeComplete) return;
    const budget = normalizeConnectTimeout(timeoutMs);
    const deadline = performance.now() + budget;
    const generation = this.lifecycleGeneration;
    let expired = false;
    let started = false;
    let transportCompleted = false;
    let cleanup: Promise<void> | undefined;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
    const stop = (error: unknown): void => {
      if (expired) return;
      expired = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (started) {
        this.connected = false;
        cleanup = Promise.resolve().then(() => this.transport.disconnect()).catch(() => undefined);
      }
      reject(error);
    };
    const onAbort = (): void => stop(operationAbortedError());
    const cancel = (): void => stop(new ThalovantConnectionError("Hub connection was closed before it became ready."));
    const timer = setTimeout(() => stop(connectionTimeoutError(budget)), budget);
    signal?.addEventListener("abort", onAbort, { once: true });
    const operation = this.lifecycle.then(async () => {
      try {
        if (expired) return;
        if (generation !== this.lifecycleGeneration) { cancel(); return; }
        if (performance.now() >= deadline) {
          stop(connectionTimeoutError(budget));
          return;
        }
        const health = this.transport.healthcheck();
        if (this.connected && health.connected && health.handshakeComplete) { resolve(); return; }
        started = true;
        this.connected = false;
        this.cancelConnect = cancel;
        await this.transport.connect(Math.max(1, deadline - performance.now()));
        transportCompleted = true;
        while (!expired) {
          if (performance.now() >= deadline) {
            stop(connectionTimeoutError(budget));
            return;
          }
          const ready = this.transport.healthcheck();
          if (ready.connected && ready.handshakeComplete) {
            this.connected = true;
            this.linkProof = ++this.linksProven;
            resolve();
            return;
          }
          const closed = this.closedWhileConnecting();
          if (closed) {
            // The hub closed the link between the end of the handshake and
            // this connect returning -- which is how a hub that does not know
            // this key refuses it. Not a link to wait on until the deadline.
            stop(closed);
            return;
          }
          await sleep(Math.min(20, Math.max(1, deadline - performance.now())));
        }
      } catch (error) {
        stop(error);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.cancelConnect === cancel) this.cancelConnect = undefined;
        await cleanup;
        if (expired && transportCompleted) {
          // Retire a custom transport that completed after its first cleanup.
          await Promise.resolve().then(() => this.transport.disconnect()).catch(() => undefined);
        }
      }
    });
    this.lifecycle = operation.catch(() => undefined);
    return result;
  }

  /** Why the link a connect just opened is already gone, or undefined while it is up. */
  private closedWhileConnecting(): ThalovantConnectionError | undefined {
    let info: TransportConnectionInfo;
    try {
      info = this.connectionInfo();
    } catch {
      return undefined;
    }
    if (info.phase !== "closed" && info.phase !== "error") return undefined;
    if (info.refused) return refusalAfterHandshake(info);
    return new ThalovantConnectionError("The hub closed the link right after the handshake.");
  }

  async connectWithInfo(timeoutMs?: number): Promise<TransportConnectionInfo> {
    await this.connect(timeoutMs);
    return this.connectionInfo();
  }

  /** Cancel pending connects and close within a caller budget (default 6000ms). */
  async close(timeoutMs?: number): Promise<void> {
    this.closes += 1;
    if (!isGivenUp(this)) this.hangUps += 1;
    this.linkProof = 0;
    this.connected = false;
    this.lifecycleGeneration += 1;
    // Now, not when the cleanup is done: a send that waits for the hub's
    // verdict is told the caller hung up as soon as the caller does.
    for (const wake of [...this.closeWakers]) wake();
    this.cancelConnect?.();
    const closing = this.lifecycle.then(() => this.transport.disconnect());
    this.closing = closing;
    this.lifecycle = closing.catch(() => undefined);
    const budget = normalizeConnectTimeout(timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ThalovantConnectionError(`Hub close did not complete within ${budget}ms.`)), budget);
    });
    try {
      await Promise.race([closing, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Observe the actual most recent close, including cleanup retained after timeout. */
  waitForClosed(): Promise<void> {
    return this.closing;
  }

  /**
   * The transport's health as it is this instant, without connecting or
   * waiting. `connected` and `handshakeComplete` say this client finished the
   * handshake; only `confirmed` says the hub holds the session, and right
   * after an XX handshake it is still `false`. Use {@link checkHealth} to
   * wait for the hub's side.
   */
  healthcheck(): TransportHealth {
    return this.transport.healthcheck();
  }

  /**
   * Connect if needed and return the health of a link the hub holds.
   *
   * `connect()` returns when this client has finished the handshake; after XX
   * that is before the hub has judged it (see {@link emit}). On a WebSocket
   * link just opened with XX this waits for the hub to send a frame, keep the
   * link for the 750 ms refusal window, or close it. A link opened with KK,
   * one past the window, HTTPS polling and MQTT add no wait.
   *
   * Rejects with {@link ThalovantClientKeyRejectedError} or
   * {@link ThalovantHubRefusedError} when the hub refused the link: that is no
   * state to poll again. A link that dropped any other way is in the snapshot
   * (`connected` false, `lastError`). A link that looks up while the hub's
   * verdict could not be had has `confirmed: false` and says so in
   * `lastError`. Over MQTT and with a transport of the caller's own no
   * refusal can be seen.
   *
   * `timeoutMs` bounds the connect, as in {@link connect}; `signal` ends the
   * connect and the wait.
   */
  async checkHealth(timeoutMs?: number, signal?: AbortSignal): Promise<TransportHealth> {
    await this.connect(timeoutMs, signal);
    const verdict = this.transport.sessionVerdict?.();
    if (verdict) {
      await this.verdictSettled(verdict, signal);
      // The hub's verdict stands, whatever the caller's signal did meanwhile.
      const refusal = verdict.refusal();
      if (refusal) throw refusal;
      if (signal?.aborted) throw operationAbortedError();
    }
    const health = this.transport.healthcheck();
    if (health.connected && health.handshakeComplete && health.confirmed === false) {
      return { ...health, lastError: health.lastError ?? "The hub has not confirmed this session." };
    }
    return health;
  }

  /**
   * Resolve once `verdict` settles, the caller closes this client, `signal`
   * aborts, or the wait reaches its limit. Never rejects: the caller reads
   * the verdict afterwards. Running out of time is not acceptance.
   */
  private verdictSettled(verdict: SessionVerdict, signal?: AbortSignal): Promise<void> {
    // A signal that aborted earlier (during the write, say) fires no event now.
    if (verdict.settled || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        withdraw();
        this.closeWakers.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, VERDICT_WAIT_LIMIT_MS);
      this.closeWakers.add(done);
      signal?.addEventListener("abort", done, { once: true });
      const withdraw = verdict.onSettled(done);
    });
  }

  /**
   * Write one fire-and-forget frame on the link `connect()` just returned,
   * then wait until the hub is known to hold the session it went out on.
   *
   * The handshake ending on this side is not the hub accepting it: after XX
   * the hub's refusal is a close that reaches this client after the frame is
   * already on the wire, and nothing reads it if the send has returned. So
   * the write is followed by a wait on the session's verdict, which is over
   * at once on a link the hub is known to hold. The frame goes out first: a
   * hub that accepts gets it without delay. It is never written twice.
   *
   * The verdict is taken hold of before the write and asked afterwards: the
   * write can finish, the refusal be read and the transport move on to
   * another session, all before this looks again.
   *
   * `signal` ends the wait: the send then rejects as aborted, unless the hub's
   * verdict is already in. The frame is written by then, and stays written.
   */
  private async publish(write: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    const verdict = this.transport.sessionVerdict?.();
    // Counted, so that a later connection of this client changes nothing here.
    const { closes, hangUps } = this;
    try {
      await write();
    } catch (error) {
      // The close that refuses the session can land between the handshake and
      // the write, and then the write fails as "not connected". Why the link
      // stopped is the answer, once its reader has taken the close in.
      // The caller's signal ends this wait too; the write's own error is then
      // what is known, and says more than "aborted" would.
      if (verdict && error instanceof ThalovantConnectionError && !(error instanceof ThalovantHubRefusedError)) {
        await this.verdictSettled(verdict, signal);
        const refusal = verdict.refusal();
        if (refusal) throw refusal;
      }
      throw error;
    }
    if (!verdict || verdict.accepted) return;
    // The caller closed the client during the write: nobody was waiting yet
    // for that close to wake, so it is seen here.
    if (this.hangUps !== hangUps && !verdict.settled) return;
    await this.verdictSettled(verdict, signal);
    if (verdict.accepted) return;
    // The hub's verdict stands, whoever is closing the client meanwhile.
    const refusal = verdict.refusal();
    if (refusal) throw refusal;
    if (signal?.aborted) throw operationAbortedError();
    // The caller hung up while the hub had said nothing: not the hub's answer.
    if (this.hangUps !== hangUps) return;
    throw new ThalovantConnectionError(
      verdict.ended || this.closes !== closes
        ? "The hub link closed right after the handshake, before the hub had confirmed the session; the message may not have reached the hub."
        : "The hub did not confirm the session in time; the message may not have reached the hub.",
    );
  }

  connectionInfo(): TransportConnectionInfo {
    if (this.transport.connectionInfo) {
      return this.transport.connectionInfo();
    }
    const health = this.transport.healthcheck();
    return health.connection ?? {
      phase: health.handshakeComplete ? "ready" : health.connected ? "open" : "idle",
      lastError: health.lastError,
    };
  }

  conversation(options: { sessionId?: string; lang?: string; context?: EventContext } = {}): ThalovantConversation {
    return new ThalovantConversation(this, options);
  }

  on(
    eventName: string,
    handler: EventHandler,
    options: { context?: EventContext; sessionId?: string; requestId?: string; predicate?: EventPredicate } = {},
  ): ThalovantSubscription {
    const expected = contextWithCorrelation(options.context ?? {}, {
      sessionId: options.sessionId,
      requestId: options.requestId,
    });
    const listener = (raw: Event): void => {
      const detail = (raw as CustomEvent).detail;
      if (detail.type !== eventName) return;
      const event = eventFromBusPayload(detail, detail);
      if (!eventMatchesContext(event, expected)) return;
      if (options.predicate && !options.predicate(event)) return;
      void handler(event);
    };
    this.transport.addEventListener("bus", listener);
    return new ThalovantSubscription(() => this.transport.removeEventListener("bus", listener));
  }

  /** Wait within one total budget, including authenticated connection readiness. */
  async waitForEvent(
    eventName: string,
    options: { timeoutMs?: number; context?: EventContext; sessionId?: string; requestId?: string; predicate?: EventPredicate; signal?: AbortSignal } = {},
  ): Promise<ThalovantEvent> {
    const timeoutMs = requestTimeout(options.timeoutMs);
    const deadline = performance.now() + timeoutMs;
    if (options.signal?.aborted) throw operationAbortedError();
    let terminal = false;
    let sub: ThalovantSubscription | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: (event: ThalovantEvent) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<ThalovantEvent>((accept, fail) => { resolve = accept; reject = fail; });
    // A deadline can expire while the connection still owns cleanup.
    void result.catch(() => undefined);
    const cleanup = (): void => {
      clearTimeout(timer);
      sub?.close();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown): void => {
      if (terminal) return;
      terminal = true;
      cleanup();
      reject(error);
    };
    const timeoutError = () => new ThalovantTimeoutError(`Hub did not emit ${eventName} within ${timeoutMs}ms.`);
    const onAbort = (): void => fail(operationAbortedError());
    timer = setTimeout(() => fail(timeoutError()), timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // Subscribe first: built-in transports publish only authenticated events,
    // including an event arriving just before connect() resolves readiness.
    sub = this.on(eventName, event => {
      if (terminal) return;
      terminal = true;
      cleanup();
      resolve(event);
    }, { ...options, predicate: event => {
      if (terminal) return false;
      if (performance.now() >= deadline) { fail(timeoutError()); return false; }
      try { return options.predicate?.(event) ?? true; }
      catch (error) { fail(error); return false; }
    } });
    try {
      await this.connect(Math.max(1, deadline - performance.now()), options.signal);
      return await result;
    } catch (error) {
      if (error instanceof ThalovantConnectionError && error.cause instanceof ThalovantTimeoutError) throw timeoutError();
      throw error;
    } finally {
      terminal = true;
      cleanup();
    }
  }

  /**
   * Send a bus message, without waiting for an answer to it.
   *
   * Returning means two things: the message was written to the link in full,
   * and the hub holds the session it was written on. The second is not a
   * given on a link opened a moment ago: after an XX handshake (the first
   * connection with a key, or a key the hub has not pinned) the hub's refusal
   * arrives only as a close, after this client is done. So on a WebSocket
   * whose hub has not sent anything under the session's keys yet, this waits
   * for the close or for the 750 ms in which a close is still a refusal
   * (`REFUSAL_SETTLE_MS`, counted from the end of the handshake). A link past
   * that, one the hub has spoken on, one opened with KK, and HTTPS polling,
   * where each send is answered, add no wait.
   *
   * Rejects with {@link ThalovantClientKeyRejectedError} when the hub refused
   * this client's key, {@link ThalovantHubRefusedError} for any other refusal
   * of the credentials, and {@link ThalovantConnectionError} when the link
   * ended otherwise before the hub confirmed the session. The message did not
   * reach the hub's bus in the first two cases and may not have in the third.
   * It is never written a second time.
   *
   * What returning cannot say: what the hub did with the message. One it
   * drops or denies afterwards, a link that dies with the bytes on the way,
   * and a refusal later than the window all look like success here; use
   * {@link ask} when an answer matters. Over MQTT and with a transport of the
   * caller's own there is no close to read, and returning only means the
   * message was written. The same holds when the caller closes the client
   * while this waits: it returns at once.
   *
   * `options.signal` withdraws the message while it has not gone out yet:
   * while the connection is being made (which carries on for other callers),
   * or while it waits behind other frames. A frame already being written is
   * finished.
   */
  async emit(
    eventType: string,
    data: Record<string, unknown> = {},
    context: EventContext = {},
    options: SendOptions = {},
  ): Promise<void> {
    if (options.signal?.aborted) throw operationAbortedError();
    if (eventType !== EVENT_RECOGNIZER_LOOP_UTTERANCE) {
      await this.connect();
      if (options.signal?.aborted) throw operationAbortedError();
      await this.publish(() => this.transport.emitBus(eventType, data, this.contextWithIdentityMetadata(context), options), options.signal);
      return;
    }
    // A fire-and-forget utterance: nothing will wait on it, but the hub may
    // refuse it, and that refusal carries no request id.
    //
    // Recorded once the connection is up and immediately before the publish.
    // Connecting can wait on a transport and its handshake, and starting the
    // window there would spend the grace on it -- leaving a denial to land
    // after it, where an unrelated ask would take it. A connect that fails
    // publishes nothing, so it records nothing.
    //
    // A publish that rejects keeps its record: a transport can fail after the
    // hub already holds the frame, and the hub refuses what it holds. A record
    // that need not have been there costs an ask its deadline; a missing one
    // ends a question the hub never refused.
    await this.connect();
    if (options.signal?.aborted) throw operationAbortedError();
    this.recordUntrackedSend();
    await this.publish(() => this.transport.emitBus(eventType, data, this.contextWithIdentityMetadata(context), options), options.signal);
  }

  /**
   * Answer a message the hub sent, back along the route it came.
   *
   * The reply carries a deep copy of the request's context -- its session, its
   * request id, everything a skill waiting on it matches -- with `source` and
   * `destination` turned round (OVOS-MSG-1 §5.2; see {@link replyContext}), so
   * the hub routes it to the peer that asked. `event` is the delivered
   * {@link ThalovantEvent} or a bus payload `{ type, data, context }`;
   * `context` entries are laid over the request's before the route is turned.
   * `options.signal` withdraws the reply while it has not gone out yet, as
   * {@link emit} does.
   */
  async reply(
    event: ThalovantEvent | BusPayload | { context?: EventContext | null },
    msgType: string,
    data: Record<string, unknown> = {},
    context?: EventContext,
    options: SendOptions = {},
  ): Promise<void> {
    const type = typeof msgType === "string" ? msgType.trim() : "";
    if (!type) throw new TypeError("A reply needs a non-empty message type.");
    await this.emit(type, data, replyContextFor(event, context), options);
  }

  async sendUtterance(
    text: string,
    options: { lang?: string; context?: EventContext; sessionId?: string; requestId?: string } = {},
  ): Promise<void> {
    const prompt = text.trim();
    if (!prompt) throw new Error("sendUtterance() requires a non-empty text prompt.");
    const lang = options.lang ?? "en-us";
    const requestId = options.requestId ?? newRequestId();
    const sessionId = options.sessionId ?? newSessionId();
    await this.emit(
      EVENT_RECOGNIZER_LOOP_UTTERANCE,
      utterancePayload(prompt, lang),
      contextWithCorrelation(options.context ?? {}, {
        sessionId,
        siteId: this.identity.siteId,
        lang,
        requestId,
      }),
    );
  }

  async sendAction(
    payload: string,
    options: { title?: string; lang?: string; context?: EventContext; sessionId?: string; requestId?: string } = {},
  ): Promise<void> {
    const prompt = payload.trim();
    if (!prompt) throw new Error("sendAction() requires a non-empty payload.");
    await this.sendUtterance(prompt, {
      ...options,
      context: mergeContext(options.context, {
        input: { kind: "action", title: options.title, payload: prompt },
      }),
    });
  }

  async sendCode(
    value: string,
    options: { kind?: string; label?: string; lang?: string; context?: EventContext; sessionId?: string; requestId?: string } = {},
  ): Promise<void> {
    const code = value.trim();
    if (!code) throw new Error("sendCode() requires a non-empty value.");
    const lang = options.lang ?? "en-us";
    const requestId = options.requestId ?? newRequestId();
    const sessionId = options.sessionId ?? newSessionId();
    const input = { kind: options.kind ?? "code", label: options.label, value: code, exact: true };
    await this.emit(
      EVENT_RECOGNIZER_LOOP_UTTERANCE,
      { ...utterancePayload(code, lang), input },
      contextWithCorrelation(mergeContext(options.context, { input }), {
        sessionId,
        siteId: this.identity.siteId,
        lang,
        requestId,
      }),
    );
  }

  /** Ask with a total connection/send/collection budget and optional cancellation. */
  /**
   * Listen to one of the hive's own frame kinds.
   *
   * A hub relays more than this client's conversation: `broadcast` is aimed
   * down at every child, `propagate` walks the whole hive, `escalate` goes up
   * to the parent, `intercom` is addressed node to node, and `rendezvous` is
   * the mailbox peers use to find each other through NAT.
   *
   * Returns a function that unsubscribes.
   */
  onHive(kind: string, handler: (frame: unknown) => void): () => void {
    if (!(HIVE_KINDS as readonly string[]).includes(kind)) {
      // Named rather than silently never firing: subscribing to "bus" or to a
      // typo is the kind of mistake that looks like a quiet hub.
      throw new TypeError(`${kind} is not a hive frame kind; expected one of ${HIVE_KINDS.join(", ")}`);
    }
    const listener = (event: Event) => handler((event as CustomEvent).detail);
    this.transport.addEventListener?.(kind, listener);
    return () => this.transport.removeEventListener?.(kind, listener);
  }

  /**
   * Listen for binary frames: rendered speech, and files.
   *
   * This is what a hub sends back for `speak:synth` -- the audio itself, so a
   * client with no synthesiser can still speak -- and how it hands over a
   * file. Delivered by subscription and not on a reply, because a binary frame
   * carries no request id: it cannot be attributed to one `ask()`. Its
   * `utterance` is the only thread back to a turn.
   *
   * `handler` runs on the transport's receive path, in subscription order,
   * like every other subscription here. A handler that blocks holds up the
   * next frame, so hand slow work -- decoding, playback, writing to disk -- to
   * something of your own.
   *
   * Returns a function that unsubscribes.
   */
  onBinary(handler: (frame: ThalovantBinary) => void): () => void {
    const listener = (event: Event) => handler((event as CustomEvent<ThalovantBinary>).detail);
    this.transport.addEventListener?.("binary", listener);
    return () => this.transport.removeEventListener?.("binary", listener);
  }

  /** Send an event across the hive; every node sees it once. */
  async propagate(eventType: string, data: Record<string, unknown> = {}, context: EventContext = {}): Promise<void> {
    return this.sendHive("propagate", eventType, data, context);
  }

  /** Send an event up to the parent node. */
  async escalate(eventType: string, data: Record<string, unknown> = {}, context: EventContext = {}): Promise<void> {
    return this.sendHive("escalate", eventType, data, context);
  }

  /**
   * Send an event down to every child of this hub. **Admin only.**
   *
   * A hub requires admin standing and the `can_broadcast` grant, and a client
   * that sends one without them is not answered with an error -- it is
   * disconnected for misbehaviour. Nothing here can check first: a hub's HELLO
   * carries its public key, peer name and node id, and nothing about what this
   * client may do, so a refusal arrives as a closed socket on the next read.
   */
  async broadcast(eventType: string, data: Record<string, unknown> = {}, context: EventContext = {}): Promise<void> {
    return this.sendHive("broadcast", eventType, data, context);
  }

  /**
   * Wrap a bus event in a hive frame and send it.
   *
   * Nested on purpose: a hub reads `message.payload` of a mesh frame as a
   * HiveMessage of its own and re-stamps its route on it before forwarding, so
   * a flat frame would lose the route.
   */
  private async sendHive(kind: string, eventType: string, data: Record<string, unknown>, context: EventContext): Promise<void> {
    const type = eventType.trim();
    if (!type) throw new TypeError("A hive frame needs a non-empty event type.");
    if (!this.transport.sendHiveMessage) {
      throw new ThalovantUnsupportedProtocolError("This transport does not support HiveMind frames.");
    }
    const sendHiveMessage = this.transport.sendHiveMessage.bind(this.transport);
    await this.connect();
    await this.publish(() => sendHiveMessage({
      msg_type: kind,
      payload: {
        msg_type: "bus",
        payload: { type, data, context: this.contextWithIdentityMetadata(context) },
        metadata: {},
        route: [],
      },
      metadata: {},
      route: [],
    } as never));
  }

  /**
   * Keep the session a hub returned, under every id that reaches it.
   *
   * Filed as an entry per id they aged and were evicted separately, so a
   * caller continuing under the id it sent could lose the carry while one
   * using the hub's answering id kept it -- and the cap counted names rather
   * than conversations.
   */
  private rememberConversation(sessionIds: string[], context: EventContext | undefined): void {
    const session = (context?.session ?? undefined) as Record<string, unknown> | undefined;
    const kept: Record<string, unknown> = {};
    for (const field of CONVERSATION_SESSION_FIELDS) {
      const value = session?.[field];
      if (value === undefined || value === null) continue;
      if (Array.isArray(value) ? value.length === 0 : typeof value === "object" && Object.keys(value as object).length === 0) continue;
      // An empty scalar is not carried state: keeping `response_mode: ""`
      // spent one of the entries the cap allows on a cleared session, so
      // eviction could drop a session that still had state.
      if (value === "") continue;
      kept[field] = value;
    }
    // A bare string would iterate as characters and file the carry under "s",
    // "a", "t" -- silently, since a caller reaching this through a cast has no
    // type to stop it.
    const requested = typeof sessionIds === "string" ? [sessionIds as string] : sessionIds;
    const keys: string[] = [];
    for (const id of requested) if (!keys.includes(id)) keys.push(id);
    if (!keys.length) return;
    // Take over every id these already reach rather than dropping them: a turn
    // continued under the hub's id must not forget the id a satellite still
    // uses for the same conversation.
    for (let index = 0; index < keys.length; index += 1) {
      const previous = this.conversations.get(keys[index]);
      this.conversations.delete(keys[index]);
      if (!previous) continue;
      for (const sibling of previous.group) {
        this.conversations.delete(sibling);
        if (!keys.includes(sibling)) keys.push(sibling);
      }
    }
    // Forgetting is the state, not the absence of one: a turn that ended with
    // nothing active must not leave the old entry behind to resurrect it.
    if (!Object.keys(kept).length) {
      for (const key of keys) this.conversations.delete(key);
      return;
    }
    // This turn's ids come first and inherited ones after, so the tail is the
    // stalest: a hub answering under a fresh translated id (HIVEMIND-BRIDGE-1
    // §4) would otherwise grow one group for ever.
    keys.length = Math.min(keys.length, ThalovantClient.MAX_CONVERSATION_ALIASES);
    const entry = { group: [...keys], kept };
    for (const key of keys) this.conversations.set(key, entry);
    // A Map keeps insertion order, so the first key really is the oldest --
    // but a whole conversation goes at once, not one of its names.
    while (new Set([...this.conversations.values()]).size > ThalovantClient.MAX_REMEMBERED_CONVERSATIONS) {
      const oldest = this.conversations.values().next();
      if (oldest.done) break;
      for (const sibling of oldest.value.group) this.conversations.delete(sibling);
    }
  }

  /** Put the last turn's conversation state back into this turn. */
  private continueConversation(context: EventContext, sessionId: string): EventContext {
    const entry = this.conversations.get(sessionId);
    if (!entry) return context;
    const session = (context.session ?? {}) as Record<string, unknown>;
    const carried = carryConversation(entry.kept, session);
    if (carried === session) return context;
    return { ...context, session: carried } as EventContext;
  }

  async ask(
    text: string,
    options: RequestContextOptions & {
      timeoutMs?: number;
      /** Allow one 45s queue grace on matching hub recovery. Defaults on only without timeoutMs. */
      waitForRecovery?: boolean;
      lang?: string;
      context?: EventContext;
      sessionId?: string;
      requestId?: string;
      replySettleMs?: number;
      emptyReplyWaitMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ThalovantReply> {
    const question = new QuestionSend(Infinity);
    try {
      if (options.signal?.aborted) throw operationAbortedError();
      const requestId = options.requestId ?? newRequestId();
      return await this.withReplyReservation("ask", requestId, () => this.askReserved(text, { ...options, requestId }, question, handedWindow(options)));
    } catch (error) {
      if (question.withdraw()) markUnsent(error);
      throw error;
    } finally {
      // Whatever ended the ask, a question that is still queued stays unsent.
      question.withdraw();
    }
  }

  /** `wait` is the recovery window a session already opened for this question; it goes on here. */
  private async askReserved(
    text: string,
    options: NonNullable<Parameters<ThalovantClient["ask"]>[1]>,
    question: QuestionSend,
    wait: QuestionWait | undefined,
  ): Promise<ThalovantReply> {
    const prompt = text.trim();
    if (!prompt) throw new Error("ask() requires a non-empty text prompt.");
    const timeoutMs = requestTimeout(options.timeoutMs);
    let deadline = performance.now() + timeoutMs;
    question.sendBy = deadline;
    let canWait = options.waitForRecovery ?? (options.timeoutMs === undefined);
    let admitted = false;
    let budgetMs = timeoutMs;
    let queued = false;
    let monitor: ReturnType<typeof setInterval> | undefined;
    const replySettleMs = replyWindow(options.replySettleMs ?? this.replySettleMs);
    const emptyReplyWaitMs = replyWindow(options.emptyReplyWaitMs ?? this.emptyReplyWaitMs);
    if (options.signal?.aborted) throw operationAbortedError();
    const timeoutError = () => new ThalovantTimeoutError(`Hub did not finish handling the utterance within ${Math.ceil(budgetMs)}ms.`);
    const lang = options.lang ?? "en-us";
    const requestId = options.requestId ?? newRequestId();
    const sessionId = options.sessionId ?? newSessionId();
    const context = contextWithCorrelation(
      this.continueConversation(this.contextWithIdentityMetadata(requestContext(options.context, options) ?? {}), sessionId),
      { sessionId, siteId: this.identity.siteId, lang, requestId },
    );
    // A link that was up and dropped is waited for, briefly: see question.ts.
    let proof = 0;
    const closes = this.closes;
    const stopped = (): boolean => this.closes !== closes || options.signal?.aborted === true;
    /** Come back with a link to send on, or throw why there is none. `cause` is what failed already. */
    const reachLink = async (cause?: unknown): Promise<void> => {
      let failure = cause;
      for (;;) {
        if (failure !== undefined) {
          if (stopped() || !this.linkProof || !worthWaitingFor(failure)) throw failure;
          if (!wait) {
            wait = new QuestionWait(deadline);
            proof = this.linkProof;
          }
          if (!(await wait.pause(stopped))) {
            // Unless a connection has come up since the window opened.
            if (wait.whole && this.linkProof === proof) this.linkProof = 0;
            throw failure;
          }
          if (options.signal?.aborted) throw operationAbortedError();
          if (stopped()) throw failure;
        }
        try {
          await this.connect(Math.max(1, wait ? wait.remaining() : deadline - performance.now()), options.signal);
          return;
        } catch (error) {
          failure = error;
        }
      }
    };
    try {
      await reachLink();
    } catch (error) {
      if (error instanceof ThalovantConnectionError && error.cause instanceof ThalovantTimeoutError) throw timeoutError();
      throw error;
    }
    if (options.signal?.aborted) throw operationAbortedError();
    if (performance.now() >= deadline) throw timeoutError();
    const fragments: string[] = [];
    const events: ThalovantEvent[] = [];
    const mediaBudget = new ReplyMediaBudget();
    let failureEvent: ThalovantEvent | undefined;
    let softFailureEvent: ThalovantEvent | undefined;
    let terminal = false;
    let handled = false;
    // Whether the hub has said what the conversation now is, and what it said.
    let sawHandled = false;
    let handledContext: EventContext | undefined;
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    let lateTimer: ReturnType<typeof setTimeout> | undefined;
    let phase: "empty" | "settle" | undefined;
    let finish!: () => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<void>((accept, fail) => { finish = accept; reject = fail; });
    const complete = (): void => { if (!terminal) { terminal = true; finish(); } };
    const fail = (error: unknown): void => { if (!terminal) { terminal = true; reject(error); } };
    const onAbort = (): void => {
      // Here, and not only once ask() has rejected: the question's turn can come in between.
      question.withdraw();
      fail(operationAbortedError());
    };
    let timer = setTimeout(complete, Math.max(1, deadline - performance.now()));
    const startWindow = (kind: "empty" | "settle", duration: number): void => {
      if (phase === kind) return;
      phase = kind;
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(complete, Math.min(duration, Math.max(0, deadline - performance.now())));
    };
    const listenerContext = requestOnlyCorrelationContext(context, requestId);
    const listener = (raw: Event): void => {
      const detail = (raw as CustomEvent).detail;
      const event = eventFromBusPayload(detail, detail);
      if (event.name === EVENT_POLICY_DENIED) {
        // The one reply the hub cannot correlate. A denial carries no request
        // id, only the type it refused, and dropping it here turned a refusal
        // the hub made at once into a full timeout: "your hub did not answer
        // in time", about a question it had refused and explained.
        const deniedType = event.data.denied_type;
        if (!refusalBelongsToAsk({
          requestId: event.requestId,
          ownRequestId: requestId,
          deniedType: typeof deniedType === "string" ? deniedType : undefined,
          ...this.utterancesInFlight(),
        })) return;
      } else if (!eventMatchesRequiredCorrelation(event, listenerContext)) return;
      // Ahead of every gate below. The end of the turn is the one place a hub
      // states what the conversation now is, and whether this reply is still
      // collecting, already settled or already failed says nothing about what
      // the next one will need. A short settle window -- zero most of all --
      // completes the reply before this frame arrives.
      if (event.name === EVENT_UTTERANCE_HANDLED) {
        sawHandled = true;
        // Both ids in one call: a satellite reuses its own, an ordinary caller
        // is handed the reply's. Filed separately they aged and were evicted
        // separately, so with the cache full the second could evict the first.
        const carryKeys = [sessionId];
        if (event.sessionId && event.sessionId !== sessionId) carryKeys.push(event.sessionId);
        this.rememberConversation(carryKeys, event.context);
        handledContext = event.context;
      }
      if (terminal) return;
      if (performance.now() >= deadline) { complete(); return; }
      if (event.name === "thalovant.runtime.waiting") {
        // One listener queue lifetime. Progress is neither speech nor a
        // reason to reset a reply window or repeat the original command.
        if (canWait && admitted && events.length === 0 && event.requestId === requestId
            && event.context?.thalovant_interim === true) {
          canWait = false;
          queued = true;
          const grace = Math.min(45_000, 2_147_483_647 - budgetMs);
          deadline += grace;
          budgetMs += grace;
          // A queued turn is tied to this authenticated socket. Release the
          // session for the next turn if that socket goes away.
          monitor = setInterval(() => {
            if (terminal || events.length) return;
            if (stopped() || this.closedWhileConnecting()) {
              fail(new ThalovantConnectionError("Hub disconnected while the question was queued."));
            }
          }, 250);
          clearTimeout(timer);
          timer = setTimeout(complete, Math.max(1, deadline - performance.now()));
        }
        return;
      }
      if (!mediaBudget.accept(event)) return;
      switch (event.name) {
        case EVENT_AUDIO_QUEUE:
          events.push(event);
          break;
        case EVENT_SPEAK:
        case EVENT_OVOS_UTTERANCE_SPEAK: {
          const normalized = event.text.trim().replace(/\s+/g, " ");
          if (normalized && fragments.at(-1) !== normalized) fragments.push(normalized);
          events.push(event);
          if (fragments.length) startWindow("settle", replySettleMs);
          break;
        }
        case EVENT_INTENT_FAILURE:
        case EVENT_INTENT_UNMATCHED:
          softFailureEvent = event;
          events.push(event);
          if (!fragments.length) startWindow("empty", emptyReplyWaitMs);
          break;
        case EVENT_UTTERANCE_HANDLED:
          // The end of the turn is the one place a hub states what the
          // conversation now is, and it keeps none of it for a named session.
          handled = true;
          events.push(event);
          if (!fragments.length) startWindow("empty", emptyReplyWaitMs);
          break;
        case EVENT_POLICY_DENIED:
        case EVENT_QUERY_TIMEOUT:
          failureEvent = event;
          events.push(event);
          complete();
          break;
      }
    };
    this.transport.addEventListener("bus", listener);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Retain/observe the transport's write even when collection expires.
      // Cancellation cannot retract an already published application request.
      void Promise.resolve().then(async () => {
        for (;;) {
          if (options.signal?.aborted) onAbort();
          if (performance.now() >= deadline) complete();
          if (terminal) return;
          if (wait) {
            if (wait.remaining() <= 0) throw new ThalovantConnectionError(NOT_BACK_IN_TIME);
            question.sendBy = wait.sendBy;
            // Still behind another frame when the window ends: it is not sent.
            clearTimeout(lateTimer);
            lateTimer = setTimeout(() => {
              if (question.withdraw()) fail(new ThalovantConnectionError(NOT_BACK_IN_TIME));
            }, wait.remaining());
          }
          try {
            admitted = true;
            question.handOver();
            const sending: QuestionSendOptions = { question };
            return await this.transport.emitBus(EVENT_RECOGNIZER_LOOP_UTTERANCE, utterancePayload(prompt, lang), context, sending);
          } catch (error) {
            // A matching queue acknowledgement outranks a late local write error.
            if (queued) return;
            // Only a link that was gone before the first byte: anything else
            // may have reached the hub, and is never sent again.
            if (!(error instanceof NotSentError)) {
              // Its own timeout ended first, and says so itself.
              if (error instanceof QuestionLateError && !wait) { complete(); return; }
              throw error;
            }
            question.queue();
            clearTimeout(lateTimer);
            admitted = false;
            this.connected = false;
            await reachLink(error);
          }
        }
      }).catch(fail);
      await done;
      const effectiveFailure = failureEvent ?? (fragments.length === 0 ? softFailureEvent : undefined);
      if (effectiveFailure && fragments.length === 0) {
        // Typed: a refusal, a question the hub has nothing for, and a fault
        // need three different sentences.
        throw failureError(effectiveFailure);
      }
      if (fragments.length === 0) {
        // `handled` is set only by the hub's own end of turn, accepted inside
        // the deadline. The deadline ends the collection too, and that is a
        // hub that never said it finished.
        if (handled) throw new ThalovantNoReplyError(`Hub handled the utterance but did not emit a speak reply within ${Math.ceil(budgetMs)}ms.`);
        throw timeoutError();
      }
      const replyText = fragments.join(" ");
      const claimMetadata = () => replyClaimMetadata({ events, handled: !effectiveFailure, ok: !effectiveFailure, failureEvent: effectiveFailure });
      return {
        get pipelineIds(): string[] { return claimMetadata().pipelineIds; },
        get skillIds(): string[] { return claimMetadata().skillIds; },
        get claimed(): boolean { return claimMetadata().claimed; },
        text: replyText,
        displayText: stripSsml(replyText),
        utterances: fragments,
        lang: events.map(event => event.lang).find(Boolean),
        mediaEvents: events.filter(event => MEDIA_EVENTS.has(event.name)),
        hasAudio: events.some(event => event.isAudio),
        droppedMedia: mediaBudget.dropped,
        handled: !effectiveFailure,
        ok: !effectiveFailure,
        sessionId: events.map(event => event.sessionId).find(id => id !== undefined && id.trim().length > 0) ?? context.session?.session_id,
        requestId,
        events,
        failureEvent: effectiveFailure,
        displayItems(queryOptions: { maxTextChars?: number } = {}): ThalovantDisplayItem[] {
          const items = events.flatMap(event => event.displayItems(queryOptions));
          return items.length ? items : [{ kind: "text", text: stripSsml(replyText) }];
        },
      };
    } finally {
      terminal = true;
      clearTimeout(timer);
      clearInterval(monitor);
      clearTimeout(phaseTimer);
      clearTimeout(lateTimer);
      options.signal?.removeEventListener("abort", onAbort);
      // Removed unconditionally: this SDK guarantees no listener outlives an
      // ask, and its suite checks that immediately on return. Holding one for
      // a moment to catch a late `ovos.utterance.handled` would break that
      // guarantee, so the remaining half of this -- a reply that settles
      // before the hub says what the conversation now is -- needs a decision
      // about latency, not a longer listener.
      this.transport.removeEventListener("bus", listener);
    }
  }

  /** Query with one connection/send/collection budget and optional cancellation. */
  async query(
    text: string,
    options: {
      timeoutMs?: number;
      lang?: string;
      context?: EventContext;
      sessionId?: string;
      requestId?: string;
      queryId?: string;
      /** Retained for compatibility; terminal Query replies return immediately. */
      replySettleMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ThalovantReply> {
    if (options.signal?.aborted) throw operationAbortedError();
    const requestId = options.requestId ?? newRequestId();
    const queryId = options.queryId ?? requestId;
    return this.withReplyReservation("query", queryId, () => this.queryReserved(text, { ...options, requestId, queryId }));
  }

  private async queryReserved(text: string, options: NonNullable<Parameters<ThalovantClient["query"]>[1]>): Promise<ThalovantReply> {
    const prompt = text.trim();
    if (!prompt) throw new Error("query() requires a non-empty text prompt.");
    const timeoutMs = requestTimeout(options.timeoutMs);
    const timeoutError = () => new ThalovantTimeoutError(`Hub did not finish the query within ${timeoutMs}ms.`);
    const deadline = performance.now() + timeoutMs;
    if (options.signal?.aborted) throw operationAbortedError();
    const lang = options.lang ?? "en-us";
    const requestId = options.requestId ?? newRequestId();
    const queryId = options.queryId ?? requestId;
    const sessionId = options.sessionId ?? newSessionId();
    const context = contextWithCorrelation(this.contextWithIdentityMetadata(options.context ?? {}), {
      sessionId,
      siteId: this.identity.siteId,
      lang,
      requestId,
    });
    const fragments: string[] = [];
    const events: ThalovantEvent[] = [];
    const mediaBudget = new ReplyMediaBudget();
    let failureEvent: ThalovantEvent | undefined;
    let softFailureEvent: ThalovantEvent | undefined;
    try {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw timeoutError();
      await this.connect(remaining, options.signal);
    } catch (error) {
      if (error instanceof ThalovantConnectionError && error.cause instanceof ThalovantTimeoutError) throw timeoutError();
      throw error;
    }
    if (options.signal?.aborted) throw operationAbortedError();
    if (performance.now() >= deadline) throw timeoutError();
    if (!this.transport.sendHiveMessage) {
      throw new ThalovantRuntimeError("This transport does not support HiveMind query frames.");
    }
    const sendHiveMessage = this.transport.sendHiveMessage.bind(this.transport);

    let finishQuery!: () => void;
    let failQuery!: (error: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      finishQuery = resolve;
      failQuery = reject;
    });
    let terminal = false;
    const complete = (): void => { if (!terminal) { terminal = true; finishQuery(); } };
    const fail = (error: unknown): void => { if (!terminal) { terminal = true; failQuery(error); } };
    const onAbort = (): void => fail(operationAbortedError());
    const timer = setTimeout(() => fail(timeoutError()), Math.max(1, deadline - performance.now()));
    const listener = (raw: Event): void => {
      if (terminal) return;
      if (performance.now() >= deadline) {
        fail(timeoutError());
        return;
      }
      const message = (raw as CustomEvent<HiveMessage>).detail;
      if (String(message.metadata?.query_id ?? message.metadata?.queryId ?? "") !== queryId) return;
      const payload = busPayloadFromHivePayload(message.payload);
      if (!payload) return;
      const event = eventFromBusPayload(payload, payload);
      if (!mediaBudget.accept(event)) return;
      if (event.name === "hive.query.complete") {
        events.push(event);
        complete();
        return;
      }
      events.push(event);
      if (event.name === EVENT_SPEAK || event.name === EVENT_OVOS_UTTERANCE_SPEAK) {
        const normalized = event.text.trim().replace(/\s+/g, " ");
        if (normalized && fragments.at(-1) !== normalized) {
          fragments.push(normalized);
        }
        if (normalized) softFailureEvent = undefined;
        return;
      }
      if (event.name === EVENT_INTENT_FAILURE || event.name === EVENT_INTENT_UNMATCHED) {
        if (fragments.length === 0) softFailureEvent = event;
        return;
      }
      if (event.isFailure) {
        failureEvent = event;
        complete();
      }
    };
    this.transport.addEventListener("query", listener);
    this.transport.addEventListener("cascade", listener);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const inner: HiveMessage = {
        msg_type: "bus",
        payload: {
          type: EVENT_RECOGNIZER_LOOP_UTTERANCE,
          data: utterancePayload(prompt, lang),
          context,
        },
        metadata: {},
        route: [],
        node: null,
        target_site_id: null,
        target_pubkey: null,
        source_peer: null,
      };
      // Keep an admitted write observed after caller cancellation or expiry.
      // A terminal reply/cancellation wins over a later synchronous throw or
      // rejected write; cancellation cannot retract or replay publication.
      void Promise.resolve().then(() => {
        if (options.signal?.aborted) onAbort();
        if (performance.now() >= deadline) fail(timeoutError());
        if (terminal) return;
        return sendHiveMessage({
          msg_type: "query",
          payload: inner as unknown as Record<string, unknown>,
          metadata: { query_id: queryId },
          route: [],
          node: null,
          target_site_id: null,
          target_pubkey: null,
          source_peer: null,
        });
      }).catch(fail);
      await done;
      clearTimeout(timer);
      failureEvent ??= softFailureEvent;
      if (failureEvent && fragments.length === 0) {
        throw new ThalovantRuntimeError(failureEvent.text || `Hub reported ${failureEvent.name}.`);
      }
      if (fragments.length === 0) {
        // Only `hive.query.complete` leads here: the other end of the
        // collection is a failure event, thrown above, and the deadline rejects
        // `done` with the plain timeout.
        throw new ThalovantNoReplyError(`Hub finished the query but did not emit a speak reply.`);
      }
      const replyText = fragments.join(" ");
      const claimMetadata = () => replyClaimMetadata({ events, handled: !failureEvent, ok: !failureEvent, failureEvent });
      return {
        get pipelineIds(): string[] { return claimMetadata().pipelineIds; },
        get skillIds(): string[] { return claimMetadata().skillIds; },
        get claimed(): boolean { return claimMetadata().claimed; },
        text: replyText,
        displayText: stripSsml(replyText),
        utterances: fragments,
        lang: events.map(event => event.lang).find(Boolean),
        mediaEvents: events.filter(event => MEDIA_EVENTS.has(event.name)),
        hasAudio: events.some(event => event.isAudio),
        droppedMedia: mediaBudget.dropped,
        handled: !failureEvent,
        ok: !failureEvent,
        sessionId: events.map(event => event.sessionId).find(id => id !== undefined && id.trim().length > 0) ?? context.session?.session_id,
        requestId,
        events,
        failureEvent,
        displayItems(queryOptions: { maxTextChars?: number } = {}): ThalovantDisplayItem[] {
          const items = events.flatMap(event => event.displayItems(queryOptions));
          return items.length ? items : [{ kind: "text", text: stripSsml(replyText) }];
        },
      };
    } finally {
      terminal = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      this.transport.removeEventListener("query", listener);
      this.transport.removeEventListener("cascade", listener);
    }
  }

  /**
   * How many utterances this client may still have refused, for a denial with
   * no request id: asks and queries while they wait, and a fire-and-forget
   * utterance for `UNTRACKED_UTTERANCE_GRACE_MS` after it was sent -- its
   * refusal could land while an ask is waiting.
   */
  /**
   * Notes a fire-and-forget utterance, pruning as it goes: a client that only
   * ever sends and never asks would otherwise keep one entry per send for as
   * long as it lives.
   */
  private recordUntrackedSend(): void {
    this.untrackedSends.push(performance.now());
    this.pruneUntrackedSends();
  }

  /** Drops what is past the grace window, and any excess beyond the cap. */
  private pruneUntrackedSends(): void {
    const now = performance.now();
    while (this.untrackedSends.length && now - this.untrackedSends[0]! > UNTRACKED_UTTERANCE_GRACE_MS) {
      this.untrackedSends.shift();
    }
    while (this.untrackedSends.length > 1024) this.untrackedSends.shift();
  }

  private utterancesInFlight(): { asksInFlight: number; queriesInFlight: number; sendsInFlight: number } {
    let asksInFlight = 0;
    let queriesInFlight = 0;
    for (const key of this.activeReplyIds) {
      const [namespace] = JSON.parse(key) as [string, string];
      if (namespace === "ask") asksInFlight += 1;
      else if (namespace === "query") queriesInFlight += 1;
    }
    this.pruneUntrackedSends();
    return { asksInFlight, queriesInFlight, sendsInFlight: this.untrackedSends.length };
  }

  /** Reserve only the collector's wire namespace; release after listener retirement. */
  private async withReplyReservation<T>(namespace: "ask" | "query", identifier: string, work: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([namespace, identifier]);
    if (this.activeReplyIds.has(key)) throw new ThalovantRuntimeError("A reply collector with this correlation ID is already active.");
    this.activeReplyIds.add(key);
    try {
      return await work();
    } finally {
      this.activeReplyIds.delete(key);
    }
  }

  /**
   * Everything the hub can be asked, per language, grouped by skill.
   *
   * Read from the runtime's intent manifest over this session, so no
   * control-plane credential is involved. Each intent carries the sentences a
   * person says to reach it, as the skill wrote them, `{slot}` placeholders
   * included. `languages` defaults to `en-us`.
   *
   * `ovos.intent.describe` is needed only when the sentences are wanted, which
   * is the default; `{ describe: false }` skips descriptions. The optional
   * fallback-skill probe (`ovos.skills.list`) adds at most 1500ms and
   * preserves unknown versus empty; it serves no priority.
   *
   * With `nearest` on (the default), a language with no sentences is listed
   * under its usual form and, failing that, under the closest language the hub
   * loaded (asked once with no `lang`). `listedIn` names the tag each language
   * was listed under, so a caller can say which language the sentences are in.
   *
   * Rejects with `ThalovantPolicyDeniedError` when the hub refuses a query.
   * The engines' manifests are the fallback when the hub refuses or ignores
   * `ovos.intent.list` and `fallback` is on (the default), and yield intent
   * names with `source` set to `engine-manifests`; a refused
   * `ovos.intent.describe` rejects either way. A hub that answers the listing
   * with `ok: false` rejects with `ThalovantRuntimeError`: it failed the
   * query, which is not the same as having no intents.
   */
  async intents(
    languages?: Iterable<string>,
    options: { timeoutMs?: number; describe?: boolean; fallback?: boolean; nearest?: boolean } = {},
  ): Promise<HubIntentInventory> {
    const chosen = typeof languages === "string" ? (languages.trim() ? [languages] : []) : languages ? [...languages] : [];
    return intentQueries.intentInventory(this, chosen.length > 0 ? chosen : ["en-us"], options);
  }

  /**
   * The hub's intent manifest for one language, one row per registration.
   *
   * Rejects with `ThalovantRuntimeError` when the hub answers `ok: false`.
   */
  async listIntents(
    lang?: string,
    options: { timeoutMs?: number; includeDefinitions?: boolean } = {},
  ): Promise<IntentRegistration[]> {
    return intentQueries.listIntents(this, lang ?? "en-us", options);
  }

  /** The registrations behind one intent in one language, sentences included. */
  async describeIntent(
    skillId: string,
    intentName: string,
    lang?: string,
    options: { timeoutMs?: number } = {},
  ): Promise<IntentDefinition[]> {
    return intentQueries.describeIntent(this, skillId, intentName, lang ?? "en-us", options);
  }

  private contextWithIdentityMetadata(context: EventContext): EventContext {
    if (Object.keys(this.identity.metadata).length === 0) {
      return context;
    }
    const existing = isRecord(context.metadata) ? context.metadata : {};
    return {
      ...context,
      metadata: {
        ...this.identity.metadata,
        ...existing,
      },
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function operationAbortedError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function requestTimeout(timeoutMs = 12000): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new ThalovantTimeoutError("Request timeout must be a positive, finite timer duration.");
  }
  return timeoutMs;
}

function replyWindow(duration: number): number {
  if (!Number.isFinite(duration) || duration < 0) throw new RangeError("Reply collection windows must be finite and nonnegative.");
  return duration;
}

function connectionTimeoutError(timeoutMs: number): ThalovantConnectionError {
  // Keep the public connection error type, with a stable cause for query
  // deadlines. JS timers can fire before a monotonic-clock comparison rounds up.
  return new ThalovantConnectionError(`Hub connection did not complete within ${timeoutMs}ms.`, {
    cause: new ThalovantTimeoutError("Hub connection deadline expired."),
  });
}

function normalizeConnectTimeout(timeoutMs?: number): number {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requestOnlyCorrelationContext(context: EventContext, requestId: string): EventContext {
  const { session: _session, session_id: _sessionId, ...rest } = context as EventContext & { session_id?: unknown };
  return contextWithCorrelation(rest, { requestId });
}

function eventMatchesRequiredCorrelation(event: ThalovantEvent, expected: EventContext): boolean {
  const expectedSession = correlationSessionId(expected);
  const expectedRequest = correlationRequestId(expected);
  if (expectedRequest && event.requestId) {
    return expectedRequest === event.requestId;
  }
  if (expectedSession && event.sessionId && expectedSession !== event.sessionId) {
    return false;
  }
  if (!expectedSession && !expectedRequest) {
    return true;
  }
  return Boolean((expectedSession && event.sessionId) || (expectedRequest && event.requestId));
}

function busPayloadFromHivePayload(payload: unknown): BusPayload | undefined {
  if (!isRecord(payload)) return undefined;
  if (typeof payload.type === "string") {
    return {
      type: payload.type,
      data: isRecord(payload.data) ? payload.data : {},
      context: isRecord(payload.context) ? payload.context as EventContext : {},
    };
  }
  if ("payload" in payload) {
    return busPayloadFromHivePayload(payload.payload);
  }
  return undefined;
}

function correlationSessionId(context?: EventContext): string | undefined {
  const value = context?.session?.session_id ?? context?.session_id;
  return value === undefined || value === null ? undefined : String(value);
}

function correlationRequestId(context?: EventContext): string | undefined {
  return requestIdFromMapping(context) ?? requestIdFromMapping(context?.session as Record<string, unknown> | undefined);
}

function requestIdFromMapping(mapping?: Record<string, unknown>): string | undefined {
  const value = mapping?.request_id ?? mapping?.thalovant_request_id ?? mapping?.correlation_id;
  return value === undefined || value === null ? undefined : String(value);
}

function defaultRuntimeProtocol(identity: ThalovantIdentity): HubProtocol {
  for (const protocol of DEFAULT_PROTOCOL_PREFERENCE) {
    if (protocol === "wss") {
      if (identity.supportsProtocol("wss") && identity.endpointFor("wss")) return "wss";
      continue;
    }
    if (protocol === "https") {
      if (identity.supportsProtocol("https") || identity.endpointFor("https")) return "https";
      continue;
    }
    if (protocol === "mqtt" && identity.supportsProtocol("mqtt") && identity.mqtt) {
      return "mqtt";
    }
  }
  throw new ThalovantUnsupportedProtocolError("The identity does not include a usable WSS, HTTPS, or MQTT endpoint.");
}

function transportForProtocol(
  identity: ThalovantIdentity,
  protocol: HubProtocol,
  options: { noiseStateDir?: string; allowCleartext?: boolean } = {},
): HiveMindRuntimeTransport {
  if (protocol === "https") {
    return new HiveMindHttpTransport(identity, { noiseStateDir: options.noiseStateDir });
  }
  if (protocol === "wss") {
    if (!identity.endpointFor("wss")) {
      throw new ThalovantUnsupportedProtocolError("WSS is enabled, but the identity does not include a WSS endpoint.");
    }
    return new HiveMindWSSTransport(identity, {
      noiseStateDir: options.noiseStateDir,
      allowCleartext: options.allowCleartext,
    });
  }
  if (protocol === "mqtt") {
    if (!identity.mqtt) {
      throw new ThalovantUnsupportedProtocolError("MQTT is enabled, but the identity does not include MQTT broker credentials.");
    }
    return new HiveMindMqttTransport(identity, { noiseStateDir: options.noiseStateDir });
  }
  throw new ThalovantUnsupportedProtocolError(`Unsupported protocol: ${protocol}`);
}

export class ThalovantConversation {
  readonly sessionId: string;
  readonly lang: string;
  readonly context: EventContext;

  constructor(private readonly client: ThalovantClient, options: { sessionId?: string; lang?: string; context?: EventContext } = {}) {
    this.sessionId = options.sessionId ?? newSessionId();
    this.lang = options.lang ?? "en-us";
    this.context = options.context ?? {};
  }

  ask(text: string, options: RequestContextOptions & { timeoutMs?: number; waitForRecovery?: boolean; lang?: string; context?: EventContext; requestId?: string; signal?: AbortSignal; replySettleMs?: number; emptyReplyWaitMs?: number } = {}): Promise<ThalovantReply> {
    return this.client.ask(text, {
      ...options,
      lang: options.lang ?? this.lang,
      context: mergeContext(this.context, options.context),
      sessionId: this.sessionId,
    });
  }

  query(text: string, options: { timeoutMs?: number; lang?: string; context?: EventContext; requestId?: string; queryId?: string; signal?: AbortSignal } = {}): Promise<ThalovantReply> {
    return this.client.query(text, {
      ...options,
      lang: options.lang ?? this.lang,
      context: mergeContext(this.context, options.context),
      sessionId: this.sessionId,
    });
  }

  sendUtterance(text: string, options: { lang?: string; context?: EventContext; requestId?: string } = {}): Promise<void> {
    return this.client.sendUtterance(text, {
      ...options,
      lang: options.lang ?? this.lang,
      context: mergeContext(this.context, options.context),
      sessionId: this.sessionId,
    });
  }

  sendAction(payload: string, options: { title?: string; lang?: string; context?: EventContext; requestId?: string } = {}): Promise<void> {
    return this.client.sendAction(payload, {
      ...options,
      lang: options.lang ?? this.lang,
      context: mergeContext(this.context, options.context),
      sessionId: this.sessionId,
    });
  }

  sendCode(value: string, options: { kind?: string; label?: string; lang?: string; context?: EventContext; requestId?: string } = {}): Promise<void> {
    return this.client.sendCode(value, {
      ...options,
      lang: options.lang ?? this.lang,
      context: mergeContext(this.context, options.context),
      sessionId: this.sessionId,
    });
  }
}
