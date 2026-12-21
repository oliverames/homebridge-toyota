import { distanceMeters, type RemoteStatus, type Telemetry, type VehicleLocation } from './parse';

export const AUTO_LOCK = {
  maxObservationAgeMs: 5 * 60 * 1000,
  attemptCooldownMs: 10 * 60 * 1000,
  userUnlockGraceMs: 15 * 60 * 1000,
  maxAttempts: 3,
  maxEvidenceWakes: 3,
  episodeResetMs: 6 * 60 * 60 * 1000,
  wakeIntervalMs: 15 * 60 * 1000,
  parkedRadiusMeters: 50,
} as const;

export const DEFAULT_AUTO_LOCK_MINUTES = 10;

export interface AutoLockState {
  unlockedSince?: number;
  lastAttempt?: number;
  attempts: number;
  evidenceWakes: number;
  lastEvidenceWake?: number;
  lastUserUnlock?: number;
  unlockedAt?: { latitude: number; longitude: number };
}

export interface AutoLockStore {
  load(): AutoLockState | undefined;
  save(state: AutoLockState): void;
}

export function isAutoLockState(v: unknown): v is AutoLockState {
  return typeof v === 'object' && v !== null && typeof (v as AutoLockState).attempts === 'number' && typeof (v as AutoLockState).evidenceWakes === 'number';
}

export const emptyAutoLockState = (): AutoLockState => ({ attempts: 0, evidenceWakes: 0 });

export interface AutoLockInput {
  status: RemoteStatus;
  telemetry?: Telemetry;
  running?: boolean;
  now: number;
  afterMs: number;
}

export type AutoLockDecision =
  | { action: 'lock' }
  | { action: 'wake'; reason: string }
  /** `dueAt`: when the reason stops applying, if that is known. */
  | { action: 'none'; reason: string; dueAt?: number; warn?: boolean };

const fresh = (at: number | undefined, now: number): boolean => at !== undefined && now - at >= -60_000 && now - at <= AUTO_LOCK.maxObservationAgeMs;

export function decideAutoLock(state: AutoLockState, input: AutoLockInput): AutoLockDecision {
  const { status, telemetry, running, now } = input;
  if (status.doorsLocked === true) {
    state.unlockedSince = undefined;
    state.unlockedAt = undefined;
    state.lastAttempt = undefined;
    state.lastEvidenceWake = undefined;
    state.attempts = 0;
    state.evidenceWakes = 0;
    return { action: 'none', reason: 'locked' };
  }
  if (status.doorsLocked !== false) {
    return { action: 'none', reason: 'lock state unknown' };
  }
  const seenUnlockedAt = status.reportedAtMs ?? now;
  state.unlockedSince = Math.min(state.unlockedSince ?? seenUnlockedAt, seenUnlockedAt);
  const location: VehicleLocation | undefined = status.location;
  if (location && !state.unlockedAt) {
    state.unlockedAt = { latitude: location.latitude, longitude: location.longitude };
  }

  const lastActivity = Math.max(state.lastAttempt ?? 0, state.lastEvidenceWake ?? 0);
  if (lastActivity > 0 && now - lastActivity >= AUTO_LOCK.episodeResetMs) {
    state.attempts = 0;
    state.evidenceWakes = 0;
  }
  if (state.lastUserUnlock !== undefined && now - state.lastUserUnlock < AUTO_LOCK.userUnlockGraceMs) {
    return { action: 'none', reason: 'unlocked from HomeKit recently', dueAt: state.lastUserUnlock + AUTO_LOCK.userUnlockGraceMs };
  }
  if (now - state.unlockedSince < input.afterMs) {
    return { action: 'none', reason: 'not unlocked long enough', dueAt: state.unlockedSince + input.afterMs };
  }
  if (state.lastAttempt !== undefined && now - state.lastAttempt < AUTO_LOCK.attemptCooldownMs) {
    return { action: 'none', reason: 'cooling down after an attempt' };
  }
  if (state.attempts >= AUTO_LOCK.maxAttempts) {
    return { action: 'none', reason: 'attempt limit reached for this unlock' };
  }
  const mustBeClosed = status.openings.filter((o) => o.kind === 'door' || o.kind === 'trunk' || o.kind === 'hood');
  if (mustBeClosed.some((o) => o.open === true)) {
    return { action: 'none', reason: 'something is open' };
  }
  if (running === true) {
    return { action: 'none', reason: 'the engine or climate is running' };
  }
  // Unattended, so an unknown engine state fails closed, like an unknown speed.
  if (running === undefined) {
    return { action: 'none', reason: 'the engine state is unknown' };
  }
  const telemetryFresh = telemetry !== undefined && fresh(telemetry.reportedAtMs, now) ? telemetry : undefined;
  const locationFresh = location !== undefined && fresh(location.reportedAtMs, now) ? location : undefined;
  // Toyota sometimes sends a lock report without positions. That does not show the doors are closed.
  const unplaced = mustBeClosed.filter((o) => o.open === null).map((o) => o.label);
  if (unplaced.length > 0 || !fresh(status.reportedAtMs, now)) {
    if (state.evidenceWakes >= AUTO_LOCK.maxEvidenceWakes) {
      return unplaced.length > 0
        ? { action: 'none', reason: `the car does not say whether these are closed: ${unplaced.join(', ')}`, warn: true }
        : { action: 'none', reason: 'fresh-report limit reached for this unlock' };
    }
    if (state.lastEvidenceWake !== undefined && now - state.lastEvidenceWake < AUTO_LOCK.wakeIntervalMs) {
      return { action: 'none', reason: 'waiting for a fresh report' };
    }
    return { action: 'wake', reason: unplaced.length > 0 ? 'Auto-lock needs to know the doors are closed' : 'Auto-lock needs a recent report' };
  }
  if (telemetryFresh?.speed !== undefined && telemetryFresh.speed > 0.01) {
    return { action: 'none', reason: 'the vehicle is moving' };
  }
  if (locationFresh && state.unlockedAt && distanceMeters(locationFresh, state.unlockedAt) > AUTO_LOCK.parkedRadiusMeters) {
    state.unlockedSince = seenUnlockedAt;
    state.unlockedAt = { latitude: locationFresh.latitude, longitude: locationFresh.longitude };
    return { action: 'none', reason: 'the vehicle has moved since it was unlocked' };
  }
  return { action: 'lock' };
}
