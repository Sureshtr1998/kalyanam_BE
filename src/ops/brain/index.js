import { OpsAction, OpsPost, getConfig } from "../models.js";
import { notice } from "../actions.js";
import { ADS, judgeLanguage, planBudgets, toDecisions, toPredictions } from "./adsBrain.js";
import { organicPosteriors, pickOrganicIdeas } from "./organicBrain.js";
import { candidateLines, seoCandidates } from "./seoBrain.js";
import { adMemberValue, campaignDays, postSignups } from "./ledger.js";
import { IGNORE_DEFAULT, OpsPrediction, accuracy, brainState, ignoredRanges, isIgnored, recordPredictions, saveBrain } from "./store.js";
import { scoreDue, selfTune, weeklyFindings } from "./learner.js";

/*
 * The Brain: one learning system over Meta ads, organic posts and SEO.
 *
 *   Ledger    → what each channel really brought (our database, real value)
 *   Models    → what works, with how sure we are (adsBrain, organicBrain, seoBrain)
 *   Deciders  → each decision is written down as a prediction first (store.js)
 *   Learner   → scores predictions, re-tunes itself, finds problems (learner.js)
 *   Architect → monthly, writes better Brain code; it goes live only after the
 *               tests pass, and undoes itself if results get worse
 *               (../brainArchitect.js, outside this folder on purpose)
 *
 * Other modules load this file with a dynamic import inside try/catch, so a
 * fault in the Brain can never stop ads, posts, replies or payments.
 */

const DAY = 86400000;
const money = (n) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/* ------------------------------ Meta ads ------------------------------ */

/**
 * The Brain's budget plan for this week. In shadow mode it only predicts and
 * notes what it would do; live, its decisions replace the rule engine's
 * budget moves, cuts and raises (alarms, brakes and ad batches stay as they are).
 * @param {{ units: object[], structure: { adsets: object[] }, calib: number, increasedThisWeek?: number, now?: number }} p
 */
export const brainAdsPlan = async ({ units, structure, calib, increasedThisWeek = 0, now = Date.now() }) => {
  const state = await brainState();
  const { config, params } = state;
  const { value, basis } = await adMemberValue(now);
  const languages = units.filter((u) => u.level === "campaign" && u.language !== "English");
  const views = [];
  for (const u of languages) {
    const days = await campaignDays(u.id, { days: ADS.lookbackDays });
    const learning = (structure?.adsets ?? []).some((s) => s.campaignId === u.id && s.status === "ACTIVE" && s.learning === "LEARNING");
    const frequency7 = u.days?.at(-1)?.frequency7 ?? 0;
    views.push(judgeLanguage({ unit: { ...u, frequency7 }, days, calib: u.calib ?? calib, value, params, learning, now, seed: Math.floor(now / DAY) }));
  }
  // The come-back campaign joins once its 14-day test proved it (adsComeback.js), within its own range.
  const cb = config.ads?.comeback;
  const cbCampaign = cb?.state === "proven" ? (structure?.campaigns ?? []).find((c) => c.id === cb.campaignId && c.status === "ACTIVE") : null;
  if (cbCampaign) {
    const lastChange = await OpsAction.findOne({ type: "ads.budget", status: "done", "payload.entityId": cbCampaign.id }).sort({ ranAt: -1 }).select("ranAt").lean();
    const cbDays = await campaignDays(cbCampaign.id, { days: ADS.lookbackDays });
    const cbLearning = (structure?.adsets ?? []).some((s) => s.campaignId === cbCampaign.id && s.status === "ACTIVE" && s.learning === "LEARNING");
    views.push(
      judgeLanguage({
        unit: { id: cbCampaign.id, name: cbCampaign.name, language: "Come back", level: "campaign", dailyBudget: cbCampaign.dailyBudget ?? cb.budget, lastChangeAt: lastChange?.ranAt ?? cb.provenAt ?? cb.launchedAt, floor: 300, cap: 1500 },
        days: cbDays,
        calib,
        value,
        params,
        learning: cbLearning,
        now,
        seed: Math.floor(now / DAY) + 1,
      })
    );
  }
  const plan = planBudgets({ views, ceiling: config.limits.maxDailySpend, weeklyCapPct: config.limits.maxWeeklyIncreasePct, increasedThisWeek, now });
  const live = state.adsMode === "live" && config.modes.ads === "live";
  await recordPredictions(toPredictions(views, plan, now), { version: state.version, live });
  await saveBrain({
    adsShadowSince: state.adsShadowSince ?? new Date(now),
    "models.ads": {
      at: new Date(now),
      value,
      valueBasis: basis,
      margin: params.margin,
      languages: views.map((v) => ({
        name: v.unit.name,
        budget: v.budget,
        action: plan.changes.find((c) => c.view === v)?.kind ?? "hold",
        to: plan.changes.find((c) => c.view === v)?.to ?? v.budget,
        nextCost: v.nextCost ?? null,
        best: v.want ?? null,
        sure: v.want != null ? Math.max(v.pUp, v.pDown) : null,
        bend: v.beta ?? null,
        bendSd: v.betaSd ?? null,
        learning: v.learning,
        why: v.why,
      })),
    },
  });
  return { live, decisions: toDecisions(plan), plan };
};

/* ---------------------------- organic posts ---------------------------- */

/**
 * The idea for each free evening next week, chosen by what has brought
 * sign-ups (with room for tests).
 * @param {{ slots: Array<{ day: number, language: string }>, ideas: string[], required?: string[], now?: number }} p
 */
export const brainOrganicPicks = async ({ slots, ideas, required = [], now = Date.now() }) => {
  const posts = await OpsPost.find({
    code: { $ne: null },
    idea: { $ne: null },
    status: "published",
    publishAt: { $gte: new Date(now - 120 * DAY), $lte: new Date(now - 7 * DAY) },
  })
    .select("code idea language publishAt")
    .lean();
  const ignore = await ignoredRanges();
  const withSignups = [];
  for (const p of posts.filter((x) => !isIgnored(x.publishAt, ignore))) withSignups.push({ ...p, signups: await postSignups(p.code, p.publishAt, new Date(p.publishAt.getTime() + 7 * DAY)) });
  const posterior = organicPosteriors({ posts: withSignups, ideas });
  const picks = pickOrganicIdeas({ slots, ideas, required, posterior, seed: Math.floor(now / DAY) });
  await saveBrain({ "models.organic": { at: new Date(now), learnedFrom: withSignups.length, signups: withSignups.reduce((t, p) => t + p.signups, 0), picks } });
  return picks;
};

/** Writes each new post's expected sign-ups down, to be checked a week after it goes out. */
export const recordOrganicPredictions = async (posts, picks) => {
  const state = await brainState();
  return recordPredictions(
    posts.map((p) => {
      const pick = picks?.find((x) => x.idea === p.idea && x.language === p.language);
      const expected = pick?.expected ?? 0.3;
      const from = new Date(p.publishAt);
      const to = new Date(from.getTime() + 7 * DAY);
      return {
        kind: "organic.post",
        key: p.code,
        label: `${p.language} post: ${p.idea ?? p.topic}`,
        from,
        to,
        dueAt: new Date(to.getTime() + DAY),
        value: expected,
        low: 0,
        // 80% range of a Poisson count around the expectation.
        high: Math.max(1, Math.ceil(expected + 1.3 * Math.sqrt(expected) + 0.5)),
        unit: "sign-ups/7d",
        context: { idea: p.idea, language: p.language, role: pick?.role ?? "unplanned" },
      };
    }),
    { version: state.version, live: true }
  );
};

/* --------------------------------- SEO --------------------------------- */

/** Ranked SEO openings with expected sign-ups, as lines for the weekly writer. */
export const brainSeoCandidates = async (data) => {
  const { params } = await brainState();
  const { curve, candidates } = seoCandidates({ queries: data.queries ?? [], demand: (data.demand ?? []).map((d) => ({ query: d.query, score: d.score })), params });
  await saveBrain({ "models.seo": { at: new Date(), curve, conversion: params.seoConversion, imprPerDemand: params.seoImprPerDemand, top: candidates.slice(0, 12) } });
  return { lines: candidateLines(candidates), candidates };
};

/** Writes down what the week's SEO change should bring, checked 8 weeks later. */
export const recordSeoPrediction = async ({ targetQuery, kind, candidates, now = Date.now() }) => {
  if (!targetQuery) return 0;
  const state = await brainState();
  const c = candidates.find((x) => x.query.toLowerCase() === String(targetQuery).toLowerCase());
  const isNew = (kind ?? c?.kind) === "new";
  const value = isNew ? c?.expectedImpressions ?? state.params.seoImprPerDemand * 5 : Math.max(1, c?.expectedClicks ?? 3);
  return recordPredictions(
    [
      {
        kind: "seo.change",
        key: String(targetQuery).toLowerCase(),
        label: `${isNew ? "New post" : "Rewrite"} for "${targetQuery}"`,
        from: new Date(now + 28 * DAY),
        to: new Date(now + 56 * DAY),
        dueAt: new Date(now + 59 * DAY),
        value,
        low: value * 0.3,
        high: value * 2.5,
        unit: isNew ? "impressions/28d" : "clicks/28d",
        context: { kind: isNew ? "new" : "rewrite", demand: c?.demand ?? 0, expectedSignups: c?.expectedSignups ?? null },
      },
    ],
    { version: state.version, live: true }
  );
};

/* ------------------------------- the jobs ------------------------------- */

/** Daily: score what's due, then re-tune the Brain's own numbers. */
export const runBrainDaily = async (now = Date.now()) => {
  const scored = await scoreDue(now);
  const tuned = await selfTune(now);
  await saveBrain({ lastDaily: { at: new Date(now), scored, tuned: tuned.notes } });
  return { scored, tuned: tuned.notes };
};

/**
 * Mondays after the plans: the week's findings, the shadow → live check for
 * ads budgets, and one WhatsApp digest for the owner.
 */
export const runBrainWeekly = async (now = Date.now()) => {
  const state = await brainState();
  const { value } = await adMemberValue(now);
  const { findings, money: perLanguage } = await weeklyFindings({ value, now });
  const ads = await accuracy("ads.language", 16);

  // Ads budgets go live once the Brain's own predictions have proven honest for 2+ weeks.
  let promoted = false;
  if (state.adsMode !== "live" && state.adsShadowSince && now - state.adsShadowSince.getTime() >= 14 * DAY && ads.n >= 8 && ads.coverage >= 0.6 && ads.medianError <= 0.35) {
    await saveBrain({ adsMode: "live", adsLiveSince: new Date(now) });
    promoted = true;
    await notice("brain", {
      type: "brain.ads_live",
      priority: "normal",
      title: "The learning system now sets the ad budgets",
      reason: `For ${Math.round((now - state.adsShadowSince.getTime()) / DAY)} days it predicted each language's members without acting: ${Math.round(ads.coverage * 100)}% of results fell inside its ranges, typical miss ${Math.round(ads.medianError * 100)}%. From the next Monday it moves budgets itself (one step a week per language at most, never while Meta is learning).`,
      effect: "Every change still has 24 hours' notice and Undo. If results get worse it learns from it; you don't need to do anything.",
      payload: { dedupeKey: "brain.ads_live", whatsapp: true },
    });
  }

  const spend = perLanguage.reduce((t, m) => t + m.spend, 0);
  const members = perLanguage.reduce((t, m) => t + m.members, 0);
  const lines = [
    members ? `Ads, 14 days: ${money(spend)} for ~${Math.round(members)} real members (${money(spend / members)} each; worth ${money(value)}).` : null,
    ...findings.filter((f) => f.severity === "money" || f.severity === "gap").map((f) => f.text),
    state.raw.lastDaily?.tuned?.length ? `It re-tuned itself: ${state.raw.lastDaily.tuned.join("; ")}.` : null,
    promoted ? "Ad budgets are now set by the learning system." : state.adsMode !== "live" ? `Ad budgets: still learning in the background (${ads.n} predictions checked so far).` : null,
  ].filter(Boolean);
  await saveBrain({ lastWeekly: { at: new Date(now), findings, accuracy: ads } });
  await notice("brain", {
    type: "brain.weekly",
    priority: "normal",
    title: "Weekly learning report",
    reason: lines.join(" ").slice(0, 900) || "Nothing new this week.",
    effect: "Report only. The Brain acts on its own within its limits; details in Agent → Learning.",
    payload: { dedupeKey: `brain.weekly:${new Date(now).toISOString().slice(0, 10)}`, whatsapp: true, whatsappKey: `brain.weekly:${new Date(now).toISOString().slice(0, 10)}` },
  });
  return { findings: findings.length, promoted, accuracy: ads };
};

/** Everything the Brain page shows. */
export const brainOverview = async () => {
  const state = await brainState();
  const [ads, organic, seo, recent] = await Promise.all([
    accuracy("ads.language", 20),
    accuracy("organic.post", 20),
    accuracy("seo.change", 20),
    OpsPrediction.find({}).sort({ madeAt: -1 }).limit(30).lean(),
  ]);
  const config = await getConfig();
  return {
    version: state.version,
    adsMode: state.adsMode,
    adsShadowSince: state.adsShadowSince,
    adsLiveSince: state.raw.adsLiveSince ?? null,
    params: state.params,
    paramHistory: (state.raw.paramHistory ?? []).slice(0, 10),
    models: state.raw.models ?? {},
    accuracy: { ads, organic, seo },
    lastWeekly: state.raw.lastWeekly ?? null,
    lastDaily: state.raw.lastDaily ?? null,
    architect: state.raw.architect ?? null,
    versions: (state.raw.versions ?? []).slice(0, 10),
    predictions: recent,
    modes: { ads: config.modes.ads, brain: config.modes.brain ?? "live" },
  };
};

/**
 * Once (owner, 3 Dec 2026): forget what the Brain worked out from the bad week of
 * 23–29 Nov. The budget predictions made on 30 Nov from it are deleted, the ignore
 * list is stored, and the two-week trial before ad budgets can go live starts again.
 */
export const forgetBadWeek = async (now = Date.now()) => {
  const state = await brainState();
  const { deletedCount } = await OpsPrediction.deleteMany({ kind: "ads.language", scoredAt: null, madeAt: { $lt: new Date(now) } });
  await saveBrain({
    ignore: state.raw.ignore ?? IGNORE_DEFAULT,
    ...(state.adsMode !== "live" ? { adsShadowSince: new Date(now) } : {}),
  });
  return { deleted: deletedCount };
};
