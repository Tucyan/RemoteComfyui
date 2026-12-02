import * as FileSystem from "expo-file-system/legacy";
import type { EditImageSettingsDraft, T2IImageSettingsDraft } from "../components/ImageSettings";
import type { ReferenceItem } from "../components/ReferenceImageStrip";
import type { VideoDraft } from "../components/VideoSettings";
import type { WorkflowId } from "../domain/draft";

export type SavedReference = {
  id: string;
  assetId: string;
  name: string;
  thumbnailUri?: string;
  previewUri?: string;
  width?: number;
  height?: number;
};

export type PersistedDrafts = {
  baseUrl: string;
  workflow: WorkflowId;
  prompts: Record<WorkflowId, string>;
  referencesByWorkflow: Record<WorkflowId, SavedReference[]>;
  videoDraft: VideoDraft;
  editDraft: EditImageSettingsDraft;
  t2iDraft: T2IImageSettingsDraft;
};

const DRAFT_FILENAME = "remote-comfyui-drafts-v1.json";

function draftFilePath(): string | null {
  return FileSystem.documentDirectory ? `${FileSystem.documentDirectory}${DRAFT_FILENAME}` : null;
}

export function serializeReferences(items: Array<ReferenceItem & { assetId: string }>): SavedReference[] {
  return items.map((item) => {
    const thumbUri = typeof item.thumbnailSource === "object" && item.thumbnailSource && "uri" in item.thumbnailSource ? item.thumbnailSource.uri : undefined;
    const previewUri = typeof item.previewSource === "object" && item.previewSource && "uri" in item.previewSource ? item.previewSource.uri : undefined;
    return {
      id: item.id,
      assetId: item.assetId,
      name: item.name,
      ...(thumbUri ? { thumbnailUri: thumbUri } : {}),
      ...(previewUri ? { previewUri } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
    };
  });
}

export class DraftStore {
  private generation = 0;
  private pending: Promise<void> = Promise.resolve();

  get session(): number { return this.generation; }

  async load(baseUrl: string, session = this.generation): Promise<PersistedDrafts | null> {
    const path = draftFilePath();
    if (!path) return null;
    try {
      const info = await FileSystem.getInfoAsync(path);
      if (!info.exists) return null;
      const raw = await FileSystem.readAsStringAsync(path);
      const parsed = JSON.parse(raw) as Partial<PersistedDrafts>;
      if (session !== this.generation || !parsed || parsed.baseUrl !== baseUrl || !parsed.prompts || !parsed.referencesByWorkflow) {
        return null;
      }
      return parsed as PersistedDrafts;
    } catch {
      return null;
    }
  }

  save(drafts: PersistedDrafts, session = this.generation): Promise<void> {
    this.pending = this.pending.then(async () => {
      const path = draftFilePath();
      if (!path || session !== this.generation) return;
      try {
        await FileSystem.writeAsStringAsync(path, JSON.stringify(drafts));
      } catch {
        // Non-fatal: draft persistence is best-effort.
      }
    });
    return this.pending;
  }

  clear(): Promise<void> {
    this.generation++;
    const clearing = this.pending.then(async () => {
      const path = draftFilePath();
      if (!path) return;
      await FileSystem.deleteAsync(path, { idempotent: true });
    });
    this.pending = clearing.catch(() => undefined);
    return clearing;
  }
}
