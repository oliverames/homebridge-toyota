import { describe, expect, it } from 'vitest';
import { AUTO_LOCK, type AutoLockState, decideAutoLock, emptyAutoLockState } from '../src/autolock';
import type { RemoteStatus } from '../src/parse';

const MIN = 60_000;
const NOW = Date.parse('2026-11-27T22:00:00Z');
const status = (locked: boolean | null, opts: { ageMs?: number; open?: 'door' | 'trunk' | 'hood' | 'window' } = {}): RemoteStatus => ({
  doorsLocked: locked,
  reportedAtMs: NOW - (opts.ageMs ?? MIN),
  openings: [
    { key: 'door:door', kind: 'door', label: 'Door', open: opts.open === 'door', locked },
    { key: 'trunk:hatch', kind: 'trunk', label: 'Hatch', open: opts.open === 'trunk', locked: null },
    { key: 'hood:hood', kind: 'hood', label: 'Hood', open: opts.open === 'hood', locked: null },
    { key: 'window:window', kind: 'window', label: 'Window', open: opts.open === 'window', locked: null },
  ],
});
const parked = { speed: 0, reportedAtMs: NOW - MIN };
const ready = (): AutoLockState => ({ ...emptyAutoLockState(), unlockedSince: NOW - 30 * MIN });
const decide = (state: AutoLockState, s: RemoteStatus, extra: Partial<Parameters<typeof decideAutoLock>[1]> = {}) =>
  decideAutoLock(state, { status: s, telemetry: parked, running: false, now: NOW, afterMs: 10 * MIN, ...extra });

describe('auto-lock policy', () => {
  it('locks an unlocked, parked, closed, idle car with fresh evidence', () => {
    expect(decide(ready(), status(false))).toEqual({ action: 'lock' });
  });
  it('a locked report ends the episode', () => {
    const state: AutoLockState = { ...ready(), attempts: 3, evidenceWakes: 3, lastAttempt: NOW - MIN };
    expect(decide(state, status(true))).toMatchObject({ action: 'none', reason: 'locked' });
    expect(state).toEqual({ attempts: 0, evidenceWakes: 0, unlockedSince: undefined, lastAttempt: undefined, lastEvidenceWake: undefined });
  });
  it('waits until the doors have been unlocked long enough, counting from the report time', () => {
    const state = emptyAutoLockState();
    expect(decide(state, status(false, { ageMs: 2 * MIN }))).toMatchObject({ action: 'none', reason: 'not unlocked long enough' });
    expect(state.unlockedSince).toBe(NOW - 2 * MIN);
  });
  it('stands down after a HomeKit unlock, during cooldown, and at the attempt cap', () => {
    expect(decide({ ...ready(), lastUserUnlock: NOW - 5 * MIN }, status(false))).toMatchObject({ action: 'none', reason: 'unlocked from HomeKit recently' });
    expect(decide({ ...ready(), lastAttempt: NOW - 5 * MIN, attempts: 1 }, status(false))).toMatchObject({ action: 'none', reason: 'cooling down after an attempt' });
    expect(decide({ ...ready(), lastAttempt: NOW - 30 * MIN, attempts: AUTO_LOCK.maxAttempts }, status(false))).toMatchObject({ action: 'none', reason: 'attempt limit reached for this unlock' });
  });
  it('the attempt cap resets six hours after the last attempt', () => {
    const state = { ...ready(), lastAttempt: NOW - 7 * 60 * MIN, attempts: AUTO_LOCK.maxAttempts, evidenceWakes: AUTO_LOCK.maxEvidenceWakes };
    expect(decide(state, status(false)).action).toBe('lock');
    expect(state).toMatchObject({ attempts: 0, evidenceWakes: 0 });
  });
  it('never locks with a door, the hatch or the hood open, or with the engine running; a window does not block', () => {
    for (const open of ['door', 'trunk', 'hood'] as const) {
      expect(decide(ready(), status(false, { open }))).toMatchObject({ action: 'none', reason: 'something is open' });
    }
    expect(decide(ready(), status(false), { running: true })).toMatchObject({ action: 'none', reason: 'the engine or climate is running' });
    expect(decide(ready(), status(false, { open: 'window' })).action).toBe('lock');
  });
  it('asks for a fresh report when the lock report or telemetry is old, within its own limits', () => {
    expect(decide(ready(), status(false, { ageMs: 20 * MIN })).action).toBe('wake');
    expect(decide(ready(), status(false), { telemetry: { speed: 0, reportedAtMs: NOW - 20 * MIN } }).action).toBe('lock');
    expect(decide({ ...ready(), evidenceWakes: AUTO_LOCK.maxEvidenceWakes }, status(false, { ageMs: 20 * MIN }))).toMatchObject({ action: 'none', reason: 'fresh-report limit reached for this unlock' });
    expect(decide({ ...ready(), evidenceWakes: 1, lastEvidenceWake: NOW - 5 * MIN }, status(false, { ageMs: 20 * MIN }))).toMatchObject({ action: 'none', reason: 'waiting for a fresh report' });
  });
  it('locks a car reported off without speed or position, unless it moved since the unlock', () => {
    expect(decide(ready(), status(false), { telemetry: undefined }).action).toBe('lock');
    const moved: AutoLockState = { ...ready(), unlockedAt: { latitude: 44.26, longitude: -72.58 } };
    const away = { ...status(false), location: { latitude: 44.27, longitude: -72.58, reportedAtMs: NOW - MIN } };
    expect(decide(moved, away, { telemetry: undefined })).toMatchObject({ action: 'none', reason: 'the vehicle has moved since it was unlocked' });
    expect(moved.unlockedAt).toEqual({ latitude: 44.27, longitude: -72.58 });
    expect(moved.unlockedSince).toBe(NOW - MIN);
  });
  it('locks on fresh position evidence within 50 m of where it was unlocked, without telemetry', () => {
    const near: AutoLockState = { ...ready(), unlockedAt: { latitude: 44.26, longitude: -72.58 } };
    const here = { ...status(false), location: { latitude: 44.2601, longitude: -72.58, reportedAtMs: NOW - MIN } };
    expect(decide(near, here, { telemetry: undefined })).toEqual({ action: 'lock' });
    expect(near.unlockedAt).toEqual({ latitude: 44.26, longitude: -72.58 });
    const unseen = ready();
    expect(decide(unseen, here, { telemetry: undefined })).toEqual({ action: 'lock' });
    expect(unseen.unlockedAt).toEqual({ latitude: 44.2601, longitude: -72.58 });
  });
  it('does not take a report without positions as closed: asks for a full one, and never locks without it', () => {
    const base = status(false);
    const partial = { ...base, openings: base.openings.map((o) => ({ ...o, open: null })) };
    expect(decide(ready(), partial)).toEqual({ action: 'wake', reason: 'Auto-lock needs to know the doors are closed' });
    expect(decide({ ...ready(), evidenceWakes: AUTO_LOCK.maxEvidenceWakes }, partial)).toMatchObject({ action: 'none', reason: 'the car does not say whether these are closed: Door, Hatch, Hood' });
    const windowOnly = { ...base, openings: base.openings.map((o) => (o.kind === 'window' ? { ...o, open: null } : o)) };
    expect(decide(ready(), windowOnly).action).toBe('lock');
  });
  it('says when a wait is over, so an update can run then', () => {
    expect(decide(emptyAutoLockState(), status(false, { ageMs: 4 * MIN }))).toMatchObject({ dueAt: NOW + 6 * MIN });
    expect(decide({ ...ready(), lastUserUnlock: NOW - 5 * MIN }, status(false))).toMatchObject({ dueAt: NOW + 10 * MIN });
  });
  it('fails closed on unknown lock or engine state, and never locks a moving car', () => {
    expect(decide(ready(), status(false), { telemetry: { speed: 5, reportedAtMs: NOW } })).toMatchObject({ action: 'none', reason: 'the vehicle is moving' });
    expect(decide(ready(), status(null))).toMatchObject({ action: 'none', reason: 'lock state unknown' });
    expect(decide(ready(), status(false), { running: undefined })).toMatchObject({ action: 'none', reason: 'the engine state is unknown' });
  });
});
