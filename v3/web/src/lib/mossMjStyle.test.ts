import { describe, expect, it } from "vitest";
import {
  MOSS_MJ_LORA_SPECS,
  MOSS_MJ_MERGE_WORKFLOW,
  MOSS_MJ_NEGATIVE_PRESET,
  MOSS_MJ_RECIPE_ID,
  MOSS_STANDARD_RECIPE_ID,
  MOSS_STANDARD_WORKFLOW,
  applyMossStyleConfiguration,
  isMjStyleActive,
  matchMjLorasFromLibrary,
  matchPresetLorasFromLibrary,
  mergeMjNegativePrompt,
  stripMjLoraRequirements,
} from "./mossMjStyle";
import type { LibraryLora } from "./loraLibrary";
import type { CreationConfiguration } from "./types";

const baseConfig: CreationConfiguration = {
  modelProfile: "moss_image_sft_int8",
  workflow: { id: MOSS_STANDARD_WORKFLOW, revision: "rev-std" },
  baseRecipeId: MOSS_STANDARD_RECIPE_ID,
  recipeValues: {
    width: 1024,
    height: 1024,
    steps: 30,
    cfg: 3.0,
    sampler: "euler",
    scheduler: "sgm_uniform",
    seed: "-1",
    batch_size: 1,
  },
  parameterOverrides: { width: 896, steps: 40 },
  resourceRequirements: [
    {
      logical_id: "library:custom",
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      file_name: "moss/custom_style.safetensors",
      weight: 0.8,
      clip_weight: null,
      enabled: true,
      trigger_words: [],
      required: true,
      source: { kind: "user" },
    },
  ],
  seedMode: "random",
};

const libraryItems: LibraryLora[] = [
  {
    id: "1",
    sha256: MOSS_MJ_LORA_SPECS[0].sha256,
    name: "FeverDream",
    file_name: "moss/feverdream-epoch-07.safetensors",
    relative_path: "moss/feverdream-epoch-07.safetensors",
    size_bytes: 123_000_000,
    family: "moss",
    model_profiles: [],
    trigger_words: [],
    weight: 1.0,
    clip_weight: null,
    present: true,
    valid: true,
    error: null,
  },
  {
    id: "2",
    sha256: MOSS_MJ_LORA_SPECS[1].sha256,
    name: "TJFilmMoss",
    file_name: "moss/TJFilmMoss_V1.safetensors",
    relative_path: "moss/TJFilmMoss_V1.safetensors",
    size_bytes: 138_000_000,
    family: "moss",
    model_profiles: [],
    trigger_words: [],
    weight: 1.0,
    clip_weight: null,
    present: true,
    valid: true,
    error: null,
  },
];

describe("mossMjStyle helpers", () => {
  it("matches MJ LoRAs with recommended weights while preserving custom user LoRAs", () => {
    const result = matchMjLorasFromLibrary(libraryItems, baseConfig.resourceRequirements);
    expect(result.missingLabels).toEqual([]);
    expect(result.items).toHaveLength(3);
    expect(result.items[0].file_name).toBe("moss/custom_style.safetensors");
    expect(result.items[1]).toMatchObject({ sha256: MOSS_MJ_LORA_SPECS[0].sha256, weight: 0.5, enabled: true });
    expect(result.items[2]).toMatchObject({ sha256: MOSS_MJ_LORA_SPECS[1].sha256, weight: 0.7, enabled: true });

    const stripped = stripMjLoraRequirements(result.items);
    expect(stripped).toHaveLength(1);
    expect(stripped[0].file_name).toBe("moss/custom_style.safetensors");
  });

  it("switches cleanly between standard MOSS and MJ film configuration while keeping dimensions", () => {
    const matched = matchMjLorasFromLibrary(libraryItems, baseConfig.resourceRequirements);
    const mj = applyMossStyleConfiguration(baseConfig, "mj", {
      workflowId: MOSS_MJ_MERGE_WORKFLOW,
      resourceRequirements: matched.items,
    });
    expect(isMjStyleActive(mj)).toBe(true);
    expect(mj.workflow.id).toBe(MOSS_MJ_MERGE_WORKFLOW);
    expect(mj.baseRecipeId).toBe(MOSS_MJ_RECIPE_ID);
    expect(mj.recipeValues).toMatchObject({ steps: 35, cfg: 2.5, sampler: "euler", scheduler: "simple" });
    expect(mj.parameterOverrides).toEqual({ width: 896 });

    const back = applyMossStyleConfiguration(mj, "standard");
    expect(isMjStyleActive(back)).toBe(false);
    expect(back.workflow.id).toBe(MOSS_STANDARD_WORKFLOW);
    expect(back.baseRecipeId).toBe(MOSS_STANDARD_RECIPE_ID);
    expect(back.recipeValues).toMatchObject({ steps: 30, cfg: 3.0, sampler: "euler", scheduler: "sgm_uniform" });
    expect(back.parameterOverrides).toEqual({ width: 896 });
    expect(back.resourceRequirements).toHaveLength(1);
  });

  it("appends MJ negative preset without duplicating or overwriting user content", () => {
    expect(mergeMjNegativePrompt("")).toBe(MOSS_MJ_NEGATIVE_PRESET);
    const appended = mergeMjNegativePrompt("不要水印");
    expect(appended).toBe(`不要水印，${MOSS_MJ_NEGATIVE_PRESET}`);
    expect(mergeMjNegativePrompt(appended)).toBe(appended);
  });

  it("applies per-style LoRA strategies across photographic, dream, and illustration presets", () => {
    const dream = matchPresetLorasFromLibrary("mj_dream", libraryItems, baseConfig.resourceRequirements);
    expect(dream.items).toHaveLength(2);
    expect(dream.items[1]).toMatchObject({ sha256: MOSS_MJ_LORA_SPECS[0].sha256, weight: 0.75 });

    const editorial = matchPresetLorasFromLibrary("mj_editorial", libraryItems, dream.items);
    expect(editorial.items).toHaveLength(2);
    expect(editorial.items[1]).toMatchObject({ sha256: MOSS_MJ_LORA_SPECS[1].sha256, weight: 0.45 });

    const watercolor = matchPresetLorasFromLibrary("mj_watercolor", libraryItems, editorial.items);
    expect(watercolor.items).toHaveLength(1);
    expect(watercolor.items[0].file_name).toBe("moss/custom_style.safetensors");
    expect(watercolor.expectedCount).toBe(0);
  });
});
