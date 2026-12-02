import { describe, expect, it, vi } from "vitest";
import { createPairingMutationRunner } from "../src/domain/pairingMutation";

describe("pairing mutation failures", () => {
  it("reports and propagates failures, then permits retry", async () => {
    const report = vi.fn();
    const run = createPairingMutationRunner(report);
    const failure = new Error("draft deletion failed");
    await expect(run(async () => { throw failure; })).rejects.toBe(failure);
    expect(report).toHaveBeenCalledWith(failure);
    await expect(run(async () => "saved")).resolves.toBe("saved");
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("does not run overlapping credential changes", async () => {
    const report = vi.fn();
    const run = createPairingMutationRunner(report);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const first = run(() => blocked);
    const second = vi.fn(async () => undefined);
    await expect(run(second)).rejects.toThrow();
    expect(second).not.toHaveBeenCalled();
    release();
    await first;
    await expect(run(second)).resolves.toBeUndefined();
  });
});
