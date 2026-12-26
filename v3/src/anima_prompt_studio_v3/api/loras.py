"""User-supplied local assets and background preparation of the chosen environment."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from contextvars import Context
from copy import deepcopy
import hashlib
import json
import os
import time
from threading import Lock
from typing import Any, Literal
from uuid import uuid4

from fastapi import Depends, File, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..remote.comfy_client import ComfyAPIError
from ..remote.connections import connection_factory, client_for_connection, read_runtime_identity
from ..runtime.lora_library import LoraLibrary, remote_file_name
from ..runtime.lora_presets import LoraPresetStore, LoraPresetWrite, extract_loras_from_workflow
from ..runtime.workflow_catalog import TTL, WorkflowCatalog, fingerprint


class LoraEdit(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str | None = Field(default=None, min_length=1, max_length=200)
    family: Literal['anima', 'moss', 'krea', 'sdxl', 'unknown'] | None = None
    category: Literal['style', 'detail', 'slider', 'effect', 'background', 'pose_r18', 'character', 'other'] | None = None
    subcategory: str | None = Field(default=None, max_length=60)
    conflict_group: str | None = Field(default=None, max_length=60)
    turbo_compat: Literal['', 'good', 'caution', 'avoid'] | None = None
    recommended_models: str | None = Field(default=None, max_length=120)
    cover_image: str | None = Field(default=None, max_length=500)
    summary: str | None = Field(default=None, max_length=240)
    weight_hint: str | None = Field(default=None, max_length=200)
    notes: str | None = Field(default=None, max_length=2000)
    tags: list[str] | None = Field(default=None, max_length=32)
    favorite: bool | None = None
    model_profiles: list[str] | None = Field(default=None, max_length=100)
    trigger_words: list[str] | None = Field(default=None, max_length=32)
    weight: float | None = Field(default=None, ge=-6, le=6)
    clip_weight: float | None = Field(default=None, ge=-6, le=6)


class LoraBatchEdit(BaseModel):
    model_config = ConfigDict(extra='forbid')
    sha256s: list[str] = Field(min_length=1, max_length=300)
    family: Literal['anima', 'moss', 'krea', 'sdxl', 'unknown'] | None = None
    category: Literal['style', 'detail', 'slider', 'effect', 'background', 'pose_r18', 'character', 'other'] | None = None
    subcategory: str | None = Field(default=None, max_length=60)
    conflict_group: str | None = Field(default=None, max_length=60)
    turbo_compat: Literal['', 'good', 'caution', 'avoid'] | None = None
    recommended_models: str | None = Field(default=None, max_length=120)
    favorite: bool | None = None


class LoraSyncRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    sha256s: list[str] = Field(min_length=1, max_length=256)


class LoraPresetFromGalleryRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    path: str = Field(min_length=1, max_length=1000)
    name: str = Field(default='', max_length=120)
    notes: str = Field(default='', max_length=1000)


class LoraPresetFromWorkflowRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=120)
    family: Literal['anima', 'moss', 'krea', 'sdxl', 'unknown'] = 'anima'
    model_profile_id: str = Field(default='', max_length=120)
    workflow_profile_id: str = Field(default='', max_length=120)
    workflow: dict[str, Any]
    notes: str = Field(default='', max_length=1000)


class LoraSyncJobs:
    def __init__(self, library, manager, client=None):
        self.library, self.manager, self.client = library, manager, client
        self.jobs, self.active = {}, {}
        self._known_installed: dict[tuple[str, tuple], set[str]] = {}
        self.lock = Lock()
        self.executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix='lora-sync')

    def close(self):
        self.executor.shutdown(wait=False, cancel_futures=True)

    def get(self, job_id):
        with self.lock:
            return deepcopy(self.jobs[job_id])

    def _update(self, job_id, **fields):
        with self.lock:
            self.jobs[job_id].update(fields)

    def _signature(self, remote_id):
        return (fingerprint(self.manager.remote(remote_id)),
                self.manager._read('environment_epoch:' + remote_id, 0))

    def identity(self, remote_id):
        remote = self.manager.remote(remote_id)
        stamp = (fingerprint(remote), self.manager._read('environment_epoch:' + remote_id, 0))
        if not remote.enabled or not remote.connection_ready:
            raise ComfyAPIError('当前连接不可用，请重新准备 LoRA。', code='lora_connection_unavailable')
        if remote.connection_type == 'http' and remote.http_base_url.startswith('https://'):
            # Readiness checks run on focus and before submit, outside of any
            # generation preparation deadline. The shared identity guard records a restart.
            Context().run(self._probe_identity, remote)
        if self._signature(remote_id) != stamp:
            raise ComfyAPIError('当前连接已变化，请重新准备 LoRA。', code='lora_connection_changed')
        signature = hashlib.sha256(json.dumps(stamp, separators=(',', ':')).encode()).hexdigest()
        return {'signature': signature}

    def _probe_identity(self, remote):
        with connection_factory(remote) as connection:
            connection.open()
            client = client_for_connection(connection, identity_database=self.manager.database, timeout=(3, 5))
            with closing(client.session):
                # Raw HTTPS imports can also address the authenticated Colab gateway.
                if not read_runtime_identity(client, remote.model_copy(update={'http_gateway': True})):
                    raise ComfyAPIError('无法确认云端运行时，请重新准备 LoRA。', code='runtime_identity_unavailable')

    def start(self, remote_id, sha256s):
        hashes = list(dict.fromkeys(sha256s))
        for sha in hashes:
            self.library.get(sha)
        stamp = self._signature(remote_id)
        env_sig = hashlib.sha256(json.dumps(stamp, separators=(',', ':')).encode()).hexdigest()
        key = (remote_id, stamp, tuple(sorted(hashes)))
        with self.lock:
            if key in self.active:
                return deepcopy(self.jobs[self.active[key]])
            # Fast-path: if every requested LoRA is already confirmed on this live runtime
            # and present in fresh capability cache, return immediately with zero network hops.
            known = self._known_installed.get((remote_id, stamp), set())
            if self.client is None and hashes and all(sha in known for sha in hashes):
                snapshot = self.manager._read('workflow_capabilities:' + remote_id, {})
                cache_fresh = (
                    isinstance(snapshot, dict)
                    and not snapshot.get('error')
                    and snapshot.get('fingerprint') == stamp[0]
                    and 0 <= time.time() - snapshot.get('checked_at', 0) < TTL
                )
                cap_files = self._capability_lora_files(snapshot) if cache_fresh else set()
                if cache_fresh and all(remote_file_name(sha) in cap_files for sha in hashes):
                    job_id = str(uuid4())
                    results = [
                        {
                            'sha256': sha,
                            'file_name': remote_file_name(sha),
                            'installed': True,
                            'cached': True,
                            'uploaded_bytes': 0,
                            'restored': False,
                        }
                        for sha in hashes
                    ]
                    job = {
                        'id': job_id,
                        'state': 'completed',
                        'progress': 1,
                        'total': len(hashes),
                        'completed': len(hashes),
                        'message': '当前环境已就绪',
                        'remote_id': remote_id,
                        'results': results,
                        'installed_inventory': sorted(known),
                        'error': None,
                        'environment_signature': env_sig,
                    }
                    self.jobs[job_id] = job
                    return deepcopy(job)
            job_id = str(uuid4())
            job = {'id': job_id, 'state': 'queued', 'progress': 0, 'total': len(hashes), 'completed': 0,
                   'message': '正在准备 LoRA', 'remote_id': remote_id, 'results': [], 'error': None,
                   'environment_signature': env_sig}
            self.jobs[job_id], self.active[key] = job, job_id
            # Bound retained, finished job summaries without evicting active jobs.
            finished = [i for i, value in self.jobs.items() if value['state'] in {'completed', 'failed'}]
            for old in finished[:-100]:
                self.jobs.pop(old)
            self.executor.submit(self._run, job_id, key, hashes)
            return deepcopy(job)

    @staticmethod
    def _capability_lora_files(snapshot: dict) -> set[str]:
        info = snapshot.get('object_info', {}) if isinstance(snapshot, dict) else {}
        files: set[str] = set()
        for kind in ('LoraLoader', 'LoraLoaderModelOnly'):
            spec = info.get(kind, {}).get('input', {}).get('required', {}).get('lora_name', [])
            if spec and isinstance(spec[0], list):
                files.update(spec[0])
        return files

    def _run(self, job_id, key, hashes):
        remote_id, stamp, _ = key
        results = []
        try:
            self._update(job_id, state='running')
            if self._signature(remote_id) != stamp:
                raise ValueError('连接已发生变化，请重新准备当前环境。')
            remote = self.manager.remote(remote_id)
            is_https_gateway = (
                getattr(remote, 'connection_type', 'http') == 'http'
                and str(getattr(remote, 'http_base_url', 'https://')).startswith('https://')
            )
            if self.client is None and not is_https_gateway:
                # Local / SSH environments do not have the Colab /_moss/loras endpoint;
                # verify presence directly against ComfyUI's LoraLoader enumeration.
                snapshot = self.manager._read('workflow_capabilities:' + remote_id, {})
                fresh = (
                    isinstance(snapshot, dict)
                    and not snapshot.get('error')
                    and snapshot.get('fingerprint') == stamp[0]
                    and 0 <= time.time() - snapshot.get('checked_at', 0) < TTL
                )
                files = self._capability_lora_files(snapshot) if fresh else set()
                expected = [remote_file_name(sha) for sha in hashes]
                if not fresh or any(name not in files for name in expected):
                    self._update(job_id, message='正在检查当前环境的 LoRA 列表')
                    self.manager.inspect(remote_id)
                    if self._signature(remote_id) != stamp:
                        raise ValueError('连接已发生变化，请重新准备当前环境。')
                    snapshot = self.manager._read('workflow_capabilities:' + remote_id, {})
                    files = self._capability_lora_files(snapshot)
                missing = [sha for sha in hashes if remote_file_name(sha) not in files]
                if missing:
                    raise ValueError(
                        '当前为本地/SSH 环境，未在 ComfyUI 的 models/loras/anima_library/ 中找到所选 LoRA；'
                        '请复制文件到对应目录或改用手动填写服务器文件名。'
                    )
                results = [
                    {
                        'sha256': sha,
                        'file_name': remote_file_name(sha),
                        'installed': True,
                        'cached': False,
                        'uploaded_bytes': 0,
                        'restored': False,
                    }
                    for sha in hashes
                ]
                self._update(job_id, state='completed', progress=1, completed=len(hashes), message='当前环境已就绪', results=results)
                return

            if self.client is None:
                from ..runtime.lora_assets import LoraAssetClient
                client = LoraAssetClient(self.manager)
            else:
                client = self.client

            # One-shot inventory check on live HTTPS gateway avoids per-LoRA round-trips
            # for every LoRA already preheated on Colab local SSD.
            with self.lock:
                known = set(self._known_installed.get((remote_id, stamp), set()))
            if self.client is None and any(sha not in known for sha in hashes):
                inventory = client.list_installed(remote_id)
                if inventory:
                    known.update(inventory)
                    with self.lock:
                        self._known_installed.setdefault((remote_id, stamp), set()).update(inventory)

            pending_pairs = []
            ordered_results: list[dict | None] = [None] * len(hashes)
            for idx, sha in enumerate(hashes):
                if self.client is None and sha in known:
                    ordered_results[idx] = {
                        'sha256': sha,
                        'file_name': remote_file_name(sha),
                        'installed': True,
                        'cached': True,
                        'uploaded_bytes': 0,
                        'restored': False,
                    }
                else:
                    pending_pairs.append((idx, sha))

            if not pending_pairs:
                results.extend(r for r in ordered_results if r is not None)
                self._update(job_id, results=list(results), completed=len(hashes), progress=1)
            elif len(pending_pairs) == 1:
                idx, sha = pending_pairs[0]
                def progress(value):
                    total = value.get('total_bytes') or 1
                    fraction = min(1, value.get('uploaded_bytes', 0) / total)
                    base_msg = value.get('message', '正在准备 LoRA')
                    self._update(job_id, progress=round(fraction, 3), completed=len(hashes) - 1, message=base_msg)
                if self._signature(remote_id) != stamp:
                    raise ValueError('连接已发生变化，请重新准备当前环境。')
                result = client.ensure(
                    remote_id,
                    sha,
                    lambda sha=sha: self.library.local_path(sha, verify_digest=False),
                    progress=progress,
                    expected_signature=stamp,
                )
                ordered_results[idx] = result
                results.extend(r for r in ordered_results if r is not None)
                self._update(job_id, results=list(results), completed=len(hashes), progress=1)
            else:
                item_fractions: list[float] = [0.0 if r is None else 1.0 for r in ordered_results]
                completed_count = sum(1 for r in ordered_results if r is not None)
                progress_lock = Lock()

                def _prepare_one(index: int, sha: str):
                    nonlocal completed_count
                    def progress(value):
                        total = value.get('total_bytes') or 1
                        fraction = min(1.0, float(value.get('uploaded_bytes', 0)) / total)
                        base_msg = value.get('message', '正在准备 LoRA')
                        with progress_lock:
                            item_fractions[index] = max(item_fractions[index], fraction)
                            overall = round(sum(item_fractions) / len(hashes), 3)
                            done = completed_count
                        self._update(
                            job_id,
                            progress=overall,
                            completed=done,
                            message=f'[{done}/{len(hashes)}] {base_msg}',
                        )

                    if self._signature(remote_id) != stamp:
                        raise ValueError('连接已发生变化，请重新准备当前环境。')
                    res = client.ensure(
                        remote_id,
                        sha,
                        lambda s=sha: self.library.local_path(s, verify_digest=False),
                        progress=progress,
                        expected_signature=stamp,
                    )
                    with progress_lock:
                        ordered_results[index] = res
                        item_fractions[index] = 1.0
                        completed_count += 1
                        snapshot_results = [r for r in ordered_results if r is not None]
                        overall = round(sum(item_fractions) / len(hashes), 3)
                        done = completed_count
                    self._update(
                        job_id,
                        results=snapshot_results,
                        completed=done,
                        progress=overall,
                        message=f'已准备 {done}/{len(hashes)} 个 LoRA',
                    )
                    return res

                max_workers = min(3, len(pending_pairs))
                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futures = [pool.submit(_prepare_one, idx, sha) for idx, sha in pending_pairs]
                    for fut in futures:
                        fut.result()
                results.extend(r for r in ordered_results if r is not None)

            installed_now = {r['sha256'] for r in results if r.get('installed')}
            if installed_now:
                with self.lock:
                    bucket = self._known_installed.setdefault((remote_id, stamp), set())
                    bucket.update(installed_now)
                    known = set(bucket)
            if self._signature(remote_id) != stamp:
                raise ValueError('连接已发生变化，请重新准备当前环境。')

            # Skip redundant multi-MB /object_info inspect when every LoRA was already
            # installed remotely (zero upload/restore) and is already listed in fresh cache.
            snapshot = self.manager._read('workflow_capabilities:' + remote_id, {})
            cache_fresh = (
                isinstance(snapshot, dict)
                and not snapshot.get('error')
                and snapshot.get('fingerprint') == stamp[0]
                and 0 <= time.time() - snapshot.get('checked_at', 0) < TTL
            )
            files = self._capability_lora_files(snapshot) if cache_fresh else set()
            all_unchanged = all(
                not result.get('restored') and int(result.get('uploaded_bytes') or 0) == 0
                for result in results
            )
            if not (cache_fresh and all_unchanged and all(result['file_name'] in files for result in results)):
                self._update(job_id, message='正在刷新当前环境的 LoRA 列表')
                self.manager.inspect(remote_id)
                if self._signature(remote_id) != stamp:
                    raise ValueError('连接已发生变化，请重新准备当前环境。')
                snapshot = self.manager._read('workflow_capabilities:' + remote_id, {})
                files = self._capability_lora_files(snapshot)
            if any(result['file_name'] not in files for result in results):
                raise ValueError('文件已保存，但 ComfyUI 尚未识别 LoRA 目录。请检查模型目录后重新准备。')
            self._update(
                job_id,
                state='completed',
                progress=1,
                completed=len(hashes),
                message='当前环境已就绪',
                results=results,
                installed_inventory=sorted(known) if self.client is None else None,
            )
        except Exception as exc:
            message = str(exc) if isinstance(exc, (ValueError, RuntimeError)) else '同步失败，请检查当前连接后重试。'
            self._update(job_id, state='failed', error=message[:500], message=message[:500], results=results)
        finally:
            with self.lock:
                self.active.pop(key, None)


def register_lora_routes(app, database, require_session, *, library_root=None, asset_client=None, manager=None):
    library = LoraLibrary(database, library_root)
    presets = LoraPresetStore(database, library)
    manager = manager or WorkflowCatalog(database)
    jobs = LoraSyncJobs(library, manager, asset_client)
    app.state.lora_library, app.state.lora_sync_jobs, app.state.lora_presets = library, jobs, presets
    app.router.add_event_handler('shutdown', jobs.close)
    root = '/api/v3/loras'
    preset_root = '/api/v3/lora-presets'

    def guarded(call):
        try:
            return call()
        except ComfyAPIError as exc:
            changed = exc.code in {'runtime_identity_mismatch', 'runtime_identity_session_changed',
                                   'lora_connection_changed', 'lora_connection_unavailable'}
            return JSONResponse({'error': {'code': exc.code, 'message': str(exc)}}, status_code=409 if changed else 503)
        except KeyError:
            return JSONResponse({'error': {'code': 'lora_not_found', 'message': 'LoRA、连接或同步任务不存在。'}}, status_code=404)
        except ValueError as exc:
            return JSONResponse({'error': {'code': 'lora_invalid', 'message': str(exc)}}, status_code=422)
        except OSError:
            return JSONResponse({'error': {'code': 'lora_file_error', 'message': '无法读取 LoRA 目录，请检查文件和访问权限。'}}, status_code=422)

    @app.get(root, dependencies=[Depends(require_session)])
    def listing():
        return guarded(library.list)

    @app.post(root + '/scan', dependencies=[Depends(require_session)])
    def scan():
        return guarded(library.scan)

    @app.post(root + '/open-folder', dependencies=[Depends(require_session)])
    def open_folder():
        def run():
            library.root.mkdir(parents=True, exist_ok=True)
            if os.name != 'nt':
                return {'root_path': str(library.root), 'opened': False}
            os.startfile(library.root)
            return {'root_path': str(library.root), 'opened': True}
        return guarded(run)

    @app.post(root + '/batch-update', dependencies=[Depends(require_session)])
    def batch_edit(payload: LoraBatchEdit):
        value = payload.model_dump(exclude_unset=True)
        sha256s = value.pop('sha256s', [])
        for field in ('family', 'category', 'subcategory', 'conflict_group', 'favorite'):
            if field in value and value[field] is None:
                return JSONResponse({'error': {'code': 'lora_invalid', 'message': '批量更新项不能留空。'}}, status_code=422)
        return guarded(lambda: library.batch_update(sha256s, value))

    @app.get(root + '/from-gallery', dependencies=[Depends(require_session)])
    def loras_from_gallery(path: str):
        def run():
            gallery_service = getattr(app.state, 'gallery_service', None)
            if gallery_service is None:
                return {'sha256s': [], 'items': []}
            from pathlib import Path as _Path
            from ..storage.runtime_repository import SQLiteRepository
            normalized = _Path(path).as_posix()
            items = gallery_service.list_assets(limit=1000).get('items', [])
            asset = next((item for item in items if item.get('path') == normalized), None)
            if asset is None:
                return {'sha256s': [], 'items': []}
            batch_id = str(asset.get('batch_id') or '')
            found: list[str] = []
            if batch_id and not batch_id.startswith('folder:') and library.database.is_file():
                repo = SQLiteRepository(library.database)
                try:
                    try:
                        run_obj = repo.get_generation_run(batch_id)
                    except KeyError:
                        run_obj = None
                finally:
                    repo.close()
                if run_obj is not None:
                    prompt_job = run_obj.request_json.get('prompt_job') if isinstance(run_obj.request_json, dict) else {}
                    if isinstance(prompt_job, dict):
                        for entry in prompt_job.get('lora_selection') or []:
                            if isinstance(entry, dict) and entry.get('sha256'):
                                found.append(str(entry['sha256']))
                    if not found and isinstance(run_obj.actual_workflow, dict) and run_obj.actual_workflow:
                        try:
                            for entry in extract_loras_from_workflow(run_obj.actual_workflow, library):
                                if entry.get('sha256'):
                                    found.append(str(entry['sha256']))
                        except ValueError:
                            pass
            unique = list(dict.fromkeys(found))
            lib_map = {item['sha256']: item for item in library.list()['items']}
            return {'sha256s': unique, 'items': [lib_map[s] for s in unique if s in lib_map]}
        return guarded(run)

    @app.put(root + '/{sha256}', dependencies=[Depends(require_session)])
    def edit(sha256: str, payload: LoraEdit):
        value = payload.model_dump(exclude_unset=True)
        for field in (
            'name', 'family', 'category', 'subcategory', 'conflict_group', 'turbo_compat', 'recommended_models',
            'cover_image', 'summary', 'weight_hint', 'notes', 'tags', 'favorite', 'weight', 'trigger_words', 'model_profiles',
        ):
            if field in value and value[field] is None:
                return JSONResponse({'error': {'code': 'lora_invalid', 'message': '该资料项不能留空。'}}, status_code=422)
        return guarded(lambda: library.update(sha256, value))

    @app.post(root + '/{sha256}/cover', dependencies=[Depends(require_session)])
    async def upload_cover(sha256: str, file: UploadFile = File(...)):
        raw = await file.read()
        return guarded(lambda: library.save_cover_bytes(sha256, raw))

    @app.get(root + '/{sha256}/cover')
    def get_cover(sha256: str):
        try:
            path = library.cover_file_path(sha256)
        except (KeyError, ValueError):
            path = None
        if path is None:
            return JSONResponse({'error': {'code': 'lora_cover_not_found', 'message': '封面不存在。'}}, status_code=404)
        return FileResponse(path, media_type='image/webp', headers={'Cache-Control': 'public, max-age=31536000, immutable'})

    @app.delete(root + '/{sha256}', dependencies=[Depends(require_session)])
    def remove(sha256: str):
        return guarded(lambda: {'deleted': library.delete(sha256)['sha256']})

    @app.post(root + '/environments/{remote_id}/sync', dependencies=[Depends(require_session)])
    def sync(remote_id: str, payload: LoraSyncRequest):
        return guarded(lambda: jobs.start(remote_id, payload.sha256s))

    @app.get(root + '/environments/{remote_id}/identity', dependencies=[Depends(require_session)])
    def identity(remote_id: str):
        return guarded(lambda: jobs.identity(remote_id))

    @app.get(root + '/jobs/{job_id}', dependencies=[Depends(require_session)])
    def job(job_id: str):
        return guarded(lambda: jobs.get(job_id))

    @app.get(preset_root, dependencies=[Depends(require_session)])
    def list_presets():
        return guarded(presets.list)

    @app.post(preset_root, dependencies=[Depends(require_session)])
    def create_preset(payload: LoraPresetWrite):
        return guarded(lambda: presets.create(payload))

    @app.put(preset_root + '/{preset_id}', dependencies=[Depends(require_session)])
    def update_preset(preset_id: str, payload: LoraPresetWrite):
        return guarded(lambda: presets.update(preset_id, payload))

    @app.delete(preset_root + '/{preset_id}', dependencies=[Depends(require_session)])
    def delete_preset(preset_id: str):
        return guarded(lambda: presets.delete(preset_id))

    @app.post(preset_root + '/from-gallery', dependencies=[Depends(require_session)])
    def preset_from_gallery(payload: LoraPresetFromGalleryRequest):
        def run():
            gallery_service = getattr(app.state, 'gallery_service', None)
            if gallery_service is None:
                raise ValueError('画廊服务尚未连接，无法从画廊图片提取 LoRA 套装。')
            return presets.create_from_gallery_asset(
                relative_path=payload.path,
                gallery_service=gallery_service,
                name=payload.name,
                notes=payload.notes,
            )
        return guarded(run)

    @app.post(preset_root + '/from-workflow', dependencies=[Depends(require_session)])
    def preset_from_workflow(payload: LoraPresetFromWorkflowRequest):
        def run():
            extracted = extract_loras_from_workflow(payload.workflow, library)
            return presets.create(LoraPresetWrite(
                name=payload.name,
                family=payload.family,
                model_profile_id=payload.model_profile_id,
                workflow_profile_id=payload.workflow_profile_id,
                loras=extracted,
                notes=payload.notes or '从 ComfyUI 工作流 JSON 自动提取',
            ))
        return guarded(run)
