import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ImagePicker from "expo-image-picker";
import { useVideoPlayer, VideoView } from "expo-video";
import { StatusBar } from "expo-status-bar";
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaProvider, initialWindowMetrics, useSafeAreaInsets } from "react-native-safe-area-context";
import { ApiError, RemoteApi, type Artifact, type GenerationJob, type Library, type LibraryImage } from "./src/api/client";
import { LibraryCache } from "./src/domain/libraryCache";
import { shouldRefreshArtifacts } from "./src/domain/jobRefresh";
import { downloadAndSaveOrShare } from "./src/domain/media";
import { ReferenceImageStrip, type ReferenceItem } from "./src/components/ReferenceImageStrip";
import { ImageSettings, type EditImageSettingsDraft, type T2IImageSettingsDraft } from "./src/components/ImageSettings";
import { QrScannerModal } from "./src/components/QrScannerModal";
import { VideoSettings, type VideoDraft } from "./src/components/VideoSettings";
import { WorkflowPicker } from "./src/components/WorkflowPicker";
import { ZoomableImage } from "./src/components/ZoomableImage";
import { libraryReferenceSources, phoneReferenceSources } from "./src/domain/referenceImages";
import {
  insertPictureToken,
  calculateVideoDimensions,
  defaultDeviceName,
  formatElapsed,
  formatJobStatus,
  formatVideoDuration,
  normalizeGatewayUrl,
  handlePairingPayload,
  createPendingPairingGate,
  parsePairingDeepLink,
  resolvePairingDeviceName,
  remapPictureTokensOnMove,
  remapPictureTokensOnRemove,
  updateWorkflowPrompt,
  updateWorkflowValue,
  moveReference,
  normalizeReferences,
  validateReferenceCount,
  validateVideoSettings,
  calculateEditDimensions,
  initialEditScale,
  lockEditDimensions,
  calculateImageDimensions,
  normalizeImageDimensions,
  WORKFLOW_DESCRIPTORS,
  type PairingDeepLink,
  type WorkflowId,
} from "./src/domain/draft";
import { DraftStore, serializeReferences, type SavedReference } from "./src/storage/drafts";
import { applyPairingChange, createPairingMutationRunner } from "./src/domain/pairingMutation";
import { PairingStore, type PairingDetails } from "./src/storage/pairing";
import { styles } from "./src/styles";

type Tab = "generate" | "tasks" | "artifacts" | "library" | "settings";
type Ref = ReferenceItem & { assetId: string };
type HealthState = "checking" | "online" | "comfy_offline" | "gateway_offline";
type Toast = { kind: "success" | "info" | "error"; text: string };
type DeepLinkPayload = PairingDeepLink;

const pairingStore = new PairingStore();
const draftStore = new DraftStore();

const EMPTY_PROMPTS: Record<WorkflowId, string> = {
  qwen_edit_2511: "",
  qwen_image_2_1_8gb_edit: "",
  qwen_image_2_1_8gb_t2i: "",
  minimax_h3: "",
};
const EMPTY_REFS: Record<WorkflowId, Ref[]> = {
  qwen_edit_2511: [],
  qwen_image_2_1_8gb_edit: [],
  qwen_image_2_1_8gb_t2i: [],
  minimax_h3: [],
};
const DEFAULT_VIDEO_DRAFT: VideoDraft = { ratio: "9:16", quality: 0.4, custom: false, width: "480", height: "864", frames: "124" };
const DEFAULT_EDIT_DRAFT: EditImageSettingsDraft = { editSizeMode: "scale", sizeAnchor: "width", scaleFactor: 1, width: "", height: "" };
const DEFAULT_T2I_DRAFT: T2IImageSettingsDraft = { ratio: "1:1", quality: 1, custom: false, width: "1024", height: "1024" };

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <AppContent />
    </SafeAreaProvider>
  );
}

function AppContent() {
  const [pairing, setPairing] = useState<PairingDetails | null | undefined>(undefined);
  const [api, setApi] = useState<RemoteApi | null>(null);
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0);
  const [draftSession, setDraftSession] = useState(() => draftStore.session);
  const [runPairingMutation] = useState(() => createPairingMutationRunner((cause) => {
    Alert.alert("配对操作失败", errorText(cause));
  }));
  const [pendingDeepLink, setPendingDeepLink] = useState<DeepLinkPayload | null>(null);

  useEffect(() => {
    pairingStore.load().then((saved) => {
      setPairing(saved);
      if (saved) setApi(new RemoteApi(saved.baseUrl, saved.token));
    });
    Linking.getInitialURL().then((url) => {
      if (!url) return;
      const parsed = parsePairingDeepLink(url);
      if (parsed) setPendingDeepLink(parsed);
    }).catch(() => undefined);
    const sub = Linking.addEventListener("url", ({ url }) => {
      const parsed = parsePairingDeepLink(url);
      if (parsed) setPendingDeepLink(parsed);
    });
    return () => sub.remove();
  }, []);

  if (pairing === undefined) return <Centered><ActivityIndicator color="#1769aa" /></Centered>;
  if (!pairing || !api) {
    return (
      <PairScreen
        deepLink={pendingDeepLink}
        onConsumeDeepLink={() => setPendingDeepLink(null)}
        onPaired={async (details) => {
          await pairingStore.save(details);
          setPairing(details);
          setApi(new RemoteApi(details.baseUrl, details.token));
        }}
      />
    );
  }
  return (
    <Workspace
      key={workspaceGeneration}
      draftSession={draftSession}
      api={api}
      pairing={pairing}
      deepLink={pendingDeepLink}
      onConsumeDeepLink={() => setPendingDeepLink(null)}
      onReplacePairing={(details) => runPairingMutation(async () => {
        await applyPairingChange(draftStore, async () => {
          await pairingStore.save(details);
          setPairing(details);
          setApi(new RemoteApi(details.baseUrl, details.token));
        }, setDraftSession, () => setWorkspaceGeneration((generation) => generation + 1));
      })}
      onUnpair={() => runPairingMutation(async () => {
        await applyPairingChange(draftStore, async () => {
          await pairingStore.clear();
          setPairing(null);
          setApi(null);
        }, setDraftSession, () => setWorkspaceGeneration((generation) => generation + 1));
      })}
    />
  );
}

function PairScreen({
  deepLink,
  onConsumeDeepLink,
  onPaired,
}: {
  deepLink: DeepLinkPayload | null;
  onConsumeDeepLink: () => void;
  onPaired: (details: PairingDetails) => Promise<void>;
}) {
  const fallbackDeviceName = useMemo(() => defaultDeviceName(Platform), []);
  const [baseUrl, setBaseUrl] = useState("http://");
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(fallbackDeviceName);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [probeText, setProbeText] = useState("");
  const [error, setError] = useState("");
  const insets = useSafeAreaInsets();
  const pairingInFlightRef = useRef(false);
  const pendingPairingGate = useRef(createPendingPairingGate());

  const performPair = useCallback(async (rawUrl: string, rawCode: string, rawName: string) => {
    if (pairingInFlightRef.current) return;
    setError("");
    const normalized = normalizeGatewayUrl(rawUrl);
    const trimmedCode = rawCode.trim();
    if (!/^https?:\/\/[^\s]+$/i.test(normalized) || !/^\d{6}$/.test(trimmedCode)) {
      setError("请输入有效的 Gateway 地址和 6 位数字配对码");
      return;
    }
    const resolvedName = resolvePairingDeviceName([rawName], fallbackDeviceName);
    setBaseUrl(normalized);
    setCode(trimmedCode);
    setDeviceName(resolvedName);
    pairingInFlightRef.current = true;
    setBusy(true);
    try {
      const result = await new RemoteApi(normalized).pair(trimmedCode, resolvedName);
      await onPaired({ baseUrl: normalized, token: result.token, deviceName: resolvedName });
    } catch (cause) {
      setProbeText("");
      setError(cause instanceof Error ? cause.message : "配对失败，请检查地址和配对码");
    } finally {
      pairingInFlightRef.current = false;
      setBusy(false);
    }
  }, [fallbackDeviceName, onPaired]);

  const applyPairingPayload = useCallback((payload: PairingDeepLink, source: "external" | "scanner") => {
    const nextName = resolvePairingDeviceName([payload.deviceName, deviceName], fallbackDeviceName);
    const sourceLabel = source === "external" ? "配对链接" : "扫码";
    handlePairingPayload(payload, source, {
      prefill: ({ baseUrl: nextUrl, code: nextCode }) => {
        if (nextUrl) setBaseUrl(nextUrl);
        if (nextCode) setCode(nextCode);
        setDeviceName(nextName);
        setError("");
        if (nextUrl && nextCode) {
          setProbeText(source === "external" ? "请确认配对目标后绑定" : `${sourceLabel}成功，正在自动绑定...`);
        } else if (nextUrl) {
          setProbeText(`${sourceLabel}已自动写入 Gateway 地址，请补充 6 位配对码后绑定`);
        } else if (nextCode) {
          setProbeText(`${sourceLabel}已填入配对码，请填写 Gateway 地址后绑定`);
        }
      },
      pair: ({ baseUrl: nextUrl, code: nextCode }) => void performPair(nextUrl!, nextCode!, nextName),
      requestConfirmation: (url, confirm) => Alert.alert(
        "确认配对",
        `是否连接并配对到 ${url}？`,
        [{ text: "取消", style: "cancel" }, { text: "确认配对", onPress: confirm }],
      ),
    });
  }, [deviceName, fallbackDeviceName, performPair]);

  useEffect(() => {
    if (!pendingPairingGate.current(deepLink) || !deepLink) return;
    onConsumeDeepLink();
    applyPairingPayload(deepLink, "external");
  }, [applyPairingPayload, deepLink, onConsumeDeepLink]);

  async function testConnection() {
    setError("");
    setProbeText("");
    const normalized = normalizeGatewayUrl(baseUrl);
    if (!/^https?:\/\/[^\s]+$/i.test(normalized)) {
      setError("请输入电脑管理页显示的 Gateway 地址，例如 192.168.1.20:3000");
      return;
    }
    setBaseUrl(normalized);
    setTesting(true);
    try {
      const result = await new RemoteApi(normalized).health();
      const comfy = result?.comfyui as { status?: string; version?: string } | undefined;
      if (comfy?.status === "online") {
        setProbeText(`连接成功：Gateway 在线，ComfyUI 在线${comfy.version ? `（${comfy.version}）` : ""}`);
      } else {
        setProbeText("Gateway 已连通，但本机 ComfyUI 当前未启动（仍可先配对）");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法连接到 Gateway");
    } finally {
      setTesting(false);
    }
  }

  function pair() {
    void performPair(baseUrl, code, deviceName);
  }

  return (
    <View style={[styles.safe, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <StatusBar style="dark" />
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={styles.appShell}>
        <ScrollView contentContainerStyle={styles.centerContent} keyboardShouldPersistTaps="handled">
          <View style={styles.pairPanel}>
            <Text style={styles.brand}>Remote ComfyUI</Text>
            <Text style={styles.subtitle}>连接电脑上的固定工作流</Text>
            <Pressable
              disabled={busy}
              onPress={() => {
                setError("");
                setScannerOpen(true);
              }}
              style={[styles.scanButton, busy && styles.disabled]}
            >
              <Text style={styles.scanButtonText}>{busy ? "正在自动绑定..." : "扫码全自动绑定"}</Text>
            </Pressable>
            <View style={styles.dividerRow}>
              <View style={styles.dividerLine} />
              <Text style={styles.dividerText}>或手动输入地址与配对码</Text>
              <View style={styles.dividerLine} />
            </View>
            <Text style={styles.fieldLabel}>Gateway 地址</Text>
            <TextInput
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              value={baseUrl}
              onChangeText={setBaseUrl}
              placeholder="例如 192.168.1.20:3000"
              style={styles.input}
            />
            <Pressable disabled={testing || busy} onPress={testConnection} style={[styles.secondaryWideButton, (testing || busy) && styles.disabled]}>
              <Text style={styles.secondaryWideText}>{testing ? "正在测试连通性..." : "测试连接"}</Text>
            </Pressable>
            {probeText ? <Text style={styles.success}>{probeText}</Text> : null}
            <Text style={styles.fieldLabel}>配对码</Text>
            <TextInput
              keyboardType="number-pad"
              maxLength={6}
              value={code}
              onChangeText={setCode}
              placeholder="管理页显示的 6 位数字"
              style={styles.input}
            />
            <Text style={styles.fieldLabel}>设备名称</Text>
            <TextInput
              value={deviceName}
              onChangeText={setDeviceName}
              placeholder={fallbackDeviceName}
              style={styles.input}
            />
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <PrimaryButton title={busy ? "配对中..." : "配对并进入"} onPress={pair} disabled={busy} />
            <Text style={styles.hint}>
              手机和电脑需处于同一局域网。点击上方「扫码全自动绑定」扫描电脑管理页二维码，即可自动写入 IP、默认设备名并完成配对；Android 模拟器可使用 adb reverse 后填写 127.0.0.1:3000。
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      <QrScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanned={(rawData) => {
          const parsed = parsePairingDeepLink(rawData);
          if (!parsed || (!parsed.baseUrl && !parsed.code)) {
            return { ok: false, message: "未识别的二维码，请扫描电脑管理页的配对二维码" };
          }
          setScannerOpen(false);
          applyPairingPayload(parsed, "scanner");
          return { ok: true };
        }}
      />
    </View>
  );
}

function Workspace({
  api,
  pairing,
  draftSession,
  deepLink,
  onConsumeDeepLink,
  onReplacePairing,
  onUnpair,
}: {
  api: RemoteApi;
  pairing: PairingDetails;
  draftSession: number;
  deepLink: DeepLinkPayload | null;
  onConsumeDeepLink: () => void;
  onReplacePairing: (details: PairingDetails) => Promise<void>;
  onUnpair: () => Promise<void>;
}) {
  const [initialDraftSession] = useState(draftSession);
  const [tab, setTab] = useState<Tab>("generate");
  const insets = useSafeAreaInsets();
  const libraryCache = useMemo(() => new LibraryCache(), [api]);
  const [librarySelectionMode, setLibrarySelectionMode] = useState(false);
  const [workflow, setWorkflow] = useState<WorkflowId>("qwen_edit_2511");
  const [prompts, setPrompts] = useState<Record<WorkflowId, string>>(EMPTY_PROMPTS);
  const [referencesByWorkflow, setReferencesByWorkflow] = useState<Record<WorkflowId, Ref[]>>(EMPTY_REFS);
  const [videoDraft, setVideoDraft] = useState<VideoDraft>(DEFAULT_VIDEO_DRAFT);
  const [editDraft, setEditDraft] = useState<EditImageSettingsDraft>(DEFAULT_EDIT_DRAFT);
  const [t2iDraft, setT2iDraft] = useState<T2IImageSettingsDraft>(DEFAULT_T2I_DRAFT);
  const [draftsHydrated, setDraftsHydrated] = useState(false);

  const [jobs, setJobs] = useState<GenerationJob[]>([]);
  const jobsSnapshot = useRef<GenerationJob[]>([]);
  const initialJobsLoaded = useRef(false);
  const pollingJobs = useRef(false);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [artifactsHasMore, setArtifactsHasMore] = useState(false);
  const [artifactsLoadingMore, setArtifactsLoadingMore] = useState(false);
  const [focusArtifactId, setFocusArtifactId] = useState<string | null>(null);

  const [generateError, setGenerateError] = useState("");
  const [tasksError, setTasksError] = useState("");
  const [artifactsError, setArtifactsError] = useState("");
  const [toast, setToast] = useState<Toast | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [busyStage, setBusyStage] = useState<string | null>(null);
  const busy = busyStage !== null;
  const uploadingReferences = useRef(false);
  const importingLibrary = useRef(false);

  const [healthState, setHealthState] = useState<HealthState>("checking");
  const [comfyVersion, setComfyVersion] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [isForeground, setIsForeground] = useState(true);

  const knownRefsRef = useRef<Map<string, Ref>>(new Map());
  const prompt = prompts[workflow];
  const references = referencesByWorkflow[workflow];

  const showToast = useCallback((kind: Toast["kind"], text: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ kind, text });
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  const handleAuthFailure = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.code === "auth") {
      setAuthExpired((already) => {
        if (!already) {
          Alert.alert(
            "设备授权已失效",
            "该手机令牌可能已被电脑管理端撤销，或服务数据已更换。是否立即清除当前凭证并重新配对？",
            [
              { text: "稍后", style: "cancel" },
              { text: "重新配对", style: "destructive", onPress: () => { void onUnpair().catch(() => undefined); } },
            ],
          );
        }
        return true;
      });
      return true;
    }
    return false;
  }, [onUnpair]);

  const restoreRef = useCallback((saved: SavedReference): Ref => {
    const authHeaders = api.token ? { Authorization: `Bearer ${api.token}` } : undefined;
    const isRemote = (uri?: string) => Boolean(uri && /^https?:\/\//i.test(uri));
    const thumbUri = saved.thumbnailUri || saved.previewUri || "";
    const previewUri = saved.previewUri || saved.thumbnailUri || "";
    const ref: Ref = {
      id: saved.id,
      assetId: saved.assetId,
      name: saved.name,
      thumbnailSource: isRemote(thumbUri) ? { uri: thumbUri, headers: authHeaders } : { uri: thumbUri },
      previewSource: isRemote(previewUri) ? { uri: previewUri, headers: authHeaders } : { uri: previewUri },
      width: saved.width,
      height: saved.height,
    };
    knownRefsRef.current.set(ref.assetId, ref);
    return ref;
  }, [api]);

  useEffect(() => {
    let active = true;
    draftStore.load(pairing.baseUrl, initialDraftSession).then((saved) => {
      if (!active) return;
      if (saved) {
        if (saved.workflow && WORKFLOW_DESCRIPTORS[saved.workflow]) setWorkflow(saved.workflow);
        setPrompts({ ...EMPTY_PROMPTS, ...saved.prompts });
        const restoredRefs: Record<WorkflowId, Ref[]> = {
          qwen_edit_2511: (saved.referencesByWorkflow.qwen_edit_2511 ?? []).map(restoreRef),
          qwen_image_2_1_8gb_edit: (saved.referencesByWorkflow.qwen_image_2_1_8gb_edit ?? []).map(restoreRef),
          qwen_image_2_1_8gb_t2i: [],
          minimax_h3: (saved.referencesByWorkflow.minimax_h3 ?? []).map(restoreRef),
        };
        setReferencesByWorkflow(restoredRefs);
        if (saved.videoDraft) setVideoDraft(saved.videoDraft);
        if (saved.editDraft) setEditDraft(saved.editDraft);
        if (saved.t2iDraft) setT2iDraft(saved.t2iDraft);
      }
      setDraftsHydrated(true);
    });
    return () => { active = false; };
  }, [pairing.baseUrl, restoreRef, initialDraftSession]);

  useEffect(() => {
    if (!draftsHydrated) return;
    const timer = setTimeout(() => {
      void draftStore.save({
        baseUrl: pairing.baseUrl,
        workflow,
        prompts,
        referencesByWorkflow: {
          qwen_edit_2511: serializeReferences(referencesByWorkflow.qwen_edit_2511),
          qwen_image_2_1_8gb_edit: serializeReferences(referencesByWorkflow.qwen_image_2_1_8gb_edit),
          qwen_image_2_1_8gb_t2i: [],
          minimax_h3: serializeReferences(referencesByWorkflow.minimax_h3),
        },
        videoDraft,
        editDraft,
        t2iDraft,
      }, draftSession);
    }, 350);
    return () => clearTimeout(timer);
  }, [draftsHydrated, pairing.baseUrl, workflow, prompts, referencesByWorkflow, videoDraft, editDraft, t2iDraft, draftSession]);

  useEffect(() => {
    if (!deepLink) return;
    const targetUrl = deepLink.baseUrl;
    const targetCode = deepLink.code;
    const targetName = resolvePairingDeviceName([deepLink.deviceName, pairing.deviceName], defaultDeviceName(Platform));
    onConsumeDeepLink();
    if (!targetCode) return;
    Alert.alert(
      "检测到新配对码",
      `是否使用扫码信息重新配对${targetUrl ? `（${targetUrl}）` : ""}？`,
      [
        { text: "取消", style: "cancel" },
        {
          text: "重新配对",
          onPress: () => {
            const urlToUse = targetUrl || pairing.baseUrl;
            void new RemoteApi(urlToUse).pair(targetCode, targetName)
              .then((res) => onReplacePairing({ baseUrl: urlToUse, token: res.token, deviceName: targetName }))
              .then(() => showToast("success", "已切换并完成重新配对"))
              .catch((cause) => showToast("error", errorText(cause)));
          },
        },
      ],
    );
  }, [deepLink, onConsumeDeepLink, onReplacePairing, pairing.baseUrl, pairing.deviceName, showToast]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => setIsForeground(next === "active"));
    return () => sub.remove();
  }, []);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (librarySelectionMode) {
        setLibrarySelectionMode(false);
        setTab("generate");
        return true;
      }
      if (tab !== "generate") {
        setTab("generate");
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [tab, librarySelectionMode]);

  const setPrompt = (value: string | ((previous: string) => string)) => {
    setPrompts((previous) => updateWorkflowPrompt(previous, workflow, typeof value === "function" ? value(previous[workflow]) : value));
  };

  const replaceReferences = (next: Ref[], targetWorkflow: WorkflowId = workflow) => {
    next.forEach((item) => knownRefsRef.current.set(item.assetId, item));
    const previous = referencesByWorkflow[targetWorkflow];
    setReferencesByWorkflow((current) => updateWorkflowValue(current, targetWorkflow, next));
    if (targetWorkflow === "qwen_image_2_1_8gb_edit" && previous[0]?.assetId !== next[0]?.assetId && next[0]?.width && next[0]?.height) {
      const scaleFactor = initialEditScale(next[0].width, next[0].height);
      try {
        const dimensions = calculateEditDimensions(next[0].width, next[0].height, scaleFactor);
        setEditDraft({ editSizeMode: "scale", sizeAnchor: "width", scaleFactor, width: String(dimensions.width), height: String(dimensions.height) });
      } catch {
        const anchor = next[0].width >= next[0].height ? "width" : "height";
        const dimensions = lockEditDimensions(next[0].width, next[0].height, anchor, 2048);
        setEditDraft({ editSizeMode: "dimensions", sizeAnchor: anchor, scaleFactor, width: String(dimensions.width), height: String(dimensions.height) });
      }
    }
  };

  const refreshHealth = useCallback(async () => {
    try {
      const result = await api.health();
      const comfy = result?.comfyui as { status?: string; version?: string } | undefined;
      setComfyVersion(typeof comfy?.version === "string" ? comfy.version : null);
      setHealthState(comfy?.status === "online" ? "online" : "comfy_offline");
    } catch {
      setHealthState("gateway_offline");
    }
  }, [api]);

  const refreshArtifacts = useCallback(async (showError = true) => {
    try {
      const res = await api.listArtifacts({ limit: 30, offset: 0 });
      setArtifacts(res.artifacts);
      setArtifactsHasMore(Boolean(res.has_more));
      setArtifactsError("");
    } catch (cause) {
      if (handleAuthFailure(cause)) return;
      if (showError) setArtifactsError(errorText(cause));
    }
  }, [api, handleAuthFailure]);

  const loadMoreArtifacts = useCallback(async () => {
    if (artifactsLoadingMore || !artifactsHasMore) return;
    setArtifactsLoadingMore(true);
    try {
      const res = await api.listArtifacts({ limit: 30, offset: artifacts.length });
      setArtifacts((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...res.artifacts.filter((item) => !seen.has(item.id))];
      });
      setArtifactsHasMore(Boolean(res.has_more));
      setArtifactsError("");
    } catch (cause) {
      if (!handleAuthFailure(cause)) setArtifactsError(errorText(cause));
    } finally {
      setArtifactsLoadingMore(false);
    }
  }, [api, artifacts.length, artifactsHasMore, artifactsLoadingMore, handleAuthFailure]);

  const refreshJobs = useCallback(async (fromBackground = false) => {
    if (pollingJobs.current || authExpired) return;
    pollingJobs.current = true;
    try {
      const next = (await api.listJobs()).jobs;
      const hadInitialSnapshot = initialJobsLoaded.current;
      const refreshProduced = hadInitialSnapshot && shouldRefreshArtifacts(jobsSnapshot.current, next);
      initialJobsLoaded.current = true;
      setJobs(next);
      setTasksError("");
      jobsSnapshot.current = next;
      if (refreshProduced) {
        await refreshArtifacts(false);
        showToast("success", "有新任务生成完成，可在“产物”中查看");
      }
    } catch (cause) {
      if (!handleAuthFailure(cause) && !fromBackground) {
        setTasksError(errorText(cause));
      }
    } finally {
      pollingJobs.current = false;
    }
  }, [api, authExpired, handleAuthFailure, refreshArtifacts, showToast]);

  useEffect(() => {
    void refreshHealth();
    void refreshJobs(false);
    void refreshArtifacts(true);
  }, [refreshHealth, refreshJobs, refreshArtifacts]);

  const hasActiveJobs = useMemo(
    () => jobs.some((job) => job.status === "queued" || job.status === "uploading" || job.status === "submitted" || job.status === "running"),
    [jobs],
  );

  useEffect(() => {
    if (!isForeground || authExpired) return;
    const intervalMs = hasActiveJobs ? 2500 : 15000;
    const timer = setInterval(() => {
      void refreshJobs(true);
      void refreshHealth();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [isForeground, authExpired, hasActiveJobs, refreshJobs, refreshHealth]);

  async function pickReferences() {
    if (uploadingReferences.current || busy) return;
    const maximum = WORKFLOW_DESCRIPTORS[workflow].maxReferences;
    const remaining = maximum - references.length;
    if (remaining <= 0) {
      setGenerateError(maximum === 0 ? "当前工作流不使用参考图" : `当前工作流最多 ${maximum} 张参考图`);
      return;
    }
    uploadingReferences.current = true;
    setBusyStage("正在选择图片...");
    setGenerateError("");
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsMultipleSelection: true,
        selectionLimit: remaining,
        quality: 0.95,
      });
      if (result.canceled || result.assets.length === 0) return;
      setBusyStage(`正在上传 ${result.assets.length} 张参考图...`);
      const uploaded = await api.uploadImages(result.assets.map((asset, index) => ({
        uri: asset.uri,
        name: asset.fileName || `reference-${index + 1}.jpg`,
        type: asset.mimeType || "image/jpeg",
      })));
      const next = uploaded.assets.map((asset, index) => ({
        id: asset.id,
        assetId: asset.id,
        name: asset.filename,
        ...phoneReferenceSources(result.assets[index].uri),
        width: asset.width,
        height: asset.height,
      }));
      replaceReferences([...references, ...next]);
      showToast("success", `已添加 ${next.length} 张手机参考图`);
    } catch (cause) {
      if (!handleAuthFailure(cause)) setGenerateError(errorText(cause));
    } finally {
      uploadingReferences.current = false;
      setBusyStage(null);
    }
  }

  async function importFromLibrary(selectedImages: LibraryImage[]) {
    if (importingLibrary.current || selectedImages.length === 0) return;
    const maximum = WORKFLOW_DESCRIPTORS[workflow].maxReferences;
    const remaining = maximum - references.length;
    if (maximum === 0 || remaining <= 0) {
      showToast("info", maximum === 0 ? "当前工作流不使用参考图" : `当前工作流最多 ${maximum} 张参考图`);
      setLibrarySelectionMode(false);
      setTab("generate");
      return;
    }
    const batch = selectedImages.slice(0, remaining);
    importingLibrary.current = true;
    setBusyStage(`正在从电脑图库导入 ${batch.length} 张参考图...`);
    setGenerateError("");
    try {
      const importedRefs: Ref[] = [];
      for (const image of batch) {
        const uploaded = await api.importLibraryImage(image);
        importedRefs.push({
          id: uploaded.id,
          assetId: uploaded.id,
          name: uploaded.filename,
          ...libraryReferenceSources(api, image),
          width: uploaded.width,
          height: uploaded.height,
        });
      }
      replaceReferences([...references, ...importedRefs]);
      setLibrarySelectionMode(false);
      setTab("generate");
      showToast("success", importedRefs.length === 1 ? `已加入 ${importedRefs[0].name}` : `已加入 ${importedRefs.length} 张图库参考图`);
    } catch (cause) {
      if (!handleAuthFailure(cause)) {
        setGenerateError(errorText(cause));
        showToast("error", errorText(cause));
      }
      setLibrarySelectionMode(false);
      setTab("generate");
    } finally {
      importingLibrary.current = false;
      setBusyStage(null);
    }
  }

  async function importArtifactAsReference(artifact: Artifact) {
    if (busy) return;
    if (!artifact.mime_type.startsWith("image/")) {
      showToast("info", "仅图片产物可直接用作参考图");
      return;
    }
    const targetWorkflow: WorkflowId = WORKFLOW_DESCRIPTORS[workflow].maxReferences === 0 ? "qwen_image_2_1_8gb_edit" : workflow;
    const targetRefs = referencesByWorkflow[targetWorkflow];
    const maximum = WORKFLOW_DESCRIPTORS[targetWorkflow].maxReferences;
    if (targetRefs.length >= maximum) {
      showToast("info", `${WORKFLOW_DESCRIPTORS[targetWorkflow].label} 最多 ${maximum} 张参考图，请先删减后再添加`);
      return;
    }
    setBusyStage("正在导入产物作为参考图...");
    try {
      const uploaded = await api.importArtifactImage(artifact.id);
      const authHeaders = api.token ? { Authorization: `Bearer ${api.token}` } : undefined;
      const ref: Ref = {
        id: uploaded.id,
        assetId: uploaded.id,
        name: uploaded.filename,
        thumbnailSource: { uri: api.artifactThumbnailUrl(artifact), headers: authHeaders },
        previewSource: { uri: api.mediaUrl(`/api/v1/artifacts/${encodeURIComponent(artifact.id)}/content`), headers: authHeaders },
        width: uploaded.width,
        height: uploaded.height,
      };
      replaceReferences([...targetRefs, ref], targetWorkflow);
      if (targetWorkflow !== workflow) setWorkflow(targetWorkflow);
      setTab("generate");
      showToast("success", targetWorkflow !== workflow ? "已切换至 Qwen Image 2.1 Edit 并加入参考图" : "已将产物加入参考图");
    } catch (cause) {
      if (!handleAuthFailure(cause)) showToast("error", errorText(cause));
    } finally {
      setBusyStage(null);
    }
  }

  async function submit() {
    setGenerateError("");
    const refs = normalizeReferences(references.map((item) => item.assetId));
    if (!prompt.trim()) { setGenerateError("请先输入提示词"); return; }
    if (!validateReferenceCount(workflow, refs.length)) {
      const descriptor = WORKFLOW_DESCRIPTORS[workflow];
      setGenerateError(descriptor.minReferences === 0 ? "当前工作流不接受参考图" : `请添加 ${descriptor.minReferences}-${descriptor.maxReferences} 张参考图`);
      return;
    }
    setBusyStage("正在提交任务...");
    try {
      if (workflow === "minimax_h3") {
        const calculated = calculateVideoDimensions(videoDraft.ratio, videoDraft.quality);
        const width = videoDraft.custom ? Number(videoDraft.width) : calculated.width;
        const height = videoDraft.custom ? Number(videoDraft.height) : calculated.height;
        const frames = Number(videoDraft.frames);
        const settings = validateVideoSettings(width, height, frames);
        if (!settings.ok) { setGenerateError(settings.error); return; }
        await api.createVideoJob(prompt.trim(), refs, settings.width, settings.height, frames);
      } else if (workflow === "qwen_edit_2511") {
        await api.createImageJob({ prompt: prompt.trim(), workflow, referenceAssetIds: refs });
      } else if (workflow === "qwen_image_2_1_8gb_edit") {
        const first = references[0];
        if (!first?.width || !first?.height) { setGenerateError("无法读取首张参考图的尺寸，请重新添加图片"); return; }
        if (editDraft.editSizeMode === "scale") {
          calculateEditDimensions(first.width, first.height, editDraft.scaleFactor);
          await api.createImageJob({ prompt: prompt.trim(), workflow, referenceAssetIds: refs, editSizeMode: "scale", scaleFactor: editDraft.scaleFactor });
        } else {
          const dimensions = editDraft[editDraft.sizeAnchor].trim()
            ? lockEditDimensions(first.width, first.height, editDraft.sizeAnchor, Number(editDraft[editDraft.sizeAnchor]))
            : null;
          const width = dimensions?.width ?? Number(editDraft.width);
          const height = dimensions?.height ?? Number(editDraft.height);
          if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 32 || width > 2048 || height > 2048 || width % 32 || height % 32) {
            throw new Error("编辑尺寸必须为 32 的倍数，且在 32～2048 像素之间");
          }
          await api.createImageJob({ prompt: prompt.trim(), workflow, referenceAssetIds: refs, editSizeMode: "dimensions", width, height });
        }
      } else {
        const calculated = calculateImageDimensions(t2iDraft.ratio, t2iDraft.quality);
        const dimensions = t2iDraft.custom
          ? normalizeImageDimensions(Number(t2iDraft.width), Number(t2iDraft.height))
          : calculated;
        await api.createImageJob({ prompt: prompt.trim(), workflow, referenceAssetIds: [], width: dimensions.width, height: dimensions.height });
      }
      setTab("tasks");
      showToast("success", "任务已进入队列");
      await refreshJobs(false);
    } catch (cause) {
      if (!handleAuthFailure(cause)) setGenerateError(errorText(cause));
    } finally {
      setBusyStage(null);
    }
  }

  async function cancelJob(job: GenerationJob) {
    try {
      await api.cancelJob(job.id);
      showToast("info", "已请求取消任务");
      await refreshJobs(false);
    } catch (cause) {
      if (!handleAuthFailure(cause)) showToast("error", errorText(cause));
    }
  }

  function reuseJob(job: GenerationJob) {
    const targetWorkflow: WorkflowId = job.workflow && WORKFLOW_DESCRIPTORS[job.workflow]
      ? job.workflow
      : (job.kind === "video" ? "minimax_h3" : "qwen_edit_2511");
    setWorkflow(targetWorkflow);
    if (job.prompt) {
      setPrompts((prev) => updateWorkflowPrompt(prev, targetWorkflow, job.prompt!));
    }
    if (targetWorkflow === "minimax_h3" && job.width && job.height && job.frames) {
      setVideoDraft((prev) => ({ ...prev, custom: true, width: String(job.width), height: String(job.height), frames: String(job.frames) }));
    } else if (targetWorkflow === "qwen_image_2_1_8gb_t2i" && job.width && job.height) {
      setT2iDraft((prev) => ({ ...prev, custom: true, width: String(job.width), height: String(job.height) }));
    } else if (targetWorkflow === "qwen_image_2_1_8gb_edit" && (job.scale_factor || (job.width && job.height))) {
      setEditDraft((prev) => ({
        ...prev,
        editSizeMode: job.edit_size_mode === "dimensions" ? "dimensions" : "scale",
        scaleFactor: job.scale_factor ?? prev.scaleFactor,
        ...(job.width && job.height ? { width: String(job.width), height: String(job.height) } : {}),
      }));
    }
    const desiredIds = job.reference_asset_ids ?? [];
    const recoveredRefs = desiredIds.map((id) => knownRefsRef.current.get(id)).filter((item): item is Ref => Boolean(item));
    if (desiredIds.length > 0 && recoveredRefs.length === desiredIds.length) {
      setReferencesByWorkflow((prev) => updateWorkflowValue(prev, targetWorkflow, recoveredRefs));
      showToast("success", "已完整复用该任务的参数与参考图");
    } else if (desiredIds.length > 0) {
      if (recoveredRefs.length > 0) setReferencesByWorkflow((prev) => updateWorkflowValue(prev, targetWorkflow, recoveredRefs));
      showToast("info", "已复用提示词和参数，请补充未缓存的参考图");
    } else {
      showToast("success", "已复用该任务参数到生成页");
    }
    setTab("generate");
  }

  function viewJobArtifact(job: GenerationJob) {
    if (job.artifacts.length === 0) return;
    const targetId = job.artifacts[0].id;
    setArtifacts((prev) => {
      const existing = new Set(prev.map((a) => a.id));
      const missing = job.artifacts.filter((a) => !existing.has(a.id));
      return missing.length > 0 ? [...missing, ...prev] : prev;
    });
    setFocusArtifactId(targetId);
    setTab("artifacts");
  }

  const healthMeta = healthState === "online"
    ? { dot: styles.dotOnline, label: "在线" }
    : healthState === "comfy_offline"
      ? { dot: styles.dotWarn, label: "ComfyUI 离线" }
      : healthState === "gateway_offline"
        ? { dot: styles.dotOffline, label: "连接断开" }
        : { dot: styles.dotWarn, label: "检查中" };

  return (
    <View style={styles.safe}>
      <StatusBar style="dark" />
      <View style={styles.appShell}>
        <View style={[styles.headerShell, { paddingTop: insets.top }]}>
          <View style={styles.header}>
            <View>
              <Text style={styles.headerTitle}>Remote ComfyUI</Text>
              <Text style={styles.headerSub}>{pairing.baseUrl}</Text>
            </View>
            <Pressable
              accessibilityLabel="服务连接状态"
              onPress={() => {
                void refreshHealth();
                Alert.alert(
                  "连接状态",
                  healthState === "online"
                    ? `Gateway 与 ComfyUI 均在线${comfyVersion ? `（ComfyUI ${comfyVersion}）` : ""}`
                    : healthState === "comfy_offline"
                      ? "Gateway 在线，但本机 ComfyUI 未响应，请先在电脑启动 ComfyUI。"
                      : "无法连接到电脑 Gateway，请检查局域网连接或电脑服务是否运行。",
                );
              }}
              style={styles.statusPill}
            >
              <View style={[styles.statusDot, healthMeta.dot]} />
              <Text style={styles.statusLabel}>{healthMeta.label}</Text>
            </Pressable>
          </View>
        </View>

        {toast && (
          <Pressable
            onPress={() => setToast(null)}
            style={[
              styles.toast,
              toast.kind === "success" ? styles.toastSuccess : toast.kind === "error" ? styles.toastError : styles.toastInfo,
            ]}
          >
            <Text style={styles.toastText}>{toast.text}</Text>
          </Pressable>
        )}

        <View style={styles.tabStage}>
          <View style={[styles.tabPane, tab !== "generate" && styles.tabHidden]}>
            <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.tabPane}>
              <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
                <GeneratePage
                  workflow={workflow}
                  setWorkflow={setWorkflow}
                  prompt={prompt}
                  setPrompt={setPrompt}
                  references={references}
                  onPick={pickReferences}
                  onPickLibrary={() => { setLibrarySelectionMode(true); setTab("library"); }}
                  onMove={(from, to) => {
                    const next = moveReference(references, from, to);
                    replaceReferences(next);
                    setPrompt((val) => remapPictureTokensOnMove(val, from, to));
                  }}
                  onRemove={(index) => {
                    const next = references.filter((_, itemIndex) => itemIndex !== index);
                    replaceReferences(next);
                    setPrompt((val) => remapPictureTokensOnRemove(val, index, next.length));
                  }}
                  onInsert={(position) => setPrompt((value) => insertPictureToken(value, position))}
                  videoDraft={videoDraft}
                  setVideoDraft={setVideoDraft}
                  editDraft={editDraft}
                  setEditDraft={setEditDraft}
                  t2iDraft={t2iDraft}
                  setT2iDraft={setT2iDraft}
                  onSubmit={submit}
                  busy={busy}
                  busyStage={busyStage}
                  error={generateError}
                />
              </ScrollView>
            </KeyboardAvoidingView>
          </View>

          <View style={[styles.tabPane, tab !== "tasks" && styles.tabHidden]}>
            <TasksPage
              jobs={jobs}
              error={tasksError}
              onRefresh={() => refreshJobs(false)}
              onCancel={cancelJob}
              onReuse={reuseJob}
              onViewArtifacts={viewJobArtifact}
            />
          </View>

          <View style={[styles.tabPane, tab !== "artifacts" && styles.tabHidden]}>
            <ArtifactsPage
              artifacts={artifacts}
              api={api}
              error={artifactsError}
              hasMore={artifactsHasMore}
              loadingMore={artifactsLoadingMore}
              focusArtifactId={focusArtifactId}
              onClearFocus={() => setFocusArtifactId(null)}
              onRefresh={() => refreshArtifacts(true)}
              onLoadMore={loadMoreArtifacts}
              onToast={showToast}
              onImportAsReference={importArtifactAsReference}
              onAuthFailure={handleAuthFailure}
            />
          </View>

          <View style={[styles.tabPane, tab !== "library" && styles.tabHidden]}>
            <LibraryPage
              api={api}
              cache={libraryCache}
              selectionMode={librarySelectionMode}
              remainingSlots={Math.max(0, WORKFLOW_DESCRIPTORS[workflow].maxReferences - references.length)}
              importing={busy}
              onCancelSelection={() => { setLibrarySelectionMode(false); setTab("generate"); }}
              onConfirmSelection={importFromLibrary}
              onToast={showToast}
              onAuthFailure={handleAuthFailure}
            />
          </View>

          <View style={[styles.tabPane, tab !== "settings" && styles.tabHidden]}>
            <ScrollView contentContainerStyle={styles.content}>
              <SettingsPage
                pairing={pairing}
                healthState={healthState}
                comfyVersion={comfyVersion}
                onRefreshHealth={refreshHealth}
                onReplacePairing={onReplacePairing}
                onToast={showToast}
                onUnpair={onUnpair}
              />
            </ScrollView>
          </View>
        </View>

        {/* 62 是 styles.tabBar 的基础高度，安全区叠加在它下面，保证内容区不被压扁。 */}
        <View style={[styles.tabBar, { minHeight: 62 + insets.bottom, paddingBottom: insets.bottom }]}>
          {([
            ["generate", "生成"],
            ["tasks", hasActiveJobs ? `任务(${jobs.filter((j) => j.status === "queued" || j.status === "uploading" || j.status === "submitted" || j.status === "running").length})` : "任务"],
            ["artifacts", "产物"],
            ["library", "图库"],
            ["settings", "设置"],
          ] as [Tab, string][]).map(([key, label]) => (
            <Pressable
              key={key}
              onPress={() => {
                setLibrarySelectionMode(false);
                setTab(key);
              }}
              style={[styles.tab, tab === key && styles.tabActive]}
            >
              <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{label}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </View>
  );
}

function GeneratePage({
  workflow,
  setWorkflow,
  prompt,
  setPrompt,
  references,
  onPick,
  onPickLibrary,
  onMove,
  onRemove,
  onInsert,
  videoDraft,
  setVideoDraft,
  editDraft,
  setEditDraft,
  t2iDraft,
  setT2iDraft,
  onSubmit,
  busy,
  busyStage,
  error,
}: {
  workflow: WorkflowId;
  setWorkflow: (workflow: WorkflowId) => void;
  prompt: string;
  setPrompt: (value: string) => void;
  references: ReferenceItem[];
  onPick: () => Promise<void>;
  onPickLibrary: () => void;
  onMove: (from: number, to: number) => void;
  onRemove: (index: number) => void;
  onInsert: (index: number) => void;
  videoDraft: VideoDraft;
  setVideoDraft: (value: VideoDraft) => void;
  editDraft: EditImageSettingsDraft;
  setEditDraft: (value: EditImageSettingsDraft) => void;
  t2iDraft: T2IImageSettingsDraft;
  setT2iDraft: (value: T2IImageSettingsDraft) => void;
  onSubmit: () => Promise<void>;
  busy: boolean;
  busyStage: string | null;
  error: string;
}) {
  const descriptor = WORKFLOW_DESCRIPTORS[workflow];
  const usesReferences = descriptor.maxReferences > 0;
  return (
    <View style={styles.page}>
      <Text style={styles.pageTitle}>开始生成</Text>
      <WorkflowPicker value={workflow} onChange={setWorkflow} disabled={busy} />
      <Text style={styles.fieldLabel}>提示词</Text>
      <TextInput
        multiline
        textAlignVertical="top"
        value={prompt}
        onChangeText={setPrompt}
        placeholder={usesReferences ? "描述你想要的结果，可点参考图上的 <N> 插入编号" : "描述你想生成的图片"}
        style={[styles.input, styles.promptInput]}
      />
      {usesReferences && (
        <>
          <View style={styles.rowBetween}>
            <Text style={styles.fieldLabel}>
              参考图 ({references.length}/{descriptor.maxReferences}){workflow === "qwen_image_2_1_8gb_edit" ? " · 首张为目标图" : ""}
            </Text>
            <View style={styles.rowActions}>
              <Pressable disabled={busy} onPress={onPickLibrary} style={[styles.textButton, busy && styles.disabled]}>
                <Text style={styles.textButtonText}>从图库选</Text>
              </Pressable>
              <Pressable disabled={busy} onPress={onPick} style={[styles.textButton, busy && styles.disabled]}>
                <Text style={styles.textButtonText}>从手机选</Text>
              </Pressable>
            </View>
          </View>
          <ReferenceImageStrip
            items={references}
            markFirstAsTarget={workflow === "qwen_image_2_1_8gb_edit"}
            onMove={onMove}
            onRemove={onRemove}
            onInsertToken={onInsert}
          />
        </>
      )}
      {workflow === "qwen_image_2_1_8gb_edit" && (
        <ImageSettings
          workflow={workflow}
          value={editDraft}
          onChange={(next) => setEditDraft(next as EditImageSettingsDraft)}
          source={references[0]?.width && references[0]?.height ? { width: references[0].width, height: references[0].height } : undefined}
        />
      )}
      {workflow === "qwen_image_2_1_8gb_t2i" && (
        <ImageSettings workflow={workflow} value={t2iDraft} onChange={(next) => setT2iDraft(next as T2IImageSettingsDraft)} />
      )}
      {workflow === "minimax_h3" && <VideoSettings value={videoDraft} onChange={setVideoDraft} />}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <PrimaryButton
        title={busyStage ?? (workflow === "minimax_h3" ? "提交视频任务" : workflow === "qwen_edit_2511" || workflow === "qwen_image_2_1_8gb_edit" ? "提交图片编辑任务" : "提交文生图任务")}
        onPress={onSubmit}
        disabled={busy}
      />
    </View>
  );
}

function TasksPage({
  jobs,
  error,
  onRefresh,
  onCancel,
  onReuse,
  onViewArtifacts,
}: {
  jobs: GenerationJob[];
  error: string;
  onRefresh: () => Promise<void>;
  onCancel: (job: GenerationJob) => Promise<void>;
  onReuse: (job: GenerationJob) => void;
  onViewArtifacts: (job: GenerationJob) => void;
}) {
  const [now, setNow] = useState(Date.now() / 1000);
  const [refreshing, setRefreshing] = useState(false);

  const hasRunning = jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try { await onRefresh(); } finally { setRefreshing(false); }
  };

  const statusBadgeStyle = (status: string) => {
    if (status === "running" || status === "uploading") return styles.badgeRunning;
    if (status === "queued" || status === "submitted") return styles.badgeQueued;
    if (status === "succeeded") return styles.badgeSuccess;
    if (status === "failed") return styles.badgeError;
    return styles.badgeNeutral;
  };

  const confirmCancel = (job: GenerationJob) => {
    if (job.status === "queued" || job.status === "uploading") {
      void onCancel(job);
      return;
    }
    Alert.alert("确认取消任务", "这会尝试通知电脑上的 ComfyUI 中断或移除该任务。", [
      { text: "继续运行", style: "cancel" },
      { text: "确认取消", style: "destructive", onPress: () => void onCancel(job) },
    ]);
  };

  return (
    <FlatList
      data={jobs}
      keyExtractor={(item) => item.id}
      contentContainerStyle={styles.listContent}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
      ListHeaderComponent={
        <View style={{ marginBottom: 8 }}>
          <View style={styles.rowBetween}>
            <Text style={styles.pageTitle}>任务</Text>
            <Pressable onPress={() => void handleRefresh()} style={styles.textButton}>
              <Text style={styles.textButtonText}>刷新</Text>
            </Pressable>
          </View>
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      }
      ListEmptyComponent={<Text style={styles.emptyPage}>还没有任务，在“生成”页提交后可在这里查看进度</Text>}
      renderItem={({ item: job }) => {
        const knownWorkflow = job.workflow && Object.prototype.hasOwnProperty.call(WORKFLOW_DESCRIPTORS, job.workflow)
          ? WORKFLOW_DESCRIPTORS[job.workflow].label
          : undefined;
        const canCancel = job.status === "queued" || job.status === "uploading" || job.status === "submitted" || job.status === "running";
        const specParts: string[] = [];
        if (job.width && job.height) specParts.push(`${job.width}×${job.height}`);
        if (job.frames) specParts.push(`${job.frames}帧 (${formatVideoDuration(job.frames)})`);
        if (job.created_at) specParts.push(new Date(job.created_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
        const progressPct = job.progress && job.progress.max > 0 ? Math.min(100, Math.round((job.progress.value / job.progress.max) * 100)) : null;

        return (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.rowTitle}>{knownWorkflow || (job.kind === "image" ? "图片编辑" : "参考图生视频")}</Text>
              <Text style={[styles.badge, statusBadgeStyle(job.status)]}>{formatJobStatus(job.status)}</Text>
            </View>
            {job.prompt ? <Text numberOfLines={2} style={styles.promptPreview}>{job.prompt}</Text> : null}
            <Text style={styles.rowSub}>{specParts.length ? `${specParts.join(" · ")} · ` : ""}#{job.id.slice(-6)}</Text>
            {job.status === "submitted" && job.queue_position ? (
              <Text style={styles.status}>ComfyUI 排队中：第 {job.queue_position} 位</Text>
            ) : null}
            {job.status === "running" && job.started_at ? (
              <Text style={styles.status}>
                {formatElapsed(job.started_at, now)}
                {progressPct !== null && job.progress ? ` · 采样进度 ${job.progress.value}/${job.progress.max} (${progressPct}%)` : ""}
              </Text>
            ) : null}
            {job.status === "running" && progressPct !== null ? (
              <View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${progressPct}%` }]} /></View>
            ) : null}
            {job.status === "succeeded" && job.started_at && job.updated_at ? (
              <Text style={styles.rowSub}>完成 · {formatElapsed(job.started_at, job.updated_at).replace("已花费", "耗时")}</Text>
            ) : null}
            {job.error ? <Text style={styles.error}>{job.error}</Text> : null}
            <View style={styles.actions}>
              {job.artifacts.length > 0 && (
                <Pressable onPress={() => onViewArtifacts(job)} style={styles.secondaryButton}>
                  <Text style={styles.textButtonText}>查看产物 ({job.artifacts.length})</Text>
                </Pressable>
              )}
              {job.prompt ? (
                <Pressable onPress={() => onReuse(job)} style={styles.secondaryButton}>
                  <Text style={styles.secondaryButtonText}>复用参数</Text>
                </Pressable>
              ) : null}
              {canCancel && (
                <Pressable onPress={() => confirmCancel(job)} style={styles.secondaryButton}>
                  <Text style={styles.dangerText}>取消</Text>
                </Pressable>
              )}
            </View>
          </View>
        );
      }}
    />
  );
}

function ArtifactsPage({
  artifacts,
  api,
  error,
  hasMore,
  loadingMore,
  focusArtifactId,
  onClearFocus,
  onRefresh,
  onLoadMore,
  onToast,
  onImportAsReference,
  onAuthFailure,
}: {
  artifacts: Artifact[];
  api: RemoteApi;
  error: string;
  hasMore: boolean;
  loadingMore: boolean;
  focusArtifactId: string | null;
  onClearFocus: () => void;
  onRefresh: () => Promise<void>;
  onLoadMore: () => Promise<void>;
  onToast: (kind: Toast["kind"], text: string) => void;
  onImportAsReference: (artifact: Artifact) => Promise<void>;
  onAuthFailure: (cause: unknown) => boolean;
}) {
  const [selected, setSelected] = useState<Artifact | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!focusArtifactId) return;
    const match = artifacts.find((item) => item.id === focusArtifactId);
    if (match) {
      setSelected(match);
      onClearFocus();
    }
  }, [focusArtifactId, artifacts, onClearFocus]);

  const insets = useSafeAreaInsets();

  const handleRefresh = async () => {
    setRefreshing(true);
    try { await onRefresh(); } finally { setRefreshing(false); }
  };

  async function saveOrShare(artifact: Artifact, share: boolean) {
    if (savingId) return;
    setSavingId(artifact.id);
    try {
      const outcome = await downloadAndSaveOrShare({
        api,
        url: `/api/v1/artifacts/${encodeURIComponent(artifact.id)}/content`,
        filenameBase: artifact.id,
        mimeType: artifact.mime_type,
        share,
      });
      if (outcome === "saved") onToast("success", "已保存到手机相册");
    } catch (cause) {
      if (!onAuthFailure(cause)) Alert.alert(share ? "分享失败" : "保存失败", errorText(cause));
    } finally {
      setSavingId(null);
    }
  }

  async function remove(artifact: Artifact) {
    setDeleting(artifact.id);
    try {
      await api.deleteArtifact(artifact.id);
      if (selected?.id === artifact.id) setSelected(null);
      onToast("info", "已删除电脑上的产物");
      await onRefresh();
    } catch (cause) {
      if (!onAuthFailure(cause)) Alert.alert("删除失败", errorText(cause));
    } finally {
      setDeleting(null);
    }
  }

  const confirmDelete = (artifact: Artifact) => Alert.alert(
    "删除电脑上的产物",
    "这会永久删除 Gateway 保存的产物文件，无法恢复。电脑图库原图不会删除。",
    [
      { text: "取消", style: "cancel" },
      { text: "永久删除", style: "destructive", onPress: () => void remove(artifact) },
    ],
  );

  const authHeaders = api.token ? { Authorization: `Bearer ${api.token}` } : undefined;

  return (
    <View style={styles.tabPane}>
      <FlatList
        data={artifacts}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
        onEndReached={() => void onLoadMore()}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={
          <View style={{ marginBottom: 8 }}>
            <View style={styles.rowBetween}>
              <Text style={styles.pageTitle}>产物</Text>
              <Pressable onPress={() => void handleRefresh()} style={styles.textButton}>
                <Text style={styles.textButtonText}>刷新</Text>
              </Pressable>
            </View>
            {error ? <Text style={styles.error}>{error}</Text> : null}
          </View>
        }
        ListEmptyComponent={<Text style={styles.emptyPage}>生成完成的最新产物会显示在最上方</Text>}
        ListFooterComponent={
          hasMore ? (
            <Pressable disabled={loadingMore} onPress={() => void onLoadMore()} style={styles.secondaryWideButton}>
              <Text style={styles.secondaryWideText}>{loadingMore ? "加载中..." : "加载更多产物"}</Text>
            </Pressable>
          ) : null
        }
        renderItem={({ item: artifact }) => {
          const isImage = artifact.mime_type.startsWith("image/");
          const isVideo = artifact.mime_type.startsWith("video/");
          const workflowLabel = artifact.workflow && WORKFLOW_DESCRIPTORS[artifact.workflow] ? WORKFLOW_DESCRIPTORS[artifact.workflow].label : "";
          const sizeLabel = artifact.size >= 1024 * 1024 ? `${(artifact.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(artifact.size / 1024))} KB`;
          const metaParts = [
            workflowLabel,
            artifact.width && artifact.height ? `${artifact.width}×${artifact.height}` : "",
            artifact.frames ? `${artifact.frames}帧` : "",
            sizeLabel,
            new Date(artifact.created_at * 1000).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
          ].filter(Boolean);

          return (
            <View style={styles.artifact}>
              <Pressable
                accessibilityLabel={isImage ? "放大预览图片" : "预览视频"}
                onPress={() => setSelected(artifact)}
                style={styles.preview}
              >
                {isImage ? (
                  <Image source={{ uri: api.artifactThumbnailUrl(artifact), headers: authHeaders }} style={styles.previewImage} />
                ) : isVideo ? (
                  <VideoCoverThumbnail uri={api.artifactThumbnailUrl(artifact)} headers={authHeaders} />
                ) : (
                  <Text style={styles.videoCoverText}>点击查看文件</Text>
                )}
              </Pressable>
              {artifact.prompt ? <Text numberOfLines={2} style={styles.promptPreview}>{artifact.prompt}</Text> : null}
              <Text style={styles.rowSub}>{metaParts.join(" · ")}</Text>
              <View style={styles.actions}>
                <Pressable disabled={savingId === artifact.id} onPress={() => void saveOrShare(artifact, false)} style={styles.secondaryButton}>
                  <Text style={styles.secondaryButtonText}>{savingId === artifact.id ? "保存中..." : "保存"}</Text>
                </Pressable>
                <Pressable disabled={savingId === artifact.id} onPress={() => void saveOrShare(artifact, true)} style={styles.secondaryButton}>
                  <Text style={styles.secondaryButtonText}>分享</Text>
                </Pressable>
                {isImage && (
                  <Pressable onPress={() => void onImportAsReference(artifact)} style={styles.secondaryButton}>
                    <Text style={styles.textButtonText}>设为参考</Text>
                  </Pressable>
                )}
                <Pressable disabled={deleting === artifact.id} onPress={() => confirmDelete(artifact)} style={styles.secondaryButton}>
                  <Text style={styles.dangerText}>{deleting === artifact.id ? "删除中" : "删除"}</Text>
                </Pressable>
              </View>
            </View>
          );
        }}
      />

      <Modal visible={selected !== null} animationType="slide" statusBarTranslucent onRequestClose={() => setSelected(null)}>
        <View style={[styles.viewer, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <View style={styles.viewerHeader}>
            <Pressable onPress={() => setSelected(null)}><Text style={styles.viewerControl}>关闭</Text></Pressable>
            {selected && (
              <View style={styles.viewerActions}>
                <Pressable disabled={savingId === selected.id} onPress={() => void saveOrShare(selected, false)}>
                  <Text style={styles.viewerControl}>{savingId === selected.id ? "保存中" : "保存"}</Text>
                </Pressable>
                <Pressable disabled={savingId === selected.id} onPress={() => void saveOrShare(selected, true)}>
                  <Text style={styles.viewerControl}>分享</Text>
                </Pressable>
                {selected.mime_type.startsWith("image/") && (
                  <Pressable onPress={() => { const current = selected; setSelected(null); void onImportAsReference(current); }}>
                    <Text style={styles.viewerControl}>设为参考</Text>
                  </Pressable>
                )}
                <Pressable disabled={deleting === selected.id} onPress={() => confirmDelete(selected)}>
                  <Text style={[styles.viewerControl, styles.viewerDanger]}>删除</Text>
                </Pressable>
              </View>
            )}
          </View>
          {selected?.mime_type.startsWith("image/") && (
            <ZoomableImage
              key={selected.id}
              thumbnailSource={{ uri: api.artifactThumbnailUrl(selected), headers: authHeaders }}
              source={{ uri: api.mediaUrl(`/api/v1/artifacts/${encodeURIComponent(selected.id)}/content`), headers: authHeaders }}
            />
          )}
          {selected?.mime_type.startsWith("video/") && <VideoPreview key={selected.id} artifact={selected} api={api} />}
          {selected && !selected.mime_type.startsWith("image/") && !selected.mime_type.startsWith("video/") && (
            <Text style={styles.viewerText}>该文件暂不支持应用内预览，可保存后用其他应用打开。</Text>
          )}
        </View>
      </Modal>
    </View>
  );
}

function VideoCoverThumbnail({ uri, headers }: { uri: string; headers?: Record<string, string> }) {
  const [failed, setFailed] = useState(false);
  return (
    <View style={{ width: "100%", height: "100%" }}>
      {!failed ? (
        <Image source={{ uri, headers }} onError={() => setFailed(true)} style={styles.previewImage} />
      ) : (
        <View style={styles.videoCoverFallback}>
          <Text style={styles.videoCoverText}>点击播放视频</Text>
        </View>
      )}
      <View style={styles.playBadge}><Text style={styles.playBadgeText}>▶</Text></View>
    </View>
  );
}

function VideoPreview({ artifact, api }: { artifact: Artifact; api: RemoteApi }) {
  const player = useVideoPlayer(
    {
      uri: api.mediaUrl(`/api/v1/artifacts/${encodeURIComponent(artifact.id)}/content`),
      headers: api.token ? { Authorization: `Bearer ${api.token}` } : undefined,
    },
    (instance) => {
      instance.loop = true;
      instance.play();
    },
  );
  return <VideoView player={player} nativeControls contentFit="contain" style={styles.videoPlayer} />;
}

function LibraryPage({
  api,
  cache,
  selectionMode,
  remainingSlots,
  importing,
  onCancelSelection,
  onConfirmSelection,
  onToast,
  onAuthFailure,
}: {
  api: RemoteApi;
  cache: LibraryCache;
  selectionMode: boolean;
  remainingSlots: number;
  importing: boolean;
  onCancelSelection: () => void;
  onConfirmSelection: (images: LibraryImage[]) => Promise<void>;
  onToast: (kind: Toast["kind"], text: string) => void;
  onAuthFailure: (cause: unknown) => boolean;
}) {
  const [libraries, setLibraries] = useState<Library[]>(() => cache.libraries ?? []);
  const [selected, setSelected] = useState<Library | null>(() => cache.libraries?.find((item) => item.id === cache.selectedId) ?? null);
  const [images, setImages] = useState<LibraryImage[]>(() => cache.selectedId ? cache.get(cache.selectedId)?.images ?? [] : []);
  const [searchText, setSearchText] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<LibraryImage | null>(null);
  const [saving, setSaving] = useState(false);
  const [hasMore, setHasMore] = useState(() => cache.selectedId ? cache.get(cache.selectedId)?.hasMore ?? false : false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(() => cache.libraries === null);
  const [refreshing, setRefreshing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [forceRefreshToken, setForceRefreshToken] = useState(0);
  const skipCacheOnceRef = useRef(false);
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const [pickedMap, setPickedMap] = useState<Record<string, LibraryImage>>({});
  const requestId = useRef(0);
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (!selectionMode) {
      setPickedIds([]);
      setPickedMap({});
    }
  }, [selectionMode]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchText.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchText]);

  useEffect(() => {
    let active = true;
    api.listLibraries().then((result) => {
      if (!active) return;
      cache.reconcile(result.libraries);
      setLibraries(result.libraries);
      const target = result.libraries.find((item) => item.id === (selected?.id ?? cache.selectedId)) ?? result.libraries[0] ?? null;
      setLoading(Boolean(target && !cache.get(target.id)));
      setSelected((current) => {
        const next = result.libraries.find((item) => item.id === (current?.id ?? cache.selectedId)) ?? result.libraries[0] ?? null;
        return current?.id === next?.id ? current : next;
      });
      setError("");
    }).catch((cause) => {
      if (active) {
        setLoading(false);
        if (!onAuthFailure(cause)) setError(errorText(cause));
      }
    });
    return () => { active = false; };
  }, [api, cache, retry, onAuthFailure]);

  useEffect(() => {
    let active = true;
    const currentRequest = ++requestId.current;
    if (!selected) {
      setImages([]);
      setHasMore(false);
      setRefreshing(false);
      return () => { active = false; };
    }
    cache.selectedId = selected.id;
    const forceRefresh = skipCacheOnceRef.current;
    skipCacheOnceRef.current = false;
    const useCache = !debouncedSearch && !forceRefresh;
    const stored = useCache ? cache.get(selected.id) : undefined;
    if (stored) {
      setImages(stored.images);
      setHasMore(stored.hasMore);
      setLoading(false);
    } else {
      if (!useCache) setImages([]);
      setLoading(true);
    }
    setRefreshing(true);
    setError("");
    api.listLibraryImages(selected.id, 0, 50, {
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      ...(forceRefresh ? { refresh: true } : {}),
    }).then((result) => {
      if (!active || requestId.current !== currentRequest) return;
      const more = result.images.length === 50;
      if (!debouncedSearch) cache.set(selected.id, result.images, more);
      setImages(result.images);
      setHasMore(more);
      setError("");
    }).catch((cause) => {
      if (active && requestId.current === currentRequest && !onAuthFailure(cause)) {
        setError(errorText(cause));
      }
    }).finally(() => {
      if (active && requestId.current === currentRequest) {
        setLoading(false);
        setRefreshing(false);
      }
    });
    return () => { active = false; requestId.current++; };
  }, [api, cache, selected?.id, debouncedSearch, retry, forceRefreshToken, onAuthFailure]);

  async function loadMore() {
    if (!selected || loadingMore || refreshing || !hasMore) return;
    const currentRequest = requestId.current;
    setLoadingMore(true);
    try {
      const result = await api.listLibraryImages(selected.id, images.length, 50, debouncedSearch ? { search: debouncedSearch } : undefined);
      if (requestId.current !== currentRequest) return;
      setImages((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...result.images.filter((item) => !seen.has(item.id))];
      });
      setHasMore(result.images.length === 50);
    } catch (cause) {
      if (requestId.current === currentRequest && !onAuthFailure(cause)) setError(errorText(cause));
    } finally {
      if (requestId.current === currentRequest) setLoadingMore(false);
    }
  }

  async function saveImage(image: LibraryImage) {
    setSaving(true);
    try {
      const outcome = await downloadAndSaveOrShare({
        api,
        url: image.content_url,
        filenameBase: `library-${image.id}`,
        mimeType: image.mime_type,
        share: false,
      });
      if (outcome === "saved") onToast("success", "图片已保存到手机相册");
    } catch (cause) {
      if (!onAuthFailure(cause)) Alert.alert("保存失败", errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  function togglePick(image: LibraryImage) {
    if (pickedIds.includes(image.id)) {
      setPickedIds((prev) => prev.filter((id) => id !== image.id));
      return;
    }
    if (pickedIds.length >= remainingSlots) {
      onToast("info", `当前工作流最多还可添加 ${remainingSlots} 张参考图`);
      return;
    }
    setPickedMap((prev) => ({ ...prev, [image.id]: image }));
    setPickedIds((prev) => [...prev, image.id]);
  }

  const authHeaders = api.token ? { Authorization: `Bearer ${api.token}` } : undefined;

  return (
    <View style={styles.tabPane}>
      <FlatList
        data={images}
        numColumns={3}
        keyExtractor={(item) => item.id}
        columnWrapperStyle={styles.gridRow}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing && !loading}
            onRefresh={() => { skipCacheOnceRef.current = true; setForceRefreshToken((v) => v + 1); }}
          />
        }
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={
          <View style={{ gap: 8, marginBottom: 8 }}>
            <View style={styles.rowBetween}>
              <Text style={styles.pageTitle}>{selectionMode ? "选择电脑参考图" : "电脑图库"}</Text>
              <Pressable onPress={() => { skipCacheOnceRef.current = true; setForceRefreshToken((v) => v + 1); }} style={styles.textButton}>
                <Text style={styles.textButtonText}>刷新</Text>
              </Pressable>
            </View>
            {selectionMode && (
              <Text style={styles.rowSub}>
                {importing ? "正在加入参考图..." : `点击图片多选（还可添加 ${remainingSlots} 张），点右下角“放大”可先预览原图`}
              </Text>
            )}
            <View style={styles.searchRow}>
              <TextInput
                value={searchText}
                onChangeText={setSearchText}
                placeholder="按文件名或子目录关键词搜索..."
                style={styles.searchInput}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {searchText.length > 0 && (
                <Pressable onPress={() => setSearchText("")} style={styles.secondaryButton}>
                  <Text style={styles.secondaryButtonText}>清除</Text>
                </Pressable>
              )}
            </View>
            {error ? (
              <View>
                <Text style={styles.error}>{error}</Text>
                <Pressable onPress={() => setRetry((value) => value + 1)}><Text style={styles.textButtonText}>重试</Text></Pressable>
              </View>
            ) : null}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.libraryTabs}>
              {libraries.map((library) => (
                <Pressable
                  key={library.id}
                  onPress={() => setSelected(library)}
                  style={[styles.libraryTab, selected?.id === library.id && styles.libraryTabActive]}
                >
                  <Text style={[styles.libraryTabText, selected?.id === library.id && styles.libraryTabTextActive]}>{library.name}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <Text style={styles.emptyPage}>正在加载图片...</Text>
          ) : !selected && !error ? (
            <Text style={styles.emptyPage}>尚未配置图库目录，请在电脑管理页添加</Text>
          ) : selected && !error ? (
            <Text style={styles.emptyPage}>{debouncedSearch ? "没有匹配该关键词的图片" : "该目录暂时没有图片"}</Text>
          ) : null
        }
        ListFooterComponent={
          hasMore ? (
            <Pressable disabled={loadingMore || refreshing} onPress={() => void loadMore()} style={styles.secondaryWideButton}>
              <Text style={styles.secondaryWideText}>{loadingMore ? "加载中..." : "加载更多图片"}</Text>
            </Pressable>
          ) : null
        }
        renderItem={({ item: image }) => {
          const pickedIndex = pickedIds.indexOf(image.id);
          const isPicked = pickedIndex >= 0;
          return (
            <View style={[styles.libraryImage, selectionMode && importing && styles.disabled]}>
              <Pressable
                disabled={selectionMode && importing}
                accessibilityLabel={selectionMode ? `选择参考图 ${image.name}` : `预览图片 ${image.name}`}
                onPress={() => (selectionMode ? togglePick(image) : setPreview(image))}
                style={styles.libraryThumbWrap}
              >
                <Image
                  source={{ uri: api.mediaUrl(`${image.thumbnail_url}?v=${image.mtime}-${image.size}`), headers: authHeaders }}
                  style={[styles.libraryThumb, isPicked && styles.libraryThumbSelected]}
                />
                {selectionMode && (
                  <>
                    <View style={[styles.selectBadge, isPicked && styles.selectBadgeActive]}>
                      <Text style={styles.selectBadgeText}>{isPicked ? String(pickedIndex + 1) : ""}</Text>
                    </View>
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation();
                        setPreview(image);
                      }}
                      style={styles.zoomMiniBtn}
                    >
                      <Text style={styles.zoomMiniText}>放大</Text>
                    </Pressable>
                  </>
                )}
              </Pressable>
              <Text numberOfLines={1} style={styles.imageName}>{image.name}</Text>
            </View>
          );
        }}
      />

      {selectionMode && (
        <View style={styles.selectionBar}>
          <Pressable disabled={importing} onPress={onCancelSelection} style={styles.secondaryButton}>
            <Text style={styles.secondaryButtonText}>取消</Text>
          </Pressable>
          <Text style={styles.selectionSummary}>已选 {pickedIds.length} / {remainingSlots} 张</Text>
          <Pressable
            disabled={importing || pickedIds.length === 0}
            onPress={() => void onConfirmSelection(pickedIds.map((id) => pickedMap[id]).filter(Boolean))}
            style={[styles.selectionConfirmBtn, (importing || pickedIds.length === 0) && styles.disabled]}
          >
            <Text style={styles.primaryText}>{importing ? "导入中..." : `确认添加 (${pickedIds.length})`}</Text>
          </Pressable>
        </View>
      )}

      <Modal visible={preview !== null} animationType="slide" statusBarTranslucent onRequestClose={() => setPreview(null)}>
        <View style={[styles.viewer, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <View style={styles.viewerHeader}>
            <Pressable onPress={() => setPreview(null)}><Text style={styles.viewerControl}>关闭</Text></Pressable>
            <Text numberOfLines={1} style={styles.viewerTitle}>{preview?.name}</Text>
            {selectionMode && preview ? (
              <Pressable onPress={() => { togglePick(preview); setPreview(null); }}>
                <Text style={styles.viewerControl}>{pickedIds.includes(preview.id) ? "取消勾选" : "勾选此图"}</Text>
              </Pressable>
            ) : (
              <Pressable disabled={saving} onPress={() => preview && void saveImage(preview)}>
                <Text style={styles.viewerControl}>{saving ? "保存中..." : "保存到手机"}</Text>
              </Pressable>
            )}
          </View>
          {preview && (
            <ZoomableImage
              key={preview.id}
              thumbnailSource={{ uri: api.mediaUrl(`${preview.thumbnail_url}?v=${preview.mtime}-${preview.size}`), headers: authHeaders }}
              source={{ uri: api.mediaUrl(preview.content_url), headers: authHeaders }}
            />
          )}
        </View>
      </Modal>
    </View>
  );
}

function SettingsPage({
  pairing,
  healthState,
  comfyVersion,
  onRefreshHealth,
  onReplacePairing,
  onToast,
  onUnpair,
}: {
  pairing: PairingDetails;
  healthState: HealthState;
  comfyVersion: string | null;
  onRefreshHealth: () => Promise<void>;
  onReplacePairing: (details: PairingDetails) => Promise<void>;
  onToast: (kind: Toast["kind"], text: string) => void;
  onUnpair: () => Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [repairBusy, setRepairBusy] = useState(false);
  const recheck = async () => {
    setChecking(true);
    try { await onRefreshHealth(); } finally { setChecking(false); }
  };

  return (
    <View style={styles.page}>
      <Text style={styles.pageTitle}>设置</Text>
      <View style={styles.infoCard}>
        <Text style={styles.fieldLabel}>连接地址</Text>
        <Text style={styles.mono}>{pairing.baseUrl}</Text>
        <Text style={styles.fieldLabel}>当前设备名称</Text>
        <Text style={styles.mono}>{pairing.deviceName}</Text>
        <Text style={styles.fieldLabel}>服务状态</Text>
        <Text style={healthState === "online" ? styles.success : styles.error}>
          {healthState === "online"
            ? `Gateway 在线 · ComfyUI 在线${comfyVersion ? `（v${comfyVersion}）` : ""}`
            : healthState === "comfy_offline"
              ? "Gateway 在线 · ComfyUI 未启动或不可达"
              : healthState === "gateway_offline"
                ? "无法连接到电脑 Gateway"
                : "检查中..."}
        </Text>
        <Pressable disabled={checking || repairBusy} onPress={() => void recheck()} style={[styles.secondaryWideButton, (checking || repairBusy) && styles.disabled]}>
          <Text style={styles.secondaryWideText}>{checking ? "正在检查..." : "重新检测连接"}</Text>
        </Pressable>
        <Pressable disabled={repairBusy} onPress={() => setScannerOpen(true)} style={[styles.secondaryWideButton, repairBusy && styles.disabled]}>
          <Text style={styles.secondaryWideText}>{repairBusy ? "正在重新绑定..." : "扫码切换 / 重新绑定"}</Text>
        </Pressable>
      </View>
      <Pressable
        onPress={() => Alert.alert("解除配对", "解除后需要重新输入配对码，且本地未提交的草稿将被清空。", [{ text: "取消" }, { text: "解除", style: "destructive", onPress: () => { void onUnpair().catch(() => undefined); } }])}
        style={styles.dangerButton}
      >
        <Text style={styles.dangerText}>解除配对</Text>
      </Pressable>
      <QrScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanned={async (rawData) => {
          const parsed = parsePairingDeepLink(rawData);
          if (!parsed?.code) {
            return { ok: false, message: "未识别的配对二维码，请重新扫描电脑管理页二维码" };
          }
          const targetUrl = parsed.baseUrl || pairing.baseUrl;
          const targetName = resolvePairingDeviceName([parsed.deviceName, pairing.deviceName], defaultDeviceName(Platform));
          setRepairBusy(true);
          try {
            const res = await new RemoteApi(targetUrl).pair(parsed.code, targetName);
            await onReplacePairing({ baseUrl: targetUrl, token: res.token, deviceName: targetName });
            setScannerOpen(false);
            onToast("success", `已自动绑定 ${targetUrl}`);
            return { ok: true };
          } catch (cause) {
            return { ok: false, message: errorText(cause) };
          } finally {
            setRepairBusy(false);
          }
        }}
      />
    </View>
  );
}

function PrimaryButton({ title, onPress, disabled }: { title: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable disabled={disabled} onPress={onPress} style={[styles.primaryButton, disabled && styles.disabled]}>
      <Text style={styles.primaryText}>{title}</Text>
    </Pressable>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  return <View style={[styles.safe, { paddingTop: insets.top, paddingBottom: insets.bottom }]}><View style={styles.centerContent}>{children}</View></View>;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "请求失败，请检查 Gateway 状态";
}
