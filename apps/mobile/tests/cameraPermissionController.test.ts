import { describe, expect, it, vi } from "vitest";
import { createCameraPermissionController } from "../src/components/cameraPermissionController";
const denied = { granted: false, canAskAgain: true };
const blocked = { granted: false, canAskAgain: false };
const granted = { granted: true, canAskAgain: true };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
describe("camera permission lifecycle", () => {
  it("requests only once per opening after denial, with explicit retry", async () => {
    const get = vi.fn().mockResolvedValue(denied), request = vi.fn().mockResolvedValue(denied), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    await controller.open(); await controller.refresh();
    expect(request).toHaveBeenCalledTimes(1);
    await controller.retry(); expect(request).toHaveBeenCalledTimes(2); expect(changed).toHaveBeenLastCalledWith(denied);
  });
  it("queries and requests again on reopening", async () => {
    const get = vi.fn().mockResolvedValue(denied), request = vi.fn().mockResolvedValue(denied);
    const controller = createCameraPermissionController(get, request, vi.fn());
    await controller.open(); controller.close(); await controller.open();
    expect(get).toHaveBeenCalledTimes(2); expect(request).toHaveBeenCalledTimes(2);
  });
  it("refreshes a settings grant on foreground without requesting", async () => {
    const get = vi.fn().mockResolvedValueOnce(blocked).mockResolvedValueOnce(granted), request = vi.fn(), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    await controller.open(); await controller.refresh();
    expect(changed).toHaveBeenLastCalledWith(granted); expect(request).not.toHaveBeenCalled();
  });
  it("ignores a stale query after close and reopen", async () => {
    const pending = deferred<typeof denied>(), get = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(granted), request = vi.fn(), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    const oldOpen = controller.open(); controller.close(); await controller.open(); pending.resolve(denied); await oldOpen;
    expect(changed).toHaveBeenLastCalledWith(granted); expect(request).not.toHaveBeenCalled();
  });
  it("handles query and request failures", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("query")).mockResolvedValue(denied), request = vi.fn().mockRejectedValue(new Error("request")), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    await expect(controller.open()).resolves.toBeUndefined(); expect(changed).toHaveBeenLastCalledWith(null);
    await expect(controller.refresh()).resolves.toBeUndefined(); await expect(controller.retry()).resolves.toBeUndefined();
  });
  it("keeps an in-flight grant authoritative when foreground refresh and retries occur", async () => {
    const pending = deferred<typeof granted>();
    const get = vi.fn().mockResolvedValueOnce(denied).mockResolvedValue(granted), request = vi.fn().mockReturnValue(pending.promise), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    const opening = controller.open();
    await Promise.resolve();
    const foreground = controller.refresh();
    const retry = controller.retry();
    pending.resolve(granted);
    await Promise.all([opening, foreground, retry]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith(granted);
  });
  it("does not let a foreground query override an in-flight grant", async () => {
    const pending = deferred<typeof granted>();
    const get = vi.fn().mockResolvedValueOnce(denied).mockResolvedValue(granted), request = vi.fn().mockReturnValue(pending.promise), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    const opening = controller.open();
    await Promise.resolve();
    const foreground = controller.refresh();
    pending.resolve(granted);
    await Promise.all([opening, foreground]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith(granted);
  });
  it("waits for a previous opening's native request before querying on reopen", async () => {
    const pending = deferred<typeof granted>();
    const get = vi.fn().mockResolvedValueOnce(denied).mockResolvedValue(granted);
    const request = vi.fn().mockReturnValue(pending.promise), changed = vi.fn();
    const controller = createCameraPermissionController(get, request, changed);
    const first = controller.open();
    await Promise.resolve();
    controller.close();
    const second = controller.open();
    await Promise.resolve();
    expect(get).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    pending.resolve(granted);
    await Promise.all([first, second]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenLastCalledWith(granted);
  });
});
