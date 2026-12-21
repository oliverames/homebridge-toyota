import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logging } from 'homebridge';

export const HISTORY_MAX_BYTES = 1024 * 1024;

/** The plugin's info, warning and error lines in a file of their own, since Homebridge truncates its log. Keeps one older file. */
export class EventHistory {
  private size?: number;

  constructor(
    private readonly path: string,
    private readonly maxBytes = HISTORY_MAX_BYTES,
    private readonly now: () => number = Date.now,
  ) {}

  add(level: string, message: string): void {
    const line = `${new Date(this.now()).toISOString()} ${level} ${message.replace(/\s*\n\s*/g, ' ')}\n`;
    try {
      this.size ??= this.open();
      if (this.size > 0 && this.size + Buffer.byteLength(line) > this.maxBytes) {
        renameSync(this.path, `${this.path}.1`);
        this.size = 0;
      }
      appendFileSync(this.path, line, { mode: 0o600 });
      this.size += Buffer.byteLength(line);
    } catch {
      // History is a convenience; a full or read-only disk must not affect the vehicle.
      this.size = undefined;
    }
  }

  private open(): number {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      const { size } = statSync(this.path);
      chmodSync(this.path, 0o600);
      return size;
    } catch {
      return 0;
    }
  }
}

const RECORDED = new Set<PropertyKey>(['info', 'warn', 'error']);

export function recordingLogger(log: Logging, history: EventHistory): Logging {
  return new Proxy(log, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (!RECORDED.has(property)) {
        return call;
      }
      return (message: string, ...parameters: unknown[]) => {
        history.add(String(property), message);
        return call(message, ...parameters);
      };
    },
  });
}
