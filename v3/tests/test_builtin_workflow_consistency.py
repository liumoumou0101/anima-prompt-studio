"""End-to-end consistency verification for all 13 built-in workflows."""
from __future__ import annotations

import ast
import json
import struct
import time
from pathlib import Path

import pytest

from anima_prompt_studio.domain.execution_models import RemoteProfile
from anima_prompt_studio.domain.models import GenerationParams, PromptJob
from anima_prompt_studio_v3.core.generation_recipes import build_workflow_recipe_contract
from anima_prompt_studio_v3.core.lora_resolution import ResourceUnavailable
from anima_prompt_studio_v3.core.requirements import RequirementLora
from anima_prompt_studio_v3.core.runtime_profiles import V3RuntimeProfiles
from anima_prompt_studio_v3.core.workflow_compiler import V3WorkflowCompiler
from anima_prompt_studio_v3.core.workflow_parameters import (
    build_workflow_parameter_schema,
    resolve_generation_parameters,
)
from anima_prompt_studio_v3.runtime.gallery_refine import GalleryRefineManager
from anima_prompt_studio_v3.runtime.lora_catalog import LoraCatalog
from anima_prompt_studio_v3.runtime.lora_library import LoraLibrary, validate_library_resources
from anima_prompt_studio_v3.runtime.packaged_workflows import (
    packaged_workflow_profiles,
    workflow_catalog_manifest,
    workflow_revision,
)
from anima_prompt_studio_v3.runtime.workflow_catalog import (
    WorkflowCatalog,
    catalog,
    fingerprint,
    graph_errors,
)
from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository


def _reachable_nodes(workflow: dict) -> set[str]:
    save_ids = [nid for nid, node in workflow.items() if node.get("class_type") == "SaveImage"]
    assert len(save_ids) == 1
    seen: set[str] = set()
    stack = list(save_ids)
    while stack:
        nid = stack.pop()
        if nid in seen or nid not in workflow:
            continue
        seen.add(nid)
        for value in workflow[nid].get("inputs", {}).values():
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str):
                stack.append(value[0])
    return seen


def _colab_registry() -> dict:
    prepare = Path(__file__).resolve().parents[2] / "tools" / "colab" / "moss-prepare.py"
    tree = ast.parse(prepare.read_text(encoding="utf-8"))
    node = next(
        n for n in tree.body
        if isinstance(n, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "MODEL_REGISTRY" for t in n.targets)
    )
    return json.loads(ast.literal_eval(node.value.args[0]))


def _mock_object_info(profile, lora_file: str) -> dict:
    info: dict = {}
    for node in profile.api_workflow.values():
        ct = node["class_type"]
        req = info.setdefault(ct, {"input": {"required": {}}})["input"]["required"]
        for key, value in node.get("inputs", {}).items():
            if isinstance(value, str):
                choices = req.setdefault(key, [[]])[0]
                if value not in choices:
                    choices.append(value)
    ks_req = info["KSampler"]["input"]["required"]
    ks_req["sampler_name"] = [["euler", "euler_ancestral", "er_sde", "dpmpp_2m"]]
    ks_req["scheduler"] = [["simple", "normal", "sgm_uniform", "beta", "karras"]]
    info["LoraLoader"] = {"input": {"required": {"lora_name": [[lora_file]]}}}
    info["LoraLoaderModelOnly"] = {"input": {"required": {"lora_name": [[lora_file]]}}}
    return info


def test_all_builtin_workflows_are_clean_and_revision_identical(tmp_path: Path) -> None:
    manifest = workflow_catalog_manifest()
    raw_profiles = packaged_workflow_profiles()
    cat_map = {p.id: p for p, origin in catalog(tmp_path / "runtime.db") if origin == "official"}
    assert len(raw_profiles) == 14
    assert set(cat_map) == {p.id for p in raw_profiles}

    for raw in raw_profiles:
        cat = cat_map[raw.id]
        # Raw packaged JSON and catalog-served profile must never diverge.
        assert workflow_revision(raw) == workflow_revision(cat), raw.id
        assert not graph_errors(raw), raw.id
        assert not V3WorkflowCompiler().validate_profile(raw), raw.id
        # No third-party ResolutionSelector or unreachable nodes.
        assert all(n["class_type"] != "ResolutionSelector" for n in raw.api_workflow.values()), raw.id
        assert _reachable_nodes(raw.api_workflow) == set(raw.api_workflow), raw.id
        # No UTF-8 replacement mojibake anywhere in profile JSON.
        dumped = json.dumps(raw.model_dump(mode="json"), ensure_ascii=False)
        assert "\ufffd" not in dumped, raw.id
        # Every built-in workflow must declare a valid LoRA extension.
        assert manifest["templates"][raw.id].get("lora_extension"), raw.id
        assert cat._lora_extension is not None, raw.id


def test_defaults_aligned_across_templates_runtime_recipes_schema_and_colab(tmp_path: Path) -> None:
    runtime = V3RuntimeProfiles()
    colab_models = {m["id"]: m["suggested_defaults"] for m in _colab_registry()["models"]}

    for profile, origin in catalog(tmp_path / "runtime.db"):
        assert origin == "official"
        model_id = profile.compatible_model_profiles[0]
        rt = runtime.get_model(model_id)
        recipe_contract = build_workflow_recipe_contract(profile)
        default_recipe = next(
            r for r in recipe_contract["generation_recipes"]
            if r["id"] == recipe_contract["default_recipe_id"]
        )
        schema = build_workflow_parameter_schema(profile)
        schema_defaults = {f["key"]: f["default"] for f in schema["fields"]}

        ks = profile.api_workflow[profile.bindings["steps"].node_id]["inputs"]
        latent = profile.api_workflow[profile.bindings["width"].node_id]["inputs"]

        if profile.id == "v3_moss_mj_merge_int8":
            expected = (35, 2.5, "euler", "simple", 1024, 1024)
        else:
            expected = (rt.steps, float(rt.cfg), rt.sampler, rt.scheduler, rt.default_width, rt.default_height)
        from_template = (ks["steps"], float(ks["cfg"]), ks["sampler_name"], ks["scheduler"], latent["width"], latent["height"])
        from_recipe = (
            default_recipe["parameters"]["steps"],
            float(default_recipe["parameters"]["cfg"]),
            default_recipe["parameters"]["sampler"],
            default_recipe["parameters"]["scheduler"],
            schema_defaults["width"],
            schema_defaults["height"],
        )
        from_schema = (
            schema_defaults["steps"],
            float(schema_defaults["cfg"]),
            schema_defaults["sampler"],
            schema_defaults["scheduler"],
            schema_defaults["width"],
            schema_defaults["height"],
        )
        assert from_template == expected, profile.id
        assert from_recipe == expected, profile.id
        assert from_schema == expected, profile.id
        if model_id in colab_models and profile.id != "v3_moss_mj_merge_int8":
            cd = colab_models[model_id]
            assert (cd["steps"], float(cd["cfg"]), cd["sampler"], cd["scheduler"]) == expected[:4], model_id


@pytest.mark.parametrize("workflow_id", [p.id for p in packaged_workflow_profiles()])
def test_selection_matches_submitted_workflow_for_every_builtin(tmp_path: Path, workflow_id: str) -> None:
    db = tmp_path / "runtime.db"
    manager = WorkflowCatalog(db)
    remote = RemoteProfile(
        id="srv",
        display_name="Local",
        connection_type="local",
        ssh_host="127.0.0.1",
        ssh_user="local",
    )
    repo = SQLiteRepository(db)
    repo.save_remote_profile(remote)
    repo.close()

    base_profile = next(p for p, _ in catalog(db) if p.id == workflow_id)
    model_id = base_profile.compatible_model_profiles[0]
    lora_file = "selected_style.safetensors"
    info = _mock_object_info(base_profile, lora_file)
    manager._write(
        "workflow_capabilities:" + remote.id,
        {"checked_at": time.time(), "fingerprint": fingerprint(remote), "object_info": info, "comfyui_version": "0.42.0"},
    )

    # Simulate user selecting non-default parameters + large 64-bit seed + 1 LoRA.
    selected_width = 1024 if model_id == "moss_image_sft_int8" else 768
    selected_height = 1024 if model_id == "moss_image_sft_int8" else 1024
    selected_seed = 8798399215689017476
    selected_steps = 18
    selected_cfg = 3.5
    selected_sampler = "euler"
    selected_scheduler = "sgm_uniform"
    selected_batch = 2
    selected_positive = "  selected positive prompt  "
    selected_negative = "  selected negative prompt  "

    dual_lora = base_profile._lora_extension.loader == "LoraLoader"
    lora_req = RequirementLora(
        logical_id="user_lora_1",
        file_name=lora_file,
        weight=0.75,
        clip_weight=0.45 if dual_lora else None,
        trigger_words=["style_trigger"],
    )

    resolved_graph, resolution = LoraCatalog(manager).resolve(
        remote.id, workflow_id, model_id, [lora_req]
    )

    schema = build_workflow_parameter_schema(resolved_graph)
    params = GenerationParams(
        width=selected_width,
        height=selected_height,
        steps=selected_steps,
        cfg=selected_cfg,
        sampler=selected_sampler,
        scheduler=selected_scheduler,
        seed=selected_seed,
        batch_size=selected_batch,
    )
    resolved_params = resolve_generation_parameters(
        resolved_graph, params, {"steps": selected_steps, "cfg": selected_cfg}, requested_schema=schema
    )
    job = PromptJob(
        project_name="consistency-check",
        model_profile_id=model_id,
        positive_prompt=selected_positive,
        negative_prompt=selected_negative,
        generation_params=params,
        lora_selection=[
            {
                "logical_id": b["logical_id"],
                "file_name": b["remote_file_name"],
                "weight": b["weight"],
                "clip_weight": b.get("clip_weight"),
                "trigger_words": b["trigger_words"],
            }
            for b in resolution["bindings"]
        ],
        integration_metadata={
            "parameter_schema": resolved_params["schema"],
            "workflow_parameter_overrides": resolved_params["values"],
            "resolved_lora_bindings": resolution["bindings"],
        },
    )

    rendered = V3WorkflowCompiler().render(job, resolved_graph, remote, model_id, "run12345678")
    wf = rendered.workflow

    # Submitted graph has no unreachable nodes and exact selected values everywhere.
    assert _reachable_nodes(wf) == set(wf)
    assert wf[resolved_graph.bindings["positive_prompt"].node_id]["inputs"]["text"] == selected_positive
    assert wf[resolved_graph.bindings["negative_prompt"].node_id]["inputs"]["text"] == selected_negative
    assert wf[resolved_graph.bindings["width"].node_id]["inputs"]["width"] == selected_width
    assert wf[resolved_graph.bindings["height"].node_id]["inputs"]["height"] == selected_height
    assert wf[resolved_graph.bindings["batch_size"].node_id]["inputs"]["batch_size"] == selected_batch
    assert wf[resolved_graph.bindings["seed"].node_id]["inputs"]["seed"] == selected_seed
    assert wf[resolved_graph.bindings["steps"].node_id]["inputs"]["steps"] == selected_steps
    assert wf[resolved_graph.bindings["cfg"].node_id]["inputs"]["cfg"] == selected_cfg
    assert wf[resolved_graph.bindings["sampler"].node_id]["inputs"]["sampler_name"] == selected_sampler
    assert wf[resolved_graph.bindings["scheduler"].node_id]["inputs"]["scheduler"] == selected_scheduler
    assert wf[resolved_graph.bindings["checkpoint"].node_id]["inputs"]["unet_name"] == (
        base_profile.api_workflow["1"]["inputs"]["unet_name"]
    )
    assert wf[resolved_graph.bindings["text_encoder"].node_id]["inputs"]["clip_name"] == (
        base_profile.api_workflow["3"]["inputs"]["clip_name"]
    )
    assert wf[resolved_graph.bindings["vae"].node_id]["inputs"]["vae_name"] == (
        base_profile.api_workflow["8"]["inputs"]["vae_name"]
    )
    assert wf["anima_lora_1"]["inputs"]["lora_name"] == lora_file
    assert wf["anima_lora_1"]["inputs"]["strength_model"] == 0.75
    if dual_lora:
        assert wf["anima_lora_1"]["inputs"]["strength_clip"] == 0.45
    else:
        assert "strength_clip" not in wf["anima_lora_1"]["inputs"]


def test_copied_workflow_keeps_lora_and_honors_edited_api_inputs(tmp_path: Path) -> None:
    db = tmp_path / "runtime.db"
    manager = WorkflowCatalog(db)
    exported = manager.export_profile("v3_base_v1")
    # Edit api_workflow without touching runtime_assets.
    exported["profile"]["api_workflow"]["2"]["inputs"]["shift"] = 4.5
    exported["profile"]["api_workflow"]["3"]["inputs"]["clip_name"] = "custom_qwen.safetensors"
    imported = manager.import_profile(exported)
    copied = next(p for p, origin in catalog(db) if p.id == imported["id"] and origin == "user")
    assert copied._lora_extension is not None

    job = PromptJob(
        project_name="copy-check",
        model_profile_id="anima_base_v1",
        positive_prompt="1girl",
        generation_params=GenerationParams(width=896, height=1152, steps=30, cfg=4.0, sampler="er_sde", scheduler="simple", seed=7),
    )
    rendered = V3WorkflowCompiler().render(
        job, copied, RemoteProfile(ssh_host="127.0.0.1", ssh_user="u"), "anima_base_v1", "run12345"
    )
    assert rendered.workflow["2"]["inputs"]["shift"] == 4.5
    assert rendered.workflow["3"]["inputs"]["clip_name"] == "custom_qwen.safetensors"


def test_anima_2_9b_blocks_unscoped_28_layer_lora_unless_explicitly_tagged(tmp_path: Path) -> None:
    db = tmp_path / "state.db"
    library = LoraLibrary(db, tmp_path / "loras")
    lora_path = library.root / "anima" / "old_28layer.safetensors"
    lora_path.parent.mkdir(parents=True, exist_ok=True)
    header = json.dumps({"lora_unet_test.lora_down.weight": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}).encode()
    lora_path.write_bytes(struct.pack("<Q", len(header)) + header + b"1234")
    item = library.scan()["items"][0]
    resource = {"logical_id": "library:" + item["sha256"], "sha256": item["sha256"], "file_name": item["file_name"], "enabled": True}

    # Unscoped 28-layer Anima LoRA works on 28-layer Anima, but is rejected on 40-layer 2.9B.
    validate_library_resources(db, "anima_base_v1", [resource])
    with pytest.raises(ResourceUnavailable, match="40 层"):
        validate_library_resources(db, "anima_2_9b_preview_v1", [resource])

    # Once explicitly tagged for Anima 2.9B, it is allowed.
    library.update(item["sha256"], {"model_profiles": ["anima_2_9b_preview_v1"]})
    validate_library_resources(db, "anima_2_9b_preview_v1", [resource])


def test_gallery_refine_fallback_applies_saved_server_mapping_and_legacy_aesthetic(tmp_path: Path) -> None:
    db = tmp_path / "runtime.db"
    remote = RemoteProfile(id="srv", display_name="Test", ssh_host="127.0.0.1", ssh_user="u", known_host_fingerprint="SHA256:x")
    repo = SQLiteRepository(db)
    repo.save_remote_profile(remote)
    repo.close()

    manager = WorkflowCatalog(db)
    miao = next(p for p, _ in catalog(db) if p.id == "25_MiaoMiao_Harem_ANIMA_v1.6")
    manager._write(
        "workflow_mapping:" + remote.id + ":" + miao.id,
        {"revision": workflow_revision(miao), "fingerprint": fingerprint(remote), "mapping": {"3.clip_name": "qwen_3_06b_base.safetensors"}},
    )

    refine = GalleryRefineManager(db, tmp_path / "out", connection_resolver=lambda: (remote, None))
    try:
        wf, _, wf_id = refine._resolve_source_workflow(
            tmp_path / "img.png",
            {"model_profile": "miaomiao_harem_anima_v1_6", "positive_prompt": "1girl", "width": 896, "height": 1152},
            remote,
        )
        assert wf_id == "25_MiaoMiao_Harem_ANIMA_v1.6"
        assert wf["3"]["inputs"]["clip_name"] == "qwen_3_06b_base.safetensors"

        wf_legacy, _, wf_legacy_id = refine._resolve_source_workflow(
            tmp_path / "img2.png",
            {"model_profile": "anima_aesthetic_v1", "positive_prompt": "1girl", "width": 896, "height": 1152},
            remote,
        )
        assert wf_legacy_id in {"v3_aesthetic_v1_0", "v3_aesthetic_v1_1"}
        assert wf_legacy["4"]["inputs"]["text"] == "1girl"
    finally:
        refine.shutdown()
