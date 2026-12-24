import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

export interface Session {
  accessToken: string;
  refreshToken: string;
  idToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  guid: string;
  deviceId: string;
  username: string;
}

/**
 * Refresh tokens from separate grants of the same sign-in. Toyota's refresh tokens are single use, so one lost
 * answer ends a grant; each of these can take over without a new emailed code.
 */
export interface BackupLogins {
  username: string;
  deviceId: string;
  refreshTokens: string[];
}

export const BACKUP_FILE = 'backup-logins.json';

export function isBackupLogins(value: unknown): value is BackupLogins {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['username'] === 'string' &&
    typeof v['deviceId'] === 'string' &&
    Array.isArray(v['refreshTokens']) &&
    v['refreshTokens'].every((t) => typeof t === 'string')
  );
}

export const REFRESH_LEEWAY_MS = 5 * 60 * 1000;

export function requiresRefresh(session: Session, nowMs = Date.now(), leewayMs = REFRESH_LEEWAY_MS): boolean {
  return session.expiresAt - nowMs <= leewayMs;
}

export function newDeviceId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['accessToken'] === 'string' &&
    typeof v['refreshToken'] === 'string' &&
    typeof v['idToken'] === 'string' &&
    typeof v['expiresAt'] === 'number' &&
    typeof v['guid'] === 'string' &&
    typeof v['deviceId'] === 'string' &&
    typeof v['username'] === 'string'
  );
}

export class FileStore<T> {
  constructor(
    private readonly path: string,
    private readonly validate: (value: unknown) => value is T,
  ) {}

  load(): T | undefined {
    try {
      if (!existsSync(this.path)) {
        return undefined;
      }
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      return this.validate(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  mtimeMs(): number | undefined {
    try {
      return statSync(this.path).mtimeMs;
    } catch {
      return undefined;
    }
  }

  save(value: T): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // Per-process name: the plugin and the settings UI server both write the session file.
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flush: true });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    // A crash right after a token rotation must not bring back the old file, whose token is spent.
    try {
      const dir = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch {
      // not every file system can sync a directory; the file itself is synced
    }
  }

  clear(): void {
    try {
      unlinkSync(this.path);
    } catch {
      // already gone
    }
  }
}
