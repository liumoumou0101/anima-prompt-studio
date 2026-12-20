"""Service layer for Novel-to-Scene Storyboard Studio: chunking, Scene Bible continuity, 3-family prompts, bridge shots, and generation."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
from threading import Event, Lock, Thread
from typing import Any
from uuid import uuid4

from ..core.novel_chunker import chunk_novel_text, normalize_novel_text
from ..core.novel_extractor import (
    ExtractionDensity,
    aspect_to_dimensions,
    build_bridge_shot_messages,
    build_chunk_extraction_messages,
    build_scene_prompt_messages,
    parse_chunk_extraction,
    parse_family_prompt_output,
    parse_single_scene_output,
)
from ..core.profiles import ModelProfileRegistry
from ..core.prompt_guidance import model_prompt_guidance
from ..core.requirements import ArtistPresetSnapshot, PromptEdit, Requirements, dump
from ..core.runtime_profiles import V3RuntimeProfiles
from ..storage.novel_store import NovelNotFoundError, NovelStore


def _safe_llm_error(exc: Exception) -> str:
    status = getattr(exc, "upstream_status", None)
    reason = getattr(exc, "reason", None)
    if isinstance(exc, TimeoutError):
        return "LLM 请求超时，请稍后重试该分块。"
    if reason == "content_filtered":
        return "上游文字模型触发内容安全审核（content_filter）并拒绝输出，请更换文字模型后重试该分块。"
    if reason == "thinking_disable_unsupported":
        return "当前模型不支持关闭深度思考，请开启思考或更换模型。"
    if status == 401:
        return "LLM 鉴权失败（HTTP 401），请检查模型设置中的 API Key。"
    if status == 403:
        return "LLM 访问被拒绝（HTTP 403），请检查套餐权限或更换模型。"
    if status == 404:
        return "LLM 模型或接口不存在（HTTP 404），请检查模型 ID。"
    if status == 429:
        return "LLM 触发限流（HTTP 429），请稍后重试该分块。"
    if isinstance(status, int) and status >= 500:
        return f"上游模型服务暂时异常（HTTP {status}），请重试。"
    if reason == "incomplete_response":
        return "LLM 输出达到最大长度被截断，可在 LLM 设置调大 max_tokens 或减少单场格数后重试。"
    if reason == "empty_response":
        return "LLM 返回了空内容，请检查当前文字模型状态或切换模型后重试。"
    if reason == "transport_error":
        return "LLM 网络连接失败，请检查网络或代理。"
    return "LLM 返回解析失败或请求异常，可点击单块重试。"


def _escape_danbooru_parens(tag: str) -> str:
    return re.sub(r"(?<!\\)([()])", r"\\\1", tag)


def _model_family(model_id: str) -> str:
    registry = ModelProfileRegistry.built_in()
    try:
        profile = registry.get(model_id)
        if profile and profile.family:
            return str(profile.family).lower()
    except KeyError:
        pass
    low = (model_id or "").lower()
    if "krea" in low:
        return "krea"
    if "moss" in low:
        return "moss"
    return "anima"


def _apply_fixed_anchors_to_positive(
    positive: str,
    *,
    character_tags: list[str],
    artist_preset: dict[str, Any] | None,
    lora_triggers: list[str],
    model_family: str = "anima",
) -> str:
    """Deterministically ensure fixed character tags, artist preset, and LoRA triggers are present for ANIMA."""
    text = positive.strip()
    if model_family != "anima":
        # Krea 2 / MOSS use natural language; only append LoRA triggers if user configured them.
        lower = text.lower()
        extra = [tw.strip() for tw in lora_triggers if tw.strip() and tw.strip().lower() not in lower]
        return f"{text}, {', '.join(extra)}" if extra and text else (text or ", ".join(extra))

    lower = text.lower()
    prepend: list[str] = []

    if isinstance(artist_preset, dict):
        preset_pos = str(artist_preset.get("positive") or "").strip()
        if preset_pos and preset_pos.lower() not in lower:
            prepend.append(preset_pos)
            lower = f"{preset_pos.lower()}, {lower}"

    for tag in character_tags:
        clean = _escape_danbooru_parens(tag.strip())
        unescaped = clean.replace(r"\(", "(").replace(r"\)", ")").lower()
        if clean and clean.lower() not in lower and unescaped not in lower:
            prepend.append(clean)
            lower = f"{clean.lower()}, {lower}"

    for trigger in lora_triggers:
        clean = trigger.strip()
        if clean and clean.lower() not in lower:
            prepend.append(clean)
            lower = f"{clean.lower()}, {lower}"

    if not prepend:
        return text
    return f"{', '.join(prepend)}, {text}" if text else ", ".join(prepend)


class NovelService:
    def __init__(self, store: NovelStore) -> None:
        self.store = store
        self._lock = Lock()
        self._cancel_events: dict[str, Event] = {}
        self._threads: dict[str, Thread] = {}

    def close(self) -> None:
        with self._lock:
            for ev in self._cancel_events.values():
                ev.set()
            threads = list(self._threads.values())
        for thread in threads:
            if thread.is_alive():
                thread.join(timeout=2.0)

    def create_project(
        self,
        *,
        title: str,
        source_text: str,
        settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        cleaned = normalize_novel_text(source_text)
        if not cleaned:
            raise ValueError("小说正文不能为空。")
        if len(cleaned) > 300_000:
            raise ValueError("单次导入正文超过 30 万字上限，请分卷导入。")
        incoming = settings or {}
        chunk_mode = str(incoming.get("chunk_mode") or "beat")
        if chunk_mode == "chapter":
            chunks = chunk_novel_text(cleaned, target_chars=3800, max_chars=4600, overlap_chars=220)
        else:
            # Beat-level chunking (~1600 chars) keeps short scenes intact and splits long chapters into focused dramatic beats.
            chunks = chunk_novel_text(cleaned, target_chars=1600, max_chars=2100, overlap_chars=160)
        if not chunks:
            raise ValueError("未能从正文中识别出有效段落。")
        default_settings = {
            "density": "storyboard",
            "chunk_mode": chunk_mode,
            "shot_count": 8,
            "aspect_mode": "auto",
            "focus_hint": "",
            "style_note": "",
            "prompt_mode": "creative",
            "model_profile": "anima_turbo_v1_2",
            "batch_size": 1,
            "artist_preset": None,
            "loras": [],
        }
        merged_settings = {**default_settings, **incoming}
        return self.store.create_project(
            title=title.strip() or chunks[0].chapter_title[:40] or "未命名小说",
            source_text=cleaned,
            chunks=chunks,
            settings=merged_settings,
        )

    def append_text(self, project_id: str, *, source_text: str) -> dict[str, Any]:
        detail = self.store.get_project_detail(project_id)
        cleaned = normalize_novel_text(source_text)
        if not cleaned:
            raise ValueError("追加的小说正文不能为空。")
        if int(detail.get("char_count") or 0) + len(cleaned) > 500_000:
            raise ValueError("项目总字数超过 50 万字上限，建议新建分卷项目。")
        chunk_mode = str((detail.get("settings") or {}).get("chunk_mode") or "beat")
        if chunk_mode == "chapter":
            chunks = chunk_novel_text(cleaned, target_chars=3800, max_chars=4600, overlap_chars=220)
        else:
            chunks = chunk_novel_text(cleaned, target_chars=1600, max_chars=2100, overlap_chars=160)
        if not chunks:
            raise ValueError("未能从追加正文中识别出有效段落。")
        return self.store.append_chunks(project_id, appended_text=cleaned, chunks=chunks)

    def is_running(self, project_id: str) -> bool:
        with self._lock:
            thread = self._threads.get(project_id)
            return bool(thread and thread.is_alive())

    def start_extraction(
        self,
        project_id: str,
        *,
        density: ExtractionDensity | None = None,
        focus_hint: str | None = None,
        chunk_ids: list[str] | None = None,
        rerun_done: bool = False,
        shot_count: int | None = None,
        aspect_mode: str | None = None,
    ) -> dict[str, Any]:
        detail = self.store.get_project_detail(project_id)
        with self._lock:
            existing = self._threads.get(project_id)
            if existing and existing.is_alive():
                return detail

            settings_patch: dict[str, Any] = {}
            if density is not None:
                settings_patch["density"] = density
            if focus_hint is not None:
                settings_patch["focus_hint"] = focus_hint.strip()
            if shot_count is not None:
                settings_patch["shot_count"] = max(2, min(16, int(shot_count)))
            if aspect_mode is not None:
                settings_patch["aspect_mode"] = aspect_mode
            if settings_patch:
                detail = self.store.update_project(project_id, settings=settings_patch)

            eff_density: ExtractionDensity = detail["settings"].get("density", "storyboard")
            eff_focus: str = str(detail["settings"].get("focus_hint") or "")
            eff_shots: int | None = (
                int(detail["settings"].get("shot_count") or 8) if eff_density == "storyboard" else None
            )
            eff_aspect: str = str(detail["settings"].get("aspect_mode") or "auto")

            all_chunks = self.store.list_chunks_with_text(project_id, chunk_ids=chunk_ids)
            if chunk_ids:
                targets = all_chunks
            else:
                targets = [
                    c for c in all_chunks
                    if c["selected"] and (rerun_done or c["status"] != "done")
                ]

            if not targets:
                return self.store.update_project(
                    project_id,
                    status="completed",
                    progress_message="所选章节均已完成提取，无待处理分块。",
                )

            cancel_event = Event()
            self._cancel_events[project_id] = cancel_event
            self.store.update_project(
                project_id,
                status="running",
                progress_message=f"准备提取 {len(targets)} 个分块…",
            )

            thread = Thread(
                target=self._run_extraction_worker,
                args=(project_id, targets, eff_density, eff_focus, eff_shots, eff_aspect, cancel_event),
                daemon=True,
                name=f"novel-extract-{project_id[:10]}",
            )
            self._threads[project_id] = thread
            thread.start()
        return self.store.get_project_detail(project_id)

    def cancel_extraction(self, project_id: str) -> dict[str, Any]:
        self.store.get_project_detail(project_id)
        with self._lock:
            ev = self._cancel_events.get(project_id)
            if ev:
                ev.set()
        return self.store.update_project(
            project_id,
            status="idle",
            progress_message="已请求停止提取，已完成的分块与场景均已保留。",
        )

    def _run_extraction_worker(
        self,
        project_id: str,
        targets: list[dict[str, Any]],
        density: ExtractionDensity,
        focus_hint: str,
        target_shot_count: int | None,
        aspect_mode: str,
        cancel_event: Event,
    ) -> None:
        try:
            asyncio.run(
                self._extract_chunks_async(
                    project_id, targets, density, focus_hint, target_shot_count, aspect_mode, cancel_event
                )
            )
        except Exception as exc:
            try:
                self.store.update_project(
                    project_id,
                    status="failed",
                    progress_message=f"提取异常中断：{_safe_llm_error(exc)}",
                )
            except NovelNotFoundError:
                pass
        finally:
            with self._lock:
                self._cancel_events.pop(project_id, None)
                self._threads.pop(project_id, None)

    async def _extract_one_chunk(
        self,
        project_id: str,
        chunk: dict[str, Any],
        *,
        density: ExtractionDensity,
        focus_hint: str,
        target_shot_count: int | None,
        aspect_mode: str,
        cancel_event: Event | None = None,
    ) -> tuple[bool, int, str]:
        from ..prompt_assistant.services.llm import LLMService

        chunk_id = chunk["id"]
        chapter_title = chunk["chapter_title"]
        known_chars = self.store.list_characters(project_id)
        messages = build_chunk_extraction_messages(
            chapter_title=chapter_title,
            chunk_text=chunk["text"],
            overlap_prefix=chunk.get("overlap_prefix", ""),
            known_characters=known_chars,
            density=density,
            focus_hint=focus_hint,
            target_shot_count=target_shot_count,
            preferred_aspect=aspect_mode,
            existing_bible=chunk.get("scene_bible") or None,
        )

        parsed = None
        last_error = ""
        for attempt in range(2):
            if cancel_event and cancel_event.is_set():
                return False, 0, "canceled"
            try:
                result = await LLMService.complete(
                    messages=messages,
                    images=None,
                    disable_thinking=True,
                    timeout_s=110.0,
                    task="rewrite",
                    min_max_tokens=4096,
                    allow_length_truncation=True,
                )
                raw_text = result.get("text") if isinstance(result, dict) else ""
                parsed = parse_chunk_extraction(str(raw_text or ""))
                break
            except Exception as exc:
                last_error = _safe_llm_error(exc)
                if getattr(exc, "upstream_status", None) in {400, 401, 403, 404} or attempt == 1:
                    break

        if cancel_event and cancel_event.is_set():
            return False, 0, "canceled"

        if parsed is None:
            self.store.update_chunk_status(chunk_id, "failed", last_error or "提取失败")
            return False, 0, last_error or "提取失败"

        if parsed.scene_bible is not None:
            self.store.update_chunk_bible(project_id, chunk_id, parsed.scene_bible.model_dump())

        for ch in parsed.characters_update:
            try:
                self.store.upsert_character(
                    project_id,
                    name=ch.name,
                    aliases=ch.aliases,
                    appearance=ch.appearance,
                    danbooru_tag=ch.danbooru_tag,
                )
            except ValueError:
                continue

        scene_payloads = [item.model_dump() for item in parsed.scenes]
        self.store.replace_chunk_scenes(
            project_id,
            chunk_id,
            chapter_title,
            chunk["chunk_index"],
            scene_payloads,
        )
        self.store.update_chunk_status(chunk_id, "done", "")
        return True, len(scene_payloads), ""

    async def extract_chunk_storyboard(
        self,
        project_id: str,
        chunk_id: str,
        *,
        shot_count: int = 8,
        aspect_mode: str = "auto",
        focus_hint: str = "",
    ) -> dict[str, Any]:
        """Synchronously expand a single beat/chapter into a cohesive continuous shot sequence."""
        chunks = self.store.list_chunks_with_text(project_id, chunk_ids=[chunk_id])
        if not chunks:
            raise NovelNotFoundError("找不到该小说分块。")
        chunk = chunks[0]
        self.store.update_chunk_status(chunk_id, "running", "")
        ok, count, err = await self._extract_one_chunk(
            project_id,
            chunk,
            density="storyboard",
            focus_hint=focus_hint,
            target_shot_count=max(2, min(16, int(shot_count))),
            aspect_mode=aspect_mode,
        )
        if not ok:
            raise RuntimeError(err or "连续分镜展开失败。")
        self.store.update_project(
            project_id,
            status="completed",
            progress_message=f"已为「{chunk['chapter_title']}」展开 {count} 格连续动作分镜。",
        )
        return self.store.get_project_detail(project_id)

    async def _extract_chunks_async(
        self,
        project_id: str,
        targets: list[dict[str, Any]],
        density: ExtractionDensity,
        focus_hint: str,
        target_shot_count: int | None,
        aspect_mode: str,
        cancel_event: Event,
    ) -> None:
        total = len(targets)
        done_count = 0
        fail_count = 0
        extracted_total = 0

        for idx, chunk in enumerate(targets, 1):
            if cancel_event.is_set():
                self.store.update_project(
                    project_id,
                    status="idle",
                    progress_message=f"已停止提取（已完成 {done_count}/{total} 块，共新增 {extracted_total} 个场景）。",
                )
                return

            chunk_id = chunk["id"]
            chapter_title = chunk["chapter_title"]
            self.store.update_chunk_status(chunk_id, "running", "")
            self.store.update_project(
                project_id,
                status="running",
                progress_message=f"正在提取第 {idx}/{total} 块：{chapter_title}…",
            )

            ok, count, err = await self._extract_one_chunk(
                project_id,
                chunk,
                density=density,
                focus_hint=focus_hint,
                target_shot_count=target_shot_count,
                aspect_mode=aspect_mode,
                cancel_event=cancel_event,
            )

            if err == "canceled" or cancel_event.is_set():
                self.store.update_chunk_status(chunk_id, "pending", "")
                self.store.update_project(
                    project_id,
                    status="idle",
                    progress_message=f"已停止提取（已完成 {done_count}/{total} 块，共新增 {extracted_total} 个场景）。",
                )
                return

            if not ok:
                fail_count += 1
                continue

            extracted_total += count
            done_count += 1

        final_status = "completed" if fail_count == 0 else "partial"
        final_msg = (
            f"提取完成：处理 {done_count}/{total} 块，共生成 {extracted_total} 格分镜。"
            if fail_count == 0
            else f"提取结束：成功 {done_count} 块，失败 {fail_count} 块（可点击单块重试），共生成 {extracted_total} 格分镜。"
        )
        self.store.update_project(project_id, status=final_status, progress_message=final_msg)

    async def insert_bridge_shot(
        self,
        project_id: str,
        after_scene_id: str,
        *,
        user_hint: str = "",
        use_ai: bool = True,
    ) -> dict[str, Any]:
        """Insert a cohesive intermediate transition shot right after `after_scene_id`."""
        detail = self.store.get_project_detail(project_id)
        scenes = detail.get("scenes") or []
        idx = next((i for i, s in enumerate(scenes) if s["id"] == after_scene_id), -1)
        if idx == -1:
            raise NovelNotFoundError("找不到参考分镜卡。")
        prev_scene = scenes[idx]
        next_scene = scenes[idx + 1] if idx + 1 < len(scenes) and scenes[idx + 1].get("chunk_id") == prev_scene.get("chunk_id") else None

        chunk_bible = self._chunk_bible_for_scene(detail, prev_scene)
        if not use_ai:
            return self.store.insert_scene_after(
                project_id,
                after_scene_id,
                {
                    "title": f"{prev_scene['title'][:12]} · 过渡帧",
                    "shot_type": "过渡镜头",
                    "score": 4,
                    "caption_zh": user_hint.strip()[:60],
                    "continuity_note": f"承接上一镜「{prev_scene['title']}」",
                    "characters": prev_scene.get("characters") or [],
                    "visual_description_zh": user_hint.strip() or f"承接上一镜头的动作过渡：{prev_scene['visual_description_zh'][:100]}",
                    "aspect": prev_scene.get("aspect", "portrait"),
                },
            )

        from ..prompt_assistant.services.llm import LLMService

        messages = build_bridge_shot_messages(
            prev_scene=prev_scene,
            next_scene=next_scene,
            scene_bible=chunk_bible,
            user_hint=user_hint,
        )
        result = await LLMService.complete(
            messages=messages,
            images=None,
            disable_thinking=True,
            timeout_s=90.0,
            task="rewrite",
        )
        raw_text = result.get("text") if isinstance(result, dict) else ""
        item = parse_single_scene_output(str(raw_text or ""), fallback_aspect=prev_scene.get("aspect", "portrait"))
        return self.store.insert_scene_after(project_id, after_scene_id, item.model_dump())

    @staticmethod
    def _chunk_bible_for_scene(detail: dict[str, Any], scene: dict[str, Any]) -> dict[str, Any]:
        cid = scene.get("chunk_id")
        if not cid:
            return {}
        for ch in detail.get("chunks") or []:
            if ch["id"] == cid:
                return ch.get("scene_bible") or {}
        return {}

    def _resolve_scene_anchors(
        self,
        detail: dict[str, Any],
        scene: dict[str, Any],
    ) -> tuple[list[str], dict[str, Any] | None, list[str]]:
        settings = detail.get("settings") or {}
        char_map: dict[str, dict[str, Any]] = {}
        for char in detail.get("characters") or []:
            char_map[char["name"].lower()] = char
            for alias in char.get("aliases") or []:
                char_map[alias.lower()] = char

        character_tags: list[str] = []
        for cname in scene.get("characters") or []:
            matched = char_map.get(str(cname).strip().lower())
            if matched and matched.get("danbooru_tag"):
                character_tags.append(str(matched["danbooru_tag"]).strip())

        artist_preset = settings.get("artist_preset") if isinstance(settings.get("artist_preset"), dict) else None
        lora_triggers: list[str] = []
        for lora in settings.get("loras") or []:
            if isinstance(lora, dict) and lora.get("enabled", True):
                for tw in lora.get("trigger_words") or []:
                    if str(tw).strip():
                        lora_triggers.append(str(tw).strip())

        return list(dict.fromkeys(character_tags)), artist_preset, list(dict.fromkeys(lora_triggers))

    async def convert_scene_to_prompt(
        self,
        project_id: str,
        scene_id: str,
        *,
        mode: str | None = None,
    ) -> dict[str, Any]:
        from ..prompt_assistant.services.llm import LLMService

        detail = self.store.get_project_detail(project_id)
        scene = self.store.get_scene(project_id, scene_id)
        settings = detail.get("settings") or {}
        eff_mode = mode or str(settings.get("prompt_mode") or "creative")
        model_id = str(settings.get("model_profile") or "anima_turbo_v1_2")
        family = _model_family(model_id)
        style_note = str(settings.get("style_note") or "")
        character_tags, artist_preset, lora_triggers = self._resolve_scene_anchors(detail, scene)
        scene_bible = self._chunk_bible_for_scene(detail, scene)

        registry = ModelProfileRegistry.built_in()
        try:
            guidance = model_prompt_guidance(model_id, registry)
        except KeyError:
            guidance = model_prompt_guidance("anima_aesthetic_v1_1", registry)

        messages = build_scene_prompt_messages(
            visual_description_zh=scene["visual_description_zh"],
            mode=eff_mode,
            style_note=style_note,
            character_tags=character_tags,
            artist_preset=artist_preset,
            lora_triggers=lora_triggers,
            model_guidance=guidance,
            model_family=family,
            scene_bible=scene_bible,
            scene_characters=scene.get("characters") or [],
            shot_type=scene.get("shot_type") or "",
        )
        result = await LLMService.complete(
            messages=messages,
            images=None,
            disable_thinking=True,
            timeout_s=90.0,
            task="rewrite",
        )
        raw_text = result.get("text") if isinstance(result, dict) else ""
        raw_positive, raw_negative, summary = parse_family_prompt_output(str(raw_text or ""), family)
        positive = _apply_fixed_anchors_to_positive(
            raw_positive,
            character_tags=character_tags,
            artist_preset=artist_preset,
            lora_triggers=lora_triggers,
            model_family=family,
        )
        negative = raw_negative.strip()
        if family == "anima" and isinstance(artist_preset, dict) and str(artist_preset.get("negative") or "").strip():
            preset_neg = str(artist_preset["negative"]).strip()
            if preset_neg.lower() not in negative.lower():
                negative = f"{preset_neg}, {negative}" if negative else preset_neg

        return self.store.update_scene(
            project_id,
            scene_id,
            {
                "positive_prompt": positive,
                "negative_prompt": negative,
                "prompt_summary": summary,
            },
        )

    async def send_scene_to_workbench(
        self,
        project_id: str,
        scene_id: str,
        *,
        workspace_store: Any,
        auto_convert: bool = True,
        force_new: bool = False,
    ) -> dict[str, Any]:
        detail = self.store.get_project_detail(project_id)
        scene = self.store.get_scene(project_id, scene_id)

        if not force_new and scene.get("workspace_id"):
            try:
                existing = workspace_store.get(scene["workspace_id"])
                return {"workspace": existing, "scene": scene}
            except Exception:
                pass

        if auto_convert and not scene.get("positive_prompt", "").strip():
            scene = await self.convert_scene_to_prompt(project_id, scene_id)

        settings = detail.get("settings") or {}
        model_id = str(settings.get("model_profile") or "anima_turbo_v1_2")
        try:
            runtime_default = V3RuntimeProfiles().get_model(model_id)
        except ValueError:
            model_id = "anima_turbo_v1_1"
            runtime_default = V3RuntimeProfiles().get_model(model_id)

        family = _model_family(model_id)
        width, height = aspect_to_dimensions(scene.get("aspect", "portrait"))
        character_tags, artist_preset, _ = self._resolve_scene_anchors(detail, scene)
        req = dump(Requirements.empty())
        req["layers"]["subject"]["text"] = scene["visual_description_zh"]
        if family == "anima" and character_tags:
            sanitized_tags: list[str] = []
            for raw_tag in character_tags:
                for piece in str(raw_tag).replace("\n", ",").split(","):
                    cleaned = piece.strip().lstrip("@").replace("<", "").replace(">", "").strip()
                    if cleaned and cleaned not in sanitized_tags:
                        sanitized_tags.append(cleaned)
            if sanitized_tags:
                req["layers"]["subject"]["character_tags"] = sanitized_tags[:32]
        if family == "anima" and isinstance(artist_preset, dict):
            pos = str(artist_preset.get("positive") or "")
            neg = str(artist_preset.get("negative") or "")
            if pos.strip() or neg.strip():
                afamily = str(artist_preset.get("model_family") or "unknown")
                if afamily not in {"anima", "sdxl", "novelai", "other", "unknown"}:
                    afamily = "unknown"
                syntax = str(artist_preset.get("syntax") or "unknown")
                if syntax not in {"comfy", "novelai", "plain", "unknown"}:
                    syntax = "unknown"
                content_hash = str(artist_preset.get("content_hash") or "").strip()
                if len(content_hash) != 64 or any(c not in "0123456789abcdef" for c in content_hash):
                    content_hash = hashlib.sha256(
                        json.dumps({"positive": pos, "negative": neg}, sort_keys=True, ensure_ascii=False).encode("utf-8")
                    ).hexdigest()
                snapshot = ArtistPresetSnapshot(
                    id=str(artist_preset.get("id") or "novel_preset"),
                    revision=max(1, int(artist_preset.get("revision") or 1)),
                    name=str(artist_preset.get("name") or "小说预设"),
                    positive=pos,
                    negative=neg,
                    model_family=afamily,  # type: ignore[arg-type]
                    model_label=str(artist_preset.get("model_label") or ""),
                    syntax=syntax,  # type: ignore[arg-type]
                    source_url=str(artist_preset.get("source_url") or ""),
                    content_hash=content_hash,
                )
                req["layers"]["style"]["artist_preset"] = snapshot.model_dump()
        if isinstance(settings.get("loras"), list) and settings["loras"]:
            req["loras"] = settings["loras"]

        draft_payload: dict[str, Any] = {
            "mode": str(settings.get("prompt_mode") or "creative"),
            "model_profile": model_id,
            "natural_text": scene["visual_description_zh"],
            "requirements_edit": {
                "layers": req["layers"],
                "loras": req["loras"],
            },
            "generation_settings": {
                "preset_id": "custom",
                "aspect": "custom",
                "width": width,
                "height": height,
                "steps": runtime_default.steps,
                "cfg": runtime_default.cfg,
                "sampler": runtime_default.sampler,
                "scheduler": runtime_default.scheduler,
                "seed": -1,
                "batch_size": max(1, min(16, int(settings.get("batch_size") or 1))),
                "remote_profile_id": settings.get("remote_profile_id") or None,
                "workflow_profile_id": settings.get("workflow_profile_id") or None,
            },
        }
        if scene.get("positive_prompt", "").strip():
            draft_payload["prompt_edit"] = PromptEdit(
                positive=scene["positive_prompt"],
                negative=scene.get("negative_prompt") or "",
            ).model_dump()

        ws_title = f"{detail['title'][:20]} · {scene['title'][:30]}"
        workspace = workspace_store.create(title=ws_title, draft=draft_payload)
        updated_scene = self.store.update_scene(project_id, scene_id, {"workspace_id": workspace["id"]})
        return {"workspace": workspace, "scene": updated_scene}

    async def generate_single_scene(
        self,
        project_id: str,
        scene_id: str,
        *,
        submission_service: Any,
        generation_bridge: Any,
        generation_settings_cls: Any,
        direct_submit_request_cls: Any,
        remote_profile_id: str,
        workflow_profile_id: str,
        batch_size: int | None = None,
        model_profile_override: str | None = None,
        width_override: int | None = None,
        height_override: int | None = None,
    ) -> dict[str, Any]:
        detail = self.store.get_project_detail(project_id)
        settings = detail.get("settings") or {}
        base_model_id = str(settings.get("model_profile") or "anima_turbo_v1_2")
        model_id = str(model_profile_override or base_model_id)
        try:
            runtime_default = V3RuntimeProfiles().get_model(model_id)
        except ValueError:
            model_id = "anima_turbo_v1_1"
            runtime_default = V3RuntimeProfiles().get_model(model_id)

        eff_batch_size = max(1, min(12, int(batch_size or settings.get("batch_size") or 1)))
        scene = self.store.get_scene(project_id, scene_id)
        if not scene.get("positive_prompt", "").strip():
            scene = await self.convert_scene_to_prompt(project_id, scene_id)

        width, height = aspect_to_dimensions(scene.get("aspect", "portrait"))
        if width_override and width_override >= 256:
            width = max(512, round(width_override / 16) * 16)
        if height_override and height_override >= 256:
            height = max(512, round(height_override / 16) * 16)

        req_settings = {
            "preset_id": "custom",
            "width": width,
            "height": height,
            "steps": runtime_default.steps,
            "cfg": runtime_default.cfg,
            "sampler": runtime_default.sampler,
            "scheduler": runtime_default.scheduler,
            "seed": -1,
            "batch_size": eff_batch_size,
        }
        lora_selection = []
        # Only attach configured LoRAs when using the project's primary model (avoid workflow mismatch on Turbo override).
        if model_id == base_model_id:
            for lora in settings.get("loras") or []:
                if isinstance(lora, dict) and lora.get("enabled", True) and lora.get("file_name"):
                    lora_selection.append(
                        {
                            "logical_id": str(lora.get("logical_id") or lora["file_name"]),
                            "file_name": str(lora["file_name"]),
                            "weight": float(lora.get("weight", 1.0)),
                            **({"clip_weight": float(lora["clip_weight"])} if lora.get("clip_weight") is not None else {}),
                            **({"sha256": str(lora["sha256"])} if lora.get("sha256") else {}),
                            "trigger_words": [str(w) for w in (lora.get("trigger_words") or [])],
                            "required": bool(lora.get("required", False)),
                            "enabled": True,
                        }
                    )

        payload = direct_submit_request_cls.model_validate(
            {
                "project_name": f"{detail['title'][:24]}_{scene['title'][:24]}",
                "positive_prompt": scene["positive_prompt"],
                "negative_prompt": scene.get("negative_prompt") or "",
                "model_profile": model_id,
                "remote_profile_id": remote_profile_id,
                "workflow_profile_id": workflow_profile_id,
                "settings": req_settings,
                **({"lora_selection": lora_selection} if lora_selection else {}),
            }
        )
        idem_key = f"novel-{scene_id}-{uuid4().hex[:12]}"
        prepare = lambda p=payload: generation_bridge.prepare_direct(
            positive_prompt=p.positive_prompt,
            negative_prompt=p.negative_prompt,
            model_profile_id=p.model_profile,
            project_name=p.project_name,
            settings=generation_settings_cls(**p.settings.model_dump()),
        )
        run = submission_service.submit(payload, idem_key, "direct", prepare)
        run_id = str(run["id"])
        next_run_ids = [run_id, *[r for r in (scene.get("run_ids") or []) if r != run_id]][:12]
        updated_scene = self.store.update_scene(project_id, scene_id, {"run_ids": next_run_ids})
        return {"scene_id": scene_id, "run_id": run_id, "scene": updated_scene}

    async def batch_generate_scenes(
        self,
        project_id: str,
        scene_ids: list[str],
        *,
        submission_service: Any,
        generation_bridge: Any,
        generation_settings_cls: Any,
        direct_submit_request_cls: Any,
        remote_profile_id: str,
        workflow_profile_id: str,
        batch_size: int | None = None,
        model_profile_override: str | None = None,
        width_override: int | None = None,
        height_override: int | None = None,
    ) -> dict[str, Any]:
        submitted: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []

        for sid in scene_ids:
            try:
                res = await self.generate_single_scene(
                    project_id,
                    sid,
                    submission_service=submission_service,
                    generation_bridge=generation_bridge,
                    generation_settings_cls=generation_settings_cls,
                    direct_submit_request_cls=direct_submit_request_cls,
                    remote_profile_id=remote_profile_id,
                    workflow_profile_id=workflow_profile_id,
                    batch_size=batch_size,
                    model_profile_override=model_profile_override,
                    width_override=width_override,
                    height_override=height_override,
                )
                submitted.append(res)
            except Exception as exc:
                failed.append({"scene_id": sid, "error": str(exc) or _safe_llm_error(exc)})

        return {"submitted": submitted, "failed": failed}
