import User from "../models/User.js";
import Broker from "../models/Broker.js";
import razorpay from "../config/razorpay.js";
import { notify } from "../config/msg91Email.js";
import { OpsAction, OpsMail, getConfig } from "./models.js";
import { ask } from "./claude.js";
import { fetchNewMail, sendMail } from "./mail.js";
import { handle, handleUndo, hoursFromNow, notice, propose } from "./actions.js";
import { ageInYears, parseFloatingDate } from "../utils/dates.js";
import { EMAIL_RE, MOBILE_RE, normalizeEmail } from "../utils/constants.js";

/*
 * Support mail. Every new mail is sorted; then:
 *  - company / spam / automated: ignored (no AI cost for obvious ones)
 *  - verification: the mobile AND email in the mail must match one
 *    unverified account → verified after the notice period, with a
 *    confirmation in the sender's language (never a password)
 *  - refund: a card for the admin (never automatic)
 *  - question / complaint: a drafted reply, sent after the notice period
 *  - urgent (safety, harassment, police, legal, payment dispute): admin only
 */

const COMPANY_DOMAINS = [
  "facebookmail.com", "meta.com", "google.com", "googlemail.com", "razorpay.com", "msg91.com", "vercel.com",
  "godaddy.com", "secureserver.net", "imagekit.io", "upstash.com", "mongodb.com", "github.com", "openai.com",
  "anthropic.com", "linkedin.com", "amazonses.com", "sendgrid.net", "mailchimp.com", "zoho.com",
];
const AUTOMATED = /(no-?reply|noreply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounce|alerts?|newsletter|billing|marketing)@/i;

/** Company and automated mail is recognised without calling Claude. */
/** Fallback reply for a verification the agent carries out. */
export const verifiedReply = (name) =>
  `Dear ${name || "member"},

Thank you for your patience. Your profile is now verified, and you can log in with your registered email and password. If you don't remember your password, use "Forgot password" on the login page.

Warm regards,
Team Seetha Rama Kalyana`;

export const looksLikeCompany = (mail) => {
  const domain = mail.from.email.split("@")[1] || "";
  return (
    AUTOMATED.test(mail.from.email) ||
    mail.headers?.listUnsubscribe ||
    /auto-/.test(mail.headers?.autoSubmitted || "") ||
    /bulk|list/i.test(mail.headers?.precedence || "") ||
    COMPANY_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`)) ||
    domain === "seetharamakalyana.in"
  );
};

const TRIAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["category", "language", "summary", "mobile", "email", "confidence", "changes", "partner"],
  properties: {
    category: { type: "string", enum: ["company", "spam", "verification", "refund", "profile_change", "question", "complaint", "urgent"] },
    changes: {
      type: "array",
      description: "For profile_change only: each field they want corrected and the new value (dates as YYYY-MM-DD). Empty otherwise.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["field", "value"],
        properties: {
          field: { type: "string", enum: ["dob", "fullName", "gothra", "subCaste", "workCity", "qualification", "height", "occupation", "caste", "maritalStatus", "email", "mobile", "gender", "photo", "other"] },
          value: { type: "string" },
        },
      },
    },
    language: { type: "string", description: "Language and script of the mail, e.g. 'Kannada (Kannada script)', 'Kannada (Latin letters)', 'English'" },
    summary: { type: "string", description: "One sentence, English" },
    mobile: { type: "string", description: "10-digit Indian mobile number written in the mail, or empty" },
    email: { type: "string", description: "Account email written in the mail body, or empty" },
    confidence: { type: "number", description: "0 to 1" },
    partner: { type: "boolean", description: "true when the sender is a marriage broker, matchmaker or marriage bureau, or asks about partnering, the partner programme or a referral code for brokers" },
  },
};

const TRIAGE_SYSTEM = `You sort mail sent to the support inbox of Seetha Rama Kalyana, an Indian matrimony website.
Categories:
- company: sent by a business, vendor, newsletter, bank, platform or any automated system, not by a member or family
- spam: scams, SEO/marketing pitches, junk
- verification: a member says they can't verify their account, didn't get the OTP, or asks to be verified
- refund: asks for money back
- profile_change: asks to correct or change something on their profile or account (date of birth, name spelling, city, education, job, caste, photo, mobile number, email, gender...)
- urgent: harassment, threats, safety concerns, fake profiles cheating someone, police or legal matters, payment taken twice or other payment disputes
- complaint: unhappy about the service (not urgent)
- question: anything else a member or family asks
Extract the mobile number and account email if the sender wrote them. Detect the language and script exactly.`;

/** Company mail that needs the owner: account restrictions, removals, failed payments, rejected ads. */
const VENDOR_ALERT = /(violat|restrict|suspend|disabled|removed|rejected|disapproved|not approved|failed|declined|action required|fix (the )?issue|verify your|expir|overdue|unpaid|limit reached|blocked)/i;
const VENDOR_DOMAINS = /(facebookmail\.com|meta\.com|whatsapp\.com|razorpay\.com|msg91\.com|vercel\.com|imagekit\.io|mongodb\.com|godaddy\.com|secureserver\.net|upstash\.com|github\.com|google\.com|anthropic\.com)$/i;

/** Vendor mails about things the owner chose on purpose: no alert (the WhatsApp number was removed from Meta on purpose, 29 Nov 2026). */
const VENDOR_IGNORE = /whatsapp phone number removed|marketing message can send/i;

export const vendorAlert = (mail) => {
  const domain = mail.from.email.split("@")[1] || "";
  if (!VENDOR_DOMAINS.test(domain) && !/meta for business|whatsapp|razorpay/i.test(mail.from.name || "")) return null;
  const text = `${mail.subject} ${mail.text.slice(0, 400)}`;
  if (VENDOR_IGNORE.test(text)) return null;
  return VENDOR_ALERT.test(text) ? mail.subject || "Account alert" : null;
};

/** Meta / MSG91 mails about balance, top-ups or payments: funds are the owner's to watch, so no WhatsApp. */
const FUNDS_SENDERS = /(facebookmail\.com|meta\.com|msg91\.com)$/i;
const FUNDS_WORDS = /(balance|funds|top.?up|recharge|insufficient|prepaid|wallet|payment|billing|invoice|spending limit|unpaid|overdue)/i;
export const fundsMail = (mail) =>
  FUNDS_SENDERS.test(mail.from.email.split("@")[1] || "") && FUNDS_WORDS.test(`${mail.subject} ${mail.text.slice(0, 400)}`);

const normalizeMobile = (s) => String(s || "").replace(/\D/g, "").slice(-10);

/** A "Delivery failed" mail about something we sent. */
export const isBounce = (mail) =>
  /^(mailer-daemon|postmaster)@/i.test(mail.from.email) ||
  /(delivery (status notification|failure|has failed)|undeliver|returned mail|message delivery failure|failure notice)/i.test(mail.subject || "");

const OUR_DOMAIN = /@seetharamakalyana\.in$/i;
/** The addresses that bounced (ours left out), and whether it was one of our reminders. */
export const bounceDetails = (mail) => {
  const text = `${mail.subject || ""}\n${mail.text || ""}`;
  const recipients = [...new Set((text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []).map((e) => e.toLowerCase()))].filter(
    (e) => !OUR_DOMAIN.test(e) && !/^(mailer-daemon|postmaster)@/i.test(e) && !/secureserver\.net$/i.test(e)
  );
  const reminder = /(verify your profile|still waiting to be verified)/i.test(text);
  return { recipients: recipients.slice(0, 5), reminder };
};

/**
 * Bounced mail: a reminder that bounced stops that member's email reminders
 * (the address is wrong); a bounced reply is a normal note (never WhatsApp).
 */
const handleBounce = async (mail, doc) => {
  const { recipients, reminder } = bounceDetails(mail);
  if (reminder) {
    if (recipients.length) {
      await User.updateMany({ "basic.email": { $in: recipients } }, { $set: { "reminders.off": true, "reminders.bounced": true } });
    }
    return;
  }
  await notice("support", {
    type: "support.bounce",
    priority: "normal",
    title: `A mail didn't reach ${recipients[0] ?? "a member"}`.slice(0, 160),
    reason: `Their mailbox refused it (wrong or closed address). Subject: ${mail.subject || "(none)"}.`,
    effect: "Nothing to do unless they write again from another address.",
    payload: { dedupeKey: `bounce:${recipients[0] ?? mail.messageId}` },
    ref: { kind: "mail", id: String(doc._id) },
  });
};

/**
 * Razorpay payments (last `days`) made with any of these emails or this mobile,
 * for refund requests from people with no account or no payment on it (e.g. they
 * paid but never finished registering). Read only: nothing is refunded here.
 * Each: { paymentId, amount, note, date, source: "razorpay", refunded, refundedOn }.
 */
export const findRazorpayPayments = async ({ emails = [], mobile = "", days = 60, now = Date.now() } = {}) => {
  const wanted = new Set(emails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean));
  const mobile10 = normalizeMobile(mobile);
  if (!wanted.size && mobile10.length !== 10) return [];
  const from = Math.floor((now - days * 86400000) / 1000);
  const to = Math.floor(now / 1000);
  const found = [];
  for (let skip = 0; skip < 3000; skip += 100) {
    const page = await razorpay.payments.all({ from, to, count: 100, skip });
    const items = page?.items ?? [];
    for (const p of items) {
      if (!["captured", "refunded"].includes(p.status)) continue;
      const byEmail = wanted.has(String(p.email || "").toLowerCase().trim());
      const byMobile = mobile10.length === 10 && normalizeMobile(p.contact) === mobile10;
      if (!byEmail && !byMobile) continue;
      const refunded = p.status === "refunded" || (Number(p.amount_refunded) || 0) >= (Number(p.amount) || 0);
      found.push({
        paymentId: p.id,
        amount: (Number(p.amount) || 0) / 100,
        note: p.description || p.notes?.purpose || "Razorpay payment",
        date: p.created_at ? new Date(p.created_at * 1000) : undefined,
        source: "razorpay",
        matchedBy: byEmail ? "email" : "mobile",
        refunded,
      });
    }
    if (items.length < 100) break;
  }
  return found;
};

const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "");

/**
 * How the site works, for replies (checked against the site on 28 Nov 2026).
 * The owner's brief adds to these; neither may be contradicted.
 */
export const SITE_FACTS = `How the site works:
- Registering: fill the form, confirm email and mobile with the OTPs, then pay. The referral code field is optional: leave it empty if no one gave you a code. A wrong code stops the payment, so remove it (the x next to it) and pay the normal price. A valid code gives a lower price.
- Logging in: with the registered email and password. Forgot password: use "Forgot password" on the login page.
- OTP not received: wait a minute and use resend; check the number/email typed is correct and check the spam folder for the email OTP.
- Matches, interests and contact details are on the Home and Matches pages after logging in. Interest credits are used to send interests and unlock contacts; more can be bought from the site.
- A member can hide their profile from Account; logging in again shows it again.
- Few or no matching profiles: we are a new site and new families join every day. The paid year only starts on 1 March 2027 (everyone who joins before then is covered until 29 February 2028), so nothing is lost by waiting. We email them whenever someone sends them an interest or accepts theirs, so they don't need to keep checking.
- Prices: https://www.seetharamakalyana.in/pricing
- Refunds: under the refund policy (https://www.seetharamakalyana.in/refund-policy) a payment is refunded only when registration failed but the money was deducted. All other payments (registration, renewals, interest credits, astrology) are non-refundable.`;

const replySystem = (brief) => `You are the person in charge of support at Seetha Rama Kalyana and you reply to members' emails yourself. There is no separate team behind you: you own every problem.
${brief}
${SITE_FACTS}
How to reply:
- Their mail may come with the conversation you had with them in the last 2 days (their earlier mails and your replies). Continue that conversation: read what they said before, don't greet them as if they were new, don't ask again for something they already told you or answered, and use earlier details (e.g. a code, a number or a problem they mentioned) to understand short replies like "yes" or a bare number.
- Work out exactly what they are asking or what is going wrong, using their mail, the facts above and their account details when given, and answer it fully and directly.
- Never write that a team will check, that someone will get back to them, or that you are looking into it. Either solve it now, or say exactly what you need from them to solve it.
- If the mail is unclear, makes no sense, or is too vague to act on, ask them politely to send a screenshot of the page or error, or to describe what they were doing and what happened.
- Never invent a fact, price, date, promise or feature that is not written above.
- Never state how many profiles, members, brides, grooms or matches there are, or who is on the site from which city, caste or community: you don't have those numbers. For such questions, say they can see the matching profiles on the Home and Matches pages after registering and logging in, and use the filters there.
- Copy names of people, places and things exactly as they wrote them; if you can't read one, leave it out.
- If they are unhappy (few or no profiles, wanting a refund, or any criticism), don't argue and don't just apologise: win them over (owner, 29 Nov 2026). Thank them for the honest feedback, then explain warmly: the paid one-year membership only starts on 1 March 2027 and everyone who joins before then is covered until 29 February 2028, so the months until then are free extra time and nothing is lost by waiting; we are a new site and every member is a paid, registered family who is serious about marriage; we have actively started marketing and are partnering with marriage brokers, so many more families are joining every day and we expect far more profiles by March 2027; we email them whenever someone sends them an interest or accepts theirs. Kindly ask them to give us a chance until March to grow with them. Still answer their actual problem, and never promise a refund, a number of profiles or anything not written above.
Write the reply in exactly the language and script given. Be warm, short (under 120 words; up to 170 when winning over an unhappy member) and specific.
Format it as a proper email (plain text, no markdown): a greeting on its own line ("Dear <their name>," when known, else "Dear Member,"), then short paragraphs of 1–3 sentences with a blank line between them, then "Warm regards," and "Team Seetha Rama Kalyana" on their own lines. Output only the reply body, no subject line.`;

/** What the agent can see about the sender's account (never passwords). */
const accountFacts = async (email) => {
  const u = email ? await User.findOne({ "basic.email": String(email).toLowerCase() }).select("basic.uniqueId basic.fullName isVerified isHidden membershipEndsAt marriedAt createdAt transactions.amountPaid").lean().catch(() => null) : null;
  if (!u) return "No account is registered with the sender's email (they may have used another email, or not registered yet).";
  const paid = (u.transactions ?? []).some((x) => x.amountPaid > 0);
  return [
    `Account ${u.basic?.uniqueId ?? ""} (${u.basic?.fullName ?? ""}), joined ${day(u.createdAt)}.`,
    u.isVerified ? "Verified." : "Not verified yet (email and mobile OTP not completed).",
    paid ? "Has paid." : "No payment recorded.",
    u.isHidden ? (u.marriedAt ? "Profile closed after 'Marriage fixed'." : "Profile is hidden; logging in shows it again.") : "Profile is visible.",
    u.membershipEndsAt ? `Membership until ${new Date(u.membershipEndsAt).toLocaleDateString("en-IN")}.` : "",
  ].filter(Boolean).join(" ");
};

const SIGN_OFF = "Team Seetha Rama Kalyana";

/**
 * Makes sure a reply reads as a proper email even when the model wrote one
 * block of text (owner, 29 Nov 2026): greeting, sign-off and short paragraphs
 * on their own lines. A reply that already has paragraphs is left as written.
 * @param {string} text
 */
/** "Dear Ravi," "Hello," "ನಮಸ್ಕಾರ," "नमस्ते जी," "வணக்கம்," "నమస్కారం," at the very start. */
const GREETING = /^((?:dear|hello|hi|namaste|namaskara|ನಮಸ್ಕಾರ|ನಮಸ್ತೆ|ಪ್ರಿಯ|नमस्ते|नमस्कार|प्रिय|வணக்கம்|அன்புள்ள|నమస్కారం|నమస్తే|ప్రియమైన)(?=[\s,!])[^,!\n.]{0,40}[,!])\s*/i;

export const tidyReply = (text) => {
  let t = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!t) return t;
  // A greeting with no name ("Dear ," when the mail had none, 4 Dec 2026) becomes "Dear Member,".
  t = t.replace(/^(dear|hi|hello)\s*,/i, "Dear Member,");
  // Sign-off, wherever it ended up, goes to the end on its own lines.
  const signed = t.includes(SIGN_OFF);
  t = t.replace(/\s*(warm regards,?|regards,?|best regards,?|thank you,?)?\s*Team Seetha Rama Kalyana\.?\s*$/i, "").trim();
  // A greeting stuck to the first sentence moves to its own line.
  const m = t.match(GREETING);
  let head = "";
  if (m) {
    head = `${m[1].trim()}\n\n`;
    t = t.slice(m[0].length).trim();
    t = t.charAt(0).toUpperCase() + t.slice(1);
  } else if (/^[\x00-\x7F]/.test(t)) {
    head = "Dear Member,\n\n";
  }
  if (!/\n\s*\n/.test(t)) {
    // A sentence ends at . ! ? or the Devanagari danda followed by a space, so links stay whole; two make a paragraph.
    const sentences = t.replace(/\s*\n\s*/g, " ").split(/(?<=[.!?।]["')]*)\s+/).map((x) => x.trim()).filter(Boolean);
    const paras = [];
    for (let i = 0; i < sentences.length; i += 2) paras.push(sentences.slice(i, i + 2).join(" "));
    t = paras.join("\n\n");
  }
  return `${head}${t}\n\n${signed || /^[\x00-\x7F]/.test(t) ? "Warm regards,\n" : ""}${SIGN_OFF}`;
};

const draftOnce = async (config, mail, instruction, tier) =>
  tidyReply(await ask({
    task: "support.reply",
    tier,
    system: replySystem(config.brief),
    prompt: `Language and script to reply in: ${mail.language}
Their mail (subject "${mail.subject}"):
"""${String(mail.text ?? "").slice(0, 6000)}"""

What to say: ${instruction}`,
    // Kannada/Telugu/Tamil/Hindi take several tokens a word: 600 cut refund replies off mid-sentence (8 Dec 2026).
    maxTokens: 2500,
  }));

/**
 * A drafted reply. An empty answer is tried again once on the stronger model
 * (2 Dec 2026: an empty draft failed and the member got no reply); `fallback`
 * is used if it is still empty.
 */
const draftReply = async (config, mail, instruction, tier = "sort", fallback = "") => {
  // A cut-off or empty first draft is tried again on the stronger model.
  const first = await draftOnce(config, mail, instruction, tier).catch(() => "");
  if (first.trim()) return first;
  const second = await draftOnce(config, mail, instruction, tier === "sort" ? "write" : tier).catch(() => "");
  return second.trim() ? second : tidyReply(fallback);
};

/** The plain fallback when no account matches (English; the member's language when the writer works). */
export const WHICH_ACCOUNT_FALLBACK = "Thank you for writing to us. To find your account, please reply with the mobile number and the email address you registered with, and we will sort it out for you.\n\nTeam Seetha Rama Kalyana";

const ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "needsOwner"],
  properties: {
    reply: { type: "string", description: "The reply body" },
    needsOwner: {
      type: "boolean",
      description: "true only when you could not solve it from the facts and their account (a bug you can't explain, a decision about money, something only the owner knows). The reply still never says a team will check: it asks them for the details or screenshot needed.",
    },
  },
};

/** Drafts the reply to a question or complaint, and says whether the owner may be needed. */
export const draftAnswer = async (config, mail, tier) => {
  const out = await ask({
    task: "support.reply",
    tier,
    system: `${replySystem(config.brief)}
Also say whether this may need the owner ("needsOwner").`,
    prompt: `Language and script to reply in: ${mail.language}
Their account: ${await accountFacts(mail.from?.email)}
Their mail (subject "${mail.subject}"):
"""${String(mail.text ?? "").slice(0, 6000)}"""

What to say: Solve what they asked. If you can't tell what they mean, ask for a screenshot or the exact details.`,
    schema: ANSWER_SCHEMA,
    maxTokens: 2500,
  });
  if (typeof out === "string") return { reply: tidyReply(out), answered: true };
  return { reply: tidyReply(String(out?.reply ?? "")), answered: out?.needsOwner !== true };
};

/** Old drafts that pass the problem to a "team" instead of solving it. */
export const PASSES_THE_BUCK = /\b(team (will|is going to|shall) (check|look|review|get back)|get back to you|looking into (it|this|your)|will (check|look into) (and|this|it))\b/i;

/** From this many mails, a member the agent couldn't help goes to the owner's WhatsApp. */
export const REPEAT_ALERT_AT = 3;
/** The refund mail that comes to the owner (the first two get convincing replies). */
export const REFUND_OWNER_AT = 3;

/**
 * A member who has written 3+ times (in 30 days, since the owner last acted on
 * their mails) about something only the owner can settle: a refund, a question
 * the brief doesn't answer, an account it couldn't match. Urgent: WhatsApp.
 */
const repeatAlert = async (m, who, doc) => {
  const email = m.from.email;
  const lastOwnerAct = await OpsAction.findOne({
    module: "support",
    "payload.to": email,
    status: { $in: ["done", "cancelled"] },
    decidedBy: { $nin: [null, "agent"] },
  })
    .sort({ updatedAt: -1 })
    .select("updatedAt")
    .lean();
  const since = Math.max(Date.now() - 30 * 86400000, lastOwnerAct?.updatedAt ? new Date(lastOwnerAct.updatedAt).getTime() : 0);
  const mails = await OpsMail.find({ "from.email": email, $or: [{ needsTeam: true }, { category: "refund" }], createdAt: { $gt: new Date(since) } })
    .sort({ createdAt: 1 })
    .select("category summary")
    .lean();
  if (mails.length < REPEAT_ALERT_AT) return null;
  const refund = mails.some((x) => x.category === "refund");
  return notice("support", {
    type: "support.repeat_mail",
    priority: "urgent",
    title: `${who} has mailed ${mails.length} times${refund ? " about a refund" : ""} and needs you`.slice(0, 160),
    reason: mails.map((x, i) => `${i + 1}) ${x.summary || x.category}`).join(" ").slice(0, 500),
    effect: refund
      ? "Refunds are never automatic: refund or reply from Needs you, at the top of the Agent tab."
      : "The agent couldn't settle this on its own. Reply from Needs you at the top of the Agent tab (Format my mail helps).",
    payload: { dedupeKey: `repeat:${email}`, whatsappKey: `support:${email.toLowerCase()}`, to: email },
    ref: { kind: "mail", id: String(doc._id) },
  });
};

/**
 * Turns the owner's rough notes into a well-structured reply to the mail a
 * card answers, in the member's language. Adds only a greeting, paragraphs and
 * the sign-off: never a fact, promise, date, price or link the notes don't have.
 * @param {{ action: { payload: { inReplyTo?: string, subject?: string, to?: string } }, text: string }} p
 * @returns {Promise<string>} the formatted mail body (not saved)
 */
export const formatDraft = async ({ action, text }) => {
  const notes = String(text || "").trim();
  if (notes.length < 5) throw Object.assign(new Error("Write a sentence or two first"), { status: 400 });
  const config = await getConfig();
  const p = action.payload ?? {};
  const mail = p.inReplyTo ? await OpsMail.findOne({ messageId: p.inReplyTo }).lean() : null;
  const out = await ask({
    task: "support.format",
    tier: "sort",
    system: `You turn the support team's rough notes into a clear, well-structured email reply for Seetha Rama Kalyana.
${config.brief}
Rules:
- Keep exactly the meaning and facts of the notes. Add nothing they don't say: no new promises, refunds, dates, prices, links, steps or confirmations. Every sentence must come from the notes; only the greeting, the closing line and the sign-off are yours.
- Use the member's mail only to understand the context and to get their name; never repeat or confirm anything from it that the notes don't say.
- Structure: a greeting ("Dear <their name>," when the name is known, else "Dear Member,"), then short paragraphs in a sensible order; a numbered list only when the notes give steps; a short closing line; then the sign-off on its own lines: "Warm regards," and "Team Seetha Rama Kalyana".
- Fix grammar and spelling; warm, polite and plain. Plain text only (no markdown, no asterisks).
- Language: ${mail?.language ? `write in ${mail.language} (the member's language and script), unless the notes clearly ask for another language` : "write in the language of the notes"}.
- Never include a password or anyone else's contact details.
Output only the email body, no subject line.`,
    prompt: `${mail ? `The member's mail (from ${mail.from?.name || "the member"}, subject "${mail.subject ?? p.subject ?? ""}"):
"""${String(mail.text ?? "").slice(0, 2500)}"""

` : p.subject ? `Subject of the conversation: "${p.subject}"

` : ""}The team's notes for the reply:
"""${notes.slice(0, 3000)}"""`,
    maxTokens: 2500,
  });
  const body = String(out || "").trim();
  if (!body) throw new Error("Couldn't format the mail; try again");
  return tidyReply(body.slice(0, 5000));
};

/**
 * Re-drafts waiting question/complaint replies whose draft passes the problem
 * to "the team" (written before the agent owned replies, 28 Nov 2026).
 * Returns how many drafts changed.
 */
export const redraftPassedReplies = async ({ all = false } = {}) => {
  const config = await getConfig();
  const cards = await OpsAction.find({ module: "support", type: "support.reply", status: "scheduled", "ref.kind": "mail" });
  let n = 0;
  for (const a of cards) {
    if (!all && !PASSES_THE_BUCK.test(String(a.payload?.draft ?? ""))) continue;
    const m = await OpsMail.findById(a.ref.id).lean();
    if (!m) continue;
    const { reply, answered } = await draftAnswer(config, { ...m, language: m.language || "English" }, "sort");
    if (!reply.trim()) continue;
    a.payload = { ...a.payload, draft: reply };
    a.reason = answered ? m.summary || a.reason : `${m.summary ?? ""} Not clear enough to solve yet, so the reply asks them for details.`.trim();
    await a.save();
    await OpsMail.updateOne({ _id: m._id }, { $set: { draft: reply, needsTeam: !answered } });
    n += 1;
  }
  return n;
};

/** Once: waiting drafts written as one block get a greeting, paragraphs and the sign-off (same words). */
export const tidyWaitingDrafts = async () => {
  const cards = await OpsAction.find({ module: "support", status: { $in: ["scheduled", "needs_you", "shadow"] }, "payload.draft": { $type: "string" } });
  let n = 0;
  for (const a of cards) {
    const tidy = tidyReply(a.payload.draft);
    if (!tidy || tidy === a.payload.draft) continue;
    a.payload = { ...a.payload, draft: tidy };
    a.markModified("payload");
    await a.save();
    n += 1;
  }
  return n;
};

/**
 * A mail from a partner, or from someone who wants to become one: an urgent
 * alert with how to reach them, so the owner calls or replies personally.
 * Every such mail alerts (its own WhatsApp key); the agent doesn't reply.
 */
const partnerAlert = (m, t, doc, broker, who) => {
  const phone = broker?.phone || t.mobile || "";
  const company = broker?.companyName ? ` (${broker.companyName})` : "";
  return notice("support", {
    type: "support.partner_mail",
    priority: "urgent",
    title: (broker ? `Partner ${broker.name}${company} mailed you` : `${who} wants to partner with us`).slice(0, 160),
    reason: [
      t.summary,
      phone ? `Phone: ${phone}.` : "",
      `Email: ${m.from.email}.`,
      broker ? `Partner ${broker.status}${broker.referralId ? `, code ${broker.referralId}` : ""}.` : "Not a registered partner yet.",
      `Subject: "${String(m.subject || "").slice(0, 100)}".`,
    ]
      .filter(Boolean)
      .join(" ")
      .slice(0, 600),
    effect: "Alert only. Call or reply to them yourself; the agent doesn't reply to partners.",
    payload: { dedupeKey: `partner:${m.messageId || doc._id}`, whatsappKey: `partner:${doc._id}`, to: m.from.email },
    ref: { kind: "mail", id: String(doc._id) },
  });
};

/**
 * The promise in the ads (owner, 30 Nov 2026): every mail gets a reply within
 * this many hours, day or night. Replies wait at most REPLY_DELAY_CAP hours
 * (read within 15 min + the wait + the next 15-min run stays under 3 h), and
 * mail that waits for the owner gets a holding reply after HOLD_AFTER_HOURS.
 */
export const REPLY_WITHIN_HOURS = 3;
export const REPLY_DELAY_CAP = 2;
export const HOLD_AFTER_HOURS = 2;

/** Reads new mail and turns each into actions. Returns how many were read. */
export const runSupportCycle = async () => {
  const config = await getConfig();
  const mails = await fetchNewMail(config.mailLastUid || 0);
  const delay = Math.min(config.limits.supportDelayHours ?? REPLY_DELAY_CAP, REPLY_DELAY_CAP);
  for (const m of mails) {
    try {
      await handleMail(config, m, delay);
    } catch (err) {
      console.error("[ops] mail", m.uid, err.message);
    }
    config.mailLastUid = Math.max(config.mailLastUid || 0, m.uid);
  }
  if (mails.length) await config.save();
  return mails.length;
};

const WAITING = ["scheduled", "needs_you", "shadow"];

/**
 * What the holding reply says. "Handling it personally" only once the owner is
 * involved for real: a refund on its 3rd mail (owner, 30 Nov 2026: never on a
 * first ask). A refund card before that (paid but no account, charged twice,
 * already refunded) just confirms the mail arrived.
 */
export const holdingInstruction = (card) => {
  if (card.type === "support.refund" && (card.payload?.refundAsks ?? REFUND_OWNER_AT) < REFUND_OWNER_AT) {
    return "Thank them and confirm we have received their mail about their payment. Promise nothing else: no refund, no amount, no date, and don't say anyone is handling or reviewing it.";
  }
  return card.type === "support.refund"
    ? "Thank them, confirm we have received their refund request and are handling it personally. Promise nothing else: no refund, no amount, no date."
    : "Thank them, confirm we have received their mail and are handling it personally. Promise nothing else: no outcome, no date.";
};

/**
 * Mail waiting for the owner (refunds, urgent mail, changes made by hand) gets
 * a short holding reply once it has waited HOLD_AFTER_HOURS, so the 3-hour
 * promise holds while the real answer still waits for the owner. One per card;
 * only when support is live. Returns how many were sent.
 */
export const sendHoldingReplies = async (now = Date.now()) => {
  const config = await getConfig();
  if (config.modes.support !== "live") return 0;
  const cards = await OpsAction.find({
    module: "support",
    status: "needs_you",
    "payload.to": { $type: "string" },
    "payload.heldAt": null,
    "ref.kind": "mail",
    createdAt: { $lte: new Date(now - HOLD_AFTER_HOURS * 3600000) },
  }).limit(10);
  let sent = 0;
  for (const card of cards) {
    const mail = await OpsMail.findById(card.ref?.id).lean();
    if (!mail) continue;
    // Claim it first, so a second run can't send it twice.
    const claimed = await OpsAction.updateOne({ _id: card._id, status: "needs_you", "payload.heldAt": null }, { $set: { "payload.heldAt": new Date(now) } });
    if (!claimed.modifiedCount) continue;
    try {
      const text = await draftReply(
        config,
        { ...mail, text: mail.text || "", subject: mail.subject || "" },
        holdingInstruction(card)
      );
      await sendMail({ to: card.payload.to, subject: card.payload.subject, text, inReplyTo: card.payload.inReplyTo });
      await OpsAction.updateOne(
        { _id: card._id },
        { $push: { "result.steps": { type: "support.holding", title: "Holding reply sent (the 3-hour promise); the real answer still waits for you", at: new Date(now) } } }
      );
      sent++;
    } catch (err) {
      // Not sent: free the card so the next run tries again.
      await OpsAction.updateOne({ _id: card._id }, { $set: { "payload.heldAt": null } }).catch(() => {});
      console.error("[ops] holding reply", String(card._id), err.message);
    }
  }
  return sent;
};

/**
 * Once: open refund cards made before one-card-per-member and the Razorpay
 * lookup. Several cards from one person fold into the newest; a card with no
 * payment looks it up in Razorpay by the person's email (read only, nothing
 * is refunded). Returns how many cards changed.
 */
export const refreshOpenRefunds = async () => {
  const cards = await OpsAction.find({ type: "support.refund", status: { $in: WAITING } }).sort({ createdAt: 1 });
  const byPerson = new Map();
  for (const c of cards) {
    const key = String(c.payload?.to || c._id).toLowerCase();
    byPerson.set(key, [...(byPerson.get(key) ?? []), c]);
  }
  let changed = 0;
  for (const list of byPerson.values()) {
    const keep = list.at(-1);
    for (const old of list.slice(0, -1)) {
      old.status = "cancelled";
      old.decidedBy = "agent";
      old.error = "Replaced: they wrote again, and the newest refund card covers all their mails.";
      await old.save();
      changed += 1;
    }
    let reason = keep.reason ?? "";
    if (list.length > 1 && !/^They wrote \d+ times/.test(reason)) reason = `They wrote ${list.length} times about this refund. ${reason}`;
    if (!(keep.payload?.payments ?? []).length && keep.payload?.to) {
      const found = await findRazorpayPayments({ emails: [keep.payload.to] }).catch(() => null);
      if (found) {
        keep.payload = { ...keep.payload, payments: found };
        keep.markModified("payload");
        reason += found.length
          ? ` Found in Razorpay by their email: ${found.map((p) => `₹${p.amount} on ${day(p.date)}${p.refunded ? " (already refunded)" : ""}`).join(", ")}.`
          : " No payment with their email in Razorpay in the last 60 days: ask them for the payment ID or UPI reference.";
      }
    }
    if (reason !== keep.reason) {
      keep.reason = reason;
      await keep.save();
      changed += 1;
    }
  }
  return changed;
};

/** What the first reply to a refund request says (owner, 29 Nov 2026). */
export const REFUND_POLICY_REPLY = `Kindly explain that we can't refund this payment: under our refund policy (https://www.seetharamakalyana.in/refund-policy, include this link) a refund is given only when registration fails but the money is deducted, and all other payments are non-refundable. Ask them to be patient: the paid one-year membership only starts on 1 March 2027, and everyone who joins before then is covered until 29 February 2028, so the months until then are free extra time on top of their year. We are a new site and are onboarding only new, genuine and serious families, so there may not be thousands of profiles yet, but every member is a paid, registered family who is serious about marriage. We have actively started marketing and are partnering with marriage brokers, so many more families are joining every day and we expect far more profiles by March 2027. Kindly ask them to give us a chance until March to grow with them. We email them whenever someone sends them an interest or accepts theirs. Don't promise a refund or say anyone will review it.`;

/**
 * Their second refund mail (owner, 30 Nov 2026: convince them in the first two
 * mails; only the third comes to the owner). Warmer, and acknowledges they
 * wrote before; still no refund, no "handling it personally".
 */
export const REFUND_SECOND_REPLY = `This is their second mail asking for a refund. Thank them warmly for writing again and say you understand the disappointment; don't repeat the first reply word for word. Kindly explain again that under our refund policy (https://www.seetharamakalyana.in/refund-policy, include this link) a refund is given only when registration fails but the money is deducted. Then win them over: their paid one-year membership only starts on 1 March 2027 and everyone who joins before then is covered until 29 February 2028, so nothing is lost by waiting and the months until then are free extra time. Many new families join every day as our marketing and broker partnerships grow. Offer one practical tip to get more from the site now (complete the profile and add a clear photo, widen partner preferences a little, send interests to the profiles they like) and say we email them whenever someone sends or accepts an interest. Kindly ask them to give us a chance until March. Don't promise a refund, and don't say anyone will review it or is handling it.`;

/** How many refund mails this sender wrote before this one (30 days, since the owner last acted on their mails). */
const earlierRefundMails = async (email, exceptId) => {
  const lastOwnerAct = await OpsAction.findOne({ module: "support", "payload.to": email, status: { $in: ["done", "cancelled"] }, decidedBy: { $nin: [null, "agent"] } })
    .sort({ updatedAt: -1 })
    .select("updatedAt")
    .lean();
  const since = Math.max(Date.now() - 30 * 86400000, lastOwnerAct?.updatedAt ? new Date(lastOwnerAct.updatedAt).getTime() : 0);
  return OpsMail.countDocuments({ "from.email": email, category: "refund", _id: { $ne: exceptId }, createdAt: { $gt: new Date(since) } });
};

/** Cancels the older reply cards a newer mail now covers, and says so on the new card. */
const supersede = async (earlier, doc) => {
  if (!earlier.length) return;
  await OpsAction.updateMany(
    { _id: { $in: earlier.map((a) => a._id) }, status: { $in: WAITING } },
    { $set: { status: "cancelled", decidedBy: "agent", error: "Replaced: they wrote again, and one reply now answers all their mails." } }
  );
  const fresh = await OpsAction.find({ module: "support", "ref.id": String(doc._id), status: { $in: WAITING } });
  for (const a of fresh) {
    a.reason = `They wrote ${earlier.length + 1} times; this one reply answers all of them. ${a.reason ?? ""}`;
    await a.save();
  }
};

const DAY_MS = 86400000;
/** How far back a new mail is read together with the earlier conversation (owner, 4 Dec 2026). */
export const CONVERSATION_DAYS = 2;

/** Quoted earlier messages in a reply ("On Wed … wrote:") are cut: the history already has them. */
const ownWords = (t) => String(t || "").split(/\n\s*On .{5,160}wrote:/)[0].replace(/\s+/g, " ").trim();

/**
 * The last 2 days with one person, oldest first: their mails (answered or not)
 * and the replies we sent, so a new mail is answered as part of that conversation,
 * even when it isn't in the same email thread (owner, 4 Dec 2026). Mails in
 * `exceptIds` (this one, and earlier unanswered ones shown separately) are left out.
 */
export const recentConversation = async (email, { exceptIds = [], now = Date.now() } = {}) => {
  if (!email) return "";
  const since = new Date(now - CONVERSATION_DAYS * DAY_MS);
  const [mails, sent] = await Promise.all([
    OpsMail.find({ "from.email": email, createdAt: { $gte: since }, _id: { $nin: exceptIds } }).select("text createdAt").sort({ createdAt: 1 }).lean(),
    OpsAction.find({ module: "support", status: "done", "payload.to": email, ranAt: { $gte: since }, "payload.draft": { $type: "string" } })
      .select("payload.draft ranAt")
      .lean(),
  ]);
  const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const items = [
    ...mails.map((x) => ({ at: x.createdAt, line: `[${when(x.createdAt)}] They wrote: ${ownWords(x.text).slice(0, 700) || "(an empty mail)"}` })),
    ...sent.map((x) => ({ at: x.ranAt, line: `[${when(x.ranAt)}] We replied: ${ownWords(x.payload.draft).slice(0, 700)}` })),
  ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return items.map((i) => i.line).join("\n");
};

/** A mail with the earlier conversation under it, for sorting and for writing the reply. */
const withHistory = (text, history) =>
  `${text}\n\n--- Your conversation with them in the last ${CONVERSATION_DAYS} days, oldest first (continue it; don't start over) ---\n${history.slice(-3500)}`;

const handleMail = async (config, m, delay) => {
  if (await OpsMail.exists({ uid: m.uid, messageId: m.messageId })) return;
  const doc = await OpsMail.create({ ...m, category: "unknown" });

  if (isBounce(m)) {
    doc.category = "company";
    doc.status = "ignored";
    await handleBounce(m, doc).catch((err) => console.error("[ops] bounce", err.message));
    return doc.save();
  }

  if (looksLikeCompany(m)) {
    doc.category = "company";
    doc.status = "ignored";
    const alert = vendorAlert(m);
    if (alert) {
      await notice("support", {
        type: "support.vendor_alert",
        priority: "urgent",
        title: `${m.from.name || m.from.email}: ${alert}`,
        reason: m.text.replace(/\s+/g, " ").slice(0, 300),
        effect: "Alert only. Open the mail in contactus@ and act on it.",
        payload: {
          dedupeKey: `vendor:${alert.toLowerCase().slice(0, 80)}:${new Date().toISOString().slice(0, 10)}`,
          ...(fundsMail(m) ? { whatsapp: false } : {}),
        },
        ref: { kind: "mail", id: String(doc._id) },
      });
    }
    return doc.save();
  }

  // Mails from the same person still waiting for a reply: one reply answers them all.
  const earlier = await OpsAction.find({
    module: "support",
    type: "support.reply",
    status: { $in: WAITING },
    "payload.to": m.from.email,
    "ref.kind": "mail",
  }).lean();
  const earlierMails = earlier.length
    ? await OpsMail.find({ _id: { $in: earlier.map((a) => a.ref.id) } }).select("text").lean()
    : [];
  const unanswered = earlierMails.length
    ? `${m.text.slice(0, 3000)}\n\n--- Their earlier mail${earlierMails.length > 1 ? "s" : ""}, not answered yet ---\n${earlierMails.map((e) => String(e.text || "").slice(0, 1500)).join("\n---\n")}`
    : m.text;
  // The conversation of the last 2 days, so a short "yes" or a bare OTP is understood (owner, 4 Dec 2026).
  const history = await recentConversation(m.from?.email, { exceptIds: [doc._id, ...earlierMails.map((e) => e._id)] }).catch(() => "");
  const thread = history ? withHistory(unanswered, history) : unanswered;
  const finish = async () => {
    await supersede(earlier, doc);
    doc.status = "handled";
    const saved = await doc.save();
    if (doc.needsTeam) await repeatAlert(m, who, doc).catch((err) => console.error("[ops] repeat alert", err.message));
    return saved;
  };

  const t = await ask({
    task: "support.triage",
    tier: "sort",
    system: TRIAGE_SYSTEM,
    prompt: `From: ${m.from.name} <${m.from.email}>\nSubject: ${m.subject}\n\n${thread.slice(0, 6000)}`,
    schema: TRIAGE_SCHEMA,
    maxTokens: 400,
  });
  Object.assign(doc, { category: t.category, language: t.language, summary: t.summary });
  const mail = { ...m, text: thread, language: t.language };
  const ref = { kind: "mail", id: String(doc._id) };
  const who = `${m.from.name || m.from.email}`;

  // Partners (registered brokers) and anyone asking to become one: straight to the owner's WhatsApp (owner, 29 Nov 2026).
  const broker = await Broker.findOne({ email: String(m.from.email || "").toLowerCase() }).select("name companyName phone status referralId").lean();
  if (broker || t.partner === true) {
    await partnerAlert(m, t, doc, broker, who);
    doc.status = "handled";
    return doc.save();
  }

  if (t.category === "company" || t.category === "spam") {
    doc.status = "ignored";
    return doc.save();
  }

  if (t.category === "verification") {
    const mobile = normalizeMobile(t.mobile);
    const email = String(t.email || "").toLowerCase().trim();
    const byMobile = mobile.length === 10 ? await User.findOne({ "basic.mobile": { $regex: `${mobile}$` } }) : null;
    const emails = [m.from.email, email].filter(Boolean);
    const matches = byMobile && emails.includes(String(byMobile.basic.email).toLowerCase());
    if (byMobile && matches && byMobile.isVerified) {
      doc.matchedUser = byMobile._id;
      doc.draft = await draftReply(config, mail, "Tell them their account is already verified and they can log in with their email and password. If they forgot the password, use 'Forgot password' on the login page.");
      await propose("support", {
        type: "support.reply",
        title: `Reply to ${who}: already verified`,
        reason: `${t.summary} Account ${byMobile.basic.uniqueId ?? ""} is already verified.`,
        effect: `Sends the drafted reply in ${t.language}.`,
        payload: { to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: doc.draft },
        ref,
        runAt: hoursFromNow(delay),
      });
    } else if (byMobile && matches) {
      doc.matchedUser = byMobile._id;
      doc.draft = await draftReply(config, mail, "Tell them their account is now verified and they can log in with their registered email and password (use 'Forgot password' if needed). Thank them for their patience. Never include a password.");
      // The reply must say the account is verified (a draft that explains OTPs instead would contradict the action).
      if (!/\b(is|has been|have been|was|now)\s+(now\s+|been\s+)?verified\b/i.test(doc.draft || "")) doc.draft = verifiedReply(byMobile.basic.fullName);
      await propose("support", {
        type: "support.verify",
        title: `Verify ${byMobile.basic.fullName} (${mobile})`,
        reason: `${t.summary} The mobile ${mobile} and email ${byMobile.basic.email} in the mail match one unverified account.`,
        effect: `Marks the account verified, sends the usual "profile verified" email and this reply in ${t.language}.`,
        // One verification per member, however many times they write.
        payload: { userId: String(byMobile._id), to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: doc.draft, dedupeKey: `support.verify:${byMobile._id}` },
        ref,
        runAt: hoursFromNow(delay),
      });
    } else {
      // Only asks for details, so it goes out by itself (owner, 29 Nov 2026); 3+ mails reach the owner's WhatsApp.
      doc.needsTeam = true;
      await propose("support", {
        type: "support.reply",
        runAt: hoursFromNow(delay),
        title: `Reply to ${who}: which account?`,
        reason: `${t.summary} Mobile "${t.mobile || "none"}", email "${email || m.from.email}" don't point to the same account${byMobile ? ` (the mobile belongs to ${byMobile.basic.email})` : ""}.`,
        effect: `Sends the drafted reply in ${t.language}, asking for the registered mobile and email. Nothing is verified.`,
        payload: { to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: await draftReply(config, mail, "Ask them to reply with the mobile number and email they registered with, so we can verify their account.", "sort", WHICH_ACCOUNT_FALLBACK) },
        ref,
      });
    }
    return finish();
  }

  if (t.category === "profile_change") {
    await handleProfileChange(config, doc, mail, t, ref, who, delay);
    return finish();
  }

  if (t.category === "refund") {
    const user = await User.findOne({ "basic.email": { $in: [m.from.email, String(t.email || "").toLowerCase()] } }).select("basic transactions isVerified createdAt").lean();
    let payments = (user?.transactions ?? [])
      .filter((x) => x.paymentId && x.amountPaid > 0 && !x.refundId)
      .map((x) => ({ paymentId: x.paymentId, amount: x.amountPaid, note: x.note, date: x.dateOfTrans }));
    // Paid but no account (or none on it): look the payment up in Razorpay by their email or mobile.
    let lookup = "";
    if (!payments.length) {
      const found = await findRazorpayPayments({ emails: [m.from.email, t.email, user?.basic?.email], mobile: t.mobile || user?.basic?.mobile }).catch((err) => {
        lookup = ` Razorpay couldn't be searched (${err?.error?.description || err.message}).`;
        return null;
      });
      if (found) {
        payments = found;
        const open = found.filter((p) => !p.refunded);
        const done = found.filter((p) => p.refunded);
        lookup = found.length
          ? ` Found in Razorpay by their ${[...new Set(found.map((p) => p.matchedBy))].join(" and ")}: ${found.map((p) => `₹${p.amount} on ${day(p.date)}${p.refunded ? " (already refunded)" : ""}`).join(", ")}.${done.length && !open.length ? " Razorpay shows it already refunded: tell them it can take 5–7 working days to reach them." : ""}`
          : " No payment with their email or mobile in Razorpay in the last 60 days: ask them for the payment ID or UPI reference.";
      }
    }
    doc.matchedUser = user?._id;
    // Their earlier refund mails (30 days, since the owner last acted on their mails).
    const asked = await earlierRefundMails(m.from.email, doc._id);
    // Paid but the account never came to be (the one case the policy refunds), charged twice, or already refunded: straight to the owner.
    const open = payments.filter((p) => !p.refunded);
    const owed = (!user && open.length > 0) || open.length > 1 || payments.some((p) => p.refunded);
    if (asked < REFUND_OWNER_AT - 1 && !owed) {
      // First and second ask (owner, 29 + 30 Nov 2026): the policy, kindly, and why waiting costs nothing.
      // No card for the owner and no "handling it personally" until the third mail.
      doc.draft = await draftReply(config, mail, asked ? REFUND_SECOND_REPLY : REFUND_POLICY_REPLY);
      await propose("support", {
        type: "support.reply",
        title: `Reply to ${who}: refund policy${asked ? " (2nd ask)" : ""}`,
        reason: `${t.summary} ${asked ? "Second" : "First"} refund request: the reply explains the refund policy and asks them to give us a chance until March. ${asked ? "If they write a third time" : "Only if they write about a refund 3 times"}, it comes to Needs you.${lookup}`,
        effect: `Sends the drafted reply in ${t.language}. Nothing is refunded.`,
        payload: { to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: doc.draft },
        ref,
        runAt: hoursFromNow(delay),
      });
      return finish();
    }
    doc.needsTeam = true;
    doc.draft = await draftReply(config, mail, "Confirm we have refunded their payment; it reaches the original payment method in 5–7 working days.");
    // One refund card per member: earlier open ones from the same person are folded into this one.
    const earlierRefunds = await OpsAction.find({ module: "support", type: "support.refund", status: { $in: WAITING }, "payload.to": m.from.email }).lean();
    const again = `${earlierRefunds.length ? `They wrote ${earlierRefunds.length + 1} times about this refund. ` : asked ? `They have asked for a refund ${asked + 1} times; the earlier mails got the refund policy replies. ` : ""}${
      !user && open.length ? "They paid but have no account: the policy refunds this case. " : open.length > 1 ? "Charged more than once. " : ""
    }`;
    const card = await propose("support", {
      type: "support.refund",
      status: "needs_you",
      priority: "normal",
      title: `Refund request from ${who}`,
      reason: `${again}${t.summary} ${user ? `Member ${user.basic.fullName}, joined ${new Date(user.createdAt).toLocaleDateString("en-IN")}, ${(user.transactions ?? []).filter((x) => x.paymentId && x.amountPaid > 0 && !x.refundId).length} refundable payment(s) on the account.` : "No account found with this email."}${lookup}`,
      effect: "Waits for you: Refund (Razorpay) or Ignore. Refunds are never automatic.",
      payload: { userId: user?._id ? String(user._id) : null, payments, to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: doc.draft, refundAsks: asked + 1 },
      ref,
    });
    if (card && earlierRefunds.length) {
      await OpsAction.updateMany(
        { _id: { $in: earlierRefunds.map((a) => a._id) }, status: { $in: WAITING } },
        { $set: { status: "cancelled", decidedBy: "agent", error: "Replaced: they wrote again, and the newest refund card covers all their mails." } }
      );
    }
    return finish();
  }

  // An earlier urgent mail keeps the reply urgent even if the newest one reads calmer.
  const urgent = t.category === "urgent" || earlier.some((a) => a.priority === "urgent");
  const tier = t.category === "complaint" || urgent || t.confidence < 0.6 ? "write" : "sort";
  if (urgent) {
    doc.draft = await draftReply(config, mail, "Acknowledge with care and say you are handling it personally today. Promise nothing else.", tier);
    doc.needsTeam = true;
  } else {
    const { reply, answered } = await draftAnswer(config, mail, tier);
    doc.draft = reply;
    doc.needsTeam = !answered;
  }
  await propose("support", {
    type: "support.reply",
    status: urgent ? "needs_you" : "scheduled",
    priority: urgent ? "urgent" : "normal",
    title: urgent ? `Urgent: ${who}` : `Reply to ${who}`,
    reason: doc.needsTeam && !urgent ? `${t.summary} Not clear enough to solve yet, so the reply asks them for details. You get a WhatsApp only if they write ${REPEAT_ALERT_AT}+ times.` : t.summary,
    effect: urgent ? "Waits for you. Read the mail before replying." : `Sends the drafted reply in ${t.language}.`,
    payload: { to: m.from.email, subject: m.subject, inReplyTo: m.messageId, draft: doc.draft },
    ref,
    runAt: urgent ? undefined : hoursFromNow(delay),
  });
  return finish();
};

/*
 * Profile corrections. Safe free-text fields are changed automatically after
 * the notice period (with Undo); fields that use fixed pick-lists on the site
 * or that identify the member come to the admin with the change pre-filled.
 */
const AUTO_FIELDS = {
  dob: { path: "basic.dob", label: "Date of birth" },
  fullName: { path: "basic.fullName", label: "Name" },
  gothra: { path: "basic.gothra", label: "Gothra" },
  subCaste: { path: "basic.subCaste", label: "Sub-caste" },
  workCity: { path: "personal.workCity", label: "Work city" },
  // Who the account belongs to: changed only on a request sent from the account's own registered email (owner, 29 Nov 2026).
  mobile: { path: "basic.mobile", label: "Mobile number", identity: true },
  email: { path: "basic.email", label: "Email", identity: true },
  gender: { path: "basic.gender", label: "Gender", identity: true },
};

/** Fields members change themselves on their Profile page: the reply tells them how. */
const SELF_EDIT = { qualification: "education", height: "height", occupation: "job", maritalStatus: "marital status", photo: "photos" };

/** Checks and converts one requested value; returns null when it isn't safe to apply. */
export const cleanChange = (field, value) => {
  const v = String(value ?? "").trim();
  if (!AUTO_FIELDS[field] || !v) return null;
  if (field === "dob") {
    const d = parseFloatingDate(v);
    return d && ageInYears(d) >= 18 && ageInYears(d) <= 100 ? d : null;
  }
  if (field === "fullName") return v.length >= 2 && v.length <= 60 && !/[0-9@<>]/.test(v) ? v : null;
  if (field === "mobile") {
    const m = v.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
    return MOBILE_RE.test(m) ? m : null;
  }
  if (field === "email") {
    const e = normalizeEmail(v);
    return EMAIL_RE.test(e) ? e : null;
  }
  if (field === "gender") return /^(male|man|boy|groom|m)$/i.test(v) ? "Male" : /^(female|woman|girl|bride|f)$/i.test(v) ? "Female" : null;
  return v.length <= 60 && !/[<>@]/.test(v) ? v : null;
};

const showValue = (field, value) =>
  value instanceof Date || field === "dob" ? new Date(value).toISOString().slice(0, 10) : String(value ?? "–");

/** Another account already uses this mobile or email. */
const takenByOther = async (field, value, userId) =>
  ["mobile", "email"].includes(field) && !!(await User.exists({ [AUTO_FIELDS[field].path]: value, _id: { $ne: userId } }));

const handleProfileChange = async (config, doc, mail, t, ref, who, delay) => {
  // Same identity rule as verification: the sender owns the account, or the mail's mobile + email match it.
  const email = String(t.email || "").toLowerCase().trim();
  const mobile = normalizeMobile(t.mobile);
  const sender = String(mail.from.email || "").toLowerCase();
  let user = await User.findOne({ "basic.email": sender });
  if (!user && mobile.length === 10) {
    const byMobile = await User.findOne({ "basic.mobile": { $regex: `${mobile}$` } });
    if (byMobile && [sender, email].includes(String(byMobile.basic.email).toLowerCase())) user = byMobile;
  }
  const requested = t.changes ?? [];
  if (!user) {
    // Nothing to decide yet: ask for the details (owner, 29 Nov 2026). The owner hears only if they write 3+ times.
    doc.needsTeam = true;
    await propose("support", {
      type: "support.reply",
      title: `Reply to ${who}: which account?`,
      reason: `${t.summary} Requested: ${requested.map((c) => `${c.field} → ${c.value}`).join(", ") || "unclear"}. No account matches their email and mobile, so the reply asks for the registered mobile and email.`,
      effect: `Sends the drafted reply in ${t.language}. Nothing on any profile changes.`,
      payload: { to: mail.from.email, subject: mail.subject, inReplyTo: mail.messageId, draft: await draftReply(config, mail, "Ask them to reply from the email they registered with, and to give the mobile number they registered with, so we can find their account and make the change.") },
      ref,
      runAt: hoursFromNow(delay),
    });
    return;
  }
  doc.matchedUser = user._id;
  const ownEmail = sender === String(user.basic.email).toLowerCase();
  const auto = [];
  const manual = [];
  const selfEdit = [];
  const taken = [];
  const notOwn = [];
  for (const c of requested) {
    const def = AUTO_FIELDS[c.field];
    if (SELF_EDIT[c.field]) {
      selfEdit.push(SELF_EDIT[c.field]);
      continue;
    }
    const value = cleanChange(c.field, c.value);
    if (value == null) {
      manual.push(c);
      continue;
    }
    if (def.identity && !ownEmail) {
      notOwn.push(def.label.toLowerCase());
      continue;
    }
    if (await takenByOther(c.field, value, user._id)) {
      taken.push(`${def.label.toLowerCase()} ${showValue(c.field, value)}`);
      continue;
    }
    const from = showValue(c.field, user.get(def.path));
    if (from === showValue(c.field, value)) continue;
    auto.push({ field: c.field, path: def.path, label: def.label, value: showValue(c.field, value), from });
  }
  const member = `${user.basic.fullName} (${user.basic.uniqueId ?? user.basic.email})`;
  const genderChange = auto.find((a) => a.field === "gender");
  const emailChange = auto.find((a) => a.field === "email");
  const say = [
    auto.length ? `Confirm we have updated their profile: ${auto.map((a) => `${a.label} is now ${a.value}`).join("; ")}.` : "",
    emailChange ? ` From now on they log in with ${emailChange.value} (same password).` : "",
    genderChange ? ` Their matches now show ${genderChange.value === "Male" ? "brides" : "grooms"}.` : "",
    selfEdit.length ? ` They can change their ${selfEdit.join(", ")} themselves: log in, open Profile (top menu), edit it and press "Save profile".` : "",
    notOwn.length ? ` For safety we change the ${notOwn.join(" and ")} only when the request comes from the email registered on the account: ask them to send the same request from that email.` : "",
    taken.length ? ` The ${taken.join(" and ")} is already used by another account, so we couldn't use it: ask them to check it, or give another one.` : "",
    manual.length && auto.length ? " Say the other change they asked for will be updated shortly." : "",
  ].join("").trim();
  const reasonBits = `${notOwn.length ? ` Not sent from the registered email (${user.basic.email}), so ${notOwn.join(" and ")} isn't changed.` : ""}${taken.length ? ` Already used by another account: ${taken.join(", ")}.` : ""}${selfEdit.length ? ` Told how to change ${selfEdit.join(", ")} themselves.` : ""}`;
  if (auto.length) {
    doc.draft = await draftReply(config, mail, say);
    await propose("support", {
      type: "support.profile_change",
      title: `Update ${member}: ${auto.map((a) => `${a.label} → ${a.value}`).join(", ")}`,
      reason: `${t.summary} Sent from the account's own email${ownEmail ? "" : " details (mobile + email match)"}.${reasonBits}`,
      effect: `Changes ${auto.map((a) => `${a.label} ${a.from} → ${a.value}`).join("; ")} and replies in ${t.language}${emailChange ? " (to the old and the new email)" : ""}. Undo restores the old values.`,
      payload: { userId: String(user._id), changes: auto, to: mail.from.email, subject: mail.subject, inReplyTo: mail.messageId, draft: doc.draft, ...(emailChange ? { alsoTo: emailChange.value } : {}) },
      ref,
      runAt: hoursFromNow(delay),
    });
  } else if (say && !manual.length) {
    // Nothing to change here, but the reply settles it: how to do it themselves, or what we need first.
    doc.draft = await draftReply(config, mail, say);
    if (notOwn.length || taken.length) doc.needsTeam = true;
    await propose("support", {
      type: "support.reply",
      title: `Reply to ${who}: profile change`,
      reason: `${t.summary}${reasonBits}`,
      effect: `Sends the drafted reply in ${t.language}. Nothing on the profile changes.`,
      payload: { to: mail.from.email, subject: mail.subject, inReplyTo: mail.messageId, draft: doc.draft },
      ref,
      runAt: hoursFromNow(delay),
    });
  }
  if (manual.length || !requested.length) {
    doc.needsTeam = true;
    await propose("support", {
      type: "support.reply",
      status: "needs_you",
      title: `Profile change for ${member} needs you`,
      reason: `${t.summary} Change by hand in Members: ${manual.map((c) => `${c.field} → ${c.value}`).join(", ") || "request unclear"}.${reasonBits} The agent doesn't change these fields (fixed choices, or the value wasn't clear).`,
      effect: "Waits for you. After changing it in Members, approve to send the reply.",
      payload: {
        to: mail.from.email,
        subject: mail.subject,
        inReplyTo: mail.messageId,
        draft: await draftReply(config, mail, `Confirm we have updated their profile as asked (${manual.map((c) => `${c.field}: ${c.value}`).join("; ") || "their request"}).${!auto.length && say ? ` Also: ${say}` : ""}`),
      },
      ref: { kind: "mail-manual", id: String(doc._id) },
    });
  }
};

/** Sent when even a fresh draft comes back empty (it asks, never promises). */
export const GENERIC_FALLBACK =
  "Thank you for writing to us. So that we can help you properly, please reply with a few words about what you need, along with the mobile number and email address you registered with.\n\nTeam Seetha Rama Kalyana";

/** A reply written now from the mail behind a card (with the 2-day conversation), or "" when it can't be. */
export const redraftFromMail = async (mailId) => {
  const m = mailId ? await OpsMail.findById(mailId).lean() : null;
  if (!m) return "";
  const history = await recentConversation(m.from?.email, { exceptIds: [m._id] }).catch(() => "");
  const text = history ? withHistory(m.text || "", history) : m.text || "";
  const { reply } = await draftAnswer(await getConfig(), { ...m, text, language: m.language || "English" }, "write").catch(() => ({ reply: "" }));
  return reply?.trim() ? tidyReply(reply) : "";
};

/**
 * Once (owner, 4 Dec 2026): replies already waiting to go out are rewritten with
 * the last 2 days of conversation, when there is any. Drafts the owner edited
 * (decidedBy set) are left alone. Returns how many were rewritten.
 */
export const redraftWithConversation = async (now = Date.now()) => {
  const cards = await OpsAction.find({ module: "support", type: "support.reply", status: "scheduled", "ref.kind": "mail", decidedBy: { $in: [null, "agent"] } });
  let n = 0;
  for (const a of cards) {
    const m = await OpsMail.findById(a.ref.id).select("from").lean();
    if (!m || !(await recentConversation(m.from?.email, { exceptIds: [m._id], now }))) continue;
    const draft = await redraftFromMail(a.ref.id);
    if (!draft) continue;
    await OpsAction.updateOne({ _id: a._id }, { $set: { "payload.draft": draft, reason: `${a.reason ?? ""} Rewritten to follow on from their earlier mails.`.trim() } });
    n += 1;
  }
  return n;
};

const sendDraft = async (action) => {
  const p = action.payload;
  // A card that reached its time with no draft (3 Dec 2026: two replies failed this way) is written
  // now from their mail, or gets the plain fallback: it never fails for that reason.
  if (!p.draft?.trim()) {
    p.draft = (action.ref?.kind === "mail" ? await redraftFromMail(action.ref.id) : "") || GENERIC_FALLBACK;
    await OpsAction.updateOne({ _id: action._id }, { $set: { "payload.draft": p.draft } }).catch(() => {});
  }
  // Every reply leaves as a proper email, even a draft edited by hand into one block (owner, 29 Nov 2026).
  const r = await sendMail({ to: p.to, subject: p.subject, text: tidyReply(p.draft), inReplyTo: p.inReplyTo });
  if (action.ref?.id) await OpsMail.updateOne({ _id: action.ref.id }, { status: "replied" });
  return r;
};

handle("support.reply", sendDraft);
handle("support.refund", sendDraft);

handle("support.profile_change", async (action) => {
  const user = await User.findById(action.payload.userId);
  if (!user) throw new Error("The account no longer exists");
  const previous = [];
  for (const c of action.payload.changes) {
    const value = cleanChange(c.field, c.value);
    if (value == null) throw new Error(`${c.label} "${c.value}" isn't a valid value`);
    if (await takenByOther(c.field, value, user._id)) throw new Error(`${c.label} ${c.value} is already used by another account`);
    previous.push({ path: c.path, value: user.get(c.path) ?? null });
    user.set(c.path, value);
  }
  await user.save();
  await sendDraft(action);
  // An email change: the new address gets the same confirmation.
  if (action.payload.alsoTo) {
    await sendMail({ to: action.payload.alsoTo, subject: action.payload.subject, text: tidyReply(action.payload.draft) }).catch((err) => console.error("[ops] profile change copy", err.message));
  }
  return { userId: String(user._id), previous };
});

handleUndo("support.profile_change", async (action) => {
  const user = await User.findById(action.payload.userId);
  if (!user) throw new Error("The account no longer exists");
  for (const p of action.result?.previous ?? []) user.set(p.path, p.value);
  await user.save();
});

handle("support.verify", async (action) => {
  const user = await User.findById(action.payload.userId);
  if (!user) throw new Error("The account no longer exists");
  if (!user.isVerified) {
    user.isVerified = true;
    await user.save();
    notify({
      to: [{ email: user.basic.email }],
      template_id: "profile_verified_3",
      variables: { userName: user.basic.fullName, email: user.basic.email, mobile: user.basic.mobile },
    });
  }
  await sendDraft(action);
  return { verified: true, userId: String(user._id) };
});
