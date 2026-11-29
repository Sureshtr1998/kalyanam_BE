import { beforeEach, describe, expect, it, vi } from "vitest";

const meta = vi.hoisted(() => ({
  fetchStructure: vi.fn(),
  fetchAds: vi.fn(),
  createPixelAudience: vi.fn(async () => "aud_1"),
  createCampaignLike: vi.fn(async () => ({ id: "cmp_cb", campaignBudget: true })),
  copyAdsetInto: vi.fn(async () => "set_cb"),
  updateEntity: vi.fn(async () => ({ success: true })),
  fetchCampaignBudget: vi.fn(async () => 1700),
  setDailyBudget: vi.fn(async () => ({ success: true })),
  setStatus: vi.fn(async () => ({ success: true })),
  createCreative: vi.fn(async () => ({ id: "cr_new" })),
  createAd: vi.fn(async () => "ad_new"),
  fetchAdPicture: vi.fn(async () => "https://img.example/ad.jpg"),
  fetchCreativeSpec: vi.fn(async () => ({
    object_story_spec: { page_id: "p1", link_data: { link: "https://www.seetharamakalyana.in/kn?utm_content=kn09", message: "ಸೀತಾ ರಾಮ ಕಲ್ಯಾಣ", name: "₹351 a year", image_hash: "h1" } },
    url_tags: "utm_source=facebook&utm_medium=paid&utm_content=kn09",
  })),
  fetchAdTracking: vi.fn(async () => ({ tracking_specs: [{ "action.type": ["offsite_conversion"], fb_pixel: ["1199725088340553"] }] })),
}));
vi.mock("../src/ops/meta.js", async (orig) => ({ ...(await orig()), ...meta }));
vi.mock("../src/ops/claude.js", async (orig) => ({
  ...(await orig()),
  ask: vi.fn(async () => ({ openers: [{ language: "Kannada", line: "ನಿಮ್ಮ ನೋಂದಣಿ ಕಾಯುತ್ತಿದೆ · ₹351", english: "Your registration is waiting · ₹351" }] })),
}));

const { default: dbConnect } = await import("../src/utils/dbConnect.js");
const { AdSnapshot, OpsAction, OpsConfig, OpsCreative } = await import("../src/ops/models.js");
const { default: User } = await import("../src/models/User.js");
const { COMEBACK, prepareComeback, watchComeback } = await import("../src/ops/adsComeback.js");
const { execute } = await import("../src/ops/actions.js");
const { isComeback } = await import("../src/ops/adsEngine.js");
const { judgeLanguage } = await import("../src/ops/brain/adsBrain.js");

const DAY = 86400000;
const today = () => new Date().toISOString().slice(0, 10);

beforeEach(async () => {
  await dbConnect();
  await Promise.all([OpsAction.deleteMany({}), OpsConfig.deleteMany({}), OpsCreative.deleteMany({}), AdSnapshot.deleteMany({}), User.deleteMany({})]);
  await OpsConfig.updateOne({ _id: "ops" }, { $set: { "modes.ads": "live" } }, { upsert: true });
  for (const f of Object.values(meta)) f.mockClear();
  meta.fetchStructure.mockResolvedValue({
    campaigns: [
      { id: "c_kn", name: "SRK | Kannada", status: "ACTIVE", dailyBudget: 1700 },
      { id: "c_te", name: "SRK | Telugu", status: "ACTIVE", dailyBudget: 2100 },
    ],
    adsets: [
      { id: "s_kn", campaignId: "c_kn", status: "ACTIVE" },
      { id: "s_te", campaignId: "c_te", status: "ACTIVE" },
    ],
  });
  meta.fetchAds.mockResolvedValue([
    { id: "a_kn1", effective_status: "ACTIVE" },
    { id: "a_kn2", effective_status: "ACTIVE" },
    { id: "a_te1", effective_status: "ACTIVE" },
  ]);
  const d = today();
  await AdSnapshot.insertMany([
    { level: "ad", entityId: "a_kn1", campaignId: "c_kn", name: "KN-09", date: d, spend: 3000, paid: 20 },
    { level: "ad", entityId: "a_kn2", campaignId: "c_kn", name: "KN-03", date: d, spend: 3000, paid: 5 },
    { level: "ad", entityId: "a_te1", campaignId: "c_te", name: "TE-01", date: d, spend: 2000, paid: 6 },
  ]);
});

describe("the come-back test", () => {
  it("is built paused in its own campaign, from each language's best ad, and waits for the owner", async () => {
    const r = await prepareComeback();
    expect(r).toMatchObject({ prepared: true, campaignId: "cmp_cb", ads: 2 });
    // Its own audience: started (Lead) in 14 days, minus paid and minus the last day.
    expect(meta.createPixelAudience).toHaveBeenCalledWith(
      expect.objectContaining({ include: { event: "Lead", days: 14 }, exclude: [{ event: "CompleteRegistration", days: 180 }, { event: "Lead", days: 1 }] })
    );
    // Its own campaign, made fresh (Meta allows one copy call per 30 seconds), ₹700/day; the language campaigns are only read.
    expect(meta.createCampaignLike).toHaveBeenCalledWith("c_kn", { name: COMEBACK.name, dailyBudget: 700 });
    expect(meta.copyAdsetInto).toHaveBeenCalledTimes(1);
    expect(meta.setDailyBudget).not.toHaveBeenCalled();
    const targeting = JSON.parse(meta.updateEntity.mock.calls.find(([id]) => id === "set_cb")[1].targeting);
    expect(targeting).toMatchObject({ custom_audiences: [{ id: "aud_1" }], targeting_automation: { advantage_audience: 0 } });
    // Kannada's cheapest ad (KN-09), tagged as come-back, with the opening line; everything paused.
    expect(meta.fetchCreativeSpec).toHaveBeenCalledWith("a_kn1");
    const fields = meta.createCreative.mock.calls[0][0];
    expect(fields.url_tags).toMatch(/utm_content=kn_comeback_\d{4}/);
    expect(fields.object_story_spec.link_data.message).toMatch(/^ನಿಮ್ಮ ನೋಂದಣಿ/);
    expect(meta.createAd.mock.calls.every(([a]) => a.status === "PAUSED")).toBe(true);
    expect(meta.setStatus).not.toHaveBeenCalled();
    const card = await OpsAction.findOne({ type: "ads.comeback_launch" }).lean();
    expect(card).toMatchObject({ status: "needs_you", payload: { campaignId: "cmp_cb", adIds: ["ad_new", "ad_new"] } });
    expect((await OpsCreative.find({ campaignId: "cmp_cb" })).map((c) => c.status)).toEqual(["ready", "ready"]);
    // Only once.
    expect((await prepareComeback()).skipped).toMatch(/already ready/);
  });

  it("can be rebuilt before approval: the old campaign is removed and its card replaced", async () => {
    await prepareComeback();
    await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.rebuild": true } });
    meta.copyAdsetInto.mockClear();
    const r = await prepareComeback();
    expect(r.prepared).toBe(true);
    expect(meta.setStatus).toHaveBeenCalledWith("cmp_cb", "DELETED");
    const cards = await OpsAction.find({ type: "ads.comeback_launch" }).sort({ createdAt: 1 }).lean();
    expect(cards.map((c) => c.status)).toEqual(["cancelled", "needs_you"]);
  });

  it("removes a half-built test if Meta refuses a step", async () => {
    meta.createCreative.mockRejectedValueOnce(new Error("Meta said no"));
    await expect(prepareComeback()).rejects.toThrow(/Meta said no/);
    expect(meta.setStatus).toHaveBeenCalledWith("cmp_cb", "DELETED");
    expect((await OpsConfig.findById("ops").lean()).ads.comeback).toMatchObject({ state: "failed", attempts: 1, audienceId: "aud_1" });
    // The next try reuses the audience instead of making another.
    meta.createPixelAudience.mockClear();
    await prepareComeback();
    expect(meta.createPixelAudience).not.toHaveBeenCalled();
  });

  it("starts on approval, stops itself when too expensive, and tells the owner", async () => {
    await prepareComeback();
    const card = await OpsAction.findOne({ type: "ads.comeback_launch" });
    await execute(card._id, "owner");
    expect(meta.setStatus).toHaveBeenCalledWith("cmp_cb", "ACTIVE");
    const launched = new Date(Date.now() - 3 * DAY);
    await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.launchedAt": launched } });
    await AdSnapshot.create({ level: "campaign", entityId: "cmp_cb", name: COMEBACK.name, date: today(), spend: 5200, paid: 10 });
    await User.collection.insertOne({ createdAt: new Date(), basic: { email: "a@x.test", mobile: "9000000001", uniqueId: "SRKA1" }, acquisition: { utmMedium: "paid", utmContent: "kn_comeback_1130" } });
    const r = await watchComeback();
    expect(r.stopped).toBe(true);
    expect(meta.setStatus).toHaveBeenCalledWith("cmp_cb", "PAUSED");
    const note = await OpsAction.findOne({ type: "ads.comeback_result" }).lean();
    expect(note).toMatchObject({ payload: { whatsapp: true } });
    expect((await OpsConfig.findById("ops").lean()).ads.comeback.state).toBe("stopped");
  });

  it("is kept after 14 days when members came cheap, and the learning system then manages it within ₹300–₹1,500", async () => {
    await prepareComeback();
    await OpsConfig.updateOne({ _id: "ops" }, { $set: { "ads.comeback.state": "testing", "ads.comeback.launchedAt": new Date(Date.now() - 15 * DAY) } });
    await AdSnapshot.create({ level: "campaign", entityId: "cmp_cb", name: COMEBACK.name, date: today(), spend: 2000, paid: 10 });
    for (let i = 0; i < 12; i++) {
      await User.collection.insertOne({ createdAt: new Date(), basic: { email: `c${i}@x.test`, mobile: `90000001${String(i).padStart(2, "0")}`, uniqueId: `SRKC${i}` }, acquisition: { utmMedium: "paid", utmContent: "te_comeback_1130" } });
    }
    const r = await watchComeback();
    expect(r.kept).toBe(true);
    expect((await OpsConfig.findById("ops").lean()).ads.comeback.state).toBe("proven");
    // Its own range: never raised above ₹1,500.
    const days = Array.from({ length: 42 }, (_, i) => ({ date: `d${i}`, spend: 1450, paid: 20 }));
    const v = judgeLanguage({ unit: { id: "cmp_cb", name: COMEBACK.name, level: "campaign", dailyBudget: 1450, lastChangeAt: new Date(Date.now() - 30 * DAY), floor: 300, cap: 1500 }, days, calib: 1, value: 285, params: { margin: 0.9, adsModelVar: 0.03, adsBetaPrior: 0.7 } });
    expect(v.action === "hold" || v.to <= 1500).toBe(true);
  });

  it("is left alone by the language rules", () => {
    expect(isComeback("SRK | Come back")).toBe(true);
    expect(isComeback("SRK | Kannada")).toBe(false);
  });
});
