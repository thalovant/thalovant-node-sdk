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
  ThalovantConnectionError,
  ThalovantHubKeyChangedError,
  ThalovantHubRefusedError,
} from "./errors.js";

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

/** Whether `error` is a link that may come back. A refusal, or another key, is not. */
export function worthWaitingFor(error: unknown): boolean {
  return error instanceof ThalovantConnectionError
    && !(error instanceof ThalovantHubRefusedError)
    && !(error instanceof ThalovantHubKeyChangedError);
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
