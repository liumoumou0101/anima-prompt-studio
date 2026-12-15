// Source: https://huggingface.co/circlestone-labs/Anima (checked 2026-09-11).
// Aesthetic suggestion applies the author's no-score rule to the general list;
// it is a starting point for comparison, not a separately validated recipe.
export function negativeGuidance(model: string): {text: string; note: string; source?: string} {
  const common = "worst quality, low quality, blurry, jpeg artifacts, chromatic aberration";
  if (model === "anima_base_v1") return {
    text: "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, chromatic aberration",
    note: "Base：精简负向起点（已移除与 @画师 冲突的 artist name）；可按画面需要删改。",
  };
  if (["anima_aesthetic_v1", "anima_aesthetic_v1_0", "anima_aesthetic_v1_1"].includes(model)) return {
    text: common,
    note: "Aesthetic：精简负向起点（不含 score_* 与 artist name），避免过度压制画风与画师串。",
  };
  if (model.startsWith("anima_turbo_")) return {
    text: "", note: "Turbo 推荐 CFG 1；常规 CFG 1 采样不使用负向引导。已有负向文本仍保留，实验工作流须另行核验。",
  };
  if (model === "miaomiao_harem_anima_v1_6") return {
    text: "worst quality, low quality, score_1, score_2, score_3, shiny skin",
    note: "MiaoMiao Anima 1.6：精简负向建议（已移除与 @画师 冲突的 artist name），可按画面需要删改。",
    source: "https://civitai.com/models/934764?modelVersionId=3248362",
  };
  if (model === "animayume_v1_0_final") return {
    text: "", note: "AnimaYume 1.0 Final：作者说明训练未使用质量评分标签，暂未找到该版本明确的负向配方。请按需求手工填写，不自动套用 Base 的 score_*。",
    source: "https://civitai.com/models/2385278?modelVersionId=3065644",
  };
  if (model === "anima_2_9b_preview_v1" || model === "animayume_v1_5_base" || model === "miaomiao_harem_anima_2_9b_beta_1_1") return {
    text: "worst quality, low quality, blurry, jpeg artifacts",
    note: "这是本项目安装验收使用的可选负向起点，不是作者规定的最佳配方；不自动加入 score_*，也可保持空白。新模型无需基础 LoRA，旧 28 层 Anima LoRA 须另行验证兼容性。",
    source: model === "anima_2_9b_preview_v1" ? "https://huggingface.co/Gazingstars123/Anima-2.9B" : model === "miaomiao_harem_anima_2_9b_beta_1_1" ? "https://huggingface.co/icekinfe/civitai_models" : "https://huggingface.co/duongve/AnimaYume",
  };
  if (model === "krea2_turbo_int8" || model === "moody_krea2_mix_v3_uncensored_fp8") return {
    text: "",
    note: "Krea 2 Turbo / Moody 推荐 CFG 1.0、8 步，一般留空负向提示词；使用自然语言描述画面即可。",
  };
  if (model === "krea2_raw_int8") return {
    text: "blurry, deformed, watermark, low quality",
    note: "Krea 2 Raw 支持 CFG 3.5 与负向提示词，可按需增删需要避免的画面瑕疵。",
  };
  return {text: "", note: "该模型的作者负向建议尚待核验，可先手工填写需要避免的内容。"};
}

export function appendNegative(current: string, suggested: string): string {
  const existing = new Set(current.split(",").map(word => word.trim().toLowerCase()));
  const additions = suggested.split(",").map(word => word.trim()).filter(word => word && !existing.has(word.toLowerCase()));
  return additions.length ? [current.trim(), ...additions].filter(Boolean).join(", ") : current;
}
