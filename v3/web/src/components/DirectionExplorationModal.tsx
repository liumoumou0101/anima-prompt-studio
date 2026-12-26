import { useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, apiRequest } from "../lib/api";
import {
  cancelExplorationRun,
  clearExplorationCache,
  computeDraftDimensions,
  expandDirectionBatch,
  EXPLORATION_AXES,
  EXPLORATION_COUNTS,
  EXPLORATION_TONES,
  findFastPreviewCandidate,
  loadExplorationCache,
  pollExplorationRun,
  requestDirectionExploration,
  requestDirectionOutlines,
  saveExplorationCache,
  submitExplorationPreviewRun,
  type AnimaExplorationContext,
  type DirectionRunState,
  type ExplorationAxis,
  type ExplorationCount,
  type ExplorationDirection,
  type ExplorationFamily,
  type ExplorationTone,
} from "../lib/directionExploration";
import type { GenerationTarget, GenerationTargetListResponse, WorkbenchGenerationSettings } from "../lib/types";
import "./directionExploration.css";

type FilterMode = "all" | "starred" | "done" | "undone";
type ViewMode = "auto" | "detail" | "matrix";

export interface DirectionExplorationModalProps {
  open: boolean;
  family: ExplorationFamily;
  familyLabel: string;
  scopeKey?: string;
  initialSourceText: string;
  currentPositive: string;
  currentNegative: string;
  currentModelProfile: string;
  currentModelLabel: string;
  stylePreset?: string | null;
  layoutPreset?: string | null;
  palettePreset?: string | null;
  animaContext?: AnimaExplorationContext | null;
  allTargets: GenerationTarget[];
  currentTarget: GenerationTarget | null;
  preferredEnvironmentId?: string | null;
  baseSettings: Partial<WorkbenchGenerationSettings>;
  projectName: string;
  loraSelection?: Array<Record<string, unknown>>;
  canGenerate: boolean;
  cannotGenerateReason?: string;
  onClose: () => void;
  onAdopt: (direction: ExplorationDirection) => void;
  onAdoptAndRefine: (direction: ExplorationDirection) => void;
}

const PLAN_CHUNK_SIZE = 10;
const EXPAND_BATCH_SIZE = 4;
const EXPAND_CONCURRENCY = 2;

function formatExploreError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiClientError) {
    const rawErrors = (caught.details as { errors?: Array<{ location?: unknown[]; message?: string }> } | undefined)?.errors;
    if (Array.isArray(rawErrors) && rawErrors.length > 0) {
      const detail = rawErrors
        .slice(0, 2)
        .map((e) => {
          const loc = Array.isArray(e.location) ? e.location.join(".") : "";
          return loc ? `${loc}: ${e.message || ""}` : e.message || "";
        })
        .filter(Boolean)
        .join("；");
      if (detail) return `${caught.message}（${detail}）`;
    }
    return caught.message || fallback;
  }
  return caught instanceof Error ? caught.message : fallback;
}

export function DirectionExplorationModal({
  open,
  family,
  familyLabel,
  scopeKey,
  initialSourceText,
  currentPositive,
  currentNegative,
  currentModelProfile,
  currentModelLabel,
  stylePreset,
  layoutPreset,
  palettePreset,
  animaContext,
  allTargets,
  currentTarget,
  preferredEnvironmentId,
  baseSettings,
  projectName,
  loraSelection,
  canGenerate,
  cannotGenerateReason,
  onClose,
  onAdopt,
  onAdoptAndRefine,
}: DirectionExplorationModalProps) {
  const cacheScopeId = `${family}:${scopeKey?.trim() || ""}`;
  const initialCache = useMemo(() => loadExplorationCache(family, scopeKey), [family, scopeKey]);

  const [seedText, setSeedText] = useState(initialCache?.seedText || initialSourceText);
  const [cachedBasePositive, setCachedBasePositive] = useState(initialCache?.basePositive || "");
  const [axis, setAxis] = useState<ExplorationAxis>(initialCache?.axis || "auto");
  const [tone, setTone] = useState<ExplorationTone | null>(initialCache?.tone ?? null);
  const [directionHint, setDirectionHint] = useState(initialCache?.directionHint || "");
  const [count, setCount] = useState<ExplorationCount>(initialCache?.count || 3);
  const [loading, setLoading] = useState(false);
  const [planProgress, setPlanProgress] = useState<{ stage: string; done: number; total: number } | null>(null);
  const [error, setError] = useState("");
  const [directions, setDirections] = useState<ExplorationDirection[]>(initialCache?.directions || []);
  const [selectedIds, setSelectedIds] = useState<string[]>(initialCache?.selectedIds || []);
  const [starredIds, setStarredIds] = useState<string[]>(initialCache?.starredIds || []);
  const [runStates, setRunStates] = useState<Record<string, DirectionRunState>>(initialCache?.runStates || {});
  const [expandedPromptIds, setExpandedPromptIds] = useState<Record<string, boolean>>({});
  const [useFastPreview, setUseFastPreview] = useState(initialCache?.useFastPreview || false);
  const [useDraftRes, setUseDraftRes] = useState(initialCache?.useDraftRes || false);
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("auto");
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ current: number; completed: number; total: number } | null>(null);
  const [extraTargets, setExtraTargets] = useState<GenerationTarget[]>([]);
  const [lightboxDirId, setLightboxDirId] = useState<string | null>(null);

  const exploreAbortRef = useRef<AbortController | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const activeRunIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const prevCacheScopeRef = useRef(cacheScopeId);
  const seedDirtyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exploreAbortRef.current?.abort();
      batchAbortRef.current?.abort();
    };
  }, []);

  // Reload isolated cache when switching workspace / model family
  useEffect(() => {
    if (prevCacheScopeRef.current === cacheScopeId) return;
    prevCacheScopeRef.current = cacheScopeId;
    seedDirtyRef.current = false;
    const cached = loadExplorationCache(family, scopeKey);
    setSeedText(cached?.seedText || initialSourceText);
    setCachedBasePositive(cached?.basePositive || "");
    setAxis(cached?.axis || "auto");
    setTone(cached?.tone ?? null);
    setDirectionHint(cached?.directionHint || "");
    setCount(cached?.count || 3);
    setDirections(cached?.directions || []);
    setSelectedIds(cached?.selectedIds || []);
    setStarredIds(cached?.starredIds || []);
    setRunStates(cached?.runStates || {});
    setExpandedPromptIds({});
    setUseFastPreview(cached?.useFastPreview || false);
    setUseDraftRes(cached?.useDraftRes || false);
    setFilterMode("all");
    setLightboxDirId(null);
    setError("");
  }, [cacheScopeId, family, scopeKey, initialSourceText]);

  // Keep seedText synced with latest workbench prompt when no cached directions exist and user hasn't manually edited seedText
  useEffect(() => {
    if (open) {
      if (directions.length === 0 && !seedDirtyRef.current) {
        setSeedText(initialSourceText);
      }
      setError("");
    }
  }, [open, initialSourceText, directions.length]);

  // Persist exploration state per workbench family + workspace scope so closing modal never loses explored routes/images
  useEffect(() => {
    if (!directions.length) return;
    saveExplorationCache(
      family,
      {
        seedText,
        basePositive: cachedBasePositive,
        axis,
        tone,
        directionHint,
        count,
        directions,
        selectedIds,
        starredIds,
        runStates,
        useFastPreview,
        useDraftRes,
        updatedAt: Date.now(),
      },
      scopeKey,
    );
  }, [family, scopeKey, seedText, cachedBasePositive, axis, tone, directionHint, count, directions, selectedIds, starredIds, runStates, useFastPreview, useDraftRes]);

  const mergedTargets = useMemo(
    () => (extraTargets.length ? [...allTargets, ...extraTargets] : allTargets),
    [allTargets, extraTargets],
  );

  const fastCandidate = useMemo(
    () => findFastPreviewCandidate(family, mergedTargets, preferredEnvironmentId || currentTarget?.remote_profile_id),
    [family, mergedTargets, preferredEnvironmentId, currentTarget?.remote_profile_id],
  );

  // If the host workbench only fetched targets for the currently selected model (e.g., Krea 2 Raw),
  // lazily load all generation-targets once when opening so same-family Turbo fast preview is discovered.
  useEffect(() => {
    if (!open || family === "moss" || fastCandidate || extraTargets.length > 0) return;
    let canceled = false;
    void apiRequest<GenerationTargetListResponse>("/api/v3/generation-targets")
      .then((res) => {
        if (!canceled && Array.isArray(res?.items) && res.items.length > 0) {
          setExtraTargets(res.items);
        }
      })
      .catch(() => undefined);
    return () => {
      canceled = true;
    };
  }, [open, family, fastCandidate, extraTargets.length]);

  const draftDims = useMemo(
    () => computeDraftDimensions(baseSettings.width as number | undefined, baseSettings.height as number | undefined, 768),
    [baseSettings.width, baseSettings.height],
  );

  useEffect(() => {
    if (!fastCandidate && useFastPreview) {
      setUseFastPreview(false);
    }
  }, [fastCandidate, useFastPreview]);

  // Completed image list for lightbox keyboard navigation
  const completedDirections = useMemo(
    () => directions.filter((d) => Boolean(runStates[d.id]?.imageUrl)),
    [directions, runStates],
  );

  useEffect(() => {
    if (!lightboxDirId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLightboxDirId(null);
        return;
      }
      if (!completedDirections.length) return;
      const idx = completedDirections.findIndex((d) => d.id === lightboxDirId);
      if (idx === -1) return;
      if (e.key === "ArrowLeft" && idx > 0) {
        e.preventDefault();
        setLightboxDirId(completedDirections[idx - 1].id);
      } else if (e.key === "ArrowRight" && idx < completedDirections.length - 1) {
        e.preventDefault();
        setLightboxDirId(completedDirections[idx + 1].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxDirId, completedDirections]);

  if (!open) return null;

  const isMatrixView = viewMode === "matrix" || (viewMode === "auto" && directions.length >= 8);
  const promptDrifted = Boolean(
    directions.length > 0 &&
      cachedBasePositive.trim() &&
      currentPositive.trim() &&
      cachedBasePositive.trim() !== currentPositive.trim(),
  );

  async function handleExplore(overrideSeedText?: string) {
    if (loading || batchRunning) return;
    const effectiveSeed = overrideSeedText !== undefined ? overrideSeedText : seedText;
    const controller = new AbortController();
    exploreAbortRef.current = controller;
    setLoading(true);
    setError("");
    setFilterMode("all");
    setStarredIds([]);
    setRunStates({});
    setExpandedPromptIds({});
    setLightboxDirId(null);
    setCachedBasePositive(currentPositive.trim());

    const basePayload = {
      family,
      axis,
      tone,
      direction_hint: directionHint.trim(),
      source_text: effectiveSeed.trim(),
      current_positive: currentPositive.trim(),
      current_negative: currentNegative.trim(),
      model_profile: currentModelProfile,
      style_preset: stylePreset || null,
      layout_preset: layoutPreset || null,
      palette_preset: palettePreset || null,
      anima_context: animaContext || null,
    };

    try {
      // Fast single-shot path for 3 / 4 directions
      if (count <= 4) {
        setPlanProgress({ stage: `正在构思 ${count} 个差异化方向…`, done: 0, total: count });
        const response = await requestDirectionExploration(
          { ...basePayload, count },
          controller.signal,
        );
        if (!mountedRef.current) return;
        setDirections(response.directions);
        setSelectedIds(response.directions.map((d) => d.id));
        return;
      }

      // Scalable two-stage pipeline for 8 / 16 / 32 / 64 directions:
      // Stage 1: Plan diverse route outlines in progressive chunks of <=10 (prevents 2000-token truncation!)
      const outlines: Array<{ id: string; title: string; angle_tag: string; summary: string; contrast_point: string }> = [];
      const seenTitles: string[] = [];
      let remaining = count;
      let planRounds = 0;
      const maxPlanRounds = Math.ceil(count / PLAN_CHUNK_SIZE) + 2;

      setDirections([]);
      setSelectedIds([]);

      while (remaining > 0 && planRounds < maxPlanRounds) {
        if (controller.signal.aborted) break;
        planRounds += 1;
        const take = Math.min(PLAN_CHUNK_SIZE, remaining);
        setPlanProgress({
          stage: `阶段 1/2：规划创意大纲（已规划 ${outlines.length} / ${count} 条）…`,
          done: outlines.length,
          total: count,
        });
        try {
          const plan = await requestDirectionOutlines(
            {
              ...basePayload,
              count: take,
              avoid_titles: seenTitles.slice(-64),
              start_index: outlines.length + 1,
            },
            controller.signal,
          );
          if (!mountedRef.current) return;
          const fresh = (plan.outlines || []).filter((o) => {
            const key = o.title.trim().toLowerCase();
            if (!key || seenTitles.some((t) => t.trim().toLowerCase() === key)) return false;
            seenTitles.push(o.title);
            return true;
          });
          if (!fresh.length) break;
          const reindexed = fresh.map((o, idx) => ({
            ...o,
            id: `dir_${outlines.length + idx + 1}`,
          }));
          outlines.push(...reindexed);
          remaining = count - outlines.length;
          setDirections((prev) => [
            ...prev,
            ...reindexed.map((o) => ({
              ...o,
              positive: "",
              negative: currentNegative.trim(),
              warnings: [],
              pendingExpansion: true,
            })),
          ]);
        } catch (caught) {
          if (caught instanceof DOMException && caught.name === "AbortError") break;
          if (!outlines.length) throw caught;
          // Keep outlines already planned so far and proceed to expand them!
          setError(`大纲规划到第 ${outlines.length} 条时上游中断，先为已规划的 ${outlines.length} 条展开提示词。`);
          break;
        }
      }

      if (!mountedRef.current || !outlines.length) return;

      // Stage 2: Expand outlines in safe batches of 4 (concurrency = 2), updating UI live!
      const chunks: typeof outlines[] = [];
      for (let i = 0; i < outlines.length; i += EXPAND_BATCH_SIZE) {
        chunks.push(outlines.slice(i, i + EXPAND_BATCH_SIZE));
      }

      let completedCount = 0;
      let cursor = 0;
      let failedBatches = 0;
      setPlanProgress({
        stage: `阶段 2/2：分批展开完整提示词（每批 ${EXPAND_BATCH_SIZE} 条，共 ${outlines.length} 条）…`,
        done: 0,
        total: outlines.length,
      });

      const worker = async () => {
        while (cursor < chunks.length) {
          if (controller.signal.aborted) return;
          const myIndex = cursor++;
          const batch = chunks[myIndex];
          let expanded = null;
          for (let retry = 0; retry < 2; retry += 1) {
            if (controller.signal.aborted) return;
            try {
              expanded = await expandDirectionBatch(
                { ...basePayload, outlines: batch },
                controller.signal,
              );
              break;
            } catch (caught) {
              if (caught instanceof DOMException && caught.name === "AbortError") return;
              if (retry === 1) {
                failedBatches += 1;
              }
            }
          }
          if (!expanded || !mountedRef.current) continue;
          const byId = new Map(expanded.directions.map((d) => [d.id, d]));
          completedCount += expanded.directions.length;
          setDirections((prev) =>
            prev.map((item) => {
              const ready = byId.get(item.id);
              return ready ? { ...ready, pendingExpansion: false } : item;
            }),
          );
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const d of expanded.directions) next.add(d.id);
            return [...next];
          });
          setPlanProgress({
            stage: `阶段 2/2：已展开 ${completedCount} / ${outlines.length} 条完整提示词…`,
            done: completedCount,
            total: outlines.length,
          });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(EXPAND_CONCURRENCY, chunks.length) }, () => worker()),
      );

      if (!mountedRef.current) return;
      // Remove any unexpanded placeholders if user stopped early or a batch failed
      setDirections((prev) => prev.filter((item) => !item.pendingExpansion && item.positive.trim()));
      if (failedBatches > 0 && !controller.signal.aborted) {
        setError(`有 ${failedBatches} 个批次展开失败，其余 ${completedCount} 条方向已就绪可直接使用。`);
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      if (caught instanceof DOMException && caught.name === "AbortError") {
        setDirections((prev) => prev.filter((item) => !item.pendingExpansion && item.positive.trim()));
        return;
      }
      setError(formatExploreError(caught, "多方向方案生成失败，请检查 LLM 配置后重试。"));
    } finally {
      exploreAbortRef.current = null;
      if (mountedRef.current) {
        setLoading(false);
        setPlanProgress(null);
      }
    }
  }

  function handleStopExplore() {
    exploreAbortRef.current?.abort();
  }

  function handleClearBoard() {
    if (loading || batchRunning) return;
    setDirections([]);
    setSelectedIds([]);
    setStarredIds([]);
    setRunStates({});
    setExpandedPromptIds({});
    setCachedBasePositive("");
    setFilterMode("all");
    setLightboxDirId(null);
    setError("");
    clearExplorationCache(family, scopeKey);
  }

  function updateDirectionPrompt(id: string, field: "positive" | "negative", value: string) {
    setDirections((prev) => prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)));
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function toggleStarred(id: string) {
    setStarredIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function resolvePreviewExecution() {
    const dimOverride = useDraftRes ? { width: draftDims.width, height: draftDims.height } : {};
    const dimLabel = `${(dimOverride.width ?? (baseSettings.width as number)) || 1024}×${(dimOverride.height ?? (baseSettings.height as number)) || 1024}`;

    if (useFastPreview && fastCandidate) {
      return {
        target: fastCandidate.target,
        modelProfile: fastCandidate.modelProfile,
        label: fastCandidate.label,
        dimLabel,
        settings: {
          ...baseSettings,
          ...dimOverride,
          steps: fastCandidate.steps,
          cfg: fastCandidate.cfg,
          sampler: fastCandidate.sampler,
          scheduler: fastCandidate.scheduler,
          batch_size: 1,
          seed: -1,
        },
      };
    }
    if (!currentTarget) return null;
    const effectiveTarget =
      preferredEnvironmentId && currentTarget.remote_profile_id !== preferredEnvironmentId
        ? mergedTargets.find(
            (t) =>
              t.remote_profile_id === preferredEnvironmentId &&
              t.workflow_profile_id === currentTarget.workflow_profile_id,
          ) || { ...currentTarget, remote_profile_id: preferredEnvironmentId }
        : currentTarget;
    return {
      target: effectiveTarget,
      modelProfile: currentModelProfile,
      label: currentModelLabel,
      dimLabel,
      settings: {
        ...baseSettings,
        ...dimOverride,
        batch_size: 1,
        seed: -1,
      },
    };
  }

  async function runDirectionsSequentially(items: ExplorationDirection[]) {
    const runnable = items.filter((d) => !d.pendingExpansion && d.positive.trim());
    if (!runnable.length || batchRunning) return;
    const execTarget = resolvePreviewExecution();
    if (!execTarget || !canGenerate) {
      setError(cannotGenerateReason || "当前没有可用的出图执行环境，请先连接或选择兼容工作流。");
      return;
    }

    const controller = new AbortController();
    batchAbortRef.current = controller;
    setBatchRunning(true);
    setBatchProgress({ current: 0, completed: 0, total: runnable.length });
    setError("");

    const activeLoraSelection =
      execTarget.modelProfile === currentModelProfile ? loraSelection : undefined;

    setRunStates((prev) => {
      const next = { ...prev };
      for (const item of runnable) {
        next[item.id] = {
          status: "queued",
          statusMessage: "等待排队提交…",
          usedModelLabel: execTarget.label,
          usedDimensions: execTarget.dimLabel,
        };
      }
      return next;
    });

    let cursor = 0;
    let submittedCount = 0;
    let completedInBatch = 0;
    let consecutiveFailures = 0;
    let submitChain: Promise<void> = Promise.resolve();
    const PREFETCH_WINDOW = 2;

    const cancelActiveRuns = () => {
      for (const runId of activeRunIdsRef.current) {
        void cancelExplorationRun(runId);
      }
    };

    const worker = async () => {
      while (true) {
        if (controller.signal.aborted) return;
        const idx = cursor;
        if (idx >= runnable.length) return;
        cursor += 1;
        const item = runnable[idx];

        let createdId: string | null = null;
        let submitError: unknown = null;

        // Serialize only the submit call so backend/ComfyUI always receives 1 -> 2 -> 3 in order,
        // while keeping up to 2 runs in-flight (1 rendering on GPU + 1 prefetched in ComfyUI queue).
        const step = submitChain.then(async () => {
          if (controller.signal.aborted || !mountedRef.current) return;
          submittedCount += 1;
          const isPrefetch = submittedCount - completedInBatch > 1;
          setBatchProgress({ current: submittedCount, completed: completedInBatch, total: runnable.length });
          setRunStates((prev) => ({
            ...prev,
            [item.id]: {
              status: isPrefetch ? "queued" : "running",
              progress: 0.05,
              statusMessage: isPrefetch
                ? `预提交排队中（${execTarget.label} · ${execTarget.dimLabel}）…`
                : `提交中（${execTarget.label} · ${execTarget.dimLabel}）…`,
              usedModelLabel: execTarget.label,
              usedDimensions: execTarget.dimLabel,
            },
          }));
          try {
            const created = await submitExplorationPreviewRun({
              positive: item.positive,
              negative: item.negative,
              modelProfile: execTarget.modelProfile,
              remoteProfileId: execTarget.target.remote_profile_id,
              workflowProfileId: execTarget.target.workflow_profile_id,
              settings: execTarget.settings,
              projectName,
              loraSelection: activeLoraSelection,
            });
            createdId = created.id;
            activeRunIdsRef.current.add(created.id);
            if (controller.signal.aborted) {
              void cancelExplorationRun(created.id);
            }
          } catch (caught) {
            submitError = caught;
          }
        });
        submitChain = step.catch(() => undefined);
        await step;

        if (!mountedRef.current) return;
        if (controller.signal.aborted && !createdId && !submitError) {
          setRunStates((prev) => ({
            ...prev,
            [item.id]: { ...prev[item.id], status: "canceled", statusMessage: "已停止" },
          }));
          return;
        }

        try {
          if (submitError) throw submitError;
          if (!createdId) continue;

          const { run, imageUrl, thumbnailUrl } = await pollExplorationRun(createdId, {
            signal: controller.signal,
            onProgress: (latest) => {
              if (!mountedRef.current) return;
              setRunStates((prev) => ({
                ...prev,
                [item.id]: {
                  ...prev[item.id],
                  status: latest.state === "queued" || latest.state === "draft" ? "queued" : "running",
                  runId: latest.id,
                  progress: latest.progress,
                  statusMessage: latest.status_message || latest.state,
                },
              }));
            },
          });
          activeRunIdsRef.current.delete(createdId);
          if (!mountedRef.current) return;

          if (run.state === "completed") {
            consecutiveFailures = 0;
            completedInBatch += 1;
            setBatchProgress({ current: submittedCount, completed: completedInBatch, total: runnable.length });
            setRunStates((prev) => ({
              ...prev,
              [item.id]: {
                status: "completed",
                runId: run.id,
                progress: 1,
                statusMessage: "已完成",
                imageUrl,
                thumbnailUrl,
                usedModelLabel: execTarget.label,
                usedDimensions: execTarget.dimLabel,
              },
            }));
          } else if (run.state === "canceled") {
            setRunStates((prev) => ({
              ...prev,
              [item.id]: {
                status: "canceled",
                runId: run.id,
                statusMessage: "已取消",
                usedModelLabel: execTarget.label,
                usedDimensions: execTarget.dimLabel,
              },
            }));
          } else {
            const msg = run.error?.message || run.status_message || "该方向生图失败";
            consecutiveFailures += 1;
            setError(`方向「${item.title}」生图失败：${msg}`);
            setRunStates((prev) => ({
              ...prev,
              [item.id]: {
                status: "failed",
                runId: run.id,
                error: msg,
                usedModelLabel: execTarget.label,
                usedDimensions: execTarget.dimLabel,
              },
            }));
            if (consecutiveFailures >= 2 && cursor < runnable.length) {
              setError(`连续 ${consecutiveFailures} 张出图失败（${msg}），已自动暂停剩余队列，请检查 Colab 连接或模型状态。`);
              controller.abort();
              cancelActiveRuns();
            }
          }
        } catch (caught) {
          if (createdId) activeRunIdsRef.current.delete(createdId);
          if (!mountedRef.current) return;
          if (caught instanceof DOMException && caught.name === "AbortError") {
            setRunStates((prev) => ({
              ...prev,
              [item.id]: { ...prev[item.id], status: "canceled", statusMessage: "已停止" },
            }));
            return;
          }
          const msg = formatExploreError(caught, "提交失败");
          consecutiveFailures += 1;
          setError(`方向「${item.title}」提交失败：${msg}`);
          setRunStates((prev) => ({
            ...prev,
            [item.id]: {
              status: "failed",
              error: msg,
              usedModelLabel: execTarget.label,
              usedDimensions: execTarget.dimLabel,
            },
          }));
          if (consecutiveFailures >= 2 && cursor < runnable.length) {
            setError(`连续 ${consecutiveFailures} 张提交失败（${msg}），已自动暂停剩余队列。`);
            controller.abort();
            cancelActiveRuns();
          }
        }
      }
    };

    try {
      const workerCount = Math.min(PREFETCH_WINDOW, runnable.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (mountedRef.current && controller.signal.aborted && cursor < runnable.length) {
        setRunStates((prev) => {
          const next = { ...prev };
          for (let i = cursor; i < runnable.length; i += 1) {
            const unstarted = runnable[i];
            next[unstarted.id] = { ...next[unstarted.id], status: "canceled", statusMessage: "已停止" };
          }
          return next;
        });
      }
    } finally {
      activeRunIdsRef.current.clear();
      if (mountedRef.current) {
        setBatchRunning(false);
        setBatchProgress(null);
      }
    }
  }

  function handleStopBatch() {
    batchAbortRef.current?.abort();
    for (const runId of activeRunIdsRef.current) {
      void cancelExplorationRun(runId);
    }
  }

  function handleClose() {
    if (loading) handleStopExplore();
    if (batchRunning) handleStopBatch();
    onClose();
  }

  const readyDirections = directions.filter((d) => !d.pendingExpansion && d.positive.trim());
  const doneCount = readyDirections.filter((d) => Boolean(runStates[d.id]?.imageUrl)).length;
  const undoneDirections = readyDirections.filter((d) => !runStates[d.id]?.imageUrl);
  const starredDirections = readyDirections.filter((d) => starredIds.includes(d.id));

  const visibleDirections = directions.filter((d) => {
    if (filterMode === "starred") return starredIds.includes(d.id);
    if (filterMode === "done") return Boolean(runStates[d.id]?.imageUrl);
    if (filterMode === "undone") return !runStates[d.id]?.imageUrl;
    return true;
  });

  const selectedReadyDirections = readyDirections.filter((d) => selectedIds.includes(d.id));
  const fastToggleHint =
    family === "moss"
      ? "MOSS 暂无独立 Turbo 模型，将直接使用当前模型"
      : fastCandidate
        ? `探路阶段自动临时用 ${fastCandidate.label}（${fastCandidate.steps} 步）快速出小样，选定精绘时切回 ${currentModelLabel}`
        : "当前未检测到就绪的同族 Turbo 工作流，将使用当前模型";

  const showSlowBatchTip =
    selectedReadyDirections.length >= 16 && !useFastPreview && !useDraftRes && !batchRunning;

  const lightboxIndex = lightboxDirId
    ? completedDirections.findIndex((d) => d.id === lightboxDirId)
    : -1;
  const lightboxDir = lightboxIndex >= 0 ? completedDirections[lightboxIndex] : null;
  const lightboxRun = lightboxDir ? runStates[lightboxDir.id] : null;

  return (
    <div className="explore-backdrop" role="dialog" aria-modal="true" aria-label="多方向探索">
      <div className="explore-modal">
        <header className="explore-header">
          <div className="explore-title-group">
            <h2>多方向创意探索台</h2>
            <span className="explore-family-badge">{familyLabel}</span>
            {family === "anima" && Boolean(animaContext?.declared_identity_tags?.length) && (
              <span
                className="explore-family-badge"
                title={`每条路线都将硬性保留：${animaContext!.declared_identity_tags!.join(", ")}`}
              >
                已锁定角色/画师标签 {animaContext!.declared_identity_tags!.length} 项
              </span>
            )}
            {family === "anima" && Boolean(animaContext?.artist_preset_positive?.trim()) && (
              <span className="explore-family-badge" title="每条路线都将保留当前画师串预设">
                含画师串预设
              </span>
            )}
            <span className="explore-subtitle">
              支持一次规划最多 64 条差异化路线，分批展开提示词、标星选片与一键探路精绘
            </span>
          </div>
          <div className="explore-header-actions">
            {directions.length > 0 && !loading && !batchRunning && (
              <>
                <button
                  type="button"
                  className="explore-secondary-btn"
                  title="切换宽卡详情视图 / 紧凑选片矩阵"
                  onClick={() => setViewMode(isMatrixView ? "detail" : "matrix")}
                >
                  {isMatrixView ? "切宽卡视图" : "切紧凑矩阵"}
                </button>
                <button
                  type="button"
                  className="explore-secondary-btn"
                  onClick={handleClearBoard}
                >
                  清空记录
                </button>
              </>
            )}
            <button type="button" className="explore-close" onClick={handleClose}>
              关闭
            </button>
          </div>
        </header>

        <section className="explore-controls">
          <div className="explore-seed-row">
            <input
              type="text"
              className="explore-seed-input"
              aria-label="本次探索的核心想法"
              placeholder="输入想探索的画面想法、修改方向或补充要求（留空则基于当前草稿发散）"
              value={seedText}
              onChange={(e) => {
                seedDirtyRef.current = true;
                setSeedText(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleExplore();
                }
              }}
            />
            {loading ? (
              <button type="button" className="explore-danger-btn" onClick={handleStopExplore}>
                停止剩余路线
              </button>
            ) : (
              <button
                type="button"
                className="explore-primary-btn"
                disabled={batchRunning}
                onClick={() => void handleExplore()}
              >
                {directions.length ? `重新发散 ${count} 条路线` : `生成 ${count} 条方向方案`}
              </button>
            )}
          </div>

          <div className="explore-toolbar-row">
            <div className="explore-axis-group" role="group" aria-label="发散维度">
              {EXPLORATION_AXES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.hint}
                  className={`explore-chip${axis === item.id ? " is-active" : ""}`}
                  disabled={loading}
                  onClick={() => setAxis(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="explore-axis-group" role="group" aria-label="探索尺度">
              <span className="explore-count-label" title="可不选，不选则完全按你的原文与自定义方向发散">
                尺度(可不选)：
              </span>
              {EXPLORATION_TONES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={tone === item.id}
                  title={`${item.hint}（再次点击可取消选择）`}
                  className={`explore-chip${item.id === "mature" ? " is-mature" : ""}${tone === item.id ? " is-active" : ""}`}
                  disabled={loading}
                  onClick={() => setTone((prev) => (prev === item.id ? null : item.id))}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="explore-right-controls" role="group" aria-label="方向数量">
              <span className="explore-count-label">路线数：</span>
              {EXPLORATION_COUNTS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`explore-chip${count === n ? " is-active" : ""}`}
                  disabled={loading}
                  onClick={() => setCount(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
          <div className="explore-hint-row">
            <input
              type="text"
              className="explore-hint-input"
              aria-label="自定义发散方向提示词"
              placeholder="自定义发散方向（可选）：例如「侧重雨夜赛博街头与不同霓虹构图」「重点发散不同礼服款式与窗光姿势」…"
              value={directionHint}
              disabled={loading}
              onChange={(e) => setDirectionHint(e.target.value)}
            />
            {directionHint.trim() && (
              <button
                type="button"
                className="explore-secondary-btn"
                disabled={loading}
                onClick={() => setDirectionHint("")}
              >
                清空方向
              </button>
            )}
          </div>
          {tone === "mature" && (family === "moss" || (family === "krea" && currentModelProfile !== "moody_krea2_mix_v3_uncensored_fp8")) && (
            <p className="explore-tone-note">
              提示：当前所选出图模型对成人向题材支持有限，建议搭配 ANIMA 社区模型或 Moody Krea 2 Mix Uncensored 使用。
            </p>
          )}
        </section>

        {promptDrifted && !loading && !batchRunning && (
          <div className="explore-drift-banner" role="status">
            <span>主界面提示词已更新，下方展示的是旧提示词的探索结果。</span>
            <div className="explore-drift-actions">
              <button
                type="button"
                className="explore-secondary-btn"
                onClick={() => {
                  seedDirtyRef.current = false;
                  setSeedText(initialSourceText);
                  handleClearBoard();
                }}
              >
                清空旧结果
              </button>
              <button
                type="button"
                className="explore-primary-btn"
                onClick={() => {
                  seedDirtyRef.current = false;
                  setSeedText(initialSourceText);
                  void handleExplore(initialSourceText);
                }}
              >
                按最新提示词重探 {count} 条
              </button>
            </div>
          </div>
        )}

        {planProgress && (
          <div className="explore-plan-progress" role="status">
            <span>{planProgress.stage}</span>
            <div className="explore-progress-track">
              <div
                className="explore-progress-fill"
                style={{
                  width: `${Math.max(8, Math.round((planProgress.done / Math.max(1, planProgress.total)) * 100))}%`,
                }}
              />
            </div>
          </div>
        )}

        {directions.length > 0 && (
          <div className="explore-batch-bar">
            <div className="explore-batch-row">
              <div className="explore-filter-group" role="group" aria-label="路线筛选">
                <button
                  type="button"
                  className={`explore-chip${filterMode === "all" ? " is-active" : ""}`}
                  onClick={() => setFilterMode("all")}
                >
                  全部 ({directions.length})
                </button>
                <button
                  type="button"
                  className={`explore-chip${filterMode === "starred" ? " is-active" : ""}`}
                  onClick={() => setFilterMode("starred")}
                >
                  已标星 ★ ({starredDirections.length})
                </button>
                <button
                  type="button"
                  className={`explore-chip${filterMode === "done" ? " is-active" : ""}`}
                  onClick={() => setFilterMode("done")}
                >
                  已出图 ({doneCount})
                </button>
                <button
                  type="button"
                  className={`explore-chip${filterMode === "undone" ? " is-active" : ""}`}
                  onClick={() => setFilterMode("undone")}
                >
                  未出图 ({undoneDirections.length})
                </button>
              </div>

              <div className="explore-batch-left">
                <button
                  type="button"
                  className="explore-secondary-btn"
                  disabled={batchRunning || !visibleDirections.length}
                  onClick={() => {
                    const visReadyIds = visibleDirections
                      .filter((d) => !d.pendingExpansion)
                      .map((d) => d.id);
                    const allChecked = visReadyIds.every((id) => selectedIds.includes(id));
                    if (allChecked) {
                      setSelectedIds((prev) => prev.filter((id) => !visReadyIds.includes(id)));
                    } else {
                      setSelectedIds((prev) => [...new Set([...prev, ...visReadyIds])]);
                    }
                  }}
                >
                  全选当前
                </button>
                {starredDirections.length > 0 && (
                  <button
                    type="button"
                    className="explore-secondary-btn"
                    disabled={batchRunning}
                    onClick={() => setSelectedIds(starredDirections.map((d) => d.id))}
                  >
                    仅勾标星 ({starredDirections.length})
                  </button>
                )}
                {undoneDirections.length > 0 && doneCount > 0 && (
                  <button
                    type="button"
                    className="explore-secondary-btn"
                    disabled={batchRunning}
                    onClick={() => setSelectedIds(undoneDirections.map((d) => d.id))}
                  >
                    仅勾未出图 ({undoneDirections.length})
                  </button>
                )}
              </div>
            </div>

            <div className="explore-batch-row">
              <div className="explore-batch-left">
                <label
                  className={`explore-fast-toggle${!fastCandidate ? " is-disabled" : ""}`}
                  title={fastToggleHint}
                >
                  <input
                    type="checkbox"
                    checked={useFastPreview}
                    disabled={!fastCandidate || batchRunning}
                    onChange={(e) => setUseFastPreview(e.target.checked)}
                  />
                  <span>
                    快速探路（Turbo）
                    {fastCandidate ? ` · ${fastCandidate.label}` : " · 不可用"}
                  </span>
                </label>

                <label
                  className="explore-fast-toggle"
                  title={`探路时临时按原画幅比例降到 ${draftDims.width}×${draftDims.height}（16 的倍数）提速出小样；点击「选定并精绘」时自动恢复全分辨率`}
                >
                  <input
                    type="checkbox"
                    checked={useDraftRes}
                    disabled={batchRunning}
                    onChange={(e) => setUseDraftRes(e.target.checked)}
                  />
                  <span>
                    低清草图探路（{draftDims.width}×{draftDims.height}）
                  </span>
                </label>
              </div>

              <div className="explore-batch-right">
                {batchRunning ? (
                  <>
                    {batchProgress && (
                      <span role="status" style={{ fontWeight: 600 }}>
                        正在出图 {batchProgress.current}/{batchProgress.total}（已完成 {batchProgress.completed}）
                      </span>
                    )}
                    <button type="button" className="explore-danger-btn" onClick={handleStopBatch}>
                      停止剩余出图
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="explore-primary-btn"
                    disabled={!selectedReadyDirections.length || !canGenerate}
                    title={!canGenerate ? cannotGenerateReason : "按顺序依次为勾选的方向各出 1 张图"}
                    onClick={() => void runDirectionsSequentially(selectedReadyDirections)}
                  >
                    {selectedReadyDirections.length === readyDirections.length && readyDirections.length > 0
                      ? `全方向一键出图（${readyDirections.length} 张）`
                      : `出图选中方向（${selectedReadyDirections.length} 张）`}
                  </button>
                )}
              </div>
            </div>

            {showSlowBatchTip && (
              <p className="explore-batch-tip">
                提示：当前勾选了 {selectedReadyDirections.length} 张图，建议开启「快速探路（Turbo）」或「低清草图探路」快速出小样，挑中后再点「选定并精绘」切回慢模型全分辨率出图。
              </p>
            )}
          </div>
        )}

        {error && (
          <div className="explore-error" role="alert">
            {error}
          </div>
        )}

        <div className="explore-body">
          {directions.length === 0 ? (
            <div className="explore-empty">
              <div>
                <p style={{ margin: "0 0 6px", fontWeight: 600 }}>
                  选择发散维度和路线数（3～64），点击「生成 {count} 条方向方案」
                </p>
                <p style={{ margin: 0 }}>
                  ≥8 条路线会自动启用两阶段规划 + 分批并发展开（每 8 条实时上屏）和紧凑选片矩阵；关闭弹窗后最近一次探索记录会自动保留。
                </p>
              </div>
            </div>
          ) : visibleDirections.length === 0 ? (
            <div className="explore-empty">
              <p style={{ margin: 0 }}>当前筛选条件下暂无路线，请切换回「全部」。</p>
            </div>
          ) : (
            <div
              className={`explore-grid${
                isMatrixView ? " is-matrix" : directions.length === 4 ? " is-four" : ""
              }`}
            >
              {visibleDirections.map((dir) => {
                const origIndex = directions.findIndex((item) => item.id === dir.id);
                const checked = selectedIds.includes(dir.id);
                const starred = starredIds.includes(dir.id);
                const runState = runStates[dir.id];
                const hasImage = Boolean(runState?.imageUrl);
                const showPromptEditor =
                  !dir.pendingExpansion &&
                  (isMatrixView ? Boolean(expandedPromptIds[dir.id]) : !hasImage || Boolean(expandedPromptIds[dir.id]));

                return (
                  <article
                    key={dir.id}
                    className={`explore-card${isMatrixView ? " is-compact" : ""}${
                      checked ? " is-selected" : ""
                    }${starred ? " is-starred" : ""}${dir.pendingExpansion ? " is-pending" : ""}`}
                  >
                    <div className="explore-card-head">
                      <label className="explore-card-select">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={batchRunning || Boolean(dir.pendingExpansion)}
                          onChange={() => toggleSelected(dir.id)}
                        />
                        <strong title={`方向 ${origIndex + 1} · ${dir.title}`}>
                          #{origIndex + 1} {dir.title}
                        </strong>
                      </label>
                      <div className="explore-card-head-right">
                        {dir.angle_tag && (
                          <span className="explore-angle-tag" title={dir.angle_tag}>
                            {dir.angle_tag}
                          </span>
                        )}
                        <button
                          type="button"
                          className={`explore-star-btn${starred ? " is-starred" : ""}`}
                          aria-label={starred ? `取消标星方向 ${origIndex + 1}` : `标星方向 ${origIndex + 1}`}
                          title={starred ? "取消标星" : "标星收藏此方向"}
                          onClick={() => toggleStarred(dir.id)}
                        >
                          {starred ? "★" : "☆"}
                        </button>
                      </div>
                    </div>

                    <p className="explore-card-summary" title={dir.summary}>
                      {dir.summary}
                    </p>
                    {!isMatrixView && dir.contrast_point && (
                      <p className="explore-card-contrast">差异：{dir.contrast_point}</p>
                    )}

                    <div className="explore-card-stage">
                      {dir.pendingExpansion && (
                        <div className="explore-run-status" role="status">
                          <span>大纲已规划，正在展开完整提示词…</span>
                        </div>
                      )}

                      {hasImage && runState?.imageUrl && (
                        <div className="explore-preview-wrap">
                          <img
                            src={runState.thumbnailUrl || runState.imageUrl}
                            alt={`方向 ${origIndex + 1}：${dir.title}`}
                            onClick={() => setLightboxDirId(dir.id)}
                          />
                          {(runState.usedModelLabel || runState.usedDimensions) && (
                            <span className="explore-preview-badge">
                              {[runState.usedModelLabel, runState.usedDimensions].filter(Boolean).join(" · ")}
                            </span>
                          )}
                        </div>
                      )}

                      {runState && (runState.status === "queued" || runState.status === "running") && (
                        <div className="explore-run-status" role="status">
                          <span>{runState.statusMessage || "生成中…"}</span>
                          <div className="explore-progress-track">
                            <div
                              className="explore-progress-fill"
                              style={{ width: `${Math.max(8, Math.round((runState.progress || 0.1) * 100))}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {runState?.status === "failed" && (
                        <div className="explore-run-status" role="alert" style={{ color: "#9f2620" }}>
                          生成失败：{runState.error || "请重试"}
                        </div>
                      )}

                      {!dir.pendingExpansion && (hasImage || isMatrixView) && (
                        <button
                          type="button"
                          className="explore-prompt-toggle"
                          onClick={() =>
                            setExpandedPromptIds((prev) => ({ ...prev, [dir.id]: !prev[dir.id] }))
                          }
                        >
                          {showPromptEditor ? "收起提示词" : "查看 / 微调提示词"}
                        </button>
                      )}

                      {showPromptEditor && (
                        <textarea
                          className="explore-prompt-editor"
                          aria-label={`方向 ${origIndex + 1} 正向提示词`}
                          value={dir.positive}
                          disabled={batchRunning}
                          onChange={(e) => updateDirectionPrompt(dir.id, "positive", e.target.value)}
                        />
                      )}
                    </div>

                    <div className="explore-card-actions">
                      <button
                        type="button"
                        className={hasImage ? "explore-secondary-btn" : "explore-primary-btn"}
                        disabled={batchRunning || !canGenerate || Boolean(dir.pendingExpansion)}
                        title={!canGenerate ? cannotGenerateReason : "留在探索台内，只为这个方向出 1 张预览图"}
                        onClick={() => void runDirectionsSequentially([dir])}
                      >
                        {hasImage ? "重画" : "画这张"}
                      </button>
                      <button
                        type="button"
                        className="explore-secondary-btn"
                        disabled={batchRunning || Boolean(dir.pendingExpansion)}
                        title="带回主工作台草稿区继续编辑"
                        onClick={() => {
                          onAdopt(dir);
                          onClose();
                        }}
                      >
                        采用草稿
                      </button>
                      <button
                        type="button"
                        className={hasImage ? "explore-primary-btn" : "explore-secondary-btn"}
                        disabled={batchRunning || !canGenerate || Boolean(dir.pendingExpansion)}
                        title={`采用此方向并关闭探索台，用主工作台模型（${currentModelLabel}）全分辨率正式生图`}
                        onClick={() => {
                          onAdoptAndRefine(dir);
                          onClose();
                        }}
                      >
                        {hasImage ? (useFastPreview || useDraftRes ? "选定并精绘" : "选定回主界面") : "回主界面生图"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {lightboxDir && lightboxRun?.imageUrl && (
        <div className="explore-lightbox" onClick={() => setLightboxDirId(null)}>
          <div className="explore-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="explore-lightbox-stage">
              <button
                type="button"
                className="explore-lightbox-nav"
                aria-label="上一张方向图"
                disabled={lightboxIndex <= 0}
                onClick={() => setLightboxDirId(completedDirections[lightboxIndex - 1].id)}
              >
                ‹
              </button>
              <img src={lightboxRun.imageUrl} alt={lightboxDir.title} />
              <button
                type="button"
                className="explore-lightbox-nav"
                aria-label="下一张方向图"
                disabled={lightboxIndex >= completedDirections.length - 1}
                onClick={() => setLightboxDirId(completedDirections[lightboxIndex + 1].id)}
              >
                ›
              </button>
            </div>
            <p className="explore-lightbox-summary">
              {lightboxDir.summary}
              {lightboxDir.contrast_point ? ` · ${lightboxDir.contrast_point}` : ""}
            </p>
            <div className="explore-lightbox-caption">
              <span>
                #{directions.findIndex((d) => d.id === lightboxDir.id) + 1} {lightboxDir.title}（{lightboxIndex + 1} /{" "}
                {completedDirections.length}，支持 ← / → 切换）
              </span>
              <button
                type="button"
                className={`explore-star-btn${starredIds.includes(lightboxDir.id) ? " is-starred" : ""}`}
                onClick={() => toggleStarred(lightboxDir.id)}
              >
                {starredIds.includes(lightboxDir.id) ? "★ 已标星" : "☆ 标星"}
              </button>
              <button
                type="button"
                className="explore-secondary-btn"
                onClick={() => {
                  onAdopt(lightboxDir);
                  setLightboxDirId(null);
                  onClose();
                }}
              >
                采用草稿
              </button>
              <button
                type="button"
                className="explore-primary-btn"
                disabled={!canGenerate}
                onClick={() => {
                  onAdoptAndRefine(lightboxDir);
                  setLightboxDirId(null);
                  onClose();
                }}
              >
                {useFastPreview || useDraftRes ? "选定并精绘" : "采用并生图"}
              </button>
              <button type="button" className="explore-secondary-btn" onClick={() => setLightboxDirId(null)}>
                关闭大图
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
