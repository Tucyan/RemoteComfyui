import * as FileSystem from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library";
import * as Sharing from "expo-sharing";
import { Alert } from "react-native";
import type { RemoteApi } from "../api/client";

export function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mp4") || lower.includes("video")) return ".mp4";
  if (lower === "image/webp") return ".webp";
  if (lower === "image/jpeg" || lower === "image/jpg") return ".jpg";
  return ".png";
}

export async function downloadAndSaveOrShare(params: {
  api: RemoteApi;
  url: string;
  filenameBase: string;
  mimeType: string;
  share: boolean;
}): Promise<"saved" | "shared" | "cancelled"> {
  const { api, url, filenameBase, mimeType, share } = params;
  if (!share) {
    const permission = await MediaLibrary.requestPermissionsAsync();
    if (!permission.granted) {
      Alert.alert("需要相册权限", "请在系统设置中允许应用访问照片/媒体权限，然后再保存。");
      return "cancelled";
    }
  }
  if (!FileSystem.cacheDirectory) {
    throw new Error("无法访问手机缓存目录");
  }
  const safeBase = filenameBase.replace(/[^a-zA-Z0-9_-]/g, "_");
  const target = `${FileSystem.cacheDirectory}${safeBase}-${Date.now()}${extensionForMime(mimeType)}`;
  try {
    const result = await FileSystem.downloadAsync(api.mediaUrl(url), target, {
      headers: api.token ? { Authorization: `Bearer ${api.token}` } : undefined,
    });
    if (result.status !== 200) {
      throw new Error(`下载失败（HTTP ${result.status}）`);
    }
    if (share) {
      if (!(await Sharing.isAvailableAsync())) {
        throw new Error("当前设备不支持系统分享");
      }
      await Sharing.shareAsync(result.uri, { mimeType });
      return "shared";
    }
    await MediaLibrary.saveToLibraryAsync(result.uri);
    return "saved";
  } finally {
    await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => undefined);
  }
}
