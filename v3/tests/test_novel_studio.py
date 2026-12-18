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


def test_parse_chunk_extraction_salvages_truncated_json_with_scene_bible():
    truncated = (
        '```json\n'
        '{\n'
        '  "scene_bible": {\n'
        '    "location_zh": "暴雨倾盆的破旧车站月台",\n'
        '    "location_en": "rain-soaked abandoned train station platform at night",\n'
        '    "lighting_zh": "冷蓝闪电与闪烁的橘黄站台灯",\n'
        '    "lighting_en": "cold blue lightning and flickering amber platform lamps",\n'
        '    "mood_zh": "紧张压迫",\n'
        '    "character_states": [{"name": "林汐", "outfit_state_zh": "湿透深蓝风衣", "outfit_state_en": "soaked dark blue trench coat"}]\n'
        '  },\n'
        '  "characters_update": [{"name": "林汐", "appearance": "银色短发", "danbooru_tag": ""}],\n'
        '  "scenes": [\n'
        '    {"title": "雷光映月台", "shot_type": "establishing", "score": 5, "caption_zh": "暴雨砸在铁轨上。", "continuity_note": "建立空间", "characters": ["林汐"], "visual_description_zh": "远景，暴雨夜晚的废弃车站月台，林汐立于站台边缘。", "aspect": "landscape"},\n'
        '    {"title": "握紧剑柄", "shot_type": "close_up", "score": 5, "caption_zh": "「来了。」", "continuity_note": "承接上镜", "characters": ["林汐"], "visual_description_zh": "手部特写，雨水顺着她的指节滑落在冰冷剑柄上。", "aspect": "landscape"},\n'
        '    {"title": "未完成的第三镜", "shot_type": "action", "visual_description_zh": "截断在这里...'
    )
    parsed = parse_chunk_extraction(truncated)
    assert parsed.scene_bible is not None
    assert parsed.scene_bible.location_zh == "暴雨倾盆的破旧车站月台"
    assert len(parsed.scene_bible.character_states) == 1
    assert parsed.scene_bible.character_states[0].name == "林汐"
    assert len(parsed.characters_update) == 1
    assert len(parsed.scenes) == 2
    assert parsed.scenes[0].shot_type == "establishing"
    assert parsed.scenes[1].caption_zh == "「来了。」"


def test_storyboard_v2_bible_append_bridge_3family_and_single_generate(reference_db, tmp_path, monkeypatch):
    from anima_prompt_studio_v3.prompt_assistant.services.llm import LLMService

    seen_prompts: list[str] = []

    async def fake_complete(messages=None, **_kwargs):
        system_msg = (messages or [{}])[0].get("content", "")
        user_msg = (messages or [{}, {}])[-1].get("content", "")
        seen_prompts.append(system_msg + "\n---\n" + user_msg)

        # Bridge shot request
        if "前后两格分镜" in system_msg:
            return {
                "text": json.dumps(
                    {
                        "title": "回头凝视阴影",
                        "shot_type": "reaction",
                        "score": 4,
                        "caption_zh": "「谁在那里？」",
                        "continuity_note": "承接拔剑动作，衔接到正面交锋",
                        "characters": ["林汐"],
                        "visual_description_zh": "特写，林汐猛然侧首，湿透银发贴在脸颊，闪电照亮她骤然收缩的瞳孔。",
                        "aspect": "landscape",
                    },
                    ensure_ascii=False,
                )
            }

        # Storyboard chunk extraction
        if "小说插画分镜师" in system_msg:
            return {
                "text": json.dumps(
                    {
                        "scene_bible": {
                            "location_zh": "暴雨车站月台",
                            "location_en": "rainy train platform at night",
                            "lighting_zh": "冷蓝闪电与橘黄站台灯",
                            "lighting_en": "cold blue lightning and amber platform lights",
                            "mood_zh": "紧张对峙",
                            "character_states": [
                                {
                                    "name": "林汐",
                                    "outfit_state_zh": "湿透深蓝风衣",
                                    "outfit_state_en": "drenched dark blue trench coat",
                                }
                            ],
                        },
                        "characters_update": [
                            {
                                "name": "林汐",
                                "aliases": [],
                                "appearance": "银色短发，深蓝风衣",
                                "danbooru_tag": "",
                                "notes": "原创女主",
                            }
                        ],
                        "scenes": [
                            {
                                "title": "月台建立镜头",
                                "shot_type": "establishing",
                                "score": 5,
                                "caption_zh": "暴雨倾盆，铁轨泛着冷光。",
                                "continuity_note": "建立下雨月台与人物位置",
                                "characters": ["林汐"],
                                "visual_description_zh": "大远景，暴雨夜的破旧月台，银发女子身穿湿透深蓝风衣孤身伫立。",
                                "aspect": "landscape",
                            },
                            {
                                "title": "挥剑迎击",
                                "shot_type": "action",
                                "score": 5,
                                "caption_zh": "寒光劈开雨幕。",
                                "continuity_note": "动作爆发",
                                "characters": ["林汐"],
                                "visual_description_zh": "动态中景，林汐跃起挥剑斩碎雨幕，水花四溅。",
                                "aspect": "landscape",
                            },
                        ],
                    },
                    ensure_ascii=False,
                )
            }

        # Krea / MOSS natural language conversion
        if "Krea 2" in system_msg or "MOSS" in system_msg:
            return {
                "text": json.dumps(
                    {
                        "summary": "暴雨月台动态分镜",
                        "positive": "Wide cinematic shot of a silver-haired woman in a drenched dark blue trench coat standing on a rainy train platform at night, cold blue lightning and amber platform lights reflecting off wet rails.",
                        "negative": "",
                        "warnings": [],
                    },
                    ensure_ascii=False,
                )
            }

        return {
            "text": json.dumps(
                {
                    "summary": "ANIMA 分镜",
                    "positive": "1girl, solo, silver short hair, drenched dark blue trench coat, rainy train platform at night",
                    "negative": "lowres",
                    "warnings": [],
                },
                ensure_ascii=False,
            )
        }

    monkeypatch.setattr(LLMService, "complete", staticmethod(fake_complete))
    runtime = create_api_runtime(reference_db, workspace_db=tmp_path / "workspaces_v2.db")
    with TestClient(runtime.app, base_url="http://127.0.0.1") as client:
        client.headers["Origin"] = "http://127.0.0.1"
        exchange = client.post("/api/v3/session/exchange", json={"bootstrap_token": runtime.bootstrap_token})
        client.headers["X-Anima-Session"] = exchange.json()["session_token"]

        # 1. Create storyboard project with Krea 2 model
        created = client.post(
            "/api/v3/novels",
            json={
                "title": "暴雨月台分镜",
                "source_text": "第一章 暴雨月台\n\n暴雨砸在废弃车站的铁轨上，林汐握紧长剑，随时准备迎击暗处的来客。",
                "settings": {
                    "density": "storyboard",
                    "chunk_mode": "beat",
                    "shot_count": 6,
                    "aspect_mode": "landscape",
                    "model_profile": "krea2_turbo_int8",
                },
            },
        )
        assert created.status_code == 201, created.text
        proj = created.json()
        pid = proj["id"]
        chunk_id = proj["chunks"][0]["id"]

        # 2. One-click expand single chunk into continuous storyboard
        expanded = client.post(
            f"/api/v3/novels/{pid}/chunks/{chunk_id}/storyboard",
            json={"shot_count": 6, "aspect_mode": "landscape", "focus_hint": "强调雨丝与电光"},
        )
        assert expanded.status_code == 200, expanded.text
        exp_data = expanded.json()
        assert len(exp_data["scenes"]) == 2
        assert exp_data["scenes"][0]["shot_type"] == "establishing"
        assert exp_data["scenes"][0]["caption_zh"] == "暴雨倾盆，铁轨泛着冷光。"
        assert exp_data["chunks"][0]["scene_bible"]["location_zh"] == "暴雨车站月台"

        # 3. Update Scene Bible
        bible_put = client.put(
            f"/api/v3/novels/{pid}/chunks/{chunk_id}/bible",
            json={
                "scene_bible": {
                    "location_zh": "暴雨车站月台（铁轨旁）",
                    "location_en": "rainy train platform beside wet rails",
                    "lighting_zh": "冷蓝闪电",
                    "lighting_en": "cold blue lightning",
                    "mood_zh": "决战前夕",
                    "character_states": [{"name": "林汐", "outfit_state_zh": "破损湿透风衣", "outfit_state_en": "torn drenched trench coat"}],
                }
            },
        )
        assert bible_put.status_code == 200, bible_put.text
        assert bible_put.json()["scene_bible"]["location_en"] == "rainy train platform beside wet rails"

        # 4. Insert AI bridge shot after Shot 1 -> should land at scene_order=2 and shift old Shot 2 to 3
        first_scene_id = exp_data["scenes"][0]["id"]
        bridged = client.post(
            f"/api/v3/novels/{pid}/scenes/{first_scene_id}/insert-after",
            json={"user_hint": "增加回头察觉敌人的反应特写", "use_ai": True},
        )
        assert bridged.status_code == 200, bridged.text
        bridge_scene = bridged.json()
        assert bridge_scene["title"] == "回头凝视阴影"
        assert bridge_scene["shot_type"] == "reaction"
        assert bridge_scene["scene_order"] == exp_data["scenes"][0]["scene_order"] + 1

        after_bridge = client.get(f"/api/v3/novels/{pid}").json()
        assert [s["title"] for s in after_bridge["scenes"]] == ["月台建立镜头", "回头凝视阴影", "挥剑迎击"]
        orders = [s["scene_order"] for s in after_bridge["scenes"]]
        assert orders == sorted(orders) and len(set(orders)) == 3

        # 5. Append new chapter (追更)
        appended = client.post(
            f"/api/v3/novels/{pid}/chunks/append",
            json={"source_text": "第二章 黎明将至\n\n雨终于停了，东方天际透出微弱鱼肚白。"},
        )
        assert appended.status_code == 200, appended.text
        assert len(appended.json()["chunks"]) == 2
        assert appended.json()["chunks"][1]["chapter_title"] == "第二章 黎明将至"

        # 6. Convert prompt with Krea 2 model (verifies Scene Bible was injected into LLM prompt!)
        conv = client.post(f"/api/v3/novels/{pid}/scenes/{first_scene_id}/prompt", json={})
        assert conv.status_code == 200, conv.text
        assert "drenched dark blue trench coat" in conv.json()["positive_prompt"]
        assert any("torn drenched trench coat" in p for p in seen_prompts)

        # 7. Send Krea 2 scene to workbench -> model_profile preserved & natural_text set
        wb = client.post(f"/api/v3/novels/{pid}/scenes/{first_scene_id}/workspace", json={})
        assert wb.status_code == 200, wb.text
        assert wb.json()["workspace"]["draft"]["model_profile"] == "krea2_turbo_int8"
        assert "暴雨夜的破旧月台" in wb.json()["workspace"]["draft"]["natural_text"]

        # 8. Single-scene generate with draft resolution & Turbo override
        submitted_payloads = []

        class FakeSubmissionService:
            def submit(self, payload, _idem_key, _kind, _prepare):
                submitted_payloads.append(payload)
                return {"id": "run_single_v2_001", "state": "queued"}

        runtime.app.state.submission_service = FakeSubmissionService()
        gen = client.post(
            f"/api/v3/novels/{pid}/scenes/{first_scene_id}/generate",
            json={
                "remote_profile_id": "remote_1",
                "workflow_profile_id": "krea2_turbo_int8",
                "model_profile_override": "krea2_turbo_int8",
                "width_override": 770,
                "height_override": 590,
            },
        )
        assert gen.status_code == 200, gen.text
        assert gen.json()["run_id"] == "run_single_v2_001"
        assert submitted_payloads[0].settings.width % 16 == 0
        assert submitted_payloads[0].settings.height % 16 == 0
        assert submitted_payloads[0].settings.width == 768
        assert submitted_payloads[0].settings.height == 592

        # 9. Update selected_image_url & caption_zh on scene
        patched = client.put(
            f"/api/v3/novels/{pid}/scenes/{first_scene_id}",
            json={"caption_zh": "雨夜月台，冷风呼啸。", "selected_image_url": "/api/v3/artifacts/art_1/content"},
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["caption_zh"] == "雨夜月台，冷风呼啸。"
        assert patched.json()["selected_image_url"] == "/api/v3/artifacts/art_1/content"
