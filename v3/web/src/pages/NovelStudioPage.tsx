import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowSquareOut,
  BookOpenText,
  Check,
  Copy,
  ImageSquare,
  Lightning,
  Play,
  Plus,
  SidebarSimple,
  Sparkle,
  Star,
  Stop,
  Trash,
  UploadSimple,
} from "@phosphor-icons/react";
import { apiRequest } from "../lib/api";
import { subscribeColabReconnected } from "../lib/colabReconnect";
import {
  computeDraftDimensions,
  findFastPreviewCandidate,
  type ExplorationDirection,
} from "../lib/directionExploration";
import { libraryPath, type LibraryListing, type LibraryLora } from "../lib/loraLibrary";
import {
  ASPECT_LABELS,
  aspectToDimensions,
  familyLabelOf,
  modelFamilyOf,
  resolveSceneImages,
  STATUS_LABELS,
  type ArtistPresetRecord,
  type NovelCharacter,
  type NovelChunk,
  type NovelProjectDetail,
  type NovelProjectSettings,
  type NovelProjectSummary,
  type NovelScene,
  type RunArtifactPreview,
  type RunPreviewInfo,
  type SceneBible,
} from "../lib/novelTypes";
import { workbenchPathForModel, workspaceUrl } from "../lib/workbenchRoute";
import type {
  GenerationRunRecord,
  GenerationTarget,
  GenerationTargetListResponse,
  ModelProfileOption,
  WorkspaceRecord,
} from "../lib/types";
import { DirectionExplorationModal } from "../components/DirectionExplorationModal";
import { ImagePreview, type PreviewImage } from "../components/ImagePreview";
import { NovelBibleAndCharactersPanel } from "../components/NovelBibleAndCharactersPanel";
import { NovelStoryboardReader } from "../components/NovelStoryboardReader";
import "./novelStudio.css";

type StudioTab = "storyboard" | "reader" | "chapters" | "characters" | "settings";
type SceneFilter = "all" | "score4" | "prompted" | "generated" | "pinned";

const FALLBACK_MODELS: ModelProfileOption[] = [
  { id: "anima_turbo_v1_2", display_name: "ANIMA Turbo v1.2", family: "anima", variant: "turbo" },
  { id: "anima_turbo_v1_1", display_name: "ANIMA Turbo v1.1", family: "anima", variant: "turbo" },
  { id: "anima_aesthetic_v1_1", display_name: "ANIMA Aesthetic v1.1", family: "anima", variant: "aesthetic" },
  { id: "krea2_turbo_int8", display_name: "Krea 2 Turbo (INT8)", family: "krea", variant: "turbo" },
  { id: "moody_krea2_mix_v3_uncensored_fp8", display_name: "Moody Krea 2 Mix v3 Uncensored", family: "krea", variant: "turbo" },
  { id: "moss_image_sft_int8", display_name: "MOSS Image SFT (INT8)", family: "moss", variant: "base" },
];

export function NovelStudioPage({
  modelProfiles = [],
  remoteEnabled = false,
}: {
  modelProfiles?: ModelProfileOption[];
  remoteEnabled?: boolean;
}) {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<NovelProjectSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NovelProjectDetail | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<StudioTab>("storyboard");

  // Import form state (supports both 1A Short Scene Direct Storyboard & 1B Long Novel Chapter Management)
  const [importMode, setImportMode] = useState<"short" | "long">("short");
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [importDensity, setImportDensity] = useState<"storyboard" | "highlights" | "standard" | "detailed">("storyboard");
  const [importShotCount, setImportShotCount] = useState(8);
  const [importAspectMode, setImportAspectMode] = useState<"auto" | "landscape" | "portrait" | "square">("auto");
  const [importFocus, setImportFocus] = useState("");
  const [importModel, setImportModel] = useState("anima_turbo_v1_2");

  // Append chapter state (追更)
  const [appendText, setAppendText] = useState("");
  const [showAppendBox, setShowAppendBox] = useState(false);

  // UI & async state
  const [busy, setBusy] = useState("");
  const [sceneBusyId, setSceneBusyId] = useState<string | null>(null);
  const [chunkBusyId, setChunkBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Storyboard filter & batch state
  const [filter, setFilter] = useState<SceneFilter>("all");
  const [chunkFilter, setChunkFilter] = useState<string>("all");
  const [selectedSceneIds, setSelectedSceneIds] = useState<Set<string>>(new Set());
  const [fastTurbo, setFastTurbo] = useState(false);
  const [draftRes, setDraftRes] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ label: string; current: number; total: number } | null>(null);
  const batchStopRef = useRef(false);

  // Bridge shot insertion modal state
  const [bridgeTarget, setBridgeTarget] = useState<NovelScene | null>(null);
  const [bridgeHint, setBridgeHint] = useState("");

  // Per-shot Multi-Direction Exploration modal state
  const [exploreScene, setExploreScene] = useState<NovelScene | null>(null);

  // ImagePreview lightbox state
  const [lightbox, setLightbox] = useState<{ images: PreviewImage[]; index: number }>({ images: [], index: -1 });

  // External presets, targets & lazy-loaded LoRAs
  const [artistPresets, setArtistPresets] = useState<ArtistPresetRecord[]>([]);
  const [targets, setTargets] = useState<GenerationTarget[]>([]);
  const [runPreviews, setRunPreviews] = useState<Record<string, RunPreviewInfo>>({});
  const [libraryLoras, setLibraryLoras] = useState<LibraryLora[]>([]);
  const [lorasLoaded, setLorasLoaded] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const allModels = useMemo(() => {
    return modelProfiles.length > 0 ? modelProfiles : FALLBACK_MODELS;
  }, [modelProfiles]);

  const groupedModels = useMemo(() => {
    const groups: Record<"anima" | "krea" | "moss", ModelProfileOption[]> = { anima: [], krea: [], moss: [] };
    for (const m of allModels) {
      const fam = modelFamilyOf(m.id, allModels);
      groups[fam].push(m);
    }
    return groups;
  }, [allModels]);

  // Keep importModel synced with available profiles
  useEffect(() => {
    if (allModels.length > 0 && !allModels.some((m) => m.id === importModel)) {
      const preferred = allModels.find((m) => m.id === "anima_turbo_v1_2") || allModels[0];
      if (preferred) setImportModel(preferred.id);
    }
  }, [allModels, importModel]);

  const refreshTargets = useCallback(async () => {
    if (!remoteEnabled) return;
    try {
      const res = await apiRequest<GenerationTargetListResponse>("/api/v3/generation-targets");
      if (mounted.current) setTargets(res.items || []);
    } catch {
      /* Non-fatal if remote targets temporarily unavailable. */
    }
  }, [remoteEnabled]);

  const loadProjects = useCallback(async (selectFirst = false) => {
    try {
      const res = await apiRequest<{ items: NovelProjectSummary[] }>("/api/v3/novels");
      if (!mounted.current) return;
      setProjects(res.items);
      if (selectFirst && res.items.length > 0) {
        setActiveId((prev) => prev || res.items[0].id);
      } else if (selectFirst && res.items.length === 0) {
        setCreatingNew(true);
      }
    } catch (caught) {
      if (mounted.current) setError((caught as Error).message);
    }
  }, []);

  const loadDetail = useCallback(async (projectId: string) => {
    try {
      const res = await apiRequest<NovelProjectDetail>(`/api/v3/novels/${encodeURIComponent(projectId)}`);
      if (!mounted.current) return;
      setDetail(res);
      setProjects((prev) => prev.map((item) => (item.id === res.id ? { ...item, ...res } : item)));
    } catch (caught) {
      if (mounted.current) setError((caught as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadProjects(true);
    void apiRequest<{ items: ArtistPresetRecord[] }>("/api/v3/artist-presets")
      .then((res) => {
        if (mounted.current) setArtistPresets(res.items || []);
      })
      .catch(() => undefined);
    void refreshTargets();
  }, [loadProjects, refreshTargets]);

  // Auto-refresh targets whenever user reconnects Colab in the Quick Reconnect modal
  useEffect(() => {
    if (!remoteEnabled) return;
    return subscribeColabReconnected(() => {
      void refreshTargets();
    });
  }, [remoteEnabled, refreshTargets]);

  // Lazy-load LoRA library only when user visits the Settings tab
  useEffect(() => {
    if (activeTab !== "settings" || lorasLoaded) return;
    setLorasLoaded(true);
    void apiRequest<LibraryListing>(libraryPath)
      .then((res) => {
        if (mounted.current) setLibraryLoras(res.items || []);
      })
      .catch(() => undefined);
  }, [activeTab, lorasLoaded]);

  useEffect(() => {
    if (!activeId || creatingNew) return;
    setSelectedSceneIds(new Set());
    setChunkFilter("all");
    void loadDetail(activeId);
  }, [activeId, creatingNew, loadDetail]);

  // Poll extraction progress while running
  useEffect(() => {
    if (!detail || (!detail.is_running && detail.status !== "running")) return;
    const timer = window.setInterval(() => {
      void loadDetail(detail.id);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [detail?.id, detail?.status, detail?.is_running, loadDetail]);

  // Poll generation runs for scene thumbnails & reader frames
  const allRunIds = useMemo(() => {
    if (!detail) return [];
    const ids = new Set<string>();
    for (const scene of detail.scenes) {
      for (const rid of scene.run_ids || []) ids.add(rid);
    }
    return [...ids];
  }, [detail]);

  useEffect(() => {
    if (!allRunIds.length || !remoteEnabled) return;
    let canceled = false;
    const fetchRuns = async () => {
      const updates: Record<string, RunPreviewInfo> = {};
      for (const runId of allRunIds) {
        const cached = runPreviews[runId];
        if (
          cached &&
          ["completed", "failed", "canceled", "remote_missing"].includes(cached.run.state) &&
          (cached.run.state !== "completed" || cached.artifacts.length > 0)
        ) {
          continue;
        }
        try {
          const run = await apiRequest<GenerationRunRecord>(`/api/v3/generation-runs/${encodeURIComponent(runId)}`);
          let artifacts: RunArtifactPreview[] = [];
          if (run.state === "completed") {
            const arts = await apiRequest<{
              items: { id: string; removed: boolean; content_url: string | null; thumbnail_url: string | null }[];
            }>(`/api/v3/generation-runs/${encodeURIComponent(runId)}/artifacts`);
            artifacts = arts.items
              .filter((a) => !a.removed && a.content_url)
              .map((a) => ({
                id: a.id,
                content_url: a.content_url as string,
                thumbnail_url: (a.thumbnail_url || a.content_url) as string,
              }));
          }
          updates[runId] = { run, artifacts };
        } catch {
          /* Ignore missing historical runs. */
        }
      }
      if (!canceled && Object.keys(updates).length > 0) {
        setRunPreviews((prev) => ({ ...prev, ...updates }));
      }
    };
    void fetchRuns();
    const hasActive = allRunIds.some((id) => {
      const state = runPreviews[id]?.run.state;
      return !state || !["completed", "failed", "canceled", "remote_missing"].includes(state);
    });
    if (!hasActive) {
      return () => {
        canceled = true;
      };
    }
    const timer = window.setInterval(() => void fetchRuns(), 3000);
    return () => {
      canceled = true;
      window.clearInterval(timer);
    };
  }, [allRunIds, remoteEnabled, runPreviews]);

  const activeModel = detail?.settings.model_profile || "anima_turbo_v1_2";
  const activeFamily = useMemo(() => modelFamilyOf(activeModel, allModels), [activeModel, allModels]);
  const activeModelLabel = useMemo(
    () => allModels.find((m) => m.id === activeModel)?.display_name || activeModel,
    [allModels, activeModel],
  );

  const compatibleTargets = useMemo(
    () => targets.filter((t) => t.compatible_model_profiles.includes(activeModel) && t.availability !== "disabled"),
    [targets, activeModel],
  );
  const activeTarget = useMemo(() => {
    const savedRemote = detail?.settings.remote_profile_id;
    const savedWorkflow = detail?.settings.workflow_profile_id;
    return (
      compatibleTargets.find((t) => t.remote_profile_id === savedRemote && t.workflow_profile_id === savedWorkflow) ||
      compatibleTargets.find((t) => t.availability === "ready") ||
      compatibleTargets[0] ||
      null
    );
  }, [compatibleTargets, detail?.settings.remote_profile_id, detail?.settings.workflow_profile_id]);

  const fastPreviewCandidate = useMemo(
    () => findFastPreviewCandidate(activeFamily, targets, activeTarget?.remote_profile_id || null),
    [activeFamily, targets, activeTarget?.remote_profile_id],
  );

  const chunkTitleMap = useMemo(() => {
    const map = new Map<string, NovelChunk>();
    for (const c of detail?.chunks || []) map.set(c.id, c);
    return map;
  }, [detail?.chunks]);

  // Filtered scenes
  const filteredScenes = useMemo(() => {
    if (!detail) return [];
    return detail.scenes.filter((scene) => {
      if (chunkFilter !== "all" && scene.chunk_id !== chunkFilter) return false;
      if (filter === "score4") return scene.score >= 4;
      if (filter === "prompted") return Boolean(scene.positive_prompt.trim());
      if (filter === "generated") return resolveSceneImages(scene, runPreviews).primary !== null;
      if (filter === "pinned") return scene.pinned;
      return true;
    });
  }, [detail, chunkFilter, filter, runPreviews]);

  const generatedCount = useMemo(() => {
    if (!detail) return 0;
    return detail.scenes.filter((s) => resolveSceneImages(s, runPreviews).primary !== null).length;
  }, [detail, runPreviews]);

  // Helpers to update settings & scenes cleanly
  async function updateProjectSettings(patch: Partial<NovelProjectSettings>) {
    if (!detail) return;
    try {
      const nextSettings = { ...detail.settings, ...patch };
      await apiRequest(`/api/v3/novels/${encodeURIComponent(detail.id)}`, {
        method: "PUT",
        body: JSON.stringify({ settings: nextSettings }),
      });
      setDetail((prev) => (prev ? { ...prev, settings: nextSettings } : prev));
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function patchScene(sceneId: string, patch: Partial<NovelScene>) {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelScene>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(sceneId)}`,
        { method: "PUT", body: JSON.stringify(patch) },
      );
      setDetail((prev) =>
        prev
          ? { ...prev, scenes: prev.scenes.map((s) => (s.id === sceneId ? updated : s)) }
          : prev,
      );
      return updated;
    } catch (caught) {
      setError((caught as Error).message);
      return null;
    }
  }

  async function handleFileUpload(file: File | null) {
    if (!file) return;
    try {
      const content = await file.text();
      setImportText(content);
      if (!importTitle.trim()) {
        setImportTitle(file.name.replace(/\.[^.]+$/, ""));
      }
      if (content.length > 4500) {
        setImportMode("long");
      }
      setNotice(`已载入文件「${file.name}」（共 ${content.length.toLocaleString()} 字）。`);
    } catch {
      setError("读取文本文件失败，请确认文件为 UTF-8 文本格式。");
    }
  }

  async function handleCreateProject(autoExtractFirst = false) {
    if (!importText.trim() || busy) return;
    setBusy(autoExtractFirst ? "正在导入并拆出连续动作分镜…" : "正在导入并智能分章…");
    setError("");
    setNotice("");
    try {
      const chunkMode = importMode === "short" ? "beat" : "chapter";
      const created = await apiRequest<NovelProjectDetail>("/api/v3/novels", {
        method: "POST",
        body: JSON.stringify({
          title: importTitle.trim(),
          source_text: importText,
          settings: {
            density: importDensity,
            chunk_mode: chunkMode,
            shot_count: importShotCount,
            aspect_mode: importAspectMode,
            focus_hint: importFocus.trim(),
            model_profile: importModel,
          },
        }),
      });
      setProjects((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      setActiveId(created.id);
      setDetail(created);
      setCreatingNew(false);
      setImportTitle("");
      setImportText("");

      if (autoExtractFirst && created.chunks.length === 1) {
        // Direct synchronous storyboard expansion for short single-beat scenes!
        const expanded = await apiRequest<NovelProjectDetail>(
          `/api/v3/novels/${encodeURIComponent(created.id)}/chunks/${encodeURIComponent(created.chunks[0].id)}/storyboard`,
          {
            method: "POST",
            body: JSON.stringify({
              shot_count: importShotCount,
              aspect_mode: importAspectMode,
              focus_hint: importFocus.trim(),
            }),
          },
        );
        setDetail(expanded);
        setActiveTab("storyboard");
        setNotice(`已直接拆出 ${expanded.scenes.length} 格连续动作分镜，并生成本场连续性设定卡！`);
      } else if (autoExtractFirst && created.chunks.length > 1) {
        // Multi-chunk text: kick off background extraction
        const started = await apiRequest<NovelProjectDetail>(
          `/api/v3/novels/${encodeURIComponent(created.id)}/extract`,
          {
            method: "POST",
            body: JSON.stringify({
              density: importDensity,
              shot_count: importShotCount,
              aspect_mode: importAspectMode,
              focus_hint: importFocus.trim(),
            }),
          },
        );
        setDetail(started);
        setActiveTab("chapters");
        setNotice(`已导入 ${created.chunks.length} 个场次/章节，正在后台连续拆景…`);
      } else {
        setActiveTab("chapters");
        setNotice(`已导入「${created.title}」，共切分 ${created.chunks.length} 块。可任选某一章点「展开连续分镜」或批量提取。`);
      }
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleDeleteProject(projectId: string) {
    if (!window.confirm("确定要删除这个小说分镜项目及其所有分镜与角色卡吗？")) return;
    try {
      await apiRequest(`/api/v3/novels/${encodeURIComponent(projectId)}`, { method: "DELETE" });
      const remaining = projects.filter((p) => p.id !== projectId);
      setProjects(remaining);
      if (activeId === projectId) {
        if (remaining.length > 0) {
          setActiveId(remaining[0].id);
        } else {
          setActiveId(null);
          setDetail(null);
          setCreatingNew(true);
        }
      }
      setNotice("已删除项目。");
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function handleExpandSingleChunk(chunk: NovelChunk) {
    if (!detail || chunkBusyId) return;
    setChunkBusyId(chunk.id);
    setError("");
    setNotice("");
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/chunks/${encodeURIComponent(chunk.id)}/storyboard`,
        {
          method: "POST",
          body: JSON.stringify({
            shot_count: detail.settings.shot_count || 8,
            aspect_mode: detail.settings.aspect_mode || "auto",
            focus_hint: detail.settings.focus_hint || "",
          }),
        },
      );
      setDetail(updated);
      setChunkFilter(chunk.id);
      setActiveTab("storyboard");
      const count = updated.scenes.filter((s) => s.chunk_id === chunk.id).length;
      setNotice(`已为「${chunk.chapter_title}」展开 ${count} 格连续动作分镜并锁定 Scene Bible！`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setChunkBusyId(null);
    }
  }

  async function handleStartBatchExtract(opts?: { chunk_ids?: string[]; rerun_done?: boolean }) {
    if (!detail || busy) return;
    setBusy("正在启动后台分镜提取…");
    setError("");
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/extract`,
        {
          method: "POST",
          body: JSON.stringify({
            density: detail.settings.density || "storyboard",
            shot_count: detail.settings.shot_count || 8,
            aspect_mode: detail.settings.aspect_mode || "auto",
            focus_hint: detail.settings.focus_hint || "",
            ...(opts?.chunk_ids ? { chunk_ids: opts.chunk_ids } : {}),
            rerun_done: Boolean(opts?.rerun_done),
          }),
        },
      );
      setDetail(updated);
      setNotice("后台提取已启动，进度将自动刷新。");
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleCancelExtract() {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/cancel`,
        { method: "POST" },
      );
      setDetail(updated);
      setNotice("已请求停止当前提取任务。");
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function handleToggleChunkSelection(chunkId: string, nextSelected: boolean) {
    if (!detail) return;
    const nextIds = detail.chunks
      .filter((c) => (c.id === chunkId ? nextSelected : c.selected))
      .map((c) => c.id);
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/chunks/selection`,
        { method: "PUT", body: JSON.stringify({ selected_chunk_ids: nextIds }) },
      );
      setDetail(updated);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function handleAppendChapters() {
    if (!detail || !appendText.trim() || busy) return;
    setBusy("正在追加新章节…");
    setError("");
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/chunks/append`,
        { method: "POST", body: JSON.stringify({ source_text: appendText }) },
      );
      const added = updated.chunks.length - detail.chunks.length;
      setDetail(updated);
      setAppendText("");
      setShowAppendBox(false);
      setNotice(`追更成功！新增 ${Math.max(1, added)} 个场次/章节分块。`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleConvertPrompt(scene: NovelScene) {
    if (!detail) return null;
    setSceneBusyId(scene.id);
    setError("");
    try {
      const updated = await apiRequest<NovelScene>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(scene.id)}/prompt`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setDetail((prev) =>
        prev ? { ...prev, scenes: prev.scenes.map((s) => (s.id === scene.id ? updated : s)) } : prev,
      );
      return updated;
    } catch (caught) {
      setError((caught as Error).message);
      return null;
    } finally {
      setSceneBusyId(null);
    }
  }

  function buildGeneratePayload(scene: NovelScene) {
    const useTurbo = fastTurbo && Boolean(fastPreviewCandidate);
    const chosenTarget = useTurbo && fastPreviewCandidate ? fastPreviewCandidate.target : activeTarget;
    if (!chosenTarget) return null;

    const dims = aspectToDimensions(scene.aspect);
    const draft = draftRes ? computeDraftDimensions(dims.width, dims.height) : null;

    return {
      remote_profile_id: chosenTarget.remote_profile_id,
      workflow_profile_id: chosenTarget.workflow_profile_id,
      batch_size: detail?.settings.batch_size || 1,
      ...(useTurbo && fastPreviewCandidate ? { model_profile_override: fastPreviewCandidate.modelProfile } : {}),
      ...(draft ? { width_override: draft.width, height_override: draft.height } : {}),
    };
  }

  async function handleGenerateSingle(scene: NovelScene) {
    if (!detail) return false;
    const payload = buildGeneratePayload(scene);
    if (!payload) {
      setError("当前模型没有可用的云端/本地生图目标，请先在「模型与画风」或左侧「重连 Colab」检查连接。");
      return false;
    }
    setSceneBusyId(scene.id);
    setError("");
    try {
      const res = await apiRequest<{ scene_id: string; run_id: string; scene: NovelScene }>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(scene.id)}/generate`,
        { method: "POST", body: JSON.stringify(payload) },
      );
      setDetail((prev) =>
        prev ? { ...prev, scenes: prev.scenes.map((s) => (s.id === scene.id ? res.scene : s)) } : prev,
      );
      setNotice(`已提交「${scene.title}」生图任务${fastTurbo && fastPreviewCandidate ? "（Turbo 探路）" : ""}${draftRes ? "（低清草图）" : ""}。`);
      return true;
    } catch (caught) {
      setError((caught as Error).message);
      return false;
    } finally {
      setSceneBusyId(null);
    }
  }

  async function handleSequentialBatchPrompt() {
    if (!detail || batchProgress) return;
    const ids = [...selectedSceneIds].filter((id) => detail.scenes.some((s) => s.id === id));
    if (!ids.length) return;
    batchStopRef.current = false;
    setError("");
    let ok = 0;
    let fail = 0;
    for (let i = 0; i < ids.length; i += 1) {
      if (batchStopRef.current || !mounted.current) break;
      const scene = detail.scenes.find((s) => s.id === ids[i]);
      if (!scene) continue;
      setBatchProgress({ label: `批量转词：${scene.title}`, current: i + 1, total: ids.length });
      const res = await handleConvertPrompt(scene);
      if (res) ok += 1;
      else fail += 1;
    }
    setBatchProgress(null);
    setNotice(
      batchStopRef.current
        ? `已停止批量转词：已完成 ${ok} 格。`
        : `批量转词完成：成功 ${ok} 格${fail ? `，失败 ${fail} 格` : ""}。`,
    );
  }

  async function handleSequentialBatchGenerate() {
    if (!detail || batchProgress) return;
    const ids = [...selectedSceneIds].filter((id) => detail.scenes.some((s) => s.id === id));
    if (!ids.length) return;
    batchStopRef.current = false;
    setError("");
    let ok = 0;
    let fail = 0;
    for (let i = 0; i < ids.length; i += 1) {
      if (batchStopRef.current || !mounted.current) break;
      const scene = detail.scenes.find((s) => s.id === ids[i]);
      if (!scene) continue;
      setBatchProgress({ label: `批量出图提交：${scene.title}`, current: i + 1, total: ids.length });
      const submitted = await handleGenerateSingle(scene);
      if (submitted) ok += 1;
      else fail += 1;
    }
    setBatchProgress(null);
    setNotice(
      batchStopRef.current
        ? `已停止剩余提交：已入队 ${ok} 格。`
        : `批量出图已入队：成功 ${ok} 格${fail ? `，失败 ${fail} 格` : ""}，成图将自动回填到分镜卡与连环画阅读器。`,
    );
  }

  async function handleSendToWorkbench(scene: NovelScene) {
    if (!detail) return;
    setSceneBusyId(scene.id);
    setError("");
    try {
      const res = await apiRequest<{ scene: NovelScene; workspace: Partial<WorkspaceRecord> & { id: string } }>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(scene.id)}/workspace`,
        { method: "POST", body: JSON.stringify({ auto_convert: true }) },
      );
      setDetail((prev) =>
        prev ? { ...prev, scenes: prev.scenes.map((s) => (s.id === scene.id ? res.scene : s)) } : prev,
      );
      let dest = `/workbench?workspace=${encodeURIComponent(res.workspace.id)}`;
      try {
        if (res.workspace.draft?.model_profile) {
          dest = workspaceUrl(res.workspace as Pick<WorkspaceRecord, "id" | "draft">, allModels);
        } else {
          dest = `${workbenchPathForModel(activeModel, allModels)}?workspace=${encodeURIComponent(res.workspace.id)}`;
        }
      } catch {
        /* Fall back to /workbench when unknown test mock model is passed. */
      }
      navigate(dest);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSceneBusyId(null);
    }
  }

  async function handleDeleteScene(sceneId: string) {
    if (!detail) return;
    try {
      await apiRequest(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(sceneId)}`,
        { method: "DELETE" },
      );
      setDetail((prev) =>
        prev ? { ...prev, scenes: prev.scenes.filter((s) => s.id !== sceneId) } : prev,
      );
      setSelectedSceneIds((prev) => {
        const next = new Set(prev);
        next.delete(sceneId);
        return next;
      });
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function handleConfirmInsertBridge(useAi: boolean) {
    if (!detail || !bridgeTarget) return;
    setSceneBusyId(bridgeTarget.id);
    setError("");
    try {
      await apiRequest<NovelScene>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(bridgeTarget.id)}/insert-after`,
        { method: "POST", body: JSON.stringify({ user_hint: bridgeHint.trim(), use_ai: useAi }) },
      );
      await loadDetail(detail.id);
      setBridgeTarget(null);
      setBridgeHint("");
      setNotice(useAi ? "AI 已在后方插入 1 格连贯过渡分镜！" : "已插入 1 格空白过渡分镜。");
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSceneBusyId(null);
    }
  }

  function openLightboxForScene(scene: NovelScene, focusUrl?: string) {
    const { all } = resolveSceneImages(scene, runPreviews);
    if (!all.length) return;
    const images: PreviewImage[] = all.map((img, i) => ({
      src: img.contentUrl,
      alt: `${scene.title}（图 ${i + 1}）`,
      positive: scene.positive_prompt,
      negative: scene.negative_prompt,
    }));
    const idx = focusUrl ? Math.max(0, all.findIndex((img) => img.contentUrl === focusUrl)) : 0;
    setLightbox({ images, index: idx });
  }

  function openLightboxForStoryboard(scene: NovelScene) {
    const slides: PreviewImage[] = [];
    let targetIdx = 0;
    for (const s of filteredScenes) {
      const { primary } = resolveSceneImages(s, runPreviews);
      if (!primary) continue;
      if (s.id === scene.id) targetIdx = slides.length;
      slides.push({
        src: primary.contentUrl,
        alt: `${s.title}${s.caption_zh ? ` — ${s.caption_zh}` : ""}`,
        positive: s.positive_prompt,
        negative: s.negative_prompt,
      });
    }
    if (slides.length) setLightbox({ images: slides, index: targetIdx });
  }

  // Character & Scene Bible handlers
  async function handleAddCharacter(payload: { name: string; appearance: string; danbooru_tag: string }) {
    if (!detail) return;
    const created = await apiRequest<NovelCharacter>(
      `/api/v3/novels/${encodeURIComponent(detail.id)}/characters`,
      { method: "POST", body: JSON.stringify({ ...payload, aliases: [], notes: "" }) },
    );
    setDetail((prev) => (prev ? { ...prev, characters: [...prev.characters, created] } : prev));
    setNotice(`已添加角色「${created.name}」。`);
  }

  async function handleSaveCharacter(char: NovelCharacter) {
    if (!detail) return;
    const updated = await apiRequest<NovelCharacter>(
      `/api/v3/novels/${encodeURIComponent(detail.id)}/characters/${encodeURIComponent(char.id)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          name: char.name,
          aliases: char.aliases || [],
          appearance: char.appearance,
          danbooru_tag: char.danbooru_tag,
          notes: char.notes,
        }),
      },
    );
    setDetail((prev) =>
      prev ? { ...prev, characters: prev.characters.map((c) => (c.id === updated.id ? updated : c)) } : prev,
    );
    setNotice(`已保存角色「${updated.name}」。`);
  }

  async function handleDeleteCharacter(charId: string) {
    if (!detail) return;
    await apiRequest(
      `/api/v3/novels/${encodeURIComponent(detail.id)}/characters/${encodeURIComponent(charId)}`,
      { method: "DELETE" },
    );
    setDetail((prev) =>
      prev ? { ...prev, characters: prev.characters.filter((c) => c.id !== charId) } : prev,
    );
  }

  async function handleSaveChunkBible(chunkId: string, bible: SceneBible) {
    if (!detail) return;
    const updatedChunk = await apiRequest<NovelChunk>(
      `/api/v3/novels/${encodeURIComponent(detail.id)}/chunks/${encodeURIComponent(chunkId)}/bible`,
      { method: "PUT", body: JSON.stringify({ scene_bible: bible }) },
    );
    setDetail((prev) =>
      prev
        ? { ...prev, chunks: prev.chunks.map((c) => (c.id === chunkId ? updatedChunk : c)) }
        : prev,
    );
    setNotice("已保存本场连续性设定卡（Scene Bible），后续转提示词将自动注入。");
  }

  // Multi-Direction Exploration adoption back to scene
  async function handleAdoptDirection(direction: ExplorationDirection, refineAfter = false) {
    if (!exploreScene) return;
    const updated = await patchScene(exploreScene.id, {
      positive_prompt: direction.positive,
      negative_prompt: direction.negative || exploreScene.negative_prompt,
    });
    const targetScene = updated || exploreScene;
    setExploreScene(null);
    setNotice(`已将探索路线「${direction.title}」写入分镜「${targetScene.title}」。`);
    if (refineAfter) {
      await handleSendToWorkbench(targetScene);
    }
  }

  // LoRA toggle helpers for Settings tab
  const configuredLoras = (detail?.settings.loras || []) as Array<Record<string, unknown>>;
  function toggleLoraInProject(lora: LibraryLora) {
    if (!detail) return;
    const exists = configuredLoras.some((item) => item.file_name === lora.file_name);
    const next = exists
      ? configuredLoras.filter((item) => item.file_name !== lora.file_name)
      : [
          ...configuredLoras,
          {
            logical_id: lora.id || lora.file_name,
            file_name: lora.file_name,
            sha256: lora.sha256,
            weight: lora.weight || 0.8,
            clip_weight: lora.clip_weight,
            trigger_words: lora.trigger_words || [],
            enabled: true,
          },
        ];
    void updateProjectSettings({ loras: next });
  }

  function updateLoraWeight(fileName: string, weight: number) {
    if (!detail) return;
    const next = configuredLoras.map((item) =>
      item.file_name === fileName ? { ...item, weight } : item,
    );
    void updateProjectSettings({ loras: next });
  }

  const exploreAnimaContext = useMemo(() => {
    if (!exploreScene || !detail || activeFamily !== "anima") return null;
    const charTags: string[] = [];
    for (const cname of exploreScene.characters || []) {
      const found = detail.characters.find(
        (c) => c.name === cname || (c.aliases || []).includes(cname),
      );
      if (found?.danbooru_tag?.trim()) charTags.push(found.danbooru_tag.trim());
    }
    return {
      character_tags: charTags,
      artist_preset_name: detail.settings.artist_preset?.name || undefined,
      artist_preset_positive: detail.settings.artist_preset?.positive || undefined,
      artist_preset_negative: detail.settings.artist_preset?.negative || undefined,
    };
  }, [exploreScene, detail, activeFamily]);

  const exploreSourceText = useMemo(() => {
    if (!exploreScene) return "";
    const bible = exploreScene.chunk_id ? chunkTitleMap.get(exploreScene.chunk_id)?.scene_bible : null;
    const parts = [exploreScene.visual_description_zh];
    if (bible?.location_zh) parts.push(`固定地点：${bible.location_zh}`);
    if (bible?.lighting_zh) parts.push(`光影氛围：${bible.lighting_zh}`);
    return parts.filter(Boolean).join("\n");
  }, [exploreScene, chunkTitleMap]);

  function renderModelOptions() {
    return (
      <>
        {groupedModels.anima.length > 0 && (
          <optgroup label="ANIMA（二次元 / 标签体系）">
            {groupedModels.anima.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
              </option>
            ))}
          </optgroup>
        )}
        {groupedModels.krea.length > 0 && (
          <optgroup label="Krea 2（12B 自然语言 / 电影质感）">
            {groupedModels.krea.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
              </option>
            ))}
          </optgroup>
        )}
        {groupedModels.moss.length > 0 && (
          <optgroup label="MOSS（写实 / 通用自然语言）">
            {groupedModels.moss.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
              </option>
            ))}
          </optgroup>
        )}
      </>
    );
  }

  return (
    <div className={`novel-studio${sidebarCollapsed ? " is-sidebar-collapsed" : ""}`}>
      {/* Collapsible Left Project Sidebar */}
      {!sidebarCollapsed && (
        <aside className="novel-sidebar">
          <div className="novel-sidebar__head">
            <h2>小说分镜</h2>
            <div className="novel-actions" style={{ gap: 4 }}>
              <button
                type="button"
                className="novel-btn novel-btn--primary novel-btn--sm"
                onClick={() => setCreatingNew(true)}
              >
                <Plus size={13} /> 新建
              </button>
              <button
                type="button"
                className="novel-icon-btn"
                title="收起项目栏"
                onClick={() => setSidebarCollapsed(true)}
              >
                <SidebarSimple size={15} />
              </button>
            </div>
          </div>

          <div className="novel-project-list">
            {projects.length === 0 ? (
              <div className="novel-empty" style={{ padding: 14 }}>
                暂无小说项目，点击右上「新建」导入片段或整章。
              </div>
            ) : (
              projects.map((proj) => (
                <div
                  key={proj.id}
                  className={`novel-project-item${!creatingNew && activeId === proj.id ? " is-active" : ""}`}
                  onClick={() => {
                    setCreatingNew(false);
                    setActiveId(proj.id);
                  }}
                >
                  <div className="novel-project-item__meta">
                    <strong title={proj.title}>{proj.title}</strong>
                    <small>
                      {proj.scene_count} 格 · {proj.total_chunks} 块 · {(proj.char_count / 1000).toFixed(1)}k字
                    </small>
                  </div>
                  <button
                    type="button"
                    className="novel-icon-btn"
                    title="删除项目"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteProject(proj.id);
                    }}
                  >
                    <Trash size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      {/* Main Workspace */}
      <main className="novel-main">
        {error && (
          <div className="novel-alert">
            <span>{error}</span>
            <button type="button" className="novel-icon-btn" onClick={() => setError("")}>
              关闭
            </button>
          </div>
        )}
        {notice && (
          <div className="novel-notice" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>{notice}</span>
            <button type="button" className="novel-icon-btn" onClick={() => setNotice("")}>
              关闭
            </button>
          </div>
        )}

        {/* New Project Import View */}
        {creatingNew || !detail ? (
          <section className="novel-card">
            <div className="novel-import__header">
              <div>
                <div className="novel-actions" style={{ marginBottom: 4 }}>
                  {sidebarCollapsed && (
                    <button
                      type="button"
                      className="novel-btn novel-btn--sm"
                      onClick={() => setSidebarCollapsed(false)}
                    >
                      <SidebarSimple size={14} /> 项目列表
                    </button>
                  )}
                  <span className="novel-badge">连贯动作分镜 · 条漫工作台</span>
                </div>
                <h1>导入小说片段或章节</h1>
                <p>
                  支持粘贴 500–3,000 字精彩段落一键拆出 6–16 格连续动作分镜，也支持导入整本长篇按章挑选与追更。
                </p>
              </div>
              {projects.length > 0 && (
                <button type="button" className="novel-btn novel-btn--sm" onClick={() => setCreatingNew(false)}>
                  返回当前项目
                </button>
              )}
            </div>

            {/* 1A vs 1B mode switch */}
            <div className="novel-filter-pills">
              <button
                type="button"
                className={`novel-pill${importMode === "short" ? " is-active" : ""}`}
                onClick={() => {
                  setImportMode("short");
                  setImportDensity("storyboard");
                }}
              >
                短场景直拆（推荐 · 500~3000字直接出连续分镜）
              </button>
              <button
                type="button"
                className={`novel-pill${importMode === "long" ? " is-active" : ""}`}
                onClick={() => setImportMode("long")}
              >
                长篇 / 整章导入（分章管理 · 按章挑拍 · 支持追更）
              </button>
            </div>

            <div className="novel-field-row">
              <label className="novel-field">
                <span>项目名称（留空自动取首行）</span>
                <input
                  value={importTitle}
                  onChange={(e) => setImportTitle(e.target.value)}
                  placeholder="例如：暴雨月台对峙 / 第12章雪夜突围"
                />
              </label>
              <label className="novel-field">
                <span>目标生图模型（全 3 大模型族）</span>
                <select value={importModel} onChange={(e) => setImportModel(e.target.value)}>
                  {renderModelOptions()}
                </select>
              </label>
              <label className="novel-field">
                <span>每场目标连贯格数</span>
                <select value={importShotCount} onChange={(e) => setImportShotCount(Number(e.target.value))}>
                  <option value={4}>4 格（紧凑起承转合）</option>
                  <option value={6}>6 格（标准短剧分镜）</option>
                  <option value={8}>8 格（推荐 · 细腻动作衔接）</option>
                  <option value={10}>10 格（高密度动作连拍）</option>
                  <option value={12}>12 格（长动作段落）</option>
                </select>
              </label>
              <label className="novel-field">
                <span>连环画画幅统一</span>
                <select
                  value={importAspectMode}
                  onChange={(e) => setImportAspectMode(e.target.value as "auto" | "landscape" | "portrait" | "square")}
                >
                  <option value="auto">智能匹配每镜构图</option>
                  <option value="landscape">全横图 1152×896（剧场/动画感）</option>
                  <option value="portrait">全竖图 896×1152（条漫/人物感）</option>
                  <option value="square">全方图 1024×1024（漫画格）</option>
                </select>
              </label>
            </div>

            <div className="novel-field-row">
              <label className="novel-field">
                <span>拆景策略</span>
                <select
                  value={importDensity}
                  onChange={(e) =>
                    setImportDensity(e.target.value as "storyboard" | "highlights" | "standard" | "detailed")
                  }
                >
                  <option value="storyboard">连续动作分镜（推荐 · 景别递进 + 台词字幕 + 场景设定卡）</option>
                  <option value="highlights">精华名场面（只抽最具冲击力的 1–3 张大插画）</option>
                  <option value="standard">均衡插画（每章 2–4 张重点画面）</option>
                  <option value="detailed">细致分镜（保留更多情绪过渡）</option>
                </select>
              </label>
              <label className="novel-field">
                <span>导演偏好提示（可选）</span>
                <input
                  value={importFocus}
                  onChange={(e) => setImportFocus(e.target.value)}
                  placeholder="例如：强调剑光与雨丝动态、多用电影仰拍和眼神特写"
                />
              </label>
            </div>

            <div className="novel-upload-bar">
              <label className="novel-upload-label">
                <UploadSimple size={15} />
                导入 .txt / .md 文本文件
                <input
                  type="file"
                  accept=".txt,.md,text/plain"
                  onChange={(e) => void handleFileUpload(e.target.files?.[0] || null)}
                />
              </label>
              <small style={{ color: "var(--muted)" }}>
                当前字数：{importText.length.toLocaleString()} 字
              </small>
            </div>

            <label className="novel-field">
              <span>小说正文</span>
              <textarea
                rows={10}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder="在此粘贴精彩场景片段（500~3000字）或完整小说章节……"
              />
            </label>

            <div className="novel-actions">
              <button
                type="button"
                className="novel-btn novel-btn--primary"
                disabled={!importText.trim() || Boolean(busy)}
                onClick={() => void handleCreateProject(true)}
              >
                <Sparkle size={15} /> {busy || "导入并立即拆出连续分镜"}
              </button>
              <button
                type="button"
                className="novel-btn"
                disabled={!importText.trim() || Boolean(busy)}
                onClick={() => void handleCreateProject(false)}
              >
                <BookOpenText size={15} /> 仅导入分章（稍后逐章挑选）
              </button>
            </div>
          </section>
        ) : (
          <>
            {/* Compact Project Header + 5-Tab Bar */}
            <header className="novel-top-bar">
              <div className="novel-top-bar__left">
                {sidebarCollapsed && (
                  <button
                    type="button"
                    className="novel-btn novel-btn--sm"
                    onClick={() => setSidebarCollapsed(false)}
                    title="展开项目列表"
                  >
                    <SidebarSimple size={14} /> 项目
                  </button>
                )}
                <h1 className="novel-top-bar__title" title={detail.title}>
                  {detail.title}
                </h1>
                <span className="novel-badge">{familyLabelOf(activeFamily)} · {activeModelLabel}</span>
                <span className="novel-badge">
                  {detail.scenes.length} 格 · {generatedCount} 已出图
                </span>
              </div>

              <nav className="novel-tabs" aria-label="小说工作台视图切换">
                <button
                  type="button"
                  className={`novel-tab${activeTab === "storyboard" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("storyboard")}
                >
                  分镜工作台 ({detail.scenes.length})
                </button>
                <button
                  type="button"
                  className={`novel-tab${activeTab === "reader" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("reader")}
                >
                  连环画阅读器 ({generatedCount})
                </button>
                <button
                  type="button"
                  className={`novel-tab${activeTab === "chapters" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("chapters")}
                >
                  章节与拆景 ({detail.chunks.length})
                </button>
                <button
                  type="button"
                  className={`novel-tab${activeTab === "characters" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("characters")}
                >
                  角色与设定卡 ({detail.characters.length})
                </button>
                <button
                  type="button"
                  className={`novel-tab${activeTab === "settings" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("settings")}
                >
                  模型与画风
                </button>
              </nav>
            </header>

            {/* Running extraction progress banner */}
            {(detail.is_running || detail.status === "running") && (
              <div className="novel-progress-banner">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <span>{detail.progress_message || "正在提取连续分镜…"}</span>
                  <button type="button" className="novel-btn novel-btn--danger novel-btn--sm" onClick={() => void handleCancelExtract()}>
                    <Stop size={13} /> 停止提取
                  </button>
                </div>
                <div className="novel-progress-bar">
                  <div
                    className="novel-progress-bar__fill"
                    style={{
                      width: `${Math.round(((detail.done_chunks + detail.failed_chunks) / Math.max(1, detail.selected_chunks || detail.total_chunks)) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {/* Sequential batch progress banner */}
            {batchProgress && (
              <div className="novel-progress-banner">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <span>
                    {batchProgress.label}（{batchProgress.current}/{batchProgress.total}）
                  </span>
                  <button
                    type="button"
                    className="novel-btn novel-btn--danger novel-btn--sm"
                    onClick={() => {
                      batchStopRef.current = true;
                    }}
                  >
                    <Stop size={13} /> 停止剩余
                  </button>
                </div>
                <div className="novel-progress-bar">
                  <div
                    className="novel-progress-bar__fill"
                    style={{ width: `${Math.round((batchProgress.current / Math.max(1, batchProgress.total)) * 100)}%` }}
                  />
                </div>
              </div>
            )}

            {/* TAB 1: 分镜工作台 (Storyboard Editor) */}
            {activeTab === "storyboard" && (
              <div className="novel-stack">
                <div className="novel-toolbar novel-toolbar--sticky">
                  <div className="novel-filter-pills">
                    <button
                      type="button"
                      className={`novel-pill${filter === "all" ? " is-active" : ""}`}
                      onClick={() => setFilter("all")}
                    >
                      全部 ({detail.scenes.length})
                    </button>
                    <button
                      type="button"
                      className={`novel-pill${filter === "score4" ? " is-active" : ""}`}
                      onClick={() => setFilter("score4")}
                    >
                      ★4+ 推荐 ({detail.scenes.filter((s) => s.score >= 4).length})
                    </button>
                    <button
                      type="button"
                      className={`novel-pill${filter === "prompted" ? " is-active" : ""}`}
                      onClick={() => setFilter("prompted")}
                    >
                      已转词 ({detail.scenes.filter((s) => s.positive_prompt.trim()).length})
                    </button>
                    <button
                      type="button"
                      className={`novel-pill${filter === "generated" ? " is-active" : ""}`}
                      onClick={() => setFilter("generated")}
                    >
                      已出图 ({generatedCount})
                    </button>
                    <button
                      type="button"
                      className={`novel-pill${filter === "pinned" ? " is-active" : ""}`}
                      onClick={() => setFilter("pinned")}
                    >
                      已标星 ({detail.scenes.filter((s) => s.pinned).length})
                    </button>
                    {detail.chunks.length > 1 && (
                      <select
                        className="novel-compact-select"
                        aria-label="按章节筛选"
                        value={chunkFilter}
                        onChange={(e) => setChunkFilter(e.target.value)}
                      >
                        <option value="all">全部场次/章节</option>
                        {detail.chunks.map((c) => (
                          <option key={c.id} value={c.id}>
                            #{c.chunk_index + 1} {c.chapter_title}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="novel-actions">
                    <button
                      type="button"
                      className="novel-btn novel-btn--sm"
                      onClick={() => {
                        if (selectedSceneIds.size === filteredScenes.length && filteredScenes.length > 0) {
                          setSelectedSceneIds(new Set());
                        } else {
                          setSelectedSceneIds(new Set(filteredScenes.map((s) => s.id)));
                        }
                      }}
                    >
                      {selectedSceneIds.size === filteredScenes.length && filteredScenes.length > 0 ? "取消全选" : "全选当前"}
                    </button>

                    {remoteEnabled && (
                      <>
                        {fastPreviewCandidate && (
                          <label
                            className="novel-check-inline"
                            title={`探路时临时改用 ${fastPreviewCandidate.label} 极速预览连贯效果`}
                          >
                            <input
                              type="checkbox"
                              checked={fastTurbo}
                              onChange={(e) => setFastTurbo(e.target.checked)}
                            />
                            <Lightning size={13} /> Turbo探路
                          </label>
                        )}
                        <label className="novel-check-inline" title="将分辨率降至 768 级快速预览分镜动作，速度翻倍">
                          <input
                            type="checkbox"
                            checked={draftRes}
                            onChange={(e) => setDraftRes(e.target.checked)}
                          />
                          低清草图
                        </label>
                      </>
                    )}

                    <button
                      type="button"
                      className="novel-btn novel-btn--sm"
                      disabled={selectedSceneIds.size === 0 || Boolean(batchProgress)}
                      onClick={() => void handleSequentialBatchPrompt()}
                    >
                      批量转词 ({selectedSceneIds.size})
                    </button>
                    {remoteEnabled && (
                      <button
                        type="button"
                        className="novel-btn novel-btn--primary novel-btn--sm"
                        disabled={selectedSceneIds.size === 0 || Boolean(batchProgress) || !activeTarget}
                        onClick={() => void handleSequentialBatchGenerate()}
                      >
                        <ImageSquare size={14} /> 批量出图 ({selectedSceneIds.size})
                      </button>
                    )}
                  </div>
                </div>

                {filteredScenes.length === 0 ? (
                  <div className="novel-empty">
                    {detail.scenes.length === 0 ? (
                      <div className="novel-stack" style={{ alignItems: "center" }}>
                        <span>当前项目还没有分镜卡。</span>
                        <button
                          type="button"
                          className="novel-btn novel-btn--primary novel-btn--sm"
                          onClick={() => setActiveTab("chapters")}
                        >
                          去「章节与拆景」展开连续分镜
                        </button>
                      </div>
                    ) : (
                      "当前筛选条件下暂无分镜，可切换顶部筛选胶囊查看。"
                    )}
                  </div>
                ) : (
                  <div className="novel-scene-list">
                    {filteredScenes.map((scene, idx) => {
                      const isSelected = selectedSceneIds.has(scene.id);
                      const isBusy = sceneBusyId === scene.id;
                      const { all: sceneImages, primary: primaryImg, activeRuns } = resolveSceneImages(scene, runPreviews);
                      const canGen = remoteEnabled && Boolean(activeTarget || (fastTurbo && fastPreviewCandidate));

                      return (
                        <article
                          key={scene.id}
                          className={`novel-scene-card${isSelected ? " is-selected" : ""}`}
                        >
                          <div className="novel-scene-card__head">
                            <div className="novel-scene-card__title-group">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={(e) =>
                                  setSelectedSceneIds((prev) => {
                                    const next = new Set(prev);
                                    if (e.target.checked) next.add(scene.id);
                                    else next.delete(scene.id);
                                    return next;
                                  })
                                }
                              />
                              <span className="novel-shot-num">#{idx + 1}</span>
                              {scene.shot_type && <span className="novel-badge">{scene.shot_type}</span>}
                              <input
                                className="novel-scene-card__title-input"
                                defaultValue={scene.title}
                                key={`${scene.id}-title-${scene.title}`}
                                onBlur={(e) => {
                                  const v = e.target.value.trim();
                                  if (v && v !== scene.title) void patchScene(scene.id, { title: v });
                                }}
                              />
                            </div>

                            <div className="novel-scene-card__meta">
                              <span className="novel-badge novel-badge--star">★{scene.score}</span>
                              <span>{scene.chapter_title}</span>
                              <select
                                className="novel-compact-select"
                                aria-label="画幅"
                                value={scene.aspect}
                                onChange={(e) =>
                                  void patchScene(scene.id, { aspect: e.target.value as NovelScene["aspect"] })
                                }
                              >
                                {Object.entries(ASPECT_LABELS).map(([k, label]) => (
                                  <option key={k} value={k}>
                                    {label}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="novel-icon-btn"
                                title={scene.pinned ? "取消标星" : "标星收藏"}
                                onClick={() => void patchScene(scene.id, { pinned: !scene.pinned })}
                              >
                                <Star size={15} weight={scene.pinned ? "fill" : "regular"} color={scene.pinned ? "#d69e2e" : undefined} />
                              </button>
                              <button
                                type="button"
                                className="novel-icon-btn"
                                title="删除此格"
                                onClick={() => void handleDeleteScene(scene.id)}
                              >
                                <Trash size={14} />
                              </button>
                            </div>
                          </div>

                          {/* Caption & Continuity strip */}
                          <div className="novel-scene-caption-row">
                            <input
                              className="novel-caption-input"
                              defaultValue={scene.caption_zh || ""}
                              key={`${scene.id}-cap-${scene.caption_zh || ""}`}
                              placeholder="台词 / 旁白字幕（阅读器中显示，留空可切纯画面）"
                              onBlur={(e) => {
                                const v = e.target.value.trim();
                                if (v !== (scene.caption_zh || "")) void patchScene(scene.id, { caption_zh: v });
                              }}
                            />
                            {scene.continuity_note && (
                              <span className="novel-continuity-pill" title={scene.continuity_note}>
                                衔接：{scene.continuity_note}
                              </span>
                            )}
                          </div>

                          {/* Visual description + optional excerpt */}
                          <div className="novel-scene-body">
                            <div className="novel-scene-body__main">
                              <label className="novel-field">
                                <span>
                                  中文画面描述
                                  {scene.characters.length > 0 && ` · 角色：${scene.characters.join(" / ")}`}
                                </span>
                                <textarea
                                  rows={2}
                                  defaultValue={scene.visual_description_zh}
                                  key={`${scene.id}-desc-${scene.visual_description_zh}`}
                                  onBlur={(e) => {
                                    const v = e.target.value.trim();
                                    if (v && v !== scene.visual_description_zh) {
                                      void patchScene(scene.id, { visual_description_zh: v });
                                    }
                                  }}
                                />
                              </label>

                              {scene.source_excerpt && (
                                <details className="novel-scene-excerpt">
                                  <summary>查看原文摘录</summary>
                                  <blockquote>{scene.source_excerpt}</blockquote>
                                </details>
                              )}

                              {/* Inline Action Bar */}
                              <div className="novel-actions" style={{ marginTop: 4 }}>
                                {remoteEnabled && (
                                  <button
                                    type="button"
                                    className="novel-btn novel-btn--primary novel-btn--sm"
                                    disabled={!canGen || isBusy}
                                    onClick={() => void handleGenerateSingle(scene)}
                                  >
                                    <ImageSquare size={14} />{" "}
                                    {isBusy ? "处理中…" : activeRuns > 0 ? `绘制中(${activeRuns}) · 再画` : "画这格"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="novel-btn novel-btn--sm"
                                  disabled={isBusy}
                                  onClick={() => void handleConvertPrompt(scene)}
                                >
                                  <Sparkle size={14} /> {isBusy ? "转换中…" : "转英文提示词"}
                                </button>
                                <button
                                  type="button"
                                  className="novel-btn novel-btn--sm"
                                  disabled={isBusy}
                                  onClick={() => setExploreScene(scene)}
                                >
                                  多方向探索
                                </button>
                                <button
                                  type="button"
                                  className="novel-btn novel-btn--sm"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setBridgeTarget(scene);
                                    setBridgeHint("");
                                  }}
                                >
                                  <Plus size={13} /> 后插过渡格
                                </button>
                                <button
                                  type="button"
                                  className="novel-btn novel-btn--sm"
                                  disabled={isBusy}
                                  onClick={() => void handleSendToWorkbench(scene)}
                                >
                                  <ArrowSquareOut size={14} /> 带入工作台精修
                                </button>
                              </div>
                            </div>

                            {/* Compact Side Thumbnail Preview */}
                            {primaryImg && (
                              <div className="novel-scene-side-preview">
                                <button
                                  type="button"
                                  className="novel-scene-side-preview__btn"
                                  onClick={() => openLightboxForScene(scene, primaryImg.contentUrl)}
                                  title="点击查看大图"
                                >
                                  <img src={primaryImg.thumbnailUrl} alt={scene.title} loading="lazy" />
                                </button>
                                {sceneImages.length > 1 && (
                                  <small>{sceneImages.length} 张成图</small>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Prompt Box (shown once prompt exists) */}
                          {scene.positive_prompt && (
                            <div className="novel-scene-prompt-box">
                              <div className="novel-scene-prompt-box__head">
                                <span>
                                  {familyLabelOf(activeFamily)} 出图提示词
                                  {scene.prompt_summary ? ` · ${scene.prompt_summary}` : ""}
                                </span>
                                <button
                                  type="button"
                                  className="novel-icon-btn"
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(scene.positive_prompt);
                                    setNotice("已复制正向提示词。");
                                  }}
                                >
                                  <Copy size={13} /> 复制
                                </button>
                              </div>
                              <label className="novel-field">
                                <span>正向英文提示词</span>
                                <textarea
                                  rows={2}
                                  value={scene.positive_prompt}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setDetail((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            scenes: prev.scenes.map((s) =>
                                              s.id === scene.id ? { ...s, positive_prompt: v } : s,
                                            ),
                                          }
                                        : prev,
                                    );
                                  }}
                                  onBlur={(e) => void patchScene(scene.id, { positive_prompt: e.target.value })}
                                />
                              </label>
                            </div>
                          )}

                          {/* Multi-take image selector strip when >1 image exists */}
                          {sceneImages.length > 1 && (
                            <div className="novel-scene-thumbs">
                              {sceneImages.map((img, i) => {
                                const isWinner = primaryImg?.contentUrl === img.contentUrl;
                                return (
                                  <div key={`${img.runId}-${img.artifactId}-${i}`} className="novel-scene-thumb">
                                    <button
                                      type="button"
                                      className="novel-thumb-img-btn"
                                      onClick={() => openLightboxForScene(scene, img.contentUrl)}
                                    >
                                      <img src={img.thumbnailUrl} alt={`${scene.title} 图${i + 1}`} loading="lazy" />
                                    </button>
                                    <button
                                      type="button"
                                      className={`novel-btn novel-btn--sm${isWinner ? " novel-btn--primary" : ""}`}
                                      style={{ justifyContent: "center", width: "100%" }}
                                      onClick={() => void patchScene(scene.id, { selected_image_url: img.contentUrl })}
                                    >
                                      {isWinner ? (
                                        <>
                                          <Check size={12} /> 定稿图
                                        </>
                                      ) : (
                                        "设为定稿"
                                      )}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: 连环画阅读器 (Comic Strip / Theater / Pure Visual Reader) */}
            {activeTab === "reader" && (
              <NovelStoryboardReader
                projectTitle={detail.title}
                scenes={filteredScenes}
                runPreviews={runPreviews}
                canGenerate={remoteEnabled && Boolean(activeTarget || (fastTurbo && fastPreviewCandidate))}
                sceneBusyId={sceneBusyId}
                onOpenLightbox={(scene) => openLightboxForStoryboard(scene)}
                onGenerateScene={(scene) => void handleGenerateSingle(scene)}
                onInsertAfter={(scene) => {
                  setBridgeTarget(scene);
                  setBridgeHint("");
                }}
                onExploreScene={(scene) => setExploreScene(scene)}
                onSelectImage={(scene, url) => void patchScene(scene.id, { selected_image_url: url })}
              />
            )}

            {/* TAB 3: 章节与拆景 (Beats, Chapters & 追更 Append) */}
            {activeTab === "chapters" && (
              <div className="novel-stack">
                <section className="novel-card">
                  <div className="novel-section-head">
                    <div>
                      <h3>批量提取与单场展开控制</h3>
                      <p className="novel-muted-text">
                        长篇小说无需整本硬抽：可直接对任意感兴趣的一节点击「展开连续分镜」，或勾选多个章节后后台批量提取。
                      </p>
                    </div>
                    <button
                      type="button"
                      className="novel-btn novel-btn--sm"
                      onClick={() => setShowAppendBox((v) => !v)}
                    >
                      <Plus size={14} /> {showAppendBox ? "收起追更框" : "追更 · 追加新章节"}
                    </button>
                  </div>

                  {showAppendBox && (
                    <div className="novel-append-box">
                      <label className="novel-field">
                        <span>粘贴新章节 / 后续剧情正文（自动续接编号并保留已有角色档案）</span>
                        <textarea
                          rows={5}
                          value={appendText}
                          onChange={(e) => setAppendText(e.target.value)}
                          placeholder="粘贴新一章正文……"
                        />
                      </label>
                      <div className="novel-actions">
                        <button
                          type="button"
                          className="novel-btn novel-btn--primary novel-btn--sm"
                          disabled={!appendText.trim() || Boolean(busy)}
                          onClick={() => void handleAppendChapters()}
                        >
                          {busy || "确认追加章节"}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="novel-field-row">
                    <label className="novel-field">
                      <span>拆景模式</span>
                      <select
                        value={detail.settings.density || "storyboard"}
                        onChange={(e) =>
                          void updateProjectSettings({
                            density: e.target.value as NovelProjectSettings["density"],
                          })
                        }
                      >
                        <option value="storyboard">连续动作分镜（推荐）</option>
                        <option value="highlights">精华名场面</option>
                        <option value="standard">均衡插画</option>
                        <option value="detailed">细致分镜</option>
                      </select>
                    </label>
                    <label className="novel-field">
                      <span>单场展开目标格数</span>
                      <select
                        value={detail.settings.shot_count || 8}
                        onChange={(e) => void updateProjectSettings({ shot_count: Number(e.target.value) })}
                      >
                        <option value={4}>4 格</option>
                        <option value={6}>6 格</option>
                        <option value={8}>8 格（推荐）</option>
                        <option value={10}>10 格</option>
                        <option value={12}>12 格</option>
                      </select>
                    </label>
                    <label className="novel-field">
                      <span>统一画幅</span>
                      <select
                        value={detail.settings.aspect_mode || "auto"}
                        onChange={(e) =>
                          void updateProjectSettings({
                            aspect_mode: e.target.value as NovelProjectSettings["aspect_mode"],
                          })
                        }
                      >
                        <option value="auto">智能混排</option>
                        <option value="landscape">全横图 1152×896</option>
                        <option value="portrait">全竖图 896×1152</option>
                        <option value="square">全方图 1024×1024</option>
                      </select>
                    </label>
                    <label className="novel-field">
                      <span>导演偏好提示</span>
                      <input
                        defaultValue={detail.settings.focus_hint || ""}
                        key={`${detail.id}-focus-${detail.settings.focus_hint || ""}`}
                        onBlur={(e) => void updateProjectSettings({ focus_hint: e.target.value.trim() })}
                        placeholder="如：强调动作张力与镜头推拉"
                      />
                    </label>
                  </div>

                  <div className="novel-actions">
                    <button
                      type="button"
                      className="novel-btn novel-btn--primary novel-btn--sm"
                      disabled={Boolean(busy) || Boolean(detail.is_running)}
                      onClick={() => void handleStartBatchExtract({ rerun_done: false })}
                    >
                      <Play size={13} /> 提取所有勾选分块
                    </button>
                    {detail.failed_chunks > 0 && (
                      <button
                        type="button"
                        className="novel-btn novel-btn--sm"
                        disabled={Boolean(detail.is_running)}
                        onClick={() =>
                          void handleStartBatchExtract({
                            chunk_ids: detail.chunks.filter((c) => c.status === "failed").map((c) => c.id),
                            rerun_done: true,
                          })
                        }
                      >
                        重试失败分块 ({detail.failed_chunks})
                      </button>
                    )}
                  </div>

                  <div className="novel-chunk-grid">
                    {detail.chunks.map((chunk) => {
                      const chunkSceneCount = detail.scenes.filter((s) => s.chunk_id === chunk.id).length;
                      const isExpanding = chunkBusyId === chunk.id;
                      return (
                        <div key={chunk.id} className="novel-chunk-item">
                          <div className="novel-chunk-item__row">
                            <label>
                              <input
                                type="checkbox"
                                checked={chunk.selected}
                                onChange={(e) => void handleToggleChunkSelection(chunk.id, e.target.checked)}
                              />
                              <span className="novel-chunk-item__title" title={chunk.chapter_title}>
                                #{chunk.chunk_index + 1} {chunk.chapter_title}
                              </span>
                            </label>
                            <div className="novel-actions" style={{ gap: 6 }}>
                              <small style={{ color: "var(--muted)" }}>
                                {chunk.char_count}字{chunkSceneCount > 0 ? ` · ${chunkSceneCount}格` : ""}
                              </small>
                              <span className={`novel-badge novel-badge--${chunk.status}`}>
                                {STATUS_LABELS[chunk.status] || chunk.status}
                              </span>
                              <button
                                type="button"
                                className="novel-btn novel-btn--sm"
                                disabled={Boolean(chunkBusyId) || Boolean(detail.is_running)}
                                onClick={() => void handleExpandSingleChunk(chunk)}
                              >
                                <Sparkle size={12} />{" "}
                                {isExpanding ? "拆镜中…" : `展开连续分镜(${detail.settings.shot_count || 8}格)`}
                              </button>
                            </div>
                          </div>
                          {chunk.status === "failed" && chunk.error_message && (
                            <div className="novel-chunk-item__err">原因：{chunk.error_message}</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}

            {/* TAB 4: 角色与设定卡 (Characters & Scene Bible) */}
            {activeTab === "characters" && (
              <NovelBibleAndCharactersPanel
                characters={detail.characters}
                chunks={detail.chunks}
                busy={Boolean(busy)}
                onAddCharacter={handleAddCharacter}
                onSaveCharacter={handleSaveCharacter}
                onDeleteCharacter={handleDeleteCharacter}
                onSaveChunkBible={handleSaveChunkBible}
              />
            )}

            {/* TAB 5: 模型与画风 (All 3 Model Families, Artist Preset, LoRA Stack, Target) */}
            {activeTab === "settings" && (
              <div className="novel-stack">
                <section className="novel-card">
                  <h3>模型家族与生图环境</h3>
                  <div className="novel-field-row">
                    <label className="novel-field">
                      <span>项目主生图模型（支持 ANIMA / Krea 2 / MOSS）</span>
                      <select
                        value={activeModel}
                        onChange={(e) => void updateProjectSettings({ model_profile: e.target.value })}
                      >
                        {renderModelOptions()}
                      </select>
                    </label>
                    <label className="novel-field">
                      <span>提示词转写风格</span>
                      <select
                        value={detail.settings.prompt_mode || "creative"}
                        onChange={(e) =>
                          void updateProjectSettings({
                            prompt_mode: e.target.value as "creative" | "faithful",
                          })
                        }
                      >
                        <option value="creative">创意扩写（丰富光影与细节）</option>
                        <option value="faithful">忠实转译（紧贴中文画面描述）</option>
                      </select>
                    </label>
                    <label className="novel-field">
                      <span>每格默认出图张数</span>
                      <select
                        value={detail.settings.batch_size || 1}
                        onChange={(e) => void updateProjectSettings({ batch_size: Number(e.target.value) })}
                      >
                        {[1, 2, 3, 4].map((n) => (
                          <option key={n} value={n}>
                            {n} 张/格
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {remoteEnabled && (
                    <div className="novel-field-row">
                      <label className="novel-field">
                        <span>生图执行目标（重连 Colab 后自动刷新）</span>
                        <select
                          value={activeTarget ? `${activeTarget.remote_profile_id}::${activeTarget.workflow_profile_id}` : ""}
                          onChange={(e) => {
                            const [remote_profile_id, workflow_profile_id] = e.target.value.split("::");
                            void updateProjectSettings({ remote_profile_id, workflow_profile_id });
                          }}
                        >
                          {compatibleTargets.length === 0 ? (
                            <option value="">当前模型暂无可用目标（请先重连 Colab）</option>
                          ) : (
                            compatibleTargets.map((t) => (
                              <option
                                key={`${t.remote_profile_id}::${t.workflow_profile_id}`}
                                value={`${t.remote_profile_id}::${t.workflow_profile_id}`}
                              >
                                {t.remote_display_name} · {t.workflow_display_name}（{t.availability}）
                              </option>
                            ))
                          )}
                        </select>
                      </label>
                    </div>
                  )}

                  <div className="novel-field-row">
                    {activeFamily === "anima" && (
                      <label className="novel-field">
                        <span>统一画师预设（ANIMA 强绑定）</span>
                        <select
                          value={detail.settings.artist_preset?.id || ""}
                          onChange={(e) => {
                            const found = artistPresets.find((p) => p.id === e.target.value) || null;
                            void updateProjectSettings({ artist_preset: found });
                          }}
                        >
                          <option value="">不绑定画师预设</option>
                          {artistPresets.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="novel-field">
                      <span>全局风格与色调补充（全模型通用）</span>
                      <input
                        defaultValue={detail.settings.style_note || ""}
                        key={`${detail.id}-style-${detail.settings.style_note || ""}`}
                        onBlur={(e) => void updateProjectSettings({ style_note: e.target.value.trim() })}
                        placeholder="例如：暗调电影光影、新海诚云层质感、赛璐璐动画赛博霓虹"
                      />
                    </label>
                  </div>
                </section>

                {/* LoRA Stack Section */}
                <section className="novel-card">
                  <div className="novel-section-head">
                    <div>
                      <h3>项目统一 LoRA 栈（已挂载 {configuredLoras.length} 个）</h3>
                      <p className="novel-muted-text">
                        挂载的 LoRA 及其触发词会自动应用到本项目的出图与带入工作台操作（使用 Turbo 探路覆盖模型时自动跳过以避免冲突）。
                      </p>
                    </div>
                  </div>
                  {configuredLoras.length > 0 && (
                    <div className="novel-lora-selected">
                      {configuredLoras.map((item) => {
                        const fileName = String(item.file_name || "");
                        const weight = Number(item.weight ?? 0.8);
                        return (
                          <div key={fileName} className="novel-lora-chip">
                            <strong title={fileName}>{fileName}</strong>
                            <label className="novel-check-inline">
                              权重
                              <input
                                type="number"
                                step={0.05}
                                min={0.1}
                                max={2.0}
                                value={weight}
                                style={{ width: 64 }}
                                onChange={(e) => updateLoraWeight(fileName, Number(e.target.value) || 0.8)}
                              />
                            </label>
                            <button
                              type="button"
                              className="novel-icon-btn"
                              onClick={() =>
                                void updateProjectSettings({
                                  loras: configuredLoras.filter((x) => x.file_name !== fileName),
                                })
                              }
                            >
                              <Trash size={13} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {libraryLoras.length === 0 ? (
                    <p className="novel-muted-text">本地 LoRA 库暂无可选 LoRA，可在左侧「LoRA 库」导入。</p>
                  ) : (
                    <div className="novel-lora-picker">
                      {libraryLoras
                        .filter((l) => l.valid !== false && (l.family === "unknown" || l.family === activeFamily))
                        .slice(0, 24)
                        .map((lora) => {
                          const picked = configuredLoras.some((item) => item.file_name === lora.file_name);
                          return (
                            <button
                              key={lora.id || lora.file_name}
                              type="button"
                              className={`novel-pill${picked ? " is-active" : ""}`}
                              onClick={() => toggleLoraInProject(lora)}
                            >
                              {picked ? "✓ " : "+ "}
                              {lora.name || lora.file_name}
                            </button>
                          );
                        })}
                    </div>
                  )}
                </section>
              </div>
            )}
          </>
        )}
      </main>

      {/* Bridge Shot Insertion Modal */}
      {bridgeTarget && (
        <div className="novel-modal-backdrop" onClick={() => setBridgeTarget(null)}>
          <div className="novel-modal" onClick={(e) => e.stopPropagation()}>
            <h3>在「{bridgeTarget.title}」后方插入过渡格</h3>
            <p className="novel-muted-text">
              AI 会读取前后两格分镜与本场连续性设定卡（Scene Bible），自动补一格自然衔接中间动作或情绪过渡的新镜头。
            </p>
            <label className="novel-field">
              <span>你想补充的中间动作 / 情绪提示（可留空让 AI 自主决定）</span>
              <textarea
                rows={3}
                value={bridgeHint}
                onChange={(e) => setBridgeHint(e.target.value)}
                placeholder="例如：增加一个手部握紧剑柄、指节发白的特写镜头"
              />
            </label>
            <div className="novel-actions" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="novel-btn novel-btn--sm" onClick={() => setBridgeTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="novel-btn novel-btn--sm"
                disabled={sceneBusyId === bridgeTarget.id}
                onClick={() => void handleConfirmInsertBridge(false)}
              >
                插入空白过渡格
              </button>
              <button
                type="button"
                className="novel-btn novel-btn--primary novel-btn--sm"
                disabled={sceneBusyId === bridgeTarget.id}
                onClick={() => void handleConfirmInsertBridge(true)}
              >
                <Sparkle size={14} /> {sceneBusyId === bridgeTarget.id ? "生成中…" : "AI 生成连贯过渡格"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Per-Shot Multi-Direction Creative Exploration Modal */}
      {exploreScene && detail && (
        <DirectionExplorationModal
          open={Boolean(exploreScene)}
          family={activeFamily}
          familyLabel={familyLabelOf(activeFamily)}
          initialSourceText={exploreSourceText}
          currentPositive={exploreScene.positive_prompt}
          currentNegative={exploreScene.negative_prompt}
          currentModelProfile={activeModel}
          currentModelLabel={activeModelLabel}
          animaContext={exploreAnimaContext}
          allTargets={targets}
          currentTarget={activeTarget}
          preferredEnvironmentId={activeTarget?.remote_profile_id || null}
          baseSettings={{
            ...aspectToDimensions(exploreScene.aspect),
            batch_size: detail.settings.batch_size || 1,
          }}
          projectName={`${detail.title}_${exploreScene.title}`}
          loraSelection={configuredLoras}
          canGenerate={remoteEnabled && Boolean(activeTarget)}
          cannotGenerateReason={!remoteEnabled ? "远程生图未启用" : !activeTarget ? "暂无可用生图目标" : undefined}
          onClose={() => setExploreScene(null)}
          onAdopt={(dir) => void handleAdoptDirection(dir, false)}
          onAdoptAndRefine={(dir) => void handleAdoptDirection(dir, true)}
        />
      )}

      {/* Full-size ImagePreview Lightbox */}
      <ImagePreview
        images={lightbox.images}
        index={lightbox.index}
        onClose={() => setLightbox({ images: [], index: -1 })}
      />
    </div>
  );
}
