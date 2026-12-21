import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Homebridge's config.json with this platform's auto-lock setting changed, formatted as the Homebridge UI writes it.
 * Undefined when the platform block cannot be told apart from another, or nothing would change.
 */
export function withAutoLock(text: string, platform: string, name: string | undefined, minutes: number | undefined): string | undefined {
  const config = JSON.parse(text) as { platforms?: unknown };
  const blocks = (Array.isArray(config.platforms) ? config.platforms : []).filter(
    (p): p is Record<string, unknown> => typeof p === 'object' && p !== null && p['platform'] === platform && (name === undefined || p['name'] === name),
  );
  if (blocks.length !== 1) {
    return undefined;
  }
  const block = blocks[0]!;
  const current = typeof block['autoLock'] === 'object' && block['autoLock'] !== null ? (block['autoLock'] as Record<string, unknown>) : {};
  const next = minutes === undefined ? { ...current, enabled: false } : { ...current, enabled: true, afterMinutes: minutes };
  if (JSON.stringify(next) === JSON.stringify(current)) {
    return undefined;
  }
  block['autoLock'] = next;
  return `${JSON.stringify(config, null, 4)}${text.endsWith('\n') ? '\n' : ''}`;
}

/** Writes the change in place of config.json, keeping its permissions. False when the file was left alone. */
export function saveAutoLockToConfig(path: string, platform: string, name: string | undefined, minutes: number | undefined): boolean {
  const updated = withAutoLock(readFileSync(path, 'utf8'), platform, name, minutes);
  if (updated === undefined) {
    return false;
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, updated, { mode: statSync(path).mode & 0o777 });
  renameSync(tmp, path);
  return true;
}
