import type { VehicleCommand } from './api';
import type { ControllerListener, VehicleController, VehicleState } from './controller';
import { allLocked } from './state';

/** The parts of Homebridge 2's Matter API this plugin uses. Typed here because the plugin still builds against Homebridge 1. */
export interface MatterApi {
  readonly uuid: { generate(data: string): string };
  readonly deviceTypes: { readonly DoorLock: unknown };
  registerPlatformAccessories(plugin: string, platform: string, accessories: MatterLockAccessory[]): Promise<void>;
  unregisterPlatformAccessories(plugin: string, platform: string, accessories: { UUID: string }[]): Promise<void>;
  updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>): Promise<void>;
  getAccessoryState(uuid: string, cluster: string): Promise<Record<string, unknown> | undefined>;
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
  handlers: Record<string, Record<string, (request?: unknown) => Promise<void>>>;
}

export type LockController = Pick<VehicleController, 'command' | 'autoLockSeconds' | 'setAutoLockSeconds'>;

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

export function matterLockState(state: VehicleState, combine: boolean, nowMs: number): number | null {
  const status = state.status;
  if (!status || (status.reportedAtMs !== undefined && nowMs - status.reportedAtMs > STALE_MS)) {
    return null;
  }
  const locked = combine ? allLocked(status) : status.doorsLocked;
  return locked === true ? MATTER_LOCKED : locked === false ? MATTER_UNLOCKED : null;
}

/**
 * The car's doors as a Matter door lock, for Matter controllers such as Apple Home that show a lock's
 * auto-relock time. Matter leaves relocking to the lock, so autoRelockTime drives this plugin's own auto-lock,
 * which keeps its checks (no lock while anything is open).
 */
export class MatterDoorLock implements ControllerListener {
  readonly uuid: string;
  private lastState: number | null | undefined;
  private knownSeconds: number;
  private timer?: ReturnType<typeof setInterval>;
  private controller?: LockController;

  constructor(
    private readonly matter: MatterApi,
    private readonly log: MatterLockLog,
    private readonly info: { vin: string; name: string; model: string; firmware?: string; combine: boolean },
    private readonly now: () => number = Date.now,
  ) {
    this.uuid = matter.uuid.generate(`toyota-matter-lock:${info.vin.toUpperCase()}`);
    this.knownSeconds = 0;
  }

  bind(controller: LockController): void {
    this.controller = controller;
    this.knownSeconds = controller.autoLockSeconds();
  }

  accessory(): MatterLockAccessory {
    const send = (command: VehicleCommand) => async (): Promise<void> => {
      this.log.info(`Matter asked to ${command} the doors.`);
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
        setTimeout(() => this.publish(), 250);
      }
    };
    return {
      UUID: this.uuid,
      displayName: this.info.name,
      deviceType: this.matter.deviceTypes.DoorLock,
      serialNumber: this.info.vin.slice(-6),
      manufacturer: 'Toyota',
      model: this.info.model,
      firmwareRevision: this.info.firmware,
      context: {},
      clusters: {
        doorLock: { lockState: this.lastState ?? null, lockType: 0, actuatorEnabled: true, operatingMode: 0, autoRelockTime: this.knownSeconds },
      },
      handlers: { doorLock: { lockDoor: send('lock'), unlockDoor: send('unlock') } },
    };
  }

  start(): void {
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
      if (this.lastState !== undefined && state && state['lockState'] !== this.lastState) {
        this.publish();
      }
    } catch (error) {
      this.log.debug(`Matter auto-relock check failed: ${String(error)}`);
    }
  }

  stateChanged(state: VehicleState): void {
    const lockState = matterLockState(state, this.info.combine, this.now());
    if (lockState === this.lastState) {
      return;
    }
    this.lastState = lockState;
    this.publish();
  }

  /** Shows the state the car last reported. */
  private publish(): void {
    this.matter.updateAccessoryState(this.uuid, 'doorLock', { lockState: this.lastState ?? null }).catch((error: unknown) => {
      this.log.debug(`Matter lock state update failed: ${String(error)}`);
    });
  }

  commandFailed(): void {
    // The command handler answers the controller with the failure itself.
  }
}

/** Sends controller events to every listener. */
export function fanOut(...listeners: ControllerListener[]): ControllerListener {
  return {
    stateChanged: (state) => listeners.forEach((l) => l.stateChanged(state)),
    commandFailed: (command, reason) => listeners.forEach((l) => l.commandFailed(command, reason)),
  };
}
