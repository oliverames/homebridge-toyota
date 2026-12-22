import type { VehicleCommand } from './api';
import type { ControllerListener, VehicleController, VehicleState } from './controller';
import { cachedPart, CLIMATE_PART, matterBattery, matterControl, matterParts, type MatterPart, type MatterPartType, type MatterVehicleOptions } from './matterparts';
import { allLocked } from './state';

/** The parts of Homebridge 2's Matter API this plugin uses. Typed here because the plugin still builds against Homebridge 1. */
export interface MatterApi {
  readonly uuid: { generate(data: string): string };
  readonly deviceTypes: Readonly<Record<'DoorLock' | MatterPartType, unknown>>;
  registerPlatformAccessories(plugin: string, platform: string, accessories: MatterLockAccessory[]): Promise<void>;
  unregisterPlatformAccessories(plugin: string, platform: string, accessories: { UUID: string }[]): Promise<void>;
  updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>, partId?: string): Promise<void>;
  getAccessoryState(uuid: string, cluster: string, partId?: string): Promise<Record<string, unknown> | undefined>;
}

export interface MatterLockAccessory {
  UUID: string;
  displayName: string;
  deviceType: unknown;
  serialNumber: string;
  manufacturer: string;
  model: string;
  firmwareRevision?: string;
  context: Record<string, unknown>;
  clusters: Record<string, Record<string, unknown>>;
  handlers: MatterHandlers;
  parts?: { id: string; displayName: string; deviceType: unknown; clusters: Record<string, Record<string, unknown>>; handlers?: MatterHandlers }[];
}

type MatterHandlers = Record<string, Record<string, (request?: unknown) => Promise<void>>>;

export type LockController = Pick<VehicleController, 'command' | 'commandPending' | 'identify' | 'autoLockSeconds' | 'setAutoLockSeconds'>;

export interface MatterLockLog {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

/** Matter DoorLock LockState: null is unknown. */
export const MATTER_LOCKED = 1;
export const MATTER_UNLOCKED = 2;
const STALE_MS = 12 * 60 * 60 * 1000; // matches STALE_DISPLAY_MS in accessory.ts
/** Matter has no attribute-change callback for autoRelockTime, so a change from a controller is found by reading it back. */
export const SETTING_CHECK_MS = 3000;
/** How long a Matter command waits for the car before it is answered; confirming can take a minute. */
export const ANSWER_WITHIN_MS = 8000;
/** How long publishing waits for the car's first report, which says what sensors it has. */
export const FIRST_REPORT_MS = 60_000;
const COMMAND_WORDS: Partial<Record<VehicleCommand, string>> = { lock: 'lock the doors', unlock: 'unlock the doors', remoteStart: 'start the vehicle remotely', remoteStop: 'stop the remote start' };

export function matterLockState(state: VehicleState, combine: boolean, nowMs: number): number | null {
  const status = state.status;
  if (!status || (status.reportedAtMs !== undefined && nowMs - status.reportedAtMs > STALE_MS)) {
    return null;
  }
  const locked = combine ? allLocked(status) : status.doorsLocked;
  return locked === true ? MATTER_LOCKED : locked === false ? MATTER_UNLOCKED : null;
}

/**
 * The car as a Matter device: its doors as a door lock, with the EV battery on the lock and its other sensors as
 * parts of the same device. Climate or Remote Start is a second device, or a part when the settings say so. The lock is for Matter controllers such as Apple Home that show a lock's
 * auto-relock time. Matter leaves relocking to the lock, so autoRelockTime drives this plugin's own auto-lock,
 * which keeps its checks (no lock while anything is open).
 */
export class MatterDoorLock implements ControllerListener {
  readonly uuid: string;
  readonly controlUuid: string;
  private unavailable = false;
  private lastState: number | null | undefined;
  private knownSeconds: number;
  private timer?: ReturnType<typeof setInterval>;
  private controller?: LockController;
  private state: VehicleState = {};
  /** The parts published so far, or to publish, by id. Matter fixes them when the device is registered. */
  private readonly parts = new Map<string, MatterPart>();
  private battery?: Record<string, unknown>;
  private registered = false;
  /** Climate as Matter last showed it or was asked for; undefined until the car reports it. */
  private climateShown?: boolean;
  private readonly late = new Set<string>();
  private reported!: () => void;
  private readonly firstReport = new Promise<void>((resolve) => (this.reported = resolve));

  constructor(
    private readonly matter: MatterApi,
    private readonly log: MatterLockLog,
    private readonly info: { vin: string; name: string; model: string; firmware?: string; combine: boolean; vehicle?: MatterVehicleOptions },
    private readonly now: () => number = Date.now,
  ) {
    this.uuid = matter.uuid.generate(`toyota-matter-lock:${info.vin.toUpperCase()}`);
    this.controlUuid = matter.uuid.generate(`toyota-matter-climate:${info.vin.toUpperCase()}`);
    this.knownSeconds = 0;
  }

  bind(controller: LockController): void {
    this.controller = controller;
    this.knownSeconds = controller.autoLockSeconds();
  }

  /** Adds the sensors Homebridge saved from the last run, so one the car has not reported yet stays. */
  restore(cached: { parts?: unknown }): void {
    if (this.info.vehicle && Array.isArray(cached.parts)) {
      for (const saved of cached.parts as Record<string, unknown>[]) {
        const part = cachedPart(saved, this.info.vehicle);
        if (part && !this.parts.has(part.id)) {
          this.parts.set(part.id, part);
        }
      }
    }
  }

  /** Resolves once the car has reported its sensors, or after a minute without a report. */
  async ready(): Promise<void> {
    if (!this.info.vehicle) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.firstReport, new Promise<void>((resolve) => (timer = setTimeout(resolve, FIRST_REPORT_MS)))]);
    clearTimeout(timer);
  }

  private sender(command: VehicleCommand): () => Promise<void> {
    return async () => {
      this.log.info(`Matter asked to ${COMMAND_WORDS[command] ?? command}.`);
      if (!this.controller) {
        throw new Error('the vehicle is not set up yet');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ANSWER_WITHIN_MS)));
      try {
        const failure = await Promise.race([this.controller.command(command), waited]);
        if (failure) {
          throw new Error(failure);
        }
      } finally {
        clearTimeout(timer);
        // Homebridge marks the command done as soon as this returns; show what the car reports instead.
        setTimeout(() => {
          this.publish();
          this.publishParts();
        }, 250);
      }
    };
  }

  /** The UUIDs this vehicle publishes with its settings. */
  uuids(): string[] {
    return this.info.vehicle?.remoteStart && !this.info.vehicle.combineControl ? [this.uuid, this.controlUuid] : [this.uuid];
  }

  /** Climate or Remote Start with its handlers, when it is turned on. */
  private control() {
    const control = this.info.vehicle && matterControl(this.state, this.info.vehicle);
    if (!control) {
      return undefined;
    }
    const handlers: MatterHandlers =
        control.id === CLIMATE_PART
          ? {
              fanControl: {
                fanModeChange: (request) => this.askClimate(Number((request as { fanMode?: unknown } | undefined)?.fanMode) > 0),
                percentSettingChange: (request) => this.askClimate(Number((request as { percentSetting?: unknown } | undefined)?.percentSetting) > 0),
              },
            }
          : { onOff: { on: this.sender('remoteStart'), off: this.sender('remoteStop') } };
    return { ...control, handlers };
  }

  /** The second device, for Climate or Remote Start that is not part of the car's own. */
  controlAccessory(): MatterLockAccessory | undefined {
    const control = this.info.vehicle?.combineControl ? undefined : this.control();
    return (
      control && {
        ...this.identity(this.controlUuid, control.name),
        deviceType: this.matter.deviceTypes[control.type],
        clusters: control.clusters,
        handlers: control.handlers,
      }
    );
  }

  accessory(): MatterLockAccessory {
    const control = this.info.vehicle?.combineControl ? this.control() : undefined;
    const parts: (MatterPart & { handlers?: MatterHandlers })[] = [...this.parts.values(), ...(control ? [control] : [])];
    return {
      ...this.identity(this.uuid, this.info.name),
      deviceType: this.matter.deviceTypes.DoorLock,
      clusters: {
        doorLock: { lockState: this.lastState ?? null, lockType: 0, actuatorEnabled: true, operatingMode: 0, autoRelockTime: this.knownSeconds },
        ...(this.battery && {
          powerSource: { status: 1, order: 0, description: 'EV battery', batReplaceability: 1, batPresent: true, ...this.battery },
        }),
      },
      handlers: {
        doorLock: { lockDoor: this.sender('lock'), unlockDoor: this.sender('unlock') },
        identify: {
          identify: async () => {
            void this.controller?.identify().catch((error: unknown) => this.log.warn(`Matter could not identify the vehicle: ${String(error)}`));
          },
        },
      },
      ...(parts.length > 0 && {
        parts: parts.map((part) => ({
          id: part.id,
          displayName: part.name,
          deviceType: this.matter.deviceTypes[part.type],
          clusters: structuredClone(part.clusters),
          handlers: part.handlers,
        })),
      }),
    };
  }

  private identity(UUID: string, displayName: string) {
    return {
      UUID,
      displayName,
      serialNumber: this.info.vin.slice(-6),
      manufacturer: 'Toyota',
      model: this.info.model,
      firmwareRevision: this.info.firmware,
      context: {},
    };
  }

  /**
   * Call once the device is registered. Homebridge brings back the values it saved, which can be old, so what the
   * plugin knows is sent first: an old saved auto-relock time must not be taken for a change made in Home.
   */
  async start(): Promise<void> {
    this.registered = true;
    this.publish();
    this.publishParts();
    this.knownSeconds = this.controller?.autoLockSeconds() ?? this.knownSeconds;
    await this.matter.updateAccessoryState(this.uuid, 'doorLock', { autoRelockTime: this.knownSeconds });
    this.timer ??= setInterval(() => void this.syncSetting(), SETTING_CHECK_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Applies an auto-relock time written by a Matter controller, shows one changed elsewhere, and corrects a lock state that drifted. */
  async syncSetting(): Promise<void> {
    const controller = this.controller;
    if (!controller) {
      return;
    }
    try {
      const state = await this.matter.getAccessoryState(this.uuid, 'doorLock');
      const shown = typeof state?.['autoRelockTime'] === 'number' ? state['autoRelockTime'] : undefined;
      let target = controller.autoLockSeconds();
      if (shown !== undefined && shown !== this.knownSeconds) {
        target = controller.setAutoLockSeconds(shown);
      }
      this.knownSeconds = target;
      if (shown !== target) {
        await this.matter.updateAccessoryState(this.uuid, 'doorLock', { autoRelockTime: target });
      }
      // Also run without a new report, so a state that has grown too old stops showing.
      if (this.lastState !== undefined) {
        this.lastState = this.lockState();
      }
      if (this.lastState !== undefined && state && state['lockState'] !== this.lastState) {
        this.publish();
      }
    } catch (error) {
      this.log.debug(`Matter auto-relock check failed: ${String(error)}`);
    }
  }

  stateChanged(state: VehicleState): void {
    this.state = state;
    this.noteParts(state);
    const lockState = this.lockState();
    if (lockState === this.lastState) {
      return;
    }
    this.lastState = lockState;
    this.publish();
  }

  /** Shows the lock as unknown while the plugin cannot sign in to Toyota. */
  setUnavailable(unavailable: boolean): void {
    if (unavailable !== this.unavailable) {
      this.unavailable = unavailable;
      this.lastState = this.lockState();
      this.publish();
    }
  }

  private lockState(): number | null {
    return this.unavailable ? null : matterLockState(this.state, this.info.combine, this.now());
  }

  /**
   * Turns the climate on or off for a Matter fan. A fan has no commands, only written attributes, and one tap
   * writes both the mode and the speed, so a change to what is already shown or asked for sends nothing.
   */
  private async askClimate(on: boolean): Promise<void> {
    if (on === this.climateShown) {
      return;
    }
    this.climateShown = on;
    const command = on ? 'remoteStart' : 'remoteStop';
    this.log.info(`Matter asked to ${on ? 'start' : 'stop'} the climate.`);
    if (!this.controller) {
      throw new Error('the vehicle is not set up yet');
    }
    // Not awaited: the write is already accepted, and a failure comes back through commandFailed.
    void this.controller.command(command).catch((error: unknown) => {
      this.log.warn(`Matter could not ${command}: ${String(error)}`);
      this.commandFailed();
    });
  }

  private noteParts(state: VehicleState): void {
    const vehicle = this.info.vehicle;
    if (!vehicle) {
      return;
    }
    if (vehicle.exposeBattery) {
      const battery = matterBattery(state);
      if (battery && (!this.registered || this.battery)) {
        this.battery = battery;
      }
    }
    for (const part of matterParts(state, vehicle)) {
      if (!this.registered || this.parts.has(part.id)) {
        this.parts.set(part.id, part);
      } else if (!this.late.has(part.id)) {
        this.late.add(part.id);
        this.log.info(`Matter: ${part.name} will be added at the next Homebridge restart.`);
      }
    }
    if (state.status && (state.electric || !(vehicle.exposeBattery || vehicle.chargingCable))) {
      this.reported();
    }
    this.publishParts();
  }

  /** Shows the battery and every part as the car last reported them. */
  private publishParts(): void {
    if (!this.registered) {
      return;
    }
    const send = (cluster: string, attributes: Record<string, unknown>, partId?: string, uuid = this.uuid): void => {
      this.matter.updateAccessoryState(uuid, cluster, attributes, partId).catch((error: unknown) => {
        this.log.debug(`Matter ${partId ?? cluster} update failed: ${String(error)}`);
      });
    };
    if (this.battery) {
      send('powerSource', this.battery);
    }
    for (const part of this.parts.values()) {
      for (const [cluster, attributes] of Object.entries(part.clusters)) {
        send(cluster, attributes, part.id);
      }
    }
    // Remote Start and Climate keep showing what was asked until the car answers, like the HomeKit control.
    const control = this.info.vehicle && matterControl(this.state, this.info.vehicle);
    if (control && !this.controller?.commandPending && this.state.running !== undefined) {
      this.climateShown = this.state.running;
      for (const [cluster, attributes] of Object.entries(control.clusters)) {
        if (this.info.vehicle?.combineControl) {
          send(cluster, attributes, control.id);
        } else {
          send(cluster, attributes, undefined, this.controlUuid);
        }
      }
    }
  }

  /** Shows the state the car last reported. */
  private publish(): void {
    if (!this.registered || this.lastState === undefined) {
      return;
    }
    this.matter.updateAccessoryState(this.uuid, 'doorLock', { lockState: this.lastState }).catch((error: unknown) => {
      this.log.debug(`Matter lock state update failed: ${String(error)}`);
    });
  }

  /** The command handler answers a quick failure itself; one that comes later has to be put right here. */
  commandFailed(): void {
    setTimeout(() => this.publishParts(), 250);
  }
}

/** Sends controller events to every listener. */
export function fanOut(...listeners: ControllerListener[]): ControllerListener {
  return {
    stateChanged: (state) => listeners.forEach((l) => l.stateChanged(state)),
    commandFailed: (command, reason) => listeners.forEach((l) => l.commandFailed(command, reason)),
  };
}
