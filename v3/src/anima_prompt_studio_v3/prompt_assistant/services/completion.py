"""Bounded, non-retrying structured completion transport for workbench tasks.

Legacy expansion keeps its existing transport. This path never logs upstream
response bodies or retries a possibly chargeable request automatically.
"""
from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
import json
import httpx
from urllib.parse import urlsplit

from .core import HTTPClientPool
from .openai_base import OpenAICompatibleService
from .thinking_control import (build_thinking_suppression, should_append_no_thinking_instruction,
                               build_workbench_thinking_controls, get_thinking_capability,
                               go_completion_protocol, opencode_go_base)
from .completion_protocols import (build_protocol_payload, parse_protocol_records,
                                   stream_is_done_line, ProtocolError)
from .thinking_filter import postprocess_model_output
from ...core.requirements import WorkbenchError


class CompletionError(RuntimeError):
    def __init__(self, message: str, *, reason: str = "invalid_response", upstream_status: int | None = None):
        super().__init__(message)
        self.reason = reason if reason in {
            "thinking_disable_unsupported",
            "upstream_http_error",
            "transport_error",
            "invalid_response",
            "response_too_large",
            "incomplete_response",
            "content_filtered",
            "empty_response",
        } else "invalid_response"
        self.upstream_status = upstream_status if type(upstream_status) is int and 100 <= upstream_status <= 599 else None

    @property
    def safe_details(self):
        return {"reason": self.reason, **({"upstream_status": self.upstream_status} if self.upstream_status else {})}


async def complete(config, service, *, messages, images=None, disable_thinking=True,
                   timeout_s=120.0, task="rewrite",
                   min_max_tokens: int | None = None,
                   allow_length_truncation: bool = False):
    if task not in {"rewrite", "rewrite_review", "ingest", "prompt_ingest", "probe"} or not 0 < timeout_s <= 120:
        raise ValueError("无效的 LLM 任务或超时。")
    if not messages or any(message.get("role") not in {"system", "user", "assistant"}
                           or not isinstance(message.get("content"), str) for message in messages):
        raise ValueError("complete 只接收文本消息与独立 images。")
    vision = bool(service.get("supports_vision", False))
    if images and (task != "ingest" or not vision):
        raise ValueError("当前任务或服务不支持图像输入。")
    if images and (len(images) != 1 or not isinstance(images[0], bytes)
                   or len(images[0]) > 20 * 1024 * 1024 or not images[0].startswith(b"\xff\xd8")):
        raise ValueError("图像必须是预处理后的单张 JPEG。")
    disabled = (not service.get("workbench_enable_thinking", False) if task in {"rewrite", "rewrite_review"}
                else not service.get("ingest_enable_thinking", False) if task == "ingest" else True)
    # Persisted task-specific settings own the mode, not a caller override.
    provider, model, base = config.get("provider", ""), config.get("model", ""), config.get("base_url", "").rstrip("/")
    if not model or not base:
        raise CompletionError("请先配置 LLM 服务和模型。")
    native = service.get("type") == "ollama" and not base.endswith("/v1") and "/v1/" not in base
    control_provider = "ollama" if native else provider
    capability = get_thinking_capability(control_provider, model, base_url=base)
    if disabled and capability["mode"] == "required":
        raise WorkbenchError("thinking_disable_unsupported", capability["message"])
    if task in {"rewrite", "rewrite_review"} or (opencode_go_base(base) and not disabled):
        controls = build_workbench_thinking_controls(control_provider, model, enabled=not disabled, base_url=base)
    else:
        controls = build_thinking_suppression(control_provider, model, disable_thinking=disabled, base_url=base) or {}
    protocol = "chat" if native else go_completion_protocol(model, base)
    wire = deepcopy(messages)
    if should_append_no_thinking_instruction("ollama" if native else provider, model, disabled):
        wire.insert(0, {"role": "system", "content": "Return the requested result only, without reasoning or think tags."})
    if images:
        user = next((message for message in reversed(wire) if message["role"] == "user"), None)
        if user is None:
            raise ValueError("图像需要 user 消息。")
        encoded = base64.b64encode(images[0]).decode("ascii")
        if native:
            user["images"] = [encoded]
        else:
            user["content"] = [{"type": "text", "text": user["content"]},
                               {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{encoded}"}}]
    payload = {"model": model, "messages": wire, "stream": True, **controls}
    advanced = {}
    if service.get("enable_advanced_params", False):
        eff_max_tokens = config.get("max_tokens", 2000)
        if isinstance(min_max_tokens, int) and min_max_tokens > 0:
            try:
                eff_max_tokens = max(int(eff_max_tokens or 0), min_max_tokens)
            except (TypeError, ValueError):
                eff_max_tokens = min_max_tokens
        advanced = {"temperature": config.get("temperature", 0.7), "top_p": config.get("top_p", 0.9),
                    "num_predict" if native else "max_tokens": eff_max_tokens}
        if native:
            payload["options"] = advanced
        else:
            payload.update(advanced)
    if protocol != "chat":
        try:
            payload = build_protocol_payload(protocol, model, wire, controls, advanced)
        except ProtocolError as exc:
            raise CompletionError(str(exc), reason=exc.reason) from None
    headers = {"Content-Type": "application/json"}
    if config.get("api_key"):
        headers["Authorization"] = f"Bearer {config['api_key']}"
    if urlsplit(base).hostname == "opencode.ai":
        headers.update({"User-Agent": "AnimaPromptStudio/0.1",
                        "x-opencode-session": OpenAICompatibleService._opencode_session})
    url = base + "/api/chat" if native else OpenAICompatibleService.parse_api_url(base)
    go_base = opencode_go_base(base) if not native else None
    if go_base:
        url = go_base + ("/chat/completions" if protocol == "chat" else "/" + protocol)
        if protocol == "messages":
            headers["anthropic-version"] = "2023-06-01"
            if config.get("api_key"):
                headers["x-api-key"] = config["api_key"]

    async def request():
        client = HTTPClientPool.get_client(provider=provider, base_url=base, timeout=timeout_s)
        async with client.stream("POST", url, json=payload, headers=headers, timeout=timeout_s) as response:
            if not response.is_success:
                if response.status_code == 400:
                    # Classify known proxy aliases without returning private upstream text.
                    error_data = bytearray()
                    async for chunk in response.aiter_bytes():
                        error_data.extend(chunk[:max(0, 16384 - len(error_data))])
                        if len(error_data) >= 16384:
                            break
                    error_text = error_data.decode("utf-8", errors="replace").lower()
                    if "thinking-only model" in error_text and "disabling thinking" in error_text and "not supported" in error_text:
                        raise CompletionError("上游实际模型不支持关闭思考，请更换文字模型；草稿未修改。",
                                              reason="thinking_disable_unsupported", upstream_status=400)
                raise CompletionError("LLM 请求失败，请检查服务配置与网络。", reason="upstream_http_error", upstream_status=response.status_code)
            data = bytearray()
            line_start = 0
            stream_done = False
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > 2 * 1024 * 1024:
                    raise CompletionError("LLM 返回内容超过限制。", reason="response_too_large")
                # SSE completion does not require the upstream TCP connection to close.
                # Scan complete lines only: the sentinel can straddle network chunks.
                while (line_end := data.find(b"\n", line_start)) >= 0:
                    line = bytes(data[line_start:line_end]).strip()
                    line_start = line_end + 1
                    if ((line.startswith(b"data:") and line[5:].strip() == b"[DONE]")
                            or (protocol != "chat" and stream_is_done_line(line, protocol))):
                        del data[line_start:]
                        stream_done = True
                        break
                if stream_done:
                    break
            raw = data.decode("utf-8")
            content_type = response.headers.get("content-type", "")
        is_sse = "text/event-stream" in content_type or raw.lstrip().startswith(("data:", "event:"))
        if is_sse:
            records = [json.loads(line[5:].strip()) for line in raw.splitlines()
                       if line.startswith("data:") and line[5:].strip() not in {"", "[DONE]"}]
        elif native and "\n" in raw.strip():
            records = [json.loads(line) for line in raw.splitlines() if line.strip()]
        else:
            records = [json.loads(raw)]
        if protocol != "chat":
            try:
                text = parse_protocol_records(protocol, records)
            except ProtocolError as exc:
                raise CompletionError(str(exc), reason=exc.reason) from None
            valid, text = postprocess_model_output(text, filter_thinking_output=True)
            if not valid or not text.strip():
                raise CompletionError("LLM 未返回有效内容。", reason="empty_response")
            return {"text": text, "capabilities": {"vision": vision, "thinking_control": capability["mode"] != "unverified"}}
        parts = []
        chat_finished = stream_done
        truncated_by_length = False
        for record in records:
            if record.get("error"):
                raise CompletionError("LLM 未完成请求。", reason="incomplete_response")
            if native:
                fragment = record.get("message", {}).get("content", "")
            else:
                choices = record.get("choices", [])
                choice = choices[0] if choices else {}
                fragment = choice.get("delta", choice.get("message", {})).get("content", "")
                finish_reason = choice.get("finish_reason")
                if finish_reason and finish_reason != "stop":
                    if str(finish_reason).lower() in {"content_filter", "sensitive", "safety", "refusal"}:
                        raise CompletionError(
                            "上游文字模型触发内容安全审核（content_filter）并拒绝输出，请调整提示词措辞或切换其他文字模型。",
                            reason="content_filtered",
                        )
                    if allow_length_truncation and str(finish_reason).lower() in {"length", "max_tokens"}:
                        truncated_by_length = True
                        chat_finished = True
                    else:
                        raise CompletionError("LLM 返回被截断或未完成。", reason="incomplete_response")
                chat_finished = chat_finished or finish_reason == "stop"
            if fragment is not None:
                if not isinstance(fragment, str):
                    raise CompletionError("LLM 返回格式不受支持。")
                parts.append(fragment)
        if is_sse and not native and not chat_finished:
            raise CompletionError("LLM 返回被截断或未完成。", reason="incomplete_response")
        valid, text = postprocess_model_output("".join(parts), filter_thinking_output=True)
        if not valid or not text.strip():
            raise CompletionError("LLM 未返回有效内容。", reason="empty_response")
        return {
            "text": text,
            "truncated": truncated_by_length,
            "capabilities": {"vision": vision, "thinking_control": capability["mode"] != "unverified"},
        }

    try:
        return await asyncio.wait_for(request(), timeout=timeout_s)
    except (TimeoutError, asyncio.CancelledError):
        raise
    except httpx.TimeoutException:
        raise TimeoutError("LLM 请求超时。") from None
    except CompletionError:
        raise
    except httpx.TransportError:
        raise CompletionError("LLM 网络连接失败。", reason="transport_error") from None
    except Exception:
        # Deliberately break the chain: exceptions can contain auth or entire prompts.
        raise CompletionError("LLM 请求失败或返回格式无效。") from None
