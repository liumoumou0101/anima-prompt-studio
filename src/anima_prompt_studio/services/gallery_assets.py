from __future__ import annotations

import shutil
from datetime import datetime
from pathlib import Path


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}
TRASH_DIR_NAME = ".trash"
META_DIR_NAME = ".anima_meta"


def is_in_gallery_trash(path: Path, output_root: Path) -> bool:
    try:
        return path.resolve().is_relative_to((output_root / TRASH_DIR_NAME).resolve())
    except (OSError, ValueError):
        return False


def is_in_gallery_meta(path: Path, output_root: Path) -> bool:
    try:
        return path.resolve().is_relative_to((output_root / META_DIR_NAME).resolve())
    except (OSError, ValueError):
        return False


def resolve_gallery_image(relative_path: str, output_root: Path) -> Path | None:
    """Resolve a relative gallery path without allowing traversal, trash, or metadata access."""
    root = output_root.expanduser().resolve()
    candidate = (root / relative_path).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        return None
    if is_in_gallery_trash(candidate, root) or is_in_gallery_meta(candidate, root):
        return None
    if candidate.suffix.casefold() not in IMAGE_SUFFIXES or not candidate.is_file():
        return None
    return candidate


def resolve_gallery_trash_image(relative_path: str, output_root: Path) -> Path | None:
    """Resolve a relative path inside the private gallery trash directory."""
    trash_root = (output_root.expanduser().resolve() / TRASH_DIR_NAME).resolve()
    candidate = (trash_root / relative_path).resolve()
    try:
        candidate.relative_to(trash_root)
    except ValueError:
        return None
    if candidate.suffix.casefold() not in IMAGE_SUFFIXES or not candidate.is_file():
        return None
    return candidate


def move_images_to_trash(
    paths: list[Path],
    output_root: Path,
) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Move images under the configured root to a recoverable, ignored trash folder."""
    root = output_root.expanduser().resolve()
    trash_dir = root / TRASH_DIR_NAME / datetime.now().astimezone().strftime("%Y%m%d-%H%M%S-%f")
    moved: list[Path] = []
    failed: list[tuple[Path, str]] = []
    seen: set[str] = set()
    for raw_path in paths:
        source = Path(raw_path)
        try:
            resolved = source.resolve()
            key = str(resolved).casefold()
            if key in seen:
                continue
            seen.add(key)
            relative = resolved.relative_to(root)
            if relative.parts and relative.parts[0] == TRASH_DIR_NAME:
                failed.append((source, "图片已经在回收站中"))
                continue
            if relative.parts and relative.parts[0] == META_DIR_NAME:
                failed.append((source, "元数据目录文件不支持移入回收站"))
                continue
            if resolved.suffix.casefold() not in IMAGE_SUFFIXES or not resolved.is_file():
                failed.append((source, "文件不存在或不是受支持的图片"))
                continue
        except (OSError, ValueError):
            failed.append((source, "图片不在当前图片保存目录内"))
            continue

        destination = trash_dir / relative
        try:
            destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                stem = destination.stem
                suffix = destination.suffix
                index = 2
                while destination.exists():
                    destination = destination.with_name(f"{stem} ({index}){suffix}")
                    index += 1
            shutil.move(str(resolved), str(destination))
            moved.append(destination)
        except (OSError, shutil.Error) as exc:
            failed.append((source, str(exc)))
    return moved, failed


def restore_images_from_trash(
    paths: list[Path],
    output_root: Path,
) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Restore images from a timestamped gallery-trash batch."""
    root = output_root.expanduser().resolve()
    trash_root = (root / TRASH_DIR_NAME).resolve()
    restored: list[Path] = []
    failed: list[tuple[Path, str]] = []
    seen: set[str] = set()
    for raw_path in paths:
        source = Path(raw_path)
        try:
            resolved = source.resolve()
            relative = resolved.relative_to(trash_root)
            if len(relative.parts) < 2:
                raise ValueError
            key = str(resolved).casefold()
            if key in seen:
                continue
            seen.add(key)
            if resolved.suffix.casefold() not in IMAGE_SUFFIXES or not resolved.is_file():
                failed.append((source, "回收站图片不存在"))
                continue
            destination = root.joinpath(*relative.parts[1:])
        except (OSError, ValueError):
            failed.append((source, "图片不在画廊回收站内"))
            continue

        try:
            destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                stem, suffix, index = destination.stem, destination.suffix, 2
                while destination.exists():
                    destination = destination.with_name(f"{stem}（已恢复 {index}）{suffix}")
                    index += 1
            shutil.move(str(resolved), str(destination))
            restored.append(destination)
        except (OSError, shutil.Error) as exc:
            failed.append((source, str(exc)))
    _remove_empty_trash_dirs(trash_root)
    return restored, failed


def delete_images_permanently(
    paths: list[Path],
    output_root: Path,
) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Permanently delete only files already contained in gallery trash."""
    trash_root = (output_root.expanduser().resolve() / TRASH_DIR_NAME).resolve()
    deleted: list[Path] = []
    failed: list[tuple[Path, str]] = []
    seen: set[str] = set()
    for raw_path in paths:
        path = Path(raw_path)
        try:
            resolved = path.resolve()
            resolved.relative_to(trash_root)
            key = str(resolved).casefold()
            if key in seen:
                continue
            seen.add(key)
            if resolved.suffix.casefold() not in IMAGE_SUFFIXES or not resolved.is_file():
                failed.append((path, "回收站图片不存在"))
                continue
            resolved.unlink()
            deleted.append(resolved)
        except (OSError, ValueError) as exc:
            failed.append((path, str(exc) or "图片不在画廊回收站内"))
    _remove_empty_trash_dirs(trash_root)
    return deleted, failed


def delete_gallery_images_permanently(
    paths: list[Path],
    output_root: Path,
) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Permanently delete validated image files from the live gallery root."""
    root = output_root.expanduser().resolve()
    trash_root = (root / TRASH_DIR_NAME).resolve()
    deleted: list[Path] = []
    failed: list[tuple[Path, str]] = []
    seen: set[str] = set()
    for raw_path in paths:
        path = Path(raw_path)
        try:
            resolved = path.resolve()
            resolved.relative_to(root)
            if resolved.is_relative_to(trash_root):
                raise ValueError("回收站图片必须通过回收站永久删除")
            if is_in_gallery_meta(resolved, root):
                raise ValueError("元数据目录文件不支持删除")
            key = str(resolved).casefold()
            if key in seen:
                continue
            seen.add(key)
            if resolved.suffix.casefold() not in IMAGE_SUFFIXES or not resolved.is_file():
                failed.append((path, "图片不存在或不是受支持的图片"))
                continue
            resolved.unlink()
            deleted.append(resolved)
        except (OSError, ValueError) as exc:
            failed.append((path, str(exc) or "图片不在当前图片保存目录内"))
    if deleted:
        _remove_empty_gallery_dirs(deleted, root)
    return deleted, failed


def _remove_empty_gallery_dirs(deleted_files: list[Path], output_root: Path) -> None:
    """Prune empty batch/date folders left behind after permanently deleting live gallery images."""
    root = output_root.expanduser().resolve()
    protected = {root, (root / TRASH_DIR_NAME).resolve(), (root / META_DIR_NAME).resolve()}
    candidate_dirs: set[Path] = set()
    for file_path in deleted_files:
        current = file_path.parent
        while current != root and current not in protected:
            try:
                current.relative_to(root)
            except ValueError:
                break
            candidate_dirs.add(current)
            current = current.parent
    for directory in sorted(candidate_dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass


def cleanup_orphaned_meta_files(
    output_root: Path,
    candidate_run_ids: set[str],
    *,
    trash_originals: set[str] | None = None,
) -> int:
    """Remove .anima_meta sidecar pairs whose listed artifacts are all gone from disk and trash."""
    import json

    if not candidate_run_ids:
        return 0
    root = output_root.expanduser().resolve()
    meta_dir = root / META_DIR_NAME
    if not meta_dir.is_dir():
        return 0

    if trash_originals is None:
        trash_originals = set()
        trash_root = root / TRASH_DIR_NAME
        if trash_root.is_dir():
            for path in trash_root.rglob("*"):
                if path.is_file() and path.suffix.casefold() in IMAGE_SUFFIXES:
                    try:
                        rel = path.resolve().relative_to(trash_root.resolve())
                        if len(rel.parts) > 1:
                            trash_originals.add(Path(*rel.parts[1:]).as_posix().casefold())
                    except (OSError, ValueError):
                        continue

    removed = 0
    for run_id in candidate_run_ids:
        safe_id = str(run_id or "").strip()
        if not safe_id or "/" in safe_id or "\\" in safe_id or ".." in safe_id:
            continue
        manifest = meta_dir / f"{safe_id}.manifest.json"
        if not manifest.is_file():
            continue
        try:
            payload = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        artifacts = payload.get("artifacts") if isinstance(payload, dict) else None
        if not isinstance(artifacts, list) or not artifacts:
            continue
        still_referenced = False
        for item in artifacts:
            if not isinstance(item, dict):
                continue
            local_path = item.get("local_path")
            if not isinstance(local_path, str) or not local_path.strip():
                continue
            artifact_path = Path(local_path)
            if artifact_path.is_file():
                still_referenced = True
                break
            try:
                rel_key = artifact_path.expanduser().resolve().relative_to(root).as_posix().casefold()
                if rel_key in trash_originals:
                    still_referenced = True
                    break
            except (OSError, ValueError):
                pass
        if still_referenced:
            continue
        for sidecar in (manifest, meta_dir / f"{safe_id}.workflow_api.json"):
            try:
                if sidecar.is_file():
                    sidecar.unlink()
                    removed += 1
            except OSError:
                continue
    return removed


def _remove_empty_trash_dirs(trash_root: Path) -> None:
    if not trash_root.is_dir():
        return
    for directory in sorted(
        (path for path in trash_root.rglob("*") if path.is_dir()),
        key=lambda path: len(path.parts),
        reverse=True,
    ):
        try:
            directory.rmdir()
        except OSError:
            pass
