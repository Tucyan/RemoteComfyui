import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import {
  adjustVideoFrames,
  calculateVideoDimensions,
  formatVideoDuration,
  isValidVideoFrames,
  normalizeVideoDimensions,
  VIDEO_RATIOS,
} from "../domain/draft";

export type VideoDraft = { ratio: string; quality: number; custom: boolean; width: string; height: string; frames: string };
type Props = { value: VideoDraft; onChange: (next: VideoDraft) => void };

const QUICK_FRAMES = [22, 39, 124, 243, 362] as const;

export function VideoSettings({ value, onChange }: Props) {
  const [trackWidth, setTrackWidth] = useState(1);
  const calculated = calculateVideoDimensions(value.ratio, value.quality);
  const rawWidth = value.custom ? Number(value.width) : calculated.width;
  const rawHeight = value.custom ? Number(value.height) : calculated.height;
  const validCustomDims = Number.isFinite(rawWidth) && Number.isFinite(rawHeight) && rawWidth > 0 && rawHeight > 0;
  const normalized = validCustomDims ? normalizeVideoDimensions(rawWidth, rawHeight) : null;
  const framesNumber = Number(value.frames);
  const framesValid = isValidVideoFrames(framesNumber);
  const set = (patch: Partial<VideoDraft>) => onChange({ ...value, ...patch });
  const slide = (position: number) => set({ custom: false, quality: Math.round((0.2 + 1.3 * Math.min(1, Math.max(0, position / Math.max(1, trackWidth)))) * 10) / 10 });

  return <View style={styles.container}>
    <View style={styles.heading}><Text style={styles.label}>视频比例</Text>{value.custom && <Text style={styles.sub}>已启用自定义尺寸（点击比例可切换回预设）</Text>}</View>
    <View style={[styles.ratios, value.custom && styles.mutedGroup]}>{Object.entries(VIDEO_RATIOS).map(([ratio, [w, h]]) => <Pressable key={ratio} onPress={() => set({ ratio, custom: false })} style={[styles.ratioButton, !value.custom && value.ratio === ratio && styles.selected]}>
      <View style={[styles.rectangle, { width: 36 * w / Math.max(w, h), height: 36 * h / Math.max(w, h) }]} />
      <Text style={styles.ratioText}>{ratio}</Text>
    </Pressable>)}</View>
    <View style={styles.heading}><Text style={styles.label}>清晰度</Text><Text style={styles.sub}>{value.quality.toFixed(1)} MP</Text></View>
    <View style={[styles.sliderRow, value.custom && styles.mutedGroup]}><Text style={styles.sub}>0.2</Text><View style={styles.trackTouch} onLayout={(event) => setTrackWidth(Math.max(1, event.nativeEvent.layout.width))} onStartShouldSetResponder={() => true} onMoveShouldSetResponder={() => true} onResponderTerminationRequest={() => false} onResponderGrant={(event) => slide(event.nativeEvent.locationX)} onResponderMove={(event) => slide(event.nativeEvent.locationX)}>
      <View pointerEvents="none" style={styles.track}><View style={[styles.trackFill, { width: `${(value.quality - 0.2) / 1.3 * 100}%` }]} /><View style={[styles.thumb, { left: `${(value.quality - 0.2) / 1.3 * 100}%` }]} /></View>
    </View><Text style={styles.sub}>1.5</Text></View>
    <Text style={styles.sub}>预设总像素约 {(calculated.width * calculated.height / 1_000_000).toFixed(2)} MP，{calculated.width} × {calculated.height}。</Text>
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: value.custom }} onPress={() => set({ custom: !value.custom, ...(!value.custom ? { width: value.width || String(calculated.width), height: value.height || String(calculated.height) } : {}) })} style={styles.checkRow}><Text style={styles.checkbox}>{value.custom ? "☑" : "□"}</Text><Text>自定义尺寸</Text></Pressable>
    {value.custom && <View style={styles.dimensionRow}><View style={styles.dimensionField}><Text style={styles.sub}>宽度</Text><TextInput keyboardType="number-pad" value={value.width} onChangeText={(widthText) => set({ width: widthText })} style={styles.input} placeholder="宽度" /></View><View style={styles.dimensionField}><Text style={styles.sub}>高度</Text><TextInput keyboardType="number-pad" value={value.height} onChangeText={(heightText) => set({ height: heightText })} style={styles.input} placeholder="高度" /></View></View>}
    {normalized ? (
      <Text style={normalized.adjusted ? styles.warning : styles.sub}>实际生成尺寸：{normalized.width} × {normalized.height}{normalized.adjusted ? `（已从 ${rawWidth} × ${rawHeight} 自动调整为最近的 32 倍数）` : "（宽高是 32 的倍数）"}</Text>
    ) : (
      <Text style={styles.error}>请输入大于 0 的自定义整数宽高</Text>
    )}
    {normalized && (normalized.width > 1920 || normalized.height > 1088) && <Text style={styles.warning}>高分辨率不会被限制，但可能显著增加显存占用或导致生成失败。</Text>}
    <View style={styles.heading}><Text style={styles.label}>生成帧数</Text><Text style={styles.emphasis}>{framesValid ? `${formatVideoDuration(framesNumber)}（24fps）` : "帧数不合法"}</Text></View>
    <View style={styles.frameRow}><Pressable accessibilityLabel="减少帧数" onPress={() => set({ frames: String(adjustVideoFrames(Number(value.frames), -1)) })} style={styles.step}><Text style={styles.stepText}>−</Text></Pressable><TextInput accessibilityLabel="生成帧数" keyboardType="number-pad" value={value.frames} onChangeText={(frames) => set({ frames })} style={[styles.input, styles.frameInput, !framesValid && styles.inputInvalid]} /><Pressable accessibilityLabel="增加帧数" onPress={() => set({ frames: String(adjustVideoFrames(Number(value.frames), 1)) })} style={styles.step}><Text style={styles.stepText}>＋</Text></Pressable></View>
    <View style={styles.chipRow}>
      {QUICK_FRAMES.map((preset) => {
        const active = framesNumber === preset;
        return <Pressable key={preset} onPress={() => set({ frames: String(preset) })} style={[styles.chip, active && styles.selected]}>
          <Text style={[styles.chipText, active && styles.emphasis]}>{preset}帧</Text>
          <Text style={styles.chipSub}>{(preset / 24).toFixed(1)}s</Text>
        </Pressable>;
      })}
    </View>
    <Text style={framesValid ? styles.sub : styles.error}>{framesValid ? "范围 5–362，满足 17n+5（步进 17 帧）" : "帧数必须为 5～362 之间且满足 17n+5 的整数（可用两侧按钮微调或点上方快捷时长）"}</Text>
  </View>;
}

const styles = StyleSheet.create({
  container: { gap: 9, paddingTop: 8 }, label: { color: "#334155", fontWeight: "700", marginTop: 4 }, sub: { color: "#64748b", fontSize: 12 }, warning: { color: "#9a6700", fontSize: 12, lineHeight: 18 }, error: { color: "#b42318", fontSize: 12, lineHeight: 18 }, emphasis: { color: "#1769aa", fontSize: 12, fontWeight: "700" }, ratios: { flexDirection: "row", flexWrap: "wrap", gap: 6 }, ratioButton: { width: "23%", minHeight: 76, backgroundColor: "#fff", borderWidth: 1, borderColor: "#d8dde5", borderRadius: 7, alignItems: "center", justifyContent: "center", gap: 5 }, selected: { backgroundColor: "#e6f2fb", borderColor: "#1769aa" }, rectangle: { borderWidth: 2, borderColor: "#1769aa", borderRadius: 2 }, ratioText: { color: "#1e293b", fontSize: 12, fontWeight: "600" }, heading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 4 }, sliderRow: { flexDirection: "row", alignItems: "center", gap: 8 }, trackTouch: { flex: 1, height: 36, justifyContent: "center" }, track: { height: 6, backgroundColor: "#cbd5e1", borderRadius: 3 }, trackFill: { height: 6, backgroundColor: "#1769aa", borderRadius: 3 }, thumb: { position: "absolute", top: -7, width: 20, height: 20, marginLeft: -10, borderRadius: 10, backgroundColor: "#1769aa" }, mutedGroup: { opacity: 0.65 }, checkRow: { flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 5 }, checkbox: { color: "#1769aa", fontSize: 22 }, dimensionRow: { flexDirection: "row", gap: 8 }, dimensionField: { flex: 1, gap: 5 }, input: { height: 42, borderWidth: 1, borderColor: "#cbd5e1", borderRadius: 6, backgroundColor: "#fff", color: "#1e293b", paddingHorizontal: 10 }, inputInvalid: { borderColor: "#d92d20" }, frameRow: { flexDirection: "row", gap: 8 }, frameInput: { flex: 1, textAlign: "center" }, step: { width: 48, borderRadius: 6, backgroundColor: "#e6f2fb", alignItems: "center", justifyContent: "center" }, stepText: { fontSize: 22, color: "#1769aa", fontWeight: "700" }, chipRow: { flexDirection: "row", gap: 6 }, chip: { flex: 1, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: "#cbd5e1", backgroundColor: "#fff", alignItems: "center", justifyContent: "center" }, chipText: { color: "#334155", fontSize: 11, fontWeight: "700" }, chipSub: { color: "#64748b", fontSize: 10 },
});
