from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from anima_prompt_studio.domain.execution_models import (
    GenerationRun,
    GenerationRunState,
    RemoteArtifact,
    RemoteCredentials,
    RemoteProfile,
)
from anima_prompt_studio.domain.models import PromptJob
from anima_prompt_studio_v3.adapters.v2.gallery import V2GalleryReadService
from anima_prompt_studio_v3.api.loras import register_lora_routes
from anima_prompt_studio_v3.remote.comfy_client import ComfyUIClient
from anima_prompt_studio_v3.remote.result_organizer import META_DIR_NAME, ResultOrganizer
from anima_prompt_studio_v3.runtime.gallery_refine import GalleryRefineManager, build_refine_workflow
from anima_prompt_studio_v3.runtime.lora_library import LoraLibrary
from anima_prompt_studio_v3.runtime.workflow_catalog import fingerprint
from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository
from test_lora_library import tensor_file


def _png_bytes(tag: bytes = b"R") -> bytes:
    return (
        b"\x89PNG\r\n\x1a\n"
        b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
        b"\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0"
        b"\x00\x00\x00\x00IEND\xaeB`\x82"
        + tag
    )


def test_lora_library_auto_infers_family_caches_rescan_and_deletes(tmp_path, monkeypatch):
    from anima_prompt_studio_v3.runtime import lora_library

    lib = LoraLibrary(tmp_path / "state.db", tmp_path / "loras")
    sha_anima = tensor_file(lib.root / "anima" / "cf_style.safetensors", value=b"1111")
    sha_moss = tensor_file(lib.root / "moss" / "nam_style.safetensors", value=b"2222")

    first = lib.scan()
    by_sha = {item["sha256"]: item for item in first["items"]}
    assert by_sha[sha_anima]["family"] == "anima"
    assert by_sha[sha_moss]["family"] == "moss"

    # Unchanged files should reuse cached sha256 without recomputing file_digest.
    digest_calls = []
    orig_digest = lora_library.file_digest
    monkeypatch.setattr(lora_library, "file_digest", lambda p: (digest_calls.append(p), orig_digest(p))[1])
    second = lib.scan()
    assert len(second["items"]) == 2
    assert digest_calls == []

    # Delete record without removing disk file.
    deleted = lib.delete(sha_moss)
    assert deleted["sha256"] == sha_moss
    assert [item["sha256"] for item in lib.list()["items"]] == [sha_anima]


def test_lora_sync_skips_inspect_when_already_installed_and_cached(tmp_path):
    lib = LoraLibrary(tmp_path / "state.db", tmp_path / "loras")
    sha = tensor_file(lib.root / "anima" / "style.safetensors")
    lib.scan()
    profile = SimpleNamespace(
        connection_type="http",
        http_base_url="https://gateway.test",
        model_dump=lambda **kwargs: {"connection_type": "http", "http_session_id": "s1"},
    )
    fp = fingerprint(profile)
    inspect_calls = []

    class AlreadyInstalledClient:
        def ensure(self, remote_id, digest, path, progress=None, expected_signature=None):
            return {
                "sha256": digest,
                "file_name": f"anima_library/{digest}.safetensors",
                "installed": True,
                "cached": True,
                "uploaded_bytes": 0,
                "restored": False,
            }

    class CachedManager:
        def remote(self, remote_id):
            return profile

        def inspect(self, remote_id):
            inspect_calls.append(remote_id)

        def _read(self, key, default=None):
            if key.startswith("workflow_capabilities:"):
                return {
                    "fingerprint": fp,
                    "checked_at": time.time(),
                    "error": None,
                    "object_info": {
                        "LoraLoader": {
                            "input": {
                                "required": {
                                    "lora_name": [[f"anima_library/{sha}.safetensors"]],
                                }
                            }
                        }
                    },
                }
            return default

    app = FastAPI()
    register_lora_routes(app, lib.database, lambda: None, library_root=lib.root, asset_client=AlreadyInstalledClient(), manager=CachedManager())
    with TestClient(app) as client:
        started = client.post("/api/v3/loras/environments/env1/sync", json={"sha256s": [sha]}).json()
        for _ in range(100):
            job = client.get(f"/api/v3/loras/jobs/{started['id']}").json()
            if job["state"] in {"completed", "failed"}:
                break
            time.sleep(0.01)
        assert job["state"] == "completed", job
        assert inspect_calls == []


def test_lora_presets_crud_workflow_import_and_gallery_extraction(tmp_path):
    database = tmp_path / "state.db"
    output_root = tmp_path / "outputs"
    lib = LoraLibrary(database, tmp_path / "loras")
    sha1 = tensor_file(lib.root / "moss" / "destripe.safetensors", value=b"aaaa")
    sha2 = tensor_file(lib.root / "moss" / "namstyle.safetensors", value=b"bbbb")
    lib.scan()

    # Seed one gallery run using both LoRAs
    organizer = ResultOrganizer(output_root)
    job = PromptJob(
        model_profile_id="moss_image_sft_int8",
        project_name="MOSS画风测试",
        positive_prompt="一名少女站在樱花树下",
        lora_selection=[
            {"logical_id": f"library:{sha1}", "sha256": sha1, "file_name": f"anima_library/{sha1}.safetensors", "weight": 0.7, "trigger_words": []},
            {"logical_id": f"library:{sha2}", "sha256": sha2, "file_name": f"anima_library/{sha2}.safetensors", "weight": 0.85, "trigger_words": ["nam_style"]},
        ],
    )
    run = GenerationRun(
        id="run-moss-preset-1",
        prompt_job_id=job.id,
        remote_profile_id="remote1",
        workflow_profile_id="v3_moss_image_sft_int8",
        state=GenerationRunState.COMPLETED,
        created_at=datetime(2026, 11, 29, 8, 0, 0, tzinfo=timezone.utc),
        completed_at=datetime(2026, 11, 29, 8, 1, 0, tzinfo=timezone.utc),
        request_json={"prompt_job": job.model_dump(mode="json")},
        actual_workflow={"1": {"class_type": "SaveImage", "inputs": {}}},
    )
    art = organizer.save_artifact(job, run, RemoteArtifact(node_id="10", filename="m.png"), _png_bytes(), 1, "image/png")
    organizer.write_sidecars(job, run, [art])
    repo = SQLiteRepository(database)
    try:
        repo.save_generation_run(run)
        repo.save_generation_artifact(art)
    finally:
        repo.close()

    app = FastAPI()
    app.state.gallery_service = V2GalleryReadService(database, output_root)
    register_lora_routes(app, database, lambda: None, library_root=lib.root)

    with TestClient(app) as client:
        # 1. Extract from gallery image
        rel_path = Path(art.local_path).resolve().relative_to(output_root.resolve()).as_posix()
        extracted = client.post("/api/v3/lora-presets/from-gallery", json={"path": rel_path})
        assert extracted.status_code == 200, extracted.text
        preset = extracted.json()
        assert preset["family"] == "moss"
        assert preset["workflow_profile_id"] == "v3_moss_image_sft_int8"
        assert preset["cover_image"] == rel_path
        assert len(preset["loras"]) == 2
        assert preset["loras"][0]["weight"] == 0.7
        assert preset["loras"][1]["display_name"] == "namstyle"

        # 2. Extract from raw ComfyUI workflow JSON
        wf_resp = client.post(
            "/api/v3/lora-presets/from-workflow",
            json={
                "name": "导入工作流套装",
                "family": "moss",
                "workflow": {
                    "10": {"class_type": "LoraLoaderModelOnly", "inputs": {"lora_name": "destripe.safetensors", "strength_model": 0.65}},
                    "11": {"class_type": "LoraLoaderModelOnly", "inputs": {"lora_name": "custom_external.safetensors", "strength_model": 0.9}},
                },
            },
        )
        assert wf_resp.status_code == 200, wf_resp.text
        wf_preset = wf_resp.json()
        assert wf_preset["loras"][0]["sha256"] == sha1
        assert wf_preset["loras"][1]["file_name"] == "custom_external.safetensors"

        # 3. List, update, delete
        listed = client.get("/api/v3/lora-presets").json()["items"]
        assert len(listed) == 2
        updated = client.put(
            f"/api/v3/lora-presets/{preset['id']}",
            json={
                "name": "MOSS · Nam画风 + 去条纹",
                "family": "moss",
                "model_profile_id": "moss_image_sft_int8",
                "workflow_profile_id": "v3_moss_image_sft_int8",
                "loras": [
                    {"logical_id": f"library:{sha1}", "sha256": sha1, "file_name": f"anima_library/{sha1}.safetensors", "weight": 0.6, "trigger_words": []},
                ],
                "cover_image": rel_path,
                "notes": "微调去条纹权重",
            },
        )
        assert updated.status_code == 200 and updated.json()["name"] == "MOSS · Nam画风 + 去条纹"
        assert client.delete(f"/api/v3/lora-presets/{wf_preset['id']}").status_code == 200
        assert len(client.get("/api/v3/lora-presets").json()["items"]) == 1


def test_build_refine_workflow_and_execute_saves_to_daily_folder(tmp_path):
    # 1. Verify graph transformation preserves LoRA stack and converts EmptyFlux2LatentImage -> LoadImage+Upscale+Scale+VAEEncode
    moss_workflow = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "moss.safetensors"}},
        "anima_lora_1": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": "a.safetensors", "strength_model": 0.7}},
        "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen.safetensors", "type": "moss_image"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["3", 0], "text": "少女"}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["3", 0], "text": ""}},
        "6": {"class_type": "EmptyFlux2LatentImage", "inputs": {"width": 1024, "height": 1024, "batch_size": 1}},
        "7": {"class_type": "KSampler", "inputs": {"model": ["anima_lora_1", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0], "seed": 1, "steps": 25, "cfg": 2.5, "sampler_name": "er_sde", "scheduler": "simple", "denoise": 1.0}},
        "8": {"class_type": "VAELoader", "inputs": {"vae_name": "flux2-vae.safetensors"}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["8", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": "moss"}},
    }
    graph, seed, meta = build_refine_workflow(
        moss_workflow,
        uploaded_image="anima_gallery/src.png",
        source_width=1024,
        source_height=1024,
        run_id="refine-run-1234",
        source_relative_path="2026-11-29/src.png",
        denoise=0.35,
        upscale_model_name="4x-UltraSharp.pth",
    )
    assert "6" not in graph  # EmptyFlux2LatentImage removed
    assert "anima_lora_1" in graph  # Original LoRA stack preserved!
    assert graph["7"]["inputs"]["denoise"] == 0.35
    assert graph["7"]["inputs"]["seed"] == seed
    assert graph["7"]["inputs"]["latent_image"][0] == "anima_refine_vae_encode"
    assert meta["output_width"] == 1536 and meta["output_height"] == 1536
    assert meta["diffusion_redraw"] is True

    # 2. End-to-end execution through GalleryRefineManager -> saves to flat YYYY-MM-DD/ + .anima_meta/
    database = tmp_path / "runtime.db"
    output_root = tmp_path / "outputs"
    src_dir = output_root / "2026-11-29"
    src_dir.mkdir(parents=True, exist_ok=True)
    src_img = src_dir / "orig.png"
    src_img.write_bytes(_png_bytes(b"ORIG"))

    src_job = PromptJob(model_profile_id="moss_image_sft_int8", project_name="MOSS", positive_prompt="少女")
    src_run = GenerationRun(
        id="src-run-1",
        prompt_job_id=src_job.id,
        remote_profile_id="local-1",
        workflow_profile_id="v3_moss_image_sft_int8",
        state=GenerationRunState.COMPLETED,
        request_json={"prompt_job": src_job.model_dump(mode="json")},
        actual_workflow=moss_workflow,
    )
    repo = SQLiteRepository(database)
    try:
        repo.save_generation_run(src_run)
    finally:
        repo.close()

    submitted_graphs: list[dict] = []

    class FakeRefineClient(ComfyUIClient):
        def __init__(self):
            super().__init__("http://127.0.0.1:8188", session=object())
            self._object_info_cache = {
                "UNETLoader": {"input": {"required": {"unet_name": [["moss.safetensors"]]}}},
                "LoraLoaderModelOnly": {"input": {"required": {"lora_name": [["a.safetensors"]]}}},
                "CLIPLoader": {"input": {"required": {"clip_name": [["qwen.safetensors"]], "type": [["moss_image"]]}}},
                "CLIPTextEncode": {"input": {"required": {"clip": ["CLIP"], "text": ["STRING"]}}},
                "KSampler": {"input": {"required": {"model": ["MODEL"], "positive": ["CONDITIONING"], "negative": ["CONDITIONING"], "latent_image": ["LATENT"], "seed": ["INT"], "steps": ["INT"], "cfg": ["FLOAT"], "sampler_name": [["er_sde"]], "scheduler": [["simple"]], "denoise": ["FLOAT"]}}},
                "VAELoader": {"input": {"required": {"vae_name": [["flux2-vae.safetensors"]]}}},
                "VAEDecode": {"input": {"required": {"samples": ["LATENT"], "vae": ["VAE"]}}},
                "VAEEncode": {"input": {"required": {"pixels": ["IMAGE"], "vae": ["VAE"]}}},
                "LoadImage": {"input": {"required": {"image": ["STRING"]}}},
                "UpscaleModelLoader": {"input": {"required": {"model_name": [["4x-UltraSharp.pth"]]}}},
                "ImageUpscaleWithModel": {"input": {"required": {"upscale_model": ["UPSCALE_MODEL"], "image": ["IMAGE"]}}},
                "ImageScale": {"input": {"required": {"image": ["IMAGE"], "upscale_method": [["lanczos"]], "width": ["INT"], "height": ["INT"], "crop": [["disabled"]]}}},
                "SaveImage": {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING"]}}},
            }

        def upload_image(self, image_path, **kw):
            return "anima_gallery/uploaded.png"

        def object_info(self, *, refresh=False):
            return self._object_info_cache

        def submit(self, workflow, client_id, prompt_id):
            submitted_graphs.append(workflow)
            return "p-refine-1"

        def wait_for_completion(self, prompt_id, **kw):
            return {"outputs": {"10": {"images": [{"filename": "refined.png", "subfolder": "", "type": "output"}]}}}

        def download_artifact(self, artifact, *, session=None):
            return _png_bytes(b"REFINED"), "image/png"

    class DummyTunnel:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def open(self, _creds): return self

    remote = RemoteProfile(id="local-1", connection_type="local", ssh_host="", ssh_user="", comfy_host="127.0.0.1", comfy_port=8188)
    manager = GalleryRefineManager(
        database,
        output_root,
        connection_resolver=lambda: (remote, RemoteCredentials()),
        tunnel_factory=lambda _r: DummyTunnel(),
        client_factory=lambda _t: FakeRefineClient(),
        poll_interval=0,
    )
    try:
        submitted = manager.submit(
            src_img,
            "2026-11-29/orig.png",
            {"batch_id": "src-run-1", "model_profile": "moss_image_sft_int8", "positive_prompt": "少女", "width": 1024, "height": 1024, "project": "MOSS"},
            denoise=0.4,
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            current = manager.get(submitted["id"])
            if current["state"] in {"completed", "failed"}:
                break
            time.sleep(0.01)
        assert current["state"] == "completed", current
        assert len(submitted_graphs) == 1
        assert submitted_graphs[0]["7"]["inputs"]["denoise"] == 0.4
        saved_file = output_root / current["resultPath"]
        assert saved_file.is_file()
        assert saved_file.parent.parent == output_root  # Flat YYYY-MM-DD/ folder!
        assert list((output_root / META_DIR_NAME).glob("*.manifest.json"))
    finally:
        manager.shutdown()
