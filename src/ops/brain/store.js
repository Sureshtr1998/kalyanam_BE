import mongoose from "mongoose";
import { OpsConfig, getConfig } from "../models.js";
import { clamp } from "./stats.js";

const { Schema, model } = mongoose;

/*
 * Every decision the Brain makes is written down as a prediction before
 * anything happens ("Kannada at ₹1,870/day → 9.6 real members a day, 80% sure
 * between 8.1 and 11.2"). When it's due, the actual number is filled in, and
 * the size of the miss is what the Brain learns from.
 */
const PredictionSchema = new Schema(
  {
    // "ads.language" · "organic.post" · "seo.change"
    kind: { type: String, required: true, index: true },
    // What it is about: a language, a post code, a search phrase.
    key: { type: String, required: true },
    label: String,
    madeAt: { type: Date, default: Date.now },
    // When the actual result can be read.
    dueAt: { type: Date, required: true, index: true },
    // The window the result is measured over.
    from: Date,
    to: Date,
    // What was predicted: a value with an 80% range.
    value: Number,
    low: Number,
    high: Number,
    unit: String,
    // Context the scorer and the learner need (budget, idea, demand score, model inputs...).
    context: { type: Schema.Types.Mixed, default: {} },
    // Filled in when scored.
    actual: { type: Number, default: null },
    scoredAt: { type: Date, default: null },
    inRange: { type: Boolean, default: null },
    // (actual − predicted) / predicted.
    error: { type: Number, default: null },
    // Which Brain version predicted it, and whether it was acted on (live) or only noted (shadow).
    version: String,
    live: { type: Boolean, default: false },
  },
  { versionKey: false, timestamps: true }
);
PredictionSchema.index({ kind: 1, key: 1, madeAt: -1 });
export const OpsPrediction = mongoose.models.OpsPrediction || model("OpsPrediction", PredictionSchema);

/** The Brain's own version: bumped when it changes its own code (architect.js). */
export const BRAIN_VERSION = "1.0";

/**
 * The numbers the Brain tunes on its own as its predictions are scored, with
 * hard bounds. Everything else it may only change through tested code.
 */
export const PARAMS = {
  // Share of a member's value the next member may cost (1 = break-even on the last member).
  margin: { def: 0.9, min: 0.7, max: 1 },
  // Extra spread added to every ads prediction (widened when ranges miss too often).
  adsModelVar: { def: 0.03, min: 0.005, max: 0.3 },
  // How strongly the response-curve prior holds (the bend: 1 = no diminishing returns).
  adsBetaPrior: { def: 0.7, min: 0.35, max: 0.95 },
  // Impressions a month a new blog post gets per point of search-suggestion strength.
  seoImprPerDemand: { def: 20, min: 2, max: 200 },
  // Sign-ups per blog click.
  seoConversion: { def: 0.02, min: 0.002, max: 0.1 },
};

/** The Brain's settings and learned numbers (OpsConfig.brain). */
export const brainState = async () => {
  const config = await getConfig();
  const b = config.brain ?? {};
  const params = {};
  for (const [k, s] of Object.entries(PARAMS)) params[k] = clamp(Number(b.params?.[k] ?? s.def), s.min, s.max);
  return {
    config,
    // Ads budgets: "shadow" (predict and note only) until the Brain has proven itself, then "live".
    adsMode: b.adsMode ?? "shadow",
    adsShadowSince: b.adsShadowSince ? new Date(b.adsShadowSince) : null,
    params,
    version: b.version ?? BRAIN_VERSION,
    raw: b,
  };
};

/**
 * Days the Brain must not learn from (owner, 3 Dec 2026: "previous week was a bad
 * week, I don't want it to learn anything from that"). Inclusive YYYY-MM-DD ranges
 * in OpsConfig.brain.ignore; ad rows, scoring windows and posts inside them are skipped.
 */
export const IGNORE_DEFAULT = [{ from: "2026-11-23", to: "2026-11-29", why: "Owner: a bad week with unexpected events" }];
export const ignoredRanges = async () => {
  const b = (await getConfig()).brain ?? {};
  return (b.ignore ?? IGNORE_DEFAULT).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r?.from ?? "") && /^\d{4}-\d{2}-\d{2}$/.test(r?.to ?? ""));
};
/** True when a day (Date or YYYY-MM-DD) falls in an ignored range. */
export const isIgnored = (date, ranges) => {
  const d = typeof date === "string" ? date.slice(0, 10) : new Date(new Date(date).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
  return ranges.some((r) => d >= r.from && d <= r.to);
};
/** True when [from, to) touches an ignored range. */
export const overlapsIgnored = (from, to, ranges) => {
  const a = typeof from === "string" ? from.slice(0, 10) : new Date(new Date(from).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
  const b = typeof to === "string" ? to.slice(0, 10) : new Date(new Date(to).getTime() + 5.5 * 3600000 - 1).toISOString().slice(0, 10);
  return ranges.some((r) => a <= r.to && b >= r.from);
};

/** Saves part of the Brain's state (dot paths under OpsConfig.brain). */
export const saveBrain = (set) =>
  OpsConfig.updateOne({ _id: "ops" }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`brain.${k}`, v])) }, { upsert: true });

/** Writes predictions down (no duplicates for the same kind, key and window). */
export const recordPredictions = async (list, { version, live }) => {
  let n = 0;
  for (const p of list) {
    if (!p || !Number.isFinite(p.value)) continue;
    const exists = await OpsPrediction.exists({ kind: p.kind, key: p.key, from: p.from ?? null, scoredAt: null });
    if (exists) continue;
    await OpsPrediction.create({ ...p, version, live });
    n += 1;
  }
  return n;
};

/** How good the Brain's predictions have been, per kind, over the most recent scored ones. */
export const accuracy = async (kind, last = 20) => {
  const rows = await OpsPrediction.find({ kind, scoredAt: { $ne: null } }).sort({ scoredAt: -1 }).limit(last).lean();
  if (!rows.length) return { kind, n: 0, coverage: null, medianError: null, bias: null };
  const errs = rows.map((r) => Math.abs(r.error ?? 0)).sort((a, b) => a - b);
  const signed = rows.map((r) => r.error ?? 0);
  return {
    kind,
    n: rows.length,
    // Share of actual results that fell inside the predicted 80% range (well calibrated ≈ 0.8).
    coverage: rows.filter((r) => r.inRange).length / rows.length,
    medianError: errs[Math.floor(errs.length / 2)],
    // Positive: the Brain predicts too low; negative: too high.
    bias: signed.reduce((t, e) => t + e, 0) / signed.length,
  };
};
