import { Router } from "express";
import mongoose from "mongoose";
import { adminOnly, staffAuth } from "../../middleware/auth.js";
import upStash from "../../config/upStash.js";
import razorpay from "../../config/razorpay.js";
import User from "../../models/User.js";
import Broker from "../../models/Broker.js";
import Expense from "../../models/Expense.js";
import { OpsUsage } from "../../ops/models.js";
import { inrRate } from "../../ops/claude.js";
import dbConnect from "../../utils/dbConnect.js";
import { COMMISSION_OF } from "../../utils/pricing.js";
import { REVENUE_TYPE } from "./manage.js";
import { accountId, graphGet } from "./adSpend.js";

/*
 * Profit & loss for the admin Settings tab, month by month over an Indian
 * financial year (April–March, IST).
 *
 *  Income   member payments (by type) and partner fees, from our database.
 *  Less     refunds (in the month they were refunded) and refer & earn rewards.
 *  Costs    Razorpay fees + their GST (read from Razorpay per payment),
 *           Meta ad spend (Marketing API) + the 18% GST Meta bills on top,
 *           partner commissions (owed when the referred member joins),
 *           the Ops agent's Claude usage, and expenses an admin enters.
 *
 * The business is a proprietorship without GST today, so every GST paid is a
 * cost. The GST numbers are returned separately so the page can show what
 * changes after registering.
 */

const router = Router();
router.use("/manage/pnl", staffAuth, adminOnly);

const TZ = "Asia/Kolkata";
const IST = 330 * 60000;
// GST Meta adds to Indian ad accounts' spend (insights report spend before tax).
export const META_GST = 0.18;
// Used only when Razorpay can't be reached: its standard 2% plus 18% GST on the fee.
const RZP_FEE_ESTIMATE = 0.02;

/** Financial year that contains `now` (2026 → FY 2026–27). */
export const fyOf = (now = Date.now()) => {
  const local = new Date(now + IST);
  return local.getUTCMonth() >= 3 ? local.getUTCFullYear() : local.getUTCFullYear() - 1;
};

/** The FY's months that have started, each with its IST start and end. */
export const fyMonths = (fy, now = Date.now()) => {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const y = fy + Math.floor((3 + i) / 12);
    const m = (3 + i) % 12;
    const from = Date.UTC(y, m, 1) - IST;
    if (from > now) break;
    const to = Date.UTC(y, m + 1, 1) - IST;
    out.push({ month: `${y}-${String(m + 1).padStart(2, "0")}`, from: new Date(from), to: new Date(to), current: to > now });
  }
  return out;
};

const monthOf = (field) => ({ $dateToString: { format: "%Y-%m", date: field, timezone: TZ } });

/** Money in from members and partners, grouped by month (and type for members). */
const income = async (from, to) => {
  const paidIn = { "transactions.dateOfTrans": { $gte: from, $lt: to } };
  const refundDate = { $ifNull: ["$transactions.refundedAt", "$transactions.dateOfTrans"] };
  const refundedIn = { $expr: { $and: [{ $gt: ["$transactions.amountRefunded", 0] }, { $gte: [refundDate, from] }, { $lt: [refundDate, to] }] } };
  const refunds = [
    { $unwind: "$transactions" },
    { $match: refundedIn },
    { $group: { _id: monthOf(refundDate), refunded: { $sum: "$transactions.amountRefunded" } } },
  ];
  const [members, partners, memberRefunds, partnerRefunds] = await Promise.all([
    User.aggregate([
      { $unwind: "$transactions" },
      { $match: paidIn },
      {
        $group: {
          _id: { month: monthOf("$transactions.dateOfTrans"), type: REVENUE_TYPE },
          gross: { $sum: { $ifNull: ["$transactions.amountPaid", 0] } },
          rewards: { $sum: { $ifNull: ["$transactions.referralRefunded", 0] } },
          n: { $sum: { $cond: [{ $gt: ["$transactions.amountPaid", 0] }, 1, 0] } },
        },
      },
    ]),
    Broker.aggregate([
      { $unwind: "$transactions" },
      { $match: paidIn },
      {
        $group: {
          _id: monthOf("$transactions.dateOfTrans"),
          gross: { $sum: { $ifNull: ["$transactions.amountPaid", 0] } },
          n: { $sum: { $cond: [{ $gt: ["$transactions.amountPaid", 0] }, 1, 0] } },
        },
      },
    ]),
    User.aggregate(refunds),
    Broker.aggregate(refunds),
  ]);
  return { members, partners, refunds: [...memberRefunds, ...partnerRefunds] };
};

/** Partner commission owed for members who joined with a partner's code, by join month. */
const commissions = (from, to) =>
  User.aggregate([
    { $match: { createdAt: { $gte: from, $lt: to }, "basic.referralId": { $exists: true, $nin: ["", null] } } },
    { $group: { _id: monthOf("$createdAt"), amount: { $sum: COMMISSION_OF }, n: { $sum: 1 } } },
  ]);

/** What the Ops agent's Claude calls cost, by month (USD). */
const aiCosts = (from, to) =>
  OpsUsage.aggregate([{ $match: { at: { $gte: from, $lt: to } } }, { $group: { _id: monthOf("$at"), usd: { $sum: "$usd" } } }]);

/**
 * Razorpay's fee and the GST on it for every payment created in one month,
 * in rupees. Closed months are cached for a week, the current one for 30 minutes.
 */
const razorpayMonth = async ({ month, from, to, current }) => {
  const key = `pnl:rzp:v1:${month}`;
  const cached = await upStash.get(key).catch(() => null);
  if (cached) return cached;
  let fee = 0;
  let tax = 0;
  let n = 0;
  for (let skip = 0; skip < 5000; skip += 100) {
    const page = await razorpay.payments.all({
      from: Math.floor(from.getTime() / 1000),
      to: Math.floor(to.getTime() / 1000) - 1,
      count: 100,
      skip,
    });
    for (const p of page.items ?? []) {
      if (!p.fee) continue;
      fee += p.fee;
      tax += p.tax ?? 0;
      n++;
    }
    if ((page.items?.length ?? 0) < 100) break;
  }
  // Razorpay reports paise; `fee` already includes `tax`.
  const out = { fees: (fee - tax) / 100, gst: tax / 100, payments: n };
  await upStash.set(key, out, { ex: current ? 1800 : 7 * 86400 }).catch(() => {});
  return out;
};

/** Meta ad spend per month of the FY (before GST). Cached for 30 minutes. */
const metaSpend = async (fy, months) => {
  if (!process.env.META_ADS_TOKEN || !accountId()) return { status: "not_configured", byMonth: {} };
  const key = `pnl:meta:v1:${fy}`;
  const cached = await upStash.get(key).catch(() => null);
  if (cached) return cached;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const since = `${months[0].month}-01`;
  const last = months.at(-1);
  const lastDay = new Date(last.to.getTime() - 1 + IST).toISOString().slice(0, 10);
  const insights = await graphGet(`${accountId()}/insights`, {
    level: "account",
    fields: "spend",
    time_range: { since, until: lastDay < today ? lastDay : today },
    time_increment: "monthly",
    limit: 100,
  });
  const byMonth = {};
  for (const row of insights.data ?? []) byMonth[row.date_start.slice(0, 7)] = Number(row.spend) || 0;
  const out = { status: "live", byMonth };
  await upStash.set(key, out, { ex: 1800 }).catch(() => {});
  return out;
};

/** Each expense's charge in each month (monthly ones repeat until stopped). */
const expensesByMonth = (expenses, months) => {
  const map = {};
  for (const m of months) {
    let amount = 0;
    let gst = 0;
    const items = [];
    for (const e of expenses) {
      const starts = e.date.getTime();
      const applies = e.monthly
        ? starts < m.to.getTime() && (!e.endedAt || e.endedAt.getTime() >= m.from.getTime())
        : starts >= m.from.getTime() && starts < m.to.getTime();
      if (!applies) continue;
      amount += e.amount;
      gst += e.gst ?? 0;
      items.push({ label: e.label, amount: e.amount });
    }
    map[m.month] = { amount, gst, items };
  }
  return map;
};

const reason = (err) => String(err?.error?.description || err?.message || err || "unknown error").slice(0, 200);

router.get("/manage/pnl", async (req, res) => {
  try {
    await dbConnect();
    const currentFy = fyOf();
    const fy = Number.parseInt(String(req.query.fy ?? currentFy), 10);
    if (!Number.isInteger(fy) || fy < 2024 || fy > currentFy) return res.status(400).json({ msg: "Unknown financial year" });
    const months = fyMonths(fy);
    const from = months[0].from;
    const to = months.at(-1).to;

    const [money, comm, ai, rate, expenses, rzp, meta] = await Promise.all([
      income(from, to),
      commissions(from, to),
      aiCosts(from, to),
      inrRate(),
      Expense.find({ date: { $lt: to } }).sort({ date: -1 }).lean(),
      Promise.all(months.map(razorpayMonth)).then(
        (rows) => ({ status: "live", rows }),
        (err) => {
          console.error("P&L Razorpay error:", reason(err));
          return { status: "estimated", error: reason(err), rows: null };
        }
      ),
      metaSpend(fy, months).catch((err) => {
        console.error("P&L Meta error:", err.message);
        return { status: "error", error: reason(err), byMonth: {} };
      }),
    ]);

    const other = expensesByMonth(expenses, months);
    const rows = months.map((m, i) => {
      const inc = { registration: 0, credits: 0, astrology: 0, partner: 0, other: 0 };
      let payments = 0;
      let rewards = 0;
      for (const r of money.members.filter((x) => x._id.month === m.month)) {
        inc[r._id.type] = (inc[r._id.type] ?? 0) + r.gross;
        rewards += r.rewards;
        payments += r.n;
      }
      const p = money.partners.find((x) => x._id === m.month);
      inc.partner = p?.gross ?? 0;
      payments += p?.n ?? 0;
      const gross = Object.values(inc).reduce((t, v) => t + v, 0);
      const refunds = money.refunds.filter((x) => x._id === m.month).reduce((t, r) => t + r.refunded, 0);
      const fee = rzp.rows?.[i] ?? { fees: gross * RZP_FEE_ESTIMATE, gst: gross * RZP_FEE_ESTIMATE * 0.18 };
      const ads = meta.byMonth[m.month] ?? 0;
      const c = comm.find((x) => x._id === m.month);
      return {
        month: m.month,
        current: m.current,
        income: inc,
        payments,
        refunds,
        rewards,
        costs: {
          razorpay: fee.fees,
          razorpayGst: fee.gst,
          ads,
          adsGst: ads * META_GST,
          commission: c?.amount ?? 0,
          ai: (ai.find((x) => x._id === m.month)?.usd ?? 0) * rate,
          other: other[m.month].amount,
          otherGst: other[m.month].gst,
        },
        referred: c?.n ?? 0,
        otherItems: other[m.month].items,
      };
    });

    return res.json({
      fy,
      currentFy,
      rows,
      sources: {
        razorpay: { status: rzp.status, error: rzp.error },
        meta: { status: meta.status, error: meta.error },
        metaGstRate: META_GST,
        inrRate: rate,
      },
      expenses: expenses.map((e) => ({ _id: e._id, label: e.label, amount: e.amount, gst: e.gst ?? 0, date: e.date, monthly: !!e.monthly, endedAt: e.endedAt })),
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("P&L error:", err);
    return res.status(500).json({ msg: "Server error" });
  }
});

router.post("/manage/pnl/expenses", async (req, res) => {
  try {
    await dbConnect();
    const { label, amount, gst, date, monthly } = req.body ?? {};
    const amt = Number(amount);
    const tax = Number(gst || 0);
    const when = new Date(date);
    if (!String(label ?? "").trim()) return res.status(400).json({ msg: "Say what the expense is for" });
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ msg: "Enter the amount paid" });
    if (!Number.isFinite(tax) || tax < 0 || tax > amt) return res.status(400).json({ msg: "GST can't be more than the amount" });
    if (Number.isNaN(when.getTime())) return res.status(400).json({ msg: "Enter the date it was paid" });
    const expense = await Expense.create({
      label: String(label).trim().slice(0, 80),
      amount: amt,
      gst: tax,
      date: when,
      monthly: !!monthly,
      // @ts-ignore
      addedBy: req.user?.basic?.email,
    });
    return res.json({ msg: "Expense added", expense });
  } catch (err) {
    console.error("P&L expense error:", err);
    return res.status(500).json({ msg: "Server error" });
  }
});

/** Stops a monthly expense from this month on (earlier months keep it). */
router.post("/manage/pnl/expenses/:id/stop", async (req, res) => {
  try {
    await dbConnect();
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ msg: "Expense not found" });
    const expense = await Expense.findByIdAndUpdate(req.params.id, { endedAt: new Date() }, { new: true });
    if (!expense) return res.status(404).json({ msg: "Expense not found" });
    return res.json({ msg: "Stopped from next month", expense });
  } catch (err) {
    console.error("P&L expense error:", err);
    return res.status(500).json({ msg: "Server error" });
  }
});

router.delete("/manage/pnl/expenses/:id", async (req, res) => {
  try {
    await dbConnect();
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ msg: "Expense not found" });
    const expense = await Expense.findByIdAndDelete(req.params.id);
    if (!expense) return res.status(404).json({ msg: "Expense not found" });
    return res.json({ msg: "Expense removed" });
  } catch (err) {
    console.error("P&L expense error:", err);
    return res.status(500).json({ msg: "Server error" });
  }
});

export default router;
