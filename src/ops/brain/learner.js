import User from "../../models/User.js";
import { AdSnapshot, OpsReport } from "../models.js";
import { calibration } from "../adsEngine.js";
import { OpsPrediction, PARAMS, accuracy, brainState, ignoredRanges, isIgnored, overlapsIgnored, saveBrain } from "./store.js";
import { postSignups, seoSignups, sourceMix } from "./ledger.js";
import { clamp } from "./stats.js";

/*
 * The learner: it never stops. Daily it fills in what actually happened for
 * every prediction that's due, and re-tunes the Brain's own numbers from how
 * wrong it was. Weekly it looks for money being lost or chances being missed.
 */

const DAY = 86400000;
const day = (d) => new Date(d).toISOString().slice(0, 10);

/** The real result for one due prediction, or null when it can't be read yet. */
export const actualFor = async (p) => {
  if (p.kind === "ads.language") {
    const rows = await AdSnapshot.find({ level: "campaign", entityId: p.context?.entityId, date: { $gte: day(p.from), $lt: day(p.to) } }).lean();
    if (rows.length < 4) return null;
    const acct = await AdSnapshot.find({ level: "account", date: { $gte: day(p.from), $lt: day(p.to) } }).lean();
    const calib = calibration({ metaPaid: acct.reduce((t, r) => t + (r.paid || 0), 0), realJoins: acct.reduce((t, r) => t + (r.joined || 0), 0) });
    return (rows.reduce((t, r) => t + (r.paid || 0), 0) * calib) / rows.length;
  }
  if (p.kind === "organic.post") return postSignups(p.key, p.from, p.to);
  if (p.kind === "seo.change") {
    const report = await OpsReport.findOne({ kind: "seo", createdAt: { $gte: new Date(p.dueAt.getTime() - 8 * DAY) } }).sort({ createdAt: -1 }).lean();
    if (!report) return null;
    const row = (report.data?.queries ?? []).find((q) => String(q.key).toLowerCase() === p.key.toLowerCase());
    return p.unit === "clicks/28d" ? row?.clicks ?? 0 : row?.impressions ?? 0;
  }
  return null;
};

/** Scores every prediction that's due. Returns how many were scored. */
export const scoreDue = async (now = Date.now()) => {
  const due = await OpsPrediction.find({ scoredAt: null, dueAt: { $lte: new Date(now) } }).limit(200);
  const ignore = await ignoredRanges();
  let n = 0;
  for (const p of due) {
    // A result measured over days the owner said to ignore teaches nothing: drop it.
    if (p.from && p.to && overlapsIgnored(p.from, p.to, ignore)) {
      await OpsPrediction.deleteOne({ _id: p._id });
      continue;
    }
    const actual = await actualFor(p).catch(() => null);
    if (actual == null) {
      // Can't be read for 3 weeks after it was due: drop it rather than keep trying.
      if (now - p.dueAt.getTime() > 21 * DAY) await OpsPrediction.deleteOne({ _id: p._id });
      continue;
    }
    p.actual = actual;
    p.scoredAt = new Date(now);
    p.inRange = actual >= (p.low ?? -Infinity) && actual <= (p.high ?? Infinity);
    p.error = (actual - p.value) / Math.max(Math.abs(p.value), 0.1);
    await p.save();
    n += 1;
  }
  return n;
};

const toward = (from, to, share) => from + (to - from) * share;

/**
 * Re-tunes the Brain's own numbers from its scored predictions, inside hard
 * bounds. Returns the changes made (for the history and the digest).
 */
export const selfTune = async (now = Date.now()) => {
  const { params } = await brainState();
  const next = { ...params };
  const notes = [];

  // Ads: are the ranges honest (≈ 80% of results inside), and is the curve's bend right?
  const ads = await accuracy("ads.language", 16);
  if (ads.n >= 8) {
    if (ads.coverage < 0.6) next.adsModelVar = params.adsModelVar * 1.5;
    else if (ads.coverage > 0.92) next.adsModelVar = params.adsModelVar * 0.8;
    if (ads.coverage >= 0.7 && Math.abs(ads.bias) <= 0.15) next.margin = params.margin + 0.02;
    else if (ads.coverage < 0.5) next.margin = params.margin - 0.05;
  }
  // The bend, from weeks where the budget changed: compare members a day before and after.
  const changed = await OpsPrediction.find({ kind: "ads.language", scoredAt: { $ne: null }, "context.action": { $in: ["raise", "cut", "probe"] } })
    .sort({ madeAt: -1 })
    .limit(12)
    .lean();
  const bends = [];
  for (const p of changed) {
    const before = await OpsPrediction.findOne({ kind: "ads.language", key: p.key, scoredAt: { $ne: null }, madeAt: { $lt: p.madeAt, $gte: new Date(p.madeAt.getTime() - 10 * DAY) } }).lean();
    const ratio = p.context.budgetTo / p.context.budgetFrom;
    if (!before?.actual || !p.actual || Math.abs(Math.log(ratio)) < 0.05) continue;
    bends.push(clamp(Math.log(p.actual / before.actual) / Math.log(ratio), 0.1, 1.2));
  }
  if (bends.length >= 2) next.adsBetaPrior = toward(params.adsBetaPrior, bends.reduce((t, b) => t + b, 0) / bends.length, 0.3);

  // SEO: impressions a new post really gets per point of suggestion strength.
  const fresh = await OpsPrediction.find({ kind: "seo.change", scoredAt: { $ne: null }, "context.kind": "new", "context.demand": { $gt: 0 } }).lean();
  if (fresh.length >= 2) {
    const perPoint = fresh.reduce((t, p) => t + p.actual, 0) / fresh.reduce((t, p) => t + p.context.demand, 0);
    next.seoImprPerDemand = toward(params.seoImprPerDemand, perPoint, 0.5);
  }
  // SEO: sign-ups per search click, from the last 3 Search Console reads and search-engine sign-ups.
  const reports = await OpsReport.find({ kind: "seo" }).sort({ createdAt: -1 }).limit(3).lean();
  const clicks = reports[0]?.data?.total?.clicks;
  // Search-engine sign-ups are tracked from 29 Nov 2026: learn only once a full 28 days of them exist.
  const firstSeo = await User.findOne({ "acquisition.utmMedium": "seo" }).sort({ createdAt: 1 }).select("createdAt").lean();
  const tracked = firstSeo && now - new Date(firstSeo.createdAt).getTime() >= 28 * DAY;
  if (clicks >= 30 && tracked) {
    const signups = await seoSignups(new Date(now - 28 * DAY), new Date(now));
    next.seoConversion = toward(params.seoConversion, (signups + 1) / (clicks + 50), 0.5);
  }

  const changes = {};
  for (const [k, s] of Object.entries(PARAMS)) {
    const v = clamp(Number(next[k].toFixed(4)), s.min, s.max);
    if (Math.abs(v - params[k]) > 1e-6) {
      changes[k] = { from: params[k], to: v };
      notes.push(`${k} ${params[k]} → ${v}`);
    }
  }
  if (Object.keys(changes).length) {
    const { raw } = await brainState();
    const history = [{ at: new Date(now), changes, accuracy: ads }, ...(raw.paramHistory ?? [])].slice(0, 30);
    await saveBrain({ params: { ...params, ...Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to])) }, paramHistory: history });
  }
  return { changes, notes, accuracy: ads };
};

/** Money per language over the last 14 days: spend, real members and what they're worth. */
export const languageMoney = async (value, now = Date.now()) => {
  const from = day(now - 15 * DAY);
  const to = day(now - DAY);
  const ignore = await ignoredRanges();
  const keep = (r) => !isIgnored(r.date, ignore);
  const rows = (await AdSnapshot.find({ level: "campaign", date: { $gte: from, $lte: to } }).lean()).filter(keep);
  const acct = (await AdSnapshot.find({ level: "account", date: { $gte: from, $lte: to } }).lean()).filter(keep);
  const calib = calibration({ metaPaid: acct.reduce((t, r) => t + (r.paid || 0), 0), realJoins: acct.reduce((t, r) => t + (r.joined || 0), 0) });
  const by = new Map();
  for (const r of rows) {
    const k = r.name ?? r.entityId;
    const m = by.get(k) ?? { name: k, spend: 0, paid: 0 };
    m.spend += r.spend || 0;
    m.paid += r.paid || 0;
    by.set(k, m);
  }
  return [...by.values()]
    .filter((m) => m.spend > 0)
    .map((m) => ({ ...m, members: m.paid * calib, profit: m.paid * calib * value - m.spend, costPerMember: m.paid ? m.spend / (m.paid * calib) : Infinity }));
};

/** Placements (Facebook, Instagram, WhatsApp...) over the last 14 days, cost per Meta member. */
export const placementGaps = async (now = Date.now()) => {
  const rows = await AdSnapshot.aggregate([
    { $match: { level: "placement", date: { $gte: day(now - 15 * DAY) } } },
    { $group: { _id: "$entityId", spend: { $sum: "$spend" }, paid: { $sum: "$paid" } } },
  ]);
  const ok = rows.filter((r) => r.spend >= 3000 && r.paid >= 5).map((r) => ({ name: r._id, spend: r.spend, cost: r.spend / r.paid }));
  ok.sort((a, b) => a.cost - b.cost);
  return ok.length >= 2 && ok.at(-1).cost >= ok[0].cost * 1.3 ? ok : null;
};

/** The week's findings: money, accuracy, gaps. Plain lines for the digest and the Brain page. */
export const weeklyFindings = async ({ value, now = Date.now() }) => {
  const findings = [];
  const money = await languageMoney(value, now).catch(() => []);
  for (const m of money.filter((x) => x.profit < -1000)) {
    findings.push({ area: "ads", severity: "money", text: `${m.name} lost ~₹${Math.round(-m.profit).toLocaleString("en-IN")} in 14 days (₹${Math.round(m.costPerMember)} per real member vs ₹${Math.round(value)} worth).` });
  }
  const gaps = await placementGaps(now).catch(() => null);
  if (gaps) {
    findings.push({
      area: "ads",
      severity: "chance",
      text: `Placements differ: ${gaps.map((g) => `${g.name} ₹${Math.round(g.cost)}`).join(", ")} per Meta member (14 days). Meta already shifts spend to cheaper placements; worth watching, not forcing (forcing restarts learning).`,
    });
  }
  const mix = await sourceMix({ days: 28, now }).catch(() => null);
  if (mix) {
    const parts = Object.entries(mix.bySource)
      .filter(([, v]) => v.joins)
      .sort((a, b) => b[1].joins - a[1].joins)
      .map(([k, v]) => `${k} ${v.joins}`);
    findings.push({ area: "all", severity: "info", text: `Where 28 days of members came from: ${parts.join(", ")}.` });
    if ((mix.bySource.unknown?.joins ?? 0) > mix.total * 0.3) {
      findings.push({ area: "all", severity: "gap", text: `${mix.bySource.unknown.joins} of ${mix.total} members have no source: tracking is losing them (links without tags, or another device).` });
    }
  }
  for (const kind of ["ads.language", "organic.post", "seo.change"]) {
    const a = await accuracy(kind, 20);
    if (a.n >= 5) findings.push({ area: kind.split(".")[0], severity: "accuracy", text: `${kind}: ${Math.round(a.coverage * 100)}% of results inside the predicted range (aim ~80%), typical miss ${Math.round(a.medianError * 100)}%.` });
  }
  return { findings, money };
};
