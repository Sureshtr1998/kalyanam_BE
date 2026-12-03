import User from "../../models/User.js";
import { AdSnapshot } from "../models.js";
import { ignoredRanges, isIgnored } from "./store.js";

/*
 * The ledger: one source of truth for what each channel brought, from our own
 * database (Meta's counts are only an early signal). Every paid member is
 * credited to exactly one source, and valued at what they actually paid.
 */

const DAY = 86400000;
/** Registration ₹351 brings ₹285 after GST and gateway fees: the same share applies to every payment. */
export const NET_SHARE = 285 / 351;
/** A member's value: what they paid in their first 30 days (registration, credits, astrology), net. */
export const VALUE_DAYS = 30;
/** Used until 30+ members have a full 30 days behind them. */
export const DEFAULT_VALUE = 285;

/** Which channel brought a member (first match wins). */
export const sourceOf = (u) => {
  if (u?.basic?.referralId) return "partner";
  if (u?.referredBy || u?.referredByCode) return "referral";
  const medium = String(u?.acquisition?.utmMedium ?? "").toLowerCase();
  if (/paid/.test(medium)) return "ads";
  if (medium === "organic") return "organic";
  if (medium === "seo") return "seo";
  if (medium === "social") return "social";
  return "unknown";
};

/** Net value of one member's payments in their first VALUE_DAYS days (refunds taken off). */
export const memberValue = (u) => {
  const end = new Date(u.createdAt).getTime() + VALUE_DAYS * DAY;
  const gross = (u.transactions ?? [])
    .filter((t) => new Date(t.dateOfTrans ?? u.createdAt).getTime() <= end)
    .reduce((s, t) => s + Math.max(0, (Number(t.amountPaid) || 0) - (Number(t.amountRefunded) || 0)), 0);
  return gross * NET_SHARE;
};

/**
 * Members who joined in a window, by source, with their real value. Value is
 * judged only on members whose first 30 days are over (`valued`).
 * @returns {Promise<{ total: number, bySource: Record<string, { joins: number, valued: number, value: number }>, valuePerMember: Record<string, number | null> }>}
 */
export const sourceMix = async ({ days = 28, now = Date.now() } = {}) => {
  const from = new Date(now - days * DAY);
  const valueFrom = new Date(now - (days + VALUE_DAYS) * DAY);
  const users = await User.find({ createdAt: { $gte: valueFrom } })
    .select("createdAt basic.referralId referredBy referredByCode acquisition transactions.amountPaid transactions.amountRefunded transactions.dateOfTrans")
    .lean();
  const bySource = {};
  let total = 0;
  for (const u of users) {
    const s = sourceOf(u);
    bySource[s] ??= { joins: 0, valued: 0, value: 0 };
    if (u.createdAt >= from) {
      bySource[s].joins += 1;
      total += 1;
    }
    // Value: members whose first 30 days are over, from the wider window.
    if (now - new Date(u.createdAt).getTime() >= VALUE_DAYS * DAY) {
      bySource[s].valued += 1;
      bySource[s].value += memberValue(u);
    }
  }
  const valuePerMember = {};
  for (const [s, v] of Object.entries(bySource)) valuePerMember[s] = v.valued >= 10 ? v.value / v.valued : null;
  return { total, bySource, valuePerMember };
};

/**
 * What an ad-brought member is worth: measured once 30+ of them have a full
 * 30 days behind them (all members until ad tags have that history), else ₹285.
 */
export const adMemberValue = async (now = Date.now()) => {
  const mix = await sourceMix({ days: 60, now });
  const ads = mix.bySource.ads;
  if (ads && ads.valued >= 30) return { value: ads.value / ads.valued, basis: `${ads.valued} ad members' first 30 days` };
  const all = Object.values(mix.bySource).reduce((t, v) => ({ valued: t.valued + v.valued, value: t.value + v.value }), { valued: 0, value: 0 });
  if (all.valued >= 30) return { value: all.value / all.valued, basis: `${all.valued} members' first 30 days (all sources)` };
  return { value: DEFAULT_VALUE, basis: "registration only (₹351 less GST and fees)" };
};

/** Daily Meta rows for language campaigns, oldest first: { date, spend, paid, dailyBudget }. */
export const campaignDays = async (entityId, { days = 42, until } = {}) => {
  const end = until ?? new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const since = new Date(Date.parse(end) - (days - 1) * DAY).toISOString().slice(0, 10);
  const [rows, ignore] = await Promise.all([
    AdSnapshot.find({ level: "campaign", entityId, date: { $gte: since, $lte: end } })
      .sort({ date: 1 })
      .select("date spend paid dailyBudget frequency")
      .lean(),
    ignoredRanges(),
  ]);
  // Days the owner said not to learn from are left out (OpsConfig.brain.ignore).
  return rows.filter((r) => !isIgnored(r.date, ignore));
};

/** Sign-ups traced to one organic post (both platforms), in a window. */
export const postSignups = async (code, from, to) =>
  User.countDocuments({
    createdAt: { $gte: from, $lt: to },
    "acquisition.utmMedium": "organic",
    "acquisition.utmContent": { $in: [`f${code}`, `i${code}`, code].map((c) => c.toLowerCase()) },
  });

/** Sign-ups that came from a search engine (blog and language pages), in a window. */
export const seoSignups = async (from, to) => User.countDocuments({ createdAt: { $gte: from, $lt: to }, "acquisition.utmMedium": "seo" });
