import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, humanizeApiError, RemoteApi } from "../src/api/client";

afterEach(() => vi.restoreAllMocks());

describe("mobile API client", () => {
  it("adds the bearer token and resolves relative media URLs", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ jobs: [] }), { status: 200 }),
    );
    const api = new RemoteApi("http://192.168.1.20:3000/", "rc_test");

    await expect(api.listJobs()).resolves.toEqual({ jobs: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://192.168.1.20:3000/api/v1/jobs",
      expect.objectContaining({ headers: { Authorization: "Bearer rc_test" } }),
    );
    expect(api.mediaUrl("/api/v1/artifacts/a/content")).toBe(
      "http://192.168.1.20:3000/api/v1/artifacts/a/content",
    );
  });

  it("sends image and video payloads using the public API field names", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ id: "job_1" }), { status: 202 }),
    );
    const api = new RemoteApi("http://gateway:3000", "rc_test");

    await api.createImageJob({ prompt: "prompt", workflow: "qwen_edit_2511", referenceAssetIds: ["asset_1"] });
    await api.createVideoJob("video", ["asset_1", "asset_2"], 352, 608, 175);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://gateway:3000/api/v1/jobs/image",
      expect.objectContaining({ body: JSON.stringify({ prompt: "prompt", workflow: "qwen_edit_2511", referenceAssetIds: ["asset_1"] }) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://gateway:3000/api/v1/jobs/video",
      expect.objectContaining({ body: JSON.stringify({ prompt: "video", referenceAssetIds: ["asset_1", "asset_2"], width: 352, height: 608, frames: 175 }) }),
    );
  });

  it("sends workflow-specific image settings and omits unrelated fields", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ id: "job_1" }), { status: 202 }));
    const api = new RemoteApi("http://gateway:3000", "rc_test");
    await api.createImageJob({ prompt: "edit", workflow: "qwen_image_2_1_8gb_edit", referenceAssetIds: ["target", "ref"], editSizeMode: "scale", scaleFactor: 1.2 });
    await api.createImageJob({ prompt: "edit dimensions", workflow: "qwen_image_2_1_8gb_edit", referenceAssetIds: ["target"], editSizeMode: "dimensions", width: 1024, height: 768 });
    await api.createImageJob({ prompt: "draw", workflow: "qwen_image_2_1_8gb_t2i", referenceAssetIds: [], width: 1024, height: 1024 });
    expect(fetchMock).toHaveBeenNthCalledWith(1, "http://gateway:3000/api/v1/jobs/image", expect.objectContaining({ body: JSON.stringify({ prompt: "edit", workflow: "qwen_image_2_1_8gb_edit", referenceAssetIds: ["target", "ref"], editSizeMode: "scale", scaleFactor: 1.2 }) }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "http://gateway:3000/api/v1/jobs/image", expect.objectContaining({ body: JSON.stringify({ prompt: "edit dimensions", workflow: "qwen_image_2_1_8gb_edit", referenceAssetIds: ["target"], editSizeMode: "dimensions", width: 1024, height: 768 }) }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, "http://gateway:3000/api/v1/jobs/image", expect.objectContaining({ body: JSON.stringify({ prompt: "draw", workflow: "qwen_image_2_1_8gb_t2i", referenceAssetIds: [], width: 1024, height: 1024 }) }));
  });

  it("imports a protected library image through the upload endpoint", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "asset_2", filename: "desk.png", mime_type: "image/png", size: 5, width: 1200, height: 800 }), { status: 200 }));
    const api = new RemoteApi("http://gateway:3000", "rc_test");

    await expect(api.importLibraryImage({
      id: "libimg_1",
      name: "desk.png",
      relative_path: "desk.png",
      mime_type: "image/png",
      size: 5,
      mtime: 1,
      thumbnail_url: "/thumb",
      content_url: "/content",
    })).resolves.toMatchObject({ id: "asset_2", width: 1200, height: 800 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("http://gateway:3000/api/v1/library-images/libimg_1/import", expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer rc_test" } }));
  });

  it("loads subsequent library pages using an offset", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ images: [] }), { status: 200 }));
    const api = new RemoteApi("http://gateway:3000", "rc_test");
    await api.listLibraryImages("gallery", 50);
    expect(fetchMock).toHaveBeenCalledWith("http://gateway:3000/api/v1/libraries/gallery/images?offset=50&limit=50", expect.objectContaining({ headers: { Authorization: "Bearer rc_test" } }));
  });

  it("sends explicit video dimensions and deletes a generated artifact", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    const api = new RemoteApi("http://gateway:3000", "rc_test");
    await api.createVideoJob("video", ["asset_1"], 640, 960, 141);
    await api.deleteArtifact("artifact_1");
    expect(fetchMock).toHaveBeenNthCalledWith(1, "http://gateway:3000/api/v1/jobs/video", expect.objectContaining({ body: JSON.stringify({ prompt: "video", referenceAssetIds: ["asset_1"], width: 640, height: 960, frames: 141 }) }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "http://gateway:3000/api/v1/artifacts/artifact_1", expect.objectContaining({ method: "DELETE", headers: { Authorization: "Bearer rc_test" } }));
  });

  it("omits Authorization header on unauthenticated calls and supports search, artifact import, and localized errors", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ gateway: { status: "online" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ images: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "asset_art", filename: "a.png", mime_type: "image/png", size: 10, width: 512, height: 512 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "invalid device token" }), { status: 401 }));

    const api = new RemoteApi("http://gateway:3000", "rc_test");
    await api.health();
    expect(fetchMock).toHaveBeenNthCalledWith(1, "http://gateway:3000/api/v1/health", expect.objectContaining({ headers: {} }));

    await api.listLibraryImages("gallery", 0, 50, { search: "cat", refresh: true });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "http://gateway:3000/api/v1/libraries/gallery/images?offset=0&limit=50&search=cat&refresh=1", expect.anything());

    await expect(api.importArtifactImage("artifact_1")).resolves.toMatchObject({ id: "asset_art", width: 512 });
    await expect(api.listJobs()).rejects.toMatchObject({ status: 401, code: "auth" } satisfies Partial<ApiError>);
    expect(humanizeApiError(400, "invalid or expired pairing code")).toContain("配对码无效");
  });
});
