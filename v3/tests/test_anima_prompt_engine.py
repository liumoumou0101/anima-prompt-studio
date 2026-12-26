"""Tests for the streamlined visual-first Anima prompt engine and conversation pipeline."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from anima_prompt_studio_v3.api import create_api_runtime
from anima_prompt_studio_v3.core.anima_prompt_engine import (
    build_anima_messages,
    canonical_mode,
    parse_anima_output,
)
from anima_prompt_studio_v3.core.requirements import Requirements, dump
from anima_prompt_studio_v3.prompt_assistant.services.llm import LLMService
from test_api import reference_db


@pytest.fixture
def anima_client(reference_db, tmp_path, monkeypatch):
    captured = []

    async def fake_complete(**kwargs):
        captured.append(kwargs)
        return {
            "text": json.dumps(
                {
                    "positive": "1girl, solo, chestnut hair, rainy night, convenience store. Standing under warm awning light with a clear umbrella.",
                    "negative": "",
                    "summary": "补充雨夜便利店冷暖对比光影与透明雨伞氛围。",
                },
                ensure_ascii=False,
            )
        }

    monkeypatch.setattr(LLMService, "complete", fake_complete)
    runtime = create_api_runtime(reference_db, workspace_db=tmp_path / "workspaces.db")
    with TestClient(runtime.app, base_url="http://127.0.0.1") as client:
        client.headers["Origin"] = "http://127.0.0.1"
        exchange = client.post("/api/v3/session/exchange", json={"bootstrap_token": runtime.bootstrap_token})
        client.headers["X-Anima-Session"] = exchange.json()["session_token"]
        yield client, captured


def test_canonical_mode_maps_legacy_expand_to_creative():
    assert canonical_mode("expand") == "creative"
    assert canonical_mode("creative") == "creative"
    assert canonical_mode("faithful") == "faithful"
    assert canonical_mode("precise_edit") == "precise_edit"
    assert canonical_mode(None) == "creative"


def test_parse_anima_output_handles_fences_and_minimal_json():
    fenced = '```json\n{"positive": "1girl, twilight rooftop", "negative": "", "summary": "黄昏天台"}\n```'
    parsed = parse_anima_output(fenced)
    assert parsed.positive == "1girl, twilight rooftop"
    assert parsed.negative == ""
    assert parsed.summary == "黄昏天台"

    # Also tolerates extra advisory keys without crashing.
    legacy_shape = json.dumps({"positive": "1girl, blue coat", "negative": "", "layer_updates": {}, "warnings": ["ok"]})
    parsed_legacy = parse_anima_output(legacy_shape)
    assert parsed_legacy.positive == "1girl, blue coat"


def test_system_prompt_is_compact_and_stateless_without_stale_history():
    req = dump(Requirements.empty())
    req["layers"]["subject"]["text"] = "早已过时的旧主体描述"
    messages = build_anima_messages(
        mode="creative",
        bold=False,
        delta_text="把氛围改成雨夜清冷电影感",
        current_prompt={"positive": "1girl, cafe window, afternoon sun", "negative": "text"},
        requirements=req,
        model_guidance={"display_name": "ANIMA Aesthetic v1.1", "notes": "Avoid score_*", "avoid_adding": ["score_*"]},
        conversation_events=[
            {"delta": "画一个在咖啡馆窗边发呆的女孩", "summary": "构建午后咖啡馆窗边构图。"},
        ],
    )
    # Only system + single current user message; no replayed past turns or stale layer prose.
    assert len(messages) == 2
    assert len(messages[0]["content"]) < 5500
    assert "CREATIVE DIRECTOR" in messages[0]["content"]
    assert "画一个在咖啡馆窗边发呆的女孩" not in messages[1]["content"]
    assert "早已过时的旧主体描述" not in messages[1]["content"]
    assert "1girl, cafe window, afternoon sun" in messages[1]["content"]
    assert "把氛围改成雨夜清冷电影感" in messages[1]["content"]


def test_single_call_creative_turn_and_multiturn_follow_up(anima_client):
    client, captured = anima_client
    created = client.post("/api/v3/workspaces", json={"draft": {}}).json()
    assert created["draft"]["mode"] == "creative"

    # First turn from a short Chinese idea: succeeds in 1 LLM call (no review loop, no layer_updates error).
    first_resp = client.post(
        "/api/v3/workbench/turns",
        json={
            "workspace_id": created["id"],
            "revision": created["revision"],
            "mode": "creative",
            "delta": {"text": "雨夜便利店门口打伞的女孩"},
        },
    )
    assert first_resp.status_code == 200, first_resp.text
    first = first_resp.json()
    assert len(captured) == 1
    assert first["draft"]["compiled"]["positive"].startswith("1girl, solo")
    assert first["draft"]["conversation_events"][-1]["summary"] == "补充雨夜便利店冷暖对比光影与透明雨伞氛围。"

    # Second turn in creative mode with existing prompt still uses CREATIVE DIRECTOR, not locked down.
    second_resp = client.post(
        "/api/v3/workbench/turns",
        json={
            "workspace_id": first["id"],
            "revision": first["revision"],
            "mode": "creative",
            "delta": {"text": "镜头再拉近一点，眼神更有故事感"},
            "compiled": {"positive": first["draft"]["compiled"]["positive"], "negative": ""},
        },
    )
    assert second_resp.status_code == 200, second_resp.text
    assert len(captured) == 2
    assert "CREATIVE DIRECTOR" in captured[1]["messages"][0]["content"]
    # Follow-up sends only [system, current_user] with Current prompt + new delta (no stale chat replay).
    assert len(captured[1]["messages"]) == 2
    assert "雨夜便利店门口打伞的女孩" not in captured[1]["messages"][1]["content"]
    assert "镜头再拉近一点，眼神更有故事感" in captured[1]["messages"][1]["content"]


def test_deterministic_asset_protection_and_bold_rewrite_single_call(anima_client):
    client, captured = anima_client
    req = dump(Requirements.empty())
    req["layers"]["subject"]["character_tags"] = ["hatsune miku"]
    req["layers"]["style"]["manual_artist_tags"] = ["sample artist"]
    created = client.post(
        "/api/v3/workspaces",
        json={
            "draft": {
                "mode": "expand",  # Legacy mode value accepted seamlessly
                "requirements_edit": {
                    "layers": req["layers"],
                    "loras": [],
                    "prompt_locks": [{"target": "positive", "text": "clear umbrella"}],
                },
                "prompt_edit": {"positive": "1girl, clear umbrella, standing", "negative": "watermark"},
            }
        },
    ).json()

    # Bold rewrite runs in 1 single LLM call, preserves existing negative when untouched,
    # injects fixed tags deterministically, enforces prompt_locks, and returns a preview proposal.
    bold_resp = client.post(
        "/api/v3/workbench/turns",
        json={
            "workspace_id": created["id"],
            "revision": created["revision"],
            "task": "bold_rewrite",
            "preview": True,
            "delta": {"text": "换个低角度电影感构图"},
            "compiled": {"positive": "1girl, clear umbrella, standing", "negative": "watermark"},
        },
    )
    assert bold_resp.status_code == 200, bold_resp.text
    proposal = bold_resp.json()
    assert len(captured) == 1
    assert proposal["task"] == "bold_rewrite"
    assert "hatsune miku" in proposal["positive"]
    assert "@sample artist" in proposal["positive"]
    assert "clear umbrella" in proposal["positive"]
    assert proposal["negative"] == "watermark"


def test_bold_rewrite_without_delta_ignores_stale_layer_prose():
    req = dump(Requirements.empty())
    req["layers"]["subject"]["text"] = "旧的红裙少女描述"
    req["layers"]["lighting"]["text"] = "旧的夕阳逆光"
    messages = build_anima_messages(
        mode="creative",
        bold=True,
        delta_text="",
        current_prompt={"positive": "1girl, blue dress, starry night", "negative": ""},
        requirements=req,
        model_guidance=None,
    )
    user_content = messages[1]["content"]
    assert "1girl, blue dress, starry night" in user_content
    assert "旧的红裙少女描述" not in user_content
    assert "旧的夕阳逆光" not in user_content
