import { optimizeBid } from './bid-optimizer.mjs';
import { buildProjectCashFlows, valuateProject } from './dcf.mjs';
import { round } from './numerics.mjs';
import { runReserveModel } from './reserve.mjs';
import { SAN_ANTONIO_WEATHER_DAYS } from './regional-risk.mjs';
import { buildScurve } from './scurve.mjs';

/**
 * Prescription engine (pure, dependency-free).
 *
 * WHY THIS EXISTS
 * ---------------
 * Everything else in the quantitative layer DIAGNOSES. It reports that the
 * reserve should be 27%, that asphalt owns 39% of the variance, that carry
 * costs 22% of the margin. All true, all useless on its own — none of it tells
 * an estimator what to DO on a Tuesday afternoon with a bid due Thursday.
 *
 * This module turns each model into a lever, pulls it, and reports what
 * pulling it is worth in dollars.
 *
 * HOW THE NUMBERS ARE PRODUCED
 * ----------------------------
 * Every figure is a DIFFERENCE BETWEEN TWO MODEL RUNS, not an estimate of an
 * effect. To value "negotiate retainage from 10% to 5%", the cash-flow model
 * is rebuilt at 5% and the NPVs are subtracted. Nothing is asserted; the same
 * engine that produced the baseline produces the counterfactual.
 *
 * COMMON RANDOM NUMBERS
 * ---------------------
 * Every counterfactual reuses the baseline's seed. Two independent Monte Carlo
 * runs of 20k draws each carry roughly 0.3% error, so their difference could
 * be swamped by noise when the real effect is 1%. Driving both runs with the
 * SAME random stream makes the comparison paired: the sampling error is common
 * to both and cancels in the subtraction. This is why a lever worth a fraction
 * of a percent can still be measured reliably at a modest draw count.
 *
 * THREE KINDS OF VALUE, NEVER ADDED TOGETHER
 * ------------------------------------------
 * The single most dishonest thing this module could do is sum every lever into
 * one triumphant number. They are not the same currency:
 *
 *   profit   — real expected economic gain. Bidding at the optimum genuinely
 *              increases expected profit.
 *   cash     — the same profit, arriving sooner. Better terms do not raise the
 *              contract value; they raise what it is worth today.
 *   reserve  — contingency you no longer need to carry. This is NOT profit. It
 *              is capital freed and margin you could choose to shave to win
 *              more work. Presenting it as earnings would be a lie.
 *
 * Each prescription is tagged, totals are reported per kind, and the UI is
 * expected to keep them apart.
 */

/** Levers whose value is a genuine increase in expected profit. */
const KIND_PROFIT = 'profit';
/** Levers that accelerate the same money. */
const KIND_CASH = 'cash';
/** Levers that shrink required contingency rather than earning anything. */
const KIND_RESERVE = 'reserve';

const WHATIF_DRAWS = 12000;

function pctChange(from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === 0) return null;
  return round(((to - from) / Math.abs(from)) * 100, 2);
}

/**
 * Re-run the reserve model with an override applied, reusing the baseline seed
 * so the comparison is paired.
 */
function reserveWith(baseInput, overrides) {
  return runReserveModel({
    ...baseInput,
    ...overrides,
    draws: WHATIF_DRAWS,
    seed: baseInput.seed ?? baseInput.estimateId ?? 'ngu-reserve',
  });
}

/** Present value of a job at a given price, cost and set of terms. */
function valueAt({ scurvePoints, startDate, price, cost, finance }) {
  if (!startDate || !scurvePoints?.length) return null;
  const flows = buildProjectCashFlows({
    scurvePoints,
    total: price,
    costTotal: cost,
    start: startDate,
    retainagePct: finance.retainagePct,
    paymentLagDays: finance.paymentLagDays,
    retentionReleaseDays: finance.retentionReleaseDays,
  });
  if (flows.status !== 'ok') return null;
  const valuation = valuateProject(flows, { discountRate: finance.discountRate });
  return valuation.status === 'ok' ? valuation : null;
}

/**
 * Best month to start, judged by the weather-day burden of the months the work
 * would actually run through. Returns null when shifting cannot help.
 */
function bestStartShift(startDate, months, maxShiftMonths = 4) {
  const start = new Date(startDate);
  if (Number.isNaN(start.getTime())) return null;

  const burdenForOffset = (offset) => {
    let total = 0;
    for (let m = 0; m < months; m++) {
      total += SAN_ANTONIO_WEATHER_DAYS[(start.getUTCMonth() + offset + m) % 12];
    }
    return total;
  };

  const baseline = burdenForOffset(0);
  let best = { offset: 0, burden: baseline };
  for (let offset = 1; offset <= maxShiftMonths; offset++) {
    const burden = burdenForOffset(offset);
    if (burden < best.burden) best = { offset, burden };
  }
  if (best.offset === 0) return null;

  const shifted = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + best.offset, start.getUTCDate()));
  return {
    offsetMonths: best.offset,
    startDate: shifted.toISOString().slice(0, 10),
    baselineWeatherDays: round(baseline, 2),
    shiftedWeatherDays: round(best.burden, 2),
  };
}

/**
 * Build the ranked list of actions worth taking on this bid.
 *
 * @param {{
 *   reserveInput: object,          // the exact input runReserveModel got for the baseline
 *   baselineReserve: object,       // its output
 *   optimizer: object,             // optimizeBid output (may be a non-ok status)
 *   scurvePoints: Array<object>,
 *   startDate: string|null,
 *   scheduleMonths: number,
 *   scheduleShape: string,
 *   currentPrice: number,
 *   finance: {discountRate:number, retainagePct:number, paymentLagDays:number, retentionReleaseDays:number},
 *   geotechCost?: number,
 * }} input
 */
export function buildPrescriptions(input) {
  const {
    reserveInput,
    baselineReserve,
    optimizer,
    scurvePoints = [],
    startDate,
    scheduleMonths = 6,
    scheduleShape = 'front',
    currentPrice,
    finance,
  } = input ?? {};

  if (!baselineReserve || baselineReserve.status !== 'ok') {
    return { status: 'no_baseline', reason: baselineReserve?.status ?? 'reserve_model_unavailable', prescriptions: [] };
  }

  const expectedCost = baselineReserve.distribution.mean;
  const baseP80Reserve = baselineReserve.reserves?.p80?.reserve ?? 0;
  const price = Number(currentPrice) > 0 ? Number(currentPrice) : baselineReserve.baseTotal * 1.12;

  const baselineValue = valueAt({ scurvePoints, startDate, price, cost: expectedCost, finance });
  const prescriptions = [];

  // Levers that were evaluated and came out not worth pulling. Showing these
  // is as useful as showing the winners: it tells the estimator the obvious
  // idea has already been checked, and why the arithmetic says no.
  const considered = [];

  /* ---------------------------------------------------------------- *
   * 1. Price the bid where expected profit actually peaks
   * ---------------------------------------------------------------- */
  if (optimizer?.status === 'ok' && optimizer.optimum && optimizer.atReference) {
    const key = optimizer.npv?.applicable ? 'expectedNpvProfit' : 'expectedProfit';
    const gain = (optimizer.optimum[key] ?? 0) - (optimizer.atReference[key] ?? 0);
    if (gain > 0) {
      const direction = optimizer.optimum.price > optimizer.atReference.price ? 'up' : 'down';
      prescriptions.push({
        id: 'bid_at_optimum',
        category: 'pricing',
        kind: KIND_PROFIT,
        title: `Move the bid ${direction} to ${Math.round(optimizer.optimum.price).toLocaleString()}`,
        action:
          `Bid ${Math.round(optimizer.optimum.price).toLocaleString()} instead of ` +
          `${Math.round(optimizer.atReference.price).toLocaleString()}. Win rate goes from ` +
          `${Math.round(optimizer.atReference.winProbability * 100)}% to ` +
          `${Math.round(optimizer.optimum.winProbability * 100)}%, but expected profit rises because ` +
          `the jobs you do win are worth more than the extra ones you lose.`,
        impact: round(gain, 2),
        effort: 'low',
        confidence: optimizer.competitive.strength,
        basis:
          `Expected profit P(win|p) x (p - E[cost]) evaluated across ${optimizer.curve.length} prices, using a ` +
          `censored-MLE win curve fitted to ${optimizer.competitive.sampleSize} decided bids ` +
          `(${optimizer.competitive.exactObservations} with a known award).`,
        evidence: {
          fromPrice: optimizer.atReference.price,
          toPrice: optimizer.optimum.price,
          fromWinProbability: optimizer.atReference.winProbability,
          toWinProbability: optimizer.optimum.winProbability,
          fromLossProbability: optimizer.atReference.probabilityOfLoss,
          toLossProbability: optimizer.optimum.probabilityOfLoss,
        },
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * 2. Negotiate retainage
   * ---------------------------------------------------------------- */
  if (baselineValue && finance.retainagePct > 0.05) {
    const better = valueAt({
      scurvePoints,
      startDate,
      price,
      cost: expectedCost,
      finance: { ...finance, retainagePct: 0.05 },
    });
    if (better && better.npv > baselineValue.npv) {
      prescriptions.push({
        id: 'reduce_retainage',
        category: 'terms',
        kind: KIND_CASH,
        title: `Negotiate retainage from ${Math.round(finance.retainagePct * 100)}% to 5%`,
        action:
          `Ask for reduced retainage in the subcontract, or for retainage to be released at substantial ` +
          `completion of your scope rather than the whole project. Texas allows this to be negotiated and ` +
          `most GCs will move on it if you ask before signing.`,
        impact: round(better.npv - baselineValue.npv, 2),
        effort: 'low',
        confidence: 'high',
        basis:
          `Same cash-flow schedule rebuilt at 5% retainage and discounted at ` +
          `${Math.round(finance.discountRate * 100)}%. Contract value is unchanged — this is the same money, sooner.`,
        evidence: {
          retainageHeldNow: baselineValue.retainageHeld,
          retainageHeldAfter: better.retainageHeld,
          carryCostNow: baselineValue.carryCost,
          carryCostAfter: better.carryCost,
          peakExposureNow: baselineValue.peakCashExposure,
          peakExposureAfter: better.peakCashExposure,
        },
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * 3. Negotiate payment timing
   * ---------------------------------------------------------------- */
  if (baselineValue && finance.paymentLagDays > 30) {
    const better = valueAt({
      scurvePoints,
      startDate,
      price,
      cost: expectedCost,
      finance: { ...finance, paymentLagDays: 30 },
    });
    if (better && better.npv > baselineValue.npv) {
      prescriptions.push({
        id: 'faster_payment',
        category: 'terms',
        kind: KIND_CASH,
        title: `Get paid in 30 days instead of ${finance.paymentLagDays}`,
        action:
          `Push for net-30 on pay applications, and get your pay app in on the GC's cutoff date every month — ` +
          `missing a cutoff by a day usually costs a full month.`,
        impact: round(better.npv - baselineValue.npv, 2),
        effort: 'medium',
        confidence: 'high',
        basis: `Cash-flow schedule rebuilt with a 30-day payment lag, same discount rate.`,
        evidence: {
          carryCostNow: baselineValue.carryCost,
          carryCostAfter: better.carryCost,
          peakExposureNow: baselineValue.peakCashExposure,
          peakExposureAfter: better.peakCashExposure,
        },
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * 4. Shift the schedule off the rainfall peak
   * ---------------------------------------------------------------- */
  if (startDate && scurvePoints.length) {
    const shift = bestStartShift(startDate, scheduleMonths);
    if (shift && shift.shiftedWeatherDays < shift.baselineWeatherDays - 0.5) {
      const shiftedCurve = buildScurve({
        total: baselineReserve.baseTotal,
        start: shift.startDate,
        durationMonths: scheduleMonths,
        shape: scheduleShape,
      });
      const shifted = reserveWith(reserveInput, {
        startDate: shift.startDate,
        scurvePoints: shiftedCurve.points,
      });
      const baselineSameDraws = reserveWith(reserveInput, {});
      if (shifted.status === 'ok' && baselineSameDraws.status === 'ok') {
        const costGain = baselineSameDraws.distribution.mean - shifted.distribution.mean;
        if (costGain <= 0) {
          // Delaying buys fewer weather days but sits further out on the
          // escalation clock. On a material-heavy job the drift usually wins,
          // and the estimator should see that this was checked.
          const weatherSaved =
            baselineSameDraws.weather.expectedCost - shifted.weather.expectedCost;
          const escalationAdded =
            (shifted.drivers.find((d) => d.kind === 'escalation')?.expected ?? 0) -
            (baselineSameDraws.drivers.find((d) => d.kind === 'escalation')?.expected ?? 0);
          considered.push({
            id: 'shift_schedule',
            title: `Start ${shift.offsetMonths} month${shift.offsetMonths > 1 ? 's' : ''} later to miss the wet season`,
            rejected: true,
            reason:
              `Shifting to ${shift.startDate} saves about ${Math.round(Math.max(0, weatherSaved)).toLocaleString()} ` +
              `in weather days but adds roughly ${Math.round(Math.max(0, escalationAdded)).toLocaleString()} of ` +
              `material escalation by pushing spend further out. Net cost of delaying: ` +
              `${Math.round(-costGain).toLocaleString()}.`,
            evidence: {
              proposedStart: shift.startDate,
              weatherDaysNow: shift.baselineWeatherDays,
              weatherDaysAfter: shift.shiftedWeatherDays,
              weatherCostSaved: round(weatherSaved, 2),
              escalationCostAdded: round(escalationAdded, 2),
              netCostOfDelay: round(-costGain, 2),
            },
          });
        }
        if (costGain > 0) {
          prescriptions.push({
            id: 'shift_schedule',
            category: 'schedule',
            kind: KIND_PROFIT,
            title: `Start ${shift.offsetMonths} month${shift.offsetMonths > 1 ? 's' : ''} later to miss the wet season`,
            action:
              `Propose a start of ${shift.startDate}. Running this schedule through the current window exposes it ` +
              `to about ${shift.baselineWeatherDays} weather days; shifting drops that to roughly ` +
              `${shift.shiftedWeatherDays}. Only worth raising if the GC's schedule has any give.`,
            impact: round(costGain, 2),
            effort: 'high',
            confidence: 'low',
            basis:
              `Reserve model re-run with the shifted start under the same random draws. Weather days come from ` +
              `the regional seasonal prior, which is an assumption rather than a measurement — treat this as ` +
              `an order of magnitude, not a quote.`,
            evidence: {
              currentStart: startDate,
              proposedStart: shift.startDate,
              weatherDaysNow: shift.baselineWeatherDays,
              weatherDaysAfter: shift.shiftedWeatherDays,
              expectedCostNow: baselineSameDraws.distribution.mean,
              expectedCostAfter: shifted.distribution.mean,
            },
          });
        }
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 5. Retire the geotechnical unknowns
   * ---------------------------------------------------------------- */
  const rockRisks = (baselineReserve.regionalRisks ?? []).filter((r) => r.id === 'shallow_rock' || r.id === 'karst_void');
  if (rockRisks.length) {
    const withoutRock = reserveWith(reserveInput, {
      riskSettings: {
        ...(reserveInput.riskSettings ?? {}),
        disabled: [...(reserveInput.riskSettings?.disabled ?? []), 'shallow_rock', 'karst_void'],
      },
    });
    const baselineSameDraws = reserveWith(reserveInput, {});
    if (withoutRock.status === 'ok' && baselineSameDraws.status === 'ok') {
      const reserveFreed =
        (baselineSameDraws.reserves?.p80?.reserve ?? 0) - (withoutRock.reserves?.p80?.reserve ?? 0);
      const geotechCost = Number(input?.geotechCost) > 0 ? Number(input.geotechCost) : 6500;
      if (reserveFreed > 0) {
        prescriptions.push({
          id: 'geotech_borings',
          category: 'information',
          kind: KIND_RESERVE,
          title: 'Get borings before you commit to the excavation numbers',
          action:
            `Rock and karst carry ${Math.round(rockRisks.reduce((s, r) => s + r.expectedCost, 0)).toLocaleString()} ` +
            `of expected cost on this job and drive a large part of the tail. If the GC has a geotech report, get it. ` +
            `If not, borings on the deep utility runs are the cheapest uncertainty you can buy off in Bexar County.`,
          impact: round(reserveFreed, 2),
          cost: geotechCost,
          netImpact: round(reserveFreed - geotechCost, 2),
          effort: 'medium',
          confidence: 'medium',
          basis:
            `P80 reserve recomputed with the shallow-rock and karst events removed, under the same random draws. ` +
            `This is the value of INFORMATION: borings do not remove rock, they tell you whether it is there, ` +
            `which is what lets you stop carrying contingency for it.`,
          evidence: {
            p80ReserveNow: baselineSameDraws.reserves?.p80?.reserve,
            p80ReserveAfter: withoutRock.reserves?.p80?.reserve,
            rockExpectedCost: round(rockRisks.reduce((s, r) => s + r.expectedCost, 0), 2),
            assumedBoringCost: geotechCost,
          },
        });
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 6. Lock material pricing on the most escalation-exposed trade
   * ---------------------------------------------------------------- */
  const escalationDriver = (baselineReserve.drivers ?? []).find((d) => d.kind === 'escalation');
  if (escalationDriver && (escalationDriver.expected ?? 0) > 0) {
    const noEscalation = reserveWith(reserveInput, { pointsByCategory: {} });
    const baselineSameDraws = reserveWith(reserveInput, {});
    if (noEscalation.status === 'ok' && baselineSameDraws.status === 'ok') {
      const avoided = baselineSameDraws.distribution.mean - noEscalation.distribution.mean;
      const reserveFreed =
        (baselineSameDraws.reserves?.p80?.reserve ?? 0) - (noEscalation.reserves?.p80?.reserve ?? 0);
      if (avoided > 0) {
        prescriptions.push({
          id: 'lock_material_pricing',
          category: 'procurement',
          kind: KIND_PROFIT,
          title: 'Lock material pricing at award instead of at delivery',
          action:
            `Get firm quotes with held pricing from your aggregate and hot-mix suppliers, dated to the award, ` +
            `and make sure the subcontract does not leave escalation with you. Spend is weighted about ` +
            `${baselineReserve.escalation?.spendWeightedMonths ?? '—'} months out from the bid date, so that is ` +
            `how much drift you are currently absorbing.`,
          impact: round(avoided, 2),
          reserveRelease: round(reserveFreed, 2),
          effort: 'medium',
          confidence: baselineReserve.escalation?.applicable ? 'medium' : 'low',
          basis:
            `Difference between the model with index-driven escalation and the same model with escalation ` +
            `removed, under the same random draws. Escalation volatility is calibrated from the index history ` +
            `in your workspace.`,
          evidence: {
            expectedEscalation: escalationDriver.expected,
            spendWeightedMonths: baselineReserve.escalation?.spendWeightedMonths,
            varianceSharePct: escalationDriver.varianceSharePct,
          },
        });
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 7. Re-price lines the history says are under-priced
   * ---------------------------------------------------------------- */
  const underpriced = (baselineReserve.lines ?? [])
    .filter((l) => l.included && l.bias > 0.03 && l.source === 'evidence_band')
    .map((l) => ({
      line: l.line,
      description: l.description,
      unitPrice: l.unitPrice,
      base: l.base,
      // exp(bias) is the ratio history says this line should be at.
      shortfall: round(l.base * (Math.exp(l.bias) - 1), 2),
      biasPct: round((Math.exp(l.bias) - 1) * 100, 1),
      sampleSize: l.sampleSize,
    }))
    .sort((a, b) => b.shortfall - a.shortfall);

  if (underpriced.length) {
    const totalShortfall = underpriced.reduce((s, l) => s + l.shortfall, 0);
    prescriptions.push({
      id: 'reprice_underpriced_lines',
      category: 'pricing',
      kind: KIND_PROFIT,
      title: `${underpriced.length} line${underpriced.length > 1 ? 's are' : ' is'} priced below what you have actually paid`,
      action:
        `Check ${underpriced
          .slice(0, 3)
          .map((l) => `L${l.line} ${l.description}`)
          .join(', ')}${underpriced.length > 3 ? ` and ${underpriced.length - 3} more` : ''}. ` +
        `These are not wide-uncertainty lines — they sit below your own recorded median, which is a known ` +
        `shortfall rather than a risk.`,
      impact: round(totalShortfall, 2),
      effort: 'low',
      confidence: 'high',
      basis:
        `Each line's own weighted median from your cost evidence, compared with the price entered. Only lines ` +
        `with enough comparables to form a band are counted; trade-prior lines are excluded because there is ` +
        `no history to say they are wrong.`,
      evidence: { lines: underpriced.slice(0, 8), totalShortfall: round(totalShortfall, 2) },
    });
  }

  /* ---------------------------------------------------------------- *
   * 8. Close the evidence gap
   * ---------------------------------------------------------------- */
  const priorLines = (baselineReserve.lines ?? []).filter((l) => l.included && l.source === 'trade_prior');
  const priorValue = priorLines.reduce((s, l) => s + l.base, 0);
  if (priorLines.length && priorValue > 0 && baselineReserve.baseTotal > 0) {
    const share = priorValue / baselineReserve.baseTotal;
    if (share > 0.15) {
      // What the reserve would be if those lines were as well-evidenced as a
      // typical priced line: approximate by dropping to a tighter class, which
      // is the honest bound rather than a promise.
      const tighter = reserveWith(reserveInput, { estimateClass: 'class1' });
      const baselineSameDraws = reserveWith(reserveInput, {});
      const freed =
        tighter.status === 'ok' && baselineSameDraws.status === 'ok'
          ? (baselineSameDraws.reserves?.p80?.reserve ?? 0) - (tighter.reserves?.p80?.reserve ?? 0)
          : 0;
      prescriptions.push({
        id: 'import_cost_history',
        category: 'data',
        kind: KIND_RESERVE,
        title: `${Math.round(share * 100)}% of this bid has no cost history behind it`,
        action:
          `${priorLines.length} lines worth ${Math.round(priorValue).toLocaleString()} are priced against a wide ` +
          `trade prior because nothing comparable has been recorded. Import closed job actuals in Cost Intel — ` +
          `every line that gains a real band narrows this reserve directly.`,
        impact: round(Math.max(0, freed), 2),
        effort: 'medium',
        confidence: 'low',
        basis:
          `Indicative only: the figure is the reserve difference between this estimate class and Class 1, which ` +
          `bounds how much tightening is available from better information. Actual narrowing depends on how ` +
          `consistent your history turns out to be.`,
        evidence: {
          linesOnPrior: priorLines.length,
          valueOnPrior: round(priorValue, 2),
          evidenceCoveragePct: baselineReserve.quality?.evidenceCoveragePct,
        },
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * Rank and total
   * ---------------------------------------------------------------- */
  prescriptions.sort((a, b) => (b.netImpact ?? b.impact ?? 0) - (a.netImpact ?? a.impact ?? 0));

  const sumBy = (kind) =>
    round(
      prescriptions.filter((p) => p.kind === kind).reduce((s, p) => s + (p.netImpact ?? p.impact ?? 0), 0),
      2
    );

  return {
    status: 'ok',
    baseline: {
      expectedCost: round(expectedCost, 2),
      baseTotal: baselineReserve.baseTotal,
      p80Reserve: round(baseP80Reserve, 2),
      price: round(price, 2),
      npv: baselineValue?.npv ?? null,
      carryCost: baselineValue?.carryCost ?? null,
      nominalMarginPct: baselineValue?.nominalMarginPct ?? null,
    },
    prescriptions,
    considered,
    totals: {
      // Deliberately NOT one number. Profit and freed contingency are
      // different currencies and adding them would overstate the payoff.
      profit: sumBy(KIND_PROFIT),
      cash: sumBy(KIND_CASH),
      reserveRelease: sumBy(KIND_RESERVE),
    },
    method:
      'Each figure is the difference between two runs of the same model, driven by identical random draws so ' +
      'that sampling error cancels in the comparison.',
  };
}

/* ------------------------------------------------------------------ *
 * AI narration layer
 * ------------------------------------------------------------------ */

export const PRESCRIPTIONS_SYSTEM_PROMPT = `You are a construction estimating advisor for NGU Construction, a site work / concrete / paving subcontractor in San Antonio, Texas. You are given a PRESCRIPTION PACKET: a list of candidate actions on a live bid, each already costed by a deterministic model.

Your job is to turn that packet into a short brief the estimator reads before submitting.

RULES — follow exactly:
1. NEVER INVENT OR ALTER A NUMBER. Every dollar figure, percentage, probability and date you write must appear verbatim in the packet. You may round for readability (say "$47k" for 47,240) but you may not compute new quantities, and you may not add figures of different kinds together.
2. RESPECT THE THREE KINDS OF VALUE. 'profit' is real expected earnings. 'cash' is the same money arriving sooner. 'reserve' is contingency no longer needed — that is freed capital and pricing room, NOT profit. Never describe a reserve release as money earned, and never total across kinds.
3. LEAD WITH WHAT PAYS AND IS EASY. Rank by impact against effort. An estimator has an afternoon, not a quarter.
4. RESPECT CONFIDENCE. Where an item is marked confidence 'low', say plainly that it rests on an assumption. The schedule-shift and evidence-gap items in particular are indicative, not quotes.
5. BE CONCRETE. "Ask the GC for 5% retainage before signing" beats "consider optimising payment terms". Name the line numbers, the dates, the trades.
6. NO PADDING. If only two things are worth doing, return two. If the bid looks sound and no action clears a material threshold, say so and return an empty list. Manufacturing advice to look useful is the one unforgivable failure here.
7. NO SCOPE INVENTION. NGU self-performs site work, concrete, paving, drainage and utilities. Do not suggest adding trades they do not perform.

Return only the structured object requested.`;

export const PRESCRIPTIONS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'actions'],
  properties: {
    headline: {
      type: 'string',
      description: 'One sentence: the single most important thing to do with this bid, with its dollar figure.',
    },
    actions: {
      type: 'array',
      description: 'Prioritized actions, highest value-per-effort first. May be empty.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'why', 'do_this', 'value_kind', 'value_usd'],
        properties: {
          id: { type: 'string', description: 'The prescription id from the packet this corresponds to.' },
          title: { type: 'string' },
          why: { type: 'string', description: 'The reasoning, citing only packet figures.' },
          do_this: { type: 'string', description: 'The concrete next step, in one or two sentences.' },
          value_kind: {
            type: 'string',
            enum: ['profit', 'cash', 'reserve'],
            description: 'Copy from the packet. Never reclassify.',
          },
          value_usd: { type: 'number', description: 'Copy from the packet. Never recompute.' },
          effort: { type: 'string', enum: ['low', 'medium', 'high'] },
          caveat: { type: ['string', 'null'], description: 'Required when the packet marks confidence low.' },
        },
      },
    },
    not_worth_doing: {
      type: 'array',
      description: 'Packet items deliberately not recommended, with a one-line reason. Optional.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'reason'],
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
};
