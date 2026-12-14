import assert from 'node:assert/strict';
import test from 'node:test';

import { attributeDrivers, fitCompetitiveModel, winProbability } from '../lib/mle.mjs';

/** Deterministic LCG so these tests never flake. */
function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}
function normal(r) {
  const u1 = r() || 1e-9;
  const u2 = r();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Overrun driven strongly by trade, mildly by size, and NOT AT ALL by gc.
 * The gc column is the control: a correct attribution must find it
 * insignificant, otherwise the module is manufacturing findings.
 */
function overrunFixture(n = 60, seed = 7) {
  const r = rng(seed);
  const trades = ['Concrete', 'Earthwork', 'Asphalt/Paving'];
  const gcs = ['Bartlett', 'Guido', 'SpawGlass'];
  const effect = { Concrete: 0.02, Earthwork: 0.18, 'Asphalt/Paving': 0.05 };
  const rows = [];
  for (let i = 0; i < n; i++) {
    const trade = trades[i % 3];
    const gc = gcs[Math.floor(r() * 3)];
    const size = 1000 + Math.floor(r() * 9000);
    rows.push({
      logOverrun: effect[trade] + 0.00001 * size + (r() - 0.5) * 0.05,
      trade,
      gc,
      size,
    });
  }
  return rows;
}

test('identifies the real driver and clears the innocent one', () => {
  const result = attributeDrivers(overrunFixture(), { response: 'logOverrun', drivers: ['trade', 'gc', 'size'] });
  assert.equal(result.status, 'ok');
  assert.equal(result.sampleSize, 60);

  assert.ok(result.omnibus.significant, 'the driver set as a whole must be significant');
  assert.ok(result.omnibus.r2 > 0.9);

  const byName = Object.fromEntries(result.drivers.map((d) => [d.driver, d]));
  assert.equal(byName.trade.significant, true, 'trade drives the overrun');
  assert.equal(byName.size.significant, true, 'size has a real if smaller effect');
  assert.equal(byName.gc.significant, false, 'gc must NOT be flagged — it has no effect');
  assert.ok(byName.gc.pValue > 0.05, `gc p-value ${byName.gc.pValue}`);

  // Trade should dominate the attribution.
  assert.ok(byName.trade.shapleyR2 > byName.size.shapleyR2);
  assert.ok(byName.size.shapleyR2 > byName.gc.shapleyR2);
});

test('Shapley shares sum exactly to the model R-squared', () => {
  // This is the property that makes the shares an attribution rather than a
  // set of unrelated sensitivities.
  const result = attributeDrivers(overrunFixture(), { response: 'logOverrun', drivers: ['trade', 'gc', 'size'] });
  const total = result.drivers.reduce((s, d) => s + d.shapleyR2, 0);
  assert.ok(Math.abs(total - result.omnibus.r2) < 1e-3, `shares ${total} vs R2 ${result.omnibus.r2}`);

  const pctTotal = result.drivers.reduce((s, d) => s + d.contributionPct, 0);
  assert.ok(Math.abs(pctTotal - 100) < 0.5, `contribution shares sum to ${pctTotal}%`);
});

test('model selection drops the driver that does not earn its parameters', () => {
  const result = attributeDrivers(overrunFixture(), { response: 'logOverrun', drivers: ['trade', 'gc', 'size'] });
  assert.ok(!result.selection.bic.selected.includes('gc'), 'BIC must not select gc');
  assert.ok(result.selection.bic.selected.includes('trade'));
  // Adding a useless driver must not improve BIC.
  assert.ok(result.models.full.bic > result.selection.bic.bic - 1e-9);
});

test('perfectly confounded drivers get no p-value rather than a fake one', () => {
  // gcAlias is an exact relabelling of trade — it carries no independent
  // information, so the achieved rank does not change when it is removed and
  // the honest answer is "no degrees of freedom", not a significant result.
  const rows = overrunFixture().map((row) => ({ ...row, gcAlias: `X-${row.trade}` }));
  const result = attributeDrivers(rows, { response: 'logOverrun', drivers: ['trade', 'gcAlias'] });
  const alias = result.drivers.find((d) => d.driver === 'gcAlias');
  assert.equal(alias.df, 0, 'an aliased driver adds no degrees of freedom');
  assert.equal(alias.pValue, null, 'and therefore has no p-value');
});

test('refuses to attribute on too little data', () => {
  const rows = overrunFixture(5);
  const result = attributeDrivers(rows, { response: 'logOverrun', drivers: ['trade', 'gc', 'size'] });
  assert.equal(result.status, 'insufficient_data');
  assert.equal(result.sampleSize, 5);
});

test('refuses when the response never varies', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ logOverrun: 0.1, trade: i % 2 ? 'Concrete' : 'Earthwork' }));
  assert.equal(attributeDrivers(rows, { response: 'logOverrun', drivers: ['trade'] }).status, 'no_variation');
});

test('AIC and BIC are reported and BIC penalises complexity harder', () => {
  const result = attributeDrivers(overrunFixture(), { response: 'logOverrun', drivers: ['trade', 'gc', 'size'] });
  assert.ok(Number.isFinite(result.models.full.aic));
  assert.ok(Number.isFinite(result.models.full.bic));
  // With n = 60, ln(n) > 2, so BIC exceeds AIC for the same parameter count.
  assert.ok(result.models.full.bic > result.models.full.aic);
});

/* ------------------------------------------------------------------ *
 * Censored competitive model
 * ------------------------------------------------------------------ */

function bidHistory(n, { mu = 0.06, sigma = 0.1, seed = 3 } = {}) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const ourBid = 1e6 * (0.9 + 0.2 * r());
    const competitor = ourBid * Math.exp(mu + sigma * normal(r));
    const won = competitor > ourBid;
    out.push({ ourBid, awardedAmount: won ? null : competitor, won });
  }
  return out;
}

test('censored MLE recovers the true competitive distribution', () => {
  const fit = fitCompetitiveModel(bidHistory(1200), { usePrior: false });
  assert.equal(fit.status, 'ok');
  assert.ok(Math.abs(fit.mu - 0.06) < 0.02, `mu ${fit.mu} (true 0.06)`);
  assert.ok(Math.abs(fit.sigma - 0.1) < 0.02, `sigma ${fit.sigma} (true 0.10)`);
  assert.equal(fit.strength, 'high');
});

test('wins are used as right-censored data, not discarded', () => {
  // Dropping wins biases the market to look cheaper than it is, because wins
  // are exactly the jobs where competitors were expensive. Fitting only the
  // observed losses must give a visibly lower mu than the censored fit.
  const history = bidHistory(400);
  const censored = fitCompetitiveModel(history, { usePrior: false });
  const lossesOnly = fitCompetitiveModel(
    history.filter((h) => !h.won),
    { usePrior: false }
  );
  assert.ok(censored.wins > 0, 'fixture must contain wins');
  assert.ok(
    censored.mu > lossesOnly.mu,
    `censored mu ${censored.mu} should exceed losses-only mu ${lossesOnly.mu}`
  );
});

test('the prior carries a thin history and yields to a thick one', () => {
  const thin = fitCompetitiveModel(bidHistory(4));
  const thick = fitCompetitiveModel(bidHistory(600));
  assert.ok(thin.priorWeight > thick.priorWeight);
  assert.ok(thick.priorWeight < 0.05, `thick history should barely use the prior (${thick.priorWeight})`);
  assert.equal(thin.strength, 'low');
});

test('no usable history is reported, not guessed', () => {
  assert.equal(fitCompetitiveModel([]).status, 'no_history');
  assert.equal(fitCompetitiveModel([{ ourBid: 0, won: true }]).status, 'no_history');
  // All wins and no award amounts: nothing pins down the spread without a prior.
  const allWins = [{ ourBid: 100, won: true }, { ourBid: 200, won: true }];
  assert.equal(fitCompetitiveModel(allWins, { usePrior: false }).status, 'insufficient_evidence');
});

test('win probability falls monotonically as the bid rises', () => {
  const model = fitCompetitiveModel(bidHistory(400), { usePrior: false });
  const reference = 1e6;
  let previous = 1.1;
  for (const ratio of [0.8, 0.9, 1.0, 1.1, 1.2, 1.4]) {
    const p = winProbability(model, reference * ratio, reference);
    assert.ok(p >= 0 && p <= 1, `probability out of range at ${ratio}`);
    assert.ok(p < previous, `win probability must fall as price rises (${ratio})`);
    previous = p;
  }
  // Bidding far below any competitor wins nearly always; far above, nearly never.
  assert.ok(winProbability(model, reference * 0.5, reference) > 0.99);
  assert.ok(winProbability(model, reference * 2.5, reference) < 0.01);
});

test('win probability rejects nonsense inputs', () => {
  const model = fitCompetitiveModel(bidHistory(50));
  assert.equal(winProbability(model, -5, 1e6), null);
  assert.equal(winProbability(model, 1e6, 0), null);
  assert.equal(winProbability({ status: 'no_history' }, 1e6, 1e6), null);
});
