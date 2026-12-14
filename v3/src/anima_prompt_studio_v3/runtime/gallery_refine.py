"""1.5x original-model diffusion refine (Hires img2img) for gallery images."""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
import copy
import json
from pathlib import Path
import secrets
import threading
from typing import Any
from uuid import uuid4

from anima_prompt_studio.domain.execution_models import (
    GenerationArtifact,
    GenerationRun,
    GenerationRunState,
    RemoteCredentials,
    RemoteProfile,
)
from anima_prompt_studio.domain.models import GenerationParams, PromptJob, utc_now
from anima_prompt_studio.services.gallery_thumbnail import gallery_image_dimensions
from anima_prompt_studio.services.gallery_upscale import GalleryUpscaleError
from ..core.model_versions import model_matches_workflow
from ..core.workflow_compiler import V3WorkflowCompiler
from ..remote.comfy_client import ComfyAPIError, ComfyUIClient
from ..remote.connections import (
    client_for_connection,
    connection_factory,
    http_connection_snapshot,
    verify_run_runtime_identity,
)
from ..remote.result_organizer import META_DIR_NAME, ResultOrganizer
from ..storage.runtime_repository import SQLiteRepository
from .workflow_catalog import WorkflowCatalog, apply_mapping, catalog, fingerprint

GALLERY_REFINE_OPERATION = "gallery_upscale_refine_1_5x"
GALLERY_REFINE_SCALE = 1.5
DEFAULT_REFINE_DENOISE = 0.35
EMPTY_LATENT_TYPES = {"emptylatentimage", "emptyflux2latentimage", "emptysd3latentimage"}


def _free_node_id(workflow: dict[str, Any], prefix: str) -> str:
    candidate = prefix
    index = 2
    while candidate in workflow:
        candidate = f"{prefix}_{index}"
        index += 1
    return candidate


def _extract_upscale_models(object_info: dict[str, Any]) -> list[str]:
    node = object_info.get("UpscaleModelLoader")
    if not isinstance(node, dict):
        return []
    spec = node.get("input", {}).get("required", {}).get("model_name", [])
    choices = spec[0] if isinstance(spec, (list, tuple)) and spec else []
    if choices == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
        choices = spec[1].get("options")
    if not isinstance(choices, (list, tuple)):
        return []
    return sorted(
        (name for name in choices if isinstance(name, str) and name.strip()),
        key=lambda name: (name.casefold(), name),
    )


def _pick_upscale_model(object_info: dict[str, Any]) -> str:
    models = _extract_upscale_models(object_info)
    if not models:
        return ""
    for keyword in ("anime", "ultrasharp", "realesrgan", "esrgan", "4x"):
        for model in models:
            if keyword in model.casefold():
                return model
    return models[0]


def _find_vae_ref(workflow: dict[str, Any]) -> list[Any]:
    for node in workflow.values():
        if isinstance(node, dict) and str(node.get("class_type", "")).casefold() == "vaedecode":
            vae_ref = (node.get("inputs") or {}).get("vae")
            if isinstance(vae_ref, list) and len(vae_ref) == 2:
                return list(vae_ref)
    for node_id, node in workflow.items():
        if isinstance(node, dict) and str(node.get("class_type", "")).casefold() == "vaeloader":
            return [node_id, 0]
    for node_id, node in workflow.items():
        if isinstance(node, dict) and str(node.get("class_type", "")).casefold() == "checkpointloadersimple":
            return [node_id, 2]
    raise GalleryUpscaleError("原工作流中未找到 VAE 节点，无法执行原模型精修放大。")


def build_refine_workflow(
    source_workflow: dict[str, Any],
    *,
    uploaded_image: str,
    source_width: int,
    source_height: int,
    run_id: str,
    source_relative_path: str,
    denoise: float = DEFAULT_REFINE_DENOISE,
    upscale_model_name: str = "",
    seed: int | None = None,
) -> tuple[dict[str, Any], int, dict[str, Any]]:
    """Transform a compiled Anima/MOSS txt2img graph into a 1.5x native-node img2img refine graph."""
    if not isinstance(source_workflow, dict) or not source_workflow:
        raise GalleryUpscaleError("原图缺少可用的工作流结构，无法执行原模型精修放大。")
    if source_width <= 0 or source_height <= 0:
        raise GalleryUpscaleError("无法识别原图尺寸。")

    workflow = copy.deepcopy(source_workflow)
    sampler_id = next(
        (
            node_id
            for node_id, node in workflow.items()
            if isinstance(node, dict)
            and str(node.get("class_type", "")).casefold() in {"ksampler", "ksampleradvanced"}
            and isinstance(node.get("inputs"), dict)
            and "latent_image" in node["inputs"]
        ),
        None,
    )
    if sampler_id is None:
        raise GalleryUpscaleError("原工作流中未找到 KSampler 节点，无法执行原模型精修放大。")

    vae_ref = _find_vae_ref(workflow)
    save_id = next(
        (
            node_id
            for node_id, node in workflow.items()
            if isinstance(node, dict) and str(node.get("class_type", "")).casefold() == "saveimage"
        ),
        None,
    )
    if save_id is None:
        raise GalleryUpscaleError("原工作流中未找到 SaveImage 节点。")

    # Align to multiples of 16 so both Anima and MOSS (Flux2 VAE) work cleanly.
    target_width = max(64, int(round(source_width * GALLERY_REFINE_SCALE / 16.0)) * 16)
    target_height = max(64, int(round(source_height * GALLERY_REFINE_SCALE / 16.0)) * 16)
    clamped_denoise = round(max(0.15, min(0.75, float(denoise))), 3)
    resolved_seed = (
        int(seed)
        if isinstance(seed, int) and seed >= 0
        else secrets.randbelow(2_147_483_647) + 1
    )

    # Remove the old empty-latent node if it is no longer referenced elsewhere.
    old_latent_ref = workflow[sampler_id]["inputs"].get("latent_image")
    old_latent_id = old_latent_ref[0] if isinstance(old_latent_ref, list) and old_latent_ref else None
    if old_latent_id in workflow:
        old_class = str(workflow[old_latent_id].get("class_type", "")).casefold()
        if old_class in EMPTY_LATENT_TYPES:
            referenced_elsewhere = any(
                other_id != sampler_id
                and isinstance(node, dict)
                and any(
                    isinstance(val, list) and val and val[0] == old_latent_id
                    for val in (node.get("inputs") or {}).values()
                )
                for other_id, node in workflow.items()
            )
            if not referenced_elsewhere:
                workflow.pop(old_latent_id, None)

    load_id = _free_node_id(workflow, "anima_refine_load")
    workflow[load_id] = {"class_type": "LoadImage", "inputs": {"image": uploaded_image}}
    scale_source: list[Any] = [load_id, 0]

    clean_upscale = upscale_model_name.strip()
    if clean_upscale:
        up_loader_id = _free_node_id(workflow, "anima_refine_upscale_loader")
        up_apply_id = _free_node_id(workflow, "anima_refine_upscale")
        workflow[up_loader_id] = {
            "class_type": "UpscaleModelLoader",
            "inputs": {"model_name": clean_upscale},
        }
        workflow[up_apply_id] = {
            "class_type": "ImageUpscaleWithModel",
            "inputs": {"upscale_model": [up_loader_id, 0], "image": [load_id, 0]},
        }
        scale_source = [up_apply_id, 0]

    scale_id = _free_node_id(workflow, "anima_refine_scale")
    workflow[scale_id] = {
        "class_type": "ImageScale",
        "inputs": {
            "image": scale_source,
            "upscale_method": "lanczos",
            "width": target_width,
            "height": target_height,
            "crop": "disabled",
        },
    }

    encode_id = _free_node_id(workflow, "anima_refine_vae_encode")
    workflow[encode_id] = {
        "class_type": "VAEEncode",
        "inputs": {"pixels": [scale_id, 0], "vae": vae_ref},
    }

    sampler_inputs = workflow[sampler_id]["inputs"]
    sampler_inputs["latent_image"] = [encode_id, 0]
    if str(workflow[sampler_id].get("class_type", "")).casefold() == "ksampleradvanced":
        sampler_inputs["noise_seed"] = resolved_seed
        total_steps = int(sampler_inputs.get("steps") or 20)
        sampler_inputs["start_at_step"] = max(0, int(round(total_steps * (1.0 - clamped_denoise))))
        sampler_inputs["end_at_step"] = total_steps
    else:
        sampler_inputs["seed"] = resolved_seed
        sampler_inputs["denoise"] = clamped_denoise

    workflow[save_id]["inputs"]["filename_prefix"] = f"Anima_Refine15x_{run_id[:8]}"

    metadata = {
        "workflow_kind": GALLERY_REFINE_OPERATION,
        "operation": GALLERY_REFINE_OPERATION,
        "scale": GALLERY_REFINE_SCALE,
        "denoise": clamped_denoise,
        "base_width": source_width,
        "base_height": source_height,
        "output_width": target_width,
        "output_height": target_height,
        "source_image": source_relative_path,
        "method": "original_model_img2img_refine",
        "upscale_model": clean_upscale,
        "diffusion_redraw": True,
    }
    return workflow, resolved_seed, metadata


class GalleryRefineManager:
    """Background FIFO worker executing 1.5x original-model refine jobs."""

    def __init__(
        self,
        database: Path,
        output_root: Path,
        *,
        connection_resolver: Callable[[], tuple[RemoteProfile | None, RemoteCredentials]],
        client_factory: Callable[[Any], ComfyUIClient] | None = None,
        tunnel_factory: Callable[[RemoteProfile], Any] | None = None,
        poll_interval: float = 1.5,
    ) -> None:
        self.database = Path(database).expanduser().resolve()
        self.output_root = Path(output_root).expanduser().resolve()
        self.connection_resolver = connection_resolver
        self._client_factory = client_factory
        self._tunnel_factory = tunnel_factory
        self.poll_interval = poll_interval
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._queue: deque[dict[str, Any]] = deque()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._worker = threading.Thread(
            target=self._loop,
            name="anima-gallery-refine",
            daemon=True,
        )
        self._worker.start()

    def shutdown(self, *, timeout: float = 10.0) -> bool:
        self._stop.set()
        self._wake.set()
        if self._worker.is_alive():
            self._worker.join(timeout=timeout)
        return not self._worker.is_alive()

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(job) for job in reversed(list(self._jobs.values()))]

    def get(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            if job_id not in self._jobs:
                raise KeyError(job_id)
            return dict(self._jobs[job_id])

    def cancel(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise KeyError(job_id)
            if job["state"] != "queued":
                raise GalleryUpscaleError("只能取消尚在排队的精修放大任务。")
            job["state"] = "canceled"
            job["message"] = "已取消排队任务"
            self._queue = deque(item for item in self._queue if item["job_id"] != job_id)
            return dict(job)

    def clear_completed(self) -> int:
        with self._lock:
            removable = [
                job_id
                for job_id, job in self._jobs.items()
                if job["state"] in {"completed", "failed", "canceled"}
            ]
            for job_id in removable:
                self._jobs.pop(job_id, None)
            return len(removable)

    def _resolve_source_workflow(
        self,
        source_path: Path,
        asset: dict[str, Any],
        remote: RemoteProfile,
    ) -> tuple[dict[str, Any], PromptJob, str]:
        batch_id = str(asset.get("batch_id") or "")
        model_id = str(asset.get("model_profile") or "")
        positive = str(asset.get("positive_prompt") or "").strip()
        negative = str(asset.get("negative_prompt") or "")
        workflow_id = ""
        workflow: dict[str, Any] | None = None
        source_job: PromptJob | None = None

        if batch_id and not batch_id.startswith("folder:") and self.database.is_file():
            repo = SQLiteRepository(self.database)
            try:
                try:
                    run = repo.get_generation_run(batch_id)
                except KeyError:
                    run = None
            finally:
                repo.close()
            if run is not None:
                workflow_id = str(run.workflow_profile_id or "")
                if isinstance(run.actual_workflow, dict) and run.actual_workflow:
                    workflow = copy.deepcopy(run.actual_workflow)
                raw_job = run.request_json.get("prompt_job") if isinstance(run.request_json, dict) else None
                if isinstance(raw_job, dict):
                    try:
                        source_job = PromptJob.model_validate(raw_job)
                    except Exception:
                        source_job = None

        # Check sidecar workflow_api.json if SQLite didn't have actual_workflow.
        if workflow is None:
            sidecars = []
            if batch_id and not batch_id.startswith("folder:"):
                sidecars.append(self.output_root / META_DIR_NAME / f"{batch_id}.workflow_api.json")
            sidecars.append(source_path.parent / "workflow_api.json")
            for candidate in sidecars:
                if candidate.is_file():
                    try:
                        parsed = json.loads(candidate.read_text(encoding="utf-8"))
                        if isinstance(parsed, dict) and parsed:
                            workflow = parsed
                            break
                    except (OSError, json.JSONDecodeError):
                        pass

        if source_job is None:
            if not positive or not model_id:
                raise GalleryUpscaleError(
                    "该图片缺少原模型与提示词记录，无法使用原模型精修放大；请改用「快速超分 1.5×」。"
                )
            raw_params = asset.get("generation_params") if isinstance(asset.get("generation_params"), dict) else {}
            params = GenerationParams(
                width=int(asset.get("width") or 1024),
                height=int(asset.get("height") or 1024),
                steps=int(raw_params.get("steps") or 28),
                cfg=float(raw_params.get("cfg") or 4.0),
                sampler=str(raw_params.get("sampler") or "euler"),
                scheduler=str(raw_params.get("scheduler") or "normal"),
                batch_size=1,
            )
            source_job = PromptJob(
                project_name=str(asset.get("project") or "画廊精修"),
                positive_prompt=positive,
                negative_prompt=negative,
                model_profile_id=model_id,
                generation_params=params,
            )

        # Fallback: compile packaged baseline workflow for the source model if no recorded graph exists.
        if workflow is None:
            if not source_job.model_profile_id or not source_job.positive_prompt.strip():
                raise GalleryUpscaleError(
                    "该图片缺少原模型工作流记录，无法使用原模型精修放大；请改用「快速超分 1.5×」。"
                )
            profiles = [p for p, _ in catalog(self.database)]
            matched = next(
                (
                    p
                    for p in profiles
                    if p.workflow_kind == "txt2img_basic"
                    and model_matches_workflow(source_job.model_profile_id, p)
                ),
                None,
            )
            if matched is None:
                raise GalleryUpscaleError(
                    f"未找到适配底模 {source_job.model_profile_id} 的精修工作流；请改用「快速超分 1.5×」。"
                )
            workflow_id = matched.id
            if self.database.is_file():
                manager = WorkflowCatalog(self.database)
                saved_mapping = manager._read("workflow_mapping:" + remote.id + ":" + matched.id, {})
                if saved_mapping and saved_mapping.get("fingerprint") == fingerprint(remote):
                    mapping = saved_mapping.get("mapping", {})
                    if mapping:
                        matched = apply_mapping(matched, mapping)
                elif remote.connection_type == "http":
                    from .cloud_model_catalog import CloudModelCatalog
                    snapshot = manager._read("workflow_capabilities:" + remote.id, {})
                    info = snapshot.get("object_info", {}) if isinstance(snapshot, dict) else {}
                    if info:
                        cloud_mapping = CloudModelCatalog(self.database).get_submission_mapping(
                            remote.id,
                            source_job.model_profile_id,
                            matched.id,
                            info,
                        )
                        if cloud_mapping:
                            matched = apply_mapping(matched, cloud_mapping)
            rendered = V3WorkflowCompiler().render(
                source_job,
                matched,
                remote,
                source_job.model_profile_id,
                str(uuid4()),
            )
            workflow = rendered.workflow

        return workflow, source_job, workflow_id or "v3_gallery_refine_1_5x"

    def submit(
        self,
        source_path: Path,
        relative_path: str,
        asset: dict[str, Any],
        *,
        denoise: float = DEFAULT_REFINE_DENOISE,
    ) -> dict[str, Any]:
        remote, credentials = self.connection_resolver()
        if remote is None or not remote.enabled or not remote.connection_ready:
            raise GalleryUpscaleError("当前没有可用的出图连接，请先在设置或工作台连接 ComfyUI。")
        clamped_denoise = round(max(0.15, min(0.75, float(denoise))), 3)
        source_workflow, source_job, workflow_id = self._resolve_source_workflow(source_path, asset, remote)
        width, height = gallery_image_dimensions(
            source_path,
            int(asset.get("width") or 0),
            int(asset.get("height") or 0),
        )
        if width <= 0 or height <= 0:
            raise GalleryUpscaleError("无法读取原图尺寸，无法执行精修放大。")

        job_id = str(uuid4())
        summary = {
            "id": job_id,
            "operation": GALLERY_REFINE_OPERATION,
            "state": "queued",
            "message": f"已加入 1.5× 原模型精修队列（重绘幅度 {clamped_denoise:.2f}）",
            "progress": 0.0,
            "sourceName": source_path.name,
            "sourcePath": relative_path,
            "resultPath": "",
            "error": "",
            "denoise": clamped_denoise,
        }
        task = {
            "job_id": job_id,
            "source_path": source_path,
            "relative_path": relative_path,
            "source_width": width,
            "source_height": height,
            "source_workflow": source_workflow,
            "source_job": source_job,
            "workflow_id": workflow_id,
            "remote": remote,
            "credentials": credentials,
            "denoise": clamped_denoise,
        }
        with self._lock:
            self._jobs[job_id] = summary
            self._queue.append(task)
        self._wake.set()
        return dict(summary)

    def _update(self, job_id: str, **fields: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                job.update(fields)

    def _loop(self) -> None:
        while not self._stop.is_set():
            task = None
            with self._lock:
                if self._queue:
                    task = self._queue.popleft()
            if task is None:
                self._wake.wait(timeout=0.5)
                self._wake.clear()
                continue
            self._execute_task(task)

    def _execute_task(self, task: dict[str, Any]) -> None:
        job_id = task["job_id"]
        remote: RemoteProfile = task["remote"]
        credentials: RemoteCredentials = task["credentials"]
        source_job: PromptJob = task["source_job"].model_copy(deep=True)
        source_job.id = str(uuid4())
        source_job.created_at = source_job.updated_at = utc_now()
        source_job.generation_params.batch_size = 1
        source_job.notes = f"1.5× 原模型精修（denoise={task['denoise']:.2f}），源图：{task['relative_path']}"

        run = GenerationRun(
            prompt_job_id=source_job.id,
            remote_profile_id=remote.id,
            workflow_profile_id=task["workflow_id"],
            request_json={
                "prompt_job": source_job.model_dump(mode="json"),
                "operation": GALLERY_REFINE_OPERATION,
                "source_image": task["relative_path"],
                "denoise": task["denoise"],
            },
        )
        if remote.connection_type == "http":
            run.request_json.setdefault("http_connection", http_connection_snapshot(remote))

        organizer = ResultOrganizer(self.output_root)
        try:
            self._update(job_id, state="connecting", message="正在连接 ComfyUI", progress=0.05)
            tunnel = (
                self._tunnel_factory(remote)
                if self._tunnel_factory is not None
                else connection_factory(remote)
            )
            with tunnel:
                tunnel.open(credentials)
                client = (
                    self._client_factory(tunnel)
                    if self._client_factory is not None
                    else client_for_connection(tunnel, identity_database=self.database)
                )
                verify_run_runtime_identity(client, remote, run)
                self._update(job_id, state="preparing", message="正在上传原图到 ComfyUI", progress=0.12)
                uploaded = client.upload_image(
                    task["source_path"],
                    subfolder="anima_gallery",
                    remote_name=f"refine_{run.id[:8]}_{task['source_path'].name}",
                )
                self._update(job_id, state="preparing", message="正在构建 1.5× 原模型精修工作流", progress=0.16)
                info = client.object_info()
                upscale_model = _pick_upscale_model(info)
                workflow, resolved_seed, metadata = build_refine_workflow(
                    task["source_workflow"],
                    uploaded_image=uploaded,
                    source_width=task["source_width"],
                    source_height=task["source_height"],
                    run_id=run.id,
                    source_relative_path=task["relative_path"],
                    denoise=task["denoise"],
                    upscale_model_name=upscale_model,
                )
                missing_nodes = client.validate_workflow_nodes(workflow)
                if missing_nodes:
                    raise ComfyAPIError(
                        "云端缺少精修工作流节点：" + ", ".join(missing_nodes),
                        code="missing_nodes",
                    )
                invalid_inputs = client.validate_workflow_inputs(workflow)
                if invalid_inputs:
                    raise ComfyAPIError(
                        "云端精修参数预检失败：" + "；".join(invalid_inputs),
                        code="invalid_workflow_inputs",
                        details=invalid_inputs,
                    )
                run.actual_workflow = workflow
                run.request_json["resolved_seed"] = resolved_seed
                run.request_json["render_metadata"] = metadata
                source_job.generation_params.width = metadata["output_width"]
                source_job.generation_params.height = metadata["output_height"]
                source_job.generation_params.seed = resolved_seed
                run.request_json["prompt_job"] = source_job.model_dump(mode="json")

                run.remote_prompt_id = client.submit(workflow, run.client_id, str(uuid4()))
                self._update(job_id, state="queued", message="已提交到 ComfyUI 队列", progress=0.22)

                history = client.wait_for_completion(
                    run.remote_prompt_id,
                    on_state=lambda st, msg: self._update(
                        job_id,
                        state=st,
                        message=msg,
                        progress=0.45 if st == "running" else 0.25,
                    ),
                    poll_interval=self.poll_interval,
                )
                remote_artifacts = client.list_output_artifacts(history)
                if not remote_artifacts:
                    raise ComfyAPIError("原模型精修完成，但没有发现图片输出。", code="no_outputs")
                self._update(job_id, state="downloading", message="正在下载精修放大结果", progress=0.84)
                artifacts: list[GenerationArtifact] = []
                for index, remote_artifact in enumerate(remote_artifacts, 1):
                    content, mime_type = client.download_artifact(remote_artifact)
                    artifacts.append(
                        organizer.save_artifact(source_job, run, remote_artifact, content, index, mime_type)
                    )
                run.update_state(GenerationRunState.COMPLETED, "1.5× 原模型精修完成", 1.0)
                organizer.write_sidecars(source_job, run, artifacts)

                repo = SQLiteRepository(self.database)
                try:
                    repo.save_job(source_job)
                    repo.save_generation_run(run)
                    for artifact in artifacts:
                        repo.save_generation_artifact(artifact)
                finally:
                    repo.close()

                result_path = ""
                if artifacts:
                    try:
                        result_path = (
                            Path(artifacts[0].local_path)
                            .resolve()
                            .relative_to(self.output_root)
                            .as_posix()
                        )
                    except ValueError:
                        result_path = ""
                self._update(
                    job_id,
                    state="completed",
                    message=f"1.5× 原模型精修完成（denoise {task['denoise']:.2f}），结果已加入画廊",
                    progress=1.0,
                    resultPath=result_path,
                )
        except Exception as exc:
            message = str(exc) or "1.5× 原模型精修失败"
            run.error_code = getattr(exc, "code", type(exc).__name__)
            run.error_message = message
            run.update_state(GenerationRunState.FAILED, message, run.progress)
            self._update(job_id, state="failed", message=message, error=message)
