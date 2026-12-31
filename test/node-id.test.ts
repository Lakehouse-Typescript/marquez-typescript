import { expect, it } from 'vitest';

import { formatNodeId, parseNodeId } from '../src/node-id.ts';

it('keeps existing readings ahead of digit-leading names', () => {
  expect(parseNodeId('job:region:3:task')).toEqual([
    { type: 'job', namespace: 'region:3', name: 'task' },
    { type: 'job', namespace: 'region', name: '3:task' },
  ]);
});

it('keeps a URI port in the namespace when the dataset or field starts with a digit', () => {
  for (const [name, field] of [['sales', '1'], ['2026_sales', 'id'], ['2026_sales', '1']] as const) {
    const node = { type: 'datasetField', namespace: 'postgres://host:5432/db', name, field } as const;
    expect(parseNodeId(formatNodeId(node))[0]).toEqual(node);
  }
});

it('limits all readings of an ambiguous field ID together', () => {
  const readings = parseNodeId('datasetField:db' + ':x:1'.repeat(12));
  expect(readings).toHaveLength(200);
  expect(new Set(readings.map(id => JSON.stringify(id))).size).toBe(200);
});
