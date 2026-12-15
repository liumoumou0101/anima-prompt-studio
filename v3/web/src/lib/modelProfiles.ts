import type {ModelProfileOption, GenerationTarget, WorkbenchGenerationSettings} from "./types";

export const LEGACY_AESTHETIC = "anima_aesthetic_v1";
export const MOSS_IMAGE_MODEL = "moss_image_sft_int8";

export const KREA_MODEL_PROFILES: ModelProfileOption[] = [
  {id: "krea2_turbo_int8", display_name: "Krea 2 Turbo INT8", variant: "turbo", family: "krea"},
  {id: "krea2_raw_int8", display_name: "Krea 2 Raw INT8", variant: "base", family: "krea"},
  {id: "moody_krea2_mix_v3_uncensored_fp8", display_name: "Moody Krea 2 Mix v3 Uncensored (FP8)", variant: "turbo", family: "krea"},
];
export const KREA_MODEL_IDS = new Set(KREA_MODEL_PROFILES.map(item => item.id));

export const BUILT_IN_MODEL_PROFILES: ModelProfileOption[] = [
  {id: "anima_base_v1", display_name: "ANIMA Base", variant: "base"},
  {id: "anima_aesthetic_v1_0", display_name: "ANIMA Aesthetic v1.0", variant: "aesthetic"},
  {id: "anima_aesthetic_v1_1", display_name: "ANIMA Aesthetic v1.1", variant: "aesthetic"},
  {id: "anima_turbo_v1", display_name: "ANIMA Turbo", variant: "turbo"},
  {id: "anima_turbo_v1_1", display_name: "ANIMA Turbo v1.1", variant: "turbo"},
  {id: "anima_turbo_v1_2", display_name: "ANIMA Turbo v1.2", variant: "turbo"},
  {id: "anima_turbo_v1_2b", display_name: "ANIMA Turbo v1.2b", variant: "turbo"},
  {id: "animayume_v1_0_final", display_name: "AnimaYume v1.0 Final", variant: "community"},
  {id: "anima_2_9b_preview_v1", display_name: "Anima 2.9B Preview v1", variant: "community"},
  {id: "miaomiao_harem_anima_2_9b_beta_1_1", display_name: "MiaoMiao Harem ANIMA 2.9B Beta 1.1", variant: "community"},
  {id: "animayume_v1_5_base", display_name: "AnimaYume v1.5 Base", variant: "community"},
  {id: "miaomiao_harem_anima_v1_6", display_name: "MiaoMiao Harem ANIMA v1.6", variant: "community"},
  {id: "wai_anima_v1_0", display_name: "WAI-ANIMA 1.0", variant: "community"},
];

export function isKreaModel(model: string, profiles?: ModelProfileOption[]): boolean {
  if (!model) return false;
  const family = profiles?.find(item => item.id === model)?.family;
  return family ? family === "krea" : KREA_MODEL_IDS.has(model);
}

export function isAnimaModel(model: string, profiles?: ModelProfileOption[]): boolean {
  if (!model || model === MOSS_IMAGE_MODEL || isKreaModel(model, profiles)) return false;
  const family = profiles?.find(item => item.id === model)?.family;
  return family ? family === "anima" : model === LEGACY_AESTHETIC || BUILT_IN_MODEL_PROFILES.some(item => item.id === model);
}

export function modelProfileChoices(modelProfiles?: ModelProfileOption[]) {
  const source = modelProfiles?.length ? modelProfiles : BUILT_IN_MODEL_PROFILES;
  const expanded = source.flatMap(item => item.id === LEGACY_AESTHETIC ? BUILT_IN_MODEL_PROFILES.filter(p => p.variant === "aesthetic") : [item]);
  return expanded.filter(item => isAnimaModel(item.id, expanded)).filter((item, index, items) => items.findIndex(p => p.id === item.id) === index)
    .map((item) => ({id: item.id, label: item.display_name}));
}

export function kreaModelProfileChoices(modelProfiles?: ModelProfileOption[]) {
  const source = modelProfiles?.length ? modelProfiles.filter(item => isKreaModel(item.id, modelProfiles)) : [];
  const list = source.length ? source : KREA_MODEL_PROFILES;
  return list.filter((item, index, items) => items.findIndex(p => p.id === item.id) === index)
    .map(item => ({id: item.id, label: item.display_name}));
}

export function allModelProfileChoices(modelProfiles?: ModelProfileOption[]) {
  const defaults: ModelProfileOption[] = [
    ...BUILT_IN_MODEL_PROFILES,
    {id: MOSS_IMAGE_MODEL, display_name: "MOSS Image SFT INT8", variant: "community", family: "moss"},
    ...KREA_MODEL_PROFILES,
  ];
  const source = modelProfiles?.length ? modelProfiles : defaults;
  const expanded = source.flatMap(item => item.id === LEGACY_AESTHETIC ? BUILT_IN_MODEL_PROFILES.filter(p => p.variant === "aesthetic") : [item]);
  return expanded.filter((item, index, items) => items.findIndex(p => p.id === item.id) === index)
    .map((item) => ({id: item.id, label: item.display_name}));
}

export function resolveLegacyAesthetic(model: string, settings: WorkbenchGenerationSettings, targets: GenerationTarget[]) {
  if (model !== LEGACY_AESTHETIC) return;
  const workflow = settings.creation_configuration?.workflow.id ?? settings.workflow_profile_id;
  const target = targets.find(item => item.remote_profile_id === settings.remote_profile_id && item.workflow_profile_id === workflow);
  if (!target) return;
  const versions = target.compatible_model_profiles.filter(id => ["anima_aesthetic_v1_0", "anima_aesthetic_v1_1"].includes(id));
  if (versions.length === 1) return {model: versions[0], target};
}
