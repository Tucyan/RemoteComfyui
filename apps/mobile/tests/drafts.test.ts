import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
vi.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: vi.fn(async (path: string) => ({ exists: files.has(path) })),
  readAsStringAsync: vi.fn(async (path: string) => {
    const value = files.get(path);
    if (value === undefined) throw new Error("missing");
    return value;
  }),
  writeAsStringAsync: vi.fn(async (path: string, content: string) => {
    files.set(path, content);
  }),
  deleteAsync: vi.fn(async (path: string) => {
    files.delete(path);
  }),
}));

import { DraftStore } from "../src/storage/drafts";

describe("draft persistence", () => {
  beforeEach(() => files.clear());

  it("restores drafts only for the matching gateway baseUrl and clears cleanly", async () => {
    const store = new DraftStore();
    await store.save({
      baseUrl: "http://192.168.1.20:3000",
      workflow: "qwen_image_2_1_8gb_t2i",
      prompts: { qwen_edit_2511: "", qwen_image_2_1_8gb_edit: "", qwen_image_2_1_8gb_t2i: "red fox", minimax_h3: "" },
      referencesByWorkflow: { qwen_edit_2511: [], qwen_image_2_1_8gb_edit: [], qwen_image_2_1_8gb_t2i: [], minimax_h3: [] },
      videoDraft: { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" },
      editDraft: { editSizeMode: "scale", sizeAnchor: "width", scaleFactor: 1, width: "", height: "" },
      t2iDraft: { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" },
    });

    await expect(store.load("http://192.168.1.99:3000")).resolves.toBeNull();
    const restored = await store.load("http://192.168.1.20:3000");
    expect(restored?.prompts.qwen_image_2_1_8gb_t2i).toBe("red fox");

    await store.clear();
    await expect(store.load("http://192.168.1.20:3000")).resolves.toBeNull();
  });
});

it("waits for an in-flight write before clearing drafts during a pairing change", async () => {
  const fs = await import("expo-file-system/legacy");
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(fs.writeAsStringAsync).mockImplementationOnce(async (path, content) => { await blocked; files.set(path, content); });
  const store = new DraftStore();
  const oldDraft = {
    baseUrl: "http://old", workflow: "qwen_edit_2511" as const,
    prompts: { qwen_edit_2511: "private prompt", qwen_image_2_1_8gb_edit: "", qwen_image_2_1_8gb_t2i: "", minimax_h3: "" },
    referencesByWorkflow: { qwen_edit_2511: [{ id: "1", assetId: "old-asset", name: "reference" }], qwen_image_2_1_8gb_edit: [], qwen_image_2_1_8gb_t2i: [], minimax_h3: [] },
    videoDraft: { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" },
    editDraft: { editSizeMode: "scale" as const, sizeAnchor: "width" as const, scaleFactor: 1, width: "", height: "" },
    t2iDraft: { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" },
  };
  const saving = store.save(oldDraft);
  await Promise.resolve();
  const clearing = store.clear();
  release();
  await Promise.all([saving, clearing]);
  await expect(store.load("http://old")).resolves.toBeNull();
});

it("rejects old workspace saves after credential rotation even for the same gateway", async () => {
  files.clear();
  const store = new DraftStore();
  const oldSession = store.session;
  const draft = {
    baseUrl: "http://same-gateway", workflow: "qwen_edit_2511" as const,
    prompts: { qwen_edit_2511: "old prompt", qwen_image_2_1_8gb_edit: "", qwen_image_2_1_8gb_t2i: "", minimax_h3: "" },
    referencesByWorkflow: { qwen_edit_2511: [{ id: "1", assetId: "old-reference", name: "old" }], qwen_image_2_1_8gb_edit: [], qwen_image_2_1_8gb_t2i: [], minimax_h3: [] },
    videoDraft: { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" },
    editDraft: { editSizeMode: "scale" as const, sizeAnchor: "width" as const, scaleFactor: 1, width: "", height: "" },
    t2iDraft: { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" },
  };
  await store.save(draft, oldSession);
  const rotation = store.clear();
  const delayedOldSave = store.save(draft, oldSession);
  await Promise.all([rotation, delayedOldSave]);
  await expect(store.load(draft.baseUrl, store.session)).resolves.toBeNull();
  const newDraft = { ...draft, prompts: { ...draft.prompts, qwen_edit_2511: "new prompt" }, referencesByWorkflow: { ...draft.referencesByWorkflow, qwen_edit_2511: [] } };
  await store.save(newDraft, store.session);
  const restored = await store.load(draft.baseUrl, store.session);
  expect(restored?.prompts.qwen_edit_2511).toBe("new prompt");
  expect(restored?.referencesByWorkflow.qwen_edit_2511).toEqual([]);
});

it("rejects a pairing change when deleting the old draft fails and allows a retry", async () => {
  files.clear();
  const fs = await import("expo-file-system/legacy");
  const store = new DraftStore();
  const draft = {
    baseUrl: "http://same-gateway", workflow: "qwen_edit_2511" as const,
    prompts: { qwen_edit_2511: "old prompt", qwen_image_2_1_8gb_edit: "", qwen_image_2_1_8gb_t2i: "", minimax_h3: "" },
    referencesByWorkflow: { qwen_edit_2511: [{ id: "1", assetId: "old-reference", name: "old" }], qwen_image_2_1_8gb_edit: [], qwen_image_2_1_8gb_t2i: [], minimax_h3: [] },
    videoDraft: { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" },
    editDraft: { editSizeMode: "scale" as const, sizeAnchor: "width" as const, scaleFactor: 1, width: "", height: "" },
    t2iDraft: { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" },
  };
  await store.save(draft);
  vi.mocked(fs.deleteAsync).mockRejectedValueOnce(new Error("delete failed"));
  await expect(store.clear()).rejects.toThrow("delete failed");
  expect((await store.load(draft.baseUrl))?.prompts.qwen_edit_2511).toBe("old prompt");
  await store.save({ ...draft, prompts: { ...draft.prompts, qwen_edit_2511: "updated" } });
  expect((await store.load(draft.baseUrl))?.prompts.qwen_edit_2511).toBe("updated");
  await expect(store.clear()).resolves.toBeUndefined();
  await expect(store.load(draft.baseUrl)).resolves.toBeNull();
});

it.each(["clear", "credentials"])("retains the current workspace and renews saving after %s failure", async (failurePoint) => {
  files.clear();
  const fs = await import("expo-file-system/legacy");
  const { applyPairingChange } = await import("../src/domain/pairingMutation");
  const store = new DraftStore();
  const draft = {
    baseUrl: "http://same-gateway", workflow: "qwen_edit_2511" as const,
    prompts: { qwen_edit_2511: "unsaved edit", qwen_image_2_1_8gb_edit: "", qwen_image_2_1_8gb_t2i: "", minimax_h3: "" },
    referencesByWorkflow: { qwen_edit_2511: [{ id: "1", assetId: "unsaved-reference", name: "reference" }], qwen_image_2_1_8gb_edit: [], qwen_image_2_1_8gb_t2i: [], minimax_h3: [] },
    videoDraft: { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" },
    editDraft: { editSizeMode: "scale" as const, sizeAnchor: "width" as const, scaleFactor: 1, width: "", height: "" },
    t2iDraft: { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" },
  };
  let session = store.session;
  const remount = vi.fn();
  if (failurePoint === "clear") vi.mocked(fs.deleteAsync).mockRejectedValueOnce(new Error("clear failed"));
  const credentials = vi.fn(async () => { if (failurePoint === "credentials") throw new Error("credentials failed"); });
  await expect(applyPairingChange(store, credentials, (value) => { session = value; }, remount)).rejects.toThrow();
  expect(remount).not.toHaveBeenCalled();
  if (failurePoint === "clear") expect(credentials).not.toHaveBeenCalled();
  await store.save(draft, session);
  const restored = await store.load(draft.baseUrl);
  expect(restored?.prompts.qwen_edit_2511).toBe("unsaved edit");
  expect(restored?.referencesByWorkflow.qwen_edit_2511[0].assetId).toBe("unsaved-reference");
});
