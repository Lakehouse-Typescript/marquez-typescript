import type { Database } from '../db/driver.ts';
import { stringifyJson } from '../util/json.ts';
import { entityMetrics, type Metrics } from './metrics.ts';

const NO_CACHE = { 'Cache-Control': 'must-revalidate,no-cache,no-store' };
const PAGES = [
  ['/metrics', 'Metrics'],
  ['/ping', 'Ping'],
  ['/healthcheck', 'Healthcheck'],
];
const MENU = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Marquez admin</title></head>
  <body>
    <h1>Marquez admin</h1>
    <ul>
${PAGES.map(([path, title]) => `      <li><a href="${path}">${title}</a></li>`).join('\n')}
    </ul>
  </body>
</html>
`;

const respond = (type: string, body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'Content-Type': type, ...NO_CACHE } });

export async function metricsResponse(metrics: Metrics, database: Database): Promise<Response> {
  try {
    const entities = await entityMetrics(database);
    return respond('text/plain; version=0.0.4; charset=utf-8', metrics.toText() + entities);
  } catch {
    return respond('text/plain', 'Metrics unavailable\n', 503);
  }
}

async function checkDatabase(database: Database): Promise<object> {
  const start = performance.now();
  let problem: string | undefined;
  try {
    await database.query('SELECT 1');
  } catch (error) {
    problem = (error as Error).message;
  }
  return {
    healthy: problem === undefined,
    ...(problem === undefined ? {} : { message: problem }),
    duration: Math.round(performance.now() - start),
    timestamp: new Date().toISOString(),
  };
}

/** Answers the requests of operators: whether the server is up, whether its database is, and its metrics. */
export async function handleAdmin(request: Request, database: Database, metrics: Metrics): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return respond('text/plain', 'Method not allowed\n', 405);
  switch (new URL(request.url).pathname) {
    case '/':
      return respond('text/html;charset=utf-8', MENU);
    case '/ping':
      return respond('text/plain', 'pong\n');
    case '/metrics':
      return metricsResponse(metrics, database);
    case '/healthcheck': {
      const postgresql = await checkDatabase(database);
      return respond('application/json', stringifyJson({ postgresql }), 'message' in postgresql ? 500 : 200);
    }
    default:
      return respond('text/plain', 'Not found\n', 404);
  }
}
