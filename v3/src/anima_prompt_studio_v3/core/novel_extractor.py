"""LLM prompt contracts and resilient parsers for novel scene extraction."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .anima_prompt_engine import _decode_json_object, build_anima_messages

ExtractionDensity = Literal["highlights", "standard", "detailed"]

DENSITY_GUIDANCE: dict[ExtractionDensity, str] = {
    "highlights": (
        "精选高光模式：只挑选本段中【真正极具视觉冲击力、戏剧张力或唯美氛围】的名场面（通常 0–2 个）。"
        "如果本段主要是过渡赶路、纯设定说明、流水账或平淡对话，请直接返回空数组 scenes: []，绝不要硬凑画面。"
    ),
    "standard": (
        "标准分镜模式：提取本段中值得绘制配图的关键场景（通常 1–3 个），主动跳过无明显画面变化的过渡与纯对话段落；"
        "若整段确实没有值得画的镜头，可返回 scenes: []。"
    ),
    "detailed": (
        "细粒度分镜模式：尽量捕捉本段中每个有明确动作、情绪转折或环境美感的镜头（通常 2–5 个），"
        "但仍应跳过纯内心独白或无视觉要素的流水账。"
    ),
}

NOVEL_EXTRACT_SYSTEM = """你是一位顶级的动画导演与小说插画分镜师。你的任务是从小说正文片段中，筛选出【真正值得用 AI 绘图生成插画】的高光定格场景，同时用极简方式维护主要角色的外貌备忘卡。

核心筛选与导演原则：
1. 宁缺毋滥，主动滤掉水戏：
   - 跳过纯设定科普、赶路过渡、平淡站桩对话、缺乏视觉锚点的心理流水账。
   - 如果整段正文没有值得画的画面，直接返回 `"scenes": []`，不要勉强凑数。
2. 单帧定格与视觉化转译：
   - 一张图只能表现【一个最具张力的定格瞬间】，绝不把前后连续多个动作揉进同一张画面。
   - 将抽象的心理描写（如“她心乱如麻”“他暗自警惕”）转译为【可见的微表情、眼神方向、手指/肢体细节与光影氛围】。
3. 自包含的中文视觉描述（`visual_description_zh`）：
   - 必须写完整、具体、可直接交给画师/提示词引擎的中文画面脚本（约 70–180 字）。
   - 自动融合已知角色的主要外貌特征（发色、瞳色、身材、标志配饰）以及【当前情节中的服装与状态变化】（如换装、淋湿、衣衫凌乱、伤痕、手持道具），禁止只写“她”“主角”而不写长相与穿着。
   - 明确主体人数、站位/互动关系、姿势表情、环境背景、光线色温与镜头景别（如特写/半身/全身/低角度仰拍/过肩镜头）。
   - 严禁在 `visual_description_zh` 里写抽象评论或剧情前因后果，只写画面里看得见的东西。
4. 轻量角色卡（`characters_update`）：
   - 仅当本段出现【新登场的主要角色】，或补充了【先前未知的关键外貌/服装特征】时才输出条目；已有且无新增信息时返回空数组 `[]`。
   - 外貌只保留主要识别特征（1–2 句精炼中文即可，例如“银白长发、红瞳、身材高挑、常穿黑色风衣”）。
   - 如果你能明确识别该角色属于知名动漫/游戏 IP 同人角色，可在 `danbooru_tag` 给出常见英文角色 tag（如 `lumine (genshin impact)`）；如果是原创角色或不确定，留空字符串 `""`。
5. 画面价值评分（`score`，1–5 整数）：
   - 5 分：章节高潮/名场面，视觉冲击力或情绪张力极强；
   - 4 分：画面完整、氛围突出，很适合出精修插画；
   - 3 分：有一定画面感，可作为普通分镜配图；
   - 1–2 分：画面偏平淡（除非细粒度模式，一般直接跳过不输出）。

输出格式（严格只返回一个合法 JSON 对象，不要 Markdown 代码块，不要任何额外解释）：
{
  "characters_update": [
    {
      "name": "角色名",
      "aliases": ["别称1"],
      "appearance": "主要外貌与常驻服饰特征（简洁中文）",
      "danbooru_tag": ""
    }
  ],
  "scenes": [
    {
      "title": "简短场景标题（6-18字）",
      "score": 5,
      "reason": "一句话说明这个镜头为什么值得画",
      "source_excerpt": "对应原文中的关键原句摘录（30-80字）",
      "characters": ["登场角色名"],
      "visual_description_zh": "自包含的完整中文视觉画面描述（人物外貌与当前着装、动作表情、互动关系、场景环境、光影氛围、景别构图）",
      "aspect": "portrait"
    }
  ]
}
其中 `aspect` 仅限 `"portrait"`（竖图，适合人物特写/立绘/近景）、`"landscape"`（横图，适合双人互动大场景/宏大环境）、`"square"`（方图）。
"""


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
    score: int = Field(default=4, ge=1, le=5)
    reason: str = Field(default="", max_length=300)
    source_excerpt: str = Field(default="", max_length=400)
    characters: list[str] = Field(default_factory=list, max_length=16)
    visual_description_zh: str = Field(min_length=1, max_length=2500)
    aspect: Literal["portrait", "landscape", "square"] = "portrait"

    @field_validator("title", "reason", "source_excerpt", "visual_description_zh", mode="before")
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
        if text in {"landscape", "wide", "horizontal", "横图", "横屏"}:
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
    characters_update: list[ExtractedCharacterUpdate] = Field(default_factory=list)
    scenes: list[ExtractedSceneItem] = Field(default_factory=list)

    @field_validator("characters_update", "scenes", mode="before")
    @classmethod
    def _ensure_list(cls, value: Any) -> list[Any]:
        return value if isinstance(value, list) else []


def parse_chunk_extraction(raw: str) -> ChunkExtractionOutput:
    data = _decode_json_object(raw)
    # Tolerate alternative key names occasionally produced by different LLMs.
    if "characters_update" not in data and "characters" in data and isinstance(data["characters"], list):
        data["characters_update"] = data["characters"]
    raw_scenes = data.get("scenes")
    if isinstance(raw_scenes, list):
        valid_scenes = []
        for item in raw_scenes:
            if isinstance(item, dict) and str(item.get("visual_description_zh") or "").strip():
                if not str(item.get("title") or "").strip():
                    item = {**item, "title": str(item["visual_description_zh"]).strip()[:18]}
                valid_scenes.append(item)
        data["scenes"] = valid_scenes
    raw_chars = data.get("characters_update")
    if isinstance(raw_chars, list):
        data["characters_update"] = [
            item for item in raw_chars if isinstance(item, dict) and str(item.get("name") or "").strip()
        ]
    return ChunkExtractionOutput.model_validate(data)


def build_chunk_extraction_messages(
    *,
    chapter_title: str,
    chunk_text: str,
    overlap_prefix: str = "",
    known_characters: list[dict[str, Any]] | None = None,
    density: ExtractionDensity = "highlights",
    focus_hint: str = "",
) -> list[dict[str, str]]:
    """Build compact, stateless messages for extracting scenes from one novel chunk."""
    density_rule = DENSITY_GUIDANCE.get(density, DENSITY_GUIDANCE["highlights"])
    sections: list[str] = [f"抽取策略：{density_rule}"]
    if focus_hint.strip():
        sections.append(f"用户偏好侧重：{focus_hint.strip()}")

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
    sections.append("请按要求返回 JSON。")

    return [
        {"role": "system", "content": NOVEL_EXTRACT_SYSTEM},
        {"role": "user", "content": "\n\n".join(sections)},
    ]


def aspect_to_dimensions(aspect: str) -> tuple[int, int]:
    if aspect == "landscape":
        return 1152, 896
    if aspect == "square":
        return 1024, 1024
    return 896, 1152


def build_scene_prompt_messages(
    *,
    visual_description_zh: str,
    mode: str = "creative",
    style_note: str = "",
    character_tags: list[str] | None = None,
    artist_preset: dict[str, Any] | None = None,
    lora_triggers: list[str] | None = None,
    model_guidance: dict[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Convert one extracted Chinese scene into Anima English prompts using the main prompt engine."""
    delta_parts = [visual_description_zh.strip()]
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
            [{"logical_id": "novel-triggers", "file_name": "", "weight": 1.0, "trigger_words": clean_triggers, "required": False, "enabled": True, "source": {"kind": "novel"}}]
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
