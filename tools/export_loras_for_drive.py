"""Export all local library LoRAs into a Drive-ready <sha256>.safetensors folder using zero-copy hardlinks."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import sys

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "src"))
sys.path.insert(0, str(REPO_ROOT / "v3" / "src"))

from anima_prompt_studio_v3.runtime.lora_library import LoraLibrary, default_lora_root


def default_db_path() -> Path:
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        return Path(local_app) / "AnimaPromptStudio" / "anima_prompt_studio.db"
    return Path.home() / ".local" / "share" / "AnimaPromptStudio" / "anima_prompt_studio.db"


def export_for_drive(
    db_path: Path | None = None,
    lora_root: Path | None = None,
    out_root: Path | None = None,
) -> dict:
    db = db_path or default_db_path()
    root = lora_root or default_lora_root()
    export_root = out_root or (REPO_ROOT / "loras_drive_upload")
    target_dir = export_root / "anima_library"
    target_dir.mkdir(parents=True, exist_ok=True)

    library = LoraLibrary(db, root)
    items = [item for item in library.list()["items"] if item.get("valid") and item.get("present")]
    expected_names: set[str] = set()
    linked = copied = reused = 0
    total_bytes = 0
    manifest_lines = [
        "# Google Drive LoRA 直传说明",
        "",
        "请直接把本目录下的 `anima_library` 整个文件夹上传（拖入）Google Drive 的：",
        "    MyDrive / ComfyUI_Colab / models / loras /",
        "",
        "上传完成后，云盘里的目录结构应为：",
        "    MyDrive / ComfyUI_Colab / models / loras / anima_library / <64位sha256>.safetensors",
        "",
        "说明：",
        "1. 这里的 `.safetensors` 文件均为同盘 NTFS 硬链接，不额外占用你的本地硬盘空间。",
        "2. 上传完成后可安全删除 `loras_drive_upload` 文件夹（删除硬链接不会影响 `loras/` 里的原文件）。",
        "3. 下次启动新版 `MOSS_ComfyUI_OneClick.ipynb` 时，第 2 步会自动把云盘中的 `anima_library/` 预加载到本地 SSD，工作台切换 LoRA 零等待。",
        "",
        f"## 清单（共 {len(items)} 个文件）",
        "",
    ]

    for item in items:
        sha = item["sha256"]
        src = library.local_path(sha, verify_digest=False)
        if src is None or not src.is_file():
            continue
        filename = f"{sha}.safetensors"
        expected_names.add(filename)
        dst = target_dir / filename
        src_st = os.stat(src)
        total_bytes += src_st.st_size
        if dst.exists():
            dst_st = os.stat(dst)
            if dst_st.st_ino == src_st.st_ino and dst_st.st_dev == src_st.st_dev:
                reused += 1
            else:
                dst.unlink()
                try:
                    os.link(src, dst)
                    linked += 1
                except OSError:
                    shutil.copy2(src, dst)
                    copied += 1
        else:
            try:
                os.link(src, dst)
                linked += 1
            except OSError:
                shutil.copy2(src, dst)
                copied += 1
        mb = src_st.st_size / (1024 * 1024)
        manifest_lines.append(f"- `{filename}` ({mb:.1f} MiB)  ←  [{item.get('family')}/{item.get('category')}] {item.get('name')} ({item.get('relative_path')})")

    # Remove stale files no longer in library
    removed = 0
    for existing in list(target_dir.iterdir()):
        if existing.is_file() and existing.name not in expected_names:
            existing.unlink()
            removed += 1

    (export_root / "上传说明与对照清单.txt").write_text("\n".join(manifest_lines) + "\n", encoding="utf-8")
    return {
        "export_root": str(export_root),
        "target_dir": str(target_dir),
        "count": len(expected_names),
        "linked": linked,
        "reused": reused,
        "copied": copied,
        "removed": removed,
        "total_bytes": total_bytes,
    }


if __name__ == "__main__":
    result = export_for_drive()
    gb = result["total_bytes"] / (1024 ** 3)
    print(
        f"Ready: {result['count']} files ({gb:.2f} GiB) in {result['target_dir']} "
        f"[hardlinked={result['linked']}, reused={result['reused']}, copied={result['copied']}, removed={result['removed']}]"
    )
