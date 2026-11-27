import { describe, expect, it } from "vitest";
import { encodeQrMatrix } from "../src/qrcode";

describe("QR encoder", () => {
  it("encodes pairing deep-link URLs with valid finder patterns", () => {
    const result = encodeQrMatrix("remote-comfyui://pair?url=http%3A%2F%2F192.168.1.20%3A3000&code=123456");
    expect(result.size).toBeGreaterThanOrEqual(29);
    expect(result.modules).toHaveLength(result.size);
    expect(result.pathData).toContain("M0,0h1v1h-1z");
    // Top-left 7x7 finder outer border must be dark.
    for (let i = 0; i < 7; i++) {
      expect(result.modules[0][i]).toBe(true);
      expect(result.modules[6][i]).toBe(true);
      expect(result.modules[i][0]).toBe(true);
      expect(result.modules[i][6]).toBe(true);
    }
    // Dark module at (size - 8, 8).
    expect(result.modules[result.size - 8][8]).toBe(true);
  });
});
