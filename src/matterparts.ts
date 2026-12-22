import type { VehicleState } from './controller';
import { distanceMeters } from './parse';
import { batteryState } from './state';

type Clusters = Record<string, Record<string, unknown>>;

/** What the Matter device carries besides the lock. */
export interface MatterVehicleOptions {
  /** Prefix for the part names, such as the car's name. */
  label: string;
  exposeOpenings: boolean;
  exposeBattery: boolean;
  chargingCable: boolean;
  remoteStart: boolean;
  /** An electric car's remote start only runs the climate: a fan named Climate instead of an outlet named Remote Start. */
  climate: boolean;
  /** Climate or Remote Start as part of the car's own device instead of a second one. */
  combineControl: boolean;
  home?: { latitude: number; longitude: number; radiusMeters: number };
  friendlyLabel: (label: string) => string;
}

export type MatterPartType = 'ContactSensor' | 'MotionSensor' | 'OnOffOutlet' | 'Fan';

export interface MatterPart {
  id: string;
  name: string;
  type: MatterPartType;
  clusters: Clusters;
}

export const REMOTE_START_PART = 'remote-start';
export const CLIMATE_PART = 'climate';
const OFF_HIGH = 5; // FanModeSequence with only off and on
const AT_HOME_PART = 'at-home';
const CABLE_PART = 'charging-cable';
const OPENING_PREFIX = 'opening-';

/** The car has no fan speed to report, so running is full speed. */
function fanAttributes(on: boolean): Record<string, unknown> {
  return { fanMode: on ? 3 : 0, percentSetting: on ? 100 : 0, percentCurrent: on ? 100 : 0 };
}

const contact = (closed: boolean): Clusters => ({ booleanState: { stateValue: closed } });

/** The parts this report has a value for. A sensor the car has not reported is left out rather than guessed. */
export function matterParts(state: VehicleState, options: MatterVehicleOptions): MatterPart[] {
  const parts: MatterPart[] = [];
  const add = (id: string, label: string, type: MatterPartType, clusters: Clusters): void => {
    parts.push({ id, name: `${options.label} ${label}`, type, clusters });
  };
  if (options.exposeOpenings) {
    for (const opening of state.status?.openings ?? []) {
      if (opening.open !== null) {
        add(OPENING_PREFIX + opening.key.replace(/[^A-Za-z0-9-]/g, '-'), options.friendlyLabel(opening.label), 'ContactSensor', contact(!opening.open));
      }
    }
  }
  if (options.chargingCable && state.electric?.pluggedIn !== undefined) {
    add(CABLE_PART, 'Charging Cable', 'ContactSensor', contact(state.electric.pluggedIn));
  }
  if (options.home && state.status?.location) {
    const occupied = distanceMeters(state.status.location, options.home) <= options.home.radiusMeters;
    add(AT_HOME_PART, 'At Home', 'MotionSensor', { occupancySensing: { occupancy: { occupied } } });
  }
  return parts;
}

/**
 * Climate or Remote Start: a device of its own, or a part of the car. As a part, Home's tile for the car reads
 * All Off instead of Locked.
 */
export function matterControl(state: VehicleState, options: MatterVehicleOptions): MatterPart | undefined {
  if (!options.remoteStart) {
    return undefined;
  }
  const on = state.running === true;
  return options.climate
    ? { id: CLIMATE_PART, name: `${options.label} Climate`, type: 'Fan', clusters: { fanControl: { fanModeSequence: OFF_HIGH, ...fanAttributes(on) } } }
    : { id: REMOTE_START_PART, name: `${options.label} Remote Start`, type: 'OnOffOutlet', clusters: { onOff: { onOff: on } } };
}

/** A part Homebridge saved from an earlier run, for a sensor this run has not heard about yet. Undefined when it is turned off now. */
export function cachedPart(cached: { id?: unknown; displayName?: unknown; clusters?: unknown }, options: MatterVehicleOptions): MatterPart | undefined {
  const { id, displayName, clusters } = cached;
  if (typeof id !== 'string' || typeof clusters !== 'object' || clusters === null) {
    return undefined;
  }
  const wanted =
    id === CABLE_PART ? options.chargingCable : id === AT_HOME_PART ? options.home !== undefined : id.startsWith(OPENING_PREFIX) && options.exposeOpenings;
  if (!wanted) {
    return undefined;
  }
  const type = id === AT_HOME_PART ? 'MotionSensor' : 'ContactSensor';
  return { id, name: typeof displayName === 'string' ? displayName : `${options.label} ${id}`, type, clusters: clusters as Clusters };
}

/** The EV battery as a Matter power source. Charge is in half percents. */
export function matterBattery(state: VehicleState): Record<string, unknown> | undefined {
  const battery = state.electric && batteryState(state.electric);
  return battery
    ? {
        batPercentRemaining: battery.level * 2,
        batChargeLevel: battery.lowBattery ? 1 : 0, // Warning, Ok
        batChargeState: battery.chargingState === 1 ? 1 : 3, // IsCharging, IsNotCharging
      }
    : undefined;
}
