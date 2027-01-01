import type { Queryable } from '../db/driver.ts';

type LabelValues = Readonly<Record<string, string>>;

const escape = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelText = (names: readonly string[], values: readonly string[]): string =>
  names.length === 0 ? '' : `{${names.map((name, i) => `${name}="${escape(values[i]!)}"`).join(',')}}`;

abstract class Metric<Series> {
  readonly name: string;
  readonly help: string;
  abstract readonly type: string;
  protected readonly labels: readonly string[];
  protected readonly series = new Map<string, { readonly values: readonly string[]; data: Series }>();

  constructor(name: string, help: string, labels: readonly string[] = []) {
    this.name = name;
    this.help = help;
    this.labels = labels;
  }

  protected abstract create(): Series;
  protected abstract lines(data: Series, values: readonly string[]): string[];

  protected of(labels: LabelValues): { data: Series } {
    const values = this.labels.map((name) => labels[name] ?? '');
    const key = values.join('\u0000');
    let entry = this.series.get(key);
    if (!entry) {
      entry = { values, data: this.create() };
      this.series.set(key, entry);
    }
    return entry;
  }

  toText(): string {
    if (this.labels.length === 0) this.of({});
    const lines = [...this.series.values()].flatMap(({ data, values }) => this.lines(data, values));
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`, ...lines, ''].join('\n');
  }
}

/** A value that goes up, or up and down when its type is `gauge`. */
export class Counter extends Metric<number> {
  readonly type: 'counter' | 'gauge';

  constructor(name: string, help: string, labels: readonly string[] = [], type: 'counter' | 'gauge' = 'counter') {
    super(name, help, labels);
    this.type = type;
  }

  protected create(): number {
    return 0;
  }

  protected lines(data: number, values: readonly string[]): string[] {
    return [`${this.name}${labelText(this.labels, values)} ${data}`];
  }

  add(labels: LabelValues = {}, amount = 1): void {
    this.of(labels).data += amount;
  }
}

/** A value that is read when the metrics are asked for. */
class Observed extends Metric<null> {
  readonly type: 'counter' | 'gauge';
  private readonly read: () => number;

  constructor(name: string, help: string, read: () => number, type: 'counter' | 'gauge') {
    super(name, help);
    this.read = read;
    this.type = type;
  }

  protected create(): null {
    return null;
  }

  protected lines(): string[] {
    return [`${this.name} ${this.read()}`];
  }
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface Distribution {
  readonly counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric<Distribution> {
  readonly type = 'histogram';

  protected create(): Distribution {
    return { counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
  }

  protected lines({ counts, sum, count }: Distribution, values: readonly string[]): string[] {
    const names = [...this.labels, 'le'];
    let total = 0;
    return [
      ...BUCKETS.map((bound, i) => {
        total += counts[i]!;
        return `${this.name}_bucket${labelText(names, [...values, String(bound)])} ${total}`;
      }),
      `${this.name}_bucket${labelText(names, [...values, '+Inf'])} ${count}`,
      `${this.name}_sum${labelText(this.labels, values)} ${sum}`,
      `${this.name}_count${labelText(this.labels, values)} ${count}`,
    ];
  }

  observe(labels: LabelValues, value: number): void {
    const { data } = this.of(labels);
    const bucket = BUCKETS.findIndex((bound) => value <= bound);
    if (bucket !== -1) data.counts[bucket]!++;
    data.sum += value;
    data.count++;
  }
}

/** The metrics of a server in the text format of Prometheus. */
export class Metrics {
  readonly events = new Counter('marquez_lineage_events_total', 'Total number of received OpenLineage events.', ['type', 'result']);
  readonly requests = new Histogram('marquez_http_request_duration_seconds', 'Time to answer a request.', ['method', 'path', 'status']);
  readonly statements = new Histogram(
    'marquez_db_duration_seconds_by_http_call', 'Time of the database statements of a request.', ['http_method', 'http_path'],
  );

  private readonly observed: Observed[] = [];

  /** Adds a metric whose value is read when the metrics are asked for. */
  observe(name: string, help: string, read: () => number, type: 'counter' | 'gauge' = 'gauge'): void {
    this.observed.push(new Observed(name, help, read, type));
  }

  /** The text format of Prometheus. */
  toText(): string {
    return [...Object.values(this), ...this.observed]
      .filter((value): value is Counter | Histogram | Observed => value instanceof Metric)
      .map((metric) => metric.toText())
      .join('');
  }
}

/** One database snapshot per scrape, shared by REST and OpenLineage writes. */
export async function entityMetrics(db: Queryable): Promise<string> {
  const namespaces = new Counter('marquez_namespace_total', 'Total number of namespaces.', [], 'gauge');
  const sources = new Counter('marquez_source_total', 'Total number of sources.', [], 'gauge');
  const datasets = new Counter('marquez_dataset_total', 'Total number of datasets.', ['namespace_name', 'dataset_type'], 'gauge');
  const datasetVersions = new Counter('marquez_dataset_versions_total', 'Total number of dataset versions.', [
    'namespace_name', 'dataset_type', 'dataset_name',
  ], 'gauge');
  const jobs = new Counter('marquez_job_total', 'Total number of jobs.', ['namespace_name', 'job_type'], 'gauge');
  const jobVersions = new Counter('marquez_job_versions_total', 'Total number of job versions.', [
    'namespace_name', 'job_type', 'job_name',
  ], 'gauge');
  const runsActive = new Counter('marquez_job_runs_active', 'Total number of active job runs.', [], 'gauge');
  const runsCompleted = new Counter('marquez_job_runs_completed', 'Total number of completed job runs.', [], 'gauge');
  const failed = new Counter('marquez_job_runs_failed', 'Total number of failed job runs.', [], 'gauge');
  const aborted = new Counter('marquez_job_runs_aborted', 'Total number of aborted job runs.', [], 'gauge');
  const states = new Map([['RUNNING', runsActive], ['COMPLETED', runsCompleted], ['FAILED', failed], ['ABORTED', aborted]]);
  const { rows } = await db.query(`
    SELECT 'namespace' AS kind, NULL AS ns, NULL AS category, NULL AS name, count(*) AS amount
      FROM namespaces WHERE is_hidden IS FALSE
    UNION ALL SELECT 'source', NULL, NULL, NULL, count(*) FROM sources
    UNION ALL SELECT 'run', NULL, current_run_state, NULL, count(*) FROM runs GROUP BY current_run_state
    UNION ALL SELECT 'job', j.namespace_name, j.type, j.name, count(v.uuid)
      FROM jobs_view j LEFT JOIN job_versions v ON v.job_uuid = j.uuid
      GROUP BY j.uuid, j.namespace_name, j.type, j.name
    UNION ALL SELECT 'dataset', d.namespace_name, d.type, d.name, count(v.uuid)
      FROM datasets d LEFT JOIN dataset_versions v ON v.dataset_uuid = d.uuid
      WHERE d.is_hidden IS FALSE GROUP BY d.uuid, d.namespace_name, d.type, d.name`);
  for (const row of rows) {
    const amount = Number(row.amount);
    const namespace_name = row.ns ?? '';
    const type = row.category ?? '';
    switch (row.kind) {
      case 'namespace': namespaces.add({}, amount); break;
      case 'source': sources.add({}, amount); break;
      case 'run': states.get(type)?.add({}, amount); break;
      case 'job':
        jobs.add({ namespace_name, job_type: type });
        jobVersions.add({ namespace_name, job_type: type, job_name: row.name! }, amount);
        break;
      case 'dataset':
        datasets.add({ namespace_name, dataset_type: type });
        datasetVersions.add({ namespace_name, dataset_type: type, dataset_name: row.name! }, amount);
        break;
    }
  }
  return [namespaces, sources, jobs, jobVersions, datasets, datasetVersions, ...states.values()]
    .map((metric) => metric.toText()).join('');
}
