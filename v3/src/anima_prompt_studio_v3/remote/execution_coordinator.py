from __future__ import annotations

import threading
import time
from contextlib import contextmanager, ExitStack
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from anima_prompt_studio.domain.execution_models import (
    GenerationArtifact,
    GenerationRun,
    GenerationRunState,
    RemoteCredentials,
    RemoteProfile,
    SUPPORTED_GENERATION_WORKFLOW_KINDS,
    WorkflowProfile,
)
from anima_prompt_studio.domain.models import PromptJob
from anima_prompt_studio_v3.remote.comfy_client import ComfyAPIError, ComfyUIClient
from anima_prompt_studio_v3.remote.result_organizer import ResultOrganizer
from anima_prompt_studio_v3.remote.ssh_tunnel import SshTunnel
from anima_prompt_studio_v3.remote.local_connection import LocalComfyConnection
from anima_prompt_studio_v3.remote.connections import connection_factory, client_for_connection, http_connection_snapshot, validate_http_session, verify_run_runtime_identity
from anima_prompt_studio_v3.core.workflow_compiler import V3WorkflowCompiler
from .preparation_budget import DirectPreparationBudget


@dataclass
class ExecutionResult:
    run: GenerationRun
    artifacts: list[GenerationArtifact]


class RemoteExecutionError(RuntimeError):
    def __init__(self, message: str, run: GenerationRun) -> None:
        super().__init__(message)
        self.run = run


class RemoteExecutionCoordinator:
    def __init__(
        self,
        *,
        organizer: ResultOrganizer | None = None,
        renderer: V3WorkflowCompiler | None = None,
        tunnel_factory: Callable[[RemoteProfile], object] = SshTunnel,
        client_factory: Callable[[str], ComfyUIClient] = ComfyUIClient,
        on_update: Callable[[GenerationRun], None] | None = None,
        poll_interval: float = 0.7,
        identity_database: Path | None = None,
    ) -> None:
        self.organizer = organizer or ResultOrganizer()
        self.renderer = renderer or V3WorkflowCompiler()
        self.tunnel_factory = tunnel_factory
        self.client_factory = client_factory
        self.on_update = on_update
        self.poll_interval = poll_interval
        self.identity_database = identity_database
        self._cancel = threading.Event()
        self._active_client: ComfyUIClient | None = None
        self._active_prompt_id = ""
        self._submit_gate: threading.Lock | None = None

    def set_submit_gate(self, gate: threading.Lock | None) -> None:
        self._submit_gate = gate

    def cancel(self) -> None:
        self._cancel.set()

    def execute(
        self,
        job: PromptJob,
        remote_profile: RemoteProfile,
        workflow_profile: WorkflowProfile,
        checkpoint_logical_name: str,
        credentials: RemoteCredentials | None = None,
        *,
        run: GenerationRun | None = None,
    ) -> ExecutionResult:
        if run is None:
            run = GenerationRun(
                prompt_job_id=job.id,
                remote_profile_id=remote_profile.id,
                workflow_profile_id=workflow_profile.id,
                request_json={"prompt_job": job.model_dump(mode="json")},
            )
        else:
            if run.state != GenerationRunState.DRAFT:
                raise ValueError("只能使用 draft 状态的预创建任务开始执行。")
            if (
                run.prompt_job_id != job.id
                or run.remote_profile_id != remote_profile.id
                or run.workflow_profile_id != workflow_profile.id
            ):
                raise ValueError("预创建任务与本次生成快照不一致。")
            run.request_json = dict(run.request_json)
            run.request_json["prompt_job"] = job.model_dump(mode="json")
        if remote_profile.connection_type == "http":
            run.request_json.setdefault("http_connection", http_connection_snapshot(remote_profile))
            try:
                validate_http_session(run, remote_profile)
            except ValueError as exc:
                raise RemoteExecutionError(str(exc), run) from None
        return self._run(job, run, remote_profile, workflow_profile, checkpoint_logical_name, credentials, resume=False)

    def resume(
        self,
        run: GenerationRun,
        remote_profile: RemoteProfile,
        workflow_profile: WorkflowProfile,
        credentials: RemoteCredentials | None = None,
    ) -> ExecutionResult:
        try:
            validate_http_session(run, remote_profile)
        except ValueError as exc:
            raise RemoteExecutionError(str(exc), run) from None
        if not run.remote_prompt_id:
            raise RemoteExecutionError("任务尚未提交到 ComfyUI，无法恢复。", run)
        raw_job = run.request_json.get("prompt_job")
        if not isinstance(raw_job, dict):
            raise RemoteExecutionError("任务缺少 PromptJob 快照，无法恢复。", run)
        job = PromptJob.model_validate(raw_job)
        return self._run(job, run, remote_profile, workflow_profile, "", credentials, resume=True)

    def _run(
        self,
        job: PromptJob,
        run: GenerationRun,
        remote_profile: RemoteProfile,
        workflow_profile: WorkflowProfile,
        checkpoint_logical_name: str,
        credentials: RemoteCredentials | None,
        *,
        resume: bool,
    ) -> ExecutionResult:
        artifacts: list[GenerationArtifact] = []
        preparation_started = time.monotonic()
        timing = {}
        run.request_json.setdefault("execution_timings", []).append(timing)
        preparation_scope = ExitStack()
        submit_scope = ExitStack()
        try:
            if not resume and self._submit_gate is not None:
                submit_scope.enter_context(self._submit_gate)
                if self._cancel.is_set():
                    raise ComfyAPIError("排队任务已取消。", code="canceled")
            budget = preparation_scope.enter_context(DirectPreparationBudget()) if (
                not resume and run.request_json.get("preparation_policy") == "direct-fast-v1") else None
            self._update(run, GenerationRunState.CONNECTING, "正在连接 ComfyUI", 0.05)
            options = ({"connect_timeout": min(5.0, budget.check()), "deadline": budget.deadline, "max_attempts": 1}
                       if budget else {})
            tunnel = connection_factory(remote_profile, ssh_factory=self.tunnel_factory, **options)
            with tunnel:
                with self._timed(timing, "local_open" if remote_profile.connection_type == "local" else "ssh_open"):
                    tunnel.open(credentials or RemoteCredentials())
                client = client_for_connection(tunnel, self.client_factory, identity_database=self.identity_database)
                verify_run_runtime_identity(client, remote_profile, run)
                self._active_client = client
                cached_info = None if resume else self._cached_object_info(remote_profile)
                if cached_info is not None:
                    client._object_info_cache = cached_info
                    client._preflight_cached = True
                    timing["environment_ms"] = 0.0
                else:
                    self._update(run, GenerationRunState.CONNECTING, "正在检查 ComfyUI 环境", 0.09)
                    with self._timed(timing, "environment"):
                        client.validate_environment()

                if not resume:
                    self._update(run, GenerationRunState.PREPARING, "正在准备 ComfyUI 工作流", 0.12)
                    with self._timed(timing, "compile"):
                        rendered = self.renderer.render(
                            job,
                            workflow_profile,
                            remote_profile,
                            checkpoint_logical_name,
                            run.id,
                        )
                    self._update(run, GenerationRunState.PREPARING, "正在读取并检查 ComfyUI 节点", 0.14)
                    with self._timed(timing, "node_validation"):
                        missing_nodes = client.validate_workflow_nodes(rendered.workflow)
                    if missing_nodes:
                        raise ComfyAPIError(
                            "云端缺少工作流节点：" + ", ".join(missing_nodes),
                            code="missing_nodes",
                        )
                    input_validator = getattr(client, "validate_workflow_inputs", None)
                    self._update(run, GenerationRunState.PREPARING, "正在校验模型文件与采样参数", 0.16)
                    with self._timed(timing, "input_validation"):
                        invalid_inputs = input_validator(rendered.workflow) if callable(input_validator) else []
                    if invalid_inputs:
                        raise ComfyAPIError(
                            "云端工作流参数预检失败：" + "；".join(invalid_inputs),
                            code="invalid_workflow_inputs",
                            details=invalid_inputs,
                        )
                    run.actual_workflow = rendered.workflow
                    run.request_json["resolved_seed"] = rendered.resolved_seed
                    run.request_json["checkpoint_name"] = rendered.checkpoint_name
                    run.request_json["render_metadata"] = rendered.metadata
                    requested_prompt_id = str(uuid4())
                    if budget:
                        budget.check()
                    if run.request_json.get("submission_id"):
                        run.request_json["submission_attempted"] = True
                        self._update(run, GenerationRunState.PREPARING, "正在提交远端，请勿重复生成", run.progress)
                    with self._timed(timing, "submit"):
                        run.remote_prompt_id = client.submit(rendered.workflow, run.client_id, requested_prompt_id)
                    # Remote acceptance ends this budget; generation and downloads retain normal timeouts.
                    preparation_scope.close()
                    timing["prepare_total_ms"] = round((time.monotonic() - preparation_started) * 1000, 3)
                    self._active_prompt_id = run.remote_prompt_id
                    self._update(run, GenerationRunState.QUEUED, "已提交到 ComfyUI 队列", 0.2)
                    submit_scope.close()
                else:
                    self._active_prompt_id = run.remote_prompt_id
                    self._update(run, GenerationRunState.QUEUED, "正在恢复云端任务", max(run.progress, 0.2))

                history = client.wait_for_completion(
                    run.remote_prompt_id,
                    on_state=lambda state, message: self._remote_state(run, state, message),
                    is_cancelled=self._cancel.is_set,
                    poll_interval=self.poll_interval,
                )
                remote_artifacts = client.list_output_artifacts(history)
                if not remote_artifacts:
                    raise ComfyAPIError("ComfyUI 任务完成，但没有发现图片输出。", code="no_outputs")
                expected_images = job.generation_params.batch_size
                if (
                    workflow_profile.workflow_kind in SUPPORTED_GENERATION_WORKFLOW_KINDS
                    and len(remote_artifacts) < expected_images
                ):
                    raise ComfyAPIError(
                        f"批量任务请求 {expected_images} 张，但 ComfyUI 只返回了 "
                        f"{len(remote_artifacts)} 张；任务不会被误标为完整成功。",
                        code="incomplete_batch",
                    )
                if len(remote_artifacts) > 1 and hasattr(client, "download_artifacts"):
                    self._update(
                        run,
                        GenerationRunState.DOWNLOADING,
                        f"正在并发下载 {len(remote_artifacts)} 张生成结果",
                        0.82,
                    )
                    downloaded = client.download_artifacts(remote_artifacts, max_workers=3)
                    for index, (remote_artifact, (content, mime_type)) in enumerate(
                        zip(remote_artifacts, downloaded), 1
                    ):
                        artifacts.append(
                            self.organizer.save_artifact(job, run, remote_artifact, content, index, mime_type)
                        )
                        self._update(
                            run,
                            GenerationRunState.DOWNLOADING,
                            f"正在保存生成结果 {index}/{len(remote_artifacts)}",
                            0.82 + 0.16 * index / len(remote_artifacts),
                        )
                else:
                    self._update(run, GenerationRunState.DOWNLOADING, "正在下载生成结果", 0.82)
                    for index, remote_artifact in enumerate(remote_artifacts, 1):
                        content, mime_type = client.download_artifact(remote_artifact)
                        artifacts.append(
                            self.organizer.save_artifact(job, run, remote_artifact, content, index, mime_type)
                        )
                        self._update(
                            run,
                            GenerationRunState.DOWNLOADING,
                            f"正在下载生成结果 {index}/{len(remote_artifacts)}",
                            0.82 + 0.16 * index / len(remote_artifacts),
                        )
                run.update_state(GenerationRunState.COMPLETED, f"已下载 {len(artifacts)} 个文件", 1.0)
                self.organizer.write_sidecars(job, run, artifacts)
                if self.on_update:
                    self.on_update(run.model_copy(deep=True))
                return ExecutionResult(run=run, artifacts=artifacts)
        except ComfyAPIError as exc:
            if exc.code == "canceled":
                state = GenerationRunState.CANCELED
            elif exc.code == "remote_missing":
                state = GenerationRunState.REMOTE_MISSING
            elif exc.code == "running_cancel_unsupported":
                state = GenerationRunState.RUNNING
            else:
                state = GenerationRunState.FAILED
            run.error_code = exc.code
            run.error_message = str(exc)
            self._update(run, state, str(exc), run.progress)
            raise RemoteExecutionError(str(exc), run) from exc
        except Exception as exc:
            run.error_code = type(exc).__name__
            run.error_message = str(exc)
            self._update(run, GenerationRunState.FAILED, str(exc), run.progress)
            raise RemoteExecutionError(str(exc), run) from exc
        finally:
            submit_scope.close()
            preparation_scope.close()
            self._active_client = None
            self._active_prompt_id = ""

    def _cached_object_info(self, remote_profile: RemoteProfile) -> dict | None:
        """Reuse fresh workflow capability cache to skip redundant preflight round-trips."""
        if self.identity_database is None:
            return None
        try:
            from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository
            from anima_prompt_studio_v3.runtime.workflow_catalog import fingerprint

            repo = SQLiteRepository(self.identity_database)
            try:
                snapshot = repo.get_setting(f"workflow_capabilities:{remote_profile.id}", {})
                epoch = repo.get_setting(f"environment_epoch:{remote_profile.id}", 0)
            finally:
                repo.close()
            if not isinstance(snapshot, dict) or snapshot.get("error"):
                return None
            if snapshot.get("fingerprint") != fingerprint(remote_profile):
                return None
            if snapshot.get("environment_epoch") != epoch:
                return None
            checked_at = snapshot.get("checked_at", 0)
            if not isinstance(checked_at, (int, float)) or not (0 <= time.time() - checked_at <= 900):
                return None
            object_info = snapshot.get("object_info")
            if isinstance(object_info, dict) and object_info:
                return object_info
        except Exception:
            return None
        return None

    @staticmethod
    @contextmanager
    def _timed(timing: dict, stage: str):
        started = time.monotonic()
        try:
            yield
        finally:
            timing[stage + "_ms"] = round((time.monotonic() - started) * 1000, 3)

    def _remote_state(self, run: GenerationRun, state: str, message: str) -> None:
        if state == "running":
            self._update(run, GenerationRunState.RUNNING, message, max(run.progress, 0.35))
        elif state == "queued" and run.state != GenerationRunState.RUNNING:
            self._update(run, GenerationRunState.QUEUED, message, max(run.progress, 0.2))

    def _update(
        self,
        run: GenerationRun,
        state: GenerationRunState,
        message: str,
        progress: float,
    ) -> None:
        run.update_state(state, message, progress)
        if self.on_update:
            self.on_update(run.model_copy(deep=True))
