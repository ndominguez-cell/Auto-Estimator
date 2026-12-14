import assert from 'node:assert/strict';
import test from 'node:test';

import { buildImportedObservations, parseCostCsv } from '../lib/cost-import.mjs';

test('builds valid rows from clean input', () => {
  const result = buildImportedObservations({
    workspaceId: 'ws-a',
    createdBy: 'user-1',
    sourceRef: 'history-2025.csv',
    rows: [
      { kind: 'actual_cost', trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', quantity: 100, unit_cost: 10, observed_on: '2025-06-01' },
      { kind: 'supplier_quote', trade: 'paving', description: 'HMA Type D', unit: 'ton', quantity: 500, unit_cost: 95, observed_on: '2025-07-15' },
    ],
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.V, 0);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].observation_kind, 'actual_cost');
  assert.equal(result.rows[0].item_key, 'sidewalk-4-inch');
  assert.equal(result.rows[0].source_line_ref, 'row-1');
  assert.equal(result.rows[1].trade, 'Asphalt/Paving');
  assert.equal(result.rows[1].unit, 'TON');
});

test('blocks the whole batch when any row is invalid', () => {
  const result = buildImportedObservations({
    workspaceId: 'ws-a',
    sourceRef: 'history.csv',
    rows: [
      { kind: 'actual_cost', trade: 'Concrete', description: 'Curb', unit: 'LF', quantity: 100, unit_cost: 22, observed_on: '2025-06-01' },
      { kind: 'actual_cost', trade: 'Plumbing', description: '', unit: 'zz', quantity: -1, unit_cost: 5, observed_on: 'not-a-date' },
    ],
  });
  assert.equal(result.status, 'blocked');
  assert.ok(result.V >= 4);
  assert.equal(result.rows.length, 0);
});

test('parseCostCsv maps aliased headers and quoted fields', () => {
  const csv = [
    'Trade,Description,Unit,Quantity,Price,Date',
    'Concrete,"Sidewalk, 4""",SF,100,10.50,2025-06-01',
    'Paving,HMA Type D,ton,500,95,2025-07-15',
  ].join('\n');
  const { rows } = parseCostCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].description, 'Sidewalk, 4"');
  assert.equal(rows[0].unit_cost, '10.50');
  assert.equal(rows[1].trade, 'Paving');
});

test('parseCostCsv then build produces ready rows', () => {
  const csv = 'trade,description,unit,quantity,unit_cost,observed_on\nEarthwork,Mass excavation,CY,500,8.25,2025-05-01\n';
  const { rows } = parseCostCsv(csv);
  const built = buildImportedObservations({ workspaceId: 'ws-a', sourceRef: 'x.csv', rows });
  assert.equal(built.status, 'ready');
  assert.equal(built.rows[0].trade, 'Earthwork');
  assert.equal(built.rows[0].unit_cost, 8.25);
});
