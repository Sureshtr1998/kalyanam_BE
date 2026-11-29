import { beforeEach, describe, expect, it } from "vitest";
import { bayesLine, gammaMean, gammaPosterior, median, quantile, rng } from "../src/ops/brain/stats.js";
import { ADS, fitResponse, judgeLanguage, nextMemberCost, optimalRatio, planBudgets, toDecisions, toPredictions } from "../src/ops/brain/adsBrain.js";
import { organicPosteriors, pickOrganicIdeas } from "../src/ops/brain/organicBrain.js";
import { clickCurve, seoCandidates } from "../src/ops/brain/seoBrain.js";
import { memberValue, sourceOf } from "../src/ops/brain/ledger.js";
import { AdSnapshot, OpsConfig } from "../src/ops/models.js";
import { createUser, tokenFor, api } from "./helpers.js";
import dbConnect from "../src/utils/dbConnect.js";

const DAY = 86400000;
const params = { margin: 0.9, adsModelVar: 0.03, adsBetaPrior: 0.7, seoImprPerDemand: 20, seoConversion: 0.02 };
const flat = (n, spend, paid) => Array.from({ length: n }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, spend, paid }));
const unit = (over = {}) => ({ id: "c1", name: "SRK | Kannada", language: "Kannada", level: "campaign", dailyBudget: 1000, lastChangeAt: new Date(Date.now() - 30 * DAY), ...over });

describe("Brain math", () => {
  it("draws repeatably from a seed and summarises draws", () => {
    const a = rng(5);
    const b = rng(5);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(median([3, 1, 2])).toBe(2);
    expect(quantile([0, 10], 0.1)).toBeCloseTo(1);
  });

  it("a Bayesian line stays at its prior without data and follows strong data", () => {
    const none = bayesLine({ xs: [], ys: [], vars: [], prior: { mean: [1, 0.7], sd: [1, 0.2] } });
    expect(none.mean[1]).toBeCloseTo(0.7);
    const xs = [-0.5, -0.25, 0, 0.25, 0.5];
    const strong = bayesLine({ xs, ys: xs.map((x) => 2 + 0.4 * x), vars: xs.map(() => 0.0001), prior: { mean: [0, 0.7], sd: [1, 0.2] } });
    expect(strong.mean[0]).toBeCloseTo(2, 2);
    expect(strong.mean[1]).toBeCloseTo(0.4, 2);
  });

  it("a Gamma posterior shrinks a small sample toward the prior", () => {
    expect(gammaMean(gammaPosterior({ count: 0, exposure: 0, priorMean: 0.5, strength: 2 }))).toBeCloseTo(0.5);
    expect(gammaMean(gammaPosterior({ count: 10, exposure: 2, priorMean: 0.5, strength: 2 }))).toBeCloseTo(2.75);
  });
});

describe("Brain: Meta ad budgets", () => {
  it("knows what the next member costs and where the budget should go", () => {
    // 10 members a day at ₹1,000: average ₹100, next member ₹100 / 0.7 ≈ ₹143.
    expect(nextMemberCost(Math.log(10), 0.7, 1000)).toBeCloseTo(142.86, 1);
    // The next member may cost ₹143 → stay; ₹256 → spend more; ₹80 → spend less.
    expect(optimalRatio(Math.log(10), 0.7, 1000, 142.86)).toBeCloseTo(1, 2);
    expect(optimalRatio(Math.log(10), 0.7, 1000, 256)).toBeGreaterThan(1);
    expect(optimalRatio(Math.log(10), 0.7, 1000, 80)).toBeLessThan(1);
  });

  it("fits on weekly blocks, leaving out the 2 newest days that Meta still fills in", () => {
    const days = [...flat(40, 1000, 10), { spend: 1000, paid: 0 }, { spend: 1000, paid: 0 }];
    const f = fitResponse({ days, calib: 1, params });
    // 40 settled days: five full weeks and one of 5 days.
    expect(f.blocks).toHaveLength(6);
    expect(f.membersPerDay).toBeGreaterThan(9);
    expect(f.membersPerDay).toBeLessThan(11);
  });

  it("raises a cheap language by at most 15%, cuts an expensive one, holds one that is about right", () => {
    const cheap = judgeLanguage({ unit: unit(), days: flat(42, 1000, 10), calib: 1, value: 285, params });
    expect(cheap.action).toBe("raise");
    expect(cheap.to).toBe(1150);
    // ₹1,000 for 2 members a day: ₹500 each, next one ~₹714, worth ₹285.
    const dear = judgeLanguage({ unit: unit(), days: flat(42, 1000, 2), calib: 1, value: 285, params });
    expect(dear.action).toBe("cut");
    expect(dear.to).toBe(850);
    // ₹1,000 for 5.6 a day: next member ≈ ₹255 ≈ what a member is worth × 0.9.
    const right = judgeLanguage({ unit: unit(), days: flat(42, 1000, 5.6), calib: 1, value: 285, params });
    expect(right.action).toBe("hold");
  });

  it("never goes under ₹500, waits on thin data, tired ads and recent changes", () => {
    const dear = judgeLanguage({ unit: unit({ dailyBudget: 550 }), days: flat(42, 550, 0.5), calib: 1, value: 285, params });
    expect(dear.action === "hold" || dear.to >= ADS.floor).toBe(true);
    expect(judgeLanguage({ unit: unit(), days: flat(42, 1000, 0.3), calib: 1, value: 285, params }).why).toMatch(/Too little data/);
    expect(judgeLanguage({ unit: unit({ frequency7: 3 }), days: flat(42, 1000, 10), calib: 1, value: 285, params }).why).toMatch(/fresh ads first/);
    expect(judgeLanguage({ unit: unit({ lastChangeAt: new Date(Date.now() - 2 * DAY) }), days: flat(42, 1000, 10), calib: 1, value: 285, params }).why).toMatch(/one change a week/);
  });

  it("plans cuts first, keeps raises under the ceiling, and writes a prediction for every language", () => {
    const views = [
      judgeLanguage({ unit: unit(), days: flat(42, 1000, 10), calib: 1, value: 285, params }),
      judgeLanguage({ unit: unit({ id: "c2", name: "SRK | Hindi", language: "Hindi" }), days: flat(42, 1000, 2), calib: 1, value: 285, params }),
      judgeLanguage({ unit: unit({ id: "c3", name: "SRK | Tamil", language: "Tamil" }), days: flat(42, 1000, 5.6), calib: 1, value: 285, params }),
    ];
    const plan = planBudgets({ views, ceiling: 3100, weeklyCapPct: 25 });
    expect(plan.changes.map((c) => [c.view.unit.language, c.kind, c.to]).slice(0, 2)).toEqual([
      ["Hindi", "cut", 850],
      ["Kannada", "raise", 1150],
    ]);
    // Tamil sits near its best budget but its curve is unsure: this week's one test step.
    expect(plan.changes.slice(2).map((c) => [c.view.unit.language, c.kind])).toEqual([["Tamil", "probe"]]);
    const decisions = toDecisions(plan);
    expect(decisions[0]).toMatchObject({ type: "ads.budget", unitId: "c2", payload: { from: 1000, to: 850, brain: true } });
    const preds = toPredictions(views, plan);
    expect(preds.map((p) => p.key)).toEqual(["Kannada", "Hindi", "Tamil"]);
    expect(preds[0].low).toBeLessThan(preds[0].value);
    expect(preds[0].high).toBeGreaterThan(preds[0].value);
    // No room under the ceiling: no raise.
    const tight = planBudgets({ views, ceiling: 2900, weeklyCapPct: 25 });
    expect(tight.changes.some((c) => c.kind === "raise")).toBe(false);
  });

  it("makes one test step a week for a language untouched for 3 weeks whose curve is unsure", () => {
    const v = judgeLanguage({ unit: unit(), days: flat(42, 1000, 5.6), calib: 1, value: 285, params });
    expect(v.probe).toBe(true);
    const plan = planBudgets({ views: [v], ceiling: 5000, weeklyCapPct: 25 });
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("probe");
    expect(Math.abs(plan.changes[0].to - 1000)).toBe(100);
  });
});

describe("Brain: organic ideas", () => {
  it("leans on ideas that brought sign-ups, keeps required ones, and doesn't repeat an idea in a week", () => {
    const posts = [
      ...Array.from({ length: 6 }, () => ({ idea: "why351", language: "Kannada", signups: 3 })),
      ...Array.from({ length: 6 }, () => ({ idea: "brand", language: "Kannada", signups: 0 })),
    ];
    const ideas = ["why351", "brand", "community", "pricing"];
    const posterior = organicPosteriors({ posts, ideas });
    expect(posterior("why351", "Kannada").shape / posterior("why351", "Kannada").rate).toBeGreaterThan(posterior("brand", "Kannada").shape / posterior("brand", "Kannada").rate);
    const picks = pickOrganicIdeas({ slots: [{ day: 0, language: "Kannada" }, { day: 1, language: "Kannada" }, { day: 2, language: "Kannada" }], ideas, required: ["pricing"], posterior });
    expect(picks.map((p) => p.idea)).toContain("pricing");
    expect(picks.map((p) => p.idea)).toContain("why351");
    expect(new Set(picks.map((p) => p.idea)).size).toBe(3);
    expect(picks.find((p) => p.idea === "why351").role).toBe("proven");
  });
});

describe("Brain: SEO openings", () => {
  it("learns click rates from our rows and ranks rewrites and new posts by expected sign-ups", () => {
    const queries = [
      { key: "kannada matrimony", clicks: 2, impressions: 400, position: 12 },
      { key: "brahmin matrimony", clicks: 30, impressions: 300, position: 3 },
    ];
    const curve = clickCurve(queries);
    expect(curve["1-3"]).toBeGreaterThan(curve["11-20"]);
    const { candidates } = seoCandidates({ queries, demand: [{ query: "matrimony for divorced people", score: 20 }, { query: "kannada matrimony", score: 10 }], params });
    expect(candidates.map((c) => c.query)).toEqual(["kannada matrimony", "matrimony for divorced people"]);
    expect(candidates[0]).toMatchObject({ kind: "rewrite" });
    expect(candidates[1]).toMatchObject({ kind: "new", expectedImpressions: 400 });
  });
});

describe("Brain: ledger", () => {
  it("credits each member to one source and values them by what they paid in 30 days, net", () => {
    expect(sourceOf({ basic: { referralId: "AB12345" }, acquisition: { utmMedium: "paid" } })).toBe("partner");
    expect(sourceOf({ acquisition: { utmMedium: "paid_social" } })).toBe("ads");
    expect(sourceOf({ acquisition: { utmMedium: "organic" } })).toBe("organic");
    expect(sourceOf({ acquisition: { utmMedium: "seo" } })).toBe("seo");
    expect(sourceOf({})).toBe("unknown");
    const joined = new Date("2026-11-01T00:00:00Z");
    const v = memberValue({
      createdAt: joined,
      transactions: [
        { amountPaid: 351, dateOfTrans: joined },
        { amountPaid: 99, dateOfTrans: new Date(joined.getTime() + 10 * DAY) },
        { amountPaid: 500, dateOfTrans: new Date(joined.getTime() + 40 * DAY) },
      ],
    });
    expect(v).toBeCloseTo((351 + 99) * (285 / 351), 5);
  });
});

describe("Brain: learning loop", () => {
  beforeEach(async () => {
    await dbConnect();
  });
  const seedCampaign = async (id, name, spend, paid, n = 42) => {
    const rows = Array.from({ length: n }, (_, i) => {
      const date = new Date(Date.now() - (n - i) * DAY).toISOString().slice(0, 10);
      return { level: "campaign", entityId: id, campaignId: id, name, date, spend, paid, dailyBudget: spend };
    });
    await AdSnapshot.insertMany(rows);
    await AdSnapshot.insertMany(rows.map((r) => ({ level: "account", entityId: `acct-${id}`, date: r.date, spend, paid, joined: paid })));
  };

  it("in shadow, predicts every language and changes nothing; live, it hands over its budget decisions", async () => {
    await seedCampaign("k1", "SRK | Kannada", 1000, 10);
    const { brainAdsPlan } = await import("../src/ops/brain/index.js");
    const { OpsPrediction } = await import("../src/ops/brain/store.js");
    const units = [{ id: "k1", name: "SRK | Kannada", language: "Kannada", level: "campaign", dailyBudget: 1000, lastChangeAt: new Date(Date.now() - 30 * DAY), days: [] }];
    const shadow = await brainAdsPlan({ units, structure: { adsets: [] }, calib: 1 });
    expect(shadow.live).toBe(false);
    expect(shadow.decisions[0]).toMatchObject({ payload: { from: 1000, to: 1150 } });
    expect(await OpsPrediction.countDocuments({ kind: "ads.language", key: "Kannada", live: false })).toBe(1);

    await OpsConfig.updateOne({ _id: "ops" }, { $set: { "brain.adsMode": "live", "modes.ads": "live" } }, { upsert: true });
    const live = await brainAdsPlan({ units, structure: { adsets: [{ campaignId: "k1", status: "ACTIVE", learning: "LEARNING" }] }, calib: 1 });
    expect(live.live).toBe(true);
    // Meta is learning one of its ad sets: nothing changes.
    expect(live.decisions).toHaveLength(0);
  });

  it("scores due predictions against what happened and re-tunes itself from the misses", async () => {
    await seedCampaign("k2", "SRK | Telugu", 1000, 6);
    const { OpsPrediction } = await import("../src/ops/brain/store.js");
    const { runBrainDaily } = await import("../src/ops/brain/index.js");
    const made = [];
    for (let w = 0; w < 9; w++) {
      const from = new Date(Date.now() - (30 - w) * DAY);
      made.push({
        kind: "ads.language",
        key: "Telugu",
        from,
        to: new Date(from.getTime() + 7 * DAY),
        dueAt: new Date(Date.now() - DAY),
        // Far too optimistic, with a narrow range: every result misses.
        value: 20,
        low: 18,
        high: 22,
        context: { entityId: "k2", action: "hold", budgetFrom: 1000, budgetTo: 1000 },
      });
    }
    await OpsPrediction.insertMany(made);
    const r = await runBrainDaily();
    expect(r.scored).toBe(9);
    const scored = await OpsPrediction.findOne({ key: "Telugu" }).lean();
    expect(scored.actual).toBeCloseTo(6, 5);
    expect(scored.inRange).toBe(false);
    // Ranges that miss get wider, and the margin gets more careful.
    const cfg = await OpsConfig.findById("ops").lean();
    expect(cfg.brain.params.adsModelVar).toBeGreaterThan(0.03);
    expect(cfg.brain.params.margin).toBeLessThan(0.9);
  });

  it("the weekly report goes to the owner's WhatsApp and the Brain page shows the state", async () => {
    const { runBrainWeekly } = await import("../src/ops/brain/index.js");
    const r = await runBrainWeekly();
    expect(r.promoted).toBe(false);
    const { OpsAction } = await import("../src/ops/models.js");
    const report = await OpsAction.findOne({ type: "brain.weekly" }).lean();
    expect(report).toMatchObject({ module: "brain", status: "info", payload: { whatsapp: true } });
    const admin = await createUser({ rest: { isAdmin: true } });
    const res = await api().get("/api/manage/ops/brain").set("x-auth-token", tokenFor(admin));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ adsMode: "shadow", version: "1.0" });
    expect(res.body.params.margin).toBeCloseTo(0.9);
  });
});
