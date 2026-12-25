/** Where a server writes what happens. `console` is one. */
export interface Logger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export const SILENT: Logger = { info: () => undefined, error: () => undefined };
