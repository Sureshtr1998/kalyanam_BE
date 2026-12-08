import { afterEach, describe, expect, it, vi } from "vitest";

/** 8 Dec 2026: publishing straight after creating the container failed with subcode 2207027. */
describe("Instagram publish waits for the media container", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const setup = (statuses, publishFailures = 0) => {
    process.env.META_ADS_TOKEN = "t";
    process.env.META_PAGE_ID = "page1";
    process.env.META_IG_USER_ID = "ig1";
    const calls = [];
    let publishCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const u = new URL(url);
        const path = u.pathname.replace(/\/v\d+\.\d+/, "");
        calls.push(`${init.method} ${path}`);
        let body;
        if (path === "/page1") body = { access_token: "pt" };
        else if (path === "/ig1/media") body = { id: "c1" };
        else if (path === "/c1") body = { status_code: statuses.shift() ?? "FINISHED" };
        else if (path === "/ig1/media_publish") {
          publishCalls++;
          if (publishCalls <= publishFailures) {
            return { ok: false, status: 400, json: async () => ({ error: { message: "Media ID is not available", code: 9007, error_subcode: 2207027 } }) };
          }
          body = { id: "m1" };
        }
        return { ok: true, json: async () => body };
      })
    );
    return calls;
  };

  it("polls until FINISHED before publishing", async () => {
    const calls = setup(["IN_PROGRESS", "IN_PROGRESS", "FINISHED"]);
    const { publishContainer, pageToken } = await import("../src/ops/meta.js");
    await expect(publishContainer("c1", await pageToken(), { stepMs: 1 })).resolves.toEqual({ id: "m1" });
    expect(calls.filter((c) => c === "GET /c1")).toHaveLength(3);
    expect(calls.at(-1)).toBe("POST /ig1/media_publish");
  });

  it("retries the publish when Meta still says not ready", async () => {
    const calls = setup(["FINISHED"], 2);
    const { publishContainer } = await import("../src/ops/meta.js");
    await expect(publishContainer("c1", "pt", { stepMs: 1 })).resolves.toEqual({ id: "m1" });
    expect(calls.filter((c) => c === "POST /ig1/media_publish")).toHaveLength(3);
  });

  it("fails clearly when Instagram can't process the image", async () => {
    setup(["ERROR"]);
    const { publishContainer } = await import("../src/ops/meta.js");
    await expect(publishContainer("c1", "pt", { stepMs: 1 })).rejects.toThrow(/could not process/);
  });
});
