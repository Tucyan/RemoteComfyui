import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, Animated, Image, type ImageSourcePropType, PanResponder, Pressable, StyleSheet, Text, View } from "react-native";
import { clampZoom, touchDistance } from "../domain/zoom";

type Props = {
  source: ImageSourcePropType;
  thumbnailSource?: ImageSourcePropType;
};

export function ZoomableImage({ source, thumbnailSource }: Props) {
  const [scaleBadge, setScaleBadge] = useState(1);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retrySeed, setRetrySeed] = useState(0);

  const scaleAnim = useRef(new Animated.Value(1)).current;
  const panXAnim = useRef(new Animated.Value(0)).current;
  const panYAnim = useRef(new Animated.Value(0)).current;

  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const sizeRef = useRef({ width: 0, height: 0 });
  const pinchRef = useRef<{ distance: number; scale: number } | null>(null);
  const dragRef = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const touchMetaRef = useRef<{ startTime: number; x: number; y: number; moved: boolean; multi: boolean } | null>(null);
  const lastTapRef = useRef<number>(0);

  const applyTransform = (nextScale: number, nextX: number, nextY: number, syncBadge = true) => {
    const limitX = sizeRef.current.width * (nextScale - 1) / 2;
    const limitY = sizeRef.current.height * (nextScale - 1) / 2;
    const clampedX = Math.max(-limitX, Math.min(limitX, nextX));
    const clampedY = Math.max(-limitY, Math.min(limitY, nextY));
    scaleRef.current = nextScale;
    offsetRef.current = { x: clampedX, y: clampedY };
    scaleAnim.setValue(nextScale);
    panXAnim.setValue(clampedX);
    panYAnim.setValue(clampedY);
    if (syncBadge) setScaleBadge(nextScale);
  };

  const resetZoom = () => applyTransform(1, 0, 0, true);

  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      const touches = event.nativeEvent.touches;
      const point = touches[0];
      touchMetaRef.current = point
        ? { startTime: Date.now(), x: point.pageX, y: point.pageY, moved: false, multi: touches.length > 1 }
        : null;
    },
    onPanResponderMove: (event) => {
      const touches = event.nativeEvent.touches;
      if (touchMetaRef.current) {
        if (touches.length > 1) touchMetaRef.current.multi = true;
        else if (touches[0]) {
          const dx = touches[0].pageX - touchMetaRef.current.x;
          const dy = touches[0].pageY - touchMetaRef.current.y;
          if (Math.hypot(dx, dy) > 10) touchMetaRef.current.moved = true;
        }
      }
      const distance = touchDistance(touches);
      if (distance !== null && distance > 0) {
        dragRef.current = null;
        if (!pinchRef.current) pinchRef.current = { distance, scale: scaleRef.current };
        const next = clampZoom(pinchRef.current.scale * distance / pinchRef.current.distance);
        applyTransform(next, offsetRef.current.x, offsetRef.current.y, false);
        return;
      }
      pinchRef.current = null;
      if (touches.length !== 1 || scaleRef.current <= 1) { dragRef.current = null; return; }
      const point = touches[0];
      if (!dragRef.current) dragRef.current = { x: point.pageX, y: point.pageY, offsetX: offsetRef.current.x, offsetY: offsetRef.current.y };
      applyTransform(
        scaleRef.current,
        dragRef.current.offsetX + point.pageX - dragRef.current.x,
        dragRef.current.offsetY + point.pageY - dragRef.current.y,
        false,
      );
    },
    onPanResponderRelease: () => {
      const meta = touchMetaRef.current;
      pinchRef.current = null;
      dragRef.current = null;
      touchMetaRef.current = null;
      if (meta && !meta.multi && !meta.moved && Date.now() - meta.startTime < 280) {
        const now = Date.now();
        if (now - lastTapRef.current < 280) {
          lastTapRef.current = 0;
          if (scaleRef.current > 1.05) applyTransform(1, 0, 0, true);
          else applyTransform(2.5, 0, 0, true);
          return;
        }
        lastTapRef.current = now;
      }
      setScaleBadge(scaleRef.current);
    },
    onPanResponderTerminate: () => {
      pinchRef.current = null;
      dragRef.current = null;
      touchMetaRef.current = null;
      setScaleBadge(scaleRef.current);
    },
    onPanResponderTerminationRequest: () => false,
  }), []);

  return <View style={styles.container} onLayout={(event) => { sizeRef.current = event.nativeEvent.layout; }} {...responder.panHandlers}>
    {thumbnailSource && loading && !failed && <Image source={thumbnailSource} resizeMode="contain" style={[styles.image, styles.placeholderThumb]} />}
    <Animated.Image
      key={retrySeed}
      source={source}
      resizeMode="contain"
      onLoadStart={() => { setLoading(true); setFailed(false); }}
      onLoad={() => { setLoading(false); setFailed(false); }}
      onError={() => { setLoading(false); setFailed(true); }}
      style={[
        styles.image,
        { transform: [{ translateX: panXAnim }, { translateY: panYAnim }, { scale: scaleAnim }] },
      ]}
    />
    {loading && !failed && (
      <View pointerEvents="none" style={styles.overlay}>
        <ActivityIndicator size="large" color="#fff" />
        <Text style={styles.overlayText}>正在加载原图...</Text>
      </View>
    )}
    {failed && (
      <View style={styles.overlay}>
        <Text style={styles.overlayText}>原图加载失败，请检查网络连接</Text>
        <Pressable onPress={() => { setFailed(false); setLoading(true); setRetrySeed((v) => v + 1); }} style={styles.retryButton}>
          <Text style={styles.retryText}>重新加载</Text>
        </Pressable>
      </View>
    )}
    <View style={styles.bottomBar}>
      <Text style={styles.hint}>双指/双击缩放 · 拖动 · {scaleBadge.toFixed(1)}×</Text>
      {scaleBadge > 1.05 && (
        <Pressable onPress={resetZoom} style={styles.resetButton}>
          <Text style={styles.resetText}>还原 1×</Text>
        </Pressable>
      )}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  container: { flex: 1, overflow: "hidden", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  placeholderThumb: { position: "absolute", inset: 0, opacity: 0.65 },
  overlay: { position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: "rgba(16, 24, 39, 0.35)" },
  overlayText: { color: "#fff", fontSize: 14 },
  retryButton: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6, backgroundColor: "#1769aa" },
  retryText: { color: "#fff", fontWeight: "700" },
  bottomBar: { position: "absolute", bottom: 12, left: 16, right: 16, flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8 },
  hint: { color: "#fff", backgroundColor: "#0009", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 5, fontSize: 12 },
  resetButton: { backgroundColor: "#1769aa", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 5 },
  resetText: { color: "#fff", fontSize: 12, fontWeight: "700" },
});
