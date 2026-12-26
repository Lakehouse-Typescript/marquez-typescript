import { expect, it } from 'vitest';

import { PgliteDatabase } from '../src/db/pglite.ts';
import { Marquez, MarquezClient, pendingMigrations } from '../src/index.ts';

it('reuses the migrated schema without carrying over data between servers', async () => {
  const template = await PgliteDatabase.createTemplate();
  for (const ownerName of ['Alice', 'Bob']) {
    const database = await PgliteDatabase.open('memory://', { loadDataDir: template });
    try {
      expect(await pendingMigrations(database)).toEqual([]);
      const app = await Marquez.create({ database, migrate: false });
      const client = new MarquezClient({ fetch: app.fetch });
      expect((await database.query("SELECT name FROM namespaces WHERE name = 'example'")).rows).toEqual([]);
      await client.createNamespace('example', { ownerName });
      expect((await client.getNamespace('example')).ownerName).toBe(ownerName);
    } finally {
      await database.close();
    }
  }
}, 30000);
