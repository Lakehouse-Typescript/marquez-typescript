import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MarquezClient } from '../src/client/index.ts';
import { serve, webUi } from '../src/node.ts';
import type { RunningServer } from '../src/node.ts';
import { runEvent } from './support.ts';

const folder = mkdtempSync(join(tmpdir(), 'marquez-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('serve', () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await serve(
      async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/fails') throw new Error('oh no');
        if (pathname === '/long') return new Response('x'.repeat(5000), { headers: { 'Content-Type': 'text/plain' } });
        if (pathname === '/slow') await new Promise((done) => setTimeout(done, 100));
        return Response.json({ method: request.method, url: request.url, body: await request.text() });
      },
      { port: 0, host: '127.0.0.1', maxBodyBytes: 100 },
    );
  });
  afterAll(() => server.close());

  it('hands requests on', async () => {
    const response = await fetch(`${server.url}/a?b=1`, { method: 'POST', body: 'hello' });
    expect(await response.json()).toEqual({ method: 'POST', url: `${server.url}/a?b=1`, body: 'hello' });
  });

  it('packs long answers for clients that can read them', async () => {
    const packed = await fetch(`${server.url}/long`);
    expect(packed.headers.get('content-encoding')).toBe('gzip');
    expect(await packed.text()).toHaveLength(5000);
    const plain = await fetch(`${server.url}/long`, { headers: { 'Accept-Encoding': 'identity' } });
    expect(plain.headers.get('content-encoding')).toBeNull();
  });

  it('answers when something is wrong', async () => {
    expect((await fetch(`${server.url}/fails`)).status).toBe(500);
    expect((await fetch(`${server.url}/a`, { method: 'POST', body: 'x'.repeat(101) })).status).toBe(413);
  });

  it('finishes its answers before it closes', async () => {
    const other = await serve(async () => new Promise((done) => setTimeout(() => done(new Response('late')), 100)), { port: 0, host: '127.0.0.1' });
    const answer = fetch(other.url).then((response) => response.text());
    await new Promise((done) => setTimeout(done, 30));
    await other.close();
    expect(await answer).toBe('late');
    await expect(fetch(other.url)).rejects.toThrow();
  });

  it('serves HTTPS', async ({ skip }) => {
    try {
      const subject = ['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'];
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', 'key.pem', '-out', 'cert.pem', ...subject], { cwd: folder, stdio: 'ignore' });
    } catch {
      skip('openssl is needed');
    }
    const cert = readFileSync(join(folder, 'cert.pem'));
    const secure = await serve(async (request) => new Response(request.url), { port: 0, tls: { cert, key: readFileSync(join(folder, 'key.pem')) } });
    const text = await new Promise<string>((resolve, reject) => {
      get(`https://localhost:${secure.port}/x`, { ca: cert, agent: false }, (response) => {
        response.setEncoding('utf8').once('data', resolve);
      }).once('error', reject);
    });
    expect(text).toBe(`https://localhost:${secure.port}/x`);
    await secure.close();
  });
});

describe('the web UI', () => {
  const ui = webUi({ advancedSearch: false });
  const open = (path: string, headers = {}) => ui(new Request(`http://marquez.test${path}`, { headers: { Accept: 'text/html', ...headers } }));

  it('has a page for every address of its own', async () => {
    const page = await open('/');
    expect(page?.headers.get('Content-Type')).toContain('text/html');
    const html = await page!.text();
    expect(html).toContain('<div id="root">');
    expect(await (await open('/lineage/job/a/b'))!.text()).toBe(html);
    const script = /src="(\/[^"]+\.js)"/.exec(html)![1]!;
    expect((await open(script))?.headers.get('Content-Type')).toContain('javascript');
  });

  it('leaves the API alone', async () => {
    expect(await open('/api/v1/namespaces')).toBeUndefined();
  });

  it('serves only its own files', async () => {
    for (const path of ['/..%2fpackage.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/%00']) {
      const text = await (await open(path))?.text();
      expect(text ?? '').not.toContain('"marquez-typescript"');
    }
  });
});

const MAIN = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
const environment = { PATH: process.env['PATH'], NODE_NO_WARNINGS: '1' };
const run = (...args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], { cwd: folder, env: environment });
    let [out, err] = ['', ''];
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => resolve({ code, out, err }));
  });

describe.concurrent('the command line', () => {
  it('explains itself', async ({ expect }) => {
    expect(await run('--help')).toMatchObject({ code: 0, out: expect.stringContaining('db-retention') });
    expect(await run('--version')).toMatchObject({ code: 0, out: expect.stringMatching(/^marquez-typescript \d/) });
  });

  it('says what is wrong', async ({ expect }) => {
    expect(await run('serve')).toMatchObject({ code: 1, err: expect.stringContaining("There is no command 'serve'") });
    expect(await run('db-retention', '--retention-days', 'x')).toMatchObject({ code: 1, err: "--retention-days must be a number from 1 on, not 'x'\n" });
    expect(await run('check', 'nope.yml')).toMatchObject({ code: 1, err: expect.stringContaining('nope.yml') });
  });

  it('runs a server, fills it and stops it', async ({ expect }) => {
    const [port, adminPort] = [await freePort(), await freePort()];
    writeFileSync(join(folder, 'server.yml'), `server:
  applicationConnectors: [{type: http, port: ${port}}]
  adminConnectors: [{type: http, port: ${adminPort}}]
db: {url: "pglite:memory"}
tags: [{name: PII, description: private}]
logging: {appenders: [{type: console, layout: {type: json}}]}
`);
    expect(await run('check', 'server.yml')).toMatchObject({ code: 0 });
    const server = spawn(process.execPath, [MAIN, 'server', 'server.yml'], { cwd: folder, env: environment });
    let out = '';
    server.stdout.on('data', (chunk) => (out += chunk));
    const ended = new Promise<number | null>((resolve) => server.on('close', resolve));
    const url = `http://localhost:${port}`;
    await expect.poll(() => fetch(`${url}/api/v1/namespaces`).then(({ status }) => status, () => 0), { timeout: 30_000, interval: 200 }).toBe(200);

    expect(await run('metadata', '--jobs', '2', '--runs-per-job', '3')).toMatchObject({ code: 0 });
    expect(await run('seed', '--url', url, '--metadata', 'metadata.json')).toMatchObject({ code: 0, out: expect.stringMatching(/Sent \d+ events/) });
    const client = new MarquezClient({ url });
    await client.emit(runEvent());
    expect((await client.listJobs().page()).totalCount).toBe(3);
    expect((await client.listTags().page()).items).toMatchObject([{ name: 'PII', description: 'private' }]);
    expect(await (await fetch(url)).text()).toContain('<div id="root">');
    expect((await fetch(`http://localhost:${adminPort}/healthcheck`)).status).toBe(200);

    server.kill('SIGTERM');
    expect(await ended).toBe(0);
    const lines = out.trim().split('\n').map((line) => JSON.parse(line) as { message: string });
    expect(lines.at(-1)).toMatchObject({ message: 'Stopped' });
  }, 60_000);
});
