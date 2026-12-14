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

export interface SovLine {
  id: string;
  item_no: string;
  section: string | null;
  description: string;
  /** Column C — scheduled value. */
  scheduled_value: number;
  change_order_id?: string | null;
}

/** What an estimator enters on one line of one application. */
export interface PayAppEntry {
  sov_line_id: string;
  /** Column E — work completed this period. */
  this_period: number;
  /** Column F — materials presently stored, NOT yet in place. Point in time. */
  stored_materials: number;
  /**
   * Retainage released back to the subcontractor on THIS application.
   * Incremental like column E, not a running balance: releases from earlier
   * applications are carried forward by the same rule that builds column D, so
   * a release entered once cannot be forgotten later and silently re-held.
   */
  retainage_released?: number;
}

export interface PayAppInput {
  application_no: number;
  retainage_pct: number;
  entries: PayAppEntry[];
}

/** One fully computed G703 row. */
export interface G703Row {
  sov_line_id: string;
  item_no: string;
  section: string | null;
  description: string;
  scheduled_value: number;   // C
  previous_completed: number; // D
  this_period: number;        // E
  stored_materials: number;   // F
  completed_and_stored: number; // G = D+E+F
  percent_complete: number;   // G / C
  balance_to_finish: number;  // H = C - G
  /** Retainage this line has earned at the current rate, before any release. */
  retainage_earned: number;
  /** Released on earlier applications — carried forward, not re-enterable. */
  retainage_released_prior: number;
  /** Released on this application: the only release figure an estimator types. */
  retainage_released_this_period: number;
  /** Released to date on this line, capped at what was actually held. */
  retainage_released: number;
  retainage: number;          // I = earned less released
}

export interface G702Summary {
  original_contract_sum: number;      // line 1
  net_change_orders: number;          // line 2
  contract_sum_to_date: number;       // line 3
  total_completed_and_stored: number; // line 4
  retainage_completed_work: number;   // line 5a
  retainage_stored_material: number;  // line 5b
  retainage_released: number;         // line 5c — released to date, subtracted
  total_retainage: number;            // line 5 = 5a + 5b - 5c
  total_earned_less_retainage: number;// line 6
  less_previous_certificates: number; // line 7
  current_payment_due: number;        // line 8
  balance_to_finish: number;          // line 9
}

export interface PayAppResult {
  rows: G703Row[];
  summary: G702Summary;
}

export function money(n: number): number {
  return Math.round((toNumber(n) + Number.EPSILON) * 100) / 100;
}

export function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = parseFloat(String(value ?? '').replace(/[$,\s%]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Approved change orders are the only thing that moves the contract sum. */
export function netChangeOrders(
  changeOrders: Array<{ amount: number; status: string }>
): number {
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
export function computePayApplication(
  lines: SovLine[],
  app: PayAppInput,
  priorApps: PayAppInput[],
  changeOrders: Array<{ amount: number; status: string }> = [],
  originalContractSum?: number
): PayAppResult {
  const pct = toNumber(app.retainage_pct) / 100;
  const earlier = priorApps
    .filter(p => p.application_no < app.application_no)
    .sort((a, b) => a.application_no - b.application_no);

  // Column D: work completed on prior applications. Stored materials are NOT
  // cumulative — F is what is sitting on site right now — so only E carries.
  // Retainage releases DO accumulate: once given back it stays given back.
  const previousByLine = new Map<string, number>();
  const releasedByLine = new Map<string, number>();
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

  const rows: G703Row[] = lines.map(line => {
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
export function releaseRemainingRetainage(
  rows: Array<{ sov_line_id: string; retainage: number }>,
  enteredThisPeriod: Record<string, number> = {}
): Record<string, number> {
  const out: Record<string, number> = {};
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
export function sovLinesFromEstimate(
  lineItems: Array<{ trade?: string; description?: string; total?: number }>,
  opts: { groupByTrade?: boolean } = {}
): Array<{ item_no: string; section: string | null; description: string; scheduled_value: number }> {
  const groupByTrade = opts.groupByTrade ?? true;

  if (!groupByTrade) {
    return lineItems.map((li, i) => ({
      item_no: String((i + 1) * 10),
      section: li.trade?.trim() || null,
      description: li.description?.trim() || li.trade?.trim() || 'Work',
      scheduled_value: money(li.total ?? 0),
    }));
  }

  const byTrade = new Map<string, number>();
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
export function sovBalance(
  lines: Array<{ scheduled_value: number }>,
  originalContractSum: number,
  changeOrders: Array<{ amount: number; status: string }> = []
): { scheduled_total: number; contract_sum_to_date: number; difference: number; balanced: boolean } {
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
