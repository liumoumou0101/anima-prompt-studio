"""Independent SQLite persistence for Novel-to-Scene Studio (/novel)."""
from __future__ import annotations

from datetime import UTC, datetime
import json
from pathlib import Path
import sqlite3
from typing import Any
from uuid import uuid4

from ..core.novel_chunker import NovelChunkSpec


def _utc_now() -> str:
    return datetime.now(UTC).isoformat()


class NovelNotFoundError(LookupError):
    pass


class NovelStore:
    """SQLite store for novel projects, chunks, lightweight characters, and extracted scenes."""

    def __init__(self, path: Path) -> None:
        self.path = path.resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS novel_projects (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    source_text TEXT NOT NULL,
                    char_count INTEGER NOT NULL DEFAULT 0,
                    settings_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'idle',
                    progress_message TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_novel_projects_updated
                ON novel_projects(updated_at DESC);

                CREATE TABLE IF NOT EXISTS novel_chunks (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES novel_projects(id) ON DELETE CASCADE,
                    chunk_index INTEGER NOT NULL,
                    chapter_index INTEGER NOT NULL,
                    chapter_title TEXT NOT NULL,
                    text TEXT NOT NULL,
                    overlap_prefix TEXT NOT NULL DEFAULT '',
                    char_count INTEGER NOT NULL DEFAULT 0,
                    selected INTEGER NOT NULL DEFAULT 1,
                    status TEXT NOT NULL DEFAULT 'pending',
                    error_message TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL,
                    UNIQUE(project_id, chunk_index)
                );
                CREATE INDEX IF NOT EXISTS idx_novel_chunks_project
                ON novel_chunks(project_id, chunk_index ASC);

                CREATE TABLE IF NOT EXISTS novel_characters (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES novel_projects(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    aliases_json TEXT NOT NULL DEFAULT '[]',
                    appearance TEXT NOT NULL DEFAULT '',
                    danbooru_tag TEXT NOT NULL DEFAULT '',
                    notes TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_novel_characters_project
                ON novel_characters(project_id, created_at ASC);

                CREATE TABLE IF NOT EXISTS novel_scenes (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES novel_projects(id) ON DELETE CASCADE,
                    chunk_id TEXT REFERENCES novel_chunks(id) ON DELETE SET NULL,
                    scene_order INTEGER NOT NULL DEFAULT 0,
                    chapter_title TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    score INTEGER NOT NULL DEFAULT 4,
                    reason TEXT NOT NULL DEFAULT '',
                    source_excerpt TEXT NOT NULL DEFAULT '',
                    characters_json TEXT NOT NULL DEFAULT '[]',
                    visual_description_zh TEXT NOT NULL,
                    aspect TEXT NOT NULL DEFAULT 'portrait',
                    positive_prompt TEXT NOT NULL DEFAULT '',
                    negative_prompt TEXT NOT NULL DEFAULT '',
                    prompt_summary TEXT NOT NULL DEFAULT '',
                    workspace_id TEXT NOT NULL DEFAULT '',
                    run_ids_json TEXT NOT NULL DEFAULT '[]',
                    pinned INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_novel_scenes_project
                ON novel_scenes(project_id, scene_order ASC, created_at ASC);
                """
            )
            # Auto-migrate additive storyboard columns for existing databases.
            chunk_cols = {row[1] for row in conn.execute("PRAGMA table_info(novel_chunks)").fetchall()}
            if "scene_bible_json" not in chunk_cols:
                conn.execute("ALTER TABLE novel_chunks ADD COLUMN scene_bible_json TEXT NOT NULL DEFAULT '{}'")
            scene_cols = {row[1] for row in conn.execute("PRAGMA table_info(novel_scenes)").fetchall()}
            if "shot_type" not in scene_cols:
                conn.execute("ALTER TABLE novel_scenes ADD COLUMN shot_type TEXT NOT NULL DEFAULT ''")
            if "caption_zh" not in scene_cols:
                conn.execute("ALTER TABLE novel_scenes ADD COLUMN caption_zh TEXT NOT NULL DEFAULT ''")
            if "continuity_note" not in scene_cols:
                conn.execute("ALTER TABLE novel_scenes ADD COLUMN continuity_note TEXT NOT NULL DEFAULT ''")
            if "selected_image_url" not in scene_cols:
                conn.execute("ALTER TABLE novel_scenes ADD COLUMN selected_image_url TEXT NOT NULL DEFAULT ''")
            # Recover any stale 'running' state left behind by an abrupt server restart.
            conn.execute("UPDATE novel_projects SET status = 'idle' WHERE status = 'running'")
            conn.execute("UPDATE novel_chunks SET status = 'pending' WHERE status = 'running'")

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @staticmethod
    def _project_summary(row: sqlite3.Row, counts: dict[str, int]) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "char_count": row["char_count"],
            "settings": json.loads(row["settings_json"] or "{}"),
            "status": row["status"],
            "progress_message": row["progress_message"],
            "total_chunks": counts.get("total_chunks", 0),
            "selected_chunks": counts.get("selected_chunks", 0),
            "done_chunks": counts.get("done_chunks", 0),
            "failed_chunks": counts.get("failed_chunks", 0),
            "scene_count": counts.get("scene_count", 0),
            "character_count": counts.get("character_count", 0),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _chunk_dict(row: sqlite3.Row, *, include_text: bool = False) -> dict[str, Any]:
        item = {
            "id": row["id"],
            "project_id": row["project_id"],
            "chunk_index": row["chunk_index"],
            "chapter_index": row["chapter_index"],
            "chapter_title": row["chapter_title"],
            "char_count": row["char_count"],
            "selected": bool(row["selected"]),
            "status": row["status"],
            "error_message": row["error_message"],
            "scene_bible": json.loads(row["scene_bible_json"] or "{}") if "scene_bible_json" in row.keys() else {},
            "updated_at": row["updated_at"],
        }
        if include_text:
            item["text"] = row["text"]
            item["overlap_prefix"] = row["overlap_prefix"]
        return item

    @staticmethod
    def _character_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "project_id": row["project_id"],
            "name": row["name"],
            "aliases": json.loads(row["aliases_json"] or "[]"),
            "appearance": row["appearance"],
            "danbooru_tag": row["danbooru_tag"],
            "notes": row["notes"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _scene_dict(row: sqlite3.Row) -> dict[str, Any]:
        keys = row.keys()
        return {
            "id": row["id"],
            "project_id": row["project_id"],
            "chunk_id": row["chunk_id"],
            "scene_order": row["scene_order"],
            "chapter_title": row["chapter_title"],
            "title": row["title"],
            "score": row["score"],
            "reason": row["reason"],
            "source_excerpt": row["source_excerpt"],
            "characters": json.loads(row["characters_json"] or "[]"),
            "visual_description_zh": row["visual_description_zh"],
            "aspect": row["aspect"],
            "shot_type": row["shot_type"] if "shot_type" in keys else "",
            "caption_zh": row["caption_zh"] if "caption_zh" in keys else "",
            "continuity_note": row["continuity_note"] if "continuity_note" in keys else "",
            "selected_image_url": row["selected_image_url"] if "selected_image_url" in keys else "",
            "positive_prompt": row["positive_prompt"],
            "negative_prompt": row["negative_prompt"],
            "prompt_summary": row["prompt_summary"],
            "workspace_id": row["workspace_id"],
            "run_ids": json.loads(row["run_ids_json"] or "[]"),
            "pinned": bool(row["pinned"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def _counts(self, conn: sqlite3.Connection, project_id: str) -> dict[str, int]:
        chunk_row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_chunks,
                SUM(CASE WHEN selected = 1 THEN 1 ELSE 0 END) AS selected_chunks,
                SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done_chunks,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_chunks
            FROM novel_chunks WHERE project_id = ?
            """,
            (project_id,),
        ).fetchone()
        scene_count = conn.execute("SELECT COUNT(*) FROM novel_scenes WHERE project_id = ?", (project_id,)).fetchone()[0]
        char_count = conn.execute("SELECT COUNT(*) FROM novel_characters WHERE project_id = ?", (project_id,)).fetchone()[0]
        return {
            "total_chunks": int(chunk_row["total_chunks"] or 0),
            "selected_chunks": int(chunk_row["selected_chunks"] or 0),
            "done_chunks": int(chunk_row["done_chunks"] or 0),
            "failed_chunks": int(chunk_row["failed_chunks"] or 0),
            "scene_count": int(scene_count or 0),
            "character_count": int(char_count or 0),
        }

    def list_projects(self, *, limit: int = 50) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM novel_projects ORDER BY updated_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
            return [self._project_summary(row, self._counts(conn, row["id"])) for row in rows]

    def create_project(
        self,
        *,
        title: str,
        source_text: str,
        chunks: list[NovelChunkSpec],
        settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        project_id = "novel_" + uuid4().hex[:16]
        now = _utc_now()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO novel_projects(id, title, source_text, char_count, settings_json, status, progress_message, created_at, updated_at)
                VALUES(?, ?, ?, ?, ?, 'idle', '', ?, ?)
                """,
                (
                    project_id,
                    title.strip() or "未命名小说",
                    source_text,
                    len(source_text),
                    json.dumps(settings or {}, ensure_ascii=False),
                    now,
                    now,
                ),
            )
            for chunk in chunks:
                conn.execute(
                    """
                    INSERT INTO novel_chunks(id, project_id, chunk_index, chapter_index, chapter_title, text, overlap_prefix, char_count, selected, status, error_message, updated_at)
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', '', ?)
                    """,
                    (
                        "chunk_" + uuid4().hex[:12],
                        project_id,
                        chunk.chunk_index,
                        chunk.chapter_index,
                        chunk.chapter_title,
                        chunk.text,
                        chunk.overlap_prefix,
                        chunk.char_count,
                        now,
                    ),
                )
        return self.get_project_detail(project_id)

    def get_project_detail(self, project_id: str) -> dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM novel_projects WHERE id = ?", (project_id,)).fetchone()
            if row is None:
                raise NovelNotFoundError("找不到该小说拆景项目。")
            chunks = conn.execute(
                "SELECT * FROM novel_chunks WHERE project_id = ? ORDER BY chunk_index ASC",
                (project_id,),
            ).fetchall()
            characters = conn.execute(
                "SELECT * FROM novel_characters WHERE project_id = ? ORDER BY created_at ASC",
                (project_id,),
            ).fetchall()
            scenes = conn.execute(
                "SELECT * FROM novel_scenes WHERE project_id = ? ORDER BY scene_order ASC, created_at ASC",
                (project_id,),
            ).fetchall()
            summary = self._project_summary(row, self._counts(conn, project_id))
            return {
                **summary,
                "chunks": [self._chunk_dict(c, include_text=False) for c in chunks],
                "characters": [self._character_dict(c) for c in characters],
                "scenes": [self._scene_dict(s) for s in scenes],
            }

    def update_project(
        self,
        project_id: str,
        *,
        title: str | None = None,
        settings: dict[str, Any] | None = None,
        status: str | None = None,
        progress_message: str | None = None,
    ) -> dict[str, Any]:
        now = _utc_now()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM novel_projects WHERE id = ?", (project_id,)).fetchone()
            if row is None:
                raise NovelNotFoundError("找不到该小说拆景项目。")
            merged_settings = json.loads(row["settings_json"] or "{}")
            if settings is not None:
                merged_settings.update(settings)
            conn.execute(
                """
                UPDATE novel_projects
                SET title = ?, settings_json = ?, status = ?, progress_message = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    title.strip() if title is not None and title.strip() else row["title"],
                    json.dumps(merged_settings, ensure_ascii=False),
                    status if status is not None else row["status"],
                    progress_message if progress_message is not None else row["progress_message"],
                    now,
                    project_id,
                ),
            )
        return self.get_project_detail(project_id)

    def delete_project(self, project_id: str) -> None:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM novel_projects WHERE id = ?", (project_id,))
            if cur.rowcount == 0:
                raise NovelNotFoundError("找不到该小说拆景项目。")

    def set_chunk_selection(self, project_id: str, selected_chunk_ids: list[str]) -> dict[str, Any]:
        selected = set(selected_chunk_ids)
        now = _utc_now()
        with self._connect() as conn:
            if conn.execute("SELECT 1 FROM novel_projects WHERE id = ?", (project_id,)).fetchone() is None:
                raise NovelNotFoundError("找不到该小说拆景项目。")
            rows = conn.execute("SELECT id FROM novel_chunks WHERE project_id = ?", (project_id,)).fetchall()
            for row in rows:
                conn.execute(
                    "UPDATE novel_chunks SET selected = ?, updated_at = ? WHERE id = ?",
                    (1 if row["id"] in selected else 0, now, row["id"]),
                )
        return self.get_project_detail(project_id)

    def list_chunks_with_text(self, project_id: str, *, chunk_ids: list[str] | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn:
            if chunk_ids:
                placeholders = ",".join("?" for _ in chunk_ids)
                rows = conn.execute(
                    f"SELECT * FROM novel_chunks WHERE project_id = ? AND id IN ({placeholders}) ORDER BY chunk_index ASC",
                    (project_id, *chunk_ids),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM novel_chunks WHERE project_id = ? ORDER BY chunk_index ASC",
                    (project_id,),
                ).fetchall()
            return [self._chunk_dict(r, include_text=True) for r in rows]

    def update_chunk_status(self, chunk_id: str, status: str, error_message: str = "") -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE novel_chunks SET status = ?, error_message = ?, updated_at = ? WHERE id = ?",
                (status, error_message, _utc_now(), chunk_id),
            )

    def update_chunk_bible(self, project_id: str, chunk_id: str, scene_bible: dict[str, Any]) -> dict[str, Any]:
        now = _utc_now()
        with self._connect() as conn:
            cur = conn.execute(
                "UPDATE novel_chunks SET scene_bible_json = ?, updated_at = ? WHERE id = ? AND project_id = ?",
                (json.dumps(scene_bible or {}, ensure_ascii=False), now, chunk_id, project_id),
            )
            if cur.rowcount == 0:
                raise NovelNotFoundError("找不到该小说分块。")
            conn.execute("UPDATE novel_projects SET updated_at = ? WHERE id = ?", (now, project_id))
            row = conn.execute("SELECT * FROM novel_chunks WHERE id = ?", (chunk_id,)).fetchone()
            return self._chunk_dict(row, include_text=False)

    def append_chunks(
        self,
        project_id: str,
        *,
        appended_text: str,
        chunks: list[NovelChunkSpec],
    ) -> dict[str, Any]:
        now = _utc_now()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM novel_projects WHERE id = ?", (project_id,)).fetchone()
            if row is None:
                raise NovelNotFoundError("找不到该小说拆景项目。")
            max_row = conn.execute(
                "SELECT COALESCE(MAX(chunk_index), -1) AS max_ci, COALESCE(MAX(chapter_index), -1) AS max_ch FROM novel_chunks WHERE project_id = ?",
                (project_id,),
            ).fetchone()
            base_chunk_index = int(max_row["max_ci"]) + 1
            base_chapter_index = int(max_row["max_ch"]) + 1
            for idx, chunk in enumerate(chunks):
                conn.execute(
                    """
                    INSERT INTO novel_chunks(id, project_id, chunk_index, chapter_index, chapter_title, text, overlap_prefix, char_count, selected, status, error_message, scene_bible_json, updated_at)
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', '', '{}', ?)
                    """,
                    (
                        "chunk_" + uuid4().hex[:12],
                        project_id,
                        base_chunk_index + idx,
                        base_chapter_index + chunk.chapter_index,
                        chunk.chapter_title,
                        chunk.text,
                        chunk.overlap_prefix,
                        chunk.char_count,
                        now,
                    ),
                )
            next_source = f"{row['source_text']}\n\n{appended_text}".strip()
            conn.execute(
                "UPDATE novel_projects SET source_text = ?, char_count = ?, updated_at = ? WHERE id = ?",
                (next_source, len(next_source), now, project_id),
            )
        return self.get_project_detail(project_id)

    def list_characters(self, project_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM novel_characters WHERE project_id = ? ORDER BY created_at ASC",
                (project_id,),
            ).fetchall()
            return [self._character_dict(r) for r in rows]

    def upsert_character(
        self,
        project_id: str,
        *,
        name: str,
        aliases: list[str] | None = None,
        appearance: str = "",
        danbooru_tag: str = "",
        notes: str = "",
        character_id: str | None = None,
    ) -> dict[str, Any]:
        now = _utc_now()
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("角色名称不能为空。")
        clean_aliases = list(dict.fromkeys(a.strip() for a in (aliases or []) if a and a.strip()))
        with self._connect() as conn:
            if conn.execute("SELECT 1 FROM novel_projects WHERE id = ?", (project_id,)).fetchone() is None:
                raise NovelNotFoundError("找不到该小说拆景项目。")
            existing = None
            if character_id:
                existing = conn.execute(
                    "SELECT * FROM novel_characters WHERE id = ? AND project_id = ?",
                    (character_id, project_id),
                ).fetchone()
            if existing is None:
                # Match by exact name or known alias (case-insensitive) to avoid duplicate cards.
                all_rows = conn.execute(
                    "SELECT * FROM novel_characters WHERE project_id = ?",
                    (project_id,),
                ).fetchall()
                target_lower = clean_name.lower()
                for row in all_rows:
                    row_aliases = [a.lower() for a in json.loads(row["aliases_json"] or "[]")]
                    if row["name"].lower() == target_lower or target_lower in row_aliases:
                        existing = row
                        break

            if existing is not None:
                merged_aliases = list(dict.fromkeys([*json.loads(existing["aliases_json"] or "[]"), *clean_aliases]))
                if character_id:
                    # Explicit user edit replaces fields directly.
                    next_name = clean_name
                    next_aliases = clean_aliases
                    next_appearance = appearance.strip()
                    next_tag = danbooru_tag.strip()
                    next_notes = notes.strip()
                else:
                    # Automatic incremental merge preserves user-entered danbooru_tag and richer appearance.
                    next_name = existing["name"]
                    next_aliases = merged_aliases
                    next_appearance = appearance.strip() if len(appearance.strip()) > len(existing["appearance"]) else existing["appearance"]
                    next_tag = existing["danbooru_tag"] or danbooru_tag.strip()
                    next_notes = existing["notes"]
                conn.execute(
                    """
                    UPDATE novel_characters
                    SET name = ?, aliases_json = ?, appearance = ?, danbooru_tag = ?, notes = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (next_name, json.dumps(next_aliases, ensure_ascii=False), next_appearance, next_tag, next_notes, now, existing["id"]),
                )
                row = conn.execute("SELECT * FROM novel_characters WHERE id = ?", (existing["id"],)).fetchone()
                return self._character_dict(row)

            cid = "nchar_" + uuid4().hex[:12]
            conn.execute(
                """
                INSERT INTO novel_characters(id, project_id, name, aliases_json, appearance, danbooru_tag, notes, created_at, updated_at)
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (cid, project_id, clean_name, json.dumps(clean_aliases, ensure_ascii=False), appearance.strip(), danbooru_tag.strip(), notes.strip(), now, now),
            )
            row = conn.execute("SELECT * FROM novel_characters WHERE id = ?", (cid,)).fetchone()
            return self._character_dict(row)

    def delete_character(self, project_id: str, character_id: str) -> None:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM novel_characters WHERE id = ? AND project_id = ?",
                (character_id, project_id),
            )
            if cur.rowcount == 0:
                raise NovelNotFoundError("找不到该角色卡。")

    def replace_chunk_scenes(
        self,
        project_id: str,
        chunk_id: str,
        chapter_title: str,
        chunk_index: int,
        scenes: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        now = _utc_now()
        created: list[dict[str, Any]] = []
        with self._connect() as conn:
            conn.execute("DELETE FROM novel_scenes WHERE project_id = ? AND chunk_id = ?", (project_id, chunk_id))
            for idx, item in enumerate(scenes):
                sid = "nscene_" + uuid4().hex[:12]
                order = chunk_index * 100 + idx
                conn.execute(
                    """
                    INSERT INTO novel_scenes(
                        id, project_id, chunk_id, scene_order, chapter_title, title, score, reason,
                        source_excerpt, characters_json, visual_description_zh, aspect,
                        shot_type, caption_zh, continuity_note, selected_image_url,
                        positive_prompt, negative_prompt, prompt_summary, workspace_id, run_ids_json,
                        pinned, created_at, updated_at
                    )
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '[]', 0, ?, ?)
                    """,
                    (
                        sid,
                        project_id,
                        chunk_id,
                        order,
                        chapter_title,
                        item["title"],
                        int(item.get("score", 4)),
                        item.get("reason", ""),
                        item.get("source_excerpt", ""),
                        json.dumps(item.get("characters", []), ensure_ascii=False),
                        item["visual_description_zh"],
                        item.get("aspect", "portrait"),
                        str(item.get("shot_type") or ""),
                        str(item.get("caption_zh") or ""),
                        str(item.get("continuity_note") or ""),
                        now,
                        now,
                    ),
                )
                row = conn.execute("SELECT * FROM novel_scenes WHERE id = ?", (sid,)).fetchone()
                created.append(self._scene_dict(row))
            conn.execute("UPDATE novel_projects SET updated_at = ? WHERE id = ?", (now, project_id))
        return created

    def get_scene(self, project_id: str, scene_id: str) -> dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM novel_scenes WHERE id = ? AND project_id = ?",
                (scene_id, project_id),
            ).fetchone()
            if row is None:
                raise NovelNotFoundError("找不到该场景卡。")
            return self._scene_dict(row)

    def update_scene(self, project_id: str, scene_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        now = _utc_now()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM novel_scenes WHERE id = ? AND project_id = ?",
                (scene_id, project_id),
            ).fetchone()
            if row is None:
                raise NovelNotFoundError("找不到该场景卡。")
            current = self._scene_dict(row)
            title = str(patch["title"]).strip() if "title" in patch and patch["title"] is not None else current["title"]
            score = max(1, min(5, int(patch["score"]))) if "score" in patch and patch["score"] is not None else current["score"]
            reason = str(patch["reason"]).strip() if "reason" in patch and patch["reason"] is not None else current["reason"]
            characters = list(patch["characters"]) if "characters" in patch and patch["characters"] is not None else current["characters"]
            visual_zh = str(patch["visual_description_zh"]).strip() if "visual_description_zh" in patch and patch["visual_description_zh"] is not None else current["visual_description_zh"]
            aspect = str(patch["aspect"]) if "aspect" in patch and patch["aspect"] in {"portrait", "landscape", "square"} else current["aspect"]
            shot_type = str(patch["shot_type"]).strip() if "shot_type" in patch and patch["shot_type"] is not None else current["shot_type"]
            caption_zh = str(patch["caption_zh"]).strip() if "caption_zh" in patch and patch["caption_zh"] is not None else current["caption_zh"]
            continuity_note = str(patch["continuity_note"]).strip() if "continuity_note" in patch and patch["continuity_note"] is not None else current["continuity_note"]
            selected_image_url = str(patch["selected_image_url"]).strip() if "selected_image_url" in patch and patch["selected_image_url"] is not None else current["selected_image_url"]
            positive = str(patch["positive_prompt"]) if "positive_prompt" in patch and patch["positive_prompt"] is not None else current["positive_prompt"]
            negative = str(patch["negative_prompt"]) if "negative_prompt" in patch and patch["negative_prompt"] is not None else current["negative_prompt"]
            prompt_summary = str(patch["prompt_summary"]) if "prompt_summary" in patch and patch["prompt_summary"] is not None else current["prompt_summary"]
            workspace_id = str(patch["workspace_id"]) if "workspace_id" in patch and patch["workspace_id"] is not None else current["workspace_id"]
            run_ids = list(patch["run_ids"]) if "run_ids" in patch and patch["run_ids"] is not None else current["run_ids"]
            pinned = bool(patch["pinned"]) if "pinned" in patch and patch["pinned"] is not None else current["pinned"]
            conn.execute(
                """
                UPDATE novel_scenes
                SET title = ?, score = ?, reason = ?, characters_json = ?, visual_description_zh = ?,
                    aspect = ?, shot_type = ?, caption_zh = ?, continuity_note = ?, selected_image_url = ?,
                    positive_prompt = ?, negative_prompt = ?, prompt_summary = ?,
                    workspace_id = ?, run_ids_json = ?, pinned = ?, updated_at = ?
                WHERE id = ? AND project_id = ?
                """,
                (
                    title or current["title"],
                    score,
                    reason,
                    json.dumps(characters, ensure_ascii=False),
                    visual_zh or current["visual_description_zh"],
                    aspect,
                    shot_type,
                    caption_zh,
                    continuity_note,
                    selected_image_url,
                    positive,
                    negative,
                    prompt_summary,
                    workspace_id,
                    json.dumps(run_ids, ensure_ascii=False),
                    1 if pinned else 0,
                    now,
                    scene_id,
                    project_id,
                ),
            )
            conn.execute("UPDATE novel_projects SET updated_at = ? WHERE id = ?", (now, project_id))
            updated = conn.execute("SELECT * FROM novel_scenes WHERE id = ?", (scene_id,)).fetchone()
            return self._scene_dict(updated)

    def insert_scene_after(self, project_id: str, after_scene_id: str, item: dict[str, Any]) -> dict[str, Any]:
        now = _utc_now()
        with self._connect() as conn:
            anchor = conn.execute(
                "SELECT * FROM novel_scenes WHERE id = ? AND project_id = ?",
                (after_scene_id, project_id),
            ).fetchone()
            if anchor is None:
                raise NovelNotFoundError("找不到参考分镜卡。")
            target_order = int(anchor["scene_order"]) + 1
            # Shift subsequent scenes up by 1 so ordering remains strictly monotonic.
            conn.execute(
                "UPDATE novel_scenes SET scene_order = scene_order + 1 WHERE project_id = ? AND scene_order >= ?",
                (project_id, target_order),
            )
            sid = "nscene_" + uuid4().hex[:12]
            conn.execute(
                """
                INSERT INTO novel_scenes(
                    id, project_id, chunk_id, scene_order, chapter_title, title, score, reason,
                    source_excerpt, characters_json, visual_description_zh, aspect,
                    shot_type, caption_zh, continuity_note, selected_image_url,
                    positive_prompt, negative_prompt, prompt_summary, workspace_id, run_ids_json,
                    pinned, created_at, updated_at
                )
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '', '[]', 0, ?, ?)
                """,
                (
                    sid,
                    project_id,
                    anchor["chunk_id"],
                    target_order,
                    anchor["chapter_title"],
                    str(item.get("title") or "过渡镜头").strip(),
                    max(1, min(5, int(item.get("score", 4)))),
                    str(item.get("reason") or ""),
                    str(item.get("source_excerpt") or ""),
                    json.dumps(item.get("characters") or [], ensure_ascii=False),
                    str(item.get("visual_description_zh") or "").strip() or "承接上一镜头的过渡画面",
                    str(item.get("aspect") or anchor["aspect"] or "portrait"),
                    str(item.get("shot_type") or "过渡镜头"),
                    str(item.get("caption_zh") or ""),
                    str(item.get("continuity_note") or ""),
                    str(item.get("positive_prompt") or ""),
                    str(item.get("negative_prompt") or ""),
                    str(item.get("prompt_summary") or ""),
                    now,
                    now,
                ),
            )
            conn.execute("UPDATE novel_projects SET updated_at = ? WHERE id = ?", (now, project_id))
            created = conn.execute("SELECT * FROM novel_scenes WHERE id = ?", (sid,)).fetchone()
            return self._scene_dict(created)

    def delete_scene(self, project_id: str, scene_id: str) -> None:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM novel_scenes WHERE id = ? AND project_id = ?",
                (scene_id, project_id),
            )
            if cur.rowcount == 0:
                raise NovelNotFoundError("找不到该场景卡。")
            conn.execute("UPDATE novel_projects SET updated_at = ? WHERE id = ?", (_utc_now(), project_id))
