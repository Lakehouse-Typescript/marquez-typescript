import type { InputDataset, OutputDataset, RunEvent } from '../client/event.ts';
import { randomUuid } from '../util/uuid.ts';

export interface GenerateOptions {
  /** The default is 5. */
  readonly jobs?: number | undefined;
  /** The default is 10. */
  readonly runsPerJob?: number | undefined;
  /** How many jobs have a last run that is still active. The default is 0. */
  readonly activeRuns?: number | undefined;
  /** How many runs of a job fail at most. The default is 2. */
  readonly maxFailsPerJob?: number | undefined;
  /** In seconds. The default is 300. */
  readonly minRunDuration?: number | undefined;
  /** In seconds. The default is 900. */
  readonly maxRunDuration?: number | undefined;
  /** When the first run of a job starts. The default is now. */
  readonly startTime?: Date | undefined;
  /** When the first run of a job ends. The default is a random time after its start. */
  readonly endTime?: Date | undefined;
  /** How large a START event is, roughly. More bytes give more datasets. */
  readonly bytesPerEvent?: number | undefined;
}

const DATASETS_PER_EVENT = 8;
const FIELDS_PER_EVENT = 16;
const BYTES_PER_FIELD = 256;
const BYTES_PER_RUN = 578;
const BYTES_PER_JOB = 58;
export const BYTES_PER_EVENT = BYTES_PER_RUN + BYTES_PER_JOB + BYTES_PER_FIELD * FIELDS_PER_EVENT * DATASETS_PER_EVENT;

const FIELD_TYPES = ['VARCHAR', 'TEXT', 'INTEGER'];
const PRODUCER = 'https://github.com/MarquezProject/marquez';
const SCHEMA = 'https://openlineage.io/spec';

const below = (limit: number): number => Math.floor(Math.random() * limit);
const between = (min: number, max: number): number => min + below(max - min + 1);
const newName = (kind: string): string => `${kind}${below(2 ** 31 - 1)}`;

function check(condition: boolean, message: string): void {
  if (!condition) throw new RangeError(message);
}

/** Makes up runs of jobs that read and write datasets, in the order of their time. */
export function generateEvents(options: GenerateOptions = {}): RunEvent[] {
  const { jobs = 5, runsPerJob = 10, activeRuns = 0, maxFailsPerJob = 2, minRunDuration = 300, maxRunDuration = 900 } = options;
  const { startTime = new Date(), bytesPerEvent = BYTES_PER_EVENT } = options;
  const { endTime = new Date(startTime.getTime() + between(minRunDuration, Math.max(minRunDuration, maxRunDuration)) * 1000) } = options;
  check(maxFailsPerJob <= runsPerJob, 'There cannot be more failed runs than runs');
  check(minRunDuration <= maxRunDuration, 'The shortest duration of a run must not be longer than the longest one');
  check(startTime < endTime, 'A run must start before it ends');

  const namespace = newName('namespace');
  const newDatasets = (count: number, fields: number): (InputDataset & OutputDataset)[] =>
    Array.from({ length: count }, () => ({
      namespace,
      name: newName('dataset'),
      facets: {
        schema: {
          _producer: PRODUCER,
          _schemaURL: `${SCHEMA}/facets/1-1-1/SchemaDatasetFacet.json#/$defs/SchemaDatasetFacet`,
          fields: Array.from({ length: fields }, () => ({
            name: newName('field'),
            type: FIELD_TYPES[below(FIELD_TYPES.length)],
            description: newName('description'),
          })),
        },
      },
    }));

  const events: RunEvent[] = [];
  for (let i = 0; i < jobs; i++) {
    const job = { namespace, name: newName('job') };
    const failed = new Set<number>();
    while (failed.size < maxFailsPerJob) failed.add(below(runsPerJob));
    let [start, end] = [startTime.getTime(), endTime.getTime()];
    for (let attempt = 0; attempt < runsPerJob; attempt++) {
      const inputFields = below(FIELDS_PER_EVENT);
      const datasets =
        bytesPerEvent > BYTES_PER_EVENT
          ? Math.floor((bytesPerEvent - BYTES_PER_RUN - BYTES_PER_JOB) / (FIELDS_PER_EVENT * BYTES_PER_FIELD))
          : DATASETS_PER_EVENT;
      const inputs = below(datasets);
      const common = {
        producer: PRODUCER,
        schemaURL: `${SCHEMA}/2-0-2/OpenLineage.json#/$defs/RunEvent`,
        job,
        run: {
          runId: randomUuid(),
          facets: {
            nominalTime: {
              _producer: PRODUCER,
              _schemaURL: `${SCHEMA}/facets/1-0-1/NominalTimeRunFacet.json#/$defs/NominalTimeRunFacet`,
              nominalStartTime: new Date(start).toISOString(),
              nominalEndTime: new Date(start + 3_600_000).toISOString(),
            },
          },
        },
      };
      events.push({
        eventType: 'START',
        eventTime: new Date(start).toISOString(),
        ...common,
        inputs: newDatasets(inputs, inputFields),
        outputs: newDatasets(datasets - inputs, FIELDS_PER_EVENT - inputFields),
      });
      events.push({ eventType: failed.has(attempt) ? 'FAIL' : 'COMPLETE', eventTime: new Date(end).toISOString(), ...common });
      start = end;
      end += between(minRunDuration, maxRunDuration) * 1000;
    }
  }
  events.sort((a, b) => (a.eventTime < b.eventTime ? -1 : a.eventTime > b.eventTime ? 1 : 0));

  // The last completed run of some jobs stays active.
  const active = new Set<string>();
  return events
    .reverse()
    .filter(({ job, eventType }) => {
      if (eventType !== 'COMPLETE' || active.size >= activeRuns || active.has(job.name)) return true;
      active.add(job.name);
      return false;
    })
    .reverse();
}
