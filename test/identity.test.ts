// The expected values come from a Marquez 0.51 server that received the same event. Both servers have to give
// the same ids to the same things, because they can work on the same database.
import { afterAll, beforeAll, expect, it } from 'vitest';

import { scriptChecksum } from '../src/db/migrate.ts';
import { parseUuid } from '../src/util/uuid.ts';
import { start } from './support.ts';

const EVENT = String.raw`{"eventType":"COMPLETE","eventTime":"2026-01-01T12:00:00Z","producer":"https://example.com/producer",
"schemaURL":"https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/RunEvent","run":{"runId":"not-a-uuid","facets":{
"nominalTime":{"_producer":"p","_schemaURL":"s","nominalStartTime":"2026-01-01T00:00:00Z","nominalEndTime":"2026-01-02T00:00:00Z"},
"numbers":{"_producer":"p","_schemaURL":"s","a":1.0,"b":1e21,"c":1E-7,"d":12345678901234567890,"e":0.1,"f":100.0,"g":1.50}}},
"job":{"namespace":"vector-ns","name":"load","facets":{"sourceCodeLocation":{"_producer":"p","_schemaURL":"s","type":"git","url":"https://github.com/a/b"}}},
"inputs":[{"namespace":"vector-db","name":"raw","facets":{"schema":{"_producer":"p","_schemaURL":"s",
"fields":[{"name":"id","type":"INTEGER"},{"name":"naïve","type":"VARCHAR","description":"text"}]}}}],
"outputs":[{"namespace":"vector-db","name":"clean","facets":{"schema":{"_producer":"p","_schemaURL":"s","fields":[{"name":"id","type":"INTEGER"}]},
"dataSource":{"_producer":"p","_schemaURL":"s","name":"warehouse","uri":"postgres://host:5432/db"}}}]}`;

let server: Awaited<ReturnType<typeof start>>;
const first = async (query: string) => (await server.database.query(query)).rows[0];
beforeAll(async () => {
  server = await start();
  const response = await server.marquez.fetch(
    new Request('http://marquez.test/api/v1/lineage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: EVENT }),
  );
  expect(response.status).toBe(201);
});
afterAll(() => server.marquez.close());

it('gives versions the same ids as Marquez', async () => {
  expect(await first('SELECT version FROM job_versions')).toEqual({ version: 'ea786249-7753-3dbb-b0d7-26b8439c9f29' });
  const { rows } = await server.database.query('SELECT dataset_name, version, dataset_schema_version_uuid AS schema FROM dataset_versions ORDER BY 1');
  expect(rows).toEqual([
    { dataset_name: 'clean', version: '7ae5a5ff-3e8f-3598-964c-311d2c99107b', schema: '5120e708-d261-3dd4-94ba-7c6bee752090' },
    { dataset_name: 'raw', version: 'b8b3b08b-8674-3838-8495-854d44e4591f', schema: '3a2ac981-ebe3-3e93-be9f-06993253c5d5' },
  ]);
});

it('gives runs whose id is no UUID the same id as Marquez', async () => {
  expect(await first('SELECT uuid, external_id FROM runs')).toEqual({ uuid: '84b1b24b-c3a1-3f06-a7c7-46d2ee9dd6f7', external_id: 'not-a-uuid' });
});

it('stores run arguments like Marquez', async () => {
  expect(await first('SELECT args, checksum FROM run_args')).toEqual({
    args: '{"nominal_start_time":"2026-01-01T00:00Z","nominal_end_time":"2026-01-02T00:00Z"}',
    checksum: '5b4df3db9b03285c0b79ada62735d77af1744b8714aebb368c36c112d0b0ab01',
  });
});

it('writes numbers like Marquez', async () => {
  const { facet } = (await first("SELECT facet FROM run_facets WHERE name = 'numbers'"))!;
  expect(facet).toBe(
    '{"numbers": {"a": 1.0, "b": 1000000000000000000000, "c": 0.00000010, "d": 12345678901234567890, "e": 0.1, "f": 100.0, "g": 1.5, "_producer": "p", "_schemaURL": "s"}}',
  );
});

it('has the checksums of Flyway', async () => {
  expect(scriptChecksum('SELECT 1;\r\nSELECT 2;\n')).toBe(scriptChecksum('SELECT 1;\nSELECT 2;'));
  expect((await server.database.query("SELECT checksum FROM flyway_schema_history WHERE version = '1'")).rows).toEqual([{ checksum: '-921782407' }]);
});

it('reads UUIDs in every form that Java accepts', () => {
  expect(parseUuid('1-2-3-4-5')).toBe('00000001-0002-0003-0004-000000000005');
  expect(() => parseUuid('nothing')).toThrow();
});
