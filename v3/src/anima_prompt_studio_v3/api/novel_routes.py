"""REST API routes for Novel-to-Scene Studio (/api/v3/novels)."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

from fastapi import Depends
from pydantic import BaseModel, ConfigDict, Field

from ..core.novel_extractor import ExtractionDensity
from ..storage.novel_store import NovelNotFoundError, NovelStore
from .novel_service import NovelService, _safe_llm_error

API_PREFIX = "/api/v3"


class NovelCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="", max_length=120)
    source_text: str = Field(min_length=1, max_length=300_000)
    settings: dict[str, Any] | None = None


class NovelUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str | None = Field(default=None, max_length=120)
    settings: dict[str, Any] | None = None


class NovelChunkSelectionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selected_chunk_ids: list[str] = Field(default_factory=list, max_length=500)


class NovelExtractRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    density: ExtractionDensity | None = None
    focus_hint: str | None = Field(default=None, max_length=500)
    chunk_ids: list[str] | None = Field(default=None, max_length=200)
    rerun_done: bool = False
    shot_count: int | None = Field(default=None, ge=2, le=16)
    aspect_mode: Literal["auto", "portrait", "landscape", "square"] | None = None


class NovelAppendChunksRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    source_text: str = Field(min_length=1, max_length=300_000)


class NovelChunkStoryboardRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    shot_count: int = Field(default=8, ge=2, le=16)
    aspect_mode: Literal["auto", "portrait", "landscape", "square"] = "auto"
    focus_hint: str = Field(default="", max_length=500)


class NovelChunkBibleUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    scene_bible: dict[str, Any] = Field(default_factory=dict)


class NovelInsertBridgeRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    user_hint: str = Field(default="", max_length=1000)
    use_ai: bool = True


class NovelSingleGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    remote_profile_id: str = Field(min_length=1, max_length=120)
    workflow_profile_id: str = Field(min_length=1, max_length=120)
    batch_size: int | None = Field(default=None, ge=1, le=12)
    model_profile_override: str | None = Field(default=None, max_length=120)
    width_override: int | None = Field(default=None, ge=256, le=2048)
    height_override: int | None = Field(default=None, ge=256, le=2048)


class NovelCharacterUpsertRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    aliases: list[str] = Field(default_factory=list, max_length=16)
    appearance: str = Field(default="", max_length=600)
    danbooru_tag: str = Field(default="", max_length=160)
    notes: str = Field(default="", max_length=500)


class NovelSceneUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    title: str | None = Field(default=None, max_length=120)
    shot_type: str | None = Field(default=None, max_length=40)
    score: int | None = Field(default=None, ge=1, le=5)
    reason: str | None = Field(default=None, max_length=300)
    caption_zh: str | None = Field(default=None, max_length=300)
    continuity_note: str | None = Field(default=None, max_length=300)
    selected_image_url: str | None = Field(default=None, max_length=1000)
    characters: list[str] | None = Field(default=None, max_length=20)
    visual_description_zh: str | None = Field(default=None, max_length=4000)
    aspect: Literal["portrait", "landscape", "square"] | None = None
    positive_prompt: str | None = Field(default=None, max_length=20_000)
    negative_prompt: str | None = Field(default=None, max_length=20_000)
    pinned: bool | None = None


class NovelPromptConvertRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["creative", "faithful"] | None = None


class NovelBatchPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scene_ids: list[str] = Field(min_length=1, max_length=40)
    mode: Literal["creative", "faithful"] | None = None
    overwrite: bool = False


class NovelSendWorkbenchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    auto_convert: bool = True
    force_new: bool = False


class NovelBatchGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    scene_ids: list[str] = Field(min_length=1, max_length=30)
    remote_profile_id: str = Field(min_length=1, max_length=120)
    workflow_profile_id: str = Field(min_length=1, max_length=120)
    batch_size: int | None = Field(default=None, ge=1, le=12)
    model_profile_override: str | None = Field(default=None, max_length=120)
    width_override: int | None = Field(default=None, ge=256, le=2048)
    height_override: int | None = Field(default=None, ge=256, le=2048)


def register_novel_routes(app, workspace_db: Path, require_session, *, generation_bridge=None, generation_settings_cls=None, direct_submit_request_cls=None) -> None:
    from .app import ApiError

    store = NovelStore(workspace_db.parent / "novels.db")
    service = NovelService(store)
    app.state.novel_store = store
    app.state.novel_service = service
    app.router.add_event_handler("shutdown", service.close)

    @app.get(f"{API_PREFIX}/novels", dependencies=[Depends(require_session)])
    def list_novels() -> dict[str, Any]:
        return {"items": store.list_projects()}

    @app.post(f"{API_PREFIX}/novels", dependencies=[Depends(require_session)], status_code=201)
    def create_novel(payload: NovelCreateRequest) -> dict[str, Any]:
        try:
            return service.create_project(
                title=payload.title,
                source_text=payload.source_text,
                settings=payload.settings,
            )
        except ValueError as exc:
            raise ApiError(422, "novel_invalid", str(exc)) from exc

    @app.get(f"{API_PREFIX}/novels/{{project_id}}", dependencies=[Depends(require_session)])
    def get_novel(project_id: str) -> dict[str, Any]:
        try:
            detail = store.get_project_detail(project_id)
            detail["is_running"] = service.is_running(project_id)
            return detail
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.put(f"{API_PREFIX}/novels/{{project_id}}", dependencies=[Depends(require_session)])
    def update_novel(project_id: str, payload: NovelUpdateRequest) -> dict[str, Any]:
        try:
            return store.update_project(project_id, title=payload.title, settings=payload.settings)
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.delete(f"{API_PREFIX}/novels/{{project_id}}", dependencies=[Depends(require_session)])
    def delete_novel(project_id: str) -> dict[str, Any]:
        try:
            service.cancel_extraction(project_id)
        except NovelNotFoundError:
            pass
        try:
            store.delete_project(project_id)
            return {"ok": True}
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.put(f"{API_PREFIX}/novels/{{project_id}}/chunks/selection", dependencies=[Depends(require_session)])
    def set_novel_chunk_selection(project_id: str, payload: NovelChunkSelectionRequest) -> dict[str, Any]:
        try:
            return store.set_chunk_selection(project_id, payload.selected_chunk_ids)
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/extract", dependencies=[Depends(require_session)])
    def start_novel_extract(project_id: str, payload: NovelExtractRequest) -> dict[str, Any]:
        try:
            detail = service.start_extraction(
                project_id,
                density=payload.density,
                focus_hint=payload.focus_hint,
                chunk_ids=payload.chunk_ids,
                rerun_done=payload.rerun_done,
                shot_count=payload.shot_count,
                aspect_mode=payload.aspect_mode,
            )
            detail["is_running"] = service.is_running(project_id)
            return detail
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/chunks/append", dependencies=[Depends(require_session)])
    def append_novel_chunks(project_id: str, payload: NovelAppendChunksRequest) -> dict[str, Any]:
        try:
            return service.append_text(project_id, source_text=payload.source_text)
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(422, "novel_invalid", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/chunks/{{chunk_id}}/storyboard", dependencies=[Depends(require_session)])
    async def expand_novel_chunk_storyboard(
        project_id: str,
        chunk_id: str,
        payload: NovelChunkStoryboardRequest,
    ) -> dict[str, Any]:
        try:
            return await service.extract_chunk_storyboard(
                project_id,
                chunk_id,
                shot_count=payload.shot_count,
                aspect_mode=payload.aspect_mode,
                focus_hint=payload.focus_hint,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except RuntimeError as exc:
            raise ApiError(502, "llm_generation_failed", str(exc), retryable=True) from None
        except Exception as exc:
            raise ApiError(502, "llm_generation_failed", _safe_llm_error(exc), retryable=True) from None

    @app.put(f"{API_PREFIX}/novels/{{project_id}}/chunks/{{chunk_id}}/bible", dependencies=[Depends(require_session)])
    def update_novel_chunk_bible(
        project_id: str,
        chunk_id: str,
        payload: NovelChunkBibleUpdateRequest,
    ) -> dict[str, Any]:
        try:
            return store.update_chunk_bible(project_id, chunk_id, payload.scene_bible)
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/cancel", dependencies=[Depends(require_session)])
    def cancel_novel_extract(project_id: str) -> dict[str, Any]:
        try:
            detail = service.cancel_extraction(project_id)
            detail["is_running"] = service.is_running(project_id)
            return detail
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/characters", dependencies=[Depends(require_session)], status_code=201)
    def create_novel_character(project_id: str, payload: NovelCharacterUpsertRequest) -> dict[str, Any]:
        try:
            return store.upsert_character(
                project_id,
                name=payload.name,
                aliases=payload.aliases,
                appearance=payload.appearance,
                danbooru_tag=payload.danbooru_tag,
                notes=payload.notes,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(422, "novel_character_invalid", str(exc)) from exc

    @app.put(f"{API_PREFIX}/novels/{{project_id}}/characters/{{character_id}}", dependencies=[Depends(require_session)])
    def update_novel_character(project_id: str, character_id: str, payload: NovelCharacterUpsertRequest) -> dict[str, Any]:
        try:
            return store.upsert_character(
                project_id,
                character_id=character_id,
                name=payload.name,
                aliases=payload.aliases,
                appearance=payload.appearance,
                danbooru_tag=payload.danbooru_tag,
                notes=payload.notes,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(422, "novel_character_invalid", str(exc)) from exc

    @app.delete(f"{API_PREFIX}/novels/{{project_id}}/characters/{{character_id}}", dependencies=[Depends(require_session)])
    def delete_novel_character(project_id: str, character_id: str) -> dict[str, Any]:
        try:
            store.delete_character(project_id, character_id)
            return {"ok": True}
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.put(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}", dependencies=[Depends(require_session)])
    def update_novel_scene(project_id: str, scene_id: str, payload: NovelSceneUpdateRequest) -> dict[str, Any]:
        try:
            return store.update_scene(project_id, scene_id, payload.model_dump(exclude_unset=True))
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.delete(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}", dependencies=[Depends(require_session)])
    def delete_novel_scene(project_id: str, scene_id: str) -> dict[str, Any]:
        try:
            store.delete_scene(project_id, scene_id)
            return {"ok": True}
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}/prompt", dependencies=[Depends(require_session)])
    async def convert_novel_scene_prompt(project_id: str, scene_id: str, payload: NovelPromptConvertRequest) -> dict[str, Any]:
        try:
            return await service.convert_scene_to_prompt(project_id, scene_id, mode=payload.mode)
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(422, "workspace_create_failed", str(exc)) from exc
        except Exception as exc:
            raise ApiError(502, "llm_generation_failed", _safe_llm_error(exc), retryable=True) from None

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/batch-prompt", dependencies=[Depends(require_session)])
    async def batch_convert_novel_scene_prompts(project_id: str, payload: NovelBatchPromptRequest) -> dict[str, Any]:
        updated: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []
        for sid in payload.scene_ids:
            try:
                scene = store.get_scene(project_id, sid)
                if not payload.overwrite and scene.get("positive_prompt", "").strip():
                    updated.append(scene)
                    continue
                updated.append(await service.convert_scene_to_prompt(project_id, sid, mode=payload.mode))
            except Exception as exc:
                failed.append({"scene_id": sid, "error": _safe_llm_error(exc)})
        return {"updated": updated, "failed": failed}

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}/workspace", dependencies=[Depends(require_session)])
    async def send_novel_scene_to_workbench(project_id: str, scene_id: str, payload: NovelSendWorkbenchRequest) -> dict[str, Any]:
        ws_store = app.state.workspace_store
        if ws_store is None:
            raise ApiError(503, "workspace_unavailable", "工作台存储未就绪。")
        try:
            return await service.send_scene_to_workbench(
                project_id,
                scene_id,
                workspace_store=ws_store,
                auto_convert=payload.auto_convert,
                force_new=payload.force_new,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(422, "workspace_create_failed", str(exc)) from exc
        except Exception as exc:
            raise ApiError(502, "llm_generation_failed", _safe_llm_error(exc), retryable=True) from None

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}/insert-after", dependencies=[Depends(require_session)])
    async def insert_novel_bridge_shot(
        project_id: str,
        scene_id: str,
        payload: NovelInsertBridgeRequest,
    ) -> dict[str, Any]:
        try:
            return await service.insert_bridge_shot(
                project_id,
                scene_id,
                user_hint=payload.user_hint,
                use_ai=payload.use_ai,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except Exception as exc:
            raise ApiError(502, "llm_generation_failed", _safe_llm_error(exc), retryable=True) from None

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/{{scene_id}}/generate", dependencies=[Depends(require_session)])
    async def generate_single_novel_scene(
        project_id: str,
        scene_id: str,
        payload: NovelSingleGenerateRequest,
    ) -> dict[str, Any]:
        if app.state.submission_service is None or generation_bridge is None or generation_settings_cls is None or direct_submit_request_cls is None:
            raise ApiError(503, "remote_not_configured", "远程生图服务尚未就绪，请先在设置页连接生图环境。")
        try:
            return await service.generate_single_scene(
                project_id,
                scene_id,
                submission_service=app.state.submission_service,
                generation_bridge=generation_bridge,
                generation_settings_cls=generation_settings_cls,
                direct_submit_request_cls=direct_submit_request_cls,
                remote_profile_id=payload.remote_profile_id,
                workflow_profile_id=payload.workflow_profile_id,
                batch_size=payload.batch_size,
                model_profile_override=payload.model_profile_override,
                width_override=payload.width_override,
                height_override=payload.height_override,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
        except Exception as exc:
            raise ApiError(422, "generation_failed", str(exc) or _safe_llm_error(exc)) from None

    @app.post(f"{API_PREFIX}/novels/{{project_id}}/scenes/batch-generate", dependencies=[Depends(require_session)])
    async def batch_generate_novel_scenes(project_id: str, payload: NovelBatchGenerateRequest) -> dict[str, Any]:
        if app.state.submission_service is None or generation_bridge is None or generation_settings_cls is None or direct_submit_request_cls is None:
            raise ApiError(503, "remote_not_configured", "远程生图服务尚未就绪，请先在设置页连接生图环境。")
        try:
            return await service.batch_generate_scenes(
                project_id,
                payload.scene_ids,
                submission_service=app.state.submission_service,
                generation_bridge=generation_bridge,
                generation_settings_cls=generation_settings_cls,
                direct_submit_request_cls=direct_submit_request_cls,
                remote_profile_id=payload.remote_profile_id,
                workflow_profile_id=payload.workflow_profile_id,
                batch_size=payload.batch_size,
                model_profile_override=payload.model_profile_override,
                width_override=payload.width_override,
                height_override=payload.height_override,
            )
        except NovelNotFoundError as exc:
            raise ApiError(404, "novel_not_found", str(exc)) from exc
