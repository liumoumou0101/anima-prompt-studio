"""Streamlined, visual-first Anima prompt engine.

Replaces the 15k-character defensive compliance compiler and secondary review
loop with a compact, art-director-oriented system prompt, targeted Anima
few-shot examples, lightweight multi-turn context, and resilient JSON parsing.
Deterministic asset protection (artist presets, manual tags, prompt locks) is
handled locally in Python after generation.
"""
from __future__ import annotations

import json
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .manual_tags import declared_tags
from .scene_design import declared_scene_choices

CanonicalMode = Literal["creative", "faithful", "precise_edit"]


def canonical_mode(mode: str | None) -> CanonicalMode:
    if mode in ("faithful", "precise_edit"):
        return mode
    # Historical "expand" workspaces map smoothly to the upgraded creative mode.
    return "creative"


ANIMA_DIRECTOR_SYSTEM = """You are an expert visual director and Anima image-generation prompt craftsperson.
Your sole goal is to craft vivid, cohesive, publication-grade English prompts that unlock Anima's full visual quality.

Anima Hybrid Prompt Craft:
- Anima understands both Danbooru tags and natural English prose best when combined purposefully:
  1. Lead with crisp, lowercase space-separated Danbooru tags for stable anchors: standard Danbooru count tags (1girl, 1boy, 2girls, no humans—never 1woman), named character/series if requested, art medium/style, and key visual identifiers (hair, eyes, signature outfit).
  2. Immediately follow with concise, evocative natural English sentences directing the visual storytelling: body language, subtle expression and gaze, exact spatial layout and ownership (who wears/holds what, left vs right), foreground/background depth, light direction and color temperature, fabric/surface textures, and atmosphere.
- Be concrete, dense, and filmable (aim for roughly 90–165 words total; avoid sprawling essays or repeating the same detail as both tags and prose). Replace hollow praise ("beautiful", "amazing") with observable light, composition, framing, and texture.
- Both `positive` and `negative` MUST be entirely in English. Never echo Chinese source text or parenthesized translations.
- Respect explicit counts, identities, colors, ownership, left/right positions, and exclusions. Keep local exclusions in `positive` (e.g., describe one character as bareheaded rather than putting `hat` in global `negative`).
- Never add age tags such as "mature female", "adult woman", or "adult man" on your own; if the user states an age, convey it in prose instead of adding a new tag.
- Fixed user anchors: if `artist_preset`, `manual_tags`, `lora_triggers`, or `prompt_locks` are supplied, preserve them faithfully without translating, splitting, or altering their syntax. Never invent unrequested `@artist` tags or LoRA filenames.
- Follow the one-line `model_note` if present (never place forbidden tags like `score_*` or "score tags" into EITHER positive or negative).
- Keep `negative` empty ("") unless the user already has existing `negative` text to preserve or explicitly requests exclusions—do not auto-stuff generic negative boilerplate.

Output Contract:
Return ONLY a single valid JSON object (no Markdown fences or extra prose):
{"positive": "complete English positive prompt", "negative": "complete English negative prompt or empty string", "summary": "一句简短中文说明本次设计或修改要点"}
"""

MODE_INSTRUCTIONS: dict[str, str] = {
    "creative": """Mode: CREATIVE DIRECTOR (导演扩写)
Actively elevate the user's idea into a complete, visually striking Anima artwork—both on a fresh prompt and during follow-up iterations.
- Faithfully keep the user's explicit subjects, identities, style, and constraints.
- Wherever the user leaves visual dimensions open (or gives a mood/direction like "更有雨夜电影感"), thoughtfully design cinematic framing and camera perspective, natural pose and micro-expression, primary and rim lighting with color contrast, tactile clothing/hair/material details, and layered foreground/background atmosphere.
- When revising an existing prompt, harmonize the whole scene so lighting, palette, and environment feel unified rather than patched together.""",

    "faithful": """Mode: FAITHFUL TRANSLATION (忠实转译)
Accurately translate and organize all explicit facts from the user's input and existing prompt into clean, idiomatic Anima English (concise Danbooru tags + clear natural prose where helpful for actions, ownership, and spatial relations).
- Preserve every explicit detail, count, style, and exclusion accurately.
- Do not invent unrequested lighting, poses, extra props, or style changes.""",

    "precise_edit": """Mode: PRECISE EDIT (精准微调)
Treat the current prompt as the authoritative baseline and apply ONLY the user's requested changes plus their necessary visual consequences (e.g., changing standing to sitting removes stale standing descriptions; replacing midday with dusk updates midday sunlight).
- Keep all unrelated subjects, wording, framing, lighting, style, and details intact.
- If the user states that positive or negative stays unchanged, copy that field verbatim.""",

    "bold_rewrite": """Mode: BOLD REIMAGINE (灵感重构)
Create a visibly distinct, inspiring artistic reinterpretation of the current scene for the user to compare.
- Keep the core subjects, identities, counts, explicit exclusions, and fixed controls/presets.
- Boldly reimagine camera angle, staging, visual hierarchy, light drama, color mood, and environmental storytelling so it feels like a fresh director's cut rather than a minor rewording.""",
}

CREATIVE_FEW_SHOTS = """Examples of target Anima quality:
- Input: "栗色长发女孩在雨夜便利店门口撑伞，清透动画电影感"
  Output: {"positive": "1girl, solo, long chestnut hair, anime film aesthetic, clear transparent umbrella, rain, night, convenience store storefront. A young woman stands beneath the warm fluorescent glow of a convenience store awning on a rainy night, holding a clear vinyl umbrella tilted slightly over her shoulder. She wears an oversized cream knit cardigan over a dark pleated skirt, loose strands of hair framing her calm, slightly wistful expression as she glances off-frame toward the wet street. Cool blue rain streaks fall through the night air, while warm amber shop lights and soft cyan neon reflections shimmer across the rain-slicked asphalt. Medium three-quarter shot at eye level, shallow depth of field with luminous bokeh droplets on the umbrella canopy.", "negative": "", "summary": "构建雨夜便利店冷暖对比光影，补充透明雨伞、针织穿搭与中景景深氛围。"}
- Input: "两位古风女侠在竹林石桥对峙，左边红衣持剑，右边白衣拿折扇，水墨淡彩"
  Output: {"positive": "2girls, wuxia, ink wash painting, light watercolor tint, bamboo forest, stone bridge, misty atmosphere. On a weathered arched stone bridge veiled in drifting mountain mist, two martial heroines face each other in tense stillness. On the left, a sharp-eyed woman in flowing crimson robes grips an unsheathed longsword at her side, silk ribbons fluttering in the breeze; on the right, a composed woman in pale ivory robes holds a partially opened folding fan near her chest. Tall emerald bamboo stalks frame the foreground and fade into soft grey ink washes in the distance. Wide cinematic shot, crisp ink brushwork blended with translucent mineral pigments and dramatic negative space.", "negative": "", "summary": "保留左右红白衣与剑扇归属，以远景构图和留白水墨淡彩突出竹林石桥对峙张力。"}"""

FAITHFUL_FEW_SHOT = """Example:
- Input: "一位黑发成年女性穿红外套站在画面左侧，半身像，安静图书馆，水彩插画"
  Output: {"positive": "1girl, black hair, red coat, upper body, watercolor illustration. Standing on the left side of the frame inside a quiet library, wearing a red coat, rendered in soft watercolor illustration style.", "negative": "", "summary": "按原意整理为英文标签与自然语言，保留左侧站位、半身取景与水彩画风。"}"""


class AnimaPromptOutput(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=False)
    positive: str = Field(min_length=1, max_length=20_000)
    negative: str = Field(default="", max_length=20_000)
    summary: str = Field(default="", max_length=1_000)
    warnings: list[str] = Field(default_factory=list, max_length=20)
    conflicts: list[str] = Field(default_factory=list, max_length=10)
    layer_updates: dict[str, Any] = Field(default_factory=dict)

    @field_validator("positive")
    @classmethod
    def nonblank_positive(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("positive must contain content")
        return value.strip()

    @field_validator("negative")
    @classmethod
    def clean_negative(cls, value: str) -> str:
        return value.strip() if isinstance(value, str) else ""

    @field_validator("summary")
    @classmethod
    def clean_summary(cls, value: str) -> str:
        return value.strip() if isinstance(value, str) else ""


def _decode_json_object(raw: str) -> dict[str, Any]:
    if not isinstance(raw, str) or len(raw) > 100_000:
        raise ValueError("Invalid response")
    text = raw.strip()
    fence = re.fullmatch(r"```(?:json)?\s*\n([\s\S]*?)\n?```", text, flags=re.IGNORECASE)
    if fence:
        text = fence[1].strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        # Recover cleanly when a model adds a short prefix/suffix around one JSON object.
        start = text.find("{")
        end = text.rfind("}")
        if start < 0 or end <= start:
            raise ValueError("Expected JSON object") from None
        parsed = json.loads(text[start:end + 1])
    for _ in range(3):
        if isinstance(parsed, str):
            parsed = json.loads(parsed)
        if isinstance(parsed, dict) and len(parsed) == 1 and next(iter(parsed)) in {"result", "output", "data"}:
            parsed = next(iter(parsed.values()))
            continue
        break
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object")
    return parsed


def parse_anima_output(raw: str) -> AnimaPromptOutput:
    data = _decode_json_object(raw)
    return AnimaPromptOutput.model_validate(data)


def _format_optional_requirements(requirements: dict[str, Any] | None) -> list[str]:
    if not requirements:
        return []
    layers = requirements.get("layers") or {}
    notes: list[str] = []
    subject = layers.get("subject") or {}
    if subject.get("text", "").strip():
        notes.append(f"- Subject: {subject['text'].strip()}")
    style = layers.get("style") or {}
    style_parts = [p for p in (style.get("text", "").strip(), style.get("medium", "").strip()) if p]
    if style_parts:
        notes.append(f"- Style/Medium: {', '.join(style_parts)}")
    lighting = layers.get("lighting") or {}
    if lighting.get("text", "").strip():
        notes.append(f"- Lighting: {lighting['text'].strip()}")
    composition = layers.get("composition") or {}
    comp_parts = [p for p in (composition.get("shot", "").strip(), composition.get("text", "").strip()) if p]
    if comp_parts:
        notes.append(f"- Composition: {', '.join(comp_parts)}")
    scene_choices = declared_scene_choices(requirements)
    if scene_choices:
        formatted = []
        for field, choice in scene_choices.items():
            if not isinstance(choice, dict) or not choice.get("value"):
                continue
            target = f" ({choice['target']})" if choice.get("target") else ""
            formatted.append(f"{field}{target}={choice['value']}")
        if formatted:
            notes.append(f"- Scene controls: {'; '.join(formatted)}")
    exclusions = layers.get("exclusions") or {}
    global_ex = [item for item in (exclusions.get("global") or []) if str(item).strip()]
    if global_ex:
        notes.append(f"- Global exclusions: {', '.join(global_ex)}")
    scoped_ex = [
        f"{item['target']}: no {item['concept']}"
        for item in (exclusions.get("scoped") or [])
        if isinstance(item, dict) and item.get("target") and item.get("concept")
    ]
    if scoped_ex:
        notes.append(f"- Local exclusions: {'; '.join(scoped_ex)}")
    return notes


def _format_fixed_anchors(requirements: dict[str, Any] | None) -> list[str]:
    if not requirements:
        return []
    anchors: list[str] = []
    tags = declared_tags(requirements)
    if tags:
        anchors.append(f"- Fixed tags (keep exact): {', '.join(tags)}")
    preset = ((requirements.get("layers") or {}).get("style") or {}).get("artist_preset")
    if isinstance(preset, dict):
        if preset.get("positive"):
            anchors.append(f"- Artist preset positive (preserve verbatim): {preset['positive']}")
        if preset.get("negative"):
            anchors.append(f"- Artist preset negative (preserve verbatim): {preset['negative']}")
    triggers = [
        word
        for lora in (requirements.get("loras") or [])
        if lora.get("enabled", True)
        for word in (lora.get("trigger_words") or [])
        if str(word).strip()
    ]
    if triggers:
        anchors.append(f"- LoRA trigger words (preserve verbatim): {', '.join(dict.fromkeys(triggers))}")
    locks = requirements.get("prompt_locks") or []
    if locks:
        lock_lines = [f"[{item['target']}] {item['text']}" for item in locks if item.get("text")]
        if lock_lines:
            anchors.append(f"- Locked literal fragments (must appear verbatim): {'; '.join(lock_lines)}")
    return anchors


def build_anima_messages(
    *,
    mode: str,
    bold: bool,
    delta_text: str,
    current_prompt: dict[str, str] | None,
    requirements: dict[str, Any] | None,
    model_guidance: dict[str, Any] | None,
    conversation_events: list[dict[str, Any]] | None = None,
    exact_fields: dict[str, str] | None = None,
) -> list[dict[str, str]]:
    """Build stateless, low-noise messages for the Anima prompt engine.

    The current prompt already represents the authoritative scene state; avoid
    replaying past turns or stale requirement layers that can conflict with
    newer edits or resurrect deleted ideas.
    """
    del conversation_events  # Kept in signature for call-site compatibility; not sent to LLM.
    active_key = "bold_rewrite" if bold else canonical_mode(mode)
    few_shots = CREATIVE_FEW_SHOTS if active_key in ("creative", "bold_rewrite") else FAITHFUL_FEW_SHOT
    system_content = f"{ANIMA_DIRECTOR_SYSTEM}\n{MODE_INSTRUCTIONS[active_key]}\n\n{few_shots}"
    messages: list[dict[str, str]] = [{"role": "system", "content": system_content}]

    sections: list[str] = []
    if model_guidance:
        display = model_guidance.get("display_name") or model_guidance.get("profile_id") or "Anima"
        note = model_guidance.get("notes") or ""
        avoid = model_guidance.get("avoid_adding") or []
        avoid_part = f" Never output {', '.join(avoid)} in either positive or negative." if avoid else ""
        sections.append(f"Model: {display}. {note}{avoid_part}".strip())

    has_current_prompt = bool(current_prompt and (current_prompt.get("positive") or current_prompt.get("negative")))
    if has_current_prompt and current_prompt is not None:
        sections.append(
            "Current prompt:\n"
            f"Positive: {current_prompt.get('positive', '').strip() or '(empty)'}\n"
            f"Negative: {current_prompt.get('negative', '').strip() or '(empty)'}"
        )

    # Only pass legacy layered requirement prose when starting from scratch or
    # explicitly recompiling without a new delta; never inject stale layer notes
    # during bold_rewrite when a live current prompt already exists.
    if not has_current_prompt or (not delta_text.strip() and not bold):
        req_notes = _format_optional_requirements(requirements)
        if req_notes:
            sections.append("Additional user notes / constraints:\n" + "\n".join(req_notes))

    anchor_notes = _format_fixed_anchors(requirements)
    if anchor_notes:
        sections.append("Fixed user anchors:\n" + "\n".join(anchor_notes))

    if exact_fields:
        frozen = ", ".join(exact_fields.keys())
        sections.append(f"Protected unchanged fields (copy verbatim): {frozen}")

    user_request = delta_text.strip()
    if user_request:
        sections.append(f"User request:\n{user_request}")
    elif bold:
        sections.append("User request:\nCreate a bold, visually distinct artistic reinterpretation of the current prompt.")
    else:
        sections.append("User request:\nGenerate/refine the complete Anima prompt from the notes and current prompt above.")

    messages.append({"role": "user", "content": "\n\n".join(sections)})
    return messages


def mentions_negative_edit(delta_text: str) -> bool:
    if not delta_text:
        return False
    return bool(re.search(
        r"负向|负面|排除|反向|清空|清除|重置|不要|去掉|删掉|移除|\bnegative\b|\bexclude\b|\bremove\b|\bclear\b",
        delta_text,
        re.IGNORECASE,
    ))
