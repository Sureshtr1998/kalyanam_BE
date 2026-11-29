import User from "../models/User.js";
import { AdSnapshot, OpsAction, OpsConfig, OpsCreative, getConfig } from "./models.js";
import { ask } from "./claude.js";
import { handle, handleUndo, notice, propose } from "./actions.js";
import { REQUIRED_LANGUAGES, languageOf } from "./adsEngine.js";
import { CLAIM_RULES, creativeFieldsFor, launchSpec, trackingOf, withUtmContent } from "./adsCreative.js";
import {
  copyAdsetInto,
  createAd,
  createCampaignLike,
  createCreative,
  createPixelAudience,
  fetchAdPicture,
  fetchAds,
  fetchStructure,
  setStatus,
  updateEntity,
} from "./meta.js";
import { PIXEL } from "../utils/metaCapi.js";

/*
 * The come-back test (owner, 29 Nov 2026): ads only for people who started
 * registering (the pixel's "Lead", fired after the first step) in the last
 * 14 days and didn't pay. It is its own small campaign, so the four language
 * campaigns and their learning are never touched.
 *
 *  - One ad set (all India; the audience is the targeting), one ad per
 *    language: each language's best ad, with a short "your registration is
 *    waiting" opening line in that language, and its own utm_content
 *    (kn_comeback_1130), so its sign-ups are counted from our own database.
 *  - People in their first 24 hours are left to the reminder mails.
 *  - Everything is created PAUSED; the owner approves the launch card.
 *  - Judged on real sign-ups: stopped by itself if a member costs more than
 *    ₹250 after ₹5,000 spent; after 14 days it's kept (the learning system then
 *    moves its budget, ₹300–₹1,500) or stopped. Each outcome reaches WhatsApp.
 */

const DAY = 86400000;
export const COMEBACK = {
  name: "SRK | Come back",
  adsetName: "Started, didn't pay · 14 days",
  budget: 700,
  audienceDays: 14,
  testDays: 14,
  stopAfterSpend: 5000,
  maxCost: 250,
  // The learning system's range once it's proven.
  min: 300,
  max: 1500,
};
const CODES = { Kannada: "kn", Telugu: "te", Tamil: "ta", Hindi: "hi" };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const money = (n) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/** Each language's best running ad over the last 21 days: cheapest per member with 3+ members, else the one with most members. */
export const bestAdPerLanguage = async (campaigns) => {
  const since = day(Date.now() - 21 * DAY);
  const [rows, ads] = await Promise.all([
    AdSnapshot.aggregate([
      { $match: { level: "ad", date: { $gte: since } } },
      { $group: { _id: "$entityId", name: { $first: "$name" }, campaignId: { $first: "$campaignId" }, spend: { $sum: "$spend" }, paid: { $sum: "$paid" } } },
    ]),
    fetchAds().catch(() => []),
  ]);
  const running = new Set(ads.filter((a) => a.effective_status === "ACTIVE").map((a) => a.id));
  const out = [];
  for (const language of REQUIRED_LANGUAGES) {
    const ids = new Set(campaigns.filter((c) => languageOf(c.name) === language).map((c) => c.id));
    const mine = rows.filter((r) => ids.has(r.campaignId) && (!running.size || running.has(r._id)) && r.spend > 0);
    const proven = mine.filter((r) => r.paid >= 3).sort((a, b) => a.spend / a.paid - b.spend / b.paid);
    const pick = proven[0] ?? mine.sort((a, b) => b.paid - a.paid)[0];
    if (pick) out.push({ language, adId: pick._id, name: pick.name, spend: pick.spend, paid: pick.paid });
  }
  return out;
};

/** A short, warm opening line per language (no pressure, no discounts, only allowed claims). */
const writeOpeners = async (languages) => {
  const out = await ask({
    task: "ads.comeback",
    tier: "ads",
    system: `You write one opening line for Meta ads shown only to families who started registering on Seetha Rama Kalyana (a Hindu matrimony site) in the last two weeks but didn't finish.
${CLAIM_RULES}
Rules: warm and respectful, like a reminder from someone who wants to help; in the language and native script given; at most 90 characters; no discount, deadline, "limited", urgency or guilt; no claim beyond the facts above. Give an English translation for each.`,
    prompt: `Languages: ${languages.join(", ")}. One line each, e.g. the meaning "Your registration is waiting · ₹351 a year".`,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["openers"],
      properties: {
        openers: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["language", "line", "english"], properties: { language: { type: "string" }, line: { type: "string" }, english: { type: "string" } } },
        },
      },
    },
    // Room for the model's thinking as well as the answer (800 was cut off, 29 Nov 2026).
    maxTokens: 4000,
  });
  // "Kannada (Kannada script)" or "kannada" still counts as Kannada.
  const byLanguage = {};
  for (const o of out?.openers ?? []) {
    const lang = languages.find((l) => String(o.language ?? "").toLowerCase().startsWith(l.toLowerCase()));
    if (lang && o.line && o.line.length <= 120) byLanguage[lang] = o;
  }
  return byLanguage;
};

/** The opening lines, with one retry for any language that came back without one. */
const openersFor = async (languages) => {
  const first = await writeOpeners(languages).catch(() => ({}));
  const missing = languages.filter((l) => !first[l]);
  if (!missing.length) return first;
  const second = await writeOpeners(missing).catch(() => ({}));
  return { ...first, ...second };
};

const mmdd = () => {
  const d = new Date(Date.now() + 5.5 * 3600000);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
};

/**
 * Builds the whole test in Meta, paused, and puts one card in Needs you to
 * approve it. Nothing spends until the card is approved.
 */
export const prepareComeback = async () => {
  const config = await getConfig();
  const cb = config.ads?.comeback ?? {};
  // A test not started yet can be rebuilt (e.g. its opening lines were missing): the old one is removed first.
  if (cb.rebuild && cb.state === "ready") {
    if (cb.campaignId) await setStatus(cb.campaignId, "DELETED").catch(() => {});
    await OpsAction.updateMany({ type: "ads.comeback_launch", status: "needs_you" }, { $set: { status: "cancelled", decidedBy: "agent", error: "Replaced: rebuilt with its opening lines." } });
    cb.state = "failed";
    delete cb.campaignId;
  }
  if (cb.state && !["failed", "stopped"].includes(cb.state)) return { skipped: `The come-back test is already ${cb.state}` };

  const structure = await fetchStructure();
  const languageCampaigns = structure.campaigns.filter((c) => c.status === "ACTIVE" && REQUIRED_LANGUAGES.includes(languageOf(c.name)));
  if (!languageCampaigns.length) throw new Error("No running language campaign to copy the setup from");
  const best = await bestAdPerLanguage(languageCampaigns);
  if (best.length < 2) throw new Error("Not enough running ads with results to copy (needs at least 2 languages)");
  const base = languageCampaigns.find((c) => languageOf(c.name) === "Kannada") ?? languageCampaigns[0];
  const baseAdset = structure.adsets.find((s) => s.campaignId === base.id && s.status === "ACTIVE");
  if (!baseAdset) throw new Error(`${base.name} has no running ad set to copy the setup from`);

  const openers = await openersFor(best.map((b) => b.language));
  let campaignId = null;
  try {
    // An audience made by an earlier try is reused.
    const audienceId = cb.audienceId ?? await createPixelAudience({
      name: "SRK | Started registering, didn't pay (14 days)",
      pixelId: PIXEL(),
      include: { event: "Lead", days: COMEBACK.audienceDays },
      // Paid already (any time in 6 months), or started in the last day (the reminder mails have them).
      exclude: [
        { event: "CompleteRegistration", days: 180 },
        { event: "Lead", days: 1 },
      ],
    });
    // Saved at once: if the build is cut off (time limit), the next try knows the audience and retries.
    await OpsConfig.updateOne(
      { _id: "ops" },
      { $set: { "ads.comeback": { ...cb, audienceId, state: "failed", error: "Interrupted while building", at: new Date(), attempts: cb.attempts ?? 0 } } }
    );
    // Made fresh, not copied: Meta allows one copy call per 30 seconds, kept for the ad set below.
    const made = await createCampaignLike(base.id, { name: COMEBACK.name, dailyBudget: COMEBACK.budget });
    campaignId = made.id;
    if (!campaignId) throw new Error("Meta didn't return the new campaign");
    const campaignBudget = made.campaignBudget ? COMEBACK.budget : null;
    const adsetId = await copyAdsetInto(baseAdset.id, campaignId);
    if (!adsetId) throw new Error("Meta didn't return the copied ad set");
    await updateEntity(adsetId, {
      name: COMEBACK.adsetName,
      // The audience is the targeting: all of India, ages 18–65, no Advantage+ widening.
      targeting: JSON.stringify({
        geo_locations: { countries: ["IN"] },
        age_min: 18,
        age_max: 65,
        custom_audiences: [{ id: audienceId }],
        targeting_automation: { advantage_audience: 0 },
      }),
      ...(campaignBudget == null ? { daily_budget: COMEBACK.budget * 100 } : {}),
    });

    const adIds = [];
    const creativeIds = [];
    for (const b of best) {
      const spec = await launchSpec(b.adId);
      const ld = spec.object_story_spec.link_data;
      const utm = `${CODES[b.language]}_comeback_${mmdd()}`;
      const tagged = withUtmContent(ld.link, spec.url_tags, utm);
      const opener = openers[b.language];
      const message = opener ? `${opener.line}\n\n${ld.message ?? ""}`.trim() : ld.message ?? "";
      const creative = await createCreative(
        creativeFieldsFor(spec, { name: `Ops | Come back | ${b.language}`, link: tagged.link, urlTags: tagged.urlTags, hash: ld.image_hash, message, title: ld.name })
      );
      if (!creative?.id) throw new Error(`${b.language} ad: Meta didn't return the creative`);
      const tracking = await trackingOf(b.adId);
      const adId = await createAd({
        name: `${CODES[b.language].toUpperCase()}-COMEBACK ${utm}`,
        adset_id: adsetId,
        creative: { creative_id: creative.id },
        status: "PAUSED",
        ...tracking,
      });
      adIds.push(adId);
      const doc = await OpsCreative.create({
        campaignId,
        campaignName: COMEBACK.name,
        adsetId,
        adsetName: COMEBACK.adsetName,
        language: b.language,
        baseAdId: b.adId,
        audience: "Started, didn't pay",
        primaryText: message,
        title: ld.name,
        translation: opener ? `Opening line added: "${opener.english}". The rest is the ${b.language} ad that brings members cheapest (${b.paid} members in 21 days).` : undefined,
        utmContent: utm,
        imageUrl: await fetchAdPicture(b.adId),
        status: "ready",
        metaCreativeId: creative.id,
        adId,
        idea: "comeback",
      });
      creativeIds.push(String(doc._id));
    }

    await OpsConfig.updateOne(
      { _id: "ops" },
      { $set: { "ads.comeback": { state: "ready", campaignId, adsetId, audienceId, adIds, creativeIds, budget: COMEBACK.budget, preparedAt: new Date() } } }
    );
    const card = await propose("ads", {
      type: "ads.comeback_launch",
      status: "needs_you",
      runAt: new Date(),
      title: `Approve the come-back test: ${money(COMEBACK.budget)} a day for ${COMEBACK.testDays} days`,
      reason: `Ads only for people who started registering in the last ${COMEBACK.audienceDays} days and didn't pay (about 145 a day), skipping their first 24 hours, when the reminder mails reach them. One small campaign of its own, so your four language campaigns aren't touched. One ad per language: each language's best ad with a short "your registration is waiting" line. Tap to see the ads.`,
      effect: `On approval it starts at ${money(COMEBACK.budget)}/day. It stops by itself if a real member costs more than ${money(COMEBACK.maxCost)} after ${money(COMEBACK.stopAfterSpend)} spent. After ${COMEBACK.testDays} days it's kept or stopped, and you get a WhatsApp either way. At most ${money(COMEBACK.budget * COMEBACK.testDays)} for the test.`,
      payload: { campaignId, adsetId, adIds, creativeIds, dedupeKey: `comeback:${campaignId}` },
    });
    return { prepared: true, campaignId, ads: adIds.length, card: card?._id ?? null };
  } catch (err) {
    // A half-built test is removed so nothing stray sits in the account.
    if (campaignId) await setStatus(campaignId, "DELETED").catch(() => {});
    // Kept for the next try (at most 3, 30+ minutes apart): the reason, and the audience if it was made.
    const fresh = (await getConfig()).ads?.comeback ?? {};
    await OpsConfig.updateOne(
      { _id: "ops" },
      { $set: { "ads.comeback": { state: "failed", error: String(err.message).slice(0, 400), at: new Date(), attempts: (fresh.attempts ?? 0) + 1, audienceId: fresh.audienceId ?? cb.audienceId ?? null } } }
    );
    throw err;
  }
};

handle("ads.comeback_launch", async (action) => {
  const p = action.payload;
  for (const id of p.adIds ?? []) await setStatus(id, "ACTIVE");
  await setStatus(p.adsetId, "ACTIVE");
  await setStatus(p.campaignId, "ACTIVE");
  await OpsCreative.updateMany({ _id: { $in: p.creativeIds ?? [] } }, { $set: { status: "live", liveAt: new Date() } });
  await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.state": "testing", "ads.comeback.launchedAt": new Date() } });
  return { launched: true };
});

handleUndo("ads.comeback_launch", async (action) => {
  await setStatus(action.payload.campaignId, "PAUSED");
  await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.state": "stopped", "ads.comeback.stoppedAt": new Date(), "ads.comeback.why": "Undone by hand" } });
});

/** The test's result so far: spend from Meta, members from our own database (its ads' link tags). */
export const comebackResult = async (cb, now = Date.now()) => {
  const since = new Date(cb.launchedAt);
  const rows = await AdSnapshot.find({ level: "campaign", entityId: cb.campaignId, date: { $gte: day(since.getTime()) } }).lean();
  const spend = rows.reduce((t, r) => t + (r.spend || 0), 0);
  const members = await User.countDocuments({ createdAt: { $gte: since }, "acquisition.utmContent": { $regex: /_comeback_/i } });
  return { spend, members, cost: members ? spend / members : Infinity, days: (now - since.getTime()) / DAY };
};

/** Every ads read: stops a losing test early, and decides keep or stop after 14 days. */
export const watchComeback = async (now = Date.now()) => {
  const config = await getConfig();
  const cb = config.ads?.comeback;
  if (cb?.state !== "testing" || !cb.launchedAt) return null;
  const r = await comebackResult(cb, now);
  const line = `${money(r.spend)} spent, ${r.members} member${r.members === 1 ? "" : "s"} from its ads${r.members ? ` (${money(r.cost)} each)` : ""}.`;
  const stop = async (why, title) => {
    await setStatus(cb.campaignId, "PAUSED");
    await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.state": "stopped", "ads.comeback.stoppedAt": new Date(now), "ads.comeback.why": why, "ads.comeback.result": r } });
    await notice("ads", { type: "ads.comeback_result", title, reason: `${line} ${why}`, effect: "Paused. Your language campaigns were never touched.", payload: { dedupeKey: `comeback_result:${cb.campaignId}`, whatsapp: true } });
    return { stopped: true, ...r };
  };
  if (r.spend >= COMEBACK.stopAfterSpend && r.cost > COMEBACK.maxCost) {
    return stop(`A member cost more than ${money(COMEBACK.maxCost)}, so it stopped early.`, "The come-back test stopped early: too expensive");
  }
  if (r.days >= COMEBACK.testDays) {
    if (r.cost <= COMEBACK.maxCost) {
      await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.state": "proven", "ads.comeback.provenAt": new Date(now), "ads.comeback.result": r } });
      await notice("ads", {
        type: "ads.comeback_result",
        title: `The come-back test worked: kept running (${money(r.cost)} per member)`,
        reason: `${line} That's cheaper than finding new families, so it stays on.`,
        effect: `From now on the learning system sets its budget (${money(COMEBACK.min)}–${money(COMEBACK.max)} a day) the same careful way as the languages.`,
        payload: { dedupeKey: `comeback_result:${cb.campaignId}`, whatsapp: true },
      });
      return { kept: true, ...r };
    }
    return stop(`After ${COMEBACK.testDays} days a member still cost more than ${money(COMEBACK.maxCost)}.`, "The come-back test ended: not worth keeping");
  }
  return { testing: true, ...r };
};
