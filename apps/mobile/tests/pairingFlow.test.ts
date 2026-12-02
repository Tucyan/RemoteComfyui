import { describe, expect, it, vi } from "vitest";
import { createPendingPairingGate, handlePairingPayload, parsePairingDeepLink } from "../src/domain/draft";

describe("pairing payload flow", () => {
  it("deduplicates rerenders but processes the same link again after it is consumed", () => {
    const gate = createPendingPairingGate();
    const link = { baseUrl: "http://192.168.1.20:3000", code: "654321" };
    expect(gate(link)).toBe(true);
    expect(gate(link)).toBe(false);
    expect(gate(null)).toBe(false);
    expect(gate({ ...link })).toBe(true);
    expect(gate({ ...link })).toBe(false);
  });

  it("asks before pairing an external link, and cancellation does not pair or persist", () => {
    const payload = parsePairingDeepLink("remote-comfyui://pair?url=192.168.1.20%3A3000%2F&code=654321")!;
    const pair = vi.fn();
    const prefill = vi.fn();
    const requestConfirmation = vi.fn();
    handlePairingPayload(payload, "external", { prefill, pair, requestConfirmation });
    expect(prefill).toHaveBeenCalledWith({ baseUrl: "http://192.168.1.20:3000", code: "654321" });
    expect(requestConfirmation).toHaveBeenCalledWith("http://192.168.1.20:3000", expect.any(Function));
    expect(pair).not.toHaveBeenCalled();
  });

  it("pairs an external link only after confirmation", () => {
    const pair = vi.fn();
    let confirm: (() => void) | undefined;
    handlePairingPayload({ baseUrl: "192.168.1.20:3000/", code: "654321" }, "external", {
      prefill: vi.fn(), pair,
      requestConfirmation: (_url, proceed) => { confirm = proceed; },
    });
    expect(pair).not.toHaveBeenCalled();
    confirm!();
    expect(pair).toHaveBeenCalledOnce();
    expect(pair).toHaveBeenCalledWith({ baseUrl: "http://192.168.1.20:3000", code: "654321" });
  });

  it("pairs a complete in-app scan immediately without confirmation", () => {
    const pair = vi.fn();
    const requestConfirmation = vi.fn();
    handlePairingPayload({ baseUrl: "192.168.1.20:3000/", code: "654321" }, "scanner", { prefill: vi.fn(), pair, requestConfirmation });
    expect(pair).toHaveBeenCalledWith({ baseUrl: "http://192.168.1.20:3000", code: "654321" });
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it("prefills partial external links without prompting or pairing", () => {
    const prefill = vi.fn();
    const pair = vi.fn();
    const requestConfirmation = vi.fn();
    handlePairingPayload({ code: "654321" }, "external", { prefill, pair, requestConfirmation });
    expect(prefill).toHaveBeenCalledWith({ code: "654321" });
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  });
});
