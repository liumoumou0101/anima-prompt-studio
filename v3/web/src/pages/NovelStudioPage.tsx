import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {useNavigate} from "react-router-dom";
import {
  ArrowSquareOut,
  BookOpenText,
  Copy,
  ImageSquare,
  Play,
  Plus,
  Sparkle,
  Star,
  Stop,
  Trash,
  UploadSimple,
} from "@phosphor-icons/react";
import {apiRequest} from "../lib/api";
import type {GenerationRunRecord, GenerationTarget, GenerationTargetListResponse, ModelProfileOption} from "../lib/types";
import "./novelStudio.css";

interface NovelProjectSummary {
  id: string;
  title: string;
  char_count: number;
  settings: NovelProjectSettings;
  status: string;
  progress_message: string;
  total_chunks: number;
  selected_chunks: number;
  done_chunks: number;
  failed_chunks: number;
  scene_count: number;
  character_count: number;
  created_at: string;
  updated_at: string;
}

interface NovelProjectSettings {
  density?: "highlights" | "standard" | "detailed";
  focus_hint?: string;
  style_note?: string;
  prompt_mode?: "creative" | "faithful";
  model_profile?: string;
  batch_size?: number;
  remote_profile_id?: string | null;
  workflow_profile_id?: string | null;
  artist_preset?: {id: string; name: string; positive: string; negative: string; [key: string]: unknown} | null;
  loras?: Record<string, unknown>[];
}

interface NovelChunk {
  id: string;
  project_id: string;
  chunk_index: number;
  chapter_index: number;
  chapter_title: string;
  char_count: number;
  selected: boolean;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  error_message: string;
  updated_at: string;
}

interface NovelCharacter {
  id: string;
  project_id: string;
  name: string;
  aliases: string[];
  appearance: string;
  danbooru_tag: string;
  notes: string;
}

interface NovelScene {
  id: string;
  project_id: string;
  chunk_id: string | null;
  scene_order: number;
  chapter_title: string;
  title: string;
  score: number;
  reason: string;
  source_excerpt: string;
  characters: string[];
  visual_description_zh: string;
  aspect: "portrait" | "landscape" | "square";
  positive_prompt: string;
  negative_prompt: string;
  prompt_summary: string;
  workspace_id: string;
  run_ids: string[];
  pinned: boolean;
}

interface NovelProjectDetail extends NovelProjectSummary {
  is_running?: boolean;
  chunks: NovelChunk[];
  characters: NovelCharacter[];
  scenes: NovelScene[];
}

interface ArtistPresetRecord {
  id: string;
  name: string;
  positive: string;
  negative: string;
  model_family?: string;
}

interface RunArtifactPreview {
  id: string;
  content_url: string;
  thumbnail_url: string;
}

interface RunPreviewInfo {
  run: GenerationRunRecord;
  artifacts: RunArtifactPreview[];
}

const ASPECT_LABELS: Record<NovelScene["aspect"], string> = {
  portrait: "竖图 896×1152",
  landscape: "横图 1152×896",
  square: "方图 1024×1024",
};

const STATUS_LABELS: Record<string, string> = {
  pending: "待提取",
  running: "提取中",
  done: "已完成",
  failed: "失败",
  skipped: "跳过",
};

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

  // Import form state
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [importDensity, setImportDensity] = useState<"highlights" | "standard" | "detailed">("highlights");
  const [importFocus, setImportFocus] = useState("");
  const [importModel, setImportModel] = useState("anima_turbo_v1_1");

  // UI & async state
  const [busy, setBusy] = useState("");
  const [sceneBusyId, setSceneBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState<"all" | "score4" | "score5" | "prompted" | "pinned">("all");
  const [selectedSceneIds, setSelectedSceneIds] = useState<Set<string>>(new Set());

  // External presets & targets
  const [artistPresets, setArtistPresets] = useState<ArtistPresetRecord[]>([]);
  const [targets, setTargets] = useState<GenerationTarget[]>([]);
  const [runPreviews, setRunPreviews] = useState<Record<string, RunPreviewInfo>>({});

  // Character quick-add form
  const [newCharName, setNewCharName] = useState("");
  const [newCharAppearance, setNewCharAppearance] = useState("");
  const [newCharTag, setNewCharTag] = useState("");

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const animaModels = useMemo(() => {
    const filtered = modelProfiles.filter(item => !item.family || item.family === "anima");
    if (filtered.length) return filtered;
    return [
      {id: "anima_turbo_v1_1", display_name: "ANIMA Turbo v1.1", family: "anima", variant: "turbo"},
      {id: "anima_aesthetic_v1_1", display_name: "ANIMA Aesthetic v1.1", family: "anima", variant: "aesthetic"},
      {id: "anima_base_v1", display_name: "ANIMA Base", family: "anima", variant: "base"},
    ];
  }, [modelProfiles]);

  const loadProjects = useCallback(async (selectFirst = false) => {
    try {
      const res = await apiRequest<{items: NovelProjectSummary[]}>("/api/v3/novels");
      if (!mounted.current) return;
      setProjects(res.items);
      if (selectFirst && res.items.length > 0) {
        setActiveId(prev => prev || res.items[0].id);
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
      setProjects(prev => prev.map(item => (item.id === res.id ? {...item, ...res} : item)));
    } catch (caught) {
      if (mounted.current) setError((caught as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadProjects(true);
    void apiRequest<{items: ArtistPresetRecord[]}>("/api/v3/artist-presets")
      .then(res => {
        if (mounted.current) setArtistPresets(res.items || []);
      })
      .catch(() => undefined);
    if (remoteEnabled) {
      void apiRequest<GenerationTargetListResponse>("/api/v3/generation-targets")
        .then(res => {
          if (mounted.current) setTargets(res.items || []);
        })
        .catch(() => undefined);
    }
  }, [loadProjects, remoteEnabled]);

  useEffect(() => {
    if (!activeId || creatingNew) return;
    setSelectedSceneIds(new Set());
    void loadDetail(activeId);
  }, [activeId, creatingNew, loadDetail]);

  // Poll extraction progress while project is running.
  useEffect(() => {
    if (!detail || (!detail.is_running && detail.status !== "running")) return;
    const timer = window.setInterval(() => {
      void loadDetail(detail.id);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [detail?.id, detail?.status, detail?.is_running, loadDetail]);

  // Poll run previews for scenes that have run_ids.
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
        if (cached && ["completed", "failed", "canceled", "remote_missing"].includes(cached.run.state) && (cached.run.state !== "completed" || cached.artifacts.length > 0)) {
          continue;
        }
        try {
          const run = await apiRequest<GenerationRunRecord>(`/api/v3/generation-runs/${encodeURIComponent(runId)}`);
          let artifacts: RunArtifactPreview[] = [];
          if (run.state === "completed") {
            const arts = await apiRequest<{
              items: {id: string; removed: boolean; content_url: string | null; thumbnail_url: string | null}[];
            }>(
              `/api/v3/generation-runs/${encodeURIComponent(runId)}/artifacts`,
            );
            artifacts = arts.items
              .filter(a => !a.removed && a.content_url)
              .map(a => ({
                id: a.id,
                content_url: a.content_url as string,
                thumbnail_url: (a.thumbnail_url || a.content_url) as string,
              }));
          }
          updates[runId] = {run, artifacts};
        } catch {
          // Ignore deleted or missing historical runs.
        }
      }
      if (!canceled && Object.keys(updates).length > 0) {
        setRunPreviews(prev => ({...prev, ...updates}));
      }
    };
    void fetchRuns();
    const hasActive = allRunIds.some(id => {
      const state = runPreviews[id]?.run.state;
      return !state || !["completed", "failed", "canceled", "remote_missing"].includes(state);
    });
    if (!hasActive) return () => {
      canceled = true;
    };
    const timer = window.setInterval(() => void fetchRuns(), 3000);
    return () => {
      canceled = true;
      window.clearInterval(timer);
    };
  }, [allRunIds, remoteEnabled, runPreviews]);

  const activeModel = detail?.settings.model_profile || "anima_turbo_v1_1";
  const compatibleTargets = useMemo(
    () => targets.filter(t => t.compatible_model_profiles.includes(activeModel) && t.availability !== "disabled"),
    [targets, activeModel],
  );
  const activeTarget = useMemo(() => {
    const savedRemote = detail?.settings.remote_profile_id;
    const savedWorkflow = detail?.settings.workflow_profile_id;
    return (
      compatibleTargets.find(t => t.remote_profile_id === savedRemote && t.workflow_profile_id === savedWorkflow)
      || compatibleTargets.find(t => t.availability === "ready")
      || compatibleTargets[0]
      || null
    );
  }, [compatibleTargets, detail?.settings.remote_profile_id, detail?.settings.workflow_profile_id]);

  async function handleFileUpload(file: File | null) {
    if (!file) return;
    try {
      const content = await file.text();
      setImportText(content);
      if (!importTitle.trim()) {
        setImportTitle(file.name.replace(/\.[^.]+$/, ""));
      }
      setNotice(`已载入文件「${file.name}」（共 ${content.length.toLocaleString()} 字）。`);
    } catch {
      setError("读取文本文件失败，请确认文件为 UTF-8 文本格式。");
    }
  }

  async function handleCreateProject() {
    if (!importText.trim() || busy) return;
    setBusy("正在导入并智能分章…");
    setError("");
    setNotice("");
    try {
      const created = await apiRequest<NovelProjectDetail>("/api/v3/novels", {
        method: "POST",
        body: JSON.stringify({
          title: importTitle.trim(),
          source_text: importText,
          settings: {
            density: importDensity,
            focus_hint: importFocus.trim(),
            model_profile: importModel,
            prompt_mode: "creative",
            batch_size: 1,
          },
        }),
      });
      setDetail(created);
      setActiveId(created.id);
      setCreatingNew(false);
      setImportTitle("");
      setImportText("");
      await loadProjects(false);
      setNotice(`导入成功！已自动拆分为 ${created.total_chunks} 个分块，可勾选章节后点击「开始提取高光场景」。`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleDeleteProject(projectId: string) {
    if (busy) return;
    setBusy("正在删除项目…");
    setError("");
    try {
      await apiRequest(`/api/v3/novels/${encodeURIComponent(projectId)}`, {method: "DELETE"});
      const next = projects.filter(p => p.id !== projectId);
      setProjects(next);
      if (activeId === projectId) {
        if (next.length > 0) {
          setActiveId(next[0].id);
        } else {
          setActiveId(null);
          setDetail(null);
          setCreatingNew(true);
        }
      }
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function updateSettings(patch: Partial<NovelProjectSettings>) {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelProjectDetail>(`/api/v3/novels/${encodeURIComponent(detail.id)}`, {
        method: "PUT",
        body: JSON.stringify({settings: patch}),
      });
      setDetail(updated);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function updateChunkSelection(selectedIds: string[]) {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/chunks/selection`,
        {method: "PUT", body: JSON.stringify({selected_chunk_ids: selectedIds})},
      );
      setDetail(updated);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function startExtraction(options: {chunkIds?: string[]; rerunDone?: boolean} = {}) {
    if (!detail) return;
    setError("");
    setNotice("");
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/extract`,
        {
          method: "POST",
          body: JSON.stringify({
            density: detail.settings.density || "highlights",
            focus_hint: detail.settings.focus_hint || "",
            ...(options.chunkIds ? {chunk_ids: options.chunkIds} : {}),
            rerun_done: Boolean(options.rerunDone),
          }),
        },
      );
      setDetail(updated);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function cancelExtraction() {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelProjectDetail>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/cancel`,
        {method: "POST", body: "{}"},
      );
      setDetail(updated);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function addCharacter() {
    if (!detail || !newCharName.trim()) return;
    try {
      await apiRequest(`/api/v3/novels/${encodeURIComponent(detail.id)}/characters`, {
        method: "POST",
        body: JSON.stringify({
          name: newCharName.trim(),
          appearance: newCharAppearance.trim(),
          danbooru_tag: newCharTag.trim(),
        }),
      });
      setNewCharName("");
      setNewCharAppearance("");
      setNewCharTag("");
      await loadDetail(detail.id);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function saveCharacter(char: NovelCharacter, patch: Partial<NovelCharacter>) {
    if (!detail) return;
    const merged = {...char, ...patch};
    try {
      await apiRequest(`/api/v3/novels/${encodeURIComponent(detail.id)}/characters/${encodeURIComponent(char.id)}`, {
        method: "PUT",
        body: JSON.stringify({
          name: merged.name,
          aliases: merged.aliases,
          appearance: merged.appearance,
          danbooru_tag: merged.danbooru_tag,
          notes: merged.notes,
        }),
      });
      await loadDetail(detail.id);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function deleteCharacter(charId: string) {
    if (!detail) return;
    try {
      await apiRequest(`/api/v3/novels/${encodeURIComponent(detail.id)}/characters/${encodeURIComponent(charId)}`, {
        method: "DELETE",
      });
      await loadDetail(detail.id);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function patchScene(sceneId: string, patch: Partial<NovelScene>) {
    if (!detail) return;
    try {
      const updated = await apiRequest<NovelScene>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(sceneId)}`,
        {method: "PUT", body: JSON.stringify(patch)},
      );
      setDetail(prev => (prev ? {...prev, scenes: prev.scenes.map(s => (s.id === sceneId ? updated : s))} : prev));
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function deleteScene(sceneId: string) {
    if (!detail) return;
    try {
      await apiRequest(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(sceneId)}`,
        {method: "DELETE"},
      );
      setDetail(prev => (prev ? {...prev, scenes: prev.scenes.filter(s => s.id !== sceneId), scene_count: Math.max(0, prev.scene_count - 1)} : prev));
      setSelectedSceneIds(prev => {
        const next = new Set(prev);
        next.delete(sceneId);
        return next;
      });
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function convertScenePrompt(sceneId: string) {
    if (!detail || sceneBusyId) return;
    setSceneBusyId(sceneId);
    setError("");
    try {
      const updated = await apiRequest<NovelScene>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(sceneId)}/prompt`,
        {method: "POST", body: JSON.stringify({mode: detail.settings.prompt_mode || "creative"})},
      );
      setDetail(prev => (prev ? {...prev, scenes: prev.scenes.map(s => (s.id === sceneId ? updated : s))} : prev));
      setNotice(`已生成场景「${updated.title}」的英文提示词。`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSceneBusyId(null);
    }
  }

  async function sendToWorkbench(scene: NovelScene, forceNew = false) {
    if (!detail || sceneBusyId) return;
    setSceneBusyId(scene.id);
    setError("");
    try {
      const res = await apiRequest<{workspace: {id: string}; scene: NovelScene}>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/${encodeURIComponent(scene.id)}/workspace`,
        {method: "POST", body: JSON.stringify({auto_convert: true, force_new: forceNew})},
      );
      setDetail(prev => (prev ? {...prev, scenes: prev.scenes.map(s => (s.id === scene.id ? res.scene : s))} : prev));
      navigate(`/workbench?workspace=${encodeURIComponent(res.workspace.id)}`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSceneBusyId(null);
    }
  }

  async function handleBatchPrompt() {
    if (!detail || !selectedSceneIds.size || busy) return;
    setBusy(`正在批量转换 ${selectedSceneIds.size} 个场景的英文提示词…`);
    setError("");
    setNotice("");
    try {
      const res = await apiRequest<{updated: NovelScene[]; failed: {scene_id: string; error: string}[]}>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/batch-prompt`,
        {
          method: "POST",
          body: JSON.stringify({
            scene_ids: [...selectedSceneIds],
            mode: detail.settings.prompt_mode || "creative",
            overwrite: false,
          }),
        },
      );
      await loadDetail(detail.id);
      setNotice(
        res.failed.length
          ? `批量转提示词完成：成功 ${res.updated.length} 个，失败 ${res.failed.length} 个。`
          : `已成功为 ${res.updated.length} 个场景生成英文提示词。`,
      );
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleBatchGenerate() {
    if (!detail || !selectedSceneIds.size || busy) return;
    if (!activeTarget) {
      setError("请先在设置页连接云端/本地生图环境，并在「统一视觉与出图设置」中选择可用的工作流。");
      return;
    }
    setBusy(`正在为 ${selectedSceneIds.size} 个场景转词并提交生图队列…`);
    setError("");
    setNotice("");
    try {
      const res = await apiRequest<{submitted: {scene_id: string; run_id: string}[]; failed: {scene_id: string; error: string}[]}>(
        `/api/v3/novels/${encodeURIComponent(detail.id)}/scenes/batch-generate`,
        {
          method: "POST",
          body: JSON.stringify({
            scene_ids: [...selectedSceneIds],
            remote_profile_id: activeTarget.remote_profile_id,
            workflow_profile_id: activeTarget.workflow_profile_id,
            batch_size: detail.settings.batch_size || 1,
          }),
        },
      );
      await loadDetail(detail.id);
      setNotice(
        res.failed.length
          ? `已提交 ${res.submitted.length} 个生图任务，失败 ${res.failed.length} 个（${res.failed[0].error}）。`
          : `已成功提交 ${res.submitted.length} 个场景到生图队列，出图完成后将自动显示在卡片下方。`,
      );
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy("");
    }
  }

  const visibleScenes = useMemo(() => {
    if (!detail) return [];
    return detail.scenes.filter(scene => {
      if (filter === "score4") return scene.score >= 4;
      if (filter === "score5") return scene.score >= 5;
      if (filter === "prompted") return Boolean(scene.positive_prompt.trim());
      if (filter === "pinned") return scene.pinned;
      return true;
    });
  }, [detail, filter]);

  const running = Boolean(detail && (detail.is_running || detail.status === "running"));
  const progressPct = detail && detail.selected_chunks > 0
    ? Math.min(100, Math.round((detail.done_chunks / detail.selected_chunks) * 100))
    : 0;

  return (
    <div className="novel-studio">
      <aside className="novel-sidebar" aria-label="小说项目列表">
        <div className="novel-sidebar__head">
          <h2>小说拆景</h2>
          <button
            type="button"
            className="novel-btn novel-btn--sm novel-btn--primary"
            onClick={() => {
              setCreatingNew(true);
              setError("");
              setNotice("");
            }}
          >
            <Plus size={14} /> 新建
          </button>
        </div>
        <div className="novel-project-list">
          {projects.length === 0 ? (
            <small style={{color: "var(--muted)", padding: "8px 4px"}}>暂无项目，粘贴或导入小说章节即可开始。</small>
          ) : (
            projects.map(project => (
              <div
                key={project.id}
                className={`novel-project-item${!creatingNew && activeId === project.id ? " is-active" : ""}`}
                onClick={() => {
                  setCreatingNew(false);
                  setActiveId(project.id);
                  setError("");
                  setNotice("");
                }}
              >
                <div className="novel-project-item__meta">
                  <strong>{project.title}</strong>
                  <small>
                    {(project.char_count / 1000).toFixed(1)}k 字 · {project.scene_count} 场景
                  </small>
                </div>
                <button
                  type="button"
                  className="novel-icon-btn"
                  aria-label={`删除项目 ${project.title}`}
                  title="删除项目"
                  onClick={event => {
                    event.stopPropagation();
                    void handleDeleteProject(project.id);
                  }}
                >
                  <Trash size={14} />
                </button>
              </div>
            ))
          )}
        </div>
      </aside>

      <section className="novel-main">
        {error && (
          <div role="alert" className="novel-alert">
            <span>{error}</span>
            <button type="button" className="novel-btn novel-btn--sm" onClick={() => setError("")}>
              关闭
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="novel-notice">
            {notice}
          </div>
        )}

        {creatingNew || !detail ? (
          <div className="novel-card">
            <div className="novel-import__header">
              <div>
                <span className="eyebrow">NOVEL TO SCENE STUDIO</span>
                <h1>导入小说章节，自动提取高光场景</h1>
                <p>支持十万字级文本自动分章切块；主动过滤过渡流水账，提取自包含中文视觉脚本，再一键转 Anima 提示词或带入工作台精修。</p>
              </div>
            </div>

            <div className="novel-field-row">
              <label className="novel-field">
                <span>项目名称（可选）</span>
                <input
                  value={importTitle}
                  onChange={e => setImportTitle(e.target.value)}
                  placeholder="留空则自动使用第一章标题"
                />
              </label>
              <label className="novel-field">
                <span>提取密度</span>
                <select
                  value={importDensity}
                  onChange={e => setImportDensity(e.target.value as "highlights" | "standard" | "detailed")}
                >
                  <option value="highlights">精选高光（每块 0–2 个，强力跳过水戏）</option>
                  <option value="standard">标准分镜（每块 1–3 个）</option>
                  <option value="detailed">细粒度分镜（每块 2–5 个）</option>
                </select>
              </label>
              <label className="novel-field">
                <span>目标生图模型</span>
                <select value={importModel} onChange={e => setImportModel(e.target.value)}>
                  {animaModels.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.display_name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="novel-field">
              <span>提取侧重偏好（可选）</span>
              <input
                value={importFocus}
                onChange={e => setImportFocus(e.target.value)}
                placeholder="例如：偏人物特写与情绪张力 / 重点保留双人互动镜头 / 偏宏大奇幻场景"
              />
            </label>

            <div className="novel-upload-bar">
              <label className="novel-upload-label">
                <UploadSimple size={15} />
                <span>选择 .txt 小说文件导入</span>
                <input
                  type="file"
                  accept=".txt,.md,text/plain"
                  onChange={e => void handleFileUpload(e.target.files?.[0] || null)}
                />
              </label>
              <small style={{color: "var(--muted)"}}>
                当前字数：{importText.length.toLocaleString()} 字（支持最高 300,000 字）
              </small>
            </div>

            <label className="novel-field">
              <span>小说正文（可直接粘贴一章或多章内容）</span>
              <textarea
                rows={12}
                value={importText}
                onChange={e => setImportText(e.target.value)}
                placeholder="将小说正文粘贴到这里，系统会自动识别章节并按约 3,800 字/块进行段落切分，之后你可以勾选只提取其中某些章节…"
              />
            </label>

            <div className="novel-actions">
              <button
                type="button"
                className="novel-btn novel-btn--primary"
                disabled={!importText.trim() || Boolean(busy)}
                onClick={() => void handleCreateProject()}
              >
                <BookOpenText size={16} />
                {busy || "导入并智能分章"}
              </button>
              {projects.length > 0 && (
                <button type="button" className="novel-btn" onClick={() => setCreatingNew(false)}>
                  返回已有项目
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Project header & extraction controls */}
            <div className="novel-card">
              <div className="novel-import__header">
                <div>
                  <span className="eyebrow">
                    {(detail.char_count / 1000).toFixed(1)}k 字 · {detail.total_chunks} 个分块 · {detail.character_count} 个角色 · {detail.scene_count} 个场景
                  </span>
                  <h1>{detail.title}</h1>
                </div>
                <div className="novel-actions">
                  {running ? (
                    <button type="button" className="novel-btn novel-btn--danger" onClick={() => void cancelExtraction()}>
                      <Stop size={15} /> 停止提取
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="novel-btn novel-btn--primary"
                        disabled={Boolean(busy) || detail.selected_chunks === 0}
                        onClick={() => void startExtraction({rerunDone: false})}
                      >
                        <Play size={15} />
                        {detail.done_chunks > 0 ? "继续提取未完成分块" : "开始提取高光场景"}
                      </button>
                      {detail.done_chunks > 0 && (
                        <button
                          type="button"
                          className="novel-btn"
                          disabled={Boolean(busy) || detail.selected_chunks === 0}
                          onClick={() => void startExtraction({rerunDone: true})}
                        >
                          重新提取所选分块
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              <div className="novel-field-row">
                <label className="novel-field">
                  <span>提取密度</span>
                  <select
                    disabled={running}
                    value={detail.settings.density || "highlights"}
                    onChange={e => void updateSettings({density: e.target.value as "highlights" | "standard" | "detailed"})}
                  >
                    <option value="highlights">精选高光（0–2 / 块，跳过水戏）</option>
                    <option value="standard">标准分镜（1–3 / 块）</option>
                    <option value="detailed">细粒度分镜（2–5 / 块）</option>
                  </select>
                </label>
                <label className="novel-field">
                  <span>提取侧重偏好（留空不限）</span>
                  <input
                    disabled={running}
                    defaultValue={detail.settings.focus_hint || ""}
                    key={`${detail.id}-focus-${detail.settings.focus_hint || ""}`}
                    onBlur={e => {
                      if (e.target.value.trim() !== (detail.settings.focus_hint || "")) {
                        void updateSettings({focus_hint: e.target.value.trim()});
                      }
                    }}
                    placeholder="如：偏人物情绪特写 / 偏场景氛围"
                  />
                </label>
              </div>

              {(running || detail.progress_message) && (
                <div className="novel-progress-banner" role="status">
                  <div style={{display: "flex", justifyContent: "space-between", gap: 8}}>
                    <span>{detail.progress_message || "处理中…"}</span>
                    <span>
                      {detail.done_chunks}/{detail.selected_chunks} 块 ({progressPct}%)
                    </span>
                  </div>
                  <div className="novel-progress-bar">
                    <div className="novel-progress-bar__fill" style={{width: `${progressPct}%`}} />
                  </div>
                </div>
              )}
            </div>

            {/* Collapsible: Chunks & Chapter selection */}
            <details className="novel-collapsible" open={detail.scene_count === 0}>
              <summary>
                <span>
                  章节分块勾选（已选 {detail.selected_chunks}/{detail.total_chunks} 块 · 已完成 {detail.done_chunks} · 失败 {detail.failed_chunks}）
                </span>
              </summary>
              <div className="novel-collapsible__body">
                <div className="novel-actions">
                  <button
                    type="button"
                    className="novel-btn novel-btn--sm"
                    disabled={running}
                    onClick={() => void updateChunkSelection(detail.chunks.map(c => c.id))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="novel-btn novel-btn--sm"
                    disabled={running}
                    onClick={() => void updateChunkSelection([])}
                  >
                    全不选
                  </button>
                  <button
                    type="button"
                    className="novel-btn novel-btn--sm"
                    disabled={running}
                    onClick={() => void updateChunkSelection(detail.chunks.filter(c => c.status !== "done").map(c => c.id))}
                  >
                    只选未完成
                  </button>
                </div>
                <div className="novel-chunk-grid">
                  {detail.chunks.map(chunk => (
                    <div key={chunk.id} className="novel-chunk-item" title={chunk.error_message || chunk.chapter_title}>
                      <label>
                        <input
                          type="checkbox"
                          disabled={running}
                          checked={chunk.selected}
                          onChange={e => {
                            const currentIds = new Set(detail.chunks.filter(c => c.selected).map(c => c.id));
                            if (e.target.checked) currentIds.add(chunk.id);
                            else currentIds.delete(chunk.id);
                            void updateChunkSelection([...currentIds]);
                          }}
                        />
                        <span className="novel-chunk-item__title">
                          {chunk.chapter_title} ({chunk.char_count}字)
                        </span>
                      </label>
                      <span className={`novel-badge novel-badge--${chunk.status}`}>
                        {STATUS_LABELS[chunk.status] || chunk.status}
                      </span>
                      {chunk.status === "failed" && !running && (
                        <button
                          type="button"
                          className="novel-btn novel-btn--sm"
                          onClick={() => void startExtraction({chunkIds: [chunk.id], rerunDone: true})}
                        >
                          重试
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </details>

            {/* Collapsible: Lightweight Character Cards */}
            <details className="novel-collapsible">
              <summary>
                <span>轻量角色卡（{detail.characters.length} 个 · 兼容 IP 同人 Tag 与原创外貌）</span>
              </summary>
              <div className="novel-collapsible__body">
                <div className="novel-field-row">
                  <label className="novel-field">
                    <span>新增角色名</span>
                    <input value={newCharName} onChange={e => setNewCharName(e.target.value)} placeholder="如：林月 / 荧" />
                  </label>
                  <label className="novel-field">
                    <span>主要外貌特征</span>
                    <input
                      value={newCharAppearance}
                      onChange={e => setNewCharAppearance(e.target.value)}
                      placeholder="如：银白长发、红瞳、黑色风衣"
                    />
                  </label>
                  <label className="novel-field">
                    <span>IP 同人英文 Tag（可选）</span>
                    <input
                      value={newCharTag}
                      onChange={e => setNewCharTag(e.target.value)}
                      placeholder="如：lumine (genshin impact)"
                    />
                  </label>
                  <div style={{display: "flex", alignItems: "flex-end"}}>
                    <button
                      type="button"
                      className="novel-btn"
                      disabled={!newCharName.trim()}
                      onClick={() => void addCharacter()}
                    >
                      <Plus size={14} /> 添加角色
                    </button>
                  </div>
                </div>
                {detail.characters.length > 0 && (
                  <div className="novel-char-grid">
                    {detail.characters.map(char => (
                      <div key={char.id} className="novel-char-card">
                        <div className="novel-char-card__head">
                          <strong>
                            {char.name}
                            {char.aliases.length > 0 && (
                              <small style={{color: "var(--muted)", fontWeight: 400}}> ({char.aliases.join("/")})</small>
                            )}
                          </strong>
                          <button
                            type="button"
                            className="novel-icon-btn"
                            title="删除角色"
                            onClick={() => void deleteCharacter(char.id)}
                          >
                            <Trash size={14} />
                          </button>
                        </div>
                        <label className="novel-field">
                          <span>主要外貌</span>
                          <input
                            defaultValue={char.appearance}
                            key={`${char.id}-app-${char.appearance}`}
                            onBlur={e => {
                              if (e.target.value.trim() !== char.appearance) {
                                void saveCharacter(char, {appearance: e.target.value.trim()});
                              }
                            }}
                          />
                        </label>
                        <label className="novel-field">
                          <span>同人角色 Tag（转提示词自动保留）</span>
                          <input
                            defaultValue={char.danbooru_tag}
                            key={`${char.id}-tag-${char.danbooru_tag}`}
                            placeholder="原创角色可留空"
                            onBlur={e => {
                              if (e.target.value.trim() !== char.danbooru_tag) {
                                void saveCharacter(char, {danbooru_tag: e.target.value.trim()});
                              }
                            }}
                          />
                        </label>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>

            {/* Collapsible: Unified Visual Style & Batch Generation Settings */}
            <details className="novel-collapsible">
              <summary>
                <span>统一画风、画师串与批量生图设置</span>
              </summary>
              <div className="novel-collapsible__body">
                <div className="novel-field-row">
                  <label className="novel-field">
                    <span>目标模型</span>
                    <select
                      value={activeModel}
                      onChange={e => void updateSettings({model_profile: e.target.value})}
                    >
                      {animaModels.map(m => (
                        <option key={m.id} value={m.id}>
                          {m.display_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="novel-field">
                    <span>转提示词模式</span>
                    <select
                      value={detail.settings.prompt_mode || "creative"}
                      onChange={e => void updateSettings({prompt_mode: e.target.value as "creative" | "faithful"})}
                    >
                      <option value="creative">导演扩写（推荐，画面细节更丰满）</option>
                      <option value="faithful">忠实转译（严格按中文描述翻译）</option>
                    </select>
                  </label>
                  <label className="novel-field">
                    <span>统一画师串预设（可选）</span>
                    <select
                      value={detail.settings.artist_preset?.id || ""}
                      onChange={e => {
                        const preset = artistPresets.find(p => p.id === e.target.value) || null;
                        void updateSettings({artist_preset: preset ? {...preset} : null});
                      }}
                    >
                      <option value="">不使用画师串预设</option>
                      {artistPresets.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="novel-field">
                    <span>每场景批量出图张数</span>
                    <input
                      type="number"
                      min={1}
                      max={12}
                      value={detail.settings.batch_size || 1}
                      onChange={e => void updateSettings({batch_size: Math.max(1, Math.min(12, Number(e.target.value) || 1))})}
                    />
                  </label>
                </div>
                <div className="novel-field-row">
                  <label className="novel-field">
                    <span>整体画风补充（可选，转提示词时自动融合）</span>
                    <input
                      defaultValue={detail.settings.style_note || ""}
                      key={`${detail.id}-style-${detail.settings.style_note || ""}`}
                      onBlur={e => {
                        if (e.target.value.trim() !== (detail.settings.style_note || "")) {
                          void updateSettings({style_note: e.target.value.trim()});
                        }
                      }}
                      placeholder="例如：清透二次元电影厚涂，细腻光影质感"
                    />
                  </label>
                  {remoteEnabled && (
                    <label className="novel-field">
                      <span>批量生图目标（环境 · 工作流）</span>
                      <select
                        value={activeTarget ? `${activeTarget.remote_profile_id}::${activeTarget.workflow_profile_id}` : ""}
                        onChange={e => {
                          const [remoteId, workflowId] = e.target.value.split("::");
                          if (remoteId && workflowId) {
                            void updateSettings({remote_profile_id: remoteId, workflow_profile_id: workflowId});
                          }
                        }}
                      >
                        {compatibleTargets.length === 0 ? (
                          <option value="">暂无匹配该模型的生图工作流</option>
                        ) : (
                          compatibleTargets.map(t => (
                            <option
                              key={`${t.remote_profile_id}::${t.workflow_profile_id}`}
                              value={`${t.remote_profile_id}::${t.workflow_profile_id}`}
                            >
                              {t.remote_display_name} · {t.workflow_display_name}
                            </option>
                          ))
                        )}
                      </select>
                    </label>
                  )}
                </div>
              </div>
            </details>

            {/* Scene Filter & Batch Actions Toolbar */}
            <div className="novel-toolbar">
              <div className="novel-filter-pills" role="group" aria-label="筛选场景">
                {(
                  [
                    ["all", `全部 (${detail.scenes.length})`],
                    ["score4", `★4+ 推荐 (${detail.scenes.filter(s => s.score >= 4).length})`],
                    ["score5", `★5 高光 (${detail.scenes.filter(s => s.score >= 5).length})`],
                    ["prompted", `已转词 (${detail.scenes.filter(s => s.positive_prompt.trim()).length})`],
                    ["pinned", `已收藏 (${detail.scenes.filter(s => s.pinned).length})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`novel-pill${filter === key ? " is-active" : ""}`}
                    onClick={() => setFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="novel-actions">
                <label style={{display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer"}}>
                  <input
                    type="checkbox"
                    checked={visibleScenes.length > 0 && visibleScenes.every(s => selectedSceneIds.has(s.id))}
                    onChange={e => {
                      if (e.target.checked) setSelectedSceneIds(new Set(visibleScenes.map(s => s.id)));
                      else setSelectedSceneIds(new Set());
                    }}
                  />
                  全选当前 ({selectedSceneIds.size})
                </label>
                <button
                  type="button"
                  className="novel-btn novel-btn--sm"
                  disabled={!selectedSceneIds.size || Boolean(busy)}
                  onClick={() => void handleBatchPrompt()}
                >
                  <Sparkle size={14} /> 批量转英文提示词
                </button>
                <button
                  type="button"
                  className="novel-btn novel-btn--sm novel-btn--primary"
                  disabled={!selectedSceneIds.size || Boolean(busy) || !remoteEnabled || !activeTarget}
                  title={!remoteEnabled ? "请先在设置页连接生图环境" : !activeTarget ? "当前模型暂无可用生图工作流" : "未转提示词的场景将自动先转词，再排队提交生图"}
                  onClick={() => void handleBatchGenerate()}
                >
                  <ImageSquare size={14} /> {busy || "批量自动生图"}
                </button>
              </div>
            </div>

            {/* Scene Cards Stream */}
            {visibleScenes.length === 0 ? (
              <div className="novel-empty">
                {detail.scenes.length === 0
                  ? "还没有提取出场景。勾选上方章节后，点击「开始提取高光场景」即可自动筛选出值得生图的画面。"
                  : "当前筛选条件下没有匹配的场景，可切换上方筛选标签查看。"}
              </div>
            ) : (
              <div className="novel-scene-list">
                {visibleScenes.map(scene => {
                  const isBusy = sceneBusyId === scene.id;
                  const isChecked = selectedSceneIds.has(scene.id);
                  return (
                    <article key={scene.id} className={`novel-scene-card${isChecked ? " is-selected" : ""}`}>
                      <div className="novel-scene-card__head">
                        <div className="novel-scene-card__title-group">
                          <input
                            type="checkbox"
                            aria-label={`选择场景 ${scene.title}`}
                            checked={isChecked}
                            onChange={e => {
                              setSelectedSceneIds(prev => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(scene.id);
                                else next.delete(scene.id);
                                return next;
                              });
                            }}
                          />
                          <span className="novel-badge novel-badge--star" title={`画面价值 ${scene.score}/5`}>
                            {"★".repeat(scene.score)}
                          </span>
                          <span className="novel-badge">{scene.chapter_title}</span>
                          <input
                            className="novel-scene-card__title-input"
                            aria-label="场景标题"
                            defaultValue={scene.title}
                            key={`${scene.id}-title-${scene.title}`}
                            onBlur={e => {
                              if (e.target.value.trim() && e.target.value.trim() !== scene.title) {
                                void patchScene(scene.id, {title: e.target.value.trim()});
                              }
                            }}
                          />
                        </div>
                        <div className="novel-actions">
                          <select
                            aria-label="建议画幅"
                            style={{height: 28, fontSize: 12, padding: "0 8px", border: "1px solid var(--line)", background: "var(--input-bg)", color: "var(--text)"}}
                            value={scene.aspect}
                            onChange={e => void patchScene(scene.id, {aspect: e.target.value as NovelScene["aspect"]})}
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
                            title={scene.pinned ? "取消收藏" : "收藏该场景"}
                            onClick={() => void patchScene(scene.id, {pinned: !scene.pinned})}
                          >
                            <Star size={16} weight={scene.pinned ? "fill" : "regular"} color={scene.pinned ? "#d69e2e" : undefined} />
                          </button>
                          <button
                            type="button"
                            className="novel-icon-btn"
                            title="删除该场景"
                            onClick={() => void deleteScene(scene.id)}
                          >
                            <Trash size={15} />
                          </button>
                        </div>
                      </div>

                      <div className="novel-scene-card__meta">
                        {scene.characters.length > 0 && (
                          <span>角色：{scene.characters.join("、")}</span>
                        )}
                        {scene.reason && <span>· {scene.reason}</span>}
                      </div>

                      {scene.source_excerpt && (
                        <details className="novel-scene-excerpt">
                          <summary>查看原文片段</summary>
                          <blockquote>{scene.source_excerpt}</blockquote>
                        </details>
                      )}

                      <label className="novel-field">
                        <span>中文画面描述（可直接修改，再点转提示词）</span>
                        <textarea
                          rows={3}
                          defaultValue={scene.visual_description_zh}
                          key={`${scene.id}-zh-${scene.visual_description_zh}`}
                          onBlur={e => {
                            if (e.target.value.trim() && e.target.value.trim() !== scene.visual_description_zh) {
                              void patchScene(scene.id, {visual_description_zh: e.target.value.trim()});
                            }
                          }}
                        />
                      </label>

                      {scene.positive_prompt && (
                        <div className="novel-scene-prompt-box">
                          <div className="novel-scene-prompt-box__head">
                            <strong>英文提示词{scene.prompt_summary ? ` · ${scene.prompt_summary}` : ""}</strong>
                            <button
                              type="button"
                              className="novel-btn novel-btn--sm"
                              onClick={() => {
                                void navigator.clipboard?.writeText(scene.positive_prompt);
                                setNotice(`已复制场景「${scene.title}」的正向英文提示词。`);
                              }}
                            >
                              <Copy size={13} /> 复制正向
                            </button>
                          </div>
                          <label className="novel-field">
                            <textarea
                              rows={3}
                              aria-label="正向英文提示词"
                              defaultValue={scene.positive_prompt}
                              key={`${scene.id}-pos-${scene.positive_prompt}`}
                              onBlur={e => {
                                if (e.target.value !== scene.positive_prompt) {
                                  void patchScene(scene.id, {positive_prompt: e.target.value});
                                }
                              }}
                            />
                          </label>
                          {scene.negative_prompt && (
                            <label className="novel-field">
                              <span>负向提示词</span>
                              <input
                                defaultValue={scene.negative_prompt}
                                key={`${scene.id}-neg-${scene.negative_prompt}`}
                                onBlur={e => {
                                  if (e.target.value !== scene.negative_prompt) {
                                    void patchScene(scene.id, {negative_prompt: e.target.value});
                                  }
                                }}
                              />
                            </label>
                          )}
                        </div>
                      )}

                      <div className="novel-actions">
                        <button
                          type="button"
                          className="novel-btn novel-btn--sm"
                          disabled={isBusy || Boolean(busy)}
                          onClick={() => void convertScenePrompt(scene.id)}
                        >
                          <Sparkle size={14} />
                          {isBusy ? "处理中…" : scene.positive_prompt ? "重新转英文提示词" : "转英文提示词"}
                        </button>
                        <button
                          type="button"
                          className="novel-btn novel-btn--sm novel-btn--primary"
                          disabled={isBusy || Boolean(busy)}
                          onClick={() => void sendToWorkbench(scene, false)}
                        >
                          <ArrowSquareOut size={14} />
                          {scene.workspace_id ? "打开关联工作台精修" : "带入工作台精修"}
                        </button>
                        {scene.workspace_id && (
                          <button
                            type="button"
                            className="novel-btn novel-btn--sm"
                            disabled={isBusy || Boolean(busy)}
                            onClick={() => void sendToWorkbench(scene, true)}
                          >
                            另开新工作台
                          </button>
                        )}
                      </div>

                      {scene.run_ids.length > 0 && (
                        <div className="novel-scene-thumbs">
                          {scene.run_ids.map(runId => {
                            const info = runPreviews[runId];
                            if (!info) {
                              return (
                                <span key={runId} className="novel-badge">
                                  任务 {runId.slice(0, 6)} 查询中…
                                </span>
                              );
                            }
                            if (info.run.state !== "completed" || info.artifacts.length === 0) {
                              return (
                                <span
                                  key={runId}
                                  className={`novel-badge${info.run.state === "failed" ? " novel-badge--failed" : " novel-badge--running"}`}
                                  title={info.run.status_message}
                                >
                                  {info.run.state === "failed" ? "生图失败" : info.run.status_message || info.run.state}
                                </span>
                              );
                            }
                            return info.artifacts.map(art => (
                              <a
                                key={`${runId}-${art.id}`}
                                className="novel-scene-thumb"
                                href={art.content_url}
                                target="_blank"
                                rel="noreferrer"
                                title="点击查看大图"
                              >
                                <img src={art.thumbnail_url} alt={scene.title} loading="lazy" />
                              </a>
                            ));
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
