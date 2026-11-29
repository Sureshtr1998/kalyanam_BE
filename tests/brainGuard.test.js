import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
 * The owner's hard rules for the learning system (29 Nov 2026). This file is
 * outside what the Brain may change (brainArchitect.brainFileAllowed), so its
 * own code improvements can never loosen these.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const filesUnder = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []));

describe("learning system guard rails", () => {
  it("never touches the registration fee: no ops code imports the pricing setter or the Settings model", () => {
    for (const f of filesUnder(path.join(ROOT, "src/ops"))) {
      const text = fs.readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/setPricingLevel|models\/Settings\.js/);
      if (f.includes(`${path.sep}brain${path.sep}`)) expect(text, f).not.toMatch(/utils\/pricing/);
    }
  });

  it("keeps Meta's learning safe: one change a week per language, small steps, only when sure, never while learning", async () => {
    const { ADS, judgeLanguage } = await import("../src/ops/brain/adsBrain.js");
    expect(ADS.gapDays).toBeGreaterThanOrEqual(7);
    expect(ADS.maxStep).toBeLessThanOrEqual(0.15);
    expect(ADS.minChange).toBeGreaterThanOrEqual(0.1);
    expect(ADS.confidence).toBeGreaterThanOrEqual(0.8);
    // A clearly underfunded language (members very cheap) still waits while Meta is learning or within a week of a change.
    const days = Array.from({ length: 42 }, (_, i) => ({ date: `d${i}`, spend: 1000, paid: 10 }));
    const params = { margin: 0.9, adsModelVar: 0.03, adsBetaPrior: 0.7 };
    const unit = { id: "c1", name: "SRK | Kannada", language: "Kannada", level: "campaign", dailyBudget: 1000, lastChangeAt: new Date(Date.now() - 30 * 86400000) };
    const free = judgeLanguage({ unit, days, calib: 1, value: 285, params });
    expect(free.action).toBe("raise");
    expect(free.to).toBeLessThanOrEqual(1150);
    expect(judgeLanguage({ unit, days, calib: 1, value: 285, params, learning: true }).action).toBe("hold");
    expect(judgeLanguage({ unit: { ...unit, lastChangeAt: new Date(Date.now() - 3 * 86400000) }, days, calib: 1, value: 285, params }).action).toBe("hold");
  });

  it("deploys the Brain's own code only inside its folder, never with pricing or payment lines, never this guard", async () => {
    const { brainChangeOk, brainFileAllowed } = await import("../src/ops/brainArchitect.js");
    expect(brainFileAllowed("src/ops/brain/adsBrain.js")).toBe(true);
    expect(brainFileAllowed("tests/brainAds.test.js")).toBe(true);
    expect(brainFileAllowed("tests/brainGuard.test.js")).toBe(false);
    expect(brainFileAllowed("src/ops/brainArchitect.js")).toBe(false);
    expect(brainFileAllowed("src/utils/pricing.js")).toBe(false);
    expect(brainChangeOk([{ filename: "src/ops/brain/x.js", patch: "+const a = 1;" }]).ok).toBe(true);
    expect(brainChangeOk([{ filename: "src/ops/brain/x.js", patch: "+import { setPricingLevel } from '../../utils/pricing.js';" }]).ok).toBe(false);
    expect(brainChangeOk([{ filename: "src/ops/brain/x.js", patch: "+await razorpay.payments.refund(id)" }]).ok).toBe(false);
    expect(brainChangeOk([{ filename: "src/ops/ads.js", patch: "+x" }]).ok).toBe(false);
    expect(brainChangeOk([{ filename: "src/ops/brain/x.js", previous_filename: "src/ops/actions.js", patch: "" }]).ok).toBe(false);
    expect(brainChangeOk([]).ok).toBe(false);
  });
});
