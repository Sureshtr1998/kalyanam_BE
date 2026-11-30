import { AdSnapshot, OpsAction, getConfig } from "./models.js";
import { RULES, TUNABLE, applyTuning } from "./adsEngine.js";
import { adsSettings, unitStates } from "./ads.js";
import { ownerRules } from "./algorithm.js";
import { calendarNotes } from "./hinduCalendar.js";
import { ask } from "./claude.js";

/*
 * The Agent tab's "Ask" chat (owner, 30 Nov 2026): a place to ask how Meta
 * ads and their algorithm behave, how this app and its agent work, or for a
 * suggestion, just to understand. It only explains: it never changes ads,
 * posts, settings or code, and nothing it says becomes an action card.
 * Conversations live in the browser; the server keeps nothing but the spend.
 */

export const MAX_TURNS = 16;
export const MAX_CHARS = 4000;

const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;
const DAY = 86400000;

const HOW_IT_WORKS = `How the app and its agent work (for explaining, not a promise to members):
- The site: families register (name, DOB, gothra, sub-caste, work city, photos), verify email and mobile by OTP (that is all the verified badge means), and pay the annual membership to send interests and unlock contacts. Payments go through Razorpay. Reminders (email and WhatsApp through MSG91) nudge people who started but did not finish.
- Admin panel → Agent: an automatic helper that runs every 15 minutes (Vercel Cron). It shows "Needs you" cards, alerts, a calendar of everything planned, a Learning view and Tools.
- Meta ads: one campaign per language (Kannada, Telugu, Tamil, Hindi), each with Parents and Young ad sets. Once a week the agent raises winners, cuts losers, may move money from an expensive language to a cheap one, pauses ads that cost far more than their campaign, and makes fresh creatives for tired ad sets. Every change gives 24h notice with Pause/undo, ad changes are batched every 2–3 weeks, and budgets move on results only, never on prepaid funds. A mid-week brake cuts a unit whose last 3 days cost twice the usual. A monthly algorithm review may tune the engine's numbers inside hard bounds and undoes itself if results get worse.
- Results are judged on real paid members: Meta's count is corrected by our own sign-ups (per-language tags on each ad's link), so the "cost per real member" is what matters.
- Organic Facebook and Instagram posts are planned daily, carry tracked codes (?p=…) to count sign-ups per post, and are never boosted or turned into ads.
- Comments: hate, spam and criticism are hidden and deleted after 24h; others get same-language replies.
- Support mail: every mail gets a reply within 3 hours, day or night (promised in the ads). Replies, OTP help and profile corrections go after 2h unless cancelled (corrections with Undo); a refund ask gets two convincing replies (policy, membership starts 1 March 2027) and only the 3rd refund mail goes to the owner; refund cards and urgent mail wait for the owner, with a holding reply after 2h (\"handling it personally\" only from the 3rd refund mail).
- SEO: blog posts and Search Console checks. The Learning system ("Brain") learns from results for ads, organic and SEO.
- The owner watches WhatsApp: urgent problems and failures are sent there.`;

/** Everything the chat knows about the business today; built fresh for each question. */
export const chatContext = async (now = Date.now()) => {
  const config = await getConfig();
  applyTuning(config.algorithm?.tuning);
  const since = new Date(now - 28 * DAY).toISOString().slice(0, 10);
  const [days, units, recent] = await Promise.all([
    AdSnapshot.find({ level: "account", date: { $gte: since } }).sort({ date: 1 }).lean(),
    unitStates().catch(() => []),
    OpsAction.find({ module: "ads", status: { $in: ["done", "scheduled", "needs_you", "cancelled", "failed"] } })
      .sort({ updatedAt: -1 })
      .limit(15)
      .select("title reason status updatedAt")
      .lean(),
  ]);

  const week = (from, to) => {
    const rows = days.filter((d) => d.date >= from && d.date < to);
    const spend = rows.reduce((t, r) => t + (r.spend || 0), 0);
    const paid = rows.reduce((t, r) => t + (r.paid || 0), 0);
    const clicks = rows.reduce((t, r) => t + (r.clicks || 0), 0);
    return `${from} → ${to}: spend ${inr(spend)}, Meta-counted members ${paid}, clicks ${clicks}, cost per member ${paid ? inr(spend / paid) : "–"}`;
  };
  const weeks = [3, 2, 1, 0].map((w) => {
    const to = new Date(now - w * 7 * DAY).toISOString().slice(0, 10);
    const from = new Date(now - (w + 1) * 7 * DAY).toISOString().slice(0, 10);
    return week(from, to);
  });

  const ads = adsSettings(config);
  const tunable = Object.keys(TUNABLE)
    .map((k) => `${k} = ${TUNABLE[k].where === "limits" ? config.limits?.[k] : TUNABLE[k].where === "ads" ? ads[k] : RULES[k]} (${TUNABLE[k].label})`)
    .join("\n");

  return `${HOW_IT_WORKS}

Business brief (facts the agent may state):
${config.brief}

The owner's own rules (never tuned):
${ownerRules(config).map((r) => `- ${r}`).join("\n")}

Owner's ad preferences:
${ads.preferences || "(none)"}

Limits: daily budget ceiling ${inr(config.limits?.maxDailySpend)}, raise ${config.limits?.stepUpPct}%, cut ${config.limits?.stepDownPct}%, scale at ${config.limits?.scaleRoas}x return, net revenue per member ${inr(config.limits?.netRevenuePerMember)}, losing at ${inr(config.limits?.losingCostPerMember)} per real member, ${config.limits?.adNoticeHours}h notice on ad changes. Hands off until: ${ads.handsOffUntil ? new Date(ads.handsOffUntil).toISOString().slice(0, 10) : "not set"}.

The ads engine's numbers today:
${tunable}
Other engine rules: ${JSON.stringify(RULES)}

Ads, last 4 weeks (whole account):
${days.length ? weeks.join("\n") : "No ad data stored yet."}

Each ad set / campaign today (the engine's view):
${
  units.length
    ? units
        .map((u) => `- ${u.name} (${u.language}, ${u.level}): budget ${inr(u.dailyBudget)}/day, state ${u.state}${u.flags?.length ? `, flags ${u.flags.join(", ")}` : ""}${u.notes?.length ? `; ${u.notes.join("; ")}` : ""}`)
        .join("\n")
    : "Not available right now."
}

Latest ad actions by the agent:
${recent.length ? recent.map((a) => `- ${new Date(a.updatedAt).toISOString().slice(0, 10)} [${a.status}] ${a.title}: ${String(a.reason || "").slice(0, 200)}`).join("\n") : "None yet."}

${calendarNotes({ days: 21, now })}`;
};

const SYSTEM = (context, today) => `You are the owner's advisor inside the admin panel of Seetha Rama Kalyana, a matrimony site. Today is ${today} (India time).

The owner asks questions to understand things: how Meta ads and Meta's delivery algorithm behave (learning phase, auctions, budgets, Advantage+ audiences, frequency and fatigue, attribution, pixel and Conversions API, CBO vs ad set budgets), how this app and its agent work and why it made a decision, and asks for suggestions.

How to answer:
- Explain clearly and simply, like a patient expert friend. Short paragraphs or a few bullets; use plain markdown (bold, bullets). No tables, no headings unless the answer is long.
- Use the owner's real numbers below when they help ("your Telugu cost per member is ₹…"). Never invent numbers; say when the data isn't there.
- Be honest about what Meta does not publish: say "Meta doesn't document this; in practice…" rather than stating guesses as fact.
- Suggestions are welcome, but you only explain. You cannot change ads, posts, settings or code, and you never say you did. If the owner wants something done, say what the change would be and where it lives (e.g. Agent → Tools, Settings), or that they can ask Claude Code to build it.
- Respect the owner's rules: never suggest boosting organic posts, letting funds decide budgets, touching the registration fee, or restarting Meta learning often.
- Answer in the language the owner writes in.

${context}`;

/**
 * One answer in the Ask chat.
 * @param {{ messages: Array<{ role: "user"|"assistant", content: string }> }} p the conversation, last one the owner's question
 */
export const chatAnswer = async ({ messages, now = Date.now() }) => {
  const clean = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }))
    .slice(-MAX_TURNS);
  // The API needs turns to start with the owner and alternate.
  while (clean.length && clean[0].role !== "user") clean.shift();
  const last = clean.pop();
  if (!last || last.role !== "user") throw Object.assign(new Error("Ask a question first"), { status: 400 });
  const history = clean.filter((m, i) => i === 0 || m.role !== clean[i - 1].role);
  if (history.length && history[history.length - 1].role === "user") history.pop();

  const today = new Date(now).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const answer = await ask({
    task: "chat.ask",
    tier: "ads",
    system: SYSTEM(await chatContext(now), today),
    prompt: last.content,
    history,
    maxTokens: 3000,
  });
  return { answer };
};
