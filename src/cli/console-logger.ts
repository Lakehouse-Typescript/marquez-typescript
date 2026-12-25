import process from 'node:process';

import type { Logger } from '../server/logger.ts';
import type { LogLevel } from './config.ts';

export interface ConsoleLoggerOptions {
  readonly level?: LogLevel | undefined;
  /** Write every entry as a line of JSON. */
  readonly json?: boolean | undefined;
  readonly write?: ((line: string) => void) | undefined;
}

/** Writes to the standard output, one entry after the other. */
export function consoleLogger({ level = 'INFO', json = false, write = (line) => void process.stdout.write(line) }: ConsoleLoggerOptions = {}): Logger {
  const log = (severity: 'INFO' | 'ERROR', message: string, error?: unknown): void => {
    const timestamp = new Date().toISOString();
    const details = error === undefined ? undefined : error instanceof Error ? (error.stack ?? String(error)) : String(error);
    write(
      json
        ? `${JSON.stringify({ timestamp, level: severity, message, exception: details })}\n`
        : `${severity.padEnd(5)} [${timestamp}] ${message}${details === undefined ? '' : `\n${details}`}\n`,
    );
  };
  return {
    info: (message) => {
      if (level === 'INFO') log('INFO', message);
    },
    error: (message, error) => {
      if (level !== 'OFF') log('ERROR', message, error);
    },
  };
}
