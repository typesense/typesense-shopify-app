import { z } from "zod";

export const LogLevel = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevel>;

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// errors serialise to their name and message instead of {}
const replacer = (_key: string, value: unknown): unknown =>
  value instanceof Error && !("toJSON" in value) ? { name: value.name, message: value.message } : value;

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly now: () => number;
  readonly write?: (line: string) => void;
}

// one json line per entry
export const createLogger = (options: LoggerOptions, bound: LogFields = {}): Logger => {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const entry =
    (level: LogLevel) =>
    (message: string, fields: LogFields = {}): void => {
      if (RANK[level] < RANK[options.level]) {
        return;
      }
      const time = new Date(options.now()).toISOString();
      write(JSON.stringify({ time, level, msg: message, ...bound, ...fields }, replacer));
    };
  return {
    debug: entry("debug"),
    info: entry("info"),
    warn: entry("warn"),
    error: entry("error"),
    child: (fields) => createLogger(options, { ...bound, ...fields }),
  };
};

const noop = (): void => {};

export const silentLogger: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  child: () => silentLogger,
};
