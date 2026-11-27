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
