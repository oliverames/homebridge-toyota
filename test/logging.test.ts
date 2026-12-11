import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomebridgeAPI } from 'homebridge/lib/api';
import type { API, Logging } from 'homebridge';
import { ToyotaVehicleApi } from '../src/api';
import { ToyotaAuth } from '../src/auth';
import { ApiHttpError, describeSession, networkReason, ToyotaClient } from '../src/client';
import { parseConfig } from '../src/config';
import { VehicleAccessory } from '../src/accessory';
import { describe as describeError, VehicleController } from '../src/controller';
import { describeSettings, verboseLogger } from '../src/platform';
import { FileStore, isSession, type Session } from '../src/session';
import { ACCESS_TOKEN_URL, API_GATEWAY, AUTHENTICATE_URL, AUTHORIZE_URL } from '../src/settings';
import { SignInService } from '../src/ui';
import { jsonResponse, makeJwt, mockFetch, tokenBody } from './helpers';

const NOW = 1_800_000_000_000;
const PASSWORD = 'pw-secret-value-9';
const KEY = 'ckey0123456789abcdefghijklmnopqrstuvwx';
const VIN = 'JTMBGAHB5TY600213';
const OLD_ACCESS = 'old-access-token-value';
const OLD_REFRESH = 'old-refresh-token-value';
const GUID = 'guid-secret-1234';
const DEVICE = 'device-secret-5678';
const config = parseConfig({ username: 'driver@example.com', password: PASSWORD, apiKey: KEY }).config!;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('logging never leaks secrets', () => {
  it('a refresh, reads, a command and a refused request log timing and outcomes but no secret, token or full VIN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toyota-log-'));
    dirs.push(dir);
    const store = new FileStore(join(dir, 'session.json'), isSession);
    store.save({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, idToken: 'id', expiresAt: NOW - 1, guid: GUID, deviceId: DEVICE, username: 'driver@example.com' });
    const refreshJwt = makeJwt({ exp: Math.floor(NOW / 1000) + 90 * 86400 });
    let reads = 0;
    const net = mockFetch((url) => {
      if (url === ACCESS_TOKEN_URL) return jsonResponse(tokenBody(NOW, { refresh_token: refreshJwt, expires_in: 1800 }));
      reads++;
      if (reads === 3) return new Response(`{"message":"refused for ${VIN} with ${KEY}"}`, { status: 500 });
      return jsonResponse({ status: 'SUCCESS', payload: { occurrenceDate: '2026-11-27T22:50:41Z', vehicleStatus: [] } });
    });
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const client = new ToyotaClient(config, new ToyotaAuth(net.fn, undefined, () => NOW), store, net.fn, log, () => NOW);
    const api = new ToyotaVehicleApi(client, () => NOW);
    await api.readStatus(VIN, '21MM');
    await api.sendCommand('lock', VIN, '21MM', false);
    const refused = await api.readStatus(VIN, '21MM').catch((e: unknown) => e);
    lines.push(String(refused instanceof Error ? refused.message : refused));
    expect(lines.at(-1)).toContain('…0213');

    expect(lines.some((l) => /^Toyota token refreshed in \d+ ms; access token valid 30 min, sign-in valid 90 days\.$/.test(l))).toBe(true);
    expect(lines.some((l) => /^GET v1\/global\/remote\/status answered HTTP 200 in \d+ ms$/.test(l))).toBe(true);
    expect(lines.some((l) => /^POST v1\/global\/remote\/command answered HTTP 200 in \d+ ms$/.test(l))).toBe(true);
    expect(lines.some((l) => /^GET v1\/global\/remote\/status answered HTTP 500/.test(l))).toBe(true);
    const all = lines.join('\n');
    for (const secret of [PASSWORD, KEY, OLD_ACCESS, OLD_REFRESH, refreshJwt, 'access-A', GUID, DEVICE, VIN]) {
      expect(all, secret).not.toContain(secret);
    }
  });

  it('a refused command and a legacy command body log redacted text, never a secret, token, guid, device id or full VIN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toyota-log-'));
    dirs.push(dir);
    const store = new FileStore(join(dir, 'session.json'), isSession);
    store.save({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, idToken: 'id', expiresAt: NOW - 1, guid: GUID, deviceId: DEVICE, username: 'driver@example.com' });
    const jwt = makeJwt({ exp: Math.floor(NOW / 1000) + 3600 });
    let commands = 0;
    const net = mockFetch((url) => {
      if (url === ACCESS_TOKEN_URL) return jsonResponse(tokenBody(NOW, { refresh_token: jwt, expires_in: 1800 }));
      commands++;
      if (commands === 2) {
        return new Response(
          JSON.stringify({ message: `refused for ${VIN} with ${KEY} Bearer ${OLD_ACCESS} ${jwt}`, token: OLD_REFRESH, guid: GUID }),
          { status: 500 },
        );
      }
      return jsonResponse({ status: 'SUCCESS', payload: { occurrenceDate: '2026-11-27T22:50:41Z', vehicleStatus: [] } });
    });
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const client = new ToyotaClient(config, new ToyotaAuth(net.fn, undefined, () => NOW), store, net.fn, log, () => NOW);
    const api = new ToyotaVehicleApi(client, () => NOW);
    await api.sendCommand('lock', VIN, '17CY', false);
    const refused = await api.sendCommand('lock', VIN, '21MM', false).catch((e: unknown) => e);
    lines.push(String(refused instanceof Error ? refused.message : refused));

    expect(lines.some((l) => l.includes('…0213'))).toBe(true);
    expect(lines.some((l) => l.includes('[redacted]'))).toBe(true);
    const all = lines.join('\n');
    for (const secret of [PASSWORD, KEY, OLD_ACCESS, OLD_REFRESH, jwt, GUID, DEVICE, VIN]) {
      expect(all, secret).not.toContain(secret);
    }
  });

  it('the settings-page sign-in service surfaces only redacted Toyota errors, and none of a generic one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toyota-log-ui-'));
    dirs.push(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ platforms: [{ platform: 'Toyota', username: 'driver@example.com', password: PASSWORD, apiKey: KEY }] }));
    const nameCb = { type: 'NameCallback', output: [{ name: 'prompt', value: 'User Name' }], input: [{ name: 'IDToken1', value: '' }] };
    const passCb = { type: 'PasswordCallback', output: [{ name: 'prompt', value: 'Password' }], input: [{ name: 'IDToken2', value: '' }] };
    const signIn = async (lookup: () => Response): Promise<string> => {
      const net = mockFetch((url, init) => {
        if (url === AUTHENTICATE_URL) {
          const body = JSON.parse(String(init?.body)) as { authId?: string };
          return body.authId ? jsonResponse({ tokenId: 'TOKEN' }) : jsonResponse({ authId: 'a1', callbacks: [nameCb, passCb] });
        }
        if (url.startsWith(AUTHORIZE_URL)) return new Response(null, { status: 302, headers: { location: 'com.toyota.oneapp:/oauth2Callback?code=CODE123' } });
        if (url === ACCESS_TOKEN_URL) return jsonResponse(tokenBody(NOW));
        if (url.startsWith(API_GATEWAY)) return lookup();
        throw new Error(`unexpected ${url}`);
      });
      const result = await new SignInService({ storagePath: dir, configPath, fetchFn: net.fn, now: () => NOW }).start();
      expect(result.outcome).toBe('signedIn');
      return result.message;
    };

    const refused = await signIn(() =>
      new Response(JSON.stringify({ message: `refused for ${VIN} with ${KEY} Bearer ${OLD_ACCESS}` }), { status: 500 }),
    );
    expect(refused).toContain('vehicle lookup failed');
    expect(refused).toContain('…0213');
    expect(refused).toContain('[redacted]');
    const generic = await signIn(() => {
      throw new Error(`lookup failed for ${VIN} with ${KEY} and ${PASSWORD}`);
    });
    expect(generic).toBe('Signed in, but the vehicle lookup failed: Toyota could not be reached.');
    for (const secret of [PASSWORD, KEY, OLD_ACCESS, VIN]) {
      expect(refused, secret).not.toContain(secret);
      expect(generic, secret).not.toContain(secret);
    }
  });

  it('describes sessions and network failures by time and kind only', () => {
    const session: Session = { accessToken: 'a', refreshToken: makeJwt({ exp: Math.floor(NOW / 1000) + 10 * 86400 }), idToken: 'i', expiresAt: NOW + 29 * 60_000, guid: 'g', deviceId: 'd', username: 'u' };
    expect(describeSession(session, NOW)).toBe('access token valid 29 min, sign-in valid 10 days');
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    expect(networkReason(timeout)).toBe('timed out');
    expect(networkReason(Object.assign(new TypeError('fetch failed https://x/?vin=SECRET'), { cause: { code: 'ENOTFOUND' } }))).toBe('TypeError (ENOTFOUND)');
  });

  it('the startup summary lists the settings in effect and none of the credentials', () => {
    const c = parseConfig({ username: 'driver@example.com', password: PASSWORD, apiKey: KEY, vin: VIN, autoLock: { enabled: true }, remoteStart: { enabled: true }, debug: true }).config!;
    const line = describeSettings(c);
    expect(line).toContain('auto-lock after 10 min');
    expect(line).toContain('Remote Start on with preparation');
    expect(line).toContain('one vehicle (…0213)');
    expect(line).toContain('debug logging on');
    for (const secret of [PASSWORD, KEY, VIN, 'driver@example.com']) {
      expect(line, secret).not.toContain(secret);
    }
  });

  it('the debug setting shows debug lines at info level, marked', () => {
    const info = vi.fn();
    const debug = vi.fn();
    const base = Object.assign(() => {}, { info, debug, warn: vi.fn(), error: vi.fn(), log: vi.fn(), success: vi.fn() }) as unknown as Logging;
    const log = verboseLogger(base);
    log.debug('a detail');
    log.info('normal');
    expect(info).toHaveBeenCalledWith('[debug] a detail');
    expect(info).toHaveBeenCalledWith('normal');
    expect(debug).not.toHaveBeenCalled();
  });

  it('describe() redacts secret-bearing messages and non-Error values, and leaves an already-redacted message unchanged', () => {
    const jwt = makeJwt({ exp: Math.floor(NOW / 1000) + 3600 });
    const secretText = `failed for ${VIN} guid: ${GUID} Bearer ${OLD_ACCESS} ${jwt} token=${OLD_REFRESH} api_key=${KEY}`;
    for (const line of [describeError(new Error(secretText)), describeError(secretText)]) {
      expect(line).toContain('…0213');
      expect(line).toContain('Bearer [redacted]');
      expect(line).toContain('[redacted]');
      for (const secret of [VIN, GUID, OLD_ACCESS, OLD_REFRESH, jwt, KEY]) {
        expect(line, secret).not.toContain(secret);
      }
    }
    expect(describeError(new Error('fetch failed'))).toBe('fetch failed');
    expect(describeError(new ApiHttpError(500, JSON.stringify({ message: `refused for ${VIN}` })))).toBe('Toyota connected services returned HTTP 500: refused for …0213.');
  });

  it('describe() also redacts coordinates, passcodes and lowercase VINs', () => {
    const line = describeError(new Error(`at {"latitude":44.475,"longitude":-73.212} lat=44.475 lng=-73.212 otp=482910 "passcode":"9911" vin=${VIN.toLowerCase()} ${VIN}`));
    expect(line).toContain('…0213');
    for (const secret of ['44.475', '-73.212', '482910', '9911', VIN.toLowerCase(), VIN]) {
      expect(line, secret).not.toContain(secret);
    }
  });

  it('a poll failure logs and reports the error redacted through describe()', async () => {
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const jwt = makeJwt({ exp: Math.floor(NOW / 1000) + 3600 });
    const controller = new VehicleController(VIN, '21MM', {
      listVehicles: async () => [], readElectric: async () => ({}), readRunning: async () => false,
      readStatus: async () => { throw new Error(`status boom ${VIN} Bearer ${OLD_ACCESS} guid: ${GUID} ${jwt}`); },
      sendCommand: async () => {}, requestRefresh: async () => {}, requestElectricRefresh: async () => {}, readTelemetry: async () => ({}),
    }, { remoteStart: false, exposeBattery: false }, { stateChanged() {}, commandFailed() {} }, log);
    await controller.poll();
    const all = lines.join('\n');
    expect(all).toContain('…0213');
    expect(all).toContain('[redacted]');
    expect(controller.lastError).toContain('…0213');
    for (const secret of [VIN, GUID, OLD_ACCESS, jwt]) {
      expect(all, secret).not.toContain(secret);
      expect(controller.lastError, secret).not.toContain(secret);
    }
  });

  it('a token-refresh failure logs the error redacted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toyota-log-'));
    dirs.push(dir);
    const store = new FileStore(join(dir, 'session.json'), isSession);
    store.save({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, idToken: 'id', expiresAt: NOW - 1, guid: GUID, deviceId: DEVICE, username: 'driver@example.com' });
    const net = mockFetch(() => {
      throw new Error(`refresh boom ${VIN} Bearer ${OLD_ACCESS} token=${OLD_REFRESH} guid: ${GUID}`);
    });
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const client = new ToyotaClient(config, new ToyotaAuth(net.fn, undefined, () => NOW), store, net.fn, log, () => NOW);
    await client.ensureSession().catch(() => undefined);
    const line = lines.find((l) => l.startsWith('Toyota token refresh failed:'));
    expect(line).toBeDefined();
    expect(line).toContain('…0213');
    expect(line).toContain('Bearer [redacted]');
    expect(line).toContain('[redacted]');
    for (const secret of [VIN, GUID, OLD_ACCESS, OLD_REFRESH]) {
      expect(line, secret).not.toContain(secret);
    }
  });

  it('a session-save failure logs the error redacted', async () => {
    const store = {
      load: (): Session => ({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, idToken: 'id', expiresAt: NOW - 1, guid: GUID, deviceId: DEVICE, username: 'driver@example.com' }),
      mtimeMs: () => undefined,
      save: () => { throw new Error(`save boom ${VIN} guid: ${GUID} token=${OLD_REFRESH}`); },
      clear: () => {},
    } as unknown as FileStore<Session>;
    const jwt = makeJwt({ exp: Math.floor(NOW / 1000) + 90 * 86400 });
    const net = mockFetch((url) => {
      if (url === ACCESS_TOKEN_URL) return jsonResponse(tokenBody(NOW, { refresh_token: jwt, expires_in: 1800 }));
      throw new Error(`unexpected ${url}`);
    });
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const client = new ToyotaClient(config, new ToyotaAuth(net.fn, undefined, () => NOW), store, net.fn, log, () => NOW);
    await client.ensureSession();
    const line = lines.find((l) => l.startsWith('Could not save the Toyota session to disk:'));
    expect(line).toBeDefined();
    expect(line).toContain('…0213');
    expect(line).toContain('[redacted]');
    for (const secret of [VIN, GUID, OLD_REFRESH, jwt]) {
      expect(line, secret).not.toContain(secret);
    }
  });

  it('GraphQL command logs only the failure kind and the HTTP status, never the fetch error message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toyota-log-'));
    dirs.push(dir);
    const store = new FileStore(join(dir, 'session.json'), isSession);
    store.save({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, idToken: 'id', expiresAt: NOW + 3_600_000, guid: GUID, deviceId: DEVICE, username: 'driver@example.com' });
    const gqlConfig = parseConfig({ username: 'driver@example.com', password: PASSWORD, apiKey: KEY, graphqlApiKey: 'gql-fake-key' }).config!;
    let calls = 0;
    const net = mockFetch(() => {
      calls++;
      if (calls === 1) throw Object.assign(new TypeError(`fetch failed for ${VIN} Bearer ${OLD_ACCESS} token=${OLD_REFRESH}`), { cause: { code: 'ENOTFOUND' } });
      return jsonResponse({ status: 'SUCCESS', payload: {} });
    });
    const lines: string[] = [];
    const log = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
    const client = new ToyotaClient(gqlConfig, new ToyotaAuth(net.fn, undefined, () => NOW), store, net.fn, log, () => NOW);
    await expect(client.sendGraphQLCommand('door-lock', VIN)).rejects.toThrow('fetch failed');
    await client.sendGraphQLCommand('door-lock', VIN);
    expect(lines.some((l) => /^GraphQL door-lock failed after \d+ ms: TypeError \(ENOTFOUND\)$/.test(l))).toBe(true);
    expect(lines.some((l) => /^GraphQL door-lock answered HTTP 200 in \d+ ms$/.test(l))).toBe(true);
    const all = lines.join('\n');
    for (const secret of [VIN, GUID, OLD_ACCESS, OLD_REFRESH]) {
      expect(all, secret).not.toContain(secret);
    }
  });

  it('an unexpected command error is logged redacted', async () => {
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m), debug: (m: string) => lines.push(m), log: (m: string) => lines.push(m), success: (m: string) => lines.push(m) } as unknown as Logging;
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Odysseus', api.hap.uuid.generate('logs-redact'));
    const vehicle = { vin: VIN, displayName: 'Odysseus', capabilities: [], subscriptions: [], record: {} };
    const view = new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: false, exposeBattery: false, remoteStart: false });
    const jwt = makeJwt({ exp: Math.floor(NOW / 1000) + 3600 });
    view.attach({
      command: async () => { throw new Error(`boom ${VIN} Bearer ${OLD_ACCESS} guid: ${GUID} ${jwt}`); },
    } as unknown as VehicleController);
    const doors = accessory.services.find((s) => s.UUID === api.hap.Service.LockMechanism.UUID && !s.subtype)!;
    await doors.getCharacteristic(api.hap.Characteristic.LockTargetState).handleSetRequest(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const line = lines.find((l) => l.startsWith('Unexpected error running lock:'));
    expect(line).toBeDefined();
    expect(line).toContain('…0213');
    expect(line).toContain('Bearer [redacted]');
    expect(line).toContain('[redacted]');
    for (const secret of [VIN, GUID, OLD_ACCESS, jwt]) {
      expect(line, secret).not.toContain(secret);
    }
  });
});

describe('HomeKit and vehicle events are logged', () => {
  it('logs what HomeKit asked for, and each open, close, charging and engine change once', async () => {
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error() {}, debug() {}, log() {}, success() {} } as unknown as Logging;
    const api = new HomebridgeAPI() as unknown as API;
    const accessory = new api.platformAccessory('Odysseus', api.hap.uuid.generate('logs'));
    const vehicle = { vin: VIN, displayName: 'Odysseus', capabilities: [], subscriptions: [], record: {} };
    const view = new VehicleAccessory(api, log, accessory, vehicle, { exposeOpenings: true, exposeBattery: true, remoteStart: true });
    const status = (open: boolean) => ({
      doorsLocked: true as const, reportedAt: '2026-11-27T22:50:41Z', reportedAtMs: Date.now(),
      openings: [{ key: 'trunk:hatch', kind: 'trunk' as const, label: 'Hatch', open, locked: true }],
    });
    const controller = new VehicleController('V', '21MM', {
      listVehicles: async () => [], readStatus: async () => status(false), readElectric: async () => ({}), readRunning: async () => false,
      sendCommand: async () => {}, requestRefresh: async () => {}, requestElectricRefresh: async () => {}, readTelemetry: async () => ({}),
    }, { remoteStart: false, exposeBattery: false, verifyDelaysMs: [0], sleep: async () => {} }, view, log as never);
    view.attach(controller);

    view.stateChanged({ status: status(false), electric: { batteryPercent: 70, charging: false }, running: false });
    view.stateChanged({ status: status(true), electric: { batteryPercent: 71, charging: true }, running: true });
    view.stateChanged({ status: status(true), electric: { batteryPercent: 72, charging: true }, running: true });
    const doors = accessory.services.find((s) => s.UUID === api.hap.Service.LockMechanism.UUID && !s.subtype)!;
    await doors.getCharacteristic(api.hap.Characteristic.LockTargetState).handleSetRequest(1);

    expect(lines.filter((l) => l === 'Hatch reported open (2026-11-27T22:50:41Z).')).toHaveLength(1);
    expect(lines.filter((l) => l === 'EV battery started charging at 71%.')).toHaveLength(1);
    expect(lines.filter((l) => l === 'The vehicle reports the engine or climate running.')).toHaveLength(1);
    expect(lines).toContain('HomeKit asked to lock the doors.');
  });
});
