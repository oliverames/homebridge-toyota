import { join } from 'node:path';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { friendlyLabel, VehicleAccessory } from './accessory';
import { classifyError, ToyotaVehicleApi } from './api';
import { type ChallengeStore, type PendingChallenge, ToyotaAuth } from './auth';
import { ToyotaClient } from './client';
import { parseConfig, type ToyotaConfig } from './config';
import { type ControllerOptions, describe, type InterestWakeStore, VehicleController, type WakeStore } from './controller';
import { type AutoLockStore, isAutoLockState } from './autolock';
import { saveAutoLockToConfig } from './configfile';
import { fanOut, MatterDoorLock, type MatterApi } from './matterlock';
import { EventHistory, recordingLogger } from './history';
import { type Generation, hasRemoteCapability, prepareCapabilities, type VehicleSummary } from './parse';
import { FAST_POLL_WINDOW_MS, Poller, type PollOutcome } from './poller';
import { BACKUP_FILE, FileStore, isBackupLogins, isSession, type Session } from './session';
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from './settings';
import { isVehicleStatus, type VehicleStatus } from './ui';

const DEFAULT_GENERATION: Generation = '21MM';

function isPending(value: unknown): value is PendingChallenge {
  const v = value as Record<string, unknown> | null;
  return typeof v === 'object' && v !== null && typeof v['username'] === 'string' && typeof v['savedAt'] === 'number' && typeof v['payload'] === 'object' && v['payload'] !== null;
}

const SESSION_WATCH_MS = 30_000;

const mask = (vin: string): string => `…${vin.slice(-4)}`;

const INTEREST_WAKE_MS = 15 * 60 * 1000;

export interface AutoLockSetting {
  minutes: number | null;
  configMinutes: number | null;
}

const minutesOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 24 * 60);

/** A HomeKit change counts only while the Homebridge setting is still what it was when the change was made. */
export function effectiveAutoLockMinutes(saved: AutoLockSetting | undefined, configured: number | undefined): number | undefined {
  return saved && saved.configMinutes === (configured ?? null) ? (saved.minutes ?? undefined) : configured;
}

export function isAutoLockSetting(v: unknown): v is AutoLockSetting {
  const s = v as Record<string, unknown> | null;
  return typeof s === 'object' && s !== null && minutesOrNull(s['minutes']) && minutesOrNull(s['configMinutes']);
}

export class ToyotaPlatform implements DynamicPlatformPlugin {
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly controllers: VehicleController[] = [];
  private readonly views: VehicleAccessory[] = [];
  private readonly matterLocks: MatterDoorLock[] = [];
  private readonly matterCached = new Map<string, { UUID: string; parts?: unknown }>();
  private readonly config?: ToyotaConfig;
  /** Tells this platform's block apart in config.json when there are several. */
  private readonly configName?: string;
  private poller?: Poller;
  private discovered = false;
  private degraded = false;
  /** Matter devices that stand in for a HomeKit accessory, by the accessory's UUID. */
  private readonly replaced = new Map<MatterDoorLock, string>();
  private vehicleApi?: ToyotaVehicleApi;
  private client?: ToyotaClient;
  private statusFile?: FileStore<VehicleStatus>;
  private sessionWatch?: NodeJS.Timeout;

  constructor(
    private log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
  ) {
    const result = parseConfig(rawConfig as Record<string, unknown>);
    this.configName = typeof rawConfig.name === 'string' ? rawConfig.name : undefined;
    result.warnings.forEach((w) => this.log.warn(w));
    if (!result.config) {
      result.errors.forEach((e) => this.log.error(e));
      this.log.error('Toyota plugin is not configured; no accessories will be created.');
      return;
    }
    this.config = result.config;
    if (result.config.debug) {
      this.log = verboseLogger(log);
    }
    // Outermost, so debug lines shown in the normal log stay out of the history.
    this.log = recordingLogger(this.log, new EventHistory(join(api.user.storagePath(), 'homebridge-toyota', 'history.log')));
    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => {
      this.poller?.stop();
      this.matterLocks.forEach((m) => m.stop());
      this.stopSessionWatch();
    });
  }

  configureMatterAccessory(accessory: { UUID: string; parts?: unknown }): void {
    this.matterCached.set(accessory.UUID, accessory);
  }

  /** Homebridge 2 with Matter turned on for this bridge; undefined otherwise. */
  private get matter(): MatterApi | undefined {
    return (this.api as unknown as { matter?: MatterApi }).matter;
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
    this.refuseUntilReady(accessory);
  }

  // A cached accessory has no handlers until the first vehicle list, so writes answer No Response instead of being dropped.
  private refuseUntilReady(accessory: PlatformAccessory): void {
    const { Characteristic: C, HapStatusError, HAPStatus } = this.api.hap;
    const refuse = (): never => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    for (const service of accessory.services) {
      if (service.testCharacteristic(C.LockTargetState)) {
        service.getCharacteristic(C.LockTargetState).onSet(refuse);
      }
      if (service.UUID === this.api.hap.Service.Switch.UUID || service.UUID === this.api.hap.Service.Fan.UUID) {
        service.getCharacteristic(C.On).onSet(refuse);
      }
    }
  }

  private start(): void {
    const config = this.config;
    if (!config) {
      return;
    }
    this.log.info(describeSettings(config));
    try {
      const dir = join(this.api.user.storagePath(), 'homebridge-toyota');
      const sessions = new FileStore<Session>(join(dir, 'session.json'), isSession);
      const challengeFile = new FileStore<PendingChallenge>(join(dir, 'pending-otp.json'), isPending);
      const challenges: ChallengeStore = {
        load: () => challengeFile.load(),
        save: (c) => challengeFile.save(c),
        clear: () => challengeFile.clear(),
      };
      const auth = new ToyotaAuth(fetch, challenges);
      this.client = new ToyotaClient(config, auth, sessions, fetch, this.log, Date.now, {
        backups: new FileStore(join(dir, BACKUP_FILE), isBackupLogins),
      });
      this.statusFile = new FileStore<VehicleStatus>(join(dir, 'status.json'), isVehicleStatus);
      this.vehicleApi = new ToyotaVehicleApi(this.client);
      this.poller = new Poller(() => this.tick(), config.pollIntervalMinutes * 60_000, Math.random, Date.now, (m) => this.log.debug(m));
      this.poller.start(0);
    } catch (error) {
      this.log.error(`Toyota plugin failed to start: ${describe(error)}`);
    }
  }

  private async tick(): Promise<PollOutcome> {
    let outcome: PollOutcome = 'ok';
    let message: string | undefined;
    try {
      if (!this.discovered) {
        await this.discover();
      }
      for (const controller of this.controllers) {
        const result = await controller.poll();
        if (result !== 'ok' && (outcome === 'ok' || result === 'fatal' || result === 'rateLimited')) {
          outcome = result;
          message = controller.lastError;
        }
      }
    } catch (error) {
      outcome = classifyError(error);
      message = describe(error);
    }
    this.report(outcome, message);
    if (outcome === 'fatal') {
      this.watchForNewSession();
    }
    return outcome;
  }

  private watchForNewSession(): void {
    if (this.sessionWatch || !this.client) {
      return;
    }
    this.sessionWatch = setInterval(() => {
      if (this.client?.sessionFileChanged()) {
        this.stopSessionWatch();
        this.log.info('A new Toyota sign-in was saved from the settings page; resuming updates.');
        this.degraded = false;
        this.poller?.start(0);
      }
    }, SESSION_WATCH_MS);
    this.sessionWatch.unref();
  }

  private wakeStore(vin: string, name = 'wake'): WakeStore {
    const file = new FileStore<{ wokeAt: number }>(
      join(this.api.user.storagePath(), 'homebridge-toyota', `${name}-${vin}.json`),
      (v): v is { wokeAt: number } => typeof v === 'object' && v !== null && typeof (v as { wokeAt?: unknown }).wokeAt === 'number',
    );
    return { load: () => file.load()?.wokeAt, save: (wokeAt) => file.save({ wokeAt }) };
  }

  private interestWakeStore(vin: string): InterestWakeStore {
    const file = new FileStore<{ wakes: number[] }>(
      join(this.api.user.storagePath(), 'homebridge-toyota', `interest-wake-${vin}.json`),
      (v): v is { wakes: number[] } => {
        if (typeof v !== 'object' || v === null) {
          return false;
        }
        const wakes = (v as { wakes?: unknown }).wakes;
        return Array.isArray(wakes) && wakes.every((t) => typeof t === 'number' && Number.isFinite(t));
      },
    );
    return { load: () => file.load()?.wakes, save: (wakes) => file.save({ wakes }) };
  }

  // A change made in HomeKit lasts until the Homebridge setting itself is changed.
  private autoLockOptions(vin: string, configured: number | undefined): NonNullable<ControllerOptions['autoLock']> {
    const file = new FileStore(join(this.api.user.storagePath(), 'homebridge-toyota', `autolock-setting-${vin}.json`), isAutoLockSetting);
    const saved = file.load();
    const minutes = effectiveAutoLockMinutes(saved, configured);
    if (saved && (saved.minutes ?? undefined) === configured) {
      // The Homebridge settings have caught up with the HomeKit change.
      file.clear();
    } else if (minutes !== configured) {
      this.log.info(`${mask(vin)}: ${minutes === undefined ? 'auto-lock is off' : `auto-lock after ${minutes} min`}, as set in HomeKit; Homebridge loads the matching setting at its next restart.`);
    }
    return {
      afterMs: minutes === undefined ? undefined : minutes * 60_000,
      store: this.autoLockStore(vin),
      onSetting: (m) => {
        // Kept until Homebridge restarts, because a restart of this bridge alone still gets the old settings.
        file.save({ minutes: m ?? null, configMinutes: configured ?? null });
        try {
          if (saveAutoLockToConfig(this.api.user.configPath(), PLATFORM_NAME, this.configName, m)) {
            this.log.info('Updated auto-lock in the Homebridge settings to match.');
          }
        } catch (error) {
          this.log.warn(`Could not update auto-lock in the Homebridge settings (${describe(error)}); the HomeKit setting still applies.`);
        }
      },
    };
  }

  private autoLockStore(vin: string): AutoLockStore {
    const file = new FileStore(join(this.api.user.storagePath(), 'homebridge-toyota', `autolock-${vin}.json`), isAutoLockState);
    return { load: () => file.load(), save: (state) => file.save(state) };
  }

  private stopSessionWatch(): void {
    if (this.sessionWatch) {
      clearInterval(this.sessionWatch);
      this.sessionWatch = undefined;
    }
  }

  private report(outcome: PollOutcome, message: string | undefined): void {
    for (const view of this.views) {
      view.setUnavailable(outcome === 'fatal');
    }
    this.matterLocks.forEach((m) => m.setUnavailable(outcome === 'fatal'));
    if (outcome === 'ok') {
      if (this.degraded) {
        this.log.info('Toyota connected services are reachable again.');
      }
      this.degraded = false;
      return;
    }
    if (outcome === 'fatal') {
      this.log.error(`${message ?? 'Toyota sign-in needs attention.'} Updates are paused until you sign in from the plugin's settings page; restarting Homebridge can send another code.`);
    } else if (!this.degraded) {
      this.log.warn(`Toyota update failed (${outcome}): ${(message ?? 'unknown error').replace(/\.$/, '')}. Retrying with backoff; further failures are logged at debug level.`);
    } else {
      this.log.debug(`Toyota update still failing (${outcome}): ${message ?? 'unknown error'}`);
    }
    this.degraded = true;
  }

  private async discover(): Promise<void> {
    const config = this.config!;
    const vehicles = (await this.vehicleApi!.listVehicles()).filter((v) => !config.vin || v.vin.toUpperCase() === config.vin);
    try {
      this.statusFile?.save({ vehicleCount: vehicles.length, checkedAt: Date.now() });
    } catch {
      // status is informational only
    }
    if (vehicles.length === 0) {
      this.log.warn(config.vin ? 'The configured VIN was not found on this Toyota account.' : 'No vehicles were found on this Toyota account.');
      this.discovered = true;
      return;
    }
    const seen = new Set<string>();
    for (const vehicle of vehicles) {
      seen.add(this.addVehicle(vehicle));
    }
    void this.publishMatterLocks();
    for (const [uuid, accessory] of this.cached) {
      if (!seen.has(uuid)) {
        this.log.info(`Removing accessory for a vehicle no longer on the account: ${accessory.displayName}`);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cached.delete(uuid);
      }
    }
    this.discovered = true;
  }

  private async publishMatterLocks(): Promise<void> {
    const matter = this.matter;
    if (!matter) {
      return;
    }
    try {
      const keep = new Set(this.matterLocks.flatMap((m) => m.uuids()));
      const stale = [...this.matterCached.keys()].filter((uuid) => !keep.has(uuid)).map((UUID) => ({ UUID }));
      if (stale.length > 0) {
        await matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      }
    } catch (error) {
      this.log.warn(`Matter: could not remove an old vehicle (${describe(error)}).`);
    }
    await Promise.all(this.matterLocks.map(async (m) => {
      try {
        m.restore(this.matterCached.get(m.uuid) ?? {});
        await m.ready();
        const accessory = m.accessory();
        await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        const control = m.controlAccessory();
        if (control) {
          await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [control]);
        }
        await m.start();
        this.log.info(`Matter: published ${accessory.displayName} as a lock with ${accessory.parts?.length ?? 0} more sensors${control ? `, and ${control.displayName}` : ''}.`);
        this.removeReplacedAccessory(m);
      } catch (error) {
        this.log.warn(`Matter: could not publish the vehicle (${describe(error)}).`);
      }
    }));
  }

  /** With the HomeKit accessory turned off, removes it once the Matter device that replaces it is published. */
  private removeReplacedAccessory(matterLock: MatterDoorLock): void {
    const uuid = this.replaced.get(matterLock);
    const accessory = uuid && this.cached.get(uuid);
    if (uuid && accessory) {
      this.log.info(`Removing the HomeKit accessory ${accessory.displayName}; the Matter device replaces it.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.delete(uuid);
    }
  }

  private addVehicle(vehicle: VehicleSummary): string {
    const config = this.config!;
    const uuid = this.api.hap.uuid.generate(`toyota:${vehicle.vin.toUpperCase()}`);
    const homekit = config.homekitAccessory || !this.matter;
    if (homekit && !config.homekitAccessory) {
      this.log.warn('Matter is not on for this bridge, so the HomeKit accessory stays although "homekitAccessory" is off.');
    }
    let accessory = this.cached.get(uuid);
    if (!accessory && homekit) {
      accessory = new this.api.platformAccessory(config.vehicleName ?? vehicle.displayName, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(uuid, accessory);
      this.log.info(`Added ${vehicle.displayName} (${mask(vehicle.vin)}).`);
    }
    const generation = config.generation ?? vehicle.generation;
    if (!generation) {
      this.log.warn(`Toyota did not report a generation for ${vehicle.displayName}; assuming ${DEFAULT_GENERATION}. Set "generation" in the config if commands are rejected.`);
    }
    const subscriptions = vehicle.subscriptions.map((s) => `${s.name}: ${s.status ?? 'unknown'}`).join(', ') || 'none reported';
    this.log.info(`${vehicle.displayName}: generation ${generation ?? DEFAULT_GENERATION}; remote capabilities [${vehicle.capabilities.join(', ') || 'none reported'}]; subscriptions: ${subscriptions}.`);

    const capabilities = prepareCapabilities(vehicle, generation ?? DEFAULT_GENERATION);
    const climate = config.remoteStartStyle === 'auto' ? looksElectric(vehicle) : config.remoteStartStyle === 'fan';
    const options = {
      exposeOpenings: config.exposeOpenings,
      exposeBattery: config.exposeBattery,
      chargingCable: config.chargingCable,
      remoteStart: config.remoteStartEnabled,
      climate,
      hatchLock: capabilities.lockTrunk,
      combineLocks: config.combineLocks,
      name: config.vehicleName,
      home: config.home,
    };
    const view = homekit && accessory ? new VehicleAccessory(this.api, this.log, accessory, vehicle, options) : undefined;
    const matterLock = this.matter
      ? new MatterDoorLock(this.matter, this.log, {
          vin: vehicle.vin,
          name: config.vehicleName ?? vehicle.displayName,
          model: [vehicle.modelYear, vehicle.modelName].filter(Boolean).join(' ') || 'Vehicle',
          firmware: PLUGIN_VERSION,
          combine: config.combineLocks && capabilities.lockTrunk,
          vehicle: {
            label: config.vehicleName ?? vehicle.displayName,
            exposeOpenings: config.matterSensors && config.exposeOpenings,
            exposeBattery: config.matterSensors && config.exposeBattery,
            chargingCable: config.matterSensors && config.chargingCable,
            remoteStart: config.remoteStartEnabled && config.matterClimate !== 'off',
            climate,
            combineControl: config.matterClimate === 'combined',
            home: config.matterSensors ? config.home : undefined,
            friendlyLabel,
          },
        })
      : undefined;
    const controller = new VehicleController(
      vehicle.vin,
      generation ?? DEFAULT_GENERATION,
      this.vehicleApi!,
      {
        remoteStart: config.remoteStartEnabled,
        exposeBattery: config.exposeBattery,
        electricHint: looksElectric(vehicle),
        prepare: config.remoteStartEnabled && config.remoteStartPrepare ? capabilities : undefined,
        combineLocks: config.combineLocks && capabilities.lockTrunk,
        staleReportMs: config.staleReportHours * 60 * 60 * 1000,
        wakeStore: this.wakeStore(vehicle.vin),
        interestWakeMs: config.wakeOnHomeAppOpen ? INTEREST_WAKE_MS : 0,
        interestWakeStore: this.interestWakeStore(vehicle.vin),
        evChargingRefreshMs: config.chargingRefreshMinutes * 60_000,
        evWakeStore: this.wakeStore(vehicle.vin, 'ev-wake'),
        doorCheckOnCharge: config.doorCheckOnCharge,
        hazards: hasRemoteCapability(vehicle.capabilities, 'hazard'),
        onDue: (at) => this.poller?.wakeBy(at),
        onActivity: () => this.poller?.hurry(Date.now() + FAST_POLL_WINDOW_MS),
        autoLock: this.autoLockOptions(vehicle.vin, config.autoLockMinutes),
      },
      fanOut(...[view, matterLock].filter((l) => l !== undefined)),
      this.log,
    );
    if (view) {
      view.attach(controller);
      this.views.push(view);
    }
    if (matterLock) {
      matterLock.bind(controller);
      this.matterLocks.push(matterLock);
      if (!homekit) {
        this.replaced.set(matterLock, uuid);
        if (config.wakeOnHomeAppOpen) {
          this.log.warn('A fresh report on opening Home needs the HomeKit accessory, which is off; Matter does not tell the plugin when Home opens.');
        }
        if (capabilities.lockTrunk && !config.combineLocks) {
          this.log.warn('The separate Hatch Lock is only in the HomeKit accessory, which is off.');
        }
      }
    }
    this.controllers.push(controller);
    return uuid;
  }
}

function looksElectric(vehicle: VehicleSummary): boolean {
  const record = vehicle.record as Record<string, unknown> | null;
  return record?.['evVehicle'] === true;
}

export function verboseLogger(log: Logging): Logging {
  return new Proxy(log, {
    get(target, property, receiver) {
      if (property === 'debug') {
        return (message: string, ...parameters: unknown[]) => target.info(`[debug] ${message}`, ...parameters);
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export function describeSettings(config: ToyotaConfig): string {
  const parts = [
    `polling every ${config.pollIntervalMinutes} min`,
    config.staleReportHours > 0 ? `fresh report after ${config.staleReportHours} h` : 'no stale-report requests',
    config.wakeOnHomeAppOpen
      ? `fresh report on Home app open${config.homekitAccessory ? '' : ' (only with the HomeKit accessory)'}`
      : 'no Home app requests',
    config.chargingRefreshMinutes > 0 ? `charge level every ${config.chargingRefreshMinutes} min while charging` : 'no charging refresh',
    config.doorCheckOnCharge ? 'door check when charging starts' : 'no door check on charging',
    config.autoLockMinutes === undefined ? 'auto-lock off' : `auto-lock after ${config.autoLockMinutes} min`,
    config.remoteStartEnabled ? `Remote Start on${config.remoteStartPrepare ? ' with preparation' : ''}` : 'Remote Start off',
    `sensors ${config.exposeOpenings ? 'on' : 'off'}`,
    `battery ${config.exposeBattery ? 'on' : 'off'}`,
    `HomeKit accessory ${config.homekitAccessory ? 'on' : 'off'}`,
    `Matter (if on for this bridge): ${config.matterSensors ? 'lock and sensors' : 'lock only'}, climate ${config.matterClimate}`,
    `charging cable sensor ${config.chargingCable ? 'on' : 'off'}`,
  ];
  if (config.generation) {
    parts.push(`generation forced to ${config.generation}`);
  }
  if (config.vin) {
    parts.push(`one vehicle (…${config.vin.slice(-4)})`);
  }
  if (config.home) {
    parts.push(`At Home sensor within ${config.home.radiusMeters} m`);
  }
  if (config.vehicleName) {
    parts.push(`named "${config.vehicleName}"`);
  }
  if (config.debug) {
    parts.push('debug logging on');
  }
  return `Toyota plugin ${PLUGIN_VERSION}: ${parts.join(', ')}.`;
}
