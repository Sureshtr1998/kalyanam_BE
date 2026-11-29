import { bayesLine, clamp, drawLine, median, quantile, rng as makeRng, roundTo, share } from "./stats.js";

/*
 * Meta ads budgets, the Brain's way.
 *
 * For each language it fits how members grow with spend (members a day =
 * e^a × (spend / today's spend)^b, where b < 1 is the diminishing return),
 * from the last 6 weeks, as a Bayesian line: little data keeps it near the
 * prior, evidence moves it. From that it knows what the NEXT member costs at
 * any budget, and sets each budget where the next member costs about what a
 * member is worth (× the margin). Uncertainty is carried through by drawing
 * many plausible curves: it only moves when it is 80% sure of the direction.
 *
 * Meta's learning is protected (owner, 29 Nov 2026: "Meta campaigns should
 * not simply restart learning all the time"):
 *  - a language is never changed while any of its ad sets is still learning;
 *  - one budget change per language per 7 days, at most ±15%;
 *  - no change smaller than 10% (small wobbles aren't worth a reset);
 *  - one deliberate test step (±10%, held 2+ weeks) at most per week across
 *    all languages, only for a language untouched for 3 weeks;
 *  - ads, ad sets and structure are never touched here (batch days only).
 */

const DAY = 86400000;
export const ADS = {
  // Fit on the last 6 weeks, in weekly blocks, leaving out the 2 newest days (Meta still adds sign-ups to them).
  lookbackDays: 42,
  settleDays: 2,
  betaSd: 0.18,
  betaMin: 0.2,
  betaMax: 0.97,
  samples: 600,
  // Act only when this sure of the direction.
  confidence: 0.8,
  // Ignore wanted changes under 10%; never step more than 15%.
  minChange: 0.1,
  maxStep: 0.15,
  // One budget change per language per week.
  gapDays: 7,
  // A test step for a language untouched this long whose curve is still uncertain.
  probeAfterDays: 21,
  probeSd: 0.12,
  probeStep: 0.1,
  floor: 500,
  // Too little to judge below this many real members in 14 days.
  minMembers14: 10,
  frequencyTired: 2.5,
};

const sum = (rows, k) => rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
const money = (n) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/**
 * The response curve of one language from its daily rows (oldest first).
 * @param {{ days: Array<{ spend: number, paid: number }>, calib: number, params: { adsModelVar: number, adsBetaPrior: number } }} p
 */
export const fitResponse = ({ days, calib = 1, params }) => {
  const rows = days.slice(0, Math.max(0, days.length - ADS.settleDays)).filter((r) => (r.spend || 0) > 0);
  const blocks = [];
  for (let end = rows.length; end > 0 && blocks.length < Math.ceil(ADS.lookbackDays / 7); end -= 7) {
    const b = rows.slice(Math.max(0, end - 7), end);
    if (b.length < 4) break;
    const members = sum(b, "paid") * calib;
    blocks.push({ spend: sum(b, "spend") / b.length, members: members / b.length, count: members, days: b.length });
  }
  if (!blocks.length) return null;
  const ref = blocks[0].spend;
  const xs = blocks.map((b) => Math.log(b.spend / ref));
  const ys = blocks.map((b) => Math.log((b.count + 0.5) / b.days));
  // Poisson noise on a log scale, plus model spread, plus drift for older weeks.
  const vars = blocks.map((b, i) => 1 / (b.count + 0.5) + params.adsModelVar + 0.01 * i);
  const fit = bayesLine({ xs, ys, vars, prior: { mean: [ys[0], params.adsBetaPrior], sd: [1, ADS.betaSd] } });
  return { fit, ref, blocks, membersPerDay: Math.exp(fit.mean[0]), betaSd: Math.sqrt(fit.cov[1][1]) };
};

/** Spend where the next member costs `target`, as a multiple of today's spend. */
export const optimalRatio = (a, b, ref, target) => {
  const bb = clamp(b, ADS.betaMin, ADS.betaMax);
  return clamp(Math.pow((target * bb * Math.exp(a)) / ref, 1 / (1 - bb)), 0.25, 4);
};

/** What the next member costs at today's spend. */
export const nextMemberCost = (a, b, ref) => ref / (clamp(b, ADS.betaMin, ADS.betaMax) * Math.exp(a));

/**
 * One language's view: where its budget should go and how sure the Brain is.
 * @param {{ unit: object, days: object[], calib: number, value: number, params: object, learning?: boolean, now?: number, seed?: number }} p
 */
export const judgeLanguage = ({ unit, days, calib, value, params, learning = false, now = Date.now(), seed = 7 }) => {
  const budget = unit.dailyBudget || 0;
  const fit = fitResponse({ days, calib, params });
  const last14 = days.slice(-14);
  const members14 = sum(last14, "paid") * calib;
  const sinceChange = unit.lastChangeAt ? (now - new Date(unit.lastChangeAt).getTime()) / DAY : Infinity;
  const base = { unit, budget, members14, sinceChange, learning };
  if (!fit || !budget) return { ...base, action: "hold", why: "No spend history yet." };

  const target = value * params.margin;
  const r = makeRng(seed);
  const draws = [];
  for (let i = 0; i < ADS.samples; i++) draws.push(drawLine(r, fit.fit));
  const wanted = draws.map(([a, b]) => budget * optimalRatio(a, b, fit.ref, target));
  const want = median(wanted);
  const pUp = share(wanted, (w) => w > budget);
  const pDown = share(wanted, (w) => w < budget);
  const [ma, mb] = fit.fit.mean;
  const nextCost = nextMemberCost(ma, mb, fit.ref);
  /** Members a day at another budget (spend follows budget), with an 80% range. */
  const predictAt = (to) => {
    const m = draws.map(([a, b]) => Math.exp(a) * Math.pow(to / budget, clamp(b, ADS.betaMin, ADS.betaMax)));
    return { value: median(m), low: quantile(m, 0.1), high: quantile(m, 0.9) };
  };
  const out = { ...base, fit, target, want, pUp, pDown, nextCost, beta: mb, betaSd: fit.betaSd, predictAt };
  const why = `Next member costs ~${money(nextCost)} at ${money(budget)}/day; a member is worth ${money(value)} (aiming at ${money(target)}). Best budget ~${money(want)}/day (${Math.round(Math.max(pUp, pDown) * 100)}% sure of the direction).`;

  if (members14 < ADS.minMembers14) return { ...out, action: "hold", why: `Too little data: ${Math.round(members14)} members in 14 days. ${why}` };
  if (learning) return { ...out, action: "hold", why: `Meta is still learning one of its ad sets; budgets wait so learning isn't restarted. ${why}` };
  if (sinceChange < ADS.gapDays) return { ...out, action: "hold", why: `Budget changed ${Math.floor(sinceChange)} day(s) ago; one change a week at most. ${why}` };

  if (want >= budget * (1 + ADS.minChange) && pUp >= ADS.confidence) {
    const tired = (unit.frequency7 ?? 0) >= ADS.frequencyTired && !(unit.lastLaunchAt && now - new Date(unit.lastLaunchAt).getTime() < 7 * DAY);
    if (tired) return { ...out, action: "hold", why: `Would raise, but people see these ads ${unit.frequency7.toFixed(1)} times a week: fresh ads first. ${why}` };
    // A unit may carry its own range (the come-back campaign: ₹300–₹1,500).
    const to = roundTo(Math.min(want, budget * (1 + ADS.maxStep), unit.cap ?? Infinity), 10);
    if (to <= budget) return { ...out, action: "hold", why: `At the top of its range. ${why}` };
    return { ...out, action: "raise", to, why };
  }
  if (want <= budget * (1 - ADS.minChange) && pDown >= ADS.confidence) {
    const to = Math.max(unit.floor ?? ADS.floor, roundTo(Math.max(want, budget * (1 - ADS.maxStep)), 10));
    if (to < budget) return { ...out, action: "cut", to, why };
  }
  const probe = sinceChange >= ADS.probeAfterDays && fit.betaSd >= ADS.probeSd;
  return { ...out, action: "hold", probe, why: `Close enough to its best budget, or not sure enough to move. ${why}` };
};

/**
 * The week's budget plan across languages. Cuts first (total never jumps),
 * then raises within the daily ceiling and the weekly growth cap, then at
 * most one test step.
 * @param {{ views: ReturnType<typeof judgeLanguage>[], ceiling: number, weeklyCapPct: number, increasedThisWeek?: number, now?: number }} p
 */
export const planBudgets = ({ views, ceiling, weeklyCapPct, increasedThisWeek = 0, now = Date.now() }) => {
  const changes = [];
  let total = views.reduce((t, v) => t + v.budget, 0);
  for (const v of views.filter((x) => x.action === "cut")) {
    changes.push({ view: v, from: v.budget, to: v.to, kind: "cut" });
    total -= v.budget - v.to;
  }
  let headroom = Math.min(ceiling - total, (Math.max(0, total - increasedThisWeek) * weeklyCapPct) / 100 - increasedThisWeek);
  const raises = views.filter((x) => x.action === "raise").sort((a, b) => a.nextCost - b.nextCost);
  for (const v of raises) {
    const delta = Math.min(v.to - v.budget, Math.floor(headroom / 10) * 10);
    // A raise squeezed below 10% by the ceiling isn't worth touching the campaign for.
    if (delta < v.budget * ADS.minChange) {
      v.why = `Would raise, but the daily ceiling (${money(ceiling)}) or the weekly growth cap is reached. ${v.why}`;
      continue;
    }
    changes.push({ view: v, from: v.budget, to: v.budget + delta, kind: "raise" });
    headroom -= delta;
    total += delta;
  }
  // One test step a week, for the language whose curve is least certain.
  if (!changes.length || changes.length < views.length) {
    const probe = views.filter((v) => v.probe && !changes.some((c) => c.view === v)).sort((a, b) => b.betaSd - a.betaSd)[0];
    if (probe) {
      const up = probe.want >= probe.budget && headroom >= probe.budget * ADS.probeStep;
      const floor = probe.unit.floor ?? ADS.floor;
      const cap = probe.unit.cap ?? Infinity;
      const to = up ? Math.min(cap, roundTo(probe.budget * (1 + ADS.probeStep), 10)) : Math.max(floor, roundTo(probe.budget * (1 - ADS.probeStep), 10));
      if (to !== probe.budget) {
        probe.why = `A test step to learn how ${probe.unit.name} responds to spend (its curve is still uncertain: bend ${probe.beta.toFixed(2)} ± ${probe.betaSd.toFixed(2)}); held 2+ weeks. ${probe.why}`;
        changes.push({ view: probe, from: probe.budget, to, kind: "probe" });
      }
    }
  }
  return { changes, total, now };
};

/** A plan's changes as ads actions (same shape as the rule engine's, so the same code applies and undoes them). */
export const toDecisions = (plan) =>
  plan.changes.map(({ view: v, from, to, kind }) => ({
    type: "ads.budget",
    unitId: v.unit.id,
    title: `${kind === "probe" ? "Test step" : kind === "raise" ? "Raise" : "Lower"} ${v.unit.name} to ₹${to}/day`,
    reason: `${v.why} Expected at ₹${to}/day: ~${v.predictAt(to).value.toFixed(1)} real members a day (80% range ${v.predictAt(to).low.toFixed(1)}–${v.predictAt(to).high.toFixed(1)}). Chosen by the learning system; a step this size, a week after the last, doesn't restart Meta's learning.`,
    effect: `Daily budget ₹${from} → ₹${to}.`,
    payload: { entityId: v.unit.id, level: v.unit.level, from, to, brain: true, kind },
  }));

/** One prediction per language for the week the plan covers (also for holds, so every week teaches). */
export const toPredictions = (views, plan, now = Date.now()) =>
  views
    .filter((v) => v.fit)
    .map((v) => {
      const change = plan.changes.find((c) => c.view === v);
      const at = change ? change.to : v.budget;
      const p = v.predictAt(at);
      // Measured from 2 days after the change goes live, for a week; read 3 days later (Meta's late sign-ups).
      const from = new Date(now + 2 * DAY);
      const to = new Date(now + 9 * DAY);
      return {
        kind: "ads.language",
        key: v.unit.language,
        label: `${v.unit.name} at ₹${at}/day`,
        from,
        to,
        dueAt: new Date(to.getTime() + 3 * DAY),
        value: p.value,
        low: p.low,
        high: p.high,
        unit: "members/day",
        context: { entityId: v.unit.id, budgetFrom: v.budget, budgetTo: at, action: change?.kind ?? "hold", beta: v.beta, betaSd: v.betaSd, nextCost: v.nextCost, target: v.target },
      };
    });
