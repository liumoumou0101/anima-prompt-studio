from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from anima_prompt_studio.domain.execution_models import HIRES_FIX_WORKFLOW_KIND, WorkflowProfile
from anima_prompt_studio.domain.models import PromptJob
from .runtime_profiles import V3RuntimeProfiles
from .model_versions import workflow_models
from .workflow_parameters import build_workflow_parameter_schema


class RecipeParameters(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    steps: int = Field(ge=1, le=200)
    cfg: float = Field(ge=0, le=30)
    sampler: str = Field(min_length=1, max_length=100)
    scheduler: str = Field(min_length=1, max_length=100)


class GenerationRecipe(BaseModel):
    """One outcome-oriented recipe for one concrete workflow."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=r"^[A-Za-z0-9_-]+$")
    display_name: str = Field(min_length=1, max_length=100)
    objective: Literal["baseline", "creative", "detail_study", "speed", "hires"]
    parameters: RecipeParameters
    notes: str = Field(default="", max_length=500)
    evidence: Literal["workflow_template", "model_guidance", "experimental"]


class ParameterCapability(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    mode: Literal["editable", "fixed"]
    value: int | float | str
    reason: str = Field(default="", max_length=300)
    minimum: float | None = None
    maximum: float | None = None
    options: list[str] = Field(default_factory=list)


def _binding_value(workflow: WorkflowProfile, field_name: str, fallback: Any) -> Any:
    binding = workflow.bindings.get(field_name)
    if binding is None:
        return fallback
    return (
        workflow.api_workflow.get(binding.node_id, {})
        .get("inputs", {})
        .get(binding.input_name, fallback)
    )


def _template_parameters(workflow: WorkflowProfile) -> RecipeParameters:
    return RecipeParameters(
        steps=int(_binding_value(workflow, "steps", 30)),
        cfg=float(_binding_value(workflow, "cfg", 4.0)),
        sampler=str(_binding_value(workflow, "sampler", "er_sde")),
        scheduler=str(_binding_value(workflow, "scheduler", "simple")),
    )


def _recipe(
    recipe_id: str,
    display_name: str,
    objective: Literal["baseline", "creative", "detail_study", "speed", "hires"],
    parameters: RecipeParameters,
    notes: str,
    evidence: Literal["workflow_template", "model_guidance", "experimental"],
) -> GenerationRecipe:
    return GenerationRecipe(
        id=recipe_id,
        display_name=display_name,
        objective=objective,
        parameters=parameters,
        notes=notes,
        evidence=evidence,
    )


def build_workflow_recipe_contract(workflow: WorkflowProfile) -> dict[str, object]:
    """Describe effective parameters and compatible recipes for a saved workflow.

    Templates provide structural defaults. Recipes are recommendations;
    every exposed sampling parameter may be explicitly overridden.
    """

    template = _template_parameters(workflow)
    model_profiles = set(workflow_models(workflow))
    workflow_label = f"{workflow.id} {workflow.display_name}".lower()
    is_turbo_v11 = "anima_turbo_v1_1" in model_profiles
    is_turbo_v12 = bool(model_profiles & {"anima_turbo_v1_2", "anima_turbo_v1_2b"})
    is_yume = "animayume_v1_0_final" in model_profiles
    is_miaomiao = "miaomiao_harem_anima_v1_6" in model_profiles
    is_miaomiao_29b = "miaomiao_harem_anima_2_9b_beta_1_1" in model_profiles
    is_turbo = bool(model_profiles & {"anima_turbo_v1", "anima_turbo_v1_1", "anima_turbo_v1_2", "anima_turbo_v1_2b"})
    is_dmdx = "dmdx" in workflow_label or (
        "anima_turbo_v1" in model_profiles and template.steps <= 4
    )

    if workflow.workflow_kind == HIRES_FIX_WORKFLOW_KIND:
        default_recipe_id = "hires_template"
        recipes = [
            _recipe(
                "hires_template",
                "1.5× 分阶段精修",
                "hires",
                template,
                "默认使用工作流的分阶段配方；高级参数修改基础阶段，精修阶段沿用模板。",
                "workflow_template",
            )
        ]
        stages = [
            {"id": "base", "display_name": "基础生成", **template.model_dump(mode="json")},
            {
                "id": "refiner",
                "display_name": "精修阶段",
                "steps": int(_binding_value(workflow, "refiner_steps", 18)),
                "cfg": float(_binding_value(workflow, "refiner_cfg", template.cfg)),
                "sampler": str(_binding_value(workflow, "refiner_sampler", template.sampler)),
                "scheduler": str(_binding_value(workflow, "refiner_scheduler", template.scheduler)),
                "denoise": float(_binding_value(workflow, "refiner_denoise", 0.35)),
                "upscale_factor": float(_binding_value(workflow, "upscale_factor", 1.5)),
            },
        ]
    elif "moss_image_sft_int8" in model_profiles:
        is_moss_mj_merge = (
            workflow.id.removeprefix("official:") == "v3_moss_mj_merge_int8"
            or any(
                isinstance(node, dict) and node.get("class_type") == "MOSSMergePreset"
                for node in workflow.api_workflow.values()
            )
        )
        baseline = RecipeParameters(steps=30, cfg=3.0, sampler="euler", scheduler="sgm_uniform")
        mj_film = RecipeParameters(steps=35, cfg=2.5, sampler="euler", scheduler="simple")
        official_50 = baseline.model_copy(update={"steps": 50})
        fast = RecipeParameters(steps=25, cfg=2.5, sampler="er_sde", scheduler="simple")
        baseline_recipe = _recipe("moss_baseline", "MOSS 中文基线", "baseline", baseline, "30 步、CFG 3.0、euler + sgm_uniform；原生 shift 5，兼顾质量与速度。", "workflow_template")
        mj_recipe = _recipe("moss_mj_film", "MJ 电影胶片", "creative", mj_film, "35 步、CFG 2.5、euler + simple；适配 MJ 胶片光影与双 LoRA（FeverDream 0.5 + TJFilmMoss 0.7）。", "workflow_template" if is_moss_mj_merge else "experimental")
        official_recipe = _recipe("moss_official_50", "官方 50 步精绘", "detail_study", official_50, "Comfy-Org 官方参考步数（50 步、CFG 3.0、euler + sgm_uniform），适合精细场景。", "model_guidance")
        fast_recipe = _recipe("moss_fast", "25 步快速预览", "speed", fast, "25 步、CFG 2.5、er_sde + simple；用于快速构图试探。", "experimental")
        if is_moss_mj_merge:
            default_recipe_id = "moss_mj_film"
            recipes = [mj_recipe, baseline_recipe, official_recipe, fast_recipe]
            stages = [{"id": "base", "display_name": "MOSS Base+SFT 融合单阶段", **mj_film.model_dump(mode="json")}]
        else:
            default_recipe_id = "moss_baseline"
            recipes = [baseline_recipe, mj_recipe, official_recipe, fast_recipe]
            stages = [{"id": "base", "display_name": "MOSS 单阶段", **baseline.model_dump(mode="json")}]
    elif "krea2_raw_int8" in model_profiles:
        default_recipe_id = "krea2_raw_official"
        official = RecipeParameters(steps=52, cfg=3.5, sampler="euler", scheduler="simple")
        fast = RecipeParameters(steps=30, cfg=3.5, sampler="euler", scheduler="simple")
        recipes = [
            _recipe("krea2_raw_official", "Krea 2 Raw 官方基线", "baseline", official, "52 步、CFG 3.5、euler + simple；原生 shift 1.15，适合完整底模精绘与 LoRA 叠加。", "workflow_template"),
            _recipe("krea2_raw_fast", "30 步快速对照", "speed", fast, "30 步、CFG 3.5、euler + simple；用于快速构图试探。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "Krea 2 Raw 单阶段", **official.model_dump(mode="json")}]
    elif model_profiles & {"krea2_turbo_int8", "moody_krea2_mix_v3_uncensored_fp8"}:
        is_moody = "moody_krea2_mix_v3_uncensored_fp8" in model_profiles
        default_recipe_id = "krea2_moody_baseline" if is_moody else "krea2_turbo_baseline"
        baseline = RecipeParameters(steps=8, cfg=1.0, sampler="euler", scheduler="simple")
        detail = baseline.model_copy(update={"steps": 12})
        er_sde = baseline.model_copy(update={"sampler": "er_sde"})
        label = "Moody Krea 2 去限制基线" if is_moody else "Krea 2 Turbo 官方基线"
        desc = "8 步、CFG 1.0、euler + simple；配套 Abliterated Qwen3-VL 4B 文本编码器。" if is_moody else "8 步、CFG 1.0、euler + simple；官方 INT8 ConvRot 蒸馏加速版。"
        recipes = [
            _recipe(default_recipe_id, label, "baseline", baseline, desc, "workflow_template"),
            _recipe("krea2_turbo_12", "12 步细节增强", "detail_study", detail, "12 步、CFG 1.0、euler + simple；用于改善手部或复杂细节。", "model_guidance"),
            _recipe("krea2_turbo_er_sde", "er_sde 对照", "creative", er_sde, "8 步、CFG 1.0、er_sde + simple；用于同 Seed 质感对照。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "Krea 2 Turbo 单阶段", **baseline.model_dump(mode="json")}]
    elif is_dmdx:
        default_recipe_id = "dmdx_4step"
        recipes = [
            _recipe(
                "dmdx_4step",
                "DMDX 四步蒸馏",
                "speed",
                template,
                "四步蒸馏工作流；步数、CFG、采样器和调度器默认来自模板，允许手动修改。",
                "workflow_template",
            )
        ]
        stages = [{"id": "base", "display_name": "蒸馏生成", **template.model_dump(mode="json")}]
    elif "anima_2_9b_preview_v1" in model_profiles:
        default_recipe_id = "anima29_creator"
        creator = RecipeParameters(steps=30, cfg=4.0, sampler="euler", scheduler="sgm_uniform")
        recipes = [
            _recipe("anima29_creator", "作者参数基线", "baseline", creator, "Euler + sgm_uniform，30 步、CFG 4；原生 40 层，无需额外 LoRA。", "model_guidance"),
            _recipe("anima29_50_steps", "50 步细节对照", "detail_study", creator.model_copy(update={"steps": 50}), "作者建议用 50 步探索细节；更慢，不保证每个提示词都更好。", "model_guidance"),
            _recipe("anima29_beta", "Beta 调度对照", "creative", creator.model_copy(update={"scheduler": "beta"}), "作者列出的另一调度器，使用相同 Seed 比较构图和细节。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": "Anima 2.9B 单阶段", **creator.model_dump(mode="json")}]
    elif "animayume_v1_5_base" in model_profiles:
        default_recipe_id = "yume15_creator"
        creator = RecipeParameters(steps=30, cfg=5.5, sampler="euler_ancestral", scheduler="normal")
        recipes = [
            _recipe("yume15_creator", "作者参数基线", "baseline", creator, "Euler a + normal，30 步、CFG 5.5；无需额外 LoRA，旧版 LoRA 须另行验证。", "model_guidance"),
            _recipe("yume15_40_steps", "40 步细节对照", "detail_study", creator.model_copy(update={"steps": 40}), "作者推荐步数区间上沿；保持其余参数不变做对照，不保证质量提升。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": "AnimaYume 1.5 单阶段", **creator.model_dump(mode="json")}]
    elif "wai_anima_v1_0" in model_profiles:
        default_recipe_id = "wai_baseline"
        baseline = RecipeParameters(steps=28, cfg=4.0, sampler="er_sde", scheduler="simple")
        euler_a = RecipeParameters(steps=25, cfg=4.5, sampler="euler_ancestral", scheduler="normal")
        recipes = [
            _recipe("wai_baseline", "WAI 推荐基线", "baseline", baseline, "shift 3、28 步、CFG 4.0、er_sde + simple；使用共享 Qwen3 文本编码器与 Qwen Image VAE。", "workflow_template"),
            _recipe("wai_euler_a", "Euler a 对照", "creative", euler_a, "25 步、CFG 4.5、Euler a + normal，用于同 Seed 风格对照。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": "WAI ANIMA 单阶段", **baseline.model_dump(mode="json")}]
    elif is_yume:
        default_recipe_id = "yume_creator"
        creator = RecipeParameters(steps=30, cfg=5.5, sampler="euler_ancestral", scheduler="normal")
        community = RecipeParameters(steps=30, cfg=4.0, sampler="er_sde", scheduler="simple")
        recipes = [
            _recipe("yume_creator", "作者参数基线", "baseline", creator, "30 步、CFG 5.5、Euler a + normal。", "model_guidance"),
            _recipe("yume_community", "社区工作流对照", "creative", community, "用于与现有 ANIMA 社区图做固定 Seed 对照。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "AnimaYume 单阶段", **creator.model_dump(mode="json")}]
    elif is_miaomiao:
        default_recipe_id = "miaomiao_creator"
        creator = RecipeParameters(steps=30, cfg=4.5, sampler="euler", scheduler="normal")
        euler_a = creator.model_copy(update={"sampler": "euler_ancestral"})
        community = creator.model_copy(update={"sampler": "er_sde", "scheduler": "simple"})
        recipes = [
            _recipe("miaomiao_creator", "作者参数基线", "baseline", creator, "shift 3、30 步、CFG 4.5、Euler + normal，并使用专用文本编码器。", "model_guidance"),
            _recipe("miaomiao_euler_a", "Euler a 对照", "creative", euler_a, "作者建议的另一采样器对照。", "model_guidance"),
            _recipe("miaomiao_community", "社区工作流对照", "detail_study", community, "用于确认现有社区采样链是否更适合该模型。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "MiaoMiao 单阶段", **creator.model_dump(mode="json")}]
    elif is_miaomiao_29b:
        default_recipe_id = "miaomiao_29b_creator"
        creator = RecipeParameters(steps=35, cfg=4.5, sampler="er_sde", scheduler="normal")
        euler = RecipeParameters(steps=35, cfg=4.0, sampler="euler", scheduler="sgm_uniform")
        recipes = [
            _recipe("miaomiao_29b_creator", "2.9B Beta 1.1 推荐基线", "baseline", creator, "40 层 2.9B 分支；35 步、CFG 4.5、er_sde + normal，无需旧 28 层 LoRA。", "workflow_template"),
            _recipe("miaomiao_29b_euler", "Euler + sgm_uniform 对照", "creative", euler, "35 步、CFG 4.0、euler + sgm_uniform；与官方 2.9B 采样链做对照。", "model_guidance"),
            _recipe("miaomiao_29b_50_steps", "50 步细节对照", "detail_study", creator.model_copy(update={"steps": 50}), "50 步精细对照，适合复杂构图。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "MiaoMiao 2.9B 单阶段", **creator.model_dump(mode="json")}]
    elif is_turbo_v12:
        variant_tag = "v1.2b" if "anima_turbo_v1_2b" in model_profiles else "v1.2"
        prefix = "turbo_v12b" if variant_tag == "v1.2b" else "turbo_v12"
        default_recipe_id = f"{prefix}_baseline"
        baseline = RecipeParameters(steps=10, cfg=1.0, sampler="euler", scheduler="simple")
        er_sde = RecipeParameters(steps=10, cfg=1.0, sampler="er_sde", scheduler="simple")
        recipes = [
            _recipe(f"{prefix}_preview", f"Turbo {variant_tag} 快速预览", "speed", baseline.model_copy(update={"steps": 8}), "8 步快速构图预览。", "model_guidance"),
            _recipe(default_recipe_id, f"Turbo {variant_tag} 稳定基线", "baseline", baseline, f"官方 2026-12 ANIMA Turbo {variant_tag}；10 步、CFG 1、euler + simple。", "workflow_template"),
            _recipe(f"{prefix}_er_sde", "er_sde 对照", "creative", er_sde, "与 er_sde + simple 做固定 Seed 对照。", "experimental"),
            _recipe(f"{prefix}_upper", f"Turbo {variant_tag} 步数上沿", "detail_study", baseline.model_copy(update={"steps": 12}), "推荐区间上沿。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": f"Turbo {variant_tag} 单阶段", **baseline.model_dump(mode="json")}]
    elif is_turbo_v11:
        default_recipe_id = "turbo_v11_baseline"
        baseline = RecipeParameters(steps=10, cfg=1.0, sampler="euler", scheduler="simple")
        er_sde = RecipeParameters(steps=10, cfg=1.0, sampler="er_sde", scheduler="simple")
        recipes = [
            _recipe("turbo_v11_preview", "Turbo v1.1 快速预览", "speed", baseline.model_copy(update={"steps": 8}), "8 步快速构图预览。", "model_guidance"),
            _recipe("turbo_v11_baseline", "Turbo v1.1 稳定基线", "baseline", baseline, "完整 v1.1 模型，确定性 euler + simple，不叠加旧 Turbo LoRA。", "workflow_template"),
            _recipe("turbo_v11_er_sde", "er_sde 对照", "creative", er_sde, "与 er_sde + simple 做固定 Seed 对照。", "experimental"),
            _recipe("turbo_v11_upper", "Turbo v1.1 步数上沿", "detail_study", baseline.model_copy(update={"steps": 12}), "推荐区间上沿。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": "Turbo v1.1 单阶段", **baseline.model_dump(mode="json")}]
    elif is_turbo:
        default_recipe_id = "turbo_standard"
        def turbo(steps: int) -> RecipeParameters:
            return template.model_copy(update={"steps": steps, "cfg": 1.0})

        recipes = [
            _recipe("turbo_preview", "Turbo 快速预览", "speed", turbo(8), "8 步快速构图预览。", "model_guidance"),
            _recipe("turbo_standard", "Turbo 标准", "baseline", turbo(10), "10 步标准生成。", "model_guidance"),
            _recipe("turbo_upper", "Turbo 步数上沿", "detail_study", turbo(12), "12 步是推荐区间上沿，不承诺等同于高质量精修。", "model_guidance"),
        ]
        stages = [{"id": "base", "display_name": "Turbo 生成", **template.model_dump(mode="json")}]
    else:
        default_recipe_id = "stable_baseline"
        model_id = next(iter(model_profiles), "")
        if model_id in {"anima_base_v1", "anima_aesthetic_v1", "anima_aesthetic_v1_0", "anima_aesthetic_v1_1"}:
            defaults = V3RuntimeProfiles().get_model(model_id)
            stable = RecipeParameters(steps=defaults.steps, cfg=defaults.cfg, sampler=defaults.sampler, scheduler=defaults.scheduler)
        else:
            stable = template
        creative = stable.model_copy(update={"sampler": "euler"})
        detail = stable.model_copy(update={"steps": min(40, max(30, stable.steps + 10)), "cfg": 4.5})
        recipes = [
            _recipe("stable_baseline", "稳定基线", "baseline", stable, "V3 模型默认配方；手动修改参数后按修改值提交。", "workflow_template"),
            _recipe("creative_euler", "创意变化", "creative", creative, "Euler 会改变画面取向；它是风格方案，不是更高质量档。", "model_guidance"),
            _recipe("detail_study", "细节实验", "detail_study", detail, "40 步细节实验；需通过固定 Seed 对照后再决定是否升为稳定配方。", "experimental"),
        ]
        stages = [{"id": "base", "display_name": "单阶段生成", **stable.model_dump(mode="json")}]

    # Recommended recipe values never constrain explicit user edits.
    defaults = next(r.parameters for r in recipes if r.id == default_recipe_id)
    capabilities = {
        name: ParameterCapability(
            mode="editable", value=getattr(defaults, name),
            minimum=1 if name == "steps" else 0 if name == "cfg" else None,
            maximum=200 if name == "steps" else 30 if name == "cfg" else None,
            options=list(dict.fromkeys([getattr(defaults, name), *(
                ["er_sde", "euler", "euler_ancestral", "dpmpp_2m_sde_gpu"] if name == "sampler"
                else ["normal", "simple", "karras", "exponential", "sgm_uniform", "ddim_uniform", "beta"] if name == "scheduler"
                else []
            )])) if name in {"sampler", "scheduler"} else [],
            reason="配方提供默认值；手动参数优先，服务器校验实际支持情况。",
        ) for name in ("steps", "cfg", "sampler", "scheduler")
    }

    return {
        "parameter_schema": build_workflow_parameter_schema(workflow),
        "default_recipe_id": default_recipe_id,
        "generation_recipes": [item.model_dump(mode="json") for item in recipes],
        "parameter_capabilities": {
            field: capability.model_dump(mode="json")
            for field, capability in capabilities.items()
        },
        "stages": stages,
    }


def validate_job_recipe(job: PromptJob, workflow: WorkflowProfile) -> None:
    # Historical and current recipe labels are provenance, not authority.
    RecipeParameters(
        steps=job.generation_params.steps, cfg=job.generation_params.cfg,
        sampler=job.generation_params.sampler, scheduler=job.generation_params.scheduler,
    )
