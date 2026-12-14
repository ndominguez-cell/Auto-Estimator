import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  computePayApplication,
  netChangeOrders,
  releaseRemainingRetainage,
  sovBalance,
  sovLinesFromEstimate,
  money,
} from '../lib/sov-math.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');

// A $500,000 contract billed over three periods, 10% retainage — the shape of
// a real NGU job. Every expected figure below is worked by hand from AIA
// G702/G703 so the suite fails if the arithmetic drifts.
const LINES = [
  { id: 'l1', item_no: '10', section: 'Sitework',  description: 'Mobilization',   scheduled_value: 25000 },
  { id: 'l2', item_no: '20', section: 'Earthwork', description: 'Grading',        scheduled_value: 175000 },
  { id: 'l3', item_no: '30', section: 'Concrete',  description: 'Flatwork',       scheduled_value: 200000 },
  { id: 'l4', item_no: '40', section: 'Paving',    description: 'Asphalt paving', scheduled_value: 100000 },
];

const APP1 = {
  application_no: 1,
  retainage_pct: 10,
  entries: [
    { sov_line_id: 'l1', this_period: 25000, stored_materials: 0 },
    { sov_line_id: 'l2', this_period: 70000, stored_materials: 0 },
  ],
};

const APP2 = {
  application_no: 2,
  retainage_pct: 10,
  entries: [
    { sov_line_id: 'l2', this_period: 105000, stored_materials: 0 },
    { sov_line_id: 'l3', this_period: 60000,  stored_materials: 40000 },
  ],
};

test('application 1 computes the G702 summary a GC would check', () => {
  const { rows, summary } = computePayApplication(LINES, APP1, [], [], 500000);

  // G703: nothing billed before, so D is zero and G equals E.
  assert.equal(rows[0].previous_completed, 0);
  assert.equal(rows[0].completed_and_stored, 25000);
  assert.equal(rows[0].percent_complete, 1);
  assert.equal(rows[0].balance_to_finish, 0);
  assert.equal(rows[1].completed_and_stored, 70000);
  assert.equal(rows[1].balance_to_finish, 105000);
  assert.equal(rows[3].completed_and_stored, 0, 'unbilled lines stay at zero');

  // G702, worked by hand: 95,000 completed, 10% retainage = 9,500.
  assert.equal(summary.original_contract_sum, 500000);
  assert.equal(summary.net_change_orders, 0);
  assert.equal(summary.contract_sum_to_date, 500000);
  assert.equal(summary.total_completed_and_stored, 95000);
  assert.equal(summary.total_retainage, 9500);
  assert.equal(summary.total_earned_less_retainage, 85500);
  assert.equal(summary.less_previous_certificates, 0);
  assert.equal(summary.current_payment_due, 85500);
  assert.equal(summary.balance_to_finish, 414500);
});

test('column D carries prior work forward and line 7 nets out the last certificate', () => {
  const { rows, summary } = computePayApplication(LINES, APP2, [APP1], [], 500000);

  const grading = rows.find(r => r.sov_line_id === 'l2');
  assert.equal(grading.previous_completed, 70000, 'D is the sum of prior E, not prior G');
  assert.equal(grading.this_period, 105000);
  assert.equal(grading.completed_and_stored, 175000);
  assert.equal(grading.percent_complete, 1);

  // Mobilization was billed in app 1 and not touched here: D carries, E is 0.
  const mobilization = rows.find(r => r.sov_line_id === 'l1');
  assert.equal(mobilization.previous_completed, 25000);
  assert.equal(mobilization.this_period, 0);
  assert.equal(mobilization.completed_and_stored, 25000);

  // 260,000 work in place + 40,000 stored = 300,000.
  assert.equal(summary.total_completed_and_stored, 300000);
  assert.equal(summary.retainage_completed_work, 26000);
  assert.equal(summary.retainage_stored_material, 4000);
  assert.equal(summary.total_retainage, 30000);
  assert.equal(summary.total_earned_less_retainage, 270000);
  // Line 7 is app 1's line 6.
  assert.equal(summary.less_previous_certificates, 85500);
  assert.equal(summary.current_payment_due, 184500);
  assert.equal(summary.balance_to_finish, 230000);
});

test('stored materials are a point-in-time balance, not cumulative', () => {
  // App 3 installs the stored material: it moves out of F and into E.
  const app3 = {
    application_no: 3,
    retainage_pct: 10,
    entries: [
      { sov_line_id: 'l3', this_period: 140000, stored_materials: 0 },
      { sov_line_id: 'l4', this_period: 100000, stored_materials: 0 },
    ],
  };
  const { rows, summary } = computePayApplication(LINES, app3, [APP1, APP2], [], 500000);

  const concrete = rows.find(r => r.sov_line_id === 'l3');
  assert.equal(concrete.previous_completed, 60000, 'only E from app 2 carries, not its stored 40,000');
  assert.equal(concrete.stored_materials, 0, 'the stored balance is gone once installed');
  assert.equal(concrete.completed_and_stored, 200000);
  assert.equal(concrete.balance_to_finish, 0);

  // Job complete: the full contract billed, retainage still held.
  assert.equal(summary.total_completed_and_stored, 500000);
  assert.equal(summary.total_retainage, 50000);
  assert.equal(summary.total_earned_less_retainage, 450000);
  assert.equal(summary.balance_to_finish, 50000, 'balance to finish equals the retainage held');
});

test('a partial retainage release pays out only what that line actually holds', () => {
  // Mobilization is complete, so the GC lets its 2,500 of retainage go early.
  const app2WithRelease = {
    ...APP2,
    entries: [
      ...APP2.entries,
      { sov_line_id: 'l1', this_period: 0, stored_materials: 0, retainage_released: 2500 },
    ],
  };
  const { rows, summary } = computePayApplication(LINES, app2WithRelease, [APP1], [], 500000);

  const mobilization = rows.find(r => r.sov_line_id === 'l1');
  assert.equal(mobilization.retainage_earned, 2500);
  assert.equal(mobilization.retainage_released, 2500);
  assert.equal(mobilization.retainage, 0, 'column I is what is still held, not what was earned');

  // 5a + 5b unchanged; the release comes off the total as line 5c.
  assert.equal(summary.retainage_completed_work, 26000);
  assert.equal(summary.retainage_stored_material, 4000);
  assert.equal(summary.retainage_released, 2500);
  assert.equal(summary.total_retainage, 27500);
  assert.equal(summary.total_earned_less_retainage, 272500);
  // The release is exactly the extra cash this application pays out.
  assert.equal(summary.current_payment_due, 187000);
  assert.equal(summary.balance_to_finish, 227500);

  // The continuation sheet must still foot to the certificate.
  assert.equal(money(rows.reduce((s, r) => s + r.retainage, 0)), summary.total_retainage);
});

test('a release cannot give back more retainage than was held', () => {
  const overReleased = {
    ...APP2,
    entries: [
      ...APP2.entries,
      { sov_line_id: 'l1', this_period: 0, stored_materials: 0, retainage_released: 10000 },
    ],
  };
  const { rows, summary } = computePayApplication(LINES, overReleased, [APP1], [], 500000);

  const mobilization = rows.find(r => r.sov_line_id === 'l1');
  assert.equal(mobilization.retainage_released, 2500, 'capped at the 2,500 this line earned');
  assert.equal(mobilization.retainage, 0, 'column I never goes negative');
  assert.equal(summary.total_retainage, 27500);
  assert.ok(summary.total_retainage >= 0);
});

test('a release stays released on every later application', () => {
  const app2WithRelease = {
    ...APP2,
    entries: [
      ...APP2.entries,
      { sov_line_id: 'l1', this_period: 0, stored_materials: 0, retainage_released: 2500 },
    ],
  };
  // App 3 finishes the job and enters no release of its own.
  const app3 = {
    application_no: 3,
    retainage_pct: 10,
    entries: [
      { sov_line_id: 'l3', this_period: 140000, stored_materials: 0 },
      { sov_line_id: 'l4', this_period: 100000, stored_materials: 0 },
    ],
  };
  const { rows, summary } = computePayApplication(LINES, app3, [APP1, app2WithRelease], [], 500000);

  const mobilization = rows.find(r => r.sov_line_id === 'l1');
  assert.equal(mobilization.retainage_released_prior, 2500);
  assert.equal(mobilization.retainage_released_this_period, 0);
  assert.equal(mobilization.retainage, 0, 'forgetting to re-enter it must not re-hold the money');

  // Without the carry-forward this would be back at 50,000 held.
  assert.equal(summary.retainage_released, 2500);
  assert.equal(summary.total_retainage, 47500);
  assert.equal(summary.total_earned_less_retainage, 452500);
  assert.equal(summary.less_previous_certificates, 272500);
  assert.equal(summary.current_payment_due, 180000);
});

test('the final application releases the balance and closes the contract out', () => {
  const app3 = {
    application_no: 3,
    retainage_pct: 10,
    entries: [
      { sov_line_id: 'l3', this_period: 140000, stored_materials: 0 },
      { sov_line_id: 'l4', this_period: 100000, stored_materials: 0 },
    ],
  };
  const priors = [APP1, APP2, app3];

  // Application 4 bills no new work — it only gives the retainage back.
  const empty = { application_no: 4, retainage_pct: 10, entries: [] };
  const held = computePayApplication(LINES, empty, priors, [], 500000);
  assert.equal(held.summary.total_retainage, 50000);

  const releases = releaseRemainingRetainage(held.rows);
  assert.deepEqual(releases, { l1: 2500, l2: 17500, l3: 20000, l4: 10000 });

  const final = {
    application_no: 4,
    retainage_pct: 10,
    entries: Object.entries(releases).map(([sov_line_id, retainage_released]) => ({
      sov_line_id, this_period: 0, stored_materials: 0, retainage_released,
    })),
  };
  const { rows, summary } = computePayApplication(LINES, final, priors, [], 500000);

  assert.equal(summary.total_completed_and_stored, 500000);
  assert.equal(summary.retainage_released, 50000);
  assert.equal(summary.total_retainage, 0);
  assert.equal(summary.total_earned_less_retainage, 500000);
  assert.equal(summary.less_previous_certificates, 450000);
  assert.equal(summary.current_payment_due, 50000, 'the retainage is the final check');
  assert.equal(summary.balance_to_finish, 0, 'nothing left to finish and nothing left held');
  assert.equal(money(rows.reduce((s, r) => s + r.retainage, 0)), 0);
});

test('an approved change order moves the contract sum; a pending one does not', () => {
  const changeOrders = [
    { amount: 25000, status: 'Approved' },
    { amount: 90000, status: 'Pending' },
    { amount: -5000, status: 'Approved' },
  ];
  assert.equal(netChangeOrders(changeOrders), 20000);

  const withCo = [...LINES, {
    id: 'co1', item_no: 'CO-1', section: 'Change Orders',
    description: 'CO-1 Added storm inlet', scheduled_value: 20000, change_order_id: 'co1',
  }];
  const { summary } = computePayApplication(withCo, APP1, [], changeOrders, 500000);

  assert.equal(summary.net_change_orders, 20000);
  assert.equal(summary.contract_sum_to_date, 520000);
  assert.equal(summary.balance_to_finish, money(520000 - 85500));
});

test('the schedule of values must foot to the contract sum', () => {
  const balanced = sovBalance(LINES, 500000, []);
  assert.equal(balanced.scheduled_total, 500000);
  assert.equal(balanced.contract_sum_to_date, 500000);
  assert.ok(balanced.balanced);

  // Approving a change order without adding its SOV line breaks the G703/G702 tie.
  const unbalanced = sovBalance(LINES, 500000, [{ amount: 20000, status: 'Approved' }]);
  assert.equal(unbalanced.difference, -20000);
  assert.equal(unbalanced.balanced, false);

  const fixed = sovBalance(
    [...LINES, { scheduled_value: 20000 }],
    500000,
    [{ amount: 20000, status: 'Approved' }],
  );
  assert.ok(fixed.balanced, 'adding the CO as an SOV line restores the tie');
});

test('an SOV seeds from the locked estimate, rolled up by trade', () => {
  const lineItems = [
    { trade: 'Concrete',  description: 'Flatwork',   total: 120000 },
    { trade: 'Concrete',  description: 'Curb',       total: 80000 },
    { trade: 'Earthwork', description: 'Cut/fill',   total: 175000 },
    { trade: 'Earthwork', description: 'Haul-off',   total: 0 },
  ];

  const rolled = sovLinesFromEstimate(lineItems);
  assert.equal(rolled.length, 2, 'one scheduled value per trade');
  assert.deepEqual(rolled.map(l => l.description), ['Concrete', 'Earthwork']);
  assert.equal(rolled[0].scheduled_value, 200000);
  assert.equal(rolled[1].scheduled_value, 175000);
  assert.deepEqual(rolled.map(l => l.item_no), ['10', '20']);

  // A large job can keep every estimate row instead.
  const detailed = sovLinesFromEstimate(lineItems, { groupByTrade: false });
  assert.equal(detailed.length, 4);
  assert.equal(detailed[0].section, 'Concrete');
});

test('editing an earlier application flows forward instead of stranding a stale total', () => {
  const correctedApp1 = {
    ...APP1,
    entries: [
      { sov_line_id: 'l1', this_period: 25000, stored_materials: 0 },
      { sov_line_id: 'l2', this_period: 50000, stored_materials: 0 }, // was 70,000
    ],
  };
  const { rows, summary } = computePayApplication(LINES, APP2, [correctedApp1], [], 500000);

  assert.equal(rows.find(r => r.sov_line_id === 'l2').previous_completed, 50000);
  // Line 7 recomputes from the corrected app 1: 75,000 - 7,500 = 67,500.
  assert.equal(summary.less_previous_certificates, 67500);
});

test('malformed numbers cannot poison a certificate', () => {
  const messy = {
    application_no: 1,
    retainage_pct: 10,
    entries: [
      { sov_line_id: 'l1', this_period: '25,000', stored_materials: null },
      { sov_line_id: 'l2', this_period: undefined, stored_materials: 'bogus' },
      { sov_line_id: 'nonexistent', this_period: 999999, stored_materials: 0 },
    ],
  };
  const { summary } = computePayApplication(LINES, messy, [], [], 500000);

  assert.equal(summary.total_completed_and_stored, 25000, 'entries for unknown lines are ignored');
  assert.ok(Number.isFinite(summary.current_payment_due));
});

test('the TS and mjs copies of the math stay in step', async () => {
  const ts = await source('lib/sov-math.ts');
  const mjs = await source('lib/sov-math.mjs');

  for (const marker of [
    'previousByLine',
    'releasedByLine',
    'retainage_completed_work',
    'retainage_released_prior',
    'less_previous_certificates',
    'balance_to_finish',
    'Math.round((toNumber(n) + Number.EPSILON) * 100) / 100',
  ]) {
    assert.ok(ts.includes(marker), `sov-math.ts must contain ${marker}`);
    assert.ok(mjs.includes(marker), `sov-math.mjs must contain ${marker}`);
  }
});
