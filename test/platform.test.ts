import { describe, expect, it } from 'vitest';
import { HomebridgeAPI } from 'homebridge/lib/api';
import type { API, Logging, PlatformConfig } from 'homebridge';
import { effectiveAutoLockMinutes, isAutoLockSetting, ToyotaPlatform } from '../src/platform';

const log = { info() {}, warn() {}, error() {}, debug() {}, log() {}, success() {} } as unknown as Logging;

describe('cached accessories before Toyota answers', () => {
  it('a restored lock or switch answers No Response to writes instead of silently dropping them', async () => {
    const api = new HomebridgeAPI() as unknown as API;
    const platform = new ToyotaPlatform(log, { platform: 'Toyota', username: 'u@example.com', password: 'p', apiKey: 'k' } as PlatformConfig, api);
    const accessory = new api.platformAccessory('Odysseus', api.hap.uuid.generate('cached'));
    const lock = accessory.addService(api.hap.Service.LockMechanism, 'Doors');
    const remote = accessory.addService(api.hap.Service.Switch, 'Remote Start', 'remote-start');
    platform.configureAccessory(accessory);
    await expect(lock.getCharacteristic(api.hap.Characteristic.LockTargetState).handleSetRequest(0)).rejects.toBeDefined();
    await expect(remote.getCharacteristic(api.hap.Characteristic.On).handleSetRequest(true)).rejects.toBeDefined();
  });
});

describe('auto-lock setting saved from HomeKit', () => {
  it('applies only while the Homebridge setting is unchanged', () => {
    expect(effectiveAutoLockMinutes(undefined, 10)).toBe(10);
    expect(effectiveAutoLockMinutes({ minutes: 3, configMinutes: 10 }, 10)).toBe(3);
    expect(effectiveAutoLockMinutes({ minutes: null, configMinutes: 10 }, 10)).toBeUndefined();
    expect(effectiveAutoLockMinutes({ minutes: 3, configMinutes: null }, undefined)).toBe(3);
    expect(effectiveAutoLockMinutes({ minutes: 3, configMinutes: 10 }, 20)).toBe(20);
    expect(effectiveAutoLockMinutes({ minutes: 3, configMinutes: 10 }, undefined)).toBeUndefined();
    expect([{ minutes: 0, configMinutes: 10 }, { minutes: 3 }, null].map(isAutoLockSetting)).toEqual([false, false, false]);
  });
});
