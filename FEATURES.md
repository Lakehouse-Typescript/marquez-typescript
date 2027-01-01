# Marquez TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line)

## Collect lineage

- Send OpenLineage events from TypeScript and track the jobs that produced a dataset.
- [Send a batch](docs/workflows.md#send-a-batch) and use the returned indexes to retry individual events.
- Store metadata in memory for a test or use PostgreSQL for a shared service.

## Explore relationships

- Follow links between jobs, runs and datasets in the web interface.
- [Trace one run](docs/workflows.md#trace-one-run) from its output columns to the exact source versions it read.
- Query metadata over REST or GraphQL from an application.

## Read large listings

- Call `page()` to fetch one page with its total count or `all()` to collect the full listing.
- Iterate results lazily and stop once the desired job appears.

[Send events](README.md#send-events) · [Ask questions](README.md#ask-questions) · [Library guide](docs/library.md)
