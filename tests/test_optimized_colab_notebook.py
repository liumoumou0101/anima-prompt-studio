"""Verify the 9-cell 14+1 model optimized Colab notebook offline."""
import ast
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
import os
import tempfile

import pytest

ROOT = Path(__file__).resolve().parents[1]
NOTEBOOK_PATH = ROOT / "tools" / "colab" / "MOSS_ComfyUI_OneClick_Optimized.ipynb"


def _load_notebook():
    return json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))


def _cell2_source():
    nb = _load_notebook()
    return "".join(nb["cells"][2]["source"])


def _cell2_namespace():
    src = _cell2_source()
    tree = ast.parse(src)
    ns = {
        "json": json,
        "os": os,
        "hashlib": hashlib,
        "tempfile": tempfile,
        "Path": Path,
        "PurePosixPath": PurePosixPath,
        "ThreadPoolExecutor": ThreadPoolExecutor,
        "_log": lambda *args: None,
    }
    needed_assigns = {"MODEL_GROUPS", "MODEL_REGISTRY", "LORA_PRELOAD_MODE"}
    needed_funcs = {"select_model_assets", "preload_drive_loras", "resolve_lora_preload_mode"}
    selected_nodes = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in needed_assigns for t in node.targets):
            selected_nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in needed_funcs:
            selected_nodes.append(node)
    exec(compile(ast.Module(body=selected_nodes, type_ignores=[]), "<opt-cell2>", "exec"), ns)
    return ns


def test_optimized_notebook_compiles_cleanly_with_all_14_models_and_no_outputs():
    nb = _load_notebook()
    assert len(nb["cells"]) == 9
    for idx, cell in enumerate(nb["cells"]):
        if cell.get("cell_type") == "code":
            compile("".join(cell["source"]), f"opt_cell_{idx}", "exec")
            assert not cell.get("outputs")
            assert cell.get("execution_count") is None

    ns = _cell2_namespace()
    reg = ns["MODEL_REGISTRY"]
    model_ids = {m["id"] for m in reg["models"]}
    assert len(model_ids) == 14
    assert {
        "moss_image_sft_int8",
        "anima_turbo_v1_2",
        "anima_turbo_v1_2b",
        "anima_aesthetic_v1_1",
        "anima_2_9b_preview_v1",
        "miaomiao_harem_anima_2_9b_beta_1_1",
        "krea2_turbo_int8",
        "krea2_raw_int8",
        "moody_krea2_mix_v3_uncensored_fp8",
    }.issubset(model_ids)


@pytest.mark.parametrize(
    ("group", "expected_ids"),
    [
        (
            "日常主力 (1.2/1.2b + Aesthetic + MOSS)",
            {"anima_turbo_v1_2b", "anima_turbo_v1_2", "anima_aesthetic_v1_1", "moss_image_sft_int8"},
        ),
        (
            "仅 ANIMA 2B 精简 (1.2/1.2b + Aesthetic + MiaoMiao16)",
            {"anima_turbo_v1_2b", "anima_turbo_v1_2", "anima_aesthetic_v1_1", "miaomiao_harem_anima_v1_6"},
        ),
        (
            "仅 ANIMA 2.9B",
            {"anima_2_9b_preview_v1", "miaomiao_harem_anima_2_9b_beta_1_1"},
        ),
        ("仅 MOSS", {"moss_image_sft_int8"}),
        ("仅 KREA", {"krea2_turbo_int8", "krea2_raw_int8", "moody_krea2_mix_v3_uncensored_fp8"}),
    ],
)
def test_optimized_notebook_model_groups_select_expected_models(group, expected_ids):
    ns = _cell2_namespace()
    ids, assets = ns["select_model_assets"](ns["MODEL_REGISTRY"], group)
    assert set(ids) == expected_ids
    assert len(assets) >= len(expected_ids)


def test_optimized_notebook_preload_drive_loras_writes_receipts_for_gateway(tmp_path):
    ns = _cell2_namespace()
    drive_models = tmp_path / "drive_models"
    local_models = tmp_path / "local_models"
    drive_dir = drive_models / "loras" / "anima_library"
    drive_dir.mkdir(parents=True)

    payload = b"dummy-verified-lora-content"
    sha = hashlib.sha256(payload).hexdigest()
    src_file = drive_dir / f"{sha}.safetensors"
    src_file.write_bytes(payload)
    bad_sha = "0" * 64
    (drive_dir / f"{bad_sha}.safetensors").write_bytes(b"corrupted")

    summary = ns["preload_drive_loras"](drive_models, local_models, enabled=True, max_workers=2)
    assert summary["copied"] == 1
    assert summary["skipped"] == 1
    dst_file = local_models / "loras" / "anima_library" / f"{sha}.safetensors"
    assert dst_file.read_bytes() == payload

    local_receipt = json.loads(dst_file.with_name(dst_file.name + ".verified.json").read_text(encoding="utf-8"))
    assert local_receipt["sha256"] == sha and local_receipt["size_bytes"] == len(payload)
    # Must NOT pollute Drive FUSE with small receipt files
    assert not src_file.with_name(src_file.name + ".verified.json").exists()

    # Re-running reuses local copy without re-copying
    second = ns["preload_drive_loras"](drive_models, local_models, enabled=True, max_workers=2)
    assert second["reused"] == 1 and second["copied"] == 0


def test_lora_preload_mode_defaults_to_background_and_maps_choices():
    ns = _cell2_namespace()
    assert ns["resolve_lora_preload_mode"](ns["LORA_PRELOAD_MODE"]) == "background"
    assert ns["resolve_lora_preload_mode"]("后台静默预热（先启动服务，推荐）") == "background"
    assert ns["resolve_lora_preload_mode"]("纯按需加载（最快，不预热）") == "on_demand"
    assert ns["resolve_lora_preload_mode"]("启动前全量预加载（旧模式）") == "preload"
    assert ns["resolve_lora_preload_mode"](False) == "on_demand"
    assert ns["resolve_lora_preload_mode"](True) == "preload"


def _gateway_namespace():
    import asyncio
    import re
    import stat

    nb = _load_notebook()
    c6 = "".join(nb["cells"][6]["source"])
    tree = ast.parse(c6)
    gs = next(
        ast.literal_eval(n.value)
        for n in tree.body
        if isinstance(n, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "GATEWAY_SOURCE" for t in n.targets)
    )
    gtree = ast.parse(gs)
    keep_names = {
        "LORA_MAX_BYTES",
        "LORA_CHUNK_BYTES",
        "LORA_COPY_CHUNK_BYTES",
        "LORA_TRANSFER_BYTES",
        "LoraAssetConflict",
        "LoraAssetInvalid",
        "_receipt_path",
        "_receipt_matches",
        "_write_receipt",
        "LoraGatewayStore",
    }
    nodes = []
    for node in gtree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in keep_names for t in node.targets):
            nodes.append(node)
        elif isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in keep_names:
            nodes.append(node)
    ns = {
        "asyncio": asyncio,
        "hashlib": hashlib,
        "json": json,
        "os": os,
        "Path": Path,
        "re": re,
        "stat": stat,
        "tempfile": tempfile,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<gateway-lora-store>", "exec"), ns)
    return ns


def test_gateway_single_pass_restore_and_background_preheat(tmp_path):
    import asyncio

    ns = _gateway_namespace()
    drive_root = tmp_path / "drive"
    catalog_path = drive_root / "model_registry.json"
    drive_lora_dir = drive_root / "models" / "loras" / "anima_library"
    drive_lora_dir.mkdir(parents=True)
    runtime_root = tmp_path / "local_models"

    small_bytes = b"small-lora-payload"
    small_sha = hashlib.sha256(small_bytes).hexdigest()
    big_bytes = b"bigger-lora-payload-0123456789" * 4
    big_sha = hashlib.sha256(big_bytes).hexdigest()
    bad_sha = "e" * 64

    (drive_lora_dir / f"{small_sha}.safetensors").write_bytes(small_bytes)
    (drive_lora_dir / f"{big_sha}.safetensors").write_bytes(big_bytes)
    (drive_lora_dir / f"{bad_sha}.safetensors").write_bytes(b"tampered-bytes")

    store = ns["LoraGatewayStore"](runtime_root, catalog_path, preheat_mode="background")

    # status() uses fast lstat on Drive without reading Drive bytes or failing before restore
    st_small = store.status(small_sha)
    assert st_small["cached"] is True and st_small["installed"] is False and st_small["size_bytes"] == len(small_bytes)

    # Single-pass install verifies SHA-256 and rejects tampered Drive file
    with pytest.raises(ns["LoraAssetInvalid"]):
        store.install(bad_sha)
    assert not (runtime_root / "loras" / "anima_library" / f"{bad_sha}.safetensors").exists()

    # Pre-install small_sha via on-demand restore, then run background preheat for remaining files
    assert store.install(small_sha) == len(small_bytes)
    assert store.status(small_sha)["installed"] is True

    async def run_preheat():
        # Verify demand yielding blocks until end_demand()
        store.begin_demand()
        task = asyncio.create_task(store.preheat_background(startup_delay=0, yield_sleep=0))
        await asyncio.sleep(0.05)
        assert store.preheat_state["copied"] == 0
        store.end_demand()
        await task

    asyncio.run(run_preheat())

    assert store.preheat_state["state"] == "done"
    assert store.preheat_state["total"] == 3
    assert store.preheat_state["reused"] == 1
    assert store.preheat_state["copied"] == 1
    assert store.preheat_state["skipped"] == 1
    assert store.preheat_state["ready"] == 2
    assert (runtime_root / "loras" / "anima_library" / f"{big_sha}.safetensors").read_bytes() == big_bytes
