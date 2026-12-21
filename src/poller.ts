export interface BackoffInput {
  baseMs: number;
  consecutiveFailures: number;
  rateLimited: boolean;
  jitter?: number;
}

export const MAX_BACKOFF_MS = 60 * 60 * 1000;
export const FAST_POLL_MS = 60 * 1000;
export const FAST_POLL_WINDOW_MS = 10 * 60 * 1000;
const MIN_WANTED_DELAY_MS = 10 * 1000;
export const RATE_LIMIT_FLOOR_MS = 15 * 60 * 1000;

export function nextDelayMs({ baseMs, consecutiveFailures, rateLimited, jitter = 0 }: BackoffInput): number {
  let delay = baseMs;
  if (consecutiveFailures > 0) {
    delay = Math.min(baseMs * 2 ** Math.min(consecutiveFailures, 8), MAX_BACKOFF_MS);
  }
  if (rateLimited) {
    delay = Math.max(delay, RATE_LIMIT_FLOOR_MS);
  }
  return Math.round(delay * (1 + 0.1 * jitter));
}

export type PollOutcome = 'ok' | 'failed' | 'rateLimited' | 'fatal';

export class Poller {
  private timer?: NodeJS.Timeout;
  private failures = 0;
  private stopped = true;
  private running = false;
  private dueAt?: number;
  private fastUntil = 0;
  private wantedAt?: number;

  constructor(
    private readonly task: () => Promise<PollOutcome>,
    private readonly baseMs: number,
    private readonly random: () => number = Math.random,
    private readonly now: () => number = Date.now,
    private readonly debug: (message: string) => void = () => {},
  ) {}

  hurry(until: number): void {
    this.fastUntil = Math.max(this.fastUntil, until);
    if (this.stopped || this.running || this.failures > 0 || this.dueAt === undefined) {
      return;
    }
    const soonest = this.now() + FAST_POLL_MS;
    if (this.dueAt > soonest) {
      if (this.timer) {
        clearTimeout(this.timer);
      }
      this.debug(`Something just happened; updating every minute for the next ${Math.round((this.fastUntil - this.now()) / 60_000)} minutes.`);
      this.schedule(FAST_POLL_MS);
    }
  }

  /** Make sure an update runs at `at`, if the next one would come later. Never shortens a failure backoff. */
  wakeBy(at: number): void {
    this.wantedAt = at;
    if (this.stopped || this.running || this.failures > 0 || this.dueAt === undefined || this.dueAt <= at) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.schedule(this.untilWanted(this.dueAt - this.now()));
  }

  private untilWanted(delayMs: number): number {
    const wait = this.wantedAt === undefined ? undefined : this.wantedAt - this.now();
    this.wantedAt = undefined;
    return wait === undefined ? delayMs : Math.min(delayMs, Math.max(wait, MIN_WANTED_DELAY_MS));
  }

  start(initialDelayMs = 0): void {
    this.stopped = false;
    this.failures = 0;
    this.schedule(initialDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  get failureCount(): number {
    return this.failures;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.dueAt = this.now() + delayMs;
    this.timer = setTimeout(() => void this.tick(), delayMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let outcome: PollOutcome;
    this.running = true;
    this.dueAt = undefined;
    this.wantedAt = undefined;
    try {
      outcome = await this.task();
    } catch {
      outcome = 'failed';
    } finally {
      this.running = false;
    }
    if (outcome === 'fatal') {
      this.stopped = true;
      return;
    }
    this.failures = outcome === 'ok' ? 0 : this.failures + 1;
    if (outcome === 'ok' && this.now() < this.fastUntil) {
      this.schedule(this.untilWanted(FAST_POLL_MS));
      return;
    }
    const delay = nextDelayMs({
      baseMs: this.baseMs,
      consecutiveFailures: this.failures,
      rateLimited: outcome === 'rateLimited',
      jitter: this.random(),
    });
    if (this.failures > 0) {
      this.debug(`Update ${outcome} (${this.failures} in a row); next try in ${Math.round(delay / 60_000)} minutes.`);
    }
    this.schedule(outcome === 'ok' ? this.untilWanted(delay) : delay);
  }
}
