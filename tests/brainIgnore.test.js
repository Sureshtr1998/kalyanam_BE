import { beforeEach, describe, expect, it } from "vitest";
import dbConnect from "../src/utils/dbConnect.js";
import { AdSnapshot, OpsConfig } from "../src/ops/models.js";
import { OpsPrediction, isIgnored, overlapsIgnored } from "../src/ops/brain/store.js";
import { campaignDays } from "../src/ops/brain/ledger.js";
import { scoreDue } from "../src/ops/brain/learner.js";
import { forgetBadWeek } from "../src/ops/brain/index.js";

const WEEK = [{ from: "2026-11-23", to: "2026-11-29" }];

beforeEach(async () => {
  await dbConnect();
  await Promise.all([AdSnapshot.deleteMany({}), OpsConfig.deleteMany({}), OpsPrediction.deleteMany({})]);
});

describe("Learning system ignores the owner's bad week (23–29 Nov 2026)", () => {
  it("knows which days and windows are ignored", () => {
    expect(isIgnored("2026-11-23", WEEK)).toBe(true);
    expect(isIgnored("2026-11-29", WEEK)).toBe(true);
    expect(isIgnored("2026-11-30", WEEK)).toBe(false);
    expect(isIgnored("2026-11-22", WEEK)).toBe(false);
    expect(overlapsIgnored("2026-11-28", "2026-12-02", WEEK)).toBe(true);
    expect(overlapsIgnored("2026-11-30", "2026-12-07", WEEK)).toBe(false);
  });

  it("leaves that week out of the ad data it fits on", async () => {
    const rows = ["2026-11-20", "2026-11-25", "2026-11-29", "2026-11-30", "2026-12-01"].map((date) => ({ date, level: "campaign", entityId: "c_hi", spend: 1000, paid: 3 }));
    await AdSnapshot.insertMany(rows);
    const days = await campaignDays("c_hi", { days: 20, until: "2026-12-01" });
    expect(days.map((d) => d.date)).toEqual(["2026-11-20", "2026-11-30", "2026-12-01"]);
  });

  it("drops results measured over that week instead of scoring them", async () => {
    await OpsPrediction.create({ kind: "ads.language", key: "Hindi", value: 5, from: new Date("2026-11-25T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z"), dueAt: new Date("2026-12-02T00:00:00Z") });
    await scoreDue(Date.parse("2026-12-03T00:00:00Z"));
    expect(await OpsPrediction.countDocuments()).toBe(0);
  });

  it("once: deletes the budget predictions made from it and restarts the trial", async () => {
    await OpsConfig.create({ _id: "ops", brain: { adsMode: "shadow", adsShadowSince: new Date("2026-11-30T04:01:00Z") } });
    await OpsPrediction.create({ kind: "ads.language", key: "Telugu", value: 4, madeAt: new Date("2026-11-30T04:01:00Z"), from: new Date("2026-12-02T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z"), dueAt: new Date("2026-12-12T00:00:00Z") });
    await OpsPrediction.create({ kind: "organic.post", key: "en1130i", value: 1, from: new Date("2026-11-30T00:00:00Z"), to: new Date("2026-12-07T00:00:00Z"), dueAt: new Date("2026-12-07T00:00:00Z") });
    const now = Date.parse("2026-12-03T05:00:00Z");
    expect((await forgetBadWeek(now)).deleted).toBe(1);
    expect(await OpsPrediction.countDocuments({ kind: "organic.post" })).toBe(1);
    const brain = (await OpsConfig.findById("ops").lean()).brain;
    expect(brain.adsShadowSince.getTime()).toBe(now);
    expect(brain.ignore).toEqual([expect.objectContaining({ from: "2026-11-23", to: "2026-11-29" })]);
  });
});
