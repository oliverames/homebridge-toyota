import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logging } from 'homebridge';
import { EventHistory, recordingLogger } from '../src/history';
import { verboseLogger } from '../src/platform';

const dirs: string[] = [];
const file = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hbt-history-'));
  dirs.push(dir);
  return join(dir, 'sub', 'history.log');
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('event history', () => {
  it('records info, warnings and errors but not debug lines, and still logs them all', () => {
    const path = file();
    const seen: string[] = [];
    const add = (m: string) => { seen.push(m); };
    const base = { info: add, warn: add, error: add, debug: add } as unknown as Logging;
    const log = recordingLogger(verboseLogger(base), new EventHistory(path, undefined, () => 0));
    log.info('Doors reported locked.');
    log.debug('Poll ok');
    log.warn('lock failed');
    expect(readFileSync(path, 'utf8')).toBe('1970-01-01T00:00:00.000Z info Doors reported locked.\n1970-01-01T00:00:00.000Z warn lock failed\n');
    expect(seen).toEqual(['Doors reported locked.', '[debug] Poll ok', 'lock failed']);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('keeps one older file and stays under its size limit across restarts', () => {
    const path = file();
    for (let i = 0; i < 30; i++) {
      new EventHistory(path, 200).add('info', `event ${i}`);
    }
    expect(statSync(path).size).toBeLessThanOrEqual(200);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('event 29');
  });

  it('never throws when the file cannot be written', () => {
    expect(() => new EventHistory('/dev/null/nope/history.log').add('info', 'x')).not.toThrow();
  });
});
