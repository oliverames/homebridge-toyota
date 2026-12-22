import type { API, Characteristic, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge';
import { PLUGIN_VERSION } from './settings';
import type { VehicleCommand } from './api';
import type { ControllerListener, VehicleController, VehicleState } from './controller';
import { distanceMeters, type ElectricStatus, type RemoteStatus, type VehicleSummary } from './parse';
import { redact } from './redact';
import {
  allLocked,
  batteryState,
  contactState,
  hatchLocked,
  LOCK_SECURED,
  LOCK_UNKNOWN,
  LOCK_UNSECURED,
  lockCurrentState,
  lockTargetState,
} from './state';

export interface AccessoryOptions {
  exposeOpenings: boolean;
  exposeBattery: boolean;
  remoteStart: boolean;
  /** An electric car's remote start only runs the climate, so it is a fan named Climate instead of a switch. */
  climate?: boolean;
  hatchLock?: boolean;
  /** One lock for the doors and the hatch instead of two. */
  combineLocks?: boolean;
  /** Contact sensor for the charging cable, once the vehicle reports it. */
  chargingCable?: boolean;
  name?: string;
  home?: { latitude: number; longitude: number; radiusMeters: number };
  now?: () => number;
}

const REMOTE_START_SUBTYPE = 'remote-start';
const CLIMATE_SUBTYPE = 'climate';
const AT_HOME_SUBTYPE = 'at-home';
const CABLE_SUBTYPE = 'charging-cable';
export const JAMMED_MAX_MS = 60 * 60 * 1000;

const FRIENDLY_LABELS: Record<string, string> = { Door: 'Front Doors', 'Rear Door': 'Rear Doors', Window: 'Windows' };
export function friendlyLabel(label: string): string {
  return FRIENDLY_LABELS[label] ?? label;
}
const HATCH_LOCK_SUBTYPE = 'hatch-lock';
export const STALE_DISPLAY_MS = 12 * 60 * 60 * 1000;

export class VehicleAccessory implements ControllerListener {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private controller?: VehicleController;
  private readonly lock: Service;
  private remoteSwitch?: Service;
  private reportedLock = LOCK_UNKNOWN;
  private reportedRunning = false;
  private hatch?: Service;
  private atHome?: Service;
  private loggedAtHome?: boolean;
  private jammedAt?: number;
  private reportedHatch = LOCK_UNKNOWN;
  private openingsLogged = false;
  private readonly openingStates = new Map<string, boolean>();
  private loggedCharging?: boolean;
  private loggedPluggedIn?: boolean;
  private readonly loggedPlugCodes = new Set<number>();
  private loggedRunning?: boolean;
  private readonly now: () => number;
  private unavailable = false;
  private readonly prefix: string;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    vehicle: VehicleSummary,
    private readonly options: AccessoryOptions,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.now = options.now ?? Date.now;
    this.prefix = (options.name || vehicle.nickname || accessory.displayName || vehicle.displayName).trim();
    const { Service: S, Characteristic: C } = this;

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Toyota')
      .setCharacteristic(C.Model, [vehicle.modelYear, vehicle.modelName].filter(Boolean).join(' ') || 'Vehicle')
      .setCharacteristic(C.SerialNumber, vehicle.vin)
      .setCharacteristic(C.FirmwareRevision, PLUGIN_VERSION);

    this.lock =
      accessory.services.find((s) => s.UUID === S.LockMechanism.UUID && !s.subtype) ?? accessory.addService(S.LockMechanism, 'Doors');
    this.name(this.lock, 'Doors');
    this.lock.setPrimaryService(true);
    this.lock.getCharacteristic(C.LockCurrentState).onGet(() => {
      this.ensureAvailable();
      this.controller?.noteInterest();
      return this.jammedAt !== undefined ? this.Characteristic.LockCurrentState.JAMMED : this.reportedLock;
    });
    this.lock
      .getCharacteristic(C.LockTargetState)
      .onGet(() => (this.reportedLock === LOCK_UNSECURED ? LOCK_UNSECURED : LOCK_SECURED))
      .onSet((value) => {
        this.ensureAvailable();
        this.setLockTarget(value);
      });
    this.lock.updateCharacteristic(C.LockCurrentState, this.reportedLock);
    this.configureLockManagement();

    this.configureRemoteStart();
    const cachedHatch = accessory.getServiceById(S.LockMechanism, HATCH_LOCK_SUBTYPE);
    if (cachedHatch && options.hatchLock && !options.combineLocks) {
      this.configureHatch(cachedHatch);
    } else if (cachedHatch) {
      accessory.removeService(cachedHatch);
    }
    const cachedHome = accessory.getServiceById(S.OccupancySensor, AT_HOME_SUBTYPE);
    if (cachedHome && !options.home) {
      accessory.removeService(cachedHome);
    } else if (cachedHome) {
      this.atHome = cachedHome;
    }
    if (!options.exposeOpenings) {
      this.removeAll(S.ContactSensor.UUID, CABLE_SUBTYPE);
    }
    const cachedCable = accessory.getServiceById(S.ContactSensor, CABLE_SUBTYPE);
    if (cachedCable && !options.chargingCable) {
      accessory.removeService(cachedCable);
    }
    accessory.on('identify', () => {
      void this.controller?.identify().catch((error: unknown) => {
        this.log.error(`Unexpected error identifying the vehicle: ${redact(String(error))}`);
      });
    });
    if (!options.exposeBattery) {
      this.removeAll(S.Battery.UUID);
    }
  }

  attach(controller: VehicleController): void {
    this.controller = controller;
  }

  private name(service: Service, label: string): void {
    const { Characteristic: C } = this;
    const full = this.prefix && !label.toLowerCase().startsWith(this.prefix.toLowerCase()) ? `${this.prefix} ${label}` : label;
    service.setCharacteristic(C.Name, full);
    if (!service.testCharacteristic(C.ConfiguredName)) {
      service.addOptionalCharacteristic(C.ConfiguredName);
    }
    const context = this.accessory.context as { toyotaNames?: Record<string, string> };
    context.toyotaNames ??= {};
    const key = service.subtype ?? service.UUID;
    const current = service.getCharacteristic(C.ConfiguredName).value;
    const ours = typeof current !== 'string' || current.trim() === '' || current === context.toyotaNames[key];
    if (ours && current !== full) {
      service.setCharacteristic(C.ConfiguredName, full);
    }
    if (ours) {
      context.toyotaNames[key] = full;
    }
  }

  setUnavailable(unavailable: boolean): void {
    if (unavailable !== this.unavailable) {
      this.log.info(unavailable ? 'HomeKit shows the vehicle as not responding until you sign in to Toyota again.' : 'HomeKit shows the vehicle again.');
    }
    this.unavailable = unavailable;
  }

  private ensureAvailable(): void {
    if (this.unavailable) {
      this.log.debug('HomeKit request answered No Response: Toyota sign-in needs attention.');
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private removeAll(uuid: string, exceptSubtype?: string): void {
    for (const service of this.accessory.services.filter((s) => s.UUID === uuid && (!exceptSubtype || s.subtype !== exceptSubtype))) {
      this.accessory.removeService(service);
    }
  }

  // HomeKit's own auto-lock timeout, in seconds; 0 is off.
  private configureLockManagement(): void {
    const { Service: S, Characteristic: C } = this;
    const service = this.accessory.getService(S.LockManagement) ?? this.accessory.addService(S.LockManagement, 'Auto-Lock');
    service.getCharacteristic(C.Version).updateValue('1.0');
    // Required by HomeKit; the car has no lock settings to change through it.
    service.getCharacteristic(C.LockControlPoint).onSet(() => undefined);
    if (!service.testCharacteristic(C.LockManagementAutoSecurityTimeout)) {
      service.addOptionalCharacteristic(C.LockManagementAutoSecurityTimeout);
    }
    service
      .getCharacteristic(C.LockManagementAutoSecurityTimeout)
      .setProps({ minValue: 0, maxValue: 24 * 60 * 60 })
      .onGet(() => this.controller?.autoLockSeconds() ?? 0)
      .onSet((value) => {
        this.ensureAvailable();
        const applied = this.controller?.setAutoLockSeconds(Number(value));
        if (applied !== undefined && applied !== Number(value)) {
          setImmediate(() => service.updateCharacteristic(C.LockManagementAutoSecurityTimeout, applied));
        }
      });
    if (!this.lock.linkedServices.includes(service)) {
      this.lock.addLinkedService(service);
    }
  }

  private configureRemoteStart(): void {
    const { Service: S, Characteristic: C } = this;
    const { type, subtype, label } = this.options.climate
      ? { type: S.Fan, subtype: CLIMATE_SUBTYPE, label: 'Climate' }
      : { type: S.Switch, subtype: REMOTE_START_SUBTYPE, label: 'Remote Start' };
    for (const old of [this.accessory.getServiceById(S.Fan, CLIMATE_SUBTYPE), this.accessory.getServiceById(S.Switch, REMOTE_START_SUBTYPE)]) {
      if (old && (!this.options.remoteStart || old.UUID !== type.UUID)) {
        this.accessory.removeService(old);
      }
    }
    if (!this.options.remoteStart) {
      return;
    }
    this.remoteSwitch = this.accessory.getServiceById(type, subtype) ?? this.accessory.addService(type as typeof Service, label, subtype);
    this.name(this.remoteSwitch, label);
    this.remoteSwitch
      .getCharacteristic(C.On)
      .onGet(() => {
        this.ensureAvailable();
        return this.reportedRunning;
      })
      .onSet((value) => {
        this.ensureAvailable();
        this.dispatch(value === true ? 'remoteStart' : 'remoteStop');
      });
  }

  private configureHatch(service: Service): void {
    const { Characteristic: C } = this;
    this.hatch = service;
    this.name(service, 'Hatch Lock');
    service.getCharacteristic(C.LockCurrentState).onGet(() => {
      this.ensureAvailable();
      return this.reportedHatch;
    });
    service
      .getCharacteristic(C.LockTargetState)
      .onGet(() => (this.reportedHatch === LOCK_UNSECURED ? LOCK_UNSECURED : LOCK_SECURED))
      .onSet((value) => {
        this.ensureAvailable();
        this.dispatch(value === C.LockTargetState.SECURED ? 'lockTrunk' : 'unlockTrunk');
      });
  }

  private setLockTarget(value: CharacteristicValue): void {
    this.dispatch(value === this.Characteristic.LockTargetState.SECURED ? 'lock' : 'unlock');
  }

  private dispatch(command: VehicleCommand): void {
    const controller = this.controller;
    this.log.info(`HomeKit asked to ${REQUEST_WORDS[command]}.`);
    if ((command === 'lock' || command === 'unlock') && this.jammedAt !== undefined) {
      this.jammedAt = undefined;
      this.lock.updateCharacteristic(this.Characteristic.LockCurrentState, this.reportedLock);
    }
    if (!controller) {
      this.log.warn(`Not sent: the vehicle is not set up yet.`);
      return;
    }
    void controller.command(command).catch((error: unknown) => {
      this.log.error(`Unexpected error running ${command}: ${redact(String(error))}`);
      this.commandFailed(command, 'unexpected error');
    });
  }

  commandFailed(command: VehicleCommand, reason: string): void {
    const { Characteristic: C } = this;
    this.log.warn(`${command} did not complete (${reason}); showing the vehicle's reported state.`);
    if (command === 'lock' && reason !== 'another command is in progress' && this.reportedLock !== LOCK_SECURED) {
      this.jammedAt = this.now();
      this.log.warn('The doors did not lock; HomeKit shows them as Jammed until the vehicle reports them locked.');
      this.lock.updateCharacteristic(C.LockTargetState, LOCK_SECURED);
      this.lock.updateCharacteristic(C.LockCurrentState, C.LockCurrentState.JAMMED);
    } else if (command === 'lock' || command === 'unlock') {
      this.lock.updateCharacteristic(C.LockTargetState, lockTargetState(asLocked(this.reportedLock), LOCK_SECURED));
    } else if (command === 'lockTrunk' || command === 'unlockTrunk') {
      this.hatch?.updateCharacteristic(C.LockTargetState, lockTargetState(asLocked(this.reportedHatch), LOCK_SECURED));
    } else {
      this.remoteSwitch?.updateCharacteristic(C.On, this.reportedRunning);
    }
  }

  private updateAtHome(status: RemoteStatus): void {
    const home = this.options.home;
    const location = status.location;
    if (!home || !location) {
      return;
    }
    const { Service: S, Characteristic: C } = this;
    if (!this.atHome) {
      this.atHome = this.accessory.addService(S.OccupancySensor, 'At Home', AT_HOME_SUBTYPE);
    }
    this.name(this.atHome, 'At Home');
    const atHome = distanceMeters(location, home) <= home.radiusMeters;
    if (this.loggedAtHome !== undefined && this.loggedAtHome !== atHome) {
      this.log.info(`${this.prefix} ${atHome ? 'is home' : 'left home'} (position reported ${location.reportedAt ?? 'with no time'}).`);
    }
    this.loggedAtHome = atHome;
    this.atHome.updateCharacteristic(C.OccupancyDetected, atHome ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
  }

  private updateHatch(status: RemoteStatus, tooOld: boolean, pending: boolean): void {
    const { Service: S, Characteristic: C } = this;
    const locked = tooOld ? null : hatchLocked(status);
    if (!this.hatch) {
      if (!this.options.hatchLock || this.options.combineLocks || hatchLocked(status) === null) {
        return;
      }
      this.configureHatch(this.accessory.addService(S.LockMechanism, 'Hatch', HATCH_LOCK_SUBTYPE));
      this.log.info('The vehicle reports a hatch lock state, so a Hatch lock is now in HomeKit.');
    }
    this.reportedHatch = lockCurrentState(locked);
    this.hatch!.updateCharacteristic(C.LockCurrentState, this.reportedHatch);
    if (!pending) {
      this.hatch!.updateCharacteristic(C.LockTargetState, lockTargetState(locked, LOCK_SECURED));
    }
  }

  private updateCable(electric: ElectricStatus): void {
    const { Service: S, Characteristic: C } = this;
    const { pluggedIn, plugCode } = electric;
    if (pluggedIn === undefined) {
      if (plugCode !== undefined && !this.loggedPlugCodes.has(plugCode)) {
        this.loggedPlugCodes.add(plugCode);
        this.log.info(`The vehicle sent a charging cable code this plugin does not know (${plugCode}); the Charging Cable sensor is unchanged.`);
      }
      return;
    }
    const service = this.accessory.getServiceById(S.ContactSensor, CABLE_SUBTYPE) ?? this.accessory.addService(S.ContactSensor, 'Charging Cable', CABLE_SUBTYPE);
    this.name(service, 'Charging Cable');
    if (this.loggedPluggedIn !== pluggedIn) {
      this.log.info(`Charging cable reported ${pluggedIn ? 'plugged in' : 'unplugged'} (code ${plugCode}).`);
    }
    this.loggedPluggedIn = pluggedIn;
    service.updateCharacteristic(C.ContactSensorState, pluggedIn ? C.ContactSensorState.CONTACT_DETECTED : C.ContactSensorState.CONTACT_NOT_DETECTED);
    const tooOld = electric.reportedAtMs !== undefined && this.now() - electric.reportedAtMs > STALE_DISPLAY_MS;
    service.updateCharacteristic(C.StatusFault, tooOld ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);
  }

  stateChanged(state: VehicleState): void {
    const { Service: S, Characteristic: C } = this;
    const pending = this.controller?.commandPending === true;

    if (state.status) {
      const status = state.status;
      if (!this.openingsLogged && status.openings.length > 0) {
        this.openingsLogged = true;
        this.log.info(describeOpenings(status));
      }
      const tooOld = status.reportedAtMs !== undefined && this.now() - status.reportedAtMs > STALE_DISPLAY_MS;
      const doorsLocked = tooOld ? null : this.options.combineLocks && this.options.hatchLock ? allLocked(status) : status.doorsLocked;
      const previous = this.reportedLock;
      this.reportedLock = lockCurrentState(doorsLocked);
      if (this.reportedLock !== previous) {
        this.log.info(
          tooOld
            ? `Showing the doors as unknown: the vehicle's last report (${status.reportedAt ?? 'no time'}) is too old to trust.`
            : doorsLocked === false && status.doorsLocked !== false
              ? `Hatch reported unlocked (${status.reportedAt ? `Toyota report from ${status.reportedAt}` : 'Toyota gave no report time'}).`
              : describeLockReport(status),
        );
      }
      if (this.jammedAt !== undefined && (doorsLocked === true || this.now() - this.jammedAt > JAMMED_MAX_MS)) {
        this.jammedAt = undefined;
      }
      if (this.jammedAt !== undefined) {
        this.lock.updateCharacteristic(C.LockCurrentState, C.LockCurrentState.JAMMED);
      } else {
        this.lock.updateCharacteristic(C.LockCurrentState, this.reportedLock);
        if (!pending) {
          this.lock.updateCharacteristic(C.LockTargetState, lockTargetState(doorsLocked, LOCK_SECURED));
        }
      }
      this.updateHatch(status, tooOld, pending);
      this.updateAtHome(status);
      if (this.options.exposeOpenings) {
        for (const opening of state.status.openings) {
          const value = contactState(opening.open);
          if (value === undefined) {
            continue;
          }
          const service =
            this.accessory.getServiceById(S.ContactSensor, opening.key) ??
            this.accessory.addService(S.ContactSensor, opening.label, opening.key);
          this.name(service, friendlyLabel(opening.label));
          const open = opening.open === true;
          const before = this.openingStates.get(opening.key);
          if (before !== undefined && before !== open) {
            this.log.info(`${friendlyLabel(opening.label)} reported ${open ? 'open' : 'closed'} (${status.reportedAt ?? 'no report time'}).`);
          }
          this.openingStates.set(opening.key, open);
          service.updateCharacteristic(C.ContactSensorState, value);
          service.updateCharacteristic(C.StatusFault, tooOld ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);
        }
      }
    }

    if (this.options.chargingCable && state.electric) {
      this.updateCable(state.electric);
    }

    if (this.options.exposeBattery && state.electric) {
      const battery = batteryState(state.electric);
      if (battery) {
        const service = this.accessory.getService(S.Battery) ?? this.accessory.addService(S.Battery, 'EV Battery');
        this.name(service, 'EV Battery');
        const charging = battery.chargingState === C.ChargingState.CHARGING;
        if (this.loggedCharging !== undefined && this.loggedCharging !== charging) {
          this.log.info(`EV battery ${charging ? 'started charging' : 'stopped charging'} at ${battery.level}%.`);
        }
        this.loggedCharging = charging;
        service.updateCharacteristic(C.BatteryLevel, battery.level);
        service.updateCharacteristic(C.StatusLowBattery, battery.lowBattery ? 1 : 0);
        service.updateCharacteristic(C.ChargingState, battery.chargingState);
      }
    }

    if (state.running !== undefined) {
      if (this.loggedRunning !== undefined && this.loggedRunning !== state.running) {
        this.log.info(`The vehicle reports the engine or climate ${state.running ? 'running' : 'off'}.`);
      }
      this.loggedRunning = state.running;
    }
    if (this.remoteSwitch && state.running !== undefined) {
      this.reportedRunning = state.running;
      if (!pending) {
        this.remoteSwitch.updateCharacteristic(C.On, state.running);
      }
    }
  }
}

const REQUEST_WORDS: Record<VehicleCommand, string> = {
  lock: 'lock the doors',
  unlock: 'unlock the doors',
  remoteStart: 'start the vehicle remotely',
  remoteStop: 'stop the remote start',
  closeWindows: 'close the windows',
  closeMoonroof: 'close the moonroof',
  lockTrunk: 'lock the hatch',
  unlockTrunk: 'unlock the hatch',
};

function asLocked(state: number): boolean | null {
  return state === LOCK_SECURED ? true : state === LOCK_UNSECURED ? false : null;
}

export function describeOpenings(status: RemoteStatus): string {
  const word = (v: boolean | null, yes: string, no: string): string => (v === true ? yes : v === false ? no : `no ${yes === 'open' ? 'position' : 'lock value'}`);
  const parts = status.openings.map((o) => {
    const lock = o.kind === 'door' || o.kind === 'trunk' ? `, ${word(o.locked, 'locked', 'unlocked')}` : '';
    return `${o.label} (${word(o.open, 'open', 'closed')}${lock})`;
  });
  return `The vehicle reports: ${parts.join('; ')}.`;
}

export function describeLockReport(status: RemoteStatus): string {
  const state = status.doorsLocked === true ? 'locked' : status.doorsLocked === false ? 'unlocked' : 'unknown';
  const time = status.reportedAt ? `Toyota report from ${status.reportedAt}` : 'Toyota gave no report time';
  let line = `Doors reported ${state} (${time}).`;
  if (status.doorsLocked === null) {
    const doors = status.openings.filter((o) => o.kind === 'door');
    const detail = doors.map((o) => `${o.label}: ${o.locked === true ? 'locked' : o.locked === false ? 'unlocked' : 'no lock value'}`);
    line += doors.length > 0 ? ` ${detail.join(', ')}.` : ' The report listed no doors.';
  }
  return line;
}
