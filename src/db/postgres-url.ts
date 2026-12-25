import type { PostgresOptions } from './postgres.ts';

export interface PostgresUrlOptions {
  /** Settings that the URL can overrule. */
  readonly settings?: Readonly<Record<string, string>>;
  /** Reads the file that `sslrootcert` names. */
  readonly readFile?: ((name: string) => string | Uint8Array) | undefined;
}

function sslOf(mode: string | undefined, rootCertificate: string | undefined, readFile: PostgresUrlOptions['readFile']): PostgresOptions['ssl'] {
  if (rootCertificate !== undefined && !readFile) throw new TypeError("'sslrootcert' works in a configuration file: give the certificate with the option 'ssl'");
  const ca = rootCertificate === undefined ? {} : { ca: readFile!(rootCertificate) as string };
  switch (mode) {
    case undefined:
    case 'disable':
      return false;
    case 'allow':
    case 'prefer':
      return 'prefer';
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-ca':
      return { ...ca, checkServerIdentity: () => undefined };
    case 'verify-full':
      return { ...ca, rejectUnauthorized: true };
    default:
      throw new TypeError(`'sslmode' must be disable, allow, prefer, require, verify-ca or verify-full, not '${mode}'`);
  }
}

const decode = (text: string): string | undefined => decodeURIComponent(text) || undefined;

/** Reads `postgres://user:password@host:port/name?setting=value`, with or without `jdbc:` in front and with the settings of JDBC. */
export function readPostgresUrl(url: string, { settings: defaults = {}, readFile }: PostgresUrlOptions = {}): PostgresOptions {
  const [, rest] = /^(?:jdbc:)?postgres(?:ql)?:(.*)$/.exec(url) ?? [];
  if (rest === undefined) throw new TypeError(`'${url.split(':')[0]}:' is not the start of a PostgreSQL URL`);
  let location: URL;
  try {
    location = new URL(`postgresql:${rest.startsWith('//') ? rest : `//localhost/${rest.replace(/^\//, '')}`}`);
  } catch {
    throw new TypeError(rest.split('/')[2]?.includes(',') ? 'must have one host' : 'is not a URL');
  }
  if (location.hostname.includes(',')) throw new TypeError(`must have one host, not '${location.hostname}'`);
  const settings: Readonly<Record<string, string>> = { ...defaults, ...Object.fromEntries(location.searchParams) };
  const { ssl, sslmode = ssl === 'true' || ssl === '' ? 'verify-full' : undefined, sslrootcert, currentSchema, ApplicationName, connectTimeout } = settings;
  const user = decode(location.username) ?? settings['user'];
  const password = decode(location.password) ?? settings['password'];
  const name = decode(location.pathname.slice(1));
  return {
    host: location.hostname.replace(/^\[|\]$/g, '') || 'localhost',
    port: Number(location.port || 5432),
    ...(name === undefined ? {} : { database: name }),
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
    ssl: sslOf(sslmode, sslrootcert, readFile),
    ...(currentSchema === undefined ? {} : { schema: currentSchema }),
    ...(ApplicationName === undefined ? {} : { applicationName: ApplicationName }),
    ...(Number(connectTimeout) > 0 ? { connectionTimeoutMs: Number(connectTimeout) * 1000 } : {}),
    ...(settings['prepareThreshold'] === '0' ? { preparedStatements: false } : {}),
  };
}
