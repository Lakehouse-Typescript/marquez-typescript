# Compatibility

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

`marquez-typescript` follows Marquez 0.51 (`main` of the project, commit `180f37b2`): the same API, the same tables, the same ids.

## How it is checked

- **Integration tests of Marquez.** Its 120 Java tests of the HTTP API run against this server. 117 pass, and the other three look at names of Java classes in messages and metrics.
- **Clients.** The Java and the Python client of Marquez work as they are.
- **Side by side.** Thousands of random events and requests go to both servers. The rows in all tables and the answers are compared one by one. What differs is in the list below.
- **Taking turns.** Both servers can use one database, one after the other, and read what the other one wrote.
- **Upgrades.** Databases of Marquez 0.15 to 0.45 end up with the same tables and the same data.

## Switching

1. Stop Marquez.
2. Start `node dist/cli/main.js server marquez.yml` with the same file.

The web UI is on the port of the API, so a separate web server is optional. The history of the tables is the one of Flyway, so you can go back to Marquez at any time.

The first clean-up of old metadata adds six indexes whose names end in `_retention_idx`. They make deleting fast, and Marquez works with them as well.

## What works better here

### Events

- `nominalStartTime` and `nominalEndTime` of a run come from the `nominalTime` facet of its events.
- A run keeps its start when it reports `RUNNING` or `OTHER`, so its duration is the whole duration.
- Column lineage reads the `transformations` of each input field, as current OpenLineage producers send them, next to the older description and type of the whole field.
- `columnLineage` and `symlinks` facets without content are accepted, and so are events without `eventType`.
- An event is in the search index only after it is stored.
- Several writers can send the first events of the same job and dataset at once.

### Answers

- For HTTP 400 or 422, use the field named in the response to correct the request. Upstream Marquez returns HTTP 500 for malformed JSON.
- For an invalid node ID, HTTP 404 includes a hint. Column lineage requests require a supported node type. A `run:` node returns HTTP 400.
- `Location` of a new run is the full URL.
- Renamed jobs redirect with their query string.
- Request bodies can be compressed with gzip or deflate, and long answers are compressed.
- JSON can be 1,000 levels deep.

### Lineage

- The lineage of a dataset starts at a job whose current version uses it.
- Column lineage has both directions of every edge, and `withDownstream=true` works for fields that only are a source.
- Lineage nodes of datasets show their tags.
- Jobs that were merged under a new name show the inputs and outputs of all their names.
- Ids can have colons in the namespace, such as `dataset:arn:aws:glue:eu-west-1:table/db/orders`.
- For inputs with an unknown producer, upstream runs show `producedByRunId: null`.

### Datasets, jobs and tags

- Every dataset of a list has its facets, and every job of a list has its last ten runs, as the dashboard shows them.
- A dataset with several names always shows its primary name in lineage and column lineage.
- Datasets can be read by each of their names, with versions, facets and column lineage.
- Versions can be read by the id of the version as well as by the id of its row.
- `totalCount` of a list of jobs respects `lastRunStates`.
- A tag on a field goes to exactly this field, upper and lower case included.
- `PUT` brings a deleted dataset back.
- A namespace can change its description, and go back to an earlier owner.
- Search sorts by `NAME` or `UPDATE_AT` as asked.
- Statistics by week work without a time zone and use UTC then.

### GraphQL

- Every field of the schema has a working resolver.
- `lineageFromJob` respects `depth`.
- Up to 100 queries can go into one request.

### Operations

- A new database is ready in about half a second, with all tables or none.
- Servers behind a pooler in transaction mode, such as PgBouncer, can start and work at the same time.
- Databases in which two jobs have the same full name can be upgraded. One of them gets a number after its name and points to the other.
- Retention deletes events without a run too, counts exactly on a dry run, removes jobs that have tags, and is about five times as fast.
- A mistake in `marquez.yml` is named with its place in the file.
- The tables can be in any schema, with `currentSchema`.

## Good to know

- `tags` in the body of `PUT /jobs/{job}` are left out, as in Marquez. Use `POST /jobs/{job}/tags/{tag}`.
- The messages of GraphQL validation are those of graphql-js.
- Metrics have the names of Marquez for events, requests and jobs, and those of Node.js for memory and CPU.
