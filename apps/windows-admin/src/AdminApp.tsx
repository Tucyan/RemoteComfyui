import { useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, FormEvent, SetStateAction } from "react";
import { ApiError, createLibrary, createPairingSession, deleteLibrary, getSession, loadDevices, loadDirectories, loadDrives, loadHealth, loadLibraries, loadNetwork, revokeDevice, updateLibrary, validatePath } from "./api";
import type { Device, Health, Library, NetworkInfo } from "./api";
import { encodeQrMatrix } from "./qrcode";
import "./styles.css";

type DialogMode = "create" | "edit" | null;
type NavSection = "overview" | "libraries" | "pairing";
type FormState = { id?: string; name: string; path: string; recursive: boolean; enabled: boolean };
const emptyForm: FormState = { name: "", path: "", recursive: true, enabled: true };

function generatedLibraryId(name: string) {
  const base = name.toLocaleLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "library";
  return `${base}-${Math.random().toString(36).slice(2, 10)}`;
}

function readableError(prefix: string, error: unknown) {
  return `${prefix}：${error instanceof ApiError ? error.message : "发生未知错误，请稍后重试。"}`;
}

function folderLabel(path: string, root: boolean) {
  if (root) return path;
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return index >= 0 ? trimmed.slice(index + 1) || path : trimmed;
}

function formatCountdown(seconds: number) {
  const clamped = Math.max(0, Math.floor(seconds));
  const m = String(Math.floor(clamped / 60)).padStart(2, "0");
  const s = String(clamped % 60).padStart(2, "0");
  return `${m}:${s}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below when clipboard API is blocked.
  }
  try {
    const input = document.createElement("textarea");
    input.value = text;
    input.setAttribute("readonly", "");
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.appendChild(input);
    input.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(input);
    return ok;
  } catch {
    return false;
  }
}

export function AdminApp() {
  const [activeNav, setActiveNav] = useState<NavSection>("overview");
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [network, setNetwork] = useState<NetworkInfo>({ public_port: 3000, urls: [] });
  const [selectedGatewayUrl, setSelectedGatewayUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<DialogMode>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Library | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<Device | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [pairingCode, setPairingCode] = useState("");
  const [pairingDeviceName, setPairingDeviceName] = useState("");
  const [pairingExpiresAt, setPairingExpiresAt] = useState<number | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [pairingLoading, setPairingLoading] = useState(false);
  const [hideRevoked, setHideRevoked] = useState(false);
  const activeDeviceCountRef = useRef<number>(0);

  const refreshLibraries = async () => {
    try {
      setError("");
      setLibraries(await loadLibraries());
    } catch (cause) {
      setError(readableError("图片目录加载失败", cause));
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        await getSession();
        const [nextHealth, nextLibraries, nextDevices, nextNetwork] = await Promise.all([
          loadHealth(),
          loadLibraries(),
          loadDevices().catch(() => []),
          loadNetwork().catch(() => ({ public_port: 3000, urls: [] })),
        ]);
        if (active) {
          setHealth(nextHealth);
          setLibraries(nextLibraries);
          setDevices(nextDevices ?? []);
          activeDeviceCountRef.current = (nextDevices ?? []).filter((d) => !d.revoked).length;
          const urls = Array.isArray(nextNetwork?.urls) ? nextNetwork.urls : [];
          setNetwork({ public_port: nextNetwork?.public_port ?? 3000, urls });
          if (urls.length > 0) setSelectedGatewayUrl(urls[0]);
        }
      } catch (cause) {
        if (active) setError(readableError("图片目录加载失败", cause));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (loading) return;
    let active = true;
    const poll = async () => {
      try {
        const [nextHealth, nextDevices] = await Promise.all([
          loadHealth().catch(() => null),
          loadDevices().catch(() => null),
        ]);
        if (!active) return;
        if (nextHealth) setHealth(nextHealth);
        if (nextDevices) {
          setDevices(nextDevices);
          const activeCount = nextDevices.filter((item) => !item.revoked).length;
          if (pairingCode && activeCount > activeDeviceCountRef.current) {
            setPairingCode("");
            setPairingExpiresAt(null);
            setNotice("检测到新手机已完成配对");
          }
          activeDeviceCountRef.current = activeCount;
        }
      } catch {
        // Ignore background poll transient failures.
      }
    };
    const intervalMs = pairingCode ? 2000 : 8000;
    const timer = setInterval(() => void poll(), intervalMs);
    return () => { active = false; clearInterval(timer); };
  }, [loading, pairingCode]);

  useEffect(() => {
    if (!pairingExpiresAt) return;
    const timer = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, [pairingExpiresAt]);

  const remainingSeconds = pairingExpiresAt ? Math.max(0, Math.ceil(pairingExpiresAt - nowSec)) : null;
  useEffect(() => {
    if (pairingCode && remainingSeconds === 0) {
      setPairingCode("");
      setPairingExpiresAt(null);
    }
  }, [pairingCode, remainingSeconds]);

  const networkUrls = network.urls ?? [];
  const gatewayUrl = selectedGatewayUrl || networkUrls[0] || `http://电脑局域网IP:${network.public_port}`;
  const trimmedPairingName = pairingDeviceName.trim();
  const basePairingDeepLink = pairingCode
    ? `remote-comfyui://pair?${new URLSearchParams({
        ...(selectedGatewayUrl ? { url: selectedGatewayUrl } : {}),
        code: pairingCode,
      }).toString()}`
    : "";
  const pairingDeepLink = pairingCode
    ? `remote-comfyui://pair?${new URLSearchParams({
        ...(selectedGatewayUrl ? { url: selectedGatewayUrl } : {}),
        code: pairingCode,
        ...(trimmedPairingName ? { name: trimmedPairingName } : {}),
      }).toString()}`
    : "";
  const { qrData, qrNameOmitted } = useMemo(() => {
    if (!pairingDeepLink) return { qrData: null, qrNameOmitted: false };
    try {
      return { qrData: encodeQrMatrix(pairingDeepLink), qrNameOmitted: false };
    } catch {
      if (basePairingDeepLink && basePairingDeepLink !== pairingDeepLink) {
        try {
          return { qrData: encodeQrMatrix(basePairingDeepLink), qrNameOmitted: true };
        } catch {
          return { qrData: null, qrNameOmitted: false };
        }
      }
      return { qrData: null, qrNameOmitted: false };
    }
  }, [basePairingDeepLink, pairingDeepLink]);

  const comfyOnline = health?.comfyui?.status === "online";
  const openCreate = () => { setFormError(""); setForm(emptyForm); setDialog("create"); };
  const openEdit = (library: Library) => { setFormError(""); setForm(library); setDialog("edit"); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.name.trim() || !form.path.trim()) return;
    setSaving(true);
    setFormError("");
    try {
      const canonicalPath = await validatePath(form.path.trim());
      const payload = { name: form.name.trim(), path: canonicalPath, recursive: form.recursive, enabled: form.enabled };
      if (dialog === "edit" && form.id) await updateLibrary(form.id, payload);
      else await createLibrary({ ...payload, id: generatedLibraryId(payload.name) });
      setDialog(null);
      await refreshLibraries();
    } catch (cause) {
      setFormError(readableError("目录保存失败", cause));
    } finally { setSaving(false); }
  };
  const toggle = async (library: Library) => {
    try { await updateLibrary(library.id, { enabled: !library.enabled }); await refreshLibraries(); }
    catch (cause) { setError(readableError("目录状态更新失败", cause)); }
  };
  const remove = async () => {
    if (!deleteTarget) return;
    try { await deleteLibrary(deleteTarget.id); setDeleteTarget(null); await refreshLibraries(); }
    catch (cause) { setError(readableError("目录删除失败", cause)); }
  };
  const generatePairingCode = async () => {
    setPairingLoading(true);
    setNotice("");
    try {
      const result = await createPairingSession();
      const ttl = result.ttl_seconds ?? 300;
      const now = Math.floor(Date.now() / 1000);
      setNowSec(now);
      setPairingCode(result.code);
      setPairingExpiresAt(result.expires_at ?? now + ttl);
    } catch (cause) {
      setError(readableError("配对码生成失败", cause));
    } finally {
      setPairingLoading(false);
    }
  };
  const confirmRevokeDevice = async () => {
    if (!revokeTarget) return;
    try {
      await revokeDevice(revokeTarget.id);
      setRevokeTarget(null);
      const next = await loadDevices();
      setDevices(next);
      activeDeviceCountRef.current = next.filter((d) => !d.revoked).length;
    } catch (cause) {
      setError(readableError("设备撤销失败", cause));
    }
  };
  const jumpTo = (section: NavSection, elementId?: string) => {
    setActiveNav(section);
    if (elementId) document.getElementById(elementId)?.scrollIntoView({ behavior: "smooth" });
    else window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const visibleDevices = hideRevoked ? devices.filter((d) => !d.revoked) : devices;

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">R</span><div><strong>Remote ComfyUI</strong><small>本机管理</small></div></div>
      <nav aria-label="主导航">
        <button className={`nav-item ${activeNav === "overview" ? "active" : ""}`} type="button" onClick={() => jumpTo("overview")}>概览</button>
        <button className={`nav-item ${activeNav === "libraries" ? "active" : ""}`} type="button" onClick={() => jumpTo("libraries", "libraries")}>图片目录</button>
        <button className={`nav-item ${activeNav === "pairing" ? "active" : ""}`} type="button" onClick={() => jumpTo("pairing", "pairing")}>设备 / 配对</button>
      </nav>
      <div className="sidebar-footer">管理端 · 127.0.0.1:3001</div>
    </aside>
    <main className="content">
      <header className="page-header"><div><p className="eyebrow">管理控制台</p><h1>本机资源</h1><p className="subtitle">管理 ComfyUI 可使用的图片目录与连接状态。</p></div><button className="primary" type="button" onClick={openCreate}>＋ 新增目录</button></header>
      {error && <div role="alert" className="alert"><span>{error}</span><button type="button" aria-label="关闭错误" onClick={() => setError("")}>×</button></div>}
      {notice && <div className="notice"><span>{notice}</span><button type="button" aria-label="关闭提示" onClick={() => setNotice("")}>×</button></div>}
      <section aria-labelledby="overview-heading"><div className="section-heading"><h2 id="overview-heading">状态概览</h2><span className="muted">自动刷新中</span></div><div className="status-grid"><div className="status-card"><span className="status-label">Gateway</span><strong className="status-value"><i className="dot online" />运行中</strong><small>{networkUrls.length > 0 ? `局域网 ${networkUrls[0]}` : `端口 ${network.public_port}`}</small></div><div className="status-card"><span className="status-label">ComfyUI</span><strong className="status-value" role="status"><i className={`dot ${comfyOnline ? "online" : "offline"}`} />{health ? (comfyOnline ? "ComfyUI 在线" : "ComfyUI 离线") : "检查中…"}</strong><small>{health?.comfyui?.version ? `版本 ${health.comfyui.version}` : "请检查 ComfyUI 服务"}</small></div><div className="status-card"><span className="status-label">图片目录</span><strong className="status-value">{libraries.length}<small className="inline-muted"> 个配置</small></strong><small>{libraries.filter((item) => item.enabled).length} 个已启用</small></div></div></section>
      <section id="libraries" aria-labelledby="libraries-heading" className="libraries-section"><div className="section-heading"><div><h2 id="libraries-heading">图片目录</h2><p className="section-description">目录配置只保存路径，不会移动或删除原始图片。</p></div><button className="secondary" type="button" onClick={openCreate}>新增目录</button></div>{loading ? <div className="empty-state">正在加载目录…</div> : libraries.length === 0 ? <div className="empty-state"><div className="empty-icon">▧</div><strong>还没有配置图片目录</strong><p>添加一个本机文件夹，让工作流可以使用其中的图片。</p><button className="primary" type="button" onClick={openCreate}>新增第一个目录</button></div> : <div className="table-wrap"><table><thead><tr><th>名称</th><th>路径</th><th>扫描方式</th><th>状态</th><th><span className="sr-only">操作</span></th></tr></thead><tbody>{libraries.map((library) => <tr key={library.id}><td><strong>{library.name}</strong><small className="id-label">{library.id}</small></td><td className="path-cell" title={library.path}>{library.path}</td><td>{library.recursive ? "包含子目录" : "仅当前目录"}</td><td><span className={`badge ${library.enabled ? "enabled" : "disabled"}`}>{library.enabled ? "已启用" : "已停用"}</span></td><td><div className="actions"><button type="button" aria-label={`${library.enabled ? "停用" : "启用"} ${library.name}`} onClick={() => toggle(library)}>{library.enabled ? "停用" : "启用"}</button><button type="button" aria-label={`编辑 ${library.name}`} onClick={() => openEdit(library)}>编辑</button><button type="button" className="danger-link" aria-label={`删除 ${library.name}`} onClick={() => setDeleteTarget(library)}>删除</button></div></td></tr>)}</tbody></table></div>}</section>
      <section id="pairing" aria-labelledby="pairing-heading" className="libraries-section"><div className="section-heading"><div><h2 id="pairing-heading">设备 / 配对</h2><p className="section-description">生成一次性配对码，让手机接入本机 Gateway。</p></div><div className="section-actions">{devices.some((d) => d.revoked) && <label className="toggle-inline"><input type="checkbox" checked={hideRevoked} onChange={(e) => setHideRevoked(e.target.checked)} />隐藏已撤销</label>}<button className="primary" type="button" onClick={generatePairingCode} disabled={pairingLoading}>{pairingLoading ? "生成中…" : "生成配对码"}</button></div></div>
        <div className="network-bar"><span>手机端填写的 Gateway 地址：</span>{networkUrls.length > 1 ? <select aria-label="选择局域网地址" value={selectedGatewayUrl} onChange={(e) => setSelectedGatewayUrl(e.target.value)}>{networkUrls.map((url) => <option key={url} value={url}>{url}</option>)}</select> : <code>{gatewayUrl}</code>}{networkUrls.length > 0 && <button type="button" className="secondary compact-btn" onClick={() => void copyText(gatewayUrl).then((ok) => ok && setNotice("已复制 Gateway 地址"))}>复制地址</button>}<label className="pairing-name-field"><span>扫码设备名称：</span><input type="text" maxLength={32} value={pairingDeviceName} onChange={(e) => setPairingDeviceName(e.target.value)} placeholder="留空则自动用手机默认名称" aria-label="扫码设备名称" /></label></div>
        {pairingCode && <div className="pairing-card" role="status"><div className="pairing-meta"><span className="pairing-label">当前配对码（一次性有效）</span><div className="pairing-code-row"><strong>{pairingCode}</strong><button type="button" className="secondary compact-btn" onClick={() => void copyText(pairingCode).then((ok) => ok && setNotice("已复制配对码"))}>复制</button></div><small>{remainingSeconds !== null ? `剩余有效期 ${formatCountdown(remainingSeconds)}，配对完成后将自动刷新设备列表` : "短时有效且只能使用一次"}</small>{selectedGatewayUrl && <small className="muted">手机 App 点击「扫码全自动绑定」将自动写入地址{trimmedPairingName ? `、设备名「${trimmedPairingName}」` : "与默认设备名称"}并完成绑定；使用系统相机扫码会打开 App，确认目标地址后完成绑定{qrNameOmitted ? "（预设名称过长，二维码已改用手机默认名称）" : ""}</small>}</div>{qrData && <div className="qr-box" aria-label="手机扫码配对二维码"><svg viewBox={`-2 -2 ${qrData.size + 4} ${qrData.size + 4}`} width={132} height={132} shapeRendering="crispEdges"><rect x={-2} y={-2} width={qrData.size + 4} height={qrData.size + 4} fill="#ffffff" /><path d={qrData.pathData} fill="#0f172a" /></svg></div>}</div>}
        <div className="table-wrap"><table><thead><tr><th>设备</th><th>创建时间</th><th>最近使用</th><th>状态</th><th><span className="sr-only">操作</span></th></tr></thead><tbody>{visibleDevices.length === 0 ? <tr><td colSpan={5} className="muted">暂无已配对设备</td></tr> : visibleDevices.map((device) => <tr key={device.id}><td><strong>{device.name}</strong></td><td>{new Date(device.created_at * 1000).toLocaleString()}</td><td>{device.last_seen_at ? new Date(device.last_seen_at * 1000).toLocaleString() : "尚未使用"}</td><td><span className={`badge ${device.revoked ? "disabled" : "enabled"}`}>{device.revoked ? "已撤销" : "有效"}</span></td><td>{!device.revoked && <button type="button" className="danger-link" onClick={() => setRevokeTarget(device)}>撤销</button>}</td></tr>)}</tbody></table></div>
      </section>
    </main>
    {dialog && <LibraryDialog mode={dialog} form={form} setForm={setForm} saving={saving} formError={formError} onClose={() => setDialog(null)} onSubmit={submit} />}
    {deleteTarget && <div className="modal-backdrop"><section className="dialog compact" role="dialog" aria-modal="true" aria-labelledby="delete-heading"><h2 id="delete-heading">确认删除</h2><p>确定要删除“{deleteTarget.name}”吗？</p><p className="warning">仅删除目录配置，不会删除原图。</p><div className="dialog-actions"><button type="button" className="secondary" onClick={() => setDeleteTarget(null)}>取消</button><button type="button" className="danger" onClick={remove}>确认删除</button></div></section></div>}
    {revokeTarget && <div className="modal-backdrop"><section className="dialog compact" role="dialog" aria-modal="true" aria-labelledby="revoke-heading"><h2 id="revoke-heading">确认撤销设备</h2><p>确定要撤销“{revokeTarget.name}”的访问权限吗？</p><p className="warning">撤销后该手机将立即无法访问图库或提交任务，需重新配对。</p><div className="dialog-actions"><button type="button" className="secondary" onClick={() => setRevokeTarget(null)}>取消</button><button type="button" className="danger" onClick={confirmRevokeDevice}>确认撤销</button></div></section></div>}
  </div>;
}

type FolderTreeProps = {
  path: string;
  root?: boolean;
  expanded: string[];
  childrenByPath: Record<string, string[]>;
  onToggle: (path: string) => void;
  onChoose: (path: string) => void;
};

function FolderTreeNode({ path, root = false, expanded, childrenByPath, onToggle, onChoose }: FolderTreeProps) {
  const isExpanded = expanded.includes(path);
  return <div>
    <div className="tree-row">
      <button type="button" className="tree-item tree-expand" aria-label={root ? path : `展开 ${path}`} aria-expanded={isExpanded} onClick={() => onToggle(path)}>
        <span aria-hidden="true">{isExpanded ? "⌄" : "›"}</span>{root ? path : ""}
      </button>
      {!root && <button type="button" className="tree-item tree-select" title={path} aria-label={`选择 ${path}`} onClick={() => onChoose(path)}>{folderLabel(path, false)}</button>}
    </div>
    {isExpanded && <div className="tree-children">{(childrenByPath[path] ?? []).map((child) => <FolderTreeNode key={child} path={child} expanded={expanded} childrenByPath={childrenByPath} onToggle={onToggle} onChoose={onChoose} />)}</div>}
  </div>;
}

function LibraryDialog({ mode, form, setForm, saving, formError, onClose, onSubmit }: { mode: Exclude<DialogMode, null>; form: FormState; setForm: Dispatch<SetStateAction<FormState>>; saving: boolean; formError: string; onClose: () => void; onSubmit: (event: FormEvent) => void }) {
  const [drives, setDrives] = useState<string[]>([]);
  const [childrenByPath, setChildrenByPath] = useState<Record<string, string[]>>({});
  const [browseError, setBrowseError] = useState("");
  const [validatedPath, setValidatedPath] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const validationId = useRef(0);
  const toggle = async (path: string) => {
    if (expanded.includes(path)) { setExpanded((previous) => previous.filter((item) => item !== path)); return; }
    setExpanded((previous) => previous.includes(path) ? previous : [...previous, path]);
    try {
      setBrowseError("");
      const children = childrenByPath[path] ?? await loadDirectories(path);
      setChildrenByPath((previous) => ({ ...previous, [path]: children }));
    } catch (cause) {
      setExpanded((previous) => previous.filter((item) => item !== path));
      setBrowseError(readableError("目录浏览失败", cause));
    }
  };
  useEffect(() => { loadDrives().then(setDrives).catch((cause) => setBrowseError(readableError("磁盘读取失败", cause))); }, []);
  const choose = async (path: string) => {
    const requestId = ++validationId.current;
    try {
      setBrowseError("");
      const canonicalPath = await validatePath(path);
      if (requestId !== validationId.current) return;
      setForm((previous) => ({ ...previous, path: canonicalPath }));
      setValidatedPath(canonicalPath);
    } catch (cause) { if (requestId === validationId.current) setBrowseError(readableError("目录验证失败", cause)); }
  };
  return <div className="modal-backdrop"><section className="dialog" role="dialog" aria-modal="true" aria-labelledby="library-dialog-heading">
    <div className="dialog-header"><div><p className="eyebrow">图片目录</p><h2 id="library-dialog-heading">{mode === "create" ? "新增图片目录" : "编辑图片目录"}</h2></div><button type="button" className="close-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>×</button></div>
    <form onSubmit={onSubmit}>
      <label>目录名称<input aria-label="目录名称" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required autoFocus disabled={saving} /></label>
      <label>目录路径<input aria-label="目录路径" value={form.path} onChange={(event) => { validationId.current += 1; setValidatedPath(""); setBrowseError(""); setForm({ ...form, path: event.target.value }); }} placeholder="例如 C:\\Pictures" required disabled={saving} /></label>
      <div className="path-validation"><button type="button" className="secondary" disabled={saving || !form.path.trim()} onClick={() => choose(form.path.trim())}>验证路径</button>{validatedPath && validatedPath === form.path ? <span role="status">路径已验证</span> : null}</div>
      {formError && <p className="picker-error" role="alert">{formError}</p>}
      <div className="folder-picker"><div className="picker-heading"><strong>选择文件夹</strong><span>可逐层展开目录</span></div>{browseError && <p className="picker-error" role="alert">{browseError}</p>}<div className="tree">{drives.map((drive) => <FolderTreeNode key={drive} path={drive} root expanded={expanded} childrenByPath={childrenByPath} onToggle={toggle} onChoose={choose} />)}</div></div>
      <label className="check-row"><input type="checkbox" checked={form.recursive} onChange={(event) => setForm({ ...form, recursive: event.target.checked })} disabled={saving} />包含所有子目录</label>
      <label className="check-row"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} disabled={saving} />启用此目录</label>
      <div className="dialog-actions"><button type="button" className="secondary" onClick={onClose} disabled={saving}>取消</button><button className="primary" type="submit" disabled={saving || !form.name.trim() || !form.path.trim()}>{saving ? "保存中…" : "保存目录"}</button></div>
    </form>
  </section></div>;
}
