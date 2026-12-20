from __future__ import annotations

from collections.abc import Callable
from copy import deepcopy
from datetime import datetime, timezone
import json
from pathlib import Path
from threading import RLock
from typing import Any
import os
import subprocess

from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository
from anima_prompt_studio.services.gallery_assets import (
    IMAGE_SUFFIXES,
    META_DIR_NAME,
    TRASH_DIR_NAME,
    cleanup_orphaned_meta_files,
    delete_gallery_images_permanently,
    delete_images_permanently,
    move_images_to_trash,
    resolve_gallery_image,
    resolve_gallery_trash_image,
    restore_images_from_trash,
)
from anima_prompt_studio.services.gallery_index import (
    GalleryBatch,
    _batch_from_manifest,
    gallery_batch_from_run,
    load_gallery_batches,
)
from anima_prompt_studio.services.gallery_thumbnail import GalleryThumbnailCache
from anima_prompt_studio.services.gallery_thumbnail import gallery_image_dimensions
from anima_prompt_studio.services.gallery_upscale import (
    GalleryUpscaleCoordinator,
    GalleryUpscaleError,
    GalleryUpscaleManager,
    GalleryUpscaleRenderer,
)
from anima_prompt_studio.domain.execution_models import RemoteAuthType, RemoteCredentials, WorkflowProfile
from anima_prompt_studio_v3.remote.credential_store import CredentialStore, CredentialStoreError
from anima_prompt_studio_v3.remote.connections import http_connection_snapshot
from anima_prompt_studio_v3.remote.result_organizer import ResultOrganizer as V3ResultOrganizer
from anima_prompt_studio_v3.runtime.gallery_refine import DEFAULT_REFINE_DENOISE, GalleryRefineManager


def _gallery_upscale_workflow(repository: SQLiteRepository) -> WorkflowProfile:
    # Preserve a configured upscaler filename, not the old template's generation graph.
    candidates = sorted(repository.list_workflow_profiles(), key=lambda p: not (
        p.id.startswith("20_") or p.display_name.startswith("20_") or "Tile_Upscale" in p.display_name))
    preferred_model = ""
    for profile in candidates:
        if (GalleryUpscaleRenderer.supports(profile)
                and not repository.get_setting("workflow_removed:" + profile.id, False)):
            loader = next(node for node in profile.api_workflow.values()
                          if isinstance(node, dict) and str(node.get("class_type")).casefold() == "upscalemodelloader")
            inputs = loader.get("inputs")
            name = inputs.get("model_name") if isinstance(inputs, dict) else None
            if isinstance(name, str) and name.strip():
                preferred_model = name
                break
    return WorkflowProfile(id="v3_gallery_upscale_1_5x", display_name="画廊 1.5× 超分放大", bindings={},
        api_workflow={
            "1": {"class_type": "LoadImage", "inputs": {}},
            "2": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": preferred_model}},
            "3": {"class_type": "ImageUpscaleWithModel", "inputs": {"image": ["1", 0], "upscale_model": ["2", 0]}},
            "4": {"class_type": "SaveImage", "inputs": {"images": ["3", 0]}},
        })


class V3GalleryUpscaleCoordinator(GalleryUpscaleCoordinator):
    """Keep V2's gallery processing while using V3's frozen HTTP task metadata."""
    def execute(self, **options):
        self._profile = options['remote_profile'].model_copy(deep=True)
        return super().execute(**options)

    def resolve_workflow(self, profile, client):
        info = client.object_info()
        required = {"LoadImage", "UpscaleModelLoader", "ImageUpscaleWithModel", "ImageScale", "SaveImage"}
        missing = sorted(required.difference(info))
        if missing:
            raise GalleryUpscaleError("当前 ComfyUI 缺少画廊放大节点：" + "、".join(missing))
        spec = info["UpscaleModelLoader"].get("input", {}).get("required", {}).get("model_name", [])
        choices = spec[0] if isinstance(spec, (list, tuple)) and spec else []
        if choices == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
            choices = spec[1].get("options")
        if not isinstance(choices, (list, tuple)):
            choices = []
        models = sorted((name for name in choices if isinstance(name, str) and name.strip()),
                        key=lambda name: (name.casefold(), name))
        if not models:
            raise GalleryUpscaleError("当前 ComfyUI 未提供可用的超分模型。请把模型放入 models/upscale_models，刷新服务器后重试。")
        resolved = profile.model_copy(deep=True)
        loader = next(node for node in resolved.api_workflow.values() if node.get("class_type") == "UpscaleModelLoader")
        if loader["inputs"].get("model_name") not in models:
            loader["inputs"]["model_name"] = models[0]
        return resolved

    def _notify(self, run):
        if self._profile.connection_type == 'http':
            run.request_json.setdefault('http_connection', http_connection_snapshot(self._profile))
        return super()._notify(run)


class V2GalleryReadService:
    """Expose the V2 gallery index through a UI-independent V3 boundary."""

    def __init__(
        self,
        v2_database: Path,
        output_root: Path,
        *,
        process_manager: GalleryUpscaleManager | None = None,
        refine_manager: GalleryRefineManager | None = None,
    ) -> None:
        self.database = Path(v2_database).expanduser().resolve()
        self.output_root = Path(output_root).expanduser().resolve()
        self.thumbnail_cache = GalleryThumbnailCache(self.database.parent / "v3_gallery_thumbnails")
        self.process_manager = process_manager
        self.refine_manager = refine_manager
        self.regeneration_service = None
        self._index_path = self.database.with_name(f"{self.database.stem}.gallery-index-v1.json")
        self._index_lock = RLock()
        self._cached_filesystem: dict[str, dict[str, int]] | None = None
        self._cached_payload = self._load_cached_payload()

    @property
    def available(self) -> bool:
        return self.database.is_file()

    def list_assets(
        self,
        *,
        limit: int = 500,
        refresh: bool = False,
        rebuild: bool = False,
    ) -> dict[str, object]:
        """Return a cached gallery snapshot and rebuild it only when requested.

        The web client renders the last good snapshot immediately, then asks for a
        refresh in the background.  This keeps route changes and application
        restarts from blocking on a complete Windows filesystem walk.
        """
        with self._index_lock:
            if self._cached_payload is None or rebuild:
                self._cached_payload = self._build_assets(limit=1000)
                self._cached_filesystem = self._scan_filesystem()
                self._write_cached_payload(self._cached_payload)
            elif refresh:
                self._cached_payload = self._refresh_assets(limit=1000)
                self._write_cached_payload(self._cached_payload)
            return self._slice_cached_payload(self._cached_payload, limit)

    def _build_assets(self, *, limit: int) -> dict[str, object]:
        repository = SQLiteRepository(self.database)
        try:
            batches = load_gallery_batches(repository, self.output_root, limit=limit)
            states = repository.list_gallery_asset_states(self.output_root)
        finally:
            repository.close()

        assets: list[dict[str, Any]] = []
        for batch in batches:
            for path in batch.image_paths:
                asset = self._asset_from_batch(batch, path, states)
                if asset is not None:
                    assets.append(asset)
        assets.sort(key=lambda item: str(item["created_at"]), reverse=True)
        assets = assets[:limit]
        return self._payload(assets)

    def _refresh_assets(self, *, limit: int) -> dict[str, object]:
        current_filesystem = self._scan_filesystem()
        if self._cached_filesystem is None:
            payload = self._build_assets(limit=limit)
            self._cached_filesystem = current_filesystem
            return payload

        old_filesystem = self._cached_filesystem
        changed_paths = {
            relative
            for relative in old_filesystem.keys() | current_filesystem.keys()
            if old_filesystem.get(relative) != current_filesystem.get(relative)
        }
        repository = SQLiteRepository(self.database)
        try:
            states = repository.list_gallery_asset_states(self.output_root)
        finally:
            repository.close()

        if not changed_paths:
            assets = [
                {**item, "state": states.get(str(item.get("path") or ""), "")}
                for item in self._cached_payload.get("items", [])
            ]
        else:
            changed_folders = {_parent_key(relative) for relative in changed_paths}
            assets = [
                {**item, "state": states.get(str(item.get("path") or ""), "")}
                for item in self._cached_payload.get("items", [])
                if str(item.get("path") or "") in current_filesystem
                and _parent_key(str(item.get("path") or "")) not in changed_folders
            ]
            for folder_key in changed_folders:
                assets.extend(self._rebuild_folder_assets(folder_key, current_filesystem, states))

        assets.sort(key=lambda item: str(item["created_at"]), reverse=True)
        self._cached_filesystem = current_filesystem
        return self._payload(assets[:limit])

    def _asset_from_batch(
        self,
        batch: GalleryBatch,
        path: Path,
        states: dict[str, str],
    ) -> dict[str, Any] | None:
        relative = self._relative(path)
        if relative is None:
            return None
        parameters = dict(batch.parameters) if isinstance(batch.parameters, dict) else {}
        integration = parameters.get("integration_metadata")
        if not isinstance(integration, dict):
            integration = {}
        candidate = integration.get("candidate")
        candidate = candidate if isinstance(candidate, dict) else {}
        comparison = integration.get("artist_comparison")
        if isinstance(comparison, dict) and isinstance(comparison.get("seed"), int):
            from anima_prompt_studio_v3.core.seeds import display_seed
            comparison = {**comparison, "seed": display_seed(comparison["seed"])}
        comparison = comparison if isinstance(comparison, dict) else None
        try:
            stat = path.stat()
        except OSError:
            return None
        width, height = gallery_image_dimensions(
            path,
            _positive_int(parameters.get("width")) or 0,
            _positive_int(parameters.get("height")) or 0,
        )
        return {
            "id": relative,
            "path": relative,
            "name": path.name,
            "project": batch.project_name,
            "model_profile": batch.model_profile_id,
            "batch_id": batch.run_id,
            "batch_title": batch.title,
            "created_at": batch.created_at.isoformat(),
            "positive_prompt": batch.positive_prompt,
            "negative_prompt": str(parameters.get("negative_prompt") or ""),
            "width": width or None,
            "height": height or None,
            "byte_size": stat.st_size,
            "generation_params": _gallery_generation_params(parameters),
            "source": "external" if batch.run_id.startswith("folder:") else "generated",
            "state": states.get(relative, ""),
            "candidate": {
                "id": str(candidate.get("id") or ""),
                "lane": str(candidate.get("lane") or ""),
                "versions": candidate.get("versions") if isinstance(candidate.get("versions"), dict) else {},
            },
            "artist_comparison": comparison,
            "content_url": f"/api/v3/gallery/assets/content?path={_query_value(relative)}",
            "thumbnail_url": f"/api/v3/gallery/assets/thumbnail?path={_query_value(relative)}&size=640",
        }

    def _rebuild_folder_assets(
        self,
        folder_key: str,
        filesystem: dict[str, dict[str, int]],
        states: dict[str, str],
    ) -> list[dict[str, Any]]:
        folder = self.output_root if folder_key == "." else self.output_root.joinpath(*Path(folder_key).parts)
        image_paths = [
            self.output_root.joinpath(*Path(relative).parts)
            for relative in filesystem
            if _parent_key(relative) == folder_key
        ]
        indexed: list[dict[str, Any]] = []
        tracked: set[str] = set()
        folder_keys: dict[str, Path] = {}
        for path in image_paths:
            try:
                folder_keys[str(path.resolve()).casefold()] = path
            except OSError:
                continue

        # 1. Tracked SQLite generation runs (supports multiple batches sharing a daily folder).
        if self.database.is_file() and folder_keys:
            try:
                folder_resolved = folder.resolve()
            except OSError:
                folder_resolved = folder
            repository = SQLiteRepository(self.database)
            try:
                for run in repository.list_generation_runs(limit=1000):
                    if run.output_dir:
                        try:
                            if Path(run.output_dir).resolve() != folder_resolved:
                                continue
                        except OSError:
                            continue
                    artifacts = repository.list_generation_artifacts(run.id)
                    matching_paths: list[Path] = []
                    for artifact in artifacts:
                        try:
                            key = str(Path(artifact.local_path).resolve()).casefold()
                        except OSError:
                            continue
                        if key in folder_keys:
                            matching_paths.append(folder_keys[key])
                    if not matching_paths:
                        continue
                    batch = gallery_batch_from_run(run, matching_paths)
                    if batch is None:
                        continue
                    for path in batch.image_paths:
                        asset = self._asset_from_batch(batch, path, states)
                        if asset is not None and str(asset["path"]) not in tracked:
                            indexed.append(asset)
                            tracked.add(str(asset["path"]))
            finally:
                repository.close()

        # 2. Independent sidecar manifests under .anima_meta/ (when DB has no row or was reset).
        if any(self._relative(path) not in tracked for path in image_paths):
            meta_dir = self.output_root / META_DIR_NAME
            if meta_dir.is_dir():
                try:
                    meta_manifests = sorted(
                        (path for path in meta_dir.glob("*.manifest.json") if path.is_file()),
                        key=lambda path: path.stat().st_mtime,
                        reverse=True,
                    )
                except OSError:
                    meta_manifests = []
                for manifest_path in meta_manifests:
                    if all(self._relative(path) in tracked for path in image_paths):
                        break
                    batch = _batch_from_manifest(manifest_path, self.output_root)
                    if batch is None:
                        continue
                    for path in batch.image_paths:
                        try:
                            key = str(path.resolve()).casefold()
                        except OSError:
                            continue
                        if key not in folder_keys:
                            continue
                        asset = self._asset_from_batch(batch, path, states)
                        if asset is not None and str(asset["path"]) not in tracked:
                            indexed.append(asset)
                            tracked.add(str(asset["path"]))

        # 3. Legacy per-folder manifest.json (historical 5-level folders).
        manifest = folder / "manifest.json"
        if manifest.is_file() and any(self._relative(path) not in tracked for path in image_paths):
            batch = _batch_from_manifest(manifest, self.output_root)
            if batch is not None:
                for path in batch.image_paths:
                    asset = self._asset_from_batch(batch, path, states)
                    if asset is not None and str(asset["path"]) not in tracked:
                        indexed.append(asset)
                        tracked.add(str(asset["path"]))

        extras = [path for path in image_paths if self._relative(path) not in tracked]
        if extras:
            try:
                relative_folder = folder.relative_to(self.output_root)
                project = relative_folder.parts[0] if relative_folder.parts else "未分类"
                model = next((part for part in relative_folder.parts if part.startswith("anima_")), "")
                created = datetime.fromtimestamp(max(path.stat().st_mtime for path in extras)).astimezone()
            except (OSError, ValueError):
                return indexed
            batch = GalleryBatch(
                run_id="folder:" + str(folder.resolve()),
                output_dir=folder,
                created_at=created,
                project_name=project,
                model_profile_id=model,
                image_paths=extras,
            )
            for path in extras:
                asset = self._asset_from_batch(batch, path, states)
                if asset is not None:
                    indexed.append(asset)
        return indexed

    def _scan_filesystem(self) -> dict[str, dict[str, int]]:
        signatures: dict[str, dict[str, int]] = {}
        if not self.output_root.is_dir():
            return signatures
        for folder_name, directory_names, file_names in os.walk(self.output_root):
            directory_names[:] = [
                name for name in directory_names if name not in {TRASH_DIR_NAME, META_DIR_NAME}
            ]
            folder = Path(folder_name)
            manifest_mtime = 0
            manifest_size = 0
            if "manifest.json" in file_names:
                try:
                    manifest_stat = (folder / "manifest.json").stat()
                    manifest_mtime = manifest_stat.st_mtime_ns
                    manifest_size = manifest_stat.st_size
                except OSError:
                    pass
            for name in file_names:
                if Path(name).suffix.casefold() not in IMAGE_SUFFIXES:
                    continue
                path = folder / name
                try:
                    stat = path.stat()
                    relative = path.relative_to(self.output_root).as_posix()
                except (OSError, ValueError):
                    continue
                signatures[relative] = {
                    "mtime_ns": stat.st_mtime_ns,
                    "size": stat.st_size,
                    "manifest_mtime_ns": manifest_mtime,
                    "manifest_size": manifest_size,
                }
        return signatures

    def _payload(self, assets: list[dict[str, Any]]) -> dict[str, object]:
        return {
            "root": str(self.output_root),
            "items": assets,
            "projects": sorted({str(item["project"]) for item in assets}),
            "models": sorted({str(item["model_profile"]) for item in assets if item["model_profile"]}),
            "trash_count": self._trash_count(),
            "indexed_at": datetime.now(timezone.utc).isoformat(),
        }

    def _slice_cached_payload(self, payload: dict[str, object], limit: int) -> dict[str, object]:
        result = deepcopy(payload)
        items = result.get("items")
        if isinstance(items, list):
            result["items"] = items[:limit]
            result["projects"] = sorted({str(item["project"]) for item in result["items"]})
            result["models"] = sorted({str(item["model_profile"]) for item in result["items"] if item.get("model_profile")})
        result["processing"] = self.process_configuration()
        return result

    def _load_cached_payload(self) -> dict[str, object] | None:
        try:
            envelope = json.loads(self._index_path.read_text(encoding="utf-8"))
        except (OSError, TypeError, ValueError, json.JSONDecodeError):
            return None
        if (
            not isinstance(envelope, dict)
            or envelope.get("schema") != 2
            or envelope.get("database") != str(self.database)
            or envelope.get("output_root") != str(self.output_root)
            or not isinstance(envelope.get("payload"), dict)
            or not isinstance(envelope["payload"].get("items"), list)
            or not isinstance(envelope.get("filesystem"), dict)
        ):
            return None
        filesystem = envelope["filesystem"]
        if not all(isinstance(path, str) and isinstance(signature, dict) for path, signature in filesystem.items()):
            return None
        self._cached_filesystem = filesystem
        return envelope["payload"]

    def _write_cached_payload(self, payload: dict[str, object]) -> None:
        envelope = {
            "schema": 2,
            "database": str(self.database),
            "output_root": str(self.output_root),
            "payload": payload,
            "filesystem": self._cached_filesystem or {},
        }
        temporary = self._index_path.with_suffix(self._index_path.suffix + ".tmp")
        try:
            temporary.write_text(json.dumps(envelope, ensure_ascii=False), encoding="utf-8")
            temporary.replace(self._index_path)
        except OSError:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    def _update_cached_payload(self, update: Callable[[dict[str, object]], None]) -> None:
        with self._index_lock:
            if self._cached_payload is None:
                return
            update(self._cached_payload)
            items = self._cached_payload.get("items")
            if isinstance(items, list):
                self._cached_payload["projects"] = sorted({str(item["project"]) for item in items})
                self._cached_payload["models"] = sorted({str(item["model_profile"]) for item in items if item.get("model_profile")})
            self._cached_payload["indexed_at"] = datetime.now(timezone.utc).isoformat()
            self._write_cached_payload(self._cached_payload)

    def _invalidate_cached_payload(self) -> None:
        with self._index_lock:
            self._cached_payload = None
            self._cached_filesystem = None
            try:
                self._index_path.unlink(missing_ok=True)
            except OSError:
                pass

    def resolve_content(self, relative_path: str) -> Path | None:
        return resolve_gallery_image(relative_path, self.output_root)

    def resolve_thumbnail(self, relative_path: str, size: int) -> Path | None:
        source = self.resolve_content(relative_path)
        return self.thumbnail_cache.thumbnail(source, size) if source is not None else None

    def set_state(self, relative_paths: list[str], state: str) -> dict[str, object]:
        valid = self._valid_relative_paths(relative_paths)
        repository = SQLiteRepository(self.database)
        try:
            repository.set_gallery_asset_states(self.output_root, valid, state)
        finally:
            repository.close()
        valid_set = set(valid)

        def update_states(payload: dict[str, object]) -> None:
            for item in payload.get("items", []):
                if item.get("path") in valid_set:
                    item["state"] = state

        self._update_cached_payload(update_states)
        return {"updated": valid, "state": state}

    def move_to_trash(self, relative_paths: list[str]) -> dict[str, object]:
        requested = list(dict.fromkeys(Path(path).as_posix() for path in relative_paths if path))
        locked = self._locked_process_paths()
        valid: list[tuple[str, Path]] = []
        failed: list[dict[str, str]] = []
        for relative in requested:
            if relative.casefold() in locked:
                failed.append({"path": relative, "error": "图片正在处理或等待处理，不能移入回收站"})
                continue
            resolved = resolve_gallery_image(relative, self.output_root)
            if resolved is None:
                failed.append({"path": relative, "error": "图片不存在、越界或不在画廊中"})
                continue
            valid.append((relative, resolved))
        moved, move_failed = move_images_to_trash([path for _, path in valid], self.output_root)
        moved_originals = {
            relative for relative, source in valid
            if not source.exists() and not any(failed_path.resolve() == source.resolve() for failed_path, _ in move_failed)
        }
        failed.extend({"path": str(path), "error": error} for path, error in move_failed)
        if moved_originals:
            repository = SQLiteRepository(self.database)
            try:
                repository.set_gallery_asset_states(self.output_root, sorted(moved_originals), "")
            finally:
                repository.close()
            moved_set = set(moved_originals)

            def remove_moved(payload: dict[str, object]) -> None:
                payload["items"] = [item for item in payload.get("items", []) if item.get("path") not in moved_set]
                payload["trash_count"] = int(payload.get("trash_count") or 0) + len(moved_set)
                if self._cached_filesystem is not None:
                    for relative in moved_set:
                        self._cached_filesystem.pop(relative, None)

            self._update_cached_payload(remove_moved)
        return {
            "moved": sorted(moved_originals),
            "trash_paths": sorted(path.relative_to(self.output_root / TRASH_DIR_NAME).as_posix() for path in moved),
            "failed": failed,
        }

    def delete_permanently(self, relative_paths: list[str]) -> dict[str, object]:
        requested = list(dict.fromkeys(Path(path).as_posix() for path in relative_paths if path))
        locked = self._locked_process_paths()
        valid: list[tuple[str, Path]] = []
        failed: list[dict[str, str]] = []
        for relative in requested:
            if relative.casefold() in locked:
                failed.append({"path": relative, "error": "图片正在处理或等待处理，不能永久删除"})
                continue
            resolved = resolve_gallery_image(relative, self.output_root)
            if resolved is None:
                failed.append({"path": relative, "error": "图片不存在、越界或不在画廊中"})
                continue
            valid.append((relative, resolved))
        self.thumbnail_cache.purge_many([(path, ()) for _, path in valid])
        deleted, delete_failed = delete_gallery_images_permanently([path for _, path in valid], self.output_root)
        deleted_keys = {str(path.resolve()).casefold() for path in deleted}
        deleted_originals = sorted(
            relative for relative, path in valid
            if str(path.resolve()).casefold() in deleted_keys
        )
        failed.extend({"path": str(path), "error": error} for path, error in delete_failed)
        if deleted_originals:
            repository = SQLiteRepository(self.database)
            try:
                repository.set_gallery_asset_states(self.output_root, deleted_originals, "")
            finally:
                repository.close()
            deleted_set = set(deleted_originals)

            def remove_deleted(payload: dict[str, object]) -> None:
                payload["items"] = [item for item in payload.get("items", []) if item.get("path") not in deleted_set]
                if self._cached_filesystem is not None:
                    for relative in deleted_set:
                        self._cached_filesystem.pop(relative, None)

            self._update_cached_payload(remove_deleted)
            self._cleanup_orphaned_meta(deleted_originals)
        return {"deleted": deleted_originals, "failed": failed}

    def list_trash(self, *, limit: int = 500) -> dict[str, object]:
        trash_root = self.output_root / TRASH_DIR_NAME
        items: list[dict[str, object]] = []
        total_count = 0
        if trash_root.is_dir():
            try:
                all_paths = sorted(
                    (path for path in trash_root.rglob("*") if path.is_file() and path.suffix.casefold() in IMAGE_SUFFIXES),
                    key=lambda path: path.stat().st_mtime,
                    reverse=True,
                )
            except OSError:
                all_paths = []
            total_count = len(all_paths)
            resolved_trash_root = trash_root.resolve()
            for path in all_paths[:limit]:
                try:
                    relative = path.resolve().relative_to(resolved_trash_root).as_posix()
                    parts = Path(relative).parts
                    original = Path(*parts[1:]).as_posix() if len(parts) > 1 else path.name
                    stat = path.stat()
                except (OSError, ValueError):
                    continue
                items.append({
                    "id": relative,
                    "path": relative,
                    "original_path": original,
                    "name": path.name,
                    "byte_size": stat.st_size,
                    "created_at": stat.st_mtime,
                    "content_url": f"/api/v3/gallery/trash/content?path={_query_value(relative)}",
                    "thumbnail_url": f"/api/v3/gallery/trash/thumbnail?path={_query_value(relative)}&size=640",
                })
        return {"items": items, "trash_count": total_count, "has_more": total_count > len(items)}

    def restore_from_trash(self, relative_paths: list[str]) -> dict[str, object]:
        requested = list(dict.fromkeys(Path(path).as_posix() for path in relative_paths if path))
        resolved = [
            path for relative in requested
            if (path := resolve_gallery_trash_image(relative, self.output_root)) is not None
        ]
        restored, failed = restore_images_from_trash(resolved, self.output_root)
        failed_sources = {path.resolve() for path, _ in failed}
        restored_sources = [path.relative_to(self.output_root / TRASH_DIR_NAME).as_posix()
                            for path in resolved if path.resolve() not in failed_sources]
        if restored:
            self._invalidate_cached_payload()
        return {
            "restored": [path.relative_to(self.output_root).as_posix() for path in restored],
            "restored_trash_paths": restored_sources,
            "failed": [{"path": str(path), "error": error} for path, error in failed],
        }

    def delete_from_trash(self, relative_paths: list[str]) -> dict[str, object]:
        requested = list(dict.fromkeys(Path(path).as_posix() for path in relative_paths if path))
        resolved: list[Path] = []
        purge_entries: list[tuple[Path, tuple[Path, ...]]] = []
        for relative in requested:
            path = resolve_gallery_trash_image(relative, self.output_root)
            if path is None:
                continue
            parts = Path(relative).parts
            aliases = (self.output_root.joinpath(*parts[1:]),) if len(parts) > 1 else ()
            purge_entries.append((path, aliases))
            resolved.append(path)
        self.thumbnail_cache.purge_many(purge_entries)
        deleted, failed = delete_images_permanently(resolved, self.output_root)
        if deleted:
            deleted_count = len(deleted)
            self._update_cached_payload(lambda payload: payload.update({
                "trash_count": max(0, int(payload.get("trash_count") or 0) - deleted_count),
            }))
        trash_root = (self.output_root / TRASH_DIR_NAME).resolve()
        deleted_relatives = [path.relative_to(trash_root).as_posix() for path in deleted]
        if deleted_relatives:
            deleted_originals = [
                Path(*Path(rel).parts[1:]).as_posix()
                for rel in deleted_relatives
                if len(Path(rel).parts) > 1
            ]
            self._cleanup_orphaned_meta(deleted_originals)
        return {
            "deleted": deleted_relatives,
            "failed": [{"path": str(path), "error": error} for path, error in failed],
        }

    def empty_trash(self) -> dict[str, object]:
        """Permanently delete every image currently inside the gallery trash directory."""
        trash_root = (self.output_root / TRASH_DIR_NAME).resolve()
        if not trash_root.is_dir():
            self._update_cached_payload(lambda payload: payload.update({"trash_count": 0}))
            return {"deleted_count": 0, "failed": [], "trash_count": 0}
        try:
            all_paths = [
                path for path in trash_root.rglob("*")
                if path.is_file() and path.suffix.casefold() in IMAGE_SUFFIXES
            ]
        except OSError:
            all_paths = []
        if not all_paths:
            self._update_cached_payload(lambda payload: payload.update({"trash_count": 0}))
            return {"deleted_count": 0, "failed": [], "trash_count": 0}

        purge_entries: list[tuple[Path, tuple[Path, ...]]] = []
        original_relatives: list[str] = []
        for path in all_paths:
            try:
                rel = path.resolve().relative_to(trash_root)
                aliases = (self.output_root.joinpath(*rel.parts[1:]),) if len(rel.parts) > 1 else ()
                if len(rel.parts) > 1:
                    original_relatives.append(Path(*rel.parts[1:]).as_posix())
            except (OSError, ValueError):
                aliases = ()
            purge_entries.append((path, aliases))

        self.thumbnail_cache.purge_many(purge_entries)
        deleted, failed = delete_images_permanently(all_paths, self.output_root)
        remaining = max(0, len(all_paths) - len(deleted))
        self._update_cached_payload(lambda payload: payload.update({"trash_count": remaining}))
        if deleted and original_relatives:
            self._cleanup_orphaned_meta(original_relatives, trash_originals=set() if remaining == 0 else None)
        return {
            "deleted_count": len(deleted),
            "failed": [{"path": str(path), "error": error} for path, error in failed],
            "trash_count": remaining,
        }

    def _cleanup_orphaned_meta(
        self,
        original_relatives: list[str],
        *,
        trash_originals: set[str] | None = None,
    ) -> int:
        if not original_relatives:
            return 0
        target_keys = {Path(rel).as_posix().casefold() for rel in original_relatives if rel}
        if not target_keys:
            return 0
        run_ids: set[str] = set()
        root = self.output_root.expanduser().resolve()
        try:
            repository = SQLiteRepository(self.database)
            try:
                rows = repository.connection.execute(
                    "SELECT generation_run_id, payload_json FROM generation_artifacts"
                ).fetchall()
                for row in rows:
                    try:
                        payload = json.loads(row["payload_json"])
                        local_path = payload.get("local_path")
                        if not isinstance(local_path, str) or not local_path:
                            continue
                        rel = Path(local_path).expanduser().resolve().relative_to(root).as_posix().casefold()
                        if rel in target_keys and row["generation_run_id"]:
                            run_ids.add(str(row["generation_run_id"]))
                    except (OSError, ValueError, TypeError):
                        continue
            finally:
                repository.close()
        except Exception:
            pass
        if not run_ids:
            return 0
        return cleanup_orphaned_meta_files(self.output_root, run_ids, trash_originals=trash_originals)

    def reveal(self, relative_path: str) -> bool:
        """Open the local file manager only for a validated gallery asset."""
        path = self.resolve_content(relative_path)
        if path is None or os.name != "nt":
            return False
        try:
            subprocess.Popen(
                ["explorer.exe", f"/select,{path}"],
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError:
            return False
        return True

    def resolve_trash_content(self, relative_path: str) -> Path | None:
        return resolve_gallery_trash_image(relative_path, self.output_root)

    def resolve_trash_thumbnail(self, relative_path: str, size: int) -> Path | None:
        source = self.resolve_trash_content(relative_path)
        return self.thumbnail_cache.thumbnail(source, size) if source is not None else None

    def _valid_relative_paths(self, relative_paths: list[str]) -> list[str]:
        valid: list[str] = []
        for raw in relative_paths:
            path = resolve_gallery_image(raw, self.output_root)
            if path is not None:
                valid.append(path.relative_to(self.output_root).as_posix())
        return sorted(set(valid))

    def _locked_process_paths(self) -> set[str]:
        active_states = {"queued", "starting", "connecting", "preparing", "running", "downloading"}
        repository = SQLiteRepository(self.database)
        try:
            jobs = repository.list_gallery_process_jobs(self.output_root, limit=1000)
        finally:
            repository.close()
        return {
            str(job.get("sourcePath") or "").casefold()
            for job in jobs
            if str(job.get("state") or "") in active_states and job.get("sourcePath")
        }

    def _trash_count(self) -> int:
        trash_root = self.output_root / TRASH_DIR_NAME
        if not trash_root.is_dir():
            return 0
        try:
            return sum(1 for path in trash_root.rglob("*") if path.is_file() and path.suffix.casefold() in IMAGE_SUFFIXES)
        except OSError:
            return 0

    def process_configuration(self) -> dict[str, object]:
        result = self.process_manager.configuration_payload() if self.process_manager else {
                "available": False,
                "reason": "画廊处理队列尚未配置。",
            }
        result.update(
            regenAvailable=self.regeneration_service is not None,
            regenReason="" if self.regeneration_service else "统一生成队列尚未配置。",
            regenWorkflowName="沿用原图生成条件",
            regenMaxCount=4,
            refineAvailable=self.refine_manager is not None and bool(result.get("available")),
            refineDefaultDenoise=DEFAULT_REFINE_DENOISE,
        )
        return result

    def list_process_jobs(self) -> dict[str, object]:
        return {
            "jobs": (self.regeneration_service.list_jobs() if self.regeneration_service else [])
                    + (self.refine_manager.list_jobs() if self.refine_manager else [])
                    + (self.process_manager.list_jobs() if self.process_manager else []),
            "processing": self.process_configuration(),
        }

    def submit_process(
        self,
        relative_paths: list[str],
        operation: str,
        count: int = 1,
        *,
        idempotency_key: str | None = None,
        denoise: float = DEFAULT_REFINE_DENOISE,
    ) -> dict[str, object]:
        from ...runtime.generation_queue import GenerationQueueError
        if operation == "regenerate" and self.regeneration_service is None:
            raise GalleryUpscaleError("统一生成队列尚未配置，无法沿用原图生成条件。")
        if operation == "regenerate" and (not idempotency_key or not idempotency_key.strip() or len(idempotency_key) > 256):
            raise GalleryUpscaleError("再生成必须提供 1–256 个字符的 Idempotency-Key。")
        if operation == "upscale_refine" and self.refine_manager is None:
            raise GalleryUpscaleError("原模型精修放大队列尚未配置。")
        if operation == "upscale" and self.process_manager is None:
            raise GalleryUpscaleError("画廊处理队列尚未配置。")
        indexed = {item["path"]: item for item in self.list_assets(limit=1000)["items"]}
        jobs: list[dict[str, object]] = []
        failed: list[dict[str, str]] = []
        for relative in dict.fromkeys(Path(path).as_posix() for path in relative_paths if path):
            source = resolve_gallery_image(relative, self.output_root)
            item = indexed.get(relative)
            if source is None or item is None:
                failed.append({"path": relative, "error": "画廊中找不到待处理图片"})
                continue
            legacy_asset = {
                "path": relative,
                "project": item["project"],
                "model": item["model_profile"] or "anima_base_v1",
                "prompt": item["positive_prompt"],
                "width": item["width"],
                "height": item["height"],
                "parameters": {
                    "generation_params": dict(item.get("generation_params") or {}),
                    "negative_prompt": item.get("negative_prompt") or "",
                    "integration_metadata": {
                        "candidate": dict(item.get("candidate") or {}),
                        **(
                            {"artist_comparison": dict(item["artist_comparison"])}
                            if isinstance(item.get("artist_comparison"), dict)
                            else {}
                        ),
                    },
                },
            }
            try:
                if operation == "regenerate":
                    jobs.append(self.regeneration_service.submit(item, count, idempotency_key))
                elif operation == "upscale":
                    jobs.append(self.process_manager.submit(source, relative, legacy_asset))
                elif operation == "upscale_refine":
                    jobs.append(self.refine_manager.submit(source, relative, item, denoise=denoise))
                else:
                    raise ValueError("不支持的画廊处理操作。")
            except (GalleryUpscaleError, GenerationQueueError, ValueError, KeyError) as exc:
                failed.append({"path": relative, "error": str(exc)})
        return {"jobs": jobs, "failed": failed}

    def process_action(self, job_id: str, action: str) -> dict[str, object]:
        if self.regeneration_service and any(job["id"] == job_id for job in self.regeneration_service.list_jobs()):
            if action == "cancel":
                return {"job": self.regeneration_service.cancel(job_id)}
            raise GalleryUpscaleError("请在生成任务页查看执行状态；需要新图片时从原图重新发起再生成。")
        if self.refine_manager and any(job["id"] == job_id for job in self.refine_manager.list_jobs()):
            if action == "cancel":
                return {"job": self.refine_manager.cancel(job_id)}
            if action == "clear_completed":
                return {"cleared": self.refine_manager.clear_completed()}
            raise GalleryUpscaleError("原模型精修任务不支持此操作。")
        if self.process_manager is None:
            raise GalleryUpscaleError("画廊处理队列尚未配置。")
        if action == "cancel":
            return {"job": self.process_manager.cancel(job_id)}
        if action == "retry":
            return {"job": self.process_manager.retry(job_id)}
        if action == "clear_completed":
            cleared = self.process_manager.clear_completed()
            if self.refine_manager is not None:
                cleared += self.refine_manager.clear_completed()
            return {"cleared": cleared}
        raise ValueError("不支持的任务操作。")

    def shutdown(self, *, timeout: float = 10.0) -> bool:
        ok = self.process_manager.shutdown(timeout=timeout) if self.process_manager else True
        if self.refine_manager is not None:
            ok = self.refine_manager.shutdown(timeout=timeout) and ok
        return ok

    def _relative(self, path: Path) -> str | None:
        try:
            resolved = path.resolve()
            resolved.relative_to(self.output_root)
        except (OSError, ValueError):
            return None
        if resolve_gallery_image(resolved.relative_to(self.output_root).as_posix(), self.output_root) is None:
            return None
        return resolved.relative_to(self.output_root).as_posix()


def build_v2_gallery_service(
    v2_database: Path,
    *,
    credential_store: CredentialStore | None = None,
) -> V2GalleryReadService:
    database = Path(v2_database).expanduser().resolve()
    repository = SQLiteRepository(database)
    manager: GalleryUpscaleManager | None = None
    try:
        output_root = Path(repository.get_setting(
            "generation_output_root",
            str(Path.home() / "Pictures" / "AnimaPromptStudio"),
        ))
        upscale_workflow = _gallery_upscale_workflow(repository)
    finally:
        repository.close()
    from anima_prompt_studio_v3.remote.connections import connection_factory, client_for_connection
    store = credential_store or CredentialStore()

    def coordinator_factory(**options):
        connections = []
        def open_connection(profile):
            connection = connection_factory(profile)
            connections[:] = [connection]
            return connection
        options["organizer"] = V3ResultOrganizer(output_root)
        return V3GalleryUpscaleCoordinator(
            tunnel_factory=open_connection,
            client_factory=lambda _url: client_for_connection(connections[0], identity_database=database),
            **options,
        )

    def resolve_connection():
        current_repository = SQLiteRepository(database)
        try:
            selected_id = str(current_repository.get_setting("last_remote_profile_id", "") or "")
            enabled = current_repository.list_remote_profiles(enabled_only=True)
            current = next((item for item in enabled if item.id == selected_id), enabled[0] if enabled else None)
            if current is None:
                return None, RemoteCredentials()
            if current.connection_type == "http":
                key = store.read_comfy_api_key(current.http_session_id)
                if current.http_auth_required and not key:
                    return None, RemoteCredentials()
                return current, RemoteCredentials(comfy_api_key=key)
            if current.connection_type == "ssh" and current.auth_type == RemoteAuthType.PASSWORD:
                return current, RemoteCredentials(password=store.read_password(current.id))
            return current, RemoteCredentials()
        except CredentialStoreError:
            return None, RemoteCredentials()
        finally:
            current_repository.close()

    remote_profile, credentials = resolve_connection()
    manager = GalleryUpscaleManager(database, output_root, allow_legacy_regeneration=False,
                                   coordinator_factory=coordinator_factory, connection_resolver=resolve_connection)
    manager.configure(remote_profile, upscale_workflow, credentials)
    refine_manager = GalleryRefineManager(database, output_root, connection_resolver=resolve_connection)
    return V2GalleryReadService(database, output_root, process_manager=manager, refine_manager=refine_manager)


def _positive_int(value: object) -> int | None:
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _parent_key(relative_path: str) -> str:
    parent = Path(relative_path).parent.as_posix()
    return parent or "."


def _query_value(value: str) -> str:
    from urllib.parse import quote

    return quote(value, safe="")


def _gallery_generation_params(parameters: dict[str, Any]) -> dict[str, object]:
    """Return only the display-safe generation controls stored by V2 manifests."""
    from anima_prompt_studio_v3.core.seeds import display_seed
    integration = parameters.get("integration_metadata")
    process = integration.get("image_process") if isinstance(integration, dict) else None
    if isinstance(process, dict) and process.get("diffusion_redraw") is False:
        return {}  # Image super-resolution did not execute the DTO's sampling defaults.
    nested = parameters.get("generation_params")
    source = nested if isinstance(nested, dict) else parameters
    keys = ("steps", "cfg", "sampler", "scheduler", "seed", "batch_size", "width", "height")
    return {
        key: display_seed(source[key]) if key == "seed" and isinstance(source[key], int) else source[key]
        for key in keys
        if key in source and isinstance(source[key], (str, int, float, bool))
    }
