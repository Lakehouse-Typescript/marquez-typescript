import { afterAll, beforeAll, expect, it } from 'vitest';

import { upsertJob } from '../src/store/job-writer.ts';
import { runEvent, schemaOf, start, uuid } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  server = await start({ hiddenNamespaces: 'secret.*' });
});
afterAll(() => server.marquez.close());

interface Options {
  readonly body?: unknown;
  readonly text?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

async function send(method: string, path: string, { body, text = body === undefined ? undefined : JSON.stringify(body), headers }: Options = {}) {
  const response = await server.marquez.fetch(
    new Request(`http://marquez.test${path}`, { method, body: text ?? null, headers: { 'Content-Type': 'application/json', ...headers }, redirect: 'manual' }),
  );
  const answer = await response.text();
  return { status: response.status, headers: response.headers, body: answer === '' ? undefined : (JSON.parse(answer) as Record<string, any>) };
}

it('has the default namespace from the start', async () => {
  const { body } = await send('GET', '/api/v1/namespaces');
  expect(body!['namespaces']).toMatchObject([{ name: 'default', ownerName: 'anonymous', isHidden: false }]);
});

it('leaves hidden namespaces out of the list', async () => {
  await send('PUT', '/api/v1/namespaces/secret-one', { body: { ownerName: 'me' } });
  const { body } = await send('GET', '/api/v1/namespaces');
  expect(body!['namespaces'].map(({ name }: { name: string }) => name)).not.toContain('secret-one');
  expect(await send('GET', '/api/v1/namespaces/secret-one')).toMatchObject({ status: 200 });
});

it('answers with JSON when something is wrong', async () => {
  expect(await send('GET', '/api/v1/namespaces/nope')).toMatchObject({ status: 404, body: { code: 404, message: "Namespace 'nope' not found." } });
  expect(await send('GET', '/nope')).toMatchObject({ status: 404, body: { code: 404 } });
  expect(await send('PATCH', '/api/v1/namespaces')).toMatchObject({ status: 405, body: { code: 405 } });
  expect(await send('GET', '/api/v1/jobs?limit=-1')).toMatchObject({ status: 400, body: { errors: ['query param limit must be greater than or equal to 0'] } });
  expect(await send('PUT', '/api/v1/namespaces/x', { text: '{' })).toMatchObject({ status: 400, body: { code: 400 } });
  expect(await send('PUT', '/api/v1/namespaces/x', { text: '' })).toMatchObject({ status: 422, body: { errors: ['The request body must not be null'] } });
  expect(await send('PUT', '/api/v1/namespaces/x', { text: '{}', headers: { 'Content-Type': 'text/plain' } })).toMatchObject({ status: 415 });
  expect(await send('GET', '/api/v1/namespaces/%E0%A4%A')).toMatchObject({ status: 400 });
});

it('says what is wrong with an event', async () => {
  const { eventTime: _, ...withoutTime } = runEvent() as unknown as Record<string, unknown>;
  expect(await send('POST', '/api/v1/lineage', { body: withoutTime })).toMatchObject({ status: 422, body: { errors: [expect.stringContaining('eventTime')] } });
  expect(await send('POST', '/api/v1/lineage', { body: { ...withoutTime, eventTime: 'today' } })).toMatchObject({
    status: 400, body: { message: "'eventTime' is not a valid ISO 8601 date and time: 'today'" },
  });
});

it('reports malformed batch requests before processing individual events', async () => {
  const path = '/api/v1/lineage/batch';
  expect(await send('POST', path, { body: runEvent() })).toMatchObject({ status: 400, body: { message: expect.stringContaining('array') } });
  expect(await send('POST', path, { text: '[' })).toMatchObject({ status: 400 });
  expect(await send('POST', path, { body: null })).toMatchObject({ status: 422 });
  expect(await send('POST', path, { text: '[]', headers: { 'Content-Type': 'text/plain' } })).toMatchObject({ status: 415 });
});

it('reads packed requests', async () => {
  const stream = new Blob([JSON.stringify(runEvent({ run: 50, job: 'packed' }))]).stream().pipeThrough(new CompressionStream('gzip'));
  const body = await new Response(stream).arrayBuffer();
  const post = (bytes: BodyInit, encoding: string) =>
    server.marquez.fetch(new Request('http://marquez.test/api/v1/lineage', { method: 'POST', body: bytes, headers: { 'Content-Type': 'application/json', 'Content-Encoding': encoding } }));
  expect((await post(body, 'gzip')).status).toBe(201);
  expect((await send('GET', '/api/v1/namespaces/etl/jobs/packed')).status).toBe(200);
  expect((await post('plain', 'gzip')).status).toBe(400);
  expect((await post('plain', 'br')).status).toBe(415);
});

it('creates runs with their address', async () => {
  await send('PUT', '/api/v1/namespaces/shop', { body: { ownerName: 'me' } });
  await send('PUT', '/api/v1/namespaces/shop/jobs/daily', { body: { type: 'BATCH', inputs: [], outputs: [] } });
  const created = await send('POST', '/api/v1/namespaces/shop/jobs/daily/runs', { body: { id: uuid(77) } });
  expect(created.status).toBe(201);
  expect(created.headers.get('Location')).toBe(`http://marquez.test/api/v1/jobs/runs/${uuid(77)}`);
  expect(await send('POST', '/api/v1/namespaces/shop/jobs/daily/runs', { body: { id: uuid(77) } })).toMatchObject({ status: 400, body: { message: expect.stringContaining('already exists') } });
});

it('sends clients on to the new name of a job', async () => {
  await server.client.emit(runEvent({ run: 70, job: 'new' }));
  const { rows } = await server.database.query("SELECT uuid, namespace_uuid FROM jobs WHERE name = 'new'");
  const [target] = rows;
  await upsertJob(server.database, {
    type: 'BATCH', now: '2026-01-01T00:00:00Z', namespaceUuid: target!['namespace_uuid']!, namespaceName: 'etl', name: 'old', description: null,
    location: null, symlinkTargetUuid: target!['uuid']!, inputs: null, currentRunUuid: null,
  });
  const { status, headers } = await send('GET', '/api/v1/namespaces/etl/jobs/old?x=1');
  expect([status, headers.get('Location')]).toEqual([301, 'http://marquez.test/api/v1/namespaces/etl/jobs/new?x=1']);
});

it('has names with every character', async () => {
  const name = 's3://bucket/päth?a=b#c%20d';
  await server.client.emit(runEvent({ run: 60, outputs: { [name]: { schema: schemaOf('id') } } }));
  expect(await server.client.getDataset('db', name)).toMatchObject({ name, id: { namespace: 'db', name } });
});

it('counts what happens', async () => {
  const response = await server.marquez.fetch(new Request('http://marquez.test/metrics'));
  const text = await response.text();
  expect(text).toMatch(/^marquez_lineage_events_total\{type="run",result="stored"\} [1-9]/m);
  expect(text).toMatch(/^marquez_http_request_duration_seconds_count\{method="POST",path="\/api\/v1\/lineage",status="201"\} [1-9]/m);
  expect(text).toMatch(/^marquez_job_runs_active /m);
});

it('answers operators', async () => {
  const admin = async (path: string) => {
    const response = await server.marquez.admin(new Request(`http://marquez.test${path}`));
    return [response.status, await response.text()] as const;
  };
  expect(await admin('/ping')).toEqual([200, 'pong\n']);
  const [status, health] = await admin('/healthcheck');
  expect([status, JSON.parse(health)]).toMatchObject([200, { postgresql: { healthy: true } }]);
  expect((await admin('/metrics'))[1]).toContain('marquez_namespace_total');
  expect((await admin('/other'))[0]).toBe(404);
});
