import { AuthHttpError, type FetchFn, type ToyotaAuth } from './auth';
import type { ToyotaConfig } from './config';
import { type Envelope, findRejection, parseEnvelope, parseJson } from './envelope';
import { isObject, str } from './json';
import type { Generation } from './parse';
import { redact } from './redact';
import { type BackupLogins, FileStore, requiresRefresh, type Session } from './session';
import { expiryMs } from './jwt';
import { API_GATEWAY, GRAPHQL_ENDPOINT, SERVICES_GATEWAY } from './settings';

export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Toyota connected services returned HTTP ${status}${detail(body)}.`);
  }
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403;
  }
  get isRateLimited(): boolean {
    return this.status === 429;
  }
  get isTokenExpired(): boolean {
    return this.isAuthFailure && /jwt expired|token (has )?expired|expired token/i.test(this.body);
  }
}

export class OperationRejectedError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string | undefined,
  ) {
    super(`Toyota rejected the request${code ? ` (${redact(code)})` : ''}: ${message ? redact(message) : 'the vehicle did not accept it'}`);
  }
}

// A single 403 does not blame the client key: Toyota also answers 403 while its gateway is unhealthy.
export class ClientKeyRejectedError extends Error {
  constructor() {
    super(
      'Toyota kept rejecting requests even with a freshly refreshed sign-in. The "apiKey" client key has most likely been rotated; update it in the plugin config.',
    );
  }
}

export class UnsupportedError extends Error {}

export function refusalReason(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const candidates: unknown[] = [];
  const collect = (value: unknown): void => {
    if (!isObject(value)) {
      return;
    }
    candidates.push(value['message'], value['description'], value['detail'], value['reason'], value['errorMessage'], value['error_description']);
    const errors = value['errors'];
    if (Array.isArray(errors)) {
      for (const entry of errors) {
        if (isObject(entry)) {
          candidates.push(entry['message'], entry['detailedDescription'], entry['description']);
        }
      }
    }
    const status = value['status'];
    if (isObject(status) && Array.isArray(status['messages'])) {
      for (const entry of status['messages']) {
        if (isObject(entry)) {
          candidates.push(entry['detailedDescription'], entry['description']);
        }
      }
    }
  };
  collect(parsed);
  if (isObject(parsed)) {
    collect(parsed['payload']);
  }
  for (const candidate of candidates) {
    const text = str(candidate);
    if (text) {
      return redact(text).slice(0, 300);
    }
  }
  return undefined;
}

function detail(body: string): string {
  const reason = refusalReason(body);
  return reason ? `: ${reason}` : '';
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: unknown;
  extraHeaders?: Record<string, string>;
  servicesGateway?: boolean;
}

export interface RequestContext {
  apiKey: string;
  appVersion: string;
  session: Pick<Session, 'accessToken' | 'guid' | 'deviceId'>;
  vin: string;
  generation: Generation;
  correlationId?: string;
}

export function buildHeaders(ctx: RequestContext, route: Route): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${ctx.session.accessToken}`,
    'x-api-key': ctx.apiKey,
    'x-guid': ctx.session.guid,
    'x-channel': 'ONEAPP',
    'x-appbrand': 'T',
    'x-brand': 'T',
    'x-region': 'US',
    'x-appversion': ctx.appVersion,
    'x-osname': 'iOS',
    'x-osversion': '18.0',
    'x-device-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone,
    'x-locale': 'en-US',
    'user-agent': 'homebridge-toyota',
    accept: 'application/json',
    vin: ctx.vin,
    'x-vin': ctx.vin,
    'x-generation': ctx.generation,
    generation: ctx.generation,
    // Some EV routes answer 500 without a correlation id; harmless elsewhere.
    // Uppercase, as the OneApp and RedLink (UUID().uuidString) send it.
    'x-correlationid': ctx.correlationId ?? crypto.randomUUID().toUpperCase(),
  };
  for (const [key, value] of Object.entries(route.extraHeaders ?? {})) {
    headers[key.toLowerCase()] = value;
  }
  if (route.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return headers;
}

export function routeUrl(route: Route): string {
  return new URL(route.path, route.servicesGateway ? SERVICES_GATEWAY : API_GATEWAY).toString();
}

export const routes = {
  vehicles: (): Route => ({ method: 'GET', path: 'v2/vehicle/guid' }),
  status: (g: Generation): Route => ({
    method: 'GET',
    path: g === '17CY' ? 'v2/legacy/remote/status' : 'v1/global/remote/status',
  }),
  engineStatus: (g: Generation): Route => ({
    method: 'GET',
    path: g === '17CY' ? 'v1/legacy/remote/engine-status' : 'v1/global/remote/engine-status',
  }),
  climateStatus: (): Route => ({ method: 'GET', path: 'v1/global/remote/climate-status' }),
  telemetry: (g: Generation): Route =>
    g === '17CY'
      ? { method: 'GET', path: 'v2/telemetry', extraHeaders: { GENERATION: '17CY' } }
      : { method: 'GET', path: 'v3/telemetry', extraHeaders: { GENERATION: g } },
  electricStatus: (version: 'v3' | 'v2' = 'v3'): Route => ({ method: 'GET', path: `${version}/electric/status` }),
  remoteCommand: (command: RemoteCommand, g: Generation, session: Session, vin: string): Route => {
    if (g === '17CY') {
      const legacy = LEGACY_CODES[command];
      if (!legacy) {
        throw new UnsupportedError(`${command} is not available on 17CY vehicles.`);
      }
      const [code, value] = legacy;
      return {
        method: 'POST',
        path: 'v1/legacy/remote/command',
        body: { command: { code, value }, guid: session.guid, deviceId: session.deviceId, deviceType: 'iOS', vin },
      };
    }
    return { method: 'POST', path: 'v1/global/remote/command', body: { command, autoFixPopup: false } };
  },
  refreshStatus: (g: Generation, session: Session, vin: string): Route => {
    if (g === '24MM') {
      throw new UnsupportedError('Requesting a fresh report is not available on 24MM vehicles yet.');
    }
    if (g === '17CY') {
      return {
        method: 'POST',
        path: 'v1/legacy/remote/refresh-status',
        body: { guid: session.guid, deviceId: session.deviceId, deviceType: 'iOS', vin },
      };
    }
    return { method: 'POST', path: 'v1/global/remote/refresh-status', body: { guid: session.guid, deviceId: session.deviceId, vin } };
  },
  electricRefresh: (session: Session, legacyPath = false): Route => ({
    method: 'POST',
    path: legacyPath ? 'v1/global/remote/electric/realtime-status' : 'v2/electric/realtime-status',
    extraHeaders: { 'device-id': session.deviceId },
  }),
  startClimate: (session: Session): Route => ({
    method: 'POST',
    path: 'v2/electric/command',
    body: { command: 'startClimate', remoteHvac: { settingType: 'AUTO', temperature: 68.0, temperatureUnit: 'F' } },
    extraHeaders: { 'device-id': session.deviceId },
  }),
  stopClimate: (session: Session): Route => ({
    method: 'POST',
    path: 'v2/electric/command',
    body: { command: 'stopClimate' },
    extraHeaders: { 'device-id': session.deviceId },
  }),
};

export type RemoteCommand =
  | 'door-lock'
  | 'door-unlock'
  | 'engine-start'
  | 'engine-stop'
  | 'power-window-close'
  | 'sunroof-close'
  | 'trunk-lock'
  | 'trunk-unlock'
  | 'hazard-on'
  | 'hazard-off';

const LEGACY_CODES: Partial<Record<RemoteCommand, [string, number]>> = {
  'door-lock': ['DL', 1],
  'door-unlock': ['DL', 2],
  'engine-start': ['RES', 1],
  'engine-stop': ['RES', 2],
  'hazard-on': ['HZ', 1],
  'hazard-off': ['HZ', 2],
};

export interface ClientLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export function describeSession(session: Session, now: number): string {
  const access = Math.round((session.expiresAt - now) / 60_000);
  const signIn = expiryMs(session.refreshToken);
  const days = signIn === undefined ? undefined : Math.round((signIn - now) / 86_400_000);
  return `access token valid ${access} min${days === undefined ? '' : `, sign-in valid ${days} days`}`;
}

export function networkReason(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === 'string' ? ` (${cause.code})` : '';
    return error.name === 'TimeoutError' || error.name === 'AbortError' ? `timed out${code}` : `${error.name}${code}`;
  }
  return 'unknown error';
}

/** Why a token request got no real answer (5xx, timeout or network failure), or undefined if Toyota did answer. */
function unansweredReason(error: unknown): string | undefined {
  if (error instanceof AuthHttpError) {
    return error.isServerFailure ? `HTTP ${error.status}` : undefined;
  }
  if (error instanceof Error && ['TimeoutError', 'AbortError', 'TypeError'].includes(error.name)) {
    return networkReason(error);
  }
  return undefined;
}

export const FORCED_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
export const KEY_REJECTION_THRESHOLD = 3;
export const REFRESH_RETRY_DELAY_MS = 3000;
/** An idle backup login is renewed once it has less than this left of its 90 days. */
export const BACKUP_RENEW_MS = 45 * 24 * 60 * 60 * 1000;

export interface ClientOptions {
  forcedRefreshCooldownMs?: number;
  keyRejectionThreshold?: number;
  refreshRetryDelayMs?: number;
  backups?: FileStore<BackupLogins>;
}

export class ToyotaClient {
  private session?: Session;
  private inflight?: Promise<Session>;
  private seenMtime?: number;
  private lastForcedRefreshAt?: number;
  private keyRejections = 0;
  private readonly forcedRefreshCooldownMs: number;
  private readonly keyRejectionThreshold: number;
  private readonly refreshRetryDelayMs: number;
  private readonly backups?: FileStore<BackupLogins>;

  constructor(
    private readonly config: ToyotaConfig,
    private readonly auth: ToyotaAuth,
    private readonly store: FileStore<Session>,
    private readonly fetchFn: FetchFn,
    private readonly log: ClientLogger,
    private readonly now: () => number = Date.now,
    options: ClientOptions = {},
  ) {
    this.forcedRefreshCooldownMs = options.forcedRefreshCooldownMs ?? FORCED_REFRESH_COOLDOWN_MS;
    this.keyRejectionThreshold = options.keyRejectionThreshold ?? KEY_REJECTION_THRESHOLD;
    this.refreshRetryDelayMs = options.refreshRetryDelayMs ?? REFRESH_RETRY_DELAY_MS;
    this.backups = options.backups;
  }

  async ensureSession(forceRefresh = false): Promise<Session> {
    this.inflight ??= this.resolveSession(forceRefresh).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  sessionFileChanged(): boolean {
    const mtime = this.store.mtimeMs();
    return mtime !== undefined && mtime !== this.seenMtime;
  }

  private async resolveSession(forceRefresh: boolean): Promise<Session> {
    let session = this.session;
    if (!session || this.sessionFileChanged()) {
      const mtime = this.store.mtimeMs();
      const stored = this.store.load();
      this.seenMtime = mtime;
      if (stored && stored.username.toLowerCase() === this.config.username.toLowerCase()) {
        if (this.session) {
          this.log.info('Using the Toyota sign-in saved from the settings page.');
        }
        session = stored;
        this.session = stored;
      }
    }
    if (session && !forceRefresh && !requiresRefresh(session, this.now())) {
      this.session = session;
      return session;
    }
    if (session) {
      try {
        const started = this.now();
        const refreshed = await this.refreshWithRetry(session);
        this.log.debug(`Toyota token refreshed${forceRefresh ? ' (forced by a refused request)' : ''} in ${this.now() - started} ms; ${describeSession(refreshed, this.now())}.`);
        this.accept(refreshed);
        await this.renewExpiringBackup();
        return refreshed;
      } catch (error) {
        if (!(error instanceof AuthHttpError) || !error.isRefreshTokenRejection) {
          this.log.debug(`Toyota token refresh failed: ${redact(error instanceof Error ? error.message : String(error))}`);
        }
        if (!(error instanceof AuthHttpError) || !error.isRefreshTokenRejection) {
          throw error;
        }
        const restored = await this.useBackup(session);
        if (restored) {
          return restored;
        }
        this.log.warn('Saved Toyota sign-in was rejected; signing in again.');
        this.store.clear();
        this.session = undefined;
      }
    } else {
      // session.json is missing or unreadable
      const restored = await this.useBackup();
      if (restored) {
        return restored;
      }
    }
    this.log.info('Signing in to Toyota with the saved email and password.');
    const signedIn = await this.auth.signIn(
      { username: this.config.username, password: this.config.password, otp: this.config.oneTimePasscode },
      this.backups && ((backups) => this.saveBackups(backups)),
    );
    this.log.info(`Signed in to Toyota; ${describeSession(signedIn, this.now())}.`);
    return this.accept(signedIn);
  }

  /**
   * A refresh that Toyota never answered may still have spent the single-use token. Asking again within
   * seconds, not at the next poll, gives the best chance that Toyota still accepts it.
   */
  private async refreshWithRetry(session: Session): Promise<Session> {
    try {
      return await this.auth.refresh(session);
    } catch (error) {
      const reason = unansweredReason(error);
      if (reason === undefined) {
        throw error;
      }
      this.log.info(`Toyota did not answer the token refresh (${reason}); trying again in ${this.refreshRetryDelayMs / 1000} s.`);
      await new Promise((resolve) => setTimeout(resolve, this.refreshRetryDelayMs));
      const refreshed = await this.auth.refresh(session);
      this.log.info('The second token refresh worked.');
      return refreshed;
    }
  }

  private loadBackups(): BackupLogins | undefined {
    const saved = this.backups?.load();
    return saved?.username.toLowerCase() === this.config.username.toLowerCase() ? saved : undefined;
  }

  private saveBackups(backups: BackupLogins): void {
    try {
      this.backups?.save(backups);
    } catch (error) {
      this.log.warn(`Could not save the backup Toyota logins to disk: ${redact(String(error))}`);
    }
  }

  /**
   * Takes over with the first backup login Toyota still accepts, or returns undefined when none is left.
   * An outage throws and keeps the backup for the next update.
   */
  private async useBackup(rejected?: Session): Promise<Session | undefined> {
    let saved = this.loadBackups();
    while (saved && saved.refreshTokens.length > 0) {
      const [refreshToken, ...rest] = saved.refreshTokens as [string, ...string[]];
      const remaining: BackupLogins = { ...saved, refreshTokens: rest };
      try {
        const base = rejected ?? { accessToken: '', idToken: '', expiresAt: 0, guid: '', username: saved.username };
        const session = await this.refreshWithRetry({ ...base, refreshToken, deviceId: saved.deviceId });
        // The session goes to disk first: a crash in between leaves a spent backup, which is skipped later.
        this.accept(session);
        this.saveBackups(remaining);
        this.log.info(`The saved Toyota sign-in was no longer valid, so a backup login took over; ${rest.length} left.`);
        if (rest.length <= 1) {
          this.log.warn("Few backup Toyota logins are left. Sign in again from the plugin's settings page when convenient to get new ones.");
        }
        return session;
      } catch (error) {
        if (!(error instanceof AuthHttpError) || !error.isRefreshTokenRejection) {
          throw error;
        }
        this.saveBackups(remaining);
        saved = remaining;
      }
    }
    return undefined;
  }

  /** Backups expire like any sign-in, so renew them one at a time long before that. Never fails the caller. */
  private async renewExpiringBackup(): Promise<void> {
    const saved = this.loadBackups();
    const index = saved?.refreshTokens.findIndex((t) => (expiryMs(t) ?? Infinity) - this.now() < BACKUP_RENEW_MS) ?? -1;
    if (!saved || index < 0 || !this.session) {
      return;
    }
    const refreshTokens = [...saved.refreshTokens];
    try {
      const renewed = await this.auth.refresh({ ...this.session, refreshToken: refreshTokens[index]!, deviceId: saved.deviceId });
      refreshTokens[index] = renewed.refreshToken;
      this.log.debug('Renewed a backup Toyota login.');
    } catch (error) {
      if (!(error instanceof AuthHttpError) || !error.isRefreshTokenRejection) {
        this.log.debug(`Could not renew a backup Toyota login yet: ${redact(error instanceof Error ? error.message : String(error))}`);
        return;
      }
      refreshTokens.splice(index, 1);
      this.log.info(`A backup Toyota login was no longer valid; ${refreshTokens.length} left.`);
    }
    this.saveBackups({ ...saved, refreshTokens });
  }

  private accept(session: Session): Session {
    this.session = session;
    // Refresh tokens rotate on every use, so persist before anything else.
    try {
      this.store.save(session);
      this.seenMtime = this.store.mtimeMs();
    } catch (error) {
      this.log.warn(`Could not save the Toyota session to disk: ${redact(String(error))}`);
    }
    return session;
  }

  // Optional reads skip the auth retry: some endpoints answer a steady 403 for a vehicle or account.
  async send(makeRoute: (session: Session) => Route, vin: string, generation: Generation, options: { authRetry?: boolean } = {}): Promise<Envelope> {
    if (options.authRetry === false) {
      const session = await this.ensureSession();
      return this.sendOnce(makeRoute(session), session, vin, generation);
    }
    return this.withAuthRetry((session) => this.sendOnce(makeRoute(session), session, vin, generation));
  }

  private async withAuthRetry<T>(run: (session: Session) => Promise<T>): Promise<T> {
    try {
      const result = await run(await this.ensureSession());
      this.keyRejections = 0;
      return result;
    } catch (error) {
      if (!(error instanceof ApiHttpError) || !error.isAuthFailure) {
        throw error;
      }
      // The cooldown protects the sign-in server from outage 403s; an expired token always gets a refresh.
      if (!error.isTokenExpired && this.lastForcedRefreshAt !== undefined && this.now() - this.lastForcedRefreshAt < this.forcedRefreshCooldownMs) {
        this.log.debug(`Toyota answered HTTP ${error.status}; the token was refreshed moments ago, so not refreshing again yet.`);
        throw error;
      }
    }
    this.lastForcedRefreshAt = this.now();
    try {
      const result = await run(await this.ensureSession(true));
      this.keyRejections = 0;
      return result;
    } catch (error) {
      if (error instanceof ApiHttpError && error.isAuthFailure) {
        this.keyRejections++;
        if (this.keyRejections >= this.keyRejectionThreshold) {
          throw new ClientKeyRejectedError();
        }
      }
      throw error;
    }
  }

  private async sendOnce(route: Route, session: Session, vin: string, generation: Generation): Promise<Envelope> {
    const headers = buildHeaders(
      { apiKey: this.config.apiKey, appVersion: this.config.appVersion, session, vin, generation },
      route,
    );
    const body = route.body === undefined ? undefined : JSON.stringify(route.body);
    if (route.method !== 'GET') {
      this.log.debug(`${route.method} ${route.path} headers [${Object.keys(headers).sort().join(', ')}] body ${redact(body ?? '')}`);
    }
    const started = this.now();
    let response: Response;
    try {
      response = await this.fetchFn(routeUrl(route), {
        method: route.method,
        headers,
        body,
        signal: AbortSignal.timeout(route.method === 'GET' ? 20_000 : 60_000),
      });
    } catch (error) {
      this.log.debug(`${route.method} ${route.path} failed after ${this.now() - started} ms: ${networkReason(error)}`);
      throw error;
    }
    this.log.debug(`${route.method} ${route.path} answered HTTP ${response.status} in ${this.now() - started} ms`);
    return this.readEnvelope(response, route);
  }

  private async readEnvelope(response: Response, route: Route): Promise<Envelope> {
    const text = await response.text();
    if (!response.ok) {
      if (route.method !== 'GET') {
        this.log.debug(`${route.method} ${route.path} answered HTTP ${response.status}: ${redact(text).slice(0, 500)}`);
      }
      throw new ApiHttpError(response.status, text);
    }
    const envelope = parseEnvelope(text);
    const rejection = findRejection(envelope);
    if (rejection) {
      throw new OperationRejectedError(rejection.code, rejection.message);
    }
    return envelope;
  }

  async sendGraphQLCommand(command: RemoteCommand, vin: string): Promise<Envelope> {
    const graphqlKey = this.config.graphqlApiKey;
    if (!graphqlKey) {
      throw new UnsupportedError('24MM remote commands need "graphqlApiKey" in the plugin config.');
    }
    const run = async (session: Session): Promise<Envelope> => {
      const started = this.now();
      const response = await this.fetchFn(GRAPHQL_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': graphqlKey,
          'x-resolver-api-key': this.config.apiKey,
          authorization: `Bearer ${session.accessToken}`,
          vin,
          'x-guid': session.guid,
          'x-deviceid': session.deviceId,
          'x-appbrand': 'T',
          'x-channel': 'ONEAPP',
          'x-appversion': this.config.appVersion,
          'user-agent': 'homebridge-toyota',
        },
        body: JSON.stringify({
          operationName: 'SendRemoteCommand',
          query: GRAPHQL_COMMAND,
          variables: { command, autoFixCommands: [] },
        }),
        signal: AbortSignal.timeout(60_000),
      }).catch((error: unknown) => {
        this.log.debug(`GraphQL ${command} failed after ${this.now() - started} ms: ${networkReason(error)}`);
        throw error;
      });
      this.log.debug(`GraphQL ${command} answered HTTP ${response.status} in ${this.now() - started} ms`);
      const text = await response.text();
      if (!response.ok) {
        throw new ApiHttpError(response.status, text);
      }
      const parsed = parseJson(text);
      const errors = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['errors'] : undefined;
      if (Array.isArray(errors) && errors.length > 0) {
        const first = errors[0] as Record<string, unknown> | undefined;
        const unauthorized = /unauthor|forbidden|not authorized/i.test(JSON.stringify(first ?? {}));
        if (unauthorized) {
          throw new ApiHttpError(403, text);
        }
        throw new OperationRejectedError(undefined, typeof first?.['message'] === 'string' ? first['message'] : undefined);
      }
      const envelope = parseEnvelope(text);
      const rejection = findRejection(envelope);
      if (rejection) {
        throw new OperationRejectedError(rejection.code, rejection.message);
      }
      return envelope;
    };
    return this.withAuthRetry(run);
  }
}

const GRAPHQL_COMMAND = `mutation SendRemoteCommand($command: String!, $autoFixCommands: [String]!) {
  executeRemoteCommand(commandInputBody: { command: $command, autofixCommands: $autoFixCommands }) {
    payload { requestNo correlationId returnCode }
    status { messages { responseCode description detailedDescription } }
  }
}`;
