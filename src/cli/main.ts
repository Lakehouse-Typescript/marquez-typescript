#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';

import { MarquezClient } from '../client/index.ts';
import type { LineageEvent } from '../client/index.ts';
import type { Database } from '../db/driver.ts';
import { migrate } from '../db/migrate.ts';
import { applyRetention } from '../jobs/retention.ts';
import type { Logger } from '../server/logger.ts';
import { MARQUEZ_VERSION, VERSION } from '../version.ts';
import { ConfigError, loadConfig } from './config.ts';
import type { ServerConfig } from './config.ts';
import { consoleLogger } from './console-logger.ts';
import { BYTES_PER_EVENT, generateEvents } from './generate.ts';
import { openDatabase, startServer } from './server.ts';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'marquez-ts' || invokedName === 'marquez-typescript'
  ? invokedName
  : 'marquez';

/** The command line has a mistake. */
class UsageError extends Error {}

const say = (line: string): void => void process.stdout.write(`${line}\n`);

interface Option {
  readonly type: 'string' | 'boolean';
  readonly short?: string;
  readonly help: string;
  readonly default?: string;
}

interface Command {
  readonly help: string;
  /** The name of the only argument that is not an option. */
  readonly argument?: string;
  readonly options: Readonly<Record<string, Option>>;
  run(options: Options, argument: string | undefined): Promise<void>;
}

/** The options of a command line, checked while they are read. */
class Options {
  private readonly values: Readonly<Record<string, unknown>>;

  constructor(values: Readonly<Record<string, unknown>>) {
    this.values = values;
  }

  text(name: string): string | undefined {
    return this.values[name] as string | undefined;
  }

  flag(name: string): boolean {
    return this.values[name] === true;
  }

  integer(name: string, min = 0): number | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || Number(value) < min) throw new UsageError(`--${name} must be a number from ${min} on, not '${value}'`);
    return Number(value);
  }

  time(name: string): Date | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    const time = new Date(value);
    if (Number.isNaN(time.getTime())) throw new UsageError(`--${name} must be a time such as 2026-01-31T12:00:00Z, not '${value}'`);
    return time;
  }
}

/** The file on the command line, the one of the environment or `marquez.yml` in this folder. */
function configOf(argument: string | undefined): ServerConfig {
  const file = argument ?? (process.env['MARQUEZ_CONFIG'] || (existsSync('marquez.yml') ? 'marquez.yml' : undefined));
  return loadConfig(file);
}

async function withDatabase<T>(config: ServerConfig, logger: Logger, work: (database: Database) => Promise<T>): Promise<T> {
  const database = await openDatabase(config, logger);
  try {
    return await work(database);
  } finally {
    await database.close();
  }
}

const CONFIG = 'marquez.yml';

const COMMANDS: Readonly<Record<string, Command>> = {
  server: {
    help: 'Starts the server with its API, its web UI and its jobs',
    argument: CONFIG,
    options: {},
    async run(_, argument) {
      const config = configOf(argument);
      const logger = consoleLogger(config.logging);
      const server = await startServer(config, logger);
      const signal = await new Promise<string>((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
      logger.info(`Stopping on ${signal}`);
      // A second signal, or a request that takes too long, ends the process at once.
      const quit = (): never => process.exit(1);
      process.once('SIGINT', quit);
      process.once('SIGTERM', quit);
      setTimeout(quit, 30_000).unref();
      await server.close();
      logger.info('Stopped');
      process.exit(0);
    },
  },
  check: {
    help: 'Checks a configuration file',
    argument: CONFIG,
    options: {},
    async run(_, argument) {
      configOf(argument);
      say('The configuration is fine');
    },
  },
  'db-migrate': {
    help: 'Creates or updates the tables of the database',
    argument: CONFIG,
    options: {},
    async run(_, argument) {
      const config = configOf(argument);
      const logger = consoleLogger(config.logging);
      const applied = await withDatabase(config, logger, (database) =>
        migrate(database, {
          ...config.migrations,
          onStep: ({ version, description }) => logger.info(`Migrating to ${version === null ? description : `version ${version} (${description})`}`),
        }),
      );
      logger.info(applied.length === 0 ? 'The database is up to date' : `Applied ${applied.length} migrations`);
    },
  },
  'db-retention': {
    help: 'Deletes metadata that was not used for some days',
    argument: CONFIG,
    options: {
      'retention-days': { type: 'string', default: '7', help: 'how many days to keep' },
      'number-of-rows-per-batch': { type: 'string', default: '1000', help: 'how many rows to delete in one transaction' },
      'dry-run': { type: 'boolean', help: 'only count what would be deleted' },
    },
    async run(options, argument) {
      const config = configOf(argument);
      const logger = consoleLogger(config.logging);
      const retentionDays = options.integer('retention-days', 1);
      const rowsPerBatch = options.integer('number-of-rows-per-batch', 1);
      const dryRun = options.flag('dry-run');
      await withDatabase(config, logger, (database) => applyRetention(database, { retentionDays, rowsPerBatch, dryRun, logger }));
    },
  },
  metadata: {
    help: 'Writes a file with OpenLineage events of made-up jobs, to try things out',
    options: {
      jobs: { type: 'string', default: '5', help: 'the number of jobs' },
      'runs-per-job': { type: 'string', default: '10', help: 'the number of runs of each job' },
      'runs-active': { type: 'string', default: '0', help: 'the number of jobs whose last run is still active' },
      'max-run-fails-per-job': { type: 'string', default: '2', help: 'the most runs of a job that fail' },
      'min-run-duration': { type: 'string', default: '300', help: 'the shortest run in seconds' },
      'max-run-duration': { type: 'string', default: '900', help: 'the longest run in seconds' },
      'run-start-time': { type: 'string', help: 'when the first runs start (default: now)' },
      'run-end-time': { type: 'string', help: 'when the first runs end' },
      'bytes-per-event': { type: 'string', default: String(BYTES_PER_EVENT), help: 'the size of an event, roughly' },
      output: { type: 'string', short: 'o', default: 'metadata.json', help: 'the file to write' },
    },
    async run(options) {
      const jobs = options.integer('jobs')!;
      const runsPerJob = options.integer('runs-per-job', 1)!;
      const output = options.text('output')!;
      say(`>> generating '${jobs}' jobs with '${runsPerJob}' runs per job`);
      const events = generateEvents({
        jobs,
        runsPerJob,
        activeRuns: options.integer('runs-active'),
        maxFailsPerJob: options.integer('max-run-fails-per-job'),
        minRunDuration: options.integer('min-run-duration', 1),
        maxRunDuration: options.integer('max-run-duration', 1),
        startTime: options.time('run-start-time'),
        endTime: options.time('run-end-time'),
        bytesPerEvent: options.integer('bytes-per-event'),
      });
      say(`>> writing '${events.length}' events to: '${output}'`);
      await writeFile(output, JSON.stringify(events));
    },
  },
  seed: {
    help: 'Sends the OpenLineage events of a file to a server',
    options: {
      url: { type: 'string', default: 'http://localhost:5000', help: 'the server' },
      metadata: { type: 'string', help: 'a JSON file with an array of events' },
    },
    async run(options) {
      const file = options.text('metadata');
      if (file === undefined) throw new UsageError('--metadata is missing');
      const events = JSON.parse(await readFile(file, 'utf8')) as LineageEvent[];
      if (!Array.isArray(events)) throw new UsageError(`${file} must have an array of events`);
      const marquez = new MarquezClient({ url: options.text('url') });
      say(`Sending ${events.length} events to ${options.text('url')}`);
      for (const [i, event] of events.entries()) {
        await marquez.emit(event).catch((error: Error) => {
          throw new Error(`Event ${i + 1} of ${events.length} was not accepted: ${error.message}`);
        });
      }
      say(`Sent ${events.length} events`);
    },
  },
};

function usage(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length)) + 2;
  return `Usage: ${cliName} [command] [options]

Without a command it starts the server.

Commands:
${Object.entries(COMMANDS).map(([name, { help }]) => `  ${name.padEnd(width)}${help}`).join('\n')}

  ${cliName} <command> --help   shows the options of a command
  -h, --help                  shows this help
  --version                   Print the installed version

Example:
  ${cliName} check marquez.yml`;
}

function usageOf(name: string, { help, argument, options }: Command): string {
  const lines = Object.entries(options).map(([option, { type, short, help, default: value }]) => [
    `  ${short ? `-${short}, ` : ''}--${option}${type === 'string' ? ' <value>' : ''}`,
    `${help}${value === undefined ? '' : ` (default: ${value})`}`,
  ]);
  const width = Math.max(0, ...lines.map(([left]) => left!.length)) + 2;
  const configHelp = `\n\nThe configuration is ${CONFIG} in this folder, or the file that MARQUEZ_CONFIG names, unless you give one.\nWithout any, the server uses an embedded database in ./marquez-data.`;
  return `Usage: ${cliName} ${name}${lines.length > 0 ? ' [options]' : ''}${argument ? ` [${argument}]` : ''}

${help}${lines.length > 0 ? `\n\nOptions:\n${lines.map(([left, right]) => left!.padEnd(width) + right!).join('\n')}` : ''}${argument ? configHelp : ''}`;
}

async function main(args: readonly string[]): Promise<void> {
  const [first, ...rest] = args;
  if (first === '--help' || first === '-h' || first === 'help') return say(usage());
  if (first === '--version' || first === '-v') return say(`${cliName} ${VERSION} (Marquez ${MARQUEZ_VERSION})`);
  const name = first ?? 'server';
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
  if (!command) throw new UsageError(`There is no command '${name}'. Run ${cliName} --help for usage.`);
  const known: ParseArgsOptionsConfig = { help: { type: 'boolean', short: 'h' } };
  for (const [option, { type, short, default: value }] of Object.entries(command.options)) {
    known[option] = { type, ...(short === undefined ? {} : { short }), ...(value === undefined ? {} : { default: value }) };
  }
  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({ args: rest, options: known, allowPositionals: true }) as typeof parsed;
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (parsed.values['help']) return say(usageOf(name, command));
  if (parsed.positionals.length > (command.argument ? 1 : 0)) throw new UsageError(`Unexpected argument '${parsed.positionals.at(-1)}'`);
  await command.run(new Options(parsed.values), parsed.positionals[0]);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const expected = error instanceof UsageError || error instanceof ConfigError || error instanceof RangeError;
  const cause = error instanceof Error ? error.message || (error as { code?: string }).code : String(error);
  process.stderr.write(`${expected || !process.env['DEBUG'] ? cause : (error as Error).stack}\n`);
  process.exitCode = 1;
}
