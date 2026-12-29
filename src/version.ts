import pkg from '../package.json' with { type: 'json' };

/** The version of this package. */
export const VERSION = pkg.version;
/** The version of Marquez whose API and database schema this package has. */
export const MARQUEZ_VERSION = '0.51.1';
