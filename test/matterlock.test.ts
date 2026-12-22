import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANSWER_WITHIN_MS, MATTER_LOCKED, MATTER_UNLOCKED, MatterDoorLock, type MatterApi } from '../src/matterlock';

async function setup(initialSeconds = 600, saved: Record<string, unknown> = {}) {
  const attrs: Record<string, unknown> = {};
  const matter: MatterApi = {
    uuid: { generate: (s) => `uuid-${s}` },
    deviceTypes: { DoorLock: 'DoorLock', ContactSensor: 'ContactSensor', MotionSensor: 'MotionSensor', OnOffOutlet: 'OnOffOutlet', Fan: 'Fan' },
    registerPlatformAccessories: vi.fn(async () => undefined),
    unregisterPlatformAccessories: vi.fn(async () => undefined),
    updateAccessoryState: vi.fn(async (_u: string, _c: string, a: Record<string, unknown>) => void Object.assign(attrs, a)),
    getAccessoryState: vi.fn(async () => ({ ...attrs })),
  };
  let seconds = initialSeconds;
  const controller = {
    command: vi.fn(async (): Promise<string | undefined> => undefined),
    autoLockSeconds: () => seconds,
    setAutoLockSeconds: vi.fn((s: number) => (seconds = s <= 0 ? 0 : Math.round(s / 60) * 60)),
  };
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const lock = new MatterDoorLock(matter, log, { vin: 'JT0000000000ABCDE', name: 'Car Doors', model: 'bZ', combine: true }, () => 1_000_000);
  lock.bind(controller as never);
  Object.assign(attrs, lock.accessory().clusters['doorLock'], saved);
  await lock.start();
  lock.stop();
  return { lock, attrs, controller, set: (s: number) => (seconds = s) };
}

const unlocked = { status: { doorsLocked: false, reportedAtMs: 999_000, openings: [] } } as never;

/** Homebridge's own behavior: the state is set once the handler returns without an error. */
async function homebridgeLocks(t: Awaited<ReturnType<typeof setup>>): Promise<void> {
  await t.lock.accessory().handlers['doorLock']!['lockDoor']!();
  t.attrs['lockState'] = MATTER_LOCKED;
}

describe('Matter door lock', () => {
  afterEach(() => vi.useRealTimers());

  it('fails the command and never shows Locked when the car did not lock', async () => {
    const t = await setup();
    t.lock.stateChanged(unlocked);
    t.controller.command.mockResolvedValue('Toyota refused it');
    await expect(homebridgeLocks(t)).rejects.toThrow('Toyota refused it');
    expect(t.attrs['lockState']).toBe(MATTER_UNLOCKED);
  });

  it('answers a slow command in time, then shows the reported state until the car confirms', async () => {
    vi.useFakeTimers();
    const t = await setup();
    t.lock.stateChanged(unlocked);
    t.controller.command.mockReturnValue(new Promise(() => undefined));
    const done = homebridgeLocks(t);
    await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
    await done;
    await vi.advanceTimersByTimeAsync(300);
    expect(t.attrs['lockState']).toBe(MATTER_UNLOCKED);
  });

  it('corrects a lock state that drifted from the last report', async () => {
    const t = await setup();
    t.lock.stateChanged(unlocked);
    t.attrs['lockState'] = MATTER_LOCKED;
    await t.lock.syncSetting();
    expect(t.attrs['lockState']).toBe(MATTER_UNLOCKED);
  });

  it('does not take an old saved auto-relock time for a change made in Home after a restart', async () => {
    const { lock, attrs, controller } = await setup(600, { autoRelockTime: 900 });
    await lock.syncSetting();
    expect(controller.setAutoLockSeconds).not.toHaveBeenCalled();
    expect(attrs['autoRelockTime']).toBe(600);
  });

  it('applies an auto-relock time written by a controller, rounded to whole minutes', async () => {
    const { lock, attrs, controller } = await setup();
    attrs['autoRelockTime'] = 100;
    await lock.syncSetting();
    expect(controller.setAutoLockSeconds).toHaveBeenCalledWith(100);
    expect(attrs['autoRelockTime']).toBe(120);
  });

  it('shows a change made in Homebridge or the HomeKit lock settings', async () => {
    const { lock, attrs, controller, set } = await setup();
    set(300);
    await lock.syncSetting();
    expect(controller.setAutoLockSeconds).not.toHaveBeenCalled();
    expect(attrs['autoRelockTime']).toBe(300);
  });

  it('reports the combined lock state, and unknown for a missing or stale report', async () => {
    const { lock, attrs } = await setup();
    const status = (locked: boolean, at = 999_000) => ({ status: { doorsLocked: locked, reportedAtMs: at, openings: [{ kind: 'trunk', label: 'Hatch', open: false, locked }] } }) as never;
    lock.stateChanged(status(true));
    expect(attrs['lockState']).toBe(MATTER_LOCKED);
    lock.stateChanged(status(false));
    expect(attrs['lockState']).toBe(MATTER_UNLOCKED);
    lock.stateChanged(status(true, 1_000_000 - 13 * 3600_000));
    expect(attrs['lockState']).toBeNull();
  });

  it('sends lock and unlock to the car', async () => {
    const { lock, controller } = await setup();
    await lock.accessory().handlers['doorLock']!['lockDoor']!();
    expect(controller.command).toHaveBeenCalledWith('lock');
  });
});

describe('the car as one Matter device', () => {
  const HOME = { latitude: 44.5, longitude: -73.2, radiusMeters: 150 };
  const vehicle = { label: 'Car', exposeOpenings: true, exposeBattery: true, chargingCable: true, remoteStart: true, climate: true, combineControl: false, home: HOME, friendlyLabel: (l: string) => l };
  const report = (over: Record<string, unknown> = {}) =>
    ({
      status: {
        doorsLocked: true,
        reportedAtMs: 999_000,
        location: HOME,
        openings: [
          { key: 'hood', kind: 'hood', label: 'Hood', open: true, locked: null },
          { key: 'roof', kind: 'moonroof', label: 'Moonroof', open: null, locked: null },
        ],
      },
      electric: { batteryPercent: 75, charging: false, pluggedIn: false },
      running: false,
      ...over,
    }) as never;

  function car(options: Partial<typeof vehicle> = {}) {
    const clock = { now: 1_000_000 };
    const update = vi.fn<MatterApi['updateAccessoryState']>(async () => undefined);
    const types = { DoorLock: 'DoorLock', ContactSensor: 'ContactSensor', MotionSensor: 'MotionSensor', OnOffOutlet: 'OnOffOutlet', Fan: 'Fan' };
    const matter: MatterApi = {
      uuid: { generate: (s) => s },
      deviceTypes: types,
      registerPlatformAccessories: async () => undefined,
      unregisterPlatformAccessories: async () => undefined,
      updateAccessoryState: update,
      getAccessoryState: async () => ({ lockState: 1, autoRelockTime: 600 }),
    };
    const controller = { command: vi.fn(async (): Promise<string | undefined> => undefined), commandPending: false, autoLockSeconds: () => 600, setAutoLockSeconds: (s: number) => s };
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const lock = new MatterDoorLock(matter, log, { vin: 'JT0000000000ABCDE', name: 'Car', model: 'bZ', combine: true, vehicle: { ...vehicle, ...options } }, () => clock.now);
    lock.bind(controller as never);
    return { lock, update, controller, clock };
  }
  const part = (lock: MatterDoorLock, id: string) => lock.accessory().parts?.find((p) => p.id === id);

  it('carries what the car reported, and leaves out a sensor with no reading', async () => {
    const { lock } = car();
    lock.stateChanged(report());
    await lock.ready();
    expect(lock.accessory().parts?.map((p) => p.id)).toEqual(['opening-hood', 'charging-cable', 'at-home']);
    expect(part(lock, 'opening-hood')?.clusters['booleanState']).toEqual({ stateValue: false });
    expect(part(lock, 'at-home')?.clusters['occupancySensing']).toEqual({ occupancy: { occupied: true } });
    expect(lock.accessory().clusters['powerSource']).toMatchObject({ batPercentRemaining: 150, batChargeLevel: 0, batChargeState: 3 });
  });

  it('keeps a saved sensor the car has not reported yet, unless it is turned off now', () => {
    const saved = { parts: [{ id: 'opening-roof', displayName: 'Car Moonroof', clusters: { booleanState: { stateValue: true } } }, { id: 'charging-cable', clusters: {} }] };
    const { lock } = car({ chargingCable: false });
    lock.restore(saved);
    lock.stateChanged(report());
    expect(part(lock, 'opening-roof')?.displayName).toBe('Car Moonroof');
    expect(part(lock, 'charging-cable')).toBeUndefined();
  });

  it('sends one climate command for a tap that writes both the mode and the speed, and none for its own updates', async () => {
    const { lock, controller } = car();
    lock.stateChanged(report());
    const fan = lock.controlAccessory()!.handlers['fanControl']!;
    await lock.start();
    await fan['fanModeChange']!({ fanMode: 0 });
    expect(controller.command).not.toHaveBeenCalled();
    await fan['percentSettingChange']!({ percentSetting: 100 });
    await fan['fanModeChange']!({ fanMode: 3 });
    expect(controller.command.mock.calls).toEqual([['remoteStart']]);
  });

  it('shows the climate off again when the car refuses to start it', async () => {
    vi.useFakeTimers();
    const { lock, update } = car();
    lock.stateChanged(report());
    const fan = lock.controlAccessory()!.handlers['fanControl']!;
    await lock.start();
    await fan['fanModeChange']!({ fanMode: 3 });
    update.mockClear();
    lock.commandFailed();
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    expect(update).toHaveBeenCalledWith(lock.controlUuid, 'fanControl', expect.objectContaining({ fanMode: 0 }), undefined);
  });

  it('is an on/off Remote Start on a car with an engine', async () => {
    const { lock, controller } = car({ climate: false });
    lock.stateChanged(report());
    expect(lock.controlAccessory()?.deviceType).toBe('OnOffOutlet');
    await lock.controlAccessory()!.handlers['onOff']!['on']!();
    expect(controller.command).toHaveBeenCalledWith('remoteStart');
  });

  it('puts the climate in the car itself when the settings combine them', async () => {
    const { lock, update, controller } = car({ combineControl: true });
    lock.stateChanged(report());
    expect(lock.controlAccessory()).toBeUndefined();
    expect(lock.uuids()).toEqual([lock.uuid]);
    const fan = part(lock, 'climate')!.handlers!['fanControl']!;
    await lock.start();
    lock.stop();
    expect(update).toHaveBeenCalledWith(lock.uuid, 'fanControl', expect.objectContaining({ fanMode: 0 }), 'climate');
    await fan['fanModeChange']!({ fanMode: 3 });
    expect(controller.command).toHaveBeenCalledWith('remoteStart');
  });

  it('shows the lock as unknown when Toyota cannot be reached, and when the last report grows too old', async () => {
    const { lock, update, clock } = car();
    lock.stateChanged(report());
    await lock.start();
    lock.stop();
    lock.setUnavailable(true);
    expect(update).toHaveBeenLastCalledWith(lock.uuid, 'doorLock', { lockState: null });
    lock.setUnavailable(false);
    expect(update).toHaveBeenLastCalledWith(lock.uuid, 'doorLock', { lockState: 1 });
    clock.now += 13 * 3600_000;
    await lock.syncSetting();
    expect(update).toHaveBeenLastCalledWith(lock.uuid, 'doorLock', { lockState: null });
  });
});
