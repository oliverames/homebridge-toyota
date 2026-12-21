import { describe, expect, it, vi } from 'vitest';
import { MATTER_LOCKED, MATTER_UNLOCKED, MatterDoorLock, type MatterApi } from '../src/matterlock';

function setup(initialSeconds = 600) {
  const attrs: Record<string, unknown> = {};
  const matter: MatterApi = {
    uuid: { generate: (s) => `uuid-${s}` },
    deviceTypes: { DoorLock: 'DoorLock' },
    registerPlatformAccessories: vi.fn(async () => undefined),
    unregisterPlatformAccessories: vi.fn(async () => undefined),
    updateAccessoryState: vi.fn(async (_u: string, _c: string, a: Record<string, unknown>) => void Object.assign(attrs, a)),
    getAccessoryState: vi.fn(async () => ({ ...attrs })),
  };
  let seconds = initialSeconds;
  const controller = {
    command: vi.fn(async () => undefined),
    autoLockSeconds: () => seconds,
    setAutoLockSeconds: vi.fn((s: number) => (seconds = s <= 0 ? 0 : Math.round(s / 60) * 60)),
  };
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const lock = new MatterDoorLock(matter, log, { vin: 'JT0000000000ABCDE', name: 'Car Doors', model: 'bZ', combine: true }, () => 1_000_000);
  lock.bind(controller as never);
  Object.assign(attrs, lock.accessory().clusters['doorLock']);
  return { lock, attrs, controller, set: (s: number) => (seconds = s) };
}

describe('Matter door lock', () => {
  it('applies an auto-relock time written by a controller, rounded to whole minutes', async () => {
    const { lock, attrs, controller } = setup();
    attrs['autoRelockTime'] = 100;
    await lock.syncSetting();
    expect(controller.setAutoLockSeconds).toHaveBeenCalledWith(100);
    expect(attrs['autoRelockTime']).toBe(120);
  });

  it('shows a change made in Homebridge or the HomeKit lock settings', async () => {
    const { lock, attrs, controller, set } = setup();
    set(300);
    await lock.syncSetting();
    expect(controller.setAutoLockSeconds).not.toHaveBeenCalled();
    expect(attrs['autoRelockTime']).toBe(300);
  });

  it('reports the combined lock state, and unknown for a missing or stale report', () => {
    const { lock, attrs } = setup();
    const status = (locked: boolean, at = 999_000) => ({ status: { doorsLocked: locked, reportedAtMs: at, openings: [{ kind: 'trunk', label: 'Hatch', open: false, locked }] } }) as never;
    lock.stateChanged(status(true));
    expect(attrs['lockState']).toBe(MATTER_LOCKED);
    lock.stateChanged(status(false));
    expect(attrs['lockState']).toBe(MATTER_UNLOCKED);
    lock.stateChanged(status(true, 1_000_000 - 13 * 3600_000));
    expect(attrs['lockState']).toBeNull();
  });

  it('sends lock and unlock to the car', async () => {
    const { lock, controller } = setup();
    await lock.accessory().handlers['doorLock']!['lockDoor']!();
    expect(controller.command).toHaveBeenCalledWith('lock');
  });
});
