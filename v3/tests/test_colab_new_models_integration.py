"""Verification tests for newly integrated Colab Anima v1.2 / 2.9B and Krea 2 models."""
import pytest

from anima_prompt_studio_v3.core.generation_recipes import build_workflow_recipe_contract
from anima_prompt_studio_v3.core.model_versions import (
    is_krea_model,
    is_non_anima_model,
    requires_expanded_anima,
    workflow_models,
)
from anima_prompt_studio_v3.core.profiles import ModelProfileRegistry
from anima_prompt_studio_v3.core.runtime_profiles import V3RuntimeProfiles
from anima_prompt_studio_v3.runtime.lora_presets import _infer_family_from_model
from anima_prompt_studio_v3.runtime.packaged_workflows import packaged_workflow_profiles


NEW_MODELS = {
    "anima_turbo_v1_2": ("anima", "v3_anima_turbo_v1_2", 10, 1.0, "euler", "simple", 896, 1152),
    "anima_turbo_v1_2b": ("anima", "v3_anima_turbo_v1_2b", 10, 1.0, "euler", "simple", 896, 1152),
    "miaomiao_harem_anima_2_9b_beta_1_1": ("anima", "v3_miaomiao_harem_anima_2_9b_beta_1_1", 35, 4.5, "er_sde", "normal", 896, 1152),
    "krea2_turbo_int8": ("krea", "v3_krea2_turbo_int8", 8, 1.0, "euler", "simple", 1024, 1024),
    "krea2_raw_int8": ("krea", "v3_krea2_raw_int8", 52, 3.5, "euler", "simple", 1024, 1024),
    "moody_krea2_mix_v3_uncensored_fp8": ("krea", "v3_moody_krea2_mix_v3_uncensored_fp8", 8, 1.0, "euler", "simple", 1024, 1024),
}


@pytest.mark.parametrize("model_id,expected", list(NEW_MODELS.items()))
def test_new_colab_models_registered_and_packaged(model_id, expected):
    family, wf_id, steps, cfg, sampler, scheduler, w, h = expected
    profile = ModelProfileRegistry.built_in().get(model_id)
    assert profile.family == family

    runtime = V3RuntimeProfiles().get_model(model_id)
    assert (runtime.steps, runtime.cfg, runtime.sampler, runtime.scheduler) == (steps, cfg, sampler, scheduler)
    assert (runtime.default_width, runtime.default_height) == (w, h)

    workflows = {wf.id: wf for wf in packaged_workflow_profiles()}
    assert wf_id in workflows
    wf = workflows[wf_id]
    assert workflow_models(wf) == [model_id]

    contract = build_workflow_recipe_contract(wf)
    default_recipe = next(r for r in contract["generation_recipes"] if r["id"] == contract["default_recipe_id"])
    params = default_recipe["parameters"]
    assert (params["steps"], params["cfg"], params["sampler"], params["scheduler"]) == (steps, cfg, sampler, scheduler)


def test_krea_and_expanded_anima_guards():
    workflows = {wf.id: wf for wf in packaged_workflow_profiles()}
    assert requires_expanded_anima(workflows["v3_miaomiao_harem_anima_2_9b_beta_1_1"]) is True
    assert requires_expanded_anima(workflows["v3_anima_turbo_v1_2"]) is False

    for krea_id in ("krea2_turbo_int8", "krea2_raw_int8", "moody_krea2_mix_v3_uncensored_fp8"):
        assert is_krea_model(krea_id) is True
        assert is_non_anima_model(krea_id) is True
        assert _infer_family_from_model(krea_id) == "krea"
        wf = workflows["v3_" + krea_id]
        assert wf.api_workflow["3"]["inputs"]["type"] == "krea2"
        assert wf.api_workflow["6"]["class_type"] == "EmptySD3LatentImage"
        assert wf.api_workflow["8"]["inputs"]["vae_name"] == "qwen_image_vae.safetensors"
        from anima_prompt_studio_v3.core.workflow_parameters import build_workflow_parameter_schema
        schema = build_workflow_parameter_schema(wf)
        by_key = {f["key"]: f for f in schema["fields"]}
        assert by_key["width"]["step"] == 16
        assert by_key["height"]["step"] == 16


def test_krea_prompt_assist_parses_fenced_json(monkeypatch):
    import asyncio
    from anima_prompt_studio_v3.api.krea import KreaPromptAssistRequest, assist_krea_prompt
    from anima_prompt_studio_v3.prompt_assistant.services.llm import LLMService

    async def fake_complete(*args, **kwargs):
        return {
            "text": '```json\n{"positive":"A candid photo of a sunlit cafe.","negative":"","changes":["译为英文自然描述"],"warnings":[]}\n```'
        }

    monkeypatch.setattr(LLMService, "complete", staticmethod(fake_complete))
    payload = KreaPromptAssistRequest(source_text="阳光咖啡馆抓拍", mode="style", style_preset="phone_candid")
    result = asyncio.run(assist_krea_prompt(payload))
    assert result["positive"] == "A candid photo of a sunlit cafe."
    assert result["negative"] == ""
    assert result["mode"] == "style"
    assert result["engine"] == "prompt_assistant_llm"
