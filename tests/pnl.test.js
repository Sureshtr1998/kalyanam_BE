import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import razorpay from "../src/config/razorpay.js";
import upStash from "../src/config/upStash.js";
import { fyMonths, fyOf } from "../src/routes/auth/pnl.js";
import { api, createUser, tokenFor } from "./helpers.js";

const month = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(0, 7);

describe("P&L helpers", () => {
  it("knows the Indian financial year", () => {
    expect(fyOf(Date.parse("2026-03-31T19:00:00Z"))).toBe(2026); // 1 Apr 2026 in IST
    expect(fyOf(Date.parse("2026-03-31T10:00:00Z"))).toBe(2025);
  });

  it("lists only the months that have started, in IST", () => {
    const months = fyMonths(2026, Date.parse("2026-06-10T00:00:00Z"));
    expect(months.map((m) => m.month)).toEqual(["2026-04", "2026-05", "2026-06"]);
    expect(months[0].from.toISOString()).toBe("2026-03-31T18:30:00.000Z");
    expect(months.at(-1).current).toBe(true);
  });
});

describe("GET /manage/pnl", () => {
  const realAll = razorpay.payments.all;
  beforeEach(async () => {
    delete process.env.META_ADS_TOKEN;
    await upStash.del?.(`pnl:rzp:v1:${month()}`);
  });
  afterEach(() => {
    razorpay.payments.all = realAll;
  });

  it("adds income, refunds, Razorpay fees, commissions and entered expenses for this month", async () => {
    razorpay.payments.all = vi.fn(async () => ({ items: [{ fee: 2360, tax: 360 }, { fee: 0 }] }));
    const admin = await createUser({ rest: { isAdmin: true } });
    const now = new Date();
    await createUser({
      basic: { referralId: "REF1" },
      rest: {
        commission: 150,
        transactions: [
          { note: "Registration", amountPaid: 1000, amountRefunded: 200, refundedAt: now, referralRefunded: 50, dateOfTrans: now },
          { note: "Interest Purchase", amountPaid: 500, dateOfTrans: now },
        ],
      },
    });
    const token = tokenFor(admin);
    const added = await api()
      .post("/api/manage/pnl/expenses")
      .set("x-auth-token", token)
      .send({ label: "Vercel Pro", amount: 1770, gst: 270, date: now.toISOString(), monthly: true });
    expect(added.status).toBe(200);

    const res = await api().get("/api/manage/pnl").set("x-auth-token", token);
    expect(res.status).toBe(200);
    expect(res.body.sources.razorpay.status).toBe("live");
    expect(res.body.sources.meta.status).toBe("not_configured");
    const row = res.body.rows.find((r) => r.month === month());
    expect(row).toMatchObject({
      income: { registration: 1000, credits: 500 },
      payments: 2,
      refunds: 200,
      rewards: 50,
      referred: 1,
      costs: { razorpay: 20, razorpayGst: 3.6, ads: 0, commission: 150, other: 1770, otherGst: 270 },
    });
    expect(res.body.expenses).toHaveLength(1);
  });

  it("estimates Razorpay fees when Razorpay can't be reached", async () => {
    razorpay.payments.all = vi.fn(async () => {
      throw { error: { description: "Authentication failed" } };
    });
    const admin = await createUser({ rest: { isAdmin: true } });
    await createUser({ rest: { transactions: [{ note: "Registration", amountPaid: 1000, dateOfTrans: new Date() }] } });
    const res = await api().get("/api/manage/pnl").set("x-auth-token", tokenFor(admin));
    expect(res.body.sources.razorpay).toMatchObject({ status: "estimated", error: "Authentication failed" });
    const row = res.body.rows.find((r) => r.month === month());
    expect(row.costs.razorpay).toBeCloseTo(20);
    expect(row.costs.razorpayGst).toBeCloseTo(3.6);
  });

  it("is admin only", async () => {
    const member = await createUser();
    const res = await api().get("/api/manage/pnl").set("x-auth-token", tokenFor(member));
    expect(res.status).toBe(404);
  });

  it("rejects an expense without an amount", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const res = await api().post("/api/manage/pnl/expenses").set("x-auth-token", tokenFor(admin)).send({ label: "Domain", date: new Date() });
    expect(res.status).toBe(400);
  });
});
