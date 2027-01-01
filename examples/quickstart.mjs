import { Marquez, MarquezClient } from 'marquez-typescript';
import { PgliteDatabase } from 'marquez-typescript/pglite';

const app = await Marquez.create({ database: await PgliteDatabase.open() });
try {
  const client = new MarquezClient({ fetch: app.fetch });
  await client.createNamespace('shop', { ownerName: 'Ada' });
  console.log((await client.getNamespace('shop')).ownerName);
  const { items } = await client.listNamespaces({ limit: 10 }).page();
  console.log(items.map(({ name }) => name));
} finally {
  await app.close();
}
