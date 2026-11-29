import { beforeEach, describe, expect, it, vi } from "vitest";
import dbConnect from "../src/utils/dbConnect.js";

const ask = vi.fn(async () => "The learning phase needs about 50 results a week.");
vi.mock("../src/ops/claude.js", () => ({
  claudeConfigured: () => true,
  monthSpendUsd: async () => 0,
  spendSummary: async () => ({ totalUsd: 0, totalCalls: 0, monthUsd: 0, byTask: [] }),
  inrRate: async () => 88,
  ClaudeUnavailable: class extends Error {},
  ask,
}));

const { api, createUser, tokenFor } = await import("./helpers.js");
const { OpsAction, OpsConfig } = await import("../src/ops/models.js");

beforeEach(async () => {
  await dbConnect();
  ask.mockClear();
  await Promise.all([OpsAction.deleteMany({}), OpsConfig.deleteMany({})]);
});

describe("Agent → Ask chat", () => {
  it("is admin only", async () => {
    const member = await createUser();
    const res = await api().post("/api/manage/ops/chat").set("x-auth-token", tokenFor(member)).send({ messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(404);
    expect(ask).not.toHaveBeenCalled();
  });

  it("answers with the conversation so far and the business context, and changes nothing", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const res = await api()
      .post("/api/manage/ops/chat")
      .set("x-auth-token", tokenFor(admin))
      .send({
        messages: [
          { role: "assistant", content: "Hi! Ask me anything." },
          { role: "user", content: "What is the learning phase?" },
          { role: "assistant", content: "It is when Meta explores." },
          { role: "user", content: "How long does it last?" },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.answer).toMatch(/learning phase/);
    const call = ask.mock.calls[0][0];
    expect(call.task).toBe("chat.ask");
    expect(call.prompt).toBe("How long does it last?");
    // The greeting is dropped: turns start with the owner and alternate.
    expect(call.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(call.system).toMatch(/Seetha Rama Kalyana/);
    expect(call.system).toMatch(/You cannot change ads/);
    expect(await OpsAction.countDocuments()).toBe(0);
  });

  it("needs a question", async () => {
    const admin = await createUser({ rest: { isAdmin: true } });
    const res = await api().post("/api/manage/ops/chat").set("x-auth-token", tokenFor(admin)).send({ messages: [] });
    expect(res.status).toBe(400);
  });
});
