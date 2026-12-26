from __future__ import annotations

from dataclasses import dataclass

from pydantic import BaseModel, ConfigDict, Field

from anima_prompt_studio.domain.models import (
    GenerationParams,
    ItemState,
    MatchedTag,
    PromptJob,
)
from ..core.runtime_profiles import V3RuntimeProfiles

from ..domain import CandidateTagState, IntentDocument, IntentState, PromptCandidate, TagSource


BRIDGE_SCHEMA = "v3-v2-generation-bridge/1"


class GenerationSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    workflow_parameter_overrides: dict[str, int | float | str] = Field(default_factory=dict)
    parameter_schema: dict | None = None

    preset_id: str = "stable_baseline"
    width: int | None = Field(default=None, ge=64, le=8192)
    height: int | None = Field(default=None, ge=64, le=8192)
    steps: int | None = Field(default=None, ge=1, le=200)
    cfg: float | None = Field(default=None, ge=0, le=30)
    sampler: str | None = Field(default=None, min_length=1, max_length=100)
    scheduler: str | None = Field(default=None, min_length=1, max_length=100)
    seed: int = Field(default=-1, ge=-1)
    batch_size: int = Field(default=1, ge=1, le=100)
    auto_inject_lora_triggers: bool = True


@dataclass(frozen=True)
class PreparedGeneration:
    job: PromptJob
    checkpoint_logical_name: str


class CandidateToPromptJobAdapter:
    """Convert a validated V3 candidate into the stable V2 execution DTO."""

    def __init__(self, config: V3RuntimeProfiles | None = None) -> None:
        self.config = config or V3RuntimeProfiles()

    def _fallback_preset(self, model_id: str, preset_id: str):
        """Only omitted fields use V3 defaults; historical labels never reset edits."""
        return self.config.get_generation_preset(model_id, preset_id)

    def prepare(
        self,
        candidate: PromptCandidate,
        intent: IntentDocument,
        *,
        project_name: str = "V3 工作台",
        settings: GenerationSettings | None = None,
        workspace_id: str | None = None,
        workspace_revision: int | None = None,
    ) -> PreparedGeneration:
        settings = settings or GenerationSettings()
        model = self.config.get_model(candidate.versions.model_profile)
        if model.id == "moss_image_sft_int8":
            raise ValueError("MOSS 不支持 ANIMA 标签候选，请使用 MOSS 原文出图。")
        preset = self._fallback_preset(model.id, settings.preset_id)
        if not candidate.positive_prompt.strip():
            raise ValueError("V3 候选缺少正向提示词。")

        generation_params = GenerationParams(
            width=settings.width or model.default_width,
            height=settings.height or model.default_height,
            steps=settings.steps if settings.steps is not None else preset.steps,
            cfg=settings.cfg if settings.cfg is not None else preset.cfg,
            sampler=settings.sampler or preset.sampler,
            scheduler=settings.scheduler or preset.scheduler,
            seed=settings.seed,
            batch_size=settings.batch_size,
        )
        excluded = [
            element.canonical_tag
            for element in intent.graph.elements
            if element.state == IntentState.EXCLUDED and element.canonical_tag
        ]
        matched = [
            MatchedTag(
                tag=tag.name,
                source_type="derived" if tag.source == TagSource.COOCCURRENCE else "direct",
                source_text=tag.reason,
                confidence=tag.display_score if tag.display_score is not None else 1.0,
                state=ItemState.LOCKED if tag.state == CandidateTagState.LOCKED else ItemState.AUTO,
            )
            for tag in candidate.tags
        ]
        bridge = {
            "workflow_parameter_overrides": settings.workflow_parameter_overrides,
            "parameter_schema": settings.parameter_schema,
            "auto_inject_lora_triggers": settings.auto_inject_lora_triggers,
            "schema": BRIDGE_SCHEMA,
            "candidate": candidate.model_dump(mode="json"),
            "intent": intent.model_dump(mode="json"),
            "workspace": {"id": workspace_id, "revision": workspace_revision},
            "generation_recipe": {"schema": "v3-workflow-recipe/1", "id": settings.preset_id},
        }
        job = PromptJob(
            project_name=project_name,
            original_zh=intent.source_text,
            normalized_zh=intent.source_text,
            translated_en=intent.translated_text or "",
            matched_tags=matched,
            excluded_tags=list(dict.fromkeys(item for item in excluded if item)),
            locked_tags=[tag.name for tag in candidate.tags if tag.state == CandidateTagState.LOCKED],
            artist_selection=[artist.name for artist in candidate.artists],
            artist_selection_sources={artist.name: "manual" for artist in candidate.artists},
            model_profile_id=model.id,
            generation_preset_id=settings.preset_id,
            positive_prompt=candidate.positive_prompt,
            negative_prompt=candidate.negative_prompt,
            compiled_prompt_state=ItemState.LOCKED,
            prompt_origin="deterministic",
            generation_params=generation_params,
            workflow_template_id=model.workflow_template_id,
            integration_metadata=bridge,
        )
        return PreparedGeneration(job=job, checkpoint_logical_name=model.checkpoint_logical_name)

    def prepare_direct(
        self,
        *,
        positive_prompt: str,
        negative_prompt: str = "",
        model_profile_id: str = "anima_aesthetic_v1_1",
        project_name: str = "英文提示词直出",
        settings: GenerationSettings | None = None,
    ) -> PreparedGeneration:
        """Use the reviewed text directly, including MOSS Chinese layout and whitespace."""

        settings = settings or GenerationSettings()
        model = self.config.get_model(model_profile_id)
        preset = self._fallback_preset(model.id, settings.preset_id)
        if model.id == "moss_image_sft_int8" and any(value % 16 for value in (settings.width or model.default_width, settings.height or model.default_height)):
            raise ValueError("MOSS 宽高必须为 16 的倍数。")
        if not positive_prompt.strip():
            raise ValueError("直出缺少正向提示词。")

        generation_params = GenerationParams(
            width=settings.width or model.default_width,
            height=settings.height or model.default_height,
            steps=settings.steps if settings.steps is not None else preset.steps,
            cfg=settings.cfg if settings.cfg is not None else preset.cfg,
            sampler=settings.sampler or preset.sampler,
            scheduler=settings.scheduler or preset.scheduler,
            seed=settings.seed,
            batch_size=settings.batch_size,
        )
        job = PromptJob(
            project_name=project_name.strip() or "英文提示词直出",
            original_zh="",
            translated_en=positive_prompt,
            model_profile_id=model.id,
            generation_preset_id=settings.preset_id,
            positive_prompt=positive_prompt,
            negative_prompt=negative_prompt,
            compiled_prompt_state=ItemState.LOCKED,
            prompt_origin="user_edited",
            generation_params=generation_params,
            workflow_template_id=model.workflow_template_id,
            notes="外部正向/反向提示词直出；未经过本地翻译和提示词编译器。",
            integration_metadata={
                "workflow_parameter_overrides": settings.workflow_parameter_overrides,
                "parameter_schema": settings.parameter_schema,
                "auto_inject_lora_triggers": settings.auto_inject_lora_triggers,
                "schema": BRIDGE_SCHEMA,
                "origin": "direct_prompt",
                "model_profile": model.id,
                "generation_recipe": {"schema": "v3-workflow-recipe/1", "id": settings.preset_id},
            },
        )
        return PreparedGeneration(job=job, checkpoint_logical_name=model.checkpoint_logical_name)

# Compatibility names for existing callers; implementation belongs to V3.
CandidateToV2PromptJobAdapter = CandidateToPromptJobAdapter
V2GenerationSettings = GenerationSettings
V2PreparedGeneration = PreparedGeneration
