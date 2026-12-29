"""Workspace-backed turns. No generation queue calls belong in this module."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
import json
import re
from typing import Annotated, Any, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from ..core.anima_prompt_engine import (
    ANIMA_DIRECTOR_SYSTEM,
    AnimaPromptOutput,
    audit_anima_prompt_conflicts,
    build_anima_messages,
    mentions_negative_edit,
    parse_anima_output,
    sanitize_anima_tag_hygiene,
)
from ..core.manual_tags import declared_tags, normalize_tag
from ..core.profiles import ModelProfileRegistry
from ..core.prompt_guidance import model_prompt_guidance
from ..core.prompt_language import contains_chinese
from ..core.requirements import (
    CONTENT_MODELS,
    ContractModel,
    Mode,
    PromptEdit,
    Requirements,
    WorkbenchError,
    apply_layer_updates,
    compile_prompt,
    compile_state,
    dump,
)
from ..core.rewrite_scope import exact_prompt_fields
from .workspace_store import WorkspaceRevisionConflictError, WorkspaceStore

# Kept exported for diagnostics and evaluation scripts.
REWRITE_SYSTEM = ANIMA_DIRECTOR_SYSTEM


def _declares_artist(name: str, source: str) -> bool:
    source = source.casefold().replace(r"\(", "(").replace(r"\)", ")")
    spelling = r"(?:_|\s)+".join(re.escape(part) for part in name.split())
    token = rf"{spelling}(?![a-z0-9_])"
    if re.search(rf"@{token}", source):
        return True
    return bool(
        re.search(r"画师|畫師|画风|畫風|艺术家|藝術家|\bartist\b|\b(?:art\s+by|style\s+of)\b", source)
        and re.search(rf"(?<![a-z0-9_]){token}", source)
    )


class WorkspaceCommand(ContractModel):
    workspace_id: str = Field(pattern=r"^workspace_[A-Za-z0-9]+$")
    revision: int = Field(ge=1)


class TurnDelta(ContractModel):
    kind: Literal["user_text"] = "user_text"
    text: str = Field(max_length=4000)


class TurnRequest(WorkspaceCommand):
    task: Literal["rewrite", "sync_requirements", "bold_rewrite"] = "rewrite"
    mode: Mode = "creative"
    delta: TurnDelta
    compiled: PromptEdit | None = None
    preview: bool = False
    document_id: str | None = Field(default=None, min_length=1, max_length=128)
    context_token: str | None = Field(default=None, min_length=1, max_length=128)
    request_id: str | None = Field(default=None, min_length=1, max_length=128)
    editor_epoch: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def paired_editor_context(self):
        if (self.document_id is None) != (self.context_token is None):
            raise ValueError("document_id and context_token must be supplied together")
        return self


class TurnOutput(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)
    layer_updates: dict[str, Any] = Field(default_factory=dict, max_length=5)
    positive: Annotated[str, StringConstraints(strip_whitespace=False)] = Field(min_length=1, max_length=20_000)
    negative: Annotated[str, StringConstraints(strip_whitespace=False)] = Field(default="", max_length=20_000)
    summary: str = Field(default="", max_length=1_000)
    warnings: list[str] = Field(default_factory=list, max_length=20)
    conflicts: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("positive")
    @classmethod
    def nonblank_positive(cls, value):
        if not value.strip():
            raise ValueError("positive must contain content")
        return value


def decode_turn_object(raw: str) -> dict:
    """Unwrap only unambiguous formatting, never extract prompts from prose."""
    def unique_object(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("Duplicate JSON key")
            value[key] = item
        return value

    if not isinstance(raw, str) or len(raw) > 100_000:
        raise ValueError("Invalid structured response")
    value: Any = raw
    for _ in range(4):
        if isinstance(value, str):
            text = value.strip()
            fence = re.fullmatch(r"```(?:json)?\s*\n([\s\S]*?)\n?```", text, flags=re.IGNORECASE)
            if fence:
                text = fence[1].strip()
            value = json.loads(text, object_pairs_hook=unique_object)
        if isinstance(value, dict) and len(value) == 1 and next(iter(value)) in {"result", "output", "data"}:
            value = next(iter(value.values()))
            continue
        if not isinstance(value, dict):
            raise ValueError("Expected a JSON object")
        return value
    raise ValueError("Too many response wrappers")


def parse_turn_output(raw: str) -> TurnOutput:
    value = decode_turn_object(raw)
    value.pop("touched_layers", None)
    return TurnOutput.model_validate(value)


def active_prompt_requirements(requirements: Requirements) -> dict:
    result = dump(requirements)
    result["loras"] = [resource for resource in result["loras"] if resource.get("enabled", True)]
    return result


def validate_rewrite_language_inputs(requirements: Requirements) -> None:
    """Literal controls cannot be translated to satisfy the English contract."""
    sources = {
        "手动标签或画师标签": declared_tags(dump(requirements)),
        "LoRA 触发词": list(dict.fromkeys(word for lora in requirements.loras if lora.enabled for word in lora.trigger_words)),
        "固定片段": [lock.text for lock in requirements.prompt_locks],
    }
    conflicts = [name for name, values in sources.items() if any(contains_chinese(value) for value in values)]
    if conflicts:
        raise WorkbenchError(
            "prompt_language_conflict",
            "Anima 生成的提示词须使用英文，但"
            + "、".join(conflicts)
            + "含中文且要求原样保留。请将对应内容改为英文，或移除对应标签、触发词或固定片段后重试；当前版本未修改。",
        )


async def _await_connected(completion, disconnected, timeout_s: float):
    """Cancel the pending transport promptly when its HTTP caller goes away."""
    if disconnected is None:
        return await asyncio.wait_for(completion, timeout=timeout_s)

    stopped = asyncio.Event()

    async def watch_disconnect():
        while not stopped.is_set():
            if await disconnected():
                return
            if stopped.is_set():
                return
            await asyncio.sleep(0.2)

    pending = asyncio.create_task(completion)
    watcher = asyncio.create_task(watch_disconnect())
    try:
        done, _ = await asyncio.wait({pending, watcher}, timeout=timeout_s, return_when=asyncio.FIRST_COMPLETED)
        if watcher in done:
            watcher.result()
            raise asyncio.CancelledError()
        if pending in done:
            return pending.result()
        raise TimeoutError()
    finally:
        stopped.set()
        for task in (pending, watcher):
            if not task.done():
                task.cancel()
        await asyncio.gather(pending, watcher, return_exceptions=True)


SYNC_REQUIREMENTS_SYSTEM = """Synchronize Chinese image requirements from reviewed English prompts.
Return a single JSON object with fields:
{"layer_updates":{"subject":{"text":"..."}},"positive":"verbatim compiled.positive","negative":"verbatim compiled.negative","warnings":[],"conflicts":[]}
Copy compiled.positive and compiled.negative VERBATIM into positive and negative.
Allowed layer_updates keys and content fields:
subject: text; lighting: text; style: text, medium, artists;
composition: text, shot; exclusions: global (string array), scoped (target/concept array).
Use concise Chinese for requirement descriptions. Never edit locked layers or read-only controls (manual tags, artist_preset, prompt_locks, LoRAs, composition.design, lighting.mood).
If all unlocked requirement content already agrees, return layer_updates={}.
"""


class ConversationService:
    def __init__(self, store: WorkspaceStore):
        self.store = store
        self.profiles = ModelProfileRegistry.built_in()
        self.active: set[str] = set()

    async def turn(self, request: TurnRequest, disconnected=None) -> dict:
        active_key = request.workspace_id + (":" + request.document_id if request.document_id else "")
        if active_key in self.active:
            raise WorkbenchError("rate_limited", "该工作台已有修改正在处理。")
        self.active.add(active_key)
        try:
            return await self._turn(request, disconnected)
        finally:
            self.active.discard(active_key)

    async def _turn(self, request: TurnRequest, disconnected) -> dict:
        from ..prompt_assistant.services.llm import LLMService

        record = await asyncio.to_thread(self.store.get, request.workspace_id)
        if record["revision"] != request.revision:
            raise WorkspaceRevisionConflictError(record["revision"])
        context = (request.document_id, request.context_token) if request.document_id and request.context_token else None
        if context is not None:
            self.store.check_editor_context(request.workspace_id, *context)

        draft = deepcopy(record["draft"])
        from ..core.model_versions import is_non_anima_model
        if is_non_anima_model(draft.get("model_profile")):
            label = "MOSS" if draft.get("model_profile") == "moss_image_sft_int8" else "Krea 2"
            raise WorkbenchError("unsupported_model_family", f"{label} 请使用独立工作台，不支持 ANIMA 对话编译。")

        syncing = request.task == "sync_requirements"
        bold = request.task == "bold_rewrite"
        if request.task == "rewrite":
            draft["mode"] = request.mode
        if request.task == "rewrite" and not request.delta.text and compile_state(draft) == "fresh":
            raise WorkbenchError("empty_turn", "要求未变化，无需重新编译。")

        canonical = Requirements.model_validate(draft["requirements"]) if draft["requirements"] else Requirements.empty()
        current_prompt = (
            dump(request.compiled)
            if request.compiled
            else ({key: draft["compiled"][key] for key in ("positive", "negative")} if draft["compiled"] else None)
        )
        has_prompt = bool(current_prompt and current_prompt["positive"].strip())

        if bold and not has_prompt:
            raise WorkbenchError("empty_prompt", "请先填写正向提示词，再进行灵感重构。")
        if syncing and not has_prompt:
            raise WorkbenchError("empty_prompt", "请先填写或保存英文提示词，再同步画面要求。")
        if (
            not syncing
            and not request.delta.text.strip()
            and not has_prompt
            and not any(
                (
                    canonical.layers.subject.text,
                    canonical.layers.style.text,
                    canonical.layers.style.medium,
                    canonical.layers.style.artists,
                    canonical.layers.subject.character_tags,
                    canonical.layers.subject.series_tags,
                    canonical.layers.subject.general_tags,
                    canonical.layers.style.manual_artist_tags,
                    canonical.layers.lighting.text,
                    canonical.layers.composition.text,
                    canonical.layers.composition.shot,
                    canonical.layers.lighting.mood,
                    any((canonical.layers.composition.design.model_dump().values()))
                    if canonical.layers.composition.design
                    else False,
                )
            )
        ):
            raise WorkbenchError("empty_requirements", "请先填写要画的内容。")

        if not syncing:
            validate_rewrite_language_inputs(canonical)

        deadline = asyncio.get_running_loop().time() + 150

        def remaining_budget(limit: float) -> float:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise TimeoutError()
            return min(remaining, limit)

        if syncing:
            return await self._sync_requirements(
                LLMService=LLMService,
                request=request,
                record=record,
                draft=draft,
                canonical=canonical,
                current_prompt=current_prompt,
                context=context,
                disconnected=disconnected,
                remaining_budget=remaining_budget,
            )

        canonical_requirements = active_prompt_requirements(canonical)
        exact_fields = exact_prompt_fields(request.delta.text, current_prompt)
        guidance = model_prompt_guidance(draft.get("model_profile", "anima_aesthetic_v1"), self.profiles)
        messages = build_anima_messages(
            mode=draft.get("mode", "creative"),
            bold=bold,
            delta_text=request.delta.text,
            current_prompt=current_prompt,
            requirements=canonical_requirements,
            model_guidance=guidance,
            conversation_events=draft.get("conversation_events", []),
            exact_fields=exact_fields,
        )

        output = await self._generate_anima_prompt(
            LLMService=LLMService,
            messages=messages,
            current_prompt=current_prompt,
            delta_text=request.delta.text,
            exact_fields=exact_fields,
            disconnected=disconnected,
            remaining_budget=remaining_budget,
        )

        hygiene_warnings: list[str] = []
        if "positive" not in exact_fields:
            output.positive, hygiene_warnings = sanitize_anima_tag_hygiene(
                output.positive,
                requirements=canonical_requirements,
                retired=output.retired,
                model_guidance=guidance,
            )

        # Keep existing requirements intact without forcing LLM ledger rewrites.
        merged = canonical
        if draft["requirements"] is None:
            merged.revision = 1
        draft["requirements"] = dump(merged)
        draft["compiled"] = compile_prompt(
            draft,
            PromptEdit(positive=output.positive, negative=output.negative),
            source="llm",
        )
        if any(draft["compiled"][field] != literal for field, literal in exact_fields.items()):
            raise WorkbenchError("scene_design_conflict", "要求逐字保留的提示词与已选标签或画师串冲突，请核对固定内容。")

        audit_warnings = audit_anima_prompt_conflicts(
            draft["compiled"]["positive"],
            requirements=canonical_requirements,
            retired=output.retired,
            model_guidance=guidance,
        )

        prompt_changed = current_prompt is None or any(
            draft["compiled"][key] != current_prompt.get(key, "") for key in ("positive", "negative")
        )
        summary = output.summary.strip()
        notes = list(
            dict.fromkeys(
                w.strip()
                for w in [*output.warnings, *hygiene_warnings, *audit_warnings]
                if isinstance(w, str) and w.strip()
            )
        )[:20]
        if summary and summary not in notes:
            notes.insert(0, summary)

        result_message = (
            summary
            if prompt_changed and summary
            else ("提示词已更新。" if prompt_changed else "本次未改变英文提示词；修改意见已保留，未自动提交图片。")
        )
        previous_compiled = record["draft"].get("compiled") or {}
        unchanged = (
            draft["mode"] == record["draft"]["mode"]
            and draft["requirements"] == record["draft"]["requirements"]
            and compile_state(record["draft"]) == "fresh"
            and all(draft["compiled"][key] == previous_compiled.get(key) for key in ("positive", "negative"))
        )
        if disconnected is not None and await disconnected():
            raise asyncio.CancelledError()
        if unchanged or (bold and not prompt_changed):
            current = self.store.get(request.workspace_id)
            if context is not None:
                self.store.check_editor_context(request.workspace_id, *context)
            if current["revision"] != request.revision:
                raise WorkspaceRevisionConflictError(current["revision"])
            return {
                **current,
                "workspace_id": current["id"],
                "unchanged": True,
                "message": "当前提示词与候选一致。" if bold else result_message,
                "prompt_changed": prompt_changed,
                "changed_layers": [],
                "positive": draft["compiled"]["positive"],
                "negative": draft["compiled"]["negative"],
                "warnings": notes,
                "compile_state": current["draft"]["compile_state"],
                "engine": "prompt_assistant_llm",
            }

        draft["conversation_events"] = (
            draft.get("conversation_events", [])
            + [
                {
                    "id": f"evt_{uuid4().hex}",
                    "delta": request.delta.text,
                    "changed_layers": [],
                    "warnings": notes,
                    "summary": summary,
                    "before_revision": request.revision,
                    "after_revision": request.revision + 1,
                    "created_at": datetime.now(UTC).isoformat(),
                }
            ]
        )[-100:]

        if disconnected is not None and await disconnected():
            raise asyncio.CancelledError()
        if request.preview or bold:
            proposal = self.store.create_proposal(
                request.workspace_id,
                expected_revision=request.revision,
                draft=draft,
                metadata={"task": request.task, "changed_layers": [], "warnings": notes},
                editor_context=context,
            )
            return {
                **proposal,
                "unchanged": False,
                "prompt_changed": prompt_changed,
                "message": result_message,
                "positive": draft["compiled"]["positive"],
                "negative": draft["compiled"]["negative"],
                "engine": "prompt_assistant_llm",
            }

        saved = self.store.transform(
            request.workspace_id,
            expected_revision=request.revision,
            operation=lambda _: draft,
            editor_context=context,
        )
        return {
            **saved,
            "compile_state": saved["draft"]["compile_state"],
            "unchanged": False,
            "prompt_changed": prompt_changed,
            "message": result_message,
            "changed_layers": [],
            "positive": draft["compiled"]["positive"],
            "negative": draft["compiled"]["negative"],
            "warnings": notes,
            "workspace_id": saved["id"],
            "engine": "prompt_assistant_llm",
        }

    async def _generate_anima_prompt(
        self,
        *,
        LLMService,
        messages: list[dict[str, str]],
        current_prompt: dict[str, str] | None,
        delta_text: str,
        exact_fields: dict[str, str],
        disconnected,
        remaining_budget,
    ) -> AnimaPromptOutput:
        check_messages = list(messages)
        for attempt in range(2):
            if disconnected is not None and await disconnected():
                raise asyncio.CancelledError()
            budget = remaining_budget(40 if attempt else 90)
            result = await _await_connected(
                LLMService.complete(
                    messages=check_messages,
                    images=None,
                    disable_thinking=True,
                    timeout_s=budget,
                    task="rewrite",
                ),
                disconnected,
                budget,
            )
            raw = result.get("text") if isinstance(result, dict) else None
            untranslated_fields: list[str] = []
            try:
                output = parse_anima_output(raw)
                # Preserve existing negative prompt if the model accidentally dropped it
                # during a positive-only request.
                if (
                    current_prompt
                    and current_prompt.get("negative", "").strip()
                    and not output.negative.strip()
                    and not mentions_negative_edit(delta_text)
                    and not contains_chinese(current_prompt["negative"])
                ):
                    output.negative = current_prompt["negative"]
                for field, literal in exact_fields.items():
                    setattr(output, field, literal)
                untranslated_fields = [
                    field for field in ("positive", "negative") if contains_chinese(getattr(output, field))
                ]
                if untranslated_fields:
                    raise ValueError("Untranslated prompt content")
                return output
            except (ValidationError, ValueError, TypeError):
                if attempt:
                    if untranslated_fields:
                        raise WorkbenchError(
                            "llm_generation_failed",
                            "模型生成的提示词仍含中文，自动翻译修复一次后仍未通过；当前版本未修改。请重试，或在模型设置中更换模型。",
                        ) from None
                    raise WorkbenchError(
                        "llm_generation_failed",
                        "模型回复格式不符合工作台要求，自动修复一次后仍无效；当前版本未修改。请重试，或在模型设置中测试兼容性并更换模型。",
                    ) from None
                repair = (
                    "The previous reply still contains Chinese in "
                    + ", ".join(untranslated_fields)
                    + ". Translate those Chinese parts cleanly into natural English while keeping all details, and return ONLY the JSON object "
                    '{"positive":"...","negative":"...","summary":"..."}.'
                    if untranslated_fields
                    else 'The previous reply was not valid JSON. Return ONLY a single valid JSON object matching {"positive":"English prompt","negative":"English negative or empty","summary":"一句中文说明"}, with no Markdown or commentary.'
                )
                check_messages = [
                    *check_messages,
                    {"role": "assistant", "content": raw[:30_000] if isinstance(raw, str) else ""},
                    {"role": "user", "content": repair},
                ]
        raise WorkbenchError("llm_generation_failed", "模型生成失败，请重试。")

    async def _sync_requirements(
        self,
        *,
        LLMService,
        request: TurnRequest,
        record: dict,
        draft: dict,
        canonical: Requirements,
        current_prompt: dict[str, str],
        context,
        disconnected,
        remaining_budget,
    ) -> dict:
        messages = [
            {"role": "system", "content": SYNC_REQUIREMENTS_SYSTEM},
            {
                "role": "user",
                "content": json.dumps(
                    {
                        "requirements": active_prompt_requirements(canonical),
                        "compiled": current_prompt,
                        "delta": dump(request.delta),
                    },
                    ensure_ascii=False,
                ),
            },
        ]
        budget = remaining_budget(60)
        result = await _await_connected(
            LLMService.complete(messages=messages, images=None, disable_thinking=True, timeout_s=budget, task="rewrite"),
            disconnected,
            budget,
        )
        raw = result.get("text") if isinstance(result, dict) else None
        try:
            output = parse_turn_output(raw)
        except (ValidationError, ValueError, TypeError):
            raise WorkbenchError("llm_generation_failed", "同步画面要求失败，模型返回格式无效；当前版本未修改。") from None
        if output.conflicts:
            raise WorkbenchError("scene_design_conflict", "画面要求冲突：" + "；".join(output.conflicts))
        merged = apply_layer_updates(canonical, output.layer_updates)
        changed = [name for name in CONTENT_MODELS if getattr(canonical.layers, name) != getattr(merged.layers, name)]
        merged.revision = 1 if record["draft"]["requirements"] is None else canonical.revision + bool(changed)
        new_artists = {normalize_tag(name) for name in merged.layers.style.artists} - {
            normalize_tag(name) for name in canonical.layers.style.artists
        }
        if any(not _declares_artist(name, current_prompt["positive"]) for name in new_artists):
            raise WorkbenchError("invalid_layer_updates", "模型新增了用户未声明的画师。")
        draft["requirements"] = dump(merged)
        draft["compiled"] = compile_prompt(
            draft,
            PromptEdit(positive=current_prompt["positive"], negative=current_prompt["negative"]),
            source="user",
        )
        draft["compiled"]["requirements_synced"] = True
        if not changed:
            current = self.store.get(request.workspace_id)
            if current["revision"] != request.revision:
                raise WorkspaceRevisionConflictError(current["revision"])
            return {
                **current,
                "workspace_id": current["id"],
                "unchanged": True,
                "message": "画面要求与当前提示词一致。",
                "prompt_changed": False,
                "changed_layers": [],
                "positive": current_prompt["positive"],
                "negative": current_prompt["negative"],
                "warnings": output.warnings,
                "compile_state": current["draft"]["compile_state"],
                "engine": "prompt_assistant_llm",
            }
        proposal = self.store.create_proposal(
            request.workspace_id,
            expected_revision=request.revision,
            draft=draft,
            metadata={"task": "sync_requirements", "changed_layers": changed, "warnings": output.warnings},
            editor_context=context,
        )
        return {
            **proposal,
            "unchanged": False,
            "prompt_changed": False,
            "message": "已整理中文画面要求，可确认是否采用。",
            "positive": current_prompt["positive"],
            "negative": current_prompt["negative"],
            "engine": "prompt_assistant_llm",
        }

    def reset(self, request: WorkspaceCommand) -> dict:
        def clear(draft):
            draft.update(
                mode="creative",
                requirements=None,
                compiled=None,
                reference_pin=None,
                conversation_events=[],
            )
            return draft

        return self.store.transform(request.workspace_id, expected_revision=request.revision, operation=clear)
