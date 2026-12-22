import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config';

const base = { username: 'a@b.c', password: 'pw', apiKey: 'k' };

describe('parseConfig', () => {
  it('requires username, password and apiKey', () => {
    const r = parseConfig({});
    expect(r.config).toBeUndefined();
    expect(r.errors).toHaveLength(3);
  });
  it('defaults are conservative and optional features are off', () => {
    const c = parseConfig(base).config!;
    expect(c).toMatchObject({ pollIntervalMinutes: 5, exposeOpenings: true, exposeBattery: true, remoteStartEnabled: false });
  });
  it('never polls faster than 5 minutes', () => {
    const r = parseConfig({ ...base, pollIntervalMinutes: 1 });
    expect(r.config?.pollIntervalMinutes).toBe(5);
    expect(r.warnings).toHaveLength(1);
    expect(parseConfig({ ...base, pollIntervalMinutes: 15 }).config?.pollIntervalMinutes).toBe(15);
  });
  it('vehicle wake is opt-in and off by default, with a minimum interval when set', () => {
    // Off by default: no stale-report wake and no Home app wake until opted in.
    expect(parseConfig(base).config?.staleReportHours).toBe(0);
    expect(parseConfig(base).config).toMatchObject({ doorCheckOnCharge: false, combineLocks: true, homekitAccessory: true });
    expect(parseConfig({ ...base, doorCheckOnCharge: true, combineLocks: false }).config).toMatchObject({ doorCheckOnCharge: true, combineLocks: false });
    expect(parseConfig(base).config?.wakeOnHomeAppOpen).toBe(false);
    // Opting in below the minimum is clamped to the minimum (protects the 12 V battery and rate limits).
    const r = parseConfig({ ...base, staleReportHours: 1 });
    expect(r.config?.staleReportHours).toBe(3);
    expect(r.warnings.join(' ')).toContain('staleReportHours');
    expect(parseConfig({ ...base, staleReportHours: 0 }).config?.staleReportHours).toBe(0);
    expect(parseConfig({ ...base, staleReportHours: 6 }).config?.staleReportHours).toBe(6);
    // An invalid value falls back to off, not to waking.
    const invalid = parseConfig({ ...base, staleReportHours: 'soon' });
    expect(invalid.config?.staleReportHours).toBe(0);
    expect(invalid.warnings.join(' ')).toContain('staleReportHours');
    expect(parseConfig({ ...base, wakeOnHomeAppOpen: true }).config?.wakeOnHomeAppOpen).toBe(true);
    expect(parseConfig({ ...base, wakeOnHomeAppOpen: false }).config?.wakeOnHomeAppOpen).toBe(false);
    expect(parseConfig(base).config?.autoLockMinutes).toBeUndefined();
    expect(parseConfig({ ...base, autoLock: { enabled: true } }).config?.autoLockMinutes).toBe(10);
    expect(parseConfig({ ...base, autoLock: { enabled: true, afterMinutes: 5 } }).config?.autoLockMinutes).toBe(5);
    expect(parseConfig({ ...base, autoLock: { enabled: false, afterMinutes: 5 } }).config?.autoLockMinutes).toBeUndefined();
  });
  it('remote start is opt-in', () => {
    expect(parseConfig({ ...base, remoteStart: { enabled: true } }).config?.remoteStartEnabled).toBe(true);
    expect(parseConfig({ ...base, remoteStart: {} }).config?.remoteStartEnabled).toBe(false);
  });
  it('reads how Climate and Matter are shown, and falls back on a value it does not know', () => {
    expect(parseConfig(base).config).toMatchObject({ remoteStartStyle: 'auto', matterSensors: true, matterClimate: 'separate' });
    const set = parseConfig({ ...base, remoteStart: { style: 'switch' }, matter: { sensors: false, climate: 'combined' } });
    expect(set.config).toMatchObject({ remoteStartStyle: 'switch', matterSensors: false, matterClimate: 'combined' });
    const wrong = parseConfig({ ...base, matter: { climate: 'both' } });
    expect(wrong.config?.matterClimate).toBe('separate');
    expect(wrong.warnings).toHaveLength(1);
  });

  it('prepares the vehicle before Remote Start unless told not to', () => {
    expect(parseConfig({ ...base, remoteStart: { enabled: true } }).config?.remoteStartPrepare).toBe(true);
    expect(parseConfig(base).config?.remoteStartPrepare).toBe(true);
    expect(parseConfig({ ...base, remoteStart: { enabled: true, prepare: false } }).config?.remoteStartPrepare).toBe(false);
  });
  it('validates generation and normalizes VIN', () => {
    expect(parseConfig({ ...base, generation: 'bogus' }).errors).toHaveLength(1);
    const c = parseConfig({ ...base, generation: '24mm', vin: ' abc ' }).config!;
    expect(c.generation).toBe('24MM');
    expect(c.vin).toBe('ABC');
  });
});
