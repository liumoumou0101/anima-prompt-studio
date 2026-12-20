from __future__ import annotations

import hashlib
import json
import os
import threading
from pathlib import Path

from PySide6.QtCore import Qt
from PySide6.QtGui import QImageReader

_DEFAULT_THUMBNAIL_SIZES: frozenset[int] = frozenset({160, 240, 320, 480, 640, 720, 960, 1024, 1280, 1440})
_SIZES_MANIFEST_NAME = "_known_sizes.json"


def gallery_image_dimensions(source: Path, fallback_width: int = 0, fallback_height: int = 0) -> tuple[int, int]:
    size = QImageReader(str(source)).size()
    if size.isValid():
        return size.width(), size.height()
    return fallback_width, fallback_height


class GalleryThumbnailCache:
    """Create deterministic WebP thumbnails for a trusted local source image."""

    def __init__(self, cache_root: Path) -> None:
        self.cache_root = Path(cache_root).expanduser().resolve()
        self._lock = threading.Lock()
        self._known_sizes: set[int] = set(_DEFAULT_THUMBNAIL_SIZES)
        self._load_known_sizes()

    def _sizes_manifest_path(self) -> Path:
        return self.cache_root / _SIZES_MANIFEST_NAME

    def _load_known_sizes(self) -> None:
        manifest = self._sizes_manifest_path()
        if not manifest.is_file():
            return
        try:
            loaded = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if isinstance(loaded, list):
            for item in loaded:
                if isinstance(item, int) and 160 <= item <= 1440:
                    self._known_sizes.add(item)

    def _remember_size_locked(self, size: int) -> None:
        if size in self._known_sizes:
            return
        self._known_sizes.add(size)
        try:
            self.cache_root.mkdir(parents=True, exist_ok=True)
            manifest = self._sizes_manifest_path()
            tmp = manifest.with_suffix(".tmp")
            tmp.write_text(json.dumps(sorted(self._known_sizes)), encoding="utf-8")
            tmp.replace(manifest)
        except OSError:
            pass

    def thumbnail(self, source: Path, size: int) -> Path | None:
        source = Path(source).expanduser().resolve()
        size = max(160, min(int(size), 1440))
        try:
            stat = source.stat()
        except OSError:
            return None
        digest = hashlib.sha256(
            f"{source}|{stat.st_mtime_ns}|{stat.st_size}|{size}".encode("utf-8")
        ).hexdigest()
        target = self.cache_root / digest[:2] / f"{digest}.webp"
        if target.is_file():
            return target

        # Decode, scale, and encode OUTSIDE self._lock so concurrent thumbnail
        # generation never blocks permanent delete / purge_many operations.
        reader = QImageReader(str(source))
        reader.setAutoTransform(True)
        image = reader.read()
        if image.isNull():
            return source
        scaled = image.scaled(size, size, Qt.KeepAspectRatio, Qt.SmoothTransformation)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            return source
        temporary = target.with_name(f"{target.stem}.{threading.get_ident()}.tmp")
        if not scaled.save(str(temporary), "WEBP", 82):
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
            return source

        with self._lock:
            self._remember_size_locked(size)
            if target.is_file():
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass
                return target
            if not source.is_file():
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass
                return None
            try:
                temporary.replace(target)
            except OSError:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass
                return source
        return target

    def purge(self, source: Path, *, aliases: tuple[Path, ...] = ()) -> int:
        """Remove every cached size for a source before its image is permanently deleted."""
        return self.purge_many([(source, aliases)])

    def purge_many(self, entries: list[tuple[Path, tuple[Path, ...]]]) -> int:
        """Batch-remove cached thumbnails for multiple sources using a single directory scan."""
        if not entries or not self.cache_root.is_dir():
            return 0
        prepared: list[tuple[tuple[Path, ...], int, int]] = []
        for raw_source, aliases in entries:
            source = Path(raw_source).expanduser().resolve()
            try:
                stat = source.stat()
            except OSError:
                continue
            identities = (source, *(Path(alias).expanduser().resolve() for alias in aliases))
            prepared.append((identities, stat.st_mtime_ns, stat.st_size))
        if not prepared:
            return 0

        removed = 0
        touched_dirs: set[Path] = set()
        with self._lock:
            self._load_known_sizes()
            size_bytes_list = tuple(str(s).encode("ascii") for s in sorted(self._known_sizes))
            existing: dict[str, Path] = {}
            try:
                with os.scandir(self.cache_root) as top_entries:
                    for bucket in top_entries:
                        if not bucket.is_dir(follow_symlinks=False):
                            continue
                        try:
                            with os.scandir(bucket.path) as files:
                                for item in files:
                                    if item.name.endswith(".webp") and item.is_file(follow_symlinks=False):
                                        existing[item.name[:-5]] = Path(item.path)
                        except OSError:
                            continue
            except OSError:
                return 0

            if not existing:
                return 0

            for identities, mtime_ns, byte_size in prepared:
                suffix_meta = f"|{mtime_ns}|{byte_size}|"
                for identity in identities:
                    base = hashlib.sha256(f"{identity}{suffix_meta}".encode("utf-8"))
                    for size_bytes in size_bytes_list:
                        hasher = base.copy()
                        hasher.update(size_bytes)
                        digest = hasher.hexdigest()
                        target = existing.pop(digest, None)
                        if target is None:
                            continue
                        try:
                            target.unlink()
                            removed += 1
                            touched_dirs.add(target.parent)
                        except OSError:
                            continue
                    if not existing:
                        break
                if not existing:
                    break

            for directory in touched_dirs:
                try:
                    directory.rmdir()
                except OSError:
                    pass
        return removed
