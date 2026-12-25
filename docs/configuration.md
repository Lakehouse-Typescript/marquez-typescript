# Configuration

`marquez-typescript` reads the `marquez.yml` of Marquez. It takes the file that you name, or the one of `MARQUEZ_CONFIG`, or `marquez.yml` in the current folder. Without a file it uses the environment and sensible defaults.

```sh
npx marquez-typescript check marquez.yml
```

checks a file and names the setting that needs a change.

## Without a file

| Variable | Default | |
|---|---|---|
| `MARQUEZ_PORT` | `5000` | API and web UI |
| `MARQUEZ_ADMIN_PORT` | `5001` | `/healthcheck`, `/ping` and `/metrics` |
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | `localhost`, `5432`, `marquez`, `marquez`, `marquez` | PostgreSQL, used when the host or the database is set |
| `MARQUEZ_DATA` | `./marquez-data` | the folder of the embedded database |
| `MIGRATE_ON_STARTUP` | `true` | create and update the tables at the start |
| `SEARCH_ENABLED`, `SEARCH_HOST`, `SEARCH_PORT` | `false`, `opensearch`, `9200` | full text search |

## The file

`${NAME}` and `${NAME:-default}` take values from the environment. Every section is optional except `db`.

```yaml
server:
  applicationConnectors:
    - type: http
      port: ${MARQUEZ_PORT:-5000}
  adminConnectors:
    - type: http
      port: ${MARQUEZ_ADMIN_PORT:-5001}

db:
  url: jdbc:postgresql://localhost:5432/marquez
  user: marquez
  password: ${POSTGRES_PASSWORD}
  maxSize: 20

migrateOnStartup: true

graphql:
  enabled: true

webUi:
  enabled: true

# Delete metadata that was not used for 30 days
dbRetention:
  frequencyMins: 15
  numberOfRowsPerBatch: 1000
  retentionDays: 30

# Keep some namespaces out of the lists
exclude:
  namespaces:
    onRead:
      enabled: true
      pattern: "tmp_.*"

# Tags that exist from the start
tags:
  - name: PII
    description: Personally identifiable information

search:
  enabled: true
  scheme: http
  host: localhost
  port: 9200
  username: admin
  password: admin

logging:
  level: INFO
  appenders:
    - type: console
      layout:
        type: json
```

### server

A connector has a `type` (`http` or `https`), a `port` and a `bindHost`. The default ports are 8080 and 8081, as in Marquez. HTTPS takes a PKCS #12 file:

```yaml
server:
  applicationConnectors:
    - type: https
      port: 8443
      keyStorePath: marquez.p12
      keyStorePassword: ${KEY_STORE_PASSWORD}
```

An empty list `requestLog: {appenders: []}` turns the log of requests off.

### db

`url` can be

- `jdbc:postgresql://host:port/name` or `postgres://user:password@host:port/name`,
- `pglite:folder` for an embedded database, or `pglite:memory` for one that lives as long as the server.

These settings work in the URL and under `properties`:

| Setting | |
|---|---|
| `sslmode` | `disable`, `allow`, `prefer`, `require`, `verify-ca` or `verify-full` |
| `sslrootcert` | the certificate of the authority, a PEM file |
| `currentSchema` | the schema of the tables |
| `ApplicationName` | the name in `pg_stat_activity` |
| `connectTimeout` | seconds |
| `prepareThreshold=0` | for a pooler in transaction mode, such as PgBouncer. Upgrade an existing database with `db-migrate` on a direct connection first. |

At the start the server waits up to ten seconds for the database. `flyway.connectRetries` changes that.

### flyway

`table` and `installedBy` say where the history of the tables is and who appears in it.

### metrics and sentry

They are accepted, so your file works as it is. Metrics are always at `/metrics` of the admin port, and errors go to the log.

## Commands

| Command | |
|---|---|
| `server [marquez.yml]` | starts the server; also the default |
| `check [marquez.yml]` | checks a configuration |
| `db-migrate [marquez.yml]` | creates or updates the tables |
| `db-retention [marquez.yml]` | deletes old metadata once; `--dry-run` only counts it |
| `metadata` | writes events of made-up jobs to a file |
| `seed` | sends the events of a file to a server |

`marquez-typescript <command> --help` shows the options.
