import { GENERATIONS, type Generation } from './parse';
import { DEFAULT_APP_VERSION } from './settings';
import { DEFAULT_AUTO_LOCK_MINUTES } from './autolock';

export const MIN_POLL_MINUTES = 5;
export const DEFAULT_POLL_MINUTES = 5;
export const MAX_POLL_MINUTES = 24 * 60;
// Waking the car is opt-in (default 0 = never), off unless the user sets
// staleReportHours at or above the minimum, to protect the 12 V battery.
export const DEFAULT_STALE_REPORT_HOURS = 0;
export const MIN_STALE_REPORT_HOURS = 3;
export const MAX_STALE_REPORT_HOURS = 48;

export const MATTER_CLIMATE = ['separate', 'combined', 'off'] as const;
export type MatterClimate = (typeof MATTER_CLIMATE)[number];
export const REMOTE_START_STYLES = ['auto', 'fan', 'switch'] as const;
export type RemoteStartStyle = (typeof REMOTE_START_STYLES)[number];

export interface ToyotaConfig {
  username: string;
  password: string;
  /** Toyota OneApp public client key (X-API-KEY). Supplied by the user, never bundled. */
  apiKey: string;
  oneTimePasscode?: string;
  /** Limit to one vehicle. Default: every vehicle on the account. */
  vin?: string;
  /** Override Toyota's reported generation (17CY, 17CYPLUS, 21MM, 24MM). */
  generation?: Generation;
  pollIntervalMinutes: number;
  /** Ask the vehicle for a fresh report once its last one is this many hours old. Opt-in, off by default; 0 = never, minimum when set is MIN_STALE_REPORT_HOURS. Each request wakes the car. */
  staleReportHours: number;
  /** While charging, ask for a fresh EV snapshot this often. 0 = never. */
  chargingRefreshMinutes: number;
  /** When charging starts, ask for one fresh door report. Opt-in, off by default. */
  doorCheckOnCharge: boolean;
  /** Opening the vehicle in the Home app asks for a fresh report when the last one is 15+ minutes old. Opt-in, off by default; each request wakes the car. */
  wakeOnHomeAppOpen: boolean;
  /** Minutes the doors must be reported unlocked, with the car parked and closed, before auto-lock locks them. Undefined: off. */
  autoLockMinutes?: number;
  /** One HomeKit lock for the doors and the hatch. On unless `combineLocks` is false. */
  combineLocks: boolean;
  /** The HomeKit accessory. False leaves only the Matter device, and only works with Matter on. On unless `homekitAccessory` is false. */
  homekitAccessory: boolean;
  /** Put the sensors and EV battery on the Matter device, not only the lock. On unless `matter.sensors` is false. */
  matterSensors: boolean;
  /** Climate or Remote Start over Matter: its own tile, part of the car's tile, or not at all. */
  matterClimate: MatterClimate;
  exposeOpenings: boolean;
  exposeBattery: boolean;
  /** Contact sensor for the charging cable. On unless `chargingCable` or `exposeBattery` is false. */
  chargingCable: boolean;
  remoteStartEnabled: boolean;
  /** Fan named Climate or switch named Remote Start. Automatic: a fan on an electric car. */
  remoteStartStyle: RemoteStartStyle;
  /** Lock, close and check the vehicle before Remote Start. On unless `remoteStart.prepare` is false. */
  remoteStartPrepare: boolean;
  /** AppSync key, only needed for 24MM remote commands. */
  graphqlApiKey?: string;
  appVersion: string;
  /** Show this plugin's debug lines in the normal log, without running all of Homebridge in debug mode. */
  debug: boolean;
  /** The vehicle's name in HomeKit; every tile name starts with it. Default: the Toyota nickname. */
  vehicleName?: string;
  /** Home position for the At Home occupancy sensor. */
  home?: { latitude: number; longitude: number; radiusMeters: number };
}

export interface ConfigResult {
  config?: ToyotaConfig;
  errors: string[];
  warnings: string[];
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function choice<T extends string>(value: unknown, choices: readonly T[], name: string, warnings: string[]): T {
  const found = choices.find((c) => c === value);
  if (value !== undefined && !found) {
    warnings.push(`"${name}" must be one of ${choices.join(', ')}; using ${choices[0]}.`);
  }
  return found ?? choices[0]!;
}

export function parseConfig(raw: Record<string, unknown>): ConfigResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const username = optString(raw['username']);
  const password = typeof raw['password'] === 'string' && raw['password'] !== '' ? raw['password'] : undefined;
  const apiKey = optString(raw['apiKey']);
  if (!username) {
    errors.push('"username" (Toyota account email) is required.');
  }
  if (!password) {
    errors.push('"password" is required.');
  }
  if (!apiKey) {
    errors.push('"apiKey" (Toyota OneApp client key) is required. See the README for how to obtain it.');
  }

  let generation: Generation | undefined;
  const rawGeneration = optString(raw['generation']);
  if (rawGeneration) {
    generation = GENERATIONS.find((g) => g === rawGeneration.toUpperCase());
    if (!generation) {
      errors.push(`"generation" must be one of ${GENERATIONS.join(', ')}.`);
    }
  }

  let pollIntervalMinutes = DEFAULT_POLL_MINUTES;
  if (raw['pollIntervalMinutes'] !== undefined) {
    const n = Number(raw['pollIntervalMinutes']);
    if (!Number.isFinite(n)) {
      warnings.push(`"pollIntervalMinutes" is not a number; using ${DEFAULT_POLL_MINUTES}.`);
    } else if (n < MIN_POLL_MINUTES) {
      warnings.push(`"pollIntervalMinutes" below ${MIN_POLL_MINUTES} is not allowed; using ${MIN_POLL_MINUTES}.`);
      pollIntervalMinutes = MIN_POLL_MINUTES;
    } else {
      pollIntervalMinutes = Math.min(Math.floor(n), MAX_POLL_MINUTES);
    }
  }

  let staleReportHours = DEFAULT_STALE_REPORT_HOURS;
  if (raw['staleReportHours'] !== undefined) {
    const n = Number(raw['staleReportHours']);
    if (!Number.isFinite(n) || n < 0) {
      warnings.push(`"staleReportHours" must be 0 or a number of hours; using ${DEFAULT_STALE_REPORT_HOURS}.`);
    } else if (n === 0) {
      staleReportHours = 0;
    } else if (n < MIN_STALE_REPORT_HOURS) {
      warnings.push(`"staleReportHours" below ${MIN_STALE_REPORT_HOURS} is not allowed (each request wakes the car); using ${MIN_STALE_REPORT_HOURS}.`);
      staleReportHours = MIN_STALE_REPORT_HOURS;
    } else {
      staleReportHours = Math.min(n, MAX_STALE_REPORT_HOURS);
    }
  }

  let chargingRefreshMinutes = 30;
  if (raw['chargingRefreshMinutes'] !== undefined) {
    const n = Number(raw['chargingRefreshMinutes']);
    if (!Number.isFinite(n) || n < 0) {
      warnings.push('"chargingRefreshMinutes" must be 0 or a number of minutes; using 30.');
    } else if (n === 0) {
      chargingRefreshMinutes = 0;
    } else {
      if (n < 15) {
        warnings.push('"chargingRefreshMinutes" below 15 is not allowed; using 15.');
      }
      chargingRefreshMinutes = Math.min(Math.max(n, 15), 24 * 60);
    }
  }

  let home: ToyotaConfig['home'];
  const rawHome = raw['home'];
  if (typeof rawHome === 'object' && rawHome !== null) {
    const h = rawHome as Record<string, unknown>;
    const latitude = Number(h['latitude']);
    const longitude = Number(h['longitude']);
    const radius = h['radiusMeters'] === undefined ? 150 : Number(h['radiusMeters']);
    if (Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && !(latitude === 0 && longitude === 0)) {
      home = { latitude, longitude, radiusMeters: Number.isFinite(radius) ? Math.min(Math.max(radius, 50), 5000) : 150 };
    } else {
      warnings.push('"home" needs a valid latitude and longitude; the At Home sensor is off.');
    }
  }

  let autoLockMinutes: number | undefined;
  const autoLock = raw['autoLock'];
  if (typeof autoLock === 'object' && autoLock !== null && (autoLock as Record<string, unknown>)['enabled'] === true) {
    const rawMinutes = (autoLock as Record<string, unknown>)['afterMinutes'];
    const n = rawMinutes === undefined ? DEFAULT_AUTO_LOCK_MINUTES : Number(rawMinutes);
    if (!Number.isFinite(n) || n < 1) {
      warnings.push(`"autoLock.afterMinutes" must be at least 1; using ${DEFAULT_AUTO_LOCK_MINUTES}.`);
      autoLockMinutes = DEFAULT_AUTO_LOCK_MINUTES;
    } else {
      autoLockMinutes = Math.min(n, 24 * 60);
    }
  }

  const remoteStart = raw['remoteStart'];
  const remoteStartEnabled =
    typeof remoteStart === 'object' && remoteStart !== null && (remoteStart as Record<string, unknown>)['enabled'] === true;

  const remoteStartPrepare =
    !(typeof remoteStart === 'object' && remoteStart !== null) || (remoteStart as Record<string, unknown>)['prepare'] !== false;

  const remoteStartStyle = choice((remoteStart as Record<string, unknown> | undefined | null)?.['style'], REMOTE_START_STYLES, 'remoteStart.style', warnings);
  const matter = typeof raw['matter'] === 'object' && raw['matter'] !== null ? (raw['matter'] as Record<string, unknown>) : {};
  const matterClimate = choice(matter['climate'], MATTER_CLIMATE, 'matter.climate', warnings);

  if (errors.length > 0 || !username || !password || !apiKey) {
    return { errors, warnings };
  }
  return {
    errors,
    warnings,
    config: {
      username,
      password,
      apiKey,
      oneTimePasscode: optString(raw['oneTimePasscode']),
      vin: optString(raw['vin'])?.toUpperCase(),
      generation,
      pollIntervalMinutes,
      staleReportHours,
      wakeOnHomeAppOpen: raw['wakeOnHomeAppOpen'] === true,
      chargingRefreshMinutes,
      doorCheckOnCharge: raw['doorCheckOnCharge'] === true,
      autoLockMinutes,
      combineLocks: raw['combineLocks'] !== false,
      homekitAccessory: raw['homekitAccessory'] !== false,
      matterSensors: matter['sensors'] !== false,
      matterClimate,
      remoteStartStyle,
      exposeOpenings: raw['exposeOpenings'] !== false,
      exposeBattery: raw['exposeBattery'] !== false,
      chargingCable: raw['chargingCable'] !== false && raw['exposeBattery'] !== false,
      remoteStartEnabled,
      remoteStartPrepare,
      graphqlApiKey: optString(raw['graphqlApiKey']),
      appVersion: optString(raw['appVersion']) ?? DEFAULT_APP_VERSION,
      debug: raw['debug'] === true,
      vehicleName: optString(raw['vehicleName']),
      home,
    },
  };
}
