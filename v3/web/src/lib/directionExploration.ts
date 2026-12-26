import { apiRequest } from "./api";
import type { GenerationRunRecord, GenerationTarget, WorkbenchGenerationSettings } from "./types";
import { targetReady } from "./workflowTargets";

export type ExplorationFamily = "anima" | "moss" | "krea";
export type ExplorationAxis = "auto" | "composition" | "lighting" | "style" | "moment";
export type ExplorationTone = "standard" | "sensual" | "mature";
export type ExplorationCount = 3 | 4 | 8 | 16 | 32 | 64;

export const EXPLORATION_COUNTS: readonly ExplorationCount[] = [3, 4, 8, 16, 32, 64];

export const EXPLORATION_TONES: Array<{ id: ExplorationTone; label: string; hint: string }> = [
  { id: "standard", label: "正常向", hint: "常规插画与摄影方向探索" },
  { id: "sensual", label: "魅惑氛围", hint: "偏向轻度性感、泳装/内衣/浪漫光影与氛围张力（仅限成年虚构角色）" },
  { id: "mature", label: "R18 成人向", hint: "按成人向虚构场景发散（仅限成年角色；能否写出取决于当前文字模型自己的审核）" },
];

export interface AnimaExplorationContext {
  locked_layers?: string[];
  character_tags?: string[];
  series_tags?: string[];
  general_tags?: string[];
  artist_tags?: string[];
  declared_identity_tags?: string[];
  artist_preset_positive?: string;
  artist_preset_negative?: string;
  fixed_fragments?: string[];
  negative_fixed_fragments?: string[];
  exclusions_summary?: string;
  requirements_summary?: string;
}

export interface DirectionExplorationRequest {
  family: ExplorationFamily;
  count: number;
  axis: ExplorationAxis;
  tone?: ExplorationTone | null;
  direction_hint?: string;
  source_text: string;
  current_positive: string;
  current_negative: string;
  model_profile?: string;
  style_preset?: string | null;
  layout_preset?: string | null;
  palette_preset?: string | null;
  anima_context?: AnimaExplorationContext | null;
  avoid_titles?: string[];
  start_index?: number;
}

export interface DirectionOutline {
  id: string;
  title: string;
  angle_tag: string;
  summary: string;
  contrast_point: string;
}

export interface ExplorationDirection extends DirectionOutline {
  positive: string;
  negative: string;
  warnings: string[];
  pendingExpansion?: boolean;
}

export interface DirectionPlanResponse {
  exploration_id: string;
  family: ExplorationFamily;
  axis: ExplorationAxis;
  outlines: DirectionOutline[];
  engine: string;
}

export interface DirectionBatchExpandRequest extends Omit<DirectionExplorationRequest, "count"> {
  outlines: DirectionOutline[];
}

export interface DirectionBatchExpandResponse {
  family: ExplorationFamily;
  axis: ExplorationAxis;
  directions: ExplorationDirection[];
  engine: string;
}

export interface DirectionExplorationResponse {
  exploration_id: string;
  family: ExplorationFamily;
  axis: ExplorationAxis;
  directions: ExplorationDirection[];
  engine: string;
}

export interface RunArtifactItem {
  id: string;
  path?: string | null;
  content_url?: string | null;
  thumbnail_url?: string | null;
  removed?: boolean;
}

export interface DirectionRunState {
  status: "idle" | "queued" | "running" | "completed" | "failed" | "canceled";
  runId?: string;
  progress?: number;
  statusMessage?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  error?: string;
  usedModelLabel?: string;
  usedDimensions?: string;
}

export interface FastPreviewCandidate {
  target: GenerationTarget;
  modelProfile: string;
  label: string;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
}

export const EXPLORATION_AXES: Array<{ id: ExplorationAxis; label: string; hint: string }> = [
  { id: "auto", label: "智能综合", hint: "自动拉开构图、光影与瞬间的整体差异" },
  { id: "composition", label: "构图镜头", hint: "保持主体与氛围，发散特写/广角/仰俯拍" },
  { id: "lighting", label: "光影氛围", hint: "发散不同光线方向、时段色温与空气氛围" },
  { id: "style", label: "风格媒介", hint: "发散不同绘画媒介、质感与色调表达" },
  { id: "moment", label: "动作瞬间", hint: "同一场景发散不同动作、神态与剧情瞬间" },
];

const FAST_PREVIEW_SPECS: Record<
  ExplorationFamily,
  Array<{ model: string; label: string; steps: number; cfg: number; sampler: string; scheduler: string }>
> = {
  anima: [
    { model: "anima_turbo_v1_2", label: "Anima Turbo v1.2", steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple" },
    { model: "anima_turbo_v1_2b", label: "Anima Turbo v1.2b", steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple" },
    { model: "anima_turbo_v1_1", label: "Anima Turbo v1.1", steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple" },
  ],
  krea: [
    { model: "krea2_turbo_int8", label: "Krea 2 Turbo INT8", steps: 8, cfg: 1.0, sampler: "euler", scheduler: "simple" },
  ],
  moss: [],
};

export function findFastPreviewCandidate(
  family: ExplorationFamily,
  targets: GenerationTarget[],
  preferredEnvironmentId?: string | null,
): FastPreviewCandidate | null {
  const specs = FAST_PREVIEW_SPECS[family] || [];
  if (!specs.length || !targets.length) return null;

  const ready = targets.filter((t) => targetReady(t) && !t.experimental);
  const pool = ready.length ? ready : targets.filter((t) => targetReady(t));
  if (!pool.length) return null;

  for (const spec of specs) {
    const matching = pool.filter(
      (t) =>
        t.compatible_model_profiles.includes(spec.model) ||
        t.workflow_profile_id.includes(spec.model),
    );
    if (!matching.length) continue;
    const picked =
      (preferredEnvironmentId
        ? matching.find((t) => t.remote_profile_id === preferredEnvironmentId)
        : null) || matching[0];
    return {
      target: picked,
      modelProfile: spec.model,
      label: spec.label,
      steps: spec.steps,
      cfg: spec.cfg,
      sampler: spec.sampler,
      scheduler: spec.scheduler,
    };
  }
  return null;
}

/**
 * Scale dimensions down so the longer edge fits within `maxEdge` (default 768)
 * while preserving aspect ratio and rounding strictly to multiples of 16.
 * Never upscales if dimensions are already <= maxEdge.
 */
export function computeDraftDimensions(
  width?: number | null,
  height?: number | null,
  maxEdge = 768,
): { width: number; height: number } {
  const w = typeof width === "number" && width >= 256 ? width : 1024;
  const h = typeof height === "number" && height >= 256 ? height : 1024;
  const round16 = (val: number) => Math.max(512, Math.round(val / 16) * 16);
  const longer = Math.max(w, h);
  if (longer <= maxEdge) {
    return { width: round16(w), height: round16(h) };
  }
  const scale = maxEdge / longer;
  return {
    width: round16(w * scale),
    height: round16(h * scale),
  };
}

export async function requestDirectionExploration(
  payload: DirectionExplorationRequest,
  signal?: AbortSignal,
): Promise<DirectionExplorationResponse> {
  return apiRequest<DirectionExplorationResponse>("/api/v3/workbench/explore-directions", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  });
}

export async function requestDirectionOutlines(
  payload: DirectionExplorationRequest,
  signal?: AbortSignal,
): Promise<DirectionPlanResponse> {
  return apiRequest<DirectionPlanResponse>("/api/v3/workbench/explore-directions/plan", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  });
}

export async function expandDirectionBatch(
  payload: DirectionBatchExpandRequest,
  signal?: AbortSignal,
): Promise<DirectionBatchExpandResponse> {
  return apiRequest<DirectionBatchExpandResponse>("/api/v3/workbench/explore-directions/expand-batch", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  });
}

export interface DirectPreviewSubmitParams {
  positive: string;
  negative: string;
  modelProfile: string;
  remoteProfileId: string;
  workflowProfileId: string;
  settings: Partial<WorkbenchGenerationSettings>;
  projectName: string;
  loraSelection?: Array<Record<string, unknown>>;
}

export function sanitizePreviewSettings(
  raw: Partial<WorkbenchGenerationSettings>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {
    batch_size: 1,
    seed: -1,
  };
  if (typeof raw.width === "number" && Number.isFinite(raw.width) && raw.width >= 64) {
    clean.width = Math.round(raw.width);
  }
  if (typeof raw.height === "number" && Number.isFinite(raw.height) && raw.height >= 64) {
    clean.height = Math.round(raw.height);
  }
  if (typeof raw.steps === "number" && Number.isFinite(raw.steps) && raw.steps >= 1) {
    clean.steps = Math.round(raw.steps);
  }
  if (typeof raw.cfg === "number" && Number.isFinite(raw.cfg) && raw.cfg >= 0) {
    clean.cfg = raw.cfg;
  }
  if (typeof raw.sampler === "string" && raw.sampler.trim()) {
    clean.sampler = raw.sampler.trim();
  }
  if (typeof raw.scheduler === "string" && raw.scheduler.trim()) {
    clean.scheduler = raw.scheduler.trim();
  }
  return clean;
}

export async function submitExplorationPreviewRun(
  params: DirectPreviewSubmitParams,
): Promise<GenerationRunRecord> {
  // Strip workflow-bound parameter_schema / workflow_parameter_overrides / preset_id so
  // switching to Turbo or draft resolution never triggers ParameterValidationError.
  const settings = sanitizePreviewSettings(params.settings);
  const body: Record<string, unknown> = {
    submission_kind: "legacy",
    positive_prompt: params.positive,
    negative_prompt: params.negative,
    model_profile: params.modelProfile,
    remote_profile_id: params.remoteProfileId,
    workflow_profile_id: params.workflowProfileId,
    project_name: params.projectName,
    settings,
  };
  if (params.loraSelection && params.loraSelection.length > 0) {
    body.lora_selection = params.loraSelection;
  }
  return apiRequest<GenerationRunRecord>("/api/v3/direct-prompt/runs", {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify(body),
  });
}

export async function cancelExplorationRun(runId: string): Promise<void> {
  try {
    await apiRequest(`/api/v3/generation-runs/${encodeURIComponent(runId)}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "cancel_queued" }),
    });
  } catch {
    // Best-effort cancellation; run may already have finished or started executing.
  }
}

const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "remote_missing"]);

export async function pollExplorationRun(
  runId: string,
  options: {
    signal?: AbortSignal;
    intervalMs?: number;
    maxWaitMs?: number;
    onProgress?: (run: GenerationRunRecord) => void;
  } = {},
): Promise<{ run: GenerationRunRecord; imageUrl?: string; thumbnailUrl?: string }> {
  const intervalMs = options.intervalMs ?? 700;
  const maxWaitMs = options.maxWaitMs ?? 10 * 60 * 1000;
  const startedAt = Date.now();

  while (true) {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const run = await apiRequest<GenerationRunRecord>(
      `/api/v3/generation-runs/${encodeURIComponent(runId)}`,
      { signal: options.signal },
    );
    options.onProgress?.(run);

    if (TERMINAL_STATES.has(run.state)) {
      if (run.state === "completed") {
        const artifacts = await apiRequest<{ items: RunArtifactItem[] }>(
          `/api/v3/generation-runs/${encodeURIComponent(runId)}/artifacts`,
          { signal: options.signal },
        );
        const first = (artifacts.items || []).find(
          (item) => !item.removed && (item.content_url || item.thumbnail_url),
        );
        return {
          run,
          imageUrl: first?.content_url || first?.thumbnail_url || undefined,
          thumbnailUrl: first?.thumbnail_url || first?.content_url || undefined,
        };
      }
      return { run };
    }

    if (Date.now() - startedAt > maxWaitMs) {
      throw new Error("等待预览图生成超时，请前往「全部任务」查看进度。");
    }

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, intervalMs);
      const onAbort = () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface ExplorationCacheSnapshot {
  seedText: string;
  basePositive?: string;
  axis: ExplorationAxis;
  tone?: ExplorationTone | null;
  directionHint?: string;
  count: ExplorationCount;
  directions: ExplorationDirection[];
  selectedIds: string[];
  starredIds: string[];
  runStates: Record<string, DirectionRunState>;
  useFastPreview: boolean;
  useDraftRes: boolean;
  updatedAt: number;
}

function cacheKey(family: ExplorationFamily, scopeKey?: string): string {
  const scope = scopeKey?.trim();
  return scope ? `v3_direction_exploration_cache:${family}:${scope}` : `v3_direction_exploration_cache:${family}`;
}

export function loadExplorationCache(family: ExplorationFamily, scopeKey?: string): ExplorationCacheSnapshot | null {
  try {
    const raw = localStorage.getItem(cacheKey(family, scopeKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ExplorationCacheSnapshot>;
    if (!parsed || !Array.isArray(parsed.directions)) return null;
    const validCount = EXPLORATION_COUNTS.includes(parsed.count as ExplorationCount)
      ? (parsed.count as ExplorationCount)
      : 3;
    const cleanedRuns: Record<string, DirectionRunState> = {};
    if (parsed.runStates && typeof parsed.runStates === "object") {
      for (const [id, st] of Object.entries(parsed.runStates)) {
        if (!st || typeof st !== "object") continue;
        // Drop transient queued/running states on reload; keep completed/failed results.
        if (st.status === "completed" || st.status === "failed") {
          cleanedRuns[id] = st;
        }
      }
    }
    const parsedTone =
      parsed.tone === "standard" || parsed.tone === "sensual" || parsed.tone === "mature"
        ? parsed.tone
        : null;
    return {
      seedText: typeof parsed.seedText === "string" ? parsed.seedText : "",
      basePositive: typeof parsed.basePositive === "string" ? parsed.basePositive : undefined,
      axis: (parsed.axis as ExplorationAxis) || "auto",
      tone: parsedTone,
      directionHint: typeof parsed.directionHint === "string" ? parsed.directionHint : "",
      count: validCount,
      directions: parsed.directions.filter((d) => d && !d.pendingExpansion),
      selectedIds: Array.isArray(parsed.selectedIds) ? parsed.selectedIds : [],
      starredIds: Array.isArray(parsed.starredIds) ? parsed.starredIds : [],
      runStates: cleanedRuns,
      useFastPreview: Boolean(parsed.useFastPreview),
      useDraftRes: Boolean(parsed.useDraftRes),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveExplorationCache(
  family: ExplorationFamily,
  snapshot: ExplorationCacheSnapshot,
  scopeKey?: string,
): void {
  try {
    const compact: ExplorationCacheSnapshot = {
      ...snapshot,
      directions: snapshot.directions.filter((d) => !d.pendingExpansion),
      updatedAt: Date.now(),
    };
    localStorage.setItem(cacheKey(family, scopeKey), JSON.stringify(compact));
  } catch {
    // Ignore storage quota errors gracefully.
  }
}

export function clearExplorationCache(family: ExplorationFamily, scopeKey?: string): void {
  try {
    localStorage.removeItem(cacheKey(family, scopeKey));
  } catch {
    // Ignore storage errors.
  }
}
