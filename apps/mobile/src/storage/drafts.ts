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
  async load(baseUrl: string): Promise<PersistedDrafts | null> {
    const path = draftFilePath();
    if (!path) return null;
    try {
      const info = await FileSystem.getInfoAsync(path);
      if (!info.exists) return null;
      const raw = await FileSystem.readAsStringAsync(path);
      const parsed = JSON.parse(raw) as Partial<PersistedDrafts>;
      if (!parsed || parsed.baseUrl !== baseUrl || !parsed.prompts || !parsed.referencesByWorkflow) {
        return null;
      }
      return parsed as PersistedDrafts;
    } catch {
      return null;
    }
  }

  async save(drafts: PersistedDrafts): Promise<void> {
    const path = draftFilePath();
    if (!path) return;
    try {
      await FileSystem.writeAsStringAsync(path, JSON.stringify(drafts));
    } catch {
      // Non-fatal: draft persistence is best-effort.
    }
  }

  async clear(): Promise<void> {
    const path = draftFilePath();
    if (!path) return;
    try {
      await FileSystem.deleteAsync(path, { idempotent: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}
