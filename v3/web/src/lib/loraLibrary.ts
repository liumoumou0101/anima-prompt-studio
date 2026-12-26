import {useEffect, useRef, useState} from "react";
import {apiRequest} from "./api";
import type {RequirementLora} from "./types";

export const libraryPath = "/api/v3/loras";
export const presetPath = "/api/v3/lora-presets";
const CONNECTION_CHANGED = "anima-lora-connection-changed";
const FOCUS_VERIFY_COOLDOWN_MS = 60_000;

export function notifyLoraEnvironmentChanged(remote: string) {
  if (!remote) return;
  window.dispatchEvent(new CustomEvent(CONNECTION_CHANGED, {detail: remote}));
  // Other desktop tabs share local storage. Store only the profile ID and a change nonce.
  try {
    localStorage.setItem(CONNECTION_CHANGED, JSON.stringify([remote, crypto.randomUUID()]));
  } catch {
    /* Focus and pre-submit checks remain available. */
  }
}

export const families = {unknown: "待分类", anima: "ANIMA", moss: "MOSS", krea: "Krea 2", sdxl: "SDXL / Illustrious"};
export type LoraFamily = keyof typeof families;

export const loraCategories = {
  style: "画风",
  detail: "细节修复",
  slider: "滑块视角",
  effect: "光影特效",
  background: "背景场景",
  pose_r18: "姿势/R18",
  character: "角色",
  other: "其他",
} as const;
export type LoraCategory = keyof typeof loraCategories;
export const loraCategoryOrder: LoraCategory[] = [
  "style",
  "detail",
  "slider",
  "effect",
  "background",
  "pose_r18",
  "character",
  "other",
];

export const loraSubcategoryPresets: Record<LoraCategory, string[]> = {
  style: ["画师风格", "平涂番剧", "厚涂质感", "照片·3D·海报"],
  detail: ["画质与细节", "光影与局部精修"],
  slider: ["视角与镜头", "线条与体型年龄"],
  effect: ["打光与光学", "设定与多格排版", "卡牌·机制·改造"],
  background: ["背景风格", "背景细节"],
  pose_r18: ["滑块与局部", "抱起悬空体位", "互动与POV", "拘束与装置", "特殊场景与界面"],
  character: ["动漫角色"],
  other: ["其他"],
};

export const conflictGroupLabels: Record<string, string> = {
  foot_repair: "足部修复（v1 裸足 / v2 丝袜互斥）",
  pillory: "木枷拘束（两版互斥）",
  strong_lighting: "强打光特效（建议单开）",
  bg_style: "风格向背景（互斥）",
  layout_frame: "构图 / 排版 / 界面框（建议单开）",
  pose_scene: "姿势 / 场景类（建议单开）",
};

export type LoraTurboCompat = "" | "good" | "caution" | "avoid";
export const turboCompatLabels: Record<Exclude<LoraTurboCompat, "">, string> = {
  good: "Turbo 适用",
  caution: "推荐 Aesthetic/Base（Turbo 偏弱）",
  avoid: "不适合 Turbo",
};
export const turboCompatShortLabels: Record<Exclude<LoraTurboCompat, "">, string> = {
  good: "Turbo 适用",
  caution: "推荐 Base/Aesthetic",
  avoid: "⚠ 不适合 Turbo",
};

export const LORA_MIN_WEIGHT = -6;
export const LORA_MAX_WEIGHT = 6;
const RECENT_LORAS_KEY = "anima-lora-recent";
const AUTO_INJECT_TRIGGERS_KEY = "anima-lora-auto-triggers";

export function readAutoInjectLoraTriggers(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_INJECT_TRIGGERS_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

export function writeAutoInjectLoraTriggers(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_INJECT_TRIGGERS_KEY, enabled ? "true" : "false");
  } catch {
    /* Ignore unavailable storage. */
  }
}

export function normalizeLoraCategory(value?: string | null): LoraCategory {
  if (value && value in loraCategories) return value as LoraCategory;
  return "other";
}

export function readRecentLoras(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_LORAS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(0, 12) : [];
  } catch {
    return [];
  }
}

export function recordRecentLora(sha256: string): string[] {
  const next = [sha256, ...readRecentLoras().filter(id => id !== sha256)].slice(0, 12);
  try {
    localStorage.setItem(RECENT_LORAS_KEY, JSON.stringify(next));
  } catch {
    /* Ignore unavailable storage. */
  }
  return next;
}

export interface LibraryLora {
  id: string;
  sha256: string;
  name: string;
  file_name: string;
  relative_path: string;
  size_bytes: number;
  family: LoraFamily;
  category?: LoraCategory;
  subcategory?: string;
  conflict_group?: string;
  turbo_compat?: LoraTurboCompat;
  recommended_models?: string;
  cover_image?: string;
  cover_thumbnail_url?: string;
  summary?: string;
  weight_hint?: string;
  notes?: string;
  tags?: string[];
  favorite?: boolean;
  model_profiles: string[];
  trigger_words: string[];
  weight: number;
  clip_weight: number | null;
  present: boolean;
  valid: boolean;
  error: string | null;
}

export function loraSearchText(asset: LibraryLora): string {
  const category = normalizeLoraCategory(asset.category);
  const conflictLabel = asset.conflict_group ? conflictGroupLabels[asset.conflict_group] || asset.conflict_group : "";
  const compatLabel = asset.turbo_compat ? turboCompatLabels[asset.turbo_compat] || "" : "";
  return [
    asset.name,
    asset.relative_path,
    loraCategories[category],
    asset.subcategory || "",
    conflictLabel,
    compatLabel,
    asset.recommended_models || "",
    asset.summary || "",
    asset.weight_hint || "",
    asset.notes || "",
    ...(asset.tags || []),
    ...(asset.trigger_words || []),
  ]
    .join(" ")
    .toLowerCase();
}

export interface LoraStackWarning {
  id: string;
  level: "warn" | "info";
  message: string;
  keepSha?: string;
  dropShas?: string[];
}

export function evaluateLoraStackWarnings(
  items: RequirementLora[],
  assets: LibraryLora[],
  model: string,
): LoraStackWarning[] {
  const enabled = items.filter(item => item.enabled !== false);
  if (!enabled.length) return [];
  const assetBySha = new Map(assets.map(a => [a.sha256, a]));
  const warnings: LoraStackWarning[] = [];
  const isTurbo = model.toLowerCase().includes("turbo");

  const avoidOnTurbo: LibraryLora[] = [];
  const cautionOnTurbo: LibraryLora[] = [];
  const byConflict = new Map<string, Array<{item: RequirementLora; asset: LibraryLora}>>();
  const enabledStyles: Array<{item: RequirementLora; asset: LibraryLora}> = [];
  for (const item of enabled) {
    if (!item.sha256) continue;
    const asset = assetBySha.get(item.sha256);
    if (!asset) continue;
    if (isTurbo && asset.turbo_compat === "avoid") avoidOnTurbo.push(asset);
    else if (isTurbo && asset.turbo_compat === "caution") cautionOnTurbo.push(asset);
    if (asset.conflict_group) {
      const list = byConflict.get(asset.conflict_group) || [];
      list.push({item, asset});
      byConflict.set(asset.conflict_group, list);
    }
    if (normalizeLoraCategory(asset.category) === "style") {
      enabledStyles.push({item, asset});
    }
  }

  if (avoidOnTurbo.length > 0) {
    const names = avoidOnTurbo.map(a => `「${a.name}」`).join("、");
    warnings.push({
      id: "turbo:avoid",
      level: "warn",
      message: `当前底模为 Turbo，但 ${names} 不适合 Turbo（容易无效果/画风丢失或明显变慢），建议切换为 Anima Aesthetic v1.1 或 Base v1（30 步 CFG 4）。`,
    });
  }
  if (cautionOnTurbo.length > 0) {
    const names = cautionOnTurbo.map(a => `「${a.name}」`).join("、");
    warnings.push({
      id: "turbo:caution",
      level: "info",
      message: `${names} 在 Anima Aesthetic / Base（30 步）下画风还原度更高，Turbo 10 步下可能偏弱。`,
    });
  }

  if (enabled.length < 2) return warnings;

  for (const [group, entries] of byConflict.entries()) {
    if (entries.length < 2) continue;
    const label = conflictGroupLabels[group] || group;
    const latest = entries[entries.length - 1];
    const names = entries.map(e => `「${e.asset.name}」`).join("、");
    warnings.push({
      id: `conflict:${group}`,
      level: "warn",
      message: `${label}同时启用了 ${entries.length} 项：${names}，容易互相抢构图或冲突。`,
      keepSha: latest.asset.sha256,
      dropShas: entries.slice(0, -1).map(e => e.asset.sha256),
    });
  }

  if (enabledStyles.length >= 2) {
    const styleWeightSum = enabledStyles.reduce((acc, e) => acc + Math.abs(e.item.weight), 0);
    if (styleWeightSum > 1.45) {
      warnings.push({
        id: "style:overlap",
        level: "info",
        message: `同时启用了 ${enabledStyles.length} 个画风 LoRA（合计权重 ${styleWeightSum.toFixed(2)}），建议把副画风压低到 0.4 ~ 0.6 或仅保留 1 个主画风。`,
      });
    }
  }

  const totalAbsWeight = enabled.reduce((acc, item) => acc + Math.abs(item.weight), 0);
  if (isTurbo && (enabled.length >= 4 || totalAbsWeight > 2.4)) {
    warnings.push({
      id: "turbo:budget",
      level: "info",
      message: `当前为 Turbo 快模，已启用 ${enabled.length} 项 LoRA（绝对权重和 ${totalAbsWeight.toFixed(2)}）；日常推荐 1 画风 + 1~2 功能项，总权重约 1.2 ~ 1.8 最稳。`,
    });
  }

  return warnings;
}

export interface LibraryListing {
  root_path: string;
  items: LibraryLora[];
  errors?: {path: string; error: string}[];
}

export interface LoraPresetEntry {
  logical_id: string;
  sha256?: string | null;
  file_name: string;
  weight: number;
  clip_weight?: number | null;
  enabled?: boolean;
  trigger_words: string[];
  display_name?: string;
  in_library?: boolean;
  present?: boolean;
}

export interface LoraPresetParamOverrides {
  steps?: number | null;
  cfg?: number | null;
  sampler?: string | null;
  scheduler?: string | null;
}

export interface LoraPreset {
  id: string;
  name: string;
  family: LoraFamily;
  model_profile_id: string;
  workflow_profile_id: string;
  loras: LoraPresetEntry[];
  param_overrides: LoraPresetParamOverrides;
  cover_image: string;
  cover_thumbnail_url: string;
  notes: string;
  missing_count: number;
  created_at: string;
  updated_at: string;
}

export interface LoraPresetWrite {
  name: string;
  family: LoraFamily;
  model_profile_id?: string;
  workflow_profile_id?: string;
  loras: Array<{
    logical_id: string;
    sha256?: string | null;
    file_name: string;
    weight: number;
    clip_weight?: number | null;
    enabled?: boolean;
    trigger_words: string[];
  }>;
  param_overrides?: LoraPresetParamOverrides;
  cover_image?: string;
  notes?: string;
}

export interface LoraPresetListing {
  items: LoraPreset[];
}

export function libraryRequirement(asset: LibraryLora): RequirementLora {
  return {
    logical_id: "library:" + asset.sha256,
    sha256: asset.sha256,
    file_name: asset.file_name,
    weight: asset.weight,
    clip_weight: asset.clip_weight,
    enabled: true,
    trigger_words: [...asset.trigger_words],
    required: true,
    source: {kind: "user"},
  };
}

export function presetRequirement(entry: LoraPresetEntry): RequirementLora {
  return {
    logical_id: entry.sha256 ? "library:" + entry.sha256 : entry.logical_id,
    ...(entry.sha256 ? {sha256: entry.sha256} : {}),
    file_name: entry.file_name,
    weight: entry.weight,
    clip_weight: entry.clip_weight ?? null,
    enabled: entry.enabled !== false,
    trigger_words: [...(entry.trigger_words || [])],
    required: true,
    source: {kind: "user"},
  };
}

export function updateLibraryLora(
  sha256: string,
  payload: Partial<{
    name: string;
    family: LoraFamily;
    category: LoraCategory;
    subcategory: string;
    conflict_group: string;
    turbo_compat: LoraTurboCompat;
    recommended_models: string;
    cover_image: string;
    summary: string;
    weight_hint: string;
    notes: string;
    tags: string[];
    favorite: boolean;
    model_profiles: string[];
    trigger_words: string[];
    weight: number;
    clip_weight: number | null;
  }>,
) {
  return apiRequest<LibraryLora>(`${libraryPath}/${encodeURIComponent(sha256)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function batchUpdateLibraryLoras(
  sha256s: string[],
  payload: Partial<{
    family: LoraFamily;
    category: LoraCategory;
    subcategory: string;
    conflict_group: string;
    turbo_compat: LoraTurboCompat;
    recommended_models: string;
    favorite: boolean;
  }>,
) {
  return apiRequest<{updated: number; items: LibraryLora[]}>(`${libraryPath}/batch-update`, {
    method: "POST",
    body: JSON.stringify({sha256s, ...payload}),
  });
}

export function uploadLoraCover(sha256: string, file: File) {
  const form = new FormData();
  form.append("file", file);
  return apiRequest<LibraryLora>(`${libraryPath}/${encodeURIComponent(sha256)}/cover`, {
    method: "POST",
    body: form,
  });
}

export function getLorasFromGalleryAsset(path: string, signal?: AbortSignal) {
  return apiRequest<{sha256s: string[]; items: LibraryLora[]}>(
    `${libraryPath}/from-gallery?path=${encodeURIComponent(path)}`,
    {signal},
  );
}

export function deleteLibraryLora(sha256: string) {
  return apiRequest<{deleted: string}>(`${libraryPath}/${encodeURIComponent(sha256)}`, {method: "DELETE"});
}

export function listLoraPresets(signal?: AbortSignal) {
  return apiRequest<LoraPresetListing>(presetPath, {signal});
}

export function createLoraPreset(payload: LoraPresetWrite) {
  return apiRequest<LoraPreset>(presetPath, {method: "POST", body: JSON.stringify(payload)});
}

export function updateLoraPreset(id: string, payload: LoraPresetWrite) {
  return apiRequest<LoraPreset>(`${presetPath}/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function deleteLoraPreset(id: string) {
  return apiRequest<{deleted: string}>(`${presetPath}/${encodeURIComponent(id)}`, {method: "DELETE"});
}

export function createLoraPresetFromGallery(path: string, name = "", notes = "") {
  return apiRequest<LoraPreset>(`${presetPath}/from-gallery`, {
    method: "POST",
    body: JSON.stringify({path, name, notes}),
  });
}

export function createLoraPresetFromWorkflow(payload: {
  name: string;
  family: LoraFamily;
  model_profile_id?: string;
  workflow_profile_id?: string;
  workflow: Record<string, unknown>;
  notes?: string;
}) {
  return apiRequest<LoraPreset>(`${presetPath}/from-workflow`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface AssetResult {
  sha256: string;
  cached?: boolean;
  installed?: boolean;
  restored?: boolean;
  uploaded_bytes?: number;
}
export interface SyncJob {
  id: string;
  state: "queued" | "running" | "completed" | "failed";
  environment_signature?: string;
  progress?: number;
  total?: number;
  completed?: number;
  message?: string;
  results?: AssetResult[];
  installed_inventory?: string[] | null;
  error?: string;
}

export function startLoraSync(remoteId: string, sha256s: string[], signal?: AbortSignal) {
  return apiRequest<SyncJob>(`${libraryPath}/environments/${encodeURIComponent(remoteId)}/sync`, {
    method: "POST",
    body: JSON.stringify({sha256s}),
    signal,
  });
}

export function getLoraSyncJob(jobId: string, signal?: AbortSignal) {
  return apiRequest<SyncJob>(`${libraryPath}/jobs/${encodeURIComponent(jobId)}`, {signal});
}
interface PreparationStatus {
  key: string;
  state: "preparing" | "ready" | "failed";
  signature?: string;
  message: string;
  progress?: number;
  results?: AssetResult[];
}
export interface LoraPreparation {
  blocked: boolean;
  message: string;
  state: "idle" | "waiting" | "preparing" | "ready" | "failed";
  progress?: number;
  results?: AssetResult[];
  retry: () => void;
  verifyCurrent: () => Promise<void>;
}

// Optimistic, session-cached LoRA preparation:
// - Switching/toggling already-confirmed LoRAs is 0 ms with zero network calls.
// - Newly selected uncached LoRAs warm silently in the background without locking the Generate button;
//   the backend generation worker also auto-recovers any missing LoRA during submission/inference.
export function useLoraPreparation(remote: string | undefined, requirements: RequirementLora[]): LoraPreparation {
  const hashList = [...new Set(requirements.filter(r => r.enabled !== false && r.sha256).map(r => r.sha256!))].sort();
  const hashes = hashList.join(",");
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PreparationStatus | null>(null);
  const key = JSON.stringify([remote, hashes, attempt]);
  const currentKey = useRef<string | null>(key);
  const lastVerifiedAt = useRef<number>(0);
  // Per-remote session memory of confirmed installed LoRAs (cleared on reconnect / retry / env change).
  const readyCache = useRef<Map<string, {signature: string; results: Map<string, AssetResult>}>>(new Map());
  currentKey.current = key;

  function invalidateRemote(targetRemote?: string) {
    if (targetRemote) readyCache.current.delete(targetRemote);
    else readyCache.current.clear();
  }

  function retry() {
    invalidateRemote(remote);
    currentKey.current = null;
    lastVerifiedAt.current = 0;
    setAttempt(n => n + 1);
  }

  async function verifyCurrent(background = false) {
    if (!hashes) return;
    if (!remote || status?.key !== key || status.state !== "ready") {
      throw new Error("请先完成当前环境的 LoRA 准备。");
    }
    let identity: {signature: string};
    try {
      identity = await apiRequest(libraryPath + "/environments/" + encodeURIComponent(remote) + "/identity", {
        signal: AbortSignal.timeout(10_000),
      });
      lastVerifiedAt.current = Date.now();
    } catch (error) {
      // Background tab-return pings should not lock out the generate button on a transient timeout.
      if (!background && currentKey.current === key) {
        setStatus({key, state: "failed", message: "无法确认当前连接，请重新准备 LoRA。"});
      }
      throw error;
    }
    if (currentKey.current !== key) throw new Error("当前生成条件已变化，请重新确认。");
    if (!identity.signature || status.signature !== identity.signature) {
      retry();
      throw new Error("运行环境已变化，正在重新准备 LoRA。");
    }
  }

  useEffect(() => {
    if (!remote || !hashes) {
      setStatus(null);
      return;
    }
    currentKey.current = key;
    function otherTab(event: StorageEvent) {
      if (event.key !== CONNECTION_CHANGED || !event.newValue) return;
      try {
        if (JSON.parse(event.newValue)[0] === remote) retry();
      } catch {
        /* Ignore malformed notifications. */
      }
    }
    function thisTab(event: Event) {
      if ((event as CustomEvent).detail === remote) retry();
    }
    window.addEventListener("storage", otherTab);
    window.addEventListener(CONNECTION_CHANGED, thisTab);
    window.addEventListener("online", retry);

    const wanted = hashes.split(",");
    const cached = readyCache.current.get(remote);
    const missing = cached ? wanted.filter(sha => !cached.results.has(sha)) : wanted;

    // Fast path: all currently enabled LoRAs are already confirmed on this runtime -> 0 ms, 0 network calls.
    if (cached && missing.length === 0) {
      const mergedResults = wanted.map(sha => cached.results.get(sha)!);
      setStatus({
        key,
        state: "ready",
        signature: cached.signature,
        message: "所选 LoRA 在当前环境已就绪。",
        results: mergedResults,
      });
      return () => {
        window.removeEventListener("storage", otherTab);
        window.removeEventListener(CONNECTION_CHANGED, thisTab);
        window.removeEventListener("online", retry);
      };
    }

    const controller = new AbortController();
    let timer = 0;
    const started = Date.now();
    async function check(id?: string) {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        const job = id
          ? await apiRequest<SyncJob>(libraryPath + "/jobs/" + encodeURIComponent(id), {signal})
          : await apiRequest<SyncJob>(libraryPath + "/environments/" + encodeURIComponent(remote!) + "/sync", {
              method: "POST",
              body: JSON.stringify({sha256s: missing}),
              signal,
            });
        if (controller.signal.aborted || currentKey.current !== key) return;
        if (job.state === "failed") {
          setStatus({key, state: "failed", message: job.error || job.message || "LoRA 准备失败", results: job.results});
          return;
        }
        if (job.state === "completed") {
          if (
            !job.environment_signature ||
            !missing.every(sha => job.results?.some(r => r.sha256 === sha && r.installed))
          ) {
            throw new Error("同步返回的已安装文件不完整，请重新检查环境。");
          }
          lastVerifiedAt.current = Date.now();
          let entry = readyCache.current.get(remote!);
          if (!entry || entry.signature !== job.environment_signature) {
            entry = {signature: job.environment_signature, results: new Map()};
            readyCache.current.set(remote!, entry);
          }
          for (const res of job.results || []) {
            if (res.installed) entry.results.set(res.sha256, res);
          }
          if (Array.isArray(job.installed_inventory)) {
            for (const sha of job.installed_inventory) {
              if (!entry.results.has(sha)) {
                entry.results.set(sha, {sha256: sha, cached: true, installed: true, uploaded_bytes: 0, restored: false});
              }
            }
          }
          const fullResults = wanted.map(sha => entry!.results.get(sha) || {sha256: sha, installed: true});
          setStatus({
            key,
            state: "ready",
            signature: job.environment_signature,
            message: "所选 LoRA 在当前环境已就绪。",
            results: fullResults,
          });
          return;
        }
        if (!job.id || !["queued", "running"].includes(job.state)) throw new Error("未取得有效的准备任务，请重试。");
        if (Date.now() - started > 30 * 60 * 1000) throw new Error("准备任务仍未确认，可重新检查当前环境。");
        setStatus({
          key,
          state: "preparing",
          message: job.message || "正在后台同步 LoRA（可直接生成，提交时自动衔接）…",
          progress: job.progress,
          results: job.results,
        });
        timer = window.setTimeout(() => void check(job.id), id ? 350 : 0);
      } catch (error) {
        if (!controller.signal.aborted && currentKey.current === key) {
          setStatus({key, state: "failed", message: (error as Error).message});
        }
      }
    }
    timer = window.setTimeout(() => void check(), 0);
    return () => {
      currentKey.current = null;
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
      window.removeEventListener("storage", otherTab);
      window.removeEventListener(CONNECTION_CHANGED, thisTab);
    };
  }, [key, remote, hashes]);

  if (!hashes) return {blocked: false, state: "idle", message: "", retry, verifyCurrent: () => verifyCurrent(false)};
  if (!remote) return {blocked: true, state: "waiting", message: "选择执行环境后准备 LoRA。", retry, verifyCurrent: () => verifyCurrent(false)};
  // Never block the Generate button while background preparation runs; backend auto-recovers on submit if needed.
  if (status?.key !== key) return {blocked: false, state: "preparing", message: "正在后台同步 LoRA（可直接生成）…", retry, verifyCurrent: () => verifyCurrent(false)};
  return {...status, blocked: status.state === "failed", retry, verifyCurrent: () => verifyCurrent(false)};
}
