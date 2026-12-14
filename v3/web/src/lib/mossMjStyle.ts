import { libraryRequirement, type LibraryLora } from "./loraLibrary";
import type { CreationConfiguration, GenerationTarget, RequirementLora } from "./types";

export const MOSS_STANDARD_WORKFLOW = "v3_moss_image_sft_int8";
export const MOSS_MJ_MERGE_WORKFLOW = "v3_moss_mj_merge_int8";
export const MOSS_STANDARD_RECIPE_ID = "moss_baseline";
export const MOSS_MJ_RECIPE_ID = "moss_mj_film";

export const MOSS_STANDARD_SAMPLING = {
  steps: 30,
  cfg: 3.0,
  sampler: "euler",
  scheduler: "sgm_uniform",
} as const;

export const MOSS_MJ_SAMPLING = {
  steps: 35,
  cfg: 2.5,
  sampler: "euler",
  scheduler: "simple",
} as const;

export const MOSS_MJ_NEGATIVE_PRESET =
  "塑料感皮肤、过度磨皮、廉价3D渲染、生硬HDR、平涂色块、畸形手指、模糊杂乱文字";

export const MOSS_MJ_LORA_SPECS = [
  {
    key: "feverdream",
    label: "FeverDream 氛围光影",
    fileName: "feverdream-epoch-07.safetensors",
    sha256: "9a133e9b1db7a135516b8747ea4cf4e95c70d5fdec0e4e89bb5765504b8eb9dc",
    weight: 0.5,
  },
  {
    key: "tjfilm",
    label: "TJFilmMoss 电影胶片",
    fileName: "TJFilmMoss_V1.safetensors",
    sha256: "1c08050f20869c0be01102118caeeaf9b3d405bd1ec529f67d80495924cbe51d",
    weight: 0.7,
  },
] as const;

export type MossMjLoraKey = (typeof MOSS_MJ_LORA_SPECS)[number]["key"];

export type MossMjPresetId =
  | "mj_film"
  | "mj_dream"
  | "mj_watercolor"
  | "mj_storybook"
  | "mj_poster"
  | "mj_editorial";

export interface MossMjStylePreset {
  id: MossMjPresetId;
  label: string;
  shortLabel: string;
  loraBadge: string;
  description: string;
  loras: ReadonlyArray<{ key: MossMjLoraKey; weight: number }>;
  negativePreset: string;
}

export const MOSS_MJ_STYLE_PRESETS: readonly MossMjStylePreset[] = [
  {
    id: "mj_film",
    label: "电影胶片",
    shortLabel: "电影胶片",
    loraBadge: "FeverDream 0.5 + TJFilm 0.7",
    description: "旧相纸、冷暖阴影层次、35mm 自然颗粒与电影氛围（提示词可含触发词 vifilm）。",
    loras: [
      { key: "feverdream", weight: 0.5 },
      { key: "tjfilm", weight: 0.7 },
    ],
    negativePreset: MOSS_MJ_NEGATIVE_PRESET,
  },
  {
    id: "mj_dream",
    label: "梦核幻想",
    shortLabel: "梦核幻想",
    loraBadge: "仅 FeverDream 0.75",
    description: "清晨薄雾、超现实柔光晕染与复古梦境情绪，不挂写实胶片 LoRA，适合奇幻/情绪大片。",
    loras: [{ key: "feverdream", weight: 0.75 }],
    negativePreset: "生硬数码锐化、平淡棚拍白光、廉价塑料质感、杂乱水印、畸形肢体",
  },
  {
    id: "mj_watercolor",
    label: "素纸淡彩 · 插画",
    shortLabel: "素纸淡彩",
    loraBadge: "纯融合 · 不挂写实 LoRA",
    description: "透明水彩薄洗、细纸纹、灰褐轻线条与呼吸留白；按作者建议关闭写实 LoRA。",
    loras: [],
    negativePreset: "照片级皮肤毛孔、3D塑料渲染、过饱和荧光霓虹、生硬镜面高光、杂乱水印",
  },
  {
    id: "mj_storybook",
    label: "清线绘本 · 彩铅",
    shortLabel: "清线绘本",
    loraBadge: "纯融合 · 不挂写实 LoRA",
    description: "手工感清线轮廓、彩铅短小笔触交叠、透出纸粒与有限色阶，适合故事插画与角色绘本。",
    loras: [],
    negativePreset: "写实照片肤质、单反散景光斑、3D CG渲染、厚重塑料反光、杂乱文字水印",
  },
  {
    id: "mj_poster",
    label: "两色刊印 · 复古海报",
    shortLabel: "复古海报",
    loraBadge: "纯融合 · 不挂写实 LoRA",
    description: "有限油墨印色、稀疏网点与纸纤维质感，搭配干净留白版式，极适合封面与中文字海报。",
    loras: [],
    negativePreset: "照片级光滑渐变、写实镜面皮肤、复杂凌乱背景、错乱小字、廉价3D阴影",
  },
  {
    id: "mj_editorial",
    label: "静物商业 · 木桌午后",
    shortLabel: "静物商业",
    loraBadge: "轻度 TJFilm 0.45",
    description: "单向暖日光、木纹/陶瓷/亚麻真实肌理与柔和接触阴影，适合商品静物、美食与空间。",
    loras: [{ key: "tjfilm", weight: 0.45 }],
    negativePreset: "廉价荧光霓虹、过度HDR锐化、杂乱反光、塑料假质感、模糊畸变文字",
  },
] as const;

export const MOSS_LAYOUT_PRESETS = [
  { id: "", label: "不指定（由原文决定）" },
  { id: "edge_subject", label: "靠边主角 · 侧边留文案区" },
  { id: "small_breath", label: "小主体大呼吸 · 环境情绪留白" },
  { id: "top_still_bottom_move", label: "上静下动 · 稳定背景衬动作" },
  { id: "foreground_frame", label: "前景遮挡引导 · 视线聚焦中景" },
  { id: "trio_group", label: "三物成组 · 静物高低层次" },
  { id: "bottom_caption", label: "下缘题签 · 上图下留信息带" },
] as const;

export const MOSS_PALETTE_PRESETS = [
  { id: "", label: "不指定（自然光色）" },
  { id: "faded_poster", label: "晒褪海报（深蓝灰 / 米白 / 砖红）" },
  { id: "frost_morning", label: "霜白清晨（灰蓝 / 霜白 / 藕粉）" },
  { id: "night_platform", label: "夜幕站台（夜蓝 / 青灰 / 琥珀灯）" },
  { id: "bean_kitchen", label: "豆绿厨房（豆绿 / 米杏 / 暖姜黄）" },
  { id: "mist_rose_navy", label: "雾粉夜蓝（夜蓝 / 柔雾粉 / 玫瑰红）" },
  { id: "brick_afternoon", label: "红砖午后（红砖 / 暖奶白 / 灰绿）" },
  { id: "old_green_glass", label: "旧绿玻璃（墨绿 / 灰白 / 旧黄铜）" },
  { id: "faded_cedar", label: "褪色橙木（胡桃木 / 米纸 / 陶橙）" },
] as const;

export function getMossMjPreset(id: string | undefined | null): MossMjStylePreset {
  return MOSS_MJ_STYLE_PRESETS.find((preset) => preset.id === id) || MOSS_MJ_STYLE_PRESETS[0];
}

function baseFileName(value: string | undefined | null): string {
  return (value || "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
}

export function isMjLoraItem(item: RequirementLora): boolean {
  const sha = (item.sha256 || "").toLowerCase();
  const base = baseFileName(item.file_name);
  return MOSS_MJ_LORA_SPECS.some(
    (spec) => (sha && sha === spec.sha256) || (base && base === spec.fileName.toLowerCase()),
  );
}

export function isMjStyleActive(configuration: CreationConfiguration): boolean {
  return (
    configuration.workflow.id === MOSS_MJ_MERGE_WORKFLOW ||
    configuration.baseRecipeId === MOSS_MJ_RECIPE_ID ||
    configuration.resourceRequirements.some((item) => item.enabled !== false && isMjLoraItem(item))
  );
}

export function matchPresetLorasFromLibrary(
  presetId: MossMjPresetId,
  libraryItems: LibraryLora[],
  current: RequirementLora[],
): { items: RequirementLora[]; matchedLabels: string[]; missingLabels: string[]; expectedCount: number } {
  const preset = getMossMjPreset(presetId);
  const preserved = current.filter((item) => !isMjLoraItem(item));
  const added: RequirementLora[] = [];
  const matchedLabels: string[] = [];
  const missingLabels: string[] = [];

  for (const desired of preset.loras) {
    const spec = MOSS_MJ_LORA_SPECS.find((item) => item.key === desired.key);
    if (!spec) continue;
    const asset = libraryItems.find(
      (candidate) =>
        candidate.valid &&
        candidate.present &&
        (candidate.sha256.toLowerCase() === spec.sha256 ||
          baseFileName(candidate.relative_path) === spec.fileName.toLowerCase() ||
          baseFileName(candidate.file_name) === spec.fileName.toLowerCase()),
    );
    if (!asset) {
      missingLabels.push(`${spec.label} (${spec.fileName})`);
      continue;
    }
    const requirement = libraryRequirement(asset);
    added.push({
      ...requirement,
      weight: desired.weight,
      clip_weight: null,
      enabled: true,
    });
    matchedLabels.push(`${spec.label} (${desired.weight})`);
  }

  return {
    items: [...preserved, ...added],
    matchedLabels,
    missingLabels,
    expectedCount: preset.loras.length,
  };
}

export function matchMjLorasFromLibrary(
  libraryItems: LibraryLora[],
  current: RequirementLora[],
): { items: RequirementLora[]; matchedLabels: string[]; missingLabels: string[] } {
  const { items, matchedLabels, missingLabels } = matchPresetLorasFromLibrary("mj_film", libraryItems, current);
  return { items, matchedLabels, missingLabels };
}

export function stripMjLoraRequirements(current: RequirementLora[]): RequirementLora[] {
  return current.filter((item) => !isMjLoraItem(item));
}

export function mergeMjNegativePrompt(current: string, negativePreset = MOSS_MJ_NEGATIVE_PRESET): string {
  const trimmed = current.trim();
  if (!trimmed) return negativePreset;
  if (trimmed.includes(negativePreset)) return current;
  const separator = /[，,、。；;]$/.test(trimmed) ? "" : "，";
  return `${trimmed}${separator}${negativePreset}`;
}

export function applyMossStyleConfiguration(
  configuration: CreationConfiguration,
  style: "standard" | "mj",
  options: {
    workflowId?: string;
    target?: GenerationTarget;
    resourceRequirements?: RequirementLora[];
  } = {},
): CreationConfiguration {
  const nextWorkflowId =
    options.workflowId ||
    (style === "standard" ? MOSS_STANDARD_WORKFLOW : configuration.workflow.id || MOSS_STANDARD_WORKFLOW);
  const nextSampling = style === "mj" ? MOSS_MJ_SAMPLING : MOSS_STANDARD_SAMPLING;
  const nextRecipeId = style === "mj" ? MOSS_MJ_RECIPE_ID : MOSS_STANDARD_RECIPE_ID;
  const nextOverrides = { ...configuration.parameterOverrides };
  delete nextOverrides.steps;
  delete nextOverrides.cfg;
  delete nextOverrides.sampler;
  delete nextOverrides.scheduler;

  return {
    ...configuration,
    workflow: {
      id: nextWorkflowId,
      revision: options.target?.template_revision || (nextWorkflowId === configuration.workflow.id ? configuration.workflow.revision : ""),
    },
    baseRecipeId: nextRecipeId,
    recipeValues: {
      ...configuration.recipeValues,
      ...nextSampling,
    },
    parameterOverrides: nextOverrides,
    resourceRequirements:
      options.resourceRequirements !== undefined
        ? options.resourceRequirements
        : style === "standard"
          ? stripMjLoraRequirements(configuration.resourceRequirements)
          : configuration.resourceRequirements,
  };
}
