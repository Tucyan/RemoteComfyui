import { afterEach, describe, expect, it, vi } from "vitest";
import { validatePath } from "../src/api";

describe("path validation response", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects a 200 response that does not confirm a valid path", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/admin/api/session")) return new Response(JSON.stringify({ csrf_token: "csrf" }), { status: 200 });
      return new Response(JSON.stringify({ valid: false, path: "C:\\Missing" }), { status: 200 });
    }));
    await expect(validatePath("C:\\Missing")).rejects.toThrow("目录验证失败");
  });

  it("retries once with a refreshed CSRF session on 403", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/admin/api/session")) return new Response(JSON.stringify({ csrf_token: "csrf-fresh" }), { status: 200 });
      attempts += 1;
      if (attempts === 1) return new Response(JSON.stringify({ detail: "missing or invalid CSRF token" }), { status: 403 });
      expect((init?.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-fresh");
      return new Response(JSON.stringify({ valid: true, path: "C:\\Pictures" }), { status: 200 });
    }));
    await expect(validatePath("C:\\Pictures")).resolves.toBe("C:\\Pictures");
    expect(attempts).toBe(2);
  });
});
