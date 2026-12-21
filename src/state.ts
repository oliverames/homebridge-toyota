import type { ElectricStatus, RemoteStatus } from './parse';

export const LOCK_UNSECURED = 0;
export const LOCK_SECURED = 1;
export const LOCK_UNKNOWN = 3;

export const CONTACT_DETECTED = 0; // closed
export const CONTACT_NOT_DETECTED = 1; // open

export const NOT_CHARGING = 0;
export const CHARGING = 1;

export const LOW_BATTERY_PERCENT = 20;

export function hatchLocked(status: RemoteStatus): boolean | null {
  const values = status.openings.filter((o) => o.kind === 'trunk' && o.locked !== null).map((o) => o.locked);
  if (values.length === 0) {
    return null;
  }
  return values.every((v) => v === true);
}

/** Doors and hatch as one lock: unlocked when either is; a hatch with no lock value leaves it to the doors. */
export function allLocked(status: RemoteStatus): boolean | null {
  return hatchLocked(status) === false ? false : status.doorsLocked;
}

export function lockCurrentState(doorsLocked: boolean | null | undefined): number {
  if (doorsLocked === true) {
    return LOCK_SECURED;
  }
  if (doorsLocked === false) {
    return LOCK_UNSECURED;
  }
  return LOCK_UNKNOWN;
}

export function lockTargetState(doorsLocked: boolean | null | undefined, previous: number): number {
  if (doorsLocked === true) {
    return LOCK_SECURED;
  }
  if (doorsLocked === false) {
    return LOCK_UNSECURED;
  }
  return previous;
}

export function contactState(open: boolean | null | undefined): number | undefined {
  if (open === true) {
    return CONTACT_NOT_DETECTED;
  }
  if (open === false) {
    return CONTACT_DETECTED;
  }
  return undefined;
}

export interface BatteryState {
  level: number;
  lowBattery: boolean;
  chargingState: number;
}

export function batteryState(electric: ElectricStatus): BatteryState | undefined {
  if (electric.batteryPercent === undefined) {
    return undefined;
  }
  const level = Math.round(electric.batteryPercent);
  return {
    level,
    lowBattery: level <= LOW_BATTERY_PERCENT,
    chargingState: electric.charging === true ? CHARGING : NOT_CHARGING,
  };
}

export function lockCommandConfirmed(targetSecured: boolean, doorsLocked: boolean | null): boolean {
  return doorsLocked === targetSecured;
}
