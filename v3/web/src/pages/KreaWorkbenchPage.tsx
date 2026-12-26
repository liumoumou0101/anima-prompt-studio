import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ApiClientError, apiRequest } from "../lib/api";
import type {
  CreationConfiguration,
  ExecutionPolicy,
  GenerationRunRecord,
  GenerationTarget,
  GenerationTargetListResponse,
  ModelProfileOption,
} from "../lib/types";
import { editableRequirements, type ConversationRecord } from "../lib/conversation";
import { isKreaModel, kreaModelProfileChoices } from "../lib/modelProfiles";
import { workspaceUrl } from "../lib/workbenchRoute";
import { defaultGenerationSettings } from "../lib/generationSettings";
import { basicWorkflowSchema } from "../lib/workflowParameterSchema";
import {
  configurationFromSettings,
  configurationToGenerationPayload,
  rebaseConfiguration,
  resolveConfiguration,
  setParameter,
  settingsFromConfiguration,
} from "../lib/creationConfiguration";
import {
  cancelGenerationIntent,
  confirmEnvironmentAssets,
  createGenerationIntent,
  markEnvironmentRebuilt,
  recoverGenerationIntent,
  retryGenerationIntent,
  type GenerationIntentRecord,
  type PendingGenerationIntent,
} from "../lib/generationIntents";
import { targetLabel, targetReady } from "../lib/workflowTargets";
import { negativeGuidance } from "../lib/negativeGuidance";
import { useLoraPreparation } from "../lib/loraLibrary";
import { subscribeColabReconnected } from "../lib/colabReconnect";
import { GenerationSettingsPanel } from "../components/GenerationSettingsPanel";
import { DirectionExplorationModal } from "../components/DirectionExplorationModal";
import { CloudModelCatalogPanel } from "../components/CloudModelCatalogPanel";
import ExecutionEnvironmentControl from "../components/ExecutionEnvironmentControl";
import { PromptToolsSheet } from "../components/PromptToolsSheet";
import { LoraResources } from "../components/LoraResources";
import { MossGenerationResults } from "../components/MossGenerationResults";
import { GallerySourcePreview } from "../components/GallerySourcePreview";
import { MossNegativePrompt } from "../components/MossNegativePrompt";
import "./MossWorkbenchPage.css";

const BASE_STORAGE_KEY = "krea-workbench-v2";

type KreaAssistMode = "raw" | "translate" | "expand" | "style";
type KreaStylePresetId =
  | "phone_candid"
  | "cinema_35mm"
  | "studio_portrait"
  | "flash_night"
  | "editorial_poster"
  | "anime_illust";

const KREA_STYLE_PRESETS: ReadonlyArray<{ id: KreaStylePresetId; label: string; desc: string }> = [
  { id: "phone_candid", label: "手机自然抓拍", desc: "生活感机位、自然光与真实皮肤质感" },
  { id: "cinema_35mm", label: "35mm 电影胶片", desc: "电影剧照构图、主光冷暖对比与细微颗粒" },
  { id: "studio_portrait", label: "棚拍质感人像", desc: "柔和主光/轮廓光、清晰五官与真实浅景深" },
  { id: "flash_night", label: "闪光灯夜景", desc: "直闪高反差前景、暗部快速衰减与夜晚氛围" },
  { id: "editorial_poster", label: "商业文字海报", desc: "平面构图留白、清晰文字排版与材质表现" },
  { id: "anime_illust", label: "二次元与插画", desc: "自然语言动漫光影与手绘笔触，不堆标签" },
];

const KREA_ASPECT_PRESETS: ReadonlyArray<{ id: string; label: string; width: number; height: number }> = [
  { id: "1:1", label: "1:1", width: 1024, height: 1024 },
  { id: "3:4", label: "3:4 竖", width: 896, height: 1152 },
  { id: "2:3", label: "2:3 竖", width: 1024, height: 1536 },
  { id: "4:3", label: "4:3 横", width: 1152, height: 896 },
  { id: "16:9", label: "16:9 宽", width: 1344, height: 768 },
];

type KreaModelDefaults = {
  workflowId: string;
  recipeId: string;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  hint: string;
};

const KREA_DEFAULTS: Record<string, KreaModelDefaults> = {
  krea2_turbo_int8: {
    workflowId: "v3_krea2_turbo_int8",
    recipeId: "krea2_turbo_baseline",
    steps: 8,
    cfg: 1.0,
    sampler: "euler",
    scheduler: "simple",
    hint: "官方 INT8 ConvRot 蒸馏加速版 · 8 步 / CFG 1.0 / 1024×1024",
  },
  krea2_raw_int8: {
    workflowId: "v3_krea2_raw_int8",
    recipeId: "krea2_raw_official",
    steps: 52,
    cfg: 3.5,
    sampler: "euler",
    scheduler: "simple",
    hint: "官方 INT8 ConvRot 完整底模 · 52 步 / CFG 3.5 / 精绘与 LoRA 友好",
  },
  moody_krea2_mix_v3_uncensored_fp8: {
    workflowId: "v3_moody_krea2_mix_v3_uncensored_fp8",
    recipeId: "krea2_moody_baseline",
    steps: 8,
    cfg: 1.0,
    sampler: "euler",
    scheduler: "simple",
    hint: "社区去限制融合版 FP8 + Abliterated Qwen3-VL 4B · 8 步 / CFG 1.0",
  },
};

type KreaSuggestion = {
  positive: string;
  negative: string;
  changes: string[];
  warnings: string[];
  engine: string;
  mode: string;
  manuallyEdited?: boolean;
};

type KreaDraft = {
  model: string;
  source: string;
  negative: string;
  mode: KreaAssistMode;
  stylePreset: KreaStylePresetId;
  suggestion: KreaSuggestion | null;
  adopted: boolean;
  suggestionAdopted: boolean;
  output: string;
  outputEdited: boolean;
  environment: string;
  executionPolicy?: ExecutionPolicy;
  configuration: CreationConfiguration;
  pending?: PendingGenerationIntent;
  lastRunId?: string;
};

function defaultsFor(modelId: string): KreaModelDefaults {
  return KREA_DEFAULTS[modelId] || KREA_DEFAULTS.krea2_turbo_int8;
}

function kreaSchema(modelId: string, workflowId: string, revision: string) {
  const def = defaultsFor(modelId);
  const base = {
    width: 1024,
    height: 1024,
    steps: def.steps,
    cfg: def.cfg,
    sampler: def.sampler,
    scheduler: def.scheduler,
    seed: "-1",
    batch_size: 1,
  };
  const schema = basicWorkflowSchema(workflowId, revision);
  schema.fields = schema.fields.map((field) => ({
    ...field,
    default: base[field.key as keyof typeof base] ?? field.default,
    ...(["width", "height"].includes(field.key) ? { step: 16 } : {}),
  }));
  return schema;
}

function makeConfiguration(modelId: string, workflowId?: string): CreationConfiguration {
  const def = defaultsFor(modelId);
  return {
    modelProfile: modelId,
    workflow: { id: workflowId || def.workflowId, revision: "" },
    baseRecipeId: def.recipeId,
    recipeValues: {
      width: 1024,
      height: 1024,
      steps: def.steps,
      cfg: def.cfg,
      sampler: def.sampler,
      scheduler: def.scheduler,
      seed: "-1",
      batch_size: 1,
    },
    parameterOverrides: {},
    resourceRequirements: [],
    seedMode: "random",
  };
}

function loadDraft(key: string, defaultModel: string, workspace?: ConversationRecord): KreaDraft {
  const wsModel = workspace?.draft.model_profile;
  const resolvedDefault = wsModel && KREA_DEFAULTS[wsModel] ? wsModel : defaultModel;
  const wsPrompt =
    workspace?.draft.compiled?.positive || workspace?.draft.natural_text || workspace?.draft.positive_text || "";
  const wsNegative = workspace?.draft.compiled?.negative || workspace?.draft.excluded_text || "";
  const wsSettings = workspace?.draft.generation_settings;
  const wsConfig = wsSettings
    ? configurationFromSettings(wsSettings, resolvedDefault, undefined, { preserveSnapshot: false })
    : makeConfiguration(resolvedDefault);

  const empty: KreaDraft = {
    model: resolvedDefault,
    source: wsPrompt,
    negative: wsNegative,
    mode: "raw",
    stylePreset: "phone_candid",
    suggestion: null,
    adopted: false,
    suggestionAdopted: false,
    output: wsPrompt,
    outputEdited: false,
    environment: wsSettings?.remote_profile_id || "",
    executionPolicy:
      wsSettings?.execution_policy ||
      (wsSettings?.remote_profile_id
        ? { mode: "pinned", environmentId: wsSettings.remote_profile_id }
        : { mode: "auto", preferredEnvironmentIds: [] }),
    configuration: wsConfig,
  };

  try {
    const raw = JSON.parse(localStorage.getItem(key) || "null");
    if (!raw || typeof raw !== "object") return empty;
    const model = typeof raw.model === "string" && KREA_DEFAULTS[raw.model] ? raw.model : resolvedDefault;
    const mode: KreaAssistMode =
      raw.mode === "translate" || raw.mode === "expand" || raw.mode === "style" ? raw.mode : "raw";
    const stylePreset: KreaStylePresetId = KREA_STYLE_PRESETS.some((p) => p.id === raw.stylePreset)
      ? raw.stylePreset
      : "phone_candid";
    return {
      ...empty,
      model,
      source: typeof raw.source === "string" ? raw.source : empty.source,
      negative: typeof raw.negative === "string" ? raw.negative : empty.negative,
      mode,
      stylePreset,
      suggestion: raw.suggestion && typeof raw.suggestion === "object" ? raw.suggestion : null,
      adopted: Boolean(raw.adopted),
      suggestionAdopted: Boolean(raw.suggestionAdopted),
      output: typeof raw.output === "string" ? raw.output : empty.output,
      outputEdited: Boolean(raw.outputEdited),
      environment: typeof raw.environment === "string" ? raw.environment : empty.environment,
      executionPolicy: raw.executionPolicy || empty.executionPolicy,
      configuration:
        raw.configuration && raw.configuration.modelProfile === model
          ? raw.configuration
          : makeConfiguration(model),
      pending: raw.pending?.protocol === "intent-v1" ? raw.pending : undefined,
      lastRunId: typeof raw.lastRunId === "string" ? raw.lastRunId : undefined,
    };
  } catch {
    return empty;
  }
}

export function KreaWorkbenchPage({
  modelProfiles,
  remoteEnabled = false,
}: {
  modelProfiles?: ModelProfileOption[];
  remoteEnabled?: boolean;
}) {
  const choices = kreaModelProfileChoices(modelProfiles);
  const defaultModel = choices[0]?.id || "krea2_turbo_int8";
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const workspaceId = searchParams.get("workspace") || "";
  const storageKey = workspaceId ? `${BASE_STORAGE_KEY}:ws:${workspaceId}` : BASE_STORAGE_KEY;

  const [workspace, setWorkspace] = useState<ConversationRecord | null>(null);
  const [draft, setDraft] = useState<KreaDraft>(() => loadDraft(storageKey, defaultModel));
  const [targets, setTargets] = useState<GenerationTarget[]>([]);
  const [rightPane, setRightPane] = useState<"text" | "source" | "results">("text");
  const [negativeOpen, setNegativeOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [exploreOpen, setExploreOpen] = useState(false);
  const [toolsSection, setToolsSection] = useState<"parameters" | "resources" | "suggestions" | undefined>(undefined);
  const [parametersPending, setParametersPending] = useState(false);
  const [assistBusy, setAssistBusy] = useState(false);
  const [generationBusy, setGenerationBusy] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [error, setError] = useState("");
  const [run, setRun] = useState<GenerationRunRecord | null>(null);
  const [intent, setIntent] = useState<GenerationIntentRecord | null>(null);

  const mounted = useRef(true);
  const assistTicket = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      /* Ignore storage quota issues. */
    }
  }, [storageKey, draft]);

  useEffect(() => {
    if (!workspaceId) {
      setWorkspace(null);
      setDraft(loadDraft(BASE_STORAGE_KEY, defaultModel));
      return;
    }
    const controller = new AbortController();
    void apiRequest<ConversationRecord>(`/api/v3/workspaces/${encodeURIComponent(workspaceId)}`, {
      signal: controller.signal,
    })
      .then((record) => {
        if (!mounted.current || !record?.draft) return;
        if (!isKreaModel(record.draft.model_profile, modelProfiles)) return;
        setWorkspace(record);
        setDraft(loadDraft(`${BASE_STORAGE_KEY}:ws:${record.id}`, defaultModel, record));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [workspaceId, defaultModel, modelProfiles]);

  useEffect(() => {
    if (!remoteEnabled) {
      setTargets([]);
      return;
    }
    const controller = new AbortController();
    const fetchTargets = (signal?: AbortSignal) => {
      void apiRequest<GenerationTargetListResponse>(
        `/api/v3/generation-targets?model_profile=${encodeURIComponent(draft.model)}`,
        signal ? { signal } : undefined,
      )
        .then((res) => {
          if (mounted.current) setTargets(res.items || []);
        })
        .catch(() => {
          if (mounted.current) setTargets([]);
        });
    };
    fetchTargets(controller.signal);
    const unsub = subscribeColabReconnected(() => fetchTargets());
    return () => {
      controller.abort();
      unsub();
    };
  }, [remoteEnabled, draft.model]);

  const modelDef = defaultsFor(draft.model);
  const available = !modelProfiles?.length || modelProfiles.some((p) => p.id === draft.model);
  const compatible = targets.filter((t) => t.compatible_model_profiles.includes(draft.model));
  const uniqueWorkflows = compatible.filter(
    (item, idx, list) => list.findIndex((other) => other.workflow_profile_id === item.workflow_profile_id) === idx,
  );
  const envId =
    compatible.some((t) => t.remote_profile_id === draft.environment)
      ? draft.environment
      : compatible.find((t) => targetReady(t))?.remote_profile_id || compatible[0]?.remote_profile_id || "";

  const target =
    compatible.find((t) => t.remote_profile_id === envId && t.workflow_profile_id === draft.configuration.workflow.id) ||
    compatible.find((t) => t.remote_profile_id === envId && targetReady(t)) ||
    compatible.find((t) => t.remote_profile_id === envId) ||
    compatible.find((t) => targetReady(t)) ||
    compatible[0];

  const workflowId = target?.workflow_profile_id || draft.configuration.workflow.id || modelDef.workflowId;
  const schema = target?.parameter_schema || kreaSchema(draft.model, workflowId, target?.template_revision || "");
  const configuration: CreationConfiguration =
    target && draft.configuration.workflow.revision !== (target.template_revision || "")
      ? rebaseConfiguration(draft.configuration, { ...target, parameter_schema: schema })
      : draft.configuration;

  const resolved = resolveConfiguration(configuration, schema);
  const width = Number(resolved.values.width);
  const height = Number(resolved.values.height);
  const dimensionsValid = width > 0 && height > 0 && width % 16 === 0 && height % 16 === 0;
  const readyWorkflow = Boolean(target && targetReady(target));
  const loraPrep = useLoraPreparation(envId, configuration.resourceRequirements);
  const policy: ExecutionPolicy =
    draft.executionPolicy?.mode === "auto" && Boolean(workspace)
      ? draft.executionPolicy
      : envId
        ? { mode: "pinned", environmentId: envId }
        : { mode: "auto", preferredEnvironmentIds: [] };

  const activeOutput = draft.mode === "raw" ? draft.source : draft.adopted ? draft.output : "";
  const gallerySource = workspace?.draft.gallery_source || null;
  const guidance = negativeGuidance(draft.model);

  function switchModel(nextModel: string) {
    if (generationBusy || Boolean(draft.pending) || nextModel === draft.model) return;
    setError("");
    setDraft((prev) => ({
      ...prev,
      model: nextModel,
      configuration: makeConfiguration(nextModel),
    }));
  }

  function selectWorkflow(nextWorkflowId: string) {
    if (generationBusy || Boolean(draft.pending)) return;
    const nextTarget = compatible.find((t) => t.workflow_profile_id === nextWorkflowId);
    setDraft((prev) => ({
      ...prev,
      configuration: nextTarget
        ? rebaseConfiguration(prev.configuration, nextTarget)
        : makeConfiguration(prev.model, nextWorkflowId),
    }));
  }

  function applyAspect(w: number, h: number) {
    if (generationBusy || Boolean(draft.pending)) return;
    const withW = setParameter(configuration, "width", w);
    const withWH = setParameter(withW, "height", h);
    setDraft((prev) => ({ ...prev, configuration: withWH }));
  }

  async function assist() {
    const activeSource = draft.outputEdited && draft.output.trim() ? draft.output : draft.source;
    if (draft.mode === "raw" || !activeSource.trim() || assistBusy) return;
    const ticket = ++assistTicket.current;
    setAssistBusy(true);
    setError("");
    try {
      const result = await apiRequest<KreaSuggestion>("/api/v3/krea/prompt-assist", {
        method: "POST",
        body: JSON.stringify({
          source_text: activeSource,
          negative_prompt: draft.negative,
          mode: draft.mode,
          model_profile: draft.model,
          ...(draft.mode === "style" ? { style_preset: draft.stylePreset } : {}),
        }),
      });
      if (!mounted.current || ticket !== assistTicket.current) return;
      setDraft((prev) => ({
        ...prev,
        suggestion: result,
        suggestionAdopted: false,
      }));
      setToolsSection("suggestions");
      setToolsOpen(true);
    } catch (caught) {
      if (mounted.current && ticket === assistTicket.current) {
        setError(
          caught instanceof ApiClientError
            ? caught.message
            : "暂时无法获取 Krea 2 提示词辅助，请检查「设置」中的共享 LLM 配置；原文已保留。",
        );
      }
    } finally {
      if (mounted.current && ticket === assistTicket.current) setAssistBusy(false);
    }
  }

  async function createWorkspace() {
    if (creatingWorkspace || generationBusy || Boolean(draft.pending)) return;
    setCreatingWorkspace(true);
    setError("");
    try {
      const fresh = makeConfiguration(draft.model);
      const settings = {
        ...settingsFromConfiguration(fresh, defaultGenerationSettings(), kreaSchema(draft.model, fresh.workflow.id, "")),
        remote_profile_id: envId || null,
        execution_policy: envId
          ? { mode: "pinned" as const, environmentId: envId }
          : { mode: "auto" as const, preferredEnvironmentIds: [] },
      };
      const record = await apiRequest<ConversationRecord>("/api/v3/workspaces", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          title: "Krea 2 新创作",
          draft: { mode: "faithful", model_profile: draft.model, generation_settings: settings },
        }),
      });
      if (!mounted.current) return;
      navigate(workspaceUrl(record, modelProfiles));
    } catch (caught) {
      if (mounted.current) {
        setError(caught instanceof Error ? caught.message : "暂时无法新建 Krea 2 创作记录。");
      }
    } finally {
      if (mounted.current) setCreatingWorkspace(false);
    }
  }

  async function saveWorkspace(record: ConversationRecord, finalPositive: string): Promise<ConversationRecord> {
    const settings = {
      ...settingsFromConfiguration(configuration, record.draft.generation_settings || defaultGenerationSettings(), schema),
      remote_profile_id: policy.mode === "pinned" ? policy.environmentId : null,
      execution_policy: policy,
    };
    const requirements = editableRequirements(record);
    return apiRequest<ConversationRecord>(`/api/v3/workspaces/${encodeURIComponent(record.id)}`, {
      method: "PUT",
      body: JSON.stringify({
        revision: record.revision,
        title: record.title,
        draft: {
          model_profile: draft.model,
          mode: record.draft.mode,
          positive_text: draft.source,
          excluded_text: draft.negative,
          input_mode: "natural",
          natural_text: draft.source,
          selected_tags: [],
          suppressed_tags: [],
          requirements_edit: { ...requirements, loras: configuration.resourceRequirements },
          generation_settings: settings,
          ...(finalPositive.trim() ? { prompt_edit: { positive: finalPositive, negative: draft.negative } } : {}),
        },
      }),
    });
  }

  async function receiveIntent(request: () => Promise<GenerationIntentRecord>) {
    setGenerationBusy(true);
    setError("");
    try {
      const result = await request();
      if (!mounted.current) return;
      setIntent(result);
      if (result.state === "accepted" || result.state === "canceled") {
        setDraft((prev) => ({
          ...prev,
          pending: undefined,
          lastRunId: result.run_id || prev.lastRunId,
        }));
        if (result.state === "accepted" && result.run_id) {
          setRightPane("results");
        }
      }
    } catch (caught) {
      if (mounted.current) {
        setError(caught instanceof ApiClientError ? caught.message : "提交或恢复 Krea 2 任务失败，请重试。");
      }
    } finally {
      if (mounted.current) setGenerationBusy(false);
    }
  }

  async function generate(overrideOutput?: string) {
    const finalPositive = (typeof overrideOutput === "string" ? overrideOutput : activeOutput).trim();
    if (
      generationBusy ||
      Boolean(draft.pending) ||
      parametersPending ||
      !remoteEnabled ||
      !available ||
      !readyWorkflow ||
      !target ||
      loraPrep.blocked ||
      !finalPositive ||
      !resolved.valid ||
      !dimensionsValid
    ) {
      return;
    }
    setGenerationBusy(true);
    setError("");
    try {
      const saved = workspace ? await saveWorkspace(workspace, finalPositive) : null;
      if (!mounted.current) return;
      if (saved) setWorkspace(saved);

      const source = {
        ...(saved && saved.draft.compiled?.compiled_token
          ? {
              submission_kind: "conversational" as const,
              use_current_prompt: true,
              workspace_id: saved.id,
              workspace_revision: saved.revision,
              compiled_token: saved.draft.compiled.compiled_token,
            }
          : { submission_kind: "legacy" as const }),
        positive_prompt: finalPositive,
        negative_prompt: draft.negative.trim(),
        model_profile: draft.model,
        project_name: "KREA2",
        settings: configurationToGenerationPayload(configuration, schema),
        ...(!saved && configuration.resourceRequirements.length
          ? {
              lora_selection: configuration.resourceRequirements.map(
                ({ required: _required, source: _source, ...item }) => item,
              ),
            }
          : {}),
      };

      if (saved || policy.mode === "auto") {
        const clientRequestId = crypto.randomUUID();
        const pending: PendingGenerationIntent = {
          protocol: "intent-v1",
          clientRequestId,
          body: { source, creationConfiguration: { ...configuration }, executionPolicy: policy },
        };
        setDraft((prev) => ({ ...prev, pending }));
        const result = await createGenerationIntent(pending.body, clientRequestId);
        if (!mounted.current) return;
        setIntent(result);
        if (result.state === "accepted" || result.state === "canceled") {
          setDraft((prev) => ({
            ...prev,
            pending: undefined,
            lastRunId: result.run_id || prev.lastRunId,
          }));
          if (result.state === "accepted" && result.run_id) setRightPane("results");
        }
      } else {
        const created = await apiRequest<GenerationRunRecord>("/api/v3/direct-prompt/runs", {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            ...source,
            remote_profile_id: target.remote_profile_id,
            workflow_profile_id: target.workflow_profile_id,
          }),
        });
        if (!mounted.current) return;
        setRun(created);
        setDraft((prev) => ({ ...prev, lastRunId: created.id }));
        setRightPane("results");
      }
    } catch (caught) {
      if (mounted.current) {
        setError(caught instanceof ApiClientError ? caught.message : "提交 Krea 2 生成任务失败，请检查 Colab 连接状态。");
      }
    } finally {
      if (mounted.current) setGenerationBusy(false);
    }
  }

  const pendingSuggestion = Boolean(draft.suggestion && !draft.suggestionAdopted);
  const textStatus =
    draft.mode === "raw"
      ? "使用原文直出"
      : draft.adopted
        ? assistBusy
          ? "保留当前文本，正在获取新建议"
          : pendingSuggestion
            ? "保留当前文本，新建议待采用"
            : draft.outputEdited
              ? "已手动编辑出图文本"
              : "已采用辅助建议"
        : assistBusy
          ? "正在获取辅助建议"
          : draft.suggestion
            ? "建议待采用"
            : "尚未采用建议";

  const generationReason = creatingWorkspace
    ? "正在新建创作…"
    : generationBusy
      ? "正在提交 Krea 2 生成任务…"
      : draft.pending
        ? "请先继续或取消原请求"
        : parametersPending
          ? "生成参数有修改待确认"
          : !remoteEnabled
            ? "请先启用并配置 Colab 出图环境"
            : !available
              ? "当前未配置 Krea 2 模型"
              : !readyWorkflow
                ? "请选择已就绪的 Krea 2 执行环境"
                : draft.mode !== "raw" && !draft.adopted
                  ? "请先获取并采用辅助建议，或切换为原文直出"
                  : !activeOutput.trim()
                    ? "请填写画面自然语言描述"
                    : !dimensionsValid
                      ? "宽高必须为 16 的倍数"
                      : !resolved.valid
                        ? "请检查生成参数"
                        : loraPrep.blocked
                          ? loraPrep.message
                          : `使用 ${choices.find((c) => c.id === draft.model)?.label || draft.model} 生成图像`;

  return (
    <div className="moss-workbench krea-workbench">
      <header className="moss-header">
        <div>
          <span className="moss-eyebrow">12B DiT 自然语言生图</span>
          <h1>Krea 2 工作台</h1>
          <p>{workspace ? `来源：${workspace.title}` : modelDef.hint}</p>
        </div>
        <div className="moss-header-actions">
          <button
            type="button"
            disabled={creatingWorkspace || generationBusy || Boolean(draft.pending)}
            onClick={() => void createWorkspace()}
          >
            {creatingWorkspace ? "正在新建…" : "新建创作"}
          </button>
          <Link to="/settings">共享 LLM 与连接设置</Link>
        </div>
      </header>

      <div className="moss-studio">
        <div className="moss-tools">
          <label className="krea-inline-select">
            <span>模型</span>
            <select
              aria-label="Krea 2 模型"
              className="moss-style-select"
              value={draft.model}
              disabled={generationBusy || Boolean(draft.pending)}
              onChange={(e) => switchModel(e.target.value)}
            >
              {choices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <fieldset className="moss-modes" disabled={generationBusy || Boolean(draft.pending)}>
            <legend>处理方式</legend>
            {(
              [
                ["raw", "原文直出"],
                ["translate", "中译英精修"],
                ["expand", "镜头扩写"],
                ["style", "按风格扩写"],
              ] as const
            ).map(([mode, label]) => (
              <label key={mode} className={draft.mode === mode ? "is-selected" : ""}>
                <input
                  type="radio"
                  name="krea-mode"
                  checked={draft.mode === mode}
                  onChange={() => setDraft((d) => ({ ...d, mode }))}
                />
                {label}
              </label>
            ))}
          </fieldset>

          {draft.mode === "style" && (
            <select
              aria-label="Krea 2 画面风格"
              className="moss-style-select"
              value={draft.stylePreset}
              disabled={generationBusy || Boolean(draft.pending)}
              onChange={(e) => setDraft((d) => ({ ...d, stylePreset: e.target.value as KreaStylePresetId }))}
            >
              {KREA_STYLE_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          )}

          <div className="krea-aspect-chips" role="group" aria-label="快捷画幅">
            {KREA_ASPECT_PRESETS.map((preset) => {
              const selected = width === preset.width && height === preset.height;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={selected ? "is-selected" : ""}
                  disabled={generationBusy || Boolean(draft.pending)}
                  title={`${preset.width} × ${preset.height}`}
                  onClick={() => applyAspect(preset.width, preset.height)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <PromptToolsSheet
            open={toolsOpen}
            onOpenChange={(next) => {
              setToolsOpen(next);
              if (!next) setToolsSection(undefined);
            }}
            initialSection={toolsSection}
            sections={[
              {
                id: "parameters",
                label: "生成参数",
                summary: `${width} × ${height}`,
                content: (
                  <div className="moss-tool-content">
                    <h3>Krea 2 生成参数</h3>
                    <p className="moss-hint">{modelDef.hint}</p>
                    {uniqueWorkflows.length > 1 && (
                      <label>
                        Krea 2 出图工作流
                        <select
                          aria-label="Krea 2 出图工作流"
                          value={workflowId}
                          disabled={generationBusy || Boolean(draft.pending)}
                          onChange={(e) => selectWorkflow(e.target.value)}
                        >
                          {uniqueWorkflows.map((item) => (
                            <option key={item.workflow_profile_id} value={item.workflow_profile_id}>
                              {targetLabel(item, uniqueWorkflows)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <GenerationSettingsPanel
                      contextId={draft.model}
                      configuration={configuration}
                      schema={schema}
                      disabled={generationBusy || Boolean(draft.pending)}
                      recipes={target?.generation_recipes}
                      defaultRecipeId={target?.default_recipe_id || modelDef.recipeId}
                      fieldOptions={
                        target?.parameter_capabilities
                          ? Object.fromEntries(
                              Object.entries(target.parameter_capabilities)
                                .filter(([, v]) => v.options?.length)
                                .map(([k, v]) => [k, v.options]),
                            )
                          : undefined
                      }
                      onChange={(c) => setDraft((d) => ({ ...d, configuration: c }))}
                      onPendingChange={setParametersPending}
                      validateApply={(vals) =>
                        Number(vals.width) % 16 === 0 && Number(vals.height) % 16 === 0
                          ? undefined
                          : "宽高必须为 16 的倍数。"
                      }
                      loraContent={
                        <LoraResources
                          items={configuration.resourceRequirements}
                          model={draft.model}
                          family="krea"
                          target={target}
                          disabled={generationBusy || Boolean(draft.pending)}
                          preparation={loraPrep}
                          onChange={(items) =>
                            setDraft((d) => ({
                              ...d,
                              configuration: { ...configuration, resourceRequirements: items },
                            }))
                          }
                        />
                      }
                    />
                    {!dimensionsValid && <p role="alert">宽高必须为 16 的倍数。</p>}
                  </div>
                ),
              },
              {
                id: "resources",
                label: "云端资源",
                content: (
                  <div className="moss-tool-content">
                    <h3>模型与云端 Colab 资源</h3>
                    <p className="moss-hint">工作流：{workflowId}</p>
                    <CloudModelCatalogPanel
                      environmentId={envId || null}
                      configuration={configuration}
                      schema={schema}
                      disabled={generationBusy || Boolean(draft.pending)}
                      onEnvironmentRefreshed={loraPrep.retry}
                      onChange={(c) => setDraft((d) => ({ ...d, configuration: c }))}
                    />
                    <Link to="/workflows">管理资源与工作流</Link>
                  </div>
                ),
              },
              {
                id: "suggestions",
                label: "辅助建议",
                summary: draft.suggestion ? (draft.suggestionAdopted ? "已采用" : "待采用") : "可选",
                content: (
                  <div className="moss-tool-content">
                    <p className="moss-hint">
                      审阅并微调 AI 生成的 Krea 2 英文描述后，点击“采用建议”才会更新出图文本。
                    </p>
                    {draft.suggestion ? (
                      <section className="moss-suggestion">
                        <h3>审阅 Krea 2 建议文本</h3>
                        <label>
                          建议文本
                          <textarea
                            aria-label="Krea 2 建议文本"
                            rows={6}
                            value={draft.suggestion.positive}
                            onChange={(e) => {
                              const positive = e.target.value;
                              setDraft((d) => ({
                                ...d,
                                suggestion: { ...d.suggestion!, positive, manuallyEdited: true },
                                suggestionAdopted: false,
                              }));
                            }}
                          />
                        </label>
                        <ul>
                          {draft.suggestion.changes.map((s, idx) => (
                            <li key={idx}>{s}</li>
                          ))}
                        </ul>
                        {draft.suggestion.warnings.map((w, idx) => (
                          <p key={idx} role="status">
                            {w}
                          </p>
                        ))}
                        <div className="moss-suggestion-actions">
                          <button
                            type="button"
                            disabled={assistBusy}
                            onClick={() => {
                              setDraft((d) => ({
                                ...d,
                                adopted: true,
                                suggestionAdopted: true,
                                output: d.suggestion!.positive,
                                outputEdited: Boolean(d.suggestion!.manuallyEdited),
                              }));
                              setToolsOpen(false);
                              setToolsSection(undefined);
                            }}
                          >
                            采用建议
                          </button>
                          <button
                            type="button"
                            className="moss-suggestion-generate"
                            disabled={
                              assistBusy ||
                              generationBusy ||
                              parametersPending ||
                              !remoteEnabled ||
                              !available ||
                              !readyWorkflow ||
                              loraPrep.blocked ||
                              !draft.suggestion.positive.trim() ||
                              !resolved.valid ||
                              !dimensionsValid
                            }
                            onClick={() => {
                              const nextPositive = draft.suggestion!.positive;
                              setDraft((d) => ({
                                ...d,
                                adopted: true,
                                suggestionAdopted: true,
                                output: nextPositive,
                                outputEdited: Boolean(d.suggestion!.manuallyEdited),
                              }));
                              setToolsOpen(false);
                              setToolsSection(undefined);
                              void generate(nextPositive);
                            }}
                          >
                            采用并生成
                          </button>
                        </div>
                      </section>
                    ) : (
                      <p className="moss-hint">在顶部选择「中译英精修 / 镜头扩写 / 按风格扩写」并点击底部「获取建议」即可生成。</p>
                    )}
                  </div>
                ),
              },
            ]}
          />
        </div>

        <div className="moss-columns">
          <section className="moss-card" aria-label="Krea 2 原文编辑">
            <header className="moss-card-heading">
              <h2>画面描述原文</h2>
              <span>写中文想法或英文句子均可 · 忌堆砌质量标签</span>
            </header>
            <label className="moss-prompt-field">
              正向提示词
              <textarea
                aria-label="Krea 2 正向提示词"
                rows={8}
                value={draft.source}
                placeholder="可以直接写中文想法（再用「中译英精修 / 镜头扩写」转成 Krea 2 英文描述），或直接写英文完整句子..."
                onChange={(e) => setDraft((d) => ({ ...d, source: e.target.value }))}
              />
            </label>
            <MossNegativePrompt
              value={draft.negative}
              expanded={negativeOpen}
              onExpandedChange={setNegativeOpen}
              onChange={(next) => setDraft((d) => ({ ...d, negative: next }))}
              disabled={generationBusy || Boolean(draft.pending)}
            />
            <div className="moss-output-actions">
              {guidance.text && (
                <button
                  type="button"
                  disabled={generationBusy || Boolean(draft.pending)}
                  onClick={() => {
                    setDraft((d) => ({ ...d, negative: guidance.text }));
                    setNegativeOpen(true);
                  }}
                >
                  填入推荐排除词
                </button>
              )}
              <span className="moss-hint">{guidance.note}</span>
            </div>
          </section>

          <section className="moss-card" aria-label="Krea 2 出图与结果工作区">
            <div className="moss-result-tabs" role="tablist" aria-label="出图文本与结果">
              <button
                id="krea-text-tab"
                type="button"
                role="tab"
                aria-selected={rightPane === "text"}
                aria-controls="krea-text-pane"
                onClick={() => setRightPane("text")}
              >
                出图文本
              </button>
              {gallerySource && (
                <button
                  id="krea-source-tab"
                  type="button"
                  role="tab"
                  aria-selected={rightPane === "source"}
                  aria-controls="krea-source-pane"
                  onClick={() => setRightPane("source")}
                >
                  来源原图
                </button>
              )}
              <button
                id="krea-results-tab"
                type="button"
                role="tab"
                aria-selected={rightPane === "results"}
                aria-controls="krea-results-pane"
                onClick={() => setRightPane("results")}
              >
                生成结果
              </button>
            </div>

            <div
              id="krea-text-pane"
              role="tabpanel"
              aria-labelledby="krea-text-tab"
              className="moss-text-pane"
              hidden={rightPane !== "text"}
            >
              <header className="moss-card-heading">
                <h2>确认出图文本</h2>
                <span
                  role="status"
                  aria-label="本次出图文本状态"
                  className={draft.mode !== "raw" && !draft.adopted ? "moss-text-status is-pending" : "moss-text-status"}
                >
                  {textStatus}
                </span>
              </header>
              <label className="moss-prompt-field">
                本次出图文本
                <textarea
                  aria-label="本次出图文本"
                  rows={8}
                  readOnly={draft.mode === "raw" || !draft.adopted}
                  value={activeOutput}
                  placeholder={
                    draft.mode === "raw"
                      ? "左侧原文会直接提交给 Krea 2"
                      : "点击底部「获取建议」并采用后，最终英文出图文本会显示在这里并支持手改"
                  }
                  onChange={(e) => {
                    const text = e.target.value;
                    setDraft((d) => ({
                      ...d,
                      output: text,
                      outputEdited:
                        !d.suggestionAdopted || text !== d.suggestion?.positive || Boolean(d.suggestion?.manuallyEdited),
                    }));
                  }}
                />
              </label>
              <div className="moss-output-actions">
                {draft.mode !== "raw" && (
                  <button type="button" onClick={() => setDraft((d) => ({ ...d, mode: "raw" }))}>
                    使用原文
                  </button>
                )}
                {draft.suggestion && (
                  <button
                    type="button"
                    onClick={() => {
                      setToolsSection("suggestions");
                      setToolsOpen(true);
                    }}
                  >
                    审阅辅助建议
                  </button>
                )}
                <span className="moss-hint">
                  工作流：{workflowId} · {readyWorkflow ? "云端已就绪" : "待连接/刷新云端目录"}
                </span>
              </div>
            </div>

            {gallerySource && (
              <div
                id="krea-source-pane"
                role="tabpanel"
                aria-labelledby="krea-source-tab"
                className="moss-results-pane"
                hidden={rightPane !== "source"}
              >
                {rightPane === "source" && <GallerySourcePreview source={gallerySource} />}
              </div>
            )}

            <div
              id="krea-results-pane"
              role="tabpanel"
              aria-labelledby="krea-results-tab"
              className="moss-results-pane"
              hidden={rightPane !== "results"}
            >
              {rightPane === "results" && <MossGenerationResults runId={draft.lastRunId} family="krea" />}
            </div>
          </section>
        </div>

        <footer className="moss-dock" aria-label="Krea 2 出图操作">
          <div className="moss-dock-status">
            {error && <p role="alert">{error}</p>}
            <div className="moss-receipts">
              {run && intent?.state !== "accepted" && (
                <p role="status">
                  任务已接受：{run.id} · {run.status_message || run.state} <Link to="/generate">查看任务</Link> ·{" "}
                  <Link to="/gallery">前往画廊</Link>
                </p>
              )}
              {intent?.state === "accepted" && (
                <p role="status">
                  任务已接受：{intent.run_id} <Link to="/generate">查看任务</Link> ·{" "}
                  <Link to="/gallery">前往画廊</Link>
                </p>
              )}
            </div>
          </div>
          <div className="moss-dock-controls">
            <div className="moss-environment">
              <ExecutionEnvironmentControl
                allowAutomatic={Boolean(workspace)}
                policy={policy}
                environments={[...new Map(compatible.map((t) => [t.remote_profile_id, t])).values()].map((t) => ({
                  id: t.remote_profile_id,
                  display_name: t.remote_display_name,
                }))}
                onChange={(p) => {
                  setDraft((d) => ({
                    ...d,
                    environment: p.mode === "pinned" ? p.environmentId : "",
                    executionPolicy: p,
                  }));
                }}
                intent={intent}
                disabled={generationBusy}
                onRetry={() => intent && void receiveIntent(() => retryGenerationIntent(intent.id))}
                onCancel={() => intent && void receiveIntent(() => cancelGenerationIntent(intent.id))}
                onConfirmAssets={(id) => {
                  if (intent) {
                    void receiveIntent(async () => {
                      await confirmEnvironmentAssets(
                        id,
                        draft.pending?.body.creationConfiguration.workflow || configuration.workflow,
                        intent.id,
                      );
                      return retryGenerationIntent(intent.id);
                    });
                  }
                }}
                onRebuilt={
                  draft.pending
                    ? (id) => {
                        void markEnvironmentRebuilt(id)
                          .then(() => setError("环境已标记重建，请重新核验当前资源映射。"))
                          .catch(() => setError("无法标记环境重建。"));
                      }
                    : undefined
                }
              />
            </div>
            <span className="moss-condition-summary">
              {width} × {height} · {resolved.values.batch_size} 张 · {resolved.values.steps} 步 · CFG {resolved.values.cfg}
            </span>
            <div className="moss-dock-actions">
              <span role="status" id="krea-generation-reason">
                {generationReason}
              </span>
              {parametersPending && (
                <button
                  type="button"
                  onClick={() => {
                    setToolsSection("parameters");
                    setToolsOpen(true);
                  }}
                >
                  确认生成参数
                </button>
              )}
              <button
                type="button"
                className="moss-assist"
                disabled={assistBusy || generationBusy || Boolean(draft.pending) || (!draft.source.trim() && !activeOutput.trim())}
                onClick={() => setExploreOpen(true)}
              >
                多方向探索
              </button>
              <button
                type="button"
                className={`moss-assist${draft.mode !== "raw" && !draft.adopted ? " is-primary" : ""}`}
                disabled={assistBusy || draft.mode === "raw" || !(draft.outputEdited && draft.output.trim() ? draft.output : draft.source).trim()}
                onClick={() => void assist()}
              >
                {assistBusy ? "正在获取建议…" : "获取建议"}
              </button>
              {draft.pending ? (
                <button
                  type="button"
                  disabled={generationBusy}
                  onClick={() => draft.pending && void receiveIntent(() => recoverGenerationIntent(draft.pending!))}
                >
                  继续原请求
                </button>
              ) : (
                <button
                  type="button"
                  className="moss-generate"
                  aria-describedby="krea-generation-reason"
                  disabled={
                    generationBusy ||
                    parametersPending ||
                    !remoteEnabled ||
                    !available ||
                    !readyWorkflow ||
                    loraPrep.blocked ||
                    !activeOutput.trim() ||
                    !resolved.valid ||
                    !dimensionsValid
                  }
                  onClick={() => void generate()}
                >
                  生成图像
                </button>
              )}
            </div>
          </div>
        </footer>
        <DirectionExplorationModal
          open={exploreOpen}
          family="krea"
          familyLabel="Krea 2"
          scopeKey={workspace?.id || "standalone"}
          initialSourceText={draft.outputEdited && draft.output.trim() ? draft.output : draft.source}
          currentPositive={activeOutput}
          currentNegative={draft.negative}
          currentModelProfile={draft.model}
          currentModelLabel={choices.find((c) => c.id === draft.model)?.label || draft.model}
          stylePreset={draft.stylePreset}
          allTargets={targets}
          currentTarget={target || null}
          preferredEnvironmentId={envId || null}
          baseSettings={resolved.valid ? configurationToGenerationPayload(configuration, schema) : (resolved.values as Record<string, unknown>)}
          projectName="KREA2"
          loraSelection={
            configuration.resourceRequirements.length
              ? configuration.resourceRequirements.map(({ required: _required, source: _source, ...item }) => item)
              : undefined
          }
          canGenerate={Boolean(
            remoteEnabled &&
              available &&
              readyWorkflow &&
              target &&
              !loraPrep.blocked &&
              resolved.valid &&
              dimensionsValid,
          )}
          cannotGenerateReason={generationReason}
          onClose={() => setExploreOpen(false)}
          onAdopt={(dir) => {
            setDraft((d) => ({
              ...d,
              mode: d.mode === "raw" ? "expand" : d.mode,
              adopted: true,
              suggestionAdopted: false,
              output: dir.positive,
              outputEdited: true,
              negative: dir.negative,
            }));
            setRightPane("text");
          }}
          onAdoptAndRefine={(dir) => {
            setDraft((d) => ({
              ...d,
              mode: d.mode === "raw" ? "expand" : d.mode,
              adopted: true,
              suggestionAdopted: false,
              output: dir.positive,
              outputEdited: true,
              negative: dir.negative,
            }));
            void generate(dir.positive);
          }}
        />
      </div>
    </div>
  );
}
