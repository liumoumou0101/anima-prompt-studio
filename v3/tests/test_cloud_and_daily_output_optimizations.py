from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import requests

from anima_prompt_studio.domain.execution_models import (
    GenerationRun,
    GenerationRunState,
    RemoteArtifact,
    RemoteCredentials,
    RemoteProfile,
    WorkflowProfile,
)
from anima_prompt_studio.domain.models import PromptJob
from anima_prompt_studio_v3.adapters.v2.gallery import V2GalleryReadService
from anima_prompt_studio_v3.remote.comfy_client import ComfyUIClient
from anima_prompt_studio_v3.remote.execution_coordinator import RemoteExecutionCoordinator
from anima_prompt_studio_v3.remote.result_organizer import META_DIR_NAME, ResultOrganizer
from anima_prompt_studio_v3.remote.ssh_tunnel import SshTunnel
from anima_prompt_studio_v3.runtime.environment_probe import EnvironmentProbe
from anima_prompt_studio_v3.runtime.workflow_catalog import fingerprint
from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository


def _png_bytes(tag: bytes = b"A") -> bytes:
    return (
        b"\x89PNG\r\n\x1a\n"
        b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
        b"\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0"
        b"\x00\x00\x00\x00IEND\xaeB`\x82"
        + tag
    )


def _http_profile(runtime_id: str = "rt-1") -> RemoteProfile:
    return RemoteProfile(
        id="http-opt",
        display_name="HTTP Gateway",
        connection_type="http",
        ssh_host="",
        ssh_user="",
        http_base_url="https://gateway.example",
        http_session_id="sess-opt",
        http_gateway=True,
        http_runtime_id=runtime_id,
    )


def _workflow_profile() -> WorkflowProfile:
    return WorkflowProfile(
        id="wf-opt",
        display_name="Basic",
        workflow_kind="txt2img_basic",
        compatible_model_profiles=["anima_turbo_v1"],
        bindings={
            "positive_prompt": {"node_id": "6", "input_name": "text"},
            "negative_prompt": {"node_id": "7", "input_name": "text"},
            "seed": {"node_id": "3", "input_name": "seed"},
            "steps": {"node_id": "3", "input_name": "steps"},
            "cfg": {"node_id": "3", "input_name": "cfg"},
            "sampler": {"node_id": "3", "input_name": "sampler_name"},
            "scheduler": {"node_id": "3", "input_name": "scheduler"},
            "checkpoint": {"node_id": "4", "input_name": "unet_name"},
            "width": {"node_id": "5", "input_name": "width"},
            "height": {"node_id": "5", "input_name": "height"},
            "batch_size": {"node_id": "5", "input_name": "batch_size"},
            "filename_prefix": {"node_id": "8", "input_name": "filename_prefix"},
        },
        api_workflow={
            "3": {
                "class_type": "KSampler",
                "inputs": {
                    "seed": 1,
                    "steps": 20,
                    "cfg": 4.0,
                    "sampler_name": "euler",
                    "scheduler": "normal",
                },
            },
            "4": {"class_type": "UNETLoader", "inputs": {"unet_name": "a.safetensors"}},
            "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 1024, "height": 1024, "batch_size": 1}},
            "6": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
            "7": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
            "8": {"class_type": "SaveImage", "inputs": {"filename_prefix": "Anima"}},
        },
    )


def test_comfy_client_caches_read_identity_but_always_verifies_before_post():
    calls: list[tuple[str, str]] = []

    class FakeSession:
        def _resp(self, payload: dict) -> requests.Response:
            r = requests.Response()
            r.status_code = 200
            r._content = json.dumps(payload).encode("utf-8")
            r._content_consumed = True
            return r

        def get(self, url, **options):
            path = urlsplit(url).path
            calls.append(("GET", path))
            if path == "/_moss/info":
                return self._resp({"runtime_id": "rt-1"})
            if path.startswith("/history/"):
                return self._resp({})
            return self._resp({"queue_running": [], "queue_pending": []})

        def post(self, url, **options):
            path = urlsplit(url).path
            calls.append(("POST", path))
            return self._resp({"prompt_id": "p-1"})

    client = ComfyUIClient("https://gateway.example", session=FakeSession())
    client._runtime_profile = _http_profile("rt-1")

    client.get_queue()
    client.get_history_entry("p-1")
    client.get_queue()
    assert [c for c in calls if c[1] == "/_moss/info"] == [("GET", "/_moss/info")]

    client.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "cid", "p-1")
    assert [c for c in calls if c[1] == "/_moss/info"] == [("GET", "/_moss/info"), ("GET", "/_moss/info")]
    assert calls[-2:] == [("GET", "/_moss/info"), ("POST", "/prompt")]


def test_environment_probe_caches_strong_http_gateway_for_180_seconds(tmp_path):
    database = tmp_path / "runtime.db"
    profile = _http_profile("rt-http-1")
    repo = SQLiteRepository(database)
    try:
        repo.save_remote_profile(profile)
    finally:
        repo.close()

    now = [1000.0]
    opens: list[str] = []

    class FakeHttpConn:
        base_url = profile.http_base_url
        api_key = "secret-key"

        def open(self, credentials):
            opens.append("open")
            return self

        def close(self):
            pass

    class FakeClient(ComfyUIClient):
        def _get_json(self, path: str):
            if path == "/system_stats":
                return {"devices": [{"name": "RTX 4090"}]}
            if path == "/object_info":
                return {"SaveImage": {"input": {"required": {}}}}
            return {}

        def read_bounded(self, path: str, *, maximum: int = 1024 * 1024):
            assert path == "/_moss/info"
            return json.dumps({"runtime_id": "rt-http-1"}).encode("utf-8")

    probe = EnvironmentProbe(
        database,
        wall_clock=lambda: now[0],
        transport_factory=lambda _p, **_opts: FakeHttpConn(),
        client_factory=lambda url, **kw: FakeClient(url, **kw),
    )
    candidate = {"profile": profile, "signature": "sig-http-1"}
    try:
        first = asyncio.run(probe(candidate, probe.clock() + 5, 0))
        assert first.connection_state == "online"
        assert first.identity_strength == "strong"
        assert len(opens) == 1

        now[0] += 120.0
        second = asyncio.run(probe(candidate, probe.clock() + 5, 0))
        assert second.connection_state == "online"
        assert len(opens) == 1

        now[0] += 70.0
        third = asyncio.run(probe(candidate, probe.clock() + 5, 0))
        assert third.connection_state == "online"
        assert len(opens) == 2
    finally:
        probe.close()


def test_ssh_tunnel_skips_probe_fingerprint_when_fingerprint_saved(monkeypatch):
    profile = RemoteProfile(
        id="ssh-opt",
        connection_type="ssh",
        ssh_host="example.invalid",
        ssh_port=22,
        ssh_user="root",
        known_host_fingerprint="SHA256:expectedfingerprint",
    )
    tunnel = SshTunnel(profile, max_attempts=1)
    monkeypatch.setattr(
        tunnel,
        "probe_fingerprint",
        lambda: pytest.fail("Should not perform a second SSH handshake when fingerprint is already saved"),
    )

    connect_calls: list[dict] = []
    policies: list[object] = []

    class FakeTransport:
        def is_active(self):
            return True

    class FakeHostKeys:
        def __init__(self):
            self.cleared = False

        def clear(self):
            self.cleared = True

    fake_host_keys = FakeHostKeys()

    class FakeSSHClient:
        def get_host_keys(self):
            return fake_host_keys

        def set_missing_host_key_policy(self, policy):
            policies.append(policy)

        def connect(self, **kwargs):
            connect_calls.append(kwargs)

        def get_transport(self):
            return FakeTransport()

        def close(self):
            pass

    class FakeParamiko:
        AuthenticationException = RuntimeError
        SSHException = RuntimeError
        SSHClient = FakeSSHClient

    monkeypatch.setattr(SshTunnel, "_paramiko", staticmethod(lambda: FakeParamiko))
    try:
        tunnel.open(RemoteCredentials())
        assert len(connect_calls) == 1
        assert fake_host_keys.cleared is True
        assert len(policies) == 1 and getattr(policies[0], "expected", None) == "SHA256:expectedfingerprint"
    finally:
        tunnel.close()


def test_execution_coordinator_reuses_cached_capabilities_and_skips_environment_preflight(tmp_path):
    database = tmp_path / "runtime.db"
    profile = RemoteProfile(
        id="local-opt",
        connection_type="local",
        ssh_host="",
        ssh_user="",
        comfy_host="127.0.0.1",
        comfy_port=8188,
        checkpoint_map={"anima_turbo_v1": "a.safetensors"},
    )
    cached_object_info = {
        "KSampler": {
            "input": {
                "required": {
                    "seed": ["INT"],
                    "steps": ["INT"],
                    "cfg": ["FLOAT"],
                    "sampler_name": [["euler", "euler_ancestral", "dpmpp_2m"]],
                    "scheduler": [["normal", "simple", "karras"]],
                }
            }
        },
        "UNETLoader": {"input": {"required": {"unet_name": [["a.safetensors"]]}}},
        "EmptyLatentImage": {"input": {"required": {"width": ["INT"], "height": ["INT"], "batch_size": ["INT"]}}},
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING"]}}},
        "SaveImage": {"input": {"required": {"filename_prefix": ["STRING"]}}},
    }
    repo = SQLiteRepository(database)
    try:
        repo.save_remote_profile(profile)
        repo.set_setting(
            f"workflow_capabilities:{profile.id}",
            {
                "fingerprint": fingerprint(profile),
                "environment_epoch": 0,
                "checked_at": time.time(),
                "object_info": cached_object_info,
                "error": None,
            },
        )
    finally:
        repo.close()

    class CachedPreflightClient(ComfyUIClient):
        def __init__(self, url: str):
            super().__init__(url, session=object())
            self.env_called = False
            self.object_info_fetched = False

        def validate_environment(self):
            self.env_called = True
            pytest.fail("validate_environment should be skipped when workflow_capabilities cache is fresh")

        def _get_json(self, path: str):
            if path == "/object_info":
                self.object_info_fetched = True
                pytest.fail("/object_info should not be fetched when workflow_capabilities cache is fresh")
            return {}

        def submit(self, workflow, client_id, prompt_id):
            return "remote-1"

        def wait_for_completion(self, prompt_id, **kwargs):
            return {"outputs": {"8": {"images": [{"filename": "out.png", "subfolder": "", "type": "output"}]}}}

        def download_artifact(self, artifact, *, session=None):
            return _png_bytes(b"1"), "image/png"

    created_clients: list[CachedPreflightClient] = []

    def make_client(url: str):
        c = CachedPreflightClient(url)
        created_clients.append(c)
        return c

    class DummyLocal:
        def __init__(self, _profile, **_kw):
            self.base_url = "http://127.0.0.1:8188"

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def open(self, _creds):
            return self

    from anima_prompt_studio_v3.remote import execution_coordinator as ec_mod

    orig_factory = ec_mod.connection_factory
    ec_mod.connection_factory = lambda _p, **_kw: DummyLocal(_p)
    try:
        coordinator = RemoteExecutionCoordinator(
            organizer=ResultOrganizer(tmp_path / "outputs"),
            client_factory=make_client,
            poll_interval=0,
            identity_database=database,
        )
        job = PromptJob(model_profile_id="anima_turbo_v1", project_name="缓存验证", positive_prompt="1girl")
        result = coordinator.execute(job, profile, _workflow_profile(), "anima_turbo_v1")
        assert result.run.state == GenerationRunState.COMPLETED
        assert len(created_clients) == 1
        assert created_clients[0].env_called is False
        assert created_clients[0].object_info_fetched is False
        assert result.run.request_json["execution_timings"][0]["environment_ms"] == 0.0
    finally:
        ec_mod.connection_factory = orig_factory


def test_daily_folder_and_meta_dir_with_gallery_incremental_refresh_and_legacy_compat(tmp_path):
    database = tmp_path / "runtime.db"
    output_root = tmp_path / "outputs"
    organizer = ResultOrganizer(output_root)

    # 1. Create a historical legacy 5-level batch with in-folder manifest.json
    legacy_dir = output_root / "历史项目" / "single" / "anima_base_v1" / "2026-10-01" / "120000_legacy01"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_img = legacy_dir / "legacy_01.png"
    legacy_img.write_bytes(_png_bytes(b"L"))
    (legacy_dir / "manifest.json").write_text(
        json.dumps(
            {
                "generation_run": {
                    "id": "legacy-run-1",
                    "completed_at": "2026-10-01T12:00:00+08:00",
                },
                "prompt_job": {
                    "project_name": "历史项目",
                    "model_profile_id": "anima_base_v1",
                    "positive_prompt": "legacy prompt",
                },
                "artifacts": [{"local_path": str(legacy_img)}],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    # 2. Save first new batch into flat YYYY-MM-DD/ + .anima_meta/
    day_ts_1 = datetime(2026, 11, 29, 10, 0, 1, tzinfo=timezone.utc)
    job1 = PromptJob(model_profile_id="anima_aesthetic_v1", project_name="项目甲", positive_prompt="prompt alpha")
    run1 = GenerationRun(
        id="run-day-001",
        prompt_job_id=job1.id,
        remote_profile_id="remote",
        workflow_profile_id="wf",
        state=GenerationRunState.COMPLETED,
        created_at=day_ts_1,
        completed_at=day_ts_1,
        request_json={"prompt_job": job1.model_dump(mode="json"), "resolved_seed": 111},
        actual_workflow={"1": {"class_type": "SaveImage", "inputs": {}}},
    )
    art1 = organizer.save_artifact(job1, run1, RemoteArtifact(node_id="8", filename="a.png"), _png_bytes(b"1"), 1, "image/png")
    organizer.write_sidecars(job1, run1, [art1])

    p1 = Path(art1.local_path)
    assert p1.parent.parent == output_root
    assert p1.parent.name == day_ts_1.astimezone().strftime("%Y-%m-%d")
    assert not (p1.parent / "manifest.json").exists()
    assert (output_root / META_DIR_NAME / "run-day-001.manifest.json").is_file()
    assert (output_root / META_DIR_NAME / "run-day-001.workflow_api.json").is_file()

    repo = SQLiteRepository(database)
    try:
        repo.save_generation_run(run1)
        repo.save_generation_artifact(art1)
    finally:
        repo.close()

    service = V2GalleryReadService(database, output_root)
    initial = service.list_assets(rebuild=True)
    by_batch = {item["batch_id"]: item for item in initial["items"]}
    assert "legacy-run-1" in by_batch
    assert by_batch["legacy-run-1"]["positive_prompt"] == "legacy prompt"
    assert "run-day-001" in by_batch
    assert by_batch["run-day-001"]["project"] == "项目甲"
    assert by_batch["run-day-001"]["positive_prompt"] == "prompt alpha"

    # 3. Add a SECOND batch on the SAME day -> incremental refresh must preserve BOTH batches accurately!
    day_ts_2 = datetime(2026, 11, 29, 10, 5, 2, tzinfo=timezone.utc)
    job2 = PromptJob(model_profile_id="anima_turbo_v1", project_name="项目乙", positive_prompt="prompt beta")
    run2 = GenerationRun(
        id="run-day-002",
        prompt_job_id=job2.id,
        remote_profile_id="remote",
        workflow_profile_id="wf",
        state=GenerationRunState.COMPLETED,
        created_at=day_ts_2,
        completed_at=day_ts_2,
        request_json={"prompt_job": job2.model_dump(mode="json"), "resolved_seed": 222},
        actual_workflow={"1": {"class_type": "SaveImage", "inputs": {}}},
    )
    art2 = organizer.save_artifact(job2, run2, RemoteArtifact(node_id="8", filename="b.png"), _png_bytes(b"2"), 1, "image/png")
    organizer.write_sidecars(job2, run2, [art2])
    assert Path(art2.local_path).parent == p1.parent

    repo = SQLiteRepository(database)
    try:
        repo.save_generation_run(run2)
        repo.save_generation_artifact(art2)
    finally:
        repo.close()

    refreshed = service.list_assets(refresh=True)
    refreshed_by_batch = {item["batch_id"]: item for item in refreshed["items"]}
    assert set(refreshed_by_batch) == {"legacy-run-1", "run-day-001", "run-day-002"}
    assert refreshed_by_batch["run-day-001"]["positive_prompt"] == "prompt alpha"
    assert refreshed_by_batch["run-day-002"]["positive_prompt"] == "prompt beta"
    assert refreshed_by_batch["run-day-002"]["project"] == "项目乙"
    assert all(META_DIR_NAME not in item["path"] for item in refreshed["items"])


def test_download_artifacts_retries_transient_ssl_eof_with_fresh_session(monkeypatch):
    import requests
    from urllib.parse import parse_qs, urlsplit

    attempts_by_file: dict[str, int] = {}
    session_instances: list[int] = []

    class FlakySession:
        def __init__(self):
            self._id = len(session_instances) + 1
            session_instances.append(self._id)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, **opts):
            filename = parse_qs(urlsplit(url).query)["filename"][0]
            attempts_by_file[filename] = attempts_by_file.get(filename, 0) + 1
            if filename == "img_02.png" and attempts_by_file[filename] <= 2:
                raise requests.exceptions.SSLError("EOF occurred in violation of protocol")
            resp = requests.Response()
            resp.status_code = 200
            resp.headers["Content-Type"] = "image/png"
            resp._content = f"PNG:{filename}".encode("utf-8")
            resp._content_consumed = True
            return resp

    monkeypatch.setattr(requests, "Session", FlakySession)
    client = ComfyUIClient("https://demo.trycloudflare.com", api_key="secret-token")
    artifacts = [
        RemoteArtifact(node_id="9", filename="img_01.png"),
        RemoteArtifact(node_id="9", filename="img_02.png"),
        RemoteArtifact(node_id="9", filename="img_03.png"),
    ]
    results = client.download_artifacts(artifacts, max_workers=3, retry_sleep=lambda _s: None)
    assert [content for content, _ in results] == [b"PNG:img_01.png", b"PNG:img_02.png", b"PNG:img_03.png"]
    assert attempts_by_file["img_02.png"] == 3
    # Each retry must have opened a brand-new Session rather than reusing a broken socket.
    assert len(session_instances) >= 5


def test_wait_for_completion_survives_transient_poll_connection_error():
    class FlakyPollClient(ComfyUIClient):
        def __init__(self):
            super().__init__("https://demo.trycloudflare.com", session=object())
            self.calls = 0

        def get_history_entry(self, prompt_id: str):
            self.calls += 1
            if self.calls <= 2:
                from anima_prompt_studio_v3.remote.comfy_client import ComfyAPIError
                raise ComfyAPIError("transient ssl eof", code="connection_error")
            return {"status": {"completed": True}, "outputs": {"9": {"images": [{"filename": "ok.png"}]}}}

        def get_queue(self):
            return {"queue_running": [], "queue_pending": []}

    client = FlakyPollClient()
    entry = client.wait_for_completion("p-1", poll_interval=0.0, sleep=lambda _s: None)
    assert entry["status"]["completed"] is True
    assert client.calls == 3
