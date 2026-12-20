from __future__ import annotations

import json
import threading
import time
from io import BytesIO
from pathlib import Path

from PIL import Image

from anima_prompt_studio.domain.execution_models import (
    EnvironmentReport,
    GenerationRun,
    GenerationRunState,
    RemoteArtifact,
    RemoteCredentials,
    RemoteProfile,
    WorkflowProfile,
)
from anima_prompt_studio.domain.models import GenerationParams, PromptJob
from anima_prompt_studio_v3.remote.comfy_client import ComfyAPIError
from anima_prompt_studio_v3.remote.connections import (
    HttpComfyConnection,
    client_for_connection,
    http_connection_snapshot,
    verify_run_runtime_identity,
)
from anima_prompt_studio_v3.remote.execution_coordinator import RemoteExecutionCoordinator
from anima_prompt_studio_v3.remote.result_organizer import ResultOrganizer
from anima_prompt_studio_v3.runtime.generation import PreparedGeneration
from anima_prompt_studio_v3.runtime.generation_queue import GenerationQueueService, GenerationTarget


def _png_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (32, 32), "teal").save(buf, "PNG")
    return buf.getvalue()


def _remote_profile() -> RemoteProfile:
    return RemoteProfile(
        id="remote-pipe-1",
        display_name="Pipe GPU",
        ssh_host="127.0.0.1",
        ssh_user="root",
        known_host_fingerprint="SHA256:test",
    )


def _workflow_profile() -> WorkflowProfile:
    return WorkflowProfile(
        id="anima_base_api_v1",
        display_name="Base",
        workflow_kind="txt2img_basic",
        compatible_model_profiles=["anima_base_v1"],
        api_workflow={
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "anima.safetensors"}},
            "6": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
            "7": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
            "8": {"class_type": "KSampler", "inputs": {"seed": 1, "steps": 20, "cfg": 4.0, "sampler_name": "euler", "scheduler": "simple"}},
            "9": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "height": 512, "batch_size": 1}},
            "10": {"class_type": "SaveImage", "inputs": {"filename_prefix": "Anima"}},
        },
        bindings={
            "checkpoint": {"node_id": "1", "input_name": "unet_name"},
            "positive_prompt": {"node_id": "6", "input_name": "text"},
            "negative_prompt": {"node_id": "7", "input_name": "text"},
            "seed": {"node_id": "8", "input_name": "seed"},
            "steps": {"node_id": "8", "input_name": "steps"},
            "cfg": {"node_id": "8", "input_name": "cfg"},
            "sampler": {"node_id": "8", "input_name": "sampler_name"},
            "scheduler": {"node_id": "8", "input_name": "scheduler"},
            "width": {"node_id": "9", "input_name": "width"},
            "height": {"node_id": "9", "input_name": "height"},
            "batch_size": {"node_id": "9", "input_name": "batch_size"},
            "filename_prefix": {"node_id": "10", "input_name": "filename_prefix"},
        },
    )


def _prepared_job(tag: str) -> PreparedGeneration:
    job = PromptJob(
        project_name=f"pipe-{tag}",
        model_profile_id="anima_base_v1",
        positive_prompt=f"1girl, {tag}",
        negative_prompt="lowres",
        generation_params=GenerationParams(width=512, height=512, steps=20, cfg=4.0, seed=1, batch_size=1),
    )
    return PreparedGeneration(job=job, checkpoint_logical_name="anima.safetensors")


class _FakeTunnel:
    def __init__(self, _profile, **_kwargs):
        self.base_url = "http://127.0.0.1:8188"

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def open(self, _credentials=None):
        return self


class _PipelinedFakeComfy:
    """Simulates a ComfyUI server that accepts FIFO prompts and gates completion per prompt."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.submitted_order: list[str] = []
        self.canceled_prompts: list[str] = []
        self.events: dict[int, threading.Event] = {}
        self.submit_signals: dict[int, threading.Event] = {1: threading.Event(), 2: threading.Event(), 3: threading.Event()}
        self._png = _png_bytes()

    def make_client(self, _url: str):
        server = self

        class _Client:
            def validate_environment(self):
                return EnvironmentReport(comfyui_version="0.42", queue_running=0, queue_pending=0, devices=["cuda:0"])

            def validate_workflow_nodes(self, _workflow):
                return []

            def validate_workflow_inputs(self, _workflow):
                return []

            def submit(self, _workflow, _client_id, prompt_id):
                with server._lock:
                    server.submitted_order.append(prompt_id)
                    idx = len(server.submitted_order)
                    server.events.setdefault(idx, threading.Event())
                    sig = server.submit_signals.get(idx)
                if sig:
                    sig.set()
                return prompt_id

            def wait_for_completion(self, prompt_id, *, on_state=None, is_cancelled=None, **_kwargs):
                with server._lock:
                    idx = server.submitted_order.index(prompt_id) + 1
                    gate = server.events[idx]
                if on_state:
                    on_state("running" if idx == 1 else "queued", "云端正在执行" if idx == 1 else "已进入云端队列")
                while not gate.is_set():
                    if is_cancelled and is_cancelled():
                        with server._lock:
                            server.canceled_prompts.append(prompt_id)
                        raise ComfyAPIError("排队任务已取消。", code="canceled")
                    time.sleep(0.01)
                if on_state:
                    on_state("completed", "云端生图完成")
                return {"outputs": {"10": {"images": [{"filename": f"img_{idx}.png", "subfolder": "", "type": "output"}]}}}

            def list_output_artifacts(self, history):
                imgs = history["outputs"]["10"]["images"]
                return [RemoteArtifact(node_id="10", filename=imgs[0]["filename"])]

            def download_artifact(self, _artifact):
                return server._png, "image/png"

        return _Client()


def _wait_state(queue: GenerationQueueService, run_id: str, expected: GenerationRunState, timeout: float = 3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        run = queue.get(run_id)
        if run.state == expected:
            return run
        time.sleep(0.02)
    raise AssertionError(f"Run {run_id} stayed in {queue.get(run_id).state}, expected {expected}")


def test_generation_queue_2_slot_lookahead_prefetches_second_while_keeping_third_local(tmp_path: Path) -> None:
    server = _PipelinedFakeComfy()
    remote = _remote_profile()
    wf = _workflow_profile()

    def resolve(_remote_id: str, _workflow_id: str) -> GenerationTarget:
        return GenerationTarget(remote_profile=remote, workflow_profile=wf, credentials=RemoteCredentials(), output_root=tmp_path)

    def coordinator_factory(output_root: Path, on_update):
        return RemoteExecutionCoordinator(
            organizer=ResultOrganizer(output_root),
            tunnel_factory=_FakeTunnel,
            client_factory=server.make_client,
            on_update=on_update,
            poll_interval=0.01,
        )

    queue = GenerationQueueService(resolve, coordinator_factory=coordinator_factory, max_pending=5, max_in_flight=2)
    try:
        r1 = queue.submit(_prepared_job("one"), remote_profile_id=remote.id, workflow_profile_id=wf.id, idempotency_key="p1")
        r2 = queue.submit(_prepared_job("two"), remote_profile_id=remote.id, workflow_profile_id=wf.id, idempotency_key="p2")
        r3 = queue.submit(_prepared_job("three"), remote_profile_id=remote.id, workflow_profile_id=wf.id, idempotency_key="p3")

        # Run 1 AND prefetched Run 2 must both reach ComfyUI while Run 1 is still running!
        assert server.submit_signals[1].wait(2.0)
        assert server.submit_signals[2].wait(2.0)
        time.sleep(0.05)
        # Run 3 must NOT be submitted yet because Lookahead=1 caps in-flight to 2
        assert not server.submit_signals[3].is_set()
        assert queue.get(r3.id).state == GenerationRunState.DRAFT

        # Release Run 1 -> Run 3 immediately prefetches while Run 2 is still running
        server.events[1].set()
        _wait_state(queue, r1.id, GenerationRunState.COMPLETED)
        assert server.submit_signals[3].wait(2.0)

        # Release Run 2 and Run 3
        server.events[2].set()
        server.events[3].set()
        _wait_state(queue, r2.id, GenerationRunState.COMPLETED)
        _wait_state(queue, r3.id, GenerationRunState.COMPLETED)
        assert len(server.submitted_order) == 3
    finally:
        for ev in server.events.values():
            ev.set()
        queue.shutdown(timeout=3.0)


def test_cancel_prefetched_queued_run_does_not_interrupt_running_run(tmp_path: Path) -> None:
    server = _PipelinedFakeComfy()
    remote = _remote_profile()
    wf = _workflow_profile()

    def resolve(_remote_id: str, _workflow_id: str) -> GenerationTarget:
        return GenerationTarget(remote_profile=remote, workflow_profile=wf, credentials=RemoteCredentials(), output_root=tmp_path)

    def coordinator_factory(output_root: Path, on_update):
        return RemoteExecutionCoordinator(
            organizer=ResultOrganizer(output_root),
            tunnel_factory=_FakeTunnel,
            client_factory=server.make_client,
            on_update=on_update,
            poll_interval=0.01,
        )

    queue = GenerationQueueService(resolve, coordinator_factory=coordinator_factory, max_pending=5, max_in_flight=2)
    try:
        r1 = queue.submit(_prepared_job("one"), remote_profile_id=remote.id, workflow_profile_id=wf.id, idempotency_key="c1")
        r2 = queue.submit(_prepared_job("two"), remote_profile_id=remote.id, workflow_profile_id=wf.id, idempotency_key="c2")

        assert server.submit_signals[1].wait(2.0)
        assert server.submit_signals[2].wait(2.0)
        _wait_state(queue, r1.id, GenerationRunState.RUNNING)
        _wait_state(queue, r2.id, GenerationRunState.QUEUED)

        assert "cancel_queued" in queue.available_actions(r2.id)
        queue.cancel_queued(r2.id)
        _wait_state(queue, r2.id, GenerationRunState.CANCELED)
        assert len(server.canceled_prompts) == 1

        # Run 1 still completes cleanly
        server.events[1].set()
        _wait_state(queue, r1.id, GenerationRunState.COMPLETED)
    finally:
        for ev in server.events.values():
            ev.set()
        queue.shutdown(timeout=3.0)


def test_verify_run_runtime_identity_deduplicates_immediate_submit_info_call() -> None:
    class _Resp:
        status_code = 200
        headers = {}

        def __init__(self, data):
            self.content = json.dumps(data).encode()

        def json(self):
            return json.loads(self.content)

        def iter_content(self, chunk_size):
            yield self.content

        def close(self):
            pass

        def raise_for_status(self):
            pass

    class _Session:
        def __init__(self):
            self.calls: list[str] = []

        def get(self, url, **_kwargs):
            self.calls.append(url)
            return _Resp({"runtime_id": "rt-1"})

        def post(self, url, **_kwargs):
            self.calls.append(url)
            return _Resp({"prompt_id": "p-1"})

    remote = RemoteProfile(
        connection_type="http",
        http_base_url="https://example.test",
        http_session_id="sess-1",
        http_runtime_id="rt-1",
        http_gateway=True,
        ssh_host="",
        ssh_user="",
    )
    run = GenerationRun(
        prompt_job_id="job-1",
        remote_profile_id=remote.id,
        workflow_profile_id="wf-1",
        request_json={"http_connection": http_connection_snapshot(remote)},
    )
    session = _Session()
    client = client_for_connection(HttpComfyConnection(remote), session=session)

    # First submit right after verify_run_runtime_identity reuses the one-shot receipt (only 1 /_moss/info)
    verify_run_runtime_identity(client, remote, run)
    client.submit({}, "c", "p-1")
    assert session.calls == ["https://example.test/_moss/info", "https://example.test/prompt"]

    # Second submit without a fresh verify_run_runtime_identity MUST verify /_moss/info again
    client.submit({}, "c", "p-2")
    assert session.calls == [
        "https://example.test/_moss/info",
        "https://example.test/prompt",
        "https://example.test/_moss/info",
        "https://example.test/prompt",
    ]
