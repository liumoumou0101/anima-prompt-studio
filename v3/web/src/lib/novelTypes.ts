import { isAnimaModel, isKreaModel, MOSS_IMAGE_MODEL } from "./modelProfiles";
import type { ExplorationFamily } from "./directionExploration";
import type { GenerationRunRecord, ModelProfileOption } from "./types";

export interface SceneBibleCharacterState {
  name: string;
  outfit_state_zh: string;
  outfit_state_en: string;
}

export interface SceneBible {
  location_zh: string;
  location_en: string;
  lighting_zh: string;
  lighting_en: string;
  mood_zh: string;
  character_states: SceneBibleCharacterState[];
}

export interface NovelProjectSettings {
  density?: "storyboard" | "highlights" | "standard" | "detailed";
  chunk_mode?: "beat" | "chapter";
  shot_count?: number;
  aspect_mode?: "auto" | "portrait" | "landscape" | "square";
  focus_hint?: string;
  style_note?: string;
  prompt_mode?: "creative" | "faithful";
  model_profile?: string;
  batch_size?: number;
  remote_profile_id?: string | null;
  workflow_profile_id?: string | null;
  artist_preset?: { id: string; name: string; positive: string; negative: string; [key: string]: unknown } | null;
  loras?: Array<Record<string, unknown>>;
}

export interface NovelProjectSummary {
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

export interface NovelChunk {
  id: string;
  project_id: string;
  chunk_index: number;
  chapter_index: number;
  chapter_title: string;
  char_count: number;
  selected: boolean;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  error_message: string;
  scene_bible?: SceneBible | null;
  updated_at: string;
}

export interface NovelCharacter {
  id: string;
  project_id: string;
  name: string;
  aliases: string[];
  appearance: string;
  danbooru_tag: string;
  notes: string;
}

export interface NovelScene {
  id: string;
  project_id: string;
  chunk_id: string | null;
  scene_order: number;
  chapter_title: string;
  title: string;
  shot_type?: string;
  score: number;
  reason: string;
  caption_zh?: string;
  continuity_note?: string;
  selected_image_url?: string;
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

export interface NovelProjectDetail extends NovelProjectSummary {
  is_running?: boolean;
  chunks: NovelChunk[];
  characters: NovelCharacter[];
  scenes: NovelScene[];
}

export interface ArtistPresetRecord {
  id: string;
  name: string;
  positive: string;
  negative: string;
  model_family?: string;
  [key: string]: unknown;
}

export interface RunArtifactPreview {
  id: string;
  content_url: string;
  thumbnail_url: string;
}

export interface RunPreviewInfo {
  run: GenerationRunRecord;
  artifacts: RunArtifactPreview[];
}

export interface ResolvedSceneImage {
  artifactId: string;
  runId: string;
  contentUrl: string;
  thumbnailUrl: string;
}

export const ASPECT_LABELS: Record<NovelScene["aspect"], string> = {
  portrait: "竖图 896×1152",
  landscape: "横图 1152×896",
  square: "方图 1024×1024",
};

export const STATUS_LABELS: Record<string, string> = {
  pending: "待提取",
  running: "提取中",
  done: "已完成",
  failed: "失败",
  skipped: "跳过",
};

export function aspectToDimensions(aspect: NovelScene["aspect"]): { width: number; height: number } {
  if (aspect === "landscape") return { width: 1152, height: 896 };
  if (aspect === "square") return { width: 1024, height: 1024 };
  return { width: 896, height: 1152 };
}

export function modelFamilyOf(modelId: string, profiles?: ModelProfileOption[]): ExplorationFamily {
  if (modelId === MOSS_IMAGE_MODEL || modelId.toLowerCase().includes("moss")) return "moss";
  if (isKreaModel(modelId, profiles) || modelId.toLowerCase().includes("krea")) return "krea";
  if (isAnimaModel(modelId, profiles)) return "anima";
  return "anima";
}

export function familyLabelOf(family: ExplorationFamily): string {
  if (family === "krea") return "Krea 2";
  if (family === "moss") return "MOSS";
  return "ANIMA";
}

export function resolveSceneImages(
  scene: NovelScene,
  runPreviews: Record<string, RunPreviewInfo>,
): { all: ResolvedSceneImage[]; primary: ResolvedSceneImage | null; activeRuns: number } {
  const all: ResolvedSceneImage[] = [];
  let activeRuns = 0;
  for (const runId of scene.run_ids || []) {
    const info = runPreviews[runId];
    if (!info) {
      activeRuns += 1;
      continue;
    }
    if (!["completed", "failed", "canceled", "remote_missing"].includes(info.run.state)) {
      activeRuns += 1;
    }
    for (const art of info.artifacts) {
      all.push({
        artifactId: art.id,
        runId,
        contentUrl: art.content_url,
        thumbnailUrl: art.thumbnail_url || art.content_url,
      });
    }
  }
  const selected = scene.selected_image_url?.trim()
    ? all.find((img) => img.contentUrl === scene.selected_image_url || img.thumbnailUrl === scene.selected_image_url) || {
        artifactId: "selected",
        runId: "",
        contentUrl: scene.selected_image_url.trim(),
        thumbnailUrl: scene.selected_image_url.trim(),
      }
    : null;
  return { all, primary: selected || all[0] || null, activeRuns };
}

export function emptySceneBible(): SceneBible {
  return {
    location_zh: "",
    location_en: "",
    lighting_zh: "",
    lighting_en: "",
    mood_zh: "",
    character_states: [],
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildStandaloneStoryboardHtml(
  projectTitle: string,
  scenes: NovelScene[],
  runPreviews: Record<string, RunPreviewInfo>,
  initialShowCaptions: boolean,
): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const cards = scenes
    .map((scene, idx) => {
      const { primary } = resolveSceneImages(scene, runPreviews);
      const rawUrl = primary?.contentUrl || "";
      const imgUrl = rawUrl.startsWith("/") ? `${origin}${rawUrl}` : rawUrl;
      const caption = (scene.caption_zh || scene.source_excerpt || scene.title || "").trim();
      return `
      <figure class="shot">
        <div class="shot-head">
          <span class="shot-num">#${idx + 1}</span>
          ${scene.shot_type ? `<span class="shot-tag">${escapeHtml(scene.shot_type)}</span>` : ""}
          <span class="shot-title">${escapeHtml(scene.title)}</span>
        </div>
        ${
          imgUrl
            ? `<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(scene.title)}" loading="lazy" />`
            : `<div class="shot-empty">${escapeHtml(scene.visual_description_zh)}</div>`
        }
        ${caption ? `<figcaption class="shot-caption">${escapeHtml(caption)}</figcaption>` : ""}
      </figure>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(projectTitle)} - 连环画分镜导出</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #101216; color: #eceef2; }
  header { position: sticky; top: 0; z-index: 10; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 20px; background: rgba(16,18,22,.92); border-bottom: 1px solid #262a33; backdrop-filter: blur(8px); }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .controls { display: flex; gap: 8px; }
  button { padding: 6px 12px; border: 1px solid #3a404d; border-radius: 6px; background: #1b1f27; color: #eceef2; font-size: 12px; cursor: pointer; }
  button.active { border-color: #63b38b; background: #1c3128; }
  main { max-width: 900px; margin: 20px auto 60px; padding: 0 16px; display: flex; flex-direction: column; gap: 22px; }
  main.grid { max-width: 1320px; display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 18px; }
  .shot { margin: 0; background: #161920; border: 1px solid #262a33; border-radius: 10px; overflow: hidden; }
  .shot-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; font-size: 12px; color: #a7b0bf; border-bottom: 1px solid #232730; }
  .shot-num { font-weight: 700; color: #79d4a6; }
  .shot-tag { padding: 1px 7px; border-radius: 999px; border: 1px solid #343b48; font-size: 11px; }
  .shot img { display: block; width: 100%; height: auto; background: #0a0c0f; }
  .shot-empty { padding: 36px 20px; color: #959eae; font-size: 13px; line-height: 1.7; }
  .shot-caption { padding: 12px 16px; font-size: 15px; line-height: 1.65; color: #f3f5f8; background: #14171d; border-top: 1px solid #232730; }
  body.pure .shot-head, body.pure .shot-caption { display: none; }
</style>
</head>
<body class="${initialShowCaptions ? "" : "pure"}">
  <header>
    <h1>${escapeHtml(projectTitle)}（共 ${scenes.length} 格）</h1>
    <div class="controls">
      <button id="btnStrip" class="active" onclick="setLayout('strip')">条漫竖滑</button>
      <button id="btnGrid" onclick="setLayout('grid')">分格画板</button>
      <button id="btnPure" onclick="togglePure()">切换纯画面 / 字幕</button>
    </div>
  </header>
  <main id="board">${cards}</main>
  <script>
    function setLayout(mode) {
      const m = document.getElementById('board');
      m.className = mode === 'grid' ? 'grid' : '';
      document.getElementById('btnStrip').classList.toggle('active', mode !== 'grid');
      document.getElementById('btnGrid').classList.toggle('active', mode === 'grid');
    }
    function togglePure() { document.body.classList.toggle('pure'); }
  </script>
</body>
</html>`;
}
