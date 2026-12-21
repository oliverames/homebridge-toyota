import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { saveAutoLockToConfig, withAutoLock } from '../src/configfile';

const config = (platforms: unknown[]) => `${JSON.stringify({ bridge: { name: 'B' }, platforms }, null, 4)}\n`;

describe('auto-lock written back to config.json', () => {
  it('changes only the auto-lock of the one Toyota block, keeping its other keys', () => {
    const text = config([{ platform: 'Other' }, { platform: 'Toyota', password: 'p', autoLock: { enabled: true, afterMinutes: 10 } }]);
    const out = JSON.parse(withAutoLock(text, 'Toyota', undefined, 3)!);
    expect(out.platforms[1]).toEqual({ platform: 'Toyota', password: 'p', autoLock: { enabled: true, afterMinutes: 3 } });
    expect(out.platforms[0]).toEqual({ platform: 'Other' });
    expect(JSON.parse(withAutoLock(text, 'Toyota', undefined, undefined)!).platforms[1].autoLock).toEqual({ enabled: false, afterMinutes: 10 });
    expect(withAutoLock(text, 'Toyota', undefined, 3)!.endsWith('}\n')).toBe(true);
  });

  it('leaves the file alone when nothing changes or the block is ambiguous', () => {
    expect(withAutoLock(config([{ platform: 'Toyota', autoLock: { enabled: true, afterMinutes: 10 } }]), 'Toyota', undefined, 10)).toBeUndefined();
    const two = config([{ platform: 'Toyota', name: 'A' }, { platform: 'Toyota', name: 'B' }]);
    expect(withAutoLock(two, 'Toyota', undefined, 5)).toBeUndefined();
    expect(JSON.parse(withAutoLock(two, 'Toyota', 'B', 5)!).platforms[1].autoLock).toEqual({ enabled: true, afterMinutes: 5 });
  });

  it('keeps the file permissions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hbt-config-'));
    try {
      const path = join(dir, 'config.json');
      writeFileSync(path, config([{ platform: 'Toyota' }]), { mode: 0o600 });
      expect(saveAutoLockToConfig(path, 'Toyota', undefined, 7)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, 'utf8')).platforms[0].autoLock).toEqual({ enabled: true, afterMinutes: 7 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
