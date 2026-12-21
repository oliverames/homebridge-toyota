import { describe, expect, it, vi } from 'vitest';
import type { SignalCommand, VehicleApi, VehicleCommand } from '../src/api';
import { OtpRequiredError } from '../src/auth';
import { ApiHttpError, ClientKeyRejectedError } from '../src/client';
import { parseConfig } from '../src/config';
import { DEFAULT_WAKE_WAIT_DELAYS_MS, type ControllerListener, VehicleController, type VehicleState } from '../src/controller';
import type { ElectricStatus, RemoteStatus, Telemetry } from '../src/parse';

const locked: RemoteStatus = { openings: [], doorsLocked: true };
const unlocked: RemoteStatus = { openings: [], doorsLocked: false };
const noop = { info() {}, warn() {}, debug() {} };

class FakeApi implements VehicleApi {
  statuses: (RemoteStatus | Error)[] = [locked];
  electric: ElectricStatus | Error = { batteryPercent: 64, charging: false };
  running: (boolean | undefined | Error)[] = [false];
  sent: (VehicleCommand | SignalCommand)[] = [];
  sendError?: Error;
  statusReads = 0;
  electricReads = 0;
  listVehicles = async () => [];
  async readStatus(): Promise<RemoteStatus> {
    const next = this.statuses[Math.min(this.statusReads++, this.statuses.length - 1)]!;
    if (next instanceof Error) throw next;
    return next;
  }
  async readElectric(): Promise<ElectricStatus> {
    this.electricReads++;
    if (this.electric instanceof Error) throw this.electric;
    return this.electric;
  }
  async readRunning(): Promise<boolean | undefined> {
    const next = this.running.length > 1 ? this.running.shift() : this.running[0];
    if (next instanceof Error) throw next;
    return next;
  }
  async sendCommand(command: VehicleCommand | SignalCommand): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sent.push(command);
  }
  refreshes = 0;
  refreshError?: Error;
  telemetry: Telemetry = {};
  evRefreshes = 0;
  evRefreshError?: Error;
  async requestElectricRefresh(): Promise<void> {
    this.evRefreshes++;
    if (this.evRefreshError) throw this.evRefreshError;
  }
  async readTelemetry(): Promise<Telemetry> {
    return this.telemetry;
  }
  async requestRefresh(): Promise<void> {
    this.refreshes++;
    if (this.refreshError) throw this.refreshError;
  }
}

function setup(api: FakeApi, opts: { remoteStart?: boolean; exposeBattery?: boolean; now?: () => number } = {}) {
  const events: string[] = [];
  const states: VehicleState[] = [];
  const listener: ControllerListener = {
    stateChanged: (s) => states.push(structuredClone(s)),
    commandFailed: (c, reason) => events.push(`failed:${c}:${reason}`),
  };
  const sleeps: number[] = [];
  const controller = new VehicleController(
    'VIN', '21MM', api,
    { remoteStart: opts.remoteStart ?? false, exposeBattery: opts.exposeBattery ?? true, now: opts.now, sleep: async (ms) => { sleeps.push(ms); } },
    listener, noop,
  );
  return { controller, events, states, sleeps };
}

describe('poll', () => {
  it('reads status and EV state and reports ok', async () => {
    const api = new FakeApi();
    const { controller, states } = setup(api);
    expect(await controller.poll()).toBe('ok');
    expect(states.at(-1)).toMatchObject({ status: locked, electric: { batteryPercent: 64 } });
    expect(controller.electricLike).toBe(true);
  });

  it('never throws: failures become outcomes', async () => {
    const api = new FakeApi();
    api.statuses = [new ApiHttpError(500, '')];
    expect(await setup(api).controller.poll()).toBe('failed');
    api.statuses = [new ApiHttpError(429, '')];
    expect(await setup(api).controller.poll()).toBe('rateLimited');
    api.statuses = [new OtpRequiredError()];
    expect(await setup(api).controller.poll()).toBe('fatal');
    api.statuses = [new TypeError('fetch failed')];
    expect(await setup(api).controller.poll()).toBe('failed');
  });

  it('keeps the last good state when a read fails', async () => {
    const api = new FakeApi();
    api.statuses = [locked, new ApiHttpError(503, '')];
    const { controller } = setup(api);
    await controller.poll();
    await controller.poll();
    expect(controller.state.status).toBe(locked);
  });

  it('parks the EV endpoint for 12 hours after a refusal and does not count it as a failure', async () => {
    const api = new FakeApi();
    api.electric = new ApiHttpError(404, '');
    let now = 0;
    const { controller } = setup(api, { now: () => now });
    expect(await controller.poll()).toBe('ok');
    expect(await controller.poll()).toBe('ok');
    expect(api.electricReads).toBe(1);
    now += 12 * 3_600_000 + 1;
    await controller.poll();
    expect(api.electricReads).toBe(2);
    expect(controller.state.electric).toBeUndefined();
  });

  it('a rotated client key on the EV endpoint is not counted as a poll failure, while status still reports the key problem', async () => {
    const api = new FakeApi();
    api.electric = new ClientKeyRejectedError();
    expect(await setup(api).controller.poll()).toBe('ok');
  });

  it('parks the EV endpoint only after three 403s in a row, since Toyota also answers 403 during outages', async () => {
    const api = new FakeApi();
    api.electric = new ApiHttpError(403, '');
    const { controller } = setup(api, { now: () => 0 });
    await controller.poll();
    await controller.poll();
    api.electric = { batteryPercent: 50, charging: false };
    await controller.poll();
    expect(controller.state.electric?.batteryPercent).toBe(50);
    api.electric = new ApiHttpError(403, '');
    for (let i = 0; i < 4; i++) await controller.poll();
    // Reads 1-2 refused, 3 ok (resets), 4-6 refused and parked, 7 skipped.
    expect(api.electricReads).toBe(6);
  });

  it('skips EV reads when battery is disabled and engine reads unless remote start is enabled', async () => {
    const api = new FakeApi();
    await setup(api, { exposeBattery: false }).controller.poll();
    expect(api.electricReads).toBe(0);
    const withStart = setup(api, { remoteStart: true });
    api.running = [true];
    await withStart.controller.poll();
    expect(withStart.controller.state.running).toBe(true);
  });
});

describe('lock command', () => {
  it('sends the command then confirms from the vehicle report', async () => {
    const api = new FakeApi();
    api.statuses = [locked, unlocked];
    const { controller, events, sleeps } = setup(api);
    await controller.command('unlock');
    expect(api.sent).toEqual(['unlock']);
    expect(controller.state.status?.doorsLocked).toBe(false);
    expect(events).toEqual([]);
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(controller.commandPending).toBe(false);
  });

  it('polls six times over a minute, asks for a fresh report, then tells HomeKit to fall back to the reported state', async () => {
    const api = new FakeApi();
    api.statuses = [locked];
    const { controller, events, sleeps } = setup(api);
    await controller.command('unlock');
    expect(sleeps).toEqual([...Array(6).fill(10_000), ...DEFAULT_WAKE_WAIT_DELAYS_MS]);
    expect(api.statusReads).toBe(6 + 5);
    expect(events).toEqual(['failed:unlock:not confirmed by the vehicle yet']);
    expect(controller.state.status?.doorsLocked).toBe(true);
  });

  it('reports a rejected command without verifying', async () => {
    const api = new FakeApi();
    api.sendError = new ApiHttpError(400, '{"message":"Vehicle is moving"}');
    const { controller, events } = setup(api);
    await controller.command('lock');
    expect(events[0]).toContain('failed:lock:');
    expect(events[0]).toContain('Vehicle is moving');
    expect(api.statusReads).toBe(0);
  });

  it('stops verifying if a read fails (for example 429) rather than hammering Toyota', async () => {
    const api = new FakeApi();
    api.statuses = [new ApiHttpError(429, '')];
    const { controller, events } = setup(api);
    await controller.command('unlock');
    expect(api.statusReads).toBe(1);
    expect(events).toHaveLength(1);
  });

  it('keeps confirming through a transient 503 instead of abandoning the command', async () => {
    const api = new FakeApi();
    api.statuses = [new ApiHttpError(503, ''), unlocked];
    const { controller, events } = setup(api);
    await controller.command('unlock');
    expect(api.statusReads).toBe(2);
    expect(events).toEqual([]);
    expect(controller.state.status?.doorsLocked).toBe(false);
  });

  it('quietly absorbs a repeat of the command already in flight (a second tap or Siri retry)', async () => {
    const api = new FakeApi();
    api.statuses = [locked, unlocked];
    const { controller, events } = setup(api);
    const first = controller.command('unlock');
    await controller.command('unlock');
    await controller.command('unlock');
    await first;
    expect(api.sent).toEqual(['unlock']);
    expect(events).toEqual([]);
    expect(api.statusReads).toBe(2);
  });

  it('refuses a second command while one is in flight', async () => {
    const api = new FakeApi();
    api.statuses = [locked];
    const { controller, events } = setup(api);
    const first = controller.command('unlock');
    await controller.command('lock');
    await first;
    expect(api.sent).toEqual(['unlock']);
    expect(events.some((e) => e.includes('another command is in progress'))).toBe(true);
  });
});

describe('remote start command', () => {
  it('confirms from running state', async () => {
    const api = new FakeApi();
    api.running = [false, true];
    const { controller, events } = setup(api, { remoteStart: true });
    await controller.command('remoteStart');
    expect(api.sent).toEqual(['remoteStart']);
    expect(controller.state.running).toBe(true);
    expect(events).toEqual([]);
  });
});

describe('fresh report requests', () => {
  const HOUR = 3_600_000;
  const NOW = Date.parse('2026-11-27T20:09:00Z');
  const report = (locked: boolean, ageMs: number): RemoteStatus => ({ openings: [], doorsLocked: locked, reportedAt: 'x', reportedAtMs: NOW - ageMs });

  function wakeSetup(api: FakeApi, saved?: number, staleReportMs = 3 * HOUR) {
    const lines: string[] = [];
    const store = { value: saved, load() { return this.value; }, save(v: number) { this.value = v; } };
    const states: VehicleState[] = [];
    const controller = new VehicleController(
      'VIN', '21MM', api,
      { remoteStart: false, exposeBattery: false, staleReportMs, wakeStore: store, wakeWaitDelaysMs: [0, 0, 0], now: () => NOW, sleep: async () => {} },
      { stateChanged: (s) => states.push(structuredClone(s)), commandFailed() {} },
      { info: (m) => lines.push(m), warn: (m) => lines.push(`warn:${m}`), debug() {} },
    );
    return { controller, store, lines, states };
  }

  it('leaves a recent report alone', async () => {
    const api = new FakeApi();
    api.statuses = [report(true, HOUR)];
    const { controller } = wakeSetup(api);
    expect(await controller.poll()).toBe('ok');
    expect(api.refreshes).toBe(0);
  });

  it('asks for a fresh report when the last one is stale, and shows it when it arrives', async () => {
    const api = new FakeApi();
    api.statuses = [report(false, 3.2 * HOUR), report(false, 3.2 * HOUR), report(true, 0)];
    const { controller, store, lines, states } = wakeSetup(api);
    expect(await controller.poll()).toBe('ok');
    expect(api.refreshes).toBe(1);
    expect(store.value).toBe(NOW);
    expect(states.at(-1)?.status?.doorsLocked).toBe(true);
    expect(lines[0]).toBe("The vehicle's last report is 3.2 hours old; asking it for a fresh one.");
    expect(lines.at(-1)).toContain('sent a fresh report');
  });

  it('wakes at most once per interval, across restarts', async () => {
    const api = new FakeApi();
    api.statuses = [report(false, 5 * HOUR)];
    const { controller } = wakeSetup(api, NOW - 2 * HOUR);
    await controller.poll();
    expect(api.refreshes).toBe(0);
    const later = wakeSetup(api, NOW - 3 * HOUR);
    await later.controller.poll();
    await later.controller.poll();
    expect(api.refreshes).toBe(1);
  });

  it('a refused request is not retried until the interval passes, and a 429 backs the poller off', async () => {
    const api = new FakeApi();
    api.statuses = [report(true, 4 * HOUR)];
    api.refreshError = new ApiHttpError(429, '');
    const { controller, lines } = wakeSetup(api);
    expect(await controller.poll()).toBe('rateLimited');
    expect(await controller.poll()).toBe('ok');
    expect(api.refreshes).toBe(1);
    expect(lines.some((l) => l.startsWith('warn:Toyota refused the request for a fresh report'))).toBe(true);
  });

  it('says so when no fresh report arrives in the wait', async () => {
    const api = new FakeApi();
    api.statuses = [report(true, 4 * HOUR)];
    const { controller, lines } = wakeSetup(api);
    await controller.poll();
    expect(lines.at(-1)).toContain('has not sent a fresh report yet');
  });

  it('with the default config (wake opt-in off), a stale report never wakes the car', async () => {
    const config = parseConfig({ username: 'a@b.c', password: 'pw', apiKey: 'k' }).config!;
    expect(config.staleReportHours).toBe(0);
    const api = new FakeApi();
    api.statuses = [report(true, 10 * HOUR)];
    await wakeSetup(api, undefined, config.staleReportHours * HOUR).controller.poll();
    expect(api.refreshes).toBe(0);
  });

  it('with staleReportHours opted in, a stale report wakes the car once', async () => {
    const config = parseConfig({ username: 'a@b.c', password: 'pw', apiKey: 'k', staleReportHours: 3 }).config!;
    const api = new FakeApi();
    api.statuses = [report(true, 4 * HOUR)];
    await wakeSetup(api, undefined, config.staleReportHours * HOUR).controller.poll();
    expect(api.refreshes).toBe(1);
  });

  it('a refused wake (not a 429) keeps the cached report, polls ok, and is not retried within the interval', async () => {
    const api = new FakeApi();
    api.statuses = [report(true, 4 * HOUR)];
    api.refreshError = new Error('boom');
    const { controller, lines } = wakeSetup(api);
    expect(await controller.poll()).toBe('ok');
    expect(api.refreshes).toBe(1);
    expect(await controller.poll()).toBe('ok');
    expect(api.refreshes).toBe(1);
    expect(lines.some((l) => l.startsWith('warn:Toyota refused the request for a fresh report'))).toBe(true);
  });

  it('a report without a time counts as stale; turned off, it never wakes', async () => {
    const api = new FakeApi();
    api.statuses = [{ openings: [], doorsLocked: true }];
    await wakeSetup(api).controller.poll();
    expect(api.refreshes).toBe(1);
    const off = new FakeApi();
    off.statuses = [report(true, 10 * HOUR)];
    await wakeSetup(off, undefined, 0).controller.poll();
    expect(off.refreshes).toBe(0);
  });
});

describe('Home app wakes and activity', () => {
  const MIN = 60_000;
  const NOW = Date.parse('2026-11-27T22:00:00Z');
  function interest(ageMs: number, startedAgoMs = 10 * MIN) {
    const api = new FakeApi();
    api.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - ageMs }];
    let now = NOW - startedAgoMs;
    let activity = 0;
    const controller = new VehicleController(
      'VIN', '21MM', api,
      { remoteStart: false, exposeBattery: false, interestWakeMs: 15 * MIN, wakeWaitDelaysMs: [0], verifyDelaysMs: [0], now: () => now, sleep: async () => {}, onActivity: () => { activity++; } },
      { stateChanged() {}, commandFailed() {} }, noop,
    );
    now = NOW;
    return { api, controller, advance: (ms: number) => { now += ms; }, activity: () => activity };
  }

  it('ignores Home hub reads right after a restart', async () => {
    const t = interest(60 * MIN, 30_000);
    await t.controller.poll();
    t.controller.noteInterest();
    expect(t.api.refreshes).toBe(0);
    t.advance(2 * MIN);
    t.controller.noteInterest();
    await vi.waitFor(() => expect(t.api.refreshes).toBe(1));
  });

  it('opening the car in the Home app wakes it when the report is 15 minutes old, not when it is newer', async () => {
    const fresh = interest(5 * MIN);
    await fresh.controller.poll();
    fresh.controller.noteInterest();
    expect(fresh.api.refreshes).toBe(0);
    const old = interest(20 * MIN);
    await old.controller.poll();
    old.controller.noteInterest();
    old.controller.noteInterest();
    await vi.waitFor(() => expect(old.api.refreshes).toBe(1));
  });

  it('caps Home app wakes at eight a day', async () => {
    const t = interest(10 * 60 * MIN);
    await t.controller.poll();
    for (let i = 0; i < 12; i++) {
      t.controller.noteInterest();
      await new Promise((r) => setImmediate(r));
      t.advance(20 * MIN);
    }
    expect(t.api.refreshes).toBe(8);
  });

  it('a finished command asks for closer polling', async () => {
    const t = interest(MIN);
    await t.controller.command('lock');
    expect(t.activity()).toBe(1);
  });
});

describe('auto-lock through the controller', () => {
  const MIN = 60_000;
  const NOW = Date.parse('2026-11-27T22:00:00Z');
  const doors = (locked: boolean, ageMs: number): RemoteStatus => ({
    doorsLocked: locked, reportedAt: 't', reportedAtMs: NOW - ageMs,
    openings: [{ key: 'door:door', kind: 'door', label: 'Door', open: false, locked }],
  });
  function car(status: RemoteStatus[], telemetry: Telemetry) {
    const api = new FakeApi();
    api.statuses = status;
    api.telemetry = telemetry;
    let saved: unknown;
    const lines: string[] = [];
    const controller = new VehicleController(
      'VIN', '21MM', api,
      { remoteStart: false, exposeBattery: false, verifyDelaysMs: [0], wakeWaitDelaysMs: [0], now: () => NOW, sleep: async () => {},
        autoLock: { afterMs: 10 * MIN, store: { load: () => undefined, save: (s) => { saved = structuredClone(s); } } } },
      { stateChanged() {}, commandFailed() {} },
      { info: (m) => lines.push(m), warn: (m) => lines.push(m), debug() {} },
    );
    return { api, controller, lines, saved: () => saved };
  }

  it('does not lock a car that was only just unlocked', async () => {
    const t = car([doors(false, 2 * MIN), doors(false, 2 * MIN), doors(true, 0)], { speed: 0, reportedAtMs: NOW - MIN });
    await t.controller.poll();
    expect(t.api.sent).toEqual([]);
  });

  it('locks once the unlock is old enough and the evidence is fresh', async () => {
    const t = car([doors(false, 3 * MIN), doors(true, 0)], { speed: 0, reportedAtMs: NOW - MIN });
    (t.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 0, unlockedSince: NOW - 30 * MIN };
    await t.controller.poll();
    expect(t.api.sent).toEqual(['lock']);
    expect(t.lines.some((l) => l.startsWith('Auto-lock: the doors have been unlocked for 30 minutes'))).toBe(true);
  });

  it('wakes the car for fresh evidence when the unlocked report is old, then locks on it', async () => {
    const t = car([doors(false, 60 * MIN), doors(false, 0), doors(true, 0)], { speed: 0, reportedAtMs: NOW });
    await t.controller.poll();
    expect(t.api.refreshes).toBe(1);
    expect(t.api.sent).toEqual(['lock']);
  });

  it('never locks a moving car, but locks one reported off that gives no speed', async () => {
    const moving = car([doors(false, MIN)], { speed: 12, reportedAtMs: NOW });
    (moving.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 0, unlockedSince: NOW - 30 * MIN };
    await moving.controller.poll();
    expect(moving.api.sent).toEqual([]);
    const unknown = car([doors(false, MIN)], { reportedAtMs: NOW });
    (unknown.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 0, unlockedSince: NOW - 30 * MIN };
    await unknown.controller.poll();
    expect(unknown.api.sent).toEqual(['lock']);
  });

  it('an unlock from HomeKit during the telemetry read stops the attempt and keeps its grace', async () => {
    const t = car([doors(false, MIN)], { speed: 0, reportedAtMs: NOW });
    (t.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 0, unlockedSince: NOW - 30 * MIN };
    let unlocking: Promise<unknown> | undefined;
    t.api.readTelemetry = async () => {
      unlocking = t.controller.command('unlock');
      return { speed: 0, reportedAtMs: NOW };
    };
    await t.controller.poll();
    await unlocking;
    expect(t.api.sent).toEqual(['unlock']);
    expect(t.saved()).toMatchObject({ lastUserUnlock: NOW, attempts: 0 });
  });

  it('reads the engine state itself when Remote Start is off, and fails closed without it', async () => {
    const t = car([doors(false, MIN)], { speed: 0, reportedAtMs: NOW });
    (t.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 0, unlockedSince: NOW - 30 * MIN };
    t.api.running = [undefined];
    await t.controller.poll();
    expect(t.api.sent).toEqual([]);
  });

  it('warns once when the car never says whether the doors are closed', async () => {
    const partial = doors(false, MIN);
    partial.openings[0]!.open = null;
    const t = car([partial], {});
    (t.controller as unknown as { autoLockState: object }).autoLockState = { attempts: 0, evidenceWakes: 3, unlockedSince: NOW - 30 * MIN };
    await t.controller.poll();
    await t.controller.poll();
    expect(t.api.sent).toEqual([]);
    expect(t.lines).toEqual(['Auto-lock is not locking yet: the car does not say whether these are closed: Door.']);
  });

  it('an unlock from HomeKit holds auto-lock off', async () => {
    const t = car([doors(false, MIN)], { speed: 0, reportedAtMs: NOW });
    await t.controller.command('unlock');
    (t.controller as unknown as { autoLockState: { unlockedSince: number } }).autoLockState.unlockedSince = NOW - 30 * MIN;
    t.api.sent.length = 0;
    await t.controller.poll();
    expect(t.api.sent).toEqual([]);
  });
});

describe('EV charge level while charging', () => {
  const MIN = 60_000;
  const NOW = Date.parse('2026-11-27T23:17:00Z');
  function charging(evAgeMs: number, fresh?: { percent: number }) {
    const api = new FakeApi();
    api.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - MIN }];
    const stale = { batteryPercent: 7, charging: true, reportedAt: 'old', reportedAtMs: NOW - evAgeMs };
    let evReads = 0;
    api.readElectric = async () => {
      evReads++;
      return evReads === 1 || !fresh ? stale : { batteryPercent: fresh.percent, charging: true, reportedAt: 'new', reportedAtMs: NOW };
    };
    const lines: string[] = [];
    const states: VehicleState[] = [];
    let saved: number | undefined;
    const controller = new VehicleController(
      'VIN', '21MM', api,
      { remoteStart: false, exposeBattery: true, electricHint: true, evChargingRefreshMs: 30 * MIN, evWakeStore: { load: () => saved, save: (v) => { saved = v; } }, wakeWaitDelaysMs: [0, 0], now: () => NOW, sleep: async () => {} },
      { stateChanged: (s) => states.push(structuredClone(s)), commandFailed() {} },
      { info: (m) => lines.push(m), warn: (m) => lines.push(`warn:${m}`), debug() {} },
    );
    return { api, controller, lines, states, saved: () => saved };
  }

  it('asks for a fresh EV snapshot when charging and the charge report is old, and shows the new level', async () => {
    const t = charging(3 * 60 * MIN, { percent: 38 });
    expect(await t.controller.poll()).toBe('ok');
    expect(t.api.evRefreshes).toBe(1);
    expect(t.states.at(-1)?.electric?.batteryPercent).toBe(38);
    expect(t.lines[0]).toBe('Charging, and the EV battery report (7%) is 3.0 hours old; asking the vehicle for a fresh one.');
    expect(t.lines.at(-1)).toBe('The vehicle sent a fresh EV report: 38%, charging (new).');
    expect(t.saved()).toBe(NOW);
  });

  it('leaves a recent charge report alone and rations requests across restarts', async () => {
    const recent = charging(10 * MIN);
    await recent.controller.poll();
    expect(recent.api.evRefreshes).toBe(0);
    const t = charging(3 * 60 * MIN);
    await t.controller.poll();
    await t.controller.poll();
    expect(t.api.evRefreshes).toBe(1);
  });

  it('a refused EV refresh is logged and does not fail the update', async () => {
    const t = charging(3 * 60 * MIN);
    t.api.evRefreshError = new ApiHttpError(500, '');
    expect(await t.controller.poll()).toBe('ok');
    expect(t.lines.some((l) => l.startsWith('warn:Toyota refused the EV refresh'))).toBe(true);
  });

  it('a door wake also refreshes the EV snapshot when chargingRefreshMinutes is enabled', async () => {
    const api = new FakeApi();
    api.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - 5 * 60 * MIN }];
    const controller = new VehicleController('VIN', '21MM', api,
      { remoteStart: false, exposeBattery: true, electricHint: true, staleReportMs: 3 * 60 * MIN, evChargingRefreshMs: 30 * MIN, wakeWaitDelaysMs: [0], now: () => NOW, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);
    await controller.poll();
    expect(api.refreshes).toBe(1);
    expect(api.evRefreshes).toBe(1);
  });

  it('a door wake skips the EV refresh when chargingRefreshMinutes is 0 or unset', async () => {
    const api = new FakeApi();
    api.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - 5 * 60 * MIN }];
    const controller = new VehicleController('VIN', '21MM', api,
      { remoteStart: false, exposeBattery: true, electricHint: true, staleReportMs: 3 * 60 * MIN, evChargingRefreshMs: 0, wakeWaitDelaysMs: [0], now: () => NOW, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);
    await controller.poll();
    expect(api.refreshes).toBe(1);
    expect(api.evRefreshes).toBe(0);
  });

  it('persists the 8-a-day interest-wake cap across restarts', async () => {
    let clock = NOW;
    let savedWakes: number[] | undefined;
    let savedWake: number | undefined;
    const interestWakeStore = { load: () => savedWakes, save: (w: number[]) => { savedWakes = [...w]; } };
    const wakeStore = { load: () => savedWake, save: (t: number) => { savedWake = t; } };
    const makeController = (api: FakeApi) => new VehicleController('VIN', '21MM', api,
      { remoteStart: false, exposeBattery: false, interestWakeMs: 15 * MIN, interestWakeStore, wakeStore, wakeWaitDelaysMs: [0], now: () => clock, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);

    const api1 = new FakeApi();
    api1.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - 60 * MIN }];
    const c1 = makeController(api1);
    await c1.poll();
    for (let i = 0; i < 8; i++) {
      clock += 20 * MIN;
      c1.noteInterest();
      await new Promise((r) => setImmediate(r));
    }
    expect(api1.refreshes).toBe(8);
    expect(savedWakes).toHaveLength(8);

    // Simulate restart with a fresh controller sharing the persisted stores.
    const api2 = new FakeApi();
    api2.statuses = [{ openings: [], doorsLocked: true, reportedAt: 't', reportedAtMs: NOW - 60 * MIN }];
    const c2 = makeController(api2);
    await c2.poll();
    clock += 20 * MIN;
    c2.noteInterest();
    await new Promise((r) => setImmediate(r));
    expect(api2.refreshes).toBe(0);
  });
});

describe('confirming a command the car has not reported', () => {
  it('asks for a fresh report before calling a lock failed', async () => {
    const api = new FakeApi();
    api.statuses = [unlocked, unlocked, unlocked, unlocked, unlocked, unlocked, locked];
    const { controller, events } = setup(api);
    await controller.command('lock');
    expect(api.refreshes).toBe(1);
    expect(events).toEqual([]);
    expect(controller.state.status).toBe(locked);
  });

  it('still fails when the fresh report says unlocked, or the request is refused', async () => {
    for (const refused of [false, true]) {
      const api = new FakeApi();
      api.statuses = [unlocked];
      if (refused) api.refreshError = new ApiHttpError(429, '');
      const { controller, events } = setup(api);
      await controller.command('lock');
      expect(api.refreshes).toBe(1);
      expect(events).toEqual(['failed:lock:not confirmed by the vehicle yet']);
      expect(controller.commandPending).toBe(false);
    }
  });
});

describe('a rate-limited EV refresh', () => {
  it('neither backs off polling nor holds up auto-lock', async () => {
    const NOW = Date.parse('2026-12-21T12:00:00Z');
    const api = new FakeApi();
    api.electric = { batteryPercent: 85, charging: true, reportedAtMs: NOW - 57 * 60_000 };
    api.evRefreshError = new ApiHttpError(429, '');
    let now = NOW - 11 * 60_000;
    api.statuses = [{ ...unlocked, reportedAtMs: now }];
    const controller = new VehicleController('VIN', '21MM', api,
      { remoteStart: true, exposeBattery: true, evChargingRefreshMs: 30 * 60_000, autoLock: { afterMs: 10 * 60_000 }, verifyDelaysMs: [0], wakeWaitDelaysMs: [0], now: () => now, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);
    await controller.poll();
    now = NOW;
    api.statuses = [{ ...unlocked, reportedAtMs: NOW }];
    expect(await controller.poll()).toBe('ok');
    expect(api.evRefreshes).toBeGreaterThan(0);
    expect(api.sent).toEqual(['lock']);
  });
});

describe('door check when charging starts', () => {
  const NOW = Date.parse('2026-12-21T05:50:00Z');
  function plug(doorCheckOnCharge: boolean) {
    const api = new FakeApi();
    const clock = { now: NOW };
    api.statuses = [{ ...locked, reportedAtMs: NOW - 5 * 60_000 }];
    api.electric = { batteryPercent: 19, charging: false, reportedAtMs: NOW - 5 * 60_000 };
    let wokeAt: number | undefined;
    const controller = new VehicleController('VIN', '21MM', api,
      { remoteStart: false, exposeBattery: true, doorCheckOnCharge, wakeStore: { load: () => wokeAt, save: (t) => { wokeAt = t; } }, wakeWaitDelaysMs: [0], now: () => clock.now, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);
    const start = () => { api.electric = { batteryPercent: 19, charging: true, reportedAtMs: clock.now }; };
    return { api, controller, clock, start, setWoke: (t: number) => { wokeAt = t; } };
  }

  it('asks once per session, and only when turned on', async () => {
    for (const on of [true, false]) {
      const t = plug(on);
      await t.controller.poll();
      t.start();
      await t.controller.poll();
      t.clock.now += 10 * 60_000;
      await t.controller.poll();
      expect(t.api.refreshes).toBe(on ? 1 : 0);
    }
  });

  it('waits out a recent wake instead of dropping the check', async () => {
    const t = plug(true);
    t.setWoke(NOW - 2 * 60_000);
    await t.controller.poll();
    t.start();
    await t.controller.poll();
    expect(t.api.refreshes).toBe(0);
    t.clock.now += 4 * 60_000;
    await t.controller.poll();
    expect(t.api.refreshes).toBe(1);
  });

  it('does not count charging already under way at startup', async () => {
    const t = plug(true);
    t.start();
    await t.controller.poll();
    expect(t.api.refreshes).toBe(0);
  });
});

describe('combined doors and hatch lock', () => {
  function car(doors: boolean, hatch: boolean | null, hatchFollows = false) {
    const api = new FakeApi();
    const state = { doors, hatch };
    api.readStatus = async () => ({
      doorsLocked: state.doors, reportedAtMs: 1_000_000_000,
      openings: [{ key: 'trunk:hatch', kind: 'trunk', label: 'Hatch', open: false, locked: state.hatch }],
    });
    api.sendCommand = async (c) => {
      api.sent.push(c);
      if (c === 'lock' || c === 'unlock') {
        state.doors = c === 'lock';
        if (hatchFollows) state.hatch = c === 'lock';
      } else {
        state.hatch = c === 'lockTrunk';
      }
    };
    const events: string[] = [];
    const controller = new VehicleController('VIN', '21MM', api,
      { remoteStart: true, exposeBattery: false, combineLocks: true, autoLock: { afterMs: 0 }, verifyDelaysMs: [0], wakeWaitDelaysMs: [0], now: () => 1_000_000_000, sleep: async () => {} },
      { stateChanged() {}, commandFailed: (c, r) => events.push(`${c}:${r}`) }, noop);
    return { api, controller, state, events };
  }

  it('moves both, skipping the hatch command when the hatch followed or has no lock value', async () => {
    const both = car(true, true);
    await both.controller.command('unlock');
    await both.controller.command('lock');
    expect(both.api.sent).toEqual(['unlock', 'unlockTrunk', 'lock', 'lockTrunk']);
    expect(both.controller.commandPending).toBe(false);
    for (const t of [car(true, true, true), car(true, null)]) {
      await t.controller.command('unlock');
      expect(t.api.sent).toEqual(['unlock']);
    }
  });

  it('reports a hatch that did not lock', async () => {
    const t = car(false, false);
    const send = t.api.sendCommand;
    t.api.sendCommand = async (c) => { if (c === 'lockTrunk') throw new ApiHttpError(500, ''); return send(c); };
    await t.controller.command('lock');
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatch(/^lock:hatch: /);
  });

  it('auto-lock acts on an unlocked hatch', async () => {
    const t = car(true, false);
    await t.controller.poll();
    expect(t.state).toEqual({ doors: true, hatch: true });
  });
});

describe('a lock Toyota shows before the car reports it', () => {
  const at = (locked: boolean, reportedAtMs: number): RemoteStatus => ({ openings: [], doorsLocked: locked, reportedAtMs });
  async function run(next: RemoteStatus, confirming = at(true, 900)) {
    const api = new FakeApi();
    api.statuses = [confirming, next, next];
    const lines: string[] = [];
    const add = (m: string) => { lines.push(m); };
    const controller = new VehicleController('VIN', '21MM', api, { remoteStart: false, exposeBattery: false, now: () => 1000, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, { info: add, warn: add, debug() {} });
    await controller.command('lock');
    lines.length = 0;
    await controller.poll();
    await controller.poll();
    return lines;
  }

  it('is checked once against the next car report', async () => {
    expect(await run(at(true, 1100))).toEqual(["The car's own report confirms the lock."]);
    const reverted = await run(at(false, 1100));
    expect(reverted).toHaveLength(1);
    expect(reverted[0]).toContain("the car's next report says unlocked");
  });

  it('waits while the report is still the old one, and is skipped when the car already reported', async () => {
    expect(await run(at(true, 900))).toEqual([]);
    expect(await run(at(false, 1200), at(true, 1100))).toEqual([]);
  });
});

describe('Identify', () => {
  function car(hazards: boolean, offFailures = 0) {
    const api = new FakeApi();
    const tried: string[] = [];
    api.sendCommand = async (c) => {
      tried.push(c);
      if (c === 'hazardsOff' && offFailures-- > 0) throw new ApiHttpError(503, '');
    };
    const clock = { now: 1_000_000 };
    const controller = new VehicleController('VIN', '21MM', api, { remoteStart: false, exposeBattery: false, hazards, now: () => clock.now, sleep: async () => {} },
      { stateChanged() {}, commandFailed() {} }, noop);
    return { controller, tried, clock };
  }

  it('flashes the hazards once a minute at most, and only with the command', async () => {
    const t = car(true);
    await t.controller.identify();
    await t.controller.identify();
    expect(t.tried).toEqual(['hazardsOn', 'hazardsOff']);
    t.clock.now += 60_000;
    await t.controller.identify();
    expect(t.tried).toHaveLength(4);
    const none = car(false);
    await none.controller.identify();
    expect(none.tried).toEqual([]);
  });

  it('retries turning them off', async () => {
    const t = car(true, 2);
    await t.controller.identify();
    expect(t.tried).toEqual(['hazardsOn', 'hazardsOff', 'hazardsOff', 'hazardsOff']);
  });
});

describe('auto-lock set in HomeKit', () => {
  function car(afterMs?: number) {
    const saved: (number | undefined)[] = [];
    let state: unknown;
    const lines: string[] = [];
    const controller = new VehicleController('VIN', '21MM', new FakeApi(),
      { remoteStart: false, exposeBattery: false, now: () => 5_000_000, sleep: async () => {},
        autoLock: { afterMs, store: { load: () => ({ attempts: 2, evidenceWakes: 3, unlockedSince: 1, lastUserUnlock: 4_000_000 }), save: (s) => { state = structuredClone(s); } }, onSetting: (m) => saved.push(m) } },
      { stateChanged() {}, commandFailed() {} }, { info: (m) => lines.push(m), warn: (m) => lines.push(m), debug() {} });
    return { controller, saved, state: () => state, lines };
  }

  it('rounds to whole minutes within 1 minute and 24 hours, turns off at 0, and saves each change', () => {
    const t = car(10 * 60_000);
    expect(t.controller.autoLockSeconds()).toBe(600);
    expect(t.controller.setAutoLockSeconds(600)).toBe(600);
    expect(t.saved).toEqual([]);
    expect(t.controller.setAutoLockSeconds(170)).toBe(180);
    expect(t.controller.setAutoLockSeconds(5)).toBe(60);
    expect(t.controller.setAutoLockSeconds(10 ** 9)).toBe(86_400);
    expect(t.controller.setAutoLockSeconds(0)).toBe(0);
    expect(t.saved).toEqual([3, 1, 1440, undefined]);
    expect(t.lines.at(-1)).toBe('Auto-lock turned off in HomeKit.');
  });

  it('starts the count again but keeps the grace after a HomeKit unlock', () => {
    const t = car();
    expect(t.controller.autoLockSeconds()).toBe(0);
    t.controller.setAutoLockSeconds(300);
    expect(t.state()).toEqual({ attempts: 0, evidenceWakes: 0, lastUserUnlock: 4_000_000 });
  });
});
