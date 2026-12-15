"""Persistent LoRA stack presets binding model, workflow, ordered LoRAs, and optional cover."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
from threading import RLock
from typing import Any, Literal
from urllib.parse import quote
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from .lora_library import LoraLibrary, remote_file_name

PRESETS_KEY = "lora_presets_v1"
_LOCK = RLock()


class LoraPresetEntry(BaseModel):
    model_config = ConfigDict(extra="ignore")

    logical_id: str = Field(min_length=1, max_length=200)
    sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    file_name: str = Field(default="", max_length=1000)
    weight: float = Field(default=1.0, ge=-2.0, le=2.0)
    clip_weight: float | None = Field(default=None, ge=-2.0, le=2.0)
    enabled: bool = True
    trigger_words: list[str] = Field(default_factory=list, max_length=32)


class LoraPresetParamOverrides(BaseModel):
    model_config = ConfigDict(extra="ignore")

    steps: int | None = Field(default=None, ge=1, le=200)
    cfg: float | None = Field(default=None, ge=0.0, le=30.0)
    sampler: str | None = Field(default=None, max_length=100)
    scheduler: str | None = Field(default=None, max_length=100)


class LoraPresetWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    family: Literal["anima", "moss", "krea", "sdxl", "unknown"] = "anima"
    model_profile_id: str = Field(default="", max_length=120)
    workflow_profile_id: str = Field(default="", max_length=120)
    loras: list[LoraPresetEntry] = Field(min_length=1, max_length=16)
    param_overrides: LoraPresetParamOverrides = Field(default_factory=LoraPresetParamOverrides)
    cover_image: str = Field(default="", max_length=1000)
    notes: str = Field(default="", max_length=1000)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _infer_family_from_model(model_profile_id: str) -> Literal["anima", "moss", "krea", "sdxl", "unknown"]:
    lowered = (model_profile_id or "").casefold()
    if lowered.startswith("moss"):
        return "moss"
    if "krea" in lowered:
        return "krea"
    if "anima" in lowered or "yume" in lowered or "miaomiao" in lowered or "wai" in lowered:
        return "anima"
    if "sdxl" in lowered or "illustrious" in lowered:
        return "sdxl"
    return "unknown"


def extract_loras_from_workflow(
    workflow: dict[str, Any],
    library: LoraLibrary | None = None,
) -> list[dict[str, Any]]:
    """Extract ordered LoRA loader nodes from a ComfyUI API workflow JSON."""
    if not isinstance(workflow, dict):
        raise ValueError("工作流必须是有效的 JSON 对象。")
    records = library.list()["items"] if library is not None else []
    by_remote = {item["file_name"].casefold(): item for item in records if item.get("file_name")}
    by_rel = {item["relative_path"].casefold(): item for item in records if item.get("relative_path")}
    by_stem = {Path(item["relative_path"]).name.casefold(): item for item in records if item.get("relative_path")}

    def sort_key(pair: tuple[str, Any]) -> tuple[int, str]:
        node_id = str(pair[0])
        if node_id.isdigit():
            return (0, f"{int(node_id):08d}")
        if node_id.startswith("anima_lora_") and node_id[11:].isdigit():
            return (1, f"{int(node_id[11:]):08d}")
        return (2, node_id)

    extracted: list[dict[str, Any]] = []
    seen_logical: set[str] = set()
    for node_id, node in sorted(workflow.items(), key=sort_key):
        if not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type") or "")
        if class_type not in {"LoraLoader", "LoraLoaderModelOnly"}:
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        raw_name = str(inputs.get("lora_name") or "").strip().replace("\\", "/")
        if not raw_name:
            continue
        raw_strength = inputs.get("strength_model", 1.0)
        try:
            weight = max(-2.0, min(2.0, float(raw_strength)))
        except (TypeError, ValueError):
            weight = 1.0
        clip_weight = None
        if class_type == "LoraLoader" and "strength_clip" in inputs:
            try:
                parsed_clip = max(-2.0, min(2.0, float(inputs["strength_clip"])))
                if abs(parsed_clip - weight) > 1e-6:
                    clip_weight = parsed_clip
            except (TypeError, ValueError):
                pass
        if abs(weight) < 1e-6 and (clip_weight is None or abs(clip_weight) < 1e-6):
            continue
        matched = (
            by_remote.get(raw_name.casefold())
            or by_rel.get(raw_name.casefold())
            or by_stem.get(Path(raw_name).name.casefold())
        )
        if matched is not None:
            logical_id = f"library:{matched['sha256']}"
            if logical_id in seen_logical:
                continue
            seen_logical.add(logical_id)
            extracted.append({
                "logical_id": logical_id,
                "sha256": matched["sha256"],
                "file_name": matched["file_name"],
                "weight": round(weight, 4),
                "clip_weight": round(clip_weight, 4) if clip_weight is not None else None,
                "enabled": True,
                "trigger_words": list(matched.get("trigger_words") or []),
            })
        else:
            logical_id = f"wf:{Path(raw_name).stem[:60] or node_id}"
            suffix = 2
            while logical_id in seen_logical:
                logical_id = f"wf:{Path(raw_name).stem[:50] or node_id}_{suffix}"
                suffix += 1
            seen_logical.add(logical_id)
            extracted.append({
                "logical_id": logical_id,
                "sha256": None,
                "file_name": raw_name,
                "weight": round(weight, 4),
                "clip_weight": round(clip_weight, 4) if clip_weight is not None else None,
                "enabled": True,
                "trigger_words": [],
            })
        if len(extracted) >= 16:
            break
    if not extracted:
        raise ValueError("工作流中未检测到有效的 LoRA 节点（LoraLoader / LoraLoaderModelOnly）。")
    return extracted


class LoraPresetStore:
    def __init__(self, database: Path, library: LoraLibrary | None = None) -> None:
        self.database = Path(database)
        self.library = library or LoraLibrary(self.database)

    @contextmanager
    def _connection(self):
        self.database.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.database, timeout=15)
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL)")
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _read(conn) -> dict[str, dict[str, Any]]:
        row = conn.execute("SELECT value_json FROM settings WHERE key=?", (PRESETS_KEY,)).fetchone()
        raw = json.loads(row[0]) if row else {}
        return raw if isinstance(raw, dict) else {}

    def _save(self, mutate):
        with _LOCK, self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            records = self._read(conn)
            result = mutate(records)
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES(?,?) "
                "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                (PRESETS_KEY, json.dumps(records, ensure_ascii=False)),
            )
            conn.commit()
            return result

    def _clean_payload(self, payload: LoraPresetWrite) -> dict[str, Any]:
        name = payload.name.strip()
        if not name:
            raise ValueError("套装名称不能为空。")
        cleaned_loras: list[dict[str, Any]] = []
        seen: set[str] = set()
        for entry in payload.loras:
            logical_id = entry.logical_id.strip()
            if logical_id in seen:
                raise ValueError(f"套装内存在重复的 LoRA：{logical_id}")
            seen.add(logical_id)
            file_name = entry.file_name.strip()
            if entry.sha256:
                file_name = remote_file_name(entry.sha256)
                logical_id = f"library:{entry.sha256}"
            elif not file_name:
                raise ValueError("手动 LoRA 必须填写文件名。")
            triggers = list(dict.fromkeys(word.strip() for word in entry.trigger_words if word.strip()))
            cleaned_loras.append({
                "logical_id": logical_id,
                "sha256": entry.sha256,
                "file_name": file_name,
                "weight": float(entry.weight),
                "clip_weight": float(entry.clip_weight) if entry.clip_weight is not None else None,
                "enabled": bool(entry.enabled),
                "trigger_words": triggers,
            })
        cover = payload.cover_image.strip().replace("\\", "/").lstrip("/")
        if ".." in Path(cover).parts:
            cover = ""
        overrides = {
            k: v for k, v in payload.param_overrides.model_dump().items()
            if v is not None and v != ""
        }
        return {
            "name": name,
            "family": payload.family,
            "model_profile_id": payload.model_profile_id.strip(),
            "workflow_profile_id": payload.workflow_profile_id.strip(),
            "loras": cleaned_loras,
            "param_overrides": overrides,
            "cover_image": cover,
            "notes": payload.notes.strip(),
        }

    def _enrich(self, record: dict[str, Any], library_index: dict[str, dict[str, Any]]) -> dict[str, Any]:
        enriched_loras = []
        missing_count = 0
        for item in record.get("loras", []):
            sha = item.get("sha256")
            asset = library_index.get(sha) if sha else None
            present = bool(asset.get("present")) if asset else (not bool(sha))
            if sha and (asset is None or not asset.get("present")):
                missing_count += 1
            enriched_loras.append({
                **item,
                "display_name": (
                    asset["name"]
                    if asset is not None
                    else (Path(str(item.get("file_name") or "")).stem or item.get("logical_id", ""))
                ),
                "in_library": asset is not None,
                "present": present,
            })
        cover = str(record.get("cover_image") or "")
        return {
            **record,
            "loras": enriched_loras,
            "missing_count": missing_count,
            "cover_thumbnail_url": (
                f"/api/v3/gallery/assets/thumbnail?path={quote(cover, safe='/')}&size=640"
                if cover
                else ""
            ),
        }

    def list(self) -> dict[str, Any]:
        with self._connection() as conn:
            records = self._read(conn)
        library_index = {item["sha256"]: item for item in self.library.list()["items"]}
        items = [self._enrich(rec, library_index) for rec in records.values()]
        items.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
        return {"items": items}

    def get(self, preset_id: str) -> dict[str, Any]:
        with self._connection() as conn:
            records = self._read(conn)
        if preset_id not in records:
            raise KeyError(preset_id)
        library_index = {item["sha256"]: item for item in self.library.list()["items"]}
        return self._enrich(records[preset_id], library_index)

    def create(self, payload: LoraPresetWrite) -> dict[str, Any]:
        data = self._clean_payload(payload)
        now = _now_iso()
        preset_id = f"preset_{uuid4().hex[:10]}"
        record = {"id": preset_id, **data, "created_at": now, "updated_at": now}

        def insert(records):
            records[preset_id] = record
            return dict(record)

        saved = self._save(insert)
        library_index = {item["sha256"]: item for item in self.library.list()["items"]}
        return self._enrich(saved, library_index)

    def update(self, preset_id: str, payload: LoraPresetWrite) -> dict[str, Any]:
        data = self._clean_payload(payload)
        now = _now_iso()

        def mutate(records):
            if preset_id not in records:
                raise KeyError(preset_id)
            existing = records[preset_id]
            updated = {
                **existing,
                **data,
                "id": preset_id,
                "created_at": existing.get("created_at") or now,
                "updated_at": now,
            }
            records[preset_id] = updated
            return dict(updated)

        saved = self._save(mutate)
        library_index = {item["sha256"]: item for item in self.library.list()["items"]}
        return self._enrich(saved, library_index)

    def delete(self, preset_id: str) -> dict[str, str]:
        def remove(records):
            if preset_id not in records:
                raise KeyError(preset_id)
            records.pop(preset_id)
            return {"deleted": preset_id}

        return self._save(remove)

    def create_from_gallery_asset(
        self,
        *,
        relative_path: str,
        gallery_service: Any,
        name: str = "",
        notes: str = "",
    ) -> dict[str, Any]:
        from ..storage.runtime_repository import SQLiteRepository

        items = gallery_service.list_assets(limit=1000).get("items", [])
        normalized = Path(relative_path).as_posix()
        asset = next((item for item in items if item.get("path") == normalized), None)
        if asset is None:
            raise KeyError(normalized)

        batch_id = str(asset.get("batch_id") or "")
        model_profile_id = str(asset.get("model_profile") or "")
        workflow_profile_id = ""
        extracted_loras: list[dict[str, Any]] = []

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
                workflow_profile_id = str(run.workflow_profile_id or "")
                prompt_job = run.request_json.get("prompt_job") if isinstance(run.request_json, dict) else {}
                if isinstance(prompt_job, dict):
                    model_profile_id = str(prompt_job.get("model_profile_id") or model_profile_id)
                    raw_loras = prompt_job.get("lora_selection") or []
                    if isinstance(raw_loras, list):
                        for item in raw_loras:
                            if not isinstance(item, dict):
                                continue
                            sha = item.get("sha256")
                            file_name = str(item.get("file_name") or "").strip()
                            if not file_name and not sha:
                                continue
                            extracted_loras.append({
                                "logical_id": str(item.get("logical_id") or (f"library:{sha}" if sha else Path(file_name).stem)),
                                "sha256": sha,
                                "file_name": file_name or remote_file_name(sha),
                                "weight": float(item.get("weight", 1.0)),
                                "clip_weight": float(item["clip_weight"]) if item.get("clip_weight") is not None else None,
                                "enabled": True,
                                "trigger_words": list(item.get("trigger_words") or []),
                            })
                if not extracted_loras and isinstance(run.actual_workflow, dict) and run.actual_workflow:
                    try:
                        extracted_loras = extract_loras_from_workflow(run.actual_workflow, self.library)
                    except ValueError:
                        extracted_loras = []

        if not extracted_loras:
            raise ValueError("该图片没有记录使用过的 LoRA，无法提取为 LoRA 效果套装。")

        family = _infer_family_from_model(model_profile_id)
        default_name = name.strip() or f"{asset.get('project') or '画廊'} · {len(extracted_loras)} LoRA 套装"
        payload = LoraPresetWrite(
            name=default_name[:120],
            family=family,
            model_profile_id=model_profile_id,
            workflow_profile_id=workflow_profile_id,
            loras=[LoraPresetEntry.model_validate(item) for item in extracted_loras],
            cover_image=normalized,
            notes=notes.strip() or f"提取自画廊图片 {Path(normalized).name}",
        )
        return self.create(payload)
