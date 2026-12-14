from __future__ import annotations

import json
import time

from fastapi.testclient import TestClient
import pytest

from test_api import reference_db
from anima_prompt_studio_v3.api import create_api_runtime
from anima_prompt_studio_v3.core.novel_chunker import chunk_novel_text, normalize_novel_text
from anima_prompt_studio_v3.core.novel_extractor import parse_chunk_extraction


# ---------------------------------------------------------------------------
# Chunker unit tests
# ---------------------------------------------------------------------------


def test_chunk_novel_text_detects_chapters_and_handles_100k_chars():
    chapters = []
    for idx in range(1, 21):
        # ~6,000 chars per chapter => 20 chapters => ~120,000 chars total, each chapter splits into >=2 chunks
        body = "\n\n".join(
            f"第{idx}章的第{p}段剧情，风雪中少女提着提灯穿过古老石桥，灯火映照在青苔与冰霜上，远处钟楼隐约传来低沉钟声。" * 2
            for p in range(1, 55)
        )
        chapters.append(f"第{idx}章 风雪旧桥{idx}\n\n{body}")
    full_text = "\n\n".join(chapters)
    assert len(full_text) >= 100_000

    chunks = chunk_novel_text(full_text, target_chars=3800, max_chars=4600, overlap_chars=220)
    assert len(chunks) >= 35
    assert chunks[0].chapter_title.startswith("第1章 风雪旧桥1")
    for chunk in chunks:
        assert chunk.char_count > 0
        assert chunk.char_count <= 5000

    # Verify multi-chunk chapters include overlap prefix on continuation chunks
    same_chapter_pairs = [
        (chunks[i], chunks[i + 1])
        for i in range(len(chunks) - 1)
        if chunks[i].chapter_index == chunks[i + 1].chapter_index
    ]
    assert len(same_chapter_pairs) >= 15
    assert all(nxt.overlap_prefix for _, nxt in same_chapter_pairs)


def test_chunk_novel_text_handles_plain_text_without_headings():
    text = normalize_novel_text("\n\n".join(f"没有章节标题的段落 {i}。" * 10 for i in range(20)))
    chunks = chunk_novel_text(text, target_chars=500, max_chars=700, overlap_chars=80)
    assert len(chunks) >= 3
    assert all(chunk.chapter_title.startswith("正文") for chunk in chunks)


# ---------------------------------------------------------------------------
# Extractor parser unit tests
# ---------------------------------------------------------------------------


def test_parse_chunk_extraction_supports_empty_filler_and_clamps_values():
    empty_payload = '```json\n{"characters_update": [], "scenes": []}\n```'
    parsed_empty = parse_chunk_extraction(empty_payload)
    assert parsed_empty.characters_update == []
    assert parsed_empty.scenes == []

    rich_payload = json.dumps(
        {
            "characters_update": [
                {
                    "name": "林汐",
                    "aliases": ["阿汐"],
                    "appearance": "银色短发，深蓝大衣，颈间挂着怀表",
                    "danbooru_tag": "",
                    "notes": "女主",
                }
            ],
            "scenes": [
                {
                    "title": "雪夜钟楼对峙",
                    "score": 9,
                    "reason": "极强光影反差",
                    "source_excerpt": "钟声敲响时，她举起了怀表。",
                    "characters": ["林汐"],
                    "visual_description_zh": "中景，风雪夜的哥特钟楼顶端，林汐举起发光怀表，冷蓝月光与暖金表光形成强烈对比。",
                    "aspect": "wide",
                }
            ],
        },
        ensure_ascii=False,
    )
    parsed = parse_chunk_extraction(rich_payload)
    assert len(parsed.characters_update) == 1
    assert parsed.characters_update[0].name == "林汐"
    assert len(parsed.scenes) == 1
    assert parsed.scenes[0].score == 5  # clamped to 5
    assert parsed.scenes[0].aspect == "landscape"  # normalized from "wide"


# ---------------------------------------------------------------------------
# End-to-end API integration tests
# ---------------------------------------------------------------------------


@pytest.fixture
def novel_client(reference_db, tmp_path, monkeypatch):
    from anima_prompt_studio_v3.prompt_assistant.services.llm import LLMService

    state = {"extract_calls": 0, "fail_title": None, "fail_remaining": 0, "prompt_calls": 0}

    async def fake_complete(messages=None, **_kwargs):
        system_msg = (messages or [{}])[0].get("content", "")
        user_msg = (messages or [{}, {}])[-1].get("content", "")

        # Chunk extraction request
        if "小说插画分镜师" in system_msg:
            state["extract_calls"] += 1
            if state["fail_title"] and state["fail_remaining"] > 0 and state["fail_title"] in user_msg:
                state["fail_remaining"] -= 1
                raise RuntimeError("transient upstream failure")
            if "日常赶路水文" in user_msg:
                return {"text": json.dumps({"characters_update": [], "scenes": []}, ensure_ascii=False)}
            return {
                "text": json.dumps(
                    {
                        "characters_update": [
                            {
                                "name": "荧",
                                "aliases": ["旅行者"],
                                "appearance": "金色短发，白色连衣裙，发侧白色花饰",
                                "danbooru_tag": "lumine (genshin impact)",
                                "notes": "原作角色",
                            }
                        ],
                        "scenes": [
                            {
                                "title": "璃月港夜灯独行",
                                "score": 5,
                                "reason": "极具氛围感的海灯节高光画面",
                                "source_excerpt": "千盏霄灯缓缓升空，她停在木桥中央抬头望去。",
                                "characters": ["荧"],
                                "visual_description_zh": "远景仰拍，夜晚的璃月港木桥上，金色短发白裙少女抬头仰望满天升起的金色霄灯，水面映出璀璨灯火，氛围唯美静谧。",
                                "aspect": "landscape",
                            }
                        ],
                    },
                    ensure_ascii=False,
                )
            }

        # Scene -> Anima prompt conversion request
        state["prompt_calls"] += 1
        return {
            "text": json.dumps(
                {
                    "summary": "海灯节夜桥仰望霄灯",
                    "positive": "1girl, solo, lumine (genshin impact), blonde short hair, white dress, standing on wooden bridge at night, looking up at glowing sky lanterns, water reflection, cinematic warm lantern lighting",
                    "negative": "lowres, worst quality, text",
                    "warnings": [],
                },
                ensure_ascii=False,
            )
        }

    monkeypatch.setattr(LLMService, "complete", staticmethod(fake_complete))
    runtime = create_api_runtime(reference_db, workspace_db=tmp_path / "workspaces.db")
    with TestClient(runtime.app, base_url="http://127.0.0.1") as client:
        client.headers["Origin"] = "http://127.0.0.1"
        exchange = client.post("/api/v3/session/exchange", json={"bootstrap_token": runtime.bootstrap_token})
        client.headers["X-Anima-Session"] = exchange.json()["session_token"]
        yield client, runtime, state


def _wait_until_not_running(client: TestClient, project_id: str, timeout: float = 5.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        res = client.get(f"/api/v3/novels/{project_id}")
        assert res.status_code == 200
        payload = res.json()
        if not payload.get("is_running") and payload["status"] != "running":
            return payload
        time.sleep(0.05)
    raise AssertionError("Novel extraction did not finish in time")


def test_novel_full_pipeline_extract_filler_retry_prompt_workbench_and_batch_generate(novel_client):
    client, runtime, state = novel_client

    source_text = (
        "第一章 海灯节前夜\n\n"
        "千盏霄灯缓缓升空，荧停在璃月港的木桥中央抬头望去，湖面映出满天金光。\n\n"
        "第二章 赶路闲聊\n\n"
        "这是一段日常赶路水文，两人边走边聊明天的干粮和路费，没有任何视觉画面。"
    )

    # 1. Create project
    created = client.post(
        "/api/v3/novels",
        json={
            "title": "璃月夜行",
            "source_text": source_text,
            "settings": {
                "density": "standard",
                "model_profile": "anima_turbo_v1_1",
                "artist_preset": {
                    "id": "preset_1",
                    "name": "水彩映画",
                    "positive": "@wlop, watercolor",
                    "negative": "3d render",
                },
            },
        },
    )
    assert created.status_code == 201, created.text
    project = created.json()
    project_id = project["id"]
    assert len(project["chunks"]) == 2
    assert project["chunks"][0]["chapter_title"] == "第一章 海灯节前夜"
    assert project["chunks"][1]["chapter_title"] == "第二章 赶路闲聊"

    # 2. Extract with simulated persistent failure on chunk 1 (exhausting built-in 2 attempts) to verify partial failure + manual retry
    state["fail_title"] = "第一章 海灯节前夜"
    state["fail_remaining"] = 2
    started = client.post(f"/api/v3/novels/{project_id}/extract", json={"rerun_done": False})
    assert started.status_code == 200, started.text
    after_first = _wait_until_not_running(client, project_id)
    assert after_first["failed_chunks"] == 1
    # Filler chunk 2 succeeded with 0 scenes
    assert after_first["done_chunks"] == 1
    assert len(after_first["scenes"]) == 0

    # 3. Retry failed chunk via chunk_ids
    failed_chunk = next(c for c in after_first["chunks"] if c["status"] == "failed")
    retried = client.post(
        f"/api/v3/novels/{project_id}/extract",
        json={"chunk_ids": [failed_chunk["id"]], "rerun_done": True},
    )
    assert retried.status_code == 200, retried.text
    after_retry = _wait_until_not_running(client, project_id)
    assert after_retry["status"] == "completed"
    assert after_retry["failed_chunks"] == 0
    assert len(after_retry["characters"]) == 1
    assert after_retry["characters"][0]["danbooru_tag"] == "lumine (genshin impact)"
    assert len(after_retry["scenes"]) == 1
    scene = after_retry["scenes"][0]
    assert scene["score"] == 5
    assert scene["aspect"] == "landscape"

    # 4. Update character notes & convert scene to English prompt
    char = after_retry["characters"][0]
    char_put = client.put(
        f"/api/v3/novels/{project_id}/characters/{char['id']}",
        json={
            "name": char["name"],
            "aliases": char["aliases"],
            "appearance": char["appearance"],
            "danbooru_tag": char["danbooru_tag"],
            "notes": "确认采用原作标签",
        },
    )
    assert char_put.status_code == 200, char_put.text
    assert char_put.json()["notes"] == "确认采用原作标签"

    converted = client.post(f"/api/v3/novels/{project_id}/scenes/{scene['id']}/prompt", json={})
    assert converted.status_code == 200, converted.text
    scene_with_prompt = converted.json()
    assert "@wlop, watercolor" in scene_with_prompt["positive_prompt"]
    assert "lumine (genshin impact)" in scene_with_prompt["positive_prompt"]
    assert "3d render" in scene_with_prompt["negative_prompt"]

    # 5. Send scene to workbench (must preserve seed=-1 random & reuse existing workspace on second call)
    wb_res = client.post(f"/api/v3/novels/{project_id}/scenes/{scene['id']}/workspace", json={})
    assert wb_res.status_code == 200, wb_res.text
    wb_payload = wb_res.json()
    workspace = wb_payload["workspace"]
    assert workspace["draft"]["generation_settings"]["seed"] == -1
    assert workspace["draft"]["generation_settings"]["width"] == 1152
    assert workspace["draft"]["generation_settings"]["height"] == 896
    assert "@wlop, watercolor" in workspace["draft"]["compiled"]["positive"]
    assert "lumine (genshin impact)" in workspace["draft"]["compiled"]["positive"]

    wb_res_again = client.post(f"/api/v3/novels/{project_id}/scenes/{scene['id']}/workspace", json={})
    assert wb_res_again.status_code == 200
    assert wb_res_again.json()["workspace"]["id"] == workspace["id"]

    # 6. Batch generate via HTTP endpoint with mocked submission_service
    submitted_payloads = []

    class FakeSubmissionService:
        def submit(self, payload, _idem_key, _kind, _prepare):
            submitted_payloads.append(payload)
            return {"id": "run_novel_test_001", "state": "queued"}

    runtime.app.state.submission_service = FakeSubmissionService()
    batch_res = client.post(
        f"/api/v3/novels/{project_id}/scenes/batch-generate",
        json={
            "scene_ids": [scene["id"]],
            "remote_profile_id": "remote_1",
            "workflow_profile_id": "anima_turbo_v1_1",
            "batch_size": 2,
        },
    )
    assert batch_res.status_code == 200, batch_res.text
    batch_data = batch_res.json()
    assert len(batch_data["submitted"]) == 1
    assert batch_data["submitted"][0]["run_id"] == "run_novel_test_001"
    assert batch_data["failed"] == []
    assert submitted_payloads[0].settings.seed == -1
    assert submitted_payloads[0].settings.batch_size == 2
    assert submitted_payloads[0].settings.width == 1152
    assert submitted_payloads[0].settings.height == 896

    # Confirm run_id persisted to SQLite
    refreshed = client.get(f"/api/v3/novels/{project_id}").json()
    assert "run_novel_test_001" in refreshed["scenes"][0]["run_ids"]

    # 7. Delete project cleanly
    deleted = client.delete(
        f"/api/v3/novels/{project_id}",
        headers={"Content-Type": "application/json"},
    )
    assert deleted.status_code == 200
    assert client.get(f"/api/v3/novels/{project_id}").status_code == 404
