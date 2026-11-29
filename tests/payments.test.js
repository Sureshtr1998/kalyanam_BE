import { beforeEach, describe, expect, it, vi } from "vitest";
import razorpay from "../src/config/razorpay.js";
import { notify } from "../src/config/msg91Email.js";
import upStash, { publishQStash } from "../src/config/upStash.js";
import User from "../src/models/User.js";
import Broker from "../src/models/Broker.js";
import { DEFAULT_PRICING_LEVEL, PRICING_LEVELS } from "../src/utils/pricing.js";

// With no level saved the site runs at the default level.
const {
  astroFees: ASTRO_FEES,
  brokerRegistrationFee: BROKER_REGISTRATION_FEE,
  interestPacks: INTEREST_PACKS,
  referralFee: REFERRAL_REGISTRATION_FEE,
  registrationFee: REGISTRATION_FEE,
  registrationInterests: REGISTRATION_INTERESTS,
} = PRICING_LEVELS[DEFAULT_PRICING_LEVEL];
import {
  api,
  createBroker,
  createUser,
  paidOrder,
  registrationForm,
  tokenFor,
  webhookSignature,
} from "./helpers.js";

// registrationForm()'s photo, as if uploaded through /user-register/upload-images.
beforeEach(() => upStash.set("upload:asha", "1"));

const idProof = { url: "https://ik.example.test/asha.jpg", fileId: "asha" };
const brokerForm = { name: "Lakshmi", email: "l@example.test", phone: "9000000001", companyName: "LM", address: "Mysuru", caste: ["Brahmin"], password: "Secret@123", idProofs: [idProof] };
/** A partner sign-up whose email + number already passed /broker-verify-otp. */
const verifiedBroker = async (overrides = {}) => {
  const form = { ...brokerForm, ...overrides };
  await upStash.set("broker_verified:tok_test", JSON.stringify({ email: form.email, phone: form.phone }));
  return { ...form, verificationToken: "tok_test" };
};

const storedOrder = (orderId) => upStash.get(`rzp_order:${orderId}`);

// /create-order is rate limited per client IP; give each call its own so the
// suite doesn't trip the limiter (it has its own test below).
let ipSeq = 0;
const freshIp = () => `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

const createOrder = (body, token, ip = freshIp()) => {
  const req = api().post("/api/create-order").set("X-Forwarded-For", ip);
  if (token) req.set("x-auth-token", token);
  return req.send(body);
};

const astroRequest = (overrides = {}) => ({
  consultationMode: "Overview",
  name: "Asha Rao",
  place: "Mysuru, Karnataka, India",
  lat: 12.3,
  lng: 76.6,
  gender: "Female",
  dob: "1996-05-20T10:30",
  ...overrides,
});

describe("POST /create-order (pricing)", () => {
  it("prices a registration on the server and stores the validated form", async () => {
    const res = await createOrder({ purpose: "registration", registration: registrationForm() });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ amount: REGISTRATION_FEE * 100, currency: "INR", userEmail: "asha@example.test" });
    const record = await storedOrder(res.body.orderId);
    expect(record).toMatchObject({ purpose: "registration", amount: REGISTRATION_FEE, interests: REGISTRATION_INTERESTS });
    // The plain password never reaches Redis.
    expect(JSON.stringify(record)).not.toContain("Secret@123");
    expect(record.registration.passwordHash).toMatch(/^\$2[aby]\$/);
  });

  it("ignores any amount the browser sends", async () => {
    const res = await createOrder({ purpose: "interest", pack: "basic", amount: 1 }, tokenFor(await createUser()));
    expect(res.status).toBe(200);
    expect(razorpay.orders.create).toHaveBeenCalledWith(expect.objectContaining({ amount: INTEREST_PACKS.basic.amount * 100 }));
  });

  it("gives the referral price for an active partner's code", async () => {
    const broker = await createBroker();
    const res = await createOrder({ purpose: "registration", registration: registrationForm({ referralId: broker.referralId.toLowerCase() }) });
    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(REFERRAL_REGISTRATION_FEE * 100);
  });

  it("rejects unknown and self-referral codes before payment", async () => {
    const unknown = await createOrder({ purpose: "registration", registration: registrationForm({ referralId: "NOPE123" }) });
    expect(unknown.status).toBe(400);
    expect(unknown.body.msg).toBe("Invalid referral ID");

    const broker = await createBroker({ email: "asha@example.test" });
    const self = await createOrder({ purpose: "registration", registration: registrationForm({ referralId: broker.referralId }) });
    expect(self.status).toBe(400);
    expect(razorpay.orders.create).not.toHaveBeenCalled();
  });

  it("does not take money for a registration that would fail", async () => {
    await createUser({ basic: { email: "asha@example.test" } });
    const cases = [
      registrationForm(), // email taken
      registrationForm({ email: "new@example.test", mobile: "123" }),
      registrationForm({ email: "new@example.test", dob: "2015-01-01" }),
      registrationForm({ email: "new@example.test", images: [] }),
      registrationForm({ email: "new@example.test", password: "123" }),
    ];
    for (const registration of cases) {
      const res = await createOrder({ purpose: "registration", registration });
      expect(res.status).toBe(400);
    }
    expect(razorpay.orders.create).not.toHaveBeenCalled();
  });

  it("requires login for interest packs and astrology", async () => {
    expect((await createOrder({ purpose: "interest", pack: "basic" })).status).toBe(401);
    expect((await createOrder({ purpose: "astro", astro: astroRequest() })).status).toBe(401);
  });

  it("prices each interest pack, and rejects unknown ones", async () => {
    const token = tokenFor(await createUser());
    for (const [pack, plan] of Object.entries(INTEREST_PACKS)) {
      const res = await createOrder({ purpose: "interest", pack }, token);
      expect(res.body.amount).toBe(plan.amount * 100);
    }
    expect((await createOrder({ purpose: "interest", pack: "gold" }, token)).status).toBe(400);
  });

  it("prices every astrology mode", async () => {
    const token = tokenFor(await createUser());
    const extras = {
      Personalized: { query: "When will I get married?" },
      "Kundli Matching": { mName: "Ravi", mPlace: "Udupi", mLat: 13.3, mLng: 74.7, mGender: "Male", mDob: "1993-02-11T06:00" },
    };
    for (const [mode, fee] of Object.entries(ASTRO_FEES)) {
      const res = await createOrder({ purpose: "astro", astro: astroRequest({ consultationMode: mode, ...extras[mode] }) }, token);
      expect(res.status, mode).toBe(200);
      expect(res.body.amount).toBe(fee * 100);
    }
    expect((await createOrder({ purpose: "astro", astro: astroRequest({ consultationMode: "Free" }) }, token)).status).toBe(400);
  });

  it("prices partner registration", async () => {
    const res = await createOrder({
      purpose: "broker",
      broker: await verifiedBroker(),
    });
    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(BROKER_REGISTRATION_FEE * 100);
  });

  it("charges ₹1 to accounts in TEST_PAYMENT_EMAILS", async () => {
    const res = await createOrder({ purpose: "registration", registration: registrationForm({ email: "rupee@example.test" }) });
    expect(res.body.amount).toBe(100);
    expect((await storedOrder(res.body.orderId)).amountCharged).toBe(1);
  });

  it("charges admins ₹1 for anything", async () => {
    const token = tokenFor(await createUser({ rest: { isAdmin: true } }));
    const astro = await createOrder({ purpose: "astro", astro: astroRequest({ consultationMode: "Personalized", query: "Career?" }) }, token);
    const pack = await createOrder({ purpose: "interest", pack: "premium" }, token);
    for (const res of [astro, pack]) {
      expect(res.body.amount).toBe(100);
      expect((await storedOrder(res.body.orderId)).amountCharged).toBe(1);
    }
  });

  it("rejects an unknown purpose", async () => {
    const res = await createOrder({ purpose: "donation" }, tokenFor(await createUser()));
    expect(res.status).toBe(400);
  });

  it("rate limits order creation per client", async () => {
    const statuses = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await createOrder({ purpose: "donation" }, undefined, "203.0.113.7")).status);
    }
    expect(statuses.slice(0, 30).every((s) => s !== 429)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  it("keeps rate-limit counters in Redis, shared across instances", async () => {
    await createOrder({ purpose: "donation" }, undefined, "203.0.113.8");
    expect(upStash.eval).toHaveBeenCalledWith(expect.any(String), ["rl:order:203.0.113.8"], [String(10 * 60 * 1000)]);
  });

  it("lets requests through when Redis is unavailable", async () => {
    vi.mocked(upStash.eval).mockRejectedValueOnce(new Error("redis down"));
    const res = await createOrder({ purpose: "donation" }, undefined, "203.0.113.9");
    // Reached the handler (anonymous, so "please log in") instead of a 429/500.
    expect(res.status).toBe(401);
  });
});

describe("POST /user-register (registration fulfilment)", () => {
  const paidRegistration = async (form = registrationForm()) => {
    const { body } = await createOrder({ purpose: "registration", registration: form });
    return body.orderId;
  };

  it("creates the member from the stored order and logs them in", async () => {
    const orderId = await paidRegistration();
    const res = await api().post("/api/user-register").send({
      ...paidOrder(orderId),
      // Anything the browser adds after payment is ignored.
      fullName: "Hacker",
      interests: 9999,
    });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTypeOf("string");
    const user = await User.findOne({ "basic.email": "asha@example.test" });
    expect(user.basic.fullName).toBe("Asha Rao");
    expect(user.interests.totalNoOfInterest).toBe(REGISTRATION_INTERESTS);
    expect(user.transactions[0]).toMatchObject({ orderId, amountPaid: REGISTRATION_FEE });
    const record = await storedOrder(orderId);
    expect(record.fulfilled).toBe(true);
    expect(record.registration.passwordHash).toBeUndefined();
  });

  it("tells Meta about the sign-up from the server and saves where the member came from", async () => {
    const meta = [];
    const realFetch = globalThis.fetch;
    const token = process.env.META_ADS_TOKEN;
    process.env.META_ADS_TOKEN = "test-token";
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith("https://graph.facebook.com/")) {
        meta.push({ url: String(url), body: new URLSearchParams(String(init.body)) });
        return new Response(JSON.stringify({ events_received: 1 }));
      }
      return realFetch(url, init);
    };
    try {
      const { body } = await api()
        .post("/api/create-order")
        .set("X-Forwarded-For", "203.0.113.9")
        .set("User-Agent", "Mozilla/5.0 (Linux; Android 14) FB_IAB")
        .send({
          purpose: "registration",
          registration: registrationForm(),
          tracking: { fbp: "fb.1.1700000000000.123", fbc: "fb.1.1700000000000.AbC", utmSource: "meta", utmCampaign: "kn", utmContent: "kn_why351", landing: "/kn" },
        });
      const res = await api().post("/api/user-register").send(paidOrder(body.orderId));
      expect(res.status).toBe(200);
      expect(meta).toHaveLength(1);
      expect(meta[0].url).toMatch(/\/1199725088340553\/events$/);
      const [event] = JSON.parse(meta[0].body.get("data"));
      expect(event).toMatchObject({ event_name: "CompleteRegistration", event_id: body.orderId, action_source: "website", custom_data: { value: REGISTRATION_FEE, currency: "INR" } });
      expect(event.user_data).toMatchObject({ client_ip_address: "203.0.113.9", fbp: "fb.1.1700000000000.123", fbc: "fb.1.1700000000000.AbC" });
      // Contact details only as SHA-256 hashes.
      expect(event.user_data.em[0]).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(event)).not.toContain("asha@example.test");
      const user = await User.findOne({ "basic.email": "asha@example.test" }).lean();
      expect(user.acquisition).toMatchObject({ utmSource: "meta", utmContent: "kn_why351", landing: "/kn" });
    } finally {
      globalThis.fetch = realFetch;
      if (token === undefined) delete process.env.META_ADS_TOKEN;
      else process.env.META_ADS_TOKEN = token;
    }
  });

  it("is idempotent: browser and webhook retry create one account", async () => {
    const orderId = await paidRegistration();
    const first = await api().post("/api/user-register").send(paidOrder(orderId));
    const browserRetry = await api().post("/api/user-register").send(paidOrder(orderId));
    const webhookRetry = await api()
      .post("/api/user-register")
      .set("x-internal-secret", process.env.INTERNAL_ROUTE_SECRET)
      .send({ orderId, paymentId: `pay_${orderId}`, email: "asha@example.test" });

    expect([first.status, browserRetry.status, webhookRetry.status]).toEqual([200, 200, 200]);
    expect(await User.countDocuments({ "basic.email": "asha@example.test" })).toBe(1);
  });

  it("rejects a forged checkout signature", async () => {
    const orderId = await paidRegistration();
    const res = await api().post("/api/user-register").send({ orderId, paymentId: "pay_1", signature: "0".repeat(64) });
    expect(res.status).toBe(400);
    expect(res.body.msg).toBe("Payment verification failed");
    expect(await User.countDocuments()).toBe(0);
  });

  it("rejects a signature for a different payment id", async () => {
    const orderId = await paidRegistration();
    const { signature } = paidOrder(orderId, "pay_real");
    const res = await api().post("/api/user-register").send({ orderId, paymentId: "pay_other", signature });
    expect(res.status).toBe(400);
  });

  it("rejects an order created for something else", async () => {
    const token = tokenFor(await createUser());
    const { body } = await createOrder({ purpose: "interest", pack: "basic" }, token);
    const res = await api().post("/api/user-register").send(paidOrder(body.orderId));
    expect(res.status).toBe(400);
    expect(res.body.msg).toBe("This payment does not belong to this action");
  });

  it("returns 404 with the payment id when the order is unknown or expired", async () => {
    const res = await api().post("/api/user-register").send(paidOrder("order_missing", "pay_123"));
    expect(res.status).toBe(404);
    expect(res.body.msg).toContain("pay_123");
  });

  it("requires order and payment ids", async () => {
    expect((await api().post("/api/user-register").send({})).status).toBe(400);
  });
});

describe("POST /buy-interest (credit pack fulfilment)", () => {
  const buy = async (user, pack = "basic") => {
    const { body } = await createOrder({ purpose: "interest", pack }, tokenFor(user));
    return body.orderId;
  };

  it("adds the pack's credits once", async () => {
    const user = await createUser();
    const orderId = await buy(user, "premium");

    const first = await api().post("/api/buy-interest").set("x-auth-token", tokenFor(user)).send(paidOrder(orderId));
    const again = await api().post("/api/buy-interest").set("x-auth-token", tokenFor(user)).send(paidOrder(orderId));

    expect(first.status).toBe(200);
    expect(first.body.alreadyApplied).toBe(false);
    expect(again.body.alreadyApplied).toBe(true);
    const fresh = await User.findById(user._id);
    expect(fresh.interests.totalNoOfInterest).toBe(36 + INTEREST_PACKS.premium.interests);
    expect(fresh.transactions).toHaveLength(1);
  });

  it("will not apply another member's payment", async () => {
    const payer = await createUser();
    const other = await createUser();
    const orderId = await buy(payer);
    const res = await api().post("/api/buy-interest").set("x-auth-token", tokenFor(other)).send(paidOrder(orderId));
    expect(res.status).toBe(403);
    expect((await User.findById(other._id)).interests.totalNoOfInterest).toBe(36);
  });

  it("rejects a forged signature", async () => {
    const user = await createUser();
    const orderId = await buy(user);
    const res = await api()
      .post("/api/buy-interest")
      .set("x-auth-token", tokenFor(user))
      .send({ orderId, paymentId: "pay_x", signature: "bad" });
    expect(res.status).toBe(400);
  });
});

describe("POST /astro-data (astrology fulfilment)", () => {
  it("records the reading request and schedules it once", async () => {
    const user = await createUser();
    const token = tokenFor(user);
    const { body } = await createOrder({ purpose: "astro", astro: astroRequest() }, token);

    const first = await api().post("/api/astro-data").set("x-auth-token", token).send(paidOrder(body.orderId));
    await api().post("/api/astro-data").set("x-auth-token", token).send(paidOrder(body.orderId));

    expect(first.status).toBe(201);
    const fresh = await User.findById(user._id);
    expect(fresh.astrology).toHaveLength(1);
    expect(fresh.astrology[0].status).toBe("pending");
    expect(publishQStash).toHaveBeenCalledTimes(1);
    expect(publishQStash).toHaveBeenCalledWith("astrology", expect.objectContaining({ email: user.basic.email }), expect.any(String));
  });

  it("schedules an admin's reading immediately", async () => {
    const token = tokenFor(await createUser({ rest: { isAdmin: true } }));
    const { body } = await createOrder({ purpose: "astro", astro: astroRequest() }, token);
    await api().post("/api/astro-data").set("x-auth-token", token).send(paidOrder(body.orderId));
    expect(publishQStash).toHaveBeenCalledWith("astrology", expect.any(Object), "0s");
  });
});

describe("POST /broker-register (partner fulfilment)", () => {
  it("creates a pending partner once", async () => {
    const { body } = await createOrder({
      purpose: "broker",
      broker: await verifiedBroker(),
    });
    const first = await api().post("/api/broker-register").send(paidOrder(body.orderId));
    const again = await api().post("/api/broker-register").send(paidOrder(body.orderId));

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    const brokers = await Broker.find({ email: "l@example.test" });
    expect(brokers).toHaveLength(1);
    expect(brokers[0].status).toBe("pending");
    expect(brokers[0].referralId).toBeUndefined();
    expect(brokers[0].idProofs.map((p) => p.fileId)).toEqual(["asha"]);
  });

  it("keeps the ID proof when the webhook retry creates the partner", async () => {
    const { body } = await createOrder({ purpose: "broker", broker: await verifiedBroker() });
    // The internal retry sends no idProofs; they come from the stored order.
    const res = await api()
      .post("/api/broker-register")
      .set("x-internal-secret", process.env.INTERNAL_ROUTE_SECRET)
      .send({ orderId: body.orderId, paymentId: "pay_hook" });

    expect(res.status).toBe(201);
    const broker = await Broker.findOne({ email: "l@example.test" });
    expect(broker.idProofs.map((p) => p.fileId)).toEqual(["asha"]);
  });

  it("refuses an order whose ID proof wasn't uploaded through us", async () => {
    const res = await createOrder({
      purpose: "broker",
      broker: await verifiedBroker({ idProofs: [{ url: "https://evil.example/x.jpg", fileId: "nope" }] }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /razorpay-webhook", () => {
  const send = (payload, signature) => {
    const raw = JSON.stringify(payload);
    return api()
      .post("/api/razorpay-webhook")
      .set("Content-Type", "application/json")
      .set("x-razorpay-signature", signature ?? webhookSignature(raw))
      .send(raw);
  };
  const captured = (orderId) => ({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_hook", order_id: orderId } } },
  });

  it("rejects an unsigned or wrongly signed call", async () => {
    const res = await send(captured("order_x"), "bad");
    expect(res.status).toBe(400);
    expect(publishQStash).not.toHaveBeenCalled();
  });

  it("queues fulfilment for a captured payment the browser never reported", async () => {
    const { body } = await createOrder({ purpose: "registration", registration: registrationForm() });
    const res = await send(captured(body.orderId));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("queued");
    expect(publishQStash).toHaveBeenCalledWith("user-register", {
      orderId: body.orderId,
      paymentId: "pay_hook",
      email: "asha@example.test",
    });
  });

  it("does nothing for an order that is already fulfilled", async () => {
    const { body } = await createOrder({ purpose: "registration", registration: registrationForm() });
    await api().post("/api/user-register").send(paidOrder(body.orderId));
    const res = await send(captured(body.orderId));
    expect(res.body.status).toBe("nothing to do");
    expect(publishQStash).not.toHaveBeenCalled();
  });

  it("ignores other events", async () => {
    const res = await send({ event: "refund.created", payload: {} });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ignored");
  });

  it("a queued retry completes the registration with the internal secret", async () => {
    const { body } = await createOrder({ purpose: "registration", registration: registrationForm() });
    await send(captured(body.orderId));
    const [endpoint, payload] = vi.mocked(publishQStash).mock.calls[0];
    const res = await api().post(`/api/${endpoint}`).set("x-internal-secret", process.env.INTERNAL_ROUTE_SECRET).send(payload);
    expect(res.status).toBe(200);
    expect(await User.countDocuments({ "basic.email": "asha@example.test" })).toBe(1);
  });
});

describe("POST /manage/users/:id/refund", () => {
  const paidMember = () =>
    createUser({
      rest: {
        transactions: [
          { orderId: "order_r1", paymentId: "pay_r1", amountPaid: 499, noOfInterest: 10, note: "Interest Purchase" },
          { orderId: "admin_1", amountPaid: 0, noOfInterest: 5, note: "Credits added by admin" },
        ],
      },
    });
  const refund = (member, token, paymentId) =>
    api().post(`/api/manage/users/${member._id}/refund`).set("x-auth-token", token).send({ paymentId });

  it("refunds the full payment, records it and emails the member", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const member = await paidMember();
    const res = await refund(member, tokenFor(admin), "pay_r1");

    expect(res.status).toBe(200);
    expect(razorpay.payments.refund).toHaveBeenCalledWith("pay_r1", expect.objectContaining({ speed: "normal" }));
    // No amount sent: Razorpay refunds everything captured.
    expect(vi.mocked(razorpay.payments.refund).mock.calls[0][1]).not.toHaveProperty("amount");
    const t = (await User.findById(member._id)).transactions.find((x) => x.paymentId === "pay_r1");
    expect(t).toMatchObject({ refundId: "rfnd_pay_r1", amountRefunded: 499 });
    expect(t.refundedAt).toBeInstanceOf(Date);
    expect(res.body.member.stats.totalPaid).toBe(0);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        template_id: "payment_refund_3",
        variables: expect.objectContaining({ amount: 499, item: "Interest credits", paymentId: "pay_r1", refundId: "rfnd_pay_r1" }),
      })
    );
  });

  it("won't refund the same payment twice", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const member = await paidMember();
    await refund(member, tokenFor(admin), "pay_r1");
    const res = await refund(member, tokenFor(admin), "pay_r1");
    expect(res.status).toBe(400);
    expect(razorpay.payments.refund).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown payments and passes on Razorpay errors", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const member = await paidMember();
    expect((await refund(member, tokenFor(admin), "pay_nope")).status).toBe(404);

    vi.mocked(razorpay.payments.refund).mockRejectedValueOnce({ error: { description: "The payment has been fully refunded already" } });
    const res = await refund(member, tokenFor(admin), "pay_r1");
    expect(res.status).toBe(400);
    expect(res.body.msg).toMatch(/fully refunded/);
    const t = (await User.findById(member._id)).transactions.find((x) => x.paymentId === "pay_r1");
    expect(t.refundedAt).toBeUndefined();
  });

  it("is admin only", async () => {
    const member = await paidMember();
    const res = await refund(member, tokenFor(member), "pay_r1");
    expect(res.status).not.toBe(200);
    expect(razorpay.payments.refund).not.toHaveBeenCalled();
  });
});

describe("POST /manage/users/:id/verify", () => {
  it("emails the member once when their profile is verified", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const member = await createUser();
    const verify = (value) =>
      api().post(`/api/manage/users/${member._id}/verify`).set("x-auth-token", tokenFor(admin)).send({ value });

    expect((await verify(true)).status).toBe(200);
    expect(notify).toHaveBeenCalledWith({
      to: [{ email: member.basic.email }],
      template_id: "profile_verified_3",
      variables: { userName: member.basic.fullName, email: member.basic.email, mobile: member.basic.mobile },
    });
    await verify(true);
    await verify(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe("pricing levels", () => {
  const setLevel = async (level, token) => {
    const admin = token ?? tokenFor(await createUser({ rest: { isAdmin: true } }));
    return api().post("/api/manage/pricing").set("x-auth-token", admin).send({ level });
  };

  it("serves the default level until an admin picks one", async () => {
    const res = await api().get("/api/pricing");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ level: DEFAULT_PRICING_LEVEL, registrationFee: REGISTRATION_FEE });
  });

  it("lets only admins change the level, and only to a known one", async () => {
    const member = await createUser();
    expect((await setLevel(2, tokenFor(member))).status).toBe(404);
    expect((await setLevel(7)).status).toBe(400);
    expect((await api().get("/api/pricing")).body.level).toBe(DEFAULT_PRICING_LEVEL);

    const res = await setLevel(4);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ level: 4, updatedBy: expect.stringContaining("@") });
    expect((await api().get("/api/pricing")).body).toMatchObject({ level: 4, registrationFee: PRICING_LEVELS[4].registrationFee });
  });

  it("prices every new order at the live level", async () => {
    await setLevel(2);
    const l2 = PRICING_LEVELS[2];
    const reg = await createOrder({ purpose: "registration", registration: registrationForm() });
    expect(reg.body.amount).toBe(l2.registrationFee * 100);
    expect(await storedOrder(reg.body.orderId)).toMatchObject({ interests: l2.registrationInterests });

    const pack = await createOrder({ purpose: "interest", pack: "premium" }, tokenFor(await createUser()));
    expect(pack.body.amount).toBe(l2.interestPacks.premium.amount * 100);
  });

  it("keeps the price an order was created with after the level changes", async () => {
    const { body } = await createOrder({ purpose: "registration", registration: registrationForm() });
    await setLevel(4);
    expect((await api().post("/api/user-register").send(paidOrder(body.orderId))).status).toBe(200);
    const user = await User.findOne({ "basic.email": "asha@example.test" });
    expect(user.transactions[0].amountPaid).toBe(REGISTRATION_FEE);
    expect(user.interests.totalNoOfInterest).toBe(REGISTRATION_INTERESTS);
  });

  it("stores the level's commission on referred members", async () => {
    await setLevel(2);
    const broker = await createBroker();
    const { body } = await createOrder({ purpose: "registration", registration: registrationForm({ referralId: broker.referralId }) });
    expect(body.amount).toBe(PRICING_LEVELS[2].referralFee * 100);
    await api().post("/api/user-register").send(paidOrder(body.orderId));
    expect((await User.findOne({ "basic.email": "asha@example.test" })).commission).toBe(PRICING_LEVELS[2].brokerCommission);
  });

  describe("level 1 (free registration)", () => {
    beforeEach(() => setLevel(1));

    it("registers without payment and gives the starter credits", async () => {
      const res = await api().post("/api/user-register").send({ registration: registrationForm() });
      expect(res.status).toBe(200);
      expect(res.body.token).toBeTypeOf("string");
      const user = await User.findOne({ "basic.email": "asha@example.test" });
      expect(user.interests.totalNoOfInterest).toBe(PRICING_LEVELS[1].registrationInterests);
      expect(user.transactions).toHaveLength(0);
    });

    it("refuses to open a ₹0 checkout", async () => {
      const res = await createOrder({ purpose: "registration", registration: registrationForm() });
      expect(res.status).toBe(400);
      expect(razorpay.orders.create).not.toHaveBeenCalled();
    });

    it("still charges for packs and astrology", async () => {
      const res = await createOrder({ purpose: "interest", pack: "basic" }, tokenFor(await createUser()));
      expect(res.body.amount).toBe(PRICING_LEVELS[1].interestPacks.basic.amount * 100);
    });
  });

  it("refuses free registration at a paid level", async () => {
    const res = await api().post("/api/user-register").send({ registration: registrationForm() });
    expect(res.status).toBe(402);
    expect(await User.countDocuments()).toBe(0);
  });
});

describe("broker commission totals", () => {
  it("adds each member's own commission, counting older members at the legacy rate", async () => {
    const admin = tokenFor(await createUser({ rest: { isAdmin: true } }));
    const broker = await createBroker();
    await createUser({ basic: { referralId: broker.referralId } }); // legacy: no stored commission
    await createUser({ basic: { referralId: broker.referralId }, rest: { commission: 51 } });
    await createUser({ basic: { referralId: broker.referralId }, rest: { commission: 0 } });

    const list = await api().get("/api/manage/brokers").set("x-auth-token", admin);
    const row = list.body.brokers.find((b) => b.referralId === broker.referralId);
    expect(row).toMatchObject({ referred: 3, commissionDue: 152, commissionPaid: 0 });

    const settle = await api().post(`/api/manage/brokers/${broker._id}/settle`).set("x-auth-token", admin);
    expect(settle.body.msg).toBe("Marked ₹152 as paid (3 members)");
    const summary = await api().get("/api/manage/summary").set("x-auth-token", tokenFor(broker, "BROKER"));
    expect(summary.body.commission).toMatchObject({ referred: 3, earned: 152, paid: 152, due: 0 });
  });
});

describe("admin member search by payment", () => {
  it("finds who paid from a Razorpay payment or order ID", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const payer = await createUser({ rest: { transactions: [{ orderId: "order_FIND123", paymentId: "pay_FIND456", amountPaid: 351, note: "Registration" }] } });
    await createUser();
    for (const q of ["pay_FIND456", "order_FIND123"]) {
      const res = await api().get(`/api/manage/users?q=${q}`).set("x-auth-token", tokenFor(admin));
      expect(res.status).toBe(200);
      const body = JSON.stringify(res.body);
      expect(body).toContain(String(payer._id));
    }
  });
});
