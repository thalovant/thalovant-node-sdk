/**
 * How long one question waits for a hub link that dropped.
 *
 * A question asked while the link is down, or whose link goes before the first
 * byte of it is written, waits for the link and is then sent. Once any of it
 * has been handed to the socket it is never sent again: nothing says whether
 * the hub has it, and a second copy would turn a light off twice or set two
 * timers. The numbers are the Python SDK's (`thalovant/_question.py`).
 *
 * Internal: none of this is exported from the package.
 */
import {
  ThalovantCleartextRefusedError,
  ThalovantConnectionError,
  ThalovantHubKeyChangedError,
  ThalovantHubRefusedError,
} from "./errors.js";
import type { SendOptions } from "./transport-core.js";

/** From the first failure: after this, the question is not sent any more. */
export const QUESTION_WINDOW_MS = 6_000;
/** The pause before each new look for the link; the last one repeats. */
const PAUSES_MS = [250, 500, 1_000, 1_500, 2_000];
/** How long before the window ends the last look is made, so a link back late is still used. */
const LAST_LOOK_MS = 250;
/** A pause is slept in slices, so that close() and an abort end it promptly. */
const SLICE_MS = 50;

export const NOT_BACK_IN_TIME = "The hub link was not back in time; the question was not sent.";

/** A link that was gone before the first byte of a message was written. */
export class NotSentError extends ThalovantConnectionError {}

/** A question whose time ran out while it was queued behind another frame. The link is sound. */
export class QuestionLateError extends ThalovantConnectionError {}

/**
 * One question's way to its first byte: what tells a question that is still
 * queued, behind another frame or a dial, from one the hub may have. The first
 * can be withdrawn, and is then never written.
 */
export class QuestionSend {
  private begun = false;
  private withdrawn = false;

  /** `sendBy`: nothing of the question is written at or after this (`performance.now()` ms). */
  constructor(public sendBy: number) {}

  /** Nothing is written yet, or what was tried wrote nothing: a transport calls it as it queues the frame. */
  queue(): void {
    this.begun = false;
  }

  /** Handed to a transport: unless that one says it is queued, some of it may be with the hub. */
  handOver(): void {
    this.begun = true;
  }

  /** Asked just before the first byte. False means it is too late, and nothing may be written. */
  begin(): boolean {
    if (this.withdrawn || performance.now() >= this.sendBy) return false;
    this.begun = true;
    return true;
  }

  /** Keep a queued question from ever being written. False when some of it may be with the hub already. */
  withdraw(): boolean {
    if (!this.begun) this.withdrawn = true;
    return this.withdrawn;
  }
}

/** What `ask` hands a transport beside the public send options. */
export interface QuestionSendOptions extends SendOptions {
  question?: QuestionSend;
}

// Kept beside the objects and not on them: callers see neither.
const unsent = new WeakSet<object>();
const windows = new WeakMap<object, QuestionWait>();
const givenUp = new WeakSet<object>();

/** Record that the question `error` ended was never written: that says nothing against the link. */
export function markUnsent(error: unknown): void {
  if (typeof error === "object" && error !== null) unsent.add(error);
}

export function isUnsent(error: unknown): boolean {
  return typeof error === "object" && error !== null && unsent.has(error);
}

/** Let the client asked with `options` go on with the recovery window its session opened. */
export function handWindow(options: object, wait: QuestionWait): void {
  windows.set(options, wait);
}

export function handedWindow(options: object): QuestionWait | undefined {
  return windows.get(options);
}

/**
 * Record that a session closes `client` for a reason of its own, which is not
 * the caller hanging up: a message still waiting for the hub's word then fails.
 */
export function markGivenUp(client: object, by = true): void {
  if (by) givenUp.add(client);
  else givenUp.delete(client);
}

export function isGivenUp(client: object): boolean {
  return givenUp.has(client);
}

/** Whether `error` is a link that may come back. A refusal, another key, or an address the SDK will not dial, is not. */
export function worthWaitingFor(error: unknown): boolean {
  return error instanceof ThalovantConnectionError
    && !(error instanceof ThalovantHubRefusedError)
    && !(error instanceof ThalovantHubKeyChangedError)
    && !(error instanceof ThalovantCleartextRefusedError);
}

/** One question's wait, opened by its first failure. Times are `performance.now()` ms. */
export class QuestionWait {
  /** Nothing of the question is written at or after this. */
  readonly sendBy: number;
  /** Whether the whole window is this wait's: only then does running out say anything about the link. */
  readonly whole: boolean;
  private looks = 0;

  constructor(deadline: number) {
    const end = performance.now() + QUESTION_WINDOW_MS;
    this.sendBy = Math.min(end, deadline);
    this.whole = end <= deadline;
  }

  /** Milliseconds left to get the question out. */
  remaining(): number {
    return Math.max(0, this.sendBy - performance.now());
  }

  /**
   * Sleep until it is time to look again. False once the window is spent;
   * returns early, true, when `stopped` says so.
   */
  async pause(stopped: () => boolean): Promise<boolean> {
    const latest = this.remaining() - LAST_LOOK_MS;
    if (latest <= 10) return false;
    const length = Math.min(PAUSES_MS[Math.min(this.looks, PAUSES_MS.length - 1)], latest);
    this.looks += 1;
    const until = performance.now() + length;
    while (!stopped() && performance.now() < until) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(SLICE_MS, Math.max(1, until - performance.now()))));
    }
    return true;
  }
}
