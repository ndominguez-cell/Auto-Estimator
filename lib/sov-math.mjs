// Runtime twin of lib/sov-math.ts for the node test runner. Keep in sync —
// tests/sov-math.test.mjs pins the shared markers.
//
// Schedule of values and AIA G702/G703 pay-application arithmetic.
//
// The chain this implements:
//   locked estimate -> accepted proposal -> contract -> schedule of values.
// The SOV is the contract's billing breakdown and fixes the budget; after that
// the only way the contract sum moves is an approved change order, which is
// added to the SOV as its own line so the G703 always foots to the G702.
//
// Column letters below are the ones printed on AIA G703, so the code can be
// checked against a real form line by line.

/** What an estimator enters on one line of one application. */
/** One fully computed G703 row. */
export function money(n) {
  return Math.round((toNumber(n) + Number.EPSILON) * 100) / 100;
}

export function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = parseFloat(String(value ?? '').replace(/[$,\s%]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Approved change orders are the only thing that moves the contract sum. */
export function netChangeOrders(changeOrders) {
  return money(
    changeOrders
      .filter(co => co.status === 'Approved')
      .reduce((sum, co) => sum + toNumber(co.amount), 0)
  );
}

/**
 * Compute one application. `priorApps` must contain every application before
 * this one — column D is derived from them rather than stored, so a corrected
 * earlier application flows forward instead of leaving a stale total behind.
 */
export function computePayApplication(lines, app, priorApps, changeOrders = [], originalContractSum) {
  const pct = toNumber(app.retainage_pct) / 100;
  const earlier = priorApps
    .filter(p => p.application_no < app.application_no)
    .sort((a, b) => a.application_no - b.application_no);

  // Column D: work completed on prior applications. Stored materials are NOT
  // cumulative — F is what is sitting on site right now — so only E carries.
  // Retainage releases DO accumulate: once given back it stays given back.
  const previousByLine = new Map();
  const releasedByLine = new Map();
  for (const prior of earlier) {
    for (const entry of prior.entries) {
      previousByLine.set(
        entry.sov_line_id,
        toNumber(previousByLine.get(entry.sov_line_id)) + toNumber(entry.this_period)
      );
      releasedByLine.set(
        entry.sov_line_id,
        toNumber(releasedByLine.get(entry.sov_line_id)) + toNumber(entry.retainage_released)
      );
    }
  }

  const entryByLine = new Map(app.entries.map(e => [e.sov_line_id, e]));

  const rows = lines.map(line => {
    const scheduled = money(line.scheduled_value);
    const previous = money(previousByLine.get(line.id) ?? 0);
    const entry = entryByLine.get(line.id);
    const thisPeriod = money(entry?.this_period ?? 0);
    const stored = money(entry?.stored_materials ?? 0);

    const completedAndStored = money(previous + thisPeriod + stored);

    // A release can only give back retainage this line actually holds — capping
    // here is what keeps column I off the wrong side of zero and keeps the
    // continuation sheet footing to line 5 on the certificate.
    const retainageEarned = money(completedAndStored * pct);
    const releasedPrior = money(Math.max(0, toNumber(releasedByLine.get(line.id))));
    const releasedThisPeriod = money(Math.max(0, toNumber(entry?.retainage_released)));
    const released = Math.min(money(releasedPrior + releasedThisPeriod), retainageEarned);

    return {
      sov_line_id: line.id,
      item_no: line.item_no,
      section: line.section,
      description: line.description,
      scheduled_value: scheduled,
      previous_completed: previous,
      this_period: thisPeriod,
      stored_materials: stored,
      completed_and_stored: completedAndStored,
      percent_complete: scheduled > 0 ? completedAndStored / scheduled : 0,
      balance_to_finish: money(scheduled - completedAndStored),
      retainage_earned: retainageEarned,
      retainage_released_prior: releasedPrior,
      retainage_released_this_period: releasedThisPeriod,
      retainage_released: released,
      retainage: money(retainageEarned - released),
    };
  });

  const scheduledTotal = money(rows.reduce((s, r) => s + r.scheduled_value, 0));
  const completedWork = money(rows.reduce((s, r) => s + r.previous_completed + r.this_period, 0));
  const storedTotal = money(rows.reduce((s, r) => s + r.stored_materials, 0));
  const totalCompletedAndStored = money(completedWork + storedTotal);

  const retainageCompleted = money(completedWork * pct);
  const retainageStored = money(storedTotal * pct);
  // Line 5c. Summed from the capped per-row figures so line 5 always equals the
  // continuation sheet's column I total, which is the first thing a GC checks.
  const retainageReleased = money(rows.reduce((s, r) => s + r.retainage_released, 0));
  const totalRetainage = money(retainageCompleted + retainageStored - retainageReleased);
  const earnedLessRetainage = money(totalCompletedAndStored - totalRetainage);

  // Line 7 is the prior certificate's line 6 — recomputed from the same rules
  // so an edit to an earlier application cannot desynchronise this one.
  const previousCertificates = earlier.length
    ? computePayApplication(
        lines,
        earlier[earlier.length - 1],
        earlier.slice(0, -1),
        changeOrders,
        originalContractSum
      ).summary.total_earned_less_retainage
    : 0;

  // The SOV must foot to the contract: scheduled values include approved change
  // order lines, so use their sum unless an explicit original sum is supplied.
  const netCo = netChangeOrders(changeOrders);
  const original = originalContractSum !== undefined
    ? money(originalContractSum)
    : money(scheduledTotal - netCo);
  const contractSumToDate = money(original + netCo);

  return {
    rows,
    summary: {
      original_contract_sum: original,
      net_change_orders: netCo,
      contract_sum_to_date: contractSumToDate,
      total_completed_and_stored: totalCompletedAndStored,
      retainage_completed_work: retainageCompleted,
      retainage_stored_material: retainageStored,
      retainage_released: retainageReleased,
      total_retainage: totalRetainage,
      total_earned_less_retainage: earnedLessRetainage,
      less_previous_certificates: money(previousCertificates),
      current_payment_due: money(earnedLessRetainage - previousCertificates),
      balance_to_finish: money(contractSumToDate - earnedLessRetainage),
    },
  };
}

/**
 * Release everything still held, line by line — the final application, where
 * the balance to finish drops to zero. `rows` are computed rows whose
 * `retainage` already reflects any release typed this period, so the two are
 * added rather than replaced.
 */
export function releaseRemainingRetainage(rows, enteredThisPeriod = {}) {
  const out = {};
  for (const row of rows) {
    const already = toNumber(enteredThisPeriod[row.sov_line_id]);
    const remaining = toNumber(row.retainage);
    if (remaining > 0 || already > 0) out[row.sov_line_id] = money(already + remaining);
  }
  return out;
}

/**
 * Seed SOV lines from a locked estimate. Line items are rolled up by trade —
 * a GC bills against a handful of scheduled values, not every takeoff row —
 * while keeping the estimate's own order.
 */
export function sovLinesFromEstimate(lineItems, opts = {}) {
  const groupByTrade = opts.groupByTrade ?? true;

  if (!groupByTrade) {
    return lineItems.map((li, i) => ({
      item_no: String((i + 1) * 10),
      section: li.trade?.trim() || null,
      description: li.description?.trim() || li.trade?.trim() || 'Work',
      scheduled_value: money(li.total ?? 0),
    }));
  }

  const byTrade = new Map();
  for (const li of lineItems) {
    const trade = li.trade?.trim() || 'Other';
    byTrade.set(trade, toNumber(byTrade.get(trade)) + toNumber(li.total));
  }

  return Array.from(byTrade.entries()).map(([trade, total], i) => ({
    item_no: String((i + 1) * 10),
    section: trade,
    description: trade,
    scheduled_value: money(total),
  }));
}

/** Does the SOV still foot to the contract sum? Shown as a reconciliation check. */
export function sovBalance(lines, originalContractSum, changeOrders = []) {
  const scheduledTotal = money(lines.reduce((s, l) => s + toNumber(l.scheduled_value), 0));
  const contractSumToDate = money(toNumber(originalContractSum) + netChangeOrders(changeOrders));
  const difference = money(scheduledTotal - contractSumToDate);
  return {
    scheduled_total: scheduledTotal,
    contract_sum_to_date: contractSumToDate,
    difference,
    balanced: Math.abs(difference) < 0.01,
  };
}
