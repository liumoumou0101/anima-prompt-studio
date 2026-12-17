"""Tests for unified multi-direction prompt exploration (ANIMA, MOSS, Krea 2)."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

from anima_prompt_studio_v3.api import create_api_runtime
from anima_prompt_studio_v3.api.direction_exploration import (
    AnimaExplorationContext,
    DirectionExplorationRequest,
    explore_directions,
)


def _mock_llm_payload(directions: list[dict]) -> dict[str, str]:
    return {"text": json.dumps({"directions": directions}, ensure_ascii=False)}


def test_anima_exploration_preserves_fixed_fragments_and_repairs_chinese():
    bad_first = _mock_llm_payload(
        [
            {
                "title": "近景月光特写",
                "angle_tag": "特写 · 冷光",
                "summary": "半身月光逆光特写。",
                "contrast_point": "最近景别，突出情绪",
                "positive": "1girl, 月光, close-up",
                "negative": "",
                "warnings": [],
            },
            {
                "title": "广角屋顶夜景",
                "angle_tag": "广角 · 叙事",
                "summary": "广角呈现城市屋顶与星空。",
                "contrast_point": "大环境叙事感更强",
                "positive": "1girl, wide shot, rooftop, night city, moonlight",
                "negative": "",
                "warnings": [],
            },
            {
                "title": "低机位仰拍剪影",
                "angle_tag": "仰拍 · 戏剧光",
                "summary": "低角度仰拍突出衣摆和月亮。",
                "contrast_point": "构图张力最强",
                "positive": "1girl, from below, full moon, wind, flowing dress",
                "negative": "",
                "warnings": [],
            },
        ]
    )
    good_second = _mock_llm_payload(
        [
            {
                "title": "近景月光特写",
                "angle_tag": "特写 · 冷光",
                "summary": "半身月光逆光特写。",
                "contrast_point": "最近景别，突出情绪",
                "positive": "1girl, silver hair, moonlight backlighting, close-up portrait",
                "negative": "",
                "warnings": [],
            },
            {
                "title": "广角屋顶夜景",
                "angle_tag": "广角 · 叙事",
                "summary": "广角呈现城市屋顶与星空。",
                "contrast_point": "大环境叙事感更强",
                "positive": "1girl, silver hair, wide shot, rooftop, night city, moonlight",
                "negative": "",
                "warnings": [],
            },
            {
                "title": "低机位仰拍剪影",
                "angle_tag": "仰拍 · 戏剧光",
                "summary": "低角度仰拍突出衣摆和月亮。",
                "contrast_point": "构图张力最强",
                "positive": "1girl, silver hair, from below, full moon, wind, flowing dress",
                "negative": "",
                "warnings": [],
            },
        ]
    )

    mock_complete = AsyncMock(side_effect=[bad_first, good_second])
    payload = DirectionExplorationRequest(
        family="anima",
        count=3,
        axis="composition",
        source_text="少女站在月光下",
        current_positive="1girl, silver hair, moonlight",
        current_negative="lowres, bad anatomy",
        anima_context=AnimaExplorationContext(
            locked_layers=["subject"],
            character_tags=["silver hair"],
            fixed_fragments=["moonlit halo"],
        ),
    )

    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", mock_complete):
        res = asyncio.run(explore_directions(payload))

    assert mock_complete.await_count == 2
    assert res["family"] == "anima"
    assert res["axis"] == "composition"
    assert len(res["directions"]) == 3
    for idx, item in enumerate(res["directions"], start=1):
        assert item["id"] == f"dir_{idx}"
        assert "moonlit halo" in item["positive"]
        assert item["negative"] == "lowres, bad anatomy"


def test_krea_and_moss_adapters_keep_negative_and_family_rules():
    krea_reply = _mock_llm_payload(
        [
            {
                "title": "街拍直闪抓拍",
                "angle_tag": "直闪 · 纪实",
                "summary": "夜晚街头直接闪光灯人像。",
                "contrast_point": "真实颗粒感与强前景光",
                "positive": "Candid medium shot of a young woman standing on a rainy Tokyo sidewalk at night, direct flash lighting, wet asphalt reflections.",
                "negative": "should_be_overwritten",
                "warnings": [],
            },
            {
                "title": "35mm 电影逆光",
                "angle_tag": "电影 · 暖冷对比",
                "summary": "宽银幕电影剧照风格。",
                "contrast_point": "柔和逆光与浅景深电影感",
                "positive": "35mm cinematic medium-wide still of a young woman under warm streetlamps in misty rain, cool navy shadows, organic film grain.",
                "negative": "",
                "warnings": [],
            },
        ]
    )
    mock_complete = AsyncMock(return_value=krea_reply)
    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", mock_complete):
        krea_res = asyncio.run(
            explore_directions(
                DirectionExplorationRequest(
                    family="krea",
                    count=2,
                    axis="lighting",
                    source_text="雨夜街头的年轻女孩",
                    current_negative="blurry",
                    style_preset="cinema_35mm",
                )
            )
        )
    assert len(krea_res["directions"]) == 2
    assert all(d["negative"] == "blurry" for d in krea_res["directions"])

    moss_reply = _mock_llm_payload(
        [
            {
                "title": "素纸水彩留白",
                "angle_tag": "水彩 · 留白",
                "summary": "透明水彩淡洗质感，保留海报文字。",
                "contrast_point": "轻盈手绘水彩氛围",
                "positive": '素纸水彩插画，桌角陶瓷杯旁放着写有"春日茶会"的手写卡片，大面积留白与柔和纸纹。',
                "negative": "",
                "warnings": [],
            },
            {
                "title": "复古版印海报",
                "angle_tag": "版印 · 两色油墨",
                "summary": "双色复古印刷与强图形节奏。",
                "contrast_point": "平面构成感最强",
                "positive": '两色复古刊印海报，深绿与米白油墨构图，底部留白处清晰印着"春日茶会"，可见细腻纸纤维。',
                "negative": "",
                "warnings": [],
            },
        ]
    )
    mock_moss = AsyncMock(return_value=moss_reply)
    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", mock_moss):
        moss_res = asyncio.run(
            explore_directions(
                DirectionExplorationRequest(
                    family="moss",
                    count=2,
                    axis="style",
                    source_text='一杯茶和写有"春日茶会"的卡片',
                    current_negative="",
                    style_preset="mj_watercolor",
                )
            )
        )
    assert len(moss_res["directions"]) == 2
    assert all('"春日茶会"' in d["positive"] for d in moss_res["directions"])


def test_explore_directions_endpoint_rejects_empty_and_returns_directions(tmp_path):
    origin = "http://127.0.0.1"
    runtime = create_api_runtime(tmp_path / "ref.db", workspace_db=tmp_path / "ws.db")
    client = TestClient(runtime.app, base_url=origin, raise_server_exceptions=False)
    exchanged = client.post(
        "/api/v3/session/exchange",
        json={"bootstrap_token": runtime.bootstrap_token},
        headers={"Origin": origin},
    )
    assert exchanged.status_code == 200
    headers = {"X-Anima-Session": exchanged.json()["session_token"], "Origin": origin}

    bad = client.post(
        "/api/v3/workbench/explore-directions",
        headers=headers,
        json={"family": "anima", "count": 3, "axis": "auto", "source_text": "", "current_positive": ""},
    )
    assert bad.status_code == 422

    reply = _mock_llm_payload(
        [
            {
                "title": "方向一",
                "angle_tag": "构图A",
                "summary": "画面看点A",
                "contrast_point": "差异A",
                "positive": "1girl, close-up, moonlight, calm expression",
                "negative": "lowres",
                "warnings": [],
            },
            {
                "title": "方向二",
                "angle_tag": "构图B",
                "summary": "画面看点B",
                "contrast_point": "差异B",
                "positive": "1girl, wide shot, balcony, starry sky, flowing hair",
                "negative": "lowres",
                "warnings": [],
            },
            {
                "title": "方向三",
                "angle_tag": "构图C",
                "summary": "画面看点C",
                "contrast_point": "差异C",
                "positive": "1girl, dutch angle, dramatic rim light, silver petals",
                "negative": "lowres",
                "warnings": [],
            },
        ]
    )
    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", AsyncMock(return_value=reply)):
        ok = client.post(
            "/api/v3/workbench/explore-directions",
            headers=headers,
            json={
                "family": "anima",
                "count": 3,
                "axis": "auto",
                "source_text": "月光下的少女",
                "current_negative": "lowres",
            },
        )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["exploration_id"].startswith("exp_")
    assert len(body["directions"]) == 3
    assert body["directions"][0]["title"] == "方向一"


def test_staged_plan_64_outlines_and_expand_batch(tmp_path):
    origin = "http://127.0.0.1"
    runtime = create_api_runtime(tmp_path / "ref.db", workspace_db=tmp_path / "ws.db")
    client = TestClient(runtime.app, base_url=origin, raise_server_exceptions=False)
    exchanged = client.post(
        "/api/v3/session/exchange",
        json={"bootstrap_token": runtime.bootstrap_token},
        headers={"Origin": origin},
    )
    headers = {"X-Anima-Session": exchanged.json()["session_token"], "Origin": origin}

    def _make_chunk(start: int, count: int) -> dict[str, str]:
        return {
            "text": json.dumps(
                {
                    "outlines": [
                        {
                            "title": f"路线{i}",
                            "angle_tag": f"标签{i}",
                            "summary": f"第{i}条独特视觉路线",
                            "contrast_point": f"差异{i}",
                        }
                        for i in range(start, start + count)
                    ]
                },
                ensure_ascii=False,
            )
        }

    # Simulate 64 routes planned in truncation-safe chunks of 10, including a truncated 1st response!
    truncated_first = {
        "text": '{"outlines": ['
        + ",".join(
            json.dumps(
                {"title": f"路线{i}", "angle_tag": f"标签{i}", "summary": f"第{i}条独特视觉路线", "contrast_point": f"差异{i}"},
                ensure_ascii=False,
            )
            for i in range(1, 10)
        )
        + ', {"title": "被截断的路线'
    }
    replies = [
        truncated_first,  # salvages 9 complete items cleanly!
        _make_chunk(10, 10),
        _make_chunk(20, 10),
        _make_chunk(30, 10),
        _make_chunk(40, 10),
        _make_chunk(50, 10),
        _make_chunk(60, 5),
    ]

    with patch(
        "anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete",
        AsyncMock(side_effect=replies),
    ):
        plan_resp = client.post(
            "/api/v3/workbench/explore-directions/plan",
            headers=headers,
            json={
                "family": "anima",
                "count": 64,
                "axis": "auto",
                "source_text": "月下少女",
                "current_negative": "lowres",
            },
        )
    assert plan_resp.status_code == 200, plan_resp.text
    plan_data = plan_resp.json()
    assert len(plan_data["outlines"]) == 64
    assert plan_data["outlines"][0]["id"] == "dir_1"
    assert plan_data["outlines"][63]["id"] == "dir_64"

    first_batch = plan_data["outlines"][:4]
    batch_reply = _mock_llm_payload(
        [
            {
                "id": o["id"],
                "title": o["title"],
                "angle_tag": o["angle_tag"],
                "summary": o["summary"],
                "contrast_point": o["contrast_point"],
                "positive": f"1girl, moonlight, distinct scene variant {idx}",
                "negative": "",
                "warnings": [],
            }
            for idx, o in enumerate(first_batch, start=1)
        ]
    )
    with patch(
        "anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete",
        AsyncMock(return_value=batch_reply),
    ):
        exp_resp = client.post(
            "/api/v3/workbench/explore-directions/expand-batch",
            headers=headers,
            json={
                "family": "anima",
                "axis": "auto",
                "source_text": "月下少女",
                "current_negative": "lowres",
                "outlines": first_batch,
            },
        )
    assert exp_resp.status_code == 200, exp_resp.text
    exp_data = exp_resp.json()
    assert len(exp_data["directions"]) == 4
    assert exp_data["directions"][0]["id"] == "dir_1"
    assert exp_data["directions"][3]["id"] == "dir_4"
    assert all(d["negative"] == "lowres" for d in exp_data["directions"])


def test_anima_hard_enforces_character_artist_preset_and_negative_locks():
    # Simulate an LLM that forgot the character tag, forgot the @artist tag, and dropped the artist preset & negative lock!
    forgetful_reply = _mock_llm_payload(
        [
            {
                "title": "屋顶逆光特写",
                "angle_tag": "特写 · 逆光",
                "summary": "逆光特写画面。",
                "contrast_point": "近景情绪最强",
                "positive": "1girl, close-up, moonlight, wind, rooftop",
                "negative": "lowres",
                "warnings": [],
            },
            {
                "title": "广角星夜剪影",
                "angle_tag": "广角 · 星夜",
                "summary": "广角星夜构图。",
                "contrast_point": "空间纵深最强",
                # Already includes hatsune_miku_(vocaloid) (unescaped) to ensure we don't duplicate it!
                "positive": "hatsune_miku_(vocaloid), 1girl, wide shot, starry sky",
                "negative": "",
                "warnings": [],
            },
        ]
    )

    payload = DirectionExplorationRequest(
        family="anima",
        count=2,
        axis="composition",
        source_text="",
        current_positive="",
        current_negative="lowres",
        anima_context=AnimaExplorationContext(
            character_tags=["hatsune_miku_(vocaloid)"],
            artist_tags=["mika_pikazo"],
            declared_identity_tags=[r"hatsune_miku_\(vocaloid\)", "@mika_pikazo"],
            artist_preset_positive="masterpiece, painterly brushwork",
            artist_preset_negative="bad hands",
            fixed_fragments=["moonlit halo"],
            negative_fixed_fragments=["text, watermark"],
        ),
    )

    with patch(
        "anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete",
        AsyncMock(return_value=forgetful_reply),
    ):
        res = asyncio.run(explore_directions(payload))

    assert len(res["directions"]) == 2
    d1, d2 = res["directions"]
    # Direction 1: both canonical identity tags prepended cleanly, plus preset & positive/negative locks
    assert d1["positive"].startswith(r"hatsune_miku_\(vocaloid\), @mika_pikazo, ")
    assert "masterpiece, painterly brushwork" in d1["positive"]
    assert "moonlit halo" in d1["positive"]
    assert "lowres" in d1["negative"]
    assert "bad hands" in d1["negative"]
    assert "text, watermark" in d1["negative"]
    # Direction 2: hatsune_miku_(vocaloid) was already present so NOT duplicated, while @mika_pikazo was restored
    assert d2["positive"].lower().count("hatsune_miku") == 1
    assert "@mika_pikazo" in d2["positive"]
    assert "bad hands" in d2["negative"]
    assert "text, watermark" in d2["negative"]


def test_mature_tone_and_refusal_handling():
    # 1. Verify tone="mature" injects adult-only mature guidance into system prompt
    captured_messages = []

    async def fake_complete(*, messages, **kwargs):
        captured_messages.extend(messages)
        return _mock_llm_payload(
            [
                {
                    "title": "私密暖光剪影",
                    "angle_tag": "暖光 · 氛围",
                    "summary": "室内柔和暖光氛围构图。",
                    "contrast_point": "柔光剪影感更强",
                    "positive": "1girl, adult woman, dim warm bedroom lighting, lace nightwear, soft shadows",
                    "negative": "lowres",
                    "warnings": [],
                },
                {
                    "title": "月光窗畔特写",
                    "angle_tag": "特写 · 冷光",
                    "summary": "窗边月光近景构图。",
                    "contrast_point": "冷暖反差更强",
                    "positive": "1girl, adult woman, moonlit window, silk robe, close-up, alluring gaze",
                    "negative": "lowres",
                    "warnings": [],
                },
            ]
        )

    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", fake_complete):
        res = asyncio.run(
            explore_directions(
                DirectionExplorationRequest(
                    family="anima",
                    count=2,
                    axis="auto",
                    tone="mature",
                    source_text="月光下的成年女性角色",
                    current_negative="lowres",
                )
            )
        )
    assert len(res["directions"]) == 2
    prompt = captured_messages[0]["content"]
    assert "Content tone [R18]" in prompt
    assert "Never depict minors" in prompt
    assert "age-skewing" not in prompt.lower()
    assert "youthful" not in prompt.lower()

    # 3. Verify tone=None injects NO Content tone line, and direction_hint IS injected
    captured_plain = []

    async def fake_plain(*, messages, **kwargs):
        captured_plain.extend(messages)
        return _mock_llm_payload(
            [
                {
                    "title": "方向A",
                    "angle_tag": "标签A",
                    "summary": "画面A",
                    "contrast_point": "差异A",
                    "positive": "1girl, rainy cyberpunk neon street, umbrella",
                    "negative": "",
                    "warnings": [],
                },
                {
                    "title": "方向B",
                    "angle_tag": "标签B",
                    "summary": "画面B",
                    "contrast_point": "差异B",
                    "positive": "1girl, neon alley puddle reflection, overhead angle",
                    "negative": "",
                    "warnings": [],
                },
            ]
        )

    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", fake_plain):
        asyncio.run(
            explore_directions(
                DirectionExplorationRequest(
                    family="anima",
                    count=2,
                    axis="auto",
                    tone=None,
                    direction_hint="侧重雨夜赛博街头与霓虹倒影",
                    source_text="月下少女",
                )
            )
        )
    assert "Content tone [" not in captured_plain[0]["content"]
    assert "侧重雨夜赛博街头与霓虹倒影" in captured_plain[0]["content"]

    # 2. Verify upstream LLM refusal returns a clear Chinese hint instead of cryptic JSON error
    refusal = AsyncMock(return_value={"text": "抱歉，我无法生成涉及成人或敏感内容的提示词。"})
    with patch("anima_prompt_studio_v3.prompt_assistant.services.llm.LLMService.complete", refusal):
        with pytest.raises(RuntimeError, match="文字模型拒绝了这次请求"):
            asyncio.run(
                explore_directions(
                    DirectionExplorationRequest(
                        family="anima",
                        count=2,
                        axis="auto",
                        tone="mature",
                        source_text="月光下的成年女性角色",
                    )
                )
            )
