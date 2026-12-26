import {GalleryReferenceButton} from "../components/GalleryReferenceButton";
import {GalleryWorkspaceButton} from "../components/GalleryWorkspaceButton";
import {GalleryCompare} from "../components/GalleryCompare";
import {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from "react";
import {ArrowClockwise, ArrowsOutSimple, CaretLeft, CaretRight, Check, ClockCounterClockwise, Copy, DotsThree, FolderOpen, Funnel, Heart, Images, ListChecks, MagicWand, Question, SelectionAll, SlidersHorizontal, SortAscending, SquaresFour, Trash, X} from "@phosphor-icons/react";
import PhotoAlbum from "react-photo-album";
import "react-photo-album/rows.css";
import {createPortal} from "react-dom";
import {ImagePreview} from "../components/ImagePreview";
import type {PreviewImage} from "../components/ImagePreview";
import {useGallerySelection} from "../lib/useGallerySelection";
import {useBodyScrollLock} from "../lib/useBodyScrollLock";
import type {MouseEvent} from "react";
import {apiRequest, ApiClientError} from "../lib/api";
import "../components/loraLibrary.css";
import {
  createLoraPresetFromGallery,
  getLorasFromGalleryAsset,
  libraryPath,
  loraCategories,
  loraSearchText,
  normalizeLoraCategory,
  updateLibraryLora,
  type LibraryListing,
  type LibraryLora,
} from "../lib/loraLibrary";
import {getGallerySnapshot, loadGallery, patchGallerySnapshot, subscribeGallery} from "../lib/galleryStore";
import type {GalleryAsset, GalleryProcessJob, GalleryResponse, GalleryTrashAsset, GalleryTrashResponse} from "../lib/types";
import {EmptyState, ErrorState, LoadingState} from "../components/States";

type View = "all" | "recent" | "kept" | "external" | "trash";
type Sort = "newest" | "oldest" | "name";
type AlbumPhoto = GalleryAsset & {src: string; alt: string};
const RowsAlbum = PhotoAlbum as unknown as React.ComponentType<Record<string, unknown>>;
const views: Array<{id: View; label: string}> = [{id: "all", label: "图片"}, {id: "recent", label: "最近生成"}, {id: "kept", label: "保留"}, {id: "external", label: "外部图片"}, {id: "trash", label: "画廊回收站"}];

function bytes(value: number) { return !value ? "大小未知" : value < 1048576 ? `${Math.max(1, Math.round(value / 1024))} KB` : `${(value / 1048576).toFixed(1)} MB`; }
function dateKey(value: string) { const d = new Date(value); return Number.isNaN(d.valueOf()) ? "unknown" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function dateLabel(value: string) { const d = new Date(value); return Number.isNaN(d.valueOf()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {year: "numeric", month: "long", day: "numeric", weekday: "short"}).format(d); }
function dateTime(value: string) { const d = new Date(value); return Number.isNaN(d.valueOf()) ? "时间未知" : d.toLocaleString("zh-CN", {hour12: false}); }

type ProcessFailure = {path: string; error: string};
function processFailureMessage(failed: ProcessFailure[]) {
  return failed.map(item => item.path ? `${item.path}（${item.error}）` : item.error).join("；");
}

export function GalleryPage({enabled = false}: {enabled?: boolean}) {
  const [data, setData] = useState<GalleryResponse | null>(() => getGallerySnapshot());
  const [trash, setTrash] = useState<GalleryTrashResponse | null>(null);
  const [view, setView] = useState<View>("all");
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [model, setModel] = useState("");
  const [batch, setBatch] = useState("");
  const [sort, setSort] = useState<Sort>("newest");
  const [filterOpen, setFilterOpen] = useState(false);
  const [thumbSize, setThumbSize] = useState(() => Number(localStorage.getItem("anima-v3-gallery-thumb-size")) || 205);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [active, setActive] = useState<GalleryAsset | null>(null);
  const [activeTrash, setActiveTrash] = useState<GalleryTrashAsset | null>(null);
  const [coverTargetAsset, setCoverTargetAsset] = useState<GalleryAsset | null>(null);
  const [preview, setPreview] = useState<{images: PreviewImage[]; index: number} | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [jobs, setJobs] = useState<GalleryProcessJob[]>([]);
  const [processSelection, setProcessSelection] = useState<{items: GalleryAsset[]; operation: "regenerate" | "upscale"} | null>(null);
  const [regenCount, setRegenCount] = useState(1);
  const [upscaleMode, setUpscaleMode] = useState<"upscale" | "upscale_refine">("upscale");
  const [refineDenoise, setRefineDenoise] = useState(0.35);
  const processRequest = useRef<{body: string; key: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [activity, setActivity] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<ApiClientError | null>(null);
  const [renderLimit, setRenderLimit] = useState(80);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const dockedDetail = useMediaQuery("(min-width: 1180px)");
  const hasPendingJobs = jobs.some(job => !["completed", "failed", "canceled"].includes(job.state));

  const load = useCallback(async (refresh = false) => {
    if (!enabled) return;
    setError(null);
    try { setData(await loadGallery({refresh, reason: refresh ? "manual" : "initial"})); }
    catch (caught) { setError(caught as ApiClientError); }
  }, [enabled]);
  const loadTrash = async () => {
    try { setTrash(await apiRequest<GalleryTrashResponse>("/api/v3/gallery/trash?limit=1000")); }
    catch (caught) { setError(caught as ApiClientError); }
  };
  const loadJobs = async (open = true) => {
    try { const result = await apiRequest<{jobs: GalleryProcessJob[]}>("/api/v3/gallery/process"); setJobs(result.jobs); if (open) setJobsOpen(true); }
    catch (caught) { setError(caught as ApiClientError); }
  };
  useEffect(() => {
    if (!enabled || (!jobsOpen && !hasPendingJobs)) return;
    let canceled = false;
    let timer = 0;
    const completed = new Set<string>();
    const poll = async () => {
      let active = false;
      try {
        const result = await apiRequest<{jobs: GalleryProcessJob[]}>("/api/v3/gallery/process");
        if (canceled) return;
        setJobs(result.jobs);
        active = result.jobs.some((job) => !["completed", "failed", "canceled"].includes(job.state));
        const finished = result.jobs.filter((job) => job.state === "completed");
        if (finished.some((job) => !completed.has(job.id))) {
          await loadGallery({refresh: true, reason: "generation"});
          finished.forEach((job) => completed.add(job.id));
        }
      } catch {
        // A failed status read never resubmits a generation request.
      }
      if (!canceled) timer = window.setTimeout(() => void poll(), active ? 2500 : 10000);
    };
    timer = window.setTimeout(() => void poll(), 1500);
    return () => { canceled = true; window.clearTimeout(timer); };
  }, [enabled, jobsOpen, hasPendingJobs]);
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeGallery((update) => {
      setData(update.data);
      if (update.reason === "generation" && update.added > 0) {
        setNotice(`已自动加入 ${update.added} 张新生成图片。`);
      }
    });
    const cached = getGallerySnapshot();
    if (cached) setData(cached);
    else void load();
    return unsubscribe;
  }, [enabled, load]);
  useEffect(() => { localStorage.setItem("anima-v3-gallery-thumb-size", String(thumbSize)); }, [thumbSize]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const batches = useMemo(() => [...new Map((data?.items || []).map((item) => [item.batch_id, {id: item.batch_id, title: item.batch_title}])).values()].sort((a, b) => a.title.localeCompare(b.title, "zh-CN")), [data]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const list = (data?.items || []).filter((asset) => {
      if (view === "recent" && asset.source !== "generated") return false;
      if (view === "kept" && asset.state !== "kept") return false;
      if (view === "external" && asset.source !== "external") return false;
      if (project && asset.project !== project) return false;
      if (model && asset.model_profile !== model) return false;
      if (batch && asset.batch_id !== batch) return false;
      return !needle || [asset.name, asset.path, asset.project, asset.model_profile, asset.positive_prompt, asset.batch_title].filter(Boolean).join(" ").toLocaleLowerCase().includes(needle);
    });
    return list.sort((a, b) => sort === "name" ? a.name.localeCompare(b.name, "zh-CN") : (sort === "oldest" ? 1 : -1) * (new Date(a.created_at).valueOf() - new Date(b.created_at).valueOf())).slice(0, view === "recent" ? 300 : 1000);
  }, [batch, data, model, project, query, sort, view]);
  const visible = useMemo(() => filtered.slice(0, renderLimit), [filtered, renderLimit]);
  const groups = useMemo(() => {
    if (sort === "name") return visible.length ? [{key: "name", label: "按文件名排序", items: visible}] : [];
    const map = new Map<string, GalleryAsset[]>();
    visible.forEach((asset) => { const key = dateKey(asset.created_at); map.set(key, [...(map.get(key) || []), asset]); });
    return [...map.entries()].map(([key, items]) => ({key, items, label: dateLabel(items[0].created_at)}));
  }, [visible, sort]);
  const visibleTrash = useMemo(() => (trash?.items || []).filter((asset) => !query.trim() || `${asset.name} ${asset.original_path}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())), [query, trash]);
  const visibleTrashPage = useMemo(() => visibleTrash.slice(0, renderLimit), [visibleTrash, renderLimit]);
  const selectedAssets = useMemo(() => filtered.filter((asset) => selected.has(asset.path)), [filtered, selected]);
  const selectedTrash = useMemo(() => visibleTrash.filter((asset) => selected.has(asset.path)), [selected, visibleTrash]);

  const selection = useGallerySelection((view === "trash" ? visibleTrash : filtered).map(item => item.path),
    JSON.stringify([view, query, project, model, batch, sort]), selected, setSelected, busy);
  const selectImage = (asset: GalleryAsset, event: MouseEvent) => {
    if (selection.isSelectionClick(event)) selection.toggle(asset.path, event);
    else { detailTrigger.current = event.currentTarget as HTMLElement; setActive(asset); }
  };
  const activeIndex = active ? filtered.findIndex(item => item.path === active.path) : -1;
  const openPreview = (asset: GalleryAsset) => {
    const index = filtered.findIndex(item => item.path === asset.path);
    if (index < 0) return;
    // An open viewer keeps its own sequence when new results or notices arrive.
    setPreview({index, images: filtered.map(item => ({src: item.content_url, alt: item.name,
      width: item.width || undefined, height: item.height || undefined,
      positive: item.positive_prompt, negative: item.negative_prompt,
      parameters: {model: item.model_profile, ...item.generation_params}}))});
  };
  const filterCount = [project, model, batch].filter(Boolean).length;
  useEffect(() => {
    if (!filterOpen && !jobsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!controlsRef.current?.contains(event.target as Node)) {setFilterOpen(false); setJobsOpen(false);}
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {setFilterOpen(false); setJobsOpen(false);}
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape);};
  }, [filterOpen, jobsOpen]);
  function preserveFailures(requested: string[], succeeded: string[]) {
    const success = new Set(succeeded);
    setSelected(current => new Set([...current, ...requested].filter(path => !success.has(path))));
  }
  useEffect(() => { setRenderLimit(80); }, [batch, model, project, query, sort, view]);
  useEffect(() => {
    const target = loadMoreRef.current;
    const totalCount = view === "trash" ? visibleTrash.length : filtered.length;
    const shownCount = view === "trash" ? visibleTrashPage.length : visible.length;
    if (!target || active || activeTrash || compareOpen || preview || shownCount >= totalCount || !("IntersectionObserver" in window)) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setRenderLimit((value) => Math.min(value + 80, totalCount));
    }, {rootMargin: "500px"});
    observer.observe(target);
    return () => observer.disconnect();
  }, [view, filtered.length, visible.length, visibleTrash.length, visibleTrashPage.length, active, activeTrash, compareOpen, preview]);

  function toggle(path: string, event: MouseEvent) { selection.toggle(path, event); }
  function selectGroup(items: Array<{path: string}>) { if (busy) return; selection.setSelecting(true); setSelected((current) => new Set([...current, ...items.map((item) => item.path)])); }
  function updateData(update: (current: GalleryResponse) => GalleryResponse) {
    const current = getGallerySnapshot() || data;
    if (!current) return;
    const next = update(current);
    if (getGallerySnapshot()) patchGallerySnapshot(() => next);
    else setData(next);
  }
  async function openView(next: View) {
    setView(next); setSelected(new Set()); setActive(null); setActiveTrash(null);
    if (next === "trash") { setActivity("正在读取回收站…"); await loadTrash(); setActivity(""); }
  }
  async function refreshNow() {
    if (refreshing) return;
    setRefreshing(true); setActivity(view === "trash" ? "正在刷新回收站…" : "正在同步画廊索引…"); setError(null);
    try {
      if (view === "trash") {
        await loadTrash();
        setNotice("回收站已刷新。");
      } else {
        const beforePaths = new Set(data?.items.map((item) => item.path) || []);
        const next = await loadGallery({refresh: true, reason: "manual"});
        setData(next);
        const added = next.items.filter((item) => !beforePaths.has(item.path)).length;
        setNotice(added ? `已发现 ${added} 张新图片。` : "画廊已是最新。");
      }
    } catch (caught) { setError(caught as ApiClientError); }
    finally { setRefreshing(false); setActivity(""); }
  }
  async function copy(text: string, label: string) { try { if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text); setNotice(`${label}已复制`); } catch { setError(new ApiClientError("无法写入系统剪贴板", "clipboard_failed")); } }
  async function changeState(items: GalleryAsset[], state: "" | "kept" | "rejected") {
    if (!items.length) return; setBusy(true); setActivity(state === "kept" ? "正在保留图片…" : state === "rejected" ? "正在标记淘汰…" : "正在清除状态…");
    try {
      const paths = items.map((item) => item.path);
      await apiRequest("/api/v3/gallery/assets/state", {method: "POST", body: JSON.stringify({paths, state})});
      updateData((current) => ({...current, items: current.items.map((item) => paths.includes(item.path) ? {...item, state} : item)}));
      setActive((current) => current && paths.includes(current.path) ? {...current, state} : current);
      setNotice(state === "kept" ? `已保留 ${paths.length} 张图片` : state === "rejected" ? `已标记淘汰 ${paths.length} 张图片` : "已清除状态");
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  async function move(items: GalleryAsset[]) {
    if (!items.length || !window.confirm(`确定将选中的 ${items.length} 张图片移入画廊回收站吗？之后仍可恢复。`)) return; setBusy(true); setActivity("正在移入画廊回收站…");
    setError(null);
    try {
      const paths = items.map((item) => item.path);
      const result = await apiRequest<{moved: string[]; failed: Array<{error: string}>}>("/api/v3/gallery/assets/trash", {method: "POST", body: JSON.stringify({paths})});
      if (!result.moved.length) throw new ApiClientError(result.failed[0]?.error || "图片未能移入回收站", "gallery_trash_failed");
      updateData((current) => ({...current, items: current.items.filter((item) => !result.moved.includes(item.path)), trash_count: current.trash_count + result.moved.length}));
      preserveFailures(paths, result.moved); setActive(current => current && result.moved.includes(current.path) ? null : current);
      setNotice(result.moved.length === paths.length ? "图片已移入画廊回收站，可随时恢复。" : `已移入回收站 ${result.moved.length} 张，${paths.length - result.moved.length} 张未完成，已保留选择。`);
      if (result.failed.length) setError(new ApiClientError(result.failed.map(item => item.error).join("；"), "gallery_trash_partial"));
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  async function restore(items: GalleryTrashAsset[]) {
    if (!items.length) return; setBusy(true); setActivity("正在恢复图片…");
    setError(null);
    try {
      const paths = items.map((item) => item.path);
      const result = await apiRequest<{restored: string[]; restored_trash_paths?: string[]}>("/api/v3/gallery/trash/restore", {method: "POST", body: JSON.stringify({paths})});
      // Restore receipts contain destination paths; trash paths have a separate batch prefix.
      const succeeded = result.restored_trash_paths ?? items.filter(item => result.restored.includes(item.original_path)).map(item => item.path);
      if (!succeeded.length) throw new ApiClientError("图片未能恢复，请刷新回收站后重试。", "gallery_restore_failed");
      setTrash(current => current ? {...current, items: current.items.filter(item => !succeeded.includes(item.path)), trash_count: Math.max(0, current.trash_count - succeeded.length)} : current);
      preserveFailures(paths, succeeded); setActiveTrash(current => current && succeeded.includes(current.path) ? null : current);
      setNotice(succeeded.length === paths.length ? "图片已恢复到原画廊目录。" : `已恢复 ${succeeded.length} 张，${paths.length - succeeded.length} 张未完成，已保留选择。`); await load(true);
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  async function deleteForever(items: GalleryTrashAsset[]) {
    if (!items.length || !window.confirm(`永久删除选中的 ${items.length} 张图片？此操作无法恢复。`)) return; setBusy(true); setActivity("正在永久删除图片…");
    setError(null);
    try {
      const paths = items.map((item) => item.path);
      const result = await apiRequest<{deleted: string[]; failed?: Array<{path: string; error: string}>}>("/api/v3/gallery/trash/delete", {method: "POST", body: JSON.stringify({paths})});
      const failed = result.failed || [];
      if (!result.deleted.length && paths.length > 0) {
        throw new ApiClientError(failed[0]?.error || "图片未能永久删除，请刷新回收站后重试。", "gallery_trash_delete_failed");
      }
      setTrash((current) => current ? {...current, items: current.items.filter((item) => !result.deleted.includes(item.path)), trash_count: Math.max(0, current.trash_count - result.deleted.length)} : current);
      updateData((current) => ({...current, trash_count: Math.max(0, current.trash_count - result.deleted.length)}));
      preserveFailures(paths, result.deleted); setActiveTrash(current => current && result.deleted.includes(current.path) ? null : current);
      setNotice(`已永久删除 ${result.deleted.length} 张图片${paths.length > result.deleted.length ? `，${paths.length - result.deleted.length} 张未完成，已保留选择。` : ""}`);
      if (failed.length) setError(new ApiClientError(failed.map(item => item.error).join("；"), "gallery_trash_delete_partial"));
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  async function emptyTrash() {
    const total = trash?.trash_count ?? visibleTrash.length;
    if (!total || !window.confirm(`确定一键清空画廊回收站吗？\n\n回收站内全部 ${total} 张图片将直接从磁盘永久删除，无法恢复。`)) return;
    setBusy(true); setActivity(`正在清空回收站（共 ${total} 张）…`); setError(null);
    try {
      const result = await apiRequest<{deleted_count: number; trash_count: number; failed?: Array<{path: string; error: string}>}>("/api/v3/gallery/trash/empty", {method: "POST", body: "{}"});
      const failed = result.failed || [];
      setSelected(new Set());
      selection.setSelecting(false);
      setActiveTrash(null);
      updateData((current) => ({...current, trash_count: result.trash_count}));
      if (result.trash_count === 0) {
        setTrash({items: [], trash_count: 0});
      } else {
        await loadTrash();
      }
      setNotice(failed.length
        ? `已清空 ${result.deleted_count} 张图片，另有 ${failed.length} 张未能删除。`
        : `已清空回收站，共永久删除 ${result.deleted_count} 张图片。`);
      if (failed.length) setError(new ApiClientError(failed.map(item => item.error).join("；"), "gallery_trash_empty_partial"));
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  async function deleteAssetsForever(items: GalleryAsset[]) {
    if (!items.length || !window.confirm(`确定彻底删除选中的 ${items.length} 张图片吗？\n\n原始图片文件和缩略图缓存将直接从磁盘删除，不会进入画廊回收站，也无法恢复。`)) return;
    setBusy(true); setActivity("正在从磁盘永久删除图片…"); setError(null);
    try {
      const paths = items.map((item) => item.path);
      const result = await apiRequest<{deleted: string[]; failed: Array<{path: string; error: string}>}>("/api/v3/gallery/assets/delete", {method: "POST", body: JSON.stringify({paths})});
      if (!result.deleted.length) throw new ApiClientError(result.failed[0]?.error || "没有图片被永久删除", "gallery_delete_failed");
      updateData((current) => ({...current, items: current.items.filter((item) => !result.deleted.includes(item.path))}));
      preserveFailures(paths, result.deleted); setActive(current => current && result.deleted.includes(current.path) ? null : current);
      setNotice(result.failed.length
        ? `已从磁盘永久删除 ${result.deleted.length} 张图片，${result.failed.length} 张删除失败，已保留选择。`
        : `已从磁盘永久删除 ${result.deleted.length} 张图片，无法恢复。`);
    } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); }
  }
  function openUpscaleDialog(items: GalleryAsset[]) {
    const canRefine = Boolean(data?.processing?.refineAvailable) && items.every(item => Boolean(item.positive_prompt && item.model_profile));
    setUpscaleMode(canRefine ? "upscale_refine" : "upscale");
    setRefineDenoise(data?.processing?.refineDefaultDenoise ?? 0.35);
    setProcessSelection({items, operation: "upscale"});
  }
  async function extractLoraPreset(item: GalleryAsset) {
    setBusy(true); setError(null); setActivity("正在从图片提取 LoRA 效果套装…");
    try {
      const created = await createLoraPresetFromGallery(item.path);
      setNotice(`已提取 LoRA 套装「${created.name}」（共 ${created.loras.length} 项 LoRA），可在 LoRA 库与工作台直接使用。`);
    } catch (caught) {
      setError(caught as ApiClientError);
    } finally {
      setBusy(false); setActivity("");
    }
  }
  async function submit(items: GalleryAsset[], operation: "regenerate" | "upscale") {
    const effectiveOp = operation === "upscale" ? upscaleMode : "regenerate";
    const usable = operation === "regenerate" ? items.filter((item) => item.positive_prompt) : items;
    if (!usable.length) return; setBusy(true); setError(null);
    setActivity(
      effectiveOp === "regenerate"
        ? "正在加入再生成队列…"
        : effectiveOp === "upscale_refine"
          ? "正在加入 1.5× 原模型精修队列…"
          : "正在加入图像放大队列…",
    );
    const payload: Record<string, unknown> = {
      paths: usable.map((item) => item.path),
      operation: effectiveOp,
      count: effectiveOp === "regenerate" ? regenCount : 1,
    };
    if (effectiveOp === "upscale_refine") payload.denoise = refineDenoise;
    const body = JSON.stringify(payload);
    if (processRequest.current?.body !== body) processRequest.current = {body, key: crypto.randomUUID()};
    try {
      const result = await apiRequest<{jobs: GalleryProcessJob[]; failed: ProcessFailure[]}>("/api/v3/gallery/process", {method: "POST", headers: {"Idempotency-Key": processRequest.current.key}, body});
      if (!result.jobs.length) throw new ApiClientError(processFailureMessage(result.failed) || "任务未能加入队列", "gallery_process_rejected");
      processRequest.current = null;
      setJobs((current) => [...result.jobs, ...current.filter((job) => !result.jobs.some((added) => added.id === job.id))]); setJobsOpen(true); setSelected(new Set(result.failed.map(item => item.path))); setActive(null);
      setNotice(
        effectiveOp === "regenerate"
          ? `已加入 ${result.jobs.length} 项再生成任务。`
          : effectiveOp === "upscale_refine"
            ? `已加入 ${result.jobs.length} 项 1.5× 原模型精修放大任务（重绘幅度 ${refineDenoise.toFixed(2)}）。`
            : `已加入 ${result.jobs.length} 项 1.5× 放大任务。`,
      );
      if (result.failed.length) setError(new ApiClientError(`${result.failed.length} 项未加入队列：${processFailureMessage(result.failed)}`, "gallery_process_partial"));
    } catch (caught) {
      const error = caught as ApiClientError;
      const failed = error.details?.failed;
      setError(error.code === "gallery_process_rejected" && Array.isArray(failed) && failed.length
        ? new ApiClientError(processFailureMessage(failed), error.code, error.requestId) : error);
    } finally { setBusy(false); setActivity(""); setProcessSelection(null); }
  }
  async function reveal(item: GalleryAsset) { setBusy(true); setActivity("正在打开文件夹…"); try { await apiRequest("/api/v3/gallery/assets/reveal", {method: "POST", body: JSON.stringify({paths: [item.path]})}); setNotice("已在文件夹中定位图片。"); } catch (caught) { setError(caught as ApiClientError); } finally { setBusy(false); setActivity(""); } }

  if (!enabled) return <section className="page gallery-page"><Header count="—" /><EmptyState title="画廊尚未连接" detail="使用 V2 数据库启动 V3 后，本地图片目录会显示在这里。" /></section>;
  return <section ref={pageRef} aria-busy={busy || refreshing} className={`page gallery-page gallery-page--migrated${active || activeTrash ? " has-detail" : ""}`}><Header count={data ? (view === "trash" ? visibleTrash.length : filtered.length) : "—"} />{error && !data && <ErrorState message={error.message} requestId={error.requestId} />}{!data ? <LoadingState label="正在读取画廊索引…" /> : <>
    <nav className="legacy-gallery-tabs" aria-label="画廊视图">{views.map((item) => <button key={item.id} type="button" className={view === item.id ? "is-active" : ""} onClick={() => void openView(item.id)}>{item.label}{item.id === "trash" && <span>{trash?.trash_count ?? data.trash_count}</span>}</button>)}</nav>
    <div ref={controlsRef} className="gallery-controls">
      <div className="legacy-gallery-topbar">
        <input aria-label="搜索画廊" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索项目、提示词、文件名…" />
        {view !== "trash" && <button type="button" aria-label="筛选" aria-expanded={filterOpen} aria-controls="gallery-filters" className={filterOpen || filterCount ? "is-active" : ""} onClick={() => {setFilterOpen(value => !value); setJobsOpen(false);}}><Funnel size={17} />筛选{filterCount > 0 && <span>{filterCount}</span>}</button>}
        <label><SortAscending size={16} /><select aria-label="排序" value={sort} onChange={event => setSort(event.target.value as Sort)}><option value="newest">最新优先</option><option value="oldest">最早优先</option><option value="name">文件名</option></select></label>
        <label className="gallery-size-control" title="缩略图大小"><SquaresFour size={16} /><input aria-label="缩略图大小" type="range" min="150" max="285" value={thumbSize} onChange={event => setThumbSize(Number(event.target.value))} /></label>
        <button type="button" disabled={busy} aria-pressed={selection.selecting} className={selection.selecting ? "is-active" : ""} onClick={() => {selection.setSelecting(!selection.selecting); selection.clear(); setActive(null); setActiveTrash(null);}}><SelectionAll size={17} />{selection.selecting ? "退出多选" : "多选模式"}</button>
        <button type="button" className="gallery-icon-button" aria-label={refreshing ? "正在刷新…" : "刷新画廊"} title="刷新画廊" disabled={refreshing} onClick={() => void refreshNow()}><ArrowClockwise size={18} className={refreshing ? "is-spinning" : ""} /></button>
        <button type="button" aria-label="任务" title="处理任务" aria-expanded={jobsOpen} className={`gallery-icon-button${jobsOpen ? " is-active" : ""}`} onClick={() => {setJobsOpen(!jobsOpen); setFilterOpen(false); if (!jobsOpen) void loadJobs(false);}}><ListChecks size={18} /></button>
      </div>
      {filterOpen && view !== "trash" && <section id="gallery-filters" className="legacy-gallery-filters" aria-label="画廊筛选">
        <label>项目<select aria-label="筛选项目" value={project} onChange={event => setProject(event.target.value)}><option value="">全部项目</option>{data.projects.map(item => <option key={item}>{item}</option>)}</select></label>
        <label>模型<select aria-label="筛选模型" value={model} onChange={event => setModel(event.target.value)}><option value="">全部模型</option>{data.models.map(item => <option key={item}>{item}</option>)}</select></label>
        <label>批次<select aria-label="筛选批次" value={batch} onChange={event => setBatch(event.target.value)}><option value="">全部批次</option>{batches.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
        <button type="button" onClick={() => {setProject(""); setModel(""); setBatch("");}}>清除筛选</button>
        <button type="button" onClick={() => setFilterOpen(false)}>完成</button>
      </section>}
      {jobsOpen && <section className="legacy-process-panel" aria-label="画廊处理任务"><header><strong>处理任务</strong><button type="button" onClick={() => setJobsOpen(false)} aria-label="关闭任务中心"><X size={17} /></button></header>{jobs.length ? jobs.map(job => <article key={job.id}><div><strong>{job.operation === "gallery_txt2img_more" ? "再出图" : job.operation === "gallery_upscale_refine_1_5x" ? "1.5× 原模型精修" : "1.5× 图像放大"}</strong><span>{job.sourceName}</span></div><progress max="1" value={job.progress} /><small>{job.error || job.message || job.state}</small></article>) : <p>当前没有画廊处理任务。</p>}</section>}
    </div>
    {filterCount > 0 && view !== "trash" && <div className="gallery-filter-chips" aria-label="已选筛选条件">
      {project && <button type="button" onClick={() => setProject("")} aria-label={`清除项目 ${project}`}>{project}<X size={13} /></button>}
      {model && <button type="button" onClick={() => setModel("")} aria-label={`清除模型 ${model}`}>{model}<X size={13} /></button>}
      {batch && <button type="button" onClick={() => setBatch("")} aria-label="清除批次筛选">{batches.find(item => item.id === batch)?.title || batch}<X size={13} /></button>}
    </div>}
    {(activity || notice || (error && data)) && <div className={`gallery-feedback${selected.size ? " has-selection" : ""}`}>
      {error && <div className="gallery-error-toast" role="alert"><span>{error.message}</span><button type="button" aria-label="关闭错误提示" onClick={() => setError(null)}><X size={16} /></button></div>}
      {activity && <div role="status" aria-live="polite"><ArrowClockwise size={15} className="is-spinning" />{activity}</div>}
      {notice && <div role="status" aria-live="polite"><Check size={15} />{notice}</div>}
    </div>}
    <div className="gallery-browse-status">
      <span>
        {view === "trash"
          ? `回收站已显示 ${visibleTrashPage.length} / ${visibleTrash.length} 张${trash && trash.trash_count > visibleTrash.length ? `（共 ${trash.trash_count} 张）` : ""}`
          : `已显示 ${visible.length} / ${filtered.length} 张`}
        {filtered.length >= 1000 && view !== "trash" && " · 仅显示最近 1000 张"}
      </span>
      {selection.selecting && <button type="button" disabled={busy || !(view === "trash" ? visibleTrash.length : filtered.length)} onClick={selection.all}>全选当前结果</button>}
      {view === "trash" && (trash?.trash_count ?? visibleTrash.length) > 0 && (
        <button type="button" className="is-danger" disabled={busy} onClick={() => void emptyTrash()}>
          <Trash size={15} />清空回收站
        </button>
      )}
      <details className="gallery-selection-tips"><summary><Question size={16} />操作提示</summary><p>单击查看详情，点击图片右上角放大。多选时可用 Shift 连选、Ctrl / ⌘ 追加或拖动框选；Esc 取消本次框选。全选包含当前筛选结果中尚未展示的图片。</p></details>
    </div>
    <div ref={selection.gridRef} className={`gallery-selection-surface${selection.selecting ? " is-selecting" : ""}`} aria-label="图片选择区域" tabIndex={0}
      onPointerDown={selection.pointerDown} onDragStart={event => event.preventDefault()}
      onClickCapture={event => {if (selection.suppressClick.current) {event.preventDefault(); event.stopPropagation();}}}
      onKeyDown={event => {if (event.target !== event.currentTarget || busy) return; if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {event.preventDefault(); selection.all();} if (event.key === "Escape") selection.clear();}}>
    {view === "trash" ? <>
      <TrashGrid items={visibleTrashPage} selected={selected} onOpen={(item, event) => {if (selection.isSelectionClick(event)) selection.toggle(item.path, event); else {detailTrigger.current = event.currentTarget as HTMLElement; setActiveTrash(item);}}} onToggle={toggle} />
      {visibleTrashPage.length < visibleTrash.length && <button ref={loadMoreRef} type="button" className="legacy-load-more" onClick={() => setRenderLimit((value) => Math.min(value + 80, visibleTrash.length))}>继续加载（剩余 {visibleTrash.length - visibleTrashPage.length} 张）</button>}
    </> : <div className="legacy-gallery-body">{groups.length ? groups.map((group) => <Group key={group.key} group={group} selected={selected} active={active} thumbSize={thumbSize} onOpen={selectImage} onPreview={item => !selection.selecting && openPreview(item)} onToggle={toggle} onSelectGroup={selectGroup} />) : <EmptyState title="没有匹配的图片" detail="清除搜索或筛选条件后再试一次。" />}{visible.length < filtered.length && <button ref={loadMoreRef} type="button" className="legacy-load-more" onClick={() => setRenderLimit((value) => Math.min(value + 80, filtered.length))}>继续加载（剩余 {filtered.length - visible.length} 张）</button>}{sort !== "name" && groups.length > 1 && <aside className="legacy-date-rail" aria-label="日期导航">{groups.map((group) => <a key={group.key} href={`#date-${group.key}`}>{group.key === "unknown" ? "未知" : group.key.slice(5).replace("-", "/")}</a>)}</aside>}</div>}
    </div>
    {selection.box && createPortal(<div className="gallery-selection-box" aria-hidden="true" style={selection.box} />, document.body)}
    {(view === "trash" ? selectedTrash : selectedAssets).length > 0 && <Selection selectedCount={(view === "trash" ? selectedTrash : selectedAssets).length} isTrash={view === "trash"} processing={data.processing} busy={busy} canCompare={selectedAssets.length >= 2 && selectedAssets.length <= 4} onClear={() => {selection.clear(); selection.setSelecting(false);}} onKeep={() => void changeState(selectedAssets, "kept")} onReject={() => void changeState(selectedAssets, "rejected")} onTrash={() => void move(selectedAssets)} onRestore={() => void restore(selectedTrash)} onDelete={() => void deleteForever(selectedTrash)} onDeleteDirect={() => void deleteAssetsForever(selectedAssets)} onRegen={() => { setRegenCount(1); setProcessSelection({items: selectedAssets, operation: "regenerate"}); }} onUpscale={() => openUpscaleDialog(selectedAssets)} onCompare={() => setCompareOpen(true)} />}
    {active && <div className="legacy-detail-layer"><div className="legacy-detail-backdrop" aria-hidden="true" onMouseDown={() => setActive(null)} /><Detail asset={active} busy={busy} docked={dockedDetail} returnFocus={detailTrigger} position={activeIndex} total={filtered.length} onPrevious={() => setActive(filtered[activeIndex - 1])} onNext={() => setActive(filtered[activeIndex + 1])} processing={data.processing} onClose={() => setActive(null)} onPreview={() => openPreview(active)} onCopy={copy} onReveal={reveal} onState={(state) => void changeState([active], state)} onRegen={() => { setRegenCount(1); setProcessSelection({items: [active], operation: "regenerate"}); }} onUpscale={() => openUpscaleDialog([active])} onExtractLoraPreset={() => void extractLoraPreset(active)} onSetLoraCover={() => setCoverTargetAsset(active)} onTrash={() => void move([active])} onDelete={() => void deleteAssetsForever([active])} /></div>}
    {activeTrash && <div className="legacy-detail-layer"><div className="legacy-detail-backdrop" aria-hidden="true" onMouseDown={() => setActiveTrash(null)} /><TrashDetail asset={activeTrash} busy={busy} docked={dockedDetail} returnFocus={detailTrigger} onClose={() => setActiveTrash(null)} onRestore={() => void restore([activeTrash])} onDelete={() => void deleteForever([activeTrash])} /></div>}
    {processSelection && <ProcessDialog selection={processSelection} count={regenCount} busy={busy} processing={data.processing} upscaleMode={upscaleMode} refineDenoise={refineDenoise} onUpscaleMode={setUpscaleMode} onRefineDenoise={setRefineDenoise} onCount={setRegenCount} onCancel={() => setProcessSelection(null)} onSubmit={() => void submit(processSelection.items, processSelection.operation)} />}
    {coverTargetAsset && <LoraCoverBindDialog asset={coverTargetAsset} onClose={() => setCoverTargetAsset(null)} onBound={(loraName) => { setNotice(`已将此图设为「${loraName}」的封面图。`); setCoverTargetAsset(null); }} />}
    {compareOpen && <GalleryCompare assets={selectedAssets} onClose={() => setCompareOpen(false)} />}
    {preview && <ImagePreview index={preview.index} onClose={() => setPreview(null)} images={preview.images} />}
  </>}</section>;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window.matchMedia === "function" && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function useDetailFocus(onClose: () => void, docked: boolean, returnFocus?: {current: HTMLElement | null}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const closeHandler = useRef(onClose);
  closeHandler.current = onClose;
  useBodyScrollLock(!docked);
  useLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = closeRef.current?.closest("aside");
    const layer = panel?.closest(".legacy-detail-layer");
    const page = layer?.parentElement;
    const background = new Map<HTMLElement, boolean>();
    if (!docked && page) {
      const shell = page.closest(".app-shell");
      const elements = [...page.children, ...(shell ? [...shell.children] : [])];
      elements.forEach(child => {
        if (child instanceof HTMLElement && !child.contains(panel || null)) {background.set(child, child.inert); child.inert = true;}
      });
    }
    closeRef.current?.focus({preventScroll: true});
    const handleKey = (event: KeyboardEvent) => {
      if (document.querySelector(".yarl__root, .legacy-process-dialog, .gallery-compare-dialog, .lora-cover-bind-modal")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        const more = panel?.querySelector<HTMLDetailsElement>(".gallery-detail-more[open]");
        if (more) {more.open = false; more.querySelector("summary")?.focus({preventScroll: true});}
        else closeHandler.current();
        return;
      }
      if (docked || event.key !== "Tab") return;
      const focusable = [...(panel?.querySelectorAll<HTMLElement>("button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex='-1'])") || [])]
        .filter(element => !element.closest("details:not([open])") || element.tagName === "SUMMARY");
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {event.preventDefault(); last.focus({preventScroll: true});}
      else if (!event.shiftKey && document.activeElement === last) {event.preventDefault(); first.focus({preventScroll: true});}
    };
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("keydown", handleKey);
      background.forEach((inert, element) => {element.inert = inert;});
      const target = returnFocus?.current || previous;
      if (target?.isConnected) target.focus({preventScroll: true});
    };
  }, [docked, returnFocus]);
  return closeRef;
}

function Header({count}: {count: string | number}) {
  return <header className="page-header gallery-header"><div><h1>生成画廊 <span className="gallery-total">{count} 张</span></h1><p>浏览、挑选，或沿用喜欢的图片继续创作。</p></div></header>;
}

function Group({group, selected, active, thumbSize, onOpen, onPreview, onToggle, onSelectGroup}: {group: {key: string; label: string; items: GalleryAsset[]}; selected: Set<string>; active: GalleryAsset | null; thumbSize: number; onOpen: (item: GalleryAsset, event: MouseEvent) => void; onPreview: (item: GalleryAsset) => void; onToggle: (path: string, event: MouseEvent) => void; onSelectGroup: (items: GalleryAsset[]) => void}) {
  const photos = useMemo(() => group.items.map(item => ({...item, key: item.path, src: item.thumbnail_url, alt: `${item.project} · ${item.name}`})), [group.items]);
  return <section id={`date-${group.key}`} className="legacy-date-group"><header><div><h2>{group.label}</h2><span>{group.items.length} 张图片</span></div><div><span>{new Set(group.items.map((item) => item.batch_id)).size} 个批次</span><button type="button" onClick={() => onSelectGroup(group.items)}><SelectionAll size={16} />选择本组</button></div></header><RowsAlbum layout="rows" photos={photos} defaultContainerWidth={1440} targetRowHeight={thumbSize} spacing={8} rowConstraints={(width: number) => ({maxPhotos: Math.min(12, Math.max(5, Math.round(width / thumbSize))), singleRowMaxHeight: Math.round(thumbSize * 1.25)})} render={{photo: (_props: unknown, context: {photo: AlbumPhoto; width: number; height: number}) => <Photo asset={context.photo} width={context.width} height={context.height} selected={selected.has(context.photo.path)} active={active?.path === context.photo.path} onOpen={onOpen} onPreview={onPreview} onToggle={onToggle} />}} /></section>;
}
function Photo({asset, width, height, selected, active, onOpen, onPreview, onToggle}: {asset: AlbumPhoto; width: number; height: number; selected: boolean; active: boolean; onOpen: (item: GalleryAsset, event: MouseEvent) => void; onPreview: (item: GalleryAsset) => void; onToggle: (path: string, event: MouseEvent) => void}) {
  const comparisonPosition = artistComparisonPosition(asset);
  return <article data-selection-path={asset.path} className={`legacy-photo-card${selected ? " is-selected" : ""}${active ? " is-active" : ""}`} style={{width, height}}>
    <button type="button" className="legacy-photo-open" onClick={event => onOpen(asset, event)} aria-label={`查看 ${asset.name}`}><img src={asset.thumbnail_url} alt={asset.name} loading="lazy" decoding="async" /></button>
    <button type="button" className="legacy-selection-toggle" onClick={event => onToggle(asset.path, event)} aria-pressed={selected} aria-label={`${selected ? "取消选择" : "选择"} ${asset.name}`}>{selected && <Check size={16} weight="bold" />}</button>
    <button type="button" className="gallery-photo-preview" onClick={() => onPreview(asset)} aria-label={`放大 ${asset.name}`} title="查看原图"><ArrowsOutSimple size={18} /></button>
    <div className="gallery-photo-badges">
      {asset.state === "kept" && <span className="legacy-state-badge kept"><Heart size={12} weight="fill" />保留</span>}
      {asset.state === "rejected" && <span className="legacy-state-badge rejected"><X size={12} />淘汰</span>}
      {asset.source === "external" && <span className="legacy-source-badge"><FolderOpen size={12} />外部</span>}
      {asset.artist_comparison && <span className="legacy-artist-badge">{asset.artist_comparison.rendered_artist}{comparisonPosition ? ` · ${comparisonPosition}` : ""}</span>}
    </div>
    <span className="legacy-photo-name" title={asset.name}>{asset.name}</span>
  </article>;
}

function TrashGrid({items, selected, onOpen, onToggle}: {items: GalleryTrashAsset[]; selected: Set<string>; onOpen: (item: GalleryTrashAsset, event: MouseEvent) => void; onToggle: (path: string, event: MouseEvent) => void}) { return !items.length ? <EmptyState title="画廊回收站是空的" detail="移入回收站的图片会出现在这里。" /> : <div className="legacy-trash-grid">{items.map((item) => <article key={item.path} data-selection-path={item.path} className={`legacy-photo-card${selected.has(item.path) ? " is-selected" : ""}`}><button type="button" className="legacy-photo-open" onClick={event => onOpen(item, event)} aria-label={`查看 ${item.name}`}><img src={item.thumbnail_url} alt={item.name} loading="lazy" decoding="async" /></button><button type="button" className="legacy-selection-toggle" onClick={event => onToggle(item.path, event)} aria-pressed={selected.has(item.path)} aria-label={`${selected.has(item.path) ? "取消选择" : "选择"} ${item.name}`}>{selected.has(item.path) && <Check size={16} />}</button><span className="legacy-photo-name">{item.name}</span></article>)}</div>; }
function Detail({asset, busy, docked, returnFocus, position, total, onPrevious, onNext, processing, onClose, onPreview, onCopy, onReveal, onState, onRegen, onUpscale, onExtractLoraPreset, onSetLoraCover, onTrash, onDelete}: {
  asset: GalleryAsset; busy: boolean; docked: boolean; returnFocus: {current: HTMLElement | null}; position: number; total: number; onPrevious: () => void; onNext: () => void;
  processing?: GalleryResponse["processing"]; onClose: () => void; onPreview: () => void; onCopy: (text: string, label: string) => Promise<void>; onReveal: (item: GalleryAsset) => Promise<void>; onState: (state: "" | "kept" | "rejected") => void; onRegen: () => void; onUpscale: () => void; onExtractLoraPreset: () => void; onSetLoraCover: () => void; onTrash: () => void; onDelete: () => void;
}) {
  const params = Object.entries(asset.generation_params || {}).filter(([key]) => !["width", "height"].includes(key));
  const comparisonPosition = artistComparisonPosition(asset);
  const closeRef = useDetailFocus(onClose, docked, returnFocus);
  const bodyRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {if (bodyRef.current) bodyRef.current.scrollTop = 0; if (moreRef.current) moreRef.current.open = false;}, [asset.path]);
  return <aside className="legacy-detail-drawer" role={docked ? "region" : "dialog"} aria-modal={docked ? undefined : "true"} aria-label="图片详情">
    <header><strong>图片详情</strong><nav className="gallery-detail-nav" aria-label="详情图片切换"><button type="button" onClick={onPrevious} disabled={busy || position <= 0} aria-label="上一张详情"><CaretLeft size={18} /></button><span>{position + 1} / {total}</span><button type="button" onClick={onNext} disabled={busy || position < 0 || position >= total - 1} aria-label="下一张详情"><CaretRight size={18} /></button></nav><button ref={closeRef} type="button" onClick={onClose} aria-label="关闭图片详情"><X size={20} /></button></header>
    <div ref={bodyRef} className="legacy-detail-body">
      <button type="button" className="legacy-detail-preview" onClick={onPreview} aria-label="查看原图"><img key={asset.path} src={asset.thumbnail_url} alt={asset.name} /><span><ArrowsOutSimple size={16} />查看原图</span></button>
      <h2 title={asset.name}>{asset.name}</h2>
      <dl className="gallery-detail-summary"><div><dt>模型</dt><dd>{asset.model_profile || "未知"}</dd></div><div><dt>尺寸</dt><dd>{asset.width && asset.height ? `${asset.width} × ${asset.height}` : "未记录"}</dd></div>{params.map(([key, value]) => <div key={key}><dt>{({steps: "步数", cfg: "CFG", seed: "Seed", sampler: "采样器", scheduler: "调度器", batch_size: "数量"} as Record<string, string>)[key] || key}</dt><dd>{String(value)}</dd></div>)}</dl>
      <Prompt title="正向提示词" value={asset.positive_prompt} onCopy={() => void onCopy(asset.positive_prompt, "正向提示词")} />
      {asset.negative_prompt && <Prompt title="反向提示词" value={asset.negative_prompt} onCopy={() => void onCopy(asset.negative_prompt, "反向提示词")} negative />}
      <details className="gallery-file-details"><summary>文件与来源</summary><dl><div><dt>项目</dt><dd>{asset.project}</dd></div><div><dt>来源</dt><dd>{asset.source === "external" ? "外部图片" : "ANIMA 生成"}</dd></div><div><dt>批次</dt><dd>{asset.batch_title}</dd></div><div><dt>时间</dt><dd>{dateTime(asset.created_at)}</dd></div><div><dt>文件大小</dt><dd>{bytes(asset.byte_size)}</dd></div>{asset.artist_comparison && <><div><dt>{asset.artist_comparison.derived_from === "gallery_regenerate" ? "画师 Tag" : "画师对照"}</dt><dd>{asset.artist_comparison.rendered_artist}{comparisonPosition ? `（${comparisonPosition}）` : ""}</dd></div>{(typeof asset.artist_comparison.seed === "number" || typeof asset.artist_comparison.seed === "string") && <div><dt>固定 Seed</dt><dd>{asset.artist_comparison.seed}</dd></div>}</>}{asset.candidate.versions.data_pack && <div><dt>数据包</dt><dd>{asset.candidate.versions.data_pack}</dd></div>}</dl></details>
    </div>
    <footer className="legacy-detail-actions gallery-detail-actions">
      <GalleryWorkspaceButton key={asset.path} path={asset.path} hasPrompt={Boolean(asset.positive_prompt?.trim())} disabled={busy} />
      <button type="button" className="is-primary" aria-label="再生成" disabled={busy || !processing?.regenAvailable || !asset.positive_prompt} onClick={onRegen}><Images size={16} />沿用条件再出图</button>
      <button type="button" disabled={busy} aria-pressed={asset.state === "kept"} onClick={() => onState(asset.state === "kept" ? "" : "kept")}><Heart size={16} weight={asset.state === "kept" ? "fill" : "regular"} />{asset.state === "kept" ? "已保留" : "保留"}</button>
      <details ref={moreRef} className="gallery-detail-more"><summary aria-label="更多图片操作"><DotsThree size={22} /></summary><div className="gallery-detail-menu">
        <GalleryReferenceButton key={asset.path} path={asset.path} disabled={busy} />
        <UpscaleButton busy={busy} processing={processing} onClick={onUpscale} />
        {asset.source !== "external" && <button type="button" disabled={busy} onClick={onExtractLoraPreset}><SlidersHorizontal size={15} />提取为 LoRA 套装</button>}
        <button type="button" disabled={busy} onClick={onSetLoraCover}><Images size={15} />设为 LoRA 封面图</button>
        <button type="button" disabled={busy} aria-pressed={asset.state === "rejected"} onClick={() => onState(asset.state === "rejected" ? "" : "rejected")}><X size={15} />{asset.state === "rejected" ? "取消淘汰" : "淘汰"}</button>
        <button type="button" disabled={busy} onClick={() => void onReveal(asset)}><FolderOpen size={16} />在文件夹中显示</button>
        <button type="button" disabled={busy} className="is-danger" aria-label="移入回收站" onClick={onTrash}><Trash size={16} />移入画廊回收站</button>
        <button type="button" disabled={busy} className="is-danger" aria-label="永久删除原图" onClick={onDelete}><Trash size={16} />永久删除原图</button>
      </div></details>
    </footer>
  </aside>;
}

function artistComparisonPosition(asset: GalleryAsset): string {
  const comparison = asset.artist_comparison;
  return comparison && typeof comparison.position === "number" && typeof comparison.total === "number"
    ? `${comparison.position}/${comparison.total}`
    : "";
}
function Prompt({title, value, negative = false, onCopy}: {title: string; value: string; negative?: boolean; onCopy: () => void}) { return <section className={`legacy-prompt${negative ? " is-negative" : ""}`}><header><h3>{title}</h3><button type="button" onClick={onCopy}><Copy size={14} />复制</button></header><p>{value || "此图片没有保存提示词。"}</p></section>; }
function TrashDetail({asset, busy, docked, returnFocus, onClose, onRestore, onDelete}: {asset: GalleryTrashAsset; busy: boolean; docked: boolean; returnFocus: {current: HTMLElement | null}; onClose: () => void; onRestore: () => void; onDelete: () => void}) { const closeRef = useDetailFocus(onClose, docked, returnFocus); return <aside className="legacy-detail-drawer" role={docked ? "region" : "dialog"} aria-modal={docked ? undefined : "true"} aria-label="回收站图片详情"><header><strong>回收站图片详情</strong><button ref={closeRef} type="button" onClick={onClose} aria-label="关闭图片详情"><X size={20} /></button></header><div className="legacy-detail-body"><img className="legacy-trash-image" src={asset.content_url} alt={asset.name} /><h2>{asset.name}</h2><dl><div><dt>原位置</dt><dd>{asset.original_path}</dd></div><div><dt>文件大小</dt><dd>{bytes(asset.byte_size)}</dd></div></dl></div><footer className="legacy-detail-actions"><button type="button" disabled={busy} onClick={onRestore}><ClockCounterClockwise size={16} />恢复到画廊</button><button type="button" disabled={busy} className="is-danger" onClick={onDelete}><Trash size={16} />永久删除</button></footer></aside>; }
function Selection({selectedCount, isTrash, busy, processing, canCompare, onClear, onKeep, onReject, onTrash, onRestore, onDelete, onDeleteDirect, onRegen, onUpscale, onCompare}: {selectedCount: number; isTrash: boolean; busy: boolean; processing?: GalleryResponse["processing"]; canCompare: boolean; onClear: () => void; onKeep: () => void; onReject: () => void; onTrash: () => void; onRestore: () => void; onDelete: () => void; onDeleteDirect: () => void; onRegen: () => void; onUpscale: () => void; onCompare: () => void}) { return <section className="legacy-selection-bar" aria-label="批量操作"><div><strong>已选择 {selectedCount} 项</strong><button type="button" disabled={busy} onClick={onClear}>清除</button></div>{isTrash ? <div><button type="button" disabled={busy} onClick={onRestore}><ClockCounterClockwise size={16} />恢复</button><button type="button" disabled={busy} className="is-danger" onClick={onDelete}><Trash size={16} />永久删除</button></div> : <div><button type="button" disabled={busy} onClick={onRegen}><Images size={16} />再出图</button><UpscaleButton busy={busy} processing={processing} onClick={onUpscale} /><button type="button" disabled={busy || !canCompare} onClick={onCompare}><SlidersHorizontal size={16} />比较</button><button type="button" disabled={busy} onClick={onKeep}><Heart size={16} />保留</button><button type="button" disabled={busy} onClick={onReject}><X size={16} />淘汰</button><button type="button" disabled={busy} onClick={onTrash}><Trash size={16} />移入回收站</button><button type="button" disabled={busy} className="is-danger" onClick={onDeleteDirect}><Trash size={16} />彻底删除</button></div>}</section>; }
function UpscaleButton({processing, busy, onClick}: {processing?: GalleryResponse["processing"]; busy: boolean; onClick: () => void}) {
  const descriptionId = useId();
  const reason = !processing ? "尚未获取放大配置，请刷新画廊。"
    : !processing.available ? processing.reason || "放大暂不可用，请检查出图环境后刷新画廊。" : "";
  return <><button type="button" disabled={busy || Boolean(reason)} aria-describedby={reason ? descriptionId : undefined} onClick={onClick}>
    <MagicWand size={16} />1.5× 图像放大
  </button>{reason && <small id={descriptionId} className="gallery-upscale-reason">{reason}</small>}</>;
}
function ProcessDialog({selection, count, busy, processing, upscaleMode, refineDenoise, onUpscaleMode, onRefineDenoise, onCount, onCancel, onSubmit}: {selection: {items: GalleryAsset[]; operation: "regenerate" | "upscale"}; count: number; busy: boolean; processing?: GalleryResponse["processing"]; upscaleMode: "upscale" | "upscale_refine"; refineDenoise: number; onUpscaleMode: (mode: "upscale" | "upscale_refine") => void; onRefineDenoise: (value: number) => void; onCount: (value: number) => void; onCancel: () => void; onSubmit: () => void}) {
  const regen = selection.operation === "regenerate";
  const canRefine = Boolean(processing?.refineAvailable) && selection.items.every(item => Boolean(item.positive_prompt && item.model_profile));
  const layerRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cancelHandler = useRef(onCancel);
  cancelHandler.current = onCancel;
  useBodyScrollLock();
  useLayoutEffect(() => {
    const layer = layerRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const background = [...document.body.children].filter((element): element is HTMLElement => element instanceof HTMLElement && element !== layer).map(element => ({element, inert: element.inert}));
    background.forEach(({element}) => {element.inert = true;});
    cancelRef.current?.focus({preventScroll: true});
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {event.preventDefault(); event.stopPropagation(); cancelHandler.current();}
      if (event.key !== "Tab") return;
      const focusable = [...(layer?.querySelectorAll<HTMLElement>("button:not(:disabled), select:not(:disabled), input:not(:disabled)") || [])];
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {event.preventDefault(); last?.focus({preventScroll: true});}
      else if (!event.shiftKey && document.activeElement === last) {event.preventDefault(); first?.focus({preventScroll: true});}
    };
    document.addEventListener("keydown", handleKey, true);
    return () => {
      document.removeEventListener("keydown", handleKey, true);
      background.forEach(({element, inert}) => {element.inert = inert;});
      if (previous?.isConnected) previous.focus({preventScroll: true});
    };
  }, []);
  return createPortal(<div ref={layerRef} className="legacy-dialog-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onCancel()}><section className="legacy-process-dialog" role="dialog" aria-modal="true" aria-label={regen ? "沿用原条件再出图" : "加入 1.5× 图像放大队列"}><header>{regen ? <Images size={22} /> : <MagicWand size={22} />}<div><h2>{regen ? "沿用原条件再出图" : "加入 1.5× 图像放大队列"}</h2><p>将顺序处理 {selection.items.length} 张图片，结果不会覆盖原图。</p><p>{regen ? "沿用原图模型、工作流、正负提示词和资源，使用新的随机种子。缺少完整记录的图片需到会话工作台重新选择生成条件。" : upscaleMode === "upscale_refine" ? "先放大到 1.5 倍，再使用原图底模、原提示词与原 LoRA 做低幅重绘，真正补充发丝、服饰与光影细节。" : "使用当前出图环境的超分辨率模型放大原图，按原图宽高的 1.5 倍保存新图（速度快、零变形）。"}</p></div></header><div className="legacy-process-source"><img src={selection.items[0].thumbnail_url} alt="" /><span>{selection.items[0].name}</span></div>{regen && <label>每张再出<select value={count} onChange={(event) => onCount(Number(event.target.value))}>{[1, 2, 3, 4].map((item) => <option key={item} value={item}>{item} 张</option>)}</select></label>}{!regen && processing?.refineAvailable && <div style={{display: "grid", gap: "8px", marginTop: "4px"}}>
    <label style={{display: "flex", alignItems: "center", gap: "8px", cursor: canRefine ? "pointer" : "not-allowed", opacity: canRefine ? 1 : 0.6}}>
      <input type="radio" name="gallery-upscale-mode" checked={upscaleMode === "upscale_refine"} disabled={!canRefine} onChange={() => onUpscaleMode("upscale_refine")} />
      <span><strong>原模型精修放大 1.5×</strong>（补充更多细节{!canRefine ? " · 所选含无原记录图片不可用" : ""}）</span>
    </label>
    <label style={{display: "flex", alignItems: "center", gap: "8px", cursor: "pointer"}}>
      <input type="radio" name="gallery-upscale-mode" checked={upscaleMode === "upscale"} onChange={() => onUpscaleMode("upscale")} />
      <span><strong>快速超分 1.5×</strong>（纯超分辨率模型 · 零变形）</span>
    </label>
    {upscaleMode === "upscale_refine" && canRefine && <div style={{display: "grid", gap: "6px", padding: "8px 10px", borderRadius: "6px", border: "1px solid var(--line)"}}>
      <div style={{display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px"}}>
        <span style={{fontSize: "12px"}}>重绘幅度（Denoise）：<strong>{refineDenoise.toFixed(2)}</strong></span>
        <div style={{display: "flex", gap: "4px"}}>
          {([[0.25, "轻度保真"], [0.35, "平衡增细"], [0.45, "深度精修"]] as const).map(([val, label]) => (
            <button key={val} type="button" style={{padding: "2px 7px", fontSize: "11px", opacity: Math.abs(refineDenoise - val) < 0.01 ? 1 : 0.72}} onClick={() => onRefineDenoise(val)}>{label}</button>
          ))}
        </div>
      </div>
      <input aria-label="重绘幅度" type="range" min="0.15" max="0.70" step="0.05" value={refineDenoise} onChange={(e) => onRefineDenoise(Number(e.target.value))} />
    </div>}
  </div>}<footer><button ref={cancelRef} type="button" onClick={onCancel}>取消</button><button type="button" className="is-primary" disabled={busy} onClick={onSubmit}>{busy ? "正在加入…" : "加入队列"}</button></footer></section></div>, document.body); }

function LoraCoverBindDialog({asset, onClose, onBound}: {asset: GalleryAsset; onClose: () => void; onBound: (loraName: string) => void}) {
  const [library, setLibrary] = useState<LibraryLora[]>([]);
  const [usedLoras, setUsedLoras] = useState<LibraryLora[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [savingSha, setSavingSha] = useState("");
  const [dialogError, setDialogError] = useState("");
  useBodyScrollLock();

  useEffect(() => {
    let canceled = false;
    setLoading(true);
    setDialogError("");
    Promise.all([
      apiRequest<LibraryListing>(libraryPath),
      getLorasFromGalleryAsset(asset.path).catch(() => ({sha256s: [] as string[], items: [] as LibraryLora[]})),
    ])
      .then(([listing, fromGallery]) => {
        if (canceled) return;
        setLibrary(listing.items || []);
        setUsedLoras(fromGallery.items || []);
      })
      .catch((caught) => {
        if (!canceled) setDialogError(caught instanceof Error ? caught.message : "读取 LoRA 库失败");
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });
    return () => { canceled = true; };
  }, [asset.path]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const coverRef = `gallery:${asset.path}`;
  const usedShas = useMemo(() => new Set(usedLoras.map((item) => item.sha256)), [usedLoras]);
  const filteredLibrary = useMemo(() => {
    const q = query.trim().toLowerCase();
    return library.filter((item) => !usedShas.has(item.sha256) && (!q || loraSearchText(item).includes(q)));
  }, [library, usedShas, query]);

  async function bindCover(lora: LibraryLora) {
    setSavingSha(lora.sha256);
    setDialogError("");
    try {
      await updateLibraryLora(lora.sha256, {cover_image: coverRef});
      onBound(lora.name);
    } catch (caught) {
      setDialogError(caught instanceof Error ? caught.message : "设置封面图失败");
      setSavingSha("");
    }
  }

  return createPortal(
    <div className="lora-picker-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="lora-cover-bind-modal" role="dialog" aria-modal="true" aria-label="设为 LoRA 封面图">
        <header className="lora-picker-modal__header">
          <div>
            <h3>设为 LoRA 封面图</h3>
            <small>{asset.name}</small>
          </div>
          <button type="button" onClick={onClose}>关闭</button>
        </header>
        <div className="lora-cover-bind-modal__body">
          <div style={{display: "flex", gap: "12px", alignItems: "center"}}>
            <img src={asset.thumbnail_url} alt={asset.name} style={{width: 68, height: 68, objectFit: "cover", borderRadius: 8, border: "1px solid var(--line)", flexShrink: 0}} />
            <input
              type="search"
              aria-label="搜索目标 LoRA"
              placeholder="搜索 LoRA 名称、子分组、用途说明或触发词…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              style={{flex: 1, minHeight: 36, padding: "6px 10px", border: "1px solid var(--line-bright)", borderRadius: 6, background: "var(--input-bg)", color: "var(--text)"}}
            />
          </div>
          {dialogError && <p role="alert" style={{margin: 0, color: "var(--danger)", fontSize: 13}}>{dialogError}</p>}
          {loading ? (
            <p className="lora-picker-empty">正在读取 LoRA 库…</p>
          ) : (
            <>
              {usedLoras.length > 0 && (
                <section style={{display: "grid", gap: 6}}>
                  <strong style={{fontSize: 12.5, color: "var(--accent)"}}>本图用到的 LoRA（{usedLoras.length}）</strong>
                  <div className="lora-cover-bind-list">
                    {usedLoras.map((lora) => {
                      const already = lora.cover_image === coverRef;
                      return (
                        <div key={lora.sha256} className="lora-cover-bind-row">
                          <div style={{minWidth: 0}}>
                            <strong>{lora.name}</strong>{" "}
                            <span className="lora-cat-badge">{loraCategories[normalizeLoraCategory(lora.category)]}{lora.subcategory ? ` · ${lora.subcategory}` : ""}</span>
                            {lora.summary && <p style={{margin: "3px 0 0", fontSize: 12, color: "var(--muted)"}}>{lora.summary}</p>}
                          </div>
                          <button type="button" disabled={Boolean(savingSha) || already} onClick={() => void bindCover(lora)}>
                            {savingSha === lora.sha256 ? "保存中…" : already ? "当前封面" : "设为封面"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
              <section style={{display: "grid", gap: 6}}>
                <strong style={{fontSize: 12.5, color: "var(--muted)"}}>
                  {usedLoras.length > 0 ? "其他 LoRA" : "选择目标 LoRA"}（匹配 {filteredLibrary.length} 项）
                </strong>
                <div className="lora-cover-bind-list">
                  {filteredLibrary.slice(0, 80).map((lora) => {
                    const already = lora.cover_image === coverRef;
                    return (
                      <div key={lora.sha256} className="lora-cover-bind-row">
                        <div style={{minWidth: 0}}>
                          <strong>{lora.name}</strong>{" "}
                          <span className="lora-cat-badge">{loraCategories[normalizeLoraCategory(lora.category)]}{lora.subcategory ? ` · ${lora.subcategory}` : ""}</span>
                          {lora.summary && <p style={{margin: "3px 0 0", fontSize: 12, color: "var(--muted)"}}>{lora.summary}</p>}
                        </div>
                        <button type="button" disabled={Boolean(savingSha) || already} onClick={() => void bindCover(lora)}>
                          {savingSha === lora.sha256 ? "保存中…" : already ? "当前封面" : "设为封面"}
                        </button>
                      </div>
                    );
                  })}
                  {filteredLibrary.length === 0 && <p className="lora-picker-empty">没有匹配的 LoRA。</p>}
                  {filteredLibrary.length > 80 && <p className="lora-inline-hint">仅展示前 80 项，请输入关键词进一步筛选。</p>}
                </div>
              </section>
            </>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}
