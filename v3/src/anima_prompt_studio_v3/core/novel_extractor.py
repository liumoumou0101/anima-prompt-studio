"""LLM prompt contracts and resilient parsers for novel scene & continuous storyboard extraction."""
from __future__ import annotations

import json
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .anima_prompt_engine import _decode_json_object, build_anima_messages

ExtractionDensity = Literal["storyboard", "highlights", "standard", "detailed"]

DENSITY_GUIDANCE: dict[ExtractionDensity, str] = {
    "storyboard": (
        "连续动作分镜模式（核心推荐）：把本段剧情拆解成一组时间连贯、动作递进的动漫/电影分镜序列（通常 6–10 个镜头）。"
        "必须遵循镜头语言节奏：建立远景/环境 → 动作起手/交互 → 近景情绪/眼神特写 → 动作高潮定格 → 对手/环境反应 → 余韵收尾。"
        "同一场戏必须共享同一个 scene_bible（固定场景地点、同一时段光影天气、同一套角色当前服装与状态），绝不每张图换衣服换天气！"
    ),
    "highlights": (
        "精选高光模式：只挑选本段中【真正极具视觉冲击力、戏剧张力或唯美氛围】的名场面（通常 0–2 个）。"
        "如果本段主要是过渡赶路、纯设定说明、流水账或平淡对话，请直接返回空数组 scenes: []，绝不要硬凑画面。"
    ),
    "standard": (
        "标准分镜模式：提取本段中值得绘制配图的关键场景（通常 2–4 个），主动跳过无明显画面变化的过渡与纯对话段落；"
        "若整段确实没有值得画的镜头，可返回 scenes: []。"
    ),
    "detailed": (
        "细粒度分镜模式：尽量捕捉本段中每个有明确动作、情绪转折或环境美感的镜头（通常 4–8 个），"
        "保持时间先后与动作承接，跳过纯内心独白或无视觉要素的流水账。"
    ),
}

NOVEL_EXTRACT_SYSTEM = """你是一位顶级的动画分镜导演与小说插画分镜师。你的任务是从小说片段中规划出【高度连贯、有电影镜头语言的分镜序列】，并建立本场共享的连续性设定卡（`scene_bible`）与角色外貌卡。

核心导演原则：
1. 本场连续性设定卡（`scene_bible`）：
   - 先提炼本段剧情共享的固定地点（中/英）、固定时段光影天气（中/英）、整体氛围，以及每位登场角色在本场戏里的【当前服装与物理状态】（如淋湿、衣衫凌乱、伤痕、手持武器，中/英）。
   - 后续所有镜头都必须严格沿用这份 `scene_bible`，确保整组镜头看起来发生在同一时间、同一地点、穿着同一套衣服！
2. 连续动作拆镜（单帧定格 + 镜头衔接）：
   - 每格只表现【一个清晰的瞬间动作或情绪定格】，通过多个连续镜头推进完整动作链（不要把一连串动作塞进同一张图）。
   - 相邻镜头主动切换景别与机位（如 建立远景 → 中景动作 → 过肩对话 → 近景特写 → 低机位仰拍高潮 → 反应镜头），并在 `continuity_note` 简要写出与上一镜的承接关系。
   - 提炼 `caption_zh`（12–42 字精炼台词或旁白字幕，用于连环画/动漫截图阅读器排版，简洁有画面感）。
3. 自包含的中文视觉脚本（`visual_description_zh`）：
   - 写具体、可直接交给生图模型的画面描述（约 60–140 字）：融合角色外貌 + 本场服装状态 + 当前动作表情 + 与环境的交互 + 固定光影 + 镜头景别。
   - 严禁只写“她”“他”，必须明确视觉外观；严禁写抽象剧情评价。
4. 轻量角色卡（`characters_update`）：
   - 仅当出现新主要角色或补充新外貌特征时输出；已知知名动漫/游戏同人角色在 `danbooru_tag` 给出标准英文 tag（如 `raiden_shogun`），原创角色留空 `""`。

输出格式（严格只返回一个紧凑合法 JSON 对象，不要 Markdown 代码块，不要任何解释）：
{
  "scene_bible": {
    "location_zh": "本场固定地点环境",
    "lighting_zh": "本场固定光影与天气色调",
    "mood_zh": "本场整体情绪氛围",
    "location_en": "concise English location tags/phrase",
    "lighting_en": "concise English lighting/weather tags/phrase",
    "character_states": [
      {
        "name": "角色名",
        "outfit_state_zh": "本场戏当前穿着与状态（如淋湿、持刀）",
        "outfit_state_en": "concise English outfit & physical state"
      }
    ]
  },
  "characters_update": [
    {
      "name": "角色名",
      "aliases": ["别称"],
      "appearance": "常驻外貌特征（1-2句简洁中文）",
      "danbooru_tag": ""
    }
  ],
  "scenes": [
    {
      "title": "6-14字镜头标题",
      "shot_type": "建立远景 / 中景动作 / 近景特写 / 过肩镜头 / 仰拍高潮 / 反应镜头",
      "score": 5,
      "reason": "一句话视觉看点",
      "caption_zh": "12-42字精炼台词或旁白字幕（适合排在画面下方）",
      "continuity_note": "与上一镜头的动作/状态衔接说明",
      "source_excerpt": "对应原文关键句（20-60字）",
      "characters": ["登场角色名"],
      "visual_description_zh": "完整中文画面描述（外貌与本场着装、动作表情、环境光影、景别机位）",
      "aspect": "landscape"
    }
  ]
}
其中 `aspect` 仅限 `"portrait"`（竖图）、`"landscape"`（横图，电影分镜常用）、`"square"`（方图）。
"""


class SceneBibleCharacterState(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=80)
    outfit_state_zh: str = Field(default="", max_length=400)
    outfit_state_en: str = Field(default="", max_length=400)

    @field_validator("name", "outfit_state_zh", "outfit_state_en", mode="before")
    @classmethod
    def _clean(cls, value: Any) -> str:
        return str(value).strip() if value is not None else ""


class SceneBible(BaseModel):
    model_config = ConfigDict(extra="ignore")
    location_zh: str = Field(default="", max_length=400)
    lighting_zh: str = Field(default="", max_length=400)
    mood_zh: str = Field(default="", max_length=200)
    location_en: str = Field(default="", max_length=400)
    lighting_en: str = Field(default="", max_length=400)
    character_states: list[SceneBibleCharacterState] = Field(default_factory=list, max_length=16)

    @field_validator("location_zh", "lighting_zh", "mood_zh", "location_en", "lighting_en", mode="before")
    @classmethod
    def _clean_text(cls, value: Any) -> str:
        return str(value).strip() if value is not None else ""

    @field_validator("character_states", mode="before")
    @classmethod
    def _clean_states(cls, value: Any) -> list[Any]:
        if not isinstance(value, list):
            return []
        return [item for item in value if isinstance(item, dict) and str(item.get("name") or "").strip()][:16]


class ExtractedCharacterUpdate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=80)
    aliases: list[str] = Field(default_factory=list, max_length=12)
    appearance: str = Field(default="", max_length=600)
    danbooru_tag: str = Field(default="", max_length=160)

    @field_validator("name", "appearance", "danbooru_tag", mode="before")
    @classmethod
    def _clean_str(cls, value: Any) -> str:
        return str(value).strip() if value is not None else ""

    @field_validator("aliases", mode="before")
    @classmethod
    def _clean_aliases(cls, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        return [str(item).strip() for item in value if str(item).strip()][:12]


class ExtractedSceneItem(BaseModel):
    model_config = ConfigDict(extra="ignore")
    title: str = Field(min_length=1, max_length=120)
    shot_type: str = Field(default="", max_length=40)
    score: int = Field(default=4, ge=1, le=5)
    reason: str = Field(default="", max_length=300)
    caption_zh: str = Field(default="", max_length=300)
    continuity_note: str = Field(default="", max_length=300)
    source_excerpt: str = Field(default="", max_length=400)
    characters: list[str] = Field(default_factory=list, max_length=16)
    visual_description_zh: str = Field(min_length=1, max_length=2500)
    aspect: Literal["portrait", "landscape", "square"] = "portrait"

    @field_validator(
        "title",
        "shot_type",
        "reason",
        "caption_zh",
        "continuity_note",
        "source_excerpt",
        "visual_description_zh",
        mode="before",
    )
    @classmethod
    def _clean_text(cls, value: Any) -> str:
        return str(value).strip() if value is not None else ""

    @field_validator("score", mode="before")
    @classmethod
    def _clamp_score(cls, value: Any) -> int:
        try:
            num = int(round(float(value)))
        except (TypeError, ValueError):
            return 4
        return max(1, min(5, num))

    @field_validator("aspect", mode="before")
    @classmethod
    def _normalize_aspect(cls, value: Any) -> str:
        text = str(value or "").strip().lower()
        if text in {"landscape", "wide", "horizontal", "横图", "横屏", "16:9"}:
            return "landscape"
        if text in {"square", "1:1", "方图"}:
            return "square"
        return "portrait"

    @field_validator("characters", mode="before")
    @classmethod
    def _clean_chars(cls, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        return [str(item).strip() for item in value if str(item).strip()][:16]


class ChunkExtractionOutput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    scene_bible: SceneBible | None = None
    characters_update: list[ExtractedCharacterUpdate] = Field(default_factory=list)
    scenes: list[ExtractedSceneItem] = Field(default_factory=list)

    @field_validator("characters_update", "scenes", mode="before")
    @classmethod
    def _ensure_list(cls, value: Any) -> list[Any]:
        return value if isinstance(value, list) else []


def _salvage_json_array(raw: str, key: str) -> list[dict[str, Any]]:
    """Recover complete JSON objects from a truncated array under tight LLM max_tokens."""
    key_pos = raw.find(f'"{key}"')
    if key_pos == -1:
        return []
    arr_start = raw.find("[", key_pos)
    if arr_start == -1:
        return []
    items: list[dict[str, Any]] = []
    in_str = False
    escape = False
    depth = 0
    obj_start = -1
    for idx in range(arr_start + 1, len(raw)):
        ch = raw[idx]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            if depth == 0:
                obj_start = idx
            depth += 1
        elif ch == "}":
            if depth > 0:
                depth -= 1
                if depth == 0 and obj_start != -1:
                    try:
                        parsed = json.loads(raw[obj_start : idx + 1])
                        if isinstance(parsed, dict):
                            items.append(parsed)
                    except ValueError:
                        pass
                    obj_start = -1
        elif ch == "]" and depth == 0:
            break
    return items


def _salvage_json_object_field(raw: str, key: str) -> dict[str, Any] | None:
    key_pos = raw.find(f'"{key}"')
    if key_pos == -1:
        return None
    obj_start = raw.find("{", key_pos)
    if obj_start == -1:
        return None
    in_str = False
    escape = False
    depth = 0
    for idx in range(obj_start, len(raw)):
        ch = raw[idx]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                try:
                    parsed = json.loads(raw[obj_start : idx + 1])
                    return parsed if isinstance(parsed, dict) else None
                except ValueError:
                    return None
    return None


def parse_chunk_extraction(raw: str) -> ChunkExtractionOutput:
    try:
        data = _decode_json_object(raw)
    except Exception:
        # Salvage partial output if LLM hit max_tokens mid-JSON!
        salvaged_scenes = _salvage_json_array(raw, "scenes")
        salvaged_chars = _salvage_json_array(raw, "characters_update") or _salvage_json_array(raw, "characters")
        salvaged_bible = _salvage_json_object_field(raw, "scene_bible")
        if not salvaged_scenes and not salvaged_chars and not salvaged_bible:
            raise
        data = {
            "scene_bible": salvaged_bible,
            "characters_update": salvaged_chars,
            "scenes": salvaged_scenes,
        }

    if "characters_update" not in data and "characters" in data and isinstance(data["characters"], list):
        data["characters_update"] = data["characters"]
    raw_scenes = data.get("scenes")
    if isinstance(raw_scenes, list):
        valid_scenes = []
        for item in raw_scenes:
            if isinstance(item, dict) and str(item.get("visual_description_zh") or "").strip():
                if not str(item.get("title") or "").strip():
                    item = {**item, "title": str(item["visual_description_zh"]).strip()[:18]}
                if not str(item.get("caption_zh") or "").strip() and str(item.get("source_excerpt") or "").strip():
                    item = {**item, "caption_zh": str(item["source_excerpt"]).strip()[:60]}
                valid_scenes.append(item)
        data["scenes"] = valid_scenes
    raw_chars = data.get("characters_update")
    if isinstance(raw_chars, list):
        data["characters_update"] = [
            item for item in raw_chars if isinstance(item, dict) and str(item.get("name") or "").strip()
        ]
    if not isinstance(data.get("scene_bible"), dict):
        data["scene_bible"] = None
    return ChunkExtractionOutput.model_validate(data)


def build_chunk_extraction_messages(
    *,
    chapter_title: str,
    chunk_text: str,
    overlap_prefix: str = "",
    known_characters: list[dict[str, Any]] | None = None,
    density: ExtractionDensity = "storyboard",
    focus_hint: str = "",
    target_shot_count: int | None = None,
    preferred_aspect: str = "auto",
    existing_bible: dict[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Build compact, stateless messages for extracting scenes or continuous storyboards from one novel chunk."""
    density_rule = DENSITY_GUIDANCE.get(density, DENSITY_GUIDANCE["storyboard"])
    sections: list[str] = [f"抽取策略：{density_rule}"]
    if target_shot_count is not None and target_shot_count >= 2:
        sections.append(
            f"目标连续镜头数：请尽量拆出约 {target_shot_count} 个紧密衔接的连续动作镜头（严格按时间顺序推进，字段写精炼避免输出过长被截断）。"
        )
    if preferred_aspect in {"portrait", "landscape", "square"}:
        sections.append(f"画幅要求：所有镜头的 `aspect` 统一输出为 \"{preferred_aspect}\"，保证整组连环画画幅一致。")
    if focus_hint.strip():
        sections.append(f"用户偏好侧重：{focus_hint.strip()}")

    if existing_bible and any(existing_bible.get(k) for k in ("location_zh", "lighting_zh", "mood_zh", "character_states")):
        sections.append(
            "已有本场连续性设定参考（如正文未换场景，请继承并补充英文项）：\n"
            + json.dumps(existing_bible, ensure_ascii=False)
        )

    if known_characters:
        lines: list[str] = []
        for char in known_characters[:30]:
            name = str(char.get("name") or "").strip()
            if not name:
                continue
            aliases = [str(a).strip() for a in (char.get("aliases") or []) if str(a).strip()]
            appearance = str(char.get("appearance") or "").strip()
            tag = str(char.get("danbooru_tag") or "").strip()
            alias_part = f"（别称：{'/'.join(aliases)}）" if aliases else ""
            tag_part = f" [tag: {tag}]" if tag else ""
            lines.append(f"- {name}{alias_part}{tag_part}：{appearance or '外貌待补充'}")
        if lines:
            sections.append("已知角色主要外貌备忘（仅作参考，本段若有换装/状态变化以正文为准）：\n" + "\n".join(lines))

    if overlap_prefix.strip():
        sections.append(f"【上文衔接参考（仅帮助理解语境，请勿重复抽取上文已发生的旧镜头）】：\n{overlap_prefix.strip()}")

    sections.append(f"【当前章节：{chapter_title}】\n【正文开始】\n{chunk_text.strip()}\n【正文结束】")
    sections.append("请严格只返回紧凑合法 JSON。")

    return [
        {"role": "system", "content": NOVEL_EXTRACT_SYSTEM},
        {"role": "user", "content": "\n\n".join(sections)},
    ]


def build_bridge_shot_messages(
    *,
    prev_scene: dict[str, Any],
    next_scene: dict[str, Any] | None,
    scene_bible: dict[str, Any] | None = None,
    user_hint: str = "",
) -> list[dict[str, str]]:
    """Generate 1 intermediate transition shot connecting prev_scene -> next_scene."""
    system = (
        "你是动画分镜导演。请根据前后两格分镜与本场连续性设定（scene_bible），设计 1 格自然衔接中间动作或情绪过渡的新分镜。\n"
        "必须严格沿用相同的地点、光影和角色当前着装，只推进中间的动作瞬间、机位过渡或微表情。\n"
        '严格只返回一个 JSON 对象：{"title":"6-14字标题","shot_type":"过渡特写/中景衔接等","score":4,"reason":"衔接作用",'
        '"caption_zh":"10-36字简短台词或旁白","continuity_note":"如何承前启后","characters":["角色名"],'
        '"visual_description_zh":"70-150字完整中文视觉描述","aspect":"portrait|landscape|square"}'
    )
    payload: dict[str, Any] = {
        "prev_shot": {
            "title": prev_scene.get("title", ""),
            "shot_type": prev_scene.get("shot_type", ""),
            "caption_zh": prev_scene.get("caption_zh", ""),
            "characters": prev_scene.get("characters", []),
            "visual_description_zh": prev_scene.get("visual_description_zh", ""),
            "aspect": prev_scene.get("aspect", "portrait"),
        },
        "next_shot": (
            {
                "title": next_scene.get("title", ""),
                "shot_type": next_scene.get("shot_type", ""),
                "caption_zh": next_scene.get("caption_zh", ""),
                "visual_description_zh": next_scene.get("visual_description_zh", ""),
            }
            if next_scene
            else None
        ),
        "scene_bible": scene_bible or {},
        "user_hint": user_hint.strip(),
    }
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
    ]


def parse_single_scene_output(raw: str, fallback_aspect: str = "portrait") -> ExtractedSceneItem:
    data = _decode_json_object(raw)
    if "scene" in data and isinstance(data["scene"], dict):
        data = data["scene"]
    if not str(data.get("aspect") or "").strip():
        data["aspect"] = fallback_aspect
    return ExtractedSceneItem.model_validate(data)


def aspect_to_dimensions(aspect: str) -> tuple[int, int]:
    if aspect == "landscape":
        return 1152, 896
    if aspect == "square":
        return 1024, 1024
    return 896, 1152


def _format_bible_context_zh(scene_bible: dict[str, Any] | None, scene_characters: list[str] | None = None) -> str:
    if not isinstance(scene_bible, dict) or not scene_bible:
        return ""
    parts: list[str] = []
    if scene_bible.get("location_zh"):
        parts.append(f"固定场景：{scene_bible['location_zh']}")
    if scene_bible.get("lighting_zh"):
        parts.append(f"固定光影天气：{scene_bible['lighting_zh']}")
    if scene_bible.get("mood_zh"):
        parts.append(f"氛围基调：{scene_bible['mood_zh']}")
    char_names_lower = {str(c).strip().lower() for c in (scene_characters or []) if str(c).strip()}
    states = scene_bible.get("character_states") or []
    for st in states:
        if not isinstance(st, dict):
            continue
        name = str(st.get("name") or "").strip()
        outfit = str(st.get("outfit_state_zh") or "").strip()
        if name and outfit and (not char_names_lower or name.lower() in char_names_lower):
            parts.append(f"{name}本场着装与状态：{outfit}")
    return "；".join(parts)


def _format_bible_context_en(scene_bible: dict[str, Any] | None, scene_characters: list[str] | None = None) -> str:
    if not isinstance(scene_bible, dict) or not scene_bible:
        return ""
    parts: list[str] = []
    if scene_bible.get("location_en"):
        parts.append(f"Consistent setting: {scene_bible['location_en']}")
    if scene_bible.get("lighting_en"):
        parts.append(f"Consistent lighting/weather: {scene_bible['lighting_en']}")
    char_names_lower = {str(c).strip().lower() for c in (scene_characters or []) if str(c).strip()}
    for st in scene_bible.get("character_states") or []:
        if not isinstance(st, dict):
            continue
        name = str(st.get("name") or "").strip()
        outfit_en = str(st.get("outfit_state_en") or "").strip()
        if name and outfit_en and (not char_names_lower or name.lower() in char_names_lower):
            parts.append(f"{name} outfit/state: {outfit_en}")
    return "; ".join(parts)


def build_scene_prompt_messages(
    *,
    visual_description_zh: str,
    mode: str = "creative",
    style_note: str = "",
    character_tags: list[str] | None = None,
    artist_preset: dict[str, Any] | None = None,
    lora_triggers: list[str] | None = None,
    model_guidance: dict[str, Any] | None = None,
    model_family: str = "anima",
    scene_bible: dict[str, Any] | None = None,
    scene_characters: list[str] | None = None,
    shot_type: str = "",
) -> list[dict[str, str]]:
    """Convert one extracted Chinese scene into model-family-native prompts (ANIMA / Krea 2 / MOSS)."""
    bible_zh = _format_bible_context_zh(scene_bible, scene_characters)
    bible_en = _format_bible_context_en(scene_bible, scene_characters)

    if model_family == "krea":
        system = (
            "You are a film cinematographer writing a single natural-English prompt for Krea 2 (12B DiT).\n"
            "Rules:\n"
            "1. Write vivid, concrete English sentences: camera framing & angle first, then character appearance/outfit/pose/expression, then consistent setting & props, then lighting direction and material texture.\n"
            "2. NEVER use Danbooru tags, underscores, score tags (`score_9`, `masterpiece`, `best quality`), or weighted parentheses.\n"
            "3. Strictly honor the shared Scene Bible (`location`, `lighting`, character `outfit/state`) so consecutive shots look like frames from the same film scene.\n"
            '4. Return ONLY a raw JSON object: {"positive": "English prompt", "negative": "", "summary": "一句中文画面说明"}.'
        )
        user_data = {
            "shot_type": shot_type,
            "visual_description_zh": visual_description_zh.strip(),
            "scene_bible_zh": bible_zh,
            "scene_bible_en": bible_en,
            "style_note": style_note.strip(),
            "mode": mode,
        }
        return [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(user_data, ensure_ascii=False)},
        ]

    if model_family == "moss":
        system = (
            "你是专业中文影视分镜与 MOSS-Image 提示词编剧。\n"
            "规则：\n"
            "1. 用自然流畅、画面感极强的中文写 `positive`（约 80–160 字）：先写镜头景别与机位，再写人物外貌、本场着装状态、动作表情，最后写固定场景、光影色调与材质细节。\n"
            "2. 严禁使用 Danbooru 英文标签堆砌或 `(word:1.3)` 权重括号。\n"
            "3. 必须严格沿用本场共享设定（`scene_bible_zh`）中的地点、光影天气与角色着装状态，保证连续多格画风与状态高度统一。\n"
            '4. 严格只返回 JSON 对象：{"positive": "中文出图提示词", "negative": "", "summary": "一句中文说明"}。'
        )
        user_data = {
            "shot_type": shot_type,
            "visual_description_zh": visual_description_zh.strip(),
            "scene_bible_zh": bible_zh,
            "style_note": style_note.strip(),
            "mode": mode,
        }
        return [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(user_data, ensure_ascii=False)},
        ]

    # Default: ANIMA family using the main prompt engine + Scene Bible consistency anchors
    delta_parts = []
    if shot_type.strip():
        delta_parts.append(f"镜头景别：{shot_type.strip()}")
    delta_parts.append(visual_description_zh.strip())
    if bible_zh:
        delta_parts.append(f"本场连贯性设定（必须保持一致）：{bible_zh}")
    if bible_en:
        delta_parts.append(f"Continuity anchors (preserve verbatim): {bible_en}")
    if style_note.strip():
        delta_parts.append(f"整体画风基调：{style_note.strip()}")
    delta_text = "\n".join(delta_parts)

    clean_tags = list(dict.fromkeys(t.strip() for t in (character_tags or []) if t and t.strip()))
    clean_triggers = list(dict.fromkeys(t.strip() for t in (lora_triggers or []) if t and t.strip()))
    requirements: dict[str, Any] = {
        "layers": {
            "subject": {"text": "", "locked": False, **({"character_tags": clean_tags} if clean_tags else {})},
            "style": {
                "text": "",
                "medium": "",
                "artists": [],
                "locked": False,
                **({"artist_preset": artist_preset} if isinstance(artist_preset, dict) else {}),
            },
            "lighting": {"text": "", "locked": False, "include_with_style_pin": False},
            "composition": {"text": "", "shot": "", "locked": False, "include_with_style_pin": False},
            "exclusions": {"global": [], "scoped": [], "locked": False},
        },
        "loras": (
            [
                {
                    "logical_id": "novel-triggers",
                    "file_name": "",
                    "weight": 1.0,
                    "trigger_words": clean_triggers,
                    "required": False,
                    "enabled": True,
                    "source": {"kind": "novel"},
                }
            ]
            if clean_triggers
            else []
        ),
    }
    return build_anima_messages(
        mode=mode,
        bold=False,
        delta_text=delta_text,
        current_prompt=None,
        requirements=requirements,
        model_guidance=model_guidance,
        conversation_events=None,
        exact_fields=None,
    )


def parse_family_prompt_output(raw: str, model_family: str) -> tuple[str, str, str]:
    """Parse LLM prompt output for ANIMA, Krea 2, or MOSS cleanly into (positive, negative, summary)."""
    if model_family in {"krea", "moss"}:
        data = _decode_json_object(raw)
        pos = str(data.get("positive") or "").strip()
        if not pos:
            raise ValueError("生成的提示词 positive 不能为空。")
        neg = str(data.get("negative") or "").strip()
        summary = str(data.get("summary") or "").strip()
        return pos, neg, summary
    from .anima_prompt_engine import parse_anima_output

    output = parse_anima_output(raw)
    return output.positive.strip(), output.negative.strip(), output.summary.strip()
