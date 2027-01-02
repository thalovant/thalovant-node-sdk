import { NOT_BACK_IN_TIME, QuestionWait, handWindow, isUnsent, markGivenUp, worthWaitingFor } from "./question.js";
import {
  ThalovantClient,
  ThalovantSubscription,
  type EventHandler,
} from "./client.js";
import {
  ThalovantCleartextRefusedError,
  ThalovantClientKeyRejectedError,
  ThalovantConnectionError,
  ThalovantHubKeyChangedError,
  ThalovantTimeoutError,
  ThalovantHubRefusedError,
  ThalovantNoReplyError,
  ThalovantRuntimeError,
} from "./errors.js";
import {
  replyContextFor,
  type BusPayload,
  type EventContext,
  type ThalovantEvent,
} from "./events.js";
import type { ThalovantIdentity } from "./identity.js";
import { refusalAfterHandshake, type SendOptions } from "./transport.js";
import { HubSessionPolicy, LinkSupervisor } from "./link-keeping.js";
import { Moves } from "./moves.js";

// Defined beside the rules it parameterises, and exported here as it always was.
export { HubSessionPolicy };

export type HubSessionClient = Pick<
  ThalovantClient,
  "ask" | "emit" | "on" | "connectionInfo" | "close"
>;
/** A session client that may also answer a message along its route. */
type ReplyingClient = HubSessionClient & Partial<Pick<ThalovantClient, "reply">>;

/** Options for the {@link HubSession} constructor. */
export interface HubSessionOptions {
  policy?: HubSessionPolicy;
  clock?: () => number;
  /** Start connecting at construction. Default true. */
  warm?: boolean;
  /**
   * How long, in seconds, a link {@link HubSession.run} opens must stay up
   * before it counts. A hub that does not know the client's static key says so
   * only by closing right after the handshake, so a close inside this window is
   * a refusal rather than a drop. Default 0.75; 0 turns it off.
   */
  settleSeconds?: number;
}

/** A close inside the settle window is looked for this often, in milliseconds. */
const SETTLE_CHECK_MS = 50;
/** A held link is looked at this often between two probes, in milliseconds, to notice a drop. */
const WATCH_MS = 1_000;
/**
 * How long, in milliseconds, a new dial waits for the close of a link the
 * computer moved away from. On a dead network nobody answers that close; on a
 * working one it goes out ahead of the new handshake all the same.
 */
const LEAVE_MS = 250;
/** The longest single timer a runtime accepts, in milliseconds. */
const MAX_TIMER_MS = 2_147_483_647;

/** Whether the client's last close was the hub turning its credentials away. */
/** The refusal a closed link's hub gave right after its handshake, or undefined. */
function refusalNow(client: Pick<HubSessionClient, "connectionInfo">): ThalovantHubRefusedError | undefined {
  try {
    const info = client.connectionInfo();
    return info.refused === true ? refusalAfterHandshake(info) : undefined;
  } catch {
    return undefined;
  }
}

function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
export function alive(
  client?: Pick<HubSessionClient, "connectionInfo">,
): boolean {
  if (!client) return false;
  try {
    return !["closed", "error"].includes(client.connectionInfo().phase);
  } catch {
    return true;
  }
}
/**
 * One owned connection. Failed calls are never replayed; Ask may trigger actions.
 *
 * Subscriptions made with {@link on} are wired onto every client the session
 * builds, so a rebuild keeps them. {@link probe} and {@link warm} let a host
 * own the schedule; {@link run} keeps the link itself, by the policy's
 * numbers, until {@link close}.
 */
export class HubSession {
  private client?: HubSessionClient;
  private retired?: HubSessionClient;
  private queue: Promise<void> = Promise.resolve();
  private warming?: Promise<void>;
  private active = false;
  private closed = false;
  // Whether this session has had a link since a question last waited for one
  // in vain: only then does a question wait for the link (question.ts).
  private linkProven = false;
  /** An attempt to connect that is under way; it can outlast the question that started it. */
  private dialing: Promise<HubSessionClient> | undefined;
  /** A question waited a whole window for `dialing` in vain: the next one does not. */
  private dialSpent = false;
  /** The close of `retired` that is under way. */
  private cleaning: Promise<void> | undefined;
  /** Clients of a network the computer has left, whose close is not over: `close()` sees to them. */
  private readonly leftBehind = new Set<HubSessionClient>();
  private subscriptions = new Map<
    symbol,
    { name: string; handler: EventHandler; bound?: ThalovantSubscription }
  >();
  private nextRetry = 0;
  /** The last dial was of an address the SDK refuses: `run()` does not wait for the ladder to say so. */
  private addressRefused = false;
  private wait: number;
  private up = false;
  private readonly stateCallbacks = new Set<(up: boolean) => void>();
  private readonly wakers = new Set<() => void>();
  readonly policy: HubSessionPolicy;
  /** Seconds a link `run()` opens must stay up before it counts; see {@link HubSessionOptions}. */
  readonly settleSeconds: number;
  private readonly clock: () => number;
  constructor(
    private readonly connect: () => Promise<HubSessionClient>,
    options: HubSessionOptions = {},
  ) {
    this.policy = options.policy ?? new HubSessionPolicy();
    this.clock = options.clock ?? (() => performance.now() / 1000);
    this.settleSeconds = options.settleSeconds ?? 0.75;
    if (!Number.isFinite(this.settleSeconds) || this.settleSeconds < 0)
      throw new RangeError("settleSeconds must be finite and not negative");
    this.wait = this.policy.retrySeconds;
    if (options.warm !== false) void this.warm();
  }

  /**
   * A session whose clients connect with `identity`.
   *
   * `client` is passed to each `ThalovantClient` it builds (a protocol, a Noise
   * state directory, a transport); `connectTimeoutMs` bounds each connect. A
   * client whose connect fails is closed before the error is thrown.
   */
  static forIdentity(
    identity: ThalovantIdentity,
    options: HubSessionOptions & {
      client?: ConstructorParameters<typeof ThalovantClient>[1];
      connectTimeoutMs?: number;
    } = {},
  ): HubSession {
    const { client: clientOptions, connectTimeoutMs, ...sessionOptions } = options;
    return new HubSession(async () => {
      const client = new ThalovantClient(identity, clientOptions);
      try {
        await client.connect(connectTimeoutMs);
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      return client;
    }, sessionOptions);
  }

  get held(): boolean {
    return this.client !== undefined;
  }
  /** Whether a client is held and its link is up. */
  get connected(): boolean {
    return this.client !== undefined && alive(this.client);
  }
  get retryAt(): number {
    return this.nextRetry;
  }
  get retryWait(): number {
    return this.wait;
  }
  probeDelay(): number {
    return this.held ? this.policy.probeSeconds : this.policy.probeDownSeconds;
  }
  /**
   * Call `callback` with `true` when the link comes up and `false` when it goes
   * down. Returns a function that unsubscribes.
   */
  onStateChange(callback: (up: boolean) => void): () => void {
    this.stateCallbacks.add(callback);
    return () => {
      this.stateCallbacks.delete(callback);
    };
  }
  private setState(up: boolean): void {
    if (up === this.up) return;
    this.up = up;
    for (const callback of [...this.stateCallbacks]) {
      try {
        callback(up);
      } catch {
        // A listener's failure is its own; the link does not change for it.
      }
    }
  }
  on(name: string, handler: EventHandler): ThalovantSubscription {
    if (this.closed)
      throw new ThalovantConnectionError("Hub session is closed");
    const entry = { name, handler, bound: this.client?.on(name, handler) };
    const id = Symbol();
    this.subscriptions.set(id, entry);
    return new ThalovantSubscription(() => {
      entry.bound?.close();
      this.subscriptions.delete(id);
    });
  }
  /**
   * `work`, waited for until `deadline` (`performance.now()` ms), until
   * `signal` aborts or, with `untilClosed`, until the session is closed. The
   * work itself goes on.
   */
  private within<T>(
    work: Promise<T>,
    limit: { deadline?: number; signal?: AbortSignal; late?: () => Error; untilClosed?: boolean },
  ): Promise<T> {
    const { deadline, signal, late, untilClosed } = limit;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = (settle: () => void): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.wakers.delete(onClose);
        settle();
      };
      const onAbort = (): void => end(() => reject(abortError()));
      const onClose = (): void => end(() => reject(new ThalovantConnectionError("Hub session is closed")));
      const tick = (): void => {
        const left = deadline! - performance.now();
        if (left > 0) timer = setTimeout(tick, Math.min(left, MAX_TIMER_MS));
        else end(() => reject(late!()));
      };
      work.then(value => end(() => resolve(value)), error => end(() => reject(error)));
      if (signal?.aborted) return onAbort();
      if (untilClosed && this.closed) return onClose();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (untilClosed) this.wakers.add(onClose);
      if (deadline !== undefined && late) timer = setTimeout(tick, Math.min(Math.max(0, deadline - performance.now()), MAX_TIMER_MS));
    });
  }
  /** `operation` in its turn. With a `limit` it is never started once that has passed. */
  private exclusive<T>(operation: () => Promise<T>, limit?: { deadline?: number; signal?: AbortSignal; untilClosed?: boolean }): Promise<T> {
    let withdrawn = false;
    const turn = this.queue;
    const result = turn.then(async () => {
      if (withdrawn) return undefined as never;
      this.active = true;
      try {
        return await operation();
      } finally {
        this.active = false;
      }
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    if (!limit) return result;
    return this.within(turn, {
      ...limit,
      late: () => new ThalovantTimeoutError("Another call held the hub session for this question's whole timeout; the question was not sent."),
    }).then(() => result, (error: unknown) => {
      withdrawn = true;
      throw error;
    });
  }
  private cleanup(): Promise<void> {
    const retired = this.retired;
    if (!retired) return Promise.resolve();
    // Shared: a question does not wait for the close past its deadline, and
    // the next dial then finds it still under way.
    if (this.cleaning) return this.cleaning;
    const cleaning = Promise.resolve()
      .then(() => retired.close())
      .then(() => {
        this.leftBehind.delete(retired);
        if (this.retired === retired) this.retired = undefined;
      })
      .finally(() => { if (this.cleaning === cleaning) this.cleaning = undefined; });
    this.cleaning = cleaning;
    return cleaning;
  }
  private async drop(): Promise<void> {
    if (this.client) {
      this.retired = this.client;
      this.client = undefined;
      if (!this.closed) markGivenUp(this.retired);
      this.setState(false);
    }
    for (const entry of this.subscriptions.values()) {
      entry.bound?.close();
      entry.bound = undefined;
    }
    await this.cleanup();
  }
  private ensure(settle = false): Promise<HubSessionClient> {
    if (this.dialing) return this.dialing;
    this.dialSpent = false;
    const attempt = this.ensureOnce(settle).finally(() => {
      if (this.dialing === attempt) this.dialing = undefined;
    });
    this.dialing = attempt;
    return attempt;
  }
  /**
   * `ensure`, waited for no longer than the question has: the rest of `wait`,
   * or its own `deadline` while it has none. A handshake can take its whole
   * timeout to fail; one that outlasts the question runs on, and the client it
   * makes is held for the next call.
   */
  private ensureWithin(deadline: number, wait: QuestionWait | undefined, signal: AbortSignal | undefined): Promise<HubSessionClient> {
    return this.within(this.ensure(), {
      deadline: wait ? wait.sendBy : deadline,
      signal,
      untilClosed: true,
      late: () => {
        if (wait?.whole) {
          this.linkProven = false;
          this.dialSpent = true;
        }
        return new ThalovantTimeoutError(NOT_BACK_IN_TIME);
      },
    });
  }
  private async ensureOnce(settle: boolean): Promise<HubSessionClient> {
    if (this.closed)
      throw new ThalovantConnectionError("Hub session is closed");
    if (this.client && !alive(this.client)) await this.drop();
    else await this.cleanup();
    if (!this.client) {
      let fresh: HubSessionClient | undefined;
      try {
        fresh = await this.connect();
        markGivenUp(fresh, false);
        if (this.closed)
          throw new ThalovantConnectionError("Hub session is closed");
        for (const entry of this.subscriptions.values())
          entry.bound = fresh.on(entry.name, entry.handler);
        if (settle) await this.settle(fresh);
        if (this.closed)
          throw new ThalovantConnectionError("Hub session is closed");
        this.client = fresh;
        this.linkProven = true;
        this.addressRefused = false;
        this.nextRetry = 0;
        this.wait = this.policy.retrySeconds;
        this.setState(true);
      } catch (error) {
        this.addressRefused = error instanceof ThalovantCleartextRefusedError;
        this.nextRetry = this.clock() + this.wait;
        this.wait = this.policy.nextWait(this.wait);
        if (fresh) {
          this.retired = fresh;
          await this.drop();
        }
        throw error;
      }
    }
    return this.client;
  }
  /**
   * Hold a new link for `settleSeconds` before it counts: a close inside the
   * window is the hub's answer to the credentials, not a network drop.
   */
  private async settle(client: HubSessionClient): Promise<void> {
    const until = performance.now() + this.settleSeconds * 1000;
    while (alive(client) && !this.closed) {
      const left = until - performance.now();
      if (left <= 0) return;
      await delay(Math.min(SETTLE_CHECK_MS, left));
    }
    if (alive(client)) return;
    const refusal = refusalNow(client);
    if (refusal) throw refusal;
    throw new ThalovantConnectionError(
      "The hub closed the link right after the handshake.",
    );
  }
  /** Coalesces unattended attempts; callers inspect held/retryAt after completion. */
  warm(): Promise<void> {
    if (this.closed || this.clock() < this.nextRetry) return Promise.resolve();
    if (!this.warming)
      // Only the start of the dial takes a turn: a question behind it joins
      // the dial, and waits no longer than the question has.
      this.warming = this.exclusive(async () => ({ dial: this.within(this.ensure(), { untilClosed: true }) }))
        .then(async ({ dial }) => { await dial; })
        .catch(() => {})
        .finally(() => {
          this.warming = undefined;
        });
    return this.warming;
  }
  async probe(): Promise<void> {
    if (this.closed || this.active) return;
    await this.exclusive(async () => {
      if (this.client && !alive(this.client)) await this.drop();
    });
    if (!this.held) await this.warm();
  }
  private call<T>(fn: (client: HubSessionClient) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      if (this.client && !alive(this.client)) await this.drop();
      const client = await this.ensure();
      try {
        return await fn(client);
      } catch (error) {
        // A refusal, or a request handled with nothing to say: either one is
        // the hub answering, which proves a live, authenticated session.
        if (!(error instanceof ThalovantRuntimeError || error instanceof ThalovantNoReplyError)) await this.drop();
        throw error;
      }
    });
  }
  /**
   * `client.ask` on a live link. A question asked while a link that was up is
   * down waits for the link to come back, for up to six seconds and never past
   * `timeoutMs`, and is then sent. One that may have reached the hub is never
   * sent again.
   *
   * A `timeoutMs` you give covers the whole call: the wait for the session's
   * other calls and for the link, the sending and the answer. Without one, the
   * 12 seconds start when the session's earlier calls are done. A question that
   * runs out of time or is aborted before its first byte is never sent, and
   * the link stays up. That needs one of the SDK's transports: once a
   * `transport` of your own has the question, the SDK cannot take it back.
   */
  async ask(
    ...args: Parameters<HubSessionClient["ask"]>
  ): Promise<Awaited<ReturnType<HubSessionClient["ask"]>>> {
    const [text, options] = args;
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs;
    const valid = timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs);
    const limit = valid ? performance.now() + timeoutMs : undefined;
    return this.exclusive(async () => {
      const began = performance.now();
      const deadline = limit ?? began + 12_000;
      const { client, wait } = await this.linkForQuestion(deadline, signal);
      let asked = options;
      const left = deadline - performance.now();
      // A timeout that is no duration goes on as it is: the client refuses it.
      if (valid || (wait && timeoutMs === undefined)) {
        if (left <= 0) throw new ThalovantTimeoutError(NOT_BACK_IN_TIME);
        asked = { ...options, waitForRecovery: options?.waitForRecovery ?? (timeoutMs === undefined), timeoutMs: left };
        if (wait) handWindow(asked, wait);
      }
      try {
        return await client.ask(text, asked);
      } catch (error) {
        const answered = error instanceof ThalovantRuntimeError || error instanceof ThalovantNoReplyError;
        // Nothing of it was written: the link is sound, and others may use it.
        const withdrawn = isUnsent(error) && alive(client);
        if (!answered && !withdrawn) await this.dropWithin(signal?.aborted ? 0 : limit);
        throw error;
      }
    }, { deadline: limit, signal });
  }
  /** A client to ask on, and the recovery window that was opened to get it. */
  private async linkForQuestion(deadline: number, signal: AbortSignal | undefined): Promise<{ client: HubSessionClient; wait?: QuestionWait }> {
    const stopped = (): boolean => this.closed || signal?.aborted === true;
    let wait: QuestionWait | undefined;
    for (;;) {
      if (this.dialing) {
        // Somebody else's attempt, already under way.
        if (this.dialSpent) throw new ThalovantTimeoutError(NOT_BACK_IN_TIME);
        if (this.linkProven) wait ??= new QuestionWait(deadline);
      }
      let client: HubSessionClient;
      try {
        client = await this.ensureWithin(deadline, wait, signal);
      } catch (error) {
        if (stopped() || !this.linkProven || !worthWaitingFor(error)) throw error;
        wait ??= new QuestionWait(deadline);
        if (!(await wait.pause(stopped))) {
          if (wait.whole) this.linkProven = false;
          throw error;
        }
        if (signal?.aborted) throw abortError();
        if (this.closed) throw error;
        continue;
      }
      if (wait && wait.remaining() <= 0) throw new ThalovantConnectionError(NOT_BACK_IN_TIME);
      return { client, wait };
    }
  }
  /** `drop`, waited for until `deadline` at most: the next dial waits for the rest. */
  private async dropWithin(deadline?: number): Promise<void> {
    const dropping = this.drop();
    if (deadline === undefined) return dropping;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([dropping, new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.min(Math.max(0, deadline - performance.now()), MAX_TIMER_MS));
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
  emit(...args: Parameters<HubSessionClient["emit"]>): Promise<void> {
    return this.call((c) => c.emit(...args));
  }
  /**
   * Answer a message the hub sent, back along the route it came: the client's
   * `reply()` (see `ThalovantClient.reply`). A reply on a live link goes out at
   * once rather than behind a call in progress, since a hub waits for it on a
   * clock of its own; with no live link it connects first. Never replayed. One
   * that fails beside such a call leaves the link to it. When `run()` gives up
   * the link before the hub is known to have the reply, it rejects.
   */
  async reply(
    event: ThalovantEvent | BusPayload | { context?: EventContext | null },
    msgType: string,
    data: Record<string, unknown> = {},
    context?: EventContext,
    options: SendOptions = {},
  ): Promise<void> {
    const send = (client: ReplyingClient): Promise<void> => {
      if (options.signal?.aborted) return Promise.reject(abortError());
      return typeof client.reply === "function"
        ? client.reply(event, msgType, data, context, options)
        : client.emit(msgType, data, replyContextFor(event, context), options);
    };
    // A reply withdrawn by its own signal says nothing about the link: the
    // frame never went out, so the session's cipher state has not moved and
    // the client stays. Only a failure of the link itself drops it.
    const withdrawn = (error: unknown): boolean =>
      options.signal?.aborted === true && error instanceof Error && error.name === "AbortError";
    const client = this.client;
    if (!client || this.closed || !alive(client)) {
      let withdrawal: unknown;
      await this.call(async (c) => {
        try {
          await send(c as ReplyingClient);
        } catch (error) {
          if (!withdrawn(error)) throw error;
          withdrawal = error;
        }
      });
      if (withdrawal !== undefined) throw withdrawal;
      return;
    }
    try {
      await send(client as ReplyingClient);
    } catch (error) {
      if (!this.active && !(error instanceof ThalovantRuntimeError) && !withdrawn(error))
        await this.exclusive(async () => {
          if (this.client === client) await this.drop();
        });
      throw error;
    }
  }
  /**
   * Stay connected until {@link close}, by the policy.
   *
   * A held link is looked at every `probeSeconds` -- and noticed within a
   * second when it drops -- and a failed attempt waits on the retry ladder
   * (`retrySeconds`, doubling to `retryCeilingSeconds`) before the next. A link
   * already held is the one kept; it is not dialled again. Each link this opens
   * must stay up for `settleSeconds`, because a hub that does not know the
   * client's static key says so only by closing right after the handshake.
   * Refusals are retried like any other failure until they have lasted
   * `refusalGraceSeconds` -- a new connection is refused until its hub admits
   * it -- and then this rejects with {@link ThalovantHubRefusedError}. A hub
   * whose Noise key is not the pinned one ends it at once with
   * {@link ThalovantHubKeyChangedError}: retrying cannot change that. The
   * decisions are {@link LinkSupervisor}'s. So does a `ws://` address the SDK
   * will not dial, with {@link ThalovantCleartextRefusedError}: that is the
   * configuration, and no supervisor is asked.
   *
   * When the computer has slept or changed network, a held link is replaced
   * at once, but not under a question; and with no link, the next attempt is
   * made at once and the ladder starts afresh.
   *
   * Resolves once the session is closed; rejects with an `AbortError` when
   * `signal` aborts, which stops keeping the link without closing it.
   */
  async run(options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.runWatching(new Moves(), options.signal);
  }
  private async runWatching(moves: Moves, signal?: AbortSignal): Promise<void> {
    moves.start();
    try {
      await this.keepLink(moves, signal);
    } finally {
      moves.stop();
    }
  }
  private async keepLink(moves: Moves, signal?: AbortSignal): Promise<void> {
    const supervisor = new LinkSupervisor(this.policy);
    while (!this.closed) {
      if (signal?.aborted) throw abortError();
      let attempted: Promise<void> | undefined;
      let failure: unknown;
      let retryBefore = 0;
      await this.exclusive(async () => {
        if (this.client && !alive(this.client)) {
          // The next dial closes a client that would not close, and reports it.
          await this.drop().catch(() => undefined);
          // A drop dials again at once: the ladder was reset when it came up.
          supervisor.after("dropped", this.clock());
        }
        if (this.client || this.closed) return;
        if (this.clock() < this.nextRetry && !this.addressRefused) return;
        // A change while dialling is seen afterwards.
        if (!this.dialing) moves.settle();
        retryBefore = this.nextRetry;
        attempted = this.within(this.ensure(true), { untilClosed: true })
          .then(() => undefined, (error: unknown) => { failure = error; });
      });
      if (attempted) {
        await attempted;
        // The address, not the network: the next dial is refused the same way.
        if (failure instanceof ThalovantCleartextRefusedError) throw failure;
        // The session's own ladder (nextRetry) moves in step with the
        // supervisor's: both start at retrySeconds, double on each failed
        // attempt and reset when the link comes up.
        const outcome = failure === undefined ? "up"
          : failure instanceof ThalovantHubKeyChangedError ? "key_changed"
          : failure instanceof ThalovantClientKeyRejectedError ? "client_key_rejected"
          : failure instanceof ThalovantHubRefusedError ? "refused"
          : "failed";
        const decision = supervisor.after(outcome, this.clock());
        if (decision.action === "give_up") throw failure;
        // An old client that would not close failed the attempt before the
        // session's ladder could count it.
        if (decision.action === "retry" && this.nextRetry === retryBefore) {
          this.nextRetry = this.clock() + decision.waitSeconds;
          this.wait = this.policy.nextWait(this.wait);
        }
      }
      if (this.closed) break;
      const held = this.client;
      let moved: boolean;
      if (held && alive(held)) {
        moved = await this.pause(this.policy.probeSeconds, moves, signal, held);
        if (moved) await this.leaveBehind(held, signal);
      } else {
        const untilRetry = Math.max(0, this.nextRetry - this.clock());
        moved = await this.pause(Math.min(this.policy.probeDownSeconds, untilRetry), moves, signal);
      }
      if (moved) {
        supervisor.moved();
        this.wait = this.policy.retrySeconds;
        this.nextRetry = 0;
      }
    }
  }
  /** Drop the link the computer moved away from, once the calls before this one are done with it. */
  private async leaveBehind(client: HubSessionClient, signal?: AbortSignal): Promise<void> {
    try {
      await this.exclusive(async () => {
        // A question may have replaced the link meanwhile.
        if (this.client !== client) return;
        await this.dropWithin(performance.now() + LEAVE_MS).catch(() => undefined);
        if (this.retired !== client) return;
        // Its close goes on, and holds up no dial.
        this.leftBehind.add(client);
        this.retired = undefined;
        this.cleaning = undefined;
      }, { signal, untilClosed: true });
    } catch (error) {
      if (!this.closed) throw error;
    }
  }
  /**
   * Wait `seconds`, until woken by close(), until the computer moves, until
   * `watch` dies, or until `signal` aborts. Whether the computer has moved.
   */
  private pause(seconds: number, moves: Moves, signal?: AbortSignal, watch?: HubSessionClient): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      // It moved while nobody listened: during the dial, say.
      if (moves.moved()) {
        resolve(true);
        return;
      }
      const until = performance.now() + seconds * 1000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.wakers.delete(wake);
        moves.listen(undefined);
        if (error) reject(error);
        else resolve(moves.moved());
      };
      const onAbort = (): void => finish(abortError());
      const wake = (): void => finish();
      const tick = (): void => {
        const left = until - performance.now();
        if (left <= 0 || this.closed || (watch && !alive(watch))) {
          finish();
          return;
        }
        timer = setTimeout(tick, Math.min(left, watch ? WATCH_MS : left, MAX_TIMER_MS));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.wakers.add(wake);
      moves.listen(wake);
      tick();
    });
  }
  /**
   * Terminal; waits for admitted work and reports cleanup failure. It does not
   * wait for a dial that nobody waits for: a client that comes up afterwards is
   * closed at once, and if that fails another `close()` tries it again and
   * reports it.
   */
  close(): Promise<void> {
    this.closed = true;
    for (const wake of [...this.wakers]) wake();
    return this.exclusive(async () => {
      await this.drop();
      await Promise.all([...this.leftBehind].map(async (client) => {
        await client.close();
        this.leftBehind.delete(client);
      }));
      this.subscriptions.clear();
    });
  }
}

export function hubHostname(master: unknown): string {
  if (typeof master !== "string" || !master.trim()) return "";
  try {
    return new URL(master.includes("://") ? master : `wss://${master}`)
      .hostname;
  } catch {
    return "";
  }
}
export interface OriginAttempt {
  address?: string;
  host: string;
  handshakeSeconds?: number;
  connectTimeout: number;
}
/** The factory binds address on its own transport while retaining host for TLS/SNI.
 * No global DNS mutation. Browser factories may omit this optional optimization.
 */
export class OriginPreference {
  private quietUntil = 0;
  constructor(
    readonly address: string,
    readonly handshakeSeconds = 1.5,
    readonly cooldownSeconds = 300,
    private readonly clock: () => number = () => performance.now() / 1000,
  ) {
    if (
      ![handshakeSeconds, cooldownSeconds].every(
        (v) => Number.isFinite(v) && v > 0,
      )
    )
      throw new RangeError("Origin budgets must be positive and finite");
  }
  get coolingDown(): boolean {
    return this.clock() < this.quietUntil;
  }
  async connect<T>(
    build: (attempt: OriginAttempt) => Promise<T>,
    options: {
      host: string;
      connectTimeout: number;
      handshakeSeconds?: number;
    },
  ): Promise<T> {
    if (this.address && options.host && !this.coolingDown) {
      try {
        const client = await build({
          ...options,
          address: this.address,
          handshakeSeconds: this.handshakeSeconds,
        });
        this.quietUntil = 0;
        return client;
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "name" in error &&
          error.name === "AbortError"
        )
          throw error;
        this.quietUntil = this.clock() + this.cooldownSeconds;
      }
    }
    // The factory owns cleanup of any failed attempt before rejecting.
    return build(options);
  }
}
