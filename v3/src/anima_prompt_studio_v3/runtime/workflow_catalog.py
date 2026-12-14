"""Official resources, user copies and server bindings have separate ownership."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from threading import Event, Lock, Thread
from uuid import uuid4

from anima_prompt_studio.domain.execution_models import LoRAExtension, WorkflowProfile, RemoteCredentials, RemoteAuthType
from anima_prompt_studio_v3.storage.runtime_repository import SQLiteRepository
from anima_prompt_studio_v3.remote.comfy_client import ComfyUIClient
from anima_prompt_studio_v3.remote.connections import connection_factory, client_for_connection
from anima_prompt_studio_v3.remote.runtime_identity import identity_state
from anima_prompt_studio_v3.remote.credential_store import CredentialStore
from anima_prompt_studio_v3.remote.ssh_tunnel import SshTunnel
from anima_prompt_studio_v3.remote.local_connection import LocalComfyConnection
from ..core.workflow_compiler import V3WorkflowCompiler as WorkflowRenderer
from ..core.model_versions import workflow_models, requires_expanded_anima, expanded_anima_version_error
from .packaged_workflows import packaged_workflow_profiles, workflow_revision, workflow_catalog_manifest
from ..core.workflow_parameters import build_workflow_parameter_schema

ASSET_INPUTS = {"unet_name", "ckpt_name", "clip_name", "clip_name1", "clip_name2", "vae_name", "lora_name"}
TTL = 900


def graph_errors(profile):
    graph = profile.api_workflow
    errors = []
    edges = {}
    if not graph or len(graph) > 2000:
        return ["工作流须包含 1–2000 个节点。"]
    for key, node in graph.items():
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str) or not isinstance(node.get("inputs"), dict):
            errors.append(f"节点 {key} 格式无效。")
            continue
        edges[key] = []
        for value in node["inputs"].values():
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and isinstance(value[1], int):
                if value[0] not in graph or value[1] < 0:
                    errors.append(f"节点 {key} 引用了不存在的节点或输出。")
                edges[key].append(value[0])
    # Iterative topological check avoids recursion limits on imported graphs.
    pending = {key: set(value) for key, value in edges.items()}
    while pending:
        roots = {key for key, value in pending.items() if not value}
        if not roots:
            errors.append("工作流连接存在环或无效依赖。")
            break
        pending = {key: value - roots for key, value in pending.items() if key not in roots}
    return errors


def fingerprint(profile):
    values = profile.model_dump(mode="json")
    values.pop("display_name", None)
    if values.get("connection_type") != "http":
        for key in tuple(values):
            if key.startswith("http_"):
                values.pop(key)
    # Preserve existing SSH snapshot hashes across the additive schema change.
    if values.get("connection_type") == "ssh":
        values.pop("connection_type")
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _attach_compatible_lora_extension(profile, source_id):
    """Re-attach a trusted catalog LoRA extension to user copies that kept its wiring."""
    if profile.lora_slots or profile._lora_extension is not None or not source_id:
        return profile
    manifest = workflow_catalog_manifest()
    declaration = manifest["templates"].get(str(source_id).removeprefix("official:"))
    ext_name = declaration.get("lora_extension") if declaration else None
    if not ext_name or ext_name not in manifest.get("lora_extensions", {}):
        return profile
    extension = LoRAExtension.model_validate(manifest["lora_extensions"][ext_name])
    graph = profile.api_workflow
    model_source = list(extension.model_source)
    model_node = graph.get(model_source[0], {})
    if model_node.get("class_type") not in {"UNETLoader", "CheckpointLoaderSimple", "MOSSMergePreset"}:
        return profile
    if any(graph.get(t.node_id, {}).get("inputs", {}).get(t.input_name) != model_source for t in extension.model_targets):
        return profile
    if extension.loader == "LoraLoader":
        if extension.clip_source is None or not extension.clip_targets:
            return profile
        clip_source = list(extension.clip_source)
        if graph.get(clip_source[0], {}).get("class_type") != "CLIPLoader":
            return profile
        if any(graph.get(t.node_id, {}).get("inputs", {}).get(t.input_name) != clip_source for t in extension.clip_targets):
            return profile
    profile._lora_extension = extension
    return profile


def catalog(database, *, repository=None, include_removed=False):
    official = {p.id: p for p in packaged_workflow_profiles()}
    repo = repository if repository is not None else SQLiteRepository(database)
    try:
        result = []
        for p in repo.list_workflow_profiles():
            revision = workflow_revision(p)
            old = repo.get_setting("workflow_template_revision:" + p.id)
            if p.id in official and (revision == workflow_revision(official[p.id]) or revision == old):
                continue
            source = repo.get_setting("workflow_source:" + p.id)
            source_id = source.get("id") if isinstance(source, dict) else p.id
            p = _attach_compatible_lora_extension(p.model_copy(deep=True), source_id)
            result.append((p, "user"))
        user_ids = {p.id for p, _ in result}
        for p in official.values():
            # Official dimensions are runtime bindings, not a dependency on a
            # third-party UI resolution picker left over from an author's graph.
            p = p.model_copy(deep=True)
            dimension_nodes = set()
            for name, default in (("width", 896), ("height", 1152)):
                binding = p.bindings[name]
                inputs = p.api_workflow[binding.node_id]["inputs"]
                value = inputs[binding.input_name]
                if isinstance(value, list):
                    dimension_nodes.add(value[0])
                    inputs[binding.input_name] = 1024 if "moss_image_sft_int8" in p.compatible_model_profiles else default
            for node_id in dimension_nodes:
                referenced = any(isinstance(value, list) and value and value[0] == node_id
                                 for node in p.api_workflow.values() for value in node.get("inputs", {}).values())
                if not referenced and p.api_workflow.get(node_id, {}).get("class_type") == "ResolutionSelector":
                    del p.api_workflow[node_id]
            if p.id in user_ids:
                p = p.model_copy(update={"id": "official:" + p.id})
            result.append((p, "official"))
        if not include_removed:
            result = [pair for pair in result if not repo.get_setting("workflow_removed:" + pair[0].id, False)]
        return sorted(result, key=lambda pair: (is_experimental(pair[0]), pair[1] != "official", pair[0].display_name))
    finally:
        if repository is None:
            repo.close()


def is_experimental(profile):
    declaration = workflow_catalog_manifest()["templates"].get(profile.id.removeprefix("official:"))
    if declaration and declaration["tier"] == "experimental":
        return True
    return any(n.get("class_type") in {"AnimaLayerReplayPatcher", "AnimaNormalizedAttentionGuidance"}
               for n in profile.api_workflow.values() if isinstance(n, dict))


def apply_mapping(profile, mapping):
    result = profile.model_copy(deep=True)
    result.runtime_assets["binding_template_revision"] = profile.runtime_assets.get("binding_template_revision", workflow_revision(profile))
    for key, value in mapping.items():
        node_id, input_name = key.rsplit(".", 1)
        node = result.api_workflow.get(node_id, {})
        if input_name not in ASSET_INPUTS or input_name not in node.get("inputs", {}):
            raise ValueError("映射只能修改已声明的模型资产输入。")
        node["inputs"][input_name] = value
        for field, binding in result.bindings.items():
            if binding.node_id == node_id and binding.input_name == input_name:
                result.runtime_assets[field] = value
    # Renderer must not replace an explicitly bound checkpoint with an old alias.
    result.runtime_assets["server_binding"] = "v1"
    return result


class WorkflowCatalog:
    def __init__(self, database):
        self.database = Path(database).resolve()
        self._submission_inspection_lock = Lock()

    def library(self):
        """Local templates are available independently of any execution server."""
        repo = SQLiteRepository(self.database)
        try:
            items = []
            for profile, origin in catalog(self.database, repository=repo):
                items.append({
                    "parameter_schema": build_workflow_parameter_schema(profile),
                    "workflow_id": profile.id, "display_name": profile.display_name,
                    "revision": workflow_revision(profile), "origin": origin,
                    "enabled": not repo.get_setting("workflow_disabled:" + profile.id, False),
                    "experimental": is_experimental(profile), "model_profiles": workflow_models(profile),
                    "workflow_kind": profile.workflow_kind, "notes": profile.notes,
                    "nodes": sorted({n["class_type"] for n in profile.api_workflow.values()}),
                    "assets": [{"key": f"{key}.{name}", "value": value, "node_type": node["class_type"]}
                               for key, node in profile.api_workflow.items()
                               for name, value in node.get("inputs", {}).items()
                               if name in ASSET_INPUTS and isinstance(value, str)],
                    "source": repo.get_setting("workflow_source:" + profile.id),
                })
            return {"items": items}
        finally:
            repo.close()

    def archive_official_versions(self):
        repo = SQLiteRepository(self.database)
        try:
            with repo.connection:
                for profile, origin in catalog(self.database):
                    if origin == "official":
                        repo.connection.execute("INSERT OR IGNORE INTO settings(key,value_json) VALUES(?,?)",
                            ("workflow_version:" + profile.id + ":" + workflow_revision(profile), profile.model_dump_json()))
        finally:
            repo.close()

    def versions(self, workflow_id):
        prefix = "workflow_version:" + workflow_id + ":"
        repo = SQLiteRepository(self.database)
        try:
            return [{"revision": row[0][len(prefix):], "display_name": json.loads(row[1])["display_name"]}
                    for row in repo.connection.execute("SELECT key,value_json FROM settings WHERE substr(key,1,?)=? ORDER BY key", (len(prefix), prefix))]
        finally:
            repo.close()

    def restore_version(self, workflow_id, revision):
        payload = self._read("workflow_version:" + workflow_id + ":" + revision)
        if not payload:
            raise KeyError(revision)
        return self.import_profile(payload)

    def remove_many(self, workflow_ids, expected_revisions, *, reason="历史工作流清理"):
        """Remove exact reviewed choices, retaining versions and frozen history.

        The marker affects the public catalog only. Already accepted runs and
        explicit historical snapshots never resolve their graph through it.
        """
        ids = list(workflow_ids) if not isinstance(workflow_ids, str) else []
        if (not ids or any(not isinstance(item, str) or not item for item in ids)
                or len(set(ids)) != len(ids) or set(expected_revisions) != set(ids)):
            raise ValueError("请提供唯一的工作流 ID 及对应版本。")
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 500:
            raise ValueError("请提供有效的工作流移除原因。")
        repo = SQLiteRepository(self.database)
        try:
            removed, already_removed = [], []
            with repo.connection:
                repo.connection.execute("BEGIN IMMEDIATE")
                profiles = {profile.id: (profile, origin) for profile, origin
                            in catalog(self.database, repository=repo, include_removed=True)}
                selected = []
                # Validate the entire batch before writing even its first archive.
                for workflow_id in ids:
                    if workflow_id not in profiles:
                        raise KeyError(workflow_id)
                    profile, origin = profiles[workflow_id]
                    revision = workflow_revision(profile)
                    if expected_revisions[workflow_id] != revision:
                        raise ValueError("工作流版本已变化，请重新检查后再清理：" + workflow_id)
                    selected.append((profile, origin, revision))
                removed_at = datetime.now(timezone.utc).isoformat()
                for profile, origin, revision in selected:
                    key = "workflow_removed:" + profile.id
                    existing = repo.get_setting(key, {})
                    if isinstance(existing, dict) and existing.get("revision") == revision:
                        already_removed.append(profile.id)
                        continue
                    source = repo.get_setting("workflow_source:" + profile.id)
                    if not isinstance(source, dict) or not source.get("id") or not source.get("revision"):
                        source = {"id": profile.id, "revision": revision}
                    metadata = {"workflow_id": profile.id, "revision": revision, "origin": origin,
                                "source": {"id": source["id"], "revision": source["revision"]},
                                "reason": reason.strip(), "removed_at": removed_at}
                    repo.connection.execute("INSERT OR IGNORE INTO settings(key,value_json) VALUES(?,?)",
                        ("workflow_version:" + profile.id + ":" + revision, profile.model_dump_json()))
                    repo.connection.execute("INSERT INTO settings(key,value_json) VALUES(?,?) "
                        "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", (key, json.dumps(metadata, ensure_ascii=False)))
                    removed.append(profile.id)
            return {"removed": removed, "already_removed": already_removed}
        finally:
            repo.close()

    def _read(self, key, default=None):
        repo = SQLiteRepository(self.database)
        try:
            return repo.get_setting(key, default)
        finally:
            repo.close()

    def _write(self, key, value):
        repo = SQLiteRepository(self.database)
        try:
            repo.set_setting(key, value)
        finally:
            repo.close()

    def remote(self, remote_id):
        repo = SQLiteRepository(self.database)
        try:
            return repo.get_remote_profile(remote_id)
        finally:
            repo.close()

    def invalidate(self, remote_id):
        key = "workflow_capabilities:" + remote_id
        snapshot = self._read(key)
        if snapshot:
            self._write(key, {**snapshot, "checked_at": 0})

    def inspect(self, remote_id, credentials=None, cancel=None):
        from ..remote.preparation_budget import current_preparation_budget
        budget = current_preparation_budget()
        profile = self.remote(remote_id)
        if not profile.enabled or not profile.connection_ready:
            raise ValueError("请启用连接并确认 SSH 主机指纹。")
        credentials = credentials or RemoteCredentials()
        if profile.connection_type == "ssh" and profile.auth_type == RemoteAuthType.PASSWORD and not credentials.password:
            credentials = credentials.model_copy(update={"password": CredentialStore().read_password(profile.id)})
        options = {"connect_timeout": 10}
        if budget:
            options.update(connect_timeout=min(5.0, budget.check()), deadline=budget.deadline, max_attempts=1)
        tunnel = connection_factory(profile, ssh_factory=SshTunnel, **options)
        stamp = fingerprint(profile)
        epoch = self._read('environment_epoch:' + remote_id, 0)
        try:
            tunnel.open(credentials)
            client = client_for_connection(tunnel, ComfyUIClient, identity_database=self.database, timeout=(10, 30))
            environment = client.validate_environment()
            info = client.object_info(refresh=True)
            if budget:
                budget.check()
            if cancel and cancel.is_set():
                return
            if fingerprint(self.remote(remote_id)) != stamp:
                raise ValueError("连接配置已更改，请重新检测。")
            # Persist capability data, not SSH credentials or raw system arguments.
            if not self._save_inspection(profile, epoch, {
                "fingerprint": stamp, "environment_epoch": epoch, "checked_at": time.time(), "object_info": info,
                "devices": environment.devices, "error": None,
                "comfyui_version": environment.system_stats.get("system", {}).get("comfyui_version"),
            }):
                raise ValueError("连接或运行时已变化，请重新检测。")
            if profile.connection_type == 'http':
                from .cloud_model_catalog import CloudModelCatalog
                CloudModelCatalog(self.database).record_inspection(profile, epoch, client, info)
        except Exception:
            if not cancel or not cancel.is_set():
                self._save_inspection(profile, epoch, {
                    **self._read("workflow_capabilities:" + remote_id, {}),
                    "fingerprint": stamp, "checked_at": time.time(), "error": "连接或能力检测失败，请检查连接后重试。",
                })
            raise
        finally:
            tunnel.close()

    def _save_inspection(self, profile, epoch, value):
        repo = SQLiteRepository(self.database)
        try:
            with repo.connection:
                repo.connection.execute('BEGIN IMMEDIATE')
                current = repo.get_remote_profile(profile.id)
                if (fingerprint(current) != fingerprint(profile)
                        or repo.get_setting('environment_epoch:' + profile.id, 0) != epoch
                        or identity_state(repo, current).get('conflicted')):
                    return False
                repo.connection.execute('INSERT INTO settings(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json',
                                        ('workflow_capabilities:' + profile.id, json.dumps(value)))
                return True
        finally:
            repo.close()

    def report(self, remote_id):
        repository = SQLiteRepository(self.database)
        try:
            return self._report(remote_id, repository)
        finally:
            repository.close()

    def _report(self, remote_id, repository):
        remote = repository.get_remote_profile(remote_id)
        snapshot = repository.get_setting("workflow_capabilities:" + remote_id, {})
        state = "unchecked"
        if snapshot:
            state = "connection_failed" if snapshot.get("error") else "ready"
            if snapshot.get("fingerprint") != fingerprint(remote) or time.time() - snapshot.get("checked_at", 0) > TTL:
                state = "stale"
        if not remote.enabled or not remote.connection_ready:
            state = "unchecked"
        if identity_state(repository, remote).get('conflicted'):
            state = "connection_failed"
        info = snapshot.get("object_info", {})
        items = []
        for profile, origin in catalog(self.database, repository=repository):
            revision = workflow_revision(profile)
            saved = repository.get_setting("workflow_mapping:" + remote_id + ":" + profile.id, {})
            mapping_current = saved.get("revision") == revision and saved.get("fingerprint") == fingerprint(remote)
            mapping = saved.get("mapping", {}) if mapping_current else {}
            resolved = apply_mapping(profile, mapping)
            assets = []
            for node_id, node in resolved.api_workflow.items():
                if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
                    continue
                definition = info.get(node.get("class_type"), {})
                groups = definition.get("input", {})
                specs = {**groups.get("required", {}), **groups.get("optional", {})}
                for name, value in node.get("inputs", {}).items():
                    if name not in ASSET_INPUTS or not isinstance(value, str):
                        continue
                    spec = specs.get(name, [])
                    choices = spec[0] if spec and isinstance(spec[0], list) else []
                    assets.append({"key": f"{node_id}.{name}", "value": value, "choices": choices,
                                   "template_value": profile.api_workflow[node_id]["inputs"][name],
                                   "node_type": node["class_type"],
                                   "mapped": f"{node_id}.{name}" in mapping})
            errors = graph_errors(resolved)
            if not errors:
                errors = WorkflowRenderer().validate_profile(resolved)
            if not workflow_models(resolved) or resolved.workflow_kind == "unknown":
                errors.append("该工作流尚未声明受支持的生成类型及兼容模型。")
            missing = []
            invalid = []
            if state == "ready" and not errors:
                client = ComfyUIClient("http://unused", session=object())
                client._object_info_cache = info
                missing = client.validate_workflow_nodes(resolved.api_workflow)
                invalid = client.validate_workflow_inputs(resolved.api_workflow)
                errors += ["缺少节点：" + name for name in missing] + invalid
            item_state = state
            if state == "ready" and requires_expanded_anima(resolved):
                version = snapshot.get("comfyui_version")
                version_error = expanded_anima_version_error(version)
                if version_error:
                    errors.append(version_error)
                    # Old snapshots predate version checks; refresh before submission.
                    item_state = "invalid_inputs" if version else "stale"
            if state == "ready" and errors:
                if item_state != "stale":
                    item_state = "missing_nodes" if missing else "invalid_inputs"
            if state != "ready":
                errors.append({"unchecked": "请先检测模型与工作流", "stale": "检测已过期或连接配置变化，请重新检测", "connection_failed": "连接检测失败，请重试"}.get(state, state))
            if repository.get_setting("workflow_disabled:" + profile.id, False):
                item_state = "disabled"
                errors.append("该工作流已停用。")
            elif saved and not mapping_current and state == "ready":
                item_state = "mapping_stale"
                errors.append("模板或连接已变化，请重新确认文件映射；不会自动退回默认文件。")
            items.append({"workflow_id": profile.id, "display_name": profile.display_name,
                          "revision": revision, "origin": origin, "experimental": is_experimental(profile),
                          "model_profiles": workflow_models(resolved), "workflow_kind": profile.workflow_kind,
                          "state": item_state, "errors": errors, "assets": assets,
                          "template_version": workflow_catalog_manifest()["templates"].get(profile.id.removeprefix("official:"), {}).get("version") if origin == "official" else None})
        return {"remote_profile_id": remote_id, "checked_at": snapshot.get("checked_at"),
                "devices": snapshot.get("devices", []), "items": items, "generation_verified": False}

    def save_mapping(self, remote_id, workflow_id, revision, mapping, *, repository=None):
        report = self._report(remote_id, repository) if repository is not None else self.report(remote_id)
        item = next((i for i in report["items"] if i["workflow_id"] == workflow_id), None)
        if not item or item["revision"] != revision:
            raise ValueError("模板已改变，请刷新后重新配置。")
        if item["state"] in {"unchecked", "stale", "connection_failed"}:
            raise ValueError("请先重新检测服务器。")
        allowed = {a["key"]: a["choices"] for a in item["assets"]}
        if any(k not in allowed or v not in allowed[k] for k, v in mapping.items()):
            raise ValueError("所选资产不在该服务器的可选文件中。")
        value = {
            "revision": revision, "fingerprint": fingerprint(repository.get_remote_profile(remote_id) if repository is not None else self.remote(remote_id)), "mapping": mapping,
        }
        if repository is not None:
            repository.connection.execute('INSERT INTO settings(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json',
                                          ('workflow_mapping:' + remote_id + ':' + workflow_id, json.dumps(value)))
            return self._report(remote_id, repository)
        self._write('workflow_mapping:' + remote_id + ':' + workflow_id, value)
        return self.report(remote_id)

    def resolve_for_submission(self, remote_id, workflow_id, credentials):
        """Refresh expired capabilities once, without replacing the selected graph."""
        if not self._submission_inspection_lock.acquire(timeout=45):
            raise ValueError("服务器依赖检测仍在进行，请稍后重试。")
        try:
            item = next((i for i in self.report(remote_id)["items"] if i["workflow_id"] == workflow_id), None)
            if item and item["state"] in {"unchecked", "stale", "connection_failed"}:
                remote = self.remote(remote_id)
                if not remote.enabled or not remote.connection_ready:
                    raise ValueError("请启用连接并确认 SSH 主机指纹后再生成。")
                try:
                    self.inspect(remote_id, credentials)
                except Exception as exc:
                    raise ValueError("提交前自动检测失败，任务尚未入队。请检查 SSH 认证和 ComfyUI 服务后重试。") from exc
            return self.resolve(remote_id, workflow_id)
        finally:
            self._submission_inspection_lock.release()

    def resolve(self, remote_id, workflow_id):
        item = next((i for i in self.report(remote_id)["items"] if i["workflow_id"] == workflow_id), None)
        if not item:
            raise ValueError("工作流不存在，请重新选择。")
        if item["state"] != "ready":
            raise ValueError("；".join(item["errors"]) or "工作流未就绪")
        profile = next(p for p, _ in catalog(self.database) if p.id == workflow_id)
        if workflow_revision(profile) != item["revision"]:
            raise ValueError("工作流在解析期间已变化，请刷新后重新提交。")
        mapping = {a["key"]: a["value"] for a in item["assets"]}
        return apply_mapping(profile, mapping)

    def set_enabled(self, workflow_id, enabled):
        if not any(p.id == workflow_id for p, _ in catalog(self.database)):
            raise KeyError(workflow_id)
        self._write("workflow_disabled:" + workflow_id, not enabled)
        return {"enabled": enabled}

    def preview_import(self, payload):
        source = payload.get("source") if payload.get("schema") == "anima-user-workflow/1" else None
        encoded = json.dumps(payload, ensure_ascii=False)
        if len(encoded.encode()) > 2_000_000:
            raise ValueError("工作流文件不能超过 2 MB。")
        if payload.get("schema") == "anima-user-workflow/1":
            payload = payload.get("profile")
            if not isinstance(payload, dict):
                raise ValueError("导出文件缺少有效的 profile 对象。")
        if "api_workflow" not in payload:
            from .workflow_import import profile_from_api
            payload = profile_from_api(payload).model_dump(mode="json")
        profile = WorkflowProfile.model_validate(payload)
        errors = graph_errors(profile)
        if not errors:
            errors = WorkflowRenderer().validate_profile(profile)
        if errors:
            raise ValueError("；".join(errors))
        if source is not None and (not isinstance(source, dict)
                or not isinstance(source.get("id"), str) or not 0 < len(source["id"]) <= 512
                or not isinstance(source.get("revision"), str) or len(source["revision"]) != 64
                or any(c not in "0123456789abcdef" for c in source["revision"])):
            raise ValueError("来源模板版本信息无效。")
        source = {"id": source["id"], "revision": source["revision"]} if source else {"id": profile.id, "revision": workflow_revision(profile)}
        result = profile.model_dump(mode="json")
        result["source_path"] = ""
        return {"schema": "anima-user-workflow/1", "profile": result, "source": source,
                "parameter_schema": build_workflow_parameter_schema(profile)}

    def import_profile(self, payload):
        prepared = self.preview_import(payload)
        profile = WorkflowProfile.model_validate(prepared["profile"])
        if not workflow_models(profile) or profile.workflow_kind == "unknown":
            raise ValueError("必须声明与工作流权重一致的兼容模型和生成类型。")
        source = prepared["source"]
        profile = profile.model_copy(update={"id": "user:" + str(uuid4()), "source_path": "user-import"})
        repo = SQLiteRepository(self.database)
        try:
            repo.save_workflow_profile(profile)
            repo.set_setting("workflow_source:" + profile.id, source)
        finally:
            repo.close()
        return {"id": profile.id, "display_name": profile.display_name}

    def export_profile(self, workflow_id):
        profile = next((p for p, _ in catalog(self.database) if p.id == workflow_id), None)
        if not profile:
            raise KeyError(workflow_id)
        result = profile.model_dump(mode="json")
        result["source_path"] = ""
        # Export may contain user-supplied node inputs. UI requires review before sharing.
        return {"schema": "anima-user-workflow/1", "profile": result,
                "source": {"id": profile.id, "revision": workflow_revision(profile)}}

    def read_remote_file(self, remote_id, path, credentials):
        if self.remote(remote_id).connection_type != "ssh":
            raise ValueError("本地环境请使用文件导入或粘贴 JSON，无需云端文件读取。")
        if not path.startswith("/") or not path.lower().endswith(".json") or len(path) > 2048:
            raise ValueError("请输入云端 JSON 文件的绝对路径。")
        profile = self.remote(remote_id)
        if not profile.enabled or not profile.connection_ready:
            raise ValueError("请先启用连接并确认 SSH 指纹。")
        if profile.connection_type == "ssh" and profile.auth_type == RemoteAuthType.PASSWORD and not credentials.password:
            credentials = credentials.model_copy(update={"password": CredentialStore().read_password(remote_id)})
        tunnel = (LocalComfyConnection if profile.connection_type == "local" else SshTunnel)(profile, connect_timeout=10)
        try:
            tunnel.open(credentials)
            with tunnel.client.open_sftp() as sftp:
                sftp.get_channel().settimeout(30)
                if sftp.stat(path).st_size > 2_000_000:
                    raise ValueError("文件不能超过 2 MB。")
                with sftp.open(path, "rb") as stream:
                    content = stream.read(2_000_001)
                if len(content) > 2_000_000:
                    raise ValueError("文件不能超过 2 MB。")
                payload = json.loads(content.decode("utf-8-sig"))
                if not isinstance(payload, dict):
                    raise ValueError("JSON 须为工作流对象。")
                return {"document": payload}
        finally:
            tunnel.close()


class InspectionJobs:
    """Per-runtime bounded checks; cancellation prevents publishing stale results."""
    def __init__(self, manager):
        self.manager = manager
        self.lock = Lock()
        self.jobs = {}
        self.deleting = set()
        self.deleted = set()

    def start(self, remote_id, credentials):
        with self.lock:
            if remote_id in self.deleting or remote_id in self.deleted:
                raise ValueError("云主机配置正在删除。")
            current = self.jobs.get(remote_id)
            if current and current["state"] == "running":
                return {"state": "running"}
            if sum(j["state"] == "running" for j in self.jobs.values()) >= 2:
                raise ValueError("已有两个检测任务，请稍后重试。")
            job = {"state": "running", "cancel": Event(), "error": None}
            self.jobs[remote_id] = job
        def run():
            try:
                self.manager.inspect(remote_id, credentials, job["cancel"])
                job["state"] = "canceled" if job["cancel"].is_set() else "completed"
            except Exception:
                job["state"] = "canceled" if job["cancel"].is_set() else "failed"
                job["error"] = "检测失败，请确认凭据、SSH 指纹和 ComfyUI 服务后重试。"
        Thread(target=run, daemon=True, name="workflow-inspection").start()
        return {"state": "running"}

    def status(self, remote_id):
        with self.lock:
            job = self.jobs.get(remote_id, {"state": "idle", "error": None})
            return {"state": job["state"], "error": job["error"]}

    def cancel(self, remote_id):
        with self.lock:
            if remote_id in self.jobs:
                self.jobs[remote_id]["cancel"].set()
        return self.status(remote_id)

    def with_profile_deletion(self, remote_id, delete):
        with self.lock:
            current = self.jobs.get(remote_id)
            if current and current["state"] == "running":
                raise RuntimeError("workflow_inspection_running")
            self.deleting.add(remote_id)
        try:
            result = delete()
            with self.lock:
                self.deleted.add(remote_id)
            return result
        finally:
            with self.lock:
                self.deleting.discard(remote_id)

    def restore_profile(self, remote_id):
        with self.lock:
            self.deleted.discard(remote_id)

    def close(self):
        with self.lock:
            for job in self.jobs.values():
                job["cancel"].set()
