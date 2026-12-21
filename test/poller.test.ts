import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Poller, type PollOutcome } from '../src/poller';

const MIN = 60_000;

describe('an update wanted at a set time', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  function setup(outcome: PollOutcome, wantAt?: number) {
    const ticks: number[] = [];
    const poller: Poller = new Poller(async () => {
      ticks.push(Date.now());
      if (wantAt !== undefined && ticks.length === 1) poller.wakeBy(wantAt);
      return outcome;
    }, 5 * MIN, () => 0);
    poller.start(0);
    return { poller, ticks };
  }

  it('brings the next update forward, once, whether asked during or between updates', async () => {
    const during = setup('ok', 2 * MIN);
    await vi.advanceTimersByTimeAsync(7 * MIN);
    expect(during.ticks).toEqual([0, 2 * MIN, 7 * MIN]);
    during.poller.stop();
    vi.setSystemTime(0);
    const between = setup('ok');
    await vi.advanceTimersByTimeAsync(MIN);
    between.poller.wakeBy(3 * MIN);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(between.ticks).toEqual([0, 3 * MIN]);
    between.poller.stop();
  });

  it('never delays an update or shortens a backoff', async () => {
    const later = setup('ok', 30 * MIN);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(later.ticks).toEqual([0, 5 * MIN]);
    later.poller.stop();
    vi.setSystemTime(0);
    const limited = setup('rateLimited', MIN);
    await vi.advanceTimersByTimeAsync(14 * MIN);
    expect(limited.ticks).toEqual([0]);
    limited.poller.stop();
  });
});
