/**
 * Tells when this computer has moved: it slept, or its network changed.
 *
 * A link does not survive either, but no word of that comes through: it looks
 * up until a question sent on it goes unanswered.
 */
import { onOnline, ownAddresses, timersHeldBack } from "./platform/node.js";

/** How often to look, in milliseconds. */
const LOOK_MS = 2_000;
/** A look that took this long by the clock on the wall was a sleep. */
const SLEPT_MS = 20_000;
/** A browser runs the timers of a page nobody sees as rarely as once in this long. */
const HELD_BACK_MS = 60_000;

/** Watches for a sleep and for another network, for one `HubSession.run()`. */
export class Moves {
  private readonly look: () => Promise<string>;
  private readonly clock: () => number;
  private readonly lookMs: number;
  /** Where the computer is; undefined until the look under way says so. */
  private here?: string;
  /** When the look under way began, and whether the page was hidden then. */
  private since = 0;
  private hidden = false;
  /** Which look is under way: the answer of an earlier one no longer counts. */
  private round = 0;
  private told = false;
  private timer?: ReturnType<typeof setTimeout>;
  private listener?: () => void;
  private stopOnline?: () => void;

  constructor(options: { look?: () => Promise<string>; clock?: () => number; lookMs?: number } = {}) {
    this.look = options.look ?? ownAddresses;
    this.clock = options.clock ?? Date.now;
    this.lookMs = options.lookMs ?? LOOK_MS;
  }

  start(): void {
    this.stopOnline = onOnline(() => this.tell());
    this.settle();
  }

  stop(): void {
    this.round += 1;
    clearTimeout(this.timer);
    this.stopOnline?.();
  }

  /** From here on, a move is one away from the network of this moment. */
  settle(): void {
    this.told = false;
    this.here = undefined;
    this.begin();
  }

  /** `listener` is called at the next move; undefined stops that. */
  listen(listener?: () => void): void {
    this.listener = listener;
  }

  /**
   * Whether the computer has moved since this was last asked. To ask each time
   * a wait ends: after a sleep every timer is due at once, so another one can
   * end the wait before the look does.
   */
  moved(): boolean {
    if (this.slept()) {
      this.settle();
      return true;
    }
    const { told } = this;
    this.told = false;
    return told;
  }

  private begin(): void {
    clearTimeout(this.timer);
    const round = ++this.round;
    this.since = this.clock();
    this.hidden = timersHeldBack();
    void this.look().then((now) => {
      if (round !== this.round) return;
      const moved = this.here !== undefined && now !== this.here;
      this.here = now;
      this.timer = setTimeout(() => {
        if (this.slept()) {
          this.settle();
          this.tell();
        } else this.begin();
      }, this.lookMs);
      if (moved) this.tell();
    });
  }

  /** By the clock on the wall: the other one may stop during a sleep. */
  private slept(): boolean {
    const late = this.hidden || timersHeldBack() ? HELD_BACK_MS : 0;
    return this.clock() - this.since > SLEPT_MS + late;
  }

  private tell(): void {
    this.told = true;
    this.listener?.();
  }
}
