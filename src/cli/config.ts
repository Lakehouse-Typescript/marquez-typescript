import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parse } from 'yaml';

import { readPostgresUrl } from '../db/postgres-url.ts';
import type { PostgresOptions } from '../db/postgres.ts';
import type { RetentionOptions } from '../jobs/retention.ts';
import type { OpenSearchOptions } from '../search/opensearch.ts';

/** Something in the configuration cannot be used. The message says what and where. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface Listener {
  readonly port: number;
  readonly host: string | undefined;
  readonly tls: { readonly pfx: Buffer; readonly passphrase: string | undefined } | undefined;
}

export type DatabaseConfig =
  | { readonly kind: 'postgres'; readonly options: PostgresOptions }
  /** A database inside of this process. `folder` is undefined when it is only kept in memory. */
  | { readonly kind: 'pglite'; readonly folder: string | undefined };

export interface ServerConfig {
  readonly application: readonly Listener[];
  readonly admin: readonly Listener[];
  readonly database: DatabaseConfig;
  readonly migrateOnStartup: boolean;
  readonly strictRunEvents: boolean;
  readonly migrations: { readonly table: string | undefined; readonly installedBy: string | undefined };
  /** How often to try again, once a second, when the database does not accept connections at the start. */
  readonly connectRetries: number;
  readonly graphql: boolean;
  readonly webUi: boolean;
  readonly search: OpenSearchOptions | undefined;
  readonly retention: (RetentionOptions & { readonly everyMinutes: number | undefined }) | undefined;
  readonly hiddenNamespaces: string | undefined;
  readonly tags: readonly { readonly name: string; readonly description: string | null }[];
  readonly logging: { readonly level: LogLevel; readonly json: boolean; readonly requests: boolean };
}

const LOG_LEVELS = { OFF: 'OFF', FATAL: 'ERROR', ERROR: 'ERROR', WARN: 'ERROR', INFO: 'INFO', DEBUG: 'INFO', TRACE: 'INFO', ALL: 'INFO' } as const;
export type LogLevel = (typeof LOG_LEVELS)[keyof typeof LOG_LEVELS];

export type Environment = Readonly<Record<string, string | undefined>>;

/** What is used without a configuration file: PostgreSQL when the environment names one, else an embedded database. */
export const DEFAULT_CONFIG = (env: Environment): string => `
server:
  applicationConnectors: [{ type: http, port: "\${MARQUEZ_PORT:-5000}" }]
  adminConnectors: [{ type: http, port: "\${MARQUEZ_ADMIN_PORT:-5001}" }]
db:
${
  env['POSTGRES_HOST'] || env['POSTGRES_DB']
    ? `  url: "jdbc:postgresql://\${POSTGRES_HOST:-localhost}:\${POSTGRES_PORT:-5432}/\${POSTGRES_DB:-marquez}"
  user: "\${POSTGRES_USER:-marquez}"
  password: "\${POSTGRES_PASSWORD:-marquez}"`
    : `  url: "pglite:\${MARQUEZ_DATA:-./marquez-data}"`
}
migrateOnStartup: "\${MIGRATE_ON_STARTUP:-true}"
search:
  enabled: "\${SEARCH_ENABLED:-false}"
  host: "\${SEARCH_HOST:-opensearch}"
  port: "\${SEARCH_PORT:-9200}"
`;

type Yaml = string | readonly Yaml[] | { readonly [key: string]: Yaml };

const VARIABLE = /\$\$\{|\$\{([^}:]+)(?::-([^}]*))?\}/g;
// The braces of a variable have a meaning in YAML, so the parser gets a word in the place of each variable.
const hideVariables = (text: string): string => text.replace(VARIABLE, (variable) => `\uE000${Buffer.from(variable).toString('hex')}\uE001`);
const showVariables = (text: string): string => text.replace(/\uE000([0-9a-f]+)\uE001/g, (_, hex: string) => Buffer.from(hex, 'hex').toString());

/** Reads the settings of one section. Values are read as text, so a password such as `0123` stays as it is. */
class Section {
  private readonly values: { readonly [key: string]: Yaml };
  private readonly env: Environment;
  private readonly at: string;

  constructor(values: Yaml | undefined, env: Environment, at = '') {
    if (typeof values !== 'object' && values) throw new ConfigError(`'${at}' must have settings, not '${showVariables(values)}'`);
    if (Array.isArray(values)) throw new ConfigError(`'${at || 'The configuration'}' must have settings, not a list`);
    this.values = (values || {}) as { readonly [key: string]: Yaml };
    this.env = env;
    this.at = at;
  }

  private name(key: string): string {
    return this.at ? `${this.at}.${key}` : key;
  }

  /** Replaces `${NAME}` and `${NAME:-default}` with the environment. `$${` stands for a plain `${`. */
  private fill(key: string, value: string): string {
    return showVariables(value).replace(VARIABLE, (all, name: string | undefined, other: string | undefined) => {
      if (name === undefined) return '${';
      const found = this.env[name] ?? other;
      if (found === undefined) throw new ConfigError(`'${this.name(key)}' needs the environment variable ${name}`);
      return found;
    });
  }

  has(key: string): boolean {
    return this.values[key] !== undefined && this.values[key] !== '';
  }

  text(key: string): string | undefined {
    const value = this.values[key];
    if (value === undefined || value === '' || value === 'null' || value === '~') return undefined;
    if (typeof value !== 'string') throw new ConfigError(`'${this.name(key)}' must be a text`);
    return this.fill(key, value);
  }

  requiredText(key: string): string {
    const value = this.text(key);
    if (value === undefined) throw new ConfigError(`'${this.name(key)}' is missing`);
    return value;
  }

  integer(key: string, min = 0): number | undefined {
    const value = this.text(key);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || Number(value) < min) throw new ConfigError(`'${this.name(key)}' must be a number from ${min} on, not '${value}'`);
    return Number(value);
  }

  port(key: string, other: number): number {
    const port = this.integer(key) ?? other;
    if (port > 65_535) throw new ConfigError(`'${this.name(key)}' must be a port, not '${port}'`);
    return port;
  }

  flag(key: string, other: boolean): boolean {
    const value = this.text(key)?.toLowerCase();
    if (value === undefined) return other;
    if (value !== 'true' && value !== 'false') throw new ConfigError(`'${this.name(key)}' must be true or false, not '${value}'`);
    return value === 'true';
  }

  section(key: string): Section {
    return new Section(this.values[key], this.env, this.name(key));
  }

  sections(key: string): readonly Section[] | undefined {
    const values = this.values[key];
    if (values === undefined || values === '') return undefined;
    if (!Array.isArray(values)) throw new ConfigError(`'${this.name(key)}' must be a list`);
    return values.map((value: Yaml, i) => new Section(value, this.env, `${this.name(key)}[${i}]`));
  }

  /** The settings of a section that can have any name. */
  entries(): Record<string, string> {
    return Object.fromEntries(Object.keys(this.values).map((key) => [key, this.text(key) ?? '']));
  }

  /** Reports a setting that does not exist, which is most often a typing error. */
  only(...names: readonly string[]): this {
    const unknown = Object.keys(this.values).find((key) => !names.includes(key));
    if (unknown !== undefined) throw new ConfigError(`'${this.name(unknown)}' is not a setting. There are ${names.join(', ')}`);
    return this;
  }
}

const readFile = (file: string, setting: string): Buffer => {
  try {
    return readFileSync(file);
  } catch (error) {
    throw new ConfigError(`'${setting}' cannot be read: ${(error as Error).message}`);
  }
};

function readListeners(server: Section, key: string, defaultPort: number): Listener[] {
  const connectors = server.sections(key);
  if (connectors === undefined) return [{ port: defaultPort, host: undefined, tls: undefined }];
  return connectors.map((connector) => {
    const type = connector.text('type') ?? 'http';
    if (type !== 'http' && type !== 'https') throw new ConfigError(`A connector of 'server.${key}' must have the type http or https, not ${type}`);
    const tls =
      type === 'http'
        ? undefined
        : { pfx: readFile(connector.requiredText('keyStorePath'), `server.${key}.keyStorePath`), passphrase: connector.text('keyStorePassword') };
    return { port: connector.port('port', type === 'http' ? defaultPort : 8443), host: connector.text('bindHost'), tls };
  });
}

/** Reads `jdbc:postgresql://host:port/name?setting=value`, the same without `jdbc:`, or `pglite:folder`. */
function readDatabase(db: Section): DatabaseConfig {
  const url = db.requiredText('url');
  const embedded = /^pglite:(.*)$/.exec(url);
  if (embedded) return { kind: 'pglite', folder: embedded[1] === 'memory' || embedded[1] === '' ? undefined : embedded[1] };
  if (!/^(jdbc:)?postgres(ql)?:/.test(url)) throw new ConfigError(`'db.url' must start with jdbc:postgresql: or pglite:, not be '${url}'`);
  let options: PostgresOptions;
  try {
    options = readPostgresUrl(url, { settings: db.section('properties').entries(), readFile: (name) => readFile(name, 'sslrootcert') });
  } catch (error) {
    throw error instanceof ConfigError ? error : new ConfigError(`'db.url': ${(error as Error).message}`);
  }
  const user = db.text('user') ?? options.user;
  const password = db.text('password') ?? options.password;
  if (user === undefined) throw new ConfigError("'db.user' is missing");
  return {
    kind: 'postgres',
    options: {
      ...options,
      user,
      database: options.database ?? user,
      ...(password === undefined ? {} : { password }),
      ...(db.has('maxSize') ? { max: db.integer('maxSize', 1)! } : {}),
    },
  };
}

function readSearch(search: Section): OpenSearchOptions | undefined {
  search.only('enabled', 'scheme', 'host', 'port', 'username', 'password');
  if (!search.flag('enabled', false)) return undefined;
  const { scheme = 'http', host = 'opensearch' } = { scheme: search.text('scheme'), host: search.text('host') };
  return {
    url: `${scheme}://${host}:${search.port('port', 9200)}`,
    username: search.text('username') ?? 'admin',
    password: search.text('password') ?? 'admin',
  };
}

function readRetention(config: Section): ServerConfig['retention'] {
  if (!config.has('dbRetention')) return undefined;
  const retention = config.section('dbRetention').only('frequencyMins', 'numberOfRowsPerBatch', 'retentionDays');
  return {
    everyMinutes: retention.integer('frequencyMins', 1),
    rowsPerBatch: retention.integer('numberOfRowsPerBatch', 1),
    retentionDays: retention.integer('retentionDays', 1),
  };
}

function readHiddenNamespaces(exclude: Section): string | undefined {
  const onRead = exclude.only('namespaces').section('namespaces').only('onRead', 'onWrite').section('onRead').only('enabled', 'pattern');
  if (!onRead.flag('enabled', false)) return undefined;
  return onRead.requiredText('pattern');
}

function readLogging(config: Section): ServerConfig['logging'] {
  const logging = config.section('logging');
  const level = (logging.text('level') ?? 'INFO').toUpperCase();
  if (!(level in LOG_LEVELS)) throw new ConfigError(`'logging.level' must be one of ${Object.keys(LOG_LEVELS).join(', ')}, not '${level}'`);
  const isJson = (section: Section): boolean => (section.sections('appenders') ?? []).some((appender) => /json/.test(appender.section('layout').text('type') ?? ''));
  return {
    level: LOG_LEVELS[level as keyof typeof LOG_LEVELS],
    json: isJson(logging),
    requests: config.section('server').section('requestLog').sections('appenders')?.length !== 0,
  };
}

/** Reads the text of a `marquez.yml`. */
export function parseConfig(text: string, env: Environment = process.env): ServerConfig {
  let values: Yaml;
  try {
    values = parse(hideVariables(text), { schema: 'failsafe', merge: true }) as Yaml;
  } catch (error) {
    throw new ConfigError(`The configuration is not valid YAML: ${showVariables((error as Error).message)}`);
  }
  const config = new Section(values, env).only(
    'server', 'db', 'migrateOnStartup', 'strictRunEvents', 'flyway', 'graphql', 'webUi', 'search', 'dbRetention', 'exclude', 'tags', 'logging', 'metrics', 'sentry',
  );
  const server = config.section('server');
  if ((server.text('type') ?? 'default') !== 'default') throw new ConfigError("'server.type' must be default: list the ports in 'server.applicationConnectors'");
  const flyway = config.section('flyway');
  return {
    application: readListeners(server, 'applicationConnectors', 8080),
    admin: readListeners(server, 'adminConnectors', 8081),
    database: readDatabase(config.section('db')),
    migrateOnStartup: config.flag('migrateOnStartup', true),
    strictRunEvents: config.flag('strictRunEvents', false),
    migrations: { table: flyway.text('table'), installedBy: flyway.text('installedBy') },
    connectRetries: flyway.integer('connectRetries') ?? 10,
    graphql: config.section('graphql').only('enabled').flag('enabled', true),
    webUi: config.section('webUi').only('enabled').flag('enabled', true),
    search: readSearch(config.section('search')),
    retention: readRetention(config),
    hiddenNamespaces: readHiddenNamespaces(config.section('exclude')),
    tags: (config.sections('tags') ?? []).map((tag) => {
      tag.only('name', 'description');
      return { name: tag.requiredText('name'), description: tag.text('description') ?? null };
    }),
    logging: readLogging(config),
  };
}

/** Reads a configuration file, or takes the defaults when there is none. */
export function loadConfig(file: string | undefined, env: Environment = process.env): ServerConfig {
  if (file === undefined) return parseConfig(DEFAULT_CONFIG(env), env);
  try {
    return parseConfig(readFile(file, file).toString('utf8'), env);
  } catch (error) {
    throw error instanceof ConfigError ? new ConfigError(`${file}: ${error.message}`) : error;
  }
}
