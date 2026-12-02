import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, Linking, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createCameraPermissionController } from "./cameraPermissionController";

type ScanResult = { ok: true } | { ok: false; message: string };

type QrScannerModalProps = {
  visible: boolean;
  onClose: () => void;
  onScanned: (rawData: string) => ScanResult | Promise<ScanResult>;
};

export function QrScannerModal({ visible, onClose, onScanned }: QrScannerModalProps) {
  const [, requestPermission, getPermission] = useCameraPermissions({ get: false });
  const [permission, setPermission] = useState<Awaited<ReturnType<typeof getPermission>> | null | undefined>(undefined);
  const permissionController = useMemo(
    () => createCameraPermissionController(getPermission, requestPermission, setPermission),
    [getPermission, requestPermission],
  );
  const openingRef = useRef(0);
  const [scanMessage, setScanMessage] = useState("");
  const [processing, setProcessing] = useState(false);
  const scanLockRef = useRef(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const insets = useSafeAreaInsets();

  useLayoutEffect(() => {
    if (!visible) {
      setPermission(undefined);
      return;
    }
    setPermission(undefined);
    openingRef.current++;
    void permissionController.open();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void permissionController.refresh();
    });
    return () => {
      subscription.remove();
      openingRef.current++;
      permissionController.close();
    };
  }, [visible, permissionController]);

  useEffect(() => {
    if (!visible) {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
      scanLockRef.current = false;
      setScanMessage("");
      setProcessing(false);
      return;
    }

    scanLockRef.current = false;
    setScanMessage("");
    setProcessing(false);
  }, [visible]);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const handleBarcodeScanned = (event: BarcodeScanningResult) => {
    if (scanLockRef.current || !visible) return;
    scanLockRef.current = true;
    setProcessing(true);
    setScanMessage("");

    Promise.resolve(onScanned(event.data))
      .then((result) => {
        if (!result.ok) {
          setScanMessage(result.message);
          setProcessing(false);
          resetTimerRef.current = setTimeout(() => {
            scanLockRef.current = false;
          }, 1500);
        }
      })
      .catch(() => {
        setScanMessage("二维码处理失败，请重试");
        setProcessing(false);
        resetTimerRef.current = setTimeout(() => {
          scanLockRef.current = false;
        }, 1500);
      });
  };

  return (
    <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <View style={[localStyles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={localStyles.header}>
          <Pressable onPress={onClose} style={localStyles.closeBtn}>
            <Text style={localStyles.closeText}>关闭</Text>
          </Pressable>
          <Text style={localStyles.title}>扫码全自动绑定</Text>
          <View style={localStyles.headerSpacer} />
        </View>

        <View style={localStyles.body}>
          {!visible || permission === undefined ? (
            <View style={localStyles.centerBox}>
              <ActivityIndicator color="#fff" />
              <Text style={localStyles.hintText}>正在检查相机权限...</Text>
            </View>
          ) : permission === null ? (
            <View style={localStyles.centerBox}>
              <Text style={localStyles.permissionTitle}>无法检查相机权限</Text>
              <Pressable onPress={() => void permissionController.refresh()} style={localStyles.actionBtn}>
                <Text style={localStyles.actionText}>重试</Text>
              </Pressable>
            </View>
          ) : !permission.granted ? (
            <View style={localStyles.centerBox}>
              <Text style={localStyles.permissionTitle}>需要相机权限以扫描二维码</Text>
              <Text style={localStyles.hintText}>
                用于扫描电脑管理页的配对二维码，自动填入地址、设备名称并完成绑定。
              </Text>
              {permission.canAskAgain ? (
                <Pressable onPress={() => void permissionController.retry()} style={localStyles.actionBtn}>
                  <Text style={localStyles.actionText}>允许使用相机</Text>
                </Pressable>
              ) : (
                <Pressable onPress={() => {
                  const opening = openingRef.current;
                  void Linking.openSettings().catch(() => {
                    if (openingRef.current === opening) {
                      Alert.alert("无法打开系统设置", "请手动打开系统设置并检查相机权限。");
                    }
                  });
                }} style={localStyles.actionBtn}>
                  <Text style={localStyles.actionText}>前往系统设置开启权限</Text>
                </Pressable>
              )}
            </View>
          ) : (
            <View style={localStyles.cameraWrap}>
              <CameraView
                style={StyleSheet.absoluteFillObject}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onBarcodeScanned={handleBarcodeScanned}
              />
              <View pointerEvents="none" style={localStyles.overlay}>
                <View style={localStyles.reticle} />
                <Text style={localStyles.overlayText}>
                  对准电脑管理页的配对二维码，识别后将自动写入 IP 并完成绑定
                </Text>
                {processing && (
                  <View style={localStyles.statusPill}>
                    <ActivityIndicator color="#fff" size="small" />
                    <Text style={localStyles.statusText}>正在识别并绑定...</Text>
                  </View>
                )}
                {scanMessage ? (
                  <View style={localStyles.errorPill}>
                    <Text style={localStyles.errorText}>{scanMessage}</Text>
                  </View>
                ) : null}
              </View>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

const localStyles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0f172a" },
  header: {
    minHeight: 54,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "#0f172a",
  },
  closeBtn: { paddingHorizontal: 8, paddingVertical: 8, minWidth: 56 },
  closeText: { color: "#fff", fontSize: 15, fontWeight: "700" },
  title: { color: "#fff", fontSize: 16, fontWeight: "800" },
  headerSpacer: { minWidth: 56 },
  body: { flex: 1, justifyContent: "center" },
  centerBox: { padding: 28, alignItems: "center", gap: 12 },
  permissionTitle: { color: "#fff", fontSize: 17, fontWeight: "700", textAlign: "center" },
  hintText: { color: "#cbd5e1", fontSize: 14, lineHeight: 20, textAlign: "center" },
  actionBtn: {
    marginTop: 8,
    backgroundColor: "#1769aa",
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 8,
  },
  actionText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  cameraWrap: { flex: 1, position: "relative" },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 18,
  },
  reticle: {
    width: 232,
    height: 232,
    borderRadius: 16,
    borderWidth: 3,
    borderColor: "#38bdf8",
    backgroundColor: "rgba(15, 23, 42, 0.12)",
  },
  overlayText: {
    color: "#f8fafc",
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
    backgroundColor: "rgba(15, 23, 42, 0.72)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    overflow: "hidden",
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(23, 105, 170, 0.92)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 99,
  },
  statusText: { color: "#fff", fontSize: 13, fontWeight: "700" },
  errorPill: {
    backgroundColor: "rgba(180, 35, 24, 0.92)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  errorText: { color: "#fff", fontSize: 13, fontWeight: "600", textAlign: "center" },
});
