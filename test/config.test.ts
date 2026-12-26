import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, parseConfig } from '../src/cli/config.ts';
import { readPostgresUrl } from '../src/db/postgres-url.ts';
import { PostgresDatabase } from '../src/db/postgres.ts';

const DB = 'db: {url: "jdbc:postgresql://db.test:5433/marquez", user: me, password: secret}\n';
const read = (text: string, env = {}) => parseConfig(text, env);
const postgres = (url: string, more = '') => {
  const { database } = read(`db: {url: "${url}"${more}}`);
  if (database.kind !== 'postgres') throw new Error('not PostgreSQL');
  return database.options;
};

describe('a configuration', () => {
  it('has defaults', () => {
    expect(read(DB)).toMatchObject({
      application: [{ port: 8080 }],
      admin: [{ port: 8081 }],
      database: { kind: 'postgres', options: { host: 'db.test', port: 5433, database: 'marquez', user: 'me', password: 'secret', ssl: false } },
      migrateOnStartup: true,
      strictRunEvents: false,
      graphql: true,
      webUi: true,
      search: undefined,
      retention: undefined,
      hiddenNamespaces: undefined,
      tags: [],
      logging: { json: false, requests: true },
    });
  });

  it('is not needed', () => {
    expect(loadConfig(undefined, {})).toMatchObject({ application: [{ port: 5000 }], admin: [{ port: 5001 }], database: { kind: 'pglite', folder: './marquez-data' } });
    expect(loadConfig(undefined, { POSTGRES_HOST: 'pg', MARQUEZ_PORT: '6000' })).toMatchObject({
      application: [{ port: 6000 }], database: { kind: 'postgres', options: { host: 'pg', port: 5432, database: 'marquez' } },
    });
  });

  it('takes values of the environment', () => {
    const text = `${DB}server:
  applicationConnectors: [{type: http, port: \${PORT:-5000}}]
tags: [{name: "\${TAG}", description: "\${NONE:-as: is}"}]`;
    expect(read(text, { PORT: '7', TAG: 'a: "b" # c' })).toMatchObject({ application: [{ port: 7 }], tags: [{ name: 'a: "b" # c', description: 'as: is' }] });
    expect(read(text, { TAG: 'x' }).application).toMatchObject([{ port: 5000 }]);
    expect(() => read(text)).toThrow("'tags[0].name' needs the environment variable TAG");
  });

  it('reads everything that a marquez.yml has', () => {
    const config = read(`${DB}migrateOnStartup: false
strictRunEvents: true
graphql: {enabled: false}
search: {enabled: true, scheme: https, host: search.test, port: 9201, username: u, password: p}
dbRetention: {frequencyMins: 5, numberOfRowsPerBatch: 10, retentionDays: 30}
exclude: {namespaces: {onRead: {enabled: true, pattern: "tmp.*"}}}
logging: {level: warn, appenders: [{type: console, layout: {type: json}}]}
server: {requestLog: {appenders: []}}`);
    expect(config).toMatchObject({
      migrateOnStartup: false,
      strictRunEvents: true,
      graphql: false,
      search: { url: 'https://search.test:9201', username: 'u', password: 'p' },
      retention: { everyMinutes: 5, rowsPerBatch: 10, retentionDays: 30 },
      hiddenNamespaces: 'tmp.*',
      logging: { json: true, requests: false },
    });
  });

  it.each([
    ['graphql: {enable: true}', "'graphql.enable' is not a setting. There are enabled"],
    ['migrateOnStartup: maybe', "'migrateOnStartup' must be true or false, not 'maybe'"],
    ['server: {adminConnectors: [{port: 70000}]}', "'server.adminConnectors[0].port' must be a port, not '70000'"],
    ['dbRetention: {retentionDays: 0}', "'dbRetention.retentionDays'"],
    ['logging: {level: loud}', "'logging.level' must be one of"],
    ['tags: {name: x}', "'tags' must be a list"],
    ['a: [', 'The configuration is not valid YAML'],
  ])('says what is wrong with %s', (text, message) => {
    expect(() => read(DB + text)).toThrow(ConfigError);
    expect(() => read(DB + text)).toThrow(message);
  });

  it('names the file of a mistake', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'marquez-')), 'mine.yml');
    writeFileSync(file, 'nothing: here');
    expect(() => loadConfig(file, {})).toThrow(`${file}: 'nothing' is not a setting`);
    expect(() => loadConfig(`${file}.not`, {})).toThrow(ConfigError);
  });
});

describe('the address of a database', () => {
  it('can have every form of JDBC', () => {
    expect(postgres('jdbc:postgresql:shop', ', user: me')).toMatchObject({ host: 'localhost', port: 5432, database: 'shop' });
    expect(postgres('jdbc:postgresql://[::1]:1/a%20b?user=x&password=y%26z')).toMatchObject({ host: '::1', port: 1, database: 'a b', user: 'x', password: 'y&z' });
    expect(postgres('postgres://x:y@h/d')).toMatchObject({ host: 'h', user: 'x', password: 'y', database: 'd' });
  });

  it('has the settings of JDBC', () => {
    const url = 'jdbc:postgresql://h/d?currentSchema=s&ApplicationName=app&connectTimeout=3&prepareThreshold=0';
    expect(postgres(url, ', user: me, maxSize: 4')).toMatchObject({ schema: 's', applicationName: 'app', connectionTimeoutMs: 3000, preparedStatements: false, max: 4 });
    expect(postgres('jdbc:postgresql://h/d?sslmode=require', ', user: me').ssl).toEqual({ rejectUnauthorized: false });
    expect(postgres('jdbc:postgresql://h/d?sslmode=verify-full', ', user: me').ssl).toEqual({ rejectUnauthorized: true });
    expect(postgres('jdbc:postgresql://h/d', ', user: me, properties: {sslmode: prefer}').ssl).toBe('prefer');
    expect(() => postgres('jdbc:postgresql://h/d?sslmode=always', ', user: me')).toThrow("'sslmode' must be");
  });

  it('must be one', () => {
    expect(() => postgres('jdbc:mysql://h/d')).toThrow("'db.url' must start with");
    expect(() => postgres('jdbc:postgresql://a,b/d', ', user: me')).toThrow('must have one host');
    expect(() => postgres('jdbc:postgresql://h/d')).toThrow("'db.user' is missing");
  });
});

describe('the options of a PostgreSQL database', () => {
  it('can come from a URL', () => {
    expect(readPostgresUrl('postgres://me:p%40ss@h:1/d?sslmode=require')).toEqual({
      host: 'h', port: 1, database: 'd', user: 'me', password: 'p@ss', ssl: { rejectUnauthorized: false },
    });
    expect(() => new PostgresDatabase({ url: 'mysql://h/d' })).toThrow("'mysql:' is not the start of a PostgreSQL URL");
    expect(() => new PostgresDatabase({ url: 'postgres://h/d' })).toThrow("The option 'user' is missing");
  });
});
