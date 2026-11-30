import { afterEach, describe, expect, it, vi } from "vitest";

describe("Facebook page token on a fresh server instance", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("looks the Page up first, so removing a cancelled post works (30 Nov 2026 bug)", async () => {
    process.env.META_ADS_TOKEN = "test-token";
    delete process.env.META_PAGE_ID;
    delete process.env.META_IG_USER_ID;
    const urls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const u = new URL(url);
        urls.push(`${init.method} ${u.pathname}`);
        const body = u.pathname.endsWith("/me/accounts")
          ? { data: [{ id: "page1", name: "SRK", instagram_business_account: { id: "ig1" } }] }
          : u.pathname.endsWith("/page1")
            ? { access_token: "page-token" }
            : { success: true };
        return { ok: true, json: async () => body };
      })
    );
    const { deleteFacebookPost } = await import("../src/ops/meta.js");
    await expect(deleteFacebookPost("page1_post9")).resolves.toEqual({ success: true });
    expect(urls.map((u) => u.replace(/\/v\d+\.\d+/, ""))).toEqual(["GET /me/accounts", "GET /page1", "DELETE /page1_post9"]);
  });

  it("says clearly when no Page is connected", async () => {
    process.env.META_ADS_TOKEN = "test-token";
    delete process.env.META_PAGE_ID;
    delete process.env.META_IG_USER_ID;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })));
    const { deleteFacebookPost } = await import("../src/ops/meta.js");
    await expect(deleteFacebookPost("x")).rejects.toThrow(/No Facebook Page/);
  });
});
