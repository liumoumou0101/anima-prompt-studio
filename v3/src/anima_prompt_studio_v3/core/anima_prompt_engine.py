"""Streamlined, visual-first Anima prompt engine.

Combines a compact, non-duplicating Anima hybrid prompt specification (short
Danbooru anchor tags + 2-3 concise English scene sentences) with pre-declared
retired-term scrubbing and deterministic local hygiene/conflict auditing so
iterative follow-up edits do not accumulate contradictory zombie prompts.
"""
from __future__ import annotations

import json
import re
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .manual_tags import declared_tags, normalize_tag
from .scene_design import declared_scene_choices

CanonicalMode = Literal["creative", "faithful", "precise_edit"]


def canonical_mode(mode: str | None) -> CanonicalMode:
    if mode in ("faithful", "precise_edit"):
        return mode
    # Historical "expand" workspaces map smoothly to the upgraded creative mode.
    return "creative"


ANIMA_DIRECTOR_SYSTEM = """You are an expert visual director and Anima (2B DiT + Qwen3-0.6B) prompt craftsperson.
Craft crisp, high-adherence English prompts with ZERO repetition and ZERO conflicting leftovers.

Anima Hybrid Prompt Craft (Strict 2-Part Split):
1. Part 1 — Anchor Tags (comma-separated, lowercase with spaces, except `score_*` or exact LoRA triggers):
   - Order: `@artist` / LoRA triggers, subject count (`1girl, solo` or `1girl, 1boy`, never `1woman`), character/series, rating if needed, fixed appearance/outfit, AT MOST ONE framing tag (`close-up` / `upper body` / `cowboy shot` / `full body`), AT MOST ONE camera-angle tag (`from above` / `from below` / `eye level`), and core pose/action tag.
   - Keep tags lean. Do NOT dump 15 synonymous mood/lighting adjectives here.
2. Part 2 — Scene Sentences (2–3 concise, concrete English sentences right after a period):
   - Use prose ONLY for what tags cannot express: who does what to whom (interaction, hand placement, gaze), left/right spatial layout and attribute ownership, light direction/color temperature, and environment.
   - ZERO DUPLICATION: Never re-describe hair color, eye color, outfit, or style tags already written in Part 1 as poetic prose.
- Avoid photography-realism boilerplate (`DSLR, 8k, photorealistic`) and stacked SDXL brackets `((tag))`.
- Both `positive` and `negative` MUST be 100% English with ASCII punctuation (`, `). Never echo Chinese text.
- Never invent age tags (`mature female`, `adult woman`, `adult man`) or unrequested `@artist` / LoRA names.
- Preserve supplied fixed anchors (`artist_preset`, `manual_tags`, `lora_triggers`, `prompt_locks`) verbatim.
- Follow `Model:` length & variant notes (`score_*` forbidden on Aesthetic). Keep `negative` empty ("") unless existing negative must be preserved or exclusions are explicitly requested.

Conflict-Free Editing & Physical Consistency:
- Every scene must be physically coherent: at most ONE framing, ONE camera angle, ONE consistent time/lighting, and accurate headcount (`solo` NEVER with `2girls`/`1boy`).
- Whenever `Current prompt` is provided and the user requests a change, FIRST list every superseded or contradicted old tag/phrase in `"retired"` (covering BOTH Part 1 tags and Part 2 prose), and scrub ALL of them completely from the new `positive` (new pose retires old pose; new time/weather retires old light; new place retires old setting; new crop retires incompatible framing; new headcount updates `solo`/`1girl`/`1boy`).

Output Contract:
Return ONLY a single valid JSON object (no Markdown fences or commentary):
{"retired": ["obsolete old tag or phrase removed by this edit, or empty list on fresh prompt"], "positive": "complete English positive prompt", "negative": "complete English negative prompt or empty string", "summary": "一句简短中文说明本次设计或修改要点"}
"""

MODE_INSTRUCTIONS: dict[str, str] = {
    "creative": """Mode: CREATIVE DIRECTOR (导演扩写)
- Fresh prompt: elevate the user's idea into a vivid, focused Anima prompt (lean tags + 2–3 non-repetitive sentences covering framing, pose/gaze, light direction, and setting).
- Follow-up edit on `Current prompt`: first list all superseded old tags/phrases in `retired`, remove them from BOTH tags and prose, apply the new creative direction cleanly, and harmonize affected lighting/setting without padding.""",

    "faithful": """Mode: FAITHFUL TRANSLATION (忠实转译)
Translate and organize all explicit facts into clean Anima English (lean tags + concise sentences only where needed for actions, ownership, or layout).
- Do not invent unrequested lighting, poses, props, or style changes.
- On edits, first list replaced old facts in `retired` and remove them cleanly from both tags and prose.""",

    "precise_edit": """Mode: PRECISE EDIT (精准微调)
Treat `Current prompt` as the authoritative baseline.
- First list EVERY old tag and prose detail replaced or made impossible by the user's edit in `retired` (e.g. sitting retires standing; dusk retires midday sun; full body retires close-up crop), and scrub them from BOTH Part 1 and Part 2.
- Apply ONLY the requested changes plus their necessary visual consequences; keep all unrelated subjects, framing, lighting, and style intact. Copy protected fields verbatim.""",

    "bold_rewrite": """Mode: BOLD REIMAGINE (灵感重构)
Create one visibly distinct artistic reinterpretation of `Current prompt` for side-by-side comparison.
- Keep core subjects, identities, counts, explicit exclusions, and fixed anchors.
- List discarded old framing, camera angle, pose, and lighting tokens in `retired`, then build a fresh, cohesive camera/staging/light design with zero leftover conflicting angles or lighting.""",
}

CREATIVE_FEW_SHOTS = """Examples:
- Fresh: "栗色长发女孩在雨夜便利店门口撑伞，清透动画电影感"
  Output: {"retired": [], "positive": "1girl, solo, long chestnut hair, cream knit cardigan, dark pleated skirt, clear umbrella, anime film aesthetic, cowboy shot. She stands beneath a glowing convenience store awning at night, tilting her transparent umbrella over one shoulder as she glances off-frame toward the wet street. Cool blue rain streaks fall through the air while warm amber shop light and cyan neon shimmer on the damp asphalt.", "negative": "", "summary": "构建雨夜便利店冷暖对比光影，前段定外貌穿搭与中景，后段两句交代撑伞动作与环境光。"}
- Edit (Current: "1girl, solo, white sundress, standing, sunlit park, upper body. She smiles under bright midday sun on a grassy path." | Request: "改成雨夜室内窗边坐着，穿黑色风衣，全身")
  Output: {"retired": ["white sundress", "standing", "sunlit park", "upper body", "bright midday sun", "grassy path"], "positive": "1girl, solo, black trench coat, sitting, rainy night, indoor window, full body. She sits beside a rain-streaked floor-to-ceiling window in a dim apartment, legs tucked loosely as she gazes out at the wet city lights. Cool blue streetlight glow cuts across the glass, casting soft reflections over the dark wooden floor.", "negative": "", "summary": "清除旧白裙、站姿、正午公园与半身裁切，重构为雨夜室内窗边坐姿全身构图。"}"""

FAITHFUL_FEW_SHOT = """Example:
- Input: "一位黑发成年女性穿红外套站在画面左侧，半身像，安静图书馆，水彩插画"
  Output: {"retired": [], "positive": "1girl, solo, black hair, red coat, upper body, watercolor illustration. She stands on the left side of the frame inside a quiet library lined with wooden bookshelves. Soft natural daylight settles evenly across the room.", "negative": "", "summary": "按原意整理为标签与短句，保留左侧站位、半身取景与水彩画风。"}"""


class AnimaPromptOutput(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=False)
    retired: list[str] = Field(default_factory=list, max_length=60)
    positive: str = Field(min_length=1, max_length=20_000)
    negative: str = Field(default="", max_length=20_000)
    summary: str = Field(default="", max_length=1_000)
    warnings: list[str] = Field(default_factory=list, max_length=20)
    conflicts: list[str] = Field(default_factory=list, max_length=10)
    layer_updates: dict[str, Any] = Field(default_factory=dict)

    @field_validator("retired", mode="before")
    @classmethod
    def clean_retired(cls, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in value:
            if not isinstance(item, str):
                continue
            text = item.strip()
            key = text.lower()
            if text and key not in seen:
                seen.add(key)
                cleaned.append(text)
        return cleaned[:60]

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


def _is_turbo_guidance(model_guidance: dict[str, Any] | None) -> bool:
    if not model_guidance:
        return False
    variant = str(model_guidance.get("variant") or "").strip().lower()
    neg_mode = str(model_guidance.get("negative_prompt_mode") or "").strip().lower()
    display = str(model_guidance.get("display_name") or model_guidance.get("profile_id") or "").lower()
    return variant == "turbo" or neg_mode == "disabled" or "turbo" in display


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
        if _is_turbo_guidance(model_guidance):
            budget_part = (
                " Target length: 45–85 words total (Turbo CFG=1 follows short, direct prompts best; "
                "avoid flowery atmosphere filler; keep negative empty unless requested)."
            )
        else:
            budget_part = " Target length: 65–115 words total (concrete, zero repetition between tags and prose)."
        sections.append(f"Model: {display}. {note}{avoid_part}{budget_part}".strip())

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


# ---------------------------------------------------------------------------
# Deterministic ANIMA prompt hygiene, retired-tag cleanup & conflict auditing
# ---------------------------------------------------------------------------

_MULTI_PERSON_RE = re.compile(
    r"\b(?:[2-9]\d*\s*(?:girls|boys|people|women|men)|multiple\s+(?:girls|boys|people|others)|crowd|group)\b",
    re.IGNORECASE,
)
_SCORE_TAG_RE = re.compile(r"^score[\s_]\d(?:[\s_]up)?$", re.IGNORECASE)

_FRAMING_CLOSE_RE = re.compile(r"\b(?:extreme close-up|close-up|face focus|portrait)\b", re.IGNORECASE)
_FRAMING_WIDE_RE = re.compile(r"\b(?:full body|wide shot|very wide shot|long shot|establishing shot)\b", re.IGNORECASE)

_ANGLE_HIGH_RE = re.compile(r"\b(?:from above|high angle|high-angle|bird's-eye view|bird eye view|overhead shot)\b", re.IGNORECASE)
_ANGLE_LOW_RE = re.compile(r"\b(?:from below|low angle|low-angle|worm's-eye view|worm eye view)\b", re.IGNORECASE)

_TIME_NIGHT_RE = re.compile(r"\b(?:midnight|starry sky|moonlight|moonlit|rainy night|at night|nighttime)\b", re.IGNORECASE)
_TIME_DAY_RE = re.compile(r"\b(?:midday sun|midday sunlight|noon sunlight|bright daylight|sunny afternoon|morning sun)\b", re.IGNORECASE)

_SILHOUETTE_RE = re.compile(r"\b(?:silhouetted|silhouette)\b", re.IGNORECASE)
_EYE_FOCUS_RE = re.compile(r"\b(?:eye focus|face focus|detailed eyes)\b", re.IGNORECASE)


def _strip_emphasis_wrappers(token: str) -> str:
    text = token.strip()
    for _ in range(8):
        m = re.fullmatch(r"\((.*?)(?::\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+))?\)|\[(.*)\]", text)
        if not m:
            break
        text = (m.group(1) if m.group(1) is not None else m.group(2)).strip()
    return text


def _tag_key(token: str) -> str:
    return normalize_tag(_strip_emphasis_wrappers(token))


def _collect_protected_context(requirements: dict[str, Any] | None) -> tuple[list[str], set[str]]:
    """Return (literal_blocks_to_mask, protected_tag_keys)."""
    literals: list[str] = []
    keys: set[str] = set()
    if not requirements:
        return literals, keys

    for tag in declared_tags(requirements):
        keys.add(_tag_key(tag))

    preset = ((requirements.get("layers") or {}).get("style") or {}).get("artist_preset")
    if isinstance(preset, dict):
        pos_preset = (preset.get("positive") or "").strip()
        if pos_preset:
            literals.append(pos_preset)
            for tok in re.split(r"[,\n]+", pos_preset):
                if tok.strip():
                    keys.add(_tag_key(tok))

    for lora in requirements.get("loras") or []:
        if not lora.get("enabled", True):
            continue
        for word in lora.get("trigger_words") or []:
            w = str(word).strip()
            if w:
                keys.add(_tag_key(w))

    for lock in requirements.get("prompt_locks") or []:
        if lock.get("target") == "positive" and lock.get("text"):
            txt = str(lock["text"]).strip()
            if txt:
                literals.append(txt)
                keys.add(_tag_key(txt))

    # Mask longer literal blocks first to avoid partial shadowing.
    literals = sorted(set(literals), key=len, reverse=True)
    return literals, keys


def _split_tag_prefix_and_prose(text: str) -> tuple[str, str]:
    """Split leading comma-separated tag section from trailing English prose.

    A period not preceded by a digit (to preserve tokens like `v1.2`) followed
    by whitespace or end-of-string marks the boundary between Part 1 and Part 2.
    """
    m = re.search(r"(?<!\d)\.(?:\s+|$)", text)
    if not m:
        return text, ""
    head = text[: m.start()].strip()
    tail = text[m.end() :].strip()
    return head, tail


def _clean_tag_block(
    tag_block: str,
    *,
    retired_keys: set[str],
    protected_keys: set[str],
    forbid_score: bool,
) -> tuple[str, list[str]]:
    raw_tokens = [tok.strip() for tok in tag_block.split(",")]
    seen: set[str] = set()
    kept: list[str] = []
    warnings: list[str] = []

    for tok in raw_tokens:
        if not tok:
            continue
        key = _tag_key(tok)
        if not key:
            continue
        if key in seen:
            continue
        if forbid_score and _SCORE_TAG_RE.match(key) and key not in protected_keys:
            continue
        if key in retired_keys:
            if key in protected_keys:
                warnings.append(
                    f"「{tok}」仍被左侧固定标签 / LoRA 触发词锁定，若要彻底移除请先取消勾选对应项。"
                )
            else:
                continue
        seen.add(key)
        kept.append(tok)

    # Auto-clean unambiguous headcount contradiction: `solo` alongside multi-person tags.
    joined_keys = ", ".join(_tag_key(t) for t in kept)
    has_1girl = any(_tag_key(t) == "1girl" for t in kept)
    has_1boy = any(_tag_key(t) == "1boy" for t in kept)
    is_multi = (has_1girl and has_1boy) or bool(_MULTI_PERSON_RE.search(joined_keys))
    if is_multi and any(_tag_key(t) == "solo" for t in kept):
        if "solo" in protected_keys:
            warnings.append("提示词中同时存在多人标签与已锁定的 `solo`，请检查人数标签。")
        else:
            kept = [t for t in kept if _tag_key(t) != "solo"]

    return ", ".join(kept), warnings


def sanitize_anima_tag_hygiene(
    positive: str,
    *,
    requirements: dict[str, Any] | None = None,
    retired: list[str] | None = None,
    model_guidance: dict[str, Any] | None = None,
) -> tuple[str, list[str]]:
    """Deterministically clean full-width punctuation, duplicate tags, leaked retired
    tags, and unambiguous headcount conflicts without disturbing protected blocks.
    """
    text = (positive or "").strip()
    if not text:
        return "", []

    literals, protected_keys = _collect_protected_context(requirements)
    placeholders: list[tuple[str, str]] = []
    masked = text
    for lit in literals:
        if lit in masked:
            marker = f"__ANIMAPROT{uuid4().hex}__"
            masked = masked.replace(lit, marker)
            placeholders.append((marker, lit))

    # Normalize stray full-width commas/semicolons/periods outside protected literals.
    masked = re.sub(r"[，；]+", ", ", masked)
    masked = masked.replace("。", ". ")
    masked = re.sub(r"[ \t]+", " ", masked)

    retired_keys = {_tag_key(item) for item in (retired or []) if item and item.strip()}
    forbid_score = bool(
        model_guidance
        and any("score" in str(item).lower() for item in (model_guidance.get("avoid_adding") or []))
    )

    head, tail = _split_tag_prefix_and_prose(masked)
    cleaned_head, warnings = _clean_tag_block(
        head,
        retired_keys=retired_keys,
        protected_keys=protected_keys,
        forbid_score=forbid_score,
    )

    if tail:
        tail = re.sub(r"\s+,", ",", tail)
        tail = re.sub(r",\s*,+", ", ", tail).strip()
        rebuilt = f"{cleaned_head}. {tail}" if cleaned_head else tail
    else:
        rebuilt = cleaned_head

    # Restore masked protected blocks.
    for marker, lit in placeholders:
        rebuilt = rebuilt.replace(marker, lit)

    rebuilt = re.sub(r",\s*,+", ", ", rebuilt).strip(" ,")
    return rebuilt, list(dict.fromkeys(warnings))


def audit_anima_prompt_conflicts(
    positive: str,
    *,
    requirements: dict[str, Any] | None = None,
    retired: list[str] | None = None,
    model_guidance: dict[str, Any] | None = None,
) -> list[str]:
    """Audit a final ANIMA positive prompt for lingering contradictions and
    locked-anchor collisions; returns concise Chinese warnings (never raises).
    """
    text = (positive or "").strip()
    if not text:
        return []

    warnings: list[str] = []
    _, protected_keys = _collect_protected_context(requirements)
    head, _ = _split_tag_prefix_and_prose(text)
    present_tag_keys = {_tag_key(tok) for tok in re.split(r"[,\n]+", head) if tok.strip()}

    # 1. Check if any retired term was resurrected by a fixed anchor/LoRA trigger.
    for item in retired or []:
        key = _tag_key(item)
        if key and key in protected_keys and key in present_tag_keys:
            warnings.append(
                f"「{item.strip()}」仍被左侧固定标签 / LoRA 触发词锁定，若要彻底移除请先取消勾选对应项。"
            )

    # 2. Mutually exclusive framing / shot distance.
    m_close = _FRAMING_CLOSE_RE.search(text)
    m_wide = _FRAMING_WIDE_RE.search(text)
    if m_close and m_wide:
        warnings.append(
            f"检测到冲突景别词（`{m_close.group(0)}` 与 `{m_wide.group(0)}` 同时存在），建议只保留一个景别。"
        )

    # 3. Mutually exclusive camera pitch angles.
    m_high = _ANGLE_HIGH_RE.search(text)
    m_low = _ANGLE_LOW_RE.search(text)
    if m_high and m_low:
        warnings.append(
            f"检测到冲突机位视角（`{m_high.group(0)}` 与 `{m_low.group(0)}` 同时存在），建议只保留一个视角。"
        )

    # 4. Mutually exclusive time / lighting.
    m_night = _TIME_NIGHT_RE.search(text)
    m_day = _TIME_DAY_RE.search(text)
    if m_night and m_day:
        warnings.append(
            f"检测到冲突时段/光照（`{m_night.group(0)}` 与 `{m_day.group(0)}` 同时存在），请核对是否残留旧光影。"
        )

    # 5. Silhouette vs explicit eye/face focus.
    m_sil = _SILHOUETTE_RE.search(text)
    m_eye = _EYE_FOCUS_RE.search(text)
    if m_sil and m_eye:
        warnings.append(
            f"检测到剪影与细部特写冲突（`{m_sil.group(0)}` 与 `{m_eye.group(0)}`），可能导致光照或五官不稳定。"
        )

    # 6. Aesthetic score_* check.
    if model_guidance and any("score" in str(x).lower() for x in (model_guidance.get("avoid_adding") or [])):
        if re.search(r"\bscore_\d", text, re.IGNORECASE):
            warnings.append("当前模型（Aesthetic）不建议使用 `score_*` 质量标签，请酌情移除。")

    return list(dict.fromkeys(warnings))
