import { ApiHttpError, ClientKeyRejectedError, UnsupportedError } from './client';
import { classifyError, type SignalCommand, type VehicleApi, type VehicleCommand } from './api';
import type { ElectricStatus, Generation, PrepareCapabilities, RemoteStatus } from './parse';
import type { PollOutcome } from './poller';
import { allLocked, hatchLocked, lockCommandConfirmed } from './state';
import { AUTO_LOCK, type AutoLockState, type AutoLockStore, decideAutoLock, emptyAutoLockState } from './autolock';
import { redact } from './redact';

export interface VehicleState {
  status?: RemoteStatus;
  electric?: ElectricStatus;
  running?: boolean;
}

export interface ControllerListener {
  stateChanged(state: VehicleState): void;
  commandFailed(command: VehicleCommand, reason: string): void;
}

export interface ControllerLog {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export interface ControllerOptions {
  remoteStart: boolean;
  exposeBattery: boolean;
  prepare?: PrepareCapabilities;
  /** lock, unlock and auto-lock also cover the hatch. Only for a vehicle with the remote hatch command. */
  combineLocks?: boolean;
  verifyDelaysMs?: number[];
  electricHint?: boolean;
  staleReportMs?: number;
  wakeStore?: WakeStore;
  wakeWaitDelaysMs?: number[];
  interestWakeMs?: number;
  interestWakeStore?: InterestWakeStore;
  onActivity?: () => void;
  /** Ask for an update at this time, if the next one would come later. */
  onDue?: (at: number) => void;
  /** The vehicle has the remote hazard lights command. */
  hazards?: boolean;
  evChargingRefreshMs?: number;
  evWakeStore?: WakeStore;
  doorCheckOnCharge?: boolean;
  /** `afterMs` undefined: off until HomeKit turns it on. `onSetting` saves a change made in HomeKit (minutes, or undefined for off). */
  autoLock?: { afterMs?: number; store?: AutoLockStore; onSetting?: (minutes: number | undefined) => void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WakeStore {
  load(): number | undefined;
  save(wokeAt: number): void;
}

export interface InterestWakeStore {
  load(): number[] | undefined;
  save(wakes: number[]): void;
}

// OneApp reads 3 x 10 s, but a 21MM bZ has taken 31 s to report a lock.
export const DEFAULT_VERIFY_DELAYS_MS = [10_000, 10_000, 10_000, 10_000, 10_000, 10_000];
export const MAX_INTEREST_WAKES_PER_DAY = 8;
export const INTEREST_IGNORED_AFTER_START_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WAKE_WAIT_DELAYS_MS = [20_000, 20_000, 20_000, 30_000, 30_000];
// A door report wanted for a new charging session still waits this long after any other wake.
export const CHARGE_CHECK_SPACING_MS = 5 * 60 * 1000;
const EV_SNAPSHOT_FRESH_MS = 5 * 60 * 1000;
const IDENTIFY_FLASH_MS = 10_000;
const IDENTIFY_SPACING_MS = 60_000;
const HAZARDS_OFF_TRIES = 3;
const PARK_MS = 12 * 60 * 60 * 1000;
const STATUS_RETRY_MS = 5_000;
const FORBIDDEN_BEFORE_PARK = 3;

const severity: Record<PollOutcome, number> = { ok: 0, failed: 1, rateLimited: 2, fatal: 3 };

export class VehicleController {
  readonly state: VehicleState = {};
  private pending?: VehicleCommand;
  private electricParkedUntil = 0;
  private electricRefusals = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delays: number[];
  private lastWake?: number;
  private refreshUnsupported = false;
  private waking = false;
  private lastEvWake?: number;
  private telemetryParkedUntil = 0;
  private evRefreshUnsupported = false;
  private chargeCheckDue = false;
  private interestWakes?: number[];
  private autoLockState?: AutoLockState;
  private readonly startedAt: number;
  private autoLockReason?: string;
  private autoLockAfterMs?: number;
  /** A lock or unlock Toyota shows as done, on a car report older than the command. */
  private unproven?: { command: 'lock' | 'unlock'; sentAt: number };
  private identifiedAt?: number;

  constructor(
    readonly vin: string,
    private readonly generation: Generation,
    private readonly api: VehicleApi,
    private readonly options: ControllerOptions,
    private readonly listener: ControllerListener,
    private readonly log: ControllerLog,
  ) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.delays = options.verifyDelaysMs ?? DEFAULT_VERIFY_DELAYS_MS;
    this.startedAt = this.now();
    this.autoLockAfterMs = options.autoLock?.afterMs;
  }

  /** HomeKit's auto-lock timeout: 0 when off. */
  autoLockSeconds(): number {
    return this.autoLockAfterMs === undefined ? 0 : Math.round(this.autoLockAfterMs / 1000);
  }

  /** Change auto-lock from HomeKit. 0 turns it off; anything else is rounded to whole minutes, 1 minute to 24 hours. */
  setAutoLockSeconds(seconds: number): number {
    if (!this.options.autoLock) {
      return this.autoLockSeconds();
    }
    const minutes = !Number.isFinite(seconds) || seconds <= 0 ? undefined : Math.min(Math.max(Math.round(seconds / 60), 1), 24 * 60);
    const afterMs = minutes === undefined ? undefined : minutes * 60_000;
    if (afterMs === this.autoLockAfterMs) {
      return this.autoLockSeconds();
    }
    this.autoLockAfterMs = afterMs;
    // Start the count again, so a long-unlocked car is not locked the moment the setting changes.
    const lastUserUnlock = this.loadAutoLockState().lastUserUnlock;
    this.autoLockState = { ...emptyAutoLockState(), ...(lastUserUnlock === undefined ? {} : { lastUserUnlock }) };
    this.autoLockReason = undefined;
    this.saveAutoLockState();
    try {
      this.options.autoLock.onSetting?.(minutes);
    } catch (error) {
      this.log.warn(`Could not save the auto-lock setting: ${describe(error)}`);
    }
    this.log.info(minutes === undefined ? 'Auto-lock turned off in HomeKit.' : `Auto-lock set in HomeKit to ${minutes} min.`);
    return this.autoLockSeconds();
  }

  get commandPending(): boolean {
    return this.pending !== undefined;
  }

  get electricLike(): boolean {
    return this.state.electric?.batteryPercent !== undefined || this.options.electricHint === true;
  }

  async poll(): Promise<PollOutcome> {
    let worst: PollOutcome = 'ok';
    this.lastError = undefined;
    const note = (error: unknown, what: string): void => {
      const outcome = classifyError(error);
      if (severity[outcome] > severity[worst]) {
        worst = outcome;
      }
      this.log.debug(`${what} failed: ${describe(error)}`);
      this.lastError = `${what}: ${describe(error)}`;
    };

    try {
      this.state.status = await this.api.readStatus(this.vin, this.generation);
    } catch (error) {
      note(error, 'status read');
      this.emit();
      return worst;
    }
    this.checkUnproven();

    if (this.options.exposeBattery && this.now() >= this.electricParkedUntil) {
      try {
        const wasCharging = this.state.electric?.charging;
        this.state.electric = await this.api.readElectric(this.vin, this.generation);
        this.electricRefusals = 0;
        if (this.state.electric.charging !== true) {
          this.chargeCheckDue = false;
        } else if (wasCharging === false) {
          this.chargeCheckDue = this.options.doorCheckOnCharge === true;
        }
      } catch (error) {
        const refusal = endpointRefusal(error);
        if (refusal === 'permanent' || (refusal === 'forbidden' && ++this.electricRefusals >= FORBIDDEN_BEFORE_PARK)) {
          this.electricParkedUntil = this.now() + PARK_MS;
          this.electricRefusals = 0;
          this.log.debug('EV status is not available for this vehicle; not asking again for 12 hours.');
        } else if (refusal === 'forbidden') {
          this.log.debug(`EV status read refused (${describe(error)}); not parking it yet, since Toyota also answers 403 during outages.`);
        } else {
          note(error, 'EV status read');
        }
      }
    }

    if (this.options.remoteStart && worst === 'ok') {
      try {
        this.state.running = await this.api.readRunning(this.vin, this.generation, this.electricLike);
      } catch (error) {
        note(error, 'engine status read');
      }
    }

    this.emit();
    if (this.state.running === true) {
      this.activity();
    }
    if (worst === 'ok') {
      worst = await this.refreshIfStale();
    }
    if (worst === 'ok') {
      worst = await this.checkDoorsAfterPlugIn();
    }
    if (worst === 'ok') {
      await this.refreshElectricIfStale();
      await this.autoLockStep(true);
    }
    this.log.debug(`Poll ${worst}: ${this.summary()}.`);
    return worst;
  }

  lastError?: string;

  private async refreshIfStale(): Promise<PollOutcome> {
    const staleMs = this.options.staleReportMs ?? 0;
    if (staleMs <= 0 || !this.wakeAllowed(staleMs)) {
      return 'ok';
    }
    return this.wake(staleMs);
  }

  private async checkDoorsAfterPlugIn(): Promise<PollOutcome> {
    const status = this.state.status;
    if (!this.chargeCheckDue || this.refreshUnsupported || this.pending || this.waking || !status) {
      return 'ok';
    }
    const chargeSeenAtMs = this.state.electric?.reportedAtMs;
    if (status.reportedAtMs !== undefined && chargeSeenAtMs !== undefined && status.reportedAtMs >= chargeSeenAtMs) {
      this.chargeCheckDue = false;
      return 'ok';
    }
    this.lastWake ??= this.options.wakeStore?.load();
    const sinceWake = this.lastWake === undefined ? undefined : this.now() - this.lastWake;
    if (sinceWake !== undefined && sinceWake >= 0 && sinceWake < CHARGE_CHECK_SPACING_MS) {
      return 'ok';
    }
    this.chargeCheckDue = false;
    return this.wake(CHARGE_CHECK_SPACING_MS, 'Charging started');
  }

  noteInterest(): void {
    const minimumMs = this.options.interestWakeMs ?? 0;
    const now = this.now();
    if (minimumMs <= 0 || now - this.startedAt < INTEREST_IGNORED_AFTER_START_MS || !this.wakeAllowed(minimumMs)) {
      return;
    }
    this.log.debug('HomeKit read the doors and the report is old enough to ask for a fresh one.');
    this.interestWakes ??= this.options.interestWakeStore?.load() ?? [];
    this.interestWakes = this.interestWakes.filter((t) => now - t >= 0 && now - t < DAY_MS);
    if (this.interestWakes.length >= MAX_INTEREST_WAKES_PER_DAY) {
      return;
    }
    this.interestWakes.push(now);
    try {
      this.options.interestWakeStore?.save(this.interestWakes);
    } catch (error) {
      this.log.debug(`Could not save the interest-wake times: ${describe(error)}`);
    }
    void this.wake(minimumMs, 'The Home app is showing the vehicle');
  }

  private wakeAllowed(minimumMs: number): boolean {
    const status = this.state.status;
    if (this.refreshUnsupported || this.pending || this.waking || !status) {
      return false;
    }
    const now = this.now();
    if (status.reportedAtMs !== undefined && now - status.reportedAtMs < minimumMs) {
      return false;
    }
    this.lastWake ??= this.options.wakeStore?.load();
    return !(this.lastWake !== undefined && now - this.lastWake >= 0 && now - this.lastWake < minimumMs);
  }

  private async wake(retryMs: number, reason?: string): Promise<PollOutcome> {
    this.waking = true;
    try {
      return await this.wakeOnce(retryMs, reason);
    } catch (error) {
      this.log.warn(`Unexpected error while asking for a fresh report: ${describe(error)}`);
      return 'ok';
    } finally {
      this.waking = false;
    }
  }

  // Called before sending, so a failure or a crash still waits a full interval.
  private recordWake(now: number): void {
    this.lastWake = now;
    try {
      this.options.wakeStore?.save(now);
    } catch (error) {
      this.log.debug(`Could not save the wake time: ${describe(error)}`);
    }
  }

  private async wakeOnce(retryMs: number, reason?: string): Promise<PollOutcome> {
    const now = this.now();
    const reportedAtMs = this.state.status?.reportedAtMs;
    this.recordWake(now);
    const age = reportedAtMs === undefined ? 'has no report time' : `is ${formatAge(now - reportedAtMs)} old`;
    const retry = formatAge(retryMs);
    this.log.info(`${reason ? `${reason}: the` : 'The'} vehicle's last report ${age}; asking it for a fresh one.`);
    try {
      await this.api.requestRefresh(this.vin, this.generation);
    } catch (error) {
      if (error instanceof UnsupportedError) {
        this.refreshUnsupported = true;
        this.log.info(`${describe(error)} Lock state will be as fresh as the vehicle's own reports.`);
        return 'ok';
      }
      this.log.warn(`Toyota refused the request for a fresh report: ${describe(error)} Trying again in ${retry} at the earliest.`);
      this.lastError = `fresh report request: ${describe(error)}`;
      const outcome = classifyError(error);
      return outcome === 'rateLimited' ? outcome : 'ok';
    }
    this.activity();
    const evReportedAtMs = this.state.electric?.reportedAtMs;
    const evFresh = evReportedAtMs !== undefined && now - evReportedAtMs < EV_SNAPSHOT_FRESH_MS;
    if (!evFresh && (this.options.evChargingRefreshMs ?? 0) > 0 && this.options.exposeBattery && this.electricLike && !this.evRefreshUnsupported && this.now() >= this.electricParkedUntil) {
      await this.sendElectricRefresh('alongside the door report');
    }
    for (const delay of this.options.wakeWaitDelaysMs ?? DEFAULT_WAKE_WAIT_DELAYS_MS) {
      await this.sleep(delay);
      let fresh: RemoteStatus;
      try {
        fresh = await this.api.readStatus(this.vin, this.generation);
      } catch (error) {
        if (classifyError(error) !== 'failed') {
          break;
        }
        this.log.debug(`Read while waiting for a fresh report failed; trying again: ${describe(error)}`);
        continue;
      }
      if (fresh.reportedAtMs !== undefined && (reportedAtMs === undefined || fresh.reportedAtMs > reportedAtMs)) {
        this.state.status = fresh;
        this.emit();
        this.log.info(`The vehicle sent a fresh report (${fresh.reportedAt ?? 'no report time'}).`);
        return 'ok';
      }
    }
    this.log.info(`The vehicle has not sent a fresh report yet; a later poll will show it if it arrives. Next request in ${retry} at the earliest.`);
    return 'ok';
  }

  private async refreshElectricIfStale(): Promise<void> {
    const intervalMs = this.options.evChargingRefreshMs ?? 0;
    const electric = this.state.electric;
    if (intervalMs <= 0 || !this.options.exposeBattery || this.evRefreshUnsupported || this.pending || this.waking || electric?.charging !== true) {
      return;
    }
    if (this.now() < this.electricParkedUntil) {
      return;
    }
    const now = this.now();
    if (electric.reportedAtMs !== undefined && now - electric.reportedAtMs < intervalMs) {
      return;
    }
    this.lastEvWake ??= this.options.evWakeStore?.load();
    if (this.lastEvWake !== undefined && now - this.lastEvWake >= 0 && now - this.lastEvWake < intervalMs) {
      return;
    }
    const age = electric.reportedAtMs === undefined ? 'has no report time' : `is ${formatAge(now - electric.reportedAtMs)} old`;
    this.log.info(`Charging, and the EV battery report (${electric.batteryPercent ?? '?'}%) ${age}; asking the vehicle for a fresh one.`);
    this.waking = true;
    try {
      if (!(await this.sendElectricRefresh())) {
        return;
      }
      this.activity();
      const before = electric.reportedAtMs;
      for (const delay of this.options.wakeWaitDelaysMs ?? DEFAULT_WAKE_WAIT_DELAYS_MS) {
        await this.sleep(delay);
        let fresh: ElectricStatus;
        try {
          fresh = await this.api.readElectric(this.vin, this.generation);
        } catch (error) {
          if (classifyError(error) !== 'failed') {
            break;
          }
          this.log.debug(`EV read while waiting for a fresh snapshot failed; trying again: ${describe(error)}`);
          continue;
        }
        if (fresh.reportedAtMs !== undefined && (before === undefined || fresh.reportedAtMs > before)) {
          this.state.electric = fresh;
          this.emit();
          this.log.info(`The vehicle sent a fresh EV report: ${fresh.batteryPercent ?? '?'}%${fresh.charging === true ? ', charging' : fresh.charging === false ? ', not charging' : ''} (${fresh.reportedAt}).`);
          return;
        }
      }
      this.log.info(`No fresh EV report yet; a later update will show it if it arrives. Next request in ${formatAge(intervalMs)} at the earliest.`);
      return;
    } finally {
      this.waking = false;
    }
  }

  // A refusal, even a 429, is about this one endpoint: status reads keep working,
  // so it must not back the poller off or hold up auto-lock.
  private async sendElectricRefresh(context?: string): Promise<boolean> {
    const now = this.now();
    this.lastEvWake = now;
    try {
      this.options.evWakeStore?.save(now);
    } catch (error) {
      this.log.debug(`Could not save the EV refresh time: ${describe(error)}`);
    }
    try {
      await this.api.requestElectricRefresh(this.vin, this.generation);
      this.log.debug(`EV refresh accepted${context ? ` ${context}` : ''}.`);
      return true;
    } catch (error) {
      if (error instanceof UnsupportedError || endpointRefusal(error) === 'permanent') {
        this.evRefreshUnsupported = true;
        this.log.info(`This vehicle does not accept EV refresh requests (${describe(error)}); the charge level will be as fresh as the vehicle's own uploads.`);
        return false;
      }
      this.log.warn(`Toyota refused the EV refresh${context ? ` ${context}` : ''}: ${describe(error)}`);
      return false;
    }
  }

  private loadAutoLockState(): AutoLockState {
    this.autoLockState ??= this.options.autoLock?.store?.load() ?? emptyAutoLockState();
    return this.autoLockState;
  }

  private saveAutoLockState(): void {
    try {
      if (this.autoLockState) {
        this.options.autoLock?.store?.save(this.autoLockState);
      }
    } catch (error) {
      this.log.debug(`Could not save auto-lock state: ${describe(error)}`);
    }
  }

  private lockView(): RemoteStatus | undefined {
    const status = this.state.status;
    return status && this.options.combineLocks ? { ...status, doorsLocked: allLocked(status) } : status;
  }

  private superseded(state: AutoLockState): boolean {
    return this.pending !== undefined || this.autoLockState !== state;
  }

  private async autoLockStep(mayWake: boolean): Promise<void> {
    const afterMs = this.autoLockAfterMs;
    const status = this.lockView();
    if (afterMs === undefined || !status || this.pending || this.waking) {
      return;
    }
    try {
      const state = this.loadAutoLockState();
      let telemetry;
      let running = this.state.running;
      if (status.doorsLocked === false) {
        if (this.now() >= this.telemetryParkedUntil) {
          try {
            telemetry = await this.api.readTelemetry(this.vin, this.generation);
          } catch (error) {
            if (endpointRefusal(error) !== undefined) {
              this.telemetryParkedUntil = this.now() + PARK_MS;
              this.log.debug(`Telemetry is not available for this vehicle (${describe(error)}); auto-lock uses the reported position instead, and telemetry is not asked again for 12 hours.`);
            } else {
              this.log.debug(`Telemetry read for auto-lock failed: ${describe(error)}`);
            }
          }
        }
        if (running === undefined) {
          try {
            running = await this.api.readRunning(this.vin, this.generation, this.electricLike);
          } catch (error) {
            this.log.debug(`Engine status read for auto-lock failed: ${describe(error)}`);
          }
        }
        if (this.superseded(state)) {
          return;
        }
      }
      const now = this.now();
      const decision = decideAutoLock(state, { status: this.lockView() ?? status, telemetry, running, now, afterMs });
      this.saveAutoLockState();
      if (decision.action === 'none') {
        if (decision.reason !== this.autoLockReason && status.doorsLocked === false) {
          this.log[decision.warn ? 'warn' : 'debug'](`Auto-lock is not locking yet: ${decision.reason}.`);
        }
        this.autoLockReason = decision.reason;
        if (decision.dueAt !== undefined) {
          this.options.onDue?.(decision.dueAt);
        }
        return;
      }
      this.autoLockReason = undefined;
      if (decision.action === 'wake') {
        if (!mayWake || this.refreshUnsupported) {
          return;
        }
        state.evidenceWakes++;
        state.lastEvidenceWake = now;
        this.saveAutoLockState();
        await this.wake(AUTO_LOCK.wakeIntervalMs, decision.reason);
        if (this.superseded(state)) {
          return;
        }
        await this.autoLockStep(false);
        return;
      }
      if (this.superseded(state)) {
        return;
      }
      state.attempts++;
      state.lastAttempt = now;
      this.saveAutoLockState();
      const since = state.unlockedSince === undefined ? 'a while' : formatAge(now - state.unlockedSince);
      this.log.info(`Auto-lock: the doors have been unlocked for ${since} with the car parked and closed; locking (attempt ${state.attempts} of ${AUTO_LOCK.maxAttempts}).`);
      await this.command('lock');
    } catch (error) {
      this.log.warn(`Auto-lock step failed unexpectedly: ${describe(error)}`);
    }
  }

  private summary(): string {
    const parts: string[] = [];
    const status = this.state.status;
    if (status) {
      const lock = status.doorsLocked === true ? 'locked' : status.doorsLocked === false ? 'unlocked' : 'lock unknown';
      const open = status.openings.filter((o) => o.open === true).map((o) => o.label);
      const age = status.reportedAtMs === undefined ? 'no report time' : `report ${formatAge(this.now() - status.reportedAtMs)} old`;
      parts.push(`doors ${lock}${open.length > 0 ? `, open: ${open.join(', ')}` : ''}, ${age}`);
    } else {
      parts.push('no status yet');
    }
    const electric = this.state.electric;
    if (electric?.batteryPercent !== undefined) {
      const evAge = electric.reportedAtMs === undefined ? '' : `, EV report ${formatAge(this.now() - electric.reportedAtMs)} old`;
      parts.push(`EV battery ${Math.round(electric.batteryPercent)}%${electric.charging === true ? ', charging' : electric.charging === false ? ', not charging' : ''}${electric.pluggedIn === true ? ', plugged in' : electric.pluggedIn === false ? ', unplugged' : ''}${evAge}`);
    }
    if (this.state.running !== undefined) {
      parts.push(`engine ${this.state.running ? 'running' : 'off'}`);
    }
    return parts.join('; ');
  }

  private activity(): void {
    try {
      this.options.onActivity?.();
    } catch (error) {
      this.log.debug(`Could not speed up polling: ${describe(error)}`);
    }
  }

  /** Resolves with the reason when the command failed or was refused. */
  async command(command: VehicleCommand): Promise<string | undefined> {
    this.log.debug(`Command ${command} requested.`);
    if (this.pending === command) {
      this.log.debug(`Ignoring a repeated ${command}: it is already in progress.`);
      return undefined;
    }
    if (this.pending) {
      this.log.warn(`Ignoring ${command}: ${this.pending} is still in progress.`);
      this.listener.commandFailed(command, 'another command is in progress');
      return 'another command is in progress';
    }
    this.pending = command;
    const requestedAt = this.now();
    if (command === 'lock' || command === 'unlock') {
      this.unproven = undefined;
    }
    if (command === 'unlock' && this.options.autoLock && this.autoLockAfterMs !== undefined) {
      this.autoLockState = { ...emptyAutoLockState(), lastUserUnlock: this.now() };
      this.saveAutoLockState();
    }
    try {
      if (command === 'remoteStart' && this.options.prepare) {
        const blocked = await this.prepareForStart(this.options.prepare);
        if (blocked) {
          this.log.warn(`Remote start was not sent: ${blocked}.`);
          this.pending = undefined;
          this.emit();
          this.listener.commandFailed(command, blocked);
          return blocked;
        }
      }
      const failure =
        this.options.combineLocks && (command === 'lock' || command === 'unlock')
          ? await this.lockOrUnlockAll(command)
          : await this.sendAndConfirm(command, true);
      if (failure) {
        this.listener.commandFailed(command, failure);
      } else if (command === 'lock' || command === 'unlock') {
        this.noteUnproven(command, requestedAt);
      }
      return failure;
    } finally {
      this.pending = undefined;
      this.activity();
    }
  }

  // Toyota can show a lock as done before the car uploads a report of its own.
  private noteUnproven(command: 'lock' | 'unlock', sentAt: number): void {
    const reportedAtMs = this.state.status?.reportedAtMs;
    if (reportedAtMs !== undefined && reportedAtMs < sentAt) {
      this.unproven = { command, sentAt };
      this.log.debug(`Toyota shows the ${command} as done, but the car's last report is older than the request; checking it against the next one.`);
    }
  }

  private checkUnproven(): void {
    const unproven = this.unproven;
    const status = this.lockView();
    if (!unproven || this.pending || status?.reportedAtMs === undefined || status.reportedAtMs < unproven.sentAt || status.doorsLocked === null) {
      return;
    }
    this.unproven = undefined;
    if (status.doorsLocked === (unproven.command === 'lock')) {
      this.log.info(`The car's own report confirms the ${unproven.command}.`);
    } else {
      this.log.warn(`Toyota showed the ${unproven.command} as done, but the car's next report says ${status.doorsLocked ? 'locked' : 'unlocked'}; it did not take effect or was changed since.`);
    }
  }

  /** HomeKit's Identify: flash the hazard lights for a few seconds. */
  async identify(): Promise<void> {
    if (!this.options.hazards) {
      this.log.info('HomeKit asked the vehicle to identify itself, but it has no remote hazard lights command.');
      return;
    }
    const now = this.now();
    if (this.pending || (this.identifiedAt !== undefined && now - this.identifiedAt < IDENTIFY_SPACING_MS)) {
      this.log.info('HomeKit asked the vehicle to identify itself; not flashing the lights again so soon or during another command.');
      return;
    }
    this.identifiedAt = now;
    this.log.info('HomeKit asked the vehicle to identify itself; flashing the hazard lights.');
    // Even a failed request may have reached the car, so always send off.
    await this.signal('hazardsOn');
    await this.sleep(IDENTIFY_FLASH_MS);
    for (let attempt = 1; attempt <= HAZARDS_OFF_TRIES; attempt++) {
      if (await this.signal('hazardsOff')) {
        this.log.info('Toyota accepted the request to turn the hazard lights off.');
        return;
      }
      await this.sleep(IDENTIFY_FLASH_MS);
    }
    this.log.warn('Toyota did not accept the request to turn the hazard lights off; check the car, or turn them off in the Toyota app.');
  }

  private async signal(command: SignalCommand): Promise<boolean> {
    try {
      await this.api.sendCommand(command, this.vin, this.generation, this.electricLike);
      return true;
    } catch (error) {
      this.log.warn(`${command} failed: ${describe(error)}`);
      return false;
    }
  }

  private async lockOrUnlockAll(command: 'lock' | 'unlock'): Promise<string | undefined> {
    let failure = await this.sendAndConfirm(command, false);
    // Some vehicles move the hatch with the doors, so only send its command when the report still differs.
    const hatch = this.state.status ? hatchLocked(this.state.status) : null;
    if (!failure && hatch !== null && hatch !== (command === 'lock')) {
      failure = await this.sendAndConfirm(command === 'lock' ? 'lockTrunk' : 'unlockTrunk', false);
      failure &&= `hatch: ${failure}`;
    }
    this.pending = undefined;
    this.emit();
    return failure;
  }

  private async sendAndConfirm(command: VehicleCommand, last: boolean): Promise<string | undefined> {
    try {
      await this.api.sendCommand(command, this.vin, this.generation, this.electricLike);
    } catch (error) {
      this.log.warn(`${command} failed: ${describe(error)}`);
      return describe(error);
    }
    const sentAt = this.now();
    this.log.info(`${command} accepted by Toyota; waiting for the vehicle to report.`);
    const settle = (): void => {
      if (last) {
        this.pending = undefined;
      }
      this.emit();
    };
    let readError: unknown;
    for (const delay of this.delays) {
      await this.sleep(delay);
      try {
        if (readsStatus(command)) {
          this.state.status = await this.api.readStatus(this.vin, this.generation);
        } else {
          this.state.running = await this.api.readRunning(this.vin, this.generation, this.electricLike);
        }
        readError = undefined;
      } catch (error) {
        // One failed read (Toyota answers 500/503 in bursts) should not abandon
        // an accepted command; a rate limit or sign-in problem should.
        readError = error;
        if (classifyError(error) !== 'failed') {
          break;
        }
        this.log.debug(`Read while confirming ${command} failed; trying again: ${describe(error)}`);
        continue;
      }
      if (this.confirmed(command)) {
        settle();
        this.log.info(`${command} confirmed after ${Math.round((this.now() - sentAt) / 1000)} s.`);
        return undefined;
      }
    }
    if (readError !== undefined) {
      this.log.warn(`Could not confirm ${command}: ${describe(readError)}`);
      settle();
      return describe(readError);
    }
    if (readsStatus(command) && (await this.confirmFromFreshReport(command))) {
      settle();
      this.log.info(`${command} confirmed by a fresh report after ${Math.round((this.now() - sentAt) / 1000)} s.`);
      return undefined;
    }
    this.log.warn(`${command} was accepted but the vehicle has not reported the change yet; showing its last report.`);
    settle();
    return 'not confirmed by the vehicle yet';
  }

  // The car often acts on a command without uploading a new report, so ask for
  // one before calling the command failed.
  private async confirmFromFreshReport(command: VehicleCommand): Promise<boolean> {
    if (this.refreshUnsupported) {
      return false;
    }
    if (!this.waking) {
      this.recordWake(this.now());
      this.log.info(`The vehicle has not reported the ${command} yet; asking it for a fresh report.`);
      try {
        await this.api.requestRefresh(this.vin, this.generation);
      } catch (error) {
        this.refreshUnsupported = error instanceof UnsupportedError;
        this.log.warn(`Could not ask for a fresh report to confirm ${command}: ${describe(error)}`);
        return false;
      }
    }
    for (const delay of this.options.wakeWaitDelaysMs ?? DEFAULT_WAKE_WAIT_DELAYS_MS) {
      await this.sleep(delay);
      try {
        this.state.status = await this.api.readStatus(this.vin, this.generation);
      } catch (error) {
        if (classifyError(error) !== 'failed') {
          return false;
        }
        this.log.debug(`Read while waiting for a fresh report failed; trying again: ${describe(error)}`);
        continue;
      }
      if (this.confirmed(command)) {
        return true;
      }
    }
    return false;
  }

  private async prepareForStart(capabilities: PrepareCapabilities): Promise<string | undefined> {
    try {
      this.state.status = await this.readStatusRetryingOnce();
    } catch (error) {
      return `could not read the vehicle status first (${describe(error)})`;
    }
    this.emit();

    const steps: PrepareStep[] = [
      {
        label: 'lock the doors',
        command: 'lock',
        needed: (s) => s.doorsLocked === false,
        supported: true,
      },
      {
        label: 'close the windows',
        command: 'closeWindows',
        needed: (s) => s.openings.some((o) => o.kind === 'window' && o.open === true),
        supported: capabilities.closeWindows,
      },
      {
        label: 'close the moonroof',
        command: 'closeMoonroof',
        needed: (s) => s.openings.some((o) => o.kind === 'roof' && o.open === true),
        supported: capabilities.closeMoonroof,
      },
      {
        label: 'lock the hatch',
        command: 'lockTrunk',
        needed: (s) => s.openings.some((o) => o.kind === 'trunk' && o.locked === false),
        supported: capabilities.lockTrunk,
      },
    ];

    for (let index = 0; index <= steps.length; index++) {
      const status = this.state.status;
      if (!status) {
        return 'the vehicle status is not available';
      }
      const open = status.openings.filter((o) => (o.kind === 'door' || o.kind === 'hood' || o.kind === 'trunk') && o.open === true);
      if (open.length > 0) {
        return `${open.map((o) => o.label).join(', ')} ${open.length === 1 ? 'is' : 'are'} open`;
      }
      const step = steps[index];
      if (!step) {
        return undefined;
      }
      if (!step.needed(status)) {
        continue;
      }
      if (!step.supported) {
        this.log.warn(`Remote start will go ahead, but this vehicle does not report a remote command to ${step.label}.`);
        continue;
      }
      this.log.info(`Remote start: preparing the vehicle, step: ${step.label}.`);
      const failure = await this.sendAndConfirm(step.command, false);
      if (failure) {
        return `could not ${step.label} first (${failure})`;
      }
    }
    return undefined;
  }

  private async readStatusRetryingOnce(): Promise<RemoteStatus> {
    try {
      return await this.api.readStatus(this.vin, this.generation);
    } catch (error) {
      if (classifyError(error) !== 'failed') {
        throw error;
      }
      this.log.debug(`Status read failed; trying once more: ${describe(error)}`);
      await this.sleep(STATUS_RETRY_MS);
      return this.api.readStatus(this.vin, this.generation);
    }
  }

  private confirmed(command: VehicleCommand): boolean {
    const openings = this.state.status?.openings ?? [];
    switch (command) {
      case 'lock':
        return lockCommandConfirmed(true, this.state.status?.doorsLocked ?? null);
      case 'unlock':
        return lockCommandConfirmed(false, this.state.status?.doorsLocked ?? null);
      case 'remoteStart':
        return this.state.running === true;
      case 'remoteStop':
        return this.state.running === false;
      case 'closeWindows':
        return openings.every((o) => o.kind !== 'window' || o.open !== true);
      case 'closeMoonroof':
        return openings.every((o) => o.kind !== 'roof' || o.open !== true);
      case 'lockTrunk':
        return openings.every((o) => o.kind !== 'trunk' || o.locked !== false);
      case 'unlockTrunk':
        return openings.some((o) => o.kind === 'trunk' && o.locked === false);
    }
  }

  private emit(): void {
    try {
      this.listener.stateChanged(this.state);
    } catch (error) {
      this.log.warn(`Could not update HomeKit: ${describe(error)}`);
    }
  }
}

interface PrepareStep {
  label: string;
  command: VehicleCommand;
  needed: (status: RemoteStatus) => boolean;
  supported: boolean;
}

function readsStatus(command: VehicleCommand): boolean {
  return command !== 'remoteStart' && command !== 'remoteStop';
}

function endpointRefusal(error: unknown): 'permanent' | 'forbidden' | undefined {
  if (error instanceof ApiHttpError && (error.status === 400 || error.status === 404)) {
    return 'permanent';
  }
  if (error instanceof ClientKeyRejectedError || (error instanceof ApiHttpError && error.status === 403)) {
    return 'forbidden';
  }
  return undefined;
}

export function formatAge(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  return `${(ms / 3_600_000).toFixed(1)} hours`;
}

export function describe(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
