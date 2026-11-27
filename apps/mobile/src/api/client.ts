import type { WorkflowId } from "../domain/draft";

export type JobProgress = {
  value: number;
  max: number;
  node?: string;
};

export type GenerationJob = {
  id: string;
  kind: "image" | "video";
  workflow?: WorkflowId;
  status: string;
  prompt_id?: string | null;
  error?: string | null;
  created_at?: number;
  updated_at?: number;
  started_at?: number | null;
  prompt?: string;
  width?: number;
  height?: number;
  frames?: number;
  seed?: number;
  edit_size_mode?: "scale" | "dimensions";
  scale_factor?: number;
  reference_asset_ids?: string[];
  queue_position?: number;
  progress?: JobProgress;
  artifacts: Artifact[];
};

export type Artifact = {
  id: string;
  job_id: string;
  mime_type: string;
  size: number;
  created_at: number;
  thumbnail_url?: string;
  workflow?: WorkflowId;
  prompt?: string;
  width?: number;
  height?: number;
  frames?: number;
};

export type Library = { id: string; name: string; recursive: boolean };
export type LibraryImage = {
  id: string;
  name: string;
  relative_path: string;
  mime_type: string;
  size: number;
  mtime: number;
  thumbnail_url: string;
  content_url: string;
};

export type UploadAsset = { uri: string; name: string; type: string };
export type UploadedImage = { id: string; filename: string; mime_type: string; size: number; width: number; height: number };
export type ImageWorkflowId = Extract<WorkflowId, "qwen_edit_2511" | "qwen_image_2_1_8gb_edit" | "qwen_image_2_1_8gb_t2i">;
export type ImageJobInput = {
  prompt: string;
  workflow: ImageWorkflowId;
  referenceAssetIds: string[];
  editSizeMode?: "scale" | "dimensions";
  scaleFactor?: number;
  width?: number;
  height?: number;
  seed?: number;
};

type JsonValue = unknown;

export type ApiErrorCode = "auth" | "timeout" | "network" | "http";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: ApiErrorCode = "http",
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function humanizeApiError(status: number, rawDetail: string): string {
  const normalized = rawDetail.trim();
  const lower = normalized.toLowerCase();
  if (status === 401 || lower.includes("invalid device token") || lower.includes("device authentication required")) {
    return "设备令牌已失效或被撤销，请重新配对";
  }
  if (lower.includes("invalid or expired pairing code")) {
    return "配对码无效或已过期，请在电脑管理页重新生成";
  }
  if (lower.includes("only png, jpeg, and webp")) {
    return "暂仅支持 PNG、JPEG 和 WebP 格式的图片";
  }
  if (lower.includes("image exceeds upload limit")) {
    return "图片体积超出上限（100 MB）或为空";
  }
  if (lower.includes("unknown reference asset")) {
    return "部分参考图已过期或失效，请重新添加后再提交";
  }
  if (lower.includes("dimensions must preserve")) {
    return "编辑输出尺寸必须保持首张目标图的原始比例";
  }
  if (lower.includes("dimensions must be at most 2048")) {
    return "图片尺寸不能超过 2048 像素";
  }
  if (lower.includes("comfyui task was lost")) {
    return "ComfyUI 任务已丢失（可能已重启或被中断）";
  }
  if (lower.includes("library not found") || lower.includes("library image not found")) {
    return "该图库目录或图片已不存在，请刷新后重试";
  }
  if (lower.includes("artifact not found")) {
    return "该产物已不存在，可能已被删除";
  }
  if (lower.includes("job not found")) {
    return "未找到该任务记录";
  }
  if (lower.startsWith("comfyui execution failed:")) {
    return `ComfyUI 执行失败：${normalized.slice("ComfyUI execution failed:".length).trim()}`;
  }
  return normalized || `请求失败（HTTP ${status}）`;
}

export class RemoteApi {
  private readonly root: string;

  constructor(baseUrl: string, public readonly token?: string) {
    this.root = baseUrl.replace(/\/+$/, "");
  }

  async pair(code: string, name: string): Promise<{ token: string }> {
    return this.request("/api/v1/pair", { method: "POST", body: { code, name }, authenticated: false, timeoutMs: 8000 });
  }

  async health(): Promise<Record<string, unknown>> {
    return this.request("/api/v1/health", { authenticated: false, timeoutMs: 5000 });
  }

  async uploadImages(files: UploadAsset[]): Promise<{ assets: UploadedImage[] }> {
    const form = new FormData();
    files.forEach((file) => form.append("files", file as unknown as Blob));
    return this.request("/api/v1/uploads/images", { method: "POST", body: form, timeoutMs: 60000 });
  }

  async importLibraryImage(image: LibraryImage): Promise<UploadedImage> {
    return this.request(`/api/v1/library-images/${encodeURIComponent(image.id)}/import`, { method: "POST", timeoutMs: 20000 });
  }

  async importArtifactImage(artifactId: string): Promise<UploadedImage> {
    return this.request(`/api/v1/artifacts/${encodeURIComponent(artifactId)}/import`, { method: "POST", timeoutMs: 20000 });
  }

  async createImageJob(input: ImageJobInput): Promise<GenerationJob> {
    return this.request("/api/v1/jobs/image", {
      method: "POST",
      body: input,
    });
  }

  async createVideoJob(prompt: string, referenceAssetIds: string[], width: number, height: number, frames: number, seed?: number): Promise<GenerationJob> {
    const body: Record<string, unknown> = { prompt, referenceAssetIds, width, height, frames };
    if (seed !== undefined) body.seed = seed;
    return this.request("/api/v1/jobs/video", {
      method: "POST",
      body,
    });
  }

  async listJobs(): Promise<{ jobs: GenerationJob[] }> {
    return this.request("/api/v1/jobs");
  }

  async getJob(id: string): Promise<GenerationJob> {
    return this.request(`/api/v1/jobs/${encodeURIComponent(id)}`);
  }

  async cancelJob(id: string): Promise<GenerationJob> {
    return this.request(`/api/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }

  async listArtifacts(options?: { limit?: number; offset?: number }): Promise<{ artifacts: Artifact[]; has_more?: boolean }> {
    if (options?.limit !== undefined) {
      const limit = options.limit;
      const offset = options.offset ?? 0;
      return this.request(`/api/v1/artifacts?limit=${limit}&offset=${offset}`);
    }
    return this.request("/api/v1/artifacts");
  }

  async deleteArtifact(id: string): Promise<void> {
    await this.request(`/api/v1/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async listLibraries(): Promise<{ libraries: Library[] }> {
    return this.request("/api/v1/libraries");
  }

  async listLibraryImages(
    libraryId: string,
    offset = 0,
    limit = 50,
    options?: { search?: string; refresh?: boolean },
  ): Promise<{ images: LibraryImage[] }> {
    let query = `offset=${offset}&limit=${limit}`;
    const trimmedSearch = options?.search?.trim();
    if (trimmedSearch) query += `&search=${encodeURIComponent(trimmedSearch)}`;
    if (options?.refresh) query += "&refresh=1";
    return this.request(`/api/v1/libraries/${encodeURIComponent(libraryId)}/images?${query}`);
  }

  artifactThumbnailUrl(artifact: Artifact): string {
    return this.mediaUrl(artifact.thumbnail_url || `/api/v1/artifacts/${encodeURIComponent(artifact.id)}/thumbnail`);
  }

  mediaUrl(path: string): string {
    return /^https?:\/\//i.test(path) ? path : `${this.root}/${path.replace(/^\/+/, "")}`;
  }

  private async request<T extends JsonValue>(path: string, options: {
    method?: string;
    body?: unknown;
    authenticated?: boolean;
    timeoutMs?: number;
  } = {}): Promise<T> {
    const authenticated = options.authenticated !== false;
    const headers: Record<string, string> = authenticated ? this.authHeaders() : {};
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutMs = options.timeoutMs ?? 15000;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    };
    if (options.body instanceof FormData) {
      init.body = options.body;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await fetch(this.mediaUrl(path), init);
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") {
        throw new ApiError("请求超时，请检查电脑 Gateway 是否在线", 0, "timeout");
      }
      throw new ApiError("无法连接到电脑 Gateway，请确认处于同一局域网且服务已启动", 0, "network");
    } finally {
      if (timer) clearTimeout(timer);
    }
    const raw = await response.text();
    let payload: unknown = {};
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      payload = { detail: raw };
    }
    if (!response.ok) {
      const rawDetail = typeof payload === "object" && payload && "detail" in payload ? String(payload.detail) : `HTTP ${response.status}`;
      const message = humanizeApiError(response.status, rawDetail);
      throw new ApiError(message, response.status, response.status === 401 ? "auth" : "http");
    }
    return payload as T;
  }

  private authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }
}
