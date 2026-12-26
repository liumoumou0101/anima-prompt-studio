import type {CreationConfiguration, GenerationTarget, WorkbenchGenerationSettings, WorkflowParameterSchema} from "./types";
import {CORE_PARAMETER_KEYS, isDefaultGenerationSettings, legacyGenerationValues} from "./generationDefaults";
import {readAutoInjectLoraTriggers} from "./loraLibrary";
import {schemaForTarget, validateParameter} from "./workflowParameterSchema";
export type {CreationConfiguration, ExecutionPolicy} from "./types";

// Authoritative offline fallback baselines aligned with backend V3RuntimeProfiles & generation_recipes.py.
const OFFLINE_MODEL_BASELINES: Record<string, {baseRecipeId: string; values: Record<string, number | string>}> = {
  moss_image_sft_int8: {baseRecipeId: "moss_baseline", values: {width: 1024, height: 1024, steps: 30, cfg: 3.0, sampler: "euler", scheduler: "sgm_uniform"}},
  krea2_turbo_int8: {baseRecipeId: "krea2_turbo_baseline", values: {width: 1024, height: 1024, steps: 8, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  krea2_raw_int8: {baseRecipeId: "krea2_raw_official", values: {width: 1024, height: 1024, steps: 52, cfg: 3.5, sampler: "euler", scheduler: "simple"}},
  moody_krea2_mix_v3_uncensored_fp8: {baseRecipeId: "krea2_moody_baseline", values: {width: 1024, height: 1024, steps: 8, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  anima_base_v1: {baseRecipeId: "stable_baseline", values: {width: 896, height: 1152, steps: 30, cfg: 4.0, sampler: "er_sde", scheduler: "simple"}},
  anima_aesthetic_v1: {baseRecipeId: "stable_baseline", values: {width: 896, height: 1152, steps: 30, cfg: 4.0, sampler: "er_sde", scheduler: "simple"}},
  anima_aesthetic_v1_0: {baseRecipeId: "stable_baseline", values: {width: 896, height: 1152, steps: 30, cfg: 4.0, sampler: "er_sde", scheduler: "simple"}},
  anima_aesthetic_v1_1: {baseRecipeId: "stable_baseline", values: {width: 896, height: 1152, steps: 30, cfg: 4.0, sampler: "er_sde", scheduler: "simple"}},
  anima_turbo_v1: {baseRecipeId: "turbo_standard", values: {width: 896, height: 1152, steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  anima_turbo_v1_1: {baseRecipeId: "turbo_v11_baseline", values: {width: 896, height: 1152, steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  anima_turbo_v1_2: {baseRecipeId: "turbo_v12_baseline", values: {width: 896, height: 1152, steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  anima_turbo_v1_2b: {baseRecipeId: "turbo_v12b_baseline", values: {width: 896, height: 1152, steps: 10, cfg: 1.0, sampler: "euler", scheduler: "simple"}},
  animayume_v1_0_final: {baseRecipeId: "yume_creator", values: {width: 896, height: 1152, steps: 30, cfg: 5.5, sampler: "euler_ancestral", scheduler: "normal"}},
  animayume_v1_5_base: {baseRecipeId: "yume15_creator", values: {width: 896, height: 1152, steps: 30, cfg: 5.5, sampler: "euler_ancestral", scheduler: "normal"}},
  anima_2_9b_preview_v1: {baseRecipeId: "anima29_creator", values: {width: 896, height: 1152, steps: 30, cfg: 4.0, sampler: "euler", scheduler: "sgm_uniform"}},
  miaomiao_harem_anima_2_9b_beta_1_1: {baseRecipeId: "miaomiao_29b_creator", values: {width: 896, height: 1152, steps: 35, cfg: 4.5, sampler: "er_sde", scheduler: "normal"}},
  miaomiao_harem_anima_v1_6: {baseRecipeId: "miaomiao_creator", values: {width: 896, height: 1152, steps: 30, cfg: 4.5, sampler: "euler", scheduler: "normal"}},
  wai_anima_v1_0: {baseRecipeId: "wai_baseline", values: {width: 896, height: 1152, steps: 28, cfg: 4.0, sampler: "er_sde", scheduler: "simple"}},
};

function baselineForTarget(target?: GenerationTarget, modelProfile?: string) {
  const schema = schemaForTarget(target);
  const recipe = target?.generation_recipes?.find(item=>item.id===target.default_recipe_id) || target?.generation_recipes?.[0];
  const recipeValues = Object.fromEntries(schema.fields.map(field=>[field.key,field.default]));
  if (!target && modelProfile && OFFLINE_MODEL_BASELINES[modelProfile]) {
    const offline = OFFLINE_MODEL_BASELINES[modelProfile];
    for (const [key, value] of Object.entries(offline.values)) {
      if (schema.fields.some(field=>field.key===key)) recipeValues[key] = value;
    }
    return {baseRecipeId: offline.baseRecipeId, recipeValues, workflow: {id: "", revision: ""}};
  }
  for (const [key,value] of Object.entries(recipe?.parameters || {})) {
    if (schema.fields.some(field=>field.key===key)) recipeValues[key]=value;
  }
  return {baseRecipeId:recipe?.id || "custom",recipeValues,workflow:{id:target?.workflow_profile_id || "",revision:target?.template_revision || ""}};
}

export function rebaseConfiguration(current: CreationConfiguration, target?: GenerationTarget): CreationConfiguration {
  return {...current,...baselineForTarget(target, current.modelProfile)};
}

function newModelConfiguration(modelProfile: string, target?: GenerationTarget): CreationConfiguration {
  return {modelProfile,...baselineForTarget(target, modelProfile),parameterOverrides:{},resourceRequirements:[],seedMode:"random"};
}

export function configurationFromSettings(
  settings: WorkbenchGenerationSettings,
  modelProfile: string,
  target?: GenerationTarget,
  options: {initialize?:boolean;preserveSnapshot?:boolean} = {},
): CreationConfiguration {
  const active = settings.creation_configuration;
  const saved = settings.model_configurations?.[modelProfile];
  const current = active?.modelProfile === modelProfile ? active : saved;
  if (current?.modelProfile === modelProfile) {
    // Auto-heal old drafts that inherited ComfyUI's placeholder seed "0" as a fixed default without an explicit override.
    const healed = current.seedMode === "fixed"
      && !Object.hasOwn(current.parameterOverrides, "seed")
      && String(current.recipeValues.seed) === "0"
      ? {...current, seedMode: "random" as const, recipeValues: {...current.recipeValues, seed: "-1"}}
      : current;
    if (options.preserveSnapshot || !target) return healed;
    if (healed.workflow.id !== target.workflow_profile_id) return rebaseConfiguration(healed,target);
    if (healed.workflow.revision !== (target.template_revision || "")) {
      return {...healed,workflow:{...healed.workflow,revision:target.template_revision || ""}};
    }
    return healed;
  }
  if (active) return newModelConfiguration(modelProfile,target);
  if (!options.preserveSnapshot && (options.initialize || isDefaultGenerationSettings(settings))) {
    const initial=newModelConfiguration(modelProfile,target);
    const parameterOverrides:Record<string,number|string>={};
    const seedMode=String(settings.seed)==="-1"?"random":"fixed";
    if (seedMode==="fixed") parameterOverrides.seed=settings.seed;
    if (settings.batch_size!==initial.recipeValues.batch_size) parameterOverrides.batch_size=settings.batch_size;
    return {...initial,baseRecipeId:target?initial.baseRecipeId:settings.preset_id,parameterOverrides,seedMode};
  }
  const {preset_id: _preset, ...values} = legacyGenerationValues(settings);
  const savedSchema=settings.parameter_schema;
  const baseline=Object.fromEntries((savedSchema || schemaForTarget()).fields.map(field=>[field.key,field.default]));
  const coreValues = Object.fromEntries(Object.entries({width:settings.width,height:settings.height,...values}).filter(([,v])=>typeof v === "number" || typeof v === "string")) as Record<string,number|string>;
  // Old drafts do not record which fields were edited. Preserve all saved values
  // rather than inferring their provenance from today's defaults or recipes.
  const parameterOverrides = {...coreValues,...settings.workflow_parameter_overrides};
  const workflowId=settings.workflow_profile_id || savedSchema?.workflowId || (!options.preserveSnapshot?target?.workflow_profile_id:"") || "";
  const revision=!options.preserveSnapshot&&target&&workflowId===target.workflow_profile_id
    ?target.template_revision || "":savedSchema?.templateRevision || "";
  return {modelProfile, workflow:{id:workflowId,revision},
    baseRecipeId:settings.preset_id, recipeValues:baseline, parameterOverrides, resourceRequirements:[],seedMode:String(settings.seed) === "-1" ? "random":"fixed"};
}

export function resolveConfiguration(configuration: CreationConfiguration, schema: WorkflowParameterSchema) {
  const values: Record<string,number|string> = {};
  const errors: Record<string,string> = {};
  for (const field of schema.fields) {
    const value = field.key === "seed" && configuration.seedMode === "random" ? "-1" : configuration.parameterOverrides[field.key] ?? configuration.recipeValues[field.key] ?? field.default;
    values[field.key] = field.type === "seed" ? String(value) : value;
    const error = validateParameter(field, values[field.key]);
    if (error) errors[field.key] = error;
    if (field.readOnlyReason && value !== field.default) errors[field.key] = field.readOnlyReason;
  }
  for (const key of Object.keys(configuration.parameterOverrides)) if (!schema.fields.some(field=>field.key===key)) errors[key] = "当前工作流未声明此参数";
  return {values,errors,valid:Object.keys(errors).length===0};
}

export function setParameter(configuration: CreationConfiguration, key:string, value:number|string): CreationConfiguration {
  return {...configuration, ...(key==="seed"?{seedMode:String(value)==="-1"?"random" as const:"fixed" as const}:{}), parameterOverrides:{...configuration.parameterOverrides,[key]:value}};
}
export function resetParameter(configuration: CreationConfiguration, key:string): CreationConfiguration {
  const parameterOverrides = {...configuration.parameterOverrides}; delete parameterOverrides[key];
  return {...configuration,parameterOverrides,...(key==="seed"?{seedMode:String(configuration.recipeValues.seed??"-1")==="-1"?"random" as const:"fixed" as const}:{})};
}
export function resetAllParameters(
  configuration: CreationConfiguration,
  schema: WorkflowParameterSchema,
  defaultRecipe?: {id:string;parameters:object},
): CreationConfiguration {
  const recipeValues = Object.fromEntries(schema.fields.map(field=>[field.key, field.type === "seed" ? String(field.default) : field.default]));
  for (const [key,value] of Object.entries(defaultRecipe?.parameters || {})) {
    if (schema.fields.some(field=>field.key===key) && (typeof value === "number" || typeof value === "string")) recipeValues[key]=value;
  }
  const seedMode = String(recipeValues.seed ?? "-1") === "-1" ? "random" as const : "fixed" as const;
  return {
    ...configuration,
    baseRecipeId: defaultRecipe?.id || configuration.baseRecipeId,
    recipeValues,
    parameterOverrides: {},
    seedMode,
  };
}
export function recipeDifferences(configuration:CreationConfiguration, recipe:{parameters:Record<string,number|string>}, schema:WorkflowParameterSchema) {
  const current = resolveConfiguration(configuration,schema).values;
  return Object.entries(recipe.parameters).filter(([key,value])=>current[key]!==value).map(([key,to])=>({key,from:current[key],to}));
}
export function applyRecipe(configuration:CreationConfiguration, recipe:{id:string;parameters:Record<string,number|string>}): CreationConfiguration {
  const parameterOverrides = {...configuration.parameterOverrides};
  for (const key of Object.keys(recipe.parameters)) delete parameterOverrides[key];
  return {...configuration,baseRecipeId:recipe.id,recipeValues:{...configuration.recipeValues,...recipe.parameters},parameterOverrides};
}

// The active configuration lives only in creation_configuration. Replacing it,
// including when restoring a run, parks the departing model's last configuration.
export function inactiveModelConfigurations(
  settings: WorkbenchGenerationSettings,
  source: CreationConfiguration | undefined,
  nextModel: string,
): WorkbenchGenerationSettings["model_configurations"] {
  const inactive = {...settings.model_configurations};
  delete inactive[nextModel];
  if (source?.modelProfile && source.modelProfile !== nextModel) {
    inactive[source.modelProfile] = source;
  }
  return Object.keys(inactive).length ? inactive : undefined;
}

export function settingsFromConfiguration(configuration:CreationConfiguration, previous:WorkbenchGenerationSettings, schema:WorkflowParameterSchema): WorkbenchGenerationSettings {
  const {values,errors} = resolveConfiguration(configuration,schema);
  const core = Object.fromEntries(Object.entries(values).filter(([key])=>!errors[key] && CORE_PARAMETER_KEYS.some(field=>field===key)));
  const dimensionsChanged = (core.width ?? previous.width) !== previous.width || (core.height ?? previous.height) !== previous.height;
  return {...previous,...core,preset_id:configuration.baseRecipeId,aspect:dimensionsChanged?"custom":previous.aspect,workflow_profile_id:configuration.workflow.id,
    creation_configuration:configuration,model_configurations:inactiveModelConfigurations(previous,previous.creation_configuration,configuration.modelProfile),
    parameter_schema:schema,workflow_parameter_overrides:{...configuration.parameterOverrides}} as WorkbenchGenerationSettings;
}
export type GenerationParameterPayload = Pick<WorkbenchGenerationSettings,"preset_id"|"steps"|"cfg"|"sampler"|"scheduler"|"seed"|"batch_size">
  & Partial<Pick<WorkbenchGenerationSettings,"width"|"height">>
  & {parameter_schema:WorkflowParameterSchema;workflow_parameter_overrides:Record<string,number|string>;auto_inject_lora_triggers?:boolean};

export function configurationToGenerationPayload(configuration:CreationConfiguration,schema:WorkflowParameterSchema):GenerationParameterPayload {
  const result = resolveConfiguration(configuration,schema);
  if (!result.valid) throw new Error(Object.values(result.errors).join("；"));
  const core = Object.fromEntries(Object.entries(result.values).filter(([key])=>CORE_PARAMETER_KEYS.some(field=>field===key)));
  return {
    preset_id:configuration.baseRecipeId,
    ...core,
    parameter_schema:schema,
    workflow_parameter_overrides:result.values,
    auto_inject_lora_triggers:readAutoInjectLoraTriggers(),
  } as GenerationParameterPayload;
}
