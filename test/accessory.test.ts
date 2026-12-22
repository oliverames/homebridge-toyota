import { describe, expect, it, vi } from 'vitest';
import { HomebridgeAPI } from 'homebridge/lib/api';
import type { API, Logging } from 'homebridge';
import { describeLockReport, STALE_DISPLAY_MS, VehicleAccessory } from '../src/accessory';
import type { SignalCommand, VehicleApi, VehicleCommand } from '../src/api';
import { VehicleController } from '../src/controller';
import type { RemoteStatus, VehicleSummary } from '../src/parse';

const log = { info() {}, warn() {}, error() {}, debug() {}, log() {}, success() {} } as unknown as Logging;
const vehicle: VehicleSummary = { vin: 'TESTVIN0000000001', displayName: 'Test', modelName: 'bZ Woodland', modelYear: '2026', capabilities: [], subscriptions: [], record: {} };

const status = (locked: boolean | null, open = false): RemoteStatus => ({
  doorsLocked: locked,
  openings: [
    { key: 'door:driver-side-door', kind: 'door', label: 'Driver Side Door', open, locked },
    { key: 'trunk:rear-hatch', kind: 'trunk', label: 'Rear Hatch', open: null, locked: null },
  ],
});

function build(opts: { remoteStart?: boolean; exposeOpenings?: boolean; exposeBattery?: boolean; prepare?: boolean } = {}) {
  const api = new HomebridgeAPI() as unknown as API;
  const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('x'));
  const view = new VehicleAccessory(api, log, accessory, vehicle, {
    exposeOpenings: opts.exposeOpenings ?? true,
    exposeBattery: opts.exposeBattery ?? true,
    remoteStart: opts.remoteStart ?? false,
  });
  const sent: (VehicleCommand | SignalCommand)[] = [];
  let reads = [status(true)];
  const fake: VehicleApi = {
    listVehicles: async () => [],
    readStatus: async () => reads.shift() ?? status(false),
    readElectric: async () => ({}),
    readRunning: async () => true,
    sendCommand: async (c) => { sent.push(c); },
    requestRefresh: async () => {}, requestElectricRefresh: async () => {},
    readTelemetry: async () => ({}),
  };
  const controller = new VehicleController('V', '21MM', fake, { remoteStart: !!opts.remoteStart, exposeBattery: true, prepare: opts.prepare ? { closeWindows: true, closeMoonroof: true, lockTrunk: true } : undefined, verifyDelaysMs: [0], wakeWaitDelaysMs: [0], sleep: async () => {} }, view, log);
  view.attach(controller);
  return { api, accessory, view, sent, setReads: (r: RemoteStatus[]) => { reads = r; } };
}

describe('VehicleAccessory with real HAP services', () => {
  it('exposes only a lock until the vehicle reports more', () => {
    const { api, accessory } = build();
    const types = accessory.services.map((s) => s.UUID);
    expect(types).toContain(api.hap.Service.LockMechanism.UUID);
    expect(types).not.toContain(api.hap.Service.Switch.UUID);
    expect(types).not.toContain(api.hap.Service.Battery.UUID);
    expect(accessory.getService(api.hap.Service.LockMechanism)!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(3);
  });

  it('maps reported lock, openings and battery to native services', () => {
    const { api, accessory, view } = build();
    const { Service: S, Characteristic: C } = api.hap;
    view.stateChanged({ status: status(true, true), electric: { batteryPercent: 18, charging: true } });
    const lock = accessory.getService(S.LockMechanism)!;
    expect(lock.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.SECURED);
    const door = accessory.getServiceById(S.ContactSensor, 'door:driver-side-door')!;
    expect(door.getCharacteristic(C.ContactSensorState).value).toBe(C.ContactSensorState.CONTACT_NOT_DETECTED);
    expect(accessory.getServiceById(S.ContactSensor, 'trunk:rear-hatch')).toBeUndefined();
    const battery = accessory.getService(S.Battery)!;
    expect(battery.getCharacteristic(C.BatteryLevel).value).toBe(18);
    expect(battery.getCharacteristic(C.StatusLowBattery).value).toBe(1);
    expect(battery.getCharacteristic(C.ChargingState).value).toBe(1);
  });

  it('reports unknown lock state honestly', () => {
    const { api, accessory, view } = build();
    view.stateChanged({ status: status(null) });
    expect(accessory.getService(api.hap.Service.LockMechanism)!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(3);
  });

  it('logs each change in the reported lock state once, with the report time and the doors behind an unknown', () => {
    const lines: string[] = [];
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('y'));
    const logging = { ...log, info: (m: string) => lines.push(m) } as unknown as Logging;
    const view = new VehicleAccessory(api, logging, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false });
    view.stateChanged({ status: { ...status(true), reportedAt: '2026-11-26T22:55:20Z' } });
    view.stateChanged({ status: status(true) });
    view.stateChanged({ status: status(null) });
    expect(lines[0]).toBe('The vehicle reports: Driver Side Door (closed, locked); Rear Hatch (no position, no lock value).');
    expect(lines.slice(1)).toEqual([
      'Doors reported locked (Toyota report from 2026-11-26T22:55:20Z).',
      'Doors reported unknown (Toyota gave no report time). Driver Side Door: no lock value.',
    ]);
    expect(describeLockReport({ doorsLocked: null, openings: [] })).toContain('listed no doors');
  });

  it('omits sensors and battery when disabled', () => {
    const { api, accessory, view } = build({ exposeOpenings: false, exposeBattery: false });
    view.stateChanged({ status: status(true), electric: { batteryPercent: 50 } });
    expect(accessory.getService(api.hap.Service.Battery)).toBeUndefined();
    expect(accessory.services.some((s) => s.UUID === api.hap.Service.ContactSensor.UUID)).toBe(false);
  });

  it('a lock request runs the command in the background and settles on the reported state', async () => {
    const { api, accessory, sent, setReads } = build();
    const { Service: S, Characteristic: C } = api.hap;
    const lock = accessory.getService(S.LockMechanism)!;
    setReads([status(false), status(false)]);
    const target = lock.getCharacteristic(C.LockTargetState);
    target.handleSetRequest(C.LockTargetState.UNSECURED);
    await vi.waitFor(() => expect(sent).toEqual(['unlock']));
    await vi.waitFor(() => expect(lock.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.UNSECURED));
    expect(target.value).toBe(C.LockTargetState.UNSECURED);
  });

  it('an unconfirmed command returns the target to the reported state', async () => {
    const { api, accessory, setReads } = build();
    const { Service: S, Characteristic: C } = api.hap;
    const lock = accessory.getService(S.LockMechanism)!;
    setReads([status(true), status(true)]);
    const target = lock.getCharacteristic(C.LockTargetState);
    target.handleSetRequest(C.LockTargetState.UNSECURED);
    await vi.waitFor(() => expect(target.value).toBe(C.LockTargetState.SECURED));
  });

  it('remote start switch exists only when enabled', () => {
    const on = build({ remoteStart: true });
    expect(on.accessory.getServiceById(on.api.hap.Service.Switch, 'remote-start')).toBeDefined();
    const off = build();
    expect(off.accessory.getServiceById(off.api.hap.Service.Switch, 'remote-start')).toBeUndefined();
  });

  it('is a fan named Climate on an electric car, in place of a saved Remote Start switch', () => {
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('x'));
    const { Service: S } = api.hap;
    accessory.addService(S.Switch, 'Remote Start', 'remote-start');
    new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: true, exposeBattery: true, remoteStart: true, climate: true });
    expect(accessory.getServiceById(S.Switch, 'remote-start')).toBeUndefined();
    expect(accessory.getServiceById(S.Fan, 'climate')?.getCharacteristic(api.hap.Characteristic.ConfiguredName).value).toBe('Test Climate');
  });

  it('a Remote Start refused because a door is open sends nothing and returns the switch to off', async () => {
    const { api, accessory, sent, setReads } = build({ remoteStart: true, prepare: true });
    const { Service: S, Characteristic: C } = api.hap;
    const power = accessory.getServiceById(S.Switch, 'remote-start')!.getCharacteristic(C.On);
    setReads([status(true, true)]);
    power.handleSetRequest(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(power.value).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('freshness and the hatch lock', () => {
  const NOW = Date.parse('2026-11-27T22:00:00Z');
  const withHatch = (hatch: boolean | null, ageMs = 0): RemoteStatus => ({
    doorsLocked: true,
    reportedAt: 't',
    reportedAtMs: NOW - ageMs,
    openings: [
      { key: 'door:door', kind: 'door', label: 'Door', open: false, locked: true },
      { key: 'trunk:hatch', kind: 'trunk', label: 'Hatch', open: false, locked: hatch },
    ],
  });
  function make(hatchLock: boolean) {
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate(`h${hatchLock}`));
    const view = new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false, hatchLock, now: () => NOW });
    const hatch = () => accessory.getServiceById(api.hap.Service.LockMechanism, 'hatch-lock');
    const doors = () => accessory.services.find((x) => x.UUID === api.hap.Service.LockMechanism.UUID && !x.subtype)!;
    return { api, view, hatch, doors };
  }

  it('shows the doors as unknown once the report is too old to trust', () => {
    const { api, view, doors } = make(false);
    view.stateChanged({ status: withHatch(null, STALE_DISPLAY_MS - 60_000) });
    expect(doors().getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(1);
    view.stateChanged({ status: withHatch(null, STALE_DISPLAY_MS + 60_000) });
    expect(doors().getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(3);
  });

  it('adds a Hatch lock only when the vehicle has the command and reports a hatch lock value', () => {
    const none = make(true);
    none.view.stateChanged({ status: withHatch(null) });
    expect(none.hatch()).toBeUndefined();
    const noCommand = make(false);
    noCommand.view.stateChanged({ status: withHatch(true) });
    expect(noCommand.hatch()).toBeUndefined();
    const { api, view, hatch } = make(true);
    view.stateChanged({ status: withHatch(false) });
    expect(hatch()!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(0);
    view.stateChanged({ status: withHatch(true) });
    expect(hatch()!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(1);
    view.stateChanged({ status: withHatch(null) });
    expect(hatch()!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(3);
  });

  it('combineLocks shows one lock, unlocked when the hatch is, and removes a cached Hatch lock', () => {
    const api = new HomebridgeAPI() as unknown as API;
    const { LockMechanism } = api.hap.Service;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('combined'));
    accessory.addService(LockMechanism, 'Doors');
    accessory.addService(LockMechanism, 'Hatch', 'hatch-lock');
    const view = new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false, hatchLock: true, combineLocks: true, now: () => NOW });
    const state = () => {
      const locks = accessory.services.filter((x) => x.UUID === LockMechanism.UUID);
      expect(locks).toHaveLength(1);
      return locks[0]!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value;
    };
    view.stateChanged({ status: withHatch(false) });
    expect(state()).toBe(0);
    view.stateChanged({ status: withHatch(true) });
    expect(state()).toBe(1);
    view.stateChanged({ status: withHatch(null) });
    expect(state()).toBe(1);
  });

  it('the Hatch lock sends trunk-lock and trunk-unlock', async () => {
    const { api, view, hatch } = make(true);
    const sent: (VehicleCommand | SignalCommand)[] = [];
    const controller = new VehicleController('V', '21MM', {
      listVehicles: async () => [], readElectric: async () => ({}), readRunning: async () => false, requestRefresh: async () => {}, requestElectricRefresh: async () => {}, readTelemetry: async () => ({}),
      readStatus: async () => withHatch(sent.at(-1) === 'unlockTrunk' ? false : true),
      sendCommand: async (c) => { sent.push(c); },
    }, { remoteStart: false, exposeBattery: false, verifyDelaysMs: [0], wakeWaitDelaysMs: [0], sleep: async () => {} }, view, log);
    view.attach(controller);
    view.stateChanged({ status: withHatch(true) });
    const target = hatch()!.getCharacteristic(api.hap.Characteristic.LockTargetState);
    await target.handleSetRequest(0);
    await vi.waitFor(() => expect(sent).toEqual(['unlockTrunk']));
    await vi.waitFor(() => expect(hatch()!.getCharacteristic(api.hap.Characteristic.LockCurrentState).value).toBe(0));
  });
});

describe('names, metadata and availability', () => {
  function make() {
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Odysseus', api.hap.uuid.generate('names'));
    const car = { ...vehicle, displayName: 'Odysseus' };
    const view = new VehicleAccessory(api, log, accessory, car, { exposeOpenings: true, exposeBattery: true, remoteStart: true });
    return { api, accessory, view, car };
  }
  const configured = (api: API, s: { getCharacteristic: (c: never) => { value: unknown } }) =>
    s.getCharacteristic(api.hap.Characteristic.ConfiguredName as never).value;

  it('prefixes every name with the vehicle name, for Siri and to avoid clashing with house sensors', () => {
    const { api, accessory, view } = make();
    const { Service: S } = api.hap;
    view.stateChanged({ status: status(true), electric: { batteryPercent: 50 } });
    const doors = accessory.services.find((s) => s.UUID === S.LockMechanism.UUID && !s.subtype)!;
    expect(configured(api, doors)).toBe('Odysseus Doors');
    expect(doors.isPrimaryService).toBe(true);
    expect(configured(api, accessory.getServiceById(S.Switch, 'remote-start')!)).toBe('Odysseus Remote Start');
    expect(configured(api, accessory.getServiceById(S.ContactSensor, 'door:driver-side-door')!)).toBe('Odysseus Driver Side Door');
    expect(configured(api, accessory.getService(S.Battery)!)).toBe('Odysseus EV Battery');
    expect(accessory.getService(S.AccessoryInformation)!.getCharacteristic(api.hap.Characteristic.FirmwareRevision).value).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('never overwrites a name set in the Home app', () => {
    const { api, accessory, car } = make();
    const { Service: S, Characteristic: C } = api.hap;
    const doors = accessory.services.find((s) => s.UUID === S.LockMechanism.UUID && !s.subtype)!;
    doors.setCharacteristic(C.ConfiguredName, 'Car Locks');
    new VehicleAccessory(api, log, accessory, car, { exposeOpenings: true, exposeBattery: true, remoteStart: true });
    expect(configured(api, doors)).toBe('Car Locks');
  });

  it('answers No Response while Toyota sign-in needs attention, and recovers', async () => {
    const { api, accessory, view } = make();
    const doors = accessory.services.find((s) => s.UUID === api.hap.Service.LockMechanism.UUID && !s.subtype)!;
    const current = doors.getCharacteristic(api.hap.Characteristic.LockCurrentState);
    view.setUnavailable(true);
    await expect(current.handleGetRequest()).rejects.toBeDefined();
    view.setUnavailable(false);
    await expect(current.handleGetRequest()).resolves.toBeDefined();
  });

  it('flags contact sensors whose report is too old to trust', () => {
    const { api, accessory, view } = make();
    const { Service: S, Characteristic: C } = api.hap;
    view.stateChanged({ status: { ...status(true), reportedAtMs: Date.now() - STALE_DISPLAY_MS - 60_000 } });
    const door = accessory.getServiceById(S.ContactSensor, 'door:driver-side-door')!;
    expect(door.getCharacteristic(C.StatusFault).value).toBe(C.StatusFault.GENERAL_FAULT);
    view.stateChanged({ status: { ...status(true), reportedAtMs: Date.now() } });
    expect(door.getCharacteristic(C.StatusFault).value).toBe(C.StatusFault.NO_FAULT);
  });
});

describe('charging cable and Identify', () => {
  const make = (chargingCable: boolean) => {
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('cable'));
    const lines: string[] = [];
    const logging = { ...log, info: (m: string) => lines.push(m) } as unknown as Logging;
    const view = new VehicleAccessory(api, logging, accessory, vehicle, { exposeOpenings: false, exposeBattery: true, remoteStart: false, chargingCable });
    const cable = () => accessory.getServiceById(api.hap.Service.ContactSensor, 'charging-cable');
    const contact = () => cable()?.getCharacteristic(api.hap.Characteristic.ContactSensorState).value;
    return { api, accessory, view, lines, cable, contact };
  };

  it('is closed while plugged in, open when unplugged, and unchanged on an unknown code', () => {
    const t = make(true);
    t.view.stateChanged({ electric: { batteryPercent: 50 } });
    expect(t.cable()).toBeUndefined();
    t.view.stateChanged({ electric: { batteryPercent: 50, plugCode: 45, pluggedIn: true } });
    expect(t.contact()).toBe(0);
    t.view.stateChanged({ electric: { batteryPercent: 50, plugCode: 12, pluggedIn: false } });
    expect(t.contact()).toBe(1);
    t.view.stateChanged({ electric: { batteryPercent: 50, plugCode: 99 } });
    t.view.stateChanged({ electric: { batteryPercent: 50, plugCode: 99 } });
    expect(t.contact()).toBe(1);
    expect(t.lines.filter((l) => l.includes('does not know (99)'))).toHaveLength(1);
  });

  it('survives a restart with openings off, and is removed when turned off', () => {
    const t = make(true);
    t.view.stateChanged({ electric: { plugCode: 40, pluggedIn: true } });
    const base = { exposeOpenings: false, exposeBattery: true, remoteStart: false };
    new VehicleAccessory(t.api, log, t.accessory, vehicle, { ...base, chargingCable: true });
    expect(t.cable()).toBeDefined();
    new VehicleAccessory(t.api, log, t.accessory, vehicle, { ...base, chargingCable: false });
    expect(t.cable()).toBeUndefined();
  });

  it('passes HomeKit Identify to the controller', () => {
    const t = make(true);
    const identify = vi.fn(async () => {});
    t.view.attach({ identify } as unknown as VehicleController);
    t.accessory._associatedHAPAccessory.emit('identify', true, () => {});
    expect(identify).toHaveBeenCalledOnce();
  });
});

describe('HomeKit auto-lock timeout', () => {
  it('reads and writes the controller, linked to the lock, and corrects a rounded value', async () => {
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('autolock'));
    const view = new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false });
    let seconds = 600;
    view.attach({ autoLockSeconds: () => seconds, setAutoLockSeconds: (s: number) => (seconds = Math.round(s / 60) * 60) } as unknown as VehicleController);
    const service = accessory.getService(api.hap.Service.LockManagement)!;
    const timeout = service.getCharacteristic(api.hap.Characteristic.LockManagementAutoSecurityTimeout);
    expect(await timeout.handleGetRequest()).toBe(600);
    await timeout.handleSetRequest(170);
    await new Promise((r) => setImmediate(r));
    expect(seconds).toBe(180);
    expect(timeout.value).toBe(180);
    const doors = accessory.services.find((s) => s.UUID === api.hap.Service.LockMechanism.UUID)!;
    expect(doors.linkedServices).toContain(service);
    new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false });
    expect(accessory.services.filter((s) => s.UUID === api.hap.Service.LockManagement.UUID)).toHaveLength(1);
  });
});
